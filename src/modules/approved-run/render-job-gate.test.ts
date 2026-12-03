/**
 * One-off jobs on a lane-guarded Render service: the gateway holds every such request and asks the host, and the
 * host's OneCLI approval handler decides it by code. These rows drive the real handler callback and a real
 * `executeRenderRun`, with a stand-in gateway that turns each job POST into the approval request OneCLI would send.
 */
import * as fs from 'fs';
import * as path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChannelDeliveryAdapter } from '../../delivery.js';
import type { MessagingGroup } from '../../types.js';

const env = vi.hoisted(() => ({ dir: '' }));
const sdk = vi.hoisted(() => ({
  callbacks: [] as ((request: Record<string, unknown>) => Promise<'approve' | 'deny'>)[],
}));
const dm = vi.hoisted(() => ({ ensure: vi.fn(), channelType: vi.fn() }));

vi.mock('@onecli-sh/sdk', () => ({
  OneCLI: class {
    configureManualApproval(cb: (request: Record<string, unknown>) => Promise<'approve' | 'deny'>): {
      stop: () => void;
    } {
      sdk.callbacks.push(cb);
      return { stop: () => {} };
    }
  },
}));

vi.mock('../permissions/user-dm.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../permissions/user-dm.js')>()),
  ensureUserDm: dm.ensure,
  resolveUserChannelType: dm.channelType,
}));

vi.mock('../../container-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../container-runner.js')>()),
  wakeContainer: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual<typeof import('../../config.js')>('../../config.js');
  const fsm = await vi.importActual<typeof import('fs')>('fs');
  const osm = await vi.importActual<typeof import('os')>('os');
  const pathm = await vi.importActual<typeof import('path')>('path');
  env.dir = fsm.mkdtempSync(pathm.join(osm.tmpdir(), 'nanoclaw-render-jobs-'));
  return { ...actual, DATA_DIR: env.dir, ONECLI_URL: 'https://onecli.test', ONECLI_API_KEY: 'test-key' };
});

const OWNER = 'slack:U-OWNER';
const LANE = 'approved-run-acme-render';
const AGENT = 'ag-acme';
const CRN = 'crn-aaaaaaaaaaaaaaaaaaaa';
const UNLISTED = 'crn-zzzzzzzzzzzzzzzzzzzz';
const JOBS = `/v1/services/${CRN}/jobs`;
const ADMIN_USER = 'usr-aaaaaaaaaaaaaaaaaaaa';

const DM: MessagingGroup = {
  id: 'mg-dm',
  channel_type: 'slack',
  platform_id: 'D-OWNER',
  instance: 'slack-acme',
  name: 'owner dm',
  is_group: 0,
  unknown_sender_policy: 'strict',
  created_at: '2026-09-01T00:00:00.000Z',
};

const TARGET_ENTRY = {
  id: 'acme-render',
  label: 'Acme Render',
  kind: 'render',
  mode: 'execute',
  agentGroups: ['ag-1'],
  approvers: [OWNER],
  execute: { onecliAgent: LANE, adminUserId: ADMIN_USER },
  resources: { [CRN]: { label: 'Acme runner', plaintextEnv: [] } },
};

type Decision = 'approve' | 'deny' | 'no answer';

let approvals: typeof import('../approvals/onecli-approvals.js');
let sessions: typeof import('../../db/sessions.js');
let renderExecute: typeof import('./render-execute.js');
let renderRequest: typeof import('./render-request.js');
let targets: typeof import('./targets.js');
let renderApi: typeof import('./render-api.js');
let adapter: ChannelDeliveryAdapter & { deliver: ReturnType<typeof vi.fn> };
let seq = 0;

function writeTargets(entries: unknown[] | string): void {
  fs.mkdirSync(targets.APPROVED_RUN_DIR, { recursive: true });
  const text = typeof entries === 'string' ? entries : JSON.stringify({ targets: entries });
  fs.writeFileSync(path.join(targets.APPROVED_RUN_DIR, 'targets.json'), text);
}

function target(): import('./targets.js').RenderTarget {
  const t = targets.loadTarget('acme-render');
  if ('error' in t || t.kind !== 'render') throw new Error('fixture target did not load');
  return t;
}

/** What the OneCLI gateway hands the host for a held request: the body as the agent sent it, under `rawBody`. */
function held(
  identity: string,
  requestPath: string,
  body: string | undefined,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  seq += 1;
  return {
    id: `req-${seq}`,
    method: 'POST',
    url: `https://api.render.com${requestPath}`,
    host: 'api.render.com',
    path: requestPath,
    headers: {},
    bodyPreview: 'Create job',
    rawBody: body === undefined ? null : { text: body, truncated: false, binary: false, redacted: false },
    agent: { id: 'onecli-agent', name: identity, externalId: identity },
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 180_000).toISOString(),
    timeoutSeconds: 180,
    ...overrides,
  };
}

