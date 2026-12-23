#!/usr/bin/env bash
# Sourced by codex-exec.sh, and by the heavy-run line (src/heavy-line/line.ts) in the first process of each run it
# admits.
#
# memory_scope_enter <label> <variable> <default> moves the calling shell into a new transient systemd user scope,
# <label>-<pid>-<random>.scope, under MemoryMax set by the environment variable <variable>, else <default>. It does this before the caller starts or execs the work, so
# the work and every process it starts are inside from the first one on.
# - The limit is an absolute size only: bytes, K, M, G or T, at most 15 digits and below 2^63 bytes. A note about any
#   other value names the variable, never the value, which could otherwise forge lines in a log a caller parses.
# - OOMPolicy=stop ends the whole scope when the kernel kills any process in it, so a runaway's children die with it.
# - Once the shell is in the scope, it raises its own oom_score_adj to 1000, and everything it starts inherits that (an
#   unprivileged process may raise its own). When a limit above the scope fires first, such as the user slice's, the
#   kernel then picks the work before an interactive session. A scope cannot carry OOMScoreAdjust= itself.
# - The scope is described by <label>, and the D-Bus calls carry no part of the work's command line.
#
# It returns 0 and leaves the shell as it was, so the caller runs the work exactly once, unscoped, when:
# - the limit is "infinity";
# - the shell's cgroup is not inside /user.slice/user-<uid>.slice (CI runners, system services, containers);
# - a cgroup between the shell's own and that slice, the shell's own included, already has a memory.max: a test run
#   a Codex run starts stays under the Codex run's limit;
# - there is no user manager to ask: XDG_RUNTIME_DIR is unset or busctl is missing;
# - the scope cannot be had: a limit it cannot read, no timeout command, or systemd refusing the scope or not moving
#   the shell into it within MEMORY_SCOPE_TIMEOUT seconds (default 10). Each of these prints one stderr line, and a
#   closed stderr does not stop the caller.
# With MEMORY_SCOPE_REQUIRED=1 (the heavy-run line) it never runs the work unscoped and unlimited. It returns 1, after
# one stderr line, unless the work gets a scope of its own with that MemoryMax and oom_score_adj 1000, or stays under a
# memory limit it already has, at oom_score_adj 1000:
# - a limit above the tightest one the shell already runs under (the smallest memory.max on its cgroup or any above
#   it) returns 1, before anything else;
# - inside the user slice, it gets its own scope;
# - outside the user slice (a container, a service), it stays under the limits it runs under, and returns 1 when
#   there is none;
# - every case the list above runs unscoped (no user manager, an unreadable cgroup, limit or setting, systemd failing)
#   returns 1, and so does an oom_score_adj it cannot raise.
#
# MEMORY_SCOPE_CPU_WEIGHT, when set to an integer from 1 to 10000, also gives the scope that CPUWeight, so the work
# yields the CPU to its sibling cgroups (the interactive sessions) when they contend for it. MEMORY_SCOPE_TASKS_MAX,
# an integer from 1 to 9999999, caps the processes and threads in the scope (TasksMax), so a fork loop stops there.
#
# It leaves the directory of that new scope's cgroup in memory_scope_dir, which is empty whenever the work gets no scope
# of its own. memory_scope_end <dir> ends every process in such a scope: SIGTERM, which a heavy-run launcher
# among them passes on to the run it holds in another scope, then SIGKILL for whatever is left 5 seconds later. An empty <dir> does
# nothing, so work that runs inside a caller's scope never ends the caller's.
#
# MEMORY_SCOPE_ROOT prefixes its /proc/self and /sys/fs/cgroup paths, for tests.

memory_scope_note() {
  echo "memory-scope: $*" >&2 || true
}

# memory_scope_fail <label> <reason>: the scope cannot be had. Returns 1 under MEMORY_SCOPE_REQUIRED=1, else 0 so the
# work runs without a limit; either way after one stderr line.
memory_scope_fail() {
  if [ "${MEMORY_SCOPE_REQUIRED:-}" = 1 ]; then
    memory_scope_note "cannot run $1 in a scope of its own, because $2"
    return 1
  fi
  memory_scope_note "running $1 without a memory limit, because $2"
}

# memory_scope_skip <label> <reason>: nothing here to ask for a scope. Silent, and 0, unless MEMORY_SCOPE_REQUIRED=1.
memory_scope_skip() {
  [ "${MEMORY_SCOPE_REQUIRED:-}" = 1 ] || return 0
  memory_scope_fail "$1" "$2"
}

