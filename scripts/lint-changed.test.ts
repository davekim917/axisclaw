import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { allowSubprocess } from '../src/test-hermeticity.js';
import {
  changedPaths,
  changedSuppressionFiles,
  lintTargets,
  main,
  readSuppressions,
  suppressionProblems,
  type Suppressions,
} from './lint-changed.js';

allowSubprocess(['git']);

const present = () => true;

describe('lintTargets', () => {
  it.each([
    ['a source file', ['src/router.ts'], ['src/router.ts']],
    [
      'each linted root',
      ['src/a.ts', 'scripts/b.mjs', 'setup/c.ts', 'container/agent-runner/src/d.ts'],
      ['src/a.ts', 'scripts/b.mjs', 'setup/c.ts', 'container/agent-runner/src/'],
    ],
    [
      'a container-only change, which once linted nothing',
      [
        'container/agent-runner/src/mcp-tools/self-mod.ts',
        'container/agent-runner/src/providers/model-vocabulary.test.ts',
        'docs/opencode-vault-credentials.md',
        'src/upstream-ratchet.json',
      ],
      ['container/agent-runner/src/'],
    ],
    [
      "a runner export's change, which can fail a caller it never touched",
      ['container/agent-runner/src/guard-core-paths.ts'],
      ['container/agent-runner/src/'],
    ],
    [
      'a runner change eslint cannot read itself',
      ['container/agent-runner/src/data.json'],
      ['container/agent-runner/src/'],
    ],
    [
      'a file outside the linted roots',
      ['container/skills/a/b.ts', 'container/agent-runner/c.ts', 'dashboard/a.ts'],
      [],
    ],
    ['a file eslint cannot read', ['src/schema.sql', 'docs/a.md', 'scripts/run.sh'], []],
    ['a root-level name that only starts like a root', ['setup.sh', 'src.ts'], []],
    ['a nested tsconfig outside the runner, which is not a linted project', ['container/skills/a/tsconfig.json'], []],
    [
      "the runner's tsconfig, which lints the runner's tree alone",
      ['container/agent-runner/tsconfig.json', 'container/agent-runner/src/a.ts', 'src/b.ts'],
      ['src/b.ts', 'container/agent-runner/src/'],
    ],
    [
      "the runner's lockfile, which sets its types",
      ['container/agent-runner/bun.lock'],
      ['container/agent-runner/src/'],
    ],
    ['no changes', [], []],
  ])('%s', (_name, changed, expected) => {
    expect(lintTargets(changed, present)).toEqual(expected);
  });

  it("skips a file the change deleted, lints a rename by its new name, and lints the runner's tree for a deleted runner file", () => {
    const exists = (file: string) => file !== 'src/old.ts' && file !== 'src/gone.ts';
    expect(lintTargets(['src/gone.ts', 'src/old.ts', 'src/new.ts'], exists)).toEqual(['src/new.ts']);
    expect(lintTargets(['container/agent-runner/src/gone.ts'], () => false)).toEqual(['container/agent-runner/src/']);
  });

  it.each([
    ['eslint.config.js'],
    ['eslint.config.mjs'],
    ['pnpm-lock.yaml'],
    ['tsconfig.json'],
    ['tsconfig.scripts.json'],
    ['scripts/eslint/no-catch-all.js'],
  ])('lints the whole tree when %s changes, even when it is gone', (trigger) => {
    const gone = (file: string) => file !== trigger;
    expect(lintTargets(['docs/a.md', trigger], gone)).toEqual([
      'src/',
      'scripts/',
      'setup/',
      'container/agent-runner/src/',
    ]);
  });
});

