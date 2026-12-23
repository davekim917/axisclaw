/**
 * Worker-thread half of `src/stall-watch.ts`: it still runs while the main thread is blocked. Through an in-process
 * inspector session it has the main thread evaluate `new Error().stack`, which V8 does inside whatever is running, at
 * its next function call or loop turn. So after a blocking native call (a query, a synchronous child) the stack shows
 * the function that made it, or, if that one had nothing left to run, the nearest of its callers that had. The debugger
 * is never enabled: enabling it on the loaded host stops the main thread for seconds.
 */
import fs from 'node:fs';
import { type Runtime, Session } from 'node:inspector';
import { parentPort, workerData } from 'node:worker_threads';

export interface StallWatchRequest {
  /** Its first number goes up on every turn of the main thread's timer. */
  beats: Int32Array;
  beatMs: number;
  stallMs: number;
}

export interface MainThreadStall {
  /** From the last beat until the stack was read. */
  stalledMs: number;
  /** When the stack was asked for: R running, D waiting for the disk, S asleep, and the CPU time used until then. */
  askedAtMs: number;
  state: string;
  cpuMs: number;
  /** Innermost function first. */
  running: string;
}

const READ_STACK = `(() => {
  const limit = Error.stackTraceLimit;
  try {
    Error.stackTraceLimit = 20;
    return new Error().stack;
  } finally {
    Error.stackTraceLimit = limit;
  }
})()`;

/** Per stall. The function can change while it lasts, so one is not enough. */
const MAX_ASKS = 5;

const port = parentPort;
if (!port) throw new Error('Stall watch worker requires a parent port');
const { beats, beatMs, stallMs } = workerData as StallWatchRequest;

function mainThread(): { state: string; cpuMs: number } {
  const stat = fs.readFileSync(`/proc/self/task/${process.pid}/stat`, 'utf8');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  // Linux gives user and system time to /proc in hundredths of a second, whatever its own tick.
  return { state: fields[0]!, cpuMs: (Number(fields[11]) + Number(fields[12])) * 10 };
}

/** Drops the frames of READ_STACK itself and shortens each path to the part below the source folder. */
function frames(stack: string): string {
  return stack
    .split('\n')
    .filter((line) => /^\s+at /.test(line) && !line.includes('<anonymous>:'))
    .map((line) =>
      line
        .trim()
        .replace(/^at /, '')
        .replace(/[^\s(]*\/(?:dist|src|node_modules)\//, '')
        .replace(/[()]/g, ''),
    )
    .join(' < ');
}

let beat = Atomics.load(beats, 0);
let beatAt = performance.now();
let cpuAtBeat = mainThread().cpuMs;
let askedAt = beatAt;
let asking = false;
let asks = 0;

function readStack(askedAtMs: number): void {
  const { state, cpuMs } = mainThread();
  const stall = { askedAtMs: Math.round(askedAtMs), state, cpuMs: cpuMs - cpuAtBeat };
  const startedAt = beatAt;
  asking = true;
  // Connected only while it asks: Node waits at exit for a connected session to go.
  const session = new Session();
  session.connectToMainThread();
  session.post(
    'Runtime.evaluate',
    { expression: READ_STACK, returnByValue: true },
    (err, answer?: Runtime.EvaluateReturnType) => {
      session.disconnect();
      asking = false;
      const stack = answer?.result.value as unknown;
      const running = typeof stack === 'string' ? frames(stack) : `unknown: ${err?.message ?? 'no stack'}`;
      const stalledMs = Math.round(performance.now() - startedAt);
      port!.postMessage({ stalledMs, ...stall, running } satisfies MainThreadStall);
    },
  );
}

setInterval(() => {
  const now = performance.now();
  const latest = Atomics.load(beats, 0);
  if (latest !== beat) {
    beat = latest;
    beatAt = now;
    askedAt = now;
    asks = 0;
    cpuAtBeat = mainThread().cpuMs;
  } else if (!asking && asks < MAX_ASKS && now - askedAt >= stallMs) {
    askedAt = now;
    asks += 1;
    readStack(now - beatAt);
  }
}, beatMs);
