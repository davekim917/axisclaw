/**
 * The Render request an agent proposes, judged in-tree: Render has no classifier to pin, so this table is the whole
 * policy. A request is accepted only as one of the operations below, against a resource the target lists, with a
 * body of exactly the shape that operation allows. Everything else is denied and nothing is shown. A batch is an
 * ordered list of such requests under one card; one call that fails these checks denies the whole batch.
 */
import { createHash } from 'node:crypto';

import { ENV_KEY_RE, type RenderResource, type RenderTarget } from './targets.js';

type RenderMethod = 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface RenderRequest {
  method: RenderMethod;
  path: string;
  body: unknown;
}

export type OpKind =
  | 'env-set'
  | 'env-delete'
  | 'job'
  | 'restart'
  | 'deploy'
  | 'auto-deploy'
  | 'domain-add'
  | 'domain-verify'
  | 'routes'
  | 'export';

export interface RenderClassification {
  tier: 'card' | 'deny';
  denyReasons: string[];
  /** Why a person decides it; empty when it runs without a card. Set by the host before the guard reads it. */
  asks?: string[];
  op: OpKind | null;
  /** The resource the request names, and the env key or domain when the operation has one. */
  resource: string | null;
  key: string | null;
  /** The request exactly as it will be sent; its sha256 binds the card. */
  request: RenderRequest | null;
  /** A batch: each call classified on its own, in the order they are sent. The fields above are then null. */
  calls?: RenderClassification[];
}

export const MAX_CALLS = 20;

/** OneCLI's held request carries at most 8 KiB of its body, and the gateway gate approves a call by matching all of it. */
const MAX_BODY_BYTES = 8 * 1024;
const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
/** A database's exports: `POST` starts one, and `GET` lists them, each with a link that downloads it. */
export const EXPORT_LIST_RE = /^\/v1\/postgres\/([^/?]+)\/export\/?(?:\?|$)/;
export const WRITE_METHODS: readonly string[] = ['POST', 'PUT', 'PATCH', 'DELETE'];
/** Characters a path segment may hold; nothing that could re-route the request once a URL parser reads it. */
const SEGMENT_RE = /^[A-Za-z0-9_.-]+$/;

