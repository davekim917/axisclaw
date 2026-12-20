/** Codex-sync functions shared by the `scripts/sync-codex-*.ts` CLIs and the in-process watcher daemon. */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { GROUPS_DIR } from './config.js';
import { formatCodexAgentToml, isManagedToml, parseClaudeAgentMd } from './claude-agent-md.js';
import { discoverClaudeSubagents, type DiscoveredSubagent } from './claude-subagent-discovery.js';
import { isWorkgroupCodexLogin } from './codex-accounts.js';
import { withFileLock } from './file-lock.js';

// No host plugin-skill mirror: Codex loads ~/plugins natively with each plugin's MCP server, and a mirror would
// duplicate the skills and strip their MCP.

export interface SubagentsSyncResult {
  targets: string[];
  discovered: number;
  writes: number;
  unchangedFiles: number;
  removedFiles: number;
  /** Names with an unmanaged TOML in at least one target; skipped wherever they collided. */
  skipped: string[];
}

/**
 * Emit a Codex TOML for each plugin and `~/.claude/agents/` subagent into every target of
 * discoverCodexAgentTargets. Only files carrying the managed marker are overwritten or pruned; hand-written TOMLs
 * survive.
 */
export function syncCodexSubagents(): SubagentsSyncResult {
  const sources = discoverClaudeSubagents();
  const targetDirs = discoverCodexAgentTargets();
  let writes = 0;
  let unchangedFiles = 0;
  let removedFiles = 0;
  const skippedSet = new Set<string>();

  for (const target of targetDirs) {
    fs.mkdirSync(target, { recursive: true });
    const result = syncOneCodexAgentsDir(target, sources);
    writes += result.created.length;
    unchangedFiles += result.unchanged.length;
    removedFiles += result.removed.length;
    for (const s of result.skipped) skippedSet.add(s);
  }

  return {
    targets: targetDirs,
    discovered: sources.length,
    writes,
    unchangedFiles,
    removedFiles,
    skipped: [...skippedSet],
  };
}

interface ParsedTomlBlock {
  table: string;
  name: string;
  values: Map<string, string>;
}

interface MarketplacePlugin {
  marketplace: string;
  plugin: string;
  sourceRoot: string;
  pluginRoot: string;
  cacheRoot: string;
  cachePath: string;
  enabled: boolean;
}

export interface PluginCacheStagingSweep {
  target: string;
  /** Abandoned staging folders removed: Codex's own `plugin-install-*` and this sync's. */
  leftovers: string[];
  /** Codex staging kept because its installer may still be running. */
  inFlight: string[];
  /** Plugin folders put back from an interrupted swap of this sync. */
  restored: string[];
  errors: string[];
}

export interface CodexLocalMarketplacePluginCacheSyncResult extends PluginCacheStagingSweep {
  marketplaces: number;
  installed: string[];
  updated: string[];
  unchanged: string[];
  removed: string[];
  /** Legacy `local` folders now a link to the installed version, which Codex selects instead. */
  linked: string[];
  skipped: string[];
}

/** Codex stages an install in a `tempfile` folder named this way and drops it only if its process lives to finish. */
const CODEX_INSTALL_STAGING = /^plugin-install-[A-Za-z0-9]{6}$/;
const SYNC_STAGING_PREFIX = '.nanoclaw-sync-';
const SYNC_STAGING = /^\.nanoclaw-sync-[A-Za-z0-9]{6}$/;
const SWAP_TARGET_FILE = 'target';
/** Codex stages without this sync's lock, so only age says an install is over; none runs for a day. */
export const STAGING_LEFTOVER_MIN_AGE_MS = 24 * 60 * 60_000;
const LEGACY_INSTALL_ID = 'local';
const CODEX_PLUGIN_VERSION_SEGMENT = /^[A-Za-z0-9._+-]+$/;
/** Where Codex looks for a plugin manifest under a version folder, besides an agent-plugin `plugin.json` at its root. */
const PLUGIN_MANIFEST_PATHS = [
  'plugin.json',
  path.join('.codex-plugin', 'plugin.json'),
  path.join('.claude-plugin', 'plugin.json'),
  path.join('.cursor-plugin', 'plugin.json'),
];

