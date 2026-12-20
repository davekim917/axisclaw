/**
 * The Git half of publishing a staged canonical, of transferring a topic worktree and of serving a checkout, run only inside the git sandbox
 * (src/repository-action-sandbox-entry.ts): the staging clone, the canonical and every topic worktree are
 * agent-writable, so their Git never runs on the host. The host keeps the decisions, the config template, the file
 * moves and the tombstones (src/modules/repository-workspaces/index.ts).
 */
import fs from 'fs';
import path from 'path';

import { GITFILE_MAX_BYTES } from './checkout-proof.js';
import { gitBytes, gitRanToExit } from './sandbox-git.js';

/** Why a check refused, as a code the host maps to its own message. */
export type ActionRefusal =
  | 'commondir-elsewhere'
  | 'not-normal-clone'
  | 'identity-ambiguous'
  | 'submodule-gitlink'
  | 'worktree-gitlink'
  | 'dirty'
  | 'not-linked-worktree'
  | 'other-canonical'
  | 'locked'
  | 'registration-mismatch';

export type RepositoryActionRequest =
  | { op: 'inspect-clone'; path: string; clean: boolean }
  | { op: 'detach'; path: string }
  | { op: 'transfer-check'; canonical: string; source: string }
  | { op: 'relink'; canonical: string; worktree: string; previous: string }
  | {
      op: 'checkout-inspect';
      /** Makes each request's sandbox its own: two threads' first checkouts of a repository read the same paths. */
      requestId: string;
      canonical: string;
      branch: string | null;
      checkouts: CheckoutToRead[];
    };

interface CheckoutToRead {
  path: string;
  linked: boolean;
}

/** What Git says about one existing topic checkout. */
export interface CheckoutRead {
  path: string;
  /** HEAD's branch, or null for a detached HEAD; absent when Git could not read HEAD, with the reason in `unreadable`. */
  branch?: string | null;
  unreadable?: string;
  /** A linked worktree only: whether Git resolves its common dir to the canonical's .git. */
  commonDirIsCanonical?: boolean;
}

export type RepositoryActionResult =
  | { op: 'inspect-clone'; refused: ActionRefusal | null }
  | { op: 'detach'; refused: ActionRefusal | null; head: string | null }
  | { op: 'transfer-check'; refused: ActionRefusal | null }
  | { op: 'relink'; refused: ActionRefusal | null }
  | {
      op: 'checkout-inspect';
      refused: ActionRefusal | null;
      /** Null when no branch was asked for, or when the canonical was refused. */
      branchValid: boolean | null;
      /** The canonical's symbolic origin/HEAD target, or null when it has none. */
      originHead: string | null;
      checkouts: CheckoutRead[];
    };

function git(cwd: string, args: string[], timeout = 30_000): string {
  return gitBytes(cwd, args, timeout).toString('utf8').trim();
}

/** The exit status of a failed git, or null when it did not exit (a timeout, a spawn failure). */
function exitStatus(err: unknown): number | null {
  const status = (err as { status?: unknown }).status;
  return typeof status === 'number' ? status : null;
}

function describe(err: unknown): string {
  const stderr = (err as { stderr?: Buffer | string }).stderr;
  const detail = stderr ? stderr.toString().trim().split('\n').at(-1) : '';
  return detail || (err instanceof Error ? err.message : String(err));
}

function sameDir(a: string, b: string): boolean {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch (err) {
    if (['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')) return false;
    throw err;
  }
}

/** Git's own answer that `repoPath` is a normal, self-rooted clone whose common dir is its own .git. */
function normalClone(repoPath: string): ActionRefusal | null {
  const gitDir = path.join(repoPath, '.git');
  if (
    !sameDir(git(gitDir, [`--git-dir=${gitDir}`, 'rev-parse', '--path-format=absolute', '--git-common-dir']), gitDir)
  ) {
    return 'commondir-elsewhere';
  }
  if (git(repoPath, ['rev-parse', '--is-bare-repository']) !== 'false') return 'not-normal-clone';
  if (!sameDir(git(repoPath, ['rev-parse', '--show-toplevel']), repoPath)) return 'identity-ambiguous';
  return null;
}

