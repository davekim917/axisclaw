import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { QUESTION_MAX } from './card.js';
import { oldRoutes, renderCardQuestion, renderResponseForAgent, renderRunReport } from './render-card.js';
import { maskValue, requestRef } from './render-mask.js';
import { MAX_CALLS, classifyRenderRequest } from './render-request.js';
import type { RenderTarget } from './targets.js';

const SRV = 'srv-aaaaaaaaaaaaaaaaaaaa';
const KEY = Buffer.alloc(32, 3);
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
  resources: { [SRV]: { label: 'Acme backend', plaintextEnv: ['NODE_ENV'], restarts: true, deploys: true } },
};

function question(request: Record<string, unknown>): string {
  return renderCardQuestion(TARGET, classifyRenderRequest(TARGET, request), 'a'.repeat(64), ['Alice'], KEY);
}

describe('renderCardQuestion', () => {
  it('refuses to describe a request whose operation is missing, so no card is posted without its plain sentence', () => {
    const c = classifyRenderRequest(TARGET, { method: 'DELETE', path: `/v1/services/${SRV}/env-vars/OLD` });
    expect(() => renderCardQuestion(TARGET, { ...c, op: null }, 'a'.repeat(64), ['Alice'], KEY)).toThrow(
      'the request has no operation to describe',
    );
  });

  it.each([
    [{ method: 'DELETE', path: `/v1/services/${SRV}/env-vars/OLD` }, 'Deletes env var `OLD` from **Acme backend**'],
    [
      { method: 'POST', path: `/v1/services/${SRV}/jobs`, body: { startCommand: 'node reindex.js' } },
      'Runs a one-off job on **Acme backend**',
    ],
    [{ method: 'PATCH', path: `/v1/services/${SRV}`, body: { autoDeploy: 'yes' } }, 'Turns auto-deploy on for **Acme'],
    [{ method: 'PATCH', path: `/v1/services/${SRV}`, body: { autoDeploy: 'no' } }, 'Turns auto-deploy off for **Acme'],
    [
      { method: 'POST', path: `/v1/services/${SRV}/custom-domains`, body: { name: 'app.example.com' } },
      'Adds custom domain `app.example.com` to **Acme backend**',
    ],
    [
      { method: 'POST', path: `/v1/services/${SRV}/custom-domains/app.example.com/verify` },
      'Asks Render to verify custom domain `app.example.com`',
    ],
    [{ method: 'PUT', path: `/v1/services/${SRV}/routes`, body: [] }, 'Replaces the redirect and rewrite routes'],
    [
      { method: 'POST', path: `/v1/services/${SRV}/restart` },
      'Restarts **Acme backend** (`' +
        SRV +
        '`) with the commit and env var values its running instance has: env vars changed since its last deploy stay unapplied, which takes a deploy. Work in flight on its instances can be cut off.',
    ],
    [
      { method: 'POST', path: `/v1/services/${SRV}/deploys`, body: {} },
      'Deploys the latest commit on its connected branch (or its configured image) to **Acme backend** (`' +
        SRV +
        '`), replacing what runs now; undoing it means deploying the earlier version again.',
    ],
    [
      { method: 'POST', path: `/v1/services/${SRV}/deploys`, body: { commitId: 'a1b2c3d', clearCache: 'clear' } },
      'Deploys commit `a1b2c3d` to **Acme backend** (`' +
        SRV +
        '`), clearing the build cache first, replacing what runs now; undoing it means deploying the earlier version again.',
    ],
    [
      { method: 'POST', path: `/v1/services/${SRV}/deploys`, body: { deployMode: 'deploy_only' } },
      'Deploys its last successful build again, without rebuilding, to **Acme backend**',
    ],
    [
      { method: 'POST', path: `/v1/services/${SRV}/deploys`, body: { buildId: 'bld-1' } },
      'Deploys the existing build `bld-1` to **Acme backend**',
    ],
    [
      {
        method: 'POST',
        path: `/v1/services/${SRV}/deploys`,
        body: { imageUrl: 'registry.example.com/acme/backend:1.4.2' },
      },
      'Deploys image `registry.example.com/acme/backend:1.4.2` to **Acme backend**',
    ],
  ])('opens with what the request changes, and shows it verbatim (%j)', (request, sentence) => {
    const q = question(request);
    expect(q.startsWith(sentence)).toBe(true);
    expect(q).toContain(`${request.method as string} ${request.path as string}`);
  });

  it("shows a deploy's body in full, since it names what goes live", () => {
    const q = question({
      method: 'POST',
      path: `/v1/services/${SRV}/deploys`,
      body: { commitId: 'a1b2c3d', clearCache: 'clear' },
    });
    expect(q).toContain('"commitId": "a1b2c3d"');
    expect(q).toContain('"clearCache": "clear"');
  });

  it("shows a job's command in full, since the approver is approving exactly that command", () => {
    expect(
      question({ method: 'POST', path: `/v1/services/${SRV}/jobs`, body: { startCommand: 'node reindex.js' } }),
    ).toContain('"startCommand": "node reindex.js"');
  });

  it('shows a listed key in plaintext and masks any other', () => {
    expect(
      question({ method: 'PUT', path: `/v1/services/${SRV}/env-vars/NODE_ENV`, body: { value: 'production' } }),
    ).toContain('"value": "production"');
    const secret = question({
      method: 'PUT',
      path: `/v1/services/${SRV}/env-vars/JWT_SECRET`,
      body: { value: 'hunter2' },
    });
    expect(secret).toContain(maskValue('hunter2', KEY));
    expect(secret).not.toContain('hunter2"');
  });

  it('refuses a request it could not show as written', () => {
    expect(() =>
      question({ method: 'POST', path: `/v1/services/${SRV}/jobs`, body: { startCommand: 'echo ```' } }),
    ).toThrow(/cannot show as written/);
  });
});

