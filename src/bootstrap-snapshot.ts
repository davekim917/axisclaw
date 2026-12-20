/**
 * The bootstrap checkout as containers see it: one read-only, validated snapshot per commit, installed dependencies
 * and agent image, mounted at /workspace/plugins/bootstrap. The live checkout is mounted read-only beside it at
 * /opt/nanoclaw/bootstrap-live, only so the snapshot's links to the operator's live config files resolve.
 *
 * `<root>/<key>/` is one published snapshot and `<root>/current.json` names the key a spawn mounts. A snapshot is
 * published only after its guards pass in the agent image, so a pull, an install or a broken release never reaches a
 * container; a session picks up a newer snapshot at its next spawn.
 */
import { execFile } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import { promisify } from 'util';

import { readImageId } from './agent-runner-image-check.js';
import { agentRunnerSourcePath } from './agent-runner-source.js';
import { CONTAINER_IMAGE, DATA_DIR } from './config.js';
import { CONTAINER_RUNTIME_BIN } from './container-runtime.js';
import { withFileLock } from './file-lock.js';
import {
  BOOTSTRAP_CONTAINER_PATH,
  BOOTSTRAP_GUARD_FILES,
  BOOTSTRAP_LIVE_CONTAINER_PATH,
  WORKFLOW_PLUGIN,
  validateBootstrapSnapshot,
  VALIDATION_ID,
  type ValidationMounts,
  type ValidationResult,
} from './guard-probe.js';
import { log } from './log.js';
import { isExcludedPluginPath, type ExcludedPlugins } from './plugin-exclusions.js';
import type { VolumeMount } from './providers/provider-container-registry.js';
import { isDirectory, publishSnapshotDir, writePointerFile } from './snapshot-store.js';

const execFileAsync = promisify(execFile);

/** Gitignored config and state at the checkout's root that the guards read; the snapshot links each to the live file. */
export const BOOTSTRAP_LIVE_CONFIG_FILES = [
  'lab-scope.local.json',
  'dev-scope.local.json',
  'dev-scope.local.json.lock',
  'merge-scope.local.json',
  'send-scope.local.json',
  'response-secrets.local.json',
];

const FORMAT = '2';
const KEY_PATTERN = /^[0-9a-f]{32}$/;
const BUILD_DIR = '.build';
const POINTER_FILE = 'current.json';
/** A deploy's pointer for the image it built, published over POINTER_FILE when that image becomes the spawn image. */
const CANDIDATE_POINTER_FILE = 'candidate.json';
/** The pointer a promotion replaced, so a deploy that fails before its restart can put it back. */
const PREVIOUS_POINTER_FILE = 'previous.json';
const FAILURE_FILE = 'last-failure.json';
const EMPTY_DIR = '.empty';
const PLUGINS_ROOT_DIR = '.plugins';
/** As many links as Linux follows in one lookup before it fails with ELOOP. */
const MAX_LINK_HOPS = 40;
/** A snapshot that failed validation is built again after this, or as soon as its key changes. */
const FAILED_VALIDATION_BACKOFF_MS = 30 * 60_000;
const GIT_TIMEOUT_MS = 60_000;
const LOCK_OPTIONS = { waitSec: 600, label: 'bootstrap guard snapshot' };

interface Pointer {
  key: string;
  commit: string;
  imageId: string;
  /** The published tree's digest, written with the key so the deploy gate can recompute it. */
  digest: string;
  /** The workflow plugin's hooks file named by its plugin.json at publish, or null when it names none. */
  workflowHooks: string | null;
  since: string;
}

interface Failure {
  key: string;
  commit: string;
  imageId: string;
  at: string;
  reason: string;
  unavailable: boolean;
}

interface SnapshotDeps {
  root: string;
  /** Resolved per call: the host's home is read at use, not at import. */
  checkout: () => string;
  imageRef: string;
  /** The ID of `imageRef`, the image the published snapshot must have passed on. */
  baseImageId: () => Promise<string | null>;
  inspectImageId: (imageRef: string) => Promise<string | null>;
  tagImage: (source: string, target: string) => Promise<void>;
  pointerFile: string;
  /** The agent-runner source spawns mount, whose plugin discovery and Claude launcher the validation runs. */
  runnerSource: () => string;
  validate: (mounts: ValidationMounts, imageId: string) => Promise<ValidationResult>;
  now: () => number;
}

