/** Bindings, threads and the post outbox for local agent sessions. */
import { getDb } from './connection.js';

export type LocalAgentStatus = 'working' | 'idle' | 'waiting' | 'done';
/** A channel's posting mode, and the mode a post was queued in. */
export type LocalAgentMode = 'dry' | 'live';

export interface LocalAgentBinding {
  claim_id: string;
  scope: string;
  workgroup_id: string;
  label: string;
  approved_by: string;
  approved_at: string;
}

export interface LocalAgentThread {
  key: string;
  /** Opaque id an operator names the thread by; carries nothing a session chose. */
  ref: string;
  claim_id: string;
  worker: string | null;
  /** The worker's name from its spawn record, or "worker"; fixed when the thread starts. */
  worker_label: string | null;
  workgroup_id: string;
  root_ts: string | null;
  status: LocalAgentStatus;
  status_since: string;
  shown_status: LocalAgentStatus | null;
  shown_at: string | null;
  shown_mode: LocalAgentMode | null;
  /** Set just before a root is posted and cleared once Slack answers either way. */
  root_attempt_at: string | null;
  /** 1 once a root write had no answer: nothing more posts until `ncl local-agents thread reset`. */
  root_held: number;
  /** 1 once the owner was told about the hold; until then each pass tries again. */
  hold_alerted: number;
  /** Links already posted live. */
  links_seen: string;
  updated_at: string;
}

export interface LocalAgentPost {
  id: number;
  thread_key: string;
  text: string;
  mode: LocalAgentMode;
  created_at: string;
  outcome: string | null;
  settled_at: string | null;
}

export function getLocalAgentBinding(claimId: string): Promise<LocalAgentBinding | undefined> {
  return getDb().get<LocalAgentBinding>('SELECT * FROM local_agent_bindings WHERE claim_id = ?', claimId);
}

/** False when the claim is already bound: a binding is replaced only by unbinding first. */
export async function insertLocalAgentBinding(row: LocalAgentBinding): Promise<boolean> {
  const result = await getDb().run(
    `INSERT OR IGNORE INTO local_agent_bindings (claim_id, scope, workgroup_id, label, approved_by, approved_at)
       VALUES (@claim_id, @scope, @workgroup_id, @label, @approved_by, @approved_at)`,
    row,
  );
  return result.changes > 0;
}

export async function deleteLocalAgentBinding(claimId: string): Promise<boolean> {
  const result = await getDb().run('DELETE FROM local_agent_bindings WHERE claim_id = ?', claimId);
  return result.changes > 0;
}

export function getLocalAgentThread(key: string): Promise<LocalAgentThread | undefined> {
  return getDb().get<LocalAgentThread>('SELECT * FROM local_agent_threads WHERE key = ?', key);
}

export async function upsertLocalAgentThread(row: LocalAgentThread): Promise<void> {
  await getDb().run(
    `INSERT INTO local_agent_threads
       (key, ref, claim_id, worker, worker_label, workgroup_id, root_ts, status, status_since, shown_status, shown_at,
        shown_mode, root_attempt_at, root_held, hold_alerted, links_seen, updated_at)
     VALUES
       (@key, @ref, @claim_id, @worker, @worker_label, @workgroup_id, @root_ts, @status, @status_since, @shown_status,
        @shown_at, @shown_mode, @root_attempt_at, @root_held, @hold_alerted, @links_seen, @updated_at)
     ON CONFLICT (key) DO UPDATE SET
       worker_label = excluded.worker_label, root_ts = excluded.root_ts, status = excluded.status,
       status_since = excluded.status_since, shown_status = excluded.shown_status, shown_at = excluded.shown_at,
       shown_mode = excluded.shown_mode, root_attempt_at = excluded.root_attempt_at, root_held = excluded.root_held,
       hold_alerted = excluded.hold_alerted,
       links_seen = excluded.links_seen, updated_at = excluded.updated_at`,
    row,
  );
}

export async function updateLocalAgentThreadShown(
  key: string,
  fields: { root_ts: string | null; shown_status: LocalAgentStatus; shown_at: string; shown_mode: LocalAgentMode },
): Promise<void> {
  await getDb().run(
    `UPDATE local_agent_threads
        SET root_ts = @root_ts, shown_status = @shown_status, shown_at = @shown_at, shown_mode = @shown_mode,
            root_attempt_at = CASE WHEN @shown_mode = 'live' THEN NULL ELSE root_attempt_at END
      WHERE key = @key`,
    { key, ...fields },
  );
}

export async function setLocalAgentRootAttempt(key: string, at: string | null): Promise<void> {
  await getDb().run('UPDATE local_agent_threads SET root_attempt_at = ? WHERE key = ?', at, key);
}

export async function holdLocalAgentThread(key: string): Promise<void> {
  await getDb().run('UPDATE local_agent_threads SET root_held = 1, hold_alerted = 0 WHERE key = ?', key);
}

