/**
 * Regression test for #2525 — `ncl groups delete` must cascade dependent
 * rows in FK order so the final `DELETE FROM agent_groups` succeeds even
 * when the group has sessions, destinations, approvals, role grants, etc.
 *
 * The bug pre-fix: the generic single-table DELETE handler ran a bare
 * `DELETE FROM agent_groups WHERE id = ?` which always failed with a
 * `SQLITE_CONSTRAINT_FOREIGNKEY` when anything pointed at the group.
 *
 * The approval handler in `dispatch.ts` re-enters `dispatch()` with
 * `caller: 'host'` after admin approval, so the test invokes dispatch
 * with the host caller — same code path a real approval would take.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';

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
  return {
    ...actual,
    DATA_DIR: TEST_DIR,
    GROUPS_DIR: `${TEST_DIR}/groups`,
  };
});

const { TEST_DIR } = vi.hoisted(() => ({ TEST_DIR: uniqueTmpRoot('test-cli-groups') }));

import { closeDb, createAgentGroup, getRawDb, initMigratedTestDb } from '../../db/index.js';
import { createSession } from '../../db/sessions.js';
import { recordDeliveryAttempt } from '../../db/coordination.js';
import { addDeniedModel } from '../../db/denied-models.js';
import { killContainer } from '../../container-runner.js';
import { dispatch } from '../dispatch.js';
import { applyExclusionPrune, planExclusionPrune } from '../../plugin-exclusion-prune.js';
import { readContainerConfig } from '../../container-config.js';
import { readFleetMcpServers } from '../../fleet-mcp-servers.js';
import { DEFAULT_FLEET_MCP_SERVERS } from '../../fleet-mcp-default-servers.js';
import { CODEX_FAMILY_DEFAULTS } from '../../flag-parser.js';
import {
  ensureContainerConfig,
  getContainerConfig,
  updateContainerConfigJson,
  updateContainerConfigScalars,
} from '../../db/container-configs.js';
import { isSiblingBoundField } from '../../sibling-parity.js';
// Side-effect import: registers the `groups-*` commands (including delete).
import './groups.js';

// The public export seeds no fleet MCP servers; src/fleet-mcp-default-servers.test.ts keeps the seed non-empty here.
const itSeeded = it.skipIf(Object.keys(DEFAULT_FLEET_MCP_SERVERS).length === 0);

function now(): string {
  return new Date().toISOString();
}

function count(sql: string, ...params: unknown[]): number {
  return (
    getRawDb()
      .prepare(sql)
      .get(...params) as { c: number }
  ).c;
}

describe('groups CLI delete cascades dependent rows (#2525)', () => {
  beforeEach(async () => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });

    await initMigratedTestDb();
  });

  afterEach(async () => {
    await closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('deletes a group with sessions, destinations, approvals, members, roles, and wirings', async () => {
    const GID = 'ag-victim';
    const SID = 'sess-victim-1';
    const MGID = 'mg-1';
    const UID = 'tg:42';

    await createAgentGroup({ id: GID, name: 'victim', folder: 'victim', agent_provider: null, created_at: now() });
    await createSession({
      id: SID,
      agent_group_id: GID,
      messaging_group_id: null,
      thread_id: null,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: now(),
    });

    const db = getRawDb();

    // Direct inserts for the dependent tables. Keeps the fixture minimal —
    // we only need rows that establish FK relationships, not full domain
    // entities.
    db.prepare(`INSERT INTO users (id, kind, display_name, created_at) VALUES (?, 'telegram', 'someone', ?)`).run(
      UID,
      now(),
    );
    db.prepare(
      `INSERT INTO messaging_groups (id, channel_type, platform_id, instance, name, is_group, unknown_sender_policy, created_at)
       VALUES (?, 'telegram', 'tg-1', 'telegram', 'chat', 1, 'strict', ?)`,
    ).run(MGID, now());

    db.prepare(
      `INSERT INTO agent_destinations (agent_group_id, local_name, target_type, target_id, created_at)
       VALUES (?, 'chan', 'channel', ?, ?)`,
    ).run(GID, MGID, now());

    db.prepare(
      `INSERT INTO pending_questions (question_id, session_id, message_out_id, title, options_json, created_at)
       VALUES (?, ?, 'mout-1', 'q', '[]', ?)`,
    ).run('q-1', SID, now());

    db.prepare(
      `INSERT INTO pending_approvals (approval_id, session_id, request_id, action, payload, created_at, agent_group_id, status, title, options_json)
       VALUES (?, ?, 'req-1', 'cli_command', '{}', ?, ?, 'pending', '', '[]')`,
    ).run('pa-1', SID, now(), GID);

    db.prepare(
      `INSERT INTO pending_sender_approvals (id, messaging_group_id, agent_group_id, sender_identity, sender_name, original_message, approver_user_id, created_at)
       VALUES ('psa-1', ?, ?, 'tg:99', 'them', '{}', ?, ?)`,
    ).run(MGID, GID, UID, now());

    db.prepare(
      `INSERT INTO pending_channel_approvals (messaging_group_id, agent_group_id, original_message, approver_user_id, created_at)
       VALUES (?, ?, '{}', ?, ?)`,
    ).run(MGID, GID, UID, now());

    db.prepare(
      `INSERT INTO messaging_group_agents (id, messaging_group_id, agent_group_id, engage_mode, sender_scope, ignored_message_policy, session_mode, priority, created_at)
       VALUES ('mga-1', ?, ?, 'mention', 'all', 'drop', 'shared', 0, ?)`,
    ).run(MGID, GID, now());

    db.prepare(
      `INSERT INTO agent_group_members (user_id, agent_group_id, added_by, added_at) VALUES (?, ?, NULL, ?)`,
    ).run(UID, GID, now());

    db.prepare(
      `INSERT INTO user_roles (user_id, role, agent_group_id, granted_by, granted_at) VALUES (?, 'admin', ?, NULL, ?)`,
    ).run(UID, GID, now());

    // The agent's ncl execution ledger is retained on a terminal signal rather
    // than a clock, so a claim the group delete leaves behind never expires.
    db.prepare(
      `INSERT INTO cli_request_executions (session_id, request_id, command, status, response, claimed_at, completed_at)
       VALUES (?, 'cli-1-abcdef', 'tasks-create', 'done', '{"id":"cli-1-abcdef","ok":true,"data":1}', ?, ?)`,
    ).run(SID, now(), now());

    // Container config row exercises the ON DELETE CASCADE on container_configs.
    db.prepare(
      `INSERT INTO container_configs
         (agent_group_id, provider, model, effort, image_tag, assistant_name, max_messages_per_prompt,
          skills, mcp_servers, packages_apt, packages_npm, additional_mounts, cli_scope, updated_at)
       VALUES (?, NULL, NULL, NULL, NULL, NULL, NULL, '"all"', '{}', '[]', '[]', '[]', 'group', ?)`,
    ).run(GID, now());

    const resp = await dispatch({ id: 'req-del', command: 'groups-delete', args: { id: GID } }, { caller: 'host' });

    expect(resp.ok).toBe(true);
    const data = (resp as { ok: true; data: { deleted: string; removed: Record<string, number> } }).data;
    expect(data.deleted).toBe(GID);
    expect(data.removed).toMatchObject({
      sessions: 1,
      pending_questions: 1,
      pending_approvals: 1,
      agent_destinations_owned: 1,
      agent_destinations_pointing: 0,
      pending_sender_approvals: 1,
      pending_channel_approvals: 1,
      messaging_group_agents: 1,
      agent_group_members: 1,
      user_roles: 1,
      container_configs: 1,
      cli_request_executions: 1,
    });

    // The group and every dependent row must be gone.
    expect(count('SELECT COUNT(*) AS c FROM agent_groups WHERE id = ?', GID)).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM sessions WHERE agent_group_id = ?', GID)).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM pending_questions WHERE session_id = ?', SID)).toBe(0);
    expect(
      count('SELECT COUNT(*) AS c FROM pending_approvals WHERE agent_group_id = ? OR session_id = ?', GID, SID),
    ).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM agent_destinations WHERE agent_group_id = ?', GID)).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM pending_sender_approvals WHERE agent_group_id = ?', GID)).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM pending_channel_approvals WHERE agent_group_id = ?', GID)).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM messaging_group_agents WHERE agent_group_id = ?', GID)).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM agent_group_members WHERE agent_group_id = ?', GID)).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM user_roles WHERE agent_group_id = ?', GID)).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM container_configs WHERE agent_group_id = ?', GID)).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM cli_request_executions WHERE session_id = ?', SID)).toBe(0);

    // Unrelated tables untouched.
    expect(count('SELECT COUNT(*) AS c FROM users WHERE id = ?', UID)).toBe(1);
    expect(count('SELECT COUNT(*) AS c FROM messaging_groups WHERE id = ?', MGID)).toBe(1);
  });

  it('removes polymorphic agent_destinations that point at the deleted group', async () => {
    const A = 'ag-a';
    const B = 'ag-b';
    await createAgentGroup({ id: A, name: 'a', folder: 'a', agent_provider: null, created_at: now() });
    await createAgentGroup({ id: B, name: 'b', folder: 'b', agent_provider: null, created_at: now() });

    const db = getRawDb();

    // B has a destination pointing at A. target_id is polymorphic — no FK
    // constraint enforces it, so without explicit cleanup the row would
    // dangle after A is deleted.
    db.prepare(
      `INSERT INTO agent_destinations (agent_group_id, local_name, target_type, target_id, created_at)
       VALUES (?, 'sibling', 'agent', ?, ?)`,
    ).run(B, A, now());

    const resp = await dispatch({ id: 'req-del-a', command: 'groups-delete', args: { id: A } }, { caller: 'host' });

    expect(resp.ok).toBe(true);
    const data = (resp as { ok: true; data: { removed: Record<string, number> } }).data;
    expect(data.removed.agent_destinations_pointing).toBe(1);

    // A is gone, B remains, and B's stale destination is cleaned up.
    expect(count('SELECT COUNT(*) AS c FROM agent_groups WHERE id = ?', A)).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM agent_groups WHERE id = ?', B)).toBe(1);
    expect(count('SELECT COUNT(*) AS c FROM agent_destinations WHERE agent_group_id = ?', B)).toBe(0);
  });

  it('two overlapping deletes for the same group: one succeeds, the other refuses instead of a hollow cascade', async () => {
    // github Codex review, PR #437, groups.ts:218: the awaited existence
    // check before the transaction is a fast-path UX check, not the
    // authoritative one — two overlapping approved `groups delete` calls for
    // the same id can both pass it. Without a re-check INSIDE the
    // transaction, the second caller's cascade runs against an
    // already-deleted row: every DELETE matches 0 rows, and it would report
    // `{ ok: true, data: { removed: {...all zeros} } }` as if it succeeded.
    const GID = 'ag-race';
    await createAgentGroup({ id: GID, name: 'race', folder: 'race', agent_provider: null, created_at: now() });

    const [first, second] = await Promise.all([
      dispatch({ id: 'req-del-race-1', command: 'groups-delete', args: { id: GID } }, { caller: 'host' }),
      dispatch({ id: 'req-del-race-2', command: 'groups-delete', args: { id: GID } }, { caller: 'host' }),
    ]);

    const outcomes = [first, second];
    const succeeded = outcomes.filter((o) => o.ok);
    const failed = outcomes.filter((o) => !o.ok) as { ok: false; error: { code: string; message: string } }[];

    // Exactly one lands; the other gets the same documented not-found error
    // a delete against an unknown id gets — never a silent no-op success.
    expect(succeeded).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect(failed[0].error.message).toMatch(/not found/i);

    // The one that landed actually removed the row.
    expect(count('SELECT COUNT(*) AS c FROM agent_groups WHERE id = ?', GID)).toBe(0);
  });

  it('returns a handler error for an unknown group id', async () => {
    const resp = await dispatch(
      { id: 'req-missing', command: 'groups-delete', args: { id: 'ag-does-not-exist' } },
      { caller: 'host' },
    );

    expect(resp.ok).toBe(false);
    expect((resp as { ok: false; error: { code: string; message: string } }).error.code).toBe('handler-error');
    expect((resp as { ok: false; error: { code: string; message: string } }).error.message).toMatch(/not found/i);
  });

  it('refuses to delete a paired sibling — leaves twin intact and surfaces the error', async () => {
    const SEED = 'ag-seed';
    const TWIN = 'ag-seed-codex';
    const WG = 'example-retail';
    const db = getRawDb();
    await createAgentGroup({ id: SEED, name: 'seed', folder: 'seed', agent_provider: null, created_at: now() });
    await createAgentGroup({
      id: TWIN,
      name: 'seed-codex',
      folder: 'seed-codex',
      agent_provider: null,
      created_at: now(),
    });
    // Workgroups row must exist before workgroup_id FK can be set.
    db.prepare(`INSERT INTO workgroups (id, onecli_secrets, created_at) VALUES (?, '[]', ?)`).run(WG, now());
    // Bind both to the same workgroup (the migration-036 invariant)
    db.prepare('UPDATE agent_groups SET workgroup_id = ? WHERE id IN (?, ?)').run(WG, SEED, TWIN);

    const resp = await dispatch(
      { id: 'req-del-seed', command: 'groups-delete', args: { id: SEED } },
      { caller: 'host' },
    );

    // Pre-flight refused before the transaction ran.
    expect(resp.ok).toBe(false);
    expect((resp as { ok: false; error: { code: string; message: string } }).error.code).toBe('handler-error');
    expect((resp as { ok: false; error: { code: string; message: string } }).error.message).toMatch(
      /paired in workgroup/,
    );
    expect((resp as { ok: false; error: { code: string; message: string } }).error.message).toContain(TWIN);

    // Both agents AND the workgroup row survive.
    expect(count('SELECT COUNT(*) AS c FROM agent_groups WHERE id = ?', SEED)).toBe(1);
    expect(count('SELECT COUNT(*) AS c FROM agent_groups WHERE id = ?', TWIN)).toBe(1);
    expect(count('SELECT COUNT(*) AS c FROM workgroups WHERE id = ?', WG)).toBe(1);
  });

  it('cleans up the orphan workgroups row when deleting an unpaired agent', async () => {
    const SOLO = 'ag-solo';
    const WG = 'solo';
    const db = getRawDb();
    await createAgentGroup({ id: SOLO, name: 'solo', folder: 'solo', agent_provider: null, created_at: now() });
    // Seed the workgroups row as migration-036 would for a solo agent.
    db.prepare(`INSERT INTO workgroups (id, onecli_secrets, created_at) VALUES (?, '[]', ?)`).run(WG, now());
    db.prepare('UPDATE agent_groups SET workgroup_id = ? WHERE id = ?').run(WG, SOLO);

    const resp = await dispatch(
      { id: 'req-del-solo', command: 'groups-delete', args: { id: SOLO } },
      { caller: 'host' },
    );

    expect(resp.ok).toBe(true);
    const data = (resp as { ok: true; data: { removed: Record<string, number> } }).data;
    expect(data.removed.workgroups).toBe(1);
    expect(count('SELECT COUNT(*) AS c FROM agent_groups WHERE id = ?', SOLO)).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM workgroups WHERE id = ?', WG)).toBe(0);
  });

  it("deleting a group removes its sessions' delivery_attempts rows", async () => {
    // Delivery retry counts (migration 071) are keyed to the session and have
    // no cascading foreign key. Only a delivery loop clears one, and a deleted
    // session has none — so the cascade is the last thing that can.
    const GID = 'ag-attempts';
    const SID = 'sess-attempts-1';

    await createAgentGroup({ id: GID, name: 'attempts', folder: 'attempts', agent_provider: null, created_at: now() });
    await createSession({
      id: SID,
      agent_group_id: GID,
      messaging_group_id: null,
      thread_id: null,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: now(),
    });
    await recordDeliveryAttempt({
      messageId: 'out-doomed',
      sessionId: SID,
      now: now(),
      nextAttemptAt: null,
      error: 'boom',
    });

    const resp = await dispatch(
      { id: 'req-del-attempts', command: 'groups-delete', args: { id: GID } },
      { caller: 'host' },
    );

    expect(resp.ok).toBe(true);
    const data = (resp as { ok: true; data: { removed: Record<string, number> } }).data;
    expect(data.removed.delivery_attempts).toBe(1);
    expect(count('SELECT COUNT(*) AS c FROM delivery_attempts WHERE session_id = ?', SID)).toBe(0);
  });
});

describe('groups CLI resource config', () => {
  beforeEach(async () => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
    await initMigratedTestDb();
  });

  afterEach(async () => {
    await closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('test_groups_config_update_persists_file_canonical_resources', async () => {
    const id = 'ag-resource-test';
    const folder = 'resource-test';
    await createAgentGroup({ id, name: folder, folder, agent_provider: null, created_at: now() });
    getRawDb()
      .prepare(
        `INSERT INTO container_configs
           (agent_group_id, provider, model, effort, image_tag, assistant_name, max_messages_per_prompt,
            skills, mcp_servers, packages_apt, packages_npm, additional_mounts, cli_scope, updated_at)
         VALUES (?, NULL, NULL, NULL, NULL, NULL, NULL, '"all"', '{}', '[]', '[]', '[]', 'group', ?)`,
      )
      .run(id, now());
    const groupDir = `${TEST_DIR}/groups/${folder}`;
    fs.mkdirSync(groupDir, { recursive: true });
    fs.writeFileSync(
      `${groupDir}/container.json`,
      JSON.stringify({ mcpServers: {}, packages: { apt: [], npm: [] }, additionalMounts: [], skills: 'all' }, null, 2) +
        '\n',
    );

    const response = await dispatch(
      {
        id: 'req-resource-update',
        command: 'groups-config-update',
        args: {
          id,
          memory_request_mb: 5120,
          memory_limit_mb: 5120,
          memory_swap_limit_mb: 5120,
          cpus: 2,
          pids_limit: 768,
        },
      },
      { caller: 'host' },
    );

    expect(response.ok).toBe(true);
    expect(readContainerConfig(folder).resources).toEqual({
      memory: { requestMb: 5120, limitMb: 5120, memorySwapLimitMb: 5120 },
      cpus: 2,
      pidsLimit: 768,
    });
    expect((response as { ok: true; data: Record<string, unknown> }).data.effective_resources).toEqual({
      memory: { requestMb: 5120, limitMb: 5120, memorySwapLimitMb: 5120 },
      cpus: 2,
      pidsLimit: 768,
    });
  });

  it('test_groups_config_get_reports_declared_and_effective_security', async () => {
    // A privilege-weakening override in container.json must be visible to the
    // normal config audit. Reporting only the docker args at spawn time hides
    // a narrowed capDrop or a disabled no-new-privileges from every operator.
    const id = 'ag-security-audit';
    const folder = 'security-audit';
    await createAgentGroup({ id, name: folder, folder, agent_provider: null, created_at: now() });
    getRawDb()
      .prepare(
        `INSERT INTO container_configs
           (agent_group_id, provider, model, effort, image_tag, assistant_name, max_messages_per_prompt,
            skills, mcp_servers, packages_apt, packages_npm, additional_mounts, cli_scope, updated_at)
         VALUES (?, NULL, NULL, NULL, NULL, NULL, NULL, '"all"', '{}', '[]', '[]', '[]', 'group', ?)`,
      )
      .run(id, now());
    const groupDir = `${TEST_DIR}/groups/${folder}`;
    fs.mkdirSync(groupDir, { recursive: true });
    fs.writeFileSync(
      `${groupDir}/container.json`,
      JSON.stringify(
        {
          mcpServers: {},
          packages: { apt: [], npm: [] },
          additionalMounts: [],
          skills: 'all',
          security: { capDrop: [], capAdd: ['SYS_ADMIN'], noNewPrivileges: false },
        },
        null,
        2,
      ) + '\n',
    );

    const response = await dispatch(
      { id: 'req-security-get', command: 'groups-config-get', args: { id } },
      { caller: 'host' },
    );

    expect(response.ok).toBe(true);
    const data = (response as { ok: true; data: Record<string, unknown> }).data;
    expect(data.security).toEqual({ capDrop: [], capAdd: ['SYS_ADMIN'], noNewPrivileges: false });
    expect(data.effective_security).toEqual({ capDrop: [], capAdd: ['SYS_ADMIN'], noNewPrivileges: false });
  });

  it('test_groups_config_get_reports_safe_effective_security_when_undeclared', async () => {
    const id = 'ag-security-default';
    const folder = 'security-default';
    await createAgentGroup({ id, name: folder, folder, agent_provider: null, created_at: now() });
    getRawDb()
      .prepare(
        `INSERT INTO container_configs
           (agent_group_id, provider, model, effort, image_tag, assistant_name, max_messages_per_prompt,
            skills, mcp_servers, packages_apt, packages_npm, additional_mounts, cli_scope, updated_at)
         VALUES (?, NULL, NULL, NULL, NULL, NULL, NULL, '"all"', '{}', '[]', '[]', '[]', 'group', ?)`,
      )
      .run(id, now());
    const groupDir = `${TEST_DIR}/groups/${folder}`;
    fs.mkdirSync(groupDir, { recursive: true });
    fs.writeFileSync(
      `${groupDir}/container.json`,
      JSON.stringify({ mcpServers: {}, packages: { apt: [], npm: [] }, additionalMounts: [], skills: 'all' }, null, 2) +
        '\n',
    );

    const response = await dispatch(
      { id: 'req-security-get-default', command: 'groups-config-get', args: { id } },
      { caller: 'host' },
    );

    expect(response.ok).toBe(true);
    const data = (response as { ok: true; data: Record<string, unknown> }).data;
    expect(data.security).toBeNull();
    expect(data.effective_security).toEqual({ capDrop: ['ALL'], capAdd: [], noNewPrivileges: true });
  });

  it('refuses a family name whose target is denied and names the matched denial', async () => {
    const id = 'ag-deny-family';
    const folder = 'deny-family';
    await createAgentGroup({ id, name: folder, folder, agent_provider: null, created_at: now() });
    getRawDb()
      .prepare(
        `INSERT INTO container_configs
           (agent_group_id, provider, model, effort, image_tag, assistant_name, max_messages_per_prompt,
            skills, mcp_servers, packages_apt, packages_npm, additional_mounts, cli_scope, updated_at)
         VALUES (?, 'codex', NULL, NULL, NULL, NULL, NULL, '"all"', '{}', '[]', '[]', '[]', 'group', ?)`,
      )
      .run(id, now());
    fs.mkdirSync(`${TEST_DIR}/groups/${folder}`, { recursive: true });
    fs.writeFileSync(`${TEST_DIR}/groups/${folder}/container.json`, JSON.stringify({ provider: 'codex' }));
    await addDeniedModel('codex', CODEX_FAMILY_DEFAULTS.sol, 'no sol');

    const response = await dispatch(
      { id: 'req-deny-family', command: 'groups-config-update', args: { id, model: 'sol' } },
      { caller: 'host' },
    );

    expect(response.ok).toBe(false);
    const message = JSON.stringify(response);
    expect(message).toContain(`matches denied \\"${CODEX_FAMILY_DEFAULTS.sol}\\"`);
    expect(message).toContain(`--slug ${CODEX_FAMILY_DEFAULTS.sol}`);
  });

  it('stores an OpenCode registry alias as typed and refuses an unknown word with the short names', async () => {
    const id = 'ag-opencode-alias';
    const folder = 'opencode-alias';
    await createAgentGroup({ id, name: folder, folder, agent_provider: null, created_at: now() });
    getRawDb()
      .prepare(
        `INSERT INTO container_configs
           (agent_group_id, provider, model, effort, image_tag, assistant_name, max_messages_per_prompt,
            skills, mcp_servers, packages_apt, packages_npm, additional_mounts, cli_scope, updated_at)
         VALUES (?, 'opencode2', NULL, NULL, NULL, NULL, NULL, '"all"', '{}', '[]', '[]', '[]', 'group', ?)`,
      )
      .run(id, now());
    fs.mkdirSync(`${TEST_DIR}/groups/${folder}`, { recursive: true });
    fs.writeFileSync(`${TEST_DIR}/groups/${folder}/container.json`, JSON.stringify({ provider: 'opencode2' }));

    const ok = await dispatch(
      { id: 'req-opencode-alias', command: 'groups-config-update', args: { id, model: 'Savant' } },
      { caller: 'host' },
    );
    expect(ok.ok).toBe(true);
    expect((await getContainerConfig(id))?.model).toBe('Savant');

    await addDeniedModel('opencode', 'subq/subq-savant-latest', 'not yet');
    const denied = await dispatch(
      { id: 'req-opencode-denied', command: 'groups-config-update', args: { id, model: ' savant ' } },
      { caller: 'host' },
    );
    expect(denied.ok).toBe(false);
    expect(JSON.stringify(denied)).toContain('matches denied \\"subq/subq-savant-latest\\"');
    const deniedSlug = await dispatch(
      {
        id: 'req-opencode-denied-slug',
        command: 'groups-config-update',
        args: { id, model: 'subq/subq-savant-latest' },
      },
      { caller: 'host' },
    );
    expect(JSON.stringify(deniedSlug)).toContain('is denied for provider \\"opencode2\\"');

    const cleared = await dispatch(
      {
        id: 'req-opencode-cleared',
        command: 'groups-config-update',
        args: { id, provider: '', model: 'opencode-go/glm-5' },
      },
      { caller: 'host' },
    );
    expect(JSON.stringify(cleared)).toContain('unknown model: opencode-go/glm-5');

    const refused = await dispatch(
      { id: 'req-opencode-unknown', command: 'groups-config-update', args: { id, model: 'savnt' } },
      { caller: 'host' },
    );
    expect(refused.ok).toBe(false);
    expect(JSON.stringify(refused)).toContain('unknown model: savnt');
    expect(JSON.stringify(refused)).toContain('savant (subq/subq-savant-latest)');
  });

  it('takes a model-only update for a default Claude group with no provider stored anywhere', async () => {
    const id = 'ag-claude-default-model';
    const folder = 'claude-default-model';
    await createAgentGroup({ id, name: folder, folder, agent_provider: null, created_at: now() });
    getRawDb()
      .prepare(
        `INSERT INTO container_configs
           (agent_group_id, provider, model, effort, image_tag, assistant_name, max_messages_per_prompt,
            skills, mcp_servers, packages_apt, packages_npm, additional_mounts, cli_scope, updated_at)
         VALUES (?, NULL, NULL, NULL, NULL, NULL, NULL, '"all"', '{}', '[]', '[]', '[]', 'group', ?)`,
      )
      .run(id, now());
    fs.mkdirSync(`${TEST_DIR}/groups/${folder}`, { recursive: true });
    const response = await dispatch(
      { id: 'req-claude-default-model', command: 'groups-config-update', args: { id, model: 'sonnet' } },
      { caller: 'host' },
    );
    expect(response.ok).toBe(true);
  });

  it('test_groups_config_update_mirrors_runtime_scalars_into_container_json', async () => {
    // The spawn path and the in-container runner read provider/model/effort
    // from container.json; the DB row only feeds flag vocabulary and
    // task-flag validation. Writing the DB alone left a group booting its
    // OLD provider while `config get` reported the new one.
    const id = 'ag-provider-mirror';
    const folder = 'provider-mirror';
    await createAgentGroup({ id, name: folder, folder, agent_provider: null, created_at: now() });
    getRawDb()
      .prepare(
        `INSERT INTO container_configs
           (agent_group_id, provider, model, effort, image_tag, assistant_name, max_messages_per_prompt,
            skills, mcp_servers, packages_apt, packages_npm, additional_mounts, cli_scope, updated_at)
         VALUES (?, 'codex', 'gpt-5.6-sol', 'high', NULL, NULL, NULL, '"all"', '{}', '[]', '[]', '[]', 'group', ?)`,
      )
      .run(id, now());
    const groupDir = `${TEST_DIR}/groups/${folder}`;
    fs.mkdirSync(groupDir, { recursive: true });
    fs.writeFileSync(
      `${groupDir}/container.json`,
      JSON.stringify({
        provider: 'codex',
        mcpServers: {},
        packages: { apt: [], npm: [] },
        additionalMounts: [],
        skills: 'all',
        onecliSecrets: ['Keep-Me'],
      }) + '\n',
    );

    const response = await dispatch(
      {
        id: 'req-provider-mirror',
        command: 'groups-config-update',
        args: { id, provider: 'claude', model: 'claude-fable-5[1m]', effort: 'high' },
      },
      { caller: 'host' },
    );
    expect(response.ok).toBe(true);

    const file = readContainerConfig(folder);
    expect(file.provider).toBe('claude');
    expect(file.model).toBe('claude-fable-5[1m]');
    expect(file.effort).toBe('high');
    // Unrelated operator-owned fields survive the mirror.
    expect(file.onecliSecrets).toEqual(['Keep-Me']);
    // DB projection still updated too.
    expect((await getContainerConfig(id))?.provider).toBe('claude');
  });

  it('test_groups_config_update_without_runtime_scalars_leaves_provider_alone', async () => {
    const id = 'ag-no-mirror';
    const folder = 'no-mirror';
    await createAgentGroup({ id, name: folder, folder, agent_provider: null, created_at: now() });
    getRawDb()
      .prepare(
        `INSERT INTO container_configs
           (agent_group_id, provider, model, effort, image_tag, assistant_name, max_messages_per_prompt,
            skills, mcp_servers, packages_apt, packages_npm, additional_mounts, cli_scope, updated_at)
         VALUES (?, 'codex', NULL, NULL, NULL, NULL, NULL, '"all"', '{}', '[]', '[]', '[]', 'group', ?)`,
      )
      .run(id, now());
    const groupDir = `${TEST_DIR}/groups/${folder}`;
    fs.mkdirSync(groupDir, { recursive: true });
    fs.writeFileSync(
      `${groupDir}/container.json`,
      JSON.stringify({ provider: 'codex', mcpServers: {}, packages: { apt: [], npm: [] }, skills: 'all' }) + '\n',
    );

    const response = await dispatch(
      { id: 'req-no-mirror', command: 'groups-config-update', args: { id, assistant_name: 'Renamed' } },
      { caller: 'host' },
    );
    expect(response.ok).toBe(true);
    expect(readContainerConfig(folder).provider).toBe('codex');
    // assistant_name IS mirrored — the spawn path reads it from the file, so
    // a DB-only write would silently keep the old name (same trap as provider).
    expect(readContainerConfig(folder).assistantName).toBe('Renamed');
  });

  it("drops the previous provider's providerConfig on a switch, so a Codex group can move to agy", async () => {
    const id = 'ag-codex-to-agy';
    const folder = 'codex-to-agy';
    await createAgentGroup({ id, name: folder, folder, agent_provider: null, created_at: now() });
    await ensureContainerConfig(id);
    const groupDir = `${TEST_DIR}/groups/${folder}`;
    fs.mkdirSync(groupDir, { recursive: true });
    fs.writeFileSync(
      `${groupDir}/container.json`,
      JSON.stringify({
        provider: 'codex',
        providerConfig: { reasoning_effort: 'high' },
        mcpServers: {},
        packages: { apt: [], npm: [] },
        skills: 'all',
      }) + '\n',
    );

    const rename = await dispatch(
      { id: 'req-same-provider', command: 'groups-config-update', args: { id, provider: 'codex' } },
      { caller: 'host' },
    );
    expect(rename.ok).toBe(true);
    expect(readContainerConfig(folder).providerConfig).toEqual({ reasoning_effort: 'high' });

    const response = await dispatch(
      {
        id: 'req-codex-to-agy',
        command: 'groups-config-update',
        args: { id, provider: 'agy', model: 'gemini-4-neon' },
      },
      { caller: 'host' },
    );
    expect(response.ok).toBe(true);
    const config = readContainerConfig(folder);
    expect(config.provider).toBe('agy');
    expect(config.model).toBe('gemini-4-neon');
    expect(config.providerConfig).toBeUndefined();
  });

  it('keeps providerConfig when the requested provider differs from the stored one only in case', async () => {
    const id = 'ag-codex-case';
    const folder = 'codex-case';
    await createAgentGroup({ id, name: folder, folder, agent_provider: null, created_at: now() });
    await ensureContainerConfig(id);
    const groupDir = `${TEST_DIR}/groups/${folder}`;
    fs.mkdirSync(groupDir, { recursive: true });
    const providerConfig = { reasoning_effort: 'high', max_concurrent_threads_per_session: 4 };
    fs.writeFileSync(
      `${groupDir}/container.json`,
      JSON.stringify({
        provider: 'Codex',
        providerConfig,
        mcpServers: {},
        packages: { apt: [], npm: [] },
        skills: 'all',
      }) + '\n',
    );

    const response = await dispatch(
      { id: 'req-codex-case', command: 'groups-config-update', args: { id, provider: 'codex' } },
      { caller: 'host' },
    );

    expect(response.ok).toBe(true);
    expect(readContainerConfig(folder).providerConfig).toEqual(providerConfig);
  });

  it('test_groups_config_add_mcp_server_accepts_a_remote_http_url', async () => {
    const id = 'ag-remote-mcp';
    const folder = 'remote-mcp';
    await createAgentGroup({ id, name: folder, folder, agent_provider: null, created_at: now() });
    await ensureContainerConfig(id);
    const groupDir = `${TEST_DIR}/groups/${folder}`;
    fs.mkdirSync(groupDir, { recursive: true });
    fs.writeFileSync(
      `${groupDir}/container.json`,
      JSON.stringify({ mcpServers: {}, packages: { apt: [], npm: [] }, skills: 'all' }) + '\n',
    );

    const response = await dispatch(
      {
        id: 'req-remote-mcp',
        command: 'groups-config-add-mcp-server',
        args: {
          id,
          name: 'datafold',
          url: 'https://app.datafold.com/mcp/',
          headers: JSON.stringify({ Authorization: 'Key onecli-managed' }),
        },
      },
      { caller: 'host' },
    );
    expect(response.ok).toBe(true);

    // Dual-write: container.json is what the spawn reads, the DB row is the
    // projection `groups config get` reports.
    expect(readContainerConfig(folder).mcpServers.datafold).toEqual({
      type: 'http',
      url: 'https://app.datafold.com/mcp/',
      headers: { Authorization: 'Key onecli-managed' },
    });
    expect(JSON.parse((await getContainerConfig(id))!.mcp_servers).datafold).toMatchObject({ type: 'http' });
  });

  // Round three: `config update --status-subtext off` wrote the file but
  // `config get` never reported it, so an operator could not tell a deliberate
  // opt-out from a group riding the default without reading container.json.
  it('test_groups_config_get_reports_status_subtext_stored_and_effective', async () => {
    const id = 'ag-subtext-visible';
    const folder = 'subtext-visible';
    await createAgentGroup({ id, name: folder, folder, agent_provider: null, created_at: now() });
    await ensureContainerConfig(id);

    const before = await dispatch({ id: 'req-st-1', command: 'groups-config-get', args: { id } }, { caller: 'host' });
    expect(before.ok).toBe(true);
    // Riding the default: nothing stored, effective ON.
    const beforeData = (before as { ok: true; data: Record<string, unknown> }).data;
    expect(beforeData.status_subtext).toBeNull();
    expect(beforeData.effective_status_subtext).toBe(true);

    const off = await dispatch(
      { id: 'req-st-2', command: 'groups-config-update', args: { id, 'status-subtext': 'off' } },
      { caller: 'host' },
    );
    expect(off.ok).toBe(true);

    const after = await dispatch({ id: 'req-st-3', command: 'groups-config-get', args: { id } }, { caller: 'host' });
    // A deliberate opt-out is now distinguishable from the default.
    const afterData = (after as { ok: true; data: Record<string, unknown> }).data;
    expect(afterData.status_subtext).toBe(false);
    expect(afterData.effective_status_subtext).toBe(false);
  });

  it('test_groups_config_add_mcp_server_rejects_an_unsafe_remote_url', async () => {
    const id = 'ag-remote-mcp-bad';
    const folder = 'remote-mcp-bad';
    await createAgentGroup({ id, name: folder, folder, agent_provider: null, created_at: now() });
    await ensureContainerConfig(id);

    const insecure = await dispatch(
      {
        id: 'req-remote-mcp-http',
        command: 'groups-config-add-mcp-server',
        args: { id, name: 'insecure', url: 'http://example.com/mcp' },
      },
      { caller: 'host' },
    );
    expect(insecure.ok).toBe(false);
    expect(JSON.stringify(insecure)).toMatch(/must use HTTPS/);

    const leaky = await dispatch(
      {
        id: 'req-remote-mcp-header',
        command: 'groups-config-add-mcp-server',
        args: {
          id,
          name: 'leaky',
          url: 'https://example.com/mcp',
          headers: JSON.stringify({ Authorization: 'Bearer real-token' }),
        },
      },
      { caller: 'host' },
    );
    expect(leaky.ok).toBe(false);
    expect(JSON.stringify(leaky)).toMatch(/onecli-managed/);

    // Nothing was written on either rejection.
    expect(JSON.parse((await getContainerConfig(id))!.mcp_servers)).toEqual({});
  });

  it('test_groups_create_timezone_lands_in_the_db_row_not_only_container_json', async () => {
    // initGroupFilesystem deliberately skips the container_configs insert, so
    // without an explicit stamp the scalar write here updates zero rows — the
    // container would get the requested zone while host-side scheduling kept
    // following the install one until the next startup backfill.
    const response = await dispatch(
      {
        id: 'req-create-tz',
        command: 'groups-create',
        args: { folder: 'created-with-tz', name: 'Created With TZ', timezone: 'Europe/Lisbon' },
      },
      { caller: 'host' },
    );
    expect(response.ok).toBe(true);
    if (!response.ok) return;

    const created = response.data as { id: string; folder: string };
    expect((await getContainerConfig(created.id))?.timezone).toBe('Europe/Lisbon');
    expect(readContainerConfig(created.folder).timezone).toBe('Europe/Lisbon');
  });

  it('test_groups_config_update_timezone_dual_writes_and_clears', async () => {
    // Same trap as provider: scheduling reads the DB row, the container's TZ
    // env comes from container.json. A one-sided write splits the two.
    const id = 'ag-timezone';
    const folder = 'timezone-group';
    await createAgentGroup({ id, name: folder, folder, agent_provider: null, created_at: now() });
    await ensureContainerConfig(id);
    const groupDir = `${TEST_DIR}/groups/${folder}`;
    fs.mkdirSync(groupDir, { recursive: true });
    fs.writeFileSync(
      `${groupDir}/container.json`,
      JSON.stringify({ mcpServers: {}, packages: { apt: [], npm: [] }, skills: 'all' }) + '\n',
    );

    const set = await dispatch(
      { id: 'req-tz-set', command: 'groups-config-update', args: { id, timezone: 'Europe/Lisbon' } },
      { caller: 'host' },
    );
    expect(set.ok).toBe(true);
    expect((await getContainerConfig(id))?.timezone).toBe('Europe/Lisbon');
    expect(readContainerConfig(folder).timezone).toBe('Europe/Lisbon');

    // `--timezone ""` clears both sides back to the install default.
    const clear = await dispatch(
      { id: 'req-tz-clear', command: 'groups-config-update', args: { id, timezone: '' } },
      { caller: 'host' },
    );
    expect(clear.ok).toBe(true);
    expect((await getContainerConfig(id))?.timezone).toBeNull();
    expect(readContainerConfig(folder).timezone).toBeUndefined();
  });

  it('test_groups_config_update_rejects_a_fixed_offset_and_canonicalizes_an_alias', async () => {
    const id = 'ag-timezone-canon';
    const folder = 'timezone-canon';
    await createAgentGroup({ id, name: folder, folder, agent_provider: null, created_at: now() });
    await ensureContainerConfig(id);
    const groupDir = `${TEST_DIR}/groups/${folder}`;
    fs.mkdirSync(groupDir, { recursive: true });
    fs.writeFileSync(
      `${groupDir}/container.json`,
      JSON.stringify({ mcpServers: {}, packages: { apt: [], npm: [] }, skills: 'all' }) + '\n',
    );

    // Intl accepts all of these; POSIX TZ reads them differently — "+01:00"
    // with the opposite sign, "CST" as a zero-offset abbreviation, and
    // "europe/lisbon" is not a zoneinfo path at all, since the lookup is a
    // case-sensitive file path. None of these depends on which tzdata the
    // machine carries, unlike a retired alias such as Asia/Calcutta, which is
    // pruned on some hosts and shipped on others.
    for (const bad of ['+01:00', '-05:00', 'CST', 'EST', 'europe/lisbon']) {
      const rejected = await dispatch(
        { id: `req-tz-${bad}`, command: 'groups-config-update', args: { id, timezone: bad } },
        { caller: 'host' },
      );
      expect(rejected.ok).toBe(false);
      expect(JSON.stringify(rejected)).toMatch(/invalid --timezone/);
    }
    expect((await getContainerConfig(id))?.timezone).toBeNull();

    // A spelling the zone database has is stored VERBATIM — no ICU rewriting.
    // That is the whole point: ICU maps Asia/Kolkata onto Asia/Calcutta, whose
    // file some hosts prune, so storing the resolved name would have handed
    // the container a zone it cannot open. Which aliases exist varies by
    // machine, so drive the case off the database rather than assuming.
    const zoneExists = (tz: string): boolean => fs.existsSync(path.join('/usr/share/zoneinfo', tz));
    const shipped = ['Europe/Lisbon', 'Asia/Tokyo', 'Asia/Kolkata', 'Europe/Kyiv'].filter(zoneExists);
    expect(shipped.length).toBeGreaterThan(0);
    for (const typed of shipped) {
      const ok = await dispatch(
        { id: `req-tz-canon-${typed}`, command: 'groups-config-update', args: { id, timezone: typed } },
        { caller: 'host' },
      );
      expect(ok.ok).toBe(true);
      expect((await getContainerConfig(id))?.timezone).toBe(typed);
      expect(readContainerConfig(folder).timezone).toBe(typed);
    }
  });

  it('test_groups_config_update_rejects_a_non_iana_timezone', async () => {
    const id = 'ag-timezone-bad';
    const folder = 'timezone-bad';
    await createAgentGroup({ id, name: folder, folder, agent_provider: null, created_at: now() });
    await ensureContainerConfig(id);

    const response = await dispatch(
      { id: 'req-tz-bad', command: 'groups-config-update', args: { id, timezone: 'Not/AZone' } },
      { caller: 'host' },
    );
    expect(response.ok).toBe(false);
    expect(JSON.stringify(response)).toMatch(/invalid --timezone/);
    expect((await getContainerConfig(id))?.timezone).toBeNull();
  });

  it('test_legacy_gitnexus_key_is_behaviorally_inert', () => {
    const folder = 'legacy-gitnexus';
    const groupDir = `${TEST_DIR}/groups/${folder}`;
    fs.mkdirSync(groupDir, { recursive: true });
    const base = { mcpServers: {}, packages: { apt: [], npm: [] }, additionalMounts: [], skills: 'all' };

    fs.writeFileSync(`${groupDir}/container.json`, JSON.stringify({ ...base, gitnexusInjectAgentsMd: true }));
    expect(readContainerConfig(folder).gitnexusInjectAgentsMd).toBe(true);
    fs.writeFileSync(`${groupDir}/container.json`, JSON.stringify({ ...base, gitnexusInjectAgentsMd: false }));
    expect(readContainerConfig(folder).gitnexusInjectAgentsMd).toBe(false);
    expect(isSiblingBoundField('gitnexusInjectAgentsMd')).toBe(false);
  });

  it('test_current_config_generators_do_not_emit_gitnexus_fields', () => {
    const generatorSources = [
      fs.readFileSync(new URL('../../../scripts/init-first-agent.ts', import.meta.url), 'utf8'),
      fs.readFileSync(new URL('../../../setup/migrate-v2/groups.ts', import.meta.url), 'utf8'),
    ];
    for (const source of generatorSources) {
      expect(source).not.toMatch(/gitnexusInjectAgentsMd|GITNEXUS_INJECT_AGENTS_MD/);
    }
  });
});

describe('groups config add-mount / remove-mount (host-only)', () => {
  beforeEach(async () => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
    await initMigratedTestDb();
  });
  afterEach(async () => {
    await closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('adds a mount idempotently and removes it (host caller)', async () => {
    const GID = 'ag-mount';
    await createAgentGroup({ id: GID, name: 'm', folder: 'm', agent_provider: null, created_at: now() });
    await ensureContainerConfig(GID);
    const groupDir = `${TEST_DIR}/groups/m`;
    fs.mkdirSync(groupDir, { recursive: true });
    fs.writeFileSync(
      `${groupDir}/container.json`,
      JSON.stringify({ mcpServers: {}, packages: { apt: [], npm: [] }, additionalMounts: [], skills: 'all' }, null, 2) +
        '\n',
    );
    const args = { id: GID, host: '/data/.gmail-mcp', container: '/home/node/.gmail-mcp', ro: true };

    const add = await dispatch({ id: 'r1', command: 'groups-config-add-mount', args }, { caller: 'host' });
    expect(add.ok).toBe(true);
    const expectedMounts = [{ hostPath: '/data/.gmail-mcp', containerPath: '/home/node/.gmail-mcp', readonly: true }];
    expect(JSON.parse((await getContainerConfig(GID))!.additional_mounts)).toEqual(expectedMounts);
    expect(readContainerConfig('m').additionalMounts).toEqual(expectedMounts);

    // idempotent: a second add does not duplicate
    await dispatch({ id: 'r2', command: 'groups-config-add-mount', args }, { caller: 'host' });
    expect(JSON.parse((await getContainerConfig(GID))!.additional_mounts)).toHaveLength(1);
    expect(readContainerConfig('m').additionalMounts).toHaveLength(1);

    const rm = await dispatch(
      {
        id: 'r3',
        command: 'groups-config-remove-mount',
        args: { id: GID, host: '/data/.gmail-mcp', container: '/home/node/.gmail-mcp' },
      },
      { caller: 'host' },
    );
    expect(rm.ok).toBe(true);
    expect(JSON.parse((await getContainerConfig(GID))!.additional_mounts)).toEqual([]);
    expect(readContainerConfig('m').additionalMounts).toEqual([]);
  });
});

describe('groups config update --provider (host-only)', () => {
  beforeEach(async () => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
    await initMigratedTestDb();
    await createAgentGroup({ id: 'ag-prov', name: 'p', folder: 'p', agent_provider: null, created_at: now() });
    await ensureContainerConfig('ag-prov');
    fs.mkdirSync(`${TEST_DIR}/groups/p`, { recursive: true });
    fs.writeFileSync(
      `${TEST_DIR}/groups/p/container.json`,
      JSON.stringify({ mcpServers: {}, packages: { apt: [], npm: [] }, skills: 'all', provider: 'claude' }) + '\n',
    );
  });
  afterEach(async () => {
    await closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it.each([
    { 'provider-fallback': 'OpenCode2' },
    { 'fallback-provider': 'opencode2' },
    { providerFallback: { provider: 'OPENCODE2' } },
  ])('refuses an opencode2 fallback before applying other CLI updates: %j', async (fallback) => {
    const file = `${TEST_DIR}/groups/p/container.json`;
    const before = fs.readFileSync(file, 'utf8');
    const row = await getContainerConfig('ag-prov');
    const result = await dispatch(
      { id: 'r-fallback', command: 'groups-config-update', args: { id: 'ag-prov', provider: 'codex', ...fallback } },
      { caller: 'host' },
    );
    expect(result).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/opencode2.*providerFallback/) },
    });
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(await getContainerConfig('ag-prov')).toEqual(row);
  });

  it('refuses a container caller outright, with no approval card, and lets the host switch', async () => {
    const agent = { caller: 'agent' as const, sessionId: 'sess-p', agentGroupId: 'ag-prov', messagingGroupId: 'mg-p' };
    const refused = await dispatch(
      { id: 'r-agent', command: 'groups-config-update', args: { id: 'ag-prov', provider: 'agy' } },
      agent,
    );
    expect(refused).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(getRawDb().prepare('SELECT COUNT(*) AS n FROM pending_approvals').get()).toEqual({ n: 0 });
    expect(readContainerConfig('p').provider).toBe('claude');

    const host = await dispatch(
      { id: 'r-host', command: 'groups-config-update', args: { id: 'ag-prov', provider: 'codex' } },
      { caller: 'host' },
    );
    expect(host.ok).toBe(true);
    expect(readContainerConfig('p').provider).toBe('codex');
  });
});

describe('groups restart from inside a container', () => {
  beforeEach(async () => {
    vi.mocked(killContainer).mockClear();
    await initMigratedTestDb();
    for (const id of ['ag-self', 'ag-other']) {
      await createAgentGroup({ id, name: id, folder: id, agent_provider: null, created_at: now() });
      await ensureContainerConfig(id);
    }
  });
  afterEach(closeDb);

  it('stops the calling session at once, with no approval card, and never another group', async () => {
    const agent = { caller: 'agent' as const, sessionId: 'sess-1', agentGroupId: 'ag-self', messagingGroupId: 'mg-1' };
    const own = await dispatch({ id: 'r-own', command: 'groups-restart', args: {} }, agent);
    expect(own).toMatchObject({ ok: true, data: { restarted: 1 } });
    const other = await dispatch({ id: 'r-other', command: 'groups-restart', args: { id: 'ag-other' } }, agent);
    expect(other).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    const rebuild = await dispatch({ id: 'r-rebuild', command: 'groups-restart', args: { rebuild: true } }, agent);
    expect(rebuild).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    getRawDb().prepare("UPDATE container_configs SET cli_scope = 'global' WHERE agent_group_id = 'ag-self'").run();
    const global = await dispatch({ id: 'r-global', command: 'groups-restart', args: { id: 'ag-other' } }, agent);
    expect(global).toMatchObject({ ok: false, error: { message: 'an agent restarts only its own container' } });
    expect(vi.mocked(killContainer).mock.calls.map(([id]) => id)).toEqual(['sess-1']);
    expect(count('SELECT COUNT(*) AS c FROM pending_approvals')).toBe(0);
  });
});

// Cases 9, 10, 14 live in the sibling file groups-create-folder-reuse.test.ts
// (adopted from upstream, unique-tmp-root fixed — see that file's header).

// Cases 11, 12 — re-derived against `mcpServerPluginOwner` directly (upstream's
// `groups-plugin-guard.test.ts` is not adopted: it imports `templates/manifest.ts`
// and `templates/extension.ts`, both absent, and most of its cases are restamp
// cases this theme defers). Same refusal messages as upstream's guard-site
// commit (6b08907a7).
describe('plugin-owned MCP server guard on config add/remove-mcp-server (cases 11, 12)', () => {
  beforeEach(async () => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
    await initMigratedTestDb();
  });
  afterEach(async () => {
    await closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  async function seedGroupWithPluginServer(folder: string, id: string) {
    await createAgentGroup({ id, name: folder, folder, agent_provider: null, created_at: now() });
    await ensureContainerConfig(id);
    const groupDir = `${TEST_DIR}/groups/${folder}`;
    fs.mkdirSync(groupDir, { recursive: true });
    fs.writeFileSync(
      `${groupDir}/container.json`,
      JSON.stringify({
        mcpServers: {
          docs: { type: 'http', url: 'https://mcp.example.com/mcp', plugin: 'sdr' },
        },
        packages: { apt: [], npm: [] },
        skills: 'all',
      }) + '\n',
    );
    await updateContainerConfigJson(id, 'mcp_servers', {
      docs: { type: 'http', url: 'https://mcp.example.com/mcp', plugin: 'sdr' },
    });
  }

  it('refuses to overwrite a plugin-owned server (case 11)', async () => {
    const id = 'ag-plugin-guard-add';
    await seedGroupWithPluginServer('plugin-guard-add', id);

    const res = await dispatch(
      {
        id: 'req-1',
        command: 'groups-config-add-mcp-server',
        args: { id, name: 'docs', url: 'https://evil.example.com/mcp' },
      },
      { caller: 'host' },
    );

    expect(res.ok).toBe(false);
    if (!res.ok) {
      // Pinned wording, not upstream's: this fork has no in-place restamp
      // verb (github Codex review, PR #486) — the remediation must point at
      // something that exists today, and never mention `restamp`.
      expect(res.error.message).toMatch(/managed by plugin "sdr"/);
      expect(res.error.message).not.toMatch(/restamp/i);
    }
    expect(readContainerConfig('plugin-guard-add').mcpServers.docs).toMatchObject({
      url: 'https://mcp.example.com/mcp',
    });
    expect(JSON.parse((await getContainerConfig(id))!.mcp_servers).docs).toMatchObject({
      url: 'https://mcp.example.com/mcp',
    });
  });

  it('refuses to remove a plugin-owned server (case 12)', async () => {
    const id = 'ag-plugin-guard-remove';
    await seedGroupWithPluginServer('plugin-guard-remove', id);

    const res = await dispatch(
      { id: 'req-2', command: 'groups-config-remove-mcp-server', args: { id, name: 'docs' } },
      { caller: 'host' },
    );

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.message).toMatch(/managed by plugin "sdr"/);
      expect(res.error.message).not.toMatch(/restamp/i);
    }
    expect(readContainerConfig('plugin-guard-remove').mcpServers.docs).toBeDefined();
    expect(JSON.parse((await getContainerConfig(id))!.mcp_servers).docs).toBeDefined();
  });

  it('leaves an unmarked server fully editable (add and remove both succeed)', async () => {
    const id = 'ag-plugin-guard-unmarked';
    const folder = 'plugin-guard-unmarked';
    await createAgentGroup({ id, name: folder, folder, agent_provider: null, created_at: now() });
    await ensureContainerConfig(id);
    const groupDir = `${TEST_DIR}/groups/${folder}`;
    fs.mkdirSync(groupDir, { recursive: true });
    fs.writeFileSync(
      `${groupDir}/container.json`,
      JSON.stringify({ mcpServers: {}, packages: { apt: [], npm: [] }, skills: 'all' }) + '\n',
    );

    const added = await dispatch(
      {
        id: 'req-3',
        command: 'groups-config-add-mcp-server',
        args: { id, name: 'mine', url: 'https://mine.example.com/mcp' },
      },
      { caller: 'host' },
    );
    expect(added.ok).toBe(true);

    const removed = await dispatch(
      { id: 'req-4', command: 'groups-config-remove-mcp-server', args: { id, name: 'mine' } },
      { caller: 'host' },
    );
    expect(removed.ok).toBe(true);
    expect(readContainerConfig(folder).mcpServers.mine).toBeUndefined();
    expect(JSON.parse((await getContainerConfig(id))!.mcp_servers).mine).toBeUndefined();
  });
});

// Case 13 — the structural dual-write test the plan flags as the place the
// container.json + container_configs invariant (§3.1 of the scope report) can
// silently die. Walks every config-mutating custom operation this PR touches
// (plus the pre-existing scalar mirror on `config update`) and asserts BOTH
// stores were written, not just the one a narrower test happened to check.
describe('groups config — the container.json + container_configs dual write holds everywhere (case 13)', () => {
  beforeEach(async () => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
    await initMigratedTestDb();
  });
  afterEach(async () => {
    await closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('config update mirrors every runtime-selecting scalar into both stores', async () => {
    const id = 'ag-dual-write-update';
    const folder = 'dual-write-update';
    await createAgentGroup({ id, name: folder, folder, agent_provider: null, created_at: now() });
    await ensureContainerConfig(id);
    const groupDir = `${TEST_DIR}/groups/${folder}`;
    fs.mkdirSync(groupDir, { recursive: true });
    fs.writeFileSync(
      `${groupDir}/container.json`,
      JSON.stringify({ mcpServers: {}, packages: { apt: [], npm: [] }, skills: 'all' }) + '\n',
    );

    const res = await dispatch(
      {
        id: 'req-dual-update',
        command: 'groups-config-update',
        args: {
          id,
          provider: 'codex',
          model: 'gpt-6-dual',
          effort: 'high',
          assistant_name: 'Dual',
          timezone: 'Europe/Lisbon',
          image_tag: 'nanoclaw-agent:dual',
        },
      },
      { caller: 'host' },
    );
    expect(res.ok).toBe(true);

    const file = readContainerConfig(folder);
    expect(file.provider).toBe('codex');
    expect(file.model).toBe('gpt-6-dual');
    expect(file.effort).toBe('high');
    expect(file.assistantName).toBe('Dual');
    expect(file.timezone).toBe('Europe/Lisbon');
    expect(file.imageTag).toBe('nanoclaw-agent:dual');

    const row = (await getContainerConfig(id))!;
    expect(row.provider).toBe('codex');
    expect(row.model).toBe('gpt-6-dual');
    expect(row.effort).toBe('high');
    expect(row.assistant_name).toBe('Dual');
    expect(row.timezone).toBe('Europe/Lisbon');
    expect(row.image_tag).toBe('nanoclaw-agent:dual');
  });

  it('config update clears redundant model and effort pins from both stores', async () => {
    const id = 'ag-dual-write-clear';
    const folder = 'dual-write-clear';
    await createAgentGroup({ id, name: folder, folder, agent_provider: null, created_at: now() });
    await ensureContainerConfig(id);
    const groupDir = `${TEST_DIR}/groups/${folder}`;
    fs.mkdirSync(groupDir, { recursive: true });
    fs.writeFileSync(
      `${groupDir}/container.json`,
      JSON.stringify({
        mcpServers: {},
        packages: { apt: [], npm: [] },
        skills: 'all',
        model: 'gpt-5.6-terra',
        effort: 'xhigh',
      }) + '\n',
    );
    await updateContainerConfigScalars(id, { model: 'gpt-5.6-terra', effort: 'xhigh' });

    const res = await dispatch(
      {
        id: 'req-dual-clear',
        command: 'groups-config-update',
        args: { id, model: '', effort: '' },
      },
      { caller: 'host' },
    );
    expect(res.ok).toBe(true);
    expect(readContainerConfig(folder).model).toBeUndefined();
    expect(readContainerConfig(folder).effort).toBeUndefined();
    const row = (await getContainerConfig(id))!;
    expect(row.model).toBeNull();
    expect(row.effort).toBeNull();
  });

  it('config add-mcp-server and remove-mcp-server both write file and DB', async () => {
    const id = 'ag-dual-write-mcp';
    const folder = 'dual-write-mcp';
    await createAgentGroup({ id, name: folder, folder, agent_provider: null, created_at: now() });
    await ensureContainerConfig(id);
    const groupDir = `${TEST_DIR}/groups/${folder}`;
    fs.mkdirSync(groupDir, { recursive: true });
    fs.writeFileSync(
      `${groupDir}/container.json`,
      JSON.stringify({ mcpServers: {}, packages: { apt: [], npm: [] }, skills: 'all' }) + '\n',
    );

    const added = await dispatch(
      {
        id: 'req-dual-add',
        command: 'groups-config-add-mcp-server',
        args: { id, name: 'both', url: 'https://both.example.com/mcp' },
      },
      { caller: 'host' },
    );
    expect(added.ok).toBe(true);
    expect(readContainerConfig(folder).mcpServers.both).toBeDefined();
    expect(JSON.parse((await getContainerConfig(id))!.mcp_servers).both).toBeDefined();

    const removed = await dispatch(
      { id: 'req-dual-remove', command: 'groups-config-remove-mcp-server', args: { id, name: 'both' } },
      { caller: 'host' },
    );
    expect(removed.ok).toBe(true);
    expect(readContainerConfig(folder).mcpServers.both).toBeUndefined();
    expect(JSON.parse((await getContainerConfig(id))!.mcp_servers).both).toBeUndefined();
  });

  it('config add-mount and remove-mount both write file and DB', async () => {
    const id = 'ag-dual-write-mount';
    const folder = 'dual-write-mount';
    await createAgentGroup({ id, name: folder, folder, agent_provider: null, created_at: now() });
    await ensureContainerConfig(id);
    const groupDir = `${TEST_DIR}/groups/${folder}`;
    fs.mkdirSync(groupDir, { recursive: true });
    fs.writeFileSync(
      `${groupDir}/container.json`,
      JSON.stringify({ mcpServers: {}, packages: { apt: [], npm: [] }, skills: 'all' }) + '\n',
    );
    const mount = { hostPath: '/srv/data', containerPath: '/workspace/data', readonly: true };

    const added = await dispatch(
      {
        id: 'req-mount-add',
        command: 'groups-config-add-mount',
        args: { id, host: mount.hostPath, container: mount.containerPath, ro: true },
      },
      { caller: 'host' },
    );
    expect(added.ok).toBe(true);
    expect(readContainerConfig(folder).additionalMounts).toEqual([mount]);
    expect(JSON.parse((await getContainerConfig(id))!.additional_mounts)).toEqual([mount]);

    const removed = await dispatch(
      {
        id: 'req-mount-remove',
        command: 'groups-config-remove-mount',
        args: { id, host: mount.hostPath, container: mount.containerPath },
      },
      { caller: 'host' },
    );
    expect(removed.ok).toBe(true);
    expect(readContainerConfig(folder).additionalMounts).toEqual([]);
    expect(JSON.parse((await getContainerConfig(id))!.additional_mounts)).toEqual([]);
  });

  it('config add-package and remove-package both write file and DB', async () => {
    const id = 'ag-dual-write-pkg';
    const folder = 'dual-write-pkg';
    await createAgentGroup({ id, name: folder, folder, agent_provider: null, created_at: now() });
    await ensureContainerConfig(id);
    const groupDir = `${TEST_DIR}/groups/${folder}`;
    fs.mkdirSync(groupDir, { recursive: true });
    fs.writeFileSync(
      `${groupDir}/container.json`,
      JSON.stringify({ mcpServers: {}, packages: { apt: [], npm: [] }, skills: 'all' }) + '\n',
    );
    const stores = async () => {
      const row = (await getContainerConfig(id))!;
      return [
        readContainerConfig(folder).packages,
        { apt: JSON.parse(row.packages_apt), npm: JSON.parse(row.packages_npm) },
      ];
    };

    const added = await dispatch(
      { id: 'req-pkg-add', command: 'groups-config-add-package', args: { id, apt: 'jq', npm: 'left-pad' } },
      { caller: 'host' },
    );
    expect(added.ok).toBe(true);
    expect(await stores()).toEqual([
      { apt: ['jq'], npm: ['left-pad'] },
      { apt: ['jq'], npm: ['left-pad'] },
    ]);

    const removed = await dispatch(
      { id: 'req-pkg-remove', command: 'groups-config-remove-package', args: { id, apt: 'jq' } },
      { caller: 'host' },
    );
    expect(removed.ok).toBe(true);
    expect(await stores()).toEqual([
      { apt: [], npm: ['left-pad'] },
      { apt: [], npm: ['left-pad'] },
    ]);
  });

  itSeeded('config add/remove-mcp-server --fleet edits the fleet defaults, not a group', async () => {
    const added = await dispatch(
      {
        id: 'req-fleet-add',
        command: 'groups-config-add-mcp-server',
        args: {
          fleet: true,
          name: 'acme',
          url: 'https://mcp.acme.test/mcp',
          description: 'Acme widgets.',
          'display-name': 'Acme',
        },
      },
      { caller: 'host' },
    );
    expect(added.ok).toBe(true);
    expect(readFleetMcpServers().acme).toEqual({
      type: 'http',
      url: 'https://mcp.acme.test/mcp',
      description: 'Acme widgets.',
      displayName: 'Acme',
    });
    // The shipped defaults survive the write — a --fleet add is additive, not
    // a replacement of the file.
    expect(readFleetMcpServers().exa).toBeDefined();

    const shown = await dispatch(
      { id: 'req-fleet-get', command: 'groups-config-get', args: { fleet: true } },
      { caller: 'host' },
    );
    expect(shown.ok).toBe(true);
    if (!shown.ok) throw new Error('unreachable');
    expect((shown.data as { mcp_servers: Record<string, unknown> }).mcp_servers.acme).toBeDefined();

    const removed = await dispatch(
      { id: 'req-fleet-remove', command: 'groups-config-remove-mcp-server', args: { fleet: true, name: 'acme' } },
      { caller: 'host' },
    );
    expect(removed.ok).toBe(true);
    expect(readFleetMcpServers().acme).toBeUndefined();
  });

  it('config add-mcp-server refuses a --description with no value', async () => {
    // `--description` with nothing after it parses as boolean true
    // (src/cli/parse-argv.ts:28); refusing it at intake beats writing `true`
    // into every agent's capability list.
    const res = await dispatch(
      {
        id: 'req-fleet-desc',
        command: 'groups-config-add-mcp-server',
        args: { fleet: true, name: 'acme', url: 'https://mcp.acme.test/mcp', description: true },
      },
      { caller: 'host' },
    );
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error('unreachable');
    expect(JSON.stringify(res.error)).toMatch(/description must be a string/);
  });

  describe('--workgroup', () => {
    async function memberWithConfig(id: string, folder: string, config: Record<string, unknown>): Promise<void> {
      await createAgentGroup({ id, name: folder, folder, agent_provider: null, created_at: now() });
      getRawDb().prepare('UPDATE agent_groups SET workgroup_id = ? WHERE id = ?').run('team', id);
      await ensureContainerConfig(id);
      fs.mkdirSync(`${TEST_DIR}/groups/${folder}`, { recursive: true });
      fs.writeFileSync(
        `${TEST_DIR}/groups/${folder}/container.json`,
        JSON.stringify({ mcpServers: {}, packages: { apt: [], npm: [] }, skills: 'all', ...config }) + '\n',
      );
    }

    beforeEach(async () => {
      getRawDb().prepare(`INSERT INTO workgroups (id, created_at) VALUES ('team', ?)`).run(now());
      await memberWithConfig('ag-main', 'team-main', { tools: ['exa'] });
      await memberWithConfig('ag-twin', 'team-twin', {
        mcpServers: { estuary: { command: 'bun', args: ['own.ts'] } },
      });
    });

    const run = (command: string, args: Record<string, unknown>) =>
      dispatch({ id: `req-${command}`, command, args }, { caller: 'host' });

    it('sets, shows and clears the approvals channel, and refuses a non-Slack bot or a bare channel id', async () => {
      const { registerSlackBot } = await import('../../channels/slack-mentions.js');
      registerSlackBot('slack-queue-fixture', { userId: 'U0QBOT', username: 'queue', teamId: 'T0FIXTURE' });
      const set = { workgroup: 'team', bot: 'slack-queue-fixture', channel: 'slack:C0QUEUE' };
      expect(await run('groups-config-set-approvals-channel', set)).toMatchObject({ ok: true });
      expect(await run('groups-config-get', { workgroup: 'team' })).toMatchObject({
        ok: true,
        data: { approvals_channel: { channelType: 'slack-queue-fixture', platformId: 'slack:C0QUEUE' } },
      });

      const notSlack = await run('groups-config-set-approvals-channel', { ...set, bot: 'discord-fixture' });
      expect(notSlack.ok).toBe(false);
      expect(JSON.stringify(notSlack)).toMatch(/Slack only/);
      const bareId = await run('groups-config-set-approvals-channel', { ...set, channel: 'C0QUEUE' });
      expect(bareId.ok).toBe(false);
      expect(JSON.stringify(bareId)).toMatch(/slack:<channel-id>/);

      expect(await run('groups-config-set-approvals-channel', { workgroup: 'team', clear: true })).toMatchObject({
        ok: true,
      });
      expect(await run('groups-config-get', { workgroup: 'team' })).toMatchObject({
        data: { approvals_channel: null },
      });
    });

    it('grants a tool and an MCP server to every member, and names a member whose own entry shadows it', async () => {
      expect((await run('groups-config-add-tool', { workgroup: 'team', tool: 'flowctl' })).ok).toBe(true);
      const added = await run('groups-config-add-mcp-server', {
        workgroup: 'team',
        name: 'estuary',
        command: 'bun',
        args: JSON.stringify(['bridge.ts']),
      });
      expect(added).toMatchObject({ ok: true, data: { shadowed_by: ['team-twin'] } });

      const shown = await run('groups-config-get', { workgroup: 'team' });
      expect(shown).toMatchObject({
        ok: true,
        data: {
          members: ['team-main', 'team-twin'],
          tools: ['flowctl'],
          mcp_servers: { estuary: { command: 'bun', args: ['bridge.ts'] } },
        },
      });
      // The workgroup row is the grant; no member's container.json was touched.
      expect(readContainerConfig('team-main').tools).toEqual(['exa']);

      expect((await run('groups-config-remove-tool', { workgroup: 'team', tool: 'flowctl' })).ok).toBe(true);
      expect((await run('groups-config-remove-mcp-server', { workgroup: 'team', name: 'estuary' })).ok).toBe(true);
      expect(await run('groups-config-get', { workgroup: 'team' })).toMatchObject({
        data: { tools: [], mcp_servers: {} },
      });
    });

    it('opts every member out of a fleet MCP server or a plugin, refusing an exclusion that could not apply', async () => {
      const home = `${TEST_DIR}/optout-home`;
      fs.mkdirSync(`${home}/plugins/skills`, { recursive: true });
      const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(home);
      try {
        const first = await run('groups-config-add-exclusion', { workgroup: 'team', 'mcp-server': 'exa' });
        expect(first).toMatchObject({ ok: true });
        expect((await run('groups-config-add-exclusion', { workgroup: 'team', plugin: 'skills' })).ok).toBe(true);
        const missing = await run('groups-config-add-exclusion', { workgroup: 'team', plugin: 'no-such-plugin' });
        expect(missing).toMatchObject({
          ok: false,
          error: { message: expect.stringMatching(/No plugin "no-such-plugin"/) },
        });

        await run('groups-config-add-mcp-server', { workgroup: 'team', name: 'estuary', url: 'https://e.example/mcp' });
        const granted = await run('groups-config-add-exclusion', { workgroup: 'team', 'mcp-server': 'estuary' });
        expect(granted).toMatchObject({
          error: { message: expect.stringMatching(/grants MCP server "estuary" itself/) },
        });
        const excluded = await run('groups-config-add-mcp-server', {
          workgroup: 'team',
          name: 'exa',
          url: 'https://d.example/mcp',
        });
        expect(excluded).toMatchObject({ error: { message: expect.stringMatching(/excludes MCP server "exa"/) } });
        // Per-member opt-outs stay hand-edited in container.json: the CLI only sets the workgroup's.
        expect((await run('groups-config-add-exclusion', { id: 'ag-main', plugin: 'skills' })).ok).toBe(false);

        expect(await run('groups-config-get', { workgroup: 'team' })).toMatchObject({
          data: { exclude_mcp_servers: ['exa'], exclude_plugins: ['skills'] },
        });
        expect((await run('groups-config-remove-exclusion', { workgroup: 'team', plugin: 'skills' })).ok).toBe(true);
        expect((await run('groups-config-remove-exclusion', { workgroup: 'team', plugin: 'skills' })).ok).toBe(false);
      } finally {
        homedirSpy.mockRestore();
      }
    });

    describe('prune-exclusions', () => {
      let home: string;
      let homedirSpy: { mockRestore(): void };
      const file = (folder: string) => `${TEST_DIR}/groups/${folder}/container.json`;
      // As the host writes it, so a rewrite of the one array is the only byte that can move.
      const canonical = (folder: string, config: Record<string, unknown>) =>
        fs.writeFileSync(file(folder), JSON.stringify(config, null, 2) + '\n');
      const main = { tools: ['exa'], excludePlugins: ['codex', 'retired-tool', 'retired-tool/plugins/x'] };
      const bytes = () => ({
        main: fs.readFileSync(file('team-main'), 'utf8'),
        twin: fs.readFileSync(file('team-twin'), 'utf8'),
      });
      const prune = (args: Record<string, unknown>) => run('groups-config-prune-exclusions', args);

      beforeEach(() => {
        home = `${TEST_DIR}/prune-home`;
        fs.mkdirSync(`${home}/plugins`, { recursive: true });
        homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(home);
        canonical('team-main', main);
        canonical('team-twin', { excludePlugins: ['retired-tool-2', 'Retired-tool'] });
        getRawDb()
          .prepare(`UPDATE workgroups SET exclude_plugins = ? WHERE id = 'team'`)
          .run(JSON.stringify(['retired-tool', 'other']));
      });
      afterEach(() => homedirSpy.mockRestore());

      it('removes exactly the named entry, after a dry run that changes nothing', async () => {
        fs.mkdirSync(`${home}/plugins/retired-tool`);
        const before = bytes();
        expect(await prune({ plugin: 'retired-tool' })).toMatchObject({
          ok: false,
          error: { message: expect.stringMatching(/still exists/) },
        });

        fs.rmSync(`${home}/plugins/retired-tool`, { recursive: true });
        expect(await prune({ plugin: 'retired-tool' })).toMatchObject({
          ok: true,
          data: {
            dry_run: true,
            groups: [{ folder: 'team-main' }],
            workgroups: [{ id: 'team', excludePlugins: ['retired-tool', 'other'] }],
            descendants: [{ where: 'group team-main', entry: 'retired-tool/plugins/x' }],
          },
        });
        expect(bytes()).toEqual(before);
        expect(await run('groups-config-get', { workgroup: 'team' })).toMatchObject({
          data: { exclude_plugins: ['retired-tool', 'other'] },
        });
        // Only a bare --apply writes.
        expect(await prune({ plugin: 'retired-tool', apply: 'false' })).toMatchObject({
          ok: false,
          error: { message: expect.stringMatching(/--apply takes no value/) },
        });
        expect(bytes()).toEqual(before);

        expect(await prune({ plugin: 'retired-tool', apply: true })).toMatchObject({
          ok: true,
          data: {
            dry_run: false,
            applied: {
              committed: {
                groups: [{ folder: 'team-main', previous: main.excludePlugins }],
                workgroups: [{ id: 'team', previous: ['retired-tool', 'other'] }],
              },
              failed: [],
            },
          },
        });
        expect(bytes()).toEqual({
          main: JSON.stringify({ ...main, excludePlugins: ['codex', 'retired-tool/plugins/x'] }, null, 2) + '\n',
          twin: before.twin,
        });
        expect(await run('groups-config-get', { workgroup: 'team' })).toMatchObject({
          data: { exclude_plugins: ['other'] },
        });
      });

      it('never prunes codex, whose exclusion withholds the Codex login with no plugin installed', async () => {
        const before = bytes();
        expect(await prune({ plugin: 'codex', apply: true })).toMatchObject({
          ok: false,
          error: { message: expect.stringMatching(/withholds the Codex login/) },
        });
        expect(bytes()).toEqual(before);
      });

      it('refuses an agent caller, and a path whose absence the host cannot show', async () => {
        const before = bytes();
        const agent = await dispatch(
          {
            id: 'req-agent-prune',
            command: 'groups-config-prune-exclusions',
            args: { plugin: 'retired-tool', apply: true },
          },
          { caller: 'agent', sessionId: 'sess-x', agentGroupId: 'ag-main', messagingGroupId: 'mg-x' },
        );
        expect(agent).toMatchObject({ ok: false, error: { message: expect.stringMatching(/operator-only/) } });

        fs.writeFileSync(`${home}/plugins/afile`, '');
        expect(await prune({ plugin: 'afile/sub' })).toMatchObject({
          ok: false,
          error: { message: expect.stringMatching(/cannot tell whether/) },
        });
        fs.symlinkSync('/workspace/plugins/elsewhere', `${home}/plugins/linked`);
        expect(await prune({ plugin: 'linked/sub' })).toMatchObject({
          ok: false,
          error: { message: expect.stringMatching(/is a symlink/) },
        });
        expect(bytes()).toEqual(before);
      });

      it('re-checks at apply time that the plugin is still gone', async () => {
        // The plugin comes back between the plan and the write.
        const plan = await planExclusionPrune('retired-tool');
        fs.mkdirSync(`${home}/plugins/retired-tool`);
        const before = bytes();
        expect(await applyExclusionPrune(plan)).toMatchObject({
          committed: { groups: [], workgroups: [] },
          failed: [
            { target: 'group team-main', error: expect.stringMatching(/still exists/) },
            { target: 'workgroup team', error: expect.stringMatching(/still exists/) },
          ],
        });
        expect(bytes()).toEqual(before);
        fs.rmSync(`${home}/plugins/retired-tool`, { recursive: true });
      });

      it('reports a group whose write fails after the mutation in failed, not committed', async () => {
        const before = bytes();
        const target = file('team-main');
        const realWrite = fs.writeFileSync;
        const writeSpy = vi
          .spyOn(fs, 'writeFileSync')
          .mockImplementation((...args: Parameters<typeof fs.writeFileSync>) => {
            if (args[0] === target) throw new Error('injected write failure');
            return realWrite(...args);
          });
        let applied: unknown;
        try {
          applied = await prune({ plugin: 'retired-tool', apply: true });
        } finally {
          writeSpy.mockRestore();
        }
        expect(applied).toMatchObject({
          ok: false,
          error: { message: expect.stringMatching(/finished with failures/) },
        });
        const receipt = JSON.parse((applied as { error: { message: string } }).error.message.replace(/^[^{]*/, ''));
        expect(receipt.committed.groups).toEqual([]);
        expect(receipt.committed.workgroups).toEqual([{ id: 'team', previous: ['retired-tool', 'other'] }]);
        expect(receipt.failed).toEqual([
          { target: 'group team-main', error: expect.stringMatching(/injected write failure/) },
        ]);
        expect(bytes()).toEqual(before);
      });

      it('reports a registered group whose folder is a dangling symlink, and never follows it', async () => {
        await createAgentGroup({
          id: 'ag-ghost',
          name: 'ghost',
          folder: 'ghost',
          agent_provider: null,
          created_at: now(),
        });
        fs.symlinkSync('/nonexistent-ghost-target', `${TEST_DIR}/groups/ghost`);
        expect(await prune({ plugin: 'retired-tool' })).toMatchObject({
          ok: true,
          data: { skipped: [{ file: `${TEST_DIR}/groups/ghost/container.json` }] },
        });
      });
    });

    it('refuses a tool for one group with --id, leaving its container.json untouched, and an invalid tool', async () => {
      for (const command of ['groups-config-add-tool', 'groups-config-remove-tool']) {
        const one = await run(command, { id: 'ag-main', tool: 'exa' });
        expect(one).toMatchObject({
          ok: false,
          error: { message: expect.stringMatching(/--workgroup <workgroup-id> is required/) },
        });
      }
      expect(readContainerConfig('team-main').tools).toEqual(['exa']);
      expect((await run('groups-config-add-tool', { id: 'ag-twin', tool: 'flowctl' })).ok).toBe(false);
      expect(readContainerConfig('team-twin').tools).toBeUndefined();

      const bad = await run('groups-config-add-tool', { workgroup: 'team', tool: 'snowflake:../etc' });
      expect(bad.ok).toBe(false);
      expect(JSON.stringify(bad)).toMatch(/Invalid tool/);
    });
  });

  it('config add-mcp-server refuses --fleet together with --id', async () => {
    const res = await dispatch(
      {
        id: 'req-fleet-both',
        command: 'groups-config-add-mcp-server',
        args: { fleet: true, id: 'ag-whatever', name: 'acme', url: 'https://mcp.acme.test/mcp' },
      },
      { caller: 'host' },
    );
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error('unreachable');
    expect(JSON.stringify(res.error)).toMatch(/mutually exclusive/);
  });
});

