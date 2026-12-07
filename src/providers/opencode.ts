/**
 * Host-side container config for the `opencode` provider. XDG_DATA_HOME is pinned to a per-session host dir so
 * opencode.db stays per-session; agent definitions and skills are copied in at spawn from
 * `~/.local/share/opencode-<folder>/`, falling back to `~/.config/opencode`. No credential is staged: every request
 * leaves through the OneCLI gateway, which injects the vault key, so OpenCode only ever holds a placeholder.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { readContainerConfig } from '../container-config.js';
import { getContainerConfig } from '../db/container-configs.js';
import { findDenial, type DeniedModel } from '../db/denied-models.js';
import { DEFAULT_OPENCODE_MODEL } from './default-models.js';
import { logSpawnModelDenial } from '../spawn-model-denials.js';
import { isOpenCodeModelSlug, vocabFor } from '../flag-parser.js';
import {
  assertRealDirectory,
  removeUntrustedPathEntry,
  replaceUntrustedDirectory,
  replaceUntrustedFile,
} from '../fs-safety.js';
import { assertValidGroupFolder } from '../group-folder.js';
import { log } from '../log.js';
import { collectSiblingSupportDirs, openCodeMirrorSkills } from '../opencode-sync.js';
import {
  effectiveExcludePlugins,
  isExcludedPluginPath,
  splitExcludedPlugins,
  type ExcludedPlugins,
} from '../plugin-exclusions.js';
import {
  MIRROR_MARKER,
  type DiscoveredSkill,
  isWithinResolvedRoot,
  readMirrorSourceRoot,
  resolvePluginRoots,
  resolveRealPath,
} from '../plugin-skill-discovery.js';
import { resolveOpenCodeModelAlias } from '../opencode-model-aliases.js';
import { sessionHostStateDirFor } from '../session-manager.js';
import { registerProviderContainerConfig, type VolumeMount } from './provider-container-registry.js';

// The ONLY place the fleet default lives; no DB row shadows it. DeepSeek models on Go are China-hosted: the OpenCode
// workspace must have opted in, or every request errors while `opencode models` still lists the slug. The provider
// is derived from the model prefix at runtime; the constant only guards a malformed override.
const DEFAULT_OPENCODE_PROVIDER = 'opencode-go';
const DEFAULT_OPENCODE_EFFORT = 'high';

/**
 * Skill names this group's `excludePlugins` SUB-PATH entries withhold from the host-side OpenCode mirror. The mirror
 * is built once per provider with no group in hand, so without this a sub-plugin exclusion would be half-applied on
 * this one provider. SUB-PATHS ONLY, deliberately: top-level entries keep their skills in this mirror (documented in
 * enable-agent-plugins, and live groups are configured against it).
 * Each skill's own source path is tested, never names compared across two walks: discovery is first-plugin-wins, so
 * a surviving name can still be served by the excluded source's bytes. Such a name is dropped even when another plugin
 * provides it; that copy still arrives through the container-side mirror. `discovered` must be the mirror writer's own
 * population (`openCodeMirrorSkills`), shared with `mirrorSourceRootsByName`; a reader that walks for itself
 * disagrees with the mirror. Known gap: a managed entry left stale by a plugin rename is judged by the path the
 * current tree publishes under its name.
 */
export function excludedOpenCodeSkillNames(
  pluginsRoot: string,
  excluded: ExcludedPlugins,
  discovered: readonly DiscoveredSkill[] = openCodeMirrorSkills(pluginsRoot),
): Set<string> {
  if (excluded.subPaths.size === 0) return new Set();
  const subPathsOnly: ExcludedPlugins = { topLevel: new Set(), subPaths: excluded.subPaths };
  const dropped = new Set<string>();
  for (const skill of discovered) {
    if (isExcludedPluginPath(path.relative(pluginsRoot, skill.skillDir), subPathsOnly)) dropped.add(skill.name);
  }
  return dropped;
}

