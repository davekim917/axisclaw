import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, expect, it } from 'vitest';

import { createAgentGroup } from '../db/agent-groups.js';
import { ensureContainerConfig, updateContainerConfigScalars } from '../db/container-configs.js';
import { closeDb, initMigratedTestDb } from '../db/index.js';
import { openCodeModelAliases } from '../opencode-model-aliases.js';
import { sessionHostStateDirFor } from '../session-manager.js';
import './opencode.js';
import { getProviderContainerConfig } from './provider-container-registry.js';

const DENIED = [
  {
    provider: 'opencode',
    slug: 'opencode-go/blocked-model',
    reason: 'fixture',
    created_at: '2026-01-01T00:00:00.000Z',
  },
];
const CASES: Record<string, { model: string; effort: string }> = {
  'denied db model': { model: 'opencode-go/blocked-model', effort: 'max' },
  'aliased db model': { model: 'savant', effort: 'medium' },
  'bedrock db model': { model: 'bedrock-runtime/global.amazon.ergo-1.0', effort: 'xhigh' },
};

async function captureHostOpenCode() {
  const contribute = getProviderContainerConfig('opencode')!;
  const spawns: Record<string, unknown> = {};
  for (const [name, { model, effort }] of Object.entries(CASES)) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-opencode-pin-'));
    const id = name.replaceAll(' ', '-');
    try {
      await createAgentGroup({ id, name, folder: id, agent_provider: null, created_at: '2026-01-01T00:00:00.000Z' });
      await ensureContainerConfig(id, 'opencode');
      await updateContainerConfigScalars(id, { model, effort });
      const sessionDir = path.join(root, 'session');
      const { env } = await contribute({
        sessionDir,
        agentGroupId: id,
        agentGroupFolder: id,
        groupDir: path.join(root, 'group'),
        selectedSkills: [],
        hostEnv: { HOME: path.join(root, 'home') } as NodeJS.ProcessEnv,
        workgroupId: 'wg-test',
        workgroupExcludePlugins: [],
        deniedModels: DENIED,
      });
      const staged = fs.readFileSync(
        path.join(sessionHostStateDirFor(sessionDir), 'opencode-config', 'opencode.json'),
        'utf8',
      );
      spawns[name] = { env: JSON.parse(JSON.stringify(env).replaceAll(root, '<root>')), staged };
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
  return { aliases: { ...openCodeModelAliases() }, spawns };
}

const pins = JSON.parse(
  fs.readFileSync(
    new URL('../../container/agent-runner/src/providers/__test-fixtures__/opencode/1x-pins.json', import.meta.url),
    'utf8',
  ),
);

beforeEach(async () => {
  await initMigratedTestDb();
});

afterEach(async () => {
  await closeDb();
});

it('spawns OpenCode 1.x with the aliases, env and staged config main produced', async () => {
  expect(await captureHostOpenCode()).toEqual({ aliases: pins.aliases, spawns: pins.spawns });
});
