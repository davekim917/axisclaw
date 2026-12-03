import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import * as fs from 'fs';

import { buildOpenCodeConfig, buildOpencodeServerEnv, runtimeConfigKey } from './opencode.js';
import { constrainRegistryParams } from './opencode-custom-providers.js';

const GUARD_PLUGIN = '/workspace/plugins/bootstrap/plugins/workflow/hooks/guards/opencode-guard.ts';
const SAVANT = 'subq/subq-savant-latest';
const VARS = [
  'OPENCODE_MODEL',
  'OPENCODE_SMALL_MODEL',
  'OPENCODE_PROVIDER',
  'OPENCODE_EFFORT',
  'OPENCODE_ALLOW_UNGUARDED',
];
const saved = Object.fromEntries(VARS.map((v) => [v, process.env[v]]));
const spies: Array<{ mockRestore: () => void }> = [];

type ModelBlock = Record<string, unknown> & { options?: { reasoningEffort?: string } };
type Cfg = {
  enabled_providers?: string[];
  provider?: Record<
    string,
    { npm?: string; name?: string; options?: Record<string, unknown>; models?: Record<string, ModelBlock> }
  >;
};

const build = (turn: { model?: string; effort?: string } = {}) => buildOpenCodeConfig({}, turn) as Cfg;

beforeEach(() => {
  for (const v of VARS) delete process.env[v];
  process.env.OPENCODE_MODEL = SAVANT;
  spies.push(spyOn(fs, 'existsSync').mockImplementation((p: fs.PathLike) => String(p) === GUARD_PLUGIN));
});

