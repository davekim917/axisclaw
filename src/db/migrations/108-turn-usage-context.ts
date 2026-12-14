import type { Migration } from './index.js';

export const migration108: Migration = {
  version: 108,
  name: 'turn-usage-context',
  up(db) {
    const columns = new Set(
      (db.prepare("PRAGMA table_info('turn_usage')").all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (!columns.has('context_start_tokens')) db.exec('ALTER TABLE turn_usage ADD COLUMN context_start_tokens INTEGER');
    if (!columns.has('compactions_json')) db.exec('ALTER TABLE turn_usage ADD COLUMN compactions_json TEXT');
  },
};
