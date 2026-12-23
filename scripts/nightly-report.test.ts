import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

// Runs the report step's own shell from ci-full.yml against a stub gh. The stub answers the jobs API and the issue search
// from fixtures (the step's own jq reads both), and logs the issue it would create or comment on.
const workflow = parseYaml(
  fs.readFileSync(path.join(import.meta.dirname, '..', '.github', 'workflows', 'ci-full.yml'), 'utf8'),
) as { jobs: { report: { needs: string[]; if: string; steps: { run: string }[] } } & Record<string, unknown> };
const reportScript = workflow.jobs.report.steps[0].run;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const STUB = `#!/bin/sh
jq_filter=''
prev=''
for arg in "$@"; do
  [ "$prev" = --jq ] && jq_filter=$arg
  prev=$arg
done
case "$1 $2" in
  'api '*)
    [ -n "$JOBS_FAIL" ] && exit 1
    page=$(printf '%s' "$2" | sed -nE 's/.*[?&]page=([0-9]+).*/\\1/p')
    if [ -f "$STUB_DIR/jobs-page-\${page:-1}.json" ]; then src="$STUB_DIR/jobs-page-\${page:-1}.json"
    elif [ "\${page:-1}" = 1 ]; then src="$STUB_DIR/jobs.json"
    else printf '{"total_count":%s,"jobs":[]}' "$(jq .total_count "$STUB_DIR/jobs.json")"; exit 0
    fi
    if [ -n "$jq_filter" ]; then jq -r "$jq_filter" "$src"; else cat "$src"; fi ;;
  'issue list')
    jq -r "$jq_filter" "$STUB_DIR/issues.json" ;;
  *) printf '%s\\n' "$@" >> "$STUB_DIR/action.log" ;;
esac
`;

type Step = { name: string; conclusion: string };
type Job = { name: string; conclusion: string; steps: Step[] };

const passed = (name: string): Step => ({ name, conclusion: 'success' });
const failed = (name: string): Step => ({ name, conclusion: 'failure' });
const skipped = (name: string): Step => ({ name, conclusion: 'skipped' });

// A green run as the jobs API lists it: matrix jobs carry their matrix value in the name.
const GREEN: Job[] = [
  { name: 'static', conclusion: 'success', steps: [passed('Lint')] },
  { name: 'host-tests (1)', conclusion: 'success', steps: [passed('Host tests')] },
  { name: 'host-tests (2)', conclusion: 'success', steps: [passed('Host tests')] },
  {
    name: 'container-tests',
    conclusion: 'success',
    steps: [passed('Container tests'), passed('Container live-path tests')],
  },
  {
    name: 'sandbox-tests',
    conclusion: 'success',
    steps: [passed('Build the agent image'), passed('Real-container tests')],
  },
  { name: 'shell-suites (1)', conclusion: 'success', steps: [passed('Shell suites')] },
  { name: 'skill-python', conclusion: 'success', steps: [passed('Skill Python tests')] },
  { name: 'bookkeeping', conclusion: 'success', steps: [passed('Drift tests')] },
  {
    name: 'coverage',
    conclusion: 'success',
    steps: [passed('Merge host coverage'), passed('Risk-path coverage ratchet')],
  },
];

/** GREEN with the named jobs replaced. */
function jobsWith(changes: Record<string, Partial<Job>>): Job[] {
  for (const name of Object.keys(changes)) if (!GREEN.some((job) => job.name === name)) throw new Error(name);
  return GREEN.map((job) => ({ ...job, ...changes[job.name] }));
}

const MARKER = '<!-- nightly-report -->';

const RATCHET_ONLY = {
  conclusion: 'failure',
  steps: [passed('Merge host coverage'), failed('Risk-path coverage ratchet')],
};

const REPORT_JOB = {
  name: 'report',
  steps: [{ name: 'Open, update or close the red-nightly issue', conclusion: null }],
};

const isMatrix = (name: string): boolean =>
  Boolean((workflow.jobs[name] as { strategy?: { matrix?: unknown } } | undefined)?.strategy?.matrix);

