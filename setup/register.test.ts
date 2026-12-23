import fs from 'node:fs';
import path from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';

import { getAgentGroupByFolder } from '../src/db/agent-groups.js';
import { closeDb } from '../src/db/connection.js';
import {
  ensureContainerConfig,
  getContainerConfig,
  updateContainerConfigScalars,
} from '../src/db/container-configs.js';
import { containerConfigLockPath } from '../src/container-config.js';
import { withFileLock } from '../src/file-lock.js';
import { getMessagingGroupAgentByPair, getMessagingGroupByPlatform } from '../src/db/messaging-groups.js';
import { allowWritesTo } from '../src/test-hermeticity.js';
import { run } from './register.js';

const { root, defaultProviderBox } = vi.hoisted(() => ({
  root: uniqueTmpRoot('setup-register'),
  defaultProviderBox: { value: 'claude' },
}));

vi.mock('../src/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/config.js')>()),
  DATA_DIR: path.join(root, 'data'),
  GROUPS_DIR: path.join(root, 'groups'),
  get DEFAULT_AGENT_PROVIDER() {
    return defaultProviderBox.value;
  },
}));

vi.mock('../src/env.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/env.js')>()),
  readEnvFileMatching: (pattern: RegExp) =>
    Object.fromEntries(
      ['SLACK_SIGNING_SECRET', 'SLACK_SIGNING_SECRET_EXAMPLE']
        .filter((key) => pattern.test(key))
        .map((key) => [key, 'fixture']),
    ),
}));

allowWritesTo(root);

afterEach(() => {
  defaultProviderBox.value = 'claude';
  closeDb();
});

it('stamps DEFAULT_AGENT_PROVIDER into both container_configs and container.json on fresh registration', async () => {
  defaultProviderBox.value = 'codex';
  const folder = 'codex-fresh';
  await run(['--channel', 'slack', '--platform-id', 'slack:D0CODEX1', '--name', 'Codex chat', '--folder', folder]);

  const agent = await getAgentGroupByFolder(folder);
  expect(agent).toBeDefined();
  expect((await getContainerConfig(agent!.id))?.provider).toBe('codex');
  const containerJson = JSON.parse(fs.readFileSync(path.join(root, 'groups', folder, 'container.json'), 'utf-8')) as {
    provider?: string;
  };
  expect(containerJson.provider).toBe('codex');
});

it('does not overwrite an existing group container.json provider on re-registration', async () => {
  defaultProviderBox.value = 'codex';
  const folder = 'codex-existing';
  await run(['--channel', 'slack', '--platform-id', 'slack:D0CODEX2', '--name', 'First chat', '--folder', folder]);

  defaultProviderBox.value = 'opencode';
  await run(['--channel', 'slack', '--platform-id', 'slack:D0CODEX3', '--name', 'Second chat', '--folder', folder]);

  const agent = await getAgentGroupByFolder(folder);
  expect((await getContainerConfig(agent!.id))?.provider).toBe('codex');
  const containerJson = JSON.parse(fs.readFileSync(path.join(root, 'groups', folder, 'container.json'), 'utf-8')) as {
    provider?: string;
  };
  expect(containerJson.provider).toBe('codex');
});

