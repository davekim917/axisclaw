/**
 * Plugin-skill discovery for Codex/OpenCode parity, shared by the host script and container-side setup.
 *
 * Per-plugin preference order (first match per skill name wins):
 *   1. `<plugin>/.agents/skills/<name>/SKILL.md`   (runtime-agnostic canonical)
 *   2. `<plugin>/skills/<name>/SKILL.md`
 *   3. `<plugin>/SKILL.md`                         (single-skill, name = plugin)
 *   4. `<plugin>/plugin/skills/<name>/SKILL.md`
 *   5. `<plugin>/<plugin>-cursor-integration/skills/<name>/SKILL.md`
 *   6. `<plugin>/<plugin>-claude-plugin/skills/<name>/SKILL.md`
 *
 * Codex-native plugin skill roots are skipped: mirroring them creates a second same-named install path.
 */
import fs from 'fs';
import path from 'path';

import { isExcludedPluginPath, splitExcludedPlugins, type ExcludedPlugins } from './plugin-exclusions.js';
import { parseYaml } from './skill-frontmatter-yaml.js';

export interface DiscoveredSkill {
  /** Skill name (used as `~/.codex/skills/<name>/` link basename) */
  name: string;
  /** Absolute path to the skill directory containing SKILL.md */
  skillDir: string;
  /** Plugin folder it came from */
  plugin: string;
  /**
   * Repository root that must CONTAIN every byte this skill contributes: a copy handed to an agent container moves
   * whatever a plugin-chosen path resolves to across the host→container boundary.
   */
  pluginRoot: string;
}

