import { afterAll, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { allowSubprocess } from './test-hermeticity.js';

/**
 * The runner's git tools block on spawnSync. A Bun that loses a child's exit when a collection runs during the wait
 * leaves that call waiting forever. The loss needs stderr to be a pipe and the stderr writers collected inside an
 * earlier spawnSync, so the probe runs in its own Bun, forces that collection, and reports whether it happened.
 */
const PROBE = `
globalThis.writers = [];
const refs = [];
for (let i = 0; i < 3; i++) {
  const writer = Bun.stderr.writer();
  writer.write('');
  writer.flush();
  globalThis.writers.push(writer);
  refs.push(new WeakRef(writer));
}
await Bun.sleep(0);
Bun.spawnSync({
  cmd: ['true'],
  stdout: 'pipe',
  stderr: 'ignore',
  get maxBuffer() {
    Bun.gc(true);
    globalThis.writers = null;
  },
});
const collected = refs.filter((ref) => ref.deref() === undefined).length;
const second = Bun.spawnSync({ cmd: ['sh', '-c', 'sleep 0.1; echo polled'], stdout: 'pipe', stderr: 'pipe', timeout: 3000 });
console.log(JSON.stringify({ collected, stdout: second.stdout.toString(), exitedDueToTimeout: second.exitedDueToTimeout }));
`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spawn-sync-runtime-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('the Bun runtime', () => {
  it('sees a spawnSync child exit after a collection ran during an earlier spawnSync', () => {
    const probe = path.join(dir, 'probe.js');
    fs.writeFileSync(probe, PROBE);
    allowSubprocess([process.execPath]);
    const run = Bun.spawnSync([process.execPath, probe], {
      cwd: dir,
      env: { PATH: process.env.PATH ?? '', BUN_JSC_slowPathAllocsBetweenGCs: '3' },
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 20_000,
    });
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout.toString())).toEqual({ collected: 3, stdout: 'polled\n', exitedDueToTimeout: false });
  }, 30_000);
});
