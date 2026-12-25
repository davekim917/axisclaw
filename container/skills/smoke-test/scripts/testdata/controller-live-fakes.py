#!/usr/bin/env python3
"""Test-only fakes for the live smoke campaign controller: gate, gh, ncl and
enqueue-send, with state, a call log and scripted faults.

  python3 controller-live-fakes.py <gate|gh|ncl|enqueue> <args...>

Environment:
  FAKE_STATE       directory holding the fakes' state (gh.json, ncl.json,
                   enqueue.json, faults.json) -- required
  FAKE_LOG         ndjson call log (one line per call, with its outcome)
  FAKE_GATE_STATE  the gate state dir the gate fake reads and writes (the same
                   pr-<n>-state.json / runs/<id>/verdict.json shape the real
                   gate writes, smoke-pr-gate.sh)

Faults: faults.json maps "<tool>:<op>" to a list of behaviours consumed one per
call, in order (`enqueue:<first 12 of a key>` scripts only that obligation's
sends, ahead of any plain `enqueue` entry):
  fail-before   no write; an error the controller reads as unknown/failed
  fail-after    the write happens, then the call reports an error (the
                ambiguous case: the effect landed but the caller cannot know)
  refuse        (gate only) a definitive refusal
  refuse:<text> (gh writes only) no write; gh exits 1 with <text> on stderr,
                as real gh prints a refusal GitHub answered
  disposition-lands  (gate challenger-timeout only) the challenger's disposition
                is written just before the gate reads it: the race between the
                controller's read of the run tree and the gate's
  partial       (gate finish only) verdict.json is written, then the call
                dies before the hold/ledger work and the slot cleanup
  partial-hold:<runId>  (gate finish only) `partial`, and then another run's
                HUMAN_DECISION hold is raised before the finish is resumed
  lock-unavailable  (gate finish only) verdict.json is written, then the call
                answers as the real gate does when it cannot take the hold's
                sidecar lock: ok:false, retryable:true, slot and lease held
  hold-lands:<runId>  (gh:issue-create, enqueue, gate:finish) another run's
                HUMAN_DECISION hold is raised at SMOKE_GATE_HOLD_FILE: before
                the issue is filed, once the message is enqueued, or before
                the gate's finish reads the hold -- a hold landing between the
                controller's validation and its finish, or between its two
                verdict posts, inside one fire

The fakes mirror the real contracts the controller depends on:
  enqueue  INSERT ... ON CONFLICT(id) DO NOTHING + read-back: a repeated id
           with the same payload is `replay`, a different one `mismatch`; the
           helper's own budget (enqueue-send.ts CONTROLLER_SEND_BUDGET).
  gate     owner-token and claimant checks (smoke-pr-gate.sh claimant_guard),
           `finish` writes verdict.json FIRST and only then clears the slot
           and records completedRunId/completedVerdictDigest; a repeated
           finish with the same facts resumes from verdict.json
           (smoke-pr-gate.sh:4001-4050). `challenger-timeout` checks the real
           verb's preconditions in its order (:4634-4670): a stamped deadline,
           passed by the WALL clock, a readable SMOKE_GATE_RUN_ROOT (the same
           variable the real gate reads, :1304), and no non-empty
           challenger/disposition.md under it. With SMOKE_GATE_HOLD_FILE set
           to a path inside the case directory (the parent of FAKE_STATE;
           any other path is left alone), `finish` keeps the develop hold as
           the real gate does for a freeze PR: NO_GO and HUMAN_DECISION raise
           it under this run, GO deletes it, BLOCKED leaves it. Every fake PR
           is a freeze PR, as the suites' wakes say, unless FAKE_GATE_ORDINARY
           is set: then, as for an ordinary PR, finish never touches it. GO
           keeps another run's HUMAN_DECISION hold (and one it cannot read)
           unless `--clear-hold=<that run>` is the sixth argument, right after
           the owner token (anywhere else it is ignored, as the real gate
           ignores it), and says so in `handoff.holdKept` of its output and
           of pr-<n>-verdict.json (smoke-hold-guard.sh hold_clear_refusal).
           With SMOKE_GATE_HANDOFF_LEDGER inside the case directory, a
           completed freeze-PR finish appends its line there, holdKept and
           all, as the real gate does.
  gh       comments/issues carry whatever body was written; `api ... --jq .[]`
           lists them one JSON object per line. With a `labels` list in
           gh.json, `label list` returns it and `issue create` refuses a label
           outside it, as GitHub does; without one, `label list` fails and
           create takes any label (the behaviour before labels were checked).
           `api repos/<r>/issues/<n>` GETs one issue (404 when absent). With
           `listLag: true` in gh.json, a created issue stays out of every
           listing (`api` scans and `issue list`) until it is cleared -- the
           lag GitHub's listings show a fresh create; the GET still finds it.
           Fault `silent` on gh:issue-create files the issue but prints no URL.
           `issue comment <n>` appends to issue n's comments (the same list
           `api repos/<r>/issues/<n>/comments` reads), open or closed, and
           fails 404 when gh.json has no issue n; nothing reopens or edits one.
           An entry with a `pull_request` key is a PR, which GitHub's issues
           API (and so `gh issue comment`) serves like an issue. A GET carries
           `repository_url` for the path's repo unless the entry sets its own.
           Fault `fail-sentinel` on gh:api runs and fails with the words
           spawn() uses for a call it never started.
  ncl      `tasks create` returns {ok, data:{series_id}}; `tasks list` lists them.
"""
import fcntl
import hashlib
import json
import os
import re
import subprocess
import sys
import time

