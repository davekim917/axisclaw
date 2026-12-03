import type { Migration } from './index.js';

/**
 * Relays the host posted in the owner's Slack name. Read only before an owner edit: a channel keeps its id when it goes
 * private, so a token that could read a relay's mark when it was posted may later be refused, and only this record
 * still names the message.
 */
export const migration105: Migration = {
  version: 105,
  name: 'host-owner-relays',
  up(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS host_owner_relays (
        owner_agent TEXT NOT NULL,
        channel     TEXT NOT NULL,
        ts          TEXT NOT NULL,
        posted_at   TEXT NOT NULL,
        PRIMARY KEY (owner_agent, channel, ts)
      ) WITHOUT ROWID;
    `);
  },
};
