#!/usr/bin/env bash
# `codex exec` with guarded usage-limit rotation through eligible accounts.
#
#   codex-exec.sh [--prompt-file <file>|-] [--require-tools] [--with-login <NAME>]… [--] <codex exec arguments…>
#   codex-exec.sh --start-home [--same-store] [--for-thread <thread-id>] [--] [codex arguments…]
#   codex-exec.sh --record-thread <thread-id>
#   codex-exec.sh --check-fallback [--] [codex exec arguments…]
#   codex-exec.sh --mark-limited <CODEX_HOME> [--message <usage-limit text>]
#   codex-exec.sh --move-thread <thread-id> [--message <usage-limit text>] [--] [codex arguments…]
#   codex-exec.sh --wait-released <thread-id>
#   codex-exec.sh --locate-thread <thread-id>
#   codex-exec.sh --is-limited
#   codex-exec.sh --real-bin
#   codex-exec.sh --ensure-home
#   codex-exec.sh --use primary|secondary|status
#
# stdout is the final attempt's only (with --json too: a failed attempt's events
# are dropped); stderr ends with `codex-exec: account=<CODEX_HOME> exit=<n>`.
# stdin is closed, because an open stdin makes codex wait for more prompt;
# --prompt-file feeds a file instead, and `--prompt-file -` reads stdin once and
# feeds it to every attempt. A first positional of resume, fork or help, or
# --help/--version, runs codex once, with no rerun, on the stdin it was given: a
# resumed thread lives in one account's home. `review`, exec's other subcommand,
# holds no thread and is wrapped like a prompt.
#
# Logins: codex starts without the logins in this environment that it has no use
# for (login-env.sh), database URLs and Claude tokens among them, and is refused
# when the environment cannot be read. --with-login <NAME> keeps one variable, for
# a delegated run whose task needs it, and names it on stderr. It needs an
# explicit -s workspace-write or danger-full-access, and exec review never has
# it: a read-only review cannot be given a login.
#
# --start-home prints the CODEX_HOME a long-lived codex (app-server) should start
# on, judging hooks in its working directory (run it where the session will
# open): the account --use chose, else the current account, unless a codex-exec run found it at its usage limit
# and that mark has not expired, and a fallback passes the hook check below. Nothing runs
# codex exec in that mode. When another account shares the current one's
# sessions/, only such an account is named, so the session can move back; with
# --same-store (a TUI, a resume) that holds always. --for-thread <id> runs the
# hook check in the thread's saved directory (staying put when that cannot be
# read) and records the home for --move-thread; --record-thread records
# $CODEX_HOME (else ~/.codex) for it.
# A home sharing the current one's sessions/ counts only when its
# archived_sessions/, thread-writer-locks/, hooks/, hooks.json and rules/
# resolve to the same places and its sqlite_home is the same directory; one
# that does not is refused by name.
#
# --check-fallback prints the account a usage limit would move to and exits 0,
# or names each refused account and the hooks it would skip and exits 3 (1 when
# no fallback has an auth.json). Nothing runs codex exec in that mode either.
#
# --mark-limited records that a home hit its usage limit, for a long-lived codex
# that found it outside codex exec (a daemon turn): the mark lasts as a codex exec
# run's does, read from --message when it holds codex's usage-limit text.
#
# --move-thread marks the account the thread last ran on limited ($CODEX_HOME,
# else the home it last opened on through this script or the shim, else ~/.codex
# while it is unmarked and no --use choice but primary, made before the thread
# began, is recorded; exit 2 otherwise) and prints the next account whose
# sessions/ is the same directory, for `codex resume <thread-id>` under it. On
# the host that pair is ~/.codex and ~/.codex-host-secondary, whose sessions/,
# archived_sessions/ and thread-writer-locks/ link to ~/.codex's and whose
# sqlite_home is ~/.codex: a rollout holds the conversation and no account
# binding, so nothing is copied, and codex's own writer lock refuses a second
# process on one thread. The next account is the
# first fallback not marked limited that passes the hook check below, run in the
# thread's own directory with the codex arguments after -- (the ones the resume
# will use). Exit 4, marking nothing, when no rollout of the thread exists, 5
# while a codex holds its writer lock, else as --check-fallback does when no
# account qualifies.
#
# --wait-released only checks the writer lock. CODEX_MOVE_WAIT_SECONDS sets
# the timeout in seconds (default 180); exit 5 if the lock is still held.
#
# --use records the host account the operator chose (codex-bin/codex-use):
# primary is ~/.codex, secondary ~/.codex-host-secondary. Once one is recorded, a
# codex exec run, a resume or fork among them, starts on it when CODEX_HOME is
# unset or names one of the host's accounts (~/.codex, ~/.codex-host-secondary,
# ~/.codex-secondary), as a run inside a running Codex session inherits it; any
# other CODEX_HOME wins. --start-home names it from those same homes (there
# CODEX_HOME is where the session comes from), whatever usage-limit marks made
# before the choice say; a mark the chosen account took since moves a new
# session on as above. A chosen home is used only as a fallback would be (an
# auth.json, a store shared as below, the hook check); otherwise the run stays
# where it was, saying why. A usage limit still reruns an exec run, never a
# resume or fork, once on the other account. --use status
# prints the choice and each account's mark. Writing a choice checks the same
# things and refuses in a container.
#
# --is-limited exits 0 while $CODEX_HOME (else ~/.codex) holds an unexpired
# usage-limit mark, else 1.
#
# --locate-thread prints the home whose managed daemon has the thread open, of
# the homes sharing the current one's sessions/. Exit 4 when no rollout of the
# thread exists, 7 when no such daemon has it open.
#
# Accounts: the current one is the --use choice (see above), else $CODEX_HOME, else ~/.codex. The rerun uses the
# first of ~/.codex-fallback-<n> (a container's staged fallbacks, in order),
# ~/.codex-host-secondary or ~/.codex-secondary (and from either, ~/.codex), on
# an account other than the current one, that holds an auth.json and under which
# codex's hooks/list
# reports every hook it dispatches under the current home. An account is its
# auth.json: homes whose auth.json resolves to one file are one account, and share
# a usage-limit mark. Hook trust is keyed on
# each home's own hooks.json path, and a container stages a fallback as a bare
# credential, so a home can hold the same files and still run without the
# guards. When the only gap is a hook whose handler the fallback holds byte for
# byte but has not trusted, the fallback is trusted for it first (codex-hook-set.mjs
# --sync, through codex's own config write) and the run says so: that trusts
# nothing the current home does not already run.
#
# Model: codex has no family aliases and rejects one, so a family word given to
# -m (`-m sol`, `-msol`, `-m=sol`, `--model sol`, `--model=sol`) becomes the
# fleet's current id of that family: NANOCLAW_CODEX_MODEL_ALIASES in a container,
# else CODEX_FAMILY_DEFAULTS read from this checkout's src/codex-model-families.ts.
# A run that names no model (-m/--model, or a top-level -c model=…) gets
# `-m <sol id>`, so a fallback account with no `model =` line runs the same model
# as the first. -m outranks a model set through --profile or a config file, so
# name a different model there with -m or -c model=….
# When the map cannot be read, a family word refuses the run (exit 2); a word the
# map does not name goes to codex unchanged, for the provider to accept or reject.
# --help, --version and --oss (a local provider's own model names) skip all of
# this. The id passed with -m is printed to stderr as `codex-exec: model=<id>`
# before codex starts; `exec review` reviews on a configured review_model
# instead, so a review receipt reads codex's own output.
#
# A container that defers Codex plugin registration to the first codex call sets
# NANOCLAW_CODEX_REGISTER and leaves CODEX_HOME at a nonexistent sentinel. Every
# mode but --real-bin first runs that registration under a lock (it registers
# once per container; later runs only confirm, and a concurrent first call waits),
# whatever CODEX_HOME names, since every home there only has its plugin hooks once
# it completes. A missing CODEX_HOME becomes the home it prints; a failed
# registration exits 1 without running codex. Wherever the runner sets
# NANOCLAW_CODEX_VERDICT (Codex-primary containers too), every codex this script
# starts, on whichever home, first passes that home's registration verdict
# (require_registered_home). --ensure-home does the registration and that check
# and prints the home, for the codex shim.
#
# Memory: run from a host login (under /user.slice/user-<uid>.slice), each attempt,
# and a resume or fork run once, goes in its own transient scope,
# codex-exec-<pid>-<random>.scope, under MemoryMax set by CODEX_EXEC_MEMORY_MAX
# (default 8G), at oom_score_adj 1000. The kernel kills inside the scope when a run
# and everything it started (test runners, builds) passes that limit, and the scope
# then stops the rest of the run. CODEX_EXEC_MEMORY_MAX=infinity runs it unscoped.
# Containers, CI runners and system services run unscoped, as before
# (memory-scope.sh).
#
# Leftovers: codex can end while commands it started still run. When it ends,
# whether it exits, fails, is stopped by a signal sent to this script or is about
# to be rerun, everything left in its scope is stopped: SIGTERM, then SIGKILL after
# 5 seconds. A codex that has not ended 5 seconds after such a signal is killed. A
# run with no scope of its own stops only codex, because it cannot tell its
# leftovers from its caller's work: one inside another run's scope (a Codex run's,
# a heavy run's) leaves them to that run's end, one in a container to the
# container's, and on CI, on macOS or after a failed scope they stay. Two more
# stay: a heavy run codex started whose command ignores SIGTERM, because it has a
# scope of its own, and everything when this script itself gets SIGKILL.
#
# Exit: codex's own exit code, or 13 when the last attempt also hit the usage
# limit, when the first hit it after taking an action or left no rollout to
# show it took none (--ephemeral; a rerun could repeat it), or when no usable
# fallback account exists (the same meaning as `codex-review.sh wait` exit 13:
# use a non-Codex frontier reviewer). 14 when three attempts in a row, one run and
# two reruns in fresh sessions on the same account, each ended with no tool call
# and (unless --require-tools) an answer saying it could not run or read anything,
# or at once when --require-tools cannot confirm a tool call from the rollout; stdout and any
# --output-last-message file are left empty, so the refusal cannot be posted as a
# review.
set -uo pipefail

