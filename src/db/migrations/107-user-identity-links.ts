import type Database from 'better-sqlite3';
import type { Migration } from './index.js';

/**
 * Canonical cross-platform identity links: rows sharing a `person_id` are explicitly declared by the host operator
 * to belong to the same human (e.g. `discord:<id>` ↔ `slack-<ws>:<id>`).
 */
export const migration107: Migration = {
  version: 107,
  name: 'user-identity-links',
  up(db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS user_identity_links (
        user_id    TEXT PRIMARY KEY,
        person_id  TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_user_identity_links_person ON user_identity_links(person_id);
    `);
  },
};
