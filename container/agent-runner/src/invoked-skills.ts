import fs from 'fs';
import path from 'path';

import { loadExcludedPlugins } from './excluded-plugins.js';
import { escapeXml } from './formatter.js';
import type { ExcludedPlugins } from './plugin-exclusions.js';
import {
  discoverPortableSkills,
  isModelInvocationDisabled,
  isWithinResolvedRoot,
  resolveRealPath,
  type DiscoveredSkill,
} from './plugin-skill-discovery.js';
import type { MessageInRow } from './db/messages-in.js';
import { providerContract } from './providers/contract.js';

const CONTAINER_PLUGINS_DIR = '/workspace/plugins';

export interface InvokedSkill {
  name: string;
  plugin: string;
  body: string;
  /** Where the skill's own files live, so the relative paths its body names resolve. */
  directory: string;
}

export interface InvokedSkillOptions {
  pluginsRoot?: string;
  excludePlugins?: ExcludedPlugins;
}

/** Maps a chat command such as `/pstack:reframe` to the skill it runs, or null. */
export type InvokedSkillResolver = (command: string) => InvokedSkill | null;

/** Undefined when the provider runs a named skill itself: native slash dispatch (Claude). */
export function invokedSkillResolverFor(
  provider: { readonly supportsNativeSlashCommands: boolean },
  providerName: string,
  opts: InvokedSkillOptions = {},
): InvokedSkillResolver | undefined {
  return provider.supportsNativeSlashCommands ? undefined : invokedSkillResolver(providerName, opts);
}

/**
 * A skill that sets `disable-model-invocation` runs only when a person names it. A provider that loads plugins
 * natively has its own way to name one (Codex's `$plugin:skill`), so this returns undefined for it. For the rest, a
 * leading `/<plugin>:<skill>` (Claude's own form) resolves against the plugins mounted for the group, with the
 * mirror's runtime and delivery and the group's plugin exclusions. Naming the plugin means no other skill source can
 * own the command, so a bare `/<skill>` is left as text.
 */
function invokedSkillResolver(
  providerName: string,
  opts: InvokedSkillOptions = {},
): InvokedSkillResolver | undefined {
  const delivery = providerContract(providerName).skills;
  if (delivery.nativePluginLoading) return undefined;
  let byCommand: Map<string, { skill: DiscoveredSkill; file: string }> | undefined;
  const index = () => {
    if (byCommand) return byCommand;
    byCommand = new Map();
    const skills = discoverPortableSkills(opts.pluginsRoot ?? CONTAINER_PLUGINS_DIR, {
      runtime: delivery.runtime,
      delivery,
      excludePlugins: opts.excludePlugins ?? loadExcludedPlugins(),
    });
    for (const skill of skills) {
      const file = containedSkillFile(skill);
      if (file === null || !isModelInvocationDisabled(skill.skillDir)) continue;
      byCommand.set(`/${claudePluginName(skill)}:${skill.name}`.toLowerCase(), { skill, file });
    }
    return byCommand;
  };
  return (command) => {
    const hit = index().get(command.toLowerCase());
    if (!hit) return null;
    try {
      const body = fs
        .readFileSync(hit.file, 'utf-8')
        .replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '')
        .trim();
      return { name: hit.skill.name, plugin: claudePluginName(hit.skill), body, directory: path.dirname(hit.file) };
    } catch {
      return null;
    }
  };
}

/**
 * The plugin name Claude puts before the colon: the `name` in the nearest `.claude-plugin/plugin.json` above the skill
 * within its repository, else the checkout folder discovery reports.
 */
function claudePluginName(skill: DiscoveredSkill): string {
  const root = path.resolve(skill.pluginRoot);
  const inRepo = (dir: string) => dir === root || dir.startsWith(root + path.sep);
  for (let dir = path.resolve(skill.skillDir); inRepo(dir); dir = path.dirname(dir)) {
    try {
      const name = (JSON.parse(fs.readFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), 'utf-8')) as { name?: unknown })
        .name;
      if (typeof name === 'string' && name.trim()) return name.trim();
    } catch {
      /* no manifest at this level */
    }
    if (dir === root) break;
  }
  return skill.plugin;
}

/** The SKILL.md a skill resolves to, only when it stays inside its own plugin repository. */
function containedSkillFile(skill: DiscoveredSkill): string | null {
  const root = resolveRealPath(skill.pluginRoot);
  const file = resolveRealPath(path.join(skill.skillDir, 'SKILL.md'));
  return root !== null && file !== null && isWithinResolvedRoot(file, root) ? file : null;
}

/**
 * A person typed it: a platform message the chat-sdk bridge stored with `author.isBot === false`, the host's existing
 * human-author signal. Peer sends, self-addressed rows, `ncl` and CLI-socket sends are plain `chat` rows anyone on
 * the host can produce, and bot posts carry `isBot: true`, so none of them runs a skill meant only for a person.
 */
export function isHumanIngress(msg: MessageInRow): boolean {
  if (msg.kind !== 'chat-sdk') return false;
  try {
    const content = JSON.parse(msg.content) as { author?: { isBot?: unknown }; origin?: unknown };
    return content.origin !== 'host' && content.author?.isBot === false;
  } catch {
    return false;
  }
}

/** Appended after the formatted messages; the person's own message stays where it was, as written. */
export function formatInvokedSkill(skill: InvokedSkill, messageSeq: number | null): string {
  const target = messageSeq === null ? 'The message above' : `Message ${messageSeq}`;
  const seqAttr = messageSeq === null ? '' : ` message="${messageSeq}"`;
  const command = `/${escapeXml(skill.plugin)}:${escapeXml(skill.name)}`;
  return [
    `<invoked-skill name="${escapeXml(skill.name)}" plugin="${escapeXml(skill.plugin)}"${seqAttr}>`,
    `${target} invokes the ${command} skill by name. Follow these instructions, applied to the text after the command in that message.`,
    `Base directory for this skill: ${escapeXml(skill.directory)}. Relative paths in it resolve against that directory.`,
    '',
    escapeXml(skill.body),
    '</invoked-skill>',
  ].join('\n');
}