prompt_file=""
start_home_only=0
check_fallback_only=0
real_bin_only=0
ensure_home_only=0
is_limited_only=0
mark_home=""
move_thread=""
wait_thread=""
locate_thread=""
for_thread=""
record_thread=""
same_store=0
require_tools=0
with_logins=()
limit_message=""
use_account=""
while [ $# -gt 0 ]; do
  case "$1" in
    --prompt-file)
      [ $# -ge 2 ] || { echo "codex-exec: --prompt-file needs a file" >&2; exit 2; }
      prompt_file="$2"; shift 2 ;;
    --with-login)
      [ $# -ge 2 ] && [[ "$2" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || { echo "codex-exec: --with-login needs a variable's name" >&2; exit 2; }
      [ -n "${!2:-}" ] || { echo "codex-exec: --with-login $2: no such variable is set here" >&2; exit 2; }
      with_logins+=("$2"); shift 2 ;;
    --start-home) start_home_only=1; shift ;;
    --require-tools) require_tools=1; shift ;;
    --check-fallback) check_fallback_only=1; shift ;;
    --mark-limited | --move-thread | --wait-released | --locate-thread | --for-thread | --record-thread | --message | --use)
      [ $# -ge 2 ] && [ -n "$2" ] || { echo "codex-exec: $1 needs a value" >&2; exit 2; }
      case "$1" in
        --mark-limited) mark_home="$2" ;;
        --move-thread) move_thread="$2" ;;
        --wait-released) wait_thread="$2" ;;
        --locate-thread) locate_thread="$2" ;;
        --for-thread) for_thread="$2" ;;
        --record-thread) record_thread="$2" ;;
        --message) limit_message="$2" ;;
        --use) use_account="$2" ;;
      esac
      shift 2 ;;
    --is-limited) is_limited_only=1; shift ;;
    --same-store) same_store=1; shift ;;
    --real-bin) real_bin_only=1; shift ;;
    --ensure-home) ensure_home_only=1; shift ;;
    --) shift; break ;;
    *) break ;;
  esac
