/**
 * The privacy gate for agent-logs entries: the install-aware public-boundary scan plus the rules a name
 * list cannot express (figures, handles, install code names, proper names), with public technical vocabulary allowed. Findings carry the entry, the
 * field and the rule, never the matched text, so a hold can be reported without repeating what it caught.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';

import { containsSecret, detectSecret } from '../../src/secret-scrubber.js';
import { COMMON_ACRONYMS, REGISTRY_COLUMNS, runReport } from '../check-public-boundary.js';
import { knownPrivateNames } from '../public-export/gate.js';

const SPANS = ['day', 'week', 'month', 'year', 'backfill'] as const;
type Span = (typeof SPANS)[number];

/** The fixed area list: an entry names one to three, and the host gate writes one reference file per area. */
export const AREAS = [
  'harness',
  'review loop',
  'verification',
  'analytics accuracy',
  'data modeling',
  'agent capability',
  'agent build and SDLC',
  'orchestration',
  'security',
  'cost and latency',
] as const;
export type Area = (typeof AREAS)[number];
const MAX_AREAS = 3;

const PROSE_FIELDS = [
  { field: 'failure', label: '**Failure mode:** ' },
  { field: 'cause', label: '**Root cause:** ' },
  { field: 'fix', label: '**Fix:** ' },
  { field: 'guard', label: '**Guard:** ' },
  { field: 'apply', label: '**Apply it:** ' },
] as const;
type ProseField = (typeof PROSE_FIELDS)[number]['field'];
const AREAS_LABEL = '**Areas:** ';
const REPLACES_LABEL = '**Replaces:** ';

export interface Entry {
  /** The outbox file name, which is all a finding names. */
  name: string;
  date: string;
  span: Span;
  title: string;
  areas: Area[];
  failure: string;
  cause: string;
  fix: string;
  guard: string;
  apply: string;
  /** Ids of published entries this one merges or re-files; the host removes them when it publishes this one. */
  replaces: string[];
}

type Field = 'title' | ProseField | 'replaces';

type Rule =
  | 'format'
  | 'number'
  | 'handle'
  | 'code-name'
  | 'proper-name'
  | 'plain-text'
  | 'private-name'
  | 'replaces-unknown'
  | 'replaces-ambiguous'
  | 'replaced'
  | 'duplicate-id'
  | 'credential'
  | 'person-name'
  | 'long-number'
  // The boundary scanner's own categories (private-identifier, email-address, …).
  | `scanner:${string}`;

export interface GateFinding {
  entry: string;
  field?: Field;
  rule: Rule;
  /**
   * Private tier only, so the agent knows what to rewrite: the person's word as written, or which kind of credential
   * the detector saw. Never the credential itself.
   */
  detail?: string;
}

const SEPARATOR = ' · ';
const HEADER = new RegExp(`^## (\\d{4}-\\d{2}-\\d{2}) · (${SPANS.join('|')}) · (\\S.*)$`);
const LEGACY_HEADER = /^## (\d{4}-\d{2}-\d{2}) · (day|week|month|year) · (\S.*)$/;
const LEGACY_BODIES = ['**What happened:** ', '**What changed:** ', '**Lesson:** '];
export const ENTRY_ID = /^\d{4}-\d{2}-\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_TITLE_CHARS = 100;
const MAX_BODY_CHARS = 800;
const MAX_REPLACES = 12;

/** The stable id the index lists and a later entry's Replaces line names: the date and the title's words. */
export function entryId(date: string, title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/, '');
  return `${date}-${slug || 'untitled'}`;
}

export function areaSlug(area: Area): string {
  return area.toLowerCase().replace(/[^a-z0-9]+/g, '-');
}