describe('renderRunReport', () => {
  const c = classifyRenderRequest(TARGET, { method: 'DELETE', path: `/v1/services/${SRV}/env-vars/OLD` });
  const SHA = 'a'.repeat(64);
  const head = `Approved by Alice. Acme Render run \`r-1\` (request \`${requestRef(SHA, KEY)}\`), \`DELETE /v1/services/${SRV}/env-vars/OLD\``;

  it.each([
    [
      { kind: 'refused' as const, detail: 'the token belongs to usr-x' },
      `${head}: nothing was sent. the token belongs to usr-x`,
    ],
    [{ kind: 'ok' as const, status: 204, body: null }, `${head}: done (HTTP 204).`],
    [
      { kind: 'failed' as const, status: 404, body: {} },
      `${head}: Render refused it (HTTP 404); nothing changed. A retry is a new proposal.`,
    ],
    [
      { kind: 'unknown' as const, detail: 'no answer from Render: timeout' },
      `${head}: outcome unknown (no answer from Render: timeout). Check the resource in the Render dashboard before proposing it again.`,
    ],
  ])('says what happened (%j)', (result, text) => {
    expect(renderRunReport(TARGET, 'r-1', SHA, 'Alice', c, result, KEY)).toBe(text);
  });

  it('says a deploy Render accepted has started, not that it is done, alone or in a batch', () => {
    const deploy = { method: 'POST', path: `/v1/services/${SRV}/deploys`, body: {} };
    const one = classifyRenderRequest(TARGET, deploy);
    expect(renderRunReport(TARGET, 'r-1', SHA, 'Alice', one, { kind: 'ok', status: 202, body: null }, KEY)).toBe(
      `Approved by Alice. Acme Render run \`r-1\` (request \`${requestRef(SHA, KEY)}\`), \`POST /v1/services/${SRV}/deploys\`: deploy started (HTTP 202); it builds and goes live, or fails, in Render.`,
    );
    const batch = classifyRenderRequest(TARGET, { calls: [deploy] });
    const result = { kind: 'batch' as const, results: [{ kind: 'ok' as const, status: 201, body: {} }], total: 1 };
    expect(renderRunReport(TARGET, 'r-1', SHA, 'Alice', batch, result, KEY)).toContain(
      `✓ 1. \`POST /v1/services/${SRV}/deploys\`: deploy started (HTTP 201)`,
    );
  });
});