export async function markLocalAgentHoldAlerted(key: string): Promise<void> {
  await getDb().run('UPDATE local_agent_threads SET hold_alerted = 1 WHERE key = ?', key);
}

/** Releases a held thread so its next pass posts a new root. False for a thread that is not held. */
export async function resetLocalAgentThread(ref: string): Promise<boolean> {
  const result = await getDb().run(
    `UPDATE local_agent_threads
        SET root_ts = NULL, root_attempt_at = NULL, root_held = 0, hold_alerted = 0, shown_status = NULL,
            shown_at = NULL, shown_mode = NULL
      WHERE ref = ? AND root_held = 1`,
    ref,
  );
  return result.changes > 0;
}

/**
 * Threads with something to show: a queued or interrupted post, or, while the channel is reserved, a status or mode
 * not yet shown or a live session with no root yet. A held thread waits for its reset once the owner was told.
 */
export function localAgentThreadsWithWork(): Promise<LocalAgentThread[]> {
  return getDb().all<LocalAgentThread>(
    `SELECT t.* FROM local_agent_threads t
       LEFT JOIN local_agent_channels c ON c.workgroup_id = t.workgroup_id
      WHERE (t.root_held = 1 AND t.hold_alerted = 0) OR (t.root_held = 0 AND (
            EXISTS (SELECT 1 FROM local_agent_posts p
                     WHERE p.thread_key = t.key AND (p.outcome IS NULL OR p.outcome = 'sending'))
         OR (c.workgroup_id IS NOT NULL AND (
               t.shown_status IS NULL OR t.shown_status != t.status
            OR t.shown_mode IS NOT (CASE WHEN c.live = 1 THEN 'live' ELSE 'dry' END)
            OR (c.live = 1 AND t.root_ts IS NULL AND t.status != 'done')))))
      ORDER BY t.updated_at`,
  );
}

export async function enqueueLocalAgentPost(
  threadKey: string,
  text: string,
  mode: LocalAgentMode,
  now: string,
): Promise<void> {
  await getDb().run(
    'INSERT INTO local_agent_posts (thread_key, text, mode, created_at) VALUES (?, ?, ?, ?)',
    threadKey,
    text,
    mode,
    now,
  );
}

export function unsettledLocalAgentPosts(threadKey: string): Promise<LocalAgentPost[]> {
  return getDb().all<LocalAgentPost>(
    'SELECT * FROM local_agent_posts WHERE thread_key = ? AND outcome IS NULL ORDER BY id',
    threadKey,
  );
}

/** Marks a post as being written, just before the write: one still marked on the next pass may have landed. */
export async function markLocalAgentPostSending(id: number, sending: boolean): Promise<void> {
  await getDb().run(
    sending
      ? "UPDATE local_agent_posts SET outcome = 'sending' WHERE id = ? AND outcome IS NULL"
      : "UPDATE local_agent_posts SET outcome = NULL WHERE id = ? AND outcome = 'sending'",
    id,
  );
}

/** A thread's posts a write was cut off for: settled unknown, never sent again. */
export async function settleInterruptedLocalAgentPosts(threadKey: string, now: string): Promise<void> {
  await getDb().run(
    "UPDATE local_agent_posts SET outcome = 'unknown', settled_at = ? WHERE thread_key = ? AND outcome = 'sending'",
    now,
    threadKey,
  );
}

export async function settleLocalAgentPost(id: number, outcome: string, now: string): Promise<void> {
  await getDb().run('UPDATE local_agent_posts SET outcome = ?, settled_at = ? WHERE id = ?', outcome, now, id);
}

/** Posts sent, or that may have been, to a workgroup's channel since `sinceIso`, for the channel-level cap. */
export async function sentLocalAgentPostsSince(workgroupId: string, sinceIso: string): Promise<number> {
  const row = await getDb().get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM local_agent_posts p JOIN local_agent_threads t ON t.key = p.thread_key
      WHERE t.workgroup_id = ? AND p.outcome IN ('sent', 'unknown') AND p.settled_at >= ?`,
    workgroupId,
    sinceIso,
  );
  return row?.n ?? 0;
}

/** The same text queued or shown in this thread, in this mode, since `sinceIso`. */
export async function hasRecentLocalAgentPost(
  threadKey: string,
  text: string,
  mode: LocalAgentMode,
  sinceIso: string,
): Promise<boolean> {
  const row = await getDb().get(
    `SELECT 1 FROM local_agent_posts
      WHERE thread_key = ? AND text = ? AND mode = ? AND created_at >= ?
        AND (outcome IS NULL OR outcome IN ('sent', 'dry-run', 'unknown'))`,
    threadKey,
    text,
    mode,
    sinceIso,
  );
  return row !== undefined;
}
