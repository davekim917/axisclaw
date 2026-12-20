/**
 * The pull_request lane's lint step, and `scripts/test-safe.sh lint`: eslint over the files a change touched since
 * origin/main, committed or not, so an error fails the PR instead of the deploy (the build refuses any lint error). On
 * the production host `pnpm run lint` over the whole tree costs about 170 seconds and 3.3 GB for the host roots, then
 * about 30 seconds and 1.6 GB for the runner's tree; a few changed host files cost about 12 seconds and 1 GB, because
 * typed lint loads a project whole however few files it then checks, and any runner change lints the runner's whole
 * tree. A host change that makes an untouched host file fail gets past this step, to the deploy gate and ci-full.yml.
 *
 * eslint-suppressions.json is the recorded baseline of errors eslint lets through, per file and rule. It may only
 * shrink: an entry that is new or higher than at the merge base, or for a file that does not exist, is refused here,
 * and a file whose entries changed is linted, so a count lowered below what remains fails too.
 *
 *   pnpm exec tsx scripts/lint-changed.ts                    # the PR lane: the commits since origin/main
 *   pnpm exec tsx scripts/lint-changed.ts --worktree         # scripts/test-safe.sh lint: the working tree too
 *   pnpm exec tsx scripts/lint-changed.ts --worktree --all   # scripts/test-safe.sh lint --all: every lint root
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CONTAINER_LINT_ROOT, findLintErrors, formatLintErrors, LINT_ROOTS } from './check-build-clean.js';
import { guardImportFindings, isGuardImportTarget } from './lib/guard-imports.js';

const LINTABLE = /\.(?:[cm]?[jt]s|tsx)$/;
/**
 * Changes that can fail a file the change never touched: the rules, eslint's own version, and which files the
 * TypeScript project (and so typed lint's parser) takes in. A deletion or rename counts by its old name too.
 */
const WHOLE_TREE_TRIGGER = /^(?:eslint\.config\.[cm]?[jt]s|tsconfig[^/]*\.json|pnpm-lock\.yaml|scripts\/eslint\/.+)$/;
/**
 * The same, for the runner's tree alone: its TypeScript project and its installed types. Any change under that tree
 * lints all of it too, since the deploy gate does not, and a changed export can fail an untouched caller there (a
 * now-async function's dropped promise); typed lint loads the whole project either way.
 */
const CONTAINER_TREE_TRIGGER = /^container\/agent-runner\/(?:tsconfig[^/]*\.json|bun\.lock)$/;

export const SUPPRESSIONS_FILE = 'eslint-suppressions.json';

export function lintTargets(changed: string[], exists: (file: string) => boolean): string[] {
  if (changed.some((file) => WHOLE_TREE_TRIGGER.test(file))) return LINT_ROOTS;
  const wholeContainer = changed.some(
    (file) => CONTAINER_TREE_TRIGGER.test(file) || file.startsWith(CONTAINER_LINT_ROOT),
  );
  const files = changed.filter(
    (file) =>
      LINTABLE.test(file) &&
      LINT_ROOTS.some((root) => file.startsWith(root)) &&
      !file.startsWith(CONTAINER_LINT_ROOT) &&
      exists(file),
  );
  return [...new Set(wholeContainer ? [...files, CONTAINER_LINT_ROOT] : files)];
}

/** eslint-suppressions.json's shape: per file, per rule, how many errors eslint lets through. */
export type Suppressions = Record<string, Record<string, { count: number }>>;

/** The files whose entries differ between the two baselines, so that each is linted against its new counts. */
export function changedSuppressionFiles(base: Suppressions | null, head: Suppressions | null): string[] {
  const files = new Set([...Object.keys(base ?? {}), ...Object.keys(head ?? {})]);
  return [...files].filter((file) => JSON.stringify(base?.[file] ?? {}) !== JSON.stringify(head?.[file] ?? {})).sort();
}

