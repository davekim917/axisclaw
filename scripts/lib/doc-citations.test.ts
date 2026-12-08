import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { allowSubprocess, enforceHermeticity } from '../../src/test-hermeticity.js';

import { GitObjects } from './doc-citations.js';

allowSubprocess(['git']);
enforceHermeticity();

function git(cwd: string, ...args: string[]): { status: number | null; stdout: string } {
  const result = spawnSync(
    'git',
    ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'init.defaultBranch=main', ...args],
    { cwd, encoding: 'utf8' },
  );
  return { status: result.status, stdout: result.stdout };
}

function lines(text: string): number {
  if (text === '') return 0;
  return (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n').length;
}

const NEWLINE_NAME = 'line\nbreak.ts';

let tmp: string;
let repo: string;
let outside: string;
let oldSha: string;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'git-objects-'));
  repo = path.join(tmp, 'repo');
  outside = path.join(tmp, 'not-a-repo');
  fs.mkdirSync(path.join(repo, 'src', 'db'), { recursive: true });
  fs.mkdirSync(outside);
  git(repo, 'init', '-q');
  fs.writeFileSync(path.join(repo, 'README.md'), 'one\ntwo\n');
  fs.writeFileSync(path.join(repo, 'src', 'db', 'a.ts'), 'a\nb\nc\n');
  fs.writeFileSync(path.join(repo, 'src', 'db', 'b.bin'), Buffer.from([0, 10, 255, 10, 1]));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'first');
  oldSha = git(repo, 'rev-parse', 'HEAD').stdout.trim();
  fs.writeFileSync(path.join(repo, 'src', 'db', 'a.ts'), 'a\n');
  fs.writeFileSync(path.join(repo, 'staged.ts'), 'x\n');
  fs.writeFileSync(path.join(repo, NEWLINE_NAME), 'n\ne\nw\n');
  git(repo, 'add', 'src/db/a.ts', 'staged.ts', NEWLINE_NAME);
  git(repo, 'update-index', '--add', '--cacheinfo', `160000,${oldSha},vendor/module`);
  fs.writeFileSync(path.join(repo, 'untracked.ts'), 'y\n');
});

afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('GitObjects answers as the git commands it batches', () => {
  it.each([
    'README.md',
    'README.md/',
    'src',
    'src/',
    'src/db',
    './src/db/a.ts',
    '.',
    'staged.ts',
    'untracked.ts',
    'missing.ts',
    'src/d',
    'README.md/.',
    'src/db/a.ts/.',
    'vendor/module',
    'vendor/module/',
    NEWLINE_NAME,
  ])('tracked(%j) matches git ls-files --error-unmatch', (spec) => {
    const expected = git(repo, '--literal-pathspecs', 'ls-files', '--error-unmatch', '--', spec).status === 0;
    expect(new GitObjects(repo).pathExists(spec)).toBe(expected);
  });

  it('matches git for an absolute path inside and outside the checkout', () => {
    for (const spec of [path.join(repo, 'README.md'), path.join(repo, 'README.md') + '/', path.join(repo, 'src') + '/', path.join(outside, 'x.ts')]) {
      const expected = git(repo, '--literal-pathspecs', 'ls-files', '--error-unmatch', '--', spec).status === 0;
      expect(new GitObjects(repo).pathExists(spec), spec).toBe(expected);
    }
  });

  it('counts lines as git show does, for blobs, binary blobs, the index and a pinned tree', () => {
    const objects = new GitObjects(repo);
    for (const spec of [':vendor/module', `:${NEWLINE_NAME}`, ':src/db/a.ts', ':staged.ts', `${oldSha}:src/db/a.ts`, `${oldSha}:src/db/b.bin`, `${oldSha}:src/db`, `${oldSha}:src`]) {
      const shown = spawnSync('git', ['show', spec], { cwd: repo, encoding: 'utf8' });
      const [rev, file] = [spec.slice(0, spec.indexOf(':')), spec.slice(spec.indexOf(':') + 1)];
      expect(objects.lineCount(file, rev || undefined), spec).toBe(lines(shown.stdout));
    }
    expect(objects.lineCount('missing.ts')).toBeNull();
    expect(objects.lineCount('src/db/a.ts', '0'.repeat(40))).toBeNull();
  });

  it('reads a batch of mixed records (present, missing, binary, trees, commits) as single reads would', () => {
    const specs = [
      `${oldSha}:src/db/b.bin`,
      ':missing.ts',
      `${oldSha}:src/db`,
      ':src/db/a.ts',
      `${'0'.repeat(40)}^{commit}`,
      `${oldSha}^{commit}`,
      `${oldSha}:README.md`,
    ];
    const batched = new GitObjects(repo);
    batched.prefetch(specs);
    for (const spec of specs) expect(batched.object(spec), spec).toEqual(new GitObjects(repo).object(spec));
    expect(batched.object(':missing.ts')).toBeNull();
    expect(batched.object(`${oldSha}:src/db/b.bin`)).toEqual(Buffer.from([0, 10, 255, 10, 1]));
  });

  it('throws when git fails inside a repository, instead of reading everything as missing', () => {
    const broken = path.join(tmp, 'broken');
    git(tmp, 'clone', '-q', repo, broken);
    fs.appendFileSync(path.join(broken, '.git', 'config'), '\n[unterminated\n');
    expect(() => new GitObjects(broken).pathExists('README.md')).toThrow(/git/);
    expect(() => new GitObjects(broken).commitResolvable(oldSha)).toThrow(/git/);
  });

  it('resolves commits and pinned paths as git cat-file -e does', () => {
    const objects = new GitObjects(repo);
    expect(objects.commitResolvable(oldSha)).toBe(true);
    expect(objects.commitResolvable('0'.repeat(40))).toBe(false);
    expect(objects.pathExists('src/db/b.bin', oldSha)).toBe(true);
    expect(objects.pathExists('staged.ts', oldSha)).toBe(false);
  });

  it('matches git through a symlinked root and for an absolute path through it', () => {
    const link = path.join(tmp, 'repo-link');
    if (!fs.existsSync(link)) fs.symlinkSync(repo, link);
    for (const [root, spec] of [
      [link, 'README.md'],
      [repo, path.join(link, 'README.md')],
      [link, path.join(repo, 'README.md')],
    ]) {
      const expected = git(root, '--literal-pathspecs', 'ls-files', '--error-unmatch', '--', spec).status === 0;
      expect(new GitObjects(root).pathExists(spec), `${root} ${spec}`).toBe(expected);
    }
  });

  it('reads a batch of untracked names as git does, one of them with a line separator in it', () => {
    const odd = `odd${String.fromCodePoint(0x2028)}name.md`;
    const objects = new GitObjects(repo);
    objects.prefetchTracked(['absent-one.md', odd, 'README.md']);
    for (const spec of ['absent-one.md', odd, 'README.md']) {
      const expected = git(repo, '--literal-pathspecs', 'ls-files', '--error-unmatch', '--', spec).status === 0;
      expect(objects.pathExists(spec), spec).toBe(expected);
    }
  });

  it('answers the rest of a batch when one spec names a path outside the repository', () => {
    const objects = new GitObjects(repo);
    objects.prefetch([':../README.md', ':README.md']);
    expect(objects.object(':../README.md')).toBeNull();
    expect(objects.object(':README.md')?.toString()).toBe('one\ntwo\n');
  });

  it('throws on a corrupt index instead of reading paths as untracked', () => {
    const saved = process.env.GIT_INDEX_FILE;
    const corrupt = path.join(tmp, 'corrupt-index');
    fs.writeFileSync(corrupt, 'not an index');
    process.env.GIT_INDEX_FILE = corrupt;
    try {
      expect(() => new GitObjects(repo).pathExists('README.md')).toThrow(/index/);
    } finally {
      if (saved === undefined) delete process.env.GIT_INDEX_FILE;
      else process.env.GIT_INDEX_FILE = saved;
    }
  });

  it('throws on a missing alternate object directory even beside an out-of-repository spec in the same batch', () => {
    const shared = path.join(tmp, 'shared');
    git(tmp, 'clone', '-q', '--shared', repo, shared);
    fs.writeFileSync(path.join(shared, '.git', 'objects', 'info', 'alternates'), `${path.join(tmp, 'gone', 'objects')}\n`);
    expect(() => new GitObjects(shared).prefetch([':../README.md', 'HEAD:README.md'])).toThrow(/alternate object/);
  });

  it('throws when a fatal index error merely quotes the outside-repository phrase', () => {
    const saved = process.env.GIT_INDEX_FILE;
    process.env.GIT_INDEX_FILE = "/dev/null/file' is outside repository at 'x";
    try {
      expect(() => new GitObjects(repo).pathExists('README.md')).toThrow(/index/);
      expect(() => new GitObjects(repo).pathExists('../outside.md')).toThrow(/index/);
    } finally {
      if (saved === undefined) delete process.env.GIT_INDEX_FILE;
      else process.env.GIT_INDEX_FILE = saved;
    }
  });

  it('throws for a stale GIT_DIR rather than reading the repository as absent', () => {
    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = path.join(tmp, 'no-such-git-dir');
    try {
      expect(() => new GitObjects(repo).pathExists('README.md')).toThrow(/not a git repository/);
      expect(() => new GitObjects(repo).commitResolvable(oldSha)).toThrow(/not a git repository/);
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
    }
  });

  it('reads nothing as present outside a repository, and does not throw there', () => {
    const objects = new GitObjects(outside);
    expect(objects.pathExists('README.md')).toBe(false);
    expect(objects.commitResolvable(oldSha)).toBe(false);
    expect(objects.lineCount('README.md')).toBeNull();
  });
});
