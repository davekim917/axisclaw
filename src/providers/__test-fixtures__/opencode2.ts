import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

import fs from 'node:fs';

import { agentRunnerSourcePath } from '../../agent-runner-source.js';
import { _setBootstrapSnapshotDepsForTesting } from '../../bootstrap-snapshot.js';
import { CONTAINER_PLUGINS_DIR, type McpServerConfig } from '../../container-config.js';
import { getProviderContainerConfig, type VolumeMount } from '../provider-container-registry.js';

export const grant = (server: McpServerConfig, tools: readonly string[], packageSha256?: string) => ({
  sha256: createHash('sha256').update(JSON.stringify(server)).digest('hex'),
  packageSha256,
  tools,
});

export function testContribution(
  groupDir: string,
  sessionDir: string,
  grants: unknown,
  hostEnv: Record<string, string> = {},
) {
  const factory = getProviderContainerConfig('opencode2');
  if (!factory) throw new Error('OpenCode 2 missing from the host provider barrel');
  const provider = factory({
    agentGroupId: 'sample',
    groupDir,
    sessionDir,
    selectedSkills: [],
    deniedModels: [],
    hostEnv: { ...hostEnv, NANOCLAW_OPENCODE2_MCP_GRANTS: JSON.stringify(grants) },
    workgroupId: 'sample-workgroup',
    workgroupExcludePlugins: [],
  });
  if (provider instanceof Promise) throw new Error('Expected synchronous staging');
  return provider;
}

/** A directory where the bootstrap snapshot store keeps a published snapshot; what the store publishes is its own test's. */
function publishedBootstrapSnapshot(): string {
  const store = path.join(os.homedir(), 'bootstrap-snapshots');
  const snapshot = path.join(store, '0123456789abcdef0123456789abcdef');
  fs.mkdirSync(snapshot, { recursive: true });
  _setBootstrapSnapshotDepsForTesting({ root: store });
  return snapshot;
}

export function trustedMounts(groupDir: string): VolumeMount[] {
  return [
    { hostPath: agentRunnerSourcePath(), containerPath: '/app/src', readonly: true },
    { hostPath: publishedBootstrapSnapshot(), containerPath: '/workspace/plugins/bootstrap', readonly: true },
    { hostPath: path.join(groupDir, 'plugins'), containerPath: CONTAINER_PLUGINS_DIR, readonly: true },
  ];
}
