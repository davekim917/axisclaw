import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { z } from 'zod';

import { agentRunnerSourcePath } from '../agent-runner-source.js';
import { isPublishedBootstrapSnapshot, withholdsWorkflowGuard } from '../bootstrap-snapshot.js';
import { TASK_LIST_ENABLED } from '../config.js';
import {
  CONTAINER_PLUGINS_DIR,
  parseMcpServerConfig,
  readContainerConfig,
  validateMcpServerName,
  type ContainerConfig,
  type McpServerConfig,
} from '../container-config.js';
import { canonicalModelId, findDenial, type DeniedModel } from '../db/denied-models.js';
import { isOpenCodeModelSlug, modelVocabularyProvider, vocabFor } from '../flag-parser.js';
import { RETIRED_MCP_SERVER_NAMES } from '../fleet-mcp-servers.js';
import { RUNNER_SOURCE_MCP_SERVERS } from '../runner-mcp-servers.js';
import { assertRealDirectory, replaceUntrustedFile } from '../fs-safety.js';
import { log } from '../log.js';
import { builtInNanoclawMcpEnv } from '../nanoclaw-mcp-env.js';
import { openCodeModelTable, resolveOpenCodeModelAlias, type OpenCodeModelTable } from '../opencode-model-aliases.js';
import { isExcludedPluginPath, splitExcludedPlugins, type ExcludedPlugins } from '../plugin-exclusions.js';
import { packedPlugins } from '../plugin-scopes.js';
import { discoverPortableSkills, isModelInvocationDisabled } from '../plugin-skill-discovery.js';
import { resolvePluginServer } from '../plugin-mcp.js';
import { PackageApprovalError, packageSnapshots } from '../templates/plugin-package-snapshot.js';
import { DEFAULT_OPENCODE_MODEL } from './default-models.js';
import { ensureOpenCodeDirectory, openCodeDirectories } from './opencode-staging.js';
import {
  registerProviderContainerConfig,
  type ProviderContainerContext,
  type ProviderContainerContribution,
  type VolumeMount,
} from './provider-container-registry.js';

// DeepSeek models on Go are China-hosted: the OpenCode workspace must have opted in, or every request errors while
// `opencode2 models` still lists the slug.
const DEFAULT_OPENCODE_PROVIDER = 'opencode-go';
const DEFAULT_OPENCODE_EFFORT = 'high';
/** What OpenCode sends as the provider key; the gateway overwrites it with the vault secret for that host. */
const OPENCODE_GATEWAY_API_KEY = 'placeholder';

/** The runner's clamp (`minimal` -> `low`, `xhigh` -> `high`) of a stored effort; undefined outside the vocabulary. */
function storedOpenCodeEffort(raw: string): string | undefined {
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'minimal') return 'low';
  if (normalized === 'xhigh') return 'high';
  return vocabFor('opencode2').validEfforts.has(normalized) ? normalized : undefined;
}

/**
 * `<VAR>_<FOLDER>` (upper-cased, `-` → `_`) wins over `<VAR>`, as in container-runner's `resolveScopedEnv`. Only for
 * the OPENCODE_MODEL_* declarations and the Bedrock region, which have no DB column.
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

const RUNNER_BUN = '/usr/local/bin/bun';
const RUNNER_APP = '/app';
const RUNNER_SOURCE = '/app/src';
/** The runner-source server a definition launches, when its launch fields equal one exactly and it sets nothing else. */
function runnerSourceEntry(
  parsed: { command: string; args?: string[]; env?: Record<string, string>; cwd?: string },
  server: { pluginRoot?: string; plugin?: string },
) {
  if (
    parsed.cwd !== undefined ||
    server.pluginRoot !== undefined ||
    server.plugin !== undefined ||
    Object.keys(parsed.env ?? {}).length
  )
    return undefined;
  const args = parsed.args ?? [];
  return Object.values(RUNNER_SOURCE_MCP_SERVERS).find(
    (known) =>
      known.command === parsed.command &&
      known.args.length === args.length &&
      known.args.every((arg, index) => arg === args[index]),
  );
}

