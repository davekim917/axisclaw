#!/usr/bin/env -S pnpm exec tsx
/**
 * Probe test agent groups through the running host and exit by the verdict.
 *
 *   pnpm exec tsx scripts/fleet-probe.ts --group fleet-probe-claude [--timeout 300] [--expect-model <id>]
 *       [--expect-tool <name>] [--text <extra instruction>]
 *   pnpm exec tsx scripts/fleet-probe.ts --all
 *
 * Prints one JSON verdict. Exit 0: every check passed. 1: the probe ran and a check failed. 2: it could not run
 * (host unreachable, bad arguments, not a test group).
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { parseArgv } from '../src/cli/parse-argv.js';
import { SocketTransport } from '../src/cli/socket-client.js';
import type { ResponseFrame } from '../src/cli/frame.js';

export function exitCodeFor(res: ResponseFrame): number {
  if (!res.ok) return 2;
  const data = res.data as { pass?: unknown; state?: unknown; error?: unknown };
  if ('state' in data) return data.state === 'pass' ? 0 : data.state === 'fail' ? 1 : 2;
  if (typeof data.error === 'string') return 2;
  return data.pass === true ? 0 : 1;
}

async function main(argv: string[]): Promise<number> {
  const { args } = parseArgv(argv);
  let res: ResponseFrame;
  try {
    res = await new SocketTransport().sendFrame({ id: randomUUID(), command: 'fleet-probe', args });
    // eslint-disable-next-line no-catch-all/no-catch-all -- abort: an unreachable host is printed as the verdict's error and exits 2
  } catch (err) {
    console.log(JSON.stringify({ pass: false, error: `host unreachable: ${err instanceof Error ? err.message : err}` }));
    return 2;
  }
  console.log(JSON.stringify(res.ok ? res.data : { pass: false, error: res.error.message }, null, 2));
  return exitCodeFor(res);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = await main(process.argv.slice(2));
}
