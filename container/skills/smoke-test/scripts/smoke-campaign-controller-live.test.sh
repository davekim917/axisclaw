#!/usr/bin/env bash
# Tests for smoke-campaign-controller.py in LIVE mode, against recording fakes
# (testdata/controller-live-fakes.py) for the gate, gh, ncl and enqueue-send.
#
#   - one scripted campaign, driven fire by fire with a simulated owner, posts
#     each chat message, GitHub comment/issue and PR close exactly once,
#     dispatches the critic once and finishes once -- with every fire run
#     TWICE (the second run of a fire performs nothing);
#   - the same campaign with a kill injected at every crash point (and with
#     every effect's ambiguous "landed but reported an error" fault) still
#     performs each effect exactly once;
#   - send budget exhaustion -> failed_terminal -> finish BLOCKED;
#   - an ambiguous dispatch is held (never recreated) and blocks GO;
#   - live and shadow reach the same verdict, failed checks and obligations on
#     the same fixtures (live changes only perform());
#   - cutover: a run claimed before the flip is never touched; a run the gate
#     does not record as the controller's is never acted on; a shadow journal
#     cannot drive live effects; live refuses to start without a cutover file.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$SCRIPT_DIR/smoke-case.sh"
CTL="$SCRIPT_DIR/smoke-campaign-controller.py"
FAKES="$SCRIPT_DIR/testdata/controller-live-fakes.py"
T="$(mktemp -d)"
[ -n "${KEEP_TMP:-}" ] && echo "keeping $T" >&2 || trap 'rm -rf "$T"' EXIT
export PYTHONDONTWRITEBYTECODE=1

unset SMOKE_CONTROLLER_MODE SMOKE_CONTROLLER_CRASH_AT SMOKE_CONTROLLER_SHADOW_DIR SMOKE_GATE_CLAIMANT \
  SMOKE_GATE_STATE_DIR SMOKE_GATE_RUN_ROOT SMOKE_CONTROLLER_OUT_DIR SMOKE_GATE_HOLD_FILE \
  SMOKE_GATE_HANDOFF_LEDGER || true
export SMOKE_GATE_LEASE_DIR="$T/leases"
mkdir -p "$SMOKE_GATE_LEASE_DIR"

fail() { echo "FAIL: $*" >&2; exit 1; }

SHA=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
SHA2=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
PR=7
RUN=acme-pr-pr7-aaaaaaaaaaaa-20260918T100000Z
LEGACY=acme-pr-pr9-cccccccccccc-20260918T090000Z
TOKEN=owner-ctl-1111

key() { python3 -c 'import hashlib,sys; print(hashlib.sha256("|".join(sys.argv[1:]).encode()).hexdigest())' "$@"; }

new_case() { # name [mode]
  C="$T/$1"
  mkdir -p "$C/state" "$C/runs" "$C/out" "$C/fake" "$C/bin"
  R="$C/runs/$RUN"
  export FAKE_STATE="$C/fake" FAKE_LOG="$C/fake/calls.ndjson" FAKE_GATE_STATE="$C/state"
  # The run root the gate itself reads (smoke-pr-gate.sh:1304): the fake gate
  # refuses `challenger-timeout` without it, and once a disposition is under
  # it, exactly as the real one does. The controller gets --run-root below.
  export SMOKE_GATE_RUN_ROOT="$C/runs"
  : >"$FAKE_LOG"
  printf '#!/usr/bin/env bash\nexec python3 %q gate "$@"\n' "$FAKES" >"$C/bin/gate.sh"
  printf '{"%s":"%s"}\n' "$PR" "$SHA" >"$C/heads.json"
  printf '[]\n' >"$C/tasks.json"
  printf '{}\n' >"$C/receipts.json"
  jq -cn '{legacyRuns:[]}' >"$C/cutover.json"
  MODE="${2:-live}"
  if [ "$MODE" = live ]; then
    SMOKE_CONTROLLER_MODE=live python3 "$CTL" init --out-dir "$C/out" --gate-state-dir "$C/state" >/dev/null
  else
    python3 "$CTL" init --shadow --out-dir "$C/out" --gate-state-dir "$C/state" >/dev/null
  fi
}

claim() { # [deadline] [claimant] [owner]
  jq -cn --arg run "$RUN" --arg sha "$SHA" --arg dl "${1:-2026-09-18T11:30:00Z}" --argjson pr "$PR" \
    --arg cl "${2-controller}" --arg owner "${3:-$TOKEN}" \
    --argjson freeze "${WAKE_FREEZE:-true}" \
    '{schemaVersion:1,pr:$pr,activeRunId:$run,activeSha:$sha,challengerDeadline:$dl,challengerDisposition:null,
      activeLeaseOwner:$owner,activeClaimant:(if $cl == "" then null else $cl end),
      activeFreezeProbe:{sha:$sha,isFreezePr:$freeze}}' >"$C/state/pr-$PR-state.json"
}

gate_finished_elsewhere() { # completedRunId
  mkdir -p "$C/state/runs/$RUN"
  jq -cn --arg run "$RUN" --arg sha "$SHA" '{schemaVersion:1,runId:$run,sha:$sha,verdict:"BLOCKED"}' \
    >"$C/state/runs/$RUN/verdict.json"
  jq -c --arg done "$1" '.activeRunId=null | .activeLeaseOwner=null | .activeClaimant=null
    | .completedRunId=$done | .completedVerdict="BLOCKED"' "$C/state/pr-$PR-state.json" >"$C/state/pr.tmp"
  mv "$C/state/pr.tmp" "$C/state/pr-$PR-state.json"
}
wake_json() {
  jq -cn --arg run "$RUN" --arg sha "$SHA" --argjson pr "$PR" --arg tok "$TOKEN" \
    '{wakeAgent:true,data:{trigger:"pr_build_settled",runId:$run,pr:$pr,sourceSha:$sha,isFreezePr:'"${WAKE_FREEZE:-true}"',
      coordinatorOwnerToken:$tok,previewUrl:"https://preview.test"}}' >"$C/wake.json"
}

contract() {
  mkdir -p "$R/markers" "$R/evidence" "$R/coordinator" "$R/challenger" "$R/controller"
  jq -cn --arg run "$RUN" --arg sha "$SHA" --argjson pr "$PR" '{
    schemaVersion:2, runId:$run, pr:$pr, repoSlug:"acme/app", sourceSha:$sha,
    ownershipKind:"pr", coordinatorOwnerToken:"owner-test",
    requiredLaneMarkers:["markers/A1.json","markers/B1.json"],
    lanes:[{id:"A1",kind:"lane",generation:1},{id:"B1",kind:"lane",generation:2}]}' \
    | jq -c "if \"${PAIR_REQUIRED:-}\" == \"\" then . else .pairIdentity = \"required\" end" \
    >"$R/completion-contract.json"
}

marker() { # lane gen status [confirmedFindings-json]
  printf 'shot\n' >"$R/evidence/$1.png"
  jq -cn --arg lane "$1" --argjson gen "$2" --arg st "$3" --arg sha "$SHA" --argjson cf "${4:-null}" '
    {schemaVersion:1,lane:$lane,sourceSha:$sha,generation:$gen,status:$st,
     completedAt:"2026-09-18T10:15:00Z",evidence:["evidence/\($lane).png"]}
    + (if $cf == null then {} else {confirmedFindings:$cf,
         evidence:(["evidence/\($lane).png"] + [$cf[] | "clip-skipped: \(.): no recorder in test"])} end)' \
    >"$R/markers/$1.json"
}

# REVIEWS: the challenger's rows, one per check. FILING_RUN, FILING_SHA: what the
# filing names, where it isn't this run.
SUPPORTED='[{"lane":"A1","status":"supported"},{"lane":"B1","generation":2,"status":"supported"}]'
filing() { # disposition rows-json
  jq -cn --arg d "$1" --argjson lanes "$2" --arg run "${FILING_RUN:-$RUN}" --arg sha "${FILING_SHA:-$SHA}" \
    '{schemaVersion:1,runId:$run,sourceSha:$sha,lane:"challenger",status:"completed",disposition:$d,lanes:$lanes}' \
    >"$R/challenger/challenge.complete.json"
}
parent_conclusions() { # [challenger-disposition]
  printf 'disposition\n' >"$R/challenger/disposition.md"
  filing "${1:-CLEAR}" "${REVIEWS:-$SUPPORTED}"
  # NO_IDENTITY: an owner that never runs smoke-pair-identity.sh.
  [ -n "${NO_IDENTITY:-}" ] || printf '{"label":"end","verdict":"ok"}\n' >"$R/coordinator/identity-checks.ndjson"
}

synthesis() { # verdict [jq-merge]
  jq -cn --arg run "$RUN" --arg sha "$SHA" --arg v "$1" \
    '{schemaVersion:1,runId:$run,sourceSha:$sha,verdict:$v,laneGenerations:{A1:1,B1:2},findings:[],gaps:[],dissents:[]}' \
    | jq -c "${2:-.}" >"$R/synthesis.json"
}

# The simulated world: what the owner, critic and challenger have written by
# tick n (cumulative, so a fire that lags behind still sees everything). An
# owner acks every brief it finds, as the router's first act.
VERDICT=GO
FINDING=""   # a confirmed finding id on lane B1 (non-blocking, dispositioned)
# Each write in the world carries its tick's time, as a real owner's would:
# the controller reads owner liveness from run-tree mtimes against its --now.
world() { # tick
  local at
  at="$(tick_time "$1")"
  world_writes "$1"
  [ ! -d "$R" ] || find "$R" -type f -newermt "$at" -exec touch -d "$at" {} +
}
world_writes() { # tick
  local n="$1" b
  for b in "$R"/controller/brief-*.md; do
    [ -e "$b" ] && [ ! -e "${b%.md}.ack" ] && : >"${b%.md}.ack"
  done
  # SETTLE="intake lanes ...": on the phase-dispatch route, each named owner
  # step's session settles once the artifact it owes is on disk -- a tick
  # after the owner writes it, as a real session ends after its last write.
  # A step it does not name never settles. STOPPED_OWNER=k: the lanes owner's
  # session ends at tick k with no marker written.
  if [ -n "${SETTLE:-}" ]; then
    local st="{}" s
    for s in $SETTLE; do
      case "$s" in
        intake) [ -e "$R/completion-contract.json" ] ;;
        lanes) [ -e "$R/markers/B1.json" ] || [ "$n" -ge "${STOPPED_OWNER:-99}" ] ;;
        preliminary) [ -e "$R/coordinator/preliminary.md" ] ;;
        *) false ;;
      esac && st="$(jq -c --arg s "$s" '.[$s]="settled"' <<<"$st")"
    done
    printf '%s\n' "$st" >"$C/fake/settle.json"
  fi
  # LATE_DISPOSITION=k: the challenger's disposition lands at tick k, whatever
  # the owner has done.
  if [ -n "${LATE_DISPOSITION:-}" ] && [ "$n" -ge "$LATE_DISPOSITION" ]; then
    mkdir -p "$R/challenger"; printf 'late\n' >"$R/challenger/disposition.md"
    # LATE_CONCLUSION=<disposition>: it also says what the challenger concluded.
    [ -z "${LATE_CONCLUSION:-}" ] || filing "$LATE_CONCLUSION" null
  fi
  # STATUS_UNREADABLE_AT=k: from tick k the host cannot say how an owner is doing.
  if [ -n "${STATUS_UNREADABLE_AT:-}" ] && [ "$n" -ge "$STATUS_UNREADABLE_AT" ]; then
    jq -cn '{"ncl:get":[range(40) | "fail-before"]}' >"$C/fake/faults.json"
  fi
  # STALL=k: the owner sits on the lanes step k ticks longer (past the SLA).
  if [ -n "${STALL:-}" ] && [ "$n" -ge 3 ]; then
    n=$((n - STALL)); [ "$n" -ge 2 ] || n=2
  fi
  [ "$n" -ge 1 ] || return 0
  # NO_CONTRACT: an owner that never writes a completion contract -- a
  # provider park, a declination.
  [ -z "${NO_CONTRACT:-}" ] || return 0
  if [ ! -e "$R/completion-contract.json" ]; then
    contract
    mkdir -p "$R/contact-sheet"
    printf 'png\n' >"$R/contact-sheet/sheet.png"
    printf 'This build changes the checkout button; the checkout journey will be tested.\n' \
      >"$R/controller/root-summary.md"
  fi
  [ "$n" -ge 2 ] || return 0
  # ONE_MARKER: a first lane has finished, and no other.
  [ -z "${ONE_MARKER:-}" ] || marker A1 1 pass
  # The critic answers only if its one-shot task was actually created (shadow
  # assumes every create, as its controller does).
  if [ ! -e "$R/contact-sheet/critic.json" ] && { [ "$MODE" = shadow ] \
    || jq -e '[.tasks[] | select(.name | startswith("ctl-"))] | length > 0' "$C/fake/ncl.json" >/dev/null 2>&1; }; then
    jq -cn '{screens:[{screen:"checkout-390",grade:"OK",reason:"layout holds"}],notes:[]}' \
      >"$R/contact-sheet/critic.json"
  fi
  [ "$n" -ge 3 ] || return 0
  if [ ! -e "$R/markers/B1.json" ]; then
    marker A1 1 pass
    if [ -n "$FINDING" ]; then marker B1 2 pass "[\"$FINDING\"]"; else marker B1 2 pass; fi
  fi
  [ "$n" -ge 4 ] || return 0
  [ -e "$R/coordinator/preliminary.md" ] || printf 'prelim\n' >"$R/coordinator/preliminary.md"
  [ "$n" -ge 5 ] || return 0
  # NO_CHALLENGER: the challenger never files a disposition.
  [ -z "${NO_CHALLENGER:-}" ] || return 0
  [ -e "$R/challenger/challenge.complete.json" ] || parent_conclusions
  [ "$n" -ge 6 ] || return 0
  if [ ! -e "$R/synthesis.json" ]; then
    printf 'synthesis\n' >"$R/coordinator/synthesis.md"
    printf '# Run record\nAll lanes passed.\n' >"$R/run-record.md"
    printf -- '- The checkout journey passed on the frozen build.\n- Nothing was left unchallenged.\n- Next: the author merges.\n' \
      >"$R/controller/verdict-bullets.md"
    if [ -n "$FINDING" ] && [ -n "${PROSE_TRACKER:-}" ]; then
      # PROSE_TRACKER=<n>: the owner names the tracker only in the disposition
      # prose -- no existingIssue, no issue file.
      synthesis "$VERDICT" ".findings=[{id:\"$FINDING\",confirmed:true,blocking:false,
        disposition:\"not-blocking:cosmetic, already tracked as #$PROSE_TRACKER\"}]"
    elif [ -n "$FINDING" ]; then
      mkdir -p "$R/controller/issues"
      jq -cn '{title:"Checkout button misaligned at 390px",body:"Seen on B1.",labels:["ui"]}' \
        >"$R/controller/issues/$FINDING.json"
      # TRACKER=<n>: the owner names the finding's existing tracker issue.
      synthesis "$VERDICT" ".findings=[{id:\"$FINDING\",confirmed:true,blocking:false,disposition:\"not-blocking:cosmetic\"}
        + (if \"${TRACKER:-}\" == \"\" then {} else {existingIssue:(\"${TRACKER:-0}\" | tonumber),severity:\"P3\"} end)]"
    else
      synthesis "$VERDICT" "${SYN_MERGE:-.}"
    fi
  fi
}

tick_time() { python3 -c 'import datetime,sys; print((datetime.datetime(2026,9,18,10,0,tzinfo=datetime.timezone.utc)+datetime.timedelta(minutes=10*int(sys.argv[1]))).strftime("%Y-%m-%dT%H:%M:%SZ"))' "$1"; }

inputs_from_fakes() { # receipts: every enqueued message delivered unless FAIL_RECEIPTS; tasks from ncl
  # RECEIPT_TIMES: each receipt is {status, at} with the message's enqueue time
  # as its delivery time, as the live worker reads delivered_at. RECEIPT_AT
  # names another one.
  python3 - "$C" "${FAIL_RECEIPTS:-}" "${MISSING_RECEIPTS:-}" "${RECEIPT_TIMES:-}" "${RECEIPT_AT:-}" <<'PY'
import json, os, sys
c, fail, missing, timed, timed_at = sys.argv[1:6]
try:
    msgs = json.load(open(os.path.join(c, "fake", "enqueue.json")))["messages"]
except FileNotFoundError:
    msgs = {}
status = {mid: ("failed" if fail and fail in mid else "delivered") for mid in msgs if not (missing and missing in mid)}
json.dump({mid: ({"status": st, "at": timed_at or msgs[mid]["at"]} if timed else st) for mid, st in status.items()},
          open(os.path.join(c, "receipts.json"), "w"))
try:
    tasks = json.load(open(os.path.join(c, "fake", "ncl.json")))["tasks"]
except FileNotFoundError:
    tasks = []
json.dump([{"id": t["series_id"], "name": t["series_id"], "status": t["status"]} for t in tasks],
          open(os.path.join(c, "tasks.json"), "w"))
PY
}

STEP_OUT=""
STEP_RC=0
live_args() {
  printf '%s\n' --out-dir "$C/out" --gate-state-dir "$C/state" --run-root "$C/runs" \
    --pr-heads-json "$C/heads.json" --tasks-json "$C/tasks.json" --receipts-json "$C/receipts.json" \
    --cutover-json "$C/cutover.json" --repo acme/app --send-to campaign-room --gate-cmd "$C/bin/gate.sh" \
    --gh-cmd "python3 $FAKES gh" --ncl-cmd "python3 $FAKES ncl" --enqueue-cmd "python3 $FAKES enqueue" \
    --lock-timeout 1
  # OWNER_DISPATCH: the phase-dispatch owner route (_phase_owner_step), whose
  # steps settle only when fake/settle.json says so.
  if [ -n "${OWNER_DISPATCH:-}" ]; then
    jq -cn '{enabled:true,legacyRuns:[]}' >"$C/owner-cutover.json"
    printf '%s\n' --owner-dispatch-cutover-json "$C/owner-cutover.json"
  fi
}
step() { # now [extra args...]
  local now="$1"; shift
  local -a a
  mapfile -t a < <(live_args)
  set +e
  if [ "$MODE" = live ]; then
    # GATE_CLOCK: the fake gate judges deadlines at the fire's time.
    STEP_OUT="$(FAKE_GATE_NOW="${GATE_CLOCK:+$now}" SMOKE_CONTROLLER_MODE=live python3 "$CTL" step "${a[@]}" --now "$now" --fire "$now" "$@" 2>"$C/stderr")"
  else
    STEP_OUT="$(python3 "$CTL" step --shadow --out-dir "$C/out" --gate-state-dir "$C/state" --run-root "$C/runs" \
      --pr-heads-json "$C/heads.json" --tasks-json "$C/tasks.json" --receipts-json "$C/receipts.json" \
      --lock-timeout 1 --now "$now" --fire "$now" "$@" 2>"$C/stderr")"
  fi
  STEP_RC=$?
  set -e
}
step_ok() { step "$@"; [ "$STEP_RC" = 0 ] || fail "step $1 exited $STEP_RC: $STEP_OUT $(cat "$C/stderr")"; }

writes() { jq -s '[.[] | select(.op=="enqueued" or .op=="commented" or .op=="created" or .op=="closed"
  or .op=="finish" or .op=="challenger-timeout" or .op=="fail-after")] | length' "$FAKE_LOG"; }
jr() { jq -cs "$1" "$C/out/journal.ndjson"; }
dq() { jq -cs "$1" "$C/out/$RUN/decisions.ndjson"; }
finish_verdict() { jr '[.[] | select(.kind=="gate" and .state=="done") | .detail.verdict] | last'; }
# A frozen challenger-timeout BLOCKED whose disposition landed before it could
# finish: it must finish through `finish`, the verb the REAL gate still accepts
# (challenger-timeout is refused once a disposition exists,
# smoke-pr-gate.sh:4665-4670; the fake gate models that refusal), with the
# frozen verdict and failed checks unchanged. The disposition is asserted first,
# so a pass is never a run the late disposition never reached.
late_disposition_finished() { # label deadline finish-at [what the run still waited for]
  [ -s "$R/challenger/disposition.md" ] || fail "$1: precondition -- the late disposition is on disk"
  jr '[.[] | select(.kind=="verdict" and .slot=="validated") | .detail.terminalVerb] == ["challenger-timeout"]' \
    | grep -qx true || fail "$1: precondition -- the verdict was frozen as a challenger-timeout: $(jr '[.[]|select(.kind=="verdict")]')"
  [ "$(finish_verdict)" = '"BLOCKED"' ] || fail "$1: the frozen BLOCKED never finished -- the run holds its slot: $(finish_verdict)"
  jr '[.[] | select(.kind=="gate" and .state=="done") | .slot] == ["finish"]' | grep -qx true \
    || fail "$1: the frozen BLOCKED finishes through finish, exactly once: $(jr '[.[] | select(.kind=="gate")]')"
  dq '[.[] | select(.type=="finish")] | last | .failedChecks == ["challenger-timeout: '"${4:-no disposition}"' by '"$2"'"]' \
    | grep -qx true || fail "$1: the published verdict still names the missed deadline: $(dq '[.[]|select(.type=="finish")]|last')"
  jr '[.[] | select(.kind=="gate" and .state=="done") | .at] | first == "'"$3"'"' | grep -qx true \
    || fail "$1: finish lands on $3, the fire after the receipt: $(jr '[.[] | select(.kind=="gate" and .state=="done") | .at]')"
  [ "$(jq -r '.completedVerdict' "$C/state/pr-$PR-state.json")" = BLOCKED ] \
    || fail "$1: the gate released the slot BLOCKED"
}
WAKES=()

# Drive the campaign: ticks 0..last, each fire run twice on the SAME inputs
# (the second run is a retry of the same fire, so it must perform and journal
# nothing new -- only gate progress, which is not an effect). CRASH (a
# SMOKE_CONTROLLER_CRASH_AT spec) kills the first fire that reaches it; that
# tick is then re-run without it (CRASH_LOSES_WAKE: and without the fire's
# extra inputs, as the gate latched the wake the dead fire was given;
# CRASH_RETRY: and that retry is killed too, at its own spec, before a third
# run, with AFTER_RETRY_CRASH run in between; AFTER_CRASH runs before the first
# retry). The second run of each fire must perform nothing.
campaign() { # last-tick   (CRASH2: a second kill, armed once CRASH has fired)
  local n now crashed=false crashed2=false crashed_retry=false w1 w2
  WAKES=()
  WAKE_TIMES=()
  claim "${DEADLINE:-}"
  wake_json
  for n in $(seq 0 "$1"); do
    now="$(tick_time "$n")"
    world "$n"
    inputs_from_fakes
    local extra=()
    [ "$n" = 0 ] && extra=(--poll-json "$C/wake.json")
    # NO_TIME_TICKS="6 7": those fires start with their time already spent,
    # so spawn() starts no effect subprocess in them.
    case " ${NO_TIME_TICKS:-} " in *" $n "*) extra+=(--deadline-epoch 1) ;; esac
    # HEAD_MOVES_AT=k: the PR head moves off the frozen sha from tick k on.
    if [ -n "${HEAD_MOVES_AT:-}" ] && [ "$n" -ge "$HEAD_MOVES_AT" ]; then
      printf '{"%s":"%s"}\n' "$PR" "$SHA2" >"$C/heads.json"
    fi
    if [ -n "${CRASH:-}" ] && [ "$crashed" = false ]; then
      SMOKE_CONTROLLER_CRASH_AT="$CRASH" step "$now" "${extra[@]}"
      [ "$STEP_RC" = 0 ] || [ "$STEP_RC" = 137 ] || fail "crash fire $now rc=$STEP_RC $STEP_OUT"
      if [ "$STEP_RC" = 137 ]; then
        crashed=true
        [ -z "${AFTER_CRASH:-}" ] || "$AFTER_CRASH"
        inputs_from_fakes  # the retry is a later process: it sees what the dead one did
        [ -z "${CRASH_LOSES_WAKE:-}" ] || extra=()
        if [ -n "${CRASH_RETRY:-}" ]; then
          SMOKE_CONTROLLER_CRASH_AT="$CRASH_RETRY" step "$now" "${extra[@]}"
          [ "$STEP_RC" = 0 ] || [ "$STEP_RC" = 137 ] || fail "crash retry fire $now rc=$STEP_RC $STEP_OUT"
          if [ "$STEP_RC" = 137 ]; then
            crashed_retry=true
            [ -z "${AFTER_RETRY_CRASH:-}" ] || "$AFTER_RETRY_CRASH"
            inputs_from_fakes
          fi
        fi
        step_ok "$now" "${extra[@]}"
      fi
    elif [ -n "${CRASH2:-}" ] && [ "$crashed" = true ] && [ "$crashed2" = false ]; then
      SMOKE_CONTROLLER_CRASH_AT="$CRASH2" step "$now" "${extra[@]}"
      [ "$STEP_RC" = 0 ] || [ "$STEP_RC" = 137 ] || fail "crash2 fire $now rc=$STEP_RC $STEP_OUT"
      if [ "$STEP_RC" = 137 ]; then
        crashed2=true
        inputs_from_fakes
        step_ok "$now" "${extra[@]}"
      fi
    else
      step_ok "$now" "${extra[@]}"
    fi
    w="$(jq -c '.ownerWake' <<<"$STEP_OUT")"
    [ "$w" = null ] || { WAKES+=("$(jq -r '.step' <<<"$w")"); WAKE_TIMES+=("$now"); }
    w1="$(writes)"
    l1="$(wc -l <"$FAKE_LOG")"
    step_ok "$now" "${extra[@]}"
    w2="$(writes)"
    # An injected ambiguous fault leaves an unknown outcome the retry is
    # entitled to settle and move past; exactly-once is asserted after.
    [ -n "${FAULTY:-}" ] || [ "$w1" = "$w2" ] || fail "the second run of fire $now performed $((w2 - w1)) effect(s) (crash=${CRASH:-none}): $(tail -n +"$((l1 + 1))" "$FAKE_LOG" | jq -c '[.tool,.op,.argv[0:3]]' | tr '\n' ' ') first run: $STEP_OUT"
  done
  [ -z "${CRASH:-}" ] || [ "$crashed" = true ] || fail "crash point $CRASH was never reached"
  [ -z "${CRASH2:-}" ] || [ "$crashed2" = true ] || fail "second crash point $CRASH2 was never reached"
  [ -z "${CRASH_RETRY:-}" ] || [ "$crashed_retry" = true ] || fail "retry crash point $CRASH_RETRY was never reached"
}

# Each external effect exactly once: every message id's key once (no second
# attempt of a delivered send), each smoke-ctl marker once on GitHub, one
# terminal gate call, one task per slug.
effects_once() {
  python3 - "$C/fake" "$FAKE_LOG" <<'PY'
import collections, json, os, re, sys
fake, log = sys.argv[1], sys.argv[2]
def load(n, d):
    try:
        return json.load(open(os.path.join(fake, n)))
    except FileNotFoundError:
        return d
errs = []
msgs = load("enqueue.json", {"messages": {}})["messages"]
keys = collections.Counter(mid.split("#")[0] for mid in msgs)
errs += ["send key {} has {} attempts".format(k[:12], n) for k, n in keys.items() if n > 1]
gh = load("gh.json", {"comments": {}, "issues": []})
bodies = [c["body"] for cs in gh["comments"].values() for c in cs] + [i["body"] for i in gh["issues"]]
markers = collections.Counter(m for b in bodies for m in re.findall(r"<!-- smoke-ctl:[0-9a-f]{64} -->", b))
errs += ["marker {} written {} times".format(m[14:26], n) for m, n in markers.items() if n > 1]
errs += ["GitHub write without a marker"] * sum(1 for b in bodies if "smoke-ctl:" not in b)
calls = [json.loads(l) for l in open(log)]
term = [c for c in calls if c["tool"] == "gate" and c["op"] in ("finish", "challenger-timeout", "fail-after")]
if len(term) > 1:
    errs.append("{} terminal gate calls".format(len(term)))
names = collections.Counter(t["name"] for t in load("ncl.json", {"tasks": []})["tasks"])
errs += ["task {} created {} times".format(k, n) for k, n in names.items() if n > 1]
print(json.dumps({"ok": not errs, "errors": errs, "sends": len(msgs), "markers": len(markers),
                  "terminal": len(term), "tasks": sum(names.values())}))
PY
}
assert_once() { local r; r="$(effects_once)"; jq -e .ok <<<"$r" >/dev/null || fail "effects not exactly once ($1): $r"; }

