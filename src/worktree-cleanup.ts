/**
 * Conservative cleanup for host-owned per-topic checkouts. Never talks to a remote. A linked checkout is eligible
 * only when every DB participant is inactive, Git proves the tree clean with no commits absent from local remote
 * refs, the branch is merged into origin/HEAD or gone from the fetched origin namespace, and the topic has been
 * idle seven days; only the exact generated topic branch is removed. A branch clone (`.git` a directory), even in an
 * open topic, is quarantined and trashed once the topic is not busy, nothing mounts it, it is seven days idle, and a
 * proof covers every local ref, HEAD and the stash, less the tags the host recorded when it built the clone.
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

import { DATA_DIR, GROUPS_DIR } from './config.js';
import { mountRelation, relationToMounts, runningContainerMounts } from './container-mounts.js';
import { isContainerRunning, isContainerSpawning } from './container-runner.js';
import { withCentralSync, withRawDb } from './db/central-lease.js';
// The busy probe uses the mailbox's synchronous read funnel rather than an async mailbox session. Not on the raw-access allowlist: the remaining
// inbound touches are `fs.existsSync` on paths, not opens.
import { readSessionOutbound, sessionMailboxPath } from './modules/mailbox/index.js';
import { onHostShutdown, onHostStart } from './host-lifecycle.js';
import { linkedWorktreeOps } from './linked-worktree-sandbox.js';
import { log } from './log.js';
import {
  canonicalRepoDir,
  checkoutInheritedTagsPath,
  defaultTopicBranch,
  listTopicCheckouts,
  parseCheckoutDirName,
  readCheckoutInheritedTags,
  resolveRepositoryWorkUnit,
  topicStateDir,
  topicWorktreesDir,
  transferTombstonesDir,
  withHostRepositoryLock,
  withRepositoryLifecycleClaims,
  type CheckoutShape,
  type RepositoryWorkUnit,
  type TopicCheckout,
  atomicJson,
  repositoriesRoot,
} from './repository-workspaces.js';

import {
  GITFILE_MAX_BYTES,
  isWorktreeLocked,
  linkedAdminDir,
  PROOF_CRASHED,
  safeDirectories,
} from './checkout-proof.js';
import {
  openCheckoutProofs,
  PROOF_SANDBOX_FAILED,
  PROOFS_CLOSED,
  type CheckoutProof,
  type CheckoutProofs,
} from './checkout-proof-worker.js';
import { dirSizeBytes, sessionWasReclaimed } from './storage-manager.js';

const CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;
const STARTUP_DELAY_MS = 60_000;
const MINIMUM_IDLE_DAYS = 7;
const STALE_WARNING_DAYS = 30;
const DEFAULT_TOPIC_IDLE_RECLAIM_DAYS = 14;
/**
 * Twice the topic floor: nothing closes a clone the way a session close retires a topic, so idleness is the only
 * signal. Directory mtime, not a deep walk: the git proof classifies deep edits.
 */
const CLONE_IDLE_RECLAIM_DAYS = 14;

let warnedBadIdleReclaimDays = false;

/**
 * Topics whose open participants have been idle this long also count as side-(a) evidence; 0 disables. Unset means
 * the default (14); any value that is not a plain non-negative integer ("" included) DISABLES it, so a typo meant
 * to turn it off never turns it on. Warns once per process.
 */
function topicIdleReclaimDays(): number {
  const raw = process.env.NANOCLAW_TOPIC_IDLE_RECLAIM_DAYS;
  if (raw === undefined) return DEFAULT_TOPIC_IDLE_RECLAIM_DAYS;
  if (/^\d+$/.test(raw)) return Number(raw);
  if (!warnedBadIdleReclaimDays) {
    warnedBadIdleReclaimDays = true;
    log.warn('Worktree cleanup: invalid NANOCLAW_TOPIC_IDLE_RECLAIM_DAYS, disabling idle reclaim', { value: raw });
  }
  return 0;
}

/** An unparseable timestamp fails closed (treated as just-now). */
function daysSince(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? (Date.now() - ms) / 86_400_000 : 0;
}

interface TopicParticipant {
  sessionId: string;
  agentGroupId: string;
  status: string;
  /** COALESCE(last_active, created_at), ISO-8601 UTC. */
  idleSince: string;
  /** mtime of inbound.db (the durable admission write, which precedes last_active). */
  inboundMtimeMs: InboundMtime;
}

export interface TopicWorktreeTarget {
  workUnit: RepositoryWorkUnit;
  participants: TopicParticipant[];
  repo: string;
  worktreePath: string;
  shape: CheckoutShape;
  canonicalRepoPath: string;
}

interface SessionRow {
  session_id: string;
  agent_group_id: string;
  status: string;
  thread_id: string | null;
  messaging_group_id: string | null;
  platform_id: string | null;
  folder: string;
  workgroup_id: string;
  idle_since: string;
}

/** A topic's checkouts, or `null` when its worktrees root could not be read (counted and preserved, never empty). */
function readTopicCheckouts(worktreeRoot: string): TopicCheckout[] | null {
  try {
    return listTopicCheckouts(worktreeRoot);
  } catch (err) {
    log.warn('Worktree cleanup: worktrees root unreadable; preserving its topic', { directory: worktreeRoot, err });
    return null;
  }
}

type InboundMtime = number | 'absent' | 'unknown';

function inboundMtime(filePath: string): InboundMtime {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unknown';
  }
}

/**
 * The session inventory through `withRawDb`: synchronous and lease-only. This runs on the host timer, so a bare
 * raw SELECT could silently join a suspended `centralTransaction`. Readers take the lease for the read alone or
 * hold it across a recheck-then-trash span that must stay one synchronous turn.
 */
function sessionInventory(): SessionRow[] | null {
  try {
    return withRawDb(
      (db) =>
        db
          .prepare(
            `SELECT s.id AS session_id, s.agent_group_id, s.status, s.thread_id,
                s.messaging_group_id, mg.platform_id, ag.folder,
                COALESCE(ag.workgroup_id, ag.folder) AS workgroup_id,
                COALESCE(s.last_active, s.created_at) AS idle_since
           FROM sessions s
           JOIN agent_groups ag ON ag.id = s.agent_group_id
           LEFT JOIN messaging_groups mg ON mg.id = s.messaging_group_id`,
          )
          .all() as SessionRow[],
    );
  } catch (error) {
    log.error('Worktree cleanup: session inventory failed; preserving every topic', { error });
    return null;
  }
}

function readSessionInventory(): Promise<SessionRow[] | null> {
  return withCentralSync(() => sessionInventory(), 'worktree cleanup inventory');
}

function participantsByTopic(
  dataDir: string,
  rows: SessionRow[] | null,
): Map<string, { unit: RepositoryWorkUnit; participants: TopicParticipant[] }> {
  // A failed inventory is not evidence that nothing is live: preserve everything.
  if (rows === null) return new Map();

  const result = new Map<string, { unit: RepositoryWorkUnit; participants: TopicParticipant[] }>();
  for (const row of rows) {
    try {
      const unit = resolveRepositoryWorkUnit({
        workgroupId: row.workgroup_id,
        sessionId: row.session_id,
        platformId: row.platform_id,
        messagingGroupId: row.messaging_group_id,
        threadId: row.thread_id,
      });
      const key = topicStateDir(unit, dataDir);
      const current = result.get(key) ?? { unit, participants: [] };
      current.participants.push({
        sessionId: row.session_id,
        agentGroupId: row.agent_group_id,
        status: row.status,
        idleSince: row.idle_since,
        inboundMtimeMs: inboundMtime(
          sessionMailboxPath({ agentGroupId: row.agent_group_id, sessionId: row.session_id }, 'inbound'),
        ),
      });
      result.set(key, current);
    } catch (err) {
      log.warn('Worktree cleanup: invalid session repository identity; preserving it', {
        sessionId: row.session_id,
        err,
      });
    }
  }
  return result;
}

export interface DiscoveryResult {
  targets: TopicWorktreeTarget[];
  /** Entries whose names are not valid repository segments, located as `workgroup/work-unit/name`. */
  filteredNames: string[];
  unreadableRoots: number;
}

function discover(dataDir: string, rows: SessionRow[] | null): DiscoveryResult {
  const mapping = participantsByTopic(dataDir, rows);
  const targets: TopicWorktreeTarget[] = [];
  const filteredNames = new Set<string>();
  let unreadableRoots = 0;

  // Only DB-resolvable topics are candidates: missing metadata is never deletion authority.
  for (const [statePath, { unit, participants }] of mapping) {
    if (!fs.existsSync(statePath)) continue;
    const worktreeRoot = topicWorktreesDir(unit, dataDir);
    const checkouts = readTopicCheckouts(worktreeRoot);
    if (checkouts === null) {
      unreadableRoots += 1;
      continue;
    }
    // The worktrees root also holds the storage lease and a pnpm cache; the lister returns only names that parse
    // as `<repo>` or `<repo>@<slug>`. `SAFE_SEGMENT` is a path-traversal boundary and is not widened, but some
    // rejected names are real repos (`.github`), so every skipped directory is reported, not dropped.
    const listed = new Set(checkouts.map((checkout) => checkout.name));
    for (const name of safeDirectories(worktreeRoot) ?? []) {
      if (listed.has(name)) continue;
      filteredNames.add(`${unit.workgroupId}/${unit.kind}-${unit.id}/${name}`);
    }
    for (const checkout of checkouts) {
      targets.push({
        workUnit: unit,
        participants,
        repo: checkout.repo,
        worktreePath: checkout.path,
        shape: checkout.shape,
        canonicalRepoPath: canonicalRepoDir(unit.workgroupId, checkout.repo, dataDir),
      });
    }
  }
  return { targets, filteredNames: [...filteredNames].sort(), unreadableRoots };
}

function participantHasPersistedWork(participant: TopicParticipant, dataDir: string): boolean {
  // Session status is not proof persisted work completed: a continuation, processing claim or current tool
  // retains the worktree independently. Reclaimed means journaled AND inbound.db absent (as in
  // writeSessionMessageLocked): a CAS-lost journal line is still live, and a late inbound write can recreate the
  // root, but nothing recreates inbound.db.
  if (
    sessionWasReclaimed(participant.sessionId, path.join(dataDir, 'v2-sessions')) &&
    !fs.existsSync(
      sessionMailboxPath({ agentGroupId: participant.agentGroupId, sessionId: participant.sessionId }, 'inbound'),
    )
  ) {
    return false;
  }
  try {
    // 5s busy_timeout and hot-journal rollback: without rollback a SIGKILLed container's outbound.db fails every
    // read and would pin the worktree forever. No outbound.db counts as busy (fail closed).
    return (
      readSessionOutbound(
        { agentGroupId: participant.agentGroupId, sessionId: participant.sessionId },
        (mailbox) =>
          mailbox.getProcessingClaimRows().length > 0 ||
          Boolean(mailbox.getContainerState()?.current_tool) ||
          mailbox.hasWorkContinuation(),
        { busyTimeoutMs: 5000, recoverJournal: true },
      ) ?? true
    );
  } catch {
    // Unknown state fails closed.
    return true;
  }
}

