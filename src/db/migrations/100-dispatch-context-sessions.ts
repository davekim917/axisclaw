import type Database from 'better-sqlite3';
import type { Migration } from './index.js';

export const migration100: Migration = {
  version: 100,
  name: 'dispatch-context-sessions',
  up(db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS dispatch_context_sessions (
        agent_group_id  TEXT NOT NULL,
        series_id       TEXT NOT NULL,
        session_id      TEXT NOT NULL,
        thread_key          TEXT,
        messaging_group_id  TEXT,
        thread_id           TEXT,
        context_key         TEXT,
        origin_session_id   TEXT,
        brief               TEXT,
        created_at          TEXT NOT NULL,
        PRIMARY KEY (agent_group_id, series_id)
      );
      CREATE INDEX IF NOT EXISTS idx_dispatch_context_sessions_thread
        ON dispatch_context_sessions (agent_group_id, messaging_group_id, thread_id);
    `);
  },
};
