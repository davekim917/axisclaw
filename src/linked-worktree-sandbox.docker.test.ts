import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { proveCheckoutInSandbox } from './checkout-proof-worker.js';
import { CONTAINER_IMAGE } from './config.js';
import { CONTAINER_RUNTIME_BIN } from './container-runtime.js';
import { runLinkedWorktreeInSandbox } from './linked-worktree-sandbox.js';
import { allowSubprocess } from './test-hermeticity.js';

// Opt-in: it starts a real container from an agent image. The nightly ci-full sandbox-tests job builds one and runs it.
describe.skipIf(process.env.NANOCLAW_DOCKER_TESTS !== '1')('linked-worktree operations in a real container', () => {
  const image = process.env.NANOCLAW_DOCKER_TEST_IMAGE ?? CONTAINER_IMAGE;
  let root: string;

  beforeAll(() => {
    allowSubprocess([CONTAINER_RUNTIME_BIN, 'git']);
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'linked-worktree-docker-')));
  });

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args], {
      cwd,
      encoding: 'utf8',
    }).trim();

  /** A canonical with origin/HEAD, under its own data root, and a helper that adds topic worktrees to it. */
  function canonicalWithTopics(name: string) {
    const base = path.join(root, name);
    const data = path.join(base, 'data');
    const remote = path.join(base, 'remote.git');
    const seed = path.join(base, 'seed');
    git(root, 'init', '-q', '--bare', '-b', 'main', remote);
    git(root, 'clone', '-q', remote, seed);
    fs.writeFileSync(path.join(seed, 'app.txt'), 'base\n');
    git(seed, 'add', '-A');
    git(seed, 'commit', '-qm', 'base');
    git(seed, 'push', '-q', 'origin', 'main');
    const canonical = path.join(data, 'repositories', 'wg', 'app');
    fs.mkdirSync(path.dirname(canonical), { recursive: true });
    git(root, 'clone', '-q', remote, canonical);
    git(canonical, 'remote', 'set-head', 'origin', '--auto');
    const addTopic = (topic: string): { worktree: string; branch: string } => {
      const worktree = path.join(data, 'v2-topics', 'wg', topic, 'worktrees', 'app');
      fs.mkdirSync(path.dirname(worktree), { recursive: true });
      const branch = `topic/${topic}`;
      git(canonical, 'worktree', 'add', '-q', '-b', branch, worktree, 'origin/HEAD');
      return { worktree, branch };
    };
    return { data, canonical, addTopic };
  }

  const removal = (canonical: string, worktree: string, branch: string, decideOnly = false) =>
    ({
      op: 'remove',
      worktree,
      canonical,
      generatedBranch: branch,
      idleDays: 10,
      minimumIdleDays: 3,
      staleDays: 30,
      decideOnly,
    }) as const;

  it('removes a clean merged linked worktree, its registration and its generated branch, leaving its parent and a sibling intact', async () => {
    const { data, canonical, addTopic } = canonicalWithTopics('remove');
    const { worktree, branch } = addTopic('done');
    const sibling = addTopic('sibling');
    fs.writeFileSync(path.join(sibling.worktree, 'staged.txt'), 'staged only here\n');
    git(sibling.worktree, 'add', 'staged.txt');
    const siblingAdmin = git(sibling.worktree, 'rev-parse', '--absolute-git-dir');
    const siblingIndex = fs.readFileSync(path.join(siblingAdmin, 'index'));

    const started = Date.now();
    const result = await runLinkedWorktreeInSandbox(removal(canonical, worktree, branch), [data], image);
    console.log(`linked removal in a real sandbox: ${Date.now() - started} ms`);

    expect(result).toEqual({ verdict: 'removed', reason: 'merged' });
    expect(fs.existsSync(worktree)).toBe(false);
    expect(fs.existsSync(path.dirname(worktree))).toBe(true);
    expect(git(canonical, 'worktree', 'list', '--porcelain')).not.toContain(`worktree ${worktree}`);
    expect(git(canonical, 'for-each-ref', '--format=%(refname)', `refs/heads/${branch}`)).toBe('');
    expect(fs.readFileSync(path.join(siblingAdmin, 'index'))).toEqual(siblingIndex);
    expect(fs.readFileSync(path.join(sibling.worktree, 'staged.txt'), 'utf8')).toBe('staged only here\n');
    expect(git(canonical, 'rev-parse', '--verify', `refs/heads/${sibling.branch}`)).toMatch(/^[0-9a-f]{40}$/);
  }, 120_000);

  it('keeps a worktree holding an ignored file, which git worktree remove would delete', async () => {
    const { data, canonical, addTopic } = canonicalWithTopics('ignored');
    const { worktree, branch } = addTopic('with-env');
    const admin = git(worktree, 'rev-parse', '--absolute-git-dir');
    fs.mkdirSync(path.join(admin, 'info'), { recursive: true });
    fs.writeFileSync(path.join(canonical, '.git', 'info', 'exclude'), '.env\n');
    fs.writeFileSync(path.join(worktree, '.env'), 'LOCAL_ONLY=1\n');

    const result = await runLinkedWorktreeInSandbox(removal(canonical, worktree, branch), [data], image);

    expect(result).toEqual({ verdict: 'keep', reason: 'ignored-files' });
    expect(fs.readFileSync(path.join(worktree, '.env'), 'utf8')).toBe('LOCAL_ONLY=1\n');
  }, 120_000);

  it('decides without removing when asked to decide only', async () => {
    const { data, canonical, addTopic } = canonicalWithTopics('decide');
    const { worktree, branch } = addTopic('candidate');

    const result = await runLinkedWorktreeInSandbox(removal(canonical, worktree, branch, true), [data], image);

    expect(result).toEqual({ verdict: 'remove', reason: 'merged' });
    expect(fs.existsSync(path.join(worktree, 'app.txt'))).toBe(true);
    expect(git(canonical, 'worktree', 'list', '--porcelain')).toContain(`worktree ${worktree}`);
  }, 120_000);

  it('deregisters a missing owner, but keeps a registration whose owner still exists on the host', async () => {
    const { data, canonical, addTopic } = canonicalWithTopics('deregister');
    const gone = addTopic('gone');
    const present = addTopic('present');
    const record = (worktree: string) => {
      const adminDir = git(worktree, 'rev-parse', '--absolute-git-dir');
      return { adminDir, expectedGitdir: fs.readFileSync(path.join(adminDir, 'gitdir'), 'utf8').trim() };
    };
    const goneRecord = record(gone.worktree);
    const presentRecord = record(present.worktree);
    fs.rmSync(gone.worktree, { recursive: true, force: true });
    const deregister = (owner: string, r: { adminDir: string; expectedGitdir: string }) =>
      runLinkedWorktreeInSandbox(
        { op: 'deregister', canonical, owner, ...r, requireIntegrationAncestor: false },
        [data],
        image,
      );

    expect(await deregister(present.worktree, presentRecord)).toEqual({ verdict: 'keep', reason: 'owner-present' });
    expect(fs.existsSync(presentRecord.adminDir)).toBe(true);
    expect(await deregister(gone.worktree, goneRecord)).toEqual({ verdict: 'deregistered', reason: 'owner-missing' });
    expect(fs.existsSync(goneRecord.adminDir)).toBe(false);
  }, 120_000);

  it('proves a clean pushed linked worktree disposable at its HEAD, for storage GC', async () => {
    const { data, addTopic } = canonicalWithTopics('proof');
    const { worktree } = addTopic('orphan');

    expect(
      await proveCheckoutInSandbox(
        { path: worktree, shape: 'linked', inheritedTags: null, liveTopic: false },
        [data],
        image,
      ),
    ).toEqual({
      ok: true,
      reason: 'clean-and-pushed',
    });
  }, 120_000);
});
