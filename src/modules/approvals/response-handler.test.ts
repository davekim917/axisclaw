/**
 * Regression coverage for approval response authorization.
 *
 * Approval cards may be delivered to an admin DM, but the callback payload is
 * still untrusted input. The response handler must not dispatch sensitive
 * approval handlers merely because a response carries a valid questionId.
 */
import * as fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDb, initMigratedTestDb } from '../../db/index.js';
import { createAgentGroup } from '../../db/agent-groups.js';
import { createSession, createPendingApproval, getPendingApproval } from '../../db/sessions.js';
import { upsertUser } from '../permissions/db/users.js';
import { grantRole } from '../permissions/db/user-roles.js';

vi.mock('../../container-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../container-runner.js')>()),
  wakeContainer: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual('../../config.js');
  return { ...actual, DATA_DIR: TEST_DIR };
});

const { TEST_DIR } = vi.hoisted(() => ({ TEST_DIR: uniqueTmpRoot('test-approval-response-authz') }));

function now() {
  return new Date().toISOString();
}

beforeEach(async () => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  await initMigratedTestDb();

  await createAgentGroup({ id: 'ag-1', name: 'Agent', folder: 'agent', agent_provider: null, created_at: now() });
  await createSession({
    id: 'sess-1',
    agent_group_id: 'ag-1',
    messaging_group_id: null,
    thread_id: null,
    agent_provider: null,
    status: 'active',
    container_status: 'stopped',
    last_active: now(),
    created_at: now(),
  });
});

