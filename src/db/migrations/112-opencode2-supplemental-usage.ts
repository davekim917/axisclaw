import type { Migration } from './index.js';

export const migration112: Migration = {
  version: 112,
  name: 'opencode2-supplemental-usage',
  up(db) {
    // A separate bucket keeps the original conflict target valid for older hosts, even on non-OpenCode writes.
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_turn_usage_oc2_supplemental
      ON turn_usage(agent_group_id,session_id,turn_id,coalesce(model,''),substr(ts,1,10))
      WHERE provider='opencode2' AND usage_key IS NULL AND turn_credit=0`);
  },
};