/** Containment roots for one top-level mirror entry; the order is explained at the `rootsFor` call site. */
function resolveRootsFor(
  source: string,
  name: string,
  allowedRoots: readonly string[],
  sourceRootsByName: ReadonlyMap<string, string>,
): readonly string[] {
  const dir = path.join(source, name);
  // Provenance belongs only to a REAL DIRECTORY the writers published: reading a record "inside" a symlink would let
  // the plugin choose the root.
  let entry: fs.Stats | undefined;
  try {
    entry = fs.lstatSync(dir, { throwIfNoEntry: false });
  } catch {
    return [];
  }
  // A non-directory entry has no record of its own; prefer the current walk over the union.
  if (entry === undefined || !entry.isDirectory()) {
    const walkedEntry = sourceRootsByName.get(name);
    return walkedEntry === undefined ? allowedRoots : [walkedEntry];
  }

  const recorded = readMirrorSourceRoot(dir);
  if (recorded !== null) {
    const resolved = resolveRealPath(recorded);
    // A record names WHICH plugin repository, never what counts as one: honour it only if it is still one now.
    return resolved !== null && allowedRoots.includes(resolved) ? [resolved] : [];
  }
  const walked = sourceRootsByName.get(name);
  if (walked !== undefined) return [walked];
  try {
    if (fs.lstatSync(path.join(dir, MIRROR_MARKER), { throwIfNoEntry: false }) !== undefined) return [];
  } catch {
    return [];
  }
  return allowedRoots;
}

export interface CopyOpenCodeSkillsOptions {
  /** Gated on the mirror writer's marker. */
  dropNames?: ReadonlySet<string>;
  /**
   * Resolved plugin repository roots a link may resolve into when its mirror dir records no source root. REQUIRED,
   * with no default: this containment is the copy's security boundary. An empty array refuses every link. A dir the
   * mirror writer published is held to its ONE recorded repository instead.
   */
  allowedRoots: readonly string[];
  /**
   * Name → resolved repository from a walk of the CURRENT tree, attributing dirs published before provenance records
   * existed. When omitted, such a dir is treated as stale and its links refused, never widened.
   */
  sourceRootsByName?: ReadonlyMap<string, string>;
}

/**
 * Every mirror-dir name the CURRENT plugins tree would publish (skills, then support dirs), mapped to its resolved
 * repository. A FALLBACK for a dir with no provenance record, never an override: the record describes the mirror's
 * bytes and this does not.
 */
export function mirrorSourceRootsByName(
  pluginsRoot: string,
  discovered: readonly DiscoveredSkill[] = openCodeMirrorSkills(pluginsRoot),
): Map<string, string> {
  const roots = new Map<string, string>();
  for (const skill of discovered) {
    const resolved = resolveRealPath(skill.pluginRoot);
    if (resolved !== null) roots.set(skill.name, resolved);
  }
  // Attributed by the same function the writer records from, so the two cannot name different owners.
  for (const [name, { pluginRoot }] of collectSiblingSupportDirs([...discovered], resolvePluginRoots(pluginsRoot))) {
    if (roots.has(name)) continue;
    roots.set(name, pluginRoot);
  }
  return roots;
}

/**
 * Copies a host-owned skill tree without mutating it or following stale links. A `dropNames` entry is dropped only
 * where the writer's marker shows the mirror published that dir: an operator-placed or native dir of the same name
 * must not be withdrawn.
 */
export function copyOpenCodeSkills(source: string, target: string, options: CopyOpenCodeSkillsOptions): void {
  const dropNames = options.dropNames ?? new Set<string>();
  const { allowedRoots } = options;
  const sourceRootsByName = options.sourceRootsByName ?? new Map<string, string>();
  // Each link is contained to the ONE repository its mirror dir came from: the writers never resolve nested links, and
  // the union of plugin roots would let one reach another plugin, including a workgroup-scoped one this mirror never
  // published. In order: the dir's provenance record (recorded but unresolvable yields NO roots); the current walk's
  // root for the name (nothing re-runs the mirror sync at boot, so pre-record dirs rely on it); a MANAGED dir neither
  // attributes is stale and gets none; only an UNMANAGED, unattributed dir falls back to the union.
  const rootsByName = new Map<string, readonly string[]>();
  const rootsFor = (name: string): readonly string[] => {
    const cached = rootsByName.get(name);
    if (cached !== undefined) return cached;
    const roots = resolveRootsFor(source, name, allowedRoots, sourceRootsByName);
    rootsByName.set(name, roots);
    return roots;
  };
  fs.cpSync(source, target, {
    recursive: true,
    dereference: true,
    force: true,
    filter: (sourcePath) => {
      // The first segment is the skill name the mirror published; `''` is the root.
      const rel = path.relative(source, sourcePath);
      const name = rel ? rel.split(path.sep)[0] : '';
      if (name && dropNames.has(name) && fs.existsSync(path.join(source, name, MIRROR_MARKER))) return false;
      const stat = fs.lstatSync(sourcePath, { throwIfNoEntry: false });
      if (stat === undefined) return false;
      // Only a LINK can still reach out of the plugin tree.
      if (!stat.isSymbolicLink()) return true;
      return skillLinkCopyAllowed(sourcePath, name ? rootsFor(name) : allowedRoots);
    },
  });
}

