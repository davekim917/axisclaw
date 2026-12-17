import { OpenCode } from '@opencode/client';
import { expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { allowNetwork, allowSubprocess, allowWritesTo } from '../test-hermeticity.js';
import { cliArtifact } from './__test-fixtures__/opencode2/artifacts.js';
import {
  CENTRAL_DB,
  chatStream,
  denialProjection,
  fixtureCertificates,
  gatewayStandIn,
  runIsolated,
} from './__test-fixtures__/opencode2/transport.js';
import { routeHostsThroughGateway } from './opencode-subprocess-proxy.js';
import { managedGatewayHosts } from './opencode2-host.js';
import { openCode2Lease } from './opencode2-lease.js';
import { selectOpenCode2Model } from './opencode2-model.js';
import { openCode2Runtime } from './opencode2-runtime.js';
import layout from './opencode2-layout.json' with { type: 'json' };
import policies from './__test-fixtures__/opencode2/managed-policies.json' with { type: 'json' };
import routing from './__test-fixtures__/opencode2/managed-routing.json' with { type: 'json' };
import permissions from './opencode2-permissions.json' with { type: 'json' };

const HOSTS = ['opencode.ai', 'api.subq.ai', 'bedrock-runtime.us-east-2.amazonaws.com'];

async function exercise() {
  allowNetwork();
  const executable = '/tools/opencode2';
  allowSubprocess([executable, 'python3']);
  const root = fs.mkdtempSync('/tmp/routing-');
  allowWritesTo(root);
  const cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  const sent: Record<string, unknown>[] = [];
  await using gateway = await gatewayStandIn('/tools/certs', async (request) => {
    const raw = new Uint8Array(await request.arrayBuffer());
    const gzip = request.headers.get('content-encoding') === 'gzip';
    const body = JSON.parse(new TextDecoder().decode(gzip ? Bun.gunzipSync(raw) : raw));
    sent.push({
      host: request.headers.get('host'),
      route: new URL(request.url).pathname,
      authorization: request.headers.get('authorization'),
      model: body.model,
      reasoning_effort: body.reasoning_effort,
      temperature: body.temperature,
    });
    return chatStream('routed');
  });
  const plugins = [path.join(layout.providers, layout.runner)];
  const env: NodeJS.ProcessEnv = {
    HOME: root,
    PATH: '/tools:/usr/bin:/bin',
    OPENCODE_TEST_HOME: root,
    OPENCODE_DB: path.join(root, 'opencode.db'),
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_FFF: '1',
    NANOCLAW_OPENCODE2_SYSTEM_INSTRUCTIONS_FILE: '',
    HTTPS_PROXY: gateway.url,
    NODE_EXTRA_CA_CERTS: '/tools/certs/ca.pem',
    // As the `aws` tool sets it: without the managed hosts coming out, Bedrock and SubQ would skip the gateway.
    NO_PROXY: 'amazonaws.com,.subq.ai',
    no_proxy: 'amazonaws.com,.subq.ai',
  };
  routeHostsThroughGateway(
    env,
    managedGatewayHosts(fs.readFileSync(path.join(layout.managed, 'opencode.json'), 'utf8')),
  );
  const lease = await openCode2Lease(
    {
      executable,
      cwd,
      env,
      signal: AbortSignal.timeout(30000),
      plugins: {
        plugins,
        async verify(client, directory, signal) {
          for (;;) {
            signal?.throwIfAborted();
            const inventory = await client.plugin.list({ location: { directory } }, { signal });
            if (inventory.data.length) return;
            await Bun.sleep(25);
          }
        },
      },
    },
    OpenCode.make,
  );
  const signal = AbortSignal.timeout(60000);
  const turns: Record<string, unknown> = {};
  let sessionID: string | undefined;
  try {
    const runtime = openCode2Runtime(lease);
    for (const [slug, effort] of [
      ['opencode-go/deepseek-v4.1-flash', 'high'],
      ['subq/subq-savant-latest', 'medium'],
      ['bedrock-runtime/global.amazon.ergo-1.0', 'medium'],
    ]) {
      const selected = await selectOpenCode2Model(lease.client, cwd, slug, effort, env, signal);
      const result = await runtime.submit({
        sessionID,
        title: 'Routing',
        text: 'route ' + slug,
        model: selected.model,
        reservePrompt: async () => 'msg_' + randomUUID(),
      });
      sessionID = result.sessionID;
      turns[slug] = { effort: selected.effort, text: result.text };
    }
    const before = sent.length;
    const denied = await selectOpenCode2Model(lease.client, cwd, 'subq/subq-savant-1.4', 'medium', env, signal);
    turns['subq/subq-savant-1.4'] = await runtime
      .submit({
        sessionID,
        title: 'Routing',
        text: 'route the denied model',
        model: denied.model,
        reservePrompt: async () => 'msg_' + randomUUID(),
      })
      .then(
        (result) => result.text,
        (error: Error) => error.message,
      );
    for (const [slug, effort] of [
      // Without provider.use, OpenCode offers Zen's free models on its public key.
      ['opencode/flint-40b-free', 'high'],
      ['opencode-go/deepseek-v4.1-flash', 'medium'],
    ])
      turns[slug + '#' + effort] = await selectOpenCode2Model(lease.client, cwd, slug, effort, env, signal).catch(
        (error: Error) => error.message,
      );
    expect(sent.length).toBe(before);
  } finally {
    await lease.close();
  }
  console.log('ROUTING ' + JSON.stringify({ turns, tunnels: gateway.tunnels, sent }));
  expect(turns).toEqual({
    'opencode-go/deepseek-v4.1-flash': { effort: 'high', text: 'routed' },
    'subq/subq-savant-latest': { effort: 'high', text: 'routed' },
    'bedrock-runtime/global.amazon.ergo-1.0': { effort: 'medium', text: 'routed' },
    'subq/subq-savant-1.4': expect.stringContaining('on the operator deny list (fixture)'),
    'opencode/flint-40b-free#high': expect.stringContaining('no model opencode/flint-40b-free'),
    'opencode-go/deepseek-v4.1-flash#medium': expect.stringContaining('has no medium effort; it offers low, high, max'),
  });
  expect(new Set(gateway.tunnels)).toEqual(new Set(HOSTS.map((host) => host + ':443')));
  expect(sent).toEqual([
    {
      host: 'opencode.ai',
      route: '/inference/go/openai/v1/chat/completions',
      authorization: 'Bearer placeholder',
      model: 'deepseek-v4.1-flash',
      reasoning_effort: 'high',
      temperature: undefined,
    },
    {
      host: 'api.subq.ai',
      route: '/v1/chat/completions',
      authorization: 'Bearer placeholder',
      model: 'subq-savant-latest',
      reasoning_effort: 'high',
      temperature: undefined,
    },
    {
      host: 'bedrock-runtime.us-east-2.amazonaws.com',
      route: '/openai/v1/chat/completions',
      authorization: 'Bearer placeholder',
      model: 'global.amazon.ergo-1.0',
      reasoning_effort: 'medium',
      temperature: undefined,
    },
  ]);
}

it('routes each managed provider shape through the gateway with the placeholder key and the selected effort', async () => {
  if (process.env.OC2_ROUTING_INNER) return exercise();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc2-routing-'));
  allowWritesTo(root);
  allowSubprocess(['tar']);
  // Denied under the operator's spelling, while the managed config still offers the model under the table's.
  const central = denialProjection([{ slug: 'SUBQ/subq-savant-1.4', reason: 'fixture' }]);
  try {
    const { file, verify } = cliArtifact();
    const archive = fs.readFileSync(file);
    verify(archive);
    execFileSync('/usr/bin/tar', ['-xzf', '-', '--strip-components=1', '--no-same-owner', 'package/bin/opencode'], {
      cwd: root,
      input: archive,
      env: { PATH: '/usr/bin:/bin' },
      timeout: 30000,
    });
    const certificates = path.join(root, 'certificates');
    fs.mkdirSync(certificates);
    fixtureCertificates(certificates, HOSTS);
    const managed = path.join(root, 'managed');
    fs.mkdirSync(managed);
    const runner = path.join(layout.providers, layout.runner);
    fs.writeFileSync(
      path.join(managed, 'opencode.json'),
      JSON.stringify({
        ...routing,
        policies: [
          { action: 'plugin.use', resource: '*', effect: 'deny' },
          { action: 'plugin.use', resource: runner, effect: 'allow' },
          ...routing.policies,
          ...policies,
        ],
        plugins: [runner],
        websearch: { provider: permissions.websearch },
      }) + '\n',
    );
    const app = path.dirname(path.dirname(layout.providers));
    runIsolated(
      app,
      { OC2_ROUTING_INNER: '1', PATH: '/tools:/usr/bin:/bin', HOME: '/tmp' },
      [
        [path.join(root, 'bin/opencode'), '/tools/opencode2'],
        [path.resolve(import.meta.dir, '..'), path.dirname(layout.providers)],
        [fs.realpathSync(path.resolve(import.meta.dir, '../../node_modules')), path.join(app, 'node_modules')],
        [managed, layout.managed],
        [certificates, '/tools/certs'],
        [central.file, CENTRAL_DB],
      ],
      ['test', '--preload', './src/test-hermeticity.ts', './src/providers/opencode2-routing-live-path.test.ts'],
      undefined,
      150000,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(central.dir, { recursive: true, force: true });
  }
}, 180000);
