import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { allowSubprocess } from '../src/test-hermeticity.js';
import { changedPaths, lintTargets } from './lint-changed.js';

allowSubprocess(['git']);

const present = () => true;

describe('lintTargets', () => {
  it.each([
    ['a source file', ['src/router.ts'], ['src/router.ts']],
    ['each linted root', ['src/a.ts', 'scripts/b.mjs', 'setup/c.ts'], ['src/a.ts', 'scripts/b.mjs', 'setup/c.ts']],
    ['a file outside the linted roots', ['container/agent-runner/src/index.ts', 'dashboard/a.ts'], []],
    ['a file eslint cannot read', ['src/schema.sql', 'docs/a.md', 'scripts/run.sh'], []],
    ['a root-level name that only starts like a root', ['setup.sh', 'src.ts'], []],
    ['a nested tsconfig, which is not the project', ['container/agent-runner/tsconfig.json'], []],
    ['no changes', [], []],
  ])('%s', (_name, changed, expected) => {
    expect(lintTargets(changed, present)).toEqual(expected);
  });

  it('skips a file the change deleted, and lints a rename by its new name', () => {
    const exists = (file: string) => file !== 'src/old.ts' && file !== 'src/gone.ts';
    expect(lintTargets(['src/gone.ts', 'src/old.ts', 'src/new.ts'], exists)).toEqual(['src/new.ts']);
  });

  it.each([
    ['eslint.config.js'],
    ['eslint.config.mjs'],
    ['pnpm-lock.yaml'],
    ['tsconfig.json'],
    ['tsconfig.scripts.json'],
  ])('lints the whole tree when %s changes, even when it is gone', (trigger) => {
    const gone = (file: string) => file !== trigger;
    expect(lintTargets(['docs/a.md', trigger], gone)).toEqual(['src/', 'scripts/', 'setup/']);
  });
});

describe('changedPaths', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  it("lists the commits' changes by default, and the working tree too with worktree", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-changed-'));
    roots.push(root);
    const env = { PATH: process.env.PATH ?? '', HOME: root, GIT_CONFIG_NOSYSTEM: '1' };
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: root, env });
    const put = (file: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    };
    git('init', '-q');
    for (const file of ['src/untouched.ts', 'src/committed.ts', 'src/staged.ts', 'src/unstaged.ts', 'src/deleted.ts']) {
      put(file, 'export {};\n');
    }
    git('add', '.');
    git('commit', '-q', '-m', 'base');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');

    put('src/committed.ts', 'export const a = 1;\n');
    git('commit', '-q', '-am', 'change');
    put('src/staged.ts', 'export const b = 1;\n');
    git('add', 'src/staged.ts');
    put('src/unstaged.ts', 'export const c = 1;\n');
    fs.rmSync(path.join(root, 'src/deleted.ts'));
    put('src/untracked.ts', 'export const d = 1;\n');

    expect(changedPaths(root)).toEqual(['src/committed.ts']);
    expect(changedPaths(root, { worktree: true })).toEqual([
      'src/committed.ts',
      'src/deleted.ts',
      'src/staged.ts',
      'src/unstaged.ts',
      'src/untracked.ts',
    ]);
  });
});
