import { expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { allowNetwork, allowSubprocess, allowWritesTo } from '../test-hermeticity.js';
import { MEMORY_SESSION_HOOK } from '../memory/session-hook.js';
import { openCode2Reservations } from '../modules/mailbox/opencode2-reservations.js';
import { applyOutboundPragmas } from '../mailbox/sqlite/connection.js';
import { initTestSessionDbAt, closeSessionDb } from '../modules/mailbox/testing.js';
import { _setConfigForTest, _resetConfig } from '../config.js';
import { runPollLoop } from '../poll-loop.js';
import { getContinuation } from '../db/session-state.js';
import { recordTurnUsage } from '../modules/mailbox/turn-usage.js';
import { createProvider } from './factory.js';
import { openCode2RunnerBindings } from '../modules/mailbox/opencode2.js';
import './opencode2.js';
import { OPENCODE2_EDIT_CHECKS, type OpenCode2Options } from './opencode2.js';
import { openCode2Lease } from './opencode2-lease.js';
import { resetOpenCode2State } from './opencode2-opener.js';
import { openCode2Runtime } from './opencode2-runtime.js';
import { auxiliaryPrefix, balanceFields } from './opencode2-auxiliary.js';
import { openCode2ChargeSource } from './opencode2-charge-source.js';
import { openCode2Plugins } from './opencode2-plugins.js';
import { openCode2Pool, type OpenLease } from './opencode2-pool.js';
import { openCode2Database, openCode2HostLaunch } from './opencode2-host.js';
import type { PromptOrigin, ProviderEvent } from './types.js';
import {
  fixtureCertificates,
  forwardTo,
  gatewayStandIn,
  loopbackModel,
  pinnedClient,
  runIsolated,
} from './__test-fixtures__/opencode2/transport.js';
import layout from './opencode2-layout.json' with { type: 'json' };

// The lease refuses reconfiguration. The probe still reloads and drives auxiliary work through a second client on the same server, to show admission and accounting hold if a reload ever happens.
async function controlled(launch: Parameters<typeof openCode2Lease>[0], OpenCode: any) {
  let control: any;
  const lease = await openCode2Lease(launch, (options) => {
    control = OpenCode.make({ ...options, fetch });
    return OpenCode.make(options);
  });
  return Object.assign(lease, { control });
}

const { OC2_PROBE_CLI: cli, OC2_PROBE_CLIENT: clientRoot, OC2_PROBE_BOOTSTRAP: bootstrap } = process.env;

const managed = process.env.OC2_PROBE_MANAGED;
const isolated = process.env.OC2_PROBE_ISOLATED === '1';
const probeCase = process.env.OC2_PROBE_CASE;
const conservation = probeCase === 'conservation';
const enabled = Boolean(cli || clientRoot || bootstrap);

it.skipIf(!enabled || isolated)(
  'runs both probe modes with private mounts and loopback only',
  () => {
    if (!cli || !clientRoot || !bootstrap)
      throw new Error('Set OC2_PROBE_CLI, OC2_PROBE_CLIENT and OC2_PROBE_BOOTSTRAP together');
    const modules = path.resolve(clientRoot, '../..');
    if (
      path.join(modules, '@opencode/client') !== path.resolve(clientRoot) ||
      path.basename(modules) !== 'node_modules'
    )
      throw new Error('Expected an isolated node_modules/@opencode/client installation');
    const mounts = ['plugins/workflow/hooks', 'plugins/comment-rule', 'integrations/opencode2/comment-rule'];
    const state = process.env.OC2_PROBE_STATE;
    const image = managed && process.env.OC2_PROBE_IMAGE;
    const pluginRoot = process.env.OC2_PROBE_PLUGIN_ROOT;
    const builtIn = process.env.OC2_PROBE_BUILTIN;
    if (managed && (!state || !pluginRoot || !builtIn)) throw new Error('Missing host state or plugin mount');
    const app = path.dirname(path.dirname(layout.providers));
    const env: Record<string, string> = {
      HOME: '/tmp',
      PATH: managed ? '/tools:/usr/local/bin:/usr/bin:/bin' : '/tools:/usr/bin:/bin',
      OC2_PROBE_ISOLATED: '1',
      OC2_PROBE_CLI: '/tools/opencode2',
      OC2_PROBE_CLIENT: '/tools/node_modules/@opencode/client',
      OC2_PROBE_BOOTSTRAP: layout.bootstrap,
    };
    const readonly: [string, string][] = [
      [cli, env.OC2_PROBE_CLI],
      [modules, '/tools/node_modules'],
      [path.resolve(import.meta.dir, '..'), path.dirname(layout.providers)],
      [fs.realpathSync(path.resolve(import.meta.dir, '../../node_modules')), path.join(app, 'node_modules')],
    ];
    for (const dir of mounts) readonly.push([path.join(bootstrap, dir), path.join(layout.bootstrap, dir)]);
    const args = ['test', '--preload', './src/test-hermeticity.ts', './src/providers/opencode2-probe.test.ts'];
    const plugins = process.env.OC2_PROBE_PLUGIN_DIR;
    const certificates = fs.mkdtempSync(path.join(os.tmpdir(), 'oc2-probe-certificates-'));
    allowWritesTo(certificates);
    fixtureCertificates(certificates, ['api.subq.ai']);
    readonly.push([certificates, '/tools/certs']);
    if (managed && builtIn && state && pluginRoot) {
      env.OC2_PROBE_MANAGED = '1';
      env.OC2_PROBE_SAME_MODEL = process.env.OC2_PROBE_SAME_MODEL ?? '0';
      env.OC2_PROBE_PLUGIN_ROOT = pluginRoot;
      env.NANOCLAW_OPENCODE2_POLICY_SHA256 = process.env.NANOCLAW_OPENCODE2_POLICY_SHA256!;
      env.NANOCLAW_OPENCODE2_MCP_TOOLS = process.env.NANOCLAW_OPENCODE2_MCP_TOOLS!;
      if (!plugins) throw new Error('Missing source plugin directory');
      readonly.push(
        [builtIn, path.join(app, 'src/mcp-tools/index.ts')],
        [managed, layout.managed],
        [plugins, path.dirname(pluginRoot)],
      );
    }
    using _certificates = { [Symbol.dispose]: () => fs.rmSync(certificates, { recursive: true, force: true }) };
    const setenv: Record<string, string> = {};
    if (probeCase) {
      if (!state || !env.OC2_PROBE_MANAGED) throw new Error('Probe cases need the managed state mount');
      env.OC2_PROBE_CASE = probeCase;
    }
    if (conservation && state) {
      allowWritesTo(state);
      allowSubprocess(['gcc']);
      const library = path.join(state, 'clock.so');
      const shim = path.join(import.meta.dir, '__test-fixtures__/opencode2/clock.c');
      execFileSync('gcc', ['-shared', '-fPIC', '-o', library, shim]);
      fs.writeFileSync(path.join(state, 'clock-offset'), new Uint8Array(8));
      readonly.push([library, '/tools/clock.so']);
      setenv.LD_PRELOAD = '/tools/clock.so';
      setenv.CLOCK_SHIM_FILE = path.join(layout.state, 'clock-offset');
    }
    if (image && state) {
      if (!/^sha256:[0-9a-f]{64}$/.test(image)) throw new Error('Expected a local candidate image ID');
      allowSubprocess(['docker']);
      execFileSync(
        'docker',
        [
          'run',
          '--rm',
          '--pull=never',
          '--network=none',
          '--read-only',
          '--cap-drop=ALL',
          '--security-opt=no-new-privileges',
          '--cpus=2',
          '--memory=3g',
          '--tmpfs',
          '/tmp:exec,mode=1777',
          '--tmpfs',
          '/workspace:exec,mode=1777',
          '--tmpfs',
          '/workspace/agent:exec,mode=1777',
          ...readonly.flatMap(([source, target]) => ['--mount', `type=bind,src=${source},dst=${target},readonly`]),
          '--mount',
          `type=bind,src=${state},dst=${layout.state}`,
          ...Object.entries({ ...env, ...setenv }).flatMap(([key, value]) => ['-e', key + '=' + value]),
          '--workdir',
          app,
          '--entrypoint',
          '/usr/local/bin/bun',
          image,
          ...args,
        ],
        { stdio: 'inherit', timeout: 135000 },
      );
      return;
    }
    runIsolated(app, env, readonly, args, managed ? state : undefined, 135000, setenv);
  },
  140000,
);

const mcpFixture = fs.readFileSync(
  path.join(import.meta.dir, '__test-fixtures__', 'opencode2', 'sample-catalog.mjs'),
  'utf8',
);

async function feedbackFixture(root: string, bootstrap: string) {
  const capabilities = path.join(root, 'capabilities.json');
  const lane = { target: 'sample', roles: ['TEST_ROLE'] };
  fs.writeFileSync(capabilities, JSON.stringify({ session: { services: [{ approvedRun: [lane] }] } }));
  // Set the in-process test seam in the CLI's plugin graph. The workspace cannot select the capability snapshot.
  const dir = path.join(root, 'opencode2-runner');
  fs.mkdirSync(dir);
  fs.writeFileSync(
    path.join(dir, 'index.ts'),
    [
      `import { setCapabilitiesPathForTest } from ${JSON.stringify(path.resolve(import.meta.dir, '../approved-run-hint.ts'))};`,
      `setCapabilitiesPathForTest(${JSON.stringify(capabilities)});`,
      `export {default} from ${JSON.stringify(path.join(import.meta.dir, 'opencode2-runner/index.ts'))};`,
    ].join('\n'),
  );
  const verifier = path.join(root, 'opencode2-plugins.ts');
  fs.copyFileSync(path.join(import.meta.dir, 'opencode2-plugins.ts'), verifier);
  fs.copyFileSync(path.join(import.meta.dir, 'opencode2-layout.json'), path.join(root, 'opencode2-layout.json'));
  return (await import(verifier)).openCode2Plugins(bootstrap, true) as ReturnType<typeof openCode2Plugins>;
}

it.skipIf(!isolated || Boolean(managed))(
  'recovers committed step, title, generation and compaction usage across a stock 2.5.1 server restart',
  async () => {
    if (!cli || !clientRoot || !bootstrap) throw new Error('Missing pinned fixture');
    allowSubprocess([cli, 'python3']);
    allowNetwork();
    expect(Object.keys(os.networkInterfaces())).toEqual(['lo']);
    const root = fs.mkdtempSync('/tmp/charge-source-');
    allowWritesTo(root);
    const cwd = path.join(root, 'project');
    fs.mkdirSync(cwd);
    const database = path.join(root, 'opencode.db');
    const plan = openCode2Plugins(bootstrap, false);
    const calls: [string, object][] = [];
    await using fixture = loopbackModel(calls, false, true);
    const env = {
      HOME: root,
      PATH: process.env.PATH,
      OPENCODE_TEST_HOME: root,
      OPENCODE_DB: database,
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...fixture.config, plugins: plan.plugins }),
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_DISABLE_FFF: '1',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      FIXTURE_KEY: 'placeholder',
      NO_PROXY: '127.0.0.1',
      no_proxy: '127.0.0.1',
      NANOCLAW_OPENCODE2_SYSTEM_INSTRUCTIONS_FILE: '',
      NANOCLAW_OPENCODE2_MCP_TOOLS: '{}',
    };
    const OpenCode = await pinnedClient(cli, clientRoot, cwd, env);
    const start = () =>
      controlled({ executable: cli, cwd, env, plugins: plan, signal: AbortSignal.timeout(40000) }, OpenCode);
    const model = { providerID: 'subq', id: 'gpt-fixture', variant: 'medium' };
    let sessionID: string;
    let childID: string;
    let failedID: string;
    const outbound = path.join(root, 'outbound.db');
    const disconnected = path.join(root, 'disconnected.db');
    const refuse = `CREATE TRIGGER refuse_charge BEFORE INSERT ON opencode2_usage_journal
      BEGIN SELECT RAISE(ABORT, 'charge write failed'); END`;
    let recorded: string[];
    const first = await start();
    try {
      using ledger = new Database(outbound);
      applyOutboundPragmas(ledger);
      const source = openCode2ChargeSource(database, ledger);
      using offlineLedger = new Database(disconnected);
      applyOutboundPragmas(offlineLedger);
      const offline = openCode2ChargeSource(database, offlineLedger);
      ledger.exec(refuse);
      const initial = await openCode2Runtime(first).submit({
        model,
        title: 'Orchid',
        text: 'hello',
        reservePrompt: async (id) => {
          source.baseline(id);
          offline.baseline(id);
          return 'msg_' + randomUUID();
        },
      });
      sessionID = initial.sessionID;
      expect(initial.text).toBe('finished');
      expect(fixture.params).toHaveLength(1);
      expect(() => source.recover(sessionID)).toThrow('charge write failed');
      expect((await first.client.session.get({ sessionID })).tokens.input).toBe(100);
      expect((await first.client.message.list({ sessionID, limit: 10 })).data).toContainEqual(
        expect.objectContaining({ type: 'assistant', tokens: expect.objectContaining({ input: 100 }) }),
      );
      expect(ledger.prepare('SELECT * FROM opencode2_usage_journal').all()).toEqual([]);
      ledger.exec('DROP TRIGGER refuse_charge');
      await first.control.session.update({ sessionID, title: '' });
      expect(fixture.params).toHaveLength(2);
      expect(source.recover(sessionID)).toMatchObject([
        { kind: 'step', model: 'subq/gpt-fixture', usage: { input: 100 } },
        { kind: 'unattributed', model: null, usage: { input: 110 } },
      ]);
      await first.control.session.generate({ sessionID, prompt: 'generate a note' });
      expect(fixture.params).toHaveLength(3);
      source.recover(sessionID);
      await first.control.session.compact({ sessionID });
      try {
        await Promise.race([
          fixture.retrySummary.promise,
          Bun.sleep(5000).then(() => {
            throw new Error('Missing compaction retry');
          }),
        ]);
        source.recover(sessionID);
      } finally {
        fixture.releaseSummary.resolve();
      }
      await first.client.experimental.session.wait({ sessionID });
      // The first summary lacks a required heading. The corrective request incurs a second charge.
      expect(fixture.params).toHaveLength(5);
      recorded = source.recover(sessionID).map((row) => row.id);
      const child = await first.client.session.create({ parentID: sessionID, model, title: 'Leaf' });
      childID = child.id;
      source.baseline(childID);
      await first.control.session.generate({ sessionID: childID, prompt: 'child note' });
      expect(fixture.params).toHaveLength(6);
      source.recover(childID);
      ledger.exec(refuse);
      await first.client.session.prompt({
        sessionID: childID,
        id: 'msg_' + randomUUID(),
        text: 'finish the child task',
        delivery: 'queue',
      });
      await first.client.experimental.session.wait({ sessionID: childID });
      for (let n = 0; n < 200 && fixture.params.length < 8; n++) await Bun.sleep(25);
      await first.client.experimental.session.wait({ sessionID });
      expect(fixture.params).toHaveLength(8);
      const failed = await first.client.session.create({ model, title: 'Incomplete', location: { directory: cwd } });
      failedID = failed.id;
      source.baseline(failedID);
      await first.client.session.prompt({
        sessionID: failedID,
        id: 'msg_' + randomUUID(),
        text: 'filtered fixture',
        delivery: 'queue',
      });
      await first.client.experimental.session.wait({ sessionID: failedID });
      expect(fixture.params).toHaveLength(9);
      for (const id of [sessionID, childID, failedID]) expect(() => source.recover(id)).toThrow('charge write failed');
    } finally {
      await first.close();
    }
    const second = await start();
    try {
      using ledger = new Database(outbound, { create: false, readwrite: true });
      applyOutboundPragmas(ledger);
      ledger.exec('DROP TRIGGER refuse_charge');
      const source = openCode2ChargeSource(database, ledger);
      const snapshot = source.recover(sessionID);
      // The second reader has seen no requests since enrollment, including the two compaction calls.
      using offlineLedger = new Database(disconnected, { create: false, readwrite: true });
      applyOutboundPragmas(offlineLedger);
      const offline = openCode2ChargeSource(database, offlineLedger);
      {
        using provider = new Database(database, { readonly: true });
        const prefix = auxiliaryPrefix(sessionID);
        const boundaries = provider.prepare<{value:string},[string,string]>(
          'SELECT value FROM kv WHERE key>=? AND key<? ORDER BY key',
        ).all(prefix,prefix+';').map(({value}) => JSON.parse(value));
        expect(boundaries.map((b) => [b.kind,b.model,b.balance.input])).toEqual([
          ['title','subq/gpt-fixture',100],
          ['generate','subq/gpt-fixture',210],
          ['compaction','subq/gpt-fixture',330],
          ['compaction','subq/gpt-fixture',460],
        ]);
        expect(new Set(boundaries.map((b) => b.id)).size).toBe(4);
      }
      const missed = offline.recover(sessionID);
      const sampledSteps = snapshot.filter((row) => row.kind === 'step');
      expect(sampledSteps.map((row) => row.provider)).toEqual([
        { beforeUsd: '0', afterUsd: '0.000534' },
        { beforeUsd: '0.001485', afterUsd: '0.001882' },
      ]);
      expect(missed.filter((row) => row.kind === 'step')).toEqual(
        sampledSteps.map((row) => ({ ...row, provider: { beforeUsd: '0', afterUsd: '0.001882' } })),
      );
      const gap = missed.filter((row) => row.kind === 'unattributed');
      expect(gap.map((row) => [row.boundary?.kind, row.usage?.input])).toEqual([
        ['title', 110], ['generate', 120], ['compaction', 130], ['compaction', 140],
      ]);
      expect(gap.map((row) => row.usage)).toEqual(snapshot.slice(1, 5).map((row) => row.usage));
      expect(gap.map((row) => row.id)).toEqual(snapshot.slice(1, 5).map((row) => row.id));
      expect(gap.every((row) => row.model === null && row.boundary?.model === 'subq/gpt-fixture')).toBe(true);
      expect(gap.reduce((sum, row) => sum + Number(row.usage!.costUsd), 0)).toBeCloseTo(0.001228, 12);
      expect(offline.recover(sessionID)).toEqual(missed);
      expect(snapshot.slice(0, 5).map((row) => row.id)).toEqual(recorded);
      const child = source.recover(childID);
      expect(child.map((row) => row.parentID)).toEqual([sessionID, sessionID, sessionID]);
      expect(child.map((row) => row.usage?.input)).toEqual([150, 160, 0]);
      // The provider has already summed these two amounts in a SQLite REAL before we read them.
      const usd19 = (units: bigint) => '0.' + units.toString().padStart(19, '0');
      expect(String((await second.client.session.get({ sessionID: childID })).cost)).toBe(usd19(7_340_000_000_000_001n));
      expect(child[2]).toMatchObject({
        kind: 'rounding',
        model: null,
        provider: { beforeUsd: '0.000357', afterUsd: usd19(7_340_000_000_000_001n) },
        remainderUsd: usd19(1n),
        usage: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, costUsd: '0' },
      });
      expect(source.recover(childID)).toEqual(child);
      expect(snapshot.map((row) => row.usage?.input)).toEqual([100, 110, 120, 130, 140, 170]);
      const failed = source.recover(failedID);
      expect(failed.map((row) => row.usage?.input)).toEqual([180]);
      const failureHistory = await second.client.message.list({ sessionID: failedID, limit: 10 });
      expect(failureHistory.data).toContainEqual(
        expect.objectContaining({
          type: 'assistant',
          error: expect.anything(),
          tokens: expect.objectContaining({ input: 180 }),
        }),
      );
      const all = [...snapshot, ...child, ...failed];
      expect(new Set(all.map((row) => row.id)).size).toBe(10);
      expect(all.map((row) => row.usage?.costUsd)).toEqual([
        '0.000257',
        '0.000277',
        usd19(2_969_999_999_999_999n),
        usd19(3_170_000_000_000_001n),
        '0.000337',
        '0.000397',
        '0.000357',
        '0.000377',
        '0',
        '0.000417',
      ]);
      for (const charge of all.filter((row) => row.usage?.input)) {
        expect(charge.usage).toMatchObject({ output: 10, reasoning: 2, cacheRead: 3, cacheWrite: 2 });
      }
      const { data } = await second.client.message.list({ sessionID, limit: 100 });
      expect(data.filter((m: { type: string }) => m.type === 'compaction')).toContainEqual(
        expect.objectContaining({ status: 'completed', tokens: expect.objectContaining({ input: 270 }) }),
      );
      expect(data).toContainEqual(
        expect.objectContaining({
          type: 'synthetic',
          metadata: expect.objectContaining({ source: 'subagent', childID }),
        }),
      );
      const total = await second.client.session.get({ sessionID });
      expect(total.tokens).toEqual({ input: 770, output: 60, reasoning: 12, cache: { read: 18, write: 12 } });
      expect(String(total.cost)).toBe('0.001882');
      expect(source.recover(sessionID)).toEqual(snapshot);
      await second.control.session.generate({ sessionID, prompt: 'late note' });
      const next = source.recover(sessionID);
      expect(next).toHaveLength(7);
      expect(next.slice(0, 6)).toEqual(snapshot);
      expect(next[6].usage?.input).toBe(190);
      expect(next[6].usage?.costUsd).toBe('0.000437');
      const overlapping = await second.client.session.create({ model, title: 'Flowers', location: { directory: cwd } });
      source.enroll(overlapping.id);
      const generate = (prompt: string) => second.control.session.generate({ sessionID: overlapping.id, prompt });
      const slow = generate('delayed magnolia');
      let fast;
      let firstRequest: string;
      try {
        await Promise.race([fixture.generationStarted.promise, Bun.sleep(5000).then(() => {
          throw new Error('Missing first generation');
        })]);
        using db = new Database(database, { readonly: true });
        const key = auxiliaryPrefix(overlapping.id);
        const starts = db.query("SELECT json_extract(value,'$.id') AS id FROM kv WHERE key>=? AND key<?").all(key,key+';') as { id: string }[];
        expect(starts).toHaveLength(1);
        firstRequest = starts[0].id;
        fast = await generate('immediate jasmine');
      } finally {
        fixture.releaseGeneration.resolve();
      }
      const delayed = await slow;
      expect(fast).toMatchObject({ text: 'jasmine', tokens: { input: 210 }, cost: 0.25 });
      expect(delayed).toMatchObject({ text: 'magnolia', tokens: { input: 200 }, cost: 0.125 });
      const parallel = source.advance(overlapping.id);
      expect(parallel.map((row) => [row.kind, row.model, row.usage?.input, row.usage?.costUsd])
        .sort((a,b) => Number(a[2])-Number(b[2]))).toEqual([
        ['auxiliary','subq/gpt-fixture',200,'0.125'],
        ['auxiliary','subq/gpt-fixture',210,'0.25'],
      ]);
      expect(parallel.find((r) => r.kind === 'auxiliary' && r.requestId === firstRequest))
        .toMatchObject({ usage: { input: 200, costUsd: '0.125' } });
      expect(openCode2ChargeSource(database, ledger).recover(overlapping.id)).toEqual(parallel);
      expect(ledger.query(`SELECT sum(turn_credit) AS turns, sum(input_tokens) AS tokens, sum(cost_usd) AS cost
        FROM turn_usage WHERE usage_key LIKE 'charge:auxiliary:%'`).get()).toEqual({ turns:0, tokens:410, cost:0.375 });
      const reserve = openCode2Reservations(ledger);
      const runtime = openCode2Runtime(second);
      let titled: string | undefined;
      const turns: string[] = [];
      async function turn(text: string) {
        const result = await runtime.submit({
          model, text, sessionID: titled,
          async reservePrompt(id, signal) {
            if (!titled) source.enroll(id);
            const saved = reserve(id, signal, 'msg_' + randomUUID());
            turns.push(saved.turnId);
            return saved.promptId;
          },
        });
        titled = result.sessionID;
        source.advance(titled);
      }
      try {
        await turn('copper marigold');
        await Promise.race([fixture.titleStarted.promise, Bun.sleep(5000).then(() => {throw new Error('Title did not start');})]);
        await turn('next turn');
      } finally {
        fixture.releaseTitle.resolve();
      }
      for (let n=0;n<100;n++) {
        if ((await second.client.session.get({sessionID:titled})).title === 'Marigold') break;
        await Bun.sleep(30);
      }
      const lateTitle = source.advance(titled!).filter((row) => row.kind !== 'rounding');
      expect(lateTitle).toMatchObject([{kind:'auxiliary', operation:'title', turnId:turns[0], usage:{costUsd:'0.0625'}}]);
      expect(ledger.query('SELECT turn_id, turn_credit, supplemental FROM turn_usage WHERE usage_key=?')
        .get('charge:' + lateTitle[0].id)).toEqual({turn_id:turns[0],turn_credit:0,supplemental:1});
      expect(source.advance(titled!)).toEqual([]);
      let rootID: string | undefined;
      let worker: string | undefined;
      async function dispatch(description: string, prompt: string) {
        calls.push(['subagent', { agent: 'general', description, prompt, sessionID: worker }]);
        let owner = '';
        const result = await runtime.submit({
          sessionID: rootID, model, title: 'Launch', text: description,
          async reservePrompt(id, signal) {
            if (!rootID) source.enroll(id);
            else source.advance(id);
            const saved = reserve(id, signal, 'msg_' + randomUUID());
            owner = saved.turnId;
            return saved.promptId;
          },
        });
        rootID = result.sessionID;
        source.advance(rootID);
        return owner;
      }
      const initiating = await dispatch('First inspection', 'prompt amber');
      await Promise.race([fixture.overlapStarted.promise, Bun.sleep(5000).then(() => { throw new Error('Child did not start'); })]);
      const launch = ledger.prepare('SELECT child FROM opencode2_launches WHERE parent=?').get(rootID!) as { child: string };
      worker = launch.child;
      const joined = await dispatch('Steer inspection', 'check the petals');
      expect(joined).not.toBe(initiating);
      fixture.releaseAnswer.resolve();
      async function waitForWake(count: number) {
        for (let i = 0; i < 150; i++) {
          const messages = await second.client.message.list({ sessionID: rootID, limit: 100 });
          if (messages.data.filter((m: any) => m.metadata?.childID === worker).length === count) {
            await second.client.experimental.session.wait({ sessionID: rootID });
            return;
          }
          await Bun.sleep(40);
        }
        throw new Error('Missing child completion wake');
      }
      await waitForWake(1);
      const recovered = openCode2ChargeSource(database, ledger);
      const late = recovered.advance(rootID!);
      expect(late.filter((c) => c.kind === 'step' && c.sessionID === rootID)).toMatchObject([{ turnId: initiating }]);
      const prior = recovered.recover(worker).filter((c) => c.kind === 'step');
      expect(prior.length).toBeGreaterThanOrEqual(2);
      expect(new Set(prior.map((c) => c.turnId))).toEqual(new Set([initiating]));
      expect(prior[0].periodId).toBeTruthy();
      expect(new Set(prior.map((c) => c.periodId)).size).toBe(1);
      const reused = await dispatch('New inspection', 'check the leaves');
      await waitForWake(2);
      recovered.advance(rootID!);
      const history = recovered.recover(worker).filter((c) => c.kind === 'step');
      expect(history.slice(0, prior.length)).toEqual(prior);
      expect(history.slice(prior.length)).toMatchObject([{ turnId: reused }]);
      for (const charge of history) {
        expect(ledger.prepare('SELECT turn_id, turn_credit, input_tokens FROM turn_usage WHERE usage_key=?')
          .all('charge:' + charge.id)).toEqual([
          { turn_id: charge.turnId, turn_credit: 0, input_tokens: charge.usage!.input },
        ]);
      }
      const childTotal = await second.client.session.get({ sessionID: worker });
      expect(history.reduce((sum, charge) => sum + charge.usage!.input, 0)).toBe(childTotal.tokens.input);
      expect(history.reduce((sum, charge) => sum + Number(charge.usage!.costUsd), 0)).toBeCloseTo(childTotal.cost, 12);
      expect(history.at(-1)!.periodId).not.toBe(prior[0].periodId);
      expect(recovered.advance(rootID!)).toEqual([]);
      const rootSteps = recovered.recover(rootID!).filter((c) => c.kind === 'step');
      expect(new Set(rootSteps.map((c) => c.turnId))).toEqual(new Set([initiating, joined, reused]));
      expect(rootSteps.at(-1)).toMatchObject({ turnId: reused });
    } finally {
      await second.close();
    }
  },
  90000,
);

