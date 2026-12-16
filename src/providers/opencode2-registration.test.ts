import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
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
import { openCode2PackageDigest } from '../templates/plugin-package-snapshot.js';
import { CONTAINER_PLUGINS_DIR } from '../container-config.js';
import { markPluginServers, withPluginOwner } from '../templates/create-agent.js';
import { buildContainerArgs } from '../container-runner.js';
import { closeDb, getDb, initMigratedTestDb } from '../db/index.js';
import { listUsageDaily, rollupSessionUsage, summarizeTurnUsage } from '../db/usage.js';
import { listTurnUsageSince } from '../modules/mailbox/ops/reads.js';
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

it.skipIf(!process.env.OC2_PROBE_CLI && !process.env.OC2_PROBE_IMAGE).each([false, true])(
  'enforces managed policy and keeps child effort separate (same model=%s)',
  async (sameModel) => {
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
        OC2_PROBE_SAME_MODEL: sameModel ? '1' : '0',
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
    const out = new Database(path.join(mounts[0].hostPath, 'probe-outbound.db'), { readonly: true });
    try {
      const rows = listTurnUsageSince(out, 0);
      const totals = out
        .prepare(
          `SELECT sum(json_extract(receipt,'$.usage.input')) AS input,
        sum(json_extract(receipt,'$.usage.output') + json_extract(receipt,'$.usage.reasoning')) AS output,
        sum(json_extract(receipt,'$.usage.costUsd')) AS cost FROM opencode2_usage_journal`,
        )
        .get() as {
        input: number;
        output: number;
        cost: number;
      };
      expect(totals.input).toBeGreaterThan(0);
      const turns = out.prepare('SELECT count(*) AS n FROM opencode2_turns').get() as { n: number };
      expect(turns.n).toBeGreaterThan(1);
      const key = group.id + '/thread';
      const child = out
        .prepare(
          `SELECT l.turn_id, j.charge_id FROM opencode2_launches l
        JOIN opencode2_usage_journal j ON j.session_id=l.child
        WHERE json_extract(j.receipt,'$.kind')='step'`,
        )
        .get() as { turn_id: string; charge_id: string };
      const at = rows.findIndex((row) => row.usage_key === 'charge:' + child.charge_id);
      expect(at).toBeGreaterThan(0);
      expect(rows[at]).toMatchObject({
        turn_id: child.turn_id,
        model: sameModel ? 'subq/gpt-fixture' : 'subq/gpt-child',
        supplemental: 1,
        turn_credit: 0,
        effort: null,
        effort_requested: null,
      });
      const wake = out
        .prepare(
          `SELECT j.charge_id FROM opencode2_notifications n
        JOIN opencode2_usage_journal j ON json_extract(j.receipt,'$.periodId')=n.notification`,
        )
        .get() as { charge_id: string };
      const report = rows.findIndex((row) => row.usage_key === 'charge:' + wake.charge_id);
      expect(report).toBeGreaterThan(0);
      expect(rows[report]).toMatchObject({ turn_id: child.turn_id, turn_credit: 0, effort: null, supplemental: 1 });
      const split = Math.min(at, report);
      const ownerTotals = () =>
        getDb().all(
          'SELECT sum(input_tokens) AS input, sum(turn_credit) AS turns FROM turn_usage WHERE turn_id=?',
          child.turn_id,
        );
      const early = rows.slice(0, split);
      const tokens = early
        .filter((row) => row.turn_id === child.turn_id)
        .reduce((sum, row) => sum + (row.input_tokens ?? 0), 0);
      expect(tokens).toBeGreaterThan(0);
      expect(await rollupSessionUsage(early, group.id, key)).toBe(early.length);
      expect(await ownerTotals()).toEqual([{ input: tokens, turns: 1 }]);
      const earlyHigh = (await summarizeTurnUsage({ dimensions: ['effort'] })).find(
        (bucket) => bucket.effort === 'high',
      );
      expect(earlyHigh?.input_tokens).toBe(
        early.filter((row) => row.effort === 'high').reduce((sum, row) => sum + (row.input_tokens ?? 0), 0),
      );
      expect(await rollupSessionUsage(rows.slice(split), group.id, key)).toBe(rows.length - split);
      expect(await rollupSessionUsage(rows, group.id, key)).toBe(0);
      expect(await ownerTotals()).toEqual([
        { input: tokens + rows[at].input_tokens! + rows[report].input_tokens!, turns: 1 },
      ]);
      const supplemental = await getDb().all(
        `SELECT model,effort,effort_requested,sum(input_tokens) AS input_tokens,sum(turn_credit) AS turn_credit
        FROM turn_usage WHERE turn_id=? AND effort IS NULL GROUP BY model,effort,effort_requested ORDER BY model`,
        child.turn_id,
      );
      const unmeasured = { effort: null, effort_requested: null, turn_credit: 0 };
      expect(supplemental).toEqual(
        sameModel
          ? [
              {
                ...unmeasured,
                model: 'subq/gpt-fixture',
                input_tokens: rows[at].input_tokens! + rows[report].input_tokens!,
              },
            ]
          : [
              { ...unmeasured, model: 'subq/gpt-child', input_tokens: rows[at].input_tokens },
              { ...unmeasured, model: 'subq/gpt-fixture', input_tokens: rows[report].input_tokens },
            ],
      );
      const results = rows.filter((row) => row.usage_key?.startsWith('result:'));
      expect(results).toHaveLength(1);
      const polled = results[0].turn_id;
      expect(polled).toBeTruthy();
      const charges = rows.filter((row) => row.turn_id === polled && row.usage_key?.startsWith('charge:'));
      expect(charges).toHaveLength(1);
      expect(charges[0].input_tokens).toBeGreaterThan(0);
      expect(
        await getDb().all('SELECT model, effort, input_tokens, turn_credit FROM turn_usage WHERE turn_id=?', polled),
      ).toEqual([{ model: 'subq/gpt-fixture', effort: 'high', input_tokens: charges[0].input_tokens, turn_credit: 1 }]);
      const roots = rows.filter(
        (row) => row !== rows[at] && row !== rows[report] && row.turn_id && row.usage_key?.startsWith('charge:'),
      );
      expect(roots.length).toBeGreaterThan(turns.n);
      expect(new Set(roots.map((row) => row.effort))).toEqual(new Set(['high']));
      const high = (await summarizeTurnUsage({ dimensions: ['effort'] })).find((bucket) => bucket.effort === 'high');
      expect(high?.turns).toBe(turns.n);
      const rootTokens = roots.reduce((sum, row) => sum + (row.input_tokens ?? 0), 0);
      expect(high?.input_tokens).toBe(rootTokens);
      expect(high?.cost_usd).toBeCloseTo(
        roots.reduce((sum, row) => sum + (row.cost_usd ?? 0), 0),
        4,
      );
      const daily = await listUsageDaily({ agentGroupId: group.id });
      expect(daily.reduce((sum, row) => sum + row.turns, 0)).toBe(turns.n);
      expect(daily.reduce((sum, row) => sum + row.input_tokens!, 0)).toBe(totals.input);
      expect(daily.reduce((sum, row) => sum + row.output_tokens!, 0)).toBe(totals.output);
      expect(daily.reduce((sum, row) => sum + row.cost_usd!, 0)).toBeCloseTo(totals.cost, 12);
    } finally {
      out.close();
    }
  },
  175000,
);