# memory_scope_tightest <root> <cgroup>: "<bytes> <cgroup>" for the smallest memory.max set on <cgroup> or any cgroup
# above it; nothing when none is set.
memory_scope_tightest() {
  local dir=$2 max least='' at=''
  while :; do
    max=
    read -r max 2>/dev/null <"$1/sys/fs/cgroup$dir/memory.max" || true
    if [[ $max =~ ^[0-9]+$ ]] && { [ -z "$least" ] || ((max < least)); }; then
      least=$max
      at=${dir:-/}
    fi
    case "$dir" in "" | /) break ;; esac
    dir=${dir%/*}
  done
  [ -z "$least" ] || echo "$least $at"
}

# memory_scope_in <root> <unit>: whether the shell's cgroup is <unit>.
memory_scope_in() {
  local self=
  read -r self 2>/dev/null <"$1/proc/self/cgroup" || true
  case "$self" in */"$2") return 0 ;; esac
  return 1
}

# memory_scope_adj <root> <label> <where>: raises the shell's oom_score_adj to 1000. Under MEMORY_SCOPE_REQUIRED=1 it
# returns 1 when it cannot.
memory_scope_adj() {
  { printf 1000 >"$1/proc/self/oom_score_adj"; } 2>/dev/null && return 0
  if [ "${MEMORY_SCOPE_REQUIRED:-}" = 1 ]; then
    memory_scope_note "cannot run $2 at oom_score_adj 1000, because it could not be raised"
    return 1
  fi
  memory_scope_note "$2 runs in $3, but its oom_score_adj could not be raised"
}