/**
 * Whether a link in a host skill tree may be dereferenced into a container copy. A plugin link can be repointed at any
 * time, so containment is decided at copy time, on a separator boundary.
 */
export function skillLinkCopyAllowed(link: string, roots: readonly string[]): boolean {
  const resolved = resolveRealPath(link);
  // Dangling: a stale link must not wedge the spawn.
  if (resolved === null) return false;
  if (!roots.some((root) => isWithinResolvedRoot(resolved, root))) {
    log.warn('Skill link resolves outside its plugin repository; not copying it', { link, resolved });
    return false;
  }
  // A FIFO, socket or device node passes containment and then makes `cpSync` throw, failing the whole spawn.
  const targetStat = fs.statSync(resolved, { throwIfNoEntry: false });
  return targetStat !== undefined && (targetStat.isFile() || targetStat.isDirectory());
}

/**
 * `<VAR>_<FOLDER>` (upper-cased, `-` → `_`) wins over `<VAR>`, as in container-runner's `resolveScopedEnv`. Only for
 * the model-capability declarations, which have no DB column; provider and model are DB-authoritative.
 */
function resolveScopedOpenCodeEnv(
  hostEnv: NodeJS.ProcessEnv,
  baseName: string,
  folder: string | undefined,
): string | undefined {
  if (folder) {
    const scoped = hostEnv[`${baseName}_${folder.toUpperCase().replace(/-/g, '_')}`];
    if (scoped !== undefined) return scoped;
  }
  return hostEnv[baseName];
}

/**
 * Read by the container provider at startup; inert when unset. CONTEXT_LIMIT and OUTPUT_LIMIT re-enable
 * auto-compaction for a model OpenCode's registry does not know (an undeclared model's limit is 0, which silently
 * disables it); a half-set pair is dropped. INPUT_MODALITIES (image, pdf, audio, video) lets non-text parts reach an
 * undeclared model at all. BEDROCK_REGION picks the `bedrock-runtime` endpoint's region, which must match the host
 * pattern of the vault secret that authenticates it.
 */
const OPENCODE_MODEL_CAPABILITY_VARS = [
  'OPENCODE_MODEL_CONTEXT_LIMIT',
  'OPENCODE_MODEL_OUTPUT_LIMIT',
  'OPENCODE_MODEL_INPUT_MODALITIES',
  'OPENCODE_BEDROCK_REGION',
] as const;

interface OpenCodeSourcePaths {
  agentsDir: string;
  skillsDir: string;
}

function resolveOpenCodeSourcePaths(
  agentGroupFolder: string | undefined,
  agentGroupId: string,
  hostHome: string,
): OpenCodeSourcePaths {
  const scopedFolder = agentGroupFolder || agentGroupId;
  // folder/id reaches path.join, so traversal is rejected before the scoped path is formed.
  assertValidGroupFolder(scopedFolder);
  const scoped = path.join(hostHome, '.local', 'share', `opencode-${scopedFolder}`);
  const config = path.join(hostHome, '.config', 'opencode');
  const scopedAgents = path.join(scoped, 'agent');
  const scopedSkills = path.join(scoped, 'skill');

  return {
    agentsDir: fs.existsSync(scopedAgents) ? scopedAgents : path.join(config, 'agent'),
    skillsDir: fs.existsSync(scopedSkills) ? scopedSkills : path.join(config, 'skill'),
  };
}

/** Container path the session XDG tree is mounted at, for every provider. */
export const OPENCODE_XDG_CONTAINER_PATH = '/opencode-xdg';

/** Container path the read-only staged OpenCode config, agents and skills are mounted at, for every provider. */
export const OPENCODE_CONFIG_CONTAINER_PATH = '/opencode-config';

/**
 * The global config in every staged tree: the fleet default model, and the gateway placeholder as its provider's key.
 * Without the model a headless `opencode run` picks "the first model by internal priority" across every credential
 * it finds; without a key OpenCode treats the provider as unconfigured and never sends the request the gateway would
 * authenticate. Safe for the OpenCode provider's own container, whose inline `OPENCODE_CONFIG_CONTENT` merges over
 * this file.
 */
export const OPENCODE_STAGED_CONFIG_FILE = 'opencode.json';

