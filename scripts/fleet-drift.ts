#!/usr/bin/env tsx
/**
 * Daily control-band fleet-health check, run by a systemd timer (data/systemd/ holds reference
 * copies). Fail-closed: any unreadable source throws, never a silent zero. Banded metrics breach at
 * median + 3×MAD of the prior days (warm-up below 7 days, except the instruction-stack tripwire). A
 * breach files one `fleet-drift` issue per metric; an open issue with that title prefix IS the
 * cooldown, and closing it re-arms. Each workgroup's memory tree is linted, read-only, as a static check of the same
 * kind.
 *
 * FLEET_DRIFT_DRY_RUN=1 writes to a temp path and never files, but still reads the REAL history.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import Database from 'better-sqlite3';

import { DATA_DIR, REPO_ROOT } from '../src/config.js';
import { flattenClaudeMd } from '../src/agents-md-flatten.js';
import { compareVersions, readArg } from '../src/container-updates.js';
import { parseLogStamp } from '../src/log.js';
import { resolveInboundDbPath } from '../src/modules/mailbox/host-inbound.js';

export interface BandResult {
  breach: boolean;
  median: number;
  madScaled: number;
  threshold: number;
}

export function median(nums: number[]): number {
  if (nums.length === 0) return 0;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/** MAD scaled ×1.4826. MAD 0 (flat history) would flag any nonzero value, hence `flatZeroGuardAbs`. */
export function checkBand(value: number, priorValues: number[], flatZeroGuardAbs: number): BandResult {
  const med = median(priorValues);
  const madRaw = median(priorValues.map((v) => Math.abs(v - med)));
  const madScaled = madRaw * 1.4826;
  if (madScaled === 0) {
    const threshold = med * 1.5;
    return { breach: value > threshold && value - med > flatZeroGuardAbs, median: med, madScaled, threshold };
  }
  const threshold = med + 3 * madScaled;
  return { breach: value > threshold, median: med, madScaled, threshold };
}

/** A paused series is an absorbing state: flag it once it's been sitting unresumed for a few days. */
export function pausedSeriesBreach(pausedSeries: number, oldestPausedDays: number): boolean {
  return pausedSeries > 0 && oldestPausedDays >= 3;
}

/** Below recurrence.ts SCRIPT_FAIL_PAUSE_CAP (8), to catch the streak before it pauses itself. */
export function failedStreakBreach(failedStreakMax: number): boolean {
  return failedStreakMax >= 6;
}

export function isDuplicateBreach(openTitles: string[], metric: string): boolean {
  const prefix = `fleet-drift: ${metric} `;
  return openTitles.some((t) => t.startsWith(prefix));
}

export function isWarmingUp(priorLineCount: number): boolean {
  return priorLineCount < 7;
}

/** Excludes cancelled/paused series: nothing resets a dead series' streak, so it would breach forever. */
export function isLiveForStreak(latestStatus: string): boolean {
  return latestStatus !== 'cancelled' && latestStatus !== 'paused';
}

export interface PauseState {
  [seriesKey: string]: string; // ISO timestamp this script first observed the series paused
}

/**
 * `pauseTask` stamps no timestamp, so first-observed-paused is tracked across runs: a LOWER bound
 * on pause duration.
 */
export function advancePauseState(
  prevState: PauseState,
  currentlyPausedKeys: string[],
  nowIso: string,
): { state: PauseState; oldestPausedDays: number } {
  const state: PauseState = {};
  for (const key of currentlyPausedKeys) state[key] = prevState[key] ?? nowIso;

  const firstSeenMs = Object.values(state).map((iso) => Date.parse(iso));
  if (firstSeenMs.length === 0) return { state, oldestPausedDays: 0 };
  const oldestPausedDays = (Date.parse(nowIso) - Math.min(...firstSeenMs)) / (24 * 60 * 60 * 1000);
  return { state, oldestPausedDays };
}

interface TaskRow {
  id: string;
  series_id: string | null;
  status: string;
  seq: number;
  timestamp: string;
}

interface SeriesStat {
  latestStatus: string;
  latestTimestamp: string;
  failedStreak: number;
}

/**
 * Input ordered by seq DESC. `failedStreak` must match `trailingFailedRuns` in
 * src/modules/scheduling/db.ts: only 'completed'/'failed' rows count.
 */
export function computeSeriesStats(rowsDescBySeq: TaskRow[]): Map<string, SeriesStat> {
  const bySeries = new Map<string, TaskRow[]>();
  for (const row of rowsDescBySeq) {
    const key = row.series_id ?? row.id;
    const arr = bySeries.get(key);
    if (arr) arr.push(row);
    else bySeries.set(key, [row]);
  }
  const result = new Map<string, SeriesStat>();
  for (const [key, rows] of bySeries) {
    let failedStreak = 0;
    for (const r of rows) {
      if (r.status !== 'completed' && r.status !== 'failed') continue;
      if (r.status !== 'failed') break;
      failedStreak++;
    }
    result.set(key, { latestStatus: rows[0].status, latestTimestamp: rows[0].timestamp, failedStreak });
  }
  return result;
}

// eslint-disable-next-line no-control-regex -- deliberately matches the ANSI CSI escape byte to strip src/log.ts's color codes
const ANSI_RE = /\x1b\[[0-9;]*m/g;
const ERROR_LINE_RE = /^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3})([+-]\d{2}:\d{2})?\] ERROR\b/;
// An offset-less legacy line's true instant is unrecoverable, so its window membership is best-effort.
export function countRecentErrorLines(content: string, nowMs: number, windowMs = 24 * 60 * 60 * 1000): number {
  let count = 0;
  for (const rawLine of content.split('\n')) {
    const m = ERROR_LINE_RE.exec(rawLine.replace(ANSI_RE, ''));
    if (!m) continue;
    const parsed = parseLogStamp(m[1], m[2]);
    if (parsed && nowMs - parsed.ms <= windowMs) count++;
  }
  return count;
}

