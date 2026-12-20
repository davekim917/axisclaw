/**
 * What the host logged in a UTC window, from both log files. WARN and above go to `nanoclaw.error.log` and the rest
 * to `nanoclaw.log`, so both are read, plus every rotated copy the window reaches. A line with no offset has no
 * recoverable instant: it is counted as unknown, never in or out of the window.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

import { LOG_STAMP_RE, parseLogStamp } from './log.js';

const LOG_BASES = ['nanoclaw.log', 'nanoclaw.error.log'] as const;
// eslint-disable-next-line no-control-regex -- deliberately matches the ANSI CSI escape byte to strip src/log.ts's color codes
const ANSI_RE = /\x1b\[[0-9;]*m/g;
const LEVEL_RE = /^\[[^\]]+\]\s+([A-Z]+)\b/;

export interface WindowOptions {
  logsDir: string;
  sinceMs: number;
  untilMs: number;
  match?: RegExp;
}

export interface WindowResult {
  since: string;
  until: string;
  filesRead: string[];
  inWindow: number;
  byLevel: Record<string, number>;
  matching: number | null;
  unknown: number;
  unknownMatching: number | null;
  records: string[];
}

function readLines(file: string): string[] {
  const raw = fs.readFileSync(file);
  const text = file.endsWith('.gz') ? zlib.gunzipSync(raw).toString('utf8') : raw.toString('utf8');
  return text.split('\n');
}

/** Live file first, then `.1`, `.2.gz`, … up to the last copy written after the window opened. */
function filesReaching(logsDir: string, base: string, sinceMs: number): string[] {
  const out: string[] = [];
  for (let n = 0; ; n++) {
    const candidates = n === 0 ? [base] : [`${base}.${n}`, `${base}.${n}.gz`];
    const found = candidates.map((c) => path.join(logsDir, c)).find((p) => fs.existsSync(p));
    if (!found || (n > 0 && fs.statSync(found).mtimeMs < sinceMs)) break;
    out.push(found);
  }
  return out;
}

type Placement = 'in' | 'out' | 'unknown';

export function scanLogWindow(opts: WindowOptions): WindowResult {
  const result: WindowResult = {
    since: new Date(opts.sinceMs).toISOString(),
    until: new Date(opts.untilMs).toISOString(),
    filesRead: [],
    inWindow: 0,
    byLevel: {},
    matching: opts.match ? 0 : null,
    unknown: 0,
    unknownMatching: opts.match ? 0 : null,
    records: [],
  };

  const settle = (placement: Placement, record: string[]) => {
    if (record.length === 0 || placement === 'out') return;
    const text = record.join('\n');
    const hit = opts.match ? opts.match.test(text) : true;
    if (placement === 'unknown') {
      result.unknown++;
      if (hit && result.unknownMatching !== null) result.unknownMatching++;
      return;
    }
    result.inWindow++;
    const level = LEVEL_RE.exec(record[0])?.[1] ?? 'UNLEVELLED';
    result.byLevel[level] = (result.byLevel[level] ?? 0) + 1;
    if (!hit) return;
    if (result.matching !== null) result.matching++;
    result.records.push(text);
  };

  for (const base of LOG_BASES) {
    for (const file of filesReaching(opts.logsDir, base, opts.sinceMs)) {
      result.filesRead.push(path.basename(file));
      let placement: Placement = 'unknown';
      let record: string[] = [];
      for (const raw of readLines(file)) {
        const line = raw.replace(ANSI_RE, '');
        const m = LOG_STAMP_RE.exec(line);
        if (!m) {
          if (line !== '') record.push(line);
          continue;
        }
        settle(placement, record);
        record = [line];
        const parsed = parseLogStamp(m[1], m[2]);
        if (!parsed || !parsed.exact) placement = 'unknown';
        else placement = parsed.ms >= opts.sinceMs && parsed.ms < opts.untilMs ? 'in' : 'out';
      }
      settle(placement, record);
    }
  }
  return result;
}
