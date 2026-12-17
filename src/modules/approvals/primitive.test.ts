/**
 * requestApproval delivery-failure cleanup.
 *
 * requestApproval records the pending_approvals row before delivering the
 * card to the single picked approver. If that delivery throws, the row used
 * to linger forever as an approval nobody ever saw (and so nobody could
 * act on). These tests pin the fix: a failed delivery removes the
 * just-created row and notifies the requesting agent; a successful delivery
 * keeps it.
 *
 * Setup mirrors reason-capture.test.ts: real central DB, fake delivery
 * adapter, writeSessionMessage mocked to read back agent-facing text.
 */
import * as fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDb, initMigratedTestDb } from '../../db/index.js';
import { createAgentGroup } from '../../db/agent-groups.js';
import { createMessagingGroup } from '../../db/messaging-groups.js';
import { createSession, deletePendingApproval, getPendingApprovalsByAction } from '../../db/sessions.js';
import {
  setDeliveryAdapter,
  settleSessionStatusAfterPublicDelivery,
  type ChannelDeliveryAdapter,
} from '../../delivery.js';
import { writeSessionMessage } from '../../session-manager.js';
import type { Session } from '../../types.js';
import { upsertUser } from '../permissions/db/users.js';
import { upsertUserDm } from '../permissions/db/user-dms.js';
import { grantRole } from '../permissions/db/user-roles.js';
import { registerSlackBot } from '../../channels/slack-mentions.js';
import { getPendingApproval } from '../../db/sessions.js';
import { revokeRole } from '../permissions/db/user-roles.js';
import * as userDm from '../permissions/user-dm.js';
import { editApprovalCard, registerApprovalHandler, requestApproval, requestApprovalOutcome } from './primitive.js';
import { canAnswerApproval, handleApprovalsResponse } from './response-handler.js';

vi.mock('../../container-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../container-runner.js')>()),
  wakeContainer: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual('../../config.js');
  return { ...actual, DATA_DIR: TEST_DIR };
});

vi.mock('../../session-manager.js', async () => {
  const actual = await vi.importActual<typeof import('../../session-manager.js')>('../../session-manager.js');
  return { ...actual, writeSessionMessage: vi.fn() };
});

vi.mock('../../delivery.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../delivery.js')>()),
  settleSessionStatusAfterPublicDelivery: vi.fn().mockResolvedValue(undefined),
}));

const { TEST_DIR } = vi.hoisted(() => ({ TEST_DIR: uniqueTmpRoot('test-approval-primitive') }));
const DM_CHANNEL = 'slack';
const DM_PLATFORM = 'D-admin-1';

function now(): string {
  return new Date().toISOString();
}

let session: Session;

beforeEach(async () => {
  vi.clearAllMocks();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  await initMigratedTestDb();

  await createAgentGroup({ id: 'ag-1', name: 'Agent', folder: 'agent', agent_provider: null, created_at: now() });
  session = {
    id: 'sess-1',
    agent_group_id: 'ag-1',
    messaging_group_id: null,
    thread_id: null,
    agent_provider: null,
    status: 'active',
    container_status: 'stopped',
    last_active: now(),
    created_at: now(),
  };
  await createSession(session);

  // Authorized approver + a cached DM so ensureUserDm resolves without a
  // platform openDM call.
  await upsertUser({ id: 'slack:admin-1', kind: 'slack', display_name: 'Admin', created_at: now() });
  await grantRole({
    user_id: 'slack:admin-1',
    role: 'owner',
    agent_group_id: null,
    granted_by: null,
    granted_at: now(),
  });
  await createMessagingGroup({
    id: 'mg-dm-1',
    channel_type: DM_CHANNEL,
    platform_id: DM_PLATFORM,
    name: 'Admin DM',
    is_group: 0,
    unknown_sender_policy: 'strict',
    created_at: now(),
  });
  await upsertUserDm({
    user_id: 'slack:admin-1',
    channel_type: DM_CHANNEL,
    messaging_group_id: 'mg-dm-1',
    resolved_at: now(),
  });
});

