import type Database from 'better-sqlite3';
import type { Migration } from './index.js';

/**
 * Supersedes unused `thread_snoozes` (migration 054) with per-user Finish-Line Desk triage state (`done` or
 * timed `snoozed`), keyed by the workgroup-scoped opaque thread key and user id. Records the thread's activity
 * stamp at triage time so any new activity automatically reopens the thread without mutating sessions or containers.
 */
export const migration106: Migration = {
  version: 106,
  name: 'desk-triage',
  up(db: Database.Database) {
    db.exec(`
      DROP TABLE IF EXISTS thread_snoozes;
      CREATE TABLE IF NOT EXISTS desk_triage (
        thread_key  TEXT NOT NULL,
        user_id     TEXT NOT NULL,
        state       TEXT NOT NULL CHECK (state IN ('done', 'snoozed')),
        at_activity TEXT,
        until_at    TEXT,
        updated_at  TEXT NOT NULL,
        PRIMARY KEY (thread_key, user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_desk_triage_user ON desk_triage(user_id);
    `);
  },
};
