import {
  modelVocabularyProvider,
  parseMessageFlags,
  providerModelAliases,
  vocabFor,
  type FlagParseResult,
} from '../flag-parser.js';
import { log } from '../log.js';
import { knownModelProviders } from '../providers/default-models.js';
import { centralTransaction } from './central-lease.js';
import { getDb } from './connection.js';

const CONTEXT_WINDOW_SUFFIX = /\[\d+m\]$/i;
const stripContextWindow = (model: string): string => model.replace(CONTEXT_WINDOW_SUFFIX, '');
const CLAUDE_SNAPSHOT_DATE = /-20\d{6}$/;

/**
 * Operator blocklist of (provider, slug) pairs, filtering the live model set the container reports: a denied model is
 * never offered, every write path that stores or applies a model (`change_model`, `ncl groups config update --model`,
 * chat `-m`/`-m1`, task pins, channel defaults) rejects it with the recorded reason, and spawn drops a stored one.
 */
export interface DeniedModel {
  provider: string;
  slug: string;
  reason: string | null;
  created_at: string;
}

export function listDeniedModels(provider?: string): Promise<DeniedModel[]> {
  if (provider) {
    return getDb().all<DeniedModel>('SELECT * FROM denied_models WHERE provider = ? ORDER BY slug ASC', provider);
  }
  return getDb().all<DeniedModel>('SELECT * FROM denied_models ORDER BY provider ASC, slug ASC');
}

export function getDeniedModel(provider: string, slug: string): Promise<DeniedModel | undefined> {
  return getDb().get<DeniedModel>('SELECT * FROM denied_models WHERE provider = ? AND slug = ?', provider, slug);
}

/**
 * A model id spelled one way: trimmed, without a context-window suffix, lowercased, and without the date of a dated
 * Claude snapshot (`claude-opus-4-5-20251101` is the snapshot `claude-opus-4-5` names). Stored rows are compared in this
 * form and never alias-resolved.
 */
function spelledId(model: string): string {
  const id = stripContextWindow(model.trim()).toLowerCase();
  return id.includes('claude-') ? id.replace(CLAUDE_SNAPSHOT_DATE, '') : id;
}

/**
 * How a candidate model is compared, in one order shared with the runner's twin (vectors:
 * `container/agent-runner/src/model-denial-vectors.json`): spell it (`spelledId`), resolve an alias or family word
 * through the provider's own table, spell the result.
 */
export function canonicalModelId(provider: string, raw: string): string {
  const bare = spelledId(raw);
  return spelledId(providerModelAliases(provider).get(bare) ?? bare);
}

/** A concrete id the provider accepts: not a family word or bare name, which would move with a default bump. */
export function isConcreteModelId(provider: string, canonical: string): boolean {
  return vocabFor(provider).isConcreteModel(canonical) && !/^[a-z]+$/.test(canonical);
}

/** A stored row that names one concrete model for a known provider; any other row matches nothing. */
export function isValidDenial(row: Pick<DeniedModel, 'provider' | 'slug'>): boolean {
  if (!isTextRow(row)) return false;
  const id = spelledId(row.slug);
  return (
    knownModelProviders().includes(row.provider) &&
    isConcreteModelId(row.provider, id) &&
    canonicalModelId(row.provider, id) === id
  );
}

/** TEXT columns without STRICT also hold BLOBs and numbers. */
function isTextRow(row: Pick<DeniedModel, 'provider' | 'slug'>): boolean {
  return typeof row.provider === 'string' && typeof row.slug === 'string';
}

/** What the boot pass rewrites a stored row to, or null when no rewrite would leave an enforceable denial. */
export function canonicalDenialFor(
  row: Pick<DeniedModel, 'provider' | 'slug'>,
): { provider: string; slug: string } | null {
  if (!isTextRow(row)) return null;
  const provider = row.provider.trim().toLowerCase();
  if (!knownModelProviders().includes(provider)) return null;
  const canonical = { provider, slug: canonicalModelId(provider, row.slug) };
  return isValidDenial(canonical) ? canonical : null;
}

/** Judged without the alias tables, so a later table change never rewrites a row that passed once. */
function isStoredConcrete(row: Pick<DeniedModel, 'provider' | 'slug'>): boolean {
  return (
    isTextRow(row) &&
    knownModelProviders().includes(row.provider) &&
    row.slug === spelledId(row.slug) &&
    isConcreteModelId(row.provider, row.slug)
  );
}

function logUnenforced(row: DeniedModel): void {
  log.error('Deny-list entry names no single concrete model id; it stays as stored and matches nothing', {
    provider: row.provider,
    slug: row.slug,
    remedy: 'ncl denied-models remove, then add the concrete id',
  });
}

