import type { Worker } from 'node:worker_threads';

import { onHostShutdown } from './host-lifecycle.js';
import { startHostWorker } from './host-worker.js';
import { log } from './log.js';
import type { MainThreadStall, StallWatchRequest } from './stall-watch-worker-thread.js';

const BEAT_MS = 500;
const STALL_MS = 2_000;

/** Logs what the main thread was running once it is blocked for `stallMs`, then after each further one, up to 5 times. */
export function startStallWatch({ beatMs = BEAT_MS, stallMs = STALL_MS } = {}): () => Promise<void> {
  const beats = new Int32Array(new SharedArrayBuffer(4));
  const timer = setInterval(() => Atomics.add(beats, 0, 1), beatMs);
  timer.unref();
  let worker: Worker | undefined;
  const stop = async (): Promise<void> => {
    clearInterval(timer);
    await worker?.terminate();
  };
  const failed = (err: unknown): void => {
    clearInterval(timer);
    log.warn('Stall watch is off; a blocked main thread is not named', { err });
  };
  try {
    const request: StallWatchRequest = { beats, beatMs, stallMs };
    worker = startHostWorker('./stall-watch-worker-thread', import.meta.url, { workerData: request });
    worker.on('message', (stall: MainThreadStall) => log.warn('Host main thread stalled', { ...stall }));
    worker.on('error', failed);
    worker.unref();
    // eslint-disable-next-line no-catch-all/no-catch-all -- abort the watch: the error is reported, and the host starts without it
  } catch (err) {
    failed(err);
  }
  onHostShutdown(stop);
  return stop;
}
