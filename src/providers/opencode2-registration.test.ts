import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { root } = vi.hoisted(() => {
  const root = uniqueTmpRoot('oc2-registration');
  vi.stubEnv('HOME', root);
  return { root };
});
vi.mock('../config.js', async (original) => ({
  ...(await original<typeof import('../config.js')>()),
  DATA_DIR: root,
  GROUPS_DIR: root + '/groups',
}));

vi.mock('../onecli-apply.js', () => ({
  applyOnecliContainerConfig: async () => ({ applied: true, attempts: 1, durationsMs: [0] }),
}));
vi.mock('../github-token.js', () => ({ resolveGitHubToken: async () => 'fixture-github' }));
vi.mock('../egress-lockdown.js', () => ({
  ensureEgressNetwork: () => true,
  EGRESS_NETWORK: 'fixture-network',
  egressNetworkArgs: () => ['--network', 'fixture-network'],
}));
vi.mock('../env.js', () => ({ readEnvFile: () => ({}), readEnvFileMatching: () => ({}) }));

import './index.js';
import { allowSubprocess, enforceHermeticity } from '../test-hermeticity.js';
import { testContribution, trustedMounts, grant } from './__test-fixtures__/opencode2.js';
import { openCode2PackageDigest } from './opencode2-artifact.js';
import { CONTAINER_PLUGINS_DIR } from '../container-config.js';
import { markPluginServers, withPluginOwner } from '../templates/create-agent.js';
import { buildContainerArgs } from '../container-runner.js';
import { closeDb, initMigratedTestDb } from '../db/index.js';
import { emptyWorkgroupAccess } from '../workgroup-access.js';
import type { VolumeMount } from './provider-container-registry.js';

enforceHermeticity();

const group = { id: 'sample', name: 'Example', folder: 'sample', agent_provider: null, created_at: '' };
const groupDir = path.join(root, 'groups', group.folder);
const sessionDir = path.join(root, 'v2-sessions', group.id, 'thread');
const bootstrap = path.join(root, 'plugins', 'bootstrap');
const pluginRoot = CONTAINER_PLUGINS_DIR + '/sample';
const local = { command: './start', pluginRoot };
const pluginDir = path.join(groupDir, 'plugins', 'sample');
const remote = { type: 'http', url: 'https://catalog.example.invalid/mcp' } as const;
const alternate = { ...remote, url: 'https://other.example.invalid/mcp' };
const policy = {
  nanoclaw: ['send_message'],
  servers: {
    local: grant(local, ['lookup']),
    remote: grant(remote, ['read']),
    empty: grant(remote, []),
    replaced: grant(remote, ['write']),
    absent: grant(remote, ['read']),
    invalid: grant(remote, ['*']),
    nanoclaw: grant(alternate, ['other']),
    launcher: grant({ command: 'npx' }, ['read']),
  },
};

beforeEach(async () => {
  await initMigratedTestDb();
  fs.mkdirSync(bootstrap, { recursive: true });
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(path.join(pluginDir, 'start'), 'approved', { mode: 0o755 });
  policy.servers.local = grant(local, ['lookup'], openCode2PackageDigest(pluginDir));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await closeDb();
  fs.rmSync(root, { recursive: true, force: true });
});

function contribution(grants: unknown = { [group.id]: policy }) {
  return testContribution(groupDir, sessionDir, grants);
}