STATE = os.environ["FAKE_STATE"]
LOG = os.environ.get("FAKE_LOG")
BUDGET = {"perFire": 4, "perRun": 15, "perFingerprint": 2}


def now_iso():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def load(name, default):
    try:
        with open(os.path.join(STATE, name)) as fh:
            return json.load(fh)
    except FileNotFoundError:
        return default


def save(name, doc):
    path = os.path.join(STATE, name)
    with open(path + ".tmp", "w") as fh:
        json.dump(doc, fh, sort_keys=True)
    os.replace(path + ".tmp", path)


def case_hold_file():
    """SMOKE_GATE_HOLD_FILE when it lies inside this case's directory (the
    parent of FAKE_STATE), else None: a fake never touches any other file."""
    hold = os.environ.get("SMOKE_GATE_HOLD_FILE", "")
    case_dir = os.path.realpath(os.path.dirname(os.path.abspath(STATE)))
    return hold if hold and os.path.realpath(hold).startswith(case_dir + os.sep) else None


def case_ledger_file():
    """SMOKE_GATE_HANDOFF_LEDGER under the same rule as case_hold_file."""
    ledger = os.environ.get("SMOKE_GATE_HANDOFF_LEDGER", "")
    case_dir = os.path.realpath(os.path.dirname(os.path.abspath(STATE)))
    return ledger if ledger and os.path.realpath(ledger).startswith(case_dir + os.sep) else None


def hold_clear_refusal(path, run, auth):
    """The real gate's rule: why a GO must keep the hold, or None."""
    if not os.path.lexists(path):
        return None
    try:
        doc = json.load(open(path))
    except (OSError, ValueError):
        return "unreadable"
    if not isinstance(doc, dict) or not isinstance(doc.get("runId"), str) or not doc["runId"]:
        return "unreadable"
    if not (doc.get("verdict") == "HUMAN_DECISION" or doc.get("reason") == "needs_human_decision"):
        return None if doc.get("verdict") == "NO_GO" else "unclassifiable"
    return None if doc["runId"] in (run, auth) else "undispositioned"


def raise_case_hold(run):
    """Another run's HUMAN_DECISION hold, written where the case's gate keeps it."""
    with open(case_hold_file(), "w") as fh:
        json.dump({"schemaVersion": 1, "sha": "c" * 40, "runId": run, "verdict": "HUMAN_DECISION",
                   "raisedAt": now_iso(), "reason": "needs_human_decision"}, fh)


def fault(op):
    faults = load("faults.json", {})
    queue = faults.get(op) or []
    if not queue:
        return None
    behaviour = queue.pop(0)
    faults[op] = queue
    save("faults.json", faults)
    return behaviour


def log(tool, op, argv, result):
    if LOG:
        with open(LOG, "a") as fh:
            fh.write(json.dumps({"tool": tool, "op": op, "argv": argv, "result": result}, sort_keys=True) + "\n")


def opt(argv, name, default=None):
    if name in argv:
        i = argv.index(name)
        if i + 1 < len(argv):
            return argv[i + 1]
    return default


def opts(argv, name):
    return [argv[i + 1] for i, a in enumerate(argv[:-1]) if a == name]


def out(doc, rc=0):
    print(json.dumps(doc, sort_keys=True))
    return rc


NCL_FRAMES = [0]


def ncl_out(doc, rc=0):
    """What the REAL in-container `ncl --json` prints: the whole response frame,
    PRETTY-PRINTED, `JSON.stringify(resp, null, 2) + '\\n'`
    (container/agent-runner/src/cli/ncl.ts:286), and exit 0 whether or not the
    host said ok (--json sets no exit code for a refusal). A one-line fake is
    how the controller shipped a parser that never read a live dispatch.
    smoke-python-suites.test.sh pins this against node's own output."""
    NCL_FRAMES[0] += 1
    frame = dict({"id": "cli-fake-{}".format(NCL_FRAMES[0])}, **doc)
    sys.stdout.write(json.dumps(frame, indent=2, ensure_ascii=False) + "\n")
    return 0 if "--json" in sys.argv else rc


