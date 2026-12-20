/**
 * Hourly `git pull --ff-only` of each `~/plugins/<name>`, `npm ci --ignore-scripts` for each existing install whose
 * lockfile it changed, a refresh of the derived Codex surfaces, an install into each host Codex home of every Bootstrap
 * plugin a container would register and trust for its hooks once verified against canonical main, `claude plugin
 * update` of each host install behind its checkout, and a `PLUGIN_UPDATE_NOTIFY_JID` note if any advanced, started
 * failing, or recovered. `ncl plugins update` and Discord's /update-plugins run the same runner on demand.
 */
import { execFile } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { promisify } from 'util';

import { isWorkgroupCodexLogin } from './codex-accounts.js';
import { currentBootstrapSnapshotDir, refreshBootstrapSnapshot } from './bootstrap-snapshot.js';
import { requestCodexPluginSnapshotRefresh } from './codex-plugin-snapshots.js';
import {
  type PluginCacheStagingSweep,
  sweepCodexPluginCacheStaging,
  syncCodexLocalMarketplacePluginCache,
  syncCodexSubagents,
} from './codex-sync.js';
import { refreshMaterializedCodexSkills } from './codex-skill-materialize.js';
import { getDeliveryAdapter } from './delivery.js';
import { vendorDesignArtifactLoop } from './design-artifact-loop-vendor.js';
import { planCodexPluginRegistration } from './codex-plugin-plan.js';
import { withFileLock } from './file-lock.js';
import { onHostShutdown, onHostStart } from './host-lifecycle.js';
import { isPathInside } from './inbox-safety.js';
import { log } from './log.js';
import { syncOpenCodeSubagents } from './opencode-sync.js';
import { splitExcludedPlugins } from './plugin-exclusions.js';

const execFileAsync = promisify(execFile);

/**
 * The updater's one way to start a process, change a file or call a mutating module. It checks for shutdown at the
 * moment of launch, after every await before it, so a shutdown that lands mid-run never starts another step.
 */
function launch<T>(signal: AbortSignal | undefined, step: () => T): T {
  signal?.throwIfAborted();
  return step();
}

const INTERVAL_MS = 60 * 60 * 1000;
const STARTUP_DELAY_MS = 5 * 60 * 1000; // let the host settle after boot
const GIT_PULL_TIMEOUT_MS = 30_000;
const SHUTTING_DOWN = 'host shutting down; rerun after restart';
const CODEX_MARKETPLACE_UPGRADE_TIMEOUT_MS = 60_000;
const HOOK_SET = fileURLToPath(
  new URL('../container/skills/pr-review-loop/scripts/codex-hook-set.mjs', import.meta.url),
);
const HOOK_TRUST = 'Codex hook trust';
const PLUGIN_CHECKS = 'Codex Bootstrap plugin checks';
const PLUGIN_INSTALL = 'Codex plugin install';
const CLAUDE_PLUGIN_TIMEOUT_MS = 60_000;
const NPM_CI_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_NOTIFY_TIMEOUT_MS = 60_000;
const NPM_LOCKFILE = 'package-lock.json';
const NPM_SHRINKWRAP = 'npm-shrinkwrap.json';
const NPM_REGISTRY_HOST = 'registry.npmjs.org';
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

interface LockEntry {
  resolved?: unknown;
  version?: unknown;
  integrity?: unknown;
  inBundle?: unknown;
  bundleDependencies?: unknown;
  bundledDependencies?: unknown;
}

/** One row of `claude plugin list --json`. `readFromFolder` exists only for a directory marketplace. */
interface ClaudePluginEntry {
  id: string;
  scope?: string;
  version?: string;
  readFromFolder?: string;
  folderVersion?: string;
}

// The hourly refresh would repeat the missing-codex-binary line forever; log it once per process.
let codexBinaryMissingLogged = false;
let claudeBinaryMissingLogged = false;

export interface PluginUpdaterDeps {
  /** Called with `PLUGIN_UPDATE_NOTIFY_JID` (channel-qualified platform id) and the text when plugins updated, started failing, or recovered. */
  notify?: (platformId: string, text: string) => Promise<void>;
  /** How long one notice may take before it counts as undelivered (default 60s). */
  notifyTimeoutMs?: number;
  /** The host's shutdown signal, aborted before any shutdown callback runs; stops the updater as it fires. */
  hostSignal?: AbortSignal;
  /** Reports whether the container guard core still loads, as one more row of each run. */
  probeGuardCore?: (pluginsRoot: string, signal?: AbortSignal) => Promise<UpdateResult[]>;
}

export interface UpdateResult {
  plugin: string;
  changed: boolean | null;
  error?: string;
  /** The checkout's new HEAD, on a repo row whose pull moved it. */
  sha?: string;
  /** The hooks this run trusted, on a hook trust row. */
  granted?: string[];
}

export interface CodexSurfaceRefreshResult {
  subagents?: ReturnType<typeof syncCodexSubagents>;
  opencodeSubagents?: ReturnType<typeof syncOpenCodeSubagents>;
  marketplaceUpgrade?: {
    changed: boolean;
    output?: string;
    error?: string;
  };
  localPluginCache?: Awaited<ReturnType<typeof syncCodexLocalMarketplacePluginCache>>;
  /** Every step that failed, so the run reports it. */
  errors: string[];
}

async function gitHead(pluginPath: string, signal: AbortSignal | undefined): Promise<string> {
  const { stdout } = await launch(signal, () =>
    execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: pluginPath, timeout: GIT_PULL_TIMEOUT_MS, encoding: 'utf-8' }),
  );
  return stdout.trim();
}

// The daemon runs under `onecli run`: through its gateway proxy a private plugin's pull fails with
// "Authentication failed", while the same pull bypassing the proxy succeeds.
function pullEnv(): NodeJS.ProcessEnv {
  const { HTTPS_PROXY: _a, https_proxy: _b, HTTP_PROXY: _c, http_proxy: _d, ...env } = process.env;
  return env;
}

/** A repo's row, and whether its pull succeeded: a dependency failure fails the row but leaves the checkout current. */
interface RepoOutcome {
  row: UpdateResult;
  pulled: boolean;
}

