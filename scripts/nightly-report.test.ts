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
    if [ -n "$jq_filter" ]; then jq -r "$jq_filter" "$STUB_DIR/jobs.json"; else cat "$STUB_DIR/jobs.json"; fi ;;
  'issue list')
    jq -r "$jq_filter" "$STUB_DIR/issues.json" ;;
  *) printf '%s\\n' "$@" > "$STUB_DIR/action.log" ;;
esac
`;

type Step = { name: string; conclusion: string };

interface Jobs {
  correctness?: string;
  bookkeeping?: string;
  bookkeepingSteps?: Step[];
  shellSuites?: string;
  shellSuitesSteps?: Step[];
}

function run(steps: Step[], opts: { jobsFail?: boolean; openIssue?: number; jobs?: Jobs } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightly-report-'));
  roots.push(dir);
  fs.writeFileSync(path.join(dir, 'gh'), STUB, { mode: 0o755 });
  fs.writeFileSync(
    path.join(dir, 'jobs.json'),
    JSON.stringify({
      jobs: [
        { name: 'correctness', conclusion: opts.jobs?.correctness ?? 'failure', steps },
        {
          name: 'bookkeeping',
          conclusion: opts.jobs?.bookkeeping ?? 'success',
          steps: opts.jobs?.bookkeepingSteps ?? [{ name: 'Drift tests', conclusion: 'success' }],
        },
        {
          name: 'shell-suites',
          conclusion: opts.jobs?.shellSuites ?? 'success',
          steps: opts.jobs?.shellSuitesSteps ?? [{ name: 'Shell suites', conclusion: 'success' }],
        },
        { name: 'report', steps: [{ name: 'Open or update the red-nightly issue', conclusion: null }] },
      ],
    }),
  );
  fs.writeFileSync(path.join(dir, 'issues.json'), JSON.stringify(opts.openIssue ? [{ number: opts.openIssue }] : []));
  const result = spawnSync('bash', ['-c', reportScript], {
    env: {
      PATH: `${dir}:${process.env.PATH}`,
      STUB_DIR: dir,
      JOBS_FAIL: opts.jobsFail ? '1' : '',
      GITHUB_REPOSITORY: 'example/repo',
      GITHUB_RUN_ID: '1',
      GITHUB_RUN_ATTEMPT: '1',
      RUN_URL: 'https://example.invalid/run/1',
      CORRECTNESS: 'failure',
      SHELL_SUITES: opts.jobs?.shellSuites ?? 'success',
      BOOKKEEPING: 'success',
    },
    encoding: 'utf8',
  });
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  return fs.readFileSync(path.join(dir, 'action.log'), 'utf8').trimEnd().split('\n');
}

const passed = (name: string): Step => ({ name, conclusion: 'success' });
const failed = (name: string): Step => ({ name, conclusion: 'failure' });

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
    ['every job passed on a schedule', green, 'schedule', false],
    ['correctness failed on a dispatched branch run', { ...green, correctness: 'failure' }, 'workflow_dispatch', false],
  ])('%s', (_case, needs, eventName, runs) => {
    expect(reportRuns(needs, eventName)).toBe(runs);
  });
});

describe('the nightly report job', () => {
  it('opens the coverage issue when the coverage ratchet is the only failed step', () => {
    const action = run([passed('Host tests'), passed('Container tests'), failed('Risk-path coverage ratchet')]);

    expect(action.slice(0, 2)).toEqual(['issue', 'create']);
    expect(action).toContain('Nightly coverage ratchet is red on main');
    expect(action.find((line) => line.includes('did not succeed:'))).toContain(
      'steps that did not succeed: correctness: Risk-path coverage ratchet (failure).',
    );
  });

  const ratchetOnly = [passed('Host tests'), passed('Container tests'), failed('Risk-path coverage ratchet')];
  it.each<[string, { steps: Step[]; jobsFail?: boolean; jobs?: Jobs }]>([
    ['a test step failed too', { steps: [failed('Host tests'), failed('Risk-path coverage ratchet NOT RUN')] }],
    ['the jobs API cannot be read', { steps: ratchetOnly, jobsFail: true }],
    [
      'the bookkeeping job was cancelled',
      { steps: ratchetOnly, jobs: { bookkeeping: 'cancelled', bookkeepingSteps: [] } },
    ],
    ['the correctness job timed out', { steps: ratchetOnly, jobs: { correctness: 'timed_out' } }],
    [
      'the correctness job reached its timeout-minutes, which the jobs API reports as cancelled',
      { steps: [{ name: 'Host tests', conclusion: 'cancelled' }], jobs: { correctness: 'cancelled' } },
    ],
    [
      'the shell-suites job failed with no recorded steps',
      { steps: ratchetOnly, jobs: { shellSuites: 'failure', shellSuitesSteps: [] } },
    ],
    [
      'another step was cancelled',
      { steps: [...ratchetOnly, { name: 'Container live-path tests', conclusion: 'cancelled' }] },
    ],
  ])('opens the main issue when %s', (_case, { steps, jobsFail, jobs }) => {
    const action = run(steps, { jobsFail, jobs });

    expect(action).toContain('Nightly CI is red on main');
    expect(action).not.toContain('Nightly coverage ratchet is red on main');
  });

  it('comments on the open issue its title finds instead of opening another', () => {
    const action = run([failed('Host tests')], { openIssue: 42 });

    expect(action.slice(0, 3)).toEqual(['issue', 'comment', '42']);
  });
});
