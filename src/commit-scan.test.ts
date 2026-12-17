import cpSync, { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const groups = vi.hoisted(() => ({ rows: [] as Array<{ id: string; folder: string }> }));

vi.mock('./db/agent-groups.js', () => ({ getAllAgentGroups: () => groups.rows }));
vi.mock('./db/backlog.js', () => ({
  addShipLogEntry: vi.fn(async () => undefined),
  getCommitDigestState: vi.fn(async () => null),
  upsertCommitDigestState: vi.fn(async () => undefined),
}));
vi.mock('./host-lifecycle.js', () => ({ onHostShutdown: vi.fn(), onHostStart: vi.fn() }));
vi.mock('./log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
  setLogScrubber: vi.fn(),
  isSurvivableIoError: vi.fn(() => false),
}));

import { discoverRepos, runCommitScanOnce } from './commit-scan.js';
import { addShipLogEntry, getCommitDigestState, upsertCommitDigestState } from './db/backlog.js';
import { log } from './log.js';
import { allowSubprocess, enforceHermeticity } from './test-hermeticity.js';

enforceHermeticity();

const roots: string[] = [];

function fixtureRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'commit-scan-'));
  roots.push(root);
  return root;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=test@invalid', '-c', 'user.name=test', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
  }).trim();
}

function initializeRepo(repoDir: string): void {
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, ['init', '-q', '-b', 'main']);
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'fixture\n');
  git(repoDir, ['add', 'README.md']);
  git(repoDir, ['commit', '-q', '-m', 'fixture']);
}

beforeAll(() => {
  allowSubprocess(['git']);
});

