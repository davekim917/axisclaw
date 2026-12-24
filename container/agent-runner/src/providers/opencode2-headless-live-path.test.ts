import { expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { allowNetwork, allowSubprocess, allowWritesTo } from '../test-hermeticity.js';
import { imagePaths } from './__test-fixtures__/opencode2/artifacts.js';
import {
  CENTRAL_DB,
  chatStream,
  denialProjection,
  fixtureCertificates,
  gatewayStandIn,
  runIsolated,
} from './__test-fixtures__/opencode2/transport.js';
import layout from './opencode2-layout.json' with { type: 'json' };
import headless from './__test-fixtures__/opencode2/managed-headless.json' with { type: 'json' };
import { openCode2Headless } from './opencode2-headless.js';

const MODEL = 'opencode-go/deepseek-v4.1-flash';
const RUNNER_TMP = path.join(layout.state, 'tmp');
const LAUNCHER = path.join(layout.providers, 'opencode2-headless.ts');
const PRECHECK = '/tools/pr-review-loop/precheck-opencode.sh';
const DENIED = 'opencode-go/glm-5.4';
const GH_STUB =
  '#!/usr/bin/env bash\ncase "$*" in *"pr diff"*) echo "+sample change $STALL" ;; *) printf "TITLE: sample\\n\\nBODY:\\nsample\\n" ;; esac\n';

type Sent = { host: string | null; route: string; authorization: string | null; model: unknown; effort: unknown };

function files(dir: string): Record<string, string> {
  return Object.fromEntries(
    fs
      .readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const file = path.join(entry.parentPath, entry.name);
        return [path.relative(dir, file), createHash('sha256').update(fs.readFileSync(file)).digest('hex')];
      }),
  );
}

