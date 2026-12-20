#!/usr/bin/env tsx
/**
 * Host-side pre-task gate for the agent-logs harvest (`ncl tasks create --script-host`), and the only writer to
 * the log repository. The agent queues entries as files in an outbox folder in its group workspace. Each fire this
 * reads them, gates every one, and publishes them only when all pass and `<state>/armed` exists. Deleting that
 * file stops publishing without stopping the harvest; it takes effect for any push not yet started. It always
 * wakes the agent with the result (also kept in `<state>/status.json`) and the harvest's sources and areas; the
 * agent deletes what was published.
 *
 * The log repository is a human-review buffer, not a publication: nothing in it goes public without the operator.
 * It holds month files of entries plus `areas/`, one reference file per area and an index, which this writer
 * regenerates from the month files on every publish. An entry's Replaces line removes the entries it names.
 *
 * The outbox is container-writable, so the host only reads in it: it opens the group directory and then the
 * outbox without following a link, and reads each top-level file through that descriptor, again without following
 * links. It never creates, renames, deletes or descends into anything there. `--entries-dir` reads a host folder
 * the same way, for a one-time backfill; `--dry-run <dir>` writes the repository the entries would produce
 * there and pushes nothing, armed or not.
 *
 * Exit 0 with the wake line as the last stdout line; exit 1 when the gate cannot run or the push fails (the task
 * records a failed fire and the agent does not wake).
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import Database from 'better-sqlite3';

import { DATA_DIR, REPO_ROOT } from '../../src/config.js';
import { resolveGroupFolderPath } from '../../src/group-folder.js';
import { containsSecret, registerSecretsFromEnv } from '../../src/secret-scrubber.js';
import { loadPublicNames } from '../public-export/gate.js';
import {
  AREAS,
  areaSlug,
  ENTRY_ID,
  entryId,
  gatePrivateEntries,
  parseEntry,
  parseLegacyEntry,
  renderEntry,
  type Entry,
  type GateFinding,
  type InstallSources,
} from './gate.js';

const MAX_OUTBOX_ENTRIES = 40;
const MAX_BACKFILL_ENTRIES = 400;
const OUTBOX = 'agent-logs-outbox';
const MAX_ENTRY_BYTES = 8 * 1024;
const ENTRY_NAME = /^[a-z0-9][a-z0-9-]{0,80}\.md$/;
const MONTH_FILE = /^\d{4}-\d{2}\.md$/;
const AREAS_DIR = 'areas';
const AREAS_INDEX = `${AREAS_DIR}/README.md`;
/** Every id ever replaced, which only grows, so a stale copy of a replaced entry can never come back. */
const REPLACED_LEDGER = `${AREAS_DIR}/replaced-ids.txt`;
const LOCK_STALE_MS = 15 * 60 * 1000;
const COMMIT_NAME = 'agent-logs';
const COMMIT_EMAIL = 'agent-logs@users.noreply.github.com';

const REPOSITORY_RECORDS = ['merged-pull-requests', 'review-notes', 'closed-issues', 'skill-history'] as const;
/** Read by the agent from the read-only workgroup mounts its group already has; the host hands nothing in. */
const WORKGROUP_RECORDS = ['memory', 'analytics-verify', 'review-notes'] as const;
/** The host memory canon is mounted nowhere, so the host hands its changed notes in, in the wake data. */
const HOST_MEMORY_RECORDS = ['feedback', 'project', 'hub'] as const;

export type HarvestSource =
  | { repository: string; records: Array<(typeof REPOSITORY_RECORDS)[number]> }
  | { workgroup: string; records: Array<(typeof WORKGROUP_RECORDS)[number]> }
  | { hostMemory: string; records: Array<(typeof HOST_MEMORY_RECORDS)[number]> };

/** The host memory notes changed since the last fire that handed them in, oldest first. */
interface HostMemoryBundle {
  files: Array<{ name: string; modified: string; text: string; truncated?: true }>;
  /** Changed notes not handed in because the secret scrubber recognized something in them, or they were too large to check whole. */
  withheld: string[];
  /** Changed notes left for the next fire because this bundle reached its size cap. */
  remaining: number;
}

const BUNDLE_MAX_BYTES = 192 * 1024;
const BUNDLE_FILE_MAX_BYTES = 16 * 1024;
/** A note is checked whole for secrets before any of it is handed in; a larger note is withheld. */
const NOTE_READ_MAX_BYTES = 1024 * 1024;
/** How far back the first bundle reaches, when no cursor exists yet. */
const BUNDLE_FIRST_LOOKBACK_MS = 2 * 24 * 60 * 60 * 1000;
const BUNDLE_CURSOR = 'bundle-cursor.json';

