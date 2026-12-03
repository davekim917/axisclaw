/**
 * OneCLI credential approvals — restart-surviving, row-keyed resolution.
 *
 * The point of these tests is the host-restart seam. A credential card can sit
 * in an admin's DM for minutes while the host is restarted underneath it, and
 * the old map-keyed shape meant the click after that restart resolved nothing:
 * the startup sweep blanket-expired every surviving row and the click landed on
 * an absent map entry.
 *
 * A "restart" here is a real one for every piece of state that matters:
 * `vi.resetModules()` throws away the module graph (and with it the in-memory
 * `pending` map), and the central DB is a file reopened by the fresh graph. The
 * only thing carried across is the SQLite file, exactly as in production.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChannelDeliveryAdapter } from '../../delivery.js';
import type { MessagingGroup, PendingApproval } from '../../types.js';

const sdk = vi.hoisted(() => ({
  /** Every callback handed to `configureManualApproval`, one per "process". */
  callbacks: [] as ((request: Record<string, unknown>) => Promise<'approve' | 'deny'>)[],
  stop: vi.fn(),
}));

vi.mock('@onecli-sh/sdk', () => ({
  OneCLI: class {
    configureManualApproval(cb: (request: Record<string, unknown>) => Promise<'approve' | 'deny'>): {
      stop: () => void;
    } {
      sdk.callbacks.push(cb);
      return { stop: sdk.stop };
    }
  },
}));

const dm = vi.hoisted(() => ({ ensure: vi.fn(), channelType: vi.fn() }));

// Only the platform call is stubbed, and at the leaf: `ensureUserDm` is what
// would otherwise open a real DM. Both `pickApprover` and `pickApprovalDelivery`
// stay real, so the cross-tenant approver check runs against actual user_roles
// rows — that check is the fork customization the port has to keep working
// after a restart, when the in-memory approver set it used to read is gone.
//
// Mocking `./primitive.js` instead would silently break these tests: a mock
// factory's module survives `vi.resetModules()`, so the mocked module (and the
// DB connection it closed over) would stay bound to the FIRST test's graph and
// `pickApprover` would answer from a previous test's database.
vi.mock('../permissions/user-dm.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../permissions/user-dm.js')>()),
  ensureUserDm: dm.ensure,
  // Stubbed for the same reason: the real one would read users from the first test's database.
  resolveUserChannelType: dm.channelType,
}));

vi.mock('../../container-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../container-runner.js')>()),
  wakeContainer: vi.fn().mockResolvedValue(undefined),
}));

let TEST_DIR: string;
let DB_PATH: string;

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual<typeof import('../../config.js')>('../../config.js');
  return { ...actual, ONECLI_URL: 'https://onecli.test', ONECLI_API_KEY: 'test-key' };
});

const ADMIN = 'slack:U-ADMIN';
const OUTSIDER = 'slack:U-OUTSIDER';

const DM: MessagingGroup = {
  id: 'mg-dm',
  channel_type: 'slack',
  platform_id: 'D-ADMIN',
  instance: 'slack-acme',
  name: 'admin dm',
  is_group: 0,
  unknown_sender_policy: 'strict',
  created_at: '2026-09-01T00:00:00.000Z',
};

function gatewayRequest(id: string, expiresAt: string): Record<string, unknown> {
  return {
    id,
    method: 'POST',
    url: 'https://api.example.com/v1/send',
    host: 'api.example.com',
    path: '/v1/send',
    headers: {},
    bodyPreview: '{"to":"someone@example.com"}',
    agent: { id: 'onecli-agent', name: 'Acme', externalId: 'ag-1' },
    createdAt: '2026-09-01T00:00:00.000Z',
    expiresAt,
    timeoutSeconds: 300,
  };
}

interface Boot {
  approvals: typeof import('./onecli-approvals.js');
  sessions: typeof import('../../db/sessions.js');
}

/**
 * Start a "host process": fresh module graph, same DB file on disk.
 * `seed` runs only on the first boot, against that boot's module instances.
 */
async function boot(seed?: boolean): Promise<Boot> {
  vi.resetModules();
  const dbIndex = await import('../../db/index.js');
  await dbIndex.initDb(DB_PATH);
  if (seed) {
    dbIndex.runMigrations(dbIndex.getRawDb());
    const agentGroups = await import('../../db/agent-groups.js');
    const users = await import('../permissions/db/users.js');
    const roles = await import('../permissions/db/user-roles.js');
    await agentGroups.createAgentGroup({
      id: 'ag-1',
      name: 'Acme',
      folder: 'acme',
      agent_provider: null,
      created_at: '2026-09-01T00:00:00.000Z',
    });
    for (const id of [ADMIN, OUTSIDER]) {
      await users.upsertUser({ id, kind: 'human', display_name: id, created_at: '2026-09-01T00:00:00.000Z' });
    }
    await roles.grantRole({
      user_id: ADMIN,
      role: 'admin',
      agent_group_id: 'ag-1',
      granted_by: ADMIN,
      granted_at: '2026-09-01T00:00:00.000Z',
    });
  }
  return {
    approvals: await import('./onecli-approvals.js'),
    sessions: await import('../../db/sessions.js'),
  };
}

