import type { AgentRuntime } from '../plugin-skill-discovery.js';
import { OPENCODE_MODEL_SLUG_RE } from './model-vocabulary.js';

export interface ProviderRuntimeContract {
  /** Host channel defaults the provider reads as sticky `providerConfig` values at startup, by env var name. */
  channelDefaults: { modelEnv: string; effortEnv: string; effortKey: 'effort' | 'reasoning_effort' } | null;
  /** Its stored continuation is the id of a Claude transcript on disk, the file `/upload-trace` sends. */
  claudeTranscript: boolean;
  /** Honours the per-turn `fast` toggle; elsewhere a sticky fast value is preserved but never applied. */
  turnSpeedTier: boolean;
  /** Runs Codex as the primary agent (persistent, session-local `~/.codex`) or as a peer (synthesized home). */
  codexHome: 'primary' | 'peer';
  skills: {
    /** Selects the skills mirror's sub-plugin deny list. */
    runtime: AgentRuntime;
    /** Loads plugin skills natively, so the skills mirror must not list them a second time. */
    nativePluginLoading: boolean;
    /** The mirror is the only skill delivery, so it also carries `user-invocable:false` helper skills. */
    mirrorIsSoleDelivery: boolean;
  };
  /** Rejects a malformed `change_model` slug before it persists; null where the provider has no slug form. */
  modelSlugPattern: RegExp | null;
}

const PROVIDER_CONTRACTS: ReadonlyMap<string, ProviderRuntimeContract> = new Map(
  Object.entries({
    claude: {
      channelDefaults: null,
      claudeTranscript: true,
      turnSpeedTier: false,
      codexHome: 'peer',
      skills: { runtime: 'claude', nativePluginLoading: false, mirrorIsSoleDelivery: false },
      modelSlugPattern: null,
    },
    codex: {
      channelDefaults: {
        modelEnv: 'NANOCLAW_CODEX_MODEL_OVERRIDE',
        effortEnv: 'NANOCLAW_CODEX_EFFORT_OVERRIDE',
        effortKey: 'reasoning_effort',
      },
      claudeTranscript: false,
      turnSpeedTier: true,
      codexHome: 'primary',
      skills: { runtime: 'codex', nativePluginLoading: true, mirrorIsSoleDelivery: false },
      modelSlugPattern: null,
    },
    opencode2: {
      channelDefaults: null,
      claudeTranscript: false,
      turnSpeedTier: false,
      codexHome: 'peer',
      skills: { runtime: 'opencode', nativePluginLoading: false, mirrorIsSoleDelivery: true },
      modelSlugPattern: OPENCODE_MODEL_SLUG_RE,
    },
    agy: {
      channelDefaults: {
        modelEnv: 'NANOCLAW_AGY_MODEL_OVERRIDE',
        effortEnv: 'NANOCLAW_AGY_EFFORT_OVERRIDE',
        effortKey: 'effort',
      },
      claudeTranscript: false,
      turnSpeedTier: false,
      codexHome: 'peer',
      // The host renders agy's skills into ~/.gemini/config/skills; agy loads no plugin skills itself.
      skills: { runtime: 'agy', nativePluginLoading: false, mirrorIsSoleDelivery: true },
      modelSlugPattern: null,
    },
    mock: {
      channelDefaults: null,
      claudeTranscript: false,
      turnSpeedTier: false,
      codexHome: 'peer',
      skills: { runtime: 'claude', nativePluginLoading: false, mirrorIsSoleDelivery: false },
      modelSlugPattern: null,
    },
  } satisfies Record<string, ProviderRuntimeContract>),
);

/** OpenCode 1.x is gone: whatever still names it is refused, never run on something else. */
export function removedProviderRefusal(provider: string | null | undefined): string | null {
  if (provider?.trim().toLowerCase() !== 'opencode') return null;
  return "Provider 'opencode' (OpenCode 1.x) was removed; use 'opencode2'.";
}

/** Names are matched the way the provider factory matches them: case-insensitively. */
export function providerContract(name: string): ProviderRuntimeContract {
  const contract = PROVIDER_CONTRACTS.get(name.toLowerCase());
  if (!contract)
    throw new Error(
      removedProviderRefusal(name) ??
        `No provider contract for: ${name}. Declared: ${[...PROVIDER_CONTRACTS.keys()].join(', ')}`,
    );
  return contract;
}

export function declaredContractNames(): string[] {
  return [...PROVIDER_CONTRACTS.keys()];
}