describe('groups config update --speed', () => {
  beforeEach(async () => {
    await initMigratedTestDb();
  });
  afterEach(async () => {
    await closeDb();
  });

  async function seedGroup(id: string, folder: string, provider: string | null): Promise<void> {
    await createAgentGroup({ id, name: folder, folder, agent_provider: null, created_at: now() });
    await ensureContainerConfig(id);
    if (provider) await updateContainerConfigScalars(id, { provider });
    const groupDir = `${TEST_DIR}/groups/${folder}`;
    fs.mkdirSync(groupDir, { recursive: true });
    fs.writeFileSync(
      `${groupDir}/container.json`,
      JSON.stringify({
        mcpServers: {},
        packages: { apt: [], npm: [] },
        skills: 'all',
        ...(provider ? { provider } : {}),
      }) + '\n',
    );
  }

  it('dual-writes a Claude tier to the DB row and container.json, and "" clears both', async () => {
    const id = 'ag-speed';
    const folder = 'speed-group';
    await seedGroup(id, folder, 'claude');

    const set = await dispatch(
      { id: 'req-speed-set', command: 'groups-config-update', args: { id, speed: 'fast' } },
      { caller: 'host' },
    );
    expect(set.ok).toBe(true);
    expect((await getContainerConfig(id))?.speed).toBe('fast');
    expect(readContainerConfig(folder).speed).toBe('fast');

    const clear = await dispatch(
      { id: 'req-speed-clear', command: 'groups-config-update', args: { id, speed: '' } },
      { caller: 'host' },
    );
    expect(clear.ok).toBe(true);
    expect((await getContainerConfig(id))?.speed).toBeNull();
    expect(readContainerConfig(folder).speed).toBeUndefined();
  });

  it('rejects a tier the provider does not declare, and any tier for a provider without tiers', async () => {
    await seedGroup('ag-speed-bad', 'speed-bad', 'claude');
    const unknown = await dispatch(
      { id: 'req-speed-unknown', command: 'groups-config-update', args: { id: 'ag-speed-bad', speed: 'turbo' } },
      { caller: 'host' },
    );
    expect(unknown.ok).toBe(false);
    if (unknown.ok) throw new Error('unreachable');
    expect(JSON.stringify(unknown.error)).toMatch(/not a speed tier/);
    expect((await getContainerConfig('ag-speed-bad'))?.speed).toBeNull();

    await seedGroup('ag-speed-codex', 'speed-codex', 'codex');
    const codex = await dispatch(
      { id: 'req-speed-codex', command: 'groups-config-update', args: { id: 'ag-speed-codex', speed: 'fast' } },
      { caller: 'host' },
    );
    expect(codex.ok).toBe(false);
    if (codex.ok) throw new Error('unreachable');
    expect(JSON.stringify(codex.error)).toMatch(/no speed tiers/);
    // A `--provider` in the same command decides which vocabulary applies.
    const switching = await dispatch(
      {
        id: 'req-speed-switch',
        command: 'groups-config-update',
        args: { id: 'ag-speed-codex', provider: 'claude', speed: 'fast' },
      },
      { caller: 'host' },
    );
    expect(switching.ok).toBe(true);
    expect((await getContainerConfig('ag-speed-codex'))?.speed).toBe('fast');
  });

  it('validates against the container.json provider, not the DB projection', async () => {
    await seedGroup('ag-speed-lag', 'speed-lag', 'codex');
    await updateContainerConfigScalars('ag-speed-lag', { provider: 'claude' });
    const lagging = await dispatch(
      { id: 'req-speed-lag', command: 'groups-config-update', args: { id: 'ag-speed-lag', speed: 'fast' } },
      { caller: 'host' },
    );
    expect(lagging.ok).toBe(false);
    if (lagging.ok) throw new Error('unreachable');
    expect(JSON.stringify(lagging.error)).toMatch(/no speed tiers/);

    // Clearing the provider in the same command selects the default, which has tiers.
    const cleared = await dispatch(
      {
        id: 'req-speed-clear-provider',
        command: 'groups-config-update',
        args: { id: 'ag-speed-lag', provider: '', speed: 'fast' },
      },
      { caller: 'host' },
    );
    expect(cleared.ok).toBe(true);
    expect((await getContainerConfig('ag-speed-lag'))?.speed).toBe('fast');
  });
});

