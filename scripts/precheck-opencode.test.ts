/**
 * The pre-check is the cheap pass that runs BEFORE a scarce reviewer round, so
 * its two failure modes are both "looks like it worked": a hang that never
 * returns, and a clean exit with nothing to show. Neither is visible from
 * reading the script — both were found by running it — so they are pinned here.
 *
 * Shell scripts are tested the way `codex-review.test.ts` tests its helper:
 * spawn bash with a stub `bin/` ahead of PATH, so nothing reaches the network.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { DEFAULT_OPENCODE_MODEL } from '../src/providers/default-models.js';
import { allowSubprocess, enforceHermeticity } from '../src/test-hermeticity.js';

// `git` is spawned to build the fixture repositories the confinement tests
// need, and the script itself shells out to the real `git` for its
// inside-a-repository check — that check is the behaviour under test, so it is
// deliberately not stubbed.
allowSubprocess(['bash', 'git']);
enforceHermeticity();

const SCRIPT = path.resolve('container/skills/pr-review-loop/scripts/precheck-opencode.sh');
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/**
 * A scratch root with a stub `gh` (PR body + diff, no network), and stubs for
 * the managed launcher (`bun`, whose `available` answers $STUB_AVAILABLE) and
 * the 1.x `opencode`, whose behaviour the caller chooses. `opencodeBody` is
 * the body of each agent stub; it may print, exit non-zero, or do nothing at
 * all. The stub that runs records its name, arguments and starting directory.
 */
function tempRoot(
  opencodeBody: string,
  diffBytes = 200,
  agents: readonly ('bun' | 'opencode')[] = ['bun', 'opencode'],
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'precheck-test-'));
  roots.push(root);
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, 'gh'),
    `#!/usr/bin/env bash
# \`pr diff\` prints a diff; \`pr view\` prints the body. Nothing goes out.
case "$*" in
  *"pr diff"*) printf 'd%.0s' {1..${diffBytes}}; echo ;;
  *) echo "TITLE: a title"; echo; echo "BODY:"; echo "a body" ;;
esac
exit 0
`,
    { mode: 0o755 },
  );
  for (const agent of agents)
    fs.writeFileSync(
      path.join(bin, agent),
      `#!/usr/bin/env bash\n${agent === 'bun' ? '[ "$2" = available ] && case " $* " in *" --model ${STUB_WITHHELD:-none}/"*) exit 1 ;; *) exit "${STUB_AVAILABLE:-0}" ;; esac\n' : ''}` +
        `printf '%s\\n' "$*" > "$OPENCODE_ARGS"\nprintf '%s' "$PWD" > "$OPENCODE_ARGS.cwd"\n` +
        `printf '%s' ${agent} > "$OPENCODE_ARGS.agent"\n` +
        // The launcher runs with --format json: each line it prints becomes a text event unless it already is an event.
        (agent === 'bun'
          ? `{ ${opencodeBody}\n} | while IFS= read -r line || [ -n "$line" ]; do case "$line" in '{'*) printf '%s\\n' "$line" ;; *) jq -cn --arg t "$line" '{type: "text", part: {text: $t}}' ;; esac; done\nexit "\${PIPESTATUS[0]}"\n`
          : `${opencodeBody}\n`),
      { mode: 0o755 },
    );
  const launcher = path.join(root, 'opencode2-headless.ts');
  fs.writeFileSync(launcher, '');
  return { root, bin, launcher, argsFile: path.join(root, 'opencode-args') };
}

