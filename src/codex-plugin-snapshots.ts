/**
 * One read-only, `.git`-free Codex plugin cache per plugin repo and Codex version, built off the spawn path by a
 * throwaway container and linked, never copied, by each Codex home a session prepares. A repo with no current
 * snapshot falls back to the in-container `codex plugin add`.
 *
 * `<root>/<repo>/<key>/<marketplace>/<plugin>/<version>/` is one published snapshot; `<root>/<repo>/current.<codex
 * version>.json` names the key a spawn of that Codex version mounts. The key hashes the Codex version and a stat
 * signature of the repo tree without its `.git` directories (ignored files included: Codex copies them), so a
 * spawn reads one pointer and never walks a repo.
 */
import { createHash } from 'crypto';
import fs from 'fs';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';

import { readImageCodexVersion } from './agent-runner-image-check.js';
import { agentRunnerSourcePath } from './agent-runner-source.js';
import { CONTAINER_IMAGE, CONTAINER_INSTALL_LABEL, DATA_DIR } from './config.js';
import { runningContainerMountsAsync } from './container-mounts.js';
import { killContainerHard, RUNTIME_QUERY_TIMEOUT_MS, runRuntime } from './container-runtime.js';
import { log } from './log.js';
import type { VolumeMount } from './providers/provider-container-registry.js';

/** The runner's CODEX_PLUGIN_SNAPSHOT_ROOT; src/provider-surfaces.test.ts holds the two equal. */
export const CODEX_PLUGIN_SNAPSHOT_CONTAINER_ROOT = '/opt/nanoclaw/codex-plugin-snapshots';

/** A builder carries the install label but no session label, so a host that finds one at boot stops it, never adopts it. */
const BUILDER_NAME_PREFIX = 'nanoclaw-codex-plugin-snapshot-';
/** Runs from the boot snapshot of container/agent-runner/src, mounted at /app/src as for a session. */
export const CODEX_PLUGIN_SNAPSHOT_BUILDER_ENTRY = '/app/src/codex-plugin-snapshot-build.ts';
const SNAPSHOT_FORMAT = '1';
const KEY_PATTERN = /^[0-9a-f]{32}$/;
const CODEX_VERSION_PATTERN = /^[0-9A-Za-z._+-]+$/;
const POINTER_PATTERN = /^current\.([0-9A-Za-z._+-]+)\.json$/;
const BUILD_DIR = '.build';

/** Longer than any spawn takes from resolving its mounts to `docker run`, a gap no docker listing can see. */
export const SUPERSEDED_GRACE_MS = 30 * 60_000;
/** A failed build is retried after this or once the repo changes; a spawn miss inside it starts nothing. */
export const FAILED_BUILD_BACKOFF_MS = 30 * 60_000;
const BUILDER_TIMEOUT_BASE_MS = 2 * 60_000;
const BUILDER_TIMEOUT_PER_REPO_MS = 60_000;
const BUILDER_TIMEOUT_MAX_MS = 15 * 60_000;

export interface SnapshotBuilderJob {
  name: string;
  imageRef: string;
  repos: Array<{ name: string; hostDir: string; maskGit: boolean }>;
  /** Mounted read-write at /build; each repo's install lands in `<buildDir>/out/<repo>/plugins/cache`. */
  buildDir: string;
  /** An empty directory mounted read-only over each repo's `.git`, so Codex copies no history. */
  emptyDir: string;
  timeoutMs: number;
}

export type SnapshotBuildReport = Record<
  string,
  { registered: string[]; skipped: string[]; failed: string[]; errors: string[] }
>;

interface SnapshotPointer {
  codexVersion: string;
  key: string;
  /** Built and holding no Codex plugin: nothing is mounted, and a spawn does not ask for a build. */
  empty: boolean;
  since: string;
  /** Keys this pointer named before, and when it moved off each. */
  retired: Record<string, string>;
}

interface SnapshotDeps {
  root: string;
  pluginsDir: string;
  runBuilder: (job: SnapshotBuilderJob) => Promise<SnapshotBuildReport>;
  imageCodexVersion: (imageRef: string) => Promise<string | null>;
  /** Identifies the runner code the builder runs: a change to how plugins install must not keep serving old builds. */
  builderId: () => Promise<string>;
  runningMounts: () => Promise<string[] | null>;
  reapBuilders: () => Promise<void>;
  now: () => number;
}

