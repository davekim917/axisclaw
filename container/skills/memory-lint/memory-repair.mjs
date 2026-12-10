#!/usr/bin/env node
// Dependency-free ESM beside the lint, so the host runs it from the live checkout with nothing installed.
import { spawnSync } from 'node:child_process';
import { isUtf8 } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  asMarkdownFile,
  CONTINUED_INDEX,
  lintSnapshot,
  openBeneath,
  pathTokens,
  preferenceIds,
  readIndexContract,
  resolveLinkTarget,
  resolveReference,
  snapshotTree,
} from './memory-lint.mjs';

const ROOT_INDEX = 'index.md';
export const CONTINUED_LINK = `- [More of this map](${CONTINUED_INDEX})`;
// The runner's shipped root, as its scaffold would write it, beside this script in a checkout or under the runner
// source mount in a container.
const ROOT_TEMPLATE_PATHS = [
  new URL('../../agent-runner/src/memory/templates/index.md', import.meta.url),
  new URL('file:///app/src/memory/templates/index.md'),
];
// The write tool's lock and temp names: holding the lock shuts out every write_memory_file call in the workgroup, and a
// temp left by a crash is one the tool already sweeps.
const LOCK_LEAF = '.memory-write.lock';
const LOCK_WAIT_SECONDS = 30;
const MAX_ROUNDS = 64;
const MAP_HEADING = /^## Map[ \t]*$/;
const SECTION_END = /^#{1,2}[ \t]/;

