import Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { log } from './log.js';
import type { MainThreadStall } from './stall-watch-worker-thread.js';
import { startStallWatch } from './stall-watch.js';

const STALL_MS = 1_000;
const BLOCK_MS = 1_600;

const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
const stalls = (): MainThreadStall[] =>
  warn.mock.calls
    .filter(([message]) => message === 'Host main thread stalled')
    .map(([, stall]) => stall as unknown as MainThreadStall);

/** Blocks until the watch reports it, so a watch that is still starting only costs another try. */
async function reported(block: () => unknown): Promise<MainThreadStall> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    warn.mockClear();
    await Promise.resolve(block());
    await new Promise((resolve) => setTimeout(resolve, 300));
    if (stalls().length > 0) break;
  }
  expect(stalls()).not.toEqual([]);
  return stalls()[0]!;
}

/** Named functions of this file on the stack, innermost first. What they call in Node may be above them. */
const functionsHere = (stall: MainThreadStall): string[] =>
  stall.running.split(' < ').flatMap((frame) => /^(\w+) stall-watch\.test\.ts:\d+/.exec(frame)?.[1] ?? []);

function computeFor(ms: number): void {
  const end = performance.now() + ms;
  while (performance.now() < end);
}

/** Blocks in native code without using the CPU, as a wait for the disk or a child process does. */
function waitInNativeCode(): number {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, BLOCK_MS);
  return Number.parseInt('1', 10);
}

function queryForAWhile(db: Database.Database): number {
  db.prepare(`SELECT count(*) FROM steps WHERE pause(i) < 0`).get();
  return Number.parseInt('1', 10);
}

async function manySmallSteps(): Promise<void> {
  for (let step = 0; step < BLOCK_MS / 10; step += 1) {
    const end = performance.now() + 10;
    while (performance.now() < end);
    await Promise.resolve();
  }
}

afterAll(() => warn.mockRestore());

describe('startStallWatch', () => {
  let stop: () => Promise<void>;
  let db: Database.Database;

  beforeAll(() => {
    db = new Database(':memory:');
    db.exec('CREATE TABLE steps (i INTEGER); INSERT INTO steps VALUES (1), (2), (3), (4)');
    db.function('pause', (i) => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, BLOCK_MS / 4);
      return i;
    });
    stop = startStallWatch({ beatMs: 50, stallMs: STALL_MS });
  });

  afterAll(async () => {
    await stop();
    db.close();
  });

  beforeEach(() => warn.mockClear());

  it.each([
    ['a computation', () => computeFor(BLOCK_MS), 'computeFor'],
    ['a wait in native code', waitInNativeCode, 'waitInNativeCode'],
    ['a query', () => queryForAWhile(db), 'queryForAWhile'],
    ['small steps that never let a timer run', manySmallSteps, 'manySmallSteps'],
  ])(
    'names the function behind %s',
    async (_label, block, name) => {
      const stall = await reported(block);
      expect(functionsHere(stall)[0], stall.running).toBe(name);
      expect(stall.askedAtMs).toBeGreaterThanOrEqual(STALL_MS);
    },
    30_000,
  );

  it('tells a computation from a wait by the CPU time used', async () => {
    const computing = await reported(() => computeFor(BLOCK_MS));
    const waiting = await reported(waitInNativeCode);
    expect(waiting.state).toBe('S');
    expect(computing.cpuMs).toBeGreaterThan(waiting.cpuMs + 50);
  }, 30_000);

  it('says nothing while the main thread keeps turning', async () => {
    await reported(() => computeFor(BLOCK_MS));
    warn.mockClear();
    for (let turn = 0; turn < 40; turn += 1) {
      computeFor(40);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(stalls()).toEqual([]);
  }, 30_000);
});

describe('a stall much longer than the threshold', () => {
  it('is named five times, and the next one again', async () => {
    const stop = startStallWatch({ beatMs: 20, stallMs: 100 });
    try {
      await reported(() => computeFor(400));
      for (let stall = 0; stall < 2; stall += 1) {
        warn.mockClear();
        computeFor(3_000);
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(stalls()).toHaveLength(5);
      }
    } finally {
      await stop();
    }
  }, 30_000);
});
