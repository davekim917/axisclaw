import { getDb } from './connection.js';

export interface DispatchContextSession {
  sessionId: string;
  /** All three null when the context runs in its own task session. */
  threadKey: string | null;
  messagingGroupId: string | null;
  threadId: string | null;
}

interface Row {
  session_id: string;
  thread_key: string | null;
  messaging_group_id: string | null;
  thread_id: string | null;
}

export async function getDispatchContextSession(
  agentGroupId: string,
  seriesId: string,
): Promise<DispatchContextSession | null> {
  const row = await getDb().get<Row>(
    `SELECT session_id, thread_key, messaging_group_id, thread_id FROM dispatch_context_sessions
      WHERE agent_group_id = ? AND series_id = ?`,
    agentGroupId,
    seriesId,
  );
  return row
    ? {
        sessionId: row.session_id,
        threadKey: row.thread_key,
        messagingGroupId: row.messaging_group_id,
        threadId: row.thread_id,
      }
    : null;
}

export async function recordDispatchContextSession(
  agentGroupId: string,
  seriesId: string,
  place: DispatchContextSession,
  nowIso: string,
): Promise<DispatchContextSession> {
  await getDb().run(
    `INSERT INTO dispatch_context_sessions
       (agent_group_id, series_id, session_id, thread_key, messaging_group_id, thread_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(agent_group_id, series_id) DO NOTHING`,
    agentGroupId,
    seriesId,
    place.sessionId,
    place.threadKey,
    place.messagingGroupId,
    place.threadId,
    nowIso,
  );
  return (await getDispatchContextSession(agentGroupId, seriesId))!;
}

export async function moveDispatchContextSession(
  agentGroupId: string,
  seriesId: string,
  fromSessionId: string,
  toSessionId: string,
): Promise<DispatchContextSession> {
  await getDb().run(
    'UPDATE dispatch_context_sessions SET session_id = ? WHERE agent_group_id = ? AND series_id = ? AND session_id = ?',
    toSessionId,
    agentGroupId,
    seriesId,
    fromSessionId,
  );
  return (await getDispatchContextSession(agentGroupId, seriesId))!;
}

export interface DispatchedBrief {
  contextKey: string;
  originSessionId: string | null;
  brief: string;
}

/** The latest event's brief, kept for a thread whose session is reclaimed before the next reply. */
export async function noteDispatchBrief(agentGroupId: string, seriesId: string, brief: DispatchedBrief): Promise<void> {
  await getDb().run(
    `UPDATE dispatch_context_sessions SET context_key = ?, origin_session_id = ?, brief = ?
      WHERE agent_group_id = ? AND series_id = ?`,
    brief.contextKey,
    brief.originSessionId,
    brief.brief,
    agentGroupId,
    seriesId,
  );
}

export async function dispatchedBriefsInThread(
  agentGroupId: string,
  messagingGroupId: string,
  threadId: string,
): Promise<Array<DispatchedBrief & { seriesId: string; sessionId: string; threadKey: string }>> {
  const rows = await getDb().all<{
    series_id: string;
    session_id: string;
    thread_key: string;
    context_key: string;
    origin_session_id: string | null;
    brief: string;
  }>(
    `SELECT series_id, session_id, thread_key, context_key, origin_session_id, brief FROM dispatch_context_sessions
      WHERE agent_group_id = ? AND messaging_group_id = ? AND thread_id = ? AND brief IS NOT NULL
      ORDER BY created_at`,
    agentGroupId,
    messagingGroupId,
    threadId,
  );
  return rows.map((row) => ({
    seriesId: row.series_id,
    sessionId: row.session_id,
    threadKey: row.thread_key,
    contextKey: row.context_key,
    originSessionId: row.origin_session_id,
    brief: row.brief,
  }));
}
