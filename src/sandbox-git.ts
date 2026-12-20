/**
 * Git as the git sandbox's operations run it: the repository's own filter drivers neutralised on every call (they are
 * programs the repository's writers chose), output kept as raw bytes, and a failure thrown, never read as empty.
 */
import { execFileSync } from 'child_process';

import { readRepositoryFilterNames } from './checkout-proof.js';
import { safeGitArgs, safeGitEnv } from './safe-git.js';

const MAX_GIT_OUTPUT = 256 * 1024 * 1024;
const filterNames = new Map<string, string[]>();

/** The checkout's own filter drivers, neutralised on every call: they are programs the checkout's writers chose. */
function filtersOf(cwd: string): string[] {
  let names = filterNames.get(cwd);
  if (!names) {
    try {
      names = readRepositoryFilterNames(cwd, safeGitEnv());
    } catch (cause) {
      throw new Error(`cannot read the filter drivers configured in ${cwd}`, { cause });
    }
    filterNames.set(cwd, names);
  }
  return names;
}

/**
 * Whether a failed git ran to an exit status, through any wrapping: an answer about the repository. A git that was
 * killed, timed out or never started carries a signal or a system error code instead, and is a failed run.
 */
export function gitRanToExit(err: unknown): boolean {
  for (let cause: unknown = err; cause instanceof Error || typeof cause === 'object'; ) {
    const failure = cause as { signal?: unknown; code?: unknown; cause?: unknown } | null;
    if (!failure) break;
    if (failure.signal || typeof failure.code === 'string') return false;
    cause = failure.cause;
  }
  return true;
}

export function gitBytes(cwd: string, args: string[], timeout: number): Buffer {
  return execFileSync('git', safeGitArgs(['-C', cwd, ...args], undefined, filtersOf(cwd)), {
    encoding: 'buffer',
    env: safeGitEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout,
    maxBuffer: MAX_GIT_OUTPUT,
  });
}
