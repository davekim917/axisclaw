# Sourced, never run: the Anderton claim checks shared by scripts/deploy.sh and
# codex-review.sh merge. It lives beside codex-review.sh because the gate runs
# from an extraction of this directory and from an agent container's skill mount,
# neither of which holds the rest of the checkout.
#
# An Anderton holds a claim record in ~/.claude/anderton/: the repository
# Anderton's has a null scope, a project or workgroup Anderton's names its scope.
# The calling process holds a claim for a checkout when a claim for that
# checkout's real path names its Claude session id, a pid that is one of its
# ancestors, for a Codex session its thread and Codex home, or for an agy
# session the id of the agy process above it, in the claim file keyed by that
# path (and scope).
# The directory is fixed to $HOME, whatever CLAUDE_CONFIG_DIR says, so a copy of
# a claim saved elsewhere grants nothing.
#
# Under one Unix user this is a guard against mistakes, not against a process
# set on getting around it: any process can write a claim record.

# Whether pid $1 is this shell or one of its ancestors.
is_ancestor() {
  local p=$$
  while [[ "$p" =~ ^[0-9]+$ ]] && [ "$p" -gt 1 ]; do
    [ "$p" = "$1" ] && return 0
    p="$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ')"
  done
  return 1
}

# The jq test of a claim's scope: null for the repository Anderton's, which
# mode "any" widens to any project or workgroup scope.
ANDERTON_SCOPE_OK='def scope_ok($mode): .scope == null or ($mode == "any" and (.scope | type) == "string"
  and .scope != "" and (.scope | test("[\\n\\r]") | not));'

# The agy session id agent-anderton gives the agy process $1 whose
# /proc/<pid>/stat line is $2: agy-<pid>- and the first 12 hex digits of the
# sha256 of its start time (field 22). agent-anderton's agy_session_env makes
# it the same way, and its claim.sh records it as the claim's sessionId.
anderton_agy_stat_id() {
  local start
  start="$(printf '%s\n' "${2##*) }" | awk '{ print $20 }')"
  [[ "$start" =~ ^[0-9]+$ ]] || return 1
  printf 'agy-%s-%s\n' "$1" "$(printf '%s' "$start" | sha256sum | cut -c1-12)"
}

# The nearest agy process above this shell, as "<pid> <start> <session id>",
# unless a Claude Code or Codex process is nearer, which makes the shell that
# session's. Only the process tree says who an agy caller is, never an env var.
anderton_agy_caller() {
  local p=$$ comm stat id
  while [[ "$p" =~ ^[0-9]+$ ]] && [ "$p" -gt 1 ]; do
    [ "$p" != "${CLAUDE_PID:-}" ] || return 1
    comm="$(ps -o comm= -p "$p" 2>/dev/null)" || return 1
    case "${comm##*/}" in
      agy) break ;;
      claude | codex) return 1 ;;
    esac
    p="$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ')"
  done
  [[ "$p" =~ ^[0-9]+$ ]] && [ "$p" -gt 1 ] || return 1
  stat="$(cat "/proc/$p/stat" 2>/dev/null)" || return 1
  id="$(anderton_agy_stat_id "$p" "$stat")" || return 1
  printf '%s %s %s\n' "$p" "$(printf '%s\n' "${stat##*) }" | awk '{ print $20 }')" "$id"
}

# Set when the last check refused an agy caller although a claim on the
# checkout names that same agy process (pid and start) under another session
# id: the derived id, for the refusal to name.
ANDERTON_AGY_ID_MISMATCH=""