function makeAdapter(): ChannelDeliveryAdapter & { deliver: ReturnType<typeof vi.fn> } {
  const deliver = vi.fn().mockResolvedValue('slack-msg-1');
  return { deliver } as unknown as ChannelDeliveryAdapter & { deliver: ReturnType<typeof vi.fn> };
}

/** Let the handler's floating promises (re-attach, delivery) settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

function cardCalls(adapter: { deliver: ReturnType<typeof vi.fn> }): Record<string, unknown>[] {
  return adapter.deliver.mock.calls.map((c) => JSON.parse(c[4] as string) as Record<string, unknown>);
}

beforeEach(() => {
  TEST_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-onecli-approvals-'));
  DB_PATH = path.join(TEST_DIR, 'v2.db');
  sdk.callbacks.length = 0;
  sdk.stop.mockClear();
  dm.ensure.mockReset();
  dm.ensure.mockImplementation(async (userId: string) => (userId === ADMIN ? DM : null));
  dm.channelType.mockReset();
  dm.channelType.mockImplementation(async (userId: string) => userId.slice(0, userId.indexOf(':')));
});

afterEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('OneCLI approvals survive a host restart', () => {
  it('re-arms the surviving card and lets a post-restart click decide the held request', async () => {
    const inFuture = new Date(Date.now() + 300_000).toISOString();
    const request = gatewayRequest('req-uuid-1', inFuture);

    // ── Process 1: card delivered, row written, callback waiting.
    const first = await boot(true);
    const adapter1 = makeAdapter();
    first.approvals.startOneCLIApprovalHandler(adapter1);
    await settle();

    const orphaned = sdk.callbacks[0](request);
    orphaned.catch(() => {});
    await settle();

    expect(cardCalls(adapter1)).toHaveLength(1);
    expect(cardCalls(adapter1)[0]).toMatchObject({ type: 'ask_question', title: 'Credentials Request' });
    // The card must be addressed to the instance that owns the DM, not the
    // bare channel type — dispatch is exact-key.
    expect(adapter1.deliver.mock.calls[0][6]).toBe('slack-acme');

    const rows = await first.sessions.getPendingApprovalsByAction('onecli_credential');
    expect(rows).toHaveLength(1);
    const approvalId = rows[0].approval_id;
    expect(rows[0].request_id).toBe('req-uuid-1');
    expect(rows[0].instance).toBe('slack-acme');

    // ── Restart. The process dies mid-decision; the gateway is still holding
    // the request, so it comes back on the fresh process's first poll.
    first.approvals.stopOneCLIApprovalHandler();

    const second = await boot();
    const adapter2 = makeAdapter();
    second.approvals.startOneCLIApprovalHandler(adapter2);
    await settle();

    // Re-attach must not expire a still-open row.
    expect((await second.sessions.getPendingApproval(approvalId))?.status).toBe('pending');

    const redelivered = sdk.callbacks[1](request);
    await settle();

    // No second card: the surviving one was re-armed by request_id.
    expect(cardCalls(adapter2).filter((c) => c.type === 'ask_question')).toHaveLength(0);

    // ── The admin clicks the card posted BEFORE the restart.
    const claimed = await second.approvals.resolveOneCLIApproval(approvalId, 'approve', ADMIN);
    expect(claimed).toBe(true);

    // The guarded action replays: the held credentialed request is decided by
    // the post-restart callback, which is what the SDK submits to the gateway.
    await expect(redelivered).resolves.toBe('approve');
    // The bridge edits no approval card on click, so the resolution edit is
    // the host's: addressed to the card this ROW names, not to whatever
    // message was clicked.
    const resolved = cardCalls(adapter2).filter((c) => c.operation === 'edit');
    expect(resolved).toHaveLength(1);
    expect(resolved[0].messageId).toBe('slack-msg-1');
    // Kept as the delivered decision until its TTL and a margin pass, for a repeat of the same request.
    expect((await second.sessions.getPendingApproval(approvalId))?.status).toBe('delivered');
  });

  it('keeps the cross-tenant approver check after the restart, with the in-memory set gone', async () => {
    const inFuture = new Date(Date.now() + 300_000).toISOString();
    const request = gatewayRequest('req-uuid-2', inFuture);

    const first = await boot(true);
    const adapter1 = makeAdapter();
    first.approvals.startOneCLIApprovalHandler(adapter1);
    await settle();
    sdk.callbacks[0](request).catch(() => {});
    await settle();
    const approvalId = (await first.sessions.getPendingApprovalsByAction('onecli_credential'))[0].approval_id;
    first.approvals.stopOneCLIApprovalHandler();

    const second = await boot();
    second.approvals.startOneCLIApprovalHandler(makeAdapter());
    await settle();

    // Someone who is not an approver for ag-1 clicks the surviving card.
    const claimed = await second.approvals.resolveOneCLIApproval(approvalId, 'approve', OUTSIDER);
    expect(claimed).toBe(true);
    // Refused, not decided: the row is untouched and still clickable.
    expect((await second.sessions.getPendingApproval(approvalId))?.status).toBe('pending');

    // The real approver still gets through. Nothing is armed in memory here, so
    // the decision is held on the row for the gateway's redelivery rather than
    // discarded — see the redelivery tests below.
    expect(await second.approvals.resolveOneCLIApproval(approvalId, 'approve', ADMIN)).toBe(true);
    expect((await second.sessions.getPendingApproval(approvalId))?.status).toBe('approved');
  });
});

describe('expired OneCLI approval cards', () => {
  /** A pending row whose gateway TTL has already passed, as left by a crash. */
  async function seedOverdueRow(boot0: Boot, approvalId: string): Promise<void> {
    await boot0.sessions.createPendingApproval({
      approval_id: approvalId,
      session_id: null,
      request_id: 'req-uuid-dead',
      action: 'onecli_credential',
      payload: JSON.stringify({}),
      created_at: '2026-09-01T00:00:00.000Z',
      agent_group_id: 'ag-1',
      channel_type: 'slack',
      platform_id: 'D-ADMIN',
      instance: 'slack-acme',
      platform_message_id: 'slack-msg-1',
      expires_at: new Date(Date.now() - 60_000).toISOString(),
      status: 'pending',
      title: 'Credentials Request',
      question: '*Agent:* Acme',
      options_json: '[]',
    } as Partial<PendingApproval> as Parameters<typeof boot0.sessions.createPendingApproval>[0]);
  }

  it('edits an overdue card to an honest timeout on re-attach instead of silently dropping it', async () => {
    const first = await boot(true);
    await seedOverdueRow(first, 'oa-dead1');

    const second = await boot();
    const adapter = makeAdapter();
    second.approvals.startOneCLIApprovalHandler(adapter);
    await settle();

    const edits = cardCalls(adapter).filter((c) => c.operation === 'edit');
    expect(edits).toHaveLength(1);
    expect(edits[0].messageId).toBe('slack-msg-1');
    expect(edits[0].text).toContain('⏱️ Timed out — host restarted before resolution');
    // The card's own content survives the edit — an expired card that loses
    // the question no longer says what was being decided.
    expect(edits[0].text).toContain('Credentials Request');
    expect(edits[0].text).toContain('*Agent:* Acme');
    // Edits dispatch exact-key too.
    expect(adapter.deliver.mock.calls[0][6]).toBe('slack-acme');

    expect(await second.sessions.getPendingApproval('oa-dead1')).toBeUndefined();
  });

  it('expires overdue rows on the row-driven sweep, not just on a timer that died with its process', async () => {
    const first = await boot(true);
    await seedOverdueRow(first, 'oa-dead2');

    const second = await boot();
    const adapter = makeAdapter();
    // Re-attach handles the boot case; drive the periodic sweep directly on a
    // row that appears while the process is already running.
    second.approvals.startOneCLIApprovalHandler(adapter);
    await settle();
    adapter.deliver.mockClear();

    await seedOverdueRow(second, 'oa-dead3');
    await second.approvals.expireOverdueApprovals();

    const edits = cardCalls(adapter).filter((c) => c.operation === 'edit');
    expect(edits).toHaveLength(1);
    expect(edits[0].text).toContain('⏱️ Timed out — no response');
    expect(await second.sessions.getPendingApproval('oa-dead3')).toBeUndefined();
  });

  it('refuses a click on a card the sweep already expired, rather than deciding it twice', async () => {
    const first = await boot(true);
    await seedOverdueRow(first, 'oa-dead4');

    const second = await boot();
    const adapter = makeAdapter();
    second.approvals.startOneCLIApprovalHandler(adapter);
    await settle();
    adapter.deliver.mockClear();

    // Re-attach expired and deleted the row; the card in the DM still shows
    // live buttons until the edit lands, so a click can still arrive.
    expect(await second.sessions.getPendingApproval('oa-dead4')).toBeUndefined();
    const claimed = await second.approvals.resolveOneCLIApproval('oa-dead4', 'approve', ADMIN);
    expect(claimed).toBe(false);
    expect(adapter.deliver).not.toHaveBeenCalled();
  });

  it('does not re-decide a row another path already claimed', async () => {
    const first = await boot(true);
    const adapter = makeAdapter();
    first.approvals.startOneCLIApprovalHandler(adapter);
    await settle();

    // Seeded after boot on purpose: this is the sweep-vs-click race inside one
    // process, where the sweep has claimed the row but not yet deleted it.
    await first.sessions.createPendingApproval({
      approval_id: 'oa-claimed',
      session_id: null,
      request_id: 'req-uuid-claimed',
      action: 'onecli_credential',
      payload: JSON.stringify({}),
      created_at: '2026-09-01T00:00:00.000Z',
      agent_group_id: 'ag-1',
      channel_type: 'slack',
      platform_id: 'D-ADMIN',
      instance: 'slack-acme',
      platform_message_id: 'slack-msg-2',
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      status: 'approved',
      title: 'Credentials Request',
      question: '*Agent:* Acme',
      options_json: '[]',
    } as Partial<PendingApproval> as Parameters<typeof first.sessions.createPendingApproval>[0]);

    adapter.deliver.mockClear();

    const claimed = await first.approvals.resolveOneCLIApproval('oa-claimed', 'reject', ADMIN);
    expect(claimed).toBe(true);
    // Status untouched, no edit delivered — the compare-and-swap refused it.
    expect((await first.sessions.getPendingApproval('oa-claimed'))?.status).toBe('approved');
    expect(adapter.deliver).not.toHaveBeenCalled();
  });
});