done
host_runtime() {
  [ -z "${NANOCLAW_CODEX_REGISTER:-}" ] && [ ! -d "$HOME/.codex-fallback-1" ] && [ ! -e /.dockerenv ]
}
script_dir=$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd) || exit 2
reserved_workgroup_home() {
  local home="$1" status
  case "$home" in /*) ;; *) home="$PWD/$home" ;; esac
  if command -v node >/dev/null; then
    (cd / && env -u NODE_OPTIONS node "$script_dir/codex-home-guard.mjs" "$home")
    status=$?
    [ "$status" -eq 0 ] && return 1
    [ "$status" -eq 2 ] && return 0
  fi
  if command -v bun >/dev/null; then
    (cd / && bun --no-env-file --config=/dev/null "$script_dir/codex-home-guard.mjs" "$home")
    status=$?
    [ "$status" -eq 0 ] && return 1
    [ "$status" -eq 2 ] && return 0
  fi
  echo "codex-exec: could not verify the Codex credential path" >&2
  return 0
}
assert_managed_home() {
  if reserved_workgroup_home "${CODEX_HOME:-$HOME/.codex}"; then
    echo "codex-exec: refused: this workgroup Codex login is reserved for its containers" >&2
    exit 2
  fi
}
assert_managed_home
if [ -n "$use_account" ] && ! host_runtime; then
  echo "codex-use: refused in a container: its Codex logins are the host's to manage" >&2
  exit 2
fi
if [ -n "$prompt_file" ] && [ "$prompt_file" != - ] && [ ! -r "$prompt_file" ]; then
  echo "codex-exec: cannot read --prompt-file $prompt_file" >&2
  exit 2
fi
# Any checkout's shim carries this line, so a second one on PATH is skipped too.
is_shim() {
  head -c 512 "$1" 2>/dev/null | grep -qF 'nanoclaw-codex-rotation-shim'
}
real_codex() {
  local dir candidate
  if [ -n "${CODEX_REAL_BIN:-}" ] && ! is_shim "$CODEX_REAL_BIN"; then
    printf '%s\n' "$CODEX_REAL_BIN"
    return 0
  fi
  IFS=: read -ra path_dirs <<<"${PATH:-}"
  for dir in "${path_dirs[@]}"; do
    candidate="${dir:-.}/codex"
    [ -f "$candidate" ] && [ -x "$candidate" ] || continue
    is_shim "$candidate" && continue
    printf '%s\n' "$candidate"
    return 0
  done
  return 1
}
if ! codex_bin=$(real_codex); then
  echo "codex-exec: no codex binary on PATH other than a codex-bin/codex shim" >&2
  exit 127
fi
export CODEX_REAL_BIN="$codex_bin"
if [ "$real_bin_only" -eq 1 ]; then
  printf '%s\n' "$codex_bin"
  exit 0
fi

# The launch gate (codex-plugin-registration.ts --check), where the runner names it: codex starts only under a home
# this container's plugin registration recorded as ok.
require_registered_home() {
  [ -n "${NANOCLAW_CODEX_VERDICT:-}" ] || return 0
  bun "$NANOCLAW_CODEX_VERDICT" --check "$1" || {
    echo "codex-exec: codex refused under $1: its plugin registration did not succeed (see the error above)" >&2
    exit 1
  }
}

if [ -n "${NANOCLAW_CODEX_REGISTER:-}" ]; then
  if ! registered_home=$(flock -w 900 /tmp/nanoclaw-codex-plugin-registration.lock bun "$NANOCLAW_CODEX_REGISTER") ||
    [ ! -d "$registered_home" ]; then
    echo "codex-exec: codex refused: the deferred Codex plugin registration did not complete (see the error above); CODEX_HOME stays ${CODEX_HOME:-unset}" >&2
    exit 1
  fi
  [ -d "${CODEX_HOME:-/nonexistent}" ] || export CODEX_HOME="$registered_home"
  assert_managed_home
fi
if [ "$ensure_home_only" -eq 1 ]; then
  require_registered_home "${CODEX_HOME:-$HOME/.codex}"
  printf '%s\n' "${CODEX_HOME:-}"
  exit 0
fi

# codex prints a failed turn as `ERROR: <message>` on stderr and exits 1, after
# echoing the prompt there, so only the last ERROR line counts. Under --json the
# failure is a `turn.failed` event on stdout instead. Whether it is about the
# account (its limit is reached, its plan has ended, its login is refused) is
# decided by the agent runner's own test, codex-refusal.ts. Where there is such an
# event, stderr is not read.
# refusal.mjs match|reset <err> <out>: match prints the refusal (quota or
# auth_invalidated), or exits 1; reset prints the epoch its "try again at" names,
# or exits 1. Exit 2: nothing here can load the test.
refusal_test="$script_dir/../../../agent-runner/src/providers/codex-refusal.ts"
[ -f "$refusal_test" ] || refusal_test=/app/src/providers/codex-refusal.ts
refusal_js() {
  local rt rc
  [ -f "$work/refusal.mjs" ] || cat >"$work/refusal.mjs" <<'JS'
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
const [mode, errFile, outFile, test] = process.argv.slice(2);
const { codexAccountRefusal } = await import(pathToFileURL(test).href).catch(() => process.exit(2));
const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
const kindOf = (error) => {
  for (const [key, value] of Object.entries(error ?? {})) {
    if (/^codex_?error_?info$/i.test(key)) return value;
  }
  return undefined;
};
const lines = fs.readFileSync(outFile, 'utf8').split('\n');
const failures = lines.flatMap((l) => {
  if (!l.startsWith('{"type":"turn.failed"')) return [];
  try { return [JSON.parse(l).error ?? {}]; } catch { return []; }
});
const structured = failures.filter((error) => kindOf(error) !== undefined && kindOf(error) !== null);
// Only codex's last ERROR line is its own failure: the prompt is echoed to stderr first and may quote an old one.
const lastError = failures.length
  ? undefined
  : strip(fs.readFileSync(errFile, 'utf8'))
      .split('\n')
      .filter((l) => l.startsWith('ERROR: '))
      .at(-1);
const failed = (structured.length ? structured : failures).map((error) => {
  const kind = kindOf(error);
  return { message: String(error.message ?? ''), kind: typeof kind === 'string' ? kind : undefined };
});
if (lastError !== undefined) failed.unshift({ message: lastError.slice(7) });
const refused = failed.filter(({ message, kind }) => codexAccountRefusal(message, kind)).at(-1);
if (!refused) process.exit(1);
const text = refused.message;
if (mode === 'match') {
  console.log(codexAccountRefusal(text, refused.kind));
  process.exit(0);
}
// codex prints local time, with the date only when the reset falls on a later day.
const dated = /try again at ([A-Za-z]{3,9}\.? \d{1,2}(?:st|nd|rd|th)?,? \d{4},? \d{1,2}:\d{2}(?::\d{2})? ?(?:AM|PM)?)/i.exec(text);
const timeOnly = /try again at (\d{1,2}):(\d{2})(?::(\d{2}))? ?(AM|PM)\b/i.exec(text);
let at = NaN;
if (dated) {
  at = Date.parse(dated[1].replace(/(\d)(st|nd|rd|th)/i, '$1'));
} else if (timeOnly) {
  const day = new Date();
  const hour = (Number(timeOnly[1]) % 12) + (/pm/i.test(timeOnly[4]) ? 12 : 0);
  day.setHours(hour, Number(timeOnly[2]), Number(timeOnly[3] ?? 0), 0);
  at = day.getTime();
}
const now = Date.now();
if (!Number.isFinite(at) || at <= now) process.exit(1);
console.log(Math.floor(Math.min(at, now + 7 * 24 * 60 * 60 * 1000) / 1000));
JS
  # As run_family_js: which of them imports TypeScript depends on the version.
  for rt in "node" "node --experimental-strip-types" "bun --no-env-file --config=/dev/null"; do
    command -v "${rt%% *}" >/dev/null || continue
    # shellcheck disable=SC2086
    (cd / && NODE_NO_WARNINGS=1 $rt "$work/refusal.mjs" "$1" "$work/err" "$work/out" "$refusal_test")
    rc=$?
    [ "$rc" -eq 2 ] || return "$rc"
  done
  return 2
}
# Whether the attempt failed on its account; sets refused_for to the refusal.
refused_for=""
account_refused() {
  refused_for=$(refusal_js match)
  case $? in
    0) return 0 ;;
    1) return 1 ;;
  esac
  refused_for=quota
  # Without the test, only a usage limit is read: a --json failure decides from stdout alone.
  if grep -q '^{"type":"turn\.failed"' "$work/out"; then
    grep -q -E '^\{"type":"turn\.failed","error":\{"message":"(You.ve hit your usage limit|Your workspace is out of credits|You.re out of credits|You hit your spend cap)' "$work/out"
    return
  fi
  sed $'s/\x1b\\[[0-9;]*m//g' "$work/err" | grep '^ERROR: ' | tail -n 1 | grep -q -E "^ERROR: (You've hit your usage limit|Your workspace is out of credits|You.re out of credits|You hit your spend cap)"
}

# A mark lasts until the usage-limit message's "try again at" time, at most a
# week, else an hour: the same rule as the host's Codex account marks.
account_of() {
  readlink -f "$1/auth.json" 2>/dev/null || readlink -f "$1" 2>/dev/null || printf '%s\n' "$1"
}
store_of() {
  readlink -f "$1/sessions" 2>/dev/null || printf '%s\n' "$1/sessions"
}
# Where codex keeps a home's SQLite DBs: $CODEX_SQLITE_HOME, else config.toml's
# top-level sqlite_home, else the home.
sqlite_home_of() {
  local configured=""
  if [ -n "${CODEX_SQLITE_HOME:-}" ]; then
    configured=$CODEX_SQLITE_HOME
  elif [ -f "$1/config.toml" ] && sed -n '/^\[/q; p' "$1/config.toml" | grep -q -E '^[[:space:]]*sqlite_home[[:space:]]*='; then
    configured=$(sed -n '/^\[/q; p' "$1/config.toml" | sed -n -E "s/^[[:space:]]*sqlite_home[[:space:]]*=[[:space:]]*(\"([^\"\\\\]*)\"|'([^']*)')[[:space:]]*(#.*)?$/\\2\\3/p" | head -1)
    # A value this cannot read never matches another home's.
    [ -n "$configured" ] || { printf 'unreadable:%s\n' "$1"; return 0; }
    case $configured in \~/*) configured="$HOME/${configured#\~/}" ;; esac
  fi
  readlink -f "${configured:-$1}" 2>/dev/null || printf '%s\n' "${configured:-$1}"
}
# Two homes on one sessions/ are one home with two accounts only when codex also
# shares what keeps a thread single-writer and consistent (its writer locks, its
# thread index) and what guards it (hooks, rules); anything else lets two writers
# append to one rollout. Names the first entry that differs.
shared_home_gap() {
  local entry
  for entry in archived_sessions thread-writer-locks hooks hooks.json rules; do
    [ "$(readlink -f "$1/$entry" 2>/dev/null || echo "$1/$entry")" = "$(readlink -f "$2/$entry" 2>/dev/null || echo "$2/$entry")" ] ||
      { printf '%s\n' "$entry"; return 0; }
  done
  [ "$(sqlite_home_of "$1")" = "$(sqlite_home_of "$2")" ] || { echo "config.toml sqlite_home"; return 0; }
  return 1
}
mark_dir="${XDG_STATE_HOME:-$HOME/.local/state}/codex-exec/exhausted"
mark_file() {
  local real
  real=$(account_of "$1")
  printf '%s/%s\n' "$mark_dir" "$(printf '%s' "$real" | tr '/' '%')"
}
# Only the failure itself, as account_refused reads it: a prompt quoting an older
# limit message is echoed earlier, and never as codex's own ERROR line.
limit_reset_epoch() {
  refusal_js reset
}
# In an agent container the runner keeps the marks: one memory and one order for its
# own session and every codex exec, and it tells the host. Prints the homes to move
# on to from the one named, and exits 3 while that one's account rests.
runner_keeps_marks() { [ -n "${NANOCLAW_ACCOUNT_SOCKET:-}" ] && ! host_runtime; }
ask_runner() { (cd / && bun --no-env-file --config=/dev/null /app/src/cli/codex-account.ts "$@"); }
mark_exhausted() {
  local file until was
  if runner_keeps_marks; then
    ask_runner "$1" "${refused_for:-quota}" "$(limit_reset_epoch 2>/dev/null)" >/dev/null
    return 0
  fi
  # A refused login gets no mark: a new sign-in works at once, and no session is started off the account before it.
  [ "$refused_for" != auth_invalidated ] || return 0
  file=$(mark_file "$1")
  until=$(limit_reset_epoch 2>/dev/null) || until=$(($(date +%s) + 3600))
  # A mark only grows: a later limit with no reset time keeps the known one.
  was=$(cat "$file" 2>/dev/null) || was=0
  [[ "$was" =~ ^[0-9]+$ ]] && [ "$was" -gt "$until" ] && { touch "$file" 2>/dev/null; return 0; }
  mkdir -p "$mark_dir" 2>/dev/null && echo "$until" >"$file.$$" 2>/dev/null && mv -f "$file.$$" "$file"
  return 0
}
is_exhausted() {
  local until
  if runner_keeps_marks; then
    ask_runner "$1" >/dev/null
    [ $? -eq 3 ]
    return
  fi
  until=$(cat "$(mark_file "$1")" 2>/dev/null) || return 1
  [[ "$until" =~ ^[0-9]+$ ]] && [ "$until" -gt "$(date +%s)" ]
}

# codex runs as a tracked child, not inside a pipeline, so a signal sent to this
# script's pid (a caller's timeout or kill) reaches it instead of orphaning it.
child=""
forward_signal() {
  trap '' TERM INT HUP
  # A signal can land between the launch and the assignment that names the child.
  [ "$child" != starting ] || child=${!:-}
  local until=$((SECONDS + 5))
  [ -z "$child" ] || kill -s "$1" "$child" 2>/dev/null
  while [ -n "$child" ] && kill -0 "$child" 2>/dev/null; do
    [ "$SECONDS" -lt "$until" ] || { kill -s KILL "$child" 2>/dev/null; break; }
    sleep 0.05
  done
  exit "$2"
}
# codex can end while commands it started still run, so its own scope ends with it.
enter_scope() {
  # bash ignores SIGINT in a background subshell, which would lose one sent before codex starts.
  trap 'exit 130' INT
  memory_scope_enter codex-exec CODEX_EXEC_MEMORY_MAX 8G
  printf '%s\n' "$memory_scope_dir" >"$work/scope"
}
end_scope() {
  memory_scope_end "$(cat "$work/scope" 2>/dev/null)"
  rm -f "$work/scope"
}
make_work() {
  work=$(mktemp -d) || exit 1
  trap 'trap "" TERM INT HUP; end_scope; rm -rf "$work"' EXIT
}
trap 'forward_signal TERM 143' TERM
trap 'forward_signal INT 130' INT
trap 'forward_signal HUP 129' HUP

# codex's stderr goes to a file, not a pipe: its npm launcher leaves the stderr
# it hands the native binary O_NONBLOCK once Node has written to it (as
# NODE_USE_ENV_PROXY's startup warning does), and the binary panics (exit 101)
# on the EAGAIN a pipe whose reader falls behind returns. tee, not tail, writes
# to our own stderr, which may be non-blocking too: GNU tee 9.4 waits for it to
# drain where tail gives up. A tail with no --pid (BSD, macOS) cannot follow,
# so there the file is printed once codex exits. Each attempt writes new files,
# so a process the first one left behind cannot write into the rerun's.
follow=0
tail --pid=$$ -n 0 /dev/null >/dev/null 2>&1 && follow=1
attempt() {
  local home="$1" stdin_src=/dev/null rc relay=""
  shift
  [ -n "$prompt_file" ] && stdin_src="$prompt_file"
  rm -f "$work/err" "$work/out" && : >"$work/err" || return 1
  require_registered_home "$home"
  child=starting
  (
    enter_scope
    export CODEX_HOME="$home"
    run_codex "$@"
  ) 2>"$work/err" <"$stdin_src" >"$work/out" &
  child=$!
  if [ "$follow" -eq 1 ]; then
    tail -n +1 -s 0.2 -f --pid="$child" "$work/err" | tee >&2 &
    relay=$!
  fi
  wait "$child"
  rc=$?
  child=""
  end_scope
  if [ -z "$relay" ]; then
    tee <"$work/err" >&2 &
    relay=$!
  fi
  wait "$relay"
  return "$rc"
}

# A relative -C names a directory under the one codex is run from, whichever
# directory a mode later checks hooks in.
invoked_dir=$PWD
invoked_path() {
  case $1 in
    /*) printf '%s\n' "$1" ;;
    *) printf '%s/%s\n' "$invoked_dir" "$1" ;;
  esac
}
probe_args=()
probe_reproducible=1
probe_blocker=""
probe_cwd=""
passthrough=0
asks_help=0
resumes=0
resume_cmd=""
json=0
ephemeral=0
structured=0
last_message_files=()
scan_args() {
  local positional=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --) return 0 ;;
      -h|--help|-V|--version) passthrough=1; asks_help=1; return 0 ;;
      -c|--config|--enable|--disable)
        [ $# -ge 2 ] || { probe_reproducible=0; return 0; }
        probe_args+=("$1" "$2"); shift 2 ;;
      --config=*|--enable=*|--disable=*|--strict-config) probe_args+=("$1"); shift ;;
      -o|--output-last-message)
        [ $# -ge 2 ] || { probe_reproducible=0; return 0; }
        last_message_files+=("$(invoked_path "$2")")
        shift 2 ;;
      --output-last-message=*) last_message_files+=("$(invoked_path "${1#--output-last-message=}")"); shift ;;
      -o?*) last=${1#-o}; last_message_files+=("$(invoked_path "${last#=}")"); shift ;;
      --output-schema)
        [ $# -ge 2 ] || { probe_reproducible=0; return 0; }
        structured=1
        shift 2 ;;
      --output-schema=*) structured=1; shift ;;
      -m|--model|-s|--sandbox|-i|--image|--color)
        [ $# -ge 2 ] || { probe_reproducible=0; return 0; }
        shift 2 ;;
      --json) json=1; shift ;;
      # `exec review` picks its diff with these; they select input, not hooks.
      --uncommitted) shift ;;
      --base|--commit|--title)
        [ $# -ge 2 ] || { probe_reproducible=0; return 0; }
        shift 2 ;;
      --base=*|--commit=*|--title=*) shift ;;
      --ephemeral) ephemeral=1; shift ;;
      --model=*|--sandbox=*|--image=*|--color=*|--skip-git-repo-check) shift ;;
      # Sandbox and approvals only; codex 0.163's hook dispatch never reads them.
      --yolo|--dangerously-bypass-approvals-and-sandbox) shift ;;
      # codex 0.163 runs no user or plugin hook under it (their trust lives in the
      # ignored config.toml), so the probe's full-config sets are a stricter check.
      --ignore-user-config) shift ;;
      # codex reads a project's hooks from its working root, so the probe runs there.
      -C|--cd|--cd=*)
        if [ "$1" = "${1#--cd=}" ]; then
          [ $# -ge 2 ] || { probe_reproducible=0; probe_blocker=$1; return 0; }
          dir=$2
          shift 2
        else
          dir=${1#--cd=}
          shift
        fi
        case $dir in
          *$'\n'*) probe_reproducible=0; probe_blocker="a -C directory with a newline in its name" ;;
          *) probe_cwd=$(invoked_path "$dir") ;;
        esac ;;
      # Which thread a resume opens, not which hooks run.
      --last|--all) shift ;;
      -p|--profile|--add-dir|--local-provider|--thread-source|--cyber-access-program)
        probe_reproducible=0
        probe_blocker=$1
        [ $# -ge 2 ] || return 0
        shift 2 ;;
      -) positional=1; shift ;;
      -*) probe_reproducible=0; probe_blocker=$1; shift ;;
      *)
        if [ "$positional" -eq 0 ]; then
          case "$1" in
            resume|fork) passthrough=1; resumes=1; resume_cmd=$1 ;;
            help) passthrough=1; return 0 ;;
          esac
        fi
        positional=1; shift ;;
    esac
  done
}
# shellcheck source=memory-scope.sh
. "$script_dir/memory-scope.sh"
# shellcheck source=login-env.sh
. "$script_dir/login-env.sh"
# True when these codex exec arguments name a sandbox that can write, and no review.
writes_by_request() {
  local writes=1 value
  while [ $# -gt 0 ]; do
    value=""
    case "$1" in
      --) break ;;
      review) return 1 ;;
      -C | --cd | -c | --config | -m | --model | -o | --output-last-message | --output-schema | -i | --image | -p | --profile | --add-dir | --color | --enable | --disable | --local-provider)
        [ $# -ge 2 ] || return 1
        shift ;;
      -s | --sandbox) value=${2:-} ;;
      --sandbox=*) value=${1#--sandbox=} ;;
      -s?*) value=${1#-s}; value=${value#=} ;;
      --yolo | --dangerously-bypass-approvals-and-sandbox) value=danger-full-access ;;
    esac
    case "$value" in
      "") ;;
      workspace-write | danger-full-access) writes=0 ;;
      *) return 1 ;;
    esac
    shift
  done
  return "$writes"
}
run_codex() {
  exec env ${login_env_drop[@]+"${login_env_drop[@]}"} "$codex_bin" exec "$@"
}
script_root=$(cd "$script_dir/../../../.." && pwd)
family_js='
const fs = require("fs");
const { pathToFileURL } = require("url");
const word = process.env.CODEX_EXEC_FAMILY.toLowerCase();
const source = process.env.CODEX_EXEC_FAMILY_SOURCE;
const load = async () => {
  const env = process.env.NANOCLAW_CODEX_MODEL_ALIASES;
  if (env) return [JSON.parse(env), "NANOCLAW_CODEX_MODEL_ALIASES"];
  if (!fs.existsSync(source)) throw new Error("NANOCLAW_CODEX_MODEL_ALIASES is unset and " + source + " does not exist");
  return [(await import(pathToFileURL(source).href)).CODEX_FAMILY_DEFAULTS, source];
};
load().then(([map, from]) => {
  if (!map || typeof map !== "object" || Array.isArray(map)) throw new Error(from + " holds no Codex family map");
  if (!Object.hasOwn(map, word)) {
    if (process.env.CODEX_EXEC_FAMILY_REQUIRED) throw new Error(from + " names no model for \"" + word + "\"");
    return console.log("model-id:" + process.env.CODEX_EXEC_FAMILY);
  }
  const id = map[word];
  if (typeof id !== "string" || !/^[a-z0-9][a-z0-9.-]*$/.test(id) || !/[0-9]/.test(id)) throw new Error(from + " maps \"" + word + "\" to no model id");
  console.log("model-id:" + id);
}).catch((err) => {
  console.error(err.message);
  process.exit(1);
});
'
# node imports TypeScript by default from 22.18 and behind --experimental-strip-types
# before that; bun on every version, but reads a .env and a bunfig.toml (whose
# preload runs code) from its working directory, so it runs from / with neither.
run_family_js() {
  case "$1" in
    node) (cd / && node -e "$family_js") ;;
    node-strip) (cd / && node --experimental-strip-types -e "$family_js") ;;
    bun) (cd / && bun --no-env-file --config=/dev/null -e "$family_js") ;;
  esac
}
model_id() {
  local rt id err out="no node or bun on PATH" ok=0
  case "$1" in
    "" | *[!A-Za-z]*) printf '%s\n' "$1"; return 0 ;;
  esac
  err=$(mktemp) || return 1
  for rt in node node-strip bun; do
    command -v "${rt%-strip}" >/dev/null || continue
    if out=$(CODEX_EXEC_FAMILY="$1" CODEX_EXEC_FAMILY_REQUIRED="${2:-}" CODEX_EXEC_FAMILY_SOURCE="$script_root/src/codex-model-families.ts" \
      NODE_NO_WARNINGS=1 run_family_js "$rt" 2>"$err") &&
      id=$(printf '%s\n' "$out" | sed -n 's/^model-id://p' | tail -1) && [ -n "$id" ]; then
      ok=1
      break
    fi
    out=$(cat "$err")
  done
  rm -f "$err"
  if [ "$ok" -eq 0 ]; then
    echo "codex-exec: cannot resolve the Codex model family '$1': $(printf '%s' "$out" | tr '\n' ' ' | sed 's/ *$//'); pass a full model id with -m" >&2
    return 1
  fi
  printf '%s\n' "$id"
}

model_set=0
model_used=""
run_args=()
checked_model_id() {
  local id
  id=$(model_id "$@") || return 1
  if [ "$id" != "$1" ] && [[ ! "$id" =~ ^[a-z0-9][a-z0-9.-]*[0-9][a-z0-9.-]*$ ]]; then
    echo "codex-exec: '$1' resolved to '$id', which is not a model id; pass a full model id with -m" >&2
    return 1
  fi
  printf '%s\n' "$id"
}
is_word() {
  case "$1" in "" | *[!A-Za-z]*) return 1 ;; esac
}
resolve_models() {
  local arg id
  while [ $# -gt 0 ]; do
    arg="$1"
    case "$arg" in
      --) run_args+=("$@"); return 0 ;;
      -m | --model)
        model_set=1
        run_args+=("$arg")
        shift
        [ $# -gt 0 ] || return 0
        model_used="$1"
        if is_word "$1"; then
          id=$(checked_model_id "$1") || return 1
          model_used="$id"
        fi
        run_args+=("$model_used") ;;
      --model=* | -m?*)
        model_set=1
        id="${arg#--model=}"
        [ "$id" = "$arg" ] && { id="${arg#-m}"; id="${id#=}"; }
        model_used="$id"
        if is_word "$id"; then
          id=$(checked_model_id "$id") || return 1
          model_used="$id"
          case "$arg" in --model=*) run_args+=("--model=$id") ;; *) run_args+=(-m "$id") ;; esac
        else
          run_args+=("$arg")
        fi ;;
      -c | --config)
        run_args+=("$arg")
        shift
        [ $# -gt 0 ] || return 0
        config_model "$1"
        run_args+=("$1") ;;
      --config=* | -c?*)
        id="${arg#--config=}"
        [ "$id" = "$arg" ] && id="${arg#-c}"
        config_model "$id"
        run_args+=("$arg") ;;
      *) run_args+=("$arg") ;;
    esac
    shift
  done
}
# A top-level `model` set with -c is the caller's model, as -m is.
config_model() {
  [[ "$1" =~ ^[[:space:]]*model[[:space:]]*=[[:space:]]*(.*)$ ]] || return 0
  model_set=1
  model_used=${BASH_REMATCH[1]//[\"\']/}
}
pin_model() {
  local arg handle=1
  for arg in "$@"; do
    case "$arg" in
      --) break ;;
      -h | --help | -V | --version | --oss) handle=0; break ;;
    esac
  done
  [ "$start_home_only" -eq 0 ] && [ "$check_fallback_only" -eq 0 ] && [ "$is_limited_only" -eq 0 ] && [ -z "$mark_home$move_thread$wait_thread$locate_thread$record_thread$use_account" ] || handle=0
  if [ "$handle" -eq 0 ]; then
    run_args=("$@")
    scan_args "$@"
    return 0
  fi
  resolve_models "$@" || return 1
  scan_args "${run_args[@]}"
  if [ "$model_set" -eq 0 ] && [ "$passthrough" -eq 0 ]; then
    model_used=$(checked_model_id sol required) || return 1
    run_args=(-m "$model_used" "${run_args[@]}")
  fi
  [ -n "$model_used" ] && echo "codex-exec: model=$model_used" >&2
  return 0
}
pin_model "$@" || exit 2
set -- "${run_args[@]}"
if [ "$require_tools" -eq 1 ] && [ "$ephemeral" -eq 1 ]; then
  echo "codex-exec: --require-tools reads the run's rollout, which --ephemeral does not write" >&2
  exit 2
fi
if [ "$require_tools" -eq 1 ] && [ "$passthrough" -eq 1 ]; then
  echo "codex-exec: --require-tools checks a new exec run; resume, fork and help run codex unchecked" >&2
  exit 2
fi

hook_set() {
  local js
  [ "$probe_reproducible" -eq 1 ] || return 1
  js=$(command -v node || command -v bun) || return 1
  (cd -- "${probe_cwd:-.}" && "$js" "$script_dir/codex-hook-set.mjs" "$@" "${probe_args[@]}")
}

missing_hooks() {
  LC_ALL=C comm -23 <(printf '%s\n' "$1" | sed '/^$/d' | LC_ALL=C sort) <(printf '%s\n' "$2" | sed '/^$/d' | LC_ALL=C sort)
}

same_guard_chain() {
  local current_hooks candidate_hooks home="" missing synced
  if [ "$probe_reproducible" -ne 1 ]; then
    echo "codex-exec: these codex arguments (${probe_blocker:-an incomplete option}) change which hooks run in a way the hook check cannot reproduce, so no fallback account is used" >&2
    return 1
  fi
  current_hooks=$(hook_set "$1") || home="$1"
  [ -z "${home:-}" ] && { candidate_hooks=$(hook_set "$2") || home="$2"; }
  if [ -n "${home:-}" ]; then
    echo "codex-exec: could not list the hooks codex runs under $home, so $2 is not used as a fallback" >&2
    return 1
  fi
  missing=$(missing_hooks "$current_hooks" "$candidate_hooks")
  [ -z "$missing" ] && return 0
  if synced=$(hook_set --sync "$1" "$2") && [ -n "$synced" ]; then
    {
      echo "codex-exec: HOOK TRUST SYNCED: trusted these hooks under $2, as $1 already does with the same handler:"
      printf '%s\n' "$synced" | sed 's/^/codex-exec:   /'
    } >&2
    candidate_hooks=$(hook_set "$2") || candidate_hooks=""
    missing=$(missing_hooks "$current_hooks" "$candidate_hooks")
    [ -z "$missing" ] && return 0
  fi
  {
    echo "codex-exec: HOOK TRUST DRIFT: $2 would not run these hooks that $1 runs, so it is not used as a fallback:"
    printf '%s\n' "$missing" | cut -f1,2 | sed 's/^/codex-exec:   /'
    echo "codex-exec: re-trust them under $2 (its config.toml hooks.state, keyed on its own hooks.json path) to restore rotation"
  } >&2
  return 1
}

current="${CODEX_HOME:-$HOME/.codex}"
choice_file="${XDG_STATE_HOME:-$HOME/.local/state}/codex-exec/account"
choice_home() {
  local home
  case "${1-$(cat "$choice_file" 2>/dev/null)}" in
    primary) home="$HOME/.codex" ;;
    secondary) home="$HOME/.codex-host-secondary" ;;
    *) return 1 ;;
  esac
  reserved_workgroup_home "$home" && return 1
  printf '%s\n' "$home"
}
# A run follows the choice unless its CODEX_HOME names a home outside the host's
# accounts (a probe's scratch home, a container's).
host_account() {
  [ "$1" -ef "$HOME/.codex" ] || [ "$1" -ef "$HOME/.codex-host-secondary" ] || [ "$1" -ef "$HOME/.codex-secondary" ]
}
follows_choice() {
  host_runtime && [ -e "$choice_file" ] || return 1
  [ -z "${CODEX_HOME:-}" ] || host_account "$CODEX_HOME"
}
# A live usage-limit mark, except one on the chosen account made before the
# choice: the operator chose that account knowing of it.
counts_limited() {
  local home
  is_exhausted "$1" || return 1
  follows_choice && home=$(choice_home) && [ -f "$home/auth.json" ] &&
    [ "$(account_of "$home")" = "$(account_of "$1")" ] && [ ! "$(mark_file "$1")" -nt "$choice_file" ] && return 1
  return 0
}
# The home codex-use chose, for a run from home $1 (on $1's sessions/ unless $2
# is 0): printed when it can take the run, else $1, with the reason. Returns 1,
# printing nothing, with no choice.
chosen_start() {
  local from=$1 need_store=${2:-1} home why gap
  [ -e "$choice_file" ] || return 1
  if ! home=$(choice_home); then
    why="$choice_file names neither primary nor secondary"
  elif [ "$home" -ef "$from" ] || { [ -f "$home/auth.json" ] && [ "$(account_of "$home")" = "$(account_of "$from")" ]; }; then
    printf '%s\n' "$from"
    return 0
  elif [ ! -f "$home/auth.json" ]; then
    why="$home has no auth.json"
  elif [ "$need_store" -eq 1 ] && [ "$(store_of "$home")" != "$(store_of "$from")" ]; then
    why="$home does not share $from's sessions/"
  elif [ "$(store_of "$home")" = "$(store_of "$from")" ] && gap=$(shared_home_gap "$from" "$home"); then
    why="$home shares $from's sessions/ but not its $gap"
  elif [ "$probe_reproducible" -ne 1 ]; then
    why="the hook check cannot reproduce ${probe_blocker:-an incomplete option}"
  elif ! same_guard_chain "$from" "$home"; then
    why="codex is not confirmed to run every hook under $home that it runs under $from"
  else
    printf '%s\n' "$home"
    return 0
  fi
  echo "codex-exec: CHOSEN ACCOUNT NOT USED: $why; this run stays on $from (codex-use status)" >&2
  printf '%s\n' "$from"
}


if [ "${#with_logins[@]}" -gt 0 ]; then
  writes_by_request "$@" || { echo "codex-exec: refused: --with-login needs an explicit -s workspace-write or -s danger-full-access; a read-only run or a review gets no login" >&2; exit 2; }
  echo "codex-exec: this run keeps the login(s) ${with_logins[*]}; what it prints of them goes to OpenAI" >&2
fi
drop_logins() {
  login_env_scan ${with_logins[@]+"${with_logins[@]}"} && return 0
  echo "codex-exec: refused: the environment could not be read, so its logins could not be taken out" >&2
  exit 1
}

if [ "$asks_help$start_home_only$check_fallback_only$is_limited_only" = 0000 ] && [ -z "$mark_home$move_thread$wait_thread$locate_thread$record_thread$use_account" ]; then
  # shellcheck source=headless-level.sh
  . "$script_dir/headless-level.sh"
fi

if [ "$passthrough" -eq 1 ] && [ "$start_home_only" -eq 0 ] && [ "$check_fallback_only" -eq 0 ] && [ "$is_limited_only" -eq 0 ] && [ -z "$mark_home$move_thread$wait_thread$locate_thread$record_thread$use_account" ]; then
  drop_logins
  reopened=""
  if [ "$resumes" -eq 1 ] && follows_choice; then
    chosen=$(chosen_start "$current") && [ ! "$chosen" -ef "${CODEX_HOME:-$current}" ] && export CODEX_HOME="$chosen"
    if [ "$resume_cmd" = resume ] && [ "$asks_help" -eq 0 ]; then
      for arg in "$@"; do
        if [[ "$arg" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]]; then
          reopened=$arg
          break
        fi
      done
    fi
  fi
  require_registered_home "${CODEX_HOME:-$current}"
  # Help prints and starts nothing.
  if [ "$resumes" -eq 0 ] || [ "$asks_help" -eq 1 ]; then run_codex "$@"; fi
  make_work
  if [ -n "$prompt_file" ] && [ "$prompt_file" != - ]; then exec <"$prompt_file"; fi
  child=starting
  (
    enter_scope
    run_codex "$@"
  ) <&0 &
  child=$!
  wait "$child"
  rc=$?
  child=""
  [ -n "$reopened" ] || exit "$rc"
  # The thread's home is recorded only once codex has run on it. A failed resume
  # may not have opened it, so a record naming another home is no longer known
  # to hold and goes.
  opened_on=${CODEX_HOME:-$current}
  if [ "$rc" -eq 0 ]; then
    CODEX_HOME=$opened_on bash "${BASH_SOURCE[0]}" --record-thread "$reopened" </dev/null || true
  else
    record="${XDG_STATE_HOME:-$HOME/.local/state}/codex-exec/threads/$reopened"
    if was=$(cat "$record" 2>/dev/null) && [ ! "$was" -ef "$opened_on" ]; then
      rm -f "$record"
    fi
  fi
  exit "$rc"
fi

make_work

# A rerun replays the whole prompt, so it follows only an attempt that took no
# action, judged from codex's rollouts: the --json event stream leaves out some
# commands that ran (one whose failure codex reads as a sandbox denial). Each
# line is parsed, never text-matched, since a call's arguments can hold
# anything. Every response_item whose own type is not inert counts, whatever the
# sandbox (MCP servers and sub-agents act outside it), and so does a line that
# does not parse. A review or a sub-agent writes its own rollout, whose
# session_meta names the parent session. No rollout naming the session means
# no record, and no rerun.
cat >"$work/actions.cjs" <<'JS'
const fs = require('fs');
const [id, ...files] = process.argv.slice(2);
const inert = (t) => ['message', 'reasoning', 'agent_message', 'web_search_call', 'additional_tools'].includes(t) || /_output$/.test(t);
let matched = 0;
let acted = 0;
for (const file of files) {
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => {
    try { return JSON.parse(l); } catch { return null; }
  });
  const meta = lines.find((e) => e?.type === 'session_meta');
  if (!meta || (meta.payload?.id !== id && meta.payload?.session_id !== id)) continue;
  matched++;
  acted += lines.filter((e) => e === null || (e.type === 'response_item' && !inert(e.payload?.type))).length;
}
if (matched === 0) process.exit(2);
console.log(acted);
JS
attempt_session() {
  if [ "$json" -eq 1 ]; then
    sed -n -E 's/^\{"type":"thread\.started","thread_id":"([0-9a-f-]{36})".*/\1/p' "$work/out" | head -1
  else
    sed $'s/\x1b\\[[0-9;]*m//g' "$work/err" | sed -n -E 's/^session id: ([0-9a-f-]{36})$/\1/p' | head -1
  fi
}
attempt_rollouts() {
  local file
  # Not `find -newer`: a file written in the marker's own clock tick has an equal time, and is this attempt's too.
  while IFS= read -r -d '' file; do
    [ "$work/start" -nt "$file" ] || printf '%s\0' "$file"
  done < <(find "$1/sessions/" -name 'rollout-*.jsonl' -print0 2>/dev/null)
}
attempt_actions() {
  local js id count
  local rollouts=()
  [ "$ephemeral" -eq 0 ] || { echo unknown; return; }
  js=$(command -v node || command -v bun) || { echo unknown; return; }
  id=$(attempt_session)
  [ -n "$id" ] || { echo unknown; return; }
  mapfile -d '' rollouts < <(attempt_rollouts "$1")
  if count=$("$js" "$work/actions.cjs" "$id" "${rollouts[@]}" 2>/dev/null); then
    echo "$count"
  else
    echo unknown
  fi
}

