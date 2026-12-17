/**
 * Which provider a model id belongs to, by SHAPE, not catalog. The patterns copy the host's per-provider
 * vocabularies in src/flag-parser.ts (separate package tree, so they cannot be imported).
 *
 * Needed because under a spawn-time provider fallback a session runs on the OTHER provider, and a sticky model
 * pinned before the outage can name a model that provider cannot run.
 */
export const CODEX_MODEL_RE = /^gpt-[a-z0-9][a-z0-9.-]*$/;
export const OPENCODE_MODEL_SLUG_RE = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._/-]*$/i;
export const AGY_MODEL_RE = /^gemini-[a-z0-9][a-z0-9.-]*$/;
const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
const CODEX_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
const OPENCODE_EFFORTS = ['low', 'medium', 'high', 'max'] as const;
export const AGY_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const;
export const ALL_SESSION_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
// Codex `ultra` is reserved for human-initiated flags/config; agents cannot autonomously escalate to it via change_model.
const AGENT_CHANGE_MODEL_DISALLOWED_EFFORTS: ReadonlySet<string> = new Set(['ultra']);
export const AGENT_CHANGE_MODEL_EFFORTS: readonly string[] = ALL_SESSION_EFFORTS.filter(
  (effort) => !AGENT_CHANGE_MODEL_DISALLOWED_EFFORTS.has(effort),
);

export function modelVocabularyProvider(providerName: string): string {
  const name = providerName.toLowerCase();
  return name === 'opencode2' ? 'opencode' : name;
}

/** Efforts each provider accepts for session-sticky switches, mirroring the host flag-parser vocabularies. */
export function sessionEffortsForProvider(providerName: string): readonly string[] {
  switch (modelVocabularyProvider(providerName)) {
    case 'codex':
      return CODEX_EFFORTS;
    case 'opencode':
      return OPENCODE_EFFORTS;
    case 'agy':
      return AGY_EFFORTS;
    default:
      return CLAUDE_EFFORTS;
  }
}

/** Efforts an agent may autonomously select via `change_model` (excludes human-only tiers such as Codex `ultra`). */
export function agentChangeModelEffortsForProvider(providerName: string): readonly string[] {
  return sessionEffortsForProvider(providerName).filter((effort) => !AGENT_CHANGE_MODEL_DISALLOWED_EFFORTS.has(effort));
}

const CLAUDE_MODEL_EFFORT_OVERRIDES: Readonly<Record<string, readonly string[]>> = {
  'claude-haiku-4-5': [],
  'claude-haiku-4-5-20251001': [],
  haiku45: [],
  'haiku4-5': [],
  'claude-opus-4-6': ['low', 'medium', 'high', 'max'],
  'claude-opus-4-6[1m]': ['low', 'medium', 'high', 'max'],
  opus46: ['low', 'medium', 'high', 'max'],
  'opus4-6': ['low', 'medium', 'high', 'max'],
};

/** Model-specific effort levels supported by `model` under `providerName`, matching host `MODEL_EFFORT_SUPPORT`. */
export function supportedEffortsForModel(providerName: string, model: string): readonly string[] {
  const normalizedProvider = providerName.toLowerCase();
  const base = sessionEffortsForProvider(normalizedProvider);
  if (normalizedProvider !== 'claude') return base;
  const key = model.trim().toLowerCase();
  if (Object.hasOwn(CLAUDE_MODEL_EFFORT_OVERRIDES, key)) return CLAUDE_MODEL_EFFORT_OVERRIDES[key];
  if (key.startsWith('claude-haiku-4-')) return [];
  return base;
}

/**
 * What a session model switch may persist for a provider whose runner drops anything else (agy passes on only
 * Gemini ids and its own efforts); null keeps the generic rules.
 */
export function sessionPinVocabulary(
  providerName: string,
): { model: RegExp; modelHint: string; efforts: readonly string[] } | null {
  return providerName.toLowerCase() === 'agy'
    ? { model: AGY_MODEL_RE, modelHint: 'a gemini-* id such as gemini-4-neon', efforts: AGY_EFFORTS }
    : null;
}

