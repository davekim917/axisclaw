import { type ChildProcess, spawn, spawnSync, type SpawnSyncOptionsWithStringEncoding } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { allowSubprocess, enforceHermeticity } from '../src/test-hermeticity.js';
import { scaledTimeout } from '../src/test-timeout-scale.js';

allowSubprocess(['bash', 'git', 'env']);
enforceHermeticity();

/**
 * scripts/test-safe.sh, the one way to run vitest on a host that also runs production. vitest
 * and pnpm are faked: each fake records its argv, its niceness and IO class, and when it ran,
 * so the tests see exactly what the wrapper started and under which priority and lock.
 */

const SCRIPT = path.resolve('scripts/test-safe.sh');

// A synchronous child blocks the worker, so neither the test timeout nor afterEach can stop it.
// Setup git reads no system or user config, runs no hooks and signs nothing, so it starts no other process.
function setupGit(args: string[], extraEnv: Record<string, string> = {}) {
  return spawnBounded(
    'git',
    ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'maintenance.auto=false', ...args],
    {
      env: {
        PATH: process.env.PATH ?? '',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        ...extraEnv,
      },
    },
  );
}

function spawnBounded(command: string, args: string[], options: Omit<SpawnSyncOptionsWithStringEncoding, 'encoding'>) {
  const result = spawnSync(command, args, { ...options, encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL' });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') {
    throw new Error(`${command} ${args.join(' ')} ran past 10 s`);
  }
  return result;
}
const roots: string[] = [];
// Every child a test spawns, and how to let it finish early, so afterEach reaps them before it removes a sandbox,
// even when the test failed or timed out.
const children: { child: ChildProcess }[] = [];
const releases: (() => void)[] = [];

function track(child: ChildProcess): Promise<number | null> {
  const closed = new Promise<number | null>((resolve) => child.on('close', resolve));
  children.push({ child });
  return closed;
}

// `vitest list --filesOnly` prints the FAKE_TESTS paths that contain a filter (all of them with none), or
// FAKE_CHANGED under --changed: vitest's own answers, so the wrapper's handling of them is what a test sees.
const FAKE = `#!/usr/bin/env bash
if [ "$1" = list ]; then rec="$RECORD_DIR/list-$$"; else rec="$RECORD_DIR/$(basename "$0")-$$"; fi
{
  echo "start $(date +%s%N)"
  echo "nice $(nice)"
  echo "io $(ionice -p $$)"
  [ -z "\${MEMORY_SCOPE_ROOT:-}" ] || echo "cgroup $(cat "$MEMORY_SCOPE_ROOT/proc/self/cgroup")"
  printf 'arg %s\\n' "$@"
} >"$rec"
if [ "$1" = list ]; then
  filters=()
  changed=
  for a in "\${@:2}"; do
    case "$a" in
      --changed*) changed=1 ;;
      -*) ;;
      *) filters+=("$a") ;;
    esac
  done
  if [ -n "$changed" ]; then
    printf '%b' "\${FAKE_CHANGED:-}"
  else
    printf '%b\\n' "\${FAKE_TESTS:-src/a.test.ts}" | while IFS= read -r t; do
      [ -n "$t" ] || continue
      if [ "\${#filters[@]}" -eq 0 ]; then echo "$t"; continue; fi
      for f in "\${filters[@]}"; do [[ "$t" == *"$f"* ]] && { echo "$t"; break; }; done
    done
  fi
else
  sleep "\${FAKE_SLEEP:-0}"
fi
echo "end $(date +%s%N)" >>"$rec"
[ "$1" = list ] || exit "\${FAKE_RUN_EXIT:-0}"
`;

function sandbox(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-safe-'));
  roots.push(root);
  setupGit(['init', '-q', root], { HOME: root });
  for (const dir of ['node_modules/.bin', 'bin', 'records']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  for (const fake of ['node_modules/.bin/vitest', 'bin/pnpm']) {
    fs.writeFileSync(path.join(root, fake), FAKE, { mode: 0o755 });
  }
  return root;
}

function env(root: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PATH: `${path.join(root, 'bin')}:${process.env.PATH ?? ''}`,
    HOME: root,
    RECORD_DIR: path.join(root, 'records'),
    TEST_SAFE_LOCK: path.join(root, 'vitest.lock'),
    ...extra,
  };
}

function run(root: string, args: string[], extra: Record<string, string> = {}) {
  return start(root, args, extra).done;
}

interface Run {
  start: bigint;
  end: bigint;
  nice: number;
  io: string;
  args: string[];
}

function records(root: string, tool: 'vitest' | 'pnpm' | 'list'): Run[] {
  const dir = path.join(root, 'records');
  return fs
    .readdirSync(dir)
    .filter((f) => f.startsWith(`${tool}-`))
    .map((f) => {
      const lines = fs.readFileSync(path.join(dir, f), 'utf8').trim().split('\n');
      const field = (k: string) => lines.filter((l) => l.startsWith(`${k} `)).map((l) => l.slice(k.length + 1));
      return {
        start: BigInt(field('start')[0]),
        end: BigInt(field('end')[0]),
        nice: Number(field('nice')[0]),
        io: field('io')[0],
        args: field('arg'),
      };
    });
}

interface Row {
  name: string;
  extra: Record<string, string>;
  args: string[] | null;
  status: number;
  leading?: boolean;
}

const expectedNice = Math.min(19, os.getPriority() + 10);

interface Started {
  done: Promise<{ status: number | null; stderr: string }>;
  stderr: () => string;
}

function start(root: string, args: string[], extra: Record<string, string> = {}, shell = 'bash'): Started {
  const child = spawn(shell, [SCRIPT, ...args], { cwd: root, env: env(root, extra), detached: true });
  let stderr = '';
  child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
  const done = track(child).then((status) => ({ status, stderr }));
  return { done, stderr: () => stderr };
}

async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const vitestStarts = (root: string) =>
  fs.readdirSync(path.join(root, 'records')).filter((f) => f.startsWith('vitest-')).length;
const started = (root: string, n: number) => () => vitestStarts(root) >= n;
// Both phases a run starts once admitted: the `vitest list` checks and the run itself.
const phaseStarts = (root: string) =>
  fs.readdirSync(path.join(root, 'records')).filter((f) => f.startsWith('vitest-') || f.startsWith('list-')).length;

function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw err;
  }
}

