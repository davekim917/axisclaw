import type { Migration } from './index.js';

export const migration109: Migration = {
  version: 109,
  name: 'continuation-launch',
  up(db) {
    db.exec(`
      ALTER TABLE sessions ADD COLUMN continuation_launch TEXT;
      CREATE TABLE continuation_alerts (
        session_id TEXT NOT NULL,
        authorization TEXT NOT NULL,
        agent_group_id TEXT NOT NULL,
        continuation_id TEXT NOT NULL,
        launches INTEGER NOT NULL,
        task TEXT,
        last_attempt_at TEXT,
        alerted_at TEXT,
        PRIMARY KEY (session_id, authorization)
      );
      CREATE INDEX pending_continuation_alerts
        ON continuation_alerts(last_attempt_at, session_id, authorization) WHERE alerted_at IS NULL;
    `);
  },
};