export interface PublishOptions {
  /** The group's own directory, the container's mount root, which the agent cannot replace; the outbox is its `agent-logs-outbox`. */
  groupDir?: string;
  /** A host folder read instead of the outbox, for a one-time backfill. */
  entriesDir?: string;
  /** Write the resulting repository here instead of pushing; never pushes, armed or not. */
  dryRunDir?: string;
  /** Host-only: the arming file, the lock, the status file, git config and scratch. */
  stateDir: string;
  remote: string;
  branch: string;
  sources: Omit<InstallSources, 'scratchDir'>;
  /** What the agent harvests from, passed through to it in the wake data. */
  harvestSources: HarvestSource[];
  /** Git runs with this environment plus a config of the publisher's own; neither system nor user config applies. */
  gitEnv: NodeJS.ProcessEnv;
  /** Credential helper line for the publisher's git config; none in tests, which push to a local path. */
  credentialHelper?: string;
  /** The log repository's visibility, asked just before every push; anything but `private` refuses the push. */
  visibility: (remote: string) => string;
  /** The clock the host memory bundle's first lookback is measured from. */
  now?: () => number;
  /**
   * The host's env file. Its values are registered with the secret detector before anything is gated or bundled;
   * when it cannot be read, no bundle is handed in and the reason is in the status.
   */
  envFile?: string;
  /** Leave the bundle cursor for the caller to move, through the result's `commitBundleCursor`, once it has delivered the bundle. */
  deferBundleCursor?: boolean;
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
  harvest: { sources: HarvestSource[]; areas: readonly string[]; bundle?: HostMemoryBundle; bundleError?: string };
  /** With a dry run: the folder written and the repository files that would change. */
  dryRun?: { dir: string; changed: string[] };
}

export interface ReadHooks {
  /** Runs after the outbox is opened and listed, before any file in it is read. */
  afterList?: () => void;
}

const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;

const WORKGROUP_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

/**
 * The harvest's source list, `{"sources": [...]}`, each source one of: `{"repository": "owner/name", "records": [...]}`,
 * `{"workgroup": "<id>", "records": [...]}` or `{"hostMemory": "<absolute dir>", "records": [...]}` (at most one).
 */
export function loadHarvestSources(file: string): HarvestSource[] {
  const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
  const list = (parsed as { sources?: unknown } | null)?.sources;
  if (!Array.isArray(list) || list.length === 0) throw new Error(`${file}: expected a non-empty "sources" array`);
  const kinds = [
    { key: 'repository', valid: (value: string) => REPOSITORY.test(value), what: 'an owner/name repository', records: REPOSITORY_RECORDS },
    { key: 'workgroup', valid: (value: string) => WORKGROUP_ID.test(value), what: 'a workgroup id', records: WORKGROUP_RECORDS },
    {
      key: 'hostMemory',
      valid: (value: string) => path.isAbsolute(value) && path.normalize(value) === value.replace(/\/+$/, ''),
      what: 'an absolute, normalized host directory',
      records: HOST_MEMORY_RECORDS,
    },
  ] as const;
  const sources = list.map((item, index) => {
    const source = (item ?? {}) as Record<string, unknown>;
    const present = kinds.filter((kind) => kind.key in source);
    const kind = present[0];
    const value = kind ? source[kind.key] : undefined;
    const records = source.records;
    if (
      present.length !== 1 ||
      Object.keys(source).length !== 2 ||
      typeof value !== 'string' ||
      !kind.valid(value) ||
      !Array.isArray(records) ||
      records.length === 0 ||
      new Set(records).size !== records.length ||
      !records.every((record) => (kind.records as readonly unknown[]).includes(record))
    ) {
      throw new Error(
        `${file}: source ${index} needs exactly one of ${kinds.map((k) => `${k.key} (${k.what}, records from ${k.records.join(', ')})`).join('; ')}`,
      );
    }
    return { [kind.key]: value, records: [...records] } as HarvestSource;
  });
  if (sources.filter((source) => 'hostMemory' in source).length > 1) throw new Error(`${file}: at most one hostMemory source`);
  return sources;
}

