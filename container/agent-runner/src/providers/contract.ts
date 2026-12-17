import { OPENCODE_MODEL_SLUG_RE } from './model-vocabulary.js';

export interface ProviderRuntimeContract {
  /** Host channel defaults the provider reads as sticky `providerConfig` values at startup, by env var name. */
  channelDefaults: { modelEnv: string; effortEnv: string; effortKey: 'effort' | 'reasoning_effort' } | null;
  /** Honours the per-turn `fast` toggle; elsewhere a sticky fast value is preserved but never applied. */
  turnSpeedTier: boolean;
  /** Runs Codex as the primary agent (persistent, session-local `~/.codex`) or as a peer (synthesized home). */
  codexHome: 'primary' | 'peer';
  skills: {
    /** Loads plugin skills natively, so the skills mirror must not list them a second time. */
    nativePluginLoading: boolean;
    /** The mirror is the only skill delivery, so it also carries `user-invocable:false` helper skills. */
    mirrorIsSoleDelivery: boolean;
    /** The runtime starts a skill on its own even when it sets `disable-model-invocation: true`, so the mirror leaves those invoke-only skills out. */
    ignoresModelInvocationFlag: boolean;
  };
  /** `list_models` inventories this provider's slugs. */
  modelListing: boolean;
  /** Rejects a malformed `change_model` slug before it persists; null where the provider has no slug form. */
  modelSlugPattern: RegExp | null;
}

const PROVIDER_CONTRACTS: ReadonlyMap<string, ProviderRuntimeContract> = new Map(
  Object.entries({
    claude: {
      channelDefaults: null,
      turnSpeedTier: false,
      codexHome: 'peer',
      skills: { nativePluginLoading: false, mirrorIsSoleDelivery: false, ignoresModelInvocationFlag: false },
      modelListing: false,
      modelSlugPattern: null,
    },
    codex: {
      channelDefaults: {
        modelEnv: 'NANOCLAW_CODEX_MODEL_OVERRIDE',
        effortEnv: 'NANOCLAW_CODEX_EFFORT_OVERRIDE',
        effortKey: 'reasoning_effort',
      },
      turnSpeedTier: true,
      codexHome: 'primary',
      skills: { nativePluginLoading: true, mirrorIsSoleDelivery: false, ignoresModelInvocationFlag: false },
      modelListing: false,
      modelSlugPattern: null,
    },
    opencode: {
      channelDefaults: null,
      turnSpeedTier: false,
      codexHome: 'peer',
      skills: { nativePluginLoading: false, mirrorIsSoleDelivery: true, ignoresModelInvocationFlag: true },
      modelListing: true,
      modelSlugPattern: OPENCODE_MODEL_SLUG_RE,
    },
    opencode2: {
      channelDefaults: null,
      turnSpeedTier: false,
      codexHome: 'peer',
      skills: { nativePluginLoading: false, mirrorIsSoleDelivery: true, ignoresModelInvocationFlag: false },
      modelListing: false,
      modelSlugPattern: OPENCODE_MODEL_SLUG_RE,
    },
    agy: {
      channelDefaults: {
        modelEnv: 'NANOCLAW_AGY_MODEL_OVERRIDE',
        effortEnv: 'NANOCLAW_AGY_EFFORT_OVERRIDE',
        effortKey: 'effort',
      },
      turnSpeedTier: false,
      codexHome: 'peer',
      // The host renders agy's skills into ~/.gemini/config/skills; agy loads no plugin skills itself.
      skills: { nativePluginLoading: false, mirrorIsSoleDelivery: true, ignoresModelInvocationFlag: false },
      modelListing: false,
      modelSlugPattern: null,
    },
    mock: {
      channelDefaults: null,
      turnSpeedTier: false,
      codexHome: 'peer',
      skills: { nativePluginLoading: false, mirrorIsSoleDelivery: false, ignoresModelInvocationFlag: false },
      modelListing: false,
      modelSlugPattern: null,
    },
  } satisfies Record<string, ProviderRuntimeContract>),
);

/** Names are matched the way the provider factory matches them: case-insensitively. */
export function providerContract(name: string): ProviderRuntimeContract {
  const contract = PROVIDER_CONTRACTS.get(name.toLowerCase());
  if (!contract)
    throw new Error(`No provider contract for: ${name}. Declared: ${[...PROVIDER_CONTRACTS.keys()].join(', ')}`);
  return contract;
}

export function declaredContractNames(): string[] {
  return [...PROVIDER_CONTRACTS.keys()];
}