function topicIsBusy(participants: TopicParticipant[], dataDir: string): boolean {
  if (participants.length === 0) return true;
  return participants.some(
    (participant) =>
      isContainerRunning(participant.sessionId) ||
      isContainerSpawning(participant.sessionId) ||
      participantHasPersistedWork(participant, dataDir),
  );
}

/**
 * Side (a): is topic ownership clear enough to consider collecting? Every owning row closed (or none), or else
 * EVERY row, closed ones included, idle at least idleReclaimDays: a session closed yesterday is recent activity.
 */
function sideAClear(
  participants: TopicParticipant[] | undefined,
  idleReclaimDays: number,
): { pass: boolean; viaIdle: boolean } {
  if (!participants || participants.length === 0) return { pass: true, viaIdle: false };
  if (participants.every((p) => p.status === 'closed')) return { pass: true, viaIdle: false };
  // `archiving` or any unrecognized/NULL status is transitional: refuse rather than ride a sibling's idle time.
  if (
    idleReclaimDays > 0 &&
    participants.every((p) => p.status === 'closed' || p.status === 'active') &&
    participants.every((p) => daysSince(p.idleSince) >= idleReclaimDays)
  ) {
    return { pass: true, viaIdle: true };
  }
  return { pass: false, viaIdle: false };
}

function transferReferencesPath(
  target: Pick<TopicWorktreeTarget, 'workUnit' | 'repo' | 'worktreePath'>,
  dataDir: string,
): boolean {
  const directory = transferTombstonesDir(target.workUnit.workgroupId, target.repo, dataDir);
  let files: fs.Dirent[];
  try {
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return true;
    files = fs.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
  const resolvedTarget = path.resolve(target.worktreePath);
  for (const entry of files) {
    if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith('.json')) return true;
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(directory, entry.name), 'utf8')) as {
        sourcePath?: unknown;
        destinationPath?: unknown;
      };
      if (
        (typeof parsed.sourcePath === 'string' && path.resolve(parsed.sourcePath) === resolvedTarget) ||
        (typeof parsed.destinationPath === 'string' && path.resolve(parsed.destinationPath) === resolvedTarget)
      ) {
        return true;
      }
    } catch {
      return true;
    }
  }
  return false;
}

function idleDays(directory: string): number {
  try {
    return (Date.now() - fs.statSync(directory).mtimeMs) / 86_400_000;
  } catch {
    return 0;
  }
}

export interface CloneCleanupDecision {
  collected: boolean;
  reason: string;
}

interface Liveness {
  mounts: string[] | null;
  cwds: string[] | null;
}

/** One mount and process-table read per pass; finalizeCloneCollection re-reads both after its rename. */
function passLiveness(): () => Liveness {
  let snapshot: Liveness | undefined;
  return () => (snapshot ??= { mounts: runningContainerMounts(), cwds: liveProcessCwds() });
}

async function cleanupOne(
  target: TopicWorktreeTarget,
  dataDir: string = DATA_DIR,
  liveness: () => Liveness = passLiveness(),
  proofs?: CheckoutProofs,
): Promise<CloneCleanupDecision | OrphanLinkedWorktree | undefined> {
  if (target.shape === 'clone') return cleanupCloneCheckout(target, dataDir, liveness, proofs);
  return cleanupLinkedCheckout(target, dataDir, liveness);
}

/**
 * A linked worktree cleanup cannot serve, because the canonical its directory name gives is gone. It is kept without
 * the sandbox and listed for an operator, with what its own gitfile says. The gitfile is agent-written, so a label
 * is only as strong as what the host can check:
 * - `canonical-elsewhere`: it names an admin dir inside this host's repositories whose own `gitdir` points back
 *   at this worktree; its work is still registered there.
 * - `registration-gone`: it names a registration in a repository that exists, but no admin dir there points back.
 * - `no-canonical`: the repository it names is gone too.
 * - `gitdir-unresolvable`: it names a path that is not a registration in this host's repositories (a container
 *   path, say), or one that could not be read.
 * - `gitfile-unreadable`: it has no readable gitfile.
 */
export interface OrphanLinkedWorktree {
  kind: 'orphan-linked-worktree';
  reason: 'canonical-elsewhere' | 'registration-gone' | 'no-canonical' | 'gitdir-unresolvable' | 'gitfile-unreadable';
  worktreePath: string;
  /** The repository the directory name gives. */
  canonical: string;
  /** The admin dir the worktree's own gitfile names, or null when it names nothing readable. */
  gitdir: string | null;
  firstSeen: string;
}

/** The operator's list of linked worktrees kept because their canonical is gone, rewritten every pass. */
export const ORPHAN_LINKED_WORKTREES_FILE = 'worktree-cleanup-orphans.json';

/** A host-owned path: anything but a confirmed absence is thrown, and the pass counts the target as failed. */
function exists(target: string): boolean {
  try {
    fs.lstatSync(target);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

/** A path an agent-written gitfile named: any error but a confirmed absence is reported, never thrown. */
function probe(target: string): 'present' | 'absent' | 'unknown' {
  try {
    fs.lstatSync(target);
    return 'present';
    // eslint-disable-next-line no-catch-all/no-catch-all -- deny: a path an agent named that cannot be read is reported as unknown, labelled unresolvable, and kept
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unknown';
  }
}

function pointsBack(admin: string, worktree: string): boolean {
  try {
    const stat = fs.lstatSync(path.join(admin, 'gitdir'));
    if (!stat.isFile() || stat.size > GITFILE_MAX_BYTES) return false;
    return fs.readFileSync(path.join(admin, 'gitdir'), 'utf8').trim() === path.join(worktree, '.git');
    // eslint-disable-next-line no-catch-all/no-catch-all -- deny: an unreadable back-pointer is no back-pointer, so the worktree is not called registered
  } catch {
    return false;
  }
}

/** Null when the canonical the directory name gives is there (the ordinary path). */
function orphanState(target: TopicWorktreeTarget, dataDir: string): OrphanLinkedWorktree | null {
  if (exists(target.canonicalRepoPath) && exists(path.join(target.canonicalRepoPath, '.git'))) return null;
  const gitdir = linkedAdminDir(target.worktreePath);
  // A registration is <repositories>/<workgroup>/<repo>/.git/worktrees/<name>, nothing shallower or deeper.
  const parts = gitdir === null ? [] : path.relative(repositoriesRoot(dataDir), gitdir).split(path.sep);
  const contained = parts.length === 5 && parts[0] !== '..' && parts[2] === '.git' && parts[3] === 'worktrees';
  let reason: OrphanLinkedWorktree['reason'];
  if (gitdir === null) {
    reason = 'gitfile-unreadable';
  } else if (!contained) {
    reason = 'gitdir-unresolvable';
  } else {
    const admin = probe(gitdir);
    const owner = probe(path.dirname(path.dirname(gitdir)));
    if (admin === 'unknown' || owner === 'unknown') reason = 'gitdir-unresolvable';
    else if (admin === 'present' && pointsBack(gitdir, target.worktreePath)) reason = 'canonical-elsewhere';
    else if (owner === 'present') reason = 'registration-gone';
    else reason = 'no-canonical';
  }
  return {
    kind: 'orphan-linked-worktree',
    reason,
    worktreePath: target.worktreePath,
    canonical: target.canonicalRepoPath,
    gitdir,
    firstSeen: new Date().toISOString(),
  };
}

function isOrphanEntry(value: unknown): value is OrphanLinkedWorktree {
  const entry = value as Partial<OrphanLinkedWorktree> | null;
  return (
    typeof entry === 'object' &&
    entry !== null &&
    typeof entry.worktreePath === 'string' &&
    typeof entry.firstSeen === 'string'
  );
}

/**
 * Rewrites the list to this pass's orphans, keeping each one's first sighting, and warns once per worktree when it
 * first appears, so an orphan is reported once rather than as a sandbox failure every pass.
 */
function recordOrphanLinkedWorktrees(dataDir: string, found: OrphanLinkedWorktree[], degraded: boolean): void {
  const file = path.join(dataDir, ORPHAN_LINKED_WORKTREES_FILE);
  let previous: OrphanLinkedWorktree[] = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { orphans?: OrphanLinkedWorktree[] };
    previous = Array.isArray(parsed.orphans) ? parsed.orphans.filter(isOrphanEntry) : [];
    // eslint-disable-next-line no-catch-all/no-catch-all -- deny: an unreadable list is rewritten from this pass's findings; it decides nothing kept or removed
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn('Worktree cleanup: orphan list unreadable; rewriting it', { file, err });
    }
  }
  const seen = new Map(previous.map((entry) => [entry.worktreePath, entry.firstSeen]));
  // A pass that could not see every topic (a failed inventory, an unreadable root) did not look for the rest, so
  // entries it did not find stay while their worktree is still on disk.
  const carried = degraded
    ? previous.filter(
        (entry) => !found.some((f) => f.worktreePath === entry.worktreePath) && probe(entry.worktreePath) !== 'absent',
      )
    : [];
  const orphans = [...found, ...carried]
    .map((entry) => ({ ...entry, firstSeen: seen.get(entry.worktreePath) ?? entry.firstSeen }))
    .sort((a, b) => a.worktreePath.localeCompare(b.worktreePath));
  for (const entry of orphans.filter((entry) => !seen.has(entry.worktreePath))) {
    log.warn(
      'Worktree cleanup: linked worktree has no canonical it can be served from; kept and listed for an operator',
      {
        reason: entry.reason,
        worktreePath: entry.worktreePath,
        canonical: entry.canonical,
        gitdir: entry.gitdir,
        list: file,
      },
    );
  }
  if (orphans.length === 0 && previous.length === 0) return;
  atomicJson(file, { version: 1, orphans });
}

/**
 * The dir's own mtime misses a commit, a checkout or an index refresh, so the Git activity files count too: in
 * `.git` for a clone, in the admin dir its gitfile names for a linked worktree.
 */
const CHECKOUT_ACTIVITY_FILES = ['HEAD', 'index', path.join('logs', 'HEAD')];
/** A failed clone proof is reused while its activity files are unchanged, at most this long (a push moves none). */
const FAILED_PROOF_REUSE_MS = 24 * 60 * 60 * 1000;
const failedCloneProofs = new Map<string, { signature: string; at: number; reason: string; path?: string }>();

function checkoutActivityMtimes(checkoutPath: string): number[] | null {
  const dotGit = fs.lstatSync(path.join(checkoutPath, '.git'), { throwIfNoEntry: false });
  const gitDir = dotGit?.isFile() ? linkedAdminDir(checkoutPath) : path.join(checkoutPath, '.git');
  if (gitDir === null) return null;
  const mtimes: number[] = [];
  for (const file of [checkoutPath, ...CHECKOUT_ACTIVITY_FILES.map((name) => path.join(gitDir, name))]) {
    try {
      mtimes.push(fs.lstatSync(file).mtimeMs);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
      mtimes.push(0);
    }
  }
  return mtimes;
}

function checkoutIdleDays(checkoutPath: string): number {
  const newest = Math.max(0, ...(checkoutActivityMtimes(checkoutPath) ?? [Date.now()]));
  return newest === 0 ? 0 : (Date.now() - newest) / 86_400_000;
}

