import { centralTransaction } from '../../db/central-lease.js';
import { getDb } from '../../db/connection.js';

/** Why the ladder ended: the takeover offer was spent, or the one human escalation was sent. */
export type ExhaustedBy = 'takeover' | 'escalated';

export interface LadderRow {
  nudge_count: number;
  nudged_at: string | null;
  exhausted_at: string | null;
  exhausted_by: ExhaustedBy | null;
  unresolved_at: string | null;
  /** The claim's `claimed_at` exactly as last read, never parsed: the agent writes it. */
  claimed_at_raw: string | null;
  /** Host time the self-heal first read that value. */
  claimed_at_first_seen: string | null;
}

export type LadderPatch = Partial<LadderRow>;

export interface LadderSeed extends LadderPatch {
  workgroupId: string;
  slug: string;
}

const COLUMNS = [
  'nudge_count',
  'nudged_at',
  'exhausted_at',
  'exhausted_by',
  'unresolved_at',
  'claimed_at_raw',
  'claimed_at_first_seen',
] as const;

export async function readLadder(workgroupId: string, slug: string): Promise<LadderRow | undefined> {
  return getDb().get<LadderRow>(
    `SELECT ${COLUMNS.join(', ')} FROM claim_self_heal_ladder
      WHERE workgroup_id = ? AND slug = ?`,
    workgroupId,
    slug,
  );
}

function upsertSql(columns: readonly string[], onConflict: 'update' | 'ignore'): string {
  const insert = `INSERT INTO claim_self_heal_ladder (workgroup_id, slug, ${columns.join(', ')}, updated_at)
    VALUES (?, ?, ${columns.map(() => '?').join(', ')}, ?)`;
  if (onConflict === 'ignore') return `${insert} ON CONFLICT(workgroup_id, slug) DO NOTHING`;
  const set = [...columns, 'updated_at'].map((c) => `${c} = excluded.${c}`).join(', ');
  return `${insert} ON CONFLICT(workgroup_id, slug) DO UPDATE SET ${set}`;
}

function presentColumns(patch: LadderPatch): Array<(typeof COLUMNS)[number]> {
  return COLUMNS.filter((c) => patch[c] !== undefined);
}

/**
 * Records the claim's raw `claimed_at`. A value other than the stored one is a re-claim: the ladder restarts
 * (rungs, exhaustion and backoff cleared) but keeps `nudged_at`, so the cooldown since the last delivered rung still
 * holds. The value is compared, never read as a time, so a future or backdated one buys nothing a re-claim doesn't.
 */
export async function observeClaim(
  workgroupId: string,
  slug: string,
  claimedAtRaw: string | null,
  at: string,
): Promise<LadderRow> {
  const row = await readLadder(workgroupId, slug);
  if (row && row.claimed_at_first_seen !== null && row.claimed_at_raw === claimedAtRaw) return row;
  const seen: LadderPatch = { claimed_at_raw: claimedAtRaw, claimed_at_first_seen: at };
  const reclaimed = row !== undefined && row.claimed_at_first_seen !== null;
  await writeLadder(
    workgroupId,
    slug,
    reclaimed ? { ...seen, nudge_count: 0, exhausted_at: null, exhausted_by: null, unresolved_at: null } : seen,
  );
  const after = await readLadder(workgroupId, slug);
  if (!after) throw new Error(`self-heal ladder: no row for ${workgroupId}/${slug} after recording it`);
  return after;
}

/** Sets only the columns `patch` names; a column set to null is cleared. */
export async function writeLadder(workgroupId: string, slug: string, patch: LadderPatch): Promise<void> {
  const columns = presentColumns(patch);
  if (columns.length === 0) return;
  await getDb().run(
    upsertSql(columns, 'update'),
    workgroupId,
    slug,
    ...columns.map((c) => patch[c]),
    new Date().toISOString(),
  );
}

export async function isLegacySeeded(): Promise<boolean> {
  return (await getDb().get('SELECT 1 FROM claim_self_heal_seed WHERE id = 1')) !== undefined;
}

/**
 * One transaction, so the rows and the completion marker land together; a row the host already holds is kept.
 * Returns false when another caller completed the seed first.
 */
export async function recordLegacySeed(seeds: LadderSeed[]): Promise<boolean> {
  return centralTransaction(async () => {
    const db = getDb();
    if ((await db.get('SELECT 1 FROM claim_self_heal_seed WHERE id = 1')) !== undefined) return false;
    const at = new Date().toISOString();
    for (const seed of seeds) {
      const columns = presentColumns(seed);
      if (columns.length === 0) continue;
      await db.run(upsertSql(columns, 'ignore'), seed.workgroupId, seed.slug, ...columns.map((c) => seed[c]), at);
    }
    await db.run('INSERT INTO claim_self_heal_seed (id, seeded_at, rows) VALUES (1, ?, ?)', at, seeds.length);
    return true;
  }, 'claims-self-heal-seed');
}
