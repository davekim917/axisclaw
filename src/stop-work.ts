/**
 * A press of a platform's stop button, on behalf of the person who pressed it. Slack shows the button on the session
 * working in a thread, so the press names that session: it is admitted and gated against that session's own wiring,
 * and only that session is stopped. A typed `/kill` goes through the router instead.
 */
import { gateCommand, STOP_COMMAND } from './command-gate.js';
import { sessionStillActive, unwakeableReason } from './container-runner.js';
import { getMessagingGroup, getMessagingGroupAgentByPair } from './db/messaging-groups.js';
import { getSession } from './db/sessions.js';
import { log } from './log.js';
import { senderAdmitted } from './modules/permissions/index.js';
import { getUser } from './modules/permissions/db/users.js';
import { requestWake } from './request-wake.js';
import { SessionWriteRefusedError, writeSessionMessage } from './session-manager.js';

type StopRefusal = 'session_not_found' | 'session_cannot_wake' | 'no_room' | 'not_admitted' | 'command_denied';
export type StopResult = { status: 'requested'; messageId: string } | { status: 'refused'; reason: StopRefusal };

export interface StopRequest {
  sessionId: string;
  /** The presser's namespaced id (`slack:U123`), judged exactly as the router judges their messages. */
  userId: string;
  /** The thread the press came from, as the router addresses it. */
  threadId: string | null;
  /** Unique per press, so two presses are two rows. */
  pressId: string;
}

export async function requestStop(request: StopRequest): Promise<StopResult> {
  const refused = (reason: StopRefusal): StopResult => {
    log.info('Stop press refused', { sessionId: request.sessionId, userId: request.userId, reason });
    return { status: 'refused', reason };
  };
  const session = await getSession(request.sessionId);
  if (!session) return refused('session_not_found');
  if (unwakeableReason(session)) return refused('session_cannot_wake');

  // An agent-shared session serves several rooms; a press cannot say which one it speaks for, so a typed /kill (which
  // needs an admin there) is the way to stop it.
  const mg = session.messaging_group_id ? await getMessagingGroup(session.messaging_group_id) : undefined;
  const wiring = mg ? await getMessagingGroupAgentByPair(mg.id, session.agent_group_id) : undefined;
  if (!mg || !wiring) return refused('no_room');
  if (!(await senderAdmitted(request.userId, mg, wiring))) return refused('not_admitted');

  const senderName = (await getUser(request.userId))?.display_name ?? request.userId;
  const content = JSON.stringify({ text: STOP_COMMAND, sender: senderName, senderId: request.userId });
  const gate = await gateCommand(content, request.userId, session.agent_group_id, {
    sharedSession: wiring.session_mode === 'agent-shared',
  });
  if (gate.action !== 'pass') return refused('command_denied');

  const messageId = `stop-press-${request.pressId}-${session.id}`;
  try {
    await writeSessionMessage(
      session.agent_group_id,
      session.id,
      {
        id: messageId,
        kind: 'chat',
        timestamp: new Date().toISOString(),
        platformId: mg.platform_id,
        channelType: mg.channel_type,
        messagingGroupId: mg.id,
        threadId: request.threadId,
        content,
        trigger: 1,
      },
      { guard: sessionStillActive(session.id) },
    );
  } catch (err) {
    if (err instanceof SessionWriteRefusedError) return refused('session_cannot_wake');
    throw err;
  }

  const fresh = await getSession(session.id);
  if (fresh) {
    void requestWake(fresh, 'inbound-message').catch((err) =>
      log.warn('stop: wake failed', { sessionId: session.id, err }),
    );
  }
  return { status: 'requested', messageId };
}
