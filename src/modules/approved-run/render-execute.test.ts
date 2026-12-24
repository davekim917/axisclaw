import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { RunClaimedError, interruptedRuns, type RunMeta } from './execute.js';
import type { RenderApiResponse } from './render-api.js';
import { executeRenderRun, type RenderExecuteDeps, type RenderRunResult } from './render-execute.js';
import { maskValue } from './render-mask.js';
import { classifyRenderRequest, type RenderRequest } from './render-request.js';
import type { RenderExecuteConfig, RenderTarget } from './targets.js';

const EXECUTE: RenderExecuteConfig = {
  secret: 'approved-run-acme-render token',
  onecliAgent: 'approved-run-acme-render',
  adminUserId: 'usr-aaaaaaaaaaaaaaaaaaaa',
};
const REQUEST: RenderRequest = {
  method: 'PUT',
  path: '/v1/services/srv-aaaaaaaaaaaaaaaaaaaa/env-vars/FEATURE_X',
  body: { value: 'on' },
};
const TARGET: RenderTarget = {
  id: 'acme-render',
  label: 'Acme Render',
  entrySha: 'e'.repeat(64),
  kind: 'render',
  mode: 'execute',
  agentGroups: ['ag-1'],
  approvers: ['slack:U1'],
  execute: EXECUTE,
  resources: { 'srv-aaaaaaaaaaaaaaaaaaaa': { label: 'Acme backend', plaintextEnv: [] } },
};
const KEY = Buffer.alloc(32, 7);
const C = classifyRenderRequest(TARGET, REQUEST);

let root: string;
let writes: string[];
let settled: RenderRunResult[];

function meta(runId = 'ag-1--req-1'): RunMeta {
  return {
    runId,
    target: 'acme-render',
    sha256: 'f'.repeat(64),
    reason: 'flag',
    agentGroupId: 'ag-1',
    sessionId: 'sess-1',
    approvedBy: 'Alice',
    decidedAt: new Date().toISOString(),
    route: null,
  };
}

/** Render as the gateway shows it: `GET /v1/users` names `user`, and the write gets `write`. */
function deps(
  write: () => RenderApiResponse | Error,
  opts: { holders?: string[]; user?: string } = {},
): RenderExecuteDeps {
  return {
    api: async (method, p) => {
      if (method === 'GET' && p === '/v1/users') {
        return { status: 200, body: { id: opts.user ?? EXECUTE.adminUserId, email: 'admin@example.com' } };
      }
      writes.push(`${method} ${p}`);
      const res = write();
      if (res instanceof Error) throw res;
      return res;
    },
    before: async () => null,
    decidedOn: [],
    holders: async () => opts.holders ?? [EXECUTE.onecliAgent],
    settled: (r) => settled.push(r),
    sleep: async () => undefined,
    maskKey: KEY,
  };
}