function run(
  opencodeBody: string,
  args: string[] = ['--pr', '1'],
  env: Record<string, string> = {},
  diffBytes = 200,
  agents?: readonly ('bun' | 'opencode')[],
) {
  const { root, bin, launcher, argsFile } = tempRoot(opencodeBody, diffBytes, agents);
  const { PATH: tail = process.env.PATH ?? '', ...rest } = env;
  const result = spawnSync('bash', [SCRIPT, ...args], {
    cwd: root,
    encoding: 'utf8',
    // A parsing mutation that loops forever fails this test instead of hanging
    // the worker: spawnSync blocks, so vitest's own timeout cannot interrupt it.
    timeout: 20_000,
    env: {
      ...process.env,
      PATH: `${bin}:${tail}`,
      OPENCODE_ARGS: argsFile,
      PRECHECK_OPENCODE2: launcher,
      ...rest,
    },
  });
  return {
    ...result,
    root,
    launcher,
    opencodeArgs: fs.existsSync(argsFile) ? fs.readFileSync(argsFile, 'utf8') : null,
    agentCwd: fs.existsSync(argsFile + '.cwd') ? fs.readFileSync(argsFile + '.cwd', 'utf8') : null,
    agent: fs.existsSync(argsFile + '.agent') ? fs.readFileSync(argsFile + '.agent', 'utf8') : null,
  };
}

describe('argument parsing never spins on a missing value', () => {
  // `shift 2` with one argument left fails and shifts nothing, and the script
  // sets `-uo pipefail` without `-e`, so the loop used to re-read the same
  // argument until it was killed. `signal` is what a timeout kill looks like.
  it.each([
    ['a trailing --pr', ['--pr']],
    ['a trailing --repo', ['--pr', '1', '--repo']],
    ['a trailing --model', ['--pr', '1', '--model']],
  ])('refuses %s instead of hanging', (_case, args) => {
    const result = run('exit 0', args);
    expect(result.signal, 'the script hung and had to be killed').toBeNull();
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('needs a value');
  });

  it('still refuses an unknown argument', () => {
    const result = run('exit 0', ['--pr', '1', '--nonsense']);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('unknown argument');
  });
});

describe('an empty result is never reported as a pass', () => {
  it('refuses a run that exits 0 having printed nothing', () => {
    const result = run('exit 0');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('produced NO output');
  });

  it('refuses a run that prints only whitespace', () => {
    const result = run("printf '   \\n\\n'\nexit 0");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('produced NO output');
  });

  // The launcher's server logs to stderr whether or not the model answered.
  it('refuses a run whose only output is diagnostics on stderr, and still shows them', () => {
    // Without 1.x installed, so the 2.x result stands.
    const tail = (process.env.PATH ?? '')
      .split(':')
      .filter((dir) => !fs.existsSync(path.join(dir, 'opencode')))
      .join(':');
    const result = run("echo 'server diagnostic' >&2\nexit 0", ['--pr', '1'], { PATH: tail }, 200, ['bun']);
    expect(result.agent).toBe('bun');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('produced NO output');
    expect(result.stderr).toContain('server diagnostic');
  });

  it('propagates a non-zero exit rather than swallowing it', () => {
    const result = run("echo 'rate limited' >&2\nexit 7");
    expect(result.status).toBe(7);
    expect(result.stderr).toContain('is not a PASS');
  });

  it('passes real findings through on stdout and exits 0', () => {
    const result = run("echo '1. a finding at foo.ts:12'\nexit 0");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('a finding at foo.ts:12');
  });
});

describe('the agent never runs in the caller directory', () => {
  // The agent has write tools; started in a checkout it edits files there. OpenCode 2 has no `--dir`: the
  // directory it is started in is its project root.
  it('starts the agent in a scratch directory, not the cwd', () => {
    const result = run('echo findings\nexit 0');
    expect(result.agentCwd).not.toBeNull();
    expect(result.agentCwd).not.toBe(result.root);
    expect(path.relative(os.tmpdir(), result.agentCwd!).startsWith('precheck-opencode.')).toBe(true);
  });

  it('honours PRECHECK_DIR when a throwaway checkout is supplied', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'precheck-explicit-'));
    roots.push(dir);
    const result = run('echo findings\nexit 0', ['--pr', '1'], { PRECHECK_DIR: dir });
    expect(result.agentCwd).toBe(dir);
    expect(fs.existsSync(dir), 'a caller-supplied directory must not be deleted').toBe(true);
  });
});

