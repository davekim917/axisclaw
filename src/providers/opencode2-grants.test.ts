import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { root } = vi.hoisted(() => {
  const root = uniqueTmpRoot('oc2-grants');
  vi.stubEnv('HOME', root);
  return { root };
});
vi.mock('../config.js', async (original) => ({
  ...(await original<typeof import('../config.js')>()),
  DATA_DIR: root,
  GROUPS_DIR: root + '/groups',
}));

import './index.js';
import { CONTAINER_PLUGINS_DIR, type ContainerConfig, type McpServerConfig } from '../container-config.js';
import { spawnMcpServers } from '../container-runner.js';
import { log } from '../log.js';
import { openCode2PackageDigest } from '../templates/plugin-package-snapshot.js';
import { enforceHermeticity } from '../test-hermeticity.js';
import { emptyWorkgroupAccess } from '../workgroup-access.js';
import { grant, testContribution, trustedMounts } from './__test-fixtures__/opencode2.js';
import { proposeGroupOpenCode2Grant, proposeOpenCode2Grant } from './opencode2-grants.js';

enforceHermeticity();

const groupDir = path.join(root, 'groups', 'sample');
const pluginDir = path.join(groupDir, 'plugins', 'catalog');
const catalog = { command: CONTAINER_PLUGINS_DIR + '/catalog/run', args: ['--stdio'] };
const remote = {
  type: 'http',
  url: 'https://catalog.example.invalid/fixture-secret-pathtoken/mcp?workspace=fixture-secret-query',
  headers: { 'x-request-id': 'fixture-secret-header' },
} as const;
const reviewed = {
  nanoclaw: ['send_message'],
  servers: { catalog: ['inspect'], remote: ['read'], linear: ['list_issues'], launcher: ['run'], outside: ['run'] },
};

function finalMap(catalogArgs = catalog.args, stored: Record<string, unknown> = {}) {
  const config = {
    tools: [],
    mcpServers: {
      catalog: { ...catalog, args: catalogArgs },
      remote,
      launcher: {
        command: '/usr/local/bin/npx',
        args: [
          '-y',
          'catalog-server',
          'https://reader:fixture-secret-userinfo@example.invalid/mcp?token=fixture-secret-query',
          '--endpoint=HTTPS://bridge.example.invalid/mcp?workspace=fixture-secret-query#fixture-secret-fragment',
          'postgres://reader:fixture-secret-password@example.invalid/app',
          'https://[fixture-secret-malformed/',
        ],
        env: { REGION: 'fixture-secret-env', 'fixture-secret-env-name': 'value' },
      },
      outside: {
        command: '/opt/fixture-secret-dir/fixture-secret-bin',
        args: ['--token=fixture-secret-flag', '--password', 'fixture-secret-spaced', 'fixture-secret-positional'],
        pluginRoot: CONTAINER_PLUGINS_DIR + '/catalog',
        cwd: './fixture-secret-cwd',
      },
      ...stored,
    },
  } as unknown as ContainerConfig;
  return spawnMcpServers(config, { ...emptyWorkgroupAccess(), tools: ['linear'] }, 'sample');
}

function render(definitions: ReturnType<typeof finalMap>, entry: unknown) {
  const provider = testContribution(groupDir, path.join(root, 'sessions', 'sample', 'thread'), { sample: entry });
  const env: Record<string, string> = {};
  provider.renderMcpServers!(
    definitions,
    {},
    { mounts: [...trustedMounts(groupDir), ...provider.mounts!], excludePlugins: [], renderedEnv: env },
  );
  return JSON.parse(env.NANOCLAW_OPENCODE2_MCP_TOOLS) as Record<string, string[]>;
}

