#!/usr/bin/env tsx
/**
 * Host-side pre-task gate for the agent-logs harvest (`ncl tasks create --script-host`), and the only writer to
 * the log repository. The agent queues entries as files in an outbox folder in its group workspace. Each fire this
 * reads them, gates every one, and publishes them only when all pass and `<state>/armed` exists. Deleting that
 * file stops publishing without stopping the harvest; it takes effect for any push not yet started. It always
 * wakes the agent with the result (also kept in `<state>/status.json`); the agent deletes what was published.
 *
 * The log repository is a human-review buffer, not a publication: nothing in it goes public without the operator.
 *
 * The outbox is container-writable, so the host only reads in it: it opens the group directory and then the
 * outbox without following a link, and reads each top-level file through that descriptor, again without following
 * links. It never creates, renames, deletes or descends into anything there.
 *
 * Exit 0 with the wake line as the last stdout line; exit 1 when the gate cannot run or the push fails (the task
 * records a failed fire and the agent does not wake).
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { DATA_DIR, REPO_ROOT } from '../../src/config.js';
import { resolveGroupFolderPath } from '../../src/group-folder.js';
import { loadPublicNames } from '../public-export/gate.js';
import { gateEntries, parseEntry, renderEntry, type Entry, type GateFinding, type ScanSources } from './gate.js';

const MAX_OUTBOX_ENTRIES = 40;
const OUTBOX = 'agent-logs-outbox';
const MAX_ENTRY_BYTES = 8 * 1024;
const ENTRY_NAME = /^[a-z0-9][a-z0-9-]{0,80}\.md$/;
const MONTH_FILE = /^\d{4}-\d{2}\.md$/;
const LOCK_STALE_MS = 15 * 60 * 1000;
const COMMIT_NAME = 'agent-logs';
const COMMIT_EMAIL = 'agent-logs@users.noreply.github.com';

export interface PublishOptions {
  /** The group's own directory, the container's mount root, which the agent cannot replace; the outbox is its `agent-logs-outbox`. */
  groupDir: string;
  /** Host-only: the arming file, the lock, the status file, git config and scratch. */
  stateDir: string;
  remote: string;
  branch: string;
  sources: Omit<ScanSources, 'scratchDir'>;
  /** Git runs with this environment plus a config of the publisher's own; neither system nor user config applies. */
  gitEnv: NodeJS.ProcessEnv;
  /** Credential helper line for the publisher's git config; none in tests, which push to a local path. */
  credentialHelper?: string;
}

export interface PublishResult {
  armed: boolean;
  /** Live in the log repository: delete each from the outbox only while its content still has this sha256. */
  published: Array<{ name: string; sha256: string }>;
  /** Passed the gate and waiting for arming, with their text so the agent can avoid repeating them. */
  waiting: Array<{ name: string; text: string }>;
  held: GateFinding[];
  /** Outbox items that are not entry files (a bad name, a link, a folder, oversize, over the count) and were skipped. */
  skipped: string[];
}

export interface ReadHooks {
  /** Runs after the outbox is opened and listed, before any file in it is read. */
  afterList?: () => void;
}