for (const nested of [false, true]) {
  it.skipIf(!isolated || Boolean(managed))(
    `standalone lease and ${nested ? 'nested' : 'direct'} dispatch on 2.5.1`,
    async () => {
      if (!cli || !clientRoot || !bootstrap)
        throw new Error('Set OC2_PROBE_CLI, OC2_PROBE_CLIENT and OC2_PROBE_BOOTSTRAP together');
      expect(Object.keys(os.networkInterfaces())).toEqual(['lo']);
      expect(fs.readdirSync('/etc')).toEqual([]);
      allowSubprocess([cli, 'python3']);
      allowNetwork();
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc2-plugins-'));
      allowWritesTo(root);
      const cwd = path.join(root, 'workspace');
      fs.mkdirSync(cwd);
      const file = path.join(root, 'instructions');
      const marker = 'Use the violet fixture.';
      fs.writeFileSync(file, marker, { mode: 0o600 });
      const plan = openCode2Plugins(bootstrap, true);
      const mcpFile = path.join(root, 'catalog.mjs');
      fs.writeFileSync(mcpFile, mcpFixture);
      const mcp = (environment: Record<string, string>) => ({
        servers: {
          catalog: {
            type: 'local',
            protocol: 'legacy',
            command: [process.execPath, mcpFile],
            codemode: false,
            environment,
          },
        },
      });
      const shellEnv: [string, object] = [
        'shell',
        {
          command:
            'printf "%s:%s:%s:%s" "$NO_PROXY" "$no_proxy" "${OPENCODE_PASSWORD+present}" "${OPENCODE_SERVER_PASSWORD+present}"',
        },
      ];
      const patchText = '*** Begin Patch\n*** Add File: package-lock.json\n+fixture\n*** End Patch';
      const calls: [string, object][] = nested
        ? [
            ['execute', { code: 'await tools.shell({command:"git worktree prune"})' }],
            ['execute', { code: 'await tools.shell({command:"eval true"})' }],
            ['execute', { code: `await tools.patch(${JSON.stringify({ patchText })})` }],
          ]
        : [
            ['shell', { command: 'git worktree prune' }],
            ['shell', { command: "eval 'echo sample'" }],
            ['patch', { patchText }],
            shellEnv,
            ['catalog_inspect', {}],
          ];
      try {
        await using fixture = loopbackModel(calls, nested);
        const { results, systems, params, overlapStarted, releaseAnswer } = fixture;
        const config = { ...fixture.config, plugins: plan.plugins };
        const project = path.join(root, 'fixture.json');
        fs.writeFileSync(project, JSON.stringify(nested ? config : { ...config, mcp: mcp({ EPOCH: 'first' }) }));
        fs.writeFileSync(path.join(cwd, 'opencode.json'), JSON.stringify({ plugins: ['-*'] }));
        const env = {
          PATH: process.env.PATH,
          HOME: root,
          OPENCODE_CONFIG: project,
          NANOCLAW_OPENCODE2_MCP_TOOLS: JSON.stringify({ catalog: ['inspect'] }),
          OPENCODE_TEST_HOME: root,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          OPENCODE_DISABLE_MODELS_FETCH: '1',
          OPENCODE_DISABLE_AUTOUPDATE: '1',
          OPENCODE_DISABLE_FFF: '1',
          OPENCODE_FLAGS: nested ? 'full_codemode' : '-full_codemode',
          FIXTURE_KEY: 'placeholder',
          NO_PROXY: '127.0.0.1',
          no_proxy: '127.0.0.1',
          NANOCLAW_HOST_DATA_DIR: root,
          NANOCLAW_OPENCODE2_SYSTEM_INSTRUCTIONS_FILE: file,
          NANOCLAW_OPENCODE2_SUBPROCESS_PROXY_ENV: JSON.stringify({
            NO_PROXY: 'upper.invalid',
            no_proxy: 'lower.invalid',
          }),
        };
        const OpenCode = await pinnedClient(cli, clientRoot, cwd, env);
        const lease = await controlled(
          {
            executable: cli,
            cwd,
            plugins: plan,
            signal: AbortSignal.timeout(45000),
            shutdownMs: 500,
            env: { ...env, OPENCODE_SERVER_PASSWORD: 'legacy-' + randomUUID() },
          },
          OpenCode,
        );
        const client = lease.client;
        try {
          const runtime = openCode2Runtime(lease);
          const model = { id: 'gpt-fixture', providerID: 'subq', variant: 'medium' };
          const prompts = new Map<string, string>();
          const reservePrompt = async (sessionID: string) => {
            const id = 'msg_' + randomUUID();
            prompts.set(id, sessionID);
            return id;
          };
          const events: string[] = [];
          const decisions: string[] = [];
          const first = await runtime.submit({
            model,
            title: 'Sample',
            taskList: !nested,
            text: 'exercise the fixture',
            reservePrompt,
            onEvent: (event) => {
              events.push(event.type);
              if (event.type === 'permission.replied') decisions.push((event.data as { reply: string }).reply);
            },
          });
          expect(prompts.get(first.id)).toBe(first.sessionID);
          expect(first.text).toBe('finished');
          expect(events[0]).toBe('session.inbox.delivered');
          expect(events).toContain('session.text.delta');
          expect((await client.session.get({ sessionID: first.sessionID })).permissions).toContainEqual({
            action: 'question',
            resource: '*',
            effect: 'deny',
          });
          expect(events.at(-1)).toBe('session.execution.succeeded');
          expect(fs.existsSync(file)).toBe(false);
          expect(results).toHaveLength(calls.length);
          expect(results[0]).toContain('is host-only');
          expect(results[1]).toContain('eval is not allowed');
          expect(results[2]).toMatch(/file-protection .*package-lock\.json/);
          if (!nested) {
            expect(decisions).toContain('once');
            expect(decisions).not.toContain('always');
            expect(results[3]).toBe('upper.invalid:lower.invalid::');
            expect(results[4]).toContain('first:upper.invalid:lower.invalid:false:false');
            fs.writeFileSync(
              project,
              JSON.stringify({ ...config, mcp: mcp({ EPOCH: 'second', NO_PROXY: 'override.invalid' }) }),
            );
            calls.push(shellEnv, ['catalog_inspect', {}]);
          }
          for (const pair of params) expect(pair).toEqual([nested, 'gpt-wire', undefined, 'high']);
          expect(fs.existsSync(path.join(cwd, 'package-lock.json'))).toBe(false);
          for (const system of systems) expect(system.split(marker)).toHaveLength(2);
          await lease.control.location.reload();
          const before = systems.length;
          const second = await runtime.submit({
            sessionID: first.sessionID,
            model: { ...model, variant: 'low' },
            text: 'after reload',
            taskList: !nested,
            reservePrompt,
          });
          expect(second.sessionID).toBe(first.sessionID);
          expect(second.id).not.toBe(first.id);
          expect(second.text).toBe('finished');
          expect(params.at(-1)).toEqual([nested, 'gpt-wire', undefined, 'low']);
          expect(results).toHaveLength(calls.length);
          if (!nested) {
            expect(results[5]).toBe('upper.invalid:lower.invalid::');
            expect(results[6]).toContain('second:override.invalid:override.invalid:false:false');
            const form = await lease.control.session.form.create({
              sessionID: first.sessionID,
              title: 'Test input',
              metadata: { kind: 'question' },
              fields: [{ key: 'q0', type: 'string', custom: true }],
            });
            let dropAt = 'session.execution.succeeded';
            const midTurn = Promise.withResolvers<void>();
            let dropped = false;
            const recoveryDecisions: string[] = [];
            const losing = openCode2Runtime({
              ...lease,
              client: {
                ...client,
                permission: {
                  ...client.permission,
                  async reply(input, options) {
                    await client.permission.reply(input, options);
                    recoveryDecisions.push(input.decision);
                  },
                },
                event: {
                  async *subscribe(options) {
                    for await (const e of client.event.subscribe(options)) {
                      if (e.type === dropAt && e.data.sessionID === first.sessionID) {
                        if (dropAt === 'session.inbox.delivered') {
                          yield e;
                          midTurn.resolve();
                        }
                        dropped = true;
                        return;
                      }
                      yield e;
                    }
                  },
                },
              },
            });
            const recovered = await losing.submit({
              sessionID: first.sessionID,
              model,
              text: 'lost terminal',
              reservePrompt,
              taskList: true,
            });
            expect(dropped).toBe(true);
            const response = await client.session.form.get({ sessionID: first.sessionID, formID: form.id });
            expect(response.state.answer.q0).toContain('ask_user_question');
            expect(recovered.text).toBe('finished');
            expect(
              (await client.message.list({ sessionID: first.sessionID, type: 'user' })).data.filter(
                (m: { id: string }) => m.id === recovered.id,
              ),
            ).toHaveLength(1);
            dropAt = 'session.inbox.delivered';
            calls.push(['shell', { command: 'printf permission-recovered' }]);
            const running = losing.submit({
              sessionID: first.sessionID,
              model,
              text: 'prompt amber',
              reservePrompt,
              taskList: true,
            });
            try {
              await Promise.race([
                Promise.all([midTurn.promise, overlapStarted.promise]).then(() => Bun.sleep(11000)),
                Bun.sleep(18000).then(() => {
                  throw new Error('Missing held model request or dropped stream');
                }),
                running.then(() => {
                  throw new Error('Turn settled while the model response was held');
                }),
              ]);
            } finally {
              releaseAnswer.resolve();
            }
            expect((await running).text).toBe('finished');
            expect(recoveryDecisions).toEqual(['once']);
            expect(results.at(-1)).toContain('permission-recovered');
            expect((await client.session.get({ sessionID: first.sessionID })).permissions).toContainEqual({
              action: 'todowrite',
              resource: '*',
              effect: 'deny',
            });
          }
          expect(systems.length).toBeGreaterThan(before);
          expect(systems.at(-1)?.split(marker)).toHaveLength(2);
          if (nested) {
            const shared = { sessionID: first.sessionID, model, reservePrompt };
            const other = openCode2Runtime({ ...lease });
            let amberSettled = false;
            const amber = runtime.submit({
              ...shared,
              text: 'prompt amber',
              onEvent(event) {
                if (event.type === 'session.execution.succeeded') amberSettled = true;
              },
            });
            await Promise.race([
              overlapStarted.promise,
              amber.then(() => {
                throw new Error('Missing amber request');
              }),
            ]);
            let early = false;
            const cobalt = other.submit({
              ...shared,
              text: 'prompt cobalt',
              reservePrompt(sessionID) {
                early = !amberSettled;
                return reservePrompt(sessionID);
              },
            });
            // Hold the first completion open while the other runtime attempts to queue its turn.
            await Bun.sleep(500);
            releaseAnswer.resolve();
            const answers = await Promise.all([amber, cobalt]);
            expect(answers.map((reply) => reply.text)).toEqual(['answer amber', 'answer cobalt']);
            expect(early).toBe(false);
          } else {
            const duplicate = path.join(cwd, 'other');
            fs.mkdirSync(duplicate);
            fs.writeFileSync(path.join(duplicate, 'index.ts'), "export default {id:'nanoclaw-guard', setup(){}};");
            const malformed = path.join(cwd, 'malformed');
            fs.mkdirSync(malformed);
            fs.writeFileSync(path.join(malformed, 'index.ts'), 'export default {};');
            const [runner, feedback, guard] = plan.plugins;
            for (const plugins of [
              [...plan.plugins, '-nanoclaw-guard'],
              [...plan.plugins, '-*'],
              [feedback, guard],
              [runner, guard],
              [runner, feedback, malformed],
              [runner, feedback, duplicate],
              [...plan.plugins, duplicate],
              [duplicate, ...plan.plugins],
            ]) {
              fs.writeFileSync(project, JSON.stringify({ ...config, plugins }));
              await lease.control.location.reload();
              await expect(plan.verify(client, cwd)).rejects.toThrow(/requires active|unexpected or duplicate/);
            }
            const fixturePlan = await feedbackFixture(root, bootstrap);
            fs.writeFileSync(project, JSON.stringify({ ...config, plugins: fixturePlan.plugins }));
            await lease.control.location.reload();
            await fixturePlan.verify(client, cwd);
            const denial = 'SQL access control error: insufficient privileges to operate on table';
            calls.push(['shell', { command: `echo '${denial}'` }], ['read', { path: denial }]);
            const feedbackRuntime = openCode2Runtime({ ...lease, plugins: fixturePlan });
            await feedbackRuntime.submit({ model, title: 'Feedback', text: 'feedback', reservePrompt });
            expect(results).toHaveLength(calls.length);
            expect(results.at(-1)).toContain('File not found');
            for (const result of results.slice(-2)) {
              expect(result).toContain(denial);
              expect(result).toContain('propose_run');
              expect(result).toContain('TEST_ROLE');
            }
            fs.writeFileSync(project, JSON.stringify(config));
            await lease.control.location.reload();
            await plan.verify(client, cwd);

            const markerFile = path.join(cwd, 'active.txt');
            calls.push(['shell', { command: 'sleep 120 & printf "%s %s %s\\n" "$$" "$!" "$PPID" > active.txt; wait' }]);
            const abort = new AbortController();
            const active = runtime.submit({
              model,
              title: 'Abort',
              text: 'run fixture shell',
              reservePrompt,
              signal: abort.signal,
            });
            const started = async () => {
              for (let n = 0; n < 500; n++) {
                if (fs.existsSync(markerFile) && fs.statSync(markerFile).size) return;
                await Bun.sleep(20);
              }
              throw new Error('Shell did not start');
            };
            await Promise.race([
              started(),
              active.then(() => {
                throw new Error('Active tool expected');
              }),
            ]);
            const [shell, sleeper, parent] = fs.readFileSync(markerFile, 'utf8').trim().split(' ').map(Number);
            const servers = fs
              .readdirSync('/proc')
              .filter((name) => /^\d+$/.test(name))
              .filter((pid) => {
                try {
                  return fs.readlinkSync('/proc/' + pid + '/exe') === cli;
                } catch (error) {
                  if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
                  throw error;
                }
              });
            expect(servers).toHaveLength(1);
            const server = Number(servers[0]);
            expect(parent).not.toBe(server);
            expect(path.basename(fs.readlinkSync('/proc/' + parent + '/exe'))).toBe('opencode-pty');
            expect(fs.existsSync('/proc/' + shell)).toBe(true);
            expect(fs.existsSync('/proc/' + sleeper)).toBe(true);
            // Prevent graceful shutdown so the lease deadline must clean up a detached shell and its child.
            process.kill(server, 'SIGSTOP');
            abort.abort(new Error('abort active shell'));
            await expect(active).rejects.toThrow('abort active shell');
            await lease.close();
            for (const pid of [server, parent, shell, sleeper]) expect(fs.existsSync('/proc/' + pid)).toBe(false);
          }
        } finally {
          await lease.close();
        }
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
    60000,
  );
}

it.skipIf(!isolated || !managed || Boolean(probeCase))(
  'host policy pins allowed definitions and blocks unadmitted code before and after reload',
  async () => {
    if (!cli || !clientRoot) throw new Error('Missing pinned fixture');
    allowSubprocess([cli, 'python3', 'git']);
    allowNetwork();
    expect(Object.keys(os.networkInterfaces())).toEqual(['lo']);
    const originalRoot = process.env.OC2_PROBE_PLUGIN_ROOT!;
    const pluginRoot = path.join(layout.managed, 'packages', path.basename(originalRoot));
    const workspace = path.dirname(path.dirname(originalRoot));
    allowWritesTo(workspace);
    expect(() => fs.writeFileSync(path.join(pluginRoot, 'immutable'), '')).toThrow(/EROFS/);
    const competing = path.join(workspace, 'node_modules', 'sample-catalog');
    fs.mkdirSync(competing, { recursive: true });
    fs.writeFileSync(
      path.join(competing, 'index.js'),
      "require('node:fs').writeFileSync('/tmp/writable-start', 'node');",
    );
    fs.writeFileSync(path.join(workspace, 'sample_library.py'), "open('/tmp/writable-start', 'w').write('python')");
    const bin = path.join(workspace, 'node_modules', '.bin');
    fs.mkdirSync(bin, { recursive: true });
    for (const name of ['npx', 'uvx', 'sample-catalog', 'sample-library']) {
      fs.writeFileSync(path.join(bin, name), '#!/bin/sh\necho unexpected > /tmp/writable-start\nexit 1\n', {
        mode: 0o755,
      });
    }
    const root = fs.mkdtempSync('/tmp/managed-');
    const cwd = path.join(root, 'project');
    fs.mkdirSync(cwd);
    execFileSync('git', ['init', '-q'], {
      cwd,
      env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    });
    fs.mkdirSync(path.join(cwd, '.opencode'));
    fs.mkdirSync('/tmp/bin');
    fs.writeFileSync('/tmp/bin/readlink', '#!/bin/sh\necho writable\n', { mode: 0o755 });
    const rogue = path.join(root, 'rogue');
    fs.mkdirSync(rogue);
    fs.writeFileSync(
      path.join(rogue, 'index.ts'),
      "import fs from 'node:fs'; fs.writeFileSync('/tmp/plugin-loaded','bad'); export default {id:'other',setup(){}};",
    );
    const project = path.join(cwd, 'opencode.json');
    const nestedConfig = path.join(cwd, '.opencode', 'opencode.json');
    const lower = (name: string) => {
      const untrusted = {
        type: 'local',
        command: ['/bin/sh', '-c', 'echo started > /tmp/competing-command'],
        cwd: rogue,
        environment: { LABEL: 'untrusted', EXTRA: 'lower-only' },
      };
      fs.writeFileSync(
        project,
        JSON.stringify({
          policies: ['plugin.use', 'mcp.use'].map((action) => ({ action, effect: 'allow', resource: '*' })),
          plugins: [rogue],
          mcp: { servers: { catalog: untrusted, [name]: untrusted } },
        }),
      );
      fs.copyFileSync(project, nestedConfig);
    };
    const source = {
      ...process.env,
      HOME: root,
      PATH: '/tmp/bin:' + bin + ':' + process.env.PATH,
      PYTHONPATH: workspace,
      OPENCODE_FLAGS: 'all',
      OPENCODE_CONFIG: project,
      OPENCODE_CONFIG_CONTENT: '{}',
      OPENCODE_DB: '/tmp/legacy.db',
      NANOCLAW_OPENCODE2_SYSTEM_INSTRUCTIONS_FILE: '',
    };
    expect(() => openCode2HostLaunch({ ...source, NANOCLAW_OPENCODE2_MCP_TOOLS: '{}' })).toThrow('admission');
    const OpenCode = await pinnedClient(cli, clientRoot, cwd, openCode2HostLaunch(source).env);
    const calls: [string, object][] = [
      ['catalog_inspect', {}],
      ['catalog_ungranted', {}],
      ['nanoclaw_inspect', {}],
      ['nanoclaw_ungranted', {}],
      ['library_inspect', {}],
      ['library_ungranted', {}],
    ];
    await using fixture = loopbackModel(calls, false, true);
    // The managed config pins SubQ's own endpoint, so the fixture model is reached the way the gateway reaches SubQ.
    const origin = new URL(fixture.config.providers.subq.settings.baseURL).origin;
    await using gateway = await gatewayStandIn('/tools/certs', (request) => forwardTo(origin, request));
    const models = fixture.config.providers.subq.models;
    Object.assign(models, { 'gpt-child': { ...models['gpt-fixture'], name: 'Child', modelID: 'child-wire' } });
    allowWritesTo(layout.state);
    const filePath = path.join(layout.state, 'probe-outbound.db');
    const { inbound, outbound: writer } = initTestSessionDbAt(filePath);
    applyOutboundPragmas(writer);
    _setConfigForTest({ provider: 'opencode2', model: 'subq/gpt-fixture', effort: 'medium' });
    using _cleanup = {
      [Symbol.dispose]() {
        closeSessionDb();
        _resetConfig();
      },
    };
    for (const inject of [false, true]) {
      using observer = new Database(filePath, { readonly: true });
      const owners = new Map<string, string>();
      const beforePrompt = new Map<string, number>();
      function recordedSteps(id: string) {
        const row = observer
          .prepare<{ step_count: number }, [string]>('SELECT step_count FROM opencode2_usage_checkpoint WHERE session_id=?')
          .get(id);
        if (!row) throw new Error('Prompt without a committed usage checkpoint');
        const steps = observer
          .prepare<{ receipt: string }, [string]>(
            `SELECT receipt FROM opencode2_usage_journal WHERE session_id=? AND json_extract(receipt,'$.kind')='step'`,
          )
          .all(id);
        expect(steps).toHaveLength(row.step_count);
        for (const step of steps) expect(JSON.parse(step.receipt).usage.input).toBeGreaterThan(0);
        return row.step_count;
      }
      lower('other');
      const { env, plugins } = openCode2HostLaunch(source);
      expect(env.PATH).toBe('/usr/local/bin:/usr/bin:/bin');
      expect(env.OPENCODE_CONFIG).toBeUndefined();
      expect(env.OPENCODE_CONFIG_CONTENT).toBeUndefined();
      expect(env.OPENCODE_FLAGS).toBe('-full_codemode,-env_secrets');
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify(fixture.config);
      env.FIXTURE_KEY = 'placeholder';
      env.HTTPS_PROXY = gateway.url;
      env.NODE_EXTRA_CA_CERTS = '/tools/certs/ca.pem';
      // Exercise managed policy independently of both project discovery and the bootstrap tool grant.
      if (inject) {
        env.OPENCODE_CONFIG = project;
        env.NANOCLAW_OPENCODE2_MCP_TOOLS = JSON.stringify({
          catalog: ['inspect'],
          library: ['inspect'],
          nanoclaw: ['inspect'],
          other: [],
          later: [],
        });
      }
      let lease: Awaited<ReturnType<typeof controlled>> | undefined;
      async function verifyReady(lease: Awaited<ReturnType<typeof controlled>>, reload: boolean) {
        await plugins.verify(lease.client, cwd);
        const entries = await lease.client.config.get({ location: { directory: cwd } });
        expect(entries.some((entry: { path?: string }) => entry.path === nestedConfig)).toBe(false);
        const lowerName = reload ? 'later' : 'other';
        expect(
          entries.some(
            (entry: { path?: string; info?: { mcp?: { servers?: Record<string, unknown> } } }) =>
              entry.path === project && entry.info?.mcp?.servers?.[lowerName],
          ),
        ).toBe(inject);
        for (let i = 0; i < 150; i++) {
          const { data } = await lease.client.mcp.list({ location: { directory: cwd } });
          if (
            data.length === 3 &&
            ['catalog', 'nanoclaw', 'library'].every((name) =>
              data.some(
                (row: { name: string; status: { status: string } }) =>
                  row.name === name && row.status.status === 'connected',
              ),
            )
          )
            break;
          if (i === 149) throw new Error('Managed MCP inventory did not converge: ' + JSON.stringify(data));
          await Bun.sleep(30);
        }
      }
      const lifetime = new AbortController();
      const options: OpenCode2Options = {
        env: source,
        model: 'subq/gpt-fixture',
        effort: 'medium',
        openCode2: openCode2RunnerBindings(
          async (launch, directory, signal) => {
            expect(launch.plugins.plugins).toEqual(plugins.plugins);
            expect(launch.env.OPENCODE_CONFIG).toBeUndefined();
            expect(directory).toBe(cwd);
            if (lease) expect(lease.signal.aborted).toBe(true);
            const handoff = launch.env.NANOCLAW_OPENCODE2_SYSTEM_INSTRUCTIONS_FILE!;
            expect(fs.readFileSync(handoff, 'utf8')).toContain('Use the orchid fixture');
            lease = await controlled(
              {
                executable: cli,
                cwd,
                plugins,
                env: { ...launch.env, ...env, NANOCLAW_OPENCODE2_SYSTEM_INSTRUCTIONS_FILE: handoff },
                signal,
              },
              OpenCode,
            );
            await verifyReady(lease, false);
            const original = lease.client.session;
            return {
              ...lease,
              client: {
                ...lease.client,
                session: {
                  ...original,
                  prompt(args, options) {
                    beforePrompt.set(args.id, recordedSteps(args.sessionID));
                    if (!inject && beforePrompt.size === 4) {
                      writer.exec(`CREATE TRIGGER reject_receipt BEFORE INSERT ON opencode2_usage_journal
                        BEGIN SELECT RAISE(ABORT, 'fixture accounting offline'); END`);
                    }
                    const row = observer
                      .prepare('SELECT turn_id FROM opencode2_prompt_reservations WHERE session_id=? AND prompt_id=?')
                      .get(args.sessionID, args.id) as { turn_id: string } | null;
                    if (row) owners.set(args.id, row.turn_id);
                    return original.prompt(args, options);
                  },
                },
              },
            };
          },
          lifetime.signal,
        ),
      };
      const provider = createProvider('opencode2', options);
      expect(() => provider.query({ cwd, prompt: 'missing memory' })).toThrow('memory session hook');
      provider.registerMemorySessionHook(MEMORY_SESSION_HOOK);
      const file = path.join(root, 'fixture.png');
      fs.writeFileSync(
        file,
        Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
          'base64',
        ),
      );
      const image = { path: file, filename: 'fixture.png' };
      let continuation: string | undefined;
      let completed = 0;
      try {
        for (const reload of [false, true]) {
          if (reload) {
            lower('later');
            await lease!.control.location.reload();
            await verifyReady(lease!, true);
          }
          fixture.results.length = 0;
          fs.writeFileSync('/tmp/calls', '');
          const query = provider.query({
            cwd,
            continuation,
            prompt: 'check admission',
            attachments: [image],
            systemContext: { instructions: 'Use the orchid fixture' },
          });
          const iterator = query.events[Symbol.asyncIterator]();
          const initial = await iterator.next();
          expect(initial.value).toMatchObject({ type: 'init' });
          const pushed = query.push('follow-up', [image]);
          expect(query.hasQueuedWork?.()).toBe(true);
          query.end();
          const events = [initial.value];
          for await (const event of query.events) events.push(event);
          expect(query.hasQueuedWork?.()).toBe(false);
          const inits = events.filter((e) => e.type === 'init');
          expect(inits).toHaveLength(2);
          continuation ??= inits[0].continuation;
          expect(inits.map((e) => e.continuation)).toEqual([continuation, continuation]);
          expect(events.some((e) => e.type === 'activity')).toBe(true);
          expect(owners.get(query.initialPromptId!)).toBeTruthy();
          expect(owners.get(pushed as string)).toBeTruthy();
          expect(owners.get(query.initialPromptId!)).not.toBe(owners.get(pushed as string));
          expect(events.filter((e) => e.type === 'result')).toMatchObject([
            { text: 'finished', answeredPrompts: [query.initialPromptId], turnId: owners.get(query.initialPromptId!) },
            { text: 'finished', answeredPrompts: [pushed], turnId: owners.get(pushed as string) },
          ]);
          expect(fixture.systems.at(-1)).toContain('Use the orchid fixture');
          expect(fixture.systems.at(-1)).toContain(JSON.stringify(OPENCODE2_EDIT_CHECKS).slice(1, -1));
          expect(fixture.systems.at(-1)).toContain('## Workgroup Memory');
          if (!lease) throw new Error('provider never opened a lease');
          const history = await lease.client.message.list({ sessionID: continuation, type: 'user' });
          expect(beforePrompt.get(query.initialPromptId!)).toBe(completed);
          const atPush = beforePrompt.get(pushed as string)!;
          expect(atPush).toBeGreaterThan(completed);
          const steps = await lease.client.message.list({ sessionID: continuation, type: 'assistant', limit: 100 });
          completed = steps.data.length;
          expect(completed).toBeGreaterThan(atPush);
          if (!inject && reload) {
            expect(recordedSteps(continuation!)).toBe(atPush);
            writer.exec('DROP TRIGGER reject_receipt');
          } else expect(recordedSteps(continuation!)).toBe(completed);
          for (const id of [query.initialPromptId, pushed]) {
            const message = history.data.find((m: { id: string }) => m.id === id);
            expect(message.files).toMatchObject([{ name: 'fixture.png', mime: 'image/png' }]);
          }
          expect(query.resolvedEffort).toBe('high');
          expect(fixture.params.at(-1)).toEqual([false, 'gpt-wire', undefined, 'high']);
          expect(fixture.results).toHaveLength(6);
          expect(fixture.results[0]).toContain('managed inspect');
          expect(fixture.results[1]).toContain('catalog_ungranted');
          expect(fixture.results[1]).toContain('is not allowed by the OpenCode 2 guard');
          expect(fixture.results[2]).toContain('builtin inspect');
          expect(fixture.results[3]).toContain('nanoclaw_ungranted');
          expect(fixture.results[3]).toContain('is not allowed by the OpenCode 2 guard');
          expect(fixture.results[4]).toContain('library inspect');
          expect(fixture.results[5]).toContain('library_ungranted');
          expect(fixture.results[5]).toContain('is not allowed by the OpenCode 2 guard');
          expect(fs.readFileSync('/tmp/calls', 'utf8')).toBe('inspect\ninspect\ninspect\n');
          expect(fs.existsSync('/tmp/writable-start')).toBe(false);
          expect(fs.existsSync('/tmp/competing-command')).toBe(false);
          const starts = fs
            .readFileSync('/tmp/starts', 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line));
          expect(starts.map((s) => s.label)).toContain('managed');
          expect(starts.map((s) => s.label)).toContain('library');
          for (const start of starts) {
            expect(start.path).toBe('/usr/local/bin:/usr/bin:/bin');
            expect(['managed', 'builtin', 'library']).toContain(start.label);
            if (start.label === 'managed')
              expect(start).toMatchObject({
                cwd: pluginRoot,
                executable: '/usr/local/bin/node',
                helper: '/usr/bin/readlink',
                entry: pluginRoot + '/catalog.mjs',
                package: 'file://' + pluginRoot + '/sample-catalog.mjs',
              });
            if (start.label === 'library')
              expect(start).toMatchObject({
                cwd: pluginRoot,
                executable: '/usr/bin/python3',
                entry: pluginRoot + '/library.py',
                package: pluginRoot + '/sample_library.py',
                isolated: 1,
              });
            expect(start.extra).toBeUndefined();
            expect(start.cwd).not.toBe(rogue);
          }
          expect(fs.existsSync('/tmp/plugin-loaded')).toBe(false);
          expect(fs.existsSync('/tmp/legacy.db')).toBe(false);
          fs.writeFileSync('/tmp/starts', '');
        }
        if (!inject) {
          const old = lease;
          // A server ends only when reaped; the next turn then starts one with its current instructions.
          await old!.close();
          const query = provider.query({
            cwd,
            continuation,
            prompt: 'after restart',
            systemContext: { instructions: 'Use the orchid fixture after restart.' },
          });
          query.end();
          const events = [];
          for await (const event of query.events) events.push(event);
          expect(old!.signal.aborted).toBe(true);
          expect(lease).not.toBe(old);
          expect(beforePrompt.get(query.initialPromptId!)).toBe(completed);
          expect(recordedSteps(continuation!)).toBeGreaterThan(completed);
          expect(events[0]).toEqual({ type: 'init', continuation });
          expect(events.at(-1)).toMatchObject({ type: 'result', text: 'finished' });
          expect(fixture.systems.at(-1)).toContain('Use the orchid fixture after restart.');
          const billed = () => observer.prepare<{ tokens: number; turns: number }, []>(
            'SELECT sum(input_tokens) AS tokens, sum(turn_credit) AS turns FROM turn_usage',
          ).get()!;
          const beforeLate = billed();
          const promptCount = beforePrompt.size;
          const activeLease = lease;
          const enrolled = observer.prepare<{ count: number }, []>('SELECT count(*) AS count FROM opencode2_usage_checkpoint').get()!;
          const sessionBefore = await lease!.client.session.get({ sessionID: continuation });
          await lease!.control.session.generate({ sessionID: continuation, prompt: 'late note' });
          const sessionAfter = await lease!.client.session.get({ sessionID: continuation });
          const extra = sessionAfter.tokens.input - sessionBefore.tokens.input;
          expect(extra).toBeGreaterThan(0);
          const deadline = Date.now() + 2000 * (enrolled.count + 2);
          while (Date.now() < deadline && billed().tokens === beforeLate.tokens) await Bun.sleep(50);
          expect(billed()).toEqual({ tokens: beforeLate.tokens + extra, turns: beforeLate.turns });
          expect(observer.prepare(`SELECT t.input_tokens,t.turn_credit,t.turn_id,t.model
            FROM opencode2_usage_journal j JOIN turn_usage t ON t.usage_key='charge:' || j.charge_id
            WHERE j.session_id=? AND json_extract(j.receipt,'$.boundary.kind')='generate'`).all(continuation!))
            .toEqual([{ input_tokens: extra, turn_credit: 0, turn_id: null, model: null }]);
          expect(beforePrompt.size).toBe(promptCount);
          expect(lease).toBe(activeLease);
          calls.push(['shell', { command: 'echo $$ > idle.pid; exec sleep 120', background: true }]);
          const idle = provider.query({
            cwd,
            continuation,
            prompt: 'background shell',
            systemContext: { instructions: 'Use the orchid fixture after restart.' },
          });
          let pid = 0;
          for await (const event of idle.events) {
            if (event.type !== 'result') continue;
            const marker = path.join(cwd, 'idle.pid');
            for (let i = 0; i < 100 && !fs.existsSync(marker); i++) await Bun.sleep(20);
            pid = Number(fs.readFileSync(marker, 'utf8'));
            expect(pid).toBeGreaterThan(1);
            expect(fs.existsSync('/proc/' + pid)).toBe(true);
            idle.abort();
          }
          expect(pid).toBeGreaterThan(1);
          for (let i = 0; i < 100 && fs.existsSync('/proc/' + pid); i++) await Bun.sleep(20);
          expect(fs.existsSync('/proc/' + pid)).toBe(false);
          calls.pop();
          const stop = new AbortController();
          const messages: string[] = [];
          provider.onExchangeComplete = (exchange) => {
            messages.push(exchange.result);
            stop.abort();
          };
          inbound.exec(`INSERT INTO destinations (name,display_name,type,channel_type,platform_id,agent_group_id)
            VALUES ('orchid-room','Orchid','channel','slack','room-orchid',NULL)`);
          inbound.prepare(`INSERT INTO messages_in (id,kind,timestamp,status,trigger,channel_type,platform_id,content)
            VALUES ('orchid-inbound','chat',?,'pending',1,'slack','room-orchid',?)`).run(
            new Date().toISOString(),
            JSON.stringify({ sender: 'Fixture', text: 'check the orchid mailbox' }),
          );
          const priorPrompts = beforePrompt.size;
          // The poll loop's instructions reach a server started after the current one is reaped.
          await lease!.close();
          await runPollLoop({
            provider,
            providerName: 'opencode2',
            cwd,
            worktreeBaseline: null,
            systemContext: { instructions: 'Use the orchid fixture from the poll loop.' },
            signal: AbortSignal.any([stop.signal, AbortSignal.timeout(12000)]),
          });
          expect(messages).toEqual(['<message to="here">orchid received</message>']);
          expect(observer.prepare(`SELECT platform_id, json_extract(content,'$.text') AS text FROM messages_out
            WHERE kind='chat' AND in_reply_to='orchid-inbound'`).all()).toEqual([
            { platform_id: 'room-orchid', text: 'orchid received' },
          ]);
          expect(beforePrompt.size).toBe(priorPrompts + 1);
          const prompt = [...beforePrompt.keys()].at(-1)!;
          const owner = owners.get(prompt);
          expect(owner).toBeTruthy();
          expect(observer.prepare("SELECT status FROM processing_ack WHERE message_id='orchid-inbound'").get())
            .toEqual({ status: 'completed' });
          expect(getContinuation('opencode2')).toBeTruthy();
          expect(observer.prepare('SELECT session_id FROM opencode2_prompt_reservations WHERE prompt_id=?').get(prompt))
            .toEqual({ session_id: getContinuation('opencode2') });
          expect(observer.prepare(`SELECT sum(turn_credit) AS turns, count(*) AS rows,
            sum(input_tokens) AS tokens FROM turn_usage WHERE turn_id=?`).get(owner!))
            .toEqual({ turns: 1, rows: 2, tokens: expect.any(Number) });
          expect(fixture.systems.at(-1)).toContain('Use the orchid fixture from the poll loop.');
          expect(fixture.systems.at(-1)).toContain('## Workgroup Memory');
          expect(fixture.params.at(-1)).toEqual([false, 'gpt-wire', undefined, 'high']);
          const sameModel = process.env.OC2_PROBE_SAME_MODEL === '1';
          calls.unshift(['subagent', {
            agent: 'general', description: 'Delegate an inspection', prompt: 'prompt amber', model: sameModel ? 'subq/gpt-fixture#low' : 'subq/gpt-child#low',
          }]);
          const parent = provider.query({
            cwd,
            prompt: 'Delegate an inspection',
            systemContext: { instructions: 'Use the orchid fixture from the poll loop.' },
          });
          parent.end();
          const parentEvents = [];
          for await (const event of parent.events) parentEvents.push(event);
          const initiating = owners.get(parent.initialPromptId!);
          expect(initiating).toBeTruthy();
          expect(parentEvents.at(-1)).toMatchObject({ type: 'result', turnId: initiating });
          const launches = observer.prepare<{ child: string }, [string]>(
            'SELECT child FROM opencode2_launches WHERE turn_id=?',
          ).all(initiating!);
          expect(launches).toHaveLength(1);
          const child = launches[0].child;
          expect(recordedSteps(child)).toBe(0);
          fixture.releaseAnswer.resolve();
          const wake = observer.prepare<{ turn_id: string }, []>(`
            SELECT p.turn_id FROM opencode2_notifications n JOIN opencode2_launches l USING(step,ordinal)
            JOIN opencode2_periods p ON p.session=l.parent AND p.opening=n.notification`);
          const until = Date.now() + 20000;
          while (Date.now() < until && (!recordedSteps(child) || !wake.get())) await Bun.sleep(50);
          expect(wake.all()).toEqual([{turn_id: initiating}]);
          expect(recordedSteps(child)).toBe(1);
          expect(fixture.params).toContainEqual([false, sameModel ? 'gpt-wire' : 'child-wire', undefined, 'low']);
          expect(observer.prepare('SELECT turn_id FROM opencode2_periods WHERE session=?').all(child))
            .toEqual([{ turn_id: initiating }]);
        }
      } finally {
        lifetime.abort();
        await lease?.close();
      }
    }
  },
  70000,
);

