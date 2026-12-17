import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock log
// NOT spread: log.ts installs process-wide uncaughtException/unhandledRejection
// handlers (including process.exit(1)) at module scope — importOriginal() would
// install those in this test file's worker. Kept as a complete stub instead.
// (davekim917/nanoclaw#355 review thread)
vi.mock('./log.js', () => ({
  setLogScrubber: vi.fn(),
  log: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
  },
  isSurvivableIoError: vi.fn(() => false),
}));

// Mock child_process — store the mock fns so tests can configure them. The
// host-path helpers use the async argv form (`execFile`, `spawn`) so a container
// name never meets a shell; the offline helpers use the string form.
const mockExecSync = vi.fn();
const mockExecFileSync = vi.fn();
const mockExecFile = vi.fn();
const mockSpawn = vi.fn();
vi.mock('child_process', () => ({
  execSync: (...args: unknown[]) => mockExecSync(...args),
  execFileSync: (...args: unknown[]) => mockExecFileSync(...args),
  execFile: (...args: unknown[]) => mockExecFile(...args),
  spawn: (...args: unknown[]) => mockSpawn(...args),
}));

type ExecFileCallback = (err: Error | null, stdout: string, stderr: string) => void;

/** The next `execFile` call answers `stdout`, or fails with `err`. */
function execFileAnswers(answer: { stdout?: string; stderr?: string; err?: Error }): void {
  mockExecFile.mockImplementationOnce((_bin: string, _args: string[], _opts: unknown, cb: ExecFileCallback) => {
    queueMicrotask(() => cb(answer.err ?? null, answer.stdout ?? '', answer.stderr ?? ''));
  });
}

import {
  CONTAINER_RUNTIME_BIN,
  mountArgs,
  readonlyMountArgs,
  stopContainer,
  ensureContainerRuntimeRunning,
  cleanupOrphans,
  cleanupOrphansStrict,
  listInstallContainersWithScope,
  inspectContainerMounts,
  killContainerHard,
  runRuntime,
  runtimeShowsRunning,
  RUNTIME_QUERY_TIMEOUT_MS,
  RUNTIME_STOP_TIMEOUT_MS,
  waitForContainerExit,
} from './container-runtime.js';
import {
  CONTAINER_GROUP_LABEL_KEY,
  CONTAINER_INBOUND_MOUNT_LABEL_KEY,
  CONTAINER_INSTALL_LABEL,
  CONTAINER_SESSION_LABEL_KEY,
  CONTAINER_WORKGROUP_LABEL_KEY,
} from './config.js';
import { log } from './log.js';

beforeEach(() => {
  vi.clearAllMocks();
});

// --- Pure functions ---

describe('readonlyMountArgs', () => {
  it('returns -v flag with :ro suffix', () => {
    const args = readonlyMountArgs('/host/path', '/container/path');
    expect(args).toEqual(['-v', '/host/path:/container/path:ro']);
  });
});

describe('stopContainer', () => {
  it('calls docker stop for valid container names, bounded', async () => {
    execFileAnswers({});
    await stopContainer('nanoclaw-test-123');
    expect(mockExecFile).toHaveBeenCalledWith(
      CONTAINER_RUNTIME_BIN,
      ['stop', '-t', '1', 'nanoclaw-test-123'],
      expect.objectContaining({ timeout: RUNTIME_STOP_TIMEOUT_MS }),
      expect.any(Function),
    );
    expect(mockExecSync).not.toHaveBeenCalled();
  });

  it('a stop that fails outright rejects without escalating', async () => {
    execFileAnswers({ err: new Error('No such container') });
    await expect(stopContainer('nanoclaw-test-123')).rejects.toThrow('No such container');
    expect(mockExecFile).toHaveBeenCalledTimes(1);
  });

  it('rejects names with shell metacharacters', async () => {
    await expect(stopContainer('foo; rm -rf /')).rejects.toThrow('Invalid container name');
    await expect(stopContainer('foo$(whoami)')).rejects.toThrow('Invalid container name');
    await expect(stopContainer('foo`id`')).rejects.toThrow('Invalid container name');
    expect(mockExecFile).not.toHaveBeenCalled();
  });
});

