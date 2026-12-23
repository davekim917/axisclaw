import { execFile, execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';

import {
  quiesceSessionsForRepositoryMounts,
  releaseRepositoryMountQuiescence,
  wakeRepositoryMountSessions,
  RepositoryMountQuiescenceError,
  type RepositoryMountQuiescence,
} from '../../container-restart.js';
import { effectiveCheckoutMode } from '../../checkout-mode.js';
import { CONTAINER_IMAGE, DATA_DIR, REPOSITORY_MOUNT_QUIESCENCE_TIMEOUT_MS } from '../../config.js';
import { MANAGED_GIT_HOOKS_SCAN_DIR, isScanPolicyRepositoryName } from '../../managed-git-hooks.js';
import { getAgentGroup } from '../../db/agent-groups.js';
import { getDb } from '../../db/connection.js';
import { getMessagingGroup } from '../../db/messaging-groups.js';
import { updateSession } from '../../db/sessions.js';
import { DEPENDENCY_CACHE_DIRNAME, type DependencyCacheMode } from '../../dependency-cache.js';
import { registerDeliveryAction, type DeliveryActionResult } from '../../delivery.js';
import { containerRunsAsHostUser } from '../../github-token-file.js';
import { unguarded } from '../../guard/index.js';
import { log } from '../../log.js';
import { resolveStoragePolicy } from '../../storage-manager.js';
import { reportCanonicalSharing } from './canonical-sharing.js';
import { refreshInSandbox } from './refresh-sandbox.js';
import type {
  ActionRefusal,
  CheckoutRead,
  RepositoryActionRequest,
  RepositoryActionResult,
} from '../../repository-action-ops.js';
import { RepositoryActionContractError, repositoryActionOps } from '../../repository-action-sandbox.js';
import { linkFarmsOffThread } from './farm-link-worker.js';
import { REPOSITORY_REQUEST_ID_PATTERN, runRepositoryActionDetached } from './job-runner.js';
import {
  assertRepositoryName,
  canonicalRepoDir,
  canonicalRepositoryProblem,
  repositoriesRoot,
  topicsRoot,
  fsyncDirectories,
  checkoutDirName,
  checkoutStagingRoot,
  cloneIdentity,
  defaultTopicBranch,
  isRepositoryLifecycleClaimed,
  isWorkgroupRepositoryMountClaimed,
  listTopicCheckouts,
  readCheckoutMetadata,
  readOriginPin,
  readTransferTombstone,
  removeCheckoutInheritedTags,
  removeStaleCheckoutStaging,
  resolveRepositoryWorkUnit,
  topicWorktreesDir,
  transferTombstonePath,
  withHostRepositoryLock,
  withRepositoryLifecycleClaims,
  writeCheckoutInheritedTags,
  writeCheckoutMetadata,
  writeOriginPin,
  writeTransferTombstone,
  type CheckoutStartedFrom,
  type OriginPin,
  type RepositoryTransferTombstone,
  type RepositoryWorkUnit,
  type TopicCheckout,
} from '../../repository-workspaces.js';
import { observedOriginsSha256 } from '../../repository-migration-recovery.js';
import { sessionsHoldRepoIngressFence } from '../../repo-fence-recovery.js';
import { readSessionOutbound } from '../mailbox/index.js';
import { sessionDir, withExistingMailboxSession, writeSessionMessageIfNew } from '../../session-manager.js';
import { safeGitArgs, safeGitConfigGet, safeGitEnv } from '../../safe-git.js';
import { ensureCanonicalCommondirSentinel, readCanonicalCommondir } from '../../canonical-git-commondir.js';
import type { Session } from '../../types.js';

export interface PublishStagedCanonicalInput {
  workgroupId: string;
  repo: string;
  origin: string;
  repositoryId: string;
  stagingPath: string;
  dataDir?: string;
}

interface RepositorySourceSessionState {
  id: string;
  running: boolean;
  spawning: boolean;
  processing: boolean;
  activeTool: boolean;
  continuation: boolean;
}

export interface TransferRepositoryWorktreeInput {
  workgroupId: string;
  repo: string;
  source: RepositoryWorkUnit;
  destination: RepositoryWorkUnit;
  loadSourceSessions: () => Promise<RepositorySourceSessionState[]> | RepositorySourceSessionState[];
  /**
   * Asked under the lifecycle claims, BEFORE any quiescence, only when the
   * source tombstone records a finished move here. True answers it as it
   * stands (nothing drained, no hook runs); false takes the ordinary path,
   * whose recovery re-adopts barriers a crashed attempt left.
   */
  answerCompletedMoveWithoutQuiescence?: () => Promise<boolean> | boolean;
  beforeSourceActivityCheckWhileClaimed?: () => Promise<void> | void;
  beforeMoveWhileClaimed?: () => Promise<void> | void;
  afterMoveWhileClaimed?: (result: { sourcePath: string; destinationPath: string }) => Promise<void> | void;
  dataDir?: string;
}

class RepositorySourceActiveError extends Error {
  constructor(readonly sessionIds: string[]) {
    super(`source topic is active in session(s): ${sessionIds.join(', ')}`);
    this.name = 'RepositorySourceActiveError';
  }
}

function git(cwd: string, args: string[], timeout = 120_000): string {
  const config = path.join(cwd, '.git', 'config');
  return execFileSync('git', safeGitArgs(args, fs.existsSync(config) ? config : undefined), {
    cwd,
    env: safeGitEnv(),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout,
  }).trim();
}

const execFileAsync = promisify(execFile);

/** For a git that can run for seconds or minutes: `git` holds the host's whole event loop until the child exits. */
async function gitOffLoop(cwd: string, args: string[], timeout: number): Promise<string> {
  const config = path.join(cwd, '.git', 'config');
  const run = execFileAsync('git', safeGitArgs(args, fs.existsSync(config) ? config : undefined), {
    cwd,
    env: safeGitEnv(),
    encoding: 'utf8',
    timeout,
  });
  run.child.stdin?.end();
  return (await run).stdout.trim();
}

function tryGit(cwd: string, args: string[], timeout = 120_000): string | null {
  try {
    return git(cwd, args, timeout);
  } catch {
    return null;
  }
}

function normalizeOrigin(value: string): string {
  if (process.env.NANOCLAW_REPOSITORY_ALLOW_LOCAL_ORIGIN === '1' && path.isAbsolute(value)) {
    return fs.realpathSync(value).replace(/\/+$/, '');
  }
  const parsed = new URL(value);
  if (parsed.username || parsed.password) throw new Error('repository origin must not contain credentials');
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'github.com') {
    throw new Error('repository origin must be an HTTPS github.com URL');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('repository origin must not include query parameters or fragments');
  }
  return parsed
    .toString()
    .replace(/\.git\/?$/i, '')
    .replace(/\/+$/, '');
}

function normalizedRepositoryIdentity(origin: string, requested: string): string {
  if (process.env.NANOCLAW_REPOSITORY_ALLOW_LOCAL_ORIGIN === '1' && path.isAbsolute(origin)) {
    if (!requested) throw new Error('repository identity is required for a local test origin');
    return requested;
  }
  const parsed = new URL(origin);
  const parts = parsed.pathname
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .filter(Boolean);
  if (parts.length !== 2) throw new Error('repository origin must identify exactly one GitHub owner/repository');
  const derived = `github.com/${parts[0].toLowerCase()}/${parts[1].toLowerCase()}`;
  if (requested.toLowerCase() !== derived) {
    throw new Error('repository identity does not match normalized origin');
  }
  return derived;
}

/** The file-level checks of a normal clone: no Git, so they are safe to run on a repository a container can write. */
function assertCanonicalLayout(repoPath: string, label: string): void {
  const rootStat = fs.lstatSync(repoPath);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error(`${label} must not be a symlink`);
  const gitStat = fs.lstatSync(path.join(repoPath, '.git'));
  if (gitStat.isSymbolicLink() || !gitStat.isDirectory()) throw new Error(`${label} must be a normal clone`);
  if (readCanonicalCommondir(path.join(repoPath, '.git')) === 'foreign') {
    throw new Error(`${label} must be a normal clone, and its .git holds a commondir file that is not the sentinel`);
  }
}

const REFUSAL_MESSAGES: Record<ActionRefusal, (label: string) => string> = {
  'commondir-elsewhere': (label) =>
    `${label} must be a normal clone, and its Git common dir (commondir) does not resolve to its own .git`,
  'not-normal-clone': (label) => `${label} must be a normal clone`,
  'identity-ambiguous': (label) => `${label} repository identity is ambiguous`,
  'submodule-gitlink': (label) => `${label} has a submodule gitlink; publication refused and staging retained`,
  'worktree-gitlink': () => 'source worktree contains a submodule gitlink, which git worktree move refuses',
  dirty: (label) => `${label} has local modifications and was left untouched`,
  'not-linked-worktree': () => 'source checkout is not a linked worktree',
  'other-canonical': () => 'source worktree is attached to a different canonical',
  locked: () => 'source worktree is locked',
  'registration-mismatch': () => "source worktree's registration in the canonical does not name it",
};

/** Refusals about the repository's shape name it by `label`; those about its content by `contentLabel`. */
function refusalMessage(refused: ActionRefusal, label: string, contentLabel = label): string {
  const content: ReadonlySet<ActionRefusal> = new Set(['submodule-gitlink', 'dirty']);
  return REFUSAL_MESSAGES[refused](content.has(refused) ? contentLabel : label);
}

/** One sandboxed step; a refusal throws with the label, and a sandbox that gives no answer throws too. */
async function inSandbox(
  request: RepositoryActionRequest,
  roots: readonly string[],
  label: string,
  contentLabel = label,
) {
  const result = await repositoryActionOps.run(request, roots);
  if (result.refused) throw new Error(refusalMessage(result.refused, label, contentLabel));
  return result;
}

/** The file-level layout checks here, then Git's own answer from the sandbox, read-only. */
async function assertNormalCloneSandboxed(repoPath: string, label: string, root: string, clean = false): Promise<void> {
  assertCanonicalLayout(repoPath, label);
  await inSandbox({ op: 'inspect-clone', path: repoPath, clean }, [root], label);
}

function validateCloneOrigin(repoPath: string, expected: string): void {
  const actual = safeGitConfigGet(path.join(repoPath, '.git', 'config'), 'remote.origin.url');
  if (!actual) throw new Error('repository staging clone has no origin');
  const normalizedActual = normalizeOrigin(actual);
  const normalizedExpected = normalizeOrigin(expected);
  if (normalizedActual !== normalizedExpected) {
    const observed = [normalizedActual, normalizedExpected];
    throw new Error(
      `repository origin mismatch (${new Set(observed).size} distinct values; ` +
        `observedOriginsSha256=${observedOriginsSha256(observed)})`,
    );
  }
}

