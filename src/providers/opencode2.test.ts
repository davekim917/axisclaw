import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CONTAINER_PLUGINS_DIR, type McpServerConfig } from '../container-config.js';
import { log } from '../log.js';
import { pinMountSources } from '../mount-source-gate.js';
import { sessionHostStateDirFor } from '../session-manager.js';
import { agentRunnerSourcePath } from '../agent-runner-source.js';
import { TASK_LIST_ENABLED } from '../config.js';
import { enforceHermeticity } from '../test-hermeticity.js';
import { openCode2PackageDigest } from '../templates/plugin-package-snapshot.js';
import { stageOpenCodeXdg } from './opencode.js';
import { openCode2McpAction, openCode2ToolPolicies } from './opencode2.js';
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
});