// --- ensureContainerRuntimeRunning ---

describe('ensureContainerRuntimeRunning', () => {
  it('does nothing when runtime is already running', () => {
    mockExecSync.mockReturnValueOnce('');

    ensureContainerRuntimeRunning();

    expect(mockExecSync).toHaveBeenCalledTimes(1);
    expect(mockExecSync).toHaveBeenCalledWith(`${CONTAINER_RUNTIME_BIN} info`, {
      stdio: 'pipe',
      timeout: 10000,
    });
    expect(log.debug).toHaveBeenCalledWith('Container runtime already running');
  });

  it('throws when docker info fails', () => {
    mockExecSync.mockImplementationOnce(() => {
      throw new Error('Cannot connect to the Docker daemon');
    });

    expect(() => ensureContainerRuntimeRunning()).toThrow('Container runtime is required but failed to start');
    expect(log.error).toHaveBeenCalled();
  });
});

// --- cleanupOrphans ---

describe('cleanupOrphans', () => {
  it('filters ps by the install label so peers are not reaped', () => {
    mockExecSync.mockReturnValueOnce('');

    cleanupOrphans();

    expect(mockExecSync).toHaveBeenCalledWith(
      `${CONTAINER_RUNTIME_BIN} ps --filter label=${CONTAINER_INSTALL_LABEL} --format '{{.Names}}'`,
      expect.any(Object),
    );
  });

  it('stops orphaned nanoclaw containers', () => {
    // docker ps returns container names, one per line
    mockExecSync.mockReturnValueOnce('nanoclaw-group1-111\nnanoclaw-group2-222\n');
    // stop calls succeed
    mockExecSync.mockReturnValue('');

    cleanupOrphans();

    // ps + 2 stop calls
    expect(mockExecSync).toHaveBeenCalledTimes(3);
    expect(mockExecSync).toHaveBeenNthCalledWith(2, `${CONTAINER_RUNTIME_BIN} stop -t 1 nanoclaw-group1-111`, {
      stdio: 'pipe',
    });
    expect(mockExecSync).toHaveBeenNthCalledWith(3, `${CONTAINER_RUNTIME_BIN} stop -t 1 nanoclaw-group2-222`, {
      stdio: 'pipe',
    });
    expect(log.info).toHaveBeenCalledWith('Stopped orphaned containers', {
      count: 2,
      names: ['nanoclaw-group1-111', 'nanoclaw-group2-222'],
    });
  });

  it('does nothing when no orphans exist', () => {
    mockExecSync.mockReturnValueOnce('');

    cleanupOrphans();

    expect(mockExecSync).toHaveBeenCalledTimes(1);
    expect(log.info).not.toHaveBeenCalled();
  });

  it('warns and continues when ps fails', () => {
    mockExecSync.mockImplementationOnce(() => {
      throw new Error('docker not available');
    });

    cleanupOrphans(); // should not throw

    expect(log.warn).toHaveBeenCalledWith(
      'Failed to clean up orphaned containers',
      expect.objectContaining({ err: expect.any(Error) }),
    );
  });

  it('continues stopping remaining containers when one stop fails', () => {
    mockExecSync.mockReturnValueOnce('nanoclaw-a-1\nnanoclaw-b-2\n');
    // First stop fails
    mockExecSync.mockImplementationOnce(() => {
      throw new Error('already stopped');
    });
    // Second stop succeeds
    mockExecSync.mockReturnValueOnce('');

    cleanupOrphans(); // should not throw

    expect(mockExecSync).toHaveBeenCalledTimes(3);
    expect(log.info).toHaveBeenCalledWith('Stopped orphaned containers', {
      count: 2,
      names: ['nanoclaw-a-1', 'nanoclaw-b-2'],
    });
  });
});

