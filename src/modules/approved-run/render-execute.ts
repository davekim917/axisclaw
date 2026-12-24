/**
 * An approved Render request, run once by the host as the target's reserved Admin identity. Before the write, the
 * vault must inject the token for that agent alone and `GET /v1/users` must name the configured Admin user. The write
 * is sent exactly once: a lost answer is recorded as unknown and never resent, because a second env-var change or job
 * is a second change. A batch sends its calls in order, each once, and stops at the first that is refused or whose
 * outcome is unknown. A database export is followed until Render has made it; the links Render lists with it never
 * leave this file.
 */
import path from 'node:path';

import { APPROVED_RUN_DIR, type RenderExecuteConfig, type RenderTarget } from './targets.js';
import type { SettingBefore } from './asks.js';
import { append, claimRun, finish, tokenHeldOnlyBy, type RunMeta } from './execute.js';
import { renderBody, type RenderApi } from './render-api.js';
import { armRenderCall, NONCE_HEADER } from './render-job-gate.js';
import { maskRenderResponse } from './render-mask.js';
import { callsOf, jobIdOf, type RenderClassification, type RenderRequest } from './render-request.js';

const RUNS_DIR = path.join(APPROVED_RUN_DIR, 'runs');

export type RenderCallResult =
  | { kind: 'ok'; status: number; body: unknown; was?: string | null }
  | { kind: 'failed'; status: number; body: unknown }
  | { kind: 'unknown'; detail: string; was?: string | null }
  /** Stopped before the call went out. */
  | { kind: 'unsent'; detail: string };

/**
 * A batch's `results` hold its calls in order up to the one that stopped it; any after the last were never sent. `was`
 * is what a setting held right before the call that replaced it, when the host could read it.
 */
export type RenderRunResult =
  | { kind: 'refused'; detail: string }
  | RenderCallResult
  | { kind: 'batch'; results: RenderCallResult[]; total: number };

/** A database export as anyone may see it: Render's own answer also holds the link that downloads the data. */
export interface ExportState {
  id: string;
  createdAt: string;
  state: 'finished' | 'running';
}

const EXPORT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const EXPORT_POLL_MS = 30_000;
const EXPORT_POLLS = 120;

export interface RenderExecuteDeps {
  api: RenderApi;
  /** What a call is about to change holds now; null for a call that replaces nothing. */
  before: (call: RenderClassification) => Promise<SettingBefore | null>;
  /** What each call's setting held when the run was decided without a person; empty when a person decided it. */
  decidedOn: ReadonlyArray<SettingBefore | null>;
  sleep: (ms: number) => Promise<void>;
  holders: (secret: string) => Promise<string[]>;
  /** Queues the run's report; called before the run is recorded as finished, so a finished run is never unreported. */
  settled: (result: RenderRunResult) => void;
  /** The target's mask key: what the run stores on disk carries Render's answer masked the way the card masks it. */
  maskKey: Buffer;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message.slice(0, 200) : 'request failed';
}

async function checkAdmin(deps: RenderExecuteDeps, execute: RenderExecuteConfig): Promise<string | null> {
  let res;
  try {
    res = await deps.api('GET', '/v1/users');
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuse the write when its identity check cannot run
  } catch (err) {
    return `the identity check failed: ${errorText(err)}`;
  }
  if (res.status !== 200) return `the identity check failed: HTTP ${res.status}`;
  const id = (res.body as { id?: unknown } | null)?.id;
  return id === execute.adminUserId ? null : `the token belongs to ${String(id)}, not ${execute.adminUserId}`;
}

export function executeRenderRun(
  target: RenderTarget,
  c: RenderClassification,
  meta: RunMeta,
  deps: RenderExecuteDeps,
  root = RUNS_DIR,
): Promise<RenderRunResult> {
  return runClaimed(
    target,
    c,
    deps,
    meta.runId,
    claimRun(root, meta, { kind: 'render', steps: callsOf(c).length, ...(c.calls ? { batch: true } : {}) }),
  );
}

async function runClaimed(
  target: RenderTarget,
  c: RenderClassification,
  deps: RenderExecuteDeps,
  runId: string,
  dir: string,
): Promise<RenderRunResult> {
  const execute = target.execute;
  const calls = callsOf(c);
  const masked = (call: RenderClassification, r: RenderCallResult): RenderCallResult =>
    'body' in r ? { ...r, body: maskRenderResponse(target, call, r.body, deps.maskKey) } : r;
  const settle = (result: RenderRunResult): RenderRunResult => {
    deps.settled(result);
    finish(
      dir,
      result.kind === 'batch'
        ? { ...result, results: result.results.map((r, i) => masked(calls[i], r)) }
        : result.kind === 'refused'
          ? result
          : masked(c, result),
    );
    return result;
  };
  const held = await tokenHeldOnlyBy(deps.holders, execute.secret, execute.onecliAgent);
  if (held) return settle({ kind: 'refused', detail: held });
  const identity = await checkAdmin(deps, execute);
  if (identity) return settle({ kind: 'refused', detail: identity });

  const results: RenderCallResult[] = [];
  /** What each setting this run has changed held right after, so its own change doesn't stop a later call on it. */
  const changed = new Map<string, SettingBefore | null>();
  for (const [i, call] of calls.entries()) {
    const run = { runId, targetId: target.id, entrySha: target.entrySha, onecliAgent: execute.onecliAgent };
    const now = await deps.before(call);
    const decided = deps.decidedOn[i];
    const guarded = !!decided && 'was' in decided;
    const then = changed.get(settingOf(call)) ?? decided;
    if (guarded && !(now && 'was' in now && then && 'was' in then && now.was === then.was)) {
      append(dir, { step: i + 1, status: 'failed' });
      results.push({
        kind: 'unsent',
        detail: `${call.key ?? call.op} no longer holds what it held when this was checked`,
      });
      break;
    }
    const result = await (call.op === 'export' ? sendExport : sendOnce)(deps, dir, i + 1, call, run);
    const was = now && 'was' in now && (result.kind === 'ok' || result.kind === 'unknown') ? { was: now.was } : {};
    results.push({ ...result, ...was });
    if (result.kind !== 'ok') break;
    if (guarded && calls.slice(i + 1).some((later) => settingOf(later) === settingOf(call)))
      changed.set(settingOf(call), await deps.before(call));
  }
  return settle(c.calls ? { kind: 'batch', results, total: calls.length } : results[0]);
}