afterEach(async () => {
  await closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('approval response authorization', () => {
  it('ignores a valid approval id clicked by a non-admin user', async () => {
    const { registerApprovalHandler } = await import('./primitive.js');
    const { handleApprovalsResponse } = await import('./response-handler.js');
    const handler = vi.fn().mockResolvedValue(undefined);
    registerApprovalHandler('install_packages', handler);

    await createPendingApproval({
      approval_id: 'appr-1',
      session_id: 'sess-1',
      request_id: 'appr-1',
      action: 'install_packages',
      payload: JSON.stringify({ packages: ['left-pad'] }),
      created_at: now(),
      title: 'Install packages',
      options_json: JSON.stringify([]),
    });

    const claimed = await handleApprovalsResponse({
      questionId: 'appr-1',
      value: 'approve',
      userId: 'stranger',
      channelType: 'telegram',
      platformId: 'dm-stranger',
      threadId: null,
    });

    expect(claimed).toBe(true);
    expect(handler).not.toHaveBeenCalled();
    expect(await getPendingApproval('appr-1')).toBeDefined();
  });

  it('allows an owner/admin click to dispatch the registered approval handler', async () => {
    await upsertUser({ id: 'telegram:owner', kind: 'telegram', display_name: 'Owner', created_at: now() });
    await grantRole({
      user_id: 'telegram:owner',
      role: 'owner',
      agent_group_id: null,
      granted_by: null,
      granted_at: now(),
    });

    const { registerApprovalHandler } = await import('./primitive.js');
    const { handleApprovalsResponse } = await import('./response-handler.js');
    const handler = vi.fn().mockResolvedValue(undefined);
    registerApprovalHandler('install_packages_allowed', handler);

    await createPendingApproval({
      approval_id: 'appr-2',
      session_id: 'sess-1',
      request_id: 'appr-2',
      action: 'install_packages_allowed',
      payload: JSON.stringify({ packages: ['left-pad'] }),
      created_at: now(),
      title: 'Install packages',
      options_json: JSON.stringify([]),
    });

    const claimed = await handleApprovalsResponse({
      questionId: 'appr-2',
      value: 'approve',
      userId: 'owner',
      channelType: 'telegram',
      platformId: 'dm-owner',
      threadId: null,
    });

    expect(claimed).toBe(true);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ userId: 'telegram:owner' }));
    expect(await getPendingApproval('appr-2')).toBeUndefined();
  });

  it('allows global admins to resolve approvals without a session-scoped agent group', async () => {
    await upsertUser({
      id: 'telegram:global-admin',
      kind: 'telegram',
      display_name: 'Global Admin',
      created_at: now(),
    });
    await grantRole({
      user_id: 'telegram:global-admin',
      role: 'admin',
      agent_group_id: null,
      granted_by: null,
      granted_at: now(),
    });

    const { registerApprovalHandler } = await import('./primitive.js');
    const { handleApprovalsResponse } = await import('./response-handler.js');
    const handler = vi.fn().mockResolvedValue(undefined);
    registerApprovalHandler('global_admin_allowed', handler);

    await createPendingApproval({
      approval_id: 'appr-3',
      session_id: 'sess-1',
      agent_group_id: null,
      request_id: 'appr-3',
      action: 'global_admin_allowed',
      payload: JSON.stringify({ packages: ['left-pad'] }),
      created_at: now(),
      title: 'Install packages',
      options_json: JSON.stringify([]),
    });

    const claimed = await handleApprovalsResponse({
      questionId: 'appr-3',
      value: 'approve',
      userId: 'global-admin',
      channelType: 'telegram',
      platformId: 'dm-global-admin',
      threadId: null,
    });

    expect(claimed).toBe(true);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(await getPendingApproval('appr-3')).toBeUndefined();
  });

  it('keeps an approval pending when an authorized click carries an unknown value', async () => {
    await upsertUser({ id: 'discord:owner', kind: 'discord', display_name: 'Owner', created_at: now() });
    await grantRole({
      user_id: 'discord:owner',
      role: 'owner',
      agent_group_id: null,
      granted_by: null,
      granted_at: now(),
    });

    const { registerApprovalHandler } = await import('./primitive.js');
    const { handleApprovalsResponse } = await import('./response-handler.js');
    const handler = vi.fn().mockResolvedValue(undefined);
    registerApprovalHandler('malformed_value_guard', handler);

    await createPendingApproval({
      approval_id: 'appr-malformed',
      session_id: 'sess-1',
      request_id: 'appr-malformed',
      action: 'malformed_value_guard',
      payload: JSON.stringify({}),
      created_at: now(),
      title: 'Approval',
      options_json: JSON.stringify([]),
    });

    const claimed = await handleApprovalsResponse({
      questionId: 'appr-malformed',
      value: '0\n0',
      userId: 'owner',
      channelType: 'discord',
      platformId: 'dm-owner',
      threadId: null,
    });

    expect(claimed).toBe(true);
    expect(handler).not.toHaveBeenCalled();
    expect(await getPendingApproval('appr-malformed')).toBeDefined();
  });

  it('an approval with approver_user_id is resolvable by that user, not a non-assignee', async () => {
    const { registerApprovalHandler } = await import('./primitive.js');
    const { handleApprovalsResponse } = await import('./response-handler.js');
    const handler = vi.fn().mockResolvedValue(undefined);
    registerApprovalHandler('assigned_approver_action', handler);

    await createPendingApproval({
      approval_id: 'appr-4',
      session_id: 'sess-1',
      request_id: 'appr-4',
      action: 'assigned_approver_action',
      payload: JSON.stringify({}),
      created_at: now(),
      title: 'Assigned approval',
      options_json: JSON.stringify([]),
      approver_user_id: 'telegram:dana',
    });

    // A non-assignee (no global/owner role) cannot resolve it.
    await handleApprovalsResponse({
      questionId: 'appr-4',
      value: 'approve',
      userId: 'stranger',
      channelType: 'telegram',
      platformId: 'dm-stranger',
      threadId: null,
    });
    expect(handler).not.toHaveBeenCalled();
    expect(await getPendingApproval('appr-4')).toBeDefined();

    // The named approver resolves it.
    await handleApprovalsResponse({
      questionId: 'appr-4',
      value: 'approve',
      userId: 'dana',
      channelType: 'telegram',
      platformId: 'dm-dana',
      threadId: null,
    });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(await getPendingApproval('appr-4')).toBeUndefined();
  });

  it('an approval naming someone else refuses an admin of the group, and the owner resolves it', async () => {
    const { registerApprovalHandler } = await import('./primitive.js');
    const { handleApprovalsResponse } = await import('./response-handler.js');
    const handler = vi.fn().mockResolvedValue(undefined);
    registerApprovalHandler('addressed_action', handler);
    for (const [id, role, scope] of [
      ['telegram:owner', 'owner', null],
      ['telegram:gale', 'admin', 'ag-1'],
    ] as const) {
      await upsertUser({ id, kind: 'telegram', display_name: id, created_at: now() });
      await grantRole({ user_id: id, role, agent_group_id: scope, granted_by: null, granted_at: now() });
    }
    await createPendingApproval({
      approval_id: 'appr-5',
      session_id: 'sess-1',
      request_id: 'appr-5',
      action: 'addressed_action',
      payload: JSON.stringify({}),
      created_at: now(),
      title: 'Addressed approval',
      options_json: JSON.stringify([]),
      approver_user_id: 'telegram:dana',
    });
    const press = (userId: string) =>
      handleApprovalsResponse({
        questionId: 'appr-5',
        value: 'approve',
        userId,
        channelType: 'telegram',
        platformId: `dm-${userId}`,
        threadId: null,
      });

    await press('gale');
    expect(handler).not.toHaveBeenCalled();
    expect(await getPendingApproval('appr-5')).toBeDefined();

    await press('owner');
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ userId: 'telegram:owner' }));
    expect(await getPendingApproval('appr-5')).toBeUndefined();
  });
});

