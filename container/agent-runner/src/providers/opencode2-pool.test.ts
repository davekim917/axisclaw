import { expect, it, mock } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OpenCode2StartupFailure } from './opencode2-lease.js';
import { OpenCode2ServerUnconfirmed, openCode2Pool, type OpenLease } from './opencode2-pool.js';
import { openCode2Plugins } from './opencode2-plugins.js';

function fixture() {
  const lifetime = new AbortController();
  const files: string[] = [];
  const calls: string[] = [];
  const start = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const open: OpenLease = mock(async ({ env }, cwd, signal) => {
    const file = env.NANOCLAW_OPENCODE2_SYSTEM_INSTRUCTIONS_FILE!;
    files.push(file);
    expect(fs.statSync(file).mode & 0o777).toBe(0o400);
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    const name = fs.readFileSync(file, 'utf8');
    expect(env.EXA_API_KEY).toBeUndefined();
    expect(JSON.parse(env.NANOCLAW_OPENCODE2_SUBPROCESS_PROXY_ENV!)).toEqual({
      NO_PROXY: 'fixture.invalid,.api.invalid',
    });
    expect(env.NO_PROXY).toBe('fixture.invalid');
    calls.push('start ' + name);
    start.resolve();
    await ready.promise;
    if (name === 'fail') throw new OpenCode2StartupFailure(new Error('startup error'), () => true);
    if (name === 'lost') throw new Error('startup error');
    const stopped = new AbortController();
    const close = async () => {
      calls.push('close ' + name);
      stopped.abort();
    };
    signal.addEventListener('abort', () => void close(), { once: true });
    return { cwd, signal: stopped.signal, close, isReaped: () => stopped.signal.aborted } as unknown as Awaited<
      ReturnType<OpenLease>
    >;
  });
  const pool = openCode2Pool(
    {
      plugins: openCode2Plugins('/fixture', false),
      env: { EXA_API_KEY: 'fixture', NO_PROXY: 'fixture.invalid,.api.invalid' },
      gatewayHosts: ['models.api.invalid'],
    } as Parameters<typeof openCode2Pool>[0],
    open,
    lifetime.signal,
  );
  const run = (text: string, signal = lifetime.signal, directory = '/a') =>
    pool.run(directory, text, signal, async (lease, _discard, stale) => {
      expect(lease.signal.aborted).toBe(false);
      calls.push('run ' + text + (stale ? ' on stale' : ''));
      return lease;
    });
  return { pool, run, start, ready, lifetime, calls, files };
}

it('shares a cold start, keeps the live server for changed instructions and refuses another location', async () => {
  const f = fixture();
  const first = f.run('first');
  await f.start.promise;
  const other = f.run('first');
  const changed = f.run('second');
  f.ready.resolve();
  expect(await other).toBe(await first);
  expect(await changed).toBe(await first);
  expect(await f.run('second', f.lifetime.signal, '/b').then(String, (error: Error) => error.message)).toBe(
    'OpenCode 2 lease serves /a and cannot serve a turn in /b',
  );
  expect(f.calls).toEqual(['start first', 'run first', 'run first', 'run second on stale']);
  (await first).signal = AbortSignal.abort();
  await f.run('third');
  expect(f.calls.slice(4)).toEqual(['close first', 'start third', 'run third']);
  f.lifetime.abort();
  expect(f.calls.at(-1)).toBe('close third');
  expect(f.files.every((file) => !fs.existsSync(path.dirname(file)))).toBe(true);
});

it('cleans failed handoffs and skips a cancelled queued replacement', async () => {
  const f = fixture();
  const controller = new AbortController();
  const failed = f.run('fail');
  await f.start.promise;
  const queued = f.run('cancelled', controller.signal);
  controller.abort(new Error('withdrawn'));
  await expect(queued).rejects.toThrow('withdrawn');
  const next = f.run('next');
  f.ready.resolve();
  await expect(failed).rejects.toThrow('startup error');
  await next;
  expect(f.calls).toEqual(['start fail', 'start next', 'run next']);
  expect(f.files.every((file) => !fs.existsSync(path.dirname(file)))).toBe(true);
  f.lifetime.abort();
});

it('stays guarded and starts no other server when an opener fails without cleanup evidence', async () => {
  const f = fixture();
  f.ready.resolve();
  await expect(f.run('lost')).rejects.toThrow('startup error');
  await Promise.resolve();
  expect(f.pool.busy).toBe(false);
  expect(f.pool.offline).toBe(false);
  expect(await f.run('next').catch((refusal: unknown) => refusal)).toBeInstanceOf(OpenCode2ServerUnconfirmed);
  expect(f.calls).toEqual(['start lost']);
  f.lifetime.abort();
});

it('waits for a timed-out close to confirm cleanup before allowing offline recovery', async () => {
  const f = fixture();
  f.ready.resolve();
  const stale = await f.run('first');
  let reaped = false;
  stale.isReaped = () => reaped;
  stale.close = mock(async () => {
    throw new Error('cleanup incomplete');
  });
  stale.signal = AbortSignal.abort();
  await expect(f.run('replacement')).rejects.toThrow('cleanup incomplete');
  await Promise.resolve();
  expect(f.pool.offline).toBe(false);
  reaped = true;
  expect(f.pool.offline).toBe(true);
  f.lifetime.abort();
});

it('starts no other server until a rejected close is confirmed, then opens a fresh lease', async () => {
  const f = fixture();
  f.ready.resolve();
  const stale = await f.run('first');
  const error = new Error('cleanup incomplete');
  let failed: Promise<void> | undefined;
  let reaped = false;
  stale.close = mock(() => (failed ??= Promise.reject(error)));
  stale.isReaped = () => reaped;
  stale.signal = AbortSignal.abort();
  for (const attempt of [f.run('second'), f.run('second')])
    expect(await attempt.catch((refusal: unknown) => refusal)).toBe(error);
  expect(f.calls).toEqual(['start first', 'run first']);
  reaped = true;
  expect(await f.run('second')).not.toBe(stale);
  expect(f.calls).toEqual(['start first', 'run first', 'start second', 'run second']);
  f.lifetime.abort();
});

it('refuses a NO_PROXY that sends every host direct before writing the instruction handoff', async () => {
  const previous = process.env.TMPDIR;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oc2-pool-handoff-'));
  process.env.TMPDIR = tmp;
  const open = mock(async () => {
    throw new Error('unreachable');
  }) as unknown as OpenLease;
  const lifetime = new AbortController();
  const pool = openCode2Pool(
    {
      plugins: openCode2Plugins('/fixture', false),
      env: { NO_PROXY: '*' },
      gatewayHosts: ['models.api.invalid'],
    } as Parameters<typeof openCode2Pool>[0],
    open,
    lifetime.signal,
  );
  try {
    const refusal = await pool
      .run('/a', 'instructions', lifetime.signal, async () => 'ran')
      .catch((error: Error) => error.message);
    expect(refusal).toContain('NO_PROXY bypasses every host');
    expect(fs.readdirSync(tmp)).toEqual([]);
    expect(open).not.toHaveBeenCalled();
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    fs.rmSync(tmp, { recursive: true, force: true });
    lifetime.abort();
  }
});