/** The entry's lines with the field each belongs to, so a scanner finding on a line can name its field. */
function renderLines(entry: Omit<Entry, 'name'>): Array<{ line: string; field?: Field }> {
  const lines: Array<{ line: string; field?: Field }> = [
    { line: `## ${entry.date}${SEPARATOR}${entry.span}${SEPARATOR}${entry.title}`, field: 'title' },
    { line: `${AREAS_LABEL}${entry.areas.join(', ')}` },
    ...PROSE_FIELDS.map(({ field, label }) => ({ line: `${label}${entry[field]}`, field })),
  ];
  if (entry.replaces.length > 0) lines.push({ line: `${REPLACES_LABEL}${entry.replaces.join(', ')}`, field: 'replaces' });
  return lines.flatMap((line, index) => (index === 0 ? [line] : [{ line: '' }, line]));
}

export function renderEntry(entry: Omit<Entry, 'name'>): string {
  return renderLines(entry)
    .map(({ line }) => line)
    .join('\n')
    .concat('\n');
}

function isCalendarDate(value: string): boolean {
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function parseList(line: string, label: string): string[] | null {
  if (!line.startsWith(label)) return null;
  const items = line.slice(label.length).split(', ');
  return items.every((item) => item.length > 0 && item === item.trim()) ? items : null;
}

/** Exactly the rendered shape, or null: a draft that adds anything (a link, a list, a second entry) is refused whole. */
export function parseEntry(name: string, text: string): Entry | null {
  const lines = text.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n');
  if (lines.length !== 13 && lines.length !== 15) return null;
  if (lines.some((line, index) => index % 2 === 1 && line !== '')) return null;
  const header = HEADER.exec(lines[0]);
  if (!header || !isCalendarDate(header[1])) return null;
  const span = header[2] as Span;
  const title = header[3].trim();
  if (title.length > MAX_TITLE_CHARS) return null;
  const areas = parseList(lines[2], AREAS_LABEL);
  if (!areas || areas.length > MAX_AREAS || new Set(areas).size !== areas.length) return null;
  if (!areas.every((area) => (AREAS as readonly string[]).includes(area))) return null;
  const bodies: Partial<Record<ProseField, string>> = {};
  for (const [index, { field, label }] of PROSE_FIELDS.entries()) {
    const line = lines[4 + index * 2];
    if (!line.startsWith(label)) return null;
    const body = line.slice(label.length).trim();
    if (!body || body.length > MAX_BODY_CHARS) return null;
    bodies[field] = body;
  }
  let replaces: string[] = [];
  if (lines.length === 15) {
    if (span === 'day') return null;
    const ids = parseList(lines[14], REPLACES_LABEL);
    if (!ids || ids.length > MAX_REPLACES || new Set(ids).size !== ids.length) return null;
    if (!ids.every((id) => ENTRY_ID.test(id))) return null;
    // A revision under the same id could not be told apart from the entry it replaces; a new lesson needs a new id.
    if (ids.includes(entryId(header[1], title))) return null;
    replaces = ids;
  }
  const entry = { name, date: header[1], span, title, areas: areas as Area[], ...bodies, replaces } as Entry;
  return renderEntry(entry) === lines.join('\n') + '\n' ? entry : null;
}

export interface LegacyEntry {
  id: string;
  date: string;
  title: string;
}

/** An entry in the first published shape (What happened, What changed, Lesson), kept until a later entry re-files it. */
export function parseLegacyEntry(text: string): LegacyEntry | null {
  const lines = text.replace(/\n+$/, '').split('\n');
  if (lines.length !== 7 || lines[1] !== '' || lines[3] !== '' || lines[5] !== '') return null;
  const header = LEGACY_HEADER.exec(lines[0]);
  if (!header || !isCalendarDate(header[1])) return null;
  const bodyOk = (line: string, label: string) => {
    const body = line.slice(label.length);
    return line.startsWith(label) && body.length > 0 && body === body.trim() && body.length <= MAX_BODY_CHARS;
  };
  if (!LEGACY_BODIES.every((label, index) => bodyOk(lines[2 + index * 2], label))) return null;
  return { id: entryId(header[1], header[3].trim()), date: header[1], title: header[3].trim() };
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

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Public names and vocabulary are matched whole, case-insensitively, and masked before the word rules run. */
function maskPublicNames(text: string, publicNames: string[]): string {
  let masked = text;
  for (const name of [...publicNames].sort((a, b) => b.length - a.length)) {
    masked = masked.replace(new RegExp(`(?<![\\p{L}\\p{N}_.-])${escapeRegex(name)}(?![\\p{L}\\p{N}_]|[.-][\\p{L}\\p{N}])`, 'giu'), (m) =>
      'x'.repeat(m.length),
    );
  }
  return masked;
}

/**
 * A code span passes only when every space-separated token in it is a public vocabulary term (a multiword term
 * counts as one token), a flag naming one (`--frozen-lockfile`), or a setting whose key and value are both listed.
 * No number passes in a span: a run of settings can carry figures however small each one is. Anything else in
 * backticks is code from the install, which the entry must describe in words.
 */
function publicCodeSpan(content: string, vocabulary: Set<string>): boolean {
  const phrases = [...vocabulary].filter((term) => term.includes(' ')).sort((a, b) => b.length - a.length);
  let joined = content.trim();
  for (const phrase of phrases) {
    joined = joined.replace(new RegExp(`(?<!\\S)${escapeRegex(phrase)}(?!\\S)`, 'gi'), phrase.replace(/ /g, '\u{E000}'));
  }
  const tokens = joined
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => token.replace(/\u{E000}/gu, ' '));
  const listed = (token: string) => vocabulary.has(token.toLowerCase());
  const flag = (token: string) => /^--?[^-]/.test(token) && listed(token.replace(/^--?/, ''));
  return (
    tokens.length > 0 &&
    tokens.every((token) => {
      if (listed(token) || flag(token)) return true;
      const setting = /^(--?)?([^=]+)=([^=]+)$/.exec(token);
      return setting !== null && listed(setting[2]) && listed(setting[3]);
    })
  );
}

/**
 * Masks each public code span; a span that is not public is left in place for the code-name rule to refuse. A span
 * touching a letter or digit is never public, so adjacent spans cannot glue a name together.
 */
function maskCodeSpans(text: string, vocabulary: Set<string>): string {
  return text.replace(/(?<![\p{L}\p{N}`])`([^`]+)`(?![\p{L}\p{N}`])/gu, (span, content: string) =>
    publicCodeSpan(content, vocabulary) ? 'x'.repeat(span.length) : span,
  );
}

function sentenceInitial(text: string, index: number): boolean {
  const before = text.slice(0, index).replace(/[\s"“‘'(]+$/u, '');
  return before === '' || /[.!?:]$/.test(before);
}

/** The rules a list cannot express, on one field's text. */
function styleRules(text: string, publicNames: string[], vocabulary: Set<string>): Rule[] {
  const rules = new Set<Rule>();
  if (!PLAIN_TEXT.test(text)) rules.add('plain-text');
  if (text.includes('@')) rules.add('handle');
  if (/\p{N}/u.test(text) || NUMBER_WORD.test(text)) rules.add('number');
  const masked = maskPublicNames(maskCodeSpans(text, vocabulary), [...publicNames, ...vocabulary]);
  if (CODE_SHAPES.some((shape) => shape.test(masked))) rules.add('code-name');
  for (const match of masked.matchAll(WORD)) {
    const word = match[0];
    if (!/\p{Lu}/u.test(word) || word === 'I') continue;
    // An abbreviation's plural or possessive ("PRs", "SDK's") is judged by the abbreviation.
    const letters = word.replace(/(?<=\p{Lu}{2,})(?:s|['’]s)$/u, '').replace(/[^\p{L}]/gu, '');
    if (letters.length > 1 && letters === letters.toUpperCase()) {
      if (!COMMON_ACRONYMS.has(letters.toLowerCase()) && !vocabulary.has(letters.toLowerCase())) rules.add('proper-name');
      continue;
    }
    const titleCase = /^\p{Lu}[^\p{Lu}]*$/u.test(word);
    if (!titleCase) rules.add('code-name');
    else if (!sentenceInitial(masked, match.index)) rules.add('proper-name');
  }
  return [...rules];
}

/** What the install-aware scan reads: enough for the private tier. */
export interface InstallSources {
  /** The install root: its .public-boundary-allowlist.json applies, as it does to every scan of this install. */
  installRoot: string;
  dbPath: string;
  identifiersPath: string;
  /** Where the scan writes its scratch file: host-only state, never a shared temporary directory. */
  scratchDir: string;
  /**
   * Public technical vocabulary (tools, APIs, config keys, test names). The public tier allows these in prose or a
   * code span, masking only the style rules: an install name that is also a vocabulary term is still refused. The
   * private tier never reads a one-word display name that is a public term as a person.
   */
  vocabulary: string[];
}

/** The public tier also needs the names allowed out. */
export interface ScanSources extends InstallSources {
  publicNames: string[];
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

function assertCompleteInstall(sources: InstallSources): void {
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

/** Every entry's lines through the install-aware boundary scanner in one pass; each finding names its entry and field. */
function scanEntries(entries: Entry[], sources: InstallSources): Array<{ entry: string; field?: Field; category: string }> {
  assertCompleteInstall(sources);
  const findings: Array<{ entry: string; field?: Field; category: string }> = [];
  const lineOwners: Array<{ entry: string; field?: Field }> = [];
  const chunks: string[] = [];
  for (const entry of entries) {
    const rendered = renderLines(entry);
    for (const { field } of rendered) lineOwners.push({ entry: entry.name, field });
    chunks.push(rendered.map(({ line }) => line).join('\n'));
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
      findings.push({ ...owner, category: finding.category });
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  return findings;
}

const TEXT_FIELDS = ['title', ...PROSE_FIELDS.map(({ field }) => field)] as const;

/**
 * The public tier, for anything derived for outside use: every entry through the boundary scanner, every install
 * name as a bare case-insensitive word (the scanner matches a short name only beside a context word), then the
 * style rules. Throws when a scan cannot vouch for its own coverage: the caller must not release anything.
 */
export function gateEntries(entries: Entry[], sources: ScanSources): GateFinding[] {
  const findings: GateFinding[] = scanEntries(entries, sources).map(({ category, ...owner }) => ({
    ...owner,
    rule: `scanner:${category}`,
  }));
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
  const vocabulary = new Set(sources.vocabulary.map((term) => term.toLowerCase()));
  for (const entry of entries) {
    for (const field of TEXT_FIELDS) {
      const text = entry[field];
      const rules = styleRules(text, sources.publicNames, vocabulary);
      if (names.some((name) => name.test(text))) rules.push('private-name');
      if (containsSecret(text)) rules.push('credential');
      for (const rule of rules) findings.push({ entry: entry.name, field, rule });
    }
    if (entry.replaces.some((id) => names.some((name) => name.test(id)))) {
      findings.push({ entry: entry.name, field: 'replaces', rule: 'private-name' });
    }
  }
  return findings;
}

/**
 * Scanner categories the private tier allows: install names (workgroups, companies, agents, repositories) are what
 * makes a private lesson usable. People are refused separately, by the registry's own person names.
 */
const PRIVATE_TIER_ALLOWED_SCANS = new Set(['private-identifier', 'generated-install-identifier']);

/** A phone number or a row-level identifier: nine or more digits in one run, allowing phone punctuation between them. */
const LONG_NUMBER = /\d(?:[\s().+-]{0,3}\d){8,}/;

/**
 * The people the install's registry knows. A display name shaped like a person's (two to four capitalized words,
 * lowercase surname particles allowed) is matched whole and case-insensitively, and by its first and last words as
 * capitalized words, since an entry may name someone by given name or surname alone. A one-word capitalized name is
 * matched as written. Any other name (a handle, a lowercase or hyphenated name, a phrase) is matched whole in any
 * case. Placeholders and names made only of public terms (a tool's name) are skipped.
 */
const FULL_NAME =
  /^\p{Lu}[\p{L}'-]*(?:\s(?:(?:van|von|der|den|de|del|della|di|da|du|la|le|bin|al|ten|ter)\s)*\p{Lu}[\p{L}'.-]*){1,3}$/u;
const GIVEN_NAME = /^\p{Lu}\p{Ll}+$/u;
const PLACEHOLDER_NAMES = ['unknown', 'user', 'bot', 'system'];
const COMMON_WORDS_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'common-words.txt');
/** Common English words: a one-word name on this list would hold ordinary prose, so it never counts alone. */
function commonWords(): string[] {
  return fs
    .readFileSync(COMMON_WORDS_FILE, 'utf8')
    .split('\n')
    .map((line) => line.trim().toLowerCase())
    .filter((line) => line && !line.startsWith('#'));
}

function personMatchers(dbPath: string, vocabulary: string[]): RegExp[] {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  let names: string[];
  try {
    names = (db.prepare('SELECT display_name FROM users').all() as Array<{ display_name: unknown }>)
      .map((row) => (typeof row.display_name === 'string' ? row.display_name.trim() : ''))
      .filter(Boolean);
  } finally {
    db.close();
  }
  // A whole name is skipped only when it is a placeholder or made of public terms; common words skip one word alone.
  const notPeople = new Set([...vocabulary.map((term) => term.toLowerCase()), ...PLACEHOLDER_NAMES]);
  const skip = new Set([...notPeople, ...commonWords()]);
  const asWritten = (word: string) => new RegExp(`(?<![\\p{L}\\p{N}])${word}(?![\\p{L}\\p{N}])`, 'u');
  const matchers: RegExp[] = [];
  for (const name of new Set(names)) {
    const words = name.split(/\s+/);
    const lower = name.toLowerCase();
    if (notPeople.has(lower) || words.every((word) => notPeople.has(word.toLowerCase()))) continue;
    if (FULL_NAME.test(name)) {
      matchers.push(...nameMatchers(name));
      for (const word of new Set([words[0], words[words.length - 1]])) {
        if (GIVEN_NAME.test(word) && !skip.has(word.toLowerCase())) matchers.push(asWritten(word));
      }
    } else if (skip.has(lower)) {
      continue;
    } else if (GIVEN_NAME.test(name)) {
      matchers.push(asWritten(name));
    } else if (/\p{L}{3}/u.test(name)) {
      matchers.push(...nameMatchers(name));
    }
  }
  return matchers;
}

/**
 * The private tier, for the operator's own log repository: an entry may name companies, systems, tables and
 * metrics, and carry technique numbers. It refuses a credential or token shape (the outbound secret scrubber's own
 * patterns), an email, chat id, tenant URL or vendor organization id (the boundary scanner), a person the registry
 * knows, an @ handle, a phone number or row-level identifier, and any character outside plain ASCII, where a
 * look-alike letter could hide any of those.
 */
export function gatePrivateEntries(entries: Entry[], sources: InstallSources): GateFinding[] {
  const findings: GateFinding[] = scanEntries(entries, sources)
    .filter(({ category }) => !PRIVATE_TIER_ALLOWED_SCANS.has(category))
    .map(({ category, ...owner }) => ({ ...owner, rule: `scanner:${category}` }));
  const people = personMatchers(sources.dbPath, sources.vocabulary);
  for (const entry of entries) {
    const fields: Array<[Field, string]> = [
      ...TEXT_FIELDS.map((field): [Field, string] => [field, entry[field]]),
      ['replaces', entry.replaces.join(', ')],
    ];
    for (const [field, text] of fields) {
      if (!text) continue;
      const add = (rule: Rule, detail?: string) => findings.push({ entry: entry.name, field, rule, ...(detail ? { detail } : {}) });
      if (!PLAIN_TEXT.test(text)) add('plain-text');
      if (text.includes('@')) add('handle');
      const secret = detectSecret(text);
      if (secret) add('credential', secret);
      if (LONG_NUMBER.test(text)) add('long-number');
      for (const person of people) {
        const match = person.exec(text);
        if (match) {
          add('person-name', match[0]);
          break;
        }
      }
    }
  }
  return findings;
}
