import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDb, getDb, initMigratedTestDb } from '../../db/index.js';
import { createAgentGroup } from '../../db/agent-groups.js';
import { createMessagingGroup } from '../../db/messaging-groups.js';
import { createSession, getPendingApprovalByRequestId, getSession } from '../../db/sessions.js';
import { initSessionFolder } from '../../session-manager.js';
import { openInboundDb } from '../../modules/mailbox/openers.js';
import { inboundDbPath, outboundDbPath } from '../../mailbox/sqlite/paths.js';
import { openOutboundDbWritable } from '../../modules/mailbox/openers.js';
import { deliverSessionMessages, setDeliveryAdapter } from '../../delivery.js';
import { handleApprovalsResponse } from '../approvals/response-handler.js';
import { guard, listGuardedActions } from '../../guard/index.js';
import { withCentralSync } from '../../db/central-lease.js';
import { grantRole } from '../permissions/db/user-roles.js';
import { upsertUser } from '../permissions/db/users.js';
import { upsertUserDm } from '../permissions/db/user-dms.js';
import { __resetArchiveConnectionForTest, archiveMessage } from '../../message-archive.js';
import { convertEmojiPlaceholders } from 'chat';
import type { SlackResult, SlackUserApi } from '../../slack-user-api.js';
import { expireOverduePostCards } from './index.js';
import { _setSlackOwnerApiForTest } from './owner-api.js';
import { recordHostOwnerRelay } from '../../db/host-owner-relays.js';
import { allowSubprocess } from '../../test-hermeticity.js';

const mocks = vi.hoisted(() => ({
  deliver: vi.fn(),
  failRecordingOnce: null as string | null,
  failRecordingAlways: null as string | null,
}));
const { TEST_DIR } = vi.hoisted(() => ({ TEST_DIR: uniqueTmpRoot('test-post-as-owner') }));

vi.mock('../../config.js', async () => ({
  ...(await vi.importActual('../../config.js')),
  DATA_DIR: TEST_DIR,
  GROUPS_DIR: `${TEST_DIR}/groups`,
}));
vi.mock('../../session-manager.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../session-manager.js')>();
  return {
    ...actual,
    withExistingMailboxSession: ((agentGroupId, sessionId, action) =>
      actual.withExistingMailboxSession(agentGroupId, sessionId, (mailbox) =>
        action(
          new Proxy(mailbox, {
            get(target, prop, receiver) {
              if (
                prop !== 'markDelivered' &&
                prop !== 'markPending' &&
                prop !== 'markDeliveryFailed' &&
                prop !== 'markDeliveryFailedIfUnsettled'
              ) {
                return Reflect.get(target, prop, receiver);
              }
              return (id: string, ...rest: unknown[]) => {
                if (id === mocks.failRecordingOnce || id === mocks.failRecordingAlways) {
                  if (id === mocks.failRecordingOnce) mocks.failRecordingOnce = null;
                  throw new Error('SQLITE_BUSY: database is locked');
                }
                return (target[prop] as (...a: unknown[]) => unknown)(id, ...rest);
              };
            },
          }),
        ),
      )) as typeof actual.withExistingMailboxSession,
  };
});
vi.mock('../approvals/card-pointer.js', () => ({
  sendCardPointer: vi.fn().mockResolvedValue('skipped-no-recipient'),
  copyToOtherAnswerers: vi.fn().mockResolvedValue(0),
}));
vi.mock('../../container-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../container-runner.js')>()),
  wakeContainer: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../delivery.js', async () => ({
  ...(await vi.importActual<typeof import('../../delivery.js')>('../../delivery.js')),
  getDeliveryAdapter: () => ({ deliver: mocks.deliver }),
}));

const THREAD = 'slack:C123:1790000000.000300';
const TEXT = "Carol — it's live.\nOwner: <@U0EXAMPLE1>, see <#C0EXAMPLE2>.";
const now = () => new Date().toISOString();

interface Sent {
  call: string;
  args: unknown[];
}
let sent: Sent[] = [];
/** Reads before an edit, apart from `sent`: they change nothing in Slack. */
let reads: unknown[][] = [];
/** Null: the message read is the owner's own, with no host-relay mark. */
let readAnswer: SlackResult | null = null;
const fakeSlack: SlackUserApi = {
  postMessage: async (...args) => (sent.push({ call: 'postMessage', args }), { ok: true, ts: '1790000000.000100' }),
  updateMessage: async (...args) => (sent.push({ call: 'updateMessage', args }), { ok: true, ts: String(args[1]) }),
  deleteMessage: async (...args) => (sent.push({ call: 'deleteMessage', args }), { ok: false, error: 'unused' }),
  messageBlockIds: async (...args) => (
    reads.push(args),
    readAnswer ?? { ok: true, ts: String(args[1]), blockIds: ['Ab1'] }
  ),
  uploadFile: async (...args) => (sent.push({ call: 'uploadFile', args }), { ok: true, fileId: 'F0EXAMPLE' }),
  authTest: async () => (sent.push({ call: 'authTest', args: [] }), { ok: false, error: 'unused' }),
  conversationInfo: async (...args) => (sent.push({ call: 'conversationInfo', args }), { ok: false, error: 'unused' }),
  conversationMembers: async (...args) => (
    sent.push({ call: 'conversationMembers', args }),
    { ok: false, error: 'unused' }
  ),
  shareFiles: async (...args) => (sent.push({ call: 'shareFiles', args }), { ok: false, error: 'unused' }),
};
const fakeApiFor = vi.fn(async (_agent: string) => fakeSlack);

function config(cfg: Record<string, unknown>): void {
  fs.mkdirSync(`${TEST_DIR}/groups/agent`, { recursive: true });
  fs.writeFileSync(`${TEST_DIR}/groups/agent/container.json`, JSON.stringify(cfg));
}

function deliveredAt(sessionId: string, requestId: string): string | undefined {
  const db = openInboundDb(inboundDbPath('ag-1', sessionId));
  try {
    return (
      db.prepare('SELECT delivered_at FROM delivered WHERE message_out_id = ?').get(requestId) as
        | { delivered_at?: string }
        | undefined
    )?.delivered_at;
  } finally {
    db.close();
  }
}

function result(sessionId: string, requestId: string): unknown {
  const db = openInboundDb(inboundDbPath('ag-1', sessionId));
  try {
    return (
      db.prepare('SELECT status, platform_message_id, error FROM delivered WHERE message_out_id = ?').get(requestId) ??
      null
    );
  } finally {
    db.close();
  }
}

function toldAgent(sessionId: string): string[] {
  const db = openInboundDb(inboundDbPath('ag-1', sessionId));
  try {
    return (db.prepare("SELECT content FROM messages_in WHERE kind = 'chat'").all() as Array<{ content: string }>).map(
      (r) => (JSON.parse(r.content) as { text: string }).text,
    );
  } finally {
    db.close();
  }
}

