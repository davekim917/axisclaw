import { getInboundDb, getOutboundDb } from './connection.js';
import { createOutboundRecord } from '../model.generated.js';
import type { OutboundWrite } from '../types.js';

/**
 * A stopped task fire's outcome rows and the completion of its events, in one transaction, so a crash leaves all of
 * them or none. Sequences follow the outbound rule (odd, above both mailboxes' maximum), as sqliteWriteMessageOut
 * allocates them.
 */
export function sqliteEndTaskEvents(outcomes: OutboundWrite[], completeIds: string[]): void {
  const outbound = getOutboundDb();
  const now = (): string => new Date().toISOString();
  const maxSeq = (db: ReturnType<typeof getOutboundDb>, table: string): number =>
    (db.prepare(`SELECT COALESCE(MAX(seq), 0) AS value FROM ${table}`).get() as { value: number }).value;
  const insert = outbound.prepare(
    `INSERT INTO messages_out (id, seq, in_reply_to, timestamp, deliver_after, recurrence, kind, platform_id,
       channel_type, thread_id, content)
     VALUES ($id, $seq, $inReplyTo, $timestamp, $deliverAfter, $recurrence, $kind, $platformId, $channelType,
       $threadId, $content)`,
  );
  const ack = outbound.prepare(
    "INSERT OR REPLACE INTO processing_ack (message_id, status, status_changed) VALUES (?, 'completed', ?)",
  );
  outbound.exec('BEGIN IMMEDIATE');
  try {
    for (const outcome of outcomes) {
      const max = Math.max(maxSeq(outbound, 'messages_out'), maxSeq(getInboundDb(), 'messages_in'));
      const row = createOutboundRecord(outcome, max % 2 === 0 ? max + 1 : max + 2, now());
      insert.run({
        $id: row.id,
        $seq: row.sequence,
        $inReplyTo: row.inReplyTo,
        $timestamp: row.timestamp,
        $deliverAfter: row.deliverAfter,
        $recurrence: row.recurrence,
        $kind: row.kind,
        $platformId: row.platformId,
        $channelType: row.channelType,
        $threadId: row.threadId,
        $content: row.content,
      });
    }
    for (const id of completeIds) ack.run(id, now());
    outbound.exec('COMMIT');
  } catch (error) {
    outbound.exec('ROLLBACK');
    throw error;
  }
}