function defaultDeps(): SnapshotDeps {
  return {
    root: path.join(DATA_DIR, 'bootstrap-snapshots'),
    // The test setup points NANOCLAW_BOOTSTRAP_CHECKOUT at nothing, so no suite reads or publishes the host's checkout.
    checkout: () => process.env.NANOCLAW_BOOTSTRAP_CHECKOUT || path.join(os.homedir(), 'plugins', 'bootstrap'),
    imageRef: CONTAINER_IMAGE,
    baseImageId: () => inspectImageId(CONTAINER_IMAGE),
    inspectImageId,
    tagImage: async (source, target) => {
      await execFileAsync(CONTAINER_RUNTIME_BIN, ['tag', source, target], { timeout: 60_000 });
    },
    pointerFile: POINTER_FILE,
    runnerSource: agentRunnerSourcePath,
    validate: validateBootstrapSnapshot,
    now: Date.now,
  };
}

async function inspectImageId(imageRef: string): Promise<string | null> {
  const found = await readImageId(imageRef);
  return found.kind === 'found' ? found.value : null;
}

let deps: SnapshotDeps = defaultDeps();

export function _setBootstrapSnapshotDepsForTesting(overrides: Partial<SnapshotDeps>): void {
  deps = { ...defaultDeps(), ...overrides };
}

/** Where this host's bootstrap checkout lives. */
export function bootstrapCheckoutPath(): string {
  return deps.checkout();
}

/** The checkout as the plugin mount saw it: a directory, through a symlink if it is one. */
function checkoutPresent(): boolean {
  try {
    return fs.statSync(deps.checkout()).isDirectory();
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuses: a checkout that cannot be inspected is absent, so nothing is built from it and containers keep the published snapshot
  } catch {
    return false;
  }
}

/** A pointer is a few hundred bytes; anything larger is not one. */
const MAX_JSON_BYTES = 64 * 1024;

/** Opened without following a link or blocking on a FIFO, and read only when it is a regular file under the cap. */
function readJson<T>(file: string): T | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_JSON_BYTES) return null;
    return JSON.parse(fs.readFileSync(fd, 'utf8')) as T;
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuses: a pointer that cannot be read is no snapshot, so a spawn is refused and a publish starts
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function readPointer(): Pointer | null {
  return readPointerFile(deps.pointerFile);
}

function readPointerFile(name: string): Pointer | null {
  const pointer = readJson<Partial<Pointer>>(path.join(deps.root, name));
  if (!pointer || typeof pointer.key !== 'string' || !KEY_PATTERN.test(pointer.key)) return null;
  if (typeof pointer.digest !== 'string' || !/^[0-9a-f]{64}$/.test(pointer.digest)) return null;
  const hooks = pointer.workflowHooks;
  if (hooks !== null && (typeof hooks !== 'string' || !hooks.startsWith(`${WORKFLOW_PLUGIN}/`))) return null;
  return {
    key: pointer.key,
    commit: String(pointer.commit ?? ''),
    imageId: String(pointer.imageId ?? ''),
    digest: pointer.digest,
    workflowHooks: hooks,
    since: String(pointer.since ?? ''),
  };
}

/** Whether a pointer file is there at all, readable or not; one that cannot even be inspected throws. */
function pointerFilePresent(): boolean {
  return fs.lstatSync(path.join(deps.root, deps.pointerFile), { throwIfNoEntry: false }) !== undefined;
}

/** The workflow plugin's hooks file as its plugin.json names it, read once at publish. */
function workflowHooksFile(dir: string): string | null {
  const hooks = readJson<{ hooks?: unknown }>(path.join(dir, WORKFLOW_PLUGIN, '.claude-plugin/plugin.json'))?.hooks;
  if (typeof hooks !== 'string') return null;
  const rel = path.posix.normalize(path.posix.join(WORKFLOW_PLUGIN, hooks));
  return rel.startsWith(`${WORKFLOW_PLUGIN}/`) ? rel : null;
}

function spawnCheckedPaths(pointer: Pointer): string[] {
  return [
    ...BOOTSTRAP_GUARD_FILES,
    path.posix.join(WORKFLOW_PLUGIN, '.claude-plugin/plugin.json'),
    ...(pointer.workflowHooks ? [pointer.workflowHooks] : []),
  ];
}