describe('the suppression baseline', () => {
  const entry = (count: number) => ({ count });
  const base: Suppressions = {
    'src/a.ts': { 'no-catch-all/no-catch-all': entry(3) },
    'src/b.ts': { 'preserve-caught-error': entry(1) },
  };
  const present =
    (...files: string[]) =>
    (file: string) =>
      files.includes(file);

  it.each<[string, Suppressions, Map<string, string>, (file: string) => boolean, string[]]>([
    ['an unchanged baseline', base, new Map(), present('src/a.ts', 'src/b.ts'), []],
    [
      'a lowered count and a dropped file',
      { 'src/a.ts': { 'no-catch-all/no-catch-all': entry(2) } },
      new Map(),
      present('src/a.ts', 'src/b.ts'),
      [],
    ],
    [
      'a raised count',
      { ...base, 'src/a.ts': { 'no-catch-all/no-catch-all': entry(4) } },
      new Map(),
      present('src/a.ts', 'src/b.ts'),
      ['src/a.ts no-catch-all/no-catch-all: 4 suppressed, 3 at the merge base'],
    ],
    [
      'a new rule in a file already listed',
      { ...base, 'src/b.ts': { 'preserve-caught-error': entry(1), 'prefer-const': entry(1) } },
      new Map(),
      present('src/a.ts', 'src/b.ts'),
      ['src/b.ts prefer-const: 1 suppressed, none at the merge base'],
    ],
    [
      'a new file',
      { ...base, 'src/c.ts': { 'no-catch-all/no-catch-all': entry(1) } },
      new Map(),
      present('src/a.ts', 'src/b.ts', 'src/c.ts'),
      ['src/c.ts no-catch-all/no-catch-all: 1 suppressed, none at the merge base'],
    ],
    [
      'a renamed file keeping its counts',
      { 'src/moved.ts': { 'no-catch-all/no-catch-all': entry(3) }, 'src/b.ts': base['src/b.ts']! },
      new Map([['src/moved.ts', 'src/a.ts']]),
      present('src/moved.ts', 'src/b.ts'),
      [],
    ],
    [
      'a renamed file raising its count',
      { 'src/moved.ts': { 'no-catch-all/no-catch-all': entry(4) } },
      new Map([['src/moved.ts', 'src/a.ts']]),
      present('src/moved.ts', 'src/b.ts'),
      ['src/moved.ts no-catch-all/no-catch-all: 4 suppressed, 3 at the merge base'],
    ],
    [
      "a renamed file whose old entry stays, which would hand the old path's counts to whatever comes next",
      { ...base, 'src/moved.ts': { 'no-catch-all/no-catch-all': entry(3) } },
      new Map([['src/moved.ts', 'src/a.ts']]),
      present('src/moved.ts', 'src/b.ts'),
      [
        'src/a.ts: no such file, so its entry must go',
        'src/moved.ts no-catch-all/no-catch-all: 3 suppressed, none at the merge base',
      ],
    ],
    [
      'a deleted file whose entry stays',
      base,
      new Map(),
      present('src/a.ts'),
      ['src/b.ts: no such file, so its entry must go'],
    ],
  ])('suppressionProblems: %s', (_name, head, renamedFrom, exists, expected) => {
    expect(suppressionProblems(base, head, renamedFrom, exists)).toEqual(expected);
  });

  it('suppressionProblems accepts any counts when the merge base has none, but not an entry for a missing file', () => {
    expect(suppressionProblems(null, base, new Map(), present('src/a.ts', 'src/b.ts'))).toEqual([]);
    expect(suppressionProblems(null, base, new Map(), present('src/a.ts'))).toEqual([
      'src/b.ts: no such file, so its entry must go',
    ]);
  });

  it('changedSuppressionFiles names each file whose entries differ, so each is linted against its new counts', () => {
    const head: Suppressions = {
      'src/a.ts': { 'no-catch-all/no-catch-all': entry(2) },
      'src/c.ts': { 'prefer-const': entry(1) },
    };
    expect(changedSuppressionFiles(base, head)).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
    expect(changedSuppressionFiles(base, base)).toEqual([]);
    expect(changedSuppressionFiles(base, null)).toEqual(['src/a.ts', 'src/b.ts']);
  });
});

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-changed-'));
  roots.push(root);
  const env = { PATH: process.env.PATH ?? '', HOME: root, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: root, env });
  const put = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  return { root, git, put };
}