interface OpSpec {
  kind: OpKind;
  method: RenderMethod;
  /** `{id}` is a listed resource, `{key}` an env key, `{domain}` a domain name; other segments are literal. */
  template: string[];
  resourcePrefixes: string[];
  /** Why the listed resource refuses this operation, or null when it allows it. */
  refusedOn?: (resource: RenderResource, id: string) => string | null;
  body: (body: unknown, id: string) => string | null;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function exactKeys(v: unknown, required: string[], optional: string[] = []): v is Record<string, unknown> {
  if (!isPlainObject(v)) return false;
  const keys = Object.keys(v);
  return required.every((k) => k in v) && keys.every((k) => required.includes(k) || optional.includes(k));
}

/** Whether Render runs this operation on this kind of resource at all, whatever the resource enables. */
export function appliesTo(kind: OpKind, id: string): boolean {
  return OPS.some((op) => op.kind === kind && op.resourcePrefixes.some((p) => id.startsWith(`${p}-`)));
}

const noBody = (b: unknown) => (b === undefined || b === null ? null : 'this operation takes no body');

const notEnabled = (what: string, resource: RenderResource, id: string) =>
  `${what} of ${resource.label} (${id}) are not enabled on this target; tell the operator instead of proposing one`;

/** Render's create-deploy fields; an id or URL is held to characters a card shows as written. */
const DEPLOY_FIELDS: Record<string, (v: unknown) => boolean> = {
  buildId: (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v),
  clearCache: (v) => v === 'clear' || v === 'do_not_clear',
  commitId: (v) => typeof v === 'string' && /^[0-9a-fA-F]{7,64}$/.test(v),
  imageUrl: (v) => typeof v === 'string' && /^[A-Za-z0-9._/:@-]{1,512}$/.test(v),
  deployMode: (v) => v === 'deploy_only' || v === 'build_and_deploy',
};

/** Render refuses these after approval, which would stop a batch after the calls before it ran. */
function deployBodyProblem(b: unknown, id: string): string | null {
  if (!exactKeys(b, [], Object.keys(DEPLOY_FIELDS)) || !Object.entries(b).every(([k, v]) => DEPLOY_FIELDS[k](v))) {
    return 'a deploy body must be a JSON object holding only buildId, clearCache ("clear" or "do_not_clear"), commitId, imageUrl or deployMode ("deploy_only" or "build_and_deploy"); {} deploys the latest commit';
  }
  if (['buildId', 'commitId', 'imageUrl'].filter((k) => k in b).length > 1) {
    return 'a deploy names at most one of buildId, commitId and imageUrl';
  }
  if ('buildId' in b && 'deployMode' in b) return 'Render does not take deployMode with buildId';
  if (b.deployMode === 'deploy_only' && ['commitId', 'imageUrl', 'clearCache'].some((k) => k in b)) {
    return 'Render does not take commitId, imageUrl or clearCache with deployMode "deploy_only", which rebuilds nothing';
  }
  if ('commitId' in b && id.startsWith('crn-')) {
    return 'Render does not deploy a chosen commit of a cron job; leave commitId out';
  }
  return null;
}

const OPS: OpSpec[] = [
  {
    kind: 'env-set',
    method: 'PUT',
    template: ['v1', 'services', '{id}', 'env-vars', '{key}'],
    resourcePrefixes: ['srv', 'crn'],
    body: (b) =>
      exactKeys(b, ['value']) && typeof b.value === 'string' ? null : 'the body must be exactly {"value": "<string>"}',
  },
  {
    kind: 'env-delete',
    method: 'DELETE',
    template: ['v1', 'services', '{id}', 'env-vars', '{key}'],
    resourcePrefixes: ['srv', 'crn'],
    body: noBody,
  },
  {
    kind: 'job',
    method: 'POST',
    template: ['v1', 'services', '{id}', 'jobs'],
    resourcePrefixes: ['srv', 'crn'],
    refusedOn: (r, id) =>
      r.oneOffJobs === false
        ? `one-off jobs on ${r.label} (${id}) are blocked at the gateway, so an approved card could not run them; tell the operator instead of proposing one`
        : null,
    body: (b) =>
      exactKeys(b, ['startCommand'], ['planId']) &&
      typeof b.startCommand === 'string' &&
      b.startCommand.trim() !== '' &&
      (b.planId === undefined || typeof b.planId === 'string')
        ? null
        : 'the body must be {"startCommand": "<command>"} with an optional "planId"',
  },
  {
    kind: 'restart',
    method: 'POST',
    template: ['v1', 'services', '{id}', 'restart'],
    resourcePrefixes: ['srv'],
    refusedOn: (r, id) => (r.restarts === true ? null : notEnabled('restarts', r, id)),
    body: noBody,
  },
  {
    kind: 'deploy',
    method: 'POST',
    template: ['v1', 'services', '{id}', 'deploys'],
    resourcePrefixes: ['srv', 'crn'],
    refusedOn: (r, id) => (r.deploys === true ? null : notEnabled('deploys', r, id)),
    body: deployBodyProblem,
  },
  {
    kind: 'auto-deploy',
    method: 'PATCH',
    template: ['v1', 'services', '{id}'],
    resourcePrefixes: ['srv', 'crn'],
    body: (b) =>
      exactKeys(b, ['autoDeploy']) && (b.autoDeploy === 'yes' || b.autoDeploy === 'no')
        ? null
        : 'a service change may only set {"autoDeploy": "yes" | "no"}; any other setting is a dashboard step',
  },
  {
    kind: 'domain-add',
    method: 'POST',
    template: ['v1', 'services', '{id}', 'custom-domains'],
    resourcePrefixes: ['srv'],
    body: (b) =>
      exactKeys(b, ['name']) && typeof b.name === 'string' && DOMAIN_RE.test(b.name)
        ? null
        : 'the body must be exactly {"name": "<domain>"}',
  },
  {
    kind: 'domain-verify',
    method: 'POST',
    template: ['v1', 'services', '{id}', 'custom-domains', '{domain}', 'verify'],
    resourcePrefixes: ['srv'],
    body: noBody,
  },
  {
    kind: 'routes',
    method: 'PUT',
    template: ['v1', 'services', '{id}', 'routes'],
    resourcePrefixes: ['srv'],
    body: (b) => (Array.isArray(b) || isPlainObject(b) ? null : 'the body must be a JSON array or object of routes'),
  },
  {
    kind: 'export',
    method: 'POST',
    template: ['v1', 'postgres', '{id}', 'export'],
    resourcePrefixes: ['dpg'],
    body: noBody,
  },
];

function deny(reason: string): RenderClassification {
  return { tier: 'deny', denyReasons: [reason], op: null, resource: null, key: null, request: null };
}

interface TemplateMatch {
  id: string;
  key: string | null;
  domain: string | null;
}

function matchTemplate(template: string[], segments: string[]): TemplateMatch | null {
  if (template.length !== segments.length) return null;
  let id: string | null = null;
  let key: string | null = null;
  let domain: string | null = null;
  for (const [i, part] of template.entries()) {
    const seg = segments[i];
    if (part === '{id}') id = seg;
    else if (part === '{key}') {
      if (!ENV_KEY_RE.test(seg)) return null;
      key = seg;
    } else if (part === '{domain}') {
      if (!DOMAIN_RE.test(seg)) return null;
      domain = seg;
    } else if (part !== seg) return null;
  }
  return id ? { id, key, domain } : null;
}

export function classifyRenderRequest(target: RenderTarget, raw: unknown): RenderClassification {
  if (isPlainObject(raw) && 'calls' in raw) return classifyBatch(target, raw);
  return classifyCall(target, raw);
}

function classifyBatch(target: RenderTarget, raw: Record<string, unknown>): RenderClassification {
  if (!exactKeys(raw, ['calls'])) return deny('a batch may hold only calls');
  const list = raw.calls;
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_CALLS) {
    return deny(`calls must be a list of 1 to ${MAX_CALLS} requests`);
  }
  const calls = list.map((call) => classifyCall(target, call));
  const denyReasons = calls.flatMap((c, i) => c.denyReasons.map((r) => `call ${i + 1}: ${r}`));
  if (denyReasons.length) return { ...deny(denyReasons[0]), denyReasons };
  return { tier: 'card', denyReasons: [], op: null, resource: null, key: null, request: null, calls };
}

