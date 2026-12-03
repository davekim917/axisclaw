#!/usr/bin/env bash
# No network — plain tmpdir fixtures, same offline convention as the sibling
# *.test.sh files.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$SCRIPT_DIR/smoke-evidence-retention.sh"

FIXTURE_ROOT="$(mktemp -d)"
cleanup() { rm -rf "$FIXTURE_ROOT"; }
trap cleanup EXIT

RUNS="$FIXTURE_ROOT/runs"
STATE_DIR="$FIXTURE_ROOT/gate-state"
mkdir -p "$RUNS" "$STATE_DIR"
export SMOKE_GATE_STATE_DIR="$STATE_DIR"
export SMOKE_RETENTION_MEDIA_DAYS=14

# Back-dates every file and directory of a run.
age_run() { find "$RUNS/$1" -exec touch -d "-$2 days" {} +; }

# make_run <id> <age-days> [screenshot-count]
make_run() {
  local id="$1" age="$2" shots="${3:-2}" dir="$RUNS/$1"
  mkdir -p "$dir/screenshots" "$dir/lanes" "$dir/markers"
  printf '# run record\n' > "$dir/run-record.md"
  printf '{"lane":"B1","status":"pass"}\n' > "$dir/markers/B1.json"
  printf '# lane B1\n' > "$dir/lanes/B1.md"
  for i in $(seq 1 "$shots"); do
    printf 'fake-png-bytes' > "$dir/screenshots/shot-$i.png"
  done
  age_run "$id" "$age"
}

make_empty_clips() {
  mkdir -p "$RUNS/$1/clips"
  touch -d "-${2} days" "$RUNS/$1/clips" "$RUNS/$1"
}

# --- 1. Dry-run deletes nothing, even for a clearly-eligible old run --------
make_run old-plain 30
OUT="$(bash "$SCRIPT" "$RUNS")"
jq -e '.ok == true and .dryRun == true and .runsPruned == 1 and .mediaFiles == 2' <<<"$OUT" >/dev/null
[ -e "$RUNS/old-plain/screenshots/shot-1.png" ] || { echo "dry run deleted a file" >&2; exit 1; }
[ -e "$RUNS/old-plain/run-record.md" ] || { echo "dry run touched the record" >&2; exit 1; }
rm -rf "$RUNS/old-plain"

# --- 2. Age threshold respected: a fresh run is left alone, even with --delete
make_run fresh-run 2
bash "$SCRIPT" "$RUNS" --delete | jq -e '.runsPruned == 0 and .tooYoung == 1' >/dev/null
[ -e "$RUNS/fresh-run/screenshots/shot-1.png" ] || { echo "too-young run was pruned" >&2; exit 1; }
rm -rf "$RUNS/fresh-run"

# --- 3. Active run protected regardless of age -----------------------------
make_run active-run 90
printf '{"schemaVersion":1,"pr":7,"activeRunId":"active-run"}\n' > "$STATE_DIR/pr-7-state.json"
OUT="$(bash "$SCRIPT" "$RUNS" --delete)"
jq -e '.protected == 1 and .runsPruned == 0 and .protectionSources.stateDirFound == true' <<<"$OUT" >/dev/null
[ -e "$RUNS/active-run/screenshots/shot-1.png" ] || { echo "active run was pruned" >&2; exit 1; }
rm -f "$STATE_DIR/pr-7-state.json"
rm -rf "$RUNS/active-run"

# --- 4. Run referenced by the current published verdict is protected -------
make_run verdict-run 90
PUBLISH_FILE="$FIXTURE_ROOT/latest-verdict.json"
printf '{"schemaVersion":1,"sha":"deadbeef","runId":"verdict-run","verdict":"GO"}\n' > "$PUBLISH_FILE"
export SMOKE_GATE_PUBLISH_FILE="$PUBLISH_FILE"
OUT="$(bash "$SCRIPT" "$RUNS" --delete)"
jq -e '.protected == 1 and .runsPruned == 0 and .protectionSources.publishFileFound == true' <<<"$OUT" >/dev/null
[ -e "$RUNS/verdict-run/screenshots/shot-1.png" ] || { echo "verdict-referenced run was pruned" >&2; exit 1; }
unset SMOKE_GATE_PUBLISH_FILE
rm -rf "$RUNS/verdict-run"

# --- 4b. Run referenced by the current hold file is protected --------------
make_run hold-run 90
HOLD_FILE="$FIXTURE_ROOT/develop-hold.json"
printf '{"schemaVersion":1,"sha":"deadbeef","runId":"hold-run","verdict":"NO_GO"}\n' > "$HOLD_FILE"
export SMOKE_GATE_HOLD_FILE="$HOLD_FILE"
bash "$SCRIPT" "$RUNS" --delete | jq -e '.protected == 1 and .protectionSources.holdFileFound == true' >/dev/null
[ -e "$RUNS/hold-run/screenshots/shot-1.png" ] || { echo "hold-referenced run was pruned" >&2; exit 1; }
unset SMOKE_GATE_HOLD_FILE
rm -rf "$RUNS/hold-run"

# --- 4c. Run referenced by a recent handoff-ledger entry is protected ------
make_run handoff-run 90
LEDGER="$STATE_DIR/handoff-ledger.jsonl"
printf '{"schemaVersion":1,"targetSha":"aaa","runId":"some-older-run","verdict":"GO","finishedAt":"2026-01-01T00:00:00Z"}\n' > "$LEDGER"
printf '{"schemaVersion":1,"targetSha":"bbb","runId":"handoff-run","verdict":"NO_GO","finishedAt":"2026-08-20T00:00:00Z"}\n' >> "$LEDGER"
bash "$SCRIPT" "$RUNS" --delete | jq -e '.protected == 1 and .protectionSources.handoffLedgerFound == true' >/dev/null
[ -e "$RUNS/handoff-run/screenshots/shot-1.png" ] || { echo "handoff-ledger-referenced run was pruned" >&2; exit 1; }
rm -f "$LEDGER"
rm -rf "$RUNS/handoff-run"