describe('requestRef', () => {
  it("is keyed, so the card never shows a digest of the request's secret value that a guess could be checked against", () => {
    const sha = createHash('sha256').update('anything').digest('hex');
    const ref = requestRef(sha, KEY);
    expect(ref).toMatch(/^[0-9a-f]{12}$/);
    expect(ref).not.toBe(sha.slice(0, 12));
    expect(requestRef(sha, KEY)).toBe(ref);
    expect(requestRef(sha, Buffer.alloc(32, 9))).not.toBe(ref);
  });
});

describe('renderResponseForAgent', () => {
  it('masks a secret value Render echoes back, and adds nothing when there was no answer', () => {
    const c = classifyRenderRequest(TARGET, {
      method: 'PUT',
      path: `/v1/services/${SRV}/env-vars/JWT_SECRET`,
      body: { value: 'hunter2' },
    });
    const text = renderResponseForAgent(
      TARGET,
      c,
      { kind: 'ok', status: 200, body: { key: 'JWT_SECRET', value: 'hunter2' } },
      KEY,
    );
    expect(text).toContain(maskValue('hunter2', KEY));
    expect(text).not.toContain('"hunter2"');
    expect(renderResponseForAgent(TARGET, c, { kind: 'unknown', detail: 'x' }, KEY)).toBe('');
  });
});

describe('a batch card', () => {
  const CRN = SRV;
  const job = (from: string) => ({
    method: 'POST',
    path: `/v1/services/${CRN}/jobs`,
    body: {
      startCommand: `/app/widget-sync/worker/run-task.sh forecast-backfillx acmeclient ${from} 2026-03-01 2026-04-01`,
      planId: 'plan-xyz-001',
    },
  });
  const ask = (calls: unknown[]) =>
    renderCardQuestion(TARGET, classifyRenderRequest(TARGET, { calls }), 'a'.repeat(64), ['Alice'], KEY);

  it('shows every call verbatim and numbered, says a shared sentence once, and that calls go back to back', () => {
    const calls = ['2025-11-01', '2026-02-01', '2026-05-01', '2026-08-01'].map(job);
    const q = ask(calls);
    for (const [i, call] of calls.entries()) {
      expect(q).toContain(`${i + 1}. POST ${call.path}`);
      expect(q).toContain(call.body.startCommand);
    }
    expect(q.split('Runs a one-off job on **Acme backend**')).toHaveLength(2);
    expect(q).toContain('4 calls · on approval: the host sends them once each, in this order');
    expect(q).toContain('without waiting for a job or deploy one starts to finish');
    expect(q).toContain('it stops at the first call Render refuses or does not answer');
  });

  it('fits four production back-test jobs on one Discord-sized card', () => {
    expect(ask(['2025-11-01', '2026-02-01', '2026-05-01', '2026-08-01'].map(job)).length).toBeLessThanOrEqual(
      QUESTION_MAX,
    );
  });
  it('masks each env value by its own key, and gives each masked value its own warning', () => {
    const q = ask([
      { method: 'PUT', path: `/v1/services/${SRV}/env-vars/NODE_ENV`, body: { value: 'production' } },
      { method: 'PUT', path: `/v1/services/${SRV}/env-vars/JWT_SECRET`, body: { value: 'hunter2' } },
    ]);
    expect(q).toContain('"value": "production"');
    expect(q).toContain(maskValue('hunter2', KEY));
    expect(q).not.toContain('hunter2"');
    expect(q).toContain(
      `Sets env var \`JWT_SECRET\` on **Acme backend** (\`${SRV}\`). The old value is not kept; undoing this means setting it again. The card masks`,
    );
    expect(q.split('The card masks')).toHaveLength(2);
  });

  it('hides the password of a key=value login on a key shown in plaintext, alone and in a batch', () => {
    const value = 'host=db user=app password=hunter2';
    const set = { method: 'PUT', path: `/v1/services/${SRV}/env-vars/NODE_ENV`, body: { value } };
    const alone = renderCardQuestion(TARGET, classifyRenderRequest(TARGET, set), 'a'.repeat(64), ['Alice'], KEY);
    for (const q of [alone, ask([set, job('2026-02-01')])]) {
      expect(q).toContain(maskValue(value, KEY));
      expect(q).not.toContain('hunter2');
    }
  });

  it('refuses, never truncates, a batch too long for the card', () => {
    expect(() => ask(Array.from({ length: MAX_CALLS }, (_, i) => job(`2026-01-${i}`)))).toThrow(
      'the calls are too long to show in full on one card; send fewer calls per request',
    );
  });

  it('refuses a batch holding a call it could not show as written', () => {
    expect(() =>
      ask([
        job('2026-01-01'),
        { method: 'POST', path: `/v1/services/${SRV}/jobs`, body: { startCommand: 'echo ```' } },
      ]),
    ).toThrow(/cannot show as written/);
  });
});

