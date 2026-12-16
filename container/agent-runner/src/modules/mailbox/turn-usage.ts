/**
 * Per-turn token/cost accounting (outbound.db), one row per completed turn from poll-loop.ts's provider-agnostic
 * result seam. A row with NULL token columns still counts the turn, keeping coverage gaps visible. Column
 * names are a fixed contract with the host's usage_daily / turn_usage rollup: do not rename.
 */
import type { Database } from 'bun:sqlite';
import type { Charge } from '../../providers/opencode2-charge-source.js';
import { getOutboundDb } from '../../mailbox/sqlite/connection.js';
import type { TurnContext, TurnUsageInfo } from '../../providers/types.js';

export interface TurnUsageRow {
  id: number;
  ts: string;
  usage_key: string | null;
  turn_credit: number;
  supplemental: number;
  provider: string;
  model: string | null;
  turn_id: string | null;
  steps: number | null;
  duration_ms: number | null;
  trigger: string | null;
  rate_limit_type: string | null;
  rate_limit_utilization: number | null;
  rate_limit_resets_at: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  cost_usd: number | null;
  /**
   * Effort EFFECTIVE (post-clamp) and REQUESTED (pre-clamp): request parameters, not billed measurements. Rows
   * before 2026-09-07 are NULL = not recorded, never "ran at no effort".
   */
  effort: string | null;
  effort_requested: string | null;
  context_start_tokens: number | null;
  compactions_json: string | null;
}

/**
 * Turn-level metadata written identically on each per-model row of a turn. `turnId` is shared by those rows,
 * so COUNT(DISTINCT turn_id) is the honest turn count (usage_daily's `turns` over-counts split turns).
 */
export interface TurnMeta {
  context?: TurnContext;
  turnId: string | null;
  steps: number | null;
  durationMs: number | null;
  trigger: string | null;
  rateLimitType: string | null;
  rateLimitUtilization: number | null;
  rateLimitResetsAt: string | null;
}

const NO_TURN_META: TurnMeta = {
  turnId: null,
  steps: null,
  durationMs: null,
  trigger: null,
  rateLimitType: null,
  rateLimitUtilization: null,
  rateLimitResetsAt: null,
};

/**
 * Claude's SDK `modelUsage` is a RUNNING TOTAL for the whole SDK stream, and one stream serves many turns, so it
 * is converted to a per-turn delta here. turn_usage rows before 2026-08-24 are inflated by it.
 *
 * The memo is process-local and unpersisted. A counter that continues a total saved before this process must carry
 * that total as `accounting.resumedFrom`, which seeds the memo for the counter's first row; otherwise the first row
 * books the whole prior history as one turn. Claude reads it from the resumed transcript. Codex's thread `total`
 * survives a respawn too, so codex.ts sums per-request `last` instead. OpenCode is per-message and summed at the
 * provider. Entries carry the counter's scope; a scope change without `resumedFrom` forces a raw row.
 */
type CumulativeMemo = { scope: string; usage: TurnUsageInfo };
/** One entry per live counter — keyed by model, see CUMULATIVE_PROVIDERS. */
const lastCumulativeByCounter = new Map<string, CumulativeMemo>();

/** Providers whose usage is a running total AND whose counter resets with this process. Keyed per model: each model has its own total. */
const CUMULATIVE_PROVIDERS = new Set(['claude']);

type Num = number | null | undefined;

/**
 * Running total -> this turn's delta. Reset detection is ONE decision per row: a scope change or ANY field
 * going down records every field raw (per-field decisions produced inconsistent rows). `curr === prev` is a
 * zero delta, not a reset. A null previous value falls back to raw for that field only. Pure: the caller
 * advances the baseline only after the row is written.
 */