function defaultDeps(): SnapshotDeps {
  return {
    root: path.join(DATA_DIR, 'codex-plugin-snapshots'),
    pluginsDir: path.join(os.homedir(), 'plugins'),
    runBuilder: runBuilderContainer,
    imageCodexVersion: (imageRef) => readImageCodexVersion(imageRef),
    builderId: () => runnerSourceDigest(agentRunnerSourcePath()),
    runningMounts: runningContainerMountsAsync,
    reapBuilders: reapBuilderContainers,
    now: Date.now,
  };
}

let deps: SnapshotDeps = defaultDeps();
const unlabeledImagesLogged = new Set<string>();
const failedBuilds = new Map<string, { key: string; at: number }>();
const missingRepoSince = new Map<string, number>();
let lane: Promise<void> | null = null;
let queued: { request: RefreshRequest; waiters: Array<() => void> } | null = null;
let builderSeq = 0;

export function _setCodexPluginSnapshotDepsForTesting(overrides: Partial<SnapshotDeps>): void {
  deps = { ...defaultDeps(), ...overrides };
  unlabeledImagesLogged.clear();
  failedBuilds.clear();
  missingRepoSince.clear();
}

export function codexPluginSnapshotKey(codexVersion: string, builderId: string, signature: string): string {
  return createHash('sha256')
    .update(`${SNAPSHOT_FORMAT}\0${codexVersion}\0${builderId}\0${signature}`)
    .digest('hex')
    .slice(0, 32);
}

const runnerDigests = new Map<string, Promise<string>>();

/** Content, not stat: the boot snapshot is a fresh copy each boot, so its mtimes change while its code does not. */
function runnerSourceDigest(dir: string): Promise<string> {
  let digest = runnerDigests.get(dir);
  if (!digest) {
    digest = (async () => {
      const hash = createHash('sha256');
      const walk = async (current: string, rel: string): Promise<void> => {
        const entries = (await fsp.readdir(current, { withFileTypes: true })).sort((a, b) =>
          a.name < b.name ? -1 : 1,
        );
        for (const entry of entries) {
          const full = path.join(current, entry.name);
          const relPath = rel ? `${rel}/${entry.name}` : entry.name;
          if (entry.isDirectory()) await walk(full, relPath);
          else if (entry.isFile())
            hash
              .update(`${relPath}\0`)
              .update(await fsp.readFile(full))
              .update('\0');
        }
      };
      await walk(dir, '');
      return hash.digest('hex');
    })();
    digest.catch(() => runnerDigests.delete(dir));
    runnerDigests.set(dir, digest);
  }
  return digest;
}

/** Asynchronous: walking every plugin repo takes seconds, which must not hold the host's event loop. */
export async function codexPluginRepoSignature(repoDir: string): Promise<string> {
  const hash = createHash('sha256');
  const walk = async (dir: string, rel: string): Promise<void> => {
    const entries = (await fsp.readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      const stat = await fsp.lstat(full);
      if (stat.isDirectory()) {
        // A directory's own size and mtime move whenever an entry comes and goes; its entries already say so.
        hash.update(`${relPath}\0dir\n`);
        await walk(full, relPath);
        continue;
      }
      const link = stat.isSymbolicLink() ? await fsp.readlink(full) : '';
      hash.update(`${relPath}\0${stat.mode}\0${stat.size}\0${stat.mtimeMs}\0${link}\n`);
    }
  };
  await walk(repoDir, '');
  return hash.digest('hex');
}

function failureId(repo: string, codexVersion: string): string {
  return `${repo}\0${codexVersion}`;
}

function pointerPath(repo: string, codexVersion: string): string {
  return path.join(deps.root, repo, `current.${codexVersion}.json`);
}

function readPointerFile(file: string): SnapshotPointer | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<SnapshotPointer>;
    if (typeof parsed.key !== 'string' || !KEY_PATTERN.test(parsed.key)) return null;
    return {
      codexVersion: String(parsed.codexVersion ?? ''),
      key: parsed.key,
      empty: parsed.empty === true,
      since: String(parsed.since ?? ''),
      retired: parsed.retired && typeof parsed.retired === 'object' ? parsed.retired : {},
    };
  } catch {
    return null;
  }
}