describe('decisions made before the gateway redelivers', () => {
  /** A card that survived the restart, with the gateway still holding it. */
  async function seedSurvivingRow(
    boot0: Boot,
    approvalId: string,
    expiresAt: string,
    status = 'pending',
  ): Promise<void> {
    await boot0.sessions.createPendingApproval({
      approval_id: approvalId,
      session_id: null,
      request_id: 'req-uuid-held',
      action: 'onecli_credential',
      payload: JSON.stringify({}),
      created_at: '2026-09-01T00:00:00.000Z',
      agent_group_id: 'ag-1',
      channel_type: 'slack',
      platform_id: 'D-ADMIN',
      instance: 'slack-acme',
      platform_message_id: 'slack-msg-held',
      expires_at: expiresAt,
      status,
      title: 'Credentials Request',
      question: '*Agent:* Acme',
      options_json: '[]',
    } as Partial<PendingApproval> as Parameters<typeof boot0.sessions.createPendingApproval>[0]);
  }

  it('holds a click that lands before the first redelivery and applies it when the request comes back', async () => {
    const inFuture = new Date(Date.now() + 300_000).toISOString();
    const first = await boot(true);
    await seedSurvivingRow(first, 'oa-held', inFuture);

    const second = await boot();
    const adapter = makeAdapter();
    second.approvals.startOneCLIApprovalHandler(adapter);
    await settle();
    adapter.deliver.mockClear();

    // The admin clicks in the window between boot and the gateway's first
    // poll: nothing is armed in memory yet, but the request is NOT gone.
    expect(await second.approvals.resolveOneCLIApproval('oa-held', 'approve', ADMIN)).toBe(true);

    // The decision is held on the row, not thrown away. The card is edited to
    // show it — the bridge edits no approval card on click, so without this it
    // would keep offering live buttons — but it is not yet CORRECTED: we do
    // not know the request is dead.
    expect((await second.sessions.getPendingApproval('oa-held'))?.status).toBe('approved');
    const decided = cardCalls(adapter).filter((c) => c.operation === 'edit');
    expect(decided).toHaveLength(1);
    expect(decided[0].messageId).toBe('slack-msg-held');
    expect(decided[0].text).not.toContain('the original request ended');

    // The gateway redelivers. The held decision is applied to the real
    // request, and no second card is posted.
    const redelivered = sdk.callbacks[0](gatewayRequest('req-uuid-held', inFuture));
    await expect(redelivered).resolves.toBe('approve');
    expect(cardCalls(adapter).filter((c) => c.type === 'ask_question')).toHaveLength(0);
    // Kept as the delivered decision until its TTL and a margin pass, for a repeat of the same request.
    expect((await second.sessions.getPendingApproval('oa-held'))?.status).toBe('delivered');
  });

  it('carries a held rejection through to the redelivered request', async () => {
    const inFuture = new Date(Date.now() + 300_000).toISOString();
    const first = await boot(true);
    await seedSurvivingRow(first, 'oa-held-rej', inFuture);

    const second = await boot();
    second.approvals.startOneCLIApprovalHandler(makeAdapter());
    await settle();

    expect(await second.approvals.resolveOneCLIApproval('oa-held-rej', 'reject', ADMIN)).toBe(true);
    expect((await second.sessions.getPendingApproval('oa-held-rej'))?.status).toBe('rejected');

    await expect(sdk.callbacks[0](gatewayRequest('req-uuid-held', inFuture))).resolves.toBe('deny');
  });

  it('tells the human the truth once the held decision outlives the request', async () => {
    const first = await boot(true);
    // Decision recorded, TTL already passed: the gateway never came back.
    await seedSurvivingRow(first, 'oa-stale', new Date(Date.now() - 60_000).toISOString(), 'approved');

    const second = await boot();
    const adapter = makeAdapter();
    second.approvals.startOneCLIApprovalHandler(adapter);
    await settle();

    const edits = cardCalls(adapter).filter((c) => c.operation === 'edit');
    expect(edits).toHaveLength(1);
    expect(edits[0].text).toContain('the original request ended when the host restarted');
    expect(await second.sessions.getPendingApproval('oa-stale')).toBeUndefined();
  });

  it('drops an unconsumed rejection without correcting the card', async () => {
    const first = await boot(true);
    await seedSurvivingRow(first, 'oa-stale-rej', new Date(Date.now() - 60_000).toISOString(), 'rejected');

    const second = await boot();
    const adapter = makeAdapter();
    second.approvals.startOneCLIApprovalHandler(adapter);
    await settle();

    // "❌ Rejected" is already accurate — the request was denied either way.
    expect(cardCalls(adapter).filter((c) => c.operation === 'edit')).toHaveLength(0);
    expect(await second.sessions.getPendingApproval('oa-stale-rej')).toBeUndefined();
  });
});