describe('a batch report', () => {
  const calls = [
    { method: 'DELETE', path: `/v1/services/${SRV}/env-vars/A` },
    { method: 'DELETE', path: `/v1/services/${SRV}/env-vars/B` },
    { method: 'DELETE', path: `/v1/services/${SRV}/env-vars/C` },
  ];
  const c = classifyRenderRequest(TARGET, { calls });
  const SHA = 'a'.repeat(64);
  const head = `Approved by Alice. Acme Render run \`r-1\` (request \`${requestRef(SHA, KEY)}\`), 3 calls`;
  const line = (n: number, letter: string) => `${n}. \`DELETE /v1/services/${SRV}/env-vars/${letter}\``;

  it.each([
    [
      { kind: 'refused' as const, detail: 'the token belongs to usr-x' },
      `${head}: nothing was sent. the token belongs to usr-x`,
    ],
    [
      {
        kind: 'batch' as const,
        total: 3,
        results: [1, 2, 3].map(() => ({ kind: 'ok' as const, status: 204, body: null })),
      },
      `${head}: all 3 calls done.\n✓ ${line(1, 'A')}: done (HTTP 204)\n✓ ${line(2, 'B')}: done (HTTP 204)\n✓ ${line(3, 'C')}: done (HTTP 204)`,
    ],
    [
      {
        kind: 'batch' as const,
        total: 3,
        results: [
          { kind: 'ok' as const, status: 204, body: null },
          { kind: 'failed' as const, status: 404, body: {} },
        ],
      },
      `${head}: 1 of 3 calls done.\n✓ ${line(1, 'A')}: done (HTTP 204)\n✗ ${line(2, 'B')}: Render refused it (HTTP 404); nothing changed\n· ${line(3, 'C')}: not sent\nNothing after call 2 was sent; a retry is a new proposal for calls 3–3.`,
    ],
    [
      {
        kind: 'batch' as const,
        total: 3,
        results: [{ kind: 'unknown' as const, detail: 'no answer from Render: timeout' }],
      },
      `${head}: 0 of 3 calls done.\n? ${line(1, 'A')}: outcome unknown (no answer from Render: timeout)\n· ${line(2, 'B')}: not sent\n· ${line(3, 'C')}: not sent\nCheck the resource in the Render dashboard before proposing call 1 again.\nNothing after call 1 was sent; a retry is a new proposal for calls 2–3.`,
    ],
  ])('says which calls landed, which is unknown and which were never sent (%#)', (result, text) => {
    expect(renderRunReport(TARGET, 'r-1', SHA, 'Alice', c, result, KEY)).toBe(text);
  });

  it('opens with "No approval needed" when nobody was asked, and says what each setting held', () => {
    const set = { method: 'PUT', path: `/v1/services/${SRV}/env-vars/NODE_ENV`, body: { value: 'test' } };
    const done = { kind: 'ok' as const, status: 200, body: {}, was: 'production' };
    const one = renderRunReport(TARGET, 'r-1', SHA, null, classifyRenderRequest(TARGET, set), done, KEY);
    expect(one).toMatch(/^No approval needed\. Acme Render run `r-1`/);
    expect(one).toContain('`NODE_ENV` was `production`.');
    const two = renderRunReport(
      TARGET,
      'r-1',
      SHA,
      null,
      classifyRenderRequest(TARGET, { calls: [set, set] }),
      {
        kind: 'batch',
        total: 2,
        results: [
          { ...done, was: null },
          { kind: 'failed', status: 422, body: {} },
        ],
      },
      KEY,
    );
    expect(two).toContain('`NODE_ENV` was not set before.');
    expect(two).not.toContain('was `production`');
  });

  it('gives the agent the old routes only of a call that was sent', () => {
    const routes = { method: 'PUT', path: `/v1/services/${SRV}/routes`, body: [] };
    const c = classifyRenderRequest(TARGET, { calls: [routes, routes] });
    const results = [{ kind: 'unknown' as const, detail: 'no answer', was: '[1]' }];
    expect(oldRoutes(c, { kind: 'batch', total: 2, results })).toBe(`\n\nRoutes of ${SRV} before: [1]`);
  });

  it.each<[Record<string, unknown>, string]>([
    [{ method: 'PUT', path: `/v1/services/${SRV}/env-vars/NODE_ENV`, body: { value: 'test' } }, '"value": "test"'],
    [{ method: 'PUT', path: `/v1/services/${SRV}/env-vars/KEY`, body: { value: 's3cret' } }, maskValue('s3cret', KEY)],
    [{ method: 'POST', path: `/v1/services/${SRV}/deploys`, body: { clearCache: 'clear' } }, '"clearCache": "clear"'],
    [{ method: 'PATCH', path: `/v1/services/${SRV}`, body: { autoDeploy: 'no' } }, '"autoDeploy": "no"'],
    [{ method: 'POST', path: `/v1/services/${SRV}/custom-domains`, body: { name: 'shop.example' } }, 'shop.example'],
    [
      {
        method: 'PUT',
        path: `/v1/services/${SRV}/routes`,
        body: [{ type: 'redirect', source: '/a', destination: '/```b' }],
      },
      '"destination": "/ b"',
    ],
  ])('says what was sent, masked as on a card (%#)', (request, shown) => {
    const c = classifyRenderRequest(TARGET, request);
    expect(c.denyReasons).toEqual([]);
    const report = renderRunReport(TARGET, 'r-1', SHA, null, c, { kind: 'ok', status: 200, body: null }, KEY);
    expect(report).toContain(`\nSent:\n\`\`\`\n${request.method} ${request.path}`);
    expect(report).toContain(shown);
    expect(report).not.toContain('s3cret');
  });

  it.each<[unknown, string]>([
    [null, 'export started, but Render had not listed it after an hour; look in the Render dashboard'],
    [{ id: 'exp-1', createdAt: '2026-12-20T10:00:00Z', state: 'running' }, 'was not finished after an hour'],
    [{ id: 'exp-1', createdAt: '2026-12-20T10:00:00Z', state: 'finished' }, 'Render keeps it for seven days'],
  ])('says what became of a backup (%#)', (body, said) => {
    const db = 'dpg-aaaaaaaaaaaaaaaaaaaa-a';
    const target = { ...TARGET, resources: { [db]: { label: 'Acme db', plaintextEnv: [] } } };
    const c = classifyRenderRequest(target, { method: 'POST', path: `/v1/postgres/${db}/export` });
    const report = renderRunReport(target, 'r-1', SHA, null, c, { kind: 'ok', status: 200, body }, KEY);
    expect(report).toContain(said);
  });

  it('says that nothing was sent when a single call was stopped before it went out', () => {
    const c = classifyRenderRequest(TARGET, { method: 'DELETE', path: `/v1/services/${SRV}/env-vars/NODE_ENV` });
    const result = { kind: 'unsent' as const, detail: 'NODE_ENV no longer holds what it held when this was checked' };
    expect(renderRunReport(TARGET, 'r-1', SHA, null, c, result, KEY)).toMatch(
      /: nothing was sent, because NODE_ENV no longer holds .*\. A retry is a new proposal\.$/,
    );
  });

  it('says that nothing was sent, and why, for a call the run stopped before', () => {
    const c = classifyRenderRequest(TARGET, {
      calls: ['A', 'B', 'C'].map((k) => ({ method: 'DELETE', path: `/v1/services/${SRV}/env-vars/${k}` })),
    });
    const results = [
      { kind: 'ok' as const, status: 204, body: null },
      { kind: 'unsent' as const, detail: 'B no longer holds what it held when this was checked' },
    ];
    const report = renderRunReport(TARGET, 'r-1', SHA, null, c, { kind: 'batch', total: 3, results }, KEY);
    expect(report).toContain('env-vars/B`: not sent, because B no longer holds');
    expect(report).toContain('a retry is a new proposal for calls 2–3.');
  });

  it('names the job each done call started', () => {
    const batch = classifyRenderRequest(TARGET, {
      calls: [
        { method: 'POST', path: `/v1/services/${SRV}/jobs`, body: { startCommand: 'x' } },
        { method: 'DELETE', path: `/v1/services/${SRV}/env-vars/A` },
      ],
    });
    const text = renderRunReport(
      TARGET,
      'r-1',
      SHA,
      'Alice',
      batch,
      {
        kind: 'batch',
        total: 2,
        results: [
          { kind: 'ok', status: 201, body: { id: 'job-1' } },
          { kind: 'ok', status: 204, body: { id: 'not-a-job' } },
        ],
      },
      KEY,
    );
    expect(text).toContain(`✓ 1. \`POST /v1/services/${SRV}/jobs\`: done (HTTP 201, job \`job-1\`)`);
    expect(text).toContain(`✓ ${line(2, 'A')}: done (HTTP 204)`);
    expect(text).not.toContain('not-a-job');
  });

  it("gives the agent each call's answer, masked by that call", () => {
    const batch = classifyRenderRequest(TARGET, {
      calls: [
        { method: 'POST', path: `/v1/services/${SRV}/jobs`, body: { startCommand: 'x' } },
        { method: 'PUT', path: `/v1/services/${SRV}/env-vars/JWT_SECRET`, body: { value: 'hunter2' } },
      ],
    });
    const text = renderResponseForAgent(
      TARGET,
      batch,
      {
        kind: 'batch',
        total: 2,
        results: [
          { kind: 'ok', status: 201, body: { id: 'job-1' } },
          { kind: 'ok', status: 200, body: { key: 'JWT_SECRET', value: 'hunter2' } },
        ],
      },
      KEY,
    );
    expect(text).toContain('Call 1: job job-1; {"id":"job-1"}');
    const big = renderResponseForAgent(
      TARGET,
      batch,
      {
        kind: 'batch',
        total: 2,
        results: [
          { kind: 'ok', status: 201, body: { log: 'x'.repeat(10_000) } },
          { kind: 'ok', status: 201, body: { id: 'job-2' } },
        ],
      },
      KEY,
    );
    expect(big).toContain('Call 2: {"id":"job-2"}');
    const late = renderResponseForAgent(
      TARGET,
      batch,
      {
        kind: 'batch',
        total: 2,
        results: [
          { kind: 'ok', status: 201, body: { log: 'x'.repeat(10_000), id: 'job-3' } },
          { kind: 'ok', status: 200, body: {} },
        ],
      },
      KEY,
    );
    expect(late).toContain('Call 1: job job-3; {"log":"xxx');
    expect(text).toContain(maskValue('hunter2', KEY));
    expect(text).not.toContain('"hunter2"');
  });
});
