import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';

import { allowSubprocess } from '../src/test-hermeticity.js';
import { isLivePathInput, main } from './live-path-changed.js';

allowSubprocess(['git']);

const REPO_ROOT = path.resolve(__dirname, '..');
const RUNNER = path.join(REPO_ROOT, 'container/agent-runner');

function importedFile(target: string): string {
  const found = [target, target.replace(/\.js$/, '.ts')].find((file) =>
    fs.statSync(file, { throwIfNoEntry: false })?.isFile(),
  );
  if (found === undefined) throw new Error(`cannot follow the import of ${target}`);
  return found;
}

/**
 * What the live-path tests reach, each with the file that reaches it: every import, followed through the repository,
 * and every relative path in a string, or in the strings of one call such as path.join, that names something there,
 * which is how they read a file. A directory ends in /.
 */
function reachedFiles(): Map<string, string> {
  const entries = fs
    .readdirSync(path.join(RUNNER, 'src'), { recursive: true, encoding: 'utf8' })
    .filter((file) => /live-path[^/]*\.test\.ts$/.test(file))
    .map((file) => path.join(RUNNER, 'src', file));
  entries.push(path.join(RUNNER, 'src/test-hermeticity.ts'), path.join(RUNNER, 'scripts/provision-opencode2.ts'));
  const reached = new Map(entries.map((file) => [file, file]));
  for (const file of reached.keys()) {
    if (!/\.[cm]?[jt]s$/.test(file)) continue;
    const visit = (node: ts.Node): void => {
      if (ts.isStringLiteralLike(node) && /^\.\.?(?:\/|$)/.test(node.text)) {
        const { parent } = node;
        const isImport =
          ts.isImportDeclaration(parent) ||
          ts.isExportDeclaration(parent) ||
          (ts.isCallExpression(parent) && parent.expression.kind === ts.SyntaxKind.ImportKeyword);
        const parts = ts.isCallExpression(parent)
          ? parent.arguments.slice(parent.arguments.indexOf(node)).filter(ts.isStringLiteralLike)
          : [node];
        const target = path.resolve(path.dirname(file), ...parts.map((part) => part.text));
        const isDirectory = fs.statSync(target, { throwIfNoEntry: false })?.isDirectory();
        const named = isImport ? importedFile(target) : isDirectory ? `${target}/` : target;
        if (target !== REPO_ROOT && fs.existsSync(named) && !reached.has(named)) reached.set(named, file);
      }
      ts.forEachChild(node, visit);
    };
    visit(ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.ES2022, true));
  }
  const relative = (file: string) => file.slice(REPO_ROOT.length + 1);
  return new Map([...reached].map(([file, from]) => [relative(file), relative(from)]));
}

describe('the filter of the pull request lane covers what the provider live-path tests reach', () => {
  it('leaves out no file they import or read', () => {
    const reached = reachedFiles();
    expect([...reached.keys()]).toEqual(
      expect.arrayContaining([
        'src/log.ts',
        'container/Dockerfile',
        'container/opencode2-models.json.gz',
        'container/skills/pr-review-loop/scripts/',
      ]),
    );
    const missed = [...reached].filter(([file]) => !isLivePathInput(file)).map(([file, from]) => `${file} <- ${from}`);
    expect(missed, 'add each to INPUTS in scripts/live-path-changed.ts').toEqual([]);
  }, 60_000);
});

describe('live-path-changed', () => {
  let repo = '';
  afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

  /** A branch that changes these files since origin/main, and the bun calls the step makes on it. */
  function callsFor(files: string[], status = 0): { calls: string[]; exit: number } {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'live-path-changed-'));
    const env = { PATH: process.env.PATH ?? '', HOME: repo, GIT_CONFIG_NOSYSTEM: '1' };
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo, env });
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'base');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    for (const file of files) {
      fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
      fs.writeFileSync(path.join(repo, file), 'x');
    }
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', 'change');
    const calls: string[] = [];
    const exit = main(repo, (args) => {
      calls.push(args.join(' '));
      return status;
    });
    return { calls, exit };
  }
  const RUN = ['scripts/provision-opencode2.ts', 'run test:live-path'];

  it.each([
    ['nothing the tests reach', ['src/router.ts', 'docs/a.md', 'README.md', 'container/skills/other/SKILL.md'], []],
    ['one file they may reach among others', ['docs/a.md', 'container/agent-runner/src/poll-loop.ts'], RUN],
    ['a host file they import', ['src/flag-parser.ts'], RUN],
    ['the workflow itself', ['.github/workflows/ci.yml'], RUN],
    ['how files are checked out', ['.gitattributes'], RUN],
    ['no file at all', [], RUN],
  ])('on a change of %s', (_case, files, calls) => {
    expect(callsFor(files)).toEqual({ calls, exit: 0 });
  });

  it('fails with the first command that fails', () => {
    expect(callsFor(['container/Dockerfile'], 3)).toEqual({ calls: RUN.slice(0, 1), exit: 3 });
  });
});