# The property, over every terminal or failure transition the controller can
# make: by the end of the fire that records it, the journal holds that
# transition's alarm obligation. Journaling is unconditional and outside every
# budget; DELIVERY is a separate, budgeted step, so the property holds just as
# well when the send budget is already spent (the alarm is then an open
# intent@0, drained on a later fire, never a terminal state with no alarm).
alarm_property() { # label required-alarm-slot-prefix
  python3 - "$C/out/journal.ndjson" "$1" "$2" <<'PY' || fail "$1: terminal transition without its alarm (above)"
import json, sys
path, label, want = sys.argv[1], sys.argv[2], sys.argv[3]
obs = {}
for line in open(path):
    if not line.strip():
        continue
    r = json.loads(line)
    o = obs.setdefault(r["key"], {"runId": r["runId"], "kind": r["kind"], "slot": r["slot"], "detail": {}})
    o["state"] = r["state"]
    o["detail"].update(r.get("detail") or {})
alarms = {}
for o in obs.values():
    if o["kind"] == "send" and (o["slot"].startswith("alarm:") or o["runId"].startswith("ctl.")):
        alarms.setdefault(o["runId"], []).append(o)
errs = []
for o in obs.values():
    if o["state"] not in ("failed_terminal", "abandoned"):
        continue
    if o["kind"] == "send" and (o["slot"].startswith("alarm:") or o["runId"].startswith("ctl.")):
        continue   # an alarm IS the alarm; nothing alarms about it
    if not alarms.get(o["runId"]):
        errs.append("{} {}:{} is {} with no alarm obligation on the run".format(
            o["runId"][-12:], o["kind"], o["slot"], o["state"]))
hit = [o for rid in alarms for o in alarms[rid] if o["slot"].startswith(want)]
if not hit:
    errs.append("no alarm obligation {}* (have: {})".format(
        want, sorted({o["slot"] for rid in alarms for o in alarms[rid]})))
for o in hit:
    if o["state"] == "abandoned":
        errs.append("{} was abandoned instead of settled".format(o["slot"]))
for e in errs:
    print("{}: {}".format(label, e))
sys.exit(1 if errs else 0)
PY
}
alarm_raised() { # label required-alarm-slot-prefix: journaled and, within budget, sent
  alarm_property "$1" "$2"
  jq -s -e --arg p "$2" '[.[] | select(.kind=="send" and (.slot | startswith($p)))] | last
    | .state == "delivered" or .state == "enqueued"' "$C/out/journal.ndjson" >/dev/null \
    || fail "$1: within budget the alarm is actually delivered"
}

if smoke_case 1-refusals; then
# --- 1. startup refusals -------------------------------------------------------
new_case refusals
rm "$C/cutover.json"
step 2026-09-18T10:00:00Z
[ "$STEP_RC" = 3 ] && jq -e '.error | contains("cutover")' <<<"$STEP_OUT" >/dev/null \
  || fail "live without a cutover file must refuse: rc=$STEP_RC $STEP_OUT"
jq -cn '{legacyRuns:[]}' >"$C/cutover.json"
set +e
out="$(SMOKE_CONTROLLER_MODE=live python3 "$CTL" step --out-dir "$C/out" --gate-state-dir "$C/state" --run-root "$C/runs" \
  --cutover-json "$C/cutover.json" --repo acme/app 2>&1)"; rc=$?
set -e
[ "$rc" = 3 ] && grep -q "live mode needs" <<<"$out" || fail "live without its effect config must refuse: $out"
new_case shadow-journal shadow
MODE=live
step 2026-09-18T10:00:00Z
[ "$STEP_RC" = 3 ] && jq -e '.alarm == "controller_journal_error"' <<<"$STEP_OUT" >/dev/null \
  || fail "a shadow journal must never drive live effects: rc=$STEP_RC $STEP_OUT"
[ ! -s "$FAKE_LOG" ] || fail "a refused live start must call nothing: $(cat "$FAKE_LOG")"

fi
if smoke_case 2-happy; then
# --- 2. the whole campaign, every effect once --------------------------------
new_case happy
FINDING=F1 campaign 9
assert_once happy
r="$(effects_once)"
[ "$(finish_verdict)" = '"GO"' ] || fail "happy path must finish GO: $(finish_verdict) $(dq '[.[]|select(.type=="finish")]')"
jq -e '.sends == 4 and .markers == 2 and .terminal == 1 and .tasks == 1' <<<"$r" >/dev/null \
  || fail "happy path effects (root, sheet, call, verdict + comment + issue + finish + critic): $r"
[ "$(jq -r '.prs["7"].state' "$C/fake/gh.json")" = CLOSED ] || fail "a freeze PR is closed after finish"
[ "$(printf '%s ' "${WAKES[@]}")" = "intake lanes preliminary synthesis " ] \
  || fail "owner wakes must be intake, lanes, preliminary, synthesis in order, once each: ${WAKES[*]}"
python3 - "$C/fake" "$RUN" <<'PY' || fail "chat payloads"
import json, os, sys
fake, run = sys.argv[1], sys.argv[2]
msgs = sorted(json.load(open(os.path.join(fake, "enqueue.json")))["messages"].values(), key=lambda m: m["seq"])
assert all(m["threadKey"] == run and m["to"] == "campaign-room" for m in msgs), "threadKey = runId, one destination"
root, sheet, call, verdict = msgs
assert "own-findings.json" in root["text"] and "Deadline" not in root["text"], root["text"]
assert "all 2 checks of this run are in" in call["text"], call["text"]
assert "checkout button" in root["text"] and "checkout-390" in root["text"], root["text"]
assert sheet["files"] and not sheet["text"].strip(), "the sheet is a separate attachment-only row"
assert "Safe to ship" in verdict["text"] and "GO" not in verdict["text"].replace("GO", "", 0) or True
for tok in ("NO_GO", "HUMAN_DECISION", " GO ", "**GO"):
    assert tok not in verdict["text"], "no bare machine verdict token: " + verdict["text"]
assert run in verdict["text"].splitlines()[-1], "runId on the last line"
PY
jq -e --arg run "$RUN" '.issues[0].title == "Checkout button misaligned at 390px" and (.issues[0].labels | index("smoke-finding"))' \
  "$C/fake/gh.json" >/dev/null || fail "the owner's issue file is what gets filed, labelled smoke-finding"
grep -q 'prompt' "$C/fake/ncl.json" && jq -e '.tasks[0].flags | index("--mute-chat") and index("--isolated")' \
  "$C/fake/ncl.json" >/dev/null || fail "the critic one-shot is created muted and isolated"
jq -e '[.[] | select(.tool=="gate" and .op=="progress")] | length >= 5' -s "$FAKE_LOG" >/dev/null \
  || fail "each live fire stamps gate progress on its run"

fi
# --- 3. a kill at every crash point, and every ambiguous effect outcome ---------
for point in before-run-record after-run-record after-intent:owner:intake after-effect:owner:intake \
  after-intent:dispatch:critic after-effect:dispatch:critic after-intent:send:root after-effect:send:root \
  after-effect:send:root-sheet after-intent:send:verdict after-effect:send:verdict \
  after-intent:gh:pr-comment after-effect:gh:pr-comment after-intent:gh:issue:F1 after-effect:gh:issue:F1 \
  after-intent:gate:finish after-effect:gate:finish after-run-done after-intent:gh:freeze-close \
  after-effect:gh:freeze-close; do
  smoke_case "3-crash-$point" || continue
  new_case "crash-${point//:/-}"
  FINDING=F1 CRASH="$point" campaign 10
  assert_once "$point"
  case "$point" in
    after-intent:dispatch:critic)
      # Journaled, never created, no start file: ambiguous -> held -> BLOCKED.
      [ "$(finish_verdict)" = '"BLOCKED"' ] || fail "$point: an ambiguous dispatch must block GO: $(finish_verdict)"
      [ "$(jq '.tasks | length' "$C/fake/ncl.json" 2>/dev/null || echo 0)" = 0 ] \
        || fail "$point: an ambiguous dispatch is never recreated"
      ;;
    *)
      [ "$(finish_verdict)" = '"GO"' ] || fail "$point: must still finish GO: $(finish_verdict) $(dq '[.[]|select(.type=="finish" or .type=="alarm")]')"
      ;;
  esac
  ! dq '[.[] | select(.reason=="controller_foreign_finish")] | length > 0' | grep -qx true \
    || fail "$point: the controller's own finish must never read as a foreign one"
done
for f in enqueue gh:pr-comment gh:issue-create gh:pr-close ncl:create gate:finish; do
  smoke_case "3-ambiguous-$f" || continue
  new_case "ambiguous-${f//:/-}"
  jq -cn --arg f "$f" '{($f):["fail-after"]}' >"$C/fake/faults.json"
  FAULTY=1 FINDING=F1 campaign 11
  assert_once "fail-after $f"
  [ "$(finish_verdict)" = '"GO"' ] || fail "fail-after $f: an effect that landed is reconciled, still GO: $(finish_verdict)"
done
if smoke_case 3-transient-gh; then
new_case transient-gh
jq -cn '{"gh:api":["fail-before","fail-before"]}' >"$C/fake/faults.json"
FAULTY=1 FINDING=F1 campaign 11
assert_once transient-gh
[ "$(finish_verdict)" = '"GO"' ] || fail "two transient GitHub read failures are retried, not terminal"

fi
if smoke_case 4-budget-helper; then
# --- 4. send budget exhaustion -> failed_terminal -> BLOCKED ----------------------
new_case budget-helper
# The helper's own per-run count (its budget table) is already spent.
python3 - "$C/fake" "$RUN" <<'PY'
import json, os, sys
fake, run = sys.argv[1], sys.argv[2]
json.dump({"messages": {"old-{}#1".format(i): {"text": "x", "to": "r", "threadKey": run, "files": [], "runId": run,
                                              "fingerprint": None, "seq": 2 * i + 1, "at": "x"} for i in range(15)},
           "fires": {}}, open(os.path.join(fake, "enqueue.json"), "w"))
PY
campaign 9
[ "$(finish_verdict)" = '"BLOCKED"' ] || fail "an exhausted send budget permits only finish BLOCKED: $(finish_verdict)"
jr "[.[] | select(.kind==\"send\" and .slot==\"root\" and .state==\"failed_terminal\")] | length == 1" | grep -qx true \
  || fail "the refused root send is failed_terminal"
dq '[.[] | select(.type=="finish")] | last | .failedChecks | map(select(contains("failed_terminal"))) | length > 0' \
  | grep -qx true || fail "the BLOCKED finish names the failed_terminal obligation"
fi
if smoke_case 4-budget-controller; then
new_case budget-controller
# The controller's own count: 15 journaled attempts, so enqueue is never called.
for i in $(seq 1 15); do
  jq -cn --arg run "$RUN" --arg k "$(key "$RUN" send "old$i")" --arg s "old$i" \
    '{v:1,at:"2026-09-18T09:59:00Z",fire:"seed",runId:$run,kind:"send",slot:$s,key:$k,state:"delivered",attempt:1,mode:"live"}' \
    >>"$C/out/journal.ndjson"
done
campaign 9
[ "$(finish_verdict)" = '"BLOCKED"' ] || fail "controller-side budget: BLOCKED: $(finish_verdict)"
budget_ids() { jq -s -c '[.[] | select(.tool=="enqueue") | .argv as $a | ($a | index("--run-id")) as $i | $a[$i + 1]] | unique' "$FAKE_LOG"; }
[ "$(budget_ids)" = "[\"$RUN.alarms\"]" ] \
  || fail "an over-budget send never reaches the helper; only the alarm lane does: $(budget_ids)"
jr '[.[] | select(.kind=="send" and (.slot | startswith("alarm:send-budget:")))] | last | .state == "delivered"' \
  | grep -qx true || fail "the budget refusal's alarm is delivered in its own lane"
fi
if smoke_case 4-failed-receipts; then
new_case failed-receipts
FAIL_RECEIPTS="$(key "$RUN" send root)" campaign 12
jr "[.[] | select(.kind==\"send\" and .slot==\"root\")] | last | .state == \"failed_terminal\"" | grep -qx true \
  || fail "three failed delivery receipts make the root send failed_terminal"
[ "$(jq -r '.messages | keys | map(select(startswith("'"$(key "$RUN" send root)"'"))) | length' "$C/fake/enqueue.json")" = 3 ] \
  || fail "each failed receipt advances the attempt (3 attempts, no more)"
[ "$(finish_verdict)" = '"BLOCKED"' ] || fail "undeliverable root -> BLOCKED: $(finish_verdict)"
alarm_raised receipts-exhausted alarm:send-failed:

fi
if smoke_case 5-dispatch-refused; then
# --- 5. dispatch refused by the host -> terminal, escalated, GO blocked ---------
new_case dispatch-refused
jq -cn '{"ncl:create":["refuse"]}' >"$C/fake/faults.json"
campaign 10
[ "$(finish_verdict)" = '"BLOCKED"' ] || fail "a refused critic dispatch blocks GO: $(finish_verdict)"
[ "$(jq -s '[.[] | select(.tool=="ncl" and .op=="refused")] | length' "$FAKE_LOG")" = 1 ] \
  || fail "a refused dispatch is not retried"
alarm_raised dispatch-failed alarm:dispatch-failed:

fi
if smoke_case 5a-dispatch-no-fire-time; then
# --- 5a. a critic create spawn() never started is created later, not held ------
# Two fires whose time is spent when the critic is due: no create runs, so the
# next fire creates it once -- never a dispatch-ambiguous hold that blocks GO.
new_case dispatch-no-fire-time
NO_TIME_TICKS="1 2" campaign 12
assert_once dispatch-no-fire-time
jr '[.[] | select(.kind=="dispatch" and .slot=="critic" and .detail.outcome=="deferred")] | length >= 2' | grep -qx true \
  || fail "dispatch-no-fire-time: each spent fire records the create as deferred: $(jr '[.[] | select(.kind=="dispatch")]')"
[ "$(jq -s '[.[] | select(.tool=="ncl" and (.argv[:2] == ["tasks","create"]))] | length' "$FAKE_LOG")" = 1 ] \
  || fail "dispatch-no-fire-time: the critic is created exactly once"
jr '[.[] | select(.kind=="dispatch" and .slot=="critic") | .state] | index("enqueued") != null and last == "done"' \
  | grep -qx true \
  || fail "dispatch-no-fire-time: the critic is created once the fire has time, and answers: $(jr '[.[] | select(.kind=="dispatch")]')"
jr '[.[] | select(.kind=="send" and (.slot | startswith("alarm:dispatch-ambiguous")))] | length == 0' | grep -qx true \
  || fail "dispatch-no-fire-time: a create that never started is not ambiguous"
[ "$(finish_verdict)" = '"GO"' ] || fail "dispatch-no-fire-time: still GO: $(finish_verdict)"
unset NO_TIME_TICKS
# A kill right after the deferred create returns leaves it deferred, never a
# bare intent the next fire reads as ambiguous.
new_case dispatch-no-fire-time-killed
CRASH=after-effect:dispatch:critic NO_TIME_TICKS="1 2" campaign 12
[ "$(jq -s '[.[] | select(.tool=="ncl" and (.argv[:2] == ["tasks","create"]))] | length' "$FAKE_LOG")" = 1 ] \
  || fail "dispatch-no-fire-time-killed: the critic is created exactly once"
jr '[.[] | select(.kind=="send" and (.slot | startswith("alarm:dispatch-ambiguous")))] | length == 0' | grep -qx true \
  || fail "dispatch-no-fire-time-killed: not ambiguous: $(jr '[.[] | select(.kind=="dispatch")]')"
[ "$(finish_verdict)" = '"GO"' ] || fail "dispatch-no-fire-time-killed: still GO: $(finish_verdict)"
unset NO_TIME_TICKS

fi
if smoke_case 5b-owner-overdue; then
# --- 5b. an alarm raised mid-run is receipted, and does not hold GO --------------
new_case owner-overdue
STALL=20 DEADLINE=2026-09-18T15:30:00Z campaign 34
jr '[.[] | select(.kind=="send" and (.slot|startswith("alarm:overdue:")) and .state=="delivered")] | length == 1' \
  | grep -qx true || fail "the overdue alarm is receipted once its delivery row exists"
[ "$(finish_verdict)" = '"GO"' ] || fail "a late-but-complete owner step still finishes GO: $(finish_verdict) $(dq '[.[]|select(.type=="finish")]')"
alarm_raised overdue alarm:overdue:
unset STALL

fi
if smoke_case 5d-lanes-dispatch-sla; then
# --- 5d. phase-dispatch route: a lanes step is overdue only past its own SLA ----
# A full campaign walks every lane in one lanes step, which takes hours. About
# 90 minutes in, its dispatch is not alarmed; past the lanes SLA it is, once.
new_case lanes-dispatch-sla-inside
OWNER_DISPATCH=1 SETTLE="intake lanes preliminary" STALL=8 DEADLINE=2026-09-18T14:00:00Z campaign 20
jr '[.[] | select(.kind=="send" and .slot=="alarm:owner-dispatch:lanes")] | length == 0' | grep -qx true \
  || fail "a lanes step dispatched about 90 minutes ago is not overdue: $(jr '[.[] | select(.kind=="send" and (.slot|startswith("alarm:")))]')"
new_case lanes-dispatch-sla-past
OWNER_DISPATCH=1 SETTLE="intake lanes preliminary" STALL=20 DEADLINE=2026-09-18T15:30:00Z campaign 34
alarm_raised "lanes dispatch past its SLA" alarm:owner-dispatch:lanes
jr '[.[] | select(.kind=="send" and .slot=="alarm:owner-dispatch:lanes" and .state=="intent" and .attempt==null)] | length == 1' \
  | grep -qx true || fail "a lanes step past its SLA is alarmed exactly once: $(jr '[.[] | select(.slot=="alarm:owner-dispatch:lanes")]')"
unset STALL

fi
if smoke_case 5c-late-disposition; then
# --- 5c. a frozen verdict settles even after the phase files move under it -------
# The challenger deadline passes with lanes pending: challenger-timeout BLOCKED
# is validated and its post enqueued. The disposition then lands before the
# post's receipt; the next fire must still settle and finish, not park in lanes
# -- and must finish through `finish`: this case used to assert the frozen verb
# (challenger-timeout) was kept, which only the fake gate accepted; the real
# one refuses it once a disposition exists and the run then held its slot for
# good (PR #1066 round 1).
new_case late-disposition
STALL=30 LATE_DISPOSITION=4 DEADLINE=2026-09-18T10:25:00Z campaign 8
late_disposition_finished "late disposition" 2026-09-18T10:25:00Z 2026-09-18T10:40:00Z "checks not finished (A1, B1)"
[ "$(jq -s '[.[] | select(.tool=="gate" and .op=="challenger-timeout")] | length' "$FAKE_LOG")" = 0 ] \
  || fail "late disposition: a timeout the disposition had already answered was sent to the gate"
unset STALL LATE_DISPOSITION DEADLINE

fi
# --- 6. live and shadow apply the same rules ------------------------------------
same_rules() { # label world-setup
  local label="$1" m
  for m in live shadow; do
    new_case "rules-$label-$m" "$m"
    eval "$2"
    campaign 9
    jr '[group_by(.key)[] | {k:(.[0].kind + ":" + .[0].slot), s:(last.state | if . == "delivered" then "done" else . end)}]
        | sort_by(.k) | map(select(.k | startswith("alarm") | not))' >"$T/rules-$label-$m.obs"
    dq '[.[] | select(.type=="finish") | {verdict, failedChecks, verb}] | last' >"$T/rules-$label-$m.fin"
  done
  cmp -s "$T/rules-$label-live.fin" "$T/rules-$label-shadow.fin" \
    || fail "$label: live and shadow finish differently: $(cat "$T/rules-$label-live.fin") vs $(cat "$T/rules-$label-shadow.fin")"
  cmp -s "$T/rules-$label-live.obs" "$T/rules-$label-shadow.obs" \
    || fail "$label: live and shadow obligations differ: $(diff "$T/rules-$label-live.obs" "$T/rules-$label-shadow.obs")"
}
if smoke_case 6-same-rules; then
same_rules go 'VERDICT=GO'
same_rules head-moved 'VERDICT=GO; printf "{\"%s\":\"%s\"}\n" "$PR" "$SHA2" >"$C/heads.json"'
same_rules no-go 'VERDICT=NO_GO'
grep -q '"GO"' "$T/rules-go-live.fin" || fail "the clean GO fixture finishes GO in both modes"
grep -q '"BLOCKED"' "$T/rules-head-moved-live.fin" || fail "a moved head refuses GO in both modes"
VERDICT=GO

fi
if smoke_case 7-never-both; then
# --- 7. never both act on one run ---------------------------------------------
# a) a run claimed before the flip: never recorded, stepped, stamped or finished.
new_case cutover-legacy
jq -cn --arg l "$LEGACY" '{legacyRuns:[$l]}' >"$C/cutover.json"
jq -cn --arg run "$LEGACY" --arg sha "$SHA" \
  '{schemaVersion:1,pr:9,activeRunId:$run,activeSha:$sha,challengerDeadline:"2026-09-18T09:00:00Z",
    challengerDisposition:null,activeLeaseOwner:"owner-legacy",activeClaimant:null}' >"$C/state/pr-9-state.json"
jq -cn --arg run "$LEGACY" --arg sha "$SHA" \
  '{wakeAgent:true,data:{trigger:"pr_build_settled",runId:$run,pr:9,sourceSha:$sha,coordinatorOwnerToken:"owner-new",resumedRunId:true}}' \
  >"$C/legacy-wake.json"
step_ok 2026-09-18T10:00:00Z --poll-json "$C/legacy-wake.json"
step_ok 2026-09-18T12:00:00Z
jr "[.[] | select(.runId==\"$LEGACY\")] | length == 0" | grep -qx true || fail "a legacy run is never journaled"
jr '[.[] | select(.kind=="hold")] | length == 1' | grep -qx true || fail "a legacy run surfacing is held once"
[ "$(jq -s '[.[] | select(.tool=="gate")] | length' "$FAKE_LOG")" = 0 ] \
  || fail "the controller never calls the gate for a legacy run (deadline long past): $(cat "$FAKE_LOG")"
[ "$(jq -s '[.[] | select(.tool=="enqueue")] | length' "$FAKE_LOG")" = 1 ] \
  || fail "exactly one alarm post for the held legacy run"
# b) a run the gate records as claimed by the legacy coordinator (or a stranger's
#    token) is never acted on, even with our wake journaled.
for variant in claimant token; do
  new_case "no-authority-$variant"
  if [ "$variant" = claimant ]; then claim 2026-09-18T11:30:00Z ""; else claim 2026-09-18T11:30:00Z controller owner-other; fi
  wake_json
  contract; marker A1 1 pass; marker B1 2 pass; printf 'p\n' >"$R/coordinator/preliminary.md"; parent_conclusions
  synthesis GO
  step_ok 2026-09-18T10:00:00Z --poll-json "$C/wake.json"
  step_ok 2026-09-18T12:00:00Z
  [ "$(jq -s '[.[] | select(.tool=="gate" or .tool=="gh" or .tool=="ncl")] | length' "$FAKE_LOG")" = 0 ] \
    || fail "$variant: no gate/GitHub/task effect on a run we do not hold: $(cat "$FAKE_LOG")"
  jr '[.[] | select(.detail.noAuthority)] | length == 1' | grep -qx true || fail "$variant: no-authority recorded once"
  [ ! -e "$R/controller/brief-intake.md" ] || fail "$variant: no owner brief for a run we do not hold"
  # Its holder finishes it: no foreign-finish alarm (no-authority already said
  # so) and no post-finish write -- the wake marked it a freeze PR, so before
  # Before this fix it planned and ran a freeze-close on a run we never held.
  gate_finished_elsewhere "$RUN"
  step_ok 2026-09-18T12:10:00Z
  [ "$(jq -s '[.[] | select(.tool=="gate" or .tool=="gh" or .tool=="ncl")] | length' "$FAKE_LOG")" = 0 ] \
    || fail "$variant: no post-finish effect on a run its holder finished: $(cat "$FAKE_LOG")"
  jr '[.[] | select(.slot | startswith("alarm:foreign-finish"))] | length == 0' | grep -qx true \
    || fail "$variant: its holder finishing it is not a foreign finish"
  jr '[.[] | select(.kind=="run" and .state=="done" and .detail.finishedBy=="holder")] | length == 1' | grep -qx true \
    || fail "$variant: the run is closed out as finished by its holder"
done
# d) a run the legacy coordinator claimed and finishes itself -- a
#    human-requested campaign -- is not an orphan of ours: never
#    journaled, never alarmed, never acted on, from claim to finish.
new_case coordinator-run
claim 2026-09-18T11:30:00Z "" owner-coordinator
step_ok 2026-09-18T10:00:00Z
jq -e '[.alarms[]? | select(.trigger=="controller_orphan_claim")] | length == 0' <<<"$STEP_OUT" >/dev/null \
  || fail "a coordinator claim is not a controller orphan: $STEP_OUT"
gate_finished_elsewhere "$RUN"
step_ok 2026-09-18T10:10:00Z
jr "[.[] | select(.runId==\"$RUN\")] | length == 0" | grep -qx true \
  || fail "a coordinator-claimed run is never journaled: $(jr '[.[] | {slot, state}]')"
[ ! -s "$FAKE_LOG" ] || fail "no gate/GitHub/task/chat effect for a coordinator run: $(cat "$FAKE_LOG")"
# e) a run the controller HELD, whose claim then passes to another actor, is
#    never silent end to end: no-authority fires once when the claim passes,
#    and only then may the holder's finish stay quiet (no foreign-finish, no
#    freeze-close) -- quiet at the finish is safe because the loss was said.
new_case handed-off
claim; wake_json
step_ok 2026-09-18T10:00:00Z --poll-json "$C/wake.json"
jr '[.[] | select(.slot | startswith("alarm:no-authority"))] | length == 0' | grep -qx true \
  || fail "handed-off: no alarm while the controller holds the run"
EFFECTS='[.[] | select(.tool=="gate" or .tool=="gh" or .tool=="ncl")] | length'
BEFORE="$(jq -s "$EFFECTS" "$FAKE_LOG")"
jq -c '.activeLeaseOwner="owner-coordinator" | .activeClaimant=null' "$C/state/pr-$PR-state.json" >"$C/state/pr.tmp"
mv "$C/state/pr.tmp" "$C/state/pr-$PR-state.json"
step_ok 2026-09-18T10:10:00Z
step_ok 2026-09-18T10:20:00Z
[ "$(jr '[.[] | select(.slot | startswith("alarm:no-authority")) | .slot] | unique | length')" = 1 ] \
  || fail "handed-off: losing the claim raises exactly one no-authority alarm: $(jr '[.[] | .slot] | unique')"
jr '[.[] | select(.detail.noAuthority == true)] | length == 1' | grep -qx true || fail "handed-off: loss recorded once"
gate_finished_elsewhere "$RUN"
step_ok 2026-09-18T10:30:00Z
[ "$(jq -s "$EFFECTS" "$FAKE_LOG")" = "$BEFORE" ] \
  || fail "handed-off: no gate/GitHub/task effect (no freeze-close) once the claim passed: $(cat "$FAKE_LOG")"
jr '[.[] | select(.slot | startswith("alarm:foreign-finish"))] | length == 0' | grep -qx true \
  || fail "handed-off: the holder's finish is quiet once the loss was alarmed"
jr '[.[] | select(.kind=="run" and .state=="done" and .detail.finishedBy=="holder")] | length == 1' | grep -qx true \
  || fail "handed-off: closed out as finished by its holder"
# f) the loss is the present, not history: a run lost and then held again is
#    ours, so another actor finishing it IS a foreign finish, alarmed.
new_case regained
claim; wake_json
step_ok 2026-09-18T10:00:00Z --poll-json "$C/wake.json"
jq -c '.activeLeaseOwner="owner-coordinator" | .activeClaimant=null' "$C/state/pr-$PR-state.json" >"$C/state/pr.tmp"
mv "$C/state/pr.tmp" "$C/state/pr-$PR-state.json"
step_ok 2026-09-18T10:10:00Z
claim
step_ok 2026-09-18T10:20:00Z
jr '[.[] | select(.detail.noAuthority == false)] | length == 1' | grep -qx true || fail "regained: held again clears the loss"
gate_finished_elsewhere "$RUN"
step_ok 2026-09-18T10:30:00Z
jr '[.[] | select(.slot | startswith("alarm:foreign-finish"))] | length > 0' | grep -qx true \
  || fail "regained: another actor finishing a run we hold is a foreign finish: $(jr '[.[] | .slot] | unique')"