async function updatePlugin(pluginPath: string, name: string, signal: AbortSignal | undefined): Promise<RepoOutcome> {
  try {
    const before = await gitHead(pluginPath, signal);
    const { stdout } = await launch(signal, () =>
      execFileAsync('git', ['pull', '--ff-only'], {
        cwd: pluginPath,
        env: pullEnv(),
        timeout: GIT_PULL_TIMEOUT_MS,
        encoding: 'utf-8',
      }),
    );
    const after = await gitHead(pluginPath, signal);
    const moved = before !== after;
    if (moved) log.info('Plugin updated', { plugin: name, output: stdout.trim() });
    const failed = moved ? await installChangedLockfiles(pluginPath, name, before, after, signal) : new Map();
    const errors = [...failed.values()];
    const row: UpdateResult = moved ? { plugin: name, changed: true, sha: after } : { plugin: name, changed: false };
    return { row: errors.length ? { ...row, error: errors.join('\n') } : row, pulled: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn('Plugin update failed', { plugin: name, err: msg });
    return { row: { plugin: name, changed: false, error: msg }, pulled: false };
  }
}

async function installChangedLockfiles(
  pluginPath: string,
  name: string,
  from: string,
  to: string,
  signal: AbortSignal | undefined,
): Promise<Map<string, string>> {
  /** Failure line by lockfile directory; the empty key is the diff itself. */
  const failed = new Map<string, string>();
  let lockfiles: string[];
  try {
    const { stdout } = await launch(signal, () =>
      execFileAsync(
        'git',
        ['diff', '--name-only', '-z', '--diff-filter=d', `${from}..${to}`, '--', `:(glob)**/${NPM_LOCKFILE}`],
        { cwd: pluginPath, timeout: GIT_PULL_TIMEOUT_MS, encoding: 'utf-8' },
      ),
    );
    lockfiles = stdout.split('\0').filter(Boolean);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn('Plugin lockfile diff failed; skipping dependency install', { plugin: name, err: msg });
    return new Map([['', 'error: lockfile diff failed, no dependency install ran: ' + failureReason(msg)]]);
  }

  for (const lockfile of lockfiles) {
    const dir = path.dirname(lockfile);
    const cwd = path.join(pluginPath, dir);
    const args = ['ci', '--ignore-scripts', '--prefix', cwd];
    const command = ['npm', ...args].join(' ');
    try {
      if (!(await hasHostMadeInstall(pluginPath, dir, to, signal))) {
        log.info('Plugin lockfile changed; no existing install to refresh', { plugin: name, dir });
        continue;
      }
      const refusal = lockfileRefusal(cwd);
      if (refusal) {
        log.warn('Plugin dependency install refused', { plugin: name, dir, command, reason: refusal });
        failed.set(dir, `error: dependency install refused in ${dir}: ${refusal}`);
        continue;
      }
      await launch(signal, () => execFileAsync('npm', args, { cwd, timeout: NPM_CI_TIMEOUT_MS, encoding: 'utf-8' }));
      log.info('Plugin dependencies installed', { plugin: name, dir, command });
    } catch (err) {
      if (signal?.aborted) {
        log.warn('Plugin dependency install not started: host shutting down', { plugin: name, dir });
        return failed;
      }
      const msg = err instanceof Error ? err.message : String(err);
      log.warn('Plugin dependency install failed', { plugin: name, dir, command, err: msg });
      failed.set(dir, `error: dependency install failed in ${dir}: ${failureReason(msg)}`);
    }
  }
  return failed;
}

async function hasHostMadeInstall(
  pluginPath: string,
  dir: string,
  rev: string,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const nodeModules = path.join(dir, 'node_modules');
  if (!fs.lstatSync(path.join(pluginPath, nodeModules), { throwIfNoEntry: false })?.isDirectory()) return false;
  const { stdout } = await launch(signal, () =>
    execFileAsync('git', ['ls-tree', '--name-only', rev, '--', `:(literal)${nodeModules}`], {
      cwd: pluginPath,
      timeout: GIT_PULL_TIMEOUT_MS,
      encoding: 'utf-8',
    }),
  );
  return stdout.trim() === '';
}

function lockfileRefusal(dir: string): string | null {
  if (fs.existsSync(path.join(dir, NPM_SHRINKWRAP)))
    return `${NPM_SHRINKWRAP} present; npm would install from it instead`;
  let lock: { lockfileVersion?: unknown; packages?: Record<string, LockEntry> };
  try {
    lock = JSON.parse(fs.readFileSync(path.join(dir, NPM_LOCKFILE), 'utf-8'));
  } catch (err) {
    return `unreadable lockfile: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (typeof lock.lockfileVersion !== 'number' || lock.lockfileVersion < 2 || !lock.packages) {
    return 'lockfile predates lockfileVersion 2';
  }
  const nonRegistry = Object.entries(lock.packages)
    .filter(([key, entry]) => key !== '' && (!key.startsWith('node_modules/') || !fromRegistry(entry)))
    .map(([key]) => key);
  return nonRegistry.length > 0
    ? `linked, workspace or non-registry packages (npm runs a git dependency's prepare despite --ignore-scripts, and cleans linked directories): ${nonRegistry.join(', ')}`
    : null;
}

function fromRegistry(entry: LockEntry): boolean {
  if (entry.resolved === undefined) return typeof entry.version === 'string' && SEMVER.test(entry.version);
  if (typeof entry.resolved !== 'string' || !URL.canParse(entry.resolved)) return false;
  const url = new URL(entry.resolved);
  return url.protocol === 'https:' && url.host === NPM_REGISTRY_HOST;
}

/** Pull every `~/plugins/<name>`; no notification side effect. */
export async function runPluginUpdates(signal?: AbortSignal): Promise<UpdateResult[]> {
  const pluginsRoot = path.join(os.homedir(), 'plugins');
  if (!fs.existsSync(pluginsRoot)) {
    log.debug('Plugin updater: ~/plugins missing, skipping');
    return [];
  }

  let entries: string[];
  try {
    entries = fs.readdirSync(pluginsRoot);
  } catch (err) {
    log.warn('Plugin updater: failed to read ~/plugins', { err });
    return [];
  }

  const repos = entries.filter((name) => {
    const p = path.join(pluginsRoot, name);
    try {
      return fs.statSync(p).isDirectory() && fs.existsSync(path.join(p, '.git'));
    } catch {
      return false;
    }
  });

  if (repos.length === 0) return [];

  log.info('Plugin updater: scanning', { count: repos.length });
  const outcomes = await Promise.all(repos.map((name) => updatePlugin(path.join(pluginsRoot, name), name, signal)));
  const rows: UpdateResult[] = outcomes.map((o) => o.row);
  const changed = rows.filter((r) => r.changed).map((r) => r.plugin);
  if (signal?.aborted) return rows;
  if (changed.length > 0) {
    const { errors } = await refreshCodexPluginSurfaces(signal);
    rows.push({ plugin: CODEX_SURFACES, changed: false, ...(errors.length ? { error: errors.join('\n') } : {}) });
  }
  if (signal?.aborted) return rows;
  if (outcomes.some((o) => o.row.plugin === 'bootstrap' && o.pulled))
    rows.push(...(await refreshCodexHookTrust(signal)));
  if (signal?.aborted) return rows;
  rows.push(await sweepPluginCacheStaging(signal));
  if (signal?.aborted) return rows;
  // Not awaited: the snapshot lane builds in a container and reports its own failures; the sweep rebuilds it.
  if (changed.length > 0)
    void launch(signal, () => requestCodexPluginSnapshotRefresh({ reason: 'plugin-update', repos: changed }));
  if (changed.includes('design-artifact-loop')) rows.push(vendorDesignArtifactLoopIfPresent(signal));
  if (signal?.aborted) return rows;
  return [...rows, ...(await updateHostPlugins(pluginsRoot, signal))];
}

const CODEX_SURFACES = 'Codex plugin surfaces';
const STAGING_SWEEP = 'Codex plugin cache staging';

// Hook discovery starts a short-lived app-server per Codex home, and one stopped mid-install leaves staging behind.
async function sweepPluginCacheStaging(signal: AbortSignal | undefined): Promise<UpdateResult> {
  try {
    const sweep = await launch(signal, () => sweepCodexPluginCacheStaging(undefined, signal));
    reportPluginCacheStaging(sweep);
    return {
      plugin: STAGING_SWEEP,
      changed: false,
      ...(sweep.errors.length ? { error: sweep.errors.join('\n') } : {}),
    };
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: the failure becomes this run's failing row, nothing more is removed, the next run sweeps again
  } catch (err) {
    log.warn('Codex plugin cache staging sweep failed', { err });
    return { plugin: STAGING_SWEEP, changed: false, error: err instanceof Error ? err.message : String(err) };
  }
}

const BOOTSTRAP_ORIGIN = 'https://github.com/davekim917/bootstrap.git';

interface BootstrapPlugin {
  id: string;
  name: string;
  directory: string;
}

interface ListedBootstrapPlugin extends BootstrapPlugin {
  enabled: boolean;
  /** The home's config.toml sets `enabled = false` for it: a person turned it off. */
  disabled: boolean;
}

/**
 * The Bootstrap plugins a container's Codex would register, keyed by directory relative to the checkout. The host
 * has no per-group exclusions, so it plans with none, as a plugin snapshot build does.
 */
function plannedBootstrapPlugins(pluginsRoot: string, repo: string) {
  const wanted = new Map<string, string>();
  const errors: Problem[] = [];
  for (const plan of planCodexPluginRegistration(pluginsRoot, splitExcludedPlugins([]))) {
    if ((plan.repoName ?? plan.name) !== path.basename(repo)) continue;
    if (plan.action === 'invalid')
      errors.push({ subject: plan.name, kind: 'unreadable manifest', detail: plan.name + ': ' + plan.reason });
    else if (plan.action === 'register' && plan.pluginDir && plan.entryName)
      wanted.set(path.relative(repo, plan.pluginDir), plan.entryName);
  }
  return { wanted, errors };
}

interface Problem {
  subject: string;
  kind: string;
  detail: string;
}

/**
 * A row error whose first line names every subject and what failed, sorted: a notice compares that line, so any change
 * to the set is reported, while the detail lines below it may change freely.
 */
function problemsError(heading: string, problems: Problem[]): string | undefined {
  if (!problems.length) return undefined;
  const summary = problems.map((p) => p.subject + ' (' + p.kind + ')').sort();
  return [heading + ': ' + summary.join(', '), ...problems.map((p) => p.detail)].join('\n');
}

type TreeManifest = Map<string, string>;

/** Every installed package must be pinned by its own sha512 digest; a bundled one has none of its own. */
function unpinnedPackages(lockfile: string): string | null {
  const packages = (JSON.parse(lockfile) as { packages?: Record<string, LockEntry> }).packages ?? {};
  const unpinned = Object.entries(packages)
    .filter(([key]) => key.startsWith('node_modules/'))
    .filter(
      ([, entry]) =>
        entry.inBundle !== undefined ||
        !String(entry.integrity ?? '')
          .split(/\s+/)
          .some((t) => /^sha512-[A-Za-z0-9+/]+={0,2}$/.test(t)),
    )
    .map(([key]) => key);
  const bundling = Object.entries(packages)
    .filter(([, entry]) => entry.bundleDependencies !== undefined || entry.bundledDependencies !== undefined)
    .map(([key]) => key || '(root)');
  const problems = [
    ...(unpinned.length ? ['packages without their own sha512 integrity: ' + unpinned.join(', ')] : []),
    ...(bundling.length ? ['packages that bundle dependencies: ' + bundling.join(', ')] : []),
  ];
  return problems.length ? problems.join('; ') : null;
}

/** Every entry under root, never descending into a directory `prune` names. */
function walkTree(root: string, prune: (full: string) => boolean): Array<{ full: string; entry: fs.Dirent }> {
  const found: Array<{ full: string; entry: fs.Dirent }> = [];
  const pending = [root];
  while (pending.length) {
    const dir = pending.pop()!;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (prune(full)) continue;
      found.push({ full, entry });
      if (entry.isDirectory()) pending.push(full);
    }
  }
  return found;
}

function treeManifest(root: string): TreeManifest {
  const tree: TreeManifest = new Map();
  for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
    const full = path.join(entry.parentPath, entry.name);
    const rel = path.relative(root, full);
    if (entry.isDirectory()) tree.set(rel, 'dir');
    else if (entry.isSymbolicLink()) tree.set(rel, 'link:' + fs.readlinkSync(full));
    else if (entry.isFile()) tree.set(rel, 'file:' + createHash('sha256').update(fs.readFileSync(full)).digest('hex'));
    else tree.set(rel, 'other');
  }
  return tree;
}

function firstDifference(a: TreeManifest, b: TreeManifest, mayLackLinks = false): string | null {
  for (const [rel, kind] of a) if (b.get(rel) !== kind) return rel;
  for (const [rel, kind] of b) if (!a.has(rel) && !(mayLackLinks && kind.startsWith('link:'))) return rel;
  return null;
}

/**
 * The tree `npm ci --ignore-scripts` makes from this package.json and lockfile in a scratch directory. npm checks each
 * tarball against the lockfile's integrity hash, so an install byte-identical to it holds only what the lockfile pins.
 */
async function lockfileInstallTree(
  packageJson: string,
  lockfile: string,
  signal: AbortSignal | undefined,
): Promise<TreeManifest> {
  const scratch = launch(signal, () => fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-lockfile-install-')));
  try {
    launch(signal, () => fs.writeFileSync(path.join(scratch, 'package.json'), packageJson));
    launch(signal, () => fs.writeFileSync(path.join(scratch, NPM_LOCKFILE), lockfile));
    const refusal = lockfileRefusal(scratch) ?? unpinnedPackages(lockfile);
    if (refusal) throw new Error('Bootstrap dependency install refused: ' + refusal);
    await launch(signal, () =>
      execFileAsync('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline'], {
        cwd: scratch,
        timeout: NPM_CI_TIMEOUT_MS,
      }),
    );
    const modules = path.join(scratch, 'node_modules');
    return fs.existsSync(modules) ? treeManifest(modules) : new Map();
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

async function bootstrapVerifier(
  repo: string,
  sha: string,
  plugins: BootstrapPlugin[],
  installing: Set<string>,
  signal: AbortSignal | undefined,
) {
  const git = async (...args: string[]) =>
    (
      await launch(signal, () =>
        execFileAsync('git', ['--no-replace-objects', ...args], { cwd: repo, timeout: GIT_PULL_TIMEOUT_MS }),
      )
    ).stdout;
  const manifest = '.agents/plugins/marketplace.json';
  // Every plugin's canonical tree is read, so every installed cache can be compared with it. The checkout itself is
  // walked only for hook plugins, which gain trust, and for plugins this tick installs, which gain a place.
  const allDirs = new Set<string>();
  const hookedDirs = new Set<string>();
  for (const directory of new Set(plugins.map((p) => p.directory))) {
    allDirs.add(directory);
    if (!/^plugins\/[\w.-]+$/.test(directory)) throw new Error('Unexpected Bootstrap plugin directory: ' + directory);
    const config = JSON.parse(await git('show', sha + ':' + directory + '/.codex-plugin/plugin.json'));
    if (
      config.hooks != null ||
      (await git('ls-tree', '--name-only', sha, '--', directory + '/hooks/hooks.json')).trim()
    )
      hookedDirs.add(directory);
  }
  const dirs = new Set([...hookedDirs, ...installing]);
  const tree = await git('ls-tree', '-rz', sha, '--', manifest, ...allDirs);
  const files = new Map<string, string>();
  for (const row of tree.split('\0').filter(Boolean)) {
    const match = /^100(?:644|755) blob ([a-f0-9]{40})\t(.+)$/s.exec(row);
    if (!match) throw new Error('Unsupported Bootstrap tree entry: ' + row);
    files.set(match[2], match[1]);
  }
  if (!files.has(manifest)) throw new Error('Missing canonical Bootstrap marketplace');
  // Python writes __pycache__/*.pyc beside any module it imports without -B, and rebuilds it on the next import.
  // Left in place it would stop every refresh or ride it into the trusted Codex cache, so it is removed once,
  // before the refresh; verify() stays side-effect free and still refuses one that appears during the copy.
  async function clearIgnoredBytecode() {
    for (const directory of allDirs) {
      if (blocked.has(directory)) continue;
      for (const { full, entry } of walkTree(path.join(repo, directory), inRepoInstall)) {
        const file = path.relative(repo, full);
        if (entry.isFile() && !files.has(file) && (await ignoredBytecode(file))) launch(signal, () => fs.rmSync(full));
      }
    }
  }
  async function ignoredBytecode(file: string) {
    return /(?:^|\/)__pycache__\/[^/]+\.pyc$/.test(file) && (await ignored(file));
  }
  async function ignored(file: string) {
    try {
      await git('check-ignore', '-q', '--', file);
      return true;
    } catch (err) {
      if ((err as { code?: unknown }).code === 1) return false;
      throw err;
    }
  }
  const ownerOf = (file: string) => [...allDirs].find((dir) => file.startsWith(dir + '/'));
  // An ignored node_modules beside a tracked lockfile is accepted only while it matches a fresh install of that
  // lockfile. A plugin whose install cannot be accepted is blocked: left out of this tick, the others go ahead.
  const installs = new Map<string, TreeManifest>();
  const blocked = new Map<string, string>();
  for (const file of files.keys()) {
    const dir = path.dirname(file);
    if (path.basename(file) !== NPM_LOCKFILE) continue;
    const modules = path.join(dir, 'node_modules');
    try {
      if (!fs.lstatSync(path.join(repo, modules), { throwIfNoEntry: false })) continue;
      if (!(await ignored(modules))) throw new Error('Bootstrap dependency install is not git-ignored: ' + modules);
      const manifestFile = path.join(dir, 'package.json');
      if (!files.has(manifestFile)) throw new Error('Bootstrap lockfile without a tracked package.json: ' + file);
      installs.set(
        modules,
        await lockfileInstallTree(
          await git('show', sha + ':' + manifestFile),
          await git('show', sha + ':' + file),
          signal,
        ),
      );
      // eslint-disable-next-line no-catch-all/no-catch-all -- refuses: the plugin gets no refresh, install or trust this tick, and the reason is reported
    } catch (err) {
      blocked.set(ownerOf(file)!, err instanceof Error ? err.message : String(err));
    }
  }
  const inRepoInstall = (full: string) => installs.has(path.relative(repo, full));
  const installDrift = (modules: string) => {
    const full = path.join(repo, modules);
    if (!fs.lstatSync(full).isDirectory()) return 'Linked Bootstrap dependency install: ' + modules;
    const differs = firstDifference(treeManifest(full), installs.get(modules)!);
    return differs === null
      ? null
      : 'Bootstrap dependency install differs from its lockfile: ' + path.join(modules, differs);
  };
  /** Blocks each plugin whose dependency install no longer matches its lockfile; returns every blocked plugin. */
  function checkDependencies(): ReadonlyMap<string, string> {
    for (const modules of installs.keys()) {
      const owner = ownerOf(modules)!;
      if (blocked.has(owner)) continue;
      let drift: string | null;
      try {
        drift = installDrift(modules);
        // eslint-disable-next-line no-catch-all/no-catch-all -- refuses: an install that cannot be read blocks its plugin for this tick, and the reason is reported
      } catch (err) {
        drift = 'Bootstrap dependency install unreadable: ' + (err instanceof Error ? err.message : String(err));
      }
      if (drift) blocked.set(owner, drift);
    }
    return blocked;
  }
  const ids = new Set(plugins.filter((p) => hookedDirs.has(p.directory)).map((p) => p.id));
  async function verify() {
    if ((await gitHead(repo, signal)) !== sha) throw new Error('Bootstrap HEAD differs from canonical main');
    for (const directory of dirs) {
      if (blocked.has(directory)) continue;
      const root = path.join(repo, directory);
      if (fs.realpathSync(root) !== root) throw new Error('Linked Bootstrap plugin: ' + directory);
      for (const { full, entry } of walkTree(root, inRepoInstall)) {
        const file = path.relative(repo, full);
        if (entry.isDirectory()) continue;
        if (!entry.isFile() || !files.has(file)) throw new Error('Unexpected Bootstrap plugin file: ' + file);
      }
    }
    const checked = (owner: string | undefined) => owner !== undefined && dirs.has(owner) && !blocked.has(owner);
    for (const modules of installs.keys()) {
      const drift = checked(ownerOf(modules)) ? installDrift(modules) : null;
      if (drift) throw new Error(drift);
    }
    const paths = [...files.keys()].filter((file) => file === manifest || checked(ownerOf(file)));
    for (const file of paths) {
      const full = path.join(repo, file);
      if (!fs.lstatSync(full, { throwIfNoEntry: false })?.isFile() || fs.realpathSync(full) !== full)
        throw new Error('Missing or linked Bootstrap file: ' + file);
    }
    const hashes = (await git('hash-object', '--no-filters', '--', ...paths)).trim().split('\n');
    for (const [i, file] of paths.entries()) {
      if (hashes[i] !== files.get(file)) throw new Error('Bootstrap bytes differ from canonical main: ' + file);
    }
  }
  // What Codex installed must be what was verified: each version under <cache>/<name> holds exactly the plugin's
  // canonical files, plus any dependency install accepted above, less only the symlinks Codex does not copy.
  async function verifyCache(cache: string, directory: string) {
    const entries = fs.readdirSync(cache, { withFileTypes: true });
    if (!entries.some((entry) => entry.isDirectory())) throw new Error('Empty Codex plugin cache: ' + cache);
    for (const entry of entries) {
      const version = path.join(cache, entry.name);
      if (entry.isSymbolicLink()) {
        const target = fs.readlinkSync(version);
        if (!entries.some((other) => other.isDirectory() && other.name === target))
          throw new Error('Unexpected link in Codex plugin cache: ' + version);
        continue;
      }
      if (!entry.isDirectory()) throw new Error('Unexpected file in Codex plugin cache: ' + version);
      const seen: string[] = [];
      const copies: string[] = [];
      const inCachedInstall = (copy: string) => installs.has(path.join(directory, path.relative(version, copy)));
      for (const { full: copy, entry: item } of walkTree(version, inCachedInstall)) {
        const file = path.join(directory, path.relative(version, copy));
        if (item.isDirectory()) continue;
        if (!item.isFile() || !files.has(file)) throw new Error('Unexpected file in Codex plugin cache: ' + copy);
        seen.push(file);
        copies.push(copy);
      }
      const present = new Set(seen);
      const missing = [...files.keys()].find((file) => file.startsWith(directory + '/') && !present.has(file));
      if (missing)
        throw new Error('Missing from Codex plugin cache: ' + path.join(version, path.relative(directory, missing)));
      const hashes = copies.length
        ? (await git('hash-object', '--no-filters', '--', ...copies)).trim().split('\n')
        : [];
      for (const [i, copy] of copies.entries()) {
        if (hashes[i] !== files.get(seen[i]))
          throw new Error('Codex plugin cache bytes differ from canonical main: ' + copy);
      }
      for (const [modules, expected] of installs) {
        if (!modules.startsWith(directory + '/')) continue;
        const copy = path.join(version, path.relative(directory, modules));
        if (!fs.lstatSync(copy, { throwIfNoEntry: false })?.isDirectory())
          throw new Error('Codex plugin cache lacks the dependency install: ' + copy);
        // Codex's plugin install copies files and directories but no symlink, so a cached install lacks the
        // `.bin` links npm made.
        const differs = firstDifference(treeManifest(copy), expected, true);
        if (differs !== null)
          throw new Error(
            'Codex plugin cache dependency install differs from its lockfile: ' + path.join(copy, differs),
          );
      }
    }
  }
  return { ids, verify, clearIgnoredBytecode, checkDependencies, verifyCache };
}

async function hookSet(signal: AbortSignal | undefined, home: string, ...args: string[]): Promise<string> {
  const { stdout } = await launch(signal, () =>
    execFileAsync(process.execPath, [HOOK_SET, ...args], {
      cwd: os.homedir(),
      timeout: 150_000,
      env: { ...process.env, CODEX_HOME: home },
    }),
  );
  return stdout;
}

export async function refreshCodexHookTrust(signal?: AbortSignal): Promise<UpdateResult[]> {
  const root = os.homedir();
  const primary = path.join(root, '.codex');
  const repo = path.join(root, 'plugins/bootstrap');
  if (!fs.existsSync(path.join(primary, 'config.toml'))) return [];
  const reports: UpdateResult[] = [];
  try {
    if (!fs.lstatSync(primary).isDirectory()) throw new Error('unexpected primary home link');
    return await withFileLock(path.join(primary, '.bootstrap-install.lock'), async () => {
      const { stdout } = await launch(signal, () =>
        execFileAsync('git', ['ls-remote', '--exit-code', '--refs', BOOTSTRAP_ORIGIN, 'refs/heads/main'], {
          cwd: root,
          env: pullEnv(),
          timeout: GIT_PULL_TIMEOUT_MS,
        }),
      );
      const sha = /^([0-9a-f]{40})\trefs\/heads\/main$/.exec(stdout.trim())?.[1];
      if (!sha) throw new Error('No canonical main SHA for Bootstrap');
      if ((await gitHead(repo, signal)) !== sha) throw new Error('Bootstrap HEAD differs from canonical main');

      const backups = fs
        .readdirSync(root)
        .filter(
          (name) =>
            /^\.codex-(?:(?:host-)?secondary|[\w-]+-fallback|containers-[\w-]+)$/.test(name) &&
            !isWorkgroupCodexLogin(name),
        );
      const { wanted, errors: planErrors } = plannedBootstrapPlugins(path.join(root, 'plugins'), repo);
      const homes = new Map<string, { linked: boolean; enabled: BootstrapPlugin[]; missing: BootstrapPlugin[] }>();
      for (const name of [...backups, '.codex']) {
        const home = path.join(root, name);
        const config = fs.lstatSync(path.join(home, 'config.toml'), { throwIfNoEntry: false });
        if (!config) continue;
        if (!fs.lstatSync(home).isDirectory() || !config.isFile())
          throw new Error('unexpected home or config link: ' + home);
        const listed = JSON.parse(await hookSet(signal, home, '--discover', home, repo)) as ListedBootstrapPlugin[];
        const plugins = path.join(home, 'plugins');
        let linked = false;
        if (fs.lstatSync(plugins, { throwIfNoEntry: false })?.isSymbolicLink()) {
          if (home === primary || fs.realpathSync(plugins) !== path.join(primary, 'plugins'))
            throw new Error('unexpected plugin link: ' + plugins);
          linked = true;
        }
        const strip = ({ id, name, directory }: BootstrapPlugin): BootstrapPlugin => ({ id, name, directory });
        homes.set(home, {
          linked,
          // An explicit enabled = false wins, even over a listing that calls the plugin enabled.
          enabled: listed.filter((p) => p.enabled && !p.disabled).map(strip),
          // A plugin a person turned off stays off; one they never had is installed.
          missing: listed.filter((p) => !p.enabled && !p.disabled && wanted.get(p.directory) === p.name).map(strip),
        });
        if (!listed.length && wanted.size)
          planErrors.push({
            subject: name,
            kind: 'no Bootstrap marketplace',
            detail: 'No Bootstrap marketplace registered in ' + name + ', so nothing is installed there',
          });
        else {
          for (const [directory, entry] of wanted)
            if (!listed.some((p) => p.directory === directory && p.name === entry))
              planErrors.push({
                subject: name + ' ' + entry,
                kind: 'not in marketplace',
                detail: entry + ': planned for Codex but missing from the Bootstrap marketplace in ' + name,
              });
        }
      }
      const primaryHome = homes.get(primary);
      if (!primaryHome) throw new Error('Primary Codex home unavailable after discovery');
      // Emitted on every completed discovery, so a reported problem that goes away is seen to recover.
      const notInstalled = problemsError('Not installed', planErrors);
      if (notInstalled)
        log.warn('Codex Bootstrap plugins not installed', { problems: notInstalled.split('\n').slice(1) });
      reports.push({ plugin: PLUGIN_INSTALL, changed: false, error: notInstalled });
      const {
        ids: hooked,
        verify,
        clearIgnoredBytecode,
        checkDependencies,
        verifyCache,
      } = await bootstrapVerifier(
        repo,
        sha,
        [...homes.values()].flatMap((h) => [...h.enabled, ...h.missing]),
        new Set([...homes.values()].flatMap((h) => h.missing.map((p) => p.directory))),
        signal,
      );
      await clearIgnoredBytecode();
      const blocked = checkDependencies();
      // Why each plugin got no refresh or trust in a home, so its hooks' trust issues name the reason.
      const leftOut = new Map<string, Map<string, string>>([...homes.keys()].map((home) => [home, new Map()]));
      const failures: Problem[] = [...blocked].map(([directory, why]) => ({
        subject: directory,
        kind: 'dependency install',
        detail: directory + ' left out: ' + why,
      }));
      for (const [name, home] of homes) {
        for (const p of [...home.enabled, ...home.missing])
          if (blocked.has(p.directory)) leftOut.get(name)!.set(p.id, blocked.get(p.directory)!);
        home.enabled = home.enabled.filter((p) => !blocked.has(p.directory));
        home.missing = home.missing.filter((p) => !blocked.has(p.directory));
      }
      await verify();
      // Independent backups first, so a broken one leaves the primary's working cache intact; homes that share the
      // primary's cache install only after the primary refreshed it.
      const order = [
        ...[...homes.keys()].filter((home) => home !== primary && !homes.get(home)!.linked),
        primary,
        ...[...homes.keys()].filter((home) => homes.get(home)!.linked),
      ];
      const refreshed = new Map<string, Set<string>>();
      // The plugins refreshed this tick into the primary's cache, which every linked home shares.
      const sharedCache = new Set<string>();
      for (const home of order) {
        const { linked, enabled, missing } = homes.get(home)!;
        const done = linked || home === primary ? sharedCache : new Set<string>();
        const stale = enabled.filter((p) => !done.has(p.id));
        if (stale.length) {
          await hookSet(signal, home, '--refresh', home, repo, JSON.stringify(stale.map((p) => p.name)));
          for (const p of stale) done.add(p.id);
        }
        // Reported only once its cache check passes below; a run stopped before then leaves it for the next tick's check.
        for (const p of missing) {
          await hookSet(signal, home, '--refresh', home, repo, JSON.stringify([p.name]));
          done.add(p.id);
        }
        if (stale.length || missing.length) await verify();
        refreshed.set(home, done);
      }
      // A cache that does not match canonical main costs only its own plugin's trust.
      const trusted = new Map<string, string[]>();
      const cacheChecks = new Map<string, string | null>();
      for (const home of order) {
        const { enabled, missing } = homes.get(home)!;
        const installed = new Set(missing.map((p) => p.id));
        // Every enabled plugin, hooks or not, new or not: an install a stopped run never checked is caught here next time.
        const plugins = [...enabled, ...missing].filter((p) => refreshed.get(home)!.has(p.id));
        const ids: string[] = [];
        for (const p of plugins) {
          let why: string | null;
          try {
            const cache = fs.realpathSync(path.join(home, 'plugins/cache', p.id.split('@')[1], p.name));
            const key = cache + '\0' + p.directory;
            if (!cacheChecks.has(key)) {
              cacheChecks.set(key, null);
              await verifyCache(cache, p.directory).catch((err: unknown) => {
                cacheChecks.set(key, err instanceof Error ? err.message : String(err));
              });
            }
            why = cacheChecks.get(key) ?? null;
            // eslint-disable-next-line no-catch-all/no-catch-all -- refuses: a cache that cannot even be resolved costs its plugin's trust, and the reason is reported
          } catch (err) {
            why = err instanceof Error ? err.message : String(err);
          }
          if (why) {
            leftOut.get(home)!.set(p.id, why);
            failures.push({
              subject: path.basename(home) + ' ' + p.id,
              kind: 'cache',
              detail: path.basename(home) + ' ' + p.id + ' left untrusted: ' + why,
            });
          } else {
            if (hooked.has(p.id)) ids.push(p.id);
            if (installed.has(p.id)) {
              log.info('Codex Bootstrap plugin installed', { home, sha, plugin: p.id });
              reports.push({ plugin: PLUGIN_INSTALL + ' ' + path.basename(home) + ' ' + p.id, changed: true });
            }
          }
        }
        trusted.set(home, ids);
      }
      // Recorded only once every check passed or was pinned to its plugin, so an interrupted run never reads as a recovery.
      const checks = problemsError('Left out', failures);
      if (checks) log.warn('Codex Bootstrap plugin checks failed', { problems: checks.split('\n').slice(1) });
      reports.push({ plugin: PLUGIN_CHECKS, changed: false, error: checks });
      const results: UpdateResult[] = [];
      for (const home of [primary, ...order.filter((h) => h !== primary)]) {
        const installed = new Set(homes.get(home)!.missing.map((p) => p.id));
        const ids = trusted.get(home)!;
        const plugin = HOOK_TRUST + ' ' + path.basename(home);
        try {
          const output = await hookSet(signal, home, '--reviewed', home, JSON.stringify(ids));
          const { changed, issues, verified, active, persisted } = JSON.parse(output) as {
            changed: boolean | null;
            issues: string[];
            verified: boolean;
            active: string[];
            persisted: string[] | null;
          };
          for (const hook of persisted ?? []) log.info('Codex hook trust granted', { home, sha, hook });
          if (changed || active.length)
            log.info('Codex hook trust reconciled', { home, sha, persisted, active, verified });
          const reported = issues.map((issue) => {
            const fresh = [...installed].find((id) => issue.includes(id + ':'));
            const why = [...leftOut.get(home)!].find(([id]) => issue.startsWith(id + ':'))?.[1];
            // First line only: a notice compares this text, and an npm failure's later lines name a timestamped log.
            const named = why ? issue + ' (left out: ' + why.split('\n')[0] + ')' : issue;
            return fresh ? 'Newly installed ' + fresh + ' left untrusted: ' + named : named;
          });
          if (reported.length) log.warn('Codex hook trust issues', { home, issues: reported });
          results.push({
            plugin,
            changed,
            ...(persisted?.length ? { granted: persisted } : {}),
            error: reported.join('\n') || undefined,
          });
          if (!verified && home === primary) break;
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err);
          log.warn('Codex hook trust outcome unknown', { home, error });
          results.push({ plugin, changed: null, error: 'Outcome unknown: ' + failureReason(error) });
          if (home === primary) break;
        }
      }
      return [...results, ...reports];
    });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    log.warn('Codex hook refresh failed', { error });
    return [{ plugin: HOOK_TRUST + ' .codex', changed: false, error: failureReason(error) }, ...reports];
  }
}

/**
 * Host sessions run a copy in Claude Code's plugin cache, which no `git pull` reaches. Only checkouts this updater
 * pulled are synced: a Git marketplace is third-party code nobody here reviewed. Runs on every tick, so an install
 * left behind by an earlier failure catches up without a new commit. The running sessions keep their copy until restart.
 */
async function updateHostPlugins(pluginsRoot: string, signal: AbortSignal | undefined): Promise<UpdateResult[]> {
  let entries: ClaudePluginEntry[];
  try {
    const { stdout } = await launch(signal, () =>
      execFileAsync('claude', ['plugin', 'list', '--json'], { timeout: CLAUDE_PLUGIN_TIMEOUT_MS, encoding: 'utf-8' }),
    );
    entries = JSON.parse(stdout) as ClaudePluginEntry[];
    if (!Array.isArray(entries)) throw new Error('claude plugin list --json did not return a list');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      if (!claudeBinaryMissingLogged) {
        claudeBinaryMissingLogged = true;
        log.info('Claude CLI not installed on host — skipping host plugin sync');
      }
      return [];
    }
    const msg = err instanceof Error ? err.message : String(err);
    log.warn('Host plugin listing failed', { err: msg });
    return [{ plugin: 'claude plugin list', changed: false, error: msg }];
  }

  const results: UpdateResult[] = [];
  // Sequential: every update rewrites the same installed_plugins.json.
  const fromCheckout = (e: ClaudePluginEntry) => e.readFromFolder && isPathInside(pluginsRoot, e.readFromFolder);
  for (const entry of entries.filter((e) => e.scope === 'user' && fromCheckout(e))) {
    const behind = entry.folderVersion !== undefined && entry.folderVersion !== entry.version;
    results.push(behind ? await updateHostPlugin(entry.id, signal) : { plugin: entry.id, changed: false });
  }
  return results;
}

async function updateHostPlugin(id: string, signal: AbortSignal | undefined): Promise<UpdateResult> {
  try {
    const { stdout } = await launch(signal, () =>
      execFileAsync('claude', ['plugin', 'update', id, '--scope', 'user', '--json'], {
        timeout: CLAUDE_PLUGIN_TIMEOUT_MS,
        encoding: 'utf-8',
      }),
    );
    const { updateOutcome, message } = JSON.parse(stdout) as { updateOutcome?: string; message?: string };
    if (updateOutcome !== 'updated' && updateOutcome !== 'up_to_date') {
      throw new Error(message ?? `claude plugin update returned ${updateOutcome}`);
    }
    if (updateOutcome === 'updated') log.info('Host plugin updated', { plugin: id, message });
    return { plugin: id, changed: updateOutcome === 'updated' };
  } catch (err) {
    const msg = updateFailureMessage(err);
    log.warn('Host plugin update failed', { plugin: id, err: msg });
    return { plugin: id, changed: false, error: msg };
  }
}

/** A refused update exits non-zero and carries its reason in the JSON on stdout, which `err.message` omits. */
function updateFailureMessage(err: unknown): string {
  const stdout = (err as { stdout?: string })?.stdout;
  try {
    const { message } = JSON.parse(stdout ?? '') as { message?: string };
    if (message) return message;
  } catch {
    // Not the CLI's JSON (a timeout or a crash), so the process error is the reason.
  }
  return err instanceof Error ? err.message : String(err);
}

/**
 * The vendored design-artifact-loop copies are bind-mounted at spawn, so no rebuild is needed. Writes into the
 * git-tracked tree and does NOT commit: the operator reviews and commits the result.
 */
function vendorDesignArtifactLoopIfPresent(signal: AbortSignal | undefined): UpdateResult {
  const plugin = 'design-artifact-loop vendor';
  try {
    const changed = launch(signal, () => vendorDesignArtifactLoop());
    if (changed.length > 0) {
      log.info('design-artifact-loop auto-vendored from updated plugin repo', { files: changed });
    } else {
      log.debug('design-artifact-loop plugin repo updated but nothing to vendor (e.g. docs/assets only)');
    }
    return { plugin, changed: false };
  } catch (err) {
    log.warn('design-artifact-loop auto-vendor failed', { err });
    return { plugin, changed: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Refresh every Codex surface derived from plugin repos that reaches containers (the plugin cache is bind-mounted). */
export async function refreshCodexPluginSurfaces(signal?: AbortSignal): Promise<CodexSurfaceRefreshResult> {
  const result: CodexSurfaceRefreshResult = { errors: [] };
  const failed = (step: string, err: unknown) =>
    result.errors.push(`${step}: ${err instanceof Error ? err.message : String(err)}`);

  // Plugin skills are deliberately not mirrored to host CLI paths: containers build their own skill set from
  // /workspace/plugins at spawn. Subagent mirrors stay: `~/.codex*/agents` is bind-mounted into containers.
  try {
    result.subagents = launch(signal, () => syncCodexSubagents());
    log.info('Codex subagent mirror refreshed', {
      targets: result.subagents.targets.length,
      discovered: result.subagents.discovered,
      writes: result.subagents.writes,
      removed: result.subagents.removedFiles,
      skipped: result.subagents.skipped.length,
    });
  } catch (err) {
    log.warn('Codex subagent mirror refresh failed', { err });
    failed('Codex subagent mirror', err);
  }

  try {
    result.opencodeSubagents = launch(signal, () => syncOpenCodeSubagents());
    log.info('OpenCode subagent mirror refreshed', {
      targets: result.opencodeSubagents.targets.length,
      discovered: result.opencodeSubagents.discovered,
      writes: result.opencodeSubagents.writes,
      removed: result.opencodeSubagents.removedFiles,
      skipped: result.opencodeSubagents.skipped.length,
    });
  } catch (err) {
    log.warn('OpenCode subagent mirror refresh failed', { err });
    failed('OpenCode subagent mirror', err);
  }

  try {
    const { stdout, stderr } = await launch(signal, () =>
      execFileAsync('codex', ['plugin', 'marketplace', 'upgrade'], {
        timeout: CODEX_MARKETPLACE_UPGRADE_TIMEOUT_MS,
        encoding: 'utf-8',
      }),
    );
    const output = [stdout.trim(), stderr.trim()].filter(Boolean).join('\n');
    const changed =
      !/(No configured Git marketplaces to upgrade\.|All configured Git marketplaces are already up to date\.)/.test(
        output,
      );
    result.marketplaceUpgrade = { changed, output };
    log.info('Codex marketplace upgrade completed', { changed, output });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    result.marketplaceUpgrade = { changed: false, error: msg };
    // ENOENT: no host `codex` binary. Only Git-sourced marketplaces need it; the local one syncs by file ops below.
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      if (!codexBinaryMissingLogged) {
        codexBinaryMissingLogged = true;
        log.info(
          'Codex CLI not installed on host — skipping Git-marketplace upgrade (local marketplaces sync via file ops)',
        );
      }
    } else {
      log.warn('Codex marketplace upgrade failed', { err: msg });
      failed('Codex marketplace upgrade', failureReason(msg));
    }
  }

  // MUST run before the plugin cache is re-copied: materialized copies of symlinked SKILL.md files go stale on
  // `git pull`, and the cache would copy the stale file.
  try {
    const materialized = launch(signal, () => refreshMaterializedCodexSkills());
    if (materialized.refreshed.length > 0) {
      log.info('Re-materialized codex skills for symlink-shipping plugins', {
        plugins: materialized.refreshed,
      });
    }
    for (const failure of materialized.failures) failed('Codex skill re-materialization', failure);
  } catch (err) {
    log.warn('Codex skill re-materialization failed', { err });
    failed('Codex skill re-materialization', err);
  }

  try {
    result.localPluginCache = await launch(signal, () => syncCodexLocalMarketplacePluginCache(undefined, signal));
    log.info('Codex marketplace plugin cache refreshed', {
      target: result.localPluginCache.target,
      marketplaces: result.localPluginCache.marketplaces,
      installed: result.localPluginCache.installed.length,
      updated: result.localPluginCache.updated.length,
      unchanged: result.localPluginCache.unchanged.length,
      removed: result.localPluginCache.removed.length,
      linked: result.localPluginCache.linked,
      leftovers: result.localPluginCache.leftovers.length,
      inFlight: result.localPluginCache.inFlight.length,
      skipped: result.localPluginCache.skipped.length,
      errors: result.localPluginCache.errors.length,
    });
    reportPluginCacheStaging(result.localPluginCache);
    for (const error of result.localPluginCache.errors) failed('Codex plugin cache', error);
  } catch (err) {
    log.warn('Codex marketplace plugin cache refresh failed', { err });
    failed('Codex plugin cache', err);
  }

  return result;
}

function reportPluginCacheStaging(sweep: PluginCacheStagingSweep): void {
  if (sweep.inFlight.length > 0) {
    log.info('Codex plugin install staging still in flight', { target: sweep.target, inFlight: sweep.inFlight });
  }
  if (sweep.restored.length > 0) {
    log.warn('Restored Codex plugin folders from an interrupted swap', {
      target: sweep.target,
      restored: sweep.restored,
    });
  }
  if (sweep.leftovers.length > 0) {
    log.warn('Removed abandoned Codex plugin install staging', { target: sweep.target, leftovers: sweep.leftovers });
  }
  if (sweep.errors.length > 0) {
    log.warn('Codex plugin cache sync errors', { target: sweep.target, errors: sweep.errors });
  }
}

/**
 * Every container loads bootstrap's guards from the published snapshot, so the updater publishes one for what it
 * pulled and reports, through its failing/recovered notice, a snapshot that failed validation (containers keep the
 * previous one) or a checkout that is gone.
 */
export async function checkBootstrapGuardSnapshot(pluginsRoot: string, signal?: AbortSignal): Promise<UpdateResult[]> {
  const plugin = 'bootstrap guard snapshot';
  const outcome = fs.existsSync(pluginsRoot)
    ? await launch(signal, () => refreshBootstrapSnapshot('plugin-update'))
    : ({ state: 'no-checkout' } as const);
  if (outcome.state === 'failed') {
    return [
      { plugin, changed: false, error: `not published, containers keep the previous snapshot: ${outcome.reason}` },
    ];
  }
  if (outcome.state === 'no-checkout') {
    const kept = currentBootstrapSnapshotDir();
    return [
      {
        plugin,
        changed: false,
        error: kept
          ? `the bootstrap checkout is missing; containers keep ${path.basename(kept)}`
          : 'check could not run: no bootstrap checkout',
      },
    ];
  }
  return [{ plugin, changed: outcome.state === 'published' }];
}

function failureReason(error: string): string {
  const lines = error.split('\n').filter((l) => l.trim() && !l.startsWith('Command failed:'));
  const reason =
    lines.find((l) => /^(fatal|error):/.test(l)) ?? lines.find((l) => !/^(From |hint:|\s)/.test(l)) ?? error;
  return reason.trim().slice(0, 200);
}

/** Only an outcome this run observed changes `reported`; a plugin the scan did not reach keeps its entry. */
function failureNotice(
  results: UpdateResult[],
  reported: ReadonlyMap<string, string>,
): { text: string | null; next: Map<string, string> } {
  const next = new Map(reported);
  const fresh: string[] = [];
  const recovered: string[] = [];
  for (const r of results) {
    if (r.error) {
      const reason = r.plugin.startsWith(HOOK_TRUST)
        ? r.error
        : r.plugin === PLUGIN_CHECKS || r.plugin === PLUGIN_INSTALL
          ? r.error.split('\n')[0]
          : failureReason(r.error);
      if (reported.get(r.plugin) !== reason) fresh.push(`- ${r.plugin}: ${reason}`);
      next.set(r.plugin, reason);
    } else if (next.delete(r.plugin)) {
      recovered.push(r.plugin);
    }
  }

  const parts: string[] = [];
  if (fresh.length > 0) parts.push(`Plugin update failing (it will not auto-update until fixed):\n${fresh.join('\n')}`);
  if (recovered.length > 0) parts.push(`Plugin update recovered: ${recovered.join(', ')}`);
  return { text: parts.length > 0 ? parts.join('\n') : null, next };
}

type Runner = () => Promise<UpdateResult[]>;

function createRunner(deps: PluginUpdaterDeps, signal: AbortSignal): Runner {
  const notifyTimeoutMs = deps.notifyTimeoutMs ?? DEFAULT_NOTIFY_TIMEOUT_MS;
  let reported = new Map<string, string>();
  let inFlight: Promise<UpdateResult[]> | null = null;

  async function runOnce(): Promise<UpdateResult[]> {
    const results = await runPluginUpdates(signal);
    // A run cut short by shutdown observed nothing complete: it neither notifies nor changes `reported`.
    if (signal.aborted) return results;
    const pluginsRoot = path.join(os.homedir(), 'plugins');
    const probe = deps.probeGuardCore;
    if (probe) results.push(...(await launch(signal, () => probe(pluginsRoot, signal))));
    if (signal.aborted) return results;
    const changed = results.filter((r) => r.changed);
    const messages: string[] = [];
    if (changed.length > 0)
      messages.push(`Updated ${changed.length} plugin(s): ${changed.map((r) => r.plugin).join(', ')}`);
    const failures = failureNotice(results, reported);
    if (failures.text) messages.push(failures.text);

    const notifyJid = process.env.PLUGIN_UPDATE_NOTIFY_JID;
    if (messages.length > 0 && notifyJid && deps.notify) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          deps.notify(notifyJid, messages.join('\n')),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`notify timed out after ${notifyTimeoutMs}ms`)), notifyTimeoutMs);
          }),
        ]);
      } catch (err) {
        log.warn('Plugin update notify failed', { err });
        return results;
      } finally {
        clearTimeout(timer);
      }
    }
    reported = failures.next;
    return results;
  }

  return () => {
    if (inFlight) {
      log.info('Plugin updater: previous run still in progress, joining it');
      return inFlight;
    }
    inFlight = runOnce().finally(() => {
      inFlight = null;
      log.info('Plugin updater: run complete', { failing: reported.size, rows: [...reported.keys()] });
    });
    return inFlight;
  };
}

