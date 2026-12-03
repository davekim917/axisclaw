/** Relays the host posted in the owner's Slack name, by the owner-posting agent, channel and message ts. */
import { getDb } from './connection.js';

export async function recordHostOwnerRelay(ownerAgent: string, channel: string, ts: string): Promise<void> {
  await getDb().run(
    'INSERT OR IGNORE INTO host_owner_relays (owner_agent, channel, ts, posted_at) VALUES (?, ?, ?, ?)',
    ownerAgent,
    channel,
    ts,
    new Date().toISOString(),
  );
}

export async function isHostOwnerRelay(ownerAgent: string, channel: string, ts: string): Promise<boolean> {
  const row = await getDb().get<{ hit: number }>(
    'SELECT 1 AS hit FROM host_owner_relays WHERE owner_agent = ? AND channel = ? AND ts = ?',
    ownerAgent,
    channel,
    ts,
  );
  return row !== undefined;
}
