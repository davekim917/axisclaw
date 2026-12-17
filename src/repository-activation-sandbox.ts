/**
 * Activation's Git through the git sandbox (src/repository-activation-ops.ts runs inside it). Classifying mounts the
 * checkout read-only; preparing it for adoption mounts it read-write, which agents could already write. A run that
 * gives no answer throws: the operator's command fails and nothing is moved.
 */
import { createHash } from 'crypto';

import { CONTAINER_IMAGE, DATA_DIR } from './config.js';
import { provenUnderRoots, runSandboxedEntry } from './git-sandbox.js';
import type { ActivationRequest, ActivationResult } from './repository-activation-ops.js';

const ACTIVATION_SANDBOX_TIMEOUT_MS = 20 * 60 * 1000;

const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === 'string');
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

function wellFormed(result: Record<string, unknown>): boolean {
  if (result.op === 'classify') {
    const c = result.checkout as Record<string, unknown> | null;
    return (
      typeof c === 'object' &&
      c !== null &&
      (c.origin === null || typeof c.origin === 'string') &&
      typeof c.head === 'string' &&
      typeof c.detached === 'boolean' &&
      isCount(c.localOnlyCommits) &&
      isCount(c.unpushedBranches) &&
      isStrings(c.dirtyPaths) &&
      isStrings(c.dirtyPathBytes) &&
      c.dirtyPathBytes.length === c.dirtyPaths.length &&
      typeof c.reusable === 'boolean' &&
      (c.reason === undefined || typeof c.reason === 'string')
    );
  }
  if (result.op === 'prepare') {
    const p = result.prepared as Record<string, unknown> | null;
    if (p === null) return typeof result.refused === 'string';
    return (
      result.refused === null &&
      typeof p === 'object' &&
      isCount(p.worktreesBefore) &&
      isCount(p.worktreesAfter) &&
      (p.remoteHead === null || typeof p.remoteHead === 'string') &&
      typeof p.detachedAt === 'string' &&
      isStrings(p.residue)
    );
  }
  if (result.op === 'inspect-canonical') {
    return (
      (result.origin === null || typeof result.origin === 'string') &&
      typeof result.head === 'string' &&
      isStrings(result.residue)
    );
  }
  return false;
}

function parse(value: unknown): ActivationResult {
  const result = value as Record<string, unknown> | null;
  if (result?.op === 'failed') throw new Error(`activation step failed in the sandbox: ${String(result.error)}`);
  if (typeof result !== 'object' || result === null || !wellFormed(result)) {
    throw new Error('activation sandbox printed a malformed result');
  }
  return value as ActivationResult;
}

/** Read-only, so the checkout's `worktree prune` sees the linked worktrees the host sees and keeps their records. */
function liveWorktreeMounts(request: ActivationRequest, roots: readonly string[]) {
  if (request.op !== 'prepare') return [];
  return request.liveWorktrees.map((owner) => {
    const source = provenUnderRoots(owner, roots);
    if (source === null) throw new Error(`linked worktree is outside the data root: ${owner}`);
    return { source, target: source, readonly: true };
  });
}

export async function runActivationInSandbox(
  request: ActivationRequest,
  roots: readonly string[] = [DATA_DIR],
  image: string = CONTAINER_IMAGE,
): Promise<ActivationResult> {
  const source = provenUnderRoots(request.path, roots);
  if (source === null) throw new Error(`activation path is outside the data root: ${request.path}`);
  const result = await runSandboxedEntry({
    entry: 'repository-activation-sandbox-entry',
    request: { ...request, path: source },
    mounts: [{ source, target: source, readonly: request.op !== 'prepare' }, ...liveWorktreeMounts(request, roots)],
    name: `nanoclaw-git-sandbox-activation-${createHash('sha256').update(source).digest('hex').slice(0, 16)}`,
    image,
    timeoutMs: ACTIVATION_SANDBOX_TIMEOUT_MS,
    memory: '2g',
    pids: 128,
    cpus: '2',
    parse,
  });
  if (result.op !== request.op) throw new Error(`activation sandbox answered ${result.op} to ${request.op}`);
  return result;
}

/** Every call goes through this object, so a test can run the same operations in-process. */
export const activationOps: {
  run: (request: ActivationRequest, roots?: readonly string[]) => Promise<ActivationResult>;
} = {
  run: (request, roots) => runActivationInSandbox(request, roots),
};
