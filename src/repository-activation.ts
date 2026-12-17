/**
 * Adopt a legacy workgroup-shared checkout as the host canonical (`data/repositories/<wg>/<repo>`). MOVES rather
 * than re-clones: local-only commits, unpushed branches and tags exist nowhere else. Dirty state is copied aside
 * first, never discarded.
 */
import fs from 'fs';
import path from 'path';

import { DATA_DIR } from './config.js';
import { log } from './log.js';
import { notSelfContained, type LegacyCheckout } from './repository-activation-ops.js';
import { activationOps } from './repository-activation-sandbox.js';
import {
  assertRepositoryName,
  assertWorkgroupId,
  canonicalRepoDir,
  readOriginPin,
  repositoriesRoot,
  withHostRepositoryLock,
  writeOriginPin,
} from './repository-workspaces.js';

export type { LegacyCheckout } from './repository-activation-ops.js';
export { normalizeGitHubOrigin } from './repository-activation-ops.js';

export interface RepositoryActivationPlan {
  workgroupId: string;
  legacyRoot: string;
  canonicalRoot: string;
  adopt: LegacyCheckout[];
  skip: LegacyCheckout[];
}

export interface RepositoryActivationResult {
  repo: string;
  canonicalPath: string;
  origin: string;
  preservedStatePath: string | null;
  preservedFileCount: number;
  prunedWorktrees: number;
  detachedAt: string;
  /** Paths still dirty after detaching. Non-empty blocks canonical refresh. */
  residue: string[];
}

export function workgroupLegacyRoot(workgroupId: string, dataDir: string = DATA_DIR): string {
  assertWorkgroupId(workgroupId);
  return path.join(path.resolve(dataDir), 'workgroups', workgroupId);
}

/**
 * Linked worktrees of this checkout that still exist on the host. The sandbox must see them too, or its
 * `worktree prune` would drop records the host's prune keeps.
 */