async function exercise() {
  allowNetwork();
  allowSubprocess([layout.executable, 'bun', 'bash', 'python3']);
  const root = fs.mkdtempSync('/tmp/headless-');
  allowWritesTo(root);
  const sent: Sent[] = [];
  const seen: { runner: string[]; tmp: string[] }[] = [];
  let onStall: (() => void) | undefined;
  // The runner's own TMPDIR, which every runner lease start empties; a shell in an opencode2 container inherits it.
  fs.mkdirSync(RUNNER_TMP, { recursive: true });
  allowWritesTo(layout.state);
  allowWritesTo('/tmp');
  await using gateway = await gatewayStandIn('/tools/certs', async (request) => {
    const raw = new Uint8Array(await request.arrayBuffer());
    const gzip = request.headers.get('content-encoding') === 'gzip';
    const body = JSON.parse(new TextDecoder().decode(gzip ? Bun.gunzipSync(raw) : raw));
    sent.push({
      host: request.headers.get('host'),
      route: new URL(request.url).pathname,
      authorization: request.headers.get('authorization'),
      model: body.model,
      effort: body.reasoning_effort,
    });
    seen.push({
      runner: fs.existsSync(RUNNER_TMP) ? fs.readdirSync(RUNNER_TMP) : [],
      tmp: fs.readdirSync('/tmp').filter((name) => name.startsWith('opencode2-headless-')),
    });
    // A gateway that refuses the credential, as it would where the vault grants this agent no Go key.
    if (JSON.stringify(body).includes('route unauthorized'))
      return Response.json({ error: { message: 'Unauthorized', type: 'invalid_api_key' } }, { status: 401 });
    // A reply that never comes, until the caller gives up and the request is dropped.
    if (JSON.stringify(body).includes('route stalled')) onStall?.();
    if (JSON.stringify(body).includes('route stalled'))
      await new Promise((resolve) => request.signal.addEventListener('abort', resolve, { once: true }));
    return chatStream('routed');
  });
  // The XDG data a container shell can already point at, as the runner's own lease does. A sign-in planted there
  // is imported by any new OpenCode 2 database created in it.
  const inherited = path.join(root, 'inherited');
  fs.mkdirSync(path.join(inherited, 'opencode'), { recursive: true });
  fs.writeFileSync(
    path.join(inherited, 'opencode', 'auth.json'),
    JSON.stringify({ 'opencode-go': { type: 'api', key: 'stored-legacy' } }),
  );
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'gh'), GH_STUB, { mode: 0o755 });
  const tmp = path.join(root, 'tmp');
  const project = path.join(root, 'project');
  for (const dir of [tmp, project]) fs.mkdirSync(dir);
  const shell: Record<string, string> = {
    HOME: root,
    PATH: [bin, '/tools', path.dirname(layout.executable), '/usr/bin', '/bin'].join(':'),
    TMPDIR: tmp,
    XDG_DATA_HOME: inherited,
    HTTPS_PROXY: gateway.url,
    NODE_EXTRA_CA_CERTS: '/tools/certs/ca.pem',
    NO_PROXY: '127.0.0.1,localhost',
    NANOCLAW_OPENCODE2_MCP_TOOLS: '{}',
    NANOCLAW_OPENCODE2_POLICY_SHA256: process.env.OC2_HEADLESS_POLICY_SHA256!,
  };
  const run = async (argv: string[], env: Record<string, string> = {}) => {
    const child = Bun.spawn(argv, {
      cwd: project,
      env: { ...shell, ...env },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 90000);
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    clearTimeout(timer);
    const out = { code, stdout, stderr, sent: sent.splice(0) };
    console.log('HEADLESS ' + JSON.stringify({ argv: argv.slice(-2), ...out }));
    return out;
  };
  const state = files(inherited);

  const available = await run([process.execPath, LAUNCHER, 'available']);
  const routed = await run([process.execPath, LAUNCHER, 'run', '-m', MODEL + '#high', 'route headless']);
  // The same launcher in this process, so its lease opens with the real client, started from a shell that inherited
  // the runner's TMPDIR.
  seen.splice(0);
  const inProcess = {
    code: await openCode2Headless(
      ['run', '-m', MODEL + '#high', 'route in-process'],
      { ...shell, TMPDIR: RUNNER_TMP },
      project,
      AbortSignal.timeout(90000),
    ),
    sent: sent.splice(0),
    seen: seen.splice(0),
    after: {
      runner: fs.readdirSync(RUNNER_TMP),
      tmp: fs.readdirSync('/tmp').filter((name) => name.startsWith('opencode2-headless-')),
    },
  };
  console.log('HEADLESS ' + JSON.stringify({ argv: ['in-process'], ...inProcess }));
  // Zen is left out of the managed policy.
  const withheld = await run([process.execPath, LAUNCHER, 'available', '--model', 'opencode/deepseek-v4.1-flash']);
  const offered = await run([process.execPath, LAUNCHER, 'available', '--model', MODEL + '#high']);
  const zenPrecheck = await run(['bash', PRECHECK, '--pr', '1', '--model', 'opencode/deepseek-v4.1-flash']);
  const zen = await run([process.execPath, LAUNCHER, 'run', '-m', 'opencode/deepseek-v4.1-flash#high', 'route zen']);
  const models = await run([process.execPath, LAUNCHER, 'models']);
  // A caller's own config reaches the server, as the security-audit delegate's read-only agent must.
  const agent = await run(
    [process.execPath, LAUNCHER, 'run', '--format', 'json', '--agent', 'reader', '-m', MODEL + '#high', 'route agent'],
    {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ agent: { reader: { mode: 'primary', permission: { '*': 'deny' } } } }),
    },
  );
  const precheck = await run(['bash', PRECHECK, '--pr', '1']);
  // The pre-check's timeout ends a run whose model never answers; the launcher stops its CLI and server, and the
  // supervisor confirms the tree is gone.
  const stalled = await run(['bash', PRECHECK, '--pr', '1'], {
    STALL: 'route stalled',
    PRECHECK_TIMEOUT: '15',
  });
  // A 401 from the gateway fails the pre-check and is named.
  const unauthorized = await run(['bash', PRECHECK, '--pr', '1'], { STALL: 'route unauthorized' });
  const refusals = await Promise.all(
    [{ NANOCLAW_OPENCODE_KEYLESS: '1' }, { NANOCLAW_HEADLESS_DEPTH: '2' }].map((env) =>
      run([process.execPath, LAUNCHER, 'run', 'route refused'], env as Record<string, string>),
    ),
  );
  // The runner's request hook refuses a model on the operator deny list.
  const denied = await run([process.execPath, LAUNCHER, 'run', '-m', DENIED, 'route denied']);
  // A hangup, as when the terminal or session that started it goes away, still stops the server and removes the state.
  const arrived = new Promise<void>((resolve) => (onStall = resolve));
  const hangup = Bun.spawn([process.execPath, LAUNCHER, 'run', '-m', MODEL + '#high', 'route stalled hangup'], {
    cwd: project,
    env: shell,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  await arrived;
  onStall = undefined;
  const during = fs.readdirSync(tmp);
  hangup.kill('SIGHUP');
  const hung = {
    code: await hangup.exited,
    stderr: await new Response(hangup.stderr).text(),
    during,
    after: fs.readdirSync(tmp),
  };
  sent.splice(0);
  console.log('HEADLESS ' + JSON.stringify({ argv: ['SIGHUP'], ...hung }));
  const untouched = files(inherited);
  const leftover = fs.readdirSync(tmp);
  const bare = await run([layout.executable, 'run', '--standalone', '-m', DENIED, 'route bare']);

  // The title request goes to the Go provider's small model; every request carries only the placeholder.
  const turn = {
    host: 'opencode.ai',
    route: '/inference/go/openai/v1/chat/completions',
    authorization: 'Bearer placeholder',
    model: 'deepseek-v4.1-flash',
    effort: 'high',
  };
  const keys = (out: { sent: Sent[] }) => [
    ...new Set(out.sent.map(({ host, authorization }) => host + ' ' + authorization)),
  ];
  expect(routed).toMatchObject({ code: 0, stdout: 'routed\n' });
  expect(routed.sent).toContainEqual(turn);
  expect(keys(routed)).toEqual(['opencode.ai Bearer placeholder']);
  expect(inProcess.code).toBe(0);
  expect(inProcess.seen.length).toBeGreaterThan(0);
  for (const { runner, tmp: shared } of inProcess.seen) {
    expect(runner).toEqual([]);
    expect(shared).toHaveLength(1);
  }
  expect(inProcess.after).toEqual({ runner: [], tmp: [] });
  expect(withheld.code).toBe(1);
  expect(withheld.stderr).toContain('the managed policy offers no provider "opencode"');
  expect(offered.code).toBe(0);
  expect(zenPrecheck).toMatchObject({ code: 2, stdout: '', sent: [] });
  expect(zenPrecheck.stderr).toContain('the managed policy offers no provider "opencode"');
  expect(hung.during).toHaveLength(1);
  expect(hung.after).toEqual([]);
  expect(hung.stderr).not.toContain('without confirming cleanup');
  expect(inProcess.sent).toContainEqual(turn);
  expect(keys(inProcess)).toEqual(['opencode.ai Bearer placeholder']);
  expect(zen.code).not.toBe(0);
  expect(zen.sent).toEqual([]);
  const listed = models.stdout.trim().split('\n');
  expect(models.code).toBe(0);
  expect(listed).toContain(MODEL);
  expect(new Set(listed.map((slug) => slug.slice(0, slug.indexOf('/'))))).toEqual(
    new Set(Object.keys(headless.providers)),
  );
  expect(agent.code).toBe(0);
  expect(
    agent.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter(({ type }) => type === 'text')
      .map(({ part }) => part.text),
  ).toEqual(['routed']);
  expect(available.code).toBe(0);
  expect(precheck).toMatchObject({ code: 0, stdout: 'routed\n' });
  expect(precheck.sent).toContainEqual(turn);
  expect(keys(precheck)).toEqual(['opencode.ai Bearer placeholder']);
  expect(stalled).toMatchObject({ code: 124, stdout: '\n' });
  expect(stalled.stderr).toContain('opencode exited 124');
  expect(stalled.stderr).not.toContain('without confirming cleanup');
  expect(unauthorized.code).not.toBe(0);
  expect(unauthorized.stdout).toBe('\n');
  expect(unauthorized.stderr).toContain('(HTTP 401)');
  expect(keys(unauthorized)).toEqual(['opencode.ai Bearer placeholder']);
  expect(stalled.sent).toContainEqual(turn);
  expect(refusals.map(({ code, stderr, sent }) => ({ code, stderr, sent }))).toEqual([
    { code: 2, stderr: 'opencode2-headless: this workgroup has no OpenCode key\n', sent: [] },
    { code: 2, stderr: expect.stringMatching(/^opencode2-headless: this is already a headless run inside/), sent: [] },
  ]);
  const deniedModel = DENIED.slice(DENIED.indexOf('/') + 1);
  expect(denied.code).not.toBe(0);
  expect(denied.stderr).toContain('on the operator deny list (fixture)');
  expect(denied.sent.filter(({ model }) => model === deniedModel)).toEqual([]);
  expect(untouched).toEqual(state);
  expect(leftover).toEqual([]);
  // A bare CLI in the same shell loses the runner plugin, which needs the lease's instruction handoff: the denied
  // model goes out, carrying the sign-in its new database imported from the inherited directory.
  expect(bare.sent).toContainEqual(
    expect.objectContaining({ model: deniedModel, authorization: 'Bearer stored-legacy' }),
  );
  expect(keys(bare)).toEqual(['opencode.ai Bearer stored-legacy']);
  expect(Object.keys(files(inherited))).toContain('opencode/opencode.db');
}

function refused() {
  allowSubprocess(['bun', 'bash']);
  const root = fs.mkdtempSync('/tmp/refused-');
  allowWritesTo(root);
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'gh'), GH_STUB, { mode: 0o755 });
  const env = {
    HOME: root,
    PATH: [bin, '/tools', path.dirname(layout.executable), '/usr/bin', '/bin'].join(':'),
    TMPDIR: root,
    NANOCLAW_OPENCODE2_MCP_TOOLS: '{}',
    NANOCLAW_OPENCODE2_POLICY_SHA256: process.env.OC2_HEADLESS_POLICY_SHA256!,
  };
  const available = spawnSync(process.execPath, [LAUNCHER, 'available'], { env, encoding: 'utf8', timeout: 30000 });
  const precheck = spawnSync('bash', [PRECHECK, '--pr', '1'], { cwd: root, env, encoding: 'utf8', timeout: 60000 });
  console.log('REFUSED ' + JSON.stringify({ available: available.stderr, precheck: precheck.stderr }));
  expect(available.status).toBe(1);
  expect(available.stderr).toContain(process.env.OC2_HEADLESS_MISSING!);
  expect(precheck).toMatchObject({ status: 2, stdout: '' });
  expect(precheck.stderr).toContain(process.env.OC2_HEADLESS_MISSING!);
}

