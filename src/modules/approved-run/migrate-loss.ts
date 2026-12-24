/**
 * Whether a person decides a migration is the repository owner's rule, so it lives in a check the target pins, not
 * here. It gets the commit and each file's text, and prints a JSON list with one entry per file, in order: null when
 * nobody needs to be asked, else the reason.
 */
import { sha256 } from './classify.js';
import type { RepoReader } from './migrate-repo.js';
import { migrationPath, type MigrationProposal } from './migrate-request.js';
import { runPinned } from './pinned.js';
import type { MigrateTarget, PinnedScript } from './targets.js';

function parseReasons(stdout: string, count: number): Array<string | null> | null {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
    // eslint-disable-next-line no-catch-all/no-catch-all -- deny: an answer that is not JSON clears no file
  } catch {
    return null;
  }
  return Array.isArray(raw) &&
    raw.length === count &&
    raw.every((r) => r === null || (typeof r === 'string' && r.trim()))
    ? raw
    : null;
}

/** One reason per proposed file; a check that gives no usable answer clears none of them. */
export async function lossReasons(
  target: MigrateTarget,
  check: PinnedScript,
  repo: RepoReader,
  p: MigrationProposal,
): Promise<Array<string | null>> {
  const what = `the ${target.label} loss check`;
  const all = (problem: string) => p.files.map(() => `not checked: ${problem}`);
  const files = [];
  for (const f of p.files) {
    const path = migrationPath(target, f);
    const sql = (await repo.blob(p.commit, path))?.toString('utf8') ?? '';
    // Also catches a file that isn't UTF-8, which the check would read as another text than the one that runs.
    if (sha256(sql) !== f.sha256) return all(`${f.migration} could not be read as text`);
    files.push({ database: f.database, migration: f.migration, path, sql });
  }
  const ran = await runPinned(what, check, [], JSON.stringify({ repo: target.repo, commit: p.commit, files }), 120_000);
  if ('error' in ran) return all(ran.error);
  return parseReasons(ran.stdout, files.length) ?? all(`${what} returned output the host can't read`);
}
