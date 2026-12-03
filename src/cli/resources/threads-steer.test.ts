import * as fs from 'fs';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual<typeof import('../../config.js')>('../../config.js');
  return { ...actual, DATA_DIR: TEST_DIR };
});

const { TEST_DIR } = vi.hoisted(() => ({ TEST_DIR: uniqueTmpRoot('test-threads-steer') }));

vi.mock('../../thread-steer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../thread-steer.js')>()),
  applySessionSteer: vi.fn(),
}));
vi.mock('../../request-wake.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../request-wake.js')>()),
  requestWake: vi.fn().mockResolvedValue(true),
}));

import { closeDb, createAgentGroup, getDb, initMigratedTestDb } from '../../db/index.js';
import { inboundDbPath } from '../../mailbox/sqlite/paths.js';
import { initSessionFolder } from '../../session-manager.js';
import { applySessionSteer as _steerRaw } from '../../thread-steer.js';
import { getDeliveryAction } from '../../delivery.js';
import { dispatch } from '../dispatch.js';
import '../delivery-action.js';
import { lookup } from '../registry.js';
import './threads.js';

const mockSteer = vi.mocked(_steerRaw);
const AT = '2026-06-01T00:00:00.000Z';
const BY = 'Relay for Alice';

async function steer(args: Record<string, unknown>) {
  const cmd = lookup('threads-steer')!;
  return cmd.handler(cmd.parseArgs(args), { caller: 'host' });
}

async function seedSession(
  id: string,
  agentGroupId: string,
  threadId: string,
  extra: { status?: string; lastActive?: string } = {},
): Promise<void> {
  await getDb().run(
    'INSERT INTO sessions (id, agent_group_id, messaging_group_id, thread_id, status, created_at, last_active) VALUES (?, ?, NULL, ?, ?, ?, ?)',
    id,
    agentGroupId,
    threadId,
    extra.status ?? 'active',
    AT,
    extra.lastActive ?? AT,
  );
}

beforeEach(async () => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  await initMigratedTestDb();
  for (const id of ['ag-1', 'ag-2']) {
    await createAgentGroup({ id, name: id, folder: id, agent_provider: null, created_at: AT });
  }
  mockSteer.mockResolvedValue({
    status: 202,
    body: { session_id: 'sess-a', message_id: 'm-1', echo_status: 'echoed' },
  });
});

