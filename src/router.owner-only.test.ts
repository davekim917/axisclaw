/**
 * `owner_only` against the real router, central DB and permissions gates. In Slack, only the owner and this install's
 * own Slack agent bots reach an owner-only group, and its wirings are confined to the owner's DM and its listed
 * rooms. Groups without the flag behave exactly as before. All identifiers are synthetic.
 */
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { InboundEvent } from './channels/adapter.js';
import {
  closeDb,
  createAgentGroup,
  createMessagingGroup,
  createMessagingGroupAgent,
  getDb,
  initMigratedTestDb,
} from './db/index.js';
import { inboundDbPath } from './mailbox/sqlite/paths.js';
import type { MessagingGroup, Session } from './types.js';

vi.mock('./container-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./container-runner.js')>()),
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

const deliverMock = vi.fn().mockResolvedValue('plat-msg-id');
vi.mock('./delivery.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./delivery.js')>()),
  getDeliveryAdapter: () => ({ deliver: deliverMock }),
}));

const { TEST_DIR } = vi.hoisted(() => ({ TEST_DIR: uniqueTmpRoot('test-router-owner-only') }));
vi.mock('./config.js', async () => ({
  ...(await vi.importActual('./config.js')),
  DATA_DIR: TEST_DIR,
  GROUPS_DIR: `${TEST_DIR}/groups`,
}));

// Slack variants: their channel types carry the workspace identity workspace-trust auto-wire needs.
const CHANNEL = 'slack-fixture';
const SIBLING_CHANNEL = 'slack-fixture-codex';
const ELSEWHERE = 'slack-elsewhere';
const AG = 'ag-private';
const FOLDER = 'private-agent';
const OWNER = 'owner-1';
const STRANGER = 'stranger-1';
const SIBLING_BOT = 'codex-bot';
const now = () => new Date().toISOString();

function writeConfig(folder: string, body: string): void {
  fs.mkdirSync(path.join(TEST_DIR, 'groups', folder), { recursive: true });
  fs.writeFileSync(path.join(TEST_DIR, 'groups', folder, 'container.json'), body);
}

const protect = (folder = FOLDER, rooms?: string[]) =>
  writeConfig(folder, JSON.stringify({ owner_only: true, ...(rooms ? { owner_only_rooms: rooms } : {}) }));
const unprotect = (folder = FOLDER) => writeConfig(folder, JSON.stringify({}));

function post(id: string, sender: string, platformId: string, channelType = CHANNEL): InboundEvent {
  return {
    channelType,
    platformId,
    threadId: null,
    isDM: true,
    message: {
      id,
      kind: 'chat',
      timestamp: now(),
      isMention: true,
      isGroup: false,
      content: JSON.stringify({ text: 'what can you do?', sender, senderId: sender }),
    },
  };
}

async function messagingGroup(
  id: string,
  platformId: string,
  policy: MessagingGroup['unknown_sender_policy'],
  channelType = CHANNEL,
): Promise<void> {
  await createMessagingGroup({
    id,
    channel_type: channelType,
    platform_id: platformId,
    name: null,
    is_group: 0,
    unknown_sender_policy: policy,
    created_at: now(),
  });
}

async function wire(mgId: string, agentGroupId = AG, senderScope: 'all' | 'known' = 'all'): Promise<void> {
  await createMessagingGroupAgent({
    id: `mga-${mgId}-${agentGroupId}`,
    messaging_group_id: mgId,
    agent_group_id: agentGroupId,
    engage_mode: 'pattern',
    engage_pattern: '.',
    sender_scope: senderScope,
    ignored_message_policy: 'accumulate',
    session_mode: 'per-thread',
    priority: 0,
    default_model: null,
    default_effort: null,
    default_tone: null,
    instructions_profile: null,
    created_at: now(),
  });
}

async function user(platformUserId: string, channelType = CHANNEL): Promise<string> {
  const { createUser } = await import('./modules/permissions/db/users.js');
  const id = `${channelType}:${platformUserId}`;
  await createUser({ id, kind: channelType, display_name: null, created_at: now() });
  return id;
}

async function grant(platformUserId: string, role: 'owner' | 'admin'): Promise<string> {
  const { grantRole } = await import('./modules/permissions/db/user-roles.js');
  const id = await user(platformUserId);
  await grantRole({ user_id: id, role, agent_group_id: null, granted_by: null, granted_at: now() });
  return id;
}

async function member(platformUserId: string, agentGroupId: string, channelType = CHANNEL): Promise<void> {
  const { addMember } = await import('./modules/permissions/db/agent-group-members.js');
  await addMember({
    user_id: await user(platformUserId, channelType),
    agent_group_id: agentGroupId,
    added_by: null,
    added_at: now(),
  });
}

/** The owner's 1:1 DM with the bot, as the router records it on the owner's first DM. */
async function ownerDm(mgId: string, platformId: string): Promise<void> {
  const ownerId = await grant(OWNER, 'owner');
  await messagingGroup(mgId, platformId, 'strict');
  await getDb().run(
    'INSERT INTO user_dms (user_id, channel_type, messaging_group_id, resolved_at) VALUES (?, ?, ?, ?)',
    ownerId,
    CHANNEL,
    mgId,
    now(),
  );
}

async function stored(messageId: string, agentGroupId = AG): Promise<number[]> {
  const { getSessionsByAgentGroup } = await import('./db/sessions.js');
  const triggers: number[] = [];
  for (const session of await getSessionsByAgentGroup(agentGroupId)) {
    const p = inboundDbPath(agentGroupId, session.id);
    if (!fs.existsSync(p)) continue;
    const db = new Database(p, { readonly: true });
    const row = db.prepare('SELECT trigger FROM messages_in WHERE id = ?').get(`${messageId}:${agentGroupId}`) as
      | { trigger: number }
      | undefined;
    db.close();
    if (row) triggers.push(row.trigger);
  }
  return triggers;
}

async function wiredGroups(platformId: string): Promise<string[]> {
  const rows = await getDb().all<{ agent_group_id: string }>(
    `SELECT mga.agent_group_id FROM messaging_group_agents mga
       JOIN messaging_groups m ON m.id = mga.messaging_group_id WHERE m.platform_id = ?`,
    platformId,
  );
  return rows.map((r) => r.agent_group_id);
}