/** The handler's answer, or 'no answer' when it is waiting on a human (a card went out instead). */
async function decide(request: Record<string, unknown>): Promise<Decision> {
  return Promise.race([
    sdk.callbacks[0](request),
    new Promise<Decision>((resolve) => setTimeout(() => resolve('no answer'), 500)),
  ]);
}

interface Gateway {
  api: import('./render-api.js').RenderApi;
  decisions: Decision[];
  sent: string[];
  held: Record<string, unknown>[];
}

/**
 * The gateway in front of Render as the lane's identity: a job POST is held for the host's decision and forwarded
 * only when approved; the batch header comes back on the held request. `whileHeld` runs after the request is held and
 * before the host decides it. `lose` drops the connection instead, as a client timeout does, leaving the decision
 * for later.
 */
function gateway(whileHeld?: (lane: Record<string, unknown>) => Promise<void>, opts: { lose?: boolean } = {}): Gateway {
  const g: Gateway = { decisions: [], sent: [], held: [], api: async () => ({ status: 500, body: null }) };
  g.api = async (method, p, body, headers) => {
    if (method === 'GET' && p === '/v1/users') return { status: 200, body: { id: ADMIN_USER } };
    const batch = headers?.['X-OneCLI-Batch'];
    const request = held(LANE, p, renderApi.renderBody(body), batch ? { batch: { id: batch } } : {});
    g.held.push(request);
    if (opts.lose) throw new Error('timed out');
    await whileHeld?.(request);
    const decision = await decide(request);
    g.decisions.push(decision);
    if (decision !== 'approve') return { status: 403, body: { message: 'denied' } };
    g.sent.push(`${method} ${p} ${renderApi.renderBody(body)}`);
    return { status: 201, body: { id: `job-${g.sent.length}` } };
  };
  return g;
}

/** Another held request built from the lane's, nonce included: what someone who saw the nonce could send. */
function variant(lane: Record<string, unknown>, changes: Record<string, unknown>): Record<string, unknown> {
  seq += 1;
  return { ...lane, id: `req-${seq}`, ...changes };
}

const text = (body: string) => ({ text: body, truncated: false, binary: false, redacted: false });

function run(raw: unknown, g: Gateway): Promise<import('./render-execute.js').RenderRunResult> {
  const t = target();
  seq += 1;
  return renderExecute.executeRenderRun(
    t,
    renderRequest.classifyRenderRequest(t, raw),
    {
      runId: `ag-1--req-run-${seq}`,
      target: t.id,
      sha256: 'f'.repeat(64),
      reason: 'nightly',
      agentGroupId: 'ag-1',
      sessionId: 'sess-1',
      approvedBy: 'Alice',
      decidedAt: new Date().toISOString(),
      route: null,
    },
    {
      api: g.api,
      holders: async () => [LANE],
      settled: () => {},
      maskKey: Buffer.alloc(32, 7),
    },
    path.join(env.dir, 'runs'),
  );
}

const job = (startCommand: string) => ({ method: 'POST', path: JOBS, body: { startCommand } });

async function expectNoCard(): Promise<void> {
  expect(adapter.deliver).not.toHaveBeenCalled();
  expect(await sessions.getPendingApprovalsByAction('onecli_credential')).toEqual([]);
}

beforeAll(async () => {
  await (await import('../../db/index.js')).initMigratedTestDb();
  const users = await import('../permissions/db/users.js');
  const roles = await import('../permissions/db/user-roles.js');
  await users.upsertUser({ id: OWNER, kind: 'human', display_name: 'Owner', created_at: '2026-09-01T00:00:00.000Z' });
  await roles.grantRole({
    user_id: OWNER,
    role: 'owner',
    agent_group_id: null,
    granted_by: OWNER,
    granted_at: '2026-09-01T00:00:00.000Z',
  });
  approvals = await import('../approvals/onecli-approvals.js');
  sessions = await import('../../db/sessions.js');
  renderExecute = await import('./render-execute.js');
  renderRequest = await import('./render-request.js');
  targets = await import('./targets.js');
  renderApi = await import('./render-api.js');
  adapter = { deliver: vi.fn().mockResolvedValue('slack-msg-1') } as unknown as typeof adapter;
  approvals.startOneCLIApprovalHandler(adapter);
});

afterAll(() => {
  approvals.stopOneCLIApprovalHandler();
  fs.rmSync(env.dir, { recursive: true, force: true });
});

