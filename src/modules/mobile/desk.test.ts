import { createHash } from 'crypto';
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import path from 'path';
import vm from 'vm';

import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const H = vi.hoisted(() => {
  process.env.PREVIEW_ORIGIN_SUFFIX = 'desk.example';
  process.env.VOICE_CALL_PUBLIC_IP = '203.0.113.9';
  process.env.VOICE_CALL_AGENT_GROUPS = 'ag-voice';
  const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return {
    dataDir: `/tmp/desk-data-${suffix}`,
    groupsDir: `/tmp/desk-groups-${suffix}`,
    visible: new Set<string>(),
    spokenNames: new Map<string, string>(),
    permalinks: new Map<string, string>(),
    taskLists: new Map<string, import('../mailbox/ops/session-state.js').TaskListSummary | null>(),
    executing: new Map<string, number | null>(),
    occupiedCalls: new Set<string>(),
    ftsHits: null as import('./text-walk.js').ThreadHit[] | null,
    whoCanSeeCalls: 0,
    whoCanSeeDelayMs: new Map<string, number>(),
  };
});

vi.mock('../../log.js', () => ({
  setLogScrubber: vi.fn(),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
  isSurvivableIoError: vi.fn(() => false),
}));

vi.mock('../../config.js', async (orig) => ({
  ...(await orig<typeof import('../../config.js')>()),
  get DATA_DIR() {
    return H.dataDir;
  },
  get GROUPS_DIR() {
    return H.groupsDir;
  },
  get PREVIEW_ORIGIN_SUFFIX() {
    return 'desk.example';
  },
  get VOICE_CALL_AGENT_GROUPS() {
    return 'ag-voice';
  },
}));

vi.mock('../voice-call/group/place.js', async (orig) => {
  const actual = await orig<typeof import('../voice-call/group/place.js')>();
  return {
    ...actual,
    whoCanSee: vi.fn(async (place: { channelId: string }, ct: string, userIds: string[]) => {
      H.whoCanSeeCalls += 1;
      const delay = H.whoCanSeeDelayMs.get(place.channelId);
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay).unref());
      const allowed = new Set<string>();
      for (const uid of userIds) {
        const raw = actual.rawUserId(uid);
        if (
          H.visible.has(`${place.channelId}:${ct}:${raw}`) ||
          H.visible.has(`${place.channelId}:${raw}`) ||
          H.visible.has(`*:${raw}`)
        ) {
          allowed.add(raw);
        }
      }
      return allowed;
    }),
  };
});

vi.mock('../voice-call/service.js', async (orig) => {
  const actual = await orig<typeof import('../voice-call/service.js')>();
  return {
    ...actual,
    spokenName: vi.fn((group: { id: string; name: string }) => H.spokenNames.get(group.id) ?? group.name),
  };
});

vi.mock('../voice-call/group/service.js', async (orig) => {
  const actual = await orig<typeof import('../voice-call/group/service.js')>();
  return {
    ...actual,
    occupiedCallSessions: vi.fn(() => [...H.occupiedCalls]),
  };
});

vi.mock('./text-search.js', async (orig) => {
  const actual = await orig<typeof import('./text-search.js')>();
  const { walkArchiveText } = await import('./text-walk.js');
  return {
    ...actual,
    findInMessages: vi.fn(async (req: import('./text-walk.js').WalkRequest) => {
      if (H.ftsHits) return { threads: H.ftsHits, cutShort: false };
      const threads: import('./text-walk.js').ThreadHit[] = [];
      const complete = walkArchiveText(req, (hits) => threads.push(...hits));
      return { threads, cutShort: !complete };
    }),
  };
});

vi.mock('../../thread-links.js', () => ({
  threadPermalink: vi.fn(async (threadId: string) => H.permalinks.get(threadId) ?? null),
}));

vi.mock('../mailbox/index.js', async (orig) => {
  const actual = await orig<typeof import('../mailbox/index.js')>();
  return {
    ...actual,
    withExistingNanoclawOutboundSync: vi.fn(
      (
        _agId: string,
        sessionId: string,
        fn: (o: { readTaskListSummary: () => unknown; getContainerState: () => unknown }) => unknown,
      ) => {
        if (!H.taskLists.has(sessionId) && !H.executing.has(sessionId)) return undefined;
        return fn({
          readTaskListSummary: () => H.taskLists.get(sessionId) ?? null,
          getContainerState: () =>
            H.executing.has(sessionId) ? { provider_executing: H.executing.get(sessionId) } : null,
        });
      },
    ),
  };
});

const { registerSlackBot, unregisterSlackBot } = await import('../../channels/slack-mentions.js');
const { createAgentGroup, createMessagingGroup, getDb, initMigratedTestDb } = await import('../../db/index.js');
const { createMessagingGroupAgent } = await import('../../db/messaging-groups.js');
const { createSession } = await import('../../db/sessions.js');
const { createUser } = await import('../permissions/db/users.js');
const { addMember } = await import('../permissions/db/agent-group-members.js');
const { createDevice, deleteDevice } = await import('./devices.js');
const { shownDiscordReplyTarget } = await import('./discord-send.js');
const { issueClaim } = await import('./reply.js');
const { listAsks, listAsksWithRoutes } = await import('../open-asks/store.js');
const { workgroupSharedDir } = await import('../workgroup/shared-dirs.js');
const { __resetArchiveConnectionForTest, archiveMessage, ensureArchiveSchema } =
  await import('../../message-archive.js');
const { handleMobileRequest } = await import('./http.js');
const { startChannelVisibilityRefresh } = await import('./threads.js');
const { classifyDeskLane, isTriageActive } = await import('./desk.js');
const { readTaskListSummary } = await import('../mailbox/ops/session-state.js');

const NOW = new Date('2026-12-03T12:00:00.000Z').toISOString();
let server: http.Server;
let port: number;

function req(
  method: string,
  urlPath: string,
  opts: { headers?: Record<string, string>; body?: string; omitOrigin?: boolean } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const incomingHeaders = opts.headers ?? {};
  const hasOriginHeader = Object.keys(incomingHeaders).some((k) => {
    const lower = k.toLowerCase();
    return lower === 'origin' || lower === 'sec-fetch-site' || lower === 'referer';
  });
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: urlPath,
        headers: {
          host: 'app.desk.example',
          ...(!opts.omitOrigin && !hasOriginHeader ? { 'sec-fetch-site': 'same-origin' } : {}),
          ...(opts.body ? { 'content-length': String(Buffer.byteLength(opts.body)) } : {}),
          ...incomingHeaders,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }),
        );
      },
    );
    request.on('error', reject);
    if (opts.body) request.write(opts.body);
    request.end();
  });
}

describe('desk lane classification & triage auto-reopen (pure contracts)', () => {
  const baseNow = Date.parse('2026-12-03T12:00:00.000Z');

  it('orders waiting_on_you > in_flight > ready_to_review > half_baked', () => {
    const waiting = classifyDeskLane({
      running: true,
      approvals: [
        { approvalId: 'ap-1', title: 'Run prod backfill', action: 'bash', createdAt: '2026-12-03T06:00:00.000Z' },
      ],
      asks: [],
      checklist: null,
      prs: [],
      artifacts: [],
      lastActiveAt: '2026-12-03T11:55:00.000Z',
      lastHumanReplyAt: null,
      lastAgentReplyAt: '2026-12-03T11:55:00.000Z',
      nowMs: baseNow,
    });
    expect(waiting.lane).toBe('waiting_on_you');
    expect(waiting.laneReason).toContain('Run prod backfill');

    const inFlight = classifyDeskLane({
      running: true,
      approvals: [],
      asks: [],
      checklist: {
        done: 2,
        total: 4,
        finished: false,
        items: [
          { text: 'Step 1', status: 'done', waitingOn: null },
          { text: 'Step 2', status: 'done', waitingOn: null },
          { text: 'Run pytest', status: 'in_progress', waitingOn: null },
          { text: 'Report', status: 'pending', waitingOn: null },
        ],
      },
      prs: [],
      artifacts: [],
      lastActiveAt: '2026-12-03T11:59:00.000Z',
      lastHumanReplyAt: '2026-12-03T11:50:00.000Z',
      lastAgentReplyAt: '2026-12-03T11:59:00.000Z',
      nowMs: baseNow,
    });
    expect(inFlight.lane).toBe('in_flight');
    expect(inFlight.laneReason).toContain('Run pytest');

    const ready = classifyDeskLane({
      running: false,
      approvals: [],
      asks: [],
      checklist: { done: 3, total: 3, finished: true, items: [] },
      prs: [],
      artifacts: [],
      lastActiveAt: '2026-12-03T10:00:00.000Z',
      lastHumanReplyAt: '2026-12-03T09:00:00.000Z',
      lastAgentReplyAt: '2026-12-03T10:00:00.000Z',
      nowMs: baseNow,
    });
    expect(ready.lane).toBe('ready_to_review');

    const halfBaked = classifyDeskLane({
      running: false,
      approvals: [],
      asks: [],
      checklist: { done: 2, total: 5, finished: false, items: [] },
      prs: [],
      artifacts: [],
      lastActiveAt: '2026-12-01T12:00:00.000Z',
      lastHumanReplyAt: '2026-12-01T12:00:00.000Z',
      lastAgentReplyAt: '2026-12-01T11:00:00.000Z',
      nowMs: baseNow,
    });
    expect(halfBaked.lane).toBe('half_baked');
    expect(halfBaked.laneReason).toContain('2/5 steps done');
  });

  it('auto-reopens done/snoozed triage on new activity, new approval, or expired snooze', () => {
    const doneRow = {
      state: 'done' as const,
      at_activity: '2026-12-03T10:00:00.000Z',
      until_at: null,
      updated_at: '2026-12-03T10:05:00.000Z',
    };
    expect(isTriageActive(doneRow, '2026-12-03T10:00:00.000Z', null, baseNow)).toBe(true);
    expect(isTriageActive(doneRow, '2026-12-03T10:01:00.000Z', null, baseNow)).toBe(false);
    expect(isTriageActive(doneRow, '2026-12-03T10:00:00.000Z', '2026-12-03T10:10:00.000Z', baseNow)).toBe(false);

    const snoozeRow = {
      state: 'snoozed' as const,
      at_activity: '2026-12-03T10:00:00.000Z',
      until_at: '2026-12-03T12:00:00.000Z',
      updated_at: '2026-12-03T10:05:00.000Z',
    };
    expect(isTriageActive(snoozeRow, '2026-12-03T10:00:00.000Z', null, baseNow - 1000)).toBe(true);
    expect(isTriageActive(snoozeRow, '2026-12-03T10:00:00.000Z', null, baseNow)).toBe(false);
  });

  it('reads complete task_list summary including finished lists and done items', () => {
    const outDb = new Database(':memory:');
    outDb.exec('CREATE TABLE session_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    outDb.prepare("INSERT INTO session_state (key, value) VALUES ('task_list', ?)").run(
      JSON.stringify({
        version: 1,
        finished: true,
        touchedAt: '2026-12-03T11:00:00.000Z',
        title: 'Cohort check',
        items: [
          { text: 'Query mart', status: 'done' },
          { text: 'Verify totals', status: 'done' },
        ],
      }),
    );
    const summary = readTaskListSummary(outDb);
    outDb.close();
    expect(summary).toEqual({
      at: '2026-12-03T11:00:00.000Z',
      title: 'Cohort check',
      platformId: null,
      threadId: null,
      finished: true,
      stale: false,
      done: 2,
      total: 2,
      items: [
        { text: 'Query mart', status: 'done', waitingOn: null },
        { text: 'Verify totals', status: 'done', waitingOn: null },
      ],
    });
  });

  it('ignores merged PRs when classifying ready_to_review or open PR half_baked', () => {
    const mergedOnly = classifyDeskLane({
      running: false,
      approvals: [],
      asks: [],
      checklist: null,
      prs: [
        { repo: 'acme/app', number: 12, title: 'Fix', status: 'merged', url: 'https://github.com/acme/app/pull/12' },
      ],
      artifacts: [],
      lastActiveAt: '2026-12-03T10:00:00.000Z',
      lastHumanReplyAt: '2026-12-03T09:00:00.000Z',
      lastAgentReplyAt: '2026-12-03T10:00:00.000Z',
      nowMs: baseNow,
    });
    expect(mergedOnly.lane).toBe('half_baked');
    expect(mergedOnly.laneReason).not.toContain('PR #12 open');
  });
});