/** Why a path is not one every URL parser reads as written, or null when it is: plain segments, nothing to resolve. */
export function plainPathProblem(path: string): string | null {
  if (!path.startsWith('/') || path.length > 512) return 'the path is invalid';
  if (/[?#%\\]/.test(path)) return 'the path may not hold a query, fragment, escape or backslash';
  if (
    path
      .slice(1)
      .split('/')
      .some((s) => !SEGMENT_RE.test(s) || s === '.' || s === '..')
  ) {
    return 'the path may hold only plain segments';
  }
  return null;
}

/** The first operation whose method and path template a call matches, with what the template names. */
function firstOperation(method: unknown, segments: string[]): { op: OpSpec; m: TemplateMatch } | null {
  for (const op of OPS) {
    if (op.method !== method) continue;
    const m = matchTemplate(op.template, segments);
    if (m) return { op, m };
  }
  return null;
}

/**
 * The operation a write is by its method and path alone, and the resource it names, whatever any target allows; null
 * for a path that is not plain or matches no operation that applies to that kind of resource.
 */
export function operationOf(method: string, path: string): { kind: OpKind; id: string } | null {
  if (plainPathProblem(path)) return null;
  const found = firstOperation(method, path.slice(1).split('/'));
  return found && appliesTo(found.op.kind, found.m.id) ? { kind: found.op.kind, id: found.m.id } : null;
}

function classifyCall(target: RenderTarget, raw: unknown): RenderClassification {
  if (!isPlainObject(raw)) return deny('the request must be an object with method, path and body');
  if (!exactKeys(raw, ['method', 'path'], ['body'])) return deny('the request may hold only method, path and body');
  const { method, path, body } = raw;
  if (typeof method !== 'string' || !WRITE_METHODS.includes(method)) {
    return deny('the method must be POST, PUT, PATCH or DELETE');
  }
  if (typeof path !== 'string') return deny('the path is invalid');
  const pathProblem = plainPathProblem(path);
  if (pathProblem) return deny(pathProblem);
  const segments = path.slice(1).split('/');
  const bodyBytes = body === undefined ? 0 : Buffer.byteLength(JSON.stringify(body), 'utf8');
  if (bodyBytes > MAX_BODY_BYTES)
    return deny(
      `the body is over ${MAX_BODY_BYTES / 1024} KB, too large for the gateway to verify, so this call is a dashboard step: a human makes it in the Render dashboard`,
    );
  const found = firstOperation(method, segments);
  if (!found) {
    return deny(`${method} ${path} is not an operation this lane runs; it stays a human step in the Render dashboard`);
  }
  const { op, m } = found;
  if (!target.resources[m.id]) return deny(`resource ${m.id} is not one this target may change`);
  if (!appliesTo(op.kind, m.id)) return deny(`this operation does not apply to resource ${m.id}`);
  const refused = op.refusedOn?.(target.resources[m.id], m.id);
  if (refused) return deny(refused);
  const bodyProblem = op.body(body, m.id);
  if (bodyProblem) return deny(bodyProblem);
  return {
    tier: 'card',
    denyReasons: [],
    op: op.kind,
    resource: m.id,
    key: m.key ?? m.domain,
    request: { method: op.method, path, body: body ?? null },
  };
}

/** The bytes the card binds: key order fixed, so the same request always hashes the same. */
function canonicalRequest(request: RenderRequest): string {
  const sortKeys = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sortKeys)
      : isPlainObject(v)
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, sortKeys(v[k])]),
          )
        : v;
  return JSON.stringify({ method: request.method, path: request.path, body: sortKeys(request.body) });
}

export function requestSha(request: RenderRequest): string {
  return createHash('sha256').update(canonicalRequest(request)).digest('hex');
}

/** What the card binds: one request's sha256, or for a batch the sha256 of every call in order; null when denied. */
export function classificationSha(c: RenderClassification): string | null {
  if (c.calls) {
    const parts = c.calls.map((call) => (call.request ? canonicalRequest(call.request) : null));
    if (parts.includes(null)) return null;
    return createHash('sha256')
      .update(JSON.stringify(['batch', ...parts]))
      .digest('hex');
  }
  return c.request ? requestSha(c.request) : null;
}

const JOB_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** The id of the job a one-off job call started, from Render's answer; null for any other call or answer. */
export function jobIdOf(c: RenderClassification, body: unknown): string | null {
  if (c.op !== 'job' || !isPlainObject(body)) return null;
  return typeof body.id === 'string' && JOB_ID_RE.test(body.id) ? body.id : null;
}

/** The calls a classification sends, in order: a single request is a batch of one. */
export function callsOf(c: RenderClassification): RenderClassification[] {
  return c.calls ?? [c];
}