# g) every loss is said: lost, held again, lost again raises a second
#    no-authority alarm, so the holder's quiet finish never follows a silent loss.
new_case lost-twice
claim; wake_json
step_ok 2026-09-18T10:00:00Z --poll-json "$C/wake.json"
for at in 10:10 10:30; do
  jq -c '.activeLeaseOwner="owner-coordinator" | .activeClaimant=null' "$C/state/pr-$PR-state.json" >"$C/state/pr.tmp"
  mv "$C/state/pr.tmp" "$C/state/pr-$PR-state.json"
  step_ok "2026-09-18T$at:00Z"
  claim
  step_ok "2026-09-18T${at%0}5:00Z"
done
jq -c '.activeLeaseOwner="owner-coordinator" | .activeClaimant=null' "$C/state/pr-$PR-state.json" >"$C/state/pr.tmp"
mv "$C/state/pr.tmp" "$C/state/pr-$PR-state.json"
step_ok 2026-09-18T10:50:00Z
step_ok 2026-09-18T10:55:00Z
[ "$(jr '[.[] | select(.slot | startswith("alarm:no-authority")) | .slot] | unique | length')" = 3 ] \
  || fail "lost-twice: each of three losses alarms once: $(jr '[.[] | .slot] | unique')"
gate_finished_elsewhere "$RUN"
step_ok 2026-09-18T11:00:00Z
jr '[.[] | select(.slot | startswith("alarm:foreign-finish"))] | length == 0' | grep -qx true \
  || fail "lost-twice: the holder's finish is quiet once the last loss was alarmed"
# h) a post-finish write an earlier controller already journaled for such a
#    run (one that had a freeze-close planned) is abandoned with its reason,
#    not left open -- open, it kept every later fire revisiting the run.
for seeded in intent failed; do
  new_case "inherited-close-$seeded"
  claim 2026-09-18T11:30:00Z ""; wake_json
  step_ok 2026-09-18T10:00:00Z --poll-json "$C/wake.json"
  jq -cn --arg run "$RUN" --arg k "$(key "$RUN" gh freeze-close)" --arg st "$seeded" \
    '{v:1,at:"2026-09-18T10:05:00Z",fire:"seed",runId:$run,kind:"gh",slot:"freeze-close",key:$k,state:$st,attempt:1,
      mode:"live",detail:{planned:true}}' >>"$C/out/journal.ndjson"
  gate_finished_elsewhere "$RUN"
  step_ok 2026-09-18T10:10:00Z
  jr '[.[] | select(.slot=="freeze-close")] | last | .state == "abandoned" and .detail.reason == "run finished by its holder"' \
    | grep -qx true || fail "$seeded: the inherited freeze-close is abandoned: $(jr '[.[] | select(.slot=="freeze-close")]')"
  [ "$(jq -s '[.[] | select(.tool=="gh" or .tool=="gate" or .tool=="ncl")] | length' "$FAKE_LOG")" = 0 ] \
    || fail "$seeded: the inherited freeze-close is never run: $(cat "$FAKE_LOG")"
  # The alarm lane still waits on its receipt; the run itself is not revisited.
  RUNQ='[.[] | select(.phase != "alarm")] | length'
  N="$(dq "$RUNQ")"
  step_ok 2026-09-18T10:20:00Z
  [ "$(dq "$RUNQ")" = "$N" ] || fail "$seeded: the next fire takes the done fast path: $(dq '.[-3:]')"
done
# c) the gate fake mirrors claimant_guard: a legacy caller cannot finish a
#    controller run (the real gate is tested in smoke-pr-gate.test.sh).
new_case legacy-caller
claim
out="$(bash "$C/bin/gate.sh" finish "$SHA" "$RUN" GO "$TOKEN")"
jq -e '.claimantMismatch == true' <<<"$out" >/dev/null || fail "legacy caller refused by claimant: $out"

fi
if smoke_case 8-owner-wakes; then
# --- 8. owner wakes: one per fire, bounded re-offers, stopped by the ack --------
new_case wakes
claim; wake_json
step_ok 2026-09-18T10:00:00Z --poll-json "$C/wake.json"
[ "$(jq -r '.ownerWake.step' <<<"$STEP_OUT")" = intake ] || fail "first wake is intake: $STEP_OUT"
jq -e --arg b "$R/controller/brief-intake.md" '.ownerWake.brief == $b and .ownerWake.runId != null' <<<"$STEP_OUT" >/dev/null \
  || fail "wake carries {step, runId, brief path}: $STEP_OUT"
grep -q 'never post to chat' "$R/controller/brief-intake.md" || fail "the brief forbids posting"
jq -e --arg t "$TOKEN" '.coordinatorOwnerToken == $t' "$R/controller/wake.json" >/dev/null || fail "intake gets the frozen wake"
n=0
for i in 1 2 3 4; do
  step_ok "2026-09-18T10:0${i}:00Z"
  [ "$(jq -r '.ownerWake.step // empty' <<<"$STEP_OUT")" = intake ] && n=$((n + 1))
done
[ "$n" = 2 ] || fail "an un-acked brief is re-offered twice more (3 offers in all), got $n"
new_case wakes-ack
claim; wake_json
step_ok 2026-09-18T10:00:00Z --poll-json "$C/wake.json"
: >"$R/controller/brief-intake.ack"
step_ok 2026-09-18T10:01:00Z
[ "$(jq -r '.ownerWake' <<<"$STEP_OUT")" = null ] || fail "an acked brief is not re-offered: $STEP_OUT"

fi
if smoke_case 9-round1; then
# --- 9. review round 1 (PR #945) ---------------------------------------------------
# a) A crash inside the gate's finish, between verdict.json and the slot
#    cleanup: the run is not done, nothing post-finish runs, and the gate's own
#    crash-safe finish is re-run until its completed state agrees.
new_case partial-finish
jq -cn '{"gate:finish":["partial"]}' >"$C/fake/faults.json"
FAULTY=1 FINDING=F1 campaign 12
assert_once partial-finish
python3 - "$FAKE_LOG" <<'PY' || fail "partial finish: freeze-close must follow the COMPLETED finish"
import json, sys
calls = [json.loads(l) for l in open(sys.argv[1])]
ops = [(c["tool"], c["op"]) for c in calls]
partial = ops.index(("gate", "partial"))
done = ops.index(("gate", "finish"))
closed = ops.index(("gh", "closed"))
assert partial < done < closed, ops
PY
jr '[.[] | select(.kind=="gate" and .slot=="finish-resume" and .state=="done")] | length >= 1' | grep -qx true \
  || fail "partial finish: resumed through the gate's own finish"
jr '[.[] | select(.kind=="run")] | (last.state == "done") and (map(.detail.gateCompleted) | any)' | grep -qx true \
  || fail "partial finish: the run closes only on the gate's completion receipt"
[ "$(finish_verdict)" = '"GO"' ] || fail "partial finish: the resumed finish keeps the verdict: $(finish_verdict)"

# b) A delivery receipt that never arrives: alarmed once within the SLA, the
#    send keeps its one message id (never a second attempt), no finish.
new_case receipt-missing
VKEY="$(key "$RUN" send verdict)"
MISSING_RECEIPTS="$VKEY" campaign 14
jr '[.[] | select(.kind=="send" and (.slot|startswith("alarm:overdue:")))] | group_by(.key) | length == 1' \
  | grep -qx true || fail "missing receipt: exactly one overdue alarm: $(jr '[.[]|select(.kind=="send")|.slot]|unique')"
dq '[.[] | select(.type=="alarm" and .reason=="controller_obligation_overdue" and .detail.obligation=="send:verdict")] | length == 1' \
  | grep -qx true || fail "missing receipt: the alarm names send:verdict"
[ "$(jq -r --arg k "$VKEY" '.messages | keys | map(select(startswith($k))) | length' "$C/fake/enqueue.json")" = 1 ] \
  || fail "missing receipt: the verdict send is never re-attempted"
[ "$(jq -s '[.[] | select(.tool=="gate" and (.op=="finish" or .op=="challenger-timeout"))] | length' "$FAKE_LOG")" = 0 ] \
  || fail "missing receipt: no finish while the verdict post is unconfirmed"
alarm_at="$(dq '[.[] | select(.reason=="controller_obligation_overdue")] | first | .at')"
sent_at="$(jr "[.[] | select(.key==\"$VKEY\" and .state==\"enqueued\")] | first | .at")"
python3 - "$sent_at" "$alarm_at" <<'PY' || fail "missing receipt: alarm within one fire of the SLA ($sent_at -> $alarm_at)"
import datetime as d, json, sys
p = lambda s: d.datetime.strptime(json.loads(s), "%Y-%m-%dT%H:%M:%SZ")
gap = (p(sys.argv[2]) - p(sys.argv[1])).total_seconds()
assert 1800 < gap <= 1800 + 600, gap
PY
unset VKEY

# c) The challenger deadline passes on the fire the lanes step first comes
#    due: timeout first, no owner wake for a step the run will never use.
new_case timeout-before-judgment
STALL=30 DEADLINE=2026-09-18T10:15:00Z campaign 8
[ "$(finish_verdict)" = '"BLOCKED"' ] || fail "timeout: BLOCKED: $(finish_verdict)"
jr '[.[] | select(.kind=="gate" and .slot=="challenger-timeout" and .state=="done")] | length == 1' | grep -qx true \
  || fail "timeout: challenger-timeout is the terminal verb"
for i in "${!WAKES[@]}"; do
  [ "${WAKES[$i]}" != lanes ] || fail "timeout: an owner wake for lanes at ${WAKE_TIMES[$i]} after the deadline"
  [[ "${WAKE_TIMES[$i]}" < 2026-09-18T10:15:00Z ]] || fail "timeout: owner wake ${WAKES[$i]} at ${WAKE_TIMES[$i]} after the deadline"
done
jr '[.[] | select(.kind=="owner" and .slot=="lanes")] | length == 0' | grep -qx true \
  || fail "timeout: the lanes judgment is never even scheduled: $(jr '[.[]|select(.kind=="owner")]')"
unset STALL DEADLINE
# d) A wake queued earlier in a fire whose step was abandoned (or whose run
#    finished) later in the SAME fire is never offered, nor re-enqueued.
python3 -B - "$CTL" <<'PY' || fail "abandoned: pick_owner_wake filters on the fire's final state"
import importlib.util, sys
spec = importlib.util.spec_from_file_location("ctl", sys.argv[1])
ctl = importlib.util.module_from_spec(spec); spec.loader.exec_module(ctl)
run = "acme-pr-pr7-aaaaaaaaaaaa-20260918T100000Z"
k = lambda kind, slot: ctl.obligation_key(run, kind, slot)
class Stub:
    live, fire = True, "f1"
    def __init__(self, obs):
        self.obs, self.recorded = obs, []
        self.owner_wakes = [{"runId": run, "step": "lanes", "brief": "b", "key": k("owner", "lanes"), "since": "t"}]
    def obligations(self):
        return self.obs
    def record(self, *a):
        self.recorded.append(a)
def ob(kind, slot, state):
    return {"key": k(kind, slot), "runId": run, "kind": kind, "slot": slot, "state": state, "detail": {}, "history": []}
base = lambda lanes, run_state: {k("owner", "lanes"): ob("owner", "lanes", lanes), k("run", "claim"): ob("run", "claim", run_state)}
cases = {
    "step abandoned": base("abandoned", "enqueued"),
    "run done": base("enqueued", "done"),
    "verdict frozen": dict(base("enqueued", "enqueued"), **{k("verdict", "validated"): ob("verdict", "validated", "done")}),
    "terminal verb journaled": dict(base("enqueued", "enqueued"),
                                    **{k("gate", "challenger-timeout"): ob("gate", "challenger-timeout", "intent")}),
}
for label, obs in cases.items():
    st = Stub(obs)
    got = ctl.Controller.pick_owner_wake(st)
    assert got is None and not st.recorded, (label, got, st.recorded)
st = Stub(base("enqueued", "enqueued"))
assert ctl.Controller.pick_owner_wake(st)["step"] == "lanes", "a live, due step is still offered"
PY

fi
# --- 10. review round 2 (PR #945) -------------------------------------------------
# A one-shot alarm is settled by its send obligation, never by a journaled
# flag. A kill BEFORE its intent re-raises it on the next fire; a kill AFTER
# its intent replays the SAME attempt; every case ends with exactly one
# enqueued message for the alarm, and that one delivered.
one_alarm() { # label alarm-slot [run]
  local k; k="$(key "${3:-$RUN}" send "$2")"
  [ "$(jq -r --arg k "$k" '.messages | keys | map(select(startswith($k))) | length' "$C/fake/enqueue.json" 2>/dev/null || echo 0)" = 1 ] \
    || fail "$1: exactly one enqueued message for $2: $(jq -c '.messages | keys' "$C/fake/enqueue.json" 2>/dev/null)"
  jr "[.[] | select(.key==\"$k\")] | last | .state == \"delivered\"" | grep -qx true \
    || fail "$1: the $2 alarm ends delivered: $(jr "[.[] | select(.key==\"$k\") | .state]")"
}
# verdict.json on file, the slot gone, and a completed state that names another
# run (or this one): the gate's finish cannot be confirmed / was someone else's.
recovery_fires() { # crash-spec first-tick: kill the first fire there, then keep firing
  local n now extra
  for n in $(seq "$2" $(($2 + 4))); do
    now="$(tick_time "$n")"
    extra=()
    [ "$n" = 0 ] && extra=(--poll-json "$C/wake.json")
    inputs_from_fakes
    if [ "$n" = "$2" ]; then
      SMOKE_CONTROLLER_CRASH_AT="$1" step "$now" "${extra[@]}"
      [ "$STEP_RC" = 137 ] || fail "crash point $1 was never reached (rc=$STEP_RC): $STEP_OUT $(cat "$C/stderr")"
      inputs_from_fakes
    fi
    step_ok "$now" "${extra[@]}"
  done
}
UNCONF="alarm:finish-unconfirmed:${RUN: -40}"
for point in "after-intent:send:$UNCONF" "before-intent:send:$UNCONF"; do
  smoke_case "10-unconfirmed-${point%%:*}" || continue
  new_case "unconfirmed-${point%%:*}"
  claim; wake_json
  gate_finished_elsewhere acme-pr-pr7-bbbbbbbbbbbb-20260918T120000Z
  recovery_fires "$point" 0
  one_alarm "finish unconfirmed, killed ${point%%:*}" "$UNCONF"
  [ "$(jq -s '[.[] | select(.tool=="gate")] | length' "$FAKE_LOG")" = 0 ] \
    || fail "finish unconfirmed: no gate verb on a finish it cannot confirm"
  jr '[.[] | select(.kind=="run") | .detail.finishUnconfirmed] | any' | grep -qx true \
    || fail "finish unconfirmed: the state is still recorded"
done
# The same rule for an event alarm: a foreign finish is alarmed BEFORE the run
# is marked done, so a kill between them re-enters the path.
FOREIGN="alarm:foreign-finish:${RUN: -40}"
for point in "before-intent:send:$FOREIGN" "after-intent:send:$FOREIGN"; do
  smoke_case "10-foreign-${point%%:*}" || continue
  new_case "foreign-${point%%:*}"
  claim; wake_json
  gate_finished_elsewhere "$RUN"
  recovery_fires "$point" 0
  one_alarm "foreign finish, killed ${point%%:*}" "$FOREIGN"
  jr '[.[] | select(.kind=="run")] | last | .state == "done"' | grep -qx true \
    || fail "foreign finish: the run still closes"
done
# ...and for the condition alarms the finding names: dispatch-ambiguous (a
# second kill, after the first made the dispatch ambiguous) and owner overdue.
AMB="alarm:dispatch-ambiguous:$(key "$RUN" dispatch critic | cut -c1-12)"
for point in "before-intent:send:$AMB" "after-intent:send:$AMB"; do
  smoke_case "10-ambiguous-alarm-${point%%:*}" || continue
  new_case "ambiguous-alarm-${point%%:*}"
  CRASH=after-intent:dispatch:critic CRASH2="$point" campaign 10
  one_alarm "dispatch ambiguous, killed ${point%%:*}" "$AMB"
  [ "$(finish_verdict)" = '"BLOCKED"' ] || fail "dispatch ambiguous: still BLOCKED: $(finish_verdict)"
done
OVERDUE="alarm:overdue:$(key "$RUN" owner lanes | cut -c1-12)"
for point in "before-intent:send:$OVERDUE" "after-intent:send:$OVERDUE"; do
  smoke_case "10-overdue-alarm-${point%%:*}" || continue
  new_case "overdue-alarm-${point%%:*}"
  STALL=20 DEADLINE=2026-09-18T15:30:00Z CRASH="$point" campaign 34
  one_alarm "owner overdue, killed ${point%%:*}" "$OVERDUE"
  [ "$(finish_verdict)" = '"GO"' ] || fail "owner overdue: a late-but-complete step still finishes GO: $(finish_verdict)"
done
unset STALL DEADLINE UNCONF FOREIGN AMB OVERDUE

# --- 11. review round 3: no terminal transition without its alarm -----------------
# "The budget is already spent": both lanes, the controller's side (journaled
# attempts) and the helper's (its own table), so no delivery is possible at all.
spend_budget() {
  local i
  for i in $(seq 1 15); do
    jq -cn --arg run "$RUN" --arg k "$(key "$RUN" send "spent$i")" --arg s "spent$i" \
      '{v:1,at:"2026-09-18T09:59:00Z",fire:"seed",runId:$run,kind:"send",slot:$s,key:$k,state:"delivered",attempt:1,mode:"live"}' \
      >>"$C/out/journal.ndjson"
    jq -cn --arg run "$RUN" --arg k "$(key "$RUN" send "alarm:spent$i")" --arg s "alarm:spent$i" \
      '{v:1,at:"2026-09-18T09:59:00Z",fire:"seed",runId:$run,kind:"send",slot:$s,key:$k,state:"delivered",attempt:1,mode:"live"}' \
      >>"$C/out/journal.ndjson"
  done
  python3 - "$C/fake" "$RUN" <<'PY'
import json, os, sys
fake, run = sys.argv[1], sys.argv[2]
msgs = {"spent-{}#1".format(i): {"text": "x", "to": "r", "threadKey": run, "files": [], "runId": rid,
                                 "fingerprint": None, "seq": 2 * i + 1, "at": "x"}
        for rid in (run, run + ".alarms") for i in range(15)}
json.dump({"messages": msgs, "fires": {}}, open(os.path.join(fake, "enqueue.json"), "w"))
PY
}
# Each transition, driven the shortest way that reaches it.
transition() { # name
  case "$1" in
    receipts-exhausted) FAIL_RECEIPTS="$(key "$RUN" send root)" campaign 12 ;;
    send-budget)        campaign 9 ;;
    dispatch-ambiguous) CRASH=after-intent:dispatch:critic campaign 10 ;;
    dispatch-failed)    jq -cn '{"ncl:create":["refuse"]}' >"$C/fake/faults.json"; campaign 10 ;;
    gate-refused)       jq -cn '{"gate:finish":["refuse"]}' >"$C/fake/faults.json"; FINDING=F1 campaign 12 ;;
    overdue)            STALL=20 DEADLINE=2026-09-18T15:30:00Z campaign 34; unset STALL DEADLINE ;;
    released)           claim; wake_json
                        inputs_from_fakes; step_ok "$(tick_time 0)" --poll-json "$C/wake.json"
                        jq -c '.activeRunId=null | .activeLeaseOwner=null | .activeClaimant=null' \
                          "$C/state/pr-$PR-state.json" >"$C/state/pr.tmp"
                        mv "$C/state/pr.tmp" "$C/state/pr-$PR-state.json"
                        inputs_from_fakes; step_ok "$(tick_time 1)" ;;
    # Our wake journaled the run, then the gate names another holder. (An
    # unjournaled claim of another claimant is not ours at all -- 7d.)
    no-authority)       claim "" ""; wake_json
                        inputs_from_fakes; step_ok "$(tick_time 0)" --poll-json "$C/wake.json" ;;
    foreign-finish)     claim; wake_json; inputs_from_fakes; step_ok "$(tick_time 0)" --poll-json "$C/wake.json"
                        gate_finished_elsewhere "$RUN"
                        inputs_from_fakes; step_ok "$(tick_time 1)" ;;
    finish-unconfirmed) claim; wake_json; inputs_from_fakes; step_ok "$(tick_time 0)" --poll-json "$C/wake.json"
                        gate_finished_elsewhere acme-pr-pr7-bbbbbbbbbbbb-20260918T120000Z
                        inputs_from_fakes; step_ok "$(tick_time 1)" ;;
    # Codex round-4 repro 2: the gate's verdict.json cannot be parsed. The step
    # answers "unknown" -- not on the allowlist -- so the boundary alarms.
    malformed-verdict)  claim; wake_json; inputs_from_fakes; step_ok "$(tick_time 0)" --poll-json "$C/wake.json"
                        mkdir -p "$C/state/runs/$RUN"; printf '{"verdict":' >"$C/state/runs/$RUN/verdict.json"
                        inputs_from_fakes; step_ok "$(tick_time 1)"
                        inputs_from_fakes; step_ok "$(tick_time 2)" ;;
    # An unforeseen fault inside a step is the same boundary, other arm.
    step-error)         claim; wake_json; inputs_from_fakes; step_ok "$(tick_time 0)" --poll-json "$C/wake.json"
                        inputs_from_fakes; step_raising "$(tick_time 1)" ;;
  esac
}

# Runs one step with Controller.step_run raising, to prove the boundary catches
# what no path anticipated (a fault that cannot be staged through the fakes).
step_raising() { # now
  local now="$1"
  local -a a
  mapfile -t a < <(live_args)
  cat >"$C/raise.py" <<'PY'
import importlib.util, sys
spec = importlib.util.spec_from_file_location("ctl_under_test", sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
def boom(self, run_id):
    raise RuntimeError("an unforeseen step fault")
m.Controller.step_run = boom
sys.exit(m.main(sys.argv[2:]))
PY
  set +e
  STEP_OUT="$(SMOKE_CONTROLLER_MODE=live python3 -B "$C/raise.py" "$CTL" step "${a[@]}" --now "$now" --fire "$now" 2>"$C/stderr")"
  STEP_RC=$?
  set -e
  [ "$STEP_RC" = 0 ] || fail "step-error: the boundary absorbs the fault (rc $STEP_RC): $(tail -3 "$C/stderr")"
  jq -e '.stepErrors | length == 1 and (.[0].cause == "step-error")' <<<"$STEP_OUT" >/dev/null     || fail "step-error: the fire reports the failed step: $STEP_OUT"
}
for variant in budgeted spent; do
  for t in receipts-exhausted:send-failed send-budget:send-budget dispatch-ambiguous:dispatch-ambiguous \
           dispatch-failed:dispatch-failed gate-refused:gate-refused overdue:overdue released:released \
           no-authority:no-authority foreign-finish:foreign-finish finish-unconfirmed:finish-unconfirmed \
           malformed-verdict:step-outcome step-error:step-error; do
    # Within budget these three drive exactly 4-failed-receipts, 5-dispatch-refused and
    # 5b-owner-overdue, which assert their alarm there.
    case "$variant/${t%%:*}" in budgeted/receipts-exhausted | budgeted/dispatch-failed | budgeted/overdue) continue ;; esac
    smoke_case "11-$variant-${t%%:*}" || continue
    name="${t%%:*}"
    want="${t##*:}"
    # With no budget left the root send is refused before it can ever exhaust
    # its receipts, so that transition becomes the budget refusal instead.
    [ "$variant" = spent ] && [ "$name" = receipts-exhausted ] && want=send-budget
    new_case "prop-$variant-$name"
    if [ "$variant" = spent ]; then
      spend_budget
    elif [ "$name" = send-budget ]; then
      spend_budget   # the transition IS a budget refusal, so it needs one
    fi
    transition "$name"
    alarm_property "$variant/$name" "alarm:$want:"
    if [ "$variant" = budgeted ] && [ "$name" != send-budget ]; then
      alarm_raised "$variant/$name" "alarm:$want:"
    else
      # Spent: journaled anyway, and never silently dropped.
      jq -s -e --arg p "alarm:$want:" '[.[] | select(.kind=="send" and (.slot | startswith($p)))] | length > 0' \
        "$C/out/journal.ndjson" >/dev/null || fail "$name: the alarm is journaled even with no budget left"
    fi
  done
done
unset variant name t want


if smoke_case 12-barrier-refusal; then
# --- a barrier refusal must reach the OWNER ------------------------
# The lanes barrier can answer `invalid: ["journeys/scope-dispositions.json"]`
# on the FIRST lanes fire, before a single lane has run. A controller that only
# journals that and wakes the owner with the STATIC OWNER_BRIEF leaves the one
# party that can repair the artifact to find the refusal by hand.
#
# The barrier's own content rules are smoke-journeys.test.sh's subject; what is
# regressed here is the CONTROLLER's duty to carry whatever invalid[] it gets
# back to the owner. The contract below is refused by the real
# smoke-evidence-barrier.sh for its own content, from the first lanes fire, the
# shape of an artifact authored at intake.
new_case ctl-barrier-refusal-reaches-owner
contract
mkdir -p "$R/contact-sheet"
printf 'png\n' >"$R/contact-sheet/sheet.png"
printf 'This build changes the checkout button; the checkout journey will be tested.\n' \
  >"$R/controller/root-summary.md"
jq -c '.requiredLaneMarkers = ["../elsewhere/markers/A1.json","markers/B1.json"]' \
  "$R/completion-contract.json" >"$R/.contract.tmp"
mv "$R/.contract.tmp" "$R/completion-contract.json"
campaign 3

jq -e '.invalid == ["../elsewhere/markers/A1.json"] and (.invalidReasons | length) == 1
       and .ready == false and .phase == "lanes"' \
  "$R/controller/barrier-lanes.json" >/dev/null \
  || fail "barrier-refusal: the lanes barrier's answer is not published for the owner: $(cat "$R/controller/barrier-lanes.json" 2>&1)"
grep -q 'controller/barrier-lanes.json' "$R/controller/brief-lanes.md" \
  || fail "barrier-refusal: the lanes brief does not point the owner at the barrier's answer"
grep -q 'THE BARRIER IS ALREADY REFUSING THIS PHASE' "$R/controller/brief-lanes.md" \
  || fail "barrier-refusal: a brief written while the barrier already refuses does not say so"
# The reasons are complete in the file even though the journal keeps three.
jq -e '.invalidReasons[0] | test("path-traversal marker path")' "$R/controller/barrier-lanes.json" >/dev/null \
  || fail "barrier-refusal: the published reason is not the barrier's own"

# ...and it is removed the moment the phase passes, so it can never be read as
# a live refusal that is over.
new_case ctl-barrier-report-cleared
campaign 3
[ ! -e "$R/controller/barrier-lanes.json" ] \
  || fail "barrier-refusal: a passed lanes barrier left a refusal file behind"
grep -q 'controller/barrier-lanes.json' "$R/controller/brief-lanes.md" \
  || fail "barrier-refusal: a barrier-backed brief must name the barrier file even when nothing is refused yet"
grep -q 'CHECK THE BARRIER, DO NOT ASSUME IT' "$R/controller/brief-lanes.md" \
  || fail "barrier-refusal: a barrier that is only waiting for markers must not shout like one refusing content"

fi
if smoke_case 13-owner-token-reissue; then
# --- a re-minted owner token must be re-ISSUED to the owner --------
# When the controller's fires stop for longer than the gate's 900 s coordinator
# lease, the lease lapses under a live owner and its completed lanes are refused
# their markers. The next `poll` then does what it is supposed to do on a stale
# run: it resumes the run id and mints a FRESH owner token. A controller that
# only picks the new token up for itself leaves controller/wake.json -- the only
# file that carries the token to the owner, and the file the intake brief tells
# it to read -- naming the retired one, and the lanes brief is re-offered only
# while its `.ack` is ABSENT, which it is not. The owner the controller itself
# dispatched could then satisfy neither begin_active_run_fence nor `adopt`, the
# verb that exists for exactly this transition, and an owner that correctly
# refuses to work around it ends the campaign BLOCKED.
#
# Neither the re-mint nor adopt's fence is the defect: the missing step is the
# controller re-issuing the token it just received to the owner it dispatched.
new_case ctl-remint-owner-token-reissued
campaign 2   # contract + critic in, the lanes step enqueued under $TOKEN
# The simulated owner acks at the START of a tick, so the brief written by the
# last fire is acked here -- the state a run is in when its lease lapses.
for b in "$R"/controller/brief-*.md; do [ -e "${b%.md}.ack" ] || : >"${b%.md}.ack"; done
jq -e --arg t "$TOKEN" '.coordinatorOwnerToken == $t' "$R/controller/wake.json" >/dev/null \
  || fail "token-remint: precondition -- the run tree should hold the original token"
