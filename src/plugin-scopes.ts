/**
 * Workgroup-scoped plugins: ~/plugins is fleet-wide by default, so a plugin carrying one tenant's content would
 * reach every new group unless excluded. A plugin named in data/plugin-scopes.json
 * (`{ "version": 1, "plugins": { "<dir name>": ["<workgroup id>", ...] } }`) is delivered only to groups in those
 * workgroups; `excludePlugins` still applies. No file scopes nothing; an unparseable file throws so the spawn
 * aborts; an empty list scopes a plugin to no workgroup. Enforced on every path plugin content takes into a
 * container: the plugin mount, the composed ruleset, the subagent and OpenCode skill mirrors (which never copy a
 * scoped plugin), and the capabilities snapshot.
 *
 * Two optional keys keep an agent's skill list short. `skills` scopes a `container/skills` directory the same way.
 * `packs` (`{ "<plugin dir>": "<container skill>" }`) leaves a plugin mounted and readable but registers nothing in
 * it: the named skill is the one entry an agent sees for it.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { DATA_DIR } from './config.js';
import { log } from './log.js';
import { PLUGIN_ALWAYS_ON_FILE, readRulesetFile } from './plugin-ruleset.js';
import { isModelInvocationDisabled, readSkillMeta } from './plugin-skill-discovery.js';

export const PLUGIN_SCOPES_POLICY_PATH = path.join(DATA_DIR, 'plugin-scopes.json');

// Same slug rule as WORKGROUP_ID_RE in src/workgroup-read-access.ts.
const WORKGROUP_ID_RE = /^[a-z][a-z0-9-]*$/;
// One ~/plugins directory name: no path separators, and not "." or "..".
const PLUGIN_NAME_RE = /^(?!\.\.?$)[A-Za-z0-9._-]+$/;
// The skill standard's own name rule.
const SKILL_NAME_RE = /^[a-z0-9-]{1,64}$/;

export type PluginScopes = ReadonlyMap<string, ReadonlySet<string>>;

export interface PluginPolicy {
  plugins: PluginScopes;
  /** `container/skills` directory → the workgroups that get it. */
  skills: PluginScopes;
  /** `~/plugins` directory → the container skill that stands for it. */
  packs: ReadonlyMap<string, string>;
}

function fail(message: string): never {
  throw new Error(`Invalid plugin scope policy at ${PLUGIN_SCOPES_POLICY_PATH}: ${message}`);
}

function asObject(value: unknown, what: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) fail(`${what} must be an object`);
  return value as Record<string, unknown>;
}

function parseScopes(raw: unknown, key: string, nameRe: RegExp, kind: string): PluginScopes {
  const scopes = new Map<string, ReadonlySet<string>>();
  for (const [name, workgroups] of Object.entries(asObject(raw, key))) {
    if (!nameRe.test(name)) fail(`${JSON.stringify(name)} is not a ${kind} directory name`);
    if (!Array.isArray(workgroups)) fail(`${kind} ${JSON.stringify(name)} must map to an array of workgroup IDs`);
    const allowed = new Set<string>();
    for (const workgroup of workgroups) {
      if (typeof workgroup !== 'string' || !WORKGROUP_ID_RE.test(workgroup)) {
        fail(`${kind} ${JSON.stringify(name)} lists ${JSON.stringify(workgroup)}, which is not a workgroup slug`);
      }
      allowed.add(workgroup);
    }
    scopes.set(name, allowed);
  }
  return scopes;
}

function parsePacks(raw: unknown): ReadonlyMap<string, string> {
  const packs = new Map<string, string>();
  for (const [plugin, skill] of Object.entries(asObject(raw, 'packs'))) {
    if (!PLUGIN_NAME_RE.test(plugin)) fail(`${JSON.stringify(plugin)} is not a plugin directory name`);
    if (plugin === 'bootstrap') fail('bootstrap cannot be a pack: its guards must register');
    if (typeof skill !== 'string' || !SKILL_NAME_RE.test(skill)) {
      fail(`pack ${JSON.stringify(plugin)} must name the container skill that stands for it`);
    }
    packs.set(plugin, skill);
  }
  return packs;
}

