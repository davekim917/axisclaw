/**
 * A Snowflake proposal may name where its file is merged: `source: { commit, path }` for the target's own repository,
 * or `source: { repo, commit, path }` for one of its verified sources. The card links the file there only after the
 * host's own mirror of that repository shows the commit on one of its branches holding exactly the proposed bytes, so a
 * reader who follows the link reads what runs. "Run it" checks it again before anything is sent.
 */
import { sha256 } from './classify.js';
import { repoReader } from './migrate-repo.js';
import { REL_PATH_RE, sameRepo, type SnowflakeTarget, type SourceBranch } from './targets.js';

export interface SourceLink {
  url: string;
  branch: SourceBranch;
  /** The repository the file was found in; a verified source's widening applies only to a link into it. */
  repo: string;
}

const COMMIT_RE = /^[0-9a-f]{40}$/;

export async function verifySource(
  target: SnowflakeTarget,
  raw: unknown,
  sql: string,
): Promise<SourceLink | null | { error: string }> {
  if (raw === undefined || raw === null) return null;
  const { repo: named, commit, path } = (typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  if (
    typeof commit !== 'string' ||
    !COMMIT_RE.test(commit) ||
    typeof path !== 'string' ||
    !REL_PATH_RE.test(path) ||
    (named !== undefined && typeof named !== 'string')
  ) {
    return {
      error:
        'source must be { commit: <full 40-character commit>, path: <file path in the repository>, repo?: <owner/name> }',
    };
  }
  const where =
    named === undefined || sameRepo(named, target.repo)
      ? target.repo && { repo: target.repo, branches: ['develop', 'main'] as SourceBranch[] }
      : target.verifiedSources.find((v) => sameRepo(v.repo, named));
  if (!where) {
    return {
      error:
        named === undefined
          ? `${target.label} names no repository, so a source can't be checked`
          : `${named} is not a repository ${target.label} verifies files against`,
    };
  }
  const repo = repoReader(where.repo, undefined, undefined, where.branches);
  await repo.refresh();
  const branch = await repo.branchOf(commit);
  if (!branch || !where.branches.includes(branch)) {
    return { error: `commit ${commit.slice(0, 12)} is not on ${where.branches.join(' or ')} of ${where.repo}` };
  }
  const bytes = await repo.blob(commit, path);
  if (!bytes) return { error: `${where.repo} has no ${path} at ${commit.slice(0, 12)}` };
  if (sha256(bytes) !== sha256(sql)) {
    return { error: `${path} at ${commit.slice(0, 12)} differs from the proposed file; propose the file as merged` };
  }
  return { url: `https://github.com/${where.repo}/blob/${commit}/${path}`, branch, repo: where.repo };
}