/**
 * Points OpenCode at two mounts: writable per-session state (`opencode.db`) under `$XDG_DATA_HOME/opencode/`, and
 * read-only host-staged config/agents/skills under `$OPENCODE_CONFIG_DIR` (staged outside `sessionDir` under the
 * session's host-owned state root so no writable `/workspace` path aliases it). `XDG_CONFIG_HOME` is pinned to the
 * ephemeral `/tmp/.chromium` dir that `container/entrypoint.sh` also exports, so even `docker exec` shells never
 * search writable persisted `/opencode-xdg` for `opencode.jsonc` or local plugins. Non-OpenCode containers get these
 * too; nothing else in the image reads them. `OPENCODE_CONFIG` ranks below the inline `OPENCODE_CONFIG_CONTENT` the
 * OpenCode provider's own container uses.
 */
export const OPENCODE_XDG_ENV: Readonly<Record<string, string>> = Object.freeze({
  XDG_DATA_HOME: OPENCODE_XDG_CONTAINER_PATH,
  XDG_CONFIG_HOME: '/tmp/.chromium',
  OPENCODE_CONFIG: `${OPENCODE_CONFIG_CONTAINER_PATH}/${OPENCODE_STAGED_CONFIG_FILE}`,
  OPENCODE_CONFIG_DIR: OPENCODE_CONFIG_CONTAINER_PATH,
});

export interface StagedOpenCodeXdg {
  mounts: VolumeMount[];
  env: Readonly<Record<string, string>>;
  /** `<sessionDir>/opencode-xdg/opencode` — writable per-session state dir (`opencode.db`). */
  opencodeSubdir: string;
  /** `<sessionHostStateDir>/opencode-config` — host-owned read-only staged config root outside `sessionDir`. */
  opencodeConfigDir: string;
}

/** What OpenCode sends as the provider key; the gateway overwrites it with the vault secret for that host. */
const OPENCODE_GATEWAY_API_KEY = 'placeholder';

/**
 * Matches what pinned OpenCode v1.18.34's `Config.ensureGitignore` writes into `OPENCODE_CONFIG_DIR`; staging it on
 * the host prevents an unhandled `EROFS` crash when `/opencode-config` is mounted read-only.
 */
const OPENCODE_STAGED_GITIGNORE_CONTENT = 'node_modules\npackage.json\nbun.lock\n.gitignore\n';

/**
 * This function, not container-runner's spawn screen, owns the group model OpenCode boots: it reads the DB row rather
 * than container.json. A denied model falls back to the default, which the spawn screen checks in turn.
 */
function withoutDeniedOpenCodeModel(model: string, agentGroupId: string, deniedModels: readonly DeniedModel[]): string {
  if (model === DEFAULT_OPENCODE_MODEL) return model;
  const denied = findDenial(deniedModels, 'opencode', model);
  if (!denied) return model;
  logSpawnModelDenial(
    { agentGroupId, provider: 'opencode' },
    'container_configs model',
    model,
    denied,
    `dropped; ${DEFAULT_OPENCODE_MODEL} runs`,
  );
  return DEFAULT_OPENCODE_MODEL;
}

function stagedOpenCodeConfig(): string {
  return (
    JSON.stringify(
      {
        $schema: 'https://opencode.ai/config.json',
        model: DEFAULT_OPENCODE_MODEL,
        provider: { [DEFAULT_OPENCODE_PROVIDER]: { options: { apiKey: OPENCODE_GATEWAY_API_KEY } } },
      },
      null,
      2,
    ) + '\n'
  );
}

/**
 * Mirrors OpenCode's runtime effort clamp (`minimal` -> `low`, `xhigh` -> `high`) so existing DB rows stay consistent
 * across respawns instead of jumping to `DEFAULT_OPENCODE_EFFORT`.
 */
function resolveOpenCodeDbEffort(raw: string | null | undefined): string {
  const normalized = raw?.trim().toLowerCase();
  if (!normalized) return DEFAULT_OPENCODE_EFFORT;
  if (normalized === 'minimal') return 'low';
  if (normalized === 'xhigh') return 'high';
  return vocabFor('opencode').validEfforts.has(normalized) ? normalized : DEFAULT_OPENCODE_EFFORT;
}

