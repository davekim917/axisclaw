import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { addDeniedModel, getDeniedModel, listDeniedModels } from '../../db/denied-models.js';
import { closeDb, initMigratedTestDb } from '../../db/index.js';
import { DEFAULT_OPUS_MODEL } from '../../flag-parser.js';
import { DEFAULT_OPENCODE_MODEL } from '../../providers/default-models.js';
import { lookup } from '../registry.js';
import './denied-models.js';

const hostCtx = { caller: 'host' as const };
const add = (args: Record<string, unknown>) => lookup('denied-models-add')!.handler(args, hostCtx);
const remove = (args: Record<string, unknown>) => lookup('denied-models-remove')!.handler(args, hostCtx);
const list = (args: Record<string, unknown>) => lookup('denied-models-list')!.handler(args, hostCtx);

interface RemoveVector {
  stored: Array<{ provider: string; slug: string }>;
  args: { provider: string; slug: string };
  removed: { provider: string; slug: string };
  remaining: Array<{ provider: string; slug: string }>;
}
const removeVectors = (
  JSON.parse(
    fs.readFileSync(
      path.resolve(import.meta.dirname, '../../../container/agent-runner/src/model-denial-vectors.json'),
      'utf8',
    ),
  ) as { remove: RemoveVector[] }
).remove;

describe('ncl denied-models add', () => {
  beforeEach(async () => {
    await initMigratedTestDb();
  });
  afterEach(async () => {
    await closeDb();
  });

  it.each([
    ['claude', DEFAULT_OPUS_MODEL.replace(/\[\d+m\]$/, '')],
    ['opencode', DEFAULT_OPENCODE_MODEL],
    ['opencode', 'subq/subq-savant-latest'],
  ])('refuses %s %s, which an install default or alias resolves to today', async (provider, slug) => {
    await expect(add({ provider, slug })).rejects.toThrow('denying it would leave the install default denied');
    expect(await getDeniedModel(provider, slug)).toBeUndefined();
  });

  it('stores the provider lowercased and the slug as the provider vocabulary spells it', async () => {
    const out = (await add({ provider: ' CODEX ', slug: 'gpt5.5' })) as { added: { provider: string; slug: string } };

    expect(out.added).toMatchObject({ provider: 'codex', slug: 'gpt-5.5' });
    expect(await getDeniedModel('codex', 'gpt-5.5')).toBeDefined();
  });

  it('refuses a provider the host does not know, and an install default typed in another case', async () => {
    await expect(add({ provider: 'gemini', slug: 'gemini-4-neon' })).rejects.toThrow('Unknown provider "gemini"');
    await expect(add({ provider: 'Claude', slug: DEFAULT_OPUS_MODEL })).rejects.toThrow(
      'denying it would leave the install default denied',
    );
  });

  it.each([
    ['claude', 'default'],
    ['opencode', 'constructor'],
    ['codex', 'nova'],
  ])('refuses %s %s, which is not a concrete model id', async (provider, slug) => {
    await expect(add({ provider, slug })).rejects.toThrow('is not a concrete');
    expect(await getDeniedModel(provider, slug)).toBeUndefined();
  });

  it.each(removeVectors)(
    'remove $args.provider $args.slug removes $removed.slug',
    async ({ stored, args, removed, remaining }) => {
      for (const row of stored) await addDeniedModel(row.provider, row.slug, null);

      expect(await remove(args)).toEqual({ removed });
      expect((await listDeniedModels()).map(({ provider, slug }) => ({ provider, slug }))).toEqual(remaining);
    },
  );

  it('accepts a dated Claude snapshot and stores the id it names', async () => {
    const out = (await add({ provider: 'claude', slug: 'claude-opus-4-5-20251101' })) as { added: { slug: string } };

    expect(out.added.slug).toBe('claude-opus-4-5');
  });

  it('lists an entry naming no concrete model as invalid', async () => {
    await addDeniedModel('codex', 'astra', null);
    await addDeniedModel('opencode', 'anthropic/claude-opus-4-7', null);

    expect(await list({})).toEqual([
      expect.objectContaining({ provider: 'codex', slug: 'astra', invalid: true }),
      expect.objectContaining({ provider: 'opencode', slug: 'anthropic/claude-opus-4-7', invalid: false }),
    ]);
  });

  it('adds any other model and says running sessions keep theirs until their next spawn', async () => {
    const out = (await add({ provider: 'opencode', slug: 'anthropic/claude-opus-4-7', reason: 'wrong bill' })) as {
      note: string;
    };

    expect(await getDeniedModel('opencode', 'anthropic/claude-opus-4-7')).toMatchObject({ reason: 'wrong bill' });
    expect(out.note).toContain('Running sessions keep the model they spawned with until their next spawn');
  });
});
