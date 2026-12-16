/**
 * The host's one admission line for heavy commands: a caller declares a run's CPU and memory, waits until the host
 * has room for it, and runs it in a cgroup scope of its own, low in the CPU order. Host shells reach it through
 * scripts/heavy-run, the CLI at the bottom of this file.
 *
 * This file imports only node builtins and uses only erasable TypeScript, so Node runs it directly from a checkout
 * with no node_modules.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

export type HeavyClass = 'production' | 'worker';

type Holder = { kind: 'process'; pid: number; start: string };

export type Ticket = {
  v: 1;
  id: string;
  cls: HeavyClass;
  cpu: number;
  memMiB: number;
  label: string;
  holder: Holder;
  joinedAt: number;
  admittedAt: number | null;
  /** The command's first process, recorded before it may start. */
  payload?: { pid: number; start: string };
  /** The run's own scope; absent when the run stays under a memory limit its caller already had. */
  scope?: { cgroup: string; dir: string };
  reason?: string;
  /** Why the line can no longer ever admit this waiting run. */
  refused?: string;
  /** The single-use admission its command may enter with once, and when it did. */
  admission?: string;
  entered?: number;
  /** Set on a pass's copy, never stored: the launcher is gone and the run lives on. */
  launcherGone?: boolean;
  /** How many runs the line admitted past this one while it waited. */
  passedBy?: number;
  /** Since when this run, at the head of the line, has waited on memory that no admitted run holds. */
  stalledSince?: number;
  /** Recorded once, when that wait passed the line's stall bound. */
  stall?: Stall;
};

export type Stall = {
  at: number;
  where: 'host' | 'user slice';
  roomMiB: number;
  holders: { pid: number; name: string; rssMiB: number; cwd: string }[];
};

export type Reading = {
  at: number;
  nproc: number;
  cpuSome10: number;
  idleCpus: number | null;
  memAvailableMiB: number;
  memTotalMiB: number;
  /** The user slice's memory limit, the room under it and its memory pressure; null when it sets no limit. */
  slice: { maxMiB: number; headroomMiB: number; memSome10: number } | null;
};

type Limits = {
  totalCpuCap: number;
  workerCpuCap: number;
  pressureLimit: Record<HeavyClass, number>;
  memFloorMiB: number;
  memoryPressure: number;
  cpuRoomFactor: number;
  startupMs: number;
  readingMaxAgeMs: number;
  tasksMax: number;
  cpuWeight: number;
  /** How many runs may be admitted past a waiting run before the line holds for it while anything runs. */
  backfillPasses: number;
  /** How long the head may wait on memory no admitted run holds before the line records a stall for the operator. */
  stallNoticeMs: number;
};

const CLASS_RANK: Record<HeavyClass, number> = { production: 0, worker: 1 };
/** A run scope's unit is named after this prefix and the run's id, so any process can tell it runs inside one. */
const SCOPE_PREFIX = 'heavy-run-';
const IN_RUN_SCOPE = /(?:^|\/)heavy-run-(p\d+-[a-z0-9]+)-([a-z0-9-]*?)-\d+-\d+\.scope(?:\/|$)/;
/** How long a finished run's launcher waits for its scope to empty before it leaves the place to the line's passes. */
const SCOPE_DRAIN_MS = 5_000;
/** How long a pass, under the line's lock, waits for an orphaned scope it killed to empty. */
const REAP_WAIT_MS = 1_000;

export function limitsFor(nproc: number, memTotalMiB: number): Limits {
  const workerCpuCap = Math.max(1, Math.floor(nproc * 0.5));
  return {
    totalCpuCap: Math.max(1, Math.floor(nproc * 0.75)),
    workerCpuCap,
    pressureLimit: { production: 60, worker: 30 },
    memFloorMiB: Math.max(4096, Math.round(memTotalMiB * 0.1)),
    memoryPressure: 10,
    cpuRoomFactor: 0.8,
    startupMs: 60_000,
    readingMaxAgeMs: 15_000,
    tasksMax: 2048,
    cpuWeight: 10,
    // Every run declares at least one CPU, so this is one full line of worker runs.
    backfillPasses: workerCpuCap,
    stallNoticeMs: 10 * 60_000,
  };
}

/** Why a declaration can never be admitted on this host, or null when it can. */
export function refusal(cls: HeavyClass, cpu: number, memMiB: number, reading: Reading, limits: Limits): string | null {
  if (!(cpu > 0) || !(memMiB > 0)) return 'declare a positive CPU count and memory size';
  const cap = cls === 'worker' ? Math.min(limits.workerCpuCap, limits.totalCpuCap) : limits.totalCpuCap;
  if (cpu > cap) return `${cls} runs may declare at most ${cap} CPUs on this host, not ${cpu}`;
  const maxMem = reading.memTotalMiB - limits.memFloorMiB;
  if (memMiB > maxMem) return `runs may declare at most ${maxMem} MiB on this host, not ${memMiB}`;
  if (cls === 'worker' && reading.slice) {
    const maxSlice = reading.slice.maxMiB - limits.memFloorMiB;
    if (memMiB > maxSlice)
      return `worker runs may declare at most ${maxSlice} MiB under the user slice's limit, not ${memMiB}`;
  }
  return null;
}

type Decision = { admit: string[]; reasons: Map<string, string>; passed: Map<string, number> };

function orderWaiting(tickets: Ticket[]): Ticket[] {
  return tickets
    .filter((t) => t.admittedAt === null && !t.refused)
    .sort((a, b) => CLASS_RANK[a.cls] - CLASS_RANK[b.cls] || a.joinedAt - b.joinedAt || (a.id < b.id ? -1 : 1));
}

/**
 * Admits waiting runs in order (production before worker, then arrival). A run that does not fit lets later runs that
 * do fit go past it, until backfillPasses runs have; from then on it holds everyone behind it while anything runs, so
 * the room that running runs free comes to it first. On an empty line holding would free nothing, so one run that fits
 * may still go past it at a time.
 */