# --- 5. Media pruned, markdown/JSON record survives -------------------------
make_run media-vs-record 30
bash "$SCRIPT" "$RUNS" --delete | jq -e '.runsPruned == 1 and .mediaFiles == 2' >/dev/null
[ -e "$RUNS/media-vs-record/screenshots/shot-1.png" ] && { echo "png survived pruning" >&2; exit 1; }
[ -e "$RUNS/media-vs-record/run-record.md" ] || { echo "run-record.md was pruned" >&2; exit 1; }
[ -e "$RUNS/media-vs-record/lanes/B1.md" ] || { echo "lane markdown was pruned" >&2; exit 1; }
[ -e "$RUNS/media-vs-record/markers/B1.json" ] || { echo "marker json was pruned" >&2; exit 1; }
rm -rf "$RUNS/media-vs-record"

# --- 6. Empty clips/ dirs are removed on an eligible run --------------------
make_run with-empty-clips 30 0
make_empty_clips with-empty-clips 30
[ -d "$RUNS/with-empty-clips/clips" ] || { echo "fixture setup broken" >&2; exit 1; }
bash "$SCRIPT" "$RUNS" --delete | jq -e '.emptyDirsRemoved >= 1' >/dev/null
[ -d "$RUNS/with-empty-clips/clips" ] && { echo "empty clips dir survived" >&2; exit 1; }
[ -e "$RUNS/with-empty-clips/run-record.md" ] || { echo "record was destroyed alongside the empty clips dir" >&2; exit 1; }
rm -rf "$RUNS/with-empty-clips"

# --- 7. Nothing to do: empty run root exits 0 with a clean report ----------
EMPTY_ROOT="$FIXTURE_ROOT/empty-runs"
mkdir -p "$EMPTY_ROOT"
bash "$SCRIPT" "$EMPTY_ROOT" --delete | jq -e '
  .ok == true and .scanned == 0 and .runsPruned == 0 and .affected == []
' >/dev/null

# --- 8. Usage errors ---------------------------------------------------------
OUT="$(bash "$SCRIPT" 2>&1 || true)"
jq -e '.ok == false and (.error | test("usage"))' <<<"$OUT" >/dev/null
OUT="$(bash "$SCRIPT" "$FIXTURE_ROOT/does-not-exist" 2>&1 || true)"
jq -e '.ok == false and (.error | test("does not exist"))' <<<"$OUT" >/dev/null

# --- 9. --delete fails closed when NO protection source resolved -----------
# The protection set is the only thing keeping an active or verdict-referenced
# run out of the prune list. If every source is missing it is vacuously empty,
# which is indistinguishable in the output from "nothing needed protecting" —
# so deleting then is protection-did-not-run, not protection-found-nothing.
NAKED="$FIXTURE_ROOT/naked-runs"
mkdir -p "$NAKED"
RUNS_SAVE="$RUNS"; RUNS="$NAKED"
make_run unprotectable 30 3
RUNS="$RUNS_SAVE"
(
  unset SMOKE_GATE_STATE_DIR SMOKE_GATE_PUBLISH_FILE SMOKE_GATE_HOLD_FILE
  unset SMOKE_RETENTION_HANDOFF_LEDGER SMOKE_GATE_HANDOFF_LEDGER
  OUT="$(bash "$SCRIPT" "$NAKED" --delete 2>&1 || true)"
  jq -e '.ok == false and (.error | test("no protection source resolved"))' <<<"$OUT" >/dev/null \
    || { echo "expected --delete to refuse with no protection source, got: $OUT" >&2; exit 1; }
) || exit 1
find "$NAKED/unprotectable" -name '*.png' | grep -q . \
  || { echo "media was deleted despite the refusal" >&2; exit 1; }

# ...and the explicit escape hatch still deletes, so the guard is a gate and
# not a wall for a corpus that genuinely has no live gate behind it.
(
  unset SMOKE_GATE_STATE_DIR SMOKE_GATE_PUBLISH_FILE SMOKE_GATE_HOLD_FILE
  unset SMOKE_RETENTION_HANDOFF_LEDGER SMOKE_GATE_HANDOFF_LEDGER
  bash "$SCRIPT" "$NAKED" --delete --unprotected | jq -e '.ok == true and .runsPruned >= 1' >/dev/null
) || exit 1

# A dry run must still REPORT with no protection source — that empty
# protectionSources block is how an operator discovers a mis-mounted state dir.
(
  unset SMOKE_GATE_STATE_DIR SMOKE_GATE_PUBLISH_FILE SMOKE_GATE_HOLD_FILE
  unset SMOKE_RETENTION_HANDOFF_LEDGER SMOKE_GATE_HANDOFF_LEDGER
  bash "$SCRIPT" "$NAKED" | jq -e '.ok == true and .dryRun == true' >/dev/null
) || exit 1
rm -rf "$NAKED"

# --- 10. A malformed ledger line must not silently drop the NEWER ids ------
# The ledger is appended to by another process, so a torn final write is
# ordinary. `tail | jq -r '.runId'` streamed it as one document and aborted at
# the first bad line, dropping every protected id AFTER it while `2>/dev/null`
# hid the abort and the report still said handoffLedgerFound:true. Under
# --delete that pruned runs the gate was still reading.
make_run torn-ledger-run 90
LEDGER="$STATE_DIR/handoff-ledger.jsonl"
printf '{"schemaVersion":1,"targetSha":"aaa","runId":"some-older-run","verdict":"GO"}\n' > "$LEDGER"
printf '{"schemaVersion":1,"targetSha":"bbb","runId":"tor\n' >> "$LEDGER"   # torn write
printf '{"schemaVersion":1,"targetSha":"ccc","runId":"torn-ledger-run","verdict":"NO_GO"}\n' >> "$LEDGER"
OUT="$(bash "$SCRIPT" "$RUNS" --delete)"
jq -e '.protected == 1 and .runsPruned == 0 and
       .protectionSources.handoffLedgerFound == true and
       .protectionSources.handoffLedgerMalformedLines == 1' <<<"$OUT" >/dev/null || {
  echo "expected the scan to skip the torn line, keep the newer id, and report it, got: $OUT" >&2
  exit 1; }
[ -e "$RUNS/torn-ledger-run/screenshots/shot-1.png" ] \
  || { echo "a run protected AFTER a torn ledger line was pruned" >&2; exit 1; }
