/**
 * The boot canonicalization must never change what an already-stored concrete entry blocks: only a row not yet in
 * concrete form is converted, so a model bump that moves an alias between two boots leaves earlier rows untouched.
 */
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const aliasOverrides = vi.hoisted(() => ({
  current: new Map<string, ReadonlyMap<string, string>>(),
  openCodeRegistry: undefined as Record<string, string> | undefined,
}));

vi.mock('../flag-parser.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../flag-parser.js')>();
  return {
    ...actual,
    providerModelAliases: (provider: string) =>
      aliasOverrides.current.get(provider) ?? actual.providerModelAliases(provider),
  };
});

vi.mock('../opencode-model-aliases.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../opencode-model-aliases.js')>();
  return {
    ...actual,
    openCodeModelAliases: () => aliasOverrides.openCodeRegistry ?? actual.openCodeModelAliases(),
  };
});

import fs from 'fs';
import path from 'path';

import { log } from '../log.js';
import {
  canonicalModelId,
  canonicalizeDeniedModels,
  denyAliasTable,
  getDenialFor,
  listDeniedModels,
} from './denied-models.js';
import { closeDb, getDb, initTestDb } from './index.js';
import { migration039 } from './migrations/039-denied-models.js';

function migration039Ddl(): string {
  const statements: string[] = [];
  migration039.up({ exec: (sql: string) => statements.push(sql) } as unknown as Database.Database);
  return statements.join('\n');
}

async function store(provider: string, slug: string, reason: string | null = 'too costly'): Promise<void> {
  await getDb().run(
    'INSERT INTO denied_models (provider, slug, reason, created_at) VALUES (?, ?, ?, ?)',
    provider,
    slug,
    reason,
    '2026-01-01T00:00:00.000Z',
  );
}

describe('boot canonicalization across an alias-table change', () => {
  beforeEach(async () => {
    aliasOverrides.current = new Map();
    aliasOverrides.openCodeRegistry = undefined;
    await initTestDb();
    await getDb().exec(migration039Ddl());
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDb();
  });

  it('converts an alias row once, then leaves it and every concrete row byte-identical when the alias moves', async () => {
    aliasOverrides.current.set('codex', new Map([['nova', 'gpt-7.1-nova']]));
    await store('codex', 'gpt-7.0-nova');
    await store('codex', 'nova');

    await canonicalizeDeniedModels();
    const afterFirstBoot = await listDeniedModels();
    expect(afterFirstBoot.map((row) => row.slug)).toEqual(['gpt-7.0-nova', 'gpt-7.1-nova']);

    aliasOverrides.current.set('codex', new Map([['nova', 'gpt-7.2-nova']]));
    await canonicalizeDeniedModels();

    expect(await listDeniedModels()).toEqual(afterFirstBoot);
    expect((await getDenialFor('codex', 'gpt-7.0-nova'))?.slug).toBe('gpt-7.0-nova');
    expect((await getDenialFor('codex', 'gpt-7.1-nova'))?.slug).toBe('gpt-7.1-nova');
    expect(await getDenialFor('codex', 'gpt-7.2-nova')).toBeUndefined();
  });

  it('never rewrites a concrete row a later table makes an alias of another model, and reports it at ERROR on every boot', async () => {
    await store('codex', 'gpt-7.0-nova');
    await canonicalizeDeniedModels();

    aliasOverrides.current.set('codex', new Map([['gpt-7.0-nova', 'gpt-7.1-nova']]));
    const error = vi.spyOn(log, 'error');
    await canonicalizeDeniedModels();
    await canonicalizeDeniedModels();

    expect((await listDeniedModels()).map((row) => `${row.provider}/${row.slug}`)).toEqual(['codex/gpt-7.0-nova']);
    expect(await getDenialFor('codex', 'gpt-7.1-nova')).toBeUndefined();
    expect(
      error.mock.calls.filter(([, fields]) => (fields as { slug?: unknown })?.slug === 'gpt-7.0-nova'),
    ).toHaveLength(2);
  });

  it('keeps an alias row whose target is itself an alias key, at ERROR, rather than writing a denial that matches nothing', async () => {
    aliasOverrides.current.set(
      'codex',
      new Map([
        ['nova', 'gpt-7.0-nova'],
        ['gpt-7.0-nova', 'gpt-7.1-nova'],
      ]),
    );
    await store('codex', 'nova');
    const error = vi.spyOn(log, 'error');

    await canonicalizeDeniedModels();

    expect((await listDeniedModels()).map((row) => `${row.provider}/${row.slug}`)).toEqual(['codex/nova']);
    expect(error.mock.calls.some(([, fields]) => (fields as { slug?: unknown })?.slug === 'nova')).toBe(true);
  });

  it('hands the runner a one-hop table that resolves the shared chained vectors as the host does', () => {
    const vectors = JSON.parse(
      fs.readFileSync(
        path.resolve(import.meta.dirname, '../../container/agent-runner/src/model-denial-vectors.json'),
        'utf8',
      ),
    ) as {
      chained: {
        provider: string;
        aliases: Record<string, string>;
        cases: Array<{ input: string; canonical: string }>;
      };
    };
    const { provider, aliases, cases } = vectors.chained;
    aliasOverrides.current.set(provider, new Map(Object.entries(aliases)));

    expect(denyAliasTable([provider])[provider]).toEqual(aliases);
    for (const { input, canonical } of cases) expect(canonicalModelId(provider, input)).toBe(canonical);
  });

  it('merges an alias row into an existing entry for its concrete id without losing its reason', async () => {
    aliasOverrides.current.set('codex', new Map([['nova', 'gpt-7.1-nova']]));
    await store('codex', 'gpt-7.1-nova', '');
    await store('codex', 'nova', 'unexpected charges');

    await canonicalizeDeniedModels();

    expect(await listDeniedModels()).toEqual([
      { provider: 'codex', slug: 'gpt-7.1-nova', reason: 'unexpected charges', created_at: '2026-01-01T00:00:00.000Z' },
    ]);
  });

  it('converts a punctuated OpenCode registry alias rather than taking it for a concrete slug', async () => {
    aliasOverrides.openCodeRegistry = { 'savant-v2': 'subq/subq-savant-v2' };
    aliasOverrides.current.set('opencode', new Map([['savant-v2', 'subq/subq-savant-v2']]));
    await store('opencode', 'savant-v2');

    await canonicalizeDeniedModels();

    expect((await listDeniedModels()).map((row) => `${row.provider}/${row.slug}`)).toEqual([
      'opencode/subq/subq-savant-v2',
    ]);
  });

  it('keeps a row it cannot convert, as stored, on every boot', async () => {
    await store('opencode', 'constructor');
    await store('gemini', 'gemini-4-neon');

    await canonicalizeDeniedModels();
    await canonicalizeDeniedModels();

    expect((await listDeniedModels()).map((row) => `${row.provider}/${row.slug}`)).toEqual([
      'gemini/gemini-4-neon',
      'opencode/constructor',
    ]);
  });
});
