/**
 * The Git half of adopting a legacy workgroup checkout, run only inside the git sandbox
 * (src/repository-activation-sandbox-entry.ts): a legacy checkout is agent-writable, so its Git never runs on the
 * host. The host keeps the decisions and the file moves (src/repository-activation.ts).
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

import { repositoryFilterNames } from './checkout-proof.js';
import { safeGitArgs, safeGitEnv } from './safe-git.js';

export interface LegacyCheckout {
  repo: string;
  path: string;
  linked: boolean;
  origin: string | null;
  head: string;
  detached: boolean;
  localOnlyCommits: number;
  unpushedBranches: number;
  /** Each uncommitted path rendered as UTF-8, for display only: an invalid byte reads as U+FFFD. */
  dirtyPaths: string[];
  /** The same paths, as base64 of Git's raw bytes: what preservation copies and what prepare checks against. */
  dirtyPathBytes: string[];
  reusable: boolean;
  reason?: string;
}

export type ActivationRequest =
  | { op: 'classify'; repo: string; path: string }
  | { op: 'prepare'; path: string; preserved: string[]; deleted: string[]; liveWorktrees: string[] }
  | { op: 'inspect-canonical'; path: string };

interface PreparedCheckout {
  worktreesBefore: number;
  worktreesAfter: number;
  remoteHead: string | null;
  detachedAt: string;
  residue: string[];
}

export type ActivationResult =
  | { op: 'classify'; checkout: LegacyCheckout }
  | { op: 'prepare'; refused: string | null; prepared: PreparedCheckout | null }
  | { op: 'inspect-canonical'; origin: string | null; head: string; residue: string[] };

const MAX_GIT_OUTPUT = 256 * 1024 * 1024;
const filterNames = new Map<string, string[]>();

/** The checkout's own filter drivers, neutralised on every call: they are programs the checkout's writers chose. */
function filtersOf(cwd: string): string[] {
  let names = filterNames.get(cwd);
  if (!names) {
    const read = repositoryFilterNames(cwd, safeGitEnv());
    if (read === null) throw new Error(`cannot read the filter drivers configured in ${cwd}`);
    names = read;
    filterNames.set(cwd, names);
  }
  return names;
}

function gitBytes(cwd: string, args: string[], timeout: number): Buffer {
  return execFileSync('git', safeGitArgs(['-C', cwd, ...args], undefined, filtersOf(cwd)), {
    encoding: 'buffer',
    env: safeGitEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout,
    maxBuffer: MAX_GIT_OUTPUT,
  });
}

function gitRaw(cwd: string, args: string[], timeout: number): string {
  return gitBytes(cwd, args, timeout).toString('utf8');
}

function git(cwd: string, args: string[], timeout = 120_000): string {
  return gitRaw(cwd, args, timeout).trim();
}

function tryGit(cwd: string, args: string[], timeout = 120_000): string | null {
  try {
    return git(cwd, args, timeout);
    // eslint-disable-next-line no-catch-all/no-catch-all -- deny: a Git that fails reads as unknown (null), which every caller treats as not adoptable or absent
  } catch {
    return null;
  }
}

/**
 * `-z` plumbing, not porcelain: porcelain quotes odd names and trimming corrupts its first path. Names stay raw
 * bytes: a name that is not valid UTF-8 would otherwise decode to one that names nothing on disk. A listing that
 * fails throws: read as empty, it would let `reset --hard` and `clean` take what preservation never saw.
 */
function gitPaths(cwd: string, args: string[], timeout = 300_000): Buffer[] {
  const raw = gitBytes(cwd, args, timeout);
  const names: Buffer[] = [];
  let start = 0;
  for (let end = raw.indexOf(0); end !== -1; start = end + 1, end = raw.indexOf(0, start)) {
    if (end > start) names.push(raw.subarray(start, end));
  }
  if (start < raw.length) names.push(raw.subarray(start));
  return names;
}

const SLASH = 0x2f;
/** A listed name's identity for comparison: its bytes, without the trailing slash Git gives a nested repository. */
const nameKey = (name: Buffer): string =>
  (name.length > 1 && name[name.length - 1] === SLASH ? name.subarray(0, -1) : name).toString('base64');