describe('the agent runs through the managed OpenCode 2 launcher', () => {
  it.each([
    ['the fleet default at high effort', [], `${DEFAULT_OPENCODE_MODEL}#high`],
    ['a named model at high effort', ['--model', 'subq/subq-savant-latest'], 'subq/subq-savant-latest#high'],
    ['a named model at its own variant', ['--model', 'opencode-go/glm-5.4#max'], 'opencode-go/glm-5.4#max'],
  ])('runs %s', (_case, extra, model) => {
    const result = run('echo findings\nexit 0', ['--pr', '1', ...extra]);
    expect(result.status).toBe(0);
    expect(result.opencodeArgs?.startsWith(`${result.launcher} run --format json -m ${model} `)).toBe(true);
  });
});

// Removing OpenCode 1.x deletes the fallback and these cases with it (plan.md §7 Headless).
describe('until 1.x is removed, the 1.x CLI runs wherever the launcher cannot', () => {
  const missing = { PRECHECK_OPENCODE2: '/nonexistent/opencode2-headless.ts' };
  it.each([
    ['the launcher can run', [], {}, 'bun'],
    ['the launcher reports no policy or executable', [], { STUB_AVAILABLE: '1' }, 'opencode'],
    ['no launcher is installed (the host, an image before OpenCode 2)', [], missing, 'opencode'],
    ['a named model', ['--model', 'opencode-go/glm-5.4'], { STUB_AVAILABLE: '1' }, 'opencode'],
    [
      'the launcher withholds the named model',
      ['--model', 'opencode/deepseek-v4.1-flash'],
      { STUB_WITHHELD: 'opencode' },
      'opencode',
    ],
    [
      'the launcher withholds PRECHECK_MODEL',
      [],
      { STUB_WITHHELD: 'opencode', PRECHECK_MODEL: 'opencode/deepseek-v4.1-flash' },
      'opencode',
    ],
    ['the launcher offers the named model', ['--model', 'opencode-go/glm-5.4'], { STUB_WITHHELD: 'opencode' }, 'bun'],
  ])('%s', (_case, extra, env, agent) => {
    const result = run('echo findings\nexit 0', ['--pr', '1', ...extra], env);
    expect(result.status).toBe(0);
    expect(result.agent).toBe(agent);
    if (agent === 'bun') return;
    const model = extra.length ? extra[1] : 'opencode/deepseek-v4.1-flash';
    expect(result.opencodeArgs?.startsWith('run --dir ')).toBe(true);
    expect(result.opencodeArgs).toContain(` -m ${model} `);
    expect(result.opencodeArgs).not.toContain('#');
    expect(result.opencodeArgs).not.toContain(`--dir ${result.root} `);
    expect(result.stderr).toContain('running the 1.x opencode CLI');
  });

  it('refuses where neither can run', () => {
    // The host's own PATH may hold a real opencode; leave out every directory that does.
    const tail = (process.env.PATH ?? '')
      .split(':')
      .filter((dir) => !fs.existsSync(path.join(dir, 'opencode')))
      .join(':');
    const result = run('echo findings\nexit 0', ['--pr', '1'], { ...missing, PATH: tail }, 200, ['bun']);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('nor opencode can run here');
    expect(result.opencodeArgs).toBeNull();
  });
});