describe('cleanupOrphansStrict', () => {
  it('test_startup_refuses_cutover_when_orphan_absence_is_unproved', () => {
    mockExecSync.mockImplementationOnce(() => {
      throw new Error('runtime listing failed');
    });

    expect(() => cleanupOrphansStrict()).toThrow(/prove install-scoped container absence/);
    expect(mockExecSync).toHaveBeenCalledTimes(1);
  });

  it('stops install-scoped containers and proves the postcondition with a second listing', () => {
    mockExecSync.mockReturnValueOnce('nanoclaw-a-1\n').mockReturnValueOnce('').mockReturnValueOnce('');

    expect(cleanupOrphansStrict()).toEqual(['nanoclaw-a-1']);
    expect(mockExecSync).toHaveBeenCalledTimes(3);
    expect(mockExecSync).toHaveBeenNthCalledWith(2, `${CONTAINER_RUNTIME_BIN} stop -t 1 nanoclaw-a-1`, {
      stdio: 'pipe',
    });
  });

  it('throws when an install-scoped container remains after cleanup', () => {
    mockExecSync.mockReturnValueOnce('nanoclaw-a-1\n').mockReturnValueOnce('').mockReturnValueOnce('nanoclaw-a-1\n');

    expect(() => cleanupOrphansStrict()).toThrow(/still running/);
  });
});

/** The next `execFile` runs a real child, with the options it was given, that prints about 1.5 MiB of inspect JSON. */
async function nextCallPrintsAgentInspect(): Promise<void> {
  const { execFile } = await vi.importActual<typeof import('child_process')>('child_process');
  // Twenty containers of three hundred mounts each, as agent containers carry.
  const print =
    "const m = { Type: 'bind', Source: '/host/' + 'x'.repeat(200), Destination: '/d' };" +
    "process.stdout.write(JSON.stringify(Array.from({ length: 20 }, (_, i) => ({ Name: '/nc-' + i, Mounts: Array(300).fill(m) }))));";
  mockExecFile.mockImplementationOnce((_bin: string, _args: string[], opts: object, cb: ExecFileCallback) =>
    execFile(process.execPath, ['-e', print], { ...opts, env: {} }, cb),
  );
}