/** A workgroup source must name a workgroup the registry has: a typo would otherwise send the agent to an empty path. */
function assertKnownWorkgroups(sources: HarvestSource[], dbPath: string): void {
  const wanted = sources.flatMap((source) => ('workgroup' in source ? [source.workgroup] : []));
  if (wanted.length === 0) return;
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const known = new Set((db.prepare('SELECT id FROM workgroups').all() as Array<{ id: string }>).map((row) => row.id));
    const unknown = wanted.filter((id) => !known.has(id));
    if (unknown.length > 0) throw new Error(`the harvest names workgroups the registry lacks: ${unknown.join(', ')}`);
  } finally {
    db.close();
  }
}

/** What the agent sees of its sources: the host memory directory is the host's, so only its records are named. */
function agentView(sources: HarvestSource[]): HarvestSource[] {
  return sources.map((source) => ('hostMemory' in source ? { hostMemory: 'harvest.bundle', records: source.records } : source));
}

interface BundleCursor {
  mtimeMs: number;
  name: string;
}

const HOST_MEMORY_NOTE = /^([a-z]+)_[A-Za-z0-9._-]+\.md$/;

/**
 * The host memory notes of the named kinds changed after the cursor, oldest first, up to the size cap, and the
 * cursor after the last note handed in or withheld. A note holding anything the secret scrubber recognizes is
 * withheld whole, never handed in redacted. The directory and each note are refused or skipped when they are links.
 */
function buildHostMemoryBundle(
  source: Extract<HarvestSource, { hostMemory: string }>,
  cursor: BundleCursor,
): { bundle: HostMemoryBundle; next: BundleCursor } {
  if (!fs.lstatSync(source.hostMemory).isDirectory()) throw new Error('the host memory source is not a directory');
  const kinds = new Set<string>(source.records);
  const byCodePoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const changed = fs
    .readdirSync(source.hostMemory)
    .filter((name) => kinds.has(HOST_MEMORY_NOTE.exec(name)?.[1] ?? ''))
    .flatMap((name) => {
      const stat = fs.lstatSync(path.join(source.hostMemory, name));
      return stat.isFile() ? [{ name, mtimeMs: stat.mtimeMs }] : [];
    })
    .filter((note) => note.mtimeMs > cursor.mtimeMs || (note.mtimeMs === cursor.mtimeMs && byCodePoint(note.name, cursor.name) > 0))
    .sort((a, b) => a.mtimeMs - b.mtimeMs || byCodePoint(a.name, b.name));
  const files: HostMemoryBundle['files'] = [];
  const withheld: string[] = [];
  let bytes = 0;
  let next = cursor;
  let taken = 0;
  for (const note of changed) {
    const fd = fs.openSync(
      path.join(source.hostMemory, note.name),
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    let raw: Buffer | null = null;
    try {
      if (fs.fstatSync(fd).isFile()) {
        const buffer = Buffer.alloc(NOTE_READ_MAX_BYTES + 1);
        raw = buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.length, 0));
      }
    } finally {
      fs.closeSync(fd);
    }
    const whole = raw && raw.length <= NOTE_READ_MAX_BYTES ? raw.toString('utf8') : null;
    if (whole === null || containsSecret(whole)) {
      withheld.push(note.name);
    } else {
      const truncated = Buffer.byteLength(whole) > BUNDLE_FILE_MAX_BYTES;
      const text = truncated ? Buffer.from(whole).subarray(0, BUNDLE_FILE_MAX_BYTES).toString('utf8').replace(/\u{FFFD}$/u, '') : whole;
      const file = { name: note.name, modified: new Date(note.mtimeMs).toISOString(), text, ...(truncated ? { truncated: true as const } : {}) };
      // Measured as it will travel: JSON escaping counts against the host's output cap.
      const size = Buffer.byteLength(JSON.stringify(file));
      if (files.length > 0 && bytes + size > BUNDLE_MAX_BYTES) break;
      bytes += size;
      files.push(file);
    }
    taken += 1;
    next = { mtimeMs: note.mtimeMs, name: note.name };
  }
  return { bundle: { files, withheld, remaining: changed.length - taken }, next };
}

