#!/usr/bin/env -S pnpm exec tsx
/**
 * What the host logged in a UTC window, from both log files.
 *
 *   pnpm exec tsx scripts/log-window.ts --since <ISO> [--until <ISO>] [--match <regex>] [--lines] [--json] [--logs <dir>]
 *
 * Both instants must carry `Z` or a numeric offset. Lines are placed by their own offset through `parseLogStamp`,
 * so the host's zone and the reader's never matter.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { scanLogWindow, type WindowResult } from '../src/log-window.js';

class InstantError extends Error {}

const ZONED_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/** Epoch ms of an instant that names its zone; a naive wall-clock time is the misread this tool exists to prevent. */
export function parseZonedInstant(flag: string, value: string): number {
  if (!ZONED_ISO_RE.test(value)) {
    throw new InstantError(
      `${flag} must be ISO-8601 with Z or a numeric offset (e.g. 2026-09-06T13:00:00Z), got '${value}'`,
    );
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new InstantError(`${flag} is not a valid instant: '${value}'`);
  return ms;
}

function render(r: WindowResult, match: RegExp | undefined, lines: boolean): string {
  const levels = Object.entries(r.byLevel)
    .sort(([, a], [, b]) => b - a)
    .map(([l, n]) => `${l} ${n}`)
    .join(', ');
  const out = [
    `window ${r.since} .. ${r.until} (UTC)`,
    `read: ${r.filesRead.join(', ') || '(no log files found)'}`,
    `in window: ${r.inWindow} record(s)${levels ? ` (${levels})` : ''}`,
  ];
  if (match) out.push(`matching ${match}: ${r.matching}`);
  if (r.unknown > 0) {
    const of = match ? `, ${r.unknownMatching} matching` : '';
    out.push(
      `unknown: ${r.unknown} record(s) with no UTC offset${of}; their instant cannot be recovered, so they are counted neither in nor out`,
    );
  }
  if (lines && r.records.length) out.push('', ...r.records);
  return out.join('\n');
}

function main(argv: string[]): number {
  const args = new Map<string, string>();
  const flags = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--lines' || a === '--json') flags.add(a);
    else if (['--since', '--until', '--match', '--logs'].includes(a) && i + 1 < argv.length) args.set(a, argv[++i]);
    else {
      console.error(`log-window: unknown or incomplete argument '${a}'`);
      return 2;
    }
  }
  const since = args.get('--since');
  if (!since) {
    console.error('log-window: --since <ISO with Z or offset> is required');
    return 2;
  }
  let sinceMs: number;
  let untilMs: number;
  try {
    sinceMs = parseZonedInstant('--since', since);
    untilMs = args.has('--until') ? parseZonedInstant('--until', args.get('--until')!) : Date.now();
  } catch (err) {
    if (!(err instanceof InstantError)) throw err;
    console.error(`log-window: ${err.message}`);
    return 2;
  }
  const match = args.has('--match') ? new RegExp(args.get('--match')!) : undefined;
  const logsDir = args.get('--logs') ?? path.join(process.cwd(), 'logs');
  const result = scanLogWindow({ logsDir, sinceMs, untilMs, match });
  console.log(flags.has('--json') ? JSON.stringify(result, null, 2) : render(result, match, flags.has('--lines')));
  return 0;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = main(process.argv.slice(2));
}
