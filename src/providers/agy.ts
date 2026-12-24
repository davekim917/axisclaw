/**
 * Host-side container config for the `agy` provider. Each session gets a private ~/.gemini holding its own copy of
 * the fleet's agy login (`agy-login.ts`), which agy refreshes in place.
 *
 * agy writes into ~/.gemini/config at startup, so that dir stays writable; what the host renders is mounted over it
 * read-only, item by item. An agent that could edit `mcp_config.json` could add a stdio server, a command no tool
 * guard sees. A read-only mount inside a writable dir is bypassed by renaming that dir and recreating it, so
 * ~/.gemini/config is itself a mount, of the session's host-owned state dir outside the session tree: no path the
 * agent can write reaches a parent of a rendered item. The same holds for the guard registration and an
 * empty plugins dir (a plugin can carry hooks), mounted read-only from the checkout.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { REPO_ROOT } from '../config.js';
import { readContainerConfig, type McpServerConfig } from '../container-config.js';
import { RETIRED_MCP_SERVER_NAMES } from '../fleet-mcp-servers.js';
import { assertRealDirectory, replaceUntrustedDirectory, replaceUntrustedFile } from '../fs-safety.js';
import { containerRuntimeUser } from '../github-token-file.js';
import { materializeTemplateSkills } from '../group-skills.js';
import { builtInNanoclawMcpEnv } from '../nanoclaw-mcp-env.js';
import { hostInboundDirFor } from '../modules/mailbox/host-inbound.js';
import { sessionHostStateDirFor } from '../session-manager.js';
import { log } from '../log.js';
import { resolvePluginServer } from '../plugin-mcp.js';
import { effectiveExcludePlugins, splitExcludedPlugins } from '../plugin-exclusions.js';
import { loadPluginScopes, packedPlugins, pluginAllowedForWorkgroup, scopedPluginNames } from '../plugin-scopes.js';
import {
  DEFAULT_DENY_PLUGINS,
  discoverPortableSkills,
  isWithinResolvedRoot,
  resolveRealPath,
  type DiscoveredSkill,
} from '../plugin-skill-discovery.js';
import {
  agyLoginFile,
  agyLoginForSpawn,
  readAgyLogin,
  removeSessionAgyLogin,
  writeSessionAgyLogin,
} from './agy-login.js';
import {
  registerProviderContainerConfig,
  type ProviderContainerContext,
  type ProviderContainerContribution,
  type VolumeMount,
} from './provider-container-registry.js';

export const AGY_CHANNEL_DEFAULT_ENV = {
  model: 'NANOCLAW_AGY_MODEL_OVERRIDE',
  effort: 'NANOCLAW_AGY_EFFORT_OVERRIDE',
} as const;

export const AGY_HOOKS_SOURCE = path.join(REPO_ROOT, 'container', 'agy-system', 'hooks.json');
const AGY_PLUGINS_SOURCE = path.join(REPO_ROOT, 'container', 'agy-system', 'plugins');

const AGY_STATE_DIR = 'antigravity-cli';
const AGY_TOKEN_FILE = 'antigravity-oauth-token';

const AGY_HOME_CONTAINER_PATH = '/home/node/.gemini';
const AGY_CONFIG_DIR = 'config';
const AGY_CONFIG_CONTAINER_PATH = `${AGY_HOME_CONTAINER_PATH}/${AGY_CONFIG_DIR}`;
/** agy silently drops whatever follows roughly the first 24,000 bytes of each instruction file. */
const AGY_INSTRUCTION_FILE_MAX_BYTES = 23_500;

/** The container path the runner launches the built-in server from (`runner-main.ts`). */
const NANOCLAW_MCP_SERVER_PATH = '/app/src/mcp-tools/index.ts';
/** agy's per-call default is 180 s, below the built-in server's longest tools; the value is the agy pilot owner's. */
const NANOCLAW_MCP_TIMEOUT_SECONDS = 610;

/** agy rewrites its login in place, so the copy must belong to whoever the container runs as. */
function giveToContainerUser(file: string, owner = containerRuntimeUser()): void {
  if (fs.lstatSync(file).uid === owner.uid) return;
  try {
    fs.chownSync(file, owner.uid, owner.gid);
  } catch (err) {
    throw new Error(
      `agy cannot use its login copy: the container runs as uid ${owner.uid} and this host cannot hand it ${file} (${(err as NodeJS.ErrnoException).code ?? String(err)})`,
      { cause: err },
    );
  }
}