describe('Finish-Line Desk HTTP API & /desk page', () => {
  beforeAll(async () => {
    server = http.createServer(handleMobileRequest);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    __resetArchiveConnectionForTest();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(H.dataDir, { recursive: true, force: true });
    fs.rmSync(H.groupsDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    __resetArchiveConnectionForTest();
    fs.rmSync(H.dataDir, { recursive: true, force: true });
    fs.mkdirSync(H.dataDir, { recursive: true });
    fs.rmSync(H.groupsDir, { recursive: true, force: true });
    fs.mkdirSync(H.groupsDir, { recursive: true });
    ensureArchiveSchema();
    H.visible.clear();
    H.spokenNames.clear();
    H.permalinks.clear();
    H.taskLists.clear();
    H.executing.clear();
    H.occupiedCalls.clear();
    H.ftsHits = null;
    H.whoCanSeeCalls = 0;
    H.whoCanSeeDelayMs.clear();

    await initMigratedTestDb();

    await getDb().run(
      'INSERT INTO workgroups (id, display_name, created_at) VALUES (?, ?, ?)',
      'northstar',
      'Northstar',
      NOW,
    );
    await getDb().run(
      'INSERT INTO workgroups (id, display_name, created_at) VALUES (?, ?, ?)',
      'sunridge',
      'Sunridge',
      NOW,
    );

    await createAgentGroup({
      id: 'ag-voice',
      name: 'Nora',
      folder: 'northstar-nora',
      agent_provider: null,
      created_at: NOW,
    });
    await createAgentGroup({
      id: 'ag-quiet',
      name: 'Quill',
      folder: 'northstar-quill',
      agent_provider: null,
      created_at: NOW,
    });
    await createAgentGroup({
      id: 'ag-south',
      name: 'Sora',
      folder: 'sunridge-sora',
      agent_provider: null,
      created_at: NOW,
    });
    await getDb().run("UPDATE agent_groups SET workgroup_id = 'northstar' WHERE id IN ('ag-voice', 'ag-quiet')");
    await getDb().run("UPDATE agent_groups SET workgroup_id = 'sunridge' WHERE id = 'ag-south'");

    await createMessagingGroup({
      id: 'mg-north',
      channel_type: 'slack-north',
      platform_id: 'slack:C_NORTH',
      name: '#rev-ops',
      is_group: 1,
      unknown_sender_policy: 'strict',
      created_at: NOW,
    });
    await createMessagingGroup({
      id: 'mg-south',
      channel_type: 'slack-south',
      platform_id: 'slack:C_SOUTH',
      name: '#lab',
      is_group: 1,
      unknown_sender_policy: 'strict',
      created_at: NOW,
    });
    const wire = (id: string, mgId: string, agId: string) =>
      createMessagingGroupAgent({
        id,
        messaging_group_id: mgId,
        agent_group_id: agId,
        engage_mode: 'mention',
        engage_pattern: null,
        sender_scope: 'all',
        ignored_message_policy: 'drop',
        session_mode: 'per-thread',
        priority: 0,
        default_model: null,
        default_effort: null,
        default_tone: null,
        instructions_profile: null,
        created_at: NOW,
      });
    await wire('mga-1', 'mg-north', 'ag-voice');
    await wire('mga-2', 'mg-north', 'ag-quiet');
    await wire('mga-3', 'mg-south', 'ag-south');

    await createUser({ id: 'slack-north:U_MINA', kind: 'human', display_name: 'Mina', created_at: NOW });
    await createUser({ id: 'slack-north:U_DEVON', kind: 'human', display_name: 'Devon', created_at: NOW });
    await createUser({ id: 'slack-south:U_PAT', kind: 'human', display_name: 'Pat', created_at: NOW });
    const member = (agent_group_id: string, user_id: string) =>
      addMember({ user_id, agent_group_id, added_by: null, added_at: NOW });
    await member('ag-voice', 'slack-north:U_MINA');
    await member('ag-quiet', 'slack-north:U_MINA');
    await member('ag-quiet', 'slack-north:U_DEVON');
    await member('ag-south', 'slack-south:U_PAT');

    H.visible.add('C_NORTH:U_MINA');
    H.visible.add('C_NORTH:U_DEVON');
    H.visible.add('C_SOUTH:U_PAT');
    H.spokenNames.set('ag-voice', 'Nora');
    H.spokenNames.set('ag-quiet', 'Quill');
    H.spokenNames.set('ag-south', 'Sora');
    registerSlackBot('slack-north', { userId: 'B_NORTH', username: 'nora', displayName: 'Nora', teamId: 'T_NORTH' });
    registerSlackBot('slack-south', { userId: 'B_SOUTH', username: 'sora', displayName: 'Sora', teamId: 'T_SOUTH' });
  });

  afterEach(() => {
    unregisterSlackBot('slack-north', { userId: 'B_NORTH', username: 'nora', displayName: 'Nora', teamId: 'T_NORTH' });
    unregisterSlackBot('slack-south', { userId: 'B_SOUTH', username: 'sora', displayName: 'Sora', teamId: 'T_SOUTH' });
    __resetArchiveConnectionForTest();
  });

  it('includes non-voice agents in /v1/desk and enforces strict cross-workspace isolation', async () => {
    const fresh = new Date().toISOString();
    await createSession({
      id: 'sess-quiet-1',
      agent_group_id: 'ag-quiet',
      messaging_group_id: 'mg-north',
      thread_id: 'slack:C_NORTH:100.1',
      agent_provider: null,
      status: 'active',
      container_status: 'running',
      last_active: fresh,
      created_at: fresh,
    });
    await getDb().run(
      'UPDATE sessions SET title = ?, title_generated_at = ? WHERE id = ?',
      'Q4 Forecast Check',
      fresh,
      'sess-quiet-1',
    );
    await createSession({
      id: 'sess-south-1',
      agent_group_id: 'ag-south',
      messaging_group_id: 'mg-south',
      thread_id: 'slack:C_SOUTH:200.1',
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: fresh,
      created_at: fresh,
    });
    await getDb().run(
      'UPDATE sessions SET title = ?, title_generated_at = ? WHERE id = ?',
      'Sunridge Launch Plan',
      fresh,
      'sess-south-1',
    );

    const mina = await createDevice('slack-north:U_MINA', 'Mina Desk');
    const pat = await createDevice('slack-south:U_PAT', 'Pat Desk');

    // Non-voice agent appears on /v1/desk (lane in_flight) but stays excluded from /v1/threads.
    const deskRes = await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } });
    expect(deskRes.status).toBe(200);
    const deskData = JSON.parse(deskRes.body) as {
      threads: Array<{ threadKey: string; title: string; lane: string; agents: Array<{ name: string }> }>;
    };
    expect(deskData.threads).toHaveLength(1);
    expect(deskData.threads[0].title).toBe('Q4 Forecast Check');
    expect(deskData.threads[0].lane).toBe('in_flight');
    expect(deskData.threads[0].agents.map((a) => a.name)).toEqual(['Quill']);

    const mobileRes = await req('GET', '/v1/threads', { headers: { authorization: `Bearer ${mina.key}` } });
    expect(JSON.parse(mobileRes.body).threads).toHaveLength(0);

    // Pat (Sunridge workspace) sees only Sunridge, never Northstar, and gets 404 on Northstar threadKey.
    const patDesk = await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${pat.key}` } });
    const patData = JSON.parse(patDesk.body) as { threads: Array<{ title: string }> };
    expect(patData.threads.map((t) => t.title)).toEqual(['Sunridge Launch Plan']);

    const northKey = deskData.threads[0].threadKey;
    const crossTriage = await req('POST', `/v1/desk/threads/${northKey}/triage`, {
      headers: { authorization: `Bearer ${pat.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'done' }),
    });
    expect(crossTriage.status).toBe(404);

    const crossMsgs = await req('GET', `/v1/desk/threads/${northKey}/messages`, {
      headers: { authorization: `Bearer ${pat.key}` },
    });
    expect(crossMsgs.status).toBe(404);
  });

  it('scopes done/snooze triage per user and auto-reopens when new activity lands', async () => {
    const t1 = new Date(Date.now() - 3600_000).toISOString();
    const t2 = new Date(Date.now() - 1000).toISOString();
    await createSession({
      id: 'sess-triage',
      agent_group_id: 'ag-quiet',
      messaging_group_id: 'mg-north',
      thread_id: 'slack:C_NORTH:300.1',
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: t1,
      created_at: t1,
    });
    await getDb().run(
      'UPDATE sessions SET title = ?, title_generated_at = ? WHERE id = ?',
      'Warehouse Audit',
      t1,
      'sess-triage',
    );

    const mina = await createDevice('slack-north:U_MINA', 'Mina');
    const devon = await createDevice('slack-north:U_DEVON', 'Devon');

    const initial = JSON.parse(
      (await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } })).body,
    );
    const key = initial.threads[0].threadKey as string;

    // Mina marks Done -> hidden for Mina, still active for Devon.
    const markRes = await req('POST', `/v1/desk/threads/${key}/triage`, {
      headers: { authorization: `Bearer ${mina.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'done' }),
    });
    expect(markRes.status).toBe(200);

    const minaActive = JSON.parse(
      (await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } })).body,
    );
    expect(minaActive.threads).toHaveLength(0);
    expect(minaActive.counts.done).toBe(1);

    const minaDone = JSON.parse(
      (await req('GET', '/v1/desk?include=done', { headers: { authorization: `Bearer ${mina.key}` } })).body,
    );
    expect(minaDone.threads).toHaveLength(1);

    const devonActive = JSON.parse(
      (await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${devon.key}` } })).body,
    );
    expect(devonActive.threads).toHaveLength(1);

    // New agent outbound reply (even without last_active moving) automatically reopens Mina's Done thread.
    await getDb().run('UPDATE sessions SET last_outbound_at = ? WHERE id = ?', t2, 'sess-triage');
    const minaReopened = JSON.parse(
      (await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } })).body,
    );
    expect(minaReopened.threads).toHaveLength(1);
    expect(minaReopened.counts.done).toBe(0);
  });

  it('extracts PRs, serves allowlisted secret-scrubbed artifacts, and blocks traversal/symlinks/sensitive files', async () => {
    const fresh = new Date().toISOString();
    const groupDir = path.join(H.groupsDir, 'northstar-quill');
    const reportsDir = path.join(groupDir, 'reports');
    fs.mkdirSync(reportsDir, { recursive: true });
    fs.writeFileSync(
      path.join(reportsDir, 'summary.md'),
      '# Attribution Summary\nVariance: 0.14%\nLeaked key: sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n',
    );
    fs.writeFileSync(path.join(groupDir, '.env'), 'SECRET=nope\n');
    fs.writeFileSync(path.join(reportsDir, 'private-unshared.md'), 'never mentioned by agent\n');
    fs.symlinkSync(path.join(groupDir, '.env'), path.join(reportsDir, 'alias.md'));
    fs.writeFileSync(path.join(reportsDir, 'changes.diff'), 'diff --git a/x b/x\n');
    const outsideFile = path.join(H.dataDir, 'outside.md');
    fs.writeFileSync(outsideFile, 'outside secret');
    fs.symlinkSync(outsideFile, path.join(reportsDir, 'escape.md'));

    await createSession({
      id: 'sess-art',
      agent_group_id: 'ag-quiet',
      messaging_group_id: 'mg-north',
      thread_id: 'slack:C_NORTH:400.1',
      agent_provider: null,
      status: 'active',
      container_status: 'running',
      last_active: fresh,
      created_at: fresh,
    });
    // Warm idle container (provider_executing = 0) must not hold finished deliverables in In Flight.
    H.executing.set('sess-art', 0);
    // Private admin DM approval on the same session must not leak onto Mina's card.
    await getDb().run(
      `INSERT INTO pending_approvals
         (approval_id, session_id, agent_group_id, channel_type, request_id, action, payload, created_at, platform_id, thread_id, approver_user_id, status, title)
       VALUES (?, ?, ?, 'slack-north', ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      'ap-priv',
      'sess-art',
      'ag-quiet',
      'req-priv',
      'bash',
      '{}',
      fresh,
      'slack:D_ADMIN',
      null,
      'slack-north:U_ADMIN',
      'Secret admin command',
    );
    await getDb().run(
      'UPDATE sessions SET title = ?, title_generated_at = ?, last_outbound_at = ? WHERE id = ?',
      'Attribution Deliverable',
      fresh,
      fresh,
      'sess-art',
    );

    archiveMessage(
      {
        id: 'msg-user-mention',
        agentGroupId: 'ag-quiet',
        messagingGroupId: 'mg-north',
        channelType: 'slack-north',
        channelName: '#rev-ops',
        platformId: 'slack:C_NORTH',
        threadId: 'slack:C_NORTH:400.1',
        role: 'user',
        senderId: 'slack-north:U_MINA',
        senderName: 'Mina',
        senderIsBot: false,
        text: 'Try reading /workspace/group/reports/private-unshared.md',
        sentAt: new Date(Date.now() - 5000).toISOString(),
      },
      undefined,
    );
    archiveMessage(
      {
        id: 'msg-art-1',
        agentGroupId: 'ag-quiet',
        messagingGroupId: 'mg-north',
        channelType: 'slack-north',
        channelName: '#rev-ops',
        platformId: 'slack:C_NORTH',
        threadId: 'slack:C_NORTH:400.1',
        role: 'assistant',
        senderId: 'slack-north:B_NORTH',
        senderName: 'Quill',
        senderIsBot: true,
        text: [
          'Opened https://github.com/acme/analytics/pull/418 — fix attribution join.',
          'Saved /workspace/group/reports/summary.md',
          'Ignored: /workspace/group/.env /workspace/group/reports/alias.md /workspace/group/reports/changes.diff /workspace/group/reports/escape.md /workspace/group/../../etc/passwd',
        ].join('\n'),
        sentAt: fresh,
      },
      undefined,
    );

    const mina = await createDevice('slack-north:U_MINA', 'Mina');
    const pat = await createDevice('slack-south:U_PAT', 'Pat');

    const desk = JSON.parse((await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } })).body);
    expect(desk.threads).toHaveLength(1);
    const thread = desk.threads[0];
    expect(thread.approvals).toEqual([]);
    expect(thread.lane).toBe('ready_to_review');
    expect(thread.prs).toHaveLength(1);
    expect(thread.prs[0]).toMatchObject({
      repo: 'acme/analytics',
      number: 418,
      url: 'https://github.com/acme/analytics/pull/418',
    });
    // Desk list omits artifact names/sizes/mtimes; artifacts come only from the freshly checked thread read.
    expect('artifacts' in thread).toBe(false);

    const msgs = JSON.parse(
      (
        await req('GET', `/v1/desk/threads/${thread.threadKey}/messages`, {
          headers: { authorization: `Bearer ${mina.key}` },
        })
      ).body,
    );
    expect(msgs.artifacts).toHaveLength(1);
    expect(msgs.artifacts[0].name).toBe('summary.md');

    const artRes = await req('GET', `/v1/desk/threads/${thread.threadKey}/artifacts/${msgs.artifacts[0].id}`, {
      headers: { authorization: `Bearer ${mina.key}` },
    });
    expect(artRes.status).toBe(200);
    expect(artRes.headers['x-content-type-options']).toBe('nosniff');
    expect(artRes.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
    expect(artRes.body).toContain('Variance: 0.14%');
    expect(artRes.body).not.toContain('sk-ant-api03');

    // Cross-workspace user gets 404 on the same artifact.
    const crossArt = await req('GET', `/v1/desk/threads/${thread.threadKey}/artifacts/${msgs.artifacts[0].id}`, {
      headers: { authorization: `Bearer ${pat.key}` },
    });
    expect(crossArt.status).toBe(404);
  });

  it('serves GET /desk with matching SHA-256 CSP, no external scripts, and valid JS', async () => {
    const res = await req('GET', '/desk');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(res.headers['x-robots-tag']).toBe('noindex');
    expect(res.headers['cache-control']).toBe('no-store');
    const script = /<script>([\s\S]*)<\/script>/.exec(res.body)?.[1] ?? '';
    const style = /<style>([\s\S]*)<\/style>/.exec(res.body)?.[1] ?? '';
    expect(() => new vm.Script(script)).not.toThrow();
    const sha = (s: string) => `'sha256-${createHash('sha256').update(s).digest('base64')}'`;
    const csp = String(res.headers['content-security-policy']);
    expect(csp).toContain(`script-src ${sha(script)}`);
    expect(csp).toContain(`style-src ${sha(style)}`);
    expect(csp).not.toContain('unsafe');
  });

  async function seedChannel(opts: {
    mgId: string;
    channelId: string;
    name: string;
    agentGroupId?: string;
    channelType?: string;
    visibleToMina?: boolean;
    at?: string;
  }) {
    const at = opts.at ?? new Date(Date.now() - 60_000).toISOString();
    const channelType = opts.channelType ?? 'slack-north';
    const platformId = `slack:${opts.channelId}`;
    await createMessagingGroup({
      id: opts.mgId,
      channel_type: channelType,
      platform_id: platformId,
      name: opts.name,
      is_group: 1,
      unknown_sender_policy: 'strict',
      created_at: at,
    });
    if (opts.agentGroupId !== undefined) {
      await createMessagingGroupAgent({
        id: `mga-${opts.mgId}-${opts.agentGroupId}`,
        messaging_group_id: opts.mgId,
        agent_group_id: opts.agentGroupId,
        engage_mode: 'mention',
        engage_pattern: null,
        sender_scope: 'all',
        ignored_message_policy: 'drop',
        session_mode: 'per-thread',
        priority: 0,
        default_model: null,
        default_effort: null,
        default_tone: null,
        instructions_profile: null,
        created_at: at,
      });
    }
    if (opts.visibleToMina !== false) H.visible.add(`${opts.channelId}:U_MINA`);
    return { platformId, at };
  }

  it('blocks artifact roots with a symlinked artifacts/ leaf or symlinked parent workgroup dir', async () => {
    const { platformId, at } = await seedChannel({
      mgId: 'mg-art-root',
      channelId: 'C_ART_ROOT',
      name: '#art-root',
      agentGroupId: 'ag-quiet',
    });
    const threadId = `${platformId}:101.1`;
    const southWg = workgroupSharedDir('sunridge', H.dataDir);
    fs.mkdirSync(path.join(southWg, 'artifacts'), { recursive: true });
    fs.writeFileSync(path.join(southWg, 'foreign-leaf.md'), '# Leaf Escape\n', 'utf8');
    fs.writeFileSync(path.join(southWg, 'artifacts', 'foreign-parent.md'), '# Parent Escape\n', 'utf8');

    // Case A: direct artifacts/ symlink inside northstar -> sunridge.
    const northWg = workgroupSharedDir('northstar', H.dataDir);
    fs.mkdirSync(northWg, { recursive: true });
    fs.symlinkSync(southWg, path.join(northWg, 'artifacts'));

    await createSession({
      id: 'sess-art-root',
      agent_group_id: 'ag-quiet',
      messaging_group_id: 'mg-art-root',
      thread_id: threadId,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: at,
      created_at: at,
    });
    archiveMessage(
      {
        id: 'msg-art-root',
        agentGroupId: 'ag-quiet',
        messagingGroupId: 'mg-art-root',
        channelType: 'slack-north',
        channelName: '#art-root',
        platformId,
        threadId,
        role: 'assistant',
        senderId: 'slack-north:B_NORTH',
        senderName: 'Quill',
        senderIsBot: true,
        text: 'Refs: /workspace/workgroup/artifacts/foreign-leaf.md /workspace/workgroup/artifacts/foreign-parent.md',
        sentAt: at,
      },
      undefined,
    );

    const mina = await createDevice('slack-north:U_MINA', 'Mina');
    const desk = JSON.parse((await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } })).body);
    const tk = desk.threads[0].threadKey;
    const leafMsgs = JSON.parse(
      (await req('GET', `/v1/desk/threads/${tk}/messages`, { headers: { authorization: `Bearer ${mina.key}` } })).body,
    );
    expect(leafMsgs.artifacts).toEqual([]);

    // Case B: workgroups/northstar itself is a symlink -> workgroups/sunridge (which has an ordinary artifacts/ dir).
    fs.rmSync(northWg, { recursive: true, force: true });
    fs.symlinkSync(southWg, northWg);
    const parentMsgs = JSON.parse(
      (await req('GET', `/v1/desk/threads/${tk}/messages`, { headers: { authorization: `Bearer ${mina.key}` } })).body,
    );
    expect(parentMsgs.artifacts).toEqual([]);
  });

  it('refuses artifact reads when descriptor path lookup is unavailable (no pathname fallback)', async () => {
    const { platformId, at } = await seedChannel({
      mgId: 'mg-art-fd',
      channelId: 'C_ART_FD',
      name: '#art-fd',
      agentGroupId: 'ag-quiet',
    });
    const threadId = `${platformId}:102.1`;
    const reportsDir = path.join(H.groupsDir, 'northstar-quill', 'reports');
    fs.mkdirSync(reportsDir, { recursive: true });
    fs.writeFileSync(path.join(reportsDir, 'note.md'), '# Verified\n', 'utf8');

    await createSession({
      id: 'sess-art-fd',
      agent_group_id: 'ag-quiet',
      messaging_group_id: 'mg-art-fd',
      thread_id: threadId,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: at,
      created_at: at,
    });
    archiveMessage(
      {
        id: 'msg-art-fd',
        agentGroupId: 'ag-quiet',
        messagingGroupId: 'mg-art-fd',
        channelType: 'slack-north',
        channelName: '#art-fd',
        platformId,
        threadId,
        role: 'assistant',
        senderId: 'slack-north:B_NORTH',
        senderName: 'Quill',
        senderIsBot: true,
        text: 'Saved /workspace/group/reports/note.md',
        sentAt: at,
      },
      undefined,
    );

    const mina = await createDevice('slack-north:U_MINA', 'Mina');
    const desk = JSON.parse((await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } })).body);
    const { threadKey } = desk.threads[0];
    const msgs = JSON.parse(
      (
        await req('GET', `/v1/desk/threads/${threadKey}/messages`, {
          headers: { authorization: `Bearer ${mina.key}` },
        })
      ).body,
    );
    const { artifacts } = msgs;
    expect(artifacts).toHaveLength(1);

    const readlinkSpy = vi.spyOn(fs, 'readlinkSync').mockImplementation(() => {
      throw new Error('ENOENT');
    });
    try {
      const res = await req('GET', `/v1/desk/threads/${threadKey}/artifacts/${artifacts[0].id}`, {
        headers: { authorization: `Bearer ${mina.key}` },
      });
      expect(res.status).toBe(404);
    } finally {
      readlinkSpy.mockRestore();
    }
  });

  it('derives artifact content-type, name, and secret scrubbing from opened realpath rather than alias suffix', async () => {
    const { platformId, at } = await seedChannel({
      mgId: 'mg-art-alias',
      channelId: 'C_ART_ALIAS',
      name: '#art-alias',
      agentGroupId: 'ag-quiet',
    });
    const threadId = `${platformId}:103.1`;
    const reportsDir = path.join(H.groupsDir, 'northstar-quill', 'reports');
    fs.mkdirSync(reportsDir, { recursive: true });
    fs.writeFileSync(
      path.join(reportsDir, 'creds.json'),
      JSON.stringify({ apiKey: 'sk-ant-api03-aliassecretvalue1234567890' }),
      'utf8',
    );
    fs.symlinkSync(path.join(reportsDir, 'creds.json'), path.join(reportsDir, 'chart.png'));

    await createSession({
      id: 'sess-art-alias',
      agent_group_id: 'ag-quiet',
      messaging_group_id: 'mg-art-alias',
      thread_id: threadId,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: at,
      created_at: at,
    });
    archiveMessage(
      {
        id: 'msg-art-alias',
        agentGroupId: 'ag-quiet',
        messagingGroupId: 'mg-art-alias',
        channelType: 'slack-north',
        channelName: '#art-alias',
        platformId,
        threadId,
        role: 'assistant',
        senderId: 'slack-north:B_NORTH',
        senderName: 'Quill',
        senderIsBot: true,
        text: 'Image alias: /workspace/group/reports/chart.png',
        sentAt: at,
      },
      undefined,
    );

    const mina = await createDevice('slack-north:U_MINA', 'Mina');
    const desk = JSON.parse((await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } })).body);
    const { threadKey } = desk.threads[0];
    const msgs = JSON.parse(
      (
        await req('GET', `/v1/desk/threads/${threadKey}/messages`, {
          headers: { authorization: `Bearer ${mina.key}` },
        })
      ).body,
    );
    const { artifacts } = msgs;
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0].name).toBe('creds.json');
    expect(artifacts[0].contentType).toContain('application/json');

    const res = await req('GET', `/v1/desk/threads/${threadKey}/artifacts/${artifacts[0].id}`, {
      headers: { authorization: `Bearer ${mina.key}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.body).not.toContain('sk-ant-api03');
  });

  it('omits artifact text previews from Desk list and rejects artifact GET immediately on channel revocation', async () => {
    const { platformId, at } = await seedChannel({
      mgId: 'mg-art-revoke',
      channelId: 'C_ART_REVOKE',
      name: '#art-revoke',
      agentGroupId: 'ag-quiet',
    });
    const threadId = `${platformId}:104.1`;
    const reportsDir = path.join(H.groupsDir, 'northstar-quill', 'reports');
    fs.mkdirSync(reportsDir, { recursive: true });
    fs.writeFileSync(path.join(reportsDir, 'brief.md'), 'Confidential forecast body\n', 'utf8');

    await createSession({
      id: 'sess-art-revoke',
      agent_group_id: 'ag-quiet',
      messaging_group_id: 'mg-art-revoke',
      thread_id: threadId,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: at,
      created_at: at,
    });
    archiveMessage(
      {
        id: 'msg-art-revoke',
        agentGroupId: 'ag-quiet',
        messagingGroupId: 'mg-art-revoke',
        channelType: 'slack-north',
        channelName: '#art-revoke',
        platformId,
        threadId,
        role: 'assistant',
        senderId: 'slack-north:B_NORTH',
        senderName: 'Quill',
        senderIsBot: true,
        text: 'Brief: /workspace/group/reports/brief.md',
        sentAt: at,
      },
      undefined,
    );

    const mina = await createDevice('slack-north:U_MINA', 'Mina');
    // Warm the positive visibility cache via /v1/desk: list must not include artifact names, sizes, times, or previews.
    const desk = JSON.parse((await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } })).body);
    const { threadKey } = desk.threads[0];
    expect('artifacts' in desk.threads[0]).toBe(false);
    expect(JSON.stringify(desk)).not.toContain('brief.md');
    expect(JSON.stringify(desk)).not.toContain('Confidential forecast body');

    // Freshly checked thread read lists the artifact while access holds.
    const msgs = JSON.parse(
      (
        await req('GET', `/v1/desk/threads/${threadKey}/messages`, {
          headers: { authorization: `Bearer ${mina.key}` },
        })
      ).body,
    );
    expect(msgs.artifacts).toHaveLength(1);

    // Revoke Mina's channel visibility while the 10-minute list cache is still warm -> both thread read and artifact GET return 404.
    H.visible.delete('C_ART_REVOKE:U_MINA');
    const afterRevokeList = JSON.parse(
      (await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } })).body,
    );
    expect(JSON.stringify(afterRevokeList)).not.toContain('brief.md');
    expect(JSON.stringify(afterRevokeList)).not.toContain('Confidential forecast body');
    const afterRevokeMsgs = await req('GET', `/v1/desk/threads/${threadKey}/messages`, {
      headers: { authorization: `Bearer ${mina.key}` },
    });
    expect(afterRevokeMsgs.status).toBe(404);
    const afterRevokeGet = await req('GET', `/v1/desk/threads/${threadKey}/artifacts/${msgs.artifacts[0].id}`, {
      headers: { authorization: `Bearer ${mina.key}` },
    });
    expect(afterRevokeGet.status).toBe(404);
  });

  it('opens each artifact once on GET and rejects allowlisted-extension traversal at openContainedFile containment', async () => {
    const { platformId, at } = await seedChannel({
      mgId: 'mg-art-once',
      channelId: 'C_ART_ONCE',
      name: '#art-once',
      agentGroupId: 'ag-quiet',
    });
    const threadId = `${platformId}:105.1`;
    const reportsDir = path.join(H.groupsDir, 'northstar-quill', 'reports');
    fs.mkdirSync(reportsDir, { recursive: true });
    fs.writeFileSync(path.join(reportsDir, 'ok.md'), '# Allowed\n', 'utf8');
    const outsideDir = path.join(H.groupsDir, 'outside-sibling');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'leak.md'), '# Outside\n', 'utf8');
    fs.symlinkSync(outsideDir, path.join(reportsDir, 'sub'));

    await createSession({
      id: 'sess-art-once',
      agent_group_id: 'ag-quiet',
      messaging_group_id: 'mg-art-once',
      thread_id: threadId,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: at,
      created_at: at,
    });
    archiveMessage(
      {
        id: 'msg-art-once',
        agentGroupId: 'ag-quiet',
        messagingGroupId: 'mg-art-once',
        channelType: 'slack-north',
        channelName: '#art-once',
        platformId,
        threadId,
        role: 'assistant',
        senderId: 'slack-north:B_NORTH',
        senderName: 'Quill',
        senderIsBot: true,
        text: 'Allowed: /workspace/group/reports/ok.md\nTraversal: /workspace/group/reports/sub/leak.md',
        sentAt: at,
      },
      undefined,
    );

    const mina = await createDevice('slack-north:U_MINA', 'Mina');
    const desk = JSON.parse((await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } })).body);
    const { threadKey } = desk.threads[0];
    const msgsSpy = vi.spyOn(fs, 'openSync');
    const msgs = JSON.parse(
      (
        await req('GET', `/v1/desk/threads/${threadKey}/messages`, {
          headers: { authorization: `Bearer ${mina.key}` },
        })
      ).body,
    );
    const reachedContainment = msgsSpy.mock.calls.some(([p]) =>
      String(p).endsWith(path.join('reports', 'sub', 'leak.md')),
    );
    msgsSpy.mockRestore();
    expect(reachedContainment).toBe(true);
    expect(msgs.artifacts.map((a: { name: string }) => a.name)).toEqual(['ok.md']);

    const getSpy = vi.spyOn(fs, 'openSync');
    const artRes = await req('GET', `/v1/desk/threads/${threadKey}/artifacts/${msgs.artifacts[0].id}`, {
      headers: { authorization: `Bearer ${mina.key}` },
    });
    const opensOfOk = getSpy.mock.calls.filter(([p]) => String(p).endsWith(path.join('reports', 'ok.md')));
    getSpy.mockRestore();
    expect(artRes.status).toBe(200);
    expect(opensOfOk).toHaveLength(1);
  });

  it('scopes asks by delivery route across shared task anchors without altering Ask.threadId for child tasks', async () => {
    const pub = await seedChannel({
      mgId: 'mg-ask-pub',
      channelId: 'C_ASK_PUB',
      name: '#ask-pub',
      agentGroupId: 'ag-quiet',
    });
    await seedChannel({
      mgId: 'mg-ask-priv',
      channelId: 'C_ASK_PRIV',
      name: '#ask-priv',
      agentGroupId: 'ag-quiet',
      visibleToMina: false,
      at: pub.at,
    });

    await createSession({
      id: 'sess-ask-shared',
      agent_group_id: 'ag-quiet',
      messaging_group_id: null,
      thread_id: 'task:ask-shared',
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: pub.at,
      created_at: pub.at,
    });
    await getDb().run(
      `INSERT INTO task_thread_anchors (session_id, channel_type, platform_id, thread_platform_id, created_at)
       VALUES ('sess-ask-shared', 'slack-north', 'slack:C_ASK_PUB', '701.1', ?),
              ('sess-ask-shared', 'slack-north', 'slack:C_ASK_PRIV', '801.1', ?)`,
      pub.at,
      pub.at,
    );
    archiveMessage(
      {
        id: 'msg-ask-pub-anchor',
        agentGroupId: 'ag-quiet',
        messagingGroupId: 'mg-ask-pub',
        channelType: 'slack-north',
        channelName: '#ask-pub',
        platformId: 'slack:C_ASK_PUB',
        threadId: 'slack:C_ASK_PUB:701.1',
        role: 'assistant',
        senderId: 'slack-north:B_NORTH',
        senderName: 'Quill',
        senderIsBot: true,
        text: 'Public anchor post',
        sentAt: pub.at,
      },
      undefined,
    );
    await getDb().run(
      `INSERT INTO work_outcome_receipts
         (workgroup_id, work_item, message_id, session_id, state, platform_message_id, channel_type, platform_id, thread_id, content, created_at, updated_at, delivered_at)
       VALUES ('northstar', 'wi-priv', 'out-priv', 'sess-ask-shared', 'delivered', '801.2', 'slack-north', 'slack:C_ASK_PRIV', 'slack:C_ASK_PRIV:801.1', ?, ?, ?, ?),
              ('northstar', 'wi-pub', 'out-pub', 'sess-ask-shared', 'delivered', '701.2', 'slack-north', 'slack:C_ASK_PUB', 'slack:C_ASK_PUB:701.1', ?, ?, ?, ?)`,
      JSON.stringify({ reporting: { outcome: { needsYou: 'Private secret escalation' } } }),
      pub.at,
      pub.at,
      pub.at,
      JSON.stringify({ reporting: { outcome: { needsYou: 'Public confirmation needed' } } }),
      pub.at,
      pub.at,
      pub.at,
    );

    // Child task awaiting input whose parent is in a Slack thread: existing Ask.threadId stays the child's thread_id.
    await createSession({
      id: 'sess-ask-parent',
      agent_group_id: 'ag-quiet',
      messaging_group_id: 'mg-ask-pub',
      thread_id: 'slack:C_ASK_PUB:702.1',
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: pub.at,
      created_at: pub.at,
    });
    await createSession({
      id: 'sess-ask-child',
      agent_group_id: 'ag-quiet',
      messaging_group_id: null,
      thread_id: 'task:child-ask-1',
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: pub.at,
      created_at: pub.at,
    });
    await getDb().run(
      `INSERT INTO tasks (task_id, idempotency_key, parent_session_id, parent_agent_group_id, child_session_id, status,
         task_content, request_hash, needs_input, steer_question, needs_input_at, admitted_at, created_at)
       VALUES ('task-child-1', 'ik-1', 'sess-ask-parent', 'ag-quiet', 'sess-ask-child', 'running', 'content', 'hash-1', 1, 'Need budget sign-off', ?, ?, ?)`,
      pub.at,
      pub.at,
      pub.at,
    );

    const allAsks = await listAsks({ nowMs: Date.now() });
    const childAsk = allAsks.find((a) => a.sessionId === 'sess-ask-child');
    expect(childAsk).toBeDefined();
    expect(childAsk?.threadId).toBe('task:child-ask-1');
    // Public Ask shape (used by `ncl asks list` JSON & table) must remain identical to main (no extra route keys).
    expect('deliveryPlatformId' in (childAsk as unknown as Record<string, unknown>)).toBe(false);
    expect('deliveryThreadId' in (childAsk as unknown as Record<string, unknown>)).toBe(false);

    const routedAsks = await listAsksWithRoutes({ nowMs: Date.now() });
    const routedChild = routedAsks.find((a) => a.sessionId === 'sess-ask-child');
    expect(routedChild?.deliveryPlatformId).toBe('slack:C_ASK_PUB');
    expect(routedChild?.deliveryThreadId).toBe('slack:C_ASK_PUB:702.1');

    const mina = await createDevice('slack-north:U_MINA', 'Mina');
    const desk = JSON.parse(
      (await req('GET', '/v1/desk?hideCron=false', { headers: { authorization: `Bearer ${mina.key}` } })).body,
    );
    const pubCard = desk.threads.find(
      (t: { channelName: string | null; asks: Array<{ text: string }> }) =>
        t.channelName === '#ask-pub' && t.asks.some((a) => a.text === 'Public confirmation needed'),
    );
    expect(pubCard).toBeDefined();
    expect(pubCard.asks.map((a: { text: string }) => a.text)).toEqual(['Public confirmation needed']);
  });

  it('requires both valid platformId and valid threadId to match a checklist', async () => {
    const { platformId, at } = await seedChannel({
      mgId: 'mg-chk',
      channelId: 'C_CHK',
      name: '#chk',
      agentGroupId: 'ag-quiet',
    });

    // Root card (thread_id = null) with a checklist having platformId present but threadId omitted/null -> must NOT match.
    await createSession({
      id: 'sess-chk-root',
      agent_group_id: 'ag-quiet',
      messaging_group_id: 'mg-chk',
      thread_id: null,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: at,
      created_at: at,
    });
    await getDb().run('UPDATE sessions SET title = ? WHERE id = ?', 'Root Card', 'sess-chk-root');
    H.taskLists.set('sess-chk-root', {
      at,
      title: 'Missing threadId list',
      platformId,
      threadId: null,
      finished: false,
      stale: false,
      done: 0,
      total: 1,
      items: [{ text: 'Unrouted root step', status: 'open', waitingOn: null }],
    });

    // Threaded card with both platformId and threadId matching -> positive control matches.
    await createSession({
      id: 'sess-chk-thread',
      agent_group_id: 'ag-quiet',
      messaging_group_id: 'mg-chk',
      thread_id: `${platformId}:303.1`,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: at,
      created_at: at,
    });
    await getDb().run('UPDATE sessions SET title = ? WHERE id = ?', 'Routed Thread Card', 'sess-chk-thread');
    H.taskLists.set('sess-chk-thread', {
      at,
      title: 'Explicit route list',
      platformId,
      threadId: `${platformId}:303.1`,
      finished: false,
      stale: false,
      done: 1,
      total: 2,
      items: [
        { text: 'Done step', status: 'done', waitingOn: null },
        { text: 'Next step', status: 'open', waitingOn: null },
      ],
    });

    const mina = await createDevice('slack-north:U_MINA', 'Mina');
    const desk = JSON.parse((await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } })).body);
    const rootCard = desk.threads.find((t: { title: string }) => t.title === 'Root Card');
    const threadCard = desk.threads.find((t: { title: string }) => t.title === 'Routed Thread Card');
    expect(rootCard?.checklist).toBeNull();
    expect(threadCard?.checklist?.total).toBe(2);
  });

  it('derives Desk titles, search matches, and approval reopening strictly from post-visibility rows', async () => {
    const older = new Date(Date.now() - 120_000).toISOString();
    const newer = new Date(Date.now() - 30_000).toISOString();
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60_000).toISOString();
    const channelId = 'C_VIS_SCOPE';
    const platformId = `slack:${channelId}`;
    const threadId = `${platformId}:601.1`;

    // Add a second sibling bot channel_type (`slack-north-b`) on the same Slack channel where whoCanSee FAILS for Mina.
    const botB = { userId: 'B_NORTH_B', username: 'vesper', displayName: 'Vesper', teamId: 'T_NORTH' };
    registerSlackBot('slack-north-b', botB);
    try {
      await createAgentGroup({
        id: 'ag-hidden-vis',
        name: 'Vesper',
        folder: 'northstar-vesper',
        agent_provider: null,
        created_at: older,
      });
      await getDb().run("UPDATE agent_groups SET workgroup_id = 'northstar' WHERE id = 'ag-hidden-vis'");
      await addMember({
        user_id: 'slack-north:U_MINA',
        agent_group_id: 'ag-hidden-vis',
        added_by: null,
        added_at: older,
      });

      await seedChannel({
        mgId: 'mg-vis-a',
        channelId,
        name: '#vis-scope',
        agentGroupId: 'ag-quiet',
        channelType: 'slack-north',
        visibleToMina: false,
        at: older,
      });
      await seedChannel({
        mgId: 'mg-vis-b',
        channelId,
        name: '#vis-scope',
        agentGroupId: 'ag-hidden-vis',
        channelType: 'slack-north-b',
        visibleToMina: false,
        at: older,
      });
      // Wire ag-voice to mg-vis-a, then mark ag-voice owner_only.
      await createMessagingGroupAgent({
        id: 'mga-vis-owner',
        messaging_group_id: 'mg-vis-a',
        agent_group_id: 'ag-voice',
        engage_mode: 'mention',
        engage_pattern: null,
        sender_scope: 'all',
        ignored_message_policy: 'drop',
        session_mode: 'per-thread',
        priority: 0,
        default_model: null,
        default_effort: null,
        default_tone: null,
        instructions_profile: null,
        created_at: older,
      });
      const voiceDir = path.join(H.groupsDir, 'northstar-nora');
      fs.mkdirSync(voiceDir, { recursive: true });
      fs.writeFileSync(path.join(voiceDir, 'container.json'), JSON.stringify({ owner_only: true }), 'utf8');

      // Mina passes whoCanSee ONLY on slack-north (not slack-north-b).
      H.visible.add(`${channelId}:slack-north:U_MINA`);

      await createSession({
        id: 'sess-vis-ok',
        agent_group_id: 'ag-quiet',
        messaging_group_id: 'mg-vis-a',
        thread_id: threadId,
        agent_provider: null,
        status: 'active',
        container_status: 'stopped',
        last_active: older,
        created_at: older,
      });
      await createSession({
        id: 'sess-vis-fail-platform',
        agent_group_id: 'ag-hidden-vis',
        messaging_group_id: 'mg-vis-b',
        thread_id: threadId,
        agent_provider: null,
        status: 'active',
        container_status: 'stopped',
        last_active: newer,
        created_at: newer,
      });
      await createSession({
        id: 'sess-vis-owner-only',
        agent_group_id: 'ag-voice',
        messaging_group_id: 'mg-vis-a',
        thread_id: threadId,
        agent_provider: null,
        status: 'active',
        container_status: 'stopped',
        last_active: newer,
        created_at: newer,
      });
      await getDb().run('UPDATE sessions SET title = ? WHERE id = ?', 'Visible Quill Title', 'sess-vis-ok');
      await getDb().run('UPDATE sessions SET title = ? WHERE id = ?', 'FailedWiringSecret', 'sess-vis-fail-platform');
      await getDb().run('UPDATE sessions SET title = ? WHERE id = ?', 'OwnerOnlySecret', 'sess-vis-owner-only');

      // Aged session with ONLY a private admin DM approval (not visible to Mina) must NOT reappear in Desk.
      await createSession({
        id: 'sess-aged-priv-ap',
        agent_group_id: 'ag-quiet',
        messaging_group_id: 'mg-vis-a',
        thread_id: `${platformId}:602.1`,
        agent_provider: null,
        status: 'active',
        container_status: 'stopped',
        last_active: tenDaysAgo,
        created_at: tenDaysAgo,
      });
      await getDb().run(
        'UPDATE sessions SET title = ? WHERE id = ?',
        'Aged Private Approval Card',
        'sess-aged-priv-ap',
      );
      await getDb().run(
        `INSERT INTO pending_approvals
           (approval_id, session_id, agent_group_id, channel_type, request_id, action, payload, created_at, platform_id, thread_id, approver_user_id, status, title)
         VALUES ('ap-aged-priv', 'sess-aged-priv-ap', 'ag-quiet', 'slack-north', 'req-ap-priv', 'bash', '{}', ?, 'slack:D_ADMIN', NULL, 'slack-north:U_ADMIN', 'pending', 'Admin only')`,
        newer,
      );

      const mina = await createDevice('slack-north:U_MINA', 'Mina');
      const desk = JSON.parse(
        (await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } })).body,
      );
      expect(desk.threads).toHaveLength(1);
      expect(desk.threads[0].title).toBe('Visible Quill Title');
      expect(desk.threads[0].agents.map((a: { agentGroupId: string }) => a.agentGroupId)).toEqual(['ag-quiet']);

      // Search hitting excluded owner-only title or failed-whoCanSee wiring title must return 0 threads.
      const ownerSearch = JSON.parse(
        (await req('GET', '/v1/desk?q=OwnerOnlySecret', { headers: { authorization: `Bearer ${mina.key}` } })).body,
      );
      expect(ownerSearch.threads).toEqual([]);
      const failedWiringSearch = JSON.parse(
        (await req('GET', '/v1/desk?q=FailedWiringSecret', { headers: { authorization: `Bearer ${mina.key}` } })).body,
      );
      expect(failedWiringSearch.threads).toEqual([]);
    } finally {
      unregisterSlackBot('slack-north-b', botB);
    }
  });

  it('preserves legacy /v1/threads listing for owner-only voice agents while excluding them from Desk', async () => {
    const { platformId, at } = await seedChannel({
      mgId: 'mg-legacy-owner',
      channelId: 'C_LEGACY_OWNER',
      name: '#legacy-owner',
      agentGroupId: 'ag-voice',
    });
    const voiceDir = path.join(H.groupsDir, 'northstar-nora');
    fs.mkdirSync(voiceDir, { recursive: true });
    fs.writeFileSync(path.join(voiceDir, 'container.json'), JSON.stringify({ owner_only: true }), 'utf8');

    await createSession({
      id: 'sess-legacy-owner',
      agent_group_id: 'ag-voice',
      messaging_group_id: 'mg-legacy-owner',
      thread_id: `${platformId}:610.1`,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: at,
      created_at: at,
    });

    const mina = await createDevice('slack-north:U_MINA', 'Mina');
    const legacy = JSON.parse(
      (await req('GET', '/v1/threads', { headers: { authorization: `Bearer ${mina.key}` } })).body,
    );
    expect(legacy.threads).toHaveLength(1);
    const desk = JSON.parse((await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } })).body);
    expect(desk.threads).toEqual([]);
  });

  it('keeps legacy Discord reply preview cache key unchanged while isolating Desk previews', async () => {
    const dev = {
      id: 'dev-discord-cache',
      user_id: 'slack-north:U_MINA',
      label: null,
      key_hash: 'h',
      send_key_hash: null,
      created_at: NOW,
      last_used_at: null,
    };
    const threadA = {
      platformId: 'discord:G1:T1',
      threadId: 'discord:G1:T1:TH1',
      dm: false,
      starter: null,
      taskThreadStarters: [],
      agents: [{ sessionId: 's1', agentGroupId: 'ag-voice', channelType: 'discord', name: 'Nora' }],
    };
    const threadAB = {
      ...threadA,
      agents: [...threadA.agents, { sessionId: 's2', agentGroupId: 'ag-quiet', channelType: 'discord', name: 'Quill' }],
    };
    // Legacy call caches by [device.id, platformId, threadId] (so adding an agent returns the exact same cached Promise).
    const legacyFirst = shownDiscordReplyTarget(threadA, dev);
    const legacySecond = shownDiscordReplyTarget(threadAB, dev);
    expect(legacySecond).toBe(legacyFirst);
    // Desk uses its own scoped cache key and does not return or overwrite the legacy entry.
    const deskFirst = shownDiscordReplyTarget(threadAB, dev, 'desk');
    expect(deskFirst).not.toBe(legacyFirst);
    await Promise.all([legacyFirst, deskFirst]);
  });

  it('reopens aged-out ordinary threads and aged-out task anchors on a visible pending approval', async () => {
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60_000).toISOString();
    const nineDaysAgo = new Date(Date.now() - 9 * 24 * 60 * 60_000).toISOString();
    const fresh = new Date(Date.now() - 10_000).toISOString();
    const { platformId } = await seedChannel({
      mgId: 'mg-aged-ap',
      channelId: 'C_AGED_AP',
      name: '#aged-ap',
      agentGroupId: 'ag-quiet',
      at: tenDaysAgo,
    });

    // Aged ordinary thread.
    await createSession({
      id: 'sess-aged-ord',
      agent_group_id: 'ag-quiet',
      messaging_group_id: 'mg-aged-ap',
      thread_id: `${platformId}:901.1`,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: tenDaysAgo,
      created_at: tenDaysAgo,
    });
    await getDb().run('UPDATE sessions SET title = ? WHERE id = ?', 'Aged Ordinary Thread', 'sess-aged-ord');

    // Aged task anchor (10 days old, open in archive).
    await createSession({
      id: 'sess-aged-task',
      agent_group_id: 'ag-quiet',
      messaging_group_id: null,
      thread_id: 'task:aged-anchor-1',
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: tenDaysAgo,
      created_at: tenDaysAgo,
    });
    await getDb().run(
      `INSERT INTO task_thread_anchors (session_id, channel_type, platform_id, thread_platform_id, created_at)
       VALUES ('sess-aged-task', 'slack-north', ?, '902.1', ?)`,
      platformId,
      tenDaysAgo,
    );
    archiveMessage(
      {
        id: 'msg-aged-anchor',
        agentGroupId: 'ag-quiet',
        messagingGroupId: 'mg-aged-ap',
        channelType: 'slack-north',
        channelName: '#aged-ap',
        platformId,
        threadId: `${platformId}:902.1`,
        role: 'assistant',
        senderId: 'slack-north:B_NORTH',
        senderName: 'Quill',
        senderIsBot: true,
        text: 'Aged task anchor update',
        sentAt: tenDaysAgo,
      },
      undefined,
    );

    await getDb().run(
      `INSERT INTO pending_approvals
         (approval_id, session_id, agent_group_id, channel_type, request_id, action, payload, created_at, platform_id, thread_id, approver_user_id, status, title)
       VALUES ('ap-aged-ord', 'sess-aged-ord', 'ag-quiet', 'slack-north', 'req-ord', 'bash', '{}', ?, ?, ?, 'slack-north:U_MINA', 'pending', 'Approve aged ord'),
              ('ap-aged-task', 'sess-aged-task', 'ag-quiet', 'slack-north', 'req-task', 'bash', '{}', ?, ?, ?, 'slack-north:U_MINA', 'pending', 'Approve aged task')`,
      fresh,
      platformId,
      `${platformId}:901.1`,
      fresh,
      platformId,
      `${platformId}:902.1`,
    );

    const mina = await createDevice('slack-north:U_MINA', 'Mina');
    const first = JSON.parse((await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } })).body);
    const ordCard = first.threads.find((t: { title: string }) => t.title === 'Aged Ordinary Thread');
    const taskCard = first.threads.find((t: { approvals: Array<{ approvalId: string }> }) =>
      t.approvals.some((a) => a.approvalId === 'ap-aged-task'),
    );
    expect(ordCard?.lane).toBe('waiting_on_you');
    expect(taskCard?.lane).toBe('waiting_on_you');

    // Even when both were previously marked Done 9 days ago, the fresh approval reopens both.
    await getDb().run(
      `INSERT INTO desk_triage (thread_key, user_id, state, at_activity, until_at, updated_at)
       VALUES (?, 'slack-north:U_MINA', 'done', ?, NULL, ?),
              (?, 'slack-north:U_MINA', 'done', ?, NULL, ?)`,
      ordCard.threadKey,
      tenDaysAgo,
      nineDaysAgo,
      taskCard.threadKey,
      tenDaysAgo,
      nineDaysAgo,
    );
    const reopened = JSON.parse(
      (await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } })).body,
    );
    expect(reopened.threads.find((t: { threadKey: string }) => t.threadKey === ordCard.threadKey)?.lane).toBe(
      'waiting_on_you',
    );
    expect(reopened.threads.find((t: { threadKey: string }) => t.threadKey === taskCard.threadKey)?.lane).toBe(
      'waiting_on_you',
    );
  });

  it('stores canonical ISO-8601 UTC triage watermarks when last_active is a naive SQLite timestamp', async () => {
    const { platformId } = await seedChannel({
      mgId: 'mg-utc',
      channelId: 'C_UTC',
      name: '#utc',
      agentGroupId: 'ag-quiet',
    });
    const naiveRecent = new Date(Date.now() - 3600_000).toISOString().replace('T', ' ').slice(0, 19);
    await createSession({
      id: 'sess-naive-utc',
      agent_group_id: 'ag-quiet',
      messaging_group_id: 'mg-utc',
      thread_id: `${platformId}:910.1`,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: naiveRecent,
      created_at: naiveRecent,
    });

    const mina = await createDevice('slack-north:U_MINA', 'Mina');
    const desk = JSON.parse((await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } })).body);
    const tk = desk.threads[0].threadKey;
    const doneRes = await req('POST', `/v1/desk/threads/${tk}/triage`, {
      headers: { authorization: `Bearer ${mina.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'done' }),
    });
    expect(doneRes.status).toBe(200);
    const row = await getDb().get<{ at_activity: string | null }>(
      'SELECT at_activity FROM desk_triage WHERE thread_key = ? AND user_id = ?',
      tk,
      'slack-north:U_MINA',
    );
    expect(row?.at_activity).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it('enforces timed snooze via hours or untilAt and refuses missing/null expiry', async () => {
    const { platformId, at } = await seedChannel({
      mgId: 'mg-snooze',
      channelId: 'C_SNOOZE',
      name: '#snooze',
      agentGroupId: 'ag-quiet',
    });
    await createSession({
      id: 'sess-snooze',
      agent_group_id: 'ag-quiet',
      messaging_group_id: 'mg-snooze',
      thread_id: `${platformId}:920.1`,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: at,
      created_at: at,
    });
    const mina = await createDevice('slack-north:U_MINA', 'Mina');
    const desk = JSON.parse((await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } })).body);
    const tk = desk.threads[0].threadKey;

    const missingExpiry = await req('POST', `/v1/desk/threads/${tk}/triage`, {
      headers: { authorization: `Bearer ${mina.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'snoozed' }),
    });
    expect(missingExpiry.status).toBe(400);
    expect(
      isTriageActive({ state: 'snoozed', at_activity: at, until_at: null, updated_at: at }, at, null, Date.now()),
    ).toBe(false);

    const hoursSnooze = await req('POST', `/v1/desk/threads/${tk}/triage`, {
      headers: { authorization: `Bearer ${mina.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'snoozed', hours: 4 }),
    });
    expect(hoursSnooze.status).toBe(200);
    const body = JSON.parse(hoursSnooze.body);
    expect(body.triage.untilAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Date.parse(body.triage.untilAt)).toBeGreaterThan(Date.now() + 3.5 * 3600_000);
  });

  it('uses __Host- HttpOnly cookies, checks Origin/Sec-Fetch-Site on all Desk routes including GETs, refuses replayed claims, and uses no Web Storage', async () => {
    const pageRes = await req('GET', '/desk');
    const script = /<script>([\s\S]*)<\/script>/.exec(pageRes.body)?.[1] ?? '';
    expect(script).not.toContain('localStorage');
    expect(script).not.toContain('sessionStorage');

    const mina = await createDevice('slack-north:U_MINA', 'Mina');
    const hostReadCookie = `__Host-nc_desk_r=${encodeURIComponent(JSON.stringify([{ id: mina.deviceId, k: mina.key }]))}`;

    // Missing Origin, Sec-Fetch-Site, and Referer must be refused (403) on Desk routes.
    const noOrigin = await req('GET', '/v1/desk', {
      omitOrigin: true,
      headers: { authorization: `Bearer ${mina.key}` },
    });
    expect(noOrigin.status).toBe(403);

    // Sibling preview origin (same-site cross-origin) must be refused (403) even on GETs (session & artifact) without rewriting cookies.
    const previewOriginSession = await req('GET', '/v1/desk/session', {
      headers: {
        cookie: `__Host-nc_desk_r=${encodeURIComponent(JSON.stringify([{ id: 'stale', k: 'nc_bad' }]))}`,
        origin: 'https://preview1.desk.example',
        'x-desk-request': '1',
      },
    });
    expect(previewOriginSession.status).toBe(403);
    expect(previewOriginSession.headers['set-cookie']).toBeUndefined();

    const sameSiteArtifact = await req('GET', '/v1/desk/threads/any/artifacts/12345678', {
      headers: { cookie: hostReadCookie, 'sec-fetch-site': 'same-site', 'x-desk-request': '1' },
    });
    expect(sameSiteArtifact.status).toBe(403);

    // Non-__Host- parent-domain cookie name is ignored by /v1/desk/session.
    const parentDomainAttempt = await req('GET', '/v1/desk/session', {
      headers: {
        cookie: `nc_desk_r=${encodeURIComponent(JSON.stringify([{ id: mina.deviceId, k: mina.key }]))}`,
        'sec-fetch-site': 'same-origin',
        'x-desk-request': '1',
      },
    });
    expect(parentDomainAttempt.status).toBe(200);
    expect(JSON.parse(parentDomainAttempt.body).pairings).toEqual([]);

    // Claiming a fresh reply claim sets __Host-nc_desk_s (30d persistent, Path=/, HttpOnly, Secure, SameSite=Strict, no Domain) and omits sendKey from JSON.
    const { claim } = issueClaim(mina.deviceId);
    const csrfBlocked = await req('POST', '/v1/desk/claim', {
      headers: {
        cookie: hostReadCookie,
        origin: 'https://app.desk.example',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ deviceId: mina.deviceId, claim }),
    });
    expect(csrfBlocked.status).toBe(403);

    const claimRes = await req('POST', '/v1/desk/claim', {
      headers: {
        cookie: hostReadCookie,
        origin: 'https://app.desk.example',
        'x-desk-request': '1',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ deviceId: mina.deviceId, claim }),
    });
    expect(claimRes.status).toBe(200);
    expect(claimRes.body).not.toContain('ncs_');
    const setCookies = ([] as string[]).concat(claimRes.headers['set-cookie'] ?? []);
    const sendCookie = setCookies.find((c) => c.startsWith('__Host-nc_desk_s='));
    expect(sendCookie).toBeDefined();
    expect(sendCookie).toContain('Path=/');
    expect(sendCookie).toContain('HttpOnly');
    expect(sendCookie).toContain('Secure');
    expect(sendCookie).toContain('SameSite=Strict');
    expect(sendCookie).toContain('Max-Age=2592000');
    expect(sendCookie).not.toMatch(/Domain=/i);

    // GET /v1/desk/session with both __Host- cookies returns only non-secret metadata.
    const sendCookiePair = sendCookie!.split(';')[0];
    const sessRes = await req('GET', '/v1/desk/session', {
      headers: {
        cookie: `${hostReadCookie}; ${sendCookiePair}`,
        'sec-fetch-site': 'same-origin',
        'x-desk-request': '1',
      },
    });
    expect(sessRes.status).toBe(200);
    expect(sessRes.body).not.toContain(mina.key);
    expect(sessRes.body).not.toContain('ncs_');
    expect(JSON.parse(sessRes.body).pairings).toEqual([
      expect.objectContaining({ id: mina.deviceId, userName: 'Mina', platform: 'slack', canSend: true }),
    ]);
  });

  it('refuses replayed Desk reply claims without issuing a second send cookie', async () => {
    const mina = await createDevice('slack-north:U_MINA', 'Mina');
    const { claim } = issueClaim(mina.deviceId);
    const first = await req('POST', '/v1/desk/claim', {
      headers: {
        authorization: `Bearer ${mina.key}`,
        origin: 'https://app.desk.example',
        'x-desk-request': '1',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ deviceId: mina.deviceId, claim }),
    });
    expect(first.status).toBe(200);

    const replay = await req('POST', '/v1/desk/claim', {
      headers: {
        authorization: `Bearer ${mina.key}`,
        origin: 'https://app.desk.example',
        'x-desk-request': '1',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ deviceId: mina.deviceId, claim }),
    });
    expect(replay.status).toBe(410);
    expect(replay.headers['set-cookie']).toBeUndefined();
  });

  it('clears the Desk claim input immediately before /v1/desk/claim resolves', async () => {
    const pageRes = await req('GET', '/desk');
    const script = /<script>([\s\S]*)<\/script>/.exec(pageRes.body)?.[1] ?? '';

    interface SimpleNode {
      tag: string;
      id: string;
      className: string;
      textContent: string;
      value: string;
      hidden: boolean;
      attrs: Record<string, string>;
      children: SimpleNode[];
      listeners: Record<string, Array<(ev: unknown) => void>>;
      onclick?: () => void;
      appendChild(c: SimpleNode): SimpleNode;
      remove(): void;
      addEventListener(type: string, fn: (ev: unknown) => void): void;
      setAttribute(k: string, v: string): void;
      getAttribute(k: string): string | null;
      querySelectorAll(sel: string): SimpleNode[];
    }
    const makeNode = (tag: string): SimpleNode => {
      let text = '';
      const node: SimpleNode = {
        tag,
        id: '',
        className: '',
        get textContent() {
          return text;
        },
        set textContent(v: string) {
          text = String(v);
          this.children = [];
        },
        value: '',
        hidden: false,
        attrs: {},
        children: [],
        listeners: {},
        appendChild(c) {
          this.children.push(c);
          return c;
        },
        remove() {},
        addEventListener(type, fn) {
          (this.listeners[type] ??= []).push(fn);
        },
        setAttribute(k, v) {
          this.attrs[k] = String(v);
        },
        getAttribute(k) {
          return Object.hasOwn(this.attrs, k) ? this.attrs[k] : null;
        },
        querySelectorAll() {
          return [];
        },
      };
      return node;
    };
    const walk = (root: SimpleNode, pred: (n: SimpleNode) => boolean): SimpleNode | null => {
      if (pred(root)) return root;
      for (const c of root.children) {
        const hit = walk(c, pred);
        if (hit) return hit;
      }
      return null;
    };
    const appRoot = makeNode('div');
    appRoot.id = 'app';
    const bodyNode = makeNode('body');
    const doc = {
      activeElement: null as SimpleNode | null,
      createElement: (tag: string) => makeNode(tag),
      createTextNode: (t: string) => {
        const n = makeNode('#text');
        n.textContent = t;
        return n;
      },
      getElementById: (id: string) => walk(appRoot, (n) => n.id === id),
      addEventListener: () => {},
      body: bodyNode,
    };
    const claimGate: { resolve?: (v: unknown) => void } = {};
    const fakeFetch = async (url: string) => {
      if (url === '/v1/desk/session') {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            pairings: [{ id: 'dev-1', label: 'Mina', userName: 'Mina', platform: 'slack', canSend: false }],
          }),
        };
      }
      if (url === '/v1/desk/claim') {
        return await new Promise((resolve) => {
          claimGate.resolve = resolve;
        });
      }
      return {
        status: 200,
        ok: true,
        json: async () => ({
          threads: [],
          workgroups: [],
          channels: [],
          agents: [],
          counts: { waiting_on_you: 0, ready_to_review: 0, half_baked: 0, in_flight: 0, snoozed: 0, done: 0 },
          hiddenCronCount: 0,
        }),
      };
    };
    const ctx = vm.createContext({
      document: doc,
      window: {},
      fetch: fakeFetch,
      URLSearchParams,
      URL,
      Map,
      Set,
      Promise,
      Date,
      Math,
      JSON,
      Array,
      Object,
      String,
      Number,
      Boolean,
      RegExp,
      Uint8Array,
      crypto: { getRandomValues: (b: Uint8Array) => b.fill(1) },
      setTimeout,
      clearTimeout,
      setInterval: () => 1,
      clearInterval: () => {},
      location: { host: 'app.desk.example', hash: '' },
    });
    vm.runInContext(script, ctx);
    await new Promise((r) => setTimeout(r, 30));

    const wsBtn = walk(appRoot, (n) => n.tag === 'button' && n.textContent.includes('Pair'));
    expect(wsBtn).not.toBeNull();
    wsBtn!.listeners.click?.forEach((fn) => fn({}));

    const claimBtn = walk(bodyNode, (n) => n.tag === 'button' && n.textContent === 'Claim send key');
    const claimRow = walk(bodyNode, (n) => n.children.includes(claimBtn!));
    const claimInput = claimRow?.children.find((n) => n.tag === 'input');
    const claimSelect = claimRow?.children.find((n) => n.tag === 'select');
    expect(claimBtn).not.toBeNull();
    expect(claimInput).toBeDefined();
    expect(claimSelect).toBeDefined();

    claimSelect!.value = 'dev-1';
    claimInput!.value = `https://app.desk.example/replies#${'a'.repeat(43)}`;
    claimBtn!.listeners.click?.forEach((fn) => fn({}));

    // While /v1/desk/claim is still pending, the pasted claim must already be cleared from the input.
    expect(claimInput!.value).toBe('');
    claimGate.resolve?.({ status: 200, ok: true, json: async () => ({ canSend: true }) });
    await new Promise((r) => setTimeout(r, 20));
  });

  it('routes all Desk and mobile device-key checks through the single authenticate validator', async () => {
    const httpSrc = fs.readFileSync(path.join(process.cwd(), 'src/modules/mobile/http.ts'), 'utf8');
    const nonImportLines = httpSrc
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('import '))
      .join('\n');
    expect(nonImportLines.match(/\bfindDeviceByKey\b/g)).toHaveLength(1);
    expect(nonImportLines.match(/\bfindDeviceBySendKey\b/g)).toHaveLength(1);

    const mina = await createDevice('slack-north:U_MINA', 'Mina');
    const hostReadCookie = `__Host-nc_desk_r=${encodeURIComponent(JSON.stringify([{ id: mina.deviceId, k: mina.key }]))}`;
    await deleteDevice(mina.deviceId);
    const revokedBearer = await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } });
    const revokedCookie = await req('GET', '/v1/desk', {
      headers: { cookie: hostReadCookie, 'x-desk-request': '1' },
    });
    expect(revokedBearer.status).toBe(401);
    expect(revokedCookie.status).toBe(401);
  });

  it('preserves composer drafts on live re-rendered DOM nodes across polls and never copies drafts when selection shifts', async () => {
    const pageRes = await req('GET', '/desk');
    const script = /<script>([\s\S]*)<\/script>/.exec(pageRes.body)?.[1] ?? '';

    interface FakeNode {
      tag: string;
      id: string;
      className: string;
      textContent: string;
      value: string;
      hidden: boolean;
      selectionStart: number;
      selectionEnd: number;
      attrs: Record<string, string>;
      children: FakeNode[];
      listeners: Record<string, Array<(ev: unknown) => void>>;
      appendChild(c: FakeNode): FakeNode;
      addEventListener(type: string, fn: (ev: unknown) => void): void;
      setAttribute(k: string, v: string): void;
      getAttribute(k: string): string | null;
      focus(): void;
      setSelectionRange(a: number, b: number): void;
      querySelectorAll(sel: string): FakeNode[];
    }
    const makeNode = (tag: string): FakeNode => {
      let text = '';
      const node: FakeNode = {
        tag,
        id: '',
        className: '',
        get textContent() {
          return text;
        },
        set textContent(v: string) {
          text = String(v);
          this.children = [];
        },
        value: '',
        hidden: false,
        selectionStart: 0,
        selectionEnd: 0,
        attrs: {},
        children: [],
        listeners: {},
        appendChild(c) {
          this.children.push(c);
          return c;
        },
        addEventListener(type, fn) {
          (this.listeners[type] ??= []).push(fn);
        },
        setAttribute(k, v) {
          this.attrs[k] = String(v);
        },
        getAttribute(k) {
          return Object.hasOwn(this.attrs, k) ? this.attrs[k] : null;
        },
        focus() {
          doc.activeElement = node;
        },
        setSelectionRange(a, b) {
          this.selectionStart = a;
          this.selectionEnd = b;
        },
        querySelectorAll() {
          return [];
        },
      };
      return node;
    };
    const findById = (root: FakeNode, id: string): FakeNode | null => {
      if (root.id === id) return root;
      for (const c of root.children) {
        const hit = findById(c, id);
        if (hit) return hit;
      }
      return null;
    };
    const appRoot = makeNode('div');
    appRoot.id = 'app';
    const doc = {
      activeElement: null as FakeNode | null,
      createElement: (tag: string) => makeNode(tag),
      createTextNode: (t: string) => {
        const n = makeNode('#text');
        n.textContent = t;
        return n;
      },
      getElementById: (id: string) => findById(appRoot, id),
      addEventListener: () => {},
      body: makeNode('body'),
    };
    let pollFn: (() => void) | null = null;
    const mkThread = (threadKey: string, title: string) => ({
      threadKey,
      workgroupId: 'northstar',
      workgroupName: 'Northstar',
      platform: 'slack',
      channelKey: 'ck-1',
      channelName: '#rev-ops',
      title,
      dmWith: null,
      lane: 'waiting_on_you',
      laneReason: 'Needs input',
      waitingSince: NOW,
      lastActiveAt: NOW,
      lastHumanReplyAt: null,
      lastAgentReplyAt: NOW,
      permalink: null,
      agents: [{ sessionId: 's1', agentGroupId: 'ag-quiet', name: 'Quill', avatarUrl: null, running: false }],
      checklist: null,
      approvals: [],
      asks: [],
      prs: [],
      artifacts: [],
      triage: { state: 'active', untilAt: null, atActivity: null, updatedAt: null },
    });
    let activeThreads = [mkThread('tk-1', 'First Card'), mkThread('tk-2', 'Second Card')];
    const fakeFetch = async (url: string) => {
      if (url === '/v1/desk/session') {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            pairings: [{ id: 'dev-1', label: 'Mina', userName: 'Mina', platform: 'slack', canSend: true }],
          }),
        };
      }
      if (url.startsWith('/v1/desk?')) {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            threads: activeThreads,
            workgroups: [{ id: 'northstar', name: 'Northstar' }],
            channels: [],
            agents: ['Quill'],
            counts: {
              waiting_on_you: activeThreads.length,
              ready_to_review: 0,
              half_baked: 0,
              in_flight: 0,
              snoozed: 0,
              done: 0,
            },
            hiddenCronCount: 0,
          }),
        };
      }
      return { status: 200, ok: true, json: async () => ({ messages: [] }) };
    };
    const ctx = vm.createContext({
      document: doc,
      window: {},
      fetch: fakeFetch,
      URLSearchParams,
      URL,
      Map,
      Set,
      Promise,
      Date,
      Math,
      JSON,
      Array,
      Object,
      String,
      Number,
      Boolean,
      RegExp,
      Uint8Array,
      crypto: { getRandomValues: (b: Uint8Array) => b.fill(1) },
      setTimeout,
      clearTimeout,
      setInterval: (fn: () => void) => {
        pollFn = fn;
        return 1;
      },
      clearInterval: () => {},
      location: { host: 'app.desk.example', hash: '' },
    });
    vm.runInContext(script, ctx);
    await new Promise((r) => setTimeout(r, 30));

    // Type into First Card's composer without losing focus.
    const textareaBefore = findById(appRoot, 'desk-steer-input');
    expect(textareaBefore).not.toBeNull();
    textareaBefore!.value = 'Ship this after QA';
    textareaBefore!.focus();
    textareaBefore!.setSelectionRange(18, 18);

    // Poll 1: First Card remains -> brand-new live DOM textarea preserves the draft.
    expect(pollFn).not.toBeNull();
    pollFn!();
    await new Promise((r) => setTimeout(r, 30));
    const textareaAfterPoll1 = findById(appRoot, 'desk-steer-input');
    expect(textareaAfterPoll1).not.toBeNull();
    expect(textareaAfterPoll1).not.toBe(textareaBefore);
    expect(textareaAfterPoll1!.value).toBe('Ship this after QA');

    // Poll 2: First Card disappears while composer is still focused -> auto-selected Second Card must NOT receive First Card's draft.
    activeThreads = [mkThread('tk-2', 'Second Card')];
    pollFn!();
    await new Promise((r) => setTimeout(r, 30));
    const textareaSecondCard = findById(appRoot, 'desk-steer-input');
    expect(textareaSecondCard).not.toBeNull();
    expect(textareaSecondCard).not.toBe(textareaAfterPoll1);
    expect(textareaSecondCard!.value).toBe('');
  });

  it('filters mixed-visibility threadToRead agents individually so denied siblings leak neither messages nor artifacts', async () => {
    const fresh = new Date(Date.now() - 60_000).toISOString();
    const channelId = 'C_MIXED_READ';
    const platformId = `slack:${channelId}`;
    const threadId = `${platformId}:511.1`;
    const botB = { userId: 'B_MIX_B', username: 'vesper', displayName: 'Vesper', teamId: 'T_NORTH' };
    registerSlackBot('slack-north-mix', botB);
    try {
      await createAgentGroup({
        id: 'ag-mix-denied',
        name: 'Vesper',
        folder: 'northstar-vesper-mix',
        agent_provider: null,
        created_at: fresh,
      });
      await getDb().run("UPDATE agent_groups SET workgroup_id = 'northstar' WHERE id = 'ag-mix-denied'");
      await addMember({
        user_id: 'slack-north:U_MINA',
        agent_group_id: 'ag-mix-denied',
        added_by: null,
        added_at: fresh,
      });

      await seedChannel({
        mgId: 'mg-mix-ok',
        channelId,
        name: '#mixed-read',
        agentGroupId: 'ag-voice',
        channelType: 'slack-north',
        visibleToMina: false,
        at: fresh,
      });
      await seedChannel({
        mgId: 'mg-mix-denied',
        channelId,
        name: '#mixed-read',
        agentGroupId: 'ag-mix-denied',
        channelType: 'slack-north-mix',
        visibleToMina: false,
        at: fresh,
      });
      // Mina passes whoCanSee ONLY on slack-north, NOT on slack-north-mix.
      H.visible.add(`${channelId}:slack-north:U_MINA`);

      const okDir = path.join(H.groupsDir, 'northstar-nora', 'reports');
      const deniedDir = path.join(H.groupsDir, 'northstar-vesper-mix', 'reports');
      fs.mkdirSync(okDir, { recursive: true });
      fs.mkdirSync(deniedDir, { recursive: true });
      fs.writeFileSync(path.join(okDir, 'allowed.md'), 'Allowed artifact', 'utf8');
      fs.writeFileSync(path.join(deniedDir, 'denied.md'), 'Denied sibling artifact', 'utf8');

      await createSession({
        id: 'sess-mix-ok',
        agent_group_id: 'ag-voice',
        messaging_group_id: 'mg-mix-ok',
        thread_id: threadId,
        agent_provider: null,
        status: 'active',
        container_status: 'stopped',
        last_active: fresh,
        created_at: fresh,
      });
      await createSession({
        id: 'sess-mix-denied',
        agent_group_id: 'ag-mix-denied',
        messaging_group_id: 'mg-mix-denied',
        thread_id: threadId,
        agent_provider: null,
        status: 'active',
        container_status: 'stopped',
        last_active: fresh,
        created_at: fresh,
      });

      archiveMessage(
        {
          id: 'msg-mix-ok',
          agentGroupId: 'ag-voice',
          messagingGroupId: 'mg-mix-ok',
          channelType: 'slack-north',
          channelName: '#mixed-read',
          platformId,
          threadId,
          role: 'assistant',
          senderId: 'slack-north:B_NORTH',
          senderName: 'Nora',
          senderIsBot: true,
          text: 'Allowed msg /workspace/group/reports/allowed.md',
          sentAt: fresh,
        },
        undefined,
      );
      archiveMessage(
        {
          id: 'msg-mix-denied',
          agentGroupId: 'ag-mix-denied',
          messagingGroupId: 'mg-mix-denied',
          channelType: 'slack-north-mix',
          channelName: '#mixed-read',
          platformId,
          threadId,
          role: 'assistant',
          senderId: 'slack-north-mix:B_MIX_B',
          senderName: 'Vesper',
          senderIsBot: true,
          text: 'Secret denied sibling msg /workspace/group/reports/denied.md',
          sentAt: fresh,
        },
        undefined,
      );

      const mina = await createDevice('slack-north:U_MINA', 'Mina');
      await startChannelVisibilityRefresh();
      const desk = JSON.parse(
        (await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } })).body,
      );
      const { threadKey } = desk.threads[0];
      const msgs = JSON.parse(
        (
          await req('GET', `/v1/desk/threads/${threadKey}/messages`, {
            headers: { authorization: `Bearer ${mina.key}` },
          })
        ).body,
      );
      expect(msgs.messages.map((m: { text: string }) => m.text)).toEqual([
        'Allowed msg /workspace/group/reports/allowed.md',
      ]);
      expect(msgs.artifacts.map((a: { name: string }) => a.name)).toEqual(['allowed.md']);
      const deniedId = createHash('sha256')
        .update(fs.realpathSync(path.join(deniedDir, 'denied.md')))
        .digest('base64url')
        .slice(0, 16);
      const deniedArt = await req('GET', `/v1/desk/threads/${threadKey}/artifacts/${deniedId}`, {
        headers: { authorization: `Bearer ${mina.key}` },
      });
      expect(deniedArt.status).toBe(404);

      // R3 #3b: FTS hits must verify the matching agent and channelType survived visibility; denied or untagged hits do not match Desk search.
      H.ftsHits = [
        {
          workgroupId: 'northstar',
          threadRef: threadId,
          agentGroupId: 'ag-mix-denied',
          channelType: 'slack-north-mix',
        },
      ];
      const deniedFts = JSON.parse(
        (await req('GET', '/v1/desk?q=UniqueDeniedTerm', { headers: { authorization: `Bearer ${mina.key}` } })).body,
      );
      expect(deniedFts.threads).toEqual([]);

      H.ftsHits = [{ workgroupId: 'northstar', threadRef: threadId }];
      const untaggedFts = JSON.parse(
        (await req('GET', '/v1/desk?q=UniqueDeniedTerm', { headers: { authorization: `Bearer ${mina.key}` } })).body,
      );
      expect(untaggedFts.threads).toEqual([]);

      H.ftsHits = [
        { workgroupId: 'northstar', threadRef: threadId, agentGroupId: 'ag-voice', channelType: 'slack-north' },
      ];
      const allowedFts = JSON.parse(
        (await req('GET', '/v1/desk?q=UniqueDeniedTerm', { headers: { authorization: `Bearer ${mina.key}` } })).body,
      );
      expect(allowedFts.threads.map((t: { threadKey: string }) => t.threadKey)).toEqual([threadKey]);
      await deleteDevice(mina.deviceId);
      await startChannelVisibilityRefresh();
    } finally {
      unregisterSlackBot('slack-north-mix', botB);
    }
  });

  it('enforces owner_only admission on Desk own-DM path while leaving legacy /v1/threads DMs unchanged', async () => {
    const fresh = new Date(Date.now() - 60_000).toISOString();
    await createMessagingGroup({
      id: 'mg-mina-dm',
      channel_type: 'slack-north',
      platform_id: 'slack:D_MINA_OWNER',
      name: 'Mina DM',
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: fresh,
    });
    await createMessagingGroupAgent({
      id: 'mga-mina-dm',
      messaging_group_id: 'mg-mina-dm',
      agent_group_id: 'ag-voice',
      engage_mode: 'mention',
      engage_pattern: null,
      sender_scope: 'all',
      ignored_message_policy: 'drop',
      session_mode: 'per-thread',
      priority: 0,
      default_model: null,
      default_effort: null,
      default_tone: null,
      instructions_profile: null,
      created_at: fresh,
    });
    await getDb().run(
      `INSERT INTO user_dms (user_id, channel_type, messaging_group_id, resolved_at)
       VALUES ('slack-north:U_MINA', 'slack-north', 'mg-mina-dm', ?)`,
      fresh,
    );
    await createSession({
      id: 'sess-mina-dm',
      agent_group_id: 'ag-voice',
      messaging_group_id: 'mg-mina-dm',
      thread_id: null,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: fresh,
      created_at: fresh,
    });
    // Mark ag-voice owner_only after the DM already exists.
    const voiceDir = path.join(H.groupsDir, 'northstar-nora');
    fs.mkdirSync(voiceDir, { recursive: true });
    fs.writeFileSync(path.join(voiceDir, 'container.json'), JSON.stringify({ owner_only: true }), 'utf8');

    const mina = await createDevice('slack-north:U_MINA', 'Mina');
    const legacy = JSON.parse(
      (await req('GET', '/v1/threads', { headers: { authorization: `Bearer ${mina.key}` } })).body,
    );
    expect(legacy.threads).toHaveLength(1);
    const dmKey = legacy.threads[0].threadKey;

    const desk = JSON.parse((await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } })).body);
    expect(desk.threads).toEqual([]);
    const deskMsgs = await req('GET', `/v1/desk/threads/${dmKey}/messages`, {
      headers: { authorization: `Bearer ${mina.key}` },
    });
    expect(deskMsgs.status).toBe(404);
  });

  it('excludes archived session titles from Desk titles and search, reopens Done root cards on same-agent approval, opens >90d task anchors, and supersedes thread_snoozes', async () => {
    // R3 #7: migration 106 supersedes thread_snoozes (strictly one triage/snooze table).
    const tables = await getDb().all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('thread_snoozes', 'desk_triage')",
    );
    expect(tables.map((t) => t.name)).toEqual(['desk_triage']);

    const older = new Date(Date.now() - 120_000).toISOString();
    const newer = new Date(Date.now() - 10_000).toISOString();
    const hundredDaysAgo = new Date(Date.now() - 100 * 24 * 60 * 60_000).toISOString();
    const { platformId } = await seedChannel({
      mgId: 'mg-r3-rules',
      channelId: 'C_R3_RULES',
      name: '#r3-rules',
      agentGroupId: 'ag-quiet',
      at: hundredDaysAgo,
    });

    // R3 #3: archived session on a surviving wiring must not supply title or match search.
    await createSession({
      id: 'sess-r3-active',
      agent_group_id: 'ag-quiet',
      messaging_group_id: 'mg-r3-rules',
      thread_id: `${platformId}:777.1`,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: older,
      created_at: older,
    });
    await createSession({
      id: 'sess-r3-archived',
      agent_group_id: 'ag-quiet',
      messaging_group_id: 'mg-r3-rules',
      thread_id: `${platformId}:777.1`,
      agent_provider: null,
      status: 'closed',
      container_status: 'stopped',
      last_active: newer,
      created_at: newer,
    });
    await getDb().run('UPDATE sessions SET title = ? WHERE id = ?', 'Live Active Title', 'sess-r3-active');
    await getDb().run(
      'UPDATE sessions SET title = ?, archived_at = ? WHERE id = ?',
      'ArchivedSecretTitle',
      newer,
      'sess-r3-archived',
    );

    // R3 #4a: Done root card (thread_id = null) receives a fresh same-agent approval from a different session -> reopens!
    await createSession({
      id: 'sess-r3-root',
      agent_group_id: 'ag-quiet',
      messaging_group_id: 'mg-r3-rules',
      thread_id: null,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: older,
      created_at: older,
    });
    await createSession({
      id: 'sess-other-same-agent',
      agent_group_id: 'ag-quiet',
      messaging_group_id: 'mg-r3-rules',
      thread_id: `${platformId}:999.1`,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: older,
      created_at: older,
    });
    await getDb().run('UPDATE sessions SET title = ? WHERE id = ?', 'Root Done Card', 'sess-r3-root');
    const mina = await createDevice('slack-north:U_MINA', 'Mina');
    const beforeApproval = JSON.parse(
      (await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } })).body,
    );
    const rootBefore = beforeApproval.threads.find((t: { title: string }) => t.title === 'Root Done Card');
    expect(rootBefore).toBeDefined();
    const markDone = await req('POST', `/v1/desk/threads/${rootBefore.threadKey}/triage`, {
      headers: { authorization: `Bearer ${mina.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'done' }),
    });
    expect(markDone.status).toBe(200);
    const afterDone = new Date(Date.now() + 5_000).toISOString();
    await getDb().run(
      `INSERT INTO pending_approvals
         (approval_id, session_id, agent_group_id, channel_type, request_id, action, payload, created_at, platform_id, thread_id, approver_user_id, status, title)
       VALUES ('ap-r3-root', 'sess-other-same-agent', 'ag-quiet', 'slack-north', 'req-root', 'bash', '{}', ?, ?, NULL, NULL, 'pending', 'Root approval')`,
      afterDone,
      platformId,
    );

    // R3 #4b: task anchor older than 90 days (100d) with visible pending approval -> both lists AND opens 200 on messages!
    await createSession({
      id: 'sess-r3-100d-task',
      agent_group_id: 'ag-quiet',
      messaging_group_id: null,
      thread_id: 'system:tasks:old-100d',
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: hundredDaysAgo,
      created_at: hundredDaysAgo,
    });
    await getDb().run(
      `INSERT INTO task_thread_anchors (session_id, channel_type, platform_id, thread_platform_id, created_at)
       VALUES ('sess-r3-100d-task', 'slack-north', ?, '888.1', ?)`,
      platformId,
      hundredDaysAgo,
    );
    archiveMessage(
      {
        id: 'msg-r3-100d',
        agentGroupId: 'ag-quiet',
        messagingGroupId: 'mg-r3-rules',
        channelType: 'slack-north',
        channelName: '#r3-rules',
        platformId,
        threadId: `${platformId}:888.1`,
        role: 'assistant',
        senderId: 'slack-north:B_NORTH',
        senderName: 'Quill',
        senderIsBot: true,
        text: '100-day-old task update',
        sentAt: hundredDaysAgo,
      },
      undefined,
    );
    await getDb().run(
      `INSERT INTO pending_approvals
         (approval_id, session_id, agent_group_id, channel_type, request_id, action, payload, created_at, platform_id, thread_id, approver_user_id, status, title)
       VALUES ('ap-r3-100d', 'sess-r3-100d-task', 'ag-quiet', 'slack-north', 'req-100d', 'bash', '{}', ?, ?, ?, 'slack-north:U_MINA', 'pending', 'Old anchor approval')`,
      newer,
      platformId,
      `${platformId}:888.1`,
    );

    const desk = JSON.parse((await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } })).body);

    const activeCard = desk.threads.find((t: { title: string }) => t.title === 'Live Active Title');
    expect(activeCard).toBeDefined();
    const archivedSearch = JSON.parse(
      (await req('GET', '/v1/desk?q=ArchivedSecretTitle', { headers: { authorization: `Bearer ${mina.key}` } })).body,
    );
    expect(archivedSearch.threads).toEqual([]);

    const rootCard = desk.threads.find((t: { title: string }) => t.title === 'Root Done Card');
    expect(rootCard?.triage.state).toBe('active');
    expect(rootCard?.lane).toBe('waiting_on_you');
    expect(rootCard?.approvals.map((a: { approvalId: string }) => a.approvalId)).toEqual(['ap-r3-root']);

    const oldAnchorCard = desk.threads.find((t: { approvals: Array<{ approvalId: string }> }) =>
      t.approvals.some((a) => a.approvalId === 'ap-r3-100d'),
    );
    expect(oldAnchorCard?.lane).toBe('waiting_on_you');
    const oldAnchorOpen = await req('GET', `/v1/desk/threads/${oldAnchorCard.threadKey}/messages`, {
      headers: { authorization: `Bearer ${mina.key}` },
    });
    expect(oldAnchorOpen.status).toBe(200);
  });

  it('preserves legacy /v1/threads occupied-call priority on non-callable siblings', async () => {
    const older = new Date(Date.now() - 3600_000).toISOString();
    const newer = new Date(Date.now() - 60_000).toISOString();
    const { platformId } = await seedChannel({
      mgId: 'mg-legacy-call',
      channelId: 'C_LEGACY_CALL',
      name: '#legacy-call',
      agentGroupId: 'ag-voice',
      at: older,
    });
    await createMessagingGroupAgent({
      id: 'mga-legacy-call-quiet',
      messaging_group_id: 'mg-legacy-call',
      agent_group_id: 'ag-quiet',
      engage_mode: 'mention',
      engage_pattern: null,
      sender_scope: 'all',
      ignored_message_policy: 'drop',
      session_mode: 'per-thread',
      priority: 0,
      default_model: null,
      default_effort: null,
      default_tone: null,
      instructions_profile: null,
      created_at: older,
    });

    // Older thread has a voice session plus an occupied call on non-callable sibling ag-quiet.
    await createSession({
      id: 'sess-legacy-older-voice',
      agent_group_id: 'ag-voice',
      messaging_group_id: 'mg-legacy-call',
      thread_id: `${platformId}:101.1`,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: older,
      created_at: older,
    });
    await createSession({
      id: 'sess-legacy-older-quiet',
      agent_group_id: 'ag-quiet',
      messaging_group_id: 'mg-legacy-call',
      thread_id: `${platformId}:101.1`,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: older,
      created_at: older,
    });
    await createSession({
      id: 'sess-legacy-newer-voice',
      agent_group_id: 'ag-voice',
      messaging_group_id: 'mg-legacy-call',
      thread_id: `${platformId}:202.1`,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: newer,
      created_at: newer,
    });
    await getDb().run('UPDATE sessions SET title = ? WHERE id = ?', 'Older Occupied Thread', 'sess-legacy-older-voice');
    await getDb().run('UPDATE sessions SET title = ? WHERE id = ?', 'Newer Idle Thread', 'sess-legacy-newer-voice');
    H.occupiedCalls.add('sess-legacy-older-quiet');

    const mina = await createDevice('slack-north:U_MINA', 'Mina');
    const legacy = JSON.parse(
      (await req('GET', '/v1/threads', { headers: { authorization: `Bearer ${mina.key}` } })).body,
    );
    expect(legacy.threads.map((t: { title: string }) => t.title)).toEqual([
      'Older Occupied Thread',
      'Newer Idle Thread',
    ]);
  });

  it('scopes Desk search hits and approvals to the surviving source wiring when one agent is wired through two adapters', async () => {
    const older = new Date(Date.now() - 120_000).toISOString();
    const newer = new Date(Date.now() - 30_000).toISOString();
    const channelId = 'C_DUAL_ADAPTER';
    const platformId = `slack:${channelId}`;
    const threadId = `${platformId}:611.1`;
    const botDenied = { userId: 'B_DUAL_DENIED', username: 'nora-b', displayName: 'Nora B', teamId: 'T_NORTH' };
    registerSlackBot('slack-north-denied', botDenied);
    let minaDeviceId: string | null = null;
    try {
      await seedChannel({
        mgId: 'mg-dual-ok',
        channelId,
        name: '#dual-adapter',
        agentGroupId: 'ag-voice',
        channelType: 'slack-north',
        visibleToMina: false,
        at: older,
      });
      await seedChannel({
        mgId: 'mg-dual-denied',
        channelId,
        name: '#dual-adapter',
        agentGroupId: 'ag-voice',
        channelType: 'slack-north-denied',
        visibleToMina: false,
        at: newer,
      });
      H.visible.add(`${channelId}:slack-north:U_MINA`);

      await createSession({
        id: 'sess-dual-ok',
        agent_group_id: 'ag-voice',
        messaging_group_id: 'mg-dual-ok',
        thread_id: threadId,
        agent_provider: null,
        status: 'active',
        container_status: 'stopped',
        last_active: older,
        created_at: older,
      });
      await createSession({
        id: 'sess-dual-denied',
        agent_group_id: 'ag-voice',
        messaging_group_id: 'mg-dual-denied',
        thread_id: threadId,
        agent_provider: null,
        status: 'active',
        container_status: 'stopped',
        last_active: newer,
        created_at: newer,
      });
      await getDb().run('UPDATE sessions SET title = ? WHERE id = ?', 'Dual Adapter Thread', 'sess-dual-ok');

      archiveMessage(
        {
          id: 'msg-dual-ok',
          agentGroupId: 'ag-voice',
          messagingGroupId: 'mg-dual-ok',
          channelType: 'slack-north',
          channelName: '#dual-adapter',
          platformId,
          threadId,
          role: 'assistant',
          senderId: 'slack-north:B_NORTH',
          senderName: 'Nora',
          senderIsBot: true,
          text: 'AllowedWiringPhrase only on visible adapter',
          sentAt: older,
        },
        { workgroupId: 'northstar' },
      );
      archiveMessage(
        {
          id: 'msg-dual-denied',
          agentGroupId: 'ag-voice',
          messagingGroupId: 'mg-dual-denied',
          channelType: 'slack-north-denied',
          channelName: '#dual-adapter',
          platformId,
          threadId,
          role: 'assistant',
          senderId: 'slack-north-denied:B_DUAL_DENIED',
          senderName: 'Nora B',
          senderIsBot: true,
          text: 'DeniedWiringSecretPhrase only on hidden adapter',
          sentAt: newer,
        },
        { workgroupId: 'northstar' },
      );

      await getDb().run(
        `INSERT INTO pending_approvals
           (approval_id, session_id, agent_group_id, channel_type, request_id, action, payload, created_at, platform_id, thread_id, approver_user_id, status, title)
         VALUES ('ap-dual-denied', 'sess-dual-denied', 'ag-voice', 'slack-north-denied', 'req-dual', 'bash', '{}', ?, ?, ?, NULL, 'pending', 'Denied adapter approval')`,
        newer,
        platformId,
        threadId,
      );

      const mina = await createDevice('slack-north:U_MINA', 'Mina');
      minaDeviceId = mina.deviceId;
      await startChannelVisibilityRefresh();

      const desk = JSON.parse(
        (await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } })).body,
      );
      expect(desk.threads).toHaveLength(1);
      expect(desk.threads[0].approvals).toEqual([]);
      expect(desk.threads[0].lane).not.toBe('waiting_on_you');

      const deniedSearch = JSON.parse(
        (await req('GET', '/v1/desk?q=DeniedWiringSecretPhrase', { headers: { authorization: `Bearer ${mina.key}` } }))
          .body,
      );
      expect(deniedSearch.threads).toEqual([]);

      const allowedSearch = JSON.parse(
        (await req('GET', '/v1/desk?q=AllowedWiringPhrase', { headers: { authorization: `Bearer ${mina.key}` } })).body,
      );
      expect(allowedSearch.threads.map((t: { threadKey: string }) => t.threadKey)).toEqual([desk.threads[0].threadKey]);

      const msgsRes = await req('GET', `/v1/desk/threads/${desk.threads[0].threadKey}/messages`, {
        headers: { authorization: `Bearer ${mina.key}` },
      });
      expect(msgsRes.status).toBe(200);
      expect(JSON.parse(msgsRes.body).messages.map((m: { text: string }) => m.text)).toEqual([
        'AllowedWiringPhrase only on visible adapter',
      ]);
    } finally {
      if (minaDeviceId) {
        await deleteDevice(minaDeviceId);
        await startChannelVisibilityRefresh();
      }
      unregisterSlackBot('slack-north-denied', botDenied);
    }
  });

  it('derives Desk lastActiveAt, Done reopening, and approval-driven ordering strictly from surviving rows', async () => {
    const baseMs = Date.now() - 4 * 3_600_000;
    const older = new Date(baseMs).toISOString();
    const channelId = 'C_R4_VIS';
    const platformId = `slack:${channelId}`;
    const botDenied = { userId: 'B_R4_DENIED', username: 'vesper-r4', displayName: 'Vesper R4', teamId: 'T_NORTH' };
    registerSlackBot('slack-north-r4', botDenied);
    try {
      await createAgentGroup({
        id: 'ag-r4-denied',
        name: 'Vesper R4',
        folder: 'northstar-vesper-r4',
        agent_provider: null,
        created_at: older,
      });
      await getDb().run("UPDATE agent_groups SET workgroup_id = 'northstar' WHERE id = 'ag-r4-denied'");
      await addMember({
        user_id: 'slack-north:U_MINA',
        agent_group_id: 'ag-r4-denied',
        added_by: null,
        added_at: older,
      });

      await seedChannel({
        mgId: 'mg-r4-ok',
        channelId,
        name: '#r4-vis',
        agentGroupId: 'ag-quiet',
        channelType: 'slack-north',
        visibleToMina: false,
        at: older,
      });
      await seedChannel({
        mgId: 'mg-r4-denied',
        channelId,
        name: '#r4-vis',
        agentGroupId: 'ag-r4-denied',
        channelType: 'slack-north-r4',
        visibleToMina: false,
        at: older,
      });
      H.visible.add(`${channelId}:slack-north:U_MINA`);

      // Part A: Done mixed-visibility card must NOT reopen or publish timestamp when only denied sibling's last_active advances.
      const doneThreadId = `${platformId}:701.1`;
      await createSession({
        id: 'sess-r4-done-ok',
        agent_group_id: 'ag-quiet',
        messaging_group_id: 'mg-r4-ok',
        thread_id: doneThreadId,
        agent_provider: null,
        status: 'active',
        container_status: 'stopped',
        last_active: older,
        created_at: older,
      });
      await createSession({
        id: 'sess-r4-done-denied',
        agent_group_id: 'ag-r4-denied',
        messaging_group_id: 'mg-r4-denied',
        thread_id: doneThreadId,
        agent_provider: null,
        status: 'active',
        container_status: 'stopped',
        last_active: older,
        created_at: older,
      });
      await getDb().run('UPDATE sessions SET title = ? WHERE id = ?', 'Mixed Done Card', 'sess-r4-done-ok');

      const mina = await createDevice('slack-north:U_MINA', 'Mina');
      const initial = JSON.parse(
        (await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } })).body,
      );
      const doneCard = initial.threads.find((t: { title: string }) => t.title === 'Mixed Done Card');
      expect(doneCard).toBeDefined();
      const markDone = await req('POST', `/v1/desk/threads/${doneCard.threadKey}/triage`, {
        headers: { authorization: `Bearer ${mina.key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ state: 'done' }),
      });
      expect(markDone.status).toBe(200);

      const advanced = new Date(Date.now() + 5_000).toISOString();
      await getDb().run('UPDATE sessions SET last_active = ? WHERE id = ?', advanced, 'sess-r4-done-denied');

      const afterDeniedActivity = JSON.parse(
        (await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } })).body,
      );
      expect(
        afterDeniedActivity.threads.find((t: { threadKey: string }) => t.threadKey === doneCard.threadKey),
      ).toBeUndefined();

      const doneList = JSON.parse(
        (await req('GET', '/v1/desk?include=done', { headers: { authorization: `Bearer ${mina.key}` } })).body,
      );
      const stillDone = doneList.threads.find((t: { threadKey: string }) => t.threadKey === doneCard.threadKey);
      expect(stillDone?.triage.state).toBe('done');
      expect(stillDone?.lastActiveAt).toBe(older);

      // Part B: A pending approval on a denied sibling must NOT promote an older mixed card ahead of 100 newer visible cards.
      const promotedThreadId = `${platformId}:702.1`;
      const oldest = new Date(baseMs - 3_600_000).toISOString();
      await createSession({
        id: 'sess-r4-old-ok',
        agent_group_id: 'ag-quiet',
        messaging_group_id: 'mg-r4-ok',
        thread_id: promotedThreadId,
        agent_provider: null,
        status: 'active',
        container_status: 'stopped',
        last_active: oldest,
        created_at: oldest,
      });
      await createSession({
        id: 'sess-r4-old-denied',
        agent_group_id: 'ag-r4-denied',
        messaging_group_id: 'mg-r4-denied',
        thread_id: promotedThreadId,
        agent_provider: null,
        status: 'active',
        container_status: 'stopped',
        last_active: oldest,
        created_at: oldest,
      });
      await getDb().run('UPDATE sessions SET title = ? WHERE id = ?', 'Old Denied Approval Card', 'sess-r4-old-ok');
      await getDb().run(
        `INSERT INTO pending_approvals
           (approval_id, session_id, agent_group_id, channel_type, request_id, action, payload, created_at, platform_id, thread_id, approver_user_id, status, title)
         VALUES ('ap-r4-denied', 'sess-r4-old-denied', 'ag-r4-denied', 'slack-north-r4', 'req-r4', 'bash', '{}', ?, ?, ?, NULL, 'pending', 'Hidden sibling approval')`,
        advanced,
        platformId,
        promotedThreadId,
      );

      for (let i = 1; i <= 100; i++) {
        const at = new Date(baseMs + i * 60_000).toISOString();
        await createSession({
          id: `sess-r4-fill-${i}`,
          agent_group_id: 'ag-quiet',
          messaging_group_id: 'mg-r4-ok',
          thread_id: `${platformId}:${800 + i}.1`,
          agent_provider: null,
          status: 'active',
          container_status: 'stopped',
          last_active: at,
          created_at: at,
        });
        await getDb().run('UPDATE sessions SET title = ? WHERE id = ?', `Recent Visible ${i}`, `sess-r4-fill-${i}`);
      }

      const limited = JSON.parse(
        (await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } })).body,
      );
      expect(limited.threads).toHaveLength(100);
      expect(limited.threads.find((t: { title: string }) => t.title === 'Old Denied Approval Card')).toBeUndefined();
    } finally {
      unregisterSlackBot('slack-north-r4', botDenied);
    }
  });

  it('starts zero new membership checks beyond a full cached Desk page (104 cached + 40 older uncached channels)', async () => {
    const baseMs = Date.now() - 4 * 3_600_000;
    const { platformId } = await seedChannel({
      mgId: 'mg-r5-cached',
      channelId: 'C_R5_CACHED',
      name: '#r5-cached',
      agentGroupId: 'ag-quiet',
      at: new Date(baseMs).toISOString(),
    });
    for (let i = 1; i <= 104; i++) {
      const at = new Date(baseMs + i * 60_000).toISOString();
      await createSession({
        id: `sess-r5-cached-${i}`,
        agent_group_id: 'ag-quiet',
        messaging_group_id: 'mg-r5-cached',
        thread_id: `${platformId}:${1000 + i}.1`,
        agent_provider: null,
        status: 'active',
        container_status: 'stopped',
        last_active: at,
        created_at: at,
      });
    }

    const mina = await createDevice('slack-north:U_MINA', 'Mina');
    // Warm the cached visibility grant for C_R5_CACHED.
    const warm = JSON.parse((await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } })).body);
    expect(warm.threads).toHaveLength(100);

    // Add 40 older cards in 40 distinct uncached Slack channels.
    for (let i = 1; i <= 40; i++) {
      const chId = `C_R5_UNCACHED_${i}`;
      const olderAt = new Date(baseMs - i * 60_000).toISOString();
      const { platformId: oldPlatform } = await seedChannel({
        mgId: `mg-r5-uncached-${i}`,
        channelId: chId,
        name: `#r5-uncached-${i}`,
        agentGroupId: 'ag-quiet',
        visibleToMina: false,
        at: olderAt,
      });
      await createSession({
        id: `sess-r5-uncached-${i}`,
        agent_group_id: 'ag-quiet',
        messaging_group_id: `mg-r5-uncached-${i}`,
        thread_id: `${oldPlatform}:10.1`,
        agent_provider: null,
        status: 'active',
        container_status: 'stopped',
        last_active: olderAt,
        created_at: olderAt,
      });
    }

    H.whoCanSeeCalls = 0;
    const bounded = JSON.parse(
      (await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } })).body,
    );
    expect(bounded.threads).toHaveLength(100);
    expect(H.whoCanSeeCalls).toBe(0);
  });

  it('does not expose pending count for unchecked private search matches beyond a full 30-card page', async () => {
    const baseMs = Date.now() - 4 * 3_600_000;
    const { platformId } = await seedChannel({
      mgId: 'mg-r5-pend-ok',
      channelId: 'C_R5_PEND_OK',
      name: '#r5-pend-ok',
      agentGroupId: 'ag-quiet',
      at: new Date(baseMs).toISOString(),
    });
    for (let i = 1; i <= 32; i++) {
      const at = new Date(baseMs + i * 60_000).toISOString();
      await createSession({
        id: `sess-r5-pend-ok-${i}`,
        agent_group_id: 'ag-quiet',
        messaging_group_id: 'mg-r5-pend-ok',
        thread_id: `${platformId}:${2000 + i}.1`,
        agent_provider: null,
        status: 'active',
        container_status: 'stopped',
        last_active: at,
        created_at: at,
      });
      await getDb().run('UPDATE sessions SET title = ? WHERE id = ?', `R5SearchMatch ${i}`, `sess-r5-pend-ok-${i}`);
    }

    const mina = await createDevice('slack-north:U_MINA', 'Mina');
    // Warm visibility for C_R5_PEND_OK.
    await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } });

    const olderPriv = new Date(baseMs - 60_000).toISOString();
    const { platformId: privPlatform } = await seedChannel({
      mgId: 'mg-r5-pend-priv',
      channelId: 'C_R5_PEND_PRIV',
      name: '#r5-pend-priv',
      agentGroupId: 'ag-quiet',
      visibleToMina: false,
      at: olderPriv,
    });
    await createSession({
      id: 'sess-r5-pend-priv',
      agent_group_id: 'ag-quiet',
      messaging_group_id: 'mg-r5-pend-priv',
      thread_id: `${privPlatform}:99.1`,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: olderPriv,
      created_at: olderPriv,
    });
    await getDb().run('UPDATE sessions SET title = ? WHERE id = ?', 'R5SearchMatch Private', 'sess-r5-pend-priv');
    // Slow denial past LIST_WAIT_MS (1000ms) so an unbounded walk would report pending: 1.
    H.whoCanSeeDelayMs.set('C_R5_PEND_PRIV', 1_200);
    H.whoCanSeeCalls = 0;

    const searchRes = JSON.parse(
      (await req('GET', '/v1/desk?q=R5SearchMatch', { headers: { authorization: `Bearer ${mina.key}` } })).body,
    );
    expect(searchRes.threads).toHaveLength(30);
    expect(searchRes.pending).toBeUndefined();
    expect(H.whoCanSeeCalls).toBe(0);
  });

  it('breaks Desk rank ties deterministically by threadKey regardless of denied sibling SQL order', async () => {
    const baseMs = Date.now() - 4 * 3_600_000;
    const tieAt = new Date(baseMs).toISOString();
    const channelId = 'C_R5_TIE';
    const platformId = `slack:${channelId}`;
    const botDenied = { userId: 'B_R5_TIE', username: 'tie-denied', displayName: 'Tie Denied', teamId: 'T_NORTH' };
    registerSlackBot('slack-north-tie', botDenied);
    try {
      await createAgentGroup({
        id: 'ag-r5-tie-denied',
        name: 'Tie Denied',
        folder: 'northstar-tie-denied',
        agent_provider: null,
        created_at: tieAt,
      });
      await getDb().run("UPDATE agent_groups SET workgroup_id = 'northstar' WHERE id = 'ag-r5-tie-denied'");
      await addMember({
        user_id: 'slack-north:U_MINA',
        agent_group_id: 'ag-r5-tie-denied',
        added_by: null,
        added_at: tieAt,
      });
      await seedChannel({
        mgId: 'mg-r5-tie-ok',
        channelId,
        name: '#r5-tie',
        agentGroupId: 'ag-quiet',
        channelType: 'slack-north',
        visibleToMina: false,
        at: tieAt,
      });
      await seedChannel({
        mgId: 'mg-r5-tie-denied',
        channelId,
        name: '#r5-tie',
        agentGroupId: 'ag-r5-tie-denied',
        channelType: 'slack-north-tie',
        visibleToMina: false,
        at: tieAt,
      });
      H.visible.add(`${channelId}:slack-north:U_MINA`);

      const threadA = `${platformId}:3001.1`;
      const threadB = `${platformId}:3002.1`;
      const keyOf = (ref: string) =>
        createHash('sha256')
          .update(JSON.stringify(['northstar', ref]))
          .digest('base64url')
          .slice(0, 22);
      const [winnerRef, loserRef] = keyOf(threadA) < keyOf(threadB) ? [threadA, threadB] : [threadB, threadA];

      // 99 newer visible cards + 2 tied cards at tieAt (101 total -> only 1 of the 2 tied cards fits in the 100-card page).
      for (let i = 1; i <= 99; i++) {
        const at = new Date(baseMs + i * 60_000).toISOString();
        await createSession({
          id: `sess-r5-tie-fill-${i}`,
          agent_group_id: 'ag-quiet',
          messaging_group_id: 'mg-r5-tie-ok',
          thread_id: `${platformId}:${3100 + i}.1`,
          agent_provider: null,
          status: 'active',
          container_status: 'stopped',
          last_active: at,
          created_at: at,
        });
      }
      await createSession({
        id: 'sess-r5-tie-winner',
        agent_group_id: 'ag-quiet',
        messaging_group_id: 'mg-r5-tie-ok',
        thread_id: winnerRef,
        agent_provider: null,
        status: 'active',
        container_status: 'stopped',
        last_active: tieAt,
        created_at: tieAt,
      });
      await createSession({
        id: 'sess-r5-tie-loser',
        agent_group_id: 'ag-quiet',
        messaging_group_id: 'mg-r5-tie-ok',
        thread_id: loserRef,
        agent_provider: null,
        status: 'active',
        container_status: 'stopped',
        last_active: tieAt,
        created_at: tieAt,
      });
      // Advance a denied sibling on loserRef so SQL orders loserRef BEFORE winnerRef.
      const futureAt = new Date(Date.now() + 60_000).toISOString();
      await createSession({
        id: 'sess-r5-tie-loser-denied',
        agent_group_id: 'ag-r5-tie-denied',
        messaging_group_id: 'mg-r5-tie-denied',
        thread_id: loserRef,
        agent_provider: null,
        status: 'active',
        container_status: 'stopped',
        last_active: futureAt,
        created_at: futureAt,
      });
      await getDb().run('UPDATE sessions SET title = ? WHERE id = ?', 'Tie Winner', 'sess-r5-tie-winner');
      await getDb().run('UPDATE sessions SET title = ? WHERE id = ?', 'Tie Loser', 'sess-r5-tie-loser');

      const mina = await createDevice('slack-north:U_MINA', 'Mina');
      const res = JSON.parse((await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } })).body);
      expect(res.threads).toHaveLength(100);
      expect(res.threads.some((t: { title: string }) => t.title === 'Tie Winner')).toBe(true);
      expect(res.threads.some((t: { title: string }) => t.title === 'Tie Loser')).toBe(false);
    } finally {
      unregisterSlackBot('slack-north-tie', botDenied);
    }
  });

  it('omits pending from Desk responses even when an unchecked sibling wiring carries a pending approval', async () => {
    const baseMs = Date.now() - 4 * 3_600_000;
    const olderAt = new Date(baseMs - 3_600_000).toISOString();
    const channelId = 'C_R6_PEND';
    const platformId = `slack:${channelId}`;
    const botDenied = { userId: 'B_R6_DENIED', username: 'r6-denied', displayName: 'R6 Denied', teamId: 'T_NORTH' };
    registerSlackBot('slack-north-r6', botDenied);
    try {
      await createAgentGroup({
        id: 'ag-r6-denied',
        name: 'R6 Denied',
        folder: 'northstar-r6-denied',
        agent_provider: null,
        created_at: olderAt,
      });
      await getDb().run("UPDATE agent_groups SET workgroup_id = 'northstar' WHERE id = 'ag-r6-denied'");
      await addMember({
        user_id: 'slack-north:U_MINA',
        agent_group_id: 'ag-r6-denied',
        added_by: null,
        added_at: olderAt,
      });
      await seedChannel({
        mgId: 'mg-r6-ok',
        channelId,
        name: '#r6-pend',
        agentGroupId: 'ag-quiet',
        channelType: 'slack-north',
        visibleToMina: false,
        at: olderAt,
      });
      H.visible.add(`${channelId}:slack-north:U_MINA`);

      for (let i = 1; i <= 104; i++) {
        const at = new Date(baseMs + i * 60_000).toISOString();
        await createSession({
          id: `sess-r6-new-${i}`,
          agent_group_id: 'ag-quiet',
          messaging_group_id: 'mg-r6-ok',
          thread_id: `${platformId}:${4000 + i}.1`,
          agent_provider: null,
          status: 'active',
          container_status: 'stopped',
          last_active: at,
          created_at: at,
        });
      }
      const olderThreadId = `${platformId}:3999.1`;
      await createSession({
        id: 'sess-r6-older-ok',
        agent_group_id: 'ag-quiet',
        messaging_group_id: 'mg-r6-ok',
        thread_id: olderThreadId,
        agent_provider: null,
        status: 'active',
        container_status: 'stopped',
        last_active: olderAt,
        created_at: olderAt,
      });
      await getDb().run('UPDATE sessions SET title = ? WHERE id = ?', 'Older Mixed Approval Card', 'sess-r6-older-ok');

      const mina = await createDevice('slack-north:U_MINA', 'Mina');
      // Warm cached visibility grants for all 104 newer cards and the older visible session.
      const warm = JSON.parse(
        (await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } })).body,
      );
      expect(warm.threads).toHaveLength(100);

      // Add a second session on the older card through another adapter with a route-matching pending approval
      // whose visibility check denies after LIST_WAIT_MS.
      await seedChannel({
        mgId: 'mg-r6-denied',
        channelId,
        name: '#r6-pend',
        agentGroupId: 'ag-r6-denied',
        channelType: 'slack-north-r6',
        visibleToMina: false,
        at: olderAt,
      });
      await createSession({
        id: 'sess-r6-older-denied',
        agent_group_id: 'ag-r6-denied',
        messaging_group_id: 'mg-r6-denied',
        thread_id: olderThreadId,
        agent_provider: null,
        status: 'active',
        container_status: 'stopped',
        last_active: olderAt,
        created_at: olderAt,
      });
      await getDb().run(
        `INSERT INTO pending_approvals
           (approval_id, session_id, agent_group_id, channel_type, request_id, action, payload, created_at, platform_id, thread_id, approver_user_id, status, title)
         VALUES ('ap-r6-denied', 'sess-r6-older-denied', 'ag-r6-denied', 'slack-north-r6', 'req-r6', 'bash', '{}', ?, ?, ?, NULL, 'pending', 'Hidden sibling approval')`,
        new Date(baseMs + 200 * 60_000).toISOString(),
        platformId,
        olderThreadId,
      );
      H.whoCanSeeDelayMs.set(channelId, 1_200);

      const res = JSON.parse((await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } })).body);
      expect(res.threads).toHaveLength(100);
      expect(res.threads.map((t: { threadKey: string }) => t.threadKey)).toEqual(
        warm.threads.map((t: { threadKey: string }) => t.threadKey),
      );
      expect('pending' in res).toBe(false);
    } finally {
      unregisterSlackBot('slack-north-r6', botDenied);
    }
  });
});