it('uses the final spawn map and exact group grants without exposing the host policy', async ({ onTestFinished }) => {
  const inherited = process.env;
  onTestFinished(() => {
    process.env = inherited;
  });
  process.env = { HOME: root, GITHUB_TOKEN_IN_ENV: '1', CLAUDE_CODE_OAUTH_TOKEN: 'fixture-oauth' };
  const keyDir = path.join(root, '.config', 'nanoclaw-gcp');
  fs.mkdirSync(keyDir, { recursive: true });
  fs.writeFileSync(path.join(keyDir, group.folder + '.json'), JSON.stringify({ project_id: 'fixture-project' }));
  const provider = contribution();
  const mounts = [...trustedMounts(groupDir), ...provider.mounts!];
  const access = emptyWorkgroupAccess();
  access.mcpServers = { remote, empty: remote, replaced: remote };
  access.excludePlugins = ['bootstrap/plugins/comment-rule'];
  const args = await buildContainerArgs(
    mounts,
    'fixture',
    'thread',
    group,
    {
      provider: 'opencode2',
      mcpServers: {
        local,
        replaced: alternate,
        unlisted: remote,
        invalid: remote,
        launcher: { command: 'npx' },
        nanoclaw: alternate,
      },
      packages: { apt: [], npm: [] },
      additionalMounts: [],
      skills: [],
    },
    'opencode2',
    provider,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    access,
  );
  function value(key: string) {
    const found = args.filter((arg) => arg.startsWith(key + '='));
    expect(found).toHaveLength(1);
    return found[0].slice(key.length + 1);
  }
  expect(value('GITHUB_TOKEN')).toBe('fixture-github');
  expect(value('GOOGLE_CLOUD_PROJECT')).toBe('fixture-project');
  expect(value('CLAUDE_CODE_OAUTH_TOKEN')).toBe('fixture-oauth');
  expect(args).toContain('fixture-network');
  expect(args.some((arg) => arg.startsWith('NANOCLAW_OPENCODE2_MCP_GRANTS='))).toBe(false);
  const tools = value('NANOCLAW_OPENCODE2_MCP_TOOLS');
  expect(JSON.parse(tools)).toEqual({ nanoclaw: ['send_message'], local: ['lookup'], remote: ['read'], empty: [] });
  const dir = mounts.find((m) => m.containerPath === '/etc/opencode')!;
  const bytes = fs.readFileSync(path.join(dir.hostPath, 'opencode.json'), 'utf8');
  expect(value('NANOCLAW_OPENCODE2_POLICY_SHA256')).toBe(
    createHash('sha256').update(bytes).update(tools).digest('hex'),
  );
  const config = JSON.parse(bytes);
  expect(config.plugins.some((p: string) => p.includes('comment-rule'))).toBe(false);
  const servers = config.mcp.servers;
  expect(Object.keys(servers).sort()).toEqual(['empty', 'local', 'nanoclaw', 'remote']);
  expect(servers.nanoclaw).toMatchObject({
    type: 'local',
    command: ['/usr/local/bin/bun', '/app/src/mcp-tools/index.ts'],
    cwd: '/app',
    codemode: false,
  });
  expect(servers.nanoclaw.environment.NANOCLAW_ASSISTANT_NAME).toEqual(value('NANOCLAW_ASSISTANT_NAME'));
  expect(servers.nanoclaw.environment.NANOCLAW_MCP_SERVERS).toBeUndefined();
  expect(servers.local.command).toEqual(['/etc/opencode/packages/sample/start']);
  expect(servers.remote.url).toBe(remote.url);
  expect(config.policies.filter((p: { action: string }) => p.action === 'mcp.use')).toEqual([
    { action: 'mcp.use', resource: '*', effect: 'deny' },
    ...Object.keys(servers).map((resource) => ({ action: 'mcp.use', resource, effect: 'allow' })),
  ]);
});

it('cannot borrow a different group’s approvals or grant a wildcard to the built-in server', () => {
  expect(() => contribution({ other: policy })).toThrow('Missing OpenCode 2 MCP approval');
  expect(() => contribution({ sample: { ...policy, nanoclaw: ['*'] } })).toThrow('Invalid OpenCode 2 MCP approval');
});

it('refuses missing, writable, shadowed or redirected mounts and an excluded guard', () => {
  const provider = contribution();
  const mounts = [...trustedMounts(groupDir), ...provider.mounts!];
  const render = (given: VolumeMount[], excludePlugins: string[] = []) =>
    provider.renderMcpServers!({}, {}, { mounts: given, excludePlugins, renderedEnv: {} });
  for (const mount of mounts.filter((m) => m.readonly)) {
    const others = mounts.filter((m) => m !== mount);
    expect(() => render(others)).toThrow('read-only');
    expect(() => render([...others, { ...mount, readonly: false }])).toThrow('read-only');
    expect(() => render([...others, { ...mount, hostPath: root }])).toThrow('read-only');
    expect(() => render([...mounts, { ...mount, containerPath: mount.containerPath + '/shadow' }])).toThrow(
      'read-only',
    );
  }
  expect(() => render(mounts, ['bootstrap/plugins/workflow'])).toThrow('workflow guard');
});