let seq = 0;
async function request(sessionId: string, content: Record<string, unknown>): Promise<void> {
  const db = openOutboundDbWritable(outboundDbPath('ag-1', sessionId));
  try {
    db.prepare("INSERT INTO messages_out (id, seq, timestamp, kind, content) VALUES (?, ?, ?, 'system', ?)").run(
      content.requestId,
      ++seq * 2 + 1,
      now(),
      JSON.stringify({ action: 'request_post_as_owner', ...content }),
    );
  } finally {
    db.close();
  }
  // Through the real delivery loop, which acks a row unless the action owns it.
  await deliverSessionMessages((await getSession(sessionId))!);
}

async function click(
  requestId: string,
  userId: string,
  value: 'approve' | 'reject' | 'reject_with_reason' = 'approve',
): Promise<void> {
  const card = await getPendingApprovalByRequestId(requestId);
  expect(card).toBeDefined();
  await handleApprovalsResponse({
    questionId: card!.approval_id,
    value,
    userId,
    channelType: 'slack-example-labs',
    platformId: 'slack:C123',
    threadId: THREAD,
    messageId: 'pm-1',
  });
}

function archived(role: 'user' | 'assistant', text: string, second: number, senderId: string | null = null): void {
  archiveMessage(
    {
      id: `arch-${++seq}`,
      agentGroupId: 'ag-1',
      messagingGroupId: 'mg-1',
      channelType: 'slack-example-labs',
      channelName: '#support',
      platformId: 'slack:C123',
      threadId: THREAD,
      role,
      senderId: role === 'user' ? senderId : 'ag-1',
      senderName: role === 'user' ? senderId : 'assistant',
      senderIsBot: role === 'user' ? false : undefined,
      text,
      sentAt: new Date(Date.UTC(2026, 0, 1, 12, 0, second)).toISOString(),
    },
    { workgroupId: null },
  );
}

function cardsPosted(): Array<{ title: string; question: string }> {
  return mocks.deliver.mock.calls.map((c) => JSON.parse(c[4] as string) as { title: string; question: string });
}

