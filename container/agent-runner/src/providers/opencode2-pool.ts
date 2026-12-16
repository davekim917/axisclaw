import fs from 'node:fs';
import { NO_PROXY_KEYS } from './opencode-subprocess-proxy.js';
import { stripMcpHeaderOnlySecrets } from './secret-env.js';
import { OpenCode2StartupFailure, untilAborted } from './opencode2-lease.js';
import { runningShells } from './opencode2-session.js';
import type { openCode2Runtime } from './opencode2-runtime.js';
import type { openCode2HostLaunch } from './opencode2-host.js';

type Launch = ReturnType<typeof openCode2HostLaunch>;
type Lease = Parameters<typeof openCode2Runtime>[0];
export type OpenLease = (launch: Launch, cwd: string, lifetime: AbortSignal) => Promise<Lease>;

// A provider owns a single immutable host admission snapshot. Only cwd and the per-query instructions vary.
export function openCode2Pool(launch: Launch, open: OpenLease, lifetime: AbortSignal) {
  let current: { cwd: string; instructions: string; lease: Lease } | undefined;
  let tail = Promise.resolve();
  let pending = 0;
  const unconfirmed = new Set<() => boolean>();
  const unknown = () => false;
  async function start(cwd: string, instructions: string, signal: AbortSignal) {
    const { writeOpenCodeSystemInstructionsFile } = await import('./opencode.js');
    signal.throwIfAborted();
    const handoff = instructions ? writeOpenCodeSystemInstructionsFile(instructions) : undefined;
    const stop = new AbortController();
    const cancel = () => stop.abort(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    const env = stripMcpHeaderOnlySecrets(launch.env);
    env.NANOCLAW_OPENCODE2_SYSTEM_INSTRUCTIONS_FILE = handoff?.filePath ?? '';
    env.NANOCLAW_OPENCODE2_SUBPROCESS_PROXY_ENV = JSON.stringify(
      Object.fromEntries(NO_PROXY_KEYS.map((key) => [key, env[key]])),
    );
    let lease: Lease | undefined;
    try {
      lease = await open({ ...launch, env: env as Launch['env'] }, cwd, AbortSignal.any([stop.signal, lifetime]));
      if (signal.aborted || lease.signal.aborted || lease.cwd !== cwd) {
        await close(lease);
        signal.throwIfAborted();
        throw new Error('OpenCode 2 lease unavailable or location mismatch');
      }
      current = { cwd, instructions, lease };
      return lease;
    } catch (error) {
      stop.abort(error);
      if (!lease) {
        if (error instanceof OpenCode2StartupFailure) {
          unconfirmed.add(error.isReaped);
          throw error.cause;
        }
        unconfirmed.add(unknown);
      }
      throw error;
    } finally {
      signal.removeEventListener('abort', cancel);
      if (handoff) fs.rmSync(handoff.dir, { recursive: true, force: true });
    }
  }
  function enqueue<T>(signal: AbortSignal, work: () => Promise<T>) {
    pending++;
    const previous = tail;
    const run = untilAborted(previous, signal).then(() => {
      signal.throwIfAborted();
      return work();
    });
    tail = Promise.allSettled([previous, run]).then(() => {
      pending--;
    });
    return run;
  }
  async function close(lease: Lease) {
    try {
      await lease.close();
    } catch (error) {
      unconfirmed.add(lease.isReaped);
      throw error;
    }
  }
  async function discard(lease: Lease) {
    if (current?.lease !== lease) return;
    current = undefined;
    await close(lease);
  }
  return {
    get busy() {
      return pending > 0;
    },
    get offline() {
      for (const reaped of unconfirmed) if (reaped()) unconfirmed.delete(reaped);
      return !pending && !unconfirmed.size && (!current || current.lease.isReaped());
    },
    run<T>(
      cwd: string,
      instructions: string,
      cancel: AbortSignal,
      work: (lease: Lease, discard: () => Promise<void>) => Promise<T>,
    ) {
      const signal = AbortSignal.any([lifetime, cancel]);
      return enqueue(signal, async () => {
        if (current && (current.lease.signal.aborted || current.cwd !== cwd || current.instructions !== instructions)) {
          await discard(current.lease);
          signal.throwIfAborted();
        }
        const lease = current?.lease ?? (await start(cwd, instructions, signal));
        signal.throwIfAborted();
        return work(lease, () => discard(lease));
      });
    },
    stopShells(lease: Lease, sessionID: string, since: number) {
      return enqueue(lifetime, async () => {
        if (current?.lease !== lease || lease.signal.aborted) return;
        const { client, cwd } = lease;
        try {
          const shells = await runningShells(client, sessionID, since);
          const signal = AbortSignal.timeout(3000);
          await untilAborted(
            Promise.all(shells.map((id) => client.shell.remove({ id, location: { directory: cwd } }, { signal }))),
            signal,
          );
        } catch (error) {
          console.warn('Closing OpenCode lease after background shell cancellation failed', error);
          await discard(lease);
        }
      });
    },
  };
}
