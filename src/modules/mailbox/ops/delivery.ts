import type Database from 'better-sqlite3';
import fs from 'fs';

export interface OutboundMessage {
  id: string;
  seq: number | null;
  kind: string;
  platform_id: string | null;
  channel_type: string | null;
  thread_id: string | null;
  content: string;
  in_reply_to: string | null;
}

/**
 * Bodies of the due rows among `ids`. The caller names what is outstanding, because the table keeps every message the
 * session ever sent. `rowid` keeps rows with one timestamp in the order they were written.
 */
export function getDueOutboundMessages(db: Database.Database, ids: readonly string[]): OutboundMessage[] {
  if (ids.length === 0) return [];
  return db
    .prepare(
      `SELECT * FROM messages_out
       WHERE id IN (SELECT value FROM json_each(?))
         AND (deliver_after IS NULL OR datetime(deliver_after) <= datetime('now'))
       ORDER BY timestamp ASC, rowid ASC`,
    )
    .all(JSON.stringify(ids)) as OutboundMessage[];
}

/**
 * Every id in `messages_out`, due or not: a session is armed quiet only when
 * nothing is outstanding, and a future row sits in a file that may never change.
 */
export function listOutboundMessageIds(db: Database.Database): string[] {
  return (db.prepare('SELECT id FROM messages_out').all() as Array<{ id: string }>).map((row) => row.id);
}

export function getDeliveredIds(db: Database.Database): Set<string> {
  return new Set(
    (db.prepare('SELECT message_out_id FROM delivered').all() as Array<{ message_out_id: string }>).map(
      (r) => r.message_out_id,
    ),
  );
}

/**
 * 'pending' (gate awaiting a human) is INSERT OR IGNORE so it never clobbers
 * an existing row; 'delivered'/'failed' must overwrite 'pending' so the
 * container's awaitDeliveryAck sees the final decision.
 */
export function markPending(db: Database.Database, messageOutId: string): void {
  // Bound ISO like the resolving writers that overwrite this column.
  db.prepare(
    "INSERT OR IGNORE INTO delivered (message_out_id, platform_message_id, status, delivered_at) VALUES (?, NULL, 'pending', ?)",
  ).run(messageOutId, new Date().toISOString());
}

export function markDelivered(
  db: Database.Database,
  messageOutId: string,
  platformMessageId: string | null,
  taskListRoute?: string,
): void {
  db.prepare(
    `INSERT INTO delivered (message_out_id, platform_message_id, status, delivered_at, task_list_route)
     VALUES (?, ?, 'delivered', ?, ?)
     ON CONFLICT(message_out_id) DO UPDATE SET
       platform_message_id = excluded.platform_message_id,
       status = 'delivered',
       error = NULL,
       delivered_at = excluded.delivered_at,
       task_list_route = COALESCE(excluded.task_list_route, delivered.task_list_route)`,
  ).run(messageOutId, platformMessageId ?? null, new Date().toISOString(), taskListRoute ?? null);
}

export interface PendingDeliveryRefusalNotice {
  message_out_id: string;
  error: string;
  refusal_notice_seq: number;
}

export function pendingDeliveryRefusalNotices(db: Database.Database): PendingDeliveryRefusalNotice[] {
  return db
    .prepare('SELECT message_out_id, error, refusal_notice_seq FROM delivered WHERE refusal_notice_seq IS NOT NULL')
    .all() as PendingDeliveryRefusalNotice[];
}

export function clearDeliveryRefusalNotice(db: Database.Database, messageOutId: string): void {
  db.prepare('UPDATE delivered SET refusal_notice_seq = NULL WHERE message_out_id = ?').run(messageOutId);
}

/** The runner derives the same id to hold the notice of a failure its own tool reports (`db/delivery-acks.ts`). */
export const DELIVERY_FAILED_NOTICE_PREFIX = 'delivery-failed-';

/**
 * Notices that the place `msg` goes to fails, queued before `msg` was written and with nobody but the host heard from
 * since. Order is read from outbound seqs on one side and inbound seqs on the other: the two are not one sequence.
 */