function checkoutActivitySignature(target: TopicWorktreeTarget): string {
  return JSON.stringify(checkoutActivityMtimes(target.worktreePath));
}

function reusableProofFailure(
  target: TopicWorktreeTarget,
  signature: string,
): { ok: false; reason: string; path?: string } | null {
  const prior = failedCloneProofs.get(target.worktreePath);
  if (!prior || prior.signature !== signature || Date.now() - prior.at >= FAILED_PROOF_REUSE_MS) return null;
  return { ok: false, reason: prior.reason, ...(prior.path === undefined ? {} : { path: prior.path }) };
}

function recordCloneProofFailure(target: TopicWorktreeTarget, signature: string, proof: CheckoutProof): void {
  // No proof was given, so there is no refusal to reuse: the next pass asks again.
  if (
    proof.reason === PROOF_SANDBOX_FAILED ||
    proof.reason === PROOFS_CLOSED ||
    proof.reason.startsWith(PROOF_CRASHED)
  ) {
    return;
  }
  failedCloneProofs.set(target.worktreePath, { signature, at: Date.now(), reason: proof.reason, path: proof.path });
  if (proof.path !== undefined) {
    log.info('Worktree cleanup: keeping a clone for an ignored path the proof does not take', {
      path: target.worktreePath,
      reason: proof.reason,
      file: proof.path,
    });
  }
}

/**
 * The topic-clone proof, with `liveTopic`: plain `status` calls an ignored export, a `.env` or an edit behind an
 * index flag clean, and an open topic may still want them, so each of those refuses.
 */
async function cloneCheckoutProof(
  target: TopicWorktreeTarget,
  proofs: CheckoutProofs = openCheckoutProofs(),
): Promise<CheckoutProof> {
  const signature = checkoutActivitySignature(target);
  const reused = reusableProofFailure(target, signature);
  if (reused !== null) return reused;
  const proof = await disposability.proveCheckoutDisposable(
    {
      path: target.worktreePath,
      shape: target.shape,
      inheritedTagsRecord: checkoutInheritedTagsPath(target.worktreePath),
      liveTopic: true,
    },
    proofs,
  );
  if (proof.ok) failedCloneProofs.delete(target.worktreePath);
  else recordCloneProofFailure(target, signature, proof);
  return proof;
}

function cloneCheckoutRefusal(target: TopicWorktreeTarget, dataDir: string, liveness: () => Liveness): string | null {
  if (checkoutIdleDays(target.worktreePath) < MINIMUM_IDLE_DAYS) return 'recent';
  if (transferReferencesPath(target, dataDir)) return 'transfer-referenced';
  if (topicIsBusy(target.participants, dataDir)) return 'topic-busy';
  const { mounts, cwds } = liveness();
  if (mounts === null) return 'runtime-unreadable';
  if (relationToMounts(target.worktreePath, mounts) !== 'clear') return 'container-mounted';
  if (cwds === null) return 'process-table-unreadable';
  if (processRootedIn(target.worktreePath, cwds)) return 'process-rooted';
  return null;
}

export interface CloneCheckoutPreview {
  examined: number;
  collectable: Array<{ path: string; bytes: number }>;
  refusals: Record<string, number>;
}

/** The clone branch's decisions without the quarantine or the trash; `null` when the session inventory failed. */
export async function previewCloneCheckoutCleanup(dataDir: string = DATA_DIR): Promise<CloneCheckoutPreview | null> {
  const rows = await readSessionInventory();
  if (rows === null) return null;
  const liveness = passLiveness();
  const preview: CloneCheckoutPreview = { examined: 0, collectable: [], refusals: {} };
  for (const target of discover(dataDir, rows).targets.filter((entry) => entry.shape === 'clone')) {
    preview.examined += 1;
    const refused = cloneCheckoutRefusal(target, dataDir, liveness);
    const proof = refused === null ? await cloneCheckoutProof(target) : null;
    if (proof?.ok) {
      preview.collectable.push({ path: target.worktreePath, bytes: dirSizeBytes(target.worktreePath) });
    } else {
      const reason = refused ?? proof!.reason;
      preview.refusals[reason] = (preview.refusals[reason] ?? 0) + 1;
    }
  }
  return preview;
}

/**
 * The clone branch of worktree cleanup, per checkout even in an open topic: a clone with every ref on origin and no
 * kept ignored file is rebuilt by repository_checkout. It needs the topic not busy, nothing mounting or standing in
 * the checkout, MINIMUM_IDLE_DAYS idle, and cloneCheckoutProof; then quarantine, re-prove the
 * moved copy, and trash. Every check re-runs under the lifecycle claim and repository lock repository_checkout
 * holds, so a checkout request cannot reuse the directory mid-collection.
 */
async function cleanupCloneCheckout(
  target: TopicWorktreeTarget,
  dataDir: string,
  liveness: () => Liveness,
  proofs?: CheckoutProofs,
): Promise<CloneCleanupDecision> {
  const context = {
    workgroupId: target.workUnit.workgroupId,
    workUnit: target.workUnit.key,
    repo: target.repo,
    path: target.worktreePath,
  };
  const refusal = (): string | null => cloneCheckoutRefusal(target, dataDir, liveness);
  const early = refusal();
  if (early) return { collected: false, reason: early };

  return withRepositoryLifecycleClaims([target.workUnit], () =>
    withHostRepositoryLock(
      target.workUnit.workgroupId,
      target.repo,
      async (): Promise<CloneCleanupDecision> => {
        const late = refusal();
        if (late) return { collected: false, reason: late };
        const proof = await cloneCheckoutProof(target, proofs);
        if (!proof.ok) {
          if (checkoutIdleDays(target.worktreePath) >= STALE_WARNING_DAYS) {
            log.warn('Worktree cleanup: preserving stale clone checkout', {
              ...context,
              reason: proof.reason,
              file: proof.path,
            });
          }
          return { collected: false, reason: proof.reason };
        }
        const finalized = await finalizeCloneCollection(
          { path: target.worktreePath },
          dataDir,
          'topic-checkout',
          checkoutInheritedTagsPath(target.worktreePath),
          proofs,
        );
        if (!finalized.ok) return { collected: false, reason: finalized.reason ?? 'finalize-refused' };
        log.info('Worktree cleanup: trashed an idle clean pushed clone checkout', context);
        return { collected: true, reason: proof.reason };
      },
      dataDir,
    ),
  );
}

/**
 * A linked worktree, removed through the git sandbox: the same refusals as a clone (busy, mounted, process-rooted,
 * recent, transfer), then, under the lifecycle claim and the repository lock, one sandbox that proves the worktree
 * at HEAD as a clone is proved, applies the branch policy, and runs `git worktree remove` without --force.
 */
async function cleanupLinkedCheckout(
  target: TopicWorktreeTarget,
  dataDir: string,
  liveness: () => Liveness,
): Promise<OrphanLinkedWorktree | undefined> {
  const context = {
    workgroupId: target.workUnit.workgroupId,
    workUnit: target.workUnit.key,
    repo: target.repo,
    worktreePath: target.worktreePath,
  };
  const orphan = orphanState(target, dataDir);
  if (orphan) return orphan;
  if (cloneCheckoutRefusal(target, dataDir, liveness)) return undefined;
  await withRepositoryLifecycleClaims([target.workUnit], () =>
    withHostRepositoryLock(
      target.workUnit.workgroupId,
      target.repo,
      async () => {
        if (cloneCheckoutRefusal(target, dataDir, liveness)) return;
        const idle = idleDays(target.worktreePath);
        const result = await linkedWorktreeOps.run({
          op: 'remove',
          worktree: target.worktreePath,
          canonical: target.canonicalRepoPath,
          generatedBranch: defaultTopicBranch(target.workUnit, target.repo),
          idleDays: idle,
          minimumIdleDays: MINIMUM_IDLE_DAYS,
          staleDays: STALE_WARNING_DAYS,
          decideOnly: false,
        });
        if (result.reason === 'canonical-common-dir-elsewhere') {
          log.error(
            'Worktree cleanup: refusing a Git dir whose common dir is not its canonical .git (#669: re-raise)',
            {
              ...context,
              gitDir: path.join(target.canonicalRepoPath, '.git'),
            },
          );
        }
        if (result.verdict === 'removed') {
          log.info('Worktree cleanup: removed inactive clean linked checkout', { ...context, reason: result.reason });
        } else if (idle >= STALE_WARNING_DAYS) {
          log.warn('Worktree cleanup: preserving stale topic worktree', { ...context, reason: result.reason });
        }
      },
      dataDir,
    ),
  );
  return undefined;
}

export async function runWorktreeCleanupOnce(
  dataDir: string = DATA_DIR,
  proofs: CheckoutProofs = openCheckoutProofs(),
): Promise<void> {
  const inventory = await readSessionInventory();
  const { targets, filteredNames, unreadableRoots } = discover(dataDir, inventory);
  // A failing target is skipped and counted, never allowed to abort the rest of the fleet's pass.
  let skipped = 0;
  const orphans: OrphanLinkedWorktree[] = [];
  const liveness = passLiveness();
  try {
    for (const target of targets) {
      // A target's remaining git work is synchronous; a macrotask between targets lets message routing run.
      await new Promise((resolve) => setImmediate(resolve));
      try {
        const outcome = await cleanupOne(target, dataDir, liveness, proofs);
        if (outcome && 'kind' in outcome && outcome.kind === 'orphan-linked-worktree') orphans.push(outcome);
      } catch (err) {
        skipped += 1;
        log.warn('Worktree cleanup: target failed; continuing pass', {
          workgroupId: target.workUnit.workgroupId,
          workUnit: target.workUnit.key,
          repo: target.repo,
          err,
        });
      }
    }
  } finally {
    proofs.close();
  }
  // A pass that collected nothing because of failures, filtering or unreadable roots must not read like one
  // that had nothing to do.
  try {
    recordOrphanLinkedWorktrees(dataDir, orphans, inventory === null || unreadableRoots > 0 || skipped > 0);
    // eslint-disable-next-line no-catch-all/no-catch-all -- deny: a list that cannot be written changes nothing kept; the pass still reports its count
  } catch (err) {
    log.warn('Worktree cleanup: could not write the orphan list', { err });
  }
  log.info('Worktree cleanup: pass complete', {
    examined: targets.length,
    skipped,
    orphanLinkedWorktrees: orphans.length,
    filtered: filteredNames.length,
    filteredNames,
    unreadableRoots,
  });
}

// Storage GC: orphaned topic directories and source clones, which the linked-checkout path never considers.
// Removal demands both-sides-positive evidence: the topic is absent from a SUCCESSFUL inventory AND git proves
// the tree clean with nothing unpushed. Anything unprovable is skipped and logged. Dry-run unless
// NANOCLAW_STORAGE_GC=apply.

const GC_APPLY_ENV = 'NANOCLAW_STORAGE_GC';
const TRASH_BIN = '/usr/bin/trash';
/** Written into a quarantined topic so an interrupted pass can find its way home. */
const QUARANTINE_META_FILE = '.gc-quarantine-meta.json';
const CLONE_SCAN_DEPTH = 4;
/** Sizing every skipped topic is a full walk; past this, skips are counted unmeasured so the daily unit stays bounded. */
const SKIP_SIZE_BUDGET_MS = 30 * 60 * 1000;
const RESERVED_WORKGROUP_DIRS = new Set(['.repos', '.worktrees', '.rescues']);

