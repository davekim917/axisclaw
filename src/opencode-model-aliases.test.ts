import { describe, expect, it, onTestFinished } from 'vitest';

import { closeDb, initMigratedTestDb } from './db/index.js';
import { MODEL_FLAG_WORDS, parseMessageFlags, resolveEffectiveModel } from './flag-parser.js';
import { validateTaskPin } from './modules/scheduling/task-flags.js';
import { aliasesFromRegistry, openCodeModelAliases } from './opencode-model-aliases.js';

describe('OpenCode registry model aliases on the host', () => {
  it('reads the aliases the runner declares on its registry entries, from the same file', () => {
    expect(openCodeModelAliases()).toEqual({
      ergo: 'bedrock-runtime/global.amazon.ergo-1.0',
      savant: 'subq/subq-savant-latest',
    });
  });

  it('follows the last registry entry declaring a word', () => {
    expect(
      aliasesFromRegistry({
        'bedrock-runtime': {
          'global.amazon.ergo-1.0': { alias: 'ergo' },
          'us.amazon.ergo-1.0': {},
          'global.amazon.ergo-1.1': { alias: 'ergo' },
        },
      }),
    ).toEqual({ ergo: 'bedrock-runtime/global.amazon.ergo-1.1' });
  });

  it('collides with no other model word, and resolves to the slug it names', () => {
    for (const [word, slug] of Object.entries(openCodeModelAliases())) {
      expect(MODEL_FLAG_WORDS.filter((w) => w.toLowerCase() === word)).toEqual([word]);
      expect(resolveEffectiveModel(word)).toBe(slug);
    }
  });

  it.each([
    ['-m savant hi', { stickyModel: 'savant' }],
    ['-m1 ERGO hi', { turnModel: 'ERGO' }],
    ['-m subq/subq-savant-1.4 hi', { stickyModel: 'subq/subq-savant-1.4' }],
  ])('accepts %p on an OpenCode group, stored as typed', (text, intent) => {
    for (const provider of ['opencode', 'opencode2']) {
      const parsed = parseMessageFlags(text, provider);
      expect(parsed.errors).toEqual([]);
      expect(parsed.intent).toEqual(intent);
    }
  });

  it('refuses an unknown word on an OpenCode group and names the short names', () => {
    const parsed = parseMessageFlags('-m savnt hi', 'opencode');
    expect(parsed.intent?.stickyModel).toBeUndefined();
    expect(parsed.errors[0]).toContain('unknown model: savnt');
    expect(parsed.errors[0]).toContain('savant (subq/subq-savant-latest)');
    expect(parsed.errors[0]).toContain('ergo (bedrock-runtime/global.amazon.ergo-1.0)');
  });

  it.each(['claude', 'codex', 'agy'])('refuses the aliases on a %s group, which cannot run them', (provider) => {
    for (const word of ['savant', 'ergo']) {
      expect(parseMessageFlags(`-m ${word} hi`, provider).errors[0]).toContain(`unknown model: ${word}`);
    }
  });

  it('takes an alias as a task --model pin for an OpenCode group only', async () => {
    await initMigratedTestDb();
    onTestFinished(() => closeDb());
    expect(await validateTaskPin({ model: 'savant' }, 'opencode')).toEqual({ flagIntent: { turnModel: 'savant' } });
    expect((await validateTaskPin({ model: 'savant' }, 'claude')).error).toContain('unknown model: savant');
  });
});
