import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import * as fs from 'fs';

import { buildOpenCodeConfig, buildOpencodeServerEnv, resolveModelCapabilities } from './opencode.js';
import { registeredModelLimit } from './opencode-custom-providers.js';
import { SubprocessProxyEnv } from './opencode-subprocess-proxy-env-plugin.js';

const GUARD_PLUGIN = '/workspace/plugins/bootstrap/plugins/workflow/hooks/guards/opencode-guard.ts';
const ERGO = 'bedrock-runtime/global.amazon.ergo-1.0';
const SUBPROCESS_PLUGIN_SUFFIX = '/providers/opencode-subprocess-proxy-env-plugin.ts';
const VARS = [
  'OPENCODE_MODEL',
  'OPENCODE_SMALL_MODEL',
  'OPENCODE_PROVIDER',
  'OPENCODE_EFFORT',
  'OPENCODE_BEDROCK_REGION',
  'OPENCODE_MODEL_CONTEXT_LIMIT',
  'OPENCODE_MODEL_OUTPUT_LIMIT',
  'OPENCODE_MODEL_INPUT_MODALITIES',
  'OPENCODE_ALLOW_UNGUARDED',
  'NO_PROXY',
  'no_proxy',
  'NANOCLAW_OPENCODE_SUBPROCESS_PROXY_ENV',
];
const saved = Object.fromEntries(VARS.map((v) => [v, process.env[v]]));
const spies: Array<{ mockRestore: () => void }> = [];

type ProviderBlock = {
  npm?: string;
  name?: string;
  options?: Record<string, unknown>;
  models?: Record<string, Record<string, unknown>>;
};
type Cfg = { enabled_providers?: string[]; provider?: Record<string, ProviderBlock>; plugin?: string[] };

function build(turn: { model?: string; effort?: string } = {}): Cfg {
  return buildOpenCodeConfig({}, turn) as Cfg;
}

beforeEach(() => {
  for (const v of VARS) delete process.env[v];
  process.env.OPENCODE_MODEL = ERGO;
  spies.push(spyOn(fs, 'existsSync').mockImplementation((p: fs.PathLike) => String(p) === GUARD_PLUGIN));
});