function packagedEntry(command: string, pluginRoot: string | undefined) {
  const absolute = command.startsWith('./') && pluginRoot ? path.posix.join(pluginRoot, command) : command;
  if (
    command.split('/').includes('..') ||
    (command.startsWith('./') && pluginRoot?.split('/').includes('..')) ||
    !path.posix.normalize(absolute).startsWith(CONTAINER_PLUGINS_DIR + '/') ||
    absolute.endsWith('/')
  )
    return null;
  return path.posix.relative(CONTAINER_PLUGINS_DIR, absolute).split('/');
}

/** The plugin directory whose bytes a stdio server's `packageSha256` approves; undefined when it has none. */
export function openCode2PackageName(server: McpServerConfig): string | undefined {
  if (!('command' in server)) return undefined;
  return packagedEntry(server.command, server.pluginRoot)?.[0];
}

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
  const timeouts = timeout === undefined ? undefined : { startup: timeout, catalog: timeout, execution: timeout };
  const runner = runnerSourceEntry(parsed, server);
  if (runner) {
    const [entry, ...rest] = runner.args;
    if (!fs.statSync(path.join(agentRunnerSourcePath(), path.posix.relative(RUNNER_SOURCE, entry))).isFile())
      throw new Error('Expected a runner source file');
    return {
      type: 'local',
      command: [RUNNER_BUN, entry, ...rest],
      cwd: RUNNER_APP,
      environment: undefined,
      codemode: false,
      timeout: timeouts,
    };
  }
  const packaged = packagedEntry(parsed.command, pluginRoot);
  if (!packaged) return null;
  const [name, ...entry] = packaged;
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
    timeout: timeouts,
  };
}

function allowOnly(
  action: 'integration.use' | 'mcp.use' | 'plugin.use' | 'provider.use' | 'tool.use' | 'websearch.use',
  resources: string[],
) {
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
export function openCode2ToolPolicies(
  taskList: boolean,
  mcpActions: readonly string[],
  invokeOnlySkills: readonly string[] = [],
) {
  const table = openCode2PermissionTable();
  const allowed = [...table.allow, ...(taskList ? [] : table.taskList), ...mcpActions];
  const denied = [...table.deny, ...(taskList ? table.taskList : [])];
  return [
    ...allowOnly(
      'tool.use',
      allowed.map((action) => action + ':*'),
    ),
    ...denied.map((action) => ({ action: 'tool.use', resource: action + ':*', effect: 'deny' })),
    ...invokeOnlySkills.map((id) => ({ action: 'tool.use', resource: 'skill:' + id, effect: 'deny' })),
    { action: 'experimental.permission.save', resource: '*', effect: 'deny' },
    ...allowOnly('websearch.use', [table.websearch]),
  ];
}

function openCode2PermissionTable() {
  return permissionTable.parse(
    JSON.parse(fs.readFileSync(path.join(agentRunnerSourcePath(), 'providers', 'opencode2-permissions.json'), 'utf8')),
  );
}

/** A literal endpoint: OpenCode expands `${VAR}` in a provider URL at request time, and managed admission takes none. */
function registryEndpoint(
  declared: OpenCodeModelTable['providers'][string],
  scoped: (name: string) => string | undefined,
) {
  const { region } = declared;
  if (!region) return declared.baseURL;
  const value = scoped(region.env)?.trim() || region.default;
  if (!new RegExp(region.pattern).test(value))
    throw new Error(`${region.env} "${value}" is not an AWS region name (e.g. us-east-1)`);
  return declared.baseURL.replace('{region}', value);
}

const CATALOG_FILE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'container',
  'opencode2-models.json.gz',
);
type CatalogApi = { sdk?: { aisdk?: string; opencodeai?: string } };
type CatalogModel = { type?: string; recommended_api?: string; api?: Record<string, CatalogApi> };
let catalogRoutes: { native: Set<string>; routed: Map<string, string[]> } | undefined;