async function treeProblem(dir: string, digest: string): Promise<string | null> {
  if (!isDirectory(dir)) return `${dir} is missing`;
  const tree = await treeDigest(dir);
  return 'digest' in tree && tree.digest === digest
    ? null
    : `${dir} no longer matches the digest it was published with`;
}

function spawnProblem(pointer: Pointer): string | null {
  const dir = path.join(deps.root, pointer.key);
  if (!isDirectory(dir)) return `${dir} is missing`;
  for (const rel of spawnCheckedPaths(pointer)) {
    if (!fs.lstatSync(path.join(dir, rel), { throwIfNoEntry: false })?.isFile())
      return `${dir} lacks ${rel} as a regular file`;
  }
  return null;
}

/** The live config files the snapshot links to must each be a regular file or absent, so no link reaches past one. */
function liveConfigProblem(): string | null {
  for (const name of BOOTSTRAP_LIVE_CONFIG_FILES) {
    const stat = fs.lstatSync(path.join(deps.checkout(), name), { throwIfNoEntry: false });
    if (stat && !stat.isFile()) return `${name} in the bootstrap checkout ${deps.checkout()} is not a regular file`;
  }
  return null;
}

/** The published snapshot directory a spawn would mount now, or null. */
export function currentBootstrapSnapshotDir(): string | null {
  const pointer = readPointer();
  const dir = pointer ? path.join(deps.root, pointer.key) : null;
  return dir && isDirectory(dir) ? dir : null;
}

/** Whether `hostPath` is a snapshot this store published. */
export function isPublishedBootstrapSnapshot(hostPath: string): boolean {
  return path.dirname(hostPath) === deps.root && KEY_PATTERN.test(path.basename(hostPath)) && isDirectory(hostPath);
}

/**
 * Bootstrap is installed when it has a checkout or a pointer file: losing the checkout does not uninstall it, and a
 * damaged pointer still says a snapshot was published.
 */
export function bootstrapInstalled(): boolean {
  return checkoutPresent() || pointerFilePresent();
}

/** Whether `excluded` removes the workflow plugin, whose hook is the Claude Bash guard, from a container. */
export function withholdsWorkflowGuard(excluded: ExcludedPlugins): boolean {
  return isExcludedPluginPath(path.posix.join('bootstrap', WORKFLOW_PLUGIN), excluded);
}

