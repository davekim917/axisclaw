/**
 * The operator blocklist, on the async driver (seam 3 PR 5d).
 *
 * This leaf had no test file before the conversion, and no caller's suite
 * exercises its SQL — `cli/resources/denied-models.ts`, `cli/resources/groups.ts`
 * and `modules/self-mod/apply.ts` all mock it. Converting the four statements
 * from `db.prepare(...).all/get/run` to `getDb().all/get/run` changes how the
 * POSITIONAL parameters reach better-sqlite3 (the driver spreads them), and the
 * `listDeniedModels` branch means one export binds a different number of them
 * per call. A dropped binding there would silently make the blocklist read
 * empty, which fails OPEN — the operator's "no" stops being enforced — so both
 * branches and every ordering are pinned here.
 *
 * Schema comes from migration 039 itself rather than a restated CREATE TABLE,
 * so the fixture cannot drift from the live one.
 */
import fs from 'fs';
import path from 'path';

import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  addDeniedModel,
  canonicalDenialFor,
  canonicalizeDeniedModels,
  canonicalModelId,
  denyAliasTable,
  findDenial,
  isValidDenial,
  getDenialFor,
  getDeniedModel,
  isDeniedModel,
  listDeniedModels,
  removeDeniedModel,
} from './denied-models.js';
import { CODEX_FAMILY_DEFAULTS, DEFAULT_FABLE_MODEL } from '../flag-parser.js';
import { closeDb, getDb, initTestDb } from './index.js';
import { migration039 } from './migrations/039-denied-models.js';
import { knownModelProviders } from '../providers/default-models.js';

/** Migration 039's `up` only ever calls `exec`, so a recorder captures its exact DDL. */
function migration039Ddl(): string {
  const statements: string[] = [];
  migration039.up({ exec: (sql: string) => statements.push(sql) } as unknown as Database.Database);
  return statements.join('\n');
}

