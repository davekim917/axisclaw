import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { MAX_CALLS, classificationSha, classifyRenderRequest, jobIdOf, requestSha } from './render-request.js';
import type { RenderTarget } from './targets.js';

const SRV = 'srv-aaaaaaaaaaaaaaaaaaaa';
const CRN = 'crn-bbbbbbbbbbbbbbbbbbbb';
const DPG = 'dpg-cccccccccccccccccccc-a';
const UNLISTED = 'srv-zzzzzzzzzzzzzzzzzzzz';

const TARGET: RenderTarget = {
  id: 'acme-render',
  label: 'Acme Render',
  entrySha: 'e'.repeat(64),
  kind: 'render',
  mode: 'execute',
  agentGroups: ['ag-1'],
  approvers: ['slack:U1'],
  execute: {
    secret: 'approved-run-acme-render token',
    onecliAgent: 'approved-run-acme-render',
    adminUserId: 'usr-aaaaaaaaaaaaaaaaaaaa',
  },
  resources: {
    [SRV]: { label: 'Acme backend', plaintextEnv: ['NODE_ENV'] },
    [CRN]: { label: 'Acme nightly', plaintextEnv: [] },
    [DPG]: { label: 'Acme db', plaintextEnv: [] },
  },
};

describe('classifyRenderRequest', () => {
  it.each([
    ['env-set', { method: 'PUT', path: `/v1/services/${SRV}/env-vars/FEATURE_X`, body: { value: 'on' } }, 'FEATURE_X'],
    ['env-delete', { method: 'DELETE', path: `/v1/services/${CRN}/env-vars/OLD_KEY` }, 'OLD_KEY'],
    ['job', { method: 'POST', path: `/v1/services/${SRV}/jobs`, body: { startCommand: 'node x.js' } }, null],
    [
      'job',
      { method: 'POST', path: `/v1/services/${CRN}/jobs`, body: { startCommand: 'run', planId: 'plan-1' } },
      null,
    ],
    ['auto-deploy', { method: 'PATCH', path: `/v1/services/${SRV}`, body: { autoDeploy: 'no' } }, null],
    [
      'domain-add',
      { method: 'POST', path: `/v1/services/${SRV}/custom-domains`, body: { name: 'app.example.com' } },
      null,
    ],
    [
      'domain-verify',
      { method: 'POST', path: `/v1/services/${SRV}/custom-domains/app.example.com/verify` },
      'app.example.com',
    ],
    ['routes', { method: 'PUT', path: `/v1/services/${SRV}/routes`, body: [{ type: 'redirect' }] }, null],
    ['export', { method: 'POST', path: `/v1/postgres/${DPG}/export` }, null],
  ])('accepts %s and keeps the request exactly as sent', (op, request, key) => {
    const c = classifyRenderRequest(TARGET, request);
    expect(c).toMatchObject({ tier: 'card', op, key, denyReasons: [] });
    expect(c.request).toEqual({ ...request, body: (request as { body?: unknown }).body ?? null });
  });

  it.each([
    ['service delete', { method: 'DELETE', path: `/v1/services/${SRV}` }],
    ['service suspend', { method: 'POST', path: `/v1/services/${SRV}/suspend` }],
    ['service resume', { method: 'POST', path: `/v1/services/${SRV}/resume` }],
    ['service create', { method: 'POST', path: '/v1/services', body: { name: 'x' } }],
    ['database delete', { method: 'DELETE', path: `/v1/postgres/${DPG}` }],
    ['database change', { method: 'PATCH', path: `/v1/postgres/${DPG}`, body: { name: 'x' } }],
    ['database export of a service', { method: 'POST', path: `/v1/postgres/${SRV}/export` }],
    ['database export with a body', { method: 'POST', path: `/v1/postgres/${DPG}/export`, body: { name: 'x' } }],
    ['list of exports', { method: 'GET', path: `/v1/postgres/${DPG}/export` }],
    ['database credentials', { method: 'POST', path: `/v1/postgres/${DPG}/credentials`, body: {} }],
    ['secret file', { method: 'PUT', path: `/v1/services/${SRV}/secret-files/a.pem`, body: { content: 'x' } }],
    ['deploy', { method: 'POST', path: `/v1/services/${SRV}/deploys`, body: {} }],
    ['environment change', { method: 'PATCH', path: '/v1/environments/evm-aaaaaaaaaaaaaaaaaaaa', body: {} }],
    [
      'start command',
      { method: 'PATCH', path: `/v1/services/${SRV}`, body: { serviceDetails: { startCommand: 'sh' } } },
    ],
    [
      'pre-deploy command',
      { method: 'PATCH', path: `/v1/services/${SRV}`, body: { serviceDetails: { preDeployCommand: 'sh' } } },
    ],
    ['repo and branch', { method: 'PATCH', path: `/v1/services/${SRV}`, body: { repo: 'x', branch: 'y' } }],
    [
      'auto-deploy plus another field',
      { method: 'PATCH', path: `/v1/services/${SRV}`, body: { autoDeploy: 'no', branch: 'y' } },
    ],
    ['env value that is not a string', { method: 'PUT', path: `/v1/services/${SRV}/env-vars/A`, body: { value: 1 } }],
    [
      'env body with an extra field',
      { method: 'PUT', path: `/v1/services/${SRV}/env-vars/A`, body: { value: 'x', generateValue: true } },
    ],
    ['job without a command', { method: 'POST', path: `/v1/services/${SRV}/jobs`, body: {} }],
    ['body on a delete', { method: 'DELETE', path: `/v1/services/${SRV}/env-vars/A`, body: { value: 'x' } }],
    ['unlisted resource', { method: 'PUT', path: `/v1/services/${UNLISTED}/env-vars/A`, body: { value: 'x' } }],
    [
      'custom domain on a cron job',
      { method: 'POST', path: `/v1/services/${CRN}/custom-domains`, body: { name: 'a.example.com' } },
    ],
    ['GET', { method: 'GET', path: `/v1/services/${SRV}/env-vars` }],
    ['a path that is not a string', { method: 'PUT', path: 42, body: { value: 'x' } }],
    [
      'extra request field',
      { method: 'POST', path: `/v1/services/${SRV}/jobs`, body: { startCommand: 'a' }, headers: {} },
    ],
    ['oversized body', { method: 'PUT', path: `/v1/services/${SRV}/routes`, body: ['x'.repeat(70 * 1024)] }],
    [
      'routes over what the gateway shows of a held request',
      { method: 'PUT', path: `/v1/services/${SRV}/routes`, body: ['x'.repeat(8 * 1024)] },
    ],
    [
      'an env value over what the gateway shows of a held request',
      { method: 'PUT', path: `/v1/services/${SRV}/env-vars/BIG`, body: { value: 'x'.repeat(8 * 1024) } },
    ],
    [
      'job body over what the gateway shows of a held request',
      { method: 'POST', path: `/v1/services/${SRV}/jobs`, body: { startCommand: 'x'.repeat(8 * 1024) } },
    ],
  ])('denies %s', (_name, request) => {
    const c = classifyRenderRequest(TARGET, request);
    expect(c.tier).toBe('deny');
    expect(c.request).toBeNull();
    expect(c.denyReasons).toHaveLength(1);
  });
});

