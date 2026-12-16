import type { Migration } from './index.js';

export const migration111: Migration = {
  version: 111,
  name: 'usage-credit',
  up(db) {
    const columns = new Set(
      (db.prepare("PRAGMA table_info('turn_usage')").all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (!columns.has('usage_key')) db.exec('ALTER TABLE turn_usage ADD COLUMN usage_key TEXT');
    if (!columns.has('turn_credit'))
      db.exec('ALTER TABLE turn_usage ADD COLUMN turn_credit INTEGER NOT NULL DEFAULT 1');
    db.exec(`
      CREATE TABLE IF NOT EXISTS opencode2_usage_keys (
        agent_group_id TEXT NOT NULL, session_id TEXT NOT NULL, usage_key TEXT NOT NULL,
        ledger_id INTEGER NOT NULL REFERENCES turn_usage(id) ON DELETE CASCADE,
        PRIMARY KEY(agent_group_id, session_id, usage_key)
      );
      CREATE INDEX IF NOT EXISTS idx_oc2_usage_ledger ON opencode2_usage_keys(ledger_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_turn_usage_oc2_model
        ON turn_usage(agent_group_id,session_id,turn_id,coalesce(model,''),substr(ts,1,10)) WHERE provider='opencode2' AND usage_key IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_turn_usage_oc2_key
        ON turn_usage(agent_group_id,session_id,usage_key) WHERE provider='opencode2';
      CREATE UNIQUE INDEX IF NOT EXISTS idx_turn_usage_oc2_credit
        ON turn_usage(agent_group_id,session_id,turn_id) WHERE provider='opencode2' AND turn_credit=1 AND usage_key IS NOT NULL;
    `);
  },
};