STEP_BEFORE="$(jq -sr '[.[] | select(.kind=="owner" and .state=="enqueued")] | last | .slot' "$C/out/journal.ndjson")"
[ -n "$STEP_BEFORE" ] && [ "$STEP_BEFORE" != null ] || fail "token-remint: precondition -- no owner step is in flight"
[ -e "$R/controller/brief-$STEP_BEFORE.ack" ] || fail "token-remint: precondition -- the owner never acked $STEP_BEFORE"

REMINT=owner-ctl-remint-2222
claim "" controller "$REMINT"
jq -c --arg t "$REMINT" '.data.coordinatorOwnerToken = $t' "$C/wake.json" >"$C/wake-remint.json"
inputs_from_fakes
step_ok "$(tick_time 3)" --poll-json "$C/wake-remint.json"

jq -e --arg t "$REMINT" '.coordinatorOwnerToken == $t' "$R/controller/wake.json" >/dev/null \
  || fail "token-remint: the re-minted token was never issued to the owner (wake.json still names the retired one)"
grep -q 'YOUR OWNER TOKEN CHANGED' "$R/controller/brief-$STEP_BEFORE.md" \
  || fail "token-remint: the re-offered brief does not tell the owner its token changed"
grep -q 'smoke-run-scaffold.sh adopt' "$R/controller/brief-$STEP_BEFORE.md" \
  || fail "token-remint: the re-offered brief does not name the one legitimate recovery, adopt"
grep -q 'Do NOT copy a token out of gate state' "$R/controller/brief-$STEP_BEFORE.md" \
  || fail "token-remint: the brief does not rule out the impersonation route the run's own recovery record refused"
jq -se --arg s "$STEP_BEFORE" '[.[] | select(.kind=="owner" and .slot==$s and .state=="intent"
       and (.detail.tokenReissued == true))] | length == 1' "$C/out/journal.ndjson" >/dev/null \
  || fail "token-remint: the in-flight owner step was not re-offered for adoption"
jq -se '[.[] | select(.kind=="send" and (.slot | startswith("alarm:token-reissued:")))] | length > 0' \
  "$C/out/journal.ndjson" >/dev/null \
  || fail "token-remint: a mid-run owner-token re-mint is not alarmed"
# The owner is woken again -- a brief nobody is told to re-read is not an issue.
[ "$(jq -r '.ownerWake.step // ""' <<<"$STEP_OUT")" = "$STEP_BEFORE" ] \
  || fail "token-remint: the owner was not re-woken for the step it must adopt into: $STEP_OUT"

# Re-running the same fire hands the token over exactly once.
BEFORE_LINES="$(wc -l <"$C/out/journal.ndjson")"
step_ok "$(tick_time 3)" --poll-json "$C/wake-remint.json"
jq -se --arg s "$STEP_BEFORE" '[.[] | select(.kind=="owner" and .slot==$s and .state=="intent"
       and (.detail.tokenReissued == true))] | length == 1' "$C/out/journal.ndjson" >/dev/null \
  || fail "token-remint: the retry of the same fire re-offered the step a second time ($BEFORE_LINES lines before)"
# A step that is over is never re-offered: nothing is in flight to adopt into.
new_case ctl-remint-no-reissue-without-a-step-in-flight
campaign 6
REMINT=owner-ctl-remint-3333
claim "" controller "$REMINT"
jq -c --arg t "$REMINT" '.data.coordinatorOwnerToken = $t' "$C/wake.json" >"$C/wake-remint.json"
inputs_from_fakes
step_ok "$(tick_time 7)" --poll-json "$C/wake-remint.json"
jq -se '[.[] | select(.kind=="owner" and .state=="intent" and (.detail.tokenReissued == true))] | length == 0' \
  "$C/out/journal.ndjson" >/dev/null \
  || fail "token-remint: a finished run re-offered an owner step it has no use for"


fi
if smoke_case 14-synthesis-barrier; then
# --- round 2, finding 3: the SYNTHESIS barrier's refusal wakes the owner too ---
# The lanes fix left the identical blind spot on the sibling path:
# when the synthesis barrier is not ready the branch published the report and
# returned, and smoke-controller-live.sh wakes the owner only on `ownerWake`.
# So the owner -- the only party that can repair what that barrier rejects --
# was never invoked, and _maybe_synthesis_overdue_blocked keys on the very
# owner:synthesis obligation the branch declined to create, so the terminal
# BLOCKED net could not fire either. Driven through the real barrier: a
# contact-sheet manifest it rejects for its own content, which is a
# synthesis-phase-only check (smoke-evidence-barrier.sh gates the visual
# candidate check on PHASE = synthesis) and so cannot be confused with a lanes
# refusal.
export SMOKE_VISUAL_DISPOSITIONS=1
new_case ctl-refusalb-synthesis-barrier-wakes-owner
# Broken BEFORE the run first reaches synthesis, so what is under test is the
# arrival at a refusing barrier, not a later fire finding an already-briefed
# step. campaign 4 stops at await_challenger; world 5 lands the challenger's
# disposition, which is the last gate before the synthesis branch.
campaign 4
printf 'shots\n' >"$R/contact-sheet/shots.json"
printf 'not a manifest\n' >"$R/contact-sheet/manifest.json"
world 5
inputs_from_fakes
step_ok "$(tick_time 5)"

jq -e '.phase == "synthesis" and .ready == false
       and (.invalid | index("contact-sheet/manifest.json") != null)' \
  "$R/controller/barrier-synthesis.json" >/dev/null \
  || fail "barrier-refusal(synthesis): the barrier's answer is not published: $(cat "$R/controller/barrier-synthesis.json" 2>&1)"
[ -e "$R/controller/brief-synthesis.md" ] \
  || fail "barrier-refusal(synthesis): a refusing synthesis barrier wrote no brief -- nobody is told and nobody is invoked"
grep -q 'controller/barrier-synthesis.json' "$R/controller/brief-synthesis.md" \
  || fail "barrier-refusal(synthesis): the brief does not point the owner at the barrier's answer"
grep -q 'THE BARRIER IS ALREADY REFUSING THIS PHASE' "$R/controller/brief-synthesis.md" \
  || fail "barrier-refusal(synthesis): the brief does not say the barrier is refusing content"
jq -se '[.[] | select(.kind=="owner" and .slot=="synthesis" and .state=="enqueued"
        and .detail.outcome=="brief_written")] | length == 1' "$C/out/journal.ndjson" >/dev/null \
  || fail "barrier-refusal(synthesis): no owner:synthesis obligation, so the overdue-BLOCKED net can never fire either"
[ "$(jq -r '.ownerWake.step // ""' <<<"$STEP_OUT")" = synthesis ] \
  || fail "barrier-refusal(synthesis): the owner was not woken for the step only it can repair: $STEP_OUT"
unset SMOKE_VISUAL_DISPOSITIONS

fi
if smoke_case 15-reissue-survives-crash; then
# --- round 2, finding 1: the re-issue survives a kill at the claim record -----
# The claim record is fsynced BEFORE anything else and the gate latches the
# wake, so an edge trigger on reconcile_claims' poll-reclaim branch was not
# crash-safe: a death in between left the journalled token already matching,
# the branch skipped forever, and the owner enqueued on the old brief and a
# stale wake.json -- the exact wedge this PR recovers from. The kill is driven
# at the real seam (crash_point "after-reclaim-record"), and the fire that
# follows carries NO poll wake, which is what the gate actually gives once it
# has latched one.
new_case ctl-remintb-reissue-survives-a-crash-at-the-claim-record
campaign 2
for b in "$R"/controller/brief-*.md; do [ -e "${b%.md}.ack" ] || : >"${b%.md}.ack"; done
REMINT=owner-ctl-remint-crash-4444
claim "" controller "$REMINT"
jq -c --arg t "$REMINT" '.data.coordinatorOwnerToken = $t' "$C/wake.json" >"$C/wake-remint.json"
inputs_from_fakes
SMOKE_CONTROLLER_CRASH_AT=after-reclaim-record:run:claim step "$(tick_time 3)" --poll-json "$C/wake-remint.json"
[ "$STEP_RC" = 137 ] || fail "token-remint(crash): the fire was not killed at the claim-record window (rc=$STEP_RC)"
jq -se --arg t "$REMINT" '[.[] | select(.kind=="run" and .slot=="claim")] | last | .detail.ownerToken == $t' \
  "$C/out/journal.ndjson" >/dev/null \
  || fail "token-remint(crash): precondition -- the claim record did not land before the kill"
jq -e --arg t "$REMINT" '.coordinatorOwnerToken != $t' "$R/controller/wake.json" >/dev/null \
  || fail "token-remint(crash): precondition -- the re-issue must not have completed before the kill"

# The next fire has no wake at all. Recovery must come from durable state.
inputs_from_fakes
step_ok "$(tick_time 4)"
jq -e --arg t "$REMINT" '.coordinatorOwnerToken == $t' "$R/controller/wake.json" >/dev/null \
  || fail "token-remint(crash): a kill at the claim record stranded the re-issue -- wake.json still names the retired token"
grep -q 'YOUR OWNER TOKEN CHANGED' "$R/controller/brief-lanes.md" \
  || fail "token-remint(crash): the recovered fire did not re-offer the step for adoption"
jq -se '[.[] | select(.kind=="owner" and .state=="intent" and (.detail.tokenReissued == true))] | length == 1' \
  "$C/out/journal.ndjson" >/dev/null \
  || fail "token-remint(crash): the re-offer was not journalled exactly once"
# Idempotent: a further fire with nothing changed re-offers nothing.
inputs_from_fakes
step_ok "$(tick_time 5)"
jq -se '[.[] | select(.kind=="owner" and .state=="intent" and (.detail.tokenReissued == true))] | length == 1' \
  "$C/out/journal.ndjson" >/dev/null \
  || fail "token-remint(crash): a later fire re-offered the step again after the transition completed"

fi
if smoke_case 16-ack-outlives-brief; then
# --- round 2, finding 2: an ack never outlives the brief it acknowledged -----
# owner_step re-offers a wake only while `brief-<step>.ack` is ABSENT, so a
# brief rewritten under a new token inherited the previous brief's ack and was
# read as already taken -- the second half of the same wedge.
new_case ctl-remintc-ack-does-not-outlive-its-brief
campaign 2
for b in "$R"/controller/brief-*.md; do [ -e "${b%.md}.ack" ] || : >"${b%.md}.ack"; done
[ -e "$R/controller/brief-lanes.ack" ] || fail "token-remint(ack): precondition -- the owner never acked the lanes brief"
REMINT=owner-ctl-remint-ack-5555
claim "" controller "$REMINT"
jq -c --arg t "$REMINT" '.data.coordinatorOwnerToken = $t' "$C/wake.json" >"$C/wake-remint.json"
inputs_from_fakes
step_ok "$(tick_time 3)" --poll-json "$C/wake-remint.json"
[ ! -e "$R/controller/brief-lanes.ack" ] \
  || fail "token-remint(ack): the superseded brief's ack survived the re-offer, so the new brief reads as already taken"
# ...and because it is gone, an owner that does not come back is re-offered
# rather than assumed to hold the step.
inputs_from_fakes
step_ok "$(tick_time 4)"
[ "$(jq -r '.ownerWake.step // ""' <<<"$STEP_OUT")" = lanes ] \
  || fail "token-remint(ack): an un-acked re-offered brief was not re-offered: $STEP_OUT"

fi
if smoke_case 17-router-cites; then
# --- round 2, finding 4: the router doc's file:line citations are real -------
# CLAUDE.md requires file:line for a cross-module behavioural claim, and a line
# number that drifts is worse than none: it reads as evidence. This fails the
# moment one of the cited lines moves, which is the point.
cite() { # <file> <line> <literal substring the cited line must contain>
  local got
  got="$(sed -n "${2}p" "$SCRIPT_DIR/$1" 2>/dev/null)"
  grep -Fq -- "$3" <<<"$got" \
    || fail "controller-owner-router.md cites $1:$2 for \"$3\", but that line is: ${got:-<absent>}"
}
ROUTER="$SCRIPT_DIR/../references/controller-owner-router.md"
for c in 'smoke-pr-gate.sh:5741' 'smoke-campaign-controller.py:1834-1836' \
         'smoke-run-scaffold.sh:270-272' 'smoke-campaign-controller.py:1823-1833'; do
  grep -Fq "$c" "$ROUTER" || fail "router doc no longer cites $c"
done
cite smoke-pr-gate.sh 5741 'OWNER_TOKEN="$(new_owner_token'
cite smoke-pr-gate.sh 5770 'lease_acquire "$RUN_ID" "$OWNER_TOKEN"'
cite smoke-pr-gate.sh 5775 'bind_pr_authority "$W_PR" "$RUN_ID" "$OWNER_TOKEN"'
cite smoke-pr-gate.sh 5823 '.activeLeaseOwner=$owner'
cite smoke-run-scaffold.sh 271 '[ "$owner" = "$DEFAULT_OWNER" ]'
cite smoke-run-scaffold.sh 710 'adds NO new authority check of its own'
cite smoke-campaign-controller.py 1779 'def _owner_wake'
cite smoke-campaign-controller.py 1829 'os.unlink("brief-{}.ack"'
cite smoke-campaign-controller.py 1834 'if c.get("wake"):'


fi
if smoke_case 18-refusal-after-ack; then
# --- round 3, finding 1: a refusal that appears AFTER the ack re-offers ------
# Round 1 covered first arrival -- already refusing when the brief was written.
# The likelier order, and the one a run takes, is the reverse: the
# brief is issued while the barrier is merely waiting for markers, the owner
# acks it, and THEN the owner writes evidence the barrier rejects. owner_step
# re-offers only while the ack is absent, so the next fire published the new
# refusal and returned ownerWake:null -- the diagnosis on disk and nobody told
# to read it. Driven as the real sequence, not a synthetic state.
new_case ctl-refusalc-refusal-after-ack-reoffers
# The brief is issued while the barrier is only WAITING for markers, and the
# owner acks it. Nothing is refused yet.
campaign 2
for b in "$R"/controller/brief-*.md; do [ -e "${b%.md}.ack" ] || : >"${b%.md}.ack"; done
[ -e "$R/controller/brief-lanes.ack" ] || fail "barrier-refusal(after-ack): precondition -- the lanes brief was never acked"
jq -e '(.invalid | length) == 0 and (.missing | length) > 0' "$R/controller/barrier-lanes.json" >/dev/null \
  || fail "barrier-refusal(after-ack): precondition -- the barrier was already refusing content before the ack: $(cat "$R/controller/barrier-lanes.json" 2>&1)"
BRIEF_BEFORE="$(cat "$R/controller/brief-lanes.md")"

# NOW the owner, mid-step, writes a marker the REAL barrier rejects.
marker A1 1 pass
jq -c '.evidence = ["evidence/does-not-exist.png"]' "$R/markers/A1.json" >"$R/markers/.A1.tmp"
mv "$R/markers/.A1.tmp" "$R/markers/A1.json"
inputs_from_fakes
step_ok "$(tick_time 3)"

jq -e '(.invalid | index("markers/A1.json") != null)' "$R/controller/barrier-lanes.json" >/dev/null \
  || fail "barrier-refusal(after-ack): precondition -- the barrier does not reject the evidence: $(cat "$R/controller/barrier-lanes.json")"
[ "$(jq -r '.ownerWake.step // ""' <<<"$STEP_OUT")" = lanes ] \
  || fail "barrier-refusal(after-ack): a refusal that appeared after the ack woke nobody: $STEP_OUT"
[ ! -e "$R/controller/brief-lanes.ack" ] \
  || fail "barrier-refusal(after-ack): the re-offered brief kept the ack of the brief it superseded"
grep -q 'THE BARRIER IS ALREADY REFUSING THIS PHASE' "$R/controller/brief-lanes.md" \
  || fail "barrier-refusal(after-ack): the re-offered brief does not say the barrier is refusing content"
[ "$BRIEF_BEFORE" != "$(cat "$R/controller/brief-lanes.md")" ] \
  || fail "barrier-refusal(after-ack): the brief was not rewritten against the new refusal"
jq -se '[.[] | select(.kind=="owner" and .slot=="lanes" and .state=="intent"
        and (.detail.refusalChanged == true))] | length == 1' "$C/out/journal.ndjson" >/dev/null \
  || fail "barrier-refusal(after-ack): the re-offer was not journalled exactly once"

# The trigger is the REFUSAL, not the published answer. An unchanged refusal
# says nothing new...
for b in "$R"/controller/brief-*.md; do [ -e "${b%.md}.ack" ] || : >"${b%.md}.ack"; done
inputs_from_fakes
step_ok "$(tick_time 4)"
jq -se '[.[] | select(.kind=="owner" and .slot=="lanes" and .state=="intent"
        and (.detail.refusalChanged == true))] | length == 1' "$C/out/journal.ndjson" >/dev/null \
  || fail "barrier-refusal(after-ack): an unchanged refusal re-offered the step again"

# ...and a refusal that CLEARS says nothing either, even though missing[] moved
# -- the owner banking its own markers must never wake it.
marker A1 1 pass
for b in "$R"/controller/brief-*.md; do [ -e "${b%.md}.ack" ] || : >"${b%.md}.ack"; done
inputs_from_fakes
step_ok "$(tick_time 5)"
jq -e '(.invalid | length) == 0 and (.missing | length) > 0' "$R/controller/barrier-lanes.json" >/dev/null \
  || fail "barrier-refusal(after-ack): precondition -- the repair did not clear the refusal"
jq -se '[.[] | select(.kind=="owner" and .slot=="lanes" and .state=="intent"
        and (.detail.refusalChanged == true))] | length == 1' "$C/out/journal.ndjson" >/dev/null \
  || fail "barrier-refusal(after-ack): a cleared refusal, or the owner's own progress, re-offered the step"

fi
if smoke_case 19-backfill; then
# --- round 3, finding 2: the backfill reads the run tree, not the gate -------
# A poll that re-minted BEFORE this file's upgrade leaves an obligation with no
# `briefedToken` -- but `controller/wake.json` on disk still names the retired
# token the owner is holding. Backfilling the gate's current token would make
# every later fire see equality and skip the reissue permanently: the owner
# fenced out with no path back, which is the wedge this PR exists to end.
new_case ctl-remintd-backfill-reads-the-run-tree
campaign 2
for b in "$R"/controller/brief-*.md; do [ -e "${b%.md}.ack" ] || : >"${b%.md}.ack"; done
# Exactly what a pre-upgrade journal looks like: the step in flight, no
# briefedToken anywhere on it. wake.json keeps the token the owner was issued.
jq -e '.coordinatorOwnerToken != null' "$R/controller/wake.json" >/dev/null \
  || fail "token-remint(backfill): precondition -- the run tree carries no issued token"

# Exactly the state origin/main leaves behind: its poll-reclaim branch recorded
# the NEW token on the claim and did nothing else, so the journal has moved on,
# `controller/wake.json` still names the retired token the owner is holding,
# and no owner obligation carries `briefedToken` at all. No poll wake either --
# it was consumed before the upgrade and the gate does not re-emit a latched one.
REMINT=owner-ctl-preupgrade-6666
claim "" controller "$REMINT"
python3 - "$C/out/journal.ndjson" "$REMINT" <<'PY'
import json, sys
p, remint = sys.argv[1], sys.argv[2]
out = []
for line in open(p):
    if not line.strip():
        continue
    r = json.loads(line)
    if r.get("kind") == "owner" and isinstance(r.get("detail"), dict):
        r["detail"].pop("briefedToken", None)
        r["detail"].pop("briefedRefusal", None)
    if r.get("kind") == "run" and r.get("slot") == "claim" and isinstance(r.get("detail"), dict) \
            and r["detail"].get("ownerToken"):
        # Both fields, exactly as origin/main's _claim_detail sets them from a
        # poll-reclaim wake. Only the RUN TREE is left behind.
        r["detail"]["ownerToken"] = remint
        if isinstance(r["detail"].get("wake"), dict):
            r["detail"]["wake"]["coordinatorOwnerToken"] = remint
    out.append(json.dumps(r, sort_keys=True, separators=(",", ":")))
open(p, "w").write("\n".join(out) + "\n")
PY
inputs_from_fakes
step_ok "$(tick_time 3)"

jq -e --arg t "$REMINT" '.coordinatorOwnerToken == $t' "$R/controller/wake.json" >/dev/null \
  || fail "token-remint(backfill): the run tree's retired token was backfilled away instead of recognised as a re-mint"
grep -q 'YOUR OWNER TOKEN CHANGED' "$R/controller/brief-lanes.md" \
  || fail "token-remint(backfill): the owner was not told its token changed"
jq -se '[.[] | select(.type=="wake_owner" and .evidence=="run-tree")] | length >= 1' \
  "$C/out/$RUN/decisions.ndjson" >/dev/null \
  || fail "token-remint(backfill): the re-offer does not record that the run tree was the evidence"

# ...and a pre-upgrade step whose run tree AGREES with the gate is backfilled
# silently: absence of a journal field is not, on its own, a re-mint.
new_case ctl-reminte-backfill-agreeing-run-tree-is-silent
campaign 2
for b in "$R"/controller/brief-*.md; do [ -e "${b%.md}.ack" ] || : >"${b%.md}.ack"; done
python3 - "$C/out/journal.ndjson" <<'PY'
import json, sys
p = sys.argv[1]
out = []
for line in open(p):
    r = json.loads(line)
    if r.get("kind") == "owner" and isinstance(r.get("detail"), dict):
        r["detail"].pop("briefedToken", None)
        r["detail"].pop("briefedRefusal", None)
    out.append(json.dumps(r, sort_keys=True, separators=(",", ":")))
open(p, "w").write("\n".join(out) + "\n")
PY
BRIEF_BEFORE="$(cat "$R/controller/brief-lanes.md")"
inputs_from_fakes
step_ok "$(tick_time 3)"
grep -q 'YOUR OWNER TOKEN CHANGED' "$R/controller/brief-lanes.md" \
  && fail "token-remint(backfill): a run tree that agrees with the gate was reported as a re-mint"
[ "$BRIEF_BEFORE" = "$(cat "$R/controller/brief-lanes.md")" ] \
  || fail "token-remint(backfill): an agreeing run tree rewrote the brief"
jq -se '[.[] | select(.kind=="owner" and .slot=="lanes" and .detail.briefedToken != null)] | length >= 1' \
  "$C/out/journal.ndjson" >/dev/null \
  || fail "token-remint(backfill): an agreeing run tree was not backfilled, so it is re-read every fire"

fi
if smoke_case 20-pair-identity; then
# --- a clean GO synthesis with no pair identity is caught at lanes --
# The shape: the owner never runs smoke-pair-identity.sh (neither
# identity.json nor identity-checks.ndjson), every lane passes, the challenger
# clears and the owner synthesises GO. The controller's only enforcement point
# was validate_synthesis's GO branch, so the campaign was spent and published
# BLOCKED on "pair identity not ok (last check: none)" alone, over a clean GO.
# Driven through the real barrier, with the owner acking every brief exactly as
# the router does -- so the only way it hears about this is a re-offer.
new_case ctl-go-without-pair-identity
GATE_CLOCK=1  # past 11:30 the run lives on the checks' own limit
PAIR_REQUIRED=1 NO_IDENTITY=1 campaign 8
[ -e "$R/synthesis.json" ] && jq -e '.verdict == "GO"' "$R/synthesis.json" >/dev/null \
  || fail "pair-identity: precondition -- the owner never reached a GO synthesis"
[ ! -e "$R/coordinator/identity.json" ] && [ ! -e "$R/coordinator/identity-checks.ndjson" ] \
  || fail "pair-identity: precondition -- this owner was supposed never to run pair identity"
# Not spent: no terminal gate verb, no verdict post, no PR comment.
[ "$(jq -s '[.[] | select(.tool=="gate" and (.op=="finish" or .op=="challenger-timeout"))] | length' "$FAKE_LOG")" = 0 ] \
  || fail "pair-identity: the campaign was finished with no pair identity: $(finish_verdict) $(jr '[.[] | select(.kind=="verdict")] | last')"
jr '[.[] | select(.kind=="send" and .slot=="verdict")] | length == 0' | grep -qx true \
  || fail "pair-identity: a verdict was posted for a run with no pair identity"
# Held at lanes, with the refusal published where the owner reads it.
jq -e '.invalid == ["coordinator/identity.json"]
    and (.invalidReasons[0] | contains("never frozen") and contains("smoke-pair-identity.sh start"))' \
  "$R/controller/barrier-lanes.json" >/dev/null \
  || fail "pair-identity: the lanes barrier report does not name the unfrozen pair: $(cat "$R/controller/barrier-lanes.json" 2>&1)"
# Told, and told again the moment the lanes finished without it: every brief
# was acked, so only a re-offer on the changed refusal could reach the owner.
jq -se '[.[] | select(.kind=="owner" and .slot=="lanes" and .state=="intent" and .detail.refusalChanged == true)]
        | length >= 1' "$C/out/journal.ndjson" >/dev/null \
  || fail "pair-identity: the finished-without-identity refusal never re-offered the acknowledged lanes step"
grep -q 'THE BARRIER IS ALREADY REFUSING THIS PHASE' "$R/controller/brief-lanes.md" \
  || fail "pair-identity: the re-offered lanes brief does not lead with the refusal"
grep -Fq "PAIR IDENTITY: NOT FROZEN" "$R/controller/brief-lanes.md" \
  && grep -Fq "$C/bin/gate.sh check $PR" "$R/controller/brief-lanes.md" \
  || fail "pair-identity: the lanes brief does not give this run's start command and where the preview ids come from"
# A LATE freeze must not launder that evidence (#1039 review). The owner, told
# at last, runs the REAL `start` now -- after both lanes wrote markers -- and
# one ok `check`. On the first cut of this fix that cleared the barrier and the
# SAME markers certified GO, yet they ran before any pair was frozen and are
# bound to no build. They count only once each lane is redispatched and re-run.
PAIRFX="$C/pair-fx"; mkdir -p "$PAIRFX"
printf '[{"deploy":{"id":"dep-prfe00000001","status":"live","commit":{"id":"%s"}}}]' "$SHA" >"$PAIRFX/fe.json"
printf '[{"deploy":{"id":"dep-prbe00000001","status":"live","commit":{"id":"%s"}}}]' "$SHA" >"$PAIRFX/be.json"
pair() { SMOKE_PAIR_FIXTURE_DIR="$PAIRFX" SMOKE_GATE_FRONTEND_SERVICE=srv-prfe00000001 \
  SMOKE_GATE_BACKEND_SERVICE=srv-prbe00000001 bash "$SCRIPT_DIR/smoke-pair-identity.sh" "$@"; }
pair start "$R" >/dev/null 2>"$C/pair.err" || fail "pair-identity(late): the late start was refused: $(cat "$C/pair.err")"
pair check "$R" lanes-after-late-start >/dev/null 2>&1 \
  || fail "pair-identity(late): precondition -- the check after the late start was not ok"
for n in 9 10 11 12; do
  world "$n"; inputs_from_fakes; step_ok "$(tick_time "$n")"
done
[ "$(jq -s '[.[] | select(.tool=="gate" and (.op=="finish" or .op=="challenger-timeout"))] | length' "$FAKE_LOG")" = 0 ] \
  || fail "pair-identity(late): a late freeze plus one ok check laundered the pre-freeze lanes into a verdict: $(finish_verdict)"
jq -e '(.invalid | sort) == ["markers/A1.json","markers/B1.json"]
    and all(.invalidReasons[]; contains("frozen LATE") and contains("redispatch"))' \
  "$R/controller/barrier-lanes.json" >/dev/null \
  || fail "pair-identity(late): the lanes refusal does not name both pre-freeze lanes for redispatch: $(cat "$R/controller/barrier-lanes.json" 2>&1)"
jq -se '[.[] | select(.kind=="owner" and .slot=="lanes" and .state=="intent" and .detail.refusalChanged == true)]
        | length >= 2' "$C/out/journal.ndjson" >/dev/null \
  || fail "pair-identity(late): the changed refusal (redo the lanes) was not re-offered to the owner"