# A Codex model can end a turn with no tool call and an answer saying it could not
# run or read anything, though every tool was offered; such an answer would read
# as a review that inspected nothing. refused.cjs strict|heuristic <id> <rollouts…>
# exits 0, printing the start of the answer, when the session and any sub-agent
# rollout hold no response_item ending in _call and no unparseable line, and, in
# heuristic mode, one sentence of the final answer mentions "tool access", or says
# "I could not" (or opens the answer with "Unable to"/"Cannot") execute, run, read,
# open, access, inspect, verify or use the shell/tools on a command, file, diff,
# repository, worktree, head or similar object, or says it could not do so in this
# session or for an unavailable shell/tool; the answer is not structured and
# answers a prompt with no inline diff (such a prompt is answerable without
# tools). --require-tools selects strict mode, for a caller whose prompt cannot be
# answered without reading something: there only a parsed tool call lets the answer
# stand, and a rollout that is missing, unreadable or holds an unparseable line
# withholds it at once (exit 14, no rerun). Every other run gets the heuristic,
# which lets the answer stand whenever it cannot read the rollout.
cat >"$work/refused.cjs" <<'JS'
const fs = require('fs');
const [mode, id, ...files] = process.argv.slice(2);
const CANNOT = "(?:not able to|unable to|can(?:no|['\u{2019}])?t|cannot|could(?:n['\u{2019}]t| not)|n['\u{2019}]t been able to)\\b";
const VERB = "[^.\\n]{0,40}?\\b(?:execut(?:e|ed|ing|ion)|run(?:ning)?|read(?:ing)?|open(?:ing)?|access(?:ing)?|inspect(?:ing|ion)?|verify(?:ing)?|use (?:the )?(?:shell|tools?))\\b";
const OBJECT = /\b(?:commands?|shell|diff|repo(?:sitory)?|worktree|checkout|files?|head|sha|tools?|workspace|source|tree|branch|PR|pull request)\b/iu;
const FIRST_PERSON = new RegExp("(?:^|[\\s(*\"'])I\\b[^.\\n]{0,15}?" + CANNOT + VERB, 'u');
const LEADING = new RegExp("^\\W*" + CANNOT + VERB, 'iu');
const ANY = new RegExp(CANNOT + VERB, 'iu');
const SESSION = /\b(?:this|the current) (?:session|turn|environment|context)\b/iu;
const TOOL_ACCESS = /\btool access\b|\bno (?:shell|tool) access\b/iu;
const UNAVAILABLE = /\b(?:shell|tool|command execution|filesystem)\b[^.\n]{0,40}\bunavailable\b/iu;
const refusing = (sentence, first) =>
  TOOL_ACCESS.test(sentence) ||
  ((FIRST_PERSON.test(sentence) || (first && LEADING.test(sentence))) && OBJECT.test(sentence)) ||
  ((SESSION.test(sentence) || UNAVAILABLE.test(sentence)) && ANY.test(sentence));