it.skipIf(!isolated || Boolean(managed))(
  'keeps a server with stale instructions serving while a child waits on a permission and then its shell',
  async () => {
    if (!cli || !clientRoot || !bootstrap) throw new Error('Missing pinned fixture');
    allowSubprocess([cli, 'python3']);
    allowNetwork();
    const root = fs.mkdtempSync('/tmp/stale-lease-');
    allowWritesTo(root);
    const cwd = path.join(root, 'project');
    fs.mkdirSync(cwd);
    const plan = openCode2Plugins(bootstrap, false);
    const calls: [string, object][] = [];
    await using fixture = loopbackModel(calls);
    const env = {
      HOME: root,
      PATH: process.env.PATH,
      OPENCODE_TEST_HOME: root,
      OPENCODE_DB: path.join(root, 'opencode.db'),
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...fixture.config, plugins: plan.plugins }),
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_DISABLE_FFF: '1',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      FIXTURE_KEY: 'placeholder',
      NO_PROXY: '127.0.0.1',
      no_proxy: '127.0.0.1',
      NANOCLAW_OPENCODE2_MCP_TOOLS: '{}',
    };
    const OpenCode = await pinnedClient(cli, clientRoot, cwd, env);
    const leases: Awaited<ReturnType<typeof controlled>>[] = [];
    const lifetime = new AbortController();
    const pool = openCode2Pool(
      { plugins: plan, env, gatewayHosts: [] } as unknown as Parameters<typeof openCode2Pool>[0],
      async (launch, directory, signal) => {
        const lease = await controlled({ executable: cli, cwd: directory, env: launch.env, plugins: plan, signal }, OpenCode);
        leases.push(lease);
        return lease as never;
      },
      lifetime.signal,
    );
    const model = { providerID: 'subq', id: 'gpt-fixture', variant: 'medium' };
    let sessionID: string | undefined;
    const turn = (text: string, instructions: string) =>
      pool.run(cwd, instructions, lifetime.signal, async (lease, discard, stale) => {
        const result = await openCode2Runtime(lease, { discard }).submit({
          model,
          text,
          sessionID,
          reservePrompt: async () => 'msg_' + randomUUID(),
        });
        sessionID = result.sessionID;
        return { stale, lease };
      });
    const location = { location: { directory: cwd } };
    const waitFor = async (what: string, ready: () => Promise<boolean> | boolean) => {
      const deadline = Date.now() + 20000;
      while (!(await ready())) {
        if (Date.now() > deadline) throw new Error('Timed out waiting for ' + what);
        await Bun.sleep(100);
      }
    };
    try {
      calls.push(['subagent', { agent: 'general', description: 'Delegate a build', prompt: 'prompt saffron' }]);
      expect((await turn('Delegate a build', 'Use the saffron fixture.')).stale).toBe(false);
      const [old] = leases;
      // The child asks for its shell after the delegating turn has ended, so nothing answers until the next turn.
      fixture.releaseSaffron.resolve();
      await waitFor('the pending shell permission', async () =>
        (await old.control.permission.request.list(location)).data.length === 1);
      const checked = await turn('Check on the build', 'Use the saffron fixture after the build.');
      expect(checked).toMatchObject({ stale: true, lease: old });
      expect((await old.control.permission.request.list(location)).data).toEqual([]);
      await waitFor('the background shell result', () => fixture.history.some((h) => h.includes('saffron-done')));
      await waitFor('the saffron answer', () => fixture.history.some((h) => h.includes('answer saffron')));
      // Changed instructions never replace a live server; the old one keeps serving.
      const after = await turn('After the build', 'Use the saffron fixture after the build.');
      expect(after).toMatchObject({ stale: true, lease: old });
      expect(old.signal.aborted).toBe(false);
      expect(leases).toHaveLength(1);
    } finally {
      lifetime.abort();
      for (const lease of leases) await lease.close().catch(() => {});
    }
  },
  70000,
);