export type GcCategory = 'orphan-topic' | 'clone';

export interface GcCandidate {
  category: GcCategory;
  path: string;
  collect: boolean;
  reason: string;
  bytes: number;
  /**
   * Only for an orphan topic collected via the idle path: scan-time state of every owning participant, re-verified
   * after the move and before the real trash (finalizeIdleCollection).
   */
  idleSnapshot?: Array<{ sessionId: string; status: string; idleSince: string; inboundMtimeMs: InboundMtime }>;
}

export interface GcReport {
  /** false means the inventory failed and NOTHING was evaluated. */
  ran: boolean;
  mode: 'dry-run' | 'apply';
  examined: number;
  collected: number;
  reclaimableBytes: Record<GcCategory, number>;
  skips: Record<string, number>;
  /** Bytes the skipped orphan topics hold, by reason; clone skips are not sized. */
  topicSkipBytes: Record<string, number>;
  unmeasuredSkips: number;
  candidates: GcCandidate[];
}

function emptyReport(mode: 'dry-run' | 'apply', ran: boolean): GcReport {
  return {
    ran,
    mode,
    examined: 0,
    collected: 0,
    reclaimableBytes: { 'orphan-topic': 0, clone: 0 },
    skips: {},
    topicSkipBytes: {},
    unmeasuredSkips: 0,
    candidates: [],
  };
}

function gcMode(): 'dry-run' | 'apply' {
  return process.env[GC_APPLY_ENV] === 'apply' ? 'apply' : 'dry-run';
}

/**
 * The one disposability primitive: a clone is proved at scope `all`, a linked worktree at its HEAD, and an
 * undecided shape is refused. Only a topic clone has an inherited-tags record; without one every tag counts.
 */
export async function proveCheckoutDisposable(
  checkout: Pick<TopicCheckout, 'path' | 'shape'> & { inheritedTagsRecord?: string | null; liveTopic?: boolean },
  proofs: CheckoutProofs = openCheckoutProofs(),
): Promise<CheckoutProof> {
  if (checkout.shape === 'clone') {
    // The record survives a quarantine rename, so the moved copy's re-proof still matches it.
    const inherited = checkout.inheritedTagsRecord
      ? readCheckoutInheritedTags(checkout.inheritedTagsRecord, checkout.path)
      : null;
    return proofs.prove({
      path: checkout.path,
      shape: 'clone',
      inheritedTags: inherited,
      liveTopic: checkout.liveTopic ?? false,
    });
  }
  if (checkout.shape === 'linked') {
    return proofs.prove({
      path: checkout.path,
      shape: 'linked',
      inheritedTags: null,
      liveTopic: checkout.liveTopic ?? false,
    });
  }
  return { ok: false, reason: 'unknown-shape' };
}

/** Every proof is called through this object so a spy sees each one. */
export const disposability = { proveCheckoutDisposable };

/** Directories with a real .git DIRECTORY. Symlinks are never candidates (a container-absolute link dangles). */
function isPrivateClone(dir: string): boolean {
  try {
    if (fs.lstatSync(dir).isSymbolicLink()) return false;
    return fs.lstatSync(path.join(dir, '.git')).isDirectory();
  } catch {
    return false;
  }
}

/**
 * A checkout whose `.git` file points somewhere the host cannot follow (a container-only `gitdir:`). Never
 * removable; reported so the unreclaimable mass is visible, and never walked for nested repositories.
 */
function isUnprovableCheckout(dir: string): boolean {
  let pointer: string;
  try {
    const marker = fs.lstatSync(path.join(dir, '.git'));
    if (!marker.isFile() || marker.isSymbolicLink()) return false;
    pointer = fs.readFileSync(path.join(dir, '.git'), 'utf8').trim();
  } catch {
    return false;
  }
  if (!pointer.startsWith('gitdir:')) return false;
  const target = pointer.slice('gitdir:'.length).trim();
  const resolved = path.isAbsolute(target) ? target : path.resolve(dir, target);
  return !fs.existsSync(resolved);
}

interface CloneScan {
  clones: string[];
  unprovable: string[];
}

function findClonesUnder(root: string, depth: number, found: CloneScan = { clones: [], unprovable: [] }): CloneScan {
  if (depth < 0) return found;
  for (const name of safeDirectories(root) ?? []) {
    if (name.startsWith('.') || name === 'node_modules') continue;
    const dir = path.join(root, name);
    if (isPrivateClone(dir)) {
      found.clones.push(dir);
      continue; // Never descend into a repository looking for more repositories.
    }
    if (isUnprovableCheckout(dir)) {
      found.unprovable.push(dir);
      continue;
    }
    findClonesUnder(dir, depth - 1, found);
  }
  return found;
}

/**
 * Every host path a linked worktree is bound to, as gitdir prefixes: a clone backing one is not collectable.
 * `unreadable` makes every clone unprovable rather than silently collectable.
 */
function boundGitDirs(dataDir: string): { pointers: string[]; unreadable: boolean } {
  const bases = ['v2-topics', 'v2-threads', 'v2-sessions', 'workgroups'].map((name) => path.join(dataDir, name));
  const pointers: string[] = [];
  let unreadable = false;
  const walk = (dir: string, depth: number): void => {
    if (depth < 0) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const dotGit = entries.find((entry) => entry.name === '.git' && !entry.isSymbolicLink());
    if (dotGit?.isFile()) {
      try {
        const line = fs.readFileSync(path.join(dir, '.git'), 'utf8').trim();
        if (line.startsWith('gitdir:')) pointers.push(line.slice('gitdir:'.length).trim());
      } catch {
        unreadable = true;
      }
    }
    // Descending into a checkout would walk its whole working tree on every pass.
    if (dotGit) return;
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      if (entry.name === 'node_modules') continue;
      walk(path.join(dir, entry.name), depth - 1);
    }
  };
  for (const base of bases) walk(base, 5);
  return { pointers, unreadable };
}

function cloneHasBoundWorktrees(cloneDir: string, index: { pointers: string[]; unreadable: boolean }): boolean {
  if (index.unreadable) return true;
  let canonical: string;
  try {
    canonical = fs.realpathSync(path.join(cloneDir, '.git'));
  } catch {
    return true; // Cannot prove nothing is bound.
  }
  return index.pointers.some((pointer) => {
    if (!path.isAbsolute(pointer)) return true;
    let resolved = pointer;
    try {
      resolved = fs.realpathSync(pointer);
    } catch {
      // Unresolvable on the host: fall back to a textual prefix test on the raw value.
    }
    return resolved === canonical || resolved.startsWith(`${canonical}${path.sep}`);
  });
}

function record(report: GcReport, candidate: GcCandidate): void {
  report.examined += 1;
  report.candidates.push(candidate);
  if (candidate.collect) {
    report.collected += 1;
    report.reclaimableBytes[candidate.category] += candidate.bytes;
  } else {
    report.skips[candidate.reason] = (report.skips[candidate.reason] ?? 0) + 1;
  }
}

/** Report-only, so it runs after the apply loop: a full walk here would sit between a topic's proof and its trash. */
function sizeSkippedTopics(report: GcReport, skipped: GcCandidate[]): void {
  const deadline = Date.now() + SKIP_SIZE_BUDGET_MS;
  for (const candidate of skipped) {
    if (Date.now() >= deadline) {
      report.unmeasuredSkips += 1;
      continue;
    }
    candidate.bytes = dirSizeBytes(candidate.path);
    report.topicSkipBytes[candidate.reason] = (report.topicSkipBytes[candidate.reason] ?? 0) + candidate.bytes;
  }
}

/**
 * Everything under a topic's `worktrees/` that must be proved disposable, or `null` when unreadable. Directories
 * the lister skips come back as shape `unknown` and are refused; an entry created between the two reads shows up
 * only in the second, as `unknown`, so that race refuses the topic.
 */
function topicDisposabilityProbes(worktreeRoot: string): Array<Pick<TopicCheckout, 'path' | 'shape'>> | null {
  const checkouts = readTopicCheckouts(worktreeRoot);
  if (checkouts === null) return null;
  const names = safeDirectories(worktreeRoot);
  if (names === null) return null;
  const listed = new Set(checkouts.map((checkout) => checkout.name));
  const others = names
    .filter((name) => !listed.has(name))
    .map((name) => ({ path: path.join(worktreeRoot, name), shape: 'unknown' as const }));
  return [...checkouts, ...others];
}

async function collectOrphanTopics(
  report: GcReport,
  dataDir: string,
  owners: Map<string, TopicParticipant[]>,
  proofs: CheckoutProofs,
): Promise<GcCandidate[]> {
  const topicsRoot = path.join(dataDir, 'v2-topics');
  const idleReclaimDays = topicIdleReclaimDays();
  const skipped: GcCandidate[] = [];
  for (const workgroupId of safeDirectories(topicsRoot) ?? []) {
    const workgroupDir = path.join(topicsRoot, workgroupId);
    for (const topic of safeDirectories(workgroupDir) ?? []) {
      const topicDir = path.join(workgroupDir, topic);
      const skip = (reason: string): void => {
        const candidate: GcCandidate = { category: 'orphan-topic', path: topicDir, collect: false, reason, bytes: 0 };
        record(report, candidate);
        skipped.push(candidate);
      };

      const participants = owners.get(topicDir);
      // Status alone is not enough: a closed session can hold a claim or continuation; `topicIsBusy` fails closed.
      const { pass, viaIdle: collectedViaIdle } = sideAClear(participants, idleReclaimDays);
      if (!pass) {
        skip('topic-open');
        continue;
      }
      if (participants && topicIsBusy(participants, dataDir)) {
        skip('topic-busy');
        continue;
      }
      const worktreeRoot = path.join(topicDir, 'worktrees');
      // Idle days come from worktrees/ only: a bulk touch on the parent bumps every topic dir's mtime, which would
      // disable this gate fleet-wide. An unstatable worktrees/ reads as brand new and refuses.
      if (idleDays(worktreeRoot) < MINIMUM_IDLE_DAYS) {
        skip('recent');
        continue;
      }

      // The one enumeration that must not fall back to []: it authorizes a deletion, so an unreadable root must
      // not read as empty.
      const probes = topicDisposabilityProbes(worktreeRoot);
      if (probes === null) {
        skip('worktrees-unreadable');
        continue;
      }
      let refused: string | null = null;
      for (const probe of probes) {
        const decision = await disposability.proveCheckoutDisposable(
          { ...probe, inheritedTagsRecord: probe.shape === 'clone' ? checkoutInheritedTagsPath(probe.path) : null },
          proofs,
        );
        if (!decision.ok) {
          refused = decision.reason;
          break;
        }
      }
      if (refused) {
        skip(refused);
        continue;
      }
      record(report, {
        category: 'orphan-topic',
        path: topicDir,
        collect: true,
        reason: collectedViaIdle ? 'idle-and-clean' : participants ? 'closed-and-clean' : 'orphaned-and-clean',
        bytes: dirSizeBytes(topicDir),
        idleSnapshot: collectedViaIdle
          ? participants!.map((p) => ({
              sessionId: p.sessionId,
              status: p.status,
              idleSince: p.idleSince,
              inboundMtimeMs: p.inboundMtimeMs,
            }))
          : undefined,
      });
    }
  }
  return skipped;
}