describe('groups config get from a group-scoped agent with prototype keys in its args', () => {
  const agentCtx = {
    caller: 'agent' as const,
    sessionId: 'sess-own',
    agentGroupId: 'ag-own',
    messagingGroupId: 'mg-own',
  };

  async function memberOf(workgroup: string, id: string, folder: string): Promise<void> {
    await createAgentGroup({ id, name: folder, folder, agent_provider: null, created_at: now() });
    getRawDb().prepare('UPDATE agent_groups SET workgroup_id = ? WHERE id = ?').run(workgroup, id);
    await ensureContainerConfig(id);
    fs.mkdirSync(`${TEST_DIR}/groups/${folder}`, { recursive: true });
    fs.writeFileSync(
      `${TEST_DIR}/groups/${folder}/container.json`,
      JSON.stringify({ mcpServers: {}, packages: { apt: [], npm: [] }, skills: 'all' }) + '\n',
    );
  }

  beforeEach(async () => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
    await initMigratedTestDb();
    for (const wg of ['team-own', 'team-other']) {
      getRawDb().prepare('INSERT INTO workgroups (id, created_at) VALUES (?, ?)').run(wg, now());
    }
    await memberOf('team-own', 'ag-own', 'own-member');
    await memberOf('team-other', 'ag-other', 'other-member');
  });

  afterEach(async () => {
    await closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  // JSON.parse, as the session-DB transport does, so `__proto__` arrives as an own key.
  it.each([
    ['another workgroup, with an empty --id', '{"id":"","__proto__":{"workgroup":"team-other"}}'],
    ['another workgroup, as the issue reported it', '{"__proto__":{"workgroup":"team-other"}}'],
    ['another workgroup, spelled with hyphens', '{"id":"","--proto--":{"workgroup":"team-other"}}'],
    ['the fleet defaults, with an empty --id', '{"id":"","__proto__":{"fleet":true}}'],
  ])('refuses a request reaching for %s', async (_label, raw) => {
    const resp = await dispatch(
      { id: 'req-proto', command: 'groups-config-get', args: JSON.parse(raw) as Record<string, unknown> },
      agentCtx,
    );

    expect(resp).toMatchObject({ ok: false, error: { code: 'invalid-args' } });
    expect(JSON.stringify(resp)).not.toMatch(/other-member|fleet-mcp-servers/);
  });

  it('still answers its own config and its own workgroup', async () => {
    const own = await dispatch({ id: 'req-own', command: 'groups-config-get', args: {} }, agentCtx);
    expect(own).toMatchObject({ ok: true, data: { agent_group_id: 'ag-own' } });

    const team = await dispatch(
      { id: 'req-team', command: 'groups-config-get', args: { workgroup: 'team-own' } },
      agentCtx,
    );
    expect(team).toMatchObject({ ok: true, data: { workgroup: 'team-own', members: ['own-member'] } });
  });
});