function isDirectory(p: string): boolean {
  try {
    return fs.lstatSync(p).isDirectory();
  } catch {
    return false;
  }
}

type SnapshotLookup = { kind: 'snapshot'; dir: string } | { kind: 'empty' } | { kind: 'miss' };

/** One pointer read and one stat, so a spawn never walks a repo. */
export function lookupCodexPluginSnapshot(repo: string, codexVersion: string): SnapshotLookup {
  const pointer = readPointerFile(pointerPath(repo, codexVersion));
  if (!pointer) return { kind: 'miss' };
  if (pointer.empty) return { kind: 'empty' };
  const dir = path.join(deps.root, repo, pointer.key);
  return isDirectory(dir) ? { kind: 'snapshot', dir } : { kind: 'miss' };
}

function validCodexVersion(codexVersion: string | null | undefined): codexVersion is string {
  return typeof codexVersion === 'string' && CODEX_VERSION_PATTERN.test(codexVersion);
}

function noteUnlabeledImage(imageRef: string): void {
  if (unlabeledImagesLogged.has(imageRef)) return;
  unlabeledImagesLogged.add(imageRef);
  log.warn('Codex plugin snapshots off for this image: it carries no nanoclaw.codexVersion label', {
    imageRef,
    effect: 'every Codex home on it copies its plugins with codex plugin add until the image is rebuilt',
  });
}

/**
 * The read-only snapshot mounts for the plugin repos a Codex container gets. A repo with no snapshot gets no mount
 * (its plugins install by CLI in the container) and a deduplicated build request, unless its last build failed
 * within the backoff.
 */
export function codexPluginSnapshotMounts(
  repos: readonly string[],
  spawn: { imageRef: string; codexVersion: string | null },
): VolumeMount[] {
  if (repos.length === 0) return [];
  if (!validCodexVersion(spawn.codexVersion)) {
    noteUnlabeledImage(spawn.imageRef);
    return [];
  }
  const mounts: VolumeMount[] = [];
  const misses: string[] = [];
  for (const repo of repos.filter(isPluginRepo)) {
    const found = lookupCodexPluginSnapshot(repo, spawn.codexVersion);
    if (found.kind === 'snapshot') {
      mounts.push({
        hostPath: found.dir,
        containerPath: `${CODEX_PLUGIN_SNAPSHOT_CONTAINER_ROOT}/${repo}`,
        readonly: true,
      });
      continue;
    }
    if (found.kind === 'empty') continue;
    const failed = failedBuilds.get(failureId(repo, spawn.codexVersion));
    if (failed && deps.now() - failed.at < FAILED_BUILD_BACKOFF_MS) continue;
    misses.push(repo);
  }
  if (misses.length > 0) void requestCodexPluginSnapshotRefresh({ reason: 'spawn-miss', repos: misses });
  return mounts;
}

interface RefreshRequest {
  /** The repos to check, or every repo under ~/plugins. */
  repos: Set<string> | 'all';
  reasons: Set<string>;
}

/**
 * Queues a check-and-build; requests made while one runs merge into a single next run, which first re-reads every
 * pointer, so a burst of spawn misses for one repo starts one builder. Never rejects.
 */
export function requestCodexPluginSnapshotRefresh(opts: { reason: string; repos?: readonly string[] }): Promise<void> {
  queued ??= { request: { repos: new Set(), reasons: new Set() }, waiters: [] };
  const existing = queued.request.repos;
  queued.request.repos = !opts.repos || existing === 'all' ? 'all' : new Set([...existing, ...opts.repos]);
  queued.request.reasons.add(opts.reason);
  const done = new Promise<void>((resolve) => queued!.waiters.push(resolve));
  lane ??= drainRefreshQueue();
  return done;
}

async function drainRefreshQueue(): Promise<void> {
  try {
    while (queued) {
      const { request, waiters } = queued;
      queued = null;
      try {
        await refreshOnce(request);
      } catch (err) {
        log.warn('Codex plugin snapshot refresh failed', {
          reasons: [...request.reasons],
          err: err instanceof Error ? err.message : String(err),
        });
      }
      for (const resolve of waiters) resolve();
    }
  } finally {
    lane = null;
  }
}

/**
 * A ~/plugins entry that can have a snapshot: a directory as the plugin mount sees it (through a symlink), and not
 * a dot entry such as the checkout's own `.git`, which no build could make a plugin of.
 */
