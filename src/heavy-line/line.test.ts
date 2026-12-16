import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { allowSubprocess, enforceHermeticity } from '../test-hermeticity.js';
import { scaledTimeout } from '../test-timeout-scale.js';
import {
  decide,
  heldByRun,
  limitsFor,
  outsideShortfall,
  refusal,
  stallStep,
  type HeavyClass,
  type Reading,
  type Ticket,
} from './line.js';
import { fakeHost } from './test-host.js';

allowSubprocess(['heavy-run', 'flock', 'mkfifo', 'systemd-run']);
enforceHermeticity();

const NOW = 1_000_000;
const limits = limitsFor(16, 64_000);

function reading(over: Partial<Reading> = {}): Reading {
  return {
    at: NOW,
    nproc: 16,
    cpuSome10: 5,
    idleCpus: 12,
    memAvailableMiB: 40_000,
    memTotalMiB: 64_000,
    slice: null,
    ...over,
  };
}

function ticket(id: string, cls: HeavyClass, cpu: number, memMiB: number, over: Partial<Ticket> = {}): Ticket {
  return {
    v: 1,
    id,
    cls,
    cpu,
    memMiB,
    label: id,
    holder: { kind: 'process', pid: 1, start: '0' },
    joinedAt: NOW - 1_000,
    admittedAt: null,
    ...over,
  };
}

const running = (t: Ticket, ago = 120_000): Ticket => ({ ...t, admittedAt: NOW - ago });
const slice = (headroomMiB: number, memSome10 = 0) => ({ maxMiB: 40_960, headroomMiB, memSome10 });

describe('decide', () => {
  it.each<{
    name: string;
    tickets: Ticket[];
    r?: Partial<Reading>;
    admit: string[];
    reason?: [string, RegExp];
    passed?: Record<string, number>;
  }>([
    {
      name: 'a production run goes ahead of a worker that joined earlier',
      tickets: [ticket('w', 'worker', 4, 1000, { joinedAt: NOW - 9_000 }), ticket('p', 'production', 4, 1000)],
      r: { idleCpus: 6 },
      admit: ['p'],
      reason: ['w', /idle CPUs .* < 4 declared/],
    },
    {
      name: 'a run that fits goes past a head that waits on memory outside the line, and the run behind it is judged on its own',
      tickets: [
        ticket('head', 'worker', 2, 6_144, { joinedAt: NOW - 9_000 }),
        ticket('a', 'worker', 1, 2_048, { joinedAt: NOW - 5_000 }),
        ticket('b', 'worker', 1, 3_072, { joinedAt: NOW - 4_000 }),
      ],
      r: { slice: slice(10_200) },
      admit: ['a'],
      reason: ['b', /user slice memory: 1752 MiB under its limit .* < 3072 MiB/],
      passed: { head: 1 },
    },
    {
      name: 'once backfillPasses runs have passed a run that does not fit, it holds the smaller run behind it while anything runs',
      tickets: [
        running(ticket('r', 'worker', 1, 100)),
        ticket('big', 'worker', 2, 30_000, { joinedAt: NOW - 2_000, passedBy: limits.backfillPasses }),
        ticket('small', 'worker', 1, 100),
      ],
      r: { memAvailableMiB: 20_000 },
      admit: [],
      reason: ['small', /behind big \(worker\), which 8 runs have passed, so the line holds for it/],
      passed: {},
    },
    {
      name: 'a run one pass short of the bound lets one more run past it in a pass, then holds the next',
      tickets: [
        running(ticket('r', 'worker', 1, 100)),
        ticket('big', 'worker', 2, 30_000, { joinedAt: NOW - 3_000, passedBy: limits.backfillPasses - 1 }),
        ticket('s1', 'worker', 1, 100, { joinedAt: NOW - 2_000 }),
        ticket('s2', 'worker', 1, 100),
      ],
      r: { memAvailableMiB: 20_000 },
      admit: ['s1'],
      reason: ['s2', /behind big .*which 8 runs have passed/],
      passed: { big: 1 },
    },
    {
      name: 'on an empty line a run past its bound lets one run that fits go at a time, since holding frees nothing',
      tickets: [
        ticket('big', 'worker', 2, 30_000, { joinedAt: NOW - 3_000, passedBy: limits.backfillPasses }),
        ticket('s1', 'worker', 1, 100, { joinedAt: NOW - 2_000 }),
        ticket('s2', 'worker', 1, 100),
      ],
      r: { memAvailableMiB: 20_000 },
      admit: ['s1'],
      reason: ['s2', /behind big/],
      passed: { big: 1 },
    },
    {
      name: 'a waiting run the line refused holds nobody behind it',
      tickets: [
        ticket('big', 'worker', 2, 30_000, { joinedAt: NOW - 2_000, refused: 'too big' }),
        ticket('small', 'worker', 1, 100),
      ],
      r: { memAvailableMiB: 20_000 },
      admit: ['small'],
    },
    {
      name: 'workers stop at the worker cap while production may still use the line cap',
      tickets: [
        running(ticket('w1', 'worker', 6, 100)),
        ticket('w2', 'worker', 3, 100, { joinedAt: NOW - 500 }),
        ticket('p', 'production', 2, 100),
      ],
      admit: ['p'],
      reason: ['w2', /worker CPUs 6 running \+ 3 > 8 worker cap/],
    },
    {
      name: 'no run passes the line cap',
      tickets: [running(ticket('p1', 'production', 10, 100)), ticket('p2', 'production', 4, 100)],
      admit: [],
      reason: ['p2', /declared CPUs 10 running \+ 4 > 12 line cap/],
    },
    {
      name: 'host CPU pressure above the worker limit holds workers and admits production',
      tickets: [ticket('w', 'worker', 1, 100, { joinedAt: NOW - 5_000 }), ticket('p', 'production', 1, 100)],
      r: { cpuSome10: 40 },
      admit: ['p'],
      reason: ['w', /host CPU pressure 40% >= 30% worker limit/],
    },
    {
      name: 'running declarations and the floor come off available memory',
      tickets: [running(ticket('a', 'worker', 1, 20_000)), ticket('b', 'worker', 1, 10_000)],
      r: { memAvailableMiB: 35_000 },
      admit: [],
      reason: ['b', /memory: 8600 MiB free/],
    },
    {
      name: 'a run admitted under a minute ago is charged its full CPU against measured idle CPUs',
      tickets: [running(ticket('a', 'worker', 4, 100), 10_000), ticket('b', 'worker', 2, 100)],
      r: { idleCpus: 7 },
      admit: [],
      reason: ['b', /idle CPUs 1.6 < 2 declared/],
    },
    {
      name: 'after its first minute a running run is only what the idle reading shows',
      tickets: [running(ticket('a', 'worker', 4, 100), 120_000), ticket('b', 'worker', 2, 100)],
      r: { idleCpus: 7 },
      admit: ['b'],
    },
    {
      name: 'with nothing running the first run starts whatever the idle reading',
      tickets: [ticket('a', 'worker', 4, 100)],
      r: { idleCpus: 0 },
      admit: ['a'],
    },
    {
      name: "a worker waits on the user slice's limit while the host has plenty, and production does not",
      tickets: [ticket('w', 'worker', 1, 3_000, { joinedAt: NOW - 9_000 }), ticket('p', 'production', 1, 3_000)],
      r: { slice: slice(8_000) },
      admit: ['p'],
      reason: [
        'w',
        /user slice memory: 1600 MiB under its limit after the floor and running worker declarations < 3000 MiB/,
      ],
    },
    {
      name: "running worker declarations come off the user slice's room",
      tickets: [running(ticket('w1', 'worker', 1, 2_000)), ticket('w2', 'worker', 1, 2_000)],
      r: { slice: slice(10_000) },
      admit: [],
      reason: ['w2', /user slice memory: 1600 MiB/],
    },
    {
      name: "a worker waits while the user slice's memory pressure is at its limit, with room under the slice",
      tickets: [ticket('w', 'worker', 1, 100)],
      r: { slice: slice(30_000, 10) },
      admit: [],
      reason: ['w', /user slice memory pressure 10% >= 10% limit/],
    },
    {
      name: 'a stale reading admits nothing',
      tickets: [ticket('a', 'production', 1, 100)],
      r: { at: NOW - 60_000 },
      admit: [],
      reason: ['a', /no fresh host reading/],
    },
  ])('$name', ({ tickets, r, admit, reason, passed }) => {
    const d = decide(tickets, reading(r), NOW, limits);
    expect(d.admit).toEqual(admit);
    if (reason) expect(d.reasons.get(reason[0])).toMatch(reason[1]);
    if (passed) expect(Object.fromEntries(d.passed)).toEqual(passed);
  });
});

