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
import { buildContainerArgs, providerSpawnDefaultEnvArgs } from '../container-runner.js';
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
  fs.writeFileSync(path.join(groupDir, 'container.json'), JSON.stringify({ model: 'savant', effort: 'medium' }));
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
  expect(value('NANOCLAW_OPENCODE2_MODEL')).toBe('subq/subq-savant-latest');
  expect(value('NANOCLAW_OPENCODE2_EFFORT')).toBe('medium');
  expect(config.model).toBe('subq/subq-savant-latest');
  expect(config.providers.subq.settings).toEqual({
    apiKey: 'placeholder',
    transport: 'http',
    baseURL: 'https://api.subq.ai/v1',
  });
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

it("forwards a channel wiring's model and effort pins under the names the managed routing reads", () => {
  expect(providerSpawnDefaultEnvArgs('opencode2', {}, { model: 'savant', effort: 'max' })).toEqual(
    expect.arrayContaining(['NANOCLAW_OPENCODE2_MODEL=savant', 'NANOCLAW_OPENCODE2_EFFORT=max']),
  );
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
  const live = { hostPath: bootstrap, containerPath: '/workspace/plugins/bootstrap', readonly: true };
  expect(() => render([...mounts.filter((m) => m.containerPath !== live.containerPath), live])).toThrow('read-only');
});

it("keeps the group's capability declarations on the group's own model when a channel pins another", () => {
  fs.writeFileSync(path.join(groupDir, 'container.json'), JSON.stringify({ model: 'savant' }));
  const provider = testContribution(
    groupDir,
    sessionDir,
    { [group.id]: policy },
    { OPENCODE_MODEL_CONTEXT_LIMIT: '500000', OPENCODE_MODEL_INPUT_MODALITIES: 'audio' },
  );
  provider.renderMcpServers!(
    {},
    { NANOCLAW_OPENCODE2_MODEL: 'nvidia/pinned' },
    { mounts: [...trustedMounts(groupDir), ...provider.mounts!], excludePlugins: [], renderedEnv: {} },
  );
  const managed = JSON.parse(fs.readFileSync(path.join(provider.mounts![1].hostPath, 'opencode.json'), 'utf8'));
  expect(managed.model).toBe('nvidia/pinned');
  expect(managed.providers.nvidia).toEqual({ settings: { apiKey: 'placeholder', transport: 'http' } });
  expect(managed.providers.subq.models['subq-savant-latest']).toMatchObject({
    limit: { context: 500000, output: 32000 },
    capabilities: { input: ['text', 'audio'] },
  });
  expect(provider.env).toEqual({
    NANOCLAW_OPENCODE2_MODEL_INPUT_MODALITIES: 'audio',
    NANOCLAW_OPENCODE2_DECLARED_MODEL: 'subq/subq-savant-latest',
  });
});

function runManagedProbe(probeEnv: Record<string, string>) {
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
      ...probeEnv,
      OC2_PROBE_BUILTIN: builtIn,
      OC2_PROBE_PLUGIN_ROOT: pluginRoot,
      OC2_PROBE_PLUGIN_DIR: path.dirname(pluginDir),
      OC2_PROBE_MANAGED: mounts[1].hostPath,
      OC2_PROBE_STATE: mounts[0].hostPath,
    },
  });
  if (run.error) throw run.error;
  expect(run.status).toBe(0);
  return mounts[0].hostPath;
}

it.skipIf(!process.env.OC2_PROBE_CLI && !process.env.OC2_PROBE_IMAGE).each([false, true])(
  'enforces managed policy and keeps child effort separate (same model=%s)',
  async (sameModel) => {
    const state = runManagedProbe({ OC2_PROBE_SAME_MODEL: sameModel ? '1' : '0' });
    expect(fs.existsSync(path.join(state, 'data', 'opencode', 'opencode.db'))).toBe(true);
    const out = new Database(path.join(state, 'probe-outbound.db'), { readonly: true });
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

type Charge = {
  turn: string | null;
  model: string | null;
  day: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
};

function totals<T>(rows: T[], key: (row: T) => unknown[], amounts: (row: T) => Omit<Charge, 'turn' | 'model' | 'day'>) {
  const sums = new Map<string, Omit<Charge, 'turn' | 'model' | 'day'>>();
  for (const row of rows) {
    const amount = amounts(row);
    if (!Object.values(amount).some(Boolean)) continue;
    const id = JSON.stringify(key(row));
    const sum = sums.get(id) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
    for (const field of ['input', 'output', 'cacheRead', 'cacheWrite', 'cost'] as const) sum[field] += amount[field];
    sums.set(id, sum);
  }
  return [...sums]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, sum]) => [id, { ...sum, cost: sum.cost.toFixed(12) }]);
}

const ledgerAmounts = (row: {
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  cost_usd: number | null;
}) => ({
  input: row.input_tokens ?? 0,
  output: row.output_tokens ?? 0,
  cacheRead: row.cache_read_tokens ?? 0,
  cacheWrite: row.cache_write_tokens ?? 0,
  cost: row.cost_usd ?? 0,
});