// Until the OpenCode 2 canary proves the Go credential reaches a 2.x call in every container (plan.md §7 Headless).
describe('a 2.x run that fails before the model answers falls through to 1.x', () => {
  const body = (launcher: string, cli: string) => `case "$0" in */bun) ${launcher} ;; *) ${cli} ;; esac`;
  it.each([
    [
      'a 401',
      `echo '{"type":"error","error":{"type":"provider.auth","message":"no key","status":401}}'; exit 1`,
      'exit 1, HTTP 401',
    ],
    [
      'a 403',
      `echo '{"type":"error","error":{"type":"provider.auth","message":"forbidden","status":403}}'; exit 1`,
      'exit 1, HTTP 403',
    ],
    ['a timeout', 'exit 124', 'exit 124'],
  ])('runs 1.x after %s and warns with the status', (_case, launcher, status) => {
    const result = run(body(launcher, "echo '1.x findings'; exit 0"));
    expect(result.status).toBe(0);
    expect(result.agent).toBe('opencode');
    expect(result.stdout).toContain('1.x findings');
    expect(result.stderr).toContain(
      `WARNING: OpenCode 2 failed before the model answered (${status}); running the 1.x opencode CLI instead`,
    );
    expect(result.opencodeArgs).toContain(` -m ${DEFAULT_OPENCODE_MODEL} `);
  });

  it('gives 1.x the model 2.x tried when none is named, not the 1.x default', () => {
    const result = run(body(`echo '{"type":"error","error":{"status":401}}'; exit 1`, "echo '1.x findings'; exit 0"));
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('HTTP 401');
    expect(result.opencodeArgs).toContain(` -m ${DEFAULT_OPENCODE_MODEL} `);
    expect(result.opencodeArgs).not.toContain('#');
  });

  it('gives 1.x the named model without its variant', () => {
    const result = run(body("echo 'Error: 401' >&2; exit 1", "echo '1.x findings'; exit 0"), [
      '--pr',
      '1',
      '--model',
      'opencode-go/glm-5.4#max',
    ]);
    expect(result.status).toBe(0);
    expect(result.opencodeArgs).toContain(' -m opencode-go/glm-5.4 ');
  });

  it('reports the 1.x result, never the fallthrough itself, as the outcome', () => {
    const result = run(
      body(`echo '{"type":"error","error":{"status":401}}'; exit 1`, "echo 'rate limited' >&2; exit 7"),
    );
    expect(result.status).toBe(7);
    expect(result.stderr).toContain('HTTP 401');
    expect(result.stderr).toContain('is not a PASS');
  });

  it('does not run 1.x after a 2.x run that answered', () => {
    const result = run(body("echo '2.x findings'; exit 0", "echo '1.x findings'; exit 0"));
    expect(result.status).toBe(0);
    expect(result.agent).toBe('bun');
    expect(result.stdout).toContain('2.x findings');
    expect(result.stdout).not.toContain('1.x findings');
    expect(result.stderr).not.toContain('WARNING');
  });
});

describe('the confinement cannot evaporate silently', () => {
  // `--dir` is advisory: it removes the mechanism (our checkout stops being the
  // agent's project root), it does not confine the process. That makes the
  // project root the whole guarantee, so a scratch directory that happens to
  // sit inside a repository — via TMPDIR, or a wrong PRECHECK_DIR — hands the
  // agent that repository and nothing says so. Refuse instead.
  function repoDir(extraInitArgs: string[] = []) {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'precheck-repo-'));
    roots.push(repo);
    const init = spawnSync('git', ['init', '-q', ...extraInitArgs, repo], { encoding: 'utf8', timeout: 20_000 });
    expect(init.status, init.stderr).toBe(0);
    return repo;
  }

  it('refuses a TMPDIR that puts the scratch dir inside a repository, leaving nothing behind', () => {
    const repo = repoDir();
    const before = fs.readdirSync(repo);
    const result = run('echo findings\nexit 0', ['--pr', '1'], { TMPDIR: repo });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('inside a git repository');
    expect(result.opencodeArgs, 'opencode must not have been started at all').toBeNull();
    // The refusal happens after mktemp, so the refusal path must clean up too.
    expect(fs.readdirSync(repo)).toEqual(before);
  });

  it('refuses a PRECHECK_DIR inside a repository', () => {
    const repo = repoDir();
    const inner = path.join(repo, 'nested');
    fs.mkdirSync(inner);
    const result = run('echo findings\nexit 0', ['--pr', '1'], { PRECHECK_DIR: inner });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('inside a git repository');
    expect(result.opencodeArgs).toBeNull();
  });

  // The two shapes with no work tree, which are the worst ones to fail open on:
  // the agent would get a working directory inside an object store, and no
  // `checkout` undoes that. `rev-parse --show-toplevel` detects neither — it
  // ERRORS ("must be run in a work tree"), which reads as "not a repo" — so the
  // predicate is `--git-dir`, which answers in all three shapes.
  it('refuses a TMPDIR inside the .git directory itself', () => {
    const repo = repoDir();
    const insideGitDir = path.join(repo, '.git', 'scratch');
    fs.mkdirSync(insideGitDir, { recursive: true });
    const result = run('echo findings\nexit 0', ['--pr', '1'], { TMPDIR: insideGitDir });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('inside a git repository');
    expect(result.opencodeArgs, 'opencode must never be handed a path inside an object store').toBeNull();
  });

  it('refuses a TMPDIR inside a bare repository', () => {
    const bare = repoDir(['--bare']);
    const result = run('echo findings\nexit 0', ['--pr', '1'], { TMPDIR: bare });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('inside a git repository');
    expect(result.opencodeArgs).toBeNull();
  });
});

