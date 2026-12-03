import type Database from 'better-sqlite3';
import type { Migration } from './index.js';

/** A Slack channel reserved as one workgroup's read-only local-agents status channel; `live = 0` is dry-run. */
export const migration102: Migration = {
  version: 102,
  name: 'local-agent-channels',
  up(db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS local_agent_channels (
        platform_id  TEXT PRIMARY KEY,
        workgroup_id TEXT NOT NULL UNIQUE REFERENCES workgroups(id) ON DELETE CASCADE,
        poster       TEXT NOT NULL,
        team_id      TEXT NOT NULL,
        live         INTEGER NOT NULL DEFAULT 0 CHECK (live IN (0, 1)),
        created_at   TEXT NOT NULL
      );
    `);
  },
};