# A clean ledger reports zero, so the field is a real signal and not decoration.
printf '{"schemaVersion":1,"targetSha":"ccc","runId":"torn-ledger-run","verdict":"NO_GO"}\n' > "$LEDGER"
bash "$SCRIPT" "$RUNS" | jq -e '.protectionSources.handoffLedgerMalformedLines == 0' >/dev/null
rm -f "$LEDGER"
rm -rf "$RUNS/torn-ledger-run"

# --- 11. The refusal must not advertise its own bypass ---------------------
# That `error` string is machine-parsed; a scheduled-task LLM told "pass
# --unprotected to delete anyway" will eventually do it. The hatch lives in
# --help instead, for the human who actually needs it.
NAKED2="$FIXTURE_ROOT/naked-runs-2"
mkdir -p "$NAKED2"
RUNS_SAVE="$RUNS"; RUNS="$NAKED2"
make_run unadvertised 30 1
RUNS="$RUNS_SAVE"
(
  unset SMOKE_GATE_STATE_DIR SMOKE_GATE_PUBLISH_FILE SMOKE_GATE_HOLD_FILE
  unset SMOKE_RETENTION_HANDOFF_LEDGER SMOKE_GATE_HANDOFF_LEDGER
  OUT="$(bash "$SCRIPT" "$NAKED2" --delete 2>&1 || true)"
  jq -e '.ok == false and (.error | test("unprotected") | not)' <<<"$OUT" >/dev/null \
    || { echo "the fail-closed refusal is still advertising --unprotected: $OUT" >&2; exit 1; }
) || exit 1
# The usage error must not advertise it either.
OUT="$(bash "$SCRIPT" 2>&1 || true)"
jq -e '.error | test("unprotected") | not' <<<"$OUT" >/dev/null \
  || { echo "the usage error is still advertising --unprotected: $OUT" >&2; exit 1; }
# ...but --help documents it, with the caveat.
HELP_OUT="$(bash "$SCRIPT" --help 2>&1)"
printf '%s' "$HELP_OUT" | grep -q -- '--unprotected' \
  || { echo "--help does not document the escape hatch" >&2; exit 1; }
rm -rf "$NAKED2"

# --- 12. N5a: a run id starting with `-` is still protected ----------------
# `grep -qxF "$id"` parses a leading-dash id as an option, fails, and reports
# the run unprotected — a fail-open on the delete side.
make_run -dash-run 90
printf '{"schemaVersion":1,"pr":8,"activeRunId":"-dash-run"}\n' > "$STATE_DIR/pr-8-state.json"
OUT="$(bash "$SCRIPT" "$RUNS" --delete)"
jq -e '.protected == 1 and .runsPruned == 0' <<<"$OUT" >/dev/null || {
  echo "expected a leading-dash run id to be protected, got: $OUT" >&2; exit 1; }
[ -e "$RUNS/-dash-run/screenshots/shot-1.png" ] \
  || { echo "an active run whose id starts with a dash was pruned" >&2; exit 1; }
rm -f "$STATE_DIR/pr-8-state.json"
rm -rf "$RUNS/-dash-run"

NL_RUN="$RUNS/old"$'\n'"decoy"
make_run $'old\ndecoy' 30
CWD="$FIXTURE_ROOT/cwd"; mkdir -p "$CWD/decoy/screenshots"
printf 'fake-png-bytes' > "$CWD/decoy/screenshots/keep.png"
touch -d '-30 days' "$CWD/decoy"
make_run spaced 30 0
printf 'fake-png-bytes' > "$RUNS/spaced/screenshots/shot 1.png"
age_run spaced 30
OUT="$(cd "$CWD" && bash "$SCRIPT" "$RUNS" --delete)"
jq -e '.scanned == 2 and .protected == 1 and .runsPruned == 1 and .mediaFiles == 1' <<<"$OUT" >/dev/null || {
  echo "expected the newline-named run protected and the spaced media pruned, got: $OUT" >&2; exit 1; }
[ -e "$CWD/decoy/screenshots/keep.png" ] || { echo "a split run name pruned a directory outside the run root" >&2; exit 1; }
[ -e "$NL_RUN/screenshots/shot-1.png" ] || { echo "a run whose name holds a newline was pruned" >&2; exit 1; }
[ ! -e "$RUNS/spaced/screenshots/shot 1.png" ] || { echo "a media file with a space in its name survived --delete" >&2; exit 1; }
rm -rf "$NL_RUN" "$RUNS/spaced" "$CWD"

# --- 13. A file written inside the window keeps the run, whatever its dir says
make_run woken-run 30
printf '{}' > "$RUNS/woken-run/lanes/B2.json"
touch -d '-1 day' "$RUNS/woken-run/lanes/B2.json"
touch -d '-30 days' "$RUNS/woken-run/lanes" "$RUNS/woken-run"
SMOKE_RETENTION_MAX_FILE_BYTES=1 bash "$SCRIPT" "$RUNS" --delete | jq -e '.tooYoung == 1 and .runsPruned == 0' >/dev/null
[ -e "$RUNS/woken-run/screenshots/shot-1.png" ] || { echo "a run with a file written yesterday was pruned" >&2; exit 1; }
rm -rf "$RUNS/woken-run"

# --- 14. A quiet run is eligible after 7 days by default, whatever its dir says
make_run quiet-8 8
touch "$RUNS/quiet-8"
make_run quiet-6 6
(unset SMOKE_RETENTION_MEDIA_DAYS; bash "$SCRIPT" "$RUNS" --delete) |
  jq -e '.mediaDays == 7 and .runsPruned == 1 and .tooYoung == 1 and .maxFileBytes == 0' >/dev/null
[ ! -e "$RUNS/quiet-8/screenshots/shot-1.png" ] || { echo "a run quiet for 8 days kept its media" >&2; exit 1; }
[ -e "$RUNS/quiet-6/screenshots/shot-1.png" ] || { echo "a run quiet for 6 days was pruned" >&2; exit 1; }
rm -rf "$RUNS/quiet-8" "$RUNS/quiet-6"

# --- 15. The size rule is off by default and takes only nested payloads ------
RECORD_FILES="run-record.md verdict.json completion-contract.json synthesis.json markers/B1.json lanes/B1.md
  evidence/bundle.js challenger/acceptance-check.json lanes/dump.json evidence/a/retired-markers/B0.json
  evidence/a/intake-manifest.json evidence/a/notes.md evidence/a/lane-marker.json
  evidence/a/first-disposition.json evidence/a/final-verdict.json evidence/a/completion-contract.json
  evidence/a/synthesis.json evidence/a/challenge.complete.json coordinator/api/dump.json intent/api/dump.json
  journeys/api/dump.json contact-sheet/api/dump.json controller/issues/F1.json"