let intervalHandle: NodeJS.Timeout | null = null;
let startupHandle: NodeJS.Timeout | null = null;
let runner: Runner | null = null;
let shutdown: AbortController | null = null;

/**
 * Runs the updater now through the hourly tick's runner, or returns the results of the run already in flight. Rejects
 * at once when the host starts shutting down, without waiting for that run.
 */
export async function runPluginUpdatesNow(): Promise<UpdateResult[]> {
  const signal = shutdown?.signal;
  if (signal?.aborted) throw signal.reason;
  if (!runner || !signal) throw new Error('the plugin updater is not running in this process');
  const run = runner;
  return new Promise<UpdateResult[]>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    run()
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', onAbort));
  });
}

export interface PluginUpdateReport {
  failed: boolean;
  updated: Array<{ plugin: string; sha?: string }>;
  codexInstalls: Array<{ home: string; plugin: string }>;
  hookTrust: Array<{ home: string; changed: boolean | null; granted: string[] }>;
  leftOut: string[];
  failures: Array<{ plugin: string; error: string }>;
}

export function summarizePluginUpdate(results: UpdateResult[]): PluginUpdateReport {
  const report: PluginUpdateReport = {
    failed: false,
    updated: [],
    codexInstalls: [],
    hookTrust: [],
    leftOut: [],
    failures: [],
  };
  for (const r of results) {
    if (r.plugin === PLUGIN_CHECKS || r.plugin === PLUGIN_INSTALL) {
      if (r.error) {
        const [heading, ...details] = r.error.split('\n').filter(Boolean);
        report.leftOut.push(...(details.length ? details : [heading]));
      }
      continue;
    }
    if (r.plugin.startsWith(PLUGIN_INSTALL + ' ')) {
      const [home, ...plugin] = r.plugin.slice(PLUGIN_INSTALL.length + 1).split(' ');
      if (r.changed) report.codexInstalls.push({ home, plugin: plugin.join(' ') });
    } else if (r.plugin.startsWith(HOOK_TRUST + ' ')) {
      report.hookTrust.push({
        home: r.plugin.slice(HOOK_TRUST.length + 1),
        changed: r.changed,
        granted: r.granted ?? [],
      });
    } else if (r.changed) {
      report.updated.push(r.sha ? { plugin: r.plugin, sha: r.sha } : { plugin: r.plugin });
    }
    if (r.error) report.failures.push({ plugin: r.plugin, error: r.error });
  }
  report.failed = report.failures.length > 0 || report.leftOut.length > 0;
  return report;
}