function collectDisk(dataDir: string): { usedBytes: number; pct: number } {
  const out = execFileSync('df', ['--output=used,pcent', dataDir], { encoding: 'utf-8' });
  const lastLine = out.trim().split('\n').pop() ?? '';
  const parts = lastLine.trim().split(/\s+/);
  const usedKb = Number(parts[0]);
  const pct = Number((parts[1] ?? '').replace('%', ''));
  if (!Number.isFinite(usedKb) || !Number.isFinite(pct)) {
    throw new Error(`could not parse df output for ${dataDir}: ${JSON.stringify(out)}`);
  }
  return { usedBytes: usedKb * 1024, pct };
}

function readLogFile(p: string, requiredToExist: boolean): string {
  try {
    return fs.readFileSync(p, 'utf-8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' && !requiredToExist) return '';
    throw new Error(`cannot read log ${p}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

function collectErrorEvents24h(logsDir: string, nowMs: number): number {
  const primary = readLogFile(path.join(logsDir, 'nanoclaw.error.log'), true);
  const rotated = readLogFile(path.join(logsDir, 'nanoclaw.error.log.1'), false);
  return countRecentErrorLines(primary, nowMs) + countRecentErrorLines(rotated, nowMs);
}

/** Missing state.json is a normal first run; a present-but-corrupt one fails closed. */
function readPauseState(p: string): PauseState {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf-8')) as PauseState;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return {};
    throw new Error(`cannot read pause-tracking state ${p}: ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }
}

export function collectScheduledTaskHealth(dataDir: string): { pausedSeriesKeys: string[]; failedStreakMax: number } {
  const sessionsRoot = path.join(dataDir, 'v2-sessions');
  const pausedSeriesKeys: string[] = [];
  let failedStreakMax = 0;

  if (!fs.existsSync(sessionsRoot)) return { pausedSeriesKeys, failedStreakMax };

  for (const groupDir of fs.readdirSync(sessionsRoot)) {
    const groupPath = path.join(sessionsRoot, groupDir);
    if (!fs.statSync(groupPath).isDirectory()) continue;
    for (const sessDir of fs.readdirSync(groupPath)) {
      if (!sessDir.startsWith('sess-')) continue;
      const inboundPath = resolveInboundDbPath(path.join(groupPath, sessDir));
      if (!fs.existsSync(inboundPath)) continue;

      const db = new Database(inboundPath, { readonly: true });
      try {
        const rows = db
          .prepare(
            `SELECT id, series_id, status, seq, timestamp FROM messages_in WHERE kind = 'task' ORDER BY seq DESC`,
          )
          .all() as TaskRow[];
        for (const [seriesKey, stat] of computeSeriesStats(rows)) {
          if (isLiveForStreak(stat.latestStatus) && stat.failedStreak > failedStreakMax) {
            failedStreakMax = stat.failedStreak;
          }
          if (stat.latestStatus === 'paused') pausedSeriesKeys.push(seriesKey);
        }
      } finally {
        db.close();
      }
    }
  }

  return { pausedSeriesKeys, failedStreakMax };
}

interface StoredMetrics {
  ts: string;
  disk_used_bytes: number;
  disk_pct: number;
  error_events_24h: number;
  paused_series: number;
  oldest_paused_days: number;
  failed_streak_max: number;
}

function collectRaw(now: Date): {
  disk: { usedBytes: number; pct: number };
  errorEvents24h: number;
  taskHealth: { pausedSeriesKeys: string[]; failedStreakMax: number };
} {
  return {
    disk: collectDisk(DATA_DIR),
    errorEvents24h: collectErrorEvents24h(path.join(REPO_ROOT, 'logs'), now.getTime()),
    taskHealth: collectScheduledTaskHealth(DATA_DIR),
  };
}

function loadPriorMetrics(ndjsonPath: string): StoredMetrics[] {
  if (!fs.existsSync(ndjsonPath)) return [];
  return fs
    .readFileSync(ndjsonPath, 'utf-8')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as StoredMetrics);
}

interface Breach {
  metric: string;
  ruleDescription: string;
  todayValue?: number;
  last7RawValues?: number[];
}

