/**
 * Indexes on values inside `messages_in.content`. Without them a read by such a value parses every stored prompt and
 * recall: hundreds of milliseconds on a long-lived session, on the host's main thread. Building one takes about as
 * long, so it happens on the storage worker, for large files only; until then the same queries scan.
 */
import fs from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';

import { log } from '../../log.js';
import { tryRunWithStorageCleanupClaim } from '../../storage-activity.js';
import { resolveInboundDbPath } from './host-inbound.js';

/** A query must repeat an expression exactly to use its index. */
const extracted = (key: string): string => `CASE WHEN json_valid(content) THEN json_extract(content, '$.${key}') END`;
/** The number 0, which equals no session id, for a row that names none or is not JSON. */
export const TASK_ORIGIN_SQL = `coalesce(${extracted('originSessionId')}, 0)`;
export const RECALL_PROVIDER_SQL = extracted('provider');
export const RECALL_EPOCH_SQL = extracted('contextEpoch');

const CONTENT_INDEXES: Record<string, string> = {
  idx_messages_in_task_origin: `messages_in(${TASK_ORIGIN_SQL}) WHERE kind = 'task'`,
  idx_messages_in_recall_epoch: `messages_in(${RECALL_PROVIDER_SQL}, ${RECALL_EPOCH_SQL}) WHERE kind = 'system'`,
};

/** Smaller files answer in a few milliseconds without. */
const MIN_BYTES = 16 * 1024 * 1024;
const PASS_INTERVAL_MS = 60 * 60 * 1000;
/** The worker also answers spawn admission, so a pass stops here and goes on at the next call. */
const PASS_BUDGET_MS = 20_000;

function missingIndexes(dbPath: string): string[] {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const present = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").pluck().all());
    return Object.keys(CONTENT_INDEXES).filter((name) => !present.has(name));
  } finally {
    db.close();
  }
}

function build(dbPath: string, names: string[]): void {
  const { atime, mtime } = fs.statSync(dbPath);
  const db = new Database(dbPath, { fileMustExist: true, timeout: 1_000 });
  try {
    for (const name of names) db.exec(`CREATE INDEX IF NOT EXISTS ${name} ON ${CONTENT_INDEXES[name]}`);
  } finally {
    db.close();
    // The file's age says when the session was last used.
    fs.utimesSync(dbPath, atime, mtime);
  }
}

function directories(dir: string): string[] {
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory());
    return entries.map((entry) => path.join(dir, entry.name)).sort();
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuse this folder: the error is reported, and its sessions are skipped
  } catch (err) {
    log.warn('Inbound content indexes: folder not read', { dir, err });
    return [];
  }
}

let nextPassAt = 0;

/**
 * Worker thread only. The cleanup claim keeps the host out of the file during a build: a caller that takes the
 * storage-activity lease waits for it without blocking, and any other open throws. A session with a running container is
 * left for a later pass.
 */
export function indexLargeInboundDbs(options: {
  sessionsRoot: string;
  isContainerRunning: (sessionId: string) => boolean;
  now?: number;
  minBytes?: number;
}): number {
  const startedAt = options.now ?? Date.now();
  if (startedAt < nextPassAt || !fs.existsSync(options.sessionsRoot)) return 0;
  const deadline = performance.now() + PASS_BUDGET_MS;
  let built = 0;
  for (const sessionPath of directories(options.sessionsRoot).flatMap(directories)) {
    if (performance.now() > deadline) return built;
    if (options.isContainerRunning(path.basename(sessionPath))) continue;
    const dbPath = resolveInboundDbPath(sessionPath);
    try {
      const size = fs.statSync(dbPath, { throwIfNoEntry: false })?.size ?? 0;
      if (size < (options.minBytes ?? MIN_BYTES)) continue;
      const names = missingIndexes(dbPath);
      if (names.length === 0) continue;
      const since = performance.now();
      if (!tryRunWithStorageCleanupClaim(sessionPath, () => build(dbPath, names))) continue;
      built += 1;
      log.info('Inbound content indexes built', { dbPath, bytes: size, ms: Math.round(performance.now() - since) });
      // eslint-disable-next-line no-catch-all/no-catch-all -- refuse to index this file: the error is reported, and its reads still scan
    } catch (err) {
      log.warn('Inbound content indexes not built; its reads stay slow', { dbPath, err });
    }
  }
  nextPassAt = startedAt + PASS_INTERVAL_MS;
  return built;
}

export function _resetContentIndexPassForTesting(): void {
  nextPassAt = 0;
}
