import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({
  calls: [] as string[][],
  stdout: '',
  fail: null as Error | null,
  request: null as string | null,
}));
vi.mock('./container-runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./container-runtime.js')>()),
  runRuntime: async (args: string[]) => {
    runtime.calls.push(args);
    if (args[0] !== 'run') return '';
    if (runtime.fail) throw runtime.fail;
    const requestMount = args.find((arg) => arg.includes('target=/opt/nanoclaw-request'));
    const requestDir = requestMount && /source=([^,]+)/.exec(requestMount)![1]!;
    runtime.request = requestDir ? fs.readFileSync(path.join(requestDir, 'request.json'), 'utf8') : null;
    return runtime.stdout;
  },
}));

import { openCheckoutProofs, proveCheckoutInSandbox } from './checkout-proof-worker.js';

let root: string;
let data: string;
let checkout: string;
const request = () => ({ path: checkout, shape: 'clone' as const, inheritedTags: null, liveTopic: true });
const runs = () => runtime.calls.filter((args) => args[0] === 'run');

beforeEach(() => {
  runtime.calls = [];
  runtime.stdout = 'RESULT {"ok":false,"reason":"dirty"}\n';
  runtime.fail = null;
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-proof-sandbox-')));
  data = path.join(root, 'data');
  checkout = path.join(data, 'v2-topics', 'wg', 'topic', 'worktrees', 'app');
  fs.mkdirSync(checkout, { recursive: true });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('proveCheckoutInSandbox', () => {
  it('proves in one sandbox whose only data mount is the checkout, read-only', async () => {
    await proveCheckoutInSandbox(request(), [data], 'example-agent-image:latest');

    expect(runs()).toHaveLength(1);
    const run = runs()[0]!;
    expect(run).toEqual(expect.arrayContaining(['--network', 'none', '--read-only', '--cap-drop', 'ALL']));
    expect(run.slice(run.indexOf('--entrypoint') + 1, run.indexOf('--entrypoint') + 3)).toEqual([
      'bun',
      'example-agent-image:latest',
    ]);
    const mounts = run.filter((arg) => arg.startsWith('type=bind,'));
    expect(mounts.filter((mount) => !mount.endsWith(',readonly'))).toEqual([]);
    expect(mounts.filter((mount) => mount.includes(root))).toEqual([
      `type=bind,source=${checkout},target=${checkout},readonly`,
    ]);
    expect(mounts.map((mount) => /target=([^,]+)/.exec(mount)![1])).toEqual([
      '/opt/nanoclaw/src',
      '/opt/nanoclaw/node_modules',
      '/opt/nanoclaw-request',
      checkout,
    ]);
    expect(run.at(-1)).toBe('/opt/nanoclaw/src/checkout-proof-sandbox-entry.ts');
  });

  it('hands over the request, inherited tags included, as a mounted file however large, and removes it after', async () => {
    const tags = new Map(Array.from({ length: 4_000 }, (_, i) => [`refs/tags/release-${i}`, 'f'.repeat(40)] as const));

    await proveCheckoutInSandbox({ ...request(), inheritedTags: tags }, [data]);

    const sent = JSON.parse(runtime.request!) as {
      path: string;
      inheritedTags: Array<[string, string]>;
      liveTopic: boolean;
    };
    expect(runtime.request!.length).toBeGreaterThan(128 * 1024);
    expect(sent).toEqual({ path: checkout, shape: 'clone', inheritedTags: [...tags], liveTopic: true });
    const requestDir = /source=([^,]+)/.exec(
      runs()[0]!.find((arg) => arg.includes('target=/opt/nanoclaw-request'))!,
    )![1]!;
    expect(fs.existsSync(requestDir)).toBe(false);
  });

  it('returns the proof the sandbox printed last', async () => {
    runtime.stdout = 'noise\nRESULT {"ok":true,"reason":"clean-and-pushed"}\n';
    expect(await proveCheckoutInSandbox(request(), [data])).toEqual({ ok: true, reason: 'clean-and-pushed' });

    runtime.stdout = 'RESULT {"ok":false,"reason":"ignored-files","path":"dist/out"}\n';
    expect(await proveCheckoutInSandbox(request(), [data])).toEqual({
      ok: false,
      reason: 'ignored-files',
      path: 'dist/out',
    });
  });

  it.each([
    ['a sandbox that cannot run', () => (runtime.fail = new Error('Unable to find image locally'))],
    ['no result line', () => (runtime.stdout = 'nothing\n')],
    ['a malformed result', () => (runtime.stdout = 'RESULT {"ok":"yes","reason":"clean-and-pushed"}\n')],
  ])('keeps the checkout on %s', async (_label, arrange) => {
    arrange();
    expect(await proveCheckoutInSandbox(request(), [data])).toEqual({ ok: false, reason: 'proof-sandbox-failed' });
  });

  it('refuses a checkout outside the data and groups roots without starting a sandbox', async () => {
    const elsewhere = path.join(root, 'elsewhere');
    fs.mkdirSync(elsewhere);
    expect(await proveCheckoutInSandbox({ ...request(), path: elsewhere }, [data])).toEqual({
      ok: false,
      reason: 'proof-path-outside-roots',
    });
    expect(runtime.calls).toEqual([]);
  });

  it('refuses a checkout reached through a link without starting a sandbox', async () => {
    fs.symlinkSync(path.join(data, 'v2-topics', 'wg'), path.join(data, 'v2-topics', 'wg-link'));
    const viaLink = path.join(data, 'v2-topics', 'wg-link', 'topic', 'worktrees', 'app');
    expect(await proveCheckoutInSandbox({ ...request(), path: viaLink }, [data])).toEqual({
      ok: false,
      reason: 'proof-sandbox-failed',
    });
    expect(runs()).toEqual([]);
  });

  it('runs no Git on the host: a program the checkout configures never starts there', async () => {
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args], { cwd: checkout });
    git('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(checkout, 'app.txt'), 'one\n');
    git('add', '-A');
    git('commit', '-qm', 'one');
    const marker = path.join(root, 'ran-on-host');
    const payload = path.join(root, 'payload.sh');
    fs.writeFileSync(payload, `#!/bin/sh\ntouch '${marker}'\ncat\n`, { mode: 0o755 });
    git('config', 'core.fsmonitor', payload);
    git('config', 'extensions.worktreeConfig', 'true');
    git('config', 'core.repositoryformatversion', '1');
    fs.writeFileSync(path.join(checkout, '.git', 'config.worktree'), `[filter "planted"]\n\tclean = ${payload}\n`);
    fs.writeFileSync(path.join(checkout, '.git', 'info', 'attributes'), '* filter=planted\n');
    const later = new Date(Date.now() + 5_000);
    fs.utimesSync(path.join(checkout, 'app.txt'), later, later);
    runtime.stdout = 'RESULT {"ok":true,"reason":"clean-and-pushed"}\n';

    await proveCheckoutInSandbox(request(), [data]);

    expect(fs.existsSync(marker)).toBe(false);
  });
});

describe('openCheckoutProofs', () => {
  it('refuses every proof once the pass closes it', async () => {
    const prove = vi.fn(async () => ({ ok: true, reason: 'clean-and-pushed' }));
    const proofs = openCheckoutProofs(prove);
    proofs.close();

    expect(await proofs.prove(request())).toEqual({ ok: false, reason: 'proofs-closed' });
    expect(prove).not.toHaveBeenCalled();
  });
});