function toTurnDelta(usage: TurnUsageInfo, scope: string, key: string): TurnUsageInfo {
  const memo = lastCumulativeByCounter.get(key);
  const resumedFrom = usage.accounting?.kind === 'cumulative' ? usage.accounting.resumedFrom : undefined;
  const last = memo && memo.scope === scope ? memo.usage : resumedFrom;
  if (!last) return usage;

  const fields: [Num, Num][] = [
    [usage.inputTokens, last.inputTokens],
    [usage.outputTokens, last.outputTokens],
    [usage.cacheReadTokens, last.cacheReadTokens],
    [usage.cacheWriteTokens, last.cacheWriteTokens],
    [usage.costUsd, last.costUsd],
  ];
  const counterReset = fields.some(([curr, prev]) => curr != null && prev != null && curr < prev);
  if (counterReset) return usage;

  const delta = (curr: Num, prev: Num): Num => (curr == null || prev == null ? curr : curr - prev);

  return {
    ...usage,
    inputTokens: delta(usage.inputTokens, last.inputTokens),
    outputTokens: delta(usage.outputTokens, last.outputTokens),
    cacheReadTokens: delta(usage.cacheReadTokens, last.cacheReadTokens),
    cacheWriteTokens: delta(usage.cacheWriteTokens, last.cacheWriteTokens),
    costUsd: delta(usage.costUsd, last.costUsd),
  };
}

/**
 * A cumulative provider lists every model it has ever seen, so unused ones arrive as all-zero deltas and
 * would book phantom turns. Deliberately narrow: cumulative providers only, explicit zeros only (null keeps
 * the gap visible), and cost must be zero too (a zero-token row with real cost is real spend). The memo is
 * not advanced on a skip.
 */
function isUnusedModelEntry(usage: TurnUsageInfo): boolean {
  const zero = (v: Num): boolean => v === 0;
  return (
    zero(usage.inputTokens) &&
    zero(usage.outputTokens) &&
    zero(usage.cacheReadTokens) &&
    zero(usage.cacheWriteTokens) &&
    (usage.costUsd == null || usage.costUsd === 0)
  );
}

/** Test-only: clear the cumulative-tracking state between cases. */
export function _resetCumulativeTrackingForTesting(): void {
  lastCumulativeByCounter.clear();
}

/**
 * Never throws: a failure must not fail the turn it accounts for. `scope` identifies the running total's
 * series (the provider continuation). The baseline advances ONLY after the row is written, so a failed write's
 * tokens are absorbed by the next successful turn rather than lost.
 */
export function recordTurnUsage(
  provider: string,
  usage: TurnUsageInfo | TurnUsageInfo[] = {},
  meta: TurnMeta = NO_TURN_META,
  scope = '',
): void {
  const entries = Array.isArray(usage) ? usage : [usage];
  let idle = 0;
  let costKnown = true;
  for (const entry of entries) {
    const skipped = recordModelUsage(provider, entry, meta, scope);
    if (skipped) {
      idle++;
      if (skipped.costUsd == null) costKnown = false;
    }
  }
  if (idle === entries.length && meta.context?.compactions.length) {
    // A precomputed compact can finish without billing any model. Do not attribute it to a historical model.
    const unbilled: TurnUsageInfo = idle
      ? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: costKnown ? 0 : null }
      : {};
    recordModelUsage(provider, { ...unbilled, accounting: { kind: 'per-turn' } }, meta, scope);
  }
}

function recordModelUsage(
  provider: string,
  usage: TurnUsageInfo,
  meta: TurnMeta,
  scope: string,
): TurnUsageInfo | undefined {
  const counterKey =
    usage.accounting?.kind !== 'per-turn' && CUMULATIVE_PROVIDERS.has(provider) ? (usage.model ?? '') : null;
  const counterScope = usage.accounting?.kind === 'cumulative' ? usage.accounting.scope : scope;
  const effectiveUsage = counterKey === null ? usage : toTurnDelta(usage, counterScope, counterKey);
  if (counterKey !== null && isUnusedModelEntry(effectiveUsage)) return effectiveUsage;
  try {
    if (provider === 'opencode2') {
      if (!meta.turnId) throw new Error('Missing OpenCode 2 result identity');
      // Receipts alone carry measured usage, even if the result is replayed after a crash.
      const { model, effort, effortRequested } = usage;
      insertUsage(getOutboundDb(), provider, { model, effort, effortRequested }, meta, 'result:' + meta.turnId);
    } else insertUsage(getOutboundDb(), provider, effectiveUsage, meta);
  } catch (err) {
    console.error(`[turn-usage] Failed to record turn usage: ${err instanceof Error ? err.message : String(err)}`);
    return; // baseline stays put — the next successful turn absorbs this one's tokens
  }
  if (counterKey !== null) lastCumulativeByCounter.set(counterKey, { scope: counterScope, usage });
}

/** For tests/diagnostics — reads back all rows in insertion order. */
export function getTurnUsageRows(): TurnUsageRow[] {
  return getOutboundDb().prepare('SELECT * FROM turn_usage ORDER BY id ASC').all() as TurnUsageRow[];
}