afterEach(() => {
  for (const s of spies.splice(0)) s.mockRestore();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe('bedrock-runtime provider config', () => {
  it('declares the SDK package, the regional endpoint, the gateway placeholder and the registered limits', () => {
    process.env.OPENCODE_EFFORT = 'high';
    const cfg = build();
    expect(cfg.enabled_providers).toEqual(['bedrock-runtime']);
    expect(cfg.provider).toEqual({
      'bedrock-runtime': {
        npm: '@ai-sdk/openai-compatible',
        name: 'Amazon Bedrock',
        options: { baseURL: 'https://bedrock-runtime.us-east-2.amazonaws.com/openai/v1', apiKey: 'placeholder' },
        models: {
          'global.amazon.ergo-1.0': {
            id: 'global.amazon.ergo-1.0',
            name: 'global.amazon.ergo-1.0',
            tool_call: true,
            options: { reasoningEffort: 'high' },
            limit: { context: 1048568, output: 32000 },
          },
        },
      },
    });
    expect(cfg.plugin?.some((p) => p.endsWith(SUBPROCESS_PLUGIN_SUFFIX))).toBe(true);
  });

  it('takes the region from OPENCODE_BEDROCK_REGION and refuses one that is not a region name', () => {
    process.env.OPENCODE_BEDROCK_REGION = 'eu-central-1';
    expect(build().provider?.['bedrock-runtime']?.options?.baseURL).toBe(
      'https://bedrock-runtime.eu-central-1.amazonaws.com/openai/v1',
    );
    process.env.OPENCODE_BEDROCK_REGION = 'evil.example/x';
    expect(() => build()).toThrow(/OPENCODE_BEDROCK_REGION "evil.example\/x" is not an AWS region name/);
  });

  it.each([
    ['max', 'max'],
    ['xhigh', 'high'],
  ])('maps effort %s to reasoningEffort %s', (effort, sent) => {
    expect(build({ effort }).provider?.['bedrock-runtime']?.models?.['global.amazon.ergo-1.0']?.options).toEqual({
      reasoningEffort: sent,
    });
  });

  it.each(['none', '', 'off'])('never sends reasoningEffort for effort %p ("none" is a 400 on Bedrock)', (effort) => {
    const model = build({ effort }).provider?.['bedrock-runtime']?.models?.['global.amazon.ergo-1.0'];
    expect(model).toBeDefined();
    expect(model).not.toHaveProperty('options');
  });

  it('keeps every registered output limit inside what Bedrock needs and OpenCode will request', () => {
    for (const slug of [ERGO, 'bedrock-runtime/us.amazon.ergo-1.0']) {
      const output = registeredModelLimit(slug)?.output ?? 0;
      expect(output).toBeGreaterThanOrEqual(8192);
      expect(output).toBeLessThanOrEqual(32000);
    }
  });

  it('applies the registered limits to a per-turn switch, and lets an env declaration for that model win', () => {
    process.env.OPENCODE_MODEL = 'opencode-go/glm-5.3-flash';
    expect(resolveModelCapabilities(ERGO)).toEqual({ limit: { context: 1048568, output: 32000 } });
    expect(resolveModelCapabilities('bedrock-runtime/unregistered')).toEqual({});

    const env = { OPENCODE_MODEL: ERGO, OPENCODE_MODEL_CONTEXT_LIMIT: '200000', OPENCODE_MODEL_OUTPUT_LIMIT: '16384' };
    expect(resolveModelCapabilities(ERGO, env)).toEqual({ limit: { context: 200000, output: 16384 } });
  });

  it('leaves a catalog provider exactly as before: placeholder key only, no subprocess plugin', () => {
    process.env.OPENCODE_EFFORT = 'high';
    const cfg = build({ model: 'opencode-go/glm-5.3-flash' });
    expect(cfg.provider).toEqual({
      'opencode-go': {
        options: { apiKey: 'placeholder' },
        models: {
          'glm-5.3-flash': {
            id: 'glm-5.3-flash',
            name: 'glm-5.3-flash',
            tool_call: true,
            options: { reasoningEffort: 'high' },
          },
        },
      },
    });
    expect(cfg.plugin?.some((p) => p.endsWith(SUBPROCESS_PLUGIN_SUFFIX))).toBe(false);
  });
});

describe('NO_PROXY and the bedrock-runtime host', () => {
  const HOST = 'bedrock-runtime.us-east-2.amazonaws.com';

  function serverEnvFor(noProxy: string, mcp: Record<string, unknown> = {}) {
    const config = { ...build(), mcp };
    const env = buildOpencodeServerEnv({ NO_PROXY: noProxy, no_proxy: noProxy, PATH: '/usr/bin' }, config);
    return { env, sent: JSON.parse(env.OPENCODE_CONFIG_CONTENT!) as { mcp: Record<string, unknown> } };
  }

  it('keeps the legacy permissive proxy parser and per-spelling MCP override when nothing was stripped', async () => {
    for (const raw of ['{', 'null', JSON.stringify({ PATH: 'ignored', NO_PROXY: 3 })]) {
      process.env.NANOCLAW_OPENCODE_SUBPROCESS_PROXY_ENV = raw;
      const hooks = await SubprocessProxyEnv();
      const mcp = { catalog: { type: 'local', environment: { NO_PROXY: 'explicit' } } };
      await hooks.config({ mcp });
      expect(mcp.catalog.environment).toEqual({ NO_PROXY: 'explicit' });
      const shell = { env: { KEEP: 'yes' } };
      await hooks['shell.env'](undefined, shell);
      expect(shell.env).toEqual({ KEEP: 'yes' });
    }
    process.env.NANOCLAW_OPENCODE_SUBPROCESS_PROXY_ENV = JSON.stringify({ PATH: 'ignored', no_proxy: 'restored' });
    const hooks = await SubprocessProxyEnv();
    const shell = { env: {} };
    await hooks['shell.env'](undefined, shell);
    expect(shell.env).toEqual({ no_proxy: 'restored' });
  });

  it('takes the covering entries off the server only, and hands the container value back to shells and local MCP', async () => {
    const original = 'localhost,127.0.0.1,amazonaws.com,chatgpt.com';
    const mcp = {
      local: { type: 'local', command: ['x'], enabled: true },
      ownEnv: { type: 'local', command: ['y'], environment: { NO_PROXY: 'own', TOKEN_FILE: '/t' }, enabled: true },
      remote: { type: 'remote', url: 'https://mcp.example.com', enabled: true },
    };
    const { env, sent } = serverEnvFor(original, mcp);
    expect(env.NO_PROXY).toBe('localhost,127.0.0.1,chatgpt.com');
    expect(env.no_proxy).toBe('localhost,127.0.0.1,chatgpt.com');
    expect(sent.mcp).toEqual(mcp);

    process.env.NANOCLAW_OPENCODE_SUBPROCESS_PROXY_ENV = env.NANOCLAW_OPENCODE_SUBPROCESS_PROXY_ENV;
    const hooks = await SubprocessProxyEnv();
    const merged = structuredClone({ mcp });
    await hooks.config(merged);
    expect(merged.mcp).toEqual({
      local: { type: 'local', command: ['x'], enabled: true, environment: { NO_PROXY: original, no_proxy: original } },
      ownEnv: {
        type: 'local',
        command: ['y'],
        environment: { NO_PROXY: 'own', no_proxy: original, TOKEN_FILE: '/t' },
        enabled: true,
      },
      remote: { type: 'remote', url: 'https://mcp.example.com', enabled: true },
    });
    const shell: { env: Record<string, string> } = { env: { NO_PROXY: env.NO_PROXY!, OTHER: '1' } };
    await hooks['shell.env'](undefined, shell);
    expect(shell.env).toEqual({ NO_PROXY: original, no_proxy: original, OTHER: '1' });
  });

  it.each([
    ['amazonaws.com', true],
    ['.amazonaws.com', true],
    ['us-east-2.amazonaws.com', true],
    [HOST, true],
    ['*.amazonaws.com', false],
    ['notamazonaws.com', false],
  ])('NO_PROXY entry %p is taken off the server: %p (Bun bypasses the proxy for exactly these)', (entry, removed) => {
    const { env } = serverEnvFor(`localhost,${entry}`);
    expect(env.NO_PROXY).toBe(removed ? 'localhost' : `localhost,${entry}`);
  });

  it('changes nothing when no entry covers the host', () => {
    const { env, sent } = serverEnvFor('localhost,*.amazonaws.com', { local: { type: 'local', command: ['x'] } });
    expect(env.NO_PROXY).toBe('localhost,*.amazonaws.com');
    expect(env).not.toHaveProperty('NANOCLAW_OPENCODE_SUBPROCESS_PROXY_ENV');
    expect(sent.mcp).toEqual({ local: { type: 'local', command: ['x'] } });
  });

  it('refuses to start when NO_PROXY is *, which no entry removal can undo', () => {
    expect(() => serverEnvFor('*')).toThrow(/bedrock-runtime\.us-east-2\.amazonaws\.com cannot authenticate/);
  });

  it('leaves NO_PROXY alone for a catalog provider, amazonaws.com included', () => {
    const config = build({ model: 'opencode-go/glm-5.3-flash' });
    const env = buildOpencodeServerEnv({ NO_PROXY: 'localhost,amazonaws.com' }, config);
    expect(env.NO_PROXY).toBe('localhost,amazonaws.com');
    expect(env).not.toHaveProperty('NANOCLAW_OPENCODE_SUBPROCESS_PROXY_ENV');
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT!)).toEqual(config);
  });

  it('judges the Bedrock host by the list Bun reads: a non-empty no_proxy hides NO_PROXY', () => {
    const env = buildOpencodeServerEnv({ NO_PROXY: '*', no_proxy: 'localhost' }, build());
    expect(env.NO_PROXY).toBe('*');
    expect(env.no_proxy).toBe('localhost');
  });

  it.each([
    [{ NO_PROXY: 'api.anthropic.com', no_proxy: 'localhost' }, true],
    [{ NO_PROXY: 'localhost', no_proxy: 'api.anthropic.com' }, true],
    [{ NO_PROXY: 'anthropic.com' }, false],
  ])('keeps the anthropic/* startup check as it was: %p refuses %p', (noProxy, refuses) => {
    Object.assign(process.env, noProxy);
    const run = () => build({ model: 'anthropic/claude-opus-4-8' });
    if (refuses) expect(run).toThrow(/api\.anthropic\.com is in NO_PROXY/);
    else expect(run().enabled_providers).toEqual(['anthropic']);
  });
});
