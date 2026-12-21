/**
 * `ncl social` reads answer at once with an id and run off the delivery loop, the way `ncl secrets intake` does: the
 * host makes the read in the site's queue, records the outcome here, and sends the requesting session the result as a
 * host note. `ncl social status --id` reads the record: an agent only its own session's, the host any. Records live
 * in memory for an hour; a host restart drops them, and the agent reads again.
 */
import { randomBytes } from 'node:crypto';

import { getSession } from '../../db/sessions.js';
import { log } from '../../log.js';
import { notifyAgent } from '../approvals/primitive.js';
import { ReadRefusal } from './diagnostics.js';

const RETENTION_MS = 60 * 60_000;
/** A read still unfinished after this is dropped; its late result is discarded. */
const UNFINISHED_MAX_MS = 15 * 60_000;
const ACTIVE_PER_SITE = 20;
const ACTIVE_PER_SESSION = 5;
/** Finished records kept per site; the oldest go first beyond this. */
const HELD_PER_SITE = 200;
/** The most text one delivered note (or one status answer) carries. */
export const NOTE_MAX_CHARS = 60_000;

type ReadStatus = 'running' | 'done' | 'failed';

export interface ReadRecord {
  id: string;
  read: string;
  status: ReadStatus;
  startedAt: string;
  finishedAt?: string;
  result?: Record<string, unknown>;
  error?: string;
}

/** Who asked: the agent session the record belongs to, or the host. */
export type ReadOwner = { kind: 'agent'; sessionId: string; agentGroupId: string } | { kind: 'host' };

interface Entry {
  record: ReadRecord;
  site: string;
  owner: ReadOwner;
  started: number;
  finished: number | null;
}

const reads = new Map<string, Entry>();

function prune(now: number): void {
  for (const [id, e] of reads) {
    const expired = e.finished === null ? now - e.started >= UNFINISHED_MAX_MS : now - e.finished >= RETENTION_MS;
    if (expired) reads.delete(id);
  }
}

function sameSession(a: ReadOwner, b: ReadOwner): boolean {
  return a.kind === 'agent' && b.kind === 'agent' && a.sessionId === b.sessionId && a.agentGroupId === b.agentGroupId;
}

export interface ReadDeps {
  now(): number;
  notify(sessionId: string, text: string): Promise<void>;
}

const liveDeps: ReadDeps = {
  now: () => Date.now(),
  async notify(sessionId, text) {
    const session = await getSession(sessionId);
    if (session) await notifyAgent(session, text);
  },
};

/** The exact note delivered; a result too large for `NOTE_MAX_CHARS` is named, never sent in part. */
export function noteFor(record: ReadRecord): string {
  const head = `Social read ${record.id} (${record.read})`;
  if (record.status !== 'done') return `${head} failed: ${record.error}`;
  const text = `${head} finished:\n${JSON.stringify(record.result)}`;
  return text.length <= NOTE_MAX_CHARS
    ? text
    : `${head} finished, but its result was too large to deliver (${text.length} characters); read a narrower scope`;
}

/** Why a new read for this site and owner is refused now, or null; refused submissions leave no record. */
function capacityRefusal(site: string, owner: ReadOwner): string | null {
  const active = [...reads.values()].filter((e) => e.finished === null);
  if (active.filter((e) => e.site === site).length >= ACTIVE_PER_SITE) {
    return `${ACTIVE_PER_SITE} ${site} reads are already queued; try again in a minute`;
  }
  if (owner.kind === 'agent' && active.filter((e) => sameSession(e.owner, owner)).length >= ACTIVE_PER_SESSION) {
    return `this conversation already has ${ACTIVE_PER_SESSION} reads queued; wait for their results first`;
  }
  return null;
}

function evictHeld(site: string): void {
  const held = [...reads.entries()]
    .filter(([, e]) => e.site === site && e.finished !== null)
    .sort((a, b) => (a[1].finished ?? 0) - (b[1].finished ?? 0));
  for (const [id] of held.slice(0, Math.max(0, held.length - HELD_PER_SITE))) reads.delete(id);
}

/**
 * Starts `run` off the caller's path and returns its record at once, or throws a `ReadRefusal` (recording nothing)
 * when the site or the conversation already has its cap of reads queued. An error from `run` is shown only when it is
 * a `ReadRefusal`; anything else is reported as a host failure, so no text from below reaches the agent.
 */
export function startRead(
  spec: { read: string; site: string; owner: ReadOwner; refusal?: string | null },
  run: () => Promise<Record<string, unknown>>,
  deps: ReadDeps = liveDeps,
): ReadRecord {
  const now = deps.now();
  prune(now);
  const refused = spec.refusal ?? capacityRefusal(spec.site, spec.owner);
  if (refused) throw new ReadRefusal(refused);
  const record: ReadRecord = {
    id: `sr-${randomBytes(8).toString('hex')}`,
    read: spec.read,
    status: 'running',
    startedAt: new Date(now).toISOString(),
  };
  const entry: Entry = { record, site: spec.site, owner: spec.owner, started: now, finished: null };
  reads.set(record.id, entry);
  void (async () => {
    try {
      record.result = await run();
      record.status = 'done';
      // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: the failure is recorded on the read and told to the agent
    } catch (err) {
      record.status = 'failed';
      record.error = err instanceof ReadRefusal ? err.message : 'the read failed on the host; try again later';
      if (!(err instanceof ReadRefusal)) log.error('Social read failed', { id: record.id, read: spec.read, err });
    }
    if (reads.get(record.id) !== entry) return;
    entry.finished = deps.now();
    record.finishedAt = new Date(entry.finished).toISOString();
    evictHeld(spec.site);
    if (spec.owner.kind === 'agent') {
      await deps
        .notify(spec.owner.sessionId, noteFor(record))
        .catch((err: unknown) => log.error('Social read result not delivered', { id: record.id, err }));
    }
  })();
  return { ...record };
}

/** A record the caller may see: an agent only its own session's, the host any. Anything else reads as absent. */
export function getRead(id: string, caller: ReadOwner, now = Date.now()): ReadRecord | undefined {
  prune(now);
  const entry = reads.get(id);
  if (!entry) return undefined;
  if (caller.kind === 'agent' && !sameSession(entry.owner, caller)) return undefined;
  return { ...entry.record };
}
