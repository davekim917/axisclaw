/**
 * Topic checkouts for the nightly git safety net (scripts/git-safety.sh). Every topic checkout and the repository
 * behind it is agent-writable, so the capture (src/topic-snapshot-capture.ts) runs inside the git sandbox, one
 * sandbox per workgroup: that workgroup's topics and repositories mounted read-only, a fresh staging dir as its only
 * writable mount. The host never runs Git here; it moves the staged output into place and appends the staged
 * manifest lines, and a workgroup whose sandbox fails keeps what it staged and fails the run.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import { provenBindSource, runSandbox, type SandboxMount } from './git-sandbox.js';
import {
  hostOwned,
  readPlainFile,
  type TopicSnapshotOptions as CaptureOptions,
  type TopicSnapshotResult,
} from './topic-snapshot-capture.js';

export type { TopicSnapshotResult } from './topic-snapshot-capture.js';

export interface TopicSnapshotOptions extends CaptureOptions {
  image: string;
  /** The whole pass's budget; the default fits the nightly unit. */
  budgetMs?: number;
}

const SANDBOX_NAME_PREFIX = 'nanoclaw-git-sandbox-topic-snapshot-';
/** Well inside the nightly unit's one-hour budget, which the groups commit and other phases share. */
const SNAPSHOT_BUDGET_MS = 40 * 60 * 1000;
const MIN_SANDBOX_MS = 30_000;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SANDBOX_SOURCE_ROOT = '/opt/nanoclaw';
/** The data/ trees a topic checkout and its repository live in; anything else stays unmounted and so unreadable. */
const DATA_TREES = ['v2-topics', 'repositories'];

function parseResult(stdout: string): TopicSnapshotResult {
  const line = stdout
    .split('\n')
    .reverse()
    .find((candidate) => candidate.startsWith('RESULT '));
  if (!line) throw new Error('topic snapshot sandbox printed no result');
  const parsed = JSON.parse(line.slice('RESULT '.length)) as Partial<TopicSnapshotResult> & { crash?: unknown };
  if (typeof parsed.crash === 'string') throw new Error(parsed.crash);
  if (
    typeof parsed.captured !== 'number' ||
    typeof parsed.bundled !== 'number' ||
    !Array.isArray(parsed.unreadable) ||
    !Array.isArray(parsed.failures) ||
    !parsed.failures.every((failure) => typeof failure === 'string') ||
    typeof parsed.matchedByPattern !== 'object' ||
    parsed.matchedByPattern === null ||
    !Object.values(parsed.matchedByPattern).every((count) => Number.isInteger(count) && (count as number) >= 0)
  ) {
    throw new Error('topic snapshot sandbox printed a malformed result');
  }
  return parsed as TopicSnapshotResult;
}

/**
 * One workgroup's topics and repositories, read-only at their own paths; the worker source, read-only; and that
 * workgroup's staging dir, the one writable mount. No sandbox sees another workgroup's checkouts.
 */
export function topicSnapshotMounts(dataRoot: string, workgroup: string, stage: string): SandboxMount[] {
  const mounts: SandboxMount[] = [
    { source: provenBindSource(REPO_ROOT, 'src'), target: `${SANDBOX_SOURCE_ROOT}/src`, readonly: true },
    { source: provenBindSource(REPO_ROOT, 'scripts'), target: `${SANDBOX_SOURCE_ROOT}/scripts`, readonly: true },
    { source: stage, target: stage, readonly: false },
  ];
  for (const tree of DATA_TREES) {
    if (!fs.existsSync(path.join(dataRoot, tree, workgroup))) continue;
    const source = provenBindSource(dataRoot, tree, workgroup);
    mounts.push({ source, target: source, readonly: true });
  }
  return mounts;
}

/** The workgroup dirs under `topicsRoot`, and every other entry there, which is listed rather than captured. */
function workgroupsUnder(topicsRoot: string): { workgroups: string[]; unreadable: TopicSnapshotResult['unreadable'] } {
  const workgroups: string[] = [];
  const unreadable: TopicSnapshotResult['unreadable'] = [];
  if (!fs.existsSync(topicsRoot)) return { workgroups, unreadable };
  for (const entry of fs.readdirSync(topicsRoot, { withFileTypes: true })) {
    if (entry.isDirectory()) workgroups.push(entry.name);
    else if (entry.isSymbolicLink())
      unreadable.push({ kind: 'unreadable', checkout: path.join(topicsRoot, entry.name), reason: 'a symlink' });
  }
  return { workgroups: workgroups.sort(), unreadable };
}

/**
 * Moves what one workgroup's sandbox staged into place; a label already there is a failure, never an overwrite. A
 * sandbox that failed may have stopped mid-file, so its output keeps a `.partial` suffix.
 */
function collectStaged(
  stage: string,
  outDir: string,
  manifest: string,
  workgroup: string,
  partial: boolean,
  failures: string[],
): void {
  const kept: string[] = [];
  const staged = path.join(stage, 'topics');
  const stagedStat = fs.lstatSync(staged, { throwIfNoEntry: false });
  if (stagedStat) {
    if (!stagedStat.isDirectory()) throw new Error(`staged topics is not a directory: ${staged}`);
    fs.mkdirSync(outDir, { recursive: true });
    for (const label of fs.readdirSync(staged)) {
      const target = path.join(outDir, partial ? `${label}.partial` : label);
      if (fs.lstatSync(target, { throwIfNoEntry: false }))
        failures.push(`${label}: staged twice; the second copy was dropped`);
      else {
        fs.renameSync(path.join(staged, label), target);
        kept.push(path.basename(target));
      }
    }
  }
  const lines = readPlainFile(path.join(stage, 'MANIFEST.part'));
  if (lines) fs.appendFileSync(manifest, lines);
  if (partial && kept.length > 0) {
    fs.appendFileSync(manifest, `${workgroup}: sandbox failed; kept as possibly incomplete: ${kept.join(', ')}\n`);
  }
}

