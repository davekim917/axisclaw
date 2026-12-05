import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { allowSubprocess, enforceHermeticity } from '../src/test-hermeticity.js';

const SCRIPT = path.join(import.meta.dirname, 'ci-full-coverage-inputs.sh');
allowSubprocess(['bash']);
enforceHermeticity();

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

type Job = { name: string; run_attempt: number; conclusion: string; started_at: string; completed_at: string };

/**
 * A job as the jobs API's filter=all lists it. A rerun lists every job again under the new attempt; one it did not
 * rerun keeps the times of the attempt that ran it.
 */
function ran(name: string, attempts: number, ranIn = attempts, conclusion = 'success'): Job[] {
  return Array.from({ length: attempts }, (_, i) => {
    const times = Math.min(i + 1, ranIn);
    return {
      name,
      run_attempt: i + 1,
      conclusion: i + 1 >= ranIn ? conclusion : 'failure',
      started_at: `2026-12-03T0${times}:00:00Z`,
      completed_at: `2026-12-03T0${times}:05:00Z`,
    };
  });
}

/** A run's downloaded artifacts and its jobs API answer, in a fresh directory. */
function fixture(jobs: Job[], artifacts: Record<string, Record<string, string>>, totalCount = jobs.length) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-inputs-'));
  roots.push(root);
  fs.writeFileSync(path.join(root, 'jobs.json'), JSON.stringify({ total_count: totalCount, jobs }));
  for (const [artifact, files] of Object.entries(artifacts)) {
    fs.mkdirSync(path.join(root, 'reports', artifact), { recursive: true });
    for (const [name, body] of Object.entries(files))
      fs.writeFileSync(path.join(root, 'reports', artifact, name), body);
  }
  const pick = (mode: 'host' | 'container') => {
    const dest = path.join(root, 'out');
    const result = spawnSync('bash', [SCRIPT, mode, path.join(root, 'jobs.json'), path.join(root, 'reports'), dest], {
      encoding: 'utf8',
    });
    const picked = fs.existsSync(dest)
      ? Object.fromEntries(fs.readdirSync(dest).map((name) => [name, fs.readFileSync(path.join(dest, name), 'utf8')]))
      : {};
    return { status: result.status, stdout: result.stdout, picked };
  };
  return { pick };
}

describe('host blob reports', () => {
  it('takes a rerun shard from its rerun and every other shard from the attempt that ran it', () => {
    const { pick } = fixture([...ran('host-tests (1)', 2, 1), ...ran('host-tests (2)', 2, 2), ...ran('static', 2, 1)], {
      'host-tests-blob-1-1': { 'blob-1-2.json': 'shard 1, attempt 1' },
      'host-tests-blob-2-1': { 'blob-2-2.json': 'shard 2, attempt 1' },
      'host-tests-blob-2-2': { 'blob-2-2.json': 'shard 2, attempt 2' },
    });

    expect(pick('host')).toMatchObject({
      status: 0,
      picked: { 'blob-1-2.json': 'shard 1, attempt 1', 'blob-2-2.json': 'shard 2, attempt 2' },
    });
  });

  it("fails when a rerun shard's artifact is missing, though an earlier attempt's is there", () => {
    const { pick } = fixture([...ran('host-tests (1)', 2, 1), ...ran('host-tests (2)', 2, 2)], {
      'host-tests-blob-1-1': { 'blob-1-2.json': 'shard 1, attempt 1' },
      'host-tests-blob-2-1': { 'blob-2-2.json': 'shard 2, attempt 1' },
    });

    const result = pick('host');
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('host-tests (2) last ran in attempt 2');
  });

  it.each<[string, Job[], Record<string, Record<string, string>>, string, number?]>([
    [
      'a shard is missing from the matrix',
      [...ran('host-tests (1)', 1), ...ran('host-tests (3)', 1)],
      {
        'host-tests-blob-1-1': { 'blob-1-3.json': '' },
        'host-tests-blob-2-1': { 'blob-2-3.json': '' },
        'host-tests-blob-3-1': { 'blob-3-3.json': '' },
      },
      'the host-tests jobs are shards 1 3',
    ],
    [
      "a blob was written for another matrix size than the jobs API's",
      [...ran('host-tests (1)', 1), ...ran('host-tests (2)', 1)],
      { 'host-tests-blob-1-1': { 'blob-1-3.json': '' }, 'host-tests-blob-2-1': { 'blob-2-3.json': '' } },
      'blob-1-2.json is missing',
    ],
    [
      "a shard's latest attempt did not succeed",
      [...ran('host-tests (1)', 1), ...ran('host-tests (2)', 2, 2, 'failure')],
      {
        'host-tests-blob-1-1': { 'blob-1-2.json': '' },
        'host-tests-blob-2-1': { 'blob-2-2.json': '' },
        'host-tests-blob-2-2': { 'blob-2-2.json': '' },
      },
      'host-tests (2) ended failure in attempt 2',
    ],
    [
      'the jobs API answered one page of several',
      [...ran('host-tests (1)', 1)],
      { 'host-tests-blob-1-1': { 'blob-1-1.json': '' } },
      'cannot read the jobs',
      101,
    ],
  ])('fails when %s', (_case, jobs, artifacts, message, totalCount) => {
    const result = fixture(jobs, artifacts, totalCount).pick('host');

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(message);
  });
});

describe('container coverage', () => {
  it("takes lcov.info from the attempt that last ran the container job, not a later one's copy", () => {
    const { pick } = fixture(ran('container-tests', 3, 2), {
      'container-coverage-1': { 'lcov.info': 'attempt 1' },
      'container-coverage-2': { 'lcov.info': 'attempt 2' },
    });

    expect(pick('container')).toMatchObject({ status: 0, picked: { 'lcov.info': 'attempt 2' } });
  });

  it("fails when the latest run's lcov.info is missing, though an earlier attempt's is there", () => {
    const { pick } = fixture(ran('container-tests', 2, 2), { 'container-coverage-1': { 'lcov.info': 'attempt 1' } });

    const result = pick('container');
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('container-tests last ran in attempt 2');
  });
});