/** One bounded read through the opened outbox; null when the name is not a regular file within the cap. */
function readEntryFile(dirPath: string, name: string): Buffer | null {
  let fd: number;
  try {
    fd = fs.openSync(
      path.join(dirPath, name),
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
  } catch (err) {
    if (['ELOOP', 'ENOENT', 'ENXIO', 'EISDIR', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')) {
      return null;
    }
    throw err;
  }
  try {
    if (!fs.fstatSync(fd).isFile()) return null;
    const buffer = Buffer.alloc(MAX_ENTRY_BYTES + 1);
    const length = fs.readSync(fd, buffer, 0, buffer.length, 0);
    return length > MAX_ENTRY_BYTES ? null : buffer.subarray(0, length);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Reads the outbox's top-level entry files. The group directory and then the outbox are opened without following
 * a link, and every later path goes through /proc/self/fd of those descriptors, so replacing the outbox or
 * anything in it mid-run cannot point a read anywhere else.
 */
function readOutbox(groupDir: string, hooks: ReadHooks = {}): { files: Map<string, Buffer>; skipped: string[] } {
  const files = new Map<string, Buffer>();
  const skipped: string[] = [];
  const dirFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
  const groupFd = fs.openSync(groupDir, dirFlags);
  let dirFd: number;
  try {
    dirFd = fs.openSync(`/proc/self/fd/${groupFd}/${OUTBOX}`, dirFlags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { files, skipped };
    if (code === 'ELOOP' || code === 'ENOTDIR') return { files, skipped: ['(outbox)'] };
    throw err;
  } finally {
    fs.closeSync(groupFd);
  }
  try {
    const dirPath = `/proc/self/fd/${dirFd}`;
    const names = fs
      .readdirSync(dirPath)
      .filter((name) => !name.startsWith('.'))
      .sort();
    hooks.afterList?.();
    for (const name of names) {
      const content = ENTRY_NAME.test(name) && files.size < MAX_OUTBOX_ENTRIES ? readEntryFile(dirPath, name) : null;
      if (content === null || content.length === 0) skipped.push(name);
      else files.set(name, content);
    }
  } finally {
    fs.closeSync(dirFd);
  }
  const extra = skipped.length - MAX_OUTBOX_ENTRIES;
  return { files, skipped: extra > 0 ? [...skipped.slice(0, MAX_OUTBOX_ENTRIES), `(and ${extra} more)`] : skipped };
}

function acquireLock(stateDir: string): () => void {
  const lock = path.join(stateDir, 'publish.lock');
  try {
    fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    if (Date.now() - fs.statSync(lock).mtimeMs < LOCK_STALE_MS) {
      throw new Error('another publish run holds the lock', { cause: err });
    }
    fs.writeFileSync(lock, String(process.pid));
  }
  return () => fs.rmSync(lock, { force: true });
}

/** Appends each entry to its month file, skipping one already there word for word (an entry the agent has not deleted yet). */
function appendEntries(work: string, entries: Entry[], existing: Set<string>): string[] {
  const touched = new Set<string>();
  for (const entry of [...entries].sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name))) {
    const month = `${entry.date.slice(0, 7)}.md`;
    const file = path.join(work, month);
    const current =
      touched.has(month) || existing.has(month) ? fs.readFileSync(file, 'utf8') : `# ${entry.date.slice(0, 7)}\n`;
    const rendered = renderEntry(entry);
    if (current.includes(rendered)) continue;
    fs.rmSync(file, { force: true });
    fs.writeFileSync(file, `${current.replace(/\n*$/, '\n')}\n${rendered}`, { flag: 'wx' });
    touched.add(month);
  }
  return [...touched].sort();
}

function writeGitConfig(options: PublishOptions): string {
  const config = path.join(options.stateDir, 'gitconfig');
  const lines = ['[user]', `\tname = ${COMMIT_NAME}`, `\temail = ${COMMIT_EMAIL}`];
  if (options.credentialHelper) lines.push('[credential]', `\thelper = ${options.credentialHelper}`);
  fs.writeFileSync(config, `${lines.join('\n')}\n`, { mode: 0o600 });
  return config;
}

/**
 * False when the arming file went away before the push started: nothing left the host. The work tree starts
 * empty, fetches only the target branch, and pushes the verified commit by id.
 */
function pushEntries(options: PublishOptions, entries: Entry[], armed: () => boolean): boolean {
  const work = fs.mkdtempSync(path.join(options.stateDir, 'work-'));
  const env = {
    ...options.gitEnv,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: writeGitConfig(options),
    GIT_TERMINAL_PROMPT: '0',
  };
  const run = (...args: string[]) =>
    execFileSync('git', args, { cwd: work, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 });
  try {
    run('init', '--quiet', '--initial-branch', options.branch);
    run('remote', 'add', 'origin', options.remote);
    const heads = run('ls-remote', '--heads', 'origin')
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split('\t')[1]);
    let parent: string | null = null;
    const existing = new Set<string>();
    if (heads.includes(`refs/heads/${options.branch}`)) {
      run('fetch', '--quiet', 'origin', `refs/heads/${options.branch}`);
      parent = run('rev-parse', 'FETCH_HEAD').trim();
      for (const line of run('ls-tree', '-z', parent).split('\0').filter(Boolean)) {
        const [meta, name] = line.split('\t');
        if (MONTH_FILE.test(name)) {
          if (!meta.startsWith('100644 blob ')) throw new Error(`${name} in the log repository is not a regular file`);
          existing.add(name);
        }
      }
      run('reset', '--quiet', '--hard', parent);
    } else if (heads.length > 0) {
      throw new Error(`the log repository has branches but no ${options.branch}; refusing to start one beside them`);
    }
    const months = appendEntries(work, entries, existing);
    if (months.length === 0) return true;
    run('add', '--', ...months);
    run('commit', '--quiet', '-m', `Add lessons (${[...new Set(entries.map((e) => e.span))].join(', ')})`);
    const commit = run('rev-parse', 'HEAD').trim();
    const changed = (
      parent
        ? run('diff-tree', '--no-commit-id', '--name-only', '-r', '-z', parent, commit)
        : run('ls-tree', '--name-only', '-z', commit)
    )
      .split('\0')
      .filter(Boolean)
      .sort();
    if (JSON.stringify(changed) !== JSON.stringify(months))
      throw new Error('the commit would carry files beyond the month files');
    for (const month of months) {
      const expected = run('hash-object', '--no-filters', '--', month).trim();
      if (run('rev-parse', `${commit}:${month}`).trim() !== expected)
        throw new Error('git changed a month file while committing it');
    }
    if (!armed()) return false;
    run('push', '--quiet', 'origin', `${commit}:refs/heads/${options.branch}`);
    return true;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

export function publish(options: PublishOptions, hooks: ReadHooks = {}): PublishResult {
  fs.mkdirSync(options.stateDir, { recursive: true });
  const release = acquireLock(options.stateDir);
  try {
    const armed = () => fs.existsSync(path.join(options.stateDir, 'armed'));
    const { files, skipped } = readOutbox(options.groupDir, hooks);
    const entries: Entry[] = [];
    const held: GateFinding[] = [];
    for (const [name, bytes] of files) {
      const entry = parseEntry(name, bytes.toString('utf8'));
      if (entry) entries.push(entry);
      else held.push({ entry: name, rule: 'format' });
    }
    if (entries.length > 0) {
      held.push(...gateEntries(entries, { ...options.sources, scratchDir: path.join(options.stateDir, 'scratch') }));
    }
    const heldNames = new Set(held.map((finding) => finding.entry));
    const waiting = () =>
      entries
        .filter((entry) => !heldNames.has(entry.name))
        .map((entry) => ({ name: entry.name, text: renderEntry(entry) }));
    const isArmed = armed();
    let result: PublishResult;
    if (!isArmed || held.length > 0 || entries.length === 0) {
      result = { armed: isArmed, published: [], waiting: waiting(), held, skipped };
    } else if (!pushEntries(options, entries, armed)) {
      result = { armed: false, published: [], waiting: waiting(), held, skipped };
    } else {
      const published = entries.map((entry) => ({
        name: entry.name,
        sha256: createHash('sha256')
          .update(files.get(entry.name) ?? Buffer.alloc(0))
          .digest('hex'),
      }));
      result = { armed: true, published, waiting: [], held, skipped };
    }
    const status = path.join(options.stateDir, 'status.json');
    fs.writeFileSync(`${status}.tmp`, JSON.stringify({ at: new Date().toISOString(), ...result }, null, 2));
    fs.renameSync(`${status}.tmp`, status);
    return result;
  } finally {
    release();
  }
}

function argValue(argv: string[], flag: string): string {
  const index = argv.indexOf(flag);
  const value = index >= 0 ? argv[index + 1] : undefined;
  if (!value) throw new Error(`${flag} is required`);
  return value;
}

/** The group comes from the host's own groups directory by folder name; a nested or outside path is refused. */
export function main(argv = process.argv.slice(2)): number {
  try {
    const installRoot = REPO_ROOT;
    const result = publish({
      groupDir: resolveGroupFolderPath(argValue(argv, '--group')),
      stateDir: path.join(DATA_DIR, 'agent-logs'),
      remote: argValue(argv, '--remote'),
      branch: argv.includes('--branch') ? argValue(argv, '--branch') : 'main',
      sources: {
        installRoot,
        dbPath: path.join(installRoot, 'data', 'v2.db'),
        identifiersPath: path.join(installRoot, '.nanoclaw', 'public-boundary-identifiers'),
        publicNames: loadPublicNames(path.join(installRoot, '.nanoclaw', 'public-export-public-names.txt')),
      },
      gitEnv: { PATH: process.env.PATH, HOME: process.env.HOME },
      credentialHelper: '!gh auth git-credential',
    });
    process.stdout.write(`${JSON.stringify({ wakeAgent: true, data: result })}\n`);
    return 0;
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: any failure exits 1, so the fire fails and nothing is published
  } catch (error) {
    process.stderr.write(`agent-logs publish failed: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main();
}
