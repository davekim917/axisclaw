import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { execFileSync } from 'child_process';

import {
  GITFILE_MAX_BYTES,
  isRegenerableNodeModules,
  isWorktreeLocked,
  linkedCanonicalGitDir,
  type WorkspaceImporterCheck,
} from './checkout-proof.js';

const WORKSPACE: WorkspaceImporterCheck = { lockfileMaxBytes: 1024 * 1024 };

describe('isRegenerableNodeModules', () => {
  let root: string;
  let checkout: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-regenerable-'));
    checkout = path.join(root, 'checkout');
    fs.mkdirSync(checkout);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function project(dir: string): void {
    fs.mkdirSync(path.join(dir, 'node_modules', 'left-pad'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), '{}');
    fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"lockfileVersion":3}');
  }

  function workspace(dir: string, members: string[]): void {
    for (const member of members) {
      fs.mkdirSync(path.join(dir, member, 'node_modules'), { recursive: true });
      fs.writeFileSync(path.join(dir, member, 'package.json'), '{}');
    }
    fs.writeFileSync(path.join(dir, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");
  }

  function importers(keys: string[]): string {
    return ["lockfileVersion: '9.0'", '', 'importers:', '', ...keys.map((key) => `  ${key}: {}`), ''].join('\n');
  }

  const regenerable = (member: string, check: WorkspaceImporterCheck | null = WORKSPACE): boolean =>
    isRegenerableNodeModules(path.join(checkout, member, 'node_modules'), checkout, check);

  it('accepts a lockfile-backed tree inside the checkout, and refuses one reached through any symlinked parent', () => {
    const outside = path.join(root, 'outside');
    project(path.join(checkout, 'app'));
    project(path.join(outside, 'app'));
    fs.symlinkSync(outside, path.join(checkout, 'linked'));
    fs.symlinkSync(path.join(checkout, 'app'), path.join(checkout, 'alias'));

    for (const check of [WORKSPACE, null]) {
      expect(isRegenerableNodeModules(path.join(checkout, 'app', 'node_modules'), checkout, check)).toBe(true);
      expect(isRegenerableNodeModules(path.join(checkout, 'linked', 'app', 'node_modules'), checkout, check)).toBe(
        false,
      );
      expect(isRegenerableNodeModules(path.join(checkout, 'alias', 'node_modules'), checkout, check)).toBe(false);
    }
  });

  it('reads importers from the document pnpm reads, and refuses a lockfile it cannot read as one', () => {
    workspace(checkout, ['packages/plain', 'packages/quoted', 'packages/unlisted']);
    const lockfile = path.join(checkout, 'pnpm-lock.yaml');
    const members = ['packages/plain', 'packages/quoted', 'packages/unlisted'];
    const listed = importers(['.', 'packages/plain', "'packages/quoted'"]);

    fs.writeFileSync(lockfile, listed);
    expect(members.map((member) => regenerable(member))).toEqual([true, true, false]);

    fs.writeFileSync(lockfile, `---\n${importers(['packages/unlisted'])}---\n${listed}`);
    expect(members.map((member) => regenerable(member))).toEqual([true, true, false]);

    for (const unreadable of [
      `${listed}---\n${importers(['packages/unlisted'])}`,
      `${listed}  packages/unlisted: {\n`,
      "lockfileVersion: '9.0'\nimporters:\n  - packages/plain\n",
      "lockfileVersion: '9.0'\nimporters:\n  packages/plain: &shared {}\n  packages/quoted: *shared\n",
      `${listed}importers:\n  packages/unlisted: {}\n`,
      "lockfileVersion: '9.0'\nimporters:\n  packages/plain: {}\n  packages/plain: {}\n",
      "lockfileVersion: '9.0'\nimporters:\n  packages/plain: !weird {}\n",
      "lockfileVersion: '9.0'\nimporters:\n  packages/plain:\n",
    ]) {
      fs.writeFileSync(lockfile, unreadable);
      expect(members.map((member) => regenerable(member))).toEqual([false, false, false]);
    }

    fs.writeFileSync(lockfile, listed);
    expect(regenerable('packages/plain', { lockfileMaxBytes: listed.length - 1 })).toBe(false);

    fs.writeFileSync(path.join(checkout, 'recorded.yaml'), listed);
    fs.rmSync(lockfile);
    fs.symlinkSync('recorded.yaml', lockfile);
    expect(regenerable('packages/plain')).toBe(false);
  });

  it('counts a workspace member only when asked to, inside the checkout, with a real manifest and package.json', () => {
    workspace(checkout, ['packages/web', 'packages/nested', 'packages/bare']);
    fs.writeFileSync(
      path.join(checkout, 'pnpm-lock.yaml'),
      importers(['.', 'packages/web', 'packages/nested', 'packages/bare']),
    );
    fs.rmSync(path.join(checkout, 'packages', 'bare', 'package.json'));
    fs.symlinkSync(
      path.join(checkout, 'pnpm-workspace.yaml'),
      path.join(checkout, 'packages', 'nested', 'pnpm-workspace.yaml'),
    );
    fs.mkdirSync(path.join(checkout, 'node_modules'));

    expect(['packages/web', 'packages/nested', 'packages/bare', '.'].map((member) => regenerable(member))).toEqual([
      true,
      false,
      false,
      true,
    ]);
    expect(regenerable('packages/web', null)).toBe(false);

    const manifest = path.join(checkout, 'pnpm-workspace.yaml');
    fs.renameSync(manifest, path.join(root, 'pnpm-workspace.yaml'));
    fs.symlinkSync(path.join(root, 'pnpm-workspace.yaml'), manifest);
    expect(regenerable('packages/web')).toBe(false);

    fs.rmSync(manifest);
    fs.renameSync(path.join(checkout, 'pnpm-lock.yaml'), path.join(root, 'pnpm-lock.yaml'));
    expect(regenerable('packages/web')).toBe(false);
    expect(isRegenerableNodeModules(path.join(checkout, 'node_modules'), checkout, WORKSPACE)).toBe(false);
  });

  it('re-reads a workspace lockfile rewritten to the same size with its mtime set back', async () => {
    workspace(checkout, ['packages/web']);
    const lockfile = path.join(checkout, 'pnpm-lock.yaml');
    const listed = importers(['.', 'packages/web']);
    const dropped = importers(['.', 'packages/xyz']);
    expect(dropped.length).toBe(listed.length);
    fs.writeFileSync(lockfile, listed);
    const stamp = Math.floor(Date.now() / 1000) - 3600;
    fs.utimesSync(lockfile, stamp, stamp);
    const parsed = fs.statSync(lockfile);
    expect(regenerable('packages/web')).toBe(true);

    // The kernel stamps ctime from a coarse clock, so a rewrite within one tick of the parse leaves it unchanged.
    await vi.waitFor(() => {
      fs.writeFileSync(lockfile, dropped);
      fs.utimesSync(lockfile, stamp, stamp);
      expect(fs.statSync(lockfile).ctimeMs).not.toBe(parsed.ctimeMs);
    }, 5000);
    const rewritten = fs.statSync(lockfile);
    expect([rewritten.ino, rewritten.size, rewritten.mtimeMs]).toEqual([parsed.ino, parsed.size, parsed.mtimeMs]);

    expect(regenerable('packages/web')).toBe(false);
  });
});

describe('isWorktreeLocked', () => {
  it('reads the lock marker without Git, and calls an entry with no .git unlocked', () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-locked-')));
    try {
      const plain = path.join(base, 'checkout-tags');
      fs.mkdirSync(plain);
      const clone = path.join(base, 'clone');
      fs.mkdirSync(path.join(clone, '.git'), { recursive: true });
      const admin = path.join(base, 'canonical', '.git', 'worktrees', 'app');
      fs.mkdirSync(admin, { recursive: true });
      const linked = path.join(base, 'linked');
      fs.mkdirSync(linked);
      fs.writeFileSync(path.join(linked, '.git'), `gitdir: ${admin}\n`);
      const garbled = path.join(base, 'garbled');
      fs.mkdirSync(garbled);
      fs.writeFileSync(path.join(garbled, '.git'), 'not a gitfile\n');

      expect([plain, clone, linked].map(isWorktreeLocked)).toEqual([false, false, false]);
      expect(isWorktreeLocked(garbled)).toBe(true);
      const unreadable = path.join(base, 'unreadable');
      fs.mkdirSync(unreadable);
      fs.writeFileSync(path.join(unreadable, '.git'), `gitdir: ${admin}\n`, { mode: 0o000 });
      expect(isWorktreeLocked(unreadable)).toBe(true);
      fs.writeFileSync(path.join(admin, 'locked'), '');
      fs.writeFileSync(path.join(clone, '.git', 'locked'), '');
      expect([linked, clone].map(isWorktreeLocked)).toEqual([true, true]);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('linkedCanonicalGitDir', () => {
  let root: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nc-linked-canonical-')));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const gitfile = (dir: string, body: string) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.git'), body);
    return dir;
  };

  it("names the canonical's .git from a linked worktree's gitfile, read as a file", () => {
    const canonical = path.join(root, 'canonical');
    fs.mkdirSync(canonical);
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: canonical });
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'a'], {
      cwd: canonical,
    });
    const worktree = path.join(root, 'topic', 'app');
    execFileSync('git', ['worktree', 'add', '-q', '--detach', worktree], { cwd: canonical });

    expect(linkedCanonicalGitDir(worktree)).toBe(path.join(canonical, '.git'));
  });

  it('resolves a relative gitdir against the worktree', () => {
    const worktree = gitfile(path.join(root, 'topic', 'app'), 'gitdir: ../../canonical/.git/worktrees/app\n');

    expect(linkedCanonicalGitDir(worktree)).toBe(path.join(root, 'canonical', '.git'));
  });

  it.each([
    ['a clone, whose .git is a directory', (dir: string) => fs.mkdirSync(path.join(dir, '.git'), { recursive: true })],
    ['an admin dir outside a worktrees/ directory', (dir: string) => gitfile(dir, 'gitdir: /elsewhere/admin/app\n')],
    ['a gitfile with no gitdir line', (dir: string) => gitfile(dir, 'not a gitfile\n')],
    [
      'an oversized gitfile',
      (dir: string) => gitfile(dir, `gitdir: /c/.git/worktrees/app\n${'#'.repeat(GITFILE_MAX_BYTES)}`),
    ],
    ['no .git at all', (dir: string) => fs.mkdirSync(dir, { recursive: true })],
  ])('names nothing for %s', (_label, arrange) => {
    const dir = path.join(root, 'checkout');
    arrange(dir);

    expect(linkedCanonicalGitDir(dir)).toBeNull();
  });
});
