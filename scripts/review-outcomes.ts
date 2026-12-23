/**
 * What happened to a merged PR afterwards (a fix that names it, a fix to the same files, a revert), and the `risk:high`
 * globs of `.github/labeler.yml`.
 */
import { execFileSync } from 'node:child_process';
import nodePath from 'node:path';

export interface PullRequestData {
  number: number;
  title: string;
  body: string;
  mergedAt: string; // ISO-8601 UTC
  files: string[];
  baseRefName: string;
}

export function globsForRiskHigh(config: Record<string, unknown>): string[] {
  const rules = config['risk:high'];
  const rule = Array.isArray(rules) && rules.length === 1 ? rules[0] : undefined;
  const entries = isSingleKey(rule, 'changed-files') ? rule['changed-files'] : undefined;
  const entry = Array.isArray(entries) && entries.length === 1 ? entries[0] : undefined;
  const globs = isSingleKey(entry, 'any-glob-to-any-file') ? entry['any-glob-to-any-file'] : undefined;
  if (typeof globs === 'string') return [globs];
  if (Array.isArray(globs) && globs.every((glob) => typeof glob === 'string')) return globs;
  throw new Error('labeler.yml "risk:high" must be exactly: - changed-files: - any-glob-to-any-file: [globs]');
}

function isSingleKey(value: unknown, key: string): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && Object.keys(value).join() === key;
}

/** `path.matchesGlob` does not match a dotfile segment deep inside a globstar. */
export function matchesAnyGlob(filePath: string, globs: string[]): boolean {
  return globs.some((glob) => nodePath.matchesGlob(filePath, glob));
}

// Same regexes codex-review.sh's merge-check reads at merge time.
const FIX_TITLE_RE = /^\s*fix(\([^)]*\))?!?:/i;

/**
 * Must strip exactly what codex-review.sh's `fix_link_state` strips: a `Fixes-PR:` line inside a
 * fence or HTML comment is a quoted example. An unclosed fence runs to the end of the body.
 */
export function stripFencedAndCommented(body: string): string {
  const lines = body.split('\n');
  const out: string[] = [];
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  const openRe = /^ {0,3}(`{3,}|~{3,})/;
  for (const line of lines) {
    const openMatch = openRe.exec(line);
    if (fenceChar === null) {
      if (openMatch) {
        fenceChar = openMatch[1][0] as '`' | '~';
        fenceLen = openMatch[1].length;
      } else {
        out.push(line);
      }
    } else if (
      openMatch &&
      openMatch[1][0] === fenceChar &&
      openMatch[1].length >= fenceLen &&
      /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/.test(line)
    ) {
      fenceChar = null;
      fenceLen = 0;
    }
  }
  return out.join('\n').replace(/<!--[\s\S]*?(-->|$)/g, '');
}

export function isFixTitle(title: string): boolean {
  return FIX_TITLE_RE.test(title);
}

const FIXES_PR_LINE_VALUE_RE = /^[ \t]*Fixes-PR:[ \t]*(.*)$/gim;
// Cross-repo `owner/repo#N` and "(upstream ...)" remarks are not this repo's PR numbers.
const CROSS_REPO_OR_UPSTREAM_RE = /\([^)]*\bupstream\b[^)]*\)|[\w.-]+\/[\w.-]+#\d+/gi;
const NONE_TOKEN_RE = /\bnone\b/i;

