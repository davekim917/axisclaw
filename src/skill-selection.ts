import fs from 'fs';
import path from 'path';

import type { ContainerConfig } from './container-config.js';
import { splitExcludedPlugins } from './plugin-exclusions.js';
import {
  defaultSkillRoots,
  loadPluginPolicy,
  packedPlugins,
  pluginAllowedForWorkgroup,
  requiredPlugin,
  type PluginPolicy,
  type SkillRoots,
} from './plugin-scopes.js';

export interface SkillAudience {
  workgroupId: string | null | undefined;
  /** The group's effective `excludePlugins`: its workgroup's plus its own. */
  excludePlugins: readonly string[];
}

function sharedSkills(skillsRoot: string): string[] {
  if (!fs.existsSync(skillsRoot)) return [];
  return fs
    .readdirSync(skillsRoot)
    .filter((entry) => fs.statSync(path.join(skillsRoot, entry), { throwIfNoEntry: false })?.isDirectory())
    .sort();
}

function delivered(plugin: string, audience: SkillAudience, policy: PluginPolicy, pluginsRoot: string): boolean {
  return (
    !splitExcludedPlugins(audience.excludePlugins).topLevel.has(plugin) &&
    pluginAllowedForWorkgroup(plugin, audience.workgroupId, policy.plugins) &&
    fs.existsSync(path.join(pluginsRoot, plugin))
  );
}

/**
 * The shared container skills one group gets. `'all'` is recomputed from `container/skills/`, so a new skill appears by
 * itself; the policy's `skills` scopes narrow that and an explicit list alike.
 */
export function selectedSkillNames(
  config: Pick<ContainerConfig, 'skills'>,
  audience: SkillAudience,
  roots: SkillRoots = defaultSkillRoots(),
): string[] {
  const policy = loadPluginPolicy();
  // An explicit list predates the packs, and a pack without its entry skill would be out of the agent's sight.
  const requested =
    config.skills === 'all'
      ? sharedSkills(roots.skillsRoot)
      : [
          ...config.skills,
          ...packedPlugins(policy, roots)
            .filter((plugin) => delivered(plugin, audience, policy, roots.pluginsRoot))
            .map((plugin) => policy.packs.get(plugin)!),
        ];
  return [...new Set(requested)].filter((name) => {
    if (!pluginAllowedForWorkgroup(name, audience.workgroupId, policy.skills)) return false;
    const plugin = requiredPlugin(path.join(roots.skillsRoot, name));
    return plugin === undefined || delivered(plugin, audience, policy, roots.pluginsRoot);
  });
}
