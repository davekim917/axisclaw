/** Narrow named reads returning on-disk row shapes, so callers' mapping code is unchanged. */
import { getInboundDb, getOutboundDb, openInboundDb } from '../../mailbox/sqlite/connection.js';

export interface DestinationRow {
  name: string;
  display_name: string | null;
  type: 'channel' | 'agent';
  channel_type: string | null;
  platform_id: string | null;
  agent_group_id: string | null;
}

export function getDestinationRows(): DestinationRow[] {
  return getInboundDb().prepare('SELECT * FROM destinations ORDER BY name').all() as DestinationRow[];
}

export function findDestinationRowByName(name: string): DestinationRow | undefined {
  return getInboundDb().prepare('SELECT * FROM destinations WHERE name = ?').get(name) as DestinationRow | undefined;
}

export function findDestinationRowByRouting(channelType: string, platformId: string): DestinationRow | undefined {
  const db = getInboundDb();
  return channelType === 'agent'
    ? (db.prepare("SELECT * FROM destinations WHERE type = 'agent' AND agent_group_id = ?").get(platformId) as
        | DestinationRow
        | undefined)
    : (db
        .prepare("SELECT * FROM destinations WHERE type = 'channel' AND channel_type = ? AND platform_id = ?")
        .get(channelType, platformId) as DestinationRow | undefined);
}

export interface RecapRow {
  timestamp: string;
  content: string;
}

/** Completed chat turns the user sent, newest first. Throws if the table is absent. */
export function readRecapInboundRows(limit: number): RecapRow[] {
  return getInboundDb()
    .prepare(
      `SELECT timestamp, content FROM messages_in
         WHERE kind IN ('chat', 'chat-sdk')
           AND status = 'completed'
         ORDER BY timestamp DESC
         LIMIT ?`,
    )
    .all(limit) as RecapRow[];
}

/** Chat replies this session wrote, newest first. Throws if the table is absent. */
export function readRecapOutboundRows(limit: number): RecapRow[] {
  return getOutboundDb()
    .prepare(
      `SELECT timestamp, content FROM messages_out
         WHERE kind = 'chat'
         ORDER BY timestamp DESC
         LIMIT ?`,
    )
    .all(limit) as RecapRow[];
}

export interface DeliveredRow {
  status: string;
  platform_message_id: string | null;
  error: string | null;
  /** Absent when the host predates gate receipts. */
  gate_receipt?: string | null;
}

/** The host's delivery verdict for one outbound row, or undefined until it lands. */
export function readDeliveredRow(messageOutId: string): DeliveredRow | undefined {
  // `*`, not a column list: a host that predates a column must read as that column absent, not as a failed query.
  return getInboundDb().prepare('SELECT * FROM delivered WHERE message_out_id = ?').get(messageOutId) as
    | DeliveredRow
    | undefined;
}

/** One outbound row's kind and stored content, or undefined when there is none. */
export function readOutboundRow(id: string): { kind: string; content: string } | undefined {
  return (
    (getOutboundDb().prepare('SELECT kind, content FROM messages_out WHERE id = ?').get(id) as {
      kind: string;
      content: string;
    } | null) ?? undefined
  );
}

/** The stored content of one outbound row, or undefined when there is none. */
export function readOutboundContent(id: string): string | undefined {
  return readOutboundRow(id)?.content;
}

/** Highest outbound seq written so far, 0 when none — a watermark for `hasChatOutboundAfter`. */
export function maxOutboundSeq(): number {
  const row = getOutboundDb().prepare('SELECT MAX(seq) AS seq FROM messages_out').get() as { seq: number | null };
  return row.seq ?? 0;
}

/**
 * Whether a reply the PERSON can read was written after `seq`. Asked of the DB because the MCP server writes
 * from its own process. Matches loosely and fails open (unreadable DB = true): a false "no" makes the agent
 * reply twice. Counts chat/chat-sdk rows and `request_choice` system cards in the person's channel and
 * platform, in ANY thread: no single authority decides a reply's thread.
 */
export function hasChatOutboundAfter(
  seq: number,
  conversation: { channelType: string | null; platformId: string | null },
): boolean {
  try {
    const db = getOutboundDb();
    const base = 'SELECT 1 FROM messages_out WHERE seq > ?1';
    const chat = "kind IN ('chat', 'chat-sdk')";
    const card = "kind = 'system' AND json_extract(content, '$.action') = 'request_choice'";
    const cardTo = "json_extract(content, '$.platformId')";
    if (conversation.channelType === null || conversation.platformId === null) {
      return (
        db.prepare(`${base} AND ((${chat} AND channel_type IS NOT 'agent') OR (${card})) LIMIT 1`).get(seq) != null
      );
    }
    return (
      db
        .prepare(
          `${base} AND ((${chat} AND channel_type = ?2 AND platform_id = ?3)
             OR (${card} AND (${cardTo} IS NULL
               OR (${cardTo} = ?3 AND json_extract(content, '$.channelType') = ?2)))) LIMIT 1`,
        )
        .get(seq, conversation.channelType, conversation.platformId) != null
    );
  } catch {
    return true;
  }
}

/**
 * Every wake written before `seq` and not yet run to an end, due or not: `wait` wakes and the host's recovery wakes.
 * One claimed by the current batch is included. A wake written after it is for later work.
 */
export function unfinishedWakeIdsBefore(seq: number): string[] {
  const inbound = openInboundDb();
  try {
    const ids = inbound
      .prepare(
        `SELECT id FROM messages_in WHERE status = 'pending' AND seq < ?
           AND (id LIKE 'schedule-wake-%' OR id LIKE 'ceiling-respawn-%' OR id LIKE 'reap-respawn-%'
             OR id LIKE 'host-restart-%' OR id LIKE 'provider-heal-%')`,
      )
      .all(seq) as Array<{ id: string }>;
    const ended = new Set(
      (
        getOutboundDb()
          .prepare("SELECT message_id FROM processing_ack WHERE status IN ('completed', 'failed', 'script-skip:error')")
          .all() as Array<{ message_id: string }>
      ).map(({ message_id }) => message_id),
    );
    return ids.map(({ id }) => id).filter((id) => !ended.has(id));
  } finally {
    inbound.close();
  }
}

/** Is a `wait` wake still pending and not yet due? Fresh handle: the host writes continuously. bun:sqlite returns null for a missing row. */
export function hasFutureSelfWake(): boolean {
  const db = openInboundDb();
  try {
    return (
      db
        .prepare(
          `SELECT 1 FROM messages_in
            WHERE id LIKE 'schedule-wake-%' AND status = 'pending'
              AND process_after IS NOT NULL AND datetime(process_after) > datetime('now')
            LIMIT 1`,
        )
        .get() != null
    );
  } finally {
    db.close();
  }
}
