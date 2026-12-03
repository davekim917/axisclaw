/**
 * Steer an existing session: words relayed by the host operator, written as the session's next inbound message under a
 * relay label, then echoed into the session's chat thread signed with the same label. A retry of the same words within
 * the window is the same message id, which the session writer refuses to insert twice.
 */
import { createHash } from 'crypto';

import { getSession, taskSeriesId } from './db/sessions.js';
import { getMessagingGroup } from './db/messaging-groups.js';
import { getAgentGroup } from './db/agent-groups.js';
import {
  parseSessionMessageFlags,
  postFlagNotice,
  withMessageFlags,
  type FlagNoticeAddress,
  type ParsedMessageFlags,
} from './message-flags.js';
import type { Session } from './types.js';
import { log } from './log.js';
import { SessionWriteRefusedError, withExistingMailboxSession, writeSessionMessageIfNew } from './session-manager.js';
import { requestWake } from './request-wake.js';
import { scrubSecrets } from './secret-scrubber.js';
import { sessionStillActive, unwakeableReason } from './container-runner.js';
import { getChannelAdapterExact } from './channels/channel-registry.js';
import { gateCommand } from './command-gate.js';
import { postAsOwnerFromHost } from './modules/post-as-owner/host-post.js';

export const MAX_STEER_TEXT = 4000;

type EchoStatus = 'echoed' | 'echoed_as_owner' | 'echo_failed' | 'adapter_unavailable' | 'skipped_headless';
type SteerStatus = 202 | 400 | 403 | 404 | 409;
export type SteerResult = { status: SteerStatus; body: Record<string, unknown> };

export const MAX_STEER_LABEL = 120;

/** The same words, label and session inside one window share a message id, so a retry within it is never written twice. */
export const STEER_DEDUPE_WINDOW_MS = 5 * 60_000;

/**
 * The inbound row's sender: the caller's label plus the surface, as `ncl threads open` labels a brief. No `senderId`:
 * the host reads a row without one as from an unidentified sender, so a privileged action the words lead to waits
 * for an approver rather than running as whoever the label names.
 */
function relaySender(by: string): string {
  return `${by} (ncl threads steer)`;
}

function steerMessageId(sessionId: string, by: string, text: string, nowMs: number): string {
  const bucket = Math.floor(nowMs / STEER_DEDUPE_WINDOW_MS);
  return `steer-${createHash('sha256')
    .update(JSON.stringify([sessionId, by, text, bucket]))
    .digest('hex')
    .slice(0, 32)}`;
}

/**
 * Relayed words carry `-m`/`-e`/`-f` the way a typed message does. The notice goes to the room the
 * session's answers reach: its chat, or for a task session (no chat of its own) the room its series was routed to.
 */
async function _parseSteerFlags(
  session: Session,
  text: string,
): Promise<{ session: Session; parsed: ParsedMessageFlags }> {
  const agentGroupProvider = (await getAgentGroup(session.agent_group_id))?.agent_provider;
  return { session, parsed: await parseSessionMessageFlags(session, agentGroupProvider, text) };
}

async function _steerNoticeAddress(session: Session): Promise<FlagNoticeAddress> {
  const mg = session.messaging_group_id ? await getMessagingGroup(session.messaging_group_id) : undefined;
  if (mg) return { channelType: mg.channel_type, platformId: mg.platform_id, threadId: session.thread_id };
  const seriesId = taskSeriesId(session.thread_id);
  const stamp = seriesId
    ? await withExistingMailboxSession(session.agent_group_id, session.id, (mailbox) =>
        mailbox.getLatestRoutedTaskRow(seriesId),
      )
    : null;
  // Thread left to delivery, which continues the series' stamped thread as it does for the agent's own posts.
  return stamp
    ? { channelType: stamp.channel_type, platformId: stamp.platform_id, threadId: null }
    : { channelType: null, platformId: null, threadId: session.thread_id };
}

/**
 * The session's chat thread, signed with the relay label. A session with no chat thread is headless. In a Slack thread
 * whose workgroup can post as the owner, the copy goes up in the owner's name; anywhere else, or when that post fails,
 * as the thread's bot.
 */
async function _echo(session: Session, text: string, by: string): Promise<EchoStatus> {
  if (!session.messaging_group_id || !session.thread_id) return 'skipped_headless';
  const mg = await getMessagingGroup(session.messaging_group_id);
  if (!mg) return 'adapter_unavailable';
  const echoText = scrubSecrets(`[relayed] ${text} — ${by}`);
  const owner = await postAsOwnerFromHost({
    agentGroupId: session.agent_group_id,
    channelType: mg.channel_type,
    platformId: mg.platform_id,
    threadId: session.thread_id,
    text: echoText,
  });
  if (owner.outcome === 'posted') return 'echoed_as_owner';
  if (owner.outcome === 'failed') {
    log.warn('steer: owner echo failed; posting the bot copy', { sessionId: session.id, reason: owner.reason });
  }
  if (owner.outcome === 'unknown') {
    // The owner copy, if it landed, is recognized on its way back in; a visible second copy is the lesser cost.
    log.warn('steer: owner echo unanswered, so it may have posted; posting the bot copy too', {
      sessionId: session.id,
      reason: owner.reason,
    });
  }
  // The thread's own bot: a sibling instance of the same platform would post under the wrong identity.
  const adapter = getChannelAdapterExact(mg.instance ?? mg.channel_type);
  if (!adapter || typeof adapter.deliver !== 'function') return 'adapter_unavailable';
  try {
    await adapter.deliver(mg.platform_id, session.thread_id, {
      kind: 'chat',
      // A split post whose later part fails would otherwise count as echoed.
      content: { text: echoText, requireCompleteDelivery: true },
    });
    return 'echoed';
    // eslint-disable-next-line no-catch-all/no-catch-all -- the steer has already landed; any platform failure is reported as echo_failed
  } catch (err) {
    log.warn('steer: echo failed', { sessionId: session.id, err });
    return 'echo_failed';
  }
}