make_sized() {
  make_run "$1" 30 1
  local f
  for f in $RECORD_FILES evidence/api/dump.json challenger/api/bundle.js; do
    mkdir -p "$RUNS/$1/$(dirname "$f")"
    printf 'more than sixteen bytes of evidence\n' > "$RUNS/$1/$f"
  done
  printf 'small' > "$RUNS/$1/evidence/api/small.json"
  printf 'png' > "$RUNS/$1/coordinator/shot.png"
  mkdir -p "$RUNS/$1/coordinator/empty"
  age_run "$1" 30
}
make_sized sized
make_sized sized-protected
printf '{"activeRunId":"sized-protected"}\n' > "$STATE_DIR/pr-3-state.json"
bash "$SCRIPT" "$RUNS" --delete | jq -e '.runsPruned == 1 and .oversizeFiles == 0' >/dev/null
[ -e "$RUNS/sized/evidence/api/dump.json" ] || { echo "the size rule ran while off" >&2; exit 1; }
find "$RUNS/sized" -name '*.png' | grep -q . && { echo "media survived, coordinator included" >&2; exit 1; }
SMOKE_RETENTION_MAX_FILE_BYTES=16 bash "$SCRIPT" "$RUNS" | jq -e '.oversizeFiles == 2 and .oversizeBytes == 72' >/dev/null
[ -e "$RUNS/sized/evidence/api/dump.json" ] || { echo "a dry run deleted an oversize file" >&2; exit 1; }
SMOKE_RETENTION_MAX_FILE_BYTES=16 bash "$SCRIPT" "$RUNS" --delete | jq -e '.oversizeFiles == 2 and .runsPruned == 1' >/dev/null
for f in evidence/api/dump.json challenger/api/bundle.js; do
  [ ! -e "$RUNS/sized/$f" ] || { echo "oversize $f survived" >&2; exit 1; }
done
for f in $RECORD_FILES evidence/api/small.json; do
  [ -e "$RUNS/sized/$f" ] || { echo "the size rule took $f" >&2; exit 1; }
done
[ -d "$RUNS/sized/coordinator/empty" ] || { echo "an empty coordinator dir was removed" >&2; exit 1; }
[ -e "$RUNS/sized-protected/evidence/api/dump.json" ] && [ -e "$RUNS/sized-protected/screenshots/shot-1.png" ] ||
  { echo "a protected quiet run was pruned" >&2; exit 1; }
rm -f "$STATE_DIR/pr-3-state.json"
rm -rf "$RUNS/sized" "$RUNS/sized-protected"

# --- 15b. Every run-relative path the smoke scripts name survives the size rule
# The scan cannot see a path built from variables, a shell glob, or a bare file name.
RUN_PATHS="$FIXTURE_ROOT/run-paths.txt"
python3 -I - "$SCRIPT_DIR" > "$RUN_PATHS" <<'PY'
import ast, os, re, sys
EXT = r"\.(?:json|ndjson|jsonl|md|txt|ack|log|sha256)"
PART = r"[A-Za-z0-9_.*<>{}$%-]+"
TOKEN = re.compile(r"(?<![A-Za-z0-9_./:~-])(" + PART + r"(?:/" + PART + r")+" + EXT + r")(?![A-Za-z0-9_])")
PLACEHOLDER = re.compile(r"\{[^}]*\}|<[^>]*>|\$\{?[A-Za-z0-9_]+\}?|\*+|%s")
# Named by the scripts but not under a run: a session transcript, the controller's output dir.
NOT_IN_A_RUN = {"sess-x/.claude-projects/x/x.jsonl", "wrapper/alarms/x.json"}
found = set()
def add(path):
    parts = path.split("/")
    if len(parts) > 1 and PLACEHOLDER.fullmatch(parts[0]):
        parts = parts[1:]
    parts = [PLACEHOLDER.sub("x", p) for p in parts]
    if all(re.fullmatch(r"[A-Za-z0-9_.-]+", p) and p not in (".", "..") for p in parts):
        found.add("/".join(parts))
for name in sorted(os.listdir(sys.argv[1])):
    if ".test." in name or not name.endswith((".sh", ".py")):
        continue
    text = open(os.path.join(sys.argv[1], name), encoding="utf-8").read()
    for token in TOKEN.findall(text):
        add(token)
    if not name.endswith(".py"):
        continue
    for node in ast.walk(ast.parse(text)):
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "join" \
                and isinstance(node.func.value, ast.Attribute) and node.func.value.attr == "path":
            args = [a.value if isinstance(a, ast.Constant) and isinstance(a.value, str) else "{}" for a in node.args]
            if args and re.search(EXT + r"$", args[-1]):
                add("/".join(args))
print("\n".join(sorted(found - NOT_IN_A_RUN)))
PY
for known in challenger/acceptance-check.json contact-sheet/shots.json evidence/x/acceptance-results.json \
  controller/issues/x.json coordinator/acceptance-rulings.json intent/acceptance.json; do
  grep -qxF -- "$known" "$RUN_PATHS" || { echo "the path scan missed $known" >&2; exit 1; }
done
make_run named-paths 30
while IFS= read -r f; do
  mkdir -p "$RUNS/named-paths/$(dirname "$f")"
  printf 'more than sixteen bytes of evidence\n' > "$RUNS/named-paths/$f"
done < "$RUN_PATHS"
mkdir -p "$RUNS/named-paths/evidence/api"
printf 'more than sixteen bytes of evidence\n' > "$RUNS/named-paths/evidence/api/payload.bin"
age_run named-paths 30
SMOKE_RETENTION_MAX_FILE_BYTES=16 bash "$SCRIPT" "$RUNS" --delete | jq -e '.oversizeFiles == 1' >/dev/null || {
  while IFS= read -r f; do [ -e "$RUNS/named-paths/$f" ] || echo "the size rule took $f" >&2; done < "$RUN_PATHS"
  exit 1; }
rm -rf "$RUNS/named-paths"