const PLUGIN_CACHE_LOCK = '.plugin-cache-sync.lock';

function pluginCacheLocations(): { codexDir: string; target: string; lock: string } {
  const codexDir = path.join(os.homedir(), '.codex');
  return { codexDir, target: path.join(codexDir, 'plugins', 'cache'), lock: path.join(codexDir, PLUGIN_CACHE_LOCK) };
}

/**
 * Materialize enabled Codex marketplace plugins into `~/.codex/plugins/cache/<marketplace>/<plugin>/<install-id>/`:
 * `marketplace add` only records the source, but prompt assembly reads skills from the cache. The install id must be
 * the one `codex plugin add` picks; under any other id every Codex start re-installs the plugin.
 */
export async function syncCodexLocalMarketplacePluginCache(
  now: number = Date.now(),
  signal?: AbortSignal,
): Promise<CodexLocalMarketplacePluginCacheSyncResult> {
  const { codexDir, target, lock } = pluginCacheLocations();
  // Checked once the lock is held: the wait for it can outlast a host shutdown.
  return withFileLock(lock, () => (signal?.throwIfAborted(), syncPluginCacheLocked(codexDir, target, now)), {
    label: 'Codex plugin cache sync',
    waitSec: 600,
  });
}

/** Remove abandoned install staging from `~/.codex/plugins/cache` without re-syncing any plugin. */
export async function sweepCodexPluginCacheStaging(
  now: number = Date.now(),
  signal?: AbortSignal,
): Promise<PluginCacheStagingSweep> {
  const { target, lock } = pluginCacheLocations();
  return withFileLock(lock, () => (signal?.throwIfAborted(), sweepStaging(target, now)), {
    label: 'Codex plugin cache sync',
    waitSec: 600,
  });
}

