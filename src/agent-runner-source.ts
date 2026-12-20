/**
 * Snapshots `container/agent-runner/src` once at host boot (copy, then atomic rename) and serves it as every spawn's
 * /app/src, so a `git pull` never changes what the next spawn loads before a restart. The deps hash of the
 * package.json and bun.lock beside it is captured at the same moment: it is what the image's baked node_modules must
 * match for that snapshot. Pruning is separate and only removes a snapshot no running container mounts: a bind mount
 * pins the directory, not its entries. `NANOCLAW_AGENT_RUNNER_SRC_LIVE=1` mounts the checkout directly for local dev.
 */
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';

import { DATA_DIR, REPO_ROOT } from './config.js';
import { runningContainerMounts } from './container-mounts.js';
import { log } from './log.js';

const DEFAULT_SOURCE_DIR = path.join(REPO_ROOT, 'container', 'agent-runner', 'src');

let activePath: string | undefined;
let activePackageDir: string | undefined;
let bootDepsHash: string | null = null;
let activationCounter = 0;

/** sha256(sha256(package.json) || sha256(bun.lock)), 16 hex chars; must stay byte-identical to container/build.sh. */
export function agentRunnerDepsHash(pkg: Buffer | string, lock: Buffer | string): string {
  const pkgHash = createHash('sha256').update(pkg).digest('hex');
  const lockHash = createHash('sha256').update(lock).digest('hex');
  return createHash('sha256')
    .update(pkgHash + lockHash)
    .digest('hex')
    .slice(0, 16);
}

/** The directory holding the runner's package.json and bun.lock: the parent of the source this host snapshots. */
export function agentRunnerPackageDir(): string {
  return activePackageDir ?? path.dirname(DEFAULT_SOURCE_DIR);
}

/** The deps hash of the runner source spawns mount, or null when they mount the checkout itself. */
export function bootAgentRunnerDepsHash(): string | null {
  return bootDepsHash;
}

/** Null, loudly, when either file cannot be read: the drift check then hashes the checkout's files at each spawn. */
function readDepsHash(packageDir: string): string | null {
  try {
    return agentRunnerDepsHash(
      fs.readFileSync(path.join(packageDir, 'package.json')),
      fs.readFileSync(path.join(packageDir, 'bun.lock')),
    );
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuses the boot baseline, loudly: the drift check then hashes the checkout's files at each spawn, as it did before boot baselines
  } catch (err) {
    log.warn('agent-runner source: deps unreadable at boot; the drift check reads them from the checkout instead', {
      packageDir,
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

function countFiles(dir: string): number {
  let count = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    count += entry.isDirectory() ? countFiles(full) : 1;
  }
  return count;
}

function bootStamp(): string {
  // Sortable, and unique even for two activations in one millisecond.
  const compact = new Date().toISOString().replace(/[-:]/g, '');
  activationCounter += 1;
  return `${compact}-${process.pid}-${activationCounter}`;
}

export function activateAgentRunnerSource(opts?: { sourceDir?: string; dataDir?: string; live?: boolean }): string {
  const sourceDir = opts?.sourceDir ?? DEFAULT_SOURCE_DIR;
  const dataDir = opts?.dataDir ?? DATA_DIR;
  const live = opts?.live ?? process.env.NANOCLAW_AGENT_RUNNER_SRC_LIVE === '1';

  activePackageDir = path.dirname(sourceDir);
  bootDepsHash = null;
  if (live) {
    activePath = sourceDir;
    log.info('agent-runner source: mounting live checkout (NANOCLAW_AGENT_RUNNER_SRC_LIVE=1)', {
      path: sourceDir,
    });
    return activePath;
  }

  const root = path.join(dataDir, 'agent-runner-src');
  const stamp = bootStamp();
  const finalDir = path.join(root, stamp);
  const tmpDir = path.join(root, `${stamp}.tmp`);

  const depsHash = readDepsHash(activePackageDir);
  try {
    fs.mkdirSync(root, { recursive: true });
    fs.cpSync(sourceDir, tmpDir, { recursive: true });
    // Atomic on one filesystem: no spawn ever sees a partial copy.
    fs.renameSync(tmpDir, finalDir);

    activePath = finalDir;
    bootDepsHash = depsHash;
    log.info('agent-runner source: snapshot activated', { path: finalDir, files: countFiles(finalDir), depsHash });
    return activePath;
  } catch (err) {
    // Never throw out of boot: fall back to mounting the checkout directly.
    log.error('agent-runner source: snapshot failed, falling back to the checkout', {
      err: err instanceof Error ? err.message : String(err),
    });
    activePath = sourceDir;
    return activePath;
  }
}

export function agentRunnerSourcePath(): string {
  return activePath ?? DEFAULT_SOURCE_DIR;
}

/**
 * Remove every snapshot except the active one and any a running container mounts (read from docker, so adopted
 * containers count). Best-effort: failures are logged, never thrown. Call only after the boot quiescence door has
 * proved its stop set gone.
 */
export function pruneAgentRunnerSnapshots(opts?: {
  dataDir?: string;
  referencedPaths?: () => Set<string> | null;
}): void {
  const dataDir = opts?.dataDir ?? DATA_DIR;
  const referencedPathsFn = opts?.referencedPaths ?? runningContainerMountSet;
  const root = path.join(dataDir, 'agent-runner-src');

  let entries: string[];
  try {
    entries = fs.readdirSync(root);
  } catch {
    return; // nothing snapshotted yet (or dataDir doesn't exist) — nothing to prune
  }

  const referenced = referencedPathsFn();
  if (referenced === null) {
    log.warn('agent-runner source: skipping snapshot pruning this pass — referenced-mounts check failed');
    return;
  }

  const activeBasename = activePath ? path.basename(activePath) : undefined;
  for (const entry of entries) {
    if (entry === activeBasename) continue;
    const full = path.join(root, entry);
    if (referenced.has(full)) continue;
    try {
      fs.rmSync(full, { recursive: true, force: true });
    } catch (err) {
      log.warn('agent-runner source: failed to remove a stale snapshot', {
        path: full,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/** Null (never an empty set) when docker cannot be queried, so a hiccup prunes nothing. */
function runningContainerMountSet(): Set<string> | null {
  const mounts = runningContainerMounts();
  return mounts === null ? null : new Set(mounts);
}

export function resetAgentRunnerSourceForTesting(): void {
  activePath = undefined;
  activePackageDir = undefined;
  bootDepsHash = null;
  activationCounter = 0;
}
