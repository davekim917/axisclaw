/**
 * The read-only git proof that a checkout holds nothing worth keeping. Kept apart from worktree cleanup, which reaches
 * the container runner and the central DB, so the git sandbox can load it alone (src/checkout-proof-sandbox-entry.ts):
 * its Git runs only there, never on the host.
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

import { isMap, isScalar, parseAllDocuments, type YAMLMap } from 'yaml';

import { containedRealpath, openContainedFile, readOpenFile } from './contained-fs.js';
import { log } from './log.js';
import { safeGitArgs, safeGitEnv, safeGitFilterNames } from './safe-git.js';

// May we recursively delete this from a live checkout? A wrong entry destroys the only copy, so only names
// whose contents are reconstructible from a version-controlled file belong here. Deliberately excluded: `dist`,
// `build`, `.next`, `coverage` (often tracked, may hold uncommitted output), `.cache` (means anything), and
// `.venv`/`venv` (an ad-hoc `pip install` venv is unique state; do not re-add it as "just a cache").
// `__pycache__` qualifies: PEP 3147 bytecode is not importable without its `.py`, so it is never the only copy.
export const REGENERABLE_SWEEP_DIR_NAMES: ReadonlySet<string> = new Set<string>([
  'node_modules',
  '.pnpm-store',
  '.turbo',
  '__pycache__',
]);

/**
 * A lockfile proves a recorded state, not the current tree (`--no-save` packages are lost). `bun.lockb` and
 * `npm-shrinkwrap.json` are omitted on purpose: omission only ever preserves a tree.
 */
const NODE_MODULES_REPRODUCERS = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock'];
const PNPM_WORKSPACE_MANIFEST = 'pnpm-workspace.yaml';
const PNPM_LOCKFILE = 'pnpm-lock.yaml';
const PNPM_IMPORTERS_MEMO_MAX_KEYS = 200_000;
const pnpmImportersMemo = new Map<string, { signature: string; importers: ReadonlySet<string> | null }>();
let pnpmImportersMemoKeys = 0;

function isRegularFile(file: string): boolean {
  try {
    return fs.lstatSync(file).isFile();
  } catch {
    return false;
  }
}