describe('the scratch directory is always removed', () => {
  it('removes it on the normal path', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'precheck-tmpdir-'));
    roots.push(tmp);
    const result = run('echo findings\nexit 0', ['--pr', '1'], { TMPDIR: tmp });
    expect(result.status).toBe(0);
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  // Without the trap, a signal during a run that can last 900s leaked the
  // directory and whatever the agent had written into it. This has to signal
  // the real process — a stub that kills its own parent does not reach the
  // script (it runs inside a command substitution) and passes either way, which
  // is how the first version of this test managed to pass against a script with
  // the traps deleted.
  it('removes it when the run is killed by a signal', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'precheck-tmpdir-'));
    roots.push(tmp);
    // The sentinel lives outside TMPDIR so its existence does not count against
    // the emptiness assertion below.
    const { root, bin, launcher, argsFile } = tempRoot(`touch "$PWD/agent-wrote-this"\ntouch "$SENTINEL"\nsleep 3\n`);
    const sentinel = path.join(root, 'started');
    const child = spawn('bash', [SCRIPT, '--pr', '1'], {
      cwd: root,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        OPENCODE_ARGS: argsFile,
        PRECHECK_OPENCODE2: launcher,
        TMPDIR: tmp,
        SENTINEL: sentinel,
      },
    });
    const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
    const deadline = Date.now() + 15_000;
    while (!fs.existsSync(sentinel) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    expect(fs.existsSync(sentinel), 'the stub never started').toBe(true);
    expect(fs.readdirSync(tmp), 'the scratch dir should exist while the run is live').not.toEqual([]);

    // Signal bash itself, mid-run. With a TERM trap set, bash defers it until
    // the foreground command returns and then cleans up; with no trap, bash
    // takes SIGTERM's default action and dies on the spot, leaving the
    // directory and the agent's file behind — which is the difference this
    // asserts.
    child.kill('SIGTERM');
    await exited;
    expect(fs.readdirSync(tmp), 'the scratch dir and the agent output in it must be gone').toEqual([]);
  }, 25_000);
});

describe('a truncated diff is announced even though output is now captured', () => {
  // The capture added for the empty-output check takes opencode's stdout and
  // stderr; the script's own warnings must still reach the terminal.
  it('warns on stderr when the diff does not fit the prompt budget', () => {
    // Budget 9000 minus the stub body minus the 2000-byte headroom leaves ~6.9KB
    // for a 9KB diff, so it truncates.
    const result = run('echo findings\nexit 0', ['--pr', '1'], { PRECHECK_PROMPT_BUDGET: '9000' }, 9000);
    expect(result.stderr).toContain('THIS PRE-CHECK SAW A PARTIAL DIFF');
    expect(result.status).toBe(0);
  });
});
