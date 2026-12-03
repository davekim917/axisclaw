import type Database from 'better-sqlite3';
import type { Migration } from './index.js';

/**
 * `sent_strict` is 1 when `sent_name` was a platform's strict form of a title, sent after it refused the usual form: a
 * later proposal whose strict form is that name is already on the thread and needs no send.
 */
export const migration101: Migration = {
  version: 101,
  name: 'thread-title-sent-strict',
  up(db: Database.Database) {
    db.exec(`ALTER TABLE thread_titles ADD COLUMN sent_strict INTEGER NOT NULL DEFAULT 0;`);
  },
};
