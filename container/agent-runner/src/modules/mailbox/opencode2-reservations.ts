import { randomUUID } from 'node:crypto';

import { getOutboundDb } from '../../mailbox/sqlite/connection.js';

export function openCode2Reservations(db = getOutboundDb()) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS opencode2_turns (
      owner_key TEXT NOT NULL PRIMARY KEY,
      turn_id TEXT NOT NULL UNIQUE
    );
    CREATE TABLE IF NOT EXISTS opencode2_prompt_reservations (
      session_id TEXT NOT NULL,
      prompt_id TEXT NOT NULL,
      turn_id TEXT NOT NULL REFERENCES opencode2_turns(turn_id),
      reserved_at TEXT NOT NULL,
      PRIMARY KEY (session_id, prompt_id)
    );
  `);

  const create = db.prepare(`INSERT INTO opencode2_turns (owner_key, turn_id) VALUES (?, ?)
    ON CONFLICT(owner_key) DO NOTHING`);
  const owner = db.prepare('SELECT turn_id FROM opencode2_turns WHERE owner_key = ?');
  const bind = db.prepare(`INSERT INTO opencode2_prompt_reservations (session_id, prompt_id, turn_id, reserved_at)
    VALUES (?, ?, ?, ?) ON CONFLICT(session_id, prompt_id) DO NOTHING`);
  const read = db.prepare('SELECT turn_id FROM opencode2_prompt_reservations WHERE session_id = ? AND prompt_id = ?');

  const persist = db.transaction((sessionID: string, promptId: string, ownerKey: string) => {
    create.run(ownerKey, randomUUID());
    const { turn_id: turnId } = owner.get(ownerKey) as { turn_id: string };
    bind.run(sessionID, promptId, turnId, new Date().toISOString());
    const row = read.get(sessionID, promptId) as { turn_id: string } | null;
    if (row?.turn_id !== turnId) throw new Error('Conflicting OpenCode prompt reservation');
    return { promptId, turnId };
  });

  return (sessionID: string, signal: AbortSignal, promptId: string, ownerKey = promptId) => {
    signal.throwIfAborted();
    // A nested SQLite transaction only releases a savepoint. Dispatch must wait for the actual commit.
    if (db.inTransaction) throw new Error('OpenCode reservation requires its own transaction');
    if (!sessionID || !/^msg_.+/.test(promptId) || !/^(?:msg_|work:).+/.test(ownerKey))
      throw new Error('Invalid OpenCode reservation identity');
    return persist.immediate(sessionID, promptId, ownerKey);
  };
}