function detectBreaches(metrics: StoredMetrics, priorMetrics: StoredMetrics[]): Breach[] {
  const breaches: Breach[] = [];

  const priorDiskUsed = priorMetrics.map((m) => m.disk_used_bytes);
  const priorDiskGrowths: number[] = [];
  for (let i = 1; i < priorDiskUsed.length; i++) priorDiskGrowths.push(priorDiskUsed[i] - priorDiskUsed[i - 1]);
  const lastPriorDiskUsed = priorDiskUsed[priorDiskUsed.length - 1];
  const todayDiskGrowth = metrics.disk_used_bytes - lastPriorDiskUsed;
  const diskBand = checkBand(todayDiskGrowth, priorDiskGrowths, 512 * 1024 * 1024);
  if (diskBand.breach) {
    breaches.push({
      metric: 'disk_growth_bytes',
      todayValue: todayDiskGrowth,
      ruleDescription:
        `today's growth ${todayDiskGrowth} bytes > median ${diskBand.median.toFixed(0)} + 3×MAD(1.4826) ` +
        `${diskBand.madScaled.toFixed(0)} = threshold ${diskBand.threshold.toFixed(0)} (n=${priorDiskGrowths.length} prior days)`,
      last7RawValues: [...priorDiskGrowths, todayDiskGrowth].slice(-7),
    });
  }

  const priorErrors = priorMetrics.map((m) => m.error_events_24h);
  const errorBand = checkBand(metrics.error_events_24h, priorErrors, 20);
  if (errorBand.breach) {
    breaches.push({
      metric: 'error_events_24h',
      todayValue: metrics.error_events_24h,
      ruleDescription:
        `today's count ${metrics.error_events_24h} > median ${errorBand.median.toFixed(1)} + 3×MAD(1.4826) ` +
        `${errorBand.madScaled.toFixed(1)} = threshold ${errorBand.threshold.toFixed(1)} (n=${priorErrors.length} prior days)`,
      last7RawValues: [...priorErrors, metrics.error_events_24h].slice(-7),
    });
  }

  if (pausedSeriesBreach(metrics.paused_series, metrics.oldest_paused_days)) {
    breaches.push({
      metric: 'paused_series',
      todayValue: metrics.paused_series,
      ruleDescription:
        `paused_series=${metrics.paused_series} > 0 AND oldest_paused_days=${metrics.oldest_paused_days} >= 3 ` +
        `(fixed rule, no band — a paused series is an absorbing state)`,
      last7RawValues: [...priorMetrics.map((m) => m.paused_series), metrics.paused_series].slice(-7),
    });
  }

  if (failedStreakBreach(metrics.failed_streak_max)) {
    breaches.push({
      metric: 'failed_streak_max',
      todayValue: metrics.failed_streak_max,
      ruleDescription: `failed_streak_max=${metrics.failed_streak_max} >= 6 (fixed rule, no band — auto-pause cap is 8)`,
      last7RawValues: [...priorMetrics.map((m) => m.failed_streak_max), metrics.failed_streak_max].slice(-7),
    });
  }

  return breaches;
}

// The scan lives in ./instruction-surface.ts so it imports without loading better-sqlite3.
import { findAtImports, MISSING_PATH_CODES, scanBannedPatterns } from './instruction-surface.js';

export { scanBannedPatterns };

/** Claude Code still auto-loads a leftover CLAUDE.local.md, so it is scanned too. */
const GROUP_STANDING_FILENAMES = ['standing-instructions.md', 'CLAUDE.local.md'];

export interface InstructionStackBreach {
  metric: 'container' | 'trunkDoc' | 'groupStanding' | 'effectiveStack';
  scope: string; // 'container/CLAUDE.md', or the sorted group name(s) sharing the flagged file(s)
  bannedHits: Array<{ file: string; patterns: string[] }>;
  unscannable: Array<{ file: string; reason: string }>;
}

export function checkContainerPatterns(
  containerClaudeMdPath: string,
  ticketKeys: readonly string[] = [],
): InstructionStackBreach | null {
  const patterns = scanBannedPatterns(fs.readFileSync(containerClaudeMdPath, 'utf-8'), ticketKeys);
  if (patterns.length === 0) return null;
  return {
    metric: 'container',
    scope: 'container/CLAUDE.md',
    bannedHits: [{ file: containerClaudeMdPath, patterns }],
    unscannable: [],
  };
}

export function checkTrunkDocPatterns(
  trunkClaudeMdPath: string,
  ticketKeys: readonly string[] = [],
): InstructionStackBreach | null {
  const patterns = scanBannedPatterns(fs.readFileSync(trunkClaudeMdPath, 'utf-8'), ticketKeys);
  if (patterns.length === 0) return null;
  return {
    metric: 'trunkDoc',
    scope: 'CLAUDE.md',
    bannedHits: [{ file: trunkClaudeMdPath, patterns }],
    unscannable: [],
  };
}

interface StandingFileInfo {
  realPath: string;
  bannedHits: string[];
}

interface UnscannableFile {
  group: string;
  path: string;
  reason: string;
}

/**
 * `groups/<name>/` is container-writable: a FIFO symlink would hang, a huge file exhaust memory, a
 * symlink outside groups/ cross the trust boundary. `null`: absent; `skip`: exists but unsafe.
 */