/**
 * How long a steer waits on its echo before answering; a platform backing off past it finishes in the background.
 */
export const ECHO_WAIT_MS = 10_000;

async function _echoWithin(session: Session, text: string, by: string): Promise<EchoStatus | 'pending'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = new Promise<'pending'>((resolve) => {
    timer = setTimeout(() => resolve('pending'), ECHO_WAIT_MS);
  });
  try {
    return await Promise.race([_echo(session, text, by), waited]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Every refusal it returns is definite: nothing was written. A thrown error leaves the outcome unknown, because the
 * write may have landed before it.
 */
export async function applySessionSteer(
  sessionId: string,
  body: { text: string; by: string },
  nowMs: number = Date.now(),
): Promise<SteerResult> {
  const by = body.by.trim();
  const text = body.text;

  const session = await getSession(sessionId);
  if (!session) return { status: 404, body: { error: 'session_not_found' } };

  if (!text || !text.trim()) return { status: 400, body: { error: 'empty_message' } };
  if (text.length > MAX_STEER_TEXT) return { status: 400, body: { error: 'message_too_long' } };
  if (!by) return { status: 400, body: { error: 'empty_label' } };
  if (by.length > MAX_STEER_LABEL || /[\r\n]/.test(by)) return { status: 400, body: { error: 'bad_label' } };

  // A row written to a session that cannot wake is never read.
  const unwakeable = unwakeableReason(session);
  if (unwakeable) return { status: 409, body: { error: 'session_cannot_wake', reason: unwakeable } };

  const trimmedText = text.trim();
  const steerFlags = await _parseSteerFlags(session, trimmedText);
  // A steer does not pass the router, so the router's command gate runs here, on the text the runner will see, for an
  // unidentified sender: an admin command is refused.
  const gate = await gateCommand(
    withMessageFlags(JSON.stringify({ text: trimmedText }), steerFlags.parsed.flags),
    null,
    session.agent_group_id,
    // No room binding: an agent-shared session (or a task's), which may serve rooms this relay speaks for none of.
    { sharedSession: session.messaging_group_id === null },
  );
  if (gate.action === 'filter') return { status: 400, body: { error: 'command_filtered' } };
  if (gate.action === 'deny') return { status: 403, body: { error: 'command_denied', command: gate.command } };

  const messageId = steerMessageId(sessionId, by, trimmedText, nowMs);
  const content = withMessageFlags(
    JSON.stringify({ text: trimmedText, sender: relaySender(by) }),
    steerFlags.parsed.flags,
  );
  let inserted: boolean;
  try {
    inserted = await writeSessionMessageIfNew(
      session.agent_group_id,
      sessionId,
      { id: messageId, kind: 'chat', timestamp: new Date(nowMs).toISOString(), content, trigger: 1 },
      { guard: sessionStillActive(sessionId), relayVia: 'ncl' },
    );
  } catch (err) {
    // The session closed or started archiving after the check above; the writer refused before inserting.
    if (err instanceof SessionWriteRefusedError) {
      return { status: 409, body: { error: 'session_cannot_wake', reason: err.reason } };
    }
    throw err;
  }
  if (!inserted) {
    return { status: 202, body: { session_id: sessionId, message_id: messageId, already_sent: true } };
  }

  // Only once the row is in: a refused write must not leave the room told about settings that never applied.
  if (steerFlags.parsed.notice) {
    try {
      await postFlagNotice(
        steerFlags.session,
        steerFlags.parsed.notice,
        await _steerNoticeAddress(steerFlags.session),
        `flag-${messageId}`,
      );
      // eslint-disable-next-line no-catch-all/no-catch-all -- the steer is committed; a lost notice must not report it as failed
    } catch (err) {
      log.warn('steer: flag notice not posted', { sessionId, err });
    }
  }

  const fresh = await getSession(sessionId);
  if (fresh) {
    void requestWake(fresh, 'inbound-message').catch((err) => log.warn('steer: wake failed', { sessionId, err }));
  }

  const echoStatus = await _echoWithin(session, trimmedText, by);
  return { status: 202, body: { session_id: sessionId, message_id: messageId, echo_status: echoStatus } };
}
