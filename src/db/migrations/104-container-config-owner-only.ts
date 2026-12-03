import type { Migration } from './index.js';

/** The last `owner_only` verdict read from a group's container.json; NULL for a group never seen protected. */
export const migration104: Migration = {
  version: 104,
  name: 'container-config-owner-only',
  sqliteOnly: true,
  up(db) {
    db.exec(`ALTER TABLE container_configs ADD COLUMN owner_only INTEGER;`);
  },
};
