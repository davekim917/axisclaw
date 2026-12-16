import { createHash } from 'crypto';
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import path from 'path';
import vm from 'vm';

import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { allowSubprocess } from '../../test-hermeticity.js';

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
    findInMessagesCalls: 0,
    whoCanSeeCalls: 0,
    whoCanSeeDelayMs: new Map<string, number>(),
    onWhoCanSee: null as (() => Promise<void> | void) | null,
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
    whoCanSee: vi.fn(async (place: { channelId: string; threadId?: string | null }, ct: string, userIds: string[]) => {
      H.whoCanSeeCalls += 1;
      const delay = H.whoCanSeeDelayMs.get(place.channelId);
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay).unref());
      if (H.onWhoCanSee) await H.onWhoCanSee();
      const allowed = new Set<string>();
      for (const uid of userIds) {
        const raw = actual.rawUserId(uid);
        if (
          (place.threadId && H.visible.has(`${place.threadId}:${raw}`)) ||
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
      H.findInMessagesCalls += 1;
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
const { createSession, getSessionsActiveSince } = await import('../../db/sessions.js');
const { _sweepOnceForTesting } = await import('../../host-sweep.js');
await import('../sweep-session-core/index.js');
const { inboundDbPath } = await import('../../mailbox/sqlite/paths.js');
const { initSessionFolder } = await import('../../session-manager.js');
const { openInboundDb } = await import('../mailbox/openers.js');
const { linkUserIdentities, unlinkUserIdentity } = await import('../../db/user-identity-links.js');
const { createUser } = await import('../permissions/db/users.js');
const { addMember } = await import('../permissions/db/agent-group-members.js');
const { createDevice, deleteDevice, issueSendKey } = await import('./devices.js');
const { _resetReplyForTest, issueClaim } = await import('./reply.js');
const { _resetSlackSendForTest, _setSlackSendDepsForTest } = await import('./slack-send.js');
const { shownDiscordReplyTarget } = await import('./discord-send.js');
const { listAsks, listAsksWithRoutes } = await import('../open-asks/store.js');
const { workgroupSharedDir } = await import('../workgroup/shared-dirs.js');
const { __resetArchiveConnectionForTest, archiveMessage, ensureArchiveSchema } =
  await import('../../message-archive.js');
const { handleMobileRequest } = await import('./http.js');
const { linkedAccountsOf } = await import('./identity.js');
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
    H.findInMessagesCalls = 0;
    H.whoCanSeeCalls = 0;
    H.whoCanSeeDelayMs.clear();
    H.onWhoCanSee = null;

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
    allowSubprocess(['python3']);
    const fresh = new Date().toISOString();
    const groupDir = path.join(H.groupsDir, 'northstar-quill');
    const reportsDir = path.join(groupDir, 'reports');
    fs.mkdirSync(reportsDir, { recursive: true });
    fs.writeFileSync(path.join(H.dataDir, 'html-artifact-designs.json'), '{}');
    fs.writeFileSync(path.join(reportsDir, 'generic.html'), '<title>Plain report</title><p>Ready.</p>');
    const css = fs.readFileSync(new URL('../../../assets/html-artifact/system.css', import.meta.url), 'utf8');
    fs.writeFileSync(
      path.join(reportsDir, 'approved.html'),
      `<!doctype html><html lang="en"><head><title>Ready</title><style>${css}</style></head><body><table><tr><td class="chip">Ready</td></tr></table></body></html>`,
    );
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
    initSessionFolder('ag-quiet', 'sess-art');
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
          'Also saved reports/generic.html and reports/approved.html',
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
    expect(msgs.artifacts).toHaveLength(3);
    const artifact = (name: string) => msgs.artifacts.find((item: { name: string }) => item.name === name)?.id;

    const artRes = await req('GET', `/v1/desk/threads/${thread.threadKey}/artifacts/${artifact('summary.md')}`, {
      headers: { authorization: `Bearer ${mina.key}` },
    });
    expect(artRes.status).toBe(200);
    expect(artRes.headers['x-content-type-options']).toBe('nosniff');
    expect(artRes.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
    expect(artRes.body).toContain('Variance: 0.14%');
    expect(artRes.body).not.toContain('sk-ant-api03');

    const inbound = openInboundDb(inboundDbPath('ag-quiet', 'sess-art'));
    try {
      inbound.exec(`
        CREATE TRIGGER fail_artifact_notice BEFORE INSERT ON messages_in
        WHEN NEW.content LIKE '%Inline the approved%'
        BEGIN SELECT RAISE(ABORT, 'notice write failed'); END
      `);
      const openGeneric = () =>
        req('GET', `/v1/desk/threads/${thread.threadKey}/artifacts/${artifact('generic.html')}`, {
          headers: { authorization: `Bearer ${mina.key}` },
        });
      const oldActivity = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
      await getDb().run(
        "UPDATE sessions SET last_active = ?, container_status = 'stopped' WHERE id = ?",
        oldActivity,
        'sess-art',
      );
      expect(await getSessionsActiveSince(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString())).toEqual(
        expect.not.arrayContaining([expect.objectContaining({ id: 'sess-art' })]),
      );
      const generic = await openGeneric();
      expect(generic.status).toBe(422);
      expect(JSON.parse(generic.body).error).toContain('Inline the approved');
      expect(inbound.prepare('SELECT status, error FROM delivered WHERE refusal_notice_seq IS NOT NULL').all()).toEqual(
        [{ status: 'failed', error: expect.stringContaining('Inline the approved') }],
      );

      inbound.exec('DROP TRIGGER fail_artifact_notice');
      await _sweepOnceForTesting();
      expect(inbound.prepare("SELECT content FROM messages_in WHERE kind = 'chat'").all()).toEqual([
        { content: expect.stringContaining('/app/html-artifact-foundation.css') },
      ]);
      expect(
        inbound.prepare('SELECT message_out_id FROM delivered WHERE refusal_notice_seq IS NOT NULL').all(),
      ).toEqual([]);
      expect((await openGeneric()).status).toBe(422);
      expect(inbound.prepare("SELECT count(*) AS count FROM messages_in WHERE kind = 'chat'").get()).toEqual({
        count: 1,
      });
    } finally {
      inbound.close();
    }
    const approved = await req('GET', `/v1/desk/threads/${thread.threadKey}/artifacts/${artifact('approved.html')}`, {
      headers: { authorization: `Bearer ${mina.key}` },
    });
    expect(approved.status).toBe(200);
    expect(approved.body).toContain('html-artifact design system v1');

    // Cross-workspace user gets 404 on the same artifact.
    const crossArt = await req('GET', `/v1/desk/threads/${thread.threadKey}/artifacts/${artifact('summary.md')}`, {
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

    // POST /v1/desk/claim requires X-Desk-Request: 1 and issues a __Host-nc_desk_s HttpOnly cookie.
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

    const wsBtn = walk(
      appRoot,
      (n) =>
        n.tag === 'button' &&
        (n.textContent.includes('Pair') ||
          n.children.some((c) => c.textContent === 'Account' || c.textContent === 'Pair')),
    );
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

  it('preserves drawer scroll position across background poll re-renders on /desk', async () => {
    const pageRes = await req('GET', '/desk');
    const script = /<script>([\s\S]*)<\/script>/.exec(pageRes.body)?.[1] ?? '';

    interface ScrollNode {
      tag: string;
      id: string;
      className: string;
      textContent: string;
      value: string;
      hidden: boolean;
      scrollTop: number;
      scrollLeft: number;
      attrs: Record<string, string>;
      children: ScrollNode[];
      listeners: Record<string, Array<(ev: unknown) => void>>;
      appendChild(c: ScrollNode): ScrollNode;
      remove(): void;
      addEventListener(type: string, fn: (ev: unknown) => void): void;
      setAttribute(k: string, v: string): void;
      getAttribute(k: string): string | null;
      querySelectorAll(sel: string): ScrollNode[];
    }
    const makeNode = (tag: string): ScrollNode => {
      let text = '';
      const node: ScrollNode = {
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
        scrollTop: 0,
        scrollLeft: 0,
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
    const walk = (root: ScrollNode, pred: (n: ScrollNode) => boolean): ScrollNode | null => {
      if (pred(root)) return root;
      for (const c of root.children) {
        const hit = walk(c, pred);
        if (hit) return hit;
      }
      return null;
    };
    const appRoot = makeNode('div');
    appRoot.id = 'app';
    let pollCb: (() => void) | null = null;
    const doc = {
      activeElement: null,
      cookie: '',
      hidden: false,
      documentElement: makeNode('html'),
      createElement: (tag: string) => makeNode(tag),
      createElementNS: (_ns: string, tag: string) => makeNode(tag),
      createTextNode: (t: string) => {
        const n = makeNode('#text');
        n.textContent = t;
        return n;
      },
      getElementById: (id: string) => walk(appRoot, (n) => n.id === id),
      addEventListener: () => {},
      body: makeNode('body'),
    };
    const fakeThread = {
      threadKey: 'tk-scroll',
      workgroupId: 'northstar',
      workgroupName: 'Northstar',
      platform: 'slack',
      channelKey: 'ck-1',
      channelName: '#rev-ops',
      title: 'Long Thread',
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
      triage: { state: 'active', untilAt: null, atActivity: null, updatedAt: null },
    };
    const fakeFetch = async (url: string) => {
      if (url === '/v1/desk/session') {
        return {
          status: 200,
          ok: true,
          json: async () => ({ pairings: [{ id: 'dev-1', label: 'Mina', userName: 'Mina', platform: 'slack' }] }),
        };
      }
      if (url.includes('/messages')) {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            messages: [{ role: 'assistant', author: 'Quill', at: NOW, text: 'Long update' }],
            artifacts: [],
            reply: 'ready',
          }),
        };
      }
      return {
        status: 200,
        ok: true,
        json: async () => ({
          threads: [fakeThread],
          workgroups: [{ id: 'northstar', name: 'Northstar' }],
          channels: [],
          agents: ['Quill'],
          counts: { waiting_on_you: 1, ready_to_review: 0, half_baked: 0, in_flight: 0, snoozed: 0, done: 0 },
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
      setInterval: (fn: () => void) => {
        pollCb = fn;
        return 1;
      },
      clearInterval: () => {},
      location: { host: 'app.desk.example', hash: '', pathname: '/desk', search: '' },
      history: { replaceState: () => {} },
    });
    vm.runInContext(script, ctx);
    await new Promise((r) => setTimeout(r, 40));

    const drawerBefore = doc.getElementById('desk-drawer-body');
    expect(drawerBefore).not.toBeNull();
    drawerBefore!.scrollTop = 420;

    // Trigger background 20s poll re-render -> drawer scrollTop must remain 420, never snap back to 0.
    pollCb!();
    await new Promise((r) => setTimeout(r, 40));
    const drawerAfter = doc.getElementById('desk-drawer-body');
    expect(drawerAfter).not.toBeNull();
    expect(drawerAfter!.scrollTop).toBe(420);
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

  it('omits multi-workspace copy from the /desk page and exposes themes, layouts, reply setup, and SVG icons', async () => {
    const page = await req('GET', '/desk');
    expect(page.status).toBe(200);
    expect(page.body).not.toMatch(/multiple workspaces/i);
    expect(page.body).not.toMatch(/personal discord/i);
    expect(page.body).not.toMatch(/paired workspaces/i);
    expect(page.body).not.toMatch(/connect your first workspace/i);
    expect(page.body).not.toMatch(/pair a workspace/i);
    expect(page.body).toContain('Enable replies');
    expect(page.body).toContain('Claim send key');
    expect(page.body).toContain('Tokyo Night');
    expect(page.body).toContain('Vesper');
    expect(page.body).toContain('Daylight');
    expect(page.body).toContain('http://www.w3.org/2000/svg');
  });

  it('offers Finish-Line Desk one-click browser pairing on /pair without requiring the mobile app', async () => {
    const token = 'A-_'.repeat(14) + 'A';
    const evalLinkPage = (html: string, hash: string) => {
      const script = /<script>([\s\S]*)<\/script>/.exec(html)![1];
      const nodes: Record<string, { href: string; hidden: boolean; textContent: string }> = {
        open: { href: '', hidden: false, textContent: '' },
        desk: { href: '', hidden: false, textContent: '' },
        note: { href: '', hidden: false, textContent: '' },
      };
      vm.runInNewContext(script, {
        location: { hash, host: 'app.desk.example' },
        document: { getElementById: (id: string) => nodes[id] ?? null },
      });
      return nodes;
    };

    const pairPage = await req('GET', '/pair');
    expect(pairPage.status).toBe(200);
    expect(pairPage.body).toContain('Open in Finish-Line Desk');
    const pairValid = evalLinkPage(pairPage.body, `#${token}`);
    expect(pairValid.desk.href).toBe(`/desk#pair=${token}`);
    expect(pairValid.desk.hidden).toBe(false);
    expect(pairValid.open.href).toBe(`anderton://pair?code=${token}&host=app.desk.example`);
    const pairBad = evalLinkPage(pairPage.body, '#bad');
    expect(pairBad.desk.hidden).toBe(true);
    expect(pairBad.open.hidden).toBe(true);

    const deskPage = await req('GET', '/desk');
    expect(deskPage.body).toContain('consumeUrlHash');
    expect(deskPage.body).toContain('/v1/desk/pair');
  });

  it('mirrors DB expires_at on approvals, surfaces actionable cron asks and human build sign-offs, and suppresses optional asks and automated CI waits', async () => {
    const fresh = new Date().toISOString();
    const fortyDaysAgo = new Date(Date.now() - 40 * 24 * 3_600_000).toISOString();

    // 1. Pure classifier: waitingOn CI / Codex must NOT land in waiting_on_you.
    const ciWait = classifyDeskLane({
      running: false,
      approvals: [],
      asks: [],
      checklist: {
        done: 1,
        total: 2,
        finished: false,
        items: [
          { text: 'Push fix', status: 'done', waitingOn: null },
          { text: 'Check workflow', status: 'waiting', waitingOn: 'CI' },
        ],
      },
      prs: [],
      artifacts: [],
      lastActiveAt: fresh,
      lastHumanReplyAt: null,
      lastAgentReplyAt: fresh,
      nowMs: Date.now(),
    });
    expect(ciWait.lane).toBe('half_baked');

    // Human review waitingOn must STILL land in waiting_on_you.
    const humanReviewWait = classifyDeskLane({
      running: false,
      approvals: [],
      asks: [],
      checklist: {
        done: 1,
        total: 2,
        finished: false,
        items: [
          { text: 'Draft spec', status: 'done', waitingOn: null },
          { text: 'Sign off', status: 'waiting', waitingOn: "Mina's review" },
        ],
      },
      prs: [],
      artifacts: [],
      lastActiveAt: fresh,
      lastHumanReplyAt: null,
      lastAgentReplyAt: fresh,
      nowMs: Date.now(),
    });
    expect(humanReviewWait.lane).toBe('waiting_on_you');

    // 1b. Human sign-off mentioning "build" must NOT be suppressed by the automated-label filter.
    const buildSignOffWait = classifyDeskLane({
      running: false,
      approvals: [],
      asks: [],
      checklist: {
        done: 1,
        total: 2,
        finished: false,
        items: [
          { text: 'Prepare release', status: 'done', waitingOn: null },
          { text: 'Ship release', status: 'waiting', waitingOn: 'Your sign-off on the build' },
        ],
      },
      prs: [],
      artifacts: [],
      lastActiveAt: fresh,
      lastHumanReplyAt: null,
      lastAgentReplyAt: fresh,
      nowMs: Date.now(),
    });
    expect(buildSignOffWait.lane).toBe('waiting_on_you');

    // 2. Approvals mirror DB expires_at (past expires_at hidden; NULL expiry even at 40d and titles containing "withdrawn" stay visible).
    const pastExpiry = new Date(Date.now() - 60_000).toISOString();
    await createSession({
      id: 'sess-stale-ap',
      agent_group_id: 'ag-quiet',
      messaging_group_id: 'mg-north',
      thread_id: 'slack:C_NORTH:810.1',
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: fresh,
      created_at: fresh,
    });
    await getDb().run('UPDATE sessions SET title = ? WHERE id = ?', 'Approval Expiry Contract', 'sess-stale-ap');
    await getDb().run(
      `INSERT INTO pending_approvals
         (approval_id, session_id, agent_group_id, channel_type, request_id, action, payload, created_at, expires_at, platform_id, thread_id, approver_user_id, status, title)
       VALUES ('ap-expired', 'sess-stale-ap', 'ag-quiet', 'slack-north', 'req-exp', 'request_choice', '{}', ?, ?, 'slack:C_NORTH', 'slack:C_NORTH:810.1', NULL, 'pending', 'Expired choice'),
              ('ap-old-40d', 'sess-stale-ap', 'ag-quiet', 'slack-north', 'req-40d', 'request_choice', '{}', ?, NULL, 'slack:C_NORTH', 'slack:C_NORTH:810.1', NULL, 'pending', 'Old choice without expiry'),
              ('ap-withdrawn-word', 'sess-stale-ap', 'ag-quiet', 'slack-north', 'req-wd', 'request_choice', '{}', ?, NULL, 'slack:C_NORTH', 'slack:C_NORTH:810.1', NULL, 'pending', 'Restore withdrawn access')`,
      fresh,
      pastExpiry,
      fortyDaysAgo,
      fresh,
    );

    // 3. Optional outcome ask must not trigger Waiting on You.
    await getDb().run(
      `INSERT INTO work_outcome_receipts
         (workgroup_id, work_item, message_id, session_id, state, platform_message_id, channel_type, platform_id, thread_id, content, created_at, updated_at, delivered_at)
       VALUES ('northstar', 'wi-opt-1', 'msg-opt-1', 'sess-stale-ap', 'delivered', '810.2', 'slack-north', 'slack:C_NORTH', 'slack:C_NORTH:810.1', ?, ?, ?, ?)`,
      JSON.stringify({ reporting: { outcome: { needsYou: 'Optional: tweak labels later if you want' } } }),
      fresh,
      fresh,
      fresh,
    );

    // 4a. Cron task thread with a direct ask surfaces into Waiting on You even when hideCron=true.
    await createSession({
      id: 'sess-cron-ask',
      agent_group_id: 'ag-quiet',
      messaging_group_id: null,
      thread_id: 'system:tasks:nightly-ask',
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: fresh,
      created_at: fresh,
    });
    await getDb().run(
      `INSERT INTO task_thread_anchors (session_id, channel_type, platform_id, thread_platform_id, created_at)
       VALUES ('sess-cron-ask', 'slack-north', 'slack:C_NORTH', '820.1', ?)`,
      fresh,
    );
    archiveMessage(
      {
        id: 'cron-msg-1',
        agentGroupId: 'ag-quiet',
        messagingGroupId: 'mg-north',
        channelType: 'slack-north',
        channelName: '#rev-ops',
        platformId: 'slack:C_NORTH',
        threadId: 'slack:C_NORTH:820.1',
        role: 'assistant',
        senderId: 'B_NORTH',
        senderName: 'Quill',
        senderIsBot: true,
        text: 'Nightly digest needs decision.',
        sentAt: fresh,
      },
      undefined,
    );
    await getDb().run(
      `INSERT INTO work_outcome_receipts
         (workgroup_id, work_item, message_id, session_id, state, platform_message_id, channel_type, platform_id, thread_id, content, created_at, updated_at, delivered_at)
       VALUES ('northstar', 'wi-cron-ask', 'msg-cron-ask', 'sess-cron-ask', 'delivered', '820.2', 'slack-north', 'slack:C_NORTH', 'slack:C_NORTH:820.1', ?, ?, ?, ?)`,
      JSON.stringify({ reporting: { outcome: { needsYou: 'Review nightly digest numbers' } } }),
      fresh,
      fresh,
      fresh,
    );

    // 4b. Routine cron task thread with no ask/approval IS hidden when hideCron=true and visible when hideCron=false.
    await createSession({
      id: 'sess-cron-routine',
      agent_group_id: 'ag-quiet',
      messaging_group_id: null,
      thread_id: 'system:tasks:nightly-routine',
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: fresh,
      created_at: fresh,
    });
    await getDb().run(
      `INSERT INTO task_thread_anchors (session_id, channel_type, platform_id, thread_platform_id, created_at)
       VALUES ('sess-cron-routine', 'slack-north', 'slack:C_NORTH', '821.1', ?)`,
      fresh,
    );
    archiveMessage(
      {
        id: 'cron-msg-2',
        agentGroupId: 'ag-quiet',
        messagingGroupId: 'mg-north',
        channelType: 'slack-north',
        channelName: '#rev-ops',
        platformId: 'slack:C_NORTH',
        threadId: 'slack:C_NORTH:821.1',
        role: 'assistant',
        senderId: 'B_NORTH',
        senderName: 'Quill',
        senderIsBot: true,
        text: 'Nightly routine completed cleanly.',
        sentAt: fresh,
      },
      undefined,
    );

    const mina = await createDevice('slack-north:U_MINA', 'Mina');
    const hiddenRes = JSON.parse(
      (await req('GET', '/v1/desk?hideCron=true', { headers: { authorization: `Bearer ${mina.key}` } })).body,
    ) as {
      threads: Array<{ title: string; lane: string; approvals: Array<{ approvalId: string }>; asks: unknown[] }>;
      hiddenCronCount: number;
    };
    const apCard = hiddenRes.threads.find((t) => t.title === 'Approval Expiry Contract');
    expect(apCard).toBeDefined();
    expect(apCard!.lane).toBe('waiting_on_you');
    expect(apCard!.approvals.map((a) => a.approvalId).sort()).toEqual(['ap-old-40d', 'ap-withdrawn-word']);
    expect(apCard!.asks).toEqual([]);
    expect(hiddenRes.hiddenCronCount).toBe(1);
    expect(hiddenRes.threads).toHaveLength(2);
    expect(hiddenRes.threads.some((t) => t.lane === 'waiting_on_you' && t.asks.length === 1)).toBe(true);

    const shownRes = JSON.parse(
      (await req('GET', '/v1/desk?hideCron=false', { headers: { authorization: `Bearer ${mina.key}` } })).body,
    ) as { threads: Array<{ title: string }>; hiddenCronCount: number };
    expect(shownRes.threads).toHaveLength(3);
    expect(shownRes.hiddenCronCount).toBe(1);
  });

  it('unions explicitly linked accounts in Desk while isolating unlinked same-role owners and revoking access immediately on unlink', async () => {
    const fresh = new Date().toISOString();
    await createUser({
      id: 'slack-south:U_OTHER_OWNER',
      kind: 'human',
      display_name: 'Other Owner',
      created_at: fresh,
    });
    await createUser({
      id: 'slack-south:U_MINA_S',
      kind: 'human',
      display_name: 'Mina South',
      created_at: fresh,
    });
    await getDb().run(
      `INSERT INTO user_roles (user_id, role, agent_group_id, granted_by, granted_at)
       VALUES ('slack-north:U_MINA', 'owner', NULL, NULL, ?),
              ('slack-south:U_OTHER_OWNER', 'owner', NULL, NULL, ?),
              ('slack-south:U_PAT', 'admin', 'ag-south', NULL, ?)`,
      fresh,
      fresh,
      fresh,
    );
    await addMember({ user_id: 'slack-south:U_MINA_S', agent_group_id: 'ag-south', added_by: null, added_at: NOW });
    H.visible.add('C_SOUTH:U_MINA_S');
    H.visible.add('C_SOUTH:U_OTHER_OWNER');

    await createSession({
      id: 'sess-owner-north',
      agent_group_id: 'ag-voice',
      messaging_group_id: 'mg-north',
      thread_id: 'slack:C_NORTH:501.1',
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: fresh,
      created_at: fresh,
    });
    await getDb().run('UPDATE sessions SET title = ? WHERE id = ?', 'North Owner Thread', 'sess-owner-north');

    await createSession({
      id: 'sess-owner-south',
      agent_group_id: 'ag-south',
      messaging_group_id: 'mg-south',
      thread_id: 'slack:C_SOUTH:502.1',
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: fresh,
      created_at: fresh,
    });
    await getDb().run('UPDATE sessions SET title = ? WHERE id = ?', 'South Linked Thread', 'sess-owner-south');

    // Mina's own 1:1 DM in slack-north.
    await createMessagingGroup({
      id: 'mg-dm-owner-north',
      channel_type: 'slack-north',
      platform_id: 'slack:D_MINA_OWN',
      name: 'DM with Mina',
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: fresh,
    });
    await getDb().run(
      'INSERT INTO messaging_group_agents (messaging_group_id, agent_group_id, created_at) VALUES (?, ?, ?)',
      'mg-dm-owner-north',
      'ag-quiet',
      fresh,
    );
    await getDb().run(
      'INSERT INTO user_dms (user_id, channel_type, messaging_group_id, resolved_at) VALUES (?, ?, ?, ?)',
      'slack-north:U_MINA',
      'slack-north',
      'mg-dm-owner-north',
      fresh,
    );
    await createSession({
      id: 'sess-dm-owner-north',
      agent_group_id: 'ag-quiet',
      messaging_group_id: 'mg-dm-owner-north',
      thread_id: null,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: fresh,
      created_at: fresh,
    });
    await getDb().run('UPDATE sessions SET title = ? WHERE id = ?', 'Mina Own DM', 'sess-dm-owner-north');

    // Unlinked same-role owner's 1:1 DM in slack-south MUST NEVER be visible to Mina.
    await createMessagingGroup({
      id: 'mg-dm-other-south',
      channel_type: 'slack-south',
      platform_id: 'slack:D_OTHER_DM',
      name: 'DM with Other Owner',
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: fresh,
    });
    await getDb().run(
      'INSERT INTO messaging_group_agents (messaging_group_id, agent_group_id, created_at) VALUES (?, ?, ?)',
      'mg-dm-other-south',
      'ag-south',
      fresh,
    );
    await getDb().run(
      'INSERT INTO user_dms (user_id, channel_type, messaging_group_id, resolved_at) VALUES (?, ?, ?, ?)',
      'slack-south:U_OTHER_OWNER',
      'slack-south',
      'mg-dm-other-south',
      fresh,
    );
    await createSession({
      id: 'sess-dm-other-south',
      agent_group_id: 'ag-south',
      messaging_group_id: 'mg-dm-other-south',
      thread_id: null,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: fresh,
      created_at: fresh,
    });
    await getDb().run('UPDATE sessions SET title = ? WHERE id = ?', 'Other Owner Private DM', 'sess-dm-other-south');

    // A private channel in slack-south that only U_OTHER_OWNER can see (NOT U_MINA_S).
    await createMessagingGroup({
      id: 'mg-priv-south',
      channel_type: 'slack-south',
      platform_id: 'slack:C_SOUTH_PRIV',
      name: '#south-exec',
      is_group: 1,
      unknown_sender_policy: 'strict',
      created_at: fresh,
    });
    await getDb().run(
      'INSERT INTO messaging_group_agents (messaging_group_id, agent_group_id, created_at) VALUES (?, ?, ?)',
      'mg-priv-south',
      'ag-south',
      fresh,
    );
    await createSession({
      id: 'sess-priv-south',
      agent_group_id: 'ag-south',
      messaging_group_id: 'mg-priv-south',
      thread_id: 'slack:C_SOUTH_PRIV:505.1',
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: fresh,
      created_at: fresh,
    });
    await getDb().run('UPDATE sessions SET title = ? WHERE id = ?', 'Other Owner Private Channel', 'sess-priv-south');
    H.visible.add('C_SOUTH_PRIV:U_OTHER_OWNER');

    const mina = await createDevice('slack-north:U_MINA', 'Mina Single Pair');
    const otherOwner = await createDevice('slack-south:U_OTHER_OWNER', 'Other Owner');
    const pat = await createDevice('slack-south:U_PAT', 'Pat Scoped Admin');

    // 1. Before linking: even though both U_MINA and U_OTHER_OWNER hold global owner roles, Mina sees ONLY
    // Northstar — never Sunridge channels or Other Owner's DM.
    const unlinkedDesk = JSON.parse(
      (await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } })).body,
    ) as {
      threads: Array<{ threadKey: string; title: string; workgroupId: string }>;
      workgroups: Array<{ id: string; name: string }>;
    };
    expect(unlinkedDesk.threads.map((t) => t.title).sort()).toEqual(['Mina Own DM', 'North Owner Thread']);
    expect(unlinkedDesk.workgroups.map((w) => w.id)).toEqual(['northstar']);

    const otherOwnerDesk = JSON.parse(
      (await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${otherOwner.key}` } })).body,
    ) as { threads: Array<{ threadKey: string; title: string }> };
    const otherDmKey = otherOwnerDesk.threads.find((t) => t.title === 'Other Owner Private DM')!.threadKey;
    const otherPrivKey = otherOwnerDesk.threads.find((t) => t.title === 'Other Owner Private Channel')!.threadKey;
    const southKey = otherOwnerDesk.threads.find((t) => t.title === 'South Linked Thread')!.threadKey;
    expect(
      (
        await req('GET', `/v1/desk/threads/${otherDmKey}/messages`, {
          headers: { authorization: `Bearer ${mina.key}` },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await req('GET', `/v1/desk/threads/${southKey}/messages`, {
          headers: { authorization: `Bearer ${mina.key}` },
        })
      ).status,
    ).toBe(404);

    // 2. Link slack-north:U_MINA <-> slack-south:U_MINA_S: Mina now sees South Linked Thread (via U_MINA_S
    // per-person membership) and can read, triage, and steer it, while Other Owner's DM and private channel stay 404.
    await linkUserIdentities('slack-north:U_MINA', 'slack-south:U_MINA_S');

    const linkedDesk = JSON.parse(
      (await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } })).body,
    ) as {
      threads: Array<{ threadKey: string; title: string; workgroupId: string }>;
      workgroups: Array<{ id: string; name: string }>;
    };
    expect(linkedDesk.threads.map((t) => t.title).sort()).toEqual([
      'Mina Own DM',
      'North Owner Thread',
      'South Linked Thread',
    ]);
    expect(linkedDesk.workgroups.map((w) => w.id).sort()).toEqual(['northstar', 'sunridge']);

    // Unlinked Other Owner's DM and private channel (which U_MINA_S cannot see) remain 404 even after linking.
    for (const forbiddenKey of [otherDmKey, otherPrivKey]) {
      expect(
        (
          await req('GET', `/v1/desk/threads/${forbiddenKey}/messages`, {
            headers: { authorization: `Bearer ${mina.key}` },
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await req('POST', `/v1/desk/threads/${forbiddenKey}/triage`, {
            headers: { authorization: `Bearer ${mina.key}`, 'content-type': 'application/json' },
            body: JSON.stringify({ state: 'done' }),
          })
        ).status,
      ).toBe(404);
    }

    expect(
      (
        await req('GET', `/v1/desk/threads/${southKey}/messages`, {
          headers: { authorization: `Bearer ${mina.key}` },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await req('POST', `/v1/desk/threads/${southKey}/triage`, {
          headers: { authorization: `Bearer ${mina.key}`, 'content-type': 'application/json' },
          body: JSON.stringify({ state: 'done' }),
        })
      ).status,
    ).toBe(200);

    // Legacy /v1/threads remains strictly single-workspace even when linked.
    const legacy = JSON.parse(
      (await req('GET', '/v1/threads', { headers: { authorization: `Bearer ${mina.key}` } })).body,
    ) as { threads: Array<{ title: string }> };
    expect(legacy.threads.map((t) => t.title).sort()).toEqual(['Mina Own DM', 'North Owner Thread']);

    // Unlinked scoped admin Pat on Sunridge sees only Sunridge and cannot read Northstar threads.
    const patDesk = JSON.parse(
      (await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${pat.key}` } })).body,
    ) as { threads: Array<{ title: string }>; workgroups: Array<{ id: string }> };
    expect(patDesk.threads.map((t) => t.title)).toEqual(['South Linked Thread']);
    expect(patDesk.workgroups.map((w) => w.id)).toEqual(['sunridge']);
    const northKey = linkedDesk.threads.find((t) => t.title === 'North Owner Thread')!.threadKey;
    expect(
      (
        await req('GET', `/v1/desk/threads/${northKey}/messages`, {
          headers: { authorization: `Bearer ${pat.key}` },
        })
      ).status,
    ).toBe(404);

    // 3. Unlinking removes linked access immediately on subsequent read, triage, and browse.
    await unlinkUserIdentity('slack-south:U_MINA_S');

    expect(
      (
        await req('GET', `/v1/desk/threads/${southKey}/messages`, {
          headers: { authorization: `Bearer ${mina.key}` },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await req('POST', `/v1/desk/threads/${southKey}/triage`, {
          headers: { authorization: `Bearer ${mina.key}`, 'content-type': 'application/json' },
          body: JSON.stringify({ state: 'active' }),
        })
      ).status,
    ).toBe(404);
    const afterUnlinkDesk = JSON.parse(
      (await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } })).body,
    ) as { threads: Array<{ title: string }> };
    expect(afterUnlinkDesk.threads.map((t) => t.title).sort()).toEqual(['Mina Own DM', 'North Owner Thread']);
  });

  it('bounds cross-workspace linked-account search to a single archive walk and one shared top-K cap across workgroups', async () => {
    const baseMs = Date.now() - 60_000;
    const baseIso = new Date(baseMs).toISOString();
    await createUser({ id: 'slack-south:U_MINA_S', kind: 'human', display_name: 'Mina South', created_at: baseIso });
    await addMember({ user_id: 'slack-south:U_MINA_S', agent_group_id: 'ag-south', added_by: null, added_at: NOW });
    await linkUserIdentities('slack-north:U_MINA', 'slack-south:U_MINA_S');
    H.visible.add('C_SOUTH:U_MINA_S');

    // Seed 20 matching threads in northstar and 20 matching threads in sunridge (40 total > SEARCH.limit of 30).
    for (let i = 0; i < 20; i++) {
      const tsNorth = new Date(baseMs + i * 1_000).toISOString();
      const tsSouth = new Date(baseMs + i * 1_000 + 500).toISOString();
      await createSession({
        id: `sess-topk-n-${i}`,
        agent_group_id: 'ag-quiet',
        messaging_group_id: 'mg-north',
        thread_id: `slack:C_NORTH:700.${i}`,
        agent_provider: null,
        status: 'active',
        container_status: 'stopped',
        last_active: tsNorth,
        created_at: tsNorth,
      });
      await getDb().run('UPDATE sessions SET title = ? WHERE id = ?', `SharedNeedle North ${i}`, `sess-topk-n-${i}`);
      await createSession({
        id: `sess-topk-s-${i}`,
        agent_group_id: 'ag-south',
        messaging_group_id: 'mg-south',
        thread_id: `slack:C_SOUTH:701.${i}`,
        agent_provider: null,
        status: 'active',
        container_status: 'stopped',
        last_active: tsSouth,
        created_at: tsSouth,
      });
      await getDb().run('UPDATE sessions SET title = ? WHERE id = ?', `SharedNeedle South ${i}`, `sess-topk-s-${i}`);
    }

    // Archive a unique body-only phrase (not in any title, channel, or agent name) inside voice-disabled ag-south.
    archiveMessage(
      {
        id: 'arch-south-body-only',
        agentGroupId: 'ag-south',
        messagingGroupId: 'mg-south',
        channelType: 'slack-south',
        channelName: '#south-ops',
        platformId: 'slack:C_SOUTH',
        threadId: 'slack:C_SOUTH:701.0',
        role: 'user',
        senderId: 'slack-south:U_PAT',
        senderName: 'Pat',
        senderIsBot: false,
        text: 'Status update with zephyr-body-only-token confirmed.',
        sentAt: new Date(baseMs + 500).toISOString(),
      },
      { workgroupId: 'sunridge' },
    );

    const mina = await createDevice('slack-north:U_MINA', 'Mina Linked');
    await startChannelVisibilityRefresh();
    H.findInMessagesCalls = 0;
    const res = JSON.parse(
      (await req('GET', '/v1/desk?q=SharedNeedle', { headers: { authorization: `Bearer ${mina.key}` } })).body,
    ) as { threads: Array<{ workgroupId: string; title: string }> };

    // Exactly ONE archive walk across all linked workgroups and ONE shared top-K cap (30).
    expect(H.findInMessagesCalls).toBe(1);
    expect(res.threads).toHaveLength(30);
    expect(new Set(res.threads.map((t) => t.workgroupId))).toEqual(new Set(['northstar', 'sunridge']));

    // Body-only archive phrase inside voice-disabled linked agent ag-south MUST match (fails if refresh uses callableWirings).
    H.findInMessagesCalls = 0;
    const bodyOnly = JSON.parse(
      (await req('GET', '/v1/desk?q=zephyr-body-only-token', { headers: { authorization: `Bearer ${mina.key}` } }))
        .body,
    ) as { threads: Array<{ workgroupId: string; title: string }> };
    expect(H.findInMessagesCalls).toBe(1);
    expect(bodyOnly.threads.map((t) => t.title)).toEqual(['SharedNeedle South 0']);
  });

  it('evaluates linked-account visibility per account without dropping a second account and closes sibling-bot alias chains', async () => {
    const fresh = new Date().toISOString();

    // 1. Two linked Discord accounts on the SAME agent where ONLY the second can see a private thread.
    await createUser({ id: 'discord:U_DISC_A', kind: 'human', display_name: 'Mina Disc A', created_at: fresh });
    await createUser({ id: 'discord:U_DISC_B', kind: 'human', display_name: 'Mina Disc B', created_at: fresh });
    await createAgentGroup({
      id: 'ag-disc',
      name: 'Discord Ops',
      folder: 'discord-ops',
      workgroup_id: 'northstar',
      agent_provider: null,
      created_at: fresh,
    });
    await addMember({ user_id: 'discord:U_DISC_A', agent_group_id: 'ag-disc', added_by: null, added_at: fresh });
    await addMember({ user_id: 'discord:U_DISC_B', agent_group_id: 'ag-disc', added_by: null, added_at: fresh });
    await createMessagingGroup({
      id: 'mg-disc-priv',
      channel_type: 'discord',
      platform_id: 'discord:G1:CH_PRIV',
      name: '#disc-ops',
      is_group: 1,
      unknown_sender_policy: 'strict',
      created_at: fresh,
    });
    await getDb().run(
      'INSERT INTO messaging_group_agents (messaging_group_id, agent_group_id, created_at) VALUES (?, ?, ?)',
      'mg-disc-priv',
      'ag-disc',
      fresh,
    );
    await createSession({
      id: 'sess-disc-priv',
      agent_group_id: 'ag-disc',
      messaging_group_id: 'mg-disc-priv',
      thread_id: 'discord:G1:CH_PRIV:TH_PRIV',
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: fresh,
      created_at: fresh,
    });
    await getDb().run('UPDATE sessions SET title = ? WHERE id = ?', 'Second Account Private Thread', 'sess-disc-priv');
    await linkUserIdentities('discord:U_DISC_A', 'discord:U_DISC_B');
    // ONLY U_DISC_B can see TH_PRIV (U_DISC_A cannot).
    H.visible.add('TH_PRIV:U_DISC_B');

    const discA = await createDevice('discord:U_DISC_A', 'Disc A');
    const discDesk = JSON.parse(
      (await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${discA.key}` } })).body,
    ) as { threads: Array<{ threadKey: string; title: string }> };
    const privThread = discDesk.threads.find((t) => t.title === 'Second Account Private Thread');
    expect(privThread).toBeDefined();
    expect(
      (
        await req('GET', `/v1/desk/threads/${privThread!.threadKey}/messages`, {
          headers: { authorization: `Bearer ${discA.key}` },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await req('POST', `/v1/desk/threads/${privThread!.threadKey}/triage`, {
          headers: { authorization: `Bearer ${discA.key}`, 'content-type': 'application/json' },
          body: JSON.stringify({ state: 'done' }),
        })
      ).status,
    ).toBe(200);

    // 2. Sibling-bot alias closure: pairing discord:U_DISC_A discovers slack-south:U_MINA_S through sibling slack-north-2.
    const north2Bot = { userId: 'B_NORTH_2', teamId: 'T_NORTH', username: 'north2' };
    registerSlackBot('slack-north-2', north2Bot);
    try {
      await createUser({ id: 'slack-north-2:U_MINA', kind: 'human', display_name: 'Mina N2', created_at: fresh });
      await createUser({ id: 'slack-south:U_MINA_S', kind: 'human', display_name: 'Mina South', created_at: fresh });
      await linkUserIdentities('discord:U_DISC_A', 'slack-north:U_MINA');
      await linkUserIdentities('slack-north-2:U_MINA', 'slack-south:U_MINA_S');
      const fromDisc = new Set(await linkedAccountsOf('discord:U_DISC_A'));
      const fromSouth = new Set(await linkedAccountsOf('slack-south:U_MINA_S'));
      expect(fromDisc.has('slack-south:U_MINA_S')).toBe(true);
      expect(fromSouth.has('discord:U_DISC_A')).toBe(true);
    } finally {
      unregisterSlackBot('slack-north-2', north2Bot);
    }
  });

  it('renews versioned __Host-nc_desk_r only on GET /desk page load at most daily, never renews legacy cookies, protects pairing mutations by version, and refuses revoked devices despite a fresh cookie', async () => {
    const minaA = await createDevice('slack-north:U_MINA', 'Mina A');
    const minaB = await createDevice('slack-north:U_MINA', 'Mina B');
    const legacyCookie = `__Host-nc_desk_r=${encodeURIComponent(JSON.stringify([{ id: minaA.deviceId, k: minaA.key }]))}`;

    // 1. Legacy cookies without browser id + version still authenticate API calls, but are NEVER renewed on GET /desk
    // or GET /v1/desk (preventing a delayed legacy page load from overwriting a concurrent rollout pairing).
    const pollRes = await req('GET', '/v1/desk', { headers: { cookie: legacyCookie, 'x-desk-request': '1' } });
    expect(pollRes.status).toBe(200);
    expect(pollRes.headers['set-cookie']).toBeUndefined();
    const legacyLoad = await req('GET', '/desk', { headers: { cookie: legacyCookie } });
    expect(legacyLoad.status).toBe(200);
    expect(legacyLoad.headers['set-cookie']).toBeUndefined();

    // 2. Versioned cookie due for renewal (>24h old) slides forward by 30 days on GET /desk with full security flags,
    // and NEVER renews on API polls.
    const browserId = 'browser-slide-001';
    const duePayload = {
      b: browserId,
      v: 1,
      r: Math.floor(Date.now() / 1000) - 25 * 60 * 60,
      p: [
        { id: minaA.deviceId, k: minaA.key },
        { id: minaB.deviceId, k: minaB.key },
      ],
    };
    const dueCookie = `__Host-nc_desk_r=${encodeURIComponent(JSON.stringify(duePayload))}`;
    const duePoll = await req('GET', '/v1/desk', {
      headers: { cookie: dueCookie, 'x-desk-request': '1', 'x-desk-device': minaA.deviceId },
    });
    expect(duePoll.status).toBe(200);
    expect(duePoll.headers['set-cookie']).toBeUndefined();

    const firstLoad = await req('GET', '/desk', { headers: { cookie: dueCookie } });
    expect(firstLoad.status).toBe(200);
    const firstSetCookie = firstLoad.headers['set-cookie']?.find((c) => c.startsWith('__Host-nc_desk_r='));
    expect(firstSetCookie).toBeDefined();
    expect(firstSetCookie).toContain('Path=/');
    expect(firstSetCookie).toContain('HttpOnly');
    expect(firstSetCookie).toContain('Secure');
    expect(firstSetCookie).toContain('SameSite=Strict');
    expect(firstSetCookie).toContain(`Max-Age=${30 * 24 * 60 * 60}`);

    const freshCookiePair = firstSetCookie!.split(';')[0];
    const parsedFresh = JSON.parse(decodeURIComponent(freshCookiePair.slice('__Host-nc_desk_r='.length))) as {
      b: string;
      v: number;
      r: number;
      p: Array<{ id: string; k: string }>;
    };
    expect(parsedFresh.b).toBe(browserId);
    expect(parsedFresh.v).toBe(1);
    expect(parsedFresh.r).toBeGreaterThan(duePayload.r);
    expect(parsedFresh.p).toEqual([
      { id: minaA.deviceId, k: minaA.key },
      { id: minaB.deviceId, k: minaB.key },
    ]);

    // 3. Immediate second GET /desk with the renewed cookie does NOT re-issue Set-Cookie (at most daily).
    const secondLoad = await req('GET', '/desk', { headers: { cookie: freshCookiePair } });
    expect(secondLoad.status).toBe(200);
    expect(secondLoad.headers['set-cookie']).toBeUndefined();

    // 4. Pairing mutation bumps browser version: a delayed GET /desk carrying the older version MUST NOT overwrite it.
    const removed = await req('DELETE', `/v1/desk/pairings/${minaB.deviceId}`, {
      headers: { cookie: dueCookie, 'x-desk-request': '1' },
    });
    expect(removed.status).toBe(200);
    const racingStaleLoad = await req('GET', '/desk', { headers: { cookie: dueCookie } });
    expect(racingStaleLoad.status).toBe(200);
    expect(racingStaleLoad.headers['set-cookie']).toBeUndefined();

    // 5. Cross-origin GET /desk never emits a renewal cookie even for a due versioned cookie.
    const crossSiteCookie = `__Host-nc_desk_r=${encodeURIComponent(
      JSON.stringify({
        b: 'browser-cross-origin',
        v: 1,
        r: Math.floor(Date.now() / 1000) - 25 * 60 * 60,
        p: [{ id: minaA.deviceId, k: minaA.key }],
      }),
    )}`;
    const crossSiteLoad = await req('GET', '/desk', {
      headers: { cookie: crossSiteCookie, origin: 'https://evil.example' },
    });
    expect(crossSiteLoad.status).toBe(200);
    expect(crossSiteLoad.headers['set-cookie']).toBeUndefined();

    // 6. Revoking the device immediately rejects API requests even when presenting the freshly renewed cookie,
    // and GET /desk will not renew a revoked versioned cookie.
    await deleteDevice(minaA.deviceId);
    const afterRevokeApi = await req('GET', '/v1/desk', {
      headers: { cookie: freshCookiePair, 'x-desk-request': '1', 'x-desk-device': minaA.deviceId },
    });
    expect(afterRevokeApi.status).toBe(401);
    expect(afterRevokeApi.headers['set-cookie']).toBeUndefined();
    const afterRevokeLoad = await req('GET', '/desk', { headers: { cookie: crossSiteCookie } });
    expect(afterRevokeLoad.status).toBe(200);
    expect(afterRevokeLoad.headers['set-cookie']).toBeUndefined();
  });

  it('enforces group admission on Desk 1:1 DMs and fresh visibility on triage', async () => {
    const fresh = new Date().toISOString();
    // 1. DM branch enforces mayCall: once Mina is removed from ag-quiet, her 1:1 DM with Quill disappears and cannot be read.
    await createMessagingGroup({
      id: 'mg-dm-mina',
      channel_type: 'slack-north',
      platform_id: 'slack:D_MINA_DM',
      name: 'DM with Mina',
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: fresh,
    });
    await getDb().run(
      'INSERT INTO messaging_group_agents (messaging_group_id, agent_group_id, created_at) VALUES (?, ?, ?)',
      'mg-dm-mina',
      'ag-quiet',
      fresh,
    );
    await getDb().run(
      'INSERT INTO user_dms (user_id, channel_type, messaging_group_id, resolved_at) VALUES (?, ?, ?, ?)',
      'slack-north:U_MINA',
      'slack-north',
      'mg-dm-mina',
      fresh,
    );
    await createSession({
      id: 'sess-dm-mina',
      agent_group_id: 'ag-quiet',
      messaging_group_id: 'mg-dm-mina',
      thread_id: null,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: fresh,
      created_at: fresh,
    });
    await getDb().run('UPDATE sessions SET title = ? WHERE id = ?', 'Mina Quill DM', 'sess-dm-mina');

    const mina = await createDevice('slack-north:U_MINA', 'Mina');
    const minaCookie = `__Host-nc_desk_r=${encodeURIComponent(JSON.stringify([{ id: mina.deviceId, k: mina.key }]))}`;
    const beforeDm = JSON.parse(
      (await req('GET', '/v1/desk', { headers: { cookie: minaCookie, 'x-desk-request': '1' } })).body,
    ) as { threads: Array<{ title: string; threadKey: string }> };
    const dmKey = beforeDm.threads.find((t) => t.title === 'Mina Quill DM')?.threadKey;
    expect(dmKey).toBeDefined();

    await getDb().run(
      "DELETE FROM agent_group_members WHERE user_id = 'slack-north:U_MINA' AND agent_group_id = 'ag-quiet'",
    );
    const afterDm = JSON.parse(
      (await req('GET', '/v1/desk', { headers: { cookie: minaCookie, 'x-desk-request': '1' } })).body,
    ) as { threads: Array<{ title: string }> };
    expect(afterDm.threads.find((t) => t.title === 'Mina Quill DM')).toBeUndefined();
    const dmReadAfterRemove = await req('GET', `/v1/desk/threads/${dmKey}/messages`, {
      headers: { cookie: minaCookie, 'x-desk-request': '1' },
    });
    expect(dmReadAfterRemove.status).toBe(404);

    // 2. Triage uses fresh platform visibility: revoking channel access after a cached list read returns 404.
    await createSession({
      id: 'sess-race-channel',
      agent_group_id: 'ag-voice',
      messaging_group_id: 'mg-north',
      thread_id: 'slack:C_NORTH:901.1',
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: fresh,
      created_at: fresh,
    });
    await getDb().run('UPDATE sessions SET title = ? WHERE id = ?', 'Race Channel', 'sess-race-channel');
    const warmList = await req('GET', '/v1/desk', { headers: { cookie: minaCookie, 'x-desk-request': '1' } });
    expect(warmList.status).toBe(200);
    const raceKey = (
      JSON.parse(warmList.body) as { threads: Array<{ title: string; threadKey: string }> }
    ).threads.find((t) => t.title === 'Race Channel')!.threadKey;
    H.visible.delete('C_NORTH:U_MINA');
    H.visible.delete('*:U_MINA');
    const staleTriage = await req('POST', `/v1/desk/threads/${raceKey}/triage`, {
      headers: { cookie: minaCookie, 'x-desk-request': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'done' }),
    });
    expect(staleTriage.status).toBe(404);
  });

  it('bounds status-dot animations and preserves #pair= / #claim= extraction in /desk script', async () => {
    const pageRes = await req('GET', '/desk');
    expect(pageRes.status).toBe(200);
    const style = /<style>([\s\S]*?)<\/style>/.exec(pageRes.body)?.[1] ?? '';
    const script = /<script>([\s\S]*)<\/script>/.exec(pageRes.body)?.[1] ?? '';
    expect(style).not.toMatch(/animation:[^;]*\binfinite\b/);
    expect(script).toContain('/v1/desk/claim');
    expect(script).toContain('/v1/desk/replies/enable');
    expect(script).toContain('/v1/desk/uploads');
  });

  it('refuses Slack replies when only a linked account has agent access, even in the same workspace and channel', async () => {
    const fresh = new Date().toISOString();
    const teamBot = { userId: 'BEXAMPLE9', teamId: 'TEXAMPLE9', username: 'team1bot' };
    const prevClientId = process.env.MOBILE_SLACK_SEND_CLIENT_ID;
    const prevTeamId = process.env.MOBILE_SLACK_SEND_TEAM_ID;
    const posts: Array<{ agent: string; channel: string; text: string; threadTs?: string }> = [];

    registerSlackBot('slack-team1', teamBot);
    process.env.MOBILE_SLACK_SEND_CLIENT_ID = 'client-test-1';
    process.env.MOBILE_SLACK_SEND_TEAM_ID = 'TEXAMPLE9';
    _setSlackSendDepsForTest({
      apiFor: async (agent) => ({
        postMessage: async (channel, text, threadTs) => {
          posts.push({ agent, channel, text, threadTs });
          return { ok: true, ts: '1712345699.000100' };
        },
        authTest: async () => ({ ok: true, userId: 'UPAIRED9', teamId: 'TEXAMPLE9', scopes: ['chat:write'] }),
        shareFiles: async () => ({ ok: true }),
      }),
    });

    try {
      await createUser({ id: 'slack-team1:UPAIRED9', kind: 'human', display_name: 'Paired User', created_at: fresh });
      await createUser({ id: 'slack-team1:ULINKED9', kind: 'human', display_name: 'Linked User', created_at: fresh });
      await createAgentGroup({
        id: 'ag-team1-secret',
        name: 'Team1 Secret Agent',
        folder: 'team1-secret',
        workgroup_id: 'northstar',
        agent_provider: null,
        created_at: fresh,
      });
      // Only ULINKED9 has access to ag-team1-secret; UPAIRED9 does not.
      await addMember({
        user_id: 'slack-team1:ULINKED9',
        agent_group_id: 'ag-team1-secret',
        added_by: null,
        added_at: fresh,
      });
      await createMessagingGroup({
        id: 'mg-team1',
        channel_type: 'slack-team1',
        platform_id: 'slack:CEXAMPLE9',
        name: '#team1-shared',
        is_group: 1,
        unknown_sender_policy: 'strict',
        created_at: fresh,
      });
      await getDb().run(
        'INSERT INTO messaging_group_agents (messaging_group_id, agent_group_id, created_at) VALUES (?, ?, ?)',
        'mg-team1',
        'ag-team1-secret',
        fresh,
      );
      await createSession({
        id: 'sess-team1-secret',
        agent_group_id: 'ag-team1-secret',
        messaging_group_id: 'mg-team1',
        thread_id: 'slack:CEXAMPLE9:1712345678.000100',
        agent_provider: null,
        status: 'active',
        container_status: 'stopped',
        last_active: fresh,
        created_at: fresh,
      });
      await getDb().run(
        'UPDATE sessions SET title = ? WHERE id = ?',
        'Same Workspace Linked Secret',
        'sess-team1-secret',
      );

      await linkUserIdentities('slack-team1:UPAIRED9', 'slack-team1:ULINKED9');
      H.visible.add('CEXAMPLE9:UPAIRED9');
      H.visible.add('CEXAMPLE9:ULINKED9');

      const paired = await createDevice('slack-team1:UPAIRED9', 'Paired');
      const pairedSend = (await issueSendKey(paired.deviceId))!;
      const linked = await createDevice('slack-team1:ULINKED9', 'Linked');
      const linkedSend = (await issueSendKey(linked.deviceId))!;

      const deskRes = JSON.parse(
        (await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${paired.key}` } })).body,
      ) as { threads: Array<{ threadKey: string; title: string; ownAccount: boolean }> };
      const target = deskRes.threads.find((t) => t.title === 'Same Workspace Linked Secret');
      expect(target).toBeDefined();

      // POST reply as UPAIRED9 is refused (404) and posts nothing to Slack.
      const refused = await req('POST', `/v1/desk/threads/${target!.threadKey}/messages`, {
        headers: { authorization: `Bearer ${pairedSend}`, 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'Unauthorized cross-account reply', sendId: 'send-paired-00000001' }),
      });
      expect(refused.status).toBe(404);
      expect(posts).toEqual([]);

      // Drawer read succeeds via linked account, marks ownAccount=false, and omits reply capability for UPAIRED9.
      expect(target!.ownAccount).toBe(false);
      const msgRes = await req('GET', `/v1/desk/threads/${target!.threadKey}/messages`, {
        headers: { authorization: `Bearer ${paired.key}` },
      });
      expect(msgRes.status).toBe(200);
      const msgBody = JSON.parse(msgRes.body) as { reply?: unknown };
      expect(msgBody.reply).toBeUndefined();

      // Control: ULINKED9 (who owns access to ag-team1-secret) CAN post through the same route.
      const allowed = await req('POST', `/v1/desk/threads/${target!.threadKey}/messages`, {
        headers: { authorization: `Bearer ${linkedSend}`, 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'Authorized reply from owner', sendId: 'send-linked-00000001' }),
      });
      expect(allowed.status).toBe(200);
      expect(posts).toHaveLength(1);
      expect(posts[0].channel).toBe('CEXAMPLE9');
    } finally {
      unregisterSlackBot('slack-team1', teamBot);
      if (prevClientId === undefined) delete process.env.MOBILE_SLACK_SEND_CLIENT_ID;
      else process.env.MOBILE_SLACK_SEND_CLIENT_ID = prevClientId;
      if (prevTeamId === undefined) delete process.env.MOBILE_SLACK_SEND_TEAM_ID;
      else process.env.MOBILE_SLACK_SEND_TEAM_ID = prevTeamId;
      _setSlackSendDepsForTest(null);
      _resetSlackSendForTest();
      _resetReplyForTest();
    }
  });

  it('keeps the pairing that can reply when deduplicating linked threads across workspaces in /desk', async () => {
    const pageRes = await req('GET', '/desk');
    const script = /<script>([\s\S]*)<\/script>/.exec(pageRes.body)?.[1] ?? '';

    interface MockNode {
      tag: string;
      id: string;
      className: string;
      textContent: string;
      value: string;
      hidden: boolean;
      innerHTML: string;
      attrs: Record<string, string>;
      children: MockNode[];
      listeners: Record<string, Array<(ev: unknown) => void>>;
      appendChild(c: MockNode): MockNode;
      setAttribute(k: string, v: string): void;
      addEventListener(type: string, fn: (ev: unknown) => void): void;
      focus(): void;
      click(): void;
    }
    const makeNode = (tag: string): MockNode => {
      const node: MockNode = {
        tag,
        id: '',
        className: '',
        textContent: '',
        value: '',
        hidden: false,
        get innerHTML() {
          return '';
        },
        set innerHTML(_v: string) {
          this.children = [];
        },
        attrs: {},
        children: [],
        listeners: {},
        appendChild(c) {
          this.children.push(c);
          return c;
        },
        setAttribute(k, v) {
          this.attrs[k] = v;
        },
        addEventListener(type, fn) {
          (this.listeners[type] ??= []).push(fn);
        },
        focus() {},
        click() {
          this.listeners.click?.forEach((fn) => fn({ preventDefault() {}, stopPropagation() {} }));
        },
      };
      return node;
    };
    const walk = (node: MockNode, pred: (n: MockNode) => boolean): MockNode | null => {
      if (pred(node)) return node;
      for (const c of node.children) {
        const hit = walk(c, pred);
        if (hit) return hit;
      }
      return null;
    };

    const appRoot = makeNode('div');
    appRoot.id = 'app';
    const bodyNode = makeNode('body');
    bodyNode.appendChild(appRoot);
    const doc = {
      activeElement: null,
      createElement: (tag: string) => makeNode(tag),
      createElementNS: (_ns: string, tag: string) => makeNode(tag),
      createTextNode: (t: string) => {
        const n = makeNode('#text');
        n.textContent = t;
        return n;
      },
      getElementById: (id: string) => walk(appRoot, (n) => n.id === id),
      addEventListener: () => {},
      body: bodyNode,
    };

    const postedDevices: string[] = [];
    const baseThread = {
      threadKey: 'tk-ws-b-1',
      workgroupId: 'sunridge',
      workgroupName: 'Sunridge',
      platform: 'slack',
      channelKey: 'ck-south',
      channelName: '#south-ops',
      title: 'Workspace B Reply Thread',
      dmWith: null,
      lane: 'waiting_on_you',
      laneReason: 'Needs decision',
      waitingSince: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
      lastHumanReplyAt: null,
      lastAgentReplyAt: new Date().toISOString(),
      permalink: null,
      agents: [{ sessionId: 's1', agentGroupId: 'ag-south', name: 'SouthBot', avatarUrl: null, running: false }],
      checklist: null,
      approvals: [],
      asks: [{ id: 'ask-1', text: 'Approve deploy?', askedAt: new Date().toISOString() }],
      prs: [],
      triage: { state: 'active', untilAt: null, atActivity: null, updatedAt: null },
    };

    const fakeFetch = async (url: string, init?: { method?: string; headers?: Record<string, string> }) => {
      if (url === '/v1/desk/session') {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            pairings: [
              // Workspace A paired FIRST, Workspace B paired SECOND.
              { id: 'dev-ws-a', label: 'Workspace A', userName: 'Mina A', platform: 'slack', canSend: true },
              { id: 'dev-ws-b', label: 'Workspace B', userName: 'Mina B', platform: 'slack', canSend: true },
            ],
          }),
        };
      }
      if (url.startsWith('/v1/desk?')) {
        const dev = init?.headers?.['X-Desk-Device'];
        return {
          status: 200,
          ok: true,
          json: async () => ({
            threads: [{ ...baseThread, ownAccount: dev === 'dev-ws-b' }],
            workgroups: [{ id: 'sunridge', name: 'Sunridge' }],
            channels: [],
            agents: ['SouthBot'],
            counts: { waiting_on_you: 1, ready_to_review: 0, half_baked: 0, in_flight: 0, snoozed: 0, done: 0 },
            hiddenCronCount: 0,
          }),
        };
      }
      if (url.startsWith('/v1/desk/threads/tk-ws-b-1/messages')) {
        if (init?.method === 'POST') {
          postedDevices.push(init.headers?.['X-Desk-Device'] ?? '');
          return { status: 200, ok: true, json: async () => ({ outcome: 'sent' }) };
        }
        return { status: 200, ok: true, json: async () => ({ messages: [], artifacts: [] }) };
      }
      return { status: 200, ok: true, json: async () => ({}) };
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
      crypto: { getRandomValues: (b: Uint8Array) => b.fill(2) },
      setTimeout,
      clearTimeout,
      setInterval: () => 1,
      clearInterval: () => {},
      location: { host: 'app.desk.example', hash: '' },
    });
    vm.runInContext(script, ctx);
    await new Promise((r) => setTimeout(r, 30));

    // Open the deduplicated thread row, type a reply, and click Send.
    const row =
      walk(appRoot, (n) => n.className.includes('row') && n.textContent.includes('Workspace B Reply Thread')) ??
      walk(
        appRoot,
        (n) => n.className.includes('row') && walk(n, (c) => c.textContent === 'Workspace B Reply Thread') !== null,
      );
    expect(row).not.toBeNull();
    row!.click();
    await new Promise((r) => setTimeout(r, 30));

    const textarea = walk(appRoot, (n) => n.id === 'desk-steer-input');
    expect(textarea).not.toBeNull();
    textarea!.value = 'Go ahead and ship';
    textarea!.listeners.input?.forEach((fn) => fn({}));

    const sendBtn = walk(
      appRoot,
      (n) => n.tag === 'button' && n.children.some((c) => c.textContent.includes('Send to Slack')),
    );
    expect(sendBtn).not.toBeNull();
    sendBtn!.click();
    await new Promise((r) => setTimeout(r, 30));

    // Must send under dev-ws-b (the pairing that owns the thread and can reply), NOT dev-ws-a.
    expect(postedDevices).toEqual(['dev-ws-b']);
  });

  it('preserves remaining Max-Age without renewing to 30 days when GET /v1/desk/session prunes a revoked pairing', async () => {
    const minaA = await createDevice('slack-north:U_MINA', 'Mina A');
    const minaB = await createDevice('slack-north:U_MINA', 'Mina B');
    const originalRenewedAt = Math.floor(Date.now() / 1000) - 29 * 24 * 60 * 60;
    const oldCookie = `__Host-nc_desk_r=${encodeURIComponent(
      JSON.stringify({
        b: 'browser-day29-prune',
        v: 1,
        r: originalRenewedAt,
        p: [
          { id: minaA.deviceId, k: minaA.key },
          { id: minaB.deviceId, k: minaB.key },
        ],
      }),
    )}`;

    await deleteDevice(minaB.deviceId);
    const sessionRes = await req('GET', '/v1/desk/session', {
      headers: { cookie: oldCookie, 'x-desk-request': '1' },
    });
    expect(sessionRes.status).toBe(200);
    const parsedSession = JSON.parse(sessionRes.body) as { pairings: Array<{ id: string }> };
    expect(parsedSession.pairings.map((p) => p.id)).toEqual([minaA.deviceId]);

    const rewritten = sessionRes.headers['set-cookie']?.find((c) => c.startsWith('__Host-nc_desk_r='));
    expect(rewritten).toBeDefined();
    const maxAgeMatch = /Max-Age=(\d+)/.exec(rewritten!);
    expect(maxAgeMatch).not.toBeNull();
    const maxAge = Number(maxAgeMatch![1]);
    // Approximately 1 day remaining (86,400s), strictly NOT renewed to 30 days (2,592,000s).
    expect(maxAge).toBeGreaterThan(0);
    expect(maxAge).toBeLessThanOrEqual(24 * 60 * 60 + 60);

    const payload = JSON.parse(decodeURIComponent(rewritten!.split(';')[0].slice('__Host-nc_desk_r='.length))) as {
      r: number;
      p: Array<{ id: string }>;
    };
    expect(payload.r).toBe(originalRenewedAt);
    expect(payload.p.map((e) => e.id)).toEqual([minaA.deviceId]);
  });

  it('keeps an 8-day-old unanswered cron decision ask visible under hideCron=true in both browse and title search', async () => {
    const dayMs = 24 * 60 * 60_000;
    const eightDaysAgo = new Date(Date.now() - 8 * dayMs).toISOString();
    const oneDayAgo = new Date(Date.now() - dayMs).toISOString();

    // Case A: 8-day-old cron thread with an 8-day-old unanswered ask (within 14d open-asks store, past old 7d cap).
    await createSession({
      id: 'sess-cron-day8-search',
      agent_group_id: 'ag-quiet',
      messaging_group_id: null,
      thread_id: 'system:tasks:day8-search-ask',
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: eightDaysAgo,
      created_at: eightDaysAgo,
    });
    await getDb().run(
      'UPDATE sessions SET title = ? WHERE id = ?',
      'Day8 Cron Search Decision',
      'sess-cron-day8-search',
    );
    await getDb().run(
      `INSERT INTO task_thread_anchors (session_id, channel_type, platform_id, thread_platform_id, created_at)
       VALUES ('sess-cron-day8-search', 'slack-north', 'slack:C_NORTH', '825.1', ?)`,
      eightDaysAgo,
    );
    await getDb().run(
      `INSERT INTO thread_titles (thread_id, channel_type, title, first_message, attempts, created_at, title_source)
       VALUES ('slack:C_NORTH:825.1', 'slack-north', 'Day8 Cron Search Decision', 'Day8 Cron Search Decision', 0, ?, 'auto')`,
      eightDaysAgo,
    );
    archiveMessage(
      {
        id: 'cron-day8-search-msg',
        agentGroupId: 'ag-quiet',
        messagingGroupId: 'mg-north',
        channelType: 'slack-north',
        channelName: '#rev-ops',
        platformId: 'slack:C_NORTH',
        threadId: 'slack:C_NORTH:825.1',
        role: 'assistant',
        senderId: 'B_NORTH',
        senderName: 'Quill',
        senderIsBot: true,
        text: 'Nightly migration needs approval.',
        sentAt: eightDaysAgo,
      },
      undefined,
    );
    await getDb().run(
      `INSERT INTO work_outcome_receipts
         (workgroup_id, work_item, message_id, session_id, state, platform_message_id, channel_type, platform_id, thread_id, content, created_at, updated_at, delivered_at)
       VALUES ('northstar', 'wi-cron-day8-search', 'msg-cron-day8-search', 'sess-cron-day8-search', 'delivered', '825.2', 'slack-north', 'slack:C_NORTH', 'slack:C_NORTH:825.1', ?, ?, ?, ?)`,
      JSON.stringify({ reporting: { outcome: { needsYou: 'Approve day-8 cron migration' } } }),
      eightDaysAgo,
      eightDaysAgo,
      eightDaysAgo,
    );

    // Case B: cron thread active 1 day ago (in browse window) carrying an 8-day-old unanswered ask.
    await createSession({
      id: 'sess-cron-day8-browse',
      agent_group_id: 'ag-quiet',
      messaging_group_id: null,
      thread_id: 'system:tasks:day8-browse-ask',
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: oneDayAgo,
      created_at: eightDaysAgo,
    });
    await getDb().run(
      `INSERT INTO task_thread_anchors (session_id, channel_type, platform_id, thread_platform_id, created_at)
       VALUES ('sess-cron-day8-browse', 'slack-north', 'slack:C_NORTH', '826.1', ?)`,
      oneDayAgo,
    );
    await getDb().run(
      `INSERT INTO thread_titles (thread_id, channel_type, title, first_message, attempts, created_at, title_source)
       VALUES ('slack:C_NORTH:826.1', 'slack-north', 'Day8 Cron Browse Decision', 'Day8 Cron Browse Decision', 0, ?, 'auto')`,
      oneDayAgo,
    );
    archiveMessage(
      {
        id: 'cron-day8-browse-msg',
        agentGroupId: 'ag-quiet',
        messagingGroupId: 'mg-north',
        channelType: 'slack-north',
        channelName: '#rev-ops',
        platformId: 'slack:C_NORTH',
        threadId: 'slack:C_NORTH:826.1',
        role: 'assistant',
        senderId: 'B_NORTH',
        senderName: 'Quill',
        senderIsBot: true,
        text: 'Rollout status still awaiting decision.',
        sentAt: oneDayAgo,
      },
      undefined,
    );
    await getDb().run(
      `INSERT INTO work_outcome_receipts
         (workgroup_id, work_item, message_id, session_id, state, platform_message_id, channel_type, platform_id, thread_id, content, created_at, updated_at, delivered_at)
       VALUES ('northstar', 'wi-cron-day8-browse', 'msg-cron-day8-browse', 'sess-cron-day8-browse', 'delivered', '826.2', 'slack-north', 'slack:C_NORTH', 'slack:C_NORTH:826.1', ?, ?, ?, ?)`,
      JSON.stringify({ reporting: { outcome: { needsYou: 'Confirm day-8 browse rollout' } } }),
      eightDaysAgo,
      eightDaysAgo,
      eightDaysAgo,
    );

    const mina = await createDevice('slack-north:U_MINA', 'Mina');

    const searchRes = JSON.parse(
      (
        await req('GET', '/v1/desk?hideCron=true&q=Day8%20Cron%20Search', {
          headers: { authorization: `Bearer ${mina.key}` },
        })
      ).body,
    ) as { threads: Array<{ title: string; lane: string; asks: Array<{ text: string }> }>; hiddenCronCount: number };
    const searchThread = searchRes.threads.find((t) => t.title === 'Day8 Cron Search Decision');
    expect(searchThread).toBeDefined();
    expect(searchThread!.lane).toBe('waiting_on_you');
    expect(searchThread!.asks.map((a) => a.text)).toEqual(['Approve day-8 cron migration']);

    const browseRes = JSON.parse(
      (await req('GET', '/v1/desk?hideCron=true', { headers: { authorization: `Bearer ${mina.key}` } })).body,
    ) as { threads: Array<{ title: string; lane: string; asks: Array<{ text: string }> }> };
    const browseThread = browseRes.threads.find((t) => t.title === 'Day8 Cron Browse Decision');
    expect(browseThread).toBeDefined();
    expect(browseThread!.lane).toBe('waiting_on_you');
    expect(browseThread!.asks.map((a) => a.text)).toEqual(['Confirm day-8 browse rollout']);
  });

  it('renders human speaker names, human styling, and timestamps from the real messages endpoint in /desk drawer', async () => {
    const nowMs = Date.now();
    const agentAt = new Date(nowMs - 120_000).toISOString();
    const humanAt = new Date(nowMs - 60_000).toISOString();

    await createSession({
      id: 'sess-drawer-msgs',
      agent_group_id: 'ag-quiet',
      messaging_group_id: 'mg-north',
      thread_id: 'slack:C_NORTH:950.1',
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: humanAt,
      created_at: agentAt,
    });
    await getDb().run('UPDATE sessions SET title = ? WHERE id = ?', 'Drawer Speaker Attribution', 'sess-drawer-msgs');
    archiveMessage(
      {
        id: 'drawer-msg-agent',
        agentGroupId: 'ag-quiet',
        messagingGroupId: 'mg-north',
        channelType: 'slack-north',
        channelName: '#rev-ops',
        platformId: 'slack:C_NORTH',
        threadId: 'slack:C_NORTH:950.1',
        role: 'assistant',
        senderId: 'B_NORTH',
        senderName: 'Quill',
        senderIsBot: true,
        text: 'Draft ready for sign-off.',
        sentAt: agentAt,
      },
      undefined,
    );
    archiveMessage(
      {
        id: 'drawer-msg-human',
        agentGroupId: 'ag-quiet',
        messagingGroupId: 'mg-north',
        channelType: 'slack-north',
        channelName: '#rev-ops',
        platformId: 'slack:C_NORTH',
        threadId: 'slack:C_NORTH:950.1',
        role: 'user',
        senderId: 'slack-north:U_MINA',
        senderName: 'Mina',
        senderIsBot: false,
        text: 'Looks good, approved.',
        sentAt: humanAt,
      },
      undefined,
    );

    const mina = await createDevice('slack-north:U_MINA', 'Mina');
    const deskPayload = JSON.parse(
      (await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${mina.key}` } })).body,
    ) as { threads: Array<{ threadKey: string; title: string }> };
    const thread = deskPayload.threads.find((t) => t.title === 'Drawer Speaker Attribution');
    expect(thread).toBeDefined();
    const messagesPayload = JSON.parse(
      (
        await req('GET', `/v1/desk/threads/${thread!.threadKey}/messages`, {
          headers: { authorization: `Bearer ${mina.key}` },
        })
      ).body,
    ) as { messages: Array<{ speaker: string; fromAgent: boolean; sentAt: string; text: string }> };
    expect(messagesPayload.messages).toHaveLength(2);

    const pageRes = await req('GET', '/desk');
    const script = /<script>([\s\S]*)<\/script>/.exec(pageRes.body)?.[1] ?? '';

    interface DomNode {
      tag: string;
      id: string;
      className: string;
      textContent: string;
      value: string;
      hidden: boolean;
      innerHTML: string;
      attrs: Record<string, string>;
      children: DomNode[];
      listeners: Record<string, Array<(ev: unknown) => void>>;
      appendChild(c: DomNode): DomNode;
      setAttribute(k: string, v: string): void;
      addEventListener(type: string, fn: (ev: unknown) => void): void;
      focus(): void;
      click(): void;
    }
    const makeNode = (tag: string): DomNode => {
      let textVal = '';
      return {
        tag,
        id: '',
        className: '',
        get textContent() {
          return textVal;
        },
        set textContent(v: string) {
          textVal = v;
          if (v === '') this.children = [];
        },
        value: '',
        hidden: false,
        get innerHTML() {
          return '';
        },
        set innerHTML(_v: string) {
          this.children = [];
        },
        attrs: {},
        children: [],
        listeners: {},
        appendChild(c) {
          this.children.push(c);
          return c;
        },
        setAttribute(k, v) {
          this.attrs[k] = v;
        },
        addEventListener(type, fn) {
          (this.listeners[type] ??= []).push(fn);
        },
        focus() {},
        click() {
          this.listeners.click?.forEach((fn) => fn({ preventDefault() {}, stopPropagation() {} }));
        },
      };
    };
    const collectAll = (node: DomNode, pred: (n: DomNode) => boolean, out: DomNode[] = []): DomNode[] => {
      if (pred(node)) out.push(node);
      for (const c of node.children) collectAll(c, pred, out);
      return out;
    };

    const appRoot = makeNode('div');
    appRoot.id = 'app';
    const bodyNode = makeNode('body');
    bodyNode.appendChild(appRoot);
    const doc = {
      activeElement: null,
      createElement: (tag: string) => makeNode(tag),
      createElementNS: (_ns: string, tag: string) => makeNode(tag),
      createTextNode: (t: string) => {
        const n = makeNode('#text');
        n.textContent = t;
        return n;
      },
      getElementById: (id: string) => collectAll(appRoot, (n) => n.id === id)[0] ?? null,
      addEventListener: () => {},
      body: bodyNode,
    };

    const fakeFetch = async (url: string) => {
      if (url === '/v1/desk/session') {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            pairings: [{ id: mina.deviceId, label: 'Mina', userName: 'Mina', platform: 'slack', canSend: false }],
          }),
        };
      }
      if (url.startsWith('/v1/desk?')) {
        return { status: 200, ok: true, json: async () => deskPayload };
      }
      if (url === `/v1/desk/threads/${thread!.threadKey}/messages`) {
        return { status: 200, ok: true, json: async () => messagesPayload };
      }
      return { status: 200, ok: true, json: async () => ({}) };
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
      crypto: { getRandomValues: (b: Uint8Array) => b.fill(3) },
      setTimeout,
      clearTimeout,
      setInterval: () => 1,
      clearInterval: () => {},
      location: { host: 'app.desk.example', hash: '' },
    });
    vm.runInContext(script, ctx);
    await new Promise((r) => setTimeout(r, 30));

    const row = collectAll(
      appRoot,
      (n) =>
        n.className.includes('row') && collectAll(n, (c) => c.textContent === 'Drawer Speaker Attribution').length > 0,
    )[0];
    expect(row).toBeDefined();
    row.click();
    await new Promise((r) => setTimeout(r, 30));

    const msgCards = collectAll(appRoot, (n) => n.className === 'msg' || n.className === 'msg human');
    expect(msgCards).toHaveLength(2);

    const agentCard = msgCards.find(
      (m) => collectAll(m, (c) => c.textContent === 'Draft ready for sign-off.').length > 0,
    );
    const humanCard = msgCards.find((m) => collectAll(m, (c) => c.textContent === 'Looks good, approved.').length > 0);
    expect(agentCard).toBeDefined();
    expect(humanCard).toBeDefined();

    expect(agentCard!.className).toBe('msg');
    expect(collectAll(agentCard!, (c) => c.className === 'msg-author')[0]?.textContent).toBe('Quill');
    const agentHeadSpans = collectAll(agentCard!, (c) => c.className === 'msg-head')[0]?.children ?? [];
    expect(agentHeadSpans[1]?.textContent.trim().length).toBeGreaterThan(0);

    expect(humanCard!.className).toBe('msg human');
    expect(collectAll(humanCard!, (c) => c.className === 'msg-author')[0]?.textContent).toBe('Mina');
    const humanHeadSpans = collectAll(humanCard!, (c) => c.className === 'msg-head')[0]?.children ?? [];
    expect(humanHeadSpans[1]?.textContent.trim().length).toBeGreaterThan(0);
  });

  it('never writes __Host-nc_desk_s from GET /v1/desk/session, filters expired/legacy entries in memory, and preserves surviving send expiry on remove', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const minaA = await createDevice('slack-north:U_MINA', 'Mina A');
    const minaB = await createDevice('slack-north:U_MINA', 'Mina B');
    const sendKeyA = (await issueSendKey(minaA.deviceId))!;
    const sendKeyB = (await issueSendKey(minaB.deviceId))!;

    // Read cookie was JUST renewed on day 29 (~30 days left), while send entries expire in ~1 day.
    const readCookie = `__Host-nc_desk_r=${encodeURIComponent(
      JSON.stringify({
        b: 'browser-send-expiry-01',
        v: 2,
        r: nowSec,
        p: [
          { id: minaA.deviceId, k: minaA.key },
          { id: minaB.deviceId, k: minaB.key },
        ],
      }),
    )}`;
    const sendExpiresAt = nowSec + 24 * 60 * 60;
    const mixedSendCookie = `__Host-nc_desk_s=${encodeURIComponent(
      JSON.stringify([
        { id: minaA.deviceId, s: sendKeyA, e: sendExpiresAt },
        { id: minaB.deviceId, s: sendKeyB, e: nowSec - 60 },
      ]),
    )}`;

    // 1. GET /v1/desk/session filters expired entries in memory only and NEVER emits Set-Cookie for __Host-nc_desk_s
    // (so a stale poll response cannot overwrite a concurrent fresh claim).
    const sessionRes = await req('GET', '/v1/desk/session', {
      headers: { cookie: `${readCookie}; ${mixedSendCookie}`, 'x-desk-request': '1' },
    });
    expect(sessionRes.status).toBe(200);
    expect(sessionRes.headers['set-cookie']?.find((c) => c.startsWith('__Host-nc_desk_s='))).toBeUndefined();
    expect((JSON.parse(sessionRes.body) as { pairings: Array<{ id: string; canSend: boolean }> }).pairings).toEqual([
      expect.objectContaining({ id: minaA.deviceId, canSend: true }),
      expect.objectContaining({ id: minaB.deviceId, canSend: false }),
    ]);

    // 2. Legacy send entries (no `e`) are also refused in memory (`canSend: false`) without writing __Host-nc_desk_s.
    const legacySendCookie = `__Host-nc_desk_s=${encodeURIComponent(
      JSON.stringify([
        { id: minaA.deviceId, s: sendKeyA },
        { id: minaB.deviceId, s: sendKeyB },
      ]),
    )}`;
    const legacyRes = await req('GET', '/v1/desk/session', {
      headers: { cookie: `${readCookie}; ${legacySendCookie}`, 'x-desk-request': '1' },
    });
    expect(legacyRes.status).toBe(200);
    expect(legacyRes.headers['set-cookie']?.find((c) => c.startsWith('__Host-nc_desk_s='))).toBeUndefined();
    expect((JSON.parse(legacyRes.body) as { pairings: Array<{ id: string; canSend: boolean }> }).pairings).toEqual([
      expect.objectContaining({ id: minaA.deviceId, canSend: false }),
      expect.objectContaining({ id: minaB.deviceId, canSend: false }),
    ]);

    // 3. DELETE /v1/desk/pairings/:id DOES rewrite __Host-nc_desk_s and preserves the surviving entry's ~1 day expiry
    // (never extending to the renewed 30-day read cookie).
    const datedSendCookie = `__Host-nc_desk_s=${encodeURIComponent(
      JSON.stringify([
        { id: minaA.deviceId, s: sendKeyA, e: sendExpiresAt },
        { id: minaB.deviceId, s: sendKeyB, e: sendExpiresAt },
      ]),
    )}`;
    const removeRes = await req('DELETE', `/v1/desk/pairings/${minaB.deviceId}`, {
      headers: { cookie: `${readCookie}; ${datedSendCookie}`, 'x-desk-request': '1' },
    });
    expect(removeRes.status).toBe(200);
    const prunedSendSet = removeRes.headers['set-cookie']?.find((c) => c.startsWith('__Host-nc_desk_s='));
    expect(prunedSendSet).toBeDefined();
    const sendMaxAge = Number(/Max-Age=(\d+)/.exec(prunedSendSet!)?.[1] ?? NaN);
    expect(sendMaxAge).toBeGreaterThan(0);
    expect(sendMaxAge).toBeLessThanOrEqual(24 * 60 * 60 + 60);
    const rewrittenSendEntries = JSON.parse(
      decodeURIComponent(prunedSendSet!.split(';')[0].slice('__Host-nc_desk_s='.length)),
    ) as Array<{ id: string; e?: number }>;
    expect(rewrittenSendEntries).toEqual([expect.objectContaining({ id: minaA.deviceId, e: sendExpiresAt })]);
  });

  it('preserves unresolved asks across linked accounts and when browser deduplication picks a reply-capable pairing', async () => {
    const fresh = new Date().toISOString();
    await createUser({ id: 'slack-north:U_SORA', kind: 'human', display_name: 'Sora Kim', created_at: fresh });
    await addMember({ user_id: 'slack-north:U_SORA', agent_group_id: 'ag-quiet', added_by: null, added_at: fresh });
    await linkUserIdentities('slack-north:U_MINA', 'slack-north:U_SORA');
    H.visible.add('C_NORTH:U_SORA');

    await createSession({
      id: 'sess-linked-named-ask',
      agent_group_id: 'ag-quiet',
      messaging_group_id: 'mg-north',
      thread_id: 'slack:C_NORTH:960.1',
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: fresh,
      created_at: fresh,
    });
    await getDb().run('UPDATE sessions SET title = ? WHERE id = ?', 'Q4 Cutover Approval', 'sess-linked-named-ask');
    await getDb().run(
      `INSERT INTO work_outcome_receipts
         (workgroup_id, work_item, message_id, session_id, state, platform_message_id, channel_type, platform_id, thread_id, content, created_at, updated_at, delivered_at)
       VALUES ('northstar', 'wi-linked-ask', 'msg-linked-ask', 'sess-linked-named-ask', 'delivered', '960.2', 'slack-north', 'slack:C_NORTH', 'slack:C_NORTH:960.1', ?, ?, ?, ?)`,
      JSON.stringify({ reporting: { outcome: { needsYou: 'Mina: approve the Q4 cutover' } } }),
      fresh,
      fresh,
      fresh,
    );

    // 1. Server-side: Sora's /v1/desk keeps the ask addressed to her linked account Mina.
    const sora = await createDevice('slack-north:U_SORA', 'Sora');
    const soraDesk = JSON.parse(
      (await req('GET', '/v1/desk', { headers: { authorization: `Bearer ${sora.key}` } })).body,
    ) as { threads: Array<{ title: string; lane: string; asks: Array<{ text: string }> }> };
    const soraCard = soraDesk.threads.find((t) => t.title === 'Q4 Cutover Approval');
    expect(soraCard).toBeDefined();
    expect(soraCard!.lane).toBe('waiting_on_you');
    expect(soraCard!.asks.map((a) => a.text)).toEqual(['Mina: approve the Q4 cutover']);

    // 2. Browser-side: even when copy A has the open ask (canSend: false) and copy B omits it (canSend: true),
    // deduplication keeps the open ask in Waiting on You while still sending under copy B.
    const pageRes = await req('GET', '/desk');
    const script = /<script>([\s\S]*)<\/script>/.exec(pageRes.body)?.[1] ?? '';

    interface MergeNode {
      tag: string;
      id: string;
      className: string;
      textContent: string;
      value: string;
      hidden: boolean;
      attrs: Record<string, string>;
      children: MergeNode[];
      listeners: Record<string, Array<(ev: unknown) => void>>;
      appendChild(c: MergeNode): MergeNode;
      setAttribute(k: string, v: string): void;
      addEventListener(type: string, fn: (ev: unknown) => void): void;
      focus(): void;
      click(): void;
    }
    const makeNode = (tag: string): MergeNode => {
      let textVal = '';
      return {
        tag,
        id: '',
        className: '',
        get textContent() {
          return textVal;
        },
        set textContent(v: string) {
          textVal = v;
          if (v === '') this.children = [];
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
        setAttribute(k, v) {
          this.attrs[k] = v;
        },
        addEventListener(type, fn) {
          (this.listeners[type] ??= []).push(fn);
        },
        focus() {},
        click() {
          this.listeners.click?.forEach((fn) => fn({ preventDefault() {}, stopPropagation() {} }));
        },
      };
    };
    const collectAll = (node: MergeNode, pred: (n: MergeNode) => boolean, out: MergeNode[] = []): MergeNode[] => {
      if (pred(node)) out.push(node);
      for (const c of node.children) collectAll(c, pred, out);
      return out;
    };

    const appRoot = makeNode('div');
    appRoot.id = 'app';
    const bodyNode = makeNode('body');
    bodyNode.appendChild(appRoot);
    const doc = {
      activeElement: null,
      createElement: (tag: string) => makeNode(tag),
      createElementNS: (_ns: string, tag: string) => makeNode(tag),
      createTextNode: (t: string) => {
        const n = makeNode('#text');
        n.textContent = t;
        return n;
      },
      getElementById: (id: string) => collectAll(appRoot, (n) => n.id === id)[0] ?? null,
      addEventListener: () => {},
      body: bodyNode,
    };

    const postedDevices: string[] = [];
    const baseCard = {
      threadKey: 'tk-dual-ask-1',
      workgroupId: 'northstar',
      workgroupName: 'Northstar',
      platform: 'slack',
      channelKey: 'ck-north',
      channelName: '#rev-ops',
      title: 'Dual Account Ask Merge',
      dmWith: null,
      ownAccount: true,
      waitingSince: fresh,
      lastActiveAt: fresh,
      lastHumanReplyAt: null,
      lastAgentReplyAt: fresh,
      permalink: null,
      agents: [{ sessionId: 's1', agentGroupId: 'ag-quiet', name: 'Quill', avatarUrl: null, running: false }],
      checklist: null,
      approvals: [],
      prs: [],
      triage: { state: 'active', untilAt: null, atActivity: null, updatedAt: null },
    };

    const fakeFetch = async (url: string, init?: { method?: string; headers?: Record<string, string> }) => {
      if (url === '/v1/desk/session') {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            pairings: [
              { id: 'dev-mina', label: 'Mina', userName: 'Mina', platform: 'slack', canSend: false },
              { id: 'dev-sora', label: 'Sora', userName: 'Sora', platform: 'slack', canSend: true },
            ],
          }),
        };
      }
      if (url.startsWith('/v1/desk?')) {
        const dev = init?.headers?.['X-Desk-Device'];
        if (dev === 'dev-mina') {
          return {
            status: 200,
            ok: true,
            json: async () => ({
              threads: [
                {
                  ...baseCard,
                  lane: 'waiting_on_you',
                  laneReason: 'Mina: approve the Q4 cutover',
                  asks: [{ id: 'ask-mina-1', text: 'Mina: approve the Q4 cutover', askedAt: fresh }],
                },
              ],
              workgroups: [{ id: 'northstar', name: 'Northstar' }],
              channels: [],
              agents: ['Quill'],
              counts: { waiting_on_you: 1, ready_to_review: 0, half_baked: 0, in_flight: 0, snoozed: 0, done: 0 },
              hiddenCronCount: 0,
            }),
          };
        }
        return {
          status: 200,
          ok: true,
          json: async () => ({
            threads: [
              {
                ...baseCard,
                lane: 'ready_to_review',
                laneReason: 'Ready to review',
                asks: [],
              },
            ],
            workgroups: [{ id: 'northstar', name: 'Northstar' }],
            channels: [],
            agents: ['Quill'],
            counts: { waiting_on_you: 0, ready_to_review: 1, half_baked: 0, in_flight: 0, snoozed: 0, done: 0 },
            hiddenCronCount: 0,
          }),
        };
      }
      if (url.startsWith('/v1/desk/threads/tk-dual-ask-1/messages')) {
        if (init?.method === 'POST') {
          postedDevices.push(init.headers?.['X-Desk-Device'] ?? '');
          return { status: 200, ok: true, json: async () => ({ outcome: 'sent' }) };
        }
        return { status: 200, ok: true, json: async () => ({ messages: [], artifacts: [] }) };
      }
      return { status: 200, ok: true, json: async () => ({}) };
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
      crypto: { getRandomValues: (b: Uint8Array) => b.fill(4) },
      setTimeout,
      clearTimeout,
      setInterval: () => 1,
      clearInterval: () => {},
      location: { host: 'app.desk.example', hash: '' },
    });
    vm.runInContext(script, ctx);
    await new Promise((r) => setTimeout(r, 30));

    // Card stays in Waiting on You with Mina's ask intact.
    const row = collectAll(
      appRoot,
      (n) => n.className.includes('row') && collectAll(n, (c) => c.textContent === 'Dual Account Ask Merge').length > 0,
    )[0];
    expect(row).toBeDefined();
    expect(collectAll(appRoot, (n) => n.textContent.includes('Mina: approve the Q4 cutover')).length).toBeGreaterThan(
      0,
    );

    // Clicking the row opens the drawer showing the ask AND sends replies via dev-sora.
    row.click();
    await new Promise((r) => setTimeout(r, 30));
    const drawer = collectAll(appRoot, (n) => n.id === 'selected-drawer')[0];
    expect(drawer).toBeDefined();
    expect(collectAll(drawer, (n) => n.textContent.includes('Mina: approve the Q4 cutover')).length).toBeGreaterThan(0);

    const textarea = collectAll(appRoot, (n) => n.id === 'desk-steer-input')[0];
    expect(textarea).toBeDefined();
    textarea.value = 'Approved for cutover';
    textarea.listeners.input?.forEach((fn) => fn({}));
    const sendBtn = collectAll(
      appRoot,
      (n) => n.tag === 'button' && n.children.some((c) => c.textContent.includes('Send to Slack')),
    )[0];
    expect(sendBtn).toBeDefined();
    sendBtn.click();
    await new Promise((r) => setTimeout(r, 30));
    expect(postedDevices).toEqual(['dev-sora']);
  });

  it('drops legacy send entries without expiry on claim so a replacement pairing after 8 legacy entries succeeds and never carries legacy entries forward', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const legacyDevices: Array<{ deviceId: string; key: string; sendKey: string }> = [];
    for (let i = 0; i < 8; i++) {
      const dev = await createDevice('slack-north:U_MINA', `Legacy ${i}`);
      const sendKey = (await issueSendKey(dev.deviceId))!;
      legacyDevices.push({ ...dev, sendKey });
    }
    // Revoke the 8th device and pair a replacement.
    await deleteDevice(legacyDevices[7].deviceId);
    const replacement = await createDevice('slack-north:U_MINA', 'Replacement');
    const { claim } = issueClaim(replacement.deviceId);

    const legacySendCookie = `__Host-nc_desk_s=${encodeURIComponent(
      JSON.stringify(legacyDevices.map((d) => ({ id: d.deviceId, s: d.sendKey }))),
    )}`;
    const readEntries = [
      ...legacyDevices.slice(0, 7).map((d) => ({ id: d.deviceId, k: d.key })),
      { id: replacement.deviceId, k: replacement.key },
    ];
    const readCookie = `__Host-nc_desk_r=${encodeURIComponent(
      JSON.stringify({ b: 'browser-legacy-drop-01', v: 2, r: nowSec, p: readEntries }),
    )}`;

    const claimRes = await req('POST', '/v1/desk/claim', {
      headers: {
        cookie: `${readCookie}; ${legacySendCookie}`,
        'x-desk-request': '1',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ deviceId: replacement.deviceId, claim }),
    });
    expect(claimRes.status).toBe(200);
    const setSend = claimRes.headers['set-cookie']?.find((c) => c.startsWith('__Host-nc_desk_s='));
    expect(setSend).toBeDefined();
    const writtenEntries = JSON.parse(
      decodeURIComponent(setSend!.split(';')[0].slice('__Host-nc_desk_s='.length)),
    ) as Array<{ id: string; s: string; e?: number }>;
    // Legacy entries with no `e` must NOT be carried forward; only the replacement entry with a valid `e` is written.
    expect(writtenEntries).toHaveLength(1);
    expect(writtenEntries[0].id).toBe(replacement.deviceId);
    expect(writtenEntries[0].e).toBeGreaterThan(nowSec);

    // Presenting the written cookie to /v1/desk/session confirms replacement has canSend=true (never truncated as a 9th entry).
    const nextSendCookiePair = setSend!.split(';')[0];
    const sessRes = await req('GET', '/v1/desk/session', {
      headers: { cookie: `${readCookie}; ${nextSendCookiePair}`, 'x-desk-request': '1' },
    });
    expect(sessRes.status).toBe(200);
    const pairings = (JSON.parse(sessRes.body) as { pairings: Array<{ id: string; canSend: boolean }> }).pairings;
    expect(pairings.find((p) => p.id === replacement.deviceId)?.canSend).toBe(true);
    for (const old of legacyDevices.slice(0, 7)) {
      expect(pairings.find((p) => p.id === old.deviceId)?.canSend).toBe(false);
    }
  });

  it('refreshes canSend on polls, disables Send and Attach in flight, never auto-retries on 401, and posts via alternate pairing only on the next user click', async () => {
    const pageRes = await req('GET', '/desk');
    const script = /<script>([\s\S]*)<\/script>/.exec(pageRes.body)?.[1] ?? '';

    interface PollNode {
      tag: string;
      id: string;
      className: string;
      textContent: string;
      value: string;
      hidden: boolean;
      files?: Array<{ name: string; type: string }>;
      attrs: Record<string, string>;
      children: PollNode[];
      listeners: Record<string, Array<(ev: unknown) => void>>;
      appendChild(c: PollNode): PollNode;
      setAttribute(k: string, v: string): void;
      addEventListener(type: string, fn: (ev: unknown) => void): void;
      focus(): void;
      click(): void;
    }
    const makeDom = () => {
      const makeNode = (tag: string): PollNode => {
        let textVal = '';
        return {
          tag,
          id: '',
          className: '',
          get textContent() {
            return textVal;
          },
          set textContent(v: string) {
            textVal = v;
            if (v === '') this.children = [];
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
          setAttribute(k, v) {
            this.attrs[k] = v;
          },
          addEventListener(type, fn) {
            (this.listeners[type] ??= []).push(fn);
          },
          focus() {},
          click() {
            this.listeners.click?.forEach((fn) => fn({ preventDefault() {}, stopPropagation() {} }));
          },
        };
      };
      const collectAll = (node: PollNode, pred: (n: PollNode) => boolean, out: PollNode[] = []): PollNode[] => {
        if (pred(node)) out.push(node);
        for (const c of node.children) collectAll(c, pred, out);
        return out;
      };
      const appRoot = makeNode('div');
      appRoot.id = 'app';
      const bodyNode = makeNode('body');
      bodyNode.appendChild(appRoot);
      const doc = {
        hidden: false,
        activeElement: null,
        createElement: (tag: string) => makeNode(tag),
        createElementNS: (_ns: string, tag: string) => makeNode(tag),
        createTextNode: (t: string) => {
          const n = makeNode('#text');
          n.textContent = t;
          return n;
        },
        getElementById: (id: string) => collectAll(appRoot, (n) => n.id === id)[0] ?? null,
        addEventListener: () => {},
        body: bodyNode,
      };
      return { appRoot, doc, collectAll };
    };

    const fresh = new Date().toISOString();
    const sharedThread = {
      threadKey: 'tk-stagger-1',
      workgroupId: 'northstar',
      workgroupName: 'Northstar',
      platform: 'slack',
      channelKey: 'ck-north',
      channelName: '#rev-ops',
      title: 'Staggered Expiry Thread',
      dmWith: null,
      ownAccount: true,
      lane: 'waiting_on_you',
      laneReason: 'Needs sign-off',
      waitingSince: fresh,
      lastActiveAt: fresh,
      lastHumanReplyAt: null,
      lastAgentReplyAt: fresh,
      permalink: null,
      agents: [{ sessionId: 's1', agentGroupId: 'ag-quiet', name: 'Quill', avatarUrl: null, running: false }],
      checklist: null,
      approvals: [],
      asks: [{ id: 'ask-stagger', text: 'Sign off?', askedAt: fresh }],
      prs: [],
      triage: { state: 'active', untilAt: null, atActivity: null, updatedAt: null },
    };

    // Phase A: background poll refreshes /v1/desk/session and re-ranks dev-b ahead of expired dev-a.
    {
      const { appRoot, doc, collectAll } = makeDom();
      let canSendA = true;
      let pollFn: (() => void) | null = null;
      const posted: string[] = [];
      const fakeFetch = async (url: string, init?: { method?: string; headers?: Record<string, string> }) => {
        if (url === '/v1/desk/session') {
          return {
            status: 200,
            ok: true,
            json: async () => ({
              pairings: [
                { id: 'dev-a', label: 'A', userName: 'Mina A', platform: 'slack', canSend: canSendA },
                { id: 'dev-b', label: 'B', userName: 'Mina B', platform: 'slack', canSend: true },
              ],
            }),
          };
        }
        if (url.startsWith('/v1/desk?')) {
          return {
            status: 200,
            ok: true,
            json: async () => ({
              threads: [sharedThread],
              workgroups: [{ id: 'northstar', name: 'Northstar' }],
              channels: [],
              agents: ['Quill'],
              counts: { waiting_on_you: 1, ready_to_review: 0, half_baked: 0, in_flight: 0, snoozed: 0, done: 0 },
              hiddenCronCount: 0,
            }),
          };
        }
        if (url.startsWith('/v1/desk/threads/tk-stagger-1/messages')) {
          if (init?.method === 'POST') {
            const dev = init.headers?.['X-Desk-Device'] ?? '';
            posted.push(dev);
            return dev === 'dev-b'
              ? { status: 200, ok: true, json: async () => ({ outcome: 'sent' }) }
              : { status: 401, ok: false, json: async () => ({ error: 'Send key expired.' }) };
          }
          return { status: 200, ok: true, json: async () => ({ messages: [], artifacts: [] }) };
        }
        return { status: 200, ok: true, json: async () => ({}) };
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
        crypto: { getRandomValues: (b: Uint8Array) => b.fill(5) },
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

      // dev-a expires before the next background poll; poll must refresh canSend and re-rank to dev-b.
      canSendA = false;
      expect(pollFn).not.toBeNull();
      pollFn!();
      await new Promise((r) => setTimeout(r, 40));

      const textarea = collectAll(appRoot, (n) => n.id === 'desk-steer-input')[0];
      expect(textarea).toBeDefined();
      textarea.value = 'Reply after poll re-rank';
      textarea.listeners.input?.forEach((fn) => fn({}));
      const sendBtn = collectAll(
        appRoot,
        (n) => n.tag === 'button' && n.children.some((c) => c.textContent.includes('Send to Slack')),
      )[0];
      expect(sendBtn).toBeDefined();
      sendBtn.click();
      await new Promise((r) => setTimeout(r, 40));
      expect(posted).toEqual(['dev-b']);
    }

    // Phase B & C: no automatic 401 retry; overlapping poll + Attach/Send clicks mid-send cannot double-post or
    // swap the submitted file; user's explicit next Send click posts through Account B; when Account B also expires,
    // composer switches to Enable replies.
    {
      const { appRoot, doc, collectAll } = makeDom();
      let canSendA = true;
      let canSendB = true;
      let pollFn: (() => void) | null = null;
      let releaseFirstUpload: (() => void) | null = null;
      const uploads: Array<{ device: string; filename: string }> = [];
      const posted: Array<{ device: string; files: string[] }> = [];
      const fakeFetch = async (
        url: string,
        init?: { method?: string; headers?: Record<string, string>; body?: string },
      ) => {
        if (url === '/v1/desk/session') {
          return {
            status: 200,
            ok: true,
            json: async () => ({
              pairings: [
                { id: 'dev-a', label: 'Account A', userName: 'Mina A', platform: 'slack', canSend: canSendA },
                { id: 'dev-b', label: 'Account B', userName: 'Mina B', platform: 'slack', canSend: canSendB },
              ],
            }),
          };
        }
        if (url.startsWith('/v1/desk?')) {
          return {
            status: 200,
            ok: true,
            json: async () => ({
              threads: [sharedThread],
              workgroups: [{ id: 'northstar', name: 'Northstar' }],
              channels: [],
              agents: ['Quill'],
              counts: { waiting_on_you: 1, ready_to_review: 0, half_baked: 0, in_flight: 0, snoozed: 0, done: 0 },
              hiddenCronCount: 0,
            }),
          };
        }
        if (url === '/v1/desk/uploads') {
          const dev = init?.headers?.['X-Desk-Device'] ?? '';
          const filename = decodeURIComponent(init?.headers?.['X-Filename'] ?? '');
          uploads.push({ device: dev, filename });
          if (dev === 'dev-a' && uploads.length === 1) {
            await new Promise<void>((resolve) => {
              releaseFirstUpload = resolve;
            });
            return { status: 401, ok: false, json: async () => ({ error: 'Send key expired.' }) };
          }
          return { status: 200, ok: true, json: async () => ({ uploadId: `up-${uploads.length}` }) };
        }
        if (url.startsWith('/v1/desk/threads/tk-stagger-1/messages')) {
          if (init?.method === 'POST') {
            const dev = init.headers?.['X-Desk-Device'] ?? '';
            const body = init.body ? (JSON.parse(init.body) as { files?: string[] }) : {};
            posted.push({ device: dev, files: body.files ?? [] });
            if ((dev === 'dev-a' && !canSendA) || (dev === 'dev-b' && !canSendB)) {
              return { status: 401, ok: false, json: async () => ({ error: 'Send key expired.' }) };
            }
            return { status: 200, ok: true, json: async () => ({ outcome: 'sent' }) };
          }
          return { status: 200, ok: true, json: async () => ({ messages: [], artifacts: [] }) };
        }
        return { status: 200, ok: true, json: async () => ({}) };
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
        crypto: { getRandomValues: (b: Uint8Array) => b.fill(6) },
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

      // Attach report.txt and type a draft, then click Send (dev-a upload is held in flight).
      const fileInput1 = collectAll(appRoot, (n) => n.tag === 'input' && n.attrs.type === 'file')[0];
      expect(fileInput1).toBeDefined();
      fileInput1.files = [{ name: 'report.txt', type: 'text/plain' }];
      fileInput1.listeners.change?.forEach((fn) => fn({}));

      const textarea1 = collectAll(appRoot, (n) => n.id === 'desk-steer-input')[0];
      expect(textarea1).toBeDefined();
      textarea1.value = 'Hold my draft';
      textarea1.listeners.input?.forEach((fn) => fn({}));

      const sendBtn1 = collectAll(
        appRoot,
        (n) => n.tag === 'button' && n.children.some((c) => c.textContent.includes('Send to Slack')),
      )[0];
      sendBtn1.click();
      await new Promise((r) => setTimeout(r, 20));

      // While send is in flight: BOTH Send and Attach are disabled.
      const inFlightAttach = collectAll(appRoot, (n) => n.tag === 'button' && n.textContent === 'Attach')[0];
      const inFlightSend = collectAll(
        appRoot,
        (n) => n.tag === 'button' && n.children.some((c) => c.textContent.includes('Sending')),
      )[0];
      expect(inFlightAttach?.attrs.disabled).toBeDefined();
      expect(inFlightSend?.attrs.disabled).toBeDefined();

      // Overlap a background poll that switches winning pairing from dev-a to dev-b mid-send,
      // and attempt both a second Send click and swapping the file while the first send is still pending.
      canSendA = false;
      pollFn!();
      await new Promise((r) => setTimeout(r, 30));
      const postPollSend = collectAll(
        appRoot,
        (n) =>
          n.tag === 'button' &&
          n.children.some((c) => c.textContent.includes('Sending') || c.textContent.includes('Send to Slack')),
      )[0];
      expect(postPollSend?.attrs.disabled).toBeDefined();
      postPollSend?.click();

      const postPollFile = collectAll(appRoot, (n) => n.tag === 'input' && n.attrs.type === 'file')[0];
      if (postPollFile) {
        postPollFile.files = [{ name: 'unsubmitted.txt', type: 'text/plain' }];
        postPollFile.listeners.change?.forEach((fn) => fn({}));
      }
      await new Promise((r) => setTimeout(r, 20));
      // Still only the single held upload to dev-a — no double send started during poll overlap.
      expect(uploads).toEqual([{ device: 'dev-a', filename: 'report.txt' }]);
      expect(posted).toEqual([]);

      // Release the held dev-a upload with 401: Desk MUST NOT auto-retry; draft + original file stay intact;
      // status explains Send will now go through Account B.
      releaseFirstUpload!();
      await new Promise((r) => setTimeout(r, 40));
      expect(uploads).toEqual([{ device: 'dev-a', filename: 'report.txt' }]);
      expect(posted).toEqual([]);
      expect(
        collectAll(appRoot, (n) => n.textContent.includes('Account A') && n.textContent.includes('Account B')).length,
      ).toBeGreaterThan(0);
      const after401Box = collectAll(appRoot, (n) => n.id === 'desk-steer-input')[0];
      expect(after401Box?.value).toBe('Hold my draft');

      // Only the user's explicit next Send click posts — through Account B with the original report.txt.
      const retryBtn = collectAll(
        appRoot,
        (n) => n.tag === 'button' && n.children.some((c) => c.textContent.includes('Send to Slack')),
      )[0];
      expect(retryBtn).toBeDefined();
      expect(retryBtn.attrs.disabled).toBeUndefined();
      retryBtn.click();
      await new Promise((r) => setTimeout(r, 40));
      expect(uploads).toEqual([
        { device: 'dev-a', filename: 'report.txt' },
        { device: 'dev-b', filename: 'report.txt' },
      ]);
      expect(posted).toEqual([{ device: 'dev-b', files: ['up-2'] }]);

      // Phase C: dev-b now expires too; Send gets 401, refreshes session (none canSend), shows Enable replies prompt.
      canSendB = false;
      const textarea2 = collectAll(appRoot, (n) => n.id === 'desk-steer-input')[0];
      expect(textarea2).toBeDefined();
      textarea2.value = 'All expired reply';
      textarea2.listeners.input?.forEach((fn) => fn({}));
      const sendBtn2 = collectAll(
        appRoot,
        (n) => n.tag === 'button' && n.children.some((c) => c.textContent.includes('Send to Slack')),
      )[0];
      sendBtn2.click();
      await new Promise((r) => setTimeout(r, 40));
      expect(posted).toEqual([
        { device: 'dev-b', files: ['up-2'] },
        { device: 'dev-b', files: [] },
      ]);
      expect(collectAll(appRoot, (n) => n.id === 'desk-steer-input')).toHaveLength(0);
      expect(
        collectAll(appRoot, (n) => n.tag === 'button' && n.textContent === 'Enable replies').length,
      ).toBeGreaterThan(0);
    }
  });

  const makeComposerDom = () => {
    interface PinNode {
      tag: string;
      id: string;
      className: string;
      textContent: string;
      value: string;
      hidden: boolean;
      files?: Array<{ name: string; type: string }>;
      attrs: Record<string, string>;
      children: PinNode[];
      listeners: Record<string, Array<(ev: unknown) => void>>;
      appendChild(c: PinNode): PinNode;
      setAttribute(k: string, v: string): void;
      addEventListener(type: string, fn: (ev: unknown) => void): void;
      contains(other: unknown): boolean;
      focus(): void;
      click(): void;
    }
    const makeNode = (tag: string): PinNode => {
      let textVal = '';
      return {
        tag,
        id: '',
        className: '',
        get textContent() {
          return textVal;
        },
        set textContent(v: string) {
          textVal = v;
          if (v === '') this.children = [];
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
        setAttribute(k, v) {
          this.attrs[k] = v;
        },
        addEventListener(type, fn) {
          (this.listeners[type] ??= []).push(fn);
        },
        contains(other) {
          if (other === this) return true;
          return this.children.some((c) => c.contains(other));
        },
        focus() {},
        click() {
          this.listeners.click?.forEach((fn) => fn({ preventDefault() {}, stopPropagation() {} }));
        },
      };
    };
    const collectAll = (node: PinNode, pred: (n: PinNode) => boolean, out: PinNode[] = []): PinNode[] => {
      if (pred(node)) out.push(node);
      for (const c of node.children) collectAll(c, pred, out);
      return out;
    };
    const appRoot = makeNode('div');
    appRoot.id = 'app';
    const bodyNode = makeNode('body');
    bodyNode.appendChild(appRoot);
    const doc = {
      hidden: false,
      activeElement: null,
      createElement: (tag: string) => makeNode(tag),
      createElementNS: (_ns: string, tag: string) => makeNode(tag),
      createTextNode: (t: string) => {
        const n = makeNode('#text');
        n.textContent = t;
        return n;
      },
      getElementById: (id: string) => collectAll(appRoot, (n) => n.id === id)[0] ?? null,
      addEventListener: () => {},
      body: bodyNode,
    };
    const fresh = new Date().toISOString();
    const threadFixture = {
      threadKey: 'tk-pin-lock-1',
      workgroupId: 'northstar',
      workgroupName: 'Northstar',
      platform: 'slack',
      channelKey: 'ck-north',
      channelName: '#rev-ops',
      title: 'Sender Pin & Lock Reset',
      dmWith: null,
      ownAccount: true,
      lane: 'waiting_on_you',
      laneReason: 'Needs decision',
      waitingSince: fresh,
      lastActiveAt: fresh,
      lastHumanReplyAt: null,
      lastAgentReplyAt: fresh,
      permalink: null,
      agents: [{ sessionId: 's1', agentGroupId: 'ag-quiet', name: 'Quill', avatarUrl: null, running: false }],
      checklist: null,
      approvals: [],
      asks: [{ id: 'ask-pin', text: 'Confirm?', askedAt: fresh }],
      prs: [],
      triage: { state: 'active', untilAt: null, atActivity: null, updatedAt: null },
    };
    return { appRoot, doc, collectAll, threadFixture };
  };

  const makePhoneNav = (opts: { url?: string; state?: unknown } = {}) => {
    // Index 0 is the page before Desk; traversal commits asynchronously, as browsers queue it.
    const entries: Array<{ state: unknown; url: string }> = [
      { state: 'page-before-desk', url: '/elsewhere' },
      { state: opts.state ?? null, url: opts.url ?? '/desk' },
    ];
    let at = 1;
    const popListeners: Array<(ev: unknown) => void> = [];
    const history = {
      get state() {
        return entries[at].state;
      },
      get length() {
        return entries.length;
      },
      pushState(s: unknown, _title: string, url?: string) {
        entries.splice(at + 1);
        entries.push({ state: s, url: url ?? entries[at].url });
        at += 1;
      },
      replaceState(s: unknown, _title: string, url?: string) {
        entries[at] = { state: s, url: url ?? entries[at].url };
      },
      back() {
        setTimeout(() => {
          at -= 1;
          popListeners.forEach((fn) => fn({ state: entries[at].state }));
        }, 5);
      },
    };
    const window = {
      matchMedia: (q: string) => ({ matches: q === '(max-width: 720px)' }),
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        if (type === 'popstate') popListeners.push(fn);
      },
    };
    return { history, window, at: () => at, urls: () => entries.map((e) => e.url) };
  };

  it('never sends as an unrendered alternate account after a poll skips rendering while text is selected', async () => {
    const pageRes = await req('GET', '/desk');
    const script = /<script>([\s\S]*)<\/script>/.exec(pageRes.body)?.[1] ?? '';
    const { appRoot, doc, collectAll, threadFixture } = makeComposerDom();
    {
      let canSendA = true;
      let selecting = false;
      let pollFn: (() => void) | null = null;
      const posted: string[] = [];
      const fakeFetch = async (url: string, init?: { method?: string; headers?: Record<string, string> }) => {
        if (url === '/v1/desk/session') {
          return {
            status: 200,
            ok: true,
            json: async () => ({
              pairings: [
                { id: 'dev-a', label: 'Account A', userName: 'Mina A', platform: 'slack', canSend: canSendA },
                { id: 'dev-b', label: 'Account B', userName: 'Mina B', platform: 'slack', canSend: true },
              ],
            }),
          };
        }
        if (url.startsWith('/v1/desk?')) {
          return {
            status: 200,
            ok: true,
            json: async () => ({
              threads: [threadFixture],
              workgroups: [{ id: 'northstar', name: 'Northstar' }],
              channels: [],
              agents: ['Quill'],
              counts: { waiting_on_you: 1, ready_to_review: 0, half_baked: 0, in_flight: 0, snoozed: 0, done: 0 },
              hiddenCronCount: 0,
            }),
          };
        }
        if (url.startsWith('/v1/desk/threads/tk-pin-lock-1/messages')) {
          if (init?.method === 'POST') {
            posted.push(init.headers?.['X-Desk-Device'] ?? '');
            return { status: 200, ok: true, json: async () => ({ outcome: 'sent' }) };
          }
          return { status: 200, ok: true, json: async () => ({ messages: [], artifacts: [] }) };
        }
        return { status: 200, ok: true, json: async () => ({}) };
      };
      const win = {
        getSelection: () => {
          if (!selecting) return { toString: () => '' };
          const drawer = doc.getElementById('selected-drawer');
          return { toString: () => 'highlighted text', anchorNode: drawer };
        },
      };
      const ctx = vm.createContext({
        document: doc,
        window: win,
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
        crypto: { getRandomValues: (b: Uint8Array) => b.fill(7) },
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

      const boxBefore = collectAll(appRoot, (n) => n.id === 'desk-steer-input')[0];
      expect(boxBefore?.attrs.placeholder).toContain('Mina A');
      boxBefore.value = 'Pinned to Account A';
      boxBefore.listeners.input?.forEach((fn) => fn({}));

      // Text is selected while a poll re-ranks the thread to Account B and skips render().
      selecting = true;
      canSendA = false;
      pollFn!();
      await new Promise((r) => setTimeout(r, 40));

      // Composer still displays Mina A. Clicking Send must NOT silently post as dev-b!
      const stillShownBtn = collectAll(
        appRoot,
        (n) => n.tag === 'button' && n.children.some((c) => c.textContent.includes('Send to Slack')),
      )[0];
      expect(stillShownBtn).toBeDefined();
      stillShownBtn.click();
      await new Promise((r) => setTimeout(r, 40));

      expect(posted).toEqual([]);
      const boxAfter = collectAll(appRoot, (n) => n.id === 'desk-steer-input')[0];
      expect(boxAfter?.attrs.placeholder).toContain('Mina B');
      expect(boxAfter?.value).toBe('Pinned to Account A');
      expect(
        collectAll(appRoot, (n) => n.textContent.includes('Account A') && n.textContent.includes('Account B')).length,
      ).toBeGreaterThan(0);

      // Only the explicit second click posts — now through Account B.
      selecting = false;
      const nextBtn = collectAll(
        appRoot,
        (n) => n.tag === 'button' && n.children.some((c) => c.textContent.includes('Send to Slack')),
      )[0];
      nextBtn.click();
      await new Promise((r) => setTimeout(r, 40));
      expect(posted).toEqual(['dev-b']);
    }
  });

  it('always releases the Send and Attach lock in finally after upload, reply POST, or 401 session refresh network rejections', async () => {
    const pageRes = await req('GET', '/desk');
    const script = /<script>([\s\S]*)<\/script>/.exec(pageRes.body)?.[1] ?? '';
    const { appRoot, doc, collectAll, threadFixture } = makeComposerDom();
    {
      let mode: 'reject-upload' | 'reject-post' | '401-then-reject-session' | 'ok' = 'reject-upload';
      const posted: string[] = [];
      const fakeFetch = async (url: string, init?: { method?: string; headers?: Record<string, string> }) => {
        if (url === '/v1/desk/session') {
          if (mode === '401-then-reject-session') throw new Error('session refresh network failure');
          return {
            status: 200,
            ok: true,
            json: async () => ({
              pairings: [{ id: 'dev-a', label: 'Account A', userName: 'Mina A', platform: 'slack', canSend: true }],
            }),
          };
        }
        if (url.startsWith('/v1/desk?')) {
          return {
            status: 200,
            ok: true,
            json: async () => ({
              threads: [threadFixture],
              workgroups: [{ id: 'northstar', name: 'Northstar' }],
              channels: [],
              agents: ['Quill'],
              counts: { waiting_on_you: 1, ready_to_review: 0, half_baked: 0, in_flight: 0, snoozed: 0, done: 0 },
              hiddenCronCount: 0,
            }),
          };
        }
        if (url === '/v1/desk/uploads') {
          if (mode === 'reject-upload') throw new Error('upload network failure');
          return { status: 200, ok: true, json: async () => ({ uploadId: 'up-ok' }) };
        }
        if (url.startsWith('/v1/desk/threads/tk-pin-lock-1/messages')) {
          if (init?.method === 'POST') {
            if (mode === 'reject-post') throw new Error('post network failure');
            if (mode === '401-then-reject-session') {
              return { status: 401, ok: false, json: async () => ({ error: 'Send key expired.' }) };
            }
            posted.push(init.headers?.['X-Desk-Device'] ?? '');
            return { status: 200, ok: true, json: async () => ({ outcome: 'sent' }) };
          }
          return { status: 200, ok: true, json: async () => ({ messages: [], artifacts: [] }) };
        }
        return { status: 200, ok: true, json: async () => ({}) };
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
        crypto: { getRandomValues: (b: Uint8Array) => b.fill(8) },
        setTimeout,
        clearTimeout,
        setInterval: () => 1,
        clearInterval: () => {},
        location: { host: 'app.desk.example', hash: '' },
      });
      vm.runInContext(script, ctx);
      await new Promise((r) => setTimeout(r, 30));

      const fileInput = collectAll(appRoot, (n) => n.tag === 'input' && n.attrs.type === 'file')[0];
      fileInput.files = [{ name: 'notes.txt', type: 'text/plain' }];
      fileInput.listeners.change?.forEach((fn) => fn({}));
      const box = collectAll(appRoot, (n) => n.id === 'desk-steer-input')[0];
      box.value = 'Retry after network blip';
      box.listeners.input?.forEach((fn) => fn({}));

      const clickSend = async () => {
        const btn = collectAll(
          appRoot,
          (n) => n.tag === 'button' && n.children.some((c) => c.textContent.includes('Send to Slack')),
        )[0];
        expect(btn).toBeDefined();
        expect(btn.attrs.disabled).toBeUndefined();
        btn.click();
        await new Promise((r) => setTimeout(r, 30));
      };
      const expectUnlocked = () => {
        const attachBtn = collectAll(appRoot, (n) => n.tag === 'button' && n.textContent === 'Attach')[0];
        const sendBtn = collectAll(
          appRoot,
          (n) => n.tag === 'button' && n.children.some((c) => c.textContent.includes('Send to Slack')),
        )[0];
        expect(attachBtn).toBeDefined();
        expect(attachBtn.attrs.disabled).toBeUndefined();
        expect(sendBtn).toBeDefined();
        expect(sendBtn.attrs.disabled).toBeUndefined();
      };

      // 2a. Rejected upload releases lock.
      await clickSend();
      expectUnlocked();

      // 2b. Rejected message POST releases lock.
      mode = 'reject-post';
      await clickSend();
      expectUnlocked();

      // 2c. 401 followed by rejected session refresh releases lock.
      mode = '401-then-reject-session';
      await clickSend();
      expectUnlocked();

      // 2d. Once network recovers, Send succeeds cleanly with the preserved draft.
      mode = 'ok';
      await clickSend();
      expect(posted).toEqual(['dev-a']);
    }
  });

  it('reuses the same sendId and pairing across retries of an unedited draft after a lost response, reports unknown delivery, and mints a new sendId on edit or after success', async () => {
    const pageRes = await req('GET', '/desk');
    const script = /<script>([\s\S]*)<\/script>/.exec(pageRes.body)?.[1] ?? '';
    const { appRoot, doc, collectAll, threadFixture } = makeComposerDom();

    let dropResponse = true;
    let seed = 1;
    const attempts: Array<{ device: string; sendId: string; text: string }> = [];
    const fakeFetch = async (
      url: string,
      init?: { method?: string; headers?: Record<string, string>; body?: string },
    ) => {
      if (url === '/v1/desk/session') {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            pairings: [
              { id: 'dev-a', label: 'Account A', userName: 'Mina A', platform: 'slack', canSend: true },
              { id: 'dev-b', label: 'Account B', userName: 'Mina B', platform: 'slack', canSend: true },
            ],
          }),
        };
      }
      if (url.startsWith('/v1/desk?')) {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            threads: [threadFixture],
            workgroups: [{ id: 'northstar', name: 'Northstar' }],
            channels: [],
            agents: ['Quill'],
            counts: { waiting_on_you: 1, ready_to_review: 0, half_baked: 0, in_flight: 0, snoozed: 0, done: 0 },
            hiddenCronCount: 0,
          }),
        };
      }
      if (url === '/v1/desk/uploads') {
        return { status: 200, ok: true, json: async () => ({ uploadId: 'up-idemp' }) };
      }
      if (url.startsWith('/v1/desk/threads/tk-pin-lock-1/messages')) {
        if (init?.method === 'POST') {
          const parsedBody = JSON.parse(init.body ?? '{}') as { sendId: string; text: string };
          attempts.push({
            device: init.headers?.['X-Desk-Device'] ?? '',
            sendId: parsedBody.sendId,
            text: parsedBody.text,
          });
          if (dropResponse) throw new Error('connection reset after platform accepted reply');
          return { status: 200, ok: true, json: async () => ({ outcome: 'sent' }) };
        }
        return { status: 200, ok: true, json: async () => ({ messages: [], artifacts: [] }) };
      }
      return { status: 200, ok: true, json: async () => ({}) };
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
      crypto: {
        getRandomValues: (b: Uint8Array) => {
          b.fill(seed++);
          return b;
        },
      },
      setTimeout,
      clearTimeout,
      setInterval: () => 1,
      clearInterval: () => {},
      location: { host: 'app.desk.example', hash: '' },
    });
    vm.runInContext(script, ctx);
    await new Promise((r) => setTimeout(r, 30));

    const fileInput = collectAll(appRoot, (n) => n.tag === 'input' && n.attrs.type === 'file')[0];
    fileInput.files = [{ name: 'notes.txt', type: 'text/plain' }];
    fileInput.listeners.change?.forEach((fn) => fn({}));
    const box1 = collectAll(appRoot, (n) => n.id === 'desk-steer-input')[0];
    box1.value = 'Ship release';
    box1.listeners.input?.forEach((fn) => fn({}));

    const clickSend = async () => {
      const btn = collectAll(
        appRoot,
        (n) => n.tag === 'button' && n.children.some((c) => c.textContent.includes('Send to Slack')),
      )[0];
      expect(btn).toBeDefined();
      btn.click();
      await new Promise((r) => setTimeout(r, 30));
    };

    // 1. First Send loses the response after reaching the server; retrying the SAME unedited draft MUST reuse the
    // exact same sendId and pairing, and report unknown delivery / no-duplicate retry.
    await clickSend();
    expect(attempts).toHaveLength(1);
    expect(attempts[0].device).toBe('dev-a');

    await clickSend();
    expect(attempts).toHaveLength(2);
    expect(attempts[1].device).toBe('dev-a');
    expect(attempts[1].sendId).toBe(attempts[0].sendId);
    expect(
      collectAll(
        appRoot,
        (n) => n.textContent.toLowerCase().includes('unknown') && n.textContent.toLowerCase().includes('not duplicate'),
      ).length,
    ).toBeGreaterThan(0);

    // 3. Editing the draft mints a fresh sendId, and succeeding clears pendingSends so a later send mints another new sendId.
    const box2 = collectAll(appRoot, (n) => n.id === 'desk-steer-input')[0];
    box2.value = 'Ship release v2';
    box2.listeners.input?.forEach((fn) => fn({}));
    dropResponse = false;
    await clickSend();
    expect(attempts).toHaveLength(3);
    expect(attempts[2].device).toBe('dev-a');
    expect(attempts[2].sendId).not.toBe(attempts[0].sendId);

    const box3 = collectAll(appRoot, (n) => n.id === 'desk-steer-input')[0];
    box3.value = 'Ship release v2';
    box3.listeners.input?.forEach((fn) => fn({}));
    await clickSend();
    expect(attempts).toHaveLength(4);
    expect(attempts[3].sendId).not.toBe(attempts[2].sendId);
  });

  it('refuses to post as pinned Account A while composer displays Account B after a skipped redraw, redraws A keeping its sendId, and posts only on the next click', async () => {
    const pageRes = await req('GET', '/desk');
    const script = /<script>([\s\S]*)<\/script>/.exec(pageRes.body)?.[1] ?? '';
    const { appRoot, doc, collectAll, threadFixture } = makeComposerDom();

    let canSendA = true;
    let dropResponse = true;
    let selecting = false;
    let pollFn: (() => void) | null = null;
    let seed = 10;
    const attempts: Array<{ device: string; sendId: string; text: string }> = [];
    const fakeFetch = async (
      url: string,
      init?: { method?: string; headers?: Record<string, string>; body?: string },
    ) => {
      if (url === '/v1/desk/session') {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            pairings: [
              { id: 'dev-a', label: 'Account A', userName: 'Mina A', platform: 'slack', canSend: canSendA },
              { id: 'dev-b', label: 'Account B', userName: 'Mina B', platform: 'slack', canSend: true },
            ],
          }),
        };
      }
      if (url.startsWith('/v1/desk?')) {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            threads: [threadFixture],
            workgroups: [{ id: 'northstar', name: 'Northstar' }],
            channels: [],
            agents: ['Quill'],
            counts: { waiting_on_you: 1, ready_to_review: 0, half_baked: 0, in_flight: 0, snoozed: 0, done: 0 },
            hiddenCronCount: 0,
          }),
        };
      }
      if (url.startsWith('/v1/desk/threads/tk-pin-lock-1/messages')) {
        if (init?.method === 'POST') {
          const parsedBody = JSON.parse(init.body ?? '{}') as { sendId: string; text: string };
          attempts.push({
            device: init.headers?.['X-Desk-Device'] ?? '',
            sendId: parsedBody.sendId,
            text: parsedBody.text,
          });
          if (dropResponse) throw new Error('lost response after send');
          return { status: 200, ok: true, json: async () => ({ outcome: 'sent' }) };
        }
        return { status: 200, ok: true, json: async () => ({ messages: [], artifacts: [] }) };
      }
      return { status: 200, ok: true, json: async () => ({}) };
    };
    const win = {
      getSelection: () => {
        if (!selecting) return { toString: () => '' };
        return { toString: () => 'selected drawer text', anchorNode: doc.getElementById('selected-drawer') };
      },
    };
    const ctx = vm.createContext({
      document: doc,
      window: win,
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
      crypto: {
        getRandomValues: (b: Uint8Array) => {
          b.fill(seed++);
          return b;
        },
      },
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

    const clickSend = async () => {
      const btn = collectAll(
        appRoot,
        (n) => n.tag === 'button' && n.children.some((c) => c.textContent.includes('Send to Slack')),
      )[0];
      expect(btn).toBeDefined();
      btn.click();
      await new Promise((r) => setTimeout(r, 30));
    };

    // 1. Send under Account A and lose the response (pins pendingSends to Account A + sendId S1).
    const box1 = collectAll(appRoot, (n) => n.id === 'desk-steer-input')[0];
    expect(box1?.attrs.placeholder).toContain('Mina A');
    box1.value = 'Lost response draft';
    box1.listeners.input?.forEach((fn) => fn({}));
    await clickSend();
    expect(attempts).toHaveLength(1);
    expect(attempts[0].device).toBe('dev-a');
    const originalSendId = attempts[0].sendId;

    // 2. Account A expires; poll redraws composer falling back to Account B while A's pending send stays retained.
    canSendA = false;
    pollFn!();
    await new Promise((r) => setTimeout(r, 40));
    const boxB = collectAll(appRoot, (n) => n.id === 'desk-steer-input')[0];
    expect(boxB?.attrs.placeholder).toContain('Mina B');

    // 3. Account A is re-enabled in another tab; poll refreshes A's canSend=true while skipping redraw (text selected).
    canSendA = true;
    dropResponse = false;
    selecting = true;
    pollFn!();
    await new Promise((r) => setTimeout(r, 40));
    expect(collectAll(appRoot, (n) => n.id === 'desk-steer-input')[0]?.attrs.placeholder).toContain('Mina B');

    // 4. Clicking Send while composer still shows Account B must post NOTHING, redraw showing Account A, and keep S1.
    await clickSend();
    expect(attempts).toHaveLength(1);
    const boxRedrawnA = collectAll(appRoot, (n) => n.id === 'desk-steer-input')[0];
    expect(boxRedrawnA?.attrs.placeholder).toContain('Mina A');
    expect(boxRedrawnA?.value).toBe('Lost response draft');
    expect(collectAll(appRoot, (n) => n.textContent.includes('Account A')).length).toBeGreaterThan(0);

    // 5. Explicit next Send click (now with Account A displayed) posts as dev-a with the preserved original sendId.
    selecting = false;
    await clickSend();
    expect(attempts).toHaveLength(2);
    expect(attempts[1].device).toBe('dev-a');
    expect(attempts[1].sendId).toBe(originalSendId);
  });

  it('warns that an earlier lost-response reply via expired Account A may already have posted and reloads drawer messages before sending via Account B', async () => {
    const pageRes = await req('GET', '/desk');
    const script = /<script>([\s\S]*)<\/script>/.exec(pageRes.body)?.[1] ?? '';
    const { appRoot, doc, collectAll, threadFixture } = makeComposerDom();

    let canSendA = true;
    let pollFn: (() => void) | null = null;
    let seed = 20;
    const attempts: Array<{ device: string; sendId: string; text: string }> = [];
    const messageFetches: string[] = [];
    let archiveMessages: Array<{ speaker: string; fromAgent: boolean; sentAt: string; text: string }> = [];
    const fakeFetch = async (
      url: string,
      init?: { method?: string; headers?: Record<string, string>; body?: string },
    ) => {
      if (url === '/v1/desk/session') {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            pairings: [
              { id: 'dev-a', label: 'Account A', userName: 'Mina A', platform: 'slack', canSend: canSendA },
              { id: 'dev-b', label: 'Account B', userName: 'Mina B', platform: 'slack', canSend: true },
            ],
          }),
        };
      }
      if (url.startsWith('/v1/desk?')) {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            threads: [threadFixture],
            workgroups: [{ id: 'northstar', name: 'Northstar' }],
            channels: [],
            agents: ['Quill'],
            counts: { waiting_on_you: 1, ready_to_review: 0, half_baked: 0, in_flight: 0, snoozed: 0, done: 0 },
            hiddenCronCount: 0,
          }),
        };
      }
      if (url.startsWith('/v1/desk/threads/tk-pin-lock-1/messages')) {
        if (init?.method === 'POST') {
          const parsedBody = JSON.parse(init.body ?? '{}') as { sendId: string; text: string };
          attempts.push({
            device: init.headers?.['X-Desk-Device'] ?? '',
            sendId: parsedBody.sendId,
            text: parsedBody.text,
          });
          // Platform accepted the post, then the response dropped on the wire.
          archiveMessages = [
            { speaker: 'Mina A', fromAgent: false, sentAt: new Date().toISOString(), text: parsedBody.text },
          ];
          throw new Error('connection reset after platform accepted reply');
        }
        messageFetches.push(init?.headers?.['X-Desk-Device'] ?? '');
        return { status: 200, ok: true, json: async () => ({ messages: archiveMessages, artifacts: [] }) };
      }
      return { status: 200, ok: true, json: async () => ({}) };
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
      crypto: {
        getRandomValues: (b: Uint8Array) => {
          b.fill(seed++);
          return b;
        },
      },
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

    const clickSend = async () => {
      const btn = collectAll(
        appRoot,
        (n) => n.tag === 'button' && n.children.some((c) => c.textContent.includes('Send to Slack')),
      )[0];
      expect(btn).toBeDefined();
      btn.click();
      await new Promise((r) => setTimeout(r, 40));
    };

    // 1. Send under Account A and lose the response (platform accepted it into archiveMessages).
    const box1 = collectAll(appRoot, (n) => n.id === 'desk-steer-input')[0];
    box1.value = 'Maybe already posted';
    box1.listeners.input?.forEach((fn) => fn({}));
    await clickSend();
    expect(attempts).toHaveLength(1);

    // 2. Account A expires; poll falls back composer to Account B while A remains expired.
    canSendA = false;
    pollFn!();
    await new Promise((r) => setTimeout(r, 40));
    const loadsBeforeRetry = messageFetches.length;

    // 3. Clicking Send while A is still expired clears the un-dedupable pending send, posts NOTHING,
    // warns that the earlier reply via Account A may already have posted, and reloads drawer messages.
    await clickSend();
    expect(attempts).toHaveLength(1);
    expect(messageFetches.length).toBeGreaterThan(loadsBeforeRetry);
    expect(
      collectAll(
        appRoot,
        (n) =>
          n.textContent.includes('Account A') &&
          n.textContent.includes('may already have posted') &&
          n.textContent.includes('Account B'),
      ).length,
    ).toBeGreaterThan(0);
    // The reloaded drawer now shows the reply that had already landed on the platform.
    expect(
      collectAll(appRoot, (n) => n.className === 'msg-text' && n.textContent === 'Maybe already posted').length,
    ).toBe(1);
  });

  it('opens the phone thread view only on a tap, through one history entry that every close path shares', async () => {
    const pageRes = await req('GET', '/desk');
    const script = /<script>([\s\S]*)<\/script>/.exec(pageRes.body)?.[1] ?? '';
    const { appRoot, doc, collectAll, threadFixture } = makeComposerDom();
    const keyListeners: Array<(ev: unknown) => void> = [];
    doc.addEventListener = ((type: string, fn: (ev: unknown) => void) => {
      if (type === 'keydown') keyListeners.push(fn);
    }) as typeof doc.addEventListener;

    let pollFn: (() => void) | null = null;
    let threadsNow: unknown[] = [threadFixture];
    const nav = makePhoneNav();
    const fakeFetch = async (url: string) => {
      if (url === '/v1/desk/session') {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            pairings: [{ id: 'dev-a', label: 'Account A', userName: 'Mina A', platform: 'slack', canSend: true }],
          }),
        };
      }
      if (url.startsWith('/v1/desk?')) {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            threads: threadsNow,
            workgroups: [{ id: 'northstar', name: 'Northstar' }],
            channels: [],
            agents: ['Quill'],
            counts: {
              waiting_on_you: threadsNow.length,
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
      return { status: 200, ok: true, json: async () => ({ messages: [], artifacts: [] }) };
    };
    const ctx = vm.createContext({
      document: doc,
      window: nav.window,
      history: nav.history,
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

    const shellClass = () => appRoot.children[0]?.className ?? '';
    const settle = () => new Promise((r) => setTimeout(r, 40));
    const tapThread = async () => {
      collectAll(appRoot, (n) => n.tag === 'article')[0].click();
      await settle();
    };
    const poll = async () => {
      pollFn!();
      await settle();
    };

    // Load auto-selects the first thread for the desktop drawer, but the phone stays on the list,
    // and a poll that redraws the list does not open it either.
    expect(collectAll(appRoot, (n) => n.tag === 'article' && n.className.includes('selected'))).toHaveLength(1);
    expect(shellClass()).not.toContain('thread-open');
    threadsNow = [{ ...threadFixture, laneReason: 'Redrawn by the poll' }];
    await poll();
    expect(collectAll(appRoot, (n) => n.textContent === 'Redrawn by the poll').length).toBeGreaterThan(0);
    expect(shellClass()).not.toContain('thread-open');

    await tapThread();
    expect(shellClass()).toContain('thread-open');
    expect(nav.history.length).toBe(3);

    // On-screen Back returns through the same entry to Desk, not past it.
    collectAll(appRoot, (n) => n.tag === 'button' && n.className === 'drawer-back')[0].click();
    await settle();
    expect(shellClass()).not.toContain('thread-open');
    expect(nav.at()).toBe(1);
    await poll();
    expect(shellClass()).not.toContain('thread-open');

    // Reopening reuses the slot instead of stacking entries.
    await tapThread();
    expect(nav.history.length).toBe(3);

    // Back tapped while a refresh removes the thread: two close paths, one traversal, still on Desk.
    collectAll(appRoot, (n) => n.tag === 'button' && n.className === 'drawer-back')[0].click();
    threadsNow = [];
    pollFn!();
    await settle();
    expect(nav.at()).toBe(1);
    expect(shellClass()).not.toContain('thread-open');
    threadsNow = [threadFixture];
    await poll();
    expect(shellClass()).not.toContain('thread-open');

    // The phone's own back closes the view.
    await tapThread();
    nav.history.back();
    await settle();
    expect(shellClass()).not.toContain('thread-open');
    expect(nav.at()).toBe(1);

    // Escape closes it the same way.
    await tapThread();
    keyListeners.forEach((fn) => fn({ key: 'Escape', preventDefault() {} }));
    await settle();
    expect(shellClass()).not.toContain('thread-open');
    expect(nav.at()).toBe(1);
  });

  it('keeps the may-already-have-posted warning on its thread when the phone view is closed and reopened mid-retry', async () => {
    const pageRes = await req('GET', '/desk');
    const script = /<script>([\s\S]*)<\/script>/.exec(pageRes.body)?.[1] ?? '';
    const { appRoot, doc, collectAll, threadFixture } = makeComposerDom();
    const nav = makePhoneNav();

    let canSendA = true;
    let pollFn: (() => void) | null = null;
    let seed = 40;
    const attempts: Array<{ device: string; sendId: string }> = [];
    const fakeFetch = async (
      url: string,
      init?: { method?: string; headers?: Record<string, string>; body?: string },
    ) => {
      if (url === '/v1/desk/session') {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            pairings: [
              { id: 'dev-a', label: 'Account A', userName: 'Mina A', platform: 'slack', canSend: canSendA },
              { id: 'dev-b', label: 'Account B', userName: 'Mina B', platform: 'slack', canSend: true },
            ],
          }),
        };
      }
      if (url.startsWith('/v1/desk?')) {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            threads: [threadFixture],
            workgroups: [{ id: 'northstar', name: 'Northstar' }],
            channels: [],
            agents: ['Quill'],
            counts: { waiting_on_you: 1, ready_to_review: 0, half_baked: 0, in_flight: 0, snoozed: 0, done: 0 },
            hiddenCronCount: 0,
          }),
        };
      }
      if (url.startsWith('/v1/desk/threads/tk-pin-lock-1/messages')) {
        if (init?.method === 'POST') {
          const parsedBody = JSON.parse(init.body ?? '{}') as { sendId: string };
          attempts.push({ device: init.headers?.['X-Desk-Device'] ?? '', sendId: parsedBody.sendId });
          throw new Error('connection reset after platform accepted reply');
        }
        return { status: 200, ok: true, json: async () => ({ messages: [], artifacts: [] }) };
      }
      return { status: 200, ok: true, json: async () => ({}) };
    };
    const ctx = vm.createContext({
      document: doc,
      window: nav.window,
      history: nav.history,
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
      crypto: {
        getRandomValues: (b: Uint8Array) => {
          b.fill(seed++);
          return b;
        },
      },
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

    const settle = () => new Promise((r) => setTimeout(r, 40));
    const tapThread = async () => {
      collectAll(appRoot, (n) => n.tag === 'article')[0].click();
      await settle();
    };
    const sendButton = () =>
      collectAll(
        appRoot,
        (n) => n.tag === 'button' && n.children.some((c) => c.textContent.includes('Send to Slack')),
      )[0];
    const warningShown = () =>
      collectAll(
        appRoot,
        (n) => n.textContent.includes('may already have posted') && n.textContent.includes('Account B'),
      ).length > 0;

    await tapThread();
    const box = collectAll(appRoot, (n) => n.id === 'desk-steer-input')[0];
    box.value = 'Maybe already posted';
    box.listeners.input?.forEach((fn) => fn({}));
    sendButton().click();
    await settle();
    expect(attempts).toHaveLength(1);

    // Account A expires; the retry learns that only after the user has already left the thread view.
    canSendA = false;
    pollFn!();
    await settle();
    sendButton().click();
    collectAll(appRoot, (n) => n.tag === 'button' && n.className === 'drawer-back')[0].click();
    await settle();
    expect(attempts).toHaveLength(1);

    await tapThread();
    expect(warningShown()).toBe(true);
    expect(attempts).toHaveLength(1);
  });

  it('keeps search text out of browser history and restores no saved filters without a live pairing', async () => {
    const pageRes = await req('GET', '/desk');
    const script = /<script>([\s\S]*)<\/script>/.exec(pageRes.body)?.[1] ?? '';
    const listPayload = (threads: unknown[]) => ({
      threads,
      workgroups: [{ id: 'northstar', name: 'Northstar' }],
      channels: [],
      agents: ['Quill'],
      counts: { waiting_on_you: threads.length, ready_to_review: 0, half_baked: 0, in_flight: 0, snoozed: 0, done: 0 },
      hiddenCronCount: 0,
    });

    // A history entry left from an earlier session, after every pairing was revoked.
    {
      const { appRoot, doc, collectAll } = makeComposerDom();
      const nav = makePhoneNav({
        state: { deskThread: 'tk-gone', filters: { q: 'renewal terms for the harbor account', include: 'snoozed' } },
      });
      const fakeFetch = async (url: string) => {
        if (url === '/v1/desk/session') return { status: 200, ok: true, json: async () => ({ pairings: [] }) };
        return { status: 200, ok: true, json: async () => listPayload([]) };
      };
      vm.runInContext(
        script,
        vm.createContext({
          document: doc,
          window: nav.window,
          history: nav.history,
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
          location: { host: 'app.desk.example', hash: '', pathname: '/desk', search: '' },
        }),
      );
      await new Promise((r) => setTimeout(r, 40));
      expect(collectAll(appRoot, (n) => n.id === 'desk-search')[0]?.value).toBe('');
      expect(
        collectAll(
          appRoot,
          (n) => n.tag === 'button' && n.className.includes('include-btn') && n.className.includes('active'),
        ),
      ).toHaveLength(0);
    }

    // A live session: searching, then opening a thread, writes no search text into history.
    {
      const { appRoot, doc, collectAll, threadFixture } = makeComposerDom();
      const nav = makePhoneNav();
      const fakeFetch = async (url: string) => {
        if (url === '/v1/desk/session') {
          return {
            status: 200,
            ok: true,
            json: async () => ({
              pairings: [{ id: 'dev-a', label: 'Account A', userName: 'Mina A', platform: 'slack', canSend: true }],
            }),
          };
        }
        if (url.startsWith('/v1/desk?'))
          return { status: 200, ok: true, json: async () => listPayload([threadFixture]) };
        return { status: 200, ok: true, json: async () => ({ messages: [], artifacts: [] }) };
      };
      vm.runInContext(
        script,
        vm.createContext({
          document: doc,
          window: nav.window,
          history: nav.history,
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
          location: { host: 'app.desk.example', hash: '', pathname: '/desk', search: '' },
        }),
      );
      await new Promise((r) => setTimeout(r, 40));
      const search = collectAll(appRoot, (n) => n.id === 'desk-search')[0];
      search.value = 'renewal terms for the harbor account';
      search.listeners.input?.forEach((fn) => fn({}));
      await new Promise((r) => setTimeout(r, 380));
      collectAll(appRoot, (n) => n.tag === 'article')[0].click();
      await new Promise((r) => setTimeout(r, 40));
      expect(nav.history.state).toMatchObject({ deskThread: threadFixture.threadKey });
      expect(JSON.stringify(nav.history.state)).not.toContain('renewal terms');
    }
  });

  it('clears the #pair= code from the Desk entry before a modal opened during session load can push one', async () => {
    const pageRes = await req('GET', '/desk');
    const script = /<script>([\s\S]*)<\/script>/.exec(pageRes.body)?.[1] ?? '';
    const { appRoot, doc, collectAll } = makeComposerDom();
    const code = 'c'.repeat(43);
    const nav = makePhoneNav({ url: '/desk#pair=' + code });
    const sessionGate: { release?: () => void } = {};
    const fakeFetch = async (url: string) => {
      if (url === '/v1/desk/session') {
        await new Promise<void>((r) => {
          sessionGate.release = r;
        });
        return { status: 200, ok: true, json: async () => ({ pairings: [] }) };
      }
      if (url === '/v1/desk/pair') return { status: 400, ok: false, json: async () => ({ error: 'expired' }) };
      return { status: 200, ok: true, json: async () => ({}) };
    };
    vm.runInContext(
      script,
      vm.createContext({
        document: doc,
        window: nav.window,
        history: nav.history,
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
        location: { host: 'app.desk.example', hash: '#pair=' + code, pathname: '/desk', search: '' },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));

    collectAll(appRoot, (n) => n.tag === 'button' && n.className.includes('account-btn'))[0].click();
    sessionGate.release?.();
    await new Promise((r) => setTimeout(r, 40));
    expect(nav.urls().filter((u) => u.includes('#pair='))).toEqual([]);
  });
});