it('stages fresh container.json in host-only dir, cleans up on rename failure, and materializes on retry', async () => {
  defaultProviderBox.value = 'codex';
  const folder = 'codex-interrupted-retry';
  const groupDir = path.join(root, 'groups', folder);
  const targetConfig = path.join(groupDir, 'container.json');
  const hostStageDir = path.join(root, 'data', 'locks', 'container-config', '.stage');

  const realRename = fs.renameSync;
  let failedOnce = false;
  let stagedSrc = '';
  const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((...args) => {
    if (!failedOnce && String(args[1]) === targetConfig) {
      failedOnce = true;
      stagedSrc = String(args[0]);
      throw new Error('simulated crash before container.json rename');
    }
    return realRename(...(args as Parameters<typeof fs.renameSync>));
  });

  try {
    await expect(
      run(['--channel', 'slack', '--platform-id', 'slack:D0RETRY1', '--name', 'Retry chat', '--folder', folder]),
    ).rejects.toThrow('simulated crash before container.json rename');
  } finally {
    renameSpy.mockRestore();
  }

  expect(stagedSrc).not.toBe('');
  expect(stagedSrc.startsWith(groupDir + path.sep)).toBe(false);
  expect(stagedSrc.startsWith(hostStageDir + path.sep)).toBe(true);
  expect(fs.existsSync(stagedSrc)).toBe(false);
  expect(fs.existsSync(targetConfig)).toBe(false);
  expect(fs.readdirSync(groupDir).filter((name) => name.includes('.tmp'))).toEqual([]);
  expect(await getMessagingGroupByPlatform('slack', 'slack:D0RETRY1', 'slack')).toBeUndefined();

  // Retry succeeds even if DEFAULT_AGENT_PROVIDER changed meanwhile, materializing from the DB row.
  defaultProviderBox.value = 'claude';
  await run(['--channel', 'slack', '--platform-id', 'slack:D0RETRY1', '--name', 'Retry chat', '--folder', folder]);

  const agent = await getAgentGroupByFolder(folder);
  expect((await getContainerConfig(agent!.id))?.provider).toBe('codex');
  const containerJson = JSON.parse(fs.readFileSync(targetConfig, 'utf-8')) as { provider?: string };
  expect(containerJson.provider).toBe('codex');
  expect(await getMessagingGroupByPlatform('slack', 'slack:D0RETRY1', 'slack')).toBeDefined();
});

it('falls back to GROUPS_DIR/.tmp-config-stage on EXDEV and fails closed if both staging roots hit EXDEV', async () => {
  defaultProviderBox.value = 'codex';
  const fallbackFolder = 'codex-exdev-fallback';
  const fallbackGroupDir = path.join(root, 'groups', fallbackFolder);
  const fallbackTarget = path.join(fallbackGroupDir, 'container.json');
  const primaryStageDir = path.join(root, 'data', 'locks', 'container-config', '.stage');
  const fallbackStageDir = path.join(root, 'groups', '.tmp-config-stage');

  const realRename = fs.renameSync;
  const attemptedSrcs: string[] = [];
  const exdevOnce = vi.spyOn(fs, 'renameSync').mockImplementation((...args) => {
    const src = String(args[0]);
    const dest = String(args[1]);
    if (dest === fallbackTarget) {
      attemptedSrcs.push(src);
      if (src.startsWith(primaryStageDir + path.sep)) {
        const err = Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' });
        throw err;
      }
    }
    return realRename(...(args as Parameters<typeof fs.renameSync>));
  });

  try {
    await run([
      '--channel',
      'slack',
      '--platform-id',
      'slack:D0EXDEV1',
      '--name',
      'EXDEV fallback chat',
      '--folder',
      fallbackFolder,
    ]);
  } finally {
    exdevOnce.mockRestore();
  }

  expect(attemptedSrcs).toHaveLength(2);
  expect(attemptedSrcs[0].startsWith(primaryStageDir + path.sep)).toBe(true);
  expect(attemptedSrcs[1].startsWith(fallbackStageDir + path.sep)).toBe(true);
  expect(fs.existsSync(attemptedSrcs[0])).toBe(false);
  expect(JSON.parse(fs.readFileSync(fallbackTarget, 'utf-8'))).toMatchObject({ provider: 'codex' });

  const doubleFolder = 'codex-exdev-double';
  const doubleGroupDir = path.join(root, 'groups', doubleFolder);
  const doubleTarget = path.join(doubleGroupDir, 'container.json');
  const doubleSrcs: string[] = [];
  const exdevAlways = vi.spyOn(fs, 'renameSync').mockImplementation((...args) => {
    const src = String(args[0]);
    const dest = String(args[1]);
    if (dest === doubleTarget) {
      doubleSrcs.push(src);
      const err = Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' });
      throw err;
    }
    return realRename(...(args as Parameters<typeof fs.renameSync>));
  });

  try {
    await expect(
      run([
        '--channel',
        'slack',
        '--platform-id',
        'slack:D0EXDEV2',
        '--name',
        'EXDEV fail closed chat',
        '--folder',
        doubleFolder,
      ]),
    ).rejects.toThrow('EXDEV');
  } finally {
    exdevAlways.mockRestore();
  }

  expect(doubleSrcs).toHaveLength(2);
  expect(doubleSrcs.every((src) => !src.startsWith(doubleGroupDir + path.sep))).toBe(true);
  expect(doubleSrcs.every((src) => !fs.existsSync(src))).toBe(true);
  expect(fs.existsSync(doubleTarget)).toBe(false);
  expect(fs.readdirSync(doubleGroupDir).filter((name) => name.includes('.tmp'))).toEqual([]);
  expect(await getMessagingGroupByPlatform('slack', 'slack:D0EXDEV2', 'slack')).toBeUndefined();
});

