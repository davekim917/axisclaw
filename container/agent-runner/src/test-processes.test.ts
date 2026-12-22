import { afterEach, beforeEach, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { allowSubprocess } from './test-hermeticity.js';
import { endProcessesUnder, scratchRoot } from './test-processes.js';

// Ignores SIGTERM, as does all it starts, and leaves one child whose parent has already died.
const STUBBORN = "trap '' TERM; (sleep 300 & echo $! > orphan); echo $$ > parent; exec sleep 300";

let dir = '';
const spawned: number[] = [];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-processes-'));
  allowSubprocess(['bash', 'sleep', process.execPath]);
});

afterEach(() => {
  for (const pid of spawned.splice(0)) {
    if (alive(pid)) process.kill(pid, 'SIGKILL');
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    return false;
  }
}

async function until(done: () => boolean) {
  for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(25);
}

const pidIn = (name: string) => Number(fs.readFileSync(path.join(dir, name), 'utf8'));

async function stubbornPids(): Promise<number[]> {
  await until(() => ['parent', 'orphan'].every((name) => fs.existsSync(path.join(dir, name)) && pidIn(name) > 0));
  const pids = [pidIn('parent'), pidIn('orphan')];
  spawned.push(...pids);
  return pids;
}

it('gives a process its SIGTERM before ending it', async () => {
  Bun.spawn(['bash', '-c', "trap 'echo > stopped; exit' TERM; echo > ready; while :; do sleep 0.02; done"], { cwd: dir });
  await until(() => fs.existsSync(path.join(dir, 'ready')));

  await endProcessesUnder(dir);

  expect(fs.existsSync(path.join(dir, 'stopped'))).toBe(true);
});

it('ends a tree that ignores SIGTERM, an orphan included, and nothing outside the directory', async () => {
  Bun.spawn(['bash', '-c', STUBBORN], { cwd: dir });
  const outsider = Bun.spawn(['sleep', '300'], { cwd: os.tmpdir() });
  const reader = Bun.spawn(['bash', '-c', 'read -r', 'reader', `--log=${dir}/log`], {
    cwd: os.tmpdir(),
    stdin: 'pipe',
  });
  spawned.push(outsider.pid, reader.pid);
  const pids = await stubbornPids();
  expect(pids.map(alive)).toEqual([true, true]);

  await endProcessesUnder(dir, 100);

  await until(() => !pids.some(alive));
  expect(pids.map(alive)).toEqual([false, false]);
  expect(alive(outsider.pid)).toBe(true);
  expect(alive(reader.pid)).toBe(true);
});

it('ends a process whose directory is named through a symlink', async () => {
  const link = `${dir}-link`;
  fs.symlinkSync(dir, link);
  try {
    const child = Bun.spawn(['sleep', '300'], { cwd: dir });
    spawned.push(child.pid);
    await endProcessesUnder(link);
    expect(await child.exited).toBeGreaterThan(0);
  } finally {
    fs.unlinkSync(link);
  }
});

it('gives a child started during shutdown its SIGTERM too, without waiting out the grace', async () => {
  Bun.spawn(['bash', '-c', "trap 'trap : TERM; sleep 0.3; sleep 300 & sleep 0.3; exit' TERM; echo > ready; while :; do sleep 0.02; done"], { cwd: dir });
  await until(() => fs.existsSync(path.join(dir, 'ready')));
  const started = Date.now();

  await endProcessesUnder(dir, 12_000);

  expect(Date.now() - started).toBeLessThan(6000);
}, 30_000);

// Checked on the resolver: a broken check reached through endProcessesUnder would end every process of this user.
it('refuses any path that is not a directory inside the temp directory', () => {
  const file = path.join(dir, 'file');
  fs.writeFileSync(file, '');
  const outside = path.join(dir, 'outside');
  fs.symlinkSync('/usr', outside);
  for (const bad of ['', '.', '/', os.tmpdir(), `${os.tmpdir()}/`, import.meta.dir, file, outside, path.join(dir, 'missing')])
    expect(() => scratchRoot(bad), bad).toThrow();
  expect(scratchRoot(dir)).toBe(fs.realpathSync(dir));
});

it.each([
  ['throws', "throw new Error('before teardown')"],
  ['times out', 'await new Promise(() => {})'],
])('ends what a test left when it %s before its own teardown', async (_, failure) => {
  fs.writeFileSync(
    path.join(dir, 'fails.test.ts'),
    `import { afterAll, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { endProcessesUnder } from ${JSON.stringify(path.join(import.meta.dir, 'test-processes.ts'))};
afterAll(() => endProcessesUnder(${JSON.stringify(dir)}, 100), 20000);
test('fails', async () => {
  Bun.spawn(['bash', '-c', ${JSON.stringify(STUBBORN)}], { cwd: ${JSON.stringify(dir)} });
  while (!existsSync('parent')) await Bun.sleep(10);
  ${failure};
}, 2000);
`,
  );
  const run = Bun.spawn([process.execPath, 'test', './fails.test.ts'], { cwd: dir, stdout: 'pipe', stderr: 'pipe' });
  const pids = await stubbornPids();
  expect(await run.exited).toBe(1);

  await until(() => !pids.some(alive));
  expect(pids.map(alive)).toEqual([false, false]);
}, 30_000);