const DIFF = /^(?:diff --git |@@ -\d)/m;
let matched = 0;
let calls = 0;
let unparseable = 0;
let prompt = '';
let answer = '';
for (const file of files) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    process.stdout.write('unreadable\n');
    process.exit(0);
  }
  const lines = text.split('\n').filter((l) => l.trim()).map((l) => {
    try { return JSON.parse(l); } catch { return null; }
  });
  const meta = lines.find((e) => e?.type === 'session_meta');
  if (!meta || (meta.payload?.id !== id && meta.payload?.session_id !== id)) continue;
  matched++;
  const own = meta.payload?.id === id;
  for (const e of lines) {
    if (e === null) { unparseable++; continue; }
    const p = e.payload ?? {};
    if (e.type !== 'response_item') continue;
    if (typeof p.type === 'string' && /_call$/.test(p.type)) calls++;
    if (!own || p.type !== 'message') continue;
    const content = (Array.isArray(p.content) ? p.content : []).map((c) => (typeof c?.text === 'string' ? c.text : '')).join('');
    if (p.role === 'user') prompt = content;
    if (p.role === 'assistant') answer = content;
  }
}
// One line on stdout, exit 0: "stands", "refused<TAB>why", "missing" (no rollout of the session) or
// "unreadable". Anything else, including a non-zero exit, is a reader failure.
const say = (line) => { process.stdout.write(line + '\n'); process.exit(0); };
if (matched === 0) say('missing');
const said = answer.trim();
const excerpt = said.replace(/\s+/g, ' ').slice(0, 200);
if (calls > 0) say('stands');
if (mode === 'strict') {
  if (unparseable > 0) say('unreadable');
  say('refused\t' + (excerpt || '(no answer)'));
}
if (unparseable > 0 || DIFF.test(prompt) || /^[[{]/.test(said) || !said.split(/(?<=[.!?])\s+|\n+/).some((sentence, i) => refusing(sentence, i === 0))) say('stands');
say('refused\t' + excerpt);
JS
attempt_refused() {
  local js id mode=heuristic status
  local rollouts=()
  [ "$ephemeral" -eq 0 ] || return 10
  if [ "$require_tools" -eq 1 ]; then
    mode=strict
  elif [ "$structured" -eq 1 ]; then
    return 10
  fi
  js=$(command -v node || command -v bun) || { [ "$mode" = strict ] && echo "no node or bun to read the rollout" && return 2; return 10; }
  id=$(attempt_session)
  [ -n "$id" ] || { [ "$mode" = strict ] && echo "no session id in codex's output" && return 2; return 10; }
  mapfile -d '' rollouts < <(attempt_rollouts "$1")
  local out=""
  out=$("$js" "$work/refused.cjs" "$mode" "$id" "${rollouts[@]}" 2>/dev/null)
  status=$?
  if [ "$status" -eq 0 ]; then
    case $out in
      stands) return 10 ;;
      refused$'\t'*) printf '%s\n' "${out#refused$'\t'}"; return 0 ;;
    esac
  fi
  [ "$mode" = strict ] || return 10
  if [ "$status" -eq 0 ] && [ "$out" = missing ]; then
    echo "no rollout of this session"
  elif [ "$status" -eq 0 ] && [ "$out" = unreadable ]; then
    echo "its rollout could not be read"
  else
    echo "the rollout reader failed (exit $status)"
  fi
  return 2
}