function readCheckoutFile(
  realRoot: string,
  file: string,
  maxBytes: number,
  reuse?: (stat: fs.Stats) => boolean,
): { text: string | null; stat: fs.Stats } | null {
  const opened = openContainedFile(realRoot, file);
  if ('refused' in opened) return null;
  try {
    // After the open, so a swap either way between the two leaves different inodes.
    const named = fs.lstatSync(file);
    if (!named.isFile() || named.dev !== opened.stat.dev || named.ino !== opened.stat.ino) return null;
    if (reuse?.(opened.stat)) return { text: null, stat: opened.stat };
    if (opened.stat.size > maxBytes) return null;
    return { text: readOpenFile(opened.fd, opened.stat.size).toString('utf8'), stat: opened.stat };
  } catch {
    return null;
  } finally {
    fs.closeSync(opened.fd);
  }
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** pnpm rejects a duplicate key; `uniqueKeys: false` hands that check to this linear one. */
function hasDistinctScalarKeys(map: YAMLMap): boolean {
  const keys = new Set<unknown>();
  for (const item of map.items) {
    if (!isScalar(item.key) || keys.has(item.key.value)) return false;
    keys.add(item.key.value);
  }
  return true;
}

/**
 * The `importers:` keys of the lockfile document pnpm reads, or `null` for anything it would not read as one. A file
 * that opens with `---` carries pnpm's env lockfile first, and the lockfile proper follows the next `---` line.
 */
function lockfileImporters(text: string): ReadonlySet<string> | null {
  const separator = text.startsWith('---\n') ? text.indexOf('\n---\n', 4) : -1;
  const main = separator < 0 ? text : text.slice(separator + 5);
  // uniqueKeys: the duplicate-key check compares every key with each earlier one, and the file is container-written.
  const documents = parseAllDocuments(main, { uniqueKeys: false, logLevel: 'silent' });
  if (!Array.isArray(documents) || documents.length !== 1) return null;
  const document = documents[0]!;
  if (document.errors.length > 0 || document.warnings.length > 0) return null;
  if (!isMap(document.contents) || !hasDistinctScalarKeys(document.contents)) return null;
  const importersNode = document.contents.get('importers', true);
  if (!isMap(importersNode) || !hasDistinctScalarKeys(importersNode)) return null;
  let lockfile: unknown;
  try {
    lockfile = document.toJS({ maxAliasCount: 0 });
  } catch {
    return null;
  }
  const importers = isRecord(lockfile) ? lockfile.importers : undefined;
  if (!isRecord(importers) || !Object.values(importers).every(isRecord)) return null;
  return new Set(Object.keys(importers));
}

function pnpmImporters(realRoot: string, lockfile: string, maxBytes: number): ReadonlySet<string> | null {
  // ctime too: a rewrite can keep the size and set the mtime back, but not the ctime.
  const signatureOf = (stat: fs.Stats): string =>
    `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  const memo = pnpmImportersMemo.get(lockfile);
  const contained = readCheckoutFile(realRoot, lockfile, maxBytes, (stat) => memo?.signature === signatureOf(stat));
  if (!contained) return null;
  if (contained.text === null) return memo!.importers;
  const importers = lockfileImporters(contained.text);
  const cost = 1 + (importers?.size ?? 0);
  if (cost > PNPM_IMPORTERS_MEMO_MAX_KEYS) return importers;
  if (pnpmImportersMemoKeys + cost > PNPM_IMPORTERS_MEMO_MAX_KEYS) {
    pnpmImportersMemo.clear();
    pnpmImportersMemoKeys = 0;
  }
  pnpmImportersMemoKeys += cost;
  pnpmImportersMemo.set(lockfile, { signature: signatureOf(contained.stat), importers });
  return importers;
}

/** A pnpm workspace member counts when its workspace lockfile lists it; `lockfileMaxBytes` bounds that parse. */
export interface WorkspaceImporterCheck {
  lockfileMaxBytes: number;
}

/**
 * A lockfile does not record that a tree was a link, so the tree must be a real directory. With `workspace` null only
 * a lockfile beside the tree counts.
 */
export function isRegenerableNodeModules(
  nodeModulesDir: string,
  root: string,
  workspace: WorkspaceImporterCheck | null,
): boolean {
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    return false;
  }
  const lexicalPackageDir = path.dirname(path.resolve(nodeModulesDir));
  const inRoot = path.relative(path.resolve(root), lexicalPackageDir);
  if (inRoot.startsWith('..') || path.isAbsolute(inRoot)) return false;
  const packageDir = containedRealpath(realRoot, lexicalPackageDir);
  if (packageDir !== path.join(realRoot, inRoot)) return false;
  try {
    if (!fs.lstatSync(path.join(packageDir, path.basename(nodeModulesDir))).isDirectory()) return false;
  } catch {
    return false;
  }
  if (NODE_MODULES_REPRODUCERS.some((lockfile) => isRegularFile(path.join(packageDir, lockfile)))) return true;
  if (workspace === null || !isRegularFile(path.join(packageDir, 'package.json'))) return false;
  for (let dir = packageDir; isInside(realRoot, dir); dir = path.dirname(dir)) {
    let manifest: fs.Stats | undefined;
    try {
      manifest = fs.lstatSync(path.join(dir, PNPM_WORKSPACE_MANIFEST));
    } catch {
      manifest = undefined;
    }
    if (manifest) {
      if (!manifest.isFile()) return false;
      const member = path.relative(dir, packageDir).split(path.sep).join('/') || '.';
      return pnpmImporters(realRoot, path.join(dir, PNPM_LOCKFILE), workspace.lockfileMaxBytes)?.has(member) ?? false;
    }
    if (dir === realRoot) break;
  }
  return false;
}

function git(
  cwd: string,
  args: string[],
  env: NodeJS.ProcessEnv = {},
  filterNames: readonly string[] = [],
  input?: string,
): string | null {
  try {
    return gitOrThrow(cwd, args, env, filterNames, input);
  } catch {
    return null;
  }
}

function gitOrThrow(
  cwd: string,
  args: string[],
  env: NodeJS.ProcessEnv = {},
  filterNames: readonly string[] = [],
  input?: string,
): string {
  return execFileSync('git', safeGitArgs(args, undefined, filterNames), {
    cwd,
    env: safeGitEnv(env),
    encoding: 'utf8',
    input,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    timeout: 30_000,
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
}

/**
 * Git's environment for a question about exactly one checkout. With a missing or corrupt `.git`, discovery would
 * walk up into the install's own checkout (`data/` sits inside it); the ceiling makes such a checkout unprovable.
 */
export function checkoutGitEnv(dir: string): NodeJS.ProcessEnv {
  return { GIT_CEILING_DIRECTORIES: path.dirname(path.resolve(dir)) };
}

/**
 * Every filter the repository's effective config defines, so safeGitArgs can neutralize each by name; `null` when
 * the config cannot be read. A clone's `.git` is container-writable, and `status` runs clean filters.
 */
export function repositoryFilterNames(dir: string, env: NodeJS.ProcessEnv): string[] | null {
  try {
    return readRepositoryFilterNames(dir, env);
  } catch {
    return null;
  }
}

/** The same read, failing with Git's own error, so a caller can tell a killed or timed-out git from a refusal. */
export function readRepositoryFilterNames(dir: string, env: NodeJS.ProcessEnv): string[] {
  return safeGitFilterNames(gitOrThrow(dir, ['rev-parse', '--absolute-git-dir'], env), dir);
}

/**
 * Directory names under a topic's worktrees root, `[]` on ENOENT, or `null` on any other read failure: an
 * unreadable fleet must not look like a collected one. The caller counts it.
 */
export function safeDirectories(directory: string): string[] | null {
  try {
    return fs
      .readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
      .map((entry) => entry.name)
      .sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    log.warn('Worktree cleanup: worktrees root unreadable; preserving its topic', { directory, err });
    return null;
  }
}

/**
 * Ignored output a clean, fully pushed checkout may take to the trash beyond REGENERABLE_SWEEP_DIR_NAMES. A build tree
 * must sit beside the tracked manifest that rebuilds it and hold only listed compiler output: no extension an export
 * could also use (json, html, csv, sql, text, images), and no asset a build only copies (fonts, wasm), which may exist
 * nowhere else. A `.map` passes only as a source map named after its file, because a level editor exports standalone
 * `.map` files; in `logs/` only dbt's own rotating `dbt.log` passes.
 */
const DIST_EXTENSIONS = [
  '.cjs',
  '.cjs.map',
  '.css',
  '.css.map',
  '.d.cts',
  '.d.cts.map',
  '.d.mts',
  '.d.mts.map',
  '.d.ts',
  '.d.ts.map',
  '.js',
  '.js.map',
  '.mjs',
  '.mjs.map',
  '.tsbuildinfo',
];
interface OutputTree {
  manifest: string | null;
  /** `relative` is the path inside the tree. */
  accepts: (relative: string, isDirectory: boolean) => boolean;
  refused: (name: string) => boolean;
}
const basenameOf = (relative: string) => relative.slice(relative.lastIndexOf('/') + 1).toLowerCase();
const buildTree = (manifest: string, written: (lowerName: string) => boolean): OutputTree => ({
  manifest,
  accepts: (relative, isDirectory) => isDirectory || written(basenameOf(relative)),
  refused: (name) => name.startsWith('.'),
});
/**
 * Second to a cache tree's layout: a layout lists only its tool's names, and these refuse even where a pattern would
 * take them, since a bundle or pack file is a repository's contents.
 */
const GIT_DATA_NAMES: ReadonlySet<string> = new Set([
  '.git',
  'HEAD',
  'commondir',
  'gitdir',
  'objects',
  'packed-refs',
  'refs',
]);
const GIT_DATA_SUFFIXES = ['.bundle', '.idx', '.pack'];
const cacheTree = (directories: RegExp, files: RegExp): OutputTree => ({
  manifest: null,
  accepts: (relative, isDirectory) => (isDirectory ? directories : files).test(relative),
  refused: (name) =>
    GIT_DATA_NAMES.has(name) || GIT_DATA_SUFFIXES.some((suffix) => name.toLowerCase().endsWith(suffix)),
});
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const NOTHING = /(?!)/;
const OUTPUT_TREES: ReadonlyMap<string, OutputTree> = new Map([
  ['dist', buildTree('package.json', (name) => DIST_EXTENSIONS.some((extension) => name.endsWith(extension)))],
  ['logs', buildTree('dbt_project.yml', (name) => /^dbt\.log(\.\d+)?$/.test(name))],
  [
    'allure-results',
    cacheTree(NOTHING, new RegExp(`^${UUID}-(result\\.json|container\\.json|attachment(\\.[a-z0-9]+)?)$`)),
  ],
  [
    '.pytest_cache',
    cacheTree(/^v(\/cache)?$/, /^(\.gitignore|CACHEDIR\.TAG|README\.md|v\/cache\/(lastfailed|nodeids|stepwise))$/),
  ],
  ['.ruff_cache', cacheTree(/^\d+\.\d+\.\d+$/, /^(\.gitignore|CACHEDIR\.TAG|\d+\.\d+\.\d+\/\d+)$/)],
]);

const RECLAIM_IGNORABLE_FILE_SUFFIX = '.tsbuildinfo';

/** A bound on the proof's walk and lockfile parse; a larger tree or lockfile is unprovable. */
export interface ProofBudget {
  entries: number;
  lockfileBytes: number;
}
export const WORKER_BUDGET: Readonly<ProofBudget> = { entries: 2_000_000, lockfileBytes: 32 * 1024 * 1024 };

/**
 * Names from git and from `opendir` reach us as UTF-8, so an invalid byte decodes to U+FFFD and the path can name
 * another directory.
 */
const UNDECODABLE = '\uFFFD';

const OVER_BUDGET = Symbol('over budget');

function firstUnlistedFile(
  root: string,
  tree: OutputTree,
  budget: { remaining: number },
): string | null | typeof OVER_BUDGET {
  const stack = [''];
  while (stack.length > 0) {
    const relative = stack.pop()!;
    let dir: fs.Dir;
    try {
      dir = fs.opendirSync(path.join(root, relative));
    } catch {
      return relative || '.';
    }
    try {
      for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
        if (--budget.remaining < 0) return OVER_BUDGET;
        const child = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.name.includes(UNDECODABLE) || tree.refused(entry.name)) return child;
        if (entry.isDirectory() && !entry.isSymbolicLink()) {
          if (!tree.accepts(child, true)) return child;
          stack.push(child);
          continue;
        }
        if (!entry.isFile() || !tree.accepts(child, false)) return child;
      }
    } catch {
      return relative || '.';
    } finally {
      dir.closeSync();
    }
  }
  return null;
}

interface IgnoredEntryChecks {
  isIgnoredDirectory: (entry: string) => boolean;
  isTracked: (file: string) => boolean;
  scanBudget: { remaining: number };
  workspace: WorkspaceImporterCheck;
}

interface IgnoredEntryRefusal {
  reason: 'ignored-files' | 'unlisted-output-file';
  path: string;
}

/**
 * `entry` is a porcelain path. Git collapses a directory to one `dir/` entry when it is ignored, and also when it is
 * not but everything in it is, so a listed name counts only once `isIgnoredDirectory` says the directory itself is.
 * That question goes without the trailing slash: `check-ignore dir/` also matches `dir/*`, which ignores only the
 * contents.
 */
function ignoredEntryRefusal(dir: string, entry: string, checks: IgnoredEntryChecks): IgnoredEntryRefusal | null {
  const kept: IgnoredEntryRefusal = { reason: 'ignored-files', path: entry };
  const segments = entry.split('/').filter(Boolean);
  if (entry.includes(UNDECODABLE)) return kept;
  const regenerable = segments.findIndex((segment) => REGENERABLE_SWEEP_DIR_NAMES.has(segment));
  const treeAt =
    regenerable < 0 && entry.endsWith('/') && OUTPUT_TREES.has(segments.at(-1) ?? '') ? segments.length - 1 : -1;
  const hidden = (segment: string, index: number) =>
    segment.startsWith('.') && !REGENERABLE_SWEEP_DIR_NAMES.has(segment) && index !== treeAt;
  if (segments.some(hidden)) return kept;
  if (regenerable >= 0) {
    if (segments[regenerable] !== 'node_modules') return null;
    const nodeModules = path.join(dir, ...segments.slice(0, regenerable + 1));
    return isRegenerableNodeModules(nodeModules, dir, checks.workspace) ? null : kept;
  }
  if (!entry.endsWith('/')) return segments.at(-1)?.endsWith(RECLAIM_IGNORABLE_FILE_SUFFIX) ? null : kept;
  const tree = OUTPUT_TREES.get(segments.at(-1) ?? '');
  if (tree === undefined || !checks.isIgnoredDirectory(entry.slice(0, -1))) return kept;
  if (tree.manifest !== null) {
    const manifestPath = [...segments.slice(0, -1), tree.manifest].join('/');
    if (!checks.isTracked(manifestPath) || !isRegularFile(path.join(dir, manifestPath))) return kept;
  }
  const unlisted = firstUnlistedFile(path.join(dir, entry), tree, checks.scanBudget);
  if (unlisted === null) return null;
  if (unlisted === OVER_BUDGET) return kept;
  return { reason: 'unlisted-output-file', path: `${entry}${unlisted}` };
}

/**
 * A `git worktree lock` marker makes a checkout non-disposable: the agent said "don't touch", and `worktree prune`
 * (git 2.43) keeps a locked registration even once its path is gone. No-op for a plain clone.
 */
/** A linked worktree's admin dir, read from its gitfile as a file, or null when the gitfile is unreadable. */
export function linkedAdminDir(worktree: string): string | null {
  try {
    const dotGit = path.join(worktree, '.git');
    const stat = fs.lstatSync(dotGit);
    if (!stat.isFile() || stat.size > GITFILE_MAX_BYTES) return null;
    const match = /^gitdir: (.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
    return match ? path.resolve(worktree, match[1]!.trim()) : null;
    // eslint-disable-next-line no-catch-all/no-catch-all -- deny: an unreadable gitfile names no admin dir, so callers treat the worktree as unprovable
  } catch {
    return null;
  }
}

/** A linked worktree's canonical .git (`<canonical>/.git/worktrees/<id>` names it), or null. */
export function linkedCanonicalGitDir(worktree: string): string | null {
  const admin = linkedAdminDir(worktree);
  if (admin === null) return null;
  const worktrees = path.dirname(admin);
  return path.basename(worktrees) === 'worktrees' ? path.dirname(worktrees) : null;
}

/** A gitfile is one short line; anything larger is not one. */
export const GITFILE_MAX_BYTES = 4096;

/** A proof that threw inside the sandbox: no verdict on the checkout, so never cached as one. */
export const PROOF_CRASHED = 'proof-crashed';

export function isWorktreeLocked(dir: string): boolean {
  const dotGit = path.join(dir, '.git');
  try {
    const stat = fs.lstatSync(dotGit);
    if (stat.isDirectory()) return fs.existsSync(path.join(dotGit, 'locked'));
    if (!stat.isFile() || stat.size > GITFILE_MAX_BYTES) return true;
    // A linked worktree's gitfile names its admin dir, where `git worktree lock` leaves the marker; read as a file,
    // so no Git runs in a checkout a container may have configured.
    const match = /^gitdir: (.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
    if (!match) return true;
    return fs.existsSync(path.join(path.resolve(dir, match[1]!.trim()), 'locked'));
    // eslint-disable-next-line no-catch-all/no-catch-all -- deny: only a missing .git means no checkout, so nothing to lock; any other error reads as locked, so the entry is kept
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
}

/**
 * Positive proof that a checkout holds nothing worth keeping; run only in the git sandbox, through
 * proveCheckoutDisposable. A git invocation that fails (pruned admin dir, container-only gitdir) returns unprovable,
 * never clean.
 */
export function provenDisposable(
  dir: string,
  scope: 'head' | 'all',
  inheritedTags: ReadonlyMap<string, string> | null = null,
  liveTopic = false,
  budget: Readonly<ProofBudget> = WORKER_BUDGET,
): { ok: boolean; reason: string; path?: string } {
  if (isWorktreeLocked(dir)) return { ok: false, reason: 'worktree-locked' };
  const env = checkoutGitEnv(dir);

  // Even in the sandbox, Git runs in a repository a container may have configured: signature programs are off and
  // every filter is neutralized by name, so the verdict does not depend on a program the repository names. An embedded repository is refused before `status` could recurse into it; one whose
  // config or index cannot be read is unprovable.
  const filters = repositoryFilterNames(dir, env);
  if (filters === null) return { ok: false, reason: 'status-unprovable' };
  const modes = git(dir, ['ls-files', '-z', '--format=%(objectmode)'], env, filters);
  if (modes === null) return { ok: false, reason: 'status-unprovable' };
  if (modes.split('\0').includes('160000')) return { ok: false, reason: 'submodule' };

  const status = git(
    dir,
    ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=all'],
    env,
    filters,
  );
  if (status === null) return { ok: false, reason: 'status-unprovable' };
  if (status !== '') return { ok: false, reason: 'dirty' };
  if (liveTopic) {
    // `status` reads a skip-worktree or assume-unchanged entry as clean whatever its file holds.
    const tags = git(dir, ['ls-files', '-v', '-z'], env, filters);
    if (tags === null) return { ok: false, reason: 'status-unprovable' };
    if (tags.split('\0').some((entry) => entry !== '' && !entry.startsWith('H '))) {
      return { ok: false, reason: 'index-flagged' };
    }
    const ignored = git(
      dir,
      [
        'status',
        '--porcelain=v1',
        '-z',
        '--ignored=traditional',
        '--untracked-files=normal',
        '--ignore-submodules=all',
      ],
      env,
      filters,
    );
    if (ignored === null) return { ok: false, reason: 'status-unprovable' };
    let tracked: ReadonlySet<string> | undefined;
    const checks: IgnoredEntryChecks = {
      // A leading `./` keeps a name that starts with `:` from reading as pathspec magic.
      isIgnoredDirectory: (candidate) =>
        git(dir, ['check-ignore', '-q', '--', `./${candidate}`], env, filters) !== null,
      isTracked: (file) => {
        tracked ??= new Set(git(dir, ['ls-files', '-z'], env, filters)?.split('\0') ?? []);
        return tracked.has(file);
      },
      scanBudget: { remaining: budget.entries },
      workspace: { lockfileMaxBytes: budget.lockfileBytes },
    };
    for (const entry of ignored.split('\0')) {
      if (!entry.startsWith('!! ')) continue;
      const refusal = ignoredEntryRefusal(dir, entry.slice(3), checks);
      if (refusal) return { ok: false, ...refusal };
    }
  }

  const stashVerdict = (): { ok: boolean; reason: string } | null => {
    const stash = git(dir, ['stash', 'list'], env);
    if (stash === null) return { ok: false, reason: 'stash-unprovable' };
    return stash === '' ? null : { ok: false, reason: 'stashed' };
  };
  // For a clone the stash is read before the log below, which counts refs/stash too and would call it 'unpushed'.
  if (scope === 'all') {
    const stashed = stashVerdict();
    if (stashed) return stashed;
  }

  // Scope 'all': every local ref's commits must be on origin. `--all` covers tags, notes and a detached HEAD,
  // which `--branches` would miss; HEAD stays explicit because `--all` alone exits 0 silently on an unborn HEAD.
  // Only origin counts as evidence: another remote can hold commits no real remote has. Scope 'head' checks HEAD
  // against every remote-tracking ref. Exception: tags the host recorded when it built the clone, still at the
  // same object, are the canonical's (a release tag off every branch would otherwise keep every clone forever).
  // The record is host-only; matching name and object only drops roots, so a commit another ref holds still counts.
  let unpushed: string | null;
  if (scope === 'all' && inheritedTags !== null && inheritedTags.size > 0) {
    const refs = git(dir, ['for-each-ref', '--format=%(objectname) %(refname)'], env);
    if (refs === null) return { ok: false, reason: 'log-unprovable' };
    const roots = refs
      .split('\n')
      .filter(Boolean)
      .flatMap((line) => {
        const separator = line.indexOf(' ');
        const object = line.slice(0, separator);
        return inheritedTags.get(line.slice(separator + 1)) === object ? [] : [`${object}\n`];
      });
    unpushed = git(dir, ['log', '--oneline', 'HEAD', '--stdin', '--not', '--remotes=origin'], env, [], roots.join(''));
  } else {
    const unpushedArgs =
      scope === 'all'
        ? ['log', '--all', 'HEAD', '--not', '--remotes=origin', '--oneline']
        : ['log', 'HEAD', '--not', '--remotes', '--oneline'];
    unpushed = git(dir, unpushedArgs, env);
  }
  if (unpushed === null) return { ok: false, reason: 'log-unprovable' };
  if (unpushed !== '') return { ok: false, reason: 'unpushed' };

  if (scope === 'head') {
    const stashed = stashVerdict();
    if (stashed) return stashed;
  }

  // A clone backing linked worktrees owns their shared object store. Asked here (git's own registry) rather than
  // only at scan time, so the post-move re-proof catches a `git worktree add` made in between. Clones only.
  if (scope === 'all') {
    const gitDir = git(dir, ['rev-parse', '--path-format=absolute', '--git-dir'], env);
    if (gitDir === null) return { ok: false, reason: 'gitdir-unprovable' };
    const registered = safeDirectories(path.join(gitDir, 'worktrees'));
    // null is "exists but unreadable": unprovable, not empty.
    if (registered === null && fs.existsSync(path.join(gitDir, 'worktrees'))) {
      return { ok: false, reason: 'worktree-registry-unprovable' };
    }
    if (registered !== null && registered.length > 0) return { ok: false, reason: 'backs-worktrees' };
  }

  return { ok: true, reason: 'clean-and-pushed' };
}
