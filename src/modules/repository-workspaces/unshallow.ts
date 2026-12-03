import { execFileSync, spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { readCanonicalCommondir } from '../../canonical-git-commondir.js';
import { DATA_DIR, GROUPS_DIR } from '../../config.js';
import { mountRelation, runningContainerMounts } from '../../container-mounts.js';
import { ensureLockFile } from '../../file-lock.js';
import { validateMount } from '../mount-security/index.js';
import {
  atomicJson,
  readOriginPin,
  repositoriesRoot,
  repositoryCoordinationDir,
  repositoryLockPath,
} from '../../repository-workspaces.js';
import { safeGitArgs, safeGitEnv } from '../../safe-git.js';
import { assertNoObjectAlternates } from './index.js';

const DEFAULT_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const STOP_GRACE_MS = 10_000;
const MIN_PHASE_MS = 2_000;
const DRY_RUN_PREFLIGHT_MS = 60_000;
const PENDING_FILENAME = 'unshallow-pending.json';
const BACKSTOP_GRACE_SEC = 15;
const STAGING_PROBE_ALIAS = 'unshallow-staging-probe';
const CONFIG_SECTIONS = new Set([
  'core',
  'remote',
  'branch',
  'gc',
  'maintenance',
  'extensions',
  'user',
  'init',
  'pull',
  'push',
]);
const DENIED_CONFIG_KEYS = new Set([
  'core.sshcommand',
  'core.gitproxy',
  'core.askpass',
  'core.alternaterefscommand',
  'core.createobject',
  'core.sharedrepository',
  'extensions.partialclone',
  'extensions.worktreeconfig',
]);
const REMOTE_CONFIG_NAMES = new Set(['url', 'fetch', 'pushurl', 'push', 'tagopt', 'prune', 'prunetags', 'mirror']);
const CREDENTIAL_ENV = ['GH_TOKEN', 'GITHUB_TOKEN', 'HTTPS_PROXY', 'https_proxy'];
const PASSED_THROUGH_ENV = [
  'HOME',
  'XDG_CONFIG_HOME',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  'GH_CONFIG_DIR',
  'NO_PROXY',
  'no_proxy',
  ...CREDENTIAL_ENV,
];

export type UnshallowMode = 'dry-run' | 'apply';

export interface UnshallowResult {
  workgroupId: string;
  repo: string;
  outcome: 'would-unshallow' | 'unshallowed' | 'skipped' | 'failed';
  reason?: string;
  origin?: string;
  boundaryCommits: number;
  packBytesBefore: number;
  packBytesAdded: number;
  packsAdded: number;
  seconds?: number;
}

interface PackFile {
  name: string;
  id: string;
  size: number;
}

interface GroupRun {
  code: number | null;
  signal: NodeJS.Signals | null;
  output: string;
  timedOut: boolean;
}

interface OwnedGroup {
  child: ChildProcess;
  drained: boolean;
  timers: Set<NodeJS.Timeout>;
}

interface Supervisor {
  live: Set<OwnedGroup>;
  stopped: boolean;
}

const SPENT: GroupRun = { code: null, signal: null, output: '', timedOut: true };

function lstatOrNull(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function listDirectories(dir: string): string[] {
  if (lstatOrNull(dir) === null) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
    .map((entry) => entry.name)
    .sort();
}

function within(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function packFiles(canonical: string): Map<string, PackFile> {
  const packDir = path.join(canonical, '.git', 'objects', 'pack');
  const files = new Map<string, PackFile>();
  for (const name of fs.readdirSync(packDir)) {
    if (!/^pack-[0-9a-f]+\.(pack|idx|rev)$/.test(name)) continue;
    const stat = fs.lstatSync(path.join(packDir, name), { bigint: true });
    files.set(name, { name, id: `${stat.dev}:${stat.ino}`, size: Number(stat.size) });
  }
  return files;
}

function packBytes(files: Map<string, PackFile>): number {
  return [...files.values()].reduce((sum, file) => sum + file.size, 0);
}

/** Git reads an empty shallow file as shallow. */
function boundaryCommits(canonical: string): number | null {
  const stat = lstatOrNull(path.join(canonical, '.git', 'shallow'));
  if (stat === null) return null;
  if (!stat.isFile()) return -1;
  return fs
    .readFileSync(path.join(canonical, '.git', 'shallow'), 'utf8')
    .split('\n')
    .filter(Boolean).length;
}

function budgetMs(deadline: number): number | null {
  const left = Math.floor(deadline - performance.now() - 1000);
  return left < MIN_PHASE_MS ? null : Math.min(10_000, left);
}

function isSymbolicRef(file: string): boolean {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const head = Buffer.alloc(4);
    return head.subarray(0, fs.readSync(fd, head, 0, 4, 0)).toString('utf8') === 'ref:';
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The canonical fetch reads the canonical's own config: `url.*.insteadOf` could point it at another repository the host
 * can read, `remote.*.uploadpack` would run a command, and `core.createObject` or `core.sharedRepository` change how
 * an existing pack can be replaced or re-permissioned. Only settings that do none of that are accepted.
 */
function configProblem(gitDir: string, timeoutMs: number): string | null {
  const listing = execFileSync(
    'git',
    ['config', '--file', path.join(gitDir, 'config'), '--no-includes', '--list', '-z'],
    {
      env: safeGitEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
    },
  ).toString('utf8');
  for (const entry of listing.split('\0').filter(Boolean)) {
    const key = entry.split('\n', 1)[0]!;
    const section = key.slice(0, key.indexOf('.')).toLowerCase();
    const name = key.slice(key.lastIndexOf('.') + 1).toLowerCase();
    const allowed =
      CONFIG_SECTIONS.has(section) &&
      !DENIED_CONFIG_KEYS.has(`${section}.${name}`) &&
      (section !== 'remote' || REMOTE_CONFIG_NAMES.has(name));
    if (!allowed) {
      const shown = key.indexOf('.') === key.lastIndexOf('.') ? key : `${section}.<subsection>.${name}`;
      return `.git/config sets ${shown}, which the fetch would honour`;
    }
  }
  return null;
}

/**
 * A symlink anywhere under `.git` can point a write elsewhere. Git appends to an existing reflog in place even with
 * `core.logAllRefUpdates=false`, so a reflog hardlinked to another file would change that file. Symbolic refs are
 * refused so that nothing rests on how a Git version resolves one; `refs/remotes/origin/HEAD` is the one a canonical
 * needs, and refresh resolves it.
 */
function preflightProblem(canonical: string, deadline: number): string | null {
  const timeoutMs = budgetMs(deadline);
  if (timeoutMs === null) return 'the deadline passed before the pre-flight';
  const gitDir = path.join(canonical, '.git');
  if (!lstatOrNull(gitDir)?.isDirectory()) return '.git is not a real directory';
  if (readCanonicalCommondir(gitDir) === 'foreign') return '.git names another repository in commondir';
  for (const dir of ['objects', 'objects/pack']) {
    if (!lstatOrNull(path.join(gitDir, dir))?.isDirectory()) return `.git/${dir} is not a real directory`;
  }
  if (!lstatOrNull(path.join(gitDir, 'config'))?.isFile()) return '.git/config is not a regular file';
  if (lstatOrNull(path.join(gitDir, 'info', 'grafts')) !== null)
    return '.git/info/grafts exists, and it could hide a missing parent';
  try {
    assertNoObjectAlternates(canonical);
  } catch (error) {
    return (error as Error).message;
  }
  const config = configProblem(gitDir, timeoutMs);
  if (config) return config;
  const walk = (relative: string): string | null => {
    for (const entry of fs.readdirSync(path.join(gitDir, relative), { withFileTypes: true })) {
      if (performance.now() > deadline) return 'the deadline passed during the pre-flight';
      const child = path.posix.join(relative, entry.name);
      if (entry.isSymbolicLink()) return `.git/${child} is a symlink`;
      if (entry.isDirectory()) {
        const found = walk(child);
        if (found) return found;
      } else if (!entry.isFile()) {
        return `.git/${child} is not a regular file`;
      } else if (child.startsWith('logs/') && fs.lstatSync(path.join(gitDir, child)).nlink > 1) {
        return `.git/${child} has other hard links`;
      } else if (
        child.startsWith('refs/') &&
        child !== 'refs/remotes/origin/HEAD' &&
        isSymbolicRef(path.join(gitDir, child))
      ) {
        return `.git/${child} is a symbolic ref`;
      }
    }
    return null;
  };
  return walk('');
}

function signalGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

function stopGroup(group: OwnedGroup): void {
  if (group.drained) return;
  signalGroup(group.child.pid!, 'SIGTERM');
  const kill = setTimeout(() => {
    if (!group.drained) signalGroup(group.child.pid!, 'SIGKILL');
  }, STOP_GRACE_MS);
  group.timers.add(kill);
}

/** A helper can outlive the process that started it, and it holds any inherited lock descriptor until it exits. */
async function drainGroup(group: OwnedGroup): Promise<void> {
  const killFrom = performance.now() + STOP_GRACE_MS;
  for (;;) {
    try {
      process.kill(-group.child.pid!, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') break;
      throw error;
    }
    if (performance.now() > killFrom) signalGroup(group.child.pid!, 'SIGKILL');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  group.drained = true;
  group.timers.forEach(clearTimeout);
}

async function runGroup(
  supervisor: Supervisor,
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; deadline: number; lockFd?: number; input?: string },
): Promise<GroupRun> {
  const stdin = options.input === undefined ? 'ignore' : 'pipe';
  const child = spawn(command, args, {
    env: options.env,
    detached: true,
    stdio: options.lockFd === undefined ? [stdin, 'pipe', 'pipe'] : [stdin, 'pipe', 'pipe', options.lockFd],
  });
  const group: OwnedGroup = { child, drained: false, timers: new Set() };
  supervisor.live.add(group);
  if (options.input !== undefined) {
    child.stdin!.on('error', () => undefined);
    child.stdin!.end(options.input);
  }
  const output: Buffer[] = [];
  child.stdout!.on('data', (chunk: Buffer) => output.push(chunk));
  child.stderr!.on('data', (chunk: Buffer) => output.push(chunk));
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  let timedOut = false;
  group.timers.add(
    setTimeout(
      () => {
        timedOut = true;
        stopGroup(group);
      },
      Math.max(0, Math.floor(options.deadline - performance.now())),
    ),
  );
  try {
    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    await drainGroup(group);
    await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, STOP_GRACE_MS))]);
    child.stdout!.destroy();
    child.stderr!.destroy();
    return { ...exit, output: Buffer.concat(output).toString('utf8').trim(), timedOut };
  } finally {
    group.timers.forEach(clearTimeout);
    supervisor.live.delete(group);
  }
}

function runGit(
  supervisor: Supervisor,
  args: string[],
  options: { env: NodeJS.ProcessEnv; deadline: number; configPath?: string; lockFd?: number; input?: string },
): Promise<GroupRun> {
  const discoveryMs = budgetMs(options.deadline);
  if (discoveryMs === null) return Promise.resolve(SPENT);
  const gitArgs = safeGitArgs(args, options.configPath, [], { timeoutMs: discoveryMs });
  const launchMs = Math.floor(options.deadline - performance.now());
  if (launchMs < MIN_PHASE_MS) return Promise.resolve(SPENT);
  const seconds = Math.ceil(launchMs / 1000);
  // timeout(1) leads the group; its backstop stops the group, while git still runs, if this process dies first.
  return runGroup(
    supervisor,
    'timeout',
    ['-s', 'KILL', String(seconds + BACKSTOP_GRACE_SEC), 'git', ...gitArgs],
    options,
  );
}

const stopped = (run: GroupRun): boolean => run.timedOut || run.signal === 'SIGKILL';

/** Git and libcurl can echo a proxy setting, with or without a scheme, or a URL with its userinfo into an error. */
function lastLine(text: string): string {
  let line = text.split('\n').filter(Boolean).pop() ?? '';
  for (const name of CREDENTIAL_ENV) {
    const value = process.env[name];
    if (value) line = line.split(value).join('<redacted>');
  }
  return line.replace(/[^\s/@]+@/g, '<redacted>@');
}

function baseResult(workgroupId: string, repo: string, boundary: number | null, before: number): UnshallowResult {
  return {
    workgroupId,
    repo,
    outcome: 'skipped',
    boundaryCommits: boundary ?? 0,
    packBytesBefore: before,
    packBytesAdded: 0,
    packsAdded: 0,
  };
}

/**
 * Written before the fetch and removed once the run ends: Git removes `.git/shallow` before the script can verify
 * anything, so a run that stops in between leaves the content here for the next run to put back.
 */
interface PendingVerification {
  before: Record<string, string>;
  shallow?: string;
}

function pendingPath(workgroupId: string, repo: string, dataDir: string): string {
  return path.join(repositoryCoordinationDir(workgroupId, repo, dataDir), PENDING_FILENAME);
}

function readPending(file: string): PendingVerification | null {
  const stat = lstatOrNull(file);
  if (stat === null) return null;
  if (!stat.isFile()) throw new Error(`the pending-verification record is not a regular file: ${file}`);
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<PendingVerification>;
  if (!parsed.before || typeof parsed.before !== 'object') {
    throw new Error(`the pending-verification record is unreadable: ${file}`);
  }
  return { before: parsed.before, ...(typeof parsed.shallow === 'string' ? { shallow: parsed.shallow } : {}) };
}

function restoreShallow(file: string, content: string): void {
  const fd = fs.openSync(
    file,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
    0o644,
  );
  try {
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** A running container that binds anything under the workgroup's repositories could write the canonical. */
function workgroupContainers(workgroupRoot: string): string | null {
  const mounts = runningContainerMounts();
  if (mounts === null) return "the running containers' mounts could not be listed";
  const root = fs.existsSync(workgroupRoot) ? fs.realpathSync(workgroupRoot) : path.resolve(workgroupRoot);
  return mountRelation(root, mounts) === 'clear' ? null : "a running container mounts this workgroup's repositories";
}

/**
 * Under the repository lock, before the canonical is touched. It also runs before anything contacts origin when an
 * earlier run left a record, so a canonical left mid-fetch is shallow again whatever origin or the credential does.
 */
function lockedStart(
  input: { workgroupId: string; repo: string; canonical: string; workgroupRoot: string; pendingFile: string },
  deadline: number,
): UnshallowResult | { pending: PendingVerification | null } {
  const { workgroupId, repo, canonical } = input;
  const refused = (reason: string): UnshallowResult => ({
    ...baseResult(workgroupId, repo, boundaryCommits(canonical), 0),
    outcome: 'failed',
    reason,
  });
  const problem = preflightProblem(canonical, deadline);
  if (problem) return refused(`not safe to fetch into: ${problem}`);
  const reached = workgroupContainers(input.workgroupRoot);
  if (reached) return refused(reached);
  const pending = readPending(input.pendingFile);
  const shallowFile = path.join(canonical, '.git', 'shallow');
  if (lstatOrNull(shallowFile) === null) {
    if (pending?.shallow === undefined)
      return { ...baseResult(workgroupId, repo, null, 0), reason: 'no longer shallow' };
    restoreShallow(shallowFile, pending.shallow);
  }
  return { pending };
}

/**
 * The fetch names each branch of the clone with no destination, and `--refmap=` stops it updating
 * remote-tracking refs on its own, so no ref moves: a refresh that ran during the download keeps the newer tips.
 * Automatic gc and maintenance stay off: a repack would leave existing checkouts on their old hardlinks and later
 * clones sharing nothing with them. Any outcome but a verified one puts `.git/shallow` back.
 */
async function fetchLocked(
  input: {
    workgroupId: string;
    repo: string;
    canonical: string;
    workgroupRoot: string;
    origin: string;
    source: string;
    pendingFile: string;
  },
  supervisor: Supervisor,
  lock: { fd: number; deadline: number },
): Promise<UnshallowResult> {
  const { workgroupId, repo, canonical } = input;
  const shallowFile = path.join(canonical, '.git', 'shallow');
  const refused = (reason: string): UnshallowResult => ({
    ...baseResult(workgroupId, repo, boundaryCommits(canonical), 0),
    outcome: 'failed',
    reason,
  });
  const start = lockedStart(input, lock.deadline);
  if (!('pending' in start)) return start;
  const { pending } = start;
  const boundary = boundaryCommits(canonical);
  if (boundary === null || boundary < 0) return refused('.git/shallow is not a regular file');
  const shallow = fs.readFileSync(shallowFile, 'utf8');
  const current = packFiles(canonical);
  const expected = {
    ...(pending?.before ?? {}),
    ...Object.fromEntries([...current.values()].map((file) => [file.name, file.id])),
  };
  const result = baseResult(workgroupId, repo, boundary, packBytes(current));
  const started = performance.now();
  const git = (args: string[], stdin?: string): Promise<GroupRun> =>
    runGit(supervisor, ['--git-dir', path.join(canonical, '.git'), ...args], {
      env: safeGitEnv({
        GIT_TERMINAL_PROMPT: '0',
        GIT_ALLOW_PROTOCOL: 'file',
        GIT_NO_REPLACE_OBJECTS: '1',
        GIT_GRAFT_FILE: '/dev/null',
      }),
      deadline: lock.deadline,
      configPath: path.join(canonical, '.git', 'config'),
      lockFd: lock.fd,
      input: stdin,
    });
  const branchesMs = budgetMs(lock.deadline);
  if (branchesMs === null) return refused('the deadline passed before the canonical step');
  const branches = execFileSync(
    'git',
    safeGitArgs(['--git-dir', input.source, 'for-each-ref', '--format=%(refname)', 'refs/heads/']),
    { env: safeGitEnv(), stdio: ['ignore', 'pipe', 'pipe'], timeout: branchesMs },
  )
    .toString('utf8')
    .split('\n')
    .filter(Boolean);
  if (branches.length === 0) return refused('the clone from origin has no branches');
  atomicJson(input.pendingFile, { before: expected, shallow });
  const fetchAndVerify = async (): Promise<UnshallowResult> => {
    const settings = [
      'gc.auto=0',
      'maintenance.auto=false',
      'fetch.writeCommitGraph=false',
      'core.commitGraph=false',
      'fetch.unpackLimit=1',
      'core.logAllRefUpdates=false',
      'core.createObject=link',
      'core.sharedRepository=false',
      'fetch.recurseSubmodules=false',
    ];
    const fetch = await git(
      settings
        .flatMap((setting) => ['-c', setting])
        .concat(['fetch', '--quiet', '--unshallow', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules'])
        .concat(['--refmap=', '--stdin', input.source]),
      `${branches.join('\n')}\n`,
    );
    const after = packFiles(canonical);
    const added = [...after.values()].filter((file) => current.get(file.name)?.id !== file.id);
    const changed: UnshallowResult = {
      ...result,
      origin: input.origin,
      seconds: Math.round((performance.now() - started) / 1000),
      packsAdded: added.filter((file) => file.name.endsWith('.pack')).length,
      packBytesAdded: added.reduce((sum, file) => sum + file.size, 0),
    };
    const failed = (reason: string): UnshallowResult => ({ ...changed, outcome: 'failed', reason });
    const lost = Object.entries(expected).filter(([name, id]) => after.get(name)?.id !== id);
    if (lost.length > 0) return failed(`${lost.length} existing pack file(s) were removed or rewritten`);
    if (supervisor.stopped) return failed('interrupted');
    if (stopped(fetch)) return failed('git fetch did not finish before the deadline and was stopped');
    if (fetch.code !== 0) return failed(`git fetch failed: ${lastLine(fetch.output)}`);
    const afterFetch = workgroupContainers(input.workgroupRoot);
    if (afterFetch) return failed(`${afterFetch} after the fetch`);
    const left = boundaryCommits(canonical);
    if (left !== null) return failed(`still shallow: ${left} boundary commit(s) left`);
    const fsck = await git([
      '-c',
      'core.commitGraph=false',
      'fsck',
      '--connectivity-only',
      '--no-dangling',
      '--no-progress',
    ]);
    if (supervisor.stopped) return failed('interrupted');
    if (stopped(fsck)) return failed('fsck did not finish before the deadline and was stopped');
    if (fsck.code !== 0) return failed(`fsck --connectivity-only failed: ${lastLine(fsck.output)}`);
    const afterFsck = workgroupContainers(input.workgroupRoot);
    if (afterFsck) return failed(`${afterFsck} after fsck`);
    return { ...changed, outcome: 'unshallowed' };
  };
  let outcome: UnshallowResult;
  try {
    outcome = await fetchAndVerify();
  } catch (error) {
    if (lstatOrNull(shallowFile) === null) restoreShallow(shallowFile, shallow);
    throw error;
  }
  if (outcome.outcome !== 'unshallowed' && lstatOrNull(shallowFile) === null) {
    restoreShallow(shallowFile, shallow);
    outcome = { ...outcome, reason: `${outcome.reason}; .git/shallow was put back` };
  }
  fs.rmSync(input.pendingFile, { force: true });
  return outcome;
}

/**
 * The credential only meets config this process passes: the clone starts in an empty host-only directory, with no
 * system or global config (safeGitEnv), so nothing a container can write reaches it. Tags come along, because history
 * a rebase or a deleted branch left behind may now be reachable only from one.
 */
function cloneOrigin(
  supervisor: Supervisor,
  input: { origin: string; credentialHelper: string | null; bare: string; deadline: number },
): Promise<GroupRun> {
  const env = safeGitEnv({
    ...Object.fromEntries(
      PASSED_THROUGH_ENV.flatMap((name) => (process.env[name] !== undefined ? [[name, process.env[name]]] : [])),
    ),
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: path.isAbsolute(input.origin) ? 'file' : 'https',
  });
  return runGit(
    supervisor,
    [
      ...(input.credentialHelper ? ['-c', `credential.helper=${input.credentialHelper}`] : []),
      ...['clone', '--template=', '--bare', '--no-local', '--quiet', input.origin, input.bare],
    ],
    { env, deadline: input.deadline },
  );
}

/**
 * The repository flock is held on a descriptor this process opened, which flock(1) locks and the fetch and fsck
 * inherit, so the kernel keeps the lock until the last of them exits, even if this process dies first.
 */
async function withRepositoryLock<T>(
  input: { workgroupId: string; repo: string; dataDir: string },
  supervisor: Supervisor,
  deadline: number,
  failed: (reason: string) => UnshallowResult,
  locked: (lock: { fd: number; deadline: number }) => Promise<T> | T,
): Promise<T | UnshallowResult> {
  const lockFile = ensureLockFile(repositoryLockPath(input.workgroupId, input.repo, input.dataDir));
  const fd = fs.openSync(lockFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile()) return failed('the repository lock is not a regular file');
    const lockWaitMs = Math.floor(deadline - performance.now());
    const acquire =
      lockWaitMs < MIN_PHASE_MS
        ? null
        : await runGroup(supervisor, 'flock', ['-x', '-w', String(Math.floor(lockWaitMs / 1000)), '3'], {
            env: safeGitEnv(),
            lockFd: fd,
            deadline,
          });
    if (supervisor.stopped) return failed('interrupted');
    if (acquire?.code !== 0) return failed('the repository lock was not free before the deadline');
    const current = lstatOrNull(lockFile);
    if (!current?.isFile() || current.dev !== opened.dev || current.ino !== opened.ino) {
      return failed('the repository lock file was replaced while waiting for it');
    }
    return await locked({ fd, deadline });
  } finally {
    fs.closeSync(fd);
  }
}

async function unshallowOne(
  input: {
    workgroupId: string;
    repo: string;
    canonical: string;
    dataDir: string;
    stagingDir: string;
    credentialHelper: string | null;
    timeoutMs: number;
  },
  supervisor: Supervisor,
): Promise<UnshallowResult> {
  const { workgroupId, repo, canonical } = input;
  const boundary = boundaryCommits(canonical);
  const failed = (reason: string): UnshallowResult => ({
    ...baseResult(workgroupId, repo, boundaryCommits(canonical), 0),
    outcome: 'failed',
    reason,
  });
  const pin = readOriginPin(workgroupId, repo, input.dataDir);
  if (!pin || pin.kind === 'local-only') {
    return { ...baseResult(workgroupId, repo, boundary, 0), reason: 'no network origin pin' };
  }
  const deadline = performance.now() + input.timeoutMs;
  const problem = preflightProblem(canonical, deadline);
  if (problem) return failed(`not safe to fetch into: ${problem}`);
  const pendingFile = pendingPath(workgroupId, repo, input.dataDir);
  if (boundary === null && lstatOrNull(pendingFile) === null) {
    return { ...baseResult(workgroupId, repo, null, 0), reason: 'no longer shallow' };
  }
  const where = { workgroupId, repo, canonical, workgroupRoot: path.dirname(canonical), pendingFile };
  if (lstatOrNull(pendingFile) !== null) {
    const recovered = await withRepositoryLock(input, supervisor, deadline, failed, () => lockedStart(where, deadline));
    if (!('pending' in recovered)) return recovered;
  }
  const staging = fs.mkdtempSync(path.join(input.stagingDir, 'nanoclaw-unshallow-'));
  try {
    const bare = path.join(staging, 'origin.git');
    const clone = await cloneOrigin(supervisor, {
      origin: pin.origin,
      credentialHelper: input.credentialHelper,
      bare,
      deadline,
    });
    if (supervisor.stopped) return failed('interrupted');
    if (stopped(clone)) return failed('git clone did not finish before the deadline and was stopped');
    if (clone.code !== 0) return failed(`git clone from origin failed: ${lastLine(clone.output)}`);
    return await withRepositoryLock(input, supervisor, deadline, failed, (lock) =>
      fetchLocked({ ...where, origin: pin.origin, source: bare }, supervisor, lock),
    );
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/**
 * The bare clone carries the operator's credential and the private history, and containers run as the host user, so
 * no container may reach its parent, read-only included: not through the built-in data/ or groups/ mounts, not through
 * a mount validation would accept for it or a directory above it, and not through a bind a running container already
 * holds, which outlives any later change to the allowlist. The probe names a valid alias, since a configured mount of
 * the same path can carry one.
 */
function hostOnlyStaging(dataDir: string, requested: string | undefined): string {
  const staging = fs.realpathSync(requested ?? os.tmpdir());
  const refuse = (detail: string): never => {
    throw new Error(`the staging directory must not overlap a directory containers mount: ${staging}${detail}`);
  };
  for (const mounted of [dataDir, GROUPS_DIR]) {
    const root = fs.existsSync(mounted) ? fs.realpathSync(mounted) : path.resolve(mounted);
    if (within(root, staging)) refuse('');
  }
  for (let dir = staging; ; dir = path.dirname(dir)) {
    if (validateMount({ hostPath: dir, containerPath: STAGING_PROBE_ALIAS, readonly: true }).allowed) {
      refuse(` (a container can be given ${dir})`);
    }
    if (path.dirname(dir) === dir) break;
  }
  const mounts = runningContainerMounts();
  if (mounts === null) refuse(" (the running containers' mounts could not be listed)");
  if (mountRelation(staging, mounts!) !== 'clear') {
    refuse(' (a running container has it, or a directory above or below it, mounted)');
  }
  return staging;
}

/** Strict, so a mistyped scope flag can never widen a run to every canonical. */
export function parseUnshallowArgs(argv: readonly string[]): {
  mode: UnshallowMode;
  workgroupId?: string;
  repo?: string;
} {
  const parsed: { mode: UnshallowMode; workgroupId?: string; repo?: string } = { mode: 'dry-run' };
  const seen = new Set<string>();
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    const [flag, inline] =
      arg.startsWith('--') && arg.includes('=')
        ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)]
        : [arg, undefined];
    if (seen.has(flag)) throw new Error(`${flag} given twice`);
    seen.add(flag);
    if (flag === '--apply' && inline === undefined) {
      parsed.mode = 'apply';
    } else if (flag === '--workgroup' || flag === '--repo') {
      const value = inline ?? argv[++index];
      if (!value || value.startsWith('--')) throw new Error(`${flag} needs a value`);
      if (flag === '--workgroup') parsed.workgroupId = value;
      else parsed.repo = value;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return parsed;
}

export async function runUnshallowCanonicals(options: {
  mode: UnshallowMode;
  dataDir?: string;
  workgroupId?: string;
  repo?: string;
  credentialHelper?: string | null;
  timeoutMs?: number;
  signal?: AbortSignal;
  stagingDir?: string;
}): Promise<UnshallowResult[]> {
  const dataDir = options.dataDir ?? DATA_DIR;
  const stagingDir = options.mode === 'apply' ? hostOnlyStaging(dataDir, options.stagingDir) : '';
  const root = repositoriesRoot(dataDir);
  if (!lstatOrNull(root)?.isDirectory()) throw new Error(`no workgroup repositories under ${root}`);
  const results: UnshallowResult[] = [];
  const scoped = Boolean(options.workgroupId || options.repo);
  let matched = false;
  const supervisor: Supervisor = { live: new Set(), stopped: false };
  const stop = (): void => {
    supervisor.stopped = true;
    supervisor.live.forEach(stopGroup);
  };
  options.signal?.addEventListener('abort', stop);
  try {
    for (const workgroupId of listDirectories(root)) {
      if (options.workgroupId && workgroupId !== options.workgroupId) continue;
      let repos: string[];
      try {
        repos = listDirectories(path.join(root, workgroupId));
      } catch (error) {
        matched = true;
        results.push({
          ...baseResult(workgroupId, '*', null, 0),
          outcome: 'failed',
          reason: error instanceof Error ? lastLine(error.message) : String(error),
        });
        continue;
      }
      for (const repo of repos) {
        if (options.repo && repo !== options.repo) continue;
        matched = true;
        const canonical = path.join(root, workgroupId, repo);
        try {
          const pending = lstatOrNull(pendingPath(workgroupId, repo, dataDir)) !== null;
          if (lstatOrNull(path.join(canonical, '.git', 'shallow')) === null && !pending) {
            if (scoped) results.push({ ...baseResult(workgroupId, repo, null, 0), reason: 'not shallow' });
            continue;
          }
          if (supervisor.stopped) {
            results.push({ ...baseResult(workgroupId, repo, null, 0), reason: 'interrupted' });
            continue;
          }
          if (options.mode === 'apply') {
            results.push(
              await unshallowOne(
                {
                  workgroupId,
                  repo,
                  canonical,
                  dataDir,
                  stagingDir,
                  credentialHelper:
                    options.credentialHelper === undefined ? '!gh auth git-credential' : options.credentialHelper,
                  timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
                },
                supervisor,
              ),
            );
            continue;
          }
          const boundary = boundaryCommits(canonical);
          const problem =
            boundary !== null && boundary < 0
              ? '.git/shallow is not a regular file'
              : preflightProblem(canonical, performance.now() + DRY_RUN_PREFLIGHT_MS);
          const pin = readOriginPin(workgroupId, repo, dataDir);
          const base = baseResult(workgroupId, repo, boundary, problem ? 0 : packBytes(packFiles(canonical)));
          if (problem) results.push({ ...base, outcome: 'failed', reason: `not safe to fetch into: ${problem}` });
          else if (pin === null || pin.kind === 'local-only')
            results.push({ ...base, reason: 'no network origin pin' });
          else {
            results.push({
              ...base,
              outcome: 'would-unshallow',
              origin: pin.origin,
              ...(boundary === null
                ? { reason: 'an earlier run stopped after its fetch; apply puts .git/shallow back and runs again' }
                : {}),
            });
          }
        } catch (error) {
          results.push({
            ...baseResult(workgroupId, repo, null, 0),
            outcome: 'failed',
            reason: error instanceof Error ? lastLine(error.message) : String(error),
          });
        }
      }
    }
  } finally {
    options.signal?.removeEventListener('abort', stop);
  }
  if (scoped && !matched) {
    const scope = [
      options.workgroupId && `workgroup ${options.workgroupId}`,
      options.repo && `repository ${options.repo}`,
    ]
      .filter(Boolean)
      .join(', ');
    results.push({
      ...baseResult(options.workgroupId ?? '*', options.repo ?? '*', null, 0),
      outcome: 'failed',
      reason: `nothing matches ${scope} under ${root}`,
    });
  }
  return results;
}
