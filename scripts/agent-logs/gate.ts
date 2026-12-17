/**
 * The privacy gate for agent-logs entries: the install-aware public-boundary scan plus the rules a name
 * list cannot express (digits, handles, code-shaped names, proper names). Findings carry the entry, the
 * field and the rule, never the matched text, so a hold can be reported without repeating what it caught.
 */
import fs from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';

import { COMMON_ACRONYMS, REGISTRY_COLUMNS, runReport } from '../check-public-boundary.js';
import { knownPrivateNames } from '../public-export/gate.js';

type Span = 'day' | 'week' | 'month' | 'year';

export interface Entry {
  /** The outbox file name, which is all a finding names. */
  name: string;
  date: string;
  span: Span;
  title: string;
  happened: string;
  changed: string;
  lesson: string;
}

type Field = 'title' | 'happened' | 'changed' | 'lesson';

type Rule =
  | 'format'
  | 'number'
  | 'handle'
  | 'code-name'
  | 'proper-name'
  | 'plain-text'
  | 'private-name'
  // The boundary scanner's own categories (private-identifier, email-address, …).
  | `scanner:${string}`;

export interface GateFinding {
  entry: string;
  field?: Field;
  rule: Rule;
}

const SEPARATOR = ' · ';
const HEADER = /^## (\d{4}-\d{2}-\d{2}) · (day|week|month|year) · (\S.*)$/;
const BODIES: Array<{ field: Exclude<Field, 'title'>; label: string }> = [
  { field: 'happened', label: '**What happened:** ' },
  { field: 'changed', label: '**What changed:** ' },
  { field: 'lesson', label: '**Lesson:** ' },
];
const MAX_TITLE_CHARS = 100;
const MAX_BODY_CHARS = 800;

export function renderEntry(entry: Omit<Entry, 'name'>): string {
  const header = `## ${entry.date}${SEPARATOR}${entry.span}${SEPARATOR}${entry.title}`;
  return [header, ...BODIES.map(({ field, label }) => `${label}${entry[field]}`)].join('\n\n') + '\n';
}

function isCalendarDate(value: string): boolean {
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** Exactly the rendered shape, or null: a draft that adds anything (a link, a list, a second entry) is refused whole. */
export function parseEntry(name: string, text: string): Entry | null {
  const lines = text.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n');
  if (lines.length !== 7 || lines[1] !== '' || lines[3] !== '' || lines[5] !== '') return null;
  const header = HEADER.exec(lines[0]);
  if (!header || !isCalendarDate(header[1])) return null;
  const title = header[3].trim();
  if (title.length > MAX_TITLE_CHARS) return null;
  const bodies: Partial<Record<Field, string>> = {};
  for (const [index, { field, label }] of BODIES.entries()) {
    const line = lines[2 + index * 2];
    if (!line.startsWith(label)) return null;
    const body = line.slice(label.length).trim();
    if (!body || body.length > MAX_BODY_CHARS) return null;
    bodies[field] = body;
  }
  const entry = { name, date: header[1], span: header[2] as Span, title, ...bodies } as Entry;
  return renderEntry(entry) === lines.join('\n') + '\n' ? entry : null;
}

// Printable ASCII only: no look-alike letters, typographic punctuation or invisible characters for a name to hide in.
const PLAIN_TEXT = /^[\x20-\x7E]*$/;
const NUMBER_WORD =
  /\b(?:two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion|trillion|dozens?|percent|percentage points?)\b|%/i;
const WORD = /[\p{L}\p{N}][\p{L}\p{N}\p{M}'’-]*/gu;
const CODE_SHAPES = [
  /`/,
  /[\p{L}\p{N}]_[\p{L}\p{N}]/u,
  /\p{L}\.\p{L}{2}/u,
  /[\p{L}\p{N}][/\\][\p{L}\p{N}]/u,
  /[<>{}[\]=|]/,
];

/** Public names are matched whole, case-insensitively, and masked before the word rules run. */
function maskPublicNames(text: string, publicNames: string[]): string {
  let masked = text;
  for (const name of [...publicNames].sort((a, b) => b.length - a.length)) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    masked = masked.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'giu'), (m) =>
      'x'.repeat(m.length),
    );
  }
  return masked;
}

function sentenceInitial(text: string, index: number): boolean {
  const before = text.slice(0, index).replace(/[\s"“‘'(]+$/u, '');
  return before === '' || /[.!?:]$/.test(before);
}

/** The rules a list cannot express, on one field's text. */
function styleRules(text: string, publicNames: string[]): Rule[] {
  const rules = new Set<Rule>();
  if (!PLAIN_TEXT.test(text)) rules.add('plain-text');
  if (/\p{N}/u.test(text) || NUMBER_WORD.test(text)) rules.add('number');
  if (text.includes('@')) rules.add('handle');
  if (CODE_SHAPES.some((shape) => shape.test(text))) rules.add('code-name');
  const masked = maskPublicNames(text, publicNames);
  for (const match of masked.matchAll(WORD)) {
    const word = match[0];
    if (!/\p{Lu}/u.test(word) || word === 'I') continue;
    const letters = word.replace(/[^\p{L}]/gu, '');
    if (letters.length > 1 && letters === letters.toUpperCase()) {
      if (!COMMON_ACRONYMS.has(letters.toLowerCase())) rules.add('proper-name');
      continue;
    }
    const titleCase = /^\p{Lu}[^\p{Lu}]*$/u.test(word);
    if (!titleCase) rules.add('code-name');
    else if (!sentenceInitial(masked, match.index)) rules.add('proper-name');
  }
  return [...rules];
}

export interface ScanSources {
  /** The install root: its .public-boundary-allowlist.json applies, as it does to every scan of this install. */
  installRoot: string;
  dbPath: string;
  identifiersPath: string;
  publicNames: string[];
  /** Where the scan writes its scratch file: host-only state, never a shared temporary directory. */
  scratchDir: string;
}

/** The literal name and, when it folds to an ASCII spelling, that spelling's parts with up to four non-alphanumerics between them. */
function nameMatchers(name: string): RegExp[] {
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, (char) => `\\${char}`);
  const matchers = [new RegExp(`(?<![\\p{L}\\p{N}])${escape(name)}(?![\\p{L}\\p{N}])`, 'iu')];

  // Letters outside ASCII other than modifier marks (an apostrophe-like letter) mean the name has no ASCII spelling.
  const folded = name.normalize('NFKD').replace(/\p{M}/gu, '');
  const parts = folded.match(/[A-Za-z0-9]+/g) ?? [];
  const hasNonAsciiLetter = [...folded].some((char) => /\p{L}/u.test(char) && !/[A-Za-z]|\p{Lm}/u.test(char));
  if (!hasNonAsciiLetter && parts.length > 0) {
    matchers.push(new RegExp(`(?<![A-Za-z0-9])${parts.join('[^A-Za-z0-9]{0,4}')}(?![A-Za-z0-9])`, 'i'));
  }
  return matchers;
}

// The shared loader skips a missing table or column silently; this gate refuses instead.

function assertCompleteInstall(sources: ScanSources): void {
  for (const dir of ['groups', path.join('data', 'repositories')]) {
    if (!fs.statSync(path.join(sources.installRoot, dir), { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`the install has no ${dir} directory, so its names cannot be loaded`);
    }
  }
  const db = new Database(sources.dbPath, { readonly: true, fileMustExist: true });
  try {
    for (const [table, columns] of Object.entries(REGISTRY_COLUMNS)) {
      const present = new Set(
        (db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map((row) => row.name),
      );
      const missing = columns.filter((column) => !present.has(column));
      if (missing.length > 0) throw new Error(`the install registry's ${table} lacks ${missing.join(', ')}`);
    }
  } finally {
    db.close();
  }
}