function stage(root: string) {
  const image = imagePaths(root);
  const certificates = path.join(root, 'certificates');
  fs.mkdirSync(certificates);
  fixtureCertificates(certificates, ['opencode.ai']);
  const managed = path.join(root, 'managed');
  fs.mkdirSync(path.join(managed, 'xdg', 'opencode'), { recursive: true });
  const policy = JSON.stringify(headless) + '\n';
  fs.writeFileSync(path.join(managed, 'opencode.json'), policy);
  const app = path.dirname(path.dirname(layout.providers));
  const guard: [string, string] = [
    path.resolve(import.meta.dir, '__test-fixtures__/opencode2/guard-stand-in'),
    path.join(layout.bootstrap, layout.guard),
  ];
  const binds: [string, string][] = [
    [path.resolve(import.meta.dir, '..'), path.dirname(layout.providers)],
    [fs.realpathSync(path.resolve(import.meta.dir, '../../node_modules')), path.join(app, 'node_modules')],
    [managed, layout.managed],
    [certificates, '/tools/certs'],
    [path.resolve(import.meta.dir, '../../../skills/pr-review-loop/scripts'), path.dirname(PRECHECK)],
  ];
  const isolated = (
    scenario: string,
    mounts: [string, string][],
    timeout: number,
    env: Record<string, string> = {},
    state?: string,
  ) =>
    runIsolated(
      app,
      {
        OC2_HEADLESS_INNER: scenario,
        OC2_HEADLESS_POLICY_SHA256: createHash('sha256').update(policy).update('{}').digest('hex'),
        PATH: '/tools:/usr/bin:/bin',
        HOME: '/tmp',
        ...env,
      },
      mounts,
      ['test', '--preload', './src/test-hermeticity.ts', './src/providers/opencode2-headless-live-path.test.ts'],
      state,
      timeout,
    );
  return { image, guard, binds, isolated };
}