async function pinDeniedModel(row: DeniedModel, canonical: { provider: string; slug: string }): Promise<void> {
  const kept = await centralTransaction(async () => {
    const existing = await getDeniedModel(canonical.provider, canonical.slug);
    await getDb().run('DELETE FROM denied_models WHERE provider = ? AND slug = ?', row.provider, row.slug);
    if (existing) {
      await getDb().run(
        "UPDATE denied_models SET reason = COALESCE(NULLIF(reason, ''), ?) WHERE provider = ? AND slug = ?",
        row.reason,
        canonical.provider,
        canonical.slug,
      );
    } else {
      await getDb().run(
        'INSERT INTO denied_models (provider, slug, reason, created_at) VALUES (?, ?, ?, ?)',
        canonical.provider,
        canonical.slug,
        row.reason,
        row.created_at,
      );
    }
    return existing;
  }, 'canonicalize denied model');
  log.warn(
    kept
      ? 'Deny-list entry merged into the existing entry for its concrete id'
      : 'Deny-list entry pinned to its concrete id',
    {
      from: { provider: row.provider, slug: row.slug, reason: row.reason },
      to: kept ? { ...canonical, reason: kept.reason || row.reason } : canonical,
    },
  );
}

/**
 * Runs at boot rather than as a migration: converting a row needs this build's alias tables, and a migration's logic
 * is frozen.
 */
export async function canonicalizeDeniedModels(): Promise<void> {
  for (const row of await listDeniedModels()) {
    try {
      if (isStoredConcrete(row)) {
        if (!isValidDenial(row)) logUnenforced(row);
        continue;
      }
      const canonical = canonicalDenialFor(row);
      if (canonical) await pinDeniedModel(row, canonical);
      else logUnenforced(row);
    } catch (err) {
      log.error('Deny-list entry could not be pinned; it stays as stored', {
        provider: row.provider,
        slug: row.slug,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/** Each provider's word-to-id table, one hop as `canonicalModelId` resolves it, handed to the runner at spawn. */
export function denyAliasTable(providers: readonly string[]): Record<string, Record<string, string>> {
  return Object.fromEntries(
    providers.map((provider) => [
      provider,
      Object.fromEntries([...providerModelAliases(provider)].map(([word, id]) => [word.toLowerCase(), spelledId(id)])),
    ]),
  );
}

export function findDenial(rows: readonly DeniedModel[], runtime: string, model: string): DeniedModel | undefined {
  const provider = modelVocabularyProvider(runtime);
  const canonical = canonicalModelId(provider, model);
  return rows.find((row) => row.provider === provider && isValidDenial(row) && spelledId(row.slug) === canonical);
}

export async function getDenialFor(provider: string, model: string): Promise<DeniedModel | undefined> {
  return findDenial(await listDeniedModels(modelVocabularyProvider(provider)), provider, model);
}

/** parseMessageFlags with the deny list applied; the list is read only when the text names a model. */
export async function parseFlagsAgainstDenyList(rawText: string, provider: string): Promise<FlagParseResult> {
  const parsed = parseMessageFlags(rawText, provider);
  if (!parsed.intent?.stickyModel && !parsed.intent?.turnModel) return parsed;
  const denied = await listDeniedModels(modelVocabularyProvider(provider));
  return parseMessageFlags(rawText, provider, { denial: (model) => findDenial(denied, provider, model) });
}

/** Whether a stored entry `slug` would refuse `model`, by the same comparison as findDenial. */
export function denialWouldMatch(provider: string, model: string, slug: string): boolean {
  return canonicalModelId(provider, model) === spelledId(slug);
}

/** The one wording every refusal uses: what was asked, which entry it hit, why, and the operator's undo. */
export function formatDenial(provider: string, model: string, denied: DeniedModel): string {
  return (
    `Model "${model}" is denied for provider "${provider}"` +
    (denied.slug !== model ? ` (matches denied "${denied.slug}").` : '.') +
    (denied.reason ? ` Reason: ${denied.reason}` : '') +
    `\n\nOperator can remove via: ncl denied-models remove --provider ${provider} --slug ${denied.slug}`
  );
}

/** Throws the `formatDenial` message when `model` is denied for `provider`. */
export async function assertModelNotDenied(provider: string, model: string): Promise<void> {
  const denied = await getDenialFor(provider, model);
  if (denied) throw new Error(formatDenial(provider, model, denied));
}

export async function isDeniedModel(provider: string, slug: string): Promise<boolean> {
  return (await getDeniedModel(provider, slug)) !== undefined;
}

export async function addDeniedModel(provider: string, slug: string, reason: string | null): Promise<void> {
  await getDb().run(
    `INSERT INTO denied_models (provider, slug, reason, created_at)
       VALUES (?, ?, ?, ?)`,
    provider,
    slug,
    reason,
    new Date().toISOString(),
  );
}

export async function removeDeniedModel(provider: string, slug: string): Promise<void> {
  await getDb().run('DELETE FROM denied_models WHERE provider = ? AND slug = ?', provider, slug);
}