export function recordOpenCode2Charge(db: Database, charge: Charge): void {
  if (!db.inTransaction) throw new Error('OpenCode 2 usage must commit with its receipt');
  const usage = charge.usage;
  const cost = usage ? Number(usage.costUsd) : null;
  if (cost !== null && (!Number.isFinite(cost) || (cost === 0 && /[1-9]/.test(usage!.costUsd.split(/[eE]/)[0]))))
    throw new Error('OpenCode 2 cost outside SQLite REAL range');
  const turnId = charge.kind === 'step' || charge.kind === 'auxiliary' ? charge.turnId : null;
  const supplemental = !!turnId && (charge.kind === 'auxiliary' || (charge.kind === 'step' && (charge.parentID !== null || !!charge.synthetic)));
  const output = usage ? usage.output + usage.reasoning : null;
  if (output !== null && !Number.isSafeInteger(output)) throw new Error('Invalid OpenCode 2 output token total');
  const written = insertUsage(
    db,
    'opencode2',
    {
      model: charge.model,
      effort: charge.kind === 'step' ? charge.effort : null,
      effortRequested: charge.kind === 'step' ? charge.effortRequested : null,
      inputTokens: usage?.input,
      outputTokens: output,
      cacheReadTokens: usage?.cacheRead,
      cacheWriteTokens: usage?.cacheWrite,
      costUsd: cost,
    },
    { ...NO_TURN_META, turnId },
    'charge:' + charge.id,
    charge.ts,
    !!turnId && !supplemental,
    supplemental,
  );
  if (written !== 1) throw new Error('OpenCode 2 charge insert was skipped');
}

function insertUsage(
  db: Database,
  provider: string,
  usage: TurnUsageInfo,
  meta: TurnMeta,
  key: string | null = null,
  timestamp = new Date().toISOString(),
  eligible = true,
  supplemental = false,
): number {
  // bun:sqlite named params need the `$` prefix in the JS keys too.
  return db
    .prepare(
      `INSERT INTO turn_usage (ts, provider, model, turn_id, steps, duration_ms, trigger, rate_limit_type, rate_limit_utilization, rate_limit_resets_at, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, effort, effort_requested, context_start_tokens, compactions_json, usage_key, supplemental, turn_credit)
         VALUES ($ts, $provider, $model, $turn_id, $steps, $duration_ms, $trigger, $rate_limit_type, $rate_limit_utilization, $rate_limit_resets_at, $input_tokens, $output_tokens, $cache_read_tokens, $cache_write_tokens, $cost_usd, $effort, $effort_requested, $context_start_tokens, $compactions_json, $usage_key, $supplemental,
           CASE WHEN $eligible=0 THEN 0 WHEN $provider!='opencode2' THEN 1 ELSE NOT EXISTS (
             SELECT 1 FROM turn_usage WHERE provider='opencode2' AND turn_id=$turn_id AND turn_credit=1 AND usage_key IS NOT NULL
           ) END)
         ON CONFLICT(usage_key) WHERE provider='opencode2' DO NOTHING`,
    )
    .run({
      $ts: timestamp,
      $usage_key: key,
      $eligible: eligible ? 1 : 0,
      $supplemental: supplemental ? 1 : 0,
      $provider: provider,
      $model: usage.model ?? null,
      $turn_id: meta.turnId ?? null,
      $steps: meta.steps ?? null,
      $duration_ms: meta.durationMs ?? null,
      $trigger: meta.trigger ?? null,
      $rate_limit_type: meta.rateLimitType ?? null,
      $rate_limit_utilization: meta.rateLimitUtilization ?? null,
      $rate_limit_resets_at: meta.rateLimitResetsAt ?? null,
      $input_tokens: usage.inputTokens ?? null,
      $output_tokens: usage.outputTokens ?? null,
      $cache_read_tokens: usage.cacheReadTokens ?? null,
      $cache_write_tokens: usage.cacheWriteTokens ?? null,
      $cost_usd: usage.costUsd ?? null,
      // Per-ROW from the untouched `usage`: effort is not a counter, so the delta transform must not touch it.
      $effort: usage.effort ?? null,
      $effort_requested: usage.effortRequested ?? null,
      $context_start_tokens: meta.context?.startTokens ?? null,
      $compactions_json: meta.context ? JSON.stringify(meta.context.compactions) : null,
    }).changes;
}