it('runs headless OpenCode 2 under the managed policy and fresh state, where a bare CLI keeps neither', async () => {
  if (process.env.OC2_HEADLESS_INNER === 'run') return exercise();
  if (process.env.OC2_HEADLESS_INNER) return;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc2-headless-'));
  allowWritesTo(root);
  allowSubprocess(['tar']);
  const central = denialProjection([{ slug: DENIED, reason: 'fixture' }]);
  try {
    const { image, guard, binds, isolated } = stage(root);
    const state = path.join(root, 'runner-state');
    fs.mkdirSync(state);
    isolated('run', [...image, ...binds, guard, [central.file, CENTRAL_DB]], 280000, {}, state);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(central.dir, { recursive: true, force: true });
  }
}, 300000);

it('says it cannot run where a run would fail first, and the pre-check refuses there with the reason', async () => {
  if (process.env.OC2_HEADLESS_INNER === 'refused') return refused();
  if (process.env.OC2_HEADLESS_INNER) return;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc2-headless-'));
  allowWritesTo(root);
  allowSubprocess(['tar']);
  try {
    const { image, guard, binds, isolated } = stage(root);
    const [executable] = image.filter(([, target]) => target === path.dirname(layout.executable));
    // An image built before the vendored catalog, and a container without bootstrap's guard.
    isolated('refused', [executable, ...binds, guard], 60000, { OC2_HEADLESS_MISSING: layout.catalog });
    isolated('refused', [...image, ...binds], 60000, {
      OC2_HEADLESS_MISSING: path.join(layout.bootstrap, layout.guard) + ' is not in this container',
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 120000);