/** `parent/name` when it is a real directory, else a fresh one replacing whatever a container left there. */
function keptRealDirectory(parent: string, name: string): string {
  const entry = fs.lstatSync(path.join(parent, name), { throwIfNoEntry: false });
  return entry && !entry.isSymbolicLink() && entry.isDirectory()
    ? path.join(parent, name)
    : replaceUntrustedDirectory(parent, name);
}

type AgyMcpServer =
  | { serverUrl: string; headers?: Record<string, string> }
  | { command: string; args?: string[]; env?: Record<string, string>; cwd?: string; timeoutSeconds?: number };

function toAgyServer(config: McpServerConfig): AgyMcpServer {
  if (config.type === 'http') {
    return {
      serverUrl: config.url,
      ...(config.headers && Object.keys(config.headers).length > 0 ? { headers: config.headers } : {}),
    };
  }
  if (config.type === 'sse') throw new Error('agy has no SSE transport');
  const resolved = resolvePluginServer(config) as Extract<McpServerConfig, { command: string }>;
  const timeoutSeconds =
    typeof resolved.timeout === 'number' && resolved.timeout > 0 ? Math.ceil(resolved.timeout / 1000) : undefined;
  return {
    command: resolved.command,
    ...(resolved.args && resolved.args.length > 0 ? { args: resolved.args } : {}),
    ...(resolved.env && Object.keys(resolved.env).length > 0 ? { env: resolved.env } : {}),
    ...(resolved.cwd ? { cwd: resolved.cwd } : {}),
    ...(timeoutSeconds ? { timeoutSeconds } : {}),
  };
}

/**
 * agy's `mcp_config.json` for the spawn's final server map plus the built-in server, as the runner assembles it for
 * every other provider: built-in first, with the explicit env table Codex gets (from the container's env), a
 * configured entry of the same name wins, retired names dropped. Credentials come from the gateway, so only headers
 * already configured (placeholders) are written.
 */
export function renderAgyMcpConfig(
  servers: Record<string, McpServerConfig>,
  containerEnv: Readonly<Record<string, string>>,
): string {
  const merged: Record<string, AgyMcpServer> = {
    nanoclaw: {
      command: 'bun',
      args: ['run', NANOCLAW_MCP_SERVER_PATH],
      env: builtInNanoclawMcpEnv(containerEnv),
      timeoutSeconds: NANOCLAW_MCP_TIMEOUT_SECONDS,
    },
  };
  for (const [name, config] of Object.entries(servers)) {
    if (RETIRED_MCP_SERVER_NAMES.has(name)) continue;
    merged[name] = toAgyServer(config);
  }
  return JSON.stringify({ mcpServers: merged }, null, 2) + '\n';
}

/**
 * Whether a link in a host skill tree may be dereferenced into a container copy. A plugin link can be repointed at any
 * time, so containment is decided at copy time, on a separator boundary.
 */