export async function snapshotTopics(
  options: TopicSnapshotOptions,
): Promise<TopicSnapshotResult & { sandboxMs: number }> {
  const dataRoot = fs.realpathSync(options.dataRoot);
  const outDir = hostOwned(dataRoot, options.outDir);
  const manifest = hostOwned(dataRoot, options.manifestPath);
  if (options.patterns.length === 0) throw new Error('no topic checkout patterns');
  const topicsRoot = path.join(dataRoot, 'v2-topics');
  for (const pattern of options.patterns) {
    const rel = path.relative(topicsRoot, path.resolve(pattern));
    if (rel.startsWith('..') || path.isAbsolute(rel) || rel === '') {
      throw new Error(`topic checkout pattern is not under ${topicsRoot}: ${pattern}`);
    }
  }
  if (fs.existsSync(outDir)) throw new Error(`topic snapshot output already exists: ${outDir}`);
  fs.mkdirSync(path.dirname(outDir), { recursive: true });

  const { workgroups, unreadable } = workgroupsUnder(topicsRoot);
  for (const entry of unreadable)
    if (entry.kind === 'unreadable')
      fs.appendFileSync(manifest, `topic workgroup not captured: ${JSON.stringify(entry.checkout)}: ${entry.reason}\n`);
  const total: TopicSnapshotResult & { sandboxMs: number } = {
    captured: 0,
    bundled: 0,
    unreadable,
    failures: [],
    matchedByPattern: Object.fromEntries(options.patterns.map((pattern) => [pattern, 0])),
    sandboxMs: 0,
  };
  const deadline = Date.now() + (options.budgetMs ?? SNAPSHOT_BUDGET_MS);
  let everyWorkgroupReported = true;
  for (const workgroup of workgroups) {
    const remainingMs = deadline - Date.now();
    if (remainingMs < MIN_SANDBOX_MS) {
      everyWorkgroupReported = false;
      total.failures.push(`${workgroup}: not captured; the topic snapshot budget ran out`);
      continue;
    }
    const stage = fs.realpathSync(fs.mkdtempSync(path.join(path.dirname(outDir), '.topic-snapshot-stage-')));
    try {
      const scratch = path.join(stage, 'tmp');
      fs.mkdirSync(scratch);
      const captureOptions: CaptureOptions = {
        dataRoot,
        outDir: path.join(stage, 'topics'),
        manifestPath: path.join(stage, 'MANIFEST.part'),
        patterns: options.patterns,
        timeoutMs: options.timeoutMs,
        maxUntrackedBytes: options.maxUntrackedBytes,
        reportEmptyPatterns: false,
      };
      const started = Date.now();
      let result: TopicSnapshotResult | null = null;
      try {
        const stdout = await runSandbox({
          name: `${SANDBOX_NAME_PREFIX}${workgroup.replace(/[^a-zA-Z0-9_.-]/g, '_')}`,
          image: options.image,
          mounts: topicSnapshotMounts(dataRoot, workgroup, stage),
          // The container's own deadline: it holds even when the host process is killed before the client times out.
          entrypoint: 'timeout',
          argv: [
            '-s',
            'KILL',
            String(Math.floor(remainingMs / 1000)),
            'bun',
            `${SANDBOX_SOURCE_ROOT}/scripts/topic-snapshot-worker.ts`,
            JSON.stringify(captureOptions),
          ],
          // Bundles and patches are built in scratch: on the staging disk, not in the memory-capped tmpfs.
          env: { HOME: '/tmp', TMPDIR: scratch },
          timeoutMs: remainingMs + 30_000,
          memory: '2g',
          pids: 256,
          cpus: '2',
        });
        result = parseResult(stdout);
        // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: a failed workgroup is recorded as a failure, which fails the run; what it staged is still kept
      } catch (err) {
        everyWorkgroupReported = false;
        total.failures.push(
          `${workgroup}: topic snapshot sandbox failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      total.sandboxMs += Date.now() - started;
      if (result) {
        total.captured += result.captured;
        total.bundled += result.bundled;
        total.unreadable.push(...result.unreadable);
        total.failures.push(...result.failures);
        for (const [pattern, count] of Object.entries(result.matchedByPattern)) {
          if (Object.hasOwn(total.matchedByPattern, pattern)) total.matchedByPattern[pattern]! += count;
        }
      }
      try {
        collectStaged(stage, outDir, manifest, workgroup, result === null, total.failures);
        // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: output that cannot be moved safely is recorded as this workgroup's failure, and the next workgroup still runs
      } catch (err) {
        total.failures.push(`${workgroup}: staged output refused: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
    }
  }
  // Each sandbox sees one workgroup, so only the sum across all of them says whether a pattern matched nothing; a
  // workgroup that reported nothing has already failed the run.
  if (everyWorkgroupReported) {
    for (const [pattern, count] of Object.entries(total.matchedByPattern)) {
      if (count === 0) total.failures.push(`pattern ${pattern}: matched nothing`);
    }
  }
  return total;
}