beforeEach(() => {
  fs.mkdirSync(path.join(root, 'plugins', 'bootstrap'), { recursive: true });
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(path.join(pluginDir, 'run'), 'reviewed', { mode: 0o755 });
  fs.writeFileSync(
    path.join(root, 'fleet-mcp-servers.json'),
    JSON.stringify({ version: 1, mcpServers: { docs: { type: 'http', url: 'https://docs.example.invalid/mcp' } } }),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

it('verifies packages where they sit, so a proposal needs no writable temporary directory', () => {
  const unwritable = path.join(root, 'unwritable-tmp');
  fs.mkdirSync(unwritable, { mode: 0o500 });
  vi.spyOn(os, 'tmpdir').mockReturnValue(unwritable);
  const proposal = proposeOpenCode2Grant(groupDir, finalMap(), reviewed);
  expect(proposal.entry.servers.catalog).toEqual(grant(catalog, ['inspect'], openCode2PackageDigest(pluginDir)));
  expect(fs.readdirSync(unwritable)).toEqual([]);
});

it('proposes an entry the host renderer admits exactly, from the spawn map', () => {
  const definitions = finalMap();
  const proposal = proposeOpenCode2Grant(groupDir, definitions, reviewed);
  expect(proposal.entry).toEqual({
    nanoclaw: ['send_message'],
    servers: {
      catalog: grant(catalog, ['inspect'], openCode2PackageDigest(pluginDir)),
      remote: grant(remote, ['read']),
      linear: grant({ type: 'http', url: 'https://mcp.linear.app/mcp' }, ['list_issues']),
    },
  });
  expect(proposal.unreviewed).toEqual(['docs']);
  for (const [name, server] of Object.entries(definitions))
    expect(proposal.servers[name].sha256).toBe(grant(server, []).sha256);
  expect(proposal.servers.catalog.packageSha256).toBe(openCode2PackageDigest(pluginDir));
  const warn = vi.spyOn(log, 'warn');
  expect(render(definitions, proposal.entry)).toEqual({
    nanoclaw: ['send_message'],
    catalog: ['inspect'],
    remote: ['read'],
    linear: ['list_issues'],
  });
  expect(warn).not.toHaveBeenCalledWith('Skipping OpenCode 2 MCP server', expect.anything());
});

it('prints each server as fields and host-valid names only, and no secret from any server, admitted or refused', () => {
  const leaky = {
    type: 'http',
    url: 'https://reader:fixture-secret-userinfo@example.invalid/mcp?token=fixture-secret-query#fixture-secret-fragment',
  } as const;
  const misnamed = {
    type: 'http',
    url: 'https://fixture-secret-host.example.invalid/mcp',
    headers: { 'x fixture-secret-header-name': 'value', 'x-trace': 'value' },
  } as const;
  const proposal = proposeOpenCode2Grant(
    groupDir,
    finalMap(catalog.args, { leaky, 'misnamed.fixture-secret-name': misnamed }),
    reviewed,
  );
  expect(proposal.refused).toEqual([
    { server: 'launcher', reason: 'npx requires a packaged executable under /workspace/agent/plugins' },
    { server: 'outside', reason: 'Expected an absolute executable under /workspace/agent/plugins without .. segments' },
    { server: 'leaky', reason: 'Invalid server definition or tool grant' },
    { server: 'omitted (invalid name) 1', reason: 'Invalid server definition or tool grant' },
  ]);
  expect(JSON.stringify(proposal)).not.toContain('fixture-secret');
  expect(proposal.servers.catalog).toEqual({
    argCount: 1,
    envKeys: [],
    sha256: grant(catalog, []).sha256,
    packageSha256: openCode2PackageDigest(pluginDir),
  });
  expect(proposal.servers.remote).toEqual({
    scheme: 'https',
    headerKeys: ['x-request-id'],
    sha256: grant(remote, []).sha256,
  });
  expect(proposal.servers.launcher).toMatchObject({ argCount: 6, envKeys: ['REGION', 'omitted (invalid name)'] });
  expect(proposal.servers.outside).toMatchObject({ argCount: 4 });
  expect(proposal.servers.leaky).toEqual({ scheme: 'https', headerKeys: [], sha256: grant(leaky, []).sha256 });
  expect(proposal.servers['omitted (invalid name) 1']).toEqual({
    scheme: 'https',
    headerKeys: ['omitted (invalid name)', 'x-trace'],
    sha256: grant(misnamed, []).sha256,
  });
});

it('refuses each invalid stored definition alone with the host reason, and still proposes the rest', () => {
  const stored = {
    empty: null,
    numeric: { command: 42, args: 'fixture-secret-args' },
    scalar: 'postgres://reader:fixture-secret-scalar@example.invalid/app',
  };
  const proposal = proposeOpenCode2Grant(groupDir, finalMap(catalog.args, stored), reviewed);
  expect(JSON.stringify(proposal)).not.toContain('fixture-secret');
  for (const server of Object.keys(stored))
    expect(proposal.refused).toContainEqual({ server, reason: 'Invalid server definition or tool grant' });
  expect(Object.keys(proposal.entry.servers)).toEqual(['catalog', 'remote', 'linear']);
  expect(proposal.servers.numeric).toEqual({
    argCount: undefined,
    envKeys: [],
    sha256: grant(stored.numeric as unknown as McpServerConfig, []).sha256,
  });
});

it('leaves an old entry unmatched once the definition or the package changes', () => {
  const { entry } = proposeOpenCode2Grant(groupDir, finalMap(), reviewed);
  const warn = vi.spyOn(log, 'warn');
  expect(render(finalMap(['--stdio', '--verbose']), entry)).not.toHaveProperty('catalog');
  expect(warn).toHaveBeenCalledWith('Skipping OpenCode 2 MCP server', {
    server: 'catalog',
    reason: 'Missing or mismatched server approval',
  });
  fs.writeFileSync(path.join(pluginDir, 'run'), 'changed', { mode: 0o755 });
  expect(render(finalMap(), entry)).not.toHaveProperty('catalog');
  expect(warn).toHaveBeenCalledWith('Skipping OpenCode 2 MCP server', {
    server: 'catalog',
    reason: 'Missing or mismatched package approval',
  });
});

it('refuses a package it cannot digest with the walk error, and still grants the other servers', () => {
  const linkedDir = path.join(groupDir, 'plugins', 'linked');
  fs.mkdirSync(linkedDir);
  fs.writeFileSync(path.join(linkedDir, 'run'), 'reviewed', { mode: 0o755 });
  fs.symlinkSync(path.join(pluginDir, 'run'), path.join(linkedDir, 'helper'));
  const definitions = { ...finalMap(), linked: { command: CONTAINER_PLUGINS_DIR + '/linked/run' } };
  const proposal = proposeOpenCode2Grant(groupDir, definitions, {
    ...reviewed,
    servers: { ...reviewed.servers, linked: ['run'] },
  });
  expect(proposal.refused).toContainEqual({
    server: 'linked',
    reason: 'Missing or mismatched package approval (package could not be digested)',
  });
  expect(proposal.servers.linked.packageSha256).toBeUndefined();
  expect(Object.keys(proposal.entry.servers)).toEqual(['catalog', 'remote', 'linear']);
});

it('refuses a reviewed list naming an unknown server or a wildcard built-in grant', () => {
  expect(() => proposeOpenCode2Grant(groupDir, finalMap(), { ...reviewed, servers: { absent: ['read'] } })).toThrow(
    'Reviewed tools name servers outside the final MCP map: absent',
  );
  expect(() => proposeOpenCode2Grant(groupDir, finalMap(), { ...reviewed, nanoclaw: ['*'] })).toThrow();
});

it('proposes no servers for a wiki actor, whose spawn renders none, and fails where the spawn would', async () => {
  const wikiDir = path.join(root, 'groups', '_ops', 'wiki');
  fs.mkdirSync(wikiDir, { recursive: true });
  fs.writeFileSync(
    path.join(wikiDir, 'actors.json'),
    JSON.stringify({ version: 1, actorGroupIds: ['writer', 'verifier'] }),
  );
  fs.writeFileSync(
    path.join(wikiDir, 'admission.json'),
    JSON.stringify({
      version: 1,
      workgroupId: 'example',
      repository: 'wiki',
      defaultRef: 'refs/heads/main',
      writerGroupId: 'writer',
      verifierGroupId: 'verifier',
      seriesId: 'synth-example',
      sourcePrefixes: ['https://primary.example.invalid/'],
      notification: { channelType: 'test', instance: 'test', platformId: 'example', threadId: null },
    }),
  );
  const writer = { id: 'writer', folder: 'sample' };
  const config = { wikiMaintenance: true, provider: 'codex', tools: [], mcpServers: {} } as unknown as ContainerConfig;
  expect(await proposeGroupOpenCode2Grant(writer, config, { nanoclaw: [], servers: {} })).toEqual({
    entry: { nanoclaw: [], servers: {} },
    refused: [],
    unreviewed: [],
    servers: {},
    reason: 'Wiki maintenance actor: the spawn runs the restricted wiki runtime, which renders no MCP servers',
  });
  await expect(
    proposeGroupOpenCode2Grant(writer, { ...config, wikiMaintenance: undefined }, { nanoclaw: [], servers: {} }),
  ).rejects.toThrow('Enrolled wiki actor is missing its restricted-profile marker');
});
