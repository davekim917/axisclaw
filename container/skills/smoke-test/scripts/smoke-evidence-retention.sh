#!/usr/bin/env bash
# Prunes evidence from quiet runs under a smoke-test run root.
#
# A child of the root is a run only when run-record.md or completion-contract.json
# is at its top; anything else is left alone. A run is eligible only when no file in
# its tree was written for SMOKE_RETENTION_MEDIA_DAYS. A run root is shared by gates
# and installs whose state this script may not be able to see, so quiet is the main
# protection; the sources below come on top of it.
#
# An eligible run loses its media, by extension. With
# SMOKE_RETENTION_MAX_FILE_BYTES set it also loses larger files of any type that sit
# at least two directories below the run and are not the record (RECORD_EXPR). The
# record goes only when SMOKE_RETENTION_RECORD_DAYS is set, with the whole run.
#
# A protected run is skipped entirely:
#   1. Any run id live as activeRunId in a pr-*, task-* or develop state file.
#      Deliberately NOT liveness-checked: staleness is the gate's own concern.
#   2. Any run id in a published verdict, a hold file, or the most recent
#      SMOKE_RETENTION_HANDOFF_RECENT_COUNT lines of a handoff ledger.
# The sources are the SMOKE_GATE_* variables plus every repeated flag below, read
# the same way. A verdict, hold or ledger file may be absent; a configured source
# that is missing its directory, unreadable, malformed or a symlink refuses --delete,
# with --unprotected too. A torn ledger line is skipped and counted, because another
# process appends to it. The sources are read again before a run when the time of
# one, or of its directory, has moved since they were loaded.
#
# Dry run by DEFAULT. One JSON line on stdout. Exit 0 on success (including
# nothing to prune), non-zero on a refusal, an unreadable run, a failed removal or a
# failed report.
set -u
unset CDPATH

die() { jq -cn --arg e "$1" '{ok:false,error:$e}'; exit 2; }

DELETE=false
UNPROTECTED=false
REAL_ROOT=false
HELP=false
STATE_DIRS=()
PUBLISH_FILES=()
HOLD_FILES=()
LEDGERS=()
STATE_LEDGERS=()
_ARGS=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    --delete) DELETE=true ;;
    --unprotected) UNPROTECTED=true ;;
    --real-root) REAL_ROOT=true ;;
    -h|--help) HELP=true ;;
    --state-dir|--publish-file|--hold-file|--handoff-ledger)
      [ "$#" -ge 2 ] && [ -n "$2" ] || die "$1 requires a path"
      case "$1" in
        --state-dir) STATE_DIRS+=("$2") ;;
        --publish-file) PUBLISH_FILES+=("$2") ;;
        --hold-file) HOLD_FILES+=("$2") ;;
        --handoff-ledger) LEDGERS+=("$2") ;;
      esac
      shift ;;
    *) _ARGS+=("$1") ;;
  esac
  shift
done
set -- ${_ARGS[@]+"${_ARGS[@]}"}

# Human-facing, so it goes to stderr and leaves the one-JSON-line stdout
# contract intact for every other path.
if [ "$HELP" = true ]; then
  cat >&2 <<'USAGE'
smoke-evidence-retention.sh <run-root> [--delete] [--unprotected] [--real-root]
  [--state-dir <dir>]... [--publish-file <file>]... [--hold-file <file>]...
  [--handoff-ledger <file>]...

  <run-root>       directory whose immediate subdirectories are run ids
  --delete         actually remove things (default is a dry run)
  --unprotected    OPERATOR ONLY. Skip the fail-closed refusal that fires when
                   no protection source resolved, and delete anyway. Use only
                   on an archived corpus with no live gate behind it: with no
                   protection set, an active run's evidence is indistinguishable
                   from an abandoned one and will be pruned out from under the
                   gate still reading it.
  --real-root      refuse a <run-root> that is, or resolves through, a symlink
  -h, --help       this text

