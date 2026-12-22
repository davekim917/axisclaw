import fs from 'node:fs';
import { NO_PROXY_KEYS, routeHostsThroughGateway } from './opencode-subprocess-proxy.js';
import { stripMcpHeaderOnlySecrets } from './secret-env.js';
import { OpenCode2StartupFailure, untilAborted } from './opencode2-lease.js';
import { runningShells } from './opencode2-session.js';
import type { openCode2Runtime } from './opencode2-runtime.js';
import type { openCode2HostLaunch } from './opencode2-host.js';

type Launch = ReturnType<typeof openCode2HostLaunch>;
type Lease = Parameters<typeof openCode2Runtime>[0];
export type OpenLease = (
  launch: Launch & { startupMs?: number },
  cwd: string,
  lifetime: AbortSignal,
) => Promise<Lease>;

export class OpenCode2ServerUnconfirmed extends Error {
  constructor(cause: unknown) {
    const reason = (cause instanceof Error ? cause.message : String(cause)).split('\n')[0];
    super(`OpenCode 2 will not start a server until the previous one is confirmed stopped: ${reason}`, { cause });
  }
}

/** The environment one server starts with. Tools get the original proxy exclusions back through the runner plugin. */
export function leaseEnv(launch: Launch): Launch['env'] & NodeJS.ProcessEnv {
  const env = stripMcpHeaderOnlySecrets(launch.env);
  env.NANOCLAW_OPENCODE2_SUBPROCESS_PROXY_ENV = JSON.stringify(
    Object.fromEntries(NO_PROXY_KEYS.map((key) => [key, env[key]])),
  );
  routeHostsThroughGateway(env, launch.gatewayHosts);
  return env as Launch['env'] & NodeJS.ProcessEnv;
}

// A provider owns a single immutable host admission snapshot. Only cwd and the per-query instructions vary.
export function openCode2Pool(launch: Launch, open: OpenLease, lifetime: AbortSignal) {
  let current: { cwd: string; instructions: string; lease: Lease } | undefined;
  let tail = Promise.resolve();
  let pending = 0;
  const unconfirmed = new Map<() => boolean, unknown>();
  const unknown = () => false;
  // A new server resets the state tree the previous one used, so two must never run at once.
  function refusal() {
    for (const [reaped, cause] of unconfirmed) {
      if (!reaped()) return new OpenCode2ServerUnconfirmed(cause);
      unconfirmed.delete(reaped);
    }
  }
  async function start(cwd: string, instructions: string, signal: AbortSignal) {
    const { writeOpenCodeSystemInstructionsFile } = await import('./opencode-system-instructions-file.js');
    signal.throwIfAborted();
    const refused = refusal();
    if (refused) throw refused;
    const env = leaseEnv(launch);
    const handoff = instructions ? writeOpenCodeSystemInstructionsFile(instructions) : undefined;
    const stop = new AbortController();
    const cancel = () => stop.abort(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    env.NANOCLAW_OPENCODE2_SYSTEM_INSTRUCTIONS_FILE = handoff?.filePath ?? '';
    let lease: Lease | undefined;
    try {
      lease = await open({ ...launch, env }, cwd, AbortSignal.any([stop.signal, lifetime]));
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
          unconfirmed.set(error.isReaped, error.cause);
          throw error.cause;
        }
        unconfirmed.set(unknown, error);
      }
      throw error;
    } finally {
      signal.removeEventListener('abort', cancel);
      if (handoff) fs.rmSync(handoff.dir, { recursive: true, force: true });
    }
  }
  // The only place a turn obtains a server: the live one, or a new one once the previous server has ended.
  async function liveLease(cwd: string, instructions: string, signal: AbortSignal) {
    if (current?.lease.signal.aborted) {
      await discard(current.lease);
      signal.throwIfAborted();
    }
    if (current && current.cwd !== cwd)
      throw new Error(`OpenCode 2 lease serves ${current.cwd} and cannot serve a turn in ${cwd}`);
    const lease = current?.lease ?? (await start(cwd, instructions, signal));
    signal.throwIfAborted();
    return lease;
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
      unconfirmed.set(lease.isReaped, error);
      throw error;
    }
  }
  async function discard(lease: Lease) {
    if (current?.lease !== lease) return;
    try {
      await close(lease);
    } catch (error) {
      if (!lease.isReaped()) throw error;
    }
    if (current?.lease === lease) current = undefined;
  }
  return {
    get busy() {
      return pending > 0;
    },
    get offline() {
      return !pending && !refusal() && (!current || current.lease.isReaped());
    },
    refusal,
    /**
     * `stale` is true when the turn runs on a server started with other instructions. A live server is never replaced
     * for that: replacing it can strand a background child, its shell or a pending request, which 2.5.1 in stdio mode
     * never resumes. A new server, with the current instructions, starts only after the old one has ended.
     */
    run<T>(
      cwd: string,
      instructions: string,
      cancel: AbortSignal,
      work: (lease: Lease, discard: () => Promise<void>, stale: boolean) => Promise<T>,
    ) {
      const signal = AbortSignal.any([lifetime, cancel]);
      return enqueue(signal, async () => {
        const lease = await liveLease(cwd, instructions, signal);
        return work(lease, () => discard(lease), current?.instructions !== instructions);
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