describe('answering an approval twice', () => {
  it('runs the handler once when a CLI answer races a click still applying it', async () => {
    await upsertUser({ id: 'telegram:owner', kind: 'telegram', display_name: 'Owner', created_at: now() });
    await grantRole({
      user_id: 'telegram:owner',
      role: 'owner',
      agent_group_id: null,
      granted_by: null,
      granted_at: now(),
    });

    const { registerApprovalHandler } = await import('./primitive.js');
    const { handleApprovalsResponse, resolveApprovalFromHost } = await import('./response-handler.js');
    let release!: () => void;
    const handler = vi
      .fn()
      .mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)))
      .mockResolvedValue(undefined);
    registerApprovalHandler('install_packages_raced', handler);
    await createPendingApproval({
      approval_id: 'appr-race',
      session_id: 'sess-1',
      request_id: 'appr-race',
      action: 'install_packages_raced',
      payload: JSON.stringify({ packages: ['left-pad'] }),
      created_at: now(),
      title: 'Install packages',
      options_json: JSON.stringify([]),
    });

    const click = handleApprovalsResponse({
      questionId: 'appr-race',
      value: 'approve',
      userId: 'owner',
      channelType: 'telegram',
      platformId: 'dm-owner',
      threadId: null,
    });
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));

    const cli = await resolveApprovalFromHost('appr-race', 'approve', 'telegram:owner');
    release();
    await click;

    expect(cli).toEqual({ resolved: false, error: 'Approval appr-race was already answered by someone else.' });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('tells a second clicker the card was already answered', async () => {
    await upsertUser({ id: 'telegram:owner', kind: 'telegram', display_name: 'Owner', created_at: now() });
    await grantRole({
      user_id: 'telegram:owner',
      role: 'owner',
      agent_group_id: null,
      granted_by: null,
      granted_at: now(),
    });

    const { registerApprovalHandler } = await import('./primitive.js');
    const { handleApprovalsResponse } = await import('./response-handler.js');
    let release!: () => void;
    registerApprovalHandler(
      'install_packages_double',
      vi
        .fn()
        .mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)))
        .mockResolvedValue(undefined),
    );
    await createPendingApproval({
      approval_id: 'appr-double',
      session_id: 'sess-1',
      request_id: 'appr-double',
      action: 'install_packages_double',
      payload: JSON.stringify({ packages: ['left-pad'] }),
      created_at: now(),
      title: 'Install packages',
      options_json: JSON.stringify([]),
    });
    const click = (replyToClicker?: (text: string) => Promise<void>) =>
      handleApprovalsResponse({
        questionId: 'appr-double',
        value: 'approve',
        userId: 'owner',
        channelType: 'telegram',
        platformId: 'dm-owner',
        threadId: null,
        replyToClicker,
      });

    const first = click();
    await vi.waitFor(() => expect(release).toBeDefined());
    const replyToClicker = vi.fn().mockResolvedValue(undefined);
    await click(replyToClicker);
    release();
    await first;

    expect(replyToClicker).toHaveBeenCalledWith('Someone already answered this card. Your click did not count.');
  });
});
