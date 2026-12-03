/**
 * Regression test for #2465 — approval-path `ncl destinations add/remove`
 * must hydrate every active session's `inbound.db` `destinations` table,
 * not just the central `agent_destinations` row.
 *
 * The approval handler in `dispatch.ts` re-enters `dispatch()` with
 * `caller: 'host'` after admin approval, so this test invokes dispatch
 * with the host caller — same code path as a real approval payload.
 */
import Database from 'better-sqlite3';
import fs from 'fs';
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../container-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../container-runner.js')>()),
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual('../../config.js');
  return { ...actual, DATA_DIR: TEST_DIR };
});

const { TEST_DIR } = vi.hoisted(() => ({ TEST_DIR: uniqueTmpRoot('test-cli-destinations') }));

import { closeDb, createAgentGroup, initMigratedTestDb } from '../../db/index.js';
import { createSession } from '../../db/sessions.js';
import { initSessionFolder } from '../../session-manager.js';
import { inboundDbPath } from '../../mailbox/sqlite/paths.js';
import { dispatch } from '../dispatch.js';
// Side-effect import: registers the `destinations-add` / `destinations-remove` commands.
import './destinations.js';

function now(): string {
  return new Date().toISOString();
}

function readSessionDestinations(agentGroupId: string, sessionId: string) {
  const db = new Database(inboundDbPath(agentGroupId, sessionId), { readonly: true });
  const rows = db.prepare('SELECT name, type, agent_group_id FROM destinations ORDER BY name').all() as Array<{
    name: string;
    type: string;
    agent_group_id: string | null;
  }>;
  db.close();
  return rows;
}

describe('destinations CLI custom ops project to inbound.db (#2465)', () => {
  const SOURCE = 'ag-source';
  const TARGET = 'ag-target';
  const SESSION_A = 'sess-source-1';
  const SESSION_B = 'sess-source-2';

  beforeEach(async () => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });

    await initMigratedTestDb();

    await createAgentGroup({ id: SOURCE, name: 'source', folder: 'source', agent_provider: null, created_at: now() });
    await createAgentGroup({ id: TARGET, name: 'target', folder: 'target', agent_provider: null, created_at: now() });

    // Two active sessions for the source agent — both must receive the
    // projected destination row. Fixing only the "newest" session is a
    // common regression shape, so the second session catches that.
    // Distinct threads per session: migration 049 folds NULLs, so two
    // active NULL/NULL rows on one agent group would be rejected at insert.
    for (const sid of [SESSION_A, SESSION_B]) {
      await createSession({
        id: sid,
        agent_group_id: SOURCE,
        messaging_group_id: null,
        thread_id: `thr-${sid}`,
        agent_provider: null,
        status: 'active',
        container_status: 'stopped',
        last_active: null,
        created_at: now(),
      });
      initSessionFolder(SOURCE, sid);
    }
  });

  afterEach(async () => {
    await closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('add: projects the new destination into every active session inbound.db', async () => {
    // Sanity: inbound.db starts with no destinations.
    expect(readSessionDestinations(SOURCE, SESSION_A)).toEqual([]);
    expect(readSessionDestinations(SOURCE, SESSION_B)).toEqual([]);

    // caller: 'host' is what the cli_command approval handler in dispatch.ts
    // uses when it re-enters dispatch after admin approval.
    const resp = await dispatch(
      {
        id: 'req-1',
        command: 'destinations-add',
        args: {
          agent_group_id: SOURCE,
          local_name: 'helper',
          target_type: 'agent',
          target_id: TARGET,
        },
      },
      { caller: 'host' },
    );

    expect(resp.ok).toBe(true);

    for (const sid of [SESSION_A, SESSION_B]) {
      const rows = readSessionDestinations(SOURCE, sid);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ name: 'helper', type: 'agent', agent_group_id: TARGET });
    }
  });

  it('remove: clears the destination from every active session inbound.db', async () => {
    await dispatch(
      {
        id: 'req-add',
        command: 'destinations-add',
        args: { agent_group_id: SOURCE, local_name: 'helper', target_type: 'agent', target_id: TARGET },
      },
      { caller: 'host' },
    );

    // Precondition: add succeeded and projected to both sessions.
    expect(readSessionDestinations(SOURCE, SESSION_A)).toHaveLength(1);
    expect(readSessionDestinations(SOURCE, SESSION_B)).toHaveLength(1);

    const resp = await dispatch(
      {
        id: 'req-remove',
        command: 'destinations-remove',
        args: { agent_group_id: SOURCE, local_name: 'helper' },
      },
      { caller: 'host' },
    );

    expect(resp.ok).toBe(true);
    expect(readSessionDestinations(SOURCE, SESSION_A)).toEqual([]);
    expect(readSessionDestinations(SOURCE, SESSION_B)).toEqual([]);
  });

  describe('a group-scoped agent listing destinations', () => {
    const agentCtx = {
      caller: 'agent' as const,
      sessionId: SESSION_A,
      agentGroupId: SOURCE,
      messagingGroupId: 'mg-source',
    };

    beforeEach(async () => {
      for (const [owner, localName, target] of [
        [SOURCE, 'own-peer', TARGET],
        [TARGET, 'foreign-peer', SOURCE],
      ]) {
        const added = await dispatch(
          {
            id: `req-seed-${localName}`,
            command: 'destinations-add',
            args: { agent_group_id: owner, local_name: localName, target_type: 'agent', target_id: target },
          },
          { caller: 'host' },
        );
        expect(added.ok).toBe(true);
      }
    });

    it('refuses a second spelling of --agent-group-id that names another group', async () => {
      const resp = await dispatch(
        {
          id: 'req-alias',
          command: 'destinations-list',
          args: { agent_group_id: SOURCE, 'agent-group-id': TARGET },
        },
        agentCtx,
      );

      expect(resp).toMatchObject({ ok: false, error: { code: 'invalid-args' } });
      expect(JSON.stringify(resp)).not.toContain('foreign-peer');
    });

    it('refuses an empty --agent-group-id, which the handler would read as no filter', async () => {
      const resp = await dispatch(
        { id: 'req-empty', command: 'destinations-list', args: { agent_group_id: '' } },
        agentCtx,
      );

      expect(resp).toMatchObject({ ok: false, error: { code: 'forbidden' } });
      expect(JSON.stringify(resp)).not.toContain('foreign-peer');
    });

    it.each([
      ['the hyphen spelling alone', { 'agent-group-id': SOURCE }],
      [
        'both spellings with one value, as an approval replays an auto-filled frame',
        {
          'agent-group-id': SOURCE,
          agent_group_id: SOURCE,
        },
      ],
    ])('lists only its own group for %s', async (_label, args) => {
      const resp = await dispatch({ id: 'req-own', command: 'destinations-list', args }, agentCtx);

      expect(resp.ok).toBe(true);
      const rows = (resp as { ok: true; data: Array<{ agent_group_id: string; local_name: string }> }).data;
      expect(rows.map((r) => [r.agent_group_id, r.local_name])).toEqual([[SOURCE, 'own-peer']]);
    });
  });
});