/** State in `.git` that `reset --hard` would silently discard and preservation doesn't cover; adoption refuses. */
function inProgressOperation(cwd: string): string | null {
  const gitDir = tryGit(cwd, ['rev-parse', '--absolute-git-dir'], 30_000);
  if (!gitDir) return null;
  const markers: Array<[string, string]> = [
    ['MERGE_HEAD', 'a merge'],
    ['rebase-merge', 'a rebase'],
    ['rebase-apply', 'a rebase or am'],
    ['CHERRY_PICK_HEAD', 'a cherry-pick'],
    ['REVERT_HEAD', 'a revert'],
    ['BISECT_LOG', 'a bisect'],
  ];
  for (const [marker, label] of markers) {
    if (fs.existsSync(path.join(gitDir, marker))) return label;
  }
  // An unmerged index can outlive the marker files after a partial cleanup.
  if (gitPaths(cwd, ['ls-files', '--unmerged', '-z'], 120_000).length > 0) return 'an unresolved merge conflict';
  return null;
}

/**
 * Resolve `origin/HEAD` locally, never assuming `main`; topic worktrees and freshness require it. Only unambiguous
 * evidence is used (the branch's upstream, or a sole remote-tracking branch); anything else is left unset.
 */
function resolveOriginHead(cwd: string): string | null {
  const resolves = (ref: string): boolean =>
    tryGit(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], 30_000) !== null;

  // An existing origin/HEAD can dangle, so verify before trusting it.
  const existing = tryGit(cwd, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], 30_000);
  if (existing?.startsWith('refs/remotes/origin/') && resolves(existing)) return existing;

  const upstream = tryGit(cwd, ['rev-parse', '--symbolic-full-name', '@{upstream}'], 30_000);
  let candidate = upstream?.startsWith('refs/remotes/origin/') && resolves(upstream) ? upstream : null;
  if (!candidate) {
    const remotes = (tryGit(cwd, ['for-each-ref', '--format=%(refname)', 'refs/remotes/origin'], 60_000) ?? '')
      .split('\n')
      .filter((ref) => ref && ref !== 'refs/remotes/origin/HEAD' && resolves(ref));
    if (remotes.length === 1) candidate = remotes[0]!;
  }
  if (!candidate) return null;
  if (tryGit(cwd, ['symbolic-ref', 'refs/remotes/origin/HEAD', candidate], 30_000) === null) return null;
  return candidate;
}

/**
 * `--assume-unchanged` paths (a lowercase tag in `ls-files -v`): `git diff` hides their edits but `reset --hard`
 * overwrites them, so they are always preserved.
 */
function untrackedByStatPaths(cwd: string): Buffer[] {
  return gitPaths(cwd, ['ls-files', '-v', '-z'], 300_000)
    .filter((entry) => entry.length > 2 && entry[0]! >= 0x61 && entry[0]! <= 0x7a)
    .map((entry) => entry.subarray(2));
}

function dirtyPathBytes(cwd: string): Buffer[] {
  const unique = new Map<string, Buffer>();
  for (const name of [
    ...gitPaths(cwd, ['ls-files', '--others', '--exclude-standard', '-z']),
    ...gitPaths(cwd, ['diff', '--name-only', '--no-renames', '-z']),
    ...gitPaths(cwd, ['diff', '--cached', '--name-only', '--no-renames', '-z']),
    ...untrackedByStatPaths(cwd),
  ]) {
    unique.set(name.toString('base64'), name);
  }
  return [...unique.values()].sort(Buffer.compare);
}

function dirtyWorktreePaths(cwd: string): string[] {
  return dirtyPathBytes(cwd).map((name) => name.toString('utf8'));
}

/** The exact shape `writeOriginPin` accepts: HTTPS github.com, no credentials, no `.git`, no trailing slash. */
export function normalizeGitHubOrigin(origin: string): string | null {
  let candidate = origin.trim();
  if (!candidate) return null;
  const scp = /^git@github\.com:(.+)$/.exec(candidate);
  if (scp) candidate = `https://github.com/${scp[1]}`;
  if (candidate.startsWith('ssh://git@github.com/')) {
    candidate = `https://github.com/${candidate.slice('ssh://git@github.com/'.length)}`;
  }
  if (!URL.canParse(candidate)) return null;
  const parsed = new URL(candidate);
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'github.com') return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  parsed.pathname = parsed.pathname.replace(/\.git\/?$/i, '');
  return parsed.toString().replace(/\/+$/, '');
}