function hostLinkedWorktrees(checkoutPath: string): string[] {
  const records = path.join(checkoutPath, '.git', 'worktrees');
  let names: string[];
  try {
    names = fs.readdirSync(records);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const present: string[] = [];
  for (const name of names) {
    const record = path.join(records, name);
    // A record that is not a directory with a regular gitdir file is one Git's prune drops too.
    if (!fs.lstatSync(record).isDirectory()) continue;
    let fd: number;
    try {
      // Non-blocking, so a FIFO planted in the agent-writable .git cannot hang the open.
      fd = fs.openSync(
        path.join(record, 'gitdir'),
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
      );
    } catch (err) {
      if (['ENOENT', 'ELOOP'].includes((err as NodeJS.ErrnoException).code ?? '')) continue;
      throw err;
    }
    let pointer: string;
    try {
      if (!fs.fstatSync(fd).isFile()) continue;
      const buffer = Buffer.alloc(4096);
      pointer = buffer
        .subarray(0, fs.readSync(fd, buffer, 0, buffer.length, 0))
        .toString('utf8')
        .trim();
    } finally {
      fs.closeSync(fd);
    }
    const owner = path.dirname(path.resolve(record, pointer));
    if (fs.existsSync(owner)) present.push(owner);
  }
  return present;
}

/** One checkout's classification: a sandbox that fails or a host-visible linked worktree skips it, never the plan. */
async function classifyInSandbox(repo: string, checkoutPath: string, legacyRoot: string): Promise<LegacyCheckout> {
  const linked = fs.lstatSync(path.join(checkoutPath, '.git')).isFile();
  const unread: LegacyCheckout = {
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
  let checkout: LegacyCheckout;
  try {
    const classified = await activationOps.run({ op: 'classify', repo, path: checkoutPath }, [legacyRoot]);
    if (classified.op !== 'classify') throw new Error(`answered ${classified.op}`);
    // The answer comes from code that ran beside the checkout's own programs: identity is the host's.
    checkout = { ...classified.checkout, repo, path: checkoutPath, linked };
    return checkout;
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: a checkout that cannot be classified is skipped, never adopted, and the reason is shown
  } catch (err) {
    return {
      ...unread,
      reason: `could not be classified in the git sandbox: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/** One canonical per origin; duplicate clones are skipped and recreated as topic worktrees on demand. */
export async function planRepositoryActivation(
  workgroupId: string,
  dataDir: string = DATA_DIR,
): Promise<RepositoryActivationPlan> {
  const legacyRoot = workgroupLegacyRoot(workgroupId, dataDir);
  const plan: RepositoryActivationPlan = {
    workgroupId,
    legacyRoot,
    canonicalRoot: path.join(repositoriesRoot(dataDir), workgroupId),
    adopt: [],
    skip: [],
  };
  if (!fs.existsSync(legacyRoot)) return plan;

  const candidates: LegacyCheckout[] = [];
  for (const entry of fs
    .readdirSync(legacyRoot, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const checkoutPath = path.join(legacyRoot, entry.name);
    if (!fs.existsSync(path.join(checkoutPath, '.git'))) continue;
    try {
      assertRepositoryName(entry.name);
    } catch {
      continue;
    }
    candidates.push(await classifyInSandbox(entry.name, checkoutPath, legacyRoot));
  }

  const byOrigin = new Map<string, LegacyCheckout[]>();
  for (const candidate of candidates) {
    if (!candidate.reusable || !candidate.origin) {
      plan.skip.push(candidate);
      continue;
    }
    const bucket = byOrigin.get(candidate.origin) ?? [];
    bucket.push(candidate);
    byOrigin.set(candidate.origin, bucket);
  }

  for (const [origin, bucket] of byOrigin) {
    const remoteName = origin.split('/').at(-1) ?? '';
    // Named after the remote, else the most irreplaceable state.
    const chosen =
      bucket.find((candidate) => candidate.repo === remoteName) ??
      [...bucket].sort(
        (a, b) =>
          b.unpushedBranches - a.unpushedBranches ||
          b.localOnlyCommits - a.localOnlyCommits ||
          a.repo.localeCompare(b.repo),
      )[0]!;
    plan.adopt.push(chosen);
    for (const other of bucket) {
      if (other === chosen) continue;
      plan.skip.push({
        ...other,
        reusable: false,
        reason:
          other.unpushedBranches > 0 || other.localOnlyCommits > 0
            ? `duplicate clone of ${origin}; canonical is ${chosen.repo} — local state listed above must be pushed or adopted manually`
            : `duplicate clone of ${origin}; canonical is ${chosen.repo}`,
      });
    }
  }
  plan.adopt.sort((a, b) => a.repo.localeCompare(b.repo));
  plan.skip.sort((a, b) => a.repo.localeCompare(b.repo));
  return plan;
}

function fsyncDir(target: string): void {
  const fd = fs.openSync(target, fs.constants.O_RDONLY);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

const SLASH = 0x2f;

/**
 * A listed name as checkout-relative bytes, refused unless it stays inside: it comes from the sandbox's answer, so
 * it is checked here rather than trusted. Git's trailing slash on a nested repository is dropped.
 */
function relativeName(encoded: string): Buffer {
  let name = Buffer.from(encoded, 'base64');
  if (name.toString('base64') !== encoded)
    throw new Error(`refusing a listed path that is not canonical base64: ${encoded}`);
  if (name.length > 1 && name[name.length - 1] === SLASH) name = name.subarray(0, -1);
  const segments: Buffer[] = [];
  for (let start = 0, end = name.indexOf(SLASH); ; start = end + 1, end = name.indexOf(SLASH, start)) {
    segments.push(name.subarray(start, end === -1 ? name.length : end));
    if (end === -1) break;
  }
  if (name.includes(0) || segments.some((segment) => ['', '.', '..'].includes(segment.toString('latin1')))) {
    throw new Error(`refusing to preserve a path escaping the checkout: ${name.toString('utf8')}`);
  }
  return name;
}

const under = (root: string, name: Buffer): Buffer => Buffer.concat([Buffer.from(`${root}${path.sep}`), name]);
const parentOf = (target: Buffer): Buffer => target.subarray(0, target.lastIndexOf(SLASH));

/**
 * Copies every listed uncommitted path aside by its raw bytes. Only a confirmed ENOENT counts as a deletion: any other
 * failure to read a path Git reported throws before anything is reset. A path reached through a symlinked or
 * non-directory parent is refused, so the copy never leaves the checkout.
 */
function preserveDirtyState(checkout: LegacyCheckout, destination: string): { copied: number; deleted: string[] } {
  let copied = 0;
  // A deletion has no bytes to copy but `reset --hard` resurrects it, so the manifest records it.
  const deleted: string[] = [];
  const copiedNames: string[] = [];
  for (const encoded of checkout.dirtyPathBytes) {
    const name = relativeName(encoded);
    for (let end = name.indexOf(SLASH); end !== -1; end = name.indexOf(SLASH, end + 1)) {
      const parent = fs.lstatSync(under(checkout.path, name.subarray(0, end)), { throwIfNoEntry: false });
      if (parent && (parent.isSymbolicLink() || !parent.isDirectory())) {
        throw new Error(`refusing to preserve a path under a non-directory parent: ${name.toString('utf8')}`);
      }
    }
    const source = under(checkout.path, name);
    const stat = fs.lstatSync(source, { throwIfNoEntry: false });
    if (!stat) {
      deleted.push(encoded);
      continue;
    }
    const target = under(destination, name);
    fs.mkdirSync(parentOf(target), { recursive: true, mode: 0o700 });
    if (stat.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(source, { encoding: 'buffer' }), target);
    } else if (stat.isDirectory()) {
      const text = new TextDecoder('utf-8', { fatal: true });
      // A nested repository: cpSync takes only string paths, so a name that is not UTF-8 is refused, not mangled.
      let sourceText: string;
      let targetText: string;
      try {
        sourceText = text.decode(source);
        targetText = text.decode(target);
      } catch (err) {
        throw new Error(`refusing to preserve a directory whose name is not UTF-8: ${name.toString('utf8')}`, {
          cause: err,
        });
      }
      fs.cpSync(sourceText, targetText, { recursive: true, dereference: false });
    } else if (!stat.isFile()) {
      // A FIFO would block the copy (and the held lock) forever; sockets and devices are not work to preserve.
      throw new Error(`refusing to preserve a path that is not a regular file: ${name.toString('utf8')}`);
    } else {
      fs.copyFileSync(source, target);
      fs.chmodSync(target, stat.mode & 0o777);
    }
    copiedNames.push(encoded);
    copied += 1;
  }

  const display = (names: string[]) => names.map((encoded) => Buffer.from(encoded, 'base64').toString('utf8'));
  fs.writeFileSync(
    path.join(destination, 'MANIFEST.json'),
    `${JSON.stringify(
      {
        version: 1,
        repo: checkout.repo,
        sourcePath: checkout.path,
        head: checkout.head,
        detached: checkout.detached,
        copied: display(copiedNames),
        revertedDeletions: display(deleted),
        copiedBytes: copiedNames,
        revertedDeletionBytes: deleted,
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
  return { copied, deleted };
}

/** The caller owns quiescence: every workgroup container must be stopped and fenced (this moves a mounted dir). */
export async function activateCanonicalRepository(input: {
  workgroupId: string;
  checkout: LegacyCheckout;
  dataDir?: string;
}): Promise<RepositoryActivationResult> {
  const dataDir = input.dataDir ?? DATA_DIR;
  const { workgroupId, checkout } = input;
  if (!checkout.reusable || !checkout.origin) {
    throw new Error(`checkout is not adoptable: ${checkout.path}${checkout.reason ? ` (${checkout.reason})` : ''}`);
  }
  const canonical = canonicalRepoDir(workgroupId, checkout.repo, dataDir);
  const origin = checkout.origin;

  return withHostRepositoryLock(
    workgroupId,
    checkout.repo,
    async () => {
      if (fs.lstatSync(checkout.path, { throwIfNoEntry: false }) && notSelfContained(checkout.path)) {
        throw new Error(`checkout is not self-contained and cannot become the workgroup canonical: ${checkout.path}`);
      }
      const existingPin = readOriginPin(workgroupId, checkout.repo, dataDir);
      if (existingPin && (existingPin.kind === 'local-only' || existingPin.origin !== origin)) {
        throw new Error(`origin pin conflict for ${workgroupId}/${checkout.repo}`);
      }
      if (fs.existsSync(canonical)) {
        // A replay after a crash post-rename recognizes its own completed move, but only when provably so.
        const inspected =
          existingPin && !fs.existsSync(checkout.path)
            ? await activationOps.run({ op: 'inspect-canonical', path: canonical }, [path.dirname(canonical)])
            : null;
        if (inspected?.op === 'inspect-canonical' && inspected.origin === origin) {
          return {
            repo: checkout.repo,
            canonicalPath: canonical,
            origin,
            preservedStatePath: null,
            preservedFileCount: 0,
            prunedWorktrees: 0,
            detachedAt: inspected.head,
            residue: inspected.residue,
          };
        }
        throw new Error(`canonical already exists and was left untouched: ${canonical}`);
      }

      const legacyRoot = workgroupLegacyRoot(workgroupId, dataDir);
      const liveWorktrees = hostLinkedWorktrees(checkout.path);
      const outside = liveWorktrees.filter((owner) => path.relative(legacyRoot, owner).startsWith('..'));
      if (outside.length > 0) {
        throw new Error(`linked worktree(s) of ${checkout.path} outside the legacy root: ${outside.join(', ')}`);
      }

      let preservedStatePath: string | null = null;
      let preservedFileCount = 0;
      let deleted: string[] = [];
      if (checkout.dirtyPathBytes.length > 0) {
        preservedStatePath = path.join(
          path.resolve(dataDir),
          'repository-rescues',
          workgroupId,
          checkout.repo,
          `pre-canonical-${new Date().toISOString().replace(/[:.]/g, '-')}`,
        );
        fs.mkdirSync(preservedStatePath, { recursive: true, mode: 0o700 });
        ({ copied: preservedFileCount, deleted } = preserveDirtyState(checkout, preservedStatePath));
        fsyncDir(preservedStatePath);
        // Logged now: if a later step refuses or fails, this is the only record of where the copy went.
        log.info('Preserved uncommitted state before adopting a canonical', {
          workgroupId,
          repo: checkout.repo,
          preservedStatePath,
          preservedFileCount,
        });
      }

      const step = await activationOps.run(
        { op: 'prepare', path: checkout.path, preserved: checkout.dirtyPathBytes, deleted, liveWorktrees },
        [legacyRoot],
      );
      if (step.op !== 'prepare' || !step.prepared) {
        throw new Error(
          `checkout cannot become the workgroup canonical (${step.op === 'prepare' ? step.refused : 'no answer'}): ${checkout.path}`,
        );
      }
      const { worktreesBefore: before, worktreesAfter: after, remoteHead, detachedAt, residue } = step.prepared;
      if (!remoteHead) {
        log.warn('Canonical has no resolvable origin/HEAD; fresh topic worktrees will refuse', {
          workgroupId,
          repo: checkout.repo,
        });
      }
      // Different ignore rules at the target can leave files visible; reported, not thrown, since it blocks refresh.
      if (residue.length > 0) {
        log.warn('Canonical is not clean after detaching; canonical refresh will refuse until resolved', {
          workgroupId,
          repo: checkout.repo,
          residue: residue.slice(0, 20),
          residueCount: residue.length,
        });
      }

      // Pin first: a pin without a canonical reconciles; a canonical without a pin refuses every spawn.
      writeOriginPin(workgroupId, checkout.repo, { origin, repositoryId: origin }, dataDir);
      fs.mkdirSync(path.dirname(canonical), { recursive: true, mode: 0o700 });
      fs.renameSync(checkout.path, canonical);
      fsyncDir(path.dirname(canonical));
      fsyncDir(path.dirname(checkout.path));

      log.info('Adopted workgroup canonical repository', {
        workgroupId,
        repo: checkout.repo,
        from: checkout.path,
        to: canonical,
        preservedStatePath,
        preservedFileCount,
        prunedWorktrees: Math.max(0, before - after),
      });

      return {
        repo: checkout.repo,
        canonicalPath: canonical,
        origin,
        preservedStatePath,
        preservedFileCount,
        prunedWorktrees: Math.max(0, before - after),
        detachedAt,
        residue,
      };
    },
    dataDir,
  );
}

export async function rollbackCanonicalRepository(input: {
  workgroupId: string;
  repo: string;
  dataDir?: string;
}): Promise<{ repo: string; restoredPath: string }> {
  const dataDir = input.dataDir ?? DATA_DIR;
  const canonical = canonicalRepoDir(input.workgroupId, input.repo, dataDir);
  const legacy = path.join(workgroupLegacyRoot(input.workgroupId, dataDir), input.repo);

  return withHostRepositoryLock(
    input.workgroupId,
    input.repo,
    async () => {
      if (!fs.existsSync(canonical)) throw new Error(`no canonical to roll back: ${canonical}`);
      if (fs.existsSync(legacy)) throw new Error(`legacy path is occupied and was left untouched: ${legacy}`);
      fs.mkdirSync(path.dirname(legacy), { recursive: true });
      fs.renameSync(canonical, legacy);
      fsyncDir(path.dirname(legacy));
      fsyncDir(path.dirname(canonical));
      try {
        fs.unlinkSync(
          path.join(path.resolve(dataDir), 'repository-state', input.workgroupId, input.repo, 'origin.json'),
        );
      } catch {
        // An absent pin is already the rolled-back state.
      }
      log.info('Rolled back workgroup canonical repository', { workgroupId: input.workgroupId, repo: input.repo });
      return { repo: input.repo, restoredPath: legacy };
    },
    dataDir,
  );
}
