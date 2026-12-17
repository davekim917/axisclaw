import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { openCode2Plugins } from './opencode2-plugins.js';

type Plan = ReturnType<typeof openCode2Plugins>;
type InventoryClient = Parameters<Plan['verify']>[0];
type Launch = {
  executable: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  plugins: Plan;
  signal?: AbortSignal;
  startupMs?: number;
  shutdownMs?: number;
};

export async function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let stop: () => void;
  const aborted = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
  try {
    const result = await Promise.race([work, aborted]);
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener('abort', stop!);
  }
}

function endpoint(line: string): string {
  const url = JSON.parse(line)?.url;
  if (typeof url !== 'string' || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/?$/.test(url))
    throw new Error('Expected an OpenCode loopback endpoint');
  return new URL(url).origin;
}

// Reconfiguring a running server races tool calls already in flight, so a lease never reloads in place. Reads are
// open; writes are limited to what a turn needs. A configuration change takes a new lease.
const TURN_WRITES: [string, RegExp][] = [
  ['POST', /^\/api\/session$/],
  ['POST', /^\/api\/session\/[^/]+\/(model|prompt|interrupt)$/],
  ['POST', /^\/api\/session\/[^/]+\/(permission|form)\/[^/]+\/reply$/],
  ['DELETE', /^\/api\/session\/[^/]+\/(form|inbox)\/[^/]+$/],
  ['POST', /^\/api\/experimental\/session\/[^/]+\/wait$/],
  ['POST', /^\/api\/experimental\/job\/[^/]+\/cancel$/],
  ['DELETE', /^\/api\/shell\/[^/]+$/],
];

export class OpenCode2ReconfigurationRefused extends Error {
  constructor(method: string, pathname: string) {
    super(`OpenCode 2 lease refuses ${method} ${pathname}: configuration changes need a new lease`);
  }
}

export class OpenCode2StartupFailure extends Error {
  constructor(cause: unknown, readonly isReaped: () => boolean) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

export async function openCode2Lease<C extends InventoryClient>(
  launch: Launch,
  make: (options: { baseUrl: string; headers: Record<string, string>; fetch: typeof fetch }) => C,
) {
  const { executable, cwd, env, plugins, signal } = launch;
  signal?.throwIfAborted();
  if (!isAbsolute(executable) || !isAbsolute(cwd)) throw new Error('OpenCode requires absolute launch paths');
  const password = randomBytes(32).toString('base64url');
  const shutdownMs = launch.shutdownMs ?? 3000;
  const supervisor = fileURLToPath(new URL('./opencode2-supervisor.py', import.meta.url));
  const child = spawn(
    '/usr/bin/python3',
    [
      '-I',
      '-S',
      supervisor,
      String(shutdownMs),
      executable,
      'serve',
      '--stdio',
      '--hostname',
      '127.0.0.1',
      '--port',
      '0',
    ],
    {
      cwd,
      env: {
        ...env,
        OPENCODE_PASSWORD: password,
        OPENCODE_CONFIG_PROJECT_DISABLE: '1',
        OPENCODE_FILEWATCHER_DISABLE: '1',
        OPENCODE_FLAGS: [
          '-full_codemode',
          env.OPENCODE_FLAGS,
          '-codemode_agents',
          '-machines',
          '-opencode_api',
          '-codemode_repl',
        ]
          .filter(Boolean)
          .join(','),
      },
      stdio: ['pipe', 'pipe', 'inherit'],
    },
  );
  const lifetime = new AbortController();
  // Cancellation fires before teardown. Only a clean supervisor exit confirms a spawned tree is gone.
  const isReaped = () => !child.pid || child.exitCode === 0;
  const fail = (error: Error) => lifetime.abort(error);
  child.stdin.on('error', fail);
  child.stdout.on('error', fail);
  let cleanupError: Error | undefined;
  const exited = new Promise<void>((resolve) => {
    child.once('error', (error) => {
      fail(error);
      if (!child.pid) resolve();
    });
    child.once('exit', (code, reason) => {
      if (code !== 0)
        cleanupError = new Error(`OpenCode supervisor exited without confirming cleanup (${reason ?? code})`);
      fail(cleanupError ?? new Error('OpenCode server exited'));
      resolve();
    });
  });
  let closing: Promise<void> | undefined;
  function close(): Promise<void> {
    if (closing) return closing;
    // Leave the subreaper alive if a descendant cannot exit until kernel I/O returns.
    const deadlineMs = shutdownMs + 3000;
    closing = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`OpenCode cleanup incomplete after ${deadlineMs}ms`)), deadlineMs);
      void exited.then(() => {
        clearTimeout(timer);
        if (cleanupError) reject(cleanupError);
        else resolve();
      });
    }).finally(() => signal?.removeEventListener('abort', cancel));
    fail(new Error('OpenCode lease closed'));
    child.stdin.end();
    return closing;
  }
  function cancel() {
    void close().catch((error) => console.error('OpenCode lease cleanup failed', error));
  }
  signal?.addEventListener('abort', cancel, { once: true });
  const deadline = AbortSignal.timeout(launch.startupMs ?? 10000);
  const starting = AbortSignal.any([lifetime.signal, deadline, ...(signal ? [signal] : [])]);
  try {
    const line = new Promise<string>((resolve, reject) => {
      let prefix = '';
      // Keep stdout flowing after readiness. A long-lived server may write more than one pipe buffer.
      child.stdout.setEncoding('utf8');
      function ready(chunk: string) {
        const end = chunk.indexOf('\n');
        prefix += end < 0 ? chunk : chunk.slice(0, end);
        if (prefix.length > 4096) reject(new Error('OpenCode readiness line too long'));
        else if (end < 0) return;
        else resolve(prefix);
        child.stdout.off('data', ready);
        child.stdout.resume();
      }
      child.stdout.on('data', ready);
      child.stdout.once('end', () => reject(new Error('OpenCode closed stdout before readiness')));
    });
    const baseUrl = endpoint(await untilAborted(line, starting));
    const headers = { Authorization: 'Basic ' + Buffer.from('opencode:' + password).toString('base64') };
    const localFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.origin !== baseUrl) throw new Error('OpenCode client changed origin');
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
      if (method !== 'GET' && !TURN_WRITES.some(([allowed, route]) => allowed === method && route.test(url.pathname)))
        throw new OpenCode2ReconfigurationRefused(method, url.pathname);
      const requestSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      return fetch(input, {
        ...init,
        redirect: 'error',
        signal: requestSignal ? AbortSignal.any([lifetime.signal, requestSignal]) : lifetime.signal,
      });
    };
    const client = make({ baseUrl, headers, fetch: Object.assign(localFetch, { preconnect: fetch.preconnect }) });
    await untilAborted(plugins.verify(client, cwd, starting), starting);
    return { client, cwd, plugins, close, isReaped, signal: lifetime.signal, submissions: { tail: Promise.resolve() } };
  } catch (error) {
    const timedOut = deadline.aborted;
    try {
      await close();
    } catch (cleanup) {
      throw new OpenCode2StartupFailure(cleanup, isReaped);
    }
    const cause = timedOut ? new Error('OpenCode startup timed out', { cause: error }) : error;
    throw new OpenCode2StartupFailure(cause, isReaped);
  }
}
