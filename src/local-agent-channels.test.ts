/**
 * A reserved local-agents channel is read-only: inbound there never reaches an interceptor, an auto-wire or a session,
 * and no wiring writer can wire it. The setter validates with Slack outside the central lease and refuses a channel
 * an agent could already work in. Real central DB; only what leaves the process is mocked. All identifiers are
 * synthetic.
 */
import fs from 'fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { TEST_DIR } = vi.hoisted(() => ({ TEST_DIR: uniqueTmpRoot('test-local-agent-channels') }));

vi.mock('./config.js', async () => ({ ...(await vi.importActual('./config.js')), DATA_DIR: TEST_DIR }));

vi.mock('./container-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./container-runner.js')>()),
  wakeContainer: vi.fn().mockResolvedValue(true),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

vi.mock('./message-archive.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./message-archive.js')>()),
  archiveMessage: vi.fn(),
}));

vi.mock('./modules/agent-to-agent/write-destinations.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./modules/agent-to-agent/write-destinations.js')>()),
  writeDestinations: vi.fn(),
}));

import type { InboundEvent } from './channels/adapter.js';
import { registerSlackBot } from './channels/slack-mentions.js';
import { lookup } from './cli/registry.js';
import './cli/resources/wirings.js';
import './cli/resources/local-agents.js';
import { centralTransaction } from './db/central-lease.js';
import { getDb } from './db/connection.js';
import { closeDb, createAgentGroup, createMessagingGroup, initMigratedTestDb } from './db/index.js';
import { insertLocalAgentChannel } from './db/local-agent-channels.js';
import {
  ReservedChannelWiringError,
  createMessagingGroupAgent,
  createMessagingGroupAgentInTransaction,
} from './db/messaging-groups.js';
import {
  _setLocalAgentSlackApiForTest,
  clearLocalAgentChannel,
  reserveLocalAgentChannel,
  setLocalAgentChannelLiveFor,
} from './local-agent-channels.js';
import { setWorkgroupApprovalsChannel } from './modules/approvals/approvals-channel.js';
import { log } from './log.js';
import './modules/channel-auto-wire/index.js';
import { createPendingChannelApproval } from './modules/permissions/db/pending-channel-approvals.js';
import { registerMessageInterceptor, routeInbound } from './router.js';
import type { SlackResult } from './slack-user-api.js';
import type { MessagingGroupAgent } from './types.js';

const CHANNEL = 'slack-fixture';
const SIBLING = 'slack-fixture-sibling';
const TEAM = 'T0FIXTURE';
const WG = 'acme';
const AG = 'ag-acme';
const RESERVED = 'slack:C0EXAMPLE01';
const OPEN = 'slack:C0EXAMPLE02';
const POSTER = 'approved-run-slack-status-acme';
const ENV_KEY = 'NANOCLAW_DEFAULT_AGENT_GROUP_SLACK_FIXTURE';

const now = () => new Date().toISOString();
let messageSeq = 0;

function event(platformId: string, isMention: boolean, channelType = CHANNEL): InboundEvent {
  messageSeq += 1;
  return {
    channelType,
    platformId,
    threadId: null,
    isDM: false,
    message: {
      id: `msg-${messageSeq}`,
      kind: 'chat',
      timestamp: now(),
      isMention,
      isGroup: true,
      content: JSON.stringify({ text: '@bot status?', sender: 'someone', senderId: 'U0EXAMPLE03' }),
    },
  } as unknown as InboundEvent;
}

function wiring(id: string, messagingGroupId: string): MessagingGroupAgent {
  return {
    id,
    messaging_group_id: messagingGroupId,
    agent_group_id: AG,
    engage_mode: 'mention',
    engage_pattern: null,
    sender_scope: 'all',
    ignored_message_policy: 'accumulate',
    session_mode: 'per-thread',
    priority: 0,
    default_model: null,
    default_effort: null,
    default_tone: null,
    instructions_profile: null,
    created_at: now(),
  };
}