function readCursors(stateDir: string): Record<string, BundleCursor> {
  const file = path.join(stateDir, BUNDLE_CURSOR);
  if (!fs.existsSync(file)) return {};
  return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, BundleCursor>;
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
 * Reads the top-level entry files of `parentDir/name`. The parent and then the folder are opened without following
 * a link, and every later path goes through /proc/self/fd of those descriptors, so replacing the folder or
 * anything in it mid-run cannot point a read anywhere else.
 */
function readEntryFolder(
  parentDir: string,
  name: string,
  maxEntries: number,
  hooks: ReadHooks = {},
): { files: Map<string, Buffer>; skipped: string[] } {
  const files = new Map<string, Buffer>();
  const skipped: string[] = [];
  const dirFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
  const groupFd = fs.openSync(parentDir, dirFlags);
  let dirFd: number;
  try {
    dirFd = fs.openSync(`/proc/self/fd/${groupFd}/${name}`, dirFlags);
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
    for (const file of names) {
      const content = ENTRY_NAME.test(file) && files.size < maxEntries ? readEntryFile(dirPath, file) : null;
      if (content === null || content.length === 0) skipped.push(file);
      else files.set(file, content);
    }
  } finally {
    fs.closeSync(dirFd);
  }
  const extra = skipped.length - maxEntries;
  return { files, skipped: extra > 0 ? [...skipped.slice(0, maxEntries), `(and ${extra} more)`] : skipped };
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

/** One entry in a month file: the new shape, parsed, or the first shape, kept verbatim until something re-files it. */
export interface Block {
  id: string;
  text: string;
  entry: Entry | null;
}

/** A month file's entries in order; a block in neither shape stops the publish rather than being rewritten. */
export function parseMonthFile(month: string, text: string): Block[] {
  const lines = text.replace(/\n+$/, '').split('\n');
  if (lines[0] !== `# ${month.slice(0, 7)}`) throw new Error(`${month} in the log repository has no month heading`);
  const chunks: string[][] = [];
  for (const line of lines.slice(1)) {
    if (line.startsWith('## ')) chunks.push([line]);
    else if (chunks.length > 0) chunks.at(-1)!.push(line);
    else if (line !== '') throw new Error(`${month} in the log repository has text before its first entry`);
  }
  return chunks.map((chunk) => {
    const blockText = chunk.join('\n').replace(/\n+$/, '') + '\n';
    const entry = parseEntry('', blockText);
    if (entry) return { id: entryId(entry.date, entry.title), text: blockText, entry };
    const legacy = parseLegacyEntry(blockText);
    if (legacy) return { id: legacy.id, text: blockText, entry: null };
    throw new Error(`${month} in the log repository holds an entry in neither known shape`);
  });
}

function renderMonthFile(month: string, blocks: Block[]): string {
  return `# ${month.slice(0, 7)}\n${blocks.map((block) => `\n${block.text}`).join('')}`;
}

const NEWEST_FIRST = (a: Block, b: Block) => b.id.slice(0, 10).localeCompare(a.id.slice(0, 10)) || a.id.localeCompare(b.id);

function monthLink(id: string): string {
  return `[${id.slice(0, 7)}](../${id.slice(0, 7)}.md)`;
}

/** The area files and their index, a pure function of every entry in the month files. */
function renderAreaFiles(blocks: Block[]): Map<string, string> {
  const current = blocks.filter((block) => block.entry).sort(NEWEST_FIRST);
  const legacy = blocks.length - current.length;
  const files = new Map<string, string>();
  const index = [
    '# Lessons by area',
    '',
    'Generated from the month files each time entries publish; do not edit by hand. Each area file holds every lesson tagged with that area, newest first. To change a lesson, publish one whose Replaces line names its id.',
    '',
    '| Area | Lessons |',
    '| --- | --- |',
  ];
  const sections: string[] = [];
  for (const area of AREAS) {
    const tagged = current.filter((block) => block.entry!.areas.includes(area));
    const file = `${areaSlug(area)}.md`;
    index.push(`| [${area}](${file}) | ${tagged.length} |`);
    sections.push('', `## ${area}`, '');
    if (tagged.length === 0) sections.push('No lessons yet.');
    for (const block of tagged) sections.push(`- \`${block.id}\` ${block.entry!.title} (${monthLink(block.id)})`);
    const heading = [`# Lessons: ${area}`, '', 'Generated from the month files; do not edit by hand.', ''];
    files.set(
      `${AREAS_DIR}/${file}`,
      tagged.length === 0
        ? [...heading, 'No lessons yet.', ''].join('\n')
        : [...heading, ...tagged.map((block) => block.text)].join('\n'),
    );
  }
  if (legacy > 0) {
    sections.push('', '## Not yet re-filed', '', `${legacy} older entries in the first shape are in the month files only:`, '');
    for (const block of blocks.filter((b) => !b.entry).sort(NEWEST_FIRST)) {
      sections.push(`- \`${block.id}\` ${block.text.split('\n')[0].split(' · ').slice(2).join(' · ')} (${monthLink(block.id)})`);
    }
  }
  files.set(AREAS_INDEX, [...index, ...sections, ''].join('\n'));
  return files;
}

/**
 * Applies the entries to the month files (removing what each one replaces) and regenerates the area files in
 * `work`. Returns the paths written and deleted, or the findings that stop the publish: a Replaces line naming
 * no published entry, or an id that collides with another entry. An entry already present word for word (one the
 * agent has not deleted yet) is skipped, Replaces line and all.
 */
function applyEntries(
  work: string,
  entries: Entry[],
  months: string[],
): { held: GateFinding[]; written: string[]; deleted: string[] } {
  const blocks = new Map(months.map((month) => [month, parseMonthFile(month, fs.readFileSync(path.join(work, month), 'utf8'))]));
  const all = () => [...blocks.values()].flat();
  const present = new Set(all().map((block) => block.text));
  const fresh = [...entries]
    .sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name))
    .filter((entry) => !present.has(renderEntry(entry)));
  const publishedCount = new Map<string, number>();
  for (const block of all()) publishedCount.set(block.id, (publishedCount.get(block.id) ?? 0) + 1);
  const ledgerFile = path.join(work, REPLACED_LEDGER);
  const ledger = fs.existsSync(ledgerFile) ? fs.readFileSync(ledgerFile, 'utf8').split('\n').filter(Boolean) : [];
  if (!ledger.every((id) => ENTRY_ID.test(id))) throw new Error(`${REPLACED_LEDGER} in the log repository holds a line that is not an id`);
  const superseded = new Set([...ledger, ...all().flatMap((block) => block.entry?.replaces ?? [])]);
  const replaced = new Set(fresh.flatMap((entry) => entry.replaces));
  const held: GateFinding[] = [];
  const freshIds = new Map<string, number>();
  for (const entry of fresh) {
    const id = entryId(entry.date, entry.title);
    freshIds.set(id, (freshIds.get(id) ?? 0) + 1);
  }
  for (const entry of fresh) {
    const id = entryId(entry.date, entry.title);
    if (publishedCount.has(id) || freshIds.get(id)! > 1) {
      held.push({ entry: entry.name, field: 'title', rule: 'duplicate-id' });
    } else if (superseded.has(id) || replaced.has(id)) {
      held.push({ entry: entry.name, field: 'title', rule: 'replaced' });
    }
    if (entry.replaces.some((target) => !publishedCount.has(target))) {
      held.push({ entry: entry.name, field: 'replaces', rule: 'replaces-unknown' });
    } else if (entry.replaces.some((target) => publishedCount.get(target)! > 1)) {
      held.push({ entry: entry.name, field: 'replaces', rule: 'replaces-ambiguous' });
    }
  }
  if (held.length > 0 || fresh.length === 0) return { held, written: [], deleted: [] };

  const touched = new Set<string>();
  for (const [month, monthBlocks] of blocks) {
    const kept = monthBlocks.filter((block) => !replaced.has(block.id));
    if (kept.length !== monthBlocks.length) {
      blocks.set(month, kept);
      touched.add(month);
    }
  }
  for (const entry of fresh) {
    const month = `${entry.date.slice(0, 7)}.md`;
    const text = renderEntry(entry);
    blocks.set(month, [...(blocks.get(month) ?? []), { id: entryId(entry.date, entry.title), text, entry }]);
    touched.add(month);
  }
  const written: string[] = [];
  const deleted: string[] = [];
  for (const month of [...touched].sort()) {
    const file = path.join(work, month);
    const monthBlocks = blocks.get(month)!;
    if (monthBlocks.length === 0) {
      fs.rmSync(file);
      deleted.push(month);
    } else {
      fs.rmSync(file, { force: true });
      fs.writeFileSync(file, renderMonthFile(month, monthBlocks), { flag: 'wx' });
      written.push(month);
    }
  }
  fs.mkdirSync(path.join(work, AREAS_DIR), { recursive: true });
  const generated = renderAreaFiles(all());
  if (replaced.size > 0) generated.set(REPLACED_LEDGER, [...new Set([...superseded, ...replaced])].sort().join('\n') + '\n');
  for (const [relative, content] of generated) {
    const file = path.join(work, relative);
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === content) continue;
    fs.rmSync(file, { force: true });
    fs.writeFileSync(file, content, { flag: 'wx' });
    written.push(relative);
  }
  return { held, written: written.sort(), deleted };
}