# --- 16. Every source kind protects, from every source given ----------------
OTHER="$FIXTURE_ROOT/other-gate"
mkdir -p "$OTHER"
for id in by-task by-develop by-publish by-hold by-ledger by-explicit-ledger unnamed; do make_run "$id" 30; done
printf '{"activeRunId":"by-task"}\n' > "$STATE_DIR/task-by-task-state.json"
printf '{"activeRunId":"by-develop"}\n' > "$OTHER/develop-state.json"
printf '{"runId":"by-publish"}\n' > "$OTHER/latest.json"
printf '{"runId":"by-hold"}\n' > "$OTHER/hold.json"
printf '{"runId":"by-ledger"}\n' > "$OTHER/handoff-ledger.jsonl"
printf '{"runId":"by-explicit-ledger"}\n' > "$OTHER/second.jsonl"
bash "$SCRIPT" --state-dir "$OTHER" --publish-file "$OTHER/latest.json" --hold-file "$OTHER/hold.json" \
  --hold-file "$OTHER/no-hold-now.json" --handoff-ledger "$OTHER/second.jsonl" "$RUNS" --delete |
  jq -e '.ok and .protected == 6 and .runsPruned == 1' >/dev/null || { echo "a named run was not protected" >&2; exit 1; }
[ -e "$RUNS/by-task/screenshots/shot-1.png" ] && [ ! -e "$RUNS/unnamed/screenshots/shot-1.png" ] ||
  { echo "the wrong runs were pruned" >&2; exit 1; }
rm -rf "$OTHER" "$RUNS"/by-* "$RUNS/unnamed" "$STATE_DIR/task-by-task-state.json"

# --- 17. A configured source that cannot be read refuses --delete -----------
make_run guarded 30
expect_refusal() { # <label> <args...>
  local label="$1" out
  shift
  out="$(bash "$SCRIPT" "$RUNS" --delete "$@")" && { echo "$label did not refuse --delete: $out" >&2; exit 1; }
  jq -e '.ok == false and (.unreadableSources | length == 1)' <<<"$out" >/dev/null || { echo "$label: $out" >&2; exit 1; }
  [ -e "$RUNS/guarded/screenshots/shot-1.png" ] || { echo "$label pruned anyway" >&2; exit 1; }
}
BAD="$FIXTURE_ROOT/bad.json"
expect_refusal "a missing state dir" --state-dir "$FIXTURE_ROOT/no-such-dir"
expect_refusal "a hold in a missing dir" --hold-file "$FIXTURE_ROOT/no-such-dir/hold.json"
printf 'not json\n' > "$BAD"; expect_refusal "a malformed hold" --hold-file "$BAD"
: > "$BAD"; expect_refusal "an empty verdict" --publish-file "$BAD"
printf '{"runId":[]}\n' > "$BAD"; expect_refusal "a verdict with a non-string run id" --publish-file "$BAD"
printf '{"runId":"a"}{"runId":"guarded"}\n' > "$BAD"; expect_refusal "a two-document hold" --hold-file "$BAD"
printf '{"activeRunId":' > "$STATE_DIR/pr-9-state.json"; expect_refusal "a torn state file"
rm -f "$STATE_DIR/pr-9-state.json"
printf '{"runID":"guarded"}\n' > "$BAD"; expect_refusal "a hold without runId" --hold-file "$BAD"
printf '{"runId":null}\n' > "$BAD"; expect_refusal "a hold with a null runId" --hold-file "$BAD"
mkfifo "$FIXTURE_ROOT/fifo.json"; expect_refusal "a hold that is not a regular file" --hold-file "$FIXTURE_ROOT/fifo.json"
rm -f "$STATE_DIR/pr-9-state.json"
rm -rf "$RUNS/guarded"

# --- 18. What could not be read or removed is reported, and fails the pass ---
make_run locked-run 30
make_run stuck-run 30
chmod 000 "$RUNS/locked-run/screenshots"
chmod 555 "$RUNS/stuck-run/screenshots"
if [ -w "$RUNS/stuck-run/screenshots" ]; then
  echo "skipping 18: this user ignores directory modes" >&2
else
  OUT="$(bash "$SCRIPT" "$RUNS" --delete)" && { echo "a failed pass exited 0: $OUT" >&2; exit 1; }
  jq -e '.ok == false and .unreadableRuns == 1 and .deleteFailures == 1 and .mediaFiles == 0' <<<"$OUT" >/dev/null || {
    echo "expected one unreadable run and one failed removal, got: $OUT" >&2; exit 1; }
fi
chmod 755 "$RUNS/locked-run/screenshots" "$RUNS/stuck-run/screenshots"
rm -rf "$RUNS/locked-run" "$RUNS/stuck-run"

# --- 19. A run root named like an option, or behind a symlink, is a path -----
DASH_CWD="$FIXTURE_ROOT/dash-cwd"
mkdir -p "$DASH_CWD/sibling/screenshots"
make_run inside 30
mv "$RUNS/inside" "$FIXTURE_ROOT/inside"
mkdir -p "$DASH_CWD/-depth"
mv "$FIXTURE_ROOT/inside" "$DASH_CWD/-depth/inside"
printf 'png' > "$DASH_CWD/sibling/screenshots/b.png"
find "$DASH_CWD/sibling" -exec touch -d '-30 days' {} +
(cd "$DASH_CWD" && bash "$SCRIPT" -depth --delete) | jq -e '.scanned == 1 and .runsPruned == 1' >/dev/null || {
  echo "a run root named -depth was not read as a path" >&2; exit 1; }
[ -e "$DASH_CWD/sibling/screenshots/b.png" ] || { echo "a run root named -depth pruned a sibling" >&2; exit 1; }
rm -rf "$DASH_CWD"
make_run linked-run 30
ln -s "$RUNS" "$FIXTURE_ROOT/runs-link"
bash "$SCRIPT" "$FIXTURE_ROOT/runs-link" --delete | jq -e '.scanned == 1 and .runsPruned == 1' >/dev/null || {
  echo "a symlinked run root was not scanned" >&2; exit 1; }
rm -rf "$FIXTURE_ROOT/runs-link" "$RUNS/linked-run"