if [ "$prompt_file" = - ]; then
  cat >"$work/prompt" || exit 1
  prompt_file="$work/prompt"
fi

fallback_home() {
  local current="$1" skip_exhausted="${2:-0}" need_store="${3:-0}" candidate n=1 unguarded=0 gap
  local candidates=() ring=() tried=("${@:4}") prior account
  if runner_keeps_marks; then
    mapfile -t candidates < <(ask_runner "$current")
  fi
  if [ "${#candidates[@]}" -eq 0 ]; then
    while [ -d "$HOME/.codex-fallback-$n" ]; do
      candidates+=("$HOME/.codex-fallback-$n")
      n=$((n + 1))
    done
    if ! host_runtime; then
      # No runner answers, so its order from here: the container's own home (a peer's
      # is its runtime home), then the fallbacks, and round again from the one in use.
      [ -d "$HOME/.codex-runtime" ] && ring=("$HOME/.codex-runtime") || ring=("$HOME/.codex")
      ring+=("${candidates[@]}")
      for n in "${!ring[@]}"; do
        [ "${ring[n]}" -ef "$current" ] && candidates=("${ring[@]:n+1}" "${ring[@]:0:n}")
      done
    fi
  fi
  candidates+=("$HOME/.codex-host-secondary" "$HOME/.codex-secondary")
  # The host's ~/.codex pairs with ~/.codex-host-secondary, so a session moved
  # there can come back.
  if [ "$current" -ef "$HOME/.codex-host-secondary" ] || [ "$current" -ef "$HOME/.codex-secondary" ]; then
    candidates+=("$HOME/.codex")
  fi
  # 2: a new session stays on the current home's store whenever another account shares it.
  if [ "$need_store" -eq 2 ]; then
    need_store=0
    for candidate in "${candidates[@]}"; do
      if [ ! "$candidate" -ef "$current" ] && [ -f "$candidate/auth.json" ] &&
        ! reserved_workgroup_home "$candidate" &&
        [ "$(account_of "$candidate")" != "$(account_of "$current")" ] &&
        [ "$(store_of "$candidate")" = "$(store_of "$current")" ]; then
        need_store=1
        break
      fi
    done
  fi
  for candidate in "${candidates[@]}"; do
    [ ! "$candidate" -ef "$current" ] && [ -f "$candidate/auth.json" ] || continue
    reserved_workgroup_home "$candidate" && continue
    account=$(account_of "$candidate")
    [ "$account" != "$(account_of "$current")" ] || continue
    for prior in "${tried[@]}"; do
      [ "$prior" != "$account" ] || continue 2
    done
    [ "$need_store" -eq 0 ] || [ "$(store_of "$candidate")" = "$(store_of "$current")" ] || continue
    if [ "$(store_of "$candidate")" = "$(store_of "$current")" ] && gap=$(shared_home_gap "$current" "$candidate"); then
      echo "codex-exec: $candidate shares $current's sessions/ but not its $gap, so it is not used: two codex processes could write one conversation" >&2
      unguarded=1
      continue
    fi
    [ "$skip_exhausted" -eq 1 ] && counts_limited "$candidate" && continue
    if ! same_guard_chain "$current" "$candidate"; then
      unguarded=1
      continue
    fi
    printf '%s\n' "$candidate"
    return 0
  done
  [ "$unguarded" -eq 1 ] && return 3
  return 1
}

