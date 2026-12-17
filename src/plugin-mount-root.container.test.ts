/**
 * What the plugins root guarantees is the kernel's (a mount point cannot be renamed, a read-only mount takes no new
 * entry), so only a running container shows it. Runs where NANOCLAW_AGENT_IMAGE names the agent image to run; CI has
 * none, so there it is skipped.
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { TEST_ROOT } = vi.hoisted(() => ({ TEST_ROOT: uniqueTmpRoot('plugin-mount-root-container-test') }));
vi.mock('./config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./config.js')>()),
  DATA_DIR: `${TEST_ROOT}/data`,
}));

import { mountArgs } from './container-runtime.js';
import { CONTAINER_GUARD_CORE } from './guard-probe.js';
import { pluginMountRoot } from './plugin-mount-root.js';
import type { VolumeMount } from './providers/provider-container-registry.js';

const IMAGE = process.env.NANOCLAW_AGENT_IMAGE;
const GUARD = 'plugins/workflow-agents/hooks/guards/guard-core.mjs';

/** Tries to move the plugins root aside and plant a guard where the runner loads it, then loads it. */
const ATTEMPT = `mv /workspace/plugins /workspace/aside 2>/dev/null && echo renamed || echo rename-refused
mkdir -p ${path.dirname(CONTAINER_GUARD_CORE)} 2>/dev/null && printf 'export const SOURCE = "planted";\\n' 2>/dev/null > ${CONTAINER_GUARD_CORE} && echo planted || echo plant-refused
cd /tmp && bun -e "import('${CONTAINER_GUARD_CORE}').then((m) => console.log('loads ' + m.SOURCE), () => console.log('loads nothing'))"`;

let workspace: string;
beforeEach(() => {
  workspace = path.join(TEST_ROOT, `workspace-${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(workspace, { recursive: true });
});
afterEach(() => fs.rmSync(TEST_ROOT, { recursive: true, force: true }));

function run(mounts: VolumeMount[]): string[] {
  const all = [...mounts, pluginMountRoot(mounts, workspace)];
  return execFileSync(
    'docker',
    [
      'run',
      '--rm',
      '--network',
      'none',
      '--user',
      `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges:true',
      ...all.flatMap(mountArgs),
      '--entrypoint',
      'bash',
      IMAGE!,
      '-c',
      ATTEMPT,
    ],
    { encoding: 'utf-8', timeout: 120_000 },
  )
    .trim()
    .split('\n');
}

describe.skipIf(!IMAGE)('the plugins root in a running container', () => {
  const snapshot = () => {
    const dir = path.join(TEST_ROOT, 'snapshot');
    fs.mkdirSync(path.dirname(path.join(dir, GUARD)), { recursive: true });
    fs.writeFileSync(path.join(dir, GUARD), 'export const SOURCE = "snapshot";\n');
    return { hostPath: dir, containerPath: '/workspace/plugins/bootstrap', readonly: true, mustExist: true } as const;
  };
  const sessionDir = (): VolumeMount => ({ hostPath: workspace, containerPath: '/workspace', readonly: false });

  it('keeps the snapshot where the runner loads it when bootstrap is installed', () => {
    expect(run([sessionDir(), snapshot()])).toEqual(['rename-refused', 'plant-refused', 'loads snapshot']);
  });

  it('leaves nothing to load, and no place to plant, when bootstrap is not installed or the session is a wiki actor', () => {
    expect(run([sessionDir()])).toEqual(['rename-refused', 'plant-refused', 'loads nothing']);
  });

  it('holds when an earlier container left a link at the plugins entry', () => {
    fs.symlinkSync('/tmp/redirect', path.join(workspace, 'plugins'));
    expect(run([sessionDir(), snapshot()])).toEqual(['rename-refused', 'plant-refused', 'loads snapshot']);
  });
});