/** `toJSON(needs)` for a run whose matrix jobs are GREEN's: each matrix need reports its shard count. */
function needsJson(outputs: Record<string, Record<string, string>> = {}): string {
  return JSON.stringify(
    Object.fromEntries(
      workflow.jobs.report.needs.map((name) => [
        name,
        {
          result: 'success',
          outputs:
            outputs[name] ??
            (isMatrix(name) ? { shards: String(GREEN.filter((job) => job.name.startsWith(`${name} (`)).length) } : {}),
        },
      ]),
    ),
  );
}

function run(
  jobs: Job[],
  opts: {
    jobsFail?: boolean;
    /** Open issues by number. */
    openIssues?: Record<number, string>;
    /** The open issues a person filed: their body does not start with the report's marker. */
    byPerson?: number[];
    results?: string;
    /** The total_count the API claims, when it differs from the jobs returned. */
    totalCount?: number;
    /** The pages the API returns instead, each with the total_count it claims (else the jobs listed). */
    pages?: { jobs: Job[]; totalCount?: number }[];
    withReport?: boolean;
    /** Needs outputs that replace the matrix shard counts `needsJson` derives. */
    needsOutputs?: Record<string, Record<string, string>>;
  } = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightly-report-'));
  roots.push(dir);
  fs.writeFileSync(path.join(dir, 'gh'), STUB, { mode: 0o755 });
  const listed = opts.withReport === false ? jobs : [...jobs, REPORT_JOB];
  const totalCount = opts.totalCount ?? listed.length;
  fs.writeFileSync(path.join(dir, 'jobs.json'), JSON.stringify({ total_count: totalCount, jobs: listed }));
  opts.pages?.forEach((page, i) =>
    fs.writeFileSync(
      path.join(dir, `jobs-page-${i + 1}.json`),
      JSON.stringify({ total_count: page.totalCount ?? totalCount, jobs: page.jobs }),
    ),
  );
  fs.writeFileSync(
    path.join(dir, 'issues.json'),
    JSON.stringify(
      Object.entries(opts.openIssues ?? {}).map(([number, title]) => ({
        number: Number(number),
        title,
        body: opts.byPerson?.includes(Number(number)) ? `Seen again.\n\n> ${MARKER}` : `${MARKER}\nRed.`,
      })),
    ),
  );
  const result = spawnSync('bash', ['-c', reportScript], {
    env: {
      PATH: `${dir}:${process.env.PATH}`,
      STUB_DIR: dir,
      JOBS_FAIL: opts.jobsFail ? '1' : '',
      GITHUB_REPOSITORY: 'example/repo',
      GITHUB_RUN_ID: '1',
      GITHUB_RUN_ATTEMPT: '1',
      RUN_URL: 'https://example.invalid/run/1',
      RESULTS: opts.results ?? 'static=success, host-tests=success',
      NEEDS_JSON: needsJson(opts.needsOutputs),
      MATRIX_NEEDS: (workflow.jobs.report.steps[0] as { env?: Record<string, string> }).env?.MATRIX_NEEDS ?? '',
    },
    encoding: 'utf8',
  });
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  const log = path.join(dir, 'action.log');
  return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trimEnd().split('\n') : [];
}

type Needs = Record<string, 'success' | 'failure' | 'cancelled' | 'skipped'>;

