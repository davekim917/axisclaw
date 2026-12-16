import { expect, it, mock } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { openCode2Pool, type OpenLease } from './opencode2-pool.js';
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
    expect(JSON.parse(env.NANOCLAW_OPENCODE2_SUBPROCESS_PROXY_ENV!)).toEqual({ NO_PROXY: 'fixture.invalid' });
    calls.push('start ' + name);
    start.resolve();
    await ready.promise;
    if (name === 'fail') throw new Error('startup error');
    const stopped = new AbortController();
    const close = async () => {
      calls.push('close ' + name);
      stopped.abort();
    };
    signal.addEventListener('abort', () => void close(), { once: true });
    return { cwd, signal: stopped.signal, close, isReaped: () => stopped.signal.aborted } as Awaited<ReturnType<OpenLease>>;
  });
  const pool = openCode2Pool(
    {
      plugins: openCode2Plugins('/fixture', false),
      env: { EXA_API_KEY: 'fixture', NO_PROXY: 'fixture.invalid' },
    } as Parameters<typeof openCode2Pool>[0],
    open,
    lifetime.signal,
  );
  const run = (text: string, signal = lifetime.signal, directory = '/a') =>
    pool.run(directory, text, signal, async (lease) => {
      expect(lease.signal.aborted).toBe(false);
      calls.push('run ' + text);
      return lease;
    });
  return { pool, run, start, ready, lifetime, calls, files };
}

it('shares a cold start and replaces incompatible keys only after the previous turn settles', async () => {
  const f = fixture();
  const first = f.run('first');
  await f.start.promise;
  const other = f.run('first');
  const held = Promise.withResolvers<void>();
  const active = f.pool.run('/a', 'first', f.lifetime.signal, async () => held.promise);
  const changed = f.run('second');
  f.ready.resolve();
  expect(await other).toBe(await first);
  expect(f.calls).toEqual(['start first', 'run first', 'run first']);
  held.resolve();
  await active;
  await changed;
  await f.run('second', f.lifetime.signal, '/b');
  expect(f.calls.slice(3)).toEqual([
    'close first',
    'start second',
    'run second',
    'close second',
    'start second',
    'run second',
  ]);
  expect(f.files.every((file) => !fs.existsSync(path.dirname(file)))).toBe(true);
  f.lifetime.abort();
  expect(f.calls.at(-1)).toBe('close second');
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

it('stays guarded when an opener fails without cleanup evidence', async () => {
  const f = fixture();
  f.ready.resolve();
  await expect(f.run('fail')).rejects.toThrow('startup error');
  await Promise.resolve();
  expect(f.pool.busy).toBe(false);
  expect(f.pool.offline).toBe(false);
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
  await expect(f.run('replacement')).rejects.toThrow('cleanup incomplete');
  await Promise.resolve();
  expect(f.pool.offline).toBe(false);
  reaped = true;
  expect(f.pool.offline).toBe(true);
  f.lifetime.abort();
});

it('reports a rejected close once and lets the next turn open a fresh lease', async () => {
  const f = fixture();
  f.ready.resolve();
  const stale = await f.run('first');
  const error = new Error('cleanup incomplete');
  let failed: Promise<void> | undefined;
  const close = mock(() => (failed ??= Promise.reject(error)));
  stale.close = close;
  const replacement = f.run('second');
  const retry = f.run('second');
  await expect(replacement).rejects.toBe(error);
  expect(await retry).not.toBe(stale);
  expect(close).toHaveBeenCalledTimes(1);
  expect(f.calls).toEqual(['start first', 'run first', 'start second', 'run second']);
  f.lifetime.abort();
});