function syncPluginCacheLocked(
  codexDir: string,
  target: string,
  now: number,
): CodexLocalMarketplacePluginCacheSyncResult {
  const home = os.homedir();
  const configPath = path.join(codexDir, 'config.toml');
  const result: CodexLocalMarketplacePluginCacheSyncResult = {
    ...sweepStaging(target, now),
    marketplaces: 0,
    installed: [],
    updated: [],
    unchanged: [],
    removed: [],
    linked: [],
    skipped: [],
  };

  let config: string;
  try {
    config = fs.readFileSync(configPath, 'utf-8');
  } catch {
    result.skipped.push(`${configPath}:missing`);
    return result;
  }

  const blocks = parseTomlBlocks(config);
  const enabledPlugins = new Set(
    blocks.filter((b) => b.table === 'plugins' && tomlBool(b.values.get('enabled')) === true).map((b) => b.name),
  );

  const marketplacePlugins: MarketplacePlugin[] = [];
  for (const block of blocks) {
    // A trust write wakes the watcher. Bootstrap belongs to Codex's native, versioned marketplace refresh.
    if (block.table !== 'marketplaces' || block.name === 'davekim917-bootstrap') continue;
    const sourceType = tomlString(block.values.get('source_type'));
    if (sourceType !== 'local' && sourceType !== 'git') continue;

    const sourceRoot = resolveMarketplaceSourceRoot(block, sourceType, codexDir, home, result);
    if (!sourceRoot) {
      continue;
    }

    const marketplacePath = path.join(sourceRoot, '.agents', 'plugins', 'marketplace.json');
    let marketplace: MarketplaceJson;
    try {
      marketplace = JSON.parse(fs.readFileSync(marketplacePath, 'utf-8')) as MarketplaceJson;
    } catch (err) {
      result.errors.push(`${block.name}:read-marketplace:${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    result.marketplaces += 1;

    for (const entry of marketplace.plugins ?? []) {
      const pluginName = entry?.name;
      const entrySource = entry?.source;
      if (!pluginName || entrySource?.source !== 'local' || !entrySource.path) {
        result.skipped.push(`${block.name}:unsupported-entry`);
        continue;
      }
      const pluginRoot = path.resolve(sourceRoot, entrySource.path);
      if (!isInsidePath(sourceRoot, pluginRoot)) {
        result.skipped.push(`${block.name}/${pluginName}:outside-marketplace-root`);
        continue;
      }
      if (!fs.existsSync(path.join(pluginRoot, '.codex-plugin', 'plugin.json'))) {
        result.skipped.push(`${block.name}/${pluginName}:missing-plugin-json`);
        continue;
      }
      const cacheRoot = path.join(target, block.name, pluginName);
      const installId = codexInstallId(pluginRoot);
      if ('error' in installId) {
        result.errors.push(`${pluginName}@${block.name}:${installId.error}`);
        continue;
      }
      marketplacePlugins.push({
        marketplace: block.name,
        plugin: pluginName,
        sourceRoot,
        pluginRoot,
        cacheRoot,
        cachePath: path.join(cacheRoot, installId.id),
        enabled: enabledPlugins.has(`${pluginName}@${block.name}`),
      });
    }
  }

  const failed = new Set<MarketplacePlugin>();
  for (const plugin of marketplacePlugins) {
    if (!plugin.enabled) {
      result.skipped.push(`${plugin.plugin}@${plugin.marketplace}:disabled`);
      continue;
    }
    try {
      const outcome = syncDirectory(plugin.pluginRoot, plugin.cachePath, path.dirname(plugin.cacheRoot));
      result[outcome].push(`${plugin.plugin}@${plugin.marketplace}`);
    } catch (err) {
      failed.add(plugin);
      result.errors.push(
        `${plugin.plugin}@${plugin.marketplace}:copy:${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const desiredCachePaths = new Set(marketplacePlugins.filter((p) => p.enabled).map((p) => path.resolve(p.cachePath)));
  for (const plugin of marketplacePlugins) {
    if (failed.has(plugin)) continue;
    const cacheRoot = path.resolve(plugin.cacheRoot);
    if (!isInsidePath(target, cacheRoot) || !fs.existsSync(cacheRoot)) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cacheRoot, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const entryPath = path.resolve(cacheRoot, entry.name);
      if (desiredCachePaths.has(entryPath)) continue;
      if (!isInsidePath(target, entryPath)) continue;
      const id = `${plugin.plugin}@${plugin.marketplace}`;
      if (plugin.enabled && entry.name === LEGACY_INSTALL_ID) {
        const installId = path.basename(plugin.cachePath);
        try {
          if (linkLegacyInstall(cacheRoot, installId)) result.linked.push(`${id}/${LEGACY_INSTALL_ID}->${installId}`);
          // eslint-disable-next-line no-catch-all/no-catch-all -- refuse to retire the legacy folder: the error is reported and the folder kept
        } catch (err) {
          result.errors.push(`${id}:link-legacy:${err instanceof Error ? err.message : String(err)}`);
        }
        continue;
      }
      fs.rmSync(entryPath, { recursive: true, force: true });
      result.removed.push(`${id}/${entry.name}`);
    }
  }

  return result;
}

interface OneDirResult {
  created: string[];
  unchanged: string[];
  removed: string[];
  skipped: string[];
}

function syncOneCodexAgentsDir(target: string, sources: DiscoveredSubagent[]): OneDirResult {
  const created: string[] = [];
  const unchanged: string[] = [];
  const removed: string[] = [];
  const skipped: string[] = [];

  const desiredTomls = new Set<string>();

  for (const src of sources) {
    const tomlPath = path.join(target, `${src.name}.toml`);
    desiredTomls.add(`${src.name}.toml`);

    if (fs.existsSync(tomlPath)) {
      const existing = fs.readFileSync(tomlPath, 'utf-8');
      if (!isManagedToml(existing)) {
        skipped.push(src.name);
        continue;
      }
    }

    let agentText: string;
    try {
      agentText = fs.readFileSync(src.path, 'utf-8');
    } catch {
      continue;
    }
    const parsed = parseClaudeAgentMd(agentText);
    if (!parsed) {
      skipped.push(src.name);
      continue;
    }

    const newContent = formatCodexAgentToml(parsed);
    let existing = '';
    try {
      existing = fs.readFileSync(tomlPath, 'utf-8');
    } catch {
      /* fresh write */
    }
    if (existing === newContent) {
      unchanged.push(src.name);
      continue;
    }
    fs.writeFileSync(tomlPath, newContent);
    created.push(src.name);
  }

  for (const entry of fs.readdirSync(target)) {
    if (!entry.endsWith('.toml')) continue;
    if (desiredTomls.has(entry)) continue;
    const filePath = path.join(target, entry);
    let content: string;
    try {
      content = fs.readFileSync(filePath, 'utf-8');
    } catch {
      continue;
    }
    if (!isManagedToml(content)) continue;
    fs.unlinkSync(filePath);
    removed.push(entry.replace(/\.toml$/, ''));
  }

  return { created, unchanged, removed, skipped };
}

/**
 * Codex agents/ output dirs: the global `~/.codex/agents/`, `~/.codex-<folder>/agents/` for each sibling with an
 * `auth.json`, and `groups/<folder>/.codex/agents/` for every group with a readable `container.json` (the dir
 * containers actually read: mounted RO at /home/node/.codex/agents; there is no host-dir fallback).
 */
export function discoverCodexAgentTargets(groupsDir: string = GROUPS_DIR): string[] {
  const home = os.homedir();
  const targets: string[] = [path.join(home, '.codex', 'agents')];

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(home, { withFileTypes: true });
  } catch {
    entries = [];
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!entry.name.startsWith('.codex-') || isWorkgroupCodexLogin(entry.name)) continue;
    const auth = path.join(home, entry.name, 'auth.json');
    if (!fs.existsSync(auth)) continue;
    targets.push(path.join(home, entry.name, 'agents'));
  }

  let groupEntries: fs.Dirent[];
  try {
    groupEntries = fs.readdirSync(groupsDir, { withFileTypes: true });
  } catch {
    return targets;
  }

  for (const entry of groupEntries) {
    if (!entry.isDirectory()) continue;
    const configPath = path.join(groupsDir, entry.name, 'container.json');
    try {
      JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    } catch {
      continue;
    }
    targets.push(path.join(groupsDir, entry.name, '.codex', 'agents'));
  }

  return targets;
}

interface MarketplaceJson {
  plugins?: MarketplaceEntry[];
}

interface MarketplaceEntry {
  name?: string;
  source?: {
    source?: string;
    path?: string;
  };
}

function parseTomlBlocks(content: string): ParsedTomlBlock[] {
  const blocks: ParsedTomlBlock[] = [];
  let current: ParsedTomlBlock | null = null;

  for (const line of content.split(/\r?\n/)) {
    const header = line.match(/^\s*\[([^\]]+)]\s*$/);
    if (header) {
      const parsed = parseTableHeader(header[1]);
      current = parsed;
      if (current) blocks.push(current);
      continue;
    }
    if (!current) continue;
    const kv = line.match(/^\s*([A-Za-z0-9_-]+)\s*=\s*(.*?)\s*$/);
    if (!kv) continue;
    current.values.set(kv[1], kv[2].replace(/\s+#.*$/, ''));
  }

  return blocks;
}

function parseTableHeader(raw: string): ParsedTomlBlock | null {
  const dot = raw.indexOf('.');
  if (dot < 0) return null;
  const table = raw.slice(0, dot);
  if (table !== 'marketplaces' && table !== 'plugins') return null;
  const name = tomlString(raw.slice(dot + 1)) ?? raw.slice(dot + 1);
  return { table, name, values: new Map() };
}

function tomlString(value: string | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function tomlBool(value: string | undefined): boolean | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  return null;
}

function expandHome(p: string, home: string): string {
  if (p === '~') return home;
  if (p.startsWith(`~${path.sep}`)) return path.join(home, p.slice(2));
  return p;
}

function resolveMarketplaceSourceRoot(
  block: ParsedTomlBlock,
  sourceType: string,
  codexDir: string,
  home: string,
  result: CodexLocalMarketplacePluginCacheSyncResult,
): string | null {
  if (sourceType === 'local') {
    const source = tomlString(block.values.get('source'));
    if (!source) {
      result.skipped.push(`${block.name}:missing-source`);
      return null;
    }
    return path.resolve(expandHome(source, home));
  }

  const sourceRoot = path.join(codexDir, '.tmp', 'marketplaces', block.name);
  if (!fs.existsSync(sourceRoot)) {
    result.skipped.push(`${block.name}:missing-git-marketplace-cache`);
    return null;
  }
  return sourceRoot;
}

function codexInstallId(pluginRoot: string): { id: string } | { error: string } {
  let manifest: unknown;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, '.codex-plugin', 'plugin.json'), 'utf-8'));
  } catch (err) {
    return { error: `read-plugin-json:${err instanceof Error ? err.message : String(err)}` };
  }
  if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) {
    return { error: 'read-plugin-json:not-an-object' };
  }
  const raw = (manifest as { version?: unknown }).version;
  if (raw === undefined || raw === null) return { id: 'local' };
  if (typeof raw !== 'string') return { error: 'invalid-version:not-a-string' };
  const version = raw.trim();
  if (!version || version === '.' || version === '..' || !CODEX_PLUGIN_VERSION_SEGMENT.test(version)) {
    return { error: `invalid-version:${JSON.stringify(raw)}` };
  }
  return { id: version };
}