afterEach(() => {
  vi.clearAllMocks();
  groups.rows = [];
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('commit scan repository discovery', () => {
  it('skips an invalid container-absolute gitdir before branch probes without writing raw stderr', async () => {
    const root = fixtureRoot();
    const groupDir = path.join(root, 'group-fixture');
    const broken = path.join(groupDir, 'broken');
    fs.mkdirSync(broken, { recursive: true });
    fs.writeFileSync(path.join(broken, '.git'), 'gitdir: /workspace/workgroup/missing/.git/worktrees/fixture\n');
    groups.rows = [{ id: 'group-fixture', folder: 'group-fixture' }];
    const stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    try {
      await runCommitScanOnce(root);

      expect(stderrWrite).not.toHaveBeenCalled();
      const failures = vi
        .mocked(log.debug)
        .mock.calls.filter(([message]) => message === 'Commit scan Git command failed');
      expect(failures).not.toHaveLength(0);
      expect(failures).toEqual(
        expect.arrayContaining([
          [
            'Commit scan Git command failed',
            expect.objectContaining({ repo: broken, operation: 'validate checkout', error: expect.any(String) }),
          ],
        ]),
      );
      expect(failures.every(([, details]) => details?.operation === 'validate checkout')).toBe(true);
    } finally {
      stderrWrite.mockRestore();
    }
  });

  it('discovers normal repositories and linked worktrees with relative gitdir metadata', async () => {
    const root = fixtureRoot();
    const repo = path.join(root, 'normal');
    const linked = path.join(root, 'linked');
    initializeRepo(repo);
    git(repo, ['worktree', 'add', '-q', '-b', 'fixture-topic', linked, 'HEAD']);

    const pointer = fs.readFileSync(path.join(linked, '.git'), 'utf8').trim();
    const gitDir = pointer.slice('gitdir: '.length);
    fs.writeFileSync(path.join(linked, '.git'), `gitdir: ${path.relative(linked, gitDir)}\n`);

    expect((await discoverRepos(root)).sort()).toEqual([linked, repo].sort());
    expect(log.debug).not.toHaveBeenCalled();
  });
});

/**
 * Guards the readGit → execFileAsync conversion (issue #648): readGit must
 * never fall back to execFileSync (which blocks the host event loop for the
 * ~10-12s a full scan across every group repo used to cost), and the scan's
 * recorded output for the same repo state must be unchanged by the switch to
 * the promisified `execFile`.
 */
describe('commit scan recording (async git, behavior parity with #648)', () => {
  /** A real "pushed" repo, plus a clone with an `origin` remote pointing at
   *  it — `getDefaultBranch`/`fetchOrigin`/`getLatestCommitSha` all key off
   *  `origin/<branch>`, and `git clone` is the simplest way to get a working
   *  `refs/remotes/origin/HEAD` symref without hand-assembling one. */
  function initializeOriginAndClone(
    root: string,
    groupFolder: string,
    repoName: string,
  ): { originDir: string; cloneDir: string } {
    const originDir = path.join(root, `${repoName}-upstream`);
    initializeRepo(originDir);
    const groupDir = path.join(root, groupFolder);
    fs.mkdirSync(groupDir, { recursive: true });
    const cloneDir = path.join(groupDir, repoName);
    git(root, ['clone', '-q', originDir, cloneDir]);
    return { originDir, cloneDir };
  }

  function commitToOrigin(originDir: string, message: string): void {
    const file = `note-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.txt`;
    fs.writeFileSync(path.join(originDir, file), message);
    git(originDir, ['add', '-A']);
    git(originDir, ['commit', '-q', '-m', message]);
  }

  /** Spies on execFileSync and makes it throw AND record the call, so a
   *  regression back to the sync API fails the test even if readGit's own
   *  try/catch would otherwise swallow the forced error (test-hermeticity.ts
   *  documents this exact swallow risk; pattern mirrored from
   *  agent-runner-image-check.test.ts's sync-surface tripwire). */
  function installExecFileSyncTripwire(): { record: string[]; restore: () => void } {
    const record: string[] = [];
    const spy = vi.spyOn(cpSync, 'execFileSync').mockImplementation(((...args: unknown[]) => {
      record.push('execFileSync');
      throw new Error(`sync git call attempted by production code: execFileSync(${JSON.stringify(args[0])})`);
    }) as typeof cpSync.execFileSync);
    return { record, restore: () => spy.mockRestore() };
  }

  it("records a first scan's commits, upserts digest state, and never calls execFileSync", async () => {
    const root = fixtureRoot();
    const { originDir, cloneDir } = initializeOriginAndClone(root, 'group-commits', 'repo');
    groups.rows = [{ id: 'group-commits', folder: 'group-commits' }];

    const originHead = git(originDir, ['rev-parse', 'HEAD']);
    const originSubject = git(originDir, ['log', '-1', '--format=%s']);

    const tripwire = installExecFileSyncTripwire();
    try {
      await runCommitScanOnce(root);
    } finally {
      tripwire.restore();
    }
    expect(tripwire.record).toEqual([]);

    expect(vi.mocked(upsertCommitDigestState)).toHaveBeenCalledWith(
      expect.objectContaining({
        repo_path: cloneDir,
        agent_group_id: 'group-commits',
        last_commit_sha: originHead,
      }),
    );
    expect(vi.mocked(addShipLogEntry)).toHaveBeenCalledWith(
      expect.objectContaining({
        agent_group_id: 'group-commits',
        title: `repo: ${originSubject}`,
        description: expect.stringContaining(originSubject),
        pr_url: null,
        branch: 'main',
        tags: 'commit-digest,repo',
      }),
    );
  });

  it('records only the new direct commit on a rescan against prior state, still without execFileSync', async () => {
    const root = fixtureRoot();
    const { originDir, cloneDir } = initializeOriginAndClone(root, 'group-rescan', 'repo');
    groups.rows = [{ id: 'group-rescan', folder: 'group-rescan' }];

    const firstSha = git(originDir, ['rev-parse', 'HEAD']);
    vi.mocked(getCommitDigestState).mockResolvedValueOnce({
      repo_path: cloneDir,
      agent_group_id: 'group-rescan',
      last_commit_sha: firstSha,
      last_scan: new Date().toISOString(),
    });

    commitToOrigin(originDir, 'second commit');
    const secondSha = git(originDir, ['rev-parse', 'HEAD']);
    // The scan reads local refs only; the agent's own fetch is what brings a new commit in.
    git(cloneDir, ['fetch', '-q', 'origin']);

    const tripwire = installExecFileSyncTripwire();
    try {
      await runCommitScanOnce(root);
    } finally {
      tripwire.restore();
    }
    expect(tripwire.record).toEqual([]);

    expect(vi.mocked(upsertCommitDigestState)).toHaveBeenCalledWith(
      expect.objectContaining({ repo_path: cloneDir, agent_group_id: 'group-rescan', last_commit_sha: secondSha }),
    );
    expect(vi.mocked(addShipLogEntry)).toHaveBeenCalledWith(
      expect.objectContaining({
        agent_group_id: 'group-rescan',
        title: 'repo: second commit',
        branch: 'main',
        tags: 'commit-digest,repo',
      }),
    );
  });
});

describe("commit scan never runs the agent repository's config", () => {
  function marker(root: string): { script: string; marker: string } {
    const markerPath = path.join(root, 'executed');
    const script = path.join(root, 'payload.sh');
    fs.writeFileSync(script, `#!/bin/sh\ntouch '${markerPath}'\nexit 1\n`, { mode: 0o755 });
    return { script, marker: markerPath };
  }

  function localOrigin(root: string): string {
    const origin = path.join(root, 'origin');
    initializeRepo(origin);
    fs.writeFileSync(path.join(origin, 'more.md'), 'more\n');
    git(origin, ['add', 'more.md']);
    git(origin, ['commit', '-q', '-m', 'more']);
    return origin;
  }

  async function scan(root: string, groupDir: string): Promise<void> {
    groups.rows = [{ id: 'group-vector', folder: path.basename(groupDir) }];
    await runCommitScanOnce(root);
  }

  it.each([
    [
      'remote.origin.uploadpack',
      (repo: string, root: string, script: string) => {
        git(repo, ['remote', 'add', 'origin', localOrigin(root)]);
        git(repo, ['config', 'remote.origin.uploadpack', script]);
        git(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
      },
      true,
    ],
    [
      'a reference-transaction hook',
      (repo: string, root: string, script: string) => {
        git(repo, ['remote', 'add', 'origin', localOrigin(root)]);
        git(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
        fs.copyFileSync(script, path.join(repo, '.git', 'hooks', 'reference-transaction'));
        fs.chmodSync(path.join(repo, '.git', 'hooks', 'reference-transaction'), 0o755);
      },
      true,
    ],
    [
      'an ext:: transport behind insteadOf',
      (repo: string, _root: string, script: string) => {
        git(repo, ['remote', 'add', 'origin', 'https://example.invalid/r.git']);
        git(repo, ['config', 'protocol.ext.allow', 'always']);
        git(repo, ['config', `url.ext::${script}.insteadOf`, 'https://example.invalid/r.git']);
        git(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
      },
      true,
    ],
    [
      "a promisor remote's upload-pack on lazy fetch",
      (repo: string, root: string, script: string) => {
        git(repo, ['config', 'extensions.partialClone', 'promised']);
        git(repo, ['config', 'remote.promised.url', localOrigin(root)]);
        git(repo, ['config', 'remote.promised.promisor', 'true']);
        git(repo, ['config', 'remote.promised.uploadpack', script]);
        git(repo, ['config', 'remote.origin.url', path.join(root, 'absent')]);
        fs.writeFileSync(path.join(repo, '.git', 'packed-refs'), `${'1'.repeat(40)} refs/remotes/origin/main\n`);
      },
      false,
    ],
    [
      'core.sshCommand',
      (repo: string, _root: string, script: string) => {
        git(repo, ['remote', 'add', 'origin', 'ssh://example.invalid/r.git']);
        git(repo, ['config', 'core.sshCommand', script]);
        git(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
      },
      true,
    ],
    [
      'gpg.program behind log.showSignature',
      (repo: string, _root: string, script: string) => {
        const head = git(repo, ['rev-parse', 'HEAD']);
        const tree = git(repo, ['rev-parse', 'HEAD^{tree}']);
        const now = Math.floor(Date.now() / 1000);
        const body = [
          `tree ${tree}`,
          `parent ${head}`,
          `author test <test@invalid> ${now} +0000`,
          `committer test <test@invalid> ${now} +0000`,
          'gpgsig -----BEGIN PGP SIGNATURE-----',
          ' ',
          ' AAAA',
          ' -----END PGP SIGNATURE-----',
          '',
          'signed',
          '',
        ].join('\n');
        const signed = execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], {
          cwd: repo,
          input: body,
          encoding: 'utf8',
        }).trim();
        git(repo, ['update-ref', 'refs/remotes/origin/main', signed]);
        git(repo, ['config', 'log.showSignature', 'true']);
        git(repo, ['config', 'gpg.program', script]);
      },
      true,
    ],
  ])('does not execute %s from the repository config', async (_label, plant, recorded) => {
    const root = fixtureRoot();
    const groupDir = path.join(root, 'group-vector');
    initializeRepo(groupDir);
    const { script, marker: executed } = marker(root);
    plant(groupDir, root, script);

    await scan(root, groupDir);

    expect(fs.existsSync(executed)).toBe(false);
    // The scan walked the ref (and the lazy-fetch case's missing object held the checkpoint), so the vector was reached.
    if (recorded) {
      expect(upsertCommitDigestState).toHaveBeenCalledWith(
        expect.objectContaining({ last_commit_sha: git(groupDir, ['rev-parse', 'refs/remotes/origin/main']) }),
      );
    } else {
      expect(upsertCommitDigestState).not.toHaveBeenCalled();
      const failed = vi
        .mocked(log.debug)
        .mock.calls.filter(([message]) => message === 'Commit scan Git command failed')
        .map(([, fields]) => (fields as { operation?: string }).operation);
      expect(failed).toContain('read recent commits');
    }
  });

  it('holds a saved checkpoint when the walk from it fails, writing nothing', async () => {
    const root = fixtureRoot();
    const groupDir = path.join(root, 'group-vector');
    initializeRepo(groupDir);
    const baseline = git(groupDir, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(groupDir, 'next.md'), 'next\n');
    git(groupDir, ['add', 'next.md']);
    git(groupDir, ['commit', '-q', '-m', 'next']);
    git(groupDir, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    vi.mocked(getCommitDigestState).mockResolvedValueOnce({
      repo_path: groupDir,
      agent_group_id: 'group-vector',
      last_commit_sha: baseline,
      last_scan: new Date().toISOString(),
    });
    // The new tip's object is unreadable, so the direct-commit walk fails while the baseline exists.
    const tip = git(groupDir, ['rev-parse', 'HEAD']);
    fs.rmSync(path.join(groupDir, '.git', 'objects', tip.slice(0, 2), tip.slice(2)));

    await scan(root, groupDir);

    const failed = vi
      .mocked(log.debug)
      .mock.calls.filter(([message]) => message === 'Commit scan Git command failed')
      .map(([, fields]) => (fields as { operation?: string }).operation);
    expect(failed).toContain('read direct commits');
    expect(upsertCommitDigestState).not.toHaveBeenCalled();
    expect(addShipLogEntry).not.toHaveBeenCalled();
  });

  it('recovers from a saved commit that no longer exists through the bounded first-scan window', async () => {
    const root = fixtureRoot();
    const groupDir = path.join(root, 'group-vector');
    initializeRepo(groupDir);
    git(groupDir, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    vi.mocked(getCommitDigestState).mockResolvedValueOnce({
      repo_path: groupDir,
      agent_group_id: 'group-vector',
      last_commit_sha: '2'.repeat(40),
      last_scan: new Date().toISOString(),
    });

    await scan(root, groupDir);

    expect(upsertCommitDigestState).toHaveBeenCalledWith(
      expect.objectContaining({ last_commit_sha: git(groupDir, ['rev-parse', 'HEAD']) }),
    );
  });

  it('never fetches in the agent repository, scanning only its local origin ref', async () => {
    const root = fixtureRoot();
    const groupDir = path.join(root, 'group-vector');
    initializeRepo(groupDir);
    git(groupDir, ['remote', 'add', 'origin', localOrigin(root)]);
    git(groupDir, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    const local = git(groupDir, ['rev-parse', 'refs/remotes/origin/main']);

    await scan(root, groupDir);

    expect(git(groupDir, ['rev-parse', 'refs/remotes/origin/main'])).toBe(local);
    expect(upsertCommitDigestState).toHaveBeenCalledWith(expect.objectContaining({ last_commit_sha: local }));
  });
});
