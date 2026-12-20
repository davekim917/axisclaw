/**
 * The bootstrap guard tree this runner's tests judge against: the commit named in guard-core.pin.json, checked out
 * outside the repository so no node_modules sits on any path above it, as in a container's plugin mount.
 *
 *   bun scripts/guard-pin.ts     # fetch the pinned tree into the cache (CI runs this before the tests)
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

interface GuardPin {
  repository: string;
  commit: string;
  path: string;
}

const PIN_FILE = path.join(import.meta.dir, '..', 'guard-core.pin.json');

function readPin(): GuardPin {
  const pin = JSON.parse(fs.readFileSync(PIN_FILE, 'utf8')) as GuardPin;
  if (!/^[0-9a-f]{40}$/.test(pin.commit)) throw new Error(`${PIN_FILE}: commit must be a full 40-hex sha, got ${pin.commit}`);
  return pin;
}

function checkoutDir(pin: GuardPin): string {
  return path.join(os.tmpdir(), 'nanoclaw-guard-pin', pin.commit);
}

/** The pinned `plugins/workflow-agents/hooks` directory; throws, naming the fetch command, when it is not fetched. */
export function pinnedGuardHooksDir(): string {
  const pin = readPin();
  const dir = path.join(checkoutDir(pin), pin.path);
  if (!fs.existsSync(path.join(checkoutDir(pin), '.fetched'))) {
    throw new Error(`the pinned guard tree ${pin.commit} is not fetched: run \`bun run guard:pin-fetch\` in container/agent-runner`);
  }
  return dir;
}

function git(cwd: string, args: string[]): string {
  const env: Record<string, string> = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: os.tmpdir(), GIT_TERMINAL_PROMPT: '0' };
  const result = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${result.error?.message ?? `exit ${result.status}`}): ${result.stderr.trim()}`);
  }
  return result.stdout.trim();
}

function fetchPinned(): string {
  const pin = readPin();
  const final = checkoutDir(pin);
  if (fs.existsSync(path.join(final, '.fetched'))) return final;
  fs.mkdirSync(path.dirname(final), { recursive: true });
  const staging = fs.mkdtempSync(`${final}.partial-`);
  try {
    git(staging, ['init', '-q']);
    git(staging, ['remote', 'add', 'origin', pin.repository]);
    git(staging, ['sparse-checkout', 'set', '--no-cone', `/${pin.path}/`]);
    git(staging, ['fetch', '-q', '--depth', '1', 'origin', pin.commit]);
    git(staging, ['checkout', '-q', 'FETCH_HEAD']);
    const head = git(staging, ['rev-parse', 'HEAD']);
    if (head !== pin.commit) throw new Error(`fetched ${head}, not the pinned ${pin.commit}`);
    fs.writeFileSync(path.join(staging, '.fetched'), `${head}\n`);
    fs.rmSync(final, { recursive: true, force: true });
    fs.renameSync(staging, final);
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw err;
  }
  return final;
}

if (import.meta.main) {
  const dir = fetchPinned();
  console.log(`guard pin: ${readPin().commit} at ${dir}`);
}