describe('changedPaths', () => {
  it("lists the commits' changes by default, and the working tree too with worktree", () => {
    const { root, git, put } = fixture();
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

describe('readSuppressions', () => {
  const baseline = (count: number) => JSON.stringify({ 'src/a.ts': { 'prefer-const': { count } } });

  it('reads the baseline at the merge base and at HEAD or on disk, and maps renames to their old names', () => {
    const { root, git, put } = fixture();
    git('init', '-q');
    put('src/a.ts', 'export const a = 1;\nexport const long = "the same body, so git sees a rename";\n');
    git('add', '.');
    git('commit', '-q', '-m', 'base without a baseline');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');

    put('eslint-suppressions.json', baseline(2));
    git('add', '.');
    git('commit', '-q', '-m', 'record the baseline');
    const first = readSuppressions(root);
    expect([first.base, first.head, first.renamedFrom]).toEqual([null, JSON.parse(baseline(2)), new Map()]);

    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    git('mv', 'src/a.ts', 'src/b.ts');
    git('commit', '-q', '-m', 'rename');
    put('eslint-suppressions.json', baseline(5));
    put('src/untracked.ts', 'export {};\n');
    const committed = readSuppressions(root);
    expect([committed.base, committed.head, committed.renamedFrom]).toEqual([
      JSON.parse(baseline(2)),
      JSON.parse(baseline(2)),
      new Map([['src/b.ts', 'src/a.ts']]),
    ]);
    expect(['src/a.ts', 'src/b.ts', 'src/untracked.ts'].map(committed.exists)).toEqual([false, true, false]);
    const worktree = readSuppressions(root, { worktree: true });
    expect(worktree.head).toEqual(JSON.parse(baseline(5)));
    expect(['src/a.ts', 'src/b.ts', 'src/untracked.ts'].map(worktree.exists)).toEqual([false, true, true]);
  });

  it.each([
    ['null', 'null', 'is not an object of files'],
    ['a list', '[]', 'is not an object of files'],
    ['a file with no rule object', '{"src/a.ts": 3}', 'has no object of rules for src/a.ts'],
    ['a negative count', '{"src/a.ts": {"prefer-const": {"count": -1}}}', 'src/a.ts prefer-const as something other'],
    [
      'a fractional count',
      '{"src/a.ts": {"prefer-const": {"count": 1.5}}}',
      'src/a.ts prefer-const as something other',
    ],
    [
      'an extra key',
      '{"src/a.ts": {"prefer-const": {"count": 1, "x": 1}}}',
      'src/a.ts prefer-const as something other',
    ],
  ])('refuses a committed baseline that is %s, never reading it as no baseline', (_name, text, message) => {
    const { root, git, put } = fixture();
    git('init', '-q');
    put('src/a.ts', 'export {};\n');
    git('add', '.');
    git('commit', '-q', '-m', 'base');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    put('eslint-suppressions.json', text);
    git('add', '.');
    git('commit', '-q', '-m', 'baseline');
    expect(() => readSuppressions(root)).toThrow(message);
    expect(() => readSuppressions(root, { worktree: true })).toThrow(message);
  });

  it('refuses a baseline that is a symlink, committed or on disk, since eslint follows it to bytes never compared', () => {
    const { root, git, put } = fixture();
    git('init', '-q');
    put('src/a.ts', 'export {};\n');
    git('add', '.');
    git('commit', '-q', '-m', 'base');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    put('elsewhere.json', baseline(9));
    fs.symlinkSync('elsewhere.json', path.join(root, 'eslint-suppressions.json'));
    git('add', '.');
    git('commit', '-q', '-m', 'symlinked baseline');
    expect(() => readSuppressions(root)).toThrow('eslint-suppressions.json at HEAD is not a regular file');
    expect(() => readSuppressions(root, { worktree: true })).toThrow(
      'eslint-suppressions.json in the working tree is not a regular file',
    );
  });
});

describe('main', () => {
  it.each([[[]], [['--worktree']], [['--worktree', '--all']]])(
    'refuses a suppression count raised since the merge base, before eslint runs, with %j',
    (args) => {
      const { root, git, put } = fixture();
      const baseline = (count: number) => JSON.stringify({ 'src/a.ts': { 'prefer-const': { count } } });
      git('init', '-q');
      put('src/a.ts', 'export {};\n');
      put('eslint-suppressions.json', baseline(1));
      git('add', '.');
      git('commit', '-q', '-m', 'base');
      git('update-ref', 'refs/remotes/origin/main', 'HEAD');
      put('eslint-suppressions.json', baseline(2));
      git('commit', '-q', '-am', 'raise');

      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        expect(main(args, root)).toBe(1);
        expect(errors.mock.calls.flat().join(' ')).toContain(
          'src/a.ts prefer-const: 2 suppressed, 1 at the merge base',
        );
      } finally {
        errors.mockRestore();
      }
    },
  );
});