/**
 * Stages two session-private OpenCode trees: a writable XDG state tree for `opencode.db` (with `auth.json` and any
 * legacy staged config/agents/skills removed so OpenCode never reads credentials or stale config from writable state),
 * and a freshly recreated read-only config tree outside `sessionDir` (under `sessionHostStateDirFor`, reclaimed with
 * the session) carrying `opencode.json` and `.gitignore`. Every container gets both mounts so any agent can drive
 * `opencode` headless while agents, skills and opencode.db belong to the OpenCode provider's contribution. Because
 * `sessionDir` is writable by the prior container, every managed entry is validated or replaced without following
 * symlinks.
 */
export function stageOpenCodeXdg(sessionDir: string): StagedOpenCodeXdg {
  const groupSessionsDir = path.dirname(sessionDir);
  const sessionsRoot = path.dirname(groupSessionsDir);
  if (fs.lstatSync(groupSessionsDir, { throwIfNoEntry: false }) === undefined) {
    fs.mkdirSync(groupSessionsDir, { recursive: true });
  }
  assertRealDirectory(groupSessionsDir);
  if (fs.lstatSync(sessionDir, { throwIfNoEntry: false }) === undefined) {
    fs.mkdirSync(sessionDir);
  }
  assertRealDirectory(sessionDir);

  const opencodeDir = path.join(sessionDir, 'opencode-xdg');
  const opencodeSubdir = path.join(opencodeDir, 'opencode');
  if (fs.lstatSync(opencodeDir, { throwIfNoEntry: false }) === undefined) {
    fs.mkdirSync(opencodeDir);
  }
  assertRealDirectory(opencodeDir);
  if (fs.lstatSync(opencodeSubdir, { throwIfNoEntry: false }) === undefined) fs.mkdirSync(opencodeSubdir);
  assertRealDirectory(opencodeSubdir);

  removeUntrustedPathEntry(opencodeSubdir, 'auth.json');
  removeUntrustedPathEntry(opencodeSubdir, OPENCODE_STAGED_CONFIG_FILE);
  removeUntrustedPathEntry(opencodeSubdir, 'agent');
  removeUntrustedPathEntry(opencodeSubdir, 'skill');

  // Validate every directory segment along `<sessionsRoot>/<group>/.context/<session>.state/opencode-config` so a
  // symlinked `.context` or group parent cannot redirect staged config outside `sessionsRoot`, where
  // `mount-source-gate.ts` would not match the session layout.
  const hostStateDir = sessionHostStateDirFor(sessionDir);
  const contextDir = path.dirname(hostStateDir);
  if (fs.lstatSync(contextDir, { throwIfNoEntry: false }) === undefined) {
    fs.mkdirSync(contextDir);
  }
  assertRealDirectory(contextDir);
  if (fs.lstatSync(hostStateDir, { throwIfNoEntry: false }) === undefined) {
    fs.mkdirSync(hostStateDir);
  }
  assertRealDirectory(hostStateDir);
  const opencodeConfigDir = replaceUntrustedDirectory(hostStateDir, 'opencode-config');
  assertRealDirectory(opencodeConfigDir);
  const realSessionsRoot = fs.realpathSync(sessionsRoot);
  const realConfigDir = fs.realpathSync(opencodeConfigDir);
  const relFromSessionsRoot = path.relative(realSessionsRoot, realConfigDir);
  if (!relFromSessionsRoot || relFromSessionsRoot.startsWith('..') || path.isAbsolute(relFromSessionsRoot)) {
    throw new Error(`Unsafe runtime directory (staged opencode-config escapes sessions root): ${opencodeConfigDir}`);
  }
  replaceUntrustedFile(opencodeConfigDir, OPENCODE_STAGED_CONFIG_FILE, stagedOpenCodeConfig());
  replaceUntrustedFile(opencodeConfigDir, '.gitignore', OPENCODE_STAGED_GITIGNORE_CONTENT);

  return {
    mounts: [
      { hostPath: opencodeDir, containerPath: OPENCODE_XDG_CONTAINER_PATH, readonly: false },
      {
        hostPath: opencodeConfigDir,
        containerPath: OPENCODE_CONFIG_CONTAINER_PATH,
        readonly: true,
        hostProtectedReadonly: true,
      },
    ],
    env: OPENCODE_XDG_ENV,
    opencodeSubdir,
    opencodeConfigDir,
  };
}