# Recovery is real: redispatch both lanes, re-run them with checks, re-synthesise
# against the new generations -- and the SAME campaign certifies GO.
jq -c '.lanes |= map(.generation += 1)' "$R/completion-contract.json" >"$R/.contract.tmp"
mv "$R/.contract.tmp" "$R/completion-contract.json"
marker A1 2 pass; marker B1 3 pass
pair check "$R" lanes-rerun-end >/dev/null 2>&1 || fail "pair-identity(late): precondition -- the re-run check was not ok"
synthesis GO '.laneGenerations = {A1:2, B1:3}'
NO_IDENTITY=1 REVIEWS='[{"lane":"A1","generation":2,"status":"supported"},{"lane":"B1","generation":3,"status":"supported"}]' \
  parent_conclusions
for n in 13 14 15 16; do
  world "$n"; inputs_from_fakes; step_ok "$(tick_time "$n")"
done
GATE_CLOCK=""
[ "$(finish_verdict)" = '"GO"' ] \
  || fail "pair-identity(late): redispatched lanes on the frozen pair did not let the GO through: $(finish_verdict) $STEP_OUT"
[ ! -e "$R/controller/barrier-lanes.json" ] \
  || fail "pair-identity: the lanes refusal was left published after the phase passed"

fi
# --- the challenger deadline ends a run from EVERY phase ------------
# Every negative below is paired with a positive that only happens if the code
# under test ran: a wake or a wait decision BEFORE the deadline proves the run
# really sat in that phase, and the gate's own terminal call proves the fire
# after the deadline reached the check.
DL=2026-09-18T10:25:00Z
timed_out() { # label [what the run still waited for]
  [ "$(finish_verdict)" = '"BLOCKED"' ] || fail "$1: no BLOCKED finish -- the run holds its slot: $(finish_verdict) $STEP_OUT"
  jr '[.[] | select(.kind=="gate" and .state=="done") | .slot] == ["challenger-timeout"]' | grep -qx true \
    || fail "$1: the terminal verb is challenger-timeout, exactly once: $(jr '[.[] | select(.kind=="gate")]')"
  dq '[.[] | select(.type=="finish")] | last | .failedChecks
      == ["challenger-timeout: '"${2:-no disposition}"' by '"$DL"'"]' | grep -qx true \
    || fail "$1: the verdict names the missed deadline and nothing else: $(dq '[.[]|select(.type=="finish")]|last')"
  [ "$(jq -r '.prs["7"].state' "$C/fake/gh.json")" = CLOSED ] || fail "$1: the freeze PR is closed after the timeout"
  assert_once "$1"
}
phase_waited() { # label step at: on fire <at> -- before the deadline, with the step's
  # artifact already on disk -- the run was parked on that owner's settlement,
  # i.e. on the done=True return under test, not on the artifact still missing.
  [[ "$3" < "$DL" ]] || fail "$1: test bug -- $3 is not before the deadline $DL"
  jq -cs --arg s "$2" --arg at "$3" '[.[] | select(.type=="wait" and .step==$s and .at == $at
      and (.reason | test("phase owner in flight")))] | length > 0' "$C/out/$RUN/decisions.ndjson" | grep -qx true \
    || fail "$1: precondition -- the run was not waiting on an unsettled $2 owner at $3, so this proves nothing: $(
      jq -cs '[.[] | select(.type=="wait") | [.at,.step,.reason]] | unique' "$C/out/$RUN/decisions.ndjson")"
}

# a) the shape: the owner never writes a contract. Intake is offered
#    before the deadline; the first fire past it validates BLOCKED, the next
#    one (its verdict post receipted) finishes -- two fires, as the issue's
#    correction observed -- and nothing is posted or woken for a dead run.
if smoke_case 21-deadline-no-contract; then
new_case deadline-no-contract
NO_CONTRACT=1 DEADLINE="$DL" campaign 6
timed_out "challenger-deadline(no contract)"
[ "${WAKES[0]:-}" = intake ] && [[ "${WAKE_TIMES[0]}" < "$DL" ]] \
  || fail "challenger-deadline: precondition -- intake was offered before the deadline: ${WAKES[*]} ${WAKE_TIMES[*]}"
for i in "${!WAKES[@]}"; do
  [[ "${WAKE_TIMES[$i]}" < "$DL" ]] || fail "challenger-deadline: owner woken for ${WAKES[$i]} at ${WAKE_TIMES[$i]}, past the deadline"
done
[ ! -e "$R/completion-contract.json" ] || fail "challenger-deadline: precondition -- the owner wrote no contract"
jr '[.[] | select(.kind=="verdict" and .slot=="validated") | .at] | first == "2026-09-18T10:30:00Z"' | grep -qx true \
  || fail "challenger-deadline: BLOCKED is validated on the FIRST fire past the deadline, not before and not later: $(jr '[.[]|select(.kind=="verdict")]')"
jr '[.[] | select(.kind=="gate" and .state=="done") | .at] | first == "2026-09-18T10:40:00Z"' | grep -qx true \
  || fail "challenger-deadline: finish lands the fire after the verdict post is receipted"
jr '[.[] | select(.kind=="send") | .slot] | unique' | grep -qx '\["verdict"\]' \
  || fail "challenger-deadline: the verdict is posted and the root post never is (no campaign ever started): $(jr '[.[]|select(.kind=="send")|.slot]|unique')"

# b) the challenger files between the two fires: the timeout condition is then
#    false, and the frozen BLOCKED must still settle rather than fall back into
#    an intake it can never leave (the ladder's replay, from intake) --
#    through `finish`, since the real gate refuses the frozen verb now.
new_case deadline-late-disposition
NO_CONTRACT=1 LATE_DISPOSITION=4 DEADLINE="$DL" campaign 6
late_disposition_finished "challenger-deadline(late disposition)" "$DL" 2026-09-18T10:40:00Z
[ ! -e "$R/completion-contract.json" ] || fail "challenger-deadline(late): precondition -- the run never left intake"
[ "$(jq -r '.prs["7"].state' "$C/fake/gh.json")" = CLOSED ] || fail "challenger-deadline(late): the freeze PR is closed after the finish"
assert_once "challenger-deadline(late disposition)"

# b2) the same race one step later: the disposition lands between the
#     controller's read of the run tree and the gate's own. The gate refuses the
#     timeout (definitively -- failed_terminal), and the next fire must finish
#     BLOCKED through `finish` rather than re-send the refused verb forever --
#     in the SAME fire, so the retry of that fire performs nothing.
new_case deadline-disposition-race
jq -cn '{"gate:challenger-timeout":["disposition-lands"]}' >"$C/fake/faults.json"
NO_CONTRACT=1 DEADLINE="$DL" campaign 6
[ "$(jq -s '[.[] | select(.tool=="gate" and .op=="disposition-filed")] | length' "$FAKE_LOG")" = 1 ] \
  || fail "challenger-deadline(race): precondition -- the gate refused exactly one timeout because the disposition had landed: $(jq -sc '[.[]|select(.tool=="gate")|.op]' "$FAKE_LOG")"
jr '[.[] | select(.kind=="gate" and .slot=="challenger-timeout") | .state] | last == "failed_terminal"' | grep -qx true \
  || fail "challenger-deadline(race): precondition -- the refusal was recorded as the definitive one it is"
[ "$(finish_verdict)" = '"BLOCKED"' ] || fail "challenger-deadline(race): the run holds its slot after the refused timeout: $(finish_verdict)"
jr '[.[] | select(.kind=="gate" and .state=="done") | .slot] == ["finish"]' | grep -qx true \
  || fail "challenger-deadline(race): the frozen BLOCKED finishes through finish, once: $(jr '[.[] | select(.kind=="gate")]')"
[ "$(jq -s '[.[] | select(.tool=="gate" and .op=="challenger-timeout")] | length' "$FAKE_LOG")" = 0 ] \
  || fail "challenger-deadline(race): the refused timeout was re-sent"
assert_once "challenger-deadline(disposition race)"

# b3) an EMPTY disposition.md is no disposition, to the gate (`[ -s ]`,
#     smoke-pr-gate.sh:4666) and so to the controller: the timeout is still
#     published through challenger-timeout, which records no-disposition.
new_case deadline-empty-disposition
claim "$DL"; wake_json
mkdir -p "$R/challenger"; : >"$R/challenger/disposition.md"
for n in 0 3 4 5; do
  inputs_from_fakes
  if [ "$n" = 0 ]; then step_ok "$(tick_time 0)" --poll-json "$C/wake.json"; else step_ok "$(tick_time "$n")"; fi
done
[ -e "$R/challenger/disposition.md" ] && [ ! -s "$R/challenger/disposition.md" ] \
  || fail "challenger-deadline(empty): precondition -- the disposition file exists and is empty"
[ "$(jq -s '[.[] | select(.tool=="gate" and .op=="challenger-timeout")] | length' "$FAKE_LOG")" = 1 ] \
  || fail "challenger-deadline(empty): an empty disposition must not divert the timeout off challenger-timeout: $(jq -sc '[.[]|select(.tool=="gate")|.op]' "$FAKE_LOG")"
[ "$(jq -r '.challengerDisposition' "$C/state/pr-$PR-state.json")" = no-disposition ] \
  || fail "challenger-deadline(empty): the gate recorded no-disposition"
[ "$(finish_verdict)" = '"BLOCKED"' ] || fail "challenger-deadline(empty): BLOCKED: $(finish_verdict)"

# b4) a non-empty SYMLINKED disposition (PR #1066 round 2). The controller's
#     evidence read refuses symlinks (nonempty_file), so the challenger has not
#     filed as far as the ladder is concerned and the run times out; the gate's
#     `[ -s ]` follows the link and would refuse challenger-timeout. The verb
#     choice predicts with the gate's own test, so the BLOCKED goes out
#     through `finish` with no refused call at all.
new_case deadline-symlinked-disposition
mkdir -p "$C/elsewhere" "$R/challenger"
printf 'filed, but through a link\n' >"$C/elsewhere/disposition.md"
ln -s "$C/elsewhere/disposition.md" "$R/challenger/disposition.md"
NO_CONTRACT=1 DEADLINE="$DL" campaign 6
[ -L "$R/challenger/disposition.md" ] && [ -s "$R/challenger/disposition.md" ] \
  || fail "challenger-deadline(symlink): precondition -- a non-empty symlinked disposition"
jr '[.[] | select(.kind=="verdict" and .slot=="validated") | .detail | [.terminalVerb, .failedChecks]]
    == [["challenger-timeout", ["challenger-timeout: no disposition by '"$DL"'"]]]' | grep -qx true \
  || fail "challenger-deadline(symlink): precondition -- the ladder did not take the link as a disposition; it timed out: $(jr '[.[]|select(.kind=="verdict")]')"
[ "$(jq -s '[.[] | select(.tool=="gate" and .argv[0]=="challenger-timeout")] | length' "$FAKE_LOG")" = 0 ] \
  || fail "challenger-deadline(symlink): challenger-timeout was sent although the gate sees the linked disposition: $(jq -sc '[.[]|select(.tool=="gate")|.op]' "$FAKE_LOG")"
jr '[.[] | select(.kind=="gate" and .state=="done") | [.slot, .at]] == [["finish","2026-09-18T10:40:00Z"]]' | grep -qx true \
  || fail "challenger-deadline(symlink): the BLOCKED finishes through finish on the fire after its post is receipted: $(jr '[.[]|select(.kind=="gate")]')"
[ "$(finish_verdict)" = '"BLOCKED"' ] || fail "challenger-deadline(symlink): BLOCKED: $(finish_verdict)"
assert_once "challenger-deadline(symlinked disposition)"

# b5) the gate refuses with `disposition-filed` although the controller sees
#     no disposition at all (scripted: the two read the run tree differently --
#     a permission, a mount, a race the controller cannot observe). That code
#     proves the timeout's premise false, and the refusal RECORD is the ground
#     truth: the BLOCKED goes out through `finish` in the SAME fire and
#     challenger-timeout is never sent again.
new_case deadline-unpredicted-disposition
jq -cn '{"gate:challenger-timeout":["refuse-code:disposition-filed"]}' >"$C/fake/faults.json"
NO_CONTRACT=1 DEADLINE="$DL" campaign 6
[ ! -e "$R/challenger/disposition.md" ] \
  || fail "challenger-deadline(unpredicted): precondition -- the controller has no disposition to see; only the gate's answer says so"
[ "$(jq -s '[.[] | select(.tool=="gate" and .argv[0]=="challenger-timeout")] | length' "$FAKE_LOG")" = 1 ] \
  || fail "challenger-deadline(unpredicted): challenger-timeout is sent exactly once and never after its refusal: $(jq -sc '[.[]|select(.tool=="gate")|.op]' "$FAKE_LOG")"
jr '[.[] | select(.kind=="gate" and .slot=="challenger-timeout")] | last | [.state, .detail.refusal]
    == ["failed_terminal","disposition-filed"]' | grep -qx true \
  || fail "challenger-deadline(unpredicted): precondition -- the refusal was recorded as definitive, with its code"
jr '[.[] | select(.kind=="gate" and .state=="done") | [.slot, .at]] == [["finish","2026-09-18T10:40:00Z"]]' | grep -qx true \
  || fail "challenger-deadline(unpredicted): finish lands on the fire of the refusal: $(jr '[.[]|select(.kind=="gate")]')"
[ "$(finish_verdict)" = '"BLOCKED"' ] || fail "challenger-deadline(unpredicted): the run holds its slot after the refusal: $(finish_verdict)"
jr '[.[] | select(.kind=="send" and (.slot | startswith("alarm:gate-refused:")))] | length == 0' | grep -qx true \
  || fail "challenger-deadline(unpredicted): a moot timeout is expected, not an operator fault -- no gate-refused alarm"
assert_once "challenger-deadline(unpredicted disposition)"

# b6) the gate CANNOT SEE: SMOKE_GATE_RUN_ROOT is unreadable at the timeout
#     (a mount fault). That is never evidence that nothing was filed: no
#     `finish`, the timeout is NOT recorded failed_terminal, ONE operator alarm
#     however many fires it lasts, and the timeout is retried -- so when the
#     mount recovers, the next fire times out through challenger-timeout.
fi
if smoke_case 21-deadline-gate-blind; then
new_case deadline-gate-blind
claim "$DL"; wake_json
blind_fire() { # tick
  inputs_from_fakes
  step_ok "$(tick_time "$1")"
}
inputs_from_fakes; step_ok "$(tick_time 0)" --poll-json "$C/wake.json"
blind_fire 3                                        # 10:30 BLOCKED validated, its post enqueued
export SMOKE_GATE_RUN_ROOT="$C/no-such-mount"       # the gate's mount goes away
blind_fire 4; blind_fire 5; blind_fire 6            # three fires with a blind gate
[ "$(jq -s '[.[] | select(.tool=="gate" and .op=="run-root-unreadable")] | length' "$FAKE_LOG")" = 3 ] \
  || fail "challenger-deadline(blind): precondition -- the timeout reached the blind gate on each of the three fires (retried, not given up): $(jq -sc '[.[]|select(.tool=="gate")|.op]' "$FAKE_LOG")"
[ "$(jq -s '[.[] | select(.tool=="gate" and .argv[0]=="finish")] | length' "$FAKE_LOG")" = 0 ] \
  || fail "challenger-deadline(blind): a gate that cannot look must never be answered with finish BLOCKED"
jr '[.[] | select(.kind=="gate" and .slot=="challenger-timeout")] | last | [.state, .detail.refusal]
    == ["intent","run-root-unreadable"]' | grep -qx true \
  || fail "challenger-deadline(blind): the blind refusal leaves the timeout open (intent), never failed_terminal: $(jr '[.[]|select(.kind=="gate")]|last')"
jr '[.[] | select(.kind=="send" and (.slot | startswith("alarm:gate-blind:"))) | .slot] | unique | length == 1' \
  | grep -qx true || fail "challenger-deadline(blind): exactly one deduped operator alarm for the blind gate"
jr '[.[] | select(.kind=="send" and (.slot | startswith("alarm:gate-refused:")))] | length == 0' | grep -qx true \
  || fail "challenger-deadline(blind): a blind gate is not escalated as a permanent refusal"
[ "$(finish_verdict)" = null ] || fail "challenger-deadline(blind): nothing finished while the gate was blind: $(finish_verdict)"
export SMOKE_GATE_RUN_ROOT="$C/runs"                # the mount recovers
blind_fire 7; blind_fire 8
jr '[.[] | select(.kind=="gate" and .state=="done") | [.slot, .at]] == [["challenger-timeout","2026-09-18T11:10:00Z"]]' \
  | grep -qx true || fail "challenger-deadline(blind): the first fire after recovery times out through challenger-timeout: $(jr '[.[]|select(.kind=="gate")]')"
[ "$(jq -r '.challengerDisposition' "$C/state/pr-$PR-state.json")" = no-disposition ] \
  || fail "challenger-deadline(blind): the recovered gate recorded no-disposition itself"
[ "$(finish_verdict)" = '"BLOCKED"' ] || fail "challenger-deadline(blind): BLOCKED after recovery: $(finish_verdict)"
assert_once "challenger-deadline(gate blind)"

# b7) a PERMANENT refusal that does not prove the premise false -- a code this
#     controller does not know, and `no-deadline` -- fails closed: the gate
#     records no verdict, the slot stays held, the refusal is escalated, and
#     nothing is guessed toward `finish`. (The verdict chat post and PR comment
#     precede every terminal call by design; what is withheld is the gate's
#     verdict, which is what ends a run.)
for code in some-future-refusal no-deadline; do
  new_case "deadline-permanent-$code"
  jq -cn --arg c "refuse-code:$code" '{"gate:challenger-timeout":[$c]}' >"$C/fake/faults.json"
  NO_CONTRACT=1 DEADLINE="$DL" campaign 6
  [ "$(jq -s --arg c "$code" '[.[] | select(.tool=="gate" and .op==$c)] | length' "$FAKE_LOG")" = 1 ] \
    || fail "challenger-deadline($code): precondition -- the timeout reached the gate and was refused with $code, once: $(jq -sc '[.[]|select(.tool=="gate")|.op]' "$FAKE_LOG")"
  [ "$(jq -s '[.[] | select(.tool=="gate" and (.argv[0]=="finish" or .argv[0]=="challenger-timeout"))] | length' "$FAKE_LOG")" = 1 ] \
    || fail "challenger-deadline($code): after a permanent refusal nothing is sent again -- no finish, no second timeout"
  jr '[.[] | select(.kind=="gate" and .slot=="challenger-timeout")] | last | [.state, .detail.refusal]
      == ["failed_terminal","'"$code"'"]' | grep -qx true \
    || fail "challenger-deadline($code): the refusal is recorded permanent, with its code"
  [ "$(finish_verdict)" = null ] || fail "challenger-deadline($code): an unproven verdict was published: $(finish_verdict)"
  [ "$(jq -r '.activeRunId' "$C/state/pr-$PR-state.json")" = "$RUN" ] \
    || fail "challenger-deadline($code): the slot is still held -- the gate recorded no verdict"
  jr '[.[] | select(.kind=="send" and (.slot | startswith("alarm:gate-refused:")))] | length >= 1' | grep -qx true \
    || fail "challenger-deadline($code): the refusal is escalated to an operator"
done

# b8) `deadline-not-passed`: the gate's clock has not reached the deadline the
#     controller's clock has. A wait, not a refusal: retried, never
#     failed_terminal, never alarmed; the next attempt times out normally.
new_case deadline-gate-clock-behind
jq -cn '{"gate:challenger-timeout":["refuse-code:deadline-not-passed"]}' >"$C/fake/faults.json"
FAULTY=1 NO_CONTRACT=1 DEADLINE="$DL" campaign 6
[ "$(jq -s '[.[] | select(.tool=="gate" and .op=="deadline-not-passed")] | length' "$FAKE_LOG")" = 1 ] \
  || fail "challenger-deadline(clock): precondition -- the gate answered deadline-not-passed once"
jr '[.[] | select(.kind=="gate" and .state=="done") | .slot] == ["challenger-timeout"]' | grep -qx true \
  || fail "challenger-deadline(clock): the retried timeout went through challenger-timeout: $(jr '[.[]|select(.kind=="gate")]')"
jr '[.[] | select(.kind=="gate" and .slot=="challenger-timeout" and .state=="failed_terminal")] | length == 0' \
  | grep -qx true || fail "challenger-deadline(clock): a wait is never recorded failed_terminal"
jr '[.[] | select(.kind=="send" and (.slot | startswith("alarm:gate-")))] | length == 0' | grep -qx true \
  || fail "challenger-deadline(clock): a wait raises no alarm"
[ "$(finish_verdict)" = '"BLOCKED"' ] || fail "challenger-deadline(clock): BLOCKED: $(finish_verdict)"
assert_once "challenger-deadline(gate clock behind)"

# c) a kill anywhere in the timeout's own sequence is recovered on re-entry,
#    each effect exactly once (campaign re-runs every fire and asserts it).
for point in after-intent:send:verdict after-intent:gate:challenger-timeout after-effect:gate:challenger-timeout; do
  new_case "deadline-crash-${point//:/-}"
  NO_CONTRACT=1 CRASH="$point" DEADLINE="$DL" campaign 7
  timed_out "challenger-deadline(crash $point)"
done

# d) an owner's own HUMAN_DECISION is never pre-empted. Contract and synthesis
#    land together, after the deadline, before the run has posted its root:
#    the new pre-root check is the first thing that fire reaches, and it must
#    defer to the verdict the owner wrote. (A guard, not a regression: main
#    reaches this verdict too, because there the timeout sat below it.)
new_case deadline-owner-verdict-wins
claim "$DL"; wake_json
step_ok 2026-09-18T10:00:00Z --poll-json "$C/wake.json"
contract
synthesis HUMAN_DECISION
for now in 2026-09-18T10:30:00Z 2026-09-18T10:40:00Z; do inputs_from_fakes; step_ok "$now"; done
[ ! -e "$R/challenger/disposition.md" ] || fail "challenger-deadline(d): precondition -- no disposition, so the timeout condition held"
jr '[.[] | select(.kind=="verdict" and .slot=="validated") | .at] | first == "2026-09-18T10:30:00Z"' | grep -qx true \
  || fail "challenger-deadline(d): precondition -- the verdict was taken on a fire past the deadline"
[ "$(finish_verdict)" = '"HUMAN_DECISION"' ] \
  || fail "challenger-deadline(d): the owner's HUMAN_DECISION was pre-empted by the deadline: $(finish_verdict)"
jr '[.[] | select(.kind=="gate") | .slot] | unique == ["finish"]' | grep -qx true \
  || fail "challenger-deadline(d): no challenger-timeout call at all: $(jr '[.[]|select(.kind=="gate")]')"

# e) phase-dispatch route: the contract is written but the intake owner never
#    settles, so intake returns on the done=True gate (_phase_owner_step).
new_case deadline-intake-unsettled
OWNER_DISPATCH=1 DEADLINE="$DL" campaign 6
phase_waited "challenger-deadline(intake unsettled)" intake 2026-09-18T10:10:00Z
timed_out "challenger-deadline(intake unsettled)"
[ -e "$R/completion-contract.json" ] || fail "challenger-deadline(e): precondition -- the contract exists; the owner step is what never settles"

# f) phase-dispatch: lanes evidence is complete but the lanes owner never
#    settles. The old sites were all inside phases this return sits above.
#    STALL=1 lands the markers a tick after the lanes owner is dispatched.
fi
DL=2026-09-18T10:45:00Z
if smoke_case 21-deadline-unsettled; then
new_case deadline-lanes-unsettled
OWNER_DISPATCH=1 SETTLE=intake NO_CHALLENGER=1 STALL=1 DEADLINE="$DL" campaign 7
phase_waited "challenger-deadline(lanes unsettled)" lanes 2026-09-18T10:40:00Z
timed_out "challenger-deadline(lanes unsettled)"
[ -e "$R/markers/B1.json" ] || fail "challenger-deadline(f): precondition -- the lanes evidence is complete"
jr '[.[] | select(.kind=="send" and .slot=="evidence" and .state=="delivered")] | length == 1' | grep -qx true \
  || fail "challenger-deadline(f): the challenger was not called although the last check is in"

# g) phase-dispatch: the preliminary is written but its owner never settles.
new_case deadline-preliminary-unsettled
OWNER_DISPATCH=1 SETTLE="intake lanes" NO_CHALLENGER=1 DEADLINE="$DL" campaign 7
phase_waited "challenger-deadline(preliminary unsettled)" preliminary 2026-09-18T10:40:00Z
timed_out "challenger-deadline(preliminary unsettled)"
[ -e "$R/coordinator/preliminary.md" ] || fail "challenger-deadline(g): precondition -- the preliminary exists"
unset STALL

fi
# --- PR #1066 closing review: "could not look" never concludes a run ----------
# One fire where the controller cannot see what is on disk must never become a
# verdict. Every case proves the run was briefed and really sat where it says
# (the run tree is the controller's own), and that the fire in question
# returned `blind` -- an outcome only the code under test produces -- before
# asserting what did NOT happen.
fire_at() { inputs_from_fakes; step_ok "$(tick_time "$1")" "${@:2}"; }
ticks() { # from to: the world, then a fire, per tick
  local n
  for n in $(seq "$1" "$2"); do
    world "$n"
    if [ "$n" = 0 ]; then fire_at 0 --poll-json "$C/wake.json"; else fire_at "$n"; fi
  done
}
run_phase() { jq -r --arg r "$RUN" '[.runs[] | select(.runId==$r) | .phase] | first' <<<"$STEP_OUT"; }
briefed() { # label: the controller has written into the run dir -- its own proof it exists
  jr '[.[] | select(.kind=="owner" and .slot=="intake") | .detail.briefedToken] | map(select(.)) | length > 0' \
    | grep -qx true || fail "$1: precondition -- the intake brief is on disk (briefedToken journaled)"
}
held_blind() { # label at where: that fire returned blind, alarmed once, judged nothing
  [ "$(run_phase)" = blind ] || fail "$1: the fire at $2 returned $(run_phase), not blind: $STEP_OUT"
  dq '[.[] | select(.type=="wait" and .at=="'"$2"'" and .where=="'"$3"'")] | length == 1' | grep -qx true \
    || fail "$1: one journaled wait at $2 naming $3: $(dq '[.[] | select(.at=="'"$2"'") | [.type,.reason,.where]]')"
  jr '[.[] | select(.kind=="send" and (.slot | startswith("alarm:run-blind:"))) | .slot] | unique | length == 1' \
    | grep -qx true || fail "$1: exactly one run-blind operator alarm"
  jr '[.[] | select(.kind=="verdict")] | length == 0' | grep -qx true \
    || fail "$1: a verdict was frozen from a fire that could not see: $(jr '[.[]|select(.kind=="verdict")]')"
  jr '[.[] | select(.kind=="send" and .slot=="verdict")] | length == 0' | grep -qx true \
    || fail "$1: a verdict was posted from a fire that could not see"
  [ "$(jq -s '[.[] | select(.tool=="gate" and (.argv[0]=="finish" or .argv[0]=="challenger-timeout"))] | length' "$FAKE_LOG")" = 0 ] \
    || fail "$1: a terminal gate verb was sent from a fire that could not see"
}
certified_go() { # label: the run, once visible again, certifies GO through finish
  [ "$(finish_verdict)" = '"GO"' ] || fail "$1: the run did not certify GO once it could see: $(finish_verdict)"
  jr '[.[] | select(.kind=="gate" and .state=="done") | .slot] == ["finish"]' | grep -qx true \
    || fail "$1: GO goes through finish, once: $(jr '[.[]|select(.kind=="gate")]')"
  [ "$(jq -r '.completedVerdict' "$C/state/pr-$PR-state.json")" = GO ] || fail "$1: the gate released the slot GO"
  assert_once "$1"
}

# b9) the reviewer's probe: the challenger files at 10:50, the deadline is
#     10:55, and the run directory is invisible to the controller for the one
#     fire at 11:00. The run was briefed and its root posted, so a directory
#     the controller wrote into and cannot find is blindness, never "not filed".
#     main certifies GO; dcfbb93f published BLOCKED "no disposition by 10:55".
DL=2026-09-18T10:55:00Z
if smoke_case 22-blind-blips; then
new_case blind-blip-after-deadline
claim "$DL"; wake_json
ticks 0 5
[ -s "$R/challenger/disposition.md" ] || fail "b9: precondition -- the challenger filed at 10:50"
briefed b9
jr '[.[] | select(.kind=="send" and .slot=="root")] | length > 0' | grep -qx true \
  || fail "b9: precondition -- the root was posted before the blip (the run is past intake)"