export function countFailureNoticesBefore(
  db: Database.Database,
  msg: Pick<OutboundMessage, 'seq' | 'channel_type' | 'platform_id'>,
): number {
  return (
    db
      .prepare(
        `WITH rows AS (
           SELECT id, seq, kind, CASE WHEN json_valid(content) THEN content ELSE '{}' END AS content FROM messages_in
         )
         SELECT COUNT(*) AS told FROM rows AS notice
          WHERE substr(notice.id, 1, ${DELIVERY_FAILED_NOTICE_PREFIX.length}) = '${DELIVERY_FAILED_NOTICE_PREFIX}'
            AND json_extract(notice.content, '$._system.failed_channel_type') IS ?
            AND json_extract(notice.content, '$._system.failed_platform_id') IS ?
            AND json_extract(notice.content, '$._system.told_through_seq') < ?
            AND NOT EXISTS (
              SELECT 1 FROM rows AS heard
               WHERE heard.seq > notice.seq AND heard.kind <> 'system'
                 AND json_extract(heard.content, '$.senderId') IS NOT 'system'
            )`,
      )
      .get(msg.channel_type, msg.platform_id, msg.seq ?? Number.MAX_SAFE_INTEGER) as { told: number }
  ).told;
}

export function markDeliveryFailed(
  db: Database.Database,
  messageOutId: string,
  errorMessage?: string,
  refusalNoticeSeq?: number,
): void {
  db.prepare(
    `INSERT INTO delivered (message_out_id, platform_message_id, status, error, delivered_at, refusal_notice_seq)
     VALUES (?, NULL, 'failed', ?, ?, ?)
     ON CONFLICT(message_out_id) DO UPDATE SET
       status = 'failed',
       platform_message_id = NULL,
       error = excluded.error,
       gate_receipt = NULL,
       refusal_notice_seq = COALESCE(excluded.refusal_notice_seq, delivered.refusal_notice_seq),
       delivered_at = excluded.delivered_at`,
  ).run(messageOutId, errorMessage ?? null, new Date().toISOString(), refusalNoticeSeq ?? null);
}

/** Records a failure only over no row or a 'pending' one: a request already answered keeps its answer and its time. */
export function markDeliveryFailedIfUnsettled(db: Database.Database, messageOutId: string, errorMessage: string): void {
  db.prepare(
    `INSERT INTO delivered (message_out_id, platform_message_id, status, error, delivered_at)
     VALUES (?, NULL, 'failed', ?, ?)
     ON CONFLICT(message_out_id) DO UPDATE SET
       status = 'failed',
       error = excluded.error,
       gate_receipt = NULL,
       delivered_at = excluded.delivered_at
     WHERE delivered.status = 'pending'`,
  ).run(messageOutId, errorMessage, new Date().toISOString());
}

/**
 * Approves a gate. `receipt` names the exact request the card was rendered from; the waiting hook releases only when
 * it matches the request it filed, so null (a card posted before receipts existed) releases nothing on a current hook.
 */
export function markGateApproved(db: Database.Database, messageOutId: string, receipt: string | null): void {
  db.prepare(
    `INSERT INTO delivered (message_out_id, platform_message_id, status, gate_receipt, delivered_at)
     VALUES (?, NULL, 'delivered', ?, ?)
     ON CONFLICT(message_out_id) DO UPDATE SET
       status = 'delivered',
       error = NULL,
       gate_receipt = excluded.gate_receipt,
       delivered_at = excluded.delivered_at`,
  ).run(messageOutId, receipt, new Date().toISOString());
}

/** Mark an existing delivered lifecycle row as terminal without changing its delivery identity. */
export function markLifecycleTerminal(db: Database.Database, messageOutId: string): boolean {
  const result = db
    .prepare(
      `UPDATE delivered
       SET lifecycle_terminal_at = COALESCE(lifecycle_terminal_at, ?)
       WHERE message_out_id = ? AND status = 'delivered'`,
    )
    .run(new Date().toISOString(), messageOutId);
  return result.changes > 0;
}

/**
 * Path-level (answered BEFORE any handle opens, and for sessions with no
 * mailbox). `null` means "do not arm": absent, unreadable, or a hot journal,
 * whose pending rollback makes the stat ambiguous.
 */
export function outboundStorageStat(dbPath: string): { mtimeNs: bigint; size: number } | null {
  try {
    if (fs.existsSync(`${dbPath}-journal`)) return null;
    const stat = fs.statSync(dbPath, { bigint: true });
    return { mtimeNs: stat.mtimeNs, size: Number(stat.size) };
  } catch {
    return null;
  }
}