// Evaluates the report job's `if:` the way Actions does for the subset it uses: string literals, `==`/`!=`,
// `!`, `&&`/`||`, parentheses, `needs.<job>.result`, `github.event_name`, and the always/success/failure
// status functions. Anything else throws, so a condition outside that subset cannot pass by being misread. A
// condition with no status function gets Actions' implicit `success() &&` in front, so a red need skips it.
function reportRuns(needs: Needs, eventName: string): boolean {
  const source = workflow.jobs.report.if.trim().replace(/^\$\{\{([\s\S]*)\}\}$/, '$1');
  const results = Object.values(needs);
  const tokens = source.match(/'[^']*'|&&|\|\||==|!=|[()!]|[A-Za-z_][\w.-]*(?:\(\))?|\S/g) ?? [];
  let pos = 0;
  const value = (token: string): string | boolean => {
    if (token.startsWith("'")) return token.slice(1, -1);
    if (token === 'always()') return true;
    if (token === 'success()') return results.every((r) => r === 'success');
    if (token === 'failure()') return results.includes('failure');
    if (token === 'github.event_name') return eventName;
    const need = /^needs\.([\w-]+)\.result$/.exec(token);
    if (need && need[1] in needs) return needs[need[1]];
    throw new Error(`report if: cannot evaluate ${token}`);
  };
  const primary = (): string | boolean => {
    const token = tokens[pos++];
    if (token === '!') return !primary();
    if (token === '(') {
      const inner = or();
      if (tokens[pos++] !== ')') throw new Error('report if: unbalanced parentheses');
      return inner;
    }
    return value(token);
  };
  const comparison = (): string | boolean => {
    const left = primary();
    if (tokens[pos] !== '==' && tokens[pos] !== '!=') return left;
    const equal = tokens[pos++] === '==';
    return (left === primary()) === equal;
  };
  const and = (): string | boolean => {
    let left = comparison();
    while (tokens[pos] === '&&') {
      pos++;
      const right = comparison();
      left = Boolean(left) && Boolean(right);
    }
    return left;
  };
  const or = (): string | boolean => {
    let left = and();
    while (tokens[pos] === '||') {
      pos++;
      const right = and();
      left = Boolean(left) || Boolean(right);
    }
    return left;
  };
  const result = or();
  if (pos !== tokens.length) throw new Error(`report if: unexpected ${tokens[pos]}`);
  const hasStatusFunction = tokens.some((token) => ['always()', 'success()', 'failure()'].includes(token));
  return (hasStatusFunction || results.every((r) => r === 'success')) && Boolean(result);
}

describe('when the nightly report job runs', () => {
  it('waits on every other job, so none can go red or time out without the alarm', () => {
    const others = Object.keys(workflow.jobs).filter((name) => name !== 'report');

    expect([...workflow.jobs.report.needs].sort()).toEqual(others.sort());
  });

  const declared = workflow.jobs.report.needs;
  const green: Needs = Object.fromEntries(declared.map((name) => [name, 'success']));
  const oneRed = declared.flatMap((name) =>
    (['failure', 'cancelled', 'skipped'] as const).map((result): [string, Needs] => [
      `${name} ended ${result}`,
      { ...green, [name]: result },
    ]),
  );

  it.each(oneRed)('runs on a schedule when only %s', (_case, needs) => {
    expect(reportRuns(needs, 'schedule')).toBe(true);
  });

  it.each<[string, Needs, string, boolean]>([
    ['every job passed on a schedule, since the job itself reads each job', green, 'schedule', true],
    ['host-tests failed on a dispatched branch run', { ...green, 'host-tests': 'failure' }, 'workflow_dispatch', false],
  ])('%s', (_case, needs, eventName, runs) => {
    expect(reportRuns(needs, eventName)).toBe(runs);
  });
});