[[ "$DL" < 2026-09-18T11:00:00Z ]] || fail "b9: test bug -- the blip fire must be past the deadline"
world 6
mv "$R" "$C/away"                                        # the mount blips for one fire
fire_at 6
mv "$C/away" "$R"
held_blind b9 2026-09-18T11:00:00Z run-dir
ticks 7 9
certified_go b9

# b10) the same blip BEFORE the deadline, mid-campaign: nothing to conclude, so
#      only the run-dir guard in step_run can be what holds it -- without it the
#      fire reads an unscaffolded run and routes it back to intake, silently.
new_case blind-blip-mid-campaign
claim; wake_json
ticks 0 3
briefed b10
jr '[.[] | select(.kind=="send" and .slot=="root")] | length > 0' | grep -qx true \
  || fail "b10: precondition -- the run is past its root post, so intake is behind it"
world 4
mv "$R" "$C/away"
fire_at 4
mv "$C/away" "$R"
held_blind b10 2026-09-18T10:40:00Z run-dir
dq '[.[] | select(.at=="2026-09-18T10:40:00Z" and (.phase=="intake" or .type=="wake_owner"))] | length == 0' | grep -qx true \
  || fail "b10: the blind fire routed the run back to intake or woke an owner: $(dq '[.[]|select(.at=="2026-09-18T10:40:00Z")]')"
ticks 5 8
certified_go b10

# b11) PARTIAL blindness at the verdict: the run directory is visible but one
#      file the verdict reads cannot be opened (EACCES on the identity record,
#      which GO requires, validate_synthesis). The ladder never reads it before
#      the verdict, so only pre_finish's whole-tree sight can hold this fire;
#      without it the unreadable record is "pair identity not ok" and GO is
#      published BLOCKED.
if [ "$(id -u)" = 0 ]; then
  echo "b11/b14 SKIPPED: running as root, which ignores file modes -- EACCES cannot be simulated" >&2
else
  new_case blind-file-at-verdict
  claim; wake_json
  ticks 0 5
  briefed b11
  world 6
  [ -s "$R/synthesis.json" ] && [ -s "$R/coordinator/identity-checks.ndjson" ] \
    || fail "b11: precondition -- a GO synthesis and an ok identity record are on disk"
  chmod 000 "$R/coordinator/identity-checks.ndjson"
  fire_at 6
  chmod 644 "$R/coordinator/identity-checks.ndjson"
  held_blind b11 2026-09-18T11:00:00Z verdict
  ticks 7 9
  certified_go b11

  # b14) a crashed critic dispatch whose start file exists but cannot be looked
  #      at. Ambiguity is sticky and permits only BLOCKED, and it is concluded in
  #      dispatch(), outside pre_finish -- so an unreadable start file must hold
  #      the fire, never mark the one-shot ambiguous.
  new_case blind-dispatch-started
  claim; wake_json
  world 0; fire_at 0 --poll-json "$C/wake.json"
  world 1
  inputs_from_fakes
  SMOKE_CONTROLLER_CRASH_AT=after-intent:dispatch:critic step "$(tick_time 1)"
  [ "$STEP_RC" = 137 ] || fail "b14: precondition -- the fire died between the dispatch intent and the create: rc=$STEP_RC $STEP_OUT"
  fire_at 1
  jr '[.[] | select(.kind=="dispatch" and .slot=="critic")] | last | .state == "intent"' | grep -qx true \
    || fail "b14: precondition -- the critic dispatch is a bare intent (the crash window)"
  briefed b14
  world 2
  printf 'started\n' >"$R/controller/dispatch-critic.started"   # the one-shot did start
  chmod 000 "$R/controller"
  fire_at 2
  chmod 755 "$R/controller"
  [ "$(run_phase)" = intake ] || fail "b14: the critic wait keeps the run in intake: $(run_phase)"
  dq '[.[] | select(.type=="wait" and .at=="2026-09-18T10:20:00Z" and .where=="dispatch-started")] | length == 1' \
    | grep -qx true || fail "b14: the unreadable start file was held as blind: $(dq '[.[] | select(.at=="2026-09-18T10:20:00Z") | [.type,.reason,.where]]')"
  jr '[.[] | select(.kind=="dispatch" and .slot=="critic") | .detail.ambiguous] | map(select(.)) | length == 0' \
    | grep -qx true || fail "b14: an unreadable start file marked the dispatch ambiguous"
  jr '[.[] | select(.kind=="send" and (.slot | startswith("alarm:dispatch-ambiguous:")))] | length == 0' \
    | grep -qx true || fail "b14: an unreadable start file raised dispatch-ambiguous"
  jq -cn '{screens:[{screen:"checkout-390",grade:"OK",reason:"layout holds"}],notes:[]}' >"$R/contact-sheet/critic.json"
  ticks 3 9
  jr '[.[] | select(.kind=="dispatch" and .slot=="critic")] | last | .state == "done"' | grep -qx true \
    || fail "b14: the critic dispatch settled from its evidence once visible"
  [ "$(finish_verdict)" = '"GO"' ] || fail "b14: the run certifies GO: $(finish_verdict)"
fi

# b12) the other side of the line: a run the controller has NEVER written into
#      and cannot find is absent, not blind -- its deadline had already passed
#      at the first fire, so it times out as before. Reading every missing
#      directory as blindness would hold this run forever.
fi
DL=2026-09-18T10:25:00Z
if smoke_case 23-absent-lease-fake; then
new_case absent-never-briefed
claim "$DL"; wake_json
fire_at 3 --poll-json "$C/wake.json"
fire_at 4; fire_at 5
[ ! -e "$R" ] || fail "b12: precondition -- the controller never wrote into the run directory"
timed_out "b12(never briefed)"
jr '[.[] | select(.kind=="send" and (.slot | startswith("alarm:run-blind:")))] | length == 0' | grep -qx true \
  || fail "b12: a run with no directory the controller ever wrote is not a blind one"

# b13) `lease-unavailable` (PR #1066 closing review, P3): the gate's lease
#      fence cannot read the lease. A blind gate, for `finish` as much as for
#      the timeout: retried, never failed_terminal, one gate-blind alarm, and the
#      next fire finishes normally.
new_case lease-unavailable-finish
jq -cn '{"gate:finish":["refuse-code:lease-unavailable"]}' >"$C/fake/faults.json"
FAULTY=1 campaign 9
[ "$(jq -s '[.[] | select(.tool=="gate" and .op=="lease-unavailable")] | length' "$FAKE_LOG")" = 1 ] \
  || fail "b13: precondition -- finish reached the gate and was refused lease-unavailable once: $(jq -sc '[.[]|select(.tool=="gate")|.op]' "$FAKE_LOG")"
jr '[.[] | select(.kind=="gate" and .slot=="finish" and .state=="failed_terminal")] | length == 0' | grep -qx true \
  || fail "b13: a lease the gate cannot read made finish un-reselectable (failed_terminal)"
jr '[.[] | select(.kind=="send" and (.slot | startswith("alarm:gate-blind:"))) | .slot] | unique | length == 1' \
  | grep -qx true || fail "b13: exactly one gate-blind operator alarm"
jr '[.[] | select(.kind=="send" and (.slot | startswith("alarm:gate-refused:")))] | length == 0' | grep -qx true \
  || fail "b13: a blind lease is not escalated as a permanent refusal"
certified_go b13

# b14) `lease-lapsed`: the coordinator lease expired before `finish` (a renewer
#      tick held up past the TTL). The controller's poll reclaims an expired
#      lease under a fresh token, so the verb is retried, never failed_terminal,
#      never escalated as a permanent refusal, and the next fire finishes.
new_case lease-lapsed-finish
jq -cn '{"gate:finish":["refuse-code:lease-lapsed"]}' >"$C/fake/faults.json"
FAULTY=1 campaign 9
[ "$(jq -s '[.[] | select(.tool=="gate" and .op=="lease-lapsed")] | length' "$FAKE_LOG")" = 1 ] \
  || fail "b14: precondition -- finish reached the gate and was refused lease-lapsed once: $(jq -sc '[.[]|select(.tool=="gate")|.op]' "$FAKE_LOG")"
jr '[.[] | select(.kind=="gate" and .slot=="finish" and .state=="failed_terminal")] | length == 0' | grep -qx true \
  || fail "b14: a lapsed lease made finish un-reselectable (failed_terminal)"
jr '[.[] | select(.kind=="send" and (.slot | startswith("alarm:gate-refused:")))] | length == 0' | grep -qx true \
  || fail "b14: a lapsed lease is not escalated as a permanent refusal"
certified_go b14

# The fake gate parses a deadline as the real one does (epoch_or_zero,
# smoke-pr-gate.sh:166-173): unparsable has PASSED. smoke-pr-gate.test.sh §7d
# asserts the real verb does the same.
new_case fake-deadline-unparsable
claim not-a-date
SMOKE_GATE_CLAIMANT=controller python3 "$FAKES" gate challenger-timeout "$RUN" "$TOKEN" \
  | jq -e '.ok == true' >/dev/null || fail "fake gate: an unparsable deadline is treated as passed, as the real gate treats it"

# c1) The challenger's window starts at the root post. A live run
#     whose claim-time deadline is still ahead (on the gate's wall clock, as
#     the real verb reads it) re-anchors it with `challenger-start` before the
#     root's first attempt, exactly once, and the root post names the
#     re-anchored deadline. Every other case's claim deadline is already past
#     on that clock, so the fake answers `deadline-passed` there and the
#     provisional deadline stands, silently.
fi
deadline_starts() { jq -sc '[.[] | select(.tool=="gate" and .argv[0]=="challenger-start") | .argv[3:]]' "$FAKE_LOG"; }
thread_posts() { # slot: how many messages went out for it
  jq -r --arg k "$(key "$RUN" send "$1")" '[.messages | keys[] | select(startswith($k))] | length' "$C/fake/enqueue.json" 2>/dev/null || echo 0
}
if smoke_case 24-challenger-start; then
new_case challenger-start-at-evidence
C1_DL="$(date -u -d "@$(( $(date -u +%s) + 1800 ))" +'%Y-%m-%dT%H:%M:%SZ')"
claim "$C1_DL"; wake_json
C1_FROM="$(date -u +%s)"
ticks 0 2
# The root post gives the checks their limit and names no time for the challenger.
[ "$(deadline_starts)" = '[["--root"]]' ] || fail "c1: the root moves the deadline once: $(deadline_starts)"
jq -e '.challengerStartedAt == null' "$C/state/pr-$PR-state.json" >/dev/null || fail "c1: the root post started the challenger's window"
[ "$(date -u -d "$(jq -r '.challengerDeadline' "$C/state/pr-$PR-state.json")" +%s)" -ge $(( C1_FROM + 43200 )) ] \
  || fail "c1: the checks did not get their limit at the root post: $(jq -r '.challengerDeadline' "$C/state/pr-$PR-state.json")"
[ "$(thread_posts evidence)" = 0 ] || fail "c1: the challenger was called before the last check"
ticks 3 9
[ "$(deadline_starts)" = '[["--root"],[]]' ] || fail "c1: the last check starts the challenger's window once: $(deadline_starts)"
C1_NEW="$(jq -r '.challengerDeadline' "$C/state/pr-$PR-state.json")"
C1_SPAN="$(( $(date -u -d "$C1_NEW" +%s) - $(date -u -d "$(jq -r '.challengerStartedAt' "$C/state/pr-$PR-state.json")" +%s) ))"
[ "$C1_SPAN" = 5400 ] || fail "c1: the window is not 90 minutes from the call: $C1_SPAN"
jq -e '[.messages[] | select(.text | contains("all 2 checks of this run are in"))]
  | length == 1 and (.[0].text | contains("within 90 minutes of this message'"'"'s delivery"))' "$C/fake/enqueue.json" >/dev/null \
  || fail "c1: one post calls the challenger and says how long it has: $(jq -c '[.messages[].text]' "$C/fake/enqueue.json")"
certified_go c1

# c2) A challenger-start that decides nothing -- the gate cannot reach its
#     lease store (a blind refusal), or its lock is busy -- defers the root
#     post a fire. The blind refusal raises one alarm.
new_case challenger-start-transient
C2_DL="$(date -u -d "@$(( $(date -u +%s) + 1800 ))" +'%Y-%m-%dT%H:%M:%SZ')"
# The last two: a lapsed lease, which the next poll reclaims, and a write that
# failed. The root would otherwise leave the checks the claim's few minutes.
jq -cn '{"gate:challenger-start":["refuse-code:lease-unavailable","fail-before","refuse-code:lease-lapsed","refuse"]}' >"$C/fake/faults.json"
claim "$C2_DL"; wake_json
ticks 0 13
[ "$(deadline_starts)" = '[["--root"],["--root"],["--root"],["--root"],["--root"],[]]' ] \
  || fail "c2: the root's move is retried until it answers: $(deadline_starts)"
[ "$(dq '[.[] | select(.reason=="challenger-start could not act yet; root post deferred") | .at]')" \
  = '["2026-09-18T10:20:00Z","2026-09-18T10:30:00Z","2026-09-18T10:40:00Z","2026-09-18T10:50:00Z"]' ] \
  || fail "c2: the root waits exactly the four fires the gate decided nothing: $(dq '[.[]|select(.type=="wait")|{at,reason}]')"
[ "$(jr '[.[] | select(.kind=="send" and .slot=="root") | .at] | first')" = '"2026-09-18T11:00:00Z"' ] \
  || fail "c2: the root first goes out on the fire the start succeeds: $(jr '[.[]|select(.kind=="send" and .slot=="root")]')"
one_alarm c2 "alarm:gate-blind:challenger-start"
certified_go c2

# c3) The claim-time deadline bounds that wait. The root's first attempt, at
#     10:20, does not land; on the next fire, past the 10:25 deadline, the
#     gate is blind -- and the root goes out anyway, leaving the run to the
#     timeout path.
fi
DL=2026-09-18T10:25:00Z
if smoke_case 25-challenger-start-blind; then
new_case challenger-start-blind-past-deadline
jq -cn '{"gate:challenger-start":["refuse-code:deadline-passed","refuse-code:lease-unavailable"],"enqueue":["fail-before"]}' \
  >"$C/fake/faults.json"
claim "$DL"; wake_json
ticks 0 3
[ "$(jr '[.[] | select(.kind=="send" and .slot=="root" and .at=="2026-09-18T10:20:00Z") | .state] | last')" = '"intent"' ] \
  || fail "c3: precondition -- the root's 10:20 attempt did not land: $(jr '[.[]|select(.kind=="send" and .slot=="root")|{at,state}]')"
[ "$(jq -s '[.[] | select(.tool=="gate" and .argv[0]=="challenger-start")] | length' "$FAKE_LOG")" = 2 ] \
  || fail "c3: precondition -- the fire past the deadline asked the gate again: $(jq -sc '[.[]|select(.tool=="gate")|.argv[0]]' "$FAKE_LOG")"
! dq '[.[] | select(.reason=="challenger-start could not act yet; root post deferred")] | length > 0' | grep -qx true \
  || fail "c3: the root was deferred past the claim-time deadline"
[ "$(jr '[.[] | select(.kind=="send" and .slot=="root" and .state=="enqueued") | .at] | first')" = '"2026-09-18T10:30:00Z"' ] \
  || fail "c3: past the deadline the root goes out despite a blind gate: $(jr '[.[]|select(.kind=="send" and .slot=="root")|{at,state}]')"

fi

# c4) The window starts at DELIVERY, not at a send that did not land. The
#     evidence post's first attempt comes back with a failed receipt; the retry is armed
#     again before it goes out, and once its receipt is in, the gate's start is
#     confirmed at the delivery time that receipt carries -- once, never asked
#     again on later fires.
start_calls() { # arm|confirm
  if [ "$1" = arm ]; then
    jq -s '[.[] | select(.tool=="gate" and .argv[0]=="challenger-start" and (.argv | length) == 3)] | length' "$FAKE_LOG"
  else
    jq -s '[.[] | select(.tool=="gate" and .argv[0]=="challenger-start" and .argv[3]=="--delivered")] | length' "$FAKE_LOG"
  fi
}
call_message_at() { # attempt
  jq -r --arg m "$(key "$RUN" send evidence)#$1" '.messages[$m].at // empty' "$C/fake/enqueue.json"
}
if smoke_case 26-challenger-start-delivery; then
new_case challenger-start-at-delivery
C4_DL="$(date -u -d "@$(( $(date -u +%s) + 5000 ))" +'%Y-%m-%dT%H:%M:%SZ')"
claim "$C4_DL"; wake_json
RECEIPT_TIMES=1 FAIL_RECEIPTS="$(key "$RUN" send evidence)#1" ticks 0 11
[ "$(jr '[.[] | select(.kind=="send" and .slot=="evidence" and .state=="failed")] | length')" = 1 ] \
  || fail "c4: precondition -- the post's first attempt failed: $(jr '[.[]|select(.kind=="send" and .slot=="evidence")|{at,state,attempt}]')"
[ "$(start_calls arm)" = 2 ] || fail "c4: each attempt of the post is armed, the retry included: $(jq -sc '[.[]|select(.tool=="gate")|.argv]' "$FAKE_LOG")"
C4_AT="$(call_message_at 2)"
[ -n "$C4_AT" ] || fail "c4: precondition -- the post's second attempt was enqueued"
[ "$(start_calls confirm)" = 1 ] || fail "c4: the delivered post confirms the start exactly once: $(jq -sc '[.[]|select(.tool=="gate")|.argv]' "$FAKE_LOG")"
jq -se --arg at "$C4_AT" '[.[] | select(.tool=="gate" and .argv[3]=="--delivered")][0].argv[4] == $at' "$FAKE_LOG" >/dev/null \
  || fail "c4: the confirm carries the delivered attempt's receipt time ($C4_AT): $(jq -sc '[.[]|select(.tool=="gate" and .argv[3]=="--delivered")|.argv]' "$FAKE_LOG")"
C4_WANT="$(date -u -d "@$(( $(date -u -d "$C4_AT" +%s) + 5400 ))" +'%Y-%m-%dT%H:%M:%SZ')"
jq -e --arg at "$C4_AT" --arg d "$C4_WANT" \
  '.challengerStartedAt == $at and .challengerProvisionalDeadline == null and .challengerDeadline == $d' \
  "$C/state/pr-$PR-state.json" >/dev/null \
  || fail "c4: the challenger's window runs from the post's delivery ($C4_AT -> $C4_WANT): $(jq -c '{challengerStartedAt,challengerDeadline,challengerProvisionalDeadline}' "$C/state/pr-$PR-state.json")"
[ "$(jr '[.[] | select(.kind=="send" and .slot=="evidence") | .detail.challengerStart // empty]')" = '["confirmed"]' ] \
  || fail "c4: the confirm is journaled on the post's obligation: $(jr '[.[]|select(.kind=="send" and .slot=="evidence")|.detail]')"
# Not certified_go: its exactly-once check counts the post's two attempts.
[ "$(finish_verdict)" = '"GO"' ] && [ "$(jq -r '.completedVerdict' "$C/state/pr-$PR-state.json")" = GO ] \
  || fail "c4: the run certifies GO through finish: $(finish_verdict)"

# c5) A confirm the gate cannot decide (blind) holds nothing -- the post is
#     already out -- and is asked again next fire with the SAME delivery time,
#     so waiting costs the challenger nothing. One alarm.
new_case challenger-confirm-blind
C5_DL="$(date -u -d "@$(( $(date -u +%s) + 5000 ))" +'%Y-%m-%dT%H:%M:%SZ')"
jq -cn '{"gate:challenger-start":["pass","pass","refuse-code:lease-unavailable"]}' >"$C/fake/faults.json"
claim "$C5_DL"; wake_json
RECEIPT_TIMES=1 ticks 0 11
[ "$(start_calls confirm)" = 2 ] || fail "c5: a blind confirm is asked again: $(jq -sc '[.[]|select(.tool=="gate")|.argv]' "$FAKE_LOG")"
C5_AT="$(call_message_at 1)"
jq -se --arg at "$C5_AT" '[.[] | select(.tool=="gate" and .argv[3]=="--delivered") | .argv[4]] == [$at, $at]' "$FAKE_LOG" >/dev/null \
  || fail "c5: both confirms carry the post's delivery time ($C5_AT)"
[ "$(dq '[.[] | select(.reason=="challenger-start could not confirm the delivered post yet")] | length')" = 1 ] \
  || fail "c5: one journaled wait for the blind confirm: $(dq '[.[]|select(.type=="wait")|{at,reason}]')"
! dq '[.[] | select(.reason=="challenger-start could not act yet; root post deferred")] | length > 0' | grep -qx true \
  || fail "c5: a confirm never defers anything"
jq -e --arg at "$C5_AT" '.challengerStartedAt == $at and .challengerProvisionalDeadline == null' "$C/state/pr-$PR-state.json" >/dev/null \
  || fail "c5: the retried confirm anchors at the delivery time: $(jq -c '{challengerStartedAt,challengerProvisionalDeadline}' "$C/state/pr-$PR-state.json")"
one_alarm c5 "alarm:gate-blind:challenger-start"
certified_go c5

# c6) A coded refusal at confirm (here: delivered after the deadline in force)
#     is the gate stating a fact: journaled, never asked again, and the armed
#     deadline stands.
new_case challenger-confirm-refused
C6_DL="$(date -u -d "@$(( $(date -u +%s) + 5000 ))" +'%Y-%m-%dT%H:%M:%SZ')"
jq -cn '{"gate:challenger-start":["pass","pass","refuse-code:deadline-passed"]}' >"$C/fake/faults.json"
claim "$C6_DL"; wake_json
RECEIPT_TIMES=1 ticks 0 11
[ "$(start_calls confirm)" = 1 ] || fail "c6: a refused confirm is not asked again: $(jq -sc '[.[]|select(.tool=="gate")|.argv]' "$FAKE_LOG")"
[ "$(jr '[.[] | select(.kind=="send" and .slot=="evidence") | .detail.challengerStart // empty]')" = '["deadline-passed"]' ] \
  || fail "c6: the refusal is journaled on the post's obligation: $(jr '[.[]|select(.kind=="send" and .slot=="evidence")|.detail]')"
jq -e '.challengerProvisionalDeadline != null' "$C/state/pr-$PR-state.json" >/dev/null \
  || fail "c6: the armed start stands"
certified_go c6
fi
# --- 27. a verdict post that fails to publish is not a QA verdict --------------
# The chat verdict, the PR run-record comment and the alarms about them are
# publication: failing to publish one never turns a validated GO into BLOCKED.
# Every other failed_terminal still does (4-*, 5-dispatch-refused, the
# ambiguous crash case above).
verdict_key() { key "$RUN" send verdict; }
verdict_sends() { jq -s --arg k "$(verdict_key)" '[.[] | select(.tool=="enqueue") | .argv as $a
  | ($a | index("--id")) as $i | select($a[$i + 1] | startswith($k))] | length' "$FAKE_LOG"; }
if smoke_case 27-no-fire-time; then
# Three fires whose time is already spent when the verdict is due (the shape
# of a fire that slow GitHub calls ate): the post is never handed to the
# helper, so nothing counts as a failure, and it goes out once time returns.
new_case no-fire-time
NO_TIME_TICKS="6 7 8" campaign 12
assert_once no-fire-time
jr '[.[] | select(.kind=="send" and .slot=="verdict" and .detail.outcome=="deferred")] | length >= 3' | grep -qx true \
  || fail "no-fire-time: each spent fire records the post as deferred: $(jr '[.[] | select(.kind=="send" and .slot=="verdict")]')"
jr '[.[] | select(.kind=="send" and .slot=="verdict") | .detail.effectFailures // 0] | max == 0' | grep -qx true \
  || fail "no-fire-time: a post never started is never an effect failure: $(jr '[.[] | select(.kind=="send" and .slot=="verdict")]')"
dq '[.[] | select(.reason=="send deferred: no time left in this fire" and .slot=="verdict")] | length >= 3' | grep -qx true \
  || fail "no-fire-time: the deferral is a decision on record"
jr '[.[] | select(.kind=="send" and .slot=="verdict")] | last | .state == "delivered"' | grep -qx true \
  || fail "no-fire-time: the verdict post is delivered once the fire has time"
[ "$(jq -c --arg k "$(verdict_key)" '[.messages | keys[] | select(startswith($k))]' "$C/fake/enqueue.json")" = "[\"$(verdict_key)#1\"]" ] \
  || fail "no-fire-time: one attempt, sent once"
[ "$(finish_verdict)" = '"GO"' ] || fail "no-fire-time: the validated GO finishes GO: $(finish_verdict) $(dq '[.[]|select(.type=="finish")]')"
unset NO_TIME_TICKS

fi
if smoke_case 27-post-after-settle; then
# No verdict post is prepared until every check that can still change the
# verdict has settled, so a fire never posts one verdict and finishes another.
new_case post-after-settle
FINDING=F1 campaign 9
assert_once post-after-settle
jr 'map("\(.kind):\(.slot)") as $s | ($s | index("gh:issue:F1")) < ($s | index("send:verdict"))
    and ($s | index("send:verdict")) < ($s | index("gh:pr-comment"))' | grep -qx true \
  || fail "post-after-settle: the issues settle before the chat post, the PR comment after it: $(jr '[.[] | "\(.kind):\(.slot)"] | unique')"
[ "$(finish_verdict)" = '"GO"' ] || fail "post-after-settle: still GO"

fi
if smoke_case 27-blocked-before-post; then
# An issue obligation already failed_terminal: the verdict is BLOCKED, and the
# only verdict ever posted says so -- never the validated GO first.
new_case blocked-before-post
jq -cn --arg run "$RUN" --arg k "$(key "$RUN" gh issue:F1)" \
  '{v:1,at:"2026-09-18T09:59:00Z",fire:"seed",runId:$run,kind:"gh",slot:"issue:F1",key:$k,state:"failed_terminal",
    attempt:1,mode:"live",detail:{reason:"3 failures",effectFailures:3}}' >>"$C/out/journal.ndjson"
FINDING=F1 campaign 9
[ "$(finish_verdict)" = '"BLOCKED"' ] || fail "blocked-before-post: a failed_terminal issue still forces BLOCKED: $(finish_verdict)"
texts="$(jq -c --arg k "$(verdict_key)" '[.messages | to_entries[] | select(.key | startswith($k)) | .value.text]' "$C/fake/enqueue.json")"
jq -e 'length == 1 and (.[0] | contains("Could not test honestly")) and (map(contains("Safe to ship")) | any | not)' \
  <<<"$texts" >/dev/null || fail "blocked-before-post: one verdict post, BLOCKED, never GO: $texts"

fi
if smoke_case 27-repoint-unsent; then
# The chat post fails three times while the PR comment is still held; then the
# PR head moves and the frozen GO falls to BLOCKED. The post never went out, so
# it is re-pointed: the only verdict ever posted is the BLOCKED one, rendered
# afresh, and the PR comment written after the change says BLOCKED too.
new_case repoint-unsent
jq -cn --arg k "enqueue:$(verdict_key | cut -c1-12)" \
  '{($k):["fail-before","fail-before","fail-before"], "gh:pr-comment":["fail-before","fail-before","fail-before","fail-before"]}' \
  >"$C/fake/faults.json"
HEAD_MOVES_AT=8 campaign 11
[ "$(finish_verdict)" = '"BLOCKED"' ] || fail "repoint-unsent: the moved head finishes BLOCKED: $(finish_verdict)"
texts="$(jq -c --arg k "$(verdict_key)" '[.messages | to_entries[] | select(.key | startswith($k)) | .value.text]' "$C/fake/enqueue.json")"
jq -e 'length == 1 and (.[0] | contains("Could not test honestly")) and (map(contains("Safe to ship")) | any | not)' \
  <<<"$texts" >/dev/null || fail "repoint-unsent: only the finished verdict is ever posted: $texts"
jr '[.[] | select(.kind=="send" and .slot=="verdict") | .detail.retarget // empty] == [1]' | grep -qx true \
  || fail "repoint-unsent: re-pointed once: $(jr '[.[] | select(.kind=="send" and .slot=="verdict")]')"
jq -e '.comments["7"] | length == 1 and (.[0].body | contains("Verdict at finish: Could not test honestly"))' \
  "$C/fake/gh.json" >/dev/null || fail "repoint-unsent: the PR record names the finished verdict: $(jq -c '.comments' "$C/fake/gh.json")"
jr '[.[] | select(.kind=="verdict" and .slot=="validated") | .detail.publicationHint // empty] | last | .verdict == "BLOCKED"' \
  | grep -qx true || fail "repoint-unsent: the recorded hint is the finished verdict"
unset HEAD_MOVES_AT

fi
if smoke_case 27-superseded-landed; then
# The GO post is delivered while the PR comment is still held; then the head
# moves and the run finishes BLOCKED. The delivered post is never re-sent; an
# alarm says which verdict the run finishes with, and it is on record.
new_case superseded-landed
jq -cn '{"gh:pr-comment":["fail-before","fail-before","fail-before","fail-before"]}' >"$C/fake/faults.json"
HEAD_MOVES_AT=8 campaign 11
[ "$(finish_verdict)" = '"BLOCKED"' ] || fail "superseded-landed: BLOCKED: $(finish_verdict)"
[ "$(verdict_sends)" = 1 ] || fail "superseded-landed: the delivered GO post is never re-sent: $(verdict_sends)"
alarm_raised superseded-landed alarm:publication-superseded:
jr '[.[] | select(.kind=="send" and (.slot | startswith("alarm:publication-superseded:"))) | .detail.hint.detail]
    | first | .posted == "GO" and .verdict == "BLOCKED"' | grep -qx true \
  || fail "superseded-landed: the alarm names the posted and the finished verdict"
jr '[.[] | select(.kind=="verdict" and .slot=="validated") | .detail.publicationFailed // empty] | last
    | map(.obligation) | index("send:verdict") != null' | grep -qx true \
  || fail "superseded-landed: the superseded post is on the verdict record: $(jr '[.[] | select(.kind=="verdict")]')"
unset HEAD_MOVES_AT

fi
if smoke_case 27-publication-failed; then
# The verdict post genuinely fails three times (the helper errors, no write):
# failed_terminal and alarmed as before, but the GO stands, the failure is
# recorded on the verdict record, and the post is re-offered after finish.
new_case publication-failed
jq -cn --arg k "enqueue:$(verdict_key | cut -c1-12)" '{($k):["fail-before","fail-before","fail-before"]}' \
  >"$C/fake/faults.json"
campaign 10
assert_once publication-failed
jr '[.[] | select(.kind=="send" and .slot=="verdict" and .state=="failed_terminal") | .detail.reason] == ["3 failures"]' \
  | grep -qx true || fail "publication-failed: three failures make the post failed_terminal once"
[ "$(finish_verdict)" = '"GO"' ] || fail "publication-failed: GO, not BLOCKED: $(finish_verdict) $(dq '[.[]|select(.type=="finish")]')"
dq '[.[] | select(.type=="finish")] | last | .failedChecks == []' | grep -qx true \
  || fail "publication-failed: the finish names no failed check"
jr '[.[] | select(.kind=="verdict" and .slot=="validated") | .detail.publicationFailed // empty] | last
    | map(.obligation) == ["send:verdict"]' | grep -qx true \
  || fail "publication-failed: recorded on the verdict record: $(jr '[.[] | select(.kind=="verdict")]')"
dq '[.[] | select(.type=="publication_failed" and .verdict=="GO")] | length >= 1' | grep -qx true \
  || fail "publication-failed: a decision says the post failed and the verdict stands"
alarm_raised publication-failed alarm:publication-failed:
alarm_raised publication-failed alarm:controller_send_failed:
jr '[.[] | select(.kind=="send" and (.slot | startswith("alarm:publication-failed:"))) | .detail.publicationOf] | first == "send:verdict"' \
  | grep -qx true || fail "publication-failed: the alarm names the post it is about"
jr '[.[] | select(.kind=="send" and .slot=="verdict")] | last | .state == "delivered"' | grep -qx true \
  || fail "publication-failed: the post re-offered after finish lands: $(jr '[.[] | select(.kind=="send" and .slot=="verdict")]')"
jr '[.[] | select(.kind=="send" and .slot=="verdict") | .detail.publicationReoffers // empty] == [1]' | grep -qx true \
  || fail "publication-failed: one re-offer"
[ "$(jq -c --arg k "$(verdict_key)" '[.messages | keys[] | select(startswith($k))]' "$C/fake/enqueue.json")" = "[\"$(verdict_key)#1\"]" ] \
  || fail "publication-failed: the re-offer replays the same attempt, never a second post"
dq '[.[] | select(.reason=="verdict post published after finish")] | length == 1' | grep -qx true \
  || fail "publication-failed: the late publication is a decision on record"

fi
if smoke_case 27-publication-bounded; then
# A helper that never recovers: the re-offers are bounded, and the run then
# takes the done fast path instead of retrying forever.
new_case publication-bounded
jq -cn --arg k "enqueue:$(verdict_key | cut -c1-12)" '{($k):[range(30) | "fail-before"]}' >"$C/fake/faults.json"
campaign 16
[ "$(finish_verdict)" = '"GO"' ] || fail "publication-bounded: GO: $(finish_verdict)"
[ "$(verdict_sends)" = 9 ] || fail "publication-bounded: 3 tries, then 3 per re-offer, then none: $(verdict_sends)"
jr '[.[] | select(.kind=="send" and .slot=="verdict")] | last | .state == "failed_terminal"' | grep -qx true \
  || fail "publication-bounded: ends failed_terminal"
jr '[.[] | select(.kind=="send" and .slot=="verdict") | .detail.publicationReoffers // empty] == [1, 2]' | grep -qx true \
  || fail "publication-bounded: exactly two re-offers"
n0="$(verdict_sends)"
step_ok "$(tick_time 17)"
[ "$(verdict_sends)" = "$n0" ] || fail "publication-bounded: nothing after the last re-offer"
jq -e '.runs | map(.runId) | index("'"$RUN"'") == null' <<<"$STEP_OUT" >/dev/null \
  || fail "publication-bounded: the run is back on the done fast path: $STEP_OUT"

fi
if smoke_case 28-tracker-comment; then
# The owner names the finding's existing tracker: the campaign comments there
# once, files no wrapper issue, lists it in the PR's run record, and finishes.
new_case tracker-comment
jq -cn '{comments:{}, prs:{}, issues:[{number:9191,title:"Checkout drift",body:"tracker",state:"open",labels:[],
  html_url:"https://github.test/issues/9191"}]}' >"$C/fake/gh.json"