finish() {
  cat "$work/out"
  echo "codex-exec: account=$1 exit=$2" >&2
  exit "$2"
}

# The homes that hold the current home's conversations: every account this script
# can name whose sessions/ is the current one's.
store_homes() {
  local n=1 home store seen="" homes=("$current" "$HOME/.codex" "$HOME/.codex-host-secondary")
  store=$(store_of "$current")
  while [ -d "$HOME/.codex-fallback-$n" ]; do
    homes+=("$HOME/.codex-fallback-$n")
    n=$((n + 1))
  done
  homes+=("$HOME/.codex-secondary")
  for home in "${homes[@]}"; do
    [ -d "$home" ] || continue
    reserved_workgroup_home "$home" && continue
    [ "$(store_of "$home")" = "$store" ] || continue
    case $'\n'"$seen" in *$'\n'"$(readlink -f "$home")"$'\n'*) continue ;; esac
    seen+="$(readlink -f "$home")"$'\n'
    printf '%s\n' "$home"
  done
}
# thread.cjs exists|born|cwd <thread-id> -- <homes…>: exits 4 when no rollout of
# the thread is in their sessions/ or archived_sessions/; born prints when its
# first rollout was created (epoch seconds); cwd prints the directory it was
# started in.
thread_js() {
  local js mode=$1 thread=$2 homes=()
  js=$(command -v node || command -v bun) || { echo "codex-exec: no node or bun on PATH to read the thread with" >&2; return 1; }
  mapfile -t homes < <(store_homes)
  [ -f "$work/thread.cjs" ] || cat >"$work/thread.cjs" <<'JS'
const fs = require('fs');
const path = require('path');
const [mode, thread, , ...homes] = process.argv.slice(2);
const name = new RegExp('^rollout-.+-' + thread + '\\.jsonl(\\.zst)?$');
const find = (dir, depth) => {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  return entries.flatMap((e) => {
    const full = path.join(dir, e.name);
    if (depth < 3) return e.isDirectory() ? find(full, depth + 1) : [];
    return e.isFile() && name.test(e.name) ? [full] : [];
  });
};
const rollouts = homes.flatMap((h) => [...find(path.join(h, 'sessions'), 0), ...find(path.join(h, 'archived_sessions'), 3)]);
if (rollouts.length === 0) process.exit(4);
if (mode === 'born') {
  const born = Math.min(...rollouts.map((f) => { const s = fs.statSync(f); return s.birthtimeMs || s.mtimeMs; }));
  console.log(Math.floor(born / 1000));
  process.exit(0);
}
if (mode === 'cwd') {
  const plain = rollouts.filter((f) => f.endsWith('.jsonl')).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  for (const f of plain) {
    try {
      const meta = JSON.parse(fs.readFileSync(f, 'utf8').split('\n', 1)[0]);
      if (meta.type === 'session_meta' && typeof meta.payload?.cwd === 'string') { console.log(meta.payload.cwd); process.exit(0); }
    } catch {}
  }
  process.exit(1);
}
JS
  "$js" "$work/thread.cjs" "$mode" "$thread" -- "${homes[@]}"
}
# codex holds a thread's writer lock (an flock on thread-writer-locks/<id>.lock)
# while a process has the thread open; /proc/locks names the lock by device and
# inode, and the process that took it. Prints those pids.
lock_holders() {
  local home lock dev inode seen=""
  [ -r /proc/locks ] || return 0
  while IFS= read -r home; do
    lock="$home/thread-writer-locks/$1.lock"
    read -r dev inode < <(stat -L -c '%d %i' "$lock" 2>/dev/null) || continue
    case " $seen " in *" $dev:$inode "*) continue ;; esac
    seen+=" $dev:$inode"
    dev=$(printf '%02x:%02x' $(((dev >> 8) & 0xfff)) $(((dev & 0xff) | ((dev >> 12) & 0xfff00))))
    sed -n -E "s/^[0-9]+: FLOCK +ADVISORY +WRITE +([0-9]+) +$dev:$inode .*/\1/p" /proc/locks
  done < <(store_homes)
}
writer_held() {
  [ -n "$(lock_holders "$1")" ]
}
refuse_writer_held() {
  echo "codex-exec: a codex still holds thread $1 open (its writer lock), so it stays where it is; close it first${2:-}" >&2
  exit 5
}
wait_released() {
  local thread=$1 timeout=${CODEX_MOVE_WAIT_SECONDS:-180} duration
  if ! [[ "$timeout" =~ ^[0-9]+$ ]] || ! [ "$timeout" -gt 0 ] 2>/dev/null; then
    echo "codex-exec: CODEX_MOVE_WAIT_SECONDS must be a positive integer" >&2
    exit 2
  fi
  writer_held "$thread" || exit 0
  duration="$timeout s"
  [ "$timeout" -ne 180 ] || duration="3 min"
  SECONDS=0
  echo "codex-move: waiting for Codex to release thread $thread (up to $duration)…" >&2
  while :; do
    sleep 1 || exit 1
    writer_held "$thread" || exit 0
    [ "$SECONDS" -lt "$timeout" ] || break
  done
  [ "$timeout" -ne 180 ] || duration="3 minutes"
  refuse_writer_held "$thread" "; still open after $duration: is a Codex window still showing it?"
}
# The home whose managed daemon holds the thread open.
daemon_home() {
  local home pid holders
  holders=" $(lock_holders "$1" | tr '\n' ' ') "
  while IFS= read -r home; do
    pid=$(sed -n -E 's/^\{"pid":([0-9]+).*/\1/p' "$home/app-server-daemon/daemon.pid" 2>/dev/null)
    [ -n "$pid" ] && case $holders in *" $pid "*) printf '%s\n' "$home"; return 0 ;; esac
  done < <(store_homes)
  return 1
}
# The home a thread last opened on, as this script or the shim chose it: a closed
# conversation names no account of its own.
thread_record() {
  printf '%s/threads/%s\n' "${XDG_STATE_HOME:-$HOME/.local/state}/codex-exec" "$1"
}
record_thread_home() {
  local file held
  # A thread another home's daemon has open stays there: codex will refuse this
  # open as a second writer.
  if [[ "$1" =~ ^[0-9a-f]{8}- ]] && held=$(daemon_home "$1") && [ ! "$held" -ef "$2" ]; then
    return 0
  fi
  file=$(thread_record "$1")
  mkdir -p "${file%/*}" 2>/dev/null && printf '%s\n' "$2" >"$file.$$" 2>/dev/null && mv -f "$file.$$" "$file"
  return 0
}
mark_with_message() {
  [ -n "$limit_message" ] && printf 'ERROR: %s\n' "$limit_message" >"$work/err"
  : >"$work/out"
  mark_exhausted "$1"
}

account_status() {
  local name home until chosen
  if [ ! -e "$choice_file" ]; then
    echo "chosen: none; codex runs on ~/.codex, and a new session starts off it while it is marked limited"
  elif chosen=$(cat "$choice_file" 2>/dev/null) && home=$(choice_home "$chosen"); then
    echo "chosen: $chosen ($home), since $(date -d "@$(stat -c %Y "$choice_file")" '+%F %R %Z')"
  else
    echo "chosen: $choice_file names neither primary nor secondary, so codex runs on ~/.codex"
  fi
  for name in primary secondary; do
    home=$HOME/.codex
    [ "$name" = primary ] || home=$HOME/.codex-host-secondary
    if [ ! -f "$home/auth.json" ]; then
      printf '%-9s %s: no auth.json\n' "$name" "$home"
    elif is_exhausted "$home"; then
      until=$(cat "$(mark_file "$home")")
      printf '%-9s %s: usage-limit mark until %s\n' "$name" "$home" "$(date -d "@$until" '+%F %R %Z')"
    else
      printf '%-9s %s: no usage-limit mark\n' "$name" "$home"
    fi
  done
  if [ -n "${CODEX_HOME:-}" ] && ! host_account "$CODEX_HOME"; then
    echo "CODEX_HOME=$CODEX_HOME is set in this shell and is not one of the host's accounts, so a codex exec run from it starts there"
  fi
}
use_account() {
  local home gap
  case $1 in
    status) account_status; return 0 ;;
    primary) home=$HOME/.codex ;;
    secondary) home=$HOME/.codex-host-secondary ;;
    *) echo "usage: codex-use primary | secondary | status" >&2; return 2 ;;
  esac
  if [ ! -f "$home/auth.json" ]; then
    echo "codex-use: $home has no auth.json; nothing was changed" >&2
    return 1
  fi
  if [ "$1" = secondary ]; then
    if [ "$(store_of "$home")" != "$(store_of "$HOME/.codex")" ]; then
      echo "codex-use: $home does not share ~/.codex's sessions/, so a session could not move between them; nothing was changed" >&2
      return 1
    fi
    if gap=$(shared_home_gap "$HOME/.codex" "$home"); then
      echo "codex-use: $home shares ~/.codex's sessions/ but not its $gap, so two codex processes could write one conversation; nothing was changed" >&2
      return 1
    fi
    if ! same_guard_chain "$HOME/.codex" "$home"; then
      echo "codex-use: codex is not confirmed to run every hook under $home that it runs under ~/.codex; nothing was changed" >&2
      return 3
    fi
  fi
  mkdir -p "${choice_file%/*}" && printf '%s\n' "$1" >"$choice_file.$$" && mv -fT "$choice_file.$$" "$choice_file" || {
    echo "codex-use: could not write $choice_file" >&2
    return 1
  }
  echo "codex-use: codex exec runs and new Codex sessions start on $1 ($home). A running session keeps its account; it reopens on $1 at its next codex resume."
  account_status
}

