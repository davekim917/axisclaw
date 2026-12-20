/**
 * Publish's, transfer's and checkout's Git through the git sandbox (src/repository-action-ops.ts runs inside it). Each operation
 * mounts only what it reads, read-only, except: detaching writes the staging clone (agent-built, so already
 * agent-writable), and relinking writes the canonical's .git under the agent overlays. A run that gives no answer
 * throws, so the action fails before any move.
 */
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';

import { CONTAINER_IMAGE } from './config.js';
import { provenUnderRoots, runSandboxedEntry, type SandboxMount } from './git-sandbox.js';
import { canonicalGitOverlays } from './modules/repository-workspaces/refresh-sandbox.js';
import type { ActionRefusal, RepositoryActionRequest, RepositoryActionResult } from './repository-action-ops.js';

const ACTION_SANDBOX_TIMEOUT_MS = 5 * 60 * 1000;
const REFUSALS: ReadonlySet<string> = new Set<ActionRefusal>([
  'commondir-elsewhere',
  'not-normal-clone',
  'identity-ambiguous',
  'submodule-gitlink',
  'worktree-gitlink',
  'dirty',
  'not-linked-worktree',
  'other-canonical',
  'locked',
  'registration-mismatch',
]);

/** A request this host must not run, or an answer it cannot trust: retrying gives the same result. */
export class RepositoryActionContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RepositoryActionContractError';
  }
}

function checkoutReadOk(value: unknown): boolean {
  const read = value as Record<string, unknown> | null;
  if (typeof read !== 'object' || read === null || typeof read.path !== 'string') return false;
  const headOk =
    'unreadable' in read
      ? typeof read.unreadable === 'string' && !('branch' in read)
      : read.branch === null || typeof read.branch === 'string';
  return headOk && (!('commonDirIsCanonical' in read) || typeof read.commonDirIsCanonical === 'boolean');
}

function checkoutInspectOk(result: Record<string, unknown>): boolean {
  if (!Array.isArray(result.checkouts)) return false;
  if (result.refused !== null)
    return result.branchValid === null && result.originHead === null && result.checkouts.length === 0;
  return (
    (result.branchValid === null || typeof result.branchValid === 'boolean') &&
    (result.originHead === null ||
      (typeof result.originHead === 'string' && /^refs\/remotes\/origin\/[^\s]+$/.test(result.originHead))) &&
    result.checkouts.every(checkoutReadOk)
  );
}

function parse(value: unknown): RepositoryActionResult {
  const result = value as Record<string, unknown> | null;
  if (result?.op === 'failed') throw new Error(`repository action step failed in the sandbox: ${String(result.error)}`);
  const refusalOk = result !== null && (result.refused === null || REFUSALS.has(String(result.refused)));
  const ok =
    typeof result === 'object' &&
    refusalOk &&
    (['inspect-clone', 'transfer-check', 'relink'].includes(String(result.op)) ||
      (result.op === 'checkout-inspect' && checkoutInspectOk(result)) ||
      (result.op === 'detach' &&
        (result.refused === null
          ? typeof result.head === 'string' && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(result.head)
          : result.head === null)));
  if (!ok) throw new RepositoryActionContractError('repository action sandbox printed a malformed result');
  return value as RepositoryActionResult;
}

function proven(target: string, roots: readonly string[]): string {
  const source = provenUnderRoots(target, roots);
  if (source === null)
    throw new RepositoryActionContractError(`repository action path is outside its roots: ${target}`);
  return source;
}

export function repositoryActionMounts(request: RepositoryActionRequest, roots: readonly string[]): SandboxMount[] {
  switch (request.op) {
    case 'inspect-clone':
      return [{ source: proven(request.path, roots), target: request.path, readonly: true }];
    case 'detach':
      return [{ source: proven(request.path, roots), target: request.path, readonly: false }];
    case 'transfer-check':
      return [
        { source: proven(request.canonical, roots), target: request.canonical, readonly: true },
        { source: proven(request.source, roots), target: request.source, readonly: true },
      ];
    case 'checkout-inspect':
      return [
        { source: proven(request.canonical, roots), target: request.canonical, readonly: true },
        ...request.checkouts.map((checkout) => ({
          source: proven(checkout.path, roots),
          target: checkout.path,
          readonly: true,
        })),
      ];
    case 'relink': {
      const gitDir = proven(path.join(request.canonical, '.git'), roots);
      // Agents get a read-only placeholder where these are missing; a missing one here would be left writable instead.
      for (const name of ['HEAD', 'index']) {
        if (!fs.lstatSync(path.join(gitDir, name), { throwIfNoEntry: false })?.isFile()) {
          throw new Error(`canonical has no ${name} to hold read-only: ${gitDir}`);
        }
      }
      return [
        { source: gitDir, target: gitDir, readonly: false },
        ...canonicalGitOverlays(gitDir, ['HEAD', 'index']),
        { source: proven(request.worktree, roots), target: request.worktree, readonly: true },
      ];
    }
  }
}

export async function runRepositoryActionInSandbox(
  request: RepositoryActionRequest,
  roots: readonly string[],
  image: string = CONTAINER_IMAGE,
): Promise<RepositoryActionResult> {
  const mounts = repositoryActionMounts(request, roots);
  for (const mount of mounts) {
    if (mount.source !== mount.target) {
      throw new RepositoryActionContractError(`repository action path is not canonical: ${mount.target}`);
    }
  }
  const result = await runSandboxedEntry({
    entry: 'repository-action-sandbox-entry',
    request,
    mounts,
    name: `nanoclaw-git-sandbox-action-${createHash('sha256').update(JSON.stringify(request)).digest('hex').slice(0, 16)}`,
    image,
    timeoutMs: ACTION_SANDBOX_TIMEOUT_MS,
    memory: '1g',
    pids: 128,
    cpus: '1',
    parse,
  });
  if (result.op !== request.op) throw new Error(`repository action sandbox answered ${result.op} to ${request.op}`);
  return result;
}

/** Every call goes through this object, so a test can run the same operations in-process. */
export const repositoryActionOps: {
  run: (request: RepositoryActionRequest, roots: readonly string[]) => Promise<RepositoryActionResult>;
} = {
  run: (request, roots) => runRepositoryActionInSandbox(request, roots),
};