# --- 20. A nanosecond inside the window is inside it ---------------
make_run fractional 30
printf '{}' > "$RUNS/fractional/lanes/B2.json"
CLOCK="$(date -u +%s)"
touch -d "@$((CLOCK - 14 * 86400)).000000001" "$RUNS/fractional/lanes/B2.json"
SHIM="$FIXTURE_ROOT/shim"
mkdir -p "$SHIM"
printf '#!/bin/sh\n[ "$2" = +%%s ] && { echo %s; exit 0; }\nexec /bin/date "$@"\n' "$CLOCK" > "$SHIM/date"
chmod +x "$SHIM/date"
PATH="$SHIM:$PATH" bash "$SCRIPT" "$RUNS" --delete | jq -e '.tooYoung == 1 and .runsPruned == 0' >/dev/null || {
  echo "a file one nanosecond inside the window did not keep its run" >&2; exit 1; }
rm -rf "$RUNS/fractional" "$SHIM"

# --- 21. A file rewritten after the quiet check is kept ----------------------
make_run woken-mid-scan 30
mkdir -p "$SHIM"
REAL_FIND="$(command -v find)"
cat > "$SHIM/find" <<SHIM_EOF
#!/bin/bash
"$REAL_FIND" "\$@"
rc=\$?
case " \$* " in *"%T@"*) touch "$RUNS/woken-mid-scan/screenshots/shot-1.png" ;; esac
exit \$rc
SHIM_EOF
chmod +x "$SHIM/find"
PATH="$SHIM:$PATH" bash "$SCRIPT" "$RUNS" --delete | jq -e '.mediaFiles == 1' >/dev/null || {
  echo "expected only the file still old to be removed" >&2; exit 1; }
[ -e "$RUNS/woken-mid-scan/screenshots/shot-1.png" ] || { echo "a file rewritten mid-scan was removed" >&2; exit 1; }
rm -rf "$RUNS/woken-mid-scan" "$SHIM"

# --- 22. A failed guard command never lets a run through ----------------------
make_run held-by-guard 30
printf '{"activeRunId":"held-by-guard"}\n' > "$STATE_DIR/pr-4-state.json"
make_run plain 30
for broken in grep awk; do
  mkdir -p "$SHIM"
  if [ "$broken" = grep ]; then
    printf '#!/bin/sh\ncase "$*" in *qxF*) exit 2 ;; esac\nexec /bin/grep "$@"\n' > "$SHIM/grep"
  else
    printf '#!/bin/sh\ncase "$*" in *NR*) exit 2 ;; esac\nexec /usr/bin/awk "$@"\n' > "$SHIM/awk"
  fi
  chmod +x "$SHIM/$broken"
  PATH="$SHIM:$PATH" bash "$SCRIPT" "$RUNS" --delete >/dev/null && { echo "a failing $broken exited 0" >&2; exit 1; }
  [ -e "$RUNS/held-by-guard/screenshots/shot-1.png" ] && [ -e "$RUNS/plain/screenshots/shot-1.png" ] ||
    { echo "a failing $broken let a run be pruned" >&2; exit 1; }
  rm -rf "$SHIM"
done
rm -f "$STATE_DIR/pr-4-state.json"
rm -rf "$RUNS/held-by-guard" "$RUNS/plain"

# --- 23. Symlinks never carry a removal outside the root ---------------------
OUTSIDE="$FIXTURE_ROOT/outside"
make_run swapped 30
mkdir -p "$OUTSIDE/victim/screenshots" "$SHIM"
printf 'png' > "$OUTSIDE/victim/screenshots/keep.png"
find "$OUTSIDE" -exec touch -d '-30 days' {} +
cat > "$SHIM/find" <<SHIM_EOF
#!/bin/bash
case " \$* " in *" -delete "*)
  [ -L "$RUNS/swapped" ] || { mv "$RUNS/swapped" "$FIXTURE_ROOT/moved"; ln -s "$OUTSIDE/victim" "$RUNS/swapped"; } ;;
esac
exec "$REAL_FIND" "\$@"
SHIM_EOF
chmod +x "$SHIM/find"
PATH="$SHIM:$PATH" bash "$SCRIPT" "$RUNS" --delete >/dev/null || true
[ -L "$RUNS/swapped" ] || { echo "fixture: the run was not swapped" >&2; exit 1; }
[ -e "$OUTSIDE/victim/screenshots/keep.png" ] || { echo "a run swapped for a symlink carried a removal outside the root" >&2; exit 1; }
rm -rf "$SHIM" "$RUNS/swapped" "$FIXTURE_ROOT/moved"
ln -s "$OUTSIDE" "$FIXTURE_ROOT/root-link"
if bash "$SCRIPT" "$FIXTURE_ROOT/root-link" --real-root --delete >/dev/null; then
  echo "--real-root accepted a symlinked root" >&2; exit 1
fi
[ -e "$OUTSIDE/victim/screenshots/keep.png" ] || { echo "--real-root pruned through a symlink" >&2; exit 1; }
rm -rf "$OUTSIDE" "$FIXTURE_ROOT/root-link"

# --- 24. Only a directory holding a run's record is a run --------------------
ORDINARY="$FIXTURE_ROOT/ordinary"
mkdir -p "$ORDINARY/workgroup/photos" "$ORDINARY/install/nested" "$ORDINARY/linked" "$ORDINARY/empty"
printf 'png' > "$ORDINARY/workgroup/photos/a.png"
printf 'record' > "$ORDINARY/install/nested/run-record.md"
printf 'png' > "$ORDINARY/install/b.png"
ln -s "$ORDINARY/install/nested/run-record.md" "$ORDINARY/linked/run-record.md"
printf 'png' > "$ORDINARY/linked/c.png"
find "$ORDINARY" -exec touch -h -d '-90 days' {} +
SMOKE_RETENTION_MAX_FILE_BYTES=1 SMOKE_RETENTION_RECORD_DAYS=30 bash "$SCRIPT" "$ORDINARY" --delete |
  jq -e '.ok and .scanned == 4 and .notRuns == 4 and .runsPruned == 0' >/dev/null || {
  echo "ordinary directories were treated as runs" >&2; exit 1; }
[ -e "$ORDINARY/workgroup/photos/a.png" ] && [ -e "$ORDINARY/install/b.png" ] && [ -e "$ORDINARY/linked/c.png" ] &&
  [ -d "$ORDINARY/empty" ] || { echo "an ordinary directory was pruned" >&2; exit 1; }