# -- enqueue ------------------------------------------------------------------
def enqueue(argv):
    db = load("enqueue.json", {"messages": {}, "fires": {}})
    mid, run, fire = opt(argv, "--id"), opt(argv, "--run-id"), opt(argv, "--fire")
    fp = opt(argv, "--fingerprint")
    # --text or --text-file, never both (enqueue-send.ts:428-433).
    if "--text" in argv and "--text-file" in argv:
        return "invalid", out({"ok": False, "code": "invalid", "error": "pass --text or --text-file, not both"}, 2)
    if "--text" in argv:
        text = opt(argv, "--text", "")
    else:
        try:
            with open(opt(argv, "--text-file")) as fh:
                text = fh.read()
        except (OSError, TypeError) as exc:
            return "invalid", out({"ok": False, "code": "invalid", "error": str(exc)}, 2)
    files = opts(argv, "--file")
    for f in files:
        if not os.path.isfile(f):
            return "invalid", out({"ok": False, "code": "invalid", "error": "attachment missing: " + f}, 2)
    payload = {"text": text, "to": opt(argv, "--to"), "threadKey": opt(argv, "--thread-key"),
               "files": [hashlib.sha256(open(f, "rb").read()).hexdigest() for f in files]}
    f = fault("enqueue:" + str(mid).split("#")[0][:12]) or fault("enqueue")
    if f == "fail-before":
        return "fail-before", out({"ok": False, "code": "error", "error": "injected"}, 1)
    have = db["messages"].get(mid)
    if have:
        if {k: have[k] for k in payload} != payload:
            return "mismatch", out({"ok": False, "code": "mismatch", "error": "payload differs for " + mid}, 4)
        return "replay", out({"ok": True, "outcome": "replay", "id": mid, "seq": have["seq"]})
    msgs = [m for m in db["messages"].values() if m["runId"] == run]
    fire_key = "{}|{}".format(run, fire)
    reason = None
    if db["fires"].get(fire_key, 0) >= BUDGET["perFire"]:
        reason = "per-fire budget {} reached".format(BUDGET["perFire"])
    elif len(msgs) >= BUDGET["perRun"]:
        reason = "per-run budget {} reached".format(BUDGET["perRun"])
    elif fp and sum(1 for m in msgs if m.get("fingerprint") == fp) >= BUDGET["perFingerprint"]:
        reason = "per-fingerprint budget {} reached for {}".format(BUDGET["perFingerprint"], fp)
    if reason:
        return "budget", out({"ok": False, "code": "budget", "error": reason, "alarm": "controller_send_budget"}, 3)
    seq = 2 * len(db["messages"]) + 1
    db["messages"][mid] = dict(payload, runId=run, fingerprint=fp, seq=seq, at=now_iso())
    db["fires"][fire_key] = db["fires"].get(fire_key, 0) + 1
    save("enqueue.json", db)
    if f and f.startswith("hold-lands:") and case_hold_file():
        raise_case_hold(f.split(":", 1)[1])
    if f == "fail-after":
        return "fail-after", out({"ok": False, "code": "error", "error": "injected after write"}, 1)
    return "enqueued", out({"ok": True, "outcome": "enqueued", "id": mid, "seq": seq})


