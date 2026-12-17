/**
 * Linked-worktree removal and deregistration through the git sandbox (src/linked-worktree-ops.ts runs inside it).
 * Callers hold the canonical's repository lock, the one containers take for create_worktree, so the sandbox takes
 * none. A run that gives no answer keeps everything.
 */
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';

import { linkedCanonicalGitDir } from './checkout-proof.js';
import { CONTAINER_IMAGE, DATA_DIR } from './config.js';
import { provenUnderRoots, runSandboxedEntry, type SandboxMount } from './git-sandbox.js';
import type { LinkedWorktreeRequest, LinkedWorktreeResult } from './linked-worktree-ops.js';
import { log } from './log.js';
import { canonicalGitOverlays } from './modules/repository-workspaces/refresh-sandbox.js';

export type LinkedWorktreeRunner = (request: LinkedWorktreeRequest) => Promise<LinkedWorktreeResult>;

const VERDICTS = new Set(['keep', 'remove', 'removed', 'deregistered']);
const LINKED_SANDBOX_TIMEOUT_MS = 4 * 60 * 1000;

function proven(target: string, roots: readonly string[]): string {
  const source = provenUnderRoots(target, roots);
  if (source === null) throw new Error(`outside the data root: ${target}`);
  return source;
}

/** Which mounts an operation gets: removal writes the canonical's .git and the worktree's parent, nothing else does. */
export function linkedWorktreeMounts(request: LinkedWorktreeRequest, roots: readonly string[]): SandboxMount[] {
  if (request.op === 'references' || (request.op === 'remove' && request.decideOnly)) {
    const worktree = proven(request.worktree, roots);
    const canonical = request.op === 'remove' ? request.canonical : null;
    const mounts: SandboxMount[] = [{ source: worktree, target: worktree, readonly: true }];
    if (canonical) {
      const gitDir = proven(path.join(canonical, '.git'), roots);
      mounts.push({ source: gitDir, target: gitDir, readonly: true });
    } else {
      const gitDir = linkedCanonicalGitDir(request.worktree);
      if (gitDir) mounts.push({ source: proven(gitDir, roots), target: gitDir, readonly: true });
    }
    return mounts;
  }
  const gitDir = proven(path.join(request.canonical, '.git'), roots);
  // Agents get a read-only placeholder where these are missing; a missing one here would be left writable instead.
  for (const name of ['HEAD', 'index']) {
    if (!fs.lstatSync(path.join(gitDir, name), { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`canonical has no ${name} to hold read-only: ${gitDir}`);
    }
  }
  // Removal needs neither HEAD nor index of the canonical, so they stay fixed with the rest of what agents cannot write.
  const mounts: SandboxMount[] = [
    { source: gitDir, target: gitDir, readonly: false },
    ...canonicalGitOverlays(gitDir, ['HEAD', 'index']),
  ];
  if (request.op === 'remove') {
    // The parent, not the worktree: a worktree that is itself a mount point cannot be removed (busy), and Git would
    // already have dropped its admin dir by then.
    const parent = proven(path.dirname(request.worktree), roots);
    mounts.push({ source: parent, target: parent, readonly: false });
  } else {
    // Read-only, so the "owner is missing" check inside sees what the host sees, not an unmounted path. An owner
    // outside the data root (a container path) could exist where nothing here can look, so it is refused.
    const parent = path.dirname(request.owner);
    if (!roots.some((root) => !path.relative(fs.realpathSync(root), path.resolve(parent)).startsWith('..'))) {
      throw new Error(`owner outside the data root: ${request.owner}`);
    }
    if (fs.existsSync(parent)) {
      const source = proven(parent, roots);
      mounts.push({ source, target: source, readonly: true });
    }
  }
  return mounts;
}

function parseResult(value: unknown): LinkedWorktreeResult {
  const result = value as Partial<LinkedWorktreeResult> | null;
  if (
    !result ||
    typeof result.verdict !== 'string' ||
    !VERDICTS.has(result.verdict) ||
    typeof result.reason !== 'string'
  ) {
    throw new Error('linked-worktree sandbox printed a malformed result');
  }
  return result as LinkedWorktreeResult;
}

export async function runLinkedWorktreeInSandbox(
  request: LinkedWorktreeRequest,
  roots: readonly string[] = [DATA_DIR],
  image: string = CONTAINER_IMAGE,
): Promise<LinkedWorktreeResult> {
  const subject = request.op === 'deregister' ? request.adminDir : request.worktree;
  try {
    return await runSandboxedEntry({
      entry: 'linked-worktree-sandbox-entry',
      request,
      mounts: linkedWorktreeMounts(request, roots),
      name: `nanoclaw-git-sandbox-linked-${createHash('sha256').update(subject).digest('hex').slice(0, 16)}`,
      image,
      timeoutMs: LINKED_SANDBOX_TIMEOUT_MS,
      memory: '1g',
      pids: 128,
      cpus: '1',
      parse: parseResult,
    });
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: a run that gives no answer keeps the worktree and its registration
  } catch (err) {
    log.warn('Linked-worktree sandbox failed; keeping it', { op: request.op, subject, err });
    return { verdict: 'keep', reason: 'linked-sandbox-failed' };
  }
}

/** Every call goes through this object, so a test can run the same operations in-process. */
export const linkedWorktreeOps: { run: LinkedWorktreeRunner } = {
  run: (request) => runLinkedWorktreeInSandbox(request),
};
