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
import { createProvider } from './factory.js';
import './opencode2.js';
import type { OpenCode2Options } from './opencode2.js';
import { openCode2Lease } from './opencode2-lease.js';
import { openCode2Runtime } from './opencode2-runtime.js';
import { openCode2ChargeSource } from './opencode2-charge-source.js';
import { openCode2Plugins } from './opencode2-plugins.js';
import { openCode2HostLaunch } from './opencode2-host.js';
import layout from './opencode2-layout.json' with { type: 'json' };

const { OC2_PROBE_CLI: cli, OC2_PROBE_CLIENT: clientRoot, OC2_PROBE_BOOTSTRAP: bootstrap } = process.env;

const managed = process.env.OC2_PROBE_MANAGED;
const isolated = process.env.OC2_PROBE_ISOLATED === '1';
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
    if (managed && builtIn && state && pluginRoot) {
      env.OC2_PROBE_MANAGED = '1';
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
          ...Object.entries(env).flatMap(([key, value]) => ['-e', key + '=' + value]),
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
    allowSubprocess(['bwrap']);
    execFileSync(
      'bwrap',
      [
        '--unshare-user',
        '--unshare-net',
        '--unshare-pid',
        '--die-with-parent',
        '--new-session',
        '--ro-bind',
        '/usr',
        '/usr',
        '--symlink',
        'usr/bin',
        '/bin',
        '--symlink',
        'usr/lib',
        '/lib',
        '--symlink',
        'usr/lib64',
        '/lib64',
        '--dev',
        '/dev',
        '--proc',
        '/proc',
        '--tmpfs',
        '/tmp',
        '--dir',
        '/etc',
        '--ro-bind',
        process.execPath,
        '/tools/bun',
        ...(managed && state
          ? [
              '--tmpfs',
              '/workspace',
              '--tmpfs',
              '/usr/local/bin',
              '--ro-bind',
              process.execPath,
              '/usr/local/bin/bun',
              '--ro-bind',
              '/usr/bin/node',
              '/usr/local/bin/node',
              '--bind',
              state,
              layout.state,
            ]
          : []),
        ...readonly.flatMap(([source, target]) => ['--ro-bind', source, target]),
        '--chdir',
        app,
        '--',
        '/tools/bun',
        ...args,
      ],
      { stdio: 'inherit', timeout: 135000, env },
    );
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

function chunk(delta: object, finish_reason: string | null, usage?: object) {
  const choices = [{ index: 0, delta, finish_reason }];
  return (
    'data: ' +
    JSON.stringify({
      id: 'chatcmpl-sample',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'gpt-fixture',
      choices,
      usage,
    }) +
    '\n\n'
  );
}

async function pinnedClient(cli: string, clientRoot: string, cwd: string, env: NodeJS.ProcessEnv) {
  expect(JSON.parse(fs.readFileSync(path.join(clientRoot, 'package.json'), 'utf8'))).toMatchObject({
    name: '@opencode/client',
    version: '2.5.1',
  });
  expect(execFileSync(cli, ['--version'], { cwd, env, encoding: 'utf8', timeout: 10000 }).trim()).toBe(
    'opencode v2.5.1',
  );
  return (await import(path.join(clientRoot, 'dist/promise/index.js'))).OpenCode;
}

function loopbackModel(calls: [string, object][], nested = false, metered = false) {
  const overlapStarted = Promise.withResolvers<void>();
  const releaseAnswer = Promise.withResolvers<void>();
  const retrySummary = Promise.withResolvers<void>();
  const releaseSummary = Promise.withResolvers<void>();
  const results: string[] = [];
  const systems: string[] = [];
  const params: unknown[] = [];
  const fixture = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== '/v1/chat/completions') return new Response(null, { status: 404 });
      const zipped = req.headers.get('content-encoding') === 'gzip';
      const body = (
        zipped
          ? JSON.parse(new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await req.arrayBuffer()))))
          : await req.json()
      ) as {
        model: string;
        stream?: boolean;
        temperature?: number;
        reasoning_effort?: string;
        messages: Array<{ role: string; content: string }>;
      };
      params.push([zipped, body.model, body.temperature, body.reasoning_effort]);
      const last = body.messages.at(-1)!;
      if (last.role === 'tool') results.push(last.content);
      systems.push(JSON.stringify(body.messages.filter((m) => m.role === 'system')));
      const call = calls[results.length];
      let answer = 'finished';
      if (last.role === 'user') {
        const text = JSON.stringify(last.content);
        if (text.includes('prompt amber')) {
          overlapStarted.resolve();
          await releaseAnswer.promise;
          answer = 'answer amber';
        } else if (text.includes('prompt cobalt')) answer = 'answer cobalt';
        else if (metered && text.includes('previous response did not fill in the required summary template')) {
          retrySummary.resolve();
          await releaseSummary.promise;
          answer = '## Objective\nFinish the sample.';
        }
      }
      const delta = call
        ? {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call_' + results.length,
                type: 'function',
                function: { name: call[0], arguments: JSON.stringify(call[1]) },
              },
            ],
          }
        : { role: 'assistant', content: answer };
      const usage = metered
        ? {
            prompt_tokens: 105 + 10 * (params.length - 1),
            completion_tokens: 12,
            total_tokens: 117 + 10 * (params.length - 1),
            prompt_tokens_details: { cached_tokens: 3, cache_write_tokens: 2 },
            completion_tokens_details: { reasoning_tokens: 2 },
          }
        : undefined;
      if (metered && !body.stream)
        return Response.json({
          id: 'chatcmpl-sample',
          object: 'chat.completion',
          created: 1,
          model: 'gpt-wire',
          choices: [{ index: 0, message: delta, finish_reason: 'stop' }],
          usage,
        });
      const filtered = metered && JSON.stringify(last.content).includes('filtered fixture');
      const finish = filtered ? 'content_filter' : call ? 'tool_calls' : 'stop';
      return new Response(chunk(delta, null) + chunk({}, finish, usage) + 'data: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  });
  const config = {
    permissions: [{ action: '*', resource: '*', effect: 'allow' }],
    providers: {
      subq: {
        name: 'Sample',
        env: ['FIXTURE_KEY'],
        package: '@opencode/ai/providers/openai-compatible',
        settings: { encoding: nested ? 'gzip' : 'none', baseURL: `http://127.0.0.1:${fixture.port}/v1` },
        models: {
          'gpt-fixture': {
            name: 'Fixture',
            modelID: 'gpt-wire',
            ...(metered ? { cost: { input: 2, output: 4, cache: { read: 1, write: 3 } } } : {}),
            capabilities: { tools: true },
            variants: ['medium', 'low'].map((id) => ({
              id,
              settings: { reasoningEffort: id, temperature: 0.5 },
            })),
          },
        },
      },
    },
    model: 'subq/gpt-fixture',
  };

  return {
    config,
    results,
    systems,
    params,
    overlapStarted,
    releaseAnswer,
    retrySummary,
    releaseSummary,
    [Symbol.dispose]() {
      fixture.stop(true);
    },
  };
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
    using fixture = loopbackModel([], false, true);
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
      openCode2Lease({ executable: cli, cwd, env, plugins: plan, signal: AbortSignal.timeout(40000) }, OpenCode.make);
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
      await first.client.session.update({ sessionID, title: '' });
      expect(fixture.params).toHaveLength(2);
      expect(source.recover(sessionID)).toMatchObject([
        { kind: 'step', model: 'subq/gpt-fixture', usage: { input: 100 } },
        { kind: 'unattributed', model: null, usage: { input: 110 } },
      ]);
      await first.client.session.generate({ sessionID, prompt: 'generate a note' });
      expect(fixture.params).toHaveLength(3);
      source.recover(sessionID);
      await first.client.session.compact({ sessionID });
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
      await first.client.session.generate({ sessionID: childID, prompt: 'child note' });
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
      // A reader absent for the entire session can recover the steps, but cannot split the auxiliary balance.
      using offlineLedger = new Database(disconnected, { create: false, readwrite: true });
      applyOutboundPragmas(offlineLedger);
      const offline = openCode2ChargeSource(database, offlineLedger);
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
      expect(gap).toMatchObject([
        { model: null, usage: { input: 500, output: 40, reasoning: 8, cacheRead: 12, cacheWrite: 8 } },
      ]);
      expect(gap[0].usage?.costUsd).toBe('0.001228');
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
      await second.client.session.generate({ sessionID, prompt: 'late note' });
      const next = source.recover(sessionID);
      expect(next).toHaveLength(7);
      expect(next.slice(0, 6)).toEqual(snapshot);
      expect(next[6].usage?.input).toBe(190);
      expect(next[6].usage?.costUsd).toBe('0.000437');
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
        using fixture = loopbackModel(calls, nested);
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
        const lease = await openCode2Lease(
          {
            executable: cli,
            cwd,
            plugins: plan,
            signal: AbortSignal.timeout(45000),
            shutdownMs: 500,
            env: { ...env, OPENCODE_SERVER_PASSWORD: 'legacy-' + randomUUID() },
          },
          OpenCode.make,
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
          await client.location.reload();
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
            const form = await client.session.form.create({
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
              await client.location.reload();
              await expect(plan.verify(client, cwd)).rejects.toThrow(/requires active|unexpected or duplicate/);
            }
            const fixturePlan = await feedbackFixture(root, bootstrap);
            fs.writeFileSync(project, JSON.stringify({ ...config, plugins: fixturePlan.plugins }));
            await client.location.reload();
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
            await client.location.reload();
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

it.skipIf(!isolated || !managed)(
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
    using fixture = loopbackModel(calls, false, true);
    for (const inject of [false, true]) {
      const filePath = path.join(root, 'outbound.db');
      using writer = new Database(filePath);
      applyOutboundPragmas(writer);
      const reservePrompt = openCode2Reservations(writer);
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
      let lease: Awaited<ReturnType<typeof openCode2Lease<any>>> | undefined;
      async function verifyReady(lease: Awaited<ReturnType<typeof openCode2Lease<any>>>, reload: boolean) {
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
        openCode2: {
          lifetime: lifetime.signal,
          lease: async (launch, directory, signal) => {
            expect(launch.plugins.plugins).toEqual(plugins.plugins);
            expect(launch.env.OPENCODE_CONFIG).toBeUndefined();
            expect(directory).toBe(cwd);
            if (lease) expect(lease.signal.aborted).toBe(true);
            const handoff = launch.env.NANOCLAW_OPENCODE2_SYSTEM_INSTRUCTIONS_FILE!;
            expect(fs.readFileSync(handoff, 'utf8')).toContain('Use the orchid fixture');
            lease = await openCode2Lease(
              {
                executable: cli,
                cwd,
                plugins,
                env: { ...launch.env, ...env, NANOCLAW_OPENCODE2_SYSTEM_INSTRUCTIONS_FILE: handoff },
                signal,
              },
              OpenCode.make,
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
          reservePrompt,
          charges: () => openCode2ChargeSource(path.join(env.XDG_DATA_HOME, 'opencode', 'opencode.db'), writer),
        },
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
            await lease!.client.location.reload();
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
        }
      } finally {
        lifetime.abort();
        await lease?.close();
      }
    }
  },
  70000,
);