function isPluginRepo(name: string): boolean {
  if (name.startsWith('.')) return false;
  try {
    return fs.statSync(path.join(deps.pluginsDir, name)).isDirectory();
  } catch {
    return false;
  }
}

async function listPluginRepos(): Promise<string[]> {
  try {
    return (await fsp.readdir(deps.pluginsDir)).filter(isPluginRepo);
  } catch {
    return [];
  }
}

/**
 * Builds only with the install's base image, never a group's own: a group image carries packages that group's
 * admin approved, and every group links and trusts the hooks of what the store publishes. A group image on another
 * Codex version therefore finds no snapshot and installs by CLI.
 */
async function refreshOnce(request: RefreshRequest): Promise<void> {
  // Builders carry this install's label and the lane runs one at a time, so one still running was left by a previous host.
  await deps.reapBuilders();
  await fsp.rm(path.join(deps.root, BUILD_DIR), { recursive: true, force: true });
  const codexVersion = await deps.imageCodexVersion(CONTAINER_IMAGE);
  if (!validCodexVersion(codexVersion)) {
    noteUnlabeledImage(CONTAINER_IMAGE);
  } else {
    const builderId = await deps.builderId();
    const repos = request.repos === 'all' ? await listPluginRepos() : [...request.repos];
    const due: Array<{ repo: string; hostDir: string; key: string }> = [];
    for (const repo of repos) {
      if (!isPluginRepo(repo)) continue;
      const hostDir = path.join(deps.pluginsDir, repo);
      const key = codexPluginSnapshotKey(codexVersion, builderId, await codexPluginRepoSignature(hostDir));
      const pointer = readPointerFile(pointerPath(repo, codexVersion));
      if (pointer?.key === key && (pointer.empty || isDirectory(path.join(deps.root, repo, key)))) continue;
      const failed = failedBuilds.get(failureId(repo, codexVersion));
      if (failed?.key === key && deps.now() - failed.at < FAILED_BUILD_BACKOFF_MS) continue;
      due.push({ repo, hostDir, key });
    }
    if (due.length > 0) await buildAndPublish(CONTAINER_IMAGE, codexVersion, due, [...request.reasons]);
  }
  await pruneCodexPluginSnapshots();
}

async function buildAndPublish(
  imageRef: string,
  codexVersion: string,
  due: Array<{ repo: string; hostDir: string; key: string }>,
  reasons: string[],
): Promise<void> {
  const stamp = `${new Date(deps.now()).toISOString().replace(/[-:.]/g, '')}-${process.pid}-${++builderSeq}`;
  const buildDir = path.join(deps.root, BUILD_DIR, stamp);
  const emptyDir = path.join(deps.root, BUILD_DIR, `${stamp}.empty`);
  await fsp.mkdir(path.join(buildDir, 'out'), { recursive: true });
  await fsp.mkdir(emptyDir, { recursive: true });
  const fail = (repo: string, key: string, why: string) => {
    failedBuilds.set(failureId(repo, codexVersion), { key, at: deps.now() });
    log.warn('Codex plugin snapshot not built; its sessions install the plugins by CLI', { repo, codexVersion, why });
  };
  try {
    let report: SnapshotBuildReport;
    try {
      report = await deps.runBuilder({
        name: `${BUILDER_NAME_PREFIX}${stamp}`.replace(/[^a-zA-Z0-9_.-]/g, '-'),
        imageRef,
        repos: due.map(({ repo, hostDir }) => ({
          name: repo,
          hostDir,
          maskGit: isDirectory(path.join(hostDir, '.git')),
        })),
        buildDir,
        emptyDir,
        timeoutMs: Math.min(BUILDER_TIMEOUT_MAX_MS, BUILDER_TIMEOUT_BASE_MS + due.length * BUILDER_TIMEOUT_PER_REPO_MS),
      });
    } catch (err) {
      for (const { repo, key } of due)
        fail(repo, key, `builder failed: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    for (const { repo, key } of due) {
      const result = report[repo];
      if (!result) {
        fail(repo, key, 'the builder reported nothing for it');
        continue;
      }
      if (result.errors.length > 0) {
        log.warn('Codex plugin snapshot build reported errors', { repo, codexVersion, errors: result.errors });
      }
      if (result.registered.length === 0) {
        if (result.failed.length > 0) fail(repo, key, result.errors.join('; '));
        else await writePointer(repo, codexVersion, key, true);
        continue;
      }
      try {
        const cache = await plainBuildOutput(buildDir, ['out', repo, 'plugins', 'cache']);
        await removeGitEntries(cache);
        await publishSnapshot(repo, key, cache);
        await writePointer(repo, codexVersion, key, false);
        failedBuilds.delete(failureId(repo, codexVersion));
        log.info('Codex plugin snapshot published', { repo, codexVersion, key, reasons, plugins: result.registered });
      } catch (err) {
        fail(repo, key, `publish failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } finally {
    await fsp.rm(buildDir, { recursive: true, force: true });
    await fsp.rm(emptyDir, { recursive: true, force: true });
  }
}

/**
 * The builder's cache directory, refused unless every component of its path and everything under it is a plain
 * directory or file: `codex plugin add` writes no symlink, and the host deletes and renames inside this tree.
 */
async function plainBuildOutput(buildDir: string, parts: string[]): Promise<string> {
  let current = buildDir;
  for (const part of parts) {
    current = path.join(current, part);
    const stat = await fsp.lstat(current);
    if (!stat.isDirectory()) throw new Error(`builder output ${current} is not a plain directory`);
  }
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (!entry.isFile())
        throw new Error(`builder output holds ${full}, which is neither a file nor a directory`);
    }
  };
  await walk(current);
  return current;
}