beforeEach(() => {
  root = uniqueTmpRoot('render-execute-test');
  writes = [];
  settled = [];
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('a database export', () => {
  const DB = 'dpg-aaaaaaaaaaaaaaaaaaaa-a';
  const target: RenderTarget = { ...TARGET, resources: { [DB]: { label: 'Acme database', plaintextEnv: [] } } };
  const c = classifyRenderRequest(target, { method: 'POST', path: `/v1/postgres/${DB}/export` });
  const LINK = 'https://storage.example.com/dump?signature=s3cret';
  const old = { id: 'exp-old', createdAt: '2026-12-01T00:00:00Z', url: LINK };
  const fresh = { id: 'exp-new', createdAt: '2026-12-24T05:00:00Z' };

  let looked: string[];
  let waited: number;
  beforeEach(() => {
    looked = [];
    waited = 0;
  });

  /** Render's exports: the list before the start, then one answer per look, the last one repeated. */
  function exporting(before: RenderApiResponse, ...looks: unknown[]): RenderExecuteDeps {
    let started = false;
    const base = deps(() => {
      started = true;
      return { status: 202, body: null };
    });
    return {
      ...base,
      sleep: async (ms) => void (waited += ms),
      api: async (method, p, body) => {
        if (method !== 'GET' || p === '/v1/users') return base.api(method, p, body);
        looked.push(p);
        if (!started) return before;
        return { status: 200, body: looks.length > 1 ? looks.shift() : looks[0] };
      },
    };
  }

  it('is followed until it is finished, and its link is in neither the result nor the record', async () => {
    const result = await executeRenderRun(
      target,
      c,
      meta(),
      exporting({ status: 200, body: [old] }, [old], [old, fresh], [old, { ...fresh, url: LINK }]),
      root,
    );
    expect(result).toEqual({
      kind: 'ok',
      status: 202,
      body: { id: 'exp-new', createdAt: '2026-12-24T05:00:00.000Z', state: 'finished' },
    });
    expect(writes).toEqual([`POST /v1/postgres/${DB}/export`]);
    expect(looked).toEqual(Array(4).fill(`/v1/postgres/${DB}/export`));
    const dir = path.join(root, 'ag-1--req-1');
    for (const f of fs.readdirSync(dir))
      expect(fs.readFileSync(path.join(dir, f), 'utf8'), f).not.toContain('storage.example');
  });

  it('is reported as still running when it has not finished in an hour', async () => {
    const result = await executeRenderRun(target, c, meta(), exporting({ status: 200, body: [] }, [fresh]), root);
    expect(result).toMatchObject({ kind: 'ok', body: { id: 'exp-new', state: 'running' } });
    expect(waited).toBe(60 * 60 * 1000);
  });

  it('repeats nothing Render says when it refuses', async () => {
    const refused = deps(() => ({ status: 400, body: { message: LINK } }));
    const api: RenderExecuteDeps['api'] = async (method, p, body) =>
      method === 'GET' && p !== '/v1/users' ? { status: 200, body: [] } : refused.api(method, p, body);
    const result = await executeRenderRun(target, c, meta(), { ...refused, api }, root);
    expect(result).toEqual({ kind: 'failed', status: 400, body: null });
  });

  it('is not started when the list to tell it apart by cannot be read', async () => {
    const result = await executeRenderRun(target, c, meta(), exporting({ status: 500, body: null }, []), root);
    expect(result.kind).toBe('unsent');
    expect(writes).toEqual([]);
  });
});

describe('a setting that changes between the decision and its call', () => {
  const batch = classifyRenderRequest(TARGET, {
    calls: ['A', 'B', 'C'].map((k) => ({ ...REQUEST, path: REQUEST.path.replace('FEATURE_X', k) })),
  });
  const ok = () => ({ status: 200, body: null });

  it('stops the run at that call, and reports what each earlier one replaced', async () => {
    const held = ['a', 'b', 'a'];
    const result = await executeRenderRun(
      TARGET,
      batch,
      meta(),
      {
        ...deps(ok),
        before: async () => ({ was: held.shift() ?? null }),
        decidedOn: [{ was: 'a' }, { was: 'a' }, { was: 'a' }],
      },
      root,
    );
    expect(result).toEqual({
      kind: 'batch',
      total: 3,
      results: [
        { kind: 'ok', status: 200, body: null, was: 'a' },
        { kind: 'unsent', detail: 'B no longer holds what it held when this was checked' },
      ],
    });
    expect(writes).toHaveLength(1);
  });

  it('stops the run too when the value can no longer be read', async () => {
    const before = async () => ({ unreadable: 'Render answered HTTP 500' });
    const result = await executeRenderRun(TARGET, C, meta(), { ...deps(ok), before, decidedOn: [{ was: 'a' }] }, root);
    expect(result.kind).toBe('unsent');
    expect(writes).toEqual([]);
  });

  it('does not stop a run a person decided, which still reports the value read right before', async () => {
    const before = async () => ({ was: 'b' });
    const result = await executeRenderRun(TARGET, C, meta(), { ...deps(ok), before }, root);
    expect(result).toMatchObject({ kind: 'ok', was: 'b' });
  });
});

describe('executeRenderRun', () => {
  it('sends the approved request once and reports it settled', async () => {
    const result = await executeRenderRun(
      TARGET,
      C,
      meta(),
      deps(() => ({ status: 200, body: { key: 'FEATURE_X', value: 'on' } })),
      root,
    );
    expect(result).toEqual({ kind: 'ok', status: 200, body: { key: 'FEATURE_X', value: 'on' } });
    expect(writes).toEqual([`PUT ${REQUEST.path}`]);
    expect(settled).toEqual([result]);
  });

  it("stores Render's answer with the value it echoes masked, for a write Render accepted or refused", async () => {
    for (const [runId, status] of [
      ['ag-1--req-ok', 200],
      ['ag-1--req-no', 422],
    ] as const) {
      await executeRenderRun(
        TARGET,
        C,
        meta(runId),
        deps(() => ({ status, body: { key: 'FEATURE_X', value: 'on' } })),
        root,
      );
      const stored = JSON.parse(fs.readFileSync(path.join(root, runId, 'finished.json'), 'utf8')) as { body: unknown };
      expect(stored.body).toEqual({ key: 'FEATURE_X', value: maskValue('on', KEY) });
    }
  });

  it('records a lost answer as unknown and never resends the write', async () => {
    const result = await executeRenderRun(
      TARGET,
      C,
      meta(),
      deps(() => new Error('socket hang up')),
      root,
    );
    expect(result).toEqual({ kind: 'unknown', detail: 'no answer from Render: socket hang up' });
    expect(writes).toHaveLength(1);
  });

  it("treats Render's own 5xx as unknown, since the change may have landed", async () => {
    const result = await executeRenderRun(
      TARGET,
      C,
      meta(),
      deps(() => ({ status: 502, body: {} })),
      root,
    );
    expect(result.kind).toBe('unknown');
    expect(writes).toHaveLength(1);
  });

  it('reports a 4xx as a clean refusal', async () => {
    const result = await executeRenderRun(
      TARGET,
      C,
      meta(),
      deps(() => ({ status: 403, body: { message: 'forbidden' } })),
      root,
    );
    expect(result).toEqual({ kind: 'failed', status: 403, body: { message: 'forbidden' } });
  });

  it('sends nothing when the key belongs to another user', async () => {
    const result = await executeRenderRun(
      TARGET,
      C,
      meta(),
      deps(() => ({ status: 200, body: {} }), { user: 'usr-bbbbbbbbbbbbbbbbbbbb' }),
      root,
    );
    expect(result).toEqual({
      kind: 'refused',
      detail: `the token belongs to usr-bbbbbbbbbbbbbbbbbbbb, not ${EXECUTE.adminUserId}`,
    });
    expect(writes).toEqual([]);
  });

  it('sends nothing when the token is granted to anyone else', async () => {
    const result = await executeRenderRun(
      TARGET,
      C,
      meta(),
      deps(() => ({ status: 200, body: {} }), { holders: [EXECUTE.onecliAgent, 'ag-intruder'] }),
      root,
    );
    expect(result.kind).toBe('refused');
    expect(writes).toEqual([]);
  });

  it('runs a request id at most once', async () => {
    await executeRenderRun(
      TARGET,
      C,
      meta(),
      deps(() => ({ status: 200, body: {} })),
      root,
    );
    expect(() =>
      executeRenderRun(
        TARGET,
        C,
        meta(),
        deps(() => ({ status: 200, body: {} })),
        root,
      ),
    ).toThrow(RunClaimedError);
    expect(writes).toHaveLength(1);
  });

  it('leaves a record the next boot reports as unknown when the host dies after sending', async () => {
    await executeRenderRun(
      TARGET,
      C,
      meta(),
      deps(() => new Error('host killed')),
      root,
    );
    // A host that dies mid-request never writes finished.json; its log ends at the step it sent.
    fs.rmSync(path.join(root, 'ag-1--req-1', 'finished.json'));
    const [run] = interruptedRuns(root);
    expect(run).toMatchObject({ ran: 0, open: 1, meta: { runId: 'ag-1--req-1', steps: 1, kind: 'render' } });
  });

  describe('a batch', () => {
    const job = (n: number): RenderRequest => ({
      method: 'POST',
      path: `/v1/services/srv-aaaaaaaaaaaaaaaaaaaa/jobs`,
      body: { startCommand: `run part ${n}` },
    });
    const BATCH = classifyRenderRequest(TARGET, { calls: [job(1), REQUEST, job(2)] });

    function answers(...list: Array<RenderApiResponse | Error>): () => RenderApiResponse | Error {
      return () => list.shift() ?? new Error('no more answers');
    }

    it('sends every call once, in order, and reports each', async () => {
      const result = await executeRenderRun(
        TARGET,
        BATCH,
        meta(),
        deps(
          answers(
            { status: 201, body: { id: 'job-1' } },
            { status: 200, body: {} },
            { status: 201, body: { id: 'job-2' } },
          ),
        ),
        root,
      );
      expect(writes).toEqual([`POST ${job(1).path}`, `PUT ${REQUEST.path}`, `POST ${job(2).path}`]);
      expect(result).toEqual({
        kind: 'batch',
        total: 3,
        results: [
          { kind: 'ok', status: 201, body: { id: 'job-1' } },
          { kind: 'ok', status: 200, body: {} },
          { kind: 'ok', status: 201, body: { id: 'job-2' } },
        ],
      });
      expect(settled).toEqual([result]);
    });

    it.each([
      ['a refused call', { status: 422, body: {} }, 'failed'],
      ['a lost answer', new Error('socket hang up'), 'unknown'],
      ["Render's own 5xx", { status: 503, body: {} }, 'unknown'],
    ])('stops at %s and sends nothing after it', async (_name, second, kind) => {
      const result = await executeRenderRun(
        TARGET,
        BATCH,
        meta(),
        deps(answers({ status: 201, body: {} }, second, { status: 201, body: {} })),
        root,
      );
      expect(writes).toHaveLength(2);
      expect(result).toMatchObject({ kind: 'batch', total: 3, results: [{ kind: 'ok' }, { kind }] });
    });

    it('sends nothing at all when the identity check fails', async () => {
      const result = await executeRenderRun(
        TARGET,
        BATCH,
        meta(),
        deps(() => ({ status: 200, body: {} }), { user: 'usr-bbbbbbbbbbbbbbbbbbbb' }),
        root,
      );
      expect(result.kind).toBe('refused');
      expect(writes).toEqual([]);
    });

    it('stores each env value Render echoes masked by its own call', async () => {
      await executeRenderRun(
        TARGET,
        BATCH,
        meta(),
        deps(
          answers(
            { status: 201, body: {} },
            { status: 200, body: { key: 'FEATURE_X', value: 'on' } },
            { status: 201, body: {} },
          ),
        ),
        root,
      );
      const stored = JSON.parse(fs.readFileSync(path.join(root, 'ag-1--req-1', 'finished.json'), 'utf8')) as {
        results: Array<{ body: unknown }>;
      };
      expect(stored.results[1].body).toEqual({ key: 'FEATURE_X', value: maskValue('on', KEY) });
    });

    it('leaves a record the next boot reads as calls done, the one in flight, and the total', async () => {
      await executeRenderRun(
        TARGET,
        BATCH,
        meta(),
        deps(answers({ status: 201, body: {} }, new Error('host killed'))),
        root,
      );
      fs.rmSync(path.join(root, 'ag-1--req-1', 'finished.json'));
      const [run] = interruptedRuns(root);
      expect(run).toMatchObject({ ran: 1, open: 2, meta: { steps: 3, kind: 'render' } });
    });

    it.each([
      ['a batch of one call', { calls: [job(1)] }, { batch: true }],
      ['a bare request', job(1), {}],
    ])('records whether %s was proposed as a batch, for the next boot to word', async (_name, raw, extra) => {
      await executeRenderRun(
        TARGET,
        classifyRenderRequest(TARGET, raw),
        meta(),
        deps(() => new Error('host killed')),
        root,
      );
      fs.rmSync(path.join(root, 'ag-1--req-1', 'finished.json'));
      const [run] = interruptedRuns(root);
      expect(run.meta).toEqual({ ...meta(), decidedAt: run.meta.decidedAt, kind: 'render', steps: 1, ...extra });
    });

    it("records each call's outcome and the job a call started, for the next boot to report", async () => {
      await executeRenderRun(
        TARGET,
        BATCH,
        meta(),
        deps(answers({ status: 201, body: { id: 'job-1' } }, { status: 422, body: {} })),
        root,
      );
      fs.rmSync(path.join(root, 'ag-1--req-1', 'finished.json'));
      const [run] = interruptedRuns(root);
      expect(run.records).toEqual(
        new Map([
          [1, { status: 'ok', http: 201, jobId: 'job-1' }],
          [2, { status: 'failed', http: 422 }],
        ]),
      );
    });

    it('records that a deploy Render accepted was only started, for the next boot to report', async () => {
      const opted: RenderTarget = {
        ...TARGET,
        resources: { 'srv-aaaaaaaaaaaaaaaaaaaa': { label: 'Acme backend', plaintextEnv: [], deploys: true } },
      };
      const deploy = { method: 'POST', path: '/v1/services/srv-aaaaaaaaaaaaaaaaaaaa/deploys', body: {} };
      await executeRenderRun(
        opted,
        classifyRenderRequest(opted, { calls: [deploy, REQUEST] }),
        meta(),
        deps(answers({ status: 202, body: null }, { status: 200, body: {} })),
        root,
      );
      fs.rmSync(path.join(root, 'ag-1--req-1', 'finished.json'));
      const [run] = interruptedRuns(root);
      expect(run.records).toEqual(
        new Map([
          [1, { status: 'ok', http: 202, deployStarted: true }],
          [2, { status: 'ok', http: 200 }],
        ]),
      );
    });
  });
});