function sorted(values) {
  return [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function encodeSegment(segment) {
  return encodeURIComponent(segment).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** The one-line entry a file describes itself with: its frontmatter `description`, else its first heading. */
export function selfDescription(raw) {
  const content = raw.replace(/^\u{FEFF}/u, '');
  let body = content;
  if (content.startsWith('---\n')) {
    const close = content.indexOf('\n---', 3);
    if (close !== -1) {
      const description = /^description:[ \t]*(.*)$/m.exec(content.slice(4, close))?.[1]?.trim();
      const unquoted = description?.replace(/^(["'])(.*)\1$/, '$2').trim();
      if (unquoted && !/^[|>][+-]?$/.test(unquoted)) return unquoted;
      body = content.slice(close + 4);
    }
  }
  return /^#{1,6}[ \t]+(.+?)[ \t#]*$/m.exec(body)?.[1]?.trim() || undefined;
}

function mapLine(index, target, entry) {
  const isFolder = path.posix.basename(target) === ROOT_INDEX;
  const title = isFolder
    ? `${path.posix.basename(path.posix.dirname(target))}/`
    : path.posix.basename(target).replace(/\.md$/i, '') || path.posix.basename(target);
  const href = path.posix.relative(path.posix.dirname(index), target).split('/').map(encodeSegment).join('/');
  const link = `- [${title.replace(/[[\]\\]/g, '\\$&')}](${href})`;
  return entry === undefined ? link : `${link} — ${entry}`;
}

/** The bytes of `text` as UTF-8. */
const utf8 = (text) => Buffer.from(text, 'utf8');
const NEWLINE = 0x0a;
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

/** Byte offsets where each line starts; a newline byte never occurs inside a multi-byte UTF-8 character. */
function lineStarts(bytes) {
  const starts = [0];
  for (let at = bytes.indexOf(NEWLINE); at !== -1; at = bytes.indexOf(NEWLINE, at + 1)) starts.push(at + 1);
  return starts;
}

/** One line's bytes as text for an ASCII-only pattern: latin1 maps each byte to one character and never throws. */
function lineAscii(bytes, starts, line) {
  const end = line + 1 < starts.length ? starts[line + 1] - 1 : bytes.length;
  const start = line === 0 && bytes.subarray(0, BOM.length).equals(BOM) ? BOM.length : starts[line];
  return bytes.subarray(start, end).toString('latin1');
}

/**
 * Adds `line` at the end of the unindented `## Map` section, appending that section when the index has none. It
 * splices bytes into the file's own buffer, so every byte already there, a byte-order mark included, stays as it was.
 */
function withMapLine(bytes, line) {
  const starts = lineStarts(bytes);
  const text = (at) => lineAscii(bytes, starts, at);
  let heading = -1;
  for (let at = 0; at < starts.length && heading === -1; at++) if (MAP_HEADING.test(text(at))) heading = at;
  if (heading === -1) {
    const separator = bytes.length === 0 ? '' : bytes[bytes.length - 1] === NEWLINE ? '\n' : '\n\n';
    return Buffer.concat([bytes, utf8(`${separator}## Map\n\n${line}\n`)]);
  }
  let end = starts.length;
  for (let at = heading + 1; at < starts.length; at++) {
    if (SECTION_END.test(text(at))) {
      end = at;
      break;
    }
  }
  let insertAt = heading + 1;
  for (let at = end - 1; at > heading; at--) {
    if (!/^[ \t\r\f\v]*$/.test(text(at))) {
      insertAt = at + 1;
      break;
    }
  }
  if (insertAt < starts.length) {
    const offset = starts[insertAt];
    return Buffer.concat([bytes.subarray(0, offset), utf8(`${line}\n`), bytes.subarray(offset)]);
  }
  return Buffer.concat([bytes, utf8(`\n${line}`)]);
}

function rootTemplate() {
  for (const candidate of ROOT_TEMPLATE_PATHS) {
    try {
      return fs.readFileSync(candidate, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  throw new Error(`the shipped root template is not at ${ROOT_TEMPLATE_PATHS.map((url) => url.pathname).join(' or ')}`);
}

function newIndexText(index) {
  const folder = path.posix.dirname(index);
  return utf8(folder === '.' ? rootTemplate() : `# ${path.posix.basename(folder)}\n\n## Map\n`);
}

/** Paths a reference already reaches only through the root fallback: an index created there would take it over. */
function fallbackClaims(markdown) {
  const claimed = new Set();
  for (const [file, bytes] of markdown) {
    for (const token of pathTokens(bytes.toString('utf8'))) {
      const beside = resolveLinkTarget(file, token);
      if (beside === null || asMarkdownFile(markdown, beside) !== null) continue;
      const fromRoot = resolveLinkTarget(ROOT_INDEX, token);
      if (fromRoot !== null && asMarkdownFile(markdown, fromRoot) !== null) claimed.add(beside);
    }
  }
  return claimed;
}

/**
 * The index that should list `file`: its folder's (the parent folder's for a folder index), created when missing
 * unless a reference already reaches through that path to something else, else the nearest existing ancestor index.
 * A preference file is never an index here: a map line in it would be injected as someone's preferences.
 */
function listingIndex(snapshot, claimed, file, preferencesDir) {
  const folderOf = (relative) => {
    const folder = path.posix.dirname(relative);
    return folder === '.' ? '' : folder;
  };
  const start = path.posix.basename(file) === ROOT_INDEX ? folderOf(folderOf(file) === '' ? '.' : folderOf(file)) : folderOf(file);
  for (let folder = start; ; folder = folderOf(folder)) {
    const index = folder === '' ? ROOT_INDEX : `${folder}/${ROOT_INDEX}`;
    const existing = snapshot.markdown.get(index);
    const isPreference = index.startsWith(preferencesDir) && existing && preferenceIds(existing.toString('utf8')).length > 0;
    if (existing !== undefined && !isPreference) return index;
    const free = existing === undefined && !snapshot.entries.has(index) && !claimed.has(index) && !claimed.has(folder);
    if ((folder === start || index === ROOT_INDEX) && free) return index;
    if (folder === '') return null;
  }
}

function addFile(snapshot, relative, content) {
  const segments = relative.split('/');
  for (let at = 1; at <= segments.length; at++) snapshot.entries.add(segments.slice(0, at).join('/'));
  snapshot.markdown.set(relative, content);
}

/**
 * Moves whole lines past the cap, verbatim, to the front of the continuation file, and links it from a last line.
 * Works on the files' bytes, so nothing is decoded and re-encoded; a byte-order mark stays at the front of its file.
 * Returns null when the root is within the cap, or when even its first line cannot stay: no line is ever split.
 */
export function splitRootIndex(root, continued, cap) {
  if (root.length <= cap) return null;
  const link = utf8(`${CONTINUED_LINK}\n`);
  const trailingLink = utf8(`\n${CONTINUED_LINK}\n`);
  const stripped = root.length >= trailingLink.length && root.subarray(root.length - trailingLink.length).equals(trailingLink);
  const body = stripped ? root.subarray(0, root.length - trailingLink.length + 1) : root;
  const budget = cap - link.length;
  let cut = 0;
  for (let at = body.indexOf(NEWLINE); at !== -1 && at + 1 <= budget; at = body.indexOf(NEWLINE, at + 1)) cut = at + 1;
  if (cut === 0) return null;
  const top = body.subarray(0, cut);
  const overflow = body.subarray(cut);
  const earlierBom = continued !== null && continued.subarray(0, BOM.length).equals(BOM);
  const earlier = continued === null ? Buffer.alloc(0) : earlierBom ? continued.subarray(BOM.length) : continued;
  const separator =
    overflow.length === 0 || overflow[overflow.length - 1] === NEWLINE || earlier.length === 0 ? '' : '\n';
  const linkKept = !stripped && top.toString('utf8').split('\n').includes(CONTINUED_LINK);
  return {
    root: linkKept ? top : Buffer.concat([top, link]),
    continued: Buffer.concat([earlierBom ? BOM : Buffer.alloc(0), overflow, utf8(separator), earlier]),
  };
}

/**
 * The repair, planned on an in-memory copy of the tree and checked with the lint itself: each round lists every file
 * the lint finds unreachable in the index chosen for it, until nothing is unreachable or a round changes nothing.
 * Only index files, and with `splitRoot` the continuation file, are ever written. Without `splitRoot` the root
 * only takes an entry that keeps it within the cap; the rest is counted as `rootFull` for the operator.
 */
export function planRepair(snapshot, { splitRoot = false } = {}) {
  const { indexLimit, preferencesDir } = readIndexContract();
  const original = new Map(snapshot.markdown);
  const listed = new Set();
  const touched = new Set();
  const notUtf8 = new Set();
  const notes = { rootFull: 0, notUtf8: 0, unrepresentable: 0, splitBlocked: null };
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const { unreachable, reached } = lintSnapshot(snapshot, { withReached: true });
    const claimed = fallbackClaims(snapshot.markdown);
    // An index the lint exempts, such as preferences/index.md, is never reported unreachable, so one this repair
    // wrote to is followed up to the root here.
    const unlinked = sorted([...touched].filter((index) => index !== ROOT_INDEX && !reached.has(index)));
    let changed = false;
    for (const file of [...unreachable, ...unlinked]) {
      const index = listingIndex(snapshot, claimed, file, preferencesDir);
      if (index === null || listed.has(`${index}\0${file}`)) continue;
      listed.add(`${index}\0${file}`);
      const existing = snapshot.markdown.get(index);
      // An index that is not UTF-8 is left alone: what its bytes mean, and so where a line fits, is unknown.
      if (existing !== undefined && !isUtf8(existing)) {
        notUtf8.add(index);
        continue;
      }
      const current = existing ?? newIndexText(index);
      if (pathTokens(current.toString('utf8')).some((token) => resolveReference(snapshot.markdown, index, token) === file)) continue;
      const description = original.has(file) ? selfDescription(snapshot.markdown.get(file).toString('utf8')) : undefined;
      const line = mapLine(index, file, description);
      if (!pathTokens(line).some((token) => resolveReference(snapshot.markdown, index, token) === file)) {
        notes.unrepresentable++;
        continue;
      }
      const next = withMapLine(current, line);
      if (index === ROOT_INDEX && !splitRoot && next.length > indexLimit) {
        notes.rootFull++;
        continue;
      }
      addFile(snapshot, index, next);
      touched.add(index);
      changed = true;
    }
    if (!changed) break;
  }
  if (!snapshot.markdown.has(ROOT_INDEX)) addFile(snapshot, ROOT_INDEX, newIndexText(ROOT_INDEX));
  if (splitRoot) notes.splitBlocked = planSplit(snapshot, indexLimit);
  const planned = snapshot.markdown.get(ROOT_INDEX);
  if (planned.length > indexLimit && original.has(ROOT_INDEX) && !original.get(ROOT_INDEX).equals(planned)) {
    snapshot.markdown.set(ROOT_INDEX, original.get(ROOT_INDEX));
  }
  notes.notUtf8 = notUtf8.size;
  const depth = (relative) => (relative === ROOT_INDEX ? -1 : relative.split('/').length);
  const writes = sorted(snapshot.markdown.keys())
    .filter((relative) => !original.has(relative) || !original.get(relative).equals(snapshot.markdown.get(relative)))
    .sort((a, b) => depth(b) - depth(a) || (a === CONTINUED_INDEX ? -1 : b === CONTINUED_INDEX ? 1 : 0))
    .map((relative) => ({
      path: relative,
      content: snapshot.markdown.get(relative),
      expected: original.get(relative) ?? null,
    }));
  return { writes, notes };
}

/** Plans the one-time root split; returns why it cannot run, or null when it ran or was not needed. */
function planSplit(snapshot, indexLimit) {
  const rootBytes = snapshot.markdown.get(ROOT_INDEX);
  if (rootBytes.length <= indexLimit) return null;
  if (!isUtf8(rootBytes)) return 'the root index is not valid UTF-8';
  if (snapshot.entries.has(CONTINUED_INDEX) && !snapshot.markdown.has(CONTINUED_INDEX)) {
    return `${CONTINUED_INDEX} exists and is not a regular Markdown file`;
  }
  const continued = snapshot.markdown.get(CONTINUED_INDEX) ?? null;
  if (continued !== null && !isUtf8(continued)) return `${CONTINUED_INDEX} is not valid UTF-8`;
  if (fallbackClaims(snapshot.markdown).has(CONTINUED_INDEX)) return `a reference already reaches ${CONTINUED_INDEX} through the root`;
  const split = splitRootIndex(rootBytes, continued, indexLimit);
  if (split === null) return "the root's first line alone is past the cap, and a line is never split";
  addFile(snapshot, CONTINUED_INDEX, split.continued);
  addFile(snapshot, ROOT_INDEX, split.root);
  return null;
}

/** The workgroup writer lock: flock(1) locks the descriptor it inherits, which this process holds until release. */
function acquireLock(root) {
  const lockPath = path.join(path.dirname(root), LOCK_LEAF);
  const fd = fs.openSync(lockPath, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);
  const result = spawnSync('flock', ['-x', '-w', String(LOCK_WAIT_SECONDS), '-E', '75', '3'], {
    stdio: ['ignore', 'ignore', 'pipe', fd],
  });
  if (result.status !== 0) {
    fs.closeSync(fd);
    throw new Error(
      result.status === 75
        ? `the memory writer lock stayed busy for ${LOCK_WAIT_SECONDS} s`
        : `could not take the memory writer lock (${result.error?.message ?? `flock exited ${result.status}`})`,
    );
  }
  return fd;
}

/** A folder of the tree opened from the root descriptor, one segment at a time, never through a link. */
function openFolder(rootFd, folder) {
  let fd = fs.openSync(`/proc/self/fd/${rootFd}`, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  for (const segment of folder === '' ? [] : folder.split('/')) {
    const next = openBeneath(fd, segment, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    fs.closeSync(fd);
    fd = next;
  }
  return fd;
}

function sameIdentity(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

function currentBytes(folderFd, name) {
  let fd;
  try {
    fd = openBeneath(folderFd, name, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    return fs.fstatSync(fd).isFile() ? fs.readFileSync(fd) : undefined;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Publishes each planned file by atomic rename into a folder opened from the root without following links, after
 * checking the folder still sits at its path and the file still holds what was planned from. A file that changed is
 * skipped and counted: the next run plans from what is there.
 */
function publish(root, writes) {
  const rootFd = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  let written = 0;
  let skipped = 0;
  let continuationLanded = true;
  try {
    for (const write of writes) {
      if (write.path === ROOT_INDEX && !continuationLanded) {
        skipped++;
        continue;
      }
      const folder = path.posix.dirname(write.path) === '.' ? '' : path.posix.dirname(write.path);
      const name = path.posix.basename(write.path);
      const folderFd = openFolder(rootFd, folder);
      const tmpName = `.memory-write-${Date.now()}-${randomBytes(16).toString('hex')}.tmp`;
      let tmpPending = false;
      try {
        const before = currentBytes(folderFd, name);
        const unchanged = write.expected === null ? before === null : before != null && before.equals(write.expected);
        if (!unchanged) {
          skipped++;
          if (write.path === CONTINUED_INDEX) continuationLanded = false;
          continue;
        }
        const tmpFd = fs.openSync(`/proc/self/fd/${rootFd}/${tmpName}`, 'wx', 0o600);
        tmpPending = true;
        try {
          fs.writeFileSync(tmpFd, write.content);
          fs.fsyncSync(tmpFd);
        } finally {
          fs.closeSync(tmpFd);
        }
        const recheck = openFolder(rootFd, folder);
        const stillThere = sameIdentity(fs.fstatSync(recheck), fs.fstatSync(folderFd));
        fs.closeSync(recheck);
        const now = currentBytes(folderFd, name);
        const stillUnchanged = write.expected === null ? now === null : now != null && now.equals(write.expected);
        if (!stillThere || !stillUnchanged) {
          skipped++;
          if (write.path === CONTINUED_INDEX) continuationLanded = false;
          continue;
        }
        fs.renameSync(`/proc/self/fd/${rootFd}/${tmpName}`, `/proc/self/fd/${folderFd}/${name}`);
        tmpPending = false;
        fs.fsyncSync(folderFd);
        written++;
        if (write.path === CONTINUED_INDEX) {
          const landed = currentBytes(folderFd, name);
          continuationLanded = landed != null && landed.equals(write.content);
        }
      } finally {
        if (tmpPending) fs.rmSync(`/proc/self/fd/${rootFd}/${tmpName}`, { force: true });
        fs.closeSync(folderFd);
      }
    }
  } finally {
    fs.closeSync(rootFd);
  }
  return { written, skipped };
}

function counts(report) {
  return {
    findings: report.findings,
    unreachable: report.unreachable.length,
    indexBytes: report.indexBytes,
    indexLimit: report.indexLimit,
    danglingLinks: report.danglingLinks.length,
    duplicates: report.duplicates.length,
    inertPreferences: report.inertPreferences.length,
  };
}

/**
 * Repairs the tree at `root` (a dry run unless `apply`; the root split only with `splitRoot`) and returns counts
 * before and after, the paths written, and what it left for the operator.
 */
export function repairMemoryTree(rootArg, { apply = false, splitRoot = false } = {}) {
  // One absolute path, with no trailing slash or dot segment that would make lstat and open follow a root symlink,
  // is checked, locked beside, walked and written: the lock then guards the tree this run writes.
  const root = path.resolve(rootArg);
  if (!apply) {
    const snapshot = snapshotTree(root);
    const before = counts(lintSnapshot(snapshot));
    const { writes, notes } = planRepair(snapshot, { splitRoot });
    return { applied: false, before, writes: writes.map(describe), skipped: 0, notes, after: counts(lintSnapshot(snapshot)) };
  }
  if (fs.lstatSync(root).isSymbolicLink()) throw new Error(`the memory root is a symlink: ${root}`);
  const lockFd = acquireLock(root);
  try {
    const snapshot = snapshotTree(root);
    const before = counts(lintSnapshot(snapshot));
    const { writes, notes } = planRepair(snapshot, { splitRoot });
    const { skipped } = publish(root, writes);
    return {
      applied: true,
      before,
      writes: writes.map(describe),
      skipped,
      notes,
      after: counts(lintSnapshot(snapshotTree(root))),
    };
  } finally {
    fs.closeSync(lockFd);
  }
}

function describe(write) {
  return { path: write.path, action: write.expected === null ? 'create' : 'change' };
}

function formatCounts(c) {
  const root = c.indexBytes === null ? 'missing' : `${c.indexBytes} bytes`;
  return (
    `${c.findings} finding(s): ${c.unreachable} unreachable, root index ${root} (cap ${c.indexLimit}), ` +
    `${c.danglingLinks} dangling links, ${c.duplicates} duplicate groups, ${c.inertPreferences} preference findings`
  );
}

function main(argv) {
  const json = argv.includes('--json');
  const apply = argv.includes('--apply');
  const splitRoot = argv.includes('--split-root');
  const roots = argv.filter((arg) => !['--json', '--apply', '--split-root'].includes(arg));
  if (roots.length !== 1 || roots[0].startsWith('--')) {
    process.stderr.write('usage: memory-repair.mjs <memory-root> [--apply] [--split-root] [--json]\n');
    return 2;
  }
  let result;
  try {
    result = repairMemoryTree(roots[0], { apply, splitRoot });
  } catch (error) {
    process.stderr.write(`memory-repair: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  }
  const created = result.writes.filter((write) => write.action === 'create').length;
  process.stdout.write(
    [
      `before: ${formatCounts(result.before)}`,
      `${result.applied ? 'wrote' : 'would write'} ${result.writes.length - result.skipped} file(s): ${created} new, ${result.writes.length - created} changed${result.skipped ? `; ${result.skipped} skipped because they changed meanwhile (the next run retries them)` : ''}`,
      ...result.writes.map((write) => `  ${write.action} ${write.path}`),
      ...(result.notes.rootFull ? [`${result.notes.rootFull} entry(ies) left out: the root has no room within the cap; a backup, then --split-root, makes room`] : []),
      ...(result.notes.notUtf8 ? [`${result.notes.notUtf8} index file(s) left as they are: not valid UTF-8`] : []),
      ...(result.notes.unrepresentable ? [`${result.notes.unrepresentable} file(s) left out: no entry the lint can read reaches them`] : []),
      ...(result.notes.splitBlocked ? [`root split not done: ${result.notes.splitBlocked}`] : []),
      `${result.applied ? 'after' : 'after, if applied'}: ${formatCounts(result.after)}`,
      ...(result.applied ? [] : ['dry run: nothing written; --apply writes it']),
    ].join('\n') + '\n',
  );
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
