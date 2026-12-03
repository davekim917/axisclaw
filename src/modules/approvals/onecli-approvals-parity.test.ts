/**
 * OneCLI card posting through the host approval primitive keeps origin/main's decisions on two edges: a handler
 * stopped while the approver's DM is being looked up posts nothing and denies, and a gateway summary that cannot be
 * rendered still takes the no-approver deny with its own log line. In-memory central DB; the SDK and DM leaf are stubs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChannelDeliveryAdapter } from '../../delivery.js';
import type { MessagingGroup } from '../../types.js';

const sdk = vi.hoisted(() => ({
  callbacks: [] as ((request: Record<string, unknown>) => Promise<'approve' | 'deny'>)[],
}));

vi.mock('@onecli-sh/sdk', () => ({
  OneCLI: class {
    configureManualApproval(cb: (request: Record<string, unknown>) => Promise<'approve' | 'deny'>) {
      sdk.callbacks.push(cb);
      return { stop: () => undefined };
    }
  },
}));

const dm = vi.hoisted(() => ({ ensure: vi.fn(), channelType: vi.fn() }));
vi.mock('../permissions/user-dm.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../permissions/user-dm.js')>()),
  ensureUserDm: dm.ensure,
  resolveUserChannelType: dm.channelType,
}));

vi.mock('../../config.js', async () => ({
  ...(await vi.importActual<typeof import('../../config.js')>('../../config.js')),
  ONECLI_URL: 'https://onecli.test',
  ONECLI_API_KEY: 'test-key',
}));

import { closeDb, createAgentGroup, initMigratedTestDb } from '../../db/index.js';
import { getPendingApprovalsByAction } from '../../db/sessions.js';
import { log } from '../../log.js';
import { upsertUser } from '../permissions/db/users.js';
import { grantRole } from '../permissions/db/user-roles.js';
import { startOneCLIApprovalHandler, stopOneCLIApprovalHandler } from './onecli-approvals.js';

const ADMIN = 'slack:U0USERADMN';
const DM: MessagingGroup = {
  id: 'mg-dm',
  channel_type: 'slack',
  platform_id: 'slack:D0EXAMPLEA',
  instance: 'slack-acme',
  name: 'admin dm',
  is_group: 0,
  unknown_sender_policy: 'strict',
  created_at: '2026-09-01T00:00:00.000Z',
};

function request(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'req-parity-1',
    method: 'POST',
    url: 'https://api.example.com/v1/send',
    host: 'api.example.com',
    path: '/v1/send',
    headers: {},
    bodyPreview: '{}',
    agent: { id: 'onecli-agent', name: 'Acme', externalId: 'ag-1' },
    createdAt: '2026-09-01T00:00:00.000Z',
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
    timeoutSeconds: 300,
    ...extra,
  };
}

function adapter(): ChannelDeliveryAdapter & { deliver: ReturnType<typeof vi.fn> } {
  return { deliver: vi.fn().mockResolvedValue('slack-msg-1') } as unknown as ChannelDeliveryAdapter & {
    deliver: ReturnType<typeof vi.fn>;
  };
}

beforeEach(async () => {
  sdk.callbacks.length = 0;
  await initMigratedTestDb();
  await createAgentGroup({
    id: 'ag-1',
    name: 'Acme',
    folder: 'acme',
    agent_provider: null,
    created_at: new Date().toISOString(),
  });
  dm.ensure.mockReset();
  dm.channelType.mockReset();
  dm.channelType.mockImplementation(async (userId: string) => userId.slice(0, userId.indexOf(':')));
});

afterEach(async () => {
  stopOneCLIApprovalHandler();
  vi.restoreAllMocks();
  await closeDb();
});

describe('OneCLI card posting edges', () => {
  it('a handler stopped during the DM lookup posts nothing, records nothing and denies', async () => {
    await upsertUser({ id: ADMIN, kind: 'human', display_name: 'Admin', created_at: new Date().toISOString() });
    await grantRole({
      user_id: ADMIN,
      role: 'admin',
      agent_group_id: 'ag-1',
      granted_by: ADMIN,
      granted_at: new Date().toISOString(),
    });
    const a = adapter();
    dm.ensure.mockImplementation(async () => {
      stopOneCLIApprovalHandler();
      return DM;
    });
    startOneCLIApprovalHandler(a);

    expect(await sdk.callbacks[0]!(request())).toBe('deny');
    expect(a.deliver).not.toHaveBeenCalled();
    expect(await getPendingApprovalsByAction('onecli_credential')).toEqual([]);
  });

  it('an unrenderable summary with no approver still takes the no-approver deny and its log line', async () => {
    const warn = vi.spyOn(log, 'warn');
    const error = vi.spyOn(log, 'error');
    startOneCLIApprovalHandler(adapter());
    const unrenderable = request({ summary: { action: 'send', details: { length: 1 } } });

    expect(await sdk.callbacks[0]!(unrenderable)).toBe('deny');
    expect(warn.mock.calls.map((c) => c[0])).toContain('OneCLI approval auto-denied: no eligible approver');
    expect(error.mock.calls.map((c) => c[0])).not.toContain('OneCLI approval handler errored');
  });
});
