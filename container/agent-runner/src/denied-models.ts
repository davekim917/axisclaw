/** The operator deny list as the runner sees it: the host projects the spawn's `denied_models` snapshot into central.db. */
import { getCentralDb } from './central-db.js';
import { modelVocabularyProvider } from './providers/model-vocabulary.js';

export interface ModelDenial {
  slug: string;
  reason: string | null;
}

const CONTEXT_WINDOW_SUFFIX = /\[\d+m\]$/i;
const stripContextWindow = (model: string): string => model.replace(CONTEXT_WINDOW_SUFFIX, '');
const CLAUDE_SNAPSHOT_DATE = /-20\d{6}$/;

/** The host's spelledId: trimmed, no context-window suffix, lowercased, no Claude snapshot date. Never alias-resolved. */
function spelledId(model: string): string {
  const id = stripContextWindow(model.trim()).toLowerCase();
  return id.includes('claude-') ? id.replace(CLAUDE_SNAPSHOT_DATE, '') : id;
}

/** This provider's word-to-canonical table from the host (`denyAliasTable`), own properties only. */
function denyAliases(provider: string, env: Record<string, string | undefined>): ReadonlyMap<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(env.NANOCLAW_MODEL_DENY_ALIASES ?? '{}');
  } catch {
    return new Map();
  }
  if (!parsed || typeof parsed !== 'object' || !Object.hasOwn(parsed, provider)) return new Map();
  const words: unknown = (parsed as Record<string, unknown>)[provider];
  if (!words || typeof words !== 'object') return new Map();
  return new Map(Object.entries(words).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

/**
 * The host's canonicalModelId, in the same order: spell it, resolve through the provider's own table, spell the result.
 * `model-denial-vectors.json` holds both implementations to the same answers.
 */
export function canonicalModelId(
  provider: string,
  raw: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const bare = spelledId(raw);
  return spelledId(denyAliases(modelVocabularyProvider(provider), env).get(bare) ?? bare);
}

function denialRows(provider: string): ModelDenial[] | undefined {
  const central = getCentralDb();
  if (!central) return undefined;
  try {
    return central
      .prepare('SELECT slug, reason FROM denied_models WHERE provider = ?')
      .all(provider.toLowerCase()) as ModelDenial[];
  } catch {
    return undefined;
  }
}

function matchDenial(rows: readonly ModelDenial[], provider: string, model: string): ModelDenial | undefined {
  // The host projects only rows naming one concrete model, so a stored row is compared as spelled.
  const canonical = canonicalModelId(provider, model);
  return rows.find((row) => spelledId(row.slug) === canonical);
}

/** Undefined when the projection has no deny table (a host predating it denies nothing). */
export function deniedModelFor(runtime: string, model: string): ModelDenial | undefined {
  const provider = modelVocabularyProvider(runtime);
  const rows = denialRows(provider);
  return rows && matchDenial(rows, provider, model);
}

export function requireDenialCheck(runtime: string, model: string): ModelDenial | undefined {
  const provider = modelVocabularyProvider(runtime);
  const rows = denialRows(provider);
  if (!rows)
    throw new Error(
      `Refusing ${model}: the operator deny list could not be read, so the model cannot be checked against it.`,
    );
  return matchDenial(rows, provider, model);
}