function writeGitConfig(options: PublishOptions): string {
  const config = path.join(options.stateDir, 'gitconfig');
  const lines = ['[user]', `\tname = ${COMMIT_NAME}`, `\temail = ${COMMIT_EMAIL}`];
  if (options.credentialHelper) lines.push('[credential]', `\thelper = ${options.credentialHelper}`);
  fs.writeFileSync(config, `${lines.join('\n')}\n`, { mode: 0o600 });
  return config;
}

/**
 * Builds the commit for the entries in an empty work tree that fetches only the target branch, then pushes the
 * verified commit by id, or with a dry run copies the resulting month and area files out instead. `pushed` is
 * false when the arming file went away before the push started: nothing left the host.
 */
function pushEntries(
  options: PublishOptions,
  entries: Entry[],
  armed: () => boolean,
): { held: GateFinding[]; pushed: boolean; changed: string[] } {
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
    const months: string[] = [];
    if (heads.includes(`refs/heads/${options.branch}`)) {
      run('fetch', '--quiet', 'origin', `refs/heads/${options.branch}`);
      parent = run('rev-parse', 'FETCH_HEAD').trim();
      for (const line of run('ls-tree', '-r', '-z', parent).split('\0').filter(Boolean)) {
        const [meta, name] = line.split('\t');
        const ours = MONTH_FILE.test(name) || name === AREAS_DIR || name.startsWith(`${AREAS_DIR}/`);
        if (ours && !meta.startsWith('100644 blob ')) throw new Error(`${name} in the log repository is not a regular file`);
        if (MONTH_FILE.test(name)) months.push(name);
      }
      run('reset', '--quiet', '--hard', parent);
    } else if (heads.length > 0) {
      throw new Error(`the log repository has branches but no ${options.branch}; refusing to start one beside them`);
    }
    const { held, written, deleted } = applyEntries(work, entries, months.sort());
    const changed = [...written, ...deleted].sort();
    if (held.length > 0) return { held, pushed: false, changed };
    if (options.dryRunDir) {
      fs.mkdirSync(options.dryRunDir, { recursive: false });
      for (const name of fs.readdirSync(work)) {
        if (MONTH_FILE.test(name)) fs.copyFileSync(path.join(work, name), path.join(options.dryRunDir, name));
      }
      if (fs.existsSync(path.join(work, AREAS_DIR))) {
        fs.cpSync(path.join(work, AREAS_DIR), path.join(options.dryRunDir, AREAS_DIR), { recursive: true });
      }
      return { held, pushed: false, changed };
    }
    if (changed.length === 0) return { held, pushed: false, changed };
    const expectedBlobs = new Map(written.map((file) => [file, run('hash-object', '--no-filters', '--', file).trim()]));
    run('add', '--all', '--', ...changed);
    const spans = [...new Set(entries.map((e) => e.span))].join(', ');
    const replacedCount = entries.reduce((count, entry) => count + entry.replaces.length, 0);
    run('commit', '--quiet', '-m', `Add lessons (${spans})${replacedCount > 0 ? `, replacing ${replacedCount}` : ''}`);
    const commit = run('rev-parse', 'HEAD').trim();
    const committed = (
      parent
        ? run('diff-tree', '--no-commit-id', '--name-only', '-r', '-z', parent, commit)
        : run('ls-tree', '-r', '--name-only', '-z', commit)
    )
      .split('\0')
      .filter(Boolean)
      .sort();
    if (JSON.stringify(committed) !== JSON.stringify(changed))
      throw new Error('the commit would carry files beyond the month and area files it wrote');
    for (const [file, expected] of expectedBlobs) {
      if (run('ls-tree', commit, '--', file).trim() !== `100644 blob ${expected}\t${file}`)
        throw new Error('git changed a file while committing it');
    }
    for (const file of deleted) {
      if (run('ls-tree', '--name-only', commit, '--', file).trim() !== '')
        throw new Error('the commit kept a file it should have deleted');
    }
    if (!armed()) return { held, pushed: false, changed };
    const visibility = options.visibility(options.remote);
    if (visibility !== 'private') {
      throw new Error(`the log repository is ${visibility || 'of unknown visibility'}, not private; refusing to publish`);
    }
    run('push', '--quiet', 'origin', `${commit}:refs/heads/${options.branch}`);
    return { held, pushed: true, changed };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

export function publish(
  options: PublishOptions,
  hooks: ReadHooks = {},
): PublishResult & { commitBundleCursor?: () => void } {
  fs.mkdirSync(options.stateDir, { recursive: true });
  if (options.dryRunDir) {
    const real = (dir: string) => path.join(fs.realpathSync(path.dirname(path.resolve(dir))), path.basename(dir));
    const relative = path.relative(fs.realpathSync(options.stateDir), real(options.dryRunDir));
    if (relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))) {
      throw new Error('the dry-run folder must be outside the publisher state folder');
    }
  }
  const release = acquireLock(options.stateDir);
  try {
    assertKnownWorkgroups(options.harvestSources, options.sources.dbPath);
    let envProblem: string | undefined;
    if (options.envFile) {
      try {
        fs.readFileSync(options.envFile);
        registerSecretsFromEnv(options.envFile);
        // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: an unreadable env file hands in no bundle, with the reason
      } catch (error) {
        envProblem = `the host env file could not be read (${(error as NodeJS.ErrnoException).code ?? 'error'})`;
      }
    }
    const armed = () => fs.lstatSync(path.join(options.stateDir, 'armed'), { throwIfNoEntry: false })?.isFile() === true;
    const { files, skipped } = options.entriesDir
      ? readEntryFolder(
          path.dirname(path.resolve(options.entriesDir)),
          path.basename(path.resolve(options.entriesDir)),
          MAX_BACKFILL_ENTRIES,
          hooks,
        )
      : options.groupDir
        ? readEntryFolder(options.groupDir, OUTBOX, MAX_OUTBOX_ENTRIES, hooks)
        : (() => {
            throw new Error('publish needs a group outbox or an entries folder');
          })();
    const entries: Entry[] = [];
    const held: GateFinding[] = [];
    for (const [name, bytes] of files) {
      const entry = parseEntry(name, bytes.toString('utf8'));
      if (entry && (entry.span !== 'backfill' || options.entriesDir)) entries.push(entry);
      else held.push({ entry: name, rule: 'format' });
    }
    if (entries.length > 0) {
      held.push(...gatePrivateEntries(entries, { ...options.sources, scratchDir: path.join(options.stateDir, 'scratch') }));
    }
    const isArmed = armed();
    // A real fire hands in the host memory notes changed since the last one. Anything that stops the bundle being
    // built (the secret check included) hands in none and leaves the cursor where it was.
    const hostMemory = options.groupDir ? options.harvestSources.find((source) => 'hostMemory' in source) : undefined;
    const cursors = readCursors(options.stateDir);
    let bundled: ReturnType<typeof buildHostMemoryBundle> | undefined;
    let bundleError: string | undefined;
    if (hostMemory && 'hostMemory' in hostMemory && envProblem) {
      bundleError = `${envProblem}; no notes were handed in`;
    } else if (hostMemory && 'hostMemory' in hostMemory) {
      try {
        bundled = buildHostMemoryBundle(
          hostMemory,
          cursors[hostMemory.hostMemory] ?? { mtimeMs: (options.now ?? Date.now)() - BUNDLE_FIRST_LOOKBACK_MS, name: '' },
        );
        // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: no bundle at all, reported to the agent, cursor unmoved
      } catch {
        bundleError = 'the host memory bundle could not be built; no notes were handed in';
      }
    }
    const harvest = {
      sources: agentView(options.harvestSources),
      areas: AREAS,
      ...(bundled ? { bundle: bundled.bundle } : {}),
      ...(bundleError ? { bundleError } : {}),
    };
    let outcome: { held: GateFinding[]; pushed: boolean; changed: string[] } | null = null;
    if (entries.length > 0 && held.length === 0 && (isArmed || options.dryRunDir)) {
      outcome = pushEntries(options, entries, armed);
      held.push(...outcome.held);
    }
    const heldNames = new Set(held.map((finding) => finding.entry));
    const waiting = () =>
      entries
        .filter((entry) => !heldNames.has(entry.name))
        .map((entry) => ({ name: entry.name, text: renderEntry(entry) }));
    if (options.dryRunDir) {
      return {
        armed: isArmed,
        published: [],
        waiting: waiting(),
        held,
        skipped,
        harvest,
        dryRun: outcome && held.length === 0 ? { dir: options.dryRunDir, changed: outcome.changed } : undefined,
      };
    }
    let result: PublishResult;
    if (!outcome || held.length > 0) {
      result = { armed: isArmed, published: [], waiting: waiting(), held, skipped, harvest };
    } else if (!outcome.pushed && outcome.changed.length > 0) {
      result = { armed: false, published: [], waiting: waiting(), held, skipped, harvest };
    } else {
      const published = entries.map((entry) => ({
        name: entry.name,
        sha256: createHash('sha256')
          .update(files.get(entry.name) ?? Buffer.alloc(0))
          .digest('hex'),
      }));
      result = { armed: true, published, waiting: [], held, skipped, harvest };
    }
    const status = path.join(options.stateDir, 'status.json');
    // The bundle is the wake data's alone: the status file keeps what happened, not a second copy of the notes.
    const { bundle: _bundle, ...statusHarvest } = result.harvest;
    fs.writeFileSync(`${status}.tmp`, JSON.stringify({ at: new Date().toISOString(), ...result, harvest: statusHarvest }, null, 2));
    fs.renameSync(`${status}.tmp`, status);
    const commit = () => {
      if (!bundled || !hostMemory || !('hostMemory' in hostMemory)) return;
      const cursorFile = path.join(options.stateDir, BUNDLE_CURSOR);
      fs.writeFileSync(`${cursorFile}.tmp`, JSON.stringify({ ...cursors, [hostMemory.hostMemory]: bundled.next }, null, 2));
      fs.renameSync(`${cursorFile}.tmp`, cursorFile);
    };
    if (!options.deferBundleCursor) commit();
    // Not serialized: the caller that delivers the result moves the cursor only after delivering it.
    Object.defineProperty(result, 'commitBundleCursor', { value: options.deferBundleCursor ? commit : () => {}, enumerable: false });
    return result as PublishResult & { commitBundleCursor: () => void };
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

export const VOCABULARY_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public-vocabulary.txt');

const GITHUB_REMOTE = /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]+?)(?:\.git)?$/;