memory_scope_enter() {
  local label="$1" var="$2" limit="${!2:-$3}" root="${MEMORY_SCOPE_ROOT:-}" wait_s="${MEMORY_SCOPE_TIMEOUT:-10}"
  local slice="/user.slice/user-$UID.slice" pid=$BASHPID self dir max unit reply='' path job tries bytes='' inside=''
  local least='' at=''
  local sd=(org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager) prop=()
  local required="${MEMORY_SCOPE_REQUIRED:-}"
  memory_scope_dir=
  if [ "$limit" = infinity ]; then
    [ "$required" = 1 ] || return 0
    memory_scope_fail "$label" "$var is infinity, and the work needs a limit"
    return
  fi
  if [[ $limit =~ ^([1-9][0-9]{0,14})([KMGT]?)$ ]]; then
    case ${BASH_REMATCH[2]} in K) max=1024 ;; M) max=$((1024 ** 2)) ;; G) max=$((1024 ** 3)) ;; T) max=$((1024 ** 4)) ;; *) max=1 ;; esac
    if ((BASH_REMATCH[1] <= 0x7fffffffffffffff / max)); then
      bytes=$((BASH_REMATCH[1] * max))
      prop=(MemoryMax t "$bytes")
    fi
  fi
  if ! read -r self 2>/dev/null <"$root/proc/self/cgroup"; then
    memory_scope_skip "$label" "its cgroup could not be read"
    return
  fi
  self=${self#0::}
  case "$self" in "$slice"/*) inside=1 ;; esac
  if [ "$required" != 1 ]; then
    [ -n "$inside" ] || return 0
    dir=$self
    while [ "$dir" != "$slice" ]; do
      max=
      read -r max 2>/dev/null <"$root/sys/fs/cgroup$dir/memory.max" || true
      [ -z "$max" ] || [ "$max" = max ] || return 0
      dir=${dir%/*}
    done
  else
    if [ -z "$bytes" ]; then
      memory_scope_fail "$label" "$var is not an absolute size (bytes, K, M, G or T, below 2^63 bytes)"
      return
    fi
    read -r least at <<<"$(memory_scope_tightest "$root" "$self")"
    if [ -n "$least" ] && ((bytes > least)); then
      memory_scope_fail "$label" "$var ($((bytes / 1048576)) MiB) is above the $((least / 1048576)) MiB memory limit of $at, which it runs under"
      return
    fi
    if [ -z "$inside" ]; then
      if [ -z "$least" ]; then
        memory_scope_fail "$label" "it runs outside the user slice with no memory limit above it"
      else
        memory_scope_adj "$root" "$label" "$self"
      fi
      return
    fi
  fi
  if [ -z "${XDG_RUNTIME_DIR:-}" ] || ! command -v busctl >/dev/null 2>&1; then
    memory_scope_skip "$label" "there is no user manager to ask (XDG_RUNTIME_DIR is unset or busctl is missing)"
    return
  fi
  if [ -n "${MEMORY_SCOPE_CPU_WEIGHT:-}" ] && [ "${#prop[@]}" -gt 0 ]; then
    if [[ $MEMORY_SCOPE_CPU_WEIGHT =~ ^[1-9][0-9]{0,4}$ ]] && ((MEMORY_SCOPE_CPU_WEIGHT <= 10000)); then
      prop+=(CPUWeight t "$MEMORY_SCOPE_CPU_WEIGHT")
    elif [ "$required" = 1 ]; then
      memory_scope_fail "$label" "MEMORY_SCOPE_CPU_WEIGHT is not an integer from 1 to 10000"
      return
    else
      memory_scope_note "running $label without a CPU weight, because MEMORY_SCOPE_CPU_WEIGHT is not an integer from 1 to 10000"
    fi
  fi
  if [ -n "${MEMORY_SCOPE_TASKS_MAX:-}" ] && [ "${#prop[@]}" -gt 0 ]; then
    if [[ $MEMORY_SCOPE_TASKS_MAX =~ ^[1-9][0-9]{0,6}$ ]]; then
      prop+=(TasksMax t "$MEMORY_SCOPE_TASKS_MAX")
    elif [ "$required" = 1 ]; then
      memory_scope_fail "$label" "MEMORY_SCOPE_TASKS_MAX is not an integer from 1 to 9999999"
      return
    else
      memory_scope_note "running $label without a task cap, because MEMORY_SCOPE_TASKS_MAX is not an integer from 1 to 9999999"
    fi
  fi
  if [ "${#prop[@]}" -eq 0 ]; then
    memory_scope_fail "$label" "$var is not an absolute size (bytes, K, M, G or T, below 2^63 bytes)"
    return
  fi
  if ! command -v timeout >/dev/null 2>&1; then
    memory_scope_fail "$label" "timeout is not on PATH to bound the calls to systemd"
    return
  fi
  unit="$label-$pid-$RANDOM.scope"
  if reply=$(timeout "$wait_s" busctl --user call "${sd[@]}" StartTransientUnit 'ssa(sv)a(sa(sv))' "$unit" fail \
    $((4 + ${#prop[@]} / 3)) PIDs au 1 "$pid" "${prop[@]}" OOMPolicy s stop Description s "$label" CollectMode s inactive-or-failed 0 2>&1); then
    reply=
    for ((tries = wait_s * 20; tries > 0; tries--)); do
      memory_scope_in "$root" "$unit" && break
      sleep 0.05
    done
  fi
  if ! memory_scope_in "$root" "$unit"; then
    # A start systemd queued but has not run would move the shell after the work starts, splitting it across cgroups.
    # Cancel that job. Stopping the unit instead would kill the shell if the job ran first; a job that did run has
    # moved the shell, which the check below sees.
    if path=$(timeout "$wait_s" busctl --user call "${sd[@]}" GetUnit s "$unit" 2>/dev/null); then
      path=${path#o \"}
      path=${path%\"}
      if job=$(timeout "$wait_s" busctl --user get-property org.freedesktop.systemd1 "$path" org.freedesktop.systemd1.Unit Job 2>/dev/null); then
        read -r _ job _ <<<"$job" || true
        [ "$job" = 0 ] || timeout "$wait_s" busctl --user call "${sd[@]}" CancelJob u "$job" >/dev/null 2>&1 || true
      fi
    fi
  fi
  if memory_scope_in "$root" "$unit"; then
    read -r self <"$root/proc/self/cgroup"
    memory_scope_dir="$root/sys/fs/cgroup${self#0::}"
    memory_scope_adj "$root" "$label" "$unit"
    return
  fi
  memory_scope_fail "$label" "systemd did not move it into $unit within ${wait_s} s${reply:+: $reply}"
}

# memory_scope_signal <dir> <signal>: signals every process in the cgroup; 1 when it holds none.
memory_scope_signal() {
  local pids
  mapfile -t pids < <(grep '^[1-9]' "$1/cgroup.procs" 2>/dev/null)
  [ "${#pids[@]}" -gt 0 ] && kill -s "$2" "${pids[@]}" 2>/dev/null
}

memory_scope_end() {
  local tries until=$((SECONDS + 5))
  [ -n "$1" ] || return 0
  memory_scope_signal "$1" TERM &&
    while [ "$SECONDS" -lt "$until" ]; do
      sleep 0.05
      memory_scope_signal "$1" 0 || break
    done
  # Always, since a process can have forked and exited between the last two looks. The write fails once the cgroup is gone.
  { echo 1 >"$1/cgroup.kill"; } 2>/dev/null || true
  for ((tries = 0; tries < 40; tries++)); do
    memory_scope_signal "$1" 0 || return 0
    sleep 0.05
  done
  memory_scope_note "processes in ${1##*/} did not stop"
}