async function git(...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['--no-replace-objects', ...args], {
    cwd: deps.checkout(),
    timeout: GIT_TIMEOUT_MS,
    encoding: 'utf-8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}

/** The installed dependency trees, one beside each tracked directory that has one; never a cache. */
async function nodeModulesDirs(commit: string): Promise<string[]> {
  const tracked = ['', ...(await git('ls-tree', '-r', '-d', '--name-only', '-z', commit)).split('\0').filter(Boolean)];
  return tracked
    .map((dir) => path.join(dir, 'node_modules'))
    .filter((rel) => isDirectory(path.join(deps.checkout(), rel)));
}

/**
 * The commit, the dependencies installed beside it, the agent image, the runner source whose discovery and launcher
 * the validation runs, and the checks a snapshot is validated with.
 */
function bootstrapSnapshotKey(contents: string, commit: string, imageId: string, runner: string): string {
  return createHash('sha256')
    .update(`${FORMAT}\0${commit}\0${contents}\0${imageId}\0${runner}\0${VALIDATION_ID}`)
    .digest('hex')
    .slice(0, 32);
}

/**
 * The checkout's commit written as a checkout would write it, its installed dependencies without their caches, and a
 * link for each live config file. Uncommitted edits and stray untracked files are left out.
 */
async function stageSnapshot(staged: string, commit: string, dependencies: string[]): Promise<void> {
  const archive = `${staged}.tar`;
  await fsp.mkdir(staged, { recursive: true });
  try {
    await git('archive', '--format=tar', '-o', archive, commit);
    await execFileAsync('tar', ['-xf', archive, '-C', staged, '--no-same-owner'], { timeout: GIT_TIMEOUT_MS });
  } finally {
    await fsp.rm(archive, { force: true });
  }
  for (const rel of dependencies) {
    const source = path.join(deps.checkout(), rel);
    const cache = path.join(source, '.cache');
    await fsp.cp(source, path.join(staged, rel), {
      recursive: true,
      verbatimSymlinks: true,
      filter: (p) => p !== cache,
    });
  }
  for (const name of BOOTSTRAP_LIVE_CONFIG_FILES) {
    await fsp.symlink(path.posix.join(BOOTSTRAP_LIVE_CONTAINER_PATH, name), path.join(staged, name));
  }
}

export type RefreshOutcome =
  | { state: 'no-checkout' }
  | { state: 'current' | 'published'; key: string }
  | { state: 'failed'; key: string | null; reason: string };

function fail(failure: Omit<Failure, 'at'>): RefreshOutcome {
  const record: Failure = { ...failure, at: new Date(deps.now()).toISOString() };
  fs.mkdirSync(deps.root, { recursive: true });
  fs.writeFileSync(path.join(deps.root, FAILURE_FILE), `${JSON.stringify(record, null, 2)}\n`);
  log.error('Bootstrap guard snapshot not published: containers keep the previous snapshot', {
    commit: failure.commit,
    key: failure.key,
    previous: readPointer()?.key ?? null,
    reason: failure.reason,
  });
  return { state: 'failed', key: failure.key || null, reason: failure.reason };
}

/** What a validation of `snapshot` mounts beside it: empty host-owned directories, and the runner source spawns mount. */
function validationMounts(snapshot: string): ValidationMounts {
  const empty = path.join(deps.root, EMPTY_DIR);
  const pluginsRoot = path.join(deps.root, PLUGINS_ROOT_DIR);
  fs.mkdirSync(empty, { recursive: true });
  fs.mkdirSync(path.join(pluginsRoot, 'bootstrap'), { recursive: true });
  return { snapshot, pluginsRoot, empty, runnerSource: deps.runnerSource() };
}

async function lstatIfPresent(file: string): Promise<fs.Stats | null> {
  try {
    return await fsp.lstat(file);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }
}

/**
 * Why the link at `rel` (a path under `root`) is refused, or null. It is followed as the kernel would, one component
 * at a time through every link it meets, and must stay inside `root` and never pass a live config link. A component
 * that does not exist ends the lookup, as it ends the kernel's: the published tree never changes.
 */
async function linkProblem(root: string, rel: string, target: string): Promise<string | null> {
  let hops = 0;
  const follow = async (base: string[], link: string): Promise<string[] | string | null> => {
    if (path.isAbsolute(link)) return 'points outside the snapshot';
    let parts = base;
    for (const part of link.split('/')) {
      if (part === '' || part === '.') continue;
      if (part === '..') {
        if (parts.length === 0) return 'climbs out of the snapshot';
        parts = parts.slice(0, -1);
        continue;
      }
      if (parts.length === 0 && BOOTSTRAP_LIVE_CONFIG_FILES.includes(part)) return 'passes through a live config link';
      const next = [...parts, part];
      const stat = await lstatIfPresent(path.join(root, ...next));
      if (!stat) return null;
      if (!stat.isSymbolicLink()) {
        parts = next;
        continue;
      }
      if (++hops > MAX_LINK_HOPS) return 'is a link cycle or a chain too long to follow';
      const resolved = await follow(parts, await fsp.readlink(path.join(root, ...next)));
      if (resolved === null || typeof resolved === 'string') return resolved;
      parts = resolved;
    }
    return parts;
  };
  const resolved = await follow(rel.split('/').slice(0, -1), target);
  return typeof resolved === 'string' ? resolved : null;
}

/**
 * A digest of `dir`'s own mode and every path, file byte, mode and link target under it. `checkLink` names why a link is refused, and
 * the walk then stops with the first refused link instead.
 */
async function treeDigest(
  dir: string,
  checkLink: (rel: string, target: string) => Promise<string | null> = async () => null,
): Promise<{ digest: string } | { refused: string }> {
  const hash = createHash('sha256');
  const record = (rel: string, value: string): void => {
    hash.update(`${rel}\0${value}\n`);
  };
  const walk = async (current: string, rel: string): Promise<string | null> => {
    const entries = (await fsp.readdir(current, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      const stat = await fsp.lstat(full);
      if (stat.isSymbolicLink()) {
        const target = await fsp.readlink(full);
        const problem = await checkLink(relPath, target);
        if (problem) return `${relPath} escapes the snapshot: it ${problem}`;
        record(relPath, `link\0${target}`);
      } else if (stat.isDirectory()) {
        record(relPath, `dir\0${stat.mode}`);
        const refused = await walk(full, relPath);
        if (refused) return refused;
      } else {
        const content = createHash('sha256')
          .update(await fsp.readFile(full))
          .digest('hex');
        record(relPath, `${stat.mode}\0${content}`);
      }
    }
    return null;
  };
  record('', `dir\0${(await fsp.lstat(dir)).mode}`);
  const refused = await walk(dir, '');
  return refused ? { refused } : { digest: hash.digest('hex') };
}

/** The staged tree's digest, or the first link refused in it; the six live config links are the only way out. */
function stagedContents(staged: string): Promise<{ digest: string } | { refused: string }> {
  return treeDigest(staged, async (rel, target) =>
    BOOTSTRAP_LIVE_CONFIG_FILES.includes(rel) && target === path.posix.join(BOOTSTRAP_LIVE_CONTAINER_PATH, rel)
      ? null
      : linkProblem(staged, rel, target),
  );
}

type RefreshAttempt =
  | RefreshOutcome
  | { state: 'image-moved'; key: string; commit: string; from: string; to: string | null };

async function refreshOnce(): Promise<RefreshAttempt> {
  if (!checkoutPresent()) return { state: 'no-checkout' };
  const commit = (await git('rev-parse', '--verify', 'HEAD^{commit}')).trim();
  const imageId = await deps.baseImageId();
  if (!imageId) {
    return fail({
      key: '',
      commit,
      imageId: '',
      reason: `agent image ${deps.imageRef} cannot be inspected`,
      unavailable: true,
    });
  }
  const buildRoot = path.join(deps.root, BUILD_DIR);
  await fsp.rm(buildRoot, { recursive: true, force: true });
  const staged = path.join(buildRoot, 'staged');
  try {
    await stageSnapshot(staged, commit, await nodeModulesDirs(commit));
    const contents = await stagedContents(staged);
    if ('refused' in contents) return fail({ key: '', commit, imageId, reason: contents.refused, unavailable: false });
    const live = liveConfigProblem();
    if (live) return fail({ key: '', commit, imageId, reason: live, unavailable: false });
    const runner = await treeDigest(deps.runnerSource());
    if ('refused' in runner) throw new Error(runner.refused);
    const key = bootstrapSnapshotKey(contents.digest, commit, imageId, runner.digest);
    const pointer = readPointer();
    const target = path.join(deps.root, key);
    const current = pointer?.key === key && pointer.imageId === imageId ? pointer : null;
    const damaged = !isDirectory(target)
      ? null
      : current
        ? spawnProblem(current)
        : await treeProblem(target, contents.digest);
    if (damaged) {
      const reason = `the published snapshot ${damaged}: remove that directory so a refresh can publish it again`;
      return fail({ key, commit, imageId, reason, unavailable: true });
    }
    if (current && isDirectory(target)) return { state: 'current', key };
    const failed = readJson<Failure>(path.join(deps.root, FAILURE_FILE));
    if (
      failed?.key === key &&
      !failed.unavailable &&
      deps.now() - Date.parse(failed.at) < FAILED_VALIDATION_BACKOFF_MS
    ) {
      return { state: 'failed', key, reason: failed.reason };
    }
    const result = await deps.validate(validationMounts(staged), imageId);
    // A build that retags the image deletes the one it replaces, so the result answers for an image no spawn can get.
    const after = await deps.baseImageId();
    if (after !== imageId) return { state: 'image-moved', key, commit, from: imageId, to: after };
    if (!result.ok) return fail({ key, commit, imageId, reason: result.reason, unavailable: result.unavailable });
    const workflowHooks = workflowHooksFile(staged);
    await publishSnapshotDir(target, staged);
    const nowIso = new Date(deps.now()).toISOString();
    await writePointerFile(path.join(deps.root, deps.pointerFile), {
      key,
      commit,
      imageId,
      digest: contents.digest,
      workflowHooks,
      since: nowIso,
    } satisfies Pointer);
    await fsp.rm(path.join(deps.root, FAILURE_FILE), { force: true });
    log.info('Bootstrap guard snapshot published', { key, commit, imageId, previous: pointer?.key ?? null });
    return { state: 'published', key };
  } finally {
    await fsp.rm(buildRoot, { recursive: true, force: true });
  }
}

const IMAGE_MOVE_ATTEMPTS = 3;

async function refreshForCurrentImage(): Promise<RefreshOutcome> {
  for (let attempt = 1; ; attempt++) {
    const outcome = await refreshOnce();
    if (outcome.state !== 'image-moved') return outcome;
    log.warn('Agent image changed during the bootstrap guard snapshot validation; validating on the new one', {
      from: outcome.from,
      to: outcome.to,
      attempt,
    });
    if (attempt >= IMAGE_MOVE_ATTEMPTS) {
      return fail({
        key: outcome.key,
        commit: outcome.commit,
        imageId: outcome.to ?? '',
        reason:
          `agent image ${deps.imageRef} changed during each of ${IMAGE_MOVE_ATTEMPTS} validations (last ${outcome.from} to ` +
          `${outcome.to ?? 'no image'}): something keeps rebuilding it; validate again once that build is done`,
        unavailable: true,
      });
    }
  }
}

let running: Promise<RefreshOutcome> | null = null;
let again: Promise<RefreshOutcome> | null = null;

/**
 * Builds, validates and publishes a snapshot when the checkout's commit, dependencies or the agent image changed.
 * One run at a time in this process, and one across processes (the deploy gate runs in its own). A request made
 * while a run is in flight gets one run after it, so it sees what changed meanwhile. Never rejects.
 */
export function refreshBootstrapSnapshot(reason: string): Promise<RefreshOutcome> {
  if (running) {
    again ??= running.then(() => {
      again = null;
      return refreshBootstrapSnapshot(reason);
    });
    return again;
  }
  const run = refreshLocked(reason).finally(() => {
    if (running === run) running = null;
  });
  running = run;
  return run;
}

/**
 * When the agent image changed and no snapshot of the checkout can be published for it (the checkout is gone, or its
 * commit fails), validates the snapshot containers already mount on the new image and keeps it if it passes.
 */
async function keepCurrentOnNewImage(): Promise<void> {
  const pointer = readPointer();
  const imageId = await deps.baseImageId();
  if (!pointer || !imageId || pointer.imageId === imageId) return;
  const dir = path.join(deps.root, pointer.key);
  if (!isDirectory(dir)) return;
  const damaged = await treeProblem(dir, pointer.digest);
  if (damaged) {
    log.error('Bootstrap guard snapshot cannot be kept on the new agent image: spawns stay refused until one passes', {
      key: pointer.key,
      imageId,
      reason: damaged,
    });
    return;
  }
  const result = await deps.validate(validationMounts(dir), imageId);
  if (!result.ok) {
    log.error('Bootstrap guard snapshot fails on the new agent image: spawns stay refused until one passes', {
      key: pointer.key,
      imageId,
      reason: result.reason,
    });
    return;
  }
  await writePointerFile(path.join(deps.root, deps.pointerFile), {
    ...pointer,
    imageId,
    since: new Date(deps.now()).toISOString(),
  });
  log.warn('Bootstrap guard snapshot kept on the new agent image after passing on it', { key: pointer.key, imageId });
}

function refused(reason: string, err: unknown): RefreshOutcome {
  const reasonText = err instanceof Error ? err.message : String(err);
  log.error('Bootstrap guard snapshot refresh failed: containers keep the previous snapshot', {
    reason,
    err: reasonText,
  });
  return { state: 'failed', key: null, reason: reasonText };
}

async function refreshLocked(reason: string): Promise<RefreshOutcome> {
  try {
    if (!checkoutPresent()) {
      if (readPointer()) await withFileLock(path.join(deps.root, 'refresh.lock'), keepCurrentOnNewImage, LOCK_OPTIONS);
      return { state: 'no-checkout' };
    }
    await fsp.mkdir(deps.root, { recursive: true });
    const outcome = await withFileLock(
      path.join(deps.root, 'refresh.lock'),
      async () => {
        let published: RefreshOutcome;
        try {
          published = await refreshForCurrentImage();
          // eslint-disable-next-line no-catch-all/no-catch-all -- refuses: the pointer does not move, the error is logged, and the caller reports the failure
        } catch (err) {
          published = refused(reason, err);
        }
        if (published.state === 'failed') await keepCurrentOnNewImage();
        return published;
      },
      LOCK_OPTIONS,
    );
    return outcome;
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuses: the pointer does not move, the error is logged, and the caller reports the failure
  } catch (err) {
    return refused(reason, err);
  }
}

/**
 * The read-only mounts a spawn gets for bootstrap: the published snapshot at /workspace/plugins/bootstrap and, while
 * the checkout exists, the checkout at /opt/nanoclaw/bootstrap-live. Refuses the spawn (the sweep retries) while no
 * usable snapshot validated on the current agent image is published; it never mounts the live checkout in its place.
 */
export async function bootstrapSnapshotMounts(): Promise<VolumeMount[]> {
  const pointer = readPointer();
  if (!pointer) {
    void refreshBootstrapSnapshot('spawn-miss');
    throw new Error(
      pointerFilePresent()
        ? `The bootstrap guard snapshot pointer ${path.join(deps.root, deps.pointerFile)} cannot be read: spawns are ` +
            'refused until a refresh publishes a snapshot over it.'
        : 'No validated bootstrap guard snapshot is published yet: one is being built and validated in the agent image, ' +
            'and this spawn will retry. If it persists, the host log says why the snapshot failed validation.',
    );
  }
  const dir = path.join(deps.root, pointer.key);
  const imageId = await deps.baseImageId();
  if (imageId !== pointer.imageId) {
    void refreshBootstrapSnapshot('image-changed');
    throw new Error(
      `The bootstrap guard snapshot was validated on agent image ${pointer.imageId.slice(0, 19)}, not the current ` +
        `${imageId ? imageId.slice(0, 19) : '(the image cannot be inspected)'}: it is being validated again, and this spawn will retry.`,
    );
  }
  const live = checkoutPresent();
  const liveProblem = live ? liveConfigProblem() : null;
  if (liveProblem) throw new Error(`${liveProblem}, so no spawn can mount the checkout's live config: fix that file.`);
  const problem = spawnProblem(pointer);
  if (problem) {
    throw new Error(
      `The published bootstrap guard snapshot ${problem}: remove that directory so the next refresh publishes it again.`,
    );
  }
  const mounts: VolumeMount[] = [
    {
      hostPath: dir,
      containerPath: BOOTSTRAP_CONTAINER_PATH,
      readonly: true,
      mustExist: true,
      validatedImage: imageId,
    },
  ];
  if (live) {
    mounts.push({
      hostPath: deps.checkout(),
      containerPath: BOOTSTRAP_LIVE_CONTAINER_PATH,
      readonly: true,
      mustExist: true,
    });
  }
  return mounts;
}

/**
 * The deploy gate's answer: publishes if needed, then passes only when the snapshot every container spawned after the
 * restart mounts was validated on the agent image it will spawn and the latest build did not fail. With a candidate
 * image (one the deploy built under another tag), the pointer it publishes is staged beside the live one, which the
 * running host keeps mounting until promoteBootstrapSnapshotCandidate.
 */
export async function bootstrapSnapshotGate(candidateImage?: string): Promise<{ ok: boolean; message: string }> {
  if (!candidateImage) return gateOnCurrentDeps();
  const live = deps;
  deps = {
    ...live,
    imageRef: candidateImage,
    baseImageId: () => live.inspectImageId(candidateImage),
    pointerFile: CANDIDATE_POINTER_FILE,
  };
  try {
    await fsp.mkdir(deps.root, { recursive: true });
    await withFileLock(path.join(deps.root, 'refresh.lock'), () => seedCandidatePointer(), LOCK_OPTIONS);
    return await gateOnCurrentDeps();
  } finally {
    deps = live;
  }
}

/**
 * The candidate starts as the live pointer, so a refresh treats it exactly as it would the live one on that image. One
 * already staged for this image ID stays, so a second gate on it validates only what moved since the first. A previous
 * pointer left by an earlier deploy goes, so a restore can only put back the one this deploy's promotion kept.
 */
async function seedCandidatePointer(): Promise<void> {
  await fsp.rm(path.join(deps.root, PREVIOUS_POINTER_FILE), { force: true });
  const imageId = await deps.baseImageId();
  if (imageId && readPointerFile(CANDIDATE_POINTER_FILE)?.imageId === imageId) return;
  const candidate = path.join(deps.root, CANDIDATE_POINTER_FILE);
  await fsp.rm(candidate, { force: true });
  const live = readPointerFile(POINTER_FILE);
  if (live) await writePointerFile(candidate, live);
}

/**
 * Makes the deploy's candidate image the spawn image and its staged pointer the live one, under the lock a refresh
 * holds, so no refresh runs between the retag and the pointer. The checks that take time come before the retag. The
 * pointer it replaces is kept for restoreBootstrapSnapshotPrevious.
 */
export async function promoteBootstrapSnapshotCandidate(
  candidateImage: string,
): Promise<{ ok: boolean; message: string }> {
  return withFileLock(
    path.join(deps.root, 'refresh.lock'),
    async () => {
      const candidate = readPointerFile(CANDIDATE_POINTER_FILE);
      if (!candidate) return { ok: false, message: 'no candidate snapshot pointer is staged' };
      const candidateId = await deps.inspectImageId(candidateImage);
      if (candidate.imageId !== candidateId) {
        return {
          ok: false,
          message: `the candidate snapshot passed on ${candidate.imageId}, but ${candidateImage} is ${candidateId ?? 'not inspectable'}`,
        };
      }
      const problem = await treeProblem(path.join(deps.root, candidate.key), candidate.digest);
      if (problem) return { ok: false, message: `the candidate snapshot ${problem}` };
      await deps.tagImage(candidateImage, deps.imageRef);
      const imageId = await deps.baseImageId();
      if (imageId !== candidateId) {
        return {
          ok: false,
          message: `${deps.imageRef} is ${imageId ?? 'not inspectable'} after the retag, not ${candidateId}`,
        };
      }
      const live = readPointerFile(POINTER_FILE);
      if (live) await writePointerFile(path.join(deps.root, PREVIOUS_POINTER_FILE), live);
      await fsp.rename(path.join(deps.root, CANDIDATE_POINTER_FILE), path.join(deps.root, POINTER_FILE));
      log.info('Bootstrap guard snapshot candidate promoted', {
        key: candidate.key,
        imageId,
        previous: live?.key ?? null,
      });
      return {
        ok: true,
        message: `${deps.imageRef} is ${imageId}, and snapshot ${candidate.key.slice(0, 12)} is live on it`,
      };
    },
    LOCK_OPTIONS,
  );
}

/** Puts back the pointer the last promotion replaced, for a deploy rolled back before its restart. */
export async function restoreBootstrapSnapshotPrevious(): Promise<{ ok: boolean; message: string }> {
  return withFileLock(
    path.join(deps.root, 'refresh.lock'),
    async () => {
      await fsp.rm(path.join(deps.root, CANDIDATE_POINTER_FILE), { force: true });
      const previous = readPointerFile(PREVIOUS_POINTER_FILE);
      if (!previous) return { ok: false, message: 'no previous snapshot pointer to restore' };
      await fsp.rename(path.join(deps.root, PREVIOUS_POINTER_FILE), path.join(deps.root, POINTER_FILE));
      log.warn('Bootstrap guard snapshot pointer restored after a rolled-back deploy', { key: previous.key });
      return { ok: true, message: `snapshot ${previous.key.slice(0, 12)} is live again on ${previous.imageId}` };
    },
    LOCK_OPTIONS,
  );
}

async function gateOnCurrentDeps(): Promise<{ ok: boolean; message: string }> {
  const outcome = await refreshBootstrapSnapshot('deploy');
  const pointer = readPointer();
  if (!pointer && pointerFilePresent()) {
    return { ok: false, message: `the snapshot pointer ${path.join(deps.root, deps.pointerFile)} cannot be read` };
  }
  if (outcome.state === 'no-checkout' && !pointer) {
    return { ok: false, message: `check could not run: no bootstrap checkout at ${deps.checkout()}` };
  }
  if (outcome.state === 'failed') return { ok: false, message: `snapshot failed validation: ${outcome.reason}` };
  const imageId = await deps.baseImageId();
  if (!pointer || pointer.imageId !== imageId) {
    return { ok: false, message: 'no snapshot is published for the current agent image' };
  }
  const problem = await treeProblem(path.join(deps.root, pointer.key), pointer.digest);
  if (problem) return { ok: false, message: `the published snapshot ${problem}` };
  const missing = outcome.state === 'no-checkout' ? `; the checkout at ${deps.checkout()} is missing` : '';
  return {
    ok: true,
    message: `snapshot ${pointer.key.slice(0, 12)} of ${pointer.commit.slice(0, 12)} passed in the agent image${missing}`,
  };
}
