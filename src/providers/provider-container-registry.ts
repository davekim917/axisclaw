/**
 * Host-side provider container-config registry.
 *
 * Providers that need per-spawn host-side setup (extra volume mounts, env var
 * passthrough, per-session directories) register a function here. The
 * container-runner resolves the session's effective provider name, looks up
 * the registered config fn, and merges the returned mounts/env into the spawn
 * args.
 *
 * Providers without host-side needs (e.g. `claude`) don't appear in
 * this registry at all — the lookup returns `undefined` and the spawn path
 * proceeds with only the default mounts and env.
 *
 * Skills add a new provider's host config by creating `src/providers/<name>.ts`
 * with a top-level `registerProviderContainerConfig(...)` call, then appending
 * `import './<name>.js';` to `src/providers/index.ts` (the barrel).
 */

import type { McpServerConfig } from '../container-config.js';
import type { DeniedModel } from '../db/denied-models.js';

export interface VolumeMount {
  hostPath: string;
  containerPath: string;
  readonly: boolean;
  /**
   * Spawn re-validates hostPath against these roots just before emitting docker args, closing the gap after
   * buildMounts' realpath check.
   */
  overlayAllowedRoots?: string[];
  /** Revalidated just before Docker receives the pathname: source archives can change while other mounts assemble. */
  workgroupReadAccess?: true;
  /** Host-owned read-only mount whose host source must never be exposed read-write through any overlapping mount. */
  hostProtectedReadonly?: true;
  /** Docker must refuse the spawn if the source is gone, rather than create an empty directory in its place. */
  mustExist?: true;
  /** The base image ID this mount's contents were validated on; a base-image spawn runs exactly that image. */
  validatedImage?: string;
}

export interface ProviderContainerContext {
  /** Per-session host directory: `<DATA_DIR>/v2-sessions/<session_id>`. */
  sessionDir: string;
  /** Agent group ID, for any per-group logic. */
  agentGroupId: string;
  /** Agent group folder, for host-side identity-bound paths. */
  agentGroupFolder?: string;
  /**
   * Per-group host directory: `<GROUPS_DIR>/<folder>` (mounted RW at
   * `/workspace/agent`). Exists by the time the config fn runs — group
   * filesystem init happens first. Surfaces-providing providers compose
   * their project doc and skill links here.
   */
  groupDir: string;
  /**
   * Skill names selected by the group's container config, with `'all'`
   * already resolved against `container/skills/`. Surfaces-providing
   * providers use this to sync their own skill-discovery links.
   */
  selectedSkills: string[];
  /** `process.env` at spawn time — pull passthrough values from here. */
  hostEnv: NodeJS.ProcessEnv;
  /** The spawn's one deny-list snapshot; a contribution that picks a model screens it against these rows. */
  deniedModels: readonly DeniedModel[];
  /** The spawn's workgroup key, the one the plugin mount checks plugin scopes against. */
  workgroupId: string;
  /** The group's workgroup plugin opt-outs; a consumer of `excludePlugins` unions them with the group's own. */
  workgroupExcludePlugins: readonly string[];
  /** True when this spawn runs on a fallback provider rather than the group's primary. */
  providerFallbackApplied?: boolean;
}

/** How a provider that truncates each instruction file, and runs no plugin hooks, takes the composed AGENTS.md. */
export interface ProviderInstructionLayout {
  /** Compose refuses the spawn when the stack does not fit in the workspace AGENTS.md plus one overflow file. */
  maxBytesPerFile: number;
  /** Host path of the second auto-loaded file; written empty when the stack fits in one. */
  overflowPath: string;
  /** Composes plugins' always-on rulesets as text, since no plugin SessionStart hook will deliver them. */
  composesPluginRulesets: boolean;
}

export interface ProviderContainerContribution {
  /** Extra volume mounts (merged with the default session/group/agent-runner mounts). */
  mounts?: VolumeMount[];
  /** Extra env vars to pass to the container (`-e KEY=VALUE`). */
  env?: Record<string, string>;
  instructions?: ProviderInstructionLayout;
  /**
   * Called with the spawn's final MCP server map (the same one the runner receives) for a provider whose MCP config
   * the host writes, because a container-writable config would let a stdio entry run a command no tool guard sees.
   */
  renderMcpServers?: (
    servers: Record<string, McpServerConfig>,
    containerEnv: Readonly<Record<string, string>>,
    spawn?: {
      mounts: readonly VolumeMount[];
      excludePlugins: readonly string[];
      renderedEnv: Record<string, string>;
    },
  ) => void;
}

/**
 * Static capabilities a provider declares at registration time — knowable
 * without a spawn context, so any host path (group init, spawn, creation
 * flows) can consult them by name.
 */
export interface ProviderHostCapabilities {
  /**
   * Optional. When true, this provider owns its agent-facing surfaces — the
   * composed project doc, skill-discovery links, and provider state dir —
   * and the host must NOT compose or mount the default ones (composed
   * CLAUDE.md, `/home/node/.claude`, project document). The provider's
   * config fn does its own composing and returns its own mounts. Default
   * off — providers that omit this get the default surfaces, which is
   * today's behavior.
   */
  readonly providesAgentSurfaces?: boolean;
  /** Env var names for forwarding per-channel/group model and effort defaults into the container. */
  readonly channelDefaultEnv?: { readonly model: string; readonly effort: string };
}

export type ProviderContainerConfigFn = (
  ctx: ProviderContainerContext,
) => ProviderContainerContribution | Promise<ProviderContainerContribution>;

interface RegistryEntry {
  fn: ProviderContainerConfigFn;
  capabilities: ProviderHostCapabilities;
}

const registry = new Map<string, RegistryEntry>();

export function registerProviderContainerConfig(
  // `string`, not `Provider`, so skill-installed providers can register without extending the shared type.
  name: string,
  fn: ProviderContainerConfigFn,
  capabilities: ProviderHostCapabilities = {},
): void {
  if (registry.has(name)) {
    throw new Error(`Provider container config already registered: ${name}`);
  }
  registry.set(name, { fn, capabilities });
}

export function getProviderContainerConfig(name: string): ProviderContainerConfigFn | undefined {
  return registry.get(name)?.fn;
}

/**
 * Capability lookup by provider name. Unregistered providers (including the
 * baked-in default) report no capabilities — the host applies its default
 * surfaces, exactly as before this seam existed.
 */
export function providerProvidesAgentSurfaces(name: string | null | undefined): boolean {
  if (!name) return false;
  return registry.get(name)?.capabilities.providesAgentSurfaces === true;
}

export function providerChannelDefaultEnv(
  name: string | null | undefined,
): { readonly model: string; readonly effort: string } | undefined {
  if (!name) return undefined;
  return registry.get(name)?.capabilities.channelDefaultEnv;
}

/**
 * Whether the provider's runner holds the session's busy flag while background commands or sub-agents outlive the
 * turn. The built-in Claude provider registers no config, so it is named here; null is a container whose provider this
 * host does not know.
 */
export function providerReportsBackgroundWork(name: string | null): boolean {
  return name === 'claude';
}

export function listProviderContainerConfigNames(): string[] {
  return [...registry.keys()];
}
