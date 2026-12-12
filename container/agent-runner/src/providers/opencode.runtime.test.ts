import { afterEach, beforeEach, describe, expect, it, jest, mock, spyOn } from 'bun:test';
import * as childProcess from 'child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { MEMORY_SESSION_HOOK } from '../memory/session-hook.js';
import { destroySharedRuntime, ensureSharedRuntime, OpenCodeProvider } from './opencode.js';

type Connect = NonNullable<Parameters<typeof ensureSharedRuntime>[3]>;
const saved = { TMPDIR: process.env.TMPDIR, OPENCODE_ALLOW_UNGUARDED: process.env.OPENCODE_ALLOW_UNGUARDED };
let scratch: string;

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-test-'));
  process.env.TMPDIR = scratch;
  process.env.OPENCODE_ALLOW_UNGUARDED = '1';
});

afterEach(() => {
  destroySharedRuntime();
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});

function server() {
  const kill = mock(() => true);
  const proc = Object.assign(new EventEmitter(), { kill }) as unknown as childProcess.ChildProcess;
  const streamRelease = mock(() => {});
  const ready = Promise.withResolvers<void>();
  const connect: Connect = mock(async (_config, _cwd, _dir, _file, onProc) => {
    onProc(proc);
    await ready.promise;
    return { proc, streamRelease, client: {} as never, questionClient: {} as never, stream: (async function* () {})() };
  });
  const start = (cwd = scratch) => ensureSharedRuntime({}, cwd, { model: 'opencode-go/fixture' }, connect);
  return { proc, kill, streamRelease, ready, connect, start };
}

describe('OpenCode shared server', () => {
  it('coalesces concurrent starts, reuses the result and retires it on a config change', async () => {
    const first = server();
    const a = first.start();
    const b = first.start();
    first.ready.resolve();
    const runtime = await a;
    expect(await b).toBe(runtime);
    expect(await first.start()).toBe(runtime);
    expect(first.connect).toHaveBeenCalledTimes(1);
    expect(first.kill).not.toHaveBeenCalled();
    expect(first.streamRelease).not.toHaveBeenCalled();

    const second = server();
    const replacement = second.start(path.join(scratch, 'other'));
    expect(first.streamRelease).toHaveBeenCalledTimes(1);
    expect(first.kill).toHaveBeenCalledWith('SIGKILL');
    second.ready.resolve();
    expect((await replacement).proc).toBe(second.proc);
    expect(second.kill).not.toHaveBeenCalled();
  });

  it('kills an orphan after a failed connection and permits a retry with the same key', async () => {
    const failed = server();
    const pending = failed.start();
    failed.ready.reject(new Error('fixture connection failed'));
    await expect(pending).rejects.toThrow('fixture connection failed');
    expect(failed.kill).toHaveBeenCalledWith('SIGKILL');
    const next = server();
    next.ready.resolve();
    expect((await next.start()).proc).toBe(next.proc);
  });

  it('rejects a superseded init without clearing the replacement init or its process', async () => {
    const old = server();
    const pending = old.start();
    destroySharedRuntime();
    expect(old.kill).toHaveBeenCalledWith('SIGKILL');
    const next = server();
    const replacement = next.start();
    old.ready.resolve();
    await expect(pending).rejects.toThrow('torn down during startup');
    const joined = next.start();
    expect(next.connect).toHaveBeenCalledTimes(1);
    expect(next.kill).not.toHaveBeenCalled();
    destroySharedRuntime();
    expect(next.kill).toHaveBeenCalledWith('SIGKILL');
    const outcomes = Promise.allSettled([replacement, joined]);
    next.ready.resolve();
    for (const result of await outcomes) {
      expect(result).toMatchObject({
        status: 'rejected',
        reason: expect.objectContaining({ message: 'OpenCode: runtime was torn down during startup' }),
      });
    }
  });

  it('kills a child that never announces a listening URL at the startup deadline', async () => {
    const child = server();
    const spawn = spyOn(childProcess, 'spawn').mockReturnValue(child.proc);
    jest.useFakeTimers();
    try {
      const start = ensureSharedRuntime({}, scratch, { model: 'opencode-go/fixture' });
      expect(spawn).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(9999);
      expect(child.kill).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      await expect(start).rejects.toThrow('Timeout waiting for OpenCode server to start after 10000ms');
      expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    } finally {
      jest.useRealTimers();
      spawn.mockRestore();
    }
  });

  it('unblocks a silent pending stream read by killing the shared server at the watchdog deadline', async () => {
    const child = server();
    const reading = Promise.withResolvers<void>();
    const exited = Promise.withResolvers<void>();
    child.kill.mockImplementation(() => {
      exited.resolve();
      return true;
    });
    async function* silentStream() {
      reading.resolve();
      await exited.promise;
    }
    child.ready.resolve();
    const runtime = await child.start();
    runtime.stream = silentStream();
    const provider = new OpenCodeProvider(
      {},
      {
        async getRuntime() {
          return {
            ...runtime,
            client: {
              session: {
                async create() {
                  throw new Error('unexpected new session');
                },
                async promptAsync() {
                  return {};
                },
              },
              async postSessionIdPermissionsPermissionId() {
                throw new Error('unexpected permission');
              },
            },
          };
        },
      },
    );
    provider.registerMemorySessionHook(MEMORY_SESSION_HOOK);
    const query = provider.query({ prompt: 'wait', cwd: scratch, continuation: 'sess-silent' });
    const events = query.events[Symbol.asyncIterator]();
    jest.useFakeTimers();
    try {
      expect((await events.next()).value).toEqual({ type: 'init', continuation: 'sess-silent' });
      const pending = events.next().catch((error: unknown) => error);
      await reading.promise;
      jest.advanceTimersByTime(90_000);
      expect(child.kill).not.toHaveBeenCalled();
      expect(child.streamRelease).not.toHaveBeenCalled();
      jest.advanceTimersByTime(5000);
      expect(child.kill).toHaveBeenCalledWith('SIGKILL');
      expect(child.streamRelease).toHaveBeenCalledTimes(1);
      expect(provider.isLocalProcessCrash(await pending)).toBe(true);
    } finally {
      query.abort();
      jest.useRealTimers();
    }
  });
});