it('fails closed on a pre-existing truncated container.json instead of overwriting or falling back to Claude', async () => {
  defaultProviderBox.value = 'codex';
  const folder = 'truncated-container-json';
  const groupDir = path.join(root, 'groups', folder);
  const targetConfig = path.join(groupDir, 'container.json');
  fs.mkdirSync(groupDir, { recursive: true });
  fs.writeFileSync(targetConfig, '{"provider":');

  await expect(
    run(['--channel', 'slack', '--platform-id', 'slack:D0TRUNC1', '--name', 'Truncated chat', '--folder', folder]),
  ).rejects.toThrow(SyntaxError);

  expect(fs.readFileSync(targetConfig, 'utf-8')).toBe('{"provider":');
  expect(await getMessagingGroupByPlatform('slack', 'slack:D0TRUNC1', 'slack')).toBeUndefined();
});

it('preserves preexisting container.json provider and providerConfig when claiming a folder', async () => {
  defaultProviderBox.value = 'codex';
  const opencodeFolder = 'preexisting-opencode';
  const opencodeDir = path.join(root, 'groups', opencodeFolder);
  fs.mkdirSync(opencodeDir, { recursive: true });
  const initialOpencode = {
    provider: 'opencode2',
    providerConfig: { model: 'opencode-go/kimi-k2.6', effort: 'high' },
  };
  fs.writeFileSync(path.join(opencodeDir, 'container.json'), JSON.stringify(initialOpencode, null, 2) + '\n');

  await run([
    '--channel',
    'slack',
    '--platform-id',
    'slack:D0EXIST1',
    '--name',
    'Existing opencode',
    '--folder',
    opencodeFolder,
  ]);

  const opencodeAgent = await getAgentGroupByFolder(opencodeFolder);
  expect((await getContainerConfig(opencodeAgent!.id))?.provider).toBe('opencode2');
  expect(JSON.parse(fs.readFileSync(path.join(opencodeDir, 'container.json'), 'utf-8'))).toEqual(initialOpencode);

  const implicitClaudeFolder = 'preexisting-implicit-claude';
  const claudeDir = path.join(root, 'groups', implicitClaudeFolder);
  fs.mkdirSync(claudeDir, { recursive: true });
  const initialClaude = { model: 'opus', providerConfig: { customFlag: true } };
  fs.writeFileSync(path.join(claudeDir, 'container.json'), JSON.stringify(initialClaude, null, 2) + '\n');

  await run([
    '--channel',
    'slack',
    '--platform-id',
    'slack:D0EXIST2',
    '--name',
    'Existing claude',
    '--folder',
    implicitClaudeFolder,
  ]);

  const claudeAgent = await getAgentGroupByFolder(implicitClaudeFolder);
  expect((await getContainerConfig(claudeAgent!.id))?.provider).toBeNull();
  expect(JSON.parse(fs.readFileSync(path.join(claudeDir, 'container.json'), 'utf-8'))).toEqual(initialClaude);
});