/** A GitHub repository's visibility through the host's gh login; `unknown` for any other remote or any failure. */
function githubVisibility(remote: string): string {
  const match = GITHUB_REMOTE.exec(remote);
  if (!match) return 'unknown';
  try {
    const out = execFileSync(
      'gh',
      ['api', '--hostname', 'github.com', `repos/${match[1]}/${match[2]}`, '--jq', '[.full_name, .visibility] | @tsv'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000 },
    );
    const [fullName, visibility] = out.trim().split('\t');
    return fullName?.toLowerCase() === `${match[1]}/${match[2]}`.toLowerCase() && visibility ? visibility : 'unknown';
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: any failure reads as unknown, and unknown refuses the push
  } catch {
    return 'unknown';
  }
}

/**
 * The group comes from the host's own groups directory by folder name; a nested or outside path is refused. The
 * harvest's sources are install config, `.nanoclaw/agent-logs-sources.json` (shape: `sources.example.json` here).
 */
export function main(argv = process.argv.slice(2)): number {
  try {
    const installRoot = REPO_ROOT;
    const result = publish({
      groupDir: argv.includes('--entries-dir') ? undefined : resolveGroupFolderPath(argValue(argv, '--group')),
      entriesDir: argv.includes('--entries-dir') ? argValue(argv, '--entries-dir') : undefined,
      dryRunDir: argv.includes('--dry-run') ? path.resolve(argValue(argv, '--dry-run')) : undefined,
      stateDir: path.join(DATA_DIR, 'agent-logs'),
      remote: argValue(argv, '--remote'),
      branch: argv.includes('--branch') ? argValue(argv, '--branch') : 'main',
      sources: {
        installRoot,
        dbPath: path.join(installRoot, 'data', 'v2.db'),
        identifiersPath: path.join(installRoot, '.nanoclaw', 'public-boundary-identifiers'),
        vocabulary: loadPublicNames(VOCABULARY_FILE),
      },
      harvestSources: loadHarvestSources(path.join(installRoot, '.nanoclaw', 'agent-logs-sources.json')),
      gitEnv: { PATH: process.env.PATH, HOME: process.env.HOME },
      credentialHelper: '!gh auth git-credential',
      visibility: githubVisibility,
      deferBundleCursor: true,
      envFile: path.join(installRoot, '.env'),
    });
    // The cursor moves only once the wake line has been handed to the host in full.
    process.stdout.write(`${JSON.stringify({ wakeAgent: true, data: result })}\n`, (error) => {
      if (!error) result.commitBundleCursor?.();
    });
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