describe('inspectContainerMounts', () => {
  it("reads each container's structured mount records by name", async () => {
    execFileAnswers({
      stdout: JSON.stringify([
        { Name: '/nc-a', Mounts: [{ Type: 'bind', Source: '/host/a,b', Destination: '/workspace' }] },
        { Name: '/nc-b' },
      ]),
    });
    const mounts = await inspectContainerMounts(['nc-a', 'nc-b']);
    expect([...mounts.entries()]).toEqual([
      ['nc-a', [{ type: 'bind', source: '/host/a,b', destination: '/workspace' }]],
    ]);
    const [, args] = mockExecFile.mock.calls[0] as [string, string[]];
    expect(args).toEqual(['inspect', 'nc-a', 'nc-b']);
  });

  it("reads an inspect that prints more than a child process may by Node's default", async () => {
    await nextCallPrintsAgentInspect();
    const mounts = await inspectContainerMounts(Array.from({ length: 20 }, (_, i) => `nc-${i}`));
    expect(mounts.size).toBe(20);
    expect(mounts.get('nc-19')).toHaveLength(300);
  });

  it("leaves every other runtime call at Node's default output limit", async () => {
    await nextCallPrintsAgentInspect();
    await expect(runRuntime(['inspect', 'nc-0'], 10_000)).rejects.toMatchObject({
      code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
    });
  });

  const exit = (code: number) => Object.assign(new Error('Command failed: docker inspect'), { code });
  const FOUND = JSON.stringify([
    { Name: '/nc-a', Mounts: [{ Type: 'bind', Source: '/host/a', Destination: '/workspace' }] },
  ]);

  it.each([
    ['error: no such object: nc-gone\n', FOUND, ['nc-a']],
    ['Error: No such object: nc-gone\n', FOUND, ['nc-a']],
    ['Error: No such container: nc-gone\n', FOUND, ['nc-a']],
    ['error: no such object: nc-a\nerror: no such object: nc-gone\n', '[]\n', []],
  ])('leaves out a container that exited before the inspect and keeps the rest: %j', async (stderr, stdout, found) => {
    execFileAnswers({ err: exit(1), stdout, stderr });
    const mounts = await inspectContainerMounts(['nc-a', 'nc-gone']);
    expect([...mounts.keys()]).toEqual(found);
  });

  it.each([
    ['the daemon is down', exit(1), '[]\n', 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock.\n'],
    ['a missing name beside another failure', exit(1), FOUND, 'error: no such object: nc-gone\nerror: i/o timeout\n'],
    ['a missing name nobody asked for', exit(1), FOUND, 'error: no such object: nc-other\n'],
    ['no reason given', exit(1), FOUND, ''],
    [
      'no reason given though every record was printed',
      exit(1),
      JSON.stringify([
        { Name: '/nc-a', Mounts: [] },
        { Name: '/nc-gone', Mounts: [] },
      ]),
      '\n',
    ],
    ['a name neither found nor reported missing', exit(1), '[]', 'error: no such object: nc-gone\n'],
    ['another exit code', exit(125), FOUND, 'error: no such object: nc-gone\n'],
    ['unparseable output', exit(1), '[{"Name":', 'error: no such object: nc-gone\n'],
    ['output that is not a list', exit(1), '{}', 'error: no such object: nc-gone\n'],
    [
      'a timeout',
      Object.assign(new Error('killed'), { killed: true, code: null }),
      FOUND,
      'error: no such object: nc-gone\n',
    ],
  ])('rejects when the read itself failed: %s', async (_name, err, stdout, stderr) => {
    execFileAnswers({ err, stdout, stderr });
    await expect(inspectContainerMounts(['nc-a', 'nc-gone'])).rejects.toThrow('runtime inspect failed');
  });
});

describe('listInstallContainersWithScope', () => {
  it('reads the three scope labels and the inbound-mount stamp beside the name', async () => {
    execFileAnswers({ stdout: 'nanoclaw-v2-a-1\twg-a\tsess-a\tgrp-a\t1\n' });

    expect(await listInstallContainersWithScope()).toEqual([
      { name: 'nanoclaw-v2-a-1', workgroupId: 'wg-a', sessionId: 'sess-a', groupId: 'grp-a', inboundMount: true },
    ]);
    const [bin, args] = mockExecFile.mock.calls[0] as [string, string[]];
    expect(bin).toBe(CONTAINER_RUNTIME_BIN);
    expect(args.slice(0, 3)).toEqual(['ps', '--filter', `label=${CONTAINER_INSTALL_LABEL}`]);
    for (const key of [
      CONTAINER_WORKGROUP_LABEL_KEY,
      CONTAINER_SESSION_LABEL_KEY,
      CONTAINER_GROUP_LABEL_KEY,
      CONTAINER_INBOUND_MOUNT_LABEL_KEY,
    ]) {
      expect(args.at(-1)).toContain(`{{.Label "${key}"}}`);
    }
    expect(mockExecFile).toHaveBeenCalledTimes(1);
    expect(mockExecSync).not.toHaveBeenCalled();
  });

  it('reads a missing label as null — unknown scope, never an empty string', async () => {
    // Divergence 7: every container spawned before the labels shipped looks
    // like this, and the boot door must treat it as unknown scope.
    execFileAnswers({ stdout: 'nanoclaw-v2-legacy-1\t\t\t\t\n' });

    expect(await listInstallContainersWithScope()).toEqual([
      { name: 'nanoclaw-v2-legacy-1', workgroupId: null, sessionId: null, groupId: null, inboundMount: false },
    ]);
  });

  it('returns an empty inventory for an empty listing', async () => {
    execFileAnswers({ stdout: '\n' });
    expect(await listInstallContainersWithScope()).toEqual([]);
  });

  it('fails closed when the runtime listing fails', async () => {
    execFileAnswers({ err: new Error('runtime listing failed') });

    await expect(listInstallContainersWithScope()).rejects.toThrow(/prove install-scoped container absence/);
  });
});

// --- adoption helpers (seam 4 series E) ---

describe('runtimeShowsRunning', () => {
  it('is true only for an exact-name match', async () => {
    // The runtime's `name=` filter is a substring match, so a listing for
    // `nanoclaw-v2-a-1` can carry `nanoclaw-v2-a-10` too.
    execFileAnswers({ stdout: 'nanoclaw-v2-a-10\nnanoclaw-v2-a-1\n' });
    expect(await runtimeShowsRunning('nanoclaw-v2-a-1')).toBe(true);

    execFileAnswers({ stdout: 'nanoclaw-v2-a-10\n' });
    expect(await runtimeShowsRunning('nanoclaw-v2-a-1')).toBe(false);

    execFileAnswers({ stdout: '' });
    expect(await runtimeShowsRunning('nanoclaw-v2-a-1')).toBe(false);

    expect(mockExecFile).toHaveBeenCalledWith(
      CONTAINER_RUNTIME_BIN,
      [
        'ps',
        '--filter',
        `label=${CONTAINER_INSTALL_LABEL}`,
        '--filter',
        'name=nanoclaw-v2-a-1',
        '--format',
        '{{.Names}}',
      ],
      expect.objectContaining({ encoding: 'utf-8', timeout: RUNTIME_QUERY_TIMEOUT_MS }),
      expect.any(Function),
    );
    expect(mockExecSync).not.toHaveBeenCalled();
    expect(mockExecFileSync).not.toHaveBeenCalled();
  });

  it('a listing failure rejects (not false)', async () => {
    execFileAnswers({ err: new Error('Cannot connect to the Docker daemon') });
    // "Cannot prove absence" is never "absent": the caller picks its closed side.
    await expect(runtimeShowsRunning('nanoclaw-v2-a-1')).rejects.toThrow('Cannot connect to the Docker daemon');
  });

  it('an invalid name is refused before any subprocess', async () => {
    await expect(runtimeShowsRunning('foo; rm -rf /')).rejects.toThrow('Invalid container name');
    await expect(runtimeShowsRunning('')).rejects.toThrow('Invalid container name');
    expect(mockExecFile).not.toHaveBeenCalled();
    expect(mockSpawn).not.toHaveBeenCalled();
  });
});

describe('waitForContainerExit', () => {
  it('spawns `docker wait <name>` with argv, no shell', () => {
    const child = { pid: 4242 };
    mockSpawn.mockReturnValueOnce(child);

    expect(waitForContainerExit('nanoclaw-v2-a-1')).toBe(child);

    expect(mockSpawn).toHaveBeenCalledTimes(1);
    const [bin, args, options] = mockSpawn.mock.calls[0] as [string, string[], { shell?: unknown; stdio: unknown }];
    expect(bin).toBe(CONTAINER_RUNTIME_BIN);
    expect(args).toEqual(['wait', 'nanoclaw-v2-a-1']);
    expect(options.shell).toBeUndefined();
    expect(options.stdio).toEqual(['ignore', 'pipe', 'pipe']);
    expect(mockExecSync).not.toHaveBeenCalled();
  });

  it('an invalid name is refused before any subprocess', () => {
    expect(() => waitForContainerExit('foo$(whoami)')).toThrow('Invalid container name');
    expect(mockSpawn).not.toHaveBeenCalled();
  });
});

describe('killContainerHard', () => {
  it('issues `docker kill <name>` with argv, bounded', async () => {
    execFileAnswers({});
    await killContainerHard('nanoclaw-v2-a-1');
    expect(mockExecFile).toHaveBeenCalledWith(
      CONTAINER_RUNTIME_BIN,
      ['kill', 'nanoclaw-v2-a-1'],
      expect.objectContaining({ timeout: RUNTIME_QUERY_TIMEOUT_MS }),
      expect.any(Function),
    );
  });

  it('an invalid name is refused before any subprocess', async () => {
    await expect(killContainerHard('foo`id`')).rejects.toThrow('Invalid container name');
    expect(mockExecFile).not.toHaveBeenCalled();
  });
});

describe('mountArgs', () => {
  it('quotes a must-exist bind as the CLI reads --mount, one CSV record', () => {
    expect(mountArgs({ hostPath: '/data/a,"b', containerPath: '/x', readonly: true, mustExist: true })).toEqual([
      '--mount',
      'type=bind,"source=/data/a,""b",target=/x,readonly',
    ]);
    expect(mountArgs({ hostPath: '/data/line\nbreak', containerPath: '/x', readonly: false, mustExist: true })).toEqual(
      ['--mount', 'type=bind,"source=/data/line\nbreak",target=/x'],
    );
  });
});