export function decide(tickets: Ticket[], reading: Reading | null, now: number, limits: Limits): Decision {
  const running = tickets.filter((t) => t.admittedAt !== null);
  const waiting = orderWaiting(tickets);
  const reasons = new Map<string, string>();
  const admit: string[] = [];
  const passed = new Map<string, number>();
  if (!reading || now - reading.at > limits.readingMaxAgeMs) {
    for (const t of waiting) reasons.set(t.id, 'no fresh host reading');
    return { admit, reasons, passed };
  }
  const passedBy = (t: Ticket) => (t.passedBy ?? 0) + (passed.get(t.id) ?? 0);
  const skipped: Ticket[] = [];
  let heldFor: Ticket | null = null;
  for (const t of waiting) {
    if (!heldFor) {
      const why = misfit(t, running, reading, now, limits);
      if (why !== null) {
        reasons.set(t.id, why);
        skipped.push(t);
        continue;
      }
      if (running.length > 0) heldFor = skipped.find((s) => passedBy(s) >= limits.backfillPasses) ?? null;
      if (!heldFor) {
        admit.push(t.id);
        running.push({ ...t, admittedAt: now });
        for (const s of skipped) passed.set(s.id, (passed.get(s.id) ?? 0) + 1);
        continue;
      }
    }
    reasons.set(
      t.id,
      `behind ${heldFor.label} (${heldFor.cls}), which ${passedBy(heldFor)} runs have passed, so the line holds for it`,
    );
  }
  return { admit, reasons, passed };
}

function sum(ts: Ticket[], f: (t: Ticket) => number): number {
  return ts.reduce((n, t) => n + f(t), 0);
}

function misfit(t: Ticket, running: Ticket[], r: Reading, now: number, l: Limits): string | null {
  const workers = running.filter((x) => x.cls === 'worker');
  const usedCpu = sum(running, (x) => x.cpu);
  if (usedCpu + t.cpu > l.totalCpuCap) {
    return `declared CPUs ${usedCpu} running + ${t.cpu} > ${l.totalCpuCap} line cap`;
  }
  const workerCpu = sum(workers, (x) => x.cpu);
  if (t.cls === 'worker' && workerCpu + t.cpu > l.workerCpuCap) {
    return `declared worker CPUs ${workerCpu} running + ${t.cpu} > ${l.workerCpuCap} worker cap`;
  }
  const limit = l.pressureLimit[t.cls];
  if (r.cpuSome10 >= limit) {
    return `host CPU pressure ${r.cpuSome10.toFixed(0)}% >= ${limit}% ${t.cls} limit`;
  }
  const memRoom = r.memAvailableMiB - l.memFloorMiB - sum(running, (x) => x.memMiB);
  if (memRoom < t.memMiB) {
    return `memory: ${Math.max(0, memRoom)} MiB free after the floor and running declarations < ${t.memMiB} MiB`;
  }
  // A host shell's run lives in the user slice, whose limit can fire with the host far from full.
  if (t.cls === 'worker' && r.slice) {
    if (r.slice.memSome10 >= l.memoryPressure) {
      return `user slice memory pressure ${r.slice.memSome10.toFixed(0)}% >= ${l.memoryPressure}% limit`;
    }
    const sliceRoom = r.slice.headroomMiB - l.memFloorMiB - sum(workers, (x) => x.memMiB);
    if (sliceRoom < t.memMiB) {
      return `user slice memory: ${Math.max(0, sliceRoom)} MiB under its limit after the floor and running worker declarations < ${t.memMiB} MiB`;
    }
  }
  if (running.length > 0) {
    if (r.idleCpus === null) return 'no idle-CPU reading yet';
    const starting = sum(
      running.filter((x) => now - (x.admittedAt ?? now) < l.startupMs),
      (x) => x.cpu,
    );
    const room = r.idleCpus * l.cpuRoomFactor - starting;
    if (room < t.cpu) return `idle CPUs ${Math.max(0, room).toFixed(1)} < ${t.cpu} declared`;
  }
  return null;
}

function cleanLabel(label: string): string {
  return label.replace(/[^\w .:/@+-]/g, '_').slice(0, 80);
}

/** A size in bytes, K, M, G or T, read as memory-scope.sh reads one, in whole MiB rounded up; null otherwise. */
function parseMemMiB(s: string): number | null {
  const m = /^([1-9][0-9]{0,14})([KMGT]?)$/.exec(s.trim());
  if (!m) return null;
  const unit = { '': 1n, K: 1024n, M: 1024n ** 2n, G: 1024n ** 3n, T: 1024n ** 4n }[m[2] as '' | 'K' | 'M' | 'G' | 'T'];
  const bytes = BigInt(m[1]) * unit;
  if (bytes >= 2n ** 63n) return null;
  return Number((bytes + 1024n ** 2n - 1n) / 1024n ** 2n);
}

function defaultLineDir(): string {
  return process.env.HEAVY_LINE_DIR || path.join(os.homedir(), '.local', 'state', 'nanoclaw', 'heavy-line');
}

/** HEAVY_LINE_PROC_ROOT prefixes the host readings (/proc and the user slice's files), for tests. */
function procRoot(): string {
  return process.env.HEAVY_LINE_PROC_ROOT ?? '';
}

/** MEMORY_SCOPE_ROOT prefixes this process's /proc/self and /sys/fs/cgroup, as it does for memory-scope.sh, for tests. */
function scopeRoot(): string {
  return process.env.MEMORY_SCOPE_ROOT ?? '';
}

function ownCgroup(): string | null {
  try {
    return fs.readFileSync(`${scopeRoot()}/proc/self/cgroup`, 'utf8').trim().replace(/^0::/, '');
  } catch {
    return null;
  }
}

/** Start time of a live process (field 22 of /proc/<pid>/stat), or null when it is gone. */
function processStart(pid: number): string | null {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null;
  } catch {
    return null;
  }
}

function alive(p: { pid: number; start: string } | undefined): boolean {
  return p !== undefined && processStart(p.pid) === p.start;
}

/** The parent of a live process (field 4 of /proc/<pid>/stat), or null when it is gone. */
function processParent(pid: number): number | null {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    return Number.isInteger(ppid) ? ppid : null;
  } catch {
    return null;
  }
}

function ancestorsOf(pid: number): number[] {
  const out: number[] = [];
  for (let p = processParent(pid); p !== null && p > 1 && out.length < 256; p = processParent(p)) out.push(p);
  return out;
}

/** Whether a cgroup still holds a process; a cgroup that is gone holds none. */
function populated(dir: string): boolean {
  try {
    return /^populated 1$/m.test(fs.readFileSync(path.join(dir, 'cgroup.events'), 'utf8'));
  } catch {
    return false;
  }
}

/**
 * Kills every process in a cgroup and waits up to waitMs for it to empty; true once it is empty. A cgroup that is gone
 * is empty.
 */
async function killScope(dir: string, waitMs: number): Promise<boolean> {
  try {
    fs.writeFileSync(path.join(dir, 'cgroup.kill'), '1');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      process.stderr.write(`heavy-line: could not stop the processes in ${dir}: ${String(err)}\n`);
    }
  }
  const until = Date.now() + waitMs;
  while (populated(dir)) {
    if (Date.now() > until) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
}