it.skipIf(!process.env.OC2_PROBE_CLI && !process.env.OC2_PROBE_IMAGE)(
  'conserves pinned 2.5.1 fixture charges through central turn_usage and usage_daily across late work and a UTC day',
  async () => {
    const state = runManagedProbe({ OC2_PROBE_CASE: 'conservation' });
    const report = JSON.parse(fs.readFileSync(path.join(state, 'conservation.json'), 'utf8')) as {
      turns: string[];
      days: [string, string];
      cuts: [number, number, number, number];
      title: string;
      charges: Charge[];
    };
    expect(report.title).toMatch(/^charge:auxiliary:[0-9a-f-]{36}$/);
    const out = new Database(path.join(state, 'conservation-outbound.db'), { readonly: true });
    try {
      const rows = listTurnUsageSince(out, 0);
      const key = group.id + '/thread';
      const db = getDb();
      const [first, second, third, end] = report.cuts;
      const [today, tomorrow] = report.days;
      expect(rows.at(-1)?.id).toBe(end);
      const between = (from: number, to: number) => rows.filter((row) => row.id > from && row.id <= to);
      const fold = (from: number, to: number) => rollupSessionUsage(between(from, to), group.id, key);
      const turns = () => db.all('SELECT date, sum(turns) AS turns FROM usage_daily GROUP BY date ORDER BY date');
      const central = async () => ({
        usage: await db.all('SELECT * FROM turn_usage ORDER BY id'),
        daily: await db.all('SELECT * FROM usage_daily ORDER BY date, model'),
        keys: await db.all('SELECT * FROM opencode2_usage_keys ORDER BY usage_key'),
        watermark: await db.all('SELECT * FROM usage_rollup_state'),
      });
      expect(await fold(0, first)).toBe(between(0, first).length);
      expect(await turns()).toEqual([{ date: today, turns: 2 }]);
      expect(await fold(first, second)).toBe(between(first, second).length);
      expect(await turns()).toEqual([{ date: today, turns: 4 }]);
      const committed = await central();
      await db.exec(`CREATE TRIGGER refuse_late BEFORE INSERT ON opencode2_usage_keys WHEN NEW.usage_key='${report.title}'
        BEGIN SELECT RAISE(ABORT, 'central ledger offline'); END`);
      await expect(fold(second, third)).rejects.toThrow('central ledger offline');
      expect(await central()).toEqual(committed);
      await db.exec('DROP TRIGGER refuse_late');
      expect(await fold(second, third)).toBe(between(second, third).length);
      expect(await turns()).toEqual([
        { date: today, turns: 4 },
        { date: tomorrow, turns: 0 },
      ]);
      expect(
        await db.get(
          `SELECT turn_id, turn_credit, usage_key, substr(ts,1,10) AS date FROM turn_usage
          WHERE id=(SELECT ledger_id FROM opencode2_usage_keys WHERE usage_key=?)`,
          report.title,
        ),
      ).toEqual({ turn_id: report.turns[0], turn_credit: 0, usage_key: null, date: tomorrow });
      expect(await fold(third, end)).toBe(between(third, end).length);
      expect(await turns()).toEqual([
        { date: today, turns: 4 },
        { date: tomorrow, turns: 5 },
      ]);
      const folded = await central();
      expect(await rollupSessionUsage(rows, group.id, key)).toBe(0);
      expect(await fold(second, third)).toBe(0);
      expect(await central()).toEqual(folded);

      const fixtureAmounts = ({ input, output, cacheRead, cacheWrite, cost }: Charge) => ({
        input,
        output,
        cacheRead,
        cacheWrite,
        cost,
      });
      const byOwner = totals(report.charges, (c) => [c.turn, c.model], fixtureAmounts);
      const charged = rows.filter((row) => row.usage_key?.startsWith('charge:'));
      expect(totals(charged, (row) => [row.turn_id, row.model], ledgerAmounts)).toEqual(byOwner);
      const ledger = await db.all<
        Parameters<typeof ledgerAmounts>[0] & { turn_id: string | null; model: string | null }
      >('SELECT * FROM turn_usage');
      expect(totals(ledger, (row) => [row.turn_id, row.model], ledgerAmounts)).toEqual(byOwner);
      const daily = await listUsageDaily({ agentGroupId: group.id });
      expect(
        totals(
          daily,
          (row) => [row.date, row.model],
          (row) => ({
            input: row.input_tokens!,
            output: row.output_tokens!,
            cacheRead: row.cache_read_tokens!,
            cacheWrite: row.cache_write_tokens!,
            cost: row.cost_usd!,
          }),
        ),
      ).toEqual(totals(report.charges, (c) => [c.day, c.model ?? ''], fixtureAmounts));
      expect(
        await db.all(
          'SELECT turn_id, sum(turn_credit) AS credit FROM turn_usage GROUP BY turn_id HAVING credit > 0 ORDER BY turn_id',
        ),
      ).toEqual([...report.turns].sort().map((turn_id) => ({ turn_id, credit: 1 })));
    } finally {
      out.close();
    }
  },
  175000,
);

it.skipIf(!process.env.OC2_PROBE_CLI && !process.env.OC2_PROBE_IMAGE)(
  'retries a batch stopped mid-step under its original turn on the pinned 2.5.1 binary',
  async () => {
    const state = runManagedProbe({ OC2_PROBE_CASE: 'retry' });
    const report = JSON.parse(fs.readFileSync(path.join(state, 'retry.json'), 'utf8')) as {
      owner: string;
      turns: string[];
      prompts: string[];
    };
    expect(report.prompts).toHaveLength(2);
    const out = new Database(path.join(state, 'retry-outbound.db'), { readonly: true });
    try {
      const rows = listTurnUsageSince(out, 0);
      expect(await rollupSessionUsage(rows, group.id, group.id + '/thread')).toBe(rows.length);
      expect(
        await getDb().all(
          'SELECT turn_id, sum(turn_credit) AS credit FROM turn_usage GROUP BY turn_id HAVING credit > 0 ORDER BY turn_id',
        ),
      ).toEqual([...report.turns].sort().map((turn_id) => ({ turn_id, credit: 1 })));
    } finally {
      out.close();
    }
  },
  175000,
);