async function removeGitEntries(root: string): Promise<void> {
  for (const entry of await fsp.readdir(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.name === '.git') await fsp.rm(full, { recursive: true, force: true });
    else if (entry.isDirectory()) await removeGitEntries(full);
  }
}

/** A rename on the store's own filesystem; an existing key is never replaced, since a container may mount it. */
async function publishSnapshot(repo: string, key: string, cache: string): Promise<void> {
  const target = path.join(deps.root, repo, key);
  await fsp.mkdir(path.dirname(target), { recursive: true });
  if (isDirectory(target)) return;
  await fsp.rename(cache, target);
}

async function writePointer(repo: string, codexVersion: string, key: string, empty: boolean): Promise<void> {
  const file = pointerPath(repo, codexVersion);
  const previous = readPointerFile(file);
  const nowIso = new Date(deps.now()).toISOString();
  const retired: Record<string, string> = {};
  for (const [oldKey, at] of Object.entries(previous?.retired ?? {})) {
    if (oldKey !== key && isDirectory(path.join(deps.root, repo, oldKey))) retired[oldKey] = at;
  }
  if (previous && !previous.empty && previous.key !== key) retired[previous.key] = nowIso;
  const pointer: SnapshotPointer = { codexVersion, key, empty, since: nowIso, retired };
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(`${file}.tmp`, `${JSON.stringify(pointer, null, 2)}\n`);
  await fsp.rename(`${file}.tmp`, file);
}

/**
 * Removes a snapshot only when no pointer names it, no running container mounts it, and it was superseded longer
 * than SUPERSEDED_GRACE_MS ago: a spawn that resolved it may not have reached `docker run` yet, and pruning in
 * that gap makes Docker recreate the source as an empty root-owned directory. Prunes nothing when docker cannot be
 * listed. A repo gone from ~/plugins starts its grace when this process first sees it gone.
 */
