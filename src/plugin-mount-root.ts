/**
 * The read-only host directory every container mounts at /workspace/plugins, holding one empty directory per plugin
 * mounted beneath it. /workspace is the writable session directory, and a plain directory there could be renamed aside
 * with its plugin mounts inside it, leaving an agent-made tree where the runner loads guards from; a mount point cannot
 * be renamed. Content-addressed by the plugin names, so one directory serves every spawn that mounts the same plugins.
 */
import { createHash, randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';

import { DATA_DIR } from './config.js';
import { replaceUntrustedDirectory } from './fs-safety.js';
import type { VolumeMount } from './providers/provider-container-registry.js';
import { isDirectory } from './snapshot-store.js';

export const PLUGINS_CONTAINER_PATH = '/workspace/plugins';

/** The host directory for /workspace/plugins over these plugin names, built once and never changed. */
function pluginRootDir(names: readonly string[]): string {
  const bad = names.find((name) => name === '' || name === '.' || name === '..' || name.includes('/'));
  if (bad !== undefined) throw new Error(`A plugin mount names no plugin directory: ${PLUGINS_CONTAINER_PATH}/${bad}`);
  const sorted = [...new Set(names)].sort();
  const root = path.join(DATA_DIR, 'plugin-roots');
  const dir = path.join(root, createHash('sha256').update(sorted.join('\0')).digest('hex').slice(0, 32));
  if (isDirectory(dir)) return dir;
  const staged = path.join(root, `.staged-${randomUUID()}`);
  fs.mkdirSync(staged, { recursive: true });
  for (const name of sorted) fs.mkdirSync(path.join(staged, name));
  try {
    fs.renameSync(staged, dir);
  } catch (err) {
    fs.rmSync(staged, { recursive: true, force: true });
    if (!isDirectory(dir)) throw err;
  }
  return dir;
}

/**
 * The mount for /workspace/plugins over `mounts`, the spawn's other mounts. `workspace` is the host directory mounted
 * at /workspace: a link an earlier container left at its `plugins` entry would carry the mount wherever it points, so
 * anything there but a real directory is replaced by one.
 */
export function pluginMountRoot(mounts: readonly VolumeMount[], workspace: string): VolumeMount {
  const prefix = `${PLUGINS_CONTAINER_PATH}/`;
  const dir = pluginRootDir(
    mounts.flatMap((m) =>
      m.containerPath.startsWith(prefix) ? [m.containerPath.slice(prefix.length).split('/')[0]] : [],
    ),
  );
  if (!fs.lstatSync(path.join(workspace, 'plugins'), { throwIfNoEntry: false })?.isDirectory()) {
    replaceUntrustedDirectory(workspace, 'plugins');
  }
  return { hostPath: dir, containerPath: PLUGINS_CONTAINER_PATH, readonly: true, mustExist: true };
}