describe('the denied-models blocklist on the async driver', () => {
  beforeEach(async () => {
    await initTestDb();
    await getDb().exec(migration039Ddl());
  });
  afterEach(() => closeDb());

  it('records a denial with its reason and reads it back by (provider, slug)', async () => {
    await addDeniedModel('opencode', 'some-model', 'too expensive');

    const row = await getDeniedModel('opencode', 'some-model');
    expect(row).toMatchObject({ provider: 'opencode', slug: 'some-model', reason: 'too expensive' });
    expect(row!.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
  });

  it('matches across the context-window suffix, so an alias resolving to the [1m] id hits a bare entry', async () => {
    await addDeniedModel('claude', 'claude-opus-4-7', null);

    expect((await getDenialFor('claude', 'opus47'))?.slug).toBe('claude-opus-4-7');
    expect((await getDenialFor('claude', 'claude-opus-4-7[1m]'))?.slug).toBe('claude-opus-4-7');
    expect(await getDenialFor('claude', 'claude-opus-4-6[1m]')).toBeUndefined();
  });

  it('matches a spelling the provider vocabulary normalizes onto a denied id, padded or not', async () => {
    await addDeniedModel('codex', 'gpt-5.6-sol', null);
    await addDeniedModel('opencode', 'subq/subq-savant-latest', null);

    expect((await getDenialFor('codex', 'gpt5.6-sol'))?.slug).toBe('gpt-5.6-sol');
    expect((await getDenialFor('opencode', ' savant '))?.slug).toBe('subq/subq-savant-latest');
  });

  it('accepts a null reason and still denies', async () => {
    await addDeniedModel('claude', 'some-model', null);

    expect(await getDeniedModel('claude', 'some-model')).toMatchObject({ reason: null });
    expect(await isDeniedModel('claude', 'some-model')).toBe(true);
  });

  it('getDenialFor refuses a family name whose current target is denied', async () => {
    await addDeniedModel('codex', CODEX_FAMILY_DEFAULTS.sol, 'no sol');
    await addDeniedModel('claude', DEFAULT_FABLE_MODEL, 'no fable');

    expect(await getDenialFor('codex', 'sol')).toMatchObject({ reason: 'no sol' });
    expect(await getDenialFor('claude', 'fable')).toMatchObject({ reason: 'no fable' });
    expect(await getDenialFor('codex', CODEX_FAMILY_DEFAULTS.sol)).toMatchObject({ reason: 'no sol' });
    expect(await getDenialFor('codex', 'luna')).toBeUndefined();
    // A stored family word names no concrete model: it matches nothing, even typed as stored (the boot
    // canonicalization pins such a row to its concrete id).
    await addDeniedModel('codex', 'astra', 'no astra word');
    expect(await getDenialFor('codex', 'astra')).toBeUndefined();
    expect(await getDenialFor('codex', 'ASTRA')).toBeUndefined();
    expect(await getDenialFor('codex', 'SOL')).toMatchObject({ reason: 'no sol' });
  });

  it('is a miss, not an error, for a pair that was never denied', async () => {
    expect(await getDeniedModel('claude', 'never-denied')).toBeUndefined();
    expect(await isDeniedModel('claude', 'never-denied')).toBe(false);
  });

  it('keys on BOTH columns — the same slug under another provider is not denied', async () => {
    await addDeniedModel('opencode', 'shared-slug', 'no');

    expect(await isDeniedModel('opencode', 'shared-slug')).toBe(true);
    expect(await isDeniedModel('claude', 'shared-slug')).toBe(false);
  });

  it('lists every denial provider-then-slug ordered when no provider is given', async () => {
    await addDeniedModel('opencode', 'b-model', null);
    await addDeniedModel('claude', 'z-model', null);
    await addDeniedModel('opencode', 'a-model', null);

    expect((await listDeniedModels()).map((r) => `${r.provider}/${r.slug}`)).toEqual([
      'claude/z-model',
      'opencode/a-model',
      'opencode/b-model',
    ]);
  });

  it('lists one provider slug-ordered when a provider is given', async () => {
    await addDeniedModel('opencode', 'b-model', null);
    await addDeniedModel('claude', 'z-model', null);
    await addDeniedModel('opencode', 'a-model', null);

    expect((await listDeniedModels('opencode')).map((r) => r.slug)).toEqual(['a-model', 'b-model']);
    expect(await listDeniedModels('nobody')).toEqual([]);
  });

  it('removes only the named pair', async () => {
    await addDeniedModel('opencode', 'a-model', null);
    await addDeniedModel('opencode', 'b-model', null);

    await removeDeniedModel('opencode', 'a-model');

    expect((await listDeniedModels('opencode')).map((r) => r.slug)).toEqual(['b-model']);
    // Idempotent: removing an absent pair is a no-op, not a throw.
    await expect(removeDeniedModel('opencode', 'a-model')).resolves.toBeUndefined();
  });
});

interface DenialVectors {
  denied: Array<{ provider: string; slug: string; valid: boolean }>;
  aliases: Record<string, Record<string, string>>;
  cases: Array<{ provider: string; input: string; canonical: string; denied: boolean }>;
  migrate: Array<{ provider: string; slug: string; to: { provider: string; slug: string } | null }>;
}

const vectors = JSON.parse(
  fs.readFileSync(
    path.resolve(import.meta.dirname, '../../container/agent-runner/src/model-denial-vectors.json'),
    'utf8',
  ),
) as DenialVectors;
const vectorRows = vectors.denied.map(({ provider, slug }) => ({
  provider,
  slug,
  reason: null,
  created_at: '2026-01-01T00:00:00.000Z',
}));

describe('model-denial vectors shared with the runner', () => {
  it.each(vectors.cases)('$provider $input is denied: $denied', ({ provider, input, denied }) => {
    expect(findDenial(vectorRows, provider, input) !== undefined).toBe(denied);
  });

  it.each(vectors.cases)('$provider $input canonicalizes to $canonical', ({ provider, input, canonical }) => {
    expect(canonicalModelId(provider, input)).toBe(canonical);
  });

  it.each(vectors.denied)('stored $provider $slug names one concrete model: $valid', ({ provider, slug, valid }) => {
    expect(isValidDenial({ provider, slug })).toBe(valid);
  });

  it('the boot canonicalization pins each stored row to its concrete id, leaves the rest matching nothing, and is a no-op on the next boot', async () => {
    await initTestDb();
    await getDb().exec(migration039Ddl());
    try {
      for (const row of vectors.migrate) {
        await getDb().run(
          'INSERT INTO denied_models (provider, slug, reason, created_at) VALUES (?, ?, ?, ?)',
          row.provider,
          row.slug,
          `reason ${row.provider}/${row.slug}`,
          '2026-01-01T00:00:00.000Z',
        );
      }

      await canonicalizeDeniedModels();

      const stored = (await listDeniedModels()).map((row) => `${row.provider}/${row.slug}`).sort();
      const expected = vectors.migrate.map((row) =>
        row.to ? `${row.to.provider}/${row.to.slug}` : `${row.provider}/${row.slug}`,
      );
      expect(stored).toEqual([...new Set(expected)].sort());
      for (const row of vectors.migrate) expect(canonicalDenialFor(row)).toEqual(row.to);
      for (const row of vectors.migrate) if (row.to) expect(isValidDenial(row.to)).toBe(true);
      const astra = vectors.migrate.find((row) => row.slug === 'astra')!;
      expect(await getDeniedModel(astra.to!.provider, astra.to!.slug)).toMatchObject({
        reason: 'reason codex/astra',
        created_at: '2026-01-01T00:00:00.000Z',
      });

      const afterFirstBoot = await listDeniedModels();
      await canonicalizeDeniedModels();
      expect(await listDeniedModels()).toEqual(afterFirstBoot);
    } finally {
      await closeDb();
    }
  });

  it('hands the runner the alias entries the vectors assume', () => {
    const table = denyAliasTable(knownModelProviders());
    for (const [provider, words] of Object.entries(vectors.aliases)) {
      for (const [word, canonical] of Object.entries(words)) expect(table[provider]?.[word]).toBe(canonical);
    }
  });
});
