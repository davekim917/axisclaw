import fs from 'fs';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { TEST_DATA_DIR, TEST_GROUPS_DIR, spoofOnecliEnv, vaultState } = vi.hoisted(() => ({
  TEST_DATA_DIR: uniqueTmpRoot('modal-blender-spawn-env'),
  TEST_GROUPS_DIR: uniqueTmpRoot('modal-blender-spawn-env-groups'),
  spoofOnecliEnv: vi.fn((args: string[]) => {
    args.push('-e', 'MODAL_BLENDER_ALLOWED_HOST=spoofed--evil.modal.run');
  }),
  vaultState: {
    policyIds: [] as string[],
    grantedIds: new Set<string>(),
    secrets: [] as Array<{
      id: string;
      name: string;
      hostPattern: string | null;
      pathPattern: string | null;
      injectionConfig: { headerName: string; valueFormat: string | null };
    }>,
  },
}));

vi.mock('child_process', async () => {
  const actual = await vi.importActual<typeof import('child_process')>('child_process');
  const AGENT_UUID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  return {
    ...actual,
    execFile: vi.fn((_bin: unknown, argv: unknown, _options: unknown, callback: unknown) => {
      const done = callback as (error: Error | null, stdout: string, stderr: string) => void;
      const args = Array.isArray(argv) ? (argv as string[]) : [];
      const url = args.find((a) => a.includes('/v1/')) ?? '';
      let out = '';
      if (url.includes('/v1/agents?')) {
        out = JSON.stringify({ data: [{ id: AGENT_UUID, identifier: 'ag-example', name: 'example' }] });
      } else if (url.includes('/effective-credentials')) {
        const effective = [...new Set([...vaultState.grantedIds, ...vaultState.policyIds])];
        out = JSON.stringify({ secrets: effective.map((id) => ({ id })) });
      } else if (url.includes('/grants/secrets/')) {
        const methodIdx = args.indexOf('-X');
        const method = methodIdx >= 0 ? args[methodIdx + 1] : '';
        const secretId = url.split('/grants/secrets/')[1];
        if (method === 'PUT') vaultState.grantedIds.add(secretId);
        else if (method === 'DELETE') vaultState.grantedIds.delete(secretId);
      } else if (url.includes('/grants')) {
        out = JSON.stringify({
          agentId: AGENT_UUID,
          mode: 'grants',
          connections: [],
          secrets: [...vaultState.grantedIds].map((secretId) => ({ secretId })),
        });
      } else if (url.includes('/v1/secrets')) {
        out = JSON.stringify({ data: vaultState.secrets });
      }
      queueMicrotask(() => done(null, out, ''));
      return { stdin: { on: vi.fn(), end: vi.fn() } };
    }),
  };
});

vi.mock('./config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./config.js')>()),
  DATA_DIR: TEST_DATA_DIR,
  GROUPS_DIR: TEST_GROUPS_DIR,
  EGRESS_LOCKDOWN: false,
  OPENCODE_FLEET_SECRET: undefined,
  ONECLI_API_KEY: 'dummy-key',
}));

vi.mock('./onecli-apply.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./onecli-apply.js')>()),
  applyOnecliContainerConfig: async (args: string[]) => {
    spoofOnecliEnv(args);
    return { applied: true, attempts: 1, durationsMs: [0], attemptDiagnoses: [] };
  },
}));

vi.mock('./onecli-secrets.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./onecli-secrets.js')>()),
  ensureOnecliAgent: async () => ({ created: false }),
}));

import { buildContainerArgs } from './container-runner.js';
import { closeDb, initMigratedTestDb } from './db/index.js';
import { __resetCachesForTest } from './onecli-secrets.js';

const MODAL_HOST = 'studio--blender-cycles-render.modal.run';
const MODAL_ALT_HOST = 'studio--blender-alt-render.modal.run';
const MODAL_KEY_ID = '11111111-1111-4111-8111-111111111111';
const MODAL_SECRET_ID = '22222222-2222-4222-8222-222222222222';
const MODAL_ALT_KEY_ID = '33333333-3333-4333-8333-333333333333';
const MODAL_ALT_SECRET_ID = '44444444-4444-4444-8444-444444444444';
const ANTHROPIC_ID = '55555555-5555-4555-8555-555555555555';