function skillLinkCopyAllowed(link: string, roots: readonly string[]): boolean {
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

function copyContainedTree(source: string, dest: string, roots: readonly string[]): void {
  fs.rmSync(dest, { recursive: true, force: true });
  fs.cpSync(source, dest, {
    recursive: true,
    dereference: true,
    filter: (sourcePath) => {
      const stat = fs.lstatSync(sourcePath, { throwIfNoEntry: false });
      if (stat === undefined) return false;
      return !stat.isSymbolicLink() || skillLinkCopyAllowed(sourcePath, roots);
    },
  });
}

/**
 * The skills a Codex container would see, copied: bundled container skills, then portable plugin skills (which win a
 * name), then the group's template skills. A workgroup-scoped plugin is included only for its workgroups, as the
 * plugin mount does.
 */
/**
 * The repository a discovered dir is copied under, or null when the dir itself resolves outside it (a plugin whose
 * skills dir is a link to elsewhere on the host), the same refusal the Codex mirror makes.
 */
function containedRoot(dir: string, pluginRoot: string): string | null {
  const root = resolveRealPath(pluginRoot);
  const resolved = resolveRealPath(dir);
  return root !== null && resolved !== null && isWithinResolvedRoot(resolved, root) ? root : null;
}

/**
 * Non-skill child dirs beside the given skills, by name; a peer SKILL.md links to them. Only those inside `root`: a
 * single-skill repo's skill dir is the repo itself, so what sits beside it is every other plugin.
 */
function siblingSupportDirs(skills: readonly DiscoveredSkill[], root: string): Map<string, string> {
  const supportDirs = new Map<string, string>();
  const byDir = [...skills].sort((a, b) => a.skillDir.localeCompare(b.skillDir));
  for (const skillsRoot of new Set(byDir.map((skill) => path.dirname(skill.skillDir)))) {
    for (const entry of fs.readdirSync(skillsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || supportDirs.has(entry.name)) continue;
      const dir = path.join(skillsRoot, entry.name);
      if (fs.existsSync(path.join(dir, 'SKILL.md')) || containedRoot(dir, root) === null) continue;
      supportDirs.set(entry.name, dir);
    }
  }
  return supportDirs;
}

function renderAgySkills(
  skillsDir: string,
  selectedSkills: readonly string[],
  groupFolder: string,
  groupId: string,
  workgroupId: string,
  workgroupExcludePlugins: readonly string[],
) {
  const bundledRoot = path.join(process.cwd(), 'container', 'skills');
  const bundledReal = resolveRealPath(bundledRoot);
  for (const name of selectedSkills) {
    const source = path.join(bundledRoot, name);
    if (bundledReal === null || !fs.existsSync(path.join(source, 'SKILL.md'))) continue;
    copyContainedTree(source, path.join(skillsDir, name), [bundledReal]);
  }

  const pluginsRoot = path.join(os.homedir(), 'plugins');
  const scopes = loadPluginScopes();
  const outOfScope = [...scopedPluginNames(scopes)].filter(
    (name) => !pluginAllowedForWorkgroup(name, workgroupId, scopes),
  );
  const discovered = discoverPortableSkills(pluginsRoot, {
    runtime: 'agy',
    delivery: { nativePluginLoading: false, mirrorIsSoleDelivery: true },
    denyPlugins: new Set([...DEFAULT_DENY_PLUGINS, ...outOfScope]),
    excludePlugins: splitExcludedPlugins(
      effectiveExcludePlugins(workgroupExcludePlugins, readContainerConfig(groupFolder).excludePlugins),
      packedPlugins(),
    ),
  });
  // Support dirs are looked for only beside accepted skills, and only inside the root each was accepted under.
  const acceptedByRoot = new Map<string, DiscoveredSkill[]>();
  for (const skill of discovered) {
    const root = containedRoot(skill.skillDir, skill.pluginRoot);
    if (root === null) continue;
    copyContainedTree(skill.skillDir, path.join(skillsDir, skill.name), [root]);
    acceptedByRoot.set(root, [...(acceptedByRoot.get(root) ?? []), skill]);
  }
  for (const [root, skills] of acceptedByRoot) {
    for (const [name, dir] of siblingSupportDirs(skills, root)) {
      if (!fs.existsSync(path.join(skillsDir, name))) copyContainedTree(dir, path.join(skillsDir, name), [root]);
    }
  }

  materializeTemplateSkills(groupId, skillsDir);
}

/** Everything an `agy` process needs in a container; `identity` adds what makes it this group's own agent. */
function stageAgyHome(sessionDir: string, login: string, name: string, identity: boolean) {
  const home = path.join(sessionDir, name);
  if (identity) fs.mkdirSync(home, { recursive: true });
  else replaceUntrustedDirectory(sessionDir, name);
  assertRealDirectory(home);
  // The home was container-writable, so anything at the state dir or token path may be a planted link. The session
  // tree holds only the mountpoint; the copy itself is bound over it.
  replaceUntrustedFile(keptRealDirectory(home, AGY_STATE_DIR), AGY_TOKEN_FILE, '');
  const loginCopy = writeSessionAgyLogin(path.basename(sessionDir), login);
  giveToContainerUser(loginCopy);
  const hostDir = hostInboundDirFor(sessionDir);
  fs.mkdirSync(hostDir, { recursive: true });
  assertRealDirectory(hostDir);
  const agyHostDir = keptRealDirectory(hostDir, `${name}-config`);
  const hostState = sessionHostStateDirFor(sessionDir);
  fs.mkdirSync(hostState, { recursive: true });
  assertRealDirectory(hostState);
  // agy's own writes persist here across spawns; the container wrote this dir, so its managed entries are recreated.
  const configState = (identity ? keptRealDirectory : replaceUntrustedDirectory)(hostState, `${name}-config`);
  // An absent `.migrated` makes agy migrate the dir, moving hooks.json around.
  replaceUntrustedFile(configState, '.migrated', '');
  const renderDir = replaceUntrustedDirectory(agyHostDir, 'render');

  const mounts: VolumeMount[] = [
    { hostPath: home, containerPath: AGY_HOME_CONTAINER_PATH, readonly: false },
    {
      hostPath: loginCopy,
      containerPath: path.posix.join(AGY_HOME_CONTAINER_PATH, AGY_STATE_DIR, AGY_TOKEN_FILE),
      readonly: false,
    },
    { hostPath: configState, containerPath: AGY_CONFIG_CONTAINER_PATH, readonly: false },
  ];
  // Each read-only item: the dir its mountpoint sits in, its name, whether it is a directory. Mountpoints are made
  // here so Docker does not create them root-owned, and sources exist before compose and the MCP render fill them,
  // since a file bind mount needs its source to exist.
  const items: ReadonlyArray<readonly [string, string, string, boolean]> = [
    [configState, AGY_CONFIG_CONTAINER_PATH, 'mcp_config.json', false],
    ...(identity
      ? ([
          [configState, AGY_CONFIG_CONTAINER_PATH, 'skills', true],
          [home, AGY_HOME_CONTAINER_PATH, 'AGENTS.md', false],
        ] as const)
      : []),
  ];
  replaceUntrustedDirectory(home, AGY_CONFIG_DIR);
  for (const [parent, containerParent, item, isDir] of items) {
    if (isDir) {
      replaceUntrustedDirectory(parent, item);
      replaceUntrustedDirectory(renderDir, item);
    } else {
      replaceUntrustedFile(parent, item, '');
      replaceUntrustedFile(renderDir, item, '');
    }
    mounts.push({
      hostPath: path.join(renderDir, item),
      containerPath: path.posix.join(containerParent, item),
      readonly: true,
    });
  }
  replaceUntrustedFile(configState, 'hooks.json', '');
  replaceUntrustedDirectory(configState, 'plugins');
  mounts.push(
    { hostPath: AGY_HOOKS_SOURCE, containerPath: `${AGY_CONFIG_CONTAINER_PATH}/hooks.json`, readonly: true },
    { hostPath: AGY_PLUGINS_SOURCE, containerPath: `${AGY_CONFIG_CONTAINER_PATH}/plugins`, readonly: true },
  );
  return { mounts, renderDir };
}

function assertGuardRegistration(): void {
  if (!fs.statSync(AGY_HOOKS_SOURCE, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`agy guard registration missing at ${AGY_HOOKS_SOURCE}; refusing to start agy without it`);
  }
}

/**
 * Adds a signed-in agy to another provider's container, for `agy --print`. It starts cold: a home of its own, emptied
 * at every spawn, with the guard but without the group's instructions or MCP servers. Without the command guard, or on a
 * host with no agy login, it adds nothing, and a login that cannot be staged never stops the spawn.
 */
export function withAgyHeadless(
  provider: string,
  contribution: ProviderContainerContribution,
  ctx: Pick<ProviderContainerContext, 'sessionDir'>,
  commandGuardMounted: boolean,
): ProviderContainerContribution {
  if (provider === 'agy') return contribution;
  const sessionId = path.basename(ctx.sessionDir);
  removeSessionAgyLogin(sessionId);
  if (!commandGuardMounted || !fs.existsSync(agyLoginFile())) return contribution;
  try {
    assertGuardRegistration();
    const { mounts, renderDir } = stageAgyHome(ctx.sessionDir, readAgyLogin(), 'agy-headless', false);
    fs.writeFileSync(path.join(renderDir, 'mcp_config.json'), '{"mcpServers":{}}\n');
    return { ...contribution, mounts: [...(contribution.mounts ?? []), ...mounts] };
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: the container gets no login and `agy` there says so
  } catch (err) {
    removeSessionAgyLogin(sessionId);
    log.error('agy login omitted from container (staging failed)', { provider, err });
    return contribution;
  }
}

registerProviderContainerConfig(
  'agy',
  async (ctx) => {
    assertGuardRegistration();
    const { mounts, renderDir } = stageAgyHome(ctx.sessionDir, await agyLoginForSpawn(), 'agy', true);
    renderAgySkills(
      path.join(renderDir, 'skills'),
      ctx.selectedSkills,
      ctx.agentGroupFolder ?? path.basename(ctx.groupDir),
      ctx.agentGroupId,
      ctx.workgroupId,
      ctx.workgroupExcludePlugins,
    );

    return {
      mounts,
      env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
      instructions: {
        maxBytesPerFile: AGY_INSTRUCTION_FILE_MAX_BYTES,
        overflowPath: path.join(renderDir, 'AGENTS.md'),
        composesPluginRulesets: true,
      },
      renderMcpServers: (servers, containerEnv) =>
        fs.writeFileSync(path.join(renderDir, 'mcp_config.json'), renderAgyMcpConfig(servers, containerEnv)),
    };
  },
  { channelDefaultEnv: AGY_CHANNEL_DEFAULT_ENV },
);