beforeEach(() => {
  adapter.deliver.mockClear();
  dm.ensure.mockReset();
  dm.ensure.mockImplementation(async (userId: string) => (userId === OWNER ? DM : null));
  dm.channelType.mockReset();
  dm.channelType.mockImplementation(async (userId: string) => userId.slice(0, userId.indexOf(':')));
  writeTargets([TARGET_ENTRY]);
});

describe('a one-off job on a lane-guarded service', () => {
  it("runs the lane's approved job, approved by code with no card", async () => {
    const g = gateway();
    const result = await run(job('node nightly.js'), g);
    expect(result).toMatchObject({ kind: 'ok', status: 201 });
    expect(g.decisions).toEqual(['approve']);
    expect(g.sent).toEqual([`POST ${JOBS} {"startCommand":"node nightly.js"}`]);
    await expectNoCard();
  });

  it('runs both jobs of a batch of two, in order', async () => {
    const g = gateway();
    const result = await run({ calls: [job('node a.js'), job('node b.js')] }, g);
    expect(result).toMatchObject({ kind: 'batch', total: 2, results: [{ kind: 'ok' }, { kind: 'ok' }] });
    expect(g.sent).toEqual([`POST ${JOBS} {"startCommand":"node a.js"}`, `POST ${JOBS} {"startCommand":"node b.js"}`]);
    await expectNoCard();
  });

  it('denies an agent identity posting the same call while the run is in flight, and the run still goes through', async () => {
    let rogue: Decision | undefined;
    const g = gateway(async (lane) => {
      rogue = await decide(variant(lane, { agent: { id: 'onecli-agent-2', name: AGENT, externalId: AGENT } }));
    });
    const result = await run(job('node nightly.js'), g);
    expect(rogue).toBe('deny');
    expect(result.kind).toBe('ok');
    await expectNoCard();
  });

  it('denies the approved identity posting a different body, a different path, or a dot segment', async () => {
    const seen: Decision[] = [];
    const g = gateway(async (lane) => {
      seen.push(await decide(variant(lane, { rawBody: text('{"startCommand":"env"}') })));
      for (const p of [`${JOBS}?planId=x`, `${JOBS}/`, `/v1/services/${CRN}/./jobs`, `/v1/services/x/../${CRN}/jobs`]) {
        seen.push(await decide(variant(lane, { path: p })));
      }
    });
    await run(job('node nightly.js'), g);
    expect(seen).toEqual(['deny', 'deny', 'deny', 'deny', 'deny']);
    expect(g.decisions).toEqual(['approve']);
    await expectNoCard();
  });

  it('denies a body that differs only in whitespace', async () => {
    let spaced: Decision | undefined;
    const g = gateway(async (lane) => {
      spaced = await decide(variant(lane, { rawBody: text('{"startCommand": "node nightly.js"}') }));
    });
    await run(job('node nightly.js'), g);
    expect(spaced).toBe('deny');
    await expectNoCard();
  });

  it('denies the same bytes without the nonce of the call in flight', async () => {
    let bare: Decision | undefined;
    let forged: Decision | undefined;
    const g = gateway(async (lane) => {
      bare = await decide(variant(lane, { batch: null }));
      forged = await decide(variant(lane, { batch: { id: 'guessed-nonce' } }));
    });
    const result = await run(job('node nightly.js'), g);
    expect([bare, forged]).toEqual(['deny', 'deny']);
    expect(result.kind).toBe('ok');
  });

  it('lets a call be used once: a repeat of the same held request is approved again, any other request is denied', async () => {
    let repeat: Decision | undefined;
    let replay: Decision | undefined;
    const g = gateway(async (lane) => {
      expect(await decide(lane)).toBe('approve');
      repeat = await decide(lane);
      replay = await decide(variant(lane, {}));
    });
    await run(job('node nightly.js'), g);
    expect([repeat, replay]).toEqual(['approve', 'deny']);
    expect(g.decisions).toEqual(['approve']);
  });

  it('denies the same call once the run has finished with it', async () => {
    const g = gateway();
    await run(job('node nightly.js'), g);
    expect(await decide(variant(g.held[0], {}))).toBe('deny');
    await expectNoCard();
  });

  it("denies a timed-out call's late approval, and the next identical run still gets its own", async () => {
    const lost = gateway(undefined, { lose: true });
    expect((await run(job('node nightly.js'), lost)).kind).toBe('unknown');
    let late: Decision | undefined;
    const next = gateway(async () => {
      late = await decide(lost.held[0]);
    });
    const result = await run(job('node nightly.js'), next);
    expect(late).toBe('deny');
    expect(result.kind).toBe('ok');
    expect(next.decisions).toEqual(['approve']);
  });

  it('denies a body the gateway did not show whole', async () => {
    const seen: Decision[] = [];
    const g = gateway(async (lane) => {
      const body = (lane.rawBody as { text: string }).text;
      for (const rawBody of [
        { text: body, truncated: true, binary: false, redacted: false },
        { text: body, truncated: false, binary: false, redacted: true },
        { text: body, truncated: false, binary: true, redacted: false },
        undefined,
      ]) {
        seen.push(await decide(variant(lane, { rawBody })));
      }
    });
    await run(job('node nightly.js'), g);
    expect(seen).toEqual(['deny', 'deny', 'deny', 'deny']);
  });

  it("denies the run's own armed call, with no card, when the targets file cannot be read", async () => {
    const g = gateway(async () => writeTargets('{ not json'));
    const result = await run(job('node nightly.js'), g);
    expect(g.decisions).toEqual(['deny']);
    expect(result.kind).toBe('failed');
    await expectNoCard();
  });

  it('denies, with no card, a held job on a service no target lists, or on a job of its own', async () => {
    const seen: Decision[] = [];
    const g = gateway(async (lane) => {
      for (const p of [`/v1/services/${UNLISTED}/jobs`, `/v1/services/${CRN}/jobs/job-1/cancel`]) {
        seen.push(await decide(variant(lane, { path: p })));
      }
    });
    await run(job('node nightly.js'), g);
    expect(seen).toEqual(['deny', 'deny']);
    expect(g.decisions).toEqual(['approve']);
    await expectNoCard();
  });

  it('runs two identical jobs from concurrent runs, each approved once', async () => {
    const g = gateway();
    const [a, b] = await Promise.all([run(job('node nightly.js'), g), run(job('node nightly.js'), g)]);
    expect([a.kind, b.kind]).toEqual(['ok', 'ok']);
    expect(g.decisions).toEqual(['approve', 'approve']);
    await expectNoCard();
  });

  it('denies the run its own call once its target stops running writes or changes', async () => {
    for (const edit of [{ mode: 'read' }, { approvers: [OWNER, 'slack:U-OTHER'] }]) {
      writeTargets([TARGET_ENTRY]);
      const g = gateway(async () => writeTargets([{ ...TARGET_ENTRY, ...edit }]));
      const result = await run(job('node nightly.js'), g);
      expect(g.decisions).toEqual(['deny']);
      expect(result.kind).toBe('failed');
    }
    await expectNoCard();
  });

  it('leaves a held request that is not a jobs route to the usual card', async () => {
    const pending = sdk.callbacks[0](held(AGENT, `/v1/services/${CRN}/custom-domains`, '{"name":"a.example.com"}'));
    pending.catch(() => {});
    await vi.waitFor(() => expect(adapter.deliver).toHaveBeenCalled());
    const rows = await sessions.getPendingApprovalsByAction('onecli_credential');
    expect(rows).toHaveLength(1);
    await approvals.resolveOneCLIApproval(rows[0].approval_id, 'reject', OWNER);
    await expect(pending).resolves.toBe('deny');
  });
});