describe('approver-set authorization', () => {
  it('fails closed when the last eligible approver is revoked after the card is issued', async () => {
    const inFuture = new Date(Date.now() + 300_000).toISOString();
    const first = await boot(true);
    const adapter1 = makeAdapter();
    first.approvals.startOneCLIApprovalHandler(adapter1);
    await settle();
    sdk.callbacks[0](gatewayRequest('req-uuid-revoke', inFuture)).catch(() => {});
    await settle();
    const approvalId = (await first.sessions.getPendingApprovalsByAction('onecli_credential'))[0].approval_id;

    // Every admin/owner role goes away while the card sits in the DM.
    first.approvals.stopOneCLIApprovalHandler();
    const second = await boot();
    const dbIndex = await import('../../db/index.js');
    dbIndex.getRawDb().prepare('DELETE FROM user_roles').run();

    const adapter2 = makeAdapter();
    second.approvals.startOneCLIApprovalHandler(adapter2);
    await settle();
    adapter2.deliver.mockClear();

    // An empty approver set must refuse the click, not skip the check.
    expect(await second.approvals.resolveOneCLIApproval(approvalId, 'approve', ADMIN)).toBe(true);
    expect(await second.approvals.resolveOneCLIApproval(approvalId, 'approve', OUTSIDER)).toBe(true);
    // Including the legacy no-identity path. This is the case the membership
    // check alone cannot cover: `userId &&` short-circuits, so without an
    // explicit empty-set guard an unidentified callback decides a credentialed
    // request that nobody is authorized to decide.
    expect(await second.approvals.resolveOneCLIApproval(approvalId, 'approve', '')).toBe(true);
    expect((await second.sessions.getPendingApproval(approvalId))?.status).toBe('pending');
    expect(adapter2.deliver).not.toHaveBeenCalled();
  });

  it('still honors a legacy no-identity click while eligible approvers exist', async () => {
    const inFuture = new Date(Date.now() + 300_000).toISOString();
    const first = await boot(true);
    const adapter = makeAdapter();
    first.approvals.startOneCLIApprovalHandler(adapter);
    await settle();
    const held = sdk.callbacks[0](gatewayRequest('req-uuid-legacy', inFuture));
    await settle();
    const approvalId = (await first.sessions.getPendingApprovalsByAction('onecli_credential'))[0].approval_id;

    // Adapters predating userId propagation send an empty id. With a real
    // approver set that still resolves, with a warning — fork behavior kept.
    expect(await first.approvals.resolveOneCLIApproval(approvalId, 'approve', '')).toBe(true);
    await expect(held).resolves.toBe('approve');
  });
});