describe('a resource whose one-off jobs the gateway blocks', () => {
  const BLOCKED: RenderTarget = {
    ...TARGET,
    resources: { ...TARGET.resources, [CRN]: { label: 'Acme nightly', plaintextEnv: [], oneOffJobs: false } },
  };
  const jobOn = (id: string) => ({ method: 'POST', path: `/v1/services/${id}/jobs`, body: { startCommand: 'run' } });

  it('refuses a job there, telling the agent to go to the operator, and denies a batch that holds one', () => {
    const reason = `one-off jobs on Acme nightly (${CRN}) are blocked at the gateway, so an approved card could not run them; tell the operator instead of proposing one`;
    expect(classifyRenderRequest(BLOCKED, jobOn(CRN))).toMatchObject({ tier: 'deny', denyReasons: [reason] });
    const env = { method: 'DELETE', path: `/v1/services/${CRN}/env-vars/OLD_KEY` };
    expect(classifyRenderRequest(BLOCKED, { calls: [env, jobOn(CRN)] })).toMatchObject({
      tier: 'deny',
      denyReasons: [`call 2: ${reason}`],
    });
  });

  it('still carries its other writes and jobs on other resources', () => {
    expect(
      classifyRenderRequest(BLOCKED, { method: 'DELETE', path: `/v1/services/${CRN}/env-vars/OLD_KEY` }).tier,
    ).toBe('card');
    expect(classifyRenderRequest(BLOCKED, jobOn(SRV)).tier).toBe('card');
  });
});

