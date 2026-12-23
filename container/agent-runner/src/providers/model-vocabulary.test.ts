import { describe, expect, it, onTestFinished } from 'bun:test';

import {
  AGENT_CHANGE_MODEL_EFFORTS,
  ALL_SESSION_EFFORTS,
  agentChangeModelEffortsForProvider,
  isCodexFamilyName,
  isOpenCodeModelAlias,
  modelBelongsToProvider,
  resolveCodexFamily,
  resolveFamilyModel,
  resolveOpenCodeModelAlias,
  sessionEffortsForProvider,
  supportedEffortsForModel,
} from './model-vocabulary.js';
import { clampOpenCodeEffort } from './opencode-custom-providers.js';

describe('modelBelongsToProvider', () => {
  // One table, four providers: the partition must be exhaustive and
  // disjoint, or a pin could be dropped by every provider (or by none).
  // A Gemini pin reaches Claude only after an agy group fell back to it, and must be dropped there.
  const cases: Array<[model: string, claude: boolean, codex: boolean, opencode: boolean, agy: boolean]> = [
    ['gpt-6-astra', false, true, false, false],
    ['gpt-5.5', false, true, false, false],
    ['claude-opus-5[1m]', true, false, false, false],
    ['claude-fable-5-1', true, false, false, false],
    ['opus', true, false, false, false],
    ['fable', true, false, false, false],
    ['sol', false, true, false, false],
    ['astra', false, true, false, false],
    ['opencode-go/kimi-k2.7-code', false, false, true, false],
    ['nvidia/meta/llama-3.3-70b-instruct', false, false, true, false],
    ['gemini-4-neon', false, false, false, true],
    ['gemini-3.8-flash-low', false, false, false, true],
  ];
  for (const [model, claude, codex, opencode, agy] of cases) {
    it(`${model} → claude=${claude} codex=${codex} opencode=${opencode} agy=${agy}`, () => {
      expect(modelBelongsToProvider(model, 'claude')).toBe(claude);
      expect(modelBelongsToProvider(model, 'codex')).toBe(codex);
      expect(modelBelongsToProvider(model, 'opencode')).toBe(opencode);
      expect(modelBelongsToProvider(model, 'opencode2')).toBe(opencode);
      expect(modelBelongsToProvider(model, 'agy')).toBe(agy);
    });
  }

  it('an unknown provider name takes the claude partition, like the host vocabulary lookup', () => {
    // src/flag-parser.ts `vocabFor`: unknown providers fall back to the Claude vocabulary.
    expect(modelBelongsToProvider('opus', 'mock')).toBe(true);
    expect(modelBelongsToProvider('gpt-6-astra', 'mock')).toBe(false);
  });
});

describe('OpenCode registry model aliases', () => {
  const env = {
    NANOCLAW_OPENCODE_MODEL_ALIASES: JSON.stringify({
      ergo: 'bedrock-runtime/global.amazon.ergo-1.0',
      savant: 'subq/subq-savant-latest',
    }),
  };

  it('resolves a word through the host map, case-insensitively, and passes anything else through', () => {
    expect(resolveOpenCodeModelAlias(' Savant ', env)).toBe('subq/subq-savant-latest');
    expect(resolveOpenCodeModelAlias('opencode-go/glm-5.3-flash', env)).toBe('opencode-go/glm-5.3-flash');
    expect(resolveOpenCodeModelAlias('unknownword', env)).toBe('unknownword');
    expect(resolveOpenCodeModelAlias(null, env)).toBeUndefined();
  });

  it('knows no word without the host map, and drops a target that is not a slug', () => {
    expect(isOpenCodeModelAlias('savant', {})).toBe(false);
    expect(resolveOpenCodeModelAlias('savant', {})).toBe('savant');
    const odd = { NANOCLAW_OPENCODE_MODEL_ALIASES: JSON.stringify({ bad: 'not-a-slug', SAVANT: 'subq/x' }) };
    expect(isOpenCodeModelAlias('bad', odd)).toBe(false);
    expect(resolveOpenCodeModelAlias('savant', odd)).toBe('subq/x');
  });

  it("counts an alias as an OpenCode model and no other provider's", () => {
    const saved = process.env.NANOCLAW_OPENCODE_MODEL_ALIASES;
    onTestFinished(() => {
      if (saved === undefined) delete process.env.NANOCLAW_OPENCODE_MODEL_ALIASES;
      else process.env.NANOCLAW_OPENCODE_MODEL_ALIASES = saved;
    });
    process.env.NANOCLAW_OPENCODE_MODEL_ALIASES = env.NANOCLAW_OPENCODE_MODEL_ALIASES;
    for (const word of ['savant', 'ergo', 'SAVANT']) {
      expect(modelBelongsToProvider(word, 'opencode2')).toBe(true);
      for (const other of ['claude', 'codex', 'agy']) expect(modelBelongsToProvider(word, other)).toBe(false);
    }
    expect(modelBelongsToProvider('unknownword', 'opencode2')).toBe(false);
  });
});

