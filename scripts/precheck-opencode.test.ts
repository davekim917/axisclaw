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
 * A scratch root with a stub `gh` (PR body + diff, no network), and a stub for
 * the managed launcher (`bun`, whose `available` answers $STUB_AVAILABLE).
 * `agentBody` is the body of the run; it may print, exit non-zero, or do
 * nothing at all. The stub records its arguments and starting directory.
 */
function tempRoot(agentBody: string, diffBytes = 200) {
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
  fs.writeFileSync(
    path.join(bin, 'bun'),
    `#!/usr/bin/env bash
if [ "$2" = available ]; then
  case " $* " in *" --model \${STUB_WITHHELD:-none}/"*) echo 'policy offers no provider' >&2; exit 1 ;; esac
  [ "\${STUB_AVAILABLE:-0}" = 0 ] || echo 'no managed policy' >&2
  exit "\${STUB_AVAILABLE:-0}"
fi
printf '%s\\n' "$*" > "$OPENCODE_ARGS"
printf '%s' "$PWD" > "$OPENCODE_ARGS.cwd"
# The launcher runs with --format json: each line it prints becomes a text event unless it already is an event.
{ ${agentBody}
} | while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in '{'*) printf '%s\\n' "$line" ;; *) jq -cn --arg t "$line" '{type: "text", part: {text: $t}}' ;; esac
done
exit "\${PIPESTATUS[0]}"
`,
    { mode: 0o755 },
  );
  // The operator's own OpenCode, as the host has it on PATH.
  fs.writeFileSync(
    path.join(bin, 'opencode'),
    '#!/usr/bin/env bash\necho "$*" > "$OPENCODE_ARGS.bare"\necho findings\n',
    {
      mode: 0o755,
    },
  );
  const launcher = path.join(root, 'opencode2-headless.ts');
  fs.writeFileSync(launcher, '');
  return { root, bin, launcher, argsFile: path.join(root, 'opencode-args') };
}

function run(agentBody: string, args: string[] = ['--pr', '1'], env: Record<string, string> = {}, diffBytes = 200) {
  const { root, bin, launcher, argsFile } = tempRoot(agentBody, diffBytes);
  const result = spawnSync('bash', [SCRIPT, ...args], {
    cwd: root,
    encoding: 'utf8',
    // A parsing mutation that loops forever fails this test instead of hanging
    // the worker: spawnSync blocks, so vitest's own timeout cannot interrupt it.
    timeout: 20_000,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      OPENCODE_ARGS: argsFile,
      PRECHECK_OPENCODE2: launcher,
      ...env,
    },
  });
  return {
    ...result,
    root,
    launcher,
    opencodeArgs: fs.existsSync(argsFile) ? fs.readFileSync(argsFile, 'utf8') : null,
    ranBareCli: fs.existsSync(argsFile + '.bare'),
    agentCwd: fs.existsSync(argsFile + '.cwd') ? fs.readFileSync(argsFile + '.cwd', 'utf8') : null,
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
    const result = run("echo 'server diagnostic' >&2\nexit 0");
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

describe('nothing stands in for the launcher where it cannot run', () => {
  it.each([
    [
      'no launcher is installed (the host)',
      { PRECHECK_OPENCODE2: '/nonexistent/opencode2-headless.ts' },
      'agent container',
    ],
    ['the launcher reports no policy or executable', { STUB_AVAILABLE: '1' }, 'no managed policy'],
    [
      'the launcher withholds PRECHECK_MODEL',
      { STUB_WITHHELD: 'opencode', PRECHECK_MODEL: 'opencode/deepseek-v4.1-flash' },
      'policy offers no provider',
    ],
  ])('refuses with the reason when %s', (_case, env, reason) => {
    const result = run('echo findings\nexit 0', ['--pr', '1'], env);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(reason);
    expect(result.stdout).toBe('');
    expect(result.opencodeArgs).toBeNull();
    expect(result.ranBareCli).toBe(false);
  });

  it('runs a named model the launcher offers', () => {
    const result = run('echo findings\nexit 0', ['--pr', '1', '--model', 'opencode-go/glm-5.4'], {
      STUB_WITHHELD: 'opencode',
    });
    expect(result.status).toBe(0);
  });

  it('fails a run that ends before the model answers, with the provider error and its HTTP status', () => {
    const result = run(
      `echo '{"type":"error","error":{"type":"provider.auth","message":"no key","status":401}}'; exit 1`,
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('OpenCode 2 reported provider.auth: no key (HTTP 401)');
    expect(result.stderr).toContain('is not a PASS');
    expect(result.ranBareCli).toBe(false);
  });
});

describe('the confinement cannot evaporate silently', () => {
  // The scratch directory removes the mechanism (our checkout stops being the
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