describe('a OneCLI card reaches every approver', () => {
  const OWNER = 'slack:U-OWNER';
  const OWNER_DM: MessagingGroup = { ...DM, id: 'mg-dm-owner', platform_id: 'D-OWNER' };

  it("copies the card to the owner as well as the group admin, and the owner's answer closes both", async () => {
    const booted = await boot(true);
    const users = await import('../permissions/db/users.js');
    const roles = await import('../permissions/db/user-roles.js');
    await users.upsertUser({ id: OWNER, kind: 'human', display_name: 'Owner', created_at: '2026-09-01T00:00:00.000Z' });
    await roles.grantRole({
      user_id: OWNER,
      role: 'owner',
      agent_group_id: null,
      granted_by: null,
      granted_at: '2026-09-01T00:00:00.000Z',
    });
    dm.ensure.mockImplementation(async (userId: string) =>
      userId === ADMIN ? DM : userId === OWNER ? OWNER_DM : null,
    );
    (await import('../../channels/slack-mentions.js')).registerSlackBot('slack', {
      userId: 'U-BOT',
      username: 'bot',
      teamId: 'T-ACME',
    });
    const adapter = makeAdapter();
    adapter.deliver.mockResolvedValueOnce('slack-msg-1').mockResolvedValueOnce('slack-msg-2');
    (await import('../../delivery.js')).setDeliveryAdapter(adapter);
    booted.approvals.startOneCLIApprovalHandler(adapter);
    await settle();

    const decided = sdk.callbacks[0](gatewayRequest('req-uuid-fanout', new Date(Date.now() + 300_000).toISOString()));
    const [row] = await vi.waitFor(async () => {
      const rows = await booted.sessions.getPendingApprovalsByAction('onecli_credential');
      expect(JSON.parse(rows[0]?.card_copies ?? '[]')).toHaveLength(1);
      return rows;
    }, 10_000);
    expect(
      adapter.deliver.mock.calls
        .filter((c) => (JSON.parse(c[4] as string) as { type?: string }).type === 'ask_question')
        .map((c) => c[1]),
    ).toEqual(['D-ADMIN', 'D-OWNER']);

    expect(await booted.approvals.resolveOneCLIApproval(row.approval_id, 'approve', OWNER)).toBe(true);
    await expect(decided).resolves.toBe('approve');
    expect(
      adapter.deliver.mock.calls
        .filter((c) => (JSON.parse(c[4] as string) as { operation?: string }).operation === 'edit')
        .map((c) => [c[1], (JSON.parse(c[4] as string) as { messageId: string }).messageId]),
    ).toEqual([
      ['D-ADMIN', 'slack-msg-1'],
      ['D-OWNER', 'slack-msg-2'],
    ]);
  });

  it('hands the gateway its decision before any card edit finishes', async () => {
    const booted = await boot(true);
    const users = await import('../permissions/db/users.js');
    const roles = await import('../permissions/db/user-roles.js');
    await users.upsertUser({ id: OWNER, kind: 'human', display_name: 'Owner', created_at: '2026-09-01T00:00:00.000Z' });
    await roles.grantRole({
      user_id: OWNER,
      role: 'owner',
      agent_group_id: null,
      granted_by: null,
      granted_at: '2026-09-01T00:00:00.000Z',
    });
    dm.ensure.mockImplementation(async (userId: string) =>
      userId === ADMIN ? DM : userId === OWNER ? OWNER_DM : null,
    );
    (await import('../../channels/slack-mentions.js')).registerSlackBot('slack', {
      userId: 'U-BOT',
      username: 'bot',
      teamId: 'T-ACME',
    });
    let releaseEdits!: () => void;
    const editsHeld = new Promise<void>((resolve) => (releaseEdits = resolve));
    const deliver = vi.fn<(...args: unknown[]) => Promise<string>>(async (...args) => {
      if ((JSON.parse(args[4] as string) as { operation?: string }).operation === 'edit') await editsHeld;
      return 'slack-msg-x';
    });
    const adapter = { deliver } as unknown as ChannelDeliveryAdapter;
    (await import('../../delivery.js')).setDeliveryAdapter(adapter);
    booted.approvals.startOneCLIApprovalHandler(adapter);
    await settle();

    const decided = sdk.callbacks[0](gatewayRequest('req-uuid-slow', new Date(Date.now() + 300_000).toISOString()));
    const [row] = await vi.waitFor(async () => {
      const rows = await booted.sessions.getPendingApprovalsByAction('onecli_credential');
      expect(JSON.parse(rows[0]?.card_copies ?? '[]')).toHaveLength(1);
      return rows;
    }, 10_000);

    const resolving = booted.approvals.resolveOneCLIApproval(row.approval_id, 'approve', OWNER);
    const first = await Promise.race([
      decided,
      new Promise((resolve) => setTimeout(() => resolve('still waiting'), 1000)),
    ]);
    releaseEdits();
    await resolving;

    expect(first).toBe('approve');
  });

  it('never relabels a delivered approval as lost, when the sweep runs while the card edits are still going', async () => {
    const booted = await boot(true);
    let releaseEdits!: () => void;
    const editsHeld = new Promise<void>((resolve) => (releaseEdits = resolve));
    const texts: string[] = [];
    const deliver = vi.fn<(...args: unknown[]) => Promise<string>>(async (...args) => {
      const content = JSON.parse(args[4] as string) as { operation?: string; text?: string };
      if (content.operation === 'edit') {
        texts.push(content.text ?? '');
        await editsHeld;
      }
      return 'slack-msg-1';
    });
    const adapter = { deliver } as unknown as ChannelDeliveryAdapter;
    (await import('../../delivery.js')).setDeliveryAdapter(adapter);
    booted.approvals.startOneCLIApprovalHandler(adapter);
    await settle();

    const decided = sdk.callbacks[0](gatewayRequest('req-uuid-late', new Date(Date.now() + 300_000).toISOString()));
    const [row] = await vi.waitFor(async () => {
      const rows = await booted.sessions.getPendingApprovalsByAction('onecli_credential');
      expect(rows).toHaveLength(1);
      return rows;
    });
    const resolving = booted.approvals.resolveOneCLIApproval(row.approval_id, 'approve', ADMIN);
    await expect(decided).resolves.toBe('approve');
    // The decision is out and the card edit is still held: let the request's time run out, then sweep.
    await (await import('../../db/connection.js'))
      .getDb()
      .run(
        'UPDATE pending_approvals SET expires_at = ? WHERE approval_id = ?',
        '2000-01-01T00:00:00.000Z',
        row.approval_id,
      );
    await booted.approvals.expireOverdueApprovals();
    releaseEdits();
    await resolving;

    expect(texts.filter((t) => t.includes('ended when the host restarted'))).toEqual([]);
  });

  it('answers a repeat of a request whose decision was already handed over with that decision, and posts no new card', async () => {
    const booted = await boot(true);
    const adapter = makeAdapter();
    (await import('../../delivery.js')).setDeliveryAdapter(adapter);
    booted.approvals.startOneCLIApprovalHandler(adapter);
    await settle();
    const request = gatewayRequest('req-uuid-repoll', new Date(Date.now() + 300_000).toISOString());

    const first = sdk.callbacks[0](request);
    const [row] = await vi.waitFor(async () => {
      const rows = await booted.sessions.getPendingApprovalsByAction('onecli_credential');
      expect(rows).toHaveLength(1);
      return rows;
    });
    await booted.approvals.resolveOneCLIApproval(row.approval_id, 'approve', ADMIN);
    await expect(first).resolves.toBe('approve');
    const cardsBefore = cardCalls(adapter).filter((c) => c.type === 'ask_question').length;

    // The SDK's submit failed, so the gateway hands the same request over again.
    await expect(sdk.callbacks[0](request)).resolves.toBe('approve');

    expect(cardCalls(adapter).filter((c) => c.type === 'ask_question')).toHaveLength(cardsBefore);
  });

  it('never relabels a row the sweep read as held when it was handed over before the sweep reached it', async () => {
    const booted = await boot(true);
    let releaseFirstEdit!: () => void;
    const firstEditHeld = new Promise<void>((resolve) => (releaseFirstEdit = resolve));
    const edits: Array<{ messageId: string; text: string }> = [];
    const deliver = vi.fn<(...args: unknown[]) => Promise<string>>(async (...args) => {
      const content = JSON.parse(args[4] as string) as { operation?: string; messageId?: string; text?: string };
      if (content.operation === 'edit') {
        edits.push({ messageId: content.messageId ?? '', text: content.text ?? '' });
        if (content.messageId === 'msg-a') await firstEditHeld;
      }
      return 'msg-x';
    });
    const adapter = { deliver } as unknown as ChannelDeliveryAdapter;
    (await import('../../delivery.js')).setDeliveryAdapter(adapter);
    booted.approvals.startOneCLIApprovalHandler(adapter);
    await settle();
    const past = new Date(Date.now() - 60_000).toISOString();
    for (const [id, requestId, messageId] of [
      ['oa-held-a', 'req-held-a', 'msg-a'],
      ['oa-held-b', 'req-held-b', 'msg-b'],
    ]) {
      await booted.sessions.createPendingApproval({
        approval_id: id,
        session_id: null,
        request_id: requestId,
        action: 'onecli_credential',
        payload: JSON.stringify({}),
        created_at: '2026-09-01T00:00:00.000Z',
        agent_group_id: 'ag-1',
        channel_type: 'slack',
        platform_id: 'D-ADMIN',
        instance: 'slack-acme',
        platform_message_id: messageId,
        expires_at: past,
        status: 'approved',
        title: 'Credentials Request',
        question: '*Agent:* Acme',
        options_json: '[]',
      } as Partial<PendingApproval> as Parameters<typeof booted.sessions.createPendingApproval>[0]);
    }

    const sweeping = booted.approvals.expireOverdueApprovals();
    await vi.waitFor(() => expect(edits.map((e) => e.messageId)).toContain('msg-a'));
    await expect(sdk.callbacks[0](gatewayRequest('req-held-b', past))).resolves.toBe('approve');
    releaseFirstEdit();
    await sweeping;

    expect(edits.filter((e) => e.messageId === 'msg-b')).toEqual([]);
  });

  it('drops a delivered decision once its TTL and the margin have passed, with no card edit', async () => {
    const booted = await boot(true);
    const adapter = makeAdapter();
    booted.approvals.startOneCLIApprovalHandler(adapter);
    await settle();
    for (const [id, minutesAgo] of [
      ['oa-spent', 6],
      ['oa-recent', 1],
    ] as const) {
      await booted.sessions.createPendingApproval({
        approval_id: id,
        session_id: null,
        request_id: `req-${id}`,
        action: 'onecli_credential',
        payload: JSON.stringify({ deliveredDecision: 'approve' }),
        created_at: '2026-09-01T00:00:00.000Z',
        agent_group_id: 'ag-1',
        channel_type: 'slack',
        platform_id: 'D-ADMIN',
        instance: 'slack-acme',
        platform_message_id: `msg-${id}`,
        expires_at: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
        status: 'delivered',
        title: 'Credentials Request',
        question: '*Agent:* Acme',
        options_json: '[]',
      } as Partial<PendingApproval> as Parameters<typeof booted.sessions.createPendingApproval>[0]);
    }

    await booted.approvals.expireOverdueApprovals();

    expect(await booted.sessions.getPendingApproval('oa-spent')).toBeUndefined();
    expect((await booted.sessions.getPendingApproval('oa-recent'))?.status).toBe('delivered');
    expect(cardCalls(adapter).filter((c) => c.operation === 'edit')).toEqual([]);
  });
});