afterEach(() => {
  for (const s of spies.splice(0)) s.mockRestore();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe('subq provider config', () => {
  it('declares the SDK package, the endpoint, the gateway placeholder, the limits and no temperature', () => {
    process.env.OPENCODE_EFFORT = 'medium';
    const cfg = build();
    expect(cfg.enabled_providers).toEqual(['subq']);
    expect(cfg.provider).toEqual({
      subq: {
        npm: '@ai-sdk/openai-compatible',
        name: 'SubQ',
        options: { baseURL: 'https://api.subq.ai/v1', apiKey: 'placeholder' },
        models: {
          'subq-savant-latest': {
            id: 'subq-savant-latest',
            name: 'subq-savant-latest',
            tool_call: true,
            options: { reasoningEffort: 'high' },
            limit: { context: 4_000_000, output: 32_000 },
            temperature: false,
          },
        },
      },
    });
  });

  it('registers the pinned subq-savant-1.4 exactly as the alias', () => {
    const model = (slug: string) => build({ model: slug, effort: 'medium' }).provider?.subq?.models;
    const latest = model(SAVANT)?.['subq-savant-latest'];
    const pinned = model('subq/subq-savant-1.4')?.['subq-savant-1.4'];
    expect({ ...pinned, id: '', name: '' }).toEqual({ ...latest, id: '', name: '' });
    expect(pinned?.temperature).toBe(false);
  });

  it.each(['none', '', 'off'])('sends no reasoningEffort for effort %p (SubQ rejects "none")', (effort) => {
    const model = build({ effort }).provider?.subq?.models?.['subq-savant-latest'];
    expect(model?.temperature).toBe(false);
    expect(model).not.toHaveProperty('options');
  });

  it('carries the limits, the temperature lock and the SubQ effort map onto a per-turn switch, and drops them off it', () => {
    process.env.OPENCODE_MODEL = 'opencode-go/glm-5.3-flash';
    process.env.OPENCODE_EFFORT = 'medium';
    const onto = build({ model: SAVANT }).provider?.subq?.models?.['subq-savant-latest'];
    expect(onto).toMatchObject({
      options: { reasoningEffort: 'high' },
      limit: { context: 4_000_000, output: 32_000 },
      temperature: false,
    });

    process.env.OPENCODE_MODEL = SAVANT;
    const away = build({ model: 'opencode-go/glm-5.3-flash' }).provider?.['opencode-go']?.models?.['glm-5.3-flash'];
    expect(away?.options).toEqual({ reasoningEffort: 'medium' });
    expect(away).not.toHaveProperty('temperature');
    expect(away).not.toHaveProperty('limit');
  });

  it('locks the temperature of every model registered under the provider, small model included', () => {
    process.env.OPENCODE_MODEL = 'subq/unregistered';
    process.env.OPENCODE_SMALL_MODEL = SAVANT;
    const models = build().provider?.subq?.models;
    expect(models?.['subq-savant-latest']?.temperature).toBe(false);
    expect(models?.unregistered?.temperature).toBe(false);
  });

  it('respawns on a switch between the alias and the pinned id, which only this config declares', () => {
    const key = (model: string) => JSON.parse(runtimeConfigKey({}, '/w', { model }));
    expect(key(SAVANT)).not.toEqual(key('subq/subq-savant-1.4'));
    expect(key('opencode-go/a')).toEqual(key('opencode-go/b'));
  });

  it('respawns on a switch onto SubQ, so the server config always holds the model it sends to', () => {
    process.env.OPENCODE_MODEL = 'opencode-go/glm-5.3-flash';
    const key = (turn: { model?: string; effort?: string }) => JSON.parse(runtimeConfigKey({}, '/w', turn));
    expect(key({ model: SAVANT })).toMatchObject({ provider: 'subq', effortModel: null });
    expect(key({ model: SAVANT, effort: 'none' })).toMatchObject({ provider: 'subq', effortModel: null });
    expect(key({ model: SAVANT, effort: 'medium' })).toMatchObject({ provider: 'subq', effortModel: SAVANT });
  });

  it.each([
    ['subq.ai', true],
    ['.subq.ai', true],
    ['api.subq.ai', true],
    ['*.subq.ai', false],
    ['notsubq.ai', false],
  ])('takes NO_PROXY entry %p off the OpenCode server: %p', (entry, removed) => {
    const env = buildOpencodeServerEnv({ NO_PROXY: `localhost,${entry}` }, build());
    expect(env.NO_PROXY).toBe(removed ? 'localhost' : `localhost,${entry}`);
  });

  it('refuses to start when NO_PROXY is *, since api.subq.ai would never reach the gateway', () => {
    expect(() => buildOpencodeServerEnv({ NO_PROXY: '*' }, build())).toThrow(/api\.subq\.ai cannot authenticate/);
  });
});

describe('registry params on the final request', () => {
  const PASSTHROUGH = { model: 'subq-savant-1.4', temperature: 0.5, reasoning: { effort: 'none' }, logprobs: true };

  it.each([
    ['none', undefined],
    ['medium', 'high'],
    ['HIGH', 'high'],
    ['xhigh', 'max'],
    [42, undefined],
  ])('turns a merged reasoningEffort %p into %p and sends no other option or temperature', (effort, sent) => {
    const output = { temperature: 0.5, options: { ...PASSTHROUGH, reasoningEffort: effort } };
    constrainRegistryParams({ model: { providerID: 'subq' } }, output);
    expect(output).toEqual({ temperature: undefined, options: sent ? { reasoningEffort: sent } : {} });
  });

  it('holds every request on the provider to its rules, whatever model id, alias or routing id it names', () => {
    for (const model of [
      { providerID: 'subq', id: 'savant-title', api: { id: 'subq-savant-1.4' } },
      { providerID: 'subq', id: 'subq-savant-1.4', api: { id: 'routing-id' } },
      { providerID: 'subq', id: 'unregistered' },
    ]) {
      const output = { temperature: 0.5, options: { ...PASSTHROUGH, reasoningEffort: 'none' } };
      constrainRegistryParams({ model }, output);
      expect(output).toEqual({ temperature: undefined, options: {} });
    }
  });

  it('leaves params alone for every provider without request rules, registry or not', () => {
    for (const providerID of ['opencode-go', 'bedrock-runtime']) {
      const output = { temperature: 0.5, options: { ...PASSTHROUGH, reasoningEffort: 'medium' } };
      constrainRegistryParams({ model: { providerID } }, output);
      expect(output).toEqual({ temperature: 0.5, options: { ...PASSTHROUGH, reasoningEffort: 'medium' } });
    }
  });
});