Environment: SMOKE_RETENTION_MEDIA_DAYS, SMOKE_RETENTION_RECORD_DAYS,
SMOKE_RETENTION_MEDIA_EXTENSIONS, SMOKE_RETENTION_MAX_FILE_BYTES (0 = off),
SMOKE_RETENTION_HANDOFF_RECENT_COUNT,
SMOKE_GATE_STATE_DIR, SMOKE_GATE_PUBLISH_FILE, SMOKE_GATE_HOLD_FILE,
SMOKE_GATE_HANDOFF_LEDGER.
USAGE
  exit 0
fi

RUN_ROOT="${1:-}"
[ -n "$RUN_ROOT" ] || die "usage: smoke-evidence-retention.sh <run-root> [--delete] (see --help)"
[ -d "$RUN_ROOT" ] || die "run root does not exist or is not a directory: $RUN_ROOT"
# find and cd read a path beginning with "-" as an option.
case "$RUN_ROOT" in -*) RUN_ROOT="./$RUN_ROOT" ;; esac

MEDIA_DAYS="${SMOKE_RETENTION_MEDIA_DAYS:-7}"
RECORD_DAYS="${SMOKE_RETENTION_RECORD_DAYS:-0}"
MEDIA_EXTENSIONS="${SMOKE_RETENTION_MEDIA_EXTENSIONS:-png,jpg,jpeg,gif,webp,mp4,webm,mov}"
MAX_FILE_BYTES="${SMOKE_RETENTION_MAX_FILE_BYTES:-0}"
HANDOFF_RECENT_COUNT="${SMOKE_RETENTION_HANDOFF_RECENT_COUNT:-20}"
if [ -n "${SMOKE_GATE_STATE_DIR:-}" ]; then
  STATE_DIRS+=("$SMOKE_GATE_STATE_DIR")
elif [ -d /workspace/agent/smoke-gate ]; then
  STATE_DIRS+=(/workspace/agent/smoke-gate)
fi
[ -z "${SMOKE_GATE_PUBLISH_FILE:-}" ] || PUBLISH_FILES+=("$SMOKE_GATE_PUBLISH_FILE")
[ -z "${SMOKE_GATE_HOLD_FILE:-}" ] || HOLD_FILES+=("$SMOKE_GATE_HOLD_FILE")
[ -z "${SMOKE_GATE_HANDOFF_LEDGER:-}" ] || LEDGERS+=("$SMOKE_GATE_HANDOFF_LEDGER")

printf '%s' "$MEDIA_DAYS" | grep -Eq '^(0|[1-9][0-9]{0,4})$' || die "SMOKE_RETENTION_MEDIA_DAYS must be a non-negative integer"
printf '%s' "$RECORD_DAYS" | grep -Eq '^(0|[1-9][0-9]{0,14})$' || die "SMOKE_RETENTION_RECORD_DAYS must be a non-negative integer"
printf '%s' "$MAX_FILE_BYTES" | grep -Eq '^(0|[1-9][0-9]{0,14})$' || die "SMOKE_RETENTION_MAX_FILE_BYTES must be a non-negative integer"
printf '%s' "$HANDOFF_RECENT_COUNT" | grep -Eq '^(0|[1-9][0-9]{0,14})$' || die "SMOKE_RETENTION_HANDOFF_RECENT_COUNT must be a non-negative integer"
if [ "$RECORD_DAYS" -ne 0 ] && [ "$RECORD_DAYS" -lt "$MEDIA_DAYS" ]; then
  die "SMOKE_RETENTION_RECORD_DAYS must be 0 (never) or >= SMOKE_RETENTION_MEDIA_DAYS"
fi

TMP_DIR="$(mktemp -d)" || die "could not create a temp directory"
trap 'rm -rf "$TMP_DIR"' EXIT
PROTECTED_FILE="$TMP_DIR/protected.txt"
LEDGER_TAIL="$TMP_DIR/ledger-tail.txt"
LOADED_AT="$TMP_DIR/protection-loaded"

