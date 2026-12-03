#!/usr/bin/env bash
# Sourced by codex-exec.sh and scripts/test-safe.sh.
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
# - there is no user manager to ask: XDG_RUNTIME_DIR is unset or busctl is missing;
# - the shell's cgroup is not inside /user.slice/user-<uid>.slice (CI runners, system services, containers);
# - a cgroup between the shell's own and that slice, the shell's own included, already has a memory.max: a test run
#   a Codex run starts stays under the Codex run's limit;
# - the scope cannot be had: a limit it cannot read, no timeout command, or systemd refusing the scope or not moving
#   the shell into it within MEMORY_SCOPE_TIMEOUT seconds (default 10). Each of these prints one stderr line, and a
#   closed stderr does not stop the caller.
#
# MEMORY_SCOPE_ROOT prefixes its /proc/self and /sys/fs/cgroup paths, for tests.

memory_scope_note() {
  echo "memory-scope: $*" >&2 || true
}

# memory_scope_in <root> <unit>: whether the shell's cgroup is <unit>.
memory_scope_in() {
  local self=
  read -r self 2>/dev/null <"$1/proc/self/cgroup" || true
  case "$self" in */"$2") return 0 ;; esac
  return 1
}

memory_scope_enter() {
  local label="$1" var="$2" limit="${!2:-$3}" root="${MEMORY_SCOPE_ROOT:-}" wait_s="${MEMORY_SCOPE_TIMEOUT:-10}"
  local slice="/user.slice/user-$UID.slice" pid=$BASHPID self dir max unit reply='' path job tries
  local sd=(org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager) prop=()
  [ "$limit" != infinity ] || return 0
  [ -n "${XDG_RUNTIME_DIR:-}" ] && command -v busctl >/dev/null 2>&1 || return 0
  read -r self 2>/dev/null <"$root/proc/self/cgroup" || return 0
  self=${self#0::}
  case "$self" in "$slice"/*) ;; *) return 0 ;; esac
  dir=$self
  while [ "$dir" != "$slice" ]; do
    max=
    read -r max 2>/dev/null <"$root/sys/fs/cgroup$dir/memory.max" || true
    [ -z "$max" ] || [ "$max" = max ] || return 0
    dir=${dir%/*}
  done

  if [[ $limit =~ ^([1-9][0-9]{0,14})([KMGT]?)$ ]]; then
    case ${BASH_REMATCH[2]} in K) max=1024 ;; M) max=$((1024 ** 2)) ;; G) max=$((1024 ** 3)) ;; T) max=$((1024 ** 4)) ;; *) max=1 ;; esac
    if ((BASH_REMATCH[1] <= 0x7fffffffffffffff / max)); then prop=(MemoryMax t $((BASH_REMATCH[1] * max))); fi
  fi
  if [ "${#prop[@]}" -eq 0 ]; then
    memory_scope_note "running $label without a memory limit, because $var is not an absolute size (bytes, K, M, G or T, below 2^63 bytes)"
    return 0
  fi
  if ! command -v timeout >/dev/null 2>&1; then
    memory_scope_note "running $label without a memory limit, because timeout is not on PATH to bound the calls to systemd"
    return 0
  fi

  unit="$label-$pid-$RANDOM.scope"
  if reply=$(timeout "$wait_s" busctl --user call "${sd[@]}" StartTransientUnit 'ssa(sv)a(sa(sv))' "$unit" fail \
    5 PIDs au 1 "$pid" "${prop[@]}" OOMPolicy s stop Description s "$label" CollectMode s inactive-or-failed 0 2>&1); then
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
    { printf 1000 >"$root/proc/self/oom_score_adj"; } 2>/dev/null ||
      memory_scope_note "$label runs in $unit, but its oom_score_adj could not be raised"
    return 0
  fi
  memory_scope_note "running $label without a memory limit, because systemd did not move it into $unit within ${wait_s} s${reply:+: $reply}"
}