/** The setting a call overwrites: setting and deleting one env var act on the same. */
const settingOf = (call: RenderClassification): string =>
  [call.op?.replace(/^env-.*/, 'env'), call.resource, call.key].join(' ');

type RunIdentity = { runId: string; targetId: string; entrySha: string; onecliAgent: string };

/** A database's exports, without their links; null when Render doesn't list them. */
async function listExports(deps: RenderExecuteDeps, path: string, run: RunIdentity): Promise<ExportState[] | null> {
  const armed = armRenderCall({ ...run, method: 'GET', path, body: undefined });
  try {
    const res = await deps.api('GET', path, undefined, { [NONCE_HEADER]: armed.nonce });
    if (res.status !== 200 || !Array.isArray(res.body)) return null;
    return (res.body as Array<{ id?: unknown; createdAt?: unknown; url?: unknown } | null>).flatMap((e) => {
      const at = typeof e?.createdAt === 'string' ? Date.parse(e.createdAt) : NaN;
      return typeof e?.id === 'string' && EXPORT_ID_RE.test(e.id) && !Number.isNaN(at)
        ? [
            {
              id: e.id,
              createdAt: new Date(at).toISOString(),
              state: e.url ? ('finished' as const) : ('running' as const),
            },
          ]
        : [];
    });
    // eslint-disable-next-line no-catch-all/no-catch-all -- abort: a list that can't be read is no list; the caller reports what it knows
  } catch {
    return null;
  } finally {
    armed.disarm();
  }
}

/** Starts an export and follows it. Without the list from before, the new export couldn't be told from an old one. */
async function sendExport(
  deps: RenderExecuteDeps,
  dir: string,
  step: number,
  call: RenderClassification,
  run: RunIdentity,
): Promise<RenderCallResult> {
  const path = (call.request as RenderRequest).path;
  const known = await listExports(deps, path, run);
  if (!known) {
    append(dir, { step, status: 'failed' });
    return { kind: 'unsent', detail: "Render's exports could not be listed first" };
  }
  const sent = await sendOnce(deps, dir, step, call, run);
  if (sent.kind !== 'ok') return sent;
  let started: ExportState | undefined;
  for (let i = 0; i < EXPORT_POLLS && started?.state !== 'finished'; i++) {
    await deps.sleep(EXPORT_POLL_MS);
    started = (await listExports(deps, path, run))?.find((e) => !known.some((k) => k.id === e.id)) ?? started;
  }
  return { ...sent, body: started ?? null };
}

async function sendOnce(
  deps: RenderExecuteDeps,
  dir: string,
  step: number,
  call: RenderClassification,
  run: RunIdentity,
): Promise<RenderCallResult> {
  const request = call.request as RenderRequest;
  append(dir, { step, status: 'sending' });
  const armed = armRenderCall({ ...run, method: request.method, path: request.path, body: renderBody(request.body) });
  let res;
  try {
    res = await deps.api(request.method, request.path, request.body, { [NONCE_HEADER]: armed.nonce });
    // eslint-disable-next-line no-catch-all/no-catch-all -- abort: once sent, a lost answer is an unknown outcome, never a resend
  } catch (err) {
    const detail = `no answer from Render: ${errorText(err)}`;
    append(dir, { step, status: 'unknown', detail });
    return { kind: 'unknown', detail };
  } finally {
    armed.disarm();
  }
  if (res.status >= 200 && res.status < 300) {
    const jobId = jobIdOf(call, res.body);
    append(dir, {
      step,
      status: 'ok',
      http: res.status,
      ...(jobId ? { jobId } : {}),
      ...(call.op === 'deploy' ? { deployStarted: true } : {}),
      ...(call.op === 'export' ? { exportStarted: true } : {}),
    });
    return { kind: 'ok', status: res.status, body: call.op === 'export' ? null : res.body };
  }
  // A 5xx is Render's own error, and the change may have landed before it; only a 4xx is a clean refusal.
  if (res.status >= 500) {
    const detail = `Render answered HTTP ${res.status}, so the change may or may not have applied`;
    append(dir, { step, status: 'unknown', detail });
    return { kind: 'unknown', detail };
  }
  append(dir, { step, status: 'failed', http: res.status });
  // Render's words about an export could hold its link.
  return { kind: 'failed', status: res.status, body: call.op === 'export' ? null : res.body };
}