/** `fs.realpathSync`, or null when the path does not resolve. Null means refuse. */
export function resolveRealPath(target: string): string | null {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

/**
 * Is an already-resolved path inside an already-resolved root? Separator
 * boundary, so a sibling named `<root>-evil` cannot prefix-match.
 */
export function isWithinResolvedRoot(resolved: string, resolvedRoot: string): boolean {
  return resolved === resolvedRoot || resolved.startsWith(resolvedRoot + path.sep);
}

/** Plugins skipped entirely: Claude-only runtime functionality. */
export const DEFAULT_DENY_PLUGINS = new Set<string>([
  // bootstrap is walked with the finer-grained DENY_SUB_PLUGIN_SKILL_DIRS instead.
  // codex: Codex-plugin internal skills, already loaded via the codex Claude plugin.
  'codex',
  // design-artifact-loop ships in-tree; its standalone skill's cwd-based paths conflict with the in-container tool.
  'design-artifact-loop',
]);

/**
 * Per-runtime sub-plugin skill roots to ignore (`<plugin>/<sub-plugin-skills-segment>`). Deny a root for a
 * runtime ONLY when that runtime loads it through another path; skills that can't be invoked but can be read as
 * text should still be surfaced.
 */
const DENY_SUB_PLUGIN_SKILL_DIRS_BY_RUNTIME: Record<AgentRuntime, Set<string>> = {
  claude: new Set<string>([
    // workflow-agents: same skill names as the Claude workflow the Claude runtime already loads; a duplicate here.
    'bootstrap/plugins/workflow-agents/skills',
  ]),
  codex: new Set<string>([
    // Claude workflow: requires Claude's Skill/Agent tool.
    'bootstrap/plugins/workflow/skills',
    // Codex workflow: installed through `.codex-plugin/plugin.json`, not the
    // legacy skills mirror. Same-name collision would make precedence ambiguous.
    'bootstrap/plugins/workflow-agents/skills',
  ]),
  opencode: new Set<string>([
    // Claude workflow: requires Claude's Skill/Agent tool.
    'bootstrap/plugins/workflow/skills',
    // workflow-agents is NOT denied: opencode has no codex-plugin loader, and the skill text still helps.
  ]),
  agy: new Set<string>([
    // Neither has Claude's Skill or Agent tool; agy, like OpenCode, has no codex-plugin loader either.
    'bootstrap/plugins/workflow/skills',
  ]),
};

const AGENT_RUNTIMES = ['claude', 'codex', 'opencode', 'agy'] as const;
export type AgentRuntime = (typeof AGENT_RUNTIMES)[number];

function isAgentRuntime(value: unknown): value is AgentRuntime {
  return (AGENT_RUNTIMES as readonly unknown[]).includes(value);
}

/** Most-conservative fallback, for back-compat only; callers should pass `runtime`. */
const DEFAULT_RUNTIME: AgentRuntime = 'claude';

/** Runtime-specific skill copies; the `.agents/skills/` canonical version is preferred. */
const RUNTIME_SPECIFIC_DIRS = new Set<string>([
  '.claude',
  '.cursor',
  '.opencode',
  '.gemini',
  '.kiro',
  '.trae',
  '.trae-cn',
  '.qoder',
  '.rovodev',
  '.github',
  '.pi',
]);

/**
 * A plugin shipping `.codex-plugin/plugin.json` is loaded natively by Codex (skills plus its MCP server);
 * mirroring it would duplicate every skill without the MCP server. Orthogonal to `.nanoclaw-plugin.json`
 * `denySiblings`: a Codex-native plugin stays delivered to Codex, just not through the mirror.
 */
function loadedNativelyByCodex(pluginRootDir: string): boolean {
  return fs.existsSync(path.join(pluginRootDir, '.codex-plugin', 'plugin.json'));
}

/**
 * `~/plugins/<plugin>/.nanoclaw-plugin.json` is the single source of truth for which sibling providers get a
 * plugin (default all; `denySiblings` is the exception list). Re-read on every reconcile and spawn.
 */
export function readPluginDenySiblings(pluginDir: string): Set<AgentRuntime> {
  try {
    const raw = fs.readFileSync(path.join(pluginDir, '.nanoclaw-plugin.json'), 'utf-8');
    const parsed = JSON.parse(raw) as { denySiblings?: unknown };
    const list = Array.isArray(parsed.denySiblings) ? parsed.denySiblings : [];
    return new Set(list.filter(isAgentRuntime));
  } catch {
    // No marker / unreadable / malformed → deliver to all siblings (the default).
    return new Set();
  }
}

function hasSkillMd(dir: string): boolean {
  try {
    return fs.statSync(path.join(dir, 'SKILL.md')).isFile();
  } catch {
    return false;
  }
}

function isDanglingLink(p: string): boolean {
  try {
    if (!fs.lstatSync(p).isSymbolicLink()) return false;
  } catch {
    return false;
  }
  try {
    fs.statSync(p);
    return false;
  } catch {
    return true;
  }
}

/** The first of `base`, the components between it and `target`, and `target` that is a link whose target is gone. */
function danglingOnPath(base: string, target: string): string | null {
  if (isDanglingLink(base)) return base;
  let current = base;
  for (const part of path.relative(base, target).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    if (isDanglingLink(current)) return current;
    if (!fs.existsSync(current)) return null;
  }
  return null;
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function readFrontmatter(skillMd: string): Record<string, string> {
  try {
    const content = fs.readFileSync(skillMd, 'utf-8');
    if (!content.startsWith('---')) return {};
    const end = content.indexOf('\n---', 3);
    if (end < 0) return {};
    const block = content.slice(4, end);
    const result: Record<string, string> = {};
    for (const line of block.split('\n')) {
      const m = line.match(/^([a-z][a-z0-9_-]*)\s*:\s*(.*)$/i);
      if (m) result[m[1]] = m[2].trim();
    }
    return result;
  } catch {
    return {};
  }
}

function isUserInvocable(skillDir: string): boolean {
  const fm = readFrontmatter(path.join(skillDir, 'SKILL.md'));
  return fm['user-invocable'] !== 'false';
}

export function readSkillMeta(skillDir: string): Record<string, unknown> | null {
  let content: string;
  try {
    content = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf-8');
  } catch {
    return null;
  }
  const block = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content)?.[1];
  if (block === undefined) return null;
  let data: unknown;
  try {
    data = parseYaml(block);
  } catch {
    return null;
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return null;
  return data as Record<string, unknown>;
}

export function isModelInvocationDisabled(skillDir: string): boolean {
  return readSkillMeta(skillDir)?.['disable-model-invocation'] === true;
}

function readPluginName(skillDir: string): string | null {
  const meta = readSkillMeta(skillDir);
  if (meta !== null) return typeof meta.name === 'string' && meta.name !== '' ? meta.name : null;
  const fm = readFrontmatter(path.join(skillDir, 'SKILL.md'));
  return fm.name || null;
}

/** One plugin folder's portable skills in preference order, each name once. */
function discoverInPlugin(
  pluginDir: string,
  pluginName: string,
  denySubPluginSkillDirs: Set<string>,
  delivery: SkillDelivery,
  excluded: ExcludedPlugins,
  onRefused: ((name: string) => void) | undefined,
): DiscoveredSkill[] {
  const skills = new Map<string, DiscoveredSkill>();

  // Applied per plugin root: the top-level plugin (rules 1-6) and each sub-plugin (rules 7-8).
  const skipCodexNative = (root: string) => delivery.nativePluginLoading && loadedNativelyByCodex(root);
  const doTopLevel = !skipCodexNative(pluginDir);

  // Exclusions are asked ONCE, at `recordCandidate`, the seam every layout rule ends at: a per-rule check is one
  // a new layout rule forgets. `relPath` is built from this walk's own names, never a realpath.
  const excludedCandidate = (skillDir: string): boolean => {
    const rel = path.relative(pluginDir, skillDir);
    return isExcludedPluginPath(rel ? `${pluginName}/${rel.split(path.sep).join('/')}` : pluginName, excluded);
  };

  // Where a candidate really lives decides containment and exclusion before any byte of it is read, so a link out of
  // the repository or into an excluded sub-plugin can neither be read nor claim a name.
  const resolvedPluginDir = resolveRealPath(pluginDir);
  // An excluded or denied sub-path is compared by where it really lives too, so a link to it, or one it is itself, can't slip past.
  const refusedRealRoots: string[] = [];
  for (const refused of [...excluded.subPaths, ...denySubPluginSkillDirs]) {
    if (!refused.startsWith(`${pluginName}/`)) continue;
    const real = resolveRealPath(path.join(pluginDir, ...refused.split('/').slice(1)));
    // One that resolves to the repository itself, or above it, would refuse the whole plugin; its lexical check still applies.
    const coversRepo = real !== null && resolvedPluginDir !== null && isWithinResolvedRoot(resolvedPluginDir, real);
    if (real !== null && !coversRepo) refusedRealRoots.push(real);
  }
  const admissionByRealPath = (skillDir: string): 'admitted' | 'outside' | 'excluded' => {
    if (resolvedPluginDir === null) return 'outside';
    for (const target of [skillDir, path.join(skillDir, 'SKILL.md')]) {
      const real = resolveRealPath(target);
      if (real === null || !isWithinResolvedRoot(real, resolvedPluginDir)) return 'outside';
      if (refusedRealRoots.some((root) => isWithinResolvedRoot(real, root))) return 'excluded';
    }
    return 'admitted';
  };

  const reportRefused = (skillDir: string) => {
    if (!skillDir.includes('/deprecated/')) onRefused?.(path.basename(skillDir));
  };

  // Each broken link is reported once, under the first label that reaches it.
  const reportedLinks = new Set<string>();
  const reportBrokenLink = (link: string, label: string) => {
    if (reportedLinks.has(link) || link.includes('/deprecated/')) return;
    reportedLinks.add(link);
    onRefused?.(label);
  };
  const linkLabel = (link: string) =>
    [pluginName, ...path.relative(pluginDir, link).split(path.sep).filter(Boolean)].join('/');

  const walkedDir = (dir: string): boolean => {
    if (isDirectory(dir)) return true;
    const link = excludedCandidate(dir) ? null : danglingOnPath(pluginDir, dir);
    if (link !== null) reportBrokenLink(link, linkLabel(link));
    return false;
  };

  const recordCandidate = (skillDir: string) => {
    if (!hasSkillMd(skillDir)) {
      // A link whose target is gone cannot be checked for containment, unlike a directory that simply holds no skill.
      const link = danglingOnPath(pluginDir, path.join(skillDir, 'SKILL.md'));
      if (link !== null && !excludedCandidate(skillDir)) reportBrokenLink(link, path.basename(skillDir));
      return;
    }
    if (excludedCandidate(skillDir)) return;
    const admission = admissionByRealPath(skillDir);
    if (admission === 'outside') reportRefused(skillDir);
    if (admission !== 'admitted') return;
    // A sole-delivery mirror surfaces helper skills as commands too; visible skills reference them, so the cosmetic cost is accepted.
    if (!isUserInvocable(skillDir) && !delivery.mirrorIsSoleDelivery) return;
    const fmName = readPluginName(skillDir);
    const name = fmName ?? path.basename(skillDir);
    if (skills.has(name)) return; // first match wins (preference order)
    skills.set(name, { name, skillDir, plugin: pluginName, pluginRoot: pluginDir });
  };

  // 1. .agents/skills/<name>/
  const agentsSkillsDir = path.join(pluginDir, '.agents', 'skills');
  if (doTopLevel && walkedDir(agentsSkillsDir)) {
    for (const sub of fs.readdirSync(agentsSkillsDir)) {
      recordCandidate(path.join(agentsSkillsDir, sub));
    }
  }

  // 2. skills/<name>/
  const topSkillsDir = path.join(pluginDir, 'skills');
  if (doTopLevel && walkedDir(topSkillsDir)) {
    for (const sub of fs.readdirSync(topSkillsDir)) {
      recordCandidate(path.join(topSkillsDir, sub));
    }
  }

  // 3. <plugin>/SKILL.md (single-skill plugin)
  if (doTopLevel) recordCandidate(pluginDir);

  // 4. plugin/skills/<name>/ (impeccable's `plugin/` subdir)
  const pluginSubDir = path.join(pluginDir, 'plugin', 'skills');
  if (doTopLevel && walkedDir(pluginSubDir)) {
    for (const sub of fs.readdirSync(pluginSubDir)) {
      recordCandidate(path.join(pluginSubDir, sub));
    }
  }

  // 5. <plugin>-cursor-integration/skills/<name>/
  const cursorDir = path.join(pluginDir, `${pluginName}-cursor-integration`, 'skills');
  if (doTopLevel && walkedDir(cursorDir)) {
    for (const sub of fs.readdirSync(cursorDir)) {
      recordCandidate(path.join(cursorDir, sub));
    }
  }

  // 6. <plugin>-claude-plugin/skills/<name>/ (last resort)
  const claudePluginDir = path.join(pluginDir, `${pluginName}-claude-plugin`, 'skills');
  if (doTopLevel && walkedDir(claudePluginDir)) {
    for (const sub of fs.readdirSync(claudePluginDir)) {
      recordCandidate(path.join(claudePluginDir, sub));
    }
  }

  // 7. multi-plugin repos: <plugin>/plugins/<sub>/skills/<name>/
  //    Common in davekim917/bootstrap. Respect manifest routing + curated denylist.
  const multiPluginDir = path.join(pluginDir, 'plugins');
  if (walkedDir(multiPluginDir)) {
    for (const sub of fs.readdirSync(multiPluginDir)) {
      const subDir = path.join(multiPluginDir, sub);
      if (!walkedDir(subDir)) continue;
      if (skipCodexNative(subDir)) continue;
      const subKey = `${pluginName}/plugins/${sub}/skills`;
      if (denySubPluginSkillDirs.has(subKey)) continue;
      const subSkillsDir = path.join(subDir, 'skills');
      if (!walkedDir(subSkillsDir)) continue;
      for (const skillName of fs.readdirSync(subSkillsDir)) {
        recordCandidate(path.join(subSkillsDir, skillName));
      }
    }
  }

  // 8. marketplace monorepos: <plugin>/<sub>/skills/<name>/, gated on `<sub>/.claude-plugin/plugin.json` (the
  //    signal Claude's discoverPlugins uses).
  for (const sub of fs.readdirSync(pluginDir)) {
    if (RUNTIME_SPECIFIC_DIRS.has(sub)) continue;
    const subDir = path.join(pluginDir, sub);
    if (!walkedDir(subDir)) continue;
    const marker = path.join(subDir, '.claude-plugin', 'plugin.json');
    if (!fs.existsSync(marker)) {
      const link = excludedCandidate(subDir) ? null : danglingOnPath(subDir, marker);
      if (link !== null) reportBrokenLink(link, linkLabel(link));
      continue;
    }
    if (skipCodexNative(subDir)) continue;
    if (denySubPluginSkillDirs.has(`${pluginName}/${sub}/skills`)) continue;
    const subSkillsDir = path.join(subDir, 'skills');
    if (!walkedDir(subSkillsDir)) continue;
    for (const skillName of fs.readdirSync(subSkillsDir)) {
      recordCandidate(path.join(subSkillsDir, skillName));
    }
  }

  return [...skills.values()];
}

/** What the target runtime's own skill loading already does, declared by the caller. */
interface SkillDelivery {
  /** The runtime loads plugin skills natively, so the mirror must not list a plugin it loads a second time. */
  nativePluginLoading: boolean;
  /** The mirror is the runtime's only skill delivery, so it also carries `user-invocable:false` helper skills. */
  mirrorIsSoleDelivery: boolean;
}

export interface DiscoverOptions {
  /** Plugins to skip entirely (matched against folder name) */
  denyPlugins?: Set<string>;
  /** Skills to skip by name (regardless of source plugin) */
  denySkills?: Set<string>;
  /** Paths or path components that should never be traversed (runtime-specific dirs) */
  denyDirSegments?: Set<string>;
  /** Selects the sub-plugin denylist. */
  runtime?: AgentRuntime;
  delivery: SkillDelivery;
  /** A group's split `excludePlugins`, honoured for both shapes. */
  excludePlugins?: ExcludedPlugins;
  /**
   * Told what was dropped because it does not resolve inside its own plugin repository: a skill candidate's directory
   * name when its directory or SKILL.md leads outside, cannot be resolved, or is a link whose target is gone (its
   * SKILL.md is never read); otherwise `<plugin>` or `<plugin>/<path>` naming the broken link itself, when the plugin
   * root or a directory the walk would enter is, or sits under, a link whose target is gone; and the plugins root's own
   * name when it is one. Each broken link is reported once. A directory that simply holds no skill is not reported.
   */
  onRefused?: (name: string) => void;
}

/** Every portable skill to expose to the target runtime. No filesystem writes. */
export function discoverPortableSkills(pluginsRoot: string, options: DiscoverOptions): DiscoveredSkill[] {
  if (!isDirectory(pluginsRoot)) {
    if (isDanglingLink(pluginsRoot)) options.onRefused?.(path.basename(pluginsRoot));
    return [];
  }

  const denyPlugins = options.denyPlugins ?? DEFAULT_DENY_PLUGINS;
  const denySkills = options.denySkills ?? new Set<string>();
  const runtime = options.runtime ?? DEFAULT_RUNTIME;
  const denySubPluginSkillDirs = DENY_SUB_PLUGIN_SKILL_DIRS_BY_RUNTIME[runtime];
  const delivery = options.delivery;
  const onRefused = options.onRefused;

  const excluded = options.excludePlugins ?? splitExcludedPlugins(undefined);

  const allSkills = new Map<string, DiscoveredSkill>();
  for (const pluginName of fs.readdirSync(pluginsRoot)) {
    if (denyPlugins.has(pluginName)) continue;
    if (isExcludedPluginPath(pluginName, excluded)) continue;
    if (RUNTIME_SPECIFIC_DIRS.has(pluginName)) continue;
    const pluginDir = path.join(pluginsRoot, pluginName);
    if (!isDirectory(pluginDir)) {
      if (isDanglingLink(pluginDir)) onRefused?.(pluginName);
      continue;
    }
    if (readPluginDenySiblings(pluginDir).has(runtime)) continue;
    for (const skill of discoverInPlugin(
      pluginDir,
      pluginName,
      denySubPluginSkillDirs,
      delivery,
      excluded,
      onRefused,
    )) {
      if (denySkills.has(skill.name)) continue;
      if (skill.skillDir.includes('/deprecated/')) continue;
      // First plugin wins by name (alphabetical).
      if (!allSkills.has(skill.name)) allSkills.set(skill.name, skill);
    }
  }
  return [...allSkills.values()].sort((a, b) => a.name.localeCompare(b.name));
}
