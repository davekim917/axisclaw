import type { Migration } from './index.js';

/**
 * The claims self-heal ladder, keyed by the claim it climbs. The claim file is agent-written, so a rung recorded there
 * could be reset or forged by the agent it disciplines. `claim_self_heal_seed` holds one row once the first scan has
 * carried the stamps already in claim files over, after which no claim file is read for stamps again.
 */
export const migration114: Migration = {
  version: 114,
  name: 'claim-self-heal-ladder',
  up(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS claim_self_heal_ladder (
        workgroup_id  TEXT NOT NULL,
        slug          TEXT NOT NULL,
        nudge_count   INTEGER NOT NULL DEFAULT 0,
        nudged_at     TEXT,
        exhausted_at  TEXT,
        exhausted_by  TEXT CHECK (exhausted_by IN ('takeover', 'escalated')),
        unresolved_at TEXT,
        claimed_at_raw        TEXT,
        claimed_at_first_seen TEXT,
        updated_at    TEXT NOT NULL,
        PRIMARY KEY (workgroup_id, slug),
        CHECK ((exhausted_at IS NULL) = (exhausted_by IS NULL))
      );
      CREATE TABLE IF NOT EXISTS claim_self_heal_seed (
        id        INTEGER PRIMARY KEY CHECK (id = 1),
        seeded_at TEXT NOT NULL,
        rows      INTEGER NOT NULL
      );
    `);
  },
};
