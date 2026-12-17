/**
 * OneCLI holds a write to Render's API and asks the host; were it a card, one click could change a production service
 * or start a job with its secrets. The host approves only a call an approved run is sending, or a restart, deploy or
 * one-off job on a resource on the operator's dev list, and denies everything else with no card.
 */
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { log } from '../../log.js';
import { isReservedAgent } from '../../reserved-secrets.js';
import { classifyRenderRequest, operationOf, WRITE_METHODS, type OpKind } from './render-request.js';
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

export const RENDER_HOST = 'api.render.com';

function isRenderWrite(request: GatewayRequest): boolean {
  return (
    WRITE_METHODS.includes(request.method.toUpperCase()) &&
    request.host.toLowerCase().replace(/:\d+$/, '') === RENDER_HOST
  );
}

/** The bootstrap guard reads the same file under the same variable; empty means no file. */
const DEV_SCOPE_FILE_ENV = 'BOOTSTRAP_DEV_SCOPE_FILE';
/** The guard's own shape for a Render id, which every dev-list entry must have. */
const RENDER_ID_RE = /^[a-z]{3}-[a-z0-9]{20}(?:-[a-z])?$/;
const DEV_OPERATIONS: ReadonlySet<OpKind> = new Set(['restart', 'deploy', 'job']);

/** The operator's dev Render resources, read fresh on each call; anything short of a valid list is an error. */
function devRenderResources(): ReadonlySet<string> | { error: string } {
  const explicit = process.env[DEV_SCOPE_FILE_ENV];
  const file =
    explicit !== undefined ? explicit : path.join(os.homedir(), 'plugins', 'bootstrap', 'dev-scope.local.json');
  if (!file) return { error: 'no dev list is configured' };
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    // eslint-disable-next-line no-catch-all/no-catch-all -- denies every unarmed write: an unreadable or unparsable dev list holds no resource
  } catch (err) {
    return { error: `the dev list cannot be read: ${(err as NodeJS.ErrnoException).code ?? 'not JSON'}` };
  }
  const ids = (raw as { render?: { resources?: unknown } } | null)?.render?.resources;
  if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id) => typeof id === 'string' && RENDER_ID_RE.test(id))) {
    return { error: 'the dev list has no valid render.resources' };
  }
  return new Set(ids as string[]);
}

/**
 * Why an unarmed write is not a dev write, or null when it is a restart, deploy or one-off job on a plain path naming a
 * resource on the dev list. A run's reserved identity never writes on this rule: only the calls its runs arm.
 */
function whyNotDev(request: GatewayRequest): string | null {
  if (isReservedAgent(request.agent.externalId ?? '')) return 'an approved-run identity sends only armed calls';
  const op = operationOf(request.method.toUpperCase(), request.path);
  if (!op || !DEV_OPERATIONS.has(op.kind)) {
    return 'an unarmed write may only restart, deploy or start a one-off job, on a dev resource';
  }
  const dev = devRenderResources();
  if ('error' in dev) return dev.error;
  return dev.has(op.id) ? null : `${op.id} is not on the dev list`;
}

function bodyText(request: GatewayRequest): string | null {
  const raw = request.rawBody;
  if (raw === undefined) return null;
  if (raw === null) return '';
  if (raw.truncated || raw.binary || raw.redacted || typeof raw.text !== 'string') return null;
  return raw.text;
}

function whyNotArmed(request: GatewayRequest): string | ArmedCall {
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
  let body: unknown;
  try {
    body = text === '' ? undefined : JSON.parse(text);
    // eslint-disable-next-line no-catch-all/no-catch-all -- denies: a body that is not JSON is no call the lane sends
  } catch {
    return 'the body is not JSON';
  }
  const allowed = classifyRenderRequest(target, { method: request.method, path: request.path, body });
  if (allowed.tier !== 'card') return `the target does not allow this call: ${allowed.denyReasons[0]}`;
  return call;
}

function remember(id: string, decision: Decision): Decision {
  const now = Date.now();
  for (const [k, v] of decided) if (now - v.at > DECISION_MEMORY_MS) decided.delete(k);
  decided.set(id, { decision, at: now });
  return decision;
}

/**
 * The decision for a held write to Render's API, or null when the request is not one. The claim depends on neither
 * the targets file nor the dev list, so a missing or broken one denies rather than posting a card. Each held request
 * keeps its first answer.
 */
export function decideRenderWrite(request: GatewayRequest): Decision | null {
  if (!isRenderWrite(request)) return null;
  const earlier = decided.get(request.id);
  if (earlier && Date.now() - earlier.at <= DECISION_MEMORY_MS) return earlier.decision;
  const at = { identity: request.agent.externalId, method: request.method, path: request.path.split('?')[0] };
  const armed = whyNotArmed(request);
  if (typeof armed !== 'string') {
    armed.used = true;
    log.info('Render write approved for an approved run', { runId: armed.runId, ...at });
    return remember(request.id, 'approve');
  }
  const dev = whyNotDev(request);
  if (dev === null) {
    log.info('Render write approved for a dev resource', at);
    return remember(request.id, 'approve');
  }
  log.warn('Render write denied at the gateway', { ...at, agent: request.agent.name, reason: `${armed}; ${dev}` });
  return remember(request.id, 'deny');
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
