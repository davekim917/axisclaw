#!/usr/bin/env node
// Dependency-free ESM: it runs inside agent containers, where nothing is installed, and on the host under node.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT_INDEX = 'index.md';
// The repair's overflow of the root map: a map file, so its links are checked like an index's.
export const CONTINUED_INDEX = 'index-continued.md';
// The runner's write tool and fallback bootstrap read this same file. It sits beside this script in a checkout and
// under the runner source mount in a container.
const INDEX_CONTRACT_PATHS = [
  new URL('../../agent-runner/src/memory/index-contract.json', import.meta.url),
  new URL('file:///app/src/memory/index-contract.json'),
];
const LISTED_PATHS = 50;
const MAX_TOKEN_CHARS = 1_024;
// Agents read memory as raw text, not rendered Markdown, so a path in a fence or a quote is as findable as a link.
const TOKEN_SEPARATORS = /[\s()[\]<>{}`"'|*,;\\]+/;
const LINK_DESTINATION = /\]\(([^\s)]{1,1024})/g;
const FRONTMATTER_KEY = /^[A-Za-z_][\w.-]*:/;
// The host reads ids literally and platform sender ids almost never hold quotes, so a quoted entry is probably a slip.
const QUOTED_ID = /^(["']).*\1$/;
// The host reads only this many bytes of a preference file and, when that cuts it, drops the partial last line
// before it looks for ids.
export const PREFERENCE_READ_BYTES = 65_536;

/**
 * The sender ids a preference file declares, read exactly as the host's pre-turn context reads them (its
 * parsePreferenceFrontmatter, pinned to this by scripts/memory-lint.test.ts), since that reader decides whose file
 * an agent is given.
 */
export function preferenceIds(content) {
  if (!content.startsWith('---\n')) return [];
  const lines = content.split('\n');
  const close = lines.indexOf('---', 1);
  if (close === -1) return [];
  const block = lines.slice(1, close);
  let sawKey = false;
  for (const line of block) {
    if (FRONTMATTER_KEY.test(line)) sawKey = true;
    else if (!sawKey || (line.trim().length > 0 && !/^\s+\S/.test(line))) return [];
  }
  const idsLines = block.filter((line) => line.startsWith('ids:'));
  if (idsLines.length !== 1) return [];
  const idsMatch = idsLines[0].match(/^ids:\s*\[([^\]]*)\]\s*$/);
  if (!idsMatch) return [];
  return idsMatch[1]
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/**
 * The root-index cap, the folders left unindexed on purpose (preserved migration copies, build output, packages: a
 * fix must never touch them) and the folder whose direct files reach a sender through `ids:`, never through the map.
 */
export function readIndexContract() {
  for (const candidate of INDEX_CONTRACT_PATHS) {
    let raw;
    try {
      raw = fs.readFileSync(candidate, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    const contract = JSON.parse(raw);
    return {
      indexLimit: contract.rootIndexMaxBytes,
      preferencesDir: `${contract.preferencesFolder}/`,
      archiveDirs: new Set(contract.unindexedFolders),
    };
  }
  throw new Error(
    `index-contract.json not found at ${INDEX_CONTRACT_PATHS.map((url) => url.pathname).join(' or ')}; ` +
      'a container started before the runner shipped it finds it after its next spawn',
  );
}

/**
 * Opens `name` inside the folder an open descriptor holds, never through a symlink: a path swapped after its parent
 * was listed cannot lead the walk out of the tree.
 */
export function openBeneath(dirFd, name, flags) {
  return fs.openSync(`/proc/self/fd/${dirFd}/${name}`, flags | fs.constants.O_NOFOLLOW);
}

/** Every entry and the bytes of every Markdown file under `root`, walked from descriptors without following a link. */
export function snapshotTree(rootArg) {
  // A trailing slash or dot segment would make both calls below follow a root symlink.
  const root = path.resolve(rootArg);
  if (!fs.lstatSync(root).isDirectory()) throw new Error(`not a directory: ${root}`);
  const entries = new Set();
  const markdown = new Map();
  // Directories and special files: neither is a Markdown file a reader could open, whatever its name.
  const nonRegular = new Set();
  const visit = (dirFd, relativeDir) => {
    for (const dirent of fs.readdirSync(`/proc/self/fd/${dirFd}`, { withFileTypes: true })) {
      const relative = relativeDir === '' ? dirent.name : `${relativeDir}/${dirent.name}`;
      entries.add(relative);
      if (!dirent.isFile() && !dirent.isSymbolicLink()) nonRegular.add(relative);
      if (dirent.isDirectory()) {
        const childFd = openBeneath(dirFd, dirent.name, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
        try {
          visit(childFd, relative);
        } finally {
          fs.closeSync(childFd);
        }
      } else if (dirent.isFile() && dirent.name.toLowerCase().endsWith('.md')) {
        // Nonblocking, so a FIFO swapped in after the listing fails the regular-file check instead of hanging the walk.
        const fd = openBeneath(dirFd, dirent.name, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
        try {
          if (!fs.fstatSync(fd).isFile()) throw new Error(`not a regular file: ${relative}`);
          markdown.set(relative, fs.readFileSync(fd));
        } finally {
          fs.closeSync(fd);
        }
      }
    }
  };
  const rootFd = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    visit(rootFd, '');
  } finally {
    fs.closeSync(rootFd);
  }
  return { entries, nonRegular, markdown: new Map([...markdown].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) };
}

export function resolveLinkTarget(fromFile, raw) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('/') || raw.startsWith('#')) return null;
  let target = raw.split('#')[0].split('?')[0];
  if (target === '') return null;
  try {
    target = decodeURIComponent(target);
  } catch (error) {
    if (!(error instanceof URIError)) throw error;
  }
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), target));
  if (resolved === '..' || resolved.startsWith('../')) return null;
  return resolved.replace(/\/$/, '');
}

/** Path-like tokens in raw text: anything ending in `.md` or `/`, with its anchor and trailing punctuation dropped. */
export function pathTokens(text) {
  const tokens = [];
  for (const raw of text.split(TOKEN_SEPARATORS)) {
    if (raw.length === 0 || raw.length > MAX_TOKEN_CHARS) continue;
    const token = raw
      .split('#')[0]
      .split('?')[0]
      .replace(/[.:!?]+$/, '');
    if (/\.md$/i.test(token) || token.endsWith('/')) tokens.push(token);
  }
  return tokens;
}

function archiveFolder(file, archiveDirs) {
  const segments = file.split('/').slice(0, -1);
  const at = segments.findIndex((segment) => archiveDirs.has(segment));
  return at === -1 ? null : segments.slice(0, at + 1).join('/');
}

function linkDestinations(text) {
  return [...text.matchAll(LINK_DESTINATION)].map((match) => match[1].replace(/^</, '').replace(/>$/, ''));
}

/** The Markdown file a resolved path names: the file itself, or a folder's index.md. */
export function asMarkdownFile(markdown, target) {
  return markdown.has(target) ? target : markdown.has(`${target}/${ROOT_INDEX}`) ? `${target}/${ROOT_INDEX}` : null;
}

/**
 * Where one token in `file` leads: resolved beside the file first and against the root only when that names
 * nothing. Prose also names files outside the tree, so a token counts only when it names something that exists.
 */
export function resolveReference(markdown, file, token) {
  for (const base of [file, ROOT_INDEX]) {
    const target = resolveLinkTarget(base, token);
    const next = target === null ? null : asMarkdownFile(markdown, target);
    if (next !== null) return next;
  }
  return null;
}

export function lintMemoryTree(root) {
  return lintSnapshot(snapshotTree(root));
}

/** `withReached` adds the set of files the root reaches, for a caller that maps what the lint exempts. */
export function lintSnapshot({ entries, nonRegular = new Set(), markdown }, { withReached = false } = {}) {
  const { indexLimit, preferencesDir, archiveDirs } = readIndexContract();
  const files = [...markdown.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const indexBytes = markdown.get(ROOT_INDEX)?.length ?? null;

  const referencedFiles = (file) =>
    pathTokens(markdown.get(file).toString('utf8'))
      .map((token) => resolveReference(markdown, file, token))
      .filter((next) => next !== null);

  const archivedCounts = new Map();
  for (const file of files) {
    const folder = archiveFolder(file, archiveDirs);
    if (folder !== null) archivedCounts.set(folder, (archivedCounts.get(folder) ?? 0) + 1);
  }
  const archived = [...archivedCounts]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([folder, count]) => ({ folder, files: count }));
  const isArchived = (file) => archiveFolder(file, archiveDirs) !== null;

  const danglingLinks = [];
  for (const file of files) {
    if ((path.posix.basename(file) !== ROOT_INDEX && file !== CONTINUED_INDEX) || isArchived(file)) continue;
    for (const raw of linkDestinations(markdown.get(file).toString('utf8'))) {
      const destination = raw.split('#')[0].split('?')[0];
      if (!/\.md$/i.test(destination) && !destination.endsWith('/')) continue;
      const target = resolveLinkTarget(file, raw);
      if (target === null || target === '.') continue;
      // A Markdown name held by a directory with no index.md, or by a special file, is no file a reader could open.
      const exists =
        asMarkdownFile(markdown, target) !== null ||
        (entries.has(target) && !(/\.md$/i.test(destination) && nonRegular.has(target)));
      if (!exists) danglingLinks.push({ index: file, target });
    }
  }

  const reached = new Set();
  const queue = markdown.has(ROOT_INDEX) ? [ROOT_INDEX] : [];
  for (const file of queue) reached.add(file);
  while (queue.length > 0) {
    for (const next of referencedFiles(queue.pop())) {
      if (!reached.has(next)) {
        reached.add(next);
        queue.push(next);
      }
    }
  }

  const isInjectedPreference = (file) =>
    file.startsWith(preferencesDir) && !file.slice(preferencesDir.length).includes('/');
  const unreachable = files.filter(
    (file) => !reached.has(file) && file !== ROOT_INDEX && !isInjectedPreference(file) && !isArchived(file),
  );

  // An idless index.md is the folder's map, not a person's file; one that declares ids is read like any other.
  const preferenceIndex = `${preferencesDir}${ROOT_INDEX}`;
  const declaredBy = new Map();
  const idsOf = new Map();
  const inertPreferences = [];
  for (const file of files.filter(isInjectedPreference)) {
    if (!file.endsWith('.md') || file === `${preferencesDir}.md`) {
      inertPreferences.push({ file, reason: 'name', sharedWith: [] });
      continue;
    }
    const bytes = markdown.get(file);
    const read = bytes.subarray(0, PREFERENCE_READ_BYTES).toString('utf8');
    const complete = bytes.length > PREFERENCE_READ_BYTES ? read.slice(0, read.lastIndexOf('\n') + 1) : read;
    const ids = [...new Set(preferenceIds(complete))];
    idsOf.set(file, ids);
    for (const id of ids) declaredBy.set(id, [...(declaredBy.get(id) ?? []), file]);
  }
  for (const [file, ids] of idsOf) {
    if (ids.length === 0) {
      if (file !== preferenceIndex) inertPreferences.push({ file, reason: 'no-ids', sharedWith: [] });
      continue;
    }
    const bare = ids.filter((id) => !QUOTED_ID.test(id));
    if (bare.length === 0) {
      inertPreferences.push({ file, reason: 'quoted', sharedWith: [] });
    } else if (bare.every((id) => declaredBy.get(id).length > 1)) {
      const others = new Set(bare.flatMap((id) => declaredBy.get(id)).filter((other) => other !== file));
      inertPreferences.push({ file, reason: 'ids-shared', sharedWith: [...others].sort() });
    }
  }
  inertPreferences.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));

  const byDigest = new Map();
  for (const file of files) {
    const bytes = markdown.get(file);
    if (isArchived(file)) continue;
    const digest = createHash('sha256').update(bytes).digest('hex');
    const group = byDigest.get(digest);
    if (group) group.push(file);
    else byDigest.set(digest, [file]);
  }
  const duplicates = [...byDigest.values()].filter((group) => group.length > 1);
  const indexOverLimit = indexBytes !== null && indexBytes > indexLimit;

  const report = {
    files: files.length,
    indexBytes,
    indexLimit,
    indexOverLimit,
    danglingLinks,
    unreachable,
    duplicates,
    inertPreferences,
    archived,
    findings:
      (indexBytes === null || indexOverLimit ? 1 : 0) +
      danglingLinks.length +
      unreachable.length +
      duplicates.length +
      inertPreferences.length,
  };
  return withReached ? { ...report, reached } : report;
}

function listed(items, render) {
  const lines = items.slice(0, LISTED_PATHS).map((item) => `  ${render(item)}`);
  if (items.length > LISTED_PATHS) lines.push(`  … ${items.length - LISTED_PATHS} more (--json lists all)`);
  return lines;
}

export function formatMemoryLint(report) {
  const index =
    report.indexBytes === null
      ? 'root index.md: missing, so every file is unreachable'
      : report.indexOverLimit
        ? `root index.md: ${report.indexBytes} bytes, over the ${report.indexLimit} an agent is given at context start; the rest is cut`
        : `root index.md: ${report.indexBytes} bytes, within ${report.indexLimit}`;
  return [
    `memory lint: ${report.findings === 0 ? 'clean' : `${report.findings} finding(s)`} in ${report.files} Markdown files (paths relative to the memory root)`,
    index,
    `index links to missing paths: ${report.danglingLinks.length}`,
    ...listed(report.danglingLinks, (link) => `${link.index} -> ${link.target}`),
    `files no link path from index.md reaches: ${report.unreachable.length}`,
    ...listed(report.unreachable, (file) => file),
    `groups of byte-identical files: ${report.duplicates.length}`,
    ...listed(report.duplicates, (group) => group.join(' = ')),
    `preference file findings (keep one file per person: merge their notes into it, never repeat an id across files): ${report.inertPreferences.length}`,
    ...listed(report.inertPreferences, (entry) =>
      entry.reason === 'name'
        ? `${entry.file}: never read as itself; name it <person>.md`
        : entry.reason === 'no-ids'
          ? `${entry.file}: no usable ids: line in its frontmatter`
          : entry.reason === 'quoted'
            ? `${entry.file}: probably an authoring mistake: quotes are kept literally, so these ids match only a sender whose id contains the quotes`
            : `${entry.file}: every bare id it declares is also declared by ${entry.sharedWith.join(', ')}; ignored for id matching`,
    ),
    `archived folders, exempt (never link, move or delete their files): ${report.archived.length}`,
    ...listed(report.archived, (entry) => `${entry.folder}: ${entry.files} Markdown files`),
  ].join('\n');
}

function main(argv) {
  const json = argv.includes('--json');
  const roots = argv.filter((arg) => arg !== '--json');
  if (roots.length !== 1 || roots[0].startsWith('--')) {
    process.stderr.write('usage: memory-lint.mjs <memory-root> [--json]\n');
    return 2;
  }
  let report;
  try {
    report = lintMemoryTree(roots[0]);
  } catch (error) {
    process.stderr.write(`memory-lint: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  process.stdout.write(`${json ? JSON.stringify(report, null, 2) : formatMemoryLint(report)}\n`);
  return report.findings === 0 ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