export async function pruneCodexPluginSnapshots(): Promise<string[]> {
  let repos: string[];
  try {
    repos = (await fsp.readdir(deps.root)).filter((name) => name !== BUILD_DIR);
  } catch {
    return [];
  }
  const mounted = await deps.runningMounts();
  if (mounted === null) {
    log.warn('Codex plugin snapshot prune skipped: running container mounts could not be listed');
    return [];
  }
  const present = new Set(await listPluginRepos());
  const now = deps.now();
  const removed: string[] = [];
  for (const repo of repos) {
    const repoDir = path.join(deps.root, repo);
    let entries: string[];
    try {
      entries = await fsp.readdir(repoDir);
    } catch {
      continue;
    }
    const pointers = entries
      .filter((name) => POINTER_PATTERN.test(name))
      .map((name) => readPointerFile(path.join(repoDir, name)))
      .filter((pointer): pointer is SnapshotPointer => pointer !== null);
    const current = new Set(pointers.filter((pointer) => !pointer.empty).map((pointer) => pointer.key));
    const retiredAt = new Map<string, number>();
    for (const pointer of pointers) {
      for (const [key, at] of Object.entries(pointer.retired)) retiredAt.set(key, Date.parse(at));
    }
    let goneSince: number | undefined;
    if (present.has(repo)) missingRepoSince.delete(repo);
    else {
      goneSince = missingRepoSince.get(repo) ?? now;
      missingRepoSince.set(repo, goneSince);
    }
    for (const key of entries.filter((name) => KEY_PATTERN.test(name))) {
      const keyDir = path.join(repoDir, key);
      if (mounted.some((source) => source === keyDir || source.startsWith(`${keyDir}/`))) continue;
      let since: number;
      if (current.has(key)) {
        if (goneSince === undefined) continue;
        since = goneSince;
      } else {
        since = retiredAt.get(key) ?? (await fsp.stat(keyDir)).mtimeMs;
      }
      if (now - since < SUPERSEDED_GRACE_MS) continue;
      await fsp.rm(keyDir, { recursive: true, force: true });
      removed.push(keyDir);
    }
    if (goneSince !== undefined && now - goneSince >= SUPERSEDED_GRACE_MS) {
      const left = (await fsp.readdir(repoDir)).filter((name) => KEY_PATTERN.test(name));
      if (left.length === 0) {
        await fsp.rm(repoDir, { recursive: true, force: true });
        missingRepoSince.delete(repo);
      }
    }
  }
  if (removed.length > 0) log.info('Codex plugin snapshots pruned', { removed });
  return removed;
}

function parseBuildReport(stdout: string): SnapshotBuildReport {
  const line = stdout.trim().split('\n').at(-1) ?? '';
  const parsed = JSON.parse(line) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('builder printed no report');
  return parsed as SnapshotBuildReport;
}

/** `timeout` runs inside the container, so a builder whose host died still stops. */
async function runBuilderContainer(job: SnapshotBuilderJob): Promise<SnapshotBuildReport> {
  const uid = process.getuid?.() ?? 1000;
  const gid = process.getgid?.() ?? 1000;
  const args = [
    'run',
    '--rm',
    '--name',
    job.name,
    '--label',
    CONTAINER_INSTALL_LABEL,
    '--network',
    'none',
    '--user',
    `${uid}:${gid}`,
    '--memory',
    '1g',
    '--memory-swap',
    '1g',
    '--cpus',
    '1',
    '--pids-limit',
    '512',
    '-e',
    'HOME=/build',
    '--entrypoint',
    'timeout',
    '-v',
    `${agentRunnerSourcePath()}:/app/src:ro`,
    '-v',
    `${job.buildDir}:/build`,
  ];
  for (const repo of job.repos) {
    args.push('-v', `${repo.hostDir}:/workspace/plugins/${repo.name}:ro`);
    if (repo.maskGit) args.push('-v', `${job.emptyDir}:/workspace/plugins/${repo.name}/.git:ro`);
  }
  const seconds = String(Math.ceil(job.timeoutMs / 1000));
  args.push(
    job.imageRef,
    '-s',
    'KILL',
    seconds,
    'bun',
    CODEX_PLUGIN_SNAPSHOT_BUILDER_ENTRY,
    '/workspace/plugins',
    '/build/out',
  );
  args.push(...job.repos.map((repo) => repo.name));
  try {
    return parseBuildReport(await runRuntime(args, job.timeoutMs + RUNTIME_QUERY_TIMEOUT_MS));
  } catch (err) {
    await killContainerHard(job.name).catch(() => undefined);
    throw err;
  }
}

async function reapBuilderContainers(): Promise<void> {
  let names: string[];
  try {
    names = (
      await runRuntime(
        [
          'ps',
          '--filter',
          `label=${CONTAINER_INSTALL_LABEL}`,
          '--filter',
          `name=${BUILDER_NAME_PREFIX}`,
          '--format',
          '{{.Names}}',
        ],
        RUNTIME_QUERY_TIMEOUT_MS,
      )
    )
      .split('\n')
      .map((name) => name.trim())
      .filter((name) => name.startsWith(BUILDER_NAME_PREFIX));
  } catch {
    return;
  }
  for (const name of names) {
    await killContainerHard(name).catch(() => undefined);
    log.warn('Killed a Codex plugin snapshot builder left by a previous host', { name });
  }
}