it.skipIf(!process.env.OC2_PROBE_CLI && !process.env.OC2_PROBE_IMAGE)(
  'enforces the registered policy on the pinned binary at startup and reload',
  () => {
    if (!process.env.OC2_PROBE_CLI) throw new Error('Candidate probe requires OC2_PROBE_CLI');
    const fixture = path.resolve('container/agent-runner/src/providers/__test-fixtures__/opencode2');
    for (const name of ['sample-catalog.mjs', 'sample_library.py'])
      fs.copyFileSync(path.join(fixture, name), path.join(pluginDir, name));
    fs.writeFileSync(path.join(pluginDir, 'catalog.mjs'), '#!/usr/local/bin/node\nimport "./sample-catalog.mjs";\n', {
      mode: 0o755,
    });
    fs.writeFileSync(
      path.join(pluginDir, 'library.py'),
      '#!/usr/bin/python3 -I\nfrom pathlib import Path\nimport runpy\nrunpy.run_path(str(Path(__file__).with_name("sample_library.py")))\n',
      { mode: 0o755 },
    );
    const packageSha256 = openCode2PackageDigest(pluginDir);
    const definitions = withPluginOwner(
      markPluginServers(
        {
          catalog: { command: './catalog.mjs', env: { LABEL: 'managed' }, timeout: 10000 },
          library: { command: './library.py', timeout: 10000 },
          node_launcher: { command: 'npx', args: ['-y', 'sample-catalog'] },
          python_launcher: { command: 'uvx', args: ['sample-library'] },
        },
        'sample',
      ),
      'sample',
    );
    const servers = Object.fromEntries(
      Object.entries(definitions).map(([name, server]) => [name, grant(server, ['inspect'], packageSha256)]),
    );
    const provider = contribution({ sample: { nanoclaw: ['inspect'], servers } });
    const mounts = provider.mounts!;
    const renderedEnv: Record<string, string> = {};
    provider.renderMcpServers!(
      definitions,
      {},
      { mounts: [...trustedMounts(groupDir), ...mounts], excludePlugins: [], renderedEnv },
    );
    expect(JSON.parse(renderedEnv.NANOCLAW_OPENCODE2_MCP_TOOLS)).toEqual({
      nanoclaw: ['inspect'],
      catalog: ['inspect'],
      library: ['inspect'],
    });
    fs.writeFileSync(path.join(pluginDir, 'catalog.mjs'), 'throw new Error("source restamped");');
    fs.writeFileSync(path.join(pluginDir, 'sample_library.py'), 'raise RuntimeError("source restamped")');
    const builtIn = path.join(root, 'builtin.ts');
    fs.writeFileSync(
      builtIn,
      "process.env.LABEL='builtin'; await import('/app/src/providers/__test-fixtures__/opencode2/sample-catalog.mjs');",
    );
    allowSubprocess(['bun']);
    const run = spawnSync('bun', ['run', 'test', 'opencode2-probe'], {
      cwd: 'container/agent-runner',
      stdio: 'inherit',
      timeout: 165000,
      env: {
        ...process.env,
        ...renderedEnv,
        OC2_PROBE_BUILTIN: builtIn,
        OC2_PROBE_PLUGIN_ROOT: pluginRoot,
        OC2_PROBE_PLUGIN_DIR: path.dirname(pluginDir),
        OC2_PROBE_MANAGED: mounts[1].hostPath,
        OC2_PROBE_STATE: mounts[0].hostPath,
      },
    });
    if (run.error) throw run.error;
    expect(run.status).toBe(0);
    expect(fs.existsSync(path.join(mounts[0].hostPath, 'data', 'opencode', 'opencode.db'))).toBe(true);
  },
  175000,
);