registerProviderContainerConfig('opencode', async (ctx) => {
  const hostHome = ctx.hostEnv.HOME || os.homedir();
  const staged = stageOpenCodeXdg(ctx.sessionDir);
  const opencodeConfigDir = staged.opencodeConfigDir;

  let hostAgentsDir: string | null = null;
  let hostSkillsDir: string | null = null;
  if (hostHome) {
    const source = resolveOpenCodeSourcePaths(ctx.agentGroupFolder, ctx.agentGroupId, hostHome);
    if (fs.existsSync(source.agentsDir)) hostAgentsDir = source.agentsDir;
    if (fs.existsSync(source.skillsDir)) hostSkillsDir = source.skillsDir;
  }

  if (hostAgentsDir) {
    const targetAgentsDir = replaceUntrustedDirectory(opencodeConfigDir, 'agent');
    for (const entry of fs.readdirSync(hostAgentsDir)) {
      if (!entry.endsWith('.md')) continue;
      fs.copyFileSync(path.join(hostAgentsDir, entry), path.join(targetAgentsDir, entry));
    }
  }

  if (hostSkillsDir) {
    // Dereferenced: the mirror's links point at plugin source the container does not mount. A stale link must not
    // wedge the spawn, and the host-owned source is never pruned; only the copy is filtered.
    const targetSkillsDir = replaceUntrustedDirectory(opencodeConfigDir, 'skill');
    // Exclusions come from the authoritative container.json. The walk uses `os.homedir()`, the root the mirror was
    // built from, not `hostHome`: were they to differ, the drop set would be silently empty.
    const pluginsRoot = path.join(os.homedir(), 'plugins');
    // ONE walk shared by both readers, so they cannot disagree about the mirror's population.
    const mirrorSkills = openCodeMirrorSkills(pluginsRoot);
    const dropNames = excludedOpenCodeSkillNames(
      pluginsRoot,
      splitExcludedPlugins(
        effectiveExcludePlugins(
          ctx.workgroupExcludePlugins,
          readContainerConfig(path.basename(ctx.groupDir)).excludePlugins,
        ),
      ),
      mirrorSkills,
    );
    // The mirror is built only from plugin repositories, so a link resolving outside all of them is an escape.
    copyOpenCodeSkills(hostSkillsDir, targetSkillsDir, {
      dropNames,
      allowedRoots: resolvePluginRoots(pluginsRoot),
      sourceRootsByName: mirrorSourceRootsByName(pluginsRoot, mirrorSkills),
    });
  }

  // The code-level default is the floor and the DB value overrides it when the row belongs to OpenCode. During a
  // provider fallback (or when the DB row is for another primary provider) the DB's model/effort belong to the primary
  // and must never leak into OpenCode; pinned fallback overrides are layered on top by container-runner.
  const dbConfig = ctx.providerFallbackApplied ? undefined : await getContainerConfig(ctx.agentGroupId);
  const dbProvider = dbConfig?.provider?.toLowerCase() ?? null;
  const isOpenCodeDbRow = dbProvider === 'opencode';
  const storedModel = dbProvider === null || isOpenCodeDbRow ? dbConfig?.model?.trim() : undefined;
  const rawModel = storedModel ? resolveOpenCodeModelAlias(storedModel) : undefined;
  const hasValidOpenCodeModel = Boolean(rawModel && isOpenCodeModelSlug(rawModel));
  const model = withoutDeniedOpenCodeModel(
    hasValidOpenCodeModel ? rawModel! : DEFAULT_OPENCODE_MODEL,
    ctx.agentGroupId,
    ctx.deniedModels,
  );
  const slash = model.indexOf('/');
  const modelProvider = slash > 0 ? model.slice(0, slash) : DEFAULT_OPENCODE_PROVIDER;

  const env: Record<string, string> = { ...staged.env };
  env.OPENCODE_MODEL = model;

  // opencode's INTERNAL billing/routing provider (opencode = Zen, opencode-go = Go, nvidia, ...), derived from the
  // model prefix so the two cannot disagree. NOT dbConfig.provider, which selects the agent runtime.
  env.OPENCODE_PROVIDER = modelProvider;

  // A NULL db provider represents Claude unless the row carries a valid OpenCode model slug.
  const canReadDbEffort = isOpenCodeDbRow || (dbProvider === null && hasValidOpenCodeModel);
  env.OPENCODE_EFFORT = resolveOpenCodeDbEffort(canReadDbEffort ? dbConfig?.effort : undefined);

  for (const varName of OPENCODE_MODEL_CAPABILITY_VARS) {
    const value = resolveScopedOpenCodeEnv(ctx.hostEnv, varName, ctx.agentGroupFolder);
    if (value !== undefined && value.trim() !== '') env[varName] = value;
  }

  return { mounts: staged.mounts, env };
});