function readCatalogRoutes() {
  const catalog = JSON.parse(gunzipSync(fs.readFileSync(CATALOG_FILE)).toString('utf8')) as Record<
    string,
    { models: Record<string, CatalogModel> }
  >;
  const native = new Set<string>();
  const routed = new Map<string, string[]>();
  for (const [provider, { models }] of Object.entries(catalog)) {
    const packages = new Set<string>();
    for (const model of Object.values(models)) {
      const apis = Object.entries(model.api ?? {}).filter(([, { sdk }]) => sdk?.opencodeai || sdk?.aisdk);
      for (const [, { sdk }] of apis) if (sdk!.aisdk && sdk!.opencodeai) native.add(sdk!.aisdk);
      if (model.type !== 'chat') continue;
      const [, route] = apis.find(([name]) => name === model.recommended_api) ?? apis[0] ?? [];
      if (route) packages.add(route.sdk!.opencodeai ?? route.sdk!.aisdk!);
    }
    routed.set(provider, [...packages]);
  }
  return { native, routed };
}

/**
 * The package OpenCode 2.5.1 would install from npm to load a provider's chat models, judged from the catalog the image
 * pins. A model routes through its recommended API, else its first with a package. An `@opencode/ai` entrypoint ships
 * in the binary, and so does an AI SDK package the catalog maps to one; any other is installed into the writable cache.
 */
export function openCode2InstallPackage(provider: string, declared?: string): string | undefined {
  catalogRoutes ??= readCatalogRoutes();
  const { native, routed } = catalogRoutes;
  const packages = declared === undefined ? (routed.get(provider) ?? []) : [declared];
  return packages.find((name) => !name.startsWith('@opencode/ai/') && !native.has(name));
}

function splitSlug(slug: string): [string, string] {
  const slash = slug.indexOf('/');
  return [slug.slice(0, slash), slug.slice(slash + 1)];
}

function positiveInteger(name: string, raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  if (/^\d+$/.test(raw.trim()) && Number(raw) > 0) return Number(raw);
  log.warn('Ignoring an invalid OpenCode model declaration', { name, value: raw });
  return undefined;
}