# Whether the calling process holds an Anderton claim for checkout $1: with $2
# "repository" only the repository Anderton's, with "any" one of any scope.
# A caller with an agent session of its own (agy, then Claude, then Codex)
# matches only a claim naming that session, so a worker started under an
# Anderton does not inherit its claim; only a caller with none matches a
# claimed pid among its ancestors.
anderton_claim_held() {
  local mode="$2" root claim line croot cpid how provider="" sid="" codex_home="" agy agy_pid="" agy_start=""
  local scope key
  ANDERTON_AGY_ID_MISMATCH=""
  root="$(realpath -e "$1" 2>/dev/null)" || return 1
  if agy="$(anderton_agy_caller)"; then
    provider=agy
    read -r agy_pid agy_start sid <<< "$agy"
  elif [ -n "${CLAUDE_CODE_SESSION_ID:-}" ]; then
    provider=claude sid="$CLAUDE_CODE_SESSION_ID"
  elif [ -z "${CLAUDE_PID:-}" ] && [ -n "${CODEX_THREAD_ID:-}" ]; then
    codex_home="$(cd -- "${CODEX_HOME:-$HOME/.codex}" 2>/dev/null && pwd -P)" || return 1
    provider=codex sid="$CODEX_THREAD_ID"
  fi
  for claim in "$HOME"/.claude/anderton/*.json; do
    [ -f "$claim" ] || continue
    if [ "$provider" = codex ] || [ "$provider" = agy ]; then
      # A Codex or agy claim counts only under the file name claim.sh keys it
      # by: the checkout's path, plus its scope for a scoped one.
      if scope="$(jq -ej --arg root "$root" --arg provider "$provider" --arg sid "$sid" --arg home "$codex_home" \
        --arg mode "$mode" "$ANDERTON_SCOPE_OK"'
        select(type == "object" and .provider == $provider and .root == $root and has("scope") and scope_ok($mode)
          and .sessionId == $sid and (.provider != "codex" or .codexHome == $home))
        | .scope // ""' "$claim" 2>/dev/null)"; then
        if [ -z "$scope" ]; then
          key="$(printf '%s' "$root" | git hash-object --stdin)"
        else
          key="$(printf '%s\nscope=%s' "$root" "$scope" | git hash-object --stdin)"
        fi
        [ "${claim##*/}" = "$key.json" ] && return 0
      fi
      if [ "$provider" = agy ] && jq -e --arg root "$root" --arg pid "$agy_pid" --arg start "$agy_start" \
        --arg sid "$sid" --arg mode "$mode" "$ANDERTON_SCOPE_OK"'
        type == "object" and .provider == "agy" and .root == $root and has("scope") and scope_ok($mode)
          and (.agyPid | tostring) == $pid and (.agyStart | tostring) == $start and .sessionId != $sid
        ' "$claim" >/dev/null 2>&1; then
        ANDERTON_AGY_ID_MISMATCH="$sid"
      fi
      continue
    fi
    line="$(jq -r --arg sid "$sid" --arg mode "$mode" "$ANDERTON_SCOPE_OK"'select(type == "object"
        and scope_ok($mode)
        and (.root | type) == "string" and (.root | test("[\\n\\r]") | not)
        and (.pid | type) == "number" and .pid == (.pid | floor) and .pid > 1
        and ((.sessionId // "") | type) == "string" and ((.sessionId // "") | test("^[A-Za-z0-9-]*\\z")))
      | "\(.pid) \(if (.sessionId // "") != "" and .sessionId == $sid then "session" else "pid" end)"' "$claim" 2>/dev/null)" || continue
    [ -n "$line" ] || continue
    read -r cpid how <<< "$line"
    croot="$(jq -j '.root' "$claim" 2>/dev/null)" || continue
    [ "$(realpath "$croot" 2>/dev/null)" = "$root" ] || continue
    [ "$how" = "session" ] && return 0
    [ -z "$provider" ] && is_ancestor "$cpid" && return 0
  done
  return 1
}

# Whether the caller holds the repository Anderton's claim for checkout $1.
anderton_holds_repository_claim() { anderton_claim_held "$1" repository; }

# Whether the caller holds any Anderton claim for checkout $1: the repository
# Anderton's, or a project or workgroup Anderton's.
anderton_holds_any_claim() { anderton_claim_held "$1" any; }
