import fs from 'fs';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { TEST_DATA_DIR, TEST_GROUPS_DIR } = vi.hoisted(() => ({
  TEST_DATA_DIR: uniqueTmpRoot('browser-idle-spawn-env'),
  TEST_GROUPS_DIR: uniqueTmpRoot('browser-idle-spawn-env-groups'),
}));

vi.mock('./config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./config.js')>()),
  DATA_DIR: TEST_DATA_DIR,
  GROUPS_DIR: TEST_GROUPS_DIR,
  EGRESS_LOCKDOWN: false,
}));

vi.mock('./onecli-apply.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./onecli-apply.js')>()),
  applyOnecliContainerConfig: async () => ({ applied: true, attempts: 1, durationsMs: [0], attemptDiagnoses: [] }),
}));

vi.mock('./onecli-secrets.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./onecli-secrets.js')>()),
  ensureOnecliAgent: async () => ({ created: false }),
  applyOnecliSecrets: async () => undefined,
}));

vi.mock('./wiki-admission/policy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./wiki-admission/policy.js')>()),
  wikiActorEnrollment: (_groupId: string, config: { wikiMaintenance?: boolean }) =>
    config.wikiMaintenance === true ? { policy: { workgroupId: 'example' }, role: 'writer', digest: 'test' } : null,
}));

import type { ContainerConfig } from './container-config.js';
import { buildContainerArgs } from './container-runner.js';
import { withMailboxSession } from './session-manager.js';
import { closeDb, initMigratedTestDb } from './db/index.js';

const FOLDER = 'example-browser';
const agentGroup = { id: 'ag-example-browser', name: FOLDER, folder: FOLDER, agent_provider: null, created_at: '' };
const base: ContainerConfig = {
  mcpServers: {},
  packages: { apt: [], npm: [] },
  additionalMounts: [],
  skills: [],
};

const idleTimeouts = (args: string[]): string[] =>
  args.filter((arg, i) => args[i - 1] === '-e' && arg.startsWith('AGENT_BROWSER_IDLE_TIMEOUT_MS='));

describe('ordinary and wiki spawn environments', () => {
  beforeEach(async () => {
    await initMigratedTestDb();
    fs.mkdirSync(path.join(TEST_GROUPS_DIR, FOLDER), { recursive: true });
    vi.stubEnv('GITHUB_TOKEN', 'dummy');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await closeDb();
  });

  it.each([
    [false, null, 'system:tasks:daily', 'fresh', '5m'],
    [false, null, 'system:tasks:daily', 'continuous', '1h'],
    [false, null, 'system:tasks:dispatch-build', 'dispatch', '1h'],
    [false, null, 'system:tasks:daily', 'retry', '1h'],
    [false, null, 'system:tasks:daily', 'mixed', '1h'],
    [false, null, 'system:tasks:daily', 'wait', '1h'],
    [false, null, 'system:tasks:daily', 'missing', '1h'],
    [false, 'room', 'thread', 'fresh', '1h'],
    [true, null, 'system:tasks:daily', 'fresh', '5m'],
  ] as const)(
    'routes auto TTLs for wiki=%s, group=%s, thread=%s, %s',
    async (wikiMaintenance, group, thread, mode, ttl) => {
      const session = 'session-' + mode + String(wikiMaintenance) + String(group);
      if (mode !== 'missing')
        await withMailboxSession(agentGroup.id, session, async (mailbox) => {
          const task = {
            id: 'task',
            kind: 'task',
            timestamp: new Date().toISOString(),
            platformId: null,
            channelType: null,
            threadId: null,
            processAfter: null,
            recurrence: null,
            content: JSON.stringify({
              prompt: 'run',
              continuous: mode === 'continuous',
              dispatch: mode === 'dispatch' ? { contextKey: 'build' } : undefined,
            }),
          };
          await mailbox.insertMessage(task);
          await mailbox.insertMessage({ ...task, kind: 'system', id: 'recall-task', trigger: 0 });
          if (mode === 'dispatch') await mailbox.insertMessage({ ...task, id: 'again' });
          if (mode === 'retry') mailbox.retryWithBackoff(task.id, 0);
          if (mode === 'mixed') await mailbox.insertMessage({ ...task, kind: 'chat', id: 'chat' });
          if (mode === 'wait')
            await mailbox.insertMessage({
              ...task,
              kind: 'system',
              id: 'schedule-wake-later',
              processAfter: '2999-01-01T00:00:00.000Z',
            });
        });
      vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'dummy');
      vi.stubEnv('ANTHROPIC_BASE_URL', '');
      const args = await buildContainerArgs(
        [],
        'c',
        session,
        agentGroup,
        { ...base, wikiMaintenance, provider: 'claude', promptCacheTtl: 'auto' },
        'claude',
        {},
        agentGroup.id,
        undefined,
        group,
        'example',
        false,
        thread,
      );
      expect(args.filter((arg) => arg.includes('PROMPT_CACHE_TTL='))).toEqual([
        `CLAUDE_CODE_PROMPT_CACHE_TTL=${ttl}`,
        `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL=${ttl}`,
      ]);
    },
  );

  it('closes an idle browser after ten minutes in an ordinary session', async () => {
    const args = await buildContainerArgs([], 'c', 's', agentGroup, base, 'claude', {}, agentGroup.id);
    expect(idleTimeouts(args)).toEqual(['AGENT_BROWSER_IDLE_TIMEOUT_MS=600000']);
  });

  it('closes an idle browser after ten minutes in a wiki session, which builds its own environment', async () => {
    const config: ContainerConfig = { ...base, wikiMaintenance: true, provider: 'codex' };
    const args = await buildContainerArgs(
      [],
      'c',
      's',
      agentGroup,
      config,
      'codex',
      {},
      agentGroup.id,
      undefined,
      null,
      'example',
    );
    expect(args).toContain('NANOCLAW_WIKI_MAINTENANCE=1');
    expect(idleTimeouts(args)).toEqual(['AGENT_BROWSER_IDLE_TIMEOUT_MS=600000']);
  });

  it.each([
    { kind: 'ordinary', config: base, provider: 'claude' },
    { kind: 'wiki', config: { ...base, wikiMaintenance: true, provider: 'codex' }, provider: 'codex' },
  ])('stamps the inbound-mount label only on a $kind spawn that carries the mount', async ({ config, provider }) => {
    const inboundRoot = path.join(TEST_DATA_DIR, 'v2-session-inbound', agentGroup.id, 's');
    fs.mkdirSync(inboundRoot, { recursive: true });
    const inbound = { hostPath: inboundRoot, containerPath: '/workspace/.inbound', readonly: true };
    const spawnArgs = (mounts: (typeof inbound)[]) =>
      buildContainerArgs(mounts, 'c', 's', agentGroup, config, provider, {}, agentGroup.id, undefined, null, 'example');

    expect(await spawnArgs([inbound])).toContain('nanoclaw-inbound-mount=1');
    expect((await spawnArgs([])).filter((arg) => arg.startsWith('nanoclaw-inbound-mount'))).toEqual([]);
  });
});