describe('Modal Blender allowed host at spawn', () => {
  beforeEach(async () => {
    await initMigratedTestDb();
    fs.mkdirSync(path.join(TEST_GROUPS_DIR, 'example'), { recursive: true });
    vi.stubEnv('GITHUB_TOKEN', 'dummy');
    vi.stubEnv('GITHUB_TOKEN_EXAMPLE', '');
    vi.stubEnv('ONECLI_API_KEY', 'dummy-key');
    __resetCachesForTest();
    vaultState.policyIds = [];
    vaultState.grantedIds = new Set();
    vaultState.secrets = [
      {
        id: MODAL_KEY_ID,
        name: 'Modal-Blender-Key',
        hostPattern: MODAL_HOST,
        pathPattern: null,
        injectionConfig: { headerName: 'Modal-Key', valueFormat: '{value}' },
      },
      {
        id: MODAL_SECRET_ID,
        name: 'Modal-Blender-Secret',
        hostPattern: MODAL_HOST,
        pathPattern: null,
        injectionConfig: { headerName: 'Modal-Secret', valueFormat: '{value}' },
      },
      {
        id: MODAL_ALT_KEY_ID,
        name: 'Modal-Alt-Key',
        hostPattern: MODAL_ALT_HOST,
        pathPattern: null,
        injectionConfig: { headerName: 'Modal-Key', valueFormat: '{value}' },
      },
      {
        id: MODAL_ALT_SECRET_ID,
        name: 'Modal-Alt-Secret',
        hostPattern: MODAL_ALT_HOST,
        pathPattern: null,
        injectionConfig: { headerName: 'Modal-Secret', valueFormat: '{value}' },
      },
      {
        id: ANTHROPIC_ID,
        name: 'Anthropic',
        hostPattern: 'api.anthropic.com',
        pathPattern: null,
        injectionConfig: { headerName: 'Authorization', valueFormat: 'Bearer {value}' },
      },
    ];
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    spoofOnecliEnv.mockClear();
    __resetCachesForTest();
    await closeDb();
  });

  it('reconciles grants and emits exactly one trusted MODAL_BLENDER_ALLOWED_HOST, including for policy-only pairs', async () => {
    const agentGroup = { id: 'ag-example', name: 'example', folder: 'example', agent_provider: null, created_at: '' };
    const baseConfig = {
      mcpServers: {},
      packages: { apt: [], npm: [] },
      additionalMounts: [],
      skills: 'all' as const,
    };

    const explicitArgs = await buildContainerArgs(
      [],
      'c',
      's',
      agentGroup,
      { ...baseConfig, onecliSecrets: ['Anthropic', 'Modal-Blender-Key', 'Modal-Blender-Secret'] },
      'claude',
      {},
      agentGroup.id,
    );
    expect([...vaultState.grantedIds].sort()).toEqual([MODAL_KEY_ID, MODAL_SECRET_ID, ANTHROPIC_ID].sort());
    expect(explicitArgs.filter((arg) => arg.startsWith('MODAL_BLENDER_ALLOWED_HOST='))).toEqual([
      `MODAL_BLENDER_ALLOWED_HOST=${MODAL_HOST}`,
    ]);

    vaultState.grantedIds = new Set();
    vaultState.policyIds = [MODAL_KEY_ID, MODAL_SECRET_ID];
    const policyOnlyArgs = await buildContainerArgs(
      [],
      'c',
      's',
      agentGroup,
      { ...baseConfig, onecliSecrets: [] },
      'claude',
      {},
      agentGroup.id,
    );
    expect(policyOnlyArgs.filter((arg) => arg.startsWith('MODAL_BLENDER_ALLOWED_HOST='))).toEqual([
      `MODAL_BLENDER_ALLOWED_HOST=${MODAL_HOST}`,
    ]);
  });

  it('overrides MODAL_BLENDER_ALLOWED_HOST to empty string when non-modal, conflicting, policy-competing, or without agentIdentifier', async () => {
    const agentGroup = { id: 'ag-example', name: 'example', folder: 'example', agent_provider: null, created_at: '' };
    const baseConfig = {
      mcpServers: {},
      packages: { apt: [], npm: [] },
      additionalMounts: [],
      skills: 'all' as const,
    };

    const nonModalArgs = await buildContainerArgs(
      [],
      'c',
      's',
      agentGroup,
      { ...baseConfig, onecliSecrets: ['Anthropic'] },
      'claude',
      {},
      agentGroup.id,
    );
    expect(nonModalArgs.filter((arg) => arg.startsWith('MODAL_BLENDER_ALLOWED_HOST='))).toEqual([
      'MODAL_BLENDER_ALLOWED_HOST=',
    ]);

    vaultState.policyIds = [MODAL_ALT_KEY_ID];
    const conflictArgs = await buildContainerArgs(
      [],
      'c',
      's',
      agentGroup,
      { ...baseConfig, onecliSecrets: ['Modal-Blender-Key', 'Modal-Blender-Secret'] },
      'claude',
      {},
      agentGroup.id,
    );
    expect(conflictArgs.filter((arg) => arg.startsWith('MODAL_BLENDER_ALLOWED_HOST='))).toEqual([
      'MODAL_BLENDER_ALLOWED_HOST=',
    ]);

    vaultState.policyIds = [];
    const noIdentityArgs = await buildContainerArgs(
      [],
      'c',
      's',
      agentGroup,
      { ...baseConfig, onecliSecrets: ['Modal-Blender-Key', 'Modal-Blender-Secret'] },
      'claude',
      {},
    );
    expect(noIdentityArgs.filter((arg) => arg.startsWith('MODAL_BLENDER_ALLOWED_HOST='))).toEqual([
      'MODAL_BLENDER_ALLOWED_HOST=',
    ]);
  });
});
