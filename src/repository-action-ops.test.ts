import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const filterRead = vi.hoisted(() => ({ killed: false }));
vi.mock('./checkout-proof.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./checkout-proof.js')>();
  return {
    ...actual,
    readRepositoryFilterNames: (dir: string, env: NodeJS.ProcessEnv) => {
      // What execFileSync throws for a git its timeout killed.
      if (filterRead.killed)
        throw Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT', signal: 'SIGTERM' });
      return actual.readRepositoryFilterNames(dir, env);
    },
  };
});

import { runRepositoryActionOp } from './repository-action-ops.js';

let root: string;
let canonical: string;
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();
const topic = (name: string) => path.join(root, 'v2-topics', 'wg', name, 'worktrees', 'app');

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'repository-action-ops-')));
  canonical = path.join(root, 'repositories', 'wg', 'app');
  fs.mkdirSync(canonical, { recursive: true });
  git(canonical, 'init', '-q', '-b', 'main');
  git(canonical, 'commit', '-q', '--allow-empty', '-m', 'base');
  for (const name of ['thread-source', 'thread-destination', 'thread-sibling']) {
    fs.mkdirSync(path.dirname(topic(name)), { recursive: true });
  }
  git(canonical, 'worktree', 'add', '-q', '-b', 'carry', topic('thread-source'));
  git(canonical, 'worktree', 'add', '-q', '-b', 'stay', topic('thread-sibling'));
});

afterEach(() => {
  filterRead.killed = false;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('relink', () => {
  it("repoints only the moved worktree's registration", () => {
    fs.renameSync(topic('thread-source'), topic('thread-destination'));
    expect(
      runRepositoryActionOp({
        op: 'relink',
        canonical,
        worktree: topic('thread-destination'),
        previous: topic('thread-source'),
      }),
    ).toEqual({ op: 'relink', refused: null });
    const listed = git(canonical, 'worktree', 'list', '--porcelain');
    expect(listed).toContain(`worktree ${topic('thread-destination')}\n`);
    expect(listed).toContain(`worktree ${topic('thread-sibling')}\n`);
  });

  it("refuses a gitfile that names a sibling's registration, and leaves that registration as it was", () => {
    const siblingAdmin = git(topic('thread-sibling'), 'rev-parse', '--absolute-git-dir');
    const before = fs.readFileSync(path.join(siblingAdmin, 'gitdir'));
    fs.renameSync(topic('thread-source'), topic('thread-destination'));
    fs.writeFileSync(path.join(topic('thread-destination'), '.git'), `gitdir: ${siblingAdmin}\n`);

    expect(
      runRepositoryActionOp({
        op: 'relink',
        canonical,
        worktree: topic('thread-destination'),
        previous: topic('thread-source'),
      }),
    ).toEqual({ op: 'relink', refused: 'registration-mismatch' });
    expect(fs.readFileSync(path.join(siblingAdmin, 'gitdir'))).toEqual(before);
  });
});

describe('checkout-inspect on a canonical Git cannot read', () => {
  const inspect = () =>
    runRepositoryActionOp({
      op: 'checkout-inspect',
      requestId: 'repo-1789000000000-00000000000000c1',
      canonical,
      branch: null,
      checkouts: [],
    });

  it('throws, to be retried, when the filter-driver read is killed by its timeout', () => {
    filterRead.killed = true;
    expect(inspect).toThrow(/cannot read the filter drivers/);
  });

  it('refuses, as an answer, a canonical Git ran on and could not open', () => {
    fs.writeFileSync(path.join(canonical, '.git', 'HEAD'), 'not a ref\n');
    expect(inspect()).toMatchObject({ op: 'checkout-inspect', refused: 'not-normal-clone' });
  });
});