function fsyncParent(file: string): void {
  const fd = fs.openSync(path.dirname(file), fs.constants.O_RDONLY);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** A canonical reads every object from its own store: an alternates file that is not an empty regular file is refused. */
export function assertNoObjectAlternates(repoPath: string): void {
  const objectsInfo = path.join(repoPath, '.git', 'objects', 'info');
  for (const name of ['alternates', 'http-alternates']) {
    const alternate = path.join(objectsInfo, name);
    try {
      const stat = fs.lstatSync(alternate);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size !== 0) {
        throw new Error(`repository clone uses forbidden object alternates: ${alternate}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

/**
 * The read-only half of sanitizeCanonicalConfig: refuse object alternates, a
 * config origin other than the requested one, and an unsupported object format.
 * It writes nothing, so it can validate a canonical that live containers mount.
 */
function assertCanonicalConfigContract(
  repoPath: string,
  expectedOrigin: string,
): { origin: string; objectFormat: string | null } {
  const config = path.join(repoPath, '.git', 'config');
  assertNoObjectAlternates(repoPath);
  const origin = safeGitConfigGet(config, 'remote.origin.url');
  if (!origin || normalizeOrigin(origin) !== normalizeOrigin(expectedOrigin)) {
    throw new Error('repository config origin does not match the requested canonical');
  }
  const objectFormat = safeGitConfigGet(config, 'extensions.objectFormat');
  if (objectFormat && objectFormat !== 'sha1' && objectFormat !== 'sha256') {
    throw new Error(`unsupported repository object format: ${objectFormat}`);
  }
  return { origin, objectFormat };
}

/** Rebuilt from selected values: no container-supplied setting may survive publication. */
function sanitizeCanonicalConfig(repoPath: string, expectedOrigin: string): void {
  const config = path.join(repoPath, '.git', 'config');
  const objectsInfo = path.join(repoPath, '.git', 'objects', 'info');
  const { origin, objectFormat } = assertCanonicalConfigContract(repoPath, expectedOrigin);
  fs.mkdirSync(objectsInfo, { recursive: true, mode: 0o700 });
  for (const name of ['alternates', 'http-alternates']) {
    try {
      fs.writeFileSync(path.join(objectsInfo, name), '', { flag: 'wx', mode: 0o600 });
    } catch (error) {
      // Already present, and assertCanonicalConfigContract proved it empty.
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  const formatVersion = objectFormat === 'sha256' ? '1' : '0';
  const escapedOrigin = normalizeOrigin(origin).replaceAll('\\', '\\\\').replaceAll('"', '\\"');
  // Scan-policy repos point at the host-managed read-only hook dir; hooksPath
  // itself is the signal spawn reads to mount it.
  const hooksPath = isScanPolicyRepositoryName(path.basename(repoPath)) ? MANAGED_GIT_HOOKS_SCAN_DIR : '/dev/null';
  // Quoted: the escaping below is only correct inside a quoted git-config value.
  const escapedHooksPath = hooksPath.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
  const body =
    `[core]\n\trepositoryformatversion = ${formatVersion}\n\tfilemode = true\n\tbare = false\n` +
    `\tlogallrefupdates = true\n\thooksPath = "${escapedHooksPath}"\n\tfsmonitor = false\n` +
    (objectFormat === 'sha256' ? `[extensions]\n\tobjectFormat = sha256\n` : '') +
    `[remote "origin"]\n\turl = ${escapedOrigin}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n` +
    `[gc]\n\tauto = 0\n\tworktreePruneExpire = never\n`;
  const stat = fs.lstatSync(config);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('canonical Git config is not a regular file');
  const temp = `${config}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(temp, body, { flag: 'wx', mode: stat.mode & 0o7777 });
    const fd = fs.openSync(temp, fs.constants.O_RDONLY);
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, config);
    fsyncParent(config);
  } finally {
    try {
      fs.unlinkSync(temp);
    } catch {
      // Published or never created.
    }
  }
}

/**
 * A submodule carries its own Git config, which no host override reaches, and status enters it; publication refuses
 * one outright and leaves staging in place.
 */
/** The file-level half; the sandbox's clean check refuses a gitlink in the index. */
function assertNoSubmoduleFile(repoPath: string, what: string): void {
  if (fs.lstatSync(path.join(repoPath, '.gitmodules'), { throwIfNoEntry: false })) {
    throw new Error(`${what} has submodules (.gitmodules); publication refused and staging retained`);
  }
}

function assertPinMatchesRequest(
  pin: OriginPin | null,
  input: { workgroupId: string; repo: string },
  normalizedInputOrigin: string,
  repositoryId: string,
): void {
  if (
    !pin ||
    pin.kind === 'local-only' ||
    normalizeOrigin(pin.origin) !== normalizedInputOrigin ||
    pin.repositoryId !== repositoryId
  ) {
    throw new Error(`origin pin conflict or repository identity mismatch for ${input.workgroupId}/${input.repo}`);
  }
}

/**
 * Early refusal before the drain, so a publish that can only be refused never
 * stops the workgroup's containers first. publishStagedCanonical repeats these
 * under the lock and stays authoritative.
 */
async function assertPublishCanMatchCanonical(input: {
  workgroupId: string;
  repo: string;
  origin: string;
  repositoryId: string;
  dataDir?: string;
}): Promise<void> {
  const normalizedInputOrigin = normalizeOrigin(input.origin);
  const repositoryId = normalizedRepositoryIdentity(normalizedInputOrigin, input.repositoryId);
  const canonical = canonicalRepoDir(input.workgroupId, input.repo, input.dataDir);
  const pin = readOriginPin(input.workgroupId, input.repo, input.dataDir);
  if (fs.existsSync(canonical)) {
    await assertNormalCloneSandboxed(canonical, 'existing canonical repository', path.dirname(canonical));
    validateCloneOrigin(canonical, input.origin);
    assertPinMatchesRequest(pin, input, normalizedInputOrigin, repositoryId);
  } else if (pin) {
    // A pin with no canonical is a crash between pin and rename.
    assertPinMatchesRequest(pin, input, normalizedInputOrigin, repositoryId);
  }
}

export async function publishStagedCanonical(
  input: PublishStagedCanonicalInput,
): Promise<{ status: 'published' | 'existing'; canonicalPath: string }> {
  const dataDir = input.dataDir;
  const canonical = canonicalRepoDir(input.workgroupId, input.repo, dataDir);
  const normalizedInputOrigin = normalizeOrigin(input.origin);
  const repositoryId = normalizedRepositoryIdentity(normalizedInputOrigin, input.repositoryId);

  const stagingRoot = path.dirname(input.stagingPath);
  return withHostRepositoryLock(
    input.workgroupId,
    input.repo,
    async () => {
      if (fs.existsSync(canonical)) {
        // Read-only on an existing canonical: other threads' containers hold
        // bind mounts of its config, HEAD and index, so a rewrite changes it
        // under them (and a config change would leave them without the managed
        // hook until restart). Validate, discard staging, answer.
        await assertNormalCloneSandboxed(canonical, 'existing canonical repository', path.dirname(canonical));
        validateCloneOrigin(canonical, input.origin);
        assertCanonicalConfigContract(canonical, input.origin);
        assertPinMatchesRequest(
          readOriginPin(input.workgroupId, input.repo, dataDir),
          input,
          normalizedInputOrigin,
          repositoryId,
        );
        if (fs.existsSync(input.stagingPath)) {
          if (fs.realpathSync(input.stagingPath) === fs.realpathSync(canonical)) {
            throw new Error('repository staging path aliases the canonical');
          }
          assertCanonicalLayout(input.stagingPath, 'idempotent repository staging path');
          validateCloneOrigin(input.stagingPath, input.origin);
          // The host's template config first, so the sandbox's Git reads no config the agent wrote.
          sanitizeCanonicalConfig(input.stagingPath, input.origin);
          assertNoSubmoduleFile(input.stagingPath, 'idempotent repository staging clone');
          const inspected = await repositoryActionOps.run(
            { op: 'inspect-clone', path: input.stagingPath, clean: true },
            [stagingRoot],
          );
          if (inspected.refused === 'dirty') {
            throw new Error('idempotent repository staging clone is dirty and was retained');
          }
          if (inspected.refused) {
            throw new Error(
              refusalMessage(
                inspected.refused,
                'idempotent repository staging path',
                'idempotent repository staging clone',
              ),
            );
          }
          fs.rmSync(input.stagingPath, { recursive: true });
          fsyncDirectories(path.dirname(input.stagingPath));
          try {
            fs.rmdirSync(path.dirname(input.stagingPath));
          } catch {
            // The request root can contain retained diagnostics.
          }
        }
        return { status: 'existing' as const, canonicalPath: canonical };
      }

      // Validate staging only when publication is still needed: a retry after a
      // crash post-rename is satisfied by the canonical though staging is gone.
      assertCanonicalLayout(input.stagingPath, 'repository staging path');
      validateCloneOrigin(input.stagingPath, input.origin);
      // Git never hardlinks from a shallow repository, so every clone checkout of one would copy its objects.
      if (fs.lstatSync(path.join(input.stagingPath, '.git', 'shallow'), { throwIfNoEntry: false })) {
        throw new Error('repository staging clone is shallow; a workgroup canonical must hold full history');
      }
      // The host's template config first, so the sandbox's Git reads no config the agent wrote.
      sanitizeCanonicalConfig(input.stagingPath, input.origin);
      assertNoSubmoduleFile(input.stagingPath, 'repository staging clone');
      // Checks clean, then detaches onto HEAD: the host canonical must not own a user branch.
      await inSandbox(
        { op: 'detach', path: input.stagingPath },
        [stagingRoot],
        'repository staging path',
        'repository staging clone',
      );
      // The sandbox wrote the staging clone; its config contract is proved again before anything is pinned.
      assertCanonicalConfigContract(input.stagingPath, input.origin);
      // Published already carrying its commondir sentinel, so it never exists without one.
      if (ensureCanonicalCommondirSentinel(path.join(input.stagingPath, '.git')) !== 'sentinel') {
        throw new Error('repository staging clone .git holds a commondir file that is not the sentinel');
      }

      fs.mkdirSync(path.dirname(canonical), { recursive: true, mode: 0o700 });
      writeOriginPin(input.workgroupId, input.repo, { origin: normalizedInputOrigin, repositoryId }, dataDir);
      // Same filesystem, so rename is atomic; EXDEV is a hard error, never a
      // copy fallback that could publish a partial canonical.
      fs.renameSync(input.stagingPath, canonical);
      fsyncDirectories(path.dirname(input.stagingPath), path.dirname(canonical));
      // Nothing may rewrite the canonical after the rename: a spawn can bind its
      // .git/config by path the instant it appears, and `git config` replaces
      // the file via rename, orphaning that mount. The gc keys are already in
      // the staging config.
      return { status: 'published' as const, canonicalPath: canonical };
    },
    dataDir,
  );
}

export async function refreshCanonicalFromLocalRefs(input: {
  workgroupId: string;
  repo: string;
  dataDir?: string;
}): Promise<{ oid: string; ref: string }> {
  const canonical = canonicalRepoDir(input.workgroupId, input.repo, input.dataDir);
  return withHostRepositoryLock(
    input.workgroupId,
    input.repo,
    async () => {
      reportCanonicalSharingSafely(input.workgroupId, input.repo, input.dataDir);
      assertCanonicalLayout(canonical, 'canonical repository');
      return refreshInSandbox(canonical, CONTAINER_IMAGE);
    },
    input.dataDir,
  );
}

function removeOwnedTombstone(file: string): void {
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('repository transfer tombstone is not a regular file');
    fs.unlinkSync(file);
    fsyncParent(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

/**
 * The finished move the source tombstone records, or null when the ordinary
 * path still has work. Same predicate as the recovery branch in
 * `transferRepositoryWorktree`, without its repairs.
 */
function completedTransfer(
  input: TransferRepositoryWorktreeInput,
): { sourcePath: string; destinationPath: string } | null {
  const tombstone = readTransferTombstone(input.source, input.repo, input.dataDir);
  if (!tombstone || tombstone.phase !== 'moved' || tombstone.destinationWorkUnitKey !== input.destination.key) {
    return null;
  }
  if (readTransferTombstone(input.destination, input.repo, input.dataDir)) return null;
  if (fs.existsSync(tombstone.sourcePath) || !fs.existsSync(tombstone.destinationPath)) return null;
  return { sourcePath: tombstone.sourcePath, destinationPath: tombstone.destinationPath };
}

export async function transferRepositoryWorktree(
  input: TransferRepositoryWorktreeInput,
): Promise<{ sourcePath: string; destinationPath: string; alreadyMoved?: true }> {
  if (input.source.workgroupId !== input.workgroupId || input.destination.workgroupId !== input.workgroupId) {
    throw new Error('source and destination must use the same workgroup canonical');
  }
  if (input.source.key === input.destination.key) throw new Error('source and destination topics are identical');

  return withRepositoryLifecycleClaims([input.source, input.destination], async () => {
    // A duplicate of a finished move must not drain (drains stop, and may
    // kill, every container involved). Tombstones only change under both
    // lifecycle claims, held here, so reading them before the Git lock is sound.
    if (input.answerCompletedMoveWithoutQuiescence) {
      const completed = completedTransfer(input);
      if (completed && (await input.answerCompletedMoveWithoutQuiescence())) {
        return { ...completed, alreadyMoved: true as const };
      }
    }
    // Quiesce source writers BEFORE taking the Git lock: a draining tool may
    // need that lock, and taking it first would deadlock.
    await input.beforeSourceActivityCheckWhileClaimed?.();
    return withHostRepositoryLock(
      input.workgroupId,
      input.repo,
      async () => {
        // Claims were taken before observing activity, so a later source spawn
        // fails at the spawn gate and no fresh writer can enter before proof.
        const sourceSessions = await input.loadSourceSessions();
        const active = sourceSessions.filter(
          (session) =>
            session.running || session.spawning || session.processing || session.activeTool || session.continuation,
        );
        if (active.length > 0) {
          throw new RepositorySourceActiveError(active.map((session) => session.id));
        }

        // Stop destination siblings (they mount the topic root) before the moved
        // directory appears, or a finishing turn mutates the transferred tree.
        await input.beforeMoveWhileClaimed?.();

        const canonical = canonicalRepoDir(input.workgroupId, input.repo, input.dataDir);
        assertCanonicalLayout(canonical, 'canonical repository');
        const sourcePath = path.join(topicWorktreesDir(input.source, input.dataDir), input.repo);
        const destinationPath = path.join(topicWorktreesDir(input.destination, input.dataDir), input.repo);
        const roots = [path.dirname(canonical), path.join(topicsRoot(input.dataDir), input.workgroupId)];
        // Points the canonical's registration at where the worktree now is; the move is not done until it holds.
        const relink = (worktree: string, previous: string) =>
          inSandbox({ op: 'relink', canonical, worktree, previous }, roots, 'transferred worktree');
        const reverseTombstone = readTransferTombstone(input.destination, input.repo, input.dataDir);
        if (
          reverseTombstone &&
          (reverseTombstone.sourceWorkUnitKey !== input.destination.key ||
            reverseTombstone.destinationWorkUnitKey !== input.source.key)
        ) {
          throw new Error('destination topic is tombstoned by a different transfer');
        }
        const existingSourceTombstone = readTransferTombstone(input.source, input.repo, input.dataDir);
        if (existingSourceTombstone) {
          if (existingSourceTombstone.destinationWorkUnitKey !== input.destination.key) {
            throw new Error('source topic worktree was transferred onward to a different destination');
          }
          const sourceExists = fs.existsSync(existingSourceTombstone.sourcePath);
          const destinationExists = fs.existsSync(existingSourceTombstone.destinationPath);
          if (!sourceExists && destinationExists) {
            if (existingSourceTombstone.phase === 'prepared') {
              // A crash between the rename and the relink leaves the registration naming the source.
              await relink(existingSourceTombstone.destinationPath, existingSourceTombstone.sourcePath);
              writeTransferTombstone(
                input.source,
                input.repo,
                { ...existingSourceTombstone, phase: 'moved' },
                input.dataDir,
              );
            }
            const recoveredResult = {
              sourcePath: existingSourceTombstone.sourcePath,
              destinationPath: existingSourceTombstone.destinationPath,
            };
            if (reverseTombstone) {
              removeOwnedTombstone(transferTombstonePath(input.destination, input.repo, input.dataDir));
            }
            await input.afterMoveWhileClaimed?.(recoveredResult);
            return recoveredResult;
          }
          if (sourceExists && !destinationExists && existingSourceTombstone.phase === 'prepared') {
            // A rollback that renamed back but never relinked leaves the registration naming the destination.
            await relink(existingSourceTombstone.sourcePath, existingSourceTombstone.destinationPath);
            removeOwnedTombstone(transferTombstonePath(input.source, input.repo, input.dataDir));
          } else {
            throw new Error('repository transfer tombstone and filesystem state are inconsistent');
          }
        }
        if (!fs.existsSync(sourcePath)) throw new Error(`source worktree does not exist: ${sourcePath}`);
        const pointer = path.join(sourcePath, '.git');
        if (!fs.lstatSync(pointer).isFile()) throw new Error('source checkout is not a linked worktree');
        await inSandbox({ op: 'transfer-check', canonical, source: sourcePath }, roots, 'canonical repository');

        if (fs.existsSync(destinationPath)) {
          const entries = fs.readdirSync(destinationPath);
          if (entries.length > 0) throw new Error(`destination is not empty: ${destinationPath}`);
          fs.rmdirSync(destinationPath);
        }

        fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
        const tombstone: RepositoryTransferTombstone = {
          version: 1,
          phase: 'prepared',
          workgroupId: input.workgroupId,
          repo: input.repo,
          sourceWorkUnitKey: input.source.key,
          destinationWorkUnitKey: input.destination.key,
          sourcePath,
          destinationPath,
          createdAt: new Date().toISOString(),
        };

        writeTransferTombstone(input.source, input.repo, tombstone, input.dataDir);
        try {
          // The host renames; the sandbox then repoints the one registration, as `git worktree move` would.
          fs.renameSync(sourcePath, destinationPath);
          fsyncDirectories(path.dirname(sourcePath), path.dirname(destinationPath));
          await relink(destinationPath, sourcePath);
          writeTransferTombstone(input.source, input.repo, { ...tombstone, phase: 'moved' }, input.dataDir);
          if (reverseTombstone) {
            removeOwnedTombstone(transferTombstonePath(input.destination, input.repo, input.dataDir));
          }
        } catch (error) {
          // Restore the original path and its registration; the tombstone goes only once both are proved.
          if (fs.existsSync(destinationPath) && !fs.existsSync(sourcePath)) {
            fs.renameSync(destinationPath, sourcePath);
            fsyncDirectories(path.dirname(destinationPath), path.dirname(sourcePath));
          }
          if (fs.existsSync(sourcePath) && !fs.existsSync(destinationPath)) {
            await relink(sourcePath, destinationPath);
            removeOwnedTombstone(transferTombstonePath(input.source, input.repo, input.dataDir));
          }
          throw error;
        }
        const result = { sourcePath, destinationPath };
        await input.afterMoveWhileClaimed?.(result);
        return result;
      },
      input.dataDir,
    );
  });
}

/** Only a `repository_checkout` answer carries these; other actions answer with the message alone. */
interface RepositoryActionResponseDetail {
  dirName?: string;
  branch?: string;
  created?: boolean;
  startedFrom?: CheckoutStartedFrom;
  objectsLinked?: boolean;
  farmsLinked?: number;
  retryable?: boolean;
}

async function response(
  session: Session,
  requestId: string,
  ok: boolean,
  message: string,
  detail: RepositoryActionResponseDetail = {},
): Promise<void> {
  const id = `repository-action-response-${requestId}`;
  const written = await withExistingMailboxSession(session.agent_group_id, session.id, async (mailbox) => {
    if (mailbox.inboundHasMessage(id)) return false;
    await mailbox.insertMessage({
      id,
      kind: 'system',
      timestamp: new Date().toISOString(),
      platformId: null,
      channelType: null,
      threadId: null,
      content: JSON.stringify({ type: 'repository_action_response', requestId, ok, message, ...detail }),
      processAfter: null,
      recurrence: null,
      trigger: 0,
    });
    return true;
  });
  if (written === undefined) {
    log.warn('Repository action response dropped — session mailbox is gone', { requestId, sessionId: session.id });
    return;
  }
  // A sweep may have quiet-marked this session while the action ran (its container stopped meanwhile). Moving
  // last_active ends that mark, so the next sweep applies the runner's ack to this row instead of skipping it.
  if (!written) return;
  try {
    await updateSession(session.id, { last_active: new Date().toISOString() });
  } catch (err) {
    // The row is durable; a lost bump only delays settlement until the quiet mark lapses. Throwing here would
    // fail the action after its answer was written, and a retried checkout would run the work twice.
    log.warn('Repository action response written but the quiet mark was not cleared', {
      requestId,
      sessionId: session.id,
      err,
    });
  }
}

// repository_checkout: one independent clone per (thread, branch), built in
// the topic's staging dir (outside every container mount) and published with
// one rename, so a checkout exists only once ready. Runs on the host because
// in a container the canonical and topic root are different mounts: link(2)
// returns EXDEV and Git would copy every object.

export interface CheckoutFarmPolicy {
  /** `apply` links farms, `report` logs what it would link, `off` shares nothing. */
  mode: DependencyCacheMode;
  fingerprint?: () => string | null;
}

export interface CheckoutRepositoryInput {
  workgroupId: string;
  workUnit: RepositoryWorkUnit;
  repo: string;
  branch: string | null;
  requestId: string;
  dataDir?: string;
  farms?: CheckoutFarmPolicy;
}

export interface CheckoutRepositoryResult {
  dirName: string;
  path: string;
  /** `null` only for a legacy linked checkout on a detached HEAD. */
  branch: string | null;
  created: boolean;
  shape: 'clone' | 'linked';
  startedFrom?: CheckoutStartedFrom;
  objectsLinked?: boolean;
  farmsLinked: number;
}

/** `retryable` when waiting a few seconds is the whole fix. */
class RepositoryCheckoutError extends Error {
  constructor(
    message: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = 'RepositoryCheckoutError';
  }
}

export interface RepositoryCheckoutHooks {
  afterStagingPopulated?: (stagingCheckoutPath: string) => Promise<void> | void;
}

let checkoutHooks: RepositoryCheckoutHooks = {};

export function _setRepositoryCheckoutHooksForTesting(hooks: RepositoryCheckoutHooks | null): void {
  checkoutHooks = hooks ?? {};
}

export function repositoryCheckoutLane(workgroupId: string, workUnit: RepositoryWorkUnit): string {
  return `checkout:${workgroupId}:${workUnit.id}`;
}

function gitWithInput(cwd: string, args: string[], input: string, timeout = 120_000): void {
  const config = path.join(cwd, '.git', 'config');
  execFileSync('git', safeGitArgs(args, fs.existsSync(config) ? config : undefined), {
    cwd,
    env: safeGitEnv(),
    input,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout,
  });
}

/** A symbolic ref is deleted itself, never its target. */
function deleteRefs(repoPath: string, refs: string[]): void {
  if (refs.length === 0) return;
  gitWithInput(repoPath, ['update-ref', '--stdin'], refs.map((ref) => `option no-deref\ndelete ${ref}\n`).join(''));
}

/** Checked without letting `--branch` expand `@{-N}`; Git's own name check comes back from the sandbox. */
function assertCheckoutBranch(branch: string, gitAccepts: boolean | null): void {
  if (!branch || branch === 'HEAD' || branch.startsWith('-') || gitAccepts !== true) {
    throw new RepositoryCheckoutError(`Invalid branch name: ${JSON.stringify(branch)}`);
  }
}

/** One request's Git reads, keyed by checkout path. */
type CheckoutReads = ReadonlyMap<string, CheckoutRead>;

/** HEAD's branch, or null when detached. Never a guess: a HEAD Git could not read refuses, naming the checkout. */
function currentBranch(checkout: TopicCheckout, reads: CheckoutReads): string | null {
  const read = reads.get(checkout.path);
  if (!read || read.unreadable !== undefined) {
    throw new RepositoryCheckoutError(
      `${checkout.name}'s branch could not be read (${read?.unreadable ?? 'not inspected'}); it was left untouched, ` +
        'and no second checkout is made beside it',
    );
  }
  return read.branch ?? null;
}

/** A clone's recorded branch, a linked worktree's current one; `null` when unknown. */
function branchOfCheckout(checkout: TopicCheckout, reads: CheckoutReads): string | null {
  if (checkout.shape === 'linked') return currentBranch(checkout, reads);
  if (checkout.shape !== 'clone') return null;
  try {
    return readCheckoutMetadata(checkout.path)?.branch ?? null;
  } catch {
    return null;
  }
}

interface CheckoutTarget {
  dirName: string;
  path: string;
  /** Ignored when `existing`. */
  branch: string;
  existing: TopicCheckout | null;
}

/**
 * No branch -> `<repo>`; `<repo>` absent or on this branch -> `<repo>`;
 * otherwise `<repo>@<slug>`. A `<repo>` whose branch can't be read serves only
 * branchless requests.
 */
function selectCheckoutTarget(
  topicRoot: string,
  checkouts: TopicCheckout[],
  repo: string,
  branch: string | null,
  workUnit: RepositoryWorkUnit,
  reads: CheckoutReads,
): CheckoutTarget {
  const named = (name: string): TopicCheckout | null => checkouts.find((checkout) => checkout.name === name) ?? null;
  const primary = named(repo);
  const at = (dirName: string, targetBranch: string, existing: TopicCheckout | null): CheckoutTarget => ({
    dirName,
    path: path.join(topicRoot, dirName),
    branch: targetBranch,
    existing,
  });
  if (branch === null) return at(repo, defaultTopicBranch(workUnit, repo), primary);
  if (!primary) return at(repo, branch, null);
  const dirName = checkoutDirName(repo, branch);
  const sibling = named(dirName);
  let primaryBranch: string | null;
  try {
    primaryBranch = branchOfCheckout(primary, reads);
  } catch (error) {
    // A checkout already made for this branch is still served; only a new one beside an unreadable primary is refused.
    if (sibling && error instanceof RepositoryCheckoutError) return at(dirName, branch, sibling);
    throw error;
  }
  if (primaryBranch === branch) return at(repo, branch, primary);
  return at(dirName, branch, sibling);
}

/**
 * A clone must still be on its recorded branch with an origin its pin allows;
 * a linked worktree must belong to this workgroup's canonical. Anything else is
 * refused and left as it is.
 */
function validateExistingCheckout(input: {
  checkout: TopicCheckout;
  repo: string;
  branch: string | null;
  pin: OriginPin;
  reads: CheckoutReads;
}): string | null {
  const { checkout, reads } = input;
  if (checkout.shape === 'unknown') {
    throw new RepositoryCheckoutError(`${checkout.name} is not a Git checkout and was left untouched`);
  }
  if (checkout.shape === 'linked') {
    if (reads.get(checkout.path)?.commonDirIsCanonical !== true) {
      throw new RepositoryCheckoutError(
        `${checkout.name} is a linked worktree Git cannot serve from this workgroup's canonical; it was left untouched`,
      );
    }
    const current = currentBranch(checkout, reads);
    if (input.branch !== null && current !== input.branch) {
      throw new RepositoryCheckoutError(
        `${checkout.name} is on '${current ?? 'detached HEAD'}', not '${input.branch}'; it was left untouched`,
      );
    }
    return current;
  }
  const metadata = readCheckoutMetadata(checkout.path);
  if (!metadata || metadata.repo !== input.repo) {
    throw new RepositoryCheckoutError(`${checkout.name} is a clone this host did not record; it was left untouched`);
  }
  const current = currentBranch(checkout, reads);
  if (current !== metadata.branch) {
    throw new RepositoryCheckoutError(
      `${checkout.name} is on '${current ?? 'detached HEAD'}' but its recorded branch is '${metadata.branch}'. ` +
        'A checkout is never served for another branch; it was left untouched.',
    );
  }
  if (input.branch !== null && input.branch !== metadata.branch) {
    throw new RepositoryCheckoutError(
      `${checkout.name} is recorded for '${metadata.branch}', not '${input.branch}'; it was left untouched`,
    );
  }
  const configured = safeGitConfigGet(path.join(checkout.path, '.git', 'config'), 'remote.origin.url');
  if (input.pin.kind === 'local-only') {
    if (configured)
      throw new RepositoryCheckoutError(`${checkout.name} has an origin, but its canonical is local-only`);
  } else {
    let matches: boolean;
    try {
      matches = configured !== null && normalizeOrigin(configured) === normalizeOrigin(input.pin.origin);
    } catch {
      matches = false;
    }
    if (!matches)
      throw new RepositoryCheckoutError(`${checkout.name}'s origin does not match the workgroup's origin pin`);
  }
  return metadata.branch;
}

function objectsAreLinked(clonePath: string, canonicalPath: string): boolean {
  const objects = path.join(clonePath, '.git', 'objects');
  const canonicalObjects = path.join(canonicalPath, '.git', 'objects');
  const list = (dir: string): string[] | null => {
    try {
      return fs.readdirSync(dir).sort();
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : null;
    }
  };
  const sameFile = (relative: string): boolean => {
    try {
      const own = fs.lstatSync(path.join(objects, relative), { bigint: true });
      const shared = fs.lstatSync(path.join(canonicalObjects, relative), { bigint: true });
      return own.isFile() && own.dev === shared.dev && own.ino === shared.ino;
    } catch {
      return false;
    }
  };
  const packDir = list(path.join(objects, 'pack'));
  const fanouts = list(objects);
  if (packDir === null || fanouts === null) return false;
  const packs = packDir.filter((name) => name.endsWith('.pack'));
  if (packs.length > 0) return packs.every((pack) => sameFile(path.join('pack', pack)));
  for (const fanout of fanouts) {
    if (!/^[0-9a-f]{2}$/.test(fanout)) continue;
    const loose = list(path.join(objects, fanout))?.[0];
    if (loose) return sameFile(path.join(fanout, loose));
  }
  return false;
}

function reportCanonicalSharingSafely(workgroupId: string, repo: string, dataDir?: string): string[] {
  try {
    return reportCanonicalSharing({ workgroupId, repo, dataDir });
  } catch (error) {
    log.warn('Canonical object-sharing check could not run', {
      workgroupId,
      repo,
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

/** Under the repository flock because it reads the canonical. */
async function stageClone(input: {
  canonical: string;
  staging: string;
  branch: string;
  pin: OriginPin;
  /** The canonical's symbolic origin/HEAD target, as the sandbox read it. */
  originHead: string | null;
}): Promise<{
  startedFrom: CheckoutStartedFrom;
  startCommit: string;
  objectsLinked: boolean;
}> {
  const { canonical, staging, branch, pin, originHead } = input;
  // The fetch below can trigger automatic maintenance that repacks the
  // hardlinked packs into packs the clone owns, so gc and maintenance are off
  // from the clone's first command.
  await gitOffLoop(
    path.dirname(staging),
    ['clone', '--no-checkout', '--quiet', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', canonical, staging],
    600_000,
  );

  // What the canonical held when cloned, read from the clone rather than by Git in the canonical: clone maps its
  // refs/heads/* to refs/remotes/origin/* and points HEAD at its HEAD's commit.
  const canonicalHead = git(staging, ['rev-parse', '--verify', 'HEAD^{commit}'], 10_000);
  const canonicalBranchCommit = tryGit(
    staging,
    ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}^{commit}`],
    10_000,
  );

  // Neither the refs clone maps into refs/remotes nor its guessed local branch
  // may survive: the disposability proof trusts --remotes.
  git(staging, ['update-ref', '--no-deref', 'HEAD', canonicalHead]);
  const cloned = git(staging, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes'], 10_000)
    .split('\n')
    .filter(Boolean);
  deleteRefs(staging, cloned);
  for (const ref of cloned.filter((name) => name.startsWith('refs/heads/'))) {
    tryGit(staging, ['config', '--remove-section', `branch.${ref.slice('refs/heads/'.length)}`], 10_000);
  }
  if (pin.kind === 'local-only') {
    // A local-only canonical has no origin, so neither does its clone.
    git(staging, ['remote', 'remove', 'origin'], 10_000);
  } else {
    git(staging, ['config', 'remote.origin.url', pin.origin], 10_000);
    await gitOffLoop(
      staging,
      ['fetch', '--quiet', '--no-tags', canonical, '+refs/remotes/origin/*:refs/remotes/origin/*'],
      600_000,
    );
    // The glob copies origin/HEAD as a plain ref; the canonical's is symbolic.
    deleteRefs(staging, ['refs/remotes/origin/HEAD']);
    if (originHead) git(staging, ['symbolic-ref', 'refs/remotes/origin/HEAD', originHead], 10_000);
  }
  const objectsLinked = objectsAreLinked(staging, input.canonical);

  // Start point: the most complete known state of the branch (unpushed legacy
  // work in canonical refs/heads/B stays reachable). A canonical keeps its own
  // branches where they were published, so one that origin/B contains is only old.
  const originBranchCommit = tryGit(
    staging,
    ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}^{commit}`],
    10_000,
  );
  const outdated =
    canonicalBranchCommit !== null &&
    originBranchCommit !== null &&
    tryGit(staging, ['merge-base', '--is-ancestor', canonicalBranchCommit, originBranchCommit], 10_000) !== null;
  let startedFrom: CheckoutStartedFrom;
  let startCommit: string | null = outdated ? null : canonicalBranchCommit;
  if (startCommit) {
    startedFrom = 'canonical-local';
  } else if (pin.kind === 'local-only') {
    startCommit = canonicalHead;
    startedFrom = 'local-head';
  } else {
    startCommit = originBranchCommit;
    startedFrom = 'origin-branch';
    if (!startCommit) {
      startCommit = tryGit(staging, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/HEAD^{commit}'], 10_000);
      startedFrom = 'origin-head';
    }
    if (!startCommit) {
      throw new RepositoryCheckoutError(
        'the workgroup canonical has no origin/HEAD to start a new branch from; refresh it, then retry',
      );
    }
  }
  git(staging, ['update-ref', `refs/heads/${branch}`, startCommit], 10_000);
  if (startedFrom === 'origin-branch') {
    git(staging, ['branch', '--quiet', `--set-upstream-to=origin/${branch}`, branch], 10_000);
  }
  return { startedFrom, startCommit, objectsLinked };
}

/** Only ever called on a staging clone, which no container can reach. */
async function checkoutPackageDirs(checkoutPath: string): Promise<string[]> {
  const listed = await gitOffLoop(
    checkoutPath,
    ['ls-files', '-z', '--', 'package-lock.json', '*/package-lock.json'],
    60_000,
  );
  const dirs = new Set<string>();
  for (const rel of listed.split('\0').filter(Boolean)) {
    if (rel.split('/').includes('node_modules')) continue;
    dirs.add(path.join(checkoutPath, path.dirname(rel)));
  }
  return [...dirs].sort();
}

/** Returns how many farms it linked; `linkPackageDir` decides and WARNs. */
async function linkCheckoutFarms(
  checkoutPath: string,
  workgroupId: string,
  farms: CheckoutFarmPolicy,
  dataDir: string,
): Promise<number> {
  if (farms.mode === 'off') return 0;
  const pkgDirs = await checkoutPackageDirs(checkoutPath);
  if (pkgDirs.length === 0) return 0;
  return linkFarmsOffThread({
    mode: farms.mode === 'apply' ? 'apply' : 'report',
    // Beside v2-topics, so every link stays on one mount.
    cacheRoot: path.join(path.resolve(dataDir), DEPENDENCY_CACHE_DIRNAME),
    workgroupId,
    pkgDirs,
    fingerprint: farms.fingerprint?.(),
  });
}

function checkoutFarmPolicyFromEnvironment(): CheckoutFarmPolicy {
  return { mode: resolveStoragePolicy().dependencyCacheMode ?? 'off' };
}

async function createCheckout(input: {
  workgroupId: string;
  repo: string;
  requestId: string;
  dataDir: string;
  canonical: string;
  pin: OriginPin;
  topicRoot: string;
  target: CheckoutTarget;
  farms: CheckoutFarmPolicy;
  originHead: string | null;
}): Promise<CheckoutRepositoryResult> {
  const { target } = input;
  const requestRoot = path.join(checkoutStagingRoot(input.topicRoot), input.requestId);
  const staging = path.join(requestRoot, target.dirName);
  // Both in the topic state dir, which no container mounts.
  fs.mkdirSync(requestRoot, { recursive: true });
  fs.mkdirSync(input.topicRoot, { recursive: true });
  let staged: {
    startedFrom: CheckoutStartedFrom;
    startCommit: string;
    objectsLinked: boolean;
    sharingProblems?: string[];
  };
  let farmsLinked: number;
  let tagsRecorded = false;
  try {
    staged = await withHostRepositoryLock(
      input.workgroupId,
      input.repo,
      async () => {
        // Clone and fetch are the host's own Git reading the canonical; they run only on a canonical the discovery
        // probe accepts at this moment, under the repository lock.
        assertCanonicalServable(input.workgroupId, input.repo, input.dataDir);
        const cloned = await stageClone({
          canonical: input.canonical,
          staging,
          branch: target.branch,
          pin: input.pin,
          originHead: input.originHead,
        });
        if (cloned.objectsLinked) return cloned;
        return {
          ...cloned,
          sharingProblems: reportCanonicalSharingSafely(input.workgroupId, input.repo, input.dataDir),
        };
      },
      input.dataDir,
    );
    if (!staged.objectsLinked) {
      log.warn('Repository checkout copied Git objects instead of hardlinking them', {
        repo: input.repo,
        dirName: target.dirName,
        canonical: input.canonical,
        problems: staged.sharingProblems ?? [],
      });
    }
    await gitOffLoop(staging, ['checkout', '--quiet', '--force', target.branch], 600_000);
    writeCheckoutMetadata(staging, {
      version: 1,
      repo: input.repo,
      branch: target.branch,
      startCommit: staged.startCommit,
      startedFrom: staged.startedFrom,
    });
    await checkoutHooks.afterStagingPopulated?.(staging);
    farmsLinked = await linkCheckoutFarms(staging, input.workgroupId, input.farms, input.dataDir);
    // Inherited tags; the disposability proof skips them while unchanged.
    const inheritedTags = await gitOffLoop(
      staging,
      ['for-each-ref', '--format=%(objectname) %(refname)', 'refs/tags'],
      60_000,
    );
    const identity = cloneIdentity(staging);
    if (identity === null) throw new RepositoryCheckoutError(`${target.dirName} staging has no .git directory`);
    // rename(2) would replace an empty directory, so anything at the target refuses.
    if (fs.existsSync(target.path) || isSymlink(target.path)) {
      throw new RepositoryCheckoutError(`${target.dirName} already exists and is not a checkout this host can serve`);
    }
    writeCheckoutInheritedTags(target.path, identity, inheritedTags);
    tagsRecorded = true;
    fs.renameSync(staging, target.path);
  } catch (error) {
    // Nothing outside this request's staging dir was touched, apart from the tag record.
    if (tagsRecorded) removeCheckoutInheritedTags(target.path);
    fs.rmSync(requestRoot, { recursive: true, force: true });
    throw error;
  }
  try {
    fsyncDirectories(input.topicRoot, requestRoot);
    fs.rmdirSync(requestRoot);
  } catch (error) {
    log.warn('Repository checkout published but could not tidy its staging dir', {
      requestRoot,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return {
    dirName: target.dirName,
    path: target.path,
    branch: target.branch,
    created: true,
    shape: 'clone',
    startedFrom: staged.startedFrom,
    objectsLinked: staged.objectsLinked,
    farmsLinked,
  };
}

function isSymlink(target: string): boolean {
  try {
    return fs.lstatSync(target).isSymbolicLink();
  } catch {
    return false;
  }
}

function assertCanonicalServable(workgroupId: string, repo: string, dataDir: string): void {
  const problem = canonicalRepositoryProblem(workgroupId, repo, dataDir);
  if (problem) throw new RepositoryCheckoutError(`${repo}'s workgroup canonical cannot be served: ${problem}`);
}

/**
 * One read-only sandbox run for every Git read a checkout request needs: the canonical's own answer that it is a
 * normal clone, the branch name, its origin/HEAD, and the HEAD and common dir of each existing checkout the request
 * may serve. A run that gives no answer is retryable; it never reads as "on another branch".
 */
async function inspectForCheckout(input: {
  requestId: string;
  canonical: string;
  branch: string | null;
  repo: string;
  checkouts: TopicCheckout[];
  dataDir: string;
}): Promise<{ branchValid: boolean | null; originHead: string | null; reads: CheckoutReads }> {
  const names = new Set([input.repo, ...(input.branch === null ? [] : [checkoutDirName(input.repo, input.branch)])]);
  const toRead = input.checkouts
    .filter((checkout) => names.has(checkout.name) && (checkout.shape === 'linked' || checkout.shape === 'clone'))
    .map((checkout) => ({ path: checkout.path, linked: checkout.shape === 'linked' }));
  let result: RepositoryActionResult;
  try {
    result = await repositoryActionOps.run(
      {
        op: 'checkout-inspect',
        requestId: input.requestId,
        canonical: input.canonical,
        branch: input.branch,
        checkouts: toRead,
      },
      [repositoriesRoot(input.dataDir), topicsRoot(input.dataDir)],
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (error instanceof RepositoryActionContractError) {
      throw new RepositoryCheckoutError(`the checkout's Git reads were refused: ${reason}`);
    }
    throw new RepositoryCheckoutError(
      `the checkout's Git reads did not complete in the git sandbox; retry in a few seconds (${reason})`,
      true,
    );
  }
  if (result.op !== 'checkout-inspect') throw new Error(`checkout inspection answered ${result.op}`);
  if (result.refused) throw new RepositoryCheckoutError(refusalMessage(result.refused, 'canonical repository'));
  const reads = new Map(result.checkouts.map((read) => [read.path, read]));
  if (reads.size !== toRead.length || toRead.some((checkout) => !reads.has(checkout.path))) {
    throw new Error('checkout inspection did not answer for the checkouts it was asked about');
  }
  return { branchValid: result.branchValid, originHead: result.originHead, reads };
}

/** Preconditions come from the trusted work unit, never from payload paths. */
export async function checkoutRepository(input: CheckoutRepositoryInput): Promise<CheckoutRepositoryResult> {
  const dataDir = input.dataDir ?? DATA_DIR;
  const { workgroupId, workUnit, repo, branch, requestId } = input;
  assertRepositoryName(repo);
  assertRepositoryRequestId(requestId);
  // The ONLY place a clone-shaped checkout is created. The runner should never
  // route a scan-policy repo here, but the host predicate is the source of truth,
  // so refuse here too: a drifted runner list would otherwise be the only thing
  // between an unscanned clone and its remote push.
  if (isScanPolicyRepositoryName(repo)) {
    throw new RepositoryCheckoutError(
      `${repo} is under host-managed secret-scan policy and cannot be checked out as a clone; ` +
        'it must always be a linked worktree so its pushes are scanned',
    );
  }
  if (workUnit.workgroupId !== workgroupId) {
    throw new RepositoryCheckoutError('the checkout work unit belongs to another workgroup');
  }
  // Transfer and cleanup hold this claim for minutes, so the answer is "retry".
  // Check and claim are one synchronous step.
  if (isRepositoryLifecycleClaimed(workUnit)) {
    throw new RepositoryCheckoutError(
      "this thread's repository checkouts are being moved or cleaned up; retry in a few seconds",
      true,
    );
  }
  return withRepositoryLifecycleClaims([workUnit], async () => {
    const canonical = canonicalRepoDir(workgroupId, repo, dataDir);
    if (!fs.existsSync(canonical)) {
      throw new RepositoryCheckoutError(`${repo} has no workgroup canonical; clone_repo it first`);
    }
    assertCanonicalLayout(canonical, 'canonical repository');
    assertCanonicalServable(workgroupId, repo, dataDir);
    const pin = readOriginPin(workgroupId, repo, dataDir);
    if (!pin) throw new RepositoryCheckoutError(`${repo}'s workgroup canonical has no origin pin`);
    if (readTransferTombstone(workUnit, repo, dataDir)) {
      throw new RepositoryCheckoutError(`this thread's ${repo} checkout was transferred to another thread`);
    }

    const topicRoot = topicWorktreesDir(workUnit, dataDir);
    // This lane runs one job at a time, so any other staging entry here is
    // crash residue, including an unpublished earlier attempt at this request.
    removeStaleCheckoutStaging(topicRoot, { now: Date.now(), keep: requestId });
    fs.rmSync(path.join(checkoutStagingRoot(topicRoot), requestId), { recursive: true, force: true });

    const checkouts = listTopicCheckouts(topicRoot);
    const inspected = await inspectForCheckout({ requestId, canonical, branch, repo, checkouts, dataDir });
    if (branch !== null) assertCheckoutBranch(branch, inspected.branchValid);
    const target = selectCheckoutTarget(topicRoot, checkouts, repo, branch, workUnit, inspected.reads);
    const farms = input.farms ?? checkoutFarmPolicyFromEnvironment();
    if (target.existing) {
      const served = validateExistingCheckout({ checkout: target.existing, repo, branch, pin, reads: inspected.reads });
      return {
        dirName: target.dirName,
        path: target.path,
        branch: served,
        created: false,
        shape: target.existing.shape === 'linked' ? 'linked' : 'clone',
        // A published checkout is live and container-writable: no host farm.
        farmsLinked: 0,
      };
    }
    return createCheckout({
      workgroupId,
      repo,
      requestId,
      dataDir,
      canonical,
      pin,
      topicRoot,
      target,
      farms,
      originHead: inspected.originHead,
    });
  });
}

const STARTED_FROM_NOTE: Record<CheckoutStartedFrom, string> = {
  'canonical-local': "from the canonical's local branch of that name (committed work preserved)",
  'origin-branch': 'from origin/<branch>, tracking it',
  'origin-head': 'as a new branch from origin/HEAD',
  'local-head': "as a new branch from the local-only canonical's HEAD",
};

function checkoutMessage(result: CheckoutRepositoryResult): string {
  const where = `/workspace/worktrees/${result.dirName}`;
  if (!result.created) {
    return `Checkout ready at ${where} (existing ${result.shape} on ${result.branch ?? 'detached HEAD'}; left untouched)`;
  }
  const from = result.startedFrom
    ? ` ${STARTED_FROM_NOTE[result.startedFrom].replace('<branch>', result.branch ?? '')}`
    : '';
  return `Checkout created at ${where} on branch ${result.branch}${from}`;
}

/** A refusal is an answer (`ok:false`), not a failed delivery. */
export async function applyRepositoryCheckoutAction(content: Record<string, unknown>, session: Session): Promise<void> {
  const startedAt = Date.now();
  const requestId = typeof content.requestId === 'string' ? content.requestId : '';
  // Unkeyable: no answer can be addressed, so the delivery loop keeps the row.
  assertRepositoryRequestId(requestId);
  const repo = typeof content.repo === 'string' ? content.repo : '';
  let lane = `checkout:session:${session.id}`;
  try {
    const workUnitKey = typeof content.workUnitKey === 'string' ? content.workUnitKey : '';
    const branch = content.branch ?? null;
    if (!repo || !workUnitKey || (branch !== null && typeof branch !== 'string')) {
      throw new RepositoryCheckoutError('repository_checkout payload is invalid');
    }
    if (!containerRunsAsHostUser()) {
      throw new RepositoryCheckoutError(
        'clone checkouts need containers that run as the host uid, and this host does not',
      );
    }
    const workgroupId = await workgroupForSession(session);
    const workUnit = await workUnitForSession(session, workgroupId);
    if (workUnit.key !== workUnitKey) {
      throw new RepositoryCheckoutError(
        "repository_checkout names a work unit that is not the requesting session's own",
      );
    }
    lane = repositoryCheckoutLane(workgroupId, workUnit);
    const result = await checkoutRepository({ workgroupId, workUnit, repo, branch, requestId });
    log.info('Repository checkout', {
      lane,
      mode: effectiveCheckoutMode(),
      repo,
      dirName: result.dirName,
      shape: result.shape,
      created: result.created,
      startedFrom: result.startedFrom ?? null,
      objectsLinked: result.objectsLinked ?? null,
      farmsLinked: result.farmsLinked,
      ms: Date.now() - startedAt,
      requestId,
      sessionId: session.id,
    });
    await response(session, requestId, true, checkoutMessage(result), {
      dirName: result.dirName,
      ...(result.branch !== null ? { branch: result.branch } : {}),
      created: result.created,
      ...(result.created ? { startedFrom: result.startedFrom, objectsLinked: result.objectsLinked } : {}),
      farmsLinked: result.farmsLinked,
    });
  } catch (error) {
    const retryable = error instanceof RepositoryCheckoutError && error.retryable;
    const message = error instanceof Error ? error.message : String(error);
    log.warn('Repository checkout refused', {
      lane,
      repo,
      requestId,
      sessionId: session.id,
      retryable,
      error: message,
    });
    await response(
      session,
      requestId,
      false,
      `Repository checkout failed for ${repo || 'an unnamed repository'}: ${message}`,
      {
        retryable,
      },
    );
  }
}

async function checkoutLaneForSession(session: Session): Promise<string> {
  try {
    const workgroupId = await workgroupForSession(session);
    return repositoryCheckoutLane(workgroupId, await workUnitForSession(session, workgroupId));
  } catch {
    // The apply reaches the same failure and answers it.
    return `checkout:session:${session.id}`;
  }
}

export async function dispatchRepositoryCheckout(
  content: Record<string, unknown>,
  session: Session,
): Promise<DeliveryActionResult> {
  return runRepositoryActionDetached(
    'repository_checkout',
    applyRepositoryCheckoutAction,
    content,
    session,
    await checkoutLaneForSession(session),
  );
}

function assertRepositoryRequestId(requestId: string): void {
  if (!REPOSITORY_REQUEST_ID_PATTERN.test(requestId)) {
    throw new Error('repository action request id is invalid');
  }
}

function assertStagingPathOwnedBySession(session: Session, stagingPath: string): void {
  const sessionRoot = sessionDir(session.agent_group_id, session.id);
  const stagingRoot = path.join(sessionRoot, 'repository-staging');
  for (const [label, candidate] of [
    ['session', sessionRoot],
    ['repository staging', stagingRoot],
  ] as const) {
    const stat = fs.lstatSync(candidate);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${label} root is not a trusted directory`);
  }
  const sessionReal = fs.realpathSync(sessionRoot);
  const stagingRootReal = fs.realpathSync(stagingRoot);
  const requestRoot = path.dirname(stagingPath);
  if (fs.existsSync(requestRoot)) {
    const requestStat = fs.lstatSync(requestRoot);
    if (requestStat.isSymbolicLink() || !requestStat.isDirectory()) {
      throw new Error('repository request staging root is not a trusted directory');
    }
  }
  const stagingReal = fs.existsSync(stagingPath) ? fs.realpathSync(stagingPath) : path.resolve(stagingPath);
  const stagingRootRelative = path.relative(sessionReal, stagingRootReal);
  const checkoutRelative = path.relative(stagingRootReal, stagingReal);
  if (
    stagingRootRelative.startsWith('..') ||
    path.isAbsolute(stagingRootRelative) ||
    checkoutRelative.startsWith('..') ||
    path.isAbsolute(checkoutRelative)
  ) {
    throw new Error('repository staging path escapes the requesting session');
  }
}

async function workgroupForSession(session: Session): Promise<string> {
  const group = await getAgentGroup(session.agent_group_id);
  if (!group) throw new Error(`agent group not found: ${session.agent_group_id}`);
  return group.workgroup_id ?? group.folder;
}

function uniqueSessionsById(...groups: Session[][]): Session[] {
  return [...new Map(groups.flat().map((candidate) => [candidate.id, candidate])).values()];
}

async function workUnitForSession(session: Session, workgroupId: string): Promise<RepositoryWorkUnit> {
  const messagingGroup = session.messaging_group_id ? await getMessagingGroup(session.messaging_group_id) : null;
  return resolveRepositoryWorkUnit({
    workgroupId,
    sessionId: session.id,
    platformId: messagingGroup?.platform_id ?? null,
    messagingGroupId: session.messaging_group_id ?? null,
    threadId: session.thread_id ?? null,
  });
}

const PUBLISH_CLAIM_POLL_MS = 1_000;
const PUBLISH_CLAIM_WAIT_MS = 120_000;

let publishClaimWait = { pollMs: PUBLISH_CLAIM_POLL_MS, timeoutMs: PUBLISH_CLAIM_WAIT_MS };

export function _setPublishClaimWaitForTesting(wait: { pollMs: number; timeoutMs: number } | null): void {
  publishClaimWait = wait ?? { pollMs: PUBLISH_CLAIM_POLL_MS, timeoutMs: PUBLISH_CLAIM_WAIT_MS };
}

export async function applyRepositoryPublishAction(content: Record<string, unknown>, session: Session): Promise<void> {
  const requestId = typeof content.requestId === 'string' ? content.requestId : '';
  const repo = typeof content.repo === 'string' ? content.repo : '';
  const origin = typeof content.origin === 'string' ? content.origin : '';
  const repositoryId = typeof content.repositoryId === 'string' ? content.repositoryId : '';
  if (!requestId || !repo || !origin || !repositoryId) throw new Error('repository_publish payload is invalid');
  assertRepositoryRequestId(requestId);
  const workgroupId = await workgroupForSession(session);
  const stagingRoot = path.join(sessionDir(session.agent_group_id, session.id), 'repository-staging', requestId);
  const stagingPath = path.join(stagingRoot, repo);
  if (path.dirname(stagingPath) !== stagingRoot) throw new Error('repository staging path escapes the request root');
  assertStagingPathOwnedBySession(session, stagingPath);

  let affectedSessions: Session[] = [];
  let mountSessions: Session[] = [];
  let releaseWakeSessions: Session[] = [];
  let quiescence: RepositoryMountQuiescence | null = null;
  let claimHeldAfterWait = false;
  try {
    await assertPublishCanMatchCanonical({ workgroupId, repo, origin, repositoryId });
    const requesterWorkUnit = await workUnitForSession(session, workgroupId);
    // Only the requester's work unit is drained: other threads' containers keep
    // their spawn-time mounts and see the new canonical at next start, and a
    // racing spawn sees no canonical or a whole one (pin and lock precede the
    // rename). The requester must stop because its staging clone is in its
    // writable /workspace and the confirmation is an onWake row.
    // Wait (bounded) for a same-thread checkout/cleanup lifecycle claim and for
    // the workgroup mount claim: taking the latter would stall every thread,
    // and ignoring it would double-fence the requester's sessions.
    const claimDeadline = Date.now() + publishClaimWait.timeoutMs;
    while (
      (isRepositoryLifecycleClaimed(requesterWorkUnit) || isWorkgroupRepositoryMountClaimed(workgroupId)) &&
      Date.now() < claimDeadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, publishClaimWait.pollMs));
    }
    // No await from here to the claim: it is tested and taken synchronously.
    if (isWorkgroupRepositoryMountClaimed(workgroupId)) {
      // The lifecycle claim below keys on the work unit, so it wouldn't refuse this.
      throw new Error(
        `a workgroup repository transition held the mount claim on ${workgroupId} for more than ` +
          `${Math.ceil(publishClaimWait.timeoutMs / 1000)} s, so publication never started; clone_repo can be retried`,
      );
    }
    claimHeldAfterWait = isRepositoryLifecycleClaimed(requesterWorkUnit);
    await withRepositoryLifecycleClaims([requesterWorkUnit], async () => {
      mountSessions = await sessionsForWorkUnit(requesterWorkUnit);

      // Stop every admitted turn in this work unit before the first canonical mutation.
      quiescence = await quiesceSessionsForRepositoryMounts(
        mountSessions,
        `repository-publish:${requestId}`,
        REPOSITORY_MOUNT_QUIESCENCE_TIMEOUT_MS,
      );
      affectedSessions = quiescence.sessions;
      // An already-matching canonical takes the read-only branch (see there).
      const published = await publishStagedCanonical({ workgroupId, repo, origin, repositoryId, stagingPath });
      const confirmation =
        published.status === 'published'
          ? `Repository ready: ${repo} is published as the workgroup canonical. This thread restarted with it mounted; other threads see it at their next container start.`
          : `Repository ready: ${repo} already matched the workgroup canonical, so the staging clone was discarded. This thread restarted with it mounted.`;
      // onWake is load-bearing: the requesting container was stopped above.
      await writeSessionMessageIfNew(session.agent_group_id, session.id, {
        id: `repository-publish-complete-${requestId}`,
        kind: 'chat',
        timestamp: new Date().toISOString(),
        platformId: session.agent_group_id,
        channelType: 'agent',
        threadId: session.thread_id,
        content: JSON.stringify({ text: confirmation, sender: 'system', senderId: 'system' }),
        onWake: 1,
      });
      releaseWakeSessions = await releaseRepositoryMountQuiescence(quiescence);
      quiescence = null;
    });
    const sessionsToWake = uniqueSessionsById(affectedSessions, releaseWakeSessions, [session]);
    wakeRepositoryMountSessions(sessionsToWake);
  } catch (error) {
    if (error instanceof RepositoryMountQuiescenceError) {
      affectedSessions = error.quiescence.sessions;
      releaseWakeSessions = error.releaseWakeSessions;
      quiescence = error.barriersReleased ? null : error.quiescence;
    }
    let failure: unknown = error;
    if (claimHeldAfterWait) {
      // Still held at the deadline: nothing was drained or published.
      failure = new Error(
        `another repository operation on this thread held its lifecycle claim for more than ` +
          `${Math.ceil(publishClaimWait.timeoutMs / 1000)} s, so publication never started; clone_repo can be retried`,
        { cause: error },
      );
    }
    let barriersReleased = quiescence === null;
    if (quiescence) {
      try {
        releaseWakeSessions = await releaseRepositoryMountQuiescence(quiescence);
        barriersReleased = true;
        quiescence = null;
      } catch (releaseError) {
        failure = new AggregateError(
          [error, releaseError],
          'repository publication failed and its ingress barrier could not be released',
        );
      }
    }
    const message = failure instanceof Error ? failure.message : String(failure);
    const requesterWasStopped = mountSessions.some(
      (candidate) => candidate.id === session.id && affectedSessions.some((affected) => affected.id === candidate.id),
    );
    await writeSessionMessageIfNew(session.agent_group_id, session.id, {
      id: `repository-publish-failed-${requestId}`,
      kind: 'chat',
      timestamp: new Date().toISOString(),
      platformId: session.agent_group_id,
      channelType: 'agent',
      threadId: session.thread_id,
      content: JSON.stringify({
        text: `Repository publication failed for ${repo}; the staging clone was retained. ${message}`,
        sender: 'system',
        senderId: 'system',
      }),
      onWake: requesterWasStopped ? 1 : 0,
    });
    if (barriersReleased) {
      const sessionsToWake = uniqueSessionsById(affectedSessions, releaseWakeSessions, [session]);
      wakeRepositoryMountSessions(sessionsToWake);
    }
    throw failure;
  }
}

export async function applyRepositoryRefreshAction(content: Record<string, unknown>, session: Session): Promise<void> {
  const requestId = typeof content.requestId === 'string' ? content.requestId : '';
  const repo = typeof content.repo === 'string' ? content.repo : '';
  if (!requestId || !repo) throw new Error('repository_refresh payload is invalid');
  assertRepositoryRequestId(requestId);
  const workgroupId = await workgroupForSession(session);
  try {
    // Never read or fetch from an agent checkout: its .git is container-writable,
    // and a planted commondir or alternate redirects a host fetch to another
    // workgroup's repository.
    await refreshCanonicalFromLocalRefs({ workgroupId, repo });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await response(session, requestId, false, `Host canonical refresh failed for ${repo}: ${message}`);
    log.error('repository refresh failed', { workgroupId, repo, sessionId: session.id, error: message });
    await writeSessionMessageIfNew(session.agent_group_id, session.id, {
      id: `repository-refresh-failed-${requestId}`,
      kind: 'chat',
      timestamp: new Date().toISOString(),
      platformId: session.agent_group_id,
      channelType: 'agent',
      threadId: session.thread_id,
      content: JSON.stringify({
        text:
          `Repository warning: ${repo} fetched successfully in this topic, but the host canonical ` +
          `refresh failed and must not be treated as fresh. ${message}`,
        sender: 'system',
        senderId: 'system',
      }),
    });
    const { requestWake } = await import('../../request-wake.js');
    await requestWake(session, 'inbound-message');
    throw error;
  }
}

async function sessionsForWorkUnit(
  workUnit: RepositoryWorkUnit,
): Promise<Array<Session & { platform_id: string | null }>> {
  const rows = await getDb().all<Session & { platform_id: string | null }>(
    `SELECT s.*, mg.platform_id
         FROM sessions s
         JOIN agent_groups ag ON ag.id = s.agent_group_id
         LEFT JOIN messaging_groups mg ON mg.id = s.messaging_group_id
        WHERE COALESCE(ag.workgroup_id, ag.folder) = ?`,
    workUnit.workgroupId,
  );
  return rows.filter((row) => {
    const unit = resolveRepositoryWorkUnit({
      workgroupId: workUnit.workgroupId,
      sessionId: row.id,
      platformId: row.platform_id,
      messagingGroupId: row.messaging_group_id,
      threadId: row.thread_id,
    });
    return unit.key === workUnit.key;
  });
}

type TransferSourceRow = Pick<Session, 'id' | 'messaging_group_id' | 'thread_id'> & {
  platform_id: string | null;
};

function externalThreadAliases(platformId: string, storedThreadId: string): Set<string> {
  const aliases = new Set([storedThreadId]);
  const prefix = `${platformId}:`;
  if (storedThreadId.startsWith(prefix) && storedThreadId.length > prefix.length) {
    aliases.add(storedThreadId.slice(prefix.length));
  } else {
    aliases.add(`${platformId}:${storedThreadId}`);
  }
  return aliases;
}

export function resolveTransferSourceWorkUnit(
  workgroupId: string,
  sourceThreadId: string,
  rows: TransferSourceRow[],
): RepositoryWorkUnit {
  const resolvedRows = rows.map((row) => ({
    row,
    unit: resolveRepositoryWorkUnit({
      workgroupId,
      sessionId: row.id,
      platformId: row.platform_id,
      messagingGroupId: row.messaging_group_id,
      threadId: row.thread_id,
    }),
  }));

  // Managed locators are a separate namespace from adapter thread IDs, or a
  // colliding external ID would make the host identity ambiguous.
  if (/^(?:thread|conversation|task|session)-[a-f0-9]{32}$/.test(sourceThreadId)) {
    const locatorUnits = new Map<string, RepositoryWorkUnit>();
    for (const { unit } of resolvedRows) {
      if (`${unit.kind}-${unit.id}` === sourceThreadId) locatorUnits.set(unit.key, unit);
    }
    if (locatorUnits.size > 1) {
      throw new Error(`source thread is ambiguous in workgroup ${workgroupId}: ${sourceThreadId}`);
    }
    if (locatorUnits.size === 1) return [...locatorUnits.values()][0];
    // No exact managed identity: keep the legacy alias lookup.
  }

  const units = new Map<string, RepositoryWorkUnit>();
  for (const { row, unit } of resolvedRows) {
    const aliases = new Set<string>();
    if (row.thread_id) {
      aliases.add(row.thread_id);
      if (row.platform_id && row.messaging_group_id) {
        for (const alias of externalThreadAliases(row.platform_id, row.thread_id)) aliases.add(alias);
      }
    }
    if (!aliases.has(sourceThreadId)) continue;
    units.set(unit.key, unit);
  }
  if (units.size === 0) throw new Error(`source thread is unknown in workgroup ${workgroupId}: ${sourceThreadId}`);
  if (units.size !== 1) {
    throw new Error(`source thread is ambiguous in workgroup ${workgroupId}: ${sourceThreadId}`);
  }
  return [...units.values()][0];
}

async function sourceSessionStates(
  source: RepositoryWorkUnit,
  rowsOverride?: Array<Session & { platform_id: string | null }>,
): Promise<RepositorySourceSessionState[]> {
  const rows = rowsOverride ?? (await sessionsForWorkUnit(source));
  const { isContainerRunning, isContainerSpawning } = await import('../../container-runner.js');
  const states: RepositorySourceSessionState[] = [];
  for (const row of rows) {
    const running = isContainerRunning(row.id);
    const spawning = isContainerSpawning(row.id);
    // Stopped closed sessions can't write; stale claims there are residue.
    if (row.status === 'closed' && !running && !spawning) {
      states.push({
        id: row.id,
        running: false,
        spawning: false,
        processing: false,
        activeTool: false,
        continuation: false,
      });
      continue;
    }
    let processing: boolean;
    let activeTool = false;
    let continuation = false;
    try {
      // Read-only probe. Hot-journal recovery is load-bearing: an unreadable
      // mailbox must fail closed rather than strand a recoverable claim.
      const state = readSessionOutbound(
        { agentGroupId: row.agent_group_id, sessionId: row.id },
        (mailbox) => ({
          processing: mailbox.getProcessingClaimRows().length > 0,
          activeTool: Boolean(mailbox.getContainerState()?.current_tool),
          continuation: mailbox.hasWorkContinuation(),
        }),
        { busyTimeoutMs: 5000, recoverJournal: true },
      );
      if (!state) {
        // Possibly between creation and first boot: no proof, so unsafe.
        throw new Error(`no outbound mailbox for session ${row.id}`);
      } else {
        processing = state.processing;
        activeTool = state.activeTool;
        continuation = state.continuation;
      }
    } catch {
      processing = true;
    }
    states.push({
      id: row.id,
      running,
      spawning,
      processing,
      activeTool,
      continuation,
    });
  }
  return states;
}

export async function applyRepositoryTransferAction(content: Record<string, unknown>, session: Session): Promise<void> {
  const requestId = typeof content.requestId === 'string' ? content.requestId : '';
  const repo = typeof content.repo === 'string' ? content.repo : '';
  const sourceThreadId = typeof content.sourceThreadId === 'string' ? content.sourceThreadId : '';
  const destinationWorkUnitKey =
    typeof content.destinationWorkUnitKey === 'string' ? content.destinationWorkUnitKey : '';
  if (!requestId || !repo || !sourceThreadId || !destinationWorkUnitKey) {
    throw new Error('repository_transfer payload is invalid');
  }
  assertRepositoryRequestId(requestId);

  let affectedSessions: Session[] = [];
  let releaseWakeSessions: Session[] = [];
  let sourceSessions: Array<Session & { platform_id: string | null }> = [];
  let sourceFailureNoticePersisted = false;
  const pendingQuiescences: RepositoryMountQuiescence[] = [];
  const rememberQuiescence = (value: RepositoryMountQuiescence): void => {
    pendingQuiescences.push(value);
    affectedSessions = uniqueSessionsById(affectedSessions, value.sessions);
  };
  const releaseQuiescence = async (value: RepositoryMountQuiescence): Promise<void> => {
    releaseWakeSessions = uniqueSessionsById(releaseWakeSessions, await releaseRepositoryMountQuiescence(value));
    const index = pendingQuiescences.indexOf(value);
    if (index >= 0) pendingQuiescences.splice(index, 1);
  };
  try {
    // Inside the recovery boundary: a lookup rejection must produce the same
    // failure wake as a later rejection, not a log-only job.
    const workgroupId = await workgroupForSession(session);
    const destination = await workUnitForSession(session, workgroupId);
    if (destination.key !== destinationWorkUnitKey) throw new Error('destination repository work-unit changed');
    const sourceRows = await getDb().all<TransferSourceRow>(
      `SELECT s.id, s.messaging_group_id, s.thread_id, mg.platform_id
           FROM sessions s
           JOIN agent_groups ag ON ag.id = s.agent_group_id
           LEFT JOIN messaging_groups mg ON mg.id = s.messaging_group_id
          WHERE COALESCE(ag.workgroup_id, ag.folder) = ?`,
      workgroupId,
    );
    const source = resolveTransferSourceWorkUnit(workgroupId, sourceThreadId, sourceRows);
    const sourceEpoch = `repository-transfer-source:${requestId}`;
    const destinationEpoch = `repository-transfer:${requestId}`;

    const transferred = await transferRepositoryWorktree({
      workgroupId,
      repo,
      source,
      destination,
      // Only a NEW request for a landed move answers without draining; a replay
      // of this request may hold barriers only the quiescing path releases.
      answerCompletedMoveWithoutQuiescence: async () =>
        !(await sessionsHoldRepoIngressFence(
          uniqueSessionsById(await sessionsForWorkUnit(source), await sessionsForWorkUnit(destination)),
          [sourceEpoch, destinationEpoch],
        )),
      beforeSourceActivityCheckWhileClaimed: async () => {
        sourceSessions = await sessionsForWorkUnit(source);
        rememberQuiescence(
          await quiesceSessionsForRepositoryMounts(sourceSessions, sourceEpoch, REPOSITORY_MOUNT_QUIESCENCE_TIMEOUT_MS),
        );
        // Re-read under the claim so a row created during barrier activation
        // still joins the final active-state proof.
        sourceSessions = await sessionsForWorkUnit(source);
      },
      loadSourceSessions: () => sourceSessionStates(source, sourceSessions),
      beforeMoveWhileClaimed: async () => {
        rememberQuiescence(
          await quiesceSessionsForRepositoryMounts(
            await sessionsForWorkUnit(destination),
            destinationEpoch,
            REPOSITORY_MOUNT_QUIESCENCE_TIMEOUT_MS,
          ),
        );
      },
      afterMoveWhileClaimed: async (result) => {
        const destinationSessions = await sessionsForWorkUnit(destination);
        for (const destinationSession of destinationSessions) {
          await writeSessionMessageIfNew(destinationSession.agent_group_id, destinationSession.id, {
            id: `repository-transfer-complete-${requestId}`,
            kind: 'chat',
            timestamp: new Date().toISOString(),
            platformId: destinationSession.agent_group_id,
            channelType: 'agent',
            threadId: destinationSession.thread_id,
            content: JSON.stringify({
              text:
                `Repository transfer complete: ${repo} moved exactly from ${result.sourcePath} to ` +
                `${result.destinationPath}. This topic was restarted with the correct canonical metadata mount.`,
              sender: 'system',
              senderId: 'system',
            }),
            onWake: 1,
          });
        }
        for (const sourceSession of sourceSessions.filter((candidate) => candidate.status === 'active')) {
          try {
            await writeSessionMessageIfNew(sourceSession.agent_group_id, sourceSession.id, {
              id: `repository-transfer-source-complete-${requestId}`,
              kind: 'chat',
              timestamp: new Date().toISOString(),
              platformId: sourceSession.agent_group_id,
              channelType: 'agent',
              threadId: sourceSession.thread_id,
              content: JSON.stringify({
                text:
                  `Repository handoff complete: ${repo} moved exactly from this topic to ${result.destinationPath}. ` +
                  'No work was discarded. Coordinate with the destination topic for further edits; the exact checkout ' +
                  'can be transferred back later with create_worktree if needed.',
                sender: 'system',
                senderId: 'system',
              }),
              onWake: 1,
            });
          } catch (notificationError) {
            log.warn('Repository transfer source completion notice could not be persisted', {
              requestId,
              sourceSessionId: sourceSession.id,
              error: notificationError instanceof Error ? notificationError.message : String(notificationError),
            });
          }
        }
        for (const pending of [...pendingQuiescences].reverse()) await releaseQuiescence(pending);
      },
    });
    if (transferred.alreadyMoved) {
      await writeSessionMessageIfNew(session.agent_group_id, session.id, {
        id: `repository-transfer-complete-${requestId}`,
        kind: 'chat',
        timestamp: new Date().toISOString(),
        platformId: session.agent_group_id,
        channelType: 'agent',
        threadId: session.thread_id,
        content: JSON.stringify({
          text:
            `Repository transfer already complete: ${repo} is at ${transferred.destinationPath} in this topic. ` +
            'Nothing was moved or restarted; continue working there.',
          sender: 'system',
          senderId: 'system',
        }),
        // Stopped no container, and on_wake is read only by a fresh container.
        onWake: 0,
      });
      wakeRepositoryMountSessions([session]);
      return;
    }
    const sessionsToWake = uniqueSessionsById(
      affectedSessions,
      releaseWakeSessions,
      sourceSessions.filter((candidate) => candidate.status === 'active'),
      [session],
    );
    wakeRepositoryMountSessions(sessionsToWake);
  } catch (error) {
    if (error instanceof RepositoryMountQuiescenceError) {
      affectedSessions = uniqueSessionsById(affectedSessions, error.quiescence.sessions);
      releaseWakeSessions = uniqueSessionsById(releaseWakeSessions, error.releaseWakeSessions);
      if (!error.barriersReleased && !pendingQuiescences.includes(error.quiescence)) {
        pendingQuiescences.push(error.quiescence);
      }
    }
    let failure: unknown = error;
    for (const pending of [...pendingQuiescences].reverse()) {
      try {
        await releaseQuiescence(pending);
      } catch (releaseError) {
        failure = new AggregateError(
          [failure, releaseError],
          'repository transfer failed and its ingress barrier could not be released',
        );
        break;
      }
    }
    const barriersReleased = pendingQuiescences.length === 0;
    const message = failure instanceof Error ? failure.message : String(failure);
    const requesterWasStopped = affectedSessions.some((candidate) => candidate.id === session.id);
    const activeSource = error instanceof RepositorySourceActiveError;
    const sourceSessionsToNotify = sourceSessions.filter((candidate) => candidate.status === 'active');
    const stoppedSessionIds = new Set(affectedSessions.map((candidate) => candidate.id));
    for (const sourceSession of sourceSessionsToNotify) {
      try {
        await writeSessionMessageIfNew(sourceSession.agent_group_id, sourceSession.id, {
          id: `repository-transfer-source-failed-${requestId}`,
          kind: 'chat',
          timestamp: new Date().toISOString(),
          platformId: sourceSession.agent_group_id,
          channelType: 'agent',
          threadId: sourceSession.thread_id,
          content: JSON.stringify({
            text: activeSource
              ? `Repository handoff requested for ${repo}, but this topic still has durable active or continued work. ` +
                'Finish or checkpoint that work and let the continuation chain complete; the requesting topic was told ' +
                'to retry. Do not delete or prune anything, and no host action is needed.'
              : `Repository handoff finalization for ${repo} encountered an error. No source work was discarded. ` +
                'Do not recreate or prune the checkout; the requesting topic can safely retry using the durable ' +
                `transfer state. Recovery error: ${message}`,
            sender: 'system',
            senderId: 'system',
          }),
          onWake: stoppedSessionIds.has(sourceSession.id) ? 1 : 0,
        });
        sourceFailureNoticePersisted = true;
      } catch (notificationError) {
        log.warn('Repository transfer source failure notice could not be persisted', {
          requestId,
          sourceSessionId: sourceSession.id,
          error: notificationError instanceof Error ? notificationError.message : String(notificationError),
        });
      }
    }
    await writeSessionMessageIfNew(session.agent_group_id, session.id, {
      id: `repository-transfer-failed-${requestId}`,
      kind: 'chat',
      timestamp: new Date().toISOString(),
      platformId: session.agent_group_id,
      channelType: 'agent',
      threadId: session.thread_id,
      content: JSON.stringify({
        text:
          (activeSource
            ? `Repository transfer for ${repo} is waiting on active work in the source topic. ` +
              (sourceFailureNoticePersisted
                ? 'The source agent was notified; '
                : 'Wait for the source topic to finish or checkpoint; ') +
              'retry the same create_worktree transfer afterward. No host action is needed. '
            : `Repository transfer for ${repo} needs recovery; no source work was deleted. ` +
              'Retry the same transfer after resolving this error: ') + message,
        sender: 'system',
        senderId: 'system',
      }),
      onWake: requesterWasStopped ? 1 : 0,
    });
    if (barriersReleased) {
      const sessionsToWake = uniqueSessionsById(affectedSessions, releaseWakeSessions, sourceSessionsToNotify, [
        session,
      ]);
      wakeRepositoryMountSessions(sessionsToWake);
    }
    throw failure;
  }
}

// All four run OFF the serial delivery drain (a publish can wait minutes for
// quiescence; refresh contends for the same flock). Each gets exactly one
// attempt per host process: every retry re-fences and re-kills every drained
// container.
registerDeliveryAction(
  'repository_publish',
  (content, session) =>
    runRepositoryActionDetached('repository_publish', applyRepositoryPublishAction, content, session),
  unguarded(
    'workgroup-scoped publication of a locally validated container clone; no host network or ambient credentials',
  ),
);
registerDeliveryAction(
  'repository_refresh',
  (content, session) =>
    runRepositoryActionDetached('repository_refresh', applyRepositoryRefreshAction, content, session),
  unguarded('local-only canonical checkout refresh from refs already fetched by the scoped container'),
);
registerDeliveryAction(
  'repository_transfer',
  (content, session) =>
    runRepositoryActionDetached('repository_transfer', applyRepositoryTransferAction, content, session),
  unguarded('same-workgroup exact linked-worktree move after fail-closed lifecycle checks'),
);
registerDeliveryAction(
  'repository_checkout',
  dispatchRepositoryCheckout,
  unguarded(
    "thread-scoped host clone of the workgroup canonical into the requester's own topic; host-local, no network or ambient credentials",
  ),
);