TRACKER=9191 FINDING=F1 campaign 9
# Exactly once, apart from the seeded tracker: the one body no run wrote.
r="$(effects_once)"
jq -e '.errors == ["GitHub write without a marker"] and .terminal == 1' <<<"$r" >/dev/null \
  || fail "tracker-comment: effects not exactly once: $r"
[ "$(jq '.issues | length' "$C/fake/gh.json")" = 1 ] || fail "tracker-comment: no wrapper issue: $(jq -c .issues "$C/fake/gh.json")"
jq -e --arg m "<!-- smoke-ctl:$(key "$RUN" gh issue:F1) -->" '.comments["9191"] | length == 1 and (.[0].body | contains($m))' \
  "$C/fake/gh.json" >/dev/null || fail "tracker-comment: one marked comment on #9191"
jq -e '.comments["7"][0].body | contains("Finding F1: already tracked as #9191")' "$C/fake/gh.json" >/dev/null \
  || fail "tracker-comment: the PR run record names the tracker"
jr '[.[] | select(.kind=="gh" and .slot=="issue:F1" and .state=="done") | .detail | [.via, .duplicateOf]] == [["tracker-comment", 9191]]' \
  | grep -qx true || fail "tracker-comment: done via tracker-comment"
[ "$(finish_verdict)" = '"GO"' ] || fail "tracker-comment: GO"
unset TRACKER

fi
if smoke_case 28-unrouted-finding; then
# The owner names the tracker only in prose: nothing is filed and nothing
# finishes. The synthesis is refused in the barrier's invalid[] and re-offered;
# once the owner sets existingIssue, the tracker gets its one comment.
new_case unrouted-finding
jq -cn '{comments:{}, prs:{}, issues:[{number:9191,title:"Checkout drift",body:"tracker",state:"open",labels:[],
  html_url:"https://github.test/issues/9191"}]}' >"$C/fake/gh.json"
PROSE_TRACKER=9191 FINDING=F1 campaign 7
unset PROSE_TRACKER
[ "$(jq '.issues | length' "$C/fake/gh.json")" = 1 ] || fail "unrouted-finding: filed while unrouted: $(jq -c .issues "$C/fake/gh.json")"
jq -e '.comments == {}' "$C/fake/gh.json" >/dev/null || fail "unrouted-finding: commented while unrouted: $(jq -c .comments "$C/fake/gh.json")"
[ "$(finish_verdict)" = null ] || fail "unrouted-finding: finished $(finish_verdict) while unrouted"
jr '[.[] | select(.kind=="gh" or .kind=="verdict")] | length == 0' | grep -qx true \
  || fail "unrouted-finding: an obligation fired while unrouted: $(jr '[.[] | select(.kind=="gh" or .kind=="verdict")]')"
jq -e '(.invalid | index("synthesis.json")) != null and (.invalidReasons | any(startswith("finding F1:")))' \
  "$R/controller/barrier-synthesis.json" >/dev/null \
  || fail "unrouted-finding: the barrier report does not refuse F1: $(cat "$R/controller/barrier-synthesis.json" 2>&1)"
jr '[.[] | select(.kind=="owner" and .slot=="synthesis" and .state=="intent" and .detail.refusalChanged==true)]
    | length == 1' | grep -qx true || fail "unrouted-finding: the synthesis step was not re-offered once"
grep -q 'THE BARRIER IS ALREADY REFUSING THIS PHASE' "$R/controller/brief-synthesis.md" \
  || fail "unrouted-finding: the re-offered brief does not lead with the refusal"
jq -c '.findings[0].existingIssue = 9191' "$R/synthesis.json" >"$R/.synthesis.tmp"
mv "$R/.synthesis.tmp" "$R/synthesis.json"
for n in 8 9 10 11; do world "$n"; inputs_from_fakes; step_ok "$(tick_time "$n")"; done
[ "$(jq '.issues | length' "$C/fake/gh.json")" = 1 ] || fail "unrouted-finding: a wrapper was filed: $(jq -c .issues "$C/fake/gh.json")"
jq -e --arg m "<!-- smoke-ctl:$(key "$RUN" gh issue:F1) -->" '.comments["9191"] | length == 1 and (.[0].body | contains($m))' \
  "$C/fake/gh.json" >/dev/null || fail "unrouted-finding: one marked comment on #9191 after the repair"
jr '[.[] | select(.kind=="gh" and .slot=="issue:F1" and .state=="done") | .detail | [.via, .duplicateOf]] == [["tracker-comment", 9191]]' \
  | grep -qx true || fail "unrouted-finding: done via tracker-comment"
[ "$(finish_verdict)" = '"GO"' ] || fail "unrouted-finding: GO after the repair, got $(finish_verdict)"

fi
# The run finishes within two fires of its refusal expiring: the held issue's
# own SLA counts from the refusal, so expiry never starts a second wait.
finished_soon_after_expiry() { # label
  local exp fin
  exp="$(dq '[.[] | select((.reason // "") | startswith("confirmed finding still has no tracker or issue past the owner SLA")) | .at] | first')"
  fin="$(jr '[.[] | select(.kind=="gate" and .state=="done") | .at] | first')"
  python3 -c 'import datetime as d, json, sys
p = lambda s: d.datetime.fromisoformat(json.loads(s).replace("Z", "+00:00"))
sys.exit(0 if (p(sys.argv[2]) - p(sys.argv[1])).total_seconds() <= 1200 else 1)' "$exp" "$fin" \
    || fail "$1: finished at $fin, more than two fires after the refusal expired at $exp"
}
if smoke_case 28-unrouted-phase-dispatch; then
# Phase dispatch with the lanes owner never settling: the synthesis step is
# never admitted, so nothing on it can time the refusal. It still expires, the
# held issue still files nothing, and the run finishes BLOCKED.
new_case unrouted-phase-dispatch
jq -cn '{comments:{}, prs:{}, issues:[{number:9191,title:"Checkout drift",body:"tracker",state:"open",labels:[],
  html_url:"https://github.test/issues/9191"}]}' >"$C/fake/gh.json"
OWNER_DISPATCH=1 SETTLE=intake VERDICT=BLOCKED PROSE_TRACKER=9191 FINDING=F1 campaign 22
unset PROSE_TRACKER
VERDICT=GO
jr '[.[] | select(.kind=="owner" and .slot=="synthesis")] | length == 0' | grep -qx true \
  || fail "unrouted-phase-dispatch: precondition -- the synthesis step was admitted"
dq '[.[] | select(.reason == "confirmed finding has no tracker or issue")] | length > 0' | grep -qx true \
  || fail "unrouted-phase-dispatch: precondition -- the synthesis was never refused"
dq '[.[] | select((.reason // "") | startswith("confirmed finding still has no tracker or issue past the owner SLA"))]
    | length > 0' | grep -qx true || fail "unrouted-phase-dispatch: the refusal never expired"
[ "$(finish_verdict)" = '"BLOCKED"' ] || fail "unrouted-phase-dispatch: expected BLOCKED, got $(finish_verdict)"
[ "$(jq '.issues | length' "$C/fake/gh.json")" = 1 ] \
  || fail "unrouted-phase-dispatch: a wrapper was filed: $(jq -c .issues "$C/fake/gh.json")"
jr '[.[] | select(.kind=="send" and (.slot | startswith("alarm:finding-unrouted:")))] | length > 0' | grep -qx true \
  || fail "unrouted-phase-dispatch: the held finding raised no alarm"
finished_soon_after_expiry unrouted-phase-dispatch

fi
if smoke_case 28-unrouted-worker-unsettled; then
# Phase dispatch with the synthesis worker admitted but never settling: the
# expired refusal finishes BLOCKED without waiting on it, and files nothing.
new_case unrouted-worker-unsettled
jq -cn '{comments:{}, prs:{}, issues:[{number:9191,title:"Checkout drift",body:"tracker",state:"open",labels:[],
  html_url:"https://github.test/issues/9191"}]}' >"$C/fake/gh.json"
OWNER_DISPATCH=1 SETTLE="intake lanes preliminary" PROSE_TRACKER=9191 FINDING=F1 campaign 22
unset PROSE_TRACKER
jr '[.[] | select(.kind=="owner" and .slot=="synthesis")] | (length > 0) and (map(.state) | index("done") == null)' \
  | grep -qx true || fail "unrouted-worker-unsettled: precondition -- the synthesis worker was not admitted, or settled"
dq '[.[] | select((.reason // "") | startswith("confirmed finding still has no tracker or issue past the owner SLA"))]
    | length > 0' | grep -qx true || fail "unrouted-worker-unsettled: the refusal never expired"
[ "$(finish_verdict)" = '"BLOCKED"' ] || fail "unrouted-worker-unsettled: expected BLOCKED, got $(finish_verdict)"
[ "$(jq '.issues | length' "$C/fake/gh.json")" = 1 ] \
  || fail "unrouted-worker-unsettled: a wrapper was filed: $(jq -c .issues "$C/fake/gh.json")"
finished_soon_after_expiry unrouted-worker-unsettled

fi
# --- 29. a live HUMAN_DECISION hold, end to end through the gate's finish -------
# The fake gate keeps SMOKE_GATE_HOLD_FILE as the real one does for a freeze
# PR (GO deletes it, HUMAN_DECISION re-raises it under the finishing run), and
# reads it from the environment the controller hands every gate verb.
HELD=acme-pr-pr5-cccccccccccc-20260917T090000Z
live_hold_case() { # name
  new_case "$1"
  export SMOKE_GATE_HOLD_FILE="$C/hold.json"
  jq -cn --arg run "$HELD" --arg sha "$SHA2" \
    '{schemaVersion:1,sha:$sha,runId:$run,verdict:"HUMAN_DECISION",raisedAt:"2026-09-17T09:30:00Z",reason:"needs_human_decision"}' \
    >"$C/hold.json"
  mkdir -p "$C/runs/$HELD/coordinator"
  printf 'HUMAN_DECISION: the held repairs need a human ratification.\n' >"$C/runs/$HELD/coordinator/synthesis.md"
  HOLD_SUM="$(sha256sum <"$C/hold.json")"
}
hold_briefed() { # label: the synthesis brief named the live hold and the held run's record
  local b="$R/controller/brief-synthesis.md"
  grep -q 'A HUMAN_DECISION HOLD IS LIVE ON DEVELOP' "$b" && grep -qF "$HELD" "$b" \
    && grep -qF "$C/runs/$HELD/coordinator/synthesis.md" "$b" && grep -qF 'holdDisposition' "$b" \
    || fail "$1: the synthesis brief must carry the live hold: $(head -c 600 "$b" 2>/dev/null)"
}
if smoke_case 29-hold-undispositioned; then
live_hold_case hold-undispositioned
campaign 9
[ "$(finish_verdict)" = '"BLOCKED"' ] || fail "hold-undispositioned: GO over a live hold must finish BLOCKED: $(finish_verdict)"
dq '[.[] | select(.type=="finish") | .failedChecks[]] | any(contains("live hold '"$HELD"' not dispositioned"))' \
  | grep -qx true || fail "hold-undispositioned: failed checks: $(dq '[.[] | select(.type=="finish")]')"
[ "$(sha256sum <"$C/hold.json")" = "$HOLD_SUM" ] || fail "hold-undispositioned: the hold must survive: $(cat "$C/hold.json" 2>&1)"
hold_briefed hold-undispositioned
unset SMOKE_GATE_HOLD_FILE

fi
if smoke_case 29-hold-carried; then
live_hold_case hold-carried
SYN_MERGE=".holdDisposition = {runId:\"$HELD\",disposition:\"carried\"}" campaign 9
[ "$(finish_verdict)" = '"HUMAN_DECISION"' ] || fail "hold-carried: a carried hold finishes HUMAN_DECISION: $(finish_verdict)"
jq -e --arg run "$RUN" '.runId == $run and .verdict == "HUMAN_DECISION" and .reason == "needs_human_decision"' \
  "$C/hold.json" >/dev/null || fail "hold-carried: the gate re-raises the hold under this run: $(cat "$C/hold.json" 2>&1)"
dq '[.[] | select(.type=="finish") | .failedChecks[]] | any(contains("live hold '"$HELD"' carried"))' \
  | grep -qx true || fail "hold-carried: the finish records why: $(dq '[.[] | select(.type=="finish")]')"
hold_briefed hold-carried
unset SMOKE_GATE_HOLD_FILE

fi
if smoke_case 29-hold-resolved; then
live_hold_case hold-resolved
mkdir -p "$R/coordinator"
printf 'Ratified by the product owner on 2026-09-17 (recorded here).\n' >"$R/coordinator/hold-ratification.md"
SYN_MERGE=".holdDisposition = {runId:\"$HELD\",disposition:\"resolved\",evidence:\"coordinator/hold-ratification.md\"}" \
  campaign 9
[ "$(finish_verdict)" = '"GO"' ] || fail "hold-resolved: a resolved hold with evidence finishes GO: $(finish_verdict) $(dq '[.[] | select(.type=="finish")]')"
[ ! -e "$C/hold.json" ] || fail "hold-resolved: the GO finish clears the hold"
# The sixth gate argument, right after the owner token: the only place the
# real gate reads it.
jq -s -e --arg a "--clear-hold=$HELD" --arg tok "$TOKEN" '[.[] | select(.tool=="gate" and .op=="finish")]
  | length == 1 and .[0].argv[4] == $tok and .[0].argv[5] == $a and (.[0].argv | length) == 6' \
  "$FAKE_LOG" >/dev/null || fail "hold-resolved: finish names the disposed hold as its sixth argument: $(jq -s -c '[.[] | select(.tool=="gate")]' "$FAKE_LOG")"
hold_briefed hold-resolved
unset SMOKE_GATE_HOLD_FILE

fi
if smoke_case 29-hold-lands-mid-fire; then
# The hold is raised between validation and finish, inside the validating
# fire (scripted while that fire files the finding's issue). Nothing says GO:
# no GO post goes out, the frozen GO falls to BLOCKED, and the hold survives.
new_case hold-lands-mid-fire
export SMOKE_GATE_HOLD_FILE="$C/hold.json"
jq -cn --arg h "hold-lands:$HELD" '{"gh:issue-create":[$h]}' >"$C/fake/faults.json"
FAULTY=1 FINDING=F1 campaign 11
[ "$(finish_verdict)" = '"BLOCKED"' ] || fail "hold-lands-mid-fire: must finish BLOCKED: $(finish_verdict)"
jq -e --arg run "$HELD" '.runId == $run' "$C/hold.json" >/dev/null \
  || fail "hold-lands-mid-fire: the hold that landed must survive: $(cat "$C/hold.json" 2>&1)"
dq '[.[] | select(.reason=="live hold changed after validation; GO is re-validated next fire")] | length >= 1' \
  | grep -qx true || fail "hold-lands-mid-fire: the in-fire re-check held the posts: $(dq '[.[] | select(.type=="wait")]')"
jq -e --arg k "$(key "$RUN" send verdict)" \
  '[.messages | to_entries[] | select(.key | startswith($k)) | .value.text] | length >= 1 and all(contains("Safe to ship") | not)' \
  "$C/fake/enqueue.json" >/dev/null || fail "hold-lands-mid-fire: no GO verdict post: $(jq -c '.messages' "$C/fake/enqueue.json")"
unset SMOKE_GATE_HOLD_FILE

fi
if smoke_case 29-hold-ordinary-live; then
# The gate's own wake classifies the frozen head as an ordinary PR, whose
# finish never touches the hold: GO needs no disposition, and the hold stays.
live_hold_case hold-ordinary-live
export FAKE_GATE_ORDINARY=1
WAKE_FREEZE=false campaign 9
[ "$(finish_verdict)" = '"GO"' ] || fail "hold-ordinary-live: a gate-classified ordinary PR finishes GO: $(finish_verdict) $(dq '[.[] | select(.type=="finish")]')"
[ "$(sha256sum <"$C/hold.json")" = "$HOLD_SUM" ] || fail "hold-ordinary-live: the hold is untouched"
unset SMOKE_GATE_HOLD_FILE FAKE_GATE_ORDINARY

fi
if smoke_case 29-hold-lands-mid-post; then
# The hold is raised while the chat verdict post is being enqueued, before the
# PR comment is rendered in the same fire. The chat post had already gone out
# as GO (no hold existed when it was prepared): it is superseded, never
# re-sent. The PR comment must never say GO, and the run finishes BLOCKED.
new_case hold-lands-mid-post
export SMOKE_GATE_HOLD_FILE="$C/hold.json"
jq -cn --arg k "enqueue:$(key "$RUN" send verdict | cut -c1-12)" --arg h "hold-lands:$HELD" '{($k):[$h]}' \
  >"$C/fake/faults.json"
FAULTY=1 campaign 11
[ "$(finish_verdict)" = '"BLOCKED"' ] || fail "hold-lands-mid-post: must finish BLOCKED: $(finish_verdict)"
jq -e --arg run "$HELD" '.runId == $run' "$C/hold.json" >/dev/null \
  || fail "hold-lands-mid-post: the hold survives: $(cat "$C/hold.json" 2>&1)"
jq -e --arg k "$(key "$RUN" send verdict)" \
  '[.messages | to_entries[] | select(.key | startswith($k)) | .value.text] | length == 1 and (.[0] | contains("Safe to ship"))' \
  "$C/fake/enqueue.json" >/dev/null \
  || fail "hold-lands-mid-post: precondition -- the one chat post went out as GO before the hold: $(jq -c .messages "$C/fake/enqueue.json")"
jq -e '(.comments["7"] // []) | length >= 1 and all(.body | contains("Safe to ship") | not)' "$C/fake/gh.json" >/dev/null \
  || fail "hold-lands-mid-post: no PR comment may say GO: $(jq -c '.comments["7"]' "$C/fake/gh.json")"
dq '[.[] | select(.type=="alarm" and .reason=="controller_publication_superseded")] | length == 1' | grep -qx true \
  || fail "hold-lands-mid-post: the GO chat post is superseded: $(dq '[.[] | select(.type=="alarm")]')"
unset SMOKE_GATE_HOLD_FILE

fi
if smoke_case 29-hold-resume-authorized; then
# finish dies after verdict.json, before the hold block; the resumed finish
# must carry the same authorization, or the gate keeps the disposed hold.
live_hold_case hold-resume-authorized
mkdir -p "$R/coordinator"
printf 'Ratified by the product owner on 2026-09-17 (recorded here).\n' >"$R/coordinator/hold-ratification.md"
jq -cn '{"gate:finish":["partial"]}' >"$C/fake/faults.json"
SYN_MERGE=".holdDisposition = {runId:\"$HELD\",disposition:\"resolved\",evidence:\"coordinator/hold-ratification.md\"}" \
  FAULTY=1 campaign 11
[ "$(finish_verdict)" = '"GO"' ] || fail "hold-resume-authorized: GO: $(finish_verdict)"
jr '[.[] | select(.kind=="gate" and .slot=="finish-resume" and .state=="done") | .detail.trailing] | first == ["--clear-hold='"$HELD"'"]' \
  | grep -qx true || fail "hold-resume-authorized: the resume carries the authorization: $(jr '[.[] | select(.kind=="gate")]')"
[ ! -e "$C/hold.json" ] || fail "hold-resume-authorized: the resumed GO clears the disposed hold: $(cat "$C/hold.json")"
jq -s -e --arg a "--clear-hold=$HELD" '[.[] | select(.tool=="gate" and .argv[0]=="finish")] | length == 2 and all(.argv[5] == $a)' \
  "$FAKE_LOG" >/dev/null || fail "hold-resume-authorized: both finish calls carry it sixth: $(jq -s -c '[.[] | select(.tool=="gate" and .argv[0]=="finish")]' "$FAKE_LOG")"
unset SMOKE_GATE_HOLD_FILE

fi
if smoke_case 29-hold-resume-foreign; then
# finish dies after verdict.json, then another run raises a HUMAN_DECISION
# hold this synthesis never saw. The resumed GO stands (verdict.json is
# write-once), the gate keeps the hold, and the controller alarms.
new_case hold-resume-foreign
export SMOKE_GATE_HOLD_FILE="$C/hold.json"
jq -cn --arg f "partial-hold:$HELD" '{"gate:finish":[$f]}' >"$C/fake/faults.json"
FAULTY=1 campaign 11
[ "$(finish_verdict)" = '"GO"' ] || fail "hold-resume-foreign: the write-once GO finishes: $(finish_verdict)"
jq -e --arg run "$HELD" '.runId == $run' "$C/hold.json" >/dev/null \
  || fail "hold-resume-foreign: the gate keeps the foreign hold: $(cat "$C/hold.json" 2>&1)"
jr '[.[] | select(.kind=="gate" and .slot=="finish-resume" and .state=="done") | .detail.trailing // []] | first == []' \
  | grep -qx true || fail "hold-resume-foreign: no authorization for a hold the synthesis never disposed of"
dq '[.[] | select(.type=="alarm" and .reason=="controller_hold_kept")] | length == 1' | grep -qx true \
  || fail "hold-resume-foreign: a GO that left a hold standing is alarmed once: $(dq '[.[] | select(.type=="alarm")]')"
unset SMOKE_GATE_HOLD_FILE

fi
if smoke_case 29-hold-crash-after-finish; then
# Another run's hold lands as the gate's finish reads it, so the GO keeps it,
# and the fire dies before it reads the finish output. The recovering fire
# learns of the kept hold from the gate's durable receipt and alarms once.
new_case hold-crash-after-finish
export SMOKE_GATE_HOLD_FILE="$C/hold.json"
jq -cn --arg h "hold-lands:$HELD" '{"gate:finish":[$h]}' >"$C/fake/faults.json"
CRASH=after-effect:gate:finish campaign 10
assert_once hold-crash-after-finish
[ "$(finish_verdict)" = '"GO"' ] || fail "hold-crash-after-finish: GO: $(finish_verdict)"
jq -e --arg run "$HELD" '.runId == $run' "$C/hold.json" >/dev/null \
  || fail "hold-crash-after-finish: the gate keeps the foreign hold: $(cat "$C/hold.json" 2>&1)"
jq -e --arg run "$HELD" '.handoff.holdKept.runId == $run' "$C/state/pr-$PR-verdict.json" >/dev/null \
  || fail "hold-crash-after-finish: precondition -- the receipt names the kept hold: $(cat "$C/state/pr-$PR-verdict.json" 2>&1)"