it('reconciles a conflicting DB provider row to match an existing container.json without clobbering it', async () => {
  defaultProviderBox.value = 'codex';
  const folder = 'conflicting-db-row';
  await run(['--channel', 'slack', '--platform-id', 'slack:D0CONF1', '--name', 'Initial codex', '--folder', folder]);
  const initialAgent = await getAgentGroupByFolder(folder);
  expect((await getContainerConfig(initialAgent!.id))?.provider).toBe('codex');

  // Operator replaces container.json on disk with opencode2 + providerConfig (no top-level model/effort)
  // while DB still says codex with stale model and effort='low'.
  await updateContainerConfigScalars(initialAgent!.id, { model: 'gpt-5', effort: 'low' });
  const opencodeOnDisk = {
    provider: 'opencode2',
    providerConfig: { model: 'opencode-go/kimi-k2.6', effort: 'high' },
  };
  const filePath = path.join(root, 'groups', folder, 'container.json');
  fs.writeFileSync(filePath, JSON.stringify(opencodeOnDisk, null, 2) + '\n');
  await ensureContainerConfig(initialAgent!.id, 'codex');

  await run([
    '--channel',
    'slack',
    '--platform-id',
    'slack:D0CONF2',
    '--name',
    'Re-registered chat',
    '--folder',
    folder,
  ]);

  expect(JSON.parse(fs.readFileSync(filePath, 'utf-8'))).toEqual(opencodeOnDisk);
  const reconciled = await getContainerConfig(initialAgent!.id);
  expect(reconciled?.provider).toBe('opencode2');
  expect(reconciled?.model).toBeNull();
  expect(reconciled?.effort).toBeNull();

  // When DB provider already matches container.json (opencode2), legacy DB-only effort='minimal' is preserved.
  await updateContainerConfigScalars(initialAgent!.id, { effort: 'minimal' });
  await run([
    '--channel',
    'slack',
    '--platform-id',
    'slack:D0CONF3',
    '--name',
    'Same-provider re-register',
    '--folder',
    folder,
  ]);
  const preserved = await getContainerConfig(initialAgent!.id);
  expect(preserved?.provider).toBe('opencode2');
  expect(preserved?.effort).toBe('minimal');
  expect(JSON.parse(fs.readFileSync(filePath, 'utf-8'))).toEqual(opencodeOnDisk);
});

it('checks and creates container.json atomically under the config lock when created concurrently', async () => {
  defaultProviderBox.value = 'codex';
  const folder = 'concurrent-lock-create';
  const groupDir = path.join(root, 'groups', folder);
  const filePath = path.join(groupDir, 'container.json');
  const concurrentConfig = {
    provider: 'opencode2',
    providerConfig: { model: 'opencode-go/kimi-k2.6' },
  };

  let regPromise: Promise<void> | undefined;
  await withFileLock(containerConfigLockPath(folder), async () => {
    regPromise = run([
      '--channel',
      'slack',
      '--platform-id',
      'slack:D0LOCK1',
      '--name',
      'Concurrent chat',
      '--folder',
      folder,
    ]);
    await new Promise((resolve) => setTimeout(resolve, 150));
    fs.mkdirSync(groupDir, { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(concurrentConfig, null, 2) + '\n');
  });
  await regPromise;

  const agent = await getAgentGroupByFolder(folder);
  expect(JSON.parse(fs.readFileSync(filePath, 'utf-8'))).toEqual(concurrentConfig);
  expect((await getContainerConfig(agent!.id))?.provider).toBe('opencode2');
});

it.each([
  ['slack', 'slack:D0EXAMPLE1', [], 0, 'pattern', '.'],
  ['slack-example', 'D0EXAMPLE', [], 0, 'pattern', '.', 'slack:D0EXAMPLE'],
  ['slack', 'slack:C0EXAMPLE2', [], 1, 'mention', null],
  ['slack', 'slack:D0EXAMPLE3', ['--is-group', 'true'], 1, 'mention', null],
  ['slack', 'slack:C0EXAMPLE4', ['--is-group', 'false'], 0, 'pattern', '.'],
  ['discord', 'discord:@me:1234567890', [], 0, 'pattern', '.'],
  ['discord', 'discord:1234567890:1234567891', [], 1, 'mention', null],
  ['discord', 'discord:1234567892', [], 1, 'mention', null],
] as const)(
  'registers %s %s with flags %j',
  async (channel, platformId, flags, isGroup, mode, pattern, expectedPlatformId: string = platformId) => {
    const folder = 'fixture-agent';
    await run([
      '--channel',
      channel,
      '--platform-id',
      platformId,
      '--name',
      'Fixture chat',
      '--folder',
      folder,
      ...flags,
    ]);

    const group = await getMessagingGroupByPlatform(channel, expectedPlatformId, channel);
    const agent = await getAgentGroupByFolder(folder);
    expect(group?.is_group).toBe(isGroup);
    expect(await getMessagingGroupAgentByPair(group!.id, agent!.id)).toMatchObject({
      engage_mode: mode,
      engage_pattern: pattern,
    });
  },
);
