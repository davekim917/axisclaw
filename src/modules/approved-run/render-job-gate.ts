/**
 * OneCLI holds a POST to a Render jobs route and asks the host; were it a card, one click could start a production job
 * with the service's secrets.
 */
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { log } from '../../log.js';
import { APPROVED_RUN_DIR, loadTarget } from './targets.js';

type Decision = 'approve' | 'deny';

/** The request as the gateway's poll carries it; `rawBody` is on the wire but not in the SDK's type. */
export interface GatewayRequest {
  id: string;
  method: string;
  host: string;
  path: string;
  agent: { id?: string; name?: string; externalId: string | null };
  rawBody?: { text: string; truncated: boolean; binary: boolean; redacted?: boolean } | null;
  /** From the `X-OneCLI-Batch` header, which the gateway strips before forwarding; the lane puts its call's nonce there. */
  batch?: { id?: unknown } | null;
}

export const NONCE_HEADER = 'X-OneCLI-Batch';

interface ArmedCall {
  runId: string;
  targetId: string;
  entrySha: string;
  onecliAgent: string;
  method: string;
  path: string;
  bodySha: string;
  used: boolean;
}

const armed = new Map<string, ArmedCall>();

/** The SDK asks again about a request whose decision it failed to submit; the gateway's own expiry is 180 s. */
const DECISION_MEMORY_MS = 5 * 60_000;
const decided = new Map<string, { decision: Decision; at: number }>();

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * Arms a call about to be sent and returns the nonce it must carry in `NONCE_HEADER`; `disarm` withdraws it. Arm
 * before the request leaves, so no approval for it comes first.
 */
export function armRenderCall(call: {
  runId: string;
  targetId: string;
  entrySha: string;
  onecliAgent: string;
  method: string;
  path: string;
  body: string | undefined;
}): { nonce: string; disarm: () => void } {
  const nonce = randomBytes(24).toString('base64url');
  const { body, ...rest } = call;
  armed.set(nonce, { ...rest, bodySha: sha256(body ?? ''), used: false });
  return { nonce, disarm: () => armed.delete(nonce) };
}

const JOBS_PATH_RE = /^\/v1\/services\/[^/]+\/jobs(?:\/.*)?$/;

/** A POST to any Render service's jobs routes, with dot segments resolved as Render's URL parser would. */
function isJobsRequest(request: GatewayRequest): boolean {
  if (request.method.toUpperCase() !== 'POST') return false;
  if (request.host.toLowerCase().replace(/:\d+$/, '') !== 'api.render.com') return false;
  try {
    return JOBS_PATH_RE.test(new URL(`https://api.render.com${request.path}`).pathname);
    // eslint-disable-next-line no-catch-all/no-catch-all -- a path no URL parser reads names no jobs route
  } catch {
    return false;
  }
}

function bodyText(request: GatewayRequest): string | null {
  const raw = request.rawBody;
  if (raw === undefined) return null;
  if (raw === null) return '';
  if (raw.truncated || raw.binary || raw.redacted || typeof raw.text !== 'string') return null;
  return raw.text;
}

function whyNot(request: GatewayRequest): string | ArmedCall {
  const identity = request.agent.externalId;
  if (!identity) return 'no agent identity';
  const text = bodyText(request);
  if (text === null) return 'the gateway did not carry the whole body';
  const nonce = request.batch?.id;
  const call = typeof nonce === 'string' ? armed.get(nonce) : undefined;
  if (
    !call ||
    call.used ||
    call.onecliAgent !== identity ||
    call.method !== request.method ||
    call.path !== request.path ||
    call.bodySha !== sha256(text)
  ) {
    return 'no approved run is sending this call';
  }
  const target = loadTarget(call.targetId);
  if ('error' in target || target.kind !== 'render' || target.mode !== 'execute') {
    return 'the target no longer runs Render writes';
  }
  if (target.entrySha !== call.entrySha) return 'the target changed since the run started';
  if (target.execute.onecliAgent !== identity) return "the identity is not the target's";
  const resource = /^\/v1\/services\/([^/]+)\/jobs$/.exec(request.path)?.[1];
  const listed = resource ? target.resources[resource] : undefined;
  if (!listed || listed.oneOffJobs === false) return 'the target does not allow jobs on this resource';
  return call;
}

function remember(id: string, decision: Decision): Decision {
  const now = Date.now();
  for (const [k, v] of decided) if (now - v.at > DECISION_MEMORY_MS) decided.delete(k);
  decided.set(id, { decision, at: now });
  return decision;
}

/**
 * The decision for a held POST to a Render service's jobs routes, or null when the request is not one. The claim does
 * not depend on the targets file, so a missing or broken entry denies rather than posting a card. Each held request
 * keeps its first answer.
 */
export function decideRenderJob(request: GatewayRequest): Decision | null {
  if (!isJobsRequest(request)) return null;
  const earlier = decided.get(request.id);
  if (earlier && Date.now() - earlier.at <= DECISION_MEMORY_MS) return earlier.decision;
  const verdict = whyNot(request);
  if (typeof verdict === 'string') {
    log.warn('Render job request denied at the gateway', {
      identity: request.agent.externalId,
      agent: request.agent.name,
      path: request.path,
      reason: verdict,
    });
    return remember(request.id, 'deny');
  }
  verdict.used = true;
  log.info('Render job request approved for an approved run', {
    runId: verdict.runId,
    identity: request.agent.externalId,
    path: request.path,
  });
  return remember(request.id, 'approve');
}

export const GATE_MARKER = 'render-job-gate.json';
let markerFailureLogged = false;

/**
 * Rewritten after each approval poll the gateway answers. The rollout guard accepts it only for the live service
 * process (same pid, kernel start time and boot, so a reused pid fails) with a poll in the last two minutes. Never
 * throws: a host that cannot write it still runs, and the guard then refuses the rollout.
 */
export function recordGateMarker(dir: string = APPROVED_RUN_DIR, procRoot = '/proc', pid = process.pid): void {
  try {
    const stat = fs.readFileSync(path.join(procRoot, 'self', 'stat'), 'utf8');
    // Field 22 (starttime), counted after the parenthesised command name, which may itself hold spaces.
    const startTicks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    const bootId = fs.readFileSync(path.join(procRoot, 'sys', 'kernel', 'random', 'boot_id'), 'utf8').trim();
    if (!/^\d+$/.test(startTicks ?? '') || !bootId) throw new Error('process identity unreadable');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, GATE_MARKER);
    const tmp = `${file}.${pid}.tmp`;
    const marker = { gate: 'render-job-gate/1', pid, startTicks, bootId, polledAt: new Date().toISOString() };
    fs.writeFileSync(tmp, JSON.stringify(marker) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
    // eslint-disable-next-line no-catch-all/no-catch-all -- the marker only feeds the rollout guard, which fails closed without it
  } catch (err) {
    if (!markerFailureLogged)
      log.error('Render job gate marker not written; the J1 rollout guard will refuse', { err });
    markerFailureLogged = true;
  }
}
