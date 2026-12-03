import { resolveThreadPolicy } from './channels/channel-defaults.js';
import { getChannelAdapter, getChannelDefaults } from './channels/channel-registry.js';
import { gateCommand } from './command-gate.js';
import { sessionStillActive } from './container-runner.js';
import { getDb } from './db/connection.js';
import { getMessagingGroup, getMessagingGroupAgentByPair } from './db/messaging-groups.js';
import { markSessionEngaged, updateSession } from './db/sessions.js';
import { liveThreadKeyAnchors } from './db/thread-key-anchors.js';
import { log } from './log.js';
import { requestWake } from './request-wake.js';
import { scrubSecrets } from './secret-scrubber.js';
import { resolveSession, writeSessionMessage } from './session-manager.js';
import type { MessagingGroup, MessagingGroupAgent, Session } from './types.js';

export type OpenThreadError =
  | 'agent_not_wired_to_channel'
  | 'replies_miss_thread'
  | 'channel_cannot_open_threads'
  | 'thread_create_failed';

const channelKey = (name: string): string => name.replace(/^#/, '').toLowerCase();

/**
 * The id of the first of this agent's wired rooms with this name. Names can repeat across workspaces, and nothing here
 * can tell two such rooms apart, so a caller that holds an id passes that instead.
 */
export async function wiredChannelIdNamed(agentGroupId: string, channel: string): Promise<string | null> {
  const wired = await getDb().all<{ id: string; name: string }>(
    `SELECT mg.id, mg.name
       FROM messaging_group_agents mga
       JOIN messaging_groups mg ON mg.id = mga.messaging_group_id
      WHERE mga.agent_group_id = ?`,
    agentGroupId,
  );
  return wired.find((m) => channelKey(m.name) === channelKey(channel))?.id ?? null;
}

export type ThreadPolicyFacts = Pick<MessagingGroupAgent, 'threads' | 'session_mode'> &
  Pick<MessagingGroup, 'channel_type' | 'instance' | 'is_group'>;

/**
 * Whether a typed reply in a new thread here reaches that thread's session, by the router's rule for this wiring.
 * Otherwise the reply goes to a session the opened work is not in.
 */
export function repliesReachThread(wiring: ThreadPolicyFacts): boolean {
  const threadsEnabled = resolveThreadPolicy(
    wiring.threads ?? null,
    getChannelDefaults(wiring.instance ?? wiring.channel_type, wiring.channel_type),
    wiring.is_group === 1,
    getChannelAdapter(wiring.instance ?? wiring.channel_type)?.supportsThreads === true,
  );
  if (!threadsEnabled || wiring.session_mode === 'agent-shared') return false;
  return wiring.is_group !== 0 || wiring.session_mode === 'per-thread';
}

/** `repliesReachThread` for this agent's wiring to this room; false when it is not wired there. */
export async function repliesReachThreadIn(agentGroupId: string, messagingGroupId: string): Promise<boolean> {
  const mg = await getMessagingGroup(messagingGroupId);
  const wiring = mg ? await getMessagingGroupAgentByPair(mg.id, agentGroupId) : undefined;
  return !!mg && !!wiring && repliesReachThread({ ...mg, ...wiring });
}

export type KeyedThread =
  | { bound: true; messagingGroupId: string; platformId: string; channelType: string; threadId: string }
  | { bound: false; reason: string };

/**
 * The thread this agent's posts under `threadKey` land in, when a reply there reaches that thread's own session;
 * otherwise why not.
 */
export async function keyedThreadFor(agentGroupId: string, threadKey: string): Promise<KeyedThread> {
  const anchors = await liveThreadKeyAnchors(agentGroupId, threadKey, new Date().toISOString());
  if (anchors.length === 0) return { bound: false, reason: 'nothing has been posted under it yet' };
  if (anchors.length > 1) return { bound: false, reason: `it has threads in ${anchors.length} rooms` };
  const [anchor] = anchors;
  const mg = await getMessagingGroup(anchor!.messagingGroupId);
  if (!mg || !(await repliesReachThreadIn(agentGroupId, mg.id))) {
    return {
      bound: false,
      reason: `a reply in its thread in ${mg?.name ?? anchor!.messagingGroupId} reaches another session`,
    };
  }
  return {
    bound: true,
    messagingGroupId: mg.id,
    platformId: mg.platform_id,
    channelType: mg.channel_type,
    threadId: `${mg.platform_id}:${anchor!.threadPlatformId}`,
  };
}

/**
 * The session a person's reply in this thread reaches. Only for a wiring where `repliesReachThread` holds: there the
 * router resolves per-thread, so this is the same row. Not marked engaged: until it is, a person's first reply there
 * replays the thread, so the caller marks it once the agent holds what the thread says.
 */
export async function openedThreadSession(
  agentGroupId: string,
  messagingGroupId: string,
  threadId: string,
): Promise<Session> {
  const { session } = await resolveSession(agentGroupId, messagingGroupId, threadId, 'per-thread');
  // Without activity the app's thread list has no row for it.
  await updateSession(session.id, { last_active: new Date().toISOString() });
  return session;
}

/**
 * Anchors a real thread in one of this agent's wired rooms: a parent post, then a thread under it opened with
 * `firstMessage`. An agent can only be made to speak where it is wired, and only where a reply in the new thread
 * reaches the session the work is given to.
 */
export async function openThreadFor(
  agentGroupId: string,
  channelId: string,
  announcement: string,
  title: string,
  firstMessage: string,
): Promise<
  { threadId: string; messagingGroupId: string; title: string } | { error: OpenThreadError; channel: string }
> {
  const target = await getDb().get<{ id: string; name: string; platform_id: string; channel_type: string }>(
    `SELECT mg.id, mg.name, mg.platform_id, mg.channel_type
       FROM messaging_group_agents mga
       JOIN messaging_groups mg ON mg.id = mga.messaging_group_id
      WHERE mga.agent_group_id = ? AND mg.id = ?`,
    agentGroupId,
    channelId,
  );
  if (!target) return { error: 'agent_not_wired_to_channel', channel: channelId };
  if (!(await repliesReachThreadIn(agentGroupId, target.id)))
    return { error: 'replies_miss_thread', channel: target.name };

  const adapter = getChannelAdapter(target.channel_type);
  if (!adapter || typeof adapter.postParent !== 'function' || typeof adapter.createThread !== 'function') {
    return { error: 'channel_cannot_open_threads', channel: target.name };
  }

  try {
    const { messageId } = await adapter.postParent(target.platform_id, scrubSecrets(announcement));
    const threadTitle = scrubSecrets(title).slice(0, 80);
    const created = await adapter.createThread(target.platform_id, messageId, threadTitle, scrubSecrets(firstMessage));
    // chat-sdk routes on the ENCODED thread id (`<platform_id>:<thread>`); createThread returns the bare one.
    return {
      threadId: created.threadId.includes(':') ? created.threadId : `${target.platform_id}:${created.threadId}`,
      messagingGroupId: target.id,
      title: threadTitle,
    };
  } catch (err) {
    log.warn('open thread: could not open a thread', { channel: target.name, err });
    return { error: 'thread_create_failed', channel: target.name };
  }
}

/** Work given to a thread's session: its text, who it is from, and the surface it came through. */
export interface ThreadBrief {
  from: string;
  via: string;
  text: string;
}

/**
 * The brief as a chat row's content. It names no user id, and its sender can never be the reserved `system`, so no
 * person is identified: a privileged action it leads to waits for an approver, as when a brief ran as a task.
 */
function threadBriefContent(brief: ThreadBrief): string {
  return JSON.stringify({ text: brief.text, sender: `${brief.from} (${brief.via})` });
}

/**
 * The router's command gate, which the brief would otherwise skip by not arriving through the router. Null when the
 * brief may be given; otherwise the command it would run, which its unidentified author may not.
 */
export async function briefCommandRefusal(agentGroupId: string, brief: ThreadBrief): Promise<string | null> {
  const gate = await gateCommand(threadBriefContent(brief), null, agentGroupId);
  if (gate.action === 'pass') return null;
  return gate.action === 'deny' ? gate.command : 'a filtered command';
}

/** Writes the brief into the thread's own session and wakes it, as a person's message in the thread would. */
export async function briefOpenedThread(opts: {
  agentGroupId: string;
  messagingGroupId: string;
  threadId: string;
  brief: ThreadBrief;
}): Promise<Session> {
  const mg = await getMessagingGroup(opts.messagingGroupId);
  if (!mg) throw new Error(`messaging group ${opts.messagingGroupId} not found`);
  const session = await openedThreadSession(opts.agentGroupId, mg.id, opts.threadId);
  await writeSessionMessage(
    session.agent_group_id,
    session.id,
    {
      id: `thread-brief-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      kind: 'chat',
      timestamp: new Date().toISOString(),
      platformId: mg.platform_id,
      channelType: mg.channel_type,
      messagingGroupId: mg.id,
      threadId: opts.threadId,
      content: threadBriefContent(opts.brief),
      trigger: 1,
    },
    { guard: sessionStillActive(session.id) },
  );
  await markSessionEngaged(session.id);
  // A spawn that fails here leaves the row pending, and the sweep wakes it.
  await requestWake(session, 'inbound-message', { priority: 'interactive', guard: sessionStillActive(session.id) });
  return session;
}