export function parsePluginPolicy(contents: string): PluginPolicy {
  let raw: unknown;
  try {
    raw = JSON.parse(contents);
  } catch (error) {
    throw new Error(
      `Invalid plugin scope policy at ${PLUGIN_SCOPES_POLICY_PATH}: JSON parse failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const policy = asObject(raw, 'top level');
  if (Object.keys(policy).some((key) => !['version', 'plugins', 'skills', 'packs'].includes(key))) {
    fail('only version, plugins, skills and packs are allowed at the top level');
  }
  if (policy.version !== 1) fail('version must be 1');
  const plugins = parseScopes(policy.plugins, 'plugins', PLUGIN_NAME_RE, 'plugin');
  const { skills: rawSkills = {}, packs: rawPacks = {} } = policy;
  const skills = parseScopes(rawSkills, 'skills', SKILL_NAME_RE, 'skill');
  const packs = parsePacks(rawPacks);
  for (const [plugin, skill] of packs) {
    if (skills.has(skill)) fail(`skill ${skill} stands for pack ${plugin}, so scope the plugin instead`);
  }
  return { plugins, skills, packs };
}

export function parsePluginScopes(contents: string): PluginScopes {
  return parsePluginPolicy(contents).plugins;
}

/**
 * A script that copies plugin content out of ~/plugins calls this before it writes: DATA_DIR follows the working
 * directory, so outside the install a missing policy reads as "nothing is scoped". A checkout has a data folder too;
 * only an install has the central database.
 */
export function requireInstall(): void {
  if (fs.existsSync(path.join(DATA_DIR, 'v2.db'))) return;
  throw new Error(
    `${DATA_DIR} is not an install's data folder, so plugin scopes are unknown: run this from the install root`,
  );
}

/** Reads the policy on every call, so an edit applies at the next spawn. */
export function loadPluginPolicy(): PluginPolicy {
  let contents: string;
  try {
    contents = fs.readFileSync(PLUGIN_SCOPES_POLICY_PATH, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { plugins: new Map(), skills: new Map(), packs: new Map() };
    }
    throw new Error(
      `Could not read plugin scope policy at ${PLUGIN_SCOPES_POLICY_PATH}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  return parsePluginPolicy(contents);
}

export function loadPluginScopes(): PluginScopes {
  return loadPluginPolicy().plugins;
}

/** Whether an agent group in `workgroupId` may receive `plugin`. Unscoped plugins always may. */
export function pluginAllowedForWorkgroup(
  plugin: string,
  workgroupId: string | null | undefined,
  scopes: PluginScopes,
): boolean {
  const allowed = scopes.get(plugin);
  if (!allowed) return true;
  return typeof workgroupId === 'string' && allowed.has(workgroupId);
}

export function scopedPluginNames(scopes: PluginScopes): ReadonlySet<string> {
  return new Set(scopes.keys());
}

export interface SkillRoots {
  pluginsRoot: string;
  skillsRoot: string;
}

export function defaultSkillRoots(): SkillRoots {
  return {
    pluginsRoot: path.join(os.homedir(), 'plugins'),
    skillsRoot: path.join(process.cwd(), 'container', 'skills'),
  };
}

function subdirectories(dir: string): string[] {
  return fs
    .readdirSync(dir)
    .filter((entry) => entry !== '.git' && entry !== 'node_modules')
    .map((entry) => path.join(dir, entry))
    .filter((entry) => fs.statSync(entry, { throwIfNoEntry: false })?.isDirectory());
}

const DIRECTIVE_HOOK_COMMAND = `cat "\${CLAUDE_PLUGIN_ROOT}/${PLUGIN_ALWAYS_ON_FILE}"`;

const PLUGIN_MANIFESTS = ['.claude-plugin/plugin.json', '.codex-plugin/plugin.json'];
const DEFAULT_HOOKS_FILE = 'hooks/hooks.json';
const UNPACKABLE_FILES = [
  DEFAULT_HOOKS_FILE,
  '.mcp.json',
  PLUGIN_ALWAYS_ON_FILE,
  '.nanoclaw-always-on.md',
  'nanoclaw-plugin.json',
];

/**
 * Every folder below `dir`, since a marketplace can publish a plugin at any depth. A folder reached again through a link
 * is listed under that name too, but walked once.
 */
function tree(dir: string, seen = new Set<string>()): string[] {
  const real = fs.realpathSync(dir);
  if (seen.has(real)) return [dir];
  seen.add(real);
  return [dir, ...subdirectories(dir).flatMap((sub) => tree(sub, seen))];
}

/** Whether a manifest's hooks do nothing but print the plugin's own always-on.md at session start. */
function onlyPrintsDirective(pluginDir: string, hooks: unknown): boolean {
  if (typeof hooks !== 'string') return false;
  const file = path.resolve(pluginDir, hooks);
  if (!file.startsWith(pluginDir + path.sep) || !fs.existsSync(file)) return false;
  if (readRulesetFile(pluginDir, PLUGIN_ALWAYS_ON_FILE, pluginDir) === null) return false;
  const events = asObject((JSON.parse(fs.readFileSync(file, 'utf-8')) as { hooks?: unknown }).hooks, 'hooks');
  return Object.entries(events).every(
    ([event, groups]) =>
      event === 'SessionStart' &&
      (groups as { hooks: { type?: string; command?: string }[] }[]).every((group) =>
        group.hooks.every((hook) => hook.type === 'command' && hook.command === DIRECTIVE_HOOK_COMMAND),
      ),
  );
}

/**
 * What packing a plugin would drop besides its skills and commands, or null. It asks for less proof than the provider
 * walkers do: a false find only keeps the plugin registered.
 */
function packLoss(pluginDir: string): string | null {
  const composed = (name: string) =>
    name === PLUGIN_ALWAYS_ON_FILE
      ? readRulesetFile(pluginDir, name, pluginDir) !== null
      : name === DEFAULT_HOOKS_FILE && onlyPrintsDirective(pluginDir, name);
  for (const dir of tree(pluginDir)) {
    const within = (file: string) => path.relative(pluginDir, path.join(dir, file));
    const isRoot = dir === pluginDir;
    const file = UNPACKABLE_FILES.find((name) => fs.existsSync(path.join(dir, name)) && !(isRoot && composed(name)));
    if (file) return `it ships ${within(file)}`;
    if (path.basename(dir) === 'agents' && fs.readdirSync(dir).some((name) => name.endsWith('.md'))) {
      return `it ships subagents in ${path.relative(pluginDir, dir)}`;
    }
    for (const name of PLUGIN_MANIFESTS.filter((manifest) => fs.existsSync(path.join(dir, manifest)))) {
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf-8')) as Record<string, unknown> | null;
      const key = ['hooks', 'mcpServers', 'agents'].find(
        (field) =>
          manifest?.[field] !== undefined &&
          !(isRoot && field === 'hooks' && onlyPrintsDirective(pluginDir, manifest[field])),
      );
      if (key) return `${within(name)} declares ${key}`;
    }
  }
  return null;
}

function skillMetadata(skillDir: string, key: string): string | undefined {
  const value = (readSkillMeta(skillDir)?.metadata as Record<string, unknown> | null | undefined)?.[key];
  return typeof value === 'string' ? value : undefined;
}

/** `metadata.requires-plugin`: the skill only points into that plugin's folder, so without it it is a dead link. */
export function requiredPlugin(skillDir: string): string | undefined {
  return skillMetadata(skillDir, 'requires-plugin');
}

/**
 * `metadata.fronts-plugins`: plugins the skill reads when they are there and works without, separated by spaces. A
 * name may end in `-*`, so a skill in this repo need not name a private plugin.
 */
function frontsPlugin(skillDir: string, plugin: string): boolean {
  const names = skillMetadata(skillDir, 'fronts-plugins')?.split(/\s+/) ?? [];
  return names.some((name) => (name.endsWith('-*') ? plugin.startsWith(name.slice(0, -1)) : name === plugin));
}

function packRefusal(pluginDir: string, skillDir: string): string | null {
  const plugin = path.basename(pluginDir);
  if (requiredPlugin(skillDir) !== plugin && !frontsPlugin(skillDir, plugin)) {
    return `${skillDir} is no skill that names ${plugin} in metadata.requires-plugin or metadata.fronts-plugins`;
  }
  if (isModelInvocationDisabled(skillDir)) return `${skillDir} is a skill only a person can start`;
  try {
    return packLoss(pluginDir);
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuses the pack: a plugin that cannot be read stays registered
  } catch (error) {
    return `it could not be read: ${error instanceof Error ? error.message : String(error)}`;
  }
}

const warnedPacks = new Set<string>();

/**
 * The policy's packs that can be applied. One whose entry skill is missing would leave its files unreachable, and one
 * that ships hooks, agents or tool servers would lose them, so either stays registered.
 */
export function packedPlugins(
  policy: PluginPolicy = loadPluginPolicy(),
  roots: SkillRoots = defaultSkillRoots(),
): string[] {
  const packed: string[] = [];
  for (const [plugin, skill] of policy.packs) {
    const pluginDir = path.join(roots.pluginsRoot, plugin);
    if (!fs.existsSync(pluginDir)) continue;
    const reason = packRefusal(pluginDir, path.join(roots.skillsRoot, skill));
    if (reason === null) {
      packed.push(plugin);
      continue;
    }
    const key = `${plugin}: ${reason}`;
    if (warnedPacks.has(key)) continue;
    warnedPacks.add(key);
    log.warn('Plugin cannot be a pack, so all its skills stay listed', { plugin, skill, reason });
  }
  return packed;
}

const warnedUnmatched = new Set<string>();

/** Warn once per name about scoped plugins matching no directory: a typo leaves the real plugin fleet-wide. */
export function warnUnmatchedPluginScopes(scopes: PluginScopes, pluginDirs: readonly string[]): void {
  for (const plugin of scopes.keys()) {
    if (pluginDirs.includes(plugin) || warnedUnmatched.has(plugin)) continue;
    warnedUnmatched.add(plugin);
    log.warn('Plugin scope names no ~/plugins directory; it enforces nothing until the names match', {
      plugin,
      policy: PLUGIN_SCOPES_POLICY_PATH,
    });
  }
}
