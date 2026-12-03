#!/usr/bin/env node
// Dependency-free ESM: it runs inside agent containers, where nothing is installed, and on the host under node.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT_INDEX = 'index.md';
const INDEX_LIMIT = 2_500;
// Files directly in this folder reach a sender through their `ids:` frontmatter, never through the map.
const PREFERENCES_DIR = 'preferences/';
// Preserved migration copies, build output and packages sit unindexed on purpose; a lint fix must never touch them.
const ARCHIVE_DIRS = new Set(['imports', 'imported', 'generated', 'node_modules']);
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

function snapshotTree(root) {
  if (!fs.lstatSync(root).isDirectory()) throw new Error(`not a directory: ${root}`);
  const entries = new Set();
  const markdown = new Map();
  const visit = (relativeDir) => {
    for (const dirent of fs.readdirSync(path.join(root, relativeDir), { withFileTypes: true })) {
      const relative = relativeDir === '' ? dirent.name : `${relativeDir}/${dirent.name}`;
      entries.add(relative);
      if (dirent.isDirectory()) visit(relative);
      else if (dirent.isFile() && dirent.name.toLowerCase().endsWith('.md')) {
        markdown.set(relative, fs.readFileSync(path.join(root, relative)));
      }
    }
  };
  visit('');
  return { entries, markdown: new Map([...markdown].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) };
}

function resolveLinkTarget(fromFile, raw) {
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
function pathTokens(text) {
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

function archiveFolder(file) {
  const segments = file.split('/').slice(0, -1);
  const at = segments.findIndex((segment) => ARCHIVE_DIRS.has(segment));
  return at === -1 ? null : segments.slice(0, at + 1).join('/');
}

function linkDestinations(text) {
  return [...text.matchAll(LINK_DESTINATION)].map((match) => match[1].replace(/^</, '').replace(/>$/, ''));
}

export function lintMemoryTree(root) {
  const { entries, markdown } = snapshotTree(root);
  const files = [...markdown.keys()];
  const indexBytes = markdown.get(ROOT_INDEX)?.length ?? null;

  const asMarkdownFile = (target) =>
    markdown.has(target) ? target : markdown.has(`${target}/${ROOT_INDEX}`) ? `${target}/${ROOT_INDEX}` : null;
  // Prose also names files outside the tree, so a token counts only when it names something that exists.
  const referencedFiles = (file) => {
    const found = [];
    for (const token of pathTokens(markdown.get(file).toString('utf8'))) {
      for (const base of [file, ROOT_INDEX]) {
        const target = resolveLinkTarget(base, token);
        const next = target === null ? null : asMarkdownFile(target);
        if (next !== null) {
          found.push(next);
          break;
        }
      }
    }
    return found;
  };

  const archivedCounts = new Map();
  for (const file of files) {
    const folder = archiveFolder(file);
    if (folder !== null) archivedCounts.set(folder, (archivedCounts.get(folder) ?? 0) + 1);
  }
  const archived = [...archivedCounts]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([folder, count]) => ({ folder, files: count }));
  const isArchived = (file) => archiveFolder(file) !== null;

  const danglingLinks = [];
  for (const file of files) {
    if (path.posix.basename(file) !== ROOT_INDEX || isArchived(file)) continue;
    for (const raw of linkDestinations(markdown.get(file).toString('utf8'))) {
      const destination = raw.split('#')[0].split('?')[0];
      if (!/\.md$/i.test(destination) && !destination.endsWith('/')) continue;
      const target = resolveLinkTarget(file, raw);
      if (target !== null && target !== '.' && !entries.has(target)) danglingLinks.push({ index: file, target });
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
    file.startsWith(PREFERENCES_DIR) && !file.slice(PREFERENCES_DIR.length).includes('/');
  const unreachable = files.filter(
    (file) => !reached.has(file) && file !== ROOT_INDEX && !isInjectedPreference(file) && !isArchived(file),
  );

  // An idless index.md is the folder's map, not a person's file; one that declares ids is read like any other.
  const preferenceIndex = `${PREFERENCES_DIR}${ROOT_INDEX}`;
  const declaredBy = new Map();
  const idsOf = new Map();
  const inertPreferences = [];
  for (const file of files.filter(isInjectedPreference)) {
    if (!file.endsWith('.md') || file === `${PREFERENCES_DIR}.md`) {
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
  for (const [file, bytes] of markdown) {
    if (isArchived(file)) continue;
    const digest = createHash('sha256').update(bytes).digest('hex');
    const group = byDigest.get(digest);
    if (group) group.push(file);
    else byDigest.set(digest, [file]);
  }
  const duplicates = [...byDigest.values()].filter((group) => group.length > 1);
  const indexOverLimit = indexBytes !== null && indexBytes > INDEX_LIMIT;

  return {
    files: files.length,
    indexBytes,
    indexLimit: INDEX_LIMIT,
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