export function formatPluginUpdateReport(report: PluginUpdateReport): string {
  const lines = [
    `Plugin update ${report.failed ? 'FAILED' : 'ok'}: ${report.updated.length} updated, ` +
      `${report.codexInstalls.length} Codex install(s), ${report.leftOut.length} left out, ${report.failures.length} failed`,
  ];
  const section = (title: string, rows: string[]) => {
    if (rows.length) lines.push('', title, ...rows.map((row) => '  ' + row));
  };
  section(
    'Updated:',
    report.updated.map((u) => (u.sha ? `${u.plugin} → ${u.sha.slice(0, 12)}` : u.plugin)),
  );
  section(
    'Codex installs:',
    report.codexInstalls.map((i) => `${i.home}: ${i.plugin}`),
  );
  section(
    'Hook trust:',
    report.hookTrust.map((t) =>
      t.granted.length
        ? `${t.home}: granted ${t.granted.join(', ')}`
        : `${t.home}: ${t.changed === null ? 'outcome unknown' : t.changed ? 'changed' : 'unchanged'}`,
    ),
  );
  section('Left out:', report.leftOut);
  section(
    'Failed:',
    report.failures.map((f) => `${f.plugin}: ${failureReason(f.error)}`),
  );
  return lines.join('\n');
}

