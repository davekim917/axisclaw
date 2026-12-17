import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({ calls: [] as string[][], timeout: false, failWith: null as Error | null }));
vi.mock('./container-runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./container-runtime.js')>()),
  runRuntime: async (args: string[]) => {
    runtime.calls.push(args);
    if (args[0] === 'run' && runtime.failWith) throw runtime.failWith;
    if (args[0] === 'run' && runtime.timeout) {
      const { RuntimeCallTimeoutError } = await import('./container-runtime.js');
      throw new RuntimeCallTimeoutError(args, 1_000);
    }
    return 'out';
  },
}));

import { provenBindSource, runSandbox, sandboxRunArgs, type SandboxRun } from './git-sandbox.js';

let root: string;
const run = (over: Partial<SandboxRun> = {}): SandboxRun => ({
  name: 'nanoclaw-git-sandbox-test',
  image: 'example-agent-image:latest',
  mounts: [{ source: '/srv/repo', target: '/srv/repo', readonly: false }],
  entrypoint: 'sh',
  argv: ['-c', 'true'],
  timeoutMs: 1_000,
  memory: '1g',
  pids: 64,
  cpus: '1',
  ...over,
});

beforeEach(() => {
  runtime.calls = [];
  runtime.timeout = false;
  runtime.failWith = null;
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-sandbox-')));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('sandboxRunArgs', () => {
  it('starts with no network, a read-only root, no capabilities and the host uid, mounting only what it is given', () => {
    expect(sandboxRunArgs(run({ env: { HOME: '/tmp' } }), 1001, 1001)).toEqual([
      'run',
      '--rm',
      '--name',
      'nanoclaw-git-sandbox-test',
      '--pull',
      'never',
      '--network',
      'none',
      '--read-only',
      '--tmpfs',
      '/tmp:rw,nosuid,nodev,size=2g,mode=1777',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--memory',
      '1g',
      '--pids-limit',
      '64',
      '--cpus',
      '1',
      '--user',
      '1001:1001',
      '--env',
      'HOME=/tmp',
      '--mount',
      'type=bind,source=/srv/repo,target=/srv/repo',
      '--entrypoint',
      'sh',
      'example-agent-image:latest',
      '-c',
      'true',
    ]);
  });

  it.each(['/srv/a,b', 'relative/path'])('refuses a mount path docker could misread: %s', (bad) => {
    expect(() => sandboxRunArgs(run({ mounts: [{ source: bad, target: '/x', readonly: true }] }), 1, 1)).toThrow(
      /Unusable sandbox mount path/,
    );
  });
});

describe('provenBindSource', () => {
  it('refuses a source reached through a link', () => {
    fs.mkdirSync(path.join(root, 'real'));
    fs.symlinkSync(path.join(root, 'real'), path.join(root, 'linked'));
    expect(() => provenBindSource(root, 'linked')).toThrow(/symlink/);
  });

  it('returns the real path of a link-free source', () => {
    fs.mkdirSync(path.join(root, 'a', 'b'), { recursive: true });
    expect(provenBindSource(root, 'a', 'b')).toBe(path.join(root, 'a', 'b'));
  });
});

describe('runSandbox', () => {
  it('removes a leftover container of the same name first, then returns the run output', async () => {
    await expect(runSandbox(run())).resolves.toBe('out');
    expect(runtime.calls[0]).toEqual(['rm', '-f', 'nanoclaw-git-sandbox-test']);
    expect(runtime.calls[1]![0]).toBe('run');
  });

  it('removes a container left by any failed run, not only a timed-out one', async () => {
    runtime.timeout = false;
    runtime.failWith = new Error('stdout maxBuffer length exceeded');
    await expect(runSandbox(run())).rejects.toThrow(/maxBuffer/);
    expect(runtime.calls.at(-1)).toEqual(['rm', '-f', 'nanoclaw-git-sandbox-test']);
  });

  it('removes a timed-out container and rethrows the timeout', async () => {
    runtime.timeout = true;
    await expect(runSandbox(run())).rejects.toThrow(/timed out/);
    expect(runtime.calls.at(-1)).toEqual(['rm', '-f', 'nanoclaw-git-sandbox-test']);
  });
});