describe('refusal', () => {
  it.each<[HeavyClass, number, number, RegExp | null]>([
    ['worker', 9, 100, /worker runs may declare at most 8 CPUs/],
    ['production', 9, 100, null],
    ['production', 13, 100, /production runs may declare at most 12 CPUs/],
    ['worker', 1, 64_000 - 6400 + 1, /at most 57600 MiB/],
    ['worker', 0, 100, /positive CPU count/],
  ])('%s %d CPU %d MiB', (cls, cpu, mem, expected) => {
    const why = refusal(cls, cpu, mem, reading(), limits);
    if (expected === null) expect(why).toBeNull();
    else expect(why).toMatch(expected);
  });

  it("refuses a worker run the user slice's limit can never hold, and not a production run", () => {
    const r = reading({ slice: { maxMiB: 20_000, headroomMiB: 20_000, memSome10: 0 } });
    expect(refusal('worker', 1, 14_000, r, limits)).toMatch(
      /worker runs may declare at most 13600 MiB under the user slice's limit/,
    );
    expect(refusal('production', 1, 14_000, r, limits)).toBeNull();
  });

  it('refuses a worker run that fits the worker cap but never the line cap', () => {
    expect(refusal('worker', 3, 100, reading(), { ...limits, totalCpuCap: 2 })).toMatch(
      /worker runs may declare at most 2 CPUs on this host, not 3/,
    );
  });
});

const HEAVY_RUN = path.resolve('scripts/heavy-run');
const uid = process.getuid?.() ?? 0;
const GiB = 1024 ** 3;
const roots: string[] = [];
const children: ChildProcess[] = [];
const stops: (() => void)[] = [];
const releases: (() => void)[] = [];

/**
 * Places the caller in a fake cgroup tree under root/fs (MEMORY_SCOPE_ROOT): its own cgroup, and a memory.max on any
 * cgroup named in limits.
 */
function placeCaller(root: string, cgroup: string, cgroupLimits: Record<string, number> = {}): void {
  const fsRoot = path.join(root, 'fs');
  fs.rmSync(path.join(fsRoot, 'sys/fs/cgroup'), { recursive: true, force: true });
  fs.mkdirSync(path.join(fsRoot, 'proc/self'), { recursive: true });
  fs.writeFileSync(path.join(fsRoot, 'proc/self/cgroup'), `0::${cgroup}\n`);
  fs.writeFileSync(path.join(fsRoot, 'proc/self/oom_score_adj'), '0');
  for (const [dir, bytes] of Object.entries(cgroupLimits)) {
    fs.mkdirSync(path.join(fsRoot, 'sys/fs/cgroup', dir), { recursive: true });
    fs.writeFileSync(path.join(fsRoot, 'sys/fs/cgroup', dir, 'memory.max'), `${bytes}\n`);
  }
}

const CI_RUNNER = '/system.slice/ci-runner.service';
const HERDR = `/user.slice/user-${uid}.slice/user@${uid}.service/app.slice/herdr.service`;
const APP = `/user.slice/user-${uid}.slice/user@${uid}.service/app.slice`;
const TIGHT = `${APP}/tight.slice`;

/** A fake host; the caller is a service outside the user slice under a memory limit of its own, as a CI runner is. */
function host(memAvailableMiB: number, pressure = 0, sliceMem?: Parameters<typeof fakeHost>[3]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'heavy-line-'));
  roots.push(root);
  stops.push(fakeHost(root, memAvailableMiB, pressure, sliceMem));
  placeCaller(root, CI_RUNNER, { [CI_RUNNER]: 8 * GiB });
  fs.writeFileSync(
    path.join(root, 'payload.sh'),
    '#!/usr/bin/env bash\necho "start $(date +%s%N)" >>"$1"\nsleep "$2"\necho "end $(date +%s%N)" >>"$1"\n',
    { mode: 0o755 },
  );
  return root;
}

function lineRun(root: string, args: string[], extraEnv: Record<string, string> = {}) {
  const child = spawn(HEAVY_RUN, args, {
    env: {
      PATH: process.env.PATH ?? '',
      HOME: root,
      HEAVY_LINE_PROC_ROOT: root,
      MEMORY_SCOPE_ROOT: path.join(root, 'fs'),
      ...extraEnv,
    },
  });
  children.push(child);
  let stderr = '';
  let stdout = '';
  child.stderr?.on('data', (d: Buffer) => (stderr += d.toString()));
  child.stdout?.on('data', (d: Buffer) => (stdout += d.toString()));
  const done = new Promise<{ code: number | null; stderr: string; stdout: string }>((resolve) =>
    child.on('close', (code) => resolve({ code, stderr, stdout })),
  );
  return { child, done };
}

const lineDir = (root: string) => path.join(root, '.local/state/nanoclaw/heavy-line');

const tickets = (root: string) => {
  const dir = path.join(lineDir(root), 'tickets');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')) : [];
};

const readTicket = (root: string): Ticket | null => {
  const [f] = tickets(root);
  return f ? (JSON.parse(fs.readFileSync(path.join(lineDir(root), 'tickets', f), 'utf8')) as Ticket) : null;
};

