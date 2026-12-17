/**
 * Linked-worktree removal and deregistration, run only inside the git sandbox (src/linked-worktree-sandbox-entry.ts):
 * the worktree and its canonical's .git are agent-writable, so their Git never runs on the host. Every Git result is
 * read by exit status, so a Git that fails keeps the worktree, never reads as clean or gone.
 */
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';

import { checkoutGitEnv, provenDisposable, repositoryFilterNames, WORKER_BUDGET } from './checkout-proof.js';
import { safeGitArgs, safeGitEnv } from './safe-git.js';

interface LinkedRemovalRequest {
  op: 'remove';
  worktree: string;
  canonical: string;
  /** The branch this topic's own create_worktree made; it is deleted with the worktree, at the HEAD proved here. */
  generatedBranch: string;
  idleDays: number;
  minimumIdleDays: number;
  staleDays: number;
  /** Decide only: every check, no removal. */
  decideOnly: boolean;
}

interface DeregistrationRequest {
  op: 'deregister';
  canonical: string;
  adminDir: string;
  owner: string;
  expectedGitdir: string;
  /** A legacy journal cannot name its worktree: keep any whose HEAD the integration branch does not contain. */
  requireIntegrationAncestor: boolean;
}

interface LinkedReferencesRequest {
  op: 'references';
  worktree: string;
  idleDays: number;
  minimumIdleDays: number;
  staleDays: number;
}

export type LinkedWorktreeRequest = LinkedRemovalRequest | DeregistrationRequest | LinkedReferencesRequest;

export interface LinkedWorktreeResult {
  verdict: 'keep' | 'remove' | 'removed' | 'deregistered';
  reason: string;
  /** For the references op: the branch policy and the clone-grade proof, each on its own. */
  policy?: { eligible: boolean; reason: string };
  proof?: { ok: boolean; reason: string };
}

interface GitRun {
  status: number | null;
  stdout: string;
}