describe('the nightly report job', () => {
  it('posts nothing when every need and every job succeeded', () => {
    expect(run(GREEN)).toEqual([]);
  });

  it('closes both of its open issues on a green night, and no other', () => {
    const actions = run(GREEN, {
      openIssues: {
        7: 'Nightly CI is red on main: flaky host test',
        41: 'Nightly coverage ratchet is red on main',
        42: 'Nightly CI is red on main',
      },
    }).join(' ');
    expect(actions).toMatch(/^issue close 42 .*issue close 41 /);
    expect(actions).not.toContain('close 7 ');
    expect(actions).toContain('https://example.invalid/run/1');
  });

  it('leaves an issue a person filed under its title alone, on a green night and a red one', () => {
    const issues = { openIssues: { 42: 'Nightly CI is red on main' }, byPerson: [42] };
    expect(run(GREEN, issues)).toEqual([]);

    const red = run(jobsWith({ static: { conclusion: 'failure', steps: [failed('Lint')] } }), {
      ...issues,
      results: 'static=failure',
    });
    expect(red.slice(0, 2)).toEqual(['issue', 'create']);
    expect(red[red.indexOf('--body') + 1]).toBe(MARKER);
  });

  it('reads every page of the jobs list before calling the night green', () => {
    const listed = [...GREEN, REPORT_JOB] as Job[];
    expect(run(GREEN, { pages: [{ jobs: listed.slice(0, 4) }, { jobs: listed.slice(4) }] })).toEqual([]);
  });

  it('names in MATRIX_NEEDS exactly the jobs the workflow gives a matrix', () => {
    const env = (workflow.jobs.report.steps[0] as { env?: Record<string, string> }).env ?? {};

    expect((env.MATRIX_NEEDS ?? '').split(' ').filter(Boolean).sort()).toEqual(
      Object.keys(workflow.jobs).filter(isMatrix).sort(),
    );
  });

  it("declares every matrix job's shard count, which the report checks", () => {
    const matrixJobs = Object.keys(workflow.jobs).filter(isMatrix);

    expect(matrixJobs.length).toBeGreaterThan(0);
    for (const name of matrixJobs) {
      expect((workflow.jobs[name] as { outputs?: Record<string, string> }).outputs?.shards).toBe(
        '${{ strategy.job-total }}',
      );
    }
  });

  it.each<[string, Parameters<typeof run>[1] & { jobs: Job[] }]>([
    [
      'a matrix job was cancelled while its needs result read success',
      { jobs: jobsWith({ 'shell-suites (1)': { conclusion: 'cancelled', steps: [] } }) },
    ],
    ['the jobs API cannot be read', { jobs: GREEN, jobsFail: true }],
    ['the jobs API returned no jobs', { jobs: [], withReport: false }],
    ['the jobs list is shorter than its total_count', { jobs: GREEN, totalCount: GREEN.length + 4 }],
    [
      'a job the report waits on is missing from the list',
      { jobs: GREEN.filter((job) => job.name !== 'skill-python') },
    ],
    [
      'an empty later page claims a total_count that fits the jobs already read',
      {
        jobs: GREEN,
        pages: [
          { jobs: [...GREEN, REPORT_JOB] as Job[], totalCount: GREEN.length + 2 },
          { jobs: [], totalCount: GREEN.length + 1 },
        ],
      },
    ],
    [
      "a later page's total_count disagrees with the first page's",
      {
        jobs: GREEN,
        pages: [
          { jobs: GREEN.slice(0, 4), totalCount: GREEN.length + 1 },
          { jobs: [...GREEN.slice(4), REPORT_JOB] as Job[], totalCount: GREEN.length + 2 },
        ],
      },
    ],
    ['a matrix shard is missing from the list', { jobs: GREEN.filter((job) => job.name !== 'host-tests (2)') }],
    ['a matrix need reports no shard count', { jobs: GREEN, needsOutputs: { 'host-tests': {} } }],
    [
      'a matrix need reports no shard count and the list holds one bare job of its name',
      {
        jobs: jobsWith({ 'shell-suites (1)': { name: 'shell-suites' } }),
        needsOutputs: { 'shell-suites': {} },
      },
    ],
    [
      'a matrix need reports zero shards and the list holds none',
      {
        jobs: GREEN.filter((job) => !job.name.startsWith('shell-suites')),
        needsOutputs: { 'shell-suites': { shards: '0' } },
      },
    ],
    [
      'a matrix need reports a shard count that is not a number',
      { jobs: GREEN, needsOutputs: { 'shell-suites': { shards: '1x' } } },
    ],
    [
      'a matrix need has a bare job beside its shards',
      { jobs: [...GREEN, { name: 'shell-suites', conclusion: 'success', steps: [] }] },
    ],
    ['a plain need is listed as a shard', { jobs: jobsWith({ static: { name: 'static (1)' } }) }],
  ])('opens the main issue when every need read success but %s', (_case, { jobs, ...opts }) => {
    expect(run(jobs, opts)).toContain('Nightly CI is red on main');
  });

  it('names a failed agent image build as infrastructure, not a test failure', () => {
    const action = run(
      jobsWith({
        'sandbox-tests': {
          conclusion: 'failure',
          steps: [failed('Build the agent image'), skipped('Real-container tests')],
        },
      }),
    );

    expect(action).toContain('Nightly CI is red on main');
    expect(action.find((line) => line.includes('did not succeed:'))).toMatch(
      /^agent image build failed twice \(infrastructure or a Dockerfile break; see the build log\), step "sandbox-tests: Build the agent image"; the real-container tests did not run\. /,
    );
  });

  it('names real-container tests skipped on the self-hosted lane as NOT RUN, never green', () => {
    const action = run(jobsWith({ 'sandbox-tests': { conclusion: 'skipped', steps: [] } }), {
      results: 'static=success, host-tests=success, sandbox-tests=skipped',
    });

    expect(action.slice(0, 2)).toEqual(['issue', 'create']);
    expect(action).toContain('Nightly CI is red on main');
    expect(action.find((line) => line.includes('did not succeed:'))).toMatch(
      /^sandbox tests NOT RUN \(Jog lane unavailable\): the real-container tests did not run this night\. /,
    );
  });

  it('does not call a cancelled image build a failed one', () => {
    const action = run(
      jobsWith({
        'sandbox-tests': {
          conclusion: 'cancelled',
          steps: [{ name: 'Build the agent image', conclusion: 'cancelled' }],
        },
      }),
    );

    expect(action.find((line) => line.includes('did not succeed:'))).not.toContain('image build failed');
  });

  it('reports a failed real-container test as a failure, not as infrastructure', () => {
    const action = run(
      jobsWith({ 'sandbox-tests': { conclusion: 'failure', steps: [failed('Real-container tests')] } }),
    );

    expect(action.find((line) => line.includes('did not succeed:'))).not.toContain('infrastructure');
  });

  it('opens the coverage issue when the coverage ratchet is the only failed step', () => {
    const action = run(jobsWith({ coverage: RATCHET_ONLY }));

    expect(action.slice(0, 2)).toEqual(['issue', 'create']);
    expect(action).toContain('Nightly coverage ratchet is red on main');
    expect(action.find((line) => line.includes('did not succeed:'))).toContain(
      'steps that did not succeed: coverage: Risk-path coverage ratchet (failure).',
    );
  });

  it.each<[string, { jobs: Job[]; jobsFail?: boolean; results?: string }]>([
    [
      'a test step failed too',
      {
        jobs: jobsWith({
          'host-tests (2)': { conclusion: 'failure', steps: [failed('Host tests')] },
          coverage: { conclusion: 'failure', steps: [failed('Risk-path coverage ratchet NOT RUN')] },
        }),
      },
    ],
    ['the jobs API cannot be read', { jobs: jobsWith({ coverage: RATCHET_ONLY }), jobsFail: true }],
    [
      'the bookkeeping job was cancelled',
      { jobs: jobsWith({ coverage: RATCHET_ONLY, bookkeeping: { conclusion: 'cancelled', steps: [] } }) },
    ],
    [
      'a host-tests shard timed out',
      { jobs: jobsWith({ coverage: RATCHET_ONLY, 'host-tests (1)': { conclusion: 'timed_out' } }) },
    ],
    [
      'a host-tests shard reached its timeout-minutes, which the jobs API reports as cancelled',
      {
        jobs: jobsWith({
          coverage: RATCHET_ONLY,
          'host-tests (1)': { conclusion: 'cancelled', steps: [{ name: 'Host tests', conclusion: 'cancelled' }] },
        }),
      },
    ],
    [
      'a shell-suites job failed with no recorded steps',
      { jobs: jobsWith({ coverage: RATCHET_ONLY, 'shell-suites (1)': { conclusion: 'failure', steps: [] } }) },
    ],
    [
      'another step was cancelled',
      {
        jobs: jobsWith({
          coverage: RATCHET_ONLY,
          'container-tests': {
            conclusion: 'success',
            steps: [passed('Container tests'), { name: 'Container live-path tests', conclusion: 'cancelled' }],
          },
        }),
      },
    ],
    [
      "a shard that failed in an earlier attempt is missing from this attempt's jobs",
      {
        jobs: jobsWith({ coverage: RATCHET_ONLY }).filter((job) => !job.name.startsWith('host-tests')),
        results: 'static=success, host-tests=failure, coverage=failure',
      },
    ],
  ])('opens the main issue when %s', (_case, { jobs, jobsFail, results }) => {
    const action = run(jobs, { jobsFail, results });

    expect(action).toContain('Nightly CI is red on main');
    expect(action).not.toContain('Nightly coverage ratchet is red on main');
  });

  it('comments on the open issue its title finds instead of opening another', () => {
    const action = run(jobsWith({ 'host-tests (1)': { conclusion: 'failure', steps: [failed('Host tests')] } }), {
      openIssues: { 41: 'Nightly coverage ratchet is red on main', 42: 'Nightly CI is red on main' },
    });

    expect(action.slice(0, 3)).toEqual(['issue', 'comment', '42']);
  });
});
