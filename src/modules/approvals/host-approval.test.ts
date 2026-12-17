/**
 * Host approval cards: a card with no agent session, answered by the owner chain in a DM. Posting records the row only
 * after delivery and copies the card to the other answerers; an answer, a host restart and an expiry all resolve from
 * the row. A "restart" is vi.resetModules() over the same SQLite file, so only the file carries across: the first boot
 * migrates in memory and saves it with VACUUM INTO, so no test reaches the raw handle.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChannelDeliveryAdapter } from '../../delivery.js';
import type { MessagingGroup } from '../../types.js';

const dm = vi.hoisted(() => ({ ensure: vi.fn(), channelType: vi.fn() }));

vi.mock('../permissions/user-dm.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../permissions/user-dm.js')>()),
  ensureUserDm: dm.ensure,
  resolveUserChannelType: dm.channelType,
}));

const copyRuns = vi.hoisted(() => [] as Promise<unknown>[]);

vi.mock('../../container-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../container-runner.js')>()),
  wakeContainer: vi.fn().mockResolvedValue(undefined),
}));

const OWNER = 'slack:U0USEROWNA';
const OTHER_OWNER = 'slack:U0USEROWNB';
const STRANGER = 'slack:U0USERSTRA';
const ACTION = 'host_approval_fixture';

function dmFor(id: string, platformId: string): MessagingGroup {
  return {
    id: `mg-${platformId}`,
    channel_type: 'slack',
    platform_id: platformId,
    instance: 'slack-acme',
    name: `${id} dm`,
    is_group: 0,
    unknown_sender_policy: 'strict',
    created_at: '2026-09-01T00:00:00.000Z',
  };
}
const DMS: Record<string, MessagingGroup> = {
  [OWNER]: dmFor(OWNER, 'slack:D0EXAMPLEA'),
  [OTHER_OWNER]: dmFor(OTHER_OWNER, 'slack:D0EXAMPLEB'),
};

let TEST_DIR: string;
let DB_PATH: string;

interface Boot {
  primitive: typeof import('./primitive.js');
  response: typeof import('./response-handler.js');
  sessions: typeof import('../../db/sessions.js');
  adapter: ChannelDeliveryAdapter & { deliver: ReturnType<typeof vi.fn> };
  handled: Array<Record<string, unknown>>;
}

async function boot(seed = false): Promise<Boot> {
  vi.resetModules();
  // A restart reloads every module; the copy runs are recorded from the card pointer this boot loads.
  vi.doMock('./card-pointer.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('./card-pointer.js')>();
    return {
      ...actual,
      copyToOtherAnswerers: (...args: Parameters<typeof actual.copyToOtherAnswerers>) => {
        const run = actual.copyToOtherAnswerers(...args);
        copyRuns.push(run);
        return run;
      },
    };
  });
  const dbIndex = await import('../../db/index.js');
  if (seed) {
    await dbIndex.initMigratedTestDb();
    const users = await import('../permissions/db/users.js');
    const roles = await import('../permissions/db/user-roles.js');
    for (const id of [OWNER, OTHER_OWNER, STRANGER]) {
      await users.upsertUser({ id, kind: 'human', display_name: id, created_at: '2026-09-01T00:00:00.000Z' });
    }
    for (const id of [OWNER, OTHER_OWNER]) {
      await roles.grantRole({
        user_id: id,
        role: 'owner',
        agent_group_id: null,
        granted_by: id,
        granted_at: '2026-09-01T00:00:00.000Z',
      });
    }
    await dbIndex.getDb().run('VACUUM INTO ?', DB_PATH);
    await dbIndex.closeDb();
  }
  await dbIndex.initDb(DB_PATH, { role: 'test' });
  // Copies go only to answerers in the card's own Slack team.
  (await import('../../channels/slack-mentions.js')).registerSlackBot('slack', {
    userId: 'U0BOTFIXTURE',
    username: 'fixture-bot',
    teamId: 'T0FIXTURE',
  });
  // The approvals modules first: importing delivery.js on its own enters its import cycle from the wrong end.
  const primitive = await import('./primitive.js');
  const response = await import('./response-handler.js');
  const deliver = vi.fn().mockResolvedValue('slack-msg-1');
  const adapter = { deliver, editMessage: vi.fn() } as unknown as Boot['adapter'];
  (await import('../../delivery.js')).setDeliveryAdapter(adapter);
  const handled: Array<Record<string, unknown>> = [];
  primitive.registerHostApprovalHandler(ACTION, async ({ payload }) => {
    handled.push(payload);
  });
  return {
    primitive,
    response,
    sessions: await import('../../db/sessions.js'),
    adapter,
    handled,
  };
}

async function card(b: Boot, expiresAt: string | null, approvalId = 'ha-1') {
  const before = b.adapter.deliver.mock.calls.length;
  const runsBefore = copyRuns.length;
  const result = await b.primitive.postHostApprovalCard(
    {
      approvalId,
      action: ACTION,
      requestId: `req-${approvalId}`,
      agentGroupId: null,
      title: 'Bind a local session',
      question: () => 'Bind workgroup:acme/ci to acme?',
      options: [
        { label: 'Approve', selectedLabel: '✅ Approved', value: 'approve', style: 'primary' },
        { label: 'Reject', selectedLabel: '❌ Rejected', value: 'reject', style: 'danger' },
      ],
      payload: (approver) => ({ claimId: 'claim-1', approver }),
      expiresAt,
      logLabel: 'Fixture',
    },
    () => b.adapter,
  );
  // The copy to the other owner is not awaited by the primitive; await its run so nothing floats across a restart.
  if (result.posted) {
    await vi.waitFor(() => expect(copyRuns.length).toBe(runsBefore + 1));
    await copyRuns[runsBefore];
    const overdue = expiresAt !== null && Date.parse(expiresAt) <= Date.now();
    expect(b.adapter.deliver.mock.calls.length).toBe(before + (overdue ? 1 : 2));
  }
  return result;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

const inFuture = () => new Date(Date.now() + 3_600_000).toISOString();

beforeEach(() => {
  TEST_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-host-approval-'));
  DB_PATH = path.join(TEST_DIR, 'v2.db');
  dm.ensure.mockReset();
  dm.ensure.mockImplementation(async (userId: string) => DMS[userId] ?? null);
  dm.channelType.mockReset();
  dm.channelType.mockImplementation(async (userId: string) => userId.slice(0, userId.indexOf(':')));
});

afterEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('postHostApprovalCard', () => {
  it('delivers to an owner DM, records a session-free row, and copies the card to the other owner', async () => {
    const b = await boot(true);
    expect(await card(b, inFuture())).toEqual({ posted: true, approverUserId: OWNER });
    await settle();

    const [row] = await b.sessions.getPendingApprovalsByAction(ACTION);
    expect(row).toMatchObject({
      approval_id: 'ha-1',
      session_id: null,
      agent_group_id: null,
      request_id: 'req-ha-1',
      platform_id: 'slack:D0EXAMPLEA',
      instance: 'slack-acme',
      status: 'pending',
    });
    expect(JSON.parse(row.payload)).toEqual({ claimId: 'claim-1', approver: OWNER });
    const places = b.adapter.deliver.mock.calls.map((c) => c[1]);
    expect(places).toEqual(['slack:D0EXAMPLEA', 'slack:D0EXAMPLEB']);
  });

  it('posts no copy of a card already past its deadline', async () => {
    const b = await boot(true);
    expect(await card(b, new Date(Date.now() - 1_000).toISOString())).toEqual({ posted: true, approverUserId: OWNER });
    await settle();
    expect(b.adapter.deliver.mock.calls.map((c) => c[1])).toEqual(['slack:D0EXAMPLEA']);
  });

  it('records nothing when no approver has a DM, or the card cannot be delivered', async () => {
    const b = await boot(true);
    dm.ensure.mockResolvedValue(null);
    expect(await card(b, inFuture())).toEqual({ posted: false, reason: 'no-dm', approverCount: 2 });
    dm.ensure.mockImplementation(async (userId: string) => DMS[userId] ?? null);
    b.adapter.deliver.mockRejectedValueOnce(new Error('slack down'));
    expect(await card(b, inFuture())).toMatchObject({ posted: false, reason: 'delivery-failed' });
    expect(await b.sessions.getPendingApprovalsByAction(ACTION)).toEqual([]);
  });
});

describe('answering a host card', () => {
  it('approve runs the registered handler with the payload, then drops the row', async () => {
    const b = await boot(true);
    await card(b, inFuture());
    expect(await b.response.resolveApprovalFromHost('ha-1', 'approve', OWNER)).toEqual({ resolved: true });
    expect(b.handled).toEqual([{ claimId: 'claim-1', approver: OWNER }]);
    expect(await b.sessions.getPendingApproval('ha-1')).toBeUndefined();
  });

  it('reject runs nothing and drops the row; a second answer does not count', async () => {
    const b = await boot(true);
    await card(b, inFuture());
    expect(await b.response.resolveApprovalFromHost('ha-1', 'reject', OWNER)).toEqual({ resolved: true });
    expect(b.handled).toEqual([]);
    expect(await b.response.resolveApprovalFromHost('ha-1', 'approve', OWNER)).toMatchObject({ resolved: false });
    expect(b.handled).toEqual([]);
  });

  it('a click from someone who is not an owner or global admin is refused and the card stays live', async () => {
    const b = await boot(true);
    await card(b, inFuture());
    await b.response.handleApprovalsResponse({
      questionId: 'ha-1',
      value: 'approve',
      userId: STRANGER,
      channelType: 'slack',
      platformId: 'slack:D0EXAMPLEA',
      threadId: null,
      messageId: 'slack-msg-1',
    } as never);
    expect(b.handled).toEqual([]);
    expect((await b.sessions.getPendingApproval('ha-1'))?.status).toBe('pending');
  });

  it('survives a host restart: the row posted before it is answered after it', async () => {
    const before = await boot(true);
    await card(before, inFuture());
    const after = await boot();
    expect(await after.response.resolveApprovalFromHost('ha-1', 'approve', OWNER)).toEqual({ resolved: true });
    expect(after.handled).toEqual([{ claimId: 'claim-1', approver: OWNER }]);
  });
});

describe('sweepHostApprovals', () => {
  it('expires an overdue pending card after a restart, leaves a live one, and never runs the handler', async () => {
    const before = await boot(true);
    await card(before, new Date(Date.now() - 1_000).toISOString(), 'ha-old');
    await card(before, inFuture(), 'ha-live');
    const after = await boot();
    await after.primitive.sweepHostApprovals();
    expect(await after.sessions.getPendingApproval('ha-old')).toBeUndefined();
    expect((await after.sessions.getPendingApproval('ha-live'))?.status).toBe('pending');
    expect(after.handled).toEqual([]);
  });
});

describe('expiry and interrupted claims', () => {
  it('an answer after expires_at runs nothing, from the CLI or a button', async () => {
    const b = await boot(true);
    const past = new Date(Date.now() - 1_000).toISOString();
    await card(b, past, 'ha-cli');
    await card(b, past, 'ha-click');
    await b.response.resolveApprovalFromHost('ha-cli', 'approve', OWNER);
    await b.response.handleApprovalsResponse({
      questionId: 'ha-click',
      value: 'approve',
      userId: OWNER,
      channelType: 'slack',
      platformId: 'slack:D0EXAMPLEA',
      threadId: null,
      messageId: 'slack-msg-1',
    } as never);
    expect(b.handled).toEqual([]);
    expect(await b.sessions.getPendingApproval('ha-cli')).toBeUndefined();
    expect(await b.sessions.getPendingApproval('ha-click')).toBeUndefined();
  });

  it('the expiry sweep edits the card and its copy to say it timed out', async () => {
    const b = await boot(true);
    await card(b, inFuture());
    await (await import('../../db/index.js'))
      .getDb()
      .run(
        "UPDATE pending_approvals SET expires_at = ? WHERE approval_id = 'ha-1'",
        new Date(Date.now() - 1_000).toISOString(),
      );
    b.adapter.deliver.mockClear();
    await b.primitive.sweepHostApprovals();
    const edits = b.adapter.deliver.mock.calls
      .map((c) => ({ place: c[1], body: JSON.parse(c[4] as string) as { operation?: string; text?: string } }))
      .filter((c) => c.body.operation === 'edit');
    expect(edits.map((e) => e.place).sort()).toEqual(['slack:D0EXAMPLEA', 'slack:D0EXAMPLEB']);
    for (const e of edits) expect(e.body.text).toContain('Timed out');
  });

  it('an approval whose handler was cut off by a restart is closed as unknown, never replayed', async () => {
    const before = await boot(true);
    await card(before, inFuture());
    before.primitive.registerHostApprovalHandler(ACTION, () => new Promise(() => undefined));
    void before.response.resolveApprovalFromHost('ha-1', 'approve', OWNER);
    await vi.waitFor(async () => expect((await before.sessions.getPendingApproval('ha-1'))?.status).toBe('approved'));

    const after = await boot();
    after.adapter.deliver.mockClear();
    await after.primitive.sweepHostApprovals();
    expect(after.handled).toEqual([]);
    expect(await after.sessions.getPendingApproval('ha-1')).toBeUndefined();
    const texts = after.adapter.deliver.mock.calls.map((c) => (JSON.parse(c[4] as string) as { text?: string }).text);
    expect(texts.some((t) => t?.includes('whether it was applied is unknown'))).toBe(true);
    expect(texts.some((t) => t?.includes('before it was applied'))).toBe(false);
  });

  it('an expiry cut off before its card edit is finished after a restart', async () => {
    const before = await boot(true);
    await card(before, new Date(Date.now() - 1_000).toISOString());
    before.adapter.deliver = vi.fn(
      (...args: unknown[]): Promise<string | undefined> =>
        (JSON.parse(args[4] as string) as { operation?: string }).operation === 'edit'
          ? new Promise<string | undefined>(() => undefined)
          : Promise.resolve('slack-msg-1'),
    );
    void before.primitive.sweepHostApprovals();
    await vi.waitFor(async () => expect((await before.sessions.getPendingApproval('ha-1'))?.status).toBe('expired'));

    const after = await boot();
    await after.primitive.sweepHostApprovals();
    expect(await after.sessions.getPendingApproval('ha-1')).toBeUndefined();
    const texts = after.adapter.deliver.mock.calls.map((c) => (JSON.parse(c[4] as string) as { text?: string }).text);
    expect(texts.some((t) => t?.includes('Timed out'))).toBe(true);
  });
});

describe('who may answer, and how many times', () => {
  it('two answers at once: exactly one claims the card and the handler runs once', async () => {
    const b = await boot(true);
    await card(b, inFuture());
    const results = await Promise.all([
      b.response.resolveApprovalFromHost('ha-1', 'approve', OWNER),
      b.response.resolveApprovalFromHost('ha-1', 'approve', OTHER_OWNER),
    ]);
    expect(results.filter((r) => r.resolved)).toHaveLength(1);
    expect(b.handled).toHaveLength(1);
  });

  it('a click on the copy counts for an owner, and not once their role is revoked', async () => {
    const copyClick = {
      questionId: 'ha-1',
      value: 'approve',
      userId: OTHER_OWNER,
      channelType: 'slack',
      platformId: 'slack:D0EXAMPLEB',
      threadId: null,
      messageId: 'slack-msg-copy',
    } as never;

    const copyRecorded = async (b: Boot) =>
      vi.waitFor(async () =>
        expect(JSON.parse((await b.sessions.getPendingApproval('ha-1'))?.card_copies ?? '[]')).toEqual([
          expect.objectContaining({ platform_id: 'slack:D0EXAMPLEB', platform_message_id: 'slack-msg-copy' }),
        ]),
      );

    const revoked = await boot(true);
    revoked.adapter.deliver.mockResolvedValueOnce('slack-msg-1').mockResolvedValueOnce('slack-msg-copy');
    await card(revoked, inFuture());
    await copyRecorded(revoked);
    await (await import('../permissions/db/user-roles.js')).revokeRole(OTHER_OWNER, 'owner', null);
    await revoked.response.handleApprovalsResponse(copyClick);
    expect(revoked.handled).toEqual([]);
    expect((await revoked.sessions.getPendingApproval('ha-1'))?.status).toBe('pending');

    fs.rmSync(DB_PATH, { force: true });
    const allowed = await boot(true);
    allowed.adapter.deliver.mockResolvedValueOnce('slack-msg-1').mockResolvedValueOnce('slack-msg-copy');
    await card(allowed, inFuture());
    await copyRecorded(allowed);
    await allowed.response.handleApprovalsResponse(copyClick);
    expect(allowed.handled).toEqual([{ claimId: 'claim-1', approver: OWNER }]);
  });

  it('a duplicate answer while the winner is still applying leaves the row to the winner, even across a sweep', async () => {
    const b = await boot(true);
    await card(b, inFuture());
    let release!: () => void;
    const applied: string[] = [];
    b.primitive.registerHostApprovalHandler(ACTION, async () => {
      await new Promise<void>((r) => (release = r));
      applied.push('winner');
    });
    const winner = b.response.resolveApprovalFromHost('ha-1', 'approve', OWNER);
    await vi.waitFor(async () => expect((await b.sessions.getPendingApproval('ha-1'))?.status).toBe('approved'));
    expect(await b.response.resolveApprovalFromHost('ha-1', 'approve', OTHER_OWNER)).toMatchObject({ resolved: false });
    await b.primitive.sweepHostApprovals();
    expect((await b.sessions.getPendingApproval('ha-1'))?.status).toBe('approved');
    release();
    expect(await winner).toEqual({ resolved: true });
    expect(applied).toEqual(['winner']);
  });

  it("judges expiry by the database's clock at the write, not a time sampled before it", async () => {
    const b = await boot(true);
    await card(b, new Date(Date.now() - 1_000).toISOString());
    // The host's clock reads five seconds earlier than the database's: a claim that trusts it would still be in time.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() - 5_000);
    try {
      await b.response.resolveApprovalFromHost('ha-1', 'approve', OWNER);
    } finally {
      vi.useRealTimers();
    }
    expect(b.handled).toEqual([]);
  });

  it('refuses a host handler for the OneCLI action, whose rows only OneCLI may resolve or expire', async () => {
    const b = await boot(true);
    expect(() => b.primitive.registerHostApprovalHandler('onecli_credential', async () => undefined)).toThrow(/OneCLI/);
  });
});