async function room(id: string, platformId: string, channelType = CHANNEL): Promise<void> {
  await createMessagingGroup({
    id,
    channel_type: channelType,
    platform_id: platformId,
    name: id,
    is_group: 1,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
}

/** The workgroup's agent, already wired in one room of the workspace: the incumbent workspace trust inherits. */
async function seedWorkgroup(): Promise<void> {
  await getDb().run('INSERT INTO workgroups (id, created_at) VALUES (?, ?)', WG, now());
  await getDb().run('INSERT INTO workgroups (id, created_at) VALUES (?, ?)', 'other', now());
  await createAgentGroup({ id: AG, name: 'Acme agent', folder: 'acme-agent', agent_provider: null, created_at: now() });
  await getDb().run('UPDATE agent_groups SET workgroup_id = ? WHERE id = ?', WG, AG);
  await room('mg-home', 'slack:C0EXAMPLE04');
  await createMessagingGroupAgent(wiring('mga-home', 'mg-home'));
}

async function reserve(platformId = RESERVED): Promise<void> {
  await insertLocalAgentChannel({
    platform_id: platformId,
    workgroup_id: WG,
    poster: POSTER,
    team_id: TEAM,
    live: 0,
    created_at: now(),
  });
}

async function rowsFor(platformId: string) {
  const db = getDb();
  return {
    groups: (await db.all('SELECT id FROM messaging_groups WHERE platform_id = ?', platformId)).length,
    wirings: (
      await db.all(
        'SELECT mga.id FROM messaging_group_agents mga JOIN messaging_groups mg ON mg.id = mga.messaging_group_id WHERE mg.platform_id = ?',
        platformId,
      )
    ).length,
    sessions: (
      await db.all(
        'SELECT id FROM sessions WHERE messaging_group_id IN (SELECT id FROM messaging_groups WHERE platform_id = ?)',
        platformId,
      )
    ).length,
    dropped: await db.all<{ reason: string; message_count: number }>(
      'SELECT reason, message_count FROM unregistered_senders WHERE platform_id = ?',
      platformId,
    ),
  };
}

function pendingCard(messagingGroupId: string) {
  return {
    messaging_group_id: messagingGroupId,
    agent_group_id: AG,
    original_message: JSON.stringify(event(RESERVED, true)),
    approver_user_id: 'slack:U0OWNER',
    created_at: now(),
    title: 'Register channel',
    question: 'Wire it?',
    options_json: '[]',
  };
}

const interceptor = vi.fn(async () => false);
registerMessageInterceptor(interceptor);

beforeEach(async () => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  vi.clearAllMocks();
  delete process.env[ENV_KEY];
  await initMigratedTestDb();
  await seedWorkgroup();
});

afterEach(async () => {
  delete process.env[ENV_KEY];
  _setLocalAgentSlackApiForTest(null);
  await closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

describe('inbound in a reserved channel', () => {
  it('a mention is not workspace-trust auto-wired, and the drop is recorded', async () => {
    await reserve();
    await routeInbound(event(RESERVED, true));
    await routeInbound(event(RESERVED, true));
    expect(await rowsFor(RESERVED)).toEqual({
      groups: 0,
      wirings: 0,
      sessions: 0,
      dropped: [{ reason: 'read_only_channel', message_count: 2 }],
    });
  });

  it('control: the same mention in an unreserved room is workspace-trust auto-wired', async () => {
    await routeInbound(event(OPEN, true));
    expect((await rowsFor(OPEN)).wirings).toBe(1);
  });

  it('a mention is not env auto-wired when workspace trust does not apply', async () => {
    // A second agent wired in the workspace removes the sole incumbent, so only the env path could wire.
    await createAgentGroup({ id: 'ag-two', name: 'Two', folder: 'two-agent', agent_provider: null, created_at: now() });
    await getDb().run('UPDATE agent_groups SET workgroup_id = ? WHERE id = ?', WG, 'ag-two');
    await room('mg-two', 'slack:C0EXAMPLE05');
    await createMessagingGroupAgent({ ...wiring('mga-two', 'mg-two'), agent_group_id: 'ag-two' });
    process.env[ENV_KEY] = 'acme-agent';
    await reserve();

    await routeInbound(event(RESERVED, true));
    await routeInbound(event(OPEN, true));

    expect(await rowsFor(RESERVED)).toMatchObject({ groups: 0, wirings: 0, sessions: 0 });
    // Control: the env path does wire the unreserved room, so the refusal above is the reservation's.
    expect((await rowsFor(OPEN)).wirings).toBe(1);
  });

  it('plain chatter leaves no row at all', async () => {
    await reserve();
    await routeInbound(event(RESERVED, false));
    expect(await rowsFor(RESERVED)).toEqual({ groups: 0, wirings: 0, sessions: 0, dropped: [] });
  });

  it('never reaches an interceptor (reason capture, agent naming), on any bot instance', async () => {
    await reserve();
    await routeInbound(event(RESERVED, true));
    await routeInbound(event(RESERVED, false, SIBLING));
    expect(interceptor).not.toHaveBeenCalled();
    // Control: an unreserved room's message does reach the interceptors.
    await routeInbound(event(OPEN, false));
    expect(interceptor).toHaveBeenCalledTimes(1);
  });
});

describe('a reservation committed mid-route', () => {
  it('a reservation committed after the first lookup stops the messaging group being auto-created', async () => {
    // The interceptor runs after the top-of-route lookup and before auto-create: committing the reservation there is
    // the race where set commits between the first lookup and the insert.
    interceptor.mockImplementationOnce(async () => {
      await reserve();
      return false;
    });
    await routeInbound(event(RESERVED, true));
    expect(await rowsFor(RESERVED)).toEqual({
      groups: 0,
      wirings: 0,
      sessions: 0,
      dropped: [{ reason: 'read_only_channel', message_count: 1 }],
    });
  });

  it('a registration card, new or restored after a blocked approval, is not inserted for a reserved channel', async () => {
    await room('mg-reserved', RESERVED);
    await reserve();
    expect(await createPendingChannelApproval(pendingCard('mg-reserved'))).toBe(false);
    expect(
      await getDb().all('SELECT 1 FROM pending_channel_approvals WHERE messaging_group_id = ?', 'mg-reserved'),
    ).toEqual([]);
    // Control: the same insert lands for an unreserved channel.
    await room('mg-open', OPEN);
    expect(await createPendingChannelApproval(pendingCard('mg-open'))).toBe(true);
  });
});

describe('a missing reservation table', () => {
  it('routes as if nothing were reserved and logs one error, not one per message', async () => {
    const error = vi.spyOn(log, 'error');
    await getDb().run('DROP TABLE local_agent_channels');
    await routeInbound(event(OPEN, true));
    await routeInbound(event(OPEN, true));
    expect((await rowsFor(OPEN)).wirings).toBe(1);
    const missing = error.mock.calls.filter(([msg]) => String(msg).includes('local_agent_channels'));
    expect(missing).toHaveLength(1);
  });

  it('any other error from the lookup still throws', async () => {
    await getDb().run('DROP TABLE local_agent_channels');
    await getDb().run('CREATE TABLE local_agent_channels (unrelated TEXT)');
    await expect(routeInbound(event(OPEN, true))).rejects.toThrow(/no such column/);
  });

  it('still sets an approvals channel and inserts a registration card, since nothing can be reserved', async () => {
    registerSlackBot(CHANNEL, { userId: 'U0BOT', username: 'acme-bot', teamId: TEAM });
    await room('mg-open', OPEN);
    await getDb().run('DROP TABLE local_agent_channels');

    await setWorkgroupApprovalsChannel('other', { channelType: CHANNEL, platformId: OPEN });
    expect(
      (
        await getDb().get<{ approvals_channel: string }>(
          'SELECT approvals_channel FROM workgroups WHERE id = ?',
          'other',
        )
      )?.approvals_channel,
    ).toBe(JSON.stringify({ channelType: CHANNEL, platformId: OPEN }));

    expect(await createPendingChannelApproval(pendingCard('mg-open'))).toBe(true);
    expect(
      await getDb().all(
        'SELECT messaging_group_id FROM pending_channel_approvals WHERE messaging_group_id = ?',
        'mg-open',
      ),
    ).toEqual([{ messaging_group_id: 'mg-open' }]);
  });
});

describe('every wiring writer refuses a reserved channel', () => {
  beforeEach(async () => {
    await room('mg-reserved', RESERVED);
    await room('mg-reserved-sibling', RESERVED, SIBLING);
    await reserve();
  });

  it('createMessagingGroupAgent (env auto-wire, registration approval, agent naming), on any instance', async () => {
    await expect(createMessagingGroupAgent(wiring('mga-1', 'mg-reserved'))).rejects.toBeInstanceOf(
      ReservedChannelWiringError,
    );
    await expect(createMessagingGroupAgent(wiring('mga-2', 'mg-reserved-sibling'))).rejects.toBeInstanceOf(
      ReservedChannelWiringError,
    );
    expect((await rowsFor(RESERVED)).wirings).toBe(0);
  });

  it('createMessagingGroupAgentInTransaction (workspace-trust auto-wire)', async () => {
    await expect(
      centralTransaction(() => createMessagingGroupAgentInTransaction(wiring('mga-3', 'mg-reserved'))),
    ).rejects.toBeInstanceOf(ReservedChannelWiringError);
    expect((await rowsFor(RESERVED)).wirings).toBe(0);
  });

  it('ncl wirings create', async () => {
    await expect(
      lookup('wirings-create')!.handler({ messaging_group_id: 'mg-reserved', agent_group_id: AG }, { caller: 'host' }),
    ).rejects.toBeInstanceOf(ReservedChannelWiringError);
    expect((await rowsFor(RESERVED)).wirings).toBe(0);
  });

  it('control: the same writer wires an unreserved room', async () => {
    await room('mg-open', OPEN);
    await createMessagingGroupAgent(wiring('mga-4', 'mg-open'));
    expect((await rowsFor(OPEN)).wirings).toBe(1);
  });
});

describe('reserving a channel', () => {
  type Answer = Partial<SlackResult>;
  let auth: Answer;
  let info: Answer;
  const calls: string[] = [];

  beforeEach(() => {
    registerSlackBot(CHANNEL, { userId: 'U0BOT', username: 'acme-bot', teamId: TEAM });
    auth = { ok: true, teamId: TEAM, userId: 'U0POSTER' };
    info = { ok: true, conversation: { id: 'C0EXAMPLE01', isPrivate: true, isArchived: false } };
    calls.length = 0;
    // Each answer first opens and closes a central transaction: under the lease that throws, so a Slack call moved
    // inside the setter's transaction fails this suite.
    _setLocalAgentSlackApiForTest(async () => ({
      authTest: async () => {
        await centralTransaction(async () => undefined);
        calls.push('auth.test');
        return auth as SlackResult;
      },
      conversationInfo: async (channel: string) => {
        await centralTransaction(async () => undefined);
        calls.push(`conversations.info ${channel}`);
        return info as SlackResult;
      },
    }));
  });

  const set = (overrides: Partial<{ workgroupId: string; poster: string; platformId: string }> = {}) =>
    reserveLocalAgentChannel({ workgroupId: WG, poster: POSTER, platformId: RESERVED, ...overrides });

  it('stores the reservation in dry-run after the Slack checks, and the channel is then refused at routing', async () => {
    const row = await set();
    expect(calls).toEqual(['auth.test', 'conversations.info C0EXAMPLE01']);
    expect(row).toMatchObject({ platform_id: RESERVED, workgroup_id: WG, poster: POSTER, team_id: TEAM, live: 0 });
    await routeInbound(event(RESERVED, true));
    expect((await rowsFor(RESERVED)).dropped).toEqual([{ reason: 'read_only_channel', message_count: 1 }]);
  });

  it.each([
    ['a non-Slack id', { platformId: 'C0EXAMPLE01' }, /slack:<channel-id>/],
    ['a poster that is not a reserved agent', { poster: 'acme-agent' }, /reserved OneCLI agent/],
    ['an unknown workgroup', { workgroupId: 'nope' }, /No workgroup: nope/],
  ])('refuses %s before calling Slack', async (_name, overrides, error) => {
    await expect(set(overrides)).rejects.toThrow(error);
    expect(calls).toEqual([]);
  });

  it.each([
    ['a poster token Slack refuses', () => (auth = { ok: false, error: 'invalid_auth' }), /auth\.test/],
    ['a poster in another Slack team', () => (auth = { ok: true, teamId: 'T0EXAMPLE08' }), /team/],
    ['a channel the poster cannot read', () => (info = { ok: false, error: 'channel_not_found' }), /invite it/],
    [
      'an answer for another channel',
      () => (info = { ok: true, conversation: { id: 'C0EXAMPLE06', isPrivate: true, isArchived: false } }),
      /not C0EXAMPLE01/,
    ],
    [
      'a public channel',
      () => (info = { ok: true, conversation: { id: 'C0EXAMPLE01', isPrivate: false, isArchived: false } }),
      /public/,
    ],
    [
      'an archived channel',
      () => (info = { ok: true, conversation: { id: 'C0EXAMPLE01', isPrivate: true, isArchived: true } }),
      /archived/,
    ],
  ])('refuses %s', async (_name, arrange, error) => {
    arrange();
    await expect(set()).rejects.toThrow(error);
    expect(await getDb().all('SELECT 1 FROM local_agent_channels')).toEqual([]);
  });

  it('refuses a channel an agent is wired to, on any bot instance', async () => {
    await room('mg-reserved-sibling', RESERVED, SIBLING);
    await createMessagingGroupAgent(wiring('mga-sibling', 'mg-reserved-sibling'));
    await expect(set()).rejects.toThrow(/is wired to an agent group/);
  });

  it('refuses a channel with a pending registration card', async () => {
    await room('mg-reserved', RESERVED);
    await createPendingChannelApproval({
      messaging_group_id: 'mg-reserved',
      agent_group_id: AG,
      original_message: JSON.stringify(event(RESERVED, true)),
      approver_user_id: 'slack:U0OWNER',
      created_at: now(),
      title: 'Register channel',
      question: 'Wire it?',
      options_json: '[]',
    });
    await expect(set()).rejects.toThrow(/pending channel-registration card/);
  });

  it('refuses a channel another workgroup holds, and a second channel for the same workgroup', async () => {
    await getDb().run(
      'INSERT INTO local_agent_channels (platform_id, workgroup_id, poster, team_id, live, created_at) VALUES (?, ?, ?, ?, 0, ?)',
      RESERVED,
      'other',
      POSTER,
      TEAM,
      now(),
    );
    await expect(set()).rejects.toThrow(/already reserved for workgroup other/);

    await getDb().run(
      'UPDATE local_agent_channels SET platform_id = ? WHERE workgroup_id = ?',
      'slack:C0EXAMPLE09',
      'other',
    );
    await set();
    info = { ok: true, conversation: { id: 'C0EXAMPLE07', isPrivate: true, isArchived: false } };
    await expect(set({ platformId: 'slack:C0EXAMPLE07' })).rejects.toThrow(/already has a local-agents channel/);
  });

  it('refuses a channel that is a workgroup approvals channel', async () => {
    await getDb().run(
      'UPDATE workgroups SET approvals_channel = ? WHERE id = ?',
      JSON.stringify({ channelType: CHANNEL, platformId: RESERVED }),
      'other',
    );
    await expect(set()).rejects.toThrow(/approvals channel of workgroup other/);
  });

  it('a reserved channel cannot then be made an approvals channel', async () => {
    await set();
    await expect(setWorkgroupApprovalsChannel('other', { channelType: CHANNEL, platformId: RESERVED })).rejects.toThrow(
      /reserved as a read-only local-agents channel/,
    );
    const row = await getDb().get<{ approvals_channel: string | null }>(
      'SELECT approvals_channel FROM workgroups WHERE id = ?',
      'other',
    );
    expect(row?.approvals_channel).toBeNull();
  });

  it('names an unknown workgroup as unknown, not as reserved', async () => {
    await expect(
      setWorkgroupApprovalsChannel('wg-missing', { channelType: CHANNEL, platformId: OPEN }),
    ).rejects.toThrow('No workgroup: wg-missing');
  });

  it('re-checks the team inside the lease: a wiring removed while Slack answered refuses the reservation', async () => {
    const answer = info;
    _setLocalAgentSlackApiForTest(async () => ({
      authTest: async () => auth as SlackResult,
      conversationInfo: async () => {
        await getDb().run('DELETE FROM messaging_group_agents WHERE id = ?', 'mga-home');
        return answer as SlackResult;
      },
    }));
    await expect(set()).rejects.toThrow(/team/);
    expect(await getDb().all('SELECT 1 FROM local_agent_channels')).toEqual([]);
  });

  it('live racing clear either returns the live row or says there is no channel, never an empty success', async () => {
    await set();
    const [live] = await Promise.allSettled([setLocalAgentChannelLiveFor(WG, true), clearLocalAgentChannel(WG)]);
    if (live.status === 'fulfilled') expect(live.value).toMatchObject({ platform_id: RESERVED, live: 1 });
    else expect(String(live.reason)).toMatch(/no local-agents channel/);
  });

  it('ncl local-agents channel live and clear switch dry-run off, then release the channel', async () => {
    await set();
    const live = await lookup('local-agents-channel-live')!.handler({ workgroup: WG }, { caller: 'host' });
    expect(live).toMatchObject({ platform_id: RESERVED, live: 1 });
    await lookup('local-agents-channel-clear')!.handler({ workgroup: WG }, { caller: 'host' });
    await room('mg-reserved', RESERVED);
    await createMessagingGroupAgent(wiring('mga-after-clear', 'mg-reserved'));
    expect((await rowsFor(RESERVED)).wirings).toBe(1);
  });
});
