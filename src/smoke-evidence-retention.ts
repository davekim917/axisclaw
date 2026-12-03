/**
 * Daily pruning of quiet smoke-test runs, driven by `data/smoke-evidence-retention.json`:
 *
 *   { "version": 1, "roots": [{ "runRoot": "/abs/runs", "stateDirs": ["/abs/gate"], "publishFiles": [],
 *     "holdFiles": [], "handoffLedgers": [], "mediaDays": 7, "maxFileBytes": 0 }] }
 *
 * Every path is a host path, not the container path the gate's own environment holds. Only `runRoot` and
 * `stateDirs` are required; list every gate that shares the root.
 */
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';

import { DATA_DIR, REPO_ROOT } from './config.js';

const SMOKE_EVIDENCE_RETENTION_PATH = path.join(DATA_DIR, 'smoke-evidence-retention.json');
const SCRIPT = path.join(REPO_ROOT, 'container/skills/smoke-test/scripts/smoke-evidence-retention.sh');
const MAX_MEDIA_DAYS = 36_500;
const PASS_DEADLINE_MS = 45 * 60_000;
const SYSTEM_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

interface RetentionRoot {
  runRoot: string;
  stateDirs: string[];
  publishFiles: string[];
  holdFiles: string[];
  handoffLedgers: string[];
  mediaDays?: number;
  maxFileBytes?: number;
}

interface RetentionOutcome {
  ok: boolean;
  message: string;
}

const PATH_LISTS = ['stateDirs', 'publishFiles', 'holdFiles', 'handoffLedgers'] as const;

function asObject(value: unknown, allowed: readonly string[], where: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`${where} must be an object`);
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown !== undefined) throw new Error(`${where} has unsupported field ${JSON.stringify(unknown)}`);
  return value as Record<string, unknown>;
}

function asPath(value: unknown, where: string): string {
  if (
    typeof value !== 'string' ||
    !path.isAbsolute(value) ||
    path.normalize(value) !== value ||
    value.endsWith('/') ||
    [...value].some((char) => char < ' ' || char === '\x7f')
  ) {
    throw new Error(`${where} must be a plain absolute path with no "..", trailing slash or control character`);
  }
  return value;
}

function parseRoot(value: unknown, where: string): RetentionRoot {
  const raw = asObject(value, ['runRoot', ...PATH_LISTS, 'mediaDays', 'maxFileBytes'], where);
  const lists = Object.fromEntries(
    PATH_LISTS.map((field) => {
      const list = raw[field] === undefined ? [] : raw[field];
      if (!Array.isArray(list)) throw new Error(`${where}.${field} must be an array`);
      return [field, list.map((entry, i) => asPath(entry, `${where}.${field}[${i}]`))];
    }),
  ) as Record<(typeof PATH_LISTS)[number], string[]>;
  if (lists.stateDirs.length === 0) throw new Error(`${where}.stateDirs must name at least one gate state directory`);
  const integer = (field: 'mediaDays' | 'maxFileBytes', min: number, max: number): number | undefined => {
    const n = raw[field];
    if (n === undefined) return undefined;
    if (!Number.isSafeInteger(n) || (n as number) < min || (n as number) > max)
      throw new Error(`${where}.${field} must be an integer from ${min} to ${max}`);
    return n as number;
  };
  return {
    runRoot: asPath(raw.runRoot, `${where}.runRoot`),
    ...lists,
    mediaDays: integer('mediaDays', 1, MAX_MEDIA_DAYS),
    maxFileBytes: integer('maxFileBytes', 0, 999_999_999_999_999),
  };
}