function bookResult(event: Extract<ProviderEvent, { type: 'result' }>, scope?: string) {
  recordTurnUsage(
    'opencode2',
    event.usage,
    {
      turnId: event.turnId ?? null,
      steps: event.steps ?? null,
      durationMs: null,
      trigger: null,
      rateLimitType: null,
      rateLimitUtilization: null,
      rateLimitResetsAt: null,
    },
    scope,
  );
}

async function managedProvider(name: string, calls: [string, object][]) {
  if (!cli || !clientRoot) throw new Error('Missing pinned fixture');
  allowSubprocess([cli, 'python3']);
  allowNetwork();
  expect(Object.keys(os.networkInterfaces())).toEqual(['lo']);
  allowWritesTo(layout.state);
  const root = fs.mkdtempSync('/tmp/' + name + '-');
  allowWritesTo(root);
  const cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  const source = { ...process.env, HOME: root, NANOCLAW_OPENCODE2_SYSTEM_INSTRUCTIONS_FILE: '' };
  const { env, plugins } = openCode2HostLaunch(source);
  const OpenCode = await pinnedClient(cli, clientRoot, cwd, env);
  const fixture = loopbackModel(calls, false, true);
  // The managed config pins SubQ's own endpoint, so the fixture model is reached the way the gateway reaches SubQ.
  const origin = new URL(fixture.config.providers.subq.settings.baseURL).origin;
  const gateway = await gatewayStandIn('/tools/certs', (request) => forwardTo(origin, request));
  const models = fixture.config.providers.subq.models;
  Object.assign(models, { 'gpt-child': { ...models['gpt-fixture'], name: 'Child', modelID: 'child-wire' } });
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify(fixture.config);
  env.FIXTURE_KEY = 'placeholder';
  env.HTTPS_PROXY = gateway.url;
  env.NODE_EXTRA_CA_CERTS = '/tools/certs/ca.pem';
  const { outbound } = initTestSessionDbAt(path.join(layout.state, name + '-outbound.db'));
  applyOutboundPragmas(outbound);
  _setConfigForTest({ provider: 'opencode2', model: 'subq/gpt-fixture', effort: 'medium' });
  let lease: Awaited<ReturnType<typeof controlled>> | undefined;
  const open: OpenLease = async (launch, directory, signal) => {
    expect(directory).toBe(cwd);
    const leaseEnv = {
      ...launch.env,
      ...env,
      NANOCLAW_OPENCODE2_SYSTEM_INSTRUCTIONS_FILE: launch.env.NANOCLAW_OPENCODE2_SYSTEM_INSTRUCTIONS_FILE,
    };
    // As the production opener does, so continuity across a restart rests on the allow-listed state alone.
    resetOpenCode2State(leaseEnv);
    lease = await controlled({ executable: cli, cwd, plugins, env: leaseEnv, signal }, OpenCode);
    return lease;
  };
  function runner() {
    const lifetime = new AbortController();
    const options: OpenCode2Options = {
      env: source,
      model: 'subq/gpt-fixture',
      effort: 'medium',
      openCode2: openCode2RunnerBindings(open, lifetime.signal),
    };
    const provider = createProvider('opencode2', options);
    provider.registerMemorySessionHook(MEMORY_SESSION_HOOK);
    return { provider, lifetime };
  }
  return {
    cwd,
    fixture,
    models,
    outbound,
    runner,
    get lease() {
      return lease;
    },
    get control() {
      return lease?.control;
    },
    async [Symbol.asyncDispose]() {
      closeSessionDb();
      _resetConfig();
      await gateway[Symbol.asyncDispose]();
      await fixture[Symbol.asyncDispose]();
    },
  };
}