# -- gh -------------------------------------------------------------------------
def gh(argv):
    db = load("gh.json", {"comments": {}, "issues": [], "prs": {}})
    if argv[:1] == ["api"]:
        path = argv[1]
        f = fault("gh:api")
        if f == "fail-before":
            return "fail", out_err("HTTP 502")
        if f == "fail-sentinel":
            # A call that RAN and failed with the words spawn() uses for a
            # call it never started: only the type of spawn's signal tells
            # them apart.
            return "fail", out_err("no time left in this fire")
        single = re.match(r"repos/([^/]+/[^/]+)/issues/(\d+)$", path)
        if single:
            hit = [i for i in db["issues"] if str(i["number"]) == single.group(2)]
            if not hit:
                return "missing", out_err("HTTP 404: Not Found")
            print(json.dumps(dict({"repository_url": "https://api.github.com/repos/" + single.group(1)}, **hit[0])))
            return "get", 0
        objs = []
        if "/comments" in path:
            pr = path.split("/issues/")[1].split("/")[0]
            if pr in [str(n) for n in db.get("deleted", [])]:
                return "missing", out_err("HTTP 410: This issue was deleted")
            objs = db["comments"].get(pr, [])
        else:
            objs = [i for i in db["issues"] if not i.get("unlisted")]
        for o in objs:
            print(json.dumps(o))
        return "list", 0
    if argv[:2] == ["pr", "comment"]:
        pr = argv[2]
        body = open(opt(argv, "--body-file")).read()
        f = fault("gh:pr-comment")
        if f and f.startswith("refuse:"):
            return "refused", out_err(f[len("refuse:"):])
        if f == "fail-before":
            return "fail", out_err("HTTP 502")
        n = sum(len(v) for v in db["comments"].values()) + 1
        db["comments"].setdefault(pr, []).append(
            {"id": n, "body": body, "html_url": "https://github.test/pr/{}#c{}".format(pr, n)})
        save("gh.json", db)
        if f == "fail-after":
            return "fail-after", out_err("HTTP 502 after write")
        print("https://github.test/pr/{}#c{}".format(pr, n))
        return "commented", 0
    if argv[:2] == ["issue", "comment"]:
        n = argv[2]
        body = open(opt(argv, "--body-file")).read()
        f = fault("gh:issue-comment")
        if f and f.startswith("refuse:"):
            return "refused", out_err(f[len("refuse:"):])
        if f == "fail-before":
            return "fail", out_err("HTTP 502")
        if not any(str(i["number"]) == n for i in db["issues"]):
            return "missing", out_err("HTTP 404: Not Found")
        c = sum(len(v) for v in db["comments"].values()) + 1
        url = "https://github.test/issues/{}#issuecomment-{}".format(n, c)
        db["comments"].setdefault(n, []).append({"id": c, "body": body, "html_url": url})
        save("gh.json", db)
        if f == "fail-after":
            return "fail-after", out_err("HTTP 502 after write")
        print(url)
        return "issue-commented", 0
    if argv[:2] == ["issue", "list"]:
        f = fault("gh:issue-list")
        if f == "fail-before":
            return "fail", out_err("HTTP 502")
        # --label and --search would send real gh through the search API
        # (list.go:235-244, gh v2.101.0); the controller passes neither, and
        # this fake refuses them so a regression is loud.
        if opt(argv, "--label") or opt(argv, "--search"):
            return "refused", out_err("fake gh: issue list --label/--search goes through search; not supported")
        hits = [{"number": i["number"], "title": i["title"], "url": i["html_url"],
                 "labels": [{"name": n} for n in i.get("labels", [])]}
                for i in db["issues"] if i["state"] == "open" and not i.get("unlisted")]
        print(json.dumps(hits[:int(opt(argv, "--limit") or 30)]))
        return "list", 0
    if argv[:2] == ["label", "list"]:
        if fault("gh:label-list") == "fail-before":
            return "fail", out_err("HTTP 502")
        if "labelListRaw" in db:
            print(db["labelListRaw"])
            return "labels", 0
        if "labels" not in db:
            return "unknown", out_err("fake gh: no labels configured")
        print(json.dumps([{"name": n} for n in db["labels"]][:int(opt(argv, "--limit") or 30)]))
        return "labels", 0
    if argv[:2] == ["issue", "create"]:
        body = open(opt(argv, "--body-file")).read()
        f = fault("gh:issue-create")
        if f and f.startswith("refuse:"):
            return "refused", out_err(f[len("refuse:"):])
        if f == "fail-before":
            return "fail", out_err("HTTP 502")
        if f and f.startswith("hold-lands:") and case_hold_file():
            raise_case_hold(f.split(":", 1)[1])
        missing = [x for x in opts(argv, "--label") if "labels" in db and x not in db["labels"]]
        if missing:
            return "refused", out_err("could not add label: '{}' not found".format(missing[0]))
        n = len(db["issues"]) + 100
        db["issues"].append({"number": n, "title": opt(argv, "--title"), "body": body, "state": "open",
                             "labels": opts(argv, "--label"), "html_url": "https://github.test/issues/{}".format(n)})
        if db.get("listLag"):
            db["issues"][-1]["unlisted"] = True
        save("gh.json", db)
        if f == "fail-after":
            return "fail-after", out_err("HTTP 502 after write")
        if f == "silent":
            return "created-silent", 0
        print("https://github.test/issues/{}".format(n))
        return "created", 0
    if argv[:2] == ["pr", "view"]:
        pr = argv[2]
        st = db["prs"].get(pr, {"state": "OPEN", "headRefOid": None, "headRefName": "feature"})
        fields = (opt(argv, "--json") or "").split(",")
        print(json.dumps({k: st.get(k) for k in fields}))
        return "view", 0
    if argv[:2] == ["pr", "close"]:
        pr = argv[2]
        f = fault("gh:pr-close")
        if f and f.startswith("refuse:"):
            return "refused", out_err(f[len("refuse:"):])
        if f == "fail-before":
            return "fail", out_err("HTTP 502")
        db["prs"].setdefault(pr, {"state": "OPEN"})["state"] = "CLOSED"
        save("gh.json", db)
        if f == "fail-after":
            return "fail-after", out_err("HTTP 502 after write")
        return "closed", 0
    return "unknown", out_err("fake gh: unsupported " + " ".join(argv[:2]))


