import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CONTAINER_PLUGINS_DIR, type McpServerConfig } from '../container-config.js';
import { log } from '../log.js';
import { pinMountSources } from '../mount-source-gate.js';
import { sessionHostStateDirFor } from '../session-manager.js';
import { enforceHermeticity } from '../test-hermeticity.js';
import { stageOpenCodeXdg } from './opencode.js';
import './index.js';
import { grant, testContribution, trustedMounts } from './__test-fixtures__/opencode2.js';

enforceHermeticity();

let root: string;
let session: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-oc2-'));
  session = path.join(root, 'group', 'thread');
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  fs.mkdirSync(path.join(root, 'plugins', 'bootstrap'), { recursive: true });
  fs.mkdirSync(path.join(root, 'fixture', 'plugins'), { recursive: true });
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

function stageOpenCode2(
  sessionDir: string,
  entries: Record<string, { server: McpServerConfig; tools: readonly string[] }>,
  comment: boolean,
) {
  const groupDir = path.join(root, 'fixture');
  const rows = Object.entries(entries);
  const servers = Object.fromEntries(rows.map(([name, entry]) => [name, grant(entry.server, entry.tools)]));
  const provider = testContribution(groupDir, sessionDir, { sample: { nanoclaw: [], servers } });
  const mounts = provider.mounts!;
  const env: Record<string, string> = {};
  provider.renderMcpServers!(
    Object.fromEntries(rows.map(([name, entry]) => [name, entry.server])),
    {},
    {
      mounts: [...trustedMounts(groupDir), ...mounts],
      excludePlugins: comment ? [] : ['bootstrap/plugins/comment-rule'],
      renderedEnv: env,
    },
  );
  return { mounts, env };
}

const pluginRoot = `${CONTAINER_PLUGINS_DIR}/sample`;
const catalogCommand = `${CONTAINER_PLUGINS_DIR}/catalog/bun`;
const admission = {
  catalog: {
    server: { command: catalogCommand, args: ['/tmp/catalog.mjs'], env: { LABEL: 'managed' }, timeout: 10000 },
    tools: ['inspect'],
  },
};
const stage = () => stageOpenCode2(session, admission, true);

