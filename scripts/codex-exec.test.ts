import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { CODEX_FAMILY_DEFAULTS } from '../src/codex-model-families.js';
import { allowSubprocess, enforceHermeticity } from '../src/test-hermeticity.js';

allowSubprocess(['bash']);
enforceHermeticity();

/**
 * The fake prints a failed turn the way codex-cli 0.163.0 does (`ERROR: <message>`
 * on stderr, exit 1), or under --json as a `turn.failed` event on stdout, and
 * writes the rollout a non-ephemeral run leaves.
 */

const SCRIPT = path.resolve('container/skills/pr-review-loop/scripts/codex-exec.sh');
const SHIM_DIR = path.resolve('container/skills/pr-review-loop/scripts/codex-bin');
const LIMIT =
  "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Aug 8th, 2026 12:42 AM.";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const FAKE_CODEX = `#!/usr/bin/env bash
if [ "$1" = app-server ]; then
  case " $* " in
    *" --listen "*) ;;
    *) printf '%s\\t%s\\n' "\${CODEX_HOME-<unset>}" "$*" >>"$FAKE_APP_LOG"; exit 0 ;;
  esac
  [ -e "$CODEX_HOME/hooks-list-unavailable" ] && exit 1
  while IFS= read -r line; do
    id=$(printf '%s' "$line" | sed -E 's/.*"id":([0-9]+).*/\\1/')
    case "$line" in
      *'"method":"initialize"'*) echo '{"jsonrpc":"2.0","id":1,"result":{}}' ;;
      *'"method":"hooks/list"'*)
        list="$CODEX_HOME/hooks-list.json"
        project="$PWD/project-hooks/$(basename "$CODEX_HOME").json"
        [ -e "$project" ] && list="$project"
        on=0
        for arg in "$@"; do case "$arg" in *features.hooks=true) on=1 ;; *features.hooks=false) on=0 ;; esac; done
        [ "$on" = 1 ] && [ -e "$CODEX_HOME/hooks-list.enabled.json" ] && list="$CODEX_HOME/hooks-list.enabled.json"
        printf '{"jsonrpc":"2.0","id":%s,"result":{"data":[{"hooks":%s}]}}\n' "$id" "$(cat "$list" 2>/dev/null || echo '[]')" ;;
      *'"method":"config/batchWrite"'*)
        printf '%s\n' "$line" >>"$CODEX_HOME/batch-writes.log"
        node -e 'const fs = require("fs"); const [file, req] = process.argv.slice(1); const trust = JSON.parse(req).params.edits[0].value; const rows = JSON.parse(fs.readFileSync(file, "utf8")); for (const row of rows) if (trust[row.key] && trust[row.key].trusted_hash === row.currentHash) row.trustStatus = "trusted"; fs.writeFileSync(file, JSON.stringify(rows));' "$CODEX_HOME/hooks-list.json" "$line"
        printf '{"jsonrpc":"2.0","id":%s,"result":{"status":"ok"}}\n' "$id" ;;
    esac
  done
  exit 0
fi
stdin=$(cat)
if [ -n "\${FAKE_LEFTOVER:-}" ]; then
  if [ "$FAKE_LEFTOVER" = stubborn ]; then
    bash -c 'trap "" TERM; echo ready; while :; do sleep 0.2; done' > >(cat >"$FAKE_LOG.ready") 2>/dev/null &
    left=$!
    until [ -s "$FAKE_LOG.ready" ]; do sleep 0.05; done
  else
    sleep 300 >/dev/null 2>&1 &
    left=$!
  fi
  echo "$left" >>"$FAKE_LOG.leftovers"
  echo "$left" >>"$MEMORY_SCOPE_ROOT/sys/fs/cgroup$(cut -d: -f3 "$MEMORY_SCOPE_ROOT/proc/self/cgroup")/cgroup.procs"
fi
if [ -n "\${FAKE_HANG:-}" ]; then
  [ -z "\${FAKE_DEAF:-}" ] || trap '' TERM
  echo $$ >"$FAKE_HANG"
  exec sleep "\${FAKE_DEAF:-30}"
fi
printf '%s\\t%s\\t%s\\n' "$CODEX_HOME" "$*" "$stdin" >>"$FAKE_LOG"
echo "user" >&2
echo "\${FAKE_ECHO:-review this}" >&2
json=0
case " $* " in *" --json "*) json=1 ;; esac
acted=0
case ":$FAKE_ACTED:" in *":$CODEX_HOME:"*) acted=1 ;; esac
id=$(printf '0000aaaa-0000-0000-0000-%012d' "$$$RANDOM")
[ -n "\${FAKE_NO_SESSION_ID:-}" ] && set -- --json "$@"
case " $* " in
  *" --json "*) [ -n "\${FAKE_NO_SESSION_ID:-}" ] || printf '{"type":"thread.started","thread_id":"%s"}\\n' "$id" ;;
  *" --color "*) printf '\\033[1msession id:\\033[0m %s\\n' "$id" >&2 ;;
  *) echo "session id: $id" >&2 ;;
esac
case " $* " in
  *" --ephemeral "*) ;;
  *)
    mkdir -p "$CODEX_HOME/sessions/2026/11/04"
    rollout="$CODEX_HOME/sessions/2026/11/04/rollout-2026-11-04T00-00-00-$id.jsonl"
    if [ -n "\${FAKE_SAME_TICK:-}" ]; then trap 'touch -r "$TMPDIR"/*/start "$rollout" || rm -f "$rollout"' EXIT; fi
    if [ -n "\${FAKE_UNREADABLE:-}" ]; then trap 'rm -f "$rollout"; mkdir "$rollout"' EXIT; fi
    if [ -n "\${FAKE_STRAY:-}" ]; then
      echo '{"timestamp":"t","type":"response_item","payload":{"type":"message"}}' >"$CODEX_HOME/sessions/2026/11/04/rollout-2026-11-04T00-00-09-stray.jsonl"
      rollout=/dev/null
    fi
    {
      printf '{"timestamp":"t","type":"session_meta","payload":{"id":"%s","session_id":"%s"}}\\n' "$id" "$id"
      echo '{"timestamp":"t","type":"response_item","payload":{"type":"additional_tools","tools":[]}}'
      echo '{"timestamp":"t","type":"response_item","payload":{"type":"message","role":"developer","content":[]}}'
      echo '{"timestamp":"t","type":"response_item","payload":{"type":"message","role":"user","content":[]}}'
      echo '{"timestamp":"t","type":"event_msg","payload":{"type":"task_started"}}'
      echo '{"timestamp":"t","type":"turn_context","payload":{"cwd":"/w"}}'
    } >"$rollout"
    acted_line="\${FAKE_ROLLOUT_RAW:-}"
    [ -n "$acted_line" ] || acted_line='{"timestamp":"t","type":"response_item","payload":{"type":"'"\${FAKE_ROLLOUT_TYPE:-function_call}"'"}}'
    if [ "$acted" = 1 ] && [ -n "\${FAKE_CHILD:-}" ]; then
      child="$CODEX_HOME/sessions/2026/11/04/rollout-2026-11-04T00-00-01-0000cccc-0000-0000-0000-000000000002.jsonl"
      printf '{"timestamp":"t","type":"session_meta","payload":{"id":"0000cccc-0000-0000-0000-000000000002","session_id":"%s"}}\\n' "$id" >"$child"
      echo "$acted_line" >>"$child"
    elif [ "$acted" = 1 ]; then
      echo "$acted_line" >>"$rollout"
    fi
    if [ -n "\${FAKE_NEIGHBOUR:-}" ]; then
      neighbour="$CODEX_HOME/sessions/2026/11/04/rollout-2026-11-04T00-00-00-0000bbbb-0000-0000-0000-000000000001.jsonl"
      echo '{"timestamp":"t","type":"session_meta","payload":{"id":"0000bbbb-0000-0000-0000-000000000001","session_id":"0000bbbb-0000-0000-0000-000000000001"}}' >"$neighbour"
      echo "$acted_line" >>"$neighbour"
    fi ;;
esac
if [ "$json" = 1 ] && [ "$acted" = 1 ] && [ -z "\${FAKE_SILENT_JSON:-}" ]; then
  for event in started completed; do
    printf '{"type":"item.%s","item":{"id":"item_1","type":"command_execution"}}\\n' "$event"
  done
fi
case ":$FAKE_LIMITED:" in
  *":$CODEX_HOME:"*)
    case " $* " in
      *" --json "*)
        echo '{"type":"item.completed","item":{"id":"item_0","type":"error","message":"Model metadata not found"}}'
        [ -z "\${FAKE_LIMIT_STDERR:-}" ] || echo "ERROR: $FAKE_LIMIT_STDERR" >&2
        if [ -n "\${FAKE_LIMIT_KIND:-}" ]; then
          printf '{"type":"turn.failed","error":{"message":"%s","codex_error_info":"%s"}}\\n' "$FAKE_LIMIT_MESSAGE" "$FAKE_LIMIT_KIND"
        else
          printf '{"type":"turn.failed","error":{"message":"%s"}}\\n' "$FAKE_LIMIT_MESSAGE"
        fi ;;
      *" --color "*) printf '\\033[31mERROR:\\033[0m %s\\n' "$FAKE_LIMIT_MESSAGE" >&2 ;;
      *) echo "ERROR: $FAKE_LIMIT_MESSAGE" >&2 ;;
    esac
    exit 1 ;;
esac
case ":$FAKE_BROKEN:" in
  *":$CODEX_HOME:"*)
    if [ "$json" = 1 ]; then
      printf '{"type":"item.completed","item":{"type":"agent_message","text":"%s"}}\\n' "\${FAKE_ECHO:-}"
      echo '{"type":"turn.failed","error":{"message":"The model is not supported"}}'
    else
      echo "ERROR: The model is not supported" >&2
    fi
    exit 1 ;;
esac
if [ -n "\${FAKE_REFUSE_TIMES:-}" ]; then
  refused=$(cat "$FAKE_LOG.refusals" 2>/dev/null || echo 0)
  answer="verdict from $CODEX_HOME"
  if [ "$refused" -lt "$FAKE_REFUSE_TIMES" ]; then
    echo $((refused + 1)) >"$FAKE_LOG.refusals"
    answer="\${FAKE_REFUSAL:-I can’t execute shell commands in this session.}"
  fi
  if [ -n "\${FAKE_THEN_FAIL:-}" ] && [ "$refused" -ge "$FAKE_REFUSE_TIMES" ]; then
    echo "ERROR: The model is not supported" >&2
    exit 1
  fi
  prompt="$stdin"
  [ -n "$prompt" ] || prompt="\${@: -1}"
  if [ -n "\${rollout:-}" ] && [ "$refused" -ge "$FAKE_REFUSE_TIMES" ]; then
    echo '{"timestamp":"t","type":"response_item","payload":{"type":"custom_tool_call","name":"exec"}}' >>"$rollout"
  fi
  if [ -n "\${rollout:-}" ]; then
    node -e 'const fs = require("fs"); const [file, prompt, answer] = process.argv.slice(1); const line = (role, text) => JSON.stringify({ timestamp: "t", type: "response_item", payload: { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] } }) + "\\n"; fs.appendFileSync(file, line("user", prompt) + line("assistant", answer));' "$rollout" "$prompt" "$answer"
  fi
  while [ $# -gt 0 ]; do
    case "$1" in
      -o|--output-last-message) printf '%s\\n' "$answer" >"$2"; shift ;;
      --output-last-message=*) printf '%s\\n' "$answer" >"\${1#--output-last-message=}" ;;
      -o?*) printf '%s\\n' "$answer" >"\${1#-o}" ;;
    esac
    shift
  done
  printf '%s\\n' "$answer"
  exit 0
fi
echo "verdict from $CODEX_HOME"
`;

function otherShim(ctx: { root: string }) {
  const dir = path.join(ctx.root, 'other-checkout', 'codex-bin');
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(SHIM_DIR, 'codex'), path.join(dir, 'codex'));
  fs.chmodSync(path.join(dir, 'codex'), 0o755);
  return dir;
}

function setup(homes: string[]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-exec-'));
  roots.push(root);
  const bin = path.join(root, 'bin');
  const home = path.join(root, 'home');
  fs.mkdirSync(bin);
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(bin, 'codex'), FAKE_CODEX, { mode: 0o755 });
  for (const name of homes) {
    fs.mkdirSync(path.join(home, name));
    fs.writeFileSync(path.join(home, name, 'auth.json'), '{}');
  }
  return { root, bin, home, log: path.join(root, 'calls.tsv'), appLog: path.join(root, 'app-server.tsv') };
}

function run(
  ctx: ReturnType<typeof setup>,
  args: string[],
  env: {
    limited?: string[];
    broken?: string[];
    acted?: string[];
    neighbour?: boolean;
    child?: boolean;
    rolloutRaw?: string;
    silentJson?: boolean;
    stray?: boolean;
    limitMessage?: string;
    rolloutType?: string;
    codexHome?: string;
    echo?: string;
    locale?: string;
    viaShim?: boolean;
    shimOnPath?: boolean;
    closeStdin?: boolean;
    pathPrefix?: string[];
    realBin?: string;
    stdin?: string;
    extraEnv?: Record<string, string>;
    entry?: string;
    refuseTimes?: number;
    refusal?: string;
    thenFail?: boolean;
    unreadable?: boolean;
    noSessionId?: boolean;
  } = {},
) {
  const at = (name: string) => path.join(ctx.home, name);
  const pathDirs = [ctx.bin, path.dirname(process.execPath), '/usr/bin', '/bin'];
  const entry = env.entry ?? 'codex';
  const shimCall = env.closeStdin ? `${entry} "$@" <&-` : `${entry} "$@"`;
  const argv = env.viaShim ? ['-c', shimCall, 'codex', ...args] : [SCRIPT, ...args];
  const result = spawnSync('bash', argv, {
    cwd: ctx.root,
    encoding: 'utf8',
    timeout: 30_000,
    input: env.stdin,
    env: {
      PATH: (env.viaShim || env.shimOnPath ? [SHIM_DIR, ...(env.pathPrefix ?? []), ...pathDirs] : pathDirs).join(':'),
      ...(env.realBin ? { CODEX_REAL_BIN: env.realBin } : {}),
      HOME: ctx.home,
      FAKE_LOG: ctx.log,
      FAKE_APP_LOG: ctx.appLog,
      FAKE_LIMIT_MESSAGE: env.limitMessage ?? LIMIT,
      FAKE_LIMITED: (env.limited ?? []).map(at).join(':'),
      FAKE_BROKEN: (env.broken ?? []).map(at).join(':'),
      FAKE_ACTED: (env.acted ?? []).map(at).join(':'),
      ...(env.neighbour ? { FAKE_NEIGHBOUR: '1' } : {}),
      ...(env.child ? { FAKE_CHILD: '1' } : {}),
      ...(env.rolloutRaw ? { FAKE_ROLLOUT_RAW: env.rolloutRaw } : {}),
      ...(env.silentJson ? { FAKE_SILENT_JSON: '1' } : {}),
      ...(env.stray ? { FAKE_STRAY: '1' } : {}),
      ...(env.rolloutType ? { FAKE_ROLLOUT_TYPE: env.rolloutType } : {}),
      ...(env.codexHome ? { CODEX_HOME: at(env.codexHome) } : {}),
      ...(env.echo ? { FAKE_ECHO: env.echo } : {}),
      ...(env.locale ? { LC_ALL: env.locale } : {}),
      ...(env.refuseTimes !== undefined ? { FAKE_REFUSE_TIMES: String(env.refuseTimes) } : {}),
      ...(env.refusal ? { FAKE_REFUSAL: env.refusal } : {}),
      ...(env.thenFail ? { FAKE_THEN_FAIL: '1' } : {}),
      ...(env.unreadable ? { FAKE_UNREADABLE: '1' } : {}),
      ...(env.noSessionId ? { FAKE_NO_SESSION_ID: '1' } : {}),
      ...env.extraEnv,
    },
  });
  const calls = fs.existsSync(ctx.log)
    ? fs
        .readFileSync(ctx.log, 'utf8')
        .replace(/\n$/, '')
        .split('\n')
        .map((line) => {
          const [home, argv, stdin] = line.split('\t');
          return { home: path.basename(home), argv, stdin };
        })
    : [];
  const appServers = fs.existsSync(ctx.appLog)
    ? fs
        .readFileSync(ctx.appLog, 'utf8')
        .replace(/\n$/, '')
        .split('\n')
        .map((line) => {
          const [home, argv] = line.split('\t');
          return { home: home === '<unset>' ? home : path.basename(home), argv };
        })
    : [];
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, calls, appServers };
}

function loggedArgv(ctx: ReturnType<typeof setup>) {
  return fs.existsSync(ctx.log)
    ? fs
        .readFileSync(ctx.log, 'utf8')
        .trimEnd()
        .split('\n')
        .map((l) => l.split('\t')[1])
    : [];
}

