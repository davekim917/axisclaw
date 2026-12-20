import { execFileSync, spawn } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  dataDir: '',
  rows: [] as Array<Record<string, string | null>>,
  running: new Set<string>(),
  spawning: new Set<string>(),
  processing: new Set<string>(),
  tools: new Set<string>(),
  continuations: new Set<string>(),
  unreadable: new Set<string>(),
  /** What the container runtime reports as bind-mounted; `null` is "cannot list". */
  mounts: [] as string[] | null,
  /** Every path handed to the trash binary, in order. */
  trashed: [] as string[],
  trashDir: '',
  afterGit: null as null | ((args: readonly string[], cwd: string) => void),
  afterTrash: null as null | (() => void),
  /** The session inventory query throws, as a central DB that cannot be read would. */
  inventoryFails: false,
}));

// The GC's removal is `/usr/bin/trash` (TRASH_BIN in worktree-cleanup.ts).
// Stand in for it so a test run never fills this host's trash can: record the
// path and move it aside, where a test can still read what was trashed.
// Everything else passes through to the real child_process.
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const realFs = await vi.importActual<typeof import('fs')>('fs');
  const realPath = await vi.importActual<typeof import('path')>('path');
  return {
    ...actual,
    execFileSync: (...args: Parameters<typeof actual.execFileSync>) => {
      const [file, fileArgs] = args;
      if (file === '/usr/bin/trash' && Array.isArray(fileArgs)) {
        const target = String(fileArgs[0]);
        state.trashed.push(target);
        realFs.renameSync(
          target,
          realPath.join(state.trashDir, `${state.trashed.length}-${realPath.basename(target)}`),
        );
        state.afterTrash?.();
        return Buffer.alloc(0);
      }
      const result = actual.execFileSync(...args);
      if (file === 'git' && state.afterGit && Array.isArray(fileArgs)) {
        state.afterGit(fileArgs as string[], String((args[2] as { cwd?: string } | undefined)?.cwd));
      }
      return result;
    },
  };
});
const proofHarness = vi.hoisted(() => ({ requests: [] as string[] }));
// The sandbox is proved in checkout-proof-worker.test.ts and the docker test; here the same proof runs in-process
// against the fixtures, so these tests keep checking what cleanup decides from it.
const linkedHarness = vi.hoisted(() => ({ requests: [] as Array<{ op: string; worktree?: string }> }));
vi.mock('./linked-worktree-sandbox.js', async (importOriginal) => {
  const { withInProcessLinkedOps } = await import('./test-fixtures/linked-worktree-in-process.js');
  return withInProcessLinkedOps(await importOriginal(), linkedHarness.requests);
});

vi.mock('./checkout-proof-worker.js', async (importOriginal) => {
  const { withInProcessProofs } = await import('./test-fixtures/checkout-proofs-in-process.js');
  return withInProcessProofs(await importOriginal(), proofHarness.requests);
});

vi.mock('./container-mounts.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./container-mounts.js')>()),
  runningContainerMounts: () => state.mounts,
}));
// A pass-through spy: P2-13 asserts the lister is how the GC finds checkouts.
vi.mock('./repository-workspaces.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./repository-workspaces.js')>();
  return { ...actual, listTopicCheckouts: vi.fn(actual.listTopicCheckouts) };
});

vi.mock('./config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./config.js')>()),
  get DATA_DIR() {
    return state.dataDir;
  },
}));
vi.mock('./container-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./container-runner.js')>()),
  isContainerRunning: (id: string) => state.running.has(id),
  isContainerSpawning: (id: string) => state.spawning.has(id),
}));
vi.mock('./db/connection.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./db/connection.js')>()),
  getRawDb: () => ({
    prepare: () => ({
      all: () => {
        if (state.inventoryFails) throw new Error('central DB unreadable');
        return state.rows;
      },
    }),
  }),
}));
// The GC's reclaim gate reads outbound state through the mailbox module's
// read-only session (it is synchronous; the seam's session() is not), so that
// is the one seam this suite substitutes. Throwing stands for
// present-but-unreadable, which the gate must fail closed on.
vi.mock('./modules/mailbox/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./modules/mailbox/index.js')>();
  return {
    ...actual,
    readSessionOutbound: (
      location: { sessionId: string },
      action: (mailbox: {
        getProcessingClaimRows: () => unknown[];
        getContainerState: () => { current_tool: string | null };
        hasWorkContinuation: () => boolean;
      }) => unknown,
    ) => {
      if (state.unreadable.has(location.sessionId)) throw new Error('persisted state unavailable');
      return action({
        getProcessingClaimRows: () => (state.processing.has(location.sessionId) ? [{}] : []),
        getContainerState: () => ({ current_tool: state.tools.has(location.sessionId) ? 'git' : null }),
        hasWorkContinuation: () => state.continuations.has(location.sessionId),
      });
    },
  };
});
// NOT spread: log.ts installs process-wide uncaughtException/unhandledRejection
// handlers (including process.exit(1)) at module scope — importOriginal() would
// install those in this test file's worker. Kept as a complete stub instead,
// covering the full export surface (the mailbox module barrel, imported for the
// session path helper, uses more of log.js than just `log`).
// (davekim917/nanoclaw#355 review thread)
vi.mock('./log.js', () => ({
  setLogScrubber: vi.fn(),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
  isSurvivableIoError: vi.fn(() => false),
}));

import { log } from './log.js';
import {
  _cleanupOneForTesting,
  _discoverWorktreesForTesting,
  _discoveryStatsForTesting,
  disposability,
  previewCloneCheckoutCleanup,
  runStorageGcOnce,
  runWorktreeCleanupOnce,
  type GcCandidate,
  type GcReport,
  ORPHAN_LINKED_WORKTREES_FILE,
} from './worktree-cleanup.js';
import {
  canonicalRepoDir,
  checkoutInheritedTagsPath,
  checkoutStagingRoot,
  cloneIdentity,
  defaultTopicBranch,
  listTopicCheckouts,
  repositoryLockPath,
  resolveRepositoryWorkUnit,
  topicStateDir,
  topicWorktreesDir,
  writeCheckoutInheritedTags,
  writeTransferTombstone,
} from './repository-workspaces.js';
import { PROOF_SANDBOX_FAILED, openCheckoutProofs, type CheckoutProofs } from './checkout-proof-worker.js';
import { SESSION_RECLAIM_JOURNAL_FILENAME, SESSION_RESCUES_DIRNAME } from './storage-manager.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function row(sessionId: string, threadId = 'thread-1', status = 'active') {
  return {
    session_id: sessionId,
    agent_group_id: `ag-${sessionId}`,
    status,
    thread_id: threadId,
    messaging_group_id: 'mg-1',
    platform_id: 'slack:C1',
    workgroup_id: 'wg-a',
  };
}

/** Records a real reclaim-journal line — the actual evidence sessionWasReclaimed reads. */
function markReclaimed(sessionId: string): void {
  const dir = path.join(state.dataDir, SESSION_RESCUES_DIRNAME);
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(
    path.join(dir, SESSION_RECLAIM_JOURNAL_FILENAME),
    `${JSON.stringify({ session_id: sessionId, agent_group_id: `ag-${sessionId}`, prior_status: 'active', rescue_path: 'x' })}\n`,
  );
}

function unit(threadId = 'thread-1', sessionId = 's1') {
  return resolveRepositoryWorkUnit({
    workgroupId: 'wg-a',
    sessionId,
    platformId: 'slack:C1',
    messagingGroupId: 'mg-1',
    threadId,
  });
}

/** A bare remote holding one pushed commit, and the workgroup's canonical clone of it. */
function canonicalFixture(repo = 'repo-a'): { remote: string; canonical: string } {
  const seed = path.join(state.dataDir, 'seed', repo);
  fs.mkdirSync(seed, { recursive: true });
  git(seed, ['init', '-q', '-b', 'main']);
  fs.writeFileSync(path.join(seed, 'README.md'), 'base\n');
  git(seed, ['add', '-A']);
  git(seed, ['commit', '-q', '-m', 'base']);
  const remote = path.join(state.dataDir, 'remotes', `${repo}.git`);
  fs.mkdirSync(path.dirname(remote), { recursive: true });
  execFileSync('git', ['clone', '-q', '--bare', seed, remote]);

  const canonical = canonicalRepoDir('wg-a', repo, state.dataDir);
  fs.mkdirSync(path.dirname(canonical), { recursive: true });
  execFileSync('git', ['clone', '-q', remote, canonical]);
  git(canonical, ['remote', 'set-head', 'origin', '--auto']);
  git(canonical, ['config', 'gc.auto', '0']);
  return { remote, canonical };
}

function repositoryFixture(threadId = 'thread-1', repo = 'repo-a') {
  const { canonical } = canonicalFixture(repo);

  const workUnit = unit(threadId);
  const worktree = path.join(topicWorktreesDir(workUnit, state.dataDir), repo);
  fs.mkdirSync(path.dirname(worktree), { recursive: true });
  const branch = defaultTopicBranch(workUnit, repo);
  git(canonical, ['worktree', 'add', '-q', '-b', branch, worktree, 'origin/HEAD']);
  const old = new Date(Date.now() - 8 * 86_400_000);
  // Idleness reads the admin dir's Git activity files as well as the worktree dir.
  const admin = git(worktree, ['rev-parse', '--absolute-git-dir']);
  for (const file of [
    worktree,
    path.join(admin, 'HEAD'),
    path.join(admin, 'index'),
    path.join(admin, 'logs', 'HEAD'),
  ]) {
    if (fs.existsSync(file)) fs.utimesSync(file, old, old);
  }
  return { canonical, worktree, workUnit, repo, branch };
}

beforeEach(() => {
  state.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'topic-cleanup-'));
  state.rows = [row('s1')];
  state.running.clear();
  state.spawning.clear();
  state.processing.clear();
  state.tools.clear();
  state.continuations.clear();
  state.unreadable.clear();
  state.inventoryFails = false;
  state.mounts = [];
  state.trashed = [];
  state.afterTrash = null;
  state.trashDir = fs.mkdtempSync(path.join(os.tmpdir(), 'topic-cleanup-trash-'));
  vi.mocked(listTopicCheckouts).mockClear();
  delete process.env.NANOCLAW_STORAGE_GC;
});

afterEach(() => {
  fs.rmSync(state.dataDir, { recursive: true, force: true });
  fs.rmSync(state.trashDir, { recursive: true, force: true });
  delete process.env.NANOCLAW_STORAGE_GC;
});

/** The entry budget proofs on the host's main thread once had; every proof now runs with the worker budget. */
const OLD_MAIN_THREAD_ENTRIES = 50_000;

