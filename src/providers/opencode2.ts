import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';

import { agentRunnerSourcePath } from '../agent-runner-source.js';
import { TASK_LIST_ENABLED } from '../config.js';
import {
  CONTAINER_PLUGINS_DIR,
  parseMcpServerConfig,
  validateMcpServerName,
  type McpServerConfig,
} from '../container-config.js';
import { RETIRED_MCP_SERVER_NAMES } from '../fleet-mcp-servers.js';
import { assertRealDirectory, replaceUntrustedFile } from '../fs-safety.js';
import { log } from '../log.js';
import { builtInNanoclawMcpEnv } from '../nanoclaw-mcp-env.js';
import { isExcludedPluginPath, splitExcludedPlugins } from '../plugin-exclusions.js';
import { resolvePluginServer } from '../plugin-mcp.js';
import { PackageApprovalError, packageSnapshots } from '../templates/plugin-package-snapshot.js';
import { ensureOpenCodeDirectory, openCodeDirectories } from './opencode-staging.js';
import { registerProviderContainerConfig, type VolumeMount } from './provider-container-registry.js';

function nativeServer(
  server: McpServerConfig,
  packageSha256: string | undefined,
  snapshot: ReturnType<typeof packageSnapshots>,
  managed: string,
) {
  const allowed =
    server.type === 'http' ? ['url', 'headers'] : ['command', 'args', 'env', 'cwd', 'pluginRoot', 'timeout'];
  const fields = new Set([...allowed, 'type', 'plugin', 'instructions', 'displayName', 'description']);
  if (Object.keys(server).some((key) => !fields.has(key))) throw new Error('Unsupported OpenCode 2 MCP field');
  const parsed = parseMcpServerConfig({ ...server });
  if (parsed.type === 'http')
    return { type: 'remote', url: parsed.url, headers: parsed.headers, oauth: false, codemode: false };
  if (server.type === 'http' || server.type === 'sse') throw new Error('Expected a stdio MCP server');
  const { timeout, pluginRoot } = server;
  if (timeout !== undefined && (!Number.isSafeInteger(timeout) || timeout <= 0)) throw new Error('Invalid MCP timeout');
  if ((parsed.cwd && !pluginRoot) || (pluginRoot !== undefined && !path.posix.isAbsolute(pluginRoot)))
    throw new Error('Expected an absolute MCP plugin root');
  const absolute =
    parsed.command.startsWith('./') && pluginRoot ? path.posix.join(pluginRoot, parsed.command) : parsed.command;
  if (
    parsed.command.split('/').includes('..') ||
    (parsed.command.startsWith('./') && pluginRoot?.split('/').includes('..')) ||
    !path.posix.normalize(absolute).startsWith(CONTAINER_PLUGINS_DIR + '/') ||
    absolute.endsWith('/')
  )
    return null;
  const [name, ...entry] = path.posix.relative(CONTAINER_PLUGINS_DIR, absolute).split('/');
  const root = path.posix.join(CONTAINER_PLUGINS_DIR, name);
  if (!packageSha256) throw new PackageApprovalError();
  if (
    !entry.length ||
    (pluginRoot && pluginRoot !== root) ||
    (server.plugin && server.plugin !== name) ||
    Object.hasOwn(parsed.env ?? {}, 'PATH')
  )
    throw new Error('Expected an approved plugin package');
  const codeRoot = path.posix.join(managed, 'packages', name);
  const local = resolvePluginServer({ ...parsed, command: './' + entry.join('/'), pluginRoot: root }, codeRoot);
  if (local.type === 'http' || local.type === 'sse') throw new Error('Expected a resolved stdio MCP server');
  const dir = snapshot(name, packageSha256);
  const executable = fs.statSync(path.join(dir, ...entry));
  if (!executable.isFile() || !(executable.mode & 0o111)) throw new Error('Expected an executable package entry');
  for (const arg of local.args ?? []) {
    if (/^--[a-zA-Z0-9_-]+$/.test(arg)) continue;
    if (
      !arg.startsWith(codeRoot + '/') ||
      arg.split('/').includes('..') ||
      !fs.statSync(path.join(dir, arg.slice(codeRoot.length))).isFile()
    )
      throw new Error('Expected a switch or a packaged file');
  }
  return {
    type: 'local',
    command: [local.command, ...(local.args ?? [])],
    cwd: local.cwd ?? codeRoot,
    environment: local.env,
    codemode: false,
    timeout: timeout === undefined ? undefined : { startup: timeout, catalog: timeout, execution: timeout },
  };
}

function allowOnly(action: 'mcp.use' | 'plugin.use' | 'tool.use' | 'websearch.use', resources: string[]) {
  return [
    { action, resource: '*', effect: 'deny' },
    ...resources.map((resource) => ({ action, resource, effect: 'allow' })),
  ];
}