/**
 * Codex family aliases. The Codex CLI has no alias mechanism, so they resolve through the host's
 * NANOCLAW_CODEX_MODEL_ALIASES map; listing the names here keeps a family pin recognised as Codex when that env
 * is missing (it then fails the `gpt-*` guard and is ignored, never sent verbatim).
 */
const CODEX_FAMILY_NAMES: ReadonlySet<string> = new Set(['sol', 'luna', 'astra', 'terra']);

/** A host alias map from env, keeping only lowercase keys whose target has the provider's model shape. */
function hostAliasMap(raw: string | undefined, target: RegExp): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) if (typeof v === 'string' && target.test(v)) out[k.toLowerCase()] = v;
    return out;
  } catch {
    return {};
  }
}

function codexFamilyMap(env: Record<string, string | undefined>): Record<string, string> {
  return hostAliasMap(env.NANOCLAW_CODEX_MODEL_ALIASES, CODEX_MODEL_RE);
}

/**
 * OpenCode registry aliases (`savant`) to the slug each names today. The host reads them off the registry entries and
 * passes the map as NANOCLAW_OPENCODE_MODEL_ALIASES, so this module, which loads before the early gate, never imports
 * the registry.
 */
function openCodeAliasMap(env: Record<string, string | undefined>): Record<string, string> {
  return hostAliasMap(env.NANOCLAW_OPENCODE_MODEL_ALIASES, OPENCODE_MODEL_SLUG_RE);
}

export function isOpenCodeModelAlias(model: string, env: Record<string, string | undefined> = process.env): boolean {
  return Object.hasOwn(openCodeAliasMap(env), model.trim().toLowerCase());
}

/** An alias word becomes the slug it names; anything else passes through unchanged. */
export function resolveOpenCodeModelAlias(
  model: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const aliases = openCodeAliasMap(env);
  const key = model?.trim().toLowerCase();
  return key && Object.hasOwn(aliases, key) ? aliases[key] : (model ?? undefined);
}

export function isCodexFamilyName(model: string): boolean {
  return CODEX_FAMILY_NAMES.has(model.toLowerCase());
}

export function resolveCodexFamily(model: string, env: Record<string, string | undefined> = process.env): string {
  const key = model.toLowerCase();
  if (!CODEX_FAMILY_NAMES.has(key)) return model;
  return codexFamilyMap(env)[key] ?? model;
}

export function modelBelongsToProvider(model: string, runtime: string): boolean {
  const providerName = modelVocabularyProvider(runtime);
  const codex = CODEX_MODEL_RE.test(model) || CODEX_FAMILY_NAMES.has(model.toLowerCase());
  const opencode = OPENCODE_MODEL_SLUG_RE.test(model) || isOpenCodeModelAlias(model);
  const agy = AGY_MODEL_RE.test(model);
  if (providerName === 'codex') return codex;
  if (providerName === 'opencode') return opencode;
  if (providerName === 'agy') return agy;
  return !codex && !opencode && !agy;
}

/**
 * Env vars the host sets at spawn with its resolution of each Claude family alias. Read only for alias → id; the
 * alias table lives in src/flag-parser.ts, which this Bun package cannot import, so never copy it here.
 */
export const CLAUDE_FAMILY_ALIAS_ENV: Readonly<Record<string, string>> = {
  opus: 'ANTHROPIC_DEFAULT_OPUS_MODEL',
  sonnet: 'ANTHROPIC_DEFAULT_SONNET_MODEL',
  haiku: 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  fable: 'ANTHROPIC_DEFAULT_FABLE_MODEL',
};

/** For comparing against stored ids (the operator deny list), not for sending: providers resolve on their own. */
export function resolveFamilyModel(model: string, env: Record<string, string | undefined> = process.env): string {
  const key = model.toLowerCase();
  if (CODEX_FAMILY_NAMES.has(key)) return resolveCodexFamily(key, env);
  if (isOpenCodeModelAlias(key, env)) return resolveOpenCodeModelAlias(key, env) ?? model;
  if (Object.hasOwn(CLAUDE_FAMILY_ALIAS_ENV, key)) return env[CLAUDE_FAMILY_ALIAS_ENV[key]] || model;
  return model;
}
