import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDb, createAgentGroup, getDb, initMigratedTestDb } from './db/index.js';
import { addMember } from './modules/permissions/db/agent-group-members.js';
import { grantRole } from './modules/permissions/db/user-roles.js';
import { createUser } from './modules/permissions/db/users.js';
import { requestWake as _wakeRaw } from './request-wake.js';
import { writeSessionMessage as _writeRaw } from './session-manager.js';
import { requestStop } from './stop-work.js';

vi.mock('./session-manager.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./session-manager.js')>()),
  writeSessionMessage: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('./request-wake.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./request-wake.js')>()),
  requestWake: vi.fn().mockResolvedValue(true),
}));

const mockWrite = vi.mocked(_writeRaw);
const mockWake = vi.mocked(_wakeRaw);

const now = (): string => new Date().toISOString();

async function seed(
  policy: 'strict' | 'public',
  senderScope: 'all' | 'known',
  sessionMode: 'per-thread' | 'agent-shared' = 'per-thread',
): Promise<void> {
  await createAgentGroup({ id: 'ag-1', name: 'ag-1', folder: 'ag-1', agent_provider: null, created_at: now() });
  await getDb().run(
    `INSERT INTO messaging_groups (id, channel_type, platform_id, instance, name, is_group, unknown_sender_policy, created_at)
       VALUES ('mg-1', 'slack', 'C-1', 'slack', 'build', 1, ?, ?)`,
    policy,
    now(),
  );
  await getDb().run(
    `INSERT INTO messaging_group_agents (id, messaging_group_id, agent_group_id, engage_mode, sender_scope, ignored_message_policy, session_mode, priority, created_at)
       VALUES ('mga-1', 'mg-1', 'ag-1', 'mention', ?, 'drop', ?, 0, ?)`,
    senderScope,
    sessionMode,
    now(),
  );
  await getDb().run(
    `INSERT INTO sessions (id, agent_group_id, messaging_group_id, thread_id, status, created_at)
       VALUES ('sess-1', 'ag-1', 'mg-1', 'thread-9', 'active', ?)`,
    now(),
  );
  for (const id of ['slack:UMEMBER', 'slack:UOWNER', 'slack:USTRANGER']) {
    await createUser({ id, kind: 'slack', display_name: null, created_at: now() });
  }
  await addMember({ user_id: 'slack:UMEMBER', agent_group_id: 'ag-1', added_by: null, added_at: now() });
  await grantRole({
    user_id: 'slack:UOWNER',
    role: 'owner',
    agent_group_id: null,
    granted_by: null,
    granted_at: now(),
  });
}

async function sideEffectRows(): Promise<number> {
  const dropped = await getDb().get<{ n: number }>('SELECT count(*) AS n FROM unregistered_senders');
  const asks = await getDb().get<{ n: number }>('SELECT count(*) AS n FROM pending_sender_approvals');
  return (dropped?.n ?? 0) + (asks?.n ?? 0);
}

const press = (userId: string) => ({ sessionId: 'sess-1', userId, threadId: 'slack:C-1:thread-9', pressId: 'p1' });

describe('requestStop: a stop press, judged against the one session it names', () => {
  beforeEach(async () => {
    await initMigratedTestDb();
    mockWrite.mockClear();
    mockWake.mockClear();
  });
  afterEach(async () => {
    await closeDb();
  });

  it.each([
    ['a member who is not an admin', 'strict', 'all', 'slack:UMEMBER'],
    ['an owner', 'strict', 'all', 'slack:UOWNER'],
    ['a stranger in a public channel', 'public', 'all', 'slack:USTRANGER'],
  ] as const)('writes the stop into that session for %s, and wakes it', async (_who, policy, scope, userId) => {
    await seed(policy, scope);

    expect((await requestStop(press(userId))).status).toBe('requested');

    expect(mockWrite).toHaveBeenCalledOnce();
    const [agentGroupId, sessionId, message] = mockWrite.mock.calls[0]!;
    expect([agentGroupId, sessionId]).toEqual(['ag-1', 'sess-1']);
    expect(message).toMatchObject({
      kind: 'chat',
      trigger: 1,
      platformId: 'C-1',
      channelType: 'slack',
      threadId: 'slack:C-1:thread-9',
    });
    expect(JSON.parse(message.content)).toMatchObject({ text: '/kill', senderId: userId });
    expect(mockWake).toHaveBeenCalledOnce();
  });

  it.each([
    ['a stranger in a strict channel', 'strict', 'all'],
    ['a stranger on a wiring that admits only known senders', 'public', 'known'],
  ] as const)('refuses %s, writing nothing and asking no one', async (_who, policy, scope) => {
    await seed(policy, scope);

    expect(await requestStop(press('slack:USTRANGER'))).toEqual({ status: 'refused', reason: 'not_admitted' });
    expect(mockWrite).not.toHaveBeenCalled();
    expect(await sideEffectRows()).toBe(0);
  });

  it('in a session wired agent-shared, takes a stop only from an admin', async () => {
    await seed('strict', 'all', 'agent-shared');

    expect(await requestStop(press('slack:UMEMBER'))).toEqual({ status: 'refused', reason: 'command_denied' });
    expect((await requestStop({ ...press('slack:UOWNER'), pressId: 'p2' })).status).toBe('requested');
    expect(mockWrite).toHaveBeenCalledOnce();
  });

  it('refuses a session bound to no room: a press cannot say which room it speaks for', async () => {
    await seed('public', 'all');
    await getDb().run("UPDATE sessions SET messaging_group_id = NULL WHERE id = 'sess-1'");

    expect(await requestStop(press('slack:UOWNER'))).toEqual({ status: 'refused', reason: 'no_room' });
    expect(mockWrite).not.toHaveBeenCalled();
  });
});