async function wakes(): Promise<number> {
  const { wakeContainer } = await import('./container-runner.js');
  return vi.mocked(wakeContainer).mock.calls.length;
}

beforeEach(async () => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  await initMigratedTestDb();
  await import('./modules/permissions/index.js');
  const { registerSlackBot } = await import('./channels/slack-mentions.js');
  registerSlackBot(CHANNEL, { userId: 'private-bot', username: 'private', teamId: 'team-one' });
  registerSlackBot(SIBLING_CHANNEL, { userId: SIBLING_BOT, username: 'codex', teamId: 'team-one' });
  registerSlackBot(ELSEWHERE, { userId: 'elsewhere-bot', username: 'elsewhere', teamId: 'team-two' });
  await createAgentGroup({ id: AG, name: 'Private Agent', folder: FOLDER, agent_provider: null, created_at: now() });
  const { wakeContainer } = await import('./container-runner.js');
  vi.mocked(wakeContainer).mockClear();
  deliverMock.mockClear();
});

afterEach(async () => {
  await closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

// Wirings made before the flag is set: the incident shape, and the only way a refused room is wired at all.
describe('owner_only admission on an existing Slack wiring (sender_scope all, public channel)', () => {
  it.each([
    ['the owner', 'owner', 1],
    ["a same-workspace sibling's bot", 'sibling', 1],
    ['the same bot id from another workspace', 'foreign-bot', 0],
    ['a stranger', 'stranger', 0],
    ['a member', 'member', 0],
    ['a global admin', 'admin', 0],
  ] as const)('%s', async (_label, who, expected) => {
    const channelType = who === 'foreign-bot' ? ELSEWHERE : CHANNEL;
    await messagingGroup('mg-room', 'slack:room-1', 'public', channelType);
    await wire('mg-room');
    protect();
    let sender = `${channelType}:${STRANGER}`;
    if (who === 'owner') sender = await grant(OWNER, 'owner');
    else if (who === 'sibling' || who === 'foreign-bot') sender = `${channelType}:${SIBLING_BOT}`;
    else if (who === 'admin') sender = await grant('admin-1', 'admin');
    else if (who === 'member') {
      await member('member-1', AG);
      sender = `${CHANNEL}:member-1`;
    }
    const { routeInbound } = await import('./router.js');

    await routeInbound(post(`m-${who}`, sender, 'slack:room-1', channelType));

    expect(await wakes()).toBe(expected);
    // Refused senders are not kept as context either.
    expect(await stored(`m-${who}`)).toEqual(expected ? [1] : []);
    expect(deliverMock).not.toHaveBeenCalled();
  });
});

describe('owner_only replaces the access and sender-scope gates', () => {
  // The live shape: a strict channel. 'known' alone would drop a sibling bot and admit a member.
  it.each([
    ['a sibling bot on strict + known', 'known', 'sibling', 1],
    ['a sibling bot on strict + all', 'all', 'sibling', 1],
    ['the owner on strict + known', 'known', 'owner', 1],
    ['a member on strict + known', 'known', 'member', 0],
  ] as const)('%s', async (_label, scope, who, expected) => {
    await messagingGroup('mg-room', 'slack:room-1', 'strict');
    await wire('mg-room', AG, scope);
    protect();
    let sender = `${CHANNEL}:${SIBLING_BOT}`;
    if (who === 'owner') sender = await grant(OWNER, 'owner');
    else if (who === 'member') {
      await member('member-1', AG);
      sender = `${CHANNEL}:member-1`;
    }
    const { routeInbound } = await import('./router.js');

    await routeInbound(post(`m-${scope}-${who}`, sender, 'slack:room-1'));

    expect(await wakes()).toBe(expected);
  });

  // decline_notify answers a refused DM sender in their DM; owner_only leaves them with no reply at all.
  it.each([
    ['without owner_only, the decline is sent', false, 1],
    ['with owner_only, nothing is sent', true, 0],
  ] as const)('%s', async (_label, isProtected, sends) => {
    await messagingGroup('mg-dm', 'slack:dm-stranger', 'decline_notify');
    await wire('mg-dm');
    if (isProtected) protect();
    else unprotect();
    const { routeInbound } = await import('./router.js');

    await routeInbound(post('m-decline', `${CHANNEL}:${STRANGER}`, 'slack:dm-stranger'));
    await vi.waitFor(() => expect(deliverMock.mock.calls.length).toBeGreaterThanOrEqual(sends), { timeout: 2000 });
    await new Promise((r) => setTimeout(r, 50));

    expect(deliverMock.mock.calls.filter((call) => call[1] === 'slack:dm-stranger').length).toBe(sends);
  });
});

describe('owner_only fails closed', () => {
  async function ownerMessage(id: string): Promise<number> {
    const { routeInbound } = await import('./router.js');
    const before = await wakes();
    await routeInbound(post(id, `${CHANNEL}:${OWNER}`, 'slack:room-1'));
    return (await wakes()) - before;
  }

  beforeEach(async () => {
    await grant(OWNER, 'owner');
    await messagingGroup('mg-room', 'slack:room-1', 'public');
    await wire('mg-room');
  });

  it.each([
    ['its container.json is deleted', () => fs.rmSync(path.join(TEST_DIR, 'groups', FOLDER, 'container.json'))],
    ['its container.json stops parsing', () => writeConfig(FOLDER, '{ not json')],
    [
      'its container.json becomes a dangling link',
      () => {
        const file = path.join(TEST_DIR, 'groups', FOLDER, 'container.json');
        fs.rmSync(file);
        fs.symlinkSync(path.join(TEST_DIR, 'nowhere.json'), file);
      },
    ],
  ])('a group seen protected stays closed when %s', async (_label, breakIt) => {
    protect();
    expect(await ownerMessage('m-before')).toBe(1);

    breakIt();

    const { resolveOwnerOnlyPolicy } = await import('./owner-only.js');
    expect((await resolveOwnerOnlyPolicy(AG)).verdict).toBe('invalid');
    expect(await ownerMessage('m-after')).toBe(0);
  });

  it('a non-boolean owner_only is invalid, never off', async () => {
    writeConfig(FOLDER, JSON.stringify({ owner_only: 'yes' }));
    const { resolveOwnerOnlyPolicy } = await import('./owner-only.js');

    expect((await resolveOwnerOnlyPolicy(AG)).verdict).toBe('invalid');
    expect(await ownerMessage('m-yes')).toBe(0);
  });

  it('a malformed file of a group never protected keeps answering everyone, as before', async () => {
    writeConfig(FOLDER, '{ not json');
    const { routeInbound } = await import('./router.js');

    await routeInbound(post('m-stranger', `${CHANNEL}:${STRANGER}`, 'slack:room-1'));

    expect(await wakes()).toBe(1);
  });
});

describe('owner_only stays on until it is turned off', () => {
  beforeEach(async () => {
    await grant(OWNER, 'owner');
    await messagingGroup('mg-room', 'slack:room-1', 'public');
    await wire('mg-room');
    protect();
    const { resolveOwnerOnlyPolicy } = await import('./owner-only.js');
    expect((await resolveOwnerOnlyPolicy(AG)).verdict).toBe('on');
  });

  it('a container.json recreated without the key keeps the group protected', async () => {
    unprotect();
    const { resolveOwnerOnlyPolicy } = await import('./owner-only.js');
    const { routeInbound } = await import('./router.js');

    await routeInbound(post('m-recreated', `${CHANNEL}:${STRANGER}`, 'slack:room-1'));

    expect((await resolveOwnerOnlyPolicy(AG)).verdict).toBe('on');
    expect(await wakes()).toBe(0);
  });

  it('an explicit "owner_only": false opens it again', async () => {
    writeConfig(FOLDER, JSON.stringify({ owner_only: false }));
    const { resolveOwnerOnlyPolicy } = await import('./owner-only.js');
    const { routeInbound } = await import('./router.js');

    await routeInbound(post('m-open', `${CHANNEL}:${STRANGER}`, 'slack:room-1'));

    expect((await resolveOwnerOnlyPolicy(AG)).verdict).toBe('off');
    expect(await wakes()).toBe(1);
  });
});

describe('owner_only_rooms without owner_only', () => {
  it('is ignored, so a malformed list never fails a group that is not protected', async () => {
    writeConfig(FOLDER, JSON.stringify({ owner_only_rooms: 'not-a-list' }));
    const { readContainerConfig } = await import('./container-config.js');
    const { resolveOwnerOnlyPolicy } = await import('./owner-only.js');

    expect(() => readContainerConfig(FOLDER)).not.toThrow();
    expect((await resolveOwnerOnlyPolicy(AG)).verdict).toBe('off');
  });
});

describe('owner_only approval cards', () => {
  beforeEach(async () => {
    await grant(OWNER, 'owner');
    await grant('admin-1', 'admin');
    const { grantRole } = await import('./modules/permissions/db/user-roles.js');
    await grantRole({
      user_id: await user('group-admin-1'),
      role: 'admin',
      agent_group_id: AG,
      granted_by: null,
      granted_at: now(),
    });
  });

  it.each([
    ['with owner_only, only owners approve', true, [`${CHANNEL}:${OWNER}`]],
    [
      'without it, admins come first as before',
      false,
      [`${CHANNEL}:group-admin-1`, `${CHANNEL}:admin-1`, `${CHANNEL}:${OWNER}`],
    ],
  ] as const)('%s', async (_label, isProtected, expected) => {
    if (isProtected) protect();
    else unprotect();
    const { pickApprover } = await import('./modules/approvals/primitive.js');

    expect(await pickApprover(AG)).toEqual(expected);
  });

  it.each([
    ['with owner_only, an admin click does not count', true, false],
    ['without it, an admin click counts', false, true],
  ] as const)('%s', async (_label, isProtected, adminMay) => {
    if (isProtected) protect();
    else unprotect();
    const { answerRefusal } = await import('./modules/approvals/response-handler.js');
    const approval = {
      approval_id: 'appr-1',
      session_id: null,
      request_id: 'appr-1',
      action: 'install_packages',
      payload: '{}',
      created_at: now(),
      agent_group_id: AG,
      channel_type: CHANNEL,
      platform_id: 'slack:dm-owner',
      thread_id: null,
      platform_message_id: null,
      expires_at: null,
      status: 'pending',
      title: 't',
      question: 'q',
      options_json: '[]',
      approver_user_id: null,
    } as unknown as Parameters<typeof answerRefusal>[0];

    expect((await answerRefusal(approval, `${CHANNEL}:admin-1`)) === null).toBe(adminMay);
    expect(await answerRefusal(approval, `${CHANNEL}:${OWNER}`)).toBeNull();
  });

  it.each([
    ['with owner_only, no approvals-channel copy', true, false],
    ["without it, the workgroup's approvals channel", false, true],
  ] as const)('%s', async (_label, isProtected, copied) => {
    if (isProtected) protect();
    else unprotect();
    await getDb().run(
      'INSERT INTO workgroups (id, approvals_channel, created_at) VALUES (?, ?, ?)',
      'private-wg',
      JSON.stringify({ channelType: CHANNEL, platformId: 'slack:approvals-1' }),
      now(),
    );
    await getDb().run('UPDATE agent_groups SET workgroup_id = ? WHERE id = ?', 'private-wg', AG);
    const { approvalsChannelFor } = await import('./modules/approvals/approvals-channel.js');

    expect((await approvalsChannelFor(AG, CHANNEL)) !== null).toBe(copied);
  });
});

describe('owner_only wiring invariant, enforced at the write', () => {
  it.each([
    ["a stranger's Slack DM", 'stranger', false],
    ["the owner's DM", 'owner-dm', true],
    ['a room listed in owner_only_rooms', 'listed', true],
    ['a conversation on another platform', 'other-platform', true],
  ] as const)('%s', async (_label, target, allowed) => {
    if (target === 'owner-dm') await ownerDm('mg-target', 'slack:dm-owner');
    else if (target === 'other-platform') await messagingGroup('mg-target', 'chat:room-1', 'public', 'chatfixture');
    else await messagingGroup('mg-target', 'slack:room-1', 'public');
    protect(FOLDER, target === 'listed' ? ['mg-target'] : undefined);

    const write = wire('mg-target');

    if (allowed) await expect(write).resolves.toBeUndefined();
    else await expect(write).rejects.toThrow(/owner_only/);
    expect(
      (await getDb().all('SELECT 1 FROM messaging_group_agents WHERE messaging_group_id = ?', 'mg-target')).length,
    ).toBe(allowed ? 1 : 0);
  });

  it('never touches a group without owner_only', async () => {
    unprotect();
    await messagingGroup('mg-target', 'slack:room-1', 'public');

    await wire('mg-target');

    expect(await wiredGroups('slack:room-1')).toEqual([AG]);
  });
});

describe('owner_only destinations', () => {
  beforeEach(async () => {
    await createAgentGroup({
      id: 'ag-sibling',
      name: 'Sibling',
      folder: 'sibling-agent',
      agent_provider: null,
      created_at: now(),
    });
    await createAgentGroup({
      id: 'ag-open',
      name: 'Open',
      folder: 'open-agent',
      agent_provider: null,
      created_at: now(),
    });
    protect();
    protect('sibling-agent');
    unprotect('open-agent');
  });

  it.each([
    ['from a group without owner_only', 'ag-open', false],
    ['from another owner-only group', 'ag-sibling', true],
  ] as const)('a send grant to an owner-only group %s', async (_label, source, allowed) => {
    const { createDestination } = await import('./modules/agent-to-agent/db/agent-destinations.js');

    const write = createDestination({
      agent_group_id: source,
      local_name: 'private',
      target_type: 'agent',
      target_id: AG,
      created_at: now(),
    });

    if (allowed) await expect(write).resolves.toBeUndefined();
    else await expect(write).rejects.toThrow(/owner_only/);
  });

  it('an owner-only group gets no channel destination outside its rooms', async () => {
    await messagingGroup('mg-room', 'slack:room-1', 'public');
    const { createDestination } = await import('./modules/agent-to-agent/db/agent-destinations.js');

    await expect(
      createDestination({
        agent_group_id: AG,
        local_name: 'room',
        target_type: 'channel',
        target_id: 'mg-room',
        created_at: now(),
      }),
    ).rejects.toThrow(/owner_only/);
  });
});

describe('owner_only boot check', () => {
  it('reports a pre-existing wiring outside the rooms, seeds the stored verdict, and ignores unprotected groups', async () => {
    await createAgentGroup({
      id: 'ag-open',
      name: 'Open',
      folder: 'open-agent',
      agent_provider: null,
      created_at: now(),
    });
    unprotect('open-agent');
    await messagingGroup('mg-room', 'slack:room-1', 'public');
    await messagingGroup('mg-open-room', 'slack:room-2', 'public');
    await wire('mg-room');
    await wire('mg-open-room', 'ag-open');
    protect();
    const { findOwnerOnlyViolations } = await import('./owner-only.js');

    const violations = await findOwnerOnlyViolations();

    // The wiring, and the channel destination its write created alongside it.
    expect(violations.map((v) => v.split(':')[0]).sort()).toEqual(['destination', 'wiring']);
    for (const v of violations) {
      expect(v).toContain(AG);
      expect(v).toContain('mg-room');
    }
    const rows = await getDb().all<{ agent_group_id: string; owner_only: number | null }>(
      'SELECT agent_group_id, owner_only FROM container_configs WHERE owner_only IS NOT NULL',
    );
    expect(rows).toEqual([{ agent_group_id: AG, owner_only: 1 }]);
  });
});

describe('owner_only and new Slack channels', () => {
  it('a stranger DM in the workspace of an owner-only incumbent is not wired and gets no reply', async () => {
    await ownerDm('mg-owner', 'slack:dm-owner');
    protect();
    await wire('mg-owner');
    const { routeInbound } = await import('./router.js');

    await routeInbound(post('m-new', `${CHANNEL}:${STRANGER}`, 'slack:dm-new'));

    expect(await wiredGroups('slack:dm-new')).toEqual([]);
    expect(await wakes()).toBe(0);
    expect(deliverMock.mock.calls.filter((call) => call[1] === 'slack:dm-new')).toEqual([]);
  });

  it('a channel-approval card never offers an owner-only group for a Slack conversation', async () => {
    protect();
    await createAgentGroup({
      id: 'ag-open',
      name: 'Open',
      folder: 'open-agent',
      agent_provider: null,
      created_at: now(),
    });
    const { getAllAgentGroups } = await import('./db/agent-groups.js');
    const { buildAgentSelectionOptions, CONNECT_PREFIX } = await import('./modules/permissions/channel-approval.js');
    const connects = async (channelType: string) =>
      (await buildAgentSelectionOptions(await getAllAgentGroups(), null, channelType))
        .map((o) => o.value)
        .filter((v) => v.startsWith(CONNECT_PREFIX))
        .sort();

    expect(await connects(CHANNEL)).toEqual([`${CONNECT_PREFIX}ag-open`]);
    expect(await connects('chatfixture')).toEqual([`${CONNECT_PREFIX}ag-open`, `${CONNECT_PREFIX}${AG}`]);
  });

  it('the env-var default agent is not auto-wired to a Slack conversation when it is owner-only', async () => {
    protect();
    await messagingGroup('mg-env', 'slack:dm-env', 'strict');
    const { resolver } = await import('./modules/channel-auto-wire/index.js');
    const key = 'NANOCLAW_DEFAULT_AGENT_GROUP_SLACK_FIXTURE';
    process.env[key] = FOLDER;
    try {
      const { getMessagingGroup } = await import('./db/messaging-groups.js');
      const mg = (await getMessagingGroup('mg-env'))!;
      expect(await resolver(post('m-env', `${CHANNEL}:${STRANGER}`, 'slack:dm-env'), mg)).toEqual([]);
    } finally {
      delete process.env[key];
    }
    expect(await wiredGroups('slack:dm-env')).toEqual([]);
  });
});

// Two workspaces whose agents answer their members, beside an owner-only group in a third: nothing changes for them.
describe('owner_only config reads', () => {
  const brokenResources = { resources: { memory: { requestMb: 2048, limitMb: 1024 } } };

  it('an invalid unrelated setting never hides the flag on first activation', async () => {
    writeConfig(FOLDER, JSON.stringify({ owner_only: true, ...brokenResources }));
    const { readContainerConfigStrict } = await import('./container-config.js');
    const { getContainerConfig } = await import('./db/container-configs.js');
    const { isOwnerOnly } = await import('./owner-only.js');
    expect(() => readContainerConfigStrict(FOLDER)).toThrow(/requestMb/);

    expect(await isOwnerOnly(AG)).toBe(true);
    expect((await getContainerConfig(AG))?.owner_only).toBe(1);
  });

  it('the same invalid setting without the flag leaves the group unprotected', async () => {
    writeConfig(FOLDER, JSON.stringify(brokenResources));
    const { isOwnerOnly } = await import('./owner-only.js');

    expect(await isOwnerOnly(AG)).toBe(false);
  });

  it.each([
    ['the key removed: the spawn reads the file and the group stays protected', '{}', true],
    ['a deleted file: the spawn is refused', null, false],
    ['a malformed file: the spawn is refused', '{"owner_only": tru', false],
    ['a non-boolean owner_only: the spawn is refused', '{"owner_only": "yes"}', false],
  ] as const)('for a protected group, %s', async (_label, body, spawns) => {
    protect();
    const { readContainerConfigForSpawn } = await import('./container-config.js');
    const { isOwnerOnly, spawnReadsConfigStrictly } = await import('./owner-only.js');
    expect(await isOwnerOnly(AG)).toBe(true);
    const file = path.join(TEST_DIR, 'groups', FOLDER, 'container.json');
    if (body === null) fs.rmSync(file);
    else fs.writeFileSync(file, body);

    const strict = await spawnReadsConfigStrictly(AG);
    expect(strict).toBe(true);
    const read = () => readContainerConfigForSpawn(FOLDER, strict);
    if (spawns) expect(read().owner_only).toBeUndefined();
    else expect(read).toThrow();
    expect(await isOwnerOnly(AG)).toBe(true);
  });

  it('a spawn that reads owner_only: true records the verdict, so a later file without the key stays protected', async () => {
    protect();
    const { readContainerConfigForSpawn } = await import('./container-config.js');
    const { getContainerConfig } = await import('./db/container-configs.js');
    const { isOwnerOnly, recordOwnerOnlyFlag, spawnReadsConfigStrictly } = await import('./owner-only.js');
    expect(await spawnReadsConfigStrictly(AG)).toBe(false);

    await recordOwnerOnlyFlag(AG, readContainerConfigForSpawn(FOLDER, false).owner_only);
    expect((await getContainerConfig(AG))?.owner_only).toBe(1);
    unprotect();

    expect(await isOwnerOnly(AG)).toBe(true);
  });

  it('a group never protected spawns from defaults when its file is gone, as before', async () => {
    unprotect();
    const { readContainerConfigForSpawn } = await import('./container-config.js');
    const { spawnReadsConfigStrictly } = await import('./owner-only.js');
    fs.rmSync(path.join(TEST_DIR, 'groups', FOLDER, 'container.json'));

    expect(await spawnReadsConfigStrictly(AG)).toBe(false);
    expect(readContainerConfigForSpawn(FOLDER, false).owner_only).toBeUndefined();
  });
});

describe('owner_only and a card bound to a named approver', () => {
  const NAMED_ACTION = 'owner-only-test-named-send';
  let ownerId: string;
  let adminId: string;

  beforeEach(async () => {
    await ownerDm('mg-owner-dm', 'slack:dm-owner');
    ownerId = `${CHANNEL}:${OWNER}`;
    await wire('mg-owner-dm');
    const { grantRole } = await import('./modules/permissions/db/user-roles.js');
    adminId = await user('group-admin-1');
    await grantRole({ user_id: adminId, role: 'admin', agent_group_id: AG, granted_by: null, granted_at: now() });
    await messagingGroup('mg-admin-dm', 'slack:dm-admin', 'strict');
    await getDb().run(
      'INSERT INTO user_dms (user_id, channel_type, messaging_group_id, resolved_at) VALUES (?, ?, ?, ?)',
      adminId,
      CHANNEL,
      'mg-admin-dm',
      now(),
    );
    const { registerApprovalHandler } = await import('./modules/approvals/primitive.js');
    registerApprovalHandler(NAMED_ACTION, async () => undefined, { namedApproverOnly: true });
  });

  async function ask(approverUserId: string): Promise<string> {
    const { resolveSession } = await import('./session-manager.js');
    const { requestApprovalOutcome } = await import('./modules/approvals/primitive.js');
    const { session } = await resolveSession(AG, 'mg-owner-dm', null, 'shared');
    return requestApprovalOutcome({
      session,
      action: NAMED_ACTION,
      payload: {},
      title: 'Post',
      question: 'Post this?',
      agentName: 'Private Agent',
      approverUserId,
    });
  }

  it.each([
    ['with owner_only, a named admin is refused and never replaced by the owner', true, 'admin', 'failed', null],
    ['without it, the named admin gets the card', false, 'admin', 'posted', 'slack:dm-admin'],
    ['with owner_only, a named owner gets the card', true, 'owner', 'posted', 'slack:dm-owner'],
  ] as const)('%s', async (_label, isProtected, named, outcome, cardIn) => {
    if (isProtected) protect(FOLDER, ['mg-admin-dm']);
    else unprotect();

    expect(await ask(named === 'admin' ? adminId : ownerId)).toBe(outcome);
    const rows = await getDb().all<{ platform_id: string; approver_user_id: string | null }>(
      'SELECT platform_id, approver_user_id FROM pending_approvals WHERE action = ?',
      NAMED_ACTION,
    );
    expect(rows.map((r) => r.platform_id)).toEqual(cardIn ? [cardIn] : []);
    if (cardIn) expect(rows[0]!.approver_user_id).toBe(named === 'admin' ? adminId : ownerId);
  });

  it.each([
    ['a card naming one owner refuses another owner', NAMED_ACTION, false],
    ['a card that names nobody by mandate takes any owner', 'install_packages', true],
  ] as const)('with owner_only, %s', async (_label, action, otherOwnerMay) => {
    protect();
    const otherOwner = await grant('owner-2', 'owner');
    const { answerRefusal } = await import('./modules/approvals/response-handler.js');
    const approval = {
      approval_id: 'appr-named',
      session_id: null,
      request_id: 'appr-named',
      action,
      payload: '{}',
      created_at: now(),
      agent_group_id: AG,
      channel_type: CHANNEL,
      platform_id: 'slack:dm-owner',
      thread_id: null,
      platform_message_id: null,
      expires_at: null,
      status: 'pending',
      title: 't',
      question: 'q',
      options_json: '[]',
      approver_user_id: ownerId,
    } as unknown as Parameters<typeof answerRefusal>[0];

    expect(await answerRefusal(approval, ownerId)).toBeNull();
    expect((await answerRefusal(approval, otherOwner)) === null).toBe(otherOwnerMay);
  });
});

describe('owner_only cards asked in a conversation', () => {
  const DISCORD = 'discord-fixture';
  const DISCORD_ROOM = 'discord:room-1';
  const CHAT_ROOM = 'chat:room-1';
  const SLACK_ROOM = 'slack:room-1';
  const ownerId = `${CHANNEL}:${OWNER}`;
  const ACTION = 'owner-only-test-post';
  let posted = 0;
  const approved = vi.fn(async () => undefined);

  beforeEach(async () => {
    posted = 0;
    approved.mockClear();
    deliverMock.mockImplementation(async () => `msg-${++posted}`);
    await ownerDm('mg-owner-dm', 'slack:dm-owner');
    for (const [id, channelType, platformId] of [
      ['mg-slack-room', CHANNEL, SLACK_ROOM],
      ['mg-chat-room', 'chatfixture', CHAT_ROOM],
      ['mg-discord-room', DISCORD, DISCORD_ROOM],
      ['mg-discord-room-2', DISCORD, 'discord:room-2'],
    ] as const) {
      await createMessagingGroup({
        id,
        channel_type: channelType,
        platform_id: platformId,
        name: 'room',
        is_group: 1,
        unknown_sender_policy: 'strict',
        created_at: now(),
      });
    }
    protect(FOLDER, ['mg-slack-room']);
    for (const mg of ['mg-owner-dm', 'mg-slack-room', 'mg-chat-room', 'mg-discord-room', 'mg-discord-room-2']) {
      await wire(mg);
    }
    const { registerApprovalHandler } = await import('./modules/approvals/primitive.js');
    registerApprovalHandler(ACTION, approved, { adminClickOnly: true });
  });

  afterEach(() => {
    deliverMock.mockResolvedValue('plat-msg-id');
  });

  /** The test registers no channel adapter, so rooms have no threads, and a choice answer reaches the room's session. */
  async function askerIn(messagingGroupId: string | null, threadId: string | null = null) {
    const { resolveSession } = await import('./session-manager.js');
    return (await resolveSession(AG, messagingGroupId, threadId, messagingGroupId ? 'per-thread' : 'shared')).session;
  }

  async function askApproval(session: Session) {
    const { requestApprovalOutcome } = await import('./modules/approvals/primitive.js');
    return requestApprovalOutcome({
      session,
      agentName: 'Private Agent',
      action: ACTION,
      payload: {},
      title: 'Post as you',
      question: 'Post this?',
      deliveryTarget: 'thread',
    });
  }

  async function askChoice(session: Session): Promise<void> {
    const { getDeliveryAction } = await import('./delivery.js');
    const { REQUEST_CHOICE_ACTION } = await import('./modules/interactive/choice.js');
    await getDeliveryAction(REQUEST_CHOICE_ACTION)!(
      {
        action: REQUEST_CHOICE_ACTION,
        choiceId: 'choice-private',
        title: 'Pick',
        question: 'Which one?',
        options: [
          { label: 'First', value: 'first' },
          { label: 'Second', value: 'second' },
        ],
      },
      session,
    );
  }

  async function onlyRow(action: string) {
    const { getPendingApprovalsByAction } = await import('./db/sessions.js');
    const rows = await getPendingApprovalsByAction(action);
    expect(rows).toHaveLength(1);
    return rows[0]!;
  }

  /** The card's row once its DM copy is recorded; the copy is posted after the card, without being awaited. */
  async function rowWithCopy(action: string) {
    const { cardCopies } = await import('./modules/approvals/card-copies.js');
    let row: Awaited<ReturnType<typeof onlyRow>> | undefined;
    await vi.waitFor(async () => {
      row = await onlyRow(action);
      expect(cardCopies(row)).toHaveLength(1);
    });
    return { row: row!, copy: cardCopies(row!)[0]! };
  }

  /** Copies post after the card without being awaited; this lets any that would go out land first. */
  const settled = () => new Promise((resolve) => setTimeout(resolve, 100));

  /** Every card post that went out: the card's own conversation, then any copy. */
  function cardPosts(): string[] {
    return deliverMock.mock.calls
      .filter((call) => JSON.parse(call[4] as string).type === 'ask_question')
      .map((call) => call[1] as string);
  }

  function edited(): Array<[string, string]> {
    return deliverMock.mock.calls
      .filter((call) => JSON.parse(call[4] as string).operation === 'edit')
      .map((call) => [call[1] as string, JSON.parse(call[4] as string).messageId as string]);
  }

  async function answeredIn(approvalId: string): Promise<string[]> {
    const { getSessionsByAgentGroup } = await import('./db/sessions.js');
    const hits: string[] = [];
    for (const session of await getSessionsByAgentGroup(AG)) {
      const p = inboundDbPath(AG, session.id);
      if (!fs.existsSync(p)) continue;
      const db = new Database(p, { readonly: true });
      const hit = db.prepare('SELECT 1 FROM messages_in WHERE id = ?').get(`choice-answer-${approvalId}`);
      db.close();
      if (hit) hits.push(session.id);
    }
    return hits;
  }

  it("on Discord, posts in the asking thread with a copy in the owner's DM; only the owner answers, and either closes both", async () => {
    const adminId = await grant('admin-1', 'admin');
    const thread = `${DISCORD_ROOM}:100.1`;

    expect(await askApproval(await askerIn('mg-discord-room', thread))).toBe('posted');
    const { row, copy } = await rowWithCopy(ACTION);
    expect([row.platform_id, row.thread_id, copy.platform_id]).toEqual([DISCORD_ROOM, thread, 'slack:dm-owner']);

    const { handleApprovalsResponse } = await import('./modules/approvals/response-handler.js');
    const { getPendingApproval } = await import('./db/sessions.js');
    const click = (userId: string, channelType: string, platformId: string, messageId: string | null) =>
      handleApprovalsResponse({
        questionId: row.approval_id,
        value: 'approve',
        userId,
        channelType,
        platformId,
        threadId: null,
        messageId,
      });

    await click(adminId, DISCORD, DISCORD_ROOM, row.platform_message_id);
    expect((await getPendingApproval(row.approval_id))?.status).toBe('pending');
    expect(approved).not.toHaveBeenCalled();

    await click(ownerId, CHANNEL, copy.platform_id, copy.platform_message_id);
    expect(approved).toHaveBeenCalledTimes(1);
    expect(await getPendingApproval(row.approval_id)).toBeUndefined();
    expect(edited()).toEqual(
      expect.arrayContaining([
        [DISCORD_ROOM, row.platform_message_id],
        ['slack:dm-owner', copy.platform_message_id],
      ]),
    );
  });

  it('on Discord, a choice stays in the room, and the owner answering its DM copy answers the session that asked', async () => {
    const asker = await askerIn('mg-discord-room');

    await askChoice(asker);
    const { REQUEST_CHOICE_ACTION } = await import('./modules/interactive/choice.js');
    const { row, copy } = await rowWithCopy(REQUEST_CHOICE_ACTION);
    expect(row.platform_id).toBe(DISCORD_ROOM);

    const { handleApprovalsResponse } = await import('./modules/approvals/response-handler.js');
    await handleApprovalsResponse({
      questionId: row.approval_id,
      value: 'first',
      userId: OWNER,
      channelType: CHANNEL,
      platformId: copy.platform_id,
      threadId: null,
      messageId: copy.platform_message_id,
    });

    expect(await answeredIn(row.approval_id)).toEqual([asker.id]);
  });

  it("in the owner's own Slack DM, posts in the thread it was asked in", async () => {
    const thread = 'slack:dm-owner:200.1';

    expect(await askApproval(await askerIn('mg-owner-dm', thread))).toBe('posted');

    const row = await onlyRow(ACTION);
    expect([row.platform_id, row.thread_id]).toEqual(['slack:dm-owner', thread]);
    await settled();
    expect(cardPosts()).toEqual(['slack:dm-owner']);
  });

  it("in a Slack room listed in owner_only_rooms, posts only in the owner's DM", async () => {
    expect(await askApproval(await askerIn('mg-slack-room', `${SLACK_ROOM}:100.1`))).toBe('posted');

    const row = await onlyRow(ACTION);
    expect([row.platform_id, row.thread_id]).toEqual(['slack:dm-owner', null]);
    await settled();
    expect(cardPosts()).toEqual(['slack:dm-owner']);
  });

  it.each([
    ['is answered in the session that asked, not a DM thread', false],
    ['is still answered there when owner_only is turned off before the click', true],
  ] as const)('a choice moved from a Slack room to the owner DM %s', async (_label, turnedOff) => {
    const asker = await askerIn('mg-slack-room', `${SLACK_ROOM}:100.1`);

    await askChoice(asker);
    const { REQUEST_CHOICE_ACTION } = await import('./modules/interactive/choice.js');
    const row = await onlyRow(REQUEST_CHOICE_ACTION);
    expect(row.platform_id).toBe('slack:dm-owner');
    if (turnedOff) writeConfig(FOLDER, JSON.stringify({ owner_only: false }));

    const { handleApprovalsResponse } = await import('./modules/approvals/response-handler.js');
    await handleApprovalsResponse({
      questionId: row.approval_id,
      value: 'first',
      userId: OWNER,
      channelType: CHANNEL,
      platformId: '',
      threadId: null,
      messageId: row.platform_message_id,
    });

    expect(await answeredIn(row.approval_id)).toEqual([asker.id]);
  });

  it("from a session with no conversation, posts only in the owner's DM", async () => {
    expect(await askApproval(await askerIn(null))).toBe('posted');

    expect((await onlyRow(ACTION)).platform_id).toBe('slack:dm-owner');
    await settled();
    expect(cardPosts()).toEqual(['slack:dm-owner']);
  });

  it("off Slack, a 1:1 conversation that is not the owner's DM (the CLI's) posts only in the owner's DM", async () => {
    await messagingGroup('mg-cli', 'cli:local', 'strict', 'clifixture');
    await wire('mg-cli');

    expect(await askApproval(await askerIn('mg-cli'))).toBe('posted');

    expect((await onlyRow(ACTION)).platform_id).toBe('slack:dm-owner');
    await settled();
    expect(cardPosts()).toEqual(['slack:dm-owner']);
  });

  it.each([
    [
      'a Slack room, asked from Discord, posts only in the owner DM',
      'mg-discord-room',
      SLACK_ROOM,
      CHANNEL,
      'slack:dm-owner',
    ],
    ['a Discord room, asked from a Slack room, posts there', 'mg-slack-room', DISCORD_ROOM, DISCORD, DISCORD_ROOM],
    [
      'an unknown conversation posts only in the owner DM',
      'mg-discord-room',
      'discord:nowhere',
      DISCORD,
      'slack:dm-owner',
    ],
  ] as const)('a choice sent to %s', async (_label, askedFrom, platformId, channelType, cardIn) => {
    const { requestApprovalOutcome } = await import('./modules/approvals/primitive.js');
    const { REQUEST_CHOICE_ACTION } = await import('./modules/interactive/choice.js');
    const options = [{ label: 'First', value: 'first' }];

    const outcome = await requestApprovalOutcome({
      session: await askerIn(askedFrom),
      agentName: 'Private Agent',
      action: REQUEST_CHOICE_ACTION,
      payload: { choiceId: 'choice-sent' },
      title: 'Pick',
      question: 'Which one?',
      deliveryTarget: 'thread',
      conversation: { channelType, platformId, threadId: null },
      options,
      recordAnswerToRequester: true,
    });

    expect(outcome).toBe('posted');
    const row = await onlyRow(REQUEST_CHOICE_ACTION);
    expect(row.platform_id).toBe(cardIn);
    expect(JSON.parse(row.payload).answerToRequester).toBe(true);
    if (cardIn === DISCORD_ROOM) {
      expect((await rowWithCopy(REQUEST_CHOICE_ACTION)).copy.platform_id).toBe('slack:dm-owner');
    } else {
      await settled();
      expect(cardPosts()).toEqual(['slack:dm-owner']);
    }
  });

  it("a group conversation on a platform other than Discord posts only in the owner's DM", async () => {
    expect(await askApproval(await askerIn('mg-chat-room'))).toBe('posted');

    expect((await onlyRow(ACTION)).platform_id).toBe('slack:dm-owner');
    await settled();
    expect(cardPosts()).toEqual(['slack:dm-owner']);
  });

  it("a choice the Discord thread refuses goes to the owner's DM, still answering the session that asked", async () => {
    deliverMock.mockImplementation(
      async (_type: string, platformId: string, _thread: unknown, _kind: string, content: string) => {
        if (platformId === DISCORD_ROOM && JSON.parse(content).type === 'ask_question')
          throw new Error('Missing Access');
        return `msg-${++posted}`;
      },
    );
    const asker = await askerIn('mg-discord-room');

    await askChoice(asker);
    const { REQUEST_CHOICE_ACTION } = await import('./modules/interactive/choice.js');
    const row = await onlyRow(REQUEST_CHOICE_ACTION);
    expect(row.platform_id).toBe('slack:dm-owner');

    const { handleApprovalsResponse } = await import('./modules/approvals/response-handler.js');
    await handleApprovalsResponse({
      questionId: row.approval_id,
      value: 'first',
      userId: OWNER,
      channelType: CHANNEL,
      platformId: '',
      threadId: null,
      messageId: row.platform_message_id,
    });
    expect(await answeredIn(row.approval_id)).toEqual([asker.id]);
  });

  it('a choice sent to another Discord room the agent is wired to is answered in the session that asked', async () => {
    const asker = await askerIn('mg-discord-room');
    const { requestApprovalOutcome } = await import('./modules/approvals/primitive.js');
    const { REQUEST_CHOICE_ACTION } = await import('./modules/interactive/choice.js');

    expect(
      await requestApprovalOutcome({
        session: asker,
        agentName: 'Private Agent',
        action: REQUEST_CHOICE_ACTION,
        payload: { choiceId: 'choice-elsewhere' },
        title: 'Pick',
        question: 'Which one?',
        deliveryTarget: 'thread',
        conversation: { channelType: DISCORD, platformId: 'discord:room-2', threadId: null },
        options: [{ label: 'First', value: 'first' }],
        recordAnswerToRequester: true,
      }),
    ).toBe('posted');
    const { row, copy } = await rowWithCopy(REQUEST_CHOICE_ACTION);
    expect(row.platform_id).toBe('discord:room-2');

    const { handleApprovalsResponse } = await import('./modules/approvals/response-handler.js');
    await handleApprovalsResponse({
      questionId: row.approval_id,
      value: 'first',
      userId: OWNER,
      channelType: CHANNEL,
      platformId: copy.platform_id,
      threadId: null,
      messageId: copy.platform_message_id,
    });
    expect(await answeredIn(row.approval_id)).toEqual([asker.id]);
  });

  it("a Discord choice naming only a group admin still copies to the owner's DM, since only an owner answers it", async () => {
    const { grantRole } = await import('./modules/permissions/db/user-roles.js');
    const adminId = await user('group-admin-1');
    await grantRole({ user_id: adminId, role: 'admin', agent_group_id: AG, granted_by: null, granted_at: now() });
    const { getDeliveryAction } = await import('./delivery.js');
    const { REQUEST_CHOICE_ACTION } = await import('./modules/interactive/choice.js');

    await getDeliveryAction(REQUEST_CHOICE_ACTION)!(
      {
        action: REQUEST_CHOICE_ACTION,
        choiceId: 'choice-named',
        title: 'Pick',
        question: 'Which one?',
        options: [{ label: 'First', value: 'first' }],
        approvers: [adminId],
      },
      await askerIn('mg-discord-room'),
    );

    const { row, copy } = await rowWithCopy(REQUEST_CHOICE_ACTION);
    expect([row.platform_id, copy.platform_id]).toEqual([DISCORD_ROOM, 'slack:dm-owner']);
  });
});

describe('groups without owner_only are unchanged', () => {
  const workspaces = [
    ['slack-acme', 'ag-acme', 'acme-agent'],
    ['slack-harbor', 'ag-harbor', 'harbor-agent'],
  ] as const;

  beforeEach(async () => {
    await ownerDm('mg-owner', 'slack:dm-owner');
    protect();
    await wire('mg-owner');
    for (const [, id, folder] of workspaces) {
      await createAgentGroup({ id, name: id, folder, agent_provider: null, created_at: now() });
      unprotect(folder);
    }
  });

  it.each(workspaces)('%s: a member DM is answered', async (channelType, agentGroupId) => {
    await messagingGroup(`mg-${agentGroupId}-dm`, 'slack:dm-member', 'strict', channelType);
    await wire(`mg-${agentGroupId}-dm`, agentGroupId, 'known');
    await member('member-1', agentGroupId, channelType);
    const { routeInbound } = await import('./router.js');

    await routeInbound(post('m-dm', `${channelType}:member-1`, 'slack:dm-member', channelType));

    expect(await wakes()).toBe(1);
    expect(await stored('m-dm', agentGroupId)).toEqual([1]);
  });

  it.each(workspaces)(
    '%s: a workspace user in a wired public channel is answered',
    async (channelType, agentGroupId) => {
      await messagingGroup(`mg-${agentGroupId}-room`, 'slack:room-team', 'public', channelType);
      await wire(`mg-${agentGroupId}-room`, agentGroupId);
      const { routeInbound } = await import('./router.js');

      await routeInbound(post('m-room', `${channelType}:${STRANGER}`, 'slack:room-team', channelType));

      expect(await wakes()).toBe(1);
    },
  );

  it.each(workspaces)('%s: workspace-trust auto-wires a new channel and answers', async (channelType, agentGroupId) => {
    await messagingGroup(`mg-${agentGroupId}-room`, 'slack:room-team', 'public', channelType);
    await wire(`mg-${agentGroupId}-room`, agentGroupId);
    const { routeInbound } = await import('./router.js');

    await routeInbound(post('m-new-room', `${channelType}:${STRANGER}`, 'slack:room-new', channelType));

    expect(await wiredGroups('slack:room-new')).toEqual([agentGroupId]);
    expect(await wakes()).toBe(1);
  });
});
