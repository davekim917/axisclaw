/** A host script a target pins by its sha256. The bytes that were hashed run, never the path, which can change since. */
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import { APPROVED_RUN_DIR, type PinnedScript } from './targets.js';

const execFileAsync = promisify(execFile);

/** In fixed words, since the error's own text holds the command line and whatever the script wrote to stderr. */
function howItEnded({ killed, code }: { killed?: boolean; code?: unknown }): string {
  if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'printed too much';
  if (killed) return 'ran over its time';
  return typeof code === 'number' ? `exited with code ${code}` : 'could not run';
}

/** What the script prints, given `args` and then a file holding `input`. */
export async function runPinned(
  what: string,
  pin: PinnedScript,
  args: string[],
  input: string,
  timeout: number,
): Promise<{ stdout: string } | { error: string }> {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(pin.path);
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: a missing script answers nothing
  } catch {
    return { error: `${what} is not installed on this host` };
  }
  if (createHash('sha256').update(bytes).digest('hex') !== pin.sha256) {
    return { error: `${what} does not match its pinned sha256, so it did not run` };
  }
  const dir = path.join(APPROVED_RUN_DIR, 'tmp');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${randomUUID()}.in`);
  const script = path.join(dir, `${randomUUID()}.py`);
  fs.writeFileSync(file, input, { mode: 0o600 });
  fs.writeFileSync(script, bytes, { mode: 0o600 });
  try {
    return await execFileAsync('python3', ['-I', script, ...args, file], {
      timeout,
      // A script that catches SIGTERM could still exit as if it had answered.
      killSignal: 'SIGKILL',
      maxBuffer: 16 * 1024 * 1024,
      // The host's own environment holds its tokens and the gateway's proxy.
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
    });
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: a crashed or timed-out script answers nothing
  } catch (err) {
    return { error: `${what} ${howItEnded(err as { killed?: boolean; code?: unknown })}` };
  } finally {
    fs.rmSync(file, { force: true });
    fs.rmSync(script, { force: true });
  }
}