/** A missing file means no roots; a malformed one throws. */
function readRetentionRoots(): RetentionRoot[] {
  let contents: string;
  try {
    if (!fs.statSync(SMOKE_EVIDENCE_RETENTION_PATH).isFile()) throw new Error('not a regular file');
    contents = fs.readFileSync(SMOKE_EVIDENCE_RETENTION_PATH, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const file = asObject(JSON.parse(contents), ['version', 'roots'], 'top level');
  if (file.version !== 1) throw new Error('version must be 1');
  if (!Array.isArray(file.roots)) throw new Error('roots must be an array');
  return file.roots.map((root, i) => parseRoot(root, `roots[${i}]`));
}

/** Nothing inherited: SMOKE_RETENTION_RECORD_DAYS or a PATH that shadows a tool would change what the pass deletes. */
function scriptEnv(root: RetentionRoot): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: SYSTEM_PATH, LC_ALL: 'C' };
  if (root.mediaDays !== undefined) env.SMOKE_RETENTION_MEDIA_DAYS = String(root.mediaDays);
  if (root.maxFileBytes !== undefined) env.SMOKE_RETENTION_MAX_FILE_BYTES = String(root.maxFileBytes);
  return env;
}

function pruneRoot(root: RetentionRoot, mode: 'apply' | 'dry-run', deadline: number): RetentionOutcome {
  const remainingMs = deadline - Date.now();
  if (remainingMs < 1000) return { ok: false, message: `${root.runRoot}: not started, the pass deadline was reached` };
  const args = [
    '--signal=KILL',
    String(Math.floor(remainingMs / 1000)),
    '/bin/bash',
    SCRIPT,
    root.runRoot,
    '--real-root',
    ...(mode === 'apply' ? ['--delete'] : []),
    ...root.stateDirs.flatMap((p) => ['--state-dir', p]),
    ...root.publishFiles.flatMap((p) => ['--publish-file', p]),
    ...root.holdFiles.flatMap((p) => ['--hold-file', p]),
    ...root.handoffLedgers.flatMap((p) => ['--handoff-ledger', p]),
  ];
  // timeout(1) kills the script's whole process group; spawnSync alone would leave its find running.
  const run = spawnSync('/usr/bin/timeout', args, {
    env: scriptEnv(root),
    encoding: 'utf-8',
    timeout: remainingMs + 5000,
    killSignal: 'SIGKILL',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (run.error) throw run.error;
  const detail = `exit ${run.status ?? run.signal}: ${(run.stdout + run.stderr).trim().slice(0, 2000)}`;
  if (run.status !== 0) return { ok: false, message: `${root.runRoot}: ${detail}` };
  const report = JSON.parse(run.stdout) as Record<string, unknown>;
  const sources = report.protectionSources as { unreadableSources?: unknown[] } | undefined;
  if (report.ok !== true || sources?.unreadableSources?.length !== 0)
    return { ok: false, message: `${root.runRoot}: ${detail}` };
  const gb = (bytes: unknown): string => `${(Number(bytes) / 1024 ** 3).toFixed(2)} GB`;
  return {
    ok: true,
    message:
      `${root.runRoot}: ${mode === 'apply' ? 'pruned' : 'would prune'} ${String(report.runsPruned)} of ${String(report.scanned)} runs, ` +
      `${String(report.mediaFiles)} media files ${gb(report.mediaBytes)}, ${String(report.oversizeFiles)} oversize files ${gb(report.oversizeBytes)} ` +
      `(${String(report.protected)} protected, ${String(report.tooYoung)} not quiet)`,
  };
}

/** Never throws: a retention failure is reported and must not fail the GC that calls it. */
export function pruneSmokeEvidence(mode: 'apply' | 'dry-run', passMs = PASS_DEADLINE_MS): RetentionOutcome[] {
  const deadline = Date.now() + passMs;
  const outcomes: RetentionOutcome[] = [];
  const attempt = (label: string, work: () => void): void => {
    try {
      work();
    } catch (error) {
      outcomes.push({ ok: false, message: `${label}: ${error instanceof Error ? error.message : String(error)}` });
    }
  };
  attempt(SMOKE_EVIDENCE_RETENTION_PATH, () => {
    for (const root of readRetentionRoots())
      attempt(root.runRoot, () => outcomes.push(pruneRoot(root, mode, deadline)));
  });
  return outcomes;
}
