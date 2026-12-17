import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { TEST_ROOT } = vi.hoisted(() => ({ TEST_ROOT: uniqueTmpRoot('legacy-session-creds') }));

vi.mock('./config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./config.js')>()),
  DATA_DIR: `${TEST_ROOT}/data`,
}));

const runtime = vi.hoisted(() => ({
  calls: [] as string[][],
  gate: null as Promise<void> | null,
  runTimesOut: false,
  cleanupFails: false,
}));
vi.mock('./container-runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./container-runtime.js')>()),
  runRuntime: async (args: string[]) => {
    runtime.calls.push(args);
    if (args[0] !== 'run') {
      if (runtime.cleanupFails && runtime.calls.length > 1) throw new Error('Cannot connect to the Docker daemon');
      return '';
    }
    if (runtime.gate) await runtime.gate;
    if (runtime.runTimesOut) {
      const { RuntimeCallTimeoutError } = await import('./container-runtime.js');
      throw new RuntimeCallTimeoutError(args, 60_000);
    }
    return '';
  },
}));

import { retireLegacySessionCreds } from './legacy-session-creds.js';

const sessions = path.join(TEST_ROOT, 'data', 'v2-sessions');

function legacySession(group: string, id: string): string {
  const dir = path.join(sessions, group, id);
  fs.mkdirSync(path.join(dir, 'creds', 'aws'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.host'));
  return dir;
}

beforeEach(() => {
  runtime.calls = [];
  runtime.gate = null;
  runtime.runTimesOut = false;
  runtime.cleanupFails = false;
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  fs.mkdirSync(sessions, { recursive: true });
});

afterEach(() => {
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
});

describe('retireLegacySessionCreds', () => {
  it('runs one disposable container whose only mount is the session dir, with no network, capabilities or labels', async () => {
    const dir = legacySession('ag-1', 'sess-1');

    await retireLegacySessionCreds(dir, 'example-agent-image:latest');

    const uid = process.getuid!();
    const gid = process.getgid!();
    expect(runtime.calls).toEqual([
      ['rm', '-f', 'nanoclaw-legacy-creds-sess-1'],
      [
        'run',
        '--rm',
        '--name',
        'nanoclaw-legacy-creds-sess-1',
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
        '64m',
        '--pids-limit',
        '32',
        '--cpus',
        '0.5',
        '--user',
        `${uid}:${gid}`,
        '--mount',
        `type=bind,source=${fs.realpathSync(dir)},target=/workspace`,
        '--mount',
        `type=bind,source=${fs.realpathSync(dir)}/.host,target=/workspace/.host,readonly`,
        '--entrypoint',
        '/bin/sh',
        'example-agent-image:latest',
        '-c',
        '[ -L /workspace/creds ] && exit 0; if [ -d /workspace/creds ] && [ ! -x /workspace/creds ]; then echo "creds is not searchable" >&2; exit 1; fi; rc=0; for kind in google-calendar-mcp gws-accounts google-workspace-mcp-credentials snowflake aws gcloud-keys dbt; do p="/workspace/creds/$kind"; if [ -d "$p" ] && [ ! -L "$p" ]; then rm -rf -- "$p"; if [ -e "$p" ]; then rc=1; fi; fi; done; rmdir /workspace/creds 2>/dev/null; exit $rc',
      ],
    ]);
  });

  it('starts nothing for a session with no creds entry', async () => {
    const dir = path.join(sessions, 'ag-1', 'sess-clean');
    fs.mkdirSync(path.join(dir, '.host'), { recursive: true });

    await retireLegacySessionCreds(dir, 'example-agent-image:latest');

    expect(runtime.calls).toEqual([]);
  });

  it('refuses a bind source reached through a link and starts nothing', async () => {
    const real = path.join(TEST_ROOT, 'elsewhere');
    fs.mkdirSync(path.join(real, 'sess-1', 'creds', 'aws'), { recursive: true });
    fs.symlinkSync(real, path.join(sessions, 'ag-linked'));

    await expect(
      retireLegacySessionCreds(path.join(sessions, 'ag-linked', 'sess-1'), 'example-agent-image:latest'),
    ).rejects.toThrow(
      `Unsafe directory chain: ${path.join(fs.realpathSync(sessions), 'ag-linked')} is a symlink to ${real}`,
    );
    expect(runtime.calls).toEqual([]);
  });

  it('starts one run per session at a time', async () => {
    const dir = legacySession('ag-1', 'sess-busy');
    let release!: () => void;
    runtime.gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const first = retireLegacySessionCreds(dir, 'example-agent-image:latest');
    await retireLegacySessionCreds(dir, 'example-agent-image:latest');
    release();
    await first;

    expect(runtime.calls.filter((args) => args[0] === 'run')).toHaveLength(1);
  });

  it.each([
    ['succeeds', false],
    ['fails', true],
  ])(
    'removes the named helper when the docker client times out, and reports the timeout when that removal %s',
    async (_label, cleanupFails) => {
      const dir = legacySession('ag-1', 'sess-slow');
      runtime.runTimesOut = true;
      runtime.cleanupFails = cleanupFails;

      await expect(retireLegacySessionCreds(dir, 'example-agent-image:latest')).rejects.toThrow(
        'timed out after 60000ms',
      );

      expect(runtime.calls.map((args) => args.slice(0, 3))).toEqual([
        ['rm', '-f', 'nanoclaw-legacy-creds-sess-slow'],
        ['run', '--rm', '--name'],
        ['rm', '-f', 'nanoclaw-legacy-creds-sess-slow'],
      ]);
    },
  );
});