const actionName = z.string().regex(/^[a-z_]+$/);
const permissionTable = z.strictObject({
  allow: z.array(actionName),
  deny: z.array(actionName),
  taskList: z.array(actionName),
  websearch: z.string().regex(/^[a-z]+$/),
});

/** The tool action OpenCode asserts for an MCP tool: both names normalized, joined by an underscore. */
export function openCode2McpAction(server: string, tool: string) {
  const normalize = (name: string) => name.replace(/[^a-zA-Z0-9_-]/g, '_');
  return normalize(server) + '_' + normalize(tool);
}

/**
 * Managed tool policy: deny every action, then allow the shared table's actions and the granted MCP tools, then deny
 * the protected actions. OpenCode applies a managed deny before session rules and saved approvals can allow anything,
 * so state the container can write cannot weaken these.
 */
export function openCode2ToolPolicies(taskList: boolean, mcpActions: readonly string[]) {
  const table = openCode2PermissionTable();
  const allowed = [...table.allow, ...(taskList ? [] : table.taskList), ...mcpActions];
  const denied = [...table.deny, ...(taskList ? table.taskList : [])];
  return [
    ...allowOnly(
      'tool.use',
      allowed.map((action) => action + ':*'),
    ),
    ...denied.map((action) => ({ action: 'tool.use', resource: action + ':*', effect: 'deny' })),
    { action: 'experimental.permission.save', resource: '*', effect: 'deny' },
    ...allowOnly('websearch.use', [table.websearch]),
  ];
}

function openCode2PermissionTable() {
  return permissionTable.parse(
    JSON.parse(fs.readFileSync(path.join(agentRunnerSourcePath(), 'providers', 'opencode2-permissions.json'), 'utf8')),
  );
}

function prepareOpenCode2(sessionDir: string) {
  const layout = JSON.parse(
    fs.readFileSync(path.join(agentRunnerSourcePath(), 'providers', 'opencode2-layout.json'), 'utf8'),
  ) as Record<string, string>;
  const { state, replaceConfig } = openCodeDirectories(sessionDir, 'opencode2');
  for (const name of ['data', 'state', 'cache', 'tmp']) {
    const dir = ensureOpenCodeDirectory(path.join(state, name));
    ensureOpenCodeDirectory(path.join(dir, 'opencode'));
  }
  const config = replaceConfig();
  fs.mkdirSync(path.join(config, 'xdg', 'opencode'), { recursive: true });
  const mounts: VolumeMount[] = [
    { hostPath: state, containerPath: layout.state, readonly: false },
    { hostPath: config, containerPath: layout.managed, readonly: true, hostProtectedReadonly: true },
  ];
  return { layout, config, mounts };
}

const exactTools = z
  .array(z.string().regex(/^[a-zA-Z0-9_.-]+$/))
  .refine((names) => new Set(names).size === names.length);