rm -rf "$ORDINARY"
make_run contract-only 30
mv "$RUNS/contract-only/run-record.md" "$RUNS/contract-only/completion-contract.json"
bash "$SCRIPT" "$RUNS" --delete | jq -e '.notRuns == 0 and .runsPruned == 1' >/dev/null
rm -rf "$RUNS/contract-only"

# --- 25. An emptied run keeps its directory ----------------------------------
mkdir -p "$RUNS/emptied/clips"
printf '# run record\n' > "$RUNS/emptied/run-record.md"
age_run emptied 30
SMOKE_RETENTION_MEDIA_EXTENSIONS=md bash "$SCRIPT" "$RUNS" --delete | jq -e '.mediaFiles == 1 and .emptyDirsRemoved == 1' >/dev/null
[ -d "$RUNS/emptied" ] && [ ! -e "$RUNS/emptied/clips" ] || { echo "an emptied run lost its directory" >&2; exit 1; }
rm -rf "$RUNS/emptied"

# --- 26. A configured source error refuses --delete under --unprotected too ---
make_run guarded 30
for flag in --state-dir --publish-file --hold-file; do
  if bash "$SCRIPT" "$RUNS" --delete --unprotected "$flag" "$FIXTURE_ROOT/no-such-dir/x" >/dev/null; then
    echo "--unprotected overrode a bad $flag" >&2; exit 1
  fi
done
expect_state_refusal() { # <label>
  local out
  out="$(bash "$SCRIPT" "$RUNS" --delete)" && { echo "$1 did not refuse --delete: $out" >&2; exit 1; }
  jq -e '.unreadableSources | length == 1' <<<"$out" >/dev/null || { echo "$1: $out" >&2; exit 1; }
}
printf '{"activeRunID":"guarded"}\n' > "$STATE_DIR/pr-9-state.json"
expect_state_refusal "a state file without activeRunId"
printf '{"activeRunId":""}\n' > "$STATE_DIR/pr-9-state.json"
expect_state_refusal "a state file with an empty activeRunId"
printf '{"activeRunId":null}\n' > "$STATE_DIR/real.json"
ln -s real.json "$STATE_DIR/linked"
mv "$STATE_DIR/linked" "$STATE_DIR/pr-9-state.json"
expect_state_refusal "a symlinked state file"
rm -f "$STATE_DIR/pr-9-state.json" "$STATE_DIR/real.json"
printf '{"runID":"guarded"}\n' > "$STATE_DIR/handoff-ledger.jsonl"
expect_state_refusal "a ledger object without runId"
printf '{"runId":7}\n' > "$STATE_DIR/handoff-ledger.jsonl"
expect_state_refusal "a ledger object with a non-string runId"
rm -f "$STATE_DIR/handoff-ledger.jsonl"
ln -s "$STATE_DIR" "$FIXTURE_ROOT/state-link"
printf '{"runId":"guarded"}\n' > "$FIXTURE_ROOT/hold.json"
ln -s "$FIXTURE_ROOT/hold.json" "$FIXTURE_ROOT/hold-link.json"
for bad in "--state-dir $FIXTURE_ROOT/state-link" "--hold-file $FIXTURE_ROOT/hold-link.json" "--handoff-ledger $FIXTURE_ROOT/hold-link.json"; do
  # shellcheck disable=SC2086
  expect_refusal "a symlinked source ($bad)" $bad
done
[ -e "$RUNS/guarded/screenshots/shot-1.png" ] || { echo "a refused pass pruned" >&2; exit 1; }
rm -f "$FIXTURE_ROOT/state-link" "$FIXTURE_ROOT/hold.json" "$FIXTURE_ROOT/hold-link.json"
rm -rf "$RUNS/guarded"

# --- 27. A hold raised during the pass protects a run not yet reached ---------
make_run aaa-first 30
make_run zzz-held 30
mkdir -p "$SHIM" "$FIXTURE_ROOT/holds"
cat > "$SHIM/find" <<SHIM_EOF
#!/bin/bash
"$REAL_FIND" "\$@"
rc=\$?
case " \$* " in *"./aaa-first "*-delete*)
  printf '%s\n' "\$(cat "$FIXTURE_ROOT/next-hold")" > "$FIXTURE_ROOT/holds/.tmp"
  mv "$FIXTURE_ROOT/holds/.tmp" "$FIXTURE_ROOT/holds/hold.json" ;;
esac
exit \$rc
SHIM_EOF
chmod +x "$SHIM/find"
printf '{"runId":"zzz-held"}' > "$FIXTURE_ROOT/next-hold"
PATH="$SHIM:$PATH" bash "$SCRIPT" "$RUNS" --delete --hold-file "$FIXTURE_ROOT/holds/hold.json" |
  jq -e '.protected == 1 and .runsPruned == 1' >/dev/null || { echo "a hold raised mid-pass was not seen" >&2; exit 1; }
[ -e "$RUNS/zzz-held/screenshots/shot-1.png" ] || { echo "a run held mid-pass was pruned" >&2; exit 1; }
rm -rf "$RUNS/aaa-first" "$FIXTURE_ROOT/holds"
make_run aaa-first 30
mkdir -p "$FIXTURE_ROOT/holds"
printf 'torn' > "$FIXTURE_ROOT/next-hold"
OUT="$(PATH="$SHIM:$PATH" bash "$SCRIPT" "$RUNS" --delete --hold-file "$FIXTURE_ROOT/holds/hold.json")" && {
  echo "a source torn mid-pass exited 0: $OUT" >&2; exit 1; }
jq -e '.ok == false and .aborted != null' <<<"$OUT" >/dev/null
[ -e "$RUNS/zzz-held/screenshots/shot-1.png" ] || { echo "the pass went on past a torn source" >&2; exit 1; }
rm -rf "$SHIM" "$RUNS/aaa-first" "$RUNS/zzz-held" "$FIXTURE_ROOT/holds" "$FIXTURE_ROOT/next-hold"

# --- 28. A state file rewritten in place protects a run not yet reached --------
make_run aaa-first 30
make_run zzz-claimed 30
printf '{"activeRunId":null}\n' > "$STATE_DIR/pr-6-state.json"
touch -d '-1 day' "$STATE_DIR" "$STATE_DIR/pr-6-state.json"
mkdir -p "$SHIM"
cat > "$SHIM/find" <<SHIM_EOF
#!/bin/bash
"$REAL_FIND" "\$@"
rc=\$?
case " \$* " in *"./aaa-first "*-delete*)
  printf '{"activeRunId":"zzz-claimed"}\n' > "$STATE_DIR/pr-6-state.json"
  touch -d '-1 day' "$STATE_DIR" ;;