/**
 * What the baseline now holds that it may not: an entry for a file that does not exist, which eslint never lints and
 * so never finds stale, leaving its counts to whatever file next takes that path; and an entry that is new or higher
 * than at the merge base. A renamed file keeps its old file's counts once the old file's entry is gone. With no
 * baseline at the merge base there is nothing to compare against: that change is the one that records it.
 */
export function suppressionProblems(
  base: Suppressions | null,
  head: Suppressions,
  renamedFrom: ReadonlyMap<string, string>,
  exists: (file: string) => boolean,
): string[] {
  const problems = Object.keys(head)
    .filter((file) => !exists(file))
    .map((file) => `${file}: no such file, so its entry must go`);
  if (base === null) return problems;
  for (const [file, rules] of Object.entries(head)) {
    const source = renamedFrom.get(file);
    const inherited = source !== undefined && !Object.hasOwn(head, source) ? base[source] : undefined;
    const was = base[file] ?? inherited ?? {};
    for (const [rule, { count }] of Object.entries(rules)) {
      const before = was[rule]?.count ?? 0;
      if (count > before) {
        problems.push(
          before === 0
            ? `${file} ${rule}: ${count} suppressed, none at the merge base`
            : `${file} ${rule}: ${count} suppressed, ${before} at the merge base`,
        );
      }
    }
  }
  return problems;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype;

/** eslint's own shape and nothing else: whatever the comparison cannot read is an error, never "no baseline". */
function parseSuppressions(text: string, where: string): Suppressions {
  const fail = (why: string, cause?: unknown) =>
    new Error(`${SUPPRESSIONS_FILE} at ${where} ${why}`, cause === undefined ? undefined : { cause });
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    throw fail(`is not JSON: ${err instanceof Error ? err.message : String(err)}`, err);
  }
  if (!isPlainObject(value)) throw fail('is not an object of files');
  for (const [file, rules] of Object.entries(value)) {
    if (!isPlainObject(rules)) throw fail(`has no object of rules for ${file}`);
    for (const [rule, entry] of Object.entries(rules)) {
      const count = isPlainObject(entry) && Object.keys(entry).join() === 'count' ? entry.count : undefined;
      if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) {
        throw fail(`has ${file} ${rule} as something other than {"count": <a whole number of at least 0>}`);
      }
    }
  }
  return value as Suppressions;
}

/**
 * The baseline at the merge base with origin/main (null only when it has no such file) and now: at HEAD, or with
 * `worktree` on disk; the renames between them, new name to old; and whether a file exists at that same point. The
 * baseline must be a regular file, since eslint follows a symlink to bytes this comparison would not read.
 */
export function readSuppressions(
  root: string,
  { worktree = false } = {},
): {
  base: Suppressions | null;
  head: Suppressions | null;
  renamedFrom: Map<string, string>;
  exists: (file: string) => boolean;
} {
  const git = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  const atRevision = (rev: string): Suppressions | null => {
    const entry = git(['ls-tree', '-z', rev, '--', SUPPRESSIONS_FILE]).split('\0')[0]!;
    if (entry === '') return null;
    if (!/^100(?:644|755) blob /.test(entry)) throw new Error(`${SUPPRESSIONS_FILE} at ${rev} is not a regular file`);
    return parseSuppressions(git(['show', `${rev}:${SUPPRESSIONS_FILE}`]), rev);
  };
  const base = git(['merge-base', 'HEAD', 'origin/main']).trim();
  const baseline = atRevision(base);
  let head: Suppressions | null;
  let exists: (file: string) => boolean;
  if (worktree) {
    const onDisk = path.join(root, SUPPRESSIONS_FILE);
    const stat = fs.lstatSync(onDisk, { throwIfNoEntry: false });
    if (stat !== undefined && !stat.isFile()) {
      throw new Error(`${SUPPRESSIONS_FILE} in the working tree is not a regular file`);
    }
    head = stat === undefined ? null : parseSuppressions(fs.readFileSync(onDisk, 'utf8'), 'the working tree');
    exists = (file) => fs.existsSync(path.join(root, file));
  } else {
    head = atRevision('HEAD');
    const tracked = new Set(git(['ls-tree', '-r', '-z', '--name-only', 'HEAD']).split('\0'));
    exists = (file) => tracked.has(file);
  }
  const status = git(['diff', '--name-status', '-M', '-z', base, ...(worktree ? [] : ['HEAD'])]).split('\0');
  const renamedFrom = new Map<string, string>();
  for (let i = 0; i < status.length; i++) {
    if (status[i]!.startsWith('R')) {
      renamedFrom.set(status[i + 2]!, status[i + 1]!);
      i += 2;
    } else if (status[i]!.startsWith('C')) {
      i += 2;
    } else if (status[i] !== '') {
      i += 1;
    }
  }
  return { base: baseline, head, renamedFrom, exists };
}