if [ -n "$use_account" ]; then
  use_account "$use_account"
  exit $?
fi

if [ -n "$mark_home" ]; then
  mark_with_message "$mark_home"
  exit 0
fi

if [ "$is_limited_only" -eq 1 ]; then
  is_exhausted "$current"
  exit $?
fi

if [ -n "$move_thread$wait_thread$locate_thread" ]; then
  thread="$move_thread$wait_thread$locate_thread"
  if [[ ! "$thread" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]]; then
    echo "codex-exec: a thread id is a UUID, not '$thread'" >&2
    exit 2
  fi
  thread_js exists "$thread"
  case $? in
    0) ;;
    4) echo "codex-exec: no sessions/ sharing $current's holds a rollout of thread $thread" >&2; exit 4 ;;
    *) exit 1 ;;
  esac
  if [ -n "$wait_thread" ]; then
    wait_released "$thread"
  fi
  if [ -n "$locate_thread" ]; then
    daemon_home "$thread" && exit 0
    echo "codex-exec: no Codex daemon sharing $current's sessions/ has thread $thread open" >&2
    exit 7
  fi
  if writer_held "$thread"; then
    refuse_writer_held "$thread"
  fi
  # A closed thread names no account. Without CODEX_HOME it ran where it last
  # opened through this script or the shim; with no such record, on ~/.codex while
  # that account is unmarked, since a new session starts there.
  if [ -z "${CODEX_HOME:-}" ]; then
    recorded=$(cat "$(thread_record "$thread")" 2>/dev/null) || recorded=""
    if [ -n "$recorded" ] && [ -d "$recorded" ] && [ "$(store_of "$recorded")" = "$(store_of "$current")" ]; then
      current=$recorded
    elif is_exhausted "$current" || ! born=$(thread_js born "$thread") ||
      { away=$(stat -c %Y "$(thread_record x)" 2>/dev/null) && [ "$away" -ge "$born" ]; } ||
      { host_runtime && [ -e "$choice_file" ] && { [ "$(cat "$choice_file" 2>/dev/null)" != primary ] || [ "$(stat -c %Y "$choice_file")" -ge "$born" ]; }; }; then
      echo "codex-exec: no record says where thread $thread last opened, and a new session may have started on another account since it began; set CODEX_HOME to the home it hit its limit on" >&2
      exit 2
    fi
  fi
  # Hooks codex dispatches depend on the session's directory (a project's own
  # hooks), so the check runs where the thread was started.
  if thread_cwd=$(thread_js cwd "$thread") && [ -d "$thread_cwd" ]; then
    cd "$thread_cwd" || exit 1
  fi
  mark_with_message "$current"
  next=$(fallback_home "$current" 1 1)
  case $? in
    0) ;;
    3) echo "codex-exec: no account sharing $current's sessions/ is confirmed to dispatch every hook $current does, so thread $move_thread stays there" >&2; exit 3 ;;
    *) echo "codex-exec: no account other than $current shares its sessions/ with an auth.json and no usage-limit mark, so thread $move_thread stays there" >&2; exit 1 ;;
  esac
  printf '%s\n' "$next"
  exit 0
fi

if [ -n "$record_thread" ]; then
  [[ "$record_thread" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || exit 2
  record_thread_home "$record_thread" "$(cd "$current" 2>/dev/null && pwd -P || echo "$current")"
  exit 0
fi

if [ "$check_fallback_only" -eq 1 ]; then
  fallback_home "$current"
  exit $?
fi

if [ "$start_home_only" -eq 1 ]; then
  if [ -n "$for_thread" ]; then
    [[ "$for_thread" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || { echo "codex-exec: --for-thread needs a thread id" >&2; exit 2; }
    # A resume runs in the thread's saved directory, so its project hooks are
    # the ones to check.
    if thread_cwd=$(thread_js cwd "$for_thread" 2>/dev/null) && [ -d "$thread_cwd" ]; then
      cd "$thread_cwd" || exit 1
    else
      # Its hooks cannot be judged where it will run, so it stays.
      if follows_choice && home=$(choice_home) && [ ! "$home" -ef "$current" ]; then
        echo "codex-exec: CHOSEN ACCOUNT NOT USED: the saved directory of thread $for_thread cannot be read to check its hooks; it stays on $current" >&2
      fi
      record_thread_home "$for_thread" "$(cd "$current" 2>/dev/null && pwd -P || echo "$current")"
      printf '%s\n' "$current"
      exit 0
    fi
  fi
  if follows_choice && chosen=$(chosen_start "$current"); then
    start=$chosen
    if counts_limited "$chosen" &&
      next=$(fallback_home "$chosen" 1 $((same_store == 1 ? 1 : 2))); then
      start=$next
    fi
  elif is_exhausted "$current" && next=$(fallback_home "$current" 1 $((same_store == 1 ? 1 : 2))); then
    start=$next
  else
    start=$current
  fi
  if [ -n "$for_thread" ]; then
    record_thread_home "$for_thread" "$(cd "$start" 2>/dev/null && pwd -P || echo "$start")"
  elif [ "$same_store" -eq 1 ] && [ ! "$start" -ef "$current" ]; then
    # A new session away from ~/.codex has no id yet; --move-thread asks for
    # CODEX_HOME for any unrecorded thread begun before this.
    record_thread_home x "$start"
  fi
  printf '%s\n' "$start"
  exit 0
fi

if follows_choice && chosen=$(chosen_start "$current" 0); then
  current=$chosen
elif ! host_runtime && counts_limited "$current" && next=$(fallback_home "$current" 1); then
  current=$next
fi
drop_logins
tried=()
refusals=0
refused_why="it said it could not use them"
[ "$require_tools" -eq 0 ] || refused_why="--require-tools"
while :; do
  : >"$work/start" || exit 1
  tried+=("$(account_of "$current")")
  attempt "$current" "$@"
  rc=$?
  # attempt_refused: 0 refused, 10 the answer stands, 2 (or anything unexpected) unconfirmed.
  verdict=10
  [ "$rc" -eq 0 ] && { refused=$(attempt_refused "$current"); verdict=$?; }
  case $verdict in
    0 | 10) ;;
    *) [ "$require_tools" -eq 1 ] || verdict=10 ;;
  esac
  if [ "$verdict" -ne 10 ]; then
    # Emptied at once: a rerun that then fails or is killed must not leave the refused answer behind.
    for out_file in "${last_message_files[@]}"; do
      : >"$out_file" 2>/dev/null
    done
    if [ "$verdict" -ne 0 ]; then
      [ -n "${refused:-}" ] || refused="the rollout reader failed (status $verdict)"
      echo "codex-exec: --require-tools could not confirm a tool call in $current's run ($refused); its answer is withheld" >&2
      echo "codex-exec: account=$current exit=14" >&2
      exit 14
    fi
    if [ "$refusals" -lt 2 ]; then
      refusals=$((refusals + 1))
      echo "codex-exec: $current answered without a single tool call ($refused_why: \"$refused\"); rerunning in a fresh session on the same account ($refusals of 2)" >&2
      continue
    fi
    echo "codex-exec: $current answered three times without a single tool call ($refused_why: \"$refused\"); its answer is withheld. Rerun later or use a non-Codex frontier reviewer" >&2
    echo "codex-exec: account=$current exit=14" >&2
    exit 14
  fi
  if [ "$rc" -eq 0 ] || ! account_refused; then
    finish "$current" "$rc"
  fi
  mark_exhausted "$current"
  hit="hit its Codex usage limit"
  [ "$refused_for" != auth_invalidated ] || hit="had its Codex login refused"
  actions=$(attempt_actions "$current")
  if [ "$actions" != 0 ]; then
    if [ "$actions" = unknown ]; then
      actions="an unknown number of actions (no rollout of this session could be read; an --ephemeral run leaves none)"
    else
      actions="$actions action(s)"
    fi
    if [ "${#tried[@]}" -eq 1 ]; then
      replay_status="nothing was rerun"
    else
      replay_status="no further attempt was made"
    fi
    echo "codex-exec: $current $hit mid-run after $actions; $replay_status, so no command, edit or tool call repeats on another account. Resume or redo the task by hand" >&2
    finish "$current" 13
  fi
  next=$(fallback_home "$current" 1 0 "${tried[@]}")
  case $? in
    0) ;;
    3)
      echo "codex-exec: $current $hit; no fallback account here is confirmed to dispatch every hook $current does, so none is used; use a non-Codex frontier reviewer" >&2
      finish "$current" 13 ;;
    *)
      echo "codex-exec: $current $hit and no eligible fallback account is available; use a non-Codex frontier reviewer" >&2
      finish "$current" 13 ;;
  esac
  echo "codex-exec: $current $hit; rerunning with CODEX_HOME=$next" >&2
  current=$next
done