function hasGitlink(repoPath: string): boolean {
  return gitBytes(repoPath, ['ls-files', '--stage', '-z'], 60_000)
    .toString('latin1')
    .split('\0')
    .some((entry) => entry.startsWith('160000 '));
}

function cleanClone(repoPath: string): ActionRefusal | null {
  const refused = normalClone(repoPath);
  if (refused) return refused;
  if (hasGitlink(repoPath)) return 'submodule-gitlink';
  if (gitBytes(repoPath, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], 60_000).length > 0)
    return 'dirty';
  return null;
}

function readSmall(file: string): string | null {
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (err) {
    if (['ENOENT', 'ELOOP', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')) return null;
    throw err;
  }
  try {
    if (!fs.fstatSync(fd).isFile()) return null;
    const buffer = Buffer.alloc(GITFILE_MAX_BYTES + 1);
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
    return read > GITFILE_MAX_BYTES ? null : buffer.subarray(0, read).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The one registration `worktree` belongs to: its gitfile names an absolute admin dir that is a direct, real child of
 * the canonical's `.git/worktrees`, whose `gitdir` names `worktree` (or `also`), and which is not locked.
 */
function registration(canonical: string, worktree: string, also: string | null): { admin: string } | ActionRefusal {
  const pointer = readSmall(path.join(worktree, '.git'))?.match(/^gitdir: (.+)\n?$/)?.[1];
  if (!pointer || !path.isAbsolute(pointer)) return 'not-linked-worktree';
  const records = path.join(canonical, '.git', 'worktrees');
  const admin = path.normalize(pointer);
  if (path.dirname(admin) !== records) return 'other-canonical';
  const stat = fs.lstatSync(admin, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return 'other-canonical';
  if (fs.lstatSync(path.join(admin, 'locked'), { throwIfNoEntry: false })) return 'locked';
  const recorded = readSmall(path.join(admin, 'gitdir'))?.trim();
  const accepted = [path.join(worktree, '.git'), ...(also ? [path.join(also, '.git')] : [])];
  if (!recorded || !accepted.includes(recorded)) return 'registration-mismatch';
  return { admin };
}

function commonDirIsCanonical(worktree: string, canonical: string): boolean {
  return sameDir(
    git(worktree, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
    path.join(canonical, '.git'),
  );
}

function transferCheck(canonical: string, source: string): ActionRefusal | null {
  const refused = normalClone(canonical);
  if (refused) return refused;
  const record = registration(canonical, source, null);
  if (typeof record === 'string') return record;
  if (!commonDirIsCanonical(source, canonical)) return 'other-canonical';
  // `git worktree move` refuses these too: a gitlink's repository lives inside the worktree's admin dir.
  if (hasGitlink(source)) return 'worktree-gitlink';
  return null;
}

/**
 * Points the registration at the worktree's current path after the host renamed it, as `git worktree move` does,
 * touching only that one `gitdir` file; then asks Git to confirm both directions.
 */
function relink(canonical: string, worktree: string, previous: string): ActionRefusal | null {
  const record = registration(canonical, worktree, previous);
  if (typeof record === 'string') return record;
  const gitdirFile = path.join(record.admin, 'gitdir');
  const fd = fs.openSync(gitdirFile, fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (!fs.fstatSync(fd).isFile()) return 'registration-mismatch';
    fs.ftruncateSync(fd, 0);
    fs.writeSync(fd, `${path.join(worktree, '.git')}\n`, 0);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (!commonDirIsCanonical(worktree, canonical)) return 'other-canonical';
  const gitDir = path.join(canonical, '.git');
  const listed = gitBytes(gitDir, [`--git-dir=${gitDir}`, 'worktree', 'list', '--porcelain', '-z'], 30_000)
    .toString('utf8')
    .split('\0');
  return listed.includes(`worktree ${worktree}`) ? null : 'registration-mismatch';
}

/** `--quiet` makes a detached HEAD exit 1; any other failure is Git unable to read HEAD at all. */
function headBranch(checkout: string): Pick<CheckoutRead, 'branch' | 'unreadable'> {
  try {
    return { branch: git(checkout, ['symbolic-ref', '--quiet', '--short', 'HEAD']) };
    // eslint-disable-next-line no-catch-all/no-catch-all -- deny: every failure is answered, as unreadable with Git's reason, and the host refuses that checkout rather than guessing its branch
  } catch (err) {
    return exitStatus(err) === 1 ? { branch: null } : { unreadable: describe(err) };
  }
}

function readCheckout(canonical: string, checkout: CheckoutToRead): CheckoutRead {
  const read: CheckoutRead = { path: checkout.path, ...headBranch(checkout.path) };
  if (checkout.linked) {
    try {
      read.commonDirIsCanonical = commonDirIsCanonical(checkout.path, canonical);
      // eslint-disable-next-line no-catch-all/no-catch-all -- deny: a worktree Git cannot open is not served from this canonical; the host refuses it and leaves it as it is
    } catch {
      read.commonDirIsCanonical = false;
    }
  }
  return read;
}

/** Exit 1 is "not a valid name"; anything else is a failure, thrown. */
function branchNameValid(canonical: string, branch: string): boolean {
  try {
    git(canonical, ['check-ref-format', `refs/heads/${branch}`]);
    return true;
  } catch (err) {
    if (exitStatus(err) === 1) return false;
    throw err;
  }
}

/** Null when it is not a symbolic ref into origin's own refs, however Git fails to read it: the clone then has none. */
function originHeadOf(canonical: string): string | null {
  let target: string;
  try {
    target = git(canonical, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
    // eslint-disable-next-line no-catch-all/no-catch-all -- deny: an unreadable origin/HEAD is answered as none, and the new clone is made without one
  } catch {
    return null;
  }
  return /^refs\/remotes\/origin\/[^\s]+$/.test(target) ? target : null;
}

/** Every Git read serving a checkout request needs: the canonical first, then each existing checkout it may serve. */
function checkoutInspect(
  canonical: string,
  branch: string | null,
  checkouts: CheckoutToRead[],
): Extract<RepositoryActionResult, { op: 'checkout-inspect' }> {
  let refused: ActionRefusal | null;
  try {
    refused = normalClone(canonical);
  } catch (err) {
    // A git that never finished, here or in the filter-driver read before it, is a failed run, thrown to be retried;
    // one that ran and could not open the canonical is an answer about it.
    if (!gitRanToExit(err)) throw err;
    refused = 'not-normal-clone';
  }
  if (refused) return { op: 'checkout-inspect', refused, branchValid: null, originHead: null, checkouts: [] };
  return {
    op: 'checkout-inspect',
    refused: null,
    branchValid: branch === null ? null : branchNameValid(canonical, branch),
    originHead: originHeadOf(canonical),
    checkouts: checkouts.map((checkout) => readCheckout(canonical, checkout)),
  };
}

export function runRepositoryActionOp(request: RepositoryActionRequest): RepositoryActionResult {
  switch (request.op) {
    case 'inspect-clone':
      return { op: 'inspect-clone', refused: request.clean ? cleanClone(request.path) : normalClone(request.path) };
    case 'detach': {
      const refused = cleanClone(request.path);
      if (refused) return { op: 'detach', refused, head: null };
      const head = git(request.path, ['rev-parse', '--verify', 'HEAD^{commit}']);
      // The host canonical must not own a user branch.
      git(request.path, ['checkout', '-q', '--no-recurse-submodules', '--detach', head]);
      return { op: 'detach', refused: null, head };
    }
    case 'transfer-check':
      return { op: 'transfer-check', refused: transferCheck(request.canonical, request.source) };
    case 'relink':
      return { op: 'relink', refused: relink(request.canonical, request.worktree, request.previous) };
    case 'checkout-inspect':
      return checkoutInspect(request.canonical, request.branch, request.checkouts);
  }
}
