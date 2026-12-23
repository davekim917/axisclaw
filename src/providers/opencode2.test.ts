import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CONTAINER_PLUGINS_DIR, type McpServerConfig } from '../container-config.js';
import { log } from '../log.js';
import { pinMountSources } from '../mount-source-gate.js';
import { sessionHostStateDirFor } from '../session-manager.js';
import { agentRunnerSourcePath } from '../agent-runner-source.js';
import { TASK_LIST_ENABLED } from '../config.js';
import { enforceHermeticity } from '../test-hermeticity.js';
import { openCode2PackageDigest } from '../templates/plugin-package-snapshot.js';
import { wikiProviderContribution } from '../wiki-admission/runtime.js';
import { stageOpenCodeXdg } from './opencode.js';
import {
  openCode2GroupDefaults,
  openCode2InstallPackage,
  openCode2McpAction,
  openCode2Routing,
  openCode2SkipReasons,
  openCode2ToolPolicies,
  stageOpenCode2Headless,
  withOpenCode2Headless,
} from './opencode2.js';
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
  for (const name of ['catalog', 'sample']) {
    const dir = path.join(root, 'fixture', 'plugins', name);
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    for (const file of ['run', 'catalog', 'bun']) fs.writeFileSync(path.join(dir, file), 'reviewed', { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'src', 'module.js'), 'reviewed');
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

function stageOpenCode2(
  sessionDir: string,
  entries: Record<string, { server: McpServerConfig; tools: readonly string[] }>,
  comment: boolean,
  digest: (name: string) => string | undefined = (name) =>
    openCode2PackageDigest(path.join(root, 'fixture', 'plugins', name)),
) {
  const groupDir = path.join(root, 'fixture');
  const rows = Object.entries(entries);
  const servers = Object.fromEntries(
    rows.map(([name, entry]) => [
      name,
      grant(
        entry.server,
        entry.tools,
        'command' in entry.server ? digest(entry.server.command === catalogCommand ? 'catalog' : 'sample') : undefined,
      ),
    ]),
  );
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
const catalogCommand = `${CONTAINER_PLUGINS_DIR}/catalog/run`;
const sealed = '/etc/opencode/packages';
const admission = {
  catalog: {
    server: { command: catalogCommand, args: ['--stdio'], env: { LABEL: 'managed' }, timeout: 10000 },
    tools: ['inspect'],
  },
};
const stage = () => stageOpenCode2(session, admission, true);

describe('OpenCode 2 host admission', () => {
  it.each(['run', 'src/module.js'])('withholds all three grants when approved %s changes', (file) => {
    const dir = path.join(root, 'fixture', 'plugins', 'sample');
    const approved = openCode2PackageDigest(dir);
    const entries = { ...admission, local: { server: { command: './run', pluginRoot }, tools: ['read'] } };
    const digest = (name: string) =>
      name === 'sample' ? approved : openCode2PackageDigest(path.join(root, 'fixture', 'plugins', name));
    const first = stageOpenCode2(session, entries, false, digest);
    expect(JSON.parse(first.env.NANOCLAW_OPENCODE2_MCP_TOOLS).local).toEqual(['read']);
    fs.writeFileSync(path.join(dir, file), 'changed');
    expect(fs.readFileSync(path.join(first.mounts[1].hostPath, 'packages', 'sample', file), 'utf8')).toBe('reviewed');
    const { mounts, env } = stageOpenCode2(session, entries, false, digest);
    const policy = JSON.parse(fs.readFileSync(path.join(mounts[1].hostPath, 'opencode.json'), 'utf8'));
    expect(Object.keys(policy.mcp.servers)).toEqual(['nanoclaw', 'catalog']);
    expect(policy.policies).not.toContainEqual({ action: 'mcp.use', resource: 'local', effect: 'allow' });
    expect(JSON.parse(env.NANOCLAW_OPENCODE2_MCP_TOOLS)).toEqual({ nanoclaw: [], catalog: ['inspect'] });
    expect(fs.existsSync(path.join(mounts[1].hostPath, 'packages', 'sample'))).toBe(false);
  });

  it('requires an artifact approval and refuses external entry files and PATH overrides', () => {
    const local = { command: './bun', pluginRoot };
    const missing = stageOpenCode2(session, { local: { server: local, tools: ['read'] } }, false, () => undefined);
    expect(JSON.parse(missing.env.NANOCLAW_OPENCODE2_MCP_TOOLS)).toEqual({ nanoclaw: [] });
    const { env, mounts } = stageOpenCode2(
      session,
      {
        outside: { server: { ...local, args: ['/tmp/catalog.mjs'] }, tools: ['read'] },
        path: { server: { ...local, env: { PATH: '/tmp/bin' } }, tools: ['read'] },
        packaged: { server: { ...local, args: ['${PLUGIN_ROOT}/src/module.js'] }, tools: ['read'] },
      },
      false,
    );
    expect(JSON.parse(env.NANOCLAW_OPENCODE2_MCP_TOOLS)).toEqual({ nanoclaw: [], packaged: ['read'] });
    const policy = JSON.parse(fs.readFileSync(path.join(mounts[1].hostPath, 'opencode.json'), 'utf8'));
    expect(policy.mcp.servers.packaged.command).toEqual([sealed + '/sample/bun', sealed + '/sample/src/module.js']);
  });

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
      { action: 'provider.use', resource: '*', effect: 'deny' },
      ...['opencode-go', 'bedrock-runtime', 'subq'].map((resource) => ({
        action: 'provider.use',
        resource,
        effect: 'allow',
      })),
      { action: 'integration.use', resource: '*', effect: 'deny' },
      ...['opencode-go', 'bedrock-runtime', 'subq', 'exa'].map((resource) => ({
        action: 'integration.use',
        resource,
        effect: 'allow',
      })),
      { action: 'tool.use', resource: '*', effect: 'deny' },
      ...[
        'edit',
        'external_directory',
        'glob',
        'grep',
        'read',
        'shell',
        'skill',
        'subagent',
        'webfetch',
        'websearch',
        ...(TASK_LIST_ENABLED ? [] : ['todowrite']),
        'catalog_inspect',
        'local_read',
      ].map((action) => ({ action: 'tool.use', resource: action + ':*', effect: 'allow' })),
      { action: 'tool.use', resource: 'question:*', effect: 'deny' },
      ...(TASK_LIST_ENABLED ? [{ action: 'tool.use', resource: 'todowrite:*', effect: 'deny' }] : []),
      { action: 'experimental.permission.save', resource: '*', effect: 'deny' },
      { action: 'websearch.use', resource: '*', effect: 'deny' },
      { action: 'websearch.use', resource: 'exa', effect: 'allow' },
    ]);
    expect(config.websearch).toEqual({ provider: 'exa' });
    expect(config.mcp.servers.catalog).toEqual({
      type: 'local',
      command: [sealed + '/catalog/run', '--stdio'],
      environment: {
        LABEL: 'managed',
        PLUGIN_ROOT: sealed + '/catalog',
        PLUGIN_DATA: '/workspace/agent/plugin-data/catalog',
      },
      cwd: sealed + '/catalog',
      codemode: false,
      timeout: { startup: 10000, catalog: 10000, execution: 10000 },
    });
    expect(config.mcp.servers.local).toMatchObject({
      type: 'local',
      cwd: sealed + '/sample/src',
      command: [sealed + '/sample/run'],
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

  it('admits a runner-source server only as its exact definition, run as the built-in server is', () => {
    const granola = {
      type: 'stdio' as const,
      command: 'bun',
      args: ['/app/src/granola-mcp-server.ts'],
      displayName: 'Granola',
      description: 'Meeting notes',
    };
    const nearMisses: Record<string, McpServerConfig> = {
      withEnv: { ...granola, env: { BUN_OPTIONS: '--preload /workspace/agent/sample.ts' } },
      extraArg: { ...granola, args: [...granola.args, '--sample'] },
      otherFile: { command: 'bun', args: ['/app/src/remote-mcp-bridge.ts', 'https://mcp.example.invalid/mcp'] },
      unnormalized: { command: 'bun', args: ['/app/src/../src/granola-mcp-server.ts'] },
      otherInterpreter: { command: '/workspace/agent/bun', args: [...granola.args] },
      pluginRooted: { ...granola, pluginRoot },
      pluginOwned: { ...granola, plugin: 'sample' },
    };
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const { mounts, env } = stageOpenCode2(
      session,
      Object.fromEntries(
        Object.entries({ granola, ...nearMisses }).map(([name, server]) => [
          name,
          { server, tools: ['list_meetings'] },
        ]),
      ),
      true,
      () => undefined,
    );
    const config = JSON.parse(fs.readFileSync(path.join(mounts[1].hostPath, 'opencode.json'), 'utf8'));
    expect(config.mcp.servers.granola).toEqual({
      type: 'local',
      command: ['/usr/local/bin/bun', '/app/src/granola-mcp-server.ts'],
      cwd: '/app',
      codemode: false,
    });
    expect(Object.keys(config.mcp.servers)).toEqual(['nanoclaw', 'granola']);
    expect(JSON.parse(env.NANOCLAW_OPENCODE2_MCP_TOOLS)).toEqual({ nanoclaw: [], granola: ['list_meetings'] });
    for (const server of Object.keys(nearMisses))
      expect(warn).toHaveBeenCalledWith('Skipping OpenCode 2 MCP server', {
        server,
        reason: openCode2SkipReasons.unpackaged,
      });
    const groupDir = path.join(root, 'fixture');
    const writable = testContribution(groupDir, path.join(root, 'group', 'writable'), {
      sample: { nanoclaw: [], servers: { granola: grant(granola, ['list_meetings']) } },
    });
    const mountsWithWritableSource = trustedMounts(groupDir).map((mount) =>
      mount.containerPath === '/app/src' ? { ...mount, readonly: false } : mount,
    );
    expect(() =>
      writable.renderMcpServers!(
        { granola },
        {},
        {
          mounts: [...mountsWithWritableSource, ...writable.mounts!],
          excludePlugins: [],
          renderedEnv: {},
        },
      ),
    ).toThrow('/app/src');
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
      expect(config.mcp.servers.catalog.command).toEqual([sealed + '/catalog/run', '--stdio']);
      expect(config.mcp.servers.local.command).toEqual([sealed + '/sample/run']);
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

  it.each(['npx', 'uvx'])('requires a packaged server instead of the %s launcher', (launcher) => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const commands = [launcher, './' + launcher, pluginRoot + '/bin/' + launcher, '/usr/local/bin/' + launcher];
    const entries = Object.fromEntries(
      commands.map((command, i) => [
        'launcher' + i,
        { server: { command, pluginRoot, cwd: '${PLUGIN_ROOT}', args: ['sample-package'] }, tools: ['inspect'] },
      ]),
    );
    const { mounts, env } = stageOpenCode2(
      session,
      {
        ...entries,
        direct: { server: { command: './catalog', pluginRoot, cwd: '${PLUGIN_ROOT}' }, tools: ['inspect'] },
      },
      false,
    );
    const config = JSON.parse(fs.readFileSync(path.join(mounts[1].hostPath, 'opencode.json'), 'utf8'));
    expect(Object.keys(config.mcp.servers)).toEqual(['nanoclaw', 'direct']);
    expect(config.mcp.servers.direct).toMatchObject({ command: [sealed + '/sample/catalog'], cwd: sealed + '/sample' });
    expect(
      config.policies
        .filter((p: { action: string }) => p.action === 'mcp.use')
        .map((p: { resource: string }) => p.resource),
    ).toEqual(['*', 'nanoclaw', 'direct']);
    expect(JSON.parse(env.NANOCLAW_OPENCODE2_MCP_TOOLS)).toEqual({ nanoclaw: [], direct: ['inspect'] });
    for (const server of Object.keys(entries)) {
      expect(warn).toHaveBeenCalledWith('Skipping OpenCode 2 MCP server', {
        server,
        reason: expect.stringContaining(launcher + ' requires a packaged executable'),
      });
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

describe('OpenCode 2 headless policy in another provider’s container', () => {
  const ctx = () => ({ sessionDir: session, hostEnv: {}, deniedModels: [] });
  const runner = '/app/src/providers/opencode2-runner';
  const comment = '/workspace/plugins/bootstrap/integrations/opencode2/comment-rule';
  const guard = '/workspace/plugins/bootstrap/plugins/workflow/hooks/guards/opencode2';

  it('renders exactly the policy the headless live-path test mounts on the real CLI, with no MCP server or grant', () => {
    const { mounts, env } = stageOpenCode2Headless('claude', ctx(), ['bootstrap/plugins/comment-rule']);
    expect(mounts).toEqual([
      { hostPath: expect.any(String), containerPath: '/etc/opencode', readonly: true, hostProtectedReadonly: true },
    ]);
    const text = fs.readFileSync(path.join(mounts[0].hostPath, 'opencode.json'), 'utf8');
    const policy = JSON.parse(text);
    expect(policy.mcp).toEqual({ servers: {} });
    expect(policy.policies.filter((rule: { action: string }) => rule.action === 'mcp.use')).toEqual([
      { action: 'mcp.use', resource: '*', effect: 'deny' },
    ]);
    const fixture = path.join(
      agentRunnerSourcePath(),
      'providers',
      '__test-fixtures__',
      'opencode2',
      'managed-headless.json',
    );
    expect(JSON.parse(text)).toEqual(JSON.parse(fs.readFileSync(fixture, 'utf8')));
    expect(fs.statSync(path.join(mounts[0].hostPath, 'xdg', 'opencode')).isDirectory()).toBe(true);
    // The runner's admission check: the digest of the file and the grants it is handed.
    expect(env.NANOCLAW_OPENCODE2_MCP_TOOLS).toBe('{}');
    expect(env.NANOCLAW_OPENCODE2_POLICY_SHA256).toBe(createHash('sha256').update(text).update('{}').digest('hex'));
  });

  it('is a protected read-only mount: no other mount may shadow it or write its source', () => {
    const { mounts } = stageOpenCode2Headless('claude', ctx(), []);
    for (const target of ['/etc/opencode', '/etc/opencode/opencode.json', '/etc/opencode/xdg/opencode'])
      expect(() =>
        pinMountSources([...mounts, { containerPath: target, hostPath: session, readonly: false }], [], 'group', root),
      ).toThrow('Conflicting mount');
    const writable = [mounts[0].hostPath, path.join(mounts[0].hostPath, 'opencode.json')].map((hostPath) => ({
      hostPath,
      containerPath: '/other',
      readonly: false,
    }));
    expect(pinMountSources(writable, [], 'peer', root)).toEqual([]);
  });

  const spawn = { excludePlugins: [], wikiActor: false };
  const base = () => ({ mounts: [{ hostPath: root, containerPath: '/sample', readonly: true }], env: { SAMPLE: '1' } });

  it('joins another provider’s contribution', () => {
    const contribution = base();
    const merged = withOpenCode2Headless('claude', contribution, ctx(), spawn);
    expect(merged.mounts).toEqual([
      contribution.mounts[0],
      expect.objectContaining({ containerPath: '/etc/opencode' }),
    ]);
    expect(merged.env).toMatchObject({ SAMPLE: '1', NANOCLAW_OPENCODE2_MCP_TOOLS: '{}' });
  });

  // The spawn goes ahead without the policy; an agent that calls the launcher is refused for want of it.
  it.each([
    [
      'a renderer fault',
      () => {
        const read = fs.readFileSync;
        vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: never[]) => {
          if (String(file).endsWith('opencode2-permissions.json')) throw new TypeError('sample renderer fault');
          return read(file, ...rest);
        }) as typeof fs.readFileSync);
      },
    ],
    [
      'an unsafe staging path',
      () => {
        const outside = path.join(root, 'outside');
        fs.mkdirSync(outside);
        fs.mkdirSync(path.dirname(session), { recursive: true });
        fs.mkdirSync(path.join(path.dirname(session), '.context'));
        fs.symlinkSync(outside, sessionHostStateDirFor(session), 'dir');
      },
    ],
  ])('never fails the spawn on %s: the mount is left out and the error logged', (_fault, inject) => {
    inject();
    const error = vi.spyOn(log, 'error');
    const contribution = base();
    expect(withOpenCode2Headless('claude', contribution, ctx(), spawn)).toBe(contribution);
    expect(error).toHaveBeenCalledWith(
      'OpenCode 2 headless policy omitted from container (staging failed)',
      expect.objectContaining({ provider: 'claude', err: expect.any(Error) }),
    );
  });

  it('leaves a wiki actor’s contribution as its restricted runtime requires', () => {
    const contribution = withOpenCode2Headless('claude', {}, ctx(), { ...spawn, wikiActor: true });
    expect(wikiProviderContribution(contribution, session, 'claude')).toEqual({ mounts: [], env: {} });
    const staged = withOpenCode2Headless('claude', {}, ctx(), { ...spawn, wikiActor: false });
    expect(() => wikiProviderContribution(staged, session, 'claude')).toThrow('extra mount');
  });

  // A 1.x OpenCode server reads /etc/opencode as managed config, and its model outranks the group's.
  it.each([
    ['claude', [], [runner, comment, guard]],
    ['codex', ['bootstrap/plugins/comment-rule'], [runner, guard]],
    ['opencode', [], null],
    ['opencode2', [], null],
    ['claude', ['bootstrap'], null],
    ['claude', ['bootstrap/plugins/workflow'], null],
  ])('a %s container excluding %j gets plugins %j', (provider, excluded, plugins) => {
    const { mounts, env } = stageOpenCode2Headless(provider, ctx(), excluded);
    if (!plugins) {
      expect({ mounts, env }).toEqual({ mounts: [], env: {} });
      return;
    }
    expect(JSON.parse(fs.readFileSync(path.join(mounts[0].hostPath, 'opencode.json'), 'utf8')).plugins).toEqual(
      plugins,
    );
  });
});

describe('OpenCode 2 managed tool policy', () => {
  it('names MCP actions as OpenCode does and moves task-list tools between allow and deny', () => {
    expect(openCode2McpAction('mail.box', 'send.v2')).toBe('mail_box_send_v2');
    const off = openCode2ToolPolicies(false, []);
    expect(off).toContainEqual({ action: 'tool.use', resource: 'todowrite:*', effect: 'allow' });
    expect(off).not.toContainEqual({ action: 'tool.use', resource: 'todowrite:*', effect: 'deny' });
  });

  it('renders exactly the policy the live-path test mounts on the real CLI', () => {
    const fixture = path.join(
      agentRunnerSourcePath(),
      'providers',
      '__test-fixtures__',
      'opencode2',
      'managed-policies.json',
    );
    const granted = ['inspect', 'report.v2', 'list-items'].map((tool) => openCode2McpAction('catalog', tool));
    expect(openCode2ToolPolicies(true, granted)).toEqual(JSON.parse(fs.readFileSync(fixture, 'utf8')));
  });

  it('renders exactly the invoke-only skill denies the skills live-path test mounts on the real CLI', () => {
    const fixture = path.join(
      agentRunnerSourcePath(),
      'providers',
      '__test-fixtures__',
      'opencode2',
      'managed-skill-policies.json',
    );
    expect(openCode2ToolPolicies(true, [], ['lumen-audit', 'quartz-reset'])).toEqual(
      JSON.parse(fs.readFileSync(fixture, 'utf8')),
    );
  });

  it('denies the skill tool each invoke-only skill a mounted plugin or the bundled skills hold, and no other', () => {
    const skill = (dir: string, name: string, flag: boolean) => {
      fs.mkdirSync(path.join(dir, name), { recursive: true });
      fs.writeFileSync(
        path.join(dir, name, 'SKILL.md'),
        `---\nname: ${name}\ndescription: d\n${flag ? 'disable-model-invocation: true\n' : ''}---\nbody\n`,
      );
    };
    const plugin = path.join(root, 'store', 'quill-kit');
    skill(path.join(plugin, 'skills'), 'quill-review', true);
    skill(path.join(plugin, 'skills'), 'quill-draft', false);
    const bundled = path.join(root, 'bundled');
    skill(bundled, 'bundled-manual', true);
    skill(bundled, 'bundled-auto', false);
    const shared = path.join(root, 'shared');
    skill(shared, 'shared-manual', true);
    skill(shared, 'shared-auto', false);
    skill(shared, 'shared-unselected', true);
    for (const name of ['shared-manual', 'shared-auto'])
      fs.symlinkSync(`/app/skills/${name}`, path.join(bundled, name));
    const groupDir = path.join(root, 'fixture');
    const provider = testContribution(groupDir, session, { sample: { nanoclaw: [], servers: {} } });
    provider.renderMcpServers!(
      {},
      {},
      {
        mounts: [
          ...trustedMounts(groupDir),
          ...provider.mounts!,
          { hostPath: plugin, containerPath: '/workspace/plugins/quill-kit', readonly: true },
          { hostPath: bundled, containerPath: '/home/node/.claude/skills', readonly: true },
          { hostPath: shared, containerPath: '/app/skills', readonly: true },
        ],
        excludePlugins: [],
        renderedEnv: {},
      },
    );
    const policy = JSON.parse(fs.readFileSync(path.join(provider.mounts![1].hostPath, 'opencode.json'), 'utf8')) as {
      policies: { action: string; resource: string; effect: string }[];
    };
    expect(
      policy.policies.filter(
        (rule) => rule.action === 'tool.use' && rule.resource.startsWith('skill:') && rule.effect === 'deny',
      ),
    ).toEqual([
      { action: 'tool.use', resource: 'skill:bundled-manual', effect: 'deny' },
      { action: 'tool.use', resource: 'skill:quill-review', effect: 'deny' },
      { action: 'tool.use', resource: 'skill:shared-manual', effect: 'deny' },
    ]);
  });
});

describe('OpenCode 2 model routing', () => {
  const none = () => undefined;
  const fixture = (name: string) =>
    JSON.parse(
      fs.readFileSync(path.join(agentRunnerSourcePath(), 'providers', '__test-fixtures__', 'opencode2', name), 'utf8'),
    );
  const allowed = (routing: ReturnType<typeof openCode2Routing>, action = 'provider.use') =>
    routing.policies.filter((rule) => rule.action === action && rule.effect === 'allow').map((rule) => rule.resource);

  it.each([
    ['opencode-go/deepseek-v4.1-flash', 'managed-routing.json'],
    ['openai/gpt-5.5', 'managed-routing-openai.json'],
  ])('renders exactly the routing the live-path tests mount on the real CLI for %s', (model, name) => {
    expect(openCode2Routing(model, none)).toEqual(fixture(name));
  });

  it("adds the group model's own catalog provider with the placeholder key and admits only the configured set", () => {
    const routing = openCode2Routing('nvidia/meta/llama-3.3-70b-instruct', none);
    expect(routing.providers.nvidia).toEqual({ settings: { apiKey: 'placeholder', transport: 'http' } });
    expect(allowed(routing)).toEqual(['opencode-go', 'nvidia', 'bedrock-runtime', 'subq']);
    expect(routing.policies[0]).toEqual({ action: 'provider.use', resource: '*', effect: 'deny' });
    expect(allowed(routing, 'integration.use')).toEqual(['opencode-go', 'nvidia', 'bedrock-runtime', 'subq', 'exa']);
  });

  it('withholds the opencode integration even when the group model is on Zen', () => {
    const routing = openCode2Routing('opencode/gemini-4-neon', none);
    expect(allowed(routing)).toContain('opencode');
    expect(allowed(routing, 'integration.use')).not.toContain('opencode');
  });

  it('withholds a provider whose package OpenCode would install from npm, from the catalog or the registry', () => {
    const error = vi.spyOn(log, 'error').mockImplementation(() => {});
    const routing = openCode2Routing('aihubmix/hy3', none);
    expect(routing.providers.aihubmix).toBeUndefined();
    expect(allowed(routing)).not.toContain('aihubmix');
    expect(allowed(routing, 'integration.use')).not.toContain('aihubmix');
    expect(error).toHaveBeenCalledWith(expect.any(String), {
      provider: 'aihubmix',
      package: '@aihubmix/ai-sdk-provider',
    });
    const table = {
      inputModalities: ['text'],
      providers: {
        sample: {
          name: 'Sample',
          package: 'merge-gateway-ai-sdk-provider',
          baseURL: 'https://models.invalid/v1',
          models: { model: { limit: { context: 1000, output: 100 } } },
        },
      },
    };
    expect(allowed(openCode2Routing('sample/model', none, [], { table }))).toEqual(['opencode-go']);
  });

  it('judges a catalog provider as the pinned binary loads it', () => {
    const catalog = path.join(agentRunnerSourcePath(), '..', '..', 'opencode2-models.json.gz');
    const providers = Object.keys(JSON.parse(zlib.gunzipSync(fs.readFileSync(catalog)).toString('utf8')));
    expect(providers.filter((provider) => openCode2InstallPackage(provider)).sort()).toEqual(
      fixture('unbundled-providers.json'),
    );
  });

  it('declares a registry model the registry does not list, so a new id under that provider still routes', () => {
    expect(openCode2Routing('subq/subq-savant-2.0', none).providers.subq.models!['subq-savant-2.0']).toEqual({
      capabilities: { reasoning: { supported: true, effort: ['low', 'medium', 'high', 'max'] } },
    });
  });

  it('applies the group capability declarations to the group model only, dropping invalid values', () => {
    const env: Record<string, string> = {
      OPENCODE_MODEL_CONTEXT_LIMIT: '500000',
      OPENCODE_MODEL_OUTPUT_LIMIT: '64k',
      OPENCODE_MODEL_INPUT_MODALITIES: 'Image, audio, bogus, image',
    };
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const routing = openCode2Routing('nvidia/sample', (name) => env[name]);
    expect(routing.providers.nvidia.models).toEqual({
      sample: { limit: { context: 500000 }, capabilities: { input: ['text', 'image', 'audio'] } },
    });
    expect(warn).toHaveBeenCalledWith(expect.any(String), { name: 'OPENCODE_MODEL_OUTPUT_LIMIT', value: '64k' });
    expect(openCode2Routing('opencode-go/deepseek-v4.1-flash', (name) => env[name]).providers.nvidia).toBeUndefined();
    expect(
      openCode2Routing('subq/subq-savant-latest', (name) => env[name]).providers.subq.models!['subq-savant-latest']
        .limit,
    ).toEqual({
      context: 500000,
      output: 32000,
    });
  });

  it('resolves the Bedrock region to a literal endpoint and leaves a malformed one unconfigured unless the group runs it', () => {
    const region = (value: string) => (name: string) => (name === 'OPENCODE_BEDROCK_REGION' ? value : undefined);
    expect(openCode2Routing('opencode-go/sample', region('eu-west-1')).providers['bedrock-runtime'].settings).toEqual({
      apiKey: 'placeholder',
      transport: 'http',
      baseURL: 'https://bedrock-runtime.eu-west-1.amazonaws.com/openai/v1',
    });
    const error = vi.spyOn(log, 'error').mockImplementation(() => {});
    const skipped = openCode2Routing('opencode-go/sample', region('evil.example/x'));
    expect(skipped.providers['bedrock-runtime']).toBeUndefined();
    expect(allowed(skipped)).not.toContain('bedrock-runtime');
    expect(error).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ provider: 'bedrock-runtime' }));
    expect(() => openCode2Routing('bedrock-runtime/global.amazon.ergo-1.0', region('evil.example/x'))).toThrow(
      'OPENCODE_BEDROCK_REGION "evil.example/x" is not an AWS region name',
    );
  });

  it('leaves a denied model out of the managed inventory, except the group model', () => {
    const row = (provider: string, slug: string) => ({ provider, slug, reason: null, created_at: '' });
    const routing = openCode2Routing('opencode-go/deepseek-v4.1-flash', none, [
      row('opencode', 'subq/subq-savant-1.4'),
      row('opencode', 'opencode-go/glm-5.4'),
      row('opencode', 'opencode-go/deepseek-v4.1-flash'),
      row('opencode', 'nvidia/unconfigured'),
      row('codex', 'opencode-go/kimi-k3'),
    ]);
    expect(routing.providers.subq.models!['subq-savant-1.4']).toMatchObject({ disabled: true });
    expect(routing.providers['opencode-go'].models).toEqual({ 'glm-5.4': { disabled: true } });
    expect(routing.providers.nvidia).toBeUndefined();
  });

  it('disables a denied declared model under the id the table spells, not the deny row', () => {
    const table = {
      inputModalities: ['text'],
      providers: {
        sample: {
          name: 'Sample',
          package: '@ai-sdk/openai-compatible',
          baseURL: 'https://models.invalid/v1',
          models: { 'Sample-Model': { limit: { context: 1000, output: 100 } } },
        },
      },
    };
    const denied = [{ provider: 'opencode', slug: 'sample/sample-model', reason: null, created_at: '' }];
    const { models } = openCode2Routing('opencode-go/deepseek-v4.1-flash', none, denied, { table }).providers.sample;
    expect(Object.keys(models!)).toEqual(['Sample-Model']);
    expect(models!['Sample-Model']).toMatchObject({ disabled: true });
  });

  it("lets a channel wiring's pin choose the routed model and effort, and fills only what it leaves unset", () => {
    const groupDir = path.join(root, 'fixture');
    const render = (containerEnv: Record<string, string>) => {
      const provider = testContribution(groupDir, session, { sample: { nanoclaw: [], servers: {} } });
      const renderedEnv: Record<string, string> = {};
      provider.renderMcpServers!({}, containerEnv, {
        mounts: [...trustedMounts(groupDir), ...provider.mounts!],
        excludePlugins: [],
        renderedEnv,
      });
      const policy = JSON.parse(fs.readFileSync(path.join(provider.mounts![1].hostPath, 'opencode.json'), 'utf8'));
      return { model: policy.model, providers: Object.keys(policy.providers), env: renderedEnv };
    };
    expect(render({ NANOCLAW_OPENCODE2_MODEL: 'nvidia/pinned', NANOCLAW_OPENCODE2_EFFORT: 'max' })).toMatchObject({
      model: 'nvidia/pinned',
      providers: ['opencode-go', 'nvidia', 'bedrock-runtime', 'subq'],
      env: expect.not.objectContaining({ NANOCLAW_OPENCODE2_MODEL: expect.anything() }),
    });
    expect(render({}).env).toMatchObject({
      NANOCLAW_OPENCODE2_MODEL: 'opencode-go/deepseek-v4.1-flash',
      NANOCLAW_OPENCODE2_EFFORT: 'high',
    });
  });

  it.each<[Parameters<typeof openCode2GroupDefaults>[0], string, string]>([
    [{}, 'opencode-go/deepseek-v4.1-flash', 'high'],
    [{ model: 'savant', effort: 'medium' }, 'subq/subq-savant-latest', 'medium'],
    [
      { providerConfig: { model: 'nvidia/first', reasoning_effort: 'max' }, model: 'nvidia/second' },
      'nvidia/first',
      'max',
    ],
    [{ defaultModel: 'nvidia/fallback', defaultEffort: 'xhigh' }, 'nvidia/fallback', 'high'],
    [{ model: 'opus', effort: 'ultra' }, 'opencode-go/deepseek-v4.1-flash', 'high'],
    [{ providerConfig: { reasoning_effort: 'ultra' }, effort: 'max' }, 'opencode-go/deepseek-v4.1-flash', 'max'],
    [{ effort: 'turbo', defaultEffort: 'low' }, 'opencode-go/deepseek-v4.1-flash', 'low'],
  ])('boots %j as %s at %s effort', (config, model, effort) => {
    expect(openCode2GroupDefaults(config, [])).toEqual({ model, effort });
  });

  it('names each effort layer it skips, including when the default runs because none is valid', () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    openCode2GroupDefaults({ providerConfig: { reasoning_effort: 'ultra' }, effort: 'turbo' }, []);
    expect(warn.mock.calls.map(([, detail]) => detail)).toEqual([
      { layer: 'providerConfig.reasoning_effort', value: 'ultra' },
      { layer: 'effort', value: 'turbo' },
    ]);
  });

  it('skips a layer whose model the deny list holds under OpenCode, as the spawn screen does', () => {
    const denied = [{ provider: 'opencode', slug: 'nvidia/denied', reason: 'fixture', created_at: '' }];
    expect(
      openCode2GroupDefaults({ providerConfig: { model: 'nvidia/denied' }, model: 'nvidia/allowed' }, denied).model,
    ).toBe('nvidia/allowed');
    expect(openCode2GroupDefaults({ model: 'nvidia/denied' }, denied).model).toBe('opencode-go/deepseek-v4.1-flash');
  });
});