function isInsidePath(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

function isCopied(name: string): boolean {
  return name !== '.git';
}

/** True when `copy` holds exactly what a fresh copy of `source` would: entries, symlink targets, bytes and modes. */
function sameTree(source: string, copy: string): boolean {
  const a = fs.lstatSync(source);
  const b = fs.lstatSync(copy, { throwIfNoEntry: false });
  if (!b) return false;
  if (a.isSymbolicLink()) return b.isSymbolicLink() && fs.readlinkSync(source) === fs.readlinkSync(copy);
  if (a.isDirectory()) {
    if (!b.isDirectory()) return false;
    const names = fs.readdirSync(source).filter(isCopied).sort();
    const copied = fs.readdirSync(copy).sort();
    if (names.length !== copied.length || names.some((name, i) => name !== copied[i])) return false;
    return names.every((name) => sameTree(path.join(source, name), path.join(copy, name)));
  }
  if (a.isFile()) {
    return (
      b.isFile() &&
      a.size === b.size &&
      (a.mode & 0o7777) === (b.mode & 0o7777) &&
      fs.readFileSync(source).equals(fs.readFileSync(copy))
    );
  }
  return false;
}

/** Staged beside the plugin folder, never in it: Codex reads every folder there as an installed version. */
function syncDirectory(source: string, target: string, stagingParent: string): 'installed' | 'updated' | 'unchanged' {
  const existed = fs.existsSync(target);
  if (existed && sameTree(source, target)) return 'unchanged';
  fs.mkdirSync(stagingParent, { recursive: true });
  const stage = fs.mkdtempSync(path.join(stagingParent, SYNC_STAGING_PREFIX));
  const fresh = path.join(stage, 'new');
  const previous = path.join(stage, 'old');
  let keepStage = false;
  try {
    fs.cpSync(source, fresh, {
      recursive: true,
      dereference: false,
      verbatimSymlinks: true,
      filter: (src) => src.split(path.sep).every(isCopied),
    });
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(path.join(stage, SWAP_TARGET_FILE), target);
    if (existed) fs.renameSync(target, previous);
    try {
      fs.renameSync(fresh, target);
    } catch (err) {
      if (existed) {
        try {
          fs.renameSync(previous, target);
        } catch (rollbackErr) {
          keepStage = true;
          throw new Error(
            `${err instanceof Error ? err.message : String(err)}; previous copy left at ${previous}: ` +
              (rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)),
            { cause: rollbackErr },
          );
        }
      }
      throw err;
    }
  } finally {
    if (!keepStage) fs.rmSync(stage, { recursive: true, force: true });
  }
  return existed ? 'updated' : 'installed';
}