/** Git reads a dangling or unreadable shallow entry as not shallow, so any entry counts, as does Git's own verdict. */
function isShallowRepository(repoPath: string): boolean {
  if (fs.lstatSync(path.join(repoPath, '.git', 'shallow'), { throwIfNoEntry: false })) return true;
  return tryGit(repoPath, ['rev-parse', '--is-shallow-repository'], 30_000) !== 'false';
}

/** A symlinked root or `.git`, or a commondir, can point elsewhere, and a relative one resolves differently once moved. */
export function notSelfContained(repoPath: string): boolean {
  const root = fs.lstatSync(repoPath, { throwIfNoEntry: false });
  if (!root || root.isSymbolicLink() || !root.isDirectory()) return true;
  const gitDir = fs.lstatSync(path.join(repoPath, '.git'), { throwIfNoEntry: false });
  if (!gitDir || gitDir.isSymbolicLink() || !gitDir.isDirectory()) return true;
  return fs.lstatSync(path.join(repoPath, '.git', 'commondir'), { throwIfNoEntry: false }) !== undefined;
}

function classify(repo: string, checkoutPath: string): LegacyCheckout {
  const linked = fs.lstatSync(path.join(checkoutPath, '.git')).isFile();
  const base: LegacyCheckout = {
    repo,
    path: checkoutPath,
    linked,
    origin: null,
    head: '',
    detached: false,
    localOnlyCommits: 0,
    unpushedBranches: 0,
    dirtyPaths: [],
    dirtyPathBytes: [],
    reusable: false,
  };

  if (linked) return { ...base, reason: 'linked worktree of another checkout; recreated per topic on demand' };
  if (tryGit(checkoutPath, ['rev-parse', '--git-dir'], 30_000) === null) {
    return { ...base, reason: 'not readable as a git repository from the host' };
  }

  const rawOrigin = tryGit(checkoutPath, ['config', '--get', 'remote.origin.url'], 30_000);
  const origin = rawOrigin ? normalizeGitHubOrigin(rawOrigin) : null;
  const branch = tryGit(checkoutPath, ['symbolic-ref', '--quiet', '--short', 'HEAD'], 30_000);
  const detached = branch === null;
  const head = branch ?? tryGit(checkoutPath, ['rev-parse', 'HEAD'], 30_000) ?? '';
  const localOnlyCommits = Number(
    tryGit(checkoutPath, ['rev-list', '--count', '--all', '--not', '--remotes'], 300_000) ?? '0',
  );

  let unpushedBranches = 0;
  for (const tip of (tryGit(checkoutPath, ['for-each-ref', '--format=%(objectname)', 'refs/heads'], 60_000) ?? '')
    .split('\n')
    .filter(Boolean)) {
    if (!tryGit(checkoutPath, ['branch', '-r', '--contains', tip], 60_000)) unpushedBranches += 1;
  }

  const dirty = dirtyPathBytes(checkoutPath);
  const dirtyPaths = dirty.map((name) => name.toString('utf8'));
  const dirtyBytes = dirty.map((name) => name.toString('base64'));

  const detail = {
    ...base,
    origin,
    head,
    detached,
    localOnlyCommits,
    unpushedBranches,
    dirtyPaths,
    dirtyPathBytes: dirtyBytes,
  };
  if (!rawOrigin) return { ...detail, reason: 'no origin remote; publish it deliberately before adopting' };
  if (!origin) return { ...detail, reason: `origin is not an HTTPS github.com URL: ${rawOrigin}` };
  const inProgress = inProgressOperation(checkoutPath);
  if (inProgress) {
    return { ...detail, reason: `${inProgress} is in progress; finish or abort it before adopting this checkout` };
  }
  if (notSelfContained(checkoutPath)) {
    return {
      ...detail,
      reason: 'its .git is a symlink or names a commondir; a workgroup canonical must be a self-contained clone',
    };
  }
  if (isShallowRepository(checkoutPath)) {
    return { ...detail, reason: 'shallow history; a workgroup canonical must hold full history' };
  }
  const missed = unpreservable(checkoutPath, dirtyBytes);
  if (missed.length > 0) {
    return { ...detail, reason: `${missed.length} uncommitted path(s) that preservation would not copy aside` };
  }
  return { ...detail, reusable: true };
}