function run(cwd: string, args: string[], filters: readonly string[] = []): GitRun {
  const result = spawnSync('git', safeGitArgs(['-c', 'gc.auto=0', ...args], undefined, filters), {
    cwd,
    env: safeGitEnv(checkoutGitEnv(cwd)),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error || result.signal) return { status: null, stdout: '' };
  return { status: result.status, stdout: result.stdout.trim() };
}

/**
 * Git in the canonical, named by its .git: only that dir is mounted, so the canonical's own path is a root-owned
 * mount point, which repository discovery would refuse as dubious ownership.
 */
function runInCanonical(canonical: string, args: string[], filters: readonly string[] = []): GitRun {
  const gitDir = path.join(canonical, '.git');
  return run(gitDir, [`--git-dir=${gitDir}`, ...args], filters);
}

/** Git's own answer to where `gitDir` keeps its objects and refs, as a real path, or null when it cannot say. */
function commonDirOf(cwd: string, gitDir: string): string | null {
  const common = run(cwd, ['--git-dir', gitDir, 'rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (common.status !== 0 || common.stdout === '') return null;
  try {
    return fs.realpathSync(common.stdout);
    // eslint-disable-next-line no-catch-all/no-catch-all -- deny: a common dir that cannot be resolved reads as unknown, so the worktree is kept
  } catch {
    return null;
  }
}

function canonicalGitDir(canonical: string): string | null {
  try {
    return fs.realpathSync(path.join(canonical, '.git'));
    // eslint-disable-next-line no-catch-all/no-catch-all -- deny: an unresolvable canonical .git reads as unknown, so the worktree is kept
  } catch {
    return null;
  }
}

/** The branch policy: clean, pushed, idle, and either merged, gone from origin, or detached and stale. */
function branchPolicy(
  worktree: string,
  filters: readonly string[],
  idleDays: number,
  minimumIdleDays: number,
  staleDays: number,
): { eligible: boolean; reason: string; branch: string | null } {
  const keep = (reason: string) => ({ eligible: false, reason, branch: null });
  const status = run(worktree, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], filters);
  if (status.status !== 0) return keep('status-failed');
  if (status.stdout !== '') return keep('dirty');
  const unpushed = run(worktree, ['log', 'HEAD', '--not', '--remotes', '--oneline']);
  if (unpushed.status !== 0) return keep('log-failed');
  if (unpushed.stdout !== '') return keep('unpushed');
  if (idleDays < minimumIdleDays) return keep('recent');

  const symbolic = run(worktree, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (symbolic.status === 1) {
    return { eligible: idleDays >= staleDays, reason: 'detached-remote-contained', branch: null };
  }
  if (symbolic.status !== 0 || symbolic.stdout === '') return keep('branch-unreadable');
  const branch = symbolic.stdout;
  const remoteHead = run(worktree, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
  let merged = false;
  if (remoteHead.status === 0 && remoteHead.stdout !== '') {
    const ancestor = run(worktree, ['merge-base', '--is-ancestor', 'HEAD', remoteHead.stdout]);
    if (ancestor.status !== 0 && ancestor.status !== 1) return keep('merge-base-failed');
    merged = ancestor.status === 0;
  } else if (remoteHead.status !== 1) {
    return keep('origin-head-unreadable');
  }
  const remoteBranch = run(worktree, ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${branch}`]);
  if (remoteBranch.status !== 0 && remoteBranch.status !== 1) return keep('show-ref-failed');
  const gone = remoteBranch.status === 1;
  return {
    eligible: merged || gone,
    reason: merged ? 'merged' : gone ? 'remote-branch-gone' : 'unmerged',
    branch,
  };
}

function isLinkedTo(worktree: string, canonical: string): boolean {
  const pointer = fs.lstatSync(path.join(worktree, '.git'), { throwIfNoEntry: false });
  if (!pointer?.isFile()) return false;
  const canonicalGit = canonicalGitDir(canonical);
  const common = run(worktree, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (canonicalGit === null || common.status !== 0 || common.stdout === '') return false;
  try {
    return fs.realpathSync(common.stdout) === canonicalGit;
    // eslint-disable-next-line no-catch-all/no-catch-all -- deny: a common dir that cannot be resolved is not the canonical, so the worktree is kept
  } catch {
    return false;
  }
}

function removeLinkedWorktree(request: LinkedRemovalRequest): LinkedWorktreeResult {
  const keep = (reason: string): LinkedWorktreeResult => ({ verdict: 'keep', reason });
  const { worktree, canonical } = request;
  if (!isLinkedTo(worktree, canonical)) return keep('not-linked-to-canonical');
  const canonicalGit = canonicalGitDir(canonical);
  if (
    canonicalGit === null ||
    commonDirOf(path.join(canonical, '.git'), path.join(canonical, '.git')) !== canonicalGit
  ) {
    return keep('canonical-common-dir-elsewhere');
  }
  const proof = provenDisposable(worktree, 'head', null, true, WORKER_BUDGET);
  if (!proof.ok) return keep(proof.reason);
  const filters = repositoryFilterNames(worktree, checkoutGitEnv(worktree));
  if (filters === null) return keep('config-unreadable');
  const policy = branchPolicy(worktree, filters, request.idleDays, request.minimumIdleDays, request.staleDays);
  if (!policy.eligible) return keep(policy.reason);
  if (request.decideOnly) return { verdict: 'remove', reason: policy.reason };

  let head: string | null = null;
  if (policy.branch) {
    const verified = run(worktree, ['rev-parse', '--verify', 'HEAD^{commit}']);
    if (verified.status !== 0 || !/^[0-9a-f]{40,64}$/.test(verified.stdout)) return keep('head-unverifiable');
    head = verified.stdout;
  }
  // No --force: Git itself refuses a worktree that gained an edit or an untracked file since the checks above.
  // Its own status check runs in the worktree, so the worktree's filters stay neutralised there too.
  if (runInCanonical(canonical, ['worktree', 'remove', worktree], filters).status !== 0) {
    return keep('worktree-remove-refused');
  }
  if (policy.branch && policy.branch === request.generatedBranch && head) {
    // Expected-old-value: the deletion fails closed if the branch moved since the proof.
    if (runInCanonical(canonical, ['update-ref', '-d', `refs/heads/${policy.branch}`, head]).status !== 0) {
      return { verdict: 'removed', reason: `${policy.reason}; branch-kept` };
    }
  }
  return { verdict: 'removed', reason: policy.reason };
}

function deregisterMissingWorktree(request: DeregistrationRequest): LinkedWorktreeResult {
  const keep = (reason: string): LinkedWorktreeResult => ({ verdict: 'keep', reason });
  const { canonical, adminDir, owner } = request;
  try {
    fs.lstatSync(owner);
    return keep('owner-present');
    // eslint-disable-next-line no-catch-all/no-catch-all -- deny: only ENOENT proves the owner missing; anything else keeps the registration
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return keep('owner-unreadable');
  }
  if (fs.lstatSync(path.join(adminDir, 'locked'), { throwIfNoEntry: false })) return keep('locked');
  let gitdir: string;
  try {
    gitdir = fs.readFileSync(path.join(adminDir, 'gitdir'), 'utf8').trim();
    // eslint-disable-next-line no-catch-all/no-catch-all -- deny: an unreadable gitdir pointer keeps the registration
  } catch {
    return keep('gitdir-unreadable');
  }
  if (gitdir !== request.expectedGitdir) return keep('gitdir-changed');
  const canonicalGit = canonicalGitDir(canonical);
  if (
    canonicalGit === null ||
    commonDirOf(path.join(canonical, '.git'), path.join(canonical, '.git')) !== canonicalGit ||
    commonDirOf(path.join(canonical, '.git'), adminDir) !== canonicalGit
  ) {
    return keep('common-dir-elsewhere');
  }
  const staged = run(path.join(canonical, '.git'), [
    `--git-dir=${adminDir}`,
    'diff-index',
    '--cached',
    '--quiet',
    'HEAD',
    '--',
  ]);
  if (staged.status === 1) return keep('staged-changes');
  if (staged.status !== 0) return keep('diff-index-failed');
  if (request.requireIntegrationAncestor) {
    const integration = runInCanonical(canonical, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
    if (integration.status !== 0 || integration.stdout === '') return keep('origin-head-unreadable');
    const contained = runInCanonical(canonical, [
      `--git-dir=${adminDir}`,
      'merge-base',
      '--is-ancestor',
      'HEAD',
      integration.stdout,
    ]);
    if (contained.status === 1) return keep('not-integrated');
    if (contained.status !== 0) return keep('merge-base-failed');
  }
  if (runInCanonical(canonical, ['worktree', 'remove', '--force', owner]).status !== 0)
    return keep('worktree-remove-refused');
  return { verdict: 'deregistered', reason: 'owner-missing' };
}

/**
 * The removed host policy, verbatim in behaviour: any Git failure reads as null, as it did there (so a failed
 * show-ref reads as a gone remote branch). Used only as a reference for the decide-only differential.
 */
function legacyBranchMayBeRemoved(
  worktree: string,
  idleDays: number,
  minimumIdleDays: number,
  staleDays: number,
): { eligible: boolean; reason: string } {
  const git = (args: string[]): string | null => {
    const result = run(worktree, args);
    return result.status === 0 ? result.stdout : null;
  };
  const status = git(['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (status === null || status !== '') return { eligible: false, reason: status === null ? 'status-failed' : 'dirty' };
  const unpushed = git(['log', 'HEAD', '--not', '--remotes', '--oneline']);
  if (unpushed === null || unpushed !== '') {
    return { eligible: false, reason: unpushed === null ? 'log-failed' : 'unpushed' };
  }
  if (idleDays < minimumIdleDays) return { eligible: false, reason: 'recent' };
  const branch = git(['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (!branch) return { eligible: idleDays >= staleDays, reason: 'detached-remote-contained' };
  const remoteHead = git(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
  const merged = Boolean(remoteHead) && git(['merge-base', '--is-ancestor', 'HEAD', remoteHead!]) === '';
  const gone = git(['show-ref', '--verify', '--quiet', `refs/remotes/origin/${branch}`]) === null;
  return { eligible: merged || gone, reason: merged ? 'merged' : gone ? 'remote-branch-gone' : 'unmerged' };
}

/** The two references a decide-only differential compares against, each computed on its own. */
function linkedReferences(request: LinkedReferencesRequest): LinkedWorktreeResult {
  const proof = provenDisposable(request.worktree, 'head', null, true, WORKER_BUDGET);
  const policy = legacyBranchMayBeRemoved(
    request.worktree,
    request.idleDays,
    request.minimumIdleDays,
    request.staleDays,
  );
  return {
    verdict: 'keep',
    reason: 'references',
    policy: { eligible: policy.eligible, reason: policy.reason },
    proof: { ok: proof.ok, reason: proof.reason },
  };
}

export function runLinkedWorktreeOp(request: LinkedWorktreeRequest): LinkedWorktreeResult {
  if (request.op === 'remove') return removeLinkedWorktree(request);
  if (request.op === 'deregister') return deregisterMissingWorktree(request);
  return linkedReferences(request);
}
