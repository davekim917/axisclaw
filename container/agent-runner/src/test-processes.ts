import { readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, sep } from 'node:path';

/** A process that has ended, or whose details belong to another user, reads as empty. */
function read(get: () => string): string {
  try {
    return get();
  } catch (error) {
    if (!['ENOENT', 'ESRCH', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    return '';
  }
}

/** The physical path of a test's own scratch directory, as `/proc` shows it. Any wider path would match other work. */
export function scratchRoot(dir: string): string {
  const root = isAbsolute(dir) ? realpathSync(dir) : '';
  if (!root.startsWith(realpathSync(tmpdir()) + sep) || !statSync(root).isDirectory())
    throw new Error(`not a directory inside ${tmpdir()}: ${JSON.stringify(dir)}`);
  return root;
}

/**
 * The processes a test started in `root`, found by working directory or by an argument that is a path in it. Parentage
 * would miss a child whose parent has already died.
 */
function processesUnder(root: string): { pid: number; command: string }[] {
  const inside = (path: string) => (path + sep).startsWith(root + sep);
  return readdirSync('/proc')
    .filter((name) => /^\d+$/.test(name) && Number(name) !== process.pid)
    .map((name) => ({
      pid: Number(name),
      cwd: read(() => readlinkSync(`/proc/${name}/cwd`)),
      argv: read(() => readFileSync(`/proc/${name}/cmdline`, 'utf8')).split('\0'),
    }))
    .filter(({ cwd, argv }) => [cwd, ...argv].some(inside))
    .map(({ pid, argv }) => ({ pid, command: argv.join(' ').trim() }));
}

function signal(pid: number, name: 'SIGTERM' | 'SIGKILL') {
  try {
    process.kill(pid, name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

/** Reads twice before it reports none: one that starts while its parent exits can miss a single reading of the list. */
function leftUnder(root: string) {
  const left = processesUnder(root);
  return left.length > 0 ? left : processesUnder(root);
}

/** Ends every process under `dir`, by SIGKILL when SIGTERM is ignored, and throws when one is still there. */
export async function endProcessesUnder(dir: string, graceMs = 2000) {
  const root = scratchRoot(dir);
  let left = leftUnder(root);
  for (const [name, waitMs] of [
    ['SIGTERM', graceMs],
    ['SIGKILL', 5000],
  ] as const) {
    const deadline = Date.now() + waitMs;
    while (left.length > 0 && Date.now() < deadline) {
      for (const { pid } of left) signal(pid, name);
      await Bun.sleep(25);
      left = leftUnder(root);
    }
  }
  if (left.length > 0)
    throw new Error(`left running under ${root}: ${left.map(({ pid, command }) => `${pid} ${command}`).join('; ')}`);
}