esac
exit \$rc
SHIM_EOF
chmod +x "$SHIM/find"
PATH="$SHIM:$PATH" bash "$SCRIPT" "$RUNS" --delete | jq -e '.protected == 1 and .runsPruned == 1' >/dev/null || {
  echo "a state file rewritten in place mid-pass was not seen" >&2; exit 1; }
[ -e "$RUNS/zzz-claimed/screenshots/shot-1.png" ] || { echo "a run claimed mid-pass was pruned" >&2; exit 1; }
rm -rf "$SHIM" "$RUNS/aaa-first" "$RUNS/zzz-claimed" "$STATE_DIR/pr-6-state.json"

# --- 29. A source repaired mid-pass is still reported -------------------------
make_run aaa-first 30
make_run bbb-second 30
mkdir -p "$SHIM" "$FIXTURE_ROOT/holds"
printf 'torn' > "$FIXTURE_ROOT/holds/hold.json"
cat > "$SHIM/find" <<SHIM_EOF
#!/bin/bash
"$REAL_FIND" "\$@"
rc=\$?
case " \$* " in *"./aaa-first "*-newermt*) printf '{"runId":"bbb-second"}\n' > "$FIXTURE_ROOT/holds/hold.json" ;; esac
exit \$rc
SHIM_EOF
chmod +x "$SHIM/find"
PATH="$SHIM:$PATH" bash "$SCRIPT" "$RUNS" --hold-file "$FIXTURE_ROOT/holds/hold.json" > "$FIXTURE_ROOT/repaired.json"
jq -e '.dryRun and .protected == 1 and (.protectionSources.unreadableSources | length == 1)' "$FIXTURE_ROOT/repaired.json" >/dev/null || {
  echo "a source repaired mid-pass was not reported: $(cat "$FIXTURE_ROOT/repaired.json")" >&2; exit 1; }
rm -rf "$SHIM" "$RUNS/aaa-first" "$RUNS/bbb-second" "$FIXTURE_ROOT/holds" "$FIXTURE_ROOT/repaired.json"

# --- 30. Each way a source changes mid-pass protects a run not yet reached -----
SRC="$FIXTURE_ROOT/sources"
mid_pass() { # <label> <command run after the first run's removal> <args...>
  local label="$1"
  printf '%s\n' "$2" > "$FIXTURE_ROOT/mid-pass.sh"
  shift 2
  make_run aaa-first 30
  make_run zzz-named 30
  mkdir -p "$SHIM"
  cat > "$SHIM/find" <<SHIM_EOF
#!/bin/bash
"$REAL_FIND" "\$@"
rc=\$?
case " \$* " in *"./aaa-first "*-delete*-printf*%s*) bash "$FIXTURE_ROOT/mid-pass.sh" ;; esac
exit \$rc
SHIM_EOF
  chmod +x "$SHIM/find"
  find "$SRC" "$STATE_DIR" -exec touch -d '-1 day' {} +
  PATH="$SHIM:$PATH" bash "$SCRIPT" "$RUNS" --delete "$@" | jq -e '.ok and .protected == 1 and .runsPruned == 1' >/dev/null ||
    { echo "$label was not seen mid-pass" >&2; exit 1; }
  [ -e "$RUNS/zzz-named/screenshots/shot-1.png" ] || { echo "$label: the run it names was pruned" >&2; exit 1; }
  rm -rf "$SHIM" "$RUNS/aaa-first" "$RUNS/zzz-named" "$FIXTURE_ROOT/mid-pass.sh"
}
reset_sources() {
  rm -rf "$SRC" "$STATE_DIR/handoff-ledger.jsonl" "$STATE_DIR/pr-6-state.json"
  mkdir -p "$SRC"
  printf '{"runId":"other"}\n' | tee "$SRC/ledger.jsonl" "$SRC/latest.json" "$SRC/hold.json" "$STATE_DIR/handoff-ledger.jsonl" >/dev/null
}
NAMED='{"runId":"zzz-named"}'
reset_sources
mid_pass "a state dir's ledger append" "printf '%s\n' '$NAMED' >> '$STATE_DIR/handoff-ledger.jsonl'"
reset_sources
mid_pass "an explicit ledger's append" "printf '%s\n' '$NAMED' >> '$SRC/ledger.jsonl'" --handoff-ledger "$SRC/ledger.jsonl"
reset_sources
mid_pass "a published verdict" "printf '%s\n' '$NAMED' > '$SRC/latest.json'" --publish-file "$SRC/latest.json"
reset_sources
OLD_RENAME="printf '%s\n' '$NAMED' > '$SRC/.tmp'; touch -d '-1 day' '$SRC/.tmp'; mv '$SRC/.tmp'"
mid_pass "an old-dated hold renamed into place" "$OLD_RENAME '$SRC/hold.json'" --hold-file "$SRC/hold.json"
reset_sources
mid_pass "an old-dated state file renamed into place" \
  "printf '%s\n' '{\"activeRunId\":\"zzz-named\"}' > '$STATE_DIR/.tmp'; touch -d '-1 day' '$STATE_DIR/.tmp'; mv '$STATE_DIR/.tmp' '$STATE_DIR/pr-6-state.json'"
rm -rf "$SRC" "$STATE_DIR/handoff-ledger.jsonl" "$STATE_DIR/pr-6-state.json"

# --- 31. A failed count fails the pass ---------------------------------------
make_run counted 30
mkdir -p "$SHIM"
printf '#!/bin/sh\ncase "$*" in *"n++"*) echo 0 0; exit 2 ;; esac\nexec /usr/bin/awk "$@"\n' > "$SHIM/awk"
chmod +x "$SHIM/awk"
OUT="$(PATH="$SHIM:$PATH" bash "$SCRIPT" "$RUNS" --delete)" && { echo "a failed count exited 0: $OUT" >&2; exit 1; }
jq -e '.ok == false and .deleteFailures == 1' <<<"$OUT" >/dev/null
rm -rf "$SHIM" "$RUNS/counted"

echo "smoke evidence retention tests passed"