/** The line's lock stayed held for the whole wait. */
class LockBusy extends Error {}

function runFlock(fd: number, args: string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn('flock', [...args, '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
    child.on('error', reject);
    child.on('exit', (code) => resolve(code ?? 1));
  });
}

function readTickets(lineDir: string): Ticket[] {
  const dir = path.join(lineDir, 'tickets');
  const out: Ticket[] = [];
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    try {
      const t = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as Ticket;
      if (t.v === 1) out.push(t);
    } catch {
      // A file another writer is renaming into place is read again on the next pass.
    }
  }
  return out;
}

/**
 * Where a waiting run's stall episode goes next: 'start' its clock, 'record' it once it has lasted the bound, 'clear'
 * it once the run no longer waits on memory outside the line, so a later shortfall is a new episode.
 */
export function stallStep(
  t: Pick<Ticket, 'stalledSince' | 'stall'>,
  short: boolean,
  now: number,
  noticeMs: number,
): 'none' | 'start' | 'record' | 'clear' {
  if (!short) return t.stalledSince === undefined && t.stall === undefined ? 'none' : 'clear';
  if (t.stalledSince === undefined) return 'start';
  if (t.stall || now - t.stalledSince < noticeMs) return 'none';
  return 'record';
}

class LineStore {
  readonly dir: string;

  constructor(dir: string = defaultLineDir()) {
    this.dir = dir;
    fs.mkdirSync(path.join(dir, 'tickets'), { recursive: true });
  }

  /**
   * Runs fn while holding the line's lock. flock(1) locks the open file description it inherits as fd 3, which this
   * process keeps open, so the lock outlives that short child and ends when the descriptor closes.
   */
  async withLock<T>(fn: () => T | Promise<T>, waitSeconds = 60): Promise<T> {
    const lock = path.join(this.dir, 'line.lock');
    const fd = fs.openSync(lock, 'a');
    try {
      const code = await runFlock(fd, ['-x', '-E', '75', '-w', String(waitSeconds)]).catch((err: unknown) => {
        throw new Error(`could not take ${lock}: ${err instanceof Error ? err.message : String(err)}`);
      });
      if (code === 75) throw new LockBusy(`${lock} stayed busy for ${waitSeconds} s`);
      if (code !== 0) throw new Error(`could not take ${lock} (flock exited ${code})`);
      return await fn();
    } finally {
      fs.closeSync(fd);
    }
  }

  tickets(): Ticket[] {
    return readTickets(this.dir);
  }

  ticket(id: string): Ticket | null {
    try {
      return JSON.parse(fs.readFileSync(this.ticketPath(id), 'utf8')) as Ticket;
    } catch {
      return null;
    }
  }

  private ticketPath(id: string): string {
    if (!/^[A-Za-z0-9._-]+$/.test(id)) throw new Error(`bad ticket id ${id}`);
    return path.join(this.dir, 'tickets', `${id}.json`);
  }

  write(t: Ticket): void {
    const p = this.ticketPath(t.id);
    fs.writeFileSync(`${p}.tmp`, JSON.stringify(t));
    fs.renameSync(`${p}.tmp`, p);
  }

  remove(id: string): void {
    fs.rmSync(this.ticketPath(id), { force: true });
  }

  journal(event: string, t: Ticket, extra: Record<string, unknown> = {}): void {
    const p = path.join(this.dir, 'journal.log');
    try {
      if (fs.statSync(p).size > 8 * 1024 * 1024) fs.renameSync(p, `${p}.1`);
    } catch {
      // No journal yet.
    }
    const line = {
      at: new Date().toISOString(),
      event,
      id: t.id,
      cls: t.cls,
      label: t.label,
      cpu: t.cpu,
      memMiB: t.memMiB,
      ...extra,
    };
    fs.appendFileSync(p, JSON.stringify(line) + '\n');
  }

  /**
   * Removes the tickets of runs that are over. A run is over once its launcher and its command have exited; what they
   * left in the run's own scope is killed first, so a detached process never holds a place. Call under the lock.
   */
  async prune(now: number): Promise<void> {
    for (const t of this.tickets()) {
      if (t.holder.kind !== 'process') continue;
      if (alive(t.holder) || alive(t.payload)) continue;
      let event = 'gone';
      if (t.scope && populated(t.scope.dir)) {
        if (!(await killScope(t.scope.dir, REAP_WAIT_MS))) continue;
        event = 'reaped';
      }
      this.remove(t.id);
      this.journal(event, t, runOrWait(t, now));
    }
  }

  private samplePath(): string {
    return path.join(this.dir, 'cpu-sample.json');
  }

  private cpuTimes(): { idle: number; total: number; nproc: number } | null {
    const stat = fs.readFileSync(`${procRoot()}/proc/stat`, 'utf8').split('\n');
    const fields = stat[0].trim().split(/\s+/).slice(1, 9).map(Number);
    const nproc = stat.filter((l) => /^cpu\d+ /.test(l)).length;
    if (fields.length < 8 || fields.some((n) => !Number.isFinite(n)) || !nproc) return null;
    return { idle: fields[3] + fields[4], total: fields.reduce((a, b) => a + b, 0), nproc };
  }

