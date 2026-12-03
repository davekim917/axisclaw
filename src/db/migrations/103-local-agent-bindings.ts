import type Database from 'better-sqlite3';
import type { Migration } from './index.js';

/**
 * Local-agents posting state. A binding (one claim, owner-approved) is the only thing that maps a local session to a
 * workgroup; threads hold each session's root post and status; posts is the outbox of fixed-label thread lines, each
 * tagged with the channel's mode when it was queued so a dry-run line is never posted live.
 * `local_agent_channels.audience`, when set, is the exact member list a post requires.
 */
export const migration103: Migration = {
  version: 103,
  name: 'local-agent-bindings',
  up(db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS local_agent_bindings (
        claim_id     TEXT PRIMARY KEY,
        scope        TEXT NOT NULL,
        workgroup_id TEXT NOT NULL REFERENCES workgroups(id) ON DELETE CASCADE,
        label        TEXT NOT NULL,
        approved_by  TEXT NOT NULL,
        approved_at  TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS local_agent_threads (
        key           TEXT PRIMARY KEY,
        ref           TEXT NOT NULL UNIQUE,
        claim_id      TEXT NOT NULL,
        worker        TEXT,
        worker_label  TEXT,
        workgroup_id  TEXT NOT NULL REFERENCES workgroups(id) ON DELETE CASCADE,
        root_ts       TEXT,
        status        TEXT NOT NULL CHECK (status IN ('working', 'idle', 'waiting', 'done')),
        status_since  TEXT NOT NULL,
        shown_status  TEXT,
        shown_at      TEXT,
        shown_mode    TEXT CHECK (shown_mode IN ('dry', 'live')),
        root_attempt_at TEXT,
        root_held     INTEGER NOT NULL DEFAULT 0,
        hold_alerted  INTEGER NOT NULL DEFAULT 0,
        links_seen    TEXT NOT NULL DEFAULT '[]',
        updated_at    TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS local_agent_posts (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_key  TEXT NOT NULL REFERENCES local_agent_threads(key) ON DELETE CASCADE,
        text        TEXT NOT NULL,
        mode        TEXT NOT NULL CHECK (mode IN ('dry', 'live')),
        created_at  TEXT NOT NULL,
        outcome     TEXT,
        settled_at  TEXT
      );
      CREATE INDEX IF NOT EXISTS local_agent_posts_unsettled ON local_agent_posts (thread_key) WHERE outcome IS NULL;
    `);
    const columns = new Set(
      (db.prepare('PRAGMA table_info(local_agent_channels)').all() as { name: string }[]).map((c) => c.name),
    );
    if (!columns.has('audience')) db.exec('ALTER TABLE local_agent_channels ADD COLUMN audience TEXT');
  },
};