import { PROOF_CRASHED } from './checkout-proof.js';
describe('per-topic linked worktree cleanup', () => {
  it('maps same-topic sibling sessions to exactly one cleanup target', async () => {
    const fixture = repositoryFixture();
    state.rows.push(row('s2'));
    const targets = await _discoverWorktreesForTesting(state.dataDir);
    expect(targets).toHaveLength(1);
    expect(targets[0]).toMatchObject({
      repo: fixture.repo,
      worktreePath: fixture.worktree,
      canonicalRepoPath: fixture.canonical,
    });
    expect(targets[0].participants.map((participant) => participant.sessionId)).toEqual(['s1', 's2']);
  });

  it('removes only an inactive clean remote-contained linked checkout', async () => {
    const fixture = repositoryFixture();
    const [target] = await _discoverWorktreesForTesting(state.dataDir);
    await _cleanupOneForTesting(target, state.dataDir);
    expect(fs.existsSync(fixture.worktree)).toBe(false);
    expect(git(fixture.canonical, ['for-each-ref', '--format=%(refname)', `refs/heads/${fixture.branch}`])).toBe('');
  });

  it('does not prune another topic whose physical checkout is temporarily absent', async () => {
    const fixture = repositoryFixture();
    const otherUnit = unit('thread-2', 's2');
    const otherWorktree = path.join(topicWorktreesDir(otherUnit, state.dataDir), fixture.repo);
    const otherBranch = defaultTopicBranch(otherUnit, fixture.repo);
    fs.mkdirSync(path.dirname(otherWorktree), { recursive: true });
    git(fixture.canonical, ['worktree', 'add', '-q', '-b', otherBranch, otherWorktree, 'origin/HEAD']);
    fs.writeFileSync(path.join(otherWorktree, 'other-topic.txt'), 'staged only in the other topic\n');
    git(otherWorktree, ['add', 'other-topic.txt']);

    const otherAdminDir = git(otherWorktree, ['rev-parse', '--absolute-git-dir']);
    const otherIndex = path.join(otherAdminDir, 'index');
    const indexBefore = fs.readFileSync(otherIndex);
    const indexHashBefore = createHash('sha256').update(indexBefore).digest('hex');
    const branchBefore = git(fixture.canonical, ['rev-parse', `refs/heads/${otherBranch}^{commit}`]);
    fs.rmSync(otherWorktree, { recursive: true, force: true });

    const [target] = await _discoverWorktreesForTesting(state.dataDir);
    await _cleanupOneForTesting(target, state.dataDir);

    const indexAfter = fs.readFileSync(otherIndex);
    expect(fs.existsSync(fixture.worktree)).toBe(false);
    expect(fs.existsSync(otherAdminDir)).toBe(true);
    expect(indexAfter).toEqual(indexBefore);
    expect(createHash('sha256').update(indexAfter).digest('hex')).toBe(indexHashBefore);
    expect(git(fixture.canonical, ['rev-parse', `refs/heads/${otherBranch}^{commit}`])).toBe(branchBefore);
  });

  it('preserves a standalone checkout that owns sibling worktree metadata', async () => {
    const fixture = repositoryFixture();
    const remote = git(fixture.canonical, ['remote', 'get-url', 'origin']);
    const sibling = path.join(state.dataDir, 'legacy-sibling');
    fs.rmSync(fixture.worktree, { recursive: true, force: true });
    execFileSync('git', ['clone', '-q', remote, fixture.worktree]);
    git(fixture.worktree, ['worktree', 'add', '-q', '-b', 'legacy-sibling', sibling, 'origin/HEAD']);
    const siblingPointer = fs.readFileSync(path.join(sibling, '.git'), 'utf8');
    const siblingAdmin = git(sibling, ['rev-parse', '--absolute-git-dir']);
    const old = new Date(Date.now() - 8 * 86_400_000);
    fs.utimesSync(fixture.worktree, old, old);

    // This checkout is otherwise eligible for deletion. The common-dir
    // identity check is the only reason cleanup must refuse it.
    expect(git(fixture.worktree, ['status', '--porcelain=v1'])).toBe('');
    expect(git(fixture.worktree, ['log', 'HEAD', '--not', '--remotes', '--oneline'])).toBe('');

    const [target] = await _discoverWorktreesForTesting(state.dataDir);
    await _cleanupOneForTesting(target, state.dataDir);

    expect(fs.existsSync(fixture.worktree)).toBe(true);
    expect(fs.existsSync(siblingAdmin)).toBe(true);
    expect(fs.readFileSync(path.join(sibling, '.git'), 'utf8')).toBe(siblingPointer);
  });

  it("refuses to remove a linked checkout when the canonical's own Git common dir resolves elsewhere (#669)", async () => {
    const fixture = repositoryFixture();
    const other = canonicalFixture('repo-other');
    // The checkout itself is eligible, and its own common dir IS the canonical
    // (Git reads one level of commondir). Only the canonical's own file,
    // followed by the removal that runs with the canonical as cwd, is wrong.
    const planted = path.join(fixture.canonical, '.git', 'commondir');
    fs.writeFileSync(planted, `${path.join(other.canonical, '.git')}\n`);
    const target = (await _discoverWorktreesForTesting(state.dataDir)).find((entry) => entry.repo === fixture.repo);
    expect(target).toBeDefined();

    await expect(_cleanupOneForTesting(target!, state.dataDir)).resolves.toBeUndefined();

    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining('#669'),
      expect.objectContaining({ repo: fixture.repo, gitDir: path.join(fixture.canonical, '.git') }),
    );
    fs.rmSync(planted);
    expect(fs.existsSync(fixture.worktree)).toBe(true);
    expect(git(fixture.canonical, ['for-each-ref', '--format=%(refname)', `refs/heads/${fixture.branch}`])).toBe(
      `refs/heads/${fixture.branch}`,
    );
  });

  it('a pending deregistration refuses an admin dir whose Git common dir resolves elsewhere, and keeps it journaled (#669)', async () => {
    const fixture = repositoryFixture();
    const adminDir = git(fixture.worktree, ['rev-parse', '--absolute-git-dir']);
    // Another repository holding the same branch at the same commit, so every
    // proof run through the redirected admin dir would pass.
    const foreignRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'topic-cleanup-foreign-'));
    try {
      const foreign = path.join(foreignRoot, 'repo-a');
      execFileSync('git', ['clone', '-q', git(fixture.canonical, ['remote', 'get-url', 'origin']), foreign]);
      git(foreign, ['branch', fixture.branch, 'origin/HEAD']);
      fs.rmSync(fixture.worktree, { recursive: true, force: true });
      fs.writeFileSync(path.join(adminDir, 'commondir'), `${path.join(foreign, '.git')}\n`);
      const journal = path.join(state.dataDir, '.gc-pending-prunes.json');
      const entry = { workgroupId: 'wg-a', repo: fixture.repo, worktreePath: fixture.worktree };
      fs.writeFileSync(journal, JSON.stringify([entry]));
      process.env.NANOCLAW_STORAGE_GC = 'apply';
      const groupsDir = path.join(state.dataDir, 'groups');
      fs.mkdirSync(groupsDir, { recursive: true });

      await runStorageGcOnce(state.dataDir, groupsDir);

      expect(fs.existsSync(adminDir)).toBe(true);
      expect(JSON.parse(fs.readFileSync(journal, 'utf8'))).toEqual([entry]);
      expect(log.error).toHaveBeenCalledWith(
        expect.stringContaining('#669'),
        expect.objectContaining({ repo: fixture.repo, gitDir: adminDir }),
      );
    } finally {
      fs.rmSync(foreignRoot, { recursive: true, force: true });
    }
  });

  it.each([
    ['running', () => state.running.add('s1')],
    ['spawning', () => state.spawning.add('s1')],
    ['processing', () => state.processing.add('s1')],
    ['active tool', () => state.tools.add('s1')],
    ['continuation', () => state.continuations.add('s1')],
  ])('preserves the worktree when any sibling is %s', async (_name, arrange) => {
    const fixture = repositoryFixture();
    state.rows.push(row('s2'));
    arrange();
    const [target] = await _discoverWorktreesForTesting(state.dataDir);
    await _cleanupOneForTesting(target, state.dataDir);
    expect(fs.existsSync(fixture.worktree)).toBe(true);
  });

  it.each([
    ['continuation', () => state.continuations.add('s1')],
    ['processing claim', () => state.processing.add('s1')],
    ['current tool', () => state.tools.add('s1')],
  ])('preserves the worktree when an inactive participant retains a persisted %s', async (_name, arrange) => {
    state.rows = [row('s1', 'thread-1', 'inactive')];
    const fixture = repositoryFixture();
    arrange();

    const [target] = await _discoverWorktreesForTesting(state.dataDir);
    await _cleanupOneForTesting(target, state.dataDir);

    expect(fs.existsSync(fixture.worktree)).toBe(true);
  });

  it('preserves the worktree when an inactive participant persisted state is unknown and NOT reclaimed', async () => {
    // The fail-closed counter-case: unreadable but never recorded in the
    // reclaim journal must never be read as "reclaimed".
    state.rows = [row('s1', 'thread-1', 'inactive')];
    const fixture = repositoryFixture();
    state.unreadable.add('s1');

    const [target] = await _discoverWorktreesForTesting(state.dataDir);
    await _cleanupOneForTesting(target, state.dataDir);

    expect(fs.existsSync(fixture.worktree)).toBe(true);
  });

  it('does not treat a session recorded in the reclaim journal AND actually gone as busy', async () => {
    state.rows = [row('s1', 'thread-1', 'inactive')];
    const fixture = repositoryFixture();
    // Real evidence a reclaim happened — not bare directory absence, which an
    // operator's out-of-band rm -rf on a still-ACTIVE session can also produce.
    markReclaimed('s1');
    state.unreadable.add('s1'); // the dir/DB is in fact gone too, but that's not what's being asserted

    const [target] = await _discoverWorktreesForTesting(state.dataDir);
    await _cleanupOneForTesting(target, state.dataDir);

    expect(fs.existsSync(fixture.worktree)).toBe(false);
  });

  it('still treats a JOURNALED session as busy if inbound.db is still present (CAS lost)', async () => {
    // storage-manager.ts appends the journal line BEFORE the archiving->closed
    // CAS, and on CAS loss the directory (inbound.db included) is deliberately
    // kept — journaled alone does not mean gone.
    state.rows = [row('s1', 'thread-1', 'inactive')];
    const fixture = repositoryFixture();
    markReclaimed('s1');
    fs.mkdirSync(path.join(state.dataDir, 'v2-sessions', 'ag-s1', 's1'), { recursive: true });
    fs.writeFileSync(path.join(state.dataDir, 'v2-sessions', 'ag-s1', 's1', 'inbound.db'), '');
    state.unreadable.add('s1'); // falls through to the DB check, which fails closed

    const [target] = await _discoverWorktreesForTesting(state.dataDir);
    await _cleanupOneForTesting(target, state.dataDir);

    expect(fs.existsSync(fixture.worktree)).toBe(true);
  });

  it('does not treat a JOURNALED session as busy when its root was recreated but inbound.db never was', async () => {
    // A late inbound write can lose the reclaim race: it acquires the storage
    // lease first (which mkdirs the session ROOT), then writeSessionMessageLocked
    // itself rejects the write because journal-exists + inbound.db-absent. The
    // root exists but is otherwise empty — inbound.db absence is still the
    // correct "gone" signal here, not the directory.
    state.rows = [row('s1', 'thread-1', 'inactive')];
    const fixture = repositoryFixture();
    markReclaimed('s1');
    fs.mkdirSync(path.join(state.dataDir, 'v2-sessions', 'ag-s1', 's1'), { recursive: true });
    state.unreadable.add('s1'); // irrelevant here — sessionWasReclaimed short-circuits first

    const [target] = await _discoverWorktreesForTesting(state.dataDir);
    await _cleanupOneForTesting(target, state.dataDir);

    expect(fs.existsSync(fixture.worktree)).toBe(false);
  });

  it('preserves dirty, unpushed, recent, and malformed linked checkouts', async () => {
    const scenarios: Array<(fixture: ReturnType<typeof repositoryFixture>) => void> = [
      (fixture) => fs.writeFileSync(path.join(fixture.worktree, 'README.md'), 'dirty\n'),
      (fixture) => {
        fs.writeFileSync(path.join(fixture.worktree, 'local.txt'), 'local\n');
        git(fixture.worktree, ['add', '-A']);
        git(fixture.worktree, ['commit', '-q', '-m', 'local']);
      },
      (fixture) => fs.utimesSync(fixture.worktree, new Date(), new Date()),
      (fixture) => fs.writeFileSync(path.join(fixture.worktree, '.git'), 'not a worktree pointer\n'),
    ];

    for (const [index, arrange] of scenarios.entries()) {
      fs.rmSync(state.dataDir, { recursive: true, force: true });
      fs.mkdirSync(state.dataDir, { recursive: true });
      const fixture = repositoryFixture('thread-1', `repo-${index}`);
      arrange(fixture);
      const [target] = await _discoverWorktreesForTesting(state.dataDir);
      await _cleanupOneForTesting(target, state.dataDir);
      expect(fs.existsSync(fixture.worktree), `scenario ${index}`).toBe(true);
    }
  });

  it('consults transfer tombstones and preserves both referenced paths', async () => {
    const fixture = repositoryFixture();
    const destination = unit('thread-2', 's2');
    writeTransferTombstone(
      fixture.workUnit,
      fixture.repo,
      {
        version: 1,
        phase: 'moved',
        workgroupId: 'wg-a',
        repo: fixture.repo,
        sourceWorkUnitKey: fixture.workUnit.key,
        destinationWorkUnitKey: destination.key,
        sourcePath: fixture.worktree,
        destinationPath: path.join(topicWorktreesDir(destination, state.dataDir), fixture.repo),
        createdAt: new Date().toISOString(),
      },
      state.dataDir,
    );
    const [target] = await _discoverWorktreesForTesting(state.dataDir);
    await _cleanupOneForTesting(target, state.dataDir);
    expect(fs.existsSync(fixture.worktree)).toBe(true);
  });

  it('does not discover unknown topic directories', async () => {
    const unknown = path.join(state.dataDir, 'v2-topics', 'wg-a', 'thread-00000000000000000000000000000000');
    fs.mkdirSync(path.join(unknown, 'worktrees', 'important'), { recursive: true });
    expect(await _discoverWorktreesForTesting(state.dataDir)).toEqual([]);
    expect(fs.existsSync(path.join(unknown, 'worktrees', 'important'))).toBe(true);
  });

  // The worktrees root is shared with host infrastructure whose names are not
  // valid repository segments. Before the name filter, canonicalRepoDir() threw
  // on the first one and killed discovery for the whole fleet.
  it.each(['.pnpm-store', '.nanoclaw-storage-active'])(
    'discovers real checkouts alongside the %s infrastructure directory',
    async (infraName) => {
      const fixture = repositoryFixture();
      const infra = path.join(topicWorktreesDir(fixture.workUnit, state.dataDir), infraName);
      fs.mkdirSync(infra, { recursive: true });

      const targets = await _discoverWorktreesForTesting(state.dataDir);

      expect(targets.map((target) => target.repo)).toEqual([fixture.repo]);
      expect(fs.existsSync(infra)).toBe(true);
    },
  );

  const orphanWarning =
    'Worktree cleanup: linked worktree has no canonical it can be served from; kept and listed for an operator';
  const orphanList = () => path.join(state.dataDir, ORPHAN_LINKED_WORKTREES_FILE);
  const listed = () => JSON.parse(fs.readFileSync(orphanList(), 'utf8')).orphans;
  const warnings = () => vi.mocked(log.warn).mock.calls.filter(([message]) => message === orphanWarning);

  it('keeps a linked worktree whose canonical is gone, lists it once for an operator, and never asks the sandbox', async () => {
    const fixture = repositoryFixture();
    fs.rmSync(fixture.canonical, { recursive: true, force: true });
    linkedHarness.requests.length = 0;

    await runWorktreeCleanupOnce(state.dataDir);
    const first = listed();
    await runWorktreeCleanupOnce(state.dataDir);

    expect(fs.existsSync(fixture.worktree)).toBe(true);
    expect(linkedHarness.requests.filter((request) => request.worktree === fixture.worktree)).toEqual([]);
    expect(first).toEqual([
      {
        kind: 'orphan-linked-worktree',
        reason: 'no-canonical',
        worktreePath: fixture.worktree,
        canonical: fixture.canonical,
        gitdir: expect.stringContaining(path.join(fixture.canonical, '.git', 'worktrees')),
        firstSeen: expect.any(String),
      },
    ]);
    expect(listed()).toEqual(first);
    expect(warnings()).toHaveLength(1);
    expect(log.info).toHaveBeenCalledWith(
      'Worktree cleanup: pass complete',
      expect.objectContaining({ orphanLinkedWorktrees: 1 }),
    );

    // Gone from the disk, gone from the list.
    fs.rmSync(fixture.worktree, { recursive: true, force: true });
    await runWorktreeCleanupOnce(state.dataDir);
    expect(listed()).toEqual([]);
  });

  it('names a worktree whose directory names another repository as still registered there, not as an orphan', async () => {
    const fixture = repositoryFixture();
    const renamed = path.join(path.dirname(fixture.worktree), 'repo-a-review');
    git(fixture.canonical, ['worktree', 'move', fixture.worktree, renamed]);

    await runWorktreeCleanupOnce(state.dataDir);

    expect(fs.existsSync(renamed)).toBe(true);
    expect(listed()).toEqual([expect.objectContaining({ reason: 'canonical-elsewhere', worktreePath: renamed })]);
  });

  it('names a gitfile that points into a container as unresolvable here', async () => {
    const fixture = repositoryFixture();
    fs.rmSync(fixture.canonical, { recursive: true, force: true });
    fs.writeFileSync(path.join(fixture.worktree, '.git'), 'gitdir: /workspace/repos/repo-a/.git/worktrees/repo-a\n');

    await runWorktreeCleanupOnce(state.dataDir);

    expect(listed()).toEqual([
      expect.objectContaining({
        reason: 'gitdir-unresolvable',
        gitdir: '/workspace/repos/repo-a/.git/worktrees/repo-a',
      }),
    ]);
  });

  it('lists an orphan even while it is in use, since the check comes before every refusal', async () => {
    const fixture = repositoryFixture();
    fs.rmSync(fixture.canonical, { recursive: true, force: true });
    const now = new Date();
    fs.utimesSync(fixture.worktree, now, now);

    await runWorktreeCleanupOnce(state.dataDir);

    expect(listed()).toEqual([expect.objectContaining({ worktreePath: fixture.worktree })]);
  });

  const couldNotWrite = () =>
    vi
      .mocked(log.warn)
      .mock.calls.filter(([message]) => message === 'Worktree cleanup: could not write the orphan list');

  it('carries listed orphans through a pass with an unreadable root, without freezing the list or warning again', async () => {
    const fixture = repositoryFixture();
    fs.rmSync(fixture.canonical, { recursive: true, force: true });
    await runWorktreeCleanupOnce(state.dataDir);
    const first = listed();
    const listMtime = fs.statSync(orphanList()).mtimeMs;
    const root = topicWorktreesDir(fixture.workUnit, state.dataDir);
    fs.chmodSync(root, 0o000);
    try {
      await new Promise((resolve) => setTimeout(resolve, 20));
      await runWorktreeCleanupOnce(state.dataDir);
      // Rewritten, not frozen: the carried entry survived a probe that could not see it.
      expect(fs.statSync(orphanList()).mtimeMs).toBeGreaterThan(listMtime);
      expect(listed()).toEqual(first);
    } finally {
      fs.chmodSync(root, 0o755);
    }

    expect(couldNotWrite()).toEqual([]);
    expect(warnings()).toHaveLength(1);
  });

  it('carries listed orphans through a pass where a target failed', async () => {
    const fixture = repositoryFixture();
    fs.rmSync(fixture.canonical, { recursive: true, force: true });
    await runWorktreeCleanupOnce(state.dataDir);
    const first = listed();
    // The workgroup's repositories dir replaced by a file: the canonical check fails with ENOTDIR, not ENOENT.
    const workgroupRepos = path.dirname(fixture.canonical);
    fs.rmSync(workgroupRepos, { recursive: true, force: true });
    fs.writeFileSync(workgroupRepos, 'not a directory\n');

    await runWorktreeCleanupOnce(state.dataDir);

    expect(log.info).toHaveBeenLastCalledWith(
      'Worktree cleanup: pass complete',
      expect.objectContaining({ skipped: 1 }),
    );
    expect(listed()).toEqual(first);
    expect(warnings()).toHaveLength(1);
  });

  it('carries listed orphans through a pass whose session inventory failed', async () => {
    const fixture = repositoryFixture();
    fs.rmSync(fixture.canonical, { recursive: true, force: true });
    await runWorktreeCleanupOnce(state.dataDir);
    const first = listed();
    state.inventoryFails = true;

    await runWorktreeCleanupOnce(state.dataDir);

    expect(listed()).toEqual(first);
    expect(warnings()).toHaveLength(1);
  });

  it('classifies a gitfile an agent pointed at an unreadable path instead of failing the target every pass', async () => {
    const fixture = repositoryFixture();
    fs.rmSync(fixture.canonical, { recursive: true, force: true });
    fs.writeFileSync(path.join(fixture.worktree, '.git'), 'gitdir: .git/x\n');

    await runWorktreeCleanupOnce(state.dataDir);
    await runWorktreeCleanupOnce(state.dataDir);

    expect(listed()).toEqual([
      expect.objectContaining({ reason: 'gitdir-unresolvable', worktreePath: fixture.worktree }),
    ]);
    expect(warnings()).toHaveLength(1);
    expect(log.info).toHaveBeenLastCalledWith(
      'Worktree cleanup: pass complete',
      expect.objectContaining({ skipped: 0 }),
    );
  });

  it("names a worktree moved away from its registration's path as registration-gone", async () => {
    const fixture = repositoryFixture();
    const moved = path.join(path.dirname(fixture.worktree), 'repo-a-moved');
    fs.renameSync(fixture.worktree, moved);

    await runWorktreeCleanupOnce(state.dataDir);

    expect(listed()).toEqual([expect.objectContaining({ reason: 'registration-gone', worktreePath: moved })]);
  });

  it('names a worktree with no readable gitfile as gitfile-unreadable', async () => {
    const fixture = repositoryFixture();
    fs.rmSync(fixture.canonical, { recursive: true, force: true });
    fs.writeFileSync(path.join(fixture.worktree, '.git'), 'not a gitfile\n');

    await runWorktreeCleanupOnce(state.dataDir);

    expect(listed()).toEqual([expect.objectContaining({ reason: 'gitfile-unreadable', gitdir: null })]);
  });

  it('does not call a worktree registered because its gitfile names some existing path', async () => {
    const fixture = repositoryFixture();
    fs.rmSync(fixture.canonical, { recursive: true, force: true });
    fs.writeFileSync(path.join(fixture.worktree, '.git'), 'gitdir: /etc\n');

    await runWorktreeCleanupOnce(state.dataDir);

    expect(listed()).toEqual([expect.objectContaining({ reason: 'gitdir-unresolvable', gitdir: '/etc' })]);
  });

  it('rewrites a corrupt list instead of failing on it every pass', async () => {
    const fixture = repositoryFixture();
    fs.rmSync(fixture.canonical, { recursive: true, force: true });
    fs.writeFileSync(orphanList(), JSON.stringify({ orphans: [null, { worktreePath: 7 }] }));

    await runWorktreeCleanupOnce(state.dataDir);

    expect(listed()).toEqual([expect.objectContaining({ worktreePath: fixture.worktree })]);
  });

  it('keeps collecting after a target fails, and reports the skip', async () => {
    const failing = repositoryFixture('thread-1', 'repo-a');
    const healthy = repositoryFixture('thread-1', 'repo-b');

    // A symlinked coordination lock makes withHostRepositoryLock throw for
    // repo-a only — a per-target fault, exactly what used to abort the pass.
    const lock = repositoryLockPath('wg-a', failing.repo, state.dataDir);
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.symlinkSync('/dev/null', lock);

    await runWorktreeCleanupOnce(state.dataDir);

    expect(fs.existsSync(failing.worktree)).toBe(true);
    expect(fs.existsSync(healthy.worktree)).toBe(false);
    expect(log.warn).toHaveBeenCalledWith(
      'Worktree cleanup: target failed; continuing pass',
      expect.objectContaining({ repo: failing.repo, err: expect.any(Error) }),
    );
    expect(log.info).toHaveBeenCalledWith(
      'Worktree cleanup: pass complete',
      expect.objectContaining({ examined: 2, skipped: 1 }),
    );
  });

  // A failure that reports nothing is why the discovery throw survived months
  // of six-hourly passes. Every reason a pass collects less than the disk holds
  // has to be visible in the pass line.
  it('counts and names filtered entries instead of dropping them silently', async () => {
    const fixture = repositoryFixture();
    const root = topicWorktreesDir(fixture.workUnit, state.dataDir);
    // `.github` is a real GitHub repository name that SAFE_SEGMENT rejects.
    // The filter stays (it is a path-traversal boundary and it only ever
    // PRESERVES a checkout) but a real repository landing in it must be
    // visible to an operator, not swallowed.
    for (const name of ['.pnpm-store', '.github']) fs.mkdirSync(path.join(root, name), { recursive: true });

    const stats = await _discoveryStatsForTesting(state.dataDir);
    expect(stats.targets.map((t) => t.repo)).toEqual([fixture.repo]);
    // Located, not just named: a bare deduped name reports one `.github` when
    // there are forty, and gives an operator nowhere to look.
    const prefix = `wg-a/${fixture.workUnit.kind}-${fixture.workUnit.id}`;
    expect(stats.filteredNames).toEqual([`${prefix}/.github`, `${prefix}/.pnpm-store`]);

    await runWorktreeCleanupOnce(state.dataDir);
    expect(log.info).toHaveBeenCalledWith(
      'Worktree cleanup: pass complete',
      expect.objectContaining({ filtered: 2, filteredNames: [`${prefix}/.github`, `${prefix}/.pnpm-store`] }),
    );
  });

  it('distinguishes an unreadable worktrees root from an empty one', async () => {
    const fixture = repositoryFixture();
    const root = topicWorktreesDir(fixture.workUnit, state.dataDir);
    fs.chmodSync(root, 0o000);
    try {
      const stats = await _discoveryStatsForTesting(state.dataDir);
      expect(stats.targets).toEqual([]);
      expect(stats.unreadableRoots).toBe(1);
      expect(log.warn).toHaveBeenCalledWith(
        'Worktree cleanup: worktrees root unreadable; preserving its topic',
        expect.objectContaining({ directory: root, err: expect.any(Error) }),
      );

      await runWorktreeCleanupOnce(state.dataDir);
      expect(log.info).toHaveBeenCalledWith(
        'Worktree cleanup: pass complete',
        expect.objectContaining({ examined: 0, unreadableRoots: 1 }),
      );
    } finally {
      fs.chmodSync(root, 0o755);
    }
    // Preserved, not collected: unreadable is never deletion authority.
    expect(fs.existsSync(fixture.worktree)).toBe(true);
  });

  it('reports an absent worktrees root as an ordinary empty topic', async () => {
    const fixture = repositoryFixture();
    fs.rmSync(topicWorktreesDir(fixture.workUnit, state.dataDir), { recursive: true, force: true });

    const stats = await _discoveryStatsForTesting(state.dataDir);
    expect(stats).toMatchObject({ targets: [], filteredNames: [], unreadableRoots: 0 });
  });
});