export function startPluginUpdater(deps: PluginUpdaterDeps = {}): void {
  if (intervalHandle || startupHandle) return;
  shutdown = new AbortController();
  const run = createRunner(deps, shutdown.signal);
  runner = run;
  deps.hostSignal?.addEventListener('abort', () => stopPluginUpdater(), { once: true });
  startupHandle = setTimeout(() => {
    startupHandle = null;
    run().catch((err) => log.error('Plugin updater startup run failed', { err }));
  }, STARTUP_DELAY_MS);
  startupHandle.unref?.();
  intervalHandle = setInterval(() => {
    run().catch((err) => log.error('Plugin updater periodic run failed', { err }));
  }, INTERVAL_MS);
  intervalHandle.unref?.();
}

/** Stops new runs and fails every waiting caller at once; the run in flight starts no further step. */
export function stopPluginUpdater(): void {
  runner = null;
  shutdown?.abort(new Error(SHUTTING_DOWN));
  if (startupHandle) {
    clearTimeout(startupHandle);
    startupHandle = null;
  }
  if (intervalHandle) {
    clearInterval(intervalHandle);
    intervalHandle = null;
  }
}

onHostStart(function pluginUpdaterHostStart({ signal }) {
  // UNGUARDED — a synchronous startup failure must abort boot (§4.2).
  startPluginUpdater({
    hostSignal: signal,
    probeGuardCore: checkBootstrapGuardSnapshot,
    notify: async (platformId, text) => {
      const parts = platformId.split(':');
      if (parts.length < 2) throw new Error(`malformed PLUGIN_UPDATE_NOTIFY_JID: ${platformId}`);
      const channelType = parts[0];
      const realPlatformId = parts.slice(1).join(':');
      const adapter = getDeliveryAdapter();
      if (!adapter) throw new Error('no delivery adapter yet');
      await adapter.deliver(channelType, realPlatformId, null, 'chat', JSON.stringify({ text }));
    },
  });
  log.info('Plugin updater started');
});

onHostShutdown(function pluginUpdaterHostShutdown() {
  try {
    stopPluginUpdater();
  } catch (err) {
    log.error('Plugin updater failed to stop', { err });
  }
});