async function collectClones(
  report: GcReport,
  dataDir: string,
  groupsDir: string,
  bound: { pointers: string[]; unreadable: boolean },
  proofs: CheckoutProofs,
): Promise<void> {
  const candidates: Array<{ dir: string; folder: string | null; workgroupId: string | null }> = [];

  for (const folder of safeDirectories(groupsDir) ?? []) {
    const folderDir = path.join(groupsDir, folder);
    const scan = findClonesUnder(folderDir, CLONE_SCAN_DEPTH);
    for (const dir of scan.clones) candidates.push({ dir, folder, workgroupId: null });
    for (const dir of scan.unprovable) {
      record(report, { category: 'clone', path: dir, collect: false, reason: 'keep-unprovable', bytes: 0 });
    }
  }

  const workgroupsRoot = path.join(dataDir, 'workgroups');
  for (const workgroupId of safeDirectories(workgroupsRoot) ?? []) {
    const workgroupDir = path.join(workgroupsRoot, workgroupId);
    for (const name of safeDirectories(workgroupDir) ?? []) {
      if (RESERVED_WORKGROUP_DIRS.has(name) || name.startsWith('.')) continue;
      const dir = path.join(workgroupDir, name);
      if (isPrivateClone(dir)) candidates.push({ dir, folder: null, workgroupId });
    }
  }

  for (const candidate of candidates) {
    const skip = (reason: string): void =>
      record(report, { category: 'clone', path: candidate.dir, collect: false, reason, bytes: 0 });

    // Group or workgroup liveness is not a gate: `groups/<folder>` is mounted into every container of the group,
    // so it would refuse every clone forever. Apply mode decides per path (mount relation plus a process scan),
    // re-verified after the quarantine rename.
    if (idleDays(candidate.dir) < CLONE_IDLE_RECLAIM_DAYS) {
      skip('recent');
      continue;
    }
    if (cloneHasBoundWorktrees(candidate.dir, bound)) {
      skip('bound-worktrees');
      continue;
    }
    const decision = await disposability.proveCheckoutDisposable({ path: candidate.dir, shape: 'clone' }, proofs);
    if (!decision.ok) {
      skip(decision.reason);
      continue;
    }
    record(report, {
      category: 'clone',
      path: candidate.dir,
      collect: true,
      reason: 'clean-and-pushed',
      bytes: dirSizeBytes(candidate.dir),
    });
  }
}

/** Recoverable removal (`trash`, 30-day tmpfiles.d cap); `rm` is blocked by the deployed guard. */
function trashPath(target: string): void {
  execFileSync(TRASH_BIN, [target], { stdio: 'pipe', timeout: 120_000 });
}

/**
 * Only correct while bind-mount sources live on the filesystem mounted at `/`: the fourth mountinfo field is a
 * path within the SOURCE filesystem. Elsewhere a translated path misses rather than misfires; the git re-proof on
 * the moved copy is the real safeguard.
 */
function resolveHostPathFromMountinfo(raw: string, cwd: string): string | null {
  let best: { mountpoint: string; root: string } | null = null;
  for (const line of raw.split('\n')) {
    const fields = line.split(' ');
    if (fields.length < 5) continue;
    const root = fields[3];
    const mountpoint = fields[4];
    if (cwd !== mountpoint && !cwd.startsWith(`${mountpoint === '/' ? '' : mountpoint}${path.sep}`)) continue;
    if (!best || mountpoint.length > best.mountpoint.length) best = { mountpoint, root };
  }
  if (!best) return null;
  const suffix = cwd.slice(best.mountpoint === '/' ? 0 : best.mountpoint.length);
  return path.posix.join(best.root, suffix);
}

/**
 * Maps a process cwd from its mount namespace to the host path. `undefined` means the process exited (it holds
 * nothing); `null` is a read failure on a live process, which refuses the whole pass. Collapsing the two would
 * let any short-lived command abort a GC pass.
 */
function hostPathForProcessCwd(pid: string, cwd: string, procRoot: string): string | null | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(procRoot, pid, 'mountinfo'), 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ESRCH') return undefined;
    return null;
  }
  return resolveHostPathFromMountinfo(raw, cwd);
}

/**
 * Host paths that some running process is rooted in (a git lock is not a liveness signal here). An unreadable
 * cwd contributes nothing (root/system processes never hold a scratch clone); a visible pid we cannot place fails
 * the pass.
 */
function liveProcessCwds(procRoot = '/proc'): string[] | null {
  let pids: string[];
  try {
    pids = fs.readdirSync(procRoot).filter((name) => /^\d+$/.test(name));
  } catch {
    return null; // Cannot enumerate the process table at all.
  }
  const roots: string[] = [];
  for (const pid of pids) {
    let cwd: string;
    try {
      cwd = fs.readlinkSync(path.join(procRoot, pid, 'cwd'));
    } catch {
      continue; // Unreadable or exited between readdir and readlink.
    }
    if (!path.isAbsolute(cwd)) continue;
    const host = hostPathForProcessCwd(pid, cwd, procRoot);
    if (host === undefined) continue; // Exited mid-scan; it holds nothing.
    if (host === null) return null;
    // Keep the raw cwd too: a host process's cwd is already a host path, and a separate-device mount can
    // mistranslate. A spurious entry only ever refuses a candidate.
    roots.push(cwd);
    if (host !== cwd) roots.push(host);
  }
  return roots;
}

function processRootedIn(target: string, cwds: string[]): boolean {
  let resolved: string;
  try {
    resolved = fs.realpathSync(target);
  } catch {
    return true; // A path we cannot resolve is a path we cannot clear.
  }
  return cwds.some((cwd) => cwd === resolved || cwd.startsWith(`${resolved}${path.sep}`));
}

function overlapsAny(target: string, mounts: string[]): boolean {
  return relationToMounts(target, mounts) !== 'clear';
}

/**
 * Every entry name in `directory` (not only directories), sorted; `[]` when absent, `null` when unreadable. A
 * rollback must see everything the quarantine holds.
 */
function quarantineEntryNames(directory: string): string[] | null {
  try {
    return fs.readdirSync(directory).sort();
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? [] : null;
  }
}

/** Best-effort: puts a topic's recovery marker back, so recoverOrphanedQuarantine can still find the entry. */
function rewriteQuarantineMarker(quarantinePath: string, originalPath: string): void {
  try {
    fs.writeFileSync(path.join(quarantinePath, QUARANTINE_META_FILE), JSON.stringify({ originalPath }));
  } catch (err) {
    log.error('Storage GC: could not put a quarantine recovery marker back', { quarantinePath, err });
  }
}

/**
 * Put one quarantined entry back at `to`, or trash it when a live copy holds that slot. True once it left
 * quarantine. `deregistration` is set only for a linked worktree, whose trashed copy leaves a registration.
 */
function restoreQuarantinedEntry(
  from: string,
  to: string,
  deregistration: PendingWorktreeRemoval | null,
  pendingRemovals: PendingWorktreeRemoval[],
): boolean {
  const entry = path.basename(from);
  if (fs.existsSync(to)) {
    log.warn('Storage GC: idle-topic rollback found the destination already recreated; keeping the live copy', {
      entry,
      to,
    });
    // A locked copy is never trashed: leave it in quarantine.
    if (isWorktreeLocked(from)) {
      log.warn('Storage GC: superseded quarantine copy is locked; leaving it in quarantine, not trashing', {
        entry,
        from,
      });
      return false;
    }
    try {
      trashPath(from);
    } catch (err) {
      log.error('Storage GC: could not trash a superseded quarantine copy', { entry, from, err });
      return false;
    }
    if (deregistration) pendingRemovals.push(deregistration);
    return true;
  }
  try {
    fs.renameSync(from, to);
    return true;
  } catch (err) {
    log.error('Storage GC: idle-topic rollback rename failed for one entry; trashing that copy instead', {
      entry,
      from,
      to,
      err,
    });
  }
  try {
    trashPath(from);
  } catch (trashErr) {
    log.error('Storage GC: could not even trash the stranded quarantine copy', { entry, from, err: trashErr });
    return false;
  }
  if (deregistration) pendingRemovals.push(deregistration);
  return true;
}

/**
 * Roll a quarantined topic back. Every topic here passed the disposability proof, so the only harms are stuck
 * states; every branch ends in one the next spawn can build from. What occupies the original path decides: while
 * nothing does, the topic goes back in one rename; once a spawn has recreated it, each entry goes back on its own,
 * and an occupied slot keeps the live copy and trashes the quarantined one unless locked. A trashed linked copy
 * has only its exact registration removed: repository-wide prune is forbidden, since another missing registration
 * can hold an agent's only staged index. The marker goes only once nothing it describes is left in quarantine.
 */
function reconcileQuarantine(candidate: GcCandidate, quarantinePath: string): PendingWorktreeRemoval[] {
  if (!fs.existsSync(quarantinePath)) return [];
  const marker = path.join(quarantinePath, QUARANTINE_META_FILE);

  if (!fs.existsSync(candidate.path)) {
    // Never let the recovery marker itself land back inside a restored topic.
    try {
      fs.rmSync(marker, { force: true });
    } catch {
      // Best-effort: a leftover marker is a leak, not a correctness issue.
    }
    try {
      fs.renameSync(quarantinePath, candidate.path);
      return [];
    } catch (err) {
      rewriteQuarantineMarker(quarantinePath, candidate.path);
      if (!fs.existsSync(candidate.path)) {
        log.error('Storage GC: idle-topic rollback rename failed; leaving the topic in quarantine for a retry', {
          quarantinePath,
          original: candidate.path,
          err,
        });
        return [];
      }
      // Recreated between the check and the rename: go back entry by entry.
    }
  }

  const workgroupId = path.basename(path.dirname(candidate.path));
  const pendingRemovals: PendingWorktreeRemoval[] = [];
  const topLevel = quarantineEntryNames(quarantinePath);
  let leftBehind = topLevel === null;
  for (const name of topLevel ?? []) {
    if (name === QUARANTINE_META_FILE) continue;
    if (name !== 'worktrees') {
      if (!restoreQuarantinedEntry(path.join(quarantinePath, name), path.join(candidate.path, name), null, [])) {
        leftBehind = true;
      }
      continue;
    }
    const quarantineWorktrees = path.join(quarantinePath, name);
    const entries = quarantineEntryNames(quarantineWorktrees);
    if (entries === null) {
      leftBehind = true;
      continue;
    }
    // Only a linked entry is registered with a canonical. A read failure here loses only deregistrations.
    const linkedRepo = new Map(
      (readTopicCheckouts(quarantineWorktrees) ?? [])
        .filter((checkout) => checkout.shape === 'linked')
        .map((checkout) => [checkout.name, checkout.repo] as const),
    );
    const destWorktrees = path.join(candidate.path, 'worktrees');
    if (entries.length > 0) fs.mkdirSync(destWorktrees, { recursive: true });
    let worktreesLeftBehind = false;
    for (const entry of entries) {
      const to = path.join(destWorktrees, entry);
      const repo = linkedRepo.get(entry);
      const deregistration = repo === undefined ? null : { workgroupId, repo, worktreePath: to };
      if (!restoreQuarantinedEntry(path.join(quarantineWorktrees, entry), to, deregistration, pendingRemovals)) {
        worktreesLeftBehind = true;
      }
    }
    if (worktreesLeftBehind) {
      leftBehind = true;
      continue;
    }
    try {
      fs.rmdirSync(quarantineWorktrees);
    } catch {
      leftBehind = true; // Something is still in there: keep the marker.
    }
  }

  if (leftBehind) {
    log.warn('Storage GC: idle-topic rollback left entries in quarantine; keeping its recovery marker for a retry', {
      quarantinePath,
      original: candidate.path,
    });
  } else {
    // Only now is nothing the marker describes left in quarantine.
    try {
      fs.rmSync(marker, { force: true });
      fs.rmdirSync(quarantinePath);
    } catch {
      // Best-effort: a marker-only entry left here is reconciled next pass.
    }
  }

  return pendingRemovals;
}

