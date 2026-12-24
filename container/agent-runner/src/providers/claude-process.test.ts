import fs from 'node:fs';

import { expect, it, spyOn } from 'bun:test';

import { allowSubprocess } from '../test-hermeticity.js';
import { createClaudeProcess } from './claude-process.js';

/** Runs `script` where the CLI would run, and waits for its first line of output. */
async function start(script: string, env: Record<string, string> = {}, signal = new AbortController().signal) {
  allowSubprocess(['sh']);
  const cli = createClaudeProcess();
  const child = cli.spawn({ command: 'sh', args: ['-c', script], env: { PATH: process.env.PATH, ...env }, signal });
  const line = await new Promise<string>((resolve) => child.stdout.once('data', (data) => resolve(String(data))));
  return { cli, child, line: line.trim() };
}

function runs(pid: string): boolean {
  if (!fs.existsSync(`/proc/${pid}/stat`)) return false;
  return !/\) [ZX] /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
}

async function expectGone(pid: string): Promise<void> {
  for (let i = 0; i < 20 && runs(pid); i++) await Bun.sleep(25);
  expect(runs(pid)).toBe(false);
}

it('is gone with its commands after stop(), also when it ignores SIGTERM and the query was aborted', async () => {
  const query = new AbortController();
  // As the CLI starts its commands: in a process session of their own.
  const script = "trap '' TERM; setsid sleep 60 & echo $!; while :; do sleep 0.2; done";
  const { cli, child, line: command } = await start(script, {}, query.signal);
  expect(runs(command)).toBe(true);
  query.abort();
  await cli.stop();
  expect(child.signalCode).toBe('SIGKILL');
  await expectGone(command);
}, 15_000);

it('takes along a command it started while ending on SIGTERM', async () => {
  const { cli, child } = await start(
    "trap 'setsid sleep 60 & echo $!; sleep 0.3; exit 0' TERM; echo ready; while :; do sleep 0.05; done",
  );
  const command = new Promise<string>((resolve) => child.stdout.once('data', (data) => resolve(String(data).trim())));
  await cli.stop();
  expect(child.exitCode).toBe(0);
  await expectGone(await command);
});

it('finds its commands also when one of its threads ends while they are read', async () => {
  const { cli, line: command } = await start("trap '' TERM; setsid sleep 60 & echo $!; wait; sleep 60");
  const threads = fs.readdirSync;
  const read = spyOn(fs, 'readdirSync').mockImplementation(((dir: string) => ['999999999', ...threads(dir)]) as never);
  try {
    await cli.stop();
  } finally {
    read.mockRestore();
  }
  await expectGone(command);
}, 15_000);

it('takes along what it left running when it ends on SIGTERM', async () => {
  const { cli, child, line: server } = await start('sleep 60 & echo $!; wait');
  await cli.stop();
  expect(child.signalCode).toBe('SIGTERM');
  await expectGone(server);
});

it('still ends, and does not throw, when its commands cannot be read', async () => {
  const { cli, child } = await start('echo ready; exec sleep 60');
  const read = spyOn(fs, 'readdirSync').mockImplementation(() => {
    throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
  });
  try {
    await cli.stop();
  } finally {
    read.mockRestore();
  }
  expect(child.signalCode).toBe('SIGKILL');
});

it("is this process's child and in its session, by which the image tells it from an agent's own", async () => {
  const { cli, line } = await start('cut -d" " -f4,6 /proc/$$/stat; sleep 60');
  const session = fs.readFileSync('/proc/self/stat', 'utf8').split(' ')[5];
  expect(line).toBe(`${process.pid} ${session}`);
  await cli.stop();
});

it('reports what it wrote to stderr without the credentials it was started with', async () => {
  const { cli } = await start('echo "no conversation found, key $EXAMPLE_API_KEY, Bearer abc.def" >&2; echo ready', {
    EXAMPLE_API_KEY: 'made-up-value-1',
  });
  expect(await cli.stderr()).toBe('no conversation found, key [redacted], Bearer [redacted]');
});
