import { dispatchedBriefsInThread } from './db/dispatch-context-sessions.js';
import { getSession, taskSeriesId } from './db/sessions.js';
import { writeSessionMessageIfNew } from './session-manager.js';
import type { Session } from './types.js';

/**
 * A new session in a thread whose dispatched work ran in a session since reclaimed starts with what ran there, as the
 * work's own session started with its brief. Context only (trigger 0): the message that opened the session wakes it.
 */
export async function seedDispatchedThreadContext(
  session: Session,
  messagingGroupId: string,
  threadId: string,
): Promise<void> {
  for (const work of await dispatchedBriefsInThread(session.agent_group_id, messagingGroupId, threadId)) {
    if (work.sessionId === session.id) continue;
    const origin = work.originSessionId ? await getSession(work.originSessionId) : undefined;
    const dispatcher = taskSeriesId(origin?.thread_id ?? null) ?? work.originSessionId ?? 'the host';
    const text = [
      '[system] Dispatched work ran in this thread in an earlier session, now closed.',
      `Thread key: ${work.threadKey}. Dispatch context: ${work.contextKey}. Dispatched by task: ${dispatcher}.`,
      'Its brief:',
      '"""',
      work.brief,
      '"""',
    ].join('\n');
    await writeSessionMessageIfNew(session.agent_group_id, session.id, {
      id: `dispatch-context-${work.seriesId}-${session.id}`,
      kind: 'chat',
      timestamp: new Date().toISOString(),
      platformId: session.agent_group_id,
      channelType: 'agent',
      threadId: null,
      content: JSON.stringify({
        text,
        sender: 'system',
        senderId: 'system',
        _system: { kind: 'dispatched_thread_context', threadKey: work.threadKey, contextKey: work.contextKey },
      }),
      trigger: 0,
    });
  }
}
