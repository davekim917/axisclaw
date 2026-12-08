import { afterEach, describe, expect, it, vi } from 'vitest';

import { CODEX_FAMILY_DEFAULTS } from '../flag-parser.js';
import { log } from '../log.js';
import { spawnDenySnapshot } from '../spawn-model-denials.js';
import { migrateCentralDb } from '../main.js';
import { listDeniedModels } from './denied-models.js';
import { closeDb, getDb, initMigratedTestDb, initTestDb } from './index.js';
import { migrations } from './migrations/index.js';

async function insertDenial(provider: string, slug: string | Buffer): Promise<void> {
  await getDb().run(
    'INSERT INTO denied_models (provider, slug, reason, created_at) VALUES (?, ?, ?, ?)',
    provider,
    slug,
    'too costly',
    '2026-01-01T00:00:00.000Z',
  );
}

async function seedLegacyRows(): Promise<void> {
  await insertDenial('agy', Buffer.from('gemini-4-neon'));
  await insertDenial('codex', 'astra');
  await insertDenial('opencode', 'constructor');
}

async function expectBootOutcome(warn: ReturnType<typeof vi.spyOn>, error: ReturnType<typeof vi.spyOn>): Promise<void> {
  const rows = await listDeniedModels();
  expect(rows.filter((row) => typeof row.slug === 'string').map((row) => `${row.provider}/${row.slug}`)).toEqual([
    `codex/${CODEX_FAMILY_DEFAULTS.astra}`,
    'opencode/constructor',
  ]);
  expect(rows.filter((row) => typeof row.slug !== 'string')).toHaveLength(1);
  expect(warn).toHaveBeenCalledWith('Deny-list entry pinned to its concrete id', {
    from: { provider: 'codex', slug: 'astra', reason: 'too costly' },
    to: { provider: 'codex', slug: CODEX_FAMILY_DEFAULTS.astra },
  });
  const unenforced = error.mock.calls.map((call: unknown[]) => (call[1] as { slug?: unknown } | undefined)?.slug);
  expect(unenforced).toContain('constructor');
  expect(spawnDenySnapshot(rows, {}).map((row) => row.slug)).toEqual([CODEX_FAMILY_DEFAULTS.astra]);
}

describe('central DB boot: migrations, then the deny-list pass', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDb();
  });

  it('applies every migration to an empty ledger, then converts legacy rows on the next boot', async () => {
    await initTestDb();
    await migrateCentralDb();
    const applied = await getDb().all<{ name: string }>('SELECT name FROM schema_version ORDER BY version');
    expect(applied.map((row) => row.name)).toEqual(migrations.map((m) => m.name));
    await seedLegacyRows();
    const warn = vi.spyOn(log, 'warn');
    const error = vi.spyOn(log, 'error');

    await migrateCentralDb();

    await expectBootOutcome(warn, error);
  });

  it('still converts on a ledger that recorded the retired canonicalize-denied-models migration', async () => {
    await initMigratedTestDb();
    await getDb().run(
      "INSERT INTO schema_version (version, name, applied) VALUES (9999, 'canonicalize-denied-models', ?)",
      '2026-12-07T21:30:00.000Z',
    );
    await seedLegacyRows();
    const warn = vi.spyOn(log, 'warn');
    const error = vi.spyOn(log, 'error');

    await migrateCentralDb();

    await expectBootOutcome(warn, error);
  });
});