describe('codex-exec.sh', () => {
  it('keeps a dedicated workgroup login out of host account selection and rotation', () => {
    const scoped = '.codex-containers-workgroup-example-retail';
    const ctx = setup(['.codex', scoped]);
    fs.writeFileSync(path.join(ctx.home, scoped, 'ring.json'), '{}');
    const r = run(ctx, ['review this'], { limited: ['.codex'] });
    expect(r.calls.map((call) => call.home)).toEqual(['.codex']);
    expect(r.stderr).not.toContain(scoped);
  });

  it.each([false, true])('refuses explicit workgroup homes and aliases through managed entry points (shim %s)', (viaShim) => {
    const scoped = '.codex-containers-workgroup-example-retail';
    const ctx = setup(['.codex', '.codex-auth-alias', '.codex-future-auth-alias', scoped]);
    fs.symlinkSync(scoped, path.join(ctx.home, '.codex-alias'));
    const aliasAuth = path.join(ctx.home, '.codex-auth-alias', 'auth.json');
    fs.unlinkSync(aliasAuth);
    fs.symlinkSync(path.join(ctx.home, scoped, 'auth.json'), aliasAuth);
    const futureAuth = path.join(ctx.home, '.codex-future-auth-alias', 'auth.json');
    fs.unlinkSync(futureAuth);
    fs.symlinkSync(path.join(ctx.home, scoped, 'credential', 'auth.json'), futureAuth);
    for (const codexHome of [scoped, '.codex-alias', '.codex-auth-alias', '.codex-future-auth-alias']) {
      const r = run(ctx, viaShim ? ['app-server'] : ['review this'], { viaShim, codexHome });
      expect(r.status).toBe(2);
      expect(r.calls).toEqual([]);
      expect(r.appServers).toEqual([]);
      expect(r.stderr).toContain('reserved for its containers');
    }
  });

  it('refuses managed host commands under a reserved workgroup login home', () => {
    const scoped = '.codex-containers-workgroup-example-retail';
    const ctx = setup(['.codex', scoped]);
    const scratch = `${scoped}/.relogin-test`;
    fs.mkdirSync(path.join(ctx.home, scratch));
    const r = run(ctx, ['exec', 'review this'], { viaShim: true, codexHome: scratch });
    expect(r.status).toBe(2);
    expect(r.calls).toEqual([]);
  });

  it('runs once on the current account when it is not limited', () => {
    const ctx = setup(['.codex', '.codex-secondary']);
    const r = run(ctx, ['-m', 'some-model', 'review this']);
    expect(r.status).toBe(0);
    expect(r.calls).toEqual([{ home: '.codex', argv: 'exec -m some-model review this', stdin: '' }]);
    expect(r.stdout).toBe(`verdict from ${path.join(ctx.home, '.codex')}\n`);
    expect(r.stderr).toContain(`codex-exec: account=${path.join(ctx.home, '.codex')} exit=0`);
  });

  it('reruns exactly once on ~/.codex-secondary after a usage limit, and prints only that verdict', () => {
    const ctx = setup(['.codex', '.codex-secondary']);
    const r = run(ctx, ['-m', 'some-model', 'review this'], { limited: ['.codex'] });
    expect(r.status).toBe(0);
    expect(r.calls.map((c) => c.home)).toEqual(['.codex', '.codex-secondary']);
    expect(r.calls[1].argv).toBe('exec -m some-model review this');
    expect(r.stdout).toBe(`verdict from ${path.join(ctx.home, '.codex-secondary')}\n`);
    expect(r.stderr).toContain(`rerunning with CODEX_HOME=${path.join(ctx.home, '.codex-secondary')}`);
    expect(r.stderr).toContain(`codex-exec: account=${path.join(ctx.home, '.codex-secondary')} exit=0`);
  });

  it('reruns a turn that refused its tools in a fresh session on the same account, and prints only the answer that ran', () => {
    const ctx = setup(['.codex', '.codex-secondary']);
    const r = run(ctx, ['review the diff in /w'], { refuseTimes: 1 });
    expect(r.status).toBe(0);
    expect(r.calls.map((c) => c.home)).toEqual(['.codex', '.codex']);
    expect(r.stdout).toBe(`verdict from ${path.join(ctx.home, '.codex')}\n`);
    expect(r.stderr).toContain('rerunning in a fresh session on the same account (1 of 2)');
  });

  it.each([
    ['-o', (last: string) => ['-o', last]],
    ['--output-last-message=', (last: string) => [`--output-last-message=${last}`]],
    ['-o<path>', (last: string) => [`-o${last}`]],
  ] as const)('exits 14 with no answer after three refusing turns (%s)', (_form, lastArgs) => {
    const ctx = setup(['.codex', '.codex-secondary']);
    const last = path.join(ctx.root, 'last.md');
    const r = run(ctx, [...lastArgs(last), 'review the diff in /w'], { refuseTimes: 3 });
    expect(r.status).toBe(14);
    expect(r.calls.map((c) => c.home)).toEqual(['.codex', '.codex', '.codex']);
    expect(r.stdout).toBe('');
    expect(fs.readFileSync(last, 'utf8')).toBe('');
    expect(r.stderr).toContain(`codex-exec: account=${path.join(ctx.home, '.codex')} exit=14`);
  });

  const kept: [string, string[], { acted?: string[]; refusal?: string; rolloutRaw?: string }][] = [
    ['the prompt carries its own diff', ['review this:\ndiff --git a/x b/x\n@@ -1 +1 @@'], {}],
    ['the turn made a tool call', ['review the diff in /w'], { acted: ['.codex'] }],
    ['the answer is structured', ['review the diff in /w'], { refusal: '{"note":"I could not access the repository"}' }],
    ['the run asked for structured output', ['--output-schema', 'schema.json', 'review the diff in /w'], {}],
    ['the answer describes a failure in the third person', ['why did CI fail?'], { refusal: 'The runner could not open /tmp/x.' }],
    ['its rollout holds an unparseable line', ['review the diff in /w'], { acted: ['.codex'], rolloutRaw: 'not json' }],
    ['a first-person sentence is about a runner, not a tool', ['why did CI fail?'], { refusal: "I can't tell from the log why the runner stopped." }],
    ['a first-person sentence uses a verb stem as part of another word', ['is this clear?'], { refusal: 'I cannot overstate how readable this is.' }],
    ['a first-person sentence describes a failure', ['why did CI fail?'], { refusal: 'I think CI failed because the runner could not access the secret.' }],
    ['a later line quotes an error that starts with Cannot', ['why did CI fail?'], { refusal: 'The job fails at startup.\nCannot read properties of undefined is thrown by loadConfig.' }],
    ['the answer mentions unavailable tools', ['why is the agent idle?'], { refusal: 'A crashed host leaves the shell unavailable until it restarts.' }],
    ['the session and the failure are in different sentences', ['why did CI fail?'], { refusal: 'The logs are in this session. The runner could not access the secret.' }],
    ['the answer does not say it could not run anything', ['review the diff in /w'], { refusal: 'No blocking findings.' }],
  ];
  it.each(kept)('keeps a can-not-run answer when %s', (_why, args, extra) => {
    const ctx = setup(['.codex', '.codex-secondary']);
    const r = run(ctx, args, { refuseTimes: 3, ...extra });
    expect(r.status).toBe(0);
    expect(fs.readFileSync(`${ctx.log}.refusals`, 'utf8')).toBe('1\n');
    expect(r.stdout).not.toBe('');
  });

  it('with --require-tools, reruns any answer given without a tool call', () => {
    const ctx = setup(['.codex', '.codex-secondary']);
    const r = run(ctx, ['--require-tools', 'review the diff in /w'], { refuseTimes: 1, refusal: 'No blocking findings.' });
    expect(r.status).toBe(0);
    expect(r.calls.map((c) => c.home)).toEqual(['.codex', '.codex']);
    expect(r.stdout).toBe(`verdict from ${path.join(ctx.home, '.codex')}\n`);
  });

  it('with --require-tools, exits 14 after three answers given without a tool call', () => {
    const ctx = setup(['.codex', '.codex-secondary']);
    const r = run(ctx, ['--require-tools', 'review the diff in /w'], { refuseTimes: 3, refusal: 'No blocking findings.' });
    expect(r.status).toBe(14);
    expect(r.calls.map((c) => c.home)).toEqual(['.codex', '.codex', '.codex']);
    expect(r.stdout).toBe('');
  });

  it('empties -o as soon as a turn refuses, so a rerun that then fails leaves no refused answer', () => {
    const ctx = setup(['.codex']);
    const last = path.join(ctx.root, 'last.md');
    const r = run(ctx, ['-o', last, 'review the diff in /w'], { refuseTimes: 1, thenFail: true });
    expect(r.status).toBe(1);
    expect(fs.readFileSync(last, 'utf8')).toBe('');
  });

  it.each([
    ['there is no rollout of the session', { stray: true }, 'no rollout of this session'],
    ['its rollout cannot be read', { unreadable: true }, 'its rollout could not be read'],
    ['its rollout holds an unparseable line', { acted: ['.codex'], rolloutRaw: 'not json' }, 'its rollout could not be read'],
    ['codex printed no session id', { noSessionId: true }, "no session id in codex's output"],
  ] as const)('with --require-tools, withholds the answer at once when %s', (_why, extra, reason) => {
    const ctx = setup(['.codex']);
    const last = path.join(ctx.root, 'last.md');
    const r = run(ctx, ['--require-tools', '-o', last, 'review the diff in /w'], { ...extra, acted: 'acted' in extra ? [...extra.acted] : undefined });
    expect(r.status).toBe(14);
    expect(r.calls).toHaveLength(1);
    expect(r.stdout).toBe('');
    expect(fs.readFileSync(last, 'utf8')).toBe('');
    expect(r.stderr).toContain(reason);
  });

  it.each([['resume'], ['fork']])('refuses --require-tools with %s, which runs codex unchecked', (sub) => {
    const ctx = setup(['.codex']);
    const r = run(ctx, ['--require-tools', sub, '0000aaaa-0000-0000-0000-000000000001', 'review the diff in /w']);
    expect(r.status).toBe(2);
    expect(r.calls).toEqual([]);
  });

  it('with --require-tools, withholds the answer when the rollout reader dies with exit 10', () => {
    const ctx = setup(['.codex']);
    fs.writeFileSync(
      path.join(ctx.bin, 'node'),
      `#!/bin/sh\ncase "$1" in *refused.cjs) exit 10 ;; esac\nexec ${process.execPath} "$@"\n`,
      { mode: 0o755 },
    );
    const r = run(ctx, ['--require-tools', 'review the diff in /w'], { acted: ['.codex'] });
    expect(r.status).toBe(14);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('the rollout reader failed (exit 10)');
  });

  it('with --require-tools, lets an answer stand on a parsed tool call', () => {
    const ctx = setup(['.codex']);
    const r = run(ctx, ['--require-tools', 'review the diff in /w'], { acted: ['.codex'] });
    expect(r.status).toBe(0);
    expect(r.calls).toHaveLength(1);
    expect(r.stdout).toBe(`verdict from ${path.join(ctx.home, '.codex')}\n`);
  });

  it('refuses --require-tools with --ephemeral, which leaves no rollout to read', () => {
    const ctx = setup(['.codex']);
    const r = run(ctx, ['--require-tools', '--ephemeral', 'review the diff in /w']);
    expect(r.status).toBe(2);
    expect(r.calls).toEqual([]);
  });

  it.each([
    ['out of credits', [] as string[], 'Your workspace is out of credits. Ask your workspace owner to refill in order to continue.', {}],
    ['out of credits (personal wording)', [] as string[], "You're out of credits. Add credits to continue.", {}],
    ['at its spend cap', [] as string[], 'You hit your spend cap set in your workspace. Increase your spend cap to continue.', {}],
    ['out of credits, under --json with another error kind', ['--json'], 'Your workspace is out of credits. Add credits to continue.', { FAKE_LIMIT_KIND: 'other' }],
    ['on a plan that has ended', [] as string[], 'To use Codex with your ChatGPT plan, upgrade to Plus: https://chatgpt.com/explore/plus.', {}],
    ['on a plan with no quota, under --json', ['--json'], 'Quota exceeded. Check your plan and billing details.', {}],
  ])('reruns on the next account when the workspace is %s', (_why, flags, limitMessage, extraEnv) => {
    const ctx = setup(['.codex', '.codex-secondary']);
    const r = run(ctx, [...flags, 'review this'], { limited: ['.codex'], limitMessage, extraEnv });
    expect(r.status).toBe(0);
    expect(r.calls.map((c) => c.home)).toEqual(['.codex', '.codex-secondary']);
    expect(r.stdout).toContain(`verdict from ${path.join(ctx.home, '.codex-secondary')}\n`);
  });

  const REFUSED_LOGIN =
    'Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.';

  it('reruns on the next account when the login is refused, and tries it again on the next run', () => {
    const ctx = setup(['.codex', '.codex-secondary']);
    for (const _run of [1, 2]) {
      fs.rmSync(ctx.log, { force: true });
      const r = run(ctx, ['review this'], { limited: ['.codex'], limitMessage: REFUSED_LOGIN });
      expect(r.status).toBe(0);
      expect(r.calls.map((c) => c.home)).toEqual(['.codex', '.codex-secondary']);
      expect(r.stderr).toContain('had its Codex login refused; rerunning');
    }
  });

  it('in a container, the runner says which accounts rest and in which order they serve, and hears of every refusal', () => {
    const ctx = setup(['.codex', '.codex-fallback-1', '.codex-fallback-2']);
    const asked = path.join(ctx.root, 'asked');
    fs.writeFileSync(
      path.join(ctx.bin, 'bun'),
      '#!/usr/bin/env bash\n[[ "$*" == *" /app/src/cli/codex-account.ts "* ]] || exit 9\nhome=$(basename "$4")\n[ $# -eq 4 ] || echo "$home ${*:5}" >>"$ASKED"\nprintf "%s\\n" "$HOME/.codex-fallback-2" "$HOME/.codex-fallback-1" "$HOME/.codex"\n[ "$home" != .codex ] || exit 3\n',
      { mode: 0o755 },
    );
    const r = run(ctx, ['review this'], {
      limited: ['.codex-fallback-1', '.codex-fallback-2'],
      limitMessage: REFUSED_LOGIN,
      extraEnv: { NANOCLAW_ACCOUNT_SOCKET: '/tmp/invented.sock', ASKED: asked },
    });
    expect(r.calls.map((c) => c.home)).toEqual(['.codex-fallback-2', '.codex-fallback-1']);
    expect(r.status).toBe(13);
    expect(fs.readFileSync(asked, 'utf8')).toBe(
      '.codex-fallback-2 auth_invalidated \n.codex-fallback-1 auth_invalidated \n',
    );
    expect(fs.existsSync(path.join(ctx.home, '.local'))).toBe(false);
  });

  it.each(
    (
      [
        ["a Codex agent's", '.codex', ['.codex-fallback-1', '.codex-fallback-2', '.codex']],
        ["another agent's", '.codex-runtime', ['.codex-fallback-1', '.codex-fallback-2', '.codex-runtime']],
        ["a Codex agent's", '.codex', ['.codex-fallback-2', '.codex', '.codex-fallback-1']],
      ] as const
    ).flatMap(([whose, own, order]) => [
      [whose, own, order, 'without a runner', false] as const,
      [whose, own, order, 'when the runner does not answer', true] as const,
    ]),
  )("goes round %s accounts in the runner's order from the one in use: %s, %j, %s", (_whose, own, order, _runner, silent) => {
    const ctx = setup([...new Set(['.codex', own]), '.codex-fallback-1', '.codex-fallback-2']);
    // What codex-account.ts does then: it says so on stderr and exits 1.
    fs.writeFileSync(path.join(ctx.bin, 'bun'), '#!/usr/bin/env bash\necho "no answer" >&2\nexit 1\n', { mode: 0o755 });
    const r = run(ctx, ['review this'], {
      codexHome: order[0],
      limited: order.slice(0, 2),
      extraEnv: silent ? { NANOCLAW_ACCOUNT_SOCKET: path.join(ctx.root, 'silent.sock') } : {},
    });
    expect(r.calls.map((c) => c.home)).toEqual(order);
    expect(r.status).toBe(0);
    expect(r.stderr.includes('no answer')).toBe(silent);
  });

  it('exits 13 after every distinct candidate is limited', () => {
    const ctx = setup(['.codex', '.codex-fallback-1', '.codex-secondary']);
    const r = run(ctx, ['review this'], { limited: ['.codex', '.codex-fallback-1', '.codex-secondary'] });
    expect(r.status).toBe(13);
    expect(r.calls.map((c) => c.home)).toEqual(['.codex', '.codex-fallback-1', '.codex-secondary']);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('no eligible fallback account is available');
  });

  it('tries the third slot and skips the spent slots on the next peer call', () => {
    const ctx = setup(['.codex', '.codex-fallback-1', '.codex-fallback-2']);
    const r = run(ctx, ['review this'], { limited: ['.codex', '.codex-fallback-1'] });
    expect(r.status).toBe(0);
    expect(r.calls.map((call) => call.home)).toEqual(['.codex', '.codex-fallback-1', '.codex-fallback-2']);
    fs.rmSync(ctx.log);
    const next = run(ctx, ['review this'], { limited: ['.codex', '.codex-fallback-1'] });
    expect(next.calls.map((call) => call.home)).toEqual(['.codex-fallback-2']);
  });

  it('does not replay on a third slot when the second attempt took an action', () => {
    const ctx = setup(['.codex', '.codex-fallback-1', '.codex-fallback-2']);
    const r = run(ctx, ['review this'], { limited: ['.codex', '.codex-fallback-1'], acted: ['.codex-fallback-1'] });
    expect(r.status).toBe(13);
    expect(r.calls.map((call) => call.home)).toEqual(['.codex', '.codex-fallback-1']);
    expect(r.stderr).toContain('mid-run after 1 action(s)');
  });

  it('counts the actions of a session file written in the same clock tick the attempt started', () => {
    const ctx = setup(['.codex', '.codex-secondary']);
    const tmp = path.join(ctx.root, 'tmp');
    fs.mkdirSync(tmp);
    const extraEnv = { TMPDIR: tmp, FAKE_SAME_TICK: '1' };
    const r = run(ctx, ['review this'], { limited: ['.codex'], acted: ['.codex'], extraEnv });
    expect(r.status).toBe(13);
    expect(r.calls.map((call) => call.home)).toEqual(['.codex']);
    expect(r.stderr).toContain('mid-run after 1 action(s)');
  });

  it("takes a container's staged fallbacks in order before ~/.codex-secondary, and skips the current home", () => {
    const ctx = setup(['.codex-fallback-1', '.codex-fallback-2', '.codex-secondary']);
    const r = run(ctx, ['review this'], { codexHome: '.codex-fallback-1', limited: ['.codex-fallback-1'] });
    expect(r.status).toBe(0);
    expect(r.calls.map((c) => c.home)).toEqual(['.codex-fallback-1', '.codex-fallback-2']);
  });

  it('skips a fallback home with no auth.json', () => {
    const ctx = setup(['.codex', '.codex-secondary']);
    fs.mkdirSync(path.join(ctx.home, '.codex-fallback-1'));
    const r = run(ctx, ['review this'], { limited: ['.codex'] });
    expect(r.calls.map((c) => c.home)).toEqual(['.codex', '.codex-secondary']);
  });

  it('exits 13 and says so when no fallback account exists', () => {
    const ctx = setup(['.codex']);
    const r = run(ctx, ['review this'], { limited: ['.codex'] });
    expect(r.status).toBe(13);
    expect(r.calls.map((c) => c.home)).toEqual(['.codex']);
    expect(r.stderr).toContain('no eligible fallback account is available');
  });

  describe('model', () => {
    it.each(Object.entries(CODEX_FAMILY_DEFAULTS))(
      'resolves the family word %s from this checkout to %s',
      (family, id) => {
        const ctx = setup(['.codex']);
        const r = run(ctx, ['-m', family, 'review this']);
        expect(r.status).toBe(0);
        expect(r.calls.map((c) => c.argv)).toEqual([`exec -m ${id} review this`]);
        expect(r.stderr).toContain(`codex-exec: model=${id}\n`);
      },
    );

    it('gives a run that names no model the sol id, on the fallback account too', () => {
      const ctx = setup(['.codex', '.codex-secondary']);
      const r = run(ctx, ['review this'], { limited: ['.codex'] });
      expect(r.status).toBe(0);
      expect(r.calls.map((c) => [c.home, c.argv])).toEqual([
        ['.codex', `exec -m ${CODEX_FAMILY_DEFAULTS.sol} review this`],
        ['.codex-secondary', `exec -m ${CODEX_FAMILY_DEFAULTS.sol} review this`],
      ]);
    });

    it("prefers a container's NANOCLAW_CODEX_MODEL_ALIASES over the checkout", () => {
      const ctx = setup(['.codex']);
      const r = run(ctx, ['--model=sol', 'review this'], {
        extraEnv: { NANOCLAW_CODEX_MODEL_ALIASES: JSON.stringify({ sol: 'gpt-9-sol' }) },
      });
      expect(r.status).toBe(0);
      expect(r.calls.map((c) => c.argv)).toEqual(['exec --model=gpt-9-sol review this']);
    });

    const bunDir = (process.env.PATH ?? '').split(':').find((dir) => dir && fs.existsSync(path.join(dir, 'bun')));
    it.skipIf(!bunDir)("reads the map through bun without the caller's .env or bunfig.toml preload", () => {
      const ctx = setup(['.codex']);
      const noNode = path.join(ctx.root, 'no-node');
      fs.mkdirSync(noNode);
      fs.writeFileSync(path.join(noNode, 'node'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      fs.writeFileSync(path.join(ctx.root, '.env'), 'NANOCLAW_CODEX_MODEL_ALIASES={"sol":"gpt-0-sol"}\n');
      fs.writeFileSync(path.join(ctx.root, 'bunfig.toml'), 'preload = ["./preload.ts"]\n');
      fs.writeFileSync(
        path.join(ctx.root, 'preload.ts'),
        `require('fs').writeFileSync(${JSON.stringify(path.join(ctx.root, 'preloaded'))}, '');\n`,
      );
      const r = run(ctx, ['-m', 'sol', 'a'], {
        extraEnv: { PATH: [noNode, ctx.bin, bunDir!, '/usr/bin', '/bin'].join(':') },
      });
      expect(r.status).toBe(0);
      expect(loggedArgv(ctx)).toEqual([`exec -m ${CODEX_FAMILY_DEFAULTS.sol} a`]);
      expect(fs.existsSync(path.join(ctx.root, 'preloaded'))).toBe(false);
    });

    it('takes the id alone when the resolver also writes a diagnostic', () => {
      const ctx = setup(['.codex']);
      const diag = path.join(ctx.root, 'diag.cjs');
      fs.writeFileSync(diag, "process.on('exit', () => process.stderr.write('model-id:gpt-0-sol\\nprogress'));\n");
      const r = run(ctx, ['-m', 'sol', 'a'], { extraEnv: { NODE_OPTIONS: `--require ${diag}` } });
      expect(r.status).toBe(0);
      expect(loggedArgv(ctx)).toEqual([`exec -m ${CODEX_FAMILY_DEFAULTS.sol} a`]);
    });

    it('resolves the attached forms -m=sol and -msol', () => {
      const ctx = setup(['.codex']);
      run(ctx, ['-m=sol', 'a']);
      run(ctx, ['-msol', 'b']);
      expect(loggedArgv(ctx)).toEqual([
        `exec -m ${CODEX_FAMILY_DEFAULTS.sol} a`,
        `exec -m ${CODEX_FAMILY_DEFAULTS.sol} b`,
      ]);
    });

    it('refuses before codex runs when the family map cannot be read, or names no sol to fill in', () => {
      const ctx = setup(['.codex']);
      for (const [args, map] of [
        [['-m', 'sol', 'review this'], 'not json'],
        [['review this'], 'not json'],
        [['review this'], '{}'],
        [['-m', 'sol', 'review this'], '{"sol":"sol"}'],
        [['review this'], '{"sol":"gpt-sol"}'],
        [['-m', 'sol', 'review this'], '[]'],
      ] as const) {
        const r = run(ctx, [...args], { extraEnv: { NANOCLAW_CODEX_MODEL_ALIASES: map } });
        expect(r.status).toBe(2);
        expect(r.stderr).toContain("codex-exec: cannot resolve the Codex model family 'sol'");
      }
      expect(loggedArgv(ctx)).toEqual([]);
    });

    it('leaves a full id, --oss and a -c model as given, and outranks a model set any other way', () => {
      const ctx = setup(['.codex']);
      const sol = CODEX_FAMILY_DEFAULTS.sol;
      run(ctx, ['-m', 'gpt-6.1-sol', 'a']);
      run(ctx, ['-m', 'openai/gpt-5.4@preset/example', 'f']);
      run(ctx, ['-m=-example', 'g']);
      run(ctx, ['--oss', 'b']);
      run(ctx, ['--oss', '-m', 'mistral', 'e'], { extraEnv: { NANOCLAW_CODEX_MODEL_ALIASES: 'not json' } });
      run(ctx, ['-c', 'model="gpt-6.1-sol"', 'c']);
      run(ctx, ['--profile', 'review', 'd']);
      expect(loggedArgv(ctx)).toEqual([
        'exec -m gpt-6.1-sol a',
        'exec -m openai/gpt-5.4@preset/example f',
        'exec -m=-example g',
        'exec --oss b',
        'exec --oss -m mistral e',
        'exec -c model="gpt-6.1-sol" c',
        `exec -m ${sol} --profile review d`,
      ]);
    });

    it.each([[['--help', '-m', 'sol']], [['-m', 'sol', '--version']]])(
      'passes %j through even when the family map cannot be read',
      (args) => {
        const ctx = setup(['.codex']);
        const r = run(ctx, args, { codexHome: '.codex', extraEnv: { NANOCLAW_CODEX_MODEL_ALIASES: 'not json' } });
        expect(r.status).toBe(0);
        expect(loggedArgv(ctx)).toEqual([`exec ${args.join(' ')}`]);
      },
    );
  });

  describe('from a home whose hooks codex dispatches', () => {
    type Hook = { source: string; key: string; enabled: boolean; trustStatus: string; currentHash: string };
    function hooks(ctx: ReturnType<typeof setup>, name: string, change: (rows: Hook[]) => Hook[] = (rows) => rows) {
      const own = path.join(fs.realpathSync(path.join(ctx.home, name)), 'hooks.json');
      const rows: Hook[] = [
        {
          source: 'user',
          key: `${own}:pre_tool_use:0:0`,
          enabled: true,
          trustStatus: 'trusted',
          currentHash: 'sha256:g',
        },
        {
          source: 'plugin',
          key: 'guard@mkt:hooks/h.json:pre_tool_use:0:0',
          enabled: true,
          trustStatus: 'trusted',
          currentHash: 'sha256:p',
        },
      ];
      fs.writeFileSync(path.join(ctx.home, name, 'hooks-list.json'), JSON.stringify(change(rows)));
    }

    it('trusts under the fallback the very handler the current home trusts, says so, and reruns there', () => {
      const ctx = setup(['.codex', '.codex-secondary']);
      hooks(ctx, '.codex');
      hooks(ctx, '.codex-secondary', (rows) =>
        rows.map((h) => (h.source === 'user' ? { ...h, trustStatus: 'untrusted' } : h)),
      );
      const r = run(ctx, ['review this'], { limited: ['.codex'] });
      expect(r.status).toBe(0);
      expect(r.calls.map((c) => c.home)).toEqual(['.codex', '.codex-secondary']);
      expect(r.stderr).toContain(
        `HOOK TRUST SYNCED: trusted these hooks under ${path.join(ctx.home, '.codex-secondary')}`,
      );
      expect(r.stderr).toMatch(/codex-exec: {3}user\thooks\.json:pre_tool_use:0:0\n/);
      const written = fs.readFileSync(path.join(ctx.home, '.codex-secondary', 'batch-writes.log'), 'utf8');
      expect(Object.keys(JSON.parse(written).params.edits[0].value)).toEqual([
        `${fs.realpathSync(path.join(ctx.home, '.codex-secondary'))}/hooks.json:pre_tool_use:0:0`,
      ]);
    });

    it.each([
      ['a different handler', (h: Hook) => ({ ...h, trustStatus: 'untrusted', currentHash: 'sha256:other' })],
      ['a disabled hook', (h: Hook) => ({ ...h, trustStatus: 'untrusted', enabled: false })],
    ])('never trusts %s under the fallback, and refuses it', (_label, change) => {
      const ctx = setup(['.codex', '.codex-secondary']);
      hooks(ctx, '.codex');
      hooks(ctx, '.codex-secondary', (rows) => rows.map((h) => (h.source === 'user' ? change(h) : h)));
      const r = run(ctx, ['review this'], { limited: ['.codex'] });
      expect(r.status).toBe(13);
      expect(r.calls.map((c) => c.home)).toEqual(['.codex']);
      expect(r.stderr).toContain('HOOK TRUST DRIFT');
      expect(fs.existsSync(path.join(ctx.home, '.codex-secondary', 'batch-writes.log'))).toBe(false);
    });

    it('never transfers third-party plugin trust even with identical hashes', () => {
      const ctx = setup(['.codex', '.codex-secondary']);
      hooks(ctx, '.codex');
      hooks(ctx, '.codex-secondary', (rows) =>
        rows.map((h) => (h.source === 'plugin' ? { ...h, pluginId: 'guard@mkt', trustStatus: 'untrusted' } : h)),
      );
      const r = run(ctx, ['--check-fallback']);
      expect(r.status).toBe(3);
      expect(r.stderr).toContain('HOOK TRUST DRIFT');
      expect(fs.existsSync(path.join(ctx.home, '.codex-secondary', 'batch-writes.log'))).toBe(false);
    });

    it('never trusts under the fallback a hook the current home does not trust', () => {
      const ctx = setup(['.codex', '.codex-secondary']);
      hooks(ctx, '.codex', (rows) => rows.map((h) => (h.source === 'plugin' ? { ...h, trustStatus: 'untrusted' } : h)));
      hooks(ctx, '.codex-secondary', (rows) => rows.map((h) => ({ ...h, trustStatus: 'untrusted' })));
      const r = run(ctx, ['review this'], { limited: ['.codex'] });
      expect(r.status).toBe(0);
      const written = fs.readFileSync(path.join(ctx.home, '.codex-secondary', 'batch-writes.log'), 'utf8');
      const keys = Object.keys(JSON.parse(written).params.edits[0].value);
      expect(keys).toHaveLength(1);
      expect(keys[0]).toMatch(/hooks\.json:pre_tool_use:0:0$/);
    });

    it('reruns on a fallback under which codex dispatches the same hooks', () => {
      const ctx = setup(['.codex', '.codex-secondary']);
      hooks(ctx, '.codex');
      hooks(ctx, '.codex-secondary');
      const r = run(ctx, ['review this'], { limited: ['.codex'] });
      expect(r.status).toBe(0);
      expect(r.calls.map((c) => c.home)).toEqual(['.codex', '.codex-secondary']);
    });

    it('matches hooks codex reports under the real path of a symlinked current home', () => {
      const ctx = setup(['.codex-real', '.codex-secondary']);
      fs.symlinkSync(path.join(ctx.home, '.codex-real'), path.join(ctx.home, '.codex'));
      hooks(ctx, '.codex-real');
      hooks(ctx, '.codex-secondary');
      const r = run(ctx, ['review this'], { limited: ['.codex'] });
      expect(r.status).toBe(0);
      expect(r.calls.map((c) => c.home)).toEqual(['.codex', '.codex-secondary']);
    });

    it('refuses a fallback missing the last of more hooks than one pipe buffer holds', () => {
      const ctx = setup(['.codex', '.codex-secondary']);
      const many = (name: string, count: number) =>
        hooks(ctx, name, (rows) => [
          ...rows,
          ...Array.from({ length: count }, (_, i) => ({
            ...rows[0],
            key: `${rows[0].key}-${String(i).padStart(5, '0')}`,
          })),
        ]);
      many('.codex', 2000);
      many('.codex-secondary', 1999);
      const r = run(ctx, ['review this'], { limited: ['.codex'] });
      expect(r.status).toBe(13);
      expect(r.calls.map((c) => c.home)).toEqual(['.codex']);
    });

    it('compares hook sets the same way under any locale', () => {
      const ctx = setup(['.codex', '.codex-secondary']);
      const plugin = (rows: Hook[], id: string) => ({ ...rows[1], key: `${id}@mkt:hooks/h.json:pre_tool_use:0:0` });
      hooks(ctx, '.codex', (rows) => [rows[0], plugin(rows, 'aa-plugin')]);
      hooks(ctx, '.codex-secondary', (rows) => [rows[0], plugin(rows, 'aa-plugin'), plugin(rows, 'a-plugin')]);
      const r = run(ctx, ['review this'], { limited: ['.codex'], locale: 'en_US.utf8' });
      expect(r.status).toBe(0);
      expect(r.calls.map((c) => c.home)).toEqual(['.codex', '.codex-secondary']);
    });

    it.each([
      ['holds only a credential', () => {}],
      [
        'has hooks disabled',
        (ctx: ReturnType<typeof setup>) =>
          hooks(ctx, '.codex-fallback-1', (rows) => rows.map((h) => ({ ...h, enabled: false }))),
      ],
      [
        'runs a different version of the guard',
        (ctx: ReturnType<typeof setup>) =>
          hooks(ctx, '.codex-fallback-1', (rows) =>
            rows.map((h) => (h.source === 'user' ? { ...h, currentHash: 'sha256:other' } : h)),
          ),
      ],
    ])('refuses a fallback that %s, without running there', (_label, prepare) => {
      const ctx = setup(['.codex-runtime', '.codex-fallback-1']);
      hooks(ctx, '.codex-runtime');
      prepare(ctx);
      const r = run(ctx, ['review this'], { codexHome: '.codex-runtime', limited: ['.codex-runtime'] });
      expect(r.status).toBe(13);
      expect(r.calls.map((c) => c.home)).toEqual(['.codex-runtime']);
      expect(r.stderr).toContain('no fallback account here is confirmed to dispatch every hook');
      expect(r.stderr).toContain(`HOOK TRUST DRIFT: ${path.join(ctx.home, '.codex-fallback-1')} would not run`);
      expect(r.stderr).toMatch(/codex-exec: {3}user\thooks\.json:pre_tool_use:0:0\n/);
    });

    it('--check-fallback names the account a usage limit would move to, without running codex exec', () => {
      const ctx = setup(['.codex', '.codex-secondary']);
      hooks(ctx, '.codex');
      hooks(ctx, '.codex-secondary');
      const r = run(ctx, ['--check-fallback']);
      expect(r.status).toBe(0);
      expect(r.stdout).toBe(`${path.join(ctx.home, '.codex-secondary')}\n`);
      expect(r.calls).toEqual([]);
    });

    it('--check-fallback exits 3 and names the drifted hooks when no fallback runs them', () => {
      const ctx = setup(['.codex', '.codex-secondary']);
      hooks(ctx, '.codex');
      hooks(ctx, '.codex-secondary', (rows) => rows.filter((h) => h.source !== 'plugin'));
      const r = run(ctx, ['--check-fallback']);
      expect(r.status).toBe(3);
      expect(r.stdout).toBe('');
      expect(r.stderr).toMatch(/codex-exec: {3}plugin\tguard@mkt:hooks\/h\.json:pre_tool_use:0:0\n/);
      expect(r.calls).toEqual([]);
    });
  });

  it.each([
    [['-c', 'features.hooks=true', 'review this']],
    [['-c', 'features.hooks=true', '--', '--config=features.hooks=false']],
  ])("judges the fallback under the invocation's own -c overrides, never prompt text (%j)", (args) => {
    const ctx = setup(['.codex', '.codex-secondary']);
    const guard = [
      {
        source: 'user',
        key: `${path.join(ctx.home, '.codex', 'hooks.json')}:pre_tool_use:0:0`,
        enabled: true,
        trustStatus: 'trusted',
        currentHash: 'sha256:g',
      },
    ];
    fs.writeFileSync(path.join(ctx.home, '.codex', 'hooks-list.enabled.json'), JSON.stringify(guard));
    const r = run(ctx, args, { limited: ['.codex'] });
    expect(r.status).toBe(13);
    expect(r.calls.map((c) => c.home)).toEqual(['.codex']);
  });

  it.each([['-p', 'work'], ['--add-dir', '/tmp'], ['--dangerously-bypass-hook-trust'], ['-cfeatures.hooks=true']])(
    'does not rotate an invocation whose hooks the check cannot reproduce (%s)',
    (...flags) => {
      const ctx = setup(['.codex', '.codex-secondary']);
      const r = run(ctx, [...flags, 'review this'], { limited: ['.codex'] });
      expect(r.status).toBe(13);
      expect(r.calls.map((c) => c.home)).toEqual(['.codex']);
    },
  );

  it('recognises the current home through a trailing slash and moves to the next fallback', () => {
    const ctx = setup(['.codex-fallback-1', '.codex-fallback-2']);
    const r = run(ctx, ['review this'], { codexHome: '.codex-fallback-1/', limited: ['.codex-fallback-1/'] });
    expect(r.status).toBe(0);
    expect(r.calls.map((c) => c.home)).toEqual(['.codex-fallback-1', '.codex-fallback-2']);
  });

  it.each(['.codex', '.codex-secondary'])(
    'refuses to rerun when codex cannot report the hooks of %s, even with no hooks on either side',
    (unavailable) => {
      const ctx = setup(['.codex', '.codex-secondary']);
      fs.writeFileSync(path.join(ctx.home, unavailable, 'hooks-list-unavailable'), '');
      const r = run(ctx, ['review this'], { limited: ['.codex'] });
      expect(r.status).toBe(13);
      expect(r.calls.map((c) => c.home)).toEqual(['.codex']);
    },
  );

  it.each([
    ['an ERROR line that only contains the words', [] as string[], 'External service says you hit your usage limit'],
    ['a --json failure that only contains the words', ['--json'], 'Did not hit your usage limit; connection reset'],
  ])('neither reruns nor marks the account for %s', (_label, flags, message) => {
    const ctx = setup(['.codex', '.codex-secondary']);
    const r = run(ctx, [...flags, 'review this'], { limited: ['.codex'], limitMessage: message });
    expect(r.status).toBe(1);
    expect(r.calls.map((c) => c.home)).toEqual(['.codex']);
    expect(fs.existsSync(path.join(ctx.home, '.local', 'state', 'codex-exec', 'exhausted'))).toBe(false);
  });

  it.each([
    ['an out-of-credits error', 'ERROR: Your workspace is out of credits. Ask your workspace owner to refill in order to continue.'],
    ['a usage-limit error', `ERROR: ${LIMIT}`],
  ])('neither reruns nor marks the account when the prompt quotes %s and codex fails for another reason', (_why, quoted) => {
    const ctx = setup(['.codex', '.codex-secondary']);
    const r = run(ctx, ['review this'], { broken: ['.codex'], echo: `Why did this fail?\n${quoted}` });
    expect(r.stderr).toContain(quoted);
    expect(r.status).toBe(1);
    expect(r.calls.map((c) => c.home)).toEqual(['.codex']);
    expect(fs.existsSync(path.join(ctx.home, '.local', 'state', 'codex-exec', 'exhausted'))).toBe(false);
  });

  it('still reruns on a real out-of-credits failure when the prompt quotes the same error', () => {
    const ctx = setup(['.codex', '.codex-secondary']);
    const message = 'Your workspace is out of credits. Ask your workspace owner to refill in order to continue.';
    const r = run(ctx, ['review this'], { limited: ['.codex'], limitMessage: message, echo: `Why?\nERROR: ${message}` });
    expect(r.status).toBe(0);
    expect(r.calls.map((c) => c.home)).toEqual(['.codex', '.codex-secondary']);
  });

  it('lets a structured error kind outrank a usage-limit line on stderr', () => {
    const ctx = setup(['.codex', '.codex-secondary']);
    const r = run(ctx, ['--json', 'review this'], {
      limited: ['.codex'],
      limitMessage: 'The model is not supported',
      extraEnv: { FAKE_LIMIT_KIND: 'other', FAKE_LIMIT_STDERR: LIMIT },
    });
    expect(r.status).toBe(1);
    expect(r.calls.map((c) => c.home)).toEqual(['.codex']);
    expect(fs.existsSync(path.join(ctx.home, '.local', 'state', 'codex-exec', 'exhausted'))).toBe(false);
  });

  it.each([[LIMIT], [REFUSED_LOGIN]])('does not take a line on stderr for the failure a --json run reports: %s', (quoted) => {
    const ctx = setup(['.codex', '.codex-secondary']);
    const r = run(ctx, ['--json', 'review this'], {
      limited: ['.codex'],
      limitMessage: 'The model is not supported',
      extraEnv: { FAKE_LIMIT_STDERR: quoted },
    });
    expect(r.status).toBe(1);
    expect(r.calls.map((c) => c.home)).toEqual(['.codex']);
  });

  it('recognises a usage limit printed in color', () => {
    const ctx = setup(['.codex', '.codex-secondary']);
    const r = run(ctx, ['--color', 'always', 'review this'], { limited: ['.codex'] });
    expect(r.status).toBe(0);
    expect(r.calls.map((c) => c.home)).toEqual(['.codex', '.codex-secondary']);
  });

  it("reruns a --json run whose turn.failed event is a usage limit, and prints only the rerun's events", () => {
    const ctx = setup(['.codex', '.codex-secondary']);
    const r = run(ctx, ['--json', 'review this'], { limited: ['.codex'] });
    expect(r.status).toBe(0);
    expect(r.calls.map((c) => c.home)).toEqual(['.codex', '.codex-secondary']);
    expect(r.stdout).toMatch(
      new RegExp(
        `^\\{"type":"thread\\.started","thread_id":"[0-9a-f-]+"\\}\\nverdict from ${path.join(ctx.home, '.codex-secondary')}\\n$`,
      ),
    );
  });

  it('does not rerun a --json run when the limit sentence is only in an agent message', () => {
    const ctx = setup(['.codex', '.codex-secondary']);
    const r = run(ctx, ['--json', 'review this'], { broken: ['.codex'], echo: LIMIT });
    expect(r.status).toBe(1);
    expect(r.calls.map((c) => c.home)).toEqual(['.codex']);
  });

  it.each([
    ['a --json run', ['--json', 'review this'], {}],
    ['a --json run whose events omit the command', ['--json', 'review this'], { silentJson: true }],
    ['a plain run', ['review this'], {}],
  ])('does not rerun %s that acted before the limit, as its rollout records', (_label, args, extra) => {
    const ctx = setup(['.codex', '.codex-secondary']);
    const r = run(ctx, args, { limited: ['.codex'], acted: ['.codex'], ...extra });
    expect(r.status).toBe(13);
    expect(r.calls.map((c) => c.home)).toEqual(['.codex']);
    expect(r.stderr).toContain(`${path.join(ctx.home, '.codex')} hit its Codex usage limit mid-run after 1 action(s)`);
  });

  it.each([[['review this']], [['--color', 'always', 'review this']]])(
    'reruns %j when only another run on the same account acted meanwhile',
    (args) => {
      const ctx = setup(['.codex', '.codex-secondary']);
      const r = run(ctx, args, { limited: ['.codex'], neighbour: true });
      expect(r.status).toBe(0);
      expect(r.calls.map((c) => c.home)).toEqual(['.codex', '.codex-secondary']);
    },
  );

  it.each([
    [['--yolo', 'review this']],
    [['--dangerously-bypass-approvals-and-sandbox', 'review this']],
    [['--ignore-user-config', 'review this']],
  ])('reruns %j, which never adds a hook the check would miss', (args) => {
    const ctx = setup(['.codex', '.codex-secondary']);
    const r = run(ctx, args, { limited: ['.codex'] });
    expect(r.status).toBe(0);
    expect(r.calls.map((c) => c.home)).toEqual(['.codex', '.codex-secondary']);
  });

  it.each([
    [['review', '--uncommitted']],
    [['review', '--base', 'main', '--title', 'the change']],
    [['review', '--commit=abc123']],
  ])('reruns %j, whose target flags pick a diff and change no hooks', (args) => {
    const ctx = setup(['.codex', '.codex-secondary']);
    const r = run(ctx, args, { limited: ['.codex'] });
    expect(r.status).toBe(0);
    expect(r.calls.map((c) => c.home)).toEqual(['.codex', '.codex-secondary']);
  });

  it('does not rerun when a child thread of the attempt, such as a review, acted', () => {
    const ctx = setup(['.codex', '.codex-secondary']);
    const r = run(ctx, ['review', 'look at the change'], { limited: ['.codex'], acted: ['.codex'], child: true });
    expect(r.status).toBe(13);
    expect(r.calls.map((c) => c.home)).toEqual(['.codex']);
  });

  it.each([
    ['counts the actions in', { acted: ['.codex'] }, 13, ['.codex']],
    ['reruns a refused attempt from', {}, 0, ['.codex', '.codex-secondary']],
  ])('%s a rollout under a symlinked sessions directory', (_label, extra, status, homes) => {
    const ctx = setup(['.codex', '.codex-secondary']);
    fs.mkdirSync(path.join(ctx.root, 'real-sessions'));
    fs.symlinkSync(path.join(ctx.root, 'real-sessions'), path.join(ctx.home, '.codex', 'sessions'));
    const r = run(ctx, ['review this'], { limited: ['.codex'], ...extra });
    expect(r.status).toBe(status);
    expect(r.calls.map((c) => c.home)).toEqual(homes);
    if (status === 13) expect(r.stderr).toContain('mid-run after 1 action(s)');
  });

  it('does not take a rollout without a session_meta for the attempt whose own rollout is missing', () => {
    const ctx = setup(['.codex', '.codex-secondary']);
    const r = run(ctx, ['review this'], { limited: ['.codex'], stray: true });
    expect(r.status).toBe(13);
    expect(r.calls.map((c) => c.home)).toEqual(['.codex']);
    expect(r.stderr).toContain('mid-run after an unknown number of actions');
  });

  it.each([[['--ephemeral', 'review this']], [['--ephemeral', '--json', 'review this']]])(
    'does not rerun %j, which leaves no rollout to show what it did',
    (args) => {
      const ctx = setup(['.codex', '.codex-secondary']);
      const r = run(ctx, args, { limited: ['.codex'] });
      expect(r.status).toBe(13);
      expect(r.calls.map((c) => c.home)).toEqual(['.codex']);
      expect(r.stderr).toContain('mid-run after an unknown number of actions');
    },
  );

  it('does not rerun when no rollout names the session codex reported', () => {
    const ctx = setup(['.codex', '.codex-secondary']);
    fs.mkdirSync(path.join(ctx.home, '.codex', 'sessions'));
    fs.chmodSync(path.join(ctx.home, '.codex', 'sessions'), 0o500);
    try {
      const r = run(ctx, ['review this'], { limited: ['.codex'] });
      expect(r.status).toBe(13);
      expect(r.calls.map((c) => c.home)).toEqual(['.codex']);
      expect(r.stderr).toMatch(/mid-run after an unknown number of actions \([^\n]*\); nothing was rerun/);
    } finally {
      fs.chmodSync(path.join(ctx.home, '.codex', 'sessions'), 0o700);
    }
  });

  it.each([
    ['an MCP call under -s read-only', ['-s', 'read-only', 'review this'], {}],
    ['an entry type codex adds later', ['review this'], { rolloutType: 'some_new_call' }],
    ['an entry type spelled outside snake case', ['review this'], { rolloutType: 'ToolCallV2' }],
    [
      'a call whose arguments look like an inert entry',
      ['--json', 'review this'],
      {
        rolloutRaw:
          '{"timestamp":"t","type":"response_item","payload":{"type":"function_call","arguments":{"type":"message"},"payload":{"type":"reasoning"}}}',
      },
    ],
    ['a line that does not parse', ['review this'], { rolloutRaw: '{"type":"response_item","payload":' }],
  ])('does not rerun after %s', (_label, args, extra) => {
    const ctx = setup(['.codex', '.codex-secondary']);
    const r = run(ctx, args, { limited: ['.codex'], acted: ['.codex'], ...extra });
    expect(r.status).toBe(13);
    expect(r.calls.map((c) => c.home)).toEqual(['.codex']);
    expect(r.stderr).toContain('mid-run after 1 action(s)');
  });

  it.each([
    ['an agent message', ['--json', 'review this'], { rolloutType: 'agent_message' }],
    ['reasoning', ['review this'], { rolloutType: 'reasoning' }],
    ['a call output', ['review this'], { rolloutType: 'function_call_output' }],
  ])('reruns an attempt whose only record before the limit is %s', (_label, args, extra) => {
    const ctx = setup(['.codex', '.codex-secondary']);
    const r = run(ctx, args, { limited: ['.codex'], acted: ['.codex'], ...extra });
    expect(r.status).toBe(0);
    expect(r.calls.map((c) => c.home)).toEqual(['.codex', '.codex-secondary']);
  });

  it('stops the codex it runs when it is itself sent SIGTERM', async () => {
    const ctx = setup(['.codex', '.codex-secondary']);
    const pidFile = path.join(ctx.root, 'codex.pid');
    const wrapper = spawn('bash', [SCRIPT, 'review this'], {
      cwd: ctx.root,
      stdio: 'ignore',
      env: { PATH: `${ctx.bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: ctx.home, FAKE_HANG: pidFile },
    });
    const exited = new Promise<number | null>((resolve) => wrapper.on('exit', (code) => resolve(code)));
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(pidFile) || !fs.readFileSync(pidFile, 'utf8').trim()) {
      if (Date.now() > deadline) throw new Error('fake codex never started');
      await new Promise((r) => setTimeout(r, 25));
    }
    const codexPid = Number(fs.readFileSync(pidFile, 'utf8'));
    wrapper.kill('SIGTERM');
    expect(await exited).toBe(143);
    const alive = () => {
      try {
        process.kill(codexPid, 0);
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false;
        throw err;
      }
    };
    const gone = Date.now() + 5000;
    while (alive() && Date.now() < gone) await new Promise((r) => setTimeout(r, 25));
    expect(alive()).toBe(false);
  });

  describe('when codex leaves its stderr non-blocking, as its npm launcher does', () => {
    const FAKE_NONBLOCKING = `#!/usr/bin/env node
const fs = require('fs');
// Node marks a pipe or FIFO stderr O_NONBLOCK once it writes there; codex's launcher
// then execs the native binary, which panics on the EAGAIN a full pipe returns.
process.stderr.write('header\\n');
const line = Buffer.from('y'.repeat(1023) + '\\n');
for (let i = 0; i < 1024; i++) {
  for (let off = 0; off < line.length; ) {
    try {
      off += fs.writeSync(2, line, off);
    } catch (err) {
      fs.writeFileSync(process.env.FAKE_DONE, String(err.code));
      process.exit(101);
    }
  }
}
fs.writeFileSync(process.env.FAKE_DONE, 'ok');
process.stdout.write('verdict\\n');
`;
    const PAYLOAD = 'header\n' + ('y'.repeat(1023) + '\n').repeat(1024);

    // The caller reads nothing from the wrapper's stderr until codex has finished
    // writing, so no reader drains a pipe while codex fills it.
    async function runUnread(callerNonBlocking: boolean, tailWithoutPid = false) {
      const ctx = setup(['.codex']);
      fs.writeFileSync(path.join(ctx.bin, 'codex'), FAKE_NONBLOCKING, { mode: 0o755 });
      if (tailWithoutPid) {
        const realTail = ['/usr/bin/tail', '/bin/tail'].find((p) => fs.existsSync(p))!;
        fs.writeFileSync(
          path.join(ctx.bin, 'tail'),
          `#!/bin/bash\ncase " $* " in *" --pid"*) echo "tail: illegal option -- -" >&2; exit 1 ;; esac\nexec ${realTail} "$@"\n`,
          { mode: 0o755 },
        );
      }
      const done = path.join(ctx.root, 'done');
      const wrapper = callerNonBlocking
        ? `exec node -e 'process.stderr.write(""); process.execve("/bin/bash", ["bash", ...process.argv.slice(1)], process.env)' "$0" "$@"`
        : 'exec bash "$0" "$@"';
      const child = spawn('bash', ['-c', wrapper, SCRIPT, 'review this'], {
        cwd: ctx.root,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          PATH: `${ctx.bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
          HOME: ctx.home,
          FAKE_DONE: done,
        },
      });
      const exited = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)));
      let spawnError: Error | undefined;
      child.on('error', (err) => (spawnError = err));
      let stdout = '';
      let stderr = '';
      // A listener, then a pause: a child stream with no listener is discarded at exit.
      child.stdout!.on('data', (c: Buffer) => (stdout += c.toString())).pause();
      child.stderr!.on('data', (c: Buffer) => (stderr += c.toString())).pause();
      const deadline = Date.now() + 10_000;
      // The group outlives its leader while tail or tee still hold the wrapper's stderr.
      const killGroup = () => {
        if (child.pid === undefined) return;
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err;
        }
      };
      const killAll = setTimeout(killGroup, deadline - Date.now());
      try {
        while (!fs.existsSync(done) || !fs.readFileSync(done, 'utf8')) {
          if (spawnError) throw spawnError;
          if (child.exitCode !== null)
            throw new Error(`the wrapper exited ${child.exitCode} before codex finished writing`);
          if (Date.now() > deadline) {
            killGroup();
            throw new Error('fake codex never finished writing');
          }
          await new Promise((r) => setTimeout(r, 25));
        }
        child.stdout!.resume();
        child.stderr!.resume();
        const status = await exited;
        return { ctx, status, codexWrite: fs.readFileSync(done, 'utf8'), stdout, stderr };
      } finally {
        clearTimeout(killAll);
        killGroup();
      }
    }

    function expectWhole(r: Awaited<ReturnType<typeof runUnread>>) {
      const modelLine = `codex-exec: model=${CODEX_FAMILY_DEFAULTS.sol}\n`;
      const exitLine = `codex-exec: account=${path.join(r.ctx.home, '.codex')} exit=0\n`;
      expect(r.codexWrite).toBe('ok');
      expect(r.status).toBe(0);
      expect(r.stdout).toBe('verdict\n');
      expect(r.stderr.length).toBe(modelLine.length + PAYLOAD.length + exitLine.length);
      expect(r.stderr.startsWith(modelLine + PAYLOAD)).toBe(true);
      expect(r.stderr.slice(modelLine.length + PAYLOAD.length)).toBe(exitLine);
    }

    it('lets codex finish, and passes its whole stderr on in order before the exit line', async () => {
      expectWhole(await runUnread(false));
    });

    it('passes the whole stderr on after codex exits where tail cannot follow a pid', async () => {
      expectWhole(await runUnread(false, true));
    });

    // process.execve (Node 22.15+) is what carries the flag into the wrapper here, as into codex.
    it.skipIf(typeof (process as { execve?: unknown }).execve !== 'function')(
      'does the same when the stderr the wrapper inherits is itself non-blocking',
      async () => {
        expectWhole(await runUnread(true));
      },
    );
  });

  it('passes any other failure through without a rerun', () => {
    const ctx = setup(['.codex', '.codex-secondary']);
    const r = run(ctx, ['review this'], { broken: ['.codex'] });
    expect(r.status).toBe(1);
    expect(r.calls.map((c) => c.home)).toEqual(['.codex']);
  });

  it('does not rerun when the limit sentence only appears in the echoed prompt', () => {
    const ctx = setup(['.codex', '.codex-secondary']);
    const r = run(ctx, ['review this'], { broken: ['.codex'], echo: `+ fixture: ${LIMIT}` });
    expect(r.status).toBe(1);
    expect(r.calls.map((c) => c.home)).toEqual(['.codex']);
  });

  it('feeds --prompt-file to every attempt as stdin', () => {
    const ctx = setup(['.codex', '.codex-secondary']);
    const prompt = path.join(ctx.root, 'prompt.md');
    fs.writeFileSync(prompt, 'the whole diff');
    const r = run(ctx, ['--prompt-file', prompt, '--', '-m', 'some-model'], { limited: ['.codex'] });
    expect(r.status).toBe(0);
    expect(r.calls).toEqual([
      { home: '.codex', argv: 'exec -m some-model', stdin: 'the whole diff' },
      { home: '.codex-secondary', argv: 'exec -m some-model', stdin: 'the whole diff' },
    ]);
  });

  describe('through the codex shim on PATH', () => {
    it('sends `codex exec` through the rerun, calling the real binary rather than itself', () => {
      const ctx = setup(['.codex', '.codex-secondary']);
      const r = run(ctx, ['exec', '-m', 'some-model', 'review this'], { viaShim: true, limited: ['.codex'] });
      expect(r.status).toBe(0);
      expect(r.calls.map((c) => [c.home, c.argv])).toEqual([
        ['.codex', 'exec -m some-model review this'],
        ['.codex-secondary', 'exec -m some-model review this'],
      ]);
      expect(r.stdout).toBe(`verdict from ${path.join(ctx.home, '.codex-secondary')}\n`);
    });

    it('still reruns when a subcommand word is only a flag value', () => {
      const ctx = setup(['.codex', '.codex-secondary']);
      const r = run(ctx, ['exec', '-m', 'resume', 'review this'], { viaShim: true, limited: ['.codex'] });
      expect(r.status).toBe(0);
      expect(r.calls.map((c) => c.home)).toEqual(['.codex', '.codex-secondary']);
    });

    it('runs the real binary, not the shim, when the wrapper itself is called with the shim on PATH', () => {
      const ctx = setup(['.codex', '.codex-secondary']);
      const r = run(ctx, ['review this'], { shimOnPath: true, limited: ['.codex'], broken: ['.codex-secondary'] });
      expect(r.status).toBe(1);
      expect(r.calls.map((c) => c.home)).toEqual(['.codex', '.codex-secondary']);
      expect(r.stderr).toContain(`codex-exec: account=${path.join(ctx.home, '.codex-secondary')} exit=1`);
    });

    it('refuses login and logout on a Codex home linked to a shared container login, and passes them through elsewhere', () => {
      const ctx = setup(['.codex', '.codex-secondary']);
      fs.rmSync(path.join(ctx.home, '.codex', 'auth.json'));
      fs.symlinkSync('/home/node/.codex-logins/1/auth.json', path.join(ctx.home, '.codex', 'auth.json'));
      for (const args of [['logout'], ['login', '--device-auth']]) {
        const r = run(ctx, args, { viaShim: true });
        expect(r.status, args.join(' ')).toBe(1);
        expect(r.stderr).toContain('shares a container login');
      }
      expect(loggedArgv(ctx)).toEqual([]);
      // Passed through to the real binary, which logs every call it gets.
      run(ctx, ['login', 'status'], { viaShim: true });
      run(ctx, ['logout'], { viaShim: true, codexHome: '.codex-secondary' });
      expect(loggedArgv(ctx)).toEqual(['login status', 'logout']);
    });

    // codex 0.163's own two formats: the date appears only when the reset is on a later local day.
    const limitAt = (minutes: number) => {
      const at = new Date(Date.now() + minutes * 60_000);
      const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      const time = `${at.getHours() % 12 || 12}:${String(at.getMinutes()).padStart(2, '0')} ${at.getHours() < 12 ? 'AM' : 'PM'}`;
      const sameDay = at.toDateString() === new Date().toDateString();
      const when = sameDay ? time : `${months[at.getMonth()]} ${at.getDate()}th, ${at.getFullYear()} ${time}`;
      return `You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at ${when}.`;
    };
    const markedForMinutes = (ctx: ReturnType<typeof setup>, before: number) => {
      const marks = path.join(ctx.home, '.local', 'state', 'codex-exec', 'exhausted');
      const [mark] = fs.readdirSync(marks);
      return (Number(fs.readFileSync(path.join(marks, mark), 'utf8')) - before) / 60;
    };

    it.each([
      ['a reset two days out', 2 * 24 * 60, 2 * 24 * 60],
      ['a reset past a week', 30 * 24 * 60, 7 * 24 * 60],
      ['a reset already past', -60, 60],
    ])('marks the account until the usage limit message says, for %s', (_label, resetInMinutes, expectMinutes) => {
      const ctx = setup(['.codex', '.codex-secondary']);
      const before = Math.floor(Date.now() / 1000);
      run(ctx, ['exec', 'review this'], { viaShim: true, limited: ['.codex'], limitMessage: limitAt(resetInMinutes) });
      expect(Math.abs(markedForMinutes(ctx, before) - expectMinutes)).toBeLessThan(2);
    });

    const minutesLeftToday = () => {
      const midnight = new Date();
      midnight.setHours(24, 0, 0, 0);
      return Math.floor((midnight.getTime() - Date.now()) / 60_000);
    };

    it.skipIf(minutesLeftToday() < 10)(
      'marks the account until a same-day reset, which codex prints as a time alone',
      () => {
        const ctx = setup(['.codex', '.codex-secondary']);
        const resetIn = Math.min(3 * 60, minutesLeftToday() - 5);
        const message = limitAt(resetIn);
        expect(message).toMatch(/try again at \d{1,2}:\d{2} [AP]M\.$/);
        const before = Math.floor(Date.now() / 1000);
        run(ctx, ['exec', 'review this'], { viaShim: true, limited: ['.codex'], limitMessage: message });
        expect(Math.abs(markedForMinutes(ctx, before) - resetIn)).toBeLessThan(2);
      },
    );

    it.each([[['review this']], [['--json', 'review this']]])(
      'takes the reset from the failure itself, not from an older limit message the prompt quotes (%j)',
      (args) => {
        const ctx = setup(['.codex', '.codex-secondary']);
        const before = Math.floor(Date.now() / 1000);
        run(ctx, ['exec', ...args], {
          viaShim: true,
          limited: ['.codex'],
          limitMessage: limitAt(2 * 60),
          echo: `ERROR: ${limitAt(5 * 24 * 60)}`,
        });
        expect(Math.abs(markedForMinutes(ctx, before) - 2 * 60)).toBeLessThan(2);
      },
    );

    it('starts an app-server on the current account again once its mark has expired', () => {
      const ctx = setup(['.codex', '.codex-secondary']);
      run(ctx, ['exec', 'review this'], { viaShim: true, limited: ['.codex'] });
      const marks = path.join(ctx.home, '.local', 'state', 'codex-exec', 'exhausted');
      const [mark] = fs.readdirSync(marks);
      fs.writeFileSync(path.join(marks, mark), `${Math.floor(Date.now() / 1000) - 1}\n`);
      const r = run(ctx, ['app-server'], { viaShim: true });
      expect(r.appServers.at(-1)).toEqual({ home: '<unset>', argv: 'app-server' });
    });

    it('starts an app-server past an exhausted fallback on the next healthy one', () => {
      const ctx = setup(['.codex', '.codex-fallback-1', '.codex-secondary']);
      run(ctx, ['exec', 'review this'], { viaShim: true, limited: ['.codex', '.codex-fallback-1'] });
      const r = run(ctx, ['app-server'], { viaShim: true });
      expect(r.appServers.at(-1)).toEqual({ home: '.codex-secondary', argv: 'app-server' });
    });

    it('runs a passthrough subcommand on the --prompt-file it was given', () => {
      const ctx = setup(['.codex', '.codex-secondary']);
      const prompt = path.join(ctx.root, 'prompt.md');
      fs.writeFileSync(prompt, 'the whole diff');
      const r = run(ctx, ['--prompt-file', prompt, '--', 'resume', '--last'], { limited: ['.codex'] });
      expect(r.calls).toEqual([{ home: '', argv: 'exec resume --last', stdin: 'the whole diff' }]);
    });

    it('reruns a shimmed exec whose stdin is closed', () => {
      const ctx = setup(['.codex', '.codex-secondary']);
      const r = run(ctx, ['exec', 'review this'], { viaShim: true, closeStdin: true, limited: ['.codex'] });
      expect(r.status).toBe(0);
      expect(r.calls.map((c) => c.home)).toEqual(['.codex', '.codex-secondary']);
    });

    it.each([
      [
        'a second checkout of the shim is also on PATH',
        (ctx: ReturnType<typeof setup>) => ({ pathPrefix: [otherShim(ctx)] }),
      ],
      ['CODEX_REAL_BIN names the shim', () => ({ realBin: path.join(SHIM_DIR, 'codex') })],
    ])('finds the real binary when %s', (_label, extra) => {
      const ctx = setup(['.codex', '.codex-secondary']);
      const r = run(ctx, ['exec', 'review this'], { viaShim: true, limited: ['.codex'], ...extra(ctx) });
      expect(r.status).toBe(0);
      expect(r.calls.map((c) => c.home)).toEqual(['.codex', '.codex-secondary']);
    });

    it.each([[['app-server', 'daemon', 'status']], [['app-server', '-c', 'k=v', 'daemon', 'start']]])(
      'leaves %j on the account it was given',
      (args) => {
        const ctx = setup(['.codex', '.codex-secondary']);
        run(ctx, ['exec', 'review this'], { viaShim: true, limited: ['.codex'] });
        const r = run(ctx, args, { viaShim: true });
        expect(r.appServers.at(-1)).toEqual({ home: '<unset>', argv: args.join(' ') });
      },
    );

    it('feeds piped stdin to both attempts', () => {
      const ctx = setup(['.codex', '.codex-secondary']);
      const r = run(ctx, ['exec', '-'], { viaShim: true, limited: ['.codex'], stdin: 'the whole diff' });
      expect(r.status).toBe(0);
      expect(r.calls.map((c) => [c.home, c.stdin])).toEqual([
        ['.codex', 'the whole diff'],
        ['.codex-secondary', 'the whole diff'],
      ]);
    });

    it.each([
      [['exec', 'resume', '--last']],
      [['exec', 'fork', 'some-thread']],
      [['exec', '-m', 'some-model', 'help']],
      [['exec', '-m', 'some-model', '--help']],
      [['login', 'status']],
    ])('runs %j once, directly, on the account it was given', (args) => {
      const ctx = setup(['.codex', '.codex-secondary']);
      const r = run(ctx, args, { viaShim: true, limited: ['.codex'] });
      expect(r.status).toBe(1);
      expect(r.calls).toEqual([{ home: '', argv: args.join(' '), stdin: '' }]);
    });

    // A container's staged fallbacks: on the host a daemon never starts on the containers' ~/.codex-secondary.
    it('starts an app-server on the fallback for an hour after an exec run found the current account limited', () => {
      const ctx = setup(['.codex', '.codex-fallback-1']);
      expect(run(ctx, ['app-server'], { viaShim: true }).appServers).toEqual([{ home: '<unset>', argv: 'app-server' }]);
      run(ctx, ['exec', 'review this'], { viaShim: true, limited: ['.codex'] });
      const r = run(ctx, ['app-server'], { viaShim: true });
      expect(r.appServers.at(-1)).toEqual({ home: '.codex-fallback-1', argv: 'app-server' });
    });

    it("leaves an app-server on a limited account when the fallback does not dispatch that account's hooks", () => {
      const ctx = setup(['.codex', '.codex-fallback-1']);
      const guard = [
        {
          source: 'user',
          key: `${path.join(ctx.home, '.codex', 'hooks.json')}:pre_tool_use:0:0`,
          enabled: true,
          trustStatus: 'trusted',
          currentHash: 'sha256:g',
        },
      ];
      fs.writeFileSync(path.join(ctx.home, '.codex', 'hooks-list.json'), JSON.stringify(guard));
      run(ctx, ['exec', 'review this'], { viaShim: true, limited: ['.codex'] });
      const r = run(ctx, ['app-server'], { viaShim: true });
      expect(r.appServers.at(-1)).toEqual({ home: '<unset>', argv: 'app-server' });
    });

    it('keeps an explicit CODEX_HOME for an app-server', () => {
      const ctx = setup(['.codex', '.codex-secondary']);
      run(ctx, ['exec', 'review this'], { viaShim: true, limited: ['.codex'] });
      const r = run(ctx, ['app-server'], { viaShim: true, codexHome: '.codex' });
      expect(r.appServers.at(-1)).toEqual({ home: '.codex', argv: 'app-server' });
    });
  });
});

// The registration command a container defers to the first codex call, faked at its boundary: it records when it
// ran and prints the home it prepared, or fails.
const FAKE_REGISTER = `#!/usr/bin/env bash
echo "start $(date +%s%N)" >>"$FAKE_REGISTER_LOG"
sleep "\${FAKE_REGISTER_SLEEP:-0}"
if [ -n "\${FAKE_REGISTER_FAILS:-}" ]; then echo "codex: refused — plugin add exploded" >&2; exit 1; fi
mkdir -p "$FAKE_REGISTERED_HOME"
echo "end $(date +%s%N)" >>"$FAKE_REGISTER_LOG"
echo "$FAKE_REGISTERED_HOME"
`;

describe('codex plugin registration deferred to the first codex call', () => {
  function lazySetup() {
    const ctx = setup(['.codex-runtime']);
    fs.rmSync(path.join(ctx.home, '.codex-runtime'), { recursive: true });
    fs.writeFileSync(path.join(ctx.bin, 'bun'), '#!/usr/bin/env bash\nexec bash "$@"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(ctx.root, 'register.sh'), FAKE_REGISTER, { mode: 0o755 });
    const registerLog = path.join(ctx.root, 'register.log');
    const extraEnv = {
      NANOCLAW_CODEX_REGISTER: path.join(ctx.root, 'register.sh'),
      CODEX_HOME: '/nonexistent/codex-plugins-register-on-first-codex-call',
      FAKE_REGISTER_LOG: registerLog,
      FAKE_REGISTERED_HOME: path.join(ctx.home, '.codex-runtime'),
    };
    const registrations = () =>
      fs.existsSync(registerLog) ? fs.readFileSync(registerLog, 'utf8').trim().split('\n').filter(Boolean) : [];
    return { ctx, extraEnv, registrations };
  }

  it.each([
    ['codex exec through the shim', ['exec', 'review this'], true],
    ['codex-exec.sh run by path', ['review this'], false],
  ])('%s registers first, then runs codex in the home the registration printed', (_label, args, viaShim) => {
    const { ctx, extraEnv, registrations } = lazySetup();

    const r = run(ctx, args, { viaShim, extraEnv });

    expect(r.status).toBe(0);
    expect(registrations().map((line) => line.split(' ')[0])).toEqual(['start', 'end']);
    expect(r.calls.map((c) => c.home)).toEqual(['.codex-runtime']);
  });

  it.each([
    ['an app-server', ['app-server'], 'appServers'],
    ['any other codex command', ['--version'], 'calls'],
  ] as const)('%s through the shim runs in the registered home', (_label, args, log) => {
    const { ctx, extraEnv, registrations } = lazySetup();

    const r = run(ctx, [...args], { viaShim: true, extraEnv });

    expect(r.status).toBe(0);
    expect(registrations().map((line) => line.split(' ')[0])).toEqual(['start', 'end']);
    expect(r[log].map((c) => c.home)).toEqual(['.codex-runtime']);
  });

  it('runs two concurrent first calls one registration at a time, and both reach codex in the registered home', async () => {
    const { ctx, extraEnv, registrations } = lazySetup();
    const env = {
      PATH: [SHIM_DIR, ctx.bin, path.dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
      HOME: ctx.home,
      FAKE_LOG: ctx.log,
      FAKE_APP_LOG: ctx.appLog,
      FAKE_REGISTER_SLEEP: '0.4',
      ...extraEnv,
    };
    const call = () =>
      new Promise<number | null>((resolve) => {
        const child = spawn('bash', ['-c', 'codex exec "review this" </dev/null'], { cwd: ctx.root, env });
        child.on('close', resolve);
      });

    expect(await Promise.all([call(), call()])).toEqual([0, 0]);

    const events = registrations().map((line) => line.split(' ')[0]);
    expect(events).toEqual(['start', 'end', 'start', 'end']);
    const homes = fs
      .readFileSync(ctx.log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => path.basename(line.split('\t')[0]));
    expect(homes).toEqual(['.codex-runtime', '.codex-runtime']);
  }, 20_000);

  it.each([
    ['codex exec through the shim', ['exec', 'review this'], true],
    ['an app-server through the shim', ['app-server'], true],
    ['any other codex command through the shim', ['--version'], true],
    ['a root option before exec, which the shim sends straight to codex', ['-m', 'example-model', 'exec', 'review this'], true],
    ['codex-exec.sh run by path', ['review this'], false],
  ])('a failed registration refuses %s: exit 1 and codex never runs', (_label, args, viaShim) => {
    const { ctx, extraEnv } = lazySetup();

    const r = run(ctx, args, { viaShim, extraEnv: { ...extraEnv, FAKE_REGISTER_FAILS: '1' } });

    expect(r.status).toBe(1);
    expect(r.calls).toEqual([]);
    expect(r.appServers).toEqual([]);
    expect(r.stderr).toContain('plugin add exploded');
    expect(r.stderr).toContain('the deferred Codex plugin registration did not complete');
  });

  it('keeps a CODEX_HOME the caller chose, but runs codex there only after the registration completed', () => {
    const { ctx, extraEnv, registrations } = lazySetup();
    fs.mkdirSync(path.join(ctx.home, '.codex-fallback-1'));

    const r = run(ctx, ['exec', 'review this'], {
      viaShim: true,
      extraEnv: { ...extraEnv, CODEX_HOME: path.join(ctx.home, '.codex-fallback-1') },
    });

    expect(r.status).toBe(0);
    expect(registrations().map((line) => line.split(' ')[0])).toEqual(['start', 'end']);
    expect(r.calls.map((c) => c.home)).toEqual(['.codex-fallback-1']);
  });

  it('refuses a CODEX_HOME the caller chose when the registration fails', () => {
    const { ctx, extraEnv } = lazySetup();
    fs.mkdirSync(path.join(ctx.home, '.codex-fallback-1'));

    const r = run(ctx, ['exec', 'review this'], {
      viaShim: true,
      extraEnv: { ...extraEnv, CODEX_HOME: path.join(ctx.home, '.codex-fallback-1'), FAKE_REGISTER_FAILS: '1' },
    });

    expect(r.status).toBe(1);
    expect(r.calls).toEqual([]);
  });
});

// The launch gate's CLI, faked at its boundary: logs each home it checks and refuses those FAKE_VERDICT_FAILS names
// (home basenames, or * for every home).
const FAKE_VERDICT = `#!/usr/bin/env bash
[ "$1" = --check ] || exit 2
echo "$2" >>"$FAKE_VERDICT_LOG"
case ":\${FAKE_VERDICT_FAILS:-}:" in
  *":*:"* | *":$(basename "$2"):"*) echo "codex: refused — Codex refused under $2: plugin registration failed: broken: plugin add exploded" >&2; exit 1 ;;
esac
exit 0
`;

describe('the Codex launch gate in a container', () => {
  function gateSetup(homes: string[], deferred: boolean) {
    const ctx = setup(homes);
    fs.writeFileSync(path.join(ctx.bin, 'bun'), '#!/usr/bin/env bash\nexec bash "$@"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(ctx.root, 'verdict.sh'), FAKE_VERDICT, { mode: 0o755 });
    fs.writeFileSync(path.join(ctx.root, 'register.sh'), FAKE_REGISTER, { mode: 0o755 });
    const verdictLog = path.join(ctx.root, 'verdict.log');
    const extraEnv: Record<string, string> = {
      NANOCLAW_CODEX_VERDICT: path.join(ctx.root, 'verdict.sh'),
      FAKE_VERDICT_LOG: verdictLog,
      ...(deferred
        ? {
            NANOCLAW_CODEX_REGISTER: path.join(ctx.root, 'register.sh'),
            CODEX_HOME: '/nonexistent/codex-plugins-register-on-first-codex-call',
            FAKE_REGISTER_LOG: path.join(ctx.root, 'register.log'),
            FAKE_REGISTERED_HOME: path.join(ctx.home, '.codex-runtime'),
          }
        : {}),
    };
    const checked = () =>
      fs.existsSync(verdictLog)
        ? fs.readFileSync(verdictLog, 'utf8').trim().split('\n').filter(Boolean).map((home) => path.basename(home))
        : [];
    return { ctx, extraEnv, checked };
  }

  const LAUNCHES: Array<[string, string[], boolean]> = [
    ['codex exec through the shim', ['exec', 'review this'], true],
    ['a root option before exec, which the shim sends straight to codex', ['-m', 'example-model', 'exec', 'review this'], true],
    ['an app-server through the shim', ['app-server'], true],
    ['a thread resume through the shim', ['resume', '01a20b41-65c9-7451-ab0f-eca57ecdb0b9'], true],
    ['codex login status through the shim', ['login', 'status'], true],
    ['any other codex command through the shim', ['--version'], true],
    ['codex-exec.sh run by path', ['review this'], false],
  ];

  it.each(LAUNCHES)('a peer container whose registration verdict failed refuses %s: exit 1 and codex never runs', (_label, args, viaShim) => {
    const { ctx, extraEnv, checked } = gateSetup([], true);

    const r = run(ctx, args, { viaShim, extraEnv: { ...extraEnv, FAKE_VERDICT_FAILS: '*' } });

    expect(r.status).toBe(1);
    expect(r.calls).toEqual([]);
    expect(r.appServers).toEqual([]);
    expect(r.stderr).toContain('plugin add exploded');
    expect(checked()).toContain('.codex-runtime');
  });

  it.each(LAUNCHES)('a Codex-primary container whose registration verdict failed refuses %s: exit 1 and codex never runs', (_label, args, viaShim) => {
    const { ctx, extraEnv, checked } = gateSetup(['.codex'], false);

    const r = run(ctx, args, { viaShim, extraEnv: { ...extraEnv, FAKE_VERDICT_FAILS: '*' } });

    expect(r.status).toBe(1);
    expect(r.calls).toEqual([]);
    expect(r.appServers).toEqual([]);
    expect(checked()).toContain('.codex');
  });

  it.each([
    ['logout', ['logout']],
    ['login', ['login', '--device-auth']],
  ])('refuses %s in a peer container whose runtime home links, through the staged login, to the shared one', (_label, args) => {
    const { ctx, extraEnv } = gateSetup(['.codex'], true);
    fs.rmSync(path.join(ctx.home, '.codex', 'auth.json'));
    fs.symlinkSync('/home/node/.codex-logins/1/auth.json', path.join(ctx.home, '.codex', 'auth.json'));
    fs.mkdirSync(path.join(ctx.home, '.codex-runtime'));
    fs.symlinkSync(path.join(ctx.home, '.codex', 'auth.json'), path.join(ctx.home, '.codex-runtime', 'auth.json'));

    const r = run(ctx, args, { viaShim: true, extraEnv });

    expect(r.status).toBe(1);
    expect(r.stderr).toContain('shares a container login');
    expect(r.calls).toEqual([]);
  });

  it('runs codex once the home it starts in passed the gate', () => {
    const { ctx, extraEnv, checked } = gateSetup(['.codex'], false);

    const r = run(ctx, ['exec', 'review this'], { viaShim: true, extraEnv });

    expect(r.status).toBe(0);
    expect(r.calls.map((c) => c.home)).toEqual(['.codex']);
    expect(checked()).toEqual(['.codex']);
  });

  it('refuses a caller-selected fallback whose registration verdict failed, though the runtime home passed', () => {
    const { ctx, extraEnv, checked } = gateSetup(['.codex-fallback-1'], true);

    const r = run(ctx, ['exec', 'review this'], {
      viaShim: true,
      extraEnv: { ...extraEnv, CODEX_HOME: path.join(ctx.home, '.codex-fallback-1'), FAKE_VERDICT_FAILS: '.codex-fallback-1' },
    });

    expect(r.status).toBe(1);
    expect(r.calls).toEqual([]);
    expect(checked()).toContain('.codex-fallback-1');
  });

  it('refuses the rotation onto a fallback whose registration verdict failed: codex runs on the first home only', () => {
    const { ctx, extraEnv } = gateSetup(['.codex', '.codex-secondary'], false);

    const r = run(ctx, ['review this'], {
      limited: ['.codex'],
      extraEnv: { ...extraEnv, FAKE_VERDICT_FAILS: '.codex-secondary' },
    });

    expect(r.status).toBe(1);
    expect(r.calls.map((c) => c.home)).toEqual(['.codex']);
  });
});

describe('moving a thread to the next account', () => {
  const THREAD = '01a20b41-65c9-7451-ab0f-eca57ecdb0b9';
  const REL = path.join('sessions', '2026', '11', '24', `rollout-2026-11-24T01-52-45-${THREAD}.jsonl`);
  const limitIn = (hours: number) => {
    const at = new Date(Date.now() + hours * 3_600_000);
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const time = `${at.getHours() % 12 || 12}:${String(at.getMinutes()).padStart(2, '0')} ${at.getHours() < 12 ? 'AM' : 'PM'}`;
    return `You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at ${months[at.getMonth()]} ${at.getDate()}th, ${at.getFullYear()} ${time}.`;
  };
  const now = () => Math.floor(Date.now() / 1000);
  /** The host layout: ~/.codex-host-secondary is ~/.codex-secondary's account on ~/.codex's store. */
  const host = () => {
    const ctx = setup(['.codex', '.codex-secondary']);
    const primary = path.join(ctx.home, '.codex');
    const shared = path.join(ctx.home, '.codex-host-secondary');
    fs.mkdirSync(shared);
    fs.symlinkSync(path.join(ctx.home, '.codex-secondary', 'auth.json'), path.join(shared, 'auth.json'));
    for (const dir of ['sessions', 'archived_sessions', 'thread-writer-locks', 'hooks', 'rules']) {
      fs.mkdirSync(path.join(primary, dir));
      fs.symlinkSync(path.join(primary, dir), path.join(shared, dir));
    }
    fs.writeFileSync(path.join(primary, 'hooks.json'), '{}');
    fs.symlinkSync(path.join(primary, 'hooks.json'), path.join(shared, 'hooks.json'));
    fs.writeFileSync(path.join(shared, 'config.toml'), `sqlite_home = "${primary}"\n\n[features]\nhooks = true\n`);
    return ctx;
  };
  const rollout = (ctx: ReturnType<typeof setup>, body = 'the whole conversation\n') => {
    const file = path.join(ctx.home, '.codex', REL);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
    return file;
  };
  /** A process holding codex's writer lock on the thread, as a daemon with the thread open does. */
  const holdThread = async (ctx: ReturnType<typeof setup>, home = '.codex') => {
    const lock = path.join(ctx.home, home, 'thread-writer-locks', `${THREAD}.lock`);
    const ready = path.join(ctx.root, 'locked');
    const holder = spawn(
      'bash',
      [
        '-c',
        'exec python3 -c "import fcntl, sys, time; f = open(sys.argv[1], \'a\'); fcntl.flock(f, fcntl.LOCK_EX); open(sys.argv[2], \'w\').close(); time.sleep(30)" "$0" "$1"',
        lock,
        ready,
      ],
      { stdio: 'ignore' },
    );
    const exited = new Promise((resolve) => holder.once('exit', resolve));
    for (let i = 0; i < 50 && !fs.existsSync(ready); i++) await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fs.existsSync(ready)).toBe(true);
    return {
      pid: holder.pid!,
      release: async () => {
        holder.kill('SIGKILL');
        await exited;
      },
    };
  };
  const daemonOf = (ctx: ReturnType<typeof setup>, home: string, pid: number) => {
    fs.mkdirSync(path.join(ctx.home, home, 'app-server-daemon'), { recursive: true });
    fs.writeFileSync(
      path.join(ctx.home, home, 'app-server-daemon', 'daemon.pid'),
      JSON.stringify({ pid, processStartTime: 'x' }),
    );
  };
  const limited = (ctx: ReturnType<typeof setup>, home: string) =>
    run(ctx, ['--is-limited'], { codexHome: home }).status === 0;
  const files = (dir: string): string[] =>
    fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort() : [];

  it("names the home on ~/.codex's store, marks the old account, and copies nothing", () => {
    const ctx = host();
    rollout(ctx);
    const before = files(path.join(ctx.home, '.codex', 'sessions'));
    const r = run(ctx, ['--move-thread', THREAD]);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(`${path.join(ctx.home, '.codex-host-secondary')}\n`);
    expect(limited(ctx, '.codex')).toBe(true);
    expect(limited(ctx, '.codex-host-secondary')).toBe(false);
    expect(files(path.join(ctx.home, '.codex', 'sessions'))).toEqual(before);
    expect(fs.existsSync(path.join(ctx.home, '.codex-secondary', 'sessions'))).toBe(false);
    expect(r.calls).toEqual([]);
  });

  it('moves a thread from the host secondary back to ~/.codex, marking the account both secondary homes share', () => {
    const ctx = host();
    rollout(ctx);
    const r = run(ctx, ['--move-thread', THREAD], { codexHome: '.codex-host-secondary' });
    expect(r.stdout).toBe(`${path.join(ctx.home, '.codex')}\n`);
    expect(limited(ctx, '.codex-secondary')).toBe(true);
    expect(limited(ctx, '.codex')).toBe(false);
  });

  it('without CODEX_HOME, refuses to guess the account once ~/.codex is already marked, marking nothing more', () => {
    const ctx = host();
    rollout(ctx);
    run(ctx, ['--mark-limited', path.join(ctx.home, '.codex')]);
    const r = run(ctx, ['--move-thread', THREAD]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('set CODEX_HOME to the home it hit its limit on');
    expect(limited(ctx, '.codex-secondary')).toBe(false);
  });

  it.skipIf(!fs.existsSync('/proc/locks'))(
    'locates the home whose daemon has the thread open, and exits 7 while none does',
    async () => {
      const ctx = host();
      rollout(ctx);
      expect(run(ctx, ['--locate-thread', THREAD]).status).toBe(7);
      const held = await holdThread(ctx);
      try {
        daemonOf(ctx, '.codex', held.pid + 1_000_000);
        daemonOf(ctx, '.codex-host-secondary', held.pid);
        const r = run(ctx, ['--locate-thread', THREAD]);
        expect(r.status).toBe(0);
        expect(r.stdout).toBe(`${path.join(ctx.home, '.codex-host-secondary')}\n`);
      } finally {
        await held.release();
      }
    },
  );

  it('keeps a known reset when a later mark carries none', () => {
    const ctx = host();
    rollout(ctx);
    run(ctx, ['--mark-limited', path.join(ctx.home, '.codex'), '--message', limitIn(30)]);
    run(ctx, ['--mark-limited', path.join(ctx.home, '.codex')]);
    const marks = path.join(ctx.home, '.local', 'state', 'codex-exec', 'exhausted');
    const mark = fs.readdirSync(marks).find((name) => name.endsWith('%.codex%auth.json'))!;
    expect((Number(fs.readFileSync(path.join(marks, mark), 'utf8')) - now()) / 3600).toBeGreaterThan(29);
  });

  it.each([
    [
      'a real thread-writer-locks/',
      'thread-writer-locks',
      (ctx: ReturnType<typeof setup>) => {
        const locks = path.join(ctx.home, '.codex-host-secondary', 'thread-writer-locks');
        fs.unlinkSync(locks);
        fs.mkdirSync(locks);
      },
    ],
    [
      'its own rules/',
      'rules',
      (ctx: ReturnType<typeof setup>) => {
        const rules = path.join(ctx.home, '.codex-host-secondary', 'rules');
        fs.unlinkSync(rules);
        fs.mkdirSync(rules);
      },
    ],
    [
      'no sqlite_home',
      'config.toml sqlite_home',
      (ctx: ReturnType<typeof setup>) => {
        fs.writeFileSync(path.join(ctx.home, '.codex-host-secondary', 'config.toml'), '[features]\nhooks = true\n');
      },
    ],
  ])("refuses a home on ~/.codex's sessions/ with %s, naming it", (_label, entry, breakIt) => {
    const ctx = host();
    rollout(ctx);
    breakIt(ctx);
    const r = run(ctx, ['--move-thread', THREAD]);
    expect(r.status).toBe(3);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain(`not its ${entry}, so it is not used`);
  });

  const expireMarks = (ctx: ReturnType<typeof setup>) => {
    const marks = path.join(ctx.home, '.local', 'state', 'codex-exec', 'exhausted');
    for (const mark of fs.readdirSync(marks)) fs.writeFileSync(path.join(marks, mark), `${now() - 1}\n`);
  };

  it('without CODEX_HOME, moves a thread from the home it last opened on, even after the other mark expired', () => {
    const ctx = host();
    rollout(ctx);
    expect(run(ctx, [THREAD], { entry: 'codex-move', viaShim: true }).calls.map((c) => c.home)).toEqual([
      '.codex-host-secondary',
    ]);
    expireMarks(ctx);
    const r = run(ctx, ['--move-thread', THREAD]);
    expect(r.stdout).toBe(`${path.join(ctx.home, '.codex')}\n`);
    expect(limited(ctx, '.codex-secondary')).toBe(true);
    expect(limited(ctx, '.codex')).toBe(false);
  });

  it('records a home only once the thread opens there, not when a move merely names it', () => {
    const ctx = host();
    rollout(ctx);
    expect(run(ctx, ['--move-thread', THREAD]).stdout).toBe(`${path.join(ctx.home, '.codex-host-secondary')}\n`);
    expireMarks(ctx);
    expect(run(ctx, ['--move-thread', THREAD]).stdout).toBe(`${path.join(ctx.home, '.codex-host-secondary')}\n`);
    expect(limited(ctx, '.codex-secondary')).toBe(false);
  });

  it('asks for CODEX_HOME for an unrecorded thread begun before a new session started away from ~/.codex', () => {
    const ctx = host();
    rollout(ctx);
    fs.utimesSync(path.join(ctx.home, '.codex', REL), now() - 60, now() - 60);
    run(ctx, ['--mark-limited', path.join(ctx.home, '.codex')]);
    expect(run(ctx, [], { viaShim: true }).calls.map((c) => c.home)).toEqual(['.codex-host-secondary']);
    expireMarks(ctx);
    const r = run(ctx, ['--move-thread', THREAD]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('set CODEX_HOME');
  });

  it.skipIf(!fs.existsSync('/proc/locks'))(
    "records nothing for a resume another home's daemon already has open, so codex-move still marks that home",
    async () => {
      const ctx = host();
      rollout(ctx, `${JSON.stringify({ type: 'session_meta', payload: { id: THREAD, cwd: ctx.root } })}\n`);
      expect(run(ctx, [THREAD], { entry: 'codex-move', viaShim: true }).calls.map((c) => c.home)).toEqual([
        '.codex-host-secondary',
      ]);
      const held = await holdThread(ctx);
      try {
        daemonOf(ctx, '.codex-host-secondary', held.pid);
        run(ctx, ['resume', THREAD], { viaShim: true, codexHome: '.codex' });
      } finally {
        await held.release();
      }
      expireMarks(ctx);
      const r = run(ctx, ['--move-thread', THREAD]);
      expect(r.stdout).toBe(`${path.join(ctx.home, '.codex')}\n`);
      expect(limited(ctx, '.codex-secondary')).toBe(true);
    },
  );

  it.each([
    ['the host, without a host secondary', false, ['<unset>']],
    ['a container, over its staged fallbacks', true, ['.codex-fallback-1']],
  ])('starts a bare app-server after ~/.codex was marked limited on %s', (_label, container, homes) => {
    const ctx = setup(container ? ['.codex', '.codex-fallback-1', '.codex-secondary'] : ['.codex', '.codex-secondary']);
    run(ctx, ['--mark-limited', path.join(ctx.home, '.codex')]);
    const r = run(ctx, ['app-server'], { viaShim: true });
    expect(r.appServers.map((a) => a.home)).toEqual(homes);
  });

  it("keeps a shim resume on its account when the thread's saved directory cannot be read", () => {
    const ctx = host();
    rollout(ctx);
    run(ctx, ['--mark-limited', path.join(ctx.home, '.codex')]);
    expect(run(ctx, ['resume', THREAD], { viaShim: true }).calls.map((c) => c.home)).toEqual(['']);
  });

  it('refuses a home whose sqlite_home only a broader TOML reading would match', () => {
    const ctx = host();
    rollout(ctx);
    fs.writeFileSync(path.join(ctx.home, '.codex', 'config.toml'), "sqlite_home = 'elsewhere' extra\n");
    const r = run(ctx, ['--move-thread', THREAD]);
    expect(r.status).toBe(3);
    expect(r.stderr).toContain('not its config.toml sqlite_home');
  });

  it("judges a shim resume's hooks in the thread's saved directory, not the one it was launched from", () => {
    const ctx = host();
    const project = path.join(ctx.root, 'project');
    fs.mkdirSync(path.join(project, 'project-hooks'), { recursive: true });
    const guard = [
      {
        source: 'project',
        key: `${path.join(project, '.codex', 'hooks.json')}:pre_tool_use:0:0`,
        enabled: true,
        trustStatus: 'trusted',
        currentHash: 'sha256:p',
      },
    ];
    fs.writeFileSync(path.join(project, 'project-hooks', '.codex.json'), JSON.stringify(guard));
    rollout(ctx, `${JSON.stringify({ type: 'session_meta', payload: { id: THREAD, cwd: project } })}\n`);
    run(ctx, ['--mark-limited', path.join(ctx.home, '.codex')]);
    const r = run(ctx, ['resume', THREAD], { viaShim: true });
    expect(r.calls.map((c) => c.home)).toEqual(['']);
    expect(r.stderr).toContain('HOOK TRUST DRIFT');
  });

  it('never names an account on another store, where the resume would find no rollout', () => {
    const ctx = setup(['.codex', '.codex-secondary']);
    rollout(ctx);
    const r = run(ctx, ['--move-thread', THREAD]);
    expect(r.status).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('shares its sessions/');
  });

  it('marks the old account until the reset its message names, and names none while the other is marked', () => {
    const ctx = host();
    rollout(ctx);
    expect(run(ctx, ['--mark-limited', path.join(ctx.home, '.codex-secondary')]).status).toBe(0);
    const r = run(ctx, ['--move-thread', THREAD, '--message', limitIn(30)]);
    expect(r.status).toBe(1);
    const marks = path.join(ctx.home, '.local', 'state', 'codex-exec', 'exhausted');
    const mark = fs.readdirSync(marks).find((name) => name.endsWith('%.codex%auth.json'))!;
    expect(Math.abs((Number(fs.readFileSync(path.join(marks, mark), 'utf8')) - now()) / 3600 - 30)).toBeLessThan(0.05);
  });

  it('leaves the thread where it is, exit 3, when the next account does not dispatch its hooks', () => {
    const ctx = host();
    rollout(ctx);
    const guard = [
      {
        source: 'user',
        key: `${path.join(ctx.home, '.codex', 'hooks.json')}:pre_tool_use:0:0`,
        enabled: true,
        trustStatus: 'trusted',
        currentHash: 'sha256:g',
      },
    ];
    fs.writeFileSync(path.join(ctx.home, '.codex', 'hooks-list.json'), JSON.stringify(guard));
    const r = run(ctx, ['--move-thread', THREAD]);
    expect(r.status).toBe(3);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('HOOK TRUST DRIFT');
  });

  it.each([
    ['no rollout of the thread exists', THREAD, 4],
    ['the id is not a thread id', '../../etc/passwd', 2],
  ])('refuses, marking nothing, when %s', (_label, id, status) => {
    const ctx = host();
    const r = run(ctx, ['--move-thread', id]);
    expect(r.status).toBe(status);
    expect(r.stdout).toBe('');
    expect(limited(ctx, '.codex')).toBe(false);
  });

  it('runs the hook check in the directory the thread was started in, so a project guard counts', () => {
    const ctx = host();
    const project = path.join(ctx.root, 'project');
    fs.mkdirSync(path.join(project, 'project-hooks'), { recursive: true });
    const guard = [
      {
        source: 'project',
        key: `${path.join(project, '.codex', 'hooks.json')}:pre_tool_use:0:0`,
        enabled: true,
        trustStatus: 'trusted',
        currentHash: 'sha256:p',
      },
    ];
    fs.writeFileSync(path.join(project, 'project-hooks', '.codex.json'), JSON.stringify(guard));
    rollout(ctx, `${JSON.stringify({ type: 'session_meta', payload: { id: THREAD, cwd: project } })}\n`);
    const r = run(ctx, ['--move-thread', THREAD]);
    expect(r.status).toBe(3);
    expect(r.stderr).toContain('HOOK TRUST DRIFT');
  });

  it.skipIf(!fs.existsSync('/proc/locks'))(
    "refuses, marking nothing, while a process holds codex's writer lock on the thread, and moves once it lets go",
    async () => {
      const ctx = host();
      rollout(ctx);
      const lock = path.join(ctx.home, '.codex', 'thread-writer-locks', `${THREAD}.lock`);
      const ready = path.join(ctx.root, 'locked');
      const holder = spawn('bash', ['-c', 'exec 9>"$0"; flock 9; : >"$1"; sleep 30', lock, ready], { stdio: 'ignore' });
      try {
        for (let i = 0; i < 50 && !fs.existsSync(ready); i++) await new Promise((resolve) => setTimeout(resolve, 100));
        const r = run(ctx, ['--move-thread', THREAD]);
        expect(r.status).toBe(5);
        expect(r.stderr).toContain(`still holds thread ${THREAD} open`);
        expect(limited(ctx, '.codex')).toBe(false);
      } finally {
        holder.kill('SIGKILL');
        await new Promise((resolve) => holder.on('exit', resolve));
      }
      expect(run(ctx, ['--move-thread', THREAD]).status).toBe(0);
    },
  );

  it.each([
    ['the host secondary, which shares the store', true, ['.codex-host-secondary']],
    ['~/.codex, when no other account shares the store', false, ['']],
  ])('reopens a conversation through the shim, after ~/.codex was marked limited, on %s', (_label, shared, homes) => {
    const ctx = shared ? host() : setup(['.codex', '.codex-secondary']);
    rollout(ctx, `${JSON.stringify({ type: 'session_meta', payload: { id: THREAD, cwd: ctx.root } })}\n`);
    run(ctx, ['--mark-limited', path.join(ctx.home, '.codex')]);
    const r = run(ctx, ['resume', THREAD], { viaShim: true });
    expect(r.calls.map((c) => c.home)).toEqual(homes);
  });

  it("starts a new session on ~/.codex's store when another account shares it, even past a free account elsewhere", () => {
    const ctx = host();
    fs.mkdirSync(path.join(ctx.home, '.codex-fallback-1'));
    fs.writeFileSync(path.join(ctx.home, '.codex-fallback-1', 'auth.json'), '{"other": true}');
    run(ctx, ['--mark-limited', path.join(ctx.home, '.codex')]);
    run(ctx, ['--mark-limited', path.join(ctx.home, '.codex-host-secondary')]);
    expect(run(ctx, [], { viaShim: true }).calls.map((c) => c.home)).toEqual(['']);
  });

  it.each([['--last'], ['--all']])(
    'keeps resume %s, which picks among the current account’s own conversations, on ~/.codex',
    (flag) => {
      const ctx = host();
      run(ctx, ['--mark-limited', path.join(ctx.home, '.codex')]);
      expect(run(ctx, ['resume', flag], { viaShim: true }).calls.map((c) => c.home)).toEqual(['']);
    },
  );

  it('reruns a limited host exec on the host secondary, never on the same account under ~/.codex-secondary', () => {
    const ctx = host();
    expect(run(ctx, ['review this'], { limited: ['.codex'] }).calls.map((c) => c.home)).toEqual([
      '.codex',
      '.codex-host-secondary',
    ]);
    const back = run(host(), ['review this'], {
      codexHome: '.codex-host-secondary',
      limited: ['.codex-host-secondary'],
    });
    expect(back.calls.map((c) => c.home)).toEqual(['.codex-host-secondary', '.codex']);
  });

  it('codex-move refuses --last, which would open some other conversation', () => {
    const ctx = host();
    rollout(ctx);
    const r = run(ctx, [THREAD, '--last'], { entry: 'codex-move', viaShim: true });
    expect(r.status).toBe(2);
    expect(r.calls).toEqual([]);
    expect(limited(ctx, '.codex')).toBe(false);
  });

  it('--wait-released returns silently when the thread has no writer', () => {
    const ctx = host();
    rollout(ctx);
    const r = run(ctx, ['--wait-released', THREAD]);
    expect(r).toMatchObject({ status: 0, stdout: '', stderr: '', calls: [], appServers: [] });
    expect(limited(ctx, '.codex')).toBe(false);
  });

  it.skipIf(!fs.existsSync('/proc/locks'))(
    '--wait-released exits 4 when a writer holds the lock but the rollout is missing',
    async () => {
      const ctx = host();
      const held = await holdThread(ctx);
      try {
        const r = run(ctx, ['--wait-released', THREAD], { extraEnv: { CODEX_MOVE_WAIT_SECONDS: '1' } });
        expect(r.status, r.stderr).toBe(4);
        expect(r.stderr).toContain(`holds a rollout of thread ${THREAD}`);
        expect(r.stderr).not.toContain('waiting for Codex to release thread');
      } finally {
        await held.release();
      }
    },
  );

  it('codex-move judges hooks under the options the resume gets, and refuses a move they would leave unguarded', () => {
    const ctx = host();
    rollout(ctx);
    const guard = [
      {
        source: 'user',
        key: `${path.join(ctx.home, '.codex', 'hooks.json')}:pre_tool_use:0:0`,
        enabled: true,
        trustStatus: 'trusted',
        currentHash: 'sha256:g',
      },
    ];
    fs.writeFileSync(path.join(ctx.home, '.codex', 'hooks-list.enabled.json'), JSON.stringify(guard));
    const r = run(ctx, [THREAD, '-c', 'features.hooks=true'], { entry: 'codex-move', viaShim: true });
    expect(r.status).toBe(3);
    expect(r.calls).toEqual([]);
  });

  const claimsDir = (ctx: ReturnType<typeof setup>) => path.join(ctx.home, '.claude', 'anderton');
  /** agent-anderton names a project's claim by the git blob hash of its root. */
  const projectKey = (root: string) =>
    createHash('sha1')
      .update(`blob ${Buffer.byteLength(root)}\0${root}`)
      .digest('hex');
  const checkout = (ctx: ReturnType<typeof setup>) => {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(ctx.root, 'repo-')));
    const init = spawnSync('bash', ['-c', 'git init -q "$0"', repo], {
      env: { PATH: '/usr/bin:/bin', HOME: ctx.home },
    });
    expect(init.status).toBe(0);
    return repo;
  };
  const andertonClaim = (ctx: ReturnType<typeof setup>, claim: Record<string, unknown>, name?: string) => {
    fs.mkdirSync(claimsDir(ctx), { recursive: true });
    const file = path.join(claimsDir(ctx), name ?? `${projectKey(String(claim.root))}.json`);
    fs.writeFileSync(file, JSON.stringify(claim));
    return file;
  };
  const installAnderton = (ctx: ReturnType<typeof setup>, body: string, extraRecords: string[] = []) => {
    const install = path.join(ctx.root, 'plugin');
    const scripts = path.join(install, 'skills', 'anderton', 'scripts');
    fs.mkdirSync(scripts, { recursive: true });
    fs.writeFileSync(path.join(scripts, 'codex-anderton.sh'), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
    fs.mkdirSync(path.join(ctx.home, '.claude', 'plugins'), { recursive: true });
    fs.writeFileSync(
      path.join(ctx.home, '.claude', 'plugins', 'installed_plugins.json'),
      JSON.stringify({
        plugins: {
          'agent-anderton@agent-anderton': [...extraRecords, install].map((installPath) => ({ installPath })),
        },
      }),
    );
  };
  const launcherLog = (ctx: ReturnType<typeof setup>) => path.join(ctx.root, 'launcher.log');
  const moveHandler = (ctx: ReturnType<typeof setup>) =>
    `if [ "\${1:-}" = --move ]; then :; fi\nprintf '%s\\n' "$PWD" "$*" "\${CLAUDE_CODE_SESSION_ID-unset}" "\${CLAUDE_PID-unset}" > ${JSON.stringify(launcherLog(ctx))}`;
  const refusedBeforeRotation = (ctx: ReturnType<typeof setup>, r: ReturnType<typeof run>) => {
    expect(r.status).toBe(2);
    expect(fs.existsSync(launcherLog(ctx))).toBe(false);
    expect(r.calls).toEqual([]);
    expect(limited(ctx, '.codex')).toBe(false);
  };

  it.skipIf(!fs.existsSync('/proc/locks')).each(['wait helper', 'plain thread', 'Anderton'])(
    '%s waits for a writer to release, or refuses before moving if it stays open',
    async (entry) => {
      const ctx = host();
      rollout(ctx);
      const anderton = entry === 'Anderton';
      const lockHome = anderton ? '.codex-host-secondary' : '.codex';
      if (anderton) {
        const repo = checkout(ctx);
        andertonClaim(ctx, {
          provider: 'codex',
          sessionId: THREAD,
          codexHome: path.join(ctx.home, lockHome),
          root: repo,
        });
        installAnderton(ctx, moveHandler(ctx));
      }
      const invoke = (seconds: string) => {
        const extraEnv = { CODEX_MOVE_WAIT_SECONDS: seconds };
        return entry === 'wait helper'
          ? run(ctx, ['--wait-released', THREAD], { extraEnv })
          : run(ctx, [THREAD], { entry: 'codex-move', viaShim: true, extraEnv });
      };
      const held = await holdThread(ctx, lockHome);
      try {
        const timedOut = invoke('1');
        expect(timedOut).toMatchObject({ status: 5, stdout: '', calls: [], appServers: [] });
        expect(timedOut.stderr).toContain(`still holds thread ${THREAD} open (its writer lock)`);
        expect(timedOut.stderr).toContain('still open after 1 s: is a Codex window still showing it?');
        expect(fs.existsSync(launcherLog(ctx))).toBe(false);
        expect(limited(ctx, '.codex')).toBe(false);

        fs.writeFileSync(
          path.join(ctx.bin, 'sleep'),
          `#!/usr/bin/env bash\nkill -KILL ${held.pid}\nexec /usr/bin/sleep "$@"\n`,
          { mode: 0o755 },
        );
        const released = invoke('5');
        expect(released.status, released.stderr).toBe(0);
        expect(released.stderr.match(/waiting for Codex to release thread/g)).toHaveLength(1);
        if (anderton) {
          expect(fs.readFileSync(launcherLog(ctx), 'utf8')).toContain(`\n--move ${THREAD}\n`);
        } else if (entry === 'plain thread') {
          expect(released.calls).toEqual([{ home: '.codex-host-secondary', argv: `resume ${THREAD}`, stdin: '' }]);
        } else {
          expect(released).toMatchObject({ stdout: '', calls: [], appServers: [] });
          expect(limited(ctx, '.codex')).toBe(false);
        }
      } finally {
        await held.release();
      }
    },
  );

  it("codex-move hands a Codex Anderton's thread to the installed agent-anderton's --move, from the claim's checkout", () => {
    const ctx = host();
    rollout(ctx);
    const repo = checkout(ctx);
    andertonClaim(ctx, { provider: 'codex', sessionId: THREAD, codexHome: path.join(ctx.home, '.codex'), root: repo });
    installAnderton(ctx, moveHandler(ctx));
    const r = run(ctx, [THREAD, '-c', 'k=v'], {
      entry: 'codex-move',
      viaShim: true,
      extraEnv: { CLAUDE_CODE_SESSION_ID: 'a-calling-claude-session', CLAUDE_PID: '1' },
    });
    expect(r.status).toBe(0);
    expect(r.stderr).not.toContain('waiting for Codex to release thread');
    expect(fs.readFileSync(launcherLog(ctx), 'utf8')).toBe(`${repo}\n--move ${THREAD} -c k=v\nunset\nunset\n`);
    expect(r.calls).toEqual([]);
    expect(limited(ctx, '.codex')).toBe(false);
  });

  it('codex-move hands over a scoped claim, whose file agent-anderton finds by its root', () => {
    const ctx = host();
    rollout(ctx);
    const repo = checkout(ctx);
    andertonClaim(
      ctx,
      { provider: 'codex', sessionId: THREAD, root: repo, scope: 'workgroup:acme/ops' },
      'any-name.json',
    );
    installAnderton(ctx, moveHandler(ctx));
    const r = run(ctx, [THREAD], { entry: 'codex-move', viaShim: true });
    expect(r.status).toBe(0);
    expect(fs.readFileSync(launcherLog(ctx), 'utf8')).toBe(`${repo}\n--move ${THREAD}\nunset\nunset\n`);
  });

  it.each([
    ['has no --move', 'exec codex "$@"', 'no installed agent-anderton can move one'],
    ['names --move only in a comment', 'NOTE_ONLY', 'no installed agent-anderton can move one'],
  ])('codex-move refuses, moving nothing, a Codex Anderton whose installed launcher %s', (_label, body, message) => {
    const ctx = host();
    rollout(ctx);
    andertonClaim(ctx, { provider: 'codex', sessionId: THREAD, root: checkout(ctx) });
    installAnderton(
      ctx,
      body === 'NOTE_ONLY'
        ? `# a later version: if [ "\${1:-}" = --move ]; then\nprintf '%s\\n' "$*" > ${JSON.stringify(launcherLog(ctx))}`
        : body,
    );
    const r = run(ctx, [THREAD], { entry: 'codex-move', viaShim: true });
    refusedBeforeRotation(ctx, r);
    expect(r.stderr).toContain(message);
  });

  it('codex-move finds the launcher through the installed plugin records, past a stale one', () => {
    const ctx = host();
    rollout(ctx);
    const repo = checkout(ctx);
    andertonClaim(ctx, { provider: 'codex', sessionId: THREAD, root: repo });
    installAnderton(ctx, moveHandler(ctx), [path.join(ctx.root, 'gone')]);
    const r = run(ctx, [THREAD], { entry: 'codex-move', viaShim: true });
    expect(r.status).toBe(0);
    expect(fs.readFileSync(launcherLog(ctx), 'utf8')).toBe(`${repo}\n--move ${THREAD}\nunset\nunset\n`);
    expect(r.calls).toEqual([]);
  });

  it('codex-move refuses, moving nothing, when the plugin records hold more than one agent-anderton launcher', () => {
    const ctx = host();
    rollout(ctx);
    andertonClaim(ctx, { provider: 'codex', sessionId: THREAD, root: checkout(ctx) });
    const other = path.join(ctx.root, 'other-plugin');
    const otherScripts = path.join(other, 'skills', 'anderton', 'scripts');
    fs.mkdirSync(otherScripts, { recursive: true });
    fs.writeFileSync(path.join(otherScripts, 'codex-anderton.sh'), `#!/usr/bin/env bash\n${moveHandler(ctx)}\n`, {
      mode: 0o755,
    });
    installAnderton(ctx, moveHandler(ctx), [other]);
    const r = run(ctx, [THREAD], { entry: 'codex-move', viaShim: true });
    refusedBeforeRotation(ctx, r);
    expect(r.stderr).toContain('2 agent-anderton install records');
    expect(r.stderr).toContain(other);
  });

  it('codex-move refuses, moving nothing and naming both, a thread two Codex claims hold', () => {
    const ctx = host();
    rollout(ctx);
    const first = andertonClaim(ctx, { provider: 'codex', sessionId: THREAD, root: checkout(ctx) });
    const second = andertonClaim(
      ctx,
      { provider: 'codex', sessionId: THREAD, root: checkout(ctx), scope: 'x' },
      'second.json',
    );
    installAnderton(ctx, moveHandler(ctx));
    const r = run(ctx, [THREAD], { entry: 'codex-move', viaShim: true });
    refusedBeforeRotation(ctx, r);
    expect(r.stderr).toContain(first);
    expect(r.stderr).toContain(second);
  });

  it('codex-move refuses, moving nothing and naming it, a claim file it cannot parse', () => {
    const ctx = host();
    rollout(ctx);
    fs.mkdirSync(claimsDir(ctx), { recursive: true });
    const broken = path.join(claimsDir(ctx), 'broken.json');
    fs.writeFileSync(broken, `{"provider":"codex","sessionId":"${THREAD}",`);
    installAnderton(ctx, moveHandler(ctx));
    const r = run(ctx, [THREAD], { entry: 'codex-move', viaShim: true });
    refusedBeforeRotation(ctx, r);
    expect(r.stderr).toContain(broken);
  });

  it('codex-move moves a plain thread past an unparseable claim that does not name it, saying so', () => {
    const ctx = host();
    rollout(ctx);
    fs.mkdirSync(claimsDir(ctx), { recursive: true });
    const broken = path.join(claimsDir(ctx), 'broken.json');
    fs.writeFileSync(broken, '{"provider":"codex","sessionId":"another-thread",');
    const r = run(ctx, [THREAD], { entry: 'codex-move', viaShim: true });
    expect(r.status).toBe(0);
    expect(r.calls).toEqual([{ home: '.codex-host-secondary', argv: `resume ${THREAD}`, stdin: '' }]);
    expect(r.stderr).toContain(`skipping unparseable Anderton claim ${broken}`);
  });

  it.skipIf(process.getuid?.() === 0).each([
    ['present', false],
    ['absent', true],
  ])('codex-move refuses, moving nothing and naming it, a claim file it cannot read, jq %s', (_label, withoutJq) => {
    const ctx = host();
    rollout(ctx);
    const unreadable = andertonClaim(ctx, { provider: 'claude', sessionId: 'another-session', root: checkout(ctx) });
    fs.chmodSync(unreadable, 0o000);
    const r = run(ctx, [THREAD], {
      entry: 'codex-move',
      viaShim: true,
      ...(withoutJq ? { extraEnv: { PATH: pathWithoutJq(ctx) } } : {}),
    });
    refusedBeforeRotation(ctx, r);
    expect(r.stderr).toContain(`the Anderton claim ${unreadable} cannot be read`);
  });

  it('codex-move hands the launcher a relative CLAUDE_CONFIG_DIR made absolute before it enters the claim root', () => {
    const ctx = host();
    rollout(ctx);
    const repo = checkout(ctx);
    andertonClaim(ctx, { provider: 'codex', sessionId: THREAD, root: repo });
    installAnderton(
      ctx,
      `if [ "\${1:-}" = --move ]; then :; fi\nprintf '%s\\n' "$PWD" "$CLAUDE_CONFIG_DIR" > ${JSON.stringify(launcherLog(ctx))}`,
    );
    const r = run(ctx, [THREAD], {
      entry: 'codex-move',
      viaShim: true,
      extraEnv: { CLAUDE_CONFIG_DIR: path.join('home', '.claude') },
    });
    expect(r.status).toBe(0);
    expect(fs.readFileSync(launcherLog(ctx), 'utf8')).toBe(
      `${repo}\n${path.join(fs.realpathSync(ctx.root), 'home', '.claude')}\n`,
    );
  });

  it.each([
    ['a subdirectory of a checkout, not its root', true],
    ['a checkout whose claim file is named for no root', false],
  ])('codex-move refuses, moving nothing, a Codex claim whose root is %s', (_label, subdirectory) => {
    const ctx = host();
    rollout(ctx);
    const repo = checkout(ctx);
    const root = subdirectory ? path.join(repo, 'sub') : repo;
    fs.mkdirSync(root, { recursive: true });
    andertonClaim(ctx, { provider: 'codex', sessionId: THREAD, root }, subdirectory ? undefined : 'claim.json');
    installAnderton(ctx, moveHandler(ctx));
    const r = run(ctx, [THREAD], { entry: 'codex-move', viaShim: true });
    refusedBeforeRotation(ctx, r);
    expect(r.stderr).toContain('does not hold it');
  });

  it("codex-move moves a thread whose only claim is another provider's as any other", () => {
    const ctx = host();
    rollout(ctx);
    andertonClaim(ctx, { provider: 'claude', sessionId: THREAD, root: checkout(ctx) });
    const r = run(ctx, [THREAD], { entry: 'codex-move', viaShim: true });
    expect(r.calls).toEqual([{ home: '.codex-host-secondary', argv: `resume ${THREAD}`, stdin: '' }]);
  });

  /** A PATH holding every tool the host has except jq, as PATH lookup finds it (node is not always in /usr/bin). */
  const pathWithoutJq = (ctx: ReturnType<typeof setup>) => {
    const dir = path.join(ctx.root, 'no-jq');
    fs.mkdirSync(dir);
    const linked = new Set(['jq']);
    for (const from of (process.env.PATH ?? '').split(':')) {
      if (!from || !fs.statSync(from, { throwIfNoEntry: false })?.isDirectory()) continue;
      for (const name of fs.readdirSync(from)) {
        const target = path.join(from, name);
        if (linked.has(name)) continue;
        try {
          if (!fs.statSync(target).isFile()) continue;
          fs.accessSync(target, fs.constants.X_OK);
        } catch (err) {
          if (!['EACCES', 'ELOOP', 'ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
          continue;
        }
        linked.add(name);
        fs.symlinkSync(target, path.join(dir, name));
      }
    }
    return [SHIM_DIR, ctx.bin, dir].join(':');
  };

  it('codex-move without jq moves a thread no claim names, past an unrelated claim, exactly as before', () => {
    const ctx = host();
    rollout(ctx);
    andertonClaim(ctx, { provider: 'claude', sessionId: 'another-session', root: checkout(ctx) });
    const r = run(ctx, [THREAD], { entry: 'codex-move', viaShim: true, extraEnv: { PATH: pathWithoutJq(ctx) } });
    expect(r.status).toBe(0);
    expect(r.calls).toEqual([{ home: '.codex-host-secondary', argv: `resume ${THREAD}`, stdin: '' }]);
  });

  it('codex-move without jq refuses, moving nothing, a thread a claim file names', () => {
    const ctx = host();
    rollout(ctx);
    andertonClaim(ctx, { provider: 'codex', sessionId: THREAD, root: checkout(ctx) });
    const r = run(ctx, [THREAD], { entry: 'codex-move', viaShim: true, extraEnv: { PATH: pathWithoutJq(ctx) } });
    refusedBeforeRotation(ctx, r);
    expect(r.stderr).toContain('jq is not on PATH');
  });

  it('codex-move resumes the thread under the account it moved to', () => {
    const ctx = host();
    rollout(ctx);
    const r = run(ctx, [THREAD], { entry: 'codex-move', viaShim: true });
    expect(r.status).toBe(0);
    expect(r.stderr).not.toContain('waiting for Codex to release thread');
    expect(r.calls).toEqual([{ home: '.codex-host-secondary', argv: `resume ${THREAD}`, stdin: '' }]);
  });

  it('--is-limited answers from the mark alone: limited until the mark expires', () => {
    const ctx = setup(['.codex', '.codex-secondary']);
    expect(run(ctx, ['--is-limited'], { entry: 'codex-accounts', viaShim: true }).status).toBe(1);
    run(ctx, ['--mark-limited', path.join(ctx.home, '.codex')]);
    expect(run(ctx, ['--is-limited'], { entry: 'codex-accounts', viaShim: true }).status).toBe(0);
    const marks = path.join(ctx.home, '.local', 'state', 'codex-exec', 'exhausted');
    const [mark] = fs.readdirSync(marks);
    fs.writeFileSync(path.join(marks, mark), `${now() - 1}\n`);
    const r = run(ctx, ['--is-limited'], { entry: 'codex-accounts', viaShim: true });
    expect(r.status).toBe(1);
    expect(r.calls).toEqual([]);
  });

  it('codex-accounts runs only the account modes, and moves a thread as --move-thread does', () => {
    const ctx = host();
    rollout(ctx);
    expect(run(ctx, ['review this'], { entry: 'codex-accounts', viaShim: true }).status).toBe(2);
    const r = run(ctx, ['--move-thread', THREAD], { entry: 'codex-accounts', viaShim: true });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(`${path.join(ctx.home, '.codex-host-secondary')}\n`);
    expect(r.calls).toEqual([]);
  });

  it.each([
    [[], true, '.codex-host-secondary'],
    [['--yolo'], true, '.codex-host-secondary'],
    [[], false, ''],
    [['fix the bug'], true, ''],
    [['--remote', 'unix://'], true, ''],
    [['-c', 'k=v', 'logout'], true, ''],
    [['--cd', '/elsewhere'], true, ''],
  ])(
    "starts the interactive command line %j (host secondary present: %j) on %j after ~/.codex was marked limited, never on the containers' ~/.codex-secondary",
    (args, shared, home) => {
      const ctx = shared ? host() : setup(['.codex', '.codex-secondary']);
      run(ctx, ['--mark-limited', path.join(ctx.home, '.codex')]);
      const r = run(ctx, args, { viaShim: true });
      expect(r.calls.map((c) => c.home)).toEqual([home]);
    },
  );

  describe('codex-use, the operator\'s host account', () => {
    const use = (ctx: ReturnType<typeof setup>, word: string) => run(ctx, [word], { entry: 'codex-use', viaShim: true });
    const choiceFile = (ctx: ReturnType<typeof setup>) => path.join(ctx.home, '.local', 'state', 'codex-exec', 'account');
    const homes = (ctx: ReturnType<typeof setup>, args: string[], env: Parameters<typeof run>[2] = {}) => {
      fs.rmSync(ctx.log, { force: true });
      return run(ctx, args, env).calls.map((c) => c.home);
    };
    const marks = (ctx: ReturnType<typeof setup>) => files(path.join(ctx.home, '.local', 'state', 'codex-exec', 'exhausted'));
    const guardOnPrimary = (ctx: ReturnType<typeof setup>) =>
      fs.writeFileSync(
        path.join(ctx.home, '.codex', 'hooks-list.json'),
        JSON.stringify([
          {
            source: 'user',
            key: `${path.join(ctx.home, '.codex', 'hooks.json')}:pre_tool_use:0:0`,
            enabled: true,
            trustStatus: 'trusted',
            currentHash: 'sha256:g',
          },
        ]),
      );

    it('starts codex exec on the chosen account, marking nothing, and still reruns a limit there once on the other', () => {
      const ctx = host();
      expect(use(ctx, 'secondary').status).toBe(0);
      expect(marks(ctx)).toEqual([]);
      expect(homes(ctx, ['review this'])).toEqual(['.codex-host-secondary']);
      expect(homes(ctx, ['review this'], { limited: ['.codex-host-secondary'] })).toEqual([
        '.codex-host-secondary',
        '.codex',
      ]);
      expect(use(ctx, 'primary').status).toBe(0);
      expect(homes(ctx, ['review this'])).toEqual(['.codex']);
    });

    it.each([
      ['secondary', '.codex', '.codex-host-secondary'],
      ['primary', '.codex-secondary', '.codex'],
      ['secondary', '.codex-secondary', '.codex-secondary'],
      ['secondary', '.codex-probe', '.codex-probe'],
    ])('with %s chosen, runs codex exec from a shell whose CODEX_HOME is %s on %s', (word, from, expected) => {
      const ctx = host();
      fs.mkdirSync(path.join(ctx.home, '.codex-probe'));
      fs.writeFileSync(path.join(ctx.home, '.codex-probe', 'auth.json'), '{}');
      expect(use(ctx, word).status).toBe(0);
      expect(homes(ctx, ['review this'], { codexHome: from })).toEqual([expected]);
    });

    it('starts every new session on the chosen account whatever marks made before the choice say, from an origin CODEX_HOME too', () => {
      const ctx = host();
      run(ctx, ['--mark-limited', path.join(ctx.home, '.codex')]);
      use(ctx, 'primary');
      expect(run(ctx, ['--start-home', '--same-store']).stdout).toBe(`${path.join(ctx.home, '.codex')}\n`);
      expect(homes(ctx, [], { viaShim: true })).toEqual(['']);
      run(ctx, ['--mark-limited', path.join(ctx.home, '.codex-host-secondary')]);
      use(ctx, 'secondary');
      expect(run(ctx, ['--start-home', '--same-store'], { codexHome: '.codex' }).stdout).toBe(
        `${path.join(ctx.home, '.codex-host-secondary')}\n`,
      );
      expect(homes(ctx, [], { viaShim: true })).toEqual(['.codex-host-secondary']);
      fs.mkdirSync(path.join(ctx.home, '.codex-probe'));
      fs.writeFileSync(path.join(ctx.home, '.codex-probe', 'auth.json'), '{}');
      expect(run(ctx, ['--start-home'], { codexHome: '.codex-probe' }).stdout).toBe(
        `${path.join(ctx.home, '.codex-probe')}\n`,
      );
    });

    it('moves a new session off the chosen account once it is marked limited after the choice, while the other is free', () => {
      const ctx = host();
      run(ctx, ['--mark-limited', path.join(ctx.home, '.codex')]);
      expect(use(ctx, 'secondary').status).toBe(0);
      run(ctx, ['--mark-limited', path.join(ctx.home, '.codex-host-secondary')]);
      expect(run(ctx, ['--start-home'], { codexHome: '.codex-host-secondary' }).stdout).toBe(
        `${path.join(ctx.home, '.codex-host-secondary')}\n`,
      );
      const marks = path.join(ctx.home, '.local', 'state', 'codex-exec', 'exhausted');
      const primaryMark = fs.readdirSync(marks).find((name) => name.endsWith('%.codex%auth.json'))!;
      fs.writeFileSync(path.join(marks, primaryMark), `${now() - 1}\n`);
      expect(run(ctx, ['--start-home'], { codexHome: '.codex-host-secondary' }).stdout).toBe(
        `${path.join(ctx.home, '.codex')}\n`,
      );
    });

    it('reopens a thread on the chosen account, through the shim and through codex exec resume', () => {
      const ctx = host();
      rollout(ctx, `${JSON.stringify({ type: 'session_meta', payload: { id: THREAD, cwd: ctx.root } })}\n`);
      use(ctx, 'secondary');
      expect(homes(ctx, ['resume', THREAD], { viaShim: true })).toEqual(['.codex-host-secondary']);
      fs.rmSync(ctx.log);
      const exec = run(ctx, ['resume', THREAD]);
      expect(exec.calls.map((c) => [c.home, c.argv])).toEqual([['.codex-host-secondary', `exec resume ${THREAD}`]]);
    });

    it('moves a thread onto the chosen account despite a mark made before the choice, as --start-home names it', () => {
      const ctx = host();
      rollout(ctx);
      run(ctx, ['--mark-limited', path.join(ctx.home, '.codex-host-secondary')]);
      expect(use(ctx, 'secondary').status).toBe(0);
      const moved = run(ctx, ['--move-thread', THREAD], { codexHome: '.codex' });
      expect(moved.status).toBe(0);
      expect(moved.stdout).toBe(`${path.join(ctx.home, '.codex-host-secondary')}\n`);
      expect(run(ctx, ['--start-home'], { codexHome: '.codex' }).stdout).toBe(moved.stdout);
    });

    it('keeps a run whose options the hook check cannot reproduce on ~/.codex, naming the option', () => {
      const ctx = host();
      use(ctx, 'secondary');
      const r = run(ctx, ['-p', 'fast', 'review this']);
      expect(r.calls.map((c) => c.home)).toEqual(['.codex']);
      expect(r.stderr).toContain('CHOSEN ACCOUNT NOT USED: the hook check cannot reproduce -p');
    });

    it('judges the hooks of a run given --cd in that directory', () => {
      const ctx = host();
      const project = path.join(ctx.root, 'project');
      fs.mkdirSync(path.join(project, 'project-hooks'), { recursive: true });
      fs.writeFileSync(
        path.join(project, 'project-hooks', '.codex.json'),
        JSON.stringify([
          {
            source: 'project',
            key: `${path.join(project, '.codex', 'hooks.json')}:pre_tool_use:0:0`,
            enabled: true,
            trustStatus: 'trusted',
            currentHash: 'sha256:p',
          },
        ]),
      );
      use(ctx, 'secondary');
      expect(homes(ctx, ['--cd', ctx.root, 'review this'])).toEqual(['.codex-host-secondary']);
      fs.rmSync(ctx.log, { force: true });
      const guarded = run(ctx, ['--cd', project, 'review this']);
      expect(guarded.calls.map((c) => c.home)).toEqual(['.codex']);
      expect(guarded.stderr).toContain('HOOK TRUST DRIFT');
    });

    it('routes codex exec through the wrapper past root -c options, and says so for a root option exec does not take', () => {
      const ctx = host();
      use(ctx, 'secondary');
      fs.rmSync(ctx.log, { force: true });
      const wrapped = run(ctx, ['-c', 'k=v', 'exec', 'review this'], { viaShim: true });
      expect(wrapped.calls.map((c) => c.home)).toEqual(['.codex-host-secondary']);
      expect(wrapped.calls[0].argv).toContain('-c k=v review this');
      fs.rmSync(ctx.log, { force: true });
      const direct = run(ctx, ['-a', 'never', 'exec', 'review this'], { viaShim: true });
      expect(direct.calls.map((c) => [c.home, c.argv])).toEqual([['', '-a never exec review this']]);
      expect(direct.stderr).toContain('-a before exec is not an exec option');
    });

    it('records a thread codex exec resume reopened on the chosen account, so a move without CODEX_HOME leaves that account', () => {
      const ctx = host();
      rollout(ctx, `${JSON.stringify({ type: 'session_meta', payload: { id: THREAD, cwd: ctx.root } })}\n`);
      run(ctx, ['--record-thread', THREAD], { codexHome: '.codex' });
      use(ctx, 'secondary');
      run(ctx, ['resume', THREAD]);
      const moved = run(ctx, ['--move-thread', THREAD]);
      expect(moved.status).toBe(0);
      expect(moved.stdout).toBe(`${path.join(ctx.home, '.codex')}\n`);
      expect(limited(ctx, '.codex-host-secondary')).toBe(true);
      expect(limited(ctx, '.codex')).toBe(false);
    });

    it('keeps a model named with -c, at the root or on exec, and adds no default -m', () => {
      const ctx = host();
      run(ctx, ['-c', 'model="gpt-6.2-astra"', 'review this']);
      run(ctx, ['-c', 'model="gpt-6.2-astra"', 'exec', 'review this'], { viaShim: true });
      expect(loggedArgv(ctx)).toEqual(['exec -c model="gpt-6.2-astra" review this', 'exec -c model="gpt-6.2-astra" review this']);
    });

    it('records no home for a thread when the resume only asks for help', () => {
      const ctx = host();
      rollout(ctx, `${JSON.stringify({ type: 'session_meta', payload: { id: THREAD, cwd: ctx.root } })}\n`);
      use(ctx, 'secondary');
      expect(run(ctx, ['resume', THREAD, '--help']).status).toBe(0);
      expect(files(path.join(ctx.home, '.local', 'state', 'codex-exec', 'threads'))).toEqual([]);
    });

    it('checks and resumes a moved thread in a relative -C resolved against the invoking directory', () => {
      const ctx = host();
      const saved = path.join(ctx.root, 'saved');
      fs.mkdirSync(path.join(saved, 'sub'), { recursive: true });
      fs.mkdirSync(path.join(ctx.root, 'sub', 'project-hooks'), { recursive: true });
      rollout(ctx, `${JSON.stringify({ type: 'session_meta', payload: { id: THREAD, cwd: saved } })}\n`);
      const guard = path.join(ctx.root, 'sub', 'project-hooks', '.codex.json');
      fs.writeFileSync(
        guard,
        JSON.stringify([
          {
            source: 'project',
            key: `${path.join(ctx.root, 'sub', '.codex', 'hooks.json')}:pre_tool_use:0:0`,
            enabled: true,
            trustStatus: 'trusted',
            currentHash: 'sha256:p',
          },
        ]),
      );
      const refused = run(ctx, ['--move-thread', THREAD, '--', '--cd', 'sub'], { codexHome: '.codex' });
      expect(refused.status).toBe(3);
      expect(refused.stderr).toContain('HOOK TRUST DRIFT');
      fs.rmSync(guard);
      const moved = run(ctx, [THREAD, '--cd', 'sub'], { entry: 'codex-move', viaShim: true, codexHome: '.codex' });
      expect(moved.calls).toEqual([
        { home: '.codex-host-secondary', argv: `resume ${THREAD} --cd ${path.join(ctx.root, 'sub')}`, stdin: '' },
      ]);
    });

    it('refuses a -C directory with a newline in its name: the run stays off the choice and a move moves nothing', () => {
      const ctx = host();
      rollout(ctx, `${JSON.stringify({ type: 'session_meta', payload: { id: THREAD, cwd: ctx.root } })}\n`);
      fs.mkdirSync(path.join(ctx.root, 'sub\n'));
      use(ctx, 'secondary');
      fs.rmSync(ctx.log, { force: true });
      const r = run(ctx, ['--cd', 'sub\n', 'review this']);
      expect(r.calls[0].home).toBe('.codex');
      expect(r.stderr).toContain('CHOSEN ACCOUNT NOT USED: the hook check cannot reproduce a -C directory with a newline');
      fs.rmSync(ctx.log, { force: true });
      const moved = run(ctx, [THREAD, '--cd', 'sub\n'], { entry: 'codex-move', viaShim: true, codexHome: '.codex' });
      expect(moved.status).toBe(2);
      expect(moved.stderr).toContain('nothing was moved');
      expect(moved.calls).toEqual([]);
      expect(limited(ctx, '.codex')).toBe(false);
    });

    it('reopens codex exec resume --last on the chosen account', () => {
      const ctx = host();
      use(ctx, 'secondary');
      expect(homes(ctx, ['resume', '--last'])).toEqual(['.codex-host-secondary']);
    });

    it("records no home for a fork's parent thread", () => {
      const ctx = host();
      rollout(ctx, `${JSON.stringify({ type: 'session_meta', payload: { id: THREAD, cwd: ctx.root } })}\n`);
      use(ctx, 'secondary');
      expect(homes(ctx, ['fork', THREAD, 'go on'])).toEqual(['.codex-host-secondary']);
      expect(files(path.join(ctx.home, '.local', 'state', 'codex-exec', 'threads'))).toEqual([]);
    });

    it("drops a thread's record of another home when a resume on the chosen account fails, and records nothing new", () => {
      const ctx = host();
      rollout(ctx, `${JSON.stringify({ type: 'session_meta', payload: { id: THREAD, cwd: ctx.root } })}\n`);
      run(ctx, ['--record-thread', THREAD], { codexHome: '.codex' });
      const record = path.join(ctx.home, '.local', 'state', 'codex-exec', 'threads', THREAD);
      expect(fs.existsSync(record)).toBe(true);
      use(ctx, 'secondary');
      const r = run(ctx, ['resume', THREAD], { broken: ['.codex-host-secondary'] });
      expect(r.status).toBe(1);
      expect(fs.existsSync(record)).toBe(false);
    });

    it('passes a resume its stdin when it records the thread afterwards', () => {
      const ctx = host();
      rollout(ctx, `${JSON.stringify({ type: 'session_meta', payload: { id: THREAD, cwd: ctx.root } })}\n`);
      use(ctx, 'secondary');
      const r = run(ctx, ['resume', THREAD, '-'], { stdin: 'carry on' });
      expect(r.calls.map((c) => [c.home, c.stdin])).toEqual([['.codex-host-secondary', 'carry on']]);
    });

    it('leaves a container move, and a scratch home\'s marks, outside the choice', () => {
      const ctx = host();
      rollout(ctx);
      fs.mkdirSync(path.join(ctx.home, '.local', 'state', 'codex-exec'), { recursive: true });
      fs.writeFileSync(choiceFile(ctx), 'secondary\n');
      fs.mkdirSync(path.join(ctx.home, '.codex-fallback-1'));
      const moved = run(ctx, ['--move-thread', THREAD]);
      expect(moved.status).toBe(0);
      expect(moved.stdout).toBe(`${path.join(ctx.home, '.codex-host-secondary')}\n`);

      const host2 = host();
      fs.mkdirSync(path.join(host2.home, '.codex-probe'));
      fs.writeFileSync(path.join(host2.home, '.codex-probe', 'auth.json'), '{"probe": true}');
      run(host2, ['--mark-limited', path.join(host2.home, '.codex-probe')]);
      run(host2, ['--mark-limited', path.join(host2.home, '.codex-host-secondary')]);
      expect(use(host2, 'secondary').status).toBe(0);
      expect(run(host2, ['--start-home'], { codexHome: '.codex-probe' }).stdout).toBe(
        `${path.join(host2.home, '.codex-probe')}\n`,
      );
    });

    it('checks the hooks of options given after resume before it reopens a thread on the chosen account', () => {
      const ctx = host();
      rollout(ctx, `${JSON.stringify({ type: 'session_meta', payload: { id: THREAD, cwd: ctx.root } })}\n`);
      use(ctx, 'secondary');
      fs.writeFileSync(
        path.join(ctx.home, '.codex', 'hooks-list.enabled.json'),
        JSON.stringify([
          {
            source: 'user',
            key: `${path.join(ctx.home, '.codex', 'hooks.json')}:pre_tool_use:0:0`,
            enabled: true,
            trustStatus: 'trusted',
            currentHash: 'sha256:g',
          },
        ]),
      );
      const r = run(ctx, ['resume', THREAD, '-c', 'features.hooks=true']);
      expect(r.calls.map((c) => c.home)).toEqual(['']);
      expect(r.stderr).toContain('CHOSEN ACCOUNT NOT USED');
    });

    it('prints the choice and each account\'s mark, never what an auth.json holds', () => {
      const ctx = host();
      fs.writeFileSync(path.join(ctx.home, '.codex', 'auth.json'), '{"tokens":"primary-token-sentinel"}');
      fs.writeFileSync(path.join(ctx.home, '.codex-secondary', 'auth.json'), '{"tokens":"secondary-token-sentinel"}');
      run(ctx, ['--mark-limited', path.join(ctx.home, '.codex')]);
      const set = use(ctx, 'secondary');
      const status = use(ctx, 'status');
      expect(status.status).toBe(0);
      expect(status.stdout).toMatch(/^chosen: secondary \(.*\.codex-host-secondary\)/);
      expect(status.stdout).toMatch(/^primary +\S+\.codex: usage-limit mark until /m);
      expect(status.stdout).toMatch(/^secondary +\S+\.codex-host-secondary: no usage-limit mark$/m);
      expect(`${set.stdout}${set.stderr}${status.stdout}${status.stderr}`).not.toMatch(/token-sentinel/);
      expect(run(ctx, ['status'], { entry: 'codex-use', viaShim: true, codexHome: '.codex' }).stdout).not.toContain('CODEX_HOME');
      expect(run(ctx, ['status'], { entry: 'codex-use', viaShim: true, codexHome: '.codex-secondary/..' }).stdout).toContain(
        'is not one of the host',
      );
    });

    it.each([
      ['in a container', 'primary', 2, (ctx: ReturnType<typeof setup>) => fs.mkdirSync(path.join(ctx.home, '.codex-fallback-1'))],
      ['for a word that names no account', 'tertiary', 2, () => {}],
      ['for an account with no auth.json', 'secondary', 1, (ctx: ReturnType<typeof setup>) => fs.rmSync(path.join(ctx.home, '.codex-host-secondary', 'auth.json'))],
      ['for an account codex would run with fewer hooks', 'secondary', 3, guardOnPrimary],
    ])('refuses, recording nothing, %s', (_label, word, status, arrange) => {
      const ctx = host();
      arrange(ctx);
      expect(use(ctx, word).status).toBe(status);
      expect(fs.existsSync(choiceFile(ctx))).toBe(false);
    });

    it.each([
      ['now runs fewer hooks', guardOnPrimary, 'HOOK TRUST DRIFT'],
      ['is unreadable', (ctx: ReturnType<typeof setup>) => fs.writeFileSync(choiceFile(ctx), 'tertiary\n'), 'names neither primary nor secondary'],
    ])('keeps codex exec on ~/.codex, saying why, when the choice %s', (_label, spoil, why) => {
      const ctx = host();
      use(ctx, 'secondary');
      spoil(ctx);
      fs.rmSync(ctx.log, { force: true });
      const r = run(ctx, ['review this']);
      expect(r.calls.map((c) => c.home)).toEqual(['.codex']);
      expect(r.stderr).toContain('CHOSEN ACCOUNT NOT USED');
      expect(r.stderr).toContain(why);
    });

    it('asks where an unrecorded thread ran once a choice may have started it away from ~/.codex', () => {
      const ctx = host();
      rollout(ctx);
      use(ctx, 'secondary');
      const asked = run(ctx, ['--move-thread', THREAD]);
      expect(asked.status).toBe(2);
      expect(asked.stderr).toContain('set CODEX_HOME');
      expect(limited(ctx, '.codex')).toBe(false);
      use(ctx, 'primary');
      const hourAgo = new Date(Date.now() - 3_600_000);
      fs.utimesSync(choiceFile(ctx), hourAgo, hourAgo);
      const moved = run(ctx, ['--move-thread', THREAD]);
      expect(moved.status).toBe(0);
      expect(moved.stdout).toBe(`${path.join(ctx.home, '.codex-host-secondary')}\n`);
    });
  });
});

describe('codex-exec.sh memory scope', () => {
  const uid = process.getuid?.() ?? 0;
  const userSlice = `/user.slice/user-${uid}.slice`;
  const herdr = `${userSlice}/user@${uid}.service/app.slice/herdr.service`;
  const start = (limit: string) =>
    new RegExp(
      `^--user call org\\.freedesktop\\.systemd1 /org/freedesktop/systemd1 org\\.freedesktop\\.systemd1\\.Manager StartTransientUnit ssa\\(sv\\)a\\(sa\\(sv\\)\\) codex-exec-(\\d+)-\\d+\\.scope fail 5 PIDs au 1 (\\d+) ${limit} OOMPolicy s stop Description s codex-exec CollectMode s inactive-or-failed 0$`,
    );
  const GIB8 = `MemoryMax t ${8 * 1024 ** 3}`;

  // leaf: the cgroup codex-exec.sh starts in. limits: memory.max of cgroups on its path; the rest read as unlimited.
  function scoped(extraEnv: Record<string, string> = {}, leaf = herdr, limits: Record<string, string> = {}) {
    const ctx = setup(['.codex', '.codex-secondary']);
    fs.copyFileSync(path.resolve('scripts/__fixtures__/fake-busctl.sh'), path.join(ctx.bin, 'busctl'));
    fs.chmodSync(path.join(ctx.bin, 'busctl'), 0o755);
    const fsRoot = path.join(ctx.root, 'fs');
    fs.mkdirSync(path.join(fsRoot, 'proc', 'self'), { recursive: true });
    fs.writeFileSync(path.join(fsRoot, 'proc', 'self', 'cgroup'), `0::${leaf}\n`);
    fs.writeFileSync(path.join(fsRoot, 'proc', 'self', 'oom_score_adj'), '0');
    for (const [cgroup, max] of Object.entries(limits)) {
      fs.mkdirSync(path.join(fsRoot, 'sys/fs/cgroup', cgroup), { recursive: true });
      fs.writeFileSync(path.join(fsRoot, 'sys/fs/cgroup', cgroup, 'memory.max'), `${max}\n`);
    }
    const scopeLog = path.join(ctx.root, 'scope.log');
    const env: Record<string, string> = {
      XDG_RUNTIME_DIR: ctx.root,
      MEMORY_SCOPE_ROOT: fsRoot,
      SCOPE_LOG: scopeLog,
      ...extraEnv,
    };
    const busCalls = () => (fs.existsSync(scopeLog) ? fs.readFileSync(scopeLog, 'utf8').trimEnd().split('\n') : []);
    const adj = () => fs.readFileSync(path.join(fsRoot, 'proc', 'self', 'oom_score_adj'), 'utf8');
    return { ctx, env, busCalls, adj };
  }

  it('moves each attempt, the rerun included, into a scope of its own under 8G and then raises it to oom_score_adj 1000', () => {
    const { ctx, env, busCalls, adj } = scoped({}, herdr, { [userSlice]: '42949672960' });
    const r = run(ctx, ['-m', 'some-model', 'review this'], { limited: ['.codex'], extraEnv: env });
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls.map((c) => c.home)).toEqual(['.codex', '.codex-secondary']);
    expect(busCalls()).toHaveLength(2);
    for (const line of busCalls()) {
      const m = line.match(start(GIB8));
      expect(m, line).not.toBeNull();
      expect(m?.[2]).toBe(m?.[1]);
    }
    expect(adj()).toBe('1000');
    expect(r.stderr).not.toContain('memory-scope:');
  });

  it('moves a resume, which it passes to codex once and directly, into a scope too', () => {
    const { ctx, env, busCalls } = scoped();
    const r = run(ctx, ['resume', '--last'], { extraEnv: env });
    expect(r.calls).toEqual([{ home: '', argv: 'exec resume --last', stdin: '' }]);
    expect(busCalls()).toHaveLength(1);
    expect(busCalls()[0]).toMatch(start(GIB8));
  });

  it.each([
    ['3G', `${3n * 1024n ** 3n}`],
    ['8388607T, the largest size below 2^63 bytes', `${8388607n * 1024n ** 4n}`],
  ])('takes the limit %s from CODEX_EXEC_MEMORY_MAX', (limit, bytes) => {
    const { ctx, env, busCalls } = scoped({ CODEX_EXEC_MEMORY_MAX: limit.split(',')[0] });
    const r = run(ctx, ['-m', 'some-model', 'review this'], { extraEnv: env });
    expect(r.status, r.stderr).toBe(0);
    expect(busCalls()[0]).toMatch(start(`MemoryMax t ${bytes}`));
  });

  it.each([
    ['the limit is infinity', { CODEX_EXEC_MEMORY_MAX: 'infinity' }, herdr, {}],
    ['there is no XDG_RUNTIME_DIR', { XDG_RUNTIME_DIR: '' }, herdr, {}],
    ['it runs on a CI runner', {}, '/gh.slice/gh-runner.slice/ci-runner.service', {}],
    ['it runs in a system service', {}, '/system.slice/nanoclaw-v2.service', {}],
    [
      'its own cgroup has a memory limit',
      {},
      `${userSlice}/user@${uid}.service/app.slice/codex-exec-1-2.scope`,
      { [`${userSlice}/user@${uid}.service/app.slice/codex-exec-1-2.scope`]: '8589934592' },
    ],
    [
      'a cgroup between it and the user slice has a memory limit',
      {},
      herdr,
      { [`${userSlice}/user@${uid}.service`]: '34359738368' },
    ],
  ])('leaves codex unscoped, run once and without a note, when %s', (_why, extra, leaf, limits) => {
    const { ctx, env, busCalls, adj } = scoped(extra, leaf, limits);
    if (env.XDG_RUNTIME_DIR === '') delete env.XDG_RUNTIME_DIR;
    const r = run(ctx, ['-m', 'some-model', 'review this'], { extraEnv: env });
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toEqual([{ home: '.codex', argv: 'exec -m some-model review this', stdin: '' }]);
    expect(busCalls()).toEqual([]);
    expect(adj()).toBe('0');
    expect(r.stderr).not.toContain('memory-scope:');
  });

  it.each([
    [
      'the limit has more than 15 digits',
      { CODEX_EXEC_MEMORY_MAX: '1234567890123456' },
      [],
      /CODEX_EXEC_MEMORY_MAX is not an absolute size/,
    ],
    [
      'the limit is exactly 2^63 bytes',
      { CODEX_EXEC_MEMORY_MAX: '8388608T' },
      [],
      /CODEX_EXEC_MEMORY_MAX is not an absolute size/,
    ],
    [
      'the limit would pass 2^63 bytes',
      { CODEX_EXEC_MEMORY_MAX: '9999999999T' },
      [],
      /CODEX_EXEC_MEMORY_MAX is not an absolute size/,
    ],
    [
      'systemd refuses the scope',
      { SCOPE_START: 'refuse' },
      ['StartTransientUnit', 'GetUnit'],
      /systemd did not move it into codex-exec-\d+-\d+\.scope within 1 s: Call failed: Access denied/,
    ],
    [
      'systemd accepts the scope but does not move it',
      { SCOPE_START: 'quiet' },
      ['StartTransientUnit', 'GetUnit', 'get-property'],
      /systemd did not move it into codex-exec-\d+-\d+\.scope within 1 s$/m,
    ],
    [
      'systemd does not answer, so it cancels the start it may still have queued',
      { SCOPE_START: 'hang', SCOPE_JOB: '7' },
      ['StartTransientUnit', 'GetUnit', 'get-property', 'CancelJob u 7'],
      /systemd did not move it into codex-exec-\d+-\d+\.scope within 1 s$/m,
    ],
  ])(
    'runs codex exactly once, unscoped at its own oom_score_adj, and says why, when %s',
    (_why, extra, calls, note) => {
      const { ctx, env, busCalls, adj } = scoped({ MEMORY_SCOPE_TIMEOUT: '1', ...extra });
      const r = run(ctx, ['-m', 'some-model', 'review this'], { extraEnv: env });
      expect(r.status, r.stderr).toBe(0);
      expect(r.calls).toEqual([{ home: '.codex', argv: 'exec -m some-model review this', stdin: '' }]);
      expect(busCalls().map((c) => calls.find((k) => c.includes(k)) ?? c)).toEqual(calls);
      expect(adj()).toBe('0');
      expect(r.stderr).toMatch(
        new RegExp(`memory-scope: running codex-exec without a memory limit, because ${note.source}`, 'm'),
      );
    },
  );

  it('keeps the scope when the start it gave up on ran before it could cancel it', () => {
    const { ctx, env, busCalls, adj } = scoped({
      MEMORY_SCOPE_TIMEOUT: '1',
      SCOPE_START: 'hang',
      SCOPE_LATE_MOVE: '1',
    });
    const r = run(ctx, ['-m', 'some-model', 'review this'], { extraEnv: env });
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toHaveLength(1);
    const kinds = ['StartTransientUnit', 'GetUnit', 'get-property', 'CancelJob'];
    expect(busCalls().map((c) => kinds.find((k) => c.includes(k)) ?? c)).toEqual([
      'StartTransientUnit',
      'GetUnit',
      'get-property',
    ]);
    expect(adj()).toBe('1000');
    expect(r.stderr).not.toContain('memory-scope:');
  });

  describe('when codex ends while something it started still runs', () => {
    const nested = `${userSlice}/user@${uid}.service/app.slice/heavy-run-1-2.scope`;
    const running = (pid: number) => {
      try {
        return !fs.readFileSync(`/proc/${pid}/stat`, 'utf8').includes(') Z ');
      } catch (err) {
        if (['ENOENT', 'ESRCH'].includes((err as NodeJS.ErrnoException).code ?? '')) return false;
        throw err;
      }
    };
    const pidsIn = (file: string) => fs.readFileSync(file, 'utf8').trim().split('\n').map(Number);
    const leftovers = (ctx: { log: string }) => pidsIn(`${ctx.log}.leftovers`);
    const strays: number[] = [];
    afterEach(() => {
      for (const pid of strays.splice(0).filter(running)) process.kill(pid, 'SIGKILL');
    });

    it.each([
      ['a prompt', ['review this'], {}, 0, 1],
      ['a prompt that fails', ['review this'], { broken: ['.codex'] }, 1, 1],
      ['a prompt rerun on the next account', ['review this'], { limited: ['.codex'] }, 0, 2],
      ['a resume', ['resume', '--last'], { codexHome: '.codex' }, 0, 1],
      ['a resume that fails', ['resume', '--last'], { codexHome: '.codex', broken: ['.codex'] }, 1, 1],
    ])('stops it, and keeps the exit code, after %s', (_run, args, opts, status, runs) => {
      const { ctx, env } = scoped({ FAKE_LEFTOVER: '1' });
      const r = run(ctx, args, { ...opts, extraEnv: env });
      strays.push(...leftovers(ctx));
      expect(r.status, r.stderr).toBe(status);
      expect(leftovers(ctx)).toHaveLength(runs);
      expect(leftovers(ctx).filter(running)).toEqual([]);
      expect(r.stderr).not.toContain('memory-scope:');
    });

    it('kills one that ignores SIGTERM', () => {
      const { ctx, env } = scoped({ FAKE_LEFTOVER: 'stubborn', SCOPE_KILL: '1' });
      const r = run(ctx, ['review this'], { extraEnv: env });
      strays.push(...leftovers(ctx));
      expect(r.status, r.stderr).toBe(0);
      expect(leftovers(ctx).filter(running)).toEqual([]);
    });

    it('says so when one cannot be stopped, before its closing account line', () => {
      const { ctx, env } = scoped({ FAKE_LEFTOVER: 'stubborn', SCOPE_KILL: 'refuse' });
      const r = run(ctx, ['review this'], { extraEnv: env });
      strays.push(...leftovers(ctx));
      expect(r.status, r.stderr).toBe(0);
      expect(r.stderr).toMatch(
        /memory-scope: processes in codex-exec-\d+-\d+\.scope did not stop\ncodex-exec: account=\S+ exit=0\n$/,
      );
    });

    it.each([
      ['a prompt', ['review this'], {}, false],
      ['a resume', ['resume', '--last'], {}, false],
      ['a prompt whose codex ignores it', ['review this'], { FAKE_DEAF: '300' }, false],
      ['a resume whose codex ignores it, and a second one follows', ['resume', '--last'], { FAKE_DEAF: '300' }, true],
    ])('stops it when a signal to the wrapper ends %s', async (_run, args, extra, second) => {
      const pidFile = 'codex.pid';
      const { ctx, env } = scoped({ FAKE_LEFTOVER: '1', FAKE_HANG: pidFile, ...extra });
      const wrapper = spawn('bash', [SCRIPT, ...args], {
        cwd: ctx.root,
        stdio: 'ignore',
        env: {
          PATH: `${ctx.bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
          HOME: ctx.home,
          FAKE_LOG: ctx.log,
          ...env,
        },
      });
      const exited = new Promise<number | null>((resolve) => wrapper.on('exit', (code) => resolve(code)));
      const started = path.join(ctx.root, pidFile);
      await vi.waitFor(() => expect(fs.readFileSync(started, 'utf8').trim()).not.toBe(''), { timeout: 10_000 });
      const pids = [...leftovers(ctx), ...pidsIn(started)];
      strays.push(...pids);
      expect(pids.filter(running)).toEqual(pids);
      wrapper.kill('SIGTERM');
      if (second) {
        await new Promise((r) => setTimeout(r, 1000));
        wrapper.kill('SIGHUP');
      }
      const status = await exited;
      expect(pids.filter(running)).toEqual([]);
      expect(status).toBe(143);
    });

    it("leaves it, and the caller's own work, to the run whose scope it is in", () => {
      const { ctx, env } = scoped({ FAKE_LEFTOVER: '1' }, nested, { [nested]: '8589934592' });
      const procs = path.join(ctx.root, 'fs/sys/fs/cgroup', nested, 'cgroup.procs');
      const callers = spawn('bash', ['-c', 'exec sleep 300'], { stdio: 'ignore' }).pid as number;
      fs.writeFileSync(procs, `${callers}\n`);
      const r = run(ctx, ['review this'], { extraEnv: env });
      const pids = pidsIn(procs);
      strays.push(...pids);
      expect(r.status, r.stderr).toBe(0);
      expect(pids).toEqual([callers, ...leftovers(ctx)]);
      expect(pids.filter(running)).toEqual(pids);
    });
  });

  it('names the variable, never its value, when the value could forge a usage-limit line codex-exec reads', () => {
    const value = `50%\nERROR: ${LIMIT}`;
    const { ctx, env, busCalls } = scoped({ CODEX_EXEC_MEMORY_MAX: value });
    const r = run(ctx, ['-m', 'some-model', 'review this'], { broken: ['.codex'], extraEnv: env });
    expect(r.status).toBe(1);
    expect(r.calls.map((c) => c.home)).toEqual(['.codex']);
    expect(r.stderr).toContain(
      'memory-scope: running codex-exec without a memory limit, because CODEX_EXEC_MEMORY_MAX is not an absolute size',
    );
    expect(r.stderr).not.toContain('50%');
    expect(r.stderr).not.toContain(LIMIT);
    expect(busCalls()).toEqual([]);
  });
});

describe('the logins a codex run starts without', () => {
  const LOGINS = {
    RENDER_PG_URL_EXAMPLE_PROD: 'made-up-pg',
    RENDER_REDIS_URL_EXAMPLE_PROD: 'made-up-redis',
    CLAUDE_CODE_OAUTH_TOKEN: 'made-up-claude',
    CLAUDE_CODE_OAUTH_TOKEN_2: 'made-up-claude-2',
    ANTHROPIC_API_KEY: 'made-up-anthropic',
    RENDER_API_KEY: 'made-up-render',
    SNOWFLAKE_PASSWORD: 'made-up-snowflake',
    BROWSER_AUTH_PASSWORD: 'made-up-browser',
    SUPABASE_ACCESS_TOKEN: 'made-up-supabase',
    CLOUDFLARE_API_TOKEN: 'made-up-cloudflare',
    FLOW_AUTH_TOKEN: 'made-up-estuary',
    NANOCLAW_OPENCODE_FLEET_SECRET: 'made-up-fleet',
    RESIDENTIAL_PROXY_URL: 'http://made-up-user:made-up-proxy@proxy:1',
    'npm_config_//registry.example.com/:_authToken': 'made-up-npm',
    ONE_ADDED_LATER: 'postgresql://made-up:made-up-later@db/app',
    NANOCLAW_MCP_SERVERS: '{"notes":{"headers":{"X-Api-Key":"made-up-mcp"}}}',
  };
  const NEEDED = {
    CODEX_API_KEY: 'needed-codex',
    GH_TOKEN: 'needed-github',
    GITHUB_TOKEN_FILE: '/needed/github',
    HTTPS_PROXY: 'http://needed:needed-proxy@gateway:1',
    no_proxy: 'needed.example.com',
    NODE_EXTRA_CA_CERTS: '/needed/ca.pem',
    SNOWFLAKE_ACCOUNT: 'needed-account',
    MAX_THINKING_TOKENS: '31999',
    NANOCLAW_WORK_UNIT_KEY: 'needed-work-unit',
    PREVIEW_HTTPS_PROXY: 'http://needed:needed-preview@gateway:1',
    GOOGLE_APPLICATION_CREDENTIALS: '/needed/google.json',
    BROWSER_AUTH_URL: 'https://needed.example.com/login',
    DBT_CLOUD_API_TOKEN: 'onecli-managed',
    A_PUBLIC_URL: 'https://example.com/a:b@c',
  };

  /** A codex that prints its environment. */
  function printing() {
    const ctx = setup(['.codex']);
    fs.writeFileSync(
      path.join(ctx.bin, 'codex'),
      '#!/bin/bash\n[ "$1" = app-server ] && exit 1\nenv\necho "ran: $*"\n',
      { mode: 0o755 },
    );
    return ctx;
  }
  const extraEnv = { ...LOGINS, ...NEEDED };

  it.each<[string, string[], Parameters<typeof run>[2]]>([
    ['a review', ['--', '-s', 'read-only', 'review this'], {}],
    ['a run that can write', ['--', '-s', 'workspace-write', 'fix this'], {}],
    ['a resume', ['--', 'resume', '--last'], {}],
    ['the codex shim', ['exec', 'review this'], { viaShim: true, stdin: '' }],
    ['an exec the shim cannot rotate', ['-s', 'read-only', 'exec', 'review this'], { viaShim: true, stdin: '' }],
  ])('are gone from %s, and what it needs stays', (_what, args, env) => {
    const r = run(printing(), args, { ...env, extraEnv });
    expect(r.stdout).toContain('ran: ');
    expect(r.stdout).not.toContain('made-up');
    for (const [name, value] of Object.entries(NEEDED)) expect(r.stdout.split('\n')).toContain(`${name}=${value}`);
  });

  it('keeps only the one named by --with-login, and says so', () => {
    const args = ['--with-login', 'RENDER_PG_URL_EXAMPLE_PROD', '--', '-s', 'workspace-write', 'migrate this'];
    const r = run(printing(), args, { extraEnv });
    expect(r.stdout.match(/made-up[a-z0-9-]*/g)).toEqual(['made-up-pg']);
    expect(r.stderr).toContain('keeps the login(s) RENDER_PG_URL_EXAMPLE_PROD');
    expect(r.stderr).not.toContain('made-up');
  });

  it.each([
    ['a read-only run', 'RENDER_PG_URL_EXAMPLE_PROD', ['-s', 'read-only', 'review this']],
    ['a run that names no sandbox', 'RENDER_PG_URL_EXAMPLE_PROD', ['review this']],
    ['exec review', 'RENDER_PG_URL_EXAMPLE_PROD', ['-s', 'workspace-write', 'review', '--uncommitted']],
    ['a login that is not set', 'RENDER_PG_URL_ABSENT', ['-s', 'workspace-write', 'migrate this']],
    ['what is not a name', 'A=B', ['-s', 'workspace-write', 'migrate this']],
  ])('refuses --with-login for %s', (_what, name, args) => {
    const r = run(printing(), ['--with-login', name, '--', ...args], { extraEnv });
    expect(r.status).toBe(2);
    expect(r.stdout).toBe('');
  });

  it('lets a directory named review through, since it is no subcommand', () => {
    const args = ['--with-login', 'RENDER_PG_URL_EXAMPLE_PROD', '--', '-C', 'review', '-s', 'workspace-write', 'migrate'];
    const ctx = printing();
    fs.mkdirSync(path.join(ctx.root, 'review'));
    expect(run(ctx, args, { extraEnv }).stdout).toContain('made-up-pg');
  });

  it('matches a --with-login name in its exact case', () => {
    const both = { example_token: 'made-up-lower', EXAMPLE_TOKEN: 'made-up-upper' };
    const r = run(printing(), ['--with-login', 'example_token', '--', '-s', 'workspace-write', 'migrate'], {
      extraEnv: { ...NEEDED, ...both },
    });
    expect(r.stdout.match(/made-up[a-z0-9-]*/g)).toEqual(['made-up-lower']);
  });

  const gitConfig = (key: string, value: string) => ({
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'safe.directory',
    GIT_CONFIG_VALUE_0: '/workspace',
    GIT_CONFIG_KEY_1: key,
    GIT_CONFIG_VALUE_1: value,
  });
  it.each<[string, Record<string, string>, number]>([
    ['keeps git settings whole', gitConfig('core.pager', 'cat'), 5],
    ['drops them all for a header with a login', gitConfig('http.extraheader', 'Authorization: Basic bWFkZS11cA=='), 0],
    ['drops them all for a URL with a login', gitConfig('url.https://x:made-up@host/.insteadOf', 'https://host/'), 0],
  ])('%s', (_what, settings, left) => {
    const r = run(printing(), ['--', '-s', 'read-only', 'review this'], { extraEnv: settings });
    expect(r.stdout).toContain('ran: ');
    expect(r.stdout.match(/^GIT_CONFIG_/gm) ?? []).toHaveLength(left);
  });

  it('keeps every numbered git setting when --with-login names one', () => {
    const extraEnv = gitConfig('http.extraheader', 'Authorization: Basic bWFkZS11cA==');
    const args = ['--with-login', 'GIT_CONFIG_VALUE_1', '--', '-s', 'workspace-write', 'push this'];
    const r = run(printing(), args, { extraEnv });
    expect(r.stdout.match(/^GIT_CONFIG_/gm)).toHaveLength(5);
  });

  it.each<[string, string[], boolean]>([
    ['the wrapper', ['--', '-s', 'read-only', 'review this'], false],
    ['a resume', ['--', 'resume', '--last'], false],
    ['the shim', ['-s', 'read-only', 'exec', 'review this'], true],
  ])('starts nothing from %s when the environment is read only in part', (_what, args, viaShim) => {
    const ctx = printing();
    // Answers when asked whether it can, then breaks off halfway through the real read.
    const cut = `#!/bin/bash
[ "$1" = -0 ] || exec /usr/bin/env "$@"
if mkdir "${path.join(ctx.root, 'asked')}" 2>/dev/null; then exec /usr/bin/env -0; fi
printf 'PATH=/bin\\0'
exit 1
`;
    fs.writeFileSync(path.join(ctx.bin, 'env'), cut, { mode: 0o755 });
    const r = run(ctx, args, { extraEnv, viaShim, stdin: '' });
    expect(r.status).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('its logins could not be taken out');
  });
});