/**
 * The deregistrations a rollback left: each runs in the git sandbox, so it is awaited after the rollback itself,
 * which may sit inside a synchronous central-lease block. A failure is journaled for the next pass.
 */
async function deregisterAfterRollback(pendingRemovals: PendingWorktreeRemoval[], dataDir: string): Promise<void> {
  for (const pending of pendingRemovals) {
    if (!(await removeMissingWorktreeRegistration(pending, dataDir)).removed) {
      const prior = readPendingPrunes(dataDir);
      if (!writePendingPrunes(dataDir, [...prior, pending])) {
        log.error('Storage GC: could not journal an exact rollback deregistration retry', { ...pending });
      }
    }
  }
}

function inboundAdvanced(prior: InboundMtime, current: InboundMtime): boolean {
  if (prior === 'unknown' || current === 'unknown') return true;
  if (prior === 'absent') return current !== 'absent';
  return current === 'absent' || current > prior;
}

/** Durable record of the exact deregistrations a trash requires, so a crash after the trash is recoverable. */
const PENDING_PRUNE_FILE = '.gc-pending-prunes.json';

interface PendingWorktreeRemoval {
  workgroupId: string;
  repo: string;
  /** Older journals omit this and are recovered conservatively. */
  worktreePath?: string;
}

function pendingPrunePath(dataDir: string): string {
  return path.join(dataDir, PENDING_PRUNE_FILE);
}

/** Best-effort: a read failure costs only this pass's crash-recovery net. */
function readPendingPrunes(dataDir: string): PendingWorktreeRemoval[] {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(pendingPrunePath(dataDir), 'utf8'));
    return Array.isArray(raw)
      ? (raw.filter((entry) => typeof entry === 'object' && entry !== null) as PendingWorktreeRemoval[])
      : [];
  } catch {
    return [];
  }
}

