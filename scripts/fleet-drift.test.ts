import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';

import {
  median,
  checkBand,
  failedStreakBreach,
  isWarmingUp,
  detectBreaches,
  isLiveForStreak,
  computeSeriesStats,
  countRecentErrorLines,
  scanBannedPatterns,
  checkContainerPatterns,
  checkTrunkDocPatterns,
  checkGroupStandingPatterns,
  checkEffectiveStackSafety,
  checkInstructionStack,
  instructionStackBreachKind,
  checkHostGlobalInstructions,
  checkHostTool,
  checkSkillLists,
  HOST_TOOL_PINS,
  checkWorkgroupMemory,
  collectFailedStreakMax,
  DRIFT_ISSUE_MARKER,
  DRIFT_ISSUE_TITLE,
  syncDriftIssue,
  type Breach,
} from './fleet-drift.js';

/** Mirrors src/log.ts's `ts()` — local wall-clock, not UTC. Kept TZ-agnostic by building both the log
 * stamp and the `now` argument from the SAME local-time basis, so these tests pass under any runner TZ. */
function localStamp(d: Date): string {
  const p2 = (n: number) => String(n).padStart(2, '0');
  const p3 = (n: number) => String(n).padStart(3, '0');
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}.${p3(d.getMilliseconds())}`;
}

describe('median', () => {
  it('averages the two middle values for an even-length array', () => {
    expect(median([1, 3, 5, 7])).toBe(4);
  });
  it('picks the middle value for an odd-length array', () => {
    expect(median([5, 1, 9])).toBe(5);
  });
  it('is 0 for an empty array', () => {
    expect(median([])).toBe(0);
  });
});

describe('checkBand', () => {
  it('breaches when the value clears median + 3×MAD', () => {
    // prior series has real spread (median 100, MAD scaled ~148); a value far
    // above that should breach.
    const prior = [90, 95, 100, 105, 110, 100, 95];
    const r = checkBand(1000, prior, 20);
    expect(r.breach).toBe(true);
    expect(r.madScaled).toBeGreaterThan(0);
  });

  it('does not breach a value within normal spread', () => {
    const prior = [90, 95, 100, 105, 110, 100, 95];
    const r = checkBand(102, prior, 20);
    expect(r.breach).toBe(false);
  });

  it('MAD=0 guard: flat-zero history stays quiet on a small blip', () => {
    const prior = [0, 0, 0, 0, 0, 0, 0];
    // value > median*1.5 (0*1.5=0) is true, but the absolute gap (5) is below
    // the flat-zero guard (20), so no breach.
    const r = checkBand(5, prior, 20);
    expect(r.madScaled).toBe(0);
    expect(r.breach).toBe(false);
  });

  it('MAD=0 guard: flat-zero history breaches once the gap is meaningful', () => {
    const prior = [0, 0, 0, 0, 0, 0, 0];
    const r = checkBand(25, prior, 20);
    expect(r.madScaled).toBe(0);
    expect(r.breach).toBe(true);
  });

  it('MAD=0 guard: flat nonzero history uses the ×1.5 threshold', () => {
    const prior = [10, 10, 10, 10, 10, 10, 10];
    const under = checkBand(12, prior, 1); // 12 <= 15 (10*1.5)
    const over = checkBand(20, prior, 1); // 20 > 15 and gap (10) > guard (1)
    expect(under.breach).toBe(false);
    expect(over.breach).toBe(true);
  });
});

describe('failedStreakBreach', () => {
  it('breaches at the 6-run threshold, ahead of the 8-run auto-pause cap', () => {
    expect(failedStreakBreach(6)).toBe(true);
    expect(failedStreakBreach(8)).toBe(true);
  });
  it('does not breach below the threshold', () => {
    expect(failedStreakBreach(5)).toBe(false);
    expect(failedStreakBreach(0)).toBe(false);
  });
});

describe('detectBreaches', () => {
  const day = (error_events_24h: number, failed_streak_max = 0) => ({
    ts: '2026-08-29T09:45:00.000Z',
    disk_used_bytes: 1_000,
    disk_pct: 50,
    error_events_24h,
    failed_streak_max,
  });
  const metricsOf = (today: ReturnType<typeof day>, priorDays: number) =>
    detectBreaches(
      today,
      Array.from({ length: priorDays }, () => day(0)),
    ).map((breach) => breach.metric);

  it('holds the bands back during warm-up, but not the failed-streak rule', () => {
    expect(metricsOf(day(500, 6), 6)).toEqual(['failed_streak_max']);
  });

  it('checks the bands and the failed streak once a week of history exists', () => {
    expect(metricsOf(day(500, 6), 7)).toEqual(['error_events_24h', 'failed_streak_max']);
  });
});

describe('syncDriftIssue', () => {
  type Issue = { number: number; title: string; body: string; open: boolean; comments: string[] };
  const DAY1 = '2026-08-29T09:45:00.000Z';
  const DAY2 = '2026-08-30T09:45:00.000Z';
  const errors = { metric: 'error_events_24h', todayValue: 31, ruleDescription: 'count 31 > threshold 25' };
  const disk = { metric: 'disk_growth_bytes', todayValue: 9, ruleDescription: 'growth 9 > threshold 5' };

  /** An issue tracker behind gh's argument list; `failOn` makes one subcommand fail, as an outage would. */
  function tracker(seed: Issue[] = []) {
    const issues = [...seed];
    const state = { failOn: '' };
    const run = (args: string[]): string => {
      const [group, verb, number] = args;
      const flag = (name: string) => args[args.indexOf(name) + 1];
      if (verb === state.failOn) throw new Error(`gh issue ${verb} failed`);
      if (group === 'label') return '';
      const issue = issues.find((candidate) => String(candidate.number) === number);
      if (verb === 'list') return JSON.stringify(issues.filter((candidate) => candidate.open));
      if (verb === 'create') {
        issues.push({
          number: issues.length + 1,
          title: flag('--title'),
          body: flag('--body'),
          open: true,
          comments: [],
        });
      } else if (verb === 'edit') issue!.body = flag('--body');
      else if (verb === 'comment') issue!.comments.push(flag('--body'));
      else if (verb === 'close') {
        issue!.open = false;
        issue!.comments.push(flag('--comment'));
      } else throw new Error(`unexpected gh call: ${args.join(' ')}`);
      return '';
    };
    return { issues, state, run };
  }

  it('reports every breach in one issue', () => {
    const { issues, run } = tracker();
    syncDriftIssue([errors, disk], DAY1, run);
    expect(issues).toHaveLength(1);
    expect(issues[0].title).toBe(DRIFT_ISSUE_TITLE);
    expect(issues[0].body).toContain('count 31 > threshold 25');
    expect(issues[0].body).toContain('growth 9 > threshold 5');
  });

  it('rewrites the open issue each run and comments only on a check that is new to it', () => {
    const { issues, run } = tracker();
    syncDriftIssue([errors], DAY1, run);
    syncDriftIssue([{ ...errors, ruleDescription: 'count 40 > threshold 25' }], DAY2, run);
    expect(issues).toHaveLength(1);
    expect(issues[0].body).toContain('count 40 > threshold 25');
    expect(issues[0].body).not.toContain('count 31');
    expect(issues[0].comments).toEqual([]);

    syncDriftIssue([errors, disk], DAY2, run);
    expect(issues[0].comments).toHaveLength(1);
    expect(issues[0].comments[0]).toContain('disk_growth_bytes');
    expect(issues[0].comments[0]).not.toContain('error_events_24h');
  });

  it('announces a check again after it went back in band', () => {
    const { issues, run } = tracker();
    syncDriftIssue([errors, disk], DAY1, run);
    syncDriftIssue([disk], DAY1, run);
    syncDriftIssue([errors, disk], DAY2, run);
    expect(issues[0].comments).toHaveLength(1);
    expect(issues[0].comments[0]).toContain('error_events_24h');
  });

  it('closes the issue on the first clean run, and opens a new one for the next breach', () => {
    const { issues, run } = tracker();
    syncDriftIssue([errors], DAY1, run);
    syncDriftIssue([], DAY2, run);
    expect(issues[0].open).toBe(false);
    syncDriftIssue([errors], DAY2, run);
    expect(issues.map((issue) => issue.open)).toEqual([false, true]);
  });

  it('files nothing on a clean run with no open issue', () => {
    const { issues, run } = tracker();
    syncDriftIssue([], DAY1, run);
    expect(issues).toEqual([]);
  });

  it('never touches an issue a person filed under its title, even one that quotes its marker', () => {
    const mine = {
      number: 1,
      title: DRIFT_ISSUE_TITLE,
      body: `Can someone look at this?\n\n> ${DRIFT_ISSUE_MARKER}`,
      open: true,
      comments: [],
    };
    const { issues, run } = tracker([{ ...mine }]);
    syncDriftIssue([errors], DAY1, run);
    syncDriftIssue([errors, disk], DAY2, run);
    syncDriftIssue([], DAY2, run);
    expect(issues[0]).toEqual(mine);
    expect(issues.map((issue) => issue.open)).toEqual([true, false]);
  });

  it.each<[string, Breach[], { partial?: boolean }]>([
    ['skipped a check', [], { partial: true }],
    [
      'could not check something',
      [{ metric: 'memoryLint:discovery', ruleDescription: 'stopped', unchecked: true }],
      {},
    ],
  ])(
    'a run that %s adds what is new, and neither drops a listed check nor closes the issue',
    (_case, found, options) => {
      const { issues, run } = tracker();
      syncDriftIssue([errors], DAY1, run);
      syncDriftIssue(found, DAY2, run, options);
      syncDriftIssue([...found, disk], DAY2, run, options);
      syncDriftIssue([...found, disk], DAY2, run, options);
      expect(issues).toHaveLength(1);
      expect(issues[0].open).toBe(true);
      expect(issues[0].body).toContain('count 31 > threshold 25');
      expect(issues[0].body.match(/growth 9 > threshold 5/g)).toHaveLength(1);
      expect(issues[0].comments.filter((comment) => comment.includes('disk_growth_bytes'))).toHaveLength(1);

      syncDriftIssue([disk], DAY2, run);
      expect(issues[0].body).not.toContain('count 31');
    },
  );

  it('is not silenced by an open issue from the one-issue-per-check format', () => {
    const old = {
      number: 1,
      title: 'fleet-drift: error_events_24h out of band (2026-06-22)',
      body: '',
      open: true,
      comments: [],
    };
    const { issues, run } = tracker([old]);
    syncDriftIssue([errors], DAY1, run);
    expect(issues).toHaveLength(2);
    expect(issues[0].comments).toEqual([]);
  });

  it('throws when gh fails, and still announces the new check on the next run', () => {
    const { issues, state, run } = tracker();
    syncDriftIssue([errors], DAY1, run);
    state.failOn = 'comment';
    expect(() => syncDriftIssue([errors, disk], DAY2, run)).toThrow('gh issue comment failed');
    state.failOn = '';
    syncDriftIssue([errors, disk], DAY2, run);
    expect(issues[0].comments).toHaveLength(1);
    expect(issues[0].comments[0]).toContain('disk_growth_bytes');
  });
});

describe('isWarmingUp', () => {
  it('is warming up below 7 prior lines', () => {
    expect(isWarmingUp(0)).toBe(true);
    expect(isWarmingUp(6)).toBe(true);
  });
  it('is not warming up at 7 or more prior lines', () => {
    expect(isWarmingUp(7)).toBe(false);
    expect(isWarmingUp(30)).toBe(false);
  });
});

describe('computeSeriesStats', () => {
  const row = (id: string, series_id: string | null, status: string, seq: number, timestamp: string) => ({
    id,
    series_id,
    status,
    seq,
    timestamp,
  });

  it('reports the highest-seq row as the latest status/timestamp per series', () => {
    // Rows must be passed already ordered seq DESC, matching the SQL query.
    const rows = [
      row('t3', 's1', 'paused', 30, '2026-08-30T00:00:00.000Z'),
      row('t2', 's1', 'failed', 20, '2026-08-20T00:00:00.000Z'),
      row('t1', 's1', 'completed', 10, '2026-08-10T00:00:00.000Z'),
    ];
    const stats = computeSeriesStats(rows);
    // latestStatus/latestTimestamp come from the highest-seq row regardless of status (paused).
    // failedStreak is computed separately over the completed/failed subsequence only (t2 'failed'
    // then t1 'completed' breaks it) — the paused row isn't part of that subsequence at all.
    expect(stats.get('s1')).toEqual({
      latestStatus: 'paused',
      latestTimestamp: '2026-08-30T00:00:00.000Z',
      failedStreak: 1,
    });
  });

  it('counts a trailing failed streak, stopping at the first completed row', () => {
    const rows = [
      row('t4', 's2', 'failed', 40, '2026-08-30T00:00:00.000Z'),
      row('t3', 's2', 'failed', 30, '2026-08-29T00:00:00.000Z'),
      row('t2', 's2', 'completed', 20, '2026-08-28T00:00:00.000Z'),
      row('t1', 's2', 'failed', 10, '2026-08-27T00:00:00.000Z'),
    ];
    expect(computeSeriesStats(rows).get('s2')?.failedStreak).toBe(2);
  });

  it('ignores pending/cancelled/expired rows when computing the streak (mirrors trailingFailedRuns)', () => {
    const rows = [
      row('t3', 's3', 'pending', 30, '2026-08-30T00:00:00.000Z'),
      row('t2', 's3', 'failed', 20, '2026-08-29T00:00:00.000Z'),
      row('t1', 's3', 'completed', 10, '2026-08-28T00:00:00.000Z'),
    ];
    expect(computeSeriesStats(rows).get('s3')?.failedStreak).toBe(1);
  });

  it('keys by id when series_id is null (a non-recurring one-shot task)', () => {
    const rows = [row('solo', null, 'failed', 5, '2026-08-30T00:00:00.000Z')];
    const stats = computeSeriesStats(rows);
    expect(stats.get('solo')?.failedStreak).toBe(1);
  });
});

/**
 * A stamp for instant `d` rendered in a zone `offsetMinutes` from UTC, with
 * the explicit marker src/log.ts now writes. Deliberately NOT the runner's
 * zone: the regression is a logger and a reader in different zones, which a
 * stamp built from local getters can never express.
 */
function offsetStamp(d: Date, offsetMinutes: number): string {
  const p2 = (n: number) => String(n).padStart(2, '0');
  const p3 = (n: number) => String(n).padStart(3, '0');
  const shifted = new Date(d.getTime() + offsetMinutes * 60_000);
  const sign = offsetMinutes < 0 ? '-' : '+';
  const abs = Math.abs(offsetMinutes);
  const marker = `${sign}${p2(Math.floor(abs / 60))}:${p2(abs % 60)}`;
  return (
    `${shifted.getUTCFullYear()}-${p2(shifted.getUTCMonth() + 1)}-${p2(shifted.getUTCDate())} ` +
    `${p2(shifted.getUTCHours())}:${p2(shifted.getUTCMinutes())}:${p2(shifted.getUTCSeconds())}.` +
    `${p3(shifted.getUTCMilliseconds())}${marker}`
  );
}

describe('countRecentErrorLines — logger and reader in different zones', () => {
  const now = Date.now();
  // A one-minute window makes the oracle sharp: any misreading of the zone
  // moves the line hours away and drops it.
  const WINDOW = 60_000;

  for (const [label, offMin] of [
    ['UTC+09:00', 540],
    ['UTC-04:00 (this install)', -240],
    ['UTC+05:30 (half-hour zone)', 330],
  ] as const) {
    it(`counts a 30s-old line stamped in ${label}`, () => {
      const line = `[${offsetStamp(new Date(now - 30_000), offMin)}] \x1b[31mERROR\x1b[39m boom`;
      expect(countRecentErrorLines(line, now, WINDOW)).toBe(1);
    });
  }

  it('still excludes a line genuinely outside the window', () => {
    const line = `[${offsetStamp(new Date(now - 10 * 60_000), 540)}] \x1b[31mERROR\x1b[39m old`;
    expect(countRecentErrorLines(line, now, WINDOW)).toBe(0);
  });

  it("keeps parsing pre-change lines that carry no offset, in the reader's zone", () => {
    const fixedNow = Date.parse('2026-06-15T12:00:00.000Z');
    const originalTz = process.env.TZ;
    try {
      for (const tz of ['UTC', 'America/New_York', 'Asia/Tokyo']) {
        process.env.TZ = tz;
        const line = `[${localStamp(new Date(fixedNow - 30_000))}] \x1b[31mERROR\x1b[39m legacy`;
        expect(countRecentErrorLines(line, fixedNow, WINDOW)).toBe(1);
      }
    } finally {
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    }
  });
});

describe('countRecentErrorLines', () => {
  // Built from real local Date objects (not hardcoded UTC 'Z' strings), so
  // these assertions hold under any runner TZ. NOTE: an offset-less stamp is
  // read in the READER's zone, so these cases only pass because the helper
  // and the parser share one zone — they cannot detect a logger/reader split.
  // The `offset` block below is the case that can; see `offsetStamp`.
  const nowDate = new Date();
  const now = nowDate.getTime();

  it('counts ANSI-wrapped ERROR lines (the real src/log.ts format)', () => {
    const stamp = localStamp(new Date(now - 60_000));
    // src/log.ts emit(): `[${ts()}] ${COLORS.error}ERROR${RESET} ${MSG_COLOR}msg${RESET} key=value`
    const content = `[${stamp}] \x1b[31mERROR\x1b[39m \x1b[36msomething broke\x1b[39m key=value`;
    expect(countRecentErrorLines(content, now)).toBe(1);
  });

  it('still counts a plain (non-ANSI) ERROR line', () => {
    const stamp = localStamp(new Date(now - 60_000));
    const content = `[${stamp}] ERROR something broke`;
    expect(countRecentErrorLines(content, now)).toBe(1);
  });

  it('counts multiple ERROR lines within the last 24h', () => {
    const content = [
      `[${localStamp(new Date(now - 60 * 60_000))}] \x1b[31mERROR\x1b[39m \x1b[36mone\x1b[39m`,
      `[${localStamp(new Date(now - 18 * 60 * 60_000))}] \x1b[31mERROR\x1b[39m \x1b[36mtwo\x1b[39m`,
    ].join('\n');
    expect(countRecentErrorLines(content, now)).toBe(2);
  });

  it('excludes ERROR lines older than the 24h window', () => {
    const stamp = localStamp(new Date(now - 25 * 60 * 60 * 1000));
    const content = `[${stamp}] \x1b[31mERROR\x1b[39m \x1b[36mtoo old\x1b[39m`;
    expect(countRecentErrorLines(content, now)).toBe(0);
  });

  it('parses the stamp as LOCAL time, not UTC (no trailing Z appended)', () => {
    // A stamp built from UTC getters instead of local getters would misread
    // by the host's UTC offset. Skip this assertion when local time IS UTC
    // (can't distinguish the bug there) — it still runs under any other TZ.
    if (nowDate.getTimezoneOffset() === 0) return;
    const utcMisreadStamp = new Date(now - 60_000).toISOString().replace('T', ' ').replace('Z', '').slice(0, 23);
    const localCorrectStamp = localStamp(new Date(now - 60_000));
    expect(utcMisreadStamp).not.toBe(localCorrectStamp); // sanity: the two bases actually differ here
    expect(countRecentErrorLines(`[${localCorrectStamp}] ERROR local`, now)).toBe(1);
  });

  it('ignores non-ERROR levels and multi-line stderr continuation tails', () => {
    const stamp = localStamp(new Date(now - 60_000));
    const content = [
      `[${stamp}] \x1b[33mWARN\x1b[39m \x1b[36mnot an error\x1b[39m`,
      '    at someFunction (file.ts:10:5)', // stack-trace continuation, no timestamp prefix
      'unhandled rejection dump with no bracket prefix at all',
    ].join('\n');
    expect(countRecentErrorLines(content, now)).toBe(0);
  });
});

describe('isLiveForStreak', () => {
  it('excludes cancelled and paused series — a dead/already-paused series is not "about to" auto-pause', () => {
    expect(isLiveForStreak('cancelled')).toBe(false);
    expect(isLiveForStreak('paused')).toBe(false);
  });
  it('includes every other status (pending/completed/failed/expired)', () => {
    expect(isLiveForStreak('pending')).toBe(true);
    expect(isLiveForStreak('completed')).toBe(true);
    expect(isLiveForStreak('failed')).toBe(true);
    expect(isLiveForStreak('expired')).toBe(true);
  });
});

// ────────────────────── L4: instruction-stack tripwire ─────────────────────
// docs/specs/instruction-stack-prune/plan.md

/** Pattern-clean filler prose of a requested length (pure ASCII, so length == byte length). */
function cleanContent(bytes: number): string {
  const line = 'This is a timeless standing rule with no dates or references.\n';
  let out = '';
  while (out.length < bytes) out += line;
  return out.slice(0, bytes);
}

describe('scanBannedPatterns', () => {
  it('flags an ISO date', () => {
    expect(scanBannedPatterns('Fixed on 2026-08-31 after investigation.')).toContain('iso_date');
  });
  it('flags an issue/PR reference', () => {
    expect(scanBannedPatterns('Root-caused in #123.')).toContain('issue_or_pr_ref');
  });
  it('flags a parenthesized issue/PR reference', () => {
    expect(scanBannedPatterns('Fixed the race condition (#207).')).toContain('issue_or_pr_ref');
  });
  it('flags a ticket reference only for a tracker key the install declares', () => {
    expect(scanBannedPatterns('Tracked in ENG-4521.', ['ENG'])).toContain('ticket_ref');
    expect(scanBannedPatterns('Tracked in ENG-4521.')).toEqual([]);
  });
  it('flags a "Current Focus" header', () => {
    expect(scanBannedPatterns('## Current Focus\n\nShip the new dashboard.')).toContain('current_focus_header');
  });
  it.each([
    'corrections = ONE batched push after verdict; max 3 pushes/PR; after 3 failed full rounds stop',
    'Standing rule: at most three pushes per PR.',
    'The 3-push cap is spent.',
  ])('flags a push cap: %s', (rule) => {
    expect(scanBannedPatterns(rule)).toContain('push_cap');
  });
  it('passes batching rules that set no push cap', () => {
    expect(
      scanBannedPatterns('Corrections = ONE batched push after verdict; push through codex-review.sh push.'),
    ).toEqual([]);
  });
  it('passes clean timeless prose', () => {
    expect(scanBannedPatterns('Always verify claims before reporting them done.')).toEqual([]);
  });
});

describe('checkContainerPatterns', () => {
  const TMP = uniqueTmpRoot('fleet-drift-container-test');
  const containerPath = () => path.join(TMP, 'CLAUDE.md');

  beforeEach(() => {
    fs.rmSync(TMP, { recursive: true, force: true });
    fs.mkdirSync(TMP, { recursive: true });
  });
  afterEach(() => fs.rmSync(TMP, { recursive: true, force: true }));

  // Length is deliberately not a signal: a long file of timeless rules is clean.
  it('passes a clean file however long it is', () => {
    fs.writeFileSync(containerPath(), cleanContent(60_000));
    expect(checkContainerPatterns(containerPath())).toBeNull();
  });

  it('flags a banned pattern in a file of any size', () => {
    fs.writeFileSync(containerPath(), 'Fixed on 2026-08-31.\n');
    const breach = checkContainerPatterns(containerPath());
    expect(breach?.metric).toBe('container');
    expect(breach?.scope).toBe('container/CLAUDE.md');
    expect(breach?.bannedHits[0].patterns).toContain('iso_date');
  });
});

describe('checkTrunkDocPatterns', () => {
  const TMP = uniqueTmpRoot('fleet-drift-trunk-doc-test');
  const trunkPath = () => path.join(TMP, 'CLAUDE.md');

  beforeEach(() => {
    fs.rmSync(TMP, { recursive: true, force: true });
    fs.mkdirSync(TMP, { recursive: true });
  });
  afterEach(() => fs.rmSync(TMP, { recursive: true, force: true }));

  it('passes a clean file however long it is', () => {
    fs.writeFileSync(trunkPath(), cleanContent(60_000));
    expect(checkTrunkDocPatterns(trunkPath())).toBeNull();
  });

  it('flags a banned pattern in a file of any size', () => {
    fs.writeFileSync(trunkPath(), 'Fixed on 2026-08-31.\n');
    const breach = checkTrunkDocPatterns(trunkPath());
    expect(breach?.metric).toBe('trunkDoc');
    expect(breach?.scope).toBe('CLAUDE.md');
    expect(breach?.bannedHits[0].patterns).toContain('iso_date');
  });
});

describe('checkGroupStandingPatterns', () => {
  const TMP = uniqueTmpRoot('fleet-drift-group-standing-test');
  const groupsRoot = () => path.join(TMP, 'groups');

  beforeEach(() => {
    fs.rmSync(TMP, { recursive: true, force: true });
    fs.mkdirSync(TMP, { recursive: true });
  });
  afterEach(() => fs.rmSync(TMP, { recursive: true, force: true }));

  // Length is deliberately not a signal: a long standing file of timeless rules is clean.
  it('passes a clean group however long its standing files are', () => {
    const g = path.join(groupsRoot(), 'clean-group');
    fs.mkdirSync(g, { recursive: true });
    fs.writeFileSync(path.join(g, 'standing-instructions.md'), cleanContent(40_000));
    fs.writeFileSync(path.join(g, 'CLAUDE.local.md'), cleanContent(20_000));
    expect(checkGroupStandingPatterns(groupsRoot())).toEqual([]);
  });

  it("passes the dates and PR numbers a group's rulings cite", () => {
    const g = path.join(groupsRoot(), 'ruled-group');
    fs.mkdirSync(g, { recursive: true });
    fs.writeFileSync(path.join(g, 'standing-instructions.md'), 'Ruled 2026-08-31 in #123: ask before a deploy.\n');
    expect(checkGroupStandingPatterns(groupsRoot())).toEqual([]);
  });

  it('flags a "Current Focus" header', () => {
    const g = path.join(groupsRoot(), 'focus-group');
    fs.mkdirSync(g, { recursive: true });
    fs.writeFileSync(path.join(g, 'standing-instructions.md'), '## Current Focus\n\nShip it.\n');
    const breaches = checkGroupStandingPatterns(groupsRoot());
    expect(breaches[0].bannedHits[0].patterns).toContain('current_focus_header');
  });

  it('a clean file passes with zero breaches even alongside other flagged groups', () => {
    const clean = path.join(groupsRoot(), 'clean-group');
    const focus = path.join(groupsRoot(), 'focus-group');
    fs.mkdirSync(clean, { recursive: true });
    fs.mkdirSync(focus, { recursive: true });
    fs.writeFileSync(path.join(clean, 'standing-instructions.md'), cleanContent(1000));
    fs.writeFileSync(path.join(focus, 'standing-instructions.md'), '## Current Focus\n');
    const breaches = checkGroupStandingPatterns(groupsRoot());
    expect(breaches.map((b) => b.scope)).toEqual(['focus-group']);
  });

  it('counts a symlinked CLAUDE.local.md once, not once per sibling group (no double-count, no double-flag)', () => {
    const source = path.join(groupsRoot(), 'acme');
    const sibling = path.join(groupsRoot(), 'acme-codex');
    fs.mkdirSync(source, { recursive: true });
    fs.mkdirSync(sibling, { recursive: true });
    fs.writeFileSync(path.join(source, 'standing-instructions.md'), '## Current Focus\n');
    fs.writeFileSync(path.join(source, 'CLAUDE.local.md'), cleanContent(200));
    fs.symlinkSync(path.join(source, 'standing-instructions.md'), path.join(sibling, 'standing-instructions.md'));
    fs.symlinkSync(path.join(source, 'CLAUDE.local.md'), path.join(sibling, 'CLAUDE.local.md'));

    const breaches = checkGroupStandingPatterns(groupsRoot());
    // One breach entry covering both sibling names, not two duplicate entries for the same underlying file.
    expect(breaches).toHaveLength(1);
    expect(breaches[0].scope).toBe('acme, acme-codex');
    expect(breaches[0].bannedHits).toHaveLength(1);
  });

  it('returns empty when the groups root does not exist (e.g. a worktree without the groups checkout)', () => {
    expect(checkGroupStandingPatterns(path.join(TMP, 'does-not-exist'))).toEqual([]);
  });

  // P2 regression: a normal clone shares only SOME standing files (a common
  // CLAUDE.local.md, each group keeping its own persona) — that puts the two
  // groups in DIFFERENT clusters (their full file sets differ), so the
  // shared file must still be pattern-scanned/reported once, not once per
  // cluster that happens to reference it.
  it('P2: scans a file shared by only some groups exactly once, even when their personas differ (partial cluster overlap)', () => {
    const groupA = path.join(groupsRoot(), 'group-a');
    const groupB = path.join(groupsRoot(), 'group-b');
    fs.mkdirSync(groupA, { recursive: true });
    fs.mkdirSync(groupB, { recursive: true });
    fs.writeFileSync(path.join(groupA, 'standing-instructions.md'), cleanContent(500)); // own, distinct
    fs.writeFileSync(path.join(groupB, 'standing-instructions.md'), cleanContent(600)); // own, distinct — different size so the cluster signature truly differs
    fs.writeFileSync(path.join(groupA, 'CLAUDE.local.md'), '## Current Focus\n'); // shared, real
    fs.symlinkSync(path.join(groupA, 'CLAUDE.local.md'), path.join(groupB, 'CLAUDE.local.md')); // shared, symlink

    const breaches = checkGroupStandingPatterns(groupsRoot());
    const patternBreaches = breaches.filter((b) => b.bannedHits.length > 0);
    expect(patternBreaches).toHaveLength(1); // not one per cluster
    expect(patternBreaches[0].scope).toBe('group-a, group-b');
    expect(patternBreaches[0].bannedHits).toHaveLength(1);
    expect(patternBreaches[0].bannedHits[0].patterns).toContain('current_focus_header');
  });

  it('a banned-pattern hit and an unscannable file in the same group are two distinct breach entries, not merged or colliding', () => {
    const g = path.join(groupsRoot(), 'dup-group');
    fs.mkdirSync(g, { recursive: true });
    fs.writeFileSync(path.join(g, 'standing-instructions.md'), '## Current Focus\n');
    execFileSync('mkfifo', [path.join(g, 'CLAUDE.local.md')]);

    const breaches = checkGroupStandingPatterns(groupsRoot());
    expect(breaches).toHaveLength(2);
    const patternBreach = breaches.find((b) => b.bannedHits.length > 0);
    const unscannableBreach = breaches.find((b) => b.unscannable.length > 0);
    expect(patternBreach?.scope).toBe('dup-group');
    expect(unscannableBreach?.scope).toBe('dup-group');
    // Same scope string on both — they must still carry a distinct kind or the second reads as already reported.
    expect(instructionStackBreachKind(patternBreach!)).not.toBe(instructionStackBreachKind(unscannableBreach!));
  });
});

// P1: groups/ is container-writable, so a candidate standing-file path is a
// trust boundary, not just a file to read. These lock in that a planted
// symlink/FIFO/oversized file is skipped and reported as its own signal,
// never read.
describe('checkGroupStandingPatterns safety (P1: symlink containment, non-regular files, size cap)', () => {
  const TMP = uniqueTmpRoot('fleet-drift-safety-test');
  const groupsRoot = () => path.join(TMP, 'groups');

  beforeEach(() => {
    fs.rmSync(TMP, { recursive: true, force: true });
    fs.mkdirSync(TMP, { recursive: true });
  });
  afterEach(() => fs.rmSync(TMP, { recursive: true, force: true }));

  it('skips and flags a symlink that escapes the groups/ tree, never reading the target', () => {
    const outside = path.join(TMP, 'outside-secret.md');
    fs.writeFileSync(outside, 'host-side content with a date 2026-08-31 that must never surface.\n');
    const g = path.join(groupsRoot(), 'escape-group');
    fs.mkdirSync(g, { recursive: true });
    fs.symlinkSync(outside, path.join(g, 'CLAUDE.local.md'));

    const breaches = checkGroupStandingPatterns(groupsRoot());
    expect(breaches).toHaveLength(1);
    expect(breaches[0].scope).toBe('escape-group');
    expect(breaches[0].unscannable).toHaveLength(1);
    expect(breaches[0].unscannable[0].reason).toMatch(/escapes groups\//);
    // The banned date in the outside file's content must never surface — it was never read.
    expect(breaches[0].bannedHits).toEqual([]);
  });

  it('skips a FIFO placed directly (no symlink) without hanging', () => {
    const g = path.join(groupsRoot(), 'fifo-group');
    fs.mkdirSync(g, { recursive: true });
    const fifoPath = path.join(g, 'CLAUDE.local.md');
    execFileSync('mkfifo', [fifoPath]);

    const breaches = checkGroupStandingPatterns(groupsRoot()); // must return promptly — a naive read would block forever
    expect(breaches).toHaveLength(1);
    expect(breaches[0].unscannable[0].reason).toBe('not a regular file');
  });

  it('skips a symlink to a FIFO without hanging', () => {
    const source = path.join(groupsRoot(), 'fifo-source');
    fs.mkdirSync(source, { recursive: true });
    const fifoPath = path.join(source, 'the-fifo');
    execFileSync('mkfifo', [fifoPath]);
    const g = path.join(groupsRoot(), 'fifo-symlink-group');
    fs.mkdirSync(g, { recursive: true });
    fs.symlinkSync(fifoPath, path.join(g, 'CLAUDE.local.md'));

    const breaches = checkGroupStandingPatterns(groupsRoot());
    expect(breaches).toHaveLength(1);
    expect(breaches[0].scope).toBe('fifo-symlink-group');
    expect(breaches[0].unscannable[0].reason).toBe('not a regular file');
  });

  it('skips a file over the safety cap without reading its content', () => {
    const g = path.join(groupsRoot(), 'huge-group');
    fs.mkdirSync(g, { recursive: true });
    // Sparse file: stat reports a huge size without allocating/reading real data.
    const hugePath = path.join(g, 'CLAUDE.local.md');
    fs.writeFileSync(hugePath, '');
    fs.truncateSync(hugePath, 5_000_000);

    const breaches = checkGroupStandingPatterns(groupsRoot());
    expect(breaches).toHaveLength(1);
    expect(breaches[0].unscannable[0].reason).toMatch(/safety cap/);
  });

  it('still follows a symlink that stays inside groups/ (a legitimate sibling share) and reads it', () => {
    const source = path.join(groupsRoot(), 'legit-source');
    const sibling = path.join(groupsRoot(), 'legit-sibling');
    fs.mkdirSync(source, { recursive: true });
    fs.mkdirSync(sibling, { recursive: true });
    fs.writeFileSync(path.join(source, 'CLAUDE.local.md'), cleanContent(300));
    fs.symlinkSync(path.join(source, 'CLAUDE.local.md'), path.join(sibling, 'CLAUDE.local.md'));

    expect(checkGroupStandingPatterns(groupsRoot())).toEqual([]); // clean content, nothing unscannable

    // Same layout, banned content: the target really is read through the symlink, not just stat'd.
    fs.writeFileSync(path.join(source, 'CLAUDE.local.md'), '## Current Focus\n');
    const breaches = checkGroupStandingPatterns(groupsRoot());
    expect(breaches).toHaveLength(1);
    expect(breaches[0].scope).toBe('legit-sibling, legit-source');
    expect(breaches[0].bannedHits[0].patterns).toContain('current_focus_header');
  });
});

describe('checkInstructionStack', () => {
  const TMP = uniqueTmpRoot('fleet-drift-instruction-stack-test');

  beforeEach(() => {
    fs.rmSync(TMP, { recursive: true, force: true });
    fs.mkdirSync(TMP, { recursive: true });
  });
  afterEach(() => fs.rmSync(TMP, { recursive: true, force: true }));

  it('flags the shared base once — a hit in it is not re-reported against every group that inherits it', () => {
    const containerPath = path.join(TMP, 'CLAUDE.md');
    fs.writeFileSync(containerPath, `Fixed on 2026-08-31.\n${cleanContent(2000)}`);
    const trunkPath = path.join(TMP, 'trunk-CLAUDE.md');
    fs.writeFileSync(trunkPath, cleanContent(5000));

    const groupsRoot = path.join(TMP, 'groups');
    for (const name of ['group-one', 'group-two']) {
      const g = path.join(groupsRoot, name);
      fs.mkdirSync(g, { recursive: true });
      fs.writeFileSync(path.join(g, 'standing-instructions.md'), cleanContent(2000));
    }

    const breaches = checkInstructionStack(containerPath, groupsRoot, trunkPath);
    expect(breaches).toHaveLength(1);
    expect(breaches[0].metric).toBe('container');
  });

  it('flags trunkDoc independently of container', () => {
    const containerPath = path.join(TMP, 'CLAUDE.md');
    fs.writeFileSync(containerPath, cleanContent(5000));
    const trunkPath = path.join(TMP, 'trunk-CLAUDE.md');
    fs.writeFileSync(trunkPath, `Tracked in ENG-4521.\n${cleanContent(5000)}`);

    const groupsRoot = path.join(TMP, 'groups');
    const board = path.join(groupsRoot, 'group-one');
    fs.mkdirSync(board, { recursive: true });
    fs.writeFileSync(path.join(board, 'container.json'), JSON.stringify({ backlogCanvas: { linearTeam: 'ENG' } }));

    const breaches = checkInstructionStack(containerPath, groupsRoot, trunkPath);
    expect(breaches).toHaveLength(1);
    expect(breaches[0].metric).toBe('trunkDoc');
  });

  it.each(['container', 'groupStanding'] as const)("applies the install's tracker keys to the %s scan", (surface) => {
    const containerPath = path.join(TMP, 'CLAUDE.md');
    const trunkPath = path.join(TMP, 'trunk-CLAUDE.md');
    fs.writeFileSync(trunkPath, cleanContent(5000));
    const ticket = `Tracked in ENG-4521.\n${cleanContent(2000)}`;
    fs.writeFileSync(containerPath, surface === 'container' ? ticket : cleanContent(2000));

    const groupsRoot = path.join(TMP, 'groups');
    const board = path.join(groupsRoot, 'group-one');
    fs.mkdirSync(board, { recursive: true });
    fs.writeFileSync(path.join(board, 'container.json'), JSON.stringify({ backlogCanvas: { linearTeam: 'ENG' } }));
    fs.writeFileSync(
      path.join(board, 'standing-instructions.md'),
      surface === 'groupStanding' ? ticket : cleanContent(2000),
    );

    const breaches = checkInstructionStack(containerPath, groupsRoot, trunkPath);
    expect(breaches).toHaveLength(1);
    expect(breaches[0].metric).toBe(surface);
    expect(breaches[0].bannedHits[0].patterns).toEqual(['ticket_ref']);
  });

  it('passes a large but timeless tree — no metric here treats size as a finding', () => {
    const containerPath = path.join(TMP, 'CLAUDE.md');
    fs.writeFileSync(containerPath, cleanContent(60_000));
    const trunkPath = path.join(TMP, 'trunk-CLAUDE.md');
    fs.writeFileSync(trunkPath, cleanContent(60_000));

    const groupsRoot = path.join(TMP, 'groups');
    for (const [name, size] of [
      ['group-one', 30_000],
      ['group-two', 40_000],
      ['group-three', 50_000],
    ] as const) {
      const g = path.join(groupsRoot, name);
      fs.mkdirSync(g, { recursive: true });
      fs.writeFileSync(path.join(g, 'standing-instructions.md'), cleanContent(size));
      fs.writeFileSync(path.join(g, 'CLAUDE.local.md'), cleanContent(20_000));
      fs.writeFileSync(path.join(g, 'CLAUDE.md'), cleanContent(60_000));
    }

    expect(checkInstructionStack(containerPath, groupsRoot, trunkPath)).toEqual([]);
  });
});

describe('checkEffectiveStackSafety', () => {
  const TMP = uniqueTmpRoot('fleet-drift-effective-stack-test');
  const groupsRoot = () => path.join(TMP, 'groups');

  beforeEach(() => {
    fs.rmSync(TMP, { recursive: true, force: true });
    fs.mkdirSync(TMP, { recursive: true });
  });
  afterEach(() => fs.rmSync(TMP, { recursive: true, force: true }));

  function writeContainerJson(groupDir: string, provider: string): void {
    fs.writeFileSync(path.join(groupDir, 'container.json'), JSON.stringify({ provider }));
  }

  // This walk exists to refuse unsafe files, not to judge size — a huge but readable chain is clean.
  it('reports nothing for a readable composed chain, however large', () => {
    const g = path.join(groupsRoot(), 'big-but-readable-group');
    fs.mkdirSync(g, { recursive: true });
    fs.writeFileSync(path.join(g, 'fragment.md'), cleanContent(60_000));
    fs.writeFileSync(path.join(g, 'CLAUDE.md'), '@./fragment.md\n');
    fs.writeFileSync(path.join(g, 'CLAUDE.local.md'), cleanContent(60_000));

    expect(checkEffectiveStackSafety(groupsRoot())).toEqual([]);
  });

  it('does not banned-pattern-scan the composed doc — those source files are scanned at their source', () => {
    const g = path.join(groupsRoot(), 'dated-agents-group');
    fs.mkdirSync(g, { recursive: true });
    writeContainerJson(g, 'codex');
    fs.writeFileSync(path.join(g, 'AGENTS.md'), `Fixed on 2026-08-31 (#123).\n${cleanContent(200)}`);

    expect(checkEffectiveStackSafety(groupsRoot())).toEqual([]);
  });

  it('provider-aware source selection: codex/opencode walk AGENTS.md, claude/default walk CLAUDE.md + CLAUDE.local.md', () => {
    const claudeGroup = path.join(groupsRoot(), 'claude-group');
    const codexGroup = path.join(groupsRoot(), 'codex-group');
    fs.mkdirSync(claudeGroup, { recursive: true });
    fs.mkdirSync(codexGroup, { recursive: true });

    // Identical layout on both: an unreadable AGENTS.md next to a fine CLAUDE.md.
    // Only the provider whose harness actually reads AGENTS.md may report it.
    for (const g of [claudeGroup, codexGroup]) {
      execFileSync('mkfifo', [path.join(g, 'AGENTS.md')]);
      fs.writeFileSync(path.join(g, 'CLAUDE.md'), cleanContent(2000));
    }
    // claudeGroup: no container.json — defaults to claude. codexGroup: explicit codex.
    writeContainerJson(codexGroup, 'codex');

    const breaches = checkEffectiveStackSafety(groupsRoot());
    expect(breaches.map((b) => b.scope)).toEqual(['codex-group']);
    expect(breaches[0].unscannable[0].reason).toBe('not a regular file');
  });

  it('an unscannable CLAUDE.local.md is reported for a claude/default-provider group (Claude Code discovers it independently of AGENTS.md)', () => {
    const g = path.join(groupsRoot(), 'local-fifo-group');
    fs.mkdirSync(g, { recursive: true });
    fs.writeFileSync(path.join(g, 'CLAUDE.md'), cleanContent(2000));
    execFileSync('mkfifo', [path.join(g, 'CLAUDE.local.md')]);

    const breaches = checkEffectiveStackSafety(groupsRoot());
    expect(breaches).toHaveLength(1);
    expect(breaches[0].scope).toBe('local-fifo-group');
    expect(breaches[0].unscannable[0].reason).toBe('not a regular file');
  });

  it('a FIFO behind a nested @-import does not hang the check and is reported unscannable', () => {
    const g = path.join(groupsRoot(), 'fifo-import-group');
    fs.mkdirSync(g, { recursive: true });
    execFileSync('mkfifo', [path.join(g, 'the-fifo')]);
    fs.writeFileSync(path.join(g, 'CLAUDE.md'), '@./the-fifo\n');

    const breaches = checkEffectiveStackSafety(groupsRoot()); // must return promptly, not block on the FIFO
    expect(breaches).toHaveLength(1);
    expect(breaches[0].unscannable.length).toBeGreaterThan(0);
  });

  it('an oversized nested @-import is flagged without being read into memory', () => {
    const g = path.join(groupsRoot(), 'oversized-import-group');
    fs.mkdirSync(g, { recursive: true });
    const hugePath = path.join(g, 'huge.md');
    fs.writeFileSync(hugePath, ''); // sparse file: stat reports a huge size, no real data written/read
    fs.truncateSync(hugePath, 5_000_000);
    fs.writeFileSync(path.join(g, 'CLAUDE.md'), '@./huge.md\n');

    const breaches = checkEffectiveStackSafety(groupsRoot());
    expect(breaches).toHaveLength(1);
    expect(breaches[0].unscannable[0].reason).toMatch(/safety cap/);
  });

  it('a malformed container.json is reported unscannable, not silently defaulted', () => {
    const g = path.join(groupsRoot(), 'bad-config-group');
    fs.mkdirSync(g, { recursive: true });
    fs.writeFileSync(path.join(g, 'container.json'), '{ not valid json');
    fs.writeFileSync(path.join(g, 'AGENTS.md'), cleanContent(500)); // would otherwise walk fine

    const breaches = checkEffectiveStackSafety(groupsRoot());
    expect(breaches).toHaveLength(1);
    expect(breaches[0].unscannable[0].reason).toMatch(/malformed container\.json/);
  });

  it('an unreadable (non-regular) container.json is reported unscannable', () => {
    const g = path.join(groupsRoot(), 'fifo-config-group');
    fs.mkdirSync(g, { recursive: true });
    execFileSync('mkfifo', [path.join(g, 'container.json')]);

    const breaches = checkEffectiveStackSafety(groupsRoot());
    expect(breaches).toHaveLength(1);
    expect(breaches[0].unscannable[0].reason).toBe('not a regular file');
  });

  it('a finding carries the effectiveStack metric and "unscannable" kind', () => {
    const g = path.join(groupsRoot(), 'kind-group');
    fs.mkdirSync(g, { recursive: true });
    writeContainerJson(g, 'opencode2');
    execFileSync('mkfifo', [path.join(g, 'AGENTS.md')]);

    const breaches = checkEffectiveStackSafety(groupsRoot());
    expect(breaches).toHaveLength(1);
    expect(breaches[0].metric).toBe('effectiveStack');
    expect(instructionStackBreachKind(breaches[0])).toBe('unscannable');
  });

  it('a stale/dangling @-import does not crash the check (flattenClaudeMd degrades to a comment marker, per its own documented behavior)', () => {
    const g = path.join(groupsRoot(), 'dangling-group');
    fs.mkdirSync(g, { recursive: true });
    // No AGENTS.md — forces the flatten fallback path; the referenced target is never created.
    fs.writeFileSync(path.join(g, 'CLAUDE.md'), '@./does-not-exist.md\n');

    expect(() => checkEffectiveStackSafety(groupsRoot())).not.toThrow();
    expect(checkEffectiveStackSafety(groupsRoot())).toEqual([]); // a missing import is staleness, not an unsafe read
  });

  it('a group with no composed doc at all (never spawned) is silently skipped, not a breach', () => {
    const g = path.join(groupsRoot(), 'never-spawned-group');
    fs.mkdirSync(g, { recursive: true });
    expect(checkEffectiveStackSafety(groupsRoot())).toEqual([]);
  });

  it('checkInstructionStack includes effectiveStack breaches alongside the other metrics', () => {
    const containerPath = path.join(TMP, 'container-CLAUDE.md');
    fs.writeFileSync(containerPath, cleanContent(2000));
    const trunkPath = path.join(TMP, 'trunk-CLAUDE.md');
    fs.writeFileSync(trunkPath, cleanContent(5000));
    const g = path.join(groupsRoot(), 'combined-group');
    fs.mkdirSync(g, { recursive: true });
    writeContainerJson(g, 'codex');
    execFileSync('mkfifo', [path.join(g, 'AGENTS.md')]);

    const breaches = checkInstructionStack(containerPath, groupsRoot(), trunkPath);
    expect(breaches.some((b) => b.metric === 'effectiveStack')).toBe(true);
  });
});

describe('checkHostGlobalInstructions', () => {
  function hostHome(rules = '# Rules\n\nBe direct.\n'): string {
    const home = globalThis.uniqueTmpRoot('fleet-drift-host-home');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), rules);
    for (const dir of ['.codex', '.codex-secondary', '.codex-credential-only']) {
      fs.mkdirSync(path.join(home, dir), { recursive: true });
    }
    fs.writeFileSync(path.join(home, '.codex.probe.err'), '');
    fs.symlinkSync(path.join(home, '.claude', 'CLAUDE.md'), path.join(home, '.codex', 'AGENTS.md'));
    fs.symlinkSync(path.join(home, '.codex', 'AGENTS.md'), path.join(home, '.codex-secondary', 'AGENTS.md'));
    return home;
  }
  const metrics = (home: string) => checkHostGlobalInstructions(home).map((b) => b.metric);

  it('passes when every Codex home that has an AGENTS.md reaches the Claude file, directly or through a chain', () => {
    expect(checkHostGlobalInstructions(hostHome())).toEqual([]);
  });

  it('reports a generated copy in place of the link, even with identical bytes, and the home linked through it', () => {
    const home = hostHome();
    fs.rmSync(path.join(home, '.codex', 'AGENTS.md'));
    fs.copyFileSync(path.join(home, '.claude', 'CLAUDE.md'), path.join(home, '.codex', 'AGENTS.md'));
    expect(metrics(home)).toEqual([
      'hostGlobalInstructions:codexLink:.codex',
      'hostGlobalInstructions:codexLink:.codex-secondary',
    ]);
  });

  it('reports a missing primary AGENTS.md and a dangling secondary one', () => {
    const home = hostHome();
    fs.rmSync(path.join(home, '.codex', 'AGENTS.md'));
    const breaches = checkHostGlobalInstructions(home);
    expect(breaches.map((b) => b.metric)).toEqual([
      'hostGlobalInstructions:codexLink:.codex',
      'hostGlobalInstructions:codexLink:.codex-secondary',
    ]);
    expect(breaches[0].ruleDescription).toContain('is missing');
    expect(breaches[1].ruleDescription).toContain('nothing (dangling)');
  });

  it('reports an @-import with its line, and not a mention', () => {
    const home = hostHome('# Rules\n\n@~/.claude/extra.md\n\nAsk @someone. Ping @first.last.\n');
    fs.writeFileSync(path.join(home, '.claude', 'extra.md'), 'more\n');
    const breaches = checkHostGlobalInstructions(home);
    expect(breaches.map((b) => b.metric)).toEqual(['hostGlobalInstructions:atImport']);
    expect(breaches[0].ruleDescription).toContain('@~/.claude/extra.md (line 3)');
  });

  it('reports a Codex AGENTS.md left behind when the Claude file is gone', () => {
    const home = hostHome();
    fs.rmSync(path.join(home, '.claude', 'CLAUDE.md'));
    fs.rmSync(path.join(home, '.codex-secondary', 'AGENTS.md'));
    expect(metrics(home)).toEqual(['hostGlobalInstructions:codexLink:.codex']);
  });
});

function hostToolFixture(tool: (typeof HOST_TOOL_PINS)[keyof typeof HOST_TOOL_PINS], pin: string) {
  return (installs: { local?: string; onPath?: string }, dockerfileText = pin) => {
    const root = globalThis.uniqueTmpRoot(`fleet-drift-host-${tool.bin}`);
    const home = path.join(root, 'home');
    const pathDir = path.join(root, 'usr-bin');
    fs.mkdirSync(root, { recursive: true });
    const install = (dir: string, output: string) => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, tool.bin), `#!/bin/sh\necho '${output}'\n`, { mode: 0o755 });
    };
    if (installs.local) install(path.join(home, '.local', 'bin'), installs.local);
    if (installs.onPath) install(pathDir, installs.onPath);
    const dockerfile = path.join(root, 'Dockerfile');
    fs.writeFileSync(dockerfile, dockerfileText);
    return { check: () => checkHostTool(tool, dockerfile, home, `${path.join(root, 'empty')}:${pathDir}`), home };
  };
}

describe('checkHostTool: snow', () => {
  const fixture = hostToolFixture(HOST_TOOL_PINS.snow, 'ARG SNOWFLAKE_CLI_VERSION=3.28.0\n');

  it.each(['3.15.0', '3.9.9', '3.27.99'])('reports %s as older than the pinned 3.28.0', (version) => {
    const breaches = fixture({ onPath: `Snowflake CLI version: ${version}` }).check();
    expect(breaches.map((b) => b.metric)).toEqual(['hostSnowVersion']);
    expect(breaches[0].ruleDescription).toContain(`is ${version}, older than the image's 3.28.0`);
    expect(breaches[0].ruleDescription).toContain('pipx install --force snowflake-cli==3.28.0');
  });

  it.each(['3.28.0', '3.34.0', '4.0.0'])('passes %s', (version) => {
    expect(fixture({ onPath: `Snowflake CLI version: ${version}` }).check()).toEqual([]);
  });

  it('checks the ~/.local/bin install, not an older one it shadows on PATH', () => {
    const current = { local: 'Snowflake CLI version: 3.34.0', onPath: 'Snowflake CLI version: 3.15.0' };
    expect(fixture(current).check()).toEqual([]);
    const { check, home } = fixture({ local: current.onPath, onPath: current.local });
    expect(check()[0].ruleDescription).toContain(path.join(home, '.local', 'bin', 'snow'));
  });

  it('is quiet on a host with no snow', () => {
    expect(fixture({}).check()).toEqual([]);
  });

  it('reports, rather than throwing away the other checks, when it cannot compare', () => {
    const reason = (f: ReturnType<typeof fixture>) => f.check().map((b) => b.ruleDescription);
    expect(reason(fixture({ onPath: 'unknown' }))).toEqual([expect.stringContaining('no version in')]);
    expect(reason(fixture({ onPath: `'; exit 3; '` }))).toEqual([expect.stringContaining('--version failed')]);
    expect(reason(fixture({ onPath: 'Snowflake CLI version: 3.34.0' }, 'FROM scratch\n'))).toEqual([
      expect.stringContaining('no SNOWFLAKE_CLI_VERSION'),
    ]);
  });
});

describe('checkHostTool: codex', () => {
  const fixture = hostToolFixture(HOST_TOOL_PINS.codex, 'ARG CODEX_VERSION=0.177.3\n');
  const run = (version: string) => {
    const journal = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const breaches = fixture({ onPath: `codex-cli ${version}` })
        .check()
        .map((b) => `${b.metric}: ${b.ruleDescription}`);
      return { breaches, journal: journal.mock.calls.map((call) => String(call[0])) };
    } finally {
      journal.mockRestore();
    }
  };

  it.each(['0.177.3', '0.177.5'])('journals host %s against the pin 0.177.3 and files nothing', (version) => {
    expect(run(version)).toEqual({
      breaches: [],
      journal: [
        expect.stringMatching(
          new RegExp(
            `^fleet-drift: host launcher vs Dockerfile pin: .*codex ${version.replace(/\./g, '\\.')}, CODEX_VERSION 0\\.177\\.3$`,
          ),
        ),
      ],
    });
  });

  it('files a host behind the pin', () => {
    expect(run('0.177.1').breaches).toEqual([
      expect.stringMatching(
        /^hostCodexVersion: .* is 0\.177\.1, older than the image's 0\.177\.3\. Update the host Codex/,
      ),
    ]);
  });

  it.each(['0.178.0', '1.0.0'])('files host %s, on a newer release line, under its own metric', (version) => {
    expect(run(version).breaches).toEqual([
      expect.stringMatching(
        new RegExp(
          `^hostCodexVersion:newerLine: host launcher .* is ${version.replace(/\./g, '\\.')}, a newer release line than the Dockerfile pin 0\\.177\\.3\\. Bump the image through /update-container`,
        ),
      ),
    ]);
  });
});

describe('collectFailedStreakMax', () => {
  function group(): string {
    const dataDir = globalThis.uniqueTmpRoot('fleet-drift-task-health');
    const groupDir = path.join(dataDir, 'v2-sessions', 'ag-example');
    fs.mkdirSync(path.join(groupDir, 'sess-1'), { recursive: true });
    const db = new Database(path.join(groupDir, 'sess-1', 'inbound.db'));
    db.exec('CREATE TABLE messages_in (id TEXT, series_id TEXT, kind TEXT, status TEXT, seq INTEGER, timestamp TEXT)');
    db.exec("INSERT INTO messages_in VALUES ('t1', 'series-1', 'task', 'failed', 2, '2026-01-01T00:00:00.000Z')");
    db.close();
    return dataDir;
  }

  it('reads session directories only, so a stray empty inbound.db beside them does not stop the check', () => {
    const dataDir = group();
    const stray = path.join(dataDir, 'v2-sessions', 'ag-example', '.claude-shared');
    fs.mkdirSync(stray);
    fs.writeFileSync(path.join(stray, 'inbound.db'), '');
    expect(collectFailedStreakMax(dataDir)).toBe(1);
  });

  it('reads the host-owned database, not a stray file at the legacy path', () => {
    const dataDir = group();
    const session = path.join(dataDir, 'v2-sessions', 'ag-example', 'sess-1');
    fs.mkdirSync(path.join(session, '.host'));
    fs.renameSync(path.join(session, 'inbound.db'), path.join(session, '.host', 'inbound.db'));
    fs.writeFileSync(path.join(session, 'inbound.db'), '');
    expect(collectFailedStreakMax(dataDir)).toBe(1);
  });

  it('still fails closed on a session whose inbound.db has no messages table', () => {
    const dataDir = group();
    fs.mkdirSync(path.join(dataDir, 'v2-sessions', 'ag-example', 'sess-2'));
    fs.writeFileSync(path.join(dataDir, 'v2-sessions', 'ag-example', 'sess-2', 'inbound.db'), '');
    expect(() => collectFailedStreakMax(dataDir)).toThrow('no such table');
  });
});

describe('checkWorkgroupMemory', () => {
  const TMP = uniqueTmpRoot('fleet-drift-memory-test');
  const KEYS = `${TMP}-keys.json`;
  const put = (relative: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(TMP, relative)), { recursive: true });
    fs.writeFileSync(path.join(TMP, relative), content);
  };
  const keyed = (workgroup: string) =>
    `memoryLint:${(JSON.parse(fs.readFileSync(KEYS, 'utf-8')) as Record<string, string>)[workgroup]}`;

  beforeEach(() => {
    fs.rmSync(TMP, { recursive: true, force: true });
    fs.rmSync(KEYS, { force: true });
    fs.mkdirSync(TMP, { recursive: true });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(TMP, { recursive: true, force: true });
    fs.rmSync(KEYS, { force: true });
  });

  it('lints each tree without writing to it and files a counts-only breach under an opaque key for each tree with findings', () => {
    put('acme-ops/memory/index.md', '# Map\n- [Vendors](vendors/index.md)\n');
    put('acme-ops/memory/vendors/index.md', '# Vendors\n');
    put('beta-lab/memory/index.md', '# Map\n');
    put('beta-lab/memory/vendors/globex-terms.md', 'Unlinked.\n');
    put('beta-lab/memory/preferences/riley-example.md', 'No ids line.\n');
    fs.mkdirSync(path.join(TMP, 'gamma-studio'));
    const trees = fs.readdirSync(TMP, { recursive: true }).sort();

    const { findings, breaches } = checkWorkgroupMemory(TMP, KEYS);

    expect(findings).toEqual({ 'acme-ops': 0, 'beta-lab': 2 });
    expect(fs.readdirSync(TMP, { recursive: true }).sort()).toEqual(trees);
    expect(breaches.map((b) => [b.metric, b.todayValue])).toEqual([[keyed('beta-lab'), 2]]);
    expect(breaches[0].metric).toMatch(/^memoryLint:wg-[0-9a-f]{8}$/);
    expect(breaches[0].ruleDescription).toContain('findings=2 > 0 (fixed rule): 1 preference findings, 1 unreachable');
    expect(JSON.stringify(breaches)).not.toMatch(/acme|beta|globex|riley/);
  });

  it('keeps a workgroup under the same key from one run to the next', () => {
    put('acme-ops/memory/preferences/riley-example.md', 'No ids line.\n');
    const first = checkWorkgroupMemory(TMP, KEYS).breaches[0].metric;
    expect(checkWorkgroupMemory(TMP, KEYS).breaches[0].metric).toBe(first);
  });

  it('reports nothing for an install with no workgroups folder', () => {
    expect(checkWorkgroupMemory(path.join(TMP, 'absent'), KEYS)).toEqual({ findings: {}, breaches: [] });
  });

  it('files a discovery breach when the key map cannot be read, without naming anything', () => {
    put('acme-ops/memory/index.md', '# Map\n');
    fs.writeFileSync(KEYS, '{ not json');
    expect(checkWorkgroupMemory(TMP, KEYS).breaches).toEqual([
      expect.objectContaining({ metric: 'memoryLint:discovery' }),
    ]);
  });

  it.each([
    ['is not an object', '[]'],
    ['holds a value that is not a key', '{ "acme-ops": { "name": "acme" } }'],
    ['holds a name where a key should be', '{ "acme-ops": "acme-ops" }'],
    ['gives two workgroups one key', '{ "acme-ops": "wg-0a1b2c3d", "beta-lab": "wg-0a1b2c3d" }'],
  ])('files a discovery breach, naming nothing, when the key map %s', (_label, content) => {
    put('acme-ops/memory/preferences/riley-example.md', 'No ids line.\n');
    fs.writeFileSync(KEYS, content);
    const { breaches } = checkWorkgroupMemory(TMP, KEYS);
    expect(breaches).toEqual([expect.objectContaining({ metric: 'memoryLint:discovery' })]);
    expect(fs.readFileSync(KEYS, 'utf-8')).toBe(content);
  });

  it('can read the real key map without writing it (the dry run) and leaves it untouched, and files a discovery breach when it cannot read it', () => {
    put('acme-ops/memory/preferences/riley-example.md', 'No ids line.\n');
    put('beta-lab/memory/preferences/riley-example.md', 'No ids line.\n');
    const real = `${TMP}-real-keys.json`;
    fs.writeFileSync(real, '{ "acme-ops": "wg-0a1b2c3d" }\n');
    try {
      const { breaches } = checkWorkgroupMemory(TMP, KEYS, undefined, real);
      expect(breaches.map((b) => b.metric)).toEqual(['memoryLint:wg-0a1b2c3d', keyed('beta-lab')]);
      expect(fs.readFileSync(real, 'utf-8')).toBe('{ "acme-ops": "wg-0a1b2c3d" }\n');
    } finally {
      fs.rmSync(real, { force: true });
    }
    expect(checkWorkgroupMemory(TMP, KEYS, undefined, TMP).breaches.map((b) => b.metric)).toEqual([
      'memoryLint:discovery',
    ]);
  });

  it('files a discovery breach when the workgroups folder cannot be listed', () => {
    put('not-a-folder', 'a file where the workgroups folder should be');
    expect(checkWorkgroupMemory(path.join(TMP, 'not-a-folder'), KEYS).breaches.map((b) => b.metric)).toEqual([
      'memoryLint:discovery',
    ]);
  });

  it('files a tree the lint cannot read as its own breach, and still checks the others', () => {
    put('acme-ops/memory', 'a file where the tree should be');
    put('beta-lab/memory/preferences/riley-example.md', 'No ids line.\n');

    const { breaches } = checkWorkgroupMemory(TMP, KEYS);

    expect(breaches.map((b) => b.metric)).toEqual([`${keyed('acme-ops')}:unreadable`, keyed('beta-lab')]);
  });

  it.each([
    ['cannot be inspected', 'EACCES'],
    ['stopped resolving', 'ELOOP'],
    ['sits under a file', 'ENOTDIR'],
  ])('files a tree whose path %s as unreadable rather than skipping it', (_label, code) => {
    put('acme-ops/memory/index.md', '# Map\n');
    const tree = path.join(TMP, 'acme-ops', 'memory');
    const lstat = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike, options?: never) => {
      if (String(target) === tree) throw Object.assign(new Error(`${code}: ${tree}`), { code });
      return lstat(target, options);
    }) as typeof fs.lstatSync);

    const { breaches } = checkWorkgroupMemory(TMP, KEYS);

    expect(breaches.map((b) => b.metric)).toEqual([`${keyed('acme-ops')}:unreadable`]);
  });
});

describe('checkSkillLists', () => {
  let dataDir: string;
  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-drift-skills-'));
  });
  afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const list = (group: string, text: string, content: unknown = text) => {
    const dir = path.join(dataDir, 'v2-sessions', group, 'sess-1', '.claude-projects', '-workspace-agent');
    fs.mkdirSync(dir, { recursive: true });
    const attachment = { type: 'skill_listing', skillCount: text.split('\n').length };
    const row = { timestamp: new Date().toISOString(), attachment, rendered: [{ content }] };
    fs.writeFileSync(path.join(dir, 'a.jsonl'), JSON.stringify(row) + '\n');
  };
  const groups = [
    { id: 'g1', folder: 'one', provider: 'claude', hostStartedMs: 0 },
    { id: 'g2', folder: 'two', provider: 'claude', hostStartedMs: 0 },
    { id: 'g3', folder: 'idle', provider: 'claude', hostStartedMs: 0 },
  ];

  it('names each group and skill whose text is gone, in one breach', () => {
    list('g1', '- welcome\n- posting\n- web: W.');
    list('g2', '- web: W.');
    const breaches = checkSkillLists(groups, dataDir, Date.now());
    expect(breaches).toHaveLength(1);
    expect(breaches[0]).toMatchObject({ metric: 'skill_list_texts', todayValue: 1 });
    expect(breaches[0]!.ruleDescription).toMatch(/one \(\d+ characters\): posting\./);
  });

  it('reports a group it cannot read and still checks the others', () => {
    list('g1', '- posting');
    fs.mkdirSync(path.join(dataDir, 'v2-sessions'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'v2-sessions', 'g2'), 'not a folder');
    expect(checkSkillLists(groups, dataDir, Date.now())).toMatchObject([
      { metric: 'skill_list_texts', todayValue: 1 },
      { metric: 'skill_list_texts:two:unreadable', unchecked: true },
    ]);
  });

  it('reports a list in a format it does not know as not checked', () => {
    list('g1', '* web — W.');
    expect(checkSkillLists(groups, dataDir, Date.now())).toMatchObject([
      { metric: 'skill_list_texts:one:unreadable', unchecked: true },
    ]);
  });

  it('reports a malformed record as not checked and still checks the next group', () => {
    list('g1', '- web: W.', [null]);
    list('g2', '- posting');
    expect(checkSkillLists(groups, dataDir, Date.now())).toMatchObject([
      { metric: 'skill_list_texts', todayValue: 1 },
      { metric: 'skill_list_texts:one:unreadable', unchecked: true },
    ]);
  });

  it('does not judge a group by the lists of a provider it only fell back to', () => {
    list('g1', '- posting');
    expect(checkSkillLists([{ ...groups[0]!, provider: 'codex' }], dataDir, Date.now())).toEqual([]);
  });

  it('is quiet when only intended names are bare, and for a list older than the window', () => {
    list('g1', '- welcome\n- web: W.');
    expect(checkSkillLists(groups, dataDir, Date.now())).toEqual([]);
    list('g1', '- posting');
    expect(checkSkillLists(groups, dataDir, Date.now() + 8 * 24 * 60 * 60 * 1000)).toEqual([]);
  });
});
