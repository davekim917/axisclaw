import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { TEST_DIR } = vi.hoisted(() => ({ TEST_DIR: uniqueTmpRoot('test-groups-parity-check') }));

vi.mock('../../container-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../container-runner.js')>()),
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
  buildAgentGroupImage: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual('../../config.js');
  return { ...actual, DATA_DIR: TEST_DIR, GROUPS_DIR: `${TEST_DIR}/groups` };
});

import { createAgentGroup } from '../../db/agent-groups.js';
import { closeDb, getDb } from '../../db/connection.js';
import { ensureContainerConfig } from '../../db/container-configs.js';
import { initMigratedTestDb } from '../../db/index.js';
import { dispatch } from '../dispatch.js';
import './groups.js';

const now = () => new Date().toISOString();

describe('groups parity-check (read-only host-only diagnostic)', () => {
  const agentCtx = {
    caller: 'agent' as const,
    sessionId: 'sess-parity',
    agentGroupId: 'ag-src',
    messagingGroupId: 'mg-parity',
  };

  async function seedGroup(workgroup: string, id: string, folder: string, cfg: Record<string, unknown>): Promise<void> {
    await createAgentGroup({ id, name: folder, folder, agent_provider: null, created_at: now() });
    await getDb().run('UPDATE agent_groups SET workgroup_id = ? WHERE id = ?', workgroup, id);
    await ensureContainerConfig(id);
    fs.mkdirSync(`${TEST_DIR}/groups/${folder}`, { recursive: true });
    fs.writeFileSync(`${TEST_DIR}/groups/${folder}/container.json`, JSON.stringify(cfg) + '\n');
  }

  beforeEach(async () => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
    await initMigratedTestDb();
    await getDb().run('INSERT INTO workgroups (id, created_at) VALUES (?, ?)', 'wg-parity', now());
    await seedGroup('wg-parity', 'ag-src', 'src-group', {
      mcpServers: {},
      packages: { apt: [], npm: [] },
      onecliSecrets: ['secret-a'],
    });
    await seedGroup('wg-parity', 'ag-sib', 'sib-group', {
      mcpServers: {},
      packages: { apt: [], npm: [] },
      onecliSecrets: ['secret-a'],
    });
  });

  afterEach(async () => {
    await closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('runs directly on the host without creating an approval card and reports parity or drift', async () => {
    const clean = await dispatch(
      { id: 'req-parity-host', command: 'groups-parity-check', args: { source: 'src-group', sibling: 'sib-group' } },
      { caller: 'host' },
    );
    expect(clean).toMatchObject({
      ok: true,
      data: { source: 'src-group', sibling: 'sib-group', status: 'parity', drifts: [] },
    });

    fs.writeFileSync(
      `${TEST_DIR}/groups/sib-group/container.json`,
      JSON.stringify({ mcpServers: {}, packages: { apt: [], npm: [] }, onecliSecrets: [] }) + '\n',
    );
    const drifted = await dispatch(
      { id: 'req-parity-drift', command: 'groups-parity-check', args: { source: 'src-group', sibling: 'sib-group' } },
      { caller: 'host' },
    );
    expect(drifted).toMatchObject({ ok: true, data: { status: 'drift' } });
    if (drifted.ok) {
      expect((drifted.data as { drifts: unknown[] }).drifts.length).toBeGreaterThan(0);
    }
  });

  it.each(['group', 'global'] as const)(
    'fails fast with forbidden (no approval card) for a %s-scoped container agent',
    async (scope) => {
      await getDb().run('UPDATE container_configs SET cli_scope = ? WHERE agent_group_id = ?', scope, 'ag-src');
      const resp = await dispatch(
        {
          id: `req-parity-${scope}`,
          command: 'groups-parity-check',
          args: { source: 'src-group', sibling: 'sib-group' },
        },
        agentCtx,
      );
      expect(resp).toMatchObject({
        ok: false,
        error: { code: 'forbidden', message: expect.stringContaining('operator-only') },
      });
      const approvals = await getDb().get<{ n: number }>('SELECT COUNT(*) AS n FROM pending_approvals');
      expect(approvals?.n).toBe(0);
    },
  );
});