export function openCode2Routing(
  model: string,
  scoped: (name: string) => string | undefined,
  deniedModels: readonly DeniedModel[] = [],
  { table = openCodeModelTable(), group = model }: { table?: OpenCodeModelTable; group?: string } = {},
) {
  const [owner, id] = splitSlug(model);
  const [groupOwner, groupId] = splitSlug(group);
  // OpenAI-family plugins default to a WebSocket transport, which the runner's `http.request` gateway check never sees.
  const key = { apiKey: OPENCODE_GATEWAY_API_KEY, transport: 'http' };
  const reasoning = { supported: true, effort: [...vocabFor('opencode2').validEfforts] };
  type ModelEntry = {
    limit?: { context?: number; output?: number };
    capabilities?: Record<string, unknown>;
    disabled?: boolean;
  };
  const providers: Record<
    string,
    { name?: string; package?: string; settings: object; models?: Record<string, ModelEntry> }
  > = {
    [DEFAULT_OPENCODE_PROVIDER]: { settings: key },
    [owner]: { settings: key },
  };
  for (const [provider, declared] of Object.entries(table.providers)) {
    let baseURL: string;
    try {
      baseURL = registryEndpoint(declared, scoped);
    } catch (error) {
      if (provider === owner) throw error;
      log.error('OpenCode 2 registry provider left unconfigured', { provider, err: (error as Error).message });
      continue;
    }
    const models: Record<string, ModelEntry> = Object.fromEntries(
      Object.entries(declared.models).map(([name, entry]) => [
        name,
        { limit: { ...entry.limit }, capabilities: { reasoning } },
      ]),
    );
    // OpenCode's catalog has no registry models, so one the table does not list runs only if declared.
    if (provider === owner) models[id] ??= { capabilities: { reasoning } };
    if (provider === groupOwner) models[groupId] ??= { capabilities: { reasoning } };
    providers[provider] = {
      name: declared.name,
      package: declared.package,
      settings: { ...key, baseURL },
      models,
    };
  }
  for (const provider of Object.keys(providers)) {
    const install = openCode2InstallPackage(provider, table.providers[provider]?.package);
    if (!install) continue;
    log.error('OpenCode 2 withholds a provider whose package it would install from npm', {
      provider,
      package: install,
    });
    delete providers[provider];
  }
  const limit = {
    context: positiveInteger('OPENCODE_MODEL_CONTEXT_LIMIT', scoped('OPENCODE_MODEL_CONTEXT_LIMIT')),
    output: positiveInteger('OPENCODE_MODEL_OUTPUT_LIMIT', scoped('OPENCODE_MODEL_OUTPUT_LIMIT')),
  };
  const input = (scoped('OPENCODE_MODEL_INPUT_MODALITIES') ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(
      (entry, index, all) => entry !== 'text' && table.inputModalities.includes(entry) && all.indexOf(entry) === index,
    );
  if ((limit.context || limit.output || input.length) && providers[groupOwner]) {
    const target = (providers[groupOwner].models ??= {});
    const entry = (target[groupId] ??= {});
    const declared = Object.fromEntries(Object.entries(limit).filter(([, value]) => value !== undefined));
    if (Object.keys(declared).length) entry.limit = { ...entry.limit, ...declared };
    if (input.length) entry.capabilities = { ...entry.capabilities, input: ['text', ...input] };
  }
  // OpenCode picks subagent and title models without the runner. A catalog id the host cannot see is disabled as the
  // deny row spells it; the runner's request hook refuses any other spelling.
  const denied = deniedModels.filter((row) => row.provider === modelVocabularyProvider('opencode2'));
  const routed = canonicalModelId('opencode', model);
  for (const [provider, target] of Object.entries(providers)) {
    const known = Object.keys(target.models ?? {});
    const matches = (row: DeniedModel, name: string) => Boolean(findDenial([row], 'opencode2', `${provider}/${name}`));
    const unseen = denied
      .filter((row) => row.slug.startsWith(`${provider}/`) && !known.some((name) => matches(row, name)))
      .map((row) => row.slug.slice(provider.length + 1));
    for (const name of [...known.filter((name) => denied.some((row) => matches(row, name))), ...unseen]) {
      if (canonicalModelId('opencode', `${provider}/${name}`) === routed) continue;
      const models = (target.models ??= {});
      models[name] = { ...models[name], disabled: true };
    }
  }
  return {
    model,
    providers,
    policies: [
      ...allowOnly('provider.use', Object.keys(providers)),
      // A sign-in stored in OpenCode's state makes it load a config document from the server the sign-in names, the
      // Console's for `opencode` or a well-known source's origin, so `opencode` stays withheld and Zen with it.
      ...allowOnly('integration.use', [
        ...Object.keys(providers).filter((id) => id !== 'opencode'),
        openCode2PermissionTable().websearch,
      ]),
    ],
  };
}

const SELECTION_ENV = { model: 'NANOCLAW_OPENCODE2_MODEL', effort: 'NANOCLAW_OPENCODE2_EFFORT' } as const;

export function openCode2GroupDefaults(
  config: Pick<ContainerConfig, 'model' | 'effort' | 'defaultModel' | 'defaultEffort' | 'providerConfig'>,
  deniedModels: readonly DeniedModel[],
) {
  const model =
    [config.providerConfig?.model, config.model, config.defaultModel]
      .map((value) => (typeof value === 'string' && value.trim() ? resolveOpenCodeModelAlias(value.trim()) : undefined))
      .find((value) => value && isOpenCodeModelSlug(value) && !findDenial(deniedModels, 'opencode2', value)) ??
    DEFAULT_OPENCODE_MODEL;
  const layers = [
    ['providerConfig.reasoning_effort', config.providerConfig?.reasoning_effort],
    ['effort', config.effort],
    ['defaultEffort', config.defaultEffort],
  ] as const;
  for (const [layer, value] of layers) {
    if (typeof value !== 'string' || value.trim() === '') continue;
    const effort = storedOpenCodeEffort(value);
    if (effort) return { model, effort };
    log.warn('Skipping an OpenCode 2 effort the vocabulary does not hold', { layer, value });
  }
  return { model, effort: DEFAULT_OPENCODE_EFFORT };
}

export function openCode2Layout() {
  return JSON.parse(
    fs.readFileSync(path.join(agentRunnerSourcePath(), 'providers', 'opencode2-layout.json'), 'utf8'),
  ) as Record<string, string>;
}

function stageManagedConfig(sessionDir: string, prepareState: (state: string) => void = () => {}) {
  const layout = openCode2Layout();
  const { state, replaceConfig } = openCodeDirectories(sessionDir);
  prepareState(state);
  const config = replaceConfig();
  fs.mkdirSync(path.join(config, 'xdg', 'opencode'), { recursive: true });
  const mount: VolumeMount = {
    hostPath: config,
    containerPath: layout.managed,
    readonly: true,
    hostProtectedReadonly: true,
  };
  return { layout, state, config, mount };
}

function prepareOpenCode2(sessionDir: string) {
  const { layout, state, config, mount } = stageManagedConfig(sessionDir, (root) => {
    for (const name of ['data', 'state', 'cache', 'tmp']) {
      const dir = ensureOpenCodeDirectory(path.join(root, name));
      ensureOpenCodeDirectory(path.join(dir, 'opencode'));
    }
  });
  const mounts: VolumeMount[] = [{ hostPath: state, containerPath: layout.state, readonly: false }, mount];
  return { layout, config, mounts };
}

export const openCode2SkipReasons = {
  approval: 'Missing or mismatched server approval',
  npx: `npx requires a packaged executable under ${CONTAINER_PLUGINS_DIR}`,
  uvx: `uvx requires a packaged executable under ${CONTAINER_PLUGINS_DIR}`,
  unpackaged: `Expected an absolute executable under ${CONTAINER_PLUGINS_DIR} without .. segments`,
  package: 'Missing or mismatched package approval',
  invalid: 'Invalid server definition or tool grant',
} as const;

/**
 * The external servers OpenCode 2 admits under `grants`, and each one it skips with the reason the host logs as
 * "Skipping OpenCode 2 MCP server".
 */
export function admitOpenCode2Servers(
  definitions: Record<string, McpServerConfig>,
  grants: Record<string, unknown>,
  snapshot: ReturnType<typeof packageSnapshots>,
  managed: string,
) {
  const tools: Record<string, readonly string[]> = {};
  const servers: Record<string, NonNullable<ReturnType<typeof nativeServer>>> = {};
  const skipped: { server: string; reason: (typeof openCode2SkipReasons)[keyof typeof openCode2SkipReasons] }[] = [];
  for (const [name, grant] of Object.entries(grants)) {
    try {
      validateMcpServerName(name);
      if (RETIRED_MCP_SERVER_NAMES.has(name)) throw new Error('Retired MCP server');
      const entry = openCode2Approval.safeParse(grant);
      if (
        !entry.success ||
        !Object.hasOwn(definitions, name) ||
        entry.data.sha256 !== openCode2ServerDigest(definitions[name])
      ) {
        skipped.push({ server: name, reason: openCode2SkipReasons.approval });
        continue;
      }
      const definition = definitions[name];
      const launcher = 'command' in definition && path.posix.basename(definition.command);
      if (launcher === 'npx' || launcher === 'uvx') {
        skipped.push({ server: name, reason: openCode2SkipReasons[launcher] });
        continue;
      }
      const server = nativeServer(definition, entry.data.packageSha256, snapshot, managed);
      if (!server) {
        skipped.push({ server: name, reason: openCode2SkipReasons.unpackaged });
        continue;
      }
      // OpenCode expands these tokens before parsing the managed document.
      if (/\{(?:file|env):/.test(JSON.stringify(server)))
        throw new Error('OpenCode config substitutions are forbidden in managed admission');
      tools[name] = entry.data.tools;
      servers[name] = server;
    } catch (error) {
      skipped.push({
        server: name,
        reason: error instanceof PackageApprovalError ? openCode2SkipReasons.package : openCode2SkipReasons.invalid,
      });
    }
  }
  return { tools, servers, skipped };
}

function managedPlugins(layout: Record<string, string>, commentRule: boolean) {
  return [
    path.posix.join(layout.providers, layout.runner),
    ...(commentRule ? [path.posix.join(layout.bootstrap, layout.comment)] : []),
    path.posix.join(layout.bootstrap, layout.guard),
  ];
}

function writeManagedPolicy(
  config: string,
  plugins: readonly string[],
  servers: Record<string, object>,
  tools: Record<string, readonly string[]>,
  routing: ReturnType<typeof openCode2Routing>,
  invokeOnlySkills: readonly string[] = [],
) {
  const policy =
    JSON.stringify({
      policies: [
        ...allowOnly('mcp.use', Object.keys(servers)),
        ...allowOnly('plugin.use', [...plugins]),
        ...routing.policies,
        ...openCode2ToolPolicies(
          TASK_LIST_ENABLED,
          Object.entries(tools).flatMap(([server, names]) => names.map((tool) => openCode2McpAction(server, tool))),
          invokeOnlySkills,
        ),
      ],
      plugins,
      model: routing.model,
      providers: routing.providers,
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

/**
 * Adds the headless policy to another provider's contribution. A wiki actor's restricted runtime admits nothing its
 * provider did not contribute, so it gets none. A group never needs the policy unless an agent calls
 * `opencode2-headless`, so a failure to stage it never stops the spawn: the container gets no policy, and the launcher
 * refuses for want of one.
 */
export function withOpenCode2Headless(
  provider: string,
  contribution: ProviderContainerContribution,
  ctx: Parameters<typeof stageOpenCode2Headless>[1],
  spawn: { excludePlugins: readonly string[]; wikiActor: boolean },
): ProviderContainerContribution {
  if (spawn.wikiActor) return contribution;
  let headless: ReturnType<typeof stageOpenCode2Headless>;
  try {
    headless = stageOpenCode2Headless(provider, ctx, spawn.excludePlugins);
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: the container gets no policy and the launcher refuses for want of one
  } catch (err) {
    log.error('OpenCode 2 headless policy omitted from container (staging failed)', { provider, err });
    return contribution;
  }
  if (!headless.mounts.length) return contribution;
  return {
    ...contribution,
    mounts: [...(contribution.mounts ?? []), ...headless.mounts],
    env: { ...contribution.env, ...headless.env },
  };
}

/**
 * The policy `opencode2-headless` runs under in another provider's container: the runner's, for the fleet default
 * model, with no MCP server. A group without the workflow guard gets none.
 */
export function stageOpenCode2Headless(
  provider: string,
  ctx: Pick<ProviderContainerContext, 'sessionDir' | 'hostEnv' | 'agentGroupFolder' | 'deniedModels'>,
  excludePlugins: readonly string[],
): { mounts: VolumeMount[]; env: Record<string, string> } {
  const excluded = splitExcludedPlugins(excludePlugins);
  if (provider === 'opencode2' || withholdsWorkflowGuard(excluded)) return { mounts: [], env: {} };
  const scoped = (name: string) => resolveScopedOpenCodeEnv(ctx.hostEnv, name, ctx.agentGroupFolder);
  const routing = openCode2Routing(DEFAULT_OPENCODE_MODEL, scoped, ctx.deniedModels);
  const { layout, config, mount } = stageManagedConfig(ctx.sessionDir);
  const plugins = managedPlugins(layout, !isExcludedPluginPath('bootstrap/plugins/comment-rule', excluded));
  return { mounts: [mount], env: writeManagedPolicy(config, plugins, {}, {}, routing) };
}

const exactTools = z
  .array(z.string().regex(/^[a-zA-Z0-9_.-]+$/))
  .refine((names) => new Set(names).size === names.length);

function renderOpenCode2(
  { layout, config }: ReturnType<typeof prepareOpenCode2>,
  definitions: Record<string, McpServerConfig>,
  packageSource: string,
  commentRule: boolean,
  policyGrants: z.infer<typeof openCode2GroupPolicy>,
  env: Readonly<Record<string, string>>,
  routing: ReturnType<typeof openCode2Routing>,
  invokeOnlySkills: readonly string[],
) {
  const snapshot = packageSnapshots(packageSource, config);
  const plugins = managedPlugins(layout, commentRule);
  const tools: Record<string, readonly string[]> = {};
  const servers: Record<string, NonNullable<ReturnType<typeof nativeServer>>> = {};
  const environment = builtInNanoclawMcpEnv(env);
  delete environment.NANOCLAW_MCP_SERVERS;
  delete environment.NANOCLAW_OPENCODE2_MCP_GRANTS;
  if (/\{(?:file|env):/.test(JSON.stringify(environment))) throw new Error('Unsafe built-in MCP environment');
  servers.nanoclaw = {
    type: 'local',
    command: [RUNNER_BUN, path.posix.join(RUNNER_SOURCE, 'mcp-tools', 'index.ts')],
    cwd: RUNNER_APP,
    environment,
    codemode: false,
    timeout: { startup: 610000, catalog: 610000, execution: 610000 },
  };
  tools.nanoclaw = policyGrants.nanoclaw;
  const admitted = admitOpenCode2Servers(definitions, policyGrants.servers, snapshot, layout.managed);
  for (const skip of admitted.skipped) log.warn('Skipping OpenCode 2 MCP server', skip);
  Object.assign(tools, admitted.tools);
  Object.assign(servers, admitted.servers);
  return writeManagedPolicy(config, plugins, servers, tools, routing, invokeOnlySkills);
}

const PLUGIN_SKILLS_ROOT = '/workspace/plugins';
const BUNDLED_SKILLS_ROOT = '/home/node/.claude/skills';
const SHARED_SKILLS_ROOT = '/app/skills';

/**
 * The invoke-only skills the container's `~/.agents/skills` mirror holds, by the ID OpenCode 2 gives each (its mirror
 * directory name): the plugins mounted under `/workspace/plugins`, walked as the runner walks them for `opencode2`,
 * then the group's bundled skills, which are links into the shared store's mount or the group's own directories.
 * OpenCode 2 hides such a skill from its list but its skill tool still loads one the model names, so the managed policy
 * denies that tool each of them.
 */
function openCode2InvokeOnlySkills(mounts: readonly VolumeMount[], excluded: ExcludedPlugins): string[] {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode2-skill-roots-'));
  try {
    for (const mount of mounts) {
      if (path.posix.dirname(mount.containerPath) !== PLUGIN_SKILLS_ROOT) continue;
      const link = path.join(root, path.posix.basename(mount.containerPath));
      if (!fs.existsSync(link)) fs.symlinkSync(mount.hostPath, link);
    }
    const ids = discoverPortableSkills(root, {
      runtime: 'opencode',
      delivery: { nativePluginLoading: false, mirrorIsSoleDelivery: true },
      excludePlugins: excluded,
    })
      .filter((skill) => isModelInvocationDisabled(skill.skillDir))
      .map((skill) => skill.name);
    const bundled = mounts.find((mount) => mount.containerPath === BUNDLED_SKILLS_ROOT)?.hostPath;
    const shared = mounts.find((mount) => mount.containerPath === SHARED_SKILLS_ROOT)?.hostPath;
    let entries: string[] = [];
    try {
      entries = bundled ? fs.readdirSync(bundled) : [];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    for (const entry of entries) {
      const own = path.join(bundled!, entry);
      const link = fs.lstatSync(own).isSymbolicLink() ? fs.readlinkSync(own) : '';
      const linked = shared !== undefined && link.startsWith(`${SHARED_SKILLS_ROOT}/`);
      const dir = linked ? path.join(shared, path.posix.relative(SHARED_SKILLS_ROOT, link)) : own;
      if (isModelInvocationDisabled(dir)) ids.push(entry);
    }
    return [...new Set(ids)].sort();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** The approval digest of one server in the final validated host map. */
export function openCode2ServerDigest(server: McpServerConfig) {
  return createHash('sha256').update(JSON.stringify(server)).digest('hex');
}

export const openCode2GroupPolicy = z.strictObject({
  nanoclaw: exactTools,
  servers: z.record(z.string(), z.unknown()),
});
const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const openCode2Approval = z.strictObject({
  sha256: digest,
  packageSha256: digest.optional(),
  tools: exactTools,
});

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

registerProviderContainerConfig(
  'opencode2',
  (ctx) => {
    const raw = ctx.hostEnv.NANOCLAW_OPENCODE2_MCP_GRANTS;
    let groups: unknown;
    try {
      groups = raw ? JSON.parse(raw) : {};
    } catch (error) {
      throw new Error('Invalid OpenCode 2 MCP approval document', { cause: error });
    }
    if (!groups || typeof groups !== 'object' || Array.isArray(groups) || !Object.hasOwn(groups, ctx.agentGroupId))
      throw new Error('Missing OpenCode 2 MCP approval for this group');
    const policy = openCode2GroupPolicy.safeParse((groups as Record<string, unknown>)[ctx.agentGroupId]);
    if (!policy.success) throw new Error('Invalid OpenCode 2 MCP approval for this group');
    const defaults = openCode2GroupDefaults(readContainerConfig(path.basename(ctx.groupDir)), ctx.deniedModels);
    const scoped = (name: string) => resolveScopedOpenCodeEnv(ctx.hostEnv, name, ctx.agentGroupFolder);
    const modalities = scoped('OPENCODE_MODEL_INPUT_MODALITIES');
    const staged = prepareOpenCode2(ctx.sessionDir);
    const { layout, mounts } = staged;
    return {
      mounts,
      ...(modalities?.trim()
        ? {
            env: {
              NANOCLAW_OPENCODE2_MODEL_INPUT_MODALITIES: modalities,
              NANOCLAW_OPENCODE2_DECLARED_MODEL: defaults.model,
            },
          }
        : {}),
      renderMcpServers(servers, env, spawn) {
        if (!spawn) throw new Error('Missing OpenCode 2 spawn context');
        const excluded = splitExcludedPlugins(spawn.excludePlugins, packedPlugins());
        if (withholdsWorkflowGuard(excluded)) throw new Error('OpenCode 2 requires the workflow guard');
        requireReadonly(spawn.mounts, layout.managed, staged.config);
        requireReadonly(spawn.mounts, RUNNER_SOURCE, agentRunnerSourcePath());
        const bootstrap = spawn.mounts.find((mount) => mount.containerPath === layout.bootstrap)?.hostPath;
        const published = bootstrap !== undefined && isPublishedBootstrapSnapshot(bootstrap);
        requireReadonly(spawn.mounts, layout.bootstrap, published ? bootstrap : 'a published bootstrap guard snapshot');
        const packageSource = path.join(ctx.groupDir, 'plugins');
        requireReadonly(spawn.mounts, CONTAINER_PLUGINS_DIR, packageSource);
        const commentRule = !isExcludedPluginPath('bootstrap/plugins/comment-rule', excluded);
        const selection: Record<string, string> = {};
        if (!env[SELECTION_ENV.model]) selection[SELECTION_ENV.model] = defaults.model;
        if (!env[SELECTION_ENV.effort]) selection[SELECTION_ENV.effort] = defaults.effort;
        const model = resolveOpenCodeModelAlias(env[SELECTION_ENV.model] || defaults.model);
        const routing = openCode2Routing(model, scoped, ctx.deniedModels, { group: defaults.model });
        Object.assign(
          spawn.renderedEnv,
          selection,
          renderOpenCode2(
            staged,
            servers,
            packageSource,
            commentRule,
            policy.data,
            env,
            routing,
            openCode2InvokeOnlySkills(spawn.mounts, excluded),
          ),
        );
      },
    };
  },
  { channelDefaultEnv: SELECTION_ENV },
);