afterEach(async () => {
  await closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

/** The text of the most recent agent-facing note written via writeSessionMessage. */
function lastNotifyText(): string | undefined {
  const call = vi.mocked(writeSessionMessage).mock.calls.at(-1);
  if (!call) return undefined;
  return (JSON.parse(call[2].content) as { text: string }).text;
}

describe('requestApproval delivery failure', () => {
  it('removes the pending approval row and notifies the agent when delivery throws', async () => {
    const failingAdapter: ChannelDeliveryAdapter = {
      async deliver() {
        throw new Error('platform down');
      },
    };
    setDeliveryAdapter(failingAdapter);

    await requestApproval({
      session,
      agentName: 'Agent',
      action: 'test_action',
      payload: { key: 'value' },
      title: 'Test Approval',
      question: 'Approve the thing?',
    });

    // No orphan: the row created before the delivery attempt is gone.
    expect(await getPendingApprovalsByAction('test_action')).toHaveLength(0);
    expect(lastNotifyText()).toMatch(/test_action failed: could not deliver/);
    expect(vi.mocked(settleSessionStatusAfterPublicDelivery)).not.toHaveBeenCalled();
  });

  it('keeps the pending approval row when delivery succeeds', async () => {
    const okAdapter: ChannelDeliveryAdapter = {
      async deliver() {
        return 'pm-1';
      },
    };
    setDeliveryAdapter(okAdapter);

    await requestApproval({
      session,
      agentName: 'Agent',
      action: 'test_action',
      payload: { key: 'value' },
      title: 'Test Approval',
      question: 'Approve the thing?',
    });

    expect(await getPendingApprovalsByAction('test_action')).toHaveLength(1);
    expect(vi.mocked(writeSessionMessage)).not.toHaveBeenCalled();
    expect(settleSessionStatusAfterPublicDelivery).toHaveBeenCalledWith(session.id, {
      conversation: { channelType: DM_CHANNEL, platformId: DM_PLATFORM, threadId: null },
      waitWhenElsewhere: true,
    });
  });
});

describe('a card whose deadline passes while what goes before it posts', () => {
  it('is not posted, and the agent is told why', async () => {
    const delivered: string[] = [];
    setDeliveryAdapter({
      async deliver(_channel, _platform, _thread, _kind, content) {
        delivered.push((JSON.parse(content as string) as { type?: string }).type ?? 'before');
        await new Promise((resolve) => setTimeout(resolve, 80));
        return 'pm-before';
      },
    });

    const outcome = await requestApprovalOutcome({
      session,
      agentName: 'Agent',
      action: 'test_action',
      payload: { key: 'value' },
      title: 'Test Approval',
      question: 'Approve the thing?',
      before: { text: 'The attachment', files: [{ filename: 'report.csv', data: Buffer.from('a,b') }] },
      expiresAt: new Date(Date.now() + 40).toISOString(),
    });

    expect(outcome).toBe('failed');
    expect(delivered).toEqual(['before']);
    expect(await getPendingApprovalsByAction('test_action')).toHaveLength(0);
    expect(lastNotifyText()).toMatch(/approval window ran out before the card could be posted/);
  });
});

describe('a card whose row goes while it is being posted', () => {
  it('is taken down once posted, leaving no button nothing can honour', async () => {
    const deleted: string[] = [];
    setDeliveryAdapter({
      async deliver() {
        for (const row of await getPendingApprovalsByAction('test_action'))
          await deletePendingApproval(row.approval_id);
        return 'pm-late';
      },
      async deleteMessage(_channel, _platform, _thread, messageId) {
        deleted.push(messageId);
      },
    });
    await requestApprovalOutcome({
      session,
      agentName: 'Agent',
      action: 'test_action',
      payload: { key: 'value' },
      title: 'Test Approval',
      question: 'Approve the thing?',
    });
    expect(deleted).toEqual(['pm-late']);
  });
});

describe('a card bound to its recipient', () => {
  beforeEach(async () => {
    setDeliveryAdapter({ deliver: async () => 'pm-1' });
    await createAgentGroup({ id: 'ag-2', name: 'Other', folder: 'other', agent_provider: null, created_at: now() });
    for (const [user, group, dm] of [
      ['slack:admin-a', 'ag-1', 'D-admin-a'],
      ['slack:admin-b', 'ag-2', 'D-admin-b'],
    ] as const) {
      await upsertUser({ id: user, kind: 'slack', display_name: user, created_at: now() });
      await grantRole({ user_id: user, role: 'admin', agent_group_id: group, granted_by: null, granted_at: now() });
      await createMessagingGroup({
        id: `mg-${dm}`,
        channel_type: DM_CHANNEL,
        platform_id: dm,
        name: null,
        is_group: 0,
        unknown_sender_policy: 'strict',
        created_at: now(),
      });
      await upsertUserDm({
        user_id: user,
        channel_type: DM_CHANNEL,
        messaging_group_id: `mg-${dm}`,
        resolved_at: now(),
      });
    }
  });

  it.each([
    [
      'only the recipient answers, even an admin of another agent',
      true,
      { 'slack:admin-b': true, 'slack:admin-a': false },
    ],
    ["otherwise the session group's admins answer", false, { 'slack:admin-b': false, 'slack:admin-a': true }],
  ])('%s', async (_name, onlyRecipientAnswers, canAnswer) => {
    await requestApproval({
      session,
      agentName: 'Agent',
      action: 'test_action',
      payload: {},
      title: 'Test Approval',
      question: 'Approve the thing?',
      approvers: ['slack:admin-b'],
      onlyRecipientAnswers,
    });
    const [row] = await getPendingApprovalsByAction('test_action');
    for (const [user, expected] of Object.entries(canAnswer)) {
      expect(await canAnswerApproval(row, user), user).toBe(expected);
    }
  });
});

describe('a card goes out through the bot that owns its conversation', () => {
  let sentThrough: Array<string | undefined>;

  beforeEach(() => {
    sentThrough = [];
    setDeliveryAdapter({
      deliver: async (_channelType, _platformId, _threadId, _kind, _content, _files, instance) => {
        sentThrough.push(instance);
        return 'pm-1';
      },
    });
  });

  const ask = (s: Session, deliveryTarget: 'thread' | 'admin') =>
    requestApprovalOutcome({
      session: s,
      agentName: 'Agent',
      action: 'test_action',
      payload: {},
      title: 'Test Approval',
      question: 'Approve the thing?',
      deliveryTarget,
    });

  it("posts a thread card through the thread's own bot and records it for later edits", async () => {
    await createMessagingGroup({
      id: 'mg-work',
      channel_type: 'slack',
      platform_id: 'C-work',
      instance: 'acme-bot',
      name: 'Work',
      is_group: 1,
      unknown_sender_policy: 'strict',
      created_at: now(),
    });
    const threaded: Session = { ...session, id: 'sess-thread', messaging_group_id: 'mg-work', thread_id: 'T-1' };
    await createSession(threaded);

    expect(await ask(threaded, 'thread')).toBe('posted');
    expect(sentThrough).toEqual(['acme-bot']);
    expect((await getPendingApprovalsByAction('test_action'))[0].instance).toBe('acme-bot');
  });

  it("posts an approver's DM card through the bot that DM belongs to", async () => {
    await createMessagingGroup({
      id: 'mg-dm-named',
      channel_type: DM_CHANNEL,
      platform_id: 'D-admin-named',
      instance: 'acme-bot',
      name: 'Admin DM (acme-bot)',
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: now(),
    });
    await upsertUserDm({
      user_id: 'slack:admin-1',
      channel_type: DM_CHANNEL,
      messaging_group_id: 'mg-dm-named',
      resolved_at: now(),
    });

    expect(await ask(session, 'admin')).toBe('posted');
    expect(sentThrough).toEqual(['acme-bot']);
    expect((await getPendingApprovalsByAction('test_action'))[0].instance).toBe('acme-bot');
  });
});

describe('an admin card reaches everyone in its workspace who can answer it', () => {
  const FANOUT_ACTION = 'test_fanout';
  const POST_AS_ACTION = 'test_post_as';
  registerApprovalHandler(FANOUT_ACTION, async () => undefined);
  registerApprovalHandler(POST_AS_ACTION, async () => undefined, { namedApproverOnly: true });
  registerSlackBot('slack-acme', { userId: 'U0BOTA', username: 'acme', teamId: 'T0ACME' });
  registerSlackBot('slack-acme-codex', { userId: 'U0BOTB', username: 'acme-codex', teamId: 'T0ACME' });
  registerSlackBot('slack-acme-opencode', { userId: 'U0BOTC', username: 'acme-opencode', teamId: 'T0ACME' });
  registerSlackBot('slack-beta', { userId: 'U0BOTD', username: 'beta', teamId: 'T0BETA' });

  let sent: Array<{ instance: string | undefined; platformId: string; content: Record<string, unknown> }>;

  async function person(id: string, role: 'owner' | 'admin', group: string | null, dm: string | null): Promise<void> {
    const channelType = id.slice(0, id.indexOf(':'));
    await upsertUser({ id, kind: channelType, display_name: id, created_at: now() });
    await grantRole({ user_id: id, role, agent_group_id: group, granted_by: null, granted_at: now() });
    if (!dm) return;
    await createMessagingGroup({
      id: `mg-${dm}`,
      channel_type: channelType,
      instance: channelType,
      platform_id: dm,
      name: null,
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: now(),
    });
    await upsertUserDm({ user_id: id, channel_type: channelType, messaging_group_id: `mg-${dm}`, resolved_at: now() });
  }

  async function sessionIn(channelType: string, groupId: string): Promise<Session> {
    await createAgentGroup({ id: groupId, name: groupId, folder: groupId, agent_provider: null, created_at: now() });
    await createMessagingGroup({
      id: `mg-work-${groupId}`,
      channel_type: channelType,
      instance: channelType,
      platform_id: `slack:C-${groupId}`,
      name: 'work',
      is_group: 1,
      unknown_sender_policy: 'strict',
      created_at: now(),
    });
    const s: Session = {
      ...session,
      id: `sess-${groupId}`,
      agent_group_id: groupId,
      messaging_group_id: `mg-work-${groupId}`,
      thread_id: null,
    };
    await createSession(s);
    return s;
  }

  const cards = () => sent.filter((d) => d.content.type === 'ask_question');

  beforeEach(async () => {
    // Loaded up front, so the fan-out's own dynamic import resolves well inside the waits below.
    await import('./card-pointer.js');
    sent = [];
    let n = 0;
    setDeliveryAdapter({
      deliver: async (_channelType, platformId, _threadId, _kind, content, _files, instance) => {
        sent.push({ instance, platformId, content: JSON.parse(content) as Record<string, unknown> });
        return `pm-${++n}`;
      },
    });
    // The owner: one person with an unlinked row per bot and platform, plus an owner from another team.
    await person('slack-acme:U0OWNER', 'owner', null, 'D-owner-acme');
    await person('slack-acme-codex:U0OWNER', 'owner', null, 'D-owner-acme-codex');
    await person('slack-beta:U0OWNERB', 'owner', null, 'D-owner-beta');
    await person('discord-x:9001', 'owner', null, 'D-owner-discord');
  });

  async function askFrom(s: Session, more: Partial<Parameters<typeof requestApproval>[0]> = {}) {
    return requestApproval({
      session: s,
      agentName: 'Agent',
      action: FANOUT_ACTION,
      payload: {},
      title: 'Restart?',
      question: 'Agent wants to restart.',
      ...more,
    });
  }

  it('posts the card to the group admin and one copy to the owner, then closes both when the copy is answered', async () => {
    // The card comes from a bot the admin holds no row on, so it reaches them through the cross-bot fallback.
    const s = await sessionIn('slack-acme-opencode', 'ag-acme');
    await person('slack-acme:U0ADMIN', 'admin', 'ag-acme', 'D-admin-acme');

    expect(await askFrom(s)).toBe(true);
    const [row] = await getPendingApprovalsByAction(FANOUT_ACTION);
    await vi.waitFor(async () =>
      expect(JSON.parse((await getPendingApproval(row.approval_id))!.card_copies!)).toHaveLength(1),
    );

    expect(cards().map((d) => [d.instance, d.platformId])).toEqual([
      ['slack-acme', 'D-admin-acme'],
      ['slack-acme', 'D-owner-acme'],
    ]);
    const copy = sent.find((d) => d.platformId === 'D-owner-acme')!;
    expect(copy.content).toMatchObject({ type: 'ask_question', questionId: row.approval_id, title: 'Restart?' });

    sent = [];
    await handleApprovalsResponse({
      questionId: row.approval_id,
      value: 'approve',
      userId: 'U0OWNER',
      channelType: 'slack-acme',
      platformId: 'D-owner-acme',
      threadId: null,
      messageId: 'pm-2',
    });

    expect(await getPendingApproval(row.approval_id)).toBeUndefined();
    expect(
      sent
        .filter((d) => d.content.operation === 'edit')
        .map((d) => [d.platformId, d.content.messageId, d.content.clearActions]),
    ).toEqual([
      ['D-admin-acme', 'pm-1', true],
      ['D-owner-acme', 'pm-2', true],
    ]);
    // The outcome is what follows the card's own title and question, so a Discord card keeps its layout when closed.
    for (const { content } of sent.filter((d) => d.content.operation === 'edit')) {
      expect(content.outcome).toMatch(/\S/);
      expect(content.text).toBe(`${[row.title, row.question].filter(Boolean).join('\n\n')}\n\n${content.outcome}`);
    }

    // A body that rewrites the card's own heading, as a gate timeout does, is the outcome whole.
    sent = [];
    const rewritten = '🕒 *Restart?* — timed out\n\nNo approval received. Nothing was run.';
    await editApprovalCard(row, rewritten);
    expect(sent.filter((d) => d.content.operation === 'edit').map((d) => d.content.outcome)).toContain(rewritten);
  });

  it('sends exactly one card from a workspace where only its own owner can answer, though owners elsewhere could', async () => {
    const s = await sessionIn('slack-beta', 'ag-beta');

    expect(await askFrom(s)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(cards().map((d) => d.platformId)).toEqual(['D-owner-beta']);
  });

  it('sends a card that only its named person may answer to that person alone, though the owner is in the workspace', async () => {
    const s = await sessionIn('slack-acme-opencode', 'ag-acme');
    await person('slack-acme:U0POSTER', 'admin', 'ag-1', 'D-poster-acme');

    expect(await askFrom(s, { action: POST_AS_ACTION, approverUserId: 'slack-acme:U0POSTER' })).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(cards().map((d) => d.platformId)).toEqual(['D-poster-acme']);
  });

  it('copies a card meant for the owner to the owner, never to another admin, when an admin is reached first', async () => {
    const s = await sessionIn('slack-acme-opencode', 'ag-acme');
    await person('slack-acme-opencode:U0ADMIN', 'admin', 'ag-acme', 'D-admin-opencode');
    await person('slack-acme:U0ADMIN2', 'admin', 'ag-acme', 'D-admin2-acme');

    expect(await askFrom(s, { copiesToOwnersOnly: true })).toBe(true);
    const [row] = await getPendingApprovalsByAction(FANOUT_ACTION);
    await vi.waitFor(async () =>
      expect(JSON.parse((await getPendingApproval(row.approval_id))!.card_copies!)).toHaveLength(1),
    );
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(cards().map((d) => [d.instance, d.platformId])).toEqual([
      ['slack-acme-opencode', 'D-admin-opencode'],
      ['slack-acme', 'D-owner-acme'],
    ]);
  });

  it("copies a thread card to each answerer through a same-team bot when they hold no row on the thread's bot", async () => {
    const s = await sessionIn('slack-acme-opencode', 'ag-acme');
    await person('slack-acme:U0ADMIN', 'admin', 'ag-acme', 'D-admin-acme');

    expect(await askFrom(s, { deliveryTarget: 'thread' })).toBe(true);
    const [row] = await getPendingApprovalsByAction(FANOUT_ACTION);
    await vi.waitFor(
      async () => expect(JSON.parse((await getPendingApproval(row.approval_id))!.card_copies!)).toHaveLength(2),
      10_000,
    );

    expect(cards().map((d) => [d.instance, d.platformId])).toEqual([
      ['slack-acme-opencode', 'slack:C-ag-acme'],
      ['slack-acme', 'D-admin-acme'],
      ['slack-acme', 'D-owner-acme'],
    ]);
  });

  it('copies nothing from a Discord card: one bot spans guilds, so a matching channel type proves no shared guild', async () => {
    const s = await sessionIn('discord-x', 'ag-guild');
    await person('discord-x:9002', 'admin', 'ag-guild', 'D-admin-discord');

    expect(await askFrom(s)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(cards().map((d) => d.platformId)).toEqual(['D-admin-discord']);
  });

  it('checks authority again just before each copy, so a role revoked while earlier copies post gets none', async () => {
    const s = await sessionIn('slack-acme-opencode', 'ag-acme');
    await person('slack-acme:U0ADMIN', 'admin', 'ag-acme', 'D-admin-acme');
    await person('slack-acme:U0ADMINB', 'admin', 'ag-acme', 'D-adminb-acme');
    let n = 0;
    setDeliveryAdapter({
      deliver: async (_channelType, platformId, _threadId, _kind, content, _files, instance) => {
        sent.push({ instance, platformId, content: JSON.parse(content) as Record<string, unknown> });
        if (platformId === 'D-adminb-acme') {
          for (const id of ['slack-acme:U0OWNER', 'slack-acme-codex:U0OWNER']) await revokeRole(id, 'owner', null);
        }
        return `pm-${++n}`;
      },
    });

    expect(await askFrom(s)).toBe(true);
    const [row] = await getPendingApprovalsByAction(FANOUT_ACTION);
    await vi.waitFor(async () =>
      expect(JSON.parse((await getPendingApproval(row.approval_id))!.card_copies!)).toHaveLength(1),
    );
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(cards().map((d) => d.platformId)).toEqual(['D-admin-acme', 'D-adminb-acme']);
  });

  it("checks authority after the recipient's DM is opened, so a role revoked during that lookup gets no copy", async () => {
    const s = await sessionIn('slack-acme-opencode', 'ag-acme');
    await person('slack-acme:U0ADMIN', 'admin', 'ag-acme', 'D-admin-acme');
    const real = userDm.ensureUserDm;
    const lookup = vi.spyOn(userDm, 'ensureUserDm').mockImplementation(async (userId, opts) => {
      const dm = await real(userId, opts);
      if (userId === 'slack-acme:U0OWNER') {
        for (const id of ['slack-acme:U0OWNER', 'slack-acme-codex:U0OWNER']) await revokeRole(id, 'owner', null);
      }
      return dm;
    });
    try {
      expect(await askFrom(s)).toBe(true);
      await vi.waitFor(() => expect(lookup.mock.calls.some(([id]) => id === 'slack-acme:U0OWNER')).toBe(true));
      await new Promise((resolve) => setTimeout(resolve, 200));

      expect(cards().map((d) => d.platformId)).toEqual(['D-admin-acme']);
    } finally {
      lookup.mockRestore();
    }
  });
});