/** `none` alongside a number anywhere credits NOTHING: a contradictory declaration can't be trusted. */
export function extractFixesPrNumbers(body: string): number[] {
  const cleaned = stripFencedAndCommented(body);
  FIXES_PR_LINE_VALUE_RE.lastIndex = 0;
  const numbers = new Set<number>();
  let sawNone = false;
  let sawNumber = false;
  let match: RegExpExecArray | null;
  while ((match = FIXES_PR_LINE_VALUE_RE.exec(cleaned)) !== null) {
    const value = match[1].replace(CROSS_REPO_OR_UPSTREAM_RE, ' ');
    const lineNumbers = [...value.matchAll(/#(\d+)\b/g)].map((m) => Number(m[1]));
    const lineHasNone = NONE_TOKEN_RE.test(value);
    if (lineHasNone && lineNumbers.length > 0) return []; // contradictory on ONE line
    if (lineHasNone) sawNone = true;
    for (const n of lineNumbers) {
      numbers.add(n);
      sawNumber = true;
    }
  }
  if (sawNone && sawNumber) return []; // contradictory ACROSS separate lines
  return [...numbers];
}

export function hasFixesPrLine(body: string): boolean {
  return /^[ \t]*Fixes-PR:[ \t]*(?:#\d+|none)\b/im.test(stripFencedAndCommented(body));
}

const GENERATED_FILES = new Set(['src/upstream-ratchet.json', 'pnpm-lock.yaml', 'container/agent-runner/bun.lock']);

export function filesOverlap(a: string[], b: string[]): boolean {
  const bSet = new Set(b.filter((f) => !GENERATED_FILES.has(f)));
  return a.some((f) => bSet.has(f));
}

const REVERT_TITLE_RE = /^\s*revert\b/i;

/** Anchored to a line's start: a body that merely discusses a revert must not name a revert target. */
const REVERT_BODY_LINE_RE = /^[ \t]*(?:this\s+)?reverts?\b[^\n#]{0,60}?#(?<num>\d+)\b/gim;

function titleNamesTarget(title: string, target: PullRequestData): boolean {
  return title.includes(`#${target.number}`) || title.includes(target.title);
}

function bodyNamesNumber(body: string, number: number): boolean {
  REVERT_BODY_LINE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = REVERT_BODY_LINE_RE.exec(body)) !== null) {
    if (Number(match.groups?.num) === number) return true;
  }
  return false;
}

export function isRevertOf(candidate: PullRequestData, target: PullRequestData): boolean {
  const titleMatch = REVERT_TITLE_RE.test(candidate.title) && titleNamesTarget(candidate.title, target);
  return titleMatch || bodyNamesNumber(candidate.body, target.number);
}

export interface FollowUpResult {
  kind: 'link' | 'overlap' | 'none';
  prNumber: number | null;
}

/** `Fixes-PR: none` (or a contradictory body) must not stand in as file-overlap evidence; no trailer still falls through. */
function declaresFixesPrNone(body: string): boolean {
  return hasFixesPrLine(body) && extractFixesPrNumbers(body).length === 0;
}

/** `laterPRs` must already be filtered to merged after `candidate` and within `followupDays`. */
export function findFollowUp(candidate: PullRequestData, laterPRs: PullRequestData[]): FollowUpResult {
  for (const later of laterPRs) {
    if (extractFixesPrNumbers(later.body).includes(candidate.number)) {
      return { kind: 'link', prNumber: later.number };
    }
  }
  for (const later of laterPRs) {
    if (isFixTitle(later.title) && !declaresFixesPrNone(later.body) && filesOverlap(later.files, candidate.files)) {
      return { kind: 'overlap', prNumber: later.number };
    }
  }
  return { kind: 'none', prNumber: null };
}

export function findRevert(candidate: PullRequestData, laterPRs: PullRequestData[]): number | null {
  for (const later of laterPRs) {
    if (isRevertOf(later, candidate)) return later.number;
  }
  return null;
}

export const MS_PER_DAY = 24 * 60 * 60 * 1000;

export function isoWeekKey(dateIso: string): string {
  const date = new Date(dateIso);
  const utc = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = (utc.getUTCDay() + 6) % 7; // 0-based, week starting at the same fixed weekday every week
  utc.setUTCDate(utc.getUTCDate() - dayNum + 3);
  const isoYear = utc.getUTCFullYear();
  const jan4 = new Date(Date.UTC(isoYear, 0, 4));
  const jan4DayNum = (jan4.getUTCDay() + 6) % 7;
  const week1Anchor = new Date(jan4);
  week1Anchor.setUTCDate(jan4.getUTCDate() - jan4DayNum);
  const weekNum = Math.round((utc.getTime() - week1Anchor.getTime()) / (7 * MS_PER_DAY)) + 1;
  return `${isoYear}-W${String(weekNum).padStart(2, '0')}`;
}

export function isoWeekDateRange(isoWeek: string): { startIso: string; endIso: string } {
  const match = /^(\d{4})-W(\d{2})$/.exec(isoWeek);
  if (!match) throw new Error(`invalid ISO week key: ${isoWeek}`);
  const isoYear = Number(match[1]);
  const weekNum = Number(match[2]);
  const jan4 = new Date(Date.UTC(isoYear, 0, 4));
  const jan4DayNum = (jan4.getUTCDay() + 6) % 7;
  const week1Anchor = new Date(jan4);
  week1Anchor.setUTCDate(jan4.getUTCDate() - jan4DayNum);
  const start = new Date(week1Anchor);
  start.setUTCDate(week1Anchor.getUTCDate() + (weekNum - 1) * 7);
  const end = new Date(start);
  end.setUTCDate(start.getUTCDate() + 6);
  end.setUTCHours(23, 59, 59, 999);
  return { startIso: start.toISOString(), endIso: end.toISOString() };
}

function gh(args: string[]): string {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
}

interface RawPrFile {
  path?: string;
  filename?: string;
}

interface RawPr {
  number: number;
  title: string;
  body: string | null;
  mergedAt: string;
  changedFiles: number;
  files: RawPrFile[];
  baseRefName: string;
}

function fetchAllFilesViaRest(repo: string, prNumber: number): string[] {
  const raw = gh(['api', `repos/${repo}/pulls/${prNumber}/files`, '--paginate', '--slurp']);
  const pages = JSON.parse(raw) as RawPrFile[][];
  return pages.flat().map((f) => f.filename ?? f.path ?? '');
}

function resolveFiles(repo: string, pr: RawPr): string[] {
  if (pr.files.length < pr.changedFiles) {
    // gh pr list's `files` field truncates on large PRs; changedFiles is the true total.
    return fetchAllFilesViaRest(repo, pr.number);
  }
  return pr.files.map((f) => f.path ?? f.filename ?? '');
}

function toPullRequestData(repo: string, pr: RawPr): PullRequestData {
  return {
    number: pr.number,
    title: pr.title,
    body: pr.body ?? '',
    mergedAt: pr.mergedAt,
    files: resolveFiles(repo, pr),
    baseRefName: pr.baseRefName,
  };
}

export interface MergedPrSearchSlice {
  startIso: string;
  endIso: string;
}

export function computeMergedSearchSlices(sinceIso: string, untilIso: string): MergedPrSearchSlice[] {
  const untilMs = new Date(untilIso).getTime();
  let cursorMs = new Date(sinceIso).getTime();
  const slices: MergedPrSearchSlice[] = [];
  while (cursorMs <= untilMs) {
    const { endIso: weekEndIso } = isoWeekDateRange(isoWeekKey(new Date(cursorMs).toISOString()));
    const weekEndMs = new Date(weekEndIso).getTime();
    const sliceEndMs = Math.min(weekEndMs, untilMs);
    slices.push({ startIso: new Date(cursorMs).toISOString(), endIso: new Date(sliceEndMs).toISOString() });
    cursorMs = sliceEndMs + 1;
  }
  return slices;
}

/** Throws at the 1,000-result search cap: past it, search returns exactly 1,000 rows and no error. */
export function combineMergedPrSlices(
  sliceResults: readonly { slice: MergedPrSearchSlice; prs: readonly PullRequestData[] }[],
): PullRequestData[] {
  const byNumber = new Map<number, PullRequestData>();
  for (const { slice, prs } of sliceResults) {
    if (prs.length >= 1000) {
      throw new Error(
        `review-outcomes: fetchMergedPRs: search slice merged:${slice.startIso}..${slice.endIso} returned ` +
          `${prs.length} pull requests — GitHub's search API caps results at 1,000 per query and returns no error ` +
          `past that point, so this slice is likely truncated and silently wrong. Raising --limit cannot fix this; ` +
          `the window needs finer slicing than one ISO week for this period.`,
      );
    }
    for (const pr of prs) byNumber.set(pr.number, pr);
  }
  return [...byNumber.values()];
}

function fetchMergedPrsForSlice(repo: string, slice: MergedPrSearchSlice): PullRequestData[] {
  const raw = gh([
    'pr',
    'list',
    '--repo',
    repo,
    '--state',
    'merged',
    '--search',
    `merged:${slice.startIso}..${slice.endIso}`,
    '--json',
    'number,title,body,mergedAt,changedFiles,files,baseRefName',
    '--limit',
    '1000',
  ]);
  const prs = JSON.parse(raw) as RawPr[];
  return prs.map((pr) => toPullRequestData(repo, pr));
}

// GitHub's search index can lag a just-completed merge.
const SEARCH_TOTAL_COUNT_RETRY_WAIT_MS = 3000;

function sleepMsSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Must send exactly the search qualifiers `fetchMergedPrsForSlice` uses. */
function fetchMergedPrTotalCount(repo: string, sinceIso: string, untilIso: string): number {
  const raw = gh([
    'api',
    '-X',
    'GET',
    'search/issues',
    '-f',
    `q=repo:${repo} is:pr is:merged merged:${sinceIso}..${untilIso}`,
    '--jq',
    '.total_count',
  ]);
  const count = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(count)) {
    throw new Error(
      `review-outcomes: fetchMergedPrTotalCount: unparseable total_count from gh: ${JSON.stringify(raw)}`,
    );
  }
  return count;
}

/** A malformed `merged:` bound returns an empty or partial result with no error. Search allows 30 requests/minute. */
export function verifyMergedPrTotalCount(
  combinedCount: number,
  window: { repo: string; sinceIso: string; untilIso: string },
  fetchTotal: (repo: string, sinceIso: string, untilIso: string) => number = fetchMergedPrTotalCount,
  wait: (ms: number) => void = sleepMsSync,
): void {
  const first = fetchTotal(window.repo, window.sinceIso, window.untilIso);
  if (first === combinedCount) return;
  wait(SEARCH_TOTAL_COUNT_RETRY_WAIT_MS);
  const second = fetchTotal(window.repo, window.sinceIso, window.untilIso);
  if (second === combinedCount) return;
  throw new Error(
    `review-outcomes: fetchMergedPRs: combined per-week slices for merged:${window.sinceIso}..${window.untilIso} ` +
      `produced ${combinedCount} unique pull request(s), but GitHub search's total_count for the identical window ` +
      `and qualifiers is ${second} (first read: ${first}) after one retry for search-index lag. A malformed or ` +
      `unparsed search bound can return 0 rows (or a partial count) with no error at all — never proceeding on a ` +
      `mismatched count.`,
  );
}

export function fetchMergedPRs(repo: string, sinceIso: string, untilIso: string): PullRequestData[] {
  const slices = computeMergedSearchSlices(sinceIso, untilIso);
  const sliceResults = slices.map((slice) => ({ slice, prs: fetchMergedPrsForSlice(repo, slice) }));
  const combined = combineMergedPrSlices(sliceResults);
  // One `untilIso` bounds both, so a PR merging mid-run can't manufacture a mismatch.
  verifyMergedPrTotalCount(combined.length, { repo, sinceIso, untilIso });
  return combined;
}