/**
 * Codex skips a symlinked version folder when it picks the version to load, so a legacy `local` folder becomes a
 * link to the installed version: new sessions load the version folder, and a running session that resolved a path
 * under `local` keeps reaching the same files.
 */
function linkLegacyInstall(cacheRoot: string, installId: string): boolean {
  const legacy = path.join(cacheRoot, LEGACY_INSTALL_ID);
  const stat = fs.lstatSync(legacy);
  if (stat.isSymbolicLink() && fs.readlinkSync(legacy) === installId) return false;
  const stage = fs.mkdtempSync(path.join(path.dirname(cacheRoot), SYNC_STAGING_PREFIX));
  const link = path.join(stage, 'link');
  const retired = path.join(stage, 'retired');
  try {
    fs.symlinkSync(installId, link);
    if (stat.isDirectory()) fs.renameSync(legacy, retired);
    try {
      fs.renameSync(link, legacy);
    } catch (err) {
      if (stat.isDirectory()) fs.renameSync(retired, legacy);
      throw err;
    }
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
  return true;
}

function newestWriteMs(dir: string): number {
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory()) return stat.mtimeMs;
  return fs
    .readdirSync(dir)
    .reduce((newest, name) => Math.max(newest, newestWriteMs(path.join(dir, name))), stat.mtimeMs);
}