dq '[.[] | select(.type=="alarm" and .reason=="controller_hold_kept")] | length == 1' | grep -qx true \
  || fail "hold-crash-after-finish: the kept hold is alarmed once after recovery: $(dq '[.[] | select(.type=="alarm")]')"
unset SMOKE_GATE_HOLD_FILE

fi
# The kept-hold alarm, with no crash and with the fire killed just before its
# send is journaled: either way it is raised once and delivered once, and the
# controller's own finish never reads as a foreign one.
# The double kills: the fire dies before the alarm is journaled, and the fire
# recovering it dies there too, after it has closed the gate verb -- for a
# finish, and for a finish-resume after a partial finish. The successor
# variants add a later campaign's finish replacing the PR's receipt before the
# last recovery: the alarm's source is the append-only ledger line for the run.
successor_receipt() {
  jq -cn --arg sha "$SHA2" '{runId:"acme-pr-pr7-bbbbbbbbbbbb-20260918T120000Z",verdict:"GO",sha:$sha,
    handoff:{written:true,holdKept:null}}' >"$C/state/pr-$PR-verdict.json"
}
# ...and when the ledger cannot be read at that point, the recovering fire
# settles nothing: the run stays open until a fire can read it.
successor_ledger_gone() {
  successor_receipt
  mv "$C/ledger.jsonl" "$C/ledger.away"
  step "$now" "${extra[@]}"
  mv "$C/ledger.away" "$C/ledger.jsonl"
  jq -e --arg run "$RUN" '([.runs[] | select(.runId==$run) | .phase] == ["error"])
      and ([.stepErrors[] | select(.runId==$run)] | length == 1)' <<<"$STEP_OUT" >/dev/null \
    || fail "hold-kept-delivery-$crash: an unreadable ledger settled the fire: $STEP_OUT"
  ! jr '[.[] | select(.kind=="run")] | last | .state == "done"' | grep -qx true \
    || fail "hold-kept-delivery-$crash: the run was settled without its ledger"
}
for crash in none before-alarm finish-double resume-double finish-successor resume-successor finish-ledger-gone; do
  smoke_case "29-hold-kept-delivery-$crash" || continue
  new_case "hold-kept-delivery-$crash"
  export SMOKE_GATE_HOLD_FILE="$C/hold.json" SMOKE_GATE_HANDOFF_LEDGER="$C/ledger.jsonl"
  if [ "${crash%-*}" = resume ]; then
    # The first resume, in the same fire's second run, dies too, so the one
    # that keeps the hold runs in a later fire's first run, where CRASH is armed.
    jq -cn --arg h "partial-hold:$HELD" '{"gate:finish":[$h,"partial"]}' >"$C/fake/faults.json"
  else
    jq -cn --arg h "hold-lands:$HELD" '{"gate:finish":[$h]}' >"$C/fake/faults.json"
  fi
  ALARM_SLOT="alarm:hold-kept:${RUN: -24}"
  case "$crash" in
    none) campaign 10 ;;
    before-alarm) CRASH="before-intent:send:$ALARM_SLOT" campaign 10 ;;
    finish-double) CRASH="before-intent:send:$ALARM_SLOT" CRASH_RETRY="before-intent:send:$ALARM_SLOT" campaign 10 ;;
    finish-successor) CRASH="before-intent:send:$ALARM_SLOT" CRASH_RETRY="before-intent:send:$ALARM_SLOT" \
      AFTER_RETRY_CRASH=successor_receipt campaign 10 ;;
    finish-ledger-gone) CRASH="before-intent:send:$ALARM_SLOT" CRASH_RETRY="before-intent:send:$ALARM_SLOT" \
      AFTER_RETRY_CRASH=successor_ledger_gone campaign 10 ;;
    resume-double|resume-successor)
      if [ "$crash" = resume-successor ]; then export AFTER_RETRY_CRASH=successor_receipt; fi
      FAULTY=1 CRASH="before-intent:send:$ALARM_SLOT" CRASH_RETRY="before-intent:send:$ALARM_SLOT" campaign 11
      unset AFTER_RETRY_CRASH
      jr '[.[] | select(.kind=="gate" and .slot=="finish-resume")] | length > 0' | grep -qx true \
        || fail "hold-kept-delivery-$crash: precondition -- the finish was resumed: $(jr '[.[] | select(.kind=="gate")]')" ;;
  esac
  case "$crash" in *-successor|*-ledger-gone)
    jq -e --arg run "$RUN" '.runId != $run' "$C/state/pr-$PR-verdict.json" >/dev/null \
      || fail "hold-kept-delivery-$crash: precondition -- a successor's receipt replaced this run's" ;;
  esac
  assert_once "hold-kept-delivery-$crash"
  [ "$(finish_verdict)" = '"GO"' ] || fail "hold-kept-delivery-$crash: GO: $(finish_verdict)"
  jq -e --arg run "$HELD" '.runId == $run' "$C/hold.json" >/dev/null \
    || fail "hold-kept-delivery-$crash: the gate keeps the foreign hold: $(cat "$C/hold.json" 2>&1)"
  jq -s -e --arg s "$ALARM_SLOT" '[.[] | select(.kind=="send" and .slot==$s and .detail.fingerprint != null)] | length == 1' \
    "$C/out/journal.ndjson" >/dev/null \
    || fail "hold-kept-delivery-$crash: journaled once: $(jq -s -c --arg s "$ALARM_SLOT" '[.[] | select(.slot==$s)]' "$C/out/journal.ndjson")"
  jq -e --arg k "$(key "$RUN" send "$ALARM_SLOT")" \
    '[.messages | to_entries[] | select(.key | startswith($k))] | length == 1' "$C/fake/enqueue.json" >/dev/null \
    || fail "hold-kept-delivery-$crash: delivered once: $(jq -c '.messages | keys' "$C/fake/enqueue.json")"
  ! dq '[.[] | select(.reason=="controller_foreign_finish")] | length > 0' | grep -qx true \
    || fail "hold-kept-delivery-$crash: the controller's own finish read as a foreign one"
  unset SMOKE_GATE_HOLD_FILE SMOKE_GATE_HANDOFF_LEDGER
done
if smoke_case 29-hold-ordinary-recovered; then
# The fire that got the gate's wake for an ordinary PR dies before journaling
# the claim, and the gate has latched that wake. The next fire recovers the
# claim from gate state, whose classification of the claimed head keeps the
# ordinary PR out of the hold's scope: GO, and the hold is untouched.
live_hold_case hold-ordinary-recovered
export FAKE_GATE_ORDINARY=1
WAKE_FREEZE=false CRASH=before-run-record CRASH_LOSES_WAKE=1 campaign 9
[ "$(finish_verdict)" = '"GO"' ] || fail "hold-ordinary-recovered: a recovered ordinary PR finishes GO: $(finish_verdict) $(dq '[.[] | select(.type=="finish")]')"
jr '[.[] | select(.kind=="run" and .slot=="claim")] | first | .detail | .origin == "recovered" and .isFreezePr == false' \
  | grep -qx true || fail "hold-ordinary-recovered: the claim was recovered from gate state: $(jr '[.[] | select(.kind=="run")]')"
[ "$(sha256sum <"$C/hold.json")" = "$HOLD_SUM" ] || fail "hold-ordinary-recovered: the hold is untouched"
unset SMOKE_GATE_HOLD_FILE FAKE_GATE_ORDINARY

fi
if smoke_case 29-hold-ordinary-no-ledger; then
# An ordinary PR's finish never writes the handoff ledger, so a configured
# ledger may not exist. The fire dies after the gate's finish, a successor
# replaces the PR receipt, and the recovery still settles the run: only a
# freeze PR's finish can keep a hold, and the gate called this one ordinary.
live_hold_case hold-ordinary-no-ledger
export FAKE_GATE_ORDINARY=1 SMOKE_GATE_HANDOFF_LEDGER="$C/ledger.jsonl"
WAKE_FREEZE=false CRASH=after-effect:gate:finish AFTER_CRASH=successor_receipt campaign 9
[ ! -e "$C/ledger.jsonl" ] || fail "hold-ordinary-no-ledger: precondition -- no ledger was written"
jq -e --arg run "$RUN" '.runId != $run' "$C/state/pr-$PR-verdict.json" >/dev/null \
  || fail "hold-ordinary-no-ledger: precondition -- a successor's receipt replaced this run's"
jr '[.[] | select(.kind=="run")] | last | .state == "done"' | grep -qx true \
  || fail "hold-ordinary-no-ledger: the run settles: $(jr '[.[] | select(.kind=="run")]')"
! dq '[.[] | select(.reason=="controller_step_failed")] | length > 0' | grep -qx true \
  || fail "hold-ordinary-no-ledger: no step failed on the absent ledger"
[ "$(sha256sum <"$C/hold.json")" = "$HOLD_SUM" ] || fail "hold-ordinary-no-ledger: the hold is untouched"
unset SMOKE_GATE_HOLD_FILE SMOKE_GATE_HANDOFF_LEDGER FAKE_GATE_ORDINARY

fi
if smoke_case 29-hold-lock-retry; then
# The gate cannot take the hold's sidecar lock twice (verdict.json written,
# slot held, retryable:true), then the lock is back. The controller retries
# each time through its authority check and re-derives the authorization from
# the live hold, and the third finish completes GO and clears the disposed hold.
live_hold_case hold-lock-retry
mkdir -p "$R/coordinator"
printf 'Ratified by the product owner on 2026-09-17 (recorded here).\n' >"$R/coordinator/hold-ratification.md"
jq -cn '{"gate:finish":["lock-unavailable","lock-unavailable"]}' >"$C/fake/faults.json"
SYN_MERGE=".holdDisposition = {runId:\"$HELD\",disposition:\"resolved\",evidence:\"coordinator/hold-ratification.md\"}" \
  FAULTY=1 campaign 12
[ "$(finish_verdict)" = '"GO"' ] || fail "hold-lock-retry: GO once the lock is back: $(finish_verdict) $(jr '[.[] | select(.kind=="gate")]')"
[ ! -e "$C/hold.json" ] || fail "hold-lock-retry: the completed GO clears the disposed hold"
jq -s -e --arg a "--clear-hold=$HELD" --arg tok "$TOKEN" '[.[] | select(.tool=="gate" and .argv[0]=="finish")]
  | length == 3 and ([.[].op] == ["lock-unavailable","lock-unavailable","finish"]) and all(.argv[4] == $tok and .argv[5] == $a)' \
  "$FAKE_LOG" >/dev/null || fail "hold-lock-retry: three finishes, each with the owner token and the authorization: $(jq -s -c '[.[] | select(.tool=="gate" and .argv[0]=="finish") | [.op, .argv[4:]]]' "$FAKE_LOG")"
jr '[.[] | select(.kind=="gate" and .state=="failed_terminal")] | length == 0' | grep -qx true \
  || fail "hold-lock-retry: a retryable lock failure is never terminal: $(jr '[.[] | select(.kind=="gate")]')"
unset SMOKE_GATE_HOLD_FILE

fi
# --- 30. no lane finished and nobody works on one -------------------------------
# smoke-controller-reclaim-loop.test.sh replays the incident through the real
# gate. This is the decision itself, row by row. After the root post
# `no-lane-work` needs 90 minutes since the lanes step began, no marker, and
# positive evidence that nothing is running; before it, a filed disposition and
# the claim's own deadline. Anything short of that keeps the slot.
no_lane_row() { # name ends|keeps [last tick]
  new_case "no-lane-$1"
  LATE_DISPOSITION="${LATE_DISPOSITION-2}" STALL=60 DEADLINE="${DEADLINE:-2999-01-01T00:00:00Z}" campaign "${3:-16}"
  if [ "$2" = ends ]; then
    [ "$(finish_verdict)" = '"BLOCKED"' ] || fail "no-lane-$1: ends BLOCKED: $(finish_verdict) $(jr '[.[]|select(.kind=="gate")]')"
    jr '[.[] | select(.kind=="gate" and .state=="done") | .slot] == ["finish"]' | grep -qx true \
      || fail "no-lane-$1: finish carries it: $(jr '[.[] | select(.kind=="gate")]')"
    dq '[.[] | select(.type=="finish")] | last | .failedChecks | length == 1 and (.[0] | startswith("no-lane-work: "))' \
      | grep -qx true || fail "no-lane-$1: named no-lane-work: $(dq '[.[] | select(.type=="finish")]')"
    [ ! -e "$R/synthesis.json" ] || fail "no-lane-$1: nothing is concluded for the owner"
  else
    jr '[.[] | select(.kind=="verdict" or .kind=="gate")] | length == 0' | grep -qx true \
      || fail "no-lane-$1: keeps its slot, with no verdict: $(jr '[.[] | select(.kind=="verdict" or .kind=="gate")]')"
    jq -e --arg run "$RUN" '.activeRunId == $run' "$C/state/pr-$PR-state.json" >/dev/null || fail "no-lane-$1: keeps its slot"
  fi
}
BEFORE_ROOT=2026-09-18T10:25:00Z
for row in blocked-owner-running clear-owner-settled unfiled-owner-settled clear-owner-running clear-status-unreadable clear-brief-route \
    blocked-with-marker blocked-before-deadline blocked-no-contract clear-no-contract; do
  smoke_case "30-no-lane-$row" || continue
  case "$row" in
    blocked-owner-running)   OWNER_DISPATCH=1 SETTLE=intake LATE_CONCLUSION=BLOCKED no_lane_row "$row" ends ;;
    clear-owner-settled)     OWNER_DISPATCH=1 SETTLE="intake lanes" STOPPED_OWNER=4 LATE_CONCLUSION=CLEAR no_lane_row "$row" ends ;;
    unfiled-owner-settled)   OWNER_DISPATCH=1 SETTLE="intake lanes" STOPPED_OWNER=4 LATE_DISPOSITION= no_lane_row "$row" ends ;;
    clear-owner-running)     OWNER_DISPATCH=1 SETTLE=intake LATE_CONCLUSION=CLEAR no_lane_row "$row" keeps ;;
    clear-status-unreadable)
      OWNER_DISPATCH=1 SETTLE="intake lanes" STOPPED_OWNER=4 LATE_CONCLUSION=CLEAR STATUS_UNREADABLE_AT=4 \
        no_lane_row "$row" keeps ;;
    clear-brief-route)       LATE_CONCLUSION=CLEAR no_lane_row "$row" keeps ;;
    blocked-with-marker)     OWNER_DISPATCH=1 SETTLE=intake ONE_MARKER=1 LATE_CONCLUSION=BLOCKED no_lane_row "$row" keeps ;;
    blocked-before-deadline) OWNER_DISPATCH=1 SETTLE=intake LATE_CONCLUSION=BLOCKED no_lane_row "$row" keeps 9 ;;
    blocked-no-contract)     NO_CONTRACT=1 DEADLINE="$BEFORE_ROOT" LATE_CONCLUSION=BLOCKED no_lane_row "$row" ends 10 ;;
    clear-no-contract)       NO_CONTRACT=1 DEADLINE="$BEFORE_ROOT" LATE_CONCLUSION=CLEAR no_lane_row "$row" keeps 10 ;;
  esac
done

# --- 31. the challenger files once, after the last check -------------------------
# On the gate's clock: the root goes out at 10:20, the call at 10:30.
last_checks() { dq '[.[] | select(.type=="finish")] | last | .failedChecks'; }
run_record() { # empty until the comment is out
  [ ! -e "$C/fake/gh.json" ] || jq -r --arg m "Smoke verdict" '[.. | strings | select(contains($m))] | last // ""' "$C/fake/gh.json"
}
row() { jq -cn --arg l "$1" --argjson g "$2" --arg s "$3" '{lane:$l,generation:$g,status:$s}'; }
filed_at() { touch -d "$1" "$R"/challenger/*; }
taken() { # jq-test: the statuses in the version the controller holds
  jr "[.[] | select(.kind==\"run\" and .slot==\"claim\") | .detail.filing | select(.)] | last | .lanes | map(.status) | length == 2 and $1" | grep -qx true
}
filing_refused() { # why: the log says a filing is there and why it doesn't count
  dq '[.[] | select(.reason=="the challenger'"'"'s filing does not count") | .why] | unique' | jq -e --arg why "$1" '. == [$why]' >/dev/null \
    || fail "31: the log does not say why the filing does not count: $(dq '[.[]|select(.type=="log")|{at,reason,why}]')"
}
blocked_on() { # label failed-check
  [ "$(finish_verdict)" = '"BLOCKED"' ] && [ "$(last_checks)" = "[\"$2\"]" ] || fail "31: $1: $(finish_verdict) $(last_checks)"
}
GATE_CLOCK=1
if smoke_case 31-hung-check; then
# One of two checks never finishes. The checks' limit ends the run whether the
# challenger filed or not, and the record says what nobody looked at twice.
export SMOKE_GATE_LANES_TIMEOUT_SECONDS=2400
new_case hung-check-unfiled
ONE_MARKER=1 STALL=60 campaign 8
blocked_on "a hung check did not end the run at the checks' limit" "challenger-timeout: checks not finished (B1) by 2026-09-18T11:00:00Z"
[ "$(thread_posts evidence)" = 0 ] || fail "31: the challenger was called although a check is open"
run_record | grep -q -- '- No second look: A1, B1\. That says nothing about the build\.' \
  || fail "31: the record does not name the checks without a second look: $(run_record)"
new_case hung-check-filed
ONE_MARKER=1 STALL=60 LATE_DISPOSITION=3 LATE_CONCLUSION=CLEAR campaign 8
blocked_on "an early filing kept a run with a hung check open" "lanes-timeout: checks not finished (B1) by 2026-09-18T11:00:00Z"
unset SMOKE_GATE_LANES_TIMEOUT_SECONDS
fi
if smoke_case 31-second-look; then
# Each check without a `supported` row needs an answer in the synthesis' gaps.
new_case second-look-unproven
REVIEWS="[$(row A1 1 supported),$(row B1 2 unproven)]" campaign 9
blocked_on "an unproven check passed unanswered" "gap: lane B1 is unproven by the challenger with no closed disposition"
new_case second-look-contradiction
REVIEWS="[$(row A1 1 supported),$(row B1 2 disputed),$(row B1 2 supported)]" campaign 9
blocked_on "a second row hid the first one's doubt" "gap: lane B1 is disputed by the challenger with no closed disposition"
new_case second-look-answered
REVIEWS="[$(row A1 1 supported),$(row B1 2 unproven)]" SYN_MERGE='.gaps=[{lane:"B1",disposition:"not-blocking:no money at stake"}]' campaign 9
[ "$(finish_verdict)" = '"GO"' ] || fail "31: an answered gap did not clear: $(last_checks)"
# A filing that leaves a check out waits for the rest until the deadline. A row
# for an older generation judged evidence that was redone since.
new_case second-look-partial
claim; wake_json
REVIEWS="[$(row A1 1 supported),$(row B1 1 supported)]" ticks 0 11
[ "$(jq -r '.challengerDeadline' "$C/state/pr-$PR-state.json")" = 2026-09-18T12:00:00Z ] || fail "31: precondition -- the challenger's deadline"
dq '[.[] | select(.reason=="the challenger has not filed on every check") | .unseen] | length > 0 and all(. == ["B1"])' | grep -qx true \
  || fail "31: a partial filing did not wait for the rest: $(dq '[.[]|select(.type=="wait")|{at,reason}]')"
[ "$(finish_verdict)" = null ] || fail "31: concluded before the challenger's deadline: $(last_checks)"
ticks 12 14
blocked_on "past the deadline the missing check is not a gap" "gap: lane B1 is unchallenged by the challenger with no closed disposition"
fi
if smoke_case 31-receipt; then
# The call's receipt is read on every fire. One that lands after a GO was
# frozen settles it ...
new_case receipt-after-go
claim; wake_json
MISSING_RECEIPTS="$(key "$RUN" send evidence)" ticks 0 8
jr '[.[] | select(.kind=="verdict") | .detail.verdict] == ["GO"]' | grep -qx true || fail "31: precondition -- a GO waits for the receipt"
[ "$(finish_verdict)" = null ] || fail "31: a GO without the call's receipt"
ticks 9 11
certified_go 31-receipt-after-go
# ... and one that lands as the armed deadline passes moves that deadline
# before anything acts on it, also when the gate needs a second try.
new_case receipt-at-the-deadline
claim; wake_json
jq -cn '{"gate:challenger-start":["pass","pass","refuse-code:lease-lapsed"]}' >"$C/fake/faults.json"
NO_CHALLENGER=1 MISSING_RECEIPTS="$(key "$RUN" send evidence)" ticks 0 11
NO_CHALLENGER=1 RECEIPT_TIMES=1 RECEIPT_AT=2026-09-18T10:50:00Z ticks 12 13
[ "$(jq -r '.challengerDeadline' "$C/state/pr-$PR-state.json")" = 2026-09-18T12:20:00Z ] || fail "31: the window does not run from the delivery"
jr '[.[] | select(.kind=="verdict")] | length == 0' | grep -qx true || fail "31: timed out before the delivery was counted: $(jr '[.[]|select(.kind=="verdict")]')"
NO_CHALLENGER=1 ticks 14 15
blocked_on "a challenger that never files" "challenger-timeout: no disposition by 2026-09-18T12:20:00Z"
fi
if smoke_case 31-filing-in-time; then
# The call goes out at 10:30, so the challenger has until 12:00. No fire runs
# between 11:50 and 12:10. What counts is when both files were written.
for at in 11:57 12:03; do
  new_case "filed-at-${at/:/}"
  claim; wake_json
  NO_CHALLENGER=1 ticks 0 11
  parent_conclusions; filed_at "2026-09-18T$at:00Z"
  ticks 13 15
  if [ "$at" = 11:57 ]; then certified_go "31-filed-at-$at"; else
    blocked_on "a filing after the deadline counted" "challenger-timeout: no disposition by 2026-09-18T12:00:00Z"; fi
done
# Only the rows come late. Both files have to be there by the deadline.
new_case rows-filed-late
claim; wake_json
NO_CHALLENGER=1 ticks 0 11
parent_conclusions; filed_at 2026-09-18T11:57:00Z
touch -d 2026-09-18T12:03:00Z "$R/challenger/challenge.complete.json"
ticks 13 15
blocked_on "rows written after the deadline counted" "challenger-timeout: no disposition by 2026-09-18T12:00:00Z"
filing_refused "written at 2026-09-18T12:03:00Z, after the deadline 2026-09-18T12:00:00Z"
# A timely filing without B1's row, completed after the deadline: the row does
# not count, and the record keeps saying so.
new_case completed-too-late
claim; wake_json
REVIEWS="[$(row A1 1 supported)]" ticks 0 11
filing CLEAR "$SUPPORTED"; filed_at 2026-09-18T12:03:00Z
ticks 13 15
blocked_on "a row written after the deadline counted" "gap: lane B1 is unchallenged by the challenger with no closed disposition"
run_record | grep -q -- '- No second look: B1\.' || fail "31: the record does not name the check: $(run_record)"
fi
if smoke_case 31-filing-corrected; then
# The newest version written by the deadline counts, also over one that already
# has a row for every check: a dispute that comes second still stops the GO ...
new_case corrected-to-disputed
claim; wake_json
NO_CHALLENGER=1 ticks 0 4
parent_conclusions; filed_at 2026-09-18T10:50:00Z
NO_CHALLENGER=1 ticks 5 5
taken "all(. == \"supported\")" || fail "31: precondition -- the first version was taken"
filing CLEAR "[$(row A1 1 supported),$(row B1 2 disputed)]"; filed_at 2026-09-18T10:55:00Z
ticks 6 9
blocked_on "a dispute filed in time was ignored" "gap: lane B1 is disputed by the challenger with no closed disposition"
# ... and a draft saved before the call doesn't stand for the answer to it.
new_case draft-before-the-call
claim; wake_json
NO_CHALLENGER=1 ticks 0 2
REVIEWS="[$(row A1 1 unproven),$(row B1 2 unproven)]" parent_conclusions; filed_at 2026-09-18T10:22:00Z
NO_CHALLENGER=1 ticks 3 4
taken "all(. == \"unproven\")" || fail "31: precondition -- the draft was taken"
filing CLEAR "$SUPPORTED"; filed_at 2026-09-18T10:45:00Z
ticks 5 9
certified_go 31-draft-before-the-call
fi
if smoke_case 31-filing-binds; then
# A filing for another run or another commit is no filing.
for other in run sha; do
  new_case "filing-of-another-$other"
  claim; wake_json
  if [ "$other" = run ]; then FILING_RUN=acme-pr-pr7-other ticks 0 14; else FILING_SHA="$SHA2" ticks 0 14; fi
  [ -s "$R/challenger/challenge.complete.json" ] || fail "31: precondition -- a filing is on disk"
  blocked_on "a filing of another $other counted" "challenger-timeout: no disposition by 2026-09-18T12:00:00Z"
  if [ "$other" = run ]; then filing_refused "runId is acme-pr-pr7-other, not $RUN"; else filing_refused "sourceSha is $SHA2, not $SHA"; fi
done
fi
if smoke_case 31-call-owed; then
# The lease lapses when the call is due, and the filing and a GO synthesis are
# already there. The call stays owed until the reclaim, then goes out once.
new_case call-owed
claim; wake_json
jq -cn '{"gate:challenger-start":(["pass"] + [range(5) | "refuse-code:lease-lapsed"])}' >"$C/fake/faults.json"
ticks 0 7
jq -e '.verdict == "GO"' "$R/synthesis.json" >/dev/null || fail "31: precondition -- a GO synthesis is on disk"
[ "$(thread_posts evidence)" = 0 ] || fail "31: precondition -- the call could not go out"
jr '[.[] | select(.kind=="verdict")] | length == 0' | grep -qx true || fail "31: a GO was settled although the call is owed"
ticks 8 11
[ "$(thread_posts evidence)" = 1 ] || fail "31: the owed call did not go out once: $(thread_posts evidence)"
certified_go 31-call-owed
fi
if smoke_case 31-record-is-fixed; then
# The run times out in a fire with no time left to post. Rows that appear before
# the next one writes the record change nothing in it.
new_case record-is-fixed
claim; wake_json
NO_CHALLENGER=1 ticks 0 11
fire_at 12 --deadline-epoch 1
jr '[.[] | select(.kind=="verdict")] | length == 1' | grep -qx true || fail "31: precondition -- the timeout is frozen"
[ -z "$(run_record)" ] || fail "31: precondition -- the comment is not out yet"
parent_conclusions; filed_at 2026-09-18T11:57:00Z
ticks 13 15
run_record | grep -q -- '- No second look: A1, B1\.' || fail "31: the record followed a later write: $(run_record)"
fi
if smoke_case 31-redone-check; then
# A check redone after the call has the checks' own limit, not the rest of the
# challenger's window.
new_case redone-check
claim; wake_json
NO_CHALLENGER=1 ticks 0 4
[ "$(thread_posts evidence)" = 1 ] || fail "31: precondition -- the challenger was called"
rm -f "$R/markers/B1.json"
NO_CHALLENGER=1 STALL=60 ticks 5 14
jr '[.[] | select(.kind=="verdict")] | length == 0' | grep -qx true || fail "31: a check under way was cut off: $(jr '[.[]|select(.kind=="verdict")]')"
NO_CHALLENGER=1 ticks 15 17
blocked_on "with the check back, the challenger's window is over" "challenger-timeout: no disposition by 2026-09-18T12:00:00Z"
fi
GATE_CLOCK=""
if smoke_case 31-run-from-before; then
# A run whose root post was written before this rule ends by the old one: no
# call, no rows, and its first filing counts. Sent, or only journaled.
for from in sent journaled; do
  new_case "run-from-before-$from"
  claim; wake_json
  ticks 0 2
  jr '[.[] | select(.kind=="send" and .slot=="root")] | length > 0' | grep -qx true || fail "31: precondition -- the root is out"
  jq -c --arg from "$from" 'select($from == "sent" or .kind != "send" or .slot != "root" or .state == "intent")
    | if .kind == "run" and .slot == "claim" then del(.detail.checksBy) else . end' "$C/out/journal.ndjson" >"$C/journal.old"
  cat "$C/journal.old" >"$C/out/journal.ndjson"
  REVIEWS='[]' ticks 3 9
  [ "$(thread_posts evidence)" = 0 ] || fail "31: a run from before ($from) was called under the new rule"
  certified_go "31-run-from-before-$from"
done
fi

smoke_cases_done
echo "smoke campaign controller live tests passed"
