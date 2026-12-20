import { afterEach, beforeEach, expect, it, jest, mock } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { allowSubprocess, allowWritesTo } from '../test-hermeticity.js';
import { OpenCode2ReconfigurationRefused, openCode2Lease } from './opencode2-lease.js';
import { openCode2Pool, type OpenLease } from './opencode2-pool.js';

let cwd: string;
beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lease-'));
  allowWritesTo(cwd);
});
afterEach(() => fs.rmSync(cwd, { force: true, recursive: true }));

function server(mode = 'ready') {
  const executable = path.join(cwd, 'fixture');
  allowSubprocess(['python3']);
  fs.writeFileSync(
    executable,
    `#!${process.execPath}
import fs from 'node:fs';
import {createHash} from 'node:crypto';
const env=process.env;
fs.writeFileSync('started',JSON.stringify({
  args:process.argv.slice(2),
  pid:process.pid,
  flags:env.OPENCODE_FLAGS,
  hash:createHash('sha256').update(env.OPENCODE_PASSWORD).digest('hex'),
}));
process.stdin.resume();
if(env.MODE==='stuck') setInterval(()=>{},1000);
else process.stdin.on('end',()=>{fs.writeFileSync('eof','closed');process.exit(0)});
if(env.MODE==='job'){
  const {spawn}=await import('node:child_process');
  const job=spawn('/bin/sleep',['60'],{detached:true,stdio:'ignore'});
  fs.writeFileSync('job',String(job.pid));
  job.unref();
}
if(env.MODE==='exit') process.exit(7);
else if(env.MODE==='wrong') console.log('{"url":"http://example.invalid:1234"}');
else if(env.MODE==='bad') console.log('not ready');
else if(env.MODE==='oversize') process.stdout.write('x'.repeat(4097));
else if(env.MODE!=='silent'){
  process.stdout.write('{"ur');
  setTimeout(()=>process.stdout.write('l":"http://127.0.0.1:1234"}\\n'+'x'.repeat(2000000),()=>fs.writeFileSync('drained','ok')),1);
}
`,
    { mode: 0o700 },
  );
  return {
    executable,
    cwd,
    env: { MODE: mode, OPENCODE_PASSWORD: 'ignored', OPENCODE_FLAGS: 'codemode_agents,machines' },
    plugins: { plugins: [], verify: mock(async () => {}) },
    shutdownMs: 500,
  };
}

const client = { plugin: { list: mock() } };
const started = () => JSON.parse(fs.readFileSync(path.join(cwd, 'started'), 'utf8'));

it('owns the stdio pipe, drains stdout, overrides inherited credentials and verifies plugins', async () => {
  const hashes = new Set();
  for (let i = 0; i < 2; i++) {
    const options = server();
    const lease = await openCode2Lease(options, ({ baseUrl, headers }) => {
      expect(baseUrl).toBe('http://127.0.0.1:1234');
      const { args, flags, hash } = started();
      expect(args).toEqual(['serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0']);
      expect(flags).toEndWith('-codemode_agents,-machines,-opencode_api,-codemode_repl');
      const [name, password] = Buffer.from(headers.Authorization.slice(6), 'base64').toString().split(':');
      expect(name).toBe('opencode');
      expect(createHash('sha256').update(password).digest('hex')).toBe(hash);
      hashes.add(hash);
      return client;
    });
    try {
      expect(options.plugins.verify).toHaveBeenCalledTimes(1);
      for (let n = 0; n < 100 && !fs.existsSync(path.join(cwd, 'drained')); n++) await Bun.sleep(10);
      expect(fs.existsSync(path.join(cwd, 'drained'))).toBe(true);
      expect(fs.existsSync(path.join(cwd, 'eof'))).toBe(false);
    } finally {
      await Promise.all([lease.close(), lease.close()]);
    }
    expect(fs.existsSync(path.join(cwd, 'eof'))).toBe(true);
    expect(lease.isReaped()).toBe(true);
    fs.unlinkSync(path.join(cwd, 'eof'));
    fs.unlinkSync(path.join(cwd, 'drained'));
  }
  expect(hashes.size).toBe(2);
});