function isRegularFile(file: string): boolean {
  try {
    return fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() === true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOTDIR') return false;
    throw err;
  }
}

function holdsInstalledVersion(dir: string): boolean {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .some(
      (child) =>
        child.isDirectory() &&
        PLUGIN_MANIFEST_PATHS.some((manifest) => isRegularFile(path.join(dir, child.name, manifest))),
    );
}

/** Put the previous copy of an interrupted swap back when its folder is still empty. */
function settleAbandonedSwap(cache: string, staging: string): 'none' | 'kept' | string {
  const previous = path.join(staging, 'old');
  if (!fs.existsSync(previous)) return 'none';
  let swapTarget: string;
  try {
    swapTarget = fs.readFileSync(path.join(staging, SWAP_TARGET_FILE), 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'kept';
    throw err;
  }
  if (
    !path.isAbsolute(swapTarget) ||
    !isInsidePath(cache, swapTarget) ||
    path.resolve(swapTarget) === path.resolve(cache)
  ) {
    return 'kept';
  }
  if (fs.lstatSync(swapTarget, { throwIfNoEntry: false })) return 'none';
  fs.renameSync(previous, swapTarget);
  return path.relative(cache, swapTarget);
}

function sweepStaging(target: string, now: number): PluginCacheStagingSweep {
  const sweep: PluginCacheStagingSweep = { target, leftovers: [], inFlight: [], restored: [], errors: [] };
  const describe = (err: unknown) => (err instanceof Error ? err.message : String(err));
  let marketplaces: fs.Dirent[];
  try {
    marketplaces = fs.readdirSync(target, { withFileTypes: true });
    // eslint-disable-next-line no-catch-all/no-catch-all -- abort the sweep: a cache that cannot be read is reported, nothing is removed
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') sweep.errors.push(`read-cache:${describe(err)}`);
    return sweep;
  }
  for (const marketplace of marketplaces) {
    if (!marketplace.isDirectory()) continue;
    const marketplaceDir = path.join(target, marketplace.name);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(marketplaceDir, { withFileTypes: true });
      // eslint-disable-next-line no-catch-all/no-catch-all -- refuse to sweep this marketplace: the error is reported, nothing is removed
    } catch (err) {
      sweep.errors.push(`${marketplace.name}:read-cache:${describe(err)}`);
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const ours = SYNC_STAGING.test(entry.name);
      if (!ours && !CODEX_INSTALL_STAGING.test(entry.name)) continue;
      const relative = `${marketplace.name}/${entry.name}`;
      const staging = path.join(marketplaceDir, entry.name);
      try {
        if (ours) {
          // Every writer of this cache holds the sweep's lock, so staging of ours found here was abandoned.
          const outcome = settleAbandonedSwap(target, staging);
          if (outcome === 'kept') {
            sweep.errors.push(`${relative}:holds-a-previous-copy-with-no-valid-target`);
            continue;
          }
          if (outcome !== 'none') sweep.restored.push(outcome);
          fs.rmSync(staging, { recursive: true, force: true });
          sweep.leftovers.push(relative);
          continue;
        }
        // A plugin may itself be named like Codex's staging; its version folders carry a manifest directly.
        if (holdsInstalledVersion(staging)) continue;
        if (now - newestWriteMs(staging) < STAGING_LEFTOVER_MIN_AGE_MS) {
          sweep.inFlight.push(relative);
          continue;
        }
        fs.rmSync(staging, { recursive: true, force: true });
        sweep.leftovers.push(relative);
        // eslint-disable-next-line no-catch-all/no-catch-all -- refuse to remove this folder: the error is reported and the folder kept
      } catch (err) {
        sweep.errors.push(`${relative}:remove-leftover:${describe(err)}`);
      }
    }
  }
  return sweep;
}