/**
 * Every entry through the boundary scanner in one pass, every install name as a bare case-insensitive word
 * (the scanner matches a short name only beside a context word), then the style rules. Throws when a scan
 * cannot vouch for its own coverage: the caller must not publish.
 */
export function gateEntries(entries: Entry[], sources: ScanSources): GateFinding[] {
  assertCompleteInstall(sources);
  const findings: GateFinding[] = [];
  const lineOwners: Array<{ entry: string; field?: Field }> = [];
  const chunks: string[] = [];
  for (const entry of entries) {
    const rendered = renderEntry(entry).split('\n');
    const fields: Array<Field | undefined> = [
      'title',
      undefined,
      'happened',
      undefined,
      'changed',
      undefined,
      'lesson',
      undefined,
    ];
    rendered.forEach((_, index) => lineOwners.push({ entry: entry.name, field: fields[index] }));
    chunks.push(rendered.join('\n'));
  }
  fs.mkdirSync(sources.scratchDir, { recursive: true });
  const scratch = fs.mkdtempSync(path.join(sources.scratchDir, 'scan-'));
  try {
    const messagePath = path.join(scratch, 'entries.md');
    fs.writeFileSync(messagePath, chunks.join('\n'), { mode: 0o600 });
    const report = runReport({
      root: sources.installRoot,
      index: false,
      portable: false,
      allowStructural: false,
      messagePath,
      messageRaw: true,
      dbPath: sources.dbPath,
      identifiersPath: sources.identifiersPath,
      // No GitHub lookup and no cache write: a cloned repository's names stay private even if it is public.
      publicRepositories: false,
      writeBaseline: false,
      acceptGrowth: false,
    });
    if (
      report.mode !== 'install-aware' ||
      report.registryOrigin !== 'explicit' ||
      report.identifiersOrigin !== 'explicit'
    ) {
      throw new Error('the boundary scan ran without both install identifier sources');
    }
    if (report.discoveryProblems.length > 0) {
      throw new Error(`identifier discovery incomplete: ${report.discoveryProblems.join('; ')}`);
    }
    // A path finding is about the scratch file's own name, which the entries never contain.
    for (const finding of report.findings.filter((f) => !f.inPath)) {
      const owner = lineOwners[finding.line - 1];
      if (!owner) throw new Error('a scanner finding fell outside every entry');
      findings.push({ ...owner, rule: `scanner:${finding.category}` });
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  const names = knownPrivateNames(
    {
      installRoot: sources.installRoot,
      dbPath: sources.dbPath,
      identifiersPath: sources.identifiersPath,
      allowlistPath: path.join(sources.installRoot, '.public-boundary-allowlist.json'),
    },
    sources.publicNames,
    { lookupPublic: false },
  ).flatMap(nameMatchers);
  for (const entry of entries) {
    for (const field of ['title', 'happened', 'changed', 'lesson'] as const) {
      const text = entry[field];
      const rules = styleRules(text, sources.publicNames);
      if (names.some((name) => name.test(text))) rules.push('private-name');
      for (const rule of rules) findings.push({ entry: entry.name, field, rule });
    }
  }
  return findings;
}