/** Whether the write landed; callers about to trash must abort on `false`. */
function writePendingPrunes(dataDir: string, entries: PendingWorktreeRemoval[]): boolean {
  const target = pendingPrunePath(dataDir);
  try {
    if (entries.length === 0) {
      fs.rmSync(target, { force: true });
    } else {
      // Write-then-rename, so a partial write never truncates the existing journal.
      const tmp = `${target}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(entries));
      fs.renameSync(tmp, target);
    }
    return true;
  } catch (err) {
    log.warn('Storage GC: could not update the pending-prune journal', { err });
    return false;
  }
}

interface MissingWorktreeAdminRecord {
  adminDir: string;
  owner: string;
  gitdir: string;
}

function linkedWorktreeAdminRecords(canonical: string): MissingWorktreeAdminRecord[] | null {
  try {
    const gitDir = fs.lstatSync(path.join(canonical, '.git'));
    if (!gitDir.isDirectory() || gitDir.isSymbolicLink()) return null;
    // eslint-disable-next-line no-catch-all/no-catch-all -- deny: an unreadable .git reads as unknown (null), so nothing is deregistered
  } catch {
    return null;
  }
  const root = path.join(canonical, '.git', 'worktrees');
  let entries: fs.Dirent[];
  try {
    const stat = fs.lstatSync(root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    entries = fs.readdirSync(root, { withFileTypes: true });
    // eslint-disable-next-line no-catch-all/no-catch-all -- deny: an unreadable worktrees dir reads as unknown unless it is simply absent
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : null;
  }
  const records: MissingWorktreeAdminRecord[] = [];
  try {
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) return null;
      const adminDir = path.join(root, entry.name);
      const pointer = path.join(adminDir, 'gitdir');
      const stat = fs.lstatSync(pointer);
      if (!stat.isFile() || stat.isSymbolicLink()) return null;
      const gitdir = fs.readFileSync(pointer, 'utf8').trim();
      if (!path.isAbsolute(gitdir) || path.basename(gitdir) !== '.git') return null;
      records.push({ adminDir, owner: path.dirname(path.resolve(gitdir)), gitdir });
    }
    return records;
    // eslint-disable-next-line no-catch-all/no-catch-all -- deny: any unreadable admin record makes the whole set unknown, so nothing is deregistered
  } catch {
    return null;
  }
}

function pathIsMissing(target: string): boolean | null {
  try {
    fs.lstatSync(target);
    return false;
    // eslint-disable-next-line no-catch-all/no-catch-all -- deny: only ENOENT proves the path missing; anything else reads as unknown
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return true;
    return null;
  }
}

function linkedAdminIsLocked(adminDir: string): boolean | null {
  try {
    fs.lstatSync(path.join(adminDir, 'locked'));
    return true;
    // eslint-disable-next-line no-catch-all/no-catch-all -- deny: only ENOENT proves it unlocked; anything else reads as unknown, so it is kept
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    return null;
  }
}

/** Reasons a legacy journal skips one registration and goes on to the next, as before the sandbox. */
const LEGACY_SKIPPABLE = new Set(['staged-changes', 'not-integrated']);

/**
 * Removes one missing worktree's registration through the git sandbox, under the repository lock containers take
 * for create_worktree. A slot a spawn recreated empty is removed first and put back after, so it never vouches
 * for a worktree that is still there.
 */
async function removeMissingWorktreeRegistration(
  entry: PendingWorktreeRemoval,
  dataDir: string,
  requireIntegrationAncestor = false,
): Promise<{ removed: boolean; skippable: boolean }> {
  const failed = { removed: false, skippable: false };
  if (
    typeof entry.workgroupId !== 'string' ||
    typeof entry.repo !== 'string' ||
    typeof entry.worktreePath !== 'string' ||
    !path.isAbsolute(entry.worktreePath) ||
    parseCheckoutDirName(path.basename(entry.worktreePath))?.repo !== entry.repo ||
    path.basename(path.dirname(entry.worktreePath)) !== 'worktrees'
  ) {
    return failed;
  }
  const worktreePath = entry.worktreePath;
  // Outside the lock callback, so a throw after the empty-slot rmdir still puts the slot back.
  let restoreEmptyDirectory = false;
  let canonical: string;
  try {
    canonical = canonicalRepoDir(entry.workgroupId, entry.repo, dataDir);
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: a repository whose canonical cannot be named keeps its registrations, journaled
  } catch {
    return failed;
  }
  try {
    return await withHostRepositoryLock(
      entry.workgroupId,
      entry.repo,
      async () => {
        const missing = pathIsMissing(worktreePath);
        if (missing === null) return failed;
        if (!missing) {
          try {
            const stat = fs.lstatSync(worktreePath);
            if (!stat.isDirectory() || stat.isSymbolicLink() || fs.readdirSync(worktreePath).length !== 0)
              return failed;
            // A spawn can recreate an empty slot before rollback completes; rmdir atomically proves it holds no data.
            fs.rmdirSync(worktreePath);
            restoreEmptyDirectory = true;
            // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: a slot that cannot be proved empty keeps the registration
          } catch {
            return failed;
          }
        }
        const restorePlaceholder = (): boolean => {
          if (!restoreEmptyDirectory) return true;
          try {
            fs.mkdirSync(worktreePath, { recursive: true });
            return true;
            // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: a placeholder that cannot be restored reports failure, so the entry stays journaled
          } catch (error) {
            log.warn('Storage GC: could not restore an empty topic placeholder after deregistration', {
              worktreePath,
              error,
            });
            return false;
          }
        };
        const records = linkedWorktreeAdminRecords(canonical);
        if (records === null) {
          restorePlaceholder();
          return failed;
        }
        const target = records.find((record) => path.resolve(record.owner) === path.resolve(worktreePath));
        if (!target) return { removed: restorePlaceholder(), skippable: false };
        if (linkedAdminIsLocked(target.adminDir) !== false) {
          restorePlaceholder();
          return failed;
        }
        const result = await linkedWorktreeOps.run({
          op: 'deregister',
          canonical,
          adminDir: target.adminDir,
          owner: target.owner,
          expectedGitdir: target.gitdir,
          requireIntegrationAncestor,
        });
        if (result.reason === 'common-dir-elsewhere') {
          log.error(
            'Worktree cleanup: refusing a Git dir whose common dir is not its canonical .git (#669: re-raise)',
            {
              workgroupId: entry.workgroupId,
              repo: entry.repo,
              worktreePath,
              gitDir: target.adminDir,
            },
          );
        }
        if (result.verdict !== 'deregistered') {
          restorePlaceholder();
          return { removed: false, skippable: LEGACY_SKIPPABLE.has(result.reason) };
        }
        const after = linkedWorktreeAdminRecords(canonical);
        const removed =
          after !== null && !after.some((record) => path.resolve(record.owner) === path.resolve(target.owner));
        return { removed: restorePlaceholder() && removed, skippable: false };
      },
      dataDir,
    );
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: a lock or sandbox that fails leaves the registration, journaled for the next pass
  } catch (err) {
    if (restoreEmptyDirectory && !fs.existsSync(worktreePath)) fs.mkdirSync(worktreePath, { recursive: true });
    log.warn('Storage GC: targeted deregistration could not run; it stays journaled', {
      workgroupId: entry.workgroupId,
      repo: entry.repo,
      worktreePath,
      err,
    });
    return failed;
  }
}

/** A legacy journal entry names only a repository: deregister every missing, unlocked, clean and integrated owner. */
async function completeLegacyPendingRemoval(entry: PendingWorktreeRemoval, dataDir: string): Promise<boolean> {
  if (typeof entry.workgroupId !== 'string' || typeof entry.repo !== 'string') return false;
  let canonical: string;
  try {
    canonical = canonicalRepoDir(entry.workgroupId, entry.repo, dataDir);
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: a repository whose canonical cannot be named stays journaled
  } catch {
    return false;
  }
  const records = linkedWorktreeAdminRecords(canonical);
  if (records === null) return false;
  for (const record of records) {
    const missing = pathIsMissing(record.owner);
    const locked = linkedAdminIsLocked(record.adminDir);
    if (missing === null || locked === null) return false;
    if (!missing || locked) continue;
    // An owner outside the data root is a container path: nothing here can tell whether it still exists.
    if (path.relative(dataDir, path.resolve(record.owner)).startsWith('..')) continue;
    const outcome = await removeMissingWorktreeRegistration({ ...entry, worktreePath: record.owner }, dataDir, true);
    if (outcome.removed || outcome.skippable) continue;
    return false;
  }
  return true;
}

/** Finish deregistrations a crash left journaled; runs at the start of every apply pass and retries on failure. */
async function runPendingPrunes(dataDir: string): Promise<void> {
  const pending = readPendingPrunes(dataDir);
  if (pending.length === 0) return;
  const remaining: PendingWorktreeRemoval[] = [];
  for (const entry of pending) {
    const completed = entry.worktreePath
      ? (await removeMissingWorktreeRegistration(entry, dataDir)).removed
      : await completeLegacyPendingRemoval(entry, dataDir);
    if (!completed) {
      log.warn('Storage GC: pending targeted deregistration still failing; retrying next pass', { ...entry });
      remaining.push(entry);
      continue;
    }
    log.warn('Storage GC: completed a targeted deregistration left pending by an interrupted pass', { ...entry });
  }
  writePendingPrunes(dataDir, remaining);
}

/**
 * A clone's recovery marker is a sidecar beside its quarantine entry: a marker inside the tree would make the git
 * re-proof see a dirty worktree. Written FIRST, so a crash leaves a marker with no entry (overwritten next pass),
 * never an entry with no marker. The recovery scan lists only directories, so it skips sidecars.
 */
function cloneSidecarPath(quarantinePath: string): string {
  return `${quarantinePath}.meta.json`;
}

function restoreQuarantinedClone(originalPath: string, quarantinePath: string): void {
  // Drop the sidecar LAST, only once its entry left quarantine: an entry without a marker is skipped by every
  // future recovery pass. If the destination reappeared, keep both and leave the copy for a human.
  if (fs.existsSync(originalPath)) {
    log.warn('Storage GC: clone rollback found the destination recreated; leaving the copy in quarantine', {
      originalPath,
      quarantinePath,
    });
    return;
  }
  try {
    fs.renameSync(quarantinePath, originalPath);
  } catch (err) {
    log.error('Storage GC: clone rollback rename failed; the copy stays in quarantine', {
      originalPath,
      quarantinePath,
      err,
    });
    return; // Marker stays, so the next pass can still find its way home.
  }
  fs.rmSync(cloneSidecarPath(quarantinePath), { force: true });
}

/**
 * Quarantine-then-verify removal for a scratch clone. The rename is atomic; anything written afterwards lands in
 * the quarantined copy, where re-running the same git proof sees it (dirty or unpushed).
 */
async function finalizeCloneCollection(
  candidate: Pick<GcCandidate, 'path'>,
  dataDir: string,
  kind: 'scratch' | 'topic-checkout' = 'scratch',
  inheritedTagsRecord: string | null = null,
  proofs?: CheckoutProofs,
): Promise<{ ok: boolean; reason?: string }> {
  const resolvedOriginal = fs.realpathSync(candidate.path);
  const quarantineRoot = path.join(dataDir, '.gc-quarantine');
  const quarantinePath = path.join(quarantineRoot, `${path.basename(candidate.path)}-${Date.now()}`);
  fs.mkdirSync(quarantineRoot, { recursive: true });

  // Sidecar BEFORE the rename (see cloneSidecarPath).
  try {
    fs.writeFileSync(
      cloneSidecarPath(quarantinePath),
      JSON.stringify({ originalPath: candidate.path, category: 'clone' }),
    );
  } catch (err) {
    log.error('Storage GC: could not write clone quarantine metadata; leaving the clone in place', {
      path: candidate.path,
      err,
    });
    return { ok: false, reason: 'quarantine-meta-write-failed' };
  }
  try {
    fs.renameSync(candidate.path, quarantinePath);
  } catch (err) {
    // No entry was created, so the sidecar would point at a live directory.
    fs.rmSync(cloneSidecarPath(quarantinePath), { force: true });
    throw err;
  }

  const restore = (reason: string): { ok: boolean; reason: string } => {
    restoreQuarantinedClone(candidate.path, quarantinePath);
    return { ok: false, reason };
  };

  // A scratch clone in an active group is always inside a mount source, so only the strong relation refuses it. A
  // topic checkout is mounted only into its own work unit's containers, so anything but 'clear' refuses.
  const freshMounts = runningContainerMounts();
  const relation = freshMounts === null ? null : mountRelation(resolvedOriginal, freshMounts);
  if (relation === null || relation === 'is-mount-source' || (kind === 'topic-checkout' && relation !== 'clear')) {
    return restore('aborted-late-mount');
  }
  const freshCwds = liveProcessCwds();
  if (freshCwds === null || processRootedIn(quarantinePath, freshCwds)) {
    return restore('aborted-late-activity');
  }
  // Re-prove the moved copy, not the original path, against the same tag record: this catches writes in the gap.
  const decision = await disposability.proveCheckoutDisposable(
    { path: quarantinePath, shape: 'clone', inheritedTagsRecord, liveTopic: kind === 'topic-checkout' },
    proofs,
  );
  if (!decision.ok) return restore(`aborted-${decision.reason}`);

  try {
    trashPath(quarantinePath);
  } catch (err) {
    restoreQuarantinedClone(candidate.path, quarantinePath);
    throw err;
  }
  // Only once the entry is gone; dropping it before the trash is the stranding bug the sidecar prevents.
  fs.rmSync(cloneSidecarPath(quarantinePath), { force: true });
  // A leftover tag record is harmless: the next build of this name replaces it.
  if (inheritedTagsRecord) fs.rmSync(inheritedTagsRecord, { force: true });
  return { ok: true };
}

async function finalizeIdleCollection(
  candidate: GcCandidate,
  dataDir: string,
): Promise<{ ok: boolean; reason?: string }> {
  const snapshot = candidate.idleSnapshot!;
  const resolvedOriginal = fs.realpathSync(candidate.path);
  const quarantineRoot = path.join(dataDir, '.gc-quarantine');
  const quarantinePath = path.join(quarantineRoot, `${path.basename(candidate.path)}-${Date.now()}`);
  fs.mkdirSync(quarantineRoot, { recursive: true });

  // Marker INTO the topic dir before the rename, so it travels in the same atomic move: no markerless entry.
  try {
    fs.writeFileSync(path.join(candidate.path, QUARANTINE_META_FILE), JSON.stringify({ originalPath: candidate.path }));
  } catch (err) {
    log.error('Storage GC: could not write quarantine recovery metadata; leaving the topic in place', {
      path: candidate.path,
      err,
    });
    return { ok: false, reason: 'quarantine-meta-write-failed' };
  }
  fs.renameSync(candidate.path, quarantinePath);

  const freshMounts = runningContainerMounts();
  if (freshMounts === null || mountRelation(resolvedOriginal, freshMounts) !== 'clear') {
    await deregisterAfterRollback(reconcileQuarantine(candidate, quarantinePath), dataDir);
    return { ok: false, reason: 'aborted-late-activity' };
  }

  // Capture the checkouts before trashing; only linked worktrees have a canonical registration to remove.
  const listed = readTopicCheckouts(path.join(quarantinePath, 'worktrees'));
  if (listed === null) {
    // Not "no worktrees": treating a read failure as empty would prune nothing yet trash the topic. Leave it in
    // quarantine; recoverOrphanedQuarantine retries.
    log.error('Storage GC: could not read the quarantined topic worktrees; leaving it in quarantine to retry', {
      quarantinePath,
    });
    return { ok: false, reason: 'quarantine-unreadable' };
  }
  const workgroupId = path.basename(path.dirname(candidate.path));
  const deregistrations: PendingWorktreeRemoval[] = listed
    .filter((checkout) => checkout.shape === 'linked')
    .map((checkout) => ({
      workgroupId,
      repo: checkout.repo,
      worktreePath: path.join(candidate.path, 'worktrees', checkout.name),
    }));

  // The durable-write fence runs last, right before the irreversible trash, to shrink the admission-race window.
  // An inventory failure is not evidence the topic is quiet. Fence, journal and trash are one `withCentralSync`
  // block (lease-only reads, awaitless span); the docker inspect and readdir above stay outside it.
  let rolledBack: PendingWorktreeRemoval[] = [];
  let trashed: { ok: boolean; reason?: string };
  try {
    trashed = await withCentralSync((): { ok: boolean; reason?: string } => {
      const rows = sessionInventory();
      if (rows === null) {
        rolledBack = reconcileQuarantine(candidate, quarantinePath);
        return { ok: false, reason: 'aborted-recheck-unavailable' };
      }
      const before = new Map(snapshot.map((p) => [p.sessionId, p]));
      const owner = participantsByTopic(dataDir, rows).get(candidate.path);
      const activityAdvanced = (owner?.participants ?? []).some((p) => {
        const prior = before.get(p.sessionId);
        // status/idleSince lag admission (inbound.db is written before last_active), so fence on inbound.db's mtime:
        // a file that appeared, moved forward, vanished or could not be statted is new activity.
        return (
          !prior ||
          prior.status !== p.status ||
          Date.parse(p.idleSince) > Date.parse(prior.idleSince) ||
          inboundAdvanced(prior.inboundMtimeMs, p.inboundMtimeMs)
        );
      });
      if (activityAdvanced) {
        rolledBack = reconcileQuarantine(candidate, quarantinePath);
        return { ok: false, reason: 'aborted-late-activity' };
      }

      // Journal the exact deregistrations BEFORE trashing, so a crash after the trash leaves a durable record.
      const priorPending = readPendingPrunes(dataDir);
      const journaled = writePendingPrunes(dataDir, [...priorPending, ...deregistrations]);
      if (!journaled) {
        // No journal, no trash: this is the crash-without-a-record window the journal exists to close.
        rolledBack = reconcileQuarantine(candidate, quarantinePath);
        return { ok: false, reason: 'aborted-prune-journal-unwritable' };
      }

      // Commit the delete first; deregistration runs only once it succeeds, so a failed trash leaves the
      // registrations and the restored checkout usable.
      try {
        trashPath(quarantinePath);
      } catch (err) {
        // Restore the exact prior contents, not a filter: filtering could drop an older retry record for the same repo.
        writePendingPrunes(dataDir, priorPending);
        rolledBack = reconcileQuarantine(candidate, quarantinePath);
        throw err;
      }
      return { ok: true };
    }, 'storage gc idle fence and trash');
  } finally {
    await deregisterAfterRollback(rolledBack, dataDir);
  }
  if (!trashed.ok) return trashed;

  // Deregister each exact linked worktree, so a resumed thread's create_worktree does not hit "already checked
  // out at <missing-path>". Never repository-wide prune: unrelated missing owners may retain staged work.
  for (const pending of deregistrations) {
    if (!(await removeMissingWorktreeRegistration(pending, dataDir)).removed) {
      log.warn('Storage GC: targeted worktree deregistration failed after idle collection; retry is journaled', {
        ...pending,
      });
    } else {
      writePendingPrunes(
        dataDir,
        readPendingPrunes(dataDir).filter(
          (entry) =>
            !(
              entry.workgroupId === pending.workgroupId &&
              entry.repo === pending.repo &&
              entry.worktreePath === pending.worktreePath
            ),
        ),
      );
    }
  }
  return { ok: true };
}

/**
 * Re-prove side (a) against live state immediately before removal; anything unreadable refuses. Lease-only, run
 * inside the caller's `withCentralSync` block so the recheck and the removal stay one synchronous turn.
 */
function stillDisposable(
  candidate: GcCandidate,
  dataDir: string,
  mounts: string[],
  cwds: string[],
): { ok: boolean; reason: string } {
  if (candidate.category === 'clone') {
    // A clone in an active group is always inside a mount source; the process check and post-move re-proof
    // stand in for the coarse gate.
    if (relationToMounts(candidate.path, mounts) === 'is-mount-source') {
      return { ok: false, reason: 'container-mounted' };
    }
    if (processRootedIn(candidate.path, cwds)) return { ok: false, reason: 'process-rooted' };
    if (sessionInventory() === null) return { ok: false, reason: 'recheck-failed' };
    return { ok: true, reason: 'recheck-clear' };
  }
  if (overlapsAny(candidate.path, mounts)) return { ok: false, reason: 'container-mounted' };
  const rows = sessionInventory();
  if (rows === null) return { ok: false, reason: 'recheck-failed' };
  const owner = participantsByTopic(dataDir, rows).get(candidate.path);
  if (!sideAClear(owner?.participants, topicIdleReclaimDays()).pass) {
    return { ok: false, reason: 'recheck-topic-open' };
  }
  if (owner && topicIsBusy(owner.participants, dataDir)) return { ok: false, reason: 'recheck-topic-busy' };
  return { ok: true, reason: 'recheck-clear' };
}

/**
 * A process dying between the quarantine rename and restore/trash strands the entry (collectOrphanTopics walks
 * only v2-topics). Runs at the start of every apply pass; every entry found is pre-trash, so it is restored or
 * reconciled like a live rollback.
 */
async function recoverOrphanedQuarantine(dataDir: string, report: GcReport): Promise<void> {
  const quarantineRoot = path.join(dataDir, '.gc-quarantine');
  for (const entry of safeDirectories(quarantineRoot) ?? []) {
    const quarantinePath = path.join(quarantineRoot, entry);
    let originalPath: string;
    let category: GcCategory;
    try {
      // Prefer the sidecar, so a clone is never misread as a topic and sent through the per-repo prune path.
      const sidecar = cloneSidecarPath(quarantinePath);
      const metaFile = fs.existsSync(sidecar) ? sidecar : path.join(quarantinePath, QUARANTINE_META_FILE);
      const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8')) as {
        originalPath: string;
        category?: GcCategory;
      };
      originalPath = meta.originalPath;
      // Entries written before clones used quarantine carry no category; all are topics.
      category = meta.category ?? 'orphan-topic';
    } catch (err) {
      log.error('Storage GC: orphaned quarantine entry has no readable recovery metadata; leaving it as-is', {
        quarantinePath,
        err,
      });
      continue;
    }
    if (category === 'clone') {
      // A plain rename: reconcileQuarantine would misread a `worktrees` directory inside the clone's own tree.
      restoreQuarantinedClone(originalPath, quarantinePath);
      log.warn('Storage GC: restored an orphaned clone quarantine entry after an interrupted pass', {
        originalPath,
        quarantinePath,
      });
      record(report, {
        category: 'clone',
        path: originalPath,
        collect: false,
        reason: 'quarantine-restored',
        bytes: 0,
      });
      continue;
    }
    const placeholder: GcCandidate = {
      category: 'orphan-topic',
      path: originalPath,
      collect: false,
      reason: '',
      bytes: 0,
    };
    if (fs.existsSync(originalPath)) {
      // A spawn recreated the destination while the process was down: reconcile like a live rollback.
      await deregisterAfterRollback(reconcileQuarantine(placeholder, quarantinePath), dataDir);
      log.warn('Storage GC: reconciled an orphaned quarantine entry after an interrupted pass', {
        originalPath,
        quarantinePath,
      });
      record(report, {
        category: 'orphan-topic',
        path: originalPath,
        collect: false,
        reason: 'quarantine-reconciled',
        bytes: 0,
      });
      continue;
    }
    try {
      fs.rmSync(path.join(quarantinePath, QUARANTINE_META_FILE), { force: true });
      fs.renameSync(quarantinePath, originalPath);
      log.warn('Storage GC: restored an orphaned quarantine entry after an interrupted pass', {
        originalPath,
        quarantinePath,
      });
      record(report, {
        category: 'orphan-topic',
        path: originalPath,
        collect: false,
        reason: 'quarantine-recovered',
        bytes: 0,
      });
    } catch (err) {
      log.error('Storage GC: could not restore an orphaned quarantine entry; leaving it in quarantine', {
        originalPath,
        quarantinePath,
        err,
      });
      // The entry stayed, so put the marker back or no later pass can find it.
      rewriteQuarantineMarker(quarantinePath, originalPath);
    }
  }
  try {
    fs.rmdirSync(quarantineRoot); // only succeeds once genuinely empty
  } catch {
    // Non-empty (something is still stranded, already logged) or never existed: nothing to do.
  }
}

export async function runStorageGcOnce(dataDir: string = DATA_DIR, groupsDir: string = GROUPS_DIR): Promise<GcReport> {
  const mode = gcMode();
  const rows = await readSessionInventory();
  if (rows === null) {
    const report = emptyReport(mode, false);
    log.error('Storage GC: did not run — session inventory unavailable, nothing evaluated', {
      mode,
    });
    return report;
  }

  const report = emptyReport(mode, true);
  if (mode === 'apply') {
    await recoverOrphanedQuarantine(dataDir, report);
    await runPendingPrunes(dataDir);
  }
  const owners = new Map(
    [...participantsByTopic(dataDir, rows)].map(([key, value]) => [key, value.participants] as const),
  );
  const proofs = openCheckoutProofs();
  const skippedTopics = await collectOrphanTopics(report, dataDir, owners, proofs);
  await collectClones(report, dataDir, groupsDir, boundGitDirs(dataDir), proofs);

  if (mode === 'apply') {
    const demote = (candidate: GcCandidate, reason: string): void => {
      candidate.collect = false;
      candidate.reason = reason;
      report.collected -= 1;
      report.reclaimableBytes[candidate.category] -= candidate.bytes;
      report.skips[reason] = (report.skips[reason] ?? 0) + 1;
      if (candidate.category === 'orphan-topic') {
        report.topicSkipBytes[reason] = (report.topicSkipBytes[reason] ?? 0) + candidate.bytes;
      }
    };
    const mounts = runningContainerMounts();
    const cwds = liveProcessCwds();
    if (mounts === null || cwds === null) {
      log.error('Storage GC: liveness unreadable — removing nothing this pass', {
        mode,
        runtimeUnreadable: mounts === null,
        processTableUnreadable: cwds === null,
      });
      for (const candidate of report.candidates.filter((c) => c.collect)) {
        demote(candidate, mounts === null ? 'runtime-unreadable' : 'process-table-unreadable');
      }
    } else {
      for (const candidate of report.candidates) {
        if (!candidate.collect) continue;
        try {
          // A bare topic is trashed in the same lease block as its recheck; a clone re-proves after the quarantine
          // rename, and an idle topic re-fences inside `finalizeIdleCollection`.
          const recheck = await withCentralSync((): { ok: boolean; reason: string; trashed?: boolean } => {
            const verdict = stillDisposable(candidate, dataDir, mounts, cwds);
            if (!verdict.ok || candidate.category === 'clone' || candidate.idleSnapshot) return verdict;
            trashPath(candidate.path);
            return { ...verdict, trashed: true };
          }, 'storage gc recheck');
          if (!recheck.ok) {
            demote(candidate, recheck.reason);
            continue;
          }
          if (candidate.category === 'clone') {
            const finalized = await finalizeCloneCollection(candidate, dataDir);
            if (!finalized.ok) {
              demote(candidate, finalized.reason!);
              continue;
            }
          } else if (candidate.idleSnapshot) {
            const finalized = await finalizeIdleCollection(candidate, dataDir);
            if (!finalized.ok) {
              demote(candidate, finalized.reason!);
              continue;
            }
          }
          log.info('Storage GC: collected', { path: candidate.path, category: candidate.category });
        } catch (error) {
          demote(candidate, 'trash-failed');
          log.error('Storage GC: removal failed', { path: candidate.path, error });
        }
      }
    }
  }
  sizeSkippedTopics(report, skippedTopics);

  log.info('Storage GC: ran', {
    mode,
    examined: report.examined,
    collected: report.collected,
    reclaimableBytes: report.reclaimableBytes,
    skips: report.skips,
    topicSkipBytes: report.topicSkipBytes,
    unmeasuredSkips: report.unmeasuredSkips,
  });
  return report;
}

export async function _discoverWorktreesForTesting(dataDir: string = DATA_DIR): Promise<TopicWorktreeTarget[]> {
  return discover(dataDir, await readSessionInventory()).targets;
}

export async function _discoveryStatsForTesting(dataDir: string = DATA_DIR): Promise<DiscoveryResult> {
  return discover(dataDir, await readSessionInventory());
}

export async function _cleanupOneForTesting(
  target: TopicWorktreeTarget,
  dataDir: string = DATA_DIR,
  proofs?: CheckoutProofs,
): Promise<CloneCleanupDecision | OrphanLinkedWorktree | undefined> {
  return cleanupOne(target, dataDir, passLiveness(), proofs);
}

export function _hostPathForProcessCwdForTesting(mountinfoText: string, cwd: string): string | null {
  return resolveHostPathFromMountinfo(mountinfoText, cwd);
}

export function _liveProcessCwdsForTesting(procRoot: string): string[] | null {
  return liveProcessCwds(procRoot);
}

let intervalHandle: NodeJS.Timeout | null = null;
let startupHandle: NodeJS.Timeout | null = null;

export function startWorktreeCleanup(): void {
  if (intervalHandle || startupHandle) return;
  startupHandle = setTimeout(() => {
    startupHandle = null;
    void runWorktreeCleanupOnce().catch((err) => log.error('Worktree cleanup: startup run failed', { err }));
  }, STARTUP_DELAY_MS);
  startupHandle.unref?.();
  intervalHandle = setInterval(() => {
    void runWorktreeCleanupOnce().catch((err) => log.error('Worktree cleanup: periodic run failed', { err }));
  }, CLEANUP_INTERVAL_MS);
  intervalHandle.unref?.();
}

export function stopWorktreeCleanup(): void {
  if (startupHandle) clearTimeout(startupHandle);
  if (intervalHandle) clearInterval(intervalHandle);
  startupHandle = null;
  intervalHandle = null;
}

onHostStart(function worktreeCleanupHostStart() {
  // UNGUARDED: a synchronous startup failure must abort boot.
  startWorktreeCleanup();
  log.info('Worktree cleanup started');
});

onHostShutdown(function worktreeCleanupHostShutdown() {
  try {
    stopWorktreeCleanup();
  } catch (err) {
    log.error('Worktree cleanup failed to stop', { err });
  }
});
