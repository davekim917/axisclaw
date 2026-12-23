/**
 * `ncl groups config prune-exclusions`: after a plugin folder is deleted from ~/plugins, every `excludePlugins`
 * entry naming it makes the spawn refuse (an exclusion that matches nothing withholds nothing). The operator, who
 * knows what was deleted, removes those entries here; exact matches only.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { CODEX_LOGIN_EXCLUSION } from './codex-accounts.js';
import { GROUPS_DIR } from './config.js';
import { updateContainerConfig } from './container-config.js';
import { getAllAgentGroups } from './db/agent-groups.js';
import { getAllWorkgroupAccessRows, removeWorkgroupExclusionReturningPrevious } from './db/workgroup-access.js';
import { validateExcludePlugins } from './plugin-exclusions.js';
import { parseWorkgroupAccessRow } from './workgroup-access.js';

export interface ExclusionPrunePlan {
  plugin: string;
  /** Registered groups whose container.json names it exactly. */
  groups: { folder: string; file: string; excludePlugins: string[] }[];
  workgroups: { id: string; excludePlugins: string[] }[];
  /** Entries beneath it (`<plugin>/...`): reported, never pruned, since each is its own exclusion. */
  descendants: { where: string; entry: string }[];
  /** container.json files not checked: not a regular file inside its group folder, or not a valid config. */
  skipped: { file: string; why: string }[];
}

/**
 * Throws unless `plugin` is a valid exclusion spelling and the host can show nothing is at ~/plugins/<plugin>. An
 * ancestor that is a symlink may resolve only inside the container, so absence beneath it cannot be shown here.
 */
function assertPluginGone(plugin: string): void {
  validateExcludePlugins([plugin]);
  if (plugin === CODEX_LOGIN_EXCLUSION) {
    throw new Error(
      `"${plugin}" also withholds the Codex login, with or without a plugin of that name, so it is not pruned; ` +
        'to give a group the login, remove the entry from that group or workgroup',
    );
  }
  const root = path.join(os.homedir(), 'plugins');
  const segments = plugin.split('/');
  for (let depth = 1; depth <= segments.length; depth++) {
    const p = path.join(root, ...segments.slice(0, depth));
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(p);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw new Error(`cannot tell whether ${p} exists (${(err as Error).message}); not pruning`, { cause: err });
    }
    if (depth === segments.length) {
      throw new Error(`${p} still exists: an exclusion naming it still withholds it, so it is not pruned`);
    }
    if (stat.isSymbolicLink()) {
      throw new Error(
        `${p} is a symlink, which may resolve inside a container where the host cannot look; not pruning`,
      );
    }
  }
}

/** The group's container.json when it is a regular file directly inside a real (non-symlink) group folder. */
function confinedConfigFile(folder: string): { file: string } | { file: string; why: string } {
  const dir = path.join(GROUPS_DIR, folder);
  const file = path.join(dir, 'container.json');
  if (path.dirname(dir) !== path.resolve(GROUPS_DIR)) return { file, why: 'folder is outside groups/' };
  try {
    if (!fs.lstatSync(dir).isDirectory()) return { file, why: 'group folder is not a directory' };
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) return { file, why: 'container.json is not a regular file' };
  } catch (err) {
    return { file, why: (err as Error).message };
  }
  return { file };
}

function pathPresent(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

export async function planExclusionPrune(plugin: string): Promise<ExclusionPrunePlan> {
  assertPluginGone(plugin);
  const plan: ExclusionPrunePlan = { plugin, groups: [], workgroups: [], descendants: [], skipped: [] };
  const below = (where: string, list: readonly string[]) => {
    for (const entry of list) if (entry.startsWith(`${plugin}/`)) plan.descendants.push({ where, entry });
  };
  const folders = [...new Set((await getAllAgentGroups()).map((g) => g.folder))].sort();
  for (const folder of folders) {
    const target = confinedConfigFile(folder);
    if ('why' in target) {
      if (pathPresent(path.join(GROUPS_DIR, folder))) plan.skipped.push(target);
      continue;
    }
    let entries: string[];
    try {
      const raw = JSON.parse(fs.readFileSync(target.file, 'utf8')) as { excludePlugins?: unknown };
      entries = validateExcludePlugins(raw.excludePlugins) ?? [];
    } catch (err) {
      plan.skipped.push({ file: target.file, why: (err as Error).message });
      continue;
    }
    if (entries.includes(plugin)) plan.groups.push({ folder, file: target.file, excludePlugins: entries });
    below(`group ${folder}`, entries);
  }
  for (const row of await getAllWorkgroupAccessRows()) {
    const entries = parseWorkgroupAccessRow(row.id, row).excludePlugins;
    if (entries.includes(plugin)) plan.workgroups.push({ id: row.id, excludePlugins: entries });
    below(`workgroup ${row.id}`, entries);
  }
  return plan;
}

export interface ExclusionPruneResult {
  /** Each list as it stood just before the removal: recovery is re-adding the one entry. */
  committed: { groups: { folder: string; previous: string[] }[]; workgroups: { id: string; previous: string[] }[] };
  failed: { target: string; error: string }[];
}

/**
 * Removes the exact entry from each list the plan found. Under each file's lock it re-checks that the plugin is still
 * gone and the file still confined and still naming the entry. A workgroup's
 * previous list is read in the same transaction as its removal. A target that fails is reported and the rest go on.
 */
export async function applyExclusionPrune(plan: ExclusionPrunePlan): Promise<ExclusionPruneResult> {
  const result: ExclusionPruneResult = {
    committed: { groups: [], workgroups: [] },
    failed: [],
  };
  const fail = (target: string, err: unknown) =>
    result.failed.push({ target, error: err instanceof Error ? err.message : String(err) });
  for (const target of plan.groups) {
    let previous: string[] | undefined;
    try {
      await updateContainerConfig(target.folder, (config) => {
        assertPluginGone(plan.plugin);
        const confined = confinedConfigFile(target.folder);
        if ('why' in confined) throw new Error(`${confined.file}: ${confined.why}`);
        if (!config.excludePlugins?.includes(plan.plugin)) return;
        previous = [...config.excludePlugins];
        config.excludePlugins = config.excludePlugins.filter((e) => e !== plan.plugin);
      });
    } catch (err) {
      fail(`group ${target.folder}`, err);
      continue;
    }
    if (previous) result.committed.groups.push({ folder: target.folder, previous });
  }
  for (const target of plan.workgroups) {
    try {
      assertPluginGone(plan.plugin);
      const previous = await removeWorkgroupExclusionReturningPrevious(target.id, 'exclude_plugins', plan.plugin);
      if (previous) result.committed.workgroups.push({ id: target.id, previous });
    } catch (err) {
      fail(`workgroup ${target.id}`, err);
    }
  }
  return result;
}