function renderOpenCode2(
  { layout, config }: ReturnType<typeof prepareOpenCode2>,
  definitions: Record<string, McpServerConfig>,
  packageSource: string,
  commentRule: boolean,
  policyGrants: z.infer<typeof groupPolicy>,
  env: Readonly<Record<string, string>>,
) {
  const snapshot = packageSnapshots(packageSource, config);
  const plugins = [
    path.posix.join(layout.providers, layout.runner),
    ...(commentRule ? [path.posix.join(layout.bootstrap, layout.comment)] : []),
    path.posix.join(layout.bootstrap, layout.guard),
  ];
  const tools: Record<string, readonly string[]> = {};
  const servers: Record<string, NonNullable<ReturnType<typeof nativeServer>>> = {};
  const environment = builtInNanoclawMcpEnv(env);
  delete environment.NANOCLAW_MCP_SERVERS;
  delete environment.NANOCLAW_OPENCODE2_MCP_GRANTS;
  if (/\{(?:file|env):/.test(JSON.stringify(environment))) throw new Error('Unsafe built-in MCP environment');
  servers.nanoclaw = {
    type: 'local',
    command: ['/usr/local/bin/bun', '/app/src/mcp-tools/index.ts'],
    cwd: '/app',
    environment,
    codemode: false,
    timeout: { startup: 610000, catalog: 610000, execution: 610000 },
  };
  tools.nanoclaw = policyGrants.nanoclaw;
  for (const [name, grant] of Object.entries(policyGrants.servers)) {
    try {
      validateMcpServerName(name);
      if (RETIRED_MCP_SERVER_NAMES.has(name)) throw new Error('Retired MCP server');
      const entry = approval.safeParse(grant);
      if (
        !entry.success ||
        !Object.hasOwn(definitions, name) ||
        entry.data.sha256 !== openCode2ServerDigest(definitions[name])
      ) {
        log.warn('Skipping OpenCode 2 MCP server', { server: name, reason: 'Missing or mismatched server approval' });
        continue;
      }
      const definition = definitions[name];
      const launcher = 'command' in definition && path.posix.basename(definition.command);
      if (launcher === 'npx' || launcher === 'uvx') {
        log.warn('Skipping OpenCode 2 MCP server', {
          server: name,
          reason: launcher + ' requires a packaged executable under ' + CONTAINER_PLUGINS_DIR,
        });
        continue;
      }
      const server = nativeServer(definition, entry.data.packageSha256, snapshot, layout.managed);
      if (!server) {
        log.warn('Skipping OpenCode 2 MCP server', {
          server: name,
          reason: 'Expected an absolute executable under ' + CONTAINER_PLUGINS_DIR + ' without .. segments',
        });
        continue;
      }
      // OpenCode expands these tokens before parsing the managed document.
      if (/\{(?:file|env):/.test(JSON.stringify(server)))
        throw new Error('OpenCode config substitutions are forbidden in managed admission');
      tools[name] = entry.data.tools;
      servers[name] = server;
    } catch (error) {
      log.warn('Skipping OpenCode 2 MCP server', {
        server: name,
        reason:
          error instanceof PackageApprovalError
            ? 'Missing or mismatched package approval'
            : 'Invalid server definition or tool grant',
      });
    }
  }
  const policy =
    JSON.stringify({
      policies: [
        ...allowOnly('mcp.use', Object.keys(servers)),
        ...allowOnly('plugin.use', plugins),
        ...openCode2ToolPolicies(
          TASK_LIST_ENABLED,
          Object.entries(tools).flatMap(([server, names]) => names.map((tool) => openCode2McpAction(server, tool))),
        ),
      ],
      plugins,
      mcp: { servers },
      // Without a selected provider, websearch asks the user which one to use, and the runner fails the turn on that form.
      websearch: { provider: openCode2PermissionTable().websearch },
      automations: false,
      share: 'disabled',
      update: 'disable',
    }) + '\n';
  replaceUntrustedFile(config, 'opencode.json', policy);
  const grants = JSON.stringify(tools);
  return {
    NANOCLAW_OPENCODE2_MCP_TOOLS: grants,
    NANOCLAW_OPENCODE2_POLICY_SHA256: createHash('sha256').update(policy).update(grants).digest('hex'),
  };
}

function openCode2ServerDigest(server: McpServerConfig) {
  return createHash('sha256').update(JSON.stringify(server)).digest('hex');
}

const groupPolicy = z.strictObject({
  nanoclaw: exactTools,
  servers: z.record(z.string(), z.unknown()),
});
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const approval = z.strictObject({ sha256: digest, packageSha256: digest.optional(), tools: exactTools });

function requireReadonly(mounts: readonly VolumeMount[], target: string, source: string) {
  const matching = mounts.filter((mount) => {
    const location = path.posix.resolve('/', mount.containerPath);
    return location === target || location.startsWith(target + '/');
  });
  if (
    matching.length !== 1 ||
    !matching[0].readonly ||
    matching[0].containerPath !== target ||
    matching[0].hostPath !== source ||
    fs.realpathSync(source) !== source
  )
    throw new Error('OpenCode 2 requires a trusted read-only mount at ' + target);
  assertRealDirectory(source);
}

registerProviderContainerConfig('opencode2', (ctx) => {
  const raw = ctx.hostEnv.NANOCLAW_OPENCODE2_MCP_GRANTS;
  let groups: unknown;
  try {
    groups = raw ? JSON.parse(raw) : {};
  } catch (error) {
    throw new Error('Invalid OpenCode 2 MCP approval document', { cause: error });
  }
  if (!groups || typeof groups !== 'object' || Array.isArray(groups) || !Object.hasOwn(groups, ctx.agentGroupId))
    throw new Error('Missing OpenCode 2 MCP approval for this group');
  const policy = groupPolicy.safeParse((groups as Record<string, unknown>)[ctx.agentGroupId]);
  if (!policy.success) throw new Error('Invalid OpenCode 2 MCP approval for this group');
  const staged = prepareOpenCode2(ctx.sessionDir);
  const { layout, mounts } = staged;
  return {
    mounts,
    renderMcpServers(servers, env, spawn) {
      if (!spawn) throw new Error('Missing OpenCode 2 spawn context');
      const excluded = splitExcludedPlugins(spawn.excludePlugins);
      if (isExcludedPluginPath('bootstrap/plugins/workflow', excluded))
        throw new Error('OpenCode 2 requires the workflow guard');
      requireReadonly(spawn.mounts, layout.managed, staged.config);
      requireReadonly(spawn.mounts, '/app/src', agentRunnerSourcePath());
      requireReadonly(spawn.mounts, layout.bootstrap, path.join(os.homedir(), 'plugins', 'bootstrap'));
      const packageSource = path.join(ctx.groupDir, 'plugins');
      requireReadonly(spawn.mounts, CONTAINER_PLUGINS_DIR, packageSource);
      const commentRule = !isExcludedPluginPath('bootstrap/plugins/comment-rule', excluded);
      Object.assign(spawn.renderedEnv, renderOpenCode2(staged, servers, packageSource, commentRule, policy.data, env));
    },
  };
});