describe('derived OneCLI identities resolve to their originating agent group', () => {
  const UUID_GROUP = 'ag-12345678-1234-4123-8123-1234567890ab';
  const GROUPS = [
    { id: 'acme', name: 'Acme Base', folder: 'acme-base', admin: 'slack:U-ACME', dmId: 'D-ACME' },
    { id: 'acme-agy', name: 'Acme Agy', folder: 'acme-agy', admin: 'slack:U-ACME-AGY', dmId: 'D-ACME-AGY' },
    { id: 'northstar', name: 'Northstar', folder: 'northstar', admin: 'slack:U-NORTHSTAR', dmId: 'D-NORTHSTAR' },
    { id: UUID_GROUP, name: 'Uuid Group', folder: 'uuid-group', admin: 'slack:U-UUID', dmId: 'D-UUID' },
  ] as const;

  async function bootWithGroups(): Promise<{
    booted: Boot;
    adapter: ChannelDeliveryAdapter & { deliver: ReturnType<typeof vi.fn> };
  }> {
    const booted = await boot(true);
    const agentGroups = await import('../../db/agent-groups.js');
    const users = await import('../permissions/db/users.js');
    const roles = await import('../permissions/db/user-roles.js');
    for (const g of GROUPS) {
      await agentGroups.createAgentGroup({
        id: g.id,
        name: g.name,
        folder: g.folder,
        agent_provider: null,
        created_at: '2026-09-01T00:00:00.000Z',
      });
      await users.upsertUser({
        id: g.admin,
        kind: 'human',
        display_name: g.admin,
        created_at: '2026-09-01T00:00:00.000Z',
      });
      await roles.grantRole({
        user_id: g.admin,
        role: 'admin',
        agent_group_id: g.id,
        granted_by: g.admin,
        granted_at: '2026-09-01T00:00:00.000Z',
      });
    }
    const dmByAdmin = new Map<string, MessagingGroup>(
      GROUPS.map((g) => [g.admin, { ...DM, id: `mg-${g.id}`, platform_id: g.dmId, instance: `slack-${g.id}` }]),
    );
    dm.ensure.mockImplementation(async (userId: string) => dmByAdmin.get(userId) ?? null);
    const adapter = makeAdapter();
    booted.approvals.startOneCLIApprovalHandler(adapter);
    await settle();
    return { booted, adapter };
  }

  it.each([
    {
      label: '<group>-noslack',
      externalId: 'northstar-noslack',
      agentName: 'Northstar (no Slack — non-owner-safe sessions)',
      expectedGroupId: 'northstar',
      expectedName: 'Northstar',
      expectedAdmin: 'slack:U-NORTHSTAR',
      otherAdmin: 'slack:U-ACME',
      expectedDm: 'D-NORTHSTAR',
    },
    {
      label: '<group>-preview',
      externalId: 'northstar-preview',
      agentName: 'Northstar (live preview backend)',
      expectedGroupId: 'northstar',
      expectedName: 'Northstar',
      expectedAdmin: 'slack:U-NORTHSTAR',
      otherAdmin: 'slack:U-ACME',
      expectedDm: 'D-NORTHSTAR',
    },
    {
      label: 'exact <group-ending-in-agy> when a group of the stem exists',
      externalId: 'acme-agy',
      agentName: 'Acme Agy',
      expectedGroupId: 'acme-agy',
      expectedName: 'Acme Agy',
      expectedAdmin: 'slack:U-ACME-AGY',
      otherAdmin: 'slack:U-ACME',
      expectedDm: 'D-ACME-AGY',
    },
  ])(
    'resolves $label to its originating group, populates agent_group_id, and routes only to its admins',
    async ({ externalId, agentName, expectedGroupId, expectedName, expectedAdmin, otherAdmin, expectedDm }) => {
      const { booted, adapter } = await bootWithGroups();
      const inFuture = new Date(Date.now() + 300_000).toISOString();
      const req = {
        ...gatewayRequest(`req-${externalId}`, inFuture),
        agent: { id: 'onecli-agent', name: agentName, externalId },
      };

      const decided = sdk.callbacks[0](req);
      await settle();

      const cards = adapter.deliver.mock.calls.filter(
        (c) => (JSON.parse(c[4] as string) as { type?: string }).type === 'ask_question',
      );
      expect(cards).toHaveLength(1);
      expect(cards[0][1]).toBe(expectedDm);
      const question = (JSON.parse(cards[0][4] as string) as { question: string }).question;
      expect(question.split('\n')[0]).toBe(`*Agent:* ${expectedName}`);

      const rows = await booted.sessions.getPendingApprovalsByAction('onecli_credential');
      expect(rows).toHaveLength(1);
      expect(rows[0].agent_group_id).toBe(expectedGroupId);

      expect(await booted.approvals.resolveOneCLIApproval(rows[0].approval_id, 'approve', otherAdmin)).toBe(true);
      expect((await booted.sessions.getPendingApproval(rows[0].approval_id))?.status).toBe('pending');

      expect(await booted.approvals.resolveOneCLIApproval(rows[0].approval_id, 'approve', expectedAdmin)).toBe(true);
      await expect(decided).resolves.toBe('approve');
      booted.approvals.stopOneCLIApprovalHandler();
    },
  );

  it('does not strip suffixes from reserved approved-run-* identities even if a matching group exists', async () => {
    const { booted, adapter } = await bootWithGroups();
    const agentGroups = await import('../../db/agent-groups.js');
    const users = await import('../permissions/db/users.js');
    const roles = await import('../permissions/db/user-roles.js');
    await agentGroups.createAgentGroup({
      id: 'approved-run-northstar',
      name: 'Reserved Shadow',
      folder: 'reserved-shadow',
      agent_provider: null,
      created_at: '2026-09-01T00:00:00.000Z',
    });
    await users.upsertUser({
      id: 'slack:U-RESERVED',
      kind: 'human',
      display_name: 'Reserved Admin',
      created_at: '2026-09-01T00:00:00.000Z',
    });
    await roles.grantRole({
      user_id: 'slack:U-RESERVED',
      role: 'admin',
      agent_group_id: 'approved-run-northstar',
      granted_by: 'slack:U-RESERVED',
      granted_at: '2026-09-01T00:00:00.000Z',
    });
    const prevEnsure = dm.ensure.getMockImplementation();
    dm.ensure.mockImplementation(async (userId: string) => {
      if (userId === 'slack:U-RESERVED') {
        return { ...DM, id: 'mg-reserved', platform_id: 'D-RESERVED', instance: 'slack-reserved' };
      }
      return prevEnsure ? prevEnsure(userId) : null;
    });
    const inFuture = new Date(Date.now() + 300_000).toISOString();
    const req = {
      ...gatewayRequest('req-reserved', inFuture),
      agent: { id: 'onecli-agent', name: 'Reserved Lane', externalId: 'approved-run-northstar-agy' },
    };

    await expect(sdk.callbacks[0](req)).resolves.toBe('deny');
    expect(adapter.deliver).not.toHaveBeenCalled();
    expect(await booted.sessions.getPendingApprovalsByAction('onecli_credential')).toEqual([]);
    booted.approvals.stopOneCLIApprovalHandler();
  });
});