def out_err(msg):
    print(msg, file=sys.stderr)
    return 1


# -- ncl ------------------------------------------------------------------------
def ncl(argv):
    db = load("ncl.json", {"tasks": []})
    if argv[:2] == ["tasks", "create"]:
        name = opt(argv, "--name")
        f = fault("ncl:create")
        if f == "fail-before":
            return "fail", ncl_out({"ok": False, "error": {"message": "injected"}}, 1)
        if f == "refuse":
            return "refused", ncl_out({"ok": False, "error": {"message": "group has cli_scope disabled"}}, 1)
        sid = "{}-{}".format(name, hashlib.sha256(name.encode()).hexdigest()[:6])
        db["tasks"].append({"series_id": sid, "name": name, "status": "pending", "prompt": opt(argv, "--prompt"),
                            "flags": [a for a in argv if a.startswith("--") and a not in ("--prompt",)]})
        save("ncl.json", db)
        if f == "fail-after":
            return "fail-after", 1  # no output: a timeout after the host created the task
        return "created", ncl_out({"ok": True, "data": {"series_id": sid}})
    if argv[:2] == ["tasks", "list"]:
        return "list", ncl_out({"ok": True, "data": [{"series_id": t["series_id"], "status": t["status"]}
                                                 for t in db["tasks"]]})
    # The phase-dispatch owner route (the controller's _dispatch_owner_intent
    # and owner_status). Admission is keyed on context + event, as the host's
    # is; a step's settlement is whatever settle.json names for it, and a step
    # it does not name is still running -- an owner that never settles.
    if argv[:2] == ["tasks", "dispatch"]:
        ctx, event = opt(argv, "--context-key"), opt(argv, "--event-key")
        rows = load("dispatch.json", {"rows": {}})
        rid = "row-" + hashlib.sha256("{}#{}".format(ctx, event).encode()).hexdigest()[:10]
        admission = "replay" if rid in rows["rows"] else "inserted"
        rows["rows"][rid] = {"context": ctx, "event": event,
                             "session": "sess-" + hashlib.sha256(ctx.encode()).hexdigest()[:10]}
        save("dispatch.json", rows)
        return "dispatched", ncl_out({"ok": True, "data": {"admission": admission, "row_id": rid,
                                                       "session_id": rows["rows"][rid]["session"]}})
    if argv[:2] == ["tasks", "get"]:
        if fault("ncl:get") == "fail-before":
            return "fail", ncl_out({"ok": False, "error": {"message": "injected"}}, 1)
        row = load("dispatch.json", {"rows": {}})["rows"].get(opt(argv, "--id"))
        if row is None:
            return "unknown-row", ncl_out({"ok": False, "error": {"message": "no such row"}}, 1)
        state = load("settle.json", {}).get(row["context"].rsplit("/", 1)[-1], "busy")
        return "get", ncl_out({"ok": True, "data": {"status": "completed" if state == "settled" else "running",
                                                "settlement": {"state": state, "outcome": "success",
                                                               "executionSettled": state == "settled"}}})
    return "unknown", ncl_out({"ok": False, "error": {"message": "fake ncl: unsupported"}}, 2)


# -- gate -----------------------------------------------------------------------
def epoch_or_zero(value):
    """smoke-pr-gate.sh epoch_or_zero (:166-173), verbatim in behaviour:
    `date -u -d "$value" +%s`, and 0 for an empty value or a failed parse."""
    if not value or value == "null":
        return 0
    try:
        r = subprocess.run(["date", "-u", "-d", value, "+%s"], capture_output=True, text=True, timeout=10)
        return int(r.stdout.strip()) if r.returncode == 0 else 0
    except (OSError, ValueError, subprocess.SubprocessError):
        return 0


def gate_now():
    """The wall clock, like the real gate's, or the fire's time in a case that
    sets FAKE_GATE_NOW."""
    now = os.environ.get("FAKE_GATE_NOW")
    return epoch_or_zero(now) if now else int(time.time())