# The scan runs from inside the root, and the sources are read again from there.
absolute_all() { # <array name>
  local -n list="$1"
  local i
  for i in "${!list[@]}"; do [[ ${list[i]} == /* ]] || list[i]="$PWD/${list[i]}"; done
}
for sources in STATE_DIRS PUBLISH_FILES HOLD_FILES LEDGERS; do absolute_all "$sources"; done
for d in ${STATE_DIRS[@]+"${STATE_DIRS[@]}"}; do STATE_LEDGERS+=("$d/handoff-ledger.jsonl"); done

# Kept in the shell: a full temp directory must not lose an error.
source_error() {
  [[ " ${SOURCE_ERRORS[*]@Q} " == *" ${1@Q} "* ]] || SOURCE_ERRORS+=("$1")
}

state_files() { STATE_FILES=("$1"/pr-*-state.json "$1"/task-*-state.json "$1"/develop-state.json); } # <dir>

# Adds the run id a one-object JSON file holds under <key>, which must be present.
# <idle> is true where null is a valid value: a gate with no active run.
protect_id() { # <path> <key> <idle>
  [ -f "$1" ] && [ ! -L "$1" ] && jq -rs --arg k "$2" --argjson idle "$3" '
    if length == 1 and (.[0] | type) == "object" and (.[0] | has($k)) then .[0][$k] else error("no pointer") end
    | if type == "string" and . != "" then . elif . == null and $idle then empty else error("bad pointer") end' \
    "$1" 2>/dev/null >> "$PROTECTED_FILE" || source_error "$1"
}

# 0 when the file is there. Absence under a searchable directory is normal; a
# directory that is missing or unsearchable hides whether the file exists.
source_present() { # <path>
  [ ! -e "$1" ] && [ ! -L "$1" ] || return 0
  [ -d "${1%/*}/" ] && [ -x "${1%/*}/" ] || source_error "$1"
  return 1
}

protect_ledger() { # <path>
  local rows
  source_present "$1" || return 0
  [ -f "$1" ] && [ ! -L "$1" ] && tail -n "$HANDOFF_RECENT_COUNT" -- "$1" > "$LEDGER_TAIL" 2>/dev/null ||
    { source_error "$1"; return 0; }
  [ -s "$LEDGER_TAIL" ] || return 0
  LEDGER_FOUND=true
  # Per line: one torn line must not lose the ids after it.
  rows="$(jq -cRn '[inputs | select(test("[^[:space:]]")) | (try {row: fromjson} catch {torn: true})]
    | {torn: (map(select(.torn or (.row | type) != "object")) | length),
       bad: (map(select((.row | type) == "object") | .row.runId | select(type != "string" or . == "")) | length),
       ids: (map(.row | objects | .runId | strings))}' "$LEDGER_TAIL" 2>/dev/null)" &&
    jq -e '.bad == 0' <<<"$rows" >/dev/null 2>&1 &&
    jq -r '.ids[]' <<<"$rows" >> "$PROTECTED_FILE" &&
    LEDGER_MALFORMED=$((LEDGER_MALFORMED + $(jq '.torn' <<<"$rows"))) ||
    source_error "$1"
}

# Keeps earlier errors, so a source found bad at one load is reported after a repair.
SOURCE_ERRORS=()
load_protection() {
  STATE_DIR_FOUND=false
  PUBLISH_FOUND=false
  HOLD_FOUND=false
  LEDGER_FOUND=false
  LEDGER_MALFORMED=0
  : > "$LOADED_AT" && : > "$PROTECTED_FILE" || die "could not write the temp directory"
  local d f
  for d in ${STATE_DIRS[@]+"${STATE_DIRS[@]}"}; do
    if [ ! -d "$d" ] || [ -L "$d" ] || [ ! -r "$d" ] || [ ! -x "$d" ]; then source_error "$d"; continue; fi
    STATE_DIR_FOUND=true
    state_files "$d"
    for f in "${STATE_FILES[@]}"; do
      [ -e "$f" ] || [ -L "$f" ] || continue
      protect_id "$f" activeRunId true
    done
  done
  for f in ${PUBLISH_FILES[@]+"${PUBLISH_FILES[@]}"}; do
    source_present "$f" || continue
    PUBLISH_FOUND=true
    protect_id "$f" runId false
  done
  for f in ${HOLD_FILES[@]+"${HOLD_FILES[@]}"}; do
    source_present "$f" || continue
    HOLD_FOUND=true
    protect_id "$f" runId false
  done
  for f in ${LEDGERS[@]+"${LEDGERS[@]}"}; do protect_ledger "$f"; done
  # A state dir that could not be read is already reported; its ledger adds nothing.
  for f in ${STATE_LEDGERS[@]+"${STATE_LEDGERS[@]}"}; do
    [ -d "${f%/*}" ] && protect_ledger "$f"
  done
  sort -u -o "$PROTECTED_FILE" "$PROTECTED_FILE" || die "could not sort the protected run ids"
}

# By time alone: a source that vanishes with its directory, changes mode or keeps its
# old time is not seen. A rename into place may move only its directory's time.
protection_changed() {
  local p f
  for p in ${STATE_DIRS[@]+"${STATE_DIRS[@]}"}; do
    [ "$LOADED_AT" -nt "$p" ] || return 0
    state_files "$p"
    for f in "${STATE_FILES[@]}"; do [ "$LOADED_AT" -nt "$f" ] || return 0; done
  done
  for p in ${PUBLISH_FILES[@]+"${PUBLISH_FILES[@]}"} \
    ${HOLD_FILES[@]+"${HOLD_FILES[@]}"} ${LEDGERS[@]+"${LEDGERS[@]}"} ${STATE_LEDGERS[@]+"${STATE_LEDGERS[@]}"}; do
    [ "$LOADED_AT" -nt "$p" ] || [ ! -e "$p" ] || return 0
    [ "$LOADED_AT" -nt "${p%/*}" ] || [ ! -e "${p%/*}" ] || return 0
  done
  return 1
}

load_protection
# `--` because a run id may legitimately start with `-` (a run prefix from a
# wrapper, a hand-made directory), and grep would otherwise parse it as an
# option, fail, and report the run UNPROTECTED — a delete-side fail-open.
is_protected() { grep -qxF -- "$1" "$PROTECTED_FILE" 2>/dev/null; }

# Extension list -> a `find -iname` OR-expression, built once.
IFS=',' read -ra EXT_LIST <<<"$MEDIA_EXTENSIONS"
FIND_EXPR=()
for ext in "${EXT_LIST[@]}"; do
  ext="$(printf '%s' "$ext" | sed -E 's/^[[:space:]]+|[[:space:]]+$//g')"
  [ -n "$ext" ] || continue
  [ "${#FIND_EXPR[@]}" -gt 0 ] && FIND_EXPR+=(-o)
  FIND_EXPR+=(-iname "*.$ext")
done
[ "${#FIND_EXPR[@]}" -gt 0 ] || FIND_EXPR=(-false)

# Never taken by the size rule, whose paths are ./<run>/… and at least two
# directories below the run.
RECORD_EXPR=(
  -iname '*.md' -o -iname '*marker*' -o -iname '*manifest*' -o -iname '*disposition*'
  -o -iname '*verdict*' -o -iname 'completion-contract.json' -o -iname 'synthesis.json'
  -o -iname '*.complete.json' -o -iname 'acceptance-*.json'
  -o -ipath './*/*markers*/*' -o -ipath './*/intent/*' -o -ipath './*/journeys/*'
  -o -ipath './*/contact-sheet/*' -o -ipath './*/coordinator/*' -o -ipath './*/controller/*'
)

# Fail closed when NO protection source resolved. The protection set is the
# only thing standing between this script and a run the gate still needs; if
# every source is missing, that set is vacuously empty and every aged run looks
# unprotected. Deleting then is not "nothing to protect", it is "protection did
# not run" — and the two are indistinguishable from the output, which is
# exactly how a safety mechanism becomes ceremony. A dry run still reports
# normally: seeing the empty protection block is how an operator discovers the
# state dir is not mounted where they thought.
if [ "$DELETE" = true ] && [ "${#SOURCE_ERRORS[@]}" -gt 0 ]; then
  jq -cn --arg runRoot "$RUN_ROOT" '{ok:false,
      error:"refusing to delete: a configured protection source could not be read, so the runs it names are unknown.",
      runRoot:$runRoot, unreadableSources:$ARGS.positional}' --args "${SOURCE_ERRORS[@]}"
  exit 1
fi

if [ "$DELETE" = true ] && [ "$UNPROTECTED" != true ] &&
   [ "$STATE_DIR_FOUND" != true ] && [ "$PUBLISH_FOUND" != true ] &&
   [ "$HOLD_FOUND" != true ] && [ "$LEDGER_FOUND" != true ]; then
  # The message deliberately does NOT name the bypass flag. This `error` string
  # is machine-parsed, and a scheduled-task LLM reading "pass --unprotected to
  # delete anyway" will eventually do exactly that — the refusal would be
  # teaching its own defeat. The escape hatch still exists for an operator; it
  # is documented in the header comment and in `--help`.
  jq -cn --arg runRoot "$RUN_ROOT" \
    '{ok:false,
      error:"refusing to delete: no protection source resolved, so active and verdict-referenced runs cannot be excluded. Set SMOKE_GATE_STATE_DIR, SMOKE_GATE_PUBLISH_FILE, SMOKE_GATE_HOLD_FILE or the handoff ledger and re-run. Re-run without --delete to see what would be pruned.",
      runRoot:$runRoot,
      protectionSources:{stateDirFound:false, publishFileFound:false,
                         holdFileFound:false, handoffLedgerFound:false}}'
  exit 1
fi

NOW="$(date -u +%s)"
[[ $NOW =~ ^[0-9]+$ ]] || die "could not read the clock"
CUTOFF=$((NOW - MEDIA_DAYS * 86400))
SCANNED=0
PROTECTED_COUNT=0
TOO_YOUNG=0
NOT_RUNS=0
UNREADABLE_RUNS=0
ABORTED=""
DELETE_FAILURES=0
RUNS_PRUNED=0
RUNS_REMOVED=0
MEDIA_FILES_TOTAL=0
MEDIA_BYTES_TOTAL=0
OVERSIZE_FILES_TOTAL=0
OVERSIZE_BYTES_TOTAL=0
EMPTY_DIRS_TOTAL=0
REPORT_OK=true
AFFECTED_FILE="$TMP_DIR/affected.jsonl"
: > "$AFFECTED_FILE"
OLDEST_AGE=-1
OLDEST_RUN=""
NEWEST_AGE=999999999
NEWEST_RUN=""

# From inside the root, so a later swap of the root cannot redirect a removal, and
# never through a symlink at the run itself.
in_run() { find -P "$run_dir" "$@" 2>/dev/null; }

# Removes (or, in a dry run, lists) the run's matching files and sets SIZES to
# "<count> <bytes>". The age test is repeated per file because a run can wake
# between the quiet check and the removal.
prune_files() { # <find expression>...
  local action=() rc=0
  [ "$DELETE" = true ] && action=(-delete)
  in_run -type f ! -newermt "@$CUTOFF" "$@" ${action[@]+"${action[@]}"} -printf '%s\n' > "$TMP_DIR/sizes.txt" || rc=1
  SIZES="$(awk '{ n++; s += $1 } END { printf "%d %.0f", n, s }' "$TMP_DIR/sizes.txt")" &&
    [[ $SIZES =~ ^[0-9]+\ [0-9]+$ ]] || { SIZES="0 0"; rc=1; }
  return "$rc"
}

RUN_LIST="$TMP_DIR/runs.txt"
cd -- "$RUN_ROOT" || die "could not enter the run root: $RUN_ROOT"
if [ "$REAL_ROOT" = true ] && [ "$(env pwd -P)" != "$RUN_ROOT" ]; then
  die "the run root is or resolves through a symlink: $RUN_ROOT"
fi
find . -ignore_readdir_race -mindepth 1 -maxdepth 1 -type d -print0 2>/dev/null > "$RUN_LIST" ||
  die "could not read the run root: $RUN_ROOT"
sort -z -o "$RUN_LIST" "$RUN_LIST" || die "could not sort the run list"

while IFS= read -r -d '' run_dir; do
  run_id="${run_dir##*/}"
  SCANNED=$((SCANNED + 1))

  # The one-id-per-line protection set cannot name a run holding a newline.
  if protection_changed; then
    load_protection
    if [ "$DELETE" = true ] && [ "${#SOURCE_ERRORS[@]}" -gt 0 ]; then
      ABORTED="a configured protection source became unreadable during the pass"
      break
    fi
  fi
  is_protected "$run_id"
  protected=$?
  if [[ $run_id == *$'\n'* ]] || [ "$protected" -eq 0 ]; then
    PROTECTED_COUNT=$((PROTECTED_COUNT + 1))
    continue
  fi
  [ "$protected" -eq 1 ] || die "could not check the protected run ids"

  has_record=false
  for record in run-record.md completion-contract.json; do
    [ -f "$run_dir/$record" ] && [ ! -L "$run_dir/$record" ] && has_record=true
  done
  if [ "$has_record" = false ]; then
    NOT_RUNS=$((NOT_RUNS + 1))
    continue
  fi

  # A prune moves directory times, so only files count.
  if ! awake="$(in_run ! -type d -newermt "@$CUTOFF" -print -quit)" ||
    ! in_run ! -type d -printf '%T@\n' > "$TMP_DIR/mtimes.txt"; then
    UNREADABLE_RUNS=$((UNREADABLE_RUNS + 1))
    continue
  fi
  if [ -n "$awake" ]; then
    TOO_YOUNG=$((TOO_YOUNG + 1))
    continue
  fi
  newest="$(awk '{ t = int($1); if (t < $1) t++; if (NR == 1 || t > n) n = t } END { if (NR) printf "%.0f", n }' "$TMP_DIR/mtimes.txt")"
  if [[ ! $newest =~ ^-?[0-9]+$ ]]; then
    UNREADABLE_RUNS=$((UNREADABLE_RUNS + 1))
    continue
  fi
  age_days=$(( (NOW - newest) / 86400 ))

  prune_files \( "${FIND_EXPR[@]}" \) || DELETE_FAILURES=$((DELETE_FAILURES + 1))
  file_count="${SIZES% *}"
  byte_total="${SIZES#* }"
  SIZES="0 0"
  if [ "$MAX_FILE_BYTES" -gt 0 ]; then
    prune_files -mindepth 3 ! \( "${FIND_EXPR[@]}" \) -size "+${MAX_FILE_BYTES}c" ! \( "${RECORD_EXPR[@]}" \) ||
      DELETE_FAILURES=$((DELETE_FAILURES + 1))
  fi
  over_count="${SIZES% *}"
  over_bytes="${SIZES#* }"

  will_remove_whole_run=false
  if [ "$RECORD_DAYS" -ne 0 ] && [ "$age_days" -ge "$RECORD_DAYS" ]; then
    will_remove_whole_run=true
  fi

  if [ "$DELETE" = true ]; then
    if [ "$will_remove_whole_run" = true ]; then
      if rm -rf -- "$run_dir" 2>/dev/null; then
        RUNS_REMOVED=$((RUNS_REMOVED + 1))
      else
        DELETE_FAILURES=$((DELETE_FAILURES + 1))
      fi
    else
      in_run -mindepth 1 -depth -type d -empty ! -ipath './*/coordinator' ! -ipath './*/coordinator/*' -delete -printf '.\n' > "$TMP_DIR/empty.txt" ||
        DELETE_FAILURES=$((DELETE_FAILURES + 1))
      mapfile -t emptied < "$TMP_DIR/empty.txt" || DELETE_FAILURES=$((DELETE_FAILURES + 1))
      EMPTY_DIRS_TOTAL=$((EMPTY_DIRS_TOTAL + ${#emptied[@]}))
    fi
  fi

  if [ "$file_count" -gt 0 ] || [ "$over_count" -gt 0 ] || [ "$will_remove_whole_run" = true ]; then
    RUNS_PRUNED=$((RUNS_PRUNED + 1))
    MEDIA_FILES_TOTAL=$((MEDIA_FILES_TOTAL + file_count))
    MEDIA_BYTES_TOTAL=$((MEDIA_BYTES_TOTAL + byte_total))
    OVERSIZE_FILES_TOTAL=$((OVERSIZE_FILES_TOTAL + over_count))
    OVERSIZE_BYTES_TOTAL=$((OVERSIZE_BYTES_TOTAL + over_bytes))
    jq -cn --arg id "$run_id" --argjson age "$age_days" \
      --argjson files "$file_count" --argjson bytes "$byte_total" \
      --argjson overFiles "$over_count" --argjson overBytes "$over_bytes" \
      --argjson wholeRun "$will_remove_whole_run" \
      '{runId:$id, ageDays:$age, mediaFiles:$files, mediaBytes:$bytes,
        oversizeFiles:$overFiles, oversizeBytes:$overBytes, runRemoved:$wholeRun}' >> "$AFFECTED_FILE" || REPORT_OK=false
    if [ "$age_days" -gt "$OLDEST_AGE" ]; then OLDEST_AGE="$age_days"; OLDEST_RUN="$run_id"; fi
    if [ "$age_days" -lt "$NEWEST_AGE" ]; then NEWEST_AGE="$age_days"; NEWEST_RUN="$run_id"; fi
  fi
done < "$RUN_LIST"

OK=true
[ "$UNREADABLE_RUNS" -eq 0 ] && [ "$DELETE_FAILURES" -eq 0 ] && [ "$REPORT_OK" = true ] && [ -z "$ABORTED" ] || OK=false
jq -cn \
  --argjson ok "$OK" \
  --argjson dryRun "$([ "$DELETE" = true ] && echo false || echo true)" \
  --arg runRoot "$RUN_ROOT" \
  --argjson mediaDays "$MEDIA_DAYS" \
  --argjson recordDays "$RECORD_DAYS" \
  --argjson maxFileBytes "$MAX_FILE_BYTES" \
  --argjson scanned "$SCANNED" \
  --argjson protectedCount "$PROTECTED_COUNT" \
  --argjson tooYoung "$TOO_YOUNG" \
  --argjson notRuns "$NOT_RUNS" \
  --arg aborted "$ABORTED" \
  --argjson unreadableRuns "$UNREADABLE_RUNS" \
  --argjson deleteFailures "$DELETE_FAILURES" \
  --argjson runsPruned "$RUNS_PRUNED" \
  --argjson runsRemoved "$RUNS_REMOVED" \
  --argjson mediaFiles "$MEDIA_FILES_TOTAL" \
  --argjson mediaBytes "$MEDIA_BYTES_TOTAL" \
  --argjson oversizeFiles "$OVERSIZE_FILES_TOTAL" \
  --argjson oversizeBytes "$OVERSIZE_BYTES_TOTAL" \
  --argjson emptyDirsRemoved "$EMPTY_DIRS_TOTAL" \
  --slurpfile affected "$AFFECTED_FILE" \
  --arg oldestRun "$OLDEST_RUN" --arg newestRun "$NEWEST_RUN" \
  --argjson stateDirFound "$STATE_DIR_FOUND" \
  --argjson publishFileFound "$PUBLISH_FOUND" \
  --argjson holdFileFound "$HOLD_FOUND" \
  --argjson handoffLedgerFound "$LEDGER_FOUND" \
  --argjson handoffLedgerMalformedLines "$LEDGER_MALFORMED" \
  '{ok:$ok, dryRun:$dryRun, runRoot:$runRoot,
    mediaDays:$mediaDays, recordDays:$recordDays, maxFileBytes:$maxFileBytes,
    scanned:$scanned, protected:$protectedCount, tooYoung:$tooYoung,
    notRuns:$notRuns, aborted:(if $aborted == "" then null else $aborted end),
    unreadableRuns:$unreadableRuns, deleteFailures:$deleteFailures,
    runsPruned:$runsPruned, runsRemoved:$runsRemoved,
    mediaFiles:$mediaFiles, mediaBytes:$mediaBytes,
    oversizeFiles:$oversizeFiles, oversizeBytes:$oversizeBytes,
    emptyDirsRemoved:$emptyDirsRemoved,
    oldestAffectedRun:(if $oldestRun == "" then null else $oldestRun end),
    newestAffectedRun:(if $newestRun == "" then null else $newestRun end),
    affected:$affected,
    protectionSources:{stateDirFound:$stateDirFound, publishFileFound:$publishFileFound,
                        holdFileFound:$holdFileFound, handoffLedgerFound:$handoffLedgerFound,
                        handoffLedgerMalformedLines:$handoffLedgerMalformedLines,
                        unreadableSources:$ARGS.positional}}' --args ${SOURCE_ERRORS[@]+"${SOURCE_ERRORS[@]}"} || exit 1
[ "$OK" = true ] || exit 1
exit 0
