import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import * as fs from 'fs';

import { isOpenCodeModelAlias, modelBelongsToProvider, resolveOpenCodeModelAlias } from './model-vocabulary.js';
import { buildOpenCodeConfig, runtimeConfigKey } from './opencode.js';
import { clampOpenCodeEffort } from './opencode-custom-providers.js';

const GUARD_PLUGIN = '/workspace/plugins/bootstrap/plugins/workflow/hooks/guards/opencode-guard.ts';
const ALIASES = JSON.stringify({ ergo: 'bedrock-runtime/global.amazon.ergo-1.0', savant: 'subq/subq-savant-latest' });
const saved = {
  model: process.env.OPENCODE_MODEL,
  effort: process.env.OPENCODE_EFFORT,
  aliases: process.env.NANOCLAW_OPENCODE_MODEL_ALIASES,
};
const spies: Array<{ mockRestore: () => void }> = [];

beforeEach(() => {
  delete process.env.OPENCODE_EFFORT;
  process.env.NANOCLAW_OPENCODE_MODEL_ALIASES = ALIASES;
  spies.push(spyOn(fs, 'existsSync').mockImplementation((p: fs.PathLike) => String(p) === GUARD_PLUGIN));
});

afterEach(() => {
  for (const s of spies.splice(0)) s.mockRestore();
  for (const [key, value] of [
    ['OPENCODE_MODEL', saved.model],
    ['OPENCODE_EFFORT', saved.effort],
    ['NANOCLAW_OPENCODE_MODEL_ALIASES', saved.aliases],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('OpenCode registry model aliases', () => {
  it('resolves a word through the host map, case-insensitively, and passes anything else through', () => {
    expect(resolveOpenCodeModelAlias(' Savant ')).toBe('subq/subq-savant-latest');
    expect(resolveOpenCodeModelAlias('opencode-go/glm-5.3-flash')).toBe('opencode-go/glm-5.3-flash');
    expect(resolveOpenCodeModelAlias('unknownword')).toBe('unknownword');
    expect(resolveOpenCodeModelAlias(null)).toBeUndefined();
  });

  it('knows no word without the host map, and drops a target that is not a slug', () => {
    expect(isOpenCodeModelAlias('savant', {})).toBe(false);
    expect(resolveOpenCodeModelAlias('savant', {})).toBe('savant');
    const env = { NANOCLAW_OPENCODE_MODEL_ALIASES: JSON.stringify({ bad: 'not-a-slug', SAVANT: 'subq/x' }) };
    expect(isOpenCodeModelAlias('bad', env)).toBe(false);
    expect(resolveOpenCodeModelAlias('savant', env)).toBe('subq/x');
  });

  it('runs a group whose model is an alias on the model it names, with its provider, limits and effort map', () => {
    process.env.OPENCODE_MODEL = 'savant';
    process.env.OPENCODE_EFFORT = 'medium';
    const cfg = buildOpenCodeConfig({}) as {
      model?: string;
      enabled_providers?: string[];
      provider?: Record<string, { models?: Record<string, Record<string, unknown>> }>;
    };
    expect(cfg.model).toBe('subq/subq-savant-latest');
    expect(cfg.enabled_providers).toEqual(['subq']);
    expect(cfg.provider?.subq?.models?.['subq-savant-latest']).toMatchObject({
      limit: { context: 4_000_000, output: 32_000 },
      options: { reasoningEffort: 'high' },
      temperature: false,
    });
  });

  it('treats a per-turn alias exactly as the slug it names', () => {
    process.env.OPENCODE_MODEL = 'opencode-go/glm-5.3-flash';
    const key = (model: string) => JSON.parse(runtimeConfigKey({}, '/w', { model, effort: 'medium' }));
    expect(key('ergo')).toEqual(key('bedrock-runtime/global.amazon.ergo-1.0'));
    const cfg = buildOpenCodeConfig({}, { model: 'ergo' }) as { enabled_providers?: string[] };
    expect(cfg.enabled_providers).toEqual(['bedrock-runtime']);
    expect(clampOpenCodeEffort('medium', resolveOpenCodeModelAlias('savant'))).toBe('high');
  });

  it("counts an alias as an OpenCode model and no other provider's", () => {
    for (const word of ['savant', 'ergo', 'SAVANT']) {
      expect(modelBelongsToProvider(word, 'opencode')).toBe(true);
      for (const other of ['claude', 'codex', 'agy']) expect(modelBelongsToProvider(word, other)).toBe(false);
    }
    expect(modelBelongsToProvider('unknownword', 'opencode')).toBe(false);
  });
});