async function groupsGone(pids: number[], ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (pids.some(groupAlive)) {
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
}

// A process group outlives its leader's 'close' when a descendant keeps the slot descriptor, so liveness is
// asked of the group itself.
afterEach(async () => {
  const failures: unknown[] = [];
  for (const release of releases.splice(0)) {
    try {
      release();
    } catch (err) {
      failures.push(err);
    }
  }
  const pids = children.splice(0).flatMap(({ child }) => (child.pid === undefined ? [] : [child.pid]));
  if (!(await groupsGone(pids, 5_000))) {
    for (const pid of pids.filter(groupAlive)) {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ESRCH') failures.push(err);
      }
    }
    if (!(await groupsGone(pids, 2_000))) {
      const kept = roots.splice(0);
      throw new Error(`a test process group survived SIGKILL; sandbox kept: ${kept.join(', ')}`);
    }
  }
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  if (failures.length > 0) throw failures[0];
});

describe('test-safe.sh', () => {
  it('refuses an installed host checkout and never starts vitest', async () => {
    const root = sandbox();
    fs.mkdirSync(path.join(root, 'data'));
    fs.writeFileSync(path.join(root, 'data', 'v2.db'), '');
    const r = await run(root, ['src/a.test.ts']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('it is an installed host (data/v2.db exists)');
    expect(records(root, 'vitest')).toEqual([]);
  });

  it('runs the named files on two workers at idle IO and ten nice levels lower', async () => {
    const root = sandbox();
    const r = await run(root, ['src/a.test.ts', '--reporter=dot']);
    expect(r.status, r.stderr).toBe(0);
    const [rec] = records(root, 'vitest');
    expect(rec.args).toEqual([
      'run',
      '--maxWorkers=2',
      '--testTimeout=15000',
      '--hookTimeout=30000',
      'src/a.test.ts',
      '--reporter=dot',
    ]);
    expect(rec.nice).toBe(expectedNice);
    expect(rec.io).toBe('idle');
  });

  it('refuses a named test file that matches no test file, and never starts the run', async () => {
    const root = sandbox();
    const r = await run(root, ['src/a.test.ts', 'src/missing.test.ts']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('match no test file: src/missing.test.ts');
    expect(records(root, 'vitest')).toEqual([]);
  });

  it('asks vitest which files each name matches under the same priority as the run', async () => {
    const root = sandbox();
    const r = await run(root, ['src/a.test.ts', 'ratchet'], { FAKE_TESTS: 'src/a.test.ts\\nsrc/x-ratchet.test.ts' });
    expect(r.status, r.stderr).toBe(0);
    const lists = records(root, 'list');
    expect(lists.map((l) => l.args).sort()).toEqual([
      ['list', '--filesOnly', 'ratchet'],
      ['list', '--filesOnly', 'src/a.test.ts'],
    ]);
    for (const l of lists) expect([l.nice, l.io]).toEqual([expectedNice, 'idle']);
    expect(records(root, 'vitest')[0].args.slice(-2)).toEqual(['src/a.test.ts', 'ratchet']);
  });

  describe('changed', () => {
    const tests = 'src/a.test.ts\\nsrc/b.test.ts\\nsrc/c.test.ts';

    function withOriginMain(root: string): void {
      const git = (...args: string[]) => setupGit(['-C', root, ...args], { HOME: root });
      git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'base');
      git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    }

    it('runs the test files vitest selects for the changes since origin/main', async () => {
      const root = sandbox();
      withOriginMain(root);
      const r = await run(root, ['changed', '--reporter=dot'], {
        FAKE_TESTS: tests,
        FAKE_CHANGED: 'src/b.test.ts\\nsrc/c.test.ts',
      });
      expect(r.status, r.stderr).toBe(0);
      expect(records(root, 'list').map((l) => l.args)).toContainEqual(['list', '--filesOnly', '--changed=origin/main']);
      const [rec] = records(root, 'vitest');
      expect(rec.args).toEqual([
        'run',
        '--maxWorkers=2',
        '--testTimeout=15000',
        '--hookTimeout=30000',
        'src/b.test.ts',
        'src/c.test.ts',
        '--reporter=dot',
      ]);
      expect([rec.nice, rec.io]).toEqual([expectedNice, 'idle']);
    });

    it.each([
      { name: 'no test imports a changed file: nothing runs', changed: '', status: 0, stderr: 'no host test imports' },
      {
        name: 'the change reaches every test file: refused as the full suite',
        changed: tests,
        status: 2,
        stderr: 'reach every host test',
      },
    ])('$name', async ({ changed, status, stderr }) => {
      const root = sandbox();
      withOriginMain(root);
      const r = await run(root, ['changed'], { FAKE_TESTS: tests, FAKE_CHANGED: changed });
      expect(r.status, r.stderr).toBe(status);
      expect(r.stderr).toContain(stderr);
      expect(records(root, 'vitest')).toEqual([]);
    });

    it('is refused without origin/main to compare with', async () => {
      const root = sandbox();
      const r = await run(root, ['changed'], { FAKE_TESTS: tests, FAKE_CHANGED: 'src/b.test.ts' });
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('git fetch origin main');
      expect(records(root, 'vitest')).toEqual([]);
    });
  });

  it.each<Row>([
    {
      name: 'TEST_SAFE_MAX_WORKERS=1 lowers the worker count',
      extra: { TEST_SAFE_MAX_WORKERS: '1' },
      args: [],
      status: 0,
    },
    { name: 'TEST_SAFE_MAX_WORKERS=3 is refused', extra: { TEST_SAFE_MAX_WORKERS: '3' }, args: [], status: 2 },
    { name: 'a --maxWorkers flag is refused', extra: {}, args: ['--maxWorkers=8'], status: 2 },
    { name: 'a run that names no test file (the full suite) is refused', extra: {}, args: null, status: 2 },
    {
      name: "a flag's split value is not taken for a test file",
      extra: {},
      args: ['--config', 'vitest.config.ts'],
      status: 2,
      leading: false,
    },
  ])('$name', async ({ extra, args, status, leading = true }) => {
    const root = sandbox();
    const argv = args === null ? ['--reporter=dot'] : leading ? ['src/a.test.ts', ...args] : args;
    const r = await run(root, argv, extra);
    expect(r.status, r.stderr).toBe(status);
    const recs = records(root, 'vitest');
    if (status === 0) expect(recs[0].args.slice(0, 2)).toEqual(['run', '--maxWorkers=1']);
    else expect(recs).toEqual([]);
  });

  // vitest aborts on a repeated option, so each row asserts the wrapper's default is gone, not merely later.
  it.each<{ name: string; args: string[]; timeouts: string[] }>([
    {
      name: "a caller's --testTimeout replaces the default and keeps the hook default",
      args: ['--testTimeout=2000'],
      timeouts: ['--hookTimeout=30000', '--testTimeout=2000'],
    },
    {
      name: "a caller's split --hookTimeout replaces the default and keeps the test default",
      args: ['--hookTimeout', '2000'],
      timeouts: ['--testTimeout=15000', '--hookTimeout'],
    },
    {
      name: 'the kebab spelling counts as the same option',
      args: ['--test-timeout=2000', '--hook-timeout=2000'],
      timeouts: ['--test-timeout=2000', '--hook-timeout=2000'],
    },
    { name: '--coverage keeps the longer limits vitest.config.ts sets', args: ['--coverage'], timeouts: [] },
    {
      name: 'a --coverage. option counts as coverage',
      args: ['--coverage.include=src/a.ts'],
      timeouts: [],
    },
  ])('$name', async ({ args, timeouts }) => {
    const root = sandbox();
    const r = await run(root, ['src/a.test.ts', ...args]);
    expect(r.status, r.stderr).toBe(0);
    const [rec] = records(root, 'vitest');
    expect(rec.args.filter((a) => /^--(test|hook)-?[tT]imeout/.test(a))).toEqual(timeouts);
  });

  it.each([
    [['lint'], ['exec', 'tsx', 'scripts/lint-changed.ts', '--worktree']],
    [
      ['lint', '--all'],
      ['run', 'lint'],
    ],
  ])('%j runs the typed lint %j under the same priority', async (args, expected) => {
    const root = sandbox();
    const r = await run(root, args);
    expect(r.status, r.stderr).toBe(0);
    const [rec] = records(root, 'pnpm');
    expect(rec.args).toEqual(expected);
    expect(rec.nice).toBe(expectedNice);
  });

  it.each([[['lint', 'src/a.ts']], [['lint', '--all', 'x']]])('refuses %j and runs nothing', async (args) => {
    const root = sandbox();
    const r = await run(root, args);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("'lint' takes only --all");
    expect(records(root, 'pnpm')).toEqual([]);
  });

  // The documented pause: one flock per slot path around a command, as an operator runs it.
  function holdBoth(root: string, body: string): Promise<number | null> {
    const script = path.join(root, 'held.sh');
    fs.writeFileSync(script, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
    const lock = path.join(root, 'vitest.lock');
    return track(
      spawn('bash', ['-c', 'exec flock "$1" flock "$2" "$3"', 'pause', lock, `${lock}.2`, script], { detached: true }),
    );
  }

  function holdFirstPath(root: string, ready: string): Promise<number | null> {
    const release = path.join(root, 'older-release');
    releases.push(() => fs.writeFileSync(release, ''));
    return track(
      spawn(
        'bash',
        [
          '-c',
          'exec 9>>"$1"; flock 9 || exit 1; touch "$2"; while [ ! -e "$3" ] && kill -0 "$4" 2>/dev/null; do sleep 0.05; done',
          'older-run',
          path.join(root, 'vitest.lock'),
          ready,
          release,
          String(process.pid),
        ],
        { detached: true },
      ),
    );
  }

  // Each holder's children are tracked, so afterEach waits for them to exit.
  it.each<{ name: string; hold: (root: string) => Promise<void> }>([
    {
      name: 'both slot paths held by hand',
      hold: async (root) => {
        const ready = path.join(root, 'holder-ready');
        void holdBoth(root, `touch "${ready}"; sleep 3`);
        await until(() => fs.existsSync(ready), 'the holder');
      },
    },
    {
      name: 'two runs in flight',
      hold: async (root) => {
        for (let i = 0; i < 2; i++) start(root, ['src/a.test.ts'], { FAKE_SLEEP: '3' });
        await until(started(root, 2), 'both runs');
      },
    },
    {
      name: "an older checkout's run on the first slot path and one run in flight",
      hold: async (root) => {
        const ready = path.join(root, 'holder-ready');
        void holdFirstPath(root, ready);
        await until(() => fs.existsSync(ready), 'the older run');
        start(root, ['src/a.test.ts'], { FAKE_SLEEP: '3' });
        await until(started(root, 1), 'the run in flight');
      },
    },
  ])(
    'with TEST_SAFE_NO_WAIT=1, exits 75 at once under $name, and starts nothing',
    async ({ hold }) => {
      const root = sandbox();
      await hold(root);
      const before = phaseStarts(root);
      const t0 = Date.now();
      const r = await run(root, ['src/a.test.ts'], { TEST_SAFE_NO_WAIT: '1' });
      expect(r.status, r.stderr).toBe(75);
      expect(r.stderr).toContain('not waiting');
      expect(Date.now() - t0).toBeLessThan(3_000);
      expect(phaseStarts(root)).toBe(before);
    },
    scaledTimeout(20_000),
  );

  it(
    "an older checkout's run on the first slot path leaves the second slot free",
    async () => {
      const root = sandbox();
      const ready = path.join(root, 'holder-ready');
      let olderExited = false;
      void holdFirstPath(root, ready).then(() => (olderExited = true));
      await until(() => fs.existsSync(ready), 'the older run');
      const r = await run(root, ['src/a.test.ts'], { TEST_SAFE_NO_WAIT: '1' });
      expect(r.status, r.stderr).toBe(0);
      expect(vitestStarts(root)).toBe(1);
      expect(olderExited).toBe(false);
    },
    scaledTimeout(15_000),
  );

  it('with TEST_SAFE_NO_WAIT=1, reports a check that exits 75 as a failure, not as a busy lock', async () => {
    const root = sandbox();
    const r = await run(root, ['src/a.test.ts'], { TEST_SAFE_NO_WAIT: '1', FAKE_RUN_EXIT: '75' });
    expect(r.status).toBe(1);
    expect(records(root, 'vitest')).toHaveLength(1);
  });

  it('refuses, and never answers 75, when the lock cannot be taken for another reason', async () => {
    const root = sandbox();
    const minimal = path.join(root, 'minimal-bin');
    fs.mkdirSync(minimal);
    for (const command of ['git']) {
      const found = spawnBounded(
        'env',
        ['-i', `PATH=${process.env.PATH ?? ''}`, 'bash', '-c', `command -v ${command}`],
        {},
      ).stdout.trim();
      fs.symlinkSync(path.resolve(found), path.join(minimal, command));
    }

    const r = await start(
      root,
      ['src/a.test.ts'],
      { TEST_SAFE_NO_WAIT: '1', PATH: `${path.join(root, 'bin')}:${minimal}` },
      '/bin/bash',
    ).done;

    expect(r.status).toBe(2);
    expect(r.stderr).toContain('could not take');
    expect(records(root, 'vitest')).toEqual([]);
  });

  it(
    'two runs started together both run at once, even with TEST_SAFE_NO_WAIT=1',
    async () => {
      const root = sandbox();
      const results = await Promise.all(
        [0, 1].map(() => start(root, ['src/a.test.ts'], { FAKE_SLEEP: '2', TEST_SAFE_NO_WAIT: '1' }).done),
      );
      for (const r of results) expect(r.status, r.stderr).toBe(0);
      const [a, b] = records(root, 'vitest').sort((x, y) => (x.start < y.start ? -1 : 1));
      expect(b.start < a.end).toBe(true);
      expect(
        fs
          .readdirSync(root)
          .filter((f) => f.startsWith('vitest.lock'))
          .sort(),
      ).toEqual(['vitest.lock', 'vitest.lock.2']);
    },
    scaledTimeout(15_000),
  );

  it(
    'a third run waits until one of the two in flight finishes',
    async () => {
      const root = sandbox();
      const runs = [0, 1, 2].map(() => start(root, ['src/a.test.ts'], { FAKE_SLEEP: '2' }));
      const results = await Promise.all(runs.map((r) => r.done));
      for (const r of results) expect(r.status, r.stderr).toBe(0);
      const [a, b, c] = records(root, 'vitest').sort((x, y) => (x.start < y.start ? -1 : 1));
      expect(b.start < a.end).toBe(true);
      expect(c.start >= (a.end < b.end ? a.end : b.end)).toBe(true);
      expect(results.some((r) => r.stderr.includes('waiting for a free slot'))).toBe(true);
    },
    scaledTimeout(15_000),
  );

  it(
    'holding both slot paths waits for the runs in flight, and a run started meanwhile waits until the command exits',
    async () => {
      const root = sandbox();
      const mark = path.join(root, 'pause-mark');
      const release = path.join(root, 'pause-release');
      releases.push(() => fs.writeFileSync(release, ''));
      const inFlight = [0, 1].map(() => start(root, ['src/a.test.ts'], { FAKE_SLEEP: '1' }));
      await until(started(root, 2), 'both runs in flight');
      const paused = holdBoth(
        root,
        `echo "start $(date +%s%N)" >"${mark}"; for _ in $(seq 200); do [ -e "${release}" ] && break; sleep 0.05; done; echo "end $(date +%s%N)" >>"${mark}"`,
      );
      await until(() => fs.existsSync(mark), 'the command to hold both slots');
      const phasesBefore = phaseStarts(root);
      const later = start(root, ['src/a.test.ts']);
      await until(() => later.stderr().includes('waiting for a free slot'), 'the later run to wait');
      expect(phaseStarts(root)).toBe(phasesBefore);
      fs.writeFileSync(release, '');
      const pauseStatus = await paused;
      const results = await Promise.all([...inFlight, later].map((r) => r.done));
      for (const r of results) expect(r.status, r.stderr).toBe(0);
      expect(pauseStatus).toBe(0);
      const [pStart, pEnd] = fs
        .readFileSync(mark, 'utf8')
        .trim()
        .split('\n')
        .map((l) => BigInt(l.split(' ')[1]));
      const [a, b, c] = records(root, 'vitest').sort((x, y) => (x.start < y.start ? -1 : 1));
      expect(pStart >= a.end && pStart >= b.end).toBe(true);
      expect(c.start >= pEnd).toBe(true);
    },
    scaledTimeout(30_000),
  );
});

describe('test-safe.sh memory scope', () => {
  const uid = process.getuid?.() ?? 0;

  function scopeSandbox() {
    const root = sandbox();
    fs.copyFileSync(path.resolve('scripts/__fixtures__/fake-busctl.sh'), path.join(root, 'bin', 'busctl'));
    fs.chmodSync(path.join(root, 'bin', 'busctl'), 0o755);
    const fsRoot = path.join(root, 'fs');
    fs.mkdirSync(path.join(fsRoot, 'proc', 'self'), { recursive: true });
    fs.writeFileSync(
      path.join(fsRoot, 'proc', 'self', 'cgroup'),
      `0::/user.slice/user-${uid}.slice/user@${uid}.service/app.slice/herdr.service\n`,
    );
    fs.writeFileSync(path.join(fsRoot, 'proc', 'self', 'oom_score_adj'), '0');
    const scopeLog = path.join(root, 'scope.log');
    return {
      root,
      fsRoot,
      scopeLog,
      scopeEnv: { XDG_RUNTIME_DIR: root, MEMORY_SCOPE_ROOT: fsRoot, SCOPE_LOG: scopeLog },
    };
  }

  it.each([
    ['by default', {}, 6],
    ['from TEST_SAFE_MEMORY_MAX, in no-wait mode too', { TEST_SAFE_MEMORY_MAX: '3G', TEST_SAFE_NO_WAIT: '1' }, 3],
  ])(
    'moves the run into a scope of its own, at oom_score_adj 1000, before vitest lists or runs, with the limit %s',
    async (_how, extra, gib) => {
      const { root, fsRoot, scopeLog, scopeEnv } = scopeSandbox();
      const r = await run(root, ['src/a.test.ts'], { ...scopeEnv, ...extra });
      expect(r.status, r.stderr).toBe(0);
      const calls = fs.readFileSync(scopeLog, 'utf8').trimEnd().split('\n');
      expect(calls).toHaveLength(1);
      const unit = calls[0].match(/ (test-safe-\d+-\d+\.scope) fail /)?.[1];
      expect(calls[0]).toBe(
        `--user call org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager StartTransientUnit ssa(sv)a(sa(sv)) ${unit} fail 5 PIDs au 1 ${unit?.split('-')[2]} MemoryMax t ${gib * 1024 ** 3} OOMPolicy s stop Description s test-safe CollectMode s inactive-or-failed 0`,
      );
      expect(fs.readFileSync(path.join(fsRoot, 'proc', 'self', 'oom_score_adj'), 'utf8')).toBe('1000');
      const scoped = `cgroup 0::/user.slice/user-${uid}.slice/user@${uid}.service/app.slice/${unit}`;
      const recordsDir = path.join(root, 'records');
      const recs = fs.readdirSync(recordsDir).filter((f) => f.startsWith('list-') || f.startsWith('vitest-'));
      expect(recs.filter((f) => f.startsWith('list-'))).toHaveLength(1);
      expect(recs.filter((f) => f.startsWith('vitest-'))).toHaveLength(1);
      for (const f of recs) expect(fs.readFileSync(path.join(recordsDir, f), 'utf8')).toContain(scoped);
      const [rec] = records(root, 'vitest');
      expect([rec.nice, rec.io]).toEqual([expectedNice, 'idle']);
    },
  );

  it('still runs the lint once, unscoped, when the scope fails and its stderr is closed', async () => {
    const { root, scopeEnv } = scopeSandbox();
    const child = spawn('bash', ['-c', 'exec 2>&-; exec bash "$@"', 'bash', SCRIPT, 'lint'], {
      cwd: root,
      env: env(root, { ...scopeEnv, SCOPE_START: 'quiet', MEMORY_SCOPE_TIMEOUT: '1' }),
      detached: true,
    });
    expect(await track(child)).toBe(0);
    expect(records(root, 'pnpm')).toHaveLength(1);
  });
});