/**
 * What `reset --hard` and `clean -fd` would touch that `preserved` does not hold, found by a different route than
 * `dirtyWorktreePaths`: porcelain status with every untracked file, plus the index-flagged entries status hides.
 */
function unpreservable(cwd: string, preservedBytes: readonly string[]): string[] {
  const held = new Set(preservedBytes.map((entry) => nameKey(Buffer.from(entry, 'base64'))));
  const entries = gitPaths(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']);
  const missed = new Set<string>();
  for (const name of [...entries.map((entry) => entry.subarray(3)), ...untrackedByStatPaths(cwd)]) {
    if (!held.has(nameKey(name))) missed.add(name.toString('utf8'));
  }
  return [...missed].sort();
}

/** The adoption's Git steps, in order; refused (nothing changed) when the checkout is not self-contained or shallow. */
function prepare(
  checkoutPath: string,
  preserved: readonly string[],
  deleted: readonly string[],
): { refused: string | null; prepared: PreparedCheckout | null } {
  if (notSelfContained(checkoutPath)) return { refused: 'not self-contained', prepared: null };
  if (isShallowRepository(checkoutPath)) return { refused: 'shallow history', prepared: null };
  // The plan's listing is what the host copied aside; anything written since would be reset or cleaned unseen.
  const missed = unpreservable(checkoutPath, preserved);
  if (missed.length > 0) {
    return {
      refused: `${missed.length} uncommitted path(s) changed since the plan and were not preserved`,
      prepared: null,
    };
  }
  // The host recorded these as deleted and copied nothing for them; one that exists now would be lost.
  for (const name of deleted) {
    const target = Buffer.concat([Buffer.from(`${checkoutPath}${path.sep}`), Buffer.from(name, 'base64')]);
    try {
      fs.lstatSync(target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
    return { refused: 'a path the host recorded as deleted exists, and was not preserved', prepared: null };
  }
  // Container-absolute worktree records would keep branches reserved against the new topic worktrees.
  const count = () =>
    (tryGit(checkoutPath, ['worktree', 'list', '--porcelain'], 60_000) ?? '')
      .split('\n')
      .filter((line) => line.startsWith('worktree ')).length;
  const worktreesBefore = count();
  tryGit(checkoutPath, ['worktree', 'prune', '--expire', 'now'], 120_000);
  const worktreesAfter = count();
  const remoteHead = resolveOriginHead(checkoutPath);
  // Detach onto an object id: a full ref path is ambiguous with a pathspec.
  const target = git(checkoutPath, ['rev-parse', '--verify', `${remoteHead ?? 'HEAD'}^{commit}`], 30_000);
  if (preserved.length > 0) {
    // No `-x`: an ignored `.env` exists nowhere else and isn't preserved. Single `-f` spares nested repos.
    git(checkoutPath, ['reset', '--hard', '--quiet'], 300_000);
    git(checkoutPath, ['clean', '-qfd'], 300_000);
  }
  git(checkoutPath, ['checkout', '-q', '--detach', target], 300_000);
  const detachedAt = git(checkoutPath, ['rev-parse', 'HEAD'], 30_000);
  const residue = dirtyWorktreePaths(checkoutPath);
  // Automatic GC must never run while linked worktrees hold refs.
  git(checkoutPath, ['config', 'gc.auto', '0'], 30_000);
  git(checkoutPath, ['config', 'gc.worktreePruneExpire', 'never'], 30_000);
  return { refused: null, prepared: { worktreesBefore, worktreesAfter, remoteHead, detachedAt, residue } };
}

export function runActivationOp(request: ActivationRequest): ActivationResult {
  if (request.op === 'classify') return { op: 'classify', checkout: classify(request.repo, request.path) };
  if (request.op === 'prepare') {
    return { op: 'prepare', ...prepare(request.path, request.preserved, request.deleted) };
  }
  if (request.op === 'inspect-canonical') {
    return {
      op: 'inspect-canonical',
      origin: normalizeGitHubOrigin(tryGit(request.path, ['config', '--get', 'remote.origin.url'], 30_000) ?? ''),
      head: git(request.path, ['rev-parse', 'HEAD'], 30_000),
      residue: dirtyWorktreePaths(request.path),
    };
  }
  throw new Error('unknown activation operation');
}