beforeEach(async () => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  await initMigratedTestDb();
  __resetArchiveConnectionForTest();
  sent = [];
  reads = [];
  readAnswer = null;
  fakeApiFor.mockClear();
  _setSlackOwnerApiForTest(fakeApiFor);
  mocks.deliver.mockReset();
  mocks.failRecordingOnce = null;
  mocks.deliver.mockResolvedValue('pm-1');
  setDeliveryAdapter({ deliver: mocks.deliver });
  await getDb().run('INSERT INTO workgroups (id, created_at) VALUES (?, ?)', 'example-labs', now());
  await createAgentGroup({
    id: 'ag-1',
    name: 'Agent',
    folder: 'agent',
    agent_provider: null,
    created_at: now(),
    workgroup_id: 'example-labs',
  });
  await createMessagingGroup({
    id: 'mg-1',
    channel_type: 'slack-example-labs',
    platform_id: 'slack:C123',
    instance: 'slack-example-labs',
    name: '#support',
    is_group: 1,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
  const base = { agent_group_id: 'ag-1', agent_provider: null, status: 'active', container_status: 'running' } as const;
  await createSession({
    ...base,
    id: 'sess-1',
    messaging_group_id: 'mg-1',
    thread_id: THREAD,
    last_active: now(),
    created_at: now(),
  });
  initSessionFolder('ag-1', 'sess-1');
  await createSession({
    ...base,
    id: 'sess-bg',
    messaging_group_id: null,
    thread_id: `system:tasks:dispatch-${'b'.repeat(64)}`,
    last_active: now(),
    created_at: now(),
  });
  initSessionFolder('ag-1', 'sess-bg');
  const bg = openInboundDb(inboundDbPath('ag-1', 'sess-bg'));
  try {
    bg.prepare(
      `INSERT INTO messages_in (id, seq, timestamp, status, tries, kind, content) VALUES ('task-1', 2, ?, 'completed', 0, 'task', ?)`,
    ).run(now(), JSON.stringify({ prompt: 'Draft the weekly reply to the vendor.', originSessionId: 'sess-1' }));
  } finally {
    bg.close();
  }
  for (const [id, role] of [
    ['slack-example-labs:owner', 'owner'],
    ['slack-example-labs:admin', 'admin'],
    ['slack-example-labs:member', null],
  ] as const) {
    await upsertUser({ id, kind: 'slack', display_name: id, created_at: now() });
    if (role) {
      await grantRole({
        user_id: id,
        role,
        agent_group_id: role === 'admin' ? 'ag-1' : null,
        granted_by: null,
        granted_at: now(),
      });
    }
  }
  await createMessagingGroup({
    id: 'mg-dm-owner',
    channel_type: 'slack-example-labs',
    platform_id: 'slack:D0OWNER',
    name: 'owner',
    is_group: 0,
    unknown_sender_policy: 'strict',
    created_at: now(),
  });
  await upsertUserDm({
    user_id: 'slack-example-labs:owner',
    channel_type: 'slack-example-labs',
    messaging_group_id: 'mg-dm-owner',
    resolved_at: now(),
  });
  config({
    post_as_owner: true,
    sends_as_user_id: 'slack-example-labs:owner',
    slack_user_token: { also_allowed_in: ['mg-1'] },
  });
});

afterEach(async () => {
  _setSlackOwnerApiForTest(null);
  __resetArchiveConnectionForTest();
  await closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('a post the owner already said "send" to', () => {
  it('still takes a card: a send word never stands in for it', async () => {
    archived('assistant', TEXT, 1);
    archived('user', 'send', 2, 'slack-example-labs:owner');
    await request('sess-1', { requestId: 'req-send', op: 'post', channel: 'C0EXAMPLE9', text: TEXT });

    expect(sent).toEqual([]);
    expect(cardsPosted()).toHaveLength(1);
    expect(result('sess-1', 'req-send')).toMatchObject({ status: 'pending' });
  });
});

describe('the identity that posts', () => {
  it("posts through the workspace's reserved agent, never the group's own identity", async () => {
    await request('sess-1', { requestId: 'req-who', op: 'post', channel: 'C0EXAMPLE9', text: TEXT });
    await click('req-who', 'slack-example-labs:owner');

    expect(fakeApiFor.mock.calls).toEqual([['approved-run-slack-owner-example-labs']]);
    expect(sent).toHaveLength(1);
  });

  it.each([
    ['an underscore', 'example_labs'],
    ['an uppercase letter', 'example-Labs'],
    ['over 51 characters', 'x'.repeat(52)],
  ])('a workgroup id with %s is refused before a card, and nothing posts', async (_why, id) => {
    await getDb().run('INSERT INTO workgroups (id, created_at) VALUES (?, ?)', id, new Date().toISOString());
    await getDb().run('UPDATE agent_groups SET workgroup_id = ? WHERE id = ?', id, 'ag-1');
    await request('sess-1', { requestId: 'req-wgid', op: 'post', channel: 'C0EXAMPLE9', text: TEXT });

    expect(mocks.deliver).not.toHaveBeenCalled();
    expect(fakeApiFor).not.toHaveBeenCalled();
    expect(result('sess-1', 'req-wgid')).toMatchObject({
      status: 'failed',
      error: expect.stringMatching(/lowercase letters, digits and hyphens, at most 51/),
    });
  });

  it('a group outside any workgroup is refused before a card', async () => {
    await getDb().run('UPDATE agent_groups SET workgroup_id = NULL WHERE id = ?', 'ag-1');
    await request('sess-1', { requestId: 'req-nowg', op: 'post', channel: 'C0EXAMPLE9', text: TEXT });

    expect(mocks.deliver).not.toHaveBeenCalled();
    expect(result('sess-1', 'req-nowg')).toMatchObject({
      status: 'failed',
      error: expect.stringMatching(/workgroup/),
    });
  });
});

describe('a post with no send', () => {
  it('shows exactly one card with the exact text, and posts that text on an admin approval only', async () => {
    await request('sess-1', {
      requestId: 'req-card',
      op: 'post',
      channel: 'C0EXAMPLE9',
      threadTs: '1790000000.000001',
      text: TEXT,
    });

    const cards = cardsPosted();
    expect(cards).toHaveLength(1);
    expect(cards[0].question).toContain('```\n' + TEXT + '\n```');
    expect(cards[0].question).toContain('<#C0EXAMPLE9>, in the thread of 1790000000.000001');
    expect(sent).toEqual([]);

    await click('req-card', 'slack-example-labs:member');
    expect(sent).toEqual([]);
    await click('req-card', 'slack-example-labs:admin');
    expect(sent).toEqual([{ call: 'postMessage', args: ['C0EXAMPLE9', TEXT, '1790000000.000001'] }]);
    expect(result('sess-1', 'req-card')).toMatchObject({
      status: 'delivered',
      platform_message_id: '1790000000.000100',
    });
  });

  it('a thread reply also sent to the channel says so on the card, and the approval sends it so', async () => {
    await request('sess-1', {
      requestId: 'req-broadcast',
      op: 'post',
      channel: 'C0EXAMPLE9',
      threadTs: '1790000000.000001',
      replyBroadcast: true,
      text: TEXT,
    });

    expect(cardsPosted()[0].question).toContain(
      'Post to <#C0EXAMPLE9>, in the thread of 1790000000.000001, and also send it to <#C0EXAMPLE9> (this may notify its members), exactly:',
    );
    await click('req-broadcast', 'slack-example-labs:owner');
    expect(sent).toEqual([
      {
        call: 'postMessage',
        args: ['C0EXAMPLE9', TEXT, '1790000000.000001', undefined, { replyBroadcast: true }],
      },
    ]);
  });

  it.each([
    ['adds the flag to an ordinary reply', false, true],
    ['drops the flag from a broadcast reply', true, false],
  ])('an approval does not cover a replay that %s', async (_label, approved, replayed) => {
    await request('sess-1', {
      requestId: 'req-swap-flag',
      op: 'post',
      channel: 'C0EXAMPLE9',
      threadTs: '1790000000.000001',
      text: TEXT,
      ...(approved ? { replyBroadcast: true } : {}),
    });
    const grant = (await getPendingApprovalByRequestId('req-swap-flag'))!;
    const held = JSON.parse(grant.payload) as Record<string, unknown>;
    const action = listGuardedActions().find((a) => a.action === 'post_as_owner.execute')!;
    const actor = { kind: 'agent', agentGroupId: 'ag-1', sessionId: 'sess-1' } as const;
    const { replyBroadcast: _flag, ...without } = held;
    const swapped = replayed ? { ...without, replyBroadcast: true } : without;

    const decide = (payload: Record<string, unknown>) =>
      withCentralSync(() => guard(action, { actor, payload, grant }).effect, 'post-as-owner replay test');
    expect(await decide(held)).toBe('allow');
    expect(await decide(swapped)).toBe('deny');
  });

  it('an ordinary thread reply holds no broadcast flag, so a card held before the flag existed still covers it', async () => {
    await request('sess-1', {
      requestId: 'req-plain-reply',
      op: 'post',
      channel: 'C0EXAMPLE9',
      threadTs: '1790000000.000001',
      text: TEXT,
    });

    const held = JSON.parse((await getPendingApprovalByRequestId('req-plain-reply'))!.payload) as Record<
      string,
      unknown
    >;
    expect(held).not.toHaveProperty('replyBroadcast');
    await click('req-plain-reply', 'slack-example-labs:owner');
    expect(sent).toEqual([{ call: 'postMessage', args: ['C0EXAMPLE9', TEXT, '1790000000.000001'] }]);
  });

  it.each([
    ['without a thread', { op: 'post' }, /reply_broadcast needs thread_ts/],
    ['on an edit', { op: 'update', ts: '1790000000.000222' }, /only for a new thread reply/],
    ['on an upload', { op: 'upload', file: 'notes.txt', threadTs: '1790000000.000001' }, /only for a new thread reply/],
    [
      'as anything but true or false',
      { op: 'post', threadTs: '1790000000.000001', replyBroadcast: 'yes' },
      /reply_broadcast must be true or false/,
    ],
  ])('also sending to the channel is refused %s, before a card', async (_label, extra, why) => {
    await request('sess-1', {
      requestId: 'req-broadcast-refused',
      channel: 'C0EXAMPLE9',
      replyBroadcast: true,
      text: TEXT,
      ...extra,
    });

    expect(mocks.deliver).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
    expect(result('sess-1', 'req-broadcast-refused')).toMatchObject({
      status: 'failed',
      error: expect.stringMatching(why),
    });
  });

  it.each([
    ['post', {}, 'postMessage', (text: string) => ['C0EXAMPLE9', text, undefined]],
    [
      'update',
      { ts: '1790000000.000222' },
      'updateMessage',
      (text: string) => ['C0EXAMPLE9', '1790000000.000222', text],
    ],
  ] as const)('a %s shows and sends the same scrubbed text', async (op, extra, call, args) => {
    const requestId = `req-scrub-${op}`;
    await request('sess-1', {
      requestId,
      op,
      channel: 'C0EXAMPLE9',
      text: 'Seat login, password: ToyOnly77 ok',
      ...extra,
    });

    expect(cardsPosted()[0].question).toContain('Seat login, password: [redacted] ok');
    expect(cardsPosted()[0].question).not.toContain('ToyOnly77');
    await click(requestId, 'slack-example-labs:owner');
    expect(sent).toEqual([{ call, args: args('Seat login, password: [redacted] ok') }]);
  });

  it('an edit shows and sends the exact new text for that message', async () => {
    await request('sess-1', {
      requestId: 'req-edit',
      op: 'update',
      channel: 'C0EXAMPLE9',
      ts: '1790000000.000222',
      text: TEXT,
    });

    expect(cardsPosted()[0].question).toContain(
      'Edit your message 1790000000.000222 in <#C0EXAMPLE9> to exactly:\n\n```\n' + TEXT,
    );
    await click('req-edit', 'slack-example-labs:owner');
    expect(sent).toEqual([{ call: 'updateMessage', args: ['C0EXAMPLE9', '1790000000.000222', TEXT] }]);
    expect(reads).toEqual([['C0EXAMPLE9', '1790000000.000222']]);
  });

  it('an edit with a token that cannot read the conversation goes through as before: no relay can be there', async () => {
    readAnswer = { ok: false, error: 'missing_scope' };
    await request('sess-1', {
      requestId: 'req-edit-writeonly',
      op: 'update',
      channel: 'C0EXAMPLE9',
      ts: '1790000000.000222',
      text: TEXT,
    });
    await click('req-edit-writeonly', 'slack-example-labs:owner');

    expect(reads).toEqual([['C0EXAMPLE9', '1790000000.000222']]);
    expect(sent).toEqual([{ call: 'updateMessage', args: ['C0EXAMPLE9', '1790000000.000222', TEXT] }]);
    expect(result('sess-1', 'req-edit-writeonly')).toMatchObject({ status: 'delivered' });
  });

  it('an edit of a recorded relay is refused before any read, as in a channel made private since it was posted', async () => {
    await recordHostOwnerRelay('approved-run-slack-owner-example-labs', 'C0EXAMPLE9', '1790000000.000222');
    readAnswer = { ok: false, error: 'missing_scope' };
    await request('sess-1', {
      requestId: 'req-edit-recorded',
      op: 'update',
      channel: 'C0EXAMPLE9',
      ts: '1790000000.000222',
      text: TEXT,
    });
    await click('req-edit-recorded', 'slack-example-labs:owner');

    expect(reads).toEqual([]);
    expect(sent).toEqual([]);
    expect(result('sess-1', 'req-edit-recorded')).toMatchObject({
      status: 'failed',
      error: expect.stringMatching(
        /a relay the host posted, which is never edited in the owner name; nothing was sent/,
      ),
    });
  });

  it('an edit is refused when the relay record cannot be read', async () => {
    await getDb().run('DROP TABLE host_owner_relays');
    await request('sess-1', {
      requestId: 'req-edit-norecord',
      op: 'update',
      channel: 'C0EXAMPLE9',
      ts: '1790000000.000222',
      text: TEXT,
    });
    await click('req-edit-norecord', 'slack-example-labs:owner');

    expect(reads).toEqual([]);
    expect(sent).toEqual([]);
    expect(result('sess-1', 'req-edit-norecord')).toMatchObject({
      status: 'failed',
      error: expect.stringMatching(/relay record could not be read .*; nothing was sent/),
    });
  });

  it.each([
    [
      'is a relay the host posted',
      { ok: true, ts: '1790000000.000222', blockIds: ['nanoclaw-host-relay-n1-0'] },
      /a relay the host posted, which is never edited in the owner name; nothing was sent/,
    ],
    [
      'cannot be read',
      { ok: false, error: 'message_not_found' },
      /could not be read to rule out a host relay \(message_not_found\); nothing was sent/,
    ],
  ])('an edit of a message that %s is refused, and nothing is sent', async (_why, answer, why) => {
    readAnswer = answer;
    const requestId = answer.ok ? 'req-edit-relay' : 'req-edit-unread';
    await request('sess-1', {
      requestId,
      op: 'update',
      channel: 'C0EXAMPLE9',
      ts: '1790000000.000222',
      text: TEXT,
    });
    await click(requestId, 'slack-example-labs:owner');

    expect(reads).toEqual([['C0EXAMPLE9', '1790000000.000222']]);
    expect(sent).toEqual([]);
    expect(result('sess-1', requestId)).toMatchObject({ status: 'failed', error: expect.stringMatching(why) });
  });

  it('an edit that names a thread is refused, so no card shows a thread the edit never checks', async () => {
    await request('sess-1', {
      requestId: 'req-edit-thread',
      op: 'update',
      channel: 'C0EXAMPLE9',
      ts: '1790000000.000222',
      threadTs: '1790000000.000001',
      text: TEXT,
    });

    expect(mocks.deliver).not.toHaveBeenCalled();
    expect(result('sess-1', 'req-edit-thread')).toMatchObject({
      status: 'failed',
      error: expect.stringMatching(/edit takes no thread_ts/),
    });
  });

  it('the card shows an emoji placeholder as written, after the chat library renders it', async () => {
    const text = 'Use {{emoji:heart}} in the template, and ``` for code.';
    await request('sess-1', { requestId: 'req-emoji', op: 'post', channel: 'C0EXAMPLE9', text });

    const rendered = convertEmojiPlaceholders(cardsPosted()[0].question, 'slack').replace(/\u200b/g, '');
    expect(rendered).toContain('```\n' + text + '\n```');
    await click('req-emoji', 'slack-example-labs:owner');
    expect(sent).toEqual([{ call: 'postMessage', args: ['C0EXAMPLE9', text, undefined] }]);
  });

  it('a card whose pending mark fails is not posted again on the retry, and its approval sends once', async () => {
    mocks.failRecordingOnce = 'req-pend';
    await request('sess-1', { requestId: 'req-pend', op: 'post', channel: 'C0EXAMPLE9', text: TEXT });
    await deliverSessionMessages((await getSession('sess-1'))!);

    expect(cardsPosted()).toHaveLength(1);
    expect(result('sess-1', 'req-pend')).toMatchObject({ status: 'pending' });
    await click('req-pend', 'slack-example-labs:owner');
    expect(sent).toHaveLength(1);
  });

  it('an approved post whose result fails to record still tells the agent it posted', async () => {
    await request('sess-1', { requestId: 'req-replay-ack', op: 'post', channel: 'C0EXAMPLE9', text: TEXT });
    mocks.failRecordingOnce = 'req-replay-ack';
    await click('req-replay-ack', 'slack-example-labs:owner');

    expect(sent).toHaveLength(1);
    expect(toldAgent('sess-1')).toEqual([expect.stringMatching(/^Approved and posted \(ts 1790000000\.000100\)/)]);
  });

  it('a reject sends nothing and tells the waiting tool', async () => {
    await request('sess-1', { requestId: 'req-no', op: 'post', channel: 'C0EXAMPLE9', text: TEXT });
    await click('req-no', 'slack-example-labs:owner', 'reject');

    expect(sent).toEqual([]);
    expect(result('sess-1', 'req-no')).toMatchObject({
      status: 'failed',
      error: 'Declined on the card; nothing was sent.',
    });
  });

  it('an approval three hours after the request still sends', async () => {
    await request('sess-1', { requestId: 'req-late', op: 'post', channel: 'C0EXAMPLE9', text: TEXT });
    await getDb().run(
      'UPDATE pending_approvals SET created_at = ? WHERE request_id = ?',
      new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
      'req-late',
    );
    await click('req-late', 'slack-example-labs:owner');

    expect(sent.map((s) => s.call)).toEqual(['postMessage']);
  });

  it('a card records its own one-hour deadline when it is posted', async () => {
    const before = Date.now();
    await request('sess-1', { requestId: 'req-dated', op: 'post', channel: 'C0EXAMPLE9', text: TEXT });
    const row = await getDb().get<{ expires_at: string | null }>(
      'SELECT expires_at FROM pending_approvals WHERE request_id = ?',
      'req-dated',
    );
    expect(Date.parse(row!.expires_at!) - before).toBeGreaterThanOrEqual(60 * 60 * 1000);
    expect(Date.parse(row!.expires_at!) - Date.now()).toBeLessThanOrEqual(60 * 60 * 1000);
  });

  it('a card posted before cards carried a deadline keeps the hour it promised', async () => {
    await request('sess-1', { requestId: 'req-undated', op: 'post', channel: 'C0EXAMPLE9', text: TEXT });
    await getDb().run(
      'UPDATE pending_approvals SET created_at = ?, expires_at = NULL WHERE request_id = ?',
      new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
      'req-undated',
    );
    await click('req-undated', 'slack-example-labs:owner');

    expect(sent).toEqual([]);
  });

  it('an approval after the card’s stored deadline sends nothing, however recently the card was posted', async () => {
    await request('sess-1', { requestId: 'req-old', op: 'post', channel: 'C0EXAMPLE9', text: TEXT });
    await getDb().run(
      'UPDATE pending_approvals SET expires_at = ? WHERE request_id = ?',
      new Date(Date.now() - 60 * 1000).toISOString(),
      'req-old',
    );
    await click('req-old', 'slack-example-labs:owner');

    expect(sent).toEqual([]);
    expect(result('sess-1', 'req-old')).toMatchObject({ status: 'failed' });
  });

  it('the sweep closes an expired card once: the agent hears the timeout, the card says so, and a late click claims nothing', async () => {
    await request('sess-1', { requestId: 'req-lapsed', op: 'post', channel: 'C0EXAMPLE9', text: TEXT });
    await getDb().run(
      'UPDATE pending_approvals SET expires_at = ? WHERE request_id = ?',
      new Date(Date.now() - 60 * 1000).toISOString(),
      'req-lapsed',
    );
    const card = await getPendingApprovalByRequestId('req-lapsed');
    mocks.deliver.mockClear();

    expect(await expireOverduePostCards()).toBe(1);
    expect(await expireOverduePostCards()).toBe(0);

    expect(result('sess-1', 'req-lapsed')).toMatchObject({
      status: 'failed',
      error: expect.stringMatching(/^No answer within/),
    });
    expect(toldAgent('sess-1').filter((t) => t.includes('got no answer'))).toHaveLength(1);
    const edits = mocks.deliver.mock.calls
      .map((c) => JSON.parse(c[4] as string) as { operation?: string; text?: string })
      .filter((c) => c.operation === 'edit');
    expect(edits.some((e) => e.text?.includes('No answer within'))).toBe(true);
    await handleApprovalsResponse({
      questionId: card!.approval_id,
      value: 'reject',
      userId: 'slack-example-labs:owner',
      channelType: 'slack-example-labs',
      platformId: 'slack:C123',
      threadId: THREAD,
      messageId: 'pm-1',
    });
    expect(toldAgent('sess-1').filter((t) => t.includes('was declined'))).toEqual([]);
  });

  it('a card edit that fails keeps the expired card, and the next sweep closes it without telling the agent twice', async () => {
    await request('sess-1', { requestId: 'req-edit-fails', op: 'post', channel: 'C0EXAMPLE9', text: TEXT });
    await getDb().run(
      'UPDATE pending_approvals SET expires_at = ? WHERE request_id = ?',
      new Date(Date.now() - 60 * 1000).toISOString(),
      'req-edit-fails',
    );
    const fallback = mocks.deliver.getMockImplementation();
    mocks.deliver.mockImplementation(async (...args: unknown[]) => {
      if ((JSON.parse(args[4] as string) as { operation?: string }).operation === 'edit')
        throw new Error('rate limited');
      return fallback ? fallback(...(args as Parameters<typeof fallback>)) : 'pm-1';
    });
    expect(await expireOverduePostCards()).toBe(0);
    expect(
      (
        await getDb().get<{ status: string }>(
          'SELECT status FROM pending_approvals WHERE request_id = ?',
          'req-edit-fails',
        )
      )?.status,
    ).toBe('expired');

    mocks.deliver.mockImplementation(fallback ?? (async () => 'pm-1'));
    expect(await expireOverduePostCards()).toBe(1);
    expect(
      await getDb().get('SELECT status FROM pending_approvals WHERE request_id = ?', 'req-edit-fails'),
    ).toBeUndefined();
    expect(toldAgent('sess-1').filter((t) => t.includes('got no answer'))).toHaveLength(1);
  });

  it('keeps the row when the agent could not be told, though the card closed, and tells it on the next sweep', async () => {
    await request('sess-1', { requestId: 'req-untold', op: 'post', channel: 'C0EXAMPLE9', text: TEXT });
    await getDb().run(
      'UPDATE pending_approvals SET expires_at = ? WHERE request_id = ?',
      new Date(Date.now() - 60 * 1000).toISOString(),
      'req-untold',
    );
    const primitive = await import('../approvals/primitive.js');
    const spy = vi.spyOn(primitive, 'notifyAgent').mockRejectedValueOnce(new Error('mailbox busy'));
    try {
      expect(await expireOverduePostCards()).toBe(0);
      expect(
        (
          await getDb().get<{ status: string }>(
            'SELECT status FROM pending_approvals WHERE request_id = ?',
            'req-untold',
          )
        )?.status,
      ).toBe('expired');
    } finally {
      spy.mockRestore();
    }
    expect(await expireOverduePostCards()).toBe(1);
    expect(toldAgent('sess-1').filter((t) => t.includes('got no answer') && t.includes('req-untold'))).toHaveLength(1);
  });

  it('does not settle again when only the card edit is retried', async () => {
    await request('sess-1', { requestId: 'req-settled-once', op: 'post', channel: 'C0EXAMPLE9', text: TEXT });
    await getDb().run(
      'UPDATE pending_approvals SET expires_at = ? WHERE request_id = ?',
      new Date(Date.now() - 60 * 1000).toISOString(),
      'req-settled-once',
    );
    const fallback = mocks.deliver.getMockImplementation();
    mocks.deliver.mockImplementation(async (...args: unknown[]) => {
      if ((JSON.parse(args[4] as string) as { operation?: string }).operation === 'edit')
        throw new Error('rate limited');
      return fallback ? fallback(...(args as Parameters<typeof fallback>)) : 'pm-1';
    });
    expect(await expireOverduePostCards()).toBe(0);
    const first = deliveredAt('sess-1', 'req-settled-once');
    mocks.deliver.mockImplementation(fallback ?? (async () => 'pm-1'));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await expireOverduePostCards()).toBe(1);
    expect(deliveredAt('sess-1', 'req-settled-once')).toBe(first);
  });

  it('closes the card though the request could not be settled, and settles and tells on the next sweep', async () => {
    await request('sess-1', { requestId: 'req-unsettled', op: 'post', channel: 'C0EXAMPLE9', text: TEXT });
    await getDb().run(
      'UPDATE pending_approvals SET expires_at = ? WHERE request_id = ?',
      new Date(Date.now() - 60 * 1000).toISOString(),
      'req-unsettled',
    );
    mocks.deliver.mockClear();
    mocks.failRecordingOnce = 'req-unsettled';
    expect(await expireOverduePostCards()).toBe(0);
    const edits = mocks.deliver.mock.calls
      .map((c) => JSON.parse(c[4] as string) as { operation?: string; text?: string })
      .filter((c) => c.operation === 'edit');
    expect(edits.some((e) => e.text?.includes('No answer within'))).toBe(true);
    expect(toldAgent('sess-1').filter((t) => t.includes('req-unsettled'))).toEqual([]);

    expect(await expireOverduePostCards()).toBe(1);
    expect(result('sess-1', 'req-unsettled')).toMatchObject({ status: 'failed' });
    expect(toldAgent('sess-1').filter((t) => t.includes('req-unsettled'))).toHaveLength(1);
  });

  it('gives up a request it can never settle an hour past the deadline, its card closed', async () => {
    await request('sess-1', { requestId: 'req-never-settles', op: 'post', channel: 'C0EXAMPLE9', text: TEXT });
    await getDb().run(
      'UPDATE pending_approvals SET expires_at = ? WHERE request_id = ?',
      new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
      'req-never-settles',
    );
    mocks.failRecordingAlways = 'req-never-settles';
    try {
      expect(await expireOverduePostCards()).toBe(1);
    } finally {
      mocks.failRecordingAlways = null;
    }
    expect(
      await getDb().get('SELECT status FROM pending_approvals WHERE request_id = ?', 'req-never-settles'),
    ).toBeUndefined();
  });

  it('does not tell the agent twice when a stopped host had already told it', async () => {
    await request('sess-1', { requestId: 'req-told-before', op: 'post', channel: 'C0EXAMPLE9', text: TEXT });
    await getDb().run(
      'UPDATE pending_approvals SET expires_at = ? WHERE request_id = ?',
      new Date(Date.now() - 60 * 1000).toISOString(),
      'req-told-before',
    );
    const card = await getPendingApprovalByRequestId('req-told-before');
    const primitive = await import('../approvals/primitive.js');
    await primitive.notifyAgent((await getSession('sess-1'))!, 'req-told-before: told before the stop', {
      id: `post-timeout-${card!.approval_id}`,
    });
    expect(await expireOverduePostCards()).toBe(1);
    expect(toldAgent('sess-1').filter((t) => t.includes('req-told-before'))).toHaveLength(1);
  });

  it('closes a card whose message id was saved after the sweep last read the row', async () => {
    await request('sess-1', { requestId: 'req-late-id', op: 'post', channel: 'C0EXAMPLE9', text: TEXT });
    await getDb().run(
      'UPDATE pending_approvals SET expires_at = ? WHERE request_id = ?',
      new Date(Date.now() - 60 * 1000).toISOString(),
      'req-late-id',
    );
    const card = await getPendingApprovalByRequestId('req-late-id');
    await getDb().run(
      'UPDATE pending_approvals SET platform_message_id = NULL WHERE approval_id = ?',
      card!.approval_id,
    );
    const primitive = await import('../approvals/primitive.js');
    const sessions = await import('../../db/sessions.js');
    const real = primitive.editApprovalCard;
    const spy = vi.spyOn(primitive, 'editApprovalCard').mockImplementationOnce(async (...args) => {
      const edited = await real(...args);
      // The poster saves the id it got back while the sweep is between its read and its delete.
      expect(await sessions.updatePendingApprovalMessageId(card!.approval_id, 'pm-late')).toBe(true);
      return edited;
    });
    mocks.deliver.mockClear();
    try {
      expect(await expireOverduePostCards()).toBe(0);
    } finally {
      spy.mockRestore();
    }
    expect(await expireOverduePostCards()).toBe(1);
    const edited = mocks.deliver.mock.calls
      .map((c) => JSON.parse(c[4] as string) as { operation?: string; messageId?: string })
      .filter((c) => c.operation === 'edit')
      .map((c) => c.messageId);
    expect(edited).toContain('pm-late');
  });

  it('a card the platform no longer has counts as closed, so the sweep finishes it at once', async () => {
    await request('sess-1', { requestId: 'req-gone', op: 'post', channel: 'C0EXAMPLE9', text: TEXT });
    await getDb().run(
      'UPDATE pending_approvals SET expires_at = ? WHERE request_id = ?',
      new Date(Date.now() - 60 * 1000).toISOString(),
      'req-gone',
    );
    const fallback = mocks.deliver.getMockImplementation();
    mocks.deliver.mockImplementation(async (...args: unknown[]) => {
      if ((JSON.parse(args[4] as string) as { operation?: string }).operation === 'edit')
        throw Object.assign(new Error('An API error occurred: message_not_found'), {
          data: { error: 'message_not_found' },
        });
      return fallback ? fallback(...(args as Parameters<typeof fallback>)) : 'pm-1';
    });
    try {
      expect(await expireOverduePostCards()).toBe(1);
    } finally {
      mocks.deliver.mockImplementation(fallback ?? (async () => 'pm-1'));
    }
  });

  it('a retry edits only the places that failed, not the ones already closed', async () => {
    await request('sess-1', { requestId: 'req-two-places', op: 'post', channel: 'C0EXAMPLE9', text: TEXT });
    await getDb().run(
      'UPDATE pending_approvals SET expires_at = ? WHERE request_id = ?',
      new Date(Date.now() - 60 * 1000).toISOString(),
      'req-two-places',
    );
    const card = await getPendingApprovalByRequestId('req-two-places');
    await getDb().run(
      'UPDATE pending_approvals SET card_copies = ? WHERE approval_id = ?',
      JSON.stringify([
        {
          channel_type: 'slack-example-labs',
          platform_id: 'slack:D0COPY',
          instance: null,
          platform_message_id: 'pm-copy',
        },
      ]),
      card!.approval_id,
    );
    const fallback = mocks.deliver.getMockImplementation();
    const editsOf = () =>
      mocks.deliver.mock.calls
        .map((c) => JSON.parse(c[4] as string) as { operation?: string; messageId?: string })
        .filter((c) => c.operation === 'edit')
        .map((c) => c.messageId);
    mocks.deliver.mockImplementation(async (...args: unknown[]) => {
      const body = JSON.parse(args[4] as string) as { operation?: string; messageId?: string };
      if (body.operation === 'edit' && body.messageId === 'pm-copy') throw new Error('rate limited');
      return fallback ? fallback(...(args as Parameters<typeof fallback>)) : 'pm-1';
    });
    mocks.deliver.mockClear();
    try {
      expect(await expireOverduePostCards()).toBe(0);
    } finally {
      mocks.deliver.mockImplementation(fallback ?? (async () => 'pm-1'));
    }
    const first = editsOf();
    expect(first).toEqual(expect.arrayContaining(['pm-copy']));
    mocks.deliver.mockClear();
    expect(await expireOverduePostCards()).toBe(1);
    expect(editsOf()).toEqual(['pm-copy']);
  });

  it('a request already answered as timed out keeps its time when the agent is told on a later sweep', async () => {
    await request('sess-1', { requestId: 'req-ack-kept', op: 'post', channel: 'C0EXAMPLE9', text: TEXT });
    await getDb().run(
      'UPDATE pending_approvals SET expires_at = ? WHERE request_id = ?',
      new Date(Date.now() - 60 * 1000).toISOString(),
      'req-ack-kept',
    );
    const primitive = await import('../approvals/primitive.js');
    const spy = vi.spyOn(primitive, 'notifyAgent').mockRejectedValueOnce(new Error('mailbox busy'));
    try {
      expect(await expireOverduePostCards()).toBe(0);
    } finally {
      spy.mockRestore();
    }
    const first = deliveredAt('sess-1', 'req-ack-kept');
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await expireOverduePostCards()).toBe(1);
    expect(deliveredAt('sess-1', 'req-ack-kept')).toBe(first);
  });

  it('gives up a card edit the platform keeps refusing an hour past the deadline, and drops the row', async () => {
    await request('sess-1', { requestId: 'req-edit-never', op: 'post', channel: 'C0EXAMPLE9', text: TEXT });
    await getDb().run(
      'UPDATE pending_approvals SET expires_at = ? WHERE request_id = ?',
      new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
      'req-edit-never',
    );
    const fallback = mocks.deliver.getMockImplementation();
    mocks.deliver.mockImplementation(async (...args: unknown[]) => {
      if ((JSON.parse(args[4] as string) as { operation?: string }).operation === 'edit')
        throw new Error('cant_update_message');
      return fallback ? fallback(...(args as Parameters<typeof fallback>)) : 'pm-1';
    });
    try {
      expect(await expireOverduePostCards()).toBe(1);
      expect(
        await getDb().get('SELECT status FROM pending_approvals WHERE request_id = ?', 'req-edit-never'),
      ).toBeUndefined();
    } finally {
      mocks.deliver.mockImplementation(fallback ?? (async () => 'pm-1'));
    }
  });

  it.each([
    ['before', 60 * 1000, 'awaiting_reason'],
    ['after', -1000, 'pending'],
  ])(
    'a Reject with reason %s the stored deadline: only a live card is held for a reason',
    async (_when, offsetMs, status) => {
      const requestId = `req-reason-${offsetMs}`;
      await request('sess-1', { requestId, op: 'post', channel: 'C0EXAMPLE9', text: TEXT });
      await getDb().run(
        'UPDATE pending_approvals SET expires_at = ? WHERE request_id = ?',
        new Date(Date.now() + offsetMs).toISOString(),
        requestId,
      );
      await click(requestId, 'slack-example-labs:owner', 'reject_with_reason');
      const row = await getDb().get<{ status: string }>(
        'SELECT status FROM pending_approvals WHERE request_id = ?',
        requestId,
      );
      expect(row?.status).toBe(status);
    },
  );
});

describe('a send Slack does not complete', () => {
  it.each([
    [
      'refuses',
      async () => ({ ok: false, error: 'channel_not_found' }),
      /Slack refused it \(channel_not_found\); nothing was sent/,
    ],
    [
      'never answers',
      async () => Promise.reject(new Error('socket hang up')),
      /may or may not have gone out; check the channel/,
    ],
  ])('when Slack %s, the agent and the card say so', async (label, postMessage, why) => {
    const id = `req-fail-${label.replace(/\W+/g, '-')}`;
    _setSlackOwnerApiForTest(async () => ({ ...fakeSlack, postMessage }));
    await request('sess-1', { requestId: id, op: 'post', channel: 'C0EXAMPLE9', text: TEXT });
    await click(id, 'slack-example-labs:owner');

    expect((result('sess-1', id) as { error: string }).error).toMatch(why);
    expect(toldAgent('sess-1').filter((t) => t.startsWith('Post as the owner failed:'))).toEqual([
      expect.stringMatching(why),
    ]);
    const cardSays = mocks.deliver.mock.calls.slice(1).map((c) => String(c[4]));
    expect(cardSays.some((c) => why.test(c))).toBe(true);
    if (why.source.startsWith('may or may not')) expect(cardSays.join()).not.toMatch(/Nothing was sent/i);
  });
});

describe('an upload', () => {
  function handOver(requestId: string, bytes: string, name = 'report.csv'): void {
    const dir = `${TEST_DIR}/v2-sessions/ag-1/sess-1/outbox/${requestId}`;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(`${dir}/${name}`, bytes);
  }

  it('refuses an approved HTML upload before calling Slack and retries the author notice', async () => {
    allowSubprocess(['python3']);
    fs.writeFileSync(`${TEST_DIR}/html-artifact-designs.json`, '{}');
    handOver('req-up-html', '<title>Plain report</title><p>Ready.</p>', 'report.html');
    await request('sess-1', {
      requestId: 'req-up-html',
      op: 'upload',
      channel: 'C0EXAMPLE9',
      file: 'report.html',
      text: TEXT,
    });
    const inbound = openInboundDb(inboundDbPath('ag-1', 'sess-1'));
    try {
      inbound.exec(`
        CREATE TRIGGER fail_artifact_notice BEFORE INSERT ON messages_in
        WHEN NEW.content LIKE '%Inline the approved%'
        BEGIN SELECT RAISE(ABORT, 'notice write failed'); END
      `);
      await click('req-up-html', 'slack-example-labs:owner');
      expect(result('sess-1', 'req-up-html')).toMatchObject({
        status: 'failed',
        error: expect.stringContaining('Inline the approved'),
      });
      expect(toldAgent('sess-1')).toEqual([]);

      inbound.exec('DROP TRIGGER fail_artifact_notice');
      await deliverSessionMessages((await getSession('sess-1'))!);
      expect(toldAgent('sess-1')).toEqual([expect.stringContaining('/app/html-artifact-foundation.css')]);
      expect(sent).toEqual([]);
    } finally {
      inbound.close();
    }
  });

  it('shows the file and comment on a card and uploads those bytes on approval', async () => {
    handOver('req-up', 'a,b\n1,2\n');
    await request('sess-1', {
      requestId: 'req-up',
      op: 'upload',
      channel: 'C0EXAMPLE9',
      file: 'report.csv',
      text: TEXT,
    });

    const q = cardsPosted()[0].question;
    expect(q).toContain('Upload `report.csv` (8 bytes, sha256 ');
    expect(q).toContain('With this comment, exactly:\n\n```\n' + TEXT);
    await click('req-up', 'slack-example-labs:owner');
    expect(sent).toEqual([
      {
        call: 'uploadFile',
        args: [
          'C0EXAMPLE9',
          { name: 'report.csv', bytes: Buffer.from('a,b\n1,2\n') },
          { threadTs: undefined, title: undefined, comment: TEXT },
        ],
      },
    ]);
  });

  it('scrubs the comment and title it shows and uploads', async () => {
    handOver('req-up-scrub', 'a,b\n1,2\n');
    await request('sess-1', {
      requestId: 'req-up-scrub',
      op: 'upload',
      channel: 'C0EXAMPLE9',
      file: 'report.csv',
      title: 'Seats, pw: Fake-9y',
      text: 'The passcode is Fake-8z',
    });

    const q = cardsPosted()[0].question;
    expect(q).toContain('titled "Seats, pw: [redacted]"');
    expect(q).toContain('With this comment, exactly:\n\n```\nThe passcode is [redacted]');
    await click('req-up-scrub', 'slack-example-labs:owner');
    expect(sent[0].args[2]).toEqual({
      threadTs: undefined,
      title: 'Seats, pw: [redacted]',
      comment: 'The passcode is [redacted]',
    });
  });

  it('shows and sends the same scrubbed file name, reading the bytes by the outbox name', async () => {
    const dir = `${TEST_DIR}/v2-sessions/ag-1/sess-1/outbox/req-up-name`;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(`${dir}/Password=ToyOnly77.7z`, 'zz');
    await request('sess-1', {
      requestId: 'req-up-name',
      op: 'upload',
      channel: 'C0EXAMPLE9',
      file: 'Password=ToyOnly77.7z',
      text: '',
    });

    expect(cardsPosted()[0].question).toContain('Upload `Password=[redacted]` (2 bytes');
    await click('req-up-name', 'slack-example-labs:owner');
    expect(sent[0].args[1]).toEqual({ name: 'Password=[redacted]', bytes: Buffer.from('zz') });
  });

  it.each([
    ['report.csv', true],
    ['Password=ToyOnly77.7z', false],
  ])(
    'an approval stored before upload names were scrubbed (%s) sends only when scrubbing leaves the name as approved',
    async (name, sends) => {
      const requestId = `req-pre-${sends ? 'same' : 'changed'}`;
      const dir = `${TEST_DIR}/v2-sessions/ag-1/sess-1/outbox/${requestId}`;
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(`${dir}/${name}`, 'zz');
      await request('sess-1', { requestId, op: 'upload', channel: 'C0EXAMPLE9', file: name, text: '' });
      // The payload as main stored it: no uploadName.
      await getDb().run(
        "UPDATE pending_approvals SET payload = json_remove(payload, '$.uploadName') WHERE request_id = ?",
        requestId,
      );
      await click(requestId, 'slack-example-labs:owner');

      expect(sent.map((s) => s.call)).toEqual(sends ? ['uploadFile'] : []);
    },
  );

  it('a file rewritten between the approval check and the upload is not uploaded', async () => {
    handOver('req-race', 'a,b\n1,2\n');
    await request('sess-1', {
      requestId: 'req-race',
      op: 'upload',
      channel: 'C0EXAMPLE9',
      file: 'report.csv',
      text: '',
    });
    _setSlackOwnerApiForTest(async (agent) => {
      handOver('req-race', 'a,b\n9,9\n');
      return fakeApiFor(agent);
    });
    await click('req-race', 'slack-example-labs:owner');

    expect(sent).toEqual([]);
    expect(result('sess-1', 'req-race')).toMatchObject({ status: 'failed' });
  });

  it('a file changed after the card is not uploaded', async () => {
    handOver('req-swap', 'a,b\n1,2\n');
    await request('sess-1', {
      requestId: 'req-swap',
      op: 'upload',
      channel: 'C0EXAMPLE9',
      file: 'report.csv',
      text: '',
    });
    handOver('req-swap', 'a,b\n9,9\n');
    await click('req-swap', 'slack-example-labs:owner');

    expect(sent).toEqual([]);
    expect(result('sess-1', 'req-swap')).toMatchObject({ status: 'failed' });
  });
});

describe('who may ask', () => {
  it("a background task's post gets its card in the owner's DM, answerable by the owner alone", async () => {
    await request('sess-bg', { requestId: 'req-bg', op: 'post', channel: 'C0EXAMPLE9', text: TEXT });

    const card = await getPendingApprovalByRequestId('req-bg');
    expect(card).toMatchObject({ platform_id: 'slack:D0OWNER', approver_user_id: 'slack-example-labs:owner' });
    expect(card!.question).toContain('Draft the weekly reply to the vendor.');
    await click('req-bg', 'slack-example-labs:admin');
    expect(sent).toEqual([]);
    await click('req-bg', 'slack-example-labs:owner');
    expect(sent).toHaveLength(1);
  });

  it("a background task's post is not approved by another owner", async () => {
    const other = 'slack-example-labs:owner-two';
    await upsertUser({ id: other, kind: 'slack', display_name: other, created_at: now() });
    await grantRole({ user_id: other, role: 'owner', agent_group_id: null, granted_by: null, granted_at: now() });
    await request('sess-bg', { requestId: 'req-bg-other', op: 'post', channel: 'C0EXAMPLE9', text: TEXT });

    await click('req-bg-other', other);

    expect(sent).toEqual([]);
    expect((await getPendingApprovalByRequestId('req-bg-other'))?.status).toBe('pending');
  });

  it.each([
    [
      'nobody is set to approve a background post',
      'sess-bg',
      { post_as_owner: true, slack_user_token: { also_allowed_in: ['mg-1'] } },
      /nobody is watching/,
    ],
    [
      'the agent is not turned on',
      'sess-1',
      { sends_as_user_id: 'slack-example-labs:owner', slack_user_token: { also_allowed_in: ['mg-1'] } },
      /not turned on/,
    ],
    [
      'the conversation is not one the owner’s token reaches',
      'sess-1',
      { post_as_owner: true, sends_as_user_id: 'slack-example-labs:owner' },
      /owner's own Slack contexts/,
    ],
  ])('refuses visibly when %s', async (_label, sessionId, cfg, why) => {
    config(cfg);
    await request(sessionId, { requestId: 'req-refused', op: 'post', channel: 'C0EXAMPLE9', text: TEXT });

    expect(sent).toEqual([]);
    expect(mocks.deliver).not.toHaveBeenCalled();
    const row = result(sessionId, 'req-refused') as { status: string; error: string };
    expect(row.status).toBe('failed');
    expect(row.error).toMatch(why);
  });
});

describe('an agent without post_as_owner', () => {
  it('names no API to post with, even where the owner token reaches this conversation', async () => {
    config({
      sends_as_user_id: 'slack-example-labs:owner',
      onecliSecrets: ['slack-user-token'],
      slack_user_token: { also_allowed_in: ['mg-1'] },
    });
    await request('sess-1', { requestId: 'req-off', op: 'post', channel: 'C0EXAMPLE9', text: TEXT });

    expect(mocks.deliver).not.toHaveBeenCalled();
    expect(result('sess-1', 'req-off')).toMatchObject({
      status: 'failed',
      error:
        "posting as the owner is not turned on for this agent: post through your workgroup's own posting route, as its Slack skill or posting notes describe; if that route fails, report its exact error",
    });
  });
});