it('refuses every write that reconfigures the server and passes the writes a turn makes', async () => {
  let local: typeof fetch | undefined;
  const lease = await openCode2Lease(server(), (options) => {
    local = options.fetch;
    return client;
  });
  const network = globalThis.fetch;
  globalThis.fetch = Object.assign(async () => new Response('sent'), { preconnect: network.preconnect });
  try {
    const call = (method: string, route: string) =>
      local!('http://127.0.0.1:1234' + route, { method }).then(
        (response) => response.text(),
        (error) => (error instanceof OpenCode2ReconfigurationRefused ? 'refused' : error),
      );
    for (const [method, route] of [
      ['POST', '/api/location/reload'],
      ['PATCH', '/api/experimental/config'],
      ['POST', '/api/plugin/update'],
      ['PUT', '/api/experimental/mcp/catalog'],
      ['POST', '/api/experimental/mcp/catalog/connect'],
      ['POST', '/api/integration/sample/connect/key'],
      ['POST', '/api/credential/sample/activate'],
      ['PUT', '/api/experimental/secret'],
      ['POST', '/api/vcs/init'],
      ['PATCH', '/api/permission/saved/sample'],
      ['POST', '/api/session/ses_1/prompt/extra'],
    ])
      expect([method, route, await call(method, route)]).toEqual([method, route, 'refused']);
    for (const [method, route] of [
      ['GET', '/api/event'],
      ['POST', '/api/session'],
      ['POST', '/api/session/ses_1/prompt'],
      ['POST', '/api/session/ses_1/permission/per_1/reply'],
      ['DELETE', '/api/session/ses_1/inbox/msg_1'],
      ['POST', '/api/experimental/job/job_1/cancel'],
      ['DELETE', '/api/shell/sh_1'],
    ])
      expect([method, route, await call(method, route)]).toEqual([method, route, 'sent']);
  } finally {
    globalThis.fetch = network;
    await lease.close();
  }
});

it('stops the server and reaps its detached jobs when a signal reaches the supervisor', async () => {
  const lease = await openCode2Lease(server('job'), () => client);
  try {
    for (let i = 0; i < 200 && !fs.existsSync(path.join(cwd, 'job')); i++) await Bun.sleep(10);
    const job = Number(fs.readFileSync(path.join(cwd, 'job'), 'utf8'));
    const supervisor = Number(fs.readFileSync(`/proc/${started().pid}/stat`, 'utf8').split(') ')[1].split(' ')[1]);
    process.kill(supervisor, 'SIGTERM');
    for (let i = 0; i < 300 && !lease.signal.aborted; i++) await Bun.sleep(10);
    expect(lease.signal.aborted).toBe(true);
    for (let i = 0; i < 300 && fs.existsSync('/proc/' + job); i++) await Bun.sleep(10);
    expect(fs.existsSync('/proc/' + job)).toBe(false);
    expect(lease.isReaped()).toBe(true);
  } finally {
    await lease.close();
  }
});

it('reports a reaped server after an unexpected exit without another launch', async () => {
  const lease = await openCode2Lease(server(), () => client);
  try {
    expect(lease.isReaped()).toBe(false);
    process.kill(started().pid, 'SIGKILL');
    for (let i = 0; i < 200 && !lease.signal.aborted; i++) await Bun.sleep(10);
    expect(lease.signal.aborted).toBe(true);
    expect(lease.isReaped()).toBe(true);
  } finally {
    await lease.close();
  }
});

for (const mode of ['bad', 'wrong', 'oversize', 'exit']) {
  it(`refuses ${mode} readiness before constructing the client`, async () => {
    const make = mock(() => client);
    await expect(openCode2Lease(server(mode), make)).rejects.toThrow();
    expect(make).not.toHaveBeenCalled();
  });
}