  /**
   * Makes sure a CPU sample at least a quarter second old exists, so the next reading can measure idle CPUs. Outside
   * the lock: it may sleep, and every caller under the lock must not.
   */
  async warmSample(now: number = Date.now()): Promise<void> {
    let at = -Infinity;
    try {
      at = (JSON.parse(fs.readFileSync(this.samplePath(), 'utf8')) as { at: number }).at;
    } catch {
      at = -Infinity;
    }
    if (now - at > 30_000) {
      const cur = this.cpuTimes();
      if (!cur) return;
      const tmp = `${this.samplePath()}.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify({ at: now, idle: cur.idle, total: cur.total, idleCpus: null, idleAt: now }));
      fs.renameSync(tmp, this.samplePath());
      at = now;
    }
    if (now - at < 300) await new Promise((r) => setTimeout(r, 300 - (now - at)));
  }

  /**
   * Reads host CPU pressure and available memory, the user slice's memory, and the idle CPUs since the previous
   * sample any caller took. Call under the lock.
   */
  async reading(now: number): Promise<Reading | null> {
    const root = procRoot();
    try {
      const psi = /some avg10=([\d.]+)/.exec(fs.readFileSync(`${root}/proc/pressure/cpu`, 'utf8'));
      const mem = fs.readFileSync(`${root}/proc/meminfo`, 'utf8');
      const memKb = (k: string) => Number(new RegExp(`^${k}:\\s+(\\d+)`, 'm').exec(mem)?.[1]);
      const memAvailable = memKb('MemAvailable');
      const memTotal = memKb('MemTotal');
      const cur = this.cpuTimes();
      if (!psi || !cur || !Number.isFinite(memAvailable) || !Number.isFinite(memTotal)) return null;
      let prev: { at: number; idle: number; total: number; idleCpus: number | null; idleAt: number } | null = null;
      try {
        prev = JSON.parse(fs.readFileSync(this.samplePath(), 'utf8'));
      } catch {
        prev = null;
      }
      const age = prev ? now - prev.at : Infinity;
      let idleCpus: number | null = null;
      const save = (idle: number | null) =>
        fs.writeFileSync(
          this.samplePath(),
          JSON.stringify({ at: now, idle: cur.idle, total: cur.total, idleCpus: idle, idleAt: now }),
        );
      if (prev && age >= 250 && age <= 30_000 && cur.total > prev.total) {
        idleCpus = ((cur.idle - prev.idle) / (cur.total - prev.total)) * cur.nproc;
        save(idleCpus);
      } else if (prev && prev.idleCpus !== null && now - prev.idleAt <= 10_000) {
        idleCpus = prev.idleCpus;
      } else if (!prev || age > 30_000) {
        save(null);
      }
      return {
        at: now,
        nproc: cur.nproc,
        cpuSome10: Number(psi[1]),
        idleCpus,
        memAvailableMiB: Math.floor(memAvailable / 1024),
        memTotalMiB: Math.floor(memTotal / 1024),
        slice: sliceMemory(root),
      };
    } catch {
      return null;
    }
  }

  /** Limits for this host, with any overrides an operator wrote to limits.json in the line's directory. */
  limits(reading: Reading): Limits {
    const base = limitsFor(reading.nproc, reading.memTotalMiB);
    const file = path.join(this.dir, 'limits.json');
    if (!fs.existsSync(file)) return base;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    const num = (k: string, lo: number, hi: number, integer = false): number | undefined => {
      if (raw[k] === undefined) return undefined;
      const v = raw[k];
      if (typeof v !== 'number' || !(v >= lo && v <= hi) || (integer && !Number.isInteger(v)))
        throw new Error(`${file}: ${k} must be ${integer ? 'an integer' : 'a number'} from ${lo} to ${hi}`);
      return v;
    };
    const known = [
      'totalCpuCap',
      'workerCpuCap',
      'workerPressure',
      'productionPressure',
      'memFloorMiB',
      'memoryPressure',
      'tasksMax',
      'cpuWeight',
      'backfillPasses',
      'stallNoticeMinutes',
    ];
    const unknown = Object.keys(raw).filter((k) => !known.includes(k));
    if (unknown.length > 0) throw new Error(`${file}: unknown key ${unknown.join(', ')}`);
    const workerCpuCap = num('workerCpuCap', 1, reading.nproc) ?? base.workerCpuCap;
    const stallNoticeMinutes = num('stallNoticeMinutes', 0, 1440);
    return {
      ...base,
      totalCpuCap: num('totalCpuCap', 1, reading.nproc) ?? base.totalCpuCap,
      workerCpuCap,
      pressureLimit: {
        worker: num('workerPressure', 1, 100) ?? base.pressureLimit.worker,
        production: num('productionPressure', 1, 100) ?? base.pressureLimit.production,
      },
      memFloorMiB: num('memFloorMiB', 0, reading.memTotalMiB) ?? base.memFloorMiB,
      memoryPressure: num('memoryPressure', 1, 100) ?? base.memoryPressure,
      tasksMax: num('tasksMax', 64, 9_999_999, true) ?? base.tasksMax,
      cpuWeight: num('cpuWeight', 1, 10_000, true) ?? base.cpuWeight,
      backfillPasses: num('backfillPasses', 0, 1000, true) ?? workerCpuCap,
      stallNoticeMs: stallNoticeMinutes === undefined ? base.stallNoticeMs : stallNoticeMinutes * 60_000,
    };
  }

  /** One pass of the line. Call under the lock. */
  private async pass(now: number): Promise<{ tickets: Ticket[]; reading: Reading | null; decision: Decision }> {
    await this.prune(now);
    const own = this.tickets();
    const reading = await this.reading(now);
    const limits = reading ? this.limits(reading) : limitsFor(1, 0);
    if (reading) {
      for (const t of own) {
        if (t.admittedAt !== null || t.refused) continue;
        const why = refusal(t.cls, t.cpu, t.memMiB, reading, limits);
        if (why === null) continue;
        t.refused = why;
        this.write(t);
        this.journal('refused', t, { reason: why });
      }
    }
    const decision = decide(own, reading, now, limits);
    const head = orderWaiting(own).find((t) => !decision.admit.includes(t.id));
    const runningBefore = own.filter((t) => t.admittedAt !== null);
    for (const t of own) {
      if (decision.admit.includes(t.id)) continue;
      let changed = false;
      const reason = decision.reasons.get(t.id);
      if (reason !== undefined && reason !== t.reason) {
        t.reason = reason;
        changed = true;
      }
      const passed = decision.passed.get(t.id);
      if (passed) {
        t.passedBy = (t.passedBy ?? 0) + passed;
        changed = true;
      }
      if (t.admittedAt === null && !t.refused)
        changed = this.trackStall(t, t === head, runningBefore, reading, now, limits) || changed;
      if (changed) this.write(t);
    }
    // Admissions are written after the passes they charge, so a pass cut short never admits a run uncharged.
    for (const t of own) {
      if (!decision.admit.includes(t.id)) continue;
      t.admittedAt = now;
      delete t.reason;
      delete t.stalledSince;
      this.write(t);
      this.journal('admitted', t, { waitedMs: now - t.joinedAt });
    }
    for (const t of own) if (t.holder.kind === 'process' && !alive(t.holder)) t.launcherGone = true;
    return { tickets: own, reading, decision };
  }

  /**
   * Keeps a waiting run's stall clock: running while it is the head and would not fit even if every admitted run gave
   * back what it holds. Once that has lasted the stall bound, records the stall once per episode, naming what holds
   * the memory. True when the ticket changed.
   */
  private trackStall(
    t: Ticket,
    isHead: boolean,
    running: Ticket[],
    reading: Reading | null,
    now: number,
    limits: Limits,
  ): boolean {
    if (!reading) return false;
    const short = isHead ? outsideShortfall(t, running, reading, limits, heldByRun) : null;
    const step = stallStep(t, short !== null, now, limits.stallNoticeMs);
    if (step === 'none') return false;
    if (step !== 'record' || !short) {
      delete t.stall;
      if (step === 'start') t.stalledSince = now;
      else delete t.stalledSince;
      return true;
    }
    t.stall = { at: now, ...short, holders: memoryHolders(short.where) };
    this.journal('stalled', t, { waitedMs: now - t.joinedAt, stalledMs: now - (t.stalledSince ?? now), ...t.stall });
    return true;
  }

  async evaluate(
    now: number = Date.now(),
    waitSeconds = 60,
  ): Promise<{ tickets: Ticket[]; reading: Reading | null; decision: Decision }> {
    await this.warmSample(now);
    return this.withLock(() => this.pass(Date.now()), waitSeconds);
  }

  async join(t: Ticket, now: number = Date.now(), waitSeconds = 60): Promise<string | null> {
    return this.withLock(async () => {
      const reading = await this.reading(now);
      if (!reading) return 'the host gave no reading of its CPU and memory';
      const why = refusal(t.cls, t.cpu, t.memMiB, reading, this.limits(reading));
      if (why) return why;
      this.write(t);
      this.journal('joined', t);
      return null;
    }, waitSeconds);
  }

  /**
   * Records an admitted run's first process and its scope before that process may start the command, so the run's
   * place lasts as long as its scope does. False when the run has already left the line.
   */
  async recordStart(id: string, pid: number, scope: Ticket['scope']): Promise<boolean> {
    const start = processStart(pid);
    if (start === null) return false;
    return this.withLock(() => {
      const t = this.ticket(id);
      if (!t || t.admittedAt === null) return false;
      t.payload = { pid, start };
      if (scope) t.scope = scope;
      this.write(t);
      return true;
    });
  }

  /**
   * Uses an admitted run's single admission, "<ticket id>:<nonce>", which the line gives that run's command alone. A
   * command that enters the line's run a second way, such as a script that re-runs itself once admitted, calls this
   * first: a second use, a forged admission, none, or one from outside the run is refused, so one ticket admits
   * exactly one run. Inside the run means in its scope, or below its command when the run has no scope of its own.
   */
  async enter(admission: string, now: number = Date.now()): Promise<string | null> {
    const m = /^([A-Za-z0-9._-]+):([0-9a-f]{32})$/.exec(admission);
    if (!m) return 'there is no admission to enter with: this command was not started by the heavy-run line';
    const cgroup = ownCgroup();
    const up = [process.pid, ...ancestorsOf(process.pid)];
    return this.withLock(async () => {
      await this.prune(now);
      const t = this.ticket(m[1]);
      if (!t || t.admittedAt === null) return `run ${m[1]} is not admitted in the line`;
      if (t.admission !== m[2]) return `that admission does not belong to run ${t.id} (${t.label})`;
      const inside = t.scope
        ? cgroup !== null && (cgroup === t.scope.cgroup || cgroup.startsWith(`${t.scope.cgroup}/`))
        : t.payload !== undefined && up.includes(t.payload.pid);
      if (!inside) return `this process does not run inside run ${t.id} (${t.label})`;
      if (t.entered !== undefined)
        return `the admission of run ${t.id} (${t.label}) was already used: a run enters once`;
      t.entered = now;
      this.write(t);
      this.journal('entered', t);
      return null;
    });
  }

  async release(id: string, now: number = Date.now(), waitSeconds = 60): Promise<void> {
    await this.withLock(() => {
      const t = this.ticket(id);
      if (!t) return;
      this.remove(id);
      this.journal('released', t, runOrWait(t, now));
    }, waitSeconds);
  }
}

/**
 * The calling user's slice: its memory.max, the room under it, counting inactive page cache and reclaimable slab as
 * room since the kernel reclaims those before its OOM killer fires, and its memory pressure. Null when the slice sets
 * no limit; throws when it sets one this cannot read, so the reading fails rather than admitting blind.
 */
function sliceMemory(root: string): { maxMiB: number; headroomMiB: number; memSome10: number } | null {
  const uid = process.getuid?.();
  if (uid === undefined) return null;
  const dir = `${root}/sys/fs/cgroup/user.slice/user-${uid}.slice`;
  let max: string;
  try {
    max = fs.readFileSync(`${dir}/memory.max`, 'utf8').trim();
  } catch {
    return null;
  }
  if (max === 'max') return null;
  const stat = fs.readFileSync(`${dir}/memory.stat`, 'utf8');
  const field = (k: string) => Number(new RegExp(`^${k} (\\d+)$`, 'm').exec(stat)?.[1]);
  const limit = Number(max);
  const current = Number(fs.readFileSync(`${dir}/memory.current`, 'utf8').trim());
  const reclaimable = field('inactive_file') + field('slab_reclaimable');
  const memSome10 = Number(/some avg10=([\d.]+)/.exec(fs.readFileSync(`${dir}/memory.pressure`, 'utf8'))?.[1]);
  if (![limit, current, reclaimable, memSome10].every(Number.isFinite)) {
    throw new Error(`${dir}: unreadable memory accounting`);
  }
  const mib = 1024 * 1024;
  return {
    maxMiB: Math.floor(limit / mib),
    headroomMiB: Math.max(0, Math.floor((limit - (current - reclaimable)) / mib)),
    memSome10,
  };
}

/**
 * What a running run would give back to `where` on exit, as far as it can be measured: its scope's memory.current less
 * inactive page cache and reclaimable slab (counted as the slice's headroom counts them), and only when the scope lies
 * in that domain. Zero when the run has no recorded scope, its scope lies elsewhere, or the scope cannot be read, so a
 * stall is never cleared on room that may not appear.
 */
export function heldByRun(t: Ticket, where: Stall['where']): number {
  if (!t.scope) return 0;
  if (where === 'user slice' && !t.scope.cgroup.startsWith(`/user.slice/user-${process.getuid?.() ?? 0}.slice/`))
    return 0;
  try {
    const current = Number(fs.readFileSync(path.join(t.scope.dir, 'memory.current'), 'utf8'));
    const stat = fs.readFileSync(path.join(t.scope.dir, 'memory.stat'), 'utf8');
    const field = (k: string) => Number(new RegExp(`^${k} (\\d+)$`, 'm').exec(stat)?.[1]);
    const unreclaimable = current - field('inactive_file') - field('slab_reclaimable');
    if (!Number.isFinite(unreclaimable)) return 0;
    return Math.min(t.memMiB, Math.max(0, Math.floor(unreclaimable / 2 ** 20)));
  } catch {
    return 0;
  }
}

/**
 * Where the memory a waiting run needs is held outside the line: the room it would have if every run admitted before
 * this reading gave back what it holds still falls short.
 */
export function outsideShortfall(
  t: Ticket,
  running: Ticket[],
  r: Reading,
  l: Limits,
  held: (run: Ticket, where: Stall['where']) => number,
): { where: Stall['where']; roomMiB: number } | null {
  const hostRoom = r.memAvailableMiB - l.memFloorMiB;
  if (hostRoom + sum(running, (x) => held(x, 'host')) < t.memMiB)
    return { where: 'host', roomMiB: Math.max(0, hostRoom) };
  if (t.cls === 'worker' && r.slice) {
    const sliceRoom = r.slice.headroomMiB - l.memFloorMiB;
    if (sliceRoom + sum(running, (x) => held(x, 'user slice')) < t.memMiB) {
      return { where: 'user slice', roomMiB: Math.max(0, sliceRoom) };
    }
  }
  return null;
}

/** A process's name for the operator: its comm alone, since any part of its command line can carry a credential. */
function processName(dir: string): string {
  return cleanLabel(fs.readFileSync(path.join(dir, 'comm'), 'utf8').trim());
}

/** The processes holding the most resident memory where a stalled run needs room, outside every run's scope. */
function memoryHolders(where: Stall['where']): Stall['holders'] {
  const proc = `${procRoot()}/proc`;
  const slice = `/user.slice/user-${process.getuid?.() ?? 0}.slice/`;
  const out: Stall['holders'] = [];
  for (const entry of fs.readdirSync(proc)) {
    if (!/^\d+$/.test(entry)) continue;
    const dir = path.join(proc, entry);
    try {
      const cgroup = fs.readFileSync(path.join(dir, 'cgroup'), 'utf8').trim().replace(/^0::/, '');
      if (IN_RUN_SCOPE.test(cgroup) || (where === 'user slice' && !cgroup.startsWith(slice))) continue;
      const rssKb = Number(/^VmRSS:\s+(\d+)/m.exec(fs.readFileSync(path.join(dir, 'status'), 'utf8'))?.[1]);
      if (!(rssKb > 0)) continue;
      let cwd = '?';
      try {
        cwd = cleanLabel(fs.readlinkSync(path.join(dir, 'cwd')));
      } catch {
        // Another user's process: its working directory is not ours to read.
      }
      out.push({ pid: Number(entry), name: processName(dir), rssMiB: Math.round(rssKb / 1024), cwd });
    } catch {
      // The process exited while the walk read it.
    }
  }
  return out.sort((a, b) => b.rssMiB - a.rssMiB).slice(0, 8);
}

/** One line naming a recorded stall and what holds the memory, for status and the host's health sentinel. */
function stallSummary(t: Ticket, now: number): string {
  const s = t.stall;
  if (!s) return '';
  const held = s.holders.map((h) => `${h.name} (pid ${h.pid}, ${h.rssMiB} MiB, ${h.cwd})`).join('; ');
  return (
    `heavy-run line: ${t.label} has waited ${formatDuration(now - t.joinedAt)} at the head for ${t.memMiB} MiB, ` +
    `with ${s.roomMiB} MiB free in the ${s.where} after the floor, held by processes no heavy run owns. ` +
    `Largest: ${held || 'none readable'}. It starts once that memory is freed (scripts/heavy-run status).`
  );
}

function runOrWait(t: Ticket, now: number): Record<string, number> {
  return t.admittedAt === null ? { waitedMs: now - t.joinedAt } : { ranMs: now - t.admittedAt };
}

function standing(
  id: string,
  tickets: Ticket[],
  decision: Decision,
): { state: 'running' | 'waiting' | 'refused' | 'gone'; place?: number; reason?: string } {
  const t = tickets.find((x) => x.id === id);
  if (!t) return { state: 'gone' };
  if (t.refused) return { state: 'refused', reason: t.refused };
  if (t.admittedAt !== null || decision.admit.includes(id)) return { state: 'running' };
  const order = orderWaiting(tickets).filter((x) => !decision.admit.includes(x.id));
  return { state: 'waiting', place: order.findIndex((x) => x.id === id) + 1, reason: decision.reasons.get(id) };
}

function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** A recorded stall that still holds: its run waits, still at the head on memory outside the line. */
function stalled(t: Ticket): boolean {
  return t.admittedAt === null && t.stall !== undefined && t.stalledSince !== undefined;
}

function formatStatus(tickets: Ticket[], reading: Reading | null, now: number): string {
  const lines: string[] = [];
  if (reading) {
    const idle = reading.idleCpus === null ? '?' : reading.idleCpus.toFixed(1);
    const slice = reading.slice
      ? `; user slice: ${reading.slice.headroomMiB} of ${reading.slice.maxMiB} MiB free, memory pressure ${reading.slice.memSome10.toFixed(1)}%`
      : '';
    lines.push(
      `host: cpu pressure ${reading.cpuSome10.toFixed(1)}% (some avg10), ${idle}/${reading.nproc} CPUs idle, ${reading.memAvailableMiB} MiB available${slice}`,
    );
  } else {
    lines.push('host: no reading');
  }
  const who = (t: Ticket) => `pid ${t.holder.pid}${t.launcherGone ? ', launcher gone, still running' : ''}`;
  const running = tickets
    .filter((t) => t.admittedAt !== null)
    .sort((a, b) => (a.admittedAt ?? 0) - (b.admittedAt ?? 0));
  lines.push(`running (${running.length}):`);
  for (const t of running) {
    const since = ` for ${formatDuration(now - (t.admittedAt ?? now))}`;
    lines.push(`  ${t.label} [${t.cls}] ${t.cpu} CPU ${t.memMiB} MiB, ${who(t)}${since}`);
  }
  const waiting = orderWaiting(tickets);
  lines.push(`waiting (${waiting.length}):`);
  waiting.forEach((t, i) => {
    lines.push(
      `  ${i + 1}. ${t.label} [${t.cls}] ${t.cpu} CPU ${t.memMiB} MiB, ${who(t)}, waited ${formatDuration(now - t.joinedAt)}: ${t.reason ?? 'not judged yet'}`,
    );
    if (stalled(t)) lines.push(`     ${stallSummary(t, now)}`);
  });
  return lines.join('\n');
}

const USAGE = `usage: heavy-run run --cpu <n> --mem <size> [--label <text>] [--no-wait] -- <command> [args...]
       heavy-run status [--json]
       heavy-run stalls   (read-only: one line per stall that still holds: <run id>-<episode>, a tab, its summary)
       heavy-run enter    (inside an admitted run: use its single admission, once)`;

function fail(message: string, code = 2): never {
  process.stderr.write(`heavy-line: ${message}\n`);
  process.exit(code);
}

type RunArgs = { cpu: number; memMiB: number; label: string; noWait: boolean; command: string[] };

function parseRunArgs(argv: string[]): RunArgs {
  const dash = argv.indexOf('--');
  if (dash < 0 || dash === argv.length - 1) fail(`name the command after --\n${USAGE}`);
  const opts = argv.slice(0, dash);
  const out: RunArgs = { cpu: NaN, memMiB: NaN, label: '', noWait: false, command: argv.slice(dash + 1) };
  for (let i = 0; i < opts.length; i++) {
    const flag = opts[i];
    const value = () => opts[++i] ?? fail(`${flag} needs a value`);
    if (flag === '--cpu') out.cpu = Number(value());
    else if (flag === '--mem') {
      const v = value();
      out.memMiB =
        parseMemMiB(v) ?? fail(`--mem takes a size in bytes, K, M, G or T, such as 6G, not '${cleanLabel(v)}'`);
    } else if (flag === '--label') out.label = value();
    else if (flag === '--no-wait') out.noWait = true;
    else fail(`unknown option ${flag}\n${USAGE}`);
  }
  if (!(out.cpu > 0) || !Number.isFinite(out.memMiB))
    fail(`declare the whole run's need with --cpu and --mem\n${USAGE}`);
  out.label = cleanLabel(out.label || path.basename(out.command[0]));
  return out;
}

function scopeLabel(label: string): string {
  return (
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 40) || 'run'
  );
}

const here = path.dirname(fileURLToPath(import.meta.url));
const MEMORY_SCOPE = path.resolve(here, '../../container/skills/pr-review-loop/scripts/memory-scope.sh');

/** A run the line admitted but could not contain, so never started; and a run the line could not admit now. */
const UNCONTAINED = 70;
const BUSY = 75;

/**
 * Runs in the run's first process. It enters the run's scope (memory-scope.sh, strict), reports its pid and cgroup on
 * fd 3, and starts the command only once the launcher answers on fd 4 that it recorded both. A launcher that dies
 * first closes fd 4, and the command never starts.
 */
const WRAPPER = `. "$1" || exit 70
memory_scope_enter "$2" HEAVY_LINE_SCOPE_MEMORY_MAX "$3" || {
  echo "heavy-line: refused to start $4: it could not be contained" >&2
  exit 70
}
printf '%s %s\n' "$$" "$(cut -d: -f3 "\${MEMORY_SCOPE_ROOT:-}/proc/self/cgroup")" >&3
exec 3>&-
read -r go <&4 && [ "$go" = go ] || {
  echo "heavy-line: refused to start $4: the line did not record it" >&2
  exit 70
}
exec 4<&-
unset HEAVY_LINE_SCOPE_MEMORY_MAX MEMORY_SCOPE_CPU_WEIGHT MEMORY_SCOPE_TASKS_MAX MEMORY_SCOPE_REQUIRED
shift 4
exec "$@"`;

type ScopeLimits = { tasksMax: number; cpuWeight: number };

/**
 * Starts the admitted command through WRAPPER. When the command's first process ends, whatever is left in the run's
 * scope is killed; the result says whether the scope emptied, which is when the run's place may go.
 */
function runPayload(
  args: RunArgs,
  ticket: Ticket,
  store: LineStore,
  limits: ScopeLimits,
): Promise<{ status: number; emptied: boolean }> {
  if (!fs.existsSync(MEMORY_SCOPE)) {
    process.stderr.write(
      `heavy-line: refused to start ${args.label}: ${MEMORY_SCOPE} is missing, so it could not be contained\n`,
    );
    return Promise.resolve({ status: UNCONTAINED, emptied: true });
  }
  const unit = `${SCOPE_PREFIX}${ticket.id}-${scopeLabel(args.label)}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HEAVY_LINE_HOLD: ticket.id,
    HEAVY_LINE_LABEL: ticket.label,
    HEAVY_LINE_ADMISSION: ticket.admission ? `${ticket.id}:${ticket.admission}` : '',
    HEAVY_LINE_SCOPE_MEMORY_MAX: `${ticket.memMiB}M`,
    MEMORY_SCOPE_CPU_WEIGHT: String(limits.cpuWeight),
    MEMORY_SCOPE_TASKS_MAX: String(limits.tasksMax),
    MEMORY_SCOPE_REQUIRED: '1',
  };
  const argv = ['-c', WRAPPER, 'heavy-line', MEMORY_SCOPE, unit, `${ticket.memMiB}M`, args.label, ...args.command];
  return new Promise((resolve) => {
    const child = spawn('bash', argv, { stdio: ['inherit', 'inherit', 'inherit', 'pipe', 'pipe'], env });
    const gate = child.stdio[4] as NodeJS.WritableStream | null;
    let started = false;
    let scope: Ticket['scope'];
    let report = '';
    child.stdio[3]?.on('data', (d: Buffer) => {
      report += d.toString();
      const nl = report.indexOf('\n');
      if (nl < 0 || started) return;
      const [pidText, cgroup = ''] = report.slice(0, nl).split(' ');
      const pid = Number(pidText);
      const own = new RegExp(`/${unit}-${pid}-\\d+\\.scope$`);
      if (own.test(cgroup)) scope = { cgroup, dir: `${scopeRoot()}/sys/fs/cgroup${cgroup}` };
      store.recordStart(ticket.id, pid, scope).then(
        (ok) => {
          started = ok;
          gate?.end(ok ? 'go\n' : '');
        },
        () => gate?.end(''),
      );
    });
    const forward = (sig: NodeJS.Signals) => child.kill(sig);
    const sigs: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    for (const s of sigs) process.on(s, forward);
    child.on('error', (err) => {
      process.stderr.write(`heavy-line: could not start ${args.command[0]}: ${err.message}\n`);
      resolve({ status: 127, emptied: true });
    });
    child.on('close', (code, signal) => {
      for (const s of sigs) process.off(s, forward);
      let status = code ?? 128 + (signal ? (os.constants.signals[signal] ?? 0) : 0);
      if (started && (status === UNCONTAINED || status === BUSY)) {
        process.stderr.write(
          `heavy-line: ${args.label} exited ${status}, which the line keeps for its own answers; reporting 1\n`,
        );
        status = 1;
      }
      if (!scope) {
        resolve({ status, emptied: true });
        return;
      }
      void killScope(scope.dir, SCOPE_DRAIN_MS).then((emptied) => resolve({ status, emptied }));
    });
  });
}

/**
 * The admitted run this process runs inside, if any: named by HEAVY_LINE_HOLD, which every admitted command and
 * everything it starts inherits; by the run's scope, which a process cannot leave by cleaning its environment; or, for
 * a run that stays under its caller's limit and so has no scope, by descending from a live run's launcher or command.
 */
function enclosingRun(store: LineStore): { id: string; label?: string } | null {
  const hold = process.env.HEAVY_LINE_HOLD;
  if (hold) return { id: hold, label: process.env.HEAVY_LINE_LABEL };
  const cgroup = ownCgroup();
  if (cgroup === null) fail('cannot read this process cgroup, so cannot tell whether it runs inside an admitted run');
  const m = IN_RUN_SCOPE.exec(cgroup);
  if (m) return { id: m[1], label: m[2] };
  const up = new Set(ancestorsOf(process.pid));
  for (const t of store.tickets()) {
    if (t.admittedAt === null) continue;
    for (const p of [t.holder, t.payload]) {
      if (p && up.has(p.pid) && alive(p)) return { id: t.id, label: t.label };
    }
  }
  return null;
}

/**
 * Nothing started inside an admitted run may enter the line again, whether that run is live or gone: an entry from
 * inside is either a script that lost track of its own admission, which would otherwise nest without end, or work the
 * outer run's scope already holds.
 */
function refuseInsideRun(store: LineStore): void {
  const outer = enclosingRun(store);
  if (!outer) return;
  fail(
    `refused: this command runs inside the admitted run ${cleanLabel(outer.id)}${outer.label ? ` (${cleanLabel(outer.label)})` : ''}, whose scope already holds it; run it directly, without heavy-run or test-safe`,
  );
}

function hostReading(): Reading {
  return {
    at: Date.now(),
    nproc: os.cpus().length,
    cpuSome10: 0,
    idleCpus: null,
    memAvailableMiB: 0,
    memTotalMiB: Math.floor(os.totalmem() / 1024 / 1024),
    slice: null,
  };
}

async function run(args: RunArgs): Promise<number> {
  const store = new LineStore();
  refuseInsideRun(store);
  const start = processStart(process.pid);
  if (start === null) fail('cannot read this process start time from /proc');
  const now = Date.now();
  const ticket: Ticket = {
    v: 1,
    id: `p${process.pid}-${now.toString(36)}`,
    cls: 'worker',
    cpu: args.cpu,
    memMiB: args.memMiB,
    label: args.label,
    holder: { kind: 'process', pid: process.pid, start },
    joinedAt: now,
    admittedAt: null,
    admission: randomBytes(16).toString('hex'),
  };
  const lockWait = args.noWait ? 2 : 60;
  const busy = (err: unknown): number => {
    if (!(err instanceof LockBusy) || !args.noWait) throw err;
    process.stderr.write(`heavy-line: the line is busy (${err.message}); not waiting (--no-wait)\n`);
    return BUSY;
  };
  let refused: string | null;
  try {
    refused = await store.join(ticket, now, lockWait);
  } catch (err) {
    return busy(err);
  }
  if (refused) fail(refused);
  let leaving = false;
  const leave = (sig: NodeJS.Signals) => {
    leaving = true;
    void store.release(ticket.id).finally(() => process.exit(128 + (os.constants.signals[sig] ?? 0)));
  };
  const sigs: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const s of sigs) process.on(s, leave);
  let lastSaid = '';
  let lastSaidAt = 0;
  let reading: Reading | null;
  for (;;) {
    let pass: Awaited<ReturnType<LineStore['evaluate']>>;
    try {
      pass = await store.evaluate(Date.now(), lockWait);
    } catch (err) {
      const code = busy(err);
      await store.release(ticket.id, Date.now(), lockWait).catch(() => {});
      return code;
    }
    if (leaving) return 130;
    const s = standing(ticket.id, pass.tickets, pass.decision);
    if (s.state === 'running') {
      reading = pass.reading;
      break;
    }
    if (s.state === 'gone') fail('this run left the line without being admitted (its ticket was removed)');
    if (s.state === 'refused') {
      await store.release(ticket.id, Date.now(), lockWait).catch(() => {});
      fail(`refused: ${s.reason}`);
    }
    if (args.noWait) {
      await store.release(ticket.id, Date.now(), lockWait).catch(() => {});
      process.stderr.write(`heavy-line: no room now (${s.reason}); not waiting (--no-wait)\n`);
      return BUSY;
    }
    const said = `place ${s.place}: ${s.reason}`;
    const t = Date.now();
    if (said !== lastSaid || t - lastSaidAt >= 300_000) {
      process.stderr.write(
        `heavy-line: ${args.label} waiting ${formatDuration(t - now)}, ${said} (heavy-run status shows the line)\n`,
      );
      lastSaid = said;
      lastSaidAt = t;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  for (const s of sigs) process.off(s, leave);
  if (lastSaid) process.stderr.write(`heavy-line: ${args.label} admitted after ${formatDuration(Date.now() - now)}\n`);
  const admitted = store.ticket(ticket.id) ?? ticket;
  let emptied = true;
  try {
    const result = await runPayload(args, admitted, store, store.limits(reading ?? hostReading()));
    emptied = result.emptied;
    return result.status;
  } finally {
    if (emptied) {
      await store.release(ticket.id, Date.now(), lockWait).catch((err: unknown) => {
        process.stderr.write(`heavy-line: ${String(err)}; the place leaves the line at its next pass\n`);
      });
    } else {
      process.stderr.write(
        `heavy-line: ${args.label} left processes in its scope that did not stop; its place stays in the line until they end (heavy-run status)\n`,
      );
    }
  }
}

async function main(argv: string[]): Promise<number> {
  const [verb, ...rest] = argv;
  if (verb === 'run') return run(parseRunArgs(rest));
  if (verb === 'enter') {
    const why = await new LineStore().enter(process.env.HEAVY_LINE_ADMISSION ?? '');
    if (why) fail(`refused: ${why}`);
    return 0;
  }
  if (verb === 'status') {
    const store = new LineStore();
    const now = Date.now();
    const pass = await store.evaluate(now);
    if (rest.includes('--json')) {
      const tickets = pass.tickets.map((t) => ({ ...t, admission: undefined }));
      process.stdout.write(JSON.stringify({ reading: pass.reading, tickets }, null, 2) + '\n');
    } else process.stdout.write(formatStatus(pass.tickets, pass.reading, now) + '\n');
    return 0;
  }
  if (verb === 'stalls') {
    const now = Date.now();
    const dir = defaultLineDir();
    for (const t of fs.existsSync(path.join(dir, 'tickets')) ? readTickets(dir) : []) {
      if (!stalled(t) || !alive(t.holder)) continue;
      process.stdout.write(`${t.id}-${t.stall?.at.toString(36)}\t${stallSummary(t, now)}\n`);
    }
    return 0;
  }
  fail(USAGE);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => fail(err instanceof Error ? err.message : String(err)),
  );
}