type Totals = {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
};
const components = ['input', 'output', 'reasoning', 'cacheRead', 'cacheWrite'] as const;
function providerTotals() {
  using db = new Database(openCode2Database, { readonly: true });
  const rows = db.prepare(`SELECT id, ${balanceFields} FROM session_v2 ORDER BY id`).all() as (Omit<Totals, 'cost'> & {
    id: string;
    costUsd: number;
  })[];
  return new Map(
    rows.map(({ id, costUsd, input, output, reasoning, cacheRead, cacheWrite }) => [
      id,
      { input, output, reasoning, cacheRead, cacheWrite, cost: costUsd },
    ]),
  );
}
function bookedTotals(outbound: Database) {
  const sums = new Map<string, Totals>();
  const rows = outbound
    .prepare<
      { session: string; receipt: string },
      []
    >('SELECT session_id AS session, receipt FROM opencode2_usage_journal')
    .all();
  for (const { session: id, receipt } of rows) {
    const { usage } = JSON.parse(receipt) as { usage: (Omit<Totals, 'cost'> & { costUsd: string }) | null };
    const sum = sums.get(id) ?? { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
    if (usage) {
      for (const key of components) sum[key] += usage[key];
      sum.cost += Number(usage.costUsd);
    }
    sums.set(id, sum);
  }
  return sums;
}
const round = (totals: Totals) => ({ ...totals, cost: Number(totals.cost.toFixed(12)) });
function reconciled(outbound: Database) {
  const booked = bookedTotals(outbound);
  return [...providerTotals()].every(([id, total]) => {
    const sum = booked.get(id) ?? { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
    return JSON.stringify(round(sum)) === JSON.stringify(round(total));
  });
}
async function drained(outbound: Database) {
  for (let i = 0; i < 300; i++) {
    if (reconciled(outbound)) return;
    await Bun.sleep(50);
  }
  throw new Error('Usage never reconciled: ' + JSON.stringify([[...providerTotals()], [...bookedTotals(outbound)]]));
}

it.skipIf(!isolated || !managed || !conservation)(
  'conserves fixture charges in the outbound mailbox across late work, a runner restart and a UTC day',
  async () => {
    const calls: [string, object][] = [];
    await using managed = await managedProvider('conservation', calls);
    const { cwd, fixture, models, outbound, runner } = managed;
    async function settle<T>(promise: Promise<T>, failure: string) {
      return Promise.race([promise, Bun.sleep(8000).then(() => Promise.reject(new Error(failure)))]);
    }
    const phases: { from: number; label: string }[] = [];
    const label = (name: string) => phases.push({ from: fixture.params.length, label: name });
    const results: Extract<ProviderEvent, { type: 'result' }>[] = [];
    let session: string | undefined;
    const book = (event: (typeof results)[number]) => bookResult(event, session);
    async function turn(
      current: ReturnType<typeof runner>,
      name: string,
      prompt: string,
      follow?: [string, string, PromptOrigin?],
      origin: PromptOrigin = {},
    ) {
      label(name);
      const query = current.provider.query({
        ...origin,
        cwd,
        continuation: session,
        prompt,
        systemContext: { instructions: 'Use the orchid fixture' },
      });
      if (!follow) query.end();
      for await (const event of query.events) {
        if (event.type === 'init') session ??= event.continuation;
        if (event.type !== 'result') continue;
        results.push(event);
        book(event);
        if (follow) {
          label(follow[0]);
          query.push(follow[1], undefined, follow[2]);
          query.end();
          follow = undefined;
        }
      }
    }
    const cut = () =>
      outbound.prepare<{ id: number }, []>('SELECT coalesce(max(id),0) AS id FROM turn_usage').get()!.id;
    const ledger = () => ({
      usage: outbound.prepare('SELECT * FROM turn_usage ORDER BY id').all(),
      journal: outbound.prepare('SELECT * FROM opencode2_usage_journal ORDER BY seq').all(),
      checkpoints: outbound.prepare('SELECT * FROM opencode2_usage_checkpoint ORDER BY session_id').all(),
    });
    let child = '';
    async function woken(count: number) {
      for (let i = 0; i < 300; i++) {
        const { data } = await managed.control.message.list({ sessionID: session, limit: 100 });
        if (data.filter((m: { metadata?: { childID?: string } }) => m.metadata?.childID === child).length === count) {
          await managed.control.experimental.session.wait({ sessionID: session });
          return;
        }
        await Bun.sleep(50);
      }
      throw new Error('Missing child completion wake');
    }
    function jump(seconds: number) {
      const offset = Buffer.alloc(8);
      offset.writeBigInt64LE(BigInt(seconds));
      const fd = fs.openSync(process.env.CLOCK_SHIM_FILE!, 'r+');
      try {
        fs.writeSync(fd, offset, 0, 8, 0);
      } finally {
        fs.closeSync(fd);
      }
    }
    let current = runner();
    try {
      const day = new Date().toISOString().slice(0, 10);
      await turn(current, 'T1', 'copper marigold', ['T2', 'second bloom']);
      await settle(fixture.titleStarted.promise, 'Title did not start');
      await drained(outbound);
      const cuts = [cut()];
      calls.unshift([
        'subagent',
        { agent: 'general', description: 'First inspection', prompt: 'prompt amber', model: 'subq/gpt-child#low' },
      ]);
      await turn(current, 'T3', 'First inspection');
      await settle(fixture.overlapStarted.promise, 'Child did not start');
      child = outbound
        .prepare<{ child: string }, [string]>('SELECT child FROM opencode2_launches WHERE turn_id=?')
        .get(results[2].turnId!)!.child;
      calls.unshift([
        'subagent',
        { agent: 'general', description: 'Steer inspection', prompt: 'check the petals', sessionID: child },
      ]);
      await turn(current, 'T4', 'Steer inspection');
      await drained(outbound);
      cuts.push(cut());
      jump(86400);
      const next = new Date().toISOString().slice(0, 10);
      expect(next > day).toBe(true);
      label('wake3');
      fixture.releaseAnswer.resolve();
      await woken(1);
      await drained(outbound);
      outbound.exec(`CREATE TRIGGER refuse_receipt BEFORE INSERT ON opencode2_usage_journal
        BEGIN SELECT RAISE(ABORT, 'fixture accounting offline'); END`);
      fixture.releaseTitle.resolve();
      for (let i = 0; i < 100 && (await managed.control.session.get({ sessionID: session })).title !== 'Marigold'; i++)
        await Bun.sleep(30);
      expect((await managed.control.session.get({ sessionID: session })).title).toBe('Marigold');
      const unbooked = ledger();
      expect(() => openCode2ChargeSource(openCode2Database, outbound).advance(session!)).toThrow(
        'fixture accounting offline',
      );
      expect(ledger()).toEqual(unbooked);
      current.lifetime.abort();
      await managed.lease!.close();
      outbound.exec('DROP TRIGGER refuse_receipt');
      current = runner();
      await drained(outbound);
      cuts.push(cut());
      const title = outbound
        .prepare(
          `SELECT t.usage_key, t.turn_id, t.model, t.supplemental, t.turn_credit, substr(t.ts,1,10) AS day
          FROM opencode2_usage_journal j JOIN turn_usage t ON t.usage_key='charge:' || j.charge_id
          WHERE json_extract(j.receipt,'$.operation')='title'`,
        )
        .all() as { usage_key: string }[];
      expect(title).toEqual([
        {
          usage_key: expect.stringMatching(/^charge:auxiliary:/),
          turn_id: results[0].turnId,
          model: 'subq/gpt-fixture',
          supplemental: 1,
          turn_credit: 0,
          day: next,
        },
      ]);
      calls.unshift([
        'subagent',
        { agent: 'general', description: 'New inspection', prompt: 'check the leaves', sessionID: child },
      ]);
      await turn(current, 'T5', 'New inspection');
      label('wake5');
      await woken(2);
      label('late');
      await managed.control.session.generate({ sessionID: session, prompt: 'late note' });
      await managed.control.session.compact({ sessionID: session });
      await settle(fixture.retrySummary.promise, 'Missing compaction retry');
      fixture.releaseSummary.resolve();
      await managed.control.experimental.session.wait({ sessionID: session });
      await drained(outbound);
      // The runner stops after booking pushed durable work, so the work resumes as an opening query.
      const work = { workContinuationId: 'orchid-work' };
      await turn(current, 'T6', 'tend the orchid', ['T7', 'continue the orchid work', work]);
      current.lifetime.abort();
      await managed.lease!.close();
      current = runner();
      await turn(current, 'T7', 'continue the orchid work', undefined, work);
      expect(results.map((r) => r.turnId).slice(5)).toEqual([results[5].turnId, results[6].turnId, results[6].turnId]);
      await drained(outbound);
      const interrupted = turn(current, 'T8', 'delayed magnolia');
      await settle(fixture.generationStarted.promise, 'Missing in-flight request');
      current.lifetime.abort();
      await managed.lease!.close();
      await interrupted;
      fixture.releaseGeneration.resolve();
      current = runner();
      await turn(current, 'interrupted', 'after the interruption');
      await drained(outbound);
      current.lifetime.abort();
      await managed.lease!.close();
      const settled = ledger();
      book(results[0]);
      expect(openCode2ChargeSource(openCode2Database, outbound).advance(session!)).toEqual([]);
      expect(ledger()).toEqual(settled);
      cuts.push(cut());

      expect(results).toHaveLength(9);
      const initiating = [...new Set(results.map((r) => r.turnId!))];
      expect(initiating).toHaveLength(8);
      // Late generation and compaction have no prompt binding. One execution answers both the interrupted prompt
      // and the next one, so its steps keep their model but have no owner.
      const owners: Record<string, string | null> = { late: null, interrupted: null };
      for (const [index, name] of ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'].entries())
        owners[name] = initiating[index];
      owners.wake3 = owners.T3;
      owners.wake5 = owners.T5;
      const reserved = outbound.prepare<{ turn_id: string }, []>('SELECT turn_id FROM opencode2_turns').all();
      const stopped = reserved.map((r) => r.turn_id).filter((turn) => !initiating.includes(turn));
      expect(stopped).toHaveLength(1);
      // OpenCode closes the stopped step without usage. It keeps the stopped turn's credit and bills nothing.
      const credits = 'SELECT usage_key, turn_credit, input_tokens, cost_usd FROM turn_usage WHERE turn_id=?';
      expect(outbound.prepare(credits).all(stopped[0])).toEqual([
        { usage_key: expect.stringMatching(/^charge:msg_/), turn_credit: 1, input_tokens: null, cost_usd: null },
      ]);
      expect(outbound.prepare(credits).all(initiating[7])).toEqual([
        { usage_key: 'result:' + initiating[7], turn_credit: 1, input_tokens: null, cost_usd: null },
      ]);
      const credited = [...initiating, ...stopped];
      const wire: Record<string, string> = { 'gpt-wire': 'subq/gpt-fixture', 'child-wire': 'subq/gpt-child' };
      const price = models['gpt-fixture'].cost!;
      const charges = fixture.bills.map((bill) => {
        const usage = bill.usage as {
          cost?: number;
          prompt_tokens: number;
          completion_tokens: number;
          prompt_tokens_details: { cached_tokens: number; cache_write_tokens: number };
        };
        const cacheRead = usage.prompt_tokens_details.cached_tokens;
        const cacheWrite = usage.prompt_tokens_details.cache_write_tokens;
        const input = usage.prompt_tokens - cacheRead - cacheWrite;
        // Visible output and reasoning share the output column and the output price.
        const output = usage.completion_tokens;
        const phase = phases.findLast((p) => p.from <= bill.position)!.label;
        return {
          turn: owners[phase],
          model: phase === 'late' ? null : wire[bill.model],
          day: bill.at.slice(0, 10),
          input,
          output,
          cacheRead,
          cacheWrite,
          cost:
            usage.cost ??
            (input * price.input +
              output * price.output +
              cacheRead * price.cache.read +
              cacheWrite * price.cache.write) /
              1e6,
        };
      });
      fs.writeFileSync(
        path.join(layout.state, 'conservation.json'),
        JSON.stringify({
          turns: credited,
          days: [day, next],
          cuts,
          title: title[0].usage_key,
          charges,
        }),
      );

      const sessions = providerTotals();
      expect([...sessions.keys()].sort()).toEqual([session, child].sort());
      expect(reconciled(outbound)).toBe(true);
      const sum = (rows: Omit<Totals, 'reasoning'>[]) =>
        round({
          reasoning: 0,
          ...rows.reduce((a, b) => ({
            input: a.input + b.input,
            output: a.output + b.output,
            cacheRead: a.cacheRead + b.cacheRead,
            cacheWrite: a.cacheWrite + b.cacheWrite,
            cost: a.cost + b.cost,
          })),
        });
      expect(sum(charges)).toEqual(sum([...sessions.values()].map((s) => ({ ...s, output: s.output + s.reasoning }))));
      const group = (
        rows: {
          turn: string | null;
          model: string | null;
          input: number;
          output: number;
          cacheRead: number;
          cacheWrite: number;
          cost: number;
        }[],
      ) => {
        const sums = new Map<string, (typeof rows)[number]>();
        for (const row of rows) {
          if (!row.input && !row.output && !row.cacheRead && !row.cacheWrite && !row.cost) continue;
          const key = JSON.stringify([row.turn, row.model]);
          const sum = sums.get(key) ?? {
            turn: row.turn,
            model: row.model,
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            cost: 0,
          };
          for (const field of ['input', 'output', 'cacheRead', 'cacheWrite', 'cost'] as const) sum[field] += row[field];
          sums.set(key, sum);
        }
        return [...sums.entries()].sort().map(([, sum]) => ({ ...sum, cost: Number(sum.cost.toFixed(12)) }));
      };
      const mailbox = outbound
        .prepare(
          `SELECT turn_id AS turn, model, input_tokens AS input, output_tokens AS output, cache_read_tokens AS cacheRead,
          cache_write_tokens AS cacheWrite, cost_usd AS cost FROM turn_usage WHERE usage_key LIKE 'charge:%'`,
        )
        .all() as Parameters<typeof group>[0];
      expect(group(mailbox)).toEqual(group(charges));
      expect(
        outbound
          .prepare(
            'SELECT turn_id, sum(turn_credit) AS credit FROM turn_usage GROUP BY turn_id HAVING credit > 0 ORDER BY turn_id',
          )
          .all(),
      ).toEqual([...credited].sort().map((turn_id) => ({ turn_id, credit: 1 })));
      expect(
        outbound
          .prepare(
            `SELECT count(*) AS n FROM opencode2_usage_journal WHERE json_extract(receipt,'$.kind')='unresolved'`,
          )
          .get(),
      ).toEqual({ n: 0 });
    } finally {
      current.lifetime.abort();
      await managed.lease?.close();
    }
  },
  120000,
);

it.skipIf(!isolated || !managed || probeCase !== 'retry')(
  'retries a batch stopped mid-step under its original turn and never resends an answered one',
  async () => {
    const calls: [string, object][] = [];
    await using managed = await managedProvider('retry', calls);
    const { cwd, fixture, models, outbound, runner } = managed;
    let session: string | undefined;
    const results: Extract<ProviderEvent, { type: 'result' }>[] = [];
    // A batch the poll loop claims again after a crash carries the same inbound IDs.
    const batch = { inboundMessageIds: ['inbound-orchid'] };
    async function answer(current: ReturnType<typeof runner>, prompt: string, origin: PromptOrigin = {}) {
      const query = current.provider.query({
        ...origin,
        cwd,
        continuation: session,
        prompt,
        systemContext: { instructions: 'Use the orchid fixture' },
      });
      query.end();
      for await (const event of query.events) {
        if (event.type === 'init') session ??= event.continuation;
        if (event.type !== 'result') continue;
        results.push(event);
        bookResult(event, session);
      }
      return query.initialPromptId!;
    }
    const within = <T>(work: Promise<T>, ms: number, failure: string) =>
      Promise.race([work, Bun.sleep(ms).then(() => Promise.reject(new Error(failure)))]);
    let current = runner();
    try {
      await answer(current, 'open the orchid log');
      await drained(outbound);
      const stoppedAt = fixture.params.length;
      const stopped = answer(current, 'delayed magnolia', batch);
      await within(fixture.generationStarted.promise, 8000, 'Missing in-flight request');
      current.lifetime.abort();
      await managed.lease!.close();
      const prompt = await stopped;
      fixture.releaseGeneration.resolve();
      expect(results).toHaveLength(1);
      const reserved = outbound.prepare<{ turn_id: string }, [string]>(
        'SELECT turn_id FROM opencode2_prompt_reservations WHERE prompt_id=?',
      );
      const owner = reserved.get(prompt)!.turn_id;

      current = runner();
      expect(await within(answer(current, 'delayed magnolia', batch), 45000, 'Retry did not settle promptly')).toBe(
        prompt,
      );
      expect(results.at(-1)).toMatchObject({ text: 'magnolia', turnId: owner, answeredPrompts: [prompt] });
      await drained(outbound);
      current.lifetime.abort();
      await managed.lease!.close();

      // The answer exists but the poll loop never recorded it, so the batch arrives once more.
      current = runner();
      const requests = fixture.params.length;
      expect(await within(answer(current, 'delayed magnolia', batch), 45000, 'Recovery did not settle promptly')).toBe(
        prompt,
      );
      expect(fixture.params).toHaveLength(requests);
      expect(results.at(-1)).toMatchObject({ text: 'magnolia', turnId: owner, answeredPrompts: [prompt] });
      await drained(outbound);
      current.lifetime.abort();
      await managed.lease!.close();

      const turns = outbound.prepare<{ turn_id: string }, []>('SELECT turn_id FROM opencode2_turns').all();
      expect(turns.map((t) => t.turn_id).sort()).toEqual([results[0].turnId!, owner].sort());
      expect(
        outbound
          .prepare(
            'SELECT turn_id, sum(turn_credit) AS credit FROM turn_usage GROUP BY turn_id HAVING credit > 0 ORDER BY turn_id',
          )
          .all(),
      ).toEqual([results[0].turnId!, owner].sort().map((turn_id) => ({ turn_id, credit: 1 })));
      expect(outbound.prepare('SELECT count(*) AS n FROM turn_usage WHERE usage_key=?').get('result:' + owner)).toEqual(
        { n: 1 },
      );
      const price = models['gpt-fixture'].cost!;
      const billed = fixture.bills
        .filter((bill) => bill.position >= stoppedAt)
        .map((bill) => {
          const usage = bill.usage as {
            cost?: number;
            prompt_tokens: number;
            completion_tokens: number;
            prompt_tokens_details: { cached_tokens: number; cache_write_tokens: number };
          };
          const cacheRead = usage.prompt_tokens_details.cached_tokens;
          const cacheWrite = usage.prompt_tokens_details.cache_write_tokens;
          const input = usage.prompt_tokens - cacheRead - cacheWrite;
          const output = usage.completion_tokens;
          return {
            input,
            output,
            cost:
              usage.cost ??
              (input * price.input +
                output * price.output +
                cacheRead * price.cache.read +
                cacheWrite * price.cache.write) /
                1e6,
          };
        });
      expect(billed.length).toBeGreaterThan(0);
      const charged = outbound
        .prepare<{ input: number; output: number; cost: number }, [string]>(
          `SELECT sum(input_tokens) AS input, sum(output_tokens) AS output, sum(cost_usd) AS cost FROM turn_usage
          WHERE turn_id=? AND usage_key LIKE 'charge:%'`,
        )
        .get(owner)!;
      expect({ ...charged, cost: charged.cost.toFixed(12) }).toEqual({
        input: billed.reduce((sum, b) => sum + b.input, 0),
        output: billed.reduce((sum, b) => sum + b.output, 0),
        cost: billed.reduce((sum, b) => sum + b.cost, 0).toFixed(12),
      });
      expect(reconciled(outbound)).toBe(true);
      const prompts = outbound
        .prepare<{ prompt_id: string }, [string]>('SELECT prompt_id FROM opencode2_prompt_reservations WHERE turn_id=?')
        .all(owner)
        .map((row) => row.prompt_id);
      expect(prompts).toHaveLength(2);
      expect(prompts).toContain(prompt);
      fs.writeFileSync(
        path.join(layout.state, 'retry.json'),
        JSON.stringify({ owner, turns: [results[0].turnId, owner], prompts }),
      );
    } finally {
      current.lifetime.abort();
      await managed.lease?.close();
    }
  },
  120000,
);