it('allows offline recovery after failed startup has reaped the server', async () => {
  const options = server('ready');
  const error = new Error('fixture plugin rejected');
  const verify = mock(async () => {
    throw error;
  });
  const open: OpenLease = async (_, directory, signal) =>
    openCode2Lease(
      { ...options, cwd: directory, signal, plugins: { plugins: [], verify } },
      () => client,
    ) as ReturnType<OpenLease>;
  const pool = openCode2Pool(
    { env: {}, plugins: options.plugins, gatewayHosts: [] } as Parameters<typeof openCode2Pool>[0],
    open,
    new AbortController().signal,
  );
  const work = mock(async () => {});
  await expect(pool.run(cwd, '', new AbortController().signal, work)).rejects.toBe(error);
  await Promise.resolve();
  expect(work).not.toHaveBeenCalled();
  expect(() => process.kill(started().pid, 0)).toThrow();
  expect(pool.offline).toBe(true);
});

it('reaps a child when plugin verification stalls during startup', async () => {
  const options = server('stuck');
  const verify = mock(() => new Promise<void>(() => {}));
  const start = openCode2Lease(
    { ...options, plugins: { plugins: [], verify }, startupMs: 1200, shutdownMs: 50 },
    () => client,
  );
  await expect(start).rejects.toThrow('startup timed out');
  expect(verify).toHaveBeenCalledTimes(1);
  expect(() => process.kill(started().pid, 0)).toThrow();
}, 5000);

it('aborts during readiness and releases the child without waiting for its URL', async () => {
  const options = server('silent');
  const controller = new AbortController();
  const start = openCode2Lease({ ...options, signal: controller.signal }, () => client);
  for (let n = 0; n < 150 && !fs.existsSync(path.join(cwd, 'started')); n++) await Bun.sleep(10);
  controller.abort();
  await expect(start).rejects.toThrow();
  expect(() => process.kill(started().pid, 0)).toThrow();
});

it('bounds the wait for cleanup without reopening the lease or stopping the reaper', async () => {
  const lease = await openCode2Lease(server('stuck'), () => client);
  const { pid } = started();
  jest.useFakeTimers();
  try {
    const closing = lease.close();
    expect(lease.signal.aborted).toBe(true);
    expect(lease.isReaped()).toBe(false);
    jest.advanceTimersByTime(3500);
    await expect(closing).rejects.toThrow('cleanup incomplete');
    expect(lease.close()).toBe(closing);
    expect(lease.signal.aborted).toBe(true);
  } finally {
    jest.useRealTimers();
  }
  for (let i = 0; i < 200 && fs.existsSync('/proc/' + pid); i++) await Bun.sleep(10);
  expect(fs.existsSync('/proc/' + pid)).toBe(false);
});

it.each([
  ['a mismatched procfs PID', 'os.getpid = lambda: -1'],
  [
    'equal PID numbers in nested namespaces',
    `from pathlib import Path
pid = os.readlink("/proc/self")
os.getpid = lambda: int(pid)
read = Path.read_text
Path.read_text = lambda path: f"NSpid:\\t{pid}\\t{pid}\\n" if str(path) == "/proc/self/status" else read(path)`,
  ],
])('rejects %s before forking', (_scenario, setup) => {
  allowSubprocess(['python3']);
  const supervisor = path.join(import.meta.dir, 'opencode2-supervisor.py');
  const check = `import os, runpy, sys
${setup}
os.fork = lambda: sys.exit("unexpected fork")
runpy.run_path(sys.argv.pop(1), run_name="__main__")`;
  const result = spawnSync('/usr/bin/python3', ['-I', '-S', '-c', check, supervisor, '500'], { encoding: 'utf8' });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('procfs PID namespace mismatch');
});

it('rejects a missing executable', async () => {
  const options = server();
  await expect(openCode2Lease({ ...options, executable: path.join(cwd, 'missing') }, () => client)).rejects.toThrow();
});
