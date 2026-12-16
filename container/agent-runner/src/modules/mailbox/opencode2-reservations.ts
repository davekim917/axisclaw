import { randomUUID } from 'node:crypto';

import { getOutboundDb } from '../../mailbox/sqlite/connection.js';
import { withoutLockWait } from './sqlite-lock.js';

export function openCode2TurnReader(db: ReturnType<typeof getOutboundDb>) {
  const read = db.prepare<{ turn_id: string }, [string, string]>(
    'SELECT turn_id FROM opencode2_prompt_reservations WHERE session_id = ? AND prompt_id = ?',
  );
  return (sessionID: string, promptId: string) => read.get(sessionID, promptId)?.turn_id ?? null;
}

export function openCode2Reservations(db = getOutboundDb()) {
  const read = openCode2TurnReader(db);
  const create =
    db.prepare(`INSERT INTO opencode2_turns (owner_key, turn_id, effort, effort_requested) VALUES (?, ?, ?, ?)
    ON CONFLICT(owner_key) DO NOTHING`);
  const owner = db.prepare('SELECT turn_id FROM opencode2_turns WHERE owner_key = ?');
  const bind = db.prepare(`INSERT INTO opencode2_prompt_reservations (session_id, prompt_id, turn_id, reserved_at)
    VALUES (?, ?, ?, ?) ON CONFLICT(session_id, prompt_id) DO NOTHING`);

  const persist = db.transaction(
    (sessionID: string, promptId: string, ownerKey: string, effort?: string, requested?: string) => {
      create.run(ownerKey, randomUUID(), effort ?? null, requested ?? null);
      const { turn_id: turnId } = owner.get(ownerKey) as { turn_id: string };
      bind.run(sessionID, promptId, turnId, new Date().toISOString());
      if (read(sessionID, promptId) !== turnId) throw new Error('Conflicting OpenCode prompt reservation');
      return { promptId, turnId };
    },
  );

  return (
    sessionID: string,
    signal: AbortSignal,
    promptId: string,
    ownerKey = promptId,
    effort?: string,
    requested?: string,
  ) => {
    signal.throwIfAborted();
    // A nested SQLite transaction only releases a savepoint. Dispatch must wait for the actual commit.
    if (db.inTransaction) throw new Error('OpenCode reservation requires its own transaction');
    if (!sessionID || !/^msg_.+/.test(promptId) || !/^(?:msg_|work:).+/.test(ownerKey))
      throw new Error('Invalid OpenCode reservation identity');
    return withoutLockWait(db, () => persist.immediate(sessionID, promptId, ownerKey, effort, requested));
  };
}