describe('OpenCode 2 host admission', () => {
  it('isolates config and state by session and leaves both legacy trees intact', () => {
    const legacy = stageOpenCodeXdg(session);
    const previous = fs.readFileSync(path.join(legacy.opencodeConfigDir, 'opencode.json'), 'utf8');
    const [state, config] = stage().mounts;
    expect(state).toMatchObject({ containerPath: '/opencode2-xdg', readonly: false });
    expect(config).toMatchObject({ containerPath: '/etc/opencode', readonly: true, hostProtectedReadonly: true });
    expect(state.hostPath).not.toBe(legacy.mounts[0].hostPath);
    expect(config.hostPath).not.toBe(legacy.opencodeConfigDir);
    expect(path.dirname(config.hostPath)).toBe(sessionHostStateDirFor(session));
    const db = path.join(state.hostPath, 'data', 'sample.db');
    fs.writeFileSync(db, 'saved');
    fs.writeFileSync(path.join(config.hostPath, 'opencode.jsonc'), 'stale');
    stage();
    expect(fs.existsSync(path.join(config.hostPath, 'opencode.jsonc'))).toBe(false);
    expect(fs.readFileSync(db, 'utf8')).toBe('saved');
    expect(fs.readFileSync(path.join(legacy.opencodeConfigDir, 'opencode.json'), 'utf8')).toBe(previous);
    const other = stageOpenCode2(path.join(root, 'group', 'peer'), {}, false);
    expect(other.mounts.map((m) => m.hostPath)).not.toContain(state.hostPath);
    expect(other.mounts.map((m) => m.hostPath)).not.toContain(config.hostPath);
    expect(pinMountSources([...legacy.mounts, state, config], [], 'group', root)).toEqual([
      ...legacy.mounts,
      state,
      config,
    ]);
  });

  it('denies by default and derives the ordered exceptions, grants and definitions together', () => {
    const { mounts, env } = stageOpenCode2(
      session,
      {
        ...admission,
        local: { server: { command: './run', cwd: './src', pluginRoot }, tools: ['read'] },
      },
      false,
    );
    const config = JSON.parse(fs.readFileSync(path.join(mounts[1].hostPath, 'opencode.json'), 'utf8'));
    expect(config.plugins).toEqual([
      '/app/src/providers/opencode2-runner',
      '/workspace/plugins/bootstrap/plugins/workflow/hooks/guards/opencode2',
    ]);
    expect(config.policies).toEqual([
      { action: 'mcp.use', resource: '*', effect: 'deny' },
      ...['nanoclaw', 'catalog', 'local'].map((resource) => ({ action: 'mcp.use', resource, effect: 'allow' })),
      { action: 'plugin.use', resource: '*', effect: 'deny' },
      ...config.plugins.map((resource: string) => ({ action: 'plugin.use', resource, effect: 'allow' })),
    ]);
    expect(config.mcp.servers.catalog).toEqual({
      type: 'local',
      command: [catalogCommand, '/tmp/catalog.mjs'],
      environment: { LABEL: 'managed' },
      codemode: false,
      timeout: { startup: 10000, catalog: 10000, execution: 10000 },
    });
    expect(config.mcp.servers.local).toMatchObject({
      type: 'local',
      cwd: `${pluginRoot}/src`,
      command: [`${pluginRoot}/run`],
    });
    expect(JSON.parse(env.NANOCLAW_OPENCODE2_MCP_TOOLS)).toEqual({
      nanoclaw: [],
      catalog: ['inspect'],
      local: ['read'],
    });
    expect(Object.keys(env).every((k) => k.startsWith('NANOCLAW_OPENCODE2_'))).toBe(true);
  });

  it('preserves HTTP admission and grants while skipping stdio outside the plugin mount', () => {
    const url = 'https://mail.example.invalid/mcp';
    const headers = { Accept: 'application/json' };
    const { mounts, env } = stageOpenCode2(
      session,
      {
        outside: { server: { command: '/tools/bun' }, tools: ['inspect'] },
        mail: { server: { type: 'http', url, headers }, tools: ['read'] },
      },
      false,
    );
    const config = JSON.parse(fs.readFileSync(path.join(mounts[1].hostPath, 'opencode.json'), 'utf8'));
    expect(config.mcp.servers).toEqual({
      nanoclaw: expect.objectContaining({ type: 'local' }),
      mail: { type: 'remote', url, headers, oauth: false, codemode: false },
    });
    expect(config.policies.filter((rule: { action: string }) => rule.action === 'mcp.use')).toEqual([
      { action: 'mcp.use', resource: '*', effect: 'deny' },
      { action: 'mcp.use', resource: 'nanoclaw', effect: 'allow' },
      { action: 'mcp.use', resource: 'mail', effect: 'allow' },
    ]);
    expect(JSON.parse(env.NANOCLAW_OPENCODE2_MCP_TOOLS)).toEqual({ nanoclaw: [], mail: ['read'] });
  });

  it('skips unsupported servers individually and admits only commands under the plugin mount', () => {
    const server = {
      cwd: '${PLUGIN_ROOT}',
      command: 'npx',
      args: ['-y', '@sample/catalog-mcp'],
      env: {},
      pluginRoot,
      plugin: 'sample',
    };
    const skipped = {
      sample: server,
      writable: { command: './run', pluginRoot: path.posix.dirname(CONTAINER_PLUGINS_DIR) },
      relative: { command: './run', pluginRoot: 'plugins/sample' },
      outside: { command: '/tools/bun' },
      prefix: { command: `${CONTAINER_PLUGINS_DIR}-other/run` },
      parent: { command: './../other/run', pluginRoot },
      absoluteParent: { command: `${pluginRoot}/../other/run` },
      rootParent: { command: './run', pluginRoot: `${pluginRoot}/../other` },
    };
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    try {
      const { mounts, env } = stageOpenCode2(
        session,
        {
          ...Object.fromEntries(
            Object.entries(skipped).map(([name, server]) => [name, { server, tools: ['inspect'] }]),
          ),
          ...admission,
          local: { server: { command: './run', pluginRoot }, tools: ['read'] },
        },
        true,
      );
      const config = JSON.parse(fs.readFileSync(path.join(mounts[1].hostPath, 'opencode.json'), 'utf8'));
      expect(Object.keys(config.mcp.servers)).toEqual(['nanoclaw', 'catalog', 'local']);
      expect(config.mcp.servers.catalog.command).toEqual([catalogCommand, '/tmp/catalog.mjs']);
      expect(config.mcp.servers.local.command).toEqual([pluginRoot + '/run']);
      expect(config.policies.filter((rule: { action: string }) => rule.action === 'mcp.use')).toEqual([
        { action: 'mcp.use', resource: '*', effect: 'deny' },
        { action: 'mcp.use', resource: 'nanoclaw', effect: 'allow' },
        { action: 'mcp.use', resource: 'catalog', effect: 'allow' },
        { action: 'mcp.use', resource: 'local', effect: 'allow' },
      ]);
      expect(JSON.parse(env.NANOCLAW_OPENCODE2_MCP_TOOLS)).toEqual({
        nanoclaw: [],
        catalog: ['inspect'],
        local: ['read'],
      });
      for (const name of Object.keys(skipped)) {
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('Skipping'), {
          server: name,
          reason: expect.stringMatching(/\S/),
        });
      }
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    { command: 'npx' },
    { command: 'uvx', pluginRoot, cwd: '${PLUGIN_ROOT}' },
    { command: 'unknown', pluginRoot, cwd: '${PLUGIN_ROOT}' },
    { command: './run' },
    { command: 'bin/run' },
    { command: '../run' },
    { command: 'run' },
    { command: './../other/run', pluginRoot },
  ])('omits unsupported executable %j even when it is the only external server', (server) => {
    const { mounts, env } = stageOpenCode2(session, { catalog: { server, tools: [] } }, true);
    const config = JSON.parse(fs.readFileSync(path.join(mounts[1].hostPath, 'opencode.json'), 'utf8'));
    expect(Object.keys(config.mcp.servers)).toEqual(['nanoclaw']);
    expect(JSON.parse(env.NANOCLAW_OPENCODE2_MCP_TOOLS)).toEqual({ nanoclaw: [] });
  });

  it.each(['args', 'env'])('skips explicit null %s without dropping a valid sibling', (field) => {
    const server = { command: catalogCommand, [field]: null };
    const { mounts, env } = stageOpenCode2(session, { broken: { server, tools: [] }, ...admission }, true);
    const config = JSON.parse(fs.readFileSync(path.join(mounts[1].hostPath, 'opencode.json'), 'utf8'));
    expect(Object.keys(config.mcp.servers)).toEqual(['nanoclaw', 'catalog']);
    expect(JSON.parse(env.NANOCLAW_OPENCODE2_MCP_TOOLS)).toEqual({ nanoclaw: [], catalog: ['inspect'] });
  });

  it('preserves the legacy policy if the writable OpenCode directory is a symlink', () => {
    const legacy = stageOpenCodeXdg(session);
    const policy = path.join(legacy.opencodeConfigDir, 'opencode.json');
    const previous = fs.readFileSync(policy, 'utf8');
    fs.rmdirSync(legacy.opencodeSubdir);
    fs.symlinkSync(root, legacy.opencodeSubdir, 'dir');
    expect(() => stageOpenCodeXdg(session)).toThrow(/Unsafe/);
    expect(fs.readFileSync(policy, 'utf8')).toBe(previous);
  });

  it('skips malformed grants, transports and config substitutions without blocking siblings', () => {
    const skipped = [
      ...['*', 'a?', 'a/b', '__proto__', 'nanoclaw'].map((name) => [name, admission.catalog]),
      ...[['*'], ['?'], ['read', 'read'], ['']].map((tools, i) => ['tools' + i, { ...admission.catalog, tools }]),
      ...[
        { command: '' },
        { command: catalogCommand, timeout: -2 },
        { type: 'sse', url: 'https://sample.invalid' },
        { command: catalogCommand, args: ['{env:LABEL}'] },
        { command: catalogCommand, env: { X: '{file:example}' } },
        { command: catalogCommand, cwd: './src' },
        { command: catalogCommand, unexpected: true },
      ].map((server, i) => ['invalid' + i, { server, tools: [] }]),
    ];
    const { mounts, env } = stageOpenCode2(session, { ...Object.fromEntries(skipped), ...admission }, true);
    const config = JSON.parse(fs.readFileSync(path.join(mounts[1].hostPath, 'opencode.json'), 'utf8'));
    expect(Object.keys(config.mcp.servers)).toEqual(['nanoclaw', 'catalog']);
    expect(JSON.parse(env.NANOCLAW_OPENCODE2_MCP_TOOLS)).toEqual({ nanoclaw: [], catalog: ['inspect'] });
    expect(config.policies.filter((rule: { action: string }) => rule.action === 'mcp.use')).toEqual([
      { action: 'mcp.use', resource: '*', effect: 'deny' },
      { action: 'mcp.use', resource: 'nanoclaw', effect: 'allow' },
      { action: 'mcp.use', resource: 'catalog', effect: 'allow' },
    ]);
  });

  it('rejects symlinked staging parents and writable state roots', () => {
    const [state, config] = stage().mounts;
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    for (const dir of [
      path.join(state.hostPath, 'data', 'opencode'),
      path.join(state.hostPath, 'data'),
      state.hostPath,
      path.dirname(config.hostPath),
      path.dirname(path.dirname(config.hostPath)),
      path.dirname(session),
    ]) {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.symlinkSync(outside, dir, 'dir');
      expect(stage).toThrow(/Unsafe/);
      expect(fs.readdirSync(outside)).toEqual([]);
      fs.unlinkSync(dir);
      stage();
    }
  });

  it('refuses mounts that would shadow the managed directory or inject a second config', () => {
    const { mounts } = stage();
    for (const target of ['/etc/opencode', '/etc/opencode/opencode.jsonc', '/etc/other/../opencode/xdg/opencode']) {
      for (const readonly of [true, false]) {
        expect(() =>
          pinMountSources([...mounts, { containerPath: target, hostPath: session, readonly }], [], 'group', root),
        ).toThrow('Conflicting mount');
      }
    }
  });

  it('blocks writable aliases to another session’s policy even if this spawn has no config mount', () => {
    const [, config] = stage().mounts;
    const alias = path.join(root, 'alias');
    fs.symlinkSync(config.hostPath, alias, 'dir');
    const attempts = [
      config.hostPath,
      path.dirname(config.hostPath),
      path.join(config.hostPath, 'opencode.json'),
      alias,
    ].map((hostPath) => ({ hostPath, containerPath: '/other', readonly: false }));
    expect(pinMountSources(attempts, [], 'peer', root)).toEqual([]);
  });
});
