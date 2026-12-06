import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../log.js', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
  setLogScrubber: vi.fn(),
  isSurvivableIoError: vi.fn(() => false),
}));

import { closeDb, createAgentGroup, getDb, initMigratedTestDb } from '../../db/index.js';
import { createUser } from '../../modules/permissions/db/users.js';
import { dispatch } from '../dispatch.js';
import './identities.js';

const hostCtx = { caller: 'host' as const };
const agentCtx = (agentGroupId: string) => ({
  caller: 'agent' as const,
  agentGroupId,
  sessionId: 'sess-1',
  messagingGroupId: 'mg-1',
});

beforeEach(async () => {
  await initMigratedTestDb();
  const now = new Date().toISOString();
  await createUser({ id: 'discord:U_MINA', kind: 'human', display_name: 'Mina', created_at: now });
  await createUser({ id: 'slack-north:U_MINA', kind: 'human', display_name: 'Mina', created_at: now });
  await createUser({ id: 'slack-south:U_MINA', kind: 'human', display_name: 'Mina', created_at: now });
  await createAgentGroup({
    id: 'ag-group',
    name: 'Group Scope',
    folder: 'group-scope',
    agent_provider: null,
    created_at: now,
  });
  await createAgentGroup({
    id: 'ag-global',
    name: 'Global Scope',
    folder: 'global-scope',
    agent_provider: null,
    created_at: now,
  });
  await getDb().run(
    `INSERT INTO container_configs (agent_group_id, cli_scope, updated_at)
     VALUES ('ag-group', 'group', ?), ('ag-global', 'global', ?)
     ON CONFLICT(agent_group_id) DO UPDATE SET cli_scope = excluded.cli_scope`,
    now,
    now,
  );
});

afterEach(async () => {
  await closeDb();
});

describe('ncl identities (host-only cross-platform identity links)', () => {
  it('lets the host operator link, merge, list, and unlink accounts while dissolving singletons', async () => {
    const linked = await dispatch(
      { id: '1', command: 'identities-link', args: { user: 'discord:U_MINA', with: 'slack-north:U_MINA' } },
      hostCtx,
    );
    expect(linked.ok).toBe(true);
    if (linked.ok) {
      expect(linked.data).toMatchObject({ userIds: ['discord:U_MINA', 'slack-north:U_MINA'] });
    }

    const merged = await dispatch(
      { id: '2', command: 'identities-link', args: { user: 'discord:U_MINA', with: 'slack-south:U_MINA' } },
      hostCtx,
    );
    expect(merged.ok).toBe(true);
    if (merged.ok) {
      expect(merged.data).toMatchObject({
        userIds: ['discord:U_MINA', 'slack-north:U_MINA', 'slack-south:U_MINA'],
      });
    }

    const listed = await dispatch({ id: '3', command: 'identities-list', args: {} }, hostCtx);
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      expect(listed.data).toEqual([
        expect.objectContaining({
          userIds: ['discord:U_MINA', 'slack-north:U_MINA', 'slack-south:U_MINA'],
        }),
      ]);
    }

    const unlinkedOne = await dispatch(
      { id: '4', command: 'identities-unlink', args: { user: 'slack-south:U_MINA' } },
      hostCtx,
    );
    expect(unlinkedOne.ok).toBe(true);
    if (unlinkedOne.ok) {
      expect(unlinkedOne.data).toEqual({
        unlinked: 'slack-south:U_MINA',
        remaining: ['discord:U_MINA', 'slack-north:U_MINA'],
      });
    }

    const dissolved = await dispatch(
      { id: '5', command: 'identities-unlink', args: { user: 'slack-north:U_MINA' } },
      hostCtx,
    );
    expect(dissolved.ok).toBe(true);
    if (dissolved.ok) {
      expect(dissolved.data).toEqual({ unlinked: 'slack-north:U_MINA', remaining: [] });
    }

    const empty = await dispatch({ id: '6', command: 'identities-list', args: {} }, hostCtx);
    expect(empty.ok).toBe(true);
    if (empty.ok) expect(empty.data).toEqual([]);
  });

  it('refuses link, unlink, and list from any container including global scope without creating agent approvals', async () => {
    for (const [label, groupId] of [
      ['group', 'ag-group'],
      ['global', 'ag-global'],
    ] as const) {
      const linkRes = await dispatch(
        {
          id: `link-${label}`,
          command: 'identities-link',
          args: { user: 'discord:U_MINA', with: 'slack-north:U_MINA' },
        },
        agentCtx(groupId),
      );
      expect(linkRes.ok).toBe(false);
      if (!linkRes.ok) expect(linkRes.error.message).toContain('operator-only');

      const unlinkRes = await dispatch(
        { id: `unlink-${label}`, command: 'identities-unlink', args: { user: 'discord:U_MINA' } },
        agentCtx(groupId),
      );
      expect(unlinkRes.ok).toBe(false);
      if (!unlinkRes.ok) expect(unlinkRes.error.message).toContain('operator-only');

      const listRes = await dispatch({ id: `list-${label}`, command: 'identities-list', args: {} }, agentCtx(groupId));
      expect(listRes.ok).toBe(false);
      if (!listRes.ok) expect(listRes.error.message).toContain('operator-only');
    }

    expect(await getDb().get<{ n: number }>('SELECT COUNT(*) AS n FROM user_identity_links')).toEqual({ n: 0 });
    expect(await getDb().get<{ n: number }>('SELECT COUNT(*) AS n FROM pending_approvals')).toEqual({ n: 0 });
  });

  it('rejects malformed platform user ids even when matching rows exist in users', async () => {
    const now = new Date().toISOString();
    for (const badId of ['bare-name', 'slack-north:', 'telegram:12345', 'slack-north:bad id', 'discord:a:b']) {
      await createUser({ id: badId, kind: 'human', display_name: 'Bad', created_at: now });
      const res = await dispatch(
        { id: `bad-${badId}`, command: 'identities-link', args: { user: badId, with: 'discord:U_MINA' } },
        hostCtx,
      );
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.message).toMatch(/Malformed platform user id/);
    }
    expect(await getDb().get<{ n: number }>('SELECT COUNT(*) AS n FROM user_identity_links')).toEqual({ n: 0 });
  });
});