// ── Branch clones (docs/specs/repository-branch-clones/plan.md §5.8) ────────

describe('branch clone checkouts', () => {
  const OLD = new Date(Date.now() - 30 * 86_400_000);

  function threadUnit(threadId: string) {
    return unit(threadId, `s-${threadId}`);
  }

  /** A closed session row, the topic side-(a) evidence both collectors accept. */
  function closedRow(threadId: string) {
    return { ...row(`s-${threadId}`, threadId, 'closed'), folder: 'folder-a', idle_since: OLD.toISOString() };
  }

  /** Back-date a checkout, its Git activity files and its topic's worktrees root past every idle floor. Call it last. */
  function age(checkout: string): void {
    for (const file of ['.git/HEAD', '.git/index', '.git/logs/HEAD']) {
      if (fs.existsSync(path.join(checkout, file))) fs.utimesSync(path.join(checkout, file), OLD, OLD);
    }
    fs.utimesSync(checkout, OLD, OLD);
    fs.utimesSync(path.dirname(checkout), OLD, OLD);
  }

  /**
   * A clone checkout built the way repository_checkout builds one (plan §5.2):
   * a local clone of the canonical whose `refs/remotes/origin/*` is replaced by
   * the canonical's own remote-tracking refs (remote-ref hygiene, step 2), with
   * origin pointed at the pin, on `branch` started from origin/main or copied
   * from canonical `refs/heads/<branch>` (step 3).
   */
  function cloneCheckout(
    canon: { remote: string; canonical: string },
    threadId: string,
    name: string,
    branch: string,
    startedFrom: 'origin' | 'canonical-local' = 'origin',
  ): { topicDir: string; root: string; checkout: string } {
    const root = topicWorktreesDir(threadUnit(threadId), state.dataDir);
    const checkout = path.join(root, name);
    fs.mkdirSync(root, { recursive: true });
    execFileSync('git', ['clone', '-q', '--no-checkout', canon.canonical, checkout]);
    const cloned = git(checkout, ['for-each-ref', '--format=%(refname)', 'refs/remotes/origin']);
    for (const ref of cloned.split('\n').filter(Boolean)) git(checkout, ['update-ref', '--no-deref', '-d', ref]);
    git(checkout, ['fetch', '-q', canon.canonical, '+refs/remotes/origin/*:refs/remotes/origin/*']);
    git(checkout, ['remote', 'set-url', 'origin', canon.remote]);
    if (startedFrom === 'canonical-local') {
      git(checkout, ['fetch', '-q', canon.canonical, `+refs/heads/${branch}:refs/heads/${branch}`]);
    } else {
      git(checkout, ['branch', '-f', branch, 'refs/remotes/origin/main']);
    }
    git(checkout, ['checkout', '-q', branch]);
    git(checkout, ['config', 'gc.auto', '0']);
    // The premise of the `--remotes` proof: no canonical head reached the clone's remote refs.
    expect(git(checkout, ['for-each-ref', '--format=%(refname)', 'refs/remotes/origin']).split('\n').sort()).toEqual([
      'refs/remotes/origin/HEAD',
      'refs/remotes/origin/main',
    ]);
    age(checkout);
    return { topicDir: topicStateDir(threadUnit(threadId), state.dataDir), root, checkout };
  }

  function commitFile(dir: string, file: string): void {
    fs.writeFileSync(path.join(dir, file), `${file}\n`);
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', file]);
  }

  /** Everything a collector could lose: HEAD, every local ref, the tree's status, and the stash. */
  function snapshot(dir: string): Record<string, string> {
    return {
      head: git(dir, ['rev-parse', 'HEAD']),
      refs: git(dir, ['for-each-ref', '--format=%(refname) %(objectname)']),
      status: git(dir, ['--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=all']),
      stash: git(dir, ['stash', 'list']),
    };
  }

  function find(report: GcReport, target: string): GcCandidate | undefined {
    return report.candidates.find((candidate) => candidate.path === target);
  }

  it(
    'clone disposability refuses dirty, unpushed, stashed, non-HEAD unpushed branches, and copied legacy branches',
    { timeout: 15_000 },
    async () => {
      const canon = canonicalFixture('repo-a');
      // Committed-but-unpushed legacy work in canonical refs/heads/legacy, which
      // plan §5.2 step 3 copies into a new clone's local branch.
      const base = git(canon.canonical, ['rev-parse', 'HEAD']);
      const legacy = git(canon.canonical, ['commit-tree', `${base}^{tree}`, '-p', base, '-m', 'legacy work']);
      git(canon.canonical, ['update-ref', 'refs/heads/legacy', legacy]);

      const cases: Array<{
        thread: string;
        name: string;
        branch: string;
        startedFrom?: 'canonical-local';
        reason: string;
        arrange: (dir: string) => void;
      }> = [
        {
          thread: 'p212-dirty',
          name: 'repo-a@feat',
          branch: 'feat',
          reason: 'dirty',
          arrange: (dir) => fs.writeFileSync(path.join(dir, 'scratch.txt'), 'uncommitted\n'),
        },
        {
          thread: 'p212-unpushed-head',
          name: 'repo-a',
          branch: 'feat',
          reason: 'unpushed',
          arrange: (dir) => commitFile(dir, 'head-only.txt'),
        },
        {
          thread: 'p212-unpushed-branch',
          name: 'repo-a@feat',
          branch: 'feat',
          reason: 'unpushed',
          arrange: (dir) => {
            git(dir, ['checkout', '-q', '-b', 'side']);
            commitFile(dir, 'side.txt');
            git(dir, ['checkout', '-q', 'feat']);
          },
        },
        {
          thread: 'p212-legacy',
          name: 'repo-a@legacy',
          branch: 'legacy',
          startedFrom: 'canonical-local',
          reason: 'unpushed',
          arrange: (dir) => expect(git(dir, ['rev-parse', 'HEAD'])).toBe(legacy),
        },
        {
          thread: 'p212-stash',
          name: 'repo-a@feat',
          branch: 'feat',
          reason: 'stashed',
          arrange: (dir) => {
            fs.writeFileSync(path.join(dir, 'README.md'), 'stashed edit\n');
            git(dir, ['stash', 'push', '-q', '-m', 'wip']);
          },
        },
        {
          // An unpushed commit reachable only from a detached HEAD: `--branches`
          // alone cannot see it.
          thread: 'p212-detached',
          name: 'repo-a@feat',
          branch: 'feat',
          reason: 'unpushed',
          arrange: (dir) => {
            commitFile(dir, 'detached.txt');
            git(dir, ['checkout', '-q', '--detach']);
            git(dir, ['branch', '-f', 'feat', 'refs/remotes/origin/main']);
          },
        },
        {
          // An unpushed commit reachable only from a tag: on no branch, and not
          // HEAD once the pushed branch is checked back out. Every local ref's
          // commits must be on origin, not only the branches' and HEAD's.
          thread: 'p212-tag-only',
          name: 'repo-a@feat',
          branch: 'feat',
          reason: 'unpushed',
          arrange: (dir) => {
            git(dir, ['checkout', '-q', '--detach']);
            commitFile(dir, 'tagged.txt');
            git(dir, ['tag', 'kept-only-by-a-tag']);
            git(dir, ['checkout', '-q', 'feat']);
            expect(git(dir, ['rev-parse', 'HEAD'])).toBe(git(dir, ['rev-parse', 'refs/remotes/origin/main']));
          },
        },
        {
          // Evidence only another local repository holds. A remote pointing at a
          // sibling clone is not origin, so its refs prove nothing was pushed.
          thread: 'p212-sibling-remote',
          name: 'repo-a@feat',
          branch: 'feat',
          reason: 'unpushed',
          arrange: (dir) => {
            commitFile(dir, 'sibling.txt');
            const sibling = path.join(state.dataDir, 'fixtures', 'p212-sibling');
            fs.mkdirSync(path.dirname(sibling), { recursive: true });
            execFileSync('git', ['clone', '-q', dir, sibling]);
            git(dir, ['remote', 'add', 'sibling', sibling]);
            git(dir, ['fetch', '-q', 'sibling']);
          },
        },
        {
          // A committed embedded repository: its history and config are out of
          // the proof's reach, so the checkout is never collected.
          thread: 'p212-submodule',
          name: 'repo-a@feat',
          branch: 'feat',
          reason: 'submodule',
          arrange: (dir) => {
            const nested = path.join(dir, 'nested');
            fs.mkdirSync(nested);
            git(nested, ['init', '-q']);
            commitFile(nested, 'inner.txt');
            git(dir, ['add', 'nested']);
            git(dir, ['commit', '-q', '-m', 'embed']);
          },
        },
      ];
      const refused = cases.map((spec) => {
        const fixture = cloneCheckout(canon, spec.thread, spec.name, spec.branch, spec.startedFrom);
        spec.arrange(fixture.checkout);
        age(fixture.checkout);
        return { ...spec, ...fixture, before: snapshot(fixture.checkout) };
      });
      const clean = cloneCheckout(canon, 'p212-clean', 'repo-a', 'feat');
      state.rows = [...refused.map((spec) => closedRow(spec.thread)), closedRow('p212-clean')];

      // The orphan-topic loop, applying: every refused topic keeps its checkout
      // byte for byte; only the clean pushed clone's topic is trashed.
      process.env.NANOCLAW_STORAGE_GC = 'apply';
      const groupsDir = path.join(state.dataDir, 'groups');
      fs.mkdirSync(groupsDir, { recursive: true });
      const report = await runStorageGcOnce(state.dataDir, groupsDir);
      for (const spec of refused) {
        expect(find(report, spec.topicDir), spec.thread).toMatchObject({ collect: false, reason: spec.reason });
        expect(snapshot(spec.checkout), spec.thread).toEqual(spec.before);
      }
      expect(find(report, clean.topicDir)).toMatchObject({ collect: true, reason: 'closed-and-clean' });
      expect(state.trashed).toEqual([clean.topicDir]);

      // The clone branch of worktree cleanup: the same refusals, the same
      // reasons, and only a fresh clean pushed clone is quarantined and trashed.
      const fresh = cloneCheckout(canon, 'p212-clean-branch', 'repo-a@feat', 'feat');
      state.rows.push(closedRow('p212-clean-branch'));
      const decisions = new Map<string, unknown>();
      for (const target of await _discoverWorktreesForTesting(state.dataDir)) {
        decisions.set(target.worktreePath, await _cleanupOneForTesting(target, state.dataDir));
      }
      for (const spec of refused) {
        expect(decisions.get(spec.checkout), spec.thread).toEqual({ collected: false, reason: spec.reason });
        expect(snapshot(spec.checkout), spec.thread).toEqual(spec.before);
      }
      expect(decisions.get(fresh.checkout)).toEqual({ collected: true, reason: 'clean-and-pushed' });
      expect(fs.existsSync(fresh.checkout)).toBe(false);
      expect(state.trashed).toHaveLength(2);
      const quarantined = state.trashed[1]!;
      expect(path.dirname(quarantined)).toBe(path.join(state.dataDir, '.gc-quarantine'));
      expect(path.basename(quarantined)).toMatch(/^repo-a@feat-\d+$/);
      expect(fs.existsSync(`${quarantined}.meta.json`)).toBe(false);
      // The trashed copy is the clone itself, working tree and history intact.
      const trashedCopy = path.join(state.trashDir, `2-${path.basename(quarantined)}`);
      expect(fs.readFileSync(path.join(trashedCopy, 'README.md'), 'utf8')).toBe('base\n');
      expect(git(trashedCopy, ['symbolic-ref', '--short', 'HEAD'])).toBe('feat');
    },
  );

  it('tags the host recorded when it built a clone are not its own work; every other tag still is (#672)', async () => {
    // The canonical holds tags on a commit no origin branch reaches, as a
    // repository's release tags often do. A clone copies every canonical tag
    // (repository_checkout removes only heads and remote-tracking refs).
    const canon = canonicalFixture('repo-a');
    const base = git(canon.canonical, ['rev-parse', 'HEAD']);
    const release = git(canon.canonical, ['commit-tree', `${base}^{tree}`, '-p', base, '-m', 'release']);
    git(canon.canonical, ['tag', 'release-1', release]);
    git(canon.canonical, ['tag', '-a', '-m', 'annotated release', 'release-2', release]);
    git(canon.canonical, ['tag', 'tree-tag', `${base}^{tree}`]);
    /** Record the clone's tags, as repository_checkout does just before it publishes a clone. */
    const recordTags = (checkout: string): void =>
      writeCheckoutInheritedTags(
        checkout,
        cloneIdentity(checkout)!,
        git(checkout, ['for-each-ref', '--format=%(objectname) %(refname)', 'refs/tags']),
      );

    const cases: Array<{ thread: string; recorded: boolean; reason: string; arrange: (dir: string) => void }> = [
      {
        // The clone's own work under a recorded tag's name: same name, another commit.
        thread: 'p672-moved-tag',
        recorded: true,
        reason: 'unpushed',
        arrange: (dir) => {
          git(dir, ['checkout', '-q', '--detach']);
          commitFile(dir, 'moved.txt');
          git(dir, ['tag', '-f', 'release-1']);
          git(dir, ['checkout', '-q', 'feat']);
        },
      },
      {
        // Tag-only work, then a sibling topic, which can write the canonical's
        // refs, plants the same tag name at the same object there. The record
        // was written when the clone was built, so the tag still counts.
        thread: 'p672-planted-after-work',
        recorded: true,
        reason: 'unpushed',
        arrange: (dir) => {
          git(dir, ['checkout', '-q', '--detach']);
          commitFile(dir, 'tag-only.txt');
          git(dir, ['tag', 'wip']);
          git(dir, ['checkout', '-q', 'feat']);
          git(canon.canonical, ['fetch', '-q', dir, '+refs/tags/wip:refs/tags/wip']);
        },
      },
      {
        // A clone this host did not build has no record: every tag counts.
        thread: 'p672-no-record',
        recorded: false,
        reason: 'unpushed',
        arrange: () => {},
      },
      {
        // Another clone put, by hand, where a recorded one was. The record
        // belongs to the clone it was written for, so every tag counts again.
        thread: 'p672-replaced-clone',
        recorded: true,
        reason: 'unpushed',
        arrange: (dir) => {
          fs.rmSync(dir, { recursive: true, force: true });
          execFileSync('git', ['clone', '-q', canon.canonical, dir]);
          git(dir, ['remote', 'set-url', 'origin', canon.remote]);
        },
      },
    ];
    const refused = cases.map((spec) => {
      const fixture = cloneCheckout(canon, spec.thread, 'repo-a@feat', 'feat');
      if (spec.recorded) recordTags(fixture.checkout);
      spec.arrange(fixture.checkout);
      age(fixture.checkout);
      return { ...spec, ...fixture, before: snapshot(fixture.checkout) };
    });
    const inherited = cloneCheckout(canon, 'p672-inherited', 'repo-a@feat', 'feat');
    recordTags(inherited.checkout);
    expect(git(inherited.checkout, ['tag', '--list']).split('\n').sort()).toEqual([
      'release-1',
      'release-2',
      'tree-tag',
      'wip',
    ]);
    state.rows = [...refused.map((spec) => closedRow(spec.thread)), closedRow('p672-inherited')];

    // The orphan-topic loop, applying.
    process.env.NANOCLAW_STORAGE_GC = 'apply';
    const groupsDir = path.join(state.dataDir, 'groups');
    fs.mkdirSync(groupsDir, { recursive: true });
    const report = await runStorageGcOnce(state.dataDir, groupsDir);
    for (const spec of refused) {
      expect(find(report, spec.topicDir), spec.thread).toMatchObject({ collect: false, reason: spec.reason });
      expect(snapshot(spec.checkout), spec.thread).toEqual(spec.before);
    }
    expect(find(report, inherited.topicDir)).toMatchObject({ collect: true, reason: 'closed-and-clean' });
    expect(state.trashed).toEqual([inherited.topicDir]);

    // The clone branch of worktree cleanup, including its re-proof of the
    // quarantined copy.
    const fresh = cloneCheckout(canon, 'p672-inherited-branch', 'repo-a@feat', 'feat');
    recordTags(fresh.checkout);
    state.rows.push(closedRow('p672-inherited-branch'));
    const decisions = new Map<string, unknown>();
    for (const target of await _discoverWorktreesForTesting(state.dataDir)) {
      decisions.set(target.worktreePath, await _cleanupOneForTesting(target, state.dataDir));
    }
    for (const spec of refused) {
      expect(decisions.get(spec.checkout), spec.thread).toEqual({ collected: false, reason: spec.reason });
      expect(snapshot(spec.checkout), spec.thread).toEqual(spec.before);
    }
    expect(decisions.get(fresh.checkout)).toEqual({ collected: true, reason: 'clean-and-pushed' });
    expect(state.trashed).toHaveLength(2);
    // The collected clone's record went with it; a refused clone keeps its own.
    expect(fs.existsSync(checkoutInheritedTagsPath(fresh.checkout))).toBe(false);
    expect(fs.existsSync(checkoutInheritedTagsPath(refused[0]!.checkout))).toBe(true);
  });

  describe('a pass with a proof worker', () => {
    function dirtyClone(threadId: string): string {
      const { checkout } = cloneCheckout(canonicalFixture('repo-a'), threadId, 'repo-a@feat', 'feat');
      fs.writeFileSync(path.join(checkout, 'scratch.txt'), 'uncommitted\n');
      age(checkout);
      state.rows = [closedRow(threadId)];
      return checkout;
    }

    it.each([PROOF_SANDBOX_FAILED, `${PROOF_CRASHED}: request unreadable`])(
      'never caches a proof that was not given (%s): the next pass asks again, where a real refusal would be reused',
      async (reason) => {
        const checkout = dirtyClone(`p1725-retry-${reason.length}`);
        const prove = vi.fn<CheckoutProofs['prove']>(async () => ({ ok: false, reason }));
        const forCheckout = () => prove.mock.calls.filter(([request]) => request.path === checkout).length;
        await runWorktreeCleanupOnce(state.dataDir, { prove, close: vi.fn() });
        expect(forCheckout()).toBe(1);
        await runWorktreeCleanupOnce(state.dataDir, { prove, close: vi.fn() });
        expect(forCheckout()).toBe(2);
      },
    );

    it('reuses a real refusal on the next pass while the clone is unchanged', async () => {
      const checkout = dirtyClone('p1725-reuse');
      const prove = vi.fn<CheckoutProofs['prove']>(async () => ({ ok: false, reason: 'dirty' }));
      const forCheckout = () => prove.mock.calls.filter(([request]) => request.path === checkout).length;
      await runWorktreeCleanupOnce(state.dataDir, { prove, close: vi.fn() });
      await runWorktreeCleanupOnce(state.dataDir, { prove, close: vi.fn() });
      expect(forCheckout()).toBe(1);
    });

    it("takes the pass's prover's refusal, proving nothing any other way, and keeps the clone", async () => {
      const checkout = dirtyClone('p1725-refused');
      proofHarness.requests.length = 0;
      const proofs = { prove: vi.fn(async () => ({ ok: false, reason: 'dirty' })), close: vi.fn() };
      await runWorktreeCleanupOnce(state.dataDir, proofs);
      expect(proofs.prove).toHaveBeenCalledWith(expect.objectContaining({ path: checkout, liveTopic: true }));
      expect(proofHarness.requests).toEqual([]);
      expect(proofs.close).toHaveBeenCalledOnce();
      expect(fs.existsSync(checkout)).toBe(true);
    });

    it('still proves under the lock when the worker said the clone was disposable, so only that proof can delete', async () => {
      const checkout = dirtyClone('p1725-passed');
      const prove = vi
        .fn<CheckoutProofs['prove']>()
        .mockResolvedValueOnce({ ok: true, reason: 'clean-and-pushed' })
        .mockResolvedValue({ ok: false, reason: 'dirty' });
      await runWorktreeCleanupOnce(state.dataDir, { prove, close: vi.fn() });
      expect(prove).toHaveBeenCalledTimes(2);
      expect(fs.existsSync(checkout)).toBe(true);
      expect(state.trashed).toEqual([]);
    });

    it('keeps the checkout, proving nothing on the host, when the sandbox gives no proof', async () => {
      const checkout = dirtyClone('p1725-silent');
      proofHarness.requests.length = 0;
      await runWorktreeCleanupOnce(state.dataDir, {
        prove: async () => ({ ok: false, reason: 'proof-sandbox-failed' }),
        close: vi.fn(),
      });
      expect(proofHarness.requests).toEqual([]);
      expect(fs.existsSync(checkout)).toBe(true);
      expect(state.trashed).toEqual([]);
    });
  });

  it(
    'reclaims a clean pushed clone inside an open topic, one checkout at a time, and refuses what is live (#1400)',
    { timeout: 30_000 },
    async () => {
      const canon = canonicalFixture('repo-a');
      /** An active session that spoke a minute ago: the topic is open to the orphan-topic loop. */
      const openRow = (threadId: string) => ({
        ...row(`s-${threadId}`, threadId, 'active'),
        folder: 'folder-a',
        idle_since: new Date(Date.now() - 60_000).toISOString(),
      });
      const decide = async (checkout: string): Promise<unknown> => {
        const target = (await _discoverWorktreesForTesting(state.dataDir)).find((t) => t.worktreePath === checkout);
        return _cleanupOneForTesting(target!, state.dataDir);
      };

      const refusals: Array<{
        thread: string;
        reason: string;
        arrange: (fixture: { root: string; checkout: string }) => void;
      }> = [
        { thread: 'p1400-busy', reason: 'topic-busy', arrange: () => state.running.add('s-p1400-busy') },
        {
          thread: 'p1400-mounted',
          reason: 'container-mounted',
          arrange: ({ root }) => {
            state.mounts = [root];
          },
        },
        {
          thread: 'p1400-runtime',
          reason: 'runtime-unreadable',
          arrange: () => {
            state.mounts = null;
          },
        },
        {
          // A commit, checkout or index refresh leaves the checkout dir's own mtime old.
          thread: 'p1400-recent',
          reason: 'recent',
          arrange: ({ checkout }) => fs.utimesSync(path.join(checkout, '.git', 'index'), new Date(), new Date()),
        },
        {
          // An ignored file the rescue archives would keep, such as an export or a `.env`.
          thread: 'p1400-ignored',
          reason: 'ignored-files',
          arrange: ({ checkout }) => {
            fs.writeFileSync(path.join(checkout, '.git', 'info', 'exclude'), 'exports/\n');
            fs.mkdirSync(path.join(checkout, 'exports'));
            fs.writeFileSync(path.join(checkout, 'exports', 'q3.csv'), 'a,b\n');
            age(checkout);
          },
        },
        {
          // An ignored project folder is collapsed to one entry, so the build output inside it does not let it go.
          thread: 'p1400-ignored-project',
          reason: 'ignored-files',
          arrange: ({ checkout }) => {
            fs.writeFileSync(path.join(checkout, '.git', 'info', 'exclude'), 'Nested-App/\n');
            for (const dir of ['src', 'dist'])
              fs.mkdirSync(path.join(checkout, 'Nested-App', dir), { recursive: true });
            fs.writeFileSync(path.join(checkout, 'Nested-App', 'src', 'index.ts'), 'export {};\n');
            fs.writeFileSync(path.join(checkout, 'Nested-App', 'dist', 'index.js'), 'export {};\n');
            age(checkout);
          },
        },
        {
          // `status` reads an entry behind skip-worktree as clean, whatever its file now holds.
          thread: 'p1400-skip-worktree',
          reason: 'index-flagged',
          arrange: ({ checkout }) => {
            git(checkout, ['update-index', '--skip-worktree', 'README.md']);
            fs.writeFileSync(path.join(checkout, 'README.md'), 'edited behind the flag\n');
            age(checkout);
          },
        },
        {
          // A Git activity file that cannot be read is never evidence of idleness.
          thread: 'p1400-unreadable-activity',
          reason: 'recent',
          arrange: ({ checkout }) => fs.chmodSync(path.join(checkout, '.git', 'logs'), 0o000),
        },
        {
          thread: 'p1400-transfer',
          reason: 'transfer-referenced',
          arrange: ({ checkout }) => {
            const source = unit('p1400-transfer', 's-p1400-transfer');
            writeTransferTombstone(
              source,
              'repo-a',
              {
                version: 1,
                phase: 'prepared',
                workgroupId: 'wg-a',
                repo: 'repo-a',
                sourceWorkUnitKey: source.key,
                destinationWorkUnitKey: unit('p1400-elsewhere', 's-p1400-elsewhere').key,
                sourcePath: checkout,
                destinationPath: path.join(state.dataDir, 'elsewhere'),
                createdAt: new Date().toISOString(),
              },
              state.dataDir,
            );
          },
        },
      ];
      for (const spec of refusals) {
        const fixture = cloneCheckout(canon, spec.thread, 'repo-a@feat', 'feat');
        state.rows = [openRow(spec.thread)];
        state.running.clear();
        state.mounts = [];
        const before = snapshot(fixture.checkout);
        age(fixture.checkout);
        spec.arrange(fixture);
        try {
          expect(await decide(fixture.checkout), spec.thread).toEqual({ collected: false, reason: spec.reason });
        } finally {
          fs.chmodSync(path.join(fixture.checkout, '.git', 'logs'), 0o755);
        }
        expect(snapshot(fixture.checkout), spec.thread).toEqual(before);
      }

      // An unreadable process table refuses rather than reading as "nobody is in there".
      const blind = cloneCheckout(canon, 'p1400-blind', 'repo-a@feat', 'feat');
      state.rows = [openRow('p1400-blind')];
      const realReaddir = fs.readdirSync;
      const readdir = vi.spyOn(fs, 'readdirSync').mockImplementation(((target: fs.PathLike, options?: unknown) => {
        if (String(target) === '/proc') throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        return (realReaddir as (p: fs.PathLike, o?: unknown) => unknown)(target, options);
      }) as typeof fs.readdirSync);
      try {
        expect(await decide(blind.checkout)).toEqual({ collected: false, reason: 'process-table-unreadable' });
      } finally {
        readdir.mockRestore();
      }
      state.running.clear();
      state.mounts = [];

      // A live process standing in the checkout, as an agent shell or editor would.
      const rooted = cloneCheckout(canon, 'p1400-rooted', 'repo-a@feat', 'feat');
      state.rows = [openRow('p1400-rooted')];
      const sleeper = spawn('sleep', ['30'], { cwd: rooted.checkout, stdio: 'ignore' });
      try {
        expect(await decide(rooted.checkout)).toEqual({ collected: false, reason: 'process-rooted' });
      } finally {
        sleeper.kill();
      }
      expect(fs.existsSync(rooted.checkout)).toBe(true);

      // The proof still decides once nothing live refuses: dirty work is kept in an open topic too. A repeat pass
      // over an unchanged checkout reuses that failure; any Git activity re-proves it.
      const dirty = cloneCheckout(canon, 'p1400-dirty', 'repo-a@feat', 'feat');
      fs.writeFileSync(path.join(dirty.checkout, 'scratch.txt'), 'uncommitted\n');
      age(dirty.checkout);
      state.rows = [openRow('p1400-dirty')];
      expect(await decide(dirty.checkout)).toEqual({ collected: false, reason: 'dirty' });
      const prove = vi.spyOn(disposability, 'proveCheckoutDisposable');
      try {
        expect(await decide(dirty.checkout)).toEqual({ collected: false, reason: 'dirty' });
        expect(prove).not.toHaveBeenCalled();
        const touched = new Date(Date.now() - 20 * 86_400_000);
        fs.utimesSync(path.join(dirty.checkout, '.git', 'HEAD'), touched, touched);
        expect(await decide(dirty.checkout)).toEqual({ collected: false, reason: 'dirty' });
        expect(prove).toHaveBeenCalled();
      } finally {
        prove.mockRestore();
      }

      // The change itself: the topic stays open, its idle clean pushed clone goes to the trash, and the topic dir stays.
      // A regenerable ignored tree and another checkout's transfer tombstone do not hold it.
      const clean = cloneCheckout(canon, 'p1400-clean', 'repo-a@feat', 'feat');
      fs.writeFileSync(path.join(clean.checkout, 'package-lock.json'), '{"lockfileVersion":3}\n');
      git(clean.checkout, ['add', 'package-lock.json']);
      git(clean.checkout, ['commit', '-qm', 'lockfile']);
      git(clean.checkout, ['push', '-q', 'origin', 'HEAD:refs/heads/p1400-clean']);
      fs.writeFileSync(path.join(clean.checkout, '.git', 'info', 'exclude'), 'node_modules/\n');
      fs.mkdirSync(path.join(clean.checkout, 'node_modules', 'left-pad'), { recursive: true });
      fs.writeFileSync(path.join(clean.checkout, 'node_modules', 'left-pad', 'index.js'), '\n');
      const other = unit('p1400-other', 's-p1400-other');
      writeTransferTombstone(
        other,
        'repo-a',
        {
          version: 1,
          phase: 'prepared',
          workgroupId: 'wg-a',
          repo: 'repo-a',
          sourceWorkUnitKey: other.key,
          destinationWorkUnitKey: unit('p1400-elsewhere-2', 's-p1400-elsewhere-2').key,
          sourcePath: path.join(state.dataDir, 'not-this-checkout'),
          destinationPath: path.join(state.dataDir, 'elsewhere-2'),
          createdAt: new Date().toISOString(),
        },
        state.dataDir,
      );
      age(clean.checkout);
      state.rows = [openRow('p1400-clean')];
      state.trashed = [];
      expect(await decide(clean.checkout)).toEqual({ collected: true, reason: 'clean-and-pushed' });
      expect(fs.existsSync(clean.checkout)).toBe(false);
      expect(fs.existsSync(clean.topicDir)).toBe(true);
      expect(state.trashed).toHaveLength(1);
      expect(path.dirname(state.trashed[0]!)).toBe(path.join(state.dataDir, '.gc-quarantine'));
    },
  );

  it('the quarantined copy of an open-topic clone is re-proved for ignored files before the trash', async () => {
    const canon = canonicalFixture('repo-a');
    const fixture = cloneCheckout(canon, 'p1400-late-ignored', 'repo-a@feat', 'feat');
    fs.writeFileSync(path.join(fixture.checkout, '.git', 'info', 'exclude'), 'exports/\n');
    age(fixture.checkout);
    state.rows = [
      {
        ...row('s-p1400-late-ignored', 'p1400-late-ignored', 'active'),
        folder: 'folder-a',
        idle_since: new Date().toISOString(),
      },
    ];
    const realRename = fs.renameSync.bind(fs);
    const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce((from, to) => {
      realRename(from, to);
      fs.mkdirSync(path.join(String(to), 'exports'));
      fs.writeFileSync(path.join(String(to), 'exports', 'late.csv'), 'a,b\n');
    });
    try {
      const target = (await _discoverWorktreesForTesting(state.dataDir)).find(
        (t) => t.worktreePath === fixture.checkout,
      );
      expect(await _cleanupOneForTesting(target!, state.dataDir)).toEqual({
        collected: false,
        reason: 'aborted-ignored-files',
      });
    } finally {
      rename.mockRestore();
    }
    expect(fs.readFileSync(path.join(fixture.checkout, 'exports', 'late.csv'), 'utf8')).toBe('a,b\n');
    expect(state.trashed).toEqual([]);
  });

  it(
    'lets build output go with an open-topic clone, and keeps refusing other ignored entries',
    { timeout: 90_000 },
    async () => {
      const canon = canonicalFixture('repo-a');
      const cases: Array<{
        exclude: string;
        files?: string[];
        reason: string;
        repository?: string;
        bareRepository?: string;
        committed?: string;
        tracked?: Record<string, string>;
        contents?: Record<string, string>;
        symlink?: string;
        links?: Record<string, string>;
        trackedLink?: [string, string];
        unreadable?: string;
      }> = [
        {
          exclude: 'allure-results/',
          files: [
            'allure-results/0b6a3c3e-1d2f-4a5b-8c9d-0e1f2a3b4c5d-result.json',
            'allure-results/7f3e2d1c-0b9a-4876-9543-210fedcba987-container.json',
            'allure-results/0b6a3c3e-1d2f-4a5b-8c9d-0e1f2a3b4c5d-attachment.png',
          ],
          reason: 'clean-and-pushed',
        },
        {
          exclude: '.pytest_cache/',
          files: ['.pytest_cache/v/cache/lastfailed', '.pytest_cache/.gitignore', '.pytest_cache/CACHEDIR.TAG'],
          reason: 'clean-and-pushed',
        },
        { exclude: '.ruff_cache/', files: ['.ruff_cache/0.6.0/12345678901234567890'], reason: 'clean-and-pushed' },
        {
          exclude: '.pytest_cache/',
          committed: 'tests/test_orders.py',
          files: ['tests/.pytest_cache/v/cache/nodeids'],
          reason: 'clean-and-pushed',
        },
        { exclude: '.ruff_cache/', files: ['.tools/.ruff_cache/index'], reason: 'ignored-files' },
        { exclude: 'allure-results', files: ['allure-results'], reason: 'ignored-files' },
        { exclude: 'allure-results/*', files: ['allure-results/run-result.json'], reason: 'ignored-files' },
        {
          exclude: 'allure-results/',
          files: ['allure-results/0b6a3c3e-1d2f-4a5b-8c9d-0e1f2a3b4c5d-result.json'],
          links: {
            'allure-results/7f3e2d1c-0b9a-4876-9543-210fedcba987-result.json':
              '0b6a3c3e-1d2f-4a5b-8c9d-0e1f2a3b4c5d-result.json',
          },
          reason: 'unlisted-output-file',
        },
        {
          exclude: '.pytest_cache/',
          files: ['.pytest_cache/CACHEDIR.TAG', '.pytest_cache/v/cache/nodeids'],
          unreadable: '.pytest_cache/v',
          reason: 'unlisted-output-file',
        },
        {
          exclude: '.pytest_cache/',
          files: ['.pytest_cache/v/clone/notes.md'],
          repository: '.pytest_cache/v/clone',
          reason: 'unlisted-output-file',
        },
        {
          exclude: '.ruff_cache/',
          files: ['.ruff_cache/index'],
          bareRepository: '.ruff_cache/b.git',
          reason: 'unlisted-output-file',
        },
        {
          exclude: '.ruff_cache/',
          files: ['.ruff_cache/w/HEAD', '.ruff_cache/w/commondir'],
          reason: 'unlisted-output-file',
        },
        {
          exclude: '.ruff_cache/',
          files: ['.ruff_cache/r/HEAD', '.ruff_cache/r/refs/heads/main'],
          reason: 'unlisted-output-file',
        },
        {
          exclude: '.ruff_cache/',
          files: ['.ruff_cache/shared/objects/ab/cdef01', '.ruff_cache/shared/refs/heads/main'],
          reason: 'unlisted-output-file',
        },
        { exclude: '.pytest_cache/', files: ['.pytest_cache/v/backup.bundle'], reason: 'unlisted-output-file' },
        { exclude: '.ruff_cache/', files: ['.ruff_cache/backup'], reason: 'unlisted-output-file' },
        { exclude: '.ruff_cache/', files: ['.ruff_cache/ab/cdef0123456789'], reason: 'unlisted-output-file' },
        { exclude: 'allure-results/', files: ['allure-results/run-result.json'], reason: 'unlisted-output-file' },
        {
          exclude: 'allure-results/',
          files: ['allure-results/0b6a3c3e-1d2f-4a5b-8c9d-0e1f2a3b4c5d-attachment.bundle'],
          reason: 'unlisted-output-file',
        },
        {
          exclude: 'allure-results/',
          files: ['allure-results/0b6a3c3e-1d2f-4a5b-8c9d-0e1f2a3b4c5d-attachment.pack'],
          reason: 'unlisted-output-file',
        },
        {
          exclude: 'allure-results/',
          files: ['allure-results/0b6a3c3e-1d2f-4a5b-8c9d-0e1f2a3b4c5d-attachment.idx'],
          reason: 'unlisted-output-file',
        },
        {
          exclude: 'allure-results/',
          files: ['allure-results/0b6a3c3e-1d2f-4a5b-8c9d-0e1f2a3b4c5d-ATTACHMENT.csv'],
          reason: 'unlisted-output-file',
        },
        {
          exclude: 'allure-results/',
          files: ['allure-results/0b6a3c3e-1d2f-4a5b-8c9d-0e1f2a3b4c5d-Result.json'],
          reason: 'unlisted-output-file',
        },
        { exclude: '.pytest_cache/', files: ['.pytest_cache/v/cache/export.csv'], reason: 'unlisted-output-file' },
        {
          exclude: '.pytest_cache/',
          committed: '.turbo/keep.txt',
          files: ['.turbo/.pytest_cache/v/clone/notes.md'],
          repository: '.turbo/.pytest_cache/v/clone',
          reason: 'ignored-files',
        },
        {
          exclude: '.pytest_cache/nested/.pytest_cache/',
          committed: '.pytest_cache/nested/keep.txt',
          files: ['.pytest_cache/nested/.pytest_cache/v/cache/lastfailed'],
          reason: 'ignored-files',
        },
        {
          exclude: 'dist/',
          tracked: { 'package.json': '{}' },
          files: ['dist/HEAD/index.js', 'dist/objects/index.js'],
          reason: 'clean-and-pushed',
        },
        {
          exclude: '',
          contents: { '.pytest_cache/.gitignore': '# Created by pytest automatically.\n*\n' },
          files: ['.pytest_cache/v/cache/lastfailed'],
          reason: 'ignored-files',
        },
        { exclude: '.turbo/', files: ['.turbo/cache/a1b2.tar.zst'], reason: 'clean-and-pushed' },
        {
          exclude: '',
          contents: { 'exports/.gitignore': '*\n' },
          files: ['exports/customers.csv'],
          reason: 'ignored-files',
        },
        {
          exclude: '*.tsbuildinfo',
          files: ['tsconfig.tsbuildinfo', 'tsconfig.build.tsbuildinfo'],
          reason: 'clean-and-pushed',
        },
        { exclude: 'node_modules/', files: ['node_modules/left-pad/index.js'], reason: 'ignored-files' },
        {
          exclude: 'node_modules/',
          tracked: { 'package-lock.json': '{"lockfileVersion":3}' },
          files: ['node_modules/left-pad/index.js'],
          reason: 'clean-and-pushed',
        },
        {
          exclude: 'node_modules/',
          tracked: {
            'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
            'pnpm-lock.yaml':
              "lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n\n  packages/web:\n    dependencies:\n      left-pad:\n        specifier: ^1.3.0\n        version: 1.3.0\n\npackages:\n\n  left-pad@1.3.0:\n    resolution: {integrity: sha512-pad}\n",
            'packages/web/package.json': '{}',
            'packages/api/package.json': '{}',
          },
          files: ['packages/web/node_modules/left-pad/index.js'],
          reason: 'clean-and-pushed',
        },
        {
          exclude: 'node_modules/',
          tracked: {
            'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
            'pnpm-lock.yaml':
              "lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n\n  packages/web:\n    dependencies:\n      left-pad:\n        specifier: ^1.3.0\n        version: 1.3.0\n\npackages:\n\n  left-pad@1.3.0:\n    resolution: {integrity: sha512-pad}\n",
            'packages/web/package.json': '{}',
            'packages/api/package.json': '{}',
          },
          files: ['packages/api/node_modules/left-pad/index.js'],
          reason: 'ignored-files',
        },
        {
          exclude: 'node_modules',
          tracked: { 'package-lock.json': '{"lockfileVersion":3}' },
          symlink: 'node_modules',
          reason: 'ignored-files',
        },
        { exclude: '.env', files: ['.env'], reason: 'ignored-files' },
        {
          exclude: '.turbo/.env',
          files: ['.turbo/.env'],
          committed: '.turbo/keep.txt',
          reason: 'ignored-files',
        },
        {
          exclude: 'dist/',
          tracked: { '.secrets/package.json': '{}' },
          files: ['.secrets/dist/index.js'],
          reason: 'ignored-files',
        },
        {
          exclude: 'dbt_packages/',
          tracked: { 'dbt_project.yml': 'name: shop\n' },
          files: ['dbt_packages/dbt_utils/dbt_project.yml', 'dbt_packages/dbt_utils/macros/star.sql'],
          reason: 'ignored-files',
        },
        {
          exclude: 'target/',
          tracked: { 'dbt_project.yml': 'name: shop\n' },
          files: ['target/manifest.json', 'target/compiled/shop/orders.sql'],
          reason: 'ignored-files',
        },
        {
          exclude: 'logs/',
          tracked: { 'dbt_project.yml': 'name: shop\n' },
          files: ['logs/dbt.log'],
          reason: 'clean-and-pushed',
        },
        {
          exclude: 'logs/',
          tracked: { 'dbt_project.yml': 'name: shop\n' },
          files: ['logs/dbt.log', 'logs/run_results.json'],
          reason: 'unlisted-output-file',
        },
        {
          exclude: 'dist/',
          tracked: { 'package.json': '{}' },
          files: ['dist/index.js', 'dist/index.js.map'],
          reason: 'clean-and-pushed',
        },
        {
          exclude: 'dist/',
          tracked: { 'packages/web/package.json': '{}' },
          files: ['packages/web/dist/index.js'],
          reason: 'clean-and-pushed',
        },
        {
          exclude: 'dist/',
          tracked: { 'package.json': '{}' },
          files: [
            'dist/index.js',
            'dist/index.css',
            'dist/index.css.map',
            'dist/types/index.d.ts',
            'dist/types/index.d.ts.map',
          ],
          reason: 'clean-and-pushed',
        },
        {
          exclude: 'dist/',
          tracked: { 'package.json': '{}' },
          files: ['dist/index.js', 'dist/index.html'],
          reason: 'unlisted-output-file',
        },
        {
          exclude: 'dist/',
          tracked: { 'package.json': '{}' },
          files: ['dist/index.js', 'dist/level.map'],
          reason: 'unlisted-output-file',
        },
        {
          exclude: 'dist/',
          tracked: { 'package.json': '{}' },
          files: ['dist/index.js', 'dist/fonts/custom.ttf'],
          reason: 'unlisted-output-file',
        },
        {
          exclude: 'dist/',
          tracked: { 'package.json': '{}' },
          files: ['dist/index.js', 'dist/fonts/custom.woff2'],
          reason: 'unlisted-output-file',
        },
        {
          exclude: 'dist/',
          tracked: { 'package.json': '{}' },
          files: ['dist/index.js', 'dist/engine.wasm'],
          reason: 'unlisted-output-file',
        },
        {
          exclude: 'logs/',
          tracked: { 'dbt_project.yml': 'name: shop\n' },
          files: ['logs/dbt.log', 'logs/access.log'],
          reason: 'unlisted-output-file',
        },
        {
          exclude: 'logs/',
          tracked: { 'dbt_project.yml': 'name: shop\n' },
          files: ['logs/dbt.log', 'logs/dbt.log.1'],
          reason: 'clean-and-pushed',
        },
        {
          exclude: 'dist/',
          tracked: { 'package.json': '{}' },
          files: ['dist/index.js', 'dist/logo.svg'],
          reason: 'unlisted-output-file',
        },
        {
          exclude: 'dist/',
          tracked: { 'package.json': '{}' },
          files: ['dist/index.js', 'dist/README'],
          reason: 'unlisted-output-file',
        },
        {
          exclude: 'dist/',
          tracked: { 'package.json': '{}' },
          files: ['dist/index.js', 'dist/.env.js'],
          reason: 'unlisted-output-file',
        },
        {
          exclude: 'dist/',
          tracked: { 'package.json': '{}' },
          files: ['dist/index.js', 'dist/deploy.pem'],
          reason: 'unlisted-output-file',
        },
        {
          exclude: 'dist/',
          tracked: { 'package.json': '{}' },
          files: ['dist/index.js', 'dist/customers.csv.gz'],
          reason: 'unlisted-output-file',
        },
        {
          exclude: 'dist/',
          tracked: { 'package.json': '{}' },
          files: ['dist/index.js', 'dist/client.crt'],
          reason: 'unlisted-output-file',
        },
        {
          exclude: 'dist/',
          tracked: { 'package.json': '{}' },
          files: ['dist/index.js', 'dist/backup.rar'],
          reason: 'unlisted-output-file',
        },
        {
          exclude: 'dist/',
          tracked: { 'package.json': '{}' },
          files: ['dist/index.js', 'dist/backup.tbz2'],
          reason: 'unlisted-output-file',
        },
        {
          exclude: 'dist/',
          tracked: { 'package.json': '{}' },
          files: ['dist/index.js', 'dist/backup.tar.Z'],
          reason: 'unlisted-output-file',
        },
        {
          exclude: 'dist/',
          tracked: { 'package.json': '{}' },
          files: ['dist/index.js', 'dist/customers.xlsm'],
          reason: 'unlisted-output-file',
        },
        {
          exclude: 'dist/',
          tracked: { 'package.json': '{}' },
          files: ['dist/index.js', 'dist/customers.ods'],
          reason: 'unlisted-output-file',
        },
        {
          exclude: 'dist/',
          tracked: { 'package.json': '{}' },
          files: ['dist/index.js', 'dist/service-signing-key.p8'],
          reason: 'unlisted-output-file',
        },
        {
          exclude: 'dist/',
          tracked: { 'package.json': '{}' },
          files: ['dist/index.js', 'dist/client.ppk'],
          reason: 'unlisted-output-file',
        },
        {
          exclude: 'dist/',
          tracked: { 'package.json': '{}' },
          files: ['dist/index.js', 'dist/customers.csv.gz.xz'],
          reason: 'unlisted-output-file',
        },
        {
          exclude: 'dist/',
          tracked: { 'package.json': '{}' },
          files: ['dist/index.js', 'dist/.aws/credentials'],
          reason: 'unlisted-output-file',
        },
        {
          exclude: 'dist/',
          tracked: { 'package.json': '{}' },
          files: ['dist/index.js', 'dist/orders.parquet/part-00000'],
          reason: 'unlisted-output-file',
        },
        {
          exclude: 'dist/',
          tracked: { 'package.json': '{}' },
          files: ['dist/index.js', 'dist/payload.js'],
          links: { 'dist/report.js': 'payload.js' },
          reason: 'unlisted-output-file',
        },
        {
          exclude: 'dist/',
          tracked: { 'package.json': '{}' },
          files: ['dist/index.js'],
          links: { 'dist/latest.js': '../../exports/customers.js' },
          reason: 'unlisted-output-file',
        },
        {
          exclude: 'dist/',
          trackedLink: ['package.json', 'missing/package.json'],
          files: ['dist/index.js'],
          reason: 'ignored-files',
        },
        {
          exclude: 'dist/',
          tracked: { 'package.json': '{}' },
          files: ['dist/site/index.js'],
          repository: 'dist/site',
          reason: 'unlisted-output-file',
        },
        {
          exclude: 'dist/',
          tracked: { 'package.json': '{}' },
          files: ['dist/index.js'],
          bareRepository: 'dist/b.git',
          reason: 'unlisted-output-file',
        },
        { exclude: 'dist/', files: ['dist/index.js'], reason: 'ignored-files' },
        { exclude: '.venv/', files: ['.venv/lib/site.py'], reason: 'ignored-files' },
        { exclude: 'deployment_packages/', files: ['deployment_packages/bundle.zip'], reason: 'ignored-files' },
        { exclude: '.gitnexus/', files: ['.gitnexus/index.db'], reason: 'ignored-files' },
        { exclude: '.expo/', files: ['.expo/settings.json'], reason: 'ignored-files' },
        { exclude: 'logs/', files: ['logs/run.log'], reason: 'ignored-files' },
        { exclude: '*.csv', files: ['report.tsbuildinfo.csv'], reason: 'ignored-files' },
        { exclude: 'cache.tsbuildinfo/', files: ['cache.tsbuildinfo/data.json'], reason: 'ignored-files' },
        {
          exclude: 'Nested-App/',
          files: ['Nested-App/src/index.ts', 'Nested-App/dist/index.js'],
          reason: 'ignored-files',
        },
        // A listed name that is a file, not the output directory.
        { exclude: 'dist', tracked: { 'package.json': '{}' }, files: ['dist'], reason: 'ignored-files' },
        // Git collapses a directory that is not ignored when everything in it is.
        { exclude: '*.js', tracked: { 'package.json': '{}' }, files: ['dist/index.js'], reason: 'ignored-files' },
        // `check-ignore dist/` matches these; the directory itself is not ignored.
        { exclude: '*/*', tracked: { 'package.json': '{}' }, files: ['dist/index.js'], reason: 'ignored-files' },
        { exclude: 'dist/*', tracked: { 'package.json': '{}' }, files: ['dist/index.js'], reason: 'ignored-files' },
        {
          exclude: '*\n!dist\n!package.json',
          tracked: { 'package.json': '{}' },
          files: ['dist/index.js'],
          reason: 'ignored-files',
        },
        // A `:` directory name is pathspec magic to check-ignore: `:/dist` means the top-level one.
        {
          exclude: '*.js\n/dist',
          tracked: { ':/package.json': '{}' },
          files: [':/dist/index.js'],
          reason: 'ignored-files',
        },
        // Git still lists the directory; only the walk sees that part of it cannot be read.
        {
          exclude: 'dist/',
          tracked: { 'package.json': '{}' },
          files: ['dist/index.js', 'dist/sub/a.js'],
          unreadable: 'dist/sub',
          reason: 'unlisted-output-file',
        },
      ];
      const verdicts: string[] = [];
      for (const [index, testCase] of cases.entries()) {
        verdicts.push(
          await (async () => {
            const {
              exclude,
              files = [],
              repository,
              bareRepository,
              committed,
              tracked,
              contents,
              symlink,
              links,
              trackedLink,
              unreadable,
            } = testCase;
            const { checkout } = cloneCheckout(canon, `p1404-ignorable-${index}`, 'repo-a@feat', 'feat');
            fs.writeFileSync(path.join(checkout, '.git', 'info', 'exclude'), `${exclude}\n`);
            if (tracked) {
              for (const [file, content] of Object.entries(tracked)) {
                fs.mkdirSync(path.dirname(path.join(checkout, file)), { recursive: true });
                fs.writeFileSync(path.join(checkout, file), content);
              }
              git(checkout, ['add', '--', ...Object.keys(tracked).map((file) => `./${file}`)]);
              git(checkout, ['commit', '-qm', 'manifests']);
              git(checkout, ['push', '-q', 'origin', `HEAD:refs/heads/p1404-ignorable-${index}`]);
            }
            if (trackedLink) {
              fs.symlinkSync(trackedLink[1], path.join(checkout, trackedLink[0]));
              git(checkout, ['add', '--', `./${trackedLink[0]}`]);
              git(checkout, ['commit', '-qm', 'linked manifest']);
              git(checkout, ['push', '-q', 'origin', `HEAD:refs/heads/p1404-ignorable-${index}`]);
            }
            for (const [file, content] of Object.entries(contents ?? {})) {
              fs.mkdirSync(path.dirname(path.join(checkout, file)), { recursive: true });
              fs.writeFileSync(path.join(checkout, file), content);
            }
            for (const [link, target] of Object.entries(links ?? {})) {
              fs.mkdirSync(path.dirname(path.join(checkout, link)), { recursive: true });
              fs.symlinkSync(target, path.join(checkout, link));
            }
            if (symlink) {
              fs.mkdirSync(path.join(state.dataDir, 'shared-modules', 'left-pad'), { recursive: true });
              fs.symlinkSync(path.join(state.dataDir, 'shared-modules'), path.join(checkout, symlink));
            }
            if (committed) {
              fs.mkdirSync(path.dirname(path.join(checkout, committed)), { recursive: true });
              fs.writeFileSync(path.join(checkout, committed), 'tracked\n');
              git(checkout, ['add', '--', `./${committed}`]);
              git(checkout, ['commit', '-qm', 'tracked']);
              git(checkout, ['push', '-q', 'origin', `HEAD:refs/heads/p1404-ignorable-${index}`]);
            }
            for (const file of files) {
              fs.mkdirSync(path.dirname(path.join(checkout, file)), { recursive: true });
              fs.writeFileSync(path.join(checkout, file), 'output\n');
            }
            if (bareRepository) git(checkout, ['init', '-q', '--bare', bareRepository]);
            if (repository) {
              git(path.join(checkout, repository), ['init', '-q']);
              git(path.join(checkout, repository), ['add', '.']);
              git(path.join(checkout, repository), ['commit', '-qm', 'only copy']);
            }
            age(checkout);
            if (unreadable) fs.chmodSync(path.join(checkout, unreadable), 0o000);
            try {
              return (
                await disposability.proveCheckoutDisposable({
                  path: checkout,
                  shape: 'clone',
                  inheritedTagsRecord: checkoutInheritedTagsPath(checkout),
                  liveTopic: true,
                })
              ).reason;
            } finally {
              if (unreadable) fs.chmodSync(path.join(checkout, unreadable), 0o755);
            }
          })(),
        );
      }
      expect(verdicts).toEqual(cases.map((entry) => entry.reason));
    },
  );

  it(
    'collects an open-topic clone whose ignored output, across trees, is over the old main-thread budget: every proof gets the worker budget',
    { timeout: 120_000 },
    async () => {
      const canon = canonicalFixture('repo-a');
      const fixture = cloneCheckout(canon, 'p-output-large', 'repo-a@feat', 'feat');
      for (const manifest of ['package.json', 'packages/web/package.json']) {
        fs.mkdirSync(path.dirname(path.join(fixture.checkout, manifest)), { recursive: true });
        fs.writeFileSync(path.join(fixture.checkout, manifest), '{}');
      }
      git(fixture.checkout, ['add', 'package.json', 'packages/web/package.json']);
      git(fixture.checkout, ['commit', '-qm', 'manifests']);
      git(fixture.checkout, ['push', '-q', 'origin', 'HEAD:refs/heads/p-output-large']);
      fs.writeFileSync(path.join(fixture.checkout, '.git', 'info', 'exclude'), 'dist/\n');
      // Each tree is under the main thread's limit; together they are over it.
      for (const [tree, extension] of [
        ['dist', '.js'],
        ['packages/web/dist', '.mjs'],
      ]) {
        fs.mkdirSync(path.join(fixture.checkout, tree), { recursive: true });
        for (let i = 0; i <= OLD_MAIN_THREAD_ENTRIES / 2; i++) {
          fs.writeFileSync(path.join(fixture.checkout, tree, `${i}${extension}`), '');
        }
      }
      age(fixture.checkout);
      state.rows = [
        {
          ...row('s-p-output-large', 'p-output-large', 'active'),
          folder: 'folder-a',
          idle_since: new Date().toISOString(),
        },
      ];
      const target = (await _discoverWorktreesForTesting(state.dataDir)).find(
        (t) => t.worktreePath === fixture.checkout,
      );
      const proofs = openCheckoutProofs();
      try {
        expect(await _cleanupOneForTesting(target!, state.dataDir, proofs)).toEqual({
          collected: true,
          reason: 'clean-and-pushed',
        });
      } finally {
        proofs.close();
      }
      expect(state.trashed).toHaveLength(1);
      expect(fs.existsSync(fixture.checkout)).toBe(false);
    },
  );

  it('refuses ignored output holding a name that is not valid UTF-8, which the walk would read as its lookalike', async () => {
    const canon = canonicalFixture('repo-a');
    const { checkout } = cloneCheckout(canon, 'p-invalid-utf8-walk', 'repo-a@feat', 'feat');
    fs.writeFileSync(path.join(checkout, 'package.json'), '{}');
    git(checkout, ['add', 'package.json']);
    git(checkout, ['commit', '-qm', 'manifest']);
    git(checkout, ['push', '-q', 'origin', 'HEAD:refs/heads/p-invalid-utf8-walk']);
    fs.writeFileSync(path.join(checkout, '.git', 'info', 'exclude'), 'dist/\n');
    const invalid = Buffer.concat([Buffer.from(`${checkout}/dist/out`), Buffer.from([0xff])]);
    fs.mkdirSync(invalid, { recursive: true });
    fs.writeFileSync(Buffer.concat([invalid, Buffer.from('/customers.csv')]), 'a,b\n');
    const lookalike = path.join(checkout, 'dist', `out${String.fromCharCode(0xfffd)}`);
    fs.mkdirSync(lookalike);
    fs.writeFileSync(path.join(lookalike, 'index.js'), 'output\n');
    age(checkout);

    expect(
      (
        await disposability.proveCheckoutDisposable({
          path: checkout,
          shape: 'clone',
          inheritedTagsRecord: checkoutInheritedTagsPath(checkout),
          liveTopic: true,
        })
      ).reason,
    ).toBe('unlisted-output-file');
  });

  it('refuses an ignored path whose name is not valid UTF-8, which could stand for another directory', async () => {
    const canon = canonicalFixture('repo-a');
    const { checkout } = cloneCheckout(canon, 'p-invalid-utf8', 'repo-a@feat', 'feat');
    const invalid = Buffer.concat([Buffer.from(`${checkout}/out`), Buffer.from([0xff])]);
    const lookalike = path.join(checkout, `out${String.fromCharCode(0xfffd)}`);
    for (const dir of [invalid, Buffer.from(lookalike)]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(Buffer.concat([dir, Buffer.from('/package.json')]), '{}');
    }
    git(checkout, ['add', '-A']);
    git(checkout, ['commit', '-qm', 'two packages']);
    git(checkout, ['push', '-q', 'origin', 'HEAD:refs/heads/p-invalid-utf8']);
    fs.writeFileSync(path.join(checkout, '.git', 'info', 'exclude'), 'dist/\n');
    fs.mkdirSync(Buffer.concat([invalid, Buffer.from('/dist')]));
    fs.writeFileSync(Buffer.concat([invalid, Buffer.from('/dist/customers.csv')]), 'a,b\n');
    fs.mkdirSync(path.join(lookalike, 'dist'));
    fs.writeFileSync(path.join(lookalike, 'dist', 'index.js'), 'output\n');
    age(checkout);

    expect(
      (
        await disposability.proveCheckoutDisposable({
          path: checkout,
          shape: 'clone',
          inheritedTagsRecord: checkoutInheritedTagsPath(checkout),
          liveTopic: true,
        })
      ).reason,
    ).toBe('ignored-files');
  });

  it('never runs a filter an embedded repository configures while proving a clone in an open topic', async () => {
    const canon = canonicalFixture('repo-a');
    const fixture = cloneCheckout(canon, 'p1400-submodule-filter', 'repo-a@feat', 'feat');
    const marker = path.join(state.dataDir, 'filter-ran');
    const nested = path.join(fixture.checkout, 'sub');
    fs.mkdirSync(nested);
    git(nested, ['init', '-q']);
    fs.writeFileSync(path.join(nested, '.gitattributes'), '* filter=planted\n');
    fs.writeFileSync(path.join(nested, 'a.txt'), 'a\n');
    git(nested, ['add', '-A']);
    git(nested, ['commit', '-q', '-m', 'nested']);
    git(nested, ['config', 'filter.planted.clean', `touch ${marker}; cat`]);
    git(fixture.checkout, ['add', 'sub']);
    git(fixture.checkout, ['commit', '-q', '-m', 'embed']);
    // Stat-dirty, so any status that recursed into the nested repository would have to re-hash it.
    const stale = new Date(Date.now() - 400 * 86_400_000);
    fs.utimesSync(path.join(nested, 'a.txt'), stale, stale);
    age(fixture.checkout);
    state.rows = [
      {
        ...row('s-p1400-submodule-filter', 'p1400-submodule-filter', 'active'),
        folder: 'folder-a',
        idle_since: new Date().toISOString(),
      },
    ];

    const target = (await _discoverWorktreesForTesting(state.dataDir)).find((t) => t.worktreePath === fixture.checkout);
    expect(await _cleanupOneForTesting(target!, state.dataDir)).toEqual({ collected: false, reason: 'submodule' });
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('previews the clone decisions without moving or trashing anything', async () => {
    const canon = canonicalFixture('repo-a');
    const clean = cloneCheckout(canon, 'p1400-preview-clean', 'repo-a@feat', 'feat');
    const busy = cloneCheckout(canon, 'p1400-preview-busy', 'repo-a@feat', 'feat');
    const now = new Date().toISOString();
    state.rows = ['p1400-preview-clean', 'p1400-preview-busy'].map((thread) => ({
      ...row(`s-${thread}`, thread, 'active'),
      folder: 'folder-a',
      idle_since: now,
    }));
    state.running.add('s-p1400-preview-busy');
    const before = [snapshot(clean.checkout), snapshot(busy.checkout)];

    const preview = await previewCloneCheckoutCleanup(state.dataDir);

    expect(preview).toMatchObject({ examined: 2, refusals: { 'topic-busy': 1 } });
    expect(preview!.collectable.map((entry) => entry.path)).toEqual([clean.checkout]);
    expect(preview!.collectable[0]!.bytes).toBeGreaterThan(0);
    expect([snapshot(clean.checkout), snapshot(busy.checkout)]).toEqual(before);
    expect(state.trashed).toEqual([]);
    expect(fs.existsSync(path.join(state.dataDir, '.gc-quarantine'))).toBe(false);
  });

  it('the storage GC report sizes the topics it skips, by reason', async () => {
    const canon = canonicalFixture('repo-a');
    const open = cloneCheckout(canon, 'p1400-skip-open', 'repo-a@feat', 'feat');
    const dirty = cloneCheckout(canon, 'p1400-skip-dirty', 'repo-a@feat', 'feat');
    fs.writeFileSync(path.join(dirty.checkout, 'scratch.txt'), 'x'.repeat(4096));
    age(dirty.checkout);
    state.rows = [
      {
        ...row('s-p1400-skip-open', 'p1400-skip-open', 'active'),
        folder: 'folder-a',
        idle_since: new Date().toISOString(),
      },
      closedRow('p1400-skip-dirty'),
    ];
    const groupsDir = path.join(state.dataDir, 'groups');
    fs.mkdirSync(groupsDir, { recursive: true });
    const report = await runStorageGcOnce(state.dataDir, groupsDir);
    expect(find(report, open.topicDir)).toMatchObject({ collect: false, reason: 'topic-open' });
    expect(find(report, dirty.topicDir)).toMatchObject({ collect: false, reason: 'dirty' });
    expect(report.topicSkipBytes['topic-open']).toBe(find(report, open.topicDir)!.bytes);
    expect(report.topicSkipBytes['topic-open']).toBeGreaterThan(0);
    expect(report.topicSkipBytes.dirty).toBeGreaterThan(4096);
    expect(report.unmeasuredSkips).toBe(0);
  });

  it('sizes skipped topics only after the apply loop has trashed its collections', async () => {
    const canon = canonicalFixture('repo-a');
    const open = cloneCheckout(canon, 'p1400-size-open', 'repo-a@feat', 'feat');
    const closed = cloneCheckout(canon, 'p1400-size-closed', 'repo-a@feat', 'feat');
    age(closed.checkout);
    state.rows = [
      {
        ...row('s-p1400-size-open', 'p1400-size-open', 'active'),
        folder: 'folder-a',
        idle_since: new Date().toISOString(),
      },
      closedRow('p1400-size-closed'),
    ];
    const grown = 64 * 1024;
    state.afterTrash = () => fs.writeFileSync(path.join(open.topicDir, 'grown.bin'), Buffer.alloc(grown));
    process.env.NANOCLAW_STORAGE_GC = 'apply';
    const groupsDir = path.join(state.dataDir, 'groups');
    fs.mkdirSync(groupsDir, { recursive: true });

    const report = await runStorageGcOnce(state.dataDir, groupsDir);

    expect(state.trashed).toContain(closed.topicDir);
    expect(find(report, open.topicDir)).toMatchObject({ collect: false, reason: 'topic-open' });
    expect(report.topicSkipBytes['topic-open']).toBeGreaterThan(grown);
  });

  /** Every path under `dir` with its type and bytes: what "restored byte for byte" compares. */
  function treeDigest(dir: string): Record<string, string> {
    const digest: Record<string, string> = {};
    const walk = (current: string): void => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const full = path.join(current, entry.name);
        const relative = path.relative(dir, full);
        if (entry.isSymbolicLink()) {
          digest[relative] = `link:${fs.readlinkSync(full)}`;
        } else if (entry.isDirectory()) {
          digest[relative] = 'dir';
          walk(full);
        } else {
          digest[relative] = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        }
      }
    };
    walk(dir);
    return digest;
  }

  /** An active session idle past the reclaim floor: the path finalizeIdleCollection quarantines. */
  function idleRow(threadId: string) {
    return { ...row(`s-${threadId}`, threadId, 'active'), folder: 'folder-a', idle_since: OLD.toISOString() };
  }

  /**
   * Runs one apply pass with `afterQuarantine` hooked onto the quarantine
   * rename, the first rename of the pass. A mount of the topic's worktrees
   * root appearing there is the late activity finalizeIdleCollection
   * re-checks before anything is trashed, so the pass must roll back.
   */
  async function runWithLateActivity(
    worktreesRoot: string | null,
    afterQuarantine: (quarantinePath: string) => void = () => {},
  ): Promise<{ report: GcReport; quarantinePath: string }> {
    const realRename = fs.renameSync.bind(fs);
    let quarantinePath = '';
    const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce((from, to) => {
      realRename(from, to);
      quarantinePath = String(to);
      if (worktreesRoot) state.mounts = [worktreesRoot];
      afterQuarantine(quarantinePath);
    });
    process.env.NANOCLAW_STORAGE_GC = 'apply';
    const groupsDir = path.join(state.dataDir, 'groups');
    fs.mkdirSync(groupsDir, { recursive: true });
    try {
      return { report: await runStorageGcOnce(state.dataDir, groupsDir), quarantinePath };
    } finally {
      rename.mockRestore();
    }
  }

  it('an idle topic rolled back by late activity gets every checkout back, branch clones included', async () => {
    const canon = canonicalFixture('repo-a');
    const primary = cloneCheckout(canon, 'rollback-all', 'repo-a', 'nc-topic');
    const branchClone = cloneCheckout(canon, 'rollback-all', 'repo-a@feat', 'feat');
    age(branchClone.checkout);
    const before = { primary: treeDigest(primary.checkout), branchClone: treeDigest(branchClone.checkout) };
    state.rows = [idleRow('rollback-all')];

    const { report, quarantinePath } = await runWithLateActivity(primary.root);

    expect(path.dirname(quarantinePath)).toBe(path.join(state.dataDir, '.gc-quarantine'));
    expect(find(report, primary.topicDir)).toMatchObject({ collect: false, reason: 'aborted-late-activity' });
    expect(fs.readdirSync(primary.root).sort()).toEqual(['repo-a', 'repo-a@feat']);
    expect(treeDigest(primary.checkout)).toEqual(before.primary);
    expect(treeDigest(branchClone.checkout)).toEqual(before.branchClone);
    // Nothing is left in quarantine and no marker survives, in either place.
    expect(fs.readdirSync(path.join(state.dataDir, '.gc-quarantine'))).toEqual([]);
    expect(fs.readdirSync(primary.topicDir)).toEqual(['worktrees']);
    expect(state.trashed).toEqual([]);
  });

  it('an inbound.db that first appears after the idle snapshot is late activity', async () => {
    const canon = canonicalFixture('repo-a');
    const primary = cloneCheckout(canon, 'late-inbound', 'repo-a', 'nc-topic');
    state.rows = [idleRow('late-inbound')];
    const inbound = path.join(state.dataDir, 'v2-sessions', 'ag-s-late-inbound', 's-late-inbound', 'inbound.db');
    expect(fs.existsSync(inbound)).toBe(false);

    const { report } = await runWithLateActivity(null, () => {
      fs.mkdirSync(path.dirname(inbound), { recursive: true });
      fs.writeFileSync(inbound, '');
    });

    expect(find(report, primary.topicDir)).toMatchObject({ collect: false, reason: 'aborted-late-activity' });
    expect(state.trashed).toEqual([]);
  });

  it('an inbound.db that becomes unstatable after the idle snapshot is late activity', async () => {
    const canon = canonicalFixture('repo-a');
    const primary = cloneCheckout(canon, 'lost-inbound', 'repo-a', 'nc-topic');
    state.rows = [idleRow('lost-inbound')];
    const inbound = path.join(state.dataDir, 'v2-sessions', 'ag-s-lost-inbound', 's-lost-inbound', 'inbound.db');
    fs.mkdirSync(path.dirname(inbound), { recursive: true });
    fs.writeFileSync(inbound, '');

    const { report } = await runWithLateActivity(null, () => fs.rmSync(inbound));

    expect(find(report, primary.topicDir)).toMatchObject({ collect: false, reason: 'aborted-late-activity' });
    expect(state.trashed).toEqual([]);
  });

  it('an inbound.db whose stat fails for a reason other than absence is late activity', async () => {
    const canon = canonicalFixture('repo-a');
    const primary = cloneCheckout(canon, 'emfile-inbound', 'repo-a', 'nc-topic');
    state.rows = [idleRow('emfile-inbound')];
    const inbound = path.join(state.dataDir, 'v2-sessions', 'ag-s-emfile-inbound', 's-emfile-inbound', 'inbound.db');
    fs.mkdirSync(path.dirname(inbound), { recursive: true });
    fs.writeFileSync(inbound, '');
    const realStat = fs.statSync.bind(fs);
    const stat = vi.spyOn(fs, 'statSync').mockImplementation(((target: fs.PathLike, options?: fs.StatSyncOptions) => {
      if (String(target) === inbound) throw Object.assign(new Error('EMFILE'), { code: 'EMFILE' });
      return realStat(target, options);
    }) as typeof fs.statSync);

    try {
      const { report } = await runWithLateActivity(null);
      expect(find(report, primary.topicDir)).toMatchObject({ collect: false, reason: 'aborted-late-activity' });
    } finally {
      stat.mockRestore();
    }
    expect(state.trashed).toEqual([]);
  });

  it('a rollback that leaves a locked superseded copy behind keeps the recovery marker', async () => {
    const canonA = canonicalFixture('repo-a');
    const canonB = canonicalFixture('repo-b');
    const primary = cloneCheckout(canonA, 'rollback-locked', 'repo-a', 'nc-topic');
    // Two linked worktrees of repo-b: `repo-b` will be superseded and locked,
    // `repo-b@side` superseded and trashable.
    const lockedLinked = path.join(primary.root, 'repo-b');
    const sideLinked = path.join(primary.root, 'repo-b@side');
    git(canonB.canonical, ['worktree', 'add', '-q', '-b', 'topic-b', lockedLinked, 'origin/HEAD']);
    git(canonB.canonical, ['worktree', 'add', '-q', '-b', 'side-b', sideLinked, 'origin/HEAD']);
    const lockedAdmin = git(lockedLinked, ['rev-parse', '--absolute-git-dir']);
    age(lockedLinked);
    age(sideLinked);
    const before = treeDigest(primary.checkout);
    state.rows = [idleRow('rollback-locked')];

    const { report, quarantinePath } = await runWithLateActivity(primary.root, () => {
      // A spawn recreated both repo-b slots before the rollback ran, and the
      // copy of `repo-b` now in quarantine is locked (`git worktree lock`
      // writes exactly this file into the worktree's admin directory).
      fs.mkdirSync(lockedLinked, { recursive: true });
      fs.writeFileSync(path.join(lockedLinked, 'live.txt'), 'live\n');
      fs.mkdirSync(sideLinked, { recursive: true });
      fs.writeFileSync(path.join(lockedAdmin, 'locked'), 'held\n');
    });

    expect(find(report, primary.topicDir)).toMatchObject({ collect: false, reason: 'aborted-late-activity' });
    expect(treeDigest(primary.checkout)).toEqual(before);
    // The live copy is kept; the locked quarantined copy is neither restored nor trashed...
    expect(fs.readFileSync(path.join(lockedLinked, 'live.txt'), 'utf8')).toBe('live\n');
    expect(fs.existsSync(path.join(quarantinePath, 'worktrees', 'repo-b', '.git'))).toBe(true);
    // ...so the marker stays, and recoverOrphanedQuarantine can still find its way home.
    const marker = path.join(quarantinePath, '.gc-quarantine-meta.json');
    expect(JSON.parse(fs.readFileSync(marker, 'utf8'))).toEqual({ originalPath: primary.topicDir });
    expect(fs.existsSync(path.join(primary.topicDir, '.gc-quarantine-meta.json'))).toBe(false);
    // The unlocked superseded linked copy is trashed and its registration
    // removed from the canonical of the repo its name parses to.
    expect(state.trashed).toEqual([path.join(quarantinePath, 'worktrees', 'repo-b@side')]);
    expect(git(canonB.canonical, ['worktree', 'list', '--porcelain'])).not.toContain('branch refs/heads/side-b\n');
    expect(git(canonB.canonical, ['worktree', 'list', '--porcelain'])).toContain('branch refs/heads/topic-b\n');
  });

  it('a retry after a partial rollback restores what is left instead of trashing the topic', async () => {
    const canon = canonicalFixture('repo-a');
    const primary = cloneCheckout(canon, 'rollback-retry', 'repo-a', 'nc-topic');
    const before = treeDigest(primary.checkout);
    // What a first attempt that stopped after its last checkout leaves behind:
    // the checkouts are home, and quarantine still holds an emptied
    // worktrees/, a topic entry beside it, and the recovery marker.
    const quarantinePath = path.join(state.dataDir, '.gc-quarantine', `${path.basename(primary.topicDir)}-1`);
    fs.mkdirSync(path.join(quarantinePath, 'worktrees'), { recursive: true });
    fs.writeFileSync(path.join(quarantinePath, 'topic-note.txt'), 'kept\n');
    fs.writeFileSync(
      path.join(quarantinePath, '.gc-quarantine-meta.json'),
      JSON.stringify({ originalPath: primary.topicDir }),
    );
    // A live container holds the topic, so the pass collects nothing else.
    state.mounts = [primary.root];
    state.rows = [{ ...row('s-rollback-retry', 'rollback-retry', 'active'), folder: 'folder-a' }];
    process.env.NANOCLAW_STORAGE_GC = 'apply';
    const groupsDir = path.join(state.dataDir, 'groups');
    fs.mkdirSync(groupsDir, { recursive: true });

    const report = await runStorageGcOnce(state.dataDir, groupsDir);

    expect(find(report, primary.topicDir)).toMatchObject({ collect: false, reason: 'quarantine-reconciled' });
    expect(fs.readFileSync(path.join(primary.topicDir, 'topic-note.txt'), 'utf8')).toBe('kept\n');
    expect(treeDigest(primary.checkout)).toEqual(before);
    expect(state.trashed).toEqual([]);
    expect(fs.existsSync(path.join(state.dataDir, '.gc-quarantine'))).toBe(false);
  });

  it('a rollback that cannot list the quarantined worktrees leaves it for a retry, trashing nothing', async () => {
    const canon = canonicalFixture('repo-a');
    const primary = cloneCheckout(canon, 'rollback-unlistable', 'repo-a', 'nc-topic');
    state.rows = [idleRow('rollback-unlistable')];
    let unlistable = '';
    try {
      const run = await runWithLateActivity(primary.root, (quarantined) => {
        // A spawn recreated the topic, and the quarantined worktrees/ cannot be read.
        fs.mkdirSync(primary.root, { recursive: true });
        unlistable = path.join(quarantined, 'worktrees');
        fs.chmodSync(unlistable, 0o000);
      });
      expect(find(run.report, primary.topicDir)).toMatchObject({ collect: false, reason: 'aborted-late-activity' });
      expect(state.trashed).toEqual([]);
      expect(JSON.parse(fs.readFileSync(path.join(run.quarantinePath, '.gc-quarantine-meta.json'), 'utf8'))).toEqual({
        originalPath: primary.topicDir,
      });
    } finally {
      // Wherever the unreadable directory ended up, make it removable again.
      const trashedCopies = state.trashed.map((target, index) =>
        path.join(state.trashDir, `${index + 1}-${path.basename(target)}`, 'worktrees'),
      );
      for (const dir of [unlistable, ...trashedCopies]) {
        if (dir && fs.existsSync(dir)) fs.chmodSync(dir, 0o755);
      }
    }
    expect(fs.existsSync(path.join(unlistable, 'repo-a', '.git'))).toBe(true);
  });

  it('a whole-topic restore that fails keeps the topic in quarantine for a retry, trashing nothing', async () => {
    const canon = canonicalFixture('repo-a');
    const primary = cloneCheckout(canon, 'rollback-renamefail', 'repo-a', 'nc-topic');
    const before = treeDigest(primary.checkout);
    state.rows = [idleRow('rollback-renamefail')];

    const { report, quarantinePath } = await runWithLateActivity(primary.root, () => {
      // Nothing recreated the topic; the restore is the next rename, and it fails.
      vi.mocked(fs.renameSync).mockImplementationOnce(() => {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      });
    });

    expect(find(report, primary.topicDir)).toMatchObject({ collect: false, reason: 'aborted-late-activity' });
    expect(state.trashed).toEqual([]);
    expect(fs.existsSync(primary.topicDir)).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(quarantinePath, '.gc-quarantine-meta.json'), 'utf8'))).toEqual({
      originalPath: primary.topicDir,
    });
    expect(treeDigest(path.join(quarantinePath, 'worktrees', 'repo-a'))).toEqual(before);

    // The next pass finds the marker and puts the topic back.
    const second = await runStorageGcOnce(state.dataDir, path.join(state.dataDir, 'groups'));
    expect(find(second, primary.topicDir)).toMatchObject({ collect: false, reason: 'quarantine-recovered' });
    expect(treeDigest(primary.checkout)).toEqual(before);
    expect(state.trashed).toEqual([]);
  });

  it('the disposability proof runs nothing a clone configures: filters, signature programs, or a submodule', async () => {
    // A clone's .git is container-writable (worktrees/ is mounted read-write,
    // container-runner.ts:4386), and the proof runs host git inside it.
    const canon = canonicalFixture('repo-a');
    const sentinels = path.join(state.dataDir, 'fixtures', 'exec-sentinels');
    fs.mkdirSync(sentinels, { recursive: true });
    const script = (name: string): string => {
      const file = path.join(sentinels, `${name}.sh`);
      fs.writeFileSync(file, `#!/bin/sh\ntouch ${path.join(sentinels, name)}\ncat\n`, { mode: 0o755 });
      return file;
    };

    // A clean filter selected by an attribute runs whenever status rehashes a file.
    const filtered = cloneCheckout(canon, 'exec-filter', 'repo-a@feat', 'feat');
    git(filtered.checkout, ['config', 'filter.evil.clean', script('filter')]);
    fs.writeFileSync(path.join(filtered.checkout, '.git', 'info', 'attributes'), '* filter=evil\n');
    fs.utimesSync(path.join(filtered.checkout, 'README.md'), OLD, OLD);

    // Filter names are the clone's choice; every legal one must be neutralized.
    const equalsNamed = cloneCheckout(canon, 'exec-filter-equals', 'repo-a@feat', 'feat');
    git(equalsNamed.checkout, ['config', 'filter.a=b.clean', script('filter-equals')]);
    fs.writeFileSync(path.join(equalsNamed.checkout, '.git', 'info', 'attributes'), '* filter=a=b\n');
    fs.utimesSync(path.join(equalsNamed.checkout, 'README.md'), OLD, OLD);

    // A name discovery cannot carry verbatim is refused, never missed.
    const nonUtf8 = cloneCheckout(canon, 'exec-filter-non-utf8', 'repo-a@feat', 'feat');
    const invalid = Buffer.from([0xff]);
    fs.appendFileSync(
      path.join(nonUtf8.checkout, '.git', 'config'),
      Buffer.concat([Buffer.from('[filter "'), invalid, Buffer.from(`"]\n\tclean = ${script('filter-non-utf8')}\n`)]),
    );
    fs.writeFileSync(
      path.join(nonUtf8.checkout, '.git', 'info', 'attributes'),
      Buffer.concat([Buffer.from('* filter='), invalid, Buffer.from('\n')]),
    );
    fs.utimesSync(path.join(nonUtf8.checkout, 'README.md'), OLD, OLD);

    // log.showSignature makes `git log` run gpg.program on a signed commit.
    const signed = cloneCheckout(canon, 'exec-gpg', 'repo-a@feat', 'feat');
    git(signed.checkout, ['config', 'log.showSignature', 'true']);
    git(signed.checkout, ['config', 'gpg.program', script('gpg')]);
    const tree = git(signed.checkout, ['rev-parse', 'HEAD^{tree}']);
    const parent = git(signed.checkout, ['rev-parse', 'HEAD']);
    const commit = execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], {
      cwd: signed.checkout,
      encoding: 'utf8',
      input:
        `tree ${tree}\nparent ${parent}\nauthor a <a@b> 1 +0000\ncommitter a <a@b> 1 +0000\n` +
        'gpgsig -----BEGIN PGP SIGNATURE-----\n \n -----END PGP SIGNATURE-----\n\nsigned\n',
    }).trim();
    git(signed.checkout, ['update-ref', 'refs/heads/feat', commit]);

    // A committed embedded repository: status recurses into it and runs its own filter.
    const embedding = cloneCheckout(canon, 'exec-submodule', 'repo-a@feat', 'feat');
    const nested = path.join(embedding.checkout, 'nested');
    fs.mkdirSync(nested);
    git(nested, ['init', '-q']);
    commitFile(nested, 'inner.txt');
    git(nested, ['config', 'filter.inner.clean', script('submodule')]);
    fs.writeFileSync(path.join(nested, '.git', 'info', 'attributes'), '* filter=inner\n');
    git(embedding.checkout, ['add', 'nested']);
    git(embedding.checkout, ['commit', '-q', '-m', 'embed']);
    fs.utimesSync(path.join(nested, 'inner.txt'), OLD, OLD);

    const verdicts: Array<{ reason: string }> = [];
    for (const fixture of [filtered, equalsNamed, nonUtf8, signed, embedding]) {
      verdicts.push(await disposability.proveCheckoutDisposable({ path: fixture.checkout, shape: 'clone' }));
    }

    expect(fs.readdirSync(sentinels).filter((name) => !name.endsWith('.sh'))).toEqual([]);
    expect(verdicts.map((verdict) => verdict.reason)).toEqual([
      'clean-and-pushed',
      'clean-and-pushed',
      'status-unprovable',
      'unpushed',
      'submodule',
    ]);
  });

  it('a repository staged between the submodule check and status is not recursed into', async () => {
    const canon = canonicalFixture('repo-a');
    const fixture = cloneCheckout(canon, 'exec-late-submodule', 'repo-a@feat', 'feat');
    const sentinel = path.join(state.dataDir, 'fixtures', 'late-submodule-filter-ran');
    const filter = path.join(state.dataDir, 'fixtures', 'late-submodule-filter.sh');
    fs.mkdirSync(path.dirname(filter), { recursive: true });
    fs.writeFileSync(filter, `#!/bin/sh\ntouch ${sentinel}\ncat\n`, { mode: 0o755 });
    const nested = path.join(fixture.checkout, 'nested');
    fs.mkdirSync(nested);
    git(nested, ['init', '-q']);
    commitFile(nested, 'inner.txt');
    git(nested, ['config', 'filter.inner.clean', filter]);
    fs.writeFileSync(path.join(nested, '.git', 'info', 'attributes'), '* filter=inner\n');
    fs.utimesSync(path.join(nested, 'inner.txt'), OLD, OLD);

    state.afterGit = (args, cwd) => {
      if (!args.includes('ls-files') || cwd !== fixture.checkout) return;
      state.afterGit = null;
      git(fixture.checkout, ['add', 'nested']);
    };
    try {
      await disposability.proveCheckoutDisposable({ path: fixture.checkout, shape: 'clone' });
    } finally {
      state.afterGit = null;
    }

    expect(git(fixture.checkout, ['ls-files', '-s', 'nested'])).toMatch(/^160000 /);
    expect(fs.existsSync(sentinel)).toBe(false);
  });

  it('orphan-topic GC enumerates through the lister, proves clones with scope all, and refuses unknown shapes', async () => {
    const canonA = canonicalFixture('repo-a');
    const canonB = canonicalFixture('repo-b');

    // A topic with a clean clone, a clean linked worktree, and host staging
    // holding a half-built clone with bytes nobody committed.
    const mixed = cloneCheckout(canonA, 'p213-mixed', 'repo-a', 'feat');
    const linked = path.join(mixed.root, 'repo-b');
    git(canonB.canonical, ['worktree', 'add', '-q', '-b', 'topic-p213', linked, 'origin/HEAD']);
    const staged = path.join(checkoutStagingRoot(mixed.root), 'req-1', 'repo-a@wip');
    fs.mkdirSync(path.join(staged, '.git'), { recursive: true });
    fs.writeFileSync(path.join(staged, 'half-built.txt'), 'not yet published\n');
    age(linked);
    age(mixed.checkout);

    // A parsed checkout name whose `.git` is missing: shape `unknown`.
    const unknown = cloneCheckout(canonA, 'p213-unknown', 'repo-a', 'feat');
    const unknownEntry = path.join(unknown.root, 'repo-c');
    fs.mkdirSync(unknownEntry);
    fs.writeFileSync(path.join(unknownEntry, 'notes.md'), 'whose is this?\n');
    age(unknownEntry);

    // A name the lister does not parse, beside a clean clone.
    const odd = cloneCheckout(canonA, 'p213-odd', 'repo-a', 'feat');
    const oddEntry = path.join(odd.root, '.github');
    fs.mkdirSync(oddEntry);
    fs.writeFileSync(path.join(oddEntry, 'CODEOWNERS'), '* @someone\n');
    age(oddEntry);

    // A worktrees root nobody can read: refused, never proved empty.
    const unreadable = cloneCheckout(canonA, 'p213-unreadable', 'repo-a', 'feat');

    state.rows = [];
    const prove = vi.spyOn(disposability, 'proveCheckoutDisposable');
    proofHarness.requests.length = 0;
    const groupsDir = path.join(state.dataDir, 'groups');
    fs.mkdirSync(groupsDir, { recursive: true });
    fs.chmodSync(unreadable.root, 0o000);
    let report: GcReport;
    // Copied before mockRestore, which also clears a spy's recorded calls.
    let proveCalls: typeof prove.mock.calls;
    try {
      report = await runStorageGcOnce(state.dataDir, groupsDir);
    } finally {
      fs.chmodSync(unreadable.root, 0o755);
      proveCalls = [...prove.mock.calls];
      prove.mockRestore();
    }

    expect(find(report, mixed.topicDir)).toMatchObject({ collect: true, reason: 'orphaned-and-clean' });
    expect(find(report, unknown.topicDir)).toMatchObject({ collect: false, reason: 'unknown-shape' });
    expect(find(report, odd.topicDir)).toMatchObject({ collect: false, reason: 'unknown-shape' });
    expect(find(report, unreadable.topicDir)).toMatchObject({ collect: false, reason: 'worktrees-unreadable' });

    // The lister is the one enumerator: called once for every topic examined.
    expect(
      vi
        .mocked(listTopicCheckouts)
        .mock.calls.map(([root]) => root)
        .sort(),
    ).toEqual([mixed.root, unknown.root, odd.root, unreadable.root].sort());

    // Every entry was proved through proveCheckoutDisposable, with the shape
    // the lister gave it; a non-parsing entry is probed as `unknown`.
    const byPath = (a: string[], b: string[]) => a[0]!.localeCompare(b[0]!);
    expect(proveCalls.map(([checkout]) => [checkout.path, checkout.shape]).sort(byPath)).toEqual(
      [
        [mixed.checkout, 'clone'],
        [linked, 'linked'],
        [unknown.checkout, 'clone'],
        [unknownEntry, 'unknown'],
        [odd.checkout, 'clone'],
        [oddEntry, 'unknown'],
      ].sort(byPath),
    );
    // ...and only the clones (scope `all`) and the linked worktree (at its HEAD) reached the git proof; `unknown` never.
    expect([...proofHarness.requests].sort()).toEqual(
      [mixed.checkout, `${linked}#head`, unknown.checkout, odd.checkout].sort(),
    );
    // Staging sits outside worktrees/ and goes with its topic: never probed.
    const proved = [...proveCalls.map(([c]) => c.path), ...proofHarness.requests];
    expect(proved.filter((dir) => dir.startsWith(checkoutStagingRoot(mixed.root)))).toEqual([]);
    expect(fs.readFileSync(path.join(staged, 'half-built.txt'), 'utf8')).toBe('not yet published\n');
  });
});