function resolveStandingFile(p: string, groupsRootResolved: string): { realPath: string } | { skip: string } | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(p);
  } catch (err) {
    // ENOENT is normal; anything else fails closed.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }

  let realPath = p;
  if (stat.isSymbolicLink()) {
    let target: string;
    try {
      target = fs.realpathSync(p);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { skip: 'broken symlink' };
      throw err;
    }
    if (target !== groupsRootResolved && !target.startsWith(groupsRootResolved + path.sep)) {
      return { skip: `symlink escapes groups/ (-> ${target})` };
    }
    try {
      stat = fs.statSync(target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { skip: 'broken symlink target' };
      throw err;
    }
    realPath = target;
  }

  const check = checkRegularSize(stat);
  return check.ok ? { realPath } : { skip: check.reason };
}

const MAX_STANDING_FILE_BYTES = 1_000_000;

function checkRegularSize(stat: fs.Stats): { ok: true } | { ok: false; reason: string } {
  if (!stat.isFile()) return { ok: false, reason: 'not a regular file' };
  if (stat.size > MAX_STANDING_FILE_BYTES)
    return { ok: false, reason: `exceeds ${MAX_STANDING_FILE_BYTES} B safety cap (${stat.size} B)` };
  return { ok: true };
}

function readGroupStandingFiles(
  groupDir: string,
  groupsRootResolved: string,
  ticketKeys: readonly string[],
): { files: StandingFileInfo[]; unscannable: UnscannableFile[] } {
  const files: StandingFileInfo[] = [];
  const unscannable: UnscannableFile[] = [];
  const group = path.basename(groupDir);
  for (const name of GROUP_STANDING_FILENAMES) {
    const p = path.join(groupDir, name);
    const resolved = resolveStandingFile(p, groupsRootResolved);
    if (resolved === null) continue;
    if ('skip' in resolved) {
      unscannable.push({ group, path: p, reason: resolved.skip });
      continue;
    }
    files.push({
      realPath: resolved.realPath,
      bannedHits: scanBannedPatterns(fs.readFileSync(resolved.realPath, 'utf-8'), ticketKeys),
    });
  }
  return { files, unscannable };
}

/** Keyed by real path: siblings symlink standing files to one source, so a shared hit reports once. */
export function checkGroupStandingPatterns(
  groupsRoot: string,
  ticketKeys: readonly string[] = [],
): InstructionStackBreach[] {
  if (!fs.existsSync(groupsRoot)) return [];
  const groupsRootResolved = fs.realpathSync(groupsRoot);
  const groupNames = fs
    .readdirSync(groupsRoot)
    .filter((name) => fs.statSync(path.join(groupsRoot, name)).isDirectory());

  const byRealPath = new Map<string, { bannedHits: string[]; groups: Set<string> }>();
  const allUnscannable: UnscannableFile[] = [];

  for (const group of groupNames) {
    const { files, unscannable } = readGroupStandingFiles(path.join(groupsRoot, group), groupsRootResolved, ticketKeys);
    allUnscannable.push(...unscannable);

    for (const f of files) {
      const existing = byRealPath.get(f.realPath);
      if (existing) existing.groups.add(group);
      else byRealPath.set(f.realPath, { bannedHits: f.bannedHits, groups: new Set([group]) });
    }
  }

  const breaches: InstructionStackBreach[] = [];

  for (const [realPath, { bannedHits, groups }] of byRealPath) {
    if (bannedHits.length === 0) continue;
    breaches.push({
      metric: 'groupStanding',
      scope: [...groups].sort().join(', '),
      bannedHits: [{ file: realPath, patterns: bannedHits }],
      unscannable: [],
    });
  }

  breaches.push(...unscannableBreaches('groupStanding', allUnscannable));
  return breaches;
}

function unscannableBreaches(
  metric: InstructionStackBreach['metric'],
  items: UnscannableFile[],
): InstructionStackBreach[] {
  const byGroup = new Map<string, UnscannableFile[]>();
  for (const u of items) {
    const arr = byGroup.get(u.group);
    if (arr) arr.push(u);
    else byGroup.set(u.group, [u]);
  }
  return [...byGroup.entries()].map(([group, files]) => ({
    metric,
    scope: group,
    bannedHits: [],
    unscannable: files.map(({ path: p, reason }) => ({ file: p, reason })),
  }));
}

// Kept for older CLAUDE.md files and hand-written `@/app/...` imports; keep in sync with compose's host paths.
const COMPOSE_CONTAINER_TO_HOST = (repoRoot: string): Record<string, string> => ({
  '/app/CLAUDE.md': path.join(repoRoot, 'container', 'CLAUDE.md'),
  '/app/skills': path.join(repoRoot, 'container', 'skills'),
  '/app/src/mcp-tools': path.join(repoRoot, 'container', 'agent-runner', 'src', 'mcp-tools'),
});

/**
 * Absent or `'default'` means claude. An unsafe or malformed container.json returns `skip`, never a guess.
 * Group config only: a session-level provider override applied at spawn is outside this scan.
 */
function readGroupProvider(groupDir: string, groupsRootResolved: string): { provider: string } | { skip: string } {
  const config = readGroupContainerJson(groupDir, groupsRootResolved);
  if (config === null) return { provider: 'claude' }; // no container.json — default
  if ('skip' in config) return config;
  const raw = config.raw;
  const rawProvider =
    raw && typeof raw === 'object' && typeof (raw as { provider?: unknown }).provider === 'string'
      ? (raw as { provider: string }).provider
      : '';
  return { provider: (rawProvider || 'claude').toLowerCase() };
}

function readGroupContainerJson(
  groupDir: string,
  groupsRootResolved: string,
): { raw: unknown } | { skip: string } | null {
  const p = path.join(groupDir, 'container.json');
  const resolved = resolveStandingFile(p, groupsRootResolved);
  if (resolved === null) return null;
  if ('skip' in resolved) return { skip: resolved.skip };

  let content: string;
  try {
    content = fs.readFileSync(resolved.realPath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { skip: 'container.json vanished mid-scan' };
    throw err;
  }

  try {
    return { raw: JSON.parse(content) as unknown };
  } catch (err) {
    return { skip: `malformed container.json: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** Each group's `backlogCanvas.linearTeam`; an unreadable container.json is the effective-stack scan's to report. */
function installTicketKeys(groupsRoot: string): string[] {
  if (!fs.existsSync(groupsRoot)) return [];
  const groupsRootResolved = fs.realpathSync(groupsRoot);
  const keys = new Set<string>();
  for (const name of fs.readdirSync(groupsRoot)) {
    const groupDir = path.join(groupsRoot, name);
    if (!fs.statSync(groupDir).isDirectory()) continue;
    const config = readGroupContainerJson(groupDir, groupsRootResolved);
    if (config === null || 'skip' in config) continue;
    const team = (config.raw as { backlogCanvas?: { linearTeam?: unknown } } | null)?.backlogCanvas?.linearTeam;
    if (typeof team === 'string') keys.add(team);
  }
  return [...keys].sort();
}

/** Every hop of a group's @-import chain is as untrusted as a top-level standing file. */
function makeFlattenGuard(
  group: string,
  allowedRoots: string[],
  unscannable: UnscannableFile[],
): (realPath: string) => string | undefined {
  return (realPath: string) => {
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(realPath);
    } catch (err) {
      // Missing target = a stale @-import, not a security issue: flattenClaudeMd reports it.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err;
    }
    if (lst.isSymbolicLink()) {
      // Dangling and non-regular (e.g. FIFO) targets are unscannable: never read.
      const reason = 'symlink does not resolve to a readable regular file (dangling target or non-regular type)';
      unscannable.push({ group, path: realPath, reason });
      return reason;
    }
    const check = checkRegularSize(lst);
    if (!check.ok) {
      unscannable.push({ group, path: realPath, reason: check.reason });
      return check.reason;
    }
    const contained = allowedRoots.some((root) => realPath === root || realPath.startsWith(root + path.sep));
    if (!contained) {
      const reason = `import escapes the trusted set (-> ${realPath})`;
      unscannable.push({ group, path: realPath, reason });
      return reason;
    }
    return undefined;
  };
}

/**
 * Codex/opencode read AGENTS.md alone; Claude walks CLAUDE.md's @-import chain plus any
 * CLAUDE.local.md. The flatten output is discarded: the call is made for its `validateRead` gate.
 */
function scanEffectiveStack(groupDir: string, groupsRootResolved: string): UnscannableFile[] {
  const group = path.basename(groupDir);
  const unscannable: UnscannableFile[] = [];

  const providerResult = readGroupProvider(groupDir, groupsRootResolved);
  if ('skip' in providerResult) {
    unscannable.push({ group, path: path.join(groupDir, 'container.json'), reason: providerResult.skip });
    return unscannable;
  }

  if (providerResult.provider === 'codex' || providerResult.provider === 'opencode') {
    const agentsPath = path.join(groupDir, 'AGENTS.md');
    const agents = resolveStandingFile(agentsPath, groupsRootResolved);
    if (agents !== null && 'skip' in agents) unscannable.push({ group, path: agentsPath, reason: agents.skip });
    return unscannable;
  }

  const claudeMdPath = path.join(groupDir, 'CLAUDE.md');
  const claudeMd = resolveStandingFile(claudeMdPath, groupsRootResolved);
  if (claudeMd === null) return unscannable; // never spawned — nothing composed yet
  if ('skip' in claudeMd) {
    unscannable.push({ group, path: claudeMdPath, reason: claudeMd.skip });
    return unscannable;
  }

  const repoRoot = path.resolve(groupsRootResolved, '..');
  const containerToHost = COMPOSE_CONTAINER_TO_HOST(repoRoot);
  const allowedRoots = [groupsRootResolved, ...Object.values(containerToHost)];
  flattenClaudeMd(claudeMd.realPath, {
    containerToHost,
    validateRead: makeFlattenGuard(group, allowedRoots, unscannable),
  });

  const localPath = path.join(groupDir, 'CLAUDE.local.md');
  const local = resolveStandingFile(localPath, groupsRootResolved);
  if (local !== null && 'skip' in local) unscannable.push({ group, path: localPath, reason: local.skip });

  return unscannable;
}

/** No banned-pattern scan here: the content was scanned at its source, and re-scanning would double-report. */
export function checkEffectiveStackSafety(groupsRoot: string): InstructionStackBreach[] {
  if (!fs.existsSync(groupsRoot)) return [];
  const groupsRootResolved = fs.realpathSync(groupsRoot);
  const groupNames = fs
    .readdirSync(groupsRoot)
    .filter((name) => fs.statSync(path.join(groupsRoot, name)).isDirectory());

  const allUnscannable: UnscannableFile[] = [];
  for (const group of groupNames) {
    allUnscannable.push(...scanEffectiveStack(path.join(groupsRoot, group), groupsRootResolved));
  }

  return unscannableBreaches('effectiveStack', allUnscannable);
}

/** Each surface reports on its own files: a hit in a shared base file must not be re-reported per group. */
export function checkInstructionStack(
  containerClaudeMdPath: string,
  groupsRoot: string,
  trunkClaudeMdPath: string,
): InstructionStackBreach[] {
  const ticketKeys = installTicketKeys(groupsRoot);
  const containerBreach = checkContainerPatterns(containerClaudeMdPath, ticketKeys);
  const trunkBreach = checkTrunkDocPatterns(trunkClaudeMdPath, ticketKeys);
  return [
    ...(containerBreach ? [containerBreach] : []),
    ...(trunkBreach ? [trunkBreach] : []),
    ...checkGroupStandingPatterns(groupsRoot, ticketKeys),
    ...checkEffectiveStackSafety(groupsRoot),
  ];
}

function describeInstructionStackBreach(b: InstructionStackBreach): string {
  const parts: string[] = [];
  for (const hit of b.bannedHits) parts.push(`banned pattern(s) [${hit.patterns.join(', ')}] in ${hit.file}`);
  for (const u of b.unscannable) parts.push(`unscannable standing file ${u.file} (${u.reason}) — skipped, never read`);
  return parts.join('; ');
}

/** Pattern and unscannable breaches must not share a metric identity, or the issue-title dedup collapses them. */
export function instructionStackBreachKind(b: InstructionStackBreach): string {
  return b.unscannable.length > 0 ? 'unscannable' : 'pattern';
}

function detectInstructionStackBreaches(
  containerClaudeMdPath: string,
  groupsRoot: string,
  trunkClaudeMdPath: string,
): Breach[] {
  return checkInstructionStack(containerClaudeMdPath, groupsRoot, trunkClaudeMdPath).map((b) => ({
    metric: `instructionStack:${b.metric}:${instructionStackBreachKind(b)}:${b.scope}`,
    ruleDescription: describeInstructionStackBreach(b),
  }));
}

function realPathOrNull(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch (err) {
    if (MISSING_PATH_CODES.has((err as NodeJS.ErrnoException).code ?? '')) return null;
    throw err;
  }
}

const MEMORY_LINT_SCRIPT = path.join(REPO_ROOT, 'container', 'skills', 'memory-lint', 'memory-lint.mjs');

interface MemoryLintReport {
  findings: number;
  indexBytes: number | null;
  indexLimit: number;
  unreachable: unknown[];
  danglingLinks: unknown[];
  duplicates: unknown[];
  inertPreferences: unknown[];
}

/**
 * The key a workgroup is filed under on GitHub: random, assigned on first sight and kept in a host-only file, so no
 * issue names a workgroup and no key can be recomputed from a guessed name. A dry run reads the real map through
 * `readFrom` and writes new keys only to its own `mappingPath`.
 */
function workgroupKeys(mappingPath: string, readFrom: string): (workgroup: string) => string {
  let parsed: unknown = {};
  try {
    parsed = JSON.parse(fs.readFileSync(readFrom, 'utf-8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  const values = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? Object.values(parsed) : null;
  if (
    values === null ||
    !values.every((value) => typeof value === 'string' && /^wg-[0-9a-f]{8}$/.test(value)) ||
    new Set(values).size !== values.length
  ) {
    throw new Error('the workgroup key map is not an object of distinct wg-<8 hex> keys');
  }
  const keys = parsed as Record<string, string>;
  return (workgroup) => {
    if (!Object.hasOwn(keys, workgroup)) {
      keys[workgroup] = `wg-${randomBytes(4).toString('hex')}`;
      fs.mkdirSync(path.dirname(mappingPath), { recursive: true });
      const tmp = `${mappingPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(keys, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tmp, mappingPath);
    }
    return keys[workgroup];
  };
}

type MemoryCheck = { findings: Record<string, number>; breaches: Breach[] };

/**
 * Lints every workgroup's memory tree, each in its own process, and files one breach per workgroup with findings,
 * under the workgroup's opaque key and with counts only: a memory path can name a client. It reads and never writes a
 * tree; the repair runs only by hand. Only a missing path counts as absent; any other error reading the workgroups or
 * a tree is a breach of its own, so it never counts as clean and never stops the other checks.
 */
export function checkWorkgroupMemory(
  workgroupsDir: string,
  keysPath: string,
  lintScript = MEMORY_LINT_SCRIPT,
  readKeysFrom = keysPath,
): MemoryCheck {
  const out: MemoryCheck = { findings: {}, breaches: [] };
  try {
    return checkEachWorkgroup(workgroupsDir, workgroupKeys(keysPath, readKeysFrom), lintScript, out);
  } catch (err) {
    console.error(`fleet-drift: memory check stopped: ${String(err)}`);
    out.breaches.push({
      metric: 'memoryLint:discovery',
      ruleDescription: 'the memory check could not finish, so some trees were not checked; the reason is in the fleet-drift journal',
    });
    return out;
  }
}

function checkEachWorkgroup(
  workgroupsDir: string,
  keyOf: (workgroup: string) => string,
  lintScript: string,
  out: MemoryCheck,
): MemoryCheck {
  const { findings, breaches } = out;
  let workgroups: string[];
  try {
    workgroups = fs
      .readdirSync(workgroupsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return out;
    console.error(`fleet-drift: could not list workgroups: ${String(err)}`);
    breaches.push({
      metric: 'memoryLint:discovery',
      ruleDescription: 'the workgroups folder could not be listed, so no memory tree was checked; the reason is in the fleet-drift journal',
    });
    return out;
  }
  for (const workgroup of workgroups) {
    const tree = path.join(workgroupsDir, workgroup, 'memory');
    const unreadable = (reason: string): void => {
      console.error(`fleet-drift: memory lint could not check workgroup ${workgroup}: ${reason}`);
      breaches.push({
        metric: `memoryLint:${keyOf(workgroup)}:unreadable`,
        ruleDescription: "the memory lint could not check this workgroup's tree; the reason is in the fleet-drift journal",
      });
    };
    try {
      fs.lstatSync(tree);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') unreadable(String(err));
      continue;
    }
    const result = spawnSync(process.execPath, [lintScript, tree, '--json'], {
      encoding: 'utf-8',
      maxBuffer: 64 * 1024 * 1024,
      timeout: 300_000,
    });
    if (result.status !== 0 && result.status !== 1) {
      unreadable(`exit ${result.status}: ${result.stderr}`);
      continue;
    }
    const report = JSON.parse(result.stdout) as MemoryLintReport;
    findings[workgroup] = report.findings;
    if (report.findings === 0) continue;
    const root = report.indexBytes === null ? 'missing' : `${report.indexBytes}/${report.indexLimit} bytes`;
    breaches.push({
      metric: `memoryLint:${keyOf(workgroup)}`,
      todayValue: report.findings,
      ruleDescription:
        `memory-lint findings=${report.findings} > 0 (fixed rule): ${report.inertPreferences.length} preference findings, ` +
        `${report.unreachable.length} unreachable, root index ${root}, ${report.danglingLinks.length} dangling links, ` +
        `${report.duplicates.length} duplicate groups. Run the memory lint on the tree for the paths. The operator links ` +
        'unreachable files and splits a full root by hand: a backup, then memory-repair.mjs --apply (with --split-root for ' +
        'the root); fix preference files and links with write_memory_file',
    });
  }
  return out;
}

/**
 * Host Claude reads `~/.claude/CLAUDE.md`; host Codex reads its home's `AGENTS.md`, a link to that same file. A home
 * whose `AGENTS.md` resolves anywhere else, or an `@`-import (expanded by Claude, literal to Codex), means the two
 * load different rules.
 */
export function checkHostGlobalInstructions(home: string): Breach[] {
  const claudeMd = path.join(home, '.claude', 'CLAUDE.md');
  const claudeReal = realPathOrNull(claudeMd);
  const breaches: Breach[] = [];

  const codexHomes = fs
    .readdirSync(home, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && (entry.name === '.codex' || entry.name.startsWith('.codex-')))
    .map((entry) => entry.name)
    .sort();
  for (const name of codexHomes) {
    const agentsMd = path.join(home, name, 'AGENTS.md');
    const present = fs.lstatSync(agentsMd, { throwIfNoEntry: false }) !== undefined;
    if (!present && !(name === '.codex' && claudeReal)) continue;
    const resolved = present ? realPathOrNull(agentsMd) : null;
    if (resolved !== null && resolved === claudeReal) continue;
    breaches.push({
      metric: `hostGlobalInstructions:codexLink:${name}`,
      ruleDescription:
        `${agentsMd} ${present ? `resolves to ${resolved ?? 'nothing (dangling)'}` : 'is missing'}, ` +
        `not ${claudeMd}: Codex and Claude load different global rules. Fix: ln -sfn ${claudeMd} ${agentsMd}`,
    });
  }

  if (claudeReal === null) return breaches;
  const content = fs.readFileSync(claudeReal, 'utf-8');
  const imports = findAtImports(content, path.dirname(claudeMd));
  if (imports.length > 0) {
    breaches.push({
      metric: 'hostGlobalInstructions:atImport',
      ruleDescription:
        `${claudeMd} imports ${imports.map(({ line, target }) => `@${target} (line ${line})`).join(', ')}: ` +
        'Claude expands it, Codex reads it as literal text. Inline the content or link the doc in prose',
    });
  }
  return breaches;
}

interface HostToolPin {
  bin: string;
  arg: string;
  metric: string;
  upgrade: (pin: string) => string;
  /** The host may lead the pin within its major.minor (journal only); a newer line is filed with this fix. */
  newerLine?: string;
}

/**
 * Host tools are held to the image's pin. Snowflake flags accounts whose clients are outdated. The host Codex launcher
 * updates itself ahead of the Dockerfile pin: a patch lead is routine and only journaled, and an issue is filed only
 * when the host is behind or on a newer release line.
 */
export const HOST_TOOL_PINS: Readonly<Record<'snow' | 'codex', HostToolPin>> = {
  snow: {
    bin: 'snow',
    arg: 'SNOWFLAKE_CLI_VERSION',
    metric: 'hostSnowVersion',
    upgrade: (pin) => `Upgrade that install (with pipx: pipx install --force snowflake-cli==${pin})`,
  },
  codex: {
    bin: 'codex',
    arg: 'CODEX_VERSION',
    metric: 'hostCodexVersion',
    upgrade: () => 'Update the host Codex with the update-codex skill',
    newerLine: 'Bump the image through /update-container: the patch fast lane never crosses a minor or major',
  },
};

function releaseLine(version: string): string {
  return version.split('.').slice(0, 2).join('.');
}

/** `~/.local/bin` comes first because interactive shells search it first and this timer's PATH lacks it. */
export function checkHostTool(tool: HostToolPin, dockerfilePath: string, home: string, searchPath: string): Breach[] {
  const bin = [path.join(home, '.local', 'bin'), ...searchPath.split(path.delimiter).filter(Boolean)]
    .map((dir) => path.join(dir, tool.bin))
    .find((candidate) => fs.existsSync(candidate));
  if (!bin) return [];

  const breach = (ruleDescription: string): Breach[] => [{ metric: tool.metric, ruleDescription }];
  const pin = readArg(fs.readFileSync(dockerfilePath, 'utf-8'), tool.arg);
  if (!pin) return breach(`no ${tool.arg} in ${dockerfilePath} to compare ${bin} with`);
  let output: string;
  try {
    output = execFileSync(bin, ['--version'], { encoding: 'utf-8', timeout: 60_000 });
  } catch (err) {
    return breach(`${bin} --version failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  const version = /\d+\.\S+/.exec(output)?.[0];
  if (!version) return breach(`no version in ${bin} --version: ${JSON.stringify(output)}`);
  if (tool.newerLine) {
    console.log(`fleet-drift: host launcher vs Dockerfile pin: ${bin} ${version}, ${tool.arg} ${pin}`);
  }
  if (compareVersions(version, pin) < 0) {
    return breach(`${bin} is ${version}, older than the image's ${pin}. ${tool.upgrade(pin)}`);
  }
  if (tool.newerLine && releaseLine(version) !== releaseLine(pin)) {
    // One open issue per metric is the cooldown, so this fix gets its own metric and never hides a host-behind issue.
    return [
      {
        metric: `${tool.metric}:newerLine`,
        ruleDescription: `host launcher ${bin} is ${version}, a newer release line than the Dockerfile pin ${pin}. ${tool.newerLine}`,
      },
    ];
  }
  return [];
}

function fetchOpenFleetDriftTitles(): string[] {
  const out = execFileSync(
    'gh',
    ['issue', 'list', '--state', 'open', '--label', 'fleet-drift', '--limit', '500', '--json', 'title'],
    { encoding: 'utf-8' },
  );
  return (JSON.parse(out) as Array<{ title: string }>).map((r) => r.title);
}

function buildIssueBody(breach: Breach): string {
  return [
    `Metric: ${breach.metric}`,
    ...(breach.todayValue === undefined ? [] : [`Today's value: ${breach.todayValue}`]),
    `Rule: ${breach.ruleDescription}`,
    ...(breach.last7RawValues === undefined ? [] : [`Last 7 raw values: ${breach.last7RawValues.join(', ')}`]),
    '',
    'Reproduce: `FLEET_DRIFT_DRY_RUN=1 node_modules/.bin/tsx scripts/fleet-drift.ts` ' +
      '(collects and prints, writes ndjson to a temp path, never files issues)',
    '',
    'Filed by scripts/fleet-drift.ts (deterministic; no model involved).',
  ].join('\n');
}

function fileBreachIssues(breaches: Breach[]): void {
  execFileSync(
    'gh',
    ['label', 'create', 'fleet-drift', '--description', 'filed by scripts/fleet-drift.ts', '--force'],
    { stdio: 'pipe' },
  );
  const openTitles = fetchOpenFleetDriftTitles();
  const dateStr = new Date().toISOString().slice(0, 10);
  for (const breach of breaches) {
    if (isDuplicateBreach(openTitles, breach.metric)) {
      console.log(`fleet-drift: ${breach.metric} suppressed (open issue exists)`);
      continue;
    }
    const title = `fleet-drift: ${breach.metric} out of band (${dateStr})`;
    const url = execFileSync(
      'gh',
      ['issue', 'create', '--title', title, '--body', buildIssueBody(breach), '--label', 'fleet-drift'],
      { encoding: 'utf-8' },
    ).trim();
    console.log(`fleet-drift: filed issue for ${breach.metric}: ${url}`);
  }
}

function logAndFileBreaches(breaches: Breach[], dryRun: boolean): void {
  for (const b of breaches) console.log(`fleet-drift: BREACH ${b.metric} — ${b.ruleDescription}`);
  if (breaches.length === 0) return;
  if (dryRun) {
    console.log(`fleet-drift: dry run — skipping gh issue create for: ${breaches.map((b) => b.metric).join(', ')}`);
  } else {
    fileBreachIssues(breaches);
  }
}

function main(): number {
  try {
    const dryRun = process.env.FLEET_DRIFT_DRY_RUN === '1';
    const now = new Date();
    const nowIso = now.toISOString();
    const raw = collectRaw(now);

    const fleetDriftDir = path.join(DATA_DIR, 'fleet-drift');
    const realNdjsonPath = path.join(fleetDriftDir, 'metrics.ndjson');
    const realStatePath = path.join(fleetDriftDir, 'state.json');
    const priorMetrics = loadPriorMetrics(realNdjsonPath);
    const prevPauseState = readPauseState(realStatePath);
    const { state: newPauseState, oldestPausedDays } = advancePauseState(
      prevPauseState,
      raw.taskHealth.pausedSeriesKeys,
      nowIso,
    );

    const metrics: StoredMetrics = {
      ts: nowIso,
      disk_used_bytes: raw.disk.usedBytes,
      disk_pct: raw.disk.pct,
      error_events_24h: raw.errorEvents24h,
      paused_series: raw.taskHealth.pausedSeriesKeys.length,
      oldest_paused_days: Math.round(oldestPausedDays * 100) / 100,
      failed_streak_max: raw.taskHealth.failedStreakMax,
    };

    let ndjsonWritePath = realNdjsonPath;
    let stateWritePath = realStatePath;
    const realKeysPath = path.join(fleetDriftDir, 'workgroup-keys.json');
    let keysPath = realKeysPath;
    if (dryRun) {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-drift-dry-'));
      ndjsonWritePath = path.join(tmpDir, 'metrics.ndjson');
      stateWritePath = path.join(tmpDir, 'state.json');
      keysPath = path.join(tmpDir, 'workgroup-keys.json');
    } else {
      fs.mkdirSync(fleetDriftDir, { recursive: true });
    }
    fs.appendFileSync(ndjsonWritePath, `${JSON.stringify(metrics)}\n`);
    fs.writeFileSync(stateWritePath, JSON.stringify(newPauseState));
    if (dryRun) {
      console.log(
        `fleet-drift: dry run — wrote today's line to ${ndjsonWritePath} and pause-state to ${stateWritePath} (real files untouched)`,
      );
    }

    const memory = checkWorkgroupMemory(path.join(DATA_DIR, 'workgroups'), keysPath, MEMORY_LINT_SCRIPT, realKeysPath);
    console.log(`fleet-drift: memory lint findings=${JSON.stringify(memory.findings)}`);

    // Static checks with no history: run (and can file) even during warm-up.
    const staticBreaches = [
      ...memory.breaches,
      ...detectInstructionStackBreaches(
        path.join(REPO_ROOT, 'container', 'CLAUDE.md'),
        path.join(REPO_ROOT, 'groups'),
        path.join(REPO_ROOT, 'CLAUDE.md'),
      ),
      ...checkHostGlobalInstructions(os.homedir()),
      ...Object.values(HOST_TOOL_PINS).flatMap((tool) =>
        checkHostTool(tool, path.join(REPO_ROOT, 'container', 'Dockerfile'), os.homedir(), process.env.PATH ?? ''),
      ),
    ];

    if (isWarmingUp(priorMetrics.length)) {
      console.log(`fleet-drift: warming up (${priorMetrics.length}/7 runs of history)`);
      logAndFileBreaches(staticBreaches, dryRun);
      return 0;
    }

    const breaches = [...detectBreaches(metrics, priorMetrics), ...staticBreaches];
    const status = breaches.length > 0 ? 'breach' : 'ok';
    console.log(`fleet-drift: ${status} metrics=${JSON.stringify(metrics)}`);
    logAndFileBreaches(breaches, dryRun);

    return 0;
  } catch (err) {
    console.error(`fleet-drift: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main();
}