async function waitFor(check: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

const journalEvents = (root: string): string[] =>
  fs
    .readFileSync(path.join(lineDir(root), 'journal.log'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l).event as string);

function spans(file: string): [bigint, bigint][] {
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  const starts = lines.filter((l) => l.startsWith('start ')).map((l) => BigInt(l.slice(6)));
  const ends = lines.filter((l) => l.startsWith('end ')).map((l) => BigInt(l.slice(4)));
  return starts.map((s, i) => [s, ends[i]]);
}

async function status(root: string, extraEnv: Record<string, string> = {}): Promise<string> {
  const s = lineRun(root, ['status'], extraEnv);
  const r = await s.done;
  expect(r.code, r.stderr).toBe(0);
  return r.stdout;
}

const run1G = (root: string, payload: string[], extraEnv: Record<string, string> = {}, label = 'job') =>
  lineRun(root, ['run', '--cpu', '1', '--mem', '1G', '--label', label, '--', ...payload], extraEnv);

function script(root: string, name: string, body: string): string {
  const p = path.join(root, name);
  fs.writeFileSync(p, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  return p;
}

afterEach(async () => {
  for (const release of releases.splice(0)) release();
  for (const c of children.splice(0)) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
  for (const stop of stops.splice(0)) stop();
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

describe('heavy-run CLI', () => {
  it(
    'two runs whose memory does not fit together run one after the other, and the second says why it waits',
    async () => {
      // 16 GiB installed, so the floor is 4 GiB; 9 GiB available leaves 5 GiB for declarations: one 3 GiB run at a time.
      const root = host(9 * 1024);
      const rec = path.join(root, 'rec');
      const payload = [path.join(root, 'payload.sh'), rec, '1'];
      const a = lineRun(root, ['run', '--cpu', '1', '--mem', '3G', '--label', 'a', '--', ...payload]);
      await waitFor(() => fs.existsSync(rec));
      const b = lineRun(root, ['run', '--cpu', '1', '--mem', '3G', '--label', 'b', '--', ...payload]);
      const [ra, rb] = await Promise.all([a.done, b.done]);
      expect(ra.code, ra.stderr).toBe(0);
      expect(rb.code, rb.stderr).toBe(0);
      const [first, second] = spans(rec).sort((x, y) => (x[0] < y[0] ? -1 : 1));
      expect(second[0] >= first[1]).toBe(true);
      expect(rb.stderr).toMatch(/b waiting .*memory: \d+ MiB free after the floor and running declarations < 3072 MiB/);
      expect(rb.stderr).toMatch(/b admitted after/);
      const events = journalEvents(root);
      expect(events.filter((e) => e === 'admitted')).toHaveLength(2);
      expect(events.filter((e) => e === 'released')).toHaveLength(2);
    },
    scaledTimeout(20_000),
  );

  it(
    'two runs that fit together run at once',
    async () => {
      const root = host(20 * 1024);
      const rec = path.join(root, 'rec');
      const runs = ['a', 'b'].map((l) =>
        lineRun(root, [
          'run',
          '--cpu',
          '1',
          '--mem',
          '3G',
          '--label',
          l,
          '--',
          path.join(root, 'payload.sh'),
          rec,
          '1',
        ]),
      );
      for (const r of await Promise.all(runs.map((x) => x.done))) expect(r.code, r.stderr).toBe(0);
      const [first, second] = spans(rec).sort((x, y) => (x[0] < y[0] ? -1 : 1));
      expect(second[0] < first[1]).toBe(true);
    },
    scaledTimeout(20_000),
  );

  it.each([
    ['a size in bytes', '3221225472', 0, /"memMiB":3072/],
    ['infinity', 'infinity', 2, /--mem takes a size in bytes, K, M, G or T, such as 6G, not 'infinity'/],
    ['a fraction', '1.5G', 2, /--mem takes a size/],
  ])('reads --mem given as %s the way memory-scope.sh does', async (_name, mem, code, expected) => {
    const root = host(20 * 1024);
    const rec = path.join(root, 'rec');
    const r = await lineRun(root, ['run', '--cpu', '1', '--mem', mem, '--', path.join(root, 'payload.sh'), rec, '0'])
      .done;
    expect(r.code, r.stderr).toBe(code);
    if (code === 0) expect(fs.readFileSync(path.join(lineDir(root), 'journal.log'), 'utf8')).toMatch(expected);
    else expect(r.stderr).toMatch(expected);
  });

  it(
    'with --no-wait, a run that does not fit exits 75 without starting and leaves the line',
    async () => {
      const root = host(20 * 1024, 50);
      const rec = path.join(root, 'rec');
      const r = await lineRun(root, [
        'run',
        '--cpu',
        '1',
        '--mem',
        '1G',
        '--no-wait',
        '--',
        path.join(root, 'payload.sh'),
        rec,
        '0',
      ]).done;
      expect(r.code).toBe(75);
      expect(r.stderr).toMatch(/host CPU pressure 50% >= 30% worker limit.*not waiting/);
      expect(fs.existsSync(rec)).toBe(false);
      expect(tickets(root)).toEqual([]);
    },
    scaledTimeout(20_000),
  );

  it.each([
    [
      'waits while the user slice is near its limit, with plenty of host memory',
      0,
      0,
      75,
      /user slice memory: 0 MiB under its limit .* < 3072 MiB.*not waiting/,
    ],
    ['counts inactive page cache under the slice as room', 10 * 1024, 0, 0, null],
    [
      "waits while the user slice's memory pressure is at its limit",
      10 * 1024,
      25,
      75,
      /user slice memory pressure 25% >= 10% limit.*not waiting/,
    ],
  ])(
    'a host run %s',
    async (_name, inactiveFileMiB, memSome10, code, expected) => {
      const root = host(20 * 1024, 0, { maxMiB: 40 * 1024, currentMiB: 39 * 1024, inactiveFileMiB, memSome10 });
      const rec = path.join(root, 'rec');
      const r = await lineRun(root, [
        'run',
        '--cpu',
        '1',
        '--mem',
        '3G',
        '--no-wait',
        '--',
        path.join(root, 'payload.sh'),
        rec,
        '0',
      ]).done;
      expect(r.code, r.stderr).toBe(code);
      if (expected) {
        expect(r.stderr).toMatch(expected);
        expect(fs.existsSync(rec)).toBe(false);
      } else {
        expect(fs.readFileSync(rec, 'utf8')).toMatch(/^start /);
      }
    },
    scaledTimeout(20_000),
  );

  it(
    'refuses a waiting run as soon as limits.json lowers a cap it can never fit, instead of holding the line behind it',
    async () => {
      const root = host(9 * 1024);
      const rec = path.join(root, 'rec');
      const a = lineRun(root, [
        'run',
        '--cpu',
        '1',
        '--mem',
        '3G',
        '--label',
        'a',
        '--',
        path.join(root, 'payload.sh'),
        rec,
        '5',
      ]);
      await waitFor(() => fs.existsSync(rec));
      const b = lineRun(root, [
        'run',
        '--cpu',
        '2',
        '--mem',
        '3G',
        '--label',
        'b',
        '--',
        path.join(root, 'payload.sh'),
        rec,
        '0',
      ]);
      await waitFor(() => tickets(root).length === 2);
      fs.writeFileSync(path.join(root, 'limits.json'), '{"workerCpuCap": 1}');
      fs.renameSync(path.join(root, 'limits.json'), path.join(lineDir(root), 'limits.json'));
      const t0 = Date.now();
      const rb = await b.done;
      expect(rb.code).toBe(2);
      expect(rb.stderr).toMatch(/refused: worker runs may declare at most 1 CPUs on this host, not 2/);
      expect(Date.now() - t0).toBeLessThan(4_000);
      expect(journalEvents(root)).toContain('refused');
      expect((await a.done).code).toBe(0);
    },
    scaledTimeout(20_000),
  );

  it.each([70, 75])(
    "reports a command's own exit %i as 1, since the line keeps 70 and 75 for its own answers",
    async (code) => {
      const root = host(20 * 1024);
      const r = await run1G(root, [script(root, 'exits.sh', `exit ${code}`)]).done;
      expect(r.code).toBe(1);
      expect(r.stderr).toMatch(new RegExp(`exited ${code}, which the line keeps for its own answers; reporting 1`));
    },
    scaledTimeout(20_000),
  );

  it(
    'a run whose waiting process was killed leaves the line at the next pass',
    async () => {
      const root = host(9 * 1024);
      const rec = path.join(root, 'rec');
      const a = lineRun(root, ['run', '--cpu', '1', '--mem', '3G', '--', path.join(root, 'payload.sh'), rec, '3']);
      await waitFor(() => fs.existsSync(rec));
      const b = lineRun(root, ['run', '--cpu', '1', '--mem', '3G', '--', path.join(root, 'payload.sh'), rec, '0']);
      await waitFor(() => tickets(root).length === 2);
      b.child.kill('SIGKILL');
      await b.done;
      expect((await a.done).code).toBe(0);
      expect(await status(root)).toMatch(/running \(0\):\nwaiting \(0\):/);
      expect(journalEvents(root)).toContain('gone');
    },
    scaledTimeout(20_000),
  );

  it(
    'with --no-wait, a line whose lock stays held answers 75 instead of waiting',
    async () => {
      const root = host(20 * 1024);
      fs.mkdirSync(lineDir(root), { recursive: true });
      const holder = spawn('flock', [path.join(lineDir(root), 'line.lock'), 'sleep', '10']);
      children.push(holder);
      await waitFor(() => holder.pid !== undefined);
      await new Promise((r) => setTimeout(r, 200));
      const t0 = Date.now();
      const r = await lineRun(root, ['run', '--cpu', '1', '--mem', '1G', '--no-wait', '--', 'true']).done;
      expect(r.code, r.stderr).toBe(75);
      expect(r.stderr).toMatch(/the line is busy .*not waiting/);
      expect(Date.now() - t0).toBeLessThan(8_000);
    },
    scaledTimeout(20_000),
  );

  it(
    'keeps the place of an admitted command whose launcher was killed, until the command ends, and says so',
    async () => {
      const root = host(20 * 1024);
      const rec = path.join(root, 'rec');
      const a = lineRun(root, ['run', '--cpu', '1', '--mem', '1G', '--', path.join(root, 'payload.sh'), rec, '3']);
      await waitFor(() => fs.existsSync(rec));
      // The command keeps the launcher's stdio open, so the launcher's 'close' would wait for the command to end.
      const killed = new Promise((r) => a.child.once('exit', r));
      a.child.kill('SIGKILL');
      await killed;
      expect(await status(root)).toMatch(/running \(1\):\n.*launcher gone, still running/);
      await waitFor(() => fs.readFileSync(rec, 'utf8').includes('end '));
      expect(await status(root)).toMatch(/running \(0\):/);
    },
    scaledTimeout(20_000),
  );

  it(
    'refuses every run while limits.json sets a task cap that is not a whole number',
    async () => {
      const root = host(20 * 1024);
      fs.mkdirSync(lineDir(root), { recursive: true });
      fs.writeFileSync(path.join(lineDir(root), 'limits.json'), '{"tasksMax": 64.5}');
      const rec = path.join(root, 'rec');
      const r = await lineRun(root, ['run', '--cpu', '1', '--mem', '1G', '--', path.join(root, 'payload.sh'), rec, '0'])
        .done;
      expect(r.code).toBe(2);
      expect(r.stderr).toMatch(/tasksMax must be an integer from 64 to 9999999/);
      expect(fs.existsSync(rec)).toBe(false);
    },
    scaledTimeout(20_000),
  );
});

describe('stallStep', () => {
  const since = NOW - 60_000;
  const stall = { at: NOW - 1_000, where: 'user slice' as const, roomMiB: 0, holders: [] };
  it.each<[string, { stalledSince?: number; stall?: typeof stall }, boolean, number, string]>([
    ['starts the clock at the first shortfall', {}, true, NOW, 'start'],
    ['waits until the shortfall has lasted the bound', { stalledSince: since }, true, NOW, 'none'],
    ['records the stall once it has lasted the bound', { stalledSince: since - 600_000 }, true, NOW, 'record'],
    ['records an episode only once', { stalledSince: since - 600_000, stall }, true, NOW, 'none'],
    [
      'clears the episode, its record included, once the shortfall ends',
      { stalledSince: since, stall },
      false,
      NOW,
      'clear',
    ],
    ['starts a new episode when the shortfall returns', {}, true, NOW + 1, 'start'],
    ['does nothing for a run that never stalled', {}, false, NOW, 'none'],
  ])('%s', (_name, t, short, now, expected) => {
    expect(stallStep(t, short, now, 600_000)).toBe(expected);
  });
});

describe('outsideShortfall', () => {
  // The slice has 5000 MiB after the floor; the head needs 6144 MiB; a backfilled run declared 2048 MiB.
  const r = reading({ slice: slice(11_400) });
  const head = ticket('head', 'worker', 2, 6_144);
  const follower = running(ticket('f', 'worker', 1, 2_048));
  it.each<[string, number, ReturnType<typeof outsideShortfall>]>([
    [
      'finds the memory held outside the line when the run behind the head holds little of its declaration',
      100,
      { where: 'user slice', roomMiB: 5_000 },
    ],
    ['credits a run with the memory it holds, which could make room for the head', 2_000, null],
  ])('%s', (_name, held, expected) => {
    expect(outsideShortfall(head, [follower], r, limits, () => held)).toEqual(expected);
  });
});

describe('heldByRun', () => {
  const me = process.getuid?.() ?? 0;
  const inSlice = `/user.slice/user-${me}.slice/user@${me}.service/app.slice/heavy-run-p1-a-job-1-1.scope`;
  const outside = '/system.slice/ci-runner.service/heavy-run-p2-b-job-2-2.scope';
  const MiB = 2 ** 20;
  /** A running 2048 MiB worker whose scope, when given, has these memory files. */
  function worker(cgroup: string | null, mem?: { current: number; inactive: number; slab: number }): Ticket {
    if (cgroup === null) return running(ticket('w', 'worker', 1, 2_048));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heavy-scope-'));
    roots.push(dir);
    if (mem) {
      fs.writeFileSync(path.join(dir, 'memory.current'), `${mem.current}\n`);
      fs.writeFileSync(
        path.join(dir, 'memory.stat'),
        `anon 1\ninactive_file ${mem.inactive}\nslab_reclaimable ${mem.slab}\n`,
      );
    }
    return running(ticket('w', 'worker', 1, 2_048, { scope: { cgroup, dir } }));
  }
  it.each<
    [
      string,
      string | null,
      { current: number; inactive: number; slab: number } | undefined,
      'host' | 'user slice',
      number,
    ]
  >([
    ['a run with no recorded scope gives back nothing it can be shown to hold', null, undefined, 'user slice', 0],
    [
      'a scope outside the user slice gives nothing back to the slice',
      outside,
      { current: 1_500 * MiB, inactive: 400 * MiB, slab: 100 * MiB },
      'user slice',
      0,
    ],
    [
      'the same scope gives the host what it holds less reclaimable cache and slab',
      outside,
      { current: 1_500 * MiB, inactive: 400 * MiB, slab: 100 * MiB },
      'host',
      1_000,
    ],
    [
      'a scope in the slice is credited whole MiB, rounded down',
      inSlice,
      { current: 1_000 * MiB + MiB - 1, inactive: 0, slab: 0 },
      'user slice',
      1_000,
    ],
    ['a scope that cannot be read is credited nothing', inSlice, undefined, 'user slice', 0],
    [
      'a scope is never credited more than its declaration',
      inSlice,
      { current: 3_000 * MiB, inactive: 0, slab: 0 },
      'user slice',
      2_048,
    ],
  ])('%s', (_name, cgroup, mem, where, expected) => {
    expect(heldByRun(worker(cgroup, mem), where)).toBe(expected);
  });

  it('a backfilled worker outside the slice, or one whose scope is not recorded yet, does not clear a stall', () => {
    const r = reading({ slice: slice(11_400) });
    const head = ticket('head', 'worker', 2, 6_144);
    const followers = [worker(null), worker(outside, { current: 2_000 * MiB, inactive: 0, slab: 0 })];
    expect(outsideShortfall(head, followers, r, limits, heldByRun)).toEqual({ where: 'user slice', roomMiB: 5_000 });
  });
});

describe('heavy-run stalls', () => {
  /** A process under the fake /proc: its cgroup, resident memory, name, command line and working directory. */
  function fakeProcess(root: string, pid: number, cgroup: string, rssMiB: number, cmdline: string[]): void {
    const dir = path.join(root, 'proc', String(pid));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'cgroup'), `0::${cgroup}\n`);
    fs.writeFileSync(path.join(dir, 'status'), `Name:\tx\nVmRSS:\t ${rssMiB * 1024} kB\n`);
    fs.writeFileSync(path.join(dir, 'comm'), `${path.basename(cmdline[0])}\n`);
    fs.writeFileSync(path.join(dir, 'cmdline'), cmdline.join('\0') + '\0');
    fs.symlinkSync(path.join(root, `wt-${pid}`), path.join(dir, 'cwd'));
  }

  it(
    "admits a later run that fits past a head that cannot, and records the head's stall once, naming what holds the memory",
    async () => {
      // A 40 GiB slice holding 36000 MiB leaves 4960 MiB, 864 MiB after the 4 GiB floor: 512 MiB fits, 3 GiB never does.
      const root = host(20 * 1024, 0, { maxMiB: 40 * 1024, currentMiB: 36_000 });
      fs.mkdirSync(lineDir(root), { recursive: true });
      fs.writeFileSync(path.join(lineDir(root), 'limits.json'), '{"stallNoticeMinutes": 0}');
      fakeProcess(root, 4242, `${APP}/idle-editor.scope`, 3_000, [
        '/usr/bin/node',
        '/opt/app/acme-secret.js',
        '--useNodeIpc',
      ]);
      fakeProcess(root, 4343, `${APP}/heavy-run-p1-abc-test-safe-9-1.scope`, 5_000, ['/usr/bin/node', 'vitest.mjs']);
      fakeProcess(root, 4444, '/system.slice/docker-1.scope', 9_000, ['/usr/bin/python3', '/opt/job.py']);
      fakeProcess(root, 4545, `${APP}/shell.scope`, 100, ['/usr/bin/python3', '-W', 'ignore', '-c', 'secret-token']);
      const rec = path.join(root, 'rec');
      const head = lineRun(root, [
        'run',
        '--cpu',
        '1',
        '--mem',
        '3G',
        '--label',
        'head',
        '--',
        path.join(root, 'payload.sh'),
        rec,
        '0',
      ]);
      await waitFor(() => tickets(root).length === 1);
      const small = await lineRun(root, [
        'run',
        '--cpu',
        '1',
        '--mem',
        '512M',
        '--label',
        'small',
        '--',
        path.join(root, 'payload.sh'),
        rec,
        '0',
      ]).done;
      expect(small.code, small.stderr).toBe(0);
      expect(readTicket(root)?.passedBy).toBe(1);
      await waitFor(() => readTicket(root)?.stall !== undefined);
      await status(root);
      await status(root);
      const events = journalEvents(root);
      expect(events.filter((e) => e === 'stalled')).toHaveLength(1);
      const out = await lineRun(root, ['stalls']).done;
      expect(out.code, out.stderr).toBe(0);
      const lines = out.stdout.trim().split('\n');
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(
        /^p\d+-[a-z0-9]+-[a-z0-9]+\theavy-run line: head has waited .* for 3072 MiB, with 864 MiB free in the user slice after the floor.*Largest: node \(pid 4242, 3000 MiB, \S+wt-4242\); python3 \(pid 4545, 100 MiB/,
      );
      expect(lines[0]).not.toMatch(/4343|4444|secret-token|ignore/);
      for (const text of [
        lines[0],
        await status(root),
        fs.readFileSync(path.join(lineDir(root), 'journal.log'), 'utf8'),
      ]) {
        expect(text).toMatch(/pid 4242|"pid":4242/);
        expect(text).not.toMatch(/acme-secret|secret-token/);
      }
      expect(spans(rec)).toHaveLength(1);
      head.child.kill('SIGTERM');
      await head.done;
    },
    scaledTimeout(20_000),
  );
});

describe('heavy-run nesting', () => {
  it.each<{ name: string; inner: string }>([
    { name: 'a run declaring no more than it', inner: '--cpu 1 --mem 1G' },
    { name: 'a run declaring more than it', inner: '--cpu 4 --mem 1G' },
  ])(
    '$name, started inside an admitted run, is refused naming that run, and starts nothing',
    async ({ inner }) => {
      const root = host(20 * 1024);
      const rec = path.join(root, 'rec');
      const outer = script(
        root,
        'outer.sh',
        `${HEAVY_RUN} run ${inner} -- ${path.join(root, 'payload.sh')} ${rec} 0\necho "inner $?" >>${rec}`,
      );
      const r = await lineRun(root, ['run', '--cpu', '2', '--mem', '2G', '--label', 'outer job', '--', outer]).done;
      expect(r.code, r.stderr).toBe(0);
      expect(fs.readFileSync(rec, 'utf8')).toBe('inner 2\n');
      expect(r.stderr).toMatch(
        /refused: this command runs inside the admitted run p\d+-[a-z0-9]+ \(outer job\), whose scope already holds it; run it directly/,
      );
      expect(journalEvents(root).filter((e) => e === 'joined')).toHaveLength(1);
    },
    scaledTimeout(20_000),
  );

  it(
    'a run whose environment names an admitted run that is gone is refused, and joins no line',
    async () => {
      const root = host(20 * 1024);
      const rec = path.join(root, 'rec');
      const r = await lineRun(
        root,
        ['run', '--cpu', '1', '--mem', '1G', '--', path.join(root, 'payload.sh'), rec, '0'],
        {
          HEAVY_LINE_HOLD: 'p4242-gone',
          HEAVY_LINE_LABEL: 'test-safe',
        },
      ).done;
      expect(r.code).toBe(2);
      expect(r.stderr).toMatch(/inside the admitted run p4242-gone \(test-safe\)/);
      expect(fs.existsSync(rec)).toBe(false);
      expect(tickets(root)).toEqual([]);
      expect(fs.existsSync(path.join(lineDir(root), 'journal.log'))).toBe(false);
    },
    scaledTimeout(20_000),
  );

  it(
    'a run started below an admitted run that has no scope of its own, with its environment cleaned away, is refused naming that run',
    async () => {
      const root = host(20 * 1024);
      const rec = path.join(root, 'rec');
      const outer = script(
        root,
        'outer.sh',
        `env -u HEAVY_LINE_HOLD -u HEAVY_LINE_LABEL -u HEAVY_LINE_ADMISSION ${HEAVY_RUN} run --cpu 1 --mem 1G -- true\necho "inner $?" >>${rec}`,
      );
      const r = await lineRun(root, ['run', '--cpu', '2', '--mem', '2G', '--label', 'outer job', '--', outer]).done;
      expect(r.code, r.stderr).toBe(0);
      expect(fs.readFileSync(rec, 'utf8')).toBe('inner 2\n');
      expect(r.stderr).toMatch(
        /refused: this command runs inside the admitted run p\d+-[a-z0-9]+ \(outer job\), whose scope already holds it/,
      );
      expect(journalEvents(root).filter((e) => e === 'joined')).toHaveLength(1);
    },
    scaledTimeout(20_000),
  );

  it(
    'an admitted run enters once: a forged admission, a second entry and none at all are refused',
    async () => {
      const root = host(20 * 1024);
      const rec = path.join(root, 'rec');
      const enter = `${HEAVY_RUN} enter`;
      const outer = script(
        root,
        'outer.sh',
        [
          `HEAVY_LINE_ADMISSION="\${HEAVY_LINE_ADMISSION%:*}:00000000000000000000000000000000" ${enter}; echo "forged $?" >>${rec}`,
          `${enter}; echo "first $?" >>${rec}`,
          `${enter}; echo "second $?" >>${rec}`,
          `env -u HEAVY_LINE_ADMISSION ${enter}; echo "none $?" >>${rec}`,
        ].join('\n'),
      );
      const r = await lineRun(root, ['run', '--cpu', '1', '--mem', '1G', '--label', 'once', '--', outer]).done;
      expect(r.code, r.stderr).toBe(0);
      expect(fs.readFileSync(rec, 'utf8')).toBe('forged 2\nfirst 0\nsecond 2\nnone 2\n');
      expect(r.stderr).toMatch(/the admission of run p\d+-[a-z0-9]+ \(once\) was already used/);
      expect(journalEvents(root)).toEqual(['joined', 'admitted', 'entered', 'released']);
    },
    scaledTimeout(20_000),
  );

  it(
    'a process outside the run cannot use its admission, which status never prints',
    async () => {
      const root = host(20 * 1024);
      const rec = path.join(root, 'rec');
      const go = path.join(root, 'go');
      const outer = script(
        root,
        'outer.sh',
        `while [ ! -e ${go} ]; do sleep 0.05; done\n${HEAVY_RUN} enter; echo "inside $?" >>${rec}`,
      );
      const run = lineRun(root, ['run', '--cpu', '1', '--mem', '1G', '--label', 'own', '--', outer]);
      await waitFor(() => readTicket(root)?.payload !== undefined);
      const held = readTicket(root);
      const out = await lineRun(root, ['status', '--json']).done;
      expect(out.stdout).toContain(held?.id);
      expect(out.stdout).not.toContain(held?.admission);
      const outside = await lineRun(root, ['enter'], { HEAVY_LINE_ADMISSION: `${held?.id}:${held?.admission}` }).done;
      expect(outside.code).toBe(2);
      expect(outside.stderr).toMatch(/this process does not run inside run p\d+-[a-z0-9]+ \(own\)/);
      fs.writeFileSync(go, '');
      expect((await run.done).code).toBe(0);
      expect(fs.readFileSync(rec, 'utf8')).toBe('inside 0\n');
    },
    scaledTimeout(20_000),
  );
});

describe('heavy-run scope', () => {
  /** The caller in the user slice with a fake systemd: busctl moves it into the scope it asks for. */
  function inUserSlice(
    root: string,
    cgroupLimits: Record<string, number> = {},
    cgroup = HERDR,
  ): Record<string, string> {
    placeCaller(root, cgroup, cgroupLimits);
    fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
    fs.copyFileSync(path.resolve('scripts/__fixtures__/fake-busctl.sh'), path.join(root, 'bin/busctl'));
    fs.chmodSync(path.join(root, 'bin/busctl'), 0o755);
    return {
      PATH: `${path.join(root, 'bin')}:${process.env.PATH ?? ''}`,
      XDG_RUNTIME_DIR: root,
      SCOPE_LOG: path.join(root, 'scope.log'),
      MEMORY_SCOPE_TIMEOUT: '2',
    };
  }

  function outsideUserSlice(root: string, cgroupLimits: Record<string, number> = {}): Record<string, string> {
    placeCaller(root, CI_RUNNER, cgroupLimits);
    return {};
  }

  /** Writes where the command ran, at what oom_score_adj, and which of the scope settings reached it. */
  const where = (root: string, rec: string) =>
    script(
      root,
      'where.sh',
      `{ echo "cgroup $(cat "$MEMORY_SCOPE_ROOT/proc/self/cgroup")"; echo "adj $(cat "$MEMORY_SCOPE_ROOT/proc/self/oom_score_adj")"; echo "settings [\${MEMORY_SCOPE_REQUIRED:-}\${MEMORY_SCOPE_TASKS_MAX:-}\${MEMORY_SCOPE_CPU_WEIGHT:-}\${HEAVY_LINE_SCOPE_MEMORY_MAX:-}]"; } >` +
        JSON.stringify(rec),
    );

  const scopeRun = (root: string, rec: string, env: Record<string, string>, mem = '1536M') =>
    lineRun(root, ['run', '--cpu', '1', '--mem', mem, '--label', 'scope check', '--', where(root, rec)], env).done;

  it(
    'moves a run into a scope of its own, at its declared memory, a task cap, CPU weight 10 and oom_score_adj 1000, before its command starts; passes it none of those settings; and kills what it leaves there',
    async () => {
      const root = host(20 * 1024);
      const rec = path.join(root, 'rec');
      const r = await scopeRun(root, rec, inUserSlice(root));
      expect(r.code, r.stderr).toBe(0);
      const [call] = fs.readFileSync(path.join(root, 'scope.log'), 'utf8').trimEnd().split('\n');
      const unit = /StartTransientUnit \S+ ((heavy-run-p\d+-[a-z0-9]+-scope-check)-(\d+)-\d+\.scope) fail /.exec(call);
      expect(call).toBe(
        `--user call org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager StartTransientUnit ssa(sv)a(sa(sv)) ${unit?.[1]} fail 7 PIDs au 1 ${unit?.[3]} MemoryMax t ${1536 * 1024 ** 2} CPUWeight t 10 TasksMax t 2048 OOMPolicy s stop Description s ${unit?.[2]} CollectMode s inactive-or-failed 0`,
      );
      const scope = `/user.slice/user-${uid}.slice/user@${uid}.service/app.slice/${unit?.[1]}`;
      expect(fs.readFileSync(rec, 'utf8')).toBe(`cgroup 0::${scope}\nadj 1000\nsettings []\n`);
      expect(fs.readFileSync(path.join(root, 'fs/sys/fs/cgroup', scope, 'cgroup.kill'), 'utf8')).toBe('1');
    },
    scaledTimeout(20_000),
  );

  it.each<{
    name: string;
    place: (root: string) => Record<string, string>;
    mem?: string;
    scoped: boolean;
    refused?: RegExp;
  }>([
    {
      name: 'inside the user slice under a limit above its declaration, gets a scope of its own',
      place: (root) => inUserSlice(root, { [HERDR]: 8 * GiB }),
      scoped: true,
    },
    {
      name: 'inside the user slice under a limit below its declaration, is refused',
      place: (root) => inUserSlice(root, { [HERDR]: GiB }),
      scoped: false,
      refused:
        /\(1536 MiB\) is above the 1024 MiB memory limit of \/user\.slice\/.*herdr\.service, which it runs under$/m,
    },
    {
      name: 'with a 6G limit inside a 2G slice, declaring 4G, is refused, naming the 2G slice',
      place: (root) =>
        inUserSlice(root, { [TIGHT]: 2 * GiB, [`${TIGHT}/caller.service`]: 6 * GiB }, `${TIGHT}/caller.service`),
      mem: '4G',
      scoped: false,
      refused:
        /\(4096 MiB\) is above the 2048 MiB memory limit of \/user\.slice\/.*\/tight\.slice, which it runs under/,
    },
    {
      name: 'with a 6G limit under a 2G app.slice, which a scope of its own would share, declaring 4G, is refused, naming app.slice',
      place: (root) =>
        inUserSlice(root, { [APP]: 2 * GiB, [`${APP}/caller.service`]: 6 * GiB }, `${APP}/caller.service`),
      mem: '4G',
      scoped: false,
      refused: /\(4096 MiB\) is above the 2048 MiB memory limit of \/user\.slice\/.*\/app\.slice, which it runs under/,
    },
    {
      name: 'with a 6G limit inside a 2G slice, declaring less than 2G, gets a scope of its own',
      place: (root) =>
        inUserSlice(root, { [TIGHT]: 2 * GiB, [`${TIGHT}/caller.service`]: 6 * GiB }, `${TIGHT}/caller.service`),
      scoped: true,
    },
    {
      name: 'outside the user slice under a limit its declaration fits, stays under it',
      place: (root) => outsideUserSlice(root, { '/system.slice': 8 * GiB }),
      scoped: false,
    },
    {
      name: 'outside the user slice under a limit below its declaration, is refused',
      place: (root) => outsideUserSlice(root, { '/system.slice': GiB, [CI_RUNNER]: 8 * GiB }),
      scoped: false,
      refused: /\(1536 MiB\) is above the 1024 MiB memory limit of \/system\.slice, which it runs under/,
    },
    {
      name: 'outside the user slice with no memory limit at all, is refused',
      place: (root) => outsideUserSlice(root),
      scoped: false,
      refused: /outside the user slice with no memory limit above it/,
    },
  ])(
    'a run $name',
    async ({ place, mem, scoped, refused }) => {
      const root = host(20 * 1024);
      const rec = path.join(root, 'rec');
      const r = await scopeRun(root, rec, place(root), mem);
      expect(r.code, r.stderr).toBe(refused ? 70 : 0);
      expect(fs.existsSync(path.join(root, 'scope.log'))).toBe(scoped);
      if (refused) {
        expect(fs.existsSync(rec)).toBe(false);
        expect(r.stderr).toMatch(refused);
      } else {
        expect(fs.readFileSync(rec, 'utf8')).toMatch(/\nadj 1000\n/);
      }
    },
    scaledTimeout(20_000),
  );

  it.each<[string, (root: string) => Record<string, string>]>([
    ['in a scope of its own', (root) => inUserSlice(root)],
    ['under an outer limit', (root) => outsideUserSlice(root, { [CI_RUNNER]: 8 * GiB })],
  ])(
    'refuses a run whose oom_score_adj cannot be raised %s, and never starts it',
    async (_where, place) => {
      const root = host(20 * 1024);
      const rec = path.join(root, 'rec');
      const env = place(root);
      fs.chmodSync(path.join(root, 'fs/proc/self/oom_score_adj'), 0o444);
      const r = await scopeRun(root, rec, env);
      expect(r.code).toBe(70);
      expect(r.stderr).toMatch(/cannot run heavy-run-p\d+-[a-z0-9]+-scope-check at oom_score_adj 1000/);
      expect(fs.existsSync(rec)).toBe(false);
    },
    scaledTimeout(20_000),
  );

  it.each([
    ['refuses the scope', { SCOPE_START: 'refuse' }],
    ['never moves the run', { SCOPE_START: 'quiet' }],
    ['is not reachable', { XDG_RUNTIME_DIR: '' }],
  ])(
    'refuses a run, and never starts its command, when systemd %s',
    async (_how, extra) => {
      const root = host(20 * 1024);
      const rec = path.join(root, 'rec');
      const r = await lineRun(root, ['run', '--cpu', '1', '--mem', '1G', '--label', 'boxed', '--', where(root, rec)], {
        ...inUserSlice(root),
        ...extra,
      }).done;
      expect(r.code).toBe(70);
      expect(r.stderr).toMatch(/heavy-line: refused to start boxed: it could not be contained/);
      expect(fs.existsSync(rec)).toBe(false);
      expect(journalEvents(root)).toEqual(['joined', 'admitted', 'released']);
    },
    scaledTimeout(20_000),
  );

  it(
    "refuses a run started in another run's scope, from outside its process tree and with its environment cleaned away",
    async () => {
      const root = host(20 * 1024);
      const rec = path.join(root, 'rec');
      const outer = script(
        root,
        'outer.sh',
        `( ( env -u HEAVY_LINE_HOLD -u HEAVY_LINE_LABEL -u HEAVY_LINE_ADMISSION ${HEAVY_RUN} run --cpu 1 --mem 1G -- true; echo "inner $?" >${rec}.tmp; mv ${rec}.tmp ${rec} ) & )\nwhile [ ! -e ${rec} ]; do sleep 0.05; done`,
      );
      const r = await lineRun(
        root,
        ['run', '--cpu', '2', '--mem', '2G', '--label', 'outer job', '--', outer],
        inUserSlice(root),
      ).done;
      expect(r.code, r.stderr).toBe(0);
      expect(fs.readFileSync(rec, 'utf8')).toBe('inner 2\n');
      expect(r.stderr).toMatch(/refused: this command runs inside the admitted run p\d+-[a-z0-9]+ \(outer-job\)/);
      expect(journalEvents(root).filter((e) => e === 'joined')).toHaveLength(1);
    },
    scaledTimeout(20_000),
  );

  it(
    'starts a command only once the line has recorded it, and never once its launcher has died',
    async () => {
      const root = host(20 * 1024);
      const rec = path.join(root, 'rec');
      const env = inUserSlice(root);
      // The run's first process stops at oom_score_adj, a FIFO here, until the test opens it.
      const adj = path.join(root, 'fs/proc/self/oom_score_adj');
      fs.rmSync(adj);
      const mk = spawn('mkfifo', [adj]);
      await new Promise((r) => mk.on('close', r));
      const a = lineRun(root, ['run', '--cpu', '1', '--mem', '1G', '--', path.join(root, 'payload.sh'), rec, '0'], env);
      await waitFor(() => fs.existsSync(path.join(root, 'scope.log')));
      // Holding the line's lock keeps the line from recording the run.
      const held = path.join(root, 'lock-held');
      const release = path.join(root, 'lock-release');
      releases.push(() => fs.writeFileSync(release, ''));
      const holder = spawn('flock', [
        '-o',
        path.join(lineDir(root), 'line.lock'),
        'bash',
        '-c',
        'touch "$1"; while [ ! -e "$2" ]; do sleep 0.05; done',
        'hold',
        held,
        release,
      ]);
      children.push(holder);
      await waitFor(() => fs.existsSync(held));
      const fd = fs.openSync(adj, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
      await new Promise((r) => setTimeout(r, 1_000));
      expect(fs.existsSync(rec)).toBe(false);
      expect(a.child.exitCode).toBeNull();
      const killed = new Promise((r) => a.child.once('exit', r));
      a.child.kill('SIGKILL');
      await killed;
      const freed = new Promise((r) => holder.once('exit', r));
      fs.writeFileSync(release, '');
      await freed;
      await new Promise((r) => setTimeout(r, 500));
      fs.closeSync(fd);
      expect(fs.existsSync(rec)).toBe(false);
      expect(await status(root)).toMatch(/running \(0\):/);
      expect(journalEvents(root)).toContain('gone');
    },
    scaledTimeout(20_000),
  );

  it(
    'frees the place of a run whose launcher was killed, at the first pass after its command exits, by stopping what the command left in its scope',
    async () => {
      const root = host(20 * 1024);
      const go = path.join(root, 'go');
      // Stands in for the kernel: the left-behind process keeps the scope populated until its cgroup.kill is written.
      const left = script(
        root,
        'left.sh',
        [
          'scope="$MEMORY_SCOPE_ROOT/sys/fs/cgroup$(cut -d: -f3 "$MEMORY_SCOPE_ROOT/proc/self/cgroup")"',
          'echo "populated 1" >"$scope/cgroup.events"',
          'for _ in $(seq 400); do [ -s "$scope/cgroup.kill" ] && break; sleep 0.05; done',
          'echo "populated 0" >"$scope/cgroup.events"',
        ].join('\n'),
      );
      const cmd = script(
        root,
        'cmd.sh',
        `setsid ${left} </dev/null >/dev/null 2>&1 &\nwhile [ ! -e ${go} ]; do sleep 0.05; done`,
      );
      const a = lineRun(root, ['run', '--cpu', '1', '--mem', '1G', '--label', 'orphan', '--', cmd], inUserSlice(root));
      const events = () =>
        path.join(root, 'fs/sys/fs/cgroup', readTicket(root)?.scope?.cgroup ?? 'none', 'cgroup.events');
      await waitFor(() => fs.existsSync(events()) && fs.readFileSync(events(), 'utf8') === 'populated 1\n');
      const killed = new Promise((r) => a.child.once('exit', r));
      a.child.kill('SIGKILL');
      await killed;
      const payload = readTicket(root)?.payload?.pid ?? 0;
      fs.writeFileSync(go, '');
      await waitFor(() => {
        try {
          process.kill(payload, 0);
          return false;
        } catch {
          return true;
        }
      });
      expect(await status(root)).toMatch(/running \(0\):/);
      expect(journalEvents(root)).toContain('reaped');
    },
    scaledTimeout(20_000),
  );

  it(
    "keeps a finished run's place while its scope still holds a process, and frees it once the scope is empty",
    async () => {
      const root = host(20 * 1024);
      const lingering = script(
        root,
        'linger.sh',
        'echo "populated 1" >"$MEMORY_SCOPE_ROOT/sys/fs/cgroup$(cut -d: -f3 "$MEMORY_SCOPE_ROOT/proc/self/cgroup")/cgroup.events"',
      );
      const r = await lineRun(
        root,
        ['run', '--cpu', '1', '--mem', '1G', '--label', 'lingers', '--', lingering],
        inUserSlice(root),
      ).done;
      expect(r.code, r.stderr).toBe(0);
      expect(r.stderr).toMatch(/lingers left processes in its scope that did not stop; its place stays in the line/);
      expect(await status(root)).toMatch(/running \(1\):\n {2}lingers .*launcher gone, still running/);
      const events = path.join(root, 'fs/sys/fs/cgroup', readTicket(root)?.scope?.cgroup ?? 'none', 'cgroup.events');
      fs.writeFileSync(events, 'populated 0\n');
      expect(await status(root)).toMatch(/running \(0\):/);
      expect(journalEvents(root)).toContain('gone');
    },
    scaledTimeout(30_000),
  );
});

// Real cgroups and a real systemd user manager: what the fake scopes above cannot show. A CI runner has neither, so it
// skips these; they run on a host login, through scripts/test-safe.sh. Each run starts in a scope of its own, limited
// to 512M and 128 tasks, so even a regression stays small.
const liveScopes = (() => {
  if (!process.env.XDG_RUNTIME_DIR || spawnSync('systemd-run', ['--version']).status !== 0) return false;
  try {
    return /^0::\/user\.slice\/user-\d+\.slice\//.test(fs.readFileSync('/proc/self/cgroup', 'utf8'));
  } catch {
    return false;
  }
})();

describe.skipIf(!liveScopes)('heavy-run on real scopes', () => {
  function live(root: string, payload: string) {
    const child = spawn(
      'systemd-run',
      [
        '--user',
        '--scope',
        '--quiet',
        '-p',
        'MemoryMax=512M',
        '-p',
        'TasksMax=128',
        '--',
        HEAVY_RUN,
        'run',
        '--cpu',
        '1',
        '--mem',
        '64M',
        '--label',
        'live check',
        '--',
        'bash',
        payload,
      ],
      {
        env: {
          PATH: process.env.PATH ?? '',
          HOME: root,
          HEAVY_LINE_PROC_ROOT: root,
          XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? '',
        },
      },
    );
    children.push(child);
    let stderr = '';
    child.stderr?.on('data', (d: Buffer) => (stderr += d.toString()));
    const done = new Promise<{ code: number | null; stderr: string }>((resolve) =>
      child.on('close', (code) => resolve({ code, stderr })),
    );
    return { child, done };
  }

  it(
    'kills what a command leaves running in its scope once the command exits',
    async () => {
      const root = host(20 * 1024);
      const pidFile = path.join(root, 'left.pid');
      const r = await live(
        root,
        script(root, 'leave.sh', `setsid sleep 300 </dev/null >/dev/null 2>&1 &\necho $! >${pidFile}`),
      ).done;
      expect(r.code, r.stderr).toBe(0);
      const left = Number(fs.readFileSync(pidFile, 'utf8'));
      await waitFor(() => {
        try {
          process.kill(left, 0);
          return false;
        } catch {
          return true;
        }
      }, 5_000);
    },
    scaledTimeout(30_000),
  );

  it(
    "refuses a run started in another run's real scope, from outside its process tree and with its environment cleaned away",
    async () => {
      const root = host(20 * 1024);
      const rec = path.join(root, 'rec');
      const inner = script(
        root,
        'inner.sh',
        `( ( env -u HEAVY_LINE_HOLD -u HEAVY_LINE_LABEL -u HEAVY_LINE_ADMISSION ${HEAVY_RUN} run --cpu 1 --mem 64M -- true; echo "inner $?" >${rec}.tmp; mv ${rec}.tmp ${rec} ) & )\nwhile [ ! -e ${rec} ]; do sleep 0.05; done`,
      );
      const r = await live(root, inner).done;
      expect(r.code, r.stderr).toBe(0);
      expect(fs.readFileSync(rec, 'utf8')).toBe('inner 2\n');
      expect(r.stderr).toMatch(/refused: this command runs inside the admitted run p\d+-[a-z0-9]+ \(live-check\)/);
    },
    scaledTimeout(30_000),
  );
  it(
    'a pass stops what a run left in its scope once its launcher was killed and its command exited',
    async () => {
      const root = host(20 * 1024);
      const pidFile = path.join(root, 'left.pid');
      const go = path.join(root, 'go');
      const cmd = script(
        root,
        'orphan.sh',
        `setsid sleep 300 </dev/null >/dev/null 2>&1 &\necho $! >${pidFile}\nwhile [ ! -e ${go} ]; do sleep 0.05; done`,
      );
      const run = live(root, cmd);
      await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() !== '');
      const left = Number(fs.readFileSync(pidFile, 'utf8'));
      const killed = new Promise((r) => run.child.once('exit', r));
      run.child.kill('SIGKILL');
      await killed;
      const payload = readTicket(root)?.payload?.pid ?? 0;
      fs.writeFileSync(go, '');
      const gone = (pid: number) => () => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      };
      await waitFor(gone(payload));
      expect(gone(left)()).toBe(false);
      expect(await status(root)).toMatch(/running \(0\):/);
      await waitFor(gone(left), 5_000);
      expect(journalEvents(root)).toContain('reaped');
    },
    scaledTimeout(30_000),
  );
});