/**
 * The paths changed since the merge base with origin/main: in the commits up to HEAD, or with `worktree` in the
 * working tree, staged or not, plus untracked files. CI's set is the commits' alone, so nothing on the runner's disk
 * can add a file to it or hide a whole-tree trigger.
 */
export function changedPaths(root: string, { worktree = false } = {}): string[] {
  const git = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  const names = (args: string[]) => git(args).split('\0').filter(Boolean);
  const base = git(['merge-base', 'HEAD', 'origin/main']).trim();
  // --no-renames lists a rename as its deletion and its addition, so both names reach lintTargets.
  if (!worktree) return names(['diff', '--name-only', '--no-renames', '-z', base, 'HEAD']);
  const tracked = names(['diff', '--name-only', '--no-renames', '-z', base]);
  const untracked = names(['ls-files', '--others', '--exclude-standard', '-z']);
  return [...new Set([...tracked, ...untracked])].sort();
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function main(args: string[], root: string = REPO_ROOT): number {
  if (args.some((arg) => arg !== '--worktree' && arg !== '--all')) {
    console.error('usage: lint-changed.ts [--worktree] [--all]');
    return 2;
  }
  const worktree = args.includes('--worktree');
  const suppressions = readSuppressions(root, { worktree });
  const problems = suppressionProblems(
    suppressions.base,
    suppressions.head ?? {},
    suppressions.renamedFrom,
    suppressions.exists,
  );
  if (problems.length > 0) {
    console.error(
      `lint-changed: ${SUPPRESSIONS_FILE} may only shrink; fix these errors instead of suppressing them:`,
      ...problems.map((line) => `\n  ${line}`),
    );
    return 1;
  }
  const changed = [
    ...changedPaths(root, { worktree }),
    ...changedSuppressionFiles(suppressions.base, suppressions.head),
  ];
  const guardFindings = changed
    .filter((file) => isGuardImportTarget(file) && fs.existsSync(path.join(root, file)))
    .flatMap((file) => guardImportFindings(file, fs.readFileSync(path.join(root, file), 'utf8')));
  if (guardFindings.length > 0) {
    console.error(
      `lint-changed: ${guardFindings.length} guard-import error(s)`,
      ...guardFindings.map((f) => `\n  ${f.file}:${f.line}  ${f.message}`),
    );
    return 1;
  }
  const targets = args.includes('--all')
    ? LINT_ROOTS
    : lintTargets(changed, (file) => fs.existsSync(path.join(root, file)));
  if (targets.length === 0) {
    console.log('lint-changed: nothing to lint');
    return 0;
  }
  console.log(`lint-changed: ${targets.length} target(s)`);
  const found = findLintErrors(targets, root);
  if (found.failure !== undefined) console.error(`lint-changed: eslint ${found.failure}`);
  if (found.errors.length > 0) {
    console.error(
      `lint-changed: ${found.errors.length} error(s)`,
      ...['', ...formatLintErrors(found.errors)].map((l) => `\n${l}`),
    );
  }
  return found.failure === undefined && found.errors.length === 0 ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exit(main(process.argv.slice(2)));