afterEach(async () => {
  await closeDb();
  vi.clearAllMocks();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('ncl threads steer', () => {
  it('steers a named session under the label', async () => {
    await seedSession('sess-a', 'ag-1', 'T-1');
    const data = await steer({ session: 'sess-a', by: BY, text: 'Ship it.' });
    expect(data).toEqual({ session_id: 'sess-a', message_id: 'm-1', echo_status: 'echoed' });
    expect(mockSteer.mock.calls[0]!.slice(0, 2)).toEqual(['sess-a', { text: 'Ship it.', by: BY }]);
  });

  it.each(['as', 'key', 'thread'])(
    'takes no --%s: no identity, no caller-chosen key, no re-aimed target',
    async (flag) => {
      await seedSession('sess-a', 'ag-1', 'T-1');
      const resp = await dispatch(
        { id: '1', command: 'threads-steer', args: { session: 'sess-a', [flag]: 'x', by: BY, text: 'x' } },
        { caller: 'host' },
      );
      expect(resp).toMatchObject({ ok: false, error: { code: 'invalid-args' } });
      expect(!resp.ok && resp.error.message).toMatch(new RegExp(`^unknown flag --${flag}\\n`));
      expect(mockSteer).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['group', 'group'],
    ['agent_group_id', 'agent-group-id'],
    ['id', 'id'],
  ])('refuses a --%s alongside --session, which is the whole target', async (key, flag) => {
    await seedSession('sess-a', 'ag-1', 'T-1');
    const resp = await dispatch(
      { id: '1', command: 'threads-steer', args: { session: 'sess-a', [key]: 'ag-2', by: BY, text: 'x' } },
      { caller: 'host' },
    );
    expect(resp).toMatchObject({ ok: false });
    expect(!resp.ok && resp.error.message).toBe(`--${flag} is not accepted: --session is the whole target.`);
    expect(mockSteer).not.toHaveBeenCalled();
  });

  it("a refusal names the steer's reason and says nothing was sent", async () => {
    await seedSession('sess-a', 'ag-1', 'T-1');
    mockSteer.mockResolvedValueOnce({ status: 403, body: { error: 'command_denied', command: '/clear' } });
    await expect(steer({ session: 'sess-a', by: BY, text: 'x' })).rejects.toThrow(
      'Not steered: /clear is an admin command, and relayed words have no admin behind them.',
    );
  });

  it('any other failure says the outcome is unknown and to read the thread first', async () => {
    await seedSession('sess-a', 'ag-1', 'T-1');
    mockSteer.mockRejectedValueOnce(new Error('database is locked'));
    await expect(steer({ session: 'sess-a', by: BY, text: 'x' })).rejects.toThrow(
      'Outcome unknown for sess-a: database is locked. Read the thread before sending it again.',
    );
  });

  it('a retry through the real writer lands once, as a relay the writer marked, with no identity', async () => {
    const real = await vi.importActual<typeof import('../../thread-steer.js')>('../../thread-steer.js');
    mockSteer.mockImplementation(real.applySessionSteer);
    await seedSession('sess-real', 'ag-1', 'T-9');
    initSessionFolder('ag-1', 'sess-real');

    const first = await steer({ session: 'sess-real', by: BY, text: 'Ship it.' });
    const retry = await steer({ session: 'sess-real', by: BY, text: 'Ship it.' });

    expect(first).toMatchObject({ session_id: 'sess-real', echo_status: 'skipped_headless' });
    expect(retry).toEqual({
      session_id: 'sess-real',
      message_id: (first as { message_id: string }).message_id,
      already_sent: true,
    });
    const db = new Database(inboundDbPath('ag-1', 'sess-real'), { readonly: true });
    try {
      const rows = db.prepare("SELECT content FROM messages_in WHERE kind = 'chat'").all() as { content: string }[];
      expect(rows.map((r) => JSON.parse(r.content) as Record<string, unknown>)).toEqual([
        {
          text: 'Ship it.',
          sender: 'Relay for Alice (ncl threads steer)',
          _via: 'ncl',
        },
      ]);
    } finally {
      db.close();
    }
  });

  it('an agent caller is refused even at global cli scope', async () => {
    await seedSession('sess-a', 'ag-1', 'T-1');
    await getDb().run(
      "INSERT INTO container_configs (agent_group_id, cli_scope, updated_at) VALUES ('ag-2', 'global', ?)",
      AT,
    );
    const resp = await dispatch(
      { id: '1', command: 'threads-steer', args: { session: 'sess-a', by: BY, text: 'x' } },
      { caller: 'agent', sessionId: 'sess-x', agentGroupId: 'ag-2', messagingGroupId: 'mg-x' },
    );
    expect(resp).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(!resp.ok && resp.error.message).toContain('operator-only');
    expect(mockSteer).not.toHaveBeenCalled();
  });

  // The steer's echo posts in the owner's name with no approval card, so no container may start one at any scope.
  it.each(['disabled', 'group', 'global'])(
    "a container's ncl request at %s scope is refused on the agent transport, and nothing is steered",
    async (scope) => {
      await seedSession('sess-a', 'ag-1', 'T-1');
      await seedSession('sess-x', 'ag-2', 'T-2');
      initSessionFolder('ag-2', 'sess-x');
      await getDb().run(
        'INSERT INTO container_configs (agent_group_id, cli_scope, updated_at) VALUES (?, ?, ?)',
        'ag-2',
        scope,
        AT,
      );
      const session = (await getDb().get("SELECT * FROM sessions WHERE id = 'sess-x'")) as Parameters<
        NonNullable<ReturnType<typeof getDeliveryAction>>
      >[1];
      await getDeliveryAction('cli_request')!(
        {
          action: 'cli_request',
          requestId: 'req-steer',
          command: 'threads-steer',
          args: { session: 'sess-a', by: BY, text: 'x' },
        },
        session,
      );
      const db = new Database(inboundDbPath('ag-2', 'sess-x'), { readonly: true });
      try {
        const row = db.prepare("SELECT content FROM messages_in WHERE id = 'cli-resp-req-steer'").get() as {
          content: string;
        };
        expect(JSON.parse(row.content)).toMatchObject({
          type: 'cli_response',
          frame: { ok: false, error: { code: 'forbidden' } },
        });
      } finally {
        db.close();
      }
      expect(mockSteer).not.toHaveBeenCalled();
    },
  );
});
