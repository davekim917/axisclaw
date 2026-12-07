import type Database from 'better-sqlite3';

import { log } from '../../log.js';
import { canonicalDenialFor } from '../denied-models.js';
import type { Migration } from './index.js';

/**
 * Deny-list entries are concrete model ids compared as stored. Rewrites each older entry (an alias word, a dated
 * snapshot, a provider in another case) to that form once; an entry that cannot be pinned to one concrete id stays,
 * matches nothing, and is reported here and by `ncl denied-models list`.
 */
export const migration108: Migration = {
  version: 108,
  name: 'canonicalize-denied-models',
  up(db: Database.Database) {
    const rows = db.prepare('SELECT provider, slug, reason, created_at FROM denied_models').all() as Array<{
      provider: string;
      slug: string;
      reason: string | null;
      created_at: string;
    }>;
    const remove = db.prepare('DELETE FROM denied_models WHERE provider = ? AND slug = ?');
    const insert = db.prepare(
      'INSERT OR IGNORE INTO denied_models (provider, slug, reason, created_at) VALUES (?, ?, ?, ?)',
    );
    for (const row of rows) {
      const canonical = canonicalDenialFor(row);
      if (!canonical) {
        log.error('Deny-list entry is not one concrete model id; it matches nothing', {
          provider: row.provider,
          slug: row.slug,
          remedy: 'ncl denied-models remove, then add the concrete id',
        });
        continue;
      }
      if (canonical.provider === row.provider && canonical.slug === row.slug) continue;
      remove.run(row.provider, row.slug);
      insert.run(canonical.provider, canonical.slug, row.reason, row.created_at);
      log.info('Deny-list entry pinned to its concrete id', { from: row, to: canonical });
    }
  },
};