def gate(argv):
    gs = os.environ["FAKE_GATE_STATE"]
    verb = argv[0]
    claimant = os.environ.get("SMOKE_GATE_CLAIMANT", "")

    def states():
        for name in sorted(os.listdir(gs)):
            if name.startswith("pr-") and name.endswith("-state.json"):
                p = os.path.join(gs, name)
                yield p, json.load(open(p))

    def find(run):
        for p, st in states():
            if st.get("activeRunId") == run:
                return p, st
        return None, None

    def write(p, doc):
        with open(p + ".tmp", "w") as fh:
            json.dump(doc, fh)
        os.replace(p + ".tmp", p)

    if verb in ("finish", "challenger-timeout", "progress", "challenger-start"):
        run = argv[2] if verb == "finish" else argv[1]
        token = argv[4] if verb == "finish" else argv[2]
        f = fault("gate:" + verb)
        if f == "fail-before":
            return "fail", out({"ok": False, "error": "lock busy", "retryable": True})
        if f == "refuse":
            return "refused", out({"ok": False, "error": "injected refusal"})
        if f and f.startswith("refuse-code:"):
            # A scripted refusal carrying the given machine-readable code: a
            # gate that answers with a code the controller cannot see coming,
            # or one it does not know at all.
            code = f.split(":", 1)[1]
            return code, out({"ok": False, "refusal": code, "error": "injected refusal: " + code})
        resumed = None
        vfile = os.path.join(gs, "runs", run, "verdict.json")
        if verb in ("finish", "challenger-timeout") and os.path.exists(vfile):
            existing = json.load(open(vfile))
            want = argv[3] if verb == "finish" else "BLOCKED"
            if verb == "finish" and (existing.get("sha"), existing.get("verdict")) != (argv[1], want):
                return "verdict-conflict", out({"ok": False, "error": "a different verdict is already recorded"}, 2)
            # Only `finish` answers a completed run idempotently
            # (smoke-pr-gate.sh:4017-4025); `challenger-timeout` looks for the
            # active slot first and has no such shortcut (:4609-4626), so a
            # completed run falls through to not-active below.
            for _, other in states():
                if verb == "finish" and other.get("completedRunId") == run and other.get("activeRunId") != run:
                    return "idempotent", out({"ok": True, "idempotent": True, "verdict": existing.get("verdict"),
                                              "finishedAt": existing.get("finishedAt")})
            resumed = existing
        p, st = find(run)
        if st is None:
            return "not-active", out({"ok": False, "error": "not the active run (reclaimed or finished)"})
        if st.get("activeLeaseOwner") != token:
            return "owner", out({"ok": False, "error": "caller owner does not match the owner recorded by claim"})
        if (st.get("activeClaimant") or "") != claimant:
            return "claimant", out({"ok": False, "claimantMismatch": True,
                                    "error": "this run is driven by someone else - refused"})
        if verb == "progress":
            st["activeProgressAt"] = now_iso()
            write(p, st)
            ttl = os.environ.get("SMOKE_GATE_LEASE_TTL_SECONDS", "")
            ttl = int(ttl) if re.fullmatch(r"0|[1-9][0-9]{0,17}", ttl) else 900
            if f and f.startswith("lease-seconds:"):
                ttl = int(f.split(":", 1)[1])
            expires = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + ttl))
            return "progress", out({"ok": True, "runId": run, "pr": st.get("pr"), "leaseRenewed": True,
                                    "lease": {"runId": run, "expiresAt": expires}})
        if verb == "challenger-start":
            # The real verb's order and refusal codes (smoke-pr-gate.sh
            # challenger-start): a final start (confirmed, or one with no
            # provisional deadline recorded) answers with the deadline already
            # set, then no-deadline / disposition-filed / deadline-passed
            # (judged at the delivery time for --delivered, else now), then
            # for --root now + the checks' limit, else at + timeout, which once
            # armed is at most the first arm's deadline + allowance and never
            # earlier than the deadline in force. An arm keeps the first arm's
            # deadline, a confirm clears it.
            deadline = st.get("challengerDeadline") or ""
            provisional_iso = st.get("challengerProvisionalDeadline") or ""
            if st.get("challengerStartedAt") and deadline and not provisional_iso:
                return "challenger-start", out({"ok": True, "started": False, "alreadyStarted": True,
                                                "confirmed": True,
                                                "challengerStartedAt": st["challengerStartedAt"],
                                                "challengerDeadline": deadline})
            if not deadline:
                return "no-deadline", out({"ok": False, "refusal": "no-deadline",
                                           "error": "this run has no challengerDeadline to re-anchor"})
            if st.get("challengerDisposition"):
                return "disposition-filed", out({"ok": False, "refusal": "disposition-filed",
                                                 "error": "the challenger window is already closed for this run"})
            confirm = len(argv) > 3 and argv[3] == "--delivered"
            root_post = len(argv) > 3 and argv[3] == "--root"
            now_s = gate_now()
            at_s = epoch_or_zero(argv[4]) if confirm and len(argv) > 4 else now_s
            at_s = min(at_s, now_s)
            in_force = epoch_or_zero(deadline)
            if at_s >= in_force:
                return "deadline-passed", out({"ok": False, "refusal": "deadline-passed",
                                               "error": "the challenger deadline in force has passed"})
            timeout = int(os.environ.get("SMOKE_GATE_CHALLENGER_TIMEOUT_SECONDS") or 5400)
            allowance = int(os.environ.get("SMOKE_GATE_CHALLENGER_INTAKE_ALLOWANCE_SECONDS") or 3600)
            nxt = at_s + timeout
            if root_post:
                nxt = now_s + int(os.environ.get("SMOKE_GATE_LANES_TIMEOUT_SECONDS") or 43200)
            elif provisional_iso:
                nxt = max(in_force, min(nxt, epoch_or_zero(provisional_iso) + allowance))
            st["challengerDeadline"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(nxt))
            st["challengerStartedAt"] = None if root_post else time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(at_s))
            provisional_iso = "" if confirm or root_post else provisional_iso or st["challengerDeadline"]
            st["challengerProvisionalDeadline"] = provisional_iso or None
            write(p, st)
            return "challenger-start", out({"ok": True, "started": not root_post, "alreadyStarted": False,
                                            "confirmed": confirm,
                                            "challengerStartedAt": st["challengerStartedAt"],
                                            "challengerDeadline": st["challengerDeadline"],
                                            "provisionalDeadline": provisional_iso})
        if verb == "challenger-timeout":
            # The real verb's own preconditions, in its order
            # (smoke-pr-gate.sh:4634-4670), each with the SAME machine-readable
            # `refusal` code the real gate emits (its code table, :4589-4600;
            # smoke-pr-gate.test.sh §7d asserts the real gate emits each one, so
            # the two cannot drift apart silently). Before these were modelled,
            # a controller that sent `challenger-timeout` after a disposition
            # had landed was answered ok here and REFUSED by the real gate
            # (:4665-4670) -- the wedge PR #1066 round 1 found.
            deadline = st.get("challengerDeadline") or ""
            if not deadline:
                return "no-deadline", out({"ok": False, "refusal": "no-deadline",
                                           "error": "this run has no challengerDeadline -- it was claimed before "
                                                    "deadlines were stamped, so there is nothing to time out."}, 2)
            # Wall clock, as the real verb uses `date -u +%s` (:4641), not the
            # controller's --now; and the deadline parsed exactly as the real
            # verb parses it, with epoch_or_zero (:166-173) -- `date -u -d`,
            # whose failure reads as epoch 0, so an unparsable deadline has
            # PASSED. A strict parse here would raise where the gate times out.
            if epoch_or_zero(deadline) - gate_now() > 0:
                return "deadline-not-passed", out({"ok": False, "refusal": "deadline-not-passed",
                                                   "error": "the challenger deadline has not passed -- keep waiting"})
            root = os.environ.get("SMOKE_GATE_RUN_ROOT", "")
            if not root:
                return "run-root-unset", out({"ok": False, "refusal": "run-root-unset",
                                              "error": "SMOKE_GATE_RUN_ROOT is not set, so the gate cannot look for "
                                                       "challenger/disposition.md"}, 2)
            if not os.path.isdir(root):
                return "run-root-unreadable", out({"ok": False, "refusal": "run-root-unreadable", "runRoot": root,
                                                   "error": "SMOKE_GATE_RUN_ROOT " + root + " is not readable"}, 2)
            disp = os.path.join(root, run, "challenger", "disposition.md")
            if f == "disposition-lands":
                # Scripted race: the challenger files between the controller's
                # read of the run tree and this, the gate's own.
                os.makedirs(os.path.dirname(disp), exist_ok=True)
                with open(disp, "w") as fh:
                    fh.write("filed during the gate call\n")
            try:  # `[ -s ]` (:4666): stat THROUGH symlinks, any file type, size > 0
                filed = os.stat(disp).st_size > 0
            except OSError:
                filed = False
            if filed:
                return "disposition-filed", out({"ok": False, "refusal": "disposition-filed", "dispositionFile": disp,
                                                 "error": "the challenger DID file a disposition -- nothing timed "
                                                          "out. Synthesize and finish normally."})
        verdict = argv[3] if verb == "finish" else "BLOCKED"
        if verb == "finish" and argv[1] != st.get("activeSha"):
            return "sha", out({"ok": False, "error": "finish sha does not match the sha this run claimed"}, 2)
        if verdict == "GO" and st.get("challengerDisposition") == "no-disposition":
            return "go-refused", out({"ok": False, "error": "GO is REFUSED"}, 2)
        rd = os.path.join(gs, "runs", run)
        os.makedirs(rd, exist_ok=True)
        vpath = os.path.join(rd, "verdict.json")
        if resumed:
            at = resumed["finishedAt"]
        else:
            at = now_iso()
            # The real gate's canonical payload: compact, fixed key order, one
            # trailing newline; the digest is over the compact string.
            with open(vpath + ".tmp", "w") as fh:
                fh.write(json.dumps({"schemaVersion": 1, "sha": st.get("activeSha"), "runId": run,
                                     "verdict": verdict, "finishedAt": at}, separators=(",", ":")) + "\n")
            os.replace(vpath + ".tmp", vpath)
        if verb == "challenger-timeout":
            st["challengerDisposition"] = "no-disposition"
            write(p, st)
        if f == "partial":
            return "partial", 1  # died after verdict.json, slot still held
        if f and f.startswith("partial-hold:"):
            if case_hold_file():
                raise_case_hold(f.split(":", 1)[1])
            return "partial", 1
        if f == "lock-unavailable":
            return "lock-unavailable", out({
                "ok": False, "retryable": True, "leaseReleased": False, "pr": st.get("pr"), "runId": run,
                "error": "terminal artifact write failed - slot and shared lease remain held for retry: hold lock "
                         "{}.lock unavailable \u2014 hold not touched".format(case_hold_file() or "<hold>")}, 1)
        if f and f.startswith("hold-lands:") and case_hold_file():
            raise_case_hold(f.split(":", 1)[1])
        hold = case_hold_file()
        kept = None
        if verb == "finish" and hold and not os.environ.get("FAKE_GATE_ORDINARY"):
            if verdict in ("NO_GO", "HUMAN_DECISION"):
                write(hold, {"schemaVersion": 1, "sha": st.get("activeSha"), "runId": run, "verdict": verdict,
                             "raisedAt": at, "reason": "needs_human_decision" if verdict == "HUMAN_DECISION"
                             else "confirmed defects on this develop lineage"})
            elif verdict == "GO":
                sixth = argv[5] if len(argv) > 5 else ""
                auth = sixth.split("=", 1)[1] if sixth.startswith("--clear-hold=") else None
                why = hold_clear_refusal(hold, run, auth)
                if why:
                    try:
                        held = json.load(open(hold)).get("runId")
                    except (OSError, ValueError, AttributeError):
                        held = None
                    kept = {"reason": why, "runId": held, "clearHoldFor": auth}
                elif os.path.lexists(hold):
                    os.unlink(hold)
        with open(vpath, "rb") as fh:
            digest = hashlib.sha256(fh.read().rstrip(b"\n")).hexdigest()
        pr = st.get("pr")
        ledger = case_ledger_file()
        if verb == "finish" and ledger and not os.environ.get("FAKE_GATE_ORDINARY"):
            line = {"schemaVersion": 1, "runId": run, "verdict": verdict, "finishedAt": at}
            if kept:
                line["holdKept"] = kept
            with open(ledger, "a") as fh:
                fh.write(json.dumps(line, separators=(",", ":")) + "\n")
        receipt = {"runId": run, "verdict": verdict, "sha": st.get("activeSha")}
        if kept:
            receipt["handoff"] = {"written": True, "holdKept": kept}
        write(os.path.join(gs, "pr-{}-verdict.json".format(pr)), receipt)
        st.update({"completedRunId": run, "completedVerdict": verdict, "completedAt": at,
                   "completedVerdictDigest": digest, "activeRunId": None,
                   "activeSha": None, "activeLeaseOwner": None, "activeClaimant": None})
        write(p, st)
        if f == "fail-after":
            return "fail-after", 1  # killed after the write, no output
        done = {"ok": True, "verdict": verdict, "finishedAt": at}
        if kept:
            done["handoff"] = {"holdKept": kept}
        return verb, out(done)
    return "unknown", out({"ok": False, "error": "fake gate: unsupported verb " + verb}, 2)


def main():
    tool, argv = sys.argv[1], sys.argv[2:]
    os.makedirs(STATE, exist_ok=True)
    with open(os.path.join(STATE, ".lock"), "w") as lk:
        fcntl.flock(lk, fcntl.LOCK_EX)
        op, rc = {"enqueue": enqueue, "gh": gh, "ncl": ncl, "gate": gate}[tool](argv)
    log(tool, op, argv, rc)
    return rc


if __name__ == "__main__":
    sys.exit(main())
