/** Bind-mount inspection for running containers; a module of its own to avoid a worktree-cleanup import cycle. */
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

import { CONTAINER_RUNTIME_BIN, runRuntime } from './container-runtime.js';

const LIST_TIMEOUT_MS = 30_000;
const INSPECT_TIMEOUT_MS = 60_000;
const LIST_ARGS = ['ps', '-q'];
const inspectArgs = (ids: string[]): string[] => [
  'inspect',
  '--format',
  '{{range .Mounts}}{{.Source}}\n{{end}}',
  ...ids,
];

function outputLines(output: string): string[] {
  return output
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * Every host path bind-mounted into a running container, asked of the runtime directly (`isContainerRunning` sees
 * only this process's containers). `null`: the runtime could not be listed, so assume it owns the path.
 */
export function runningContainerMounts(): string[] | null {
  try {
    const run = (args: string[], timeout: number) =>
      execFileSync(CONTAINER_RUNTIME_BIN, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout });
    const ids = outputLines(run(LIST_ARGS, LIST_TIMEOUT_MS));
    if (ids.length === 0) return [];
    return outputLines(run(inspectArgs(ids), INSPECT_TIMEOUT_MS));
  } catch {
    return null;
  }
}

/** `runningContainerMounts` for a caller on the host's event loop, which a synchronous listing would stall. */
export async function runningContainerMountsAsync(): Promise<string[] | null> {
  try {
    const ids = outputLines(await runRuntime(LIST_ARGS, LIST_TIMEOUT_MS));
    if (ids.length === 0) return [];
    return outputLines(await runRuntime(inspectArgs(ids), INSPECT_TIMEOUT_MS));
  } catch {
    return null;
  }
}

/**
 * 'is-mount-source': the target is or contains a running container's mount source; never removable.
 * 'inside-mount-source': it lives under one (every scratch clone in an active group does); the idle + git proof
 * and the quarantine recheck decide. 'clear': no overlap.
 */
export type MountRelation = 'is-mount-source' | 'inside-mount-source' | 'clear';

export function mountRelation(resolvedTarget: string, mounts: string[]): MountRelation {
  let relation: MountRelation = 'clear';
  for (const mount of mounts) {
    let source = mount;
    try {
      source = fs.realpathSync(mount);
    } catch {
      // A mount source gone from the host still names the tree the container was given.
    }
    if (source === resolvedTarget || source.startsWith(`${resolvedTarget}${path.sep}`)) {
      return 'is-mount-source';
    }
    if (resolvedTarget.startsWith(`${source}${path.sep}`)) relation = 'inside-mount-source';
  }
  return relation;
}

export function relationToMounts(target: string, mounts: string[]): MountRelation {
  let resolved: string;
  try {
    resolved = fs.realpathSync(target);
  } catch {
    return 'is-mount-source'; // A path we cannot resolve is a path we cannot clear.
  }
  return mountRelation(resolved, mounts);
}