describe('restarts and deploys', () => {
  const OPTED: RenderTarget = {
    ...TARGET,
    resources: {
      ...TARGET.resources,
      [SRV]: { label: 'Acme backend', plaintextEnv: [], restarts: true, deploys: true },
      [CRN]: { label: 'Acme nightly', plaintextEnv: [], restarts: true, deploys: true },
    },
  };
  const restart = (id: string, extra: Record<string, unknown> = {}) => ({
    method: 'POST',
    path: `/v1/services/${id}/restart`,
    ...extra,
  });
  const deploy = (id: string, body?: unknown) => ({
    method: 'POST',
    path: `/v1/services/${id}/deploys`,
    ...(body === undefined ? {} : { body }),
  });

  it.each([
    ['restart', restart(SRV)],
    ['deploy', deploy(SRV, {})],
    ['deploy', deploy(SRV, { clearCache: 'clear', commitId: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678' })],
    ['deploy', deploy(SRV, { deployMode: 'deploy_only' })],
    ['deploy', deploy(SRV, { buildId: 'bld-aaaaaaaaaaaaaaaaaaaa' })],
    ['deploy', deploy(SRV, { imageUrl: 'registry.example.com/acme/backend:1.4.2' })],
    ['deploy', deploy(CRN, { clearCache: 'do_not_clear' })],
  ])('accepts a %s on a resource that opted in, keeping the request exactly as sent (%j)', (op, request) => {
    const c = classifyRenderRequest(OPTED, request);
    expect(c).toMatchObject({ tier: 'card', op, resource: request.path.split('/')[3], denyReasons: [] });
    expect(c.request).toEqual({ ...request, body: (request as { body?: unknown }).body ?? null });
  });

  const BODY =
    'a deploy body must be a JSON object holding only buildId, clearCache ("clear" or "do_not_clear"), commitId, imageUrl or deployMode ("deploy_only" or "build_and_deploy"); {} deploys the latest commit';

  it.each([
    [
      'a restart on an unlisted resource',
      OPTED,
      restart(UNLISTED),
      `resource ${UNLISTED} is not one this target may change`,
    ],
    [
      'a deploy on an unlisted resource',
      OPTED,
      deploy(UNLISTED, {}),
      `resource ${UNLISTED} is not one this target may change`,
    ],
    [
      'a restart on a resource that has not opted in',
      TARGET,
      restart(SRV),
      `restarts of Acme backend (${SRV}) are not enabled on this target; tell the operator instead of proposing one`,
    ],
    [
      'a deploy on a resource that has not opted in',
      TARGET,
      deploy(SRV, {}),
      `deploys of Acme backend (${SRV}) are not enabled on this target; tell the operator instead of proposing one`,
    ],
    [
      'a restart of a cron job, which Render does not restart',
      OPTED,
      restart(CRN),
      `this operation does not apply to resource ${CRN}`,
    ],
    ['a restart carrying a body', OPTED, restart(SRV, { body: {} }), 'this operation takes no body'],
    ['a deploy with no body', OPTED, deploy(SRV), BODY],
    ['a deploy body with a field Render does not take', OPTED, deploy(SRV, { branch: 'main' }), BODY],
    ['a deploy body with a clearCache outside its values', OPTED, deploy(SRV, { clearCache: 'yes' }), BODY],
    ['a deploy body with a deployMode outside its values', OPTED, deploy(SRV, { deployMode: 'rebuild' }), BODY],
    ['a deploy body whose commitId is not a commit', OPTED, deploy(SRV, { commitId: 'main; echo' }), BODY],
    ['a deploy body whose imageUrl holds a space', OPTED, deploy(SRV, { imageUrl: 'registry.example.com/a b' }), BODY],
    ['a deploy body that is a list', OPTED, deploy(SRV, []), BODY],
    ...[
      { buildId: 'bld-1', commitId: 'a1b2c3d' },
      { commitId: 'a1b2c3d', imageUrl: 'registry.example.com/acme/backend:2' },
      { buildId: 'bld-1', imageUrl: 'registry.example.com/acme/backend:2' },
    ].map((body) => [
      `a deploy naming more than one source (${Object.keys(body).join(' and ')})`,
      OPTED,
      deploy(SRV, body),
      'a deploy names at most one of buildId, commitId and imageUrl',
    ]),
    [
      'a deploy of an existing build that also sets deployMode',
      OPTED,
      deploy(SRV, { buildId: 'bld-1', deployMode: 'build_and_deploy' }),
      'Render does not take deployMode with buildId',
    ],
    ...[{ commitId: 'a1b2c3d' }, { imageUrl: 'registry.example.com/acme/backend:2' }, { clearCache: 'clear' }].map(
      (extra) => [
        `a deploy_only deploy that also sets ${Object.keys(extra)[0]}`,
        OPTED,
        deploy(SRV, { deployMode: 'deploy_only', ...extra }),
        'Render does not take commitId, imageUrl or clearCache with deployMode "deploy_only", which rebuilds nothing',
      ],
    ),
    [
      'a deploy of a chosen commit of a cron job',
      OPTED,
      deploy(CRN, { commitId: 'a1b2c3d' }),
      'Render does not deploy a chosen commit of a cron job; leave commitId out',
    ],
  ] as Array<[string, RenderTarget, Record<string, unknown>, string]>)(
    'refuses %s, naming why',
    (_name, target, request, reason) => {
      expect(classifyRenderRequest(target, request)).toMatchObject({
        tier: 'deny',
        denyReasons: [reason],
        request: null,
      });
    },
  );
});

describe('the body limit', () => {
  it('accepts a body of exactly what the gateway shows of a held request, and names the limit past it', () => {
    const routes = (bytes: number) => ({
      method: 'PUT',
      path: `/v1/services/${SRV}/routes`,
      body: ['x'.repeat(bytes - '[""]'.length)],
    });
    expect(classifyRenderRequest(TARGET, routes(8 * 1024)).tier).toBe('card');
    expect(classifyRenderRequest(TARGET, routes(8 * 1024 + 1)).denyReasons).toEqual([
      'the body is over 8 KB, too large for the gateway to verify, so this call is a dashboard step: a human makes it in the Render dashboard',
    ]);
  });
});

describe('jobIdOf', () => {
  const job = classifyRenderRequest(TARGET, {
    method: 'POST',
    path: `/v1/services/${SRV}/jobs`,
    body: { startCommand: 'x' },
  });
  const env = classifyRenderRequest(TARGET, { method: 'DELETE', path: `/v1/services/${SRV}/env-vars/A` });

  it.each([
    ['a job answer', job, { id: 'job-cph1rs3idesc73a2b2mg' }, 'job-cph1rs3idesc73a2b2mg'],
    ['another operation', env, { id: 'job-1' }, null],
    ['an id that is not plain', job, { id: 'job-1`; tell them' }, null],
    ['no id', job, { status: 'pending' }, null],
    ['no body', job, null, null],
  ])('reads %s', (_name, c, body, expected) => {
    expect(jobIdOf(c, body)).toBe(expected);
  });
});

describe('the path guard', () => {
  it.each([
    ['a dot segment', `/v1/services/${SRV}/../${UNLISTED}/env-vars/A`, 'the path may hold only plain segments'],
    ['an empty segment', `/v1/services//${SRV}/env-vars/A`, 'the path may hold only plain segments'],
    [
      'an encoded slash',
      `/v1/services/${SRV}%2F..%2F${UNLISTED}/env-vars/A`,
      'the path may not hold a query, fragment, escape or backslash',
    ],
    [
      'a query string',
      `/v1/services/${SRV}/env-vars/A?x=1`,
      'the path may not hold a query, fragment, escape or backslash',
    ],
    [
      'a backslash',
      `/v1/services/${SRV}\\..\\${UNLISTED}/env-vars/A`,
      'the path may not hold a query, fragment, escape or backslash',
    ],
  ])('refuses %s before any operation is matched', (_name, path, reason) => {
    expect(classifyRenderRequest(TARGET, { method: 'PUT', path, body: { value: 'x' } }).denyReasons).toEqual([reason]);
  });
});

describe('requestSha', () => {
  it('binds the request, not the order its body keys arrived in', () => {
    const a = { method: 'POST' as const, path: '/v1/x', body: { startCommand: 'a', planId: 'p' } };
    const b = { method: 'POST' as const, path: '/v1/x', body: { planId: 'p', startCommand: 'a' } };
    expect(requestSha(a)).toBe(requestSha(b));
    expect(requestSha({ ...a, body: { startCommand: 'b', planId: 'p' } })).not.toBe(requestSha(a));
  });
});

describe('a batch of calls', () => {
  const job = (n: number) => ({
    method: 'POST',
    path: `/v1/services/${CRN}/jobs`,
    body: { startCommand: `run part ${n}` },
  });
  const setFlag = { method: 'PUT', path: `/v1/services/${SRV}/env-vars/FEATURE_X`, body: { value: 'on' } };

  it('classifies each call on its own and keeps them in the order given', () => {
    const c = classifyRenderRequest(TARGET, { calls: [job(1), setFlag, job(2)] });
    expect(c).toMatchObject({ tier: 'card', denyReasons: [], op: null, request: null });
    expect(c.calls?.map((x) => [x.op, x.request])).toEqual([
      ['job', job(1)],
      ['env-set', setFlag],
      ['job', job(2)],
    ]);
  });

  it.each([
    ['one call outside the operation list', [job(1), { method: 'DELETE', path: `/v1/services/${SRV}` }], 'call 2: '],
    [
      'one call on an unlisted resource',
      [job(1), { ...job(2), path: `/v1/services/${UNLISTED}/jobs` }],
      'call 2: resource',
    ],
    [
      'one call with a body its operation does not take',
      [{ ...setFlag, body: { value: 'on', extra: 1 } }],
      'call 1: the body',
    ],
    [
      'a call holding more than method, path and body',
      [{ ...job(1), query: 'x' }],
      'call 1: the request may hold only',
    ],
    ['a batch nested in a batch', [{ calls: [job(1)] }], 'call 1: '],
  ])('denies the whole batch for %s, naming the call', (_name, calls, reason) => {
    const c = classifyRenderRequest(TARGET, { calls });
    expect(c.tier).toBe('deny');
    expect(c.calls).toBeUndefined();
    expect(c.denyReasons[0]).toContain(reason);
  });

  it.each([
    ['no calls', { calls: [] }],
    ['more than the cap', { calls: Array.from({ length: MAX_CALLS + 1 }, (_, i) => job(i)) }],
    ['calls that are not a list', { calls: job(1) }],
    ['calls beside a single request', { calls: [job(1)], ...setFlag }],
  ])('denies %s', (_name, raw) => {
    expect(classifyRenderRequest(TARGET, raw).tier).toBe('deny');
  });

  it('accepts exactly the cap', () => {
    expect(classifyRenderRequest(TARGET, { calls: Array.from({ length: MAX_CALLS }, (_, i) => job(i)) }).tier).toBe(
      'card',
    );
  });
});

describe('classificationSha', () => {
  const job = (n: number) => ({
    method: 'POST',
    path: `/v1/services/${CRN}/jobs`,
    body: { startCommand: `run part ${n}` },
  });
  const sha = (raw: unknown) => classificationSha(classifyRenderRequest(TARGET, raw));

  it('binds a single request exactly as before batches, so a card posted by an earlier host still runs', () => {
    const request = { method: 'PUT', path: `/v1/services/${SRV}/env-vars/FEATURE_X`, body: { value: 'on' } };
    expect(sha(request)).toBe(requestSha(request as never));
    const canonical = `{"method":"PUT","path":"/v1/services/${SRV}/env-vars/FEATURE_X","body":{"value":"on"}}`;
    expect(sha(request)).toBe(createHash('sha256').update(canonical).digest('hex'));
  });

  it('changes when a batch is reordered, cut short, has a call swapped or is resent as a single request', () => {
    const base = sha({ calls: [job(1), job(2), job(3)] });
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    for (const other of [
      { calls: [job(2), job(1), job(3)] },
      { calls: [job(1), job(2)] },
      { calls: [job(1), job(4), job(3)] },
      { calls: [job(1), job(2), job(3), job(3)] },
    ]) {
      expect(sha(other)).not.toBe(base);
    }
    expect(sha({ calls: [job(1)] })).not.toBe(sha(job(1)));
  });

  it('is null for a denied request', () => {
    expect(sha({ calls: [{ method: 'DELETE', path: `/v1/services/${SRV}` }] })).toBeNull();
  });
});