describe('the gate marker', () => {
  function fakeProc(stat: string, bootId = 'boot-1'): string {
    const root = fs.mkdtempSync(path.join(env.dir, 'proc-'));
    fs.mkdirSync(path.join(root, 'self'), { recursive: true });
    fs.mkdirSync(path.join(root, 'sys', 'kernel', 'random'), { recursive: true });
    fs.writeFileSync(path.join(root, 'self', 'stat'), stat);
    fs.writeFileSync(path.join(root, 'sys', 'kernel', 'random', 'boot_id'), `${bootId}\n`);
    return root;
  }
  const rest = (start: string) => ['S', ...Array.from({ length: 18 }, (_, i) => String(i)), start, '0', '0'].join(' ');

  it("records the process's pid, kernel start time and boot, reading past a command name with spaces", async () => {
    const { recordGateMarker, GATE_MARKER } = await import('./render-job-gate.js');
    const dir = path.join(env.dir, 'marker-ok');
    recordGateMarker(dir, fakeProc(`4242 (node (a) b) ${rest('987654')}`), 4242);
    expect(JSON.parse(fs.readFileSync(path.join(dir, GATE_MARKER), 'utf8'))).toMatchObject({
      gate: 'render-job-gate/1',
      pid: 4242,
      startTicks: '987654',
      bootId: 'boot-1',
    });
  });

  it('writes nothing when the process identity cannot be read', async () => {
    const { recordGateMarker, GATE_MARKER } = await import('./render-job-gate.js');
    const dir = path.join(env.dir, 'marker-bad');
    recordGateMarker(dir, fakeProc('garbage'), 4242);
    expect(fs.existsSync(path.join(dir, GATE_MARKER))).toBe(false);
  });
});