describe('resolveCodexFamily', () => {
  const env = { NANOCLAW_CODEX_MODEL_ALIASES: JSON.stringify({ sol: 'gpt-6-sol', astra: 'gpt-6-astra' }) };

  it('resolves a family name through the host-sent map, case-insensitively', () => {
    expect(resolveCodexFamily('sol', env)).toBe('gpt-6-sol');
    expect(resolveCodexFamily('ASTRA', env)).toBe('gpt-6-astra');
  });

  it('leaves concrete ids and non-family words alone', () => {
    expect(resolveCodexFamily('gpt-5.6-sol', env)).toBe('gpt-5.6-sol');
    expect(resolveCodexFamily('opus', env)).toBe('opus');
  });

  it('leaves a family name unresolved when the map is missing, malformed, or maps to a non-gpt value', () => {
    expect(resolveCodexFamily('sol', {})).toBe('sol');
    expect(resolveCodexFamily('sol', { NANOCLAW_CODEX_MODEL_ALIASES: '{not json' })).toBe('sol');
    expect(resolveCodexFamily('sol', { NANOCLAW_CODEX_MODEL_ALIASES: '{"sol":"opus"}' })).toBe('sol');
    expect(isCodexFamilyName('sol')).toBe(true);
    expect(isCodexFamilyName('constructor')).toBe(false);
  });
});

describe('resolveFamilyModel', () => {
  const env = {
    NANOCLAW_CODEX_MODEL_ALIASES: JSON.stringify({ sol: 'gpt-6-sol' }),
    ANTHROPIC_DEFAULT_FABLE_MODEL: 'claude-fable-5-1[1m]',
  };

  it('resolves a family word of either provider, case-insensitively', () => {
    expect(resolveFamilyModel('SOL', env)).toBe('gpt-6-sol');
    expect(resolveFamilyModel('Fable', env)).toBe('claude-fable-5-1[1m]');
  });

  it('leaves concrete ids, unknown words and prototype keys alone', () => {
    expect(resolveFamilyModel('gpt-6-astra', env)).toBe('gpt-6-astra');
    expect(resolveFamilyModel('constructor', env)).toBe('constructor');
    expect(resolveFamilyModel('opus', env)).toBe('opus'); // no env answer: unchanged
  });
});

describe('sessionEffortsForProvider', () => {
  it('returns each provider effort vocabulary accurately, matching the host flag-parser', () => {
    expect([...sessionEffortsForProvider('claude')]).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect([...sessionEffortsForProvider('codex')]).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
    expect([...sessionEffortsForProvider('opencode')]).toEqual(['low', 'medium', 'high', 'max']);
    expect([...sessionEffortsForProvider('opencode2')]).toEqual(['low', 'medium', 'high', 'max']);
    expect([...sessionEffortsForProvider('agy')]).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect([...sessionEffortsForProvider('CODEX')]).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
    expect([...sessionEffortsForProvider('mock')]).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect([...ALL_SESSION_EFFORTS]).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  });

  it('excludes ultra from autonomous change_model efforts while keeping human session efforts intact', () => {
    expect([...AGENT_CHANGE_MODEL_EFFORTS]).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect([...agentChangeModelEffortsForProvider('codex')]).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect([...agentChangeModelEffortsForProvider('claude')]).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect([...agentChangeModelEffortsForProvider('opencode')]).toEqual(['low', 'medium', 'high', 'max']);
    expect([...agentChangeModelEffortsForProvider('agy')]).toEqual(['low', 'medium', 'high', 'xhigh']);
  });

  it('enforces model-specific Claude effort support matching host MODEL_EFFORT_SUPPORT', () => {
    expect([...supportedEffortsForModel('claude', 'claude-opus-4-6[1m]')]).toEqual(['low', 'medium', 'high', 'max']);
    expect([...supportedEffortsForModel('claude', 'opus46')]).toEqual(['low', 'medium', 'high', 'max']);
    expect([...supportedEffortsForModel('claude', 'claude-haiku-4-5')]).toEqual([]);
    expect([...supportedEffortsForModel('claude', 'claude-haiku-4-5-20251001')]).toEqual([]);
    expect([...supportedEffortsForModel('claude', 'claude-opus-5-5[1m]')]).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
    expect([...supportedEffortsForModel('codex', 'gpt-6.2-sol')]).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
      'ultra',
    ]);
  });

  it.each([undefined, 'opencode-go/glm-5.3-flash', 'bedrock-runtime/global.amazon.ergo-1.0'])(
    'clamps OpenCode effort levels for %p by the default map',
    (model) => {
      expect(clampOpenCodeEffort('minimal', model)).toBe('low');
      expect(clampOpenCodeEffort('low', model)).toBe('low');
      expect(clampOpenCodeEffort('medium', model)).toBe('medium');
      expect(clampOpenCodeEffort('high', model)).toBe('high');
      expect(clampOpenCodeEffort('xhigh', model)).toBe('high');
      expect(clampOpenCodeEffort('max', model)).toBe('max');
      expect(clampOpenCodeEffort('ultra', model)).toBeNull();
      expect(clampOpenCodeEffort('constructor', model)).toBeNull();
      expect(clampOpenCodeEffort(undefined, model)).toBeNull();
    },
  );

  it.each([
    ['minimal', 'low'],
    ['low', 'low'],
    ['medium', 'high'],
    ['high', 'high'],
    ['xhigh', 'max'],
    ['max', 'max'],
    ['none', null],
    ['ultra', null],
    [undefined, null],
  ])('sends SubQ Savant effort %p as %p, never a level it rejects or a disabled reasoning', (effort, sent) => {
    for (const model of ['subq/subq-savant-latest', 'subq/subq-savant-1.4', 'subq/unregistered']) {
      const value = clampOpenCodeEffort(effort, model);
      expect(value).toBe(sent);
      if (value !== null) expect(['low', 'high', 'max']).toContain(value);
    }
  });
});
