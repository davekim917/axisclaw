#!/usr/bin/env python3
"""Durable PR smoke-campaign controller: shadow or live.

One fire = one `step`: read gate state, run artifacts and the obligation
journal; derive each run's phase; decide the next mechanical action; journal
the intent BEFORE the action; hand the action to the effect layer; journal the
outcome. The model is woken only for judgment (owner steps, fresh critic).
Spec: jev-smoke-sweep/CONTROLLER-SPEC.md rev 3 (s2 design, s3 shadow).

ONE EFFECT LAYER, TWO MODES. Every external effect -- a chat send, a GitHub
write, an `ncl tasks create`, a gate verb, an owner brief -- goes through
EffectLayer.perform(). In shadow it refuses every effect and returns
`shadow_refused`; in live it performs it. The step engine above it is the same
code in both modes: every journal, obligation, GO and BLOCKED rule is shared,
and live changes only what perform() does and what its outcome records.
SMOKE_CONTROLLER_MODE is off|shadow|live (default off); `--shadow` forces
shadow whatever the env says. A journal written in one mode is refused by the
other (JournalError), so a shadow journal can never drive live effects.

Subprocesses start at ONE call site, spawn(), against an allowlist: in shadow
only READ_ONLY_COMMANDS (the evidence barrier, which only reads --
smoke-evidence-barrier.sh has no write path, and the `smoke-journeys.py
barrier` it calls reads only; its sole writer `_write_atomic` serves
`pin-run`/`match`). Live adds the configured gate wrapper, gh, ncl and the
enqueue-send helper, and only EffectLayer's live methods pass that list. The
controller's own writes are its journal, decisions log and lock file under
--out-dir; live adds send payloads there and owner briefs under
<run-root>/<runId>/controller/.

Live (s2): gate verbs via the deployed gate wrapper with the claim's owner
token; GitHub writes carry `<!-- smoke-ctl:<key> -->` and are search -> act ->
read back; chat via enqueue-send (id key#attempt, threadKey = runId, its own
send budget); critic/adjudicator one-shots via `ncl tasks create` (dispatch
intent journaled before create, an ambiguous one held); owner steps via a
brief file plus the wrapper's wakeAgent. Cutover: the first live fire writes
<out-dir>/cutover.json naming every run already claimed; those finish under
the legacy coordinator and this controller never acts on them. A run claimed
after the flip is claimed by the gate `poll` inside the live wrapper, whose
wake (and owner token) reaches only this controller, so `finish` refuses
anyone else (smoke-pr-gate.sh:4090-4095).

Journal (append-only ndjson, fsync'd, under <out-dir>/control.lock):
  {v, at, fire, runId, kind, slot, key, state, attempt, detail}
  key   = sha256(runId|kind|slot)            -- one obligation
  state = intent|enqueued|delivered|done|abandoned|failed|failed_terminal
  A missing, unreadable or unparsable journal is a HARD ERROR (exit 3): no
  action, one alarm line on stdout. `init` creates an empty journal once.

synthesis.json (the owner's machine-readable verdict; new contract, s2):
  {schemaVersion:1, runId, sourceSha, verdict: GO|NO_GO|HUMAN_DECISION|BLOCKED,
   laneGenerations:{<laneId>:<gen>},
   findings:[{id, blocking:bool, confirmed:bool, disposition, existingIssue?}],
   gaps:[{lane, disposition}], dissents:[{id, disposition}],
   holdDisposition:{runId, disposition: resolved|not-in-range|carried, evidence},
   dataDate: one line for the verdict post}
  A closed disposition is `fixed-verified`, `not-blocking:<reason>` or
  `refuted:<run-relative evidence path>` (nonempty regular file in the run).
  The controller enumerates gaps, confirmed findings and dissent ITSELF
  (markers, contract, challenger/challenge.complete.json) and requires the
  synthesis to disposition each; it never trusts the synthesis' own list as
  complete. Anything short of that maps GO to BLOCKED naming the failed check.
  Every filed finding (confirmed:true, or a marker's confirmedFindings) needs
  `existingIssue` (an issue already tracking it) or controller/issues/<id>.json
  with a title; a synthesis without one is refused back to the owner.

Live hold (holdDisposition): the develop hold is the file the gate's `finish`
raises on NO_GO/HUMAN_DECISION and DELETES on GO, named by the same
SMOKE_GATE_HOLD_FILE the gate reads -- this process's own environment, which
every gate verb it spawns inherits. When it holds another run's HUMAN_DECISION
and this run is not known to be an ordinary (non-freeze) PR, GO needs
holdDisposition naming that hold's runId: `resolved` or `not-in-range` with
`evidence` (run-relative, nonempty file in the run), or `carried`, which
finishes HUMAN_DECISION so the gate re-raises the hold under this run. A hold
file that is present but unreadable refuses GO; it is never read as absent.
A NO_GO hold needs nothing: a GO after a fix is how those clear. The gate
re-checks the hold it is about to delete: a GO finish (or its resume) passes
`--clear-hold=<runId>` only for a resolved/not-in-range hold, and the gate
keeps any other HUMAN_DECISION hold it finds (handoff.holdKept, alarmed as
controller_hold_kept).

challenger/challenge.complete.json dissent inventory (new contract, s2):
  {..., disposition: CLEAR|<other>, dissents:[<id> | {id}],
   runId, sourceSha, lanes:[{lane, generation?, status: supported|disputed|unproven}]}
  `lanes` is the challenger's second look at every check, filed once the
  `evidence` post says that the last one is in. A check without a row, or with
  one for an older generation, is unchallenged. Each check that is not
  `supported` needs a closed disposition in synthesis.gaps. Such a filing counts
  if it names this runId and sourceSha and both challenger files were written
  by the deadline; the controller journals it and judges by that copy. Until
  the verdict is fixed, the newest such version counts.
  `dissents` is the authoritative list of dissent ids. Every id needs a closed
  disposition in synthesis.dissents. A non-CLEAR challenger with no readable inventory
  (absent, not a list, an empty or duplicate id) is BLOCKED: completeness
  cannot be established. Today's challenger writes only prose
  (challenger/disposition.md), so no historical run can reach GO past a
  non-CLEAR challenger.

Path containment: runIds must start with an alphanumeric (no `.`/`..`), and
every controller write (journal, lock, decisions) is opened relative to a
directory fd with O_NOFOLLOW and checked to resolve under --out-dir.

Test-only fault injection: SMOKE_CONTROLLER_CRASH_AT=<point>[:<kind>[:<slot>]]
exits 137 at that point (points: before-run-record, after-run-record,
after-intent, after-effect, after-run-done).
"""

import argparse
import datetime as dt
import errno
import fcntl
import hashlib
import json
import os
import re
import shlex
import signal
import stat
import subprocess
import sys
import time

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
sys.dont_write_bytecode = True  # smoke-acceptance.test.sh rejects __pycache__ beside the scripts
sys.path.insert(0, SCRIPT_DIR)
import smoke_owner_activity, smoke_run_id  # noqa: E402
BARRIER = os.path.join(SCRIPT_DIR, "smoke-evidence-barrier.sh")
PAIR_IDENTITY = os.path.join(SCRIPT_DIR, "smoke-pair-identity.sh")
READ_ONLY_COMMANDS = {("bash", BARRIER)}
MODES = ("off", "shadow", "live")
# In-process seam for the offline replay harness only: a callable
# (run_dir, phase) -> barrier dict. The CLI never sets it. The replay needs it
# because today's barrier refuses every historical PR contract before reading a
# lane (pre-identity schemaVersion 1, smoke-journeys.py:1025).
BARRIER_OVERRIDE = None

JOURNAL_VERSION = 1
STATES = {"intent", "enqueued", "delivered", "done", "abandoned", "failed", "failed_terminal"}
TERMINAL_OK = {"done", "delivered"}
MAX_SEND_ATTEMPTS = 3

# Controller-send budget. Measured over the 30 finished PR campaigns of
# 2026-09-05..18 (gate agent outbound.db, chat rows naming the PR or run id, claim-5m
# to finish+2h): per campaign p50 3, max 12 (incl. human-thread
# replies); max 4 inside any 10-minute window (one */10 fire), in 2/30 runs.
# Per-run and per-fire budgets sit at/above the measured
# maxima so the budget never throttles a burst the legacy coordinator really
# made; the per-fingerprint cap is the spec's (a third alarm for one cause is
# the overdue path's job, not another post).
BUDGET_PER_FIRE = 4
BUDGET_PER_RUN = 15
BUDGET_PER_FINGERPRINT = 2

# The CLOSED allowlist of step outcomes. A step that answers anything else --
# "unknown", a malformed gate artifact, an unforeseen exception -- is a silent
# failure, and the boundary below alarms on it. A new phase is added HERE; a
# path that forgets to alarm is caught rather than lost.
STEP_OUTCOMES = frozenset((None, "released", "held", "blind", "intake", "lanes", "preliminary",
                           "await_challenger", "synthesis", "verdict", "finished"))
TERMINAL_VERBS = ("finish", "challenger-timeout")
REVIEW_STATUSES = ("supported", "disputed", "unproven")
# What each machine-readable gate refusal code means (smoke-pr-gate.sh: the
# `challenger-timeout` code table above that verb, and the lease fence's
# `lease-unavailable` and `lease-lapsed`, which it emits for every lifecycle
# verb). A code absent from this table -- including none at all, and the
# fence's `lease-owner-mismatch` -- is treated as permanent and escalated,
# never guessed toward a publish; only `blind` and the fence's codes apply to a
# verb other than `challenger-timeout` (gate_verb). `lease-lapsed` waits
# because this controller's own poll reclaims an expired lease under a fresh
# token, which the retried verb then carries.
#   premise-false  the challenger filed: publish the frozen BLOCKED via finish
#   blind          the gate cannot look: retry the verb, alarm a human
#   wait           the gate's clock has not reached the deadline: retry
#   permanent      this run cannot be timed out: escalate, publish nothing
GATE_REFUSALS = {
    "disposition-filed": "premise-false",
    "run-root-unset": "blind",
    "run-root-unreadable": "blind",
    "lease-unavailable": "blind",
    "lease-lapsed": "wait",
    "deadline-not-passed": "wait",
    "no-deadline": "permanent",
}
POST_FINISH_SLOTS = ("freeze-close",)
# The posts that PUBLISH the verdict: chat and the PR's run record. Failing to
# publish is not a QA result, so neither one's failed_terminal, nor its age,
# ever turns a validated verdict BLOCKED (pre_finish); the failure is recorded
# on the verdict and alarmed, and the post is re-driven after finish
# (_republish), with up to PUBLICATION_REOFFERS fresh rounds of effect retries
# for PUBLICATION_REDRIVE_SECONDS. An open post is still waited on.
PUBLICATION_SLOTS = (("send", "verdict"), ("gh", "pr-comment"))
PUBLICATION_REOFFERS = 2
PUBLICATION_REDRIVE_SECONDS = 86400
# Journal kinds whose obligations must all be receipted before a GO finish.
PRE_FINISH_KINDS = ("send", "gh", "dispatch")
OWNER_STEP_SLA_SECONDS = 3600
# A full campaign's lanes step walks every lane in one owner step and takes
# hours. Its SLA stays under the gate's whole-run overrun alarm
# (SMOKE_GATE_ACTIVE_STALE_SECONDS, 4 h), which remains the backstop.
LANES_STEP_SLA_SECONDS = 10800
# A run that no one works on, and none of whose lanes has finished, ends this
# long after its lanes step began.
IDLE_LANES_SECONDS = 5400


def owner_step_sla(step):
    return LANES_STEP_SLA_SECONDS if step == "lanes" else OWNER_STEP_SLA_SECONDS


# A phase dispatch whose admission this controller still cannot confirm after
# this long is alarmed (controller_dispatch_unconfirmed). Replaying the same
# event is safe and stays the recovery, but it is silent: a controller replays its
# intake dispatch for hours when every `ncl` answer is misread, and
# nothing says so. Three fires at the controller's ~10-minute cadence.
DISPATCH_UNCONFIRMED_ALARM_SECONDS = 1800
# A send awaiting its delivery receipt, or a GitHub write awaiting its marker
# read-back, older than this raises controller_obligation_overdue (once). It
# never resends: a missing receipt is ambiguous and keeps its message id.
RECEIPT_SLA_SECONDS = 1800
CRITIC_WAIT_SECONDS = 1200
# The fresh critic's machine-readable output (new contract; its brief asks for
# {screens:[{screen, grade, reason, baseline?, existingIssue?}]}). Today its
# lines live only in run-record.md prose and the workgroup
# design-critic-log.ndjson.
CRITIC_ARTIFACT = "contact-sheet/critic.json"
# Open issues listed for title dedup; a listing that reaches it is incomplete
# and files nothing (EffectLayer._gh).
ISSUE_DEDUP_LIMIT = 5000
# Every gh call the effect layer makes, by subcommand; spawn() refuses any
# other. `api` is further held to the two read shapes EffectLayer issues
# (_gh_call_allowed): a write through `gh api` needs a method or field flag.
GH_SUBCOMMANDS = (("api",), ("issue", "list"), ("issue", "create"), ("issue", "comment"), ("label", "list"),
                  ("pr", "view"), ("pr", "comment"), ("pr", "close"))
POST_FINISH_SLA_SECONDS = 3600
CLOSED_DISPOSITION = re.compile(r"^(fixed-verified|not-blocking:.+|refuted:.+)$")
HOLD_DISPOSITIONS = ("resolved", "not-in-range", "carried")
HOLD_FILE_ENV = "SMOKE_GATE_HOLD_FILE"
HANDOFF_LEDGER_ENV = "SMOKE_GATE_HANDOFF_LEDGER"
SHA_RE = re.compile(r"^[0-9a-f]{40}$")
# First character alphanumeric: `.`, `..` and dot-files are never run ids, so a
# run id can never name a directory outside --out-dir or --run-root.
RUN_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$")
VERDICTS = {"GO", "NO_GO", "HUMAN_DECISION", "BLOCKED"}
PASS_STATUSES = {"pass"}
# Journal run ids for sends that belong to no campaign: gate alarms (one
# budget per UTC day) and cutover holds. Never a gate run id (those carry the
# deployment's run prefix), never stepped as a campaign.
PSEUDO_PREFIX = "ctl."
# Consecutive helper/GitHub failures of ONE attempt before it goes terminal.
# An effect spawn() never started for lack of fire time is not one of them.
MAX_EFFECT_FAILURES = 3
NO_FIRE_TIME = "no time left in this fire"


class NotStarted(str):
    """spawn()'s stderr when it refused to start the command. The TYPE is the
    signal: a child that ran and printed the same words is an ordinary str."""
# Wakes offered for one owner brief before the controller stops re-offering
# it (the owner acks with controller/brief-<step>.ack as its first act).
OWNER_WAKE_OFFERS = 3


class ControllerError(Exception):
    """Fail-closed hard error: no action this fire, non-zero exit, one alarm."""


class JournalError(ControllerError):
    """The journal is missing, unreadable, torn or unparsable: never 'empty'."""


# ---------------------------------------------------------------------------
# small helpers


def iso(t):
    return t.strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_iso(s):
    if not isinstance(s, str) or not s:
        return None
    try:
        return dt.datetime.fromisoformat(s.replace("Z", "+00:00")).astimezone(dt.timezone.utc)
    except ValueError:
        return None


def obligation_key(run_id, kind, slot):
    return hashlib.sha256("{}|{}|{}".format(run_id, kind, slot).encode()).hexdigest()


def send_id(key, attempt):
    return "{}#{}".format(key, attempt)


def is_alarm_send(run_id, slot):
    """An alarm post: a run's `alarm:*` slot, or any send of a pseudo-run
    (gate alarms, cutover holds). Alarms ride their own budget lane."""
    return str(slot).startswith("alarm:") or str(run_id).startswith(PSEUDO_PREFIX)


def gate_alarm_ids(wake, now):
    """(pseudo run, fingerprint, send slot) for one gate alarm wake. Shared by
    the controller and the live worker's queue drain, so "is this queued
    alarm journaled yet" asks the same question the controller answers. The
    day comes from when the wake was queued, not when it was drained."""
    day = (parse_iso(wake.get("queuedAt")) or now).strftime("%Y%m%d")
    fp = wake.get("fingerprint") or wake.get("runId") or hashlib.sha256(
        json.dumps({k: v for k, v in wake.items() if k not in ("schemaVersion", "queuedAt")},
                   sort_keys=True).encode()).hexdigest()[:16]
    fp = re.sub(r"[^A-Za-z0-9._:-]", "-", "{}:{}".format(wake.get("trigger"), fp))[:150]
    return PSEUDO_PREFIX + "gate." + day, fp, "gate:{}".format(fp)


def crash_point(point, kind="", slot=""):
    spec = os.environ.get("SMOKE_CONTROLLER_CRASH_AT", "")
    if not spec:
        return
    parts = spec.split(":", 2)
    if parts[0] != point:
        return
    if len(parts) > 1 and parts[1] and parts[1] != kind:
        return
    if len(parts) > 2 and parts[2] and parts[2] != slot:
        return
    sys.stdout.flush()
    os._exit(137)


def refusal_digest(doc):
    """A stable id for THE REFUSAL, from a published barrier report (or None).

    `invalid[]` AND `invalidReasons[]`, in the barrier's own order and never
    `missing[]`. Each half of that is deliberate:

    - `missing[]` is the owner's own progress -- markers it is in the middle of
      writing. Folding it in would wake the owner on every marker it banks,
      which trains it to ignore the wake that matters.
    - the reasons, not just the file names, because a repair commonly moves the
      refusal without moving the file: scope-dispositions.json can go
      from `dispositions[2]/[17]/[18]` to `[2]/[17]/[19]` between fires, one
      file throughout. Keying on `invalid[]` alone would call that unchanged and
      leave the owner working against a stale diagnosis.
    - the barrier's own order, not sorted: it is deterministic for a given tree
      (requiredLaneMarkers in contract order, then the journeys and visual
      checks in fixed sequence), so sorting would only hide a genuine change.

    "" means nothing is refused -- which is never a reason to wake anyone."""
    if not isinstance(doc, dict):
        return ""
    invalid = doc.get("invalid") or []
    reasons = doc.get("invalidReasons") or []
    if not invalid and not reasons:
        return ""
    return hashlib.sha256(json.dumps([invalid, reasons], sort_keys=False,
                                     separators=(",", ":")).encode("utf-8")).hexdigest()[:32]


def read_json_file(path):
    """(value, error). error is None only for a parsed document."""
    try:
        with open(path, "rb") as fh:
            return json.loads(fh.read().decode("utf-8")), None
    except FileNotFoundError:
        return None, "missing"
    except (OSError, ValueError, UnicodeDecodeError) as exc:
        return None, "unreadable: {}".format(exc)


def nonempty_file(path):
    try:
        return os.path.isfile(path) and not os.path.islink(path) and os.path.getsize(path) > 0
    except OSError:
        return False


def safe_run_relative(run_dir, rel):
    if not isinstance(rel, str) or not rel or rel.startswith("/") or "\n" in rel:
        return False
    parts = rel.split("/")
    if any(p in ("", ".", "..") for p in parts):
        return False
    full = os.path.join(run_dir, rel)
    try:
        real_root = os.path.realpath(run_dir)
        real = os.path.realpath(full)
    except OSError:
        return False
    return real.startswith(real_root + os.sep) and nonempty_file(full)


# ---------------------------------------------------------------------------
# contained writes


def _contained(fd, root):
    """The opened fd must resolve under root (Linux /proc; refused elsewhere)."""
    try:
        real = os.readlink("/proc/self/fd/{}".format(fd))
    except OSError as exc:
        raise ControllerError("cannot verify where a controller write resolves: {}".format(exc))
    real_root = os.path.realpath(root)
    if real != real_root and not real.startswith(real_root + os.sep):
        raise ControllerError("controller write resolved outside {}: {}".format(real_root, real))


_ROOT_IDENTITY = {}


def _open_root(root):
    """Open the containment root, pinned to ONE identity per process: the
    first open records (st_dev, st_ino) and every later open of the same path
    must match it. The root open cannot use O_NOFOLLOW (an install may
    legitimately reach the out-dir through a symlinked parent), so without
    this a root replaced between two calls would simply be followed to its new
    target and every containment check below it would pass against the WRONG
    directory (Codex PR #945 round 6). Returns an fd the caller owns."""
    fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
    try:
        st = os.fstat(fd)
        ident = (st.st_dev, st.st_ino)
        first = _ROOT_IDENTITY.setdefault(root, ident)
        if first != ident:
            raise ControllerError(
                "refusing controller root {}: it is no longer the directory first validated".format(root))
    except BaseException:
        os.close(fd)
        raise
    return fd


def open_contained(root, parts, flags, mode=0o644, make_dirs=False):
    """Open root/<parts...> without following a symlink at any component
    below root, and verify the result resolves under root. Returns an fd."""
    for part in parts:
        if not part or part in (".", "..") or "/" in part:
            raise ControllerError("refusing unsafe path component {!r}".format(part))
    dfd = _open_root(root)
    try:
        for part in parts[:-1]:
            if make_dirs:
                try:
                    os.mkdir(part, 0o755, dir_fd=dfd)
                except FileExistsError:
                    pass
            try:
                nxt = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=dfd)
            except OSError as exc:
                raise ControllerError("refusing controller path {}/{}: {}".format(root, part, exc))
            os.close(dfd)
            dfd = nxt
        try:
            fd = os.open(parts[-1], flags | os.O_NOFOLLOW, mode, dir_fd=dfd)
        except FileNotFoundError:
            raise
        except FileExistsError:
            raise
        except OSError as exc:
            raise ControllerError("refusing controller file {}/{}: {}".format(root, "/".join(parts), exc))
    finally:
        os.close(dfd)
    try:
        _contained(fd, root)
        # A hard link passes O_NOFOLLOW and resolves under root, yet writes an
        # inode shared with a file elsewhere: only a regular file with exactly
        # one link is ours to write.
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ControllerError("refusing controller file {}/{}: not a regular file".format(root, "/".join(parts)))
        if st.st_nlink != 1:
            raise ControllerError("refusing controller file {}/{}: {} hard links (must be 1)".format(
                root, "/".join(parts), st.st_nlink))
    except ControllerError:
        os.close(fd)
        raise
    return fd


def _open_dir_contained(root, parts, make_dirs):
    """fd of root/<parts...>, every component opened O_NOFOLLOW, verified under root."""
    for part in parts:
        if not part or part in (".", "..") or "/" in part:
            raise ControllerError("refusing unsafe path component {!r}".format(part))
    dfd = _open_root(root)
    try:
        for part in parts:
            if make_dirs:
                try:
                    os.mkdir(part, 0o755, dir_fd=dfd)
                except FileExistsError:
                    pass
            try:
                nxt = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=dfd)
            except OSError as exc:
                # The errno rides along: a caller has to tell "this directory
                # is not there" (ENOENT) from "I could not look" (EACCES,
                # ELOOP, ENOTDIR), and the message alone cannot (round 6).
                err = ControllerError("refusing controller path {}/{}: {}".format(root, part, exc))
                err.errno = exc.errno
                raise err
            os.close(dfd)
            dfd = nxt
        _contained(dfd, root)
    except BaseException:
        os.close(dfd)
        raise
    return dfd


def write_contained_atomic(root, parts, data):
    """Replace root/<parts...> atomically: a fresh O_EXCL|O_NOFOLLOW temp in the
    same verified directory, fsync, rename. A rename replaces a symlink or a
    hard link at the name rather than writing through it, so an existing
    link can never carry the write outside root (an O_TRUNC open would
    truncate the link target before any check could run)."""
    dfd = _open_dir_contained(root, parts[:-1], make_dirs=True)
    try:
        tmp = ".{}.{}.tmp".format(parts[-1], os.getpid())
        try:
            os.unlink(tmp, dir_fd=dfd)
        except FileNotFoundError:
            pass
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644, dir_fd=dfd)
        try:
            view = memoryview(data.encode("utf-8") if isinstance(data, str) else data)
            while view:
                view = view[os.write(fd, view):]
            os.fsync(fd)
        finally:
            os.close(fd)
        os.replace(tmp, parts[-1], src_dir_fd=dfd, dst_dir_fd=dfd)
        os.fsync(dfd)
    finally:
        os.close(dfd)
    return os.path.join(root, *parts)


def write_contained_once(root, parts, data):
    """Create root/<parts...> exactly once (O_EXCL); return (path, created).
    An existing file is kept -- it is the payload an earlier attempt already
    committed to, and a replay must send the same bytes."""
    path = os.path.join(root, *parts)
    dfd = _open_dir_contained(root, parts[:-1], make_dirs=True)
    try:
        # Written in full to a temp, then link()ed into place: link() fails
        # with EEXIST instead of replacing, so the name only ever holds a
        # complete payload and a crash mid-write leaves just a stray temp.
        tmp = ".{}.{}.tmp".format(parts[-1], os.getpid())
        try:
            os.unlink(tmp, dir_fd=dfd)
        except FileNotFoundError:
            pass
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644, dir_fd=dfd)
        try:
            view = memoryview(data.encode("utf-8") if isinstance(data, str) else data)
            while view:
                view = view[os.write(fd, view):]
            os.fsync(fd)
        finally:
            os.close(fd)
        try:
            os.link(tmp, parts[-1], src_dir_fd=dfd, dst_dir_fd=dfd, follow_symlinks=False)
            created = True
        except FileExistsError:
            created = False
        os.unlink(tmp, dir_fd=dfd)
        os.fsync(dfd)
    finally:
        os.close(dfd)
    if not created:
        # The existing entry must still be a regular single-link file under root.
        os.close(open_contained(root, parts, os.O_RDONLY))
    return path, created


def unlink_contained(root, parts):
    """Remove root/<parts...> through the same O_NOFOLLOW walk as the writes:
    the leaf is unlinked relative to a directory fd no symlinked component
    could have redirected, so a swapped directory cannot carry a delete
    outside root (Codex PR #945 round 5, finding 4). An absent leaf, or an
    absent/refused parent, is not an error -- there is nothing to remove."""
    try:
        dfd = _open_dir_contained(root, parts[:-1], make_dirs=False)
    except (OSError, ControllerError):
        return False
    try:
        os.unlink(parts[-1], dir_fd=dfd)
        return True
    except (FileNotFoundError, IsADirectoryError):
        return False
    finally:
        os.close(dfd)


def listdir_contained(root, parts):
    """Sorted names in root/<parts...>, listed through the O_NOFOLLOW walk.
    ONLY a genuine ENOENT is []; every other errno RAISES -- a symlinked
    component (ELOOP), a permission refusal anywhere in the ancestry
    (EACCES), a non-directory (ENOTDIR). Reading "empty" off a directory
    nobody could look into is how live state silently disappears: this lists
    the gate's alarm queue (round 5 finding 3; round 6 corrected the test for
    absence, which `os.path.lexists` also fails on an unreadable ancestor,
    reporting "not there" for "could not look")."""
    try:
        dfd = _open_dir_contained(root, parts, make_dirs=False)
    except ControllerError as exc:
        if getattr(exc, "errno", None) == errno.ENOENT:
            return []
        raise
    try:
        return sorted(os.listdir(dfd))
    finally:
        os.close(dfd)


# ---------------------------------------------------------------------------
# journal


class Journal:
    def __init__(self, out_dir, mode=None):
        self.mode = mode
        self.dir = out_dir
        self.path = os.path.join(out_dir, "journal.ndjson")
        self.lock_path = os.path.join(out_dir, "control.lock")
        self.records = []
        self._obs = {}
        self._lock_fd = None

    def lock(self, timeout=30.0):
        os.makedirs(self.dir, exist_ok=True)
        self._lock_fd = open_contained(self.dir, ["control.lock"], os.O_RDWR | os.O_CREAT)
        deadline = time.monotonic() + timeout
        while True:
            try:
                fcntl.flock(self._lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return True
            except OSError as exc:
                if exc.errno not in (errno.EAGAIN, errno.EACCES):
                    raise
                if time.monotonic() >= deadline:
                    return False
                time.sleep(0.2)

    def unlock(self):
        # flock is held per open file description: a caller that runs main()
        # twice in one process (the replay) would otherwise block on itself.
        if self._lock_fd is not None:
            os.close(self._lock_fd)
            self._lock_fd = None

    def load(self):
        try:
            fd = open_contained(self.dir, ["journal.ndjson"], os.O_RDONLY)
            with os.fdopen(fd, "rb") as fh:
                raw = fh.read()
        except ControllerError as exc:
            raise JournalError("journal at {} refused: {}".format(self.path, exc))
        except FileNotFoundError:
            raise JournalError("journal missing at {} -- refusing to treat it as empty (run `init` once to create it)".format(self.path))
        except OSError as exc:
            raise JournalError("journal unreadable at {}: {}".format(self.path, exc))
        if raw and not raw.endswith(b"\n"):
            raise JournalError("journal {} ends in a torn (unterminated) record -- refusing to act".format(self.path))
        if self.mode:
            # The mode a journal was created in (journal.mode, written by
            # init). An empty journal has no records to carry it. A journal
            # with no sidecar predates it, and every such journal was shadow.
            born = self._born_mode()
            if born != self.mode:
                raise JournalError("journal {} was created in {} mode; refusing to run it in {} mode".format(
                    self.path, born, self.mode))
        records = []
        for n, line in enumerate(raw.split(b"\n"), 1):
            if not line.strip():
                continue
            try:
                rec = json.loads(line.decode("utf-8"))
            except (ValueError, UnicodeDecodeError) as exc:
                raise JournalError("journal {} line {} is unparsable: {}".format(self.path, n, exc))
            if (not isinstance(rec, dict) or rec.get("v") != JOURNAL_VERSION or rec.get("state") not in STATES
                    or not isinstance(rec.get("key"), str) or not isinstance(rec.get("runId"), str)):
                raise JournalError("journal {} line {} is not a valid v{} record".format(self.path, n, JOURNAL_VERSION))
            if self.mode and rec.get("mode") not in (None, self.mode):
                # A shadow journal records assumed outcomes (shadowAssumed): read
                # by live, they would read as effects that already happened.
                raise JournalError("journal {} line {} was written in {} mode; refusing to run it in {} mode".format(
                    self.path, n, rec.get("mode"), self.mode))
            records.append(rec)
        self.records = []
        self._obs = {}
        for rec in records:
            self._fold(rec)

    def _born_mode(self):
        try:
            fd = open_contained(self.dir, ["journal.mode"], os.O_RDONLY)
            with os.fdopen(fd, "rb") as fh:
                return fh.read(64).decode("utf-8", "replace").strip()
        except FileNotFoundError:
            return "shadow"
        except (OSError, ControllerError) as exc:
            raise JournalError("journal mode file under {} refused: {}".format(self.dir, exc))

    def init(self):
        os.makedirs(self.dir, exist_ok=True)
        if os.path.lexists(self.path):
            # Checked before the mode file is touched, so an init against an
            # existing journal can never relabel it (init holds control.lock).
            raise JournalError("journal already exists at {} -- init never truncates".format(self.path))
        if self.mode:
            # Before the journal: a crash between the two leaves no journal,
            # and the next init rewrites the same mode.
            write_contained_atomic(self.dir, ["journal.mode"], self.mode + "\n")
        try:
            fd = open_contained(self.dir, ["journal.ndjson"], os.O_WRONLY | os.O_CREAT | os.O_EXCL)
        except FileExistsError:
            raise JournalError("journal already exists at {} -- init never truncates".format(self.path))
        os.fsync(fd)
        os.close(fd)
        self._fsync_dir()

    def _fsync_dir(self):
        dfd = os.open(self.dir, os.O_RDONLY)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)

    def append(self, rec):
        rec = dict(rec)
        rec["v"] = JOURNAL_VERSION
        line = (json.dumps(rec, sort_keys=True, separators=(",", ":")) + "\n").encode("utf-8")
        fd = open_contained(self.dir, ["journal.ndjson"], os.O_WRONLY | os.O_APPEND)
        try:
            os.write(fd, line)
            os.fsync(fd)
        finally:
            os.close(fd)
        self._fold(rec)
        return rec

    # folded view -----------------------------------------------------------

    def _fold(self, rec):
        self.records.append(rec)
        ob = self._obs.setdefault(rec["key"], {
            "key": rec["key"], "runId": rec["runId"], "kind": rec.get("kind"), "slot": rec.get("slot"),
            "state": None, "attempt": 0, "history": [], "detail": {},
        })
        ob["history"].append(rec)
        ob["state"] = rec["state"]
        if rec.get("attempt"):
            ob["attempt"] = max(ob["attempt"], int(rec["attempt"]))
        if isinstance(rec.get("detail"), dict):
            ob["detail"].update(rec["detail"])

    def obligations(self):
        """key -> folded obligation (latest state, max attempt, merged detail)."""
        return self._obs

    def runs(self):
        return sorted({ob["runId"] for ob in self._obs.values()})


# ---------------------------------------------------------------------------
# effect layer -- the single choke point for external effects


def spawn(argv, timeout, allowed, env=None):
    """THE subprocess call site. (rc, stdout, stderr); rc None = not run or
    timed out. argv must start with one of the `allowed` prefixes. The child
    gets its own process group and the whole group is killed on timeout, so
    a grandchild holding the pipes open cannot outlive the budget."""
    argv = [str(a) for a in argv]
    if not any(tuple(argv[:len(p)]) == tuple(p) for p in allowed):
        raise ControllerError("refusing to run non-allowlisted command: {}".format(argv[:2]))
    if timeout < 1:
        return None, "", NotStarted(NO_FIRE_TIME)
    try:
        proc = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                text=True, env=env, start_new_session=True)
    except OSError as exc:
        return None, "", str(exc)
    try:
        out, err = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except OSError:
            pass
        proc.communicate()
        return None, "", "timed out after {:.0f}s".format(timeout)
    return proc.returncode, out, err


def last_json_line(text):
    """The JSON object a child printed last, or None.

    Two shapes reach here. The gate and this controller print ONE object per
    line, after any number of progress lines. The in-container `ncl --json`
    PRETTY-PRINTS its one response across many lines
    (container/agent-runner/src/cli/ncl.ts:286, `JSON.stringify(resp, null,
    2)`), and a line scan alone reads that as a bare `{` and answers None: every
    phase-dispatch admission then looks unknown, and the intake dispatch
    replays for hours with no alarm. So: the whole output first, then
    the last top-level object -- an unindented `{` line through the end --
    then the old last-line rule."""
    text = (text or "").strip()
    try:
        doc = json.loads(text)
    except ValueError:
        pass
    else:
        return doc if isinstance(doc, dict) else None
    lines = text.splitlines()
    for i in range(len(lines) - 1, -1, -1):
        if lines[i].rstrip() == "{":
            try:
                doc = json.loads("\n".join(lines[i:]))
            except ValueError:
                continue
            return doc if isinstance(doc, dict) else None
    for line in reversed(lines):
        line = line.strip()
        if line.startswith("{"):
            try:
                doc = json.loads(line)
            except ValueError:
                return None
            return doc if isinstance(doc, dict) else None
    return None


def run_read_only(argv, timeout=60):
    rc, out, err = spawn(argv, timeout, READ_ONLY_COMMANDS)
    if rc is None:
        return None, err
    doc = last_json_line(out)
    if doc is None:
        return None, "unparsable output (rc={})".format(rc)
    return doc, None


# Chat language for the machine verdicts (SKILL.md s8): a human never reads a
# bare token.
DATA_DATE_MAX = 200
VERDICT_CHAT = {
    "GO": "Safe to ship",
    "NO_GO": "Do not ship this build",
    "HUMAN_DECISION": "Needs a human call (holds promotion until answered)",
    "BLOCKED": "Could not test honestly",
}
GATE_ALARM_TEXT = {
    "gate_misconfigured": "The PR smoke watcher is blocked: the gate is misconfigured (missing: {missing}).",
    "gate_fetch_failed": "The PR smoke watcher is blocked: listing PRs on GitHub failed {consecutiveFailures} times in a row.",
    "pr_migrations_refused": ("PR #{pr} changes backend migrations, so its preview can never be booted safely "
                              "against the shared dev database. No campaign."),
    "pr_warmup_stuck": ("PR #{pr}'s backend preview is live but /healthz has not turned healthy in time. "
                        "No campaign yet; the watcher settles it once the preview is ready."),
    "pr_run_stalled": ("The smoke campaign {runId} on PR #{pr} stopped stamping progress. Resume or abandon it: "
                       "that is a human call."),
    "pr_run_overrun": ("The smoke campaign {runId} on PR #{pr} has held its slot for {ageHours} hours, past its time "
                       "limit, and is still stamping progress. Check whether it is stuck before it blocks the next PR."),
    "pr_preflight_failed": "PR #{pr}'s preflight check failed ({reason}); no campaign.",
    "pr_walk_close_failed": ("Walk preview PR #{pr} has been open past its limit and closing it failed, so its "
                             "preview keeps billing. Close it by hand (`smoke-freeze-pr.sh close-walk {pr}`) and "
                             "fix what refused the close."),
    "coordinator_lease_unavailable": "The PR smoke watcher could not take the coordinator lease.",
    # The claim renewer's liveness (#1031; smoke-controller-live-worker.py,
    # renewer_gate). One per case, because each needs a different fix. All four
    # stop NEW campaigns from being claimed and leave claimed ones running.
    "controller_renewer_absent": (
        "The smoke claim renewer has never run here ({reason}). Its series (`smoke-controller-renew`) is missing, was "
        "never created, runs a pinned copy older than the heartbeat (anything but /app/skills/smoke-test/scripts/), "
        "or every tick fails before it can record itself. Check `ncl tasks list`. No new campaign is claimed till it ticks."),
    "controller_renewer_stale": (
        "The smoke claim renewer stopped ticking: {reason}. Its series (`smoke-controller-renew`) was paused or "
        "removed, or its ticks die before they finish. Check `ncl tasks list`. No new smoke campaign is claimed "
        "until it ticks again."),
    "controller_renewer_failing": (
        "The smoke claim renewer is ticking but renewing nothing: {reason}. Its series exists; its configuration "
        "or the controller journal it reads is the fault. No new smoke campaign is claimed until a tick succeeds."),
    "controller_renewer_unreadable": (
        "The smoke controller cannot read the claim renewer's heartbeat ({reason}). That is a mount or permission "
        "fault on the controller's out dir, NOT proof the renewer stopped. No new smoke campaign is claimed until "
        "it can be read."),
}
ALARM_WORDS = {
    "controller_send_failed": "a chat post could not be delivered after its retries",
    "controller_publication_failed": ("a verdict post (chat or the PR run record) could not be published; the QA "
                                      "verdict stands and finishes unchanged, and the post is retried after finish"),
    "controller_publication_superseded": ("a verdict post went out (or may have) carrying a verdict this run no "
                                          "longer finishes with; it is not re-sent -- the verdict the run finishes "
                                          "with is the one named here"),
    "controller_send_budget": "the controller's chat budget for this run is spent",
    "controller_dispatch_ambiguous": "a judgment task may or may not have started; it is held for a human",
    "controller_dispatch_unconfirmed": ("an owner phase dispatch could not be confirmed as admitted; the controller "
                                        "keeps replaying the same event, so check `ncl tasks dispatch` from the "
                                        "controller's container"),
    "controller_obligation_overdue": "a step is past its deadline",
    "controller_verdict_superseded": "a GO no longer holds, so the run finishes BLOCKED",
    "controller_gh_failed": "a GitHub write failed",
    "controller_finding_unrouted": ("a confirmed finding names no tracker and has no issue file, so it is held "
                                    "unfiled and the verdict waits; set `existingIssue` on it in synthesis.json or "
                                    "write its issue file, and the next fire files it"),
    "controller_gate_refused": "the gate refused a terminal verb",
    "controller_gate_blind": ("the gate cannot read its run root or its lease directory, so it cannot act on "
                              "this run; fix the mount"),
    "controller_run_blind": ("the controller cannot see this run's directory, so it judges nothing until it can; "
                             "check the mount and --run-root"),
    "controller_no_authority": "this run's claim token is not held by the controller",
    "controller_dispatch_failed": "a judgment task could not be created",
    "controller_foreign_finish": "someone other than the controller finished this run",
    "controller_cutover_legacy_run": "a run claimed before the cutover surfaced; it stays with the legacy coordinator",
    "controller_run_released": "this run lost its gate slot without a verdict; its open steps were abandoned",
    "controller_step_failed": "a step for this run ended in a way the controller does not know how to act on",
    "controller_finish_unconfirmed": "verdict.json exists but the gate's completed state does not confirm the finish",
    "controller_hold_kept": ("this run finished GO, but the gate kept another run's develop hold that the "
                             "synthesis never disposed of; promotion stays held until a human answers it"),
}
ONESHOT_TEXT = {
    "critic": (
        "Fresh design check for smoke run {runId} (PR #{pr}, build {sha12}). Dispatch a fresh provider-native "
        "`qa-design-critic` at its installed model/effort in the foreground with the graded "
        "viewport PNGs in {run}/contact-sheet/, the {run}/contact-sheet/design-system/ folder and, for each tile "
        "manifest.json marks `changed`, its *-base.png and *-diff.png, asking what the change broke. Never grade "
        "*-full.png; an `unsettled` tile is not BROKEN evidence on its own. Then write its lines to "
        "{run}/contact-sheet/critic.json as {{\"screens\":[{{\"screen\":...,\"grade\":...,\"reason\":...}}],"
        "\"notes\":[...]}} and append each to {critic_log} as "
        "{{runId, screen, grade, reason, ts}}. When a screen's reason says its defect looks the same in the "
        "baseline, add \"baseline\":\"same\" to that screen, and when an issue still open in {repo} already "
        "tracks that defect on that screen, add its number as \"existingIssue\". Write "
        "{run}/controller/dispatch-critic.started first. Never post, finish, file issues or touch any other run "
        "file."),
    "adjudicator": (
        "Fresh dispute adjudication for smoke run {runId} (PR #{pr}, build {sha12}). Dispatch a fresh "
        "provider-native `qa-adjudicator` at its installed model/effort in the foreground on the "
        "disputed findings named in {run}/controller/adjudication-request.md, with only the evidence that file "
        "names. Write its ruling to {run}/controller/adjudication.json. Write "
        "{run}/controller/dispatch-adjudicator.started first. Never post, finish or file."),
}
ONESHOT_ARTIFACTS = {"critic": "contact-sheet/critic.json", "adjudicator": "controller/adjudication.json"}
# The owner steps a phase barrier gates. Their briefs carry a pointer to the
# barrier's published answer (_brief_notes); the others have no barrier to cite.
BARRIER_STEPS = ("lanes", "synthesis")

OWNER_BRIEF = {
    "intake": (
        "Intake for this run, as the retained technical owner (pr-campaign skill flow, steps 1-2). The gate "
        "already claimed the slot: its wake is {run}/controller/wake.json -- treat every field as frozen input "
        "and use its coordinatorOwnerToken as SMOKE_GATE_OWNER for every smoke-run-scaffold.sh writer. Pin the "
        "journeys, disposition every unmappedPaths entry, run the source search and freeze intake. When a "
        "frontend preview exists, build the contact sheet (shots, capture, design-system fetch) -- but do NOT "
        "dispatch the design critic: the controller does. Write {run}/controller/root-summary.md: one or two "
        "plain sentences saying what the build changes and what will be tested (no machine tokens). Write "
        "completion-contract.json LAST, with the scaffold `contract` command: it is the signal that intake is "
        "done, and the controller posts the root as soon as it exists."),
    "lanes": (
        "Lanes. STEP 1, BEFORE ANY LANE IS DISPATCHED: freeze the deployed PR preview pair with "
        "`smoke-pair-identity.sh start` (the pair-identity note above gives this run's exact command). This is "
        "not one item among several: a freeze made after any lane marker exists is recorded as LATE, and every "
        "lane already run must then be redispatched and run again before it counts. STEP 2, the lanes: the "
        "same retained qa-smoke-worker executes this side's declared lanes and writes markers only after "
        "evidence is durable; it does not spawn lane workers. Every lane records a pair-identity `check` at its "
        "start and end: the controller cannot publish GO without a clean record in "
        "{run}/coordinator/identity-checks.ndjson. A check that reports drift or source-mismatch is genuine: "
        "re-freeze once with `refreeze` and redispatch, or conclude BLOCKED -- never run `start` again. The "
        "outer coordinator awaits that owner. If the work cannot finish in one turn, checkpoint and call "
        "continue_work before yielding; this does not prove same-child continuity after replacement. Recheck "
        "sourceSha against the PR head before each lane; if it moved, stop and write the lane markers as void "
        "(BLOCKED_BUILD_IDENTITY)."),
    "preliminary": (
        "Preliminary: write {run}/coordinator/preliminary.md from the lane evidence, before reading anything under "
        "{run}/challenger/."),
    "synthesis": (
        "Synthesis: record a final pair-identity `check` (labelled `synthesis`, with the frozen ids the "
        "pair-identity note above names), run the synthesis barrier, then write {run}/coordinator/synthesis.md "
        "and {run}/synthesis.json "
        "(the skill's machine-readable verdict file: your verdict, the frozen sourceSha, laneGenerations from the "
        "contract, `dataDate`: one line saying how recent the data behind the tested screens is, per the deployment's "
        "standing instructions, or that the run read no data, and a disposition for every confirmed finding, every "
        "lane without a passing marker, every lane the challenger did not mark `supported` in its `lanes` rows and "
        "every challenger dissent id -- leave one open rather than change the verdict to fit). Write {run}/run-record.md "
        "(the run record the controller posts as the PR comment: lane detail, design check, recovery history). Write "
        "{run}/controller/verdict-bullets.md: at most three plain-language bullets for the verdict post (what "
        "blocks or was proven; what was not challenged or not demonstrable; the next owner). Every confirmed "
        "finding an existing issue already tracks (open or closed) carries \"existingIssue\": <issue number> on its "
        "synthesis.json entry, and gets no issue file: naming the tracker only in prose does not route it, and the "
        "controller comments on that issue instead of filing a new one. For each other confirmed finding write "
        "{run}/controller/issues/<findingId>.json: {{\"title\":...,\"body\":...,\"labels\":[...]}}; "
        "labels are the repo's own names, severity as `severity:p<n>` (never a bare `P<n>`). A confirmed finding "
        "with neither is refused in the barrier's `invalid[]` and this step is offered again. "
        "The controller files them, posts the verdict, comments on the PR and runs `finish`. To ask for a fresh "
        "adjudicator instead, write {run}/controller/adjudication-request.md (the disputed findings and their "
        "evidence), no synthesis.json, and stop: you are woken again as `adjudicated`."),
    "adjudicated": (
        "Adjudicated: the fresh adjudicator's ruling is in {run}/controller/adjudication.json. Apply it and finish "
        "the synthesis exactly as the `synthesis` step describes (synthesis.md, synthesis.json, run-record.md, "
        "verdict-bullets.md, and for every confirmed finding either \"existingIssue\" on its synthesis.json entry "
        "or an issue file)."),
}


def data_date_line(synthesis):
    stamp = synthesis.get("dataDate") if isinstance(synthesis, dict) else None
    stamp = " ".join(stamp.split()) if isinstance(stamp, str) else ""
    if len(stamp) > DATA_DATE_MAX:
        stamp = stamp[:DATA_DATE_MAX].rsplit(" ", 1)[0][:DATA_DATE_MAX - 1] + "…"
    return "- Data: {}".format(stamp or "date not recorded")


class EffectLayer:
    """The single choke point for external effects.

    shadow: perform() records the would-be effect and returns shadow_refused;
    nothing runs. live: perform() runs the effect and returns its outcome:
      send        enqueued | replay | budget | failed | unknown | deferred
      gh          done | failed | unknown | deferred
      gate        ok | refused | unknown
      ncl_create  created(taskId) | failed | unknown | deferred
      owner_wake  brief_written | failed
    `unknown` means the outcome could not be established (timeout, 5xx, a
    crash of the helper): the obligation stays open and the next fire
    reconciles it -- never a blind retry. `deferred` means the write was
    never started because the fire had no time left: nothing was attempted.
    """

    LIVE_REQUIRED = ("repo", "send_to", "gate_cmd", "enqueue_cmd", "gh_cmd", "ncl_cmd")

    def __init__(self, mode, cfg=None):
        if mode not in ("shadow", "live"):
            raise ControllerError("mode {!r} is not an effect mode (shadow|live)".format(mode))
        self.mode = mode
        self.cfg = dict(cfg or {})
        self.performed = []
        self.ctl = None
        self._repo_labels = {}  # repo -> label names, read once per fire
        self._open_issue_lists = {}  # repo -> open issues for title dedup, listed once per fire
        if mode == "live":
            missing = [k for k in self.LIVE_REQUIRED if not self.cfg.get(k)]
            if missing:
                raise ControllerError("live mode needs {}".format(", ".join("--" + k.replace("_", "-") for k in missing)))
            self.gate = ["bash", self.cfg["gate_cmd"]]
            self.gh = shlex.split(self.cfg["gh_cmd"])
            self.ncl = shlex.split(self.cfg["ncl_cmd"])
            self.enqueue = shlex.split(self.cfg["enqueue_cmd"])
            self.allowed = [tuple(self.gate)] + [tuple(self.gh) + sub for sub in GH_SUBCOMMANDS] + \
                [tuple(self.ncl), tuple(self.enqueue)]

    def bind(self, ctl):
        self.ctl = ctl

    def perform(self, effect):
        self.performed.append(effect)
        if self.mode != "live":
            # The would-be effect is recorded, never run. No subprocess, no
            # socket, no file outside --out-dir is touched on this path.
            return {"outcome": "shadow_refused"}
        handler = {"send": self._send, "gh": self._gh, "gate": self._gate, "ncl_create": self._dispatch,
                   "owner_wake": self._owner_wake, "barrier_report": self._barrier_report}.get(effect.get("type"))
        if handler is None:
            raise ControllerError("unknown effect type {!r}".format(effect.get("type")))
        try:
            return handler(effect)
        except ControllerError as exc:
            return {"outcome": "failed", "error": str(exc)[:300]}
        except (OSError, ValueError, KeyError, TypeError) as exc:
            return {"outcome": "unknown", "error": "{}: {}".format(type(exc).__name__, exc)[:300]}

    def keepalive(self, run_id, token):
        """Live: stamp gate `progress` so the claim stays live (a run goes
        reclaimable PROGRESS_STALE_SECONDS after its last stamp,
        smoke-pr-gate.sh:1464-1478). Not an obligation and never counted as an
        effect: shadow is a no-op."""
        if self.mode != "live":
            return None
        rc, out, err = self._run(self.gate + ["progress", run_id, token], 20)
        doc = last_json_line(out) if rc is not None else None
        if doc and doc.get("ok") is True:
            return {"ok": True}
        return {"ok": False, "error": (doc or {}).get("error") or err or "rc={}".format(rc)}

    def challenger_start(self, run_id, token, delivered_at=None, root=False):
        """Live: move the run's deadline (smoke-pr-gate.sh challenger-start).
        For the `root` post, to the checks' overall limit. For the `evidence`
        post it ARMS the challenger's window just before an attempt goes out,
        so the post names the deadline the challenger has; with `delivered_at`
        it CONFIRMS the start at that post's delivery time, after which the
        gate never moves it again. Not an obligation: a repeat is answered from
        the gate's state, and any failure leaves the deadline in force. Shadow
        is a no-op."""
        if self.mode != "live" or not token:
            return None
        argv = self.gate + ["challenger-start", run_id, token] + (["--root"] if root else [])
        if delivered_at:
            argv += ["--delivered", delivered_at]
        rc, out, err = self._run(argv, 20)
        doc = last_json_line(out) if rc is not None else None
        if doc and doc.get("ok") is True and doc.get("challengerDeadline"):
            final = doc.get("confirmed") is True or doc.get("alreadyStarted") is True
            return {"ok": True, "deadline": doc["challengerDeadline"], "startedAt": doc.get("challengerStartedAt"),
                    "started": doc.get("started") is True,
                    "provisional": None if final else doc.get("provisionalDeadline")}
        # No answer at all is retryable: a call that timed out after its write
        # is answered on retry with the deadline it set.
        return {"ok": False, "refusal": (doc or {}).get("refusal"),
                "retryable": doc is None or doc.get("retryable") is True,
                "error": (doc or {}).get("error") or err or "rc={}".format(rc)}

    # -- plumbing -------------------------------------------------------------

    def _left(self):
        deadline = self.cfg.get("deadline")
        return (deadline - time.time() - 2) if deadline else 60

    def _run(self, argv, timeout):
        env = None
        if tuple(argv[:len(self.gate)]) == tuple(self.gate):
            # Every gate verb the controller runs is the controller's: the
            # gate refuses progress/finish/challenger-timeout on a run whose
            # recorded claimant differs (smoke-pr-gate.sh claimant_guard).
            env = dict(os.environ, SMOKE_GATE_CLAIMANT="controller")
        if tuple(argv[:len(self.gh)]) == tuple(self.gh) and not self._gh_call_allowed(argv[len(self.gh):]):
            raise ControllerError("refusing gh call outside the controller's read/write set: {}".format(
                argv[len(self.gh):len(self.gh) + 3]))
        return spawn(argv, min(timeout, self._left()), self.allowed, env=env)

    @staticmethod
    def _not_started(result):
        """True when spawn() refused to start the call: the fire's time is
        spent, so it neither ran nor can have landed."""
        return result[0] is None and isinstance(result[2], NotStarted)

    @staticmethod
    def _read_failed(err):
        """A GitHub read (or a write that never started) that settled nothing:
        deferred only on spawn()'s own non-start signal, else unknown."""
        return {"outcome": "deferred" if isinstance(err, NotStarted) else "unknown", "error": str(err)}

    @staticmethod
    def _gh_call_allowed(rest):
        if rest[:1] == ["api"]:
            return len(rest) >= 2 and not str(rest[1]).startswith("-") and rest[2:] in ([], ["--paginate", "--jq", ".[]"])
        return tuple(rest[:2]) in GH_SUBCOMMANDS

    def _claim(self, run_id):
        ob = self.ctl.obligations().get(obligation_key(run_id, "run", "claim")) or {}
        detail = ob.get("detail") or {}
        claim = self.ctl.gate.active_claims().get(run_id) or {}
        pr = detail.get("pr") or claim.get("pr") or self.ctl.gate.pr_for_run(run_id)
        sha = claim.get("sha") or detail.get("sha") or ""
        return {"pr": pr, "sha": sha, "token": detail.get("ownerToken"), "deadline": claim.get("deadline"),
                "startedAt": claim.get("startedAt"), "wake": detail.get("wake")}

    def _run_dir(self, run_id):
        return os.path.join(self.ctl.args.run_root, run_id)

    def _read_text(self, path, limit=60000):
        try:
            if not nonempty_file(path):
                return None
            with open(path, "rb") as fh:
                return fh.read(limit).decode("utf-8", "replace").strip()
        except OSError:
            return None

    def _payload_dir(self, run_id):
        return ["payloads", run_id]

    # -- send -------------------------------------------------------------------

    def _render(self, effect):
        """(text, files). Deterministic from the run's artifacts; rendered once
        per attempt id and persisted, so a replay re-sends identical bytes."""
        run_id, slot = effect["runId"], effect["slot"]
        hint = effect.get("hint") or {}
        if run_id.startswith(PSEUDO_PREFIX) and hint.get("gateAlarm") is not None:
            data = hint.get("gateAlarm") or {}
            tmpl = GATE_ALARM_TEXT.get(data.get("trigger"))
            fields = {k: data.get(k) for k in ("missing", "consecutiveFailures", "pr", "runId", "reason")}
            age = data.get("activeAgeSeconds")
            if isinstance(age, (int, float)) and not isinstance(age, bool):
                fields["ageHours"] = "{:.1f}".format(age / 3600)
            try:
                text = tmpl.format(**fields) if tmpl else None
            except (KeyError, IndexError):
                text = None
            if not text:
                text = "The PR smoke gate raised {}: {}".format(data.get("trigger"), json.dumps(data, sort_keys=True)[:600])
            return text, []
        if run_id.startswith(PSEUDO_PREFIX):
            trig = hint.get("trigger") or "alarm"
            detail = hint.get("detail")
            return "**Smoke controller alarm — {}**\n{}".format(
                ALARM_WORDS.get(trig, trig), json.dumps(detail, sort_keys=True)[:600] if detail else ""), []
        c = self._claim(run_id)
        run = self._run_dir(run_id)
        pr_line = "PR #{} (https://github.com/{}/pull/{})".format(c["pr"], self.cfg["repo"], c["pr"])
        tail = "Run `{}` · build `{}`".format(run_id, (c["sha"] or "")[:12])
        if slot == "root":
            summary = self._read_text(os.path.join(run, "controller", "root-summary.md"), 1500) or \
                "What changed and what will be tested is in the run record."
            lines = []
            critic, err = read_json_file(os.path.join(run, CRITIC_ARTIFACT))
            if not err and isinstance(critic, dict):
                open_issues = None
                if any(known_design_issue(x, self.cfg["repo"]) for x in critic.get("screens") or []):
                    open_issues, _ = self._open_issues(self.cfg["repo"])
                lines = design_check_lines(critic, open_issues, self.cfg["repo"])
            design = "\n".join(lines) if lines else "- not in by the root post; see the run record"
            text = ("**Smoke campaign started — {}**\n{}\n{} please start your own checks now and save what you find in "
                    "`challenger/own-findings.json` before you open any recorded evidence. You are called here when the "
                    "last check is in; file then, not before. The frozen build identity and both preview hosts are in "
                    "the run record.\nDesign check:\n{}\n{}").format(
                pr_line, summary, self.cfg.get("challenger_mention") or "Challenger:", design, tail)
            return text, []
        if slot == "evidence":
            # A length, not a time: the window runs from the delivery, which is
            # not known yet.
            start, end = parse_iso(c["startedAt"]), parse_iso(c["deadline"])
            window = "within {} minutes of this message's delivery".format(
                round((end - start).total_seconds() / 60)) if start and end else "as soon as you can"
            view = RunView(self.ctl.args.run_root, run_id)
            text = ("{} all {} checks of this run are in. Please review their recorded evidence and file {}, before you "
                    "read the preliminary: `challenger/disposition.md`, and `challenger/challenge.complete.json` with this "
                    "run's `runId` and `sourceSha` and one row per check, `supported`, `disputed` or `unproven`. File what "
                    "you have by then; a check you didn't get to is `unproven`, and what comes later doesn't count.\n{}"
                    ).format(self.cfg.get("challenger_mention") or "Challenger:", len(view.markers()), window, tail)
            return text, []
        if slot == "root-sheet":
            return "", [os.path.join(run, "contact-sheet", "sheet.png")]
        if slot == "verdict":
            verdict = hint.get("verdict")
            failed = hint.get("failedChecks") or []
            bullets = []
            syn, _ = read_json_file(os.path.join(run, "synthesis.json"))
            if isinstance(syn, dict) and syn.get("verdict") == verdict:
                owned = self._read_text(os.path.join(run, "controller", "verdict-bullets.md"), 3000) or ""
                bullets = [ln.strip() for ln in owned.splitlines() if ln.strip()][:3]
            if failed:
                bullets = ["- Not cleared: {}".format("; ".join(str(f) for f in failed[:2]))] + bullets[:2]
            bullets = [b if b.startswith(("-", "*", "•")) else "- " + b for b in bullets]
            text = "**{} — {}**\n{}\n{}\n- Full run record: the run-record comment on {}\n{}".format(
                pr_line, VERDICT_CHAT.get(verdict, verdict), "\n".join(bullets), data_date_line(syn), pr_line,
                tail).replace("\n\n", "\n")
            return text, []
        if slot.startswith("alarm:"):
            trig = hint.get("trigger") or "alarm"
            detail = hint.get("detail")
            text = "**Smoke controller alarm — {}** ({})\n{}\n{}".format(
                ALARM_WORDS.get(trig, trig), pr_line, json.dumps(detail, sort_keys=True)[:600] if detail else "",
                tail).replace("\n\n", "\n")
            return text, []
        raise ControllerError("no renderer for send slot {!r}".format(slot))

    def _send(self, effect):
        run_id, mid = effect["runId"], effect["messageId"]
        # A re-pointed post renders afresh; the helper still refuses the new
        # bytes under an id it already holds (`mismatch`).
        name = mid.replace("#", "-") + ("-r{}".format(effect["retarget"]) if effect.get("retarget") else "")
        root = self.ctl.journal.dir
        doc_parts = self._payload_dir(run_id) + [name + ".json"]
        doc_path = os.path.join(root, *doc_parts)
        existing, err = read_json_file(doc_path)
        if err == "missing":
            text, files = self._render(effect)
            write_contained_once(root, doc_parts, json.dumps({"text": text, "files": files}, sort_keys=True))
            existing, err = read_json_file(doc_path)
        if err or not isinstance(existing, dict):
            raise ControllerError("send payload {} unreadable: {}".format(doc_path, err))
        text_path, _ = write_contained_once(root, self._payload_dir(run_id) + [name + ".txt"], existing.get("text") or "")
        argv = self.enqueue + ["--id", mid, "--to", self.cfg["send_to"], "--text-file", text_path,
                               "--thread-key", effect["threadKey"], "--run-id", effect.get("budgetRun") or run_id,
                               "--fire", self.ctl.fire]
        if effect.get("fingerprint"):
            argv += ["--fingerprint", effect["fingerprint"]]
        for f in existing.get("files") or []:
            argv += ["--file", f]
        if self.cfg.get("outbox_root"):
            argv += ["--outbox-root", self.cfg["outbox_root"]]
        rc, out, errtext = self._run(argv, 30)
        if self._not_started((rc, out, errtext)):
            return {"outcome": "deferred", "error": str(errtext)}
        doc = last_json_line(out) if rc is not None else None
        if not doc:
            return {"outcome": "unknown", "error": (errtext or "no output")[:300]}
        if doc.get("ok") is True and doc.get("outcome") in ("enqueued", "replay"):
            return {"outcome": doc["outcome"], "seq": doc.get("seq")}
        code = doc.get("code")
        if code == "budget":
            return {"outcome": "budget", "error": doc.get("error")}
        if code in ("invalid", "mismatch"):
            return {"outcome": "failed", "error": "{}: {}".format(code, doc.get("error"))[:300]}
        return {"outcome": "unknown", "error": str(doc.get("error"))[:300]}

    # -- GitHub -------------------------------------------------------------------

    def _gh_json_lines(self, api_path, timeout=25):
        """(objects, error) from `gh api <path> --paginate --jq '.[]'`."""
        rc, out, err = self._run(self.gh + ["api", api_path, "--paginate", "--jq", ".[]"], timeout)
        if isinstance(err, NotStarted):
            return None, err
        if rc != 0:
            return None, (err or "rc={}".format(rc)).strip()[:200]
        objs = []
        for line in out.splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                doc = json.loads(line)
            except ValueError:
                return None, "unparsable gh api output"
            if isinstance(doc, dict):
                objs.append(doc)
        return objs, None

    def _since(self, run_id, kind, slot):
        ob = self.ctl.obligations().get(obligation_key(run_id, kind, slot))
        started = parse_iso(ob["history"][0].get("at")) if ob else None
        return iso((started or self.ctl.now) - dt.timedelta(minutes=10))

    def _gh(self, effect):
        run_id, slot, marker = effect["runId"], effect["slot"], effect["marker"]
        c = self._claim(run_id)
        repo, pr = self.cfg["repo"], c["pr"]
        if not pr:
            return {"outcome": "failed", "error": "no PR number for this run"}
        since = self._since(run_id, "gh", slot)
        root = self.ctl.journal.dir
        key = obligation_key(run_id, "gh", slot)
        if slot == "freeze-close":
            state = self._pr_state(pr)
            if state in ("CLOSED", "MERGED"):
                return {"outcome": "done", "via": "search", "state": state}
            if state is None:
                return {"outcome": "unknown", "error": "gh pr view failed"}
            wrote = self._run(self.gh + ["pr", "close", str(pr), "-R", repo], 30)
            state = self._pr_state(pr)
            if state in ("CLOSED", "MERGED"):
                return {"outcome": "done", "via": "write", "state": state}
            return {"outcome": "failed" if gh_refused(wrote) else "unknown",
                    "error": gh_write_error(wrote, "pr close") or "pr still {} after close".format(state)}
        if slot == "pr-comment":
            api = "repos/{}/issues/{}/comments?since={}&per_page=100".format(repo, pr, since)
            rev = effect.get("retarget")
            tag = "<!-- smoke-ctl-rev:{} -->".format(rev) if rev else None
            found, err, obj = self._find_marked(api, marker)
            if err:
                return self._read_failed(err)
            if found:
                # After a re-point only a body carrying this revision is ours.
                stale = {"stale": True} if tag and tag not in str(obj.get("body") or "") else {}
                return dict({"outcome": "done", "via": "search", "url": found}, **stale)
            body = self._run_record(run_id, c, effect.get("hint") or {}) + self._dedup_note(run_id)
            if tag:
                hint = effect.get("hint") or {}
                body = "{}\n**Verdict at finish: {}** -- this record supersedes one written under an earlier " \
                       "verdict, or before posts recorded their verdict.\n\n{}".format(
                           tag, VERDICT_CHAT.get(hint.get("verdict"), hint.get("verdict")), body)
            path, _ = write_contained_once(root, self._payload_dir(run_id) + [key[:16] + "-pr-comment{}.md".format(
                "-r{}".format(rev) if rev else "")], "{}\n{}\n".format(marker, body))
            wrote = self._run(self.gh + ["pr", "comment", str(pr), "-R", repo, "--body-file", path], 30)
            if self._not_started(wrote):
                return self._read_failed(wrote[2])
            found, err = self._find_marker(api, marker)
            if found:
                return {"outcome": "done", "via": "write", "url": found}
            return {"outcome": "failed" if gh_refused(wrote) else "unknown",
                    "error": gh_write_error(wrote, "pr comment") or err or "comment not found on read-back"}
        if slot.startswith("issue:"):
            fid = slot[len("issue:"):]
            # Where this obligation writes is chosen ONCE and journaled before
            # its first write; every replay reconciles that destination only,
            # whatever the finding's reference says by then.
            dest = ((self.ctl.obligations().get(key) or {}).get("detail") or {}).get("destination")
            dest = dest if isinstance(dest, dict) and dest.get("action") in ("tracker-comment", "create") else None
            if dest and dest["action"] == "tracker-comment":
                return self._tracker_comment(run_id, fid, c, dest["repo"], int(dest["number"]),
                                             self._tracker_of(run_id, fid)[1], marker, key, since)
            if dest:
                repo = dest["repo"]
            api = "repos/{}/issues?state=all&since={}&per_page=100".format(repo, since)
            found, err = self._find_marker(api, marker)
            if err:
                return self._read_failed(err)
            if found:
                return {"outcome": "done", "via": "search", "url": found}
            if not dest:
                tracker, finding = self._tracker_of(run_id, fid)
                dest = {"action": "create", "repo": repo}
                if tracker:
                    ok, why = self._tracker_is_issue(repo, tracker)
                    if ok is None:
                        return self._read_failed(why)
                    if ok:
                        dest = {"action": "tracker-comment", "repo": repo, "number": tracker}
                    else:
                        dest["trackerRejected"] = why
                # Held before the destination is journaled, so a reference the
                # owner adds later still routes to its tracker.
                if dest["action"] == "create" and not issue_title(issue_spec(self._run_dir(run_id), fid)):
                    return self._unfiled(fid, dest.get("trackerRejected"))
                self.ctl.record(run_id, "gh", slot, "intent", 1, {"destination": dest})
                if dest["action"] == "tracker-comment":
                    return self._tracker_comment(run_id, fid, c, repo, tracker, finding, marker, key, since)
            rejected = {"trackerRejected": dest["trackerRejected"]} if dest.get("trackerRejected") else {}
            content = self._issue_content(run_id, fid)
            if content is None:
                return self._unfiled(fid, dest.get("trackerRejected"))
            title, body, labels = content
            repo_labels = self._labels_of(repo)
            # SI: dedup against open smoke-finding issues by normalized title,
            # over the COMPLETE open set. No `--label` and no `--search`: either
            # sends gh through the search API (pkg/cmd/issue/list/list.go:235-244
            # at gh v2.101.0), which is index-backed, capped at 1000 (http.go:188)
            # and query-length-limited. Unfiltered, gh pages the GraphQL listing
            # (http.go:33) to --limit, so the scope is applied here from each
            # issue's labels. A repo without `smoke-finding` files unlabelled
            # (resolve_labels), so its open issues are matched unscoped: the
            # marker dedups only ONE run's retries (obligation_key carries the
            # runId), not the next campaign's. Listed once per fire (_open_issues).
            open_issues, err = self._open_issues(repo)
            if err:
                return self._read_failed(err)
            if len(open_issues) >= ISSUE_DEDUP_LIMIT:
                # A full listing is not proof of absence: unknown, never a
                # create. The obligation's overdue alarm carries this text.
                return {"outcome": "unknown",
                        "error": "open-issue listing hit its {} cap; not filing".format(ISSUE_DEDUP_LIMIT)}
            scoped = repo_labels is None or "smoke-finding" in {n.lower() for n in repo_labels}
            norm = normalize_title(title)
            for issue in open_issues:
                if not isinstance(issue, dict) or normalize_title(issue.get("title")) != norm:
                    continue
                names = {str(x.get("name")).lower() for x in issue.get("labels") or [] if isinstance(x, dict)}
                if not scoped or "smoke-finding" in names:
                    return dict({"outcome": "done", "via": "dedup", "url": issue.get("url"),
                                 "duplicateOf": issue.get("number")}, **rejected)
            labels, mapped, dropped = resolve_labels(labels, repo_labels)
            name = key[:16] + "-issue.md"
            if dropped:
                note = "Labels not on {} and dropped: {}.".format(repo, ", ".join("`{}`".format(x) for x in dropped))
                body += "\n\n" + note
                # The payload is written once per name and a replay keeps it
                # (write_contained_once), so a body that gains this note after
                # an earlier attempt -- a listing that failed, then recovered --
                # needs its own name, or the note never reaches the issue. The
                # marker search above still makes the create land at most once.
                name = "{}-{}-issue.md".format(key[:16], hashlib.sha256(note.encode()).hexdigest()[:8])
            path, _ = write_contained_once(root, self._payload_dir(run_id) + [name], "{}\n{}\n".format(body, marker))
            argv = self.gh + ["issue", "create", "-R", repo, "--title", title, "--body-file", path]
            for label in labels:
                argv += ["--label", label]
            wrote = self._run(argv, 30)
            if self._not_started(wrote):
                return dict(self._read_failed(wrote[2]), **dict(rejected, **{
                    k: v for k, v in (("labelsMapped", mapped), ("labelsDropped", dropped)) if v}))
            # Read back the issue the create names: the issues listing can lag
            # a fresh create, and a miss here pops the fire's cached listing.
            # The listing scan stays the fallback -- no URL printed, or the GET
            # failed -- so a create that may have landed is never read as "not
            # created".
            found, err = self._created_issue(repo, wrote, marker), None
            if not found:
                found, err = self._find_marker(api, marker)
            relabel = dict(rejected, **{k: v for k, v in (("labelsMapped", mapped), ("labelsDropped", dropped)) if v})
            if found:
                # The fire's cached listing learns what it just filed, as a
                # fresh listing would, so a same-title finding later in this
                # fire dedups against it instead of filing twice.
                number = re.search(r"/issues/(\d+)", str(found))
                open_issues.append({"number": int(number.group(1)) if number else None, "title": title,
                                    "url": found, "labels": [{"name": x} for x in labels]})
                return dict({"outcome": "done", "via": "write", "url": found}, **relabel)
            if gh_refused(wrote):
                return dict({"outcome": "failed", "error": gh_write_error(wrote, "issue create")}, **relabel)
            # The create may have landed unseen: the next obligation relists.
            self._open_issue_lists.pop(repo, None)
            return dict({"outcome": "unknown",
                         "error": gh_write_error(wrote, "issue create") or err or "issue not found on read-back"},
                        **relabel)
        return {"outcome": "failed", "error": "no GitHub handler for slot {!r}".format(slot)}

    def _tracker_of(self, run_id, fid):
        """(issue number, synthesis finding): the existing tracker the owner
        named for this finding, from the synthesis finding first, then its
        controller/issues/<fid>.json. Only `existingIssue` (N or "#N") and
        `issue` (this repo's issue URL or "#N") count; a missing, malformed or
        foreign reference answers None and the finding is filed from its issue
        file."""
        run = self._run_dir(run_id)
        syn, _ = read_json_file(os.path.join(run, "synthesis.json"))
        finding = next((f for f in parse_synthesis_findings(syn)[0] if f["id"] == fid), {})
        return finding_tracker(finding, issue_spec(run, fid), self.cfg["repo"]), finding

    def _tracker_is_issue(self, repo, number):
        """(True, None) when `number` is an ISSUE of `repo`; (False, why) when
        GitHub says it is a pull request or another repo's or number's; (None,
        error) when the GET settled nothing (retried, never guessed). `gh
        issue comment` accepts a PR number too, so the type is read first."""
        rc, out, err = self._run(self.gh + ["api", "repos/{}/issues/{}".format(repo, number)], 20)
        if rc != 0:
            if isinstance(err, NotStarted):
                return None, err
            if gh_gone(err):
                return False, "#{} is not an issue of {} (not found or deleted)".format(number, repo)
            return None, (err or "tracker read rc={}".format(rc)).strip()[:200]
        try:
            doc = json.loads(out)
        except ValueError:
            return None, "unparsable tracker read"
        if not isinstance(doc, dict):
            return None, "tracker read returned no object"
        if "pull_request" in doc:
            return False, "#{} is a pull request, not an issue".format(number)
        if doc.get("number") != number or not str(doc.get("repository_url") or "").lower().endswith(
                "/repos/" + repo.lower()):
            return False, "#{} resolved to {}#{}".format(number, doc.get("repository_url"), doc.get("number"))
        return True, None

    def _tracker_comment(self, run_id, fid, claim, repo, number, finding, marker, key, since):
        """A finding already tracked by issue `number`: one re-observation
        comment there, found again by its marker, instead of a new issue. The
        tracker itself is never reopened, relabelled or edited."""
        root = self.ctl.journal.dir
        api = "repos/{}/issues/{}/comments?since={}&per_page=100".format(repo, number, since)
        done = {"outcome": "done", "via": "tracker-comment", "duplicateOf": number}
        gone = {"outcome": "failed", "error": "tracker #{} of {} is not found or deleted".format(number, repo)}
        found, err = self._find_marker(api, marker)
        if err:
            return gone if gh_gone(err) else self._read_failed(err)
        if found:
            return dict(done, url=found)
        sev = finding.get("severity")
        blocking = finding.get("blocking")
        line = ("Re-observed by smoke run `{}` on build `{}`: finding `{}`, severity `{}`, blocking `{}` (as the run "
                "recorded it). Run record: the smoke run-record comment on PR #{} (https://github.com/{}/pull/{}).").format(
            run_id, claim["sha"] or "unknown", fid, sev if isinstance(sev, str) and sev else "not recorded",
            json.dumps(blocking) if isinstance(blocking, bool) else "not recorded", claim["pr"], repo, claim["pr"])
        path, _ = write_contained_once(root, self._payload_dir(run_id) + [key[:16] + "-tracker-comment.md"],
                                       "{}\n{}\n".format(marker, line))
        wrote = self._run(self.gh + ["issue", "comment", str(number), "-R", repo, "--body-file", path], 30)
        if self._not_started(wrote):
            return self._read_failed(wrote[2])
        found, err = self._find_marker(api, marker)
        if found:
            return dict(done, url=found)
        if gh_gone(err):
            return gone
        return {"outcome": "failed" if gh_refused(wrote) else "unknown",
                "error": gh_write_error(wrote, "issue comment") or err or "comment not found on read-back"}

    def _run_record(self, run_id, claim, hint):
        """The PR's run-record comment body. It always OPENS with the verdict
        the run finishes with (the hint the post was aligned to), rendered
        here, so no prose below it can contradict the finish unlabelled. Then
        the owner's prose where it wrote any -- run-record.md, else
        synthesis.md (27 of the 30 replayed runs wrote it at the run root; the
        legacy prompt names coordinator/) -- labelled as the owner's record,
        otherwise a record rendered from synthesis.json, so a finished run
        always gets its comment."""
        run = self._run_dir(run_id)
        verdict = hint.get("verdict")
        head = ["## Smoke verdict: {}".format(VERDICT_CHAT.get(verdict, verdict or "no verdict")), "",
                "Run `{}` on build `{}` finishes **{}**.".format(
                    run_id, (claim["sha"] or "")[:12], VERDICT_CHAT.get(verdict, verdict or "no verdict"))]
        for f in hint.get("failedChecks") or []:
            head.append("- Not cleared: {}".format(f))
        vob = self.ctl.obligations().get(obligation_key(run_id, "verdict", "validated")) or {"detail": {}}
        if vob["detail"].get("unchallenged"):
            head.append("- No second look: {}. That says nothing about the build.".format(
                ", ".join(vob["detail"]["unchallenged"])))
        head.append(data_date_line(read_json_file(os.path.join(run, "synthesis.json"))[0]))
        for rel in ("run-record.md", "synthesis.md", os.path.join("coordinator", "synthesis.md")):
            text = self._read_text(os.path.join(run, rel))
            if text:
                return "\n".join(head + [
                    "", "The retained owner's run record follows verbatim. Where it disagrees with the verdict "
                    "above, the verdict above is the one this run finishes with.", "", "---", "",
                    "### Owner's run record", "", text])
        lines = head + ["", "### Run record", ""]
        syn, err = read_json_file(os.path.join(run, "synthesis.json"))
        if not err:
            findings, problems = parse_synthesis_findings(syn)
            for f in findings:
                lines.append("- Finding {}: {}".format(f["id"], f.get("disposition") or "no disposition"))
            lines += ["- {}".format(p) for p in problems]
        lines += ["", "The owner wrote no prose record; lane evidence is in the run directory."]
        return "\n".join(lines)

    def _open_issues(self, repo):
        """(open issues, None) or (None, error): the repo's open issues with
        their labels, listed once per fire -- unfiltered, so gh pages the
        GraphQL listing rather than the search API (see _gh). Behaviour was
        verified on gh 2.89 and the v2.101.0 source; the container's gh is
        apt `stable`, unpinned (container/Dockerfile:102-105)."""
        if repo not in self._open_issue_lists:
            rc, out, errtext = self._run(self.gh + ["issue", "list", "-R", repo, "--state", "open", "--limit",
                                                    str(ISSUE_DEDUP_LIMIT), "--json", "number,title,url,labels"], 60)
            if isinstance(errtext, NotStarted):
                return None, errtext
            if rc != 0:
                return None, (errtext or "issue list rc={}".format(rc))[:200]
            try:
                doc = json.loads(out or "[]")
            except ValueError:
                return None, "unparsable gh issue list output"
            if not isinstance(doc, list):
                return None, "gh issue list returned no list"
            self._open_issue_lists[repo] = doc
        return self._open_issue_lists[repo], None

    def _labels_of(self, repo):
        """The repo's label names, listed once per fire; None if the listing
        failed (resolve_labels then sends the owner's labels unchanged)."""
        if repo not in self._repo_labels:
            rc, out, _ = self._run(self.gh + ["label", "list", "-R", repo, "--limit", "1000", "--json", "name"], 20)
            names = None
            if rc == 0:
                try:
                    doc = json.loads(out or "[]")
                except ValueError:
                    doc = None
                # Anything but a list, or a list at the cap (labels may lie past
                # it), is an unknown label set, never an empty or partial one.
                if isinstance(doc, list) and len(doc) < 1000:
                    names = [d["name"] for d in doc if isinstance(d, dict) and isinstance(d.get("name"), str)]
            self._repo_labels[repo] = names
        return self._repo_labels[repo]

    def _dedup_note(self, run_id):
        """Findings this run did NOT file because an open issue already had
        the title (via=dedup) or the owner named the finding's existing
        tracker (via=tracker-comment). In a repo without `smoke-finding` that match can
        be a human's issue, so the PR's run record says so rather than the
        journal alone. pre_finish steps every issue obligation before the
        pr-comment in the same fire (:3624-3628); one still unsettled then is not
        listed here, and its match stays on its own `gh` decision row."""
        lines = []
        for ob in self.ctl.obligations().values():
            d = ob.get("detail") or {}
            if ob["runId"] == run_id and ob["kind"] == "gh" and ob["slot"].startswith("issue:") \
                    and ob["state"] == "done" and d.get("via") in ("dedup", "tracker-comment"):
                how = "matched open issue #{} by title, not filed again" if d["via"] == "dedup" else \
                    "already tracked as #{}; re-observation commented there, not filed again"
                lines.append("- Finding {}: {}{}".format(
                    ob["slot"][len("issue:"):], how.format(d.get("duplicateOf")),
                    " ({})".format(d["url"]) if d.get("url") else ""))
        return "\n\n" + "\n".join(sorted(lines)) if lines else ""

    def _created_issue(self, repo, wrote, marker):
        """The URL `gh issue create` printed (its stdout's last line, written
        only once the issue exists), confirmed by a direct GET of that issue
        carrying our marker. None when there is no URL, the GET fails, or the
        body lacks the marker: the caller falls back to the listing scan."""
        lines = [x.strip() for x in str(wrote[1] or "").splitlines() if x.strip()]
        number = re.search(r"/issues/(\d+)$", lines[-1]) if lines else None
        if not number:
            return None
        # Whatever a failed GET prints, only a JSON issue whose body carries
        # our marker is accepted, so any failure falls through to None.
        _, out, _ = self._run(self.gh + ["api", "repos/{}/issues/{}".format(repo, number.group(1))], 20)
        try:
            doc = json.loads(out)
        except ValueError:
            return None
        if not isinstance(doc, dict) or marker not in str(doc.get("body") or ""):
            return None
        return doc.get("html_url") or lines[-1]

    def _find_marker(self, api, marker):
        found, err, _ = self._find_marked(api, marker)
        return found, err

    def _find_marked(self, api, marker):
        """(url, error, the marked object)."""
        objs, err = self._gh_json_lines(api)
        if err:
            return None, err, None
        for o in objs:
            if marker in str(o.get("body") or ""):
                return o.get("html_url") or o.get("url") or "found", None, o
        return None, None, None

    def _pr_state(self, pr):
        rc, out, _ = self._run(self.gh + ["pr", "view", str(pr), "-R", self.cfg["repo"], "--json", "state"], 20)
        if rc != 0:
            return None
        try:
            return str(json.loads(out).get("state") or "").upper() or None
        except (ValueError, AttributeError):
            return None

    def _issue_content(self, run_id, fid):
        """(title, body, labels) from the owner's issue file, or None when it
        has no title. A machine-made stand-in is never filed: for a finding an
        existing issue tracks, it is a duplicate that buries the evidence."""
        doc = issue_spec(self._run_dir(run_id), fid)
        title = issue_title(doc)
        if not title:
            return None
        labels = ["smoke-finding"]
        for label in doc.get("labels") or []:
            if isinstance(label, str) and label.strip() and label not in labels:
                labels.append(label.strip())
        return title[:250], str(doc.get("body") or "").strip() or doc["title"], labels

    @staticmethod
    def _unfiled(fid, rejected):
        why = "the tracker it names was rejected ({})".format(rejected) if rejected else \
            "synthesis.json names no existingIssue/issue for it"
        return {"outcome": "held",
                "error": "finding {} not filed: {} and controller/issues/{}.json has no title".format(fid, why, fid)}

    # -- gate ---------------------------------------------------------------------

    def _gate(self, effect):
        run_id, verb = effect["runId"], effect["verb"]
        token = self._claim(run_id)["token"]
        if not token:
            return {"outcome": "refused", "error": "no owner token: this controller did not receive the claim"}
        # `trailing` goes after the owner token, where a gate that predates
        # it ignores it.
        argv = self.gate + [verb] + list(effect["args"]) + [token] + list(effect.get("trailing") or [])
        rc, out, err = self._run(argv, 60)
        doc = last_json_line(out) if rc is not None else None
        if not doc:
            return {"outcome": "unknown", "error": (err or "no output")[:300]}
        if doc.get("ok") is True:
            keep = {k: doc[k] for k in ("verdict", "finishedAt", "idempotent", "handoff", "verdictDigest") if k in doc}
            return {"outcome": "ok", "result": keep}
        error = str(doc.get("error") or "")
        if "busy" in error or "not the active run" in error or doc.get("retryable") is True:
            # Transient, or the slot moved: the next fire's derivation sees the
            # verdict / release and settles it.
            return {"outcome": "unknown", "error": error[:300]}
        # The machine-readable refusal code, when the verb gives one
        # (challenger-timeout's preconditions, smoke-pr-gate.sh:4589-4600).
        # Never parsed out of the prose.
        refusal = doc.get("refusal") if isinstance(doc.get("refusal"), str) else None
        return {"outcome": "refused", "error": error[:300], "refusal": refusal}

    # -- ncl one-shots ------------------------------------------------------------

    def _dispatch(self, effect):
        run_id, slot = effect["runId"], effect["slot"]
        c = self._claim(run_id)
        tmpl = ONESHOT_TEXT.get(slot)
        if not tmpl:
            return {"outcome": "failed", "error": "no one-shot brief for slot {!r}".format(slot)}
        prompt = tmpl.format(runId=run_id, pr=c["pr"], sha12=(c["sha"] or "")[:12], run=self._run_dir(run_id),
                           critic_log=self.cfg.get("critic_log") or "the workgroup design-critic log",
                           repo=self.cfg["repo"]) + \
            "\n\n" + effect["marker"]
        argv = self.ncl + ["tasks", "create", "--name", effect["name"], "--prompt", prompt,
                           "--process-after", iso(self.ctl.now), "--isolated", "--mute-chat", "--json"]
        if self.cfg.get("oneshot_model"):
            argv += ["--model", self.cfg["oneshot_model"]]
        if self.cfg.get("oneshot_effort"):
            argv += ["--effort", self.cfg["oneshot_effort"]]
        rc, out, err = self._run(argv, 40)
        if self._not_started((rc, out, err)):
            return {"outcome": "deferred", "error": str(err)}
        try:
            doc = json.loads(out) if rc is not None and out.strip() else None
        except ValueError:
            doc = None
        if not isinstance(doc, dict):
            return {"outcome": "unknown", "error": (err or "no output")[:300]}
        if doc.get("ok") is True and isinstance(doc.get("data"), dict) and doc["data"].get("series_id"):
            return {"outcome": "created", "taskId": doc["data"]["series_id"]}
        if doc.get("ok") is False:
            return {"outcome": "failed", "error": str((doc.get("error") or {}).get("message") or doc.get("error"))[:300]}
        return {"outcome": "unknown", "error": "unrecognized ncl response"}

    # -- owner briefs -------------------------------------------------------------

    def _owner_wake(self, effect):
        run_id, step = effect["runId"], effect["step"]
        prior = self.ctl.obligations().get(obligation_key(run_id, "owner", step)) or {}
        pending = (prior.get("detail") or {}).get("dispatchIntent")
        if effect.get("dispatchEvent") and pending:
            # Admission may have committed before the CLI reply was lost. Replay
            # the exact saved envelope without clearing its owner's ack again.
            return self._dispatch_owner_intent(run_id, step, pending)
        c = self._claim(run_id)
        run = self._run_dir(run_id)
        head = ("# Controller brief: {step}\n\nRun `{run_id}` · PR #{pr} · build `{sha}` · run dir {run}\n\n"
                "You are the retained owner. Do only this step, write only artifacts, then stop: never post to chat, "
                "never run a gate verb (`finish`, `challenger-timeout`, `release`), never file or comment on GitHub. "
                "The controller does all of that from what you write.\n\n").format(
            step=step, run_id=run_id, pr=c["pr"], sha=c["sha"], run=run)
        body = OWNER_BRIEF.get(step, "Step {}: see the owner router.".format(step)).format(run=run)
        root = self.ctl.args.run_root
        # THE WAKE IS THE ONLY PLACE THE OWNER LEARNS ITS OWNER TOKEN -- the
        # intake brief says so in as many words ("use its coordinatorOwnerToken
        # as SMOKE_GATE_OWNER for every smoke-run-scaffold.sh writer"). But the
        # gate mints a FRESH token on every same-run recovery poll and writes
        # it to the lease, the PR authority and the gate state, and
        # reconcile_claims records the new one the wake
        # carries. Writing wake.json only at intake left the run tree naming a
        # RETIRED token while the brief still told the owner to use it: every
        # scaffold write, and `adopt` -- the verb that exists for exactly this
        # transition (its own header says so) --
        # then dies in the owner check of
        # begin_active_run_fence
        # with no legitimate way back to the run.
        # It is refreshed on EVERY
        # step so the file the brief points at always names the live token.
        # AN ACK NEVER OUTLIVES THE BRIEF IT ACKNOWLEDGED. The ack is the
        # owner's first act on a wake and the controller only tests it for
        # existence, re-offering a wake solely while it is ABSENT (owner_step,
        # :2738-2748); the renewer reads it the same way
        # (smoke-controller-renew.sh, "brief-<step>.ack absent: no owner turn
        # holds this step"). So a brief rewritten under a NEW owner token would
        # otherwise inherit the previous brief's ack and be treated as taken,
        # and never re-offered -- the second half of that failure. Removing it here
        # makes that impossible by construction rather than by sequencing: this
        # function runs only when the obligation is absent or `intent`
        # (owner_step, :2668), never while a live brief is enqueued, so any ack
        # it finds belongs to a brief this write supersedes.
        try:
            dfd = _open_dir_contained(root, [run_id, "controller"], True)
        except ControllerError:
            dfd = None
        if dfd is not None:
            try:
                os.unlink("brief-{}.ack".format(step), dir_fd=dfd)
            except OSError:
                pass
            finally:
                os.close(dfd)
        if c.get("wake"):
            write_contained_atomic(root, [run_id, "controller", "wake.json"],
                                   json.dumps(c["wake"], sort_keys=True, indent=1) + "\n")
        notes = self._brief_notes(run_id, step, run, c)
        write_contained_atomic(root, [run_id, "controller", "brief-{}.md".format(step)],
                               head + notes + body + "\n")
        # briefedToken and briefedRefusal are what make the two re-offer rules
        # re-derived invariants instead of edges: both are journaled by
        # owner_step only once the brief is actually on disk, so a crash before
        # that leaves the step still owing its re-offer. The refusal is read
        # back from the published report rather than taken from the caller, so
        # what is recorded is exactly what the owner can open and read.
        brief = {"outcome": "brief_written", "briefedToken": c.get("token"),
                "briefedRefusal": refusal_digest(
                    read_json_file(os.path.join(run, "controller", "barrier-{}.json".format(step)))[0]),
                "brief": os.path.join(run, "controller", "brief-{}.md".format(step))}
        if effect.get("dispatchEvent"):
            prompt = ("Run one bounded QA phase in this coordinator context. Read /app/skills/smoke-test/SKILL.md "
                      "and /app/skills/smoke-test/references/controller-phase-owner.md before work. "
                      "Campaign records carry prior findings; never recreate an accepted phase. "
                      "Keep one native qa-smoke-worker through this phase's build/test/repair. "
                      "The controller alone publishes campaign status/verdicts. No chat or GitHub sends.\n\n" + head + notes + body)
            pending = dict(brief, eventKey=effect["dispatchEvent"], retryOf=effect.get("retryOf"), prompt=prompt)
            self.ctl.record(run_id, "owner", step, "intent", detail={"dispatchIntent": pending})
            return self._dispatch_owner_intent(run_id, step, pending)
        return brief

    def _dispatch_owner_intent(self, run_id, step, pending):
        argv = self.ncl + ["tasks", "dispatch", "--context-key", "smoke/{}/{}".format(run_id, step),
                           "--event-key", pending["eventKey"], "--prompt", pending["prompt"],
                           "--isolated", "--mute-chat", "--quiet-status", "--json"]
        if pending.get("retryOf"):
            argv += ["--retry-of", pending["retryOf"]]
        rc, out, err = self._run(argv, 40)
        doc = last_json_line(out) if rc is not None else None
        data = doc.get("data") if isinstance(doc, dict) and doc.get("ok") is True else None
        if isinstance(data, dict) and data.get("admission") in ("inserted", "replay") and \
                data.get("row_id") and data.get("session_id"):
            return {"outcome": "admitted", "dispatch": dict(data, eventKey=pending["eventKey"]),
                    "briefedToken": pending.get("briefedToken"), "briefedRefusal": pending.get("briefedRefusal", "")}
        return {"outcome": "unknown", "error": str((doc or {}).get("error") or err or "dispatch unavailable")[:300]}

    def _barrier_report(self, effect):
        """Publish the phase barrier's own answer into the run tree.

        The barrier tells the controller exactly which artifact it rejects and
        why (smoke-evidence-barrier.sh -> invalid[]/invalidReasons[]). Before
        this, the controller kept that to its own decisions journal -- truncated
        to three reasons -- and woke the owner with a STATIC brief that said
        nothing about it. The barrier can name an artifact invalid on the first
        lanes fire, before a lane has run, and the owner, the only party that
        can repair it, then learned of it only by running the barrier itself,
        long after the lanes it had been woken to run.
        The file is rewritten every fire
        the phase is refused and removed the moment it passes, so it is never
        stale advice."""
        run_id, phase, doc = effect["runId"], effect["phase"], effect["barrier"]
        root = self.ctl.args.run_root
        name = "barrier-{}.json".format(phase)
        if doc is None:
            # Removed through the same containment the write uses, never by a
            # joined path: an unlink is as much a write as the write is.
            try:
                dfd = _open_dir_contained(root, [run_id, "controller"], False)
            except ControllerError:
                return {"outcome": "published"}
            try:
                os.unlink(name, dir_fd=dfd)
            except OSError:
                pass
            finally:
                os.close(dfd)
            return {"outcome": "published"}
        write_contained_atomic(root, [run_id, "controller", name],
                               json.dumps(doc, sort_keys=True, indent=1) + "\n")
        return {"outcome": "published"}

    def _brief_notes(self, run_id, step, run, claim):
        """Run-specific preamble the STATIC OWNER_BRIEF template cannot carry:
        what this fire's barrier refused, and whether the owner's token was
        reissued under it. Both are things the controller already knows at the
        moment it writes the brief and used to keep to its own journal."""
        out = []
        ob = self.ctl.obligations().get(obligation_key(run_id, "owner", step)) or {}
        if (ob.get("detail") or {}).get("tokenReissued"):
            out.append(
                "**YOUR OWNER TOKEN CHANGED.** A recovery `poll` re-minted this run's coordinator "
                "lease under a fresh token, so the one you have been using is retired and every "
                "`smoke-run-scaffold.sh` write will be refused by its owner fence. Re-read "
                "`{run}/controller/wake.json` (refreshed with this brief), export its `coordinatorOwnerToken` as "
                "`SMOKE_GATE_OWNER`, and run `smoke-run-scaffold.sh adopt {run} {sha}` BEFORE any further "
                "artifact write. The recovery normally moved the contract onto that token already, and `adopt` "
                "then answers `alreadyOwner` without writing; it is the check, and the fix when the wake says "
                "`contractAdoptionRequired`. Do NOT copy a token out of gate state or any other actor's file: the "
                "one in wake.json is issued to you, which is what makes the adoption an adoption.".format(
                    run=run, sha=claim.get("sha") or "<frozen source sha>"))
        if step in BARRIER_STEPS:
            report = os.path.join(run, "controller", "barrier-{}.json".format(step))
            # The loud lead is for CONTENT the barrier rejects -- the thing only
            # the owner can repair and the thing the owner otherwise never hears about. A
            # barrier that is merely waiting for markers the step is about to
            # write is not news, and saying it in the same words would train the
            # owner to skim past the one line that matters.
            doc, _err = read_json_file(report)
            refusing = bool(isinstance(doc, dict) and doc.get("invalid"))
            # Stated on EVERY barrier-backed brief, not only when the file
            # happens to exist as the brief is written: a brief is written once
            # and a barrier is re-run every fire, so a refusal that starts
            # later would otherwise still be invisible. The file itself is
            # rewritten (and removed) every fire, so it is always this fire's
            # answer.
            out.append(
                "{lead} The barrier's own answer for this run is `{report}`, rewritten every controller fire and "
                "removed once the phase passes. `invalid[]` names artifacts whose CONTENT the barrier rejects — "
                "they are yours to repair and no amount of lane work clears them — and `missing[]` names what is "
                "not written yet. Read it before you start and again before you report this step done: the phase "
                "cannot pass while `invalid[]` is non-empty, and the controller will not tell you twice.".format(
                    report=report,
                    lead=("**THE BARRIER IS ALREADY REFUSING THIS PHASE.**" if refusing
                          else "**CHECK THE BARRIER, DO NOT ASSUME IT.**")))
            identity = self._identity_note(run, claim)
            if identity:
                out.append(identity)
        if step in ("synthesis", "adjudicated"):
            hold = self._hold_note(run_id)
            if hold:
                out.append(hold)
        return "".join(n + "\n\n" for n in out)

    def _hold_note(self, run_id):
        """The live develop hold this run's GO would delete, or None. The
        controller enforces it whether or not the brief carried it
        (validate_synthesis); this is how the owner learns of it in time."""
        held, err = self.ctl.live_hold(run_id)
        if err:
            return ("**THE DEVELOP HOLD CANNOT BE READ** ({}). While it cannot, the controller refuses GO for this "
                    "run (BLOCKED, `live hold unreadable`). Write the verdict the evidence supports and say in "
                    "coordinator/synthesis.md that the hold could not be weighed.").format(_brief_value(err))
        if not held:
            return None
        rid = held["runId"]
        root = self.ctl.args.run_root
        pointers = []
        if root and RUN_ID_RE.match(rid):
            for rel in ("coordinator/synthesis.md", "synthesis.json", "controller/verdict-bullets.md", "run-record.md"):
                if nonempty_file(os.path.join(root, rid, rel)):
                    pointers.append("`{}`".format(os.path.join(root, rid, rel)))
        where = ("The held run's record: " + ", ".join(pointers) + "." if pointers else
                 "The held run's record was not found under this run root; find it by its runId.")
        return ("**A HUMAN_DECISION HOLD IS LIVE ON DEVELOP.** `{path}` holds run `{rid}` (sha `{sha}`, verdict "
                "`{verdict}`, reason `{reason}`, raised {raised}). {where} A GO `finish` for this run deletes that "
                "hold, so the controller accepts GO only when synthesis.json carries `holdDisposition` naming it: "
                "`{{\"runId\": \"{rid}\", \"disposition\": \"resolved|not-in-range|carried\", \"evidence\": "
                "\"<run-relative path>\"}}`. `resolved`: the held question has a recorded human answer, saved in this "
                "run as the evidence file. `not-in-range`: this build does not contain the held sha, with the proof "
                "saved as the evidence file (for example `git merge-base --is-ancestor <hold sha> <this build's "
                "target sha>` failing; a freeze PR's range is `campaignRange` in controller/wake.json). `carried`: "
                "the question is still open, so the run finishes HUMAN_DECISION and the gate re-raises the hold "
                "under this run (no evidence needed). Without one, GO finishes BLOCKED (`live hold {rid} not "
                "dispositioned`). Weigh the held question in coordinator/synthesis.md whatever you decide.").format(
            path=_brief_value(self.ctl.hold_path), rid=_brief_value(rid), sha=_brief_value(held.get("sha")),
            verdict=_brief_value(held.get("verdict")), reason=_brief_value(held.get("reason")),
            raised=_brief_value(held.get("raisedAt")), where=where)

    def _identity_note(self, run, claim):
        """This run's exact pair-identity commands, or None for a run with no
        readable pr contract.

        the controller required a clean pair-identity record for GO
        (validate_synthesis) and no brief ever asked for one, so the cadence
        ran only when an owner remembered SKILL.md, and one that did not
        published BLOCKED over a clean GO. What the owner
        cannot be expected to remember is exactly what is mechanical here: the
        PR preview ids come from the gate's own resolution (`check <pr>`
        prints frontendPreviewId/backendPreviewId, smoke-pr-gate.sh:3066-3072,
        from evaluate_pr :2816-2820), and once frozen they are in
        identity.json. They go on the command line because the gate env the
        owner sources names the DEVELOP pair -- the base services the gate
        finds each preview under (smoke-pr-gate.sh:1672, :1708, :1589;
        smoke-pair-identity.sh:16-19), and controller-phase-owner.md tells the
        owner to source that env first -- and `check` identifies the pair from its
        env (smoke-pair-identity.sh:61-62): run with that env, it compares the
        frozen preview against the wrong services and records a drift that is
        a real BLOCKED (:153-159)."""
        contract = read_json_file(os.path.join(run, "completion-contract.json"))[0]
        if not isinstance(contract, dict) or contract.get("ownershipKind") != "pr":
            return None
        frozen = read_json_file(os.path.join(run, "coordinator", "identity.json"))[0]
        enforced = contract.get("pairIdentity") == "required"
        tail = (" This run's contract requires it, so the barrier refuses this phase until the record is clean "
                "and names what to run in `invalid[]`." if enforced else "")
        if isinstance(frozen, dict) and isinstance(frozen.get("frontend"), dict) and \
                isinstance(frozen.get("backend"), dict):
            fe, be = frozen["frontend"].get("service"), frozen["backend"].get("service")
            return ("**PAIR IDENTITY: frozen (frontend `{fe}`, backend `{be}`).** Every check passes those two ids "
                    "on the command line -- the gate env you source names the develop pair, and a check against it "
                    "records a drift that BLOCKS this run: `SMOKE_GATE_FRONTEND_SERVICE={qfe} "
                    "SMOKE_GATE_BACKEND_SERVICE={qbe} bash {tool} check {run} <label>`.{tail}").format(
                fe=fe, be=be, qfe=shlex.quote(str(fe)), qbe=shlex.quote(str(be)), tool=PAIR_IDENTITY,
                run=shlex.quote(run), tail=tail)
        pr = contract.get("pr") or claim.get("pr") or "<pr>"
        gate = self.cfg.get("gate_cmd") or "smoke-pr-gate.sh"
        return ("**PAIR IDENTITY: NOT FROZEN -- do this before dispatching any lane.** A freeze made after a lane "
                "marker exists is recorded as late, and every lane already run is then redone. Take `frontendPreviewId` and "
                "`backendPreviewId` from `bash {gate} check {pr}` (the PR preview pair -- never the develop ids the "
                "gate env names) and run `SMOKE_GATE_FRONTEND_SERVICE=<frontendPreviewId> "
                "SMOKE_GATE_BACKEND_SERVICE=<backendPreviewId> bash {tool} start {run}`. If it refuses because the "
                "live pair does not serve this run's sourceSha, that is genuine: conclude BLOCKED rather than work "
                "around it (an unreadable read may simply be retried).{tail}").format(
                    gate=gate, pr=pr, tool=PAIR_IDENTITY, run=shlex.quote(run), tail=tail)

    def owner_status(self, receipt):
        """Only the host can read another task session's execution state."""
        if self.mode != "live":
            return None
        rc, out, _ = self._run(self.ncl + ["tasks", "get", "--id", receipt["row_id"],
                                         "--session", receipt["session_id"], "--settlement", "--json"], 20)
        doc = last_json_line(out) if rc is not None else None
        return doc.get("data") if isinstance(doc, dict) and doc.get("ok") is True else None


def _brief_value(value):
    """A value from a file the owner did not write, made safe to quote inline
    in a markdown brief: one line, no backticks, bounded."""
    return re.sub(r"[`\r\n]+", " ", str(value))[:200]


def frozen_terminal_verb(detail):
    """The gate verb a frozen verdict finishes with. Journals written before
    the verb was recorded carry it only in the failed check's wording."""
    if detail.get("terminalVerb") in TERMINAL_VERBS:
        return detail["terminalVerb"]
    if any(str(f).startswith("challenger-timeout:") for f in detail.get("failedChecks") or []):
        return "challenger-timeout"
    return "finish"


def safe_component(name):
    return isinstance(name, str) and bool(re.match(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$", name))


def tracker_number(field, value, repo):
    """The issue number a finding's `existingIssue` (N or "#N") or `issue`
    ("#N" or https://github.com/<repo>/issues/N) names, or None."""
    if field == "existingIssue" and isinstance(value, int) and not isinstance(value, bool):
        return value if value > 0 else None
    if not isinstance(value, str):
        return None
    m = re.fullmatch(r"#([1-9][0-9]{0,9})", value)
    if not m and field == "issue" and repo:
        m = re.fullmatch(r"https://github\.com/{}/issues/([1-9][0-9]{{0,9}})".format(re.escape(repo)), value,
                         re.IGNORECASE)
    return int(m.group(1)) if m else None


def issue_spec(run_dir, fid):
    """The owner's controller/issues/<fid>.json, or None when it is absent,
    unreadable or not an object."""
    if not safe_component(fid):
        return None
    doc, err = read_json_file(os.path.join(run_dir, "controller", "issues", "{}.json".format(fid)))
    return doc if not err and isinstance(doc, dict) else None


def issue_title(spec):
    title = spec.get("title") if isinstance(spec, dict) else None
    return title.strip() if isinstance(title, str) and title.strip() else None


def finding_tracker(finding, spec, repo):
    """The existing issue a finding names as its tracker: `existingIssue` or
    `issue` on the synthesis finding first, then on its issue file."""
    for source in (finding, spec):
        for field in ("existingIssue", "issue"):
            number = tracker_number(field, (source or {}).get(field), repo)
            if number:
                return number
    return None


def parse_synthesis_findings(doc):
    """(findings, problems): the synthesis' finding objects that have a
    non-empty string id -- the only shape any reader indexes, files or
    routes -- and one line for each `findings` value or object entry that is
    not that shape. A non-object entry is ignored."""
    raw = doc.get("findings") if isinstance(doc, dict) else None
    if raw is None:
        return [], []
    if not isinstance(raw, list):
        return [], ["synthesis findings is not a list"]
    findings, problems = [], []
    for i, f in enumerate(raw):
        if not isinstance(f, dict):
            continue
        if isinstance(f.get("id"), str) and f["id"]:
            findings.append(f)
        else:
            problems.append("finding entry {} has no string id".format(i))
    return findings, problems


def filed_finding_ids(synthesis_doc, markers):
    """The findings that get an issue obligation, in filing order: the
    synthesis' confirmed findings, then every lane marker's confirmedFindings."""
    out = []
    for f in parse_synthesis_findings(synthesis_doc)[0]:
        if f.get("confirmed") and f["id"] not in out:
            out.append(f["id"])
    for m in markers.values():
        for fid in (m["doc"] or {}).get("confirmedFindings") or []:
            if isinstance(fid, str) and fid not in out:
                out.append(fid)
    return out


def unrouted_findings(run, synthesis_doc, repo):
    """One reason per filed finding with nowhere to go: no tracker named and
    no issue file with a title."""
    findings = {f["id"]: f for f in parse_synthesis_findings(synthesis_doc)[0]}
    out = []
    for fid in filed_finding_ids(synthesis_doc, run.markers()):
        spec = issue_spec(run.dir, fid)
        if finding_tracker(findings.get(fid), spec, repo) or issue_title(spec):
            continue
        out.append("finding {fid}: confirmed with no tracker and no issue file -- set \"existingIssue\": <N> on it in "
                   "synthesis.json when an issue of {repo} already tracks it (open or closed), else write "
                   "controller/issues/{fid}.json with a title".format(fid=fid, repo=repo or "the repo"))
    return out


def publication_label(kind, slot):
    """`kind:slot` for a verdict post (PUBLICATION_SLOTS), else None."""
    return "{}:{}".format(kind, slot) if (kind, slot) in PUBLICATION_SLOTS else None


def known_design_issue(screen, repo):
    """The issue a critic screen names as already tracking a defect it saw
    unchanged in the baseline, or None."""
    if not isinstance(screen, dict) or screen.get("baseline") != "same":
        return None
    return tracker_number("existingIssue", screen.get("existingIssue"), repo)


def design_check_lines(critic, open_issues, repo, limit=12):
    """The root post's design-check bullets, at most `limit`. A
    baseline-identical screen whose named issue is in `open_issues` folds into
    one KNOWN line after the other screens, so the build's own findings lead;
    with no listing (None) nothing folds."""
    open_numbers = {i.get("number") for i in open_issues or [] if isinstance(i, dict)}
    lines, known = [], {}
    for s in critic.get("screens") or []:
        if not isinstance(s, dict):
            continue
        number = known_design_issue(s, repo)
        if number is not None and number in open_numbers:
            known.setdefault(number, []).append(str(s.get("screen")))
            continue
        lines.append("- {} · {} — {}".format(s.get("grade"), s.get("screen"), s.get("reason")))
    if known:
        lines = lines[:limit - 1] + ["- KNOWN · " + ", ".join(
            "{}#{} ({})".format(repo.split("/")[-1], n, ", ".join(names)) for n, names in known.items())]
    for note in critic.get("notes") or []:
        lines.append("- NOTE · {}".format(note))
    return lines[:limit]


def normalize_title(title):
    return " ".join(re.sub(r"[^a-z0-9]+", " ", str(title or "").lower()).split())


def gh_write_error(result, what):
    """The refusal text of a gh write, or None when it exited 0. A write's
    outcome is settled by the marker read-back, never by its exit code (a
    timed-out write may still have landed) -- but when the read-back finds
    nothing, gh's own stderr is the only line that says why (`could not add
    label: 'P3' not found`), so it is what the decision and alarm carry."""
    rc, _, err = result
    if rc == 0:
        return None
    text = " ".join(str(err or "").split())
    return "{} {}: {}".format(what, "timed out" if rc is None else "rc={}".format(rc), text or "no stderr")[:300]


def gh_gone(err):
    """True when a gh call that ran was answered 404/410: the object is not
    there, so re-reading it can never settle anything."""
    return not isinstance(err, NotStarted) and bool(re.search(r"HTTP (404|410)\b", str(err or "")))


def gh_refused(result):
    """True when a gh write ran to its exit and GitHub refused it outright: an
    `HTTP 4xx:` (go-gh HTTPError) or a `GraphQL:` error (GraphQLError), with
    nothing written behind it. A timeout, a 408/429 or 5xx, a rate limit or a
    GraphQL timeout may clear on retry, so it stays unknown -- as does a 422,
    which GitHub also answers for an endpoint it is temporarily throttling as
    spam."""
    rc, _, err = result
    text = str(err or "")
    if rc in (None, 0) or isinstance(err, NotStarted):
        return False
    if re.search(r"rate limit|too quickly|timed? ?out|try again|something went wrong", text, re.I):
        return False
    return bool(re.search(r"^HTTP 4(?!08|22|29)\d\d\b|^GraphQL: ", text, re.M))


def resolve_labels(wanted, repo_labels):
    """(kept, mapped, dropped) for an issue's labels against the repo's own.

    `gh issue create --label X` is refused outright when the repo has no X,
    and a refused create is an issue obligation that never settles -- the
    run cannot finish (an owner wrote `P3`, the repo's convention
    is `severity:p3`). So a label the repo lacks is dropped, never sent; a
    bare severity shorthand `P<n>` maps to the repo's `severity:p<n>` when
    that label exists. Matching is case-insensitive and sends the repo's own
    spelling. `smoke-finding` gets no exemption: a repo without it wedges the
    create the same way, so it is dropped too, and the title dedup then lists
    that repo's open issues unlabelled (_gh), since the marker bounds only
    one run's retries. repo_labels None = the listing failed:
    send the labels unchanged, and a refusal surfaces through the create's
    stderr."""
    if repo_labels is None:
        return list(wanted), [], []
    canon = {name.lower(): name for name in repo_labels}
    kept, mapped, dropped = [], [], []
    for label in wanted:
        name = canon.get(label.lower())
        m = re.match(r"^[Pp]([0-9])$", label)
        if name is None and m:
            name = canon.get("severity:p" + m.group(1))
            if name is not None:
                mapped.append("{}->{}".format(label, name))
        if name is None:
            dropped.append(label)
        elif name not in kept:
            kept.append(name)
    return kept, mapped, dropped


# ---------------------------------------------------------------------------
# inputs


class GateView:
    """Read-only view over the PR gate's state dir."""

    def __init__(self, state_dir):
        self.dir = state_dir
        self.pr_states = {}
        self.errors = []
        self.error_prs = set()
        if not state_dir or not os.path.isdir(state_dir):
            raise ControllerError("gate state dir {!r} is not a directory".format(state_dir))
        for name in sorted(os.listdir(state_dir)):
            m = re.match(r"^pr-(\d+)-state\.json$", name)
            if not m:
                continue
            doc, err = read_json_file(os.path.join(state_dir, name))
            if err or not isinstance(doc, dict):
                self.errors.append("{}: {}".format(name, err or "not an object"))
                self.error_prs.add(int(m.group(1)))
                continue
            self.pr_states[int(m.group(1))] = doc

    def active_claims(self):
        """runId -> {pr, sha, deadline}"""
        out = {}
        for pr, st in self.pr_states.items():
            run = st.get("activeRunId")
            if run:
                # activeLeaseOwner is the claim's owner token (poll writes it
                # with the slot, smoke-pr-gate.sh:5375-5379); live reads it
                # only to recover a claim whose wake was lost.
                out[run] = {"pr": pr, "sha": st.get("activeSha"), "deadline": st.get("challengerDeadline"),
                            "disposition": st.get("challengerDisposition"), "owner": st.get("activeLeaseOwner"),
                            "claimant": st.get("activeClaimant"), "startedAt": st.get("challengerStartedAt"),
                            "provisional": st.get("challengerProvisionalDeadline"),
                            "freezeProbe": st.get("activeFreezeProbe")}
        return out

    def note_challenger_start(self, run_id, deadline, started_at, provisional):
        """Carry a `challenger-start` the gate just committed into this fire's
        snapshot, so the post rendered later in the same fire names the
        deadline the gate now holds rather than the provisional one read at
        the start of the fire."""
        for st in self.pr_states.values():
            if st.get("activeRunId") == run_id:
                st["challengerDeadline"] = deadline
                st["challengerStartedAt"] = started_at
                st["challengerProvisionalDeadline"] = provisional

    def run_verdict(self, run_id):
        doc, err = read_json_file(os.path.join(self.dir, "runs", run_id, "verdict.json"))
        if err == "missing":
            return None
        if err:
            return {"error": err}
        return doc

    def finish_state(self, run_id, verdict_doc):
        """Has the gate's `finish` COMPLETED for this run, not just written
        verdict.json? The gate writes verdict.json first (smoke-pr-gate.sh:
        4160-4176), then suspend/publish/hold/ledger, and only then clears the
        slot and records completedRunId/completedVerdict/completedVerdictDigest
        in one state write (:4557-4563). So:
          "held"      the slot is still this run's: finish is partial;
          "complete"  the completed state names this run and agrees with
                      verdict.json (verdict, and digest when recorded);
          "unknown"   neither: a successor overwrote the receipt, or the slot
                      moved without one."""
        for st in self.pr_states.values():
            if st.get("activeRunId") == run_id:
                return "held"
        for st in self.pr_states.values():
            if st.get("completedRunId") != run_id:
                continue
            if st.get("completedVerdict") not in (None, verdict_doc.get("verdict")):
                return "unknown"
            digest = st.get("completedVerdictDigest")
            if digest:
                try:
                    with open(os.path.join(self.dir, "runs", run_id, "verdict.json"), "rb") as fh:
                        raw = fh.read()
                except OSError:
                    return "unknown"
                # verdict_digest hashes the compact payload; the file holds it
                # plus one newline (smoke-pr-gate.sh:205-211, :4170).
                if hashlib.sha256(raw.rstrip(b"\n")).hexdigest() != digest:
                    return "unknown"
            return "complete"
        return "unknown"

    def pr_verdict(self, pr):
        doc, _ = read_json_file(os.path.join(self.dir, "pr-{}-verdict.json".format(pr)))
        return doc

    def pr_for_run(self, run_id):
        for pr, st in self.pr_states.items():
            if run_id in (st.get("activeRunId"), st.get("completedRunId")):
                return pr
        return smoke_run_id.pr_number(run_id)


class RunView:
    """Read-only view over one run directory."""

    def __init__(self, run_root, run_id):
        self.run_id = run_id
        # Set by the controller for a run whose challenger files last: the
        # filing it journaled, {} for none. None: read the file as it is.
        self.filing = None
        self.dir = os.path.join(run_root, run_id) if run_root else None
        self.exists = bool(self.dir) and os.path.isdir(self.dir)
        self.contract, self.contract_error = (None, "missing")
        if self.exists:
            self.contract, self.contract_error = read_json_file(os.path.join(self.dir, "completion-contract.json"))

    def path(self, rel):
        return os.path.join(self.dir, rel)

    def has(self, rel):
        return self.exists and nonempty_file(self.path(rel))

    # THREE-VALUED READS (PR #1066's closing review). `exists`,
    # has() and nonempty_file answer False both for "not there" and for "could
    # not look", and nothing may be CONCLUDED from the second: one fire where
    # the run dir was invisible (a mount blip, EACCES, a mis-pointed
    # --run-root) timed a run out BLOCKED "no disposition" over a disposition
    # that was on disk. The two-valued reads stay for everything that only
    # WAITS on a False (a later fire looks again); what can conclude is gated
    # by these -- see Controller._hold_blind for where each one is enforced.

    def visibility(self, expected):
        """present | absent | blind for the run directory itself.

        `expected` is the controller's own proof that the directory exists: it
        wrote a brief into it (Controller._run_dir_expected). ENOENT under a
        readable run root is `absent` only without that proof; every other
        failure to look -- the root unreadable, EACCES, not a directory -- and
        ENOENT for a directory the controller itself wrote into are `blind`."""
        if not self.dir:
            return "absent"
        try:
            st = os.stat(self.dir)
        except FileNotFoundError:
            root = os.path.dirname(self.dir)
            if not (os.path.isdir(root) and os.access(root, os.R_OK | os.X_OK)):
                return "blind"
            return "blind" if expected else "absent"
        except OSError:
            return "blind"
        if not stat.S_ISDIR(st.st_mode) or not os.access(self.dir, os.R_OK | os.X_OK):
            return "blind"
        return "present"

    def file_state(self, rel):
        """present | absent | blind for one file in a run directory already
        known visible. `present` has exactly has()'s meaning (a regular,
        non-symlinked, non-empty file -- a link is never evidence,
        nonempty_file); `absent` is a POSITIVE observation that there is none;
        any other failure to look (EACCES on a parent, EIO) is `blind`."""
        try:
            st = os.lstat(self.path(rel))
        except FileNotFoundError:
            return "absent"
        except OSError:
            return "blind"
        return "present" if stat.S_ISREG(st.st_mode) and st.st_size > 0 else "absent"

    def sight(self, expected):
        """(present | absent | blind, detail) for the WHOLE run tree: the one
        answer every verdict is gated on (Controller.pre_finish). A verdict
        reads the contract, synthesis.json, the identity record, the lane
        markers, the disposition and whatever the barrier walks, and each of
        those reads turns "could not look" into a failed check or a missing
        disposition; gating every one of them at its own site is the pattern
        that produced this bug four times. Instead a run is `present` only when
        its directory is visible and every directory in it can be listed and
        every regular file in it opened. Symlinks are not followed (never
        evidence). An entry that vanishes mid-walk is an atomic replace, not
        blindness. Live PR runs are a few hundred files (674 in 45
        directories at the largest), so the walk is cheap."""
        seen = self.visibility(expected)
        if seen != "present":
            return seen, {"path": self.dir}
        stack = [self.dir]
        while stack:
            d = stack.pop()
            try:
                entries = list(os.scandir(d))
            except FileNotFoundError:
                continue
            except OSError as exc:
                return "blind", {"path": d, "error": str(exc)[:200]}
            for ent in entries:
                try:
                    if ent.is_dir(follow_symlinks=False):
                        stack.append(ent.path)
                        continue
                    if not ent.is_file(follow_symlinks=False):
                        continue
                    fd = os.open(ent.path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
                    os.close(fd)
                except FileNotFoundError:
                    continue
                except OSError as exc:
                    return "blind", {"path": ent.path, "error": str(exc)[:200]}
        return "present", {}

    def isdir(self, rel):
        return self.exists and os.path.isdir(self.path(rel))

    def no_lane_marker(self):
        """True only on a positive look: the markers directory is gone or holds
        no marker. A marker is what says a lane finished; an evidence file can
        be an unfinished attempt, and an unreadable directory says nothing."""
        try:
            return not any(n.endswith(".json") for n in os.listdir(self.path("markers")))
        except FileNotFoundError:
            return True
        except OSError:
            return False

    def required_lanes(self):
        c = self.contract or {}
        return [m for m in c.get("requiredLaneMarkers") or [] if isinstance(m, str)]

    def expected_generation(self, lane_id):
        for entry in (self.contract or {}).get("lanes") or []:
            if isinstance(entry, dict) and entry.get("id") == lane_id:
                return int(entry.get("generation") or 1)
        return 1

    def markers(self):
        out = {}
        for rel in self.required_lanes():
            lane = os.path.basename(rel)[:-5] if rel.endswith(".json") else os.path.basename(rel)
            doc, err = read_json_file(self.path(rel)) if self.exists else (None, "missing")
            out[lane] = {"rel": rel, "doc": doc if not err else None, "error": err}
        return out

    def challenge_complete(self):
        if self.filing is not None:
            return self.filing or None
        doc, err = read_json_file(self.path("challenger/challenge.complete.json")) if self.exists else (None, "missing")
        return doc if not err else None

    def filed(self):
        return bool(self.filing) if self.filing is not None else self.has("challenger/disposition.md")

    def read_filing(self, sha, deadline=None):
        """(what the challenger filed for this run and commit, None), or (None,
        why it doesn't count). Both files have to be there, written by the
        deadline by their own times. (None, None): neither is there."""
        rels = ("challenger/disposition.md", "challenger/challenge.complete.json")
        absent = [rel for rel in rels if not self.has(rel)]
        if absent:
            return None, "{} is missing".format(absent[0]) if len(absent) == 1 else None
        doc, err = read_json_file(self.path(rels[1]))
        if err or not isinstance(doc, dict):
            return None, "{}: {}".format(rels[1], err or "not an object")
        for key, want in (("runId", self.run_id), ("sourceSha", sha)):
            if doc.get(key) != want:
                return None, "{} is {}, not {}".format(key, str(doc.get(key))[:80], want)
        try:  # after the read, so a file replaced meanwhile shows its new time
            written = max(os.stat(self.path(rel)).st_mtime for rel in rels)
        except OSError as exc:
            return None, "unreadable: {}".format(exc)
        if deadline and written > deadline.timestamp():
            return None, "written at {}, after the deadline {}".format(
                iso(dt.datetime.fromtimestamp(written, dt.timezone.utc)), iso(deadline))
        return {k: doc.get(k) for k in ("disposition", "dissents", "lanes")}, None

    def challenger_blocked(self):
        challenge = self.challenge_complete()
        return isinstance(challenge, dict) and challenge.get("disposition") == "BLOCKED"

    def reviews(self):
        """{lane: the challenger's status for it, or None} for every declared
        lane. A row for an older generation judged evidence that was redone."""
        challenge = self.challenge_complete()
        rows = challenge.get("lanes") if isinstance(challenge, dict) else None
        out = {lane: None for lane in self.markers()}
        for row in rows if isinstance(rows, list) else []:
            lane = row.get("lane") if isinstance(row, dict) else None
            if isinstance(lane, str) and lane in out and row.get("status") in REVIEW_STATUSES and \
                    row.get("generation", 1) == self.expected_generation(lane) and out[lane] in (None, "supported"):
                out[lane] = row["status"]  # of two rows that disagree, the doubt counts
        return out

    def synthesis(self):
        if not self.exists:
            return None, "missing"
        return read_json_file(self.path("synthesis.json"))

    def last_identity_check(self):
        if not self.has("coordinator/identity-checks.ndjson"):
            return None
        try:
            with open(self.path("coordinator/identity-checks.ndjson"), "rb") as fh:
                lines = [ln for ln in fh.read().decode("utf-8", "replace").splitlines() if ln.strip()]
            return json.loads(lines[-1]) if lines else None
        except (OSError, ValueError):
            return {"verdict": "unreadable"}

    def barrier(self, phase):
        if not self.exists:
            return {"ready": False, "missing": ["<run dir>"], "invalid": []}
        if BARRIER_OVERRIDE is not None:
            return BARRIER_OVERRIDE(self.dir, phase)
        doc, err = run_read_only(["bash", BARRIER, self.dir, phase])
        if err or not isinstance(doc, dict):
            return {"ready": False, "missing": [], "invalid": ["barrier"], "invalidReasons": ["barrier did not run: {}".format(err)]}
        return doc


# ---------------------------------------------------------------------------
# verdict validation (no false clear)


def dissent_inventory(challenge):
    """(ids, error). The challenger's own list of dissent ids is authoritative;
    the synthesis' list is never taken as complete. A non-CLEAR challenger
    without a readable inventory fails closed."""
    raw = challenge.get("dissents")
    clear = challenge.get("disposition") == "CLEAR"
    if raw is None:
        if clear:
            return [], None
        return [], "challenger {} with no dissent inventory (challenge.complete.json dissents[])".format(
            challenge.get("disposition"))
    if not isinstance(raw, list):
        return [], "challenger dissent inventory is not a list"
    ids = []
    for item in raw:
        did = item.get("id") if isinstance(item, dict) else item
        if not isinstance(did, str) or not did.strip():
            return [], "challenger dissent inventory has an entry with no id"
        if did in ids:
            return [], "challenger dissent inventory repeats id {}".format(did)
        ids.append(did)
    if not clear and not ids:
        return [], "challenger {} with an empty dissent inventory".format(challenge.get("disposition"))
    return ids, None


def read_live_hold(path, run_id):
    """(hold, error) for the develop hold file at `path`, as `run_id` sees it.

    hold is the record when it is another run's HUMAN_DECISION, else None.
    error is set when the file is present but cannot be read or classified:
    the caller refuses GO on it, because a GO finish deletes that file."""
    if not path:
        return None, None
    doc, err = read_json_file(path)
    if err == "missing" and not os.path.lexists(path):
        return None, None
    if err == "missing":
        return None, "hold file {} is a dangling link".format(path)
    if err:
        return None, "hold file {} {}".format(path, err)
    if not isinstance(doc, dict) or not isinstance(doc.get("runId"), str) or not doc["runId"]:
        return None, "hold file {} names no runId".format(path)
    human = doc.get("verdict") == "HUMAN_DECISION" or doc.get("reason") == "needs_human_decision"
    if not human and doc.get("verdict") != "NO_GO":
        return None, "hold file {} has verdict {!r}, neither NO_GO nor HUMAN_DECISION".format(path, doc.get("verdict"))
    if not human or doc["runId"] == run_id:
        return None, None
    return doc, None


def hold_checks(run, doc, hold):
    """(failed_checks, carried_run_id) for a GO synthesis `doc` under the live
    hold read by read_live_hold. Both empty when no hold is in scope."""
    held, hold_err = hold if hold else (None, None)
    if hold_err:
        return ["live hold unreadable: {} (GO refused: an unreadable hold is never absent)".format(hold_err)], None
    if not held:
        return [], None
    rid = held["runId"]
    hd = doc.get("holdDisposition") if isinstance(doc, dict) else None
    named = hd.get("runId") if isinstance(hd, dict) else None
    disposition = hd.get("disposition") if isinstance(hd, dict) else None
    if named != rid or disposition not in HOLD_DISPOSITIONS:
        return ["live hold {} not dispositioned (holdDisposition must name runId {} as {}; it has runId={!r} "
                "disposition={!r})".format(rid, rid, "|".join(HOLD_DISPOSITIONS), named, disposition)], None
    if disposition == "carried":
        return [], rid
    if not safe_run_relative(run.dir, hd.get("evidence")):
        return ["live hold {} not dispositioned ({} needs evidence naming a nonempty file inside the run, got "
                "{!r})".format(rid, disposition, hd.get("evidence"))], None
    return [], None


def is_closed(run, value):
    return isinstance(value, str) and bool(CLOSED_DISPOSITION.match(value)) and (
        not value.startswith("refuted:") or bool(safe_run_relative(run.dir, value[len("refuted:"):])))


def gap_dispositions(doc):
    return {g.get("lane"): g.get("disposition") for g in (doc or {}).get("gaps") or [] if isinstance(g, dict)}


def unanswered_checks(run, doc):
    """{lane: the challenger's status or None} for every check that still
    forbids a GO: no `supported` row, and no closed answer in the synthesis."""
    gaps = gap_dispositions(doc)
    return {lane: status for lane, status in run.reviews().items()
            if status != "supported" and not is_closed(run, gaps.get(lane))}


def validate_synthesis(run, claim_sha, pr_head, synthesis_barrier, identity, hold=None, repo=None, files_last=False):
    """Returns (verdict, failed_checks). GO only when every check passes.
    `hold` is read_live_hold's answer for this run (None: no hold file).
    `files_last`: the challenger was called after the last check, so every
    check owes a second look."""
    doc, err = run.synthesis()
    if err:
        return "BLOCKED", ["synthesis.json {}".format(err)]
    failed = []
    if not isinstance(doc, dict) or doc.get("schemaVersion") != 1:
        return "BLOCKED", ["synthesis.json is not schemaVersion 1"]
    proposed = doc.get("verdict")
    if proposed not in VERDICTS:
        return "BLOCKED", ["synthesis.json verdict {!r} is not a legal verdict".format(proposed)]
    contract_sha = (run.contract or {}).get("sourceSha")
    # Binding checks apply to every verdict: a stale synthesis is BLOCKED
    # whatever it proposes.
    if doc.get("runId") != run.run_id:
        failed.append("runId: synthesis names {!r}, run is {!r}".format(doc.get("runId"), run.run_id))
    shas = {"synthesis": doc.get("sourceSha"), "contract": contract_sha, "claim": claim_sha}
    if not all(isinstance(v, str) and SHA_RE.match(v) for v in shas.values()) or len(set(shas.values())) != 1:
        failed.append("sourceSha binding: {}".format(shas))
    if pr_head is None:
        failed.append("pr head unverified (no current PR head supplied)")
    elif pr_head != claim_sha:
        failed.append("pr head {} moved off the frozen sha {}".format(pr_head, claim_sha))
    gens = doc.get("laneGenerations") if isinstance(doc.get("laneGenerations"), dict) else {}
    for lane in run.markers():
        want = run.expected_generation(lane)
        if gens.get(lane) != want:
            failed.append("evidence generation: lane {} synthesis={} contract={}".format(lane, gens.get(lane), want))
    failed.extend(unrouted_findings(run, doc, repo))
    if failed:
        return "BLOCKED", failed
    if proposed != "GO":
        return proposed, []

    # GO-only checks: readiness, identity, and a closed disposition for every
    # gap, confirmed finding and dissent the controller enumerates itself.
    if not synthesis_barrier.get("ready"):
        failed.append("synthesis barrier not ready: missing={} invalid={}".format(
            synthesis_barrier.get("missing"), synthesis_barrier.get("invalid")))
    if not identity or identity.get("verdict") != "ok":
        failed.append("pair identity not ok (last check: {})".format((identity or {}).get("verdict", "none")))

    def closed(value):
        return is_closed(run, value)

    gap_disp = gap_dispositions(doc)
    findings, shape_problems = parse_synthesis_findings(doc)
    failed.extend(shape_problems)
    finding_disp = {f["id"]: f for f in findings}
    confirmed_ids = set()
    for lane, m in run.markers().items():
        status = (m["doc"] or {}).get("status")
        if status not in PASS_STATUSES and not closed(gap_disp.get(lane)):
            failed.append("gap: lane {} is {} with no closed disposition".format(lane, status or m["error"]))
        for fid in (m["doc"] or {}).get("confirmedFindings") or []:
            confirmed_ids.add(fid)
    for lane, status in unanswered_checks(run, doc).items() if files_last else ():
        failed.append("gap: lane {} is {} by the challenger with no closed disposition".format(
            lane, status or "unchallenged"))
    for fid, f in finding_disp.items():
        if f.get("blocking") or f.get("confirmed"):
            confirmed_ids.add(fid)
    for fid in sorted(confirmed_ids, key=str):
        f = finding_disp.get(fid) or {}
        if not closed(f.get("disposition")):
            failed.append("finding {} has no closed disposition".format(fid))
    challenge = run.challenge_complete()
    if challenge is None:
        failed.append("challenger outcome not machine-readable (challenger/challenge.complete.json missing)")
    else:
        inventory, inv_err = dissent_inventory(challenge)
        if inv_err:
            failed.append(inv_err)
        dissent_disp = {}
        for d in doc.get("dissents") or []:
            if isinstance(d, dict) and isinstance(d.get("id"), str):
                dissent_disp.setdefault(d["id"], d.get("disposition"))
        for did in inventory:
            if not closed(dissent_disp.get(did)):
                failed.append("dissent {} has no closed disposition".format(did))
    hold_failed, carried = hold_checks(run, doc, hold)
    failed.extend(hold_failed)
    if failed:
        return "BLOCKED", failed
    if carried:
        # Recorded as a check so the journal, decisions and verdict post all
        # say why a GO synthesis finished HUMAN_DECISION.
        return "HUMAN_DECISION", ["live hold {} carried: GO finishes HUMAN_DECISION and the hold is re-raised "
                                  "under this run".format(carried)]
    return "GO", []


# ---------------------------------------------------------------------------
# the step engine


class Controller:
    def __init__(self, args, journal, gate, effects, now, fire):
        self.args = args
        self.journal = journal
        self.gate = gate
        self.effects = effects
        self.live = effects.mode == "live"
        self.now = now
        self.fire = fire
        self.decisions = []
        self.alarms = []
        self.step_errors = []  # steps whose outcome was not on the allowlist
        self.owner_wakes = []
        self.owner_cutover = self._load_json_arg(getattr(args, "owner_dispatch_cutover_json", None), None)
        if self.owner_cutover is not None:
            if not isinstance(self.owner_cutover, dict) or not isinstance(self.owner_cutover.get("enabled"), bool) or \
                    not isinstance(self.owner_cutover.get("legacyRuns"), list):
                raise ControllerError("owner dispatch cutover must declare enabled and enumerate legacyRuns")
            if not self.owner_cutover["enabled"]:
                self.owner_cutover = None
        # Obligation keys whose intent THIS process journaled and has not yet
        # attempted. Never inferred from the journal: an intent that existed
        # when the process started may have been attempted by a fire that died
        # (same fire id or not), so it always goes through reconciliation.
        self.planned = set()
        self.fire_sends = {}
        self.driven = set()  # send keys already driven this fire (settled at most once)
        # A receipt is a status string, or {status, at} carrying the host's
        # delivered_at, which anchors the challenger's window to the root's
        # actual delivery.
        receipts = self._load_json_arg(args.receipts_json, {})
        receipts = receipts if isinstance(receipts, dict) else {}
        self.receipts = {mid: (r.get("status") if isinstance(r, dict) else r) for mid, r in receipts.items()}
        self.receipt_at = {mid: r["at"] for mid, r in receipts.items()
                           if isinstance(r, dict) and isinstance(r.get("at"), str) and r["at"]}
        self.tasks = self._load_json_arg(args.tasks_json, [])
        self.pr_heads = {str(k): v for k, v in self._load_json_arg(args.pr_heads_json, {}).items()}
        self.poll = self._load_json_arg(args.poll_json, None)
        # Read from the environment, never from an argument: it is the variable
        # every gate verb this process spawns inherits, so the file judged here
        # is the file that verb's `finish` raises or deletes.
        self.hold_path = os.environ.get(HOLD_FILE_ENV) or None
        self.ledger_path = os.environ.get(HANDOFF_LEDGER_ENV) or None
        self.queued_alarms = self._load_alarm_queue(getattr(args, "alarm_queue_dir", None))
        # Cutover (live only): runs the gate had claimed when this controller
        # first went live. They finish under the legacy coordinator; this
        # controller never records, steps, stamps or finishes them.
        self.legacy = set()
        if self.live:
            cut = self._load_json_arg(getattr(args, "cutover_json", None), None)
            if not isinstance(cut, dict) or not isinstance(cut.get("legacyRuns"), list):
                raise ControllerError("live mode needs a readable --cutover-json {legacyRuns:[...]} -- refusing to "
                                      "guess which claimed runs belong to the legacy coordinator")
            self.legacy = {r for r in cut["legacyRuns"] if isinstance(r, str)}

    def live_hold(self, run_id):
        """read_live_hold for this run, read afresh on every call.

        Out of scope only for a run the GATE classified as an ordinary PR:
        the gate's finish touches the hold only for a freeze PR, and its live
        wake's isFreezePr is read off the frozen head commit itself. That
        exemption needs a live gate wake, or (a claim recovered after the wake
        was lost) the gate state's own classification, for the sha the gate
        still has claimed. Anything else counts as a freeze PR -- shadow's
        synthesized wake guesses from the branch name, which an author
        chooses."""
        ob = self.obligations().get(obligation_key(run_id, "run", "claim")) or {}
        d = ob.get("detail") or {}
        if self.live and d.get("isFreezePr") is False and d.get("origin") in ("poll-wake", "poll-reclaim", "recovered") \
                and not (d.get("wake") or {}).get("shadowSynthesized") and d.get("sha") \
                and d.get("sha") == (self.gate.active_claims().get(run_id) or {}).get("sha"):
            return None, None
        return read_live_hold(self.hold_path, run_id)

    @staticmethod
    def _load_json_arg(path, default):
        if not path:
            return default
        doc, err = read_json_file(path)
        if err:
            raise ControllerError("input {} {}".format(path, err))
        return doc

    # -- journal/decision primitives ----------------------------------------

    def obligations(self):
        return self.journal.obligations()

    def publish_barrier(self, run_id, phase, barrier):
        """Put this fire's barrier answer where the OWNER can read it, or take
        a stale one away once the phase passes. Not an obligation: it carries
        no promise, it is a mirror of a check that is re-run every fire. Shadow
        refuses it like every other run-tree write."""
        self.effects.perform({"type": "barrier_report", "runId": run_id, "phase": phase,
                              "barrier": None if barrier is None else {
                                  "at": iso(self.now), "phase": phase,
                                  "ready": bool(barrier.get("ready")),
                                  "missing": barrier.get("missing") or [],
                                  "invalid": barrier.get("invalid") or [],
                                  "invalidReasons": barrier.get("invalidReasons") or []}})

    def record(self, run_id, kind, slot, state, attempt=None, detail=None):
        rec = {"at": iso(self.now), "fire": self.fire, "runId": run_id, "kind": kind, "slot": slot,
               "key": obligation_key(run_id, kind, slot), "state": state, "mode": self.effects.mode}
        if attempt:
            rec["attempt"] = attempt
        if detail:
            rec["detail"] = detail
        return self.journal.append(rec)

    def _load_alarm_queue(self, qdir):
        """Gate alarm wakes the live worker queued (wrapper/alarms/*.json).
        An unreadable entry refuses the fire: dropping it would lose a one-shot
        alarm the gate has already latched."""
        if not qdir:
            return []
        out = []
        for name in sorted(os.listdir(qdir)):
            if not name.endswith(".json"):
                continue
            doc, err = read_json_file(os.path.join(qdir, name))
            wake = doc.get("data") if isinstance(doc, dict) else None
            if err or not isinstance(wake, dict) or not wake.get("trigger"):
                raise ControllerError("queued gate alarm {} unreadable: {}".format(name, err or "no data.trigger"))
            out.append(wake)
        return out

    def decide(self, run_id, phase, dtype, cls, reason, **extra):
        d = {"at": iso(self.now), "fire": self.fire, "runId": run_id, "phase": phase, "type": dtype,
             "class": cls, "reason": reason, "mode": self.effects.mode}
        d.update(extra)
        self.decisions.append(d)
        # Appended and fsync'd as it is made, so a fire killed mid-way still
        # leaves the decisions it reached (the shadow's whole output).
        append_decision(self.journal.dir, d)
        return d

    def ensure_alarm(self, run_id, trigger, fingerprint, detail, slot=None, hint=None, thread_key=None,
                     publication=None):
        """The ONLY way an alarm is raised.

        1. Its send obligation is JOURNALED first, unconditionally: an intent
           at attempt 0 (no message id minted yet), outside every budget. A
           caller that is about to terminalize a source calls this first, so
           no terminal state is ever written without its alarm on record.
        2. Delivery is a separate step (send()), metered by the ALARM lane of
           the budget -- its own per-fire slots, and its own helper budget id
           (<runId>.alarms), so ordinary sends cannot starve it. A delivery
           the lane refuses this fire rolls to the next, where open alarms are
           drained before any run is stepped.
        Called on EVERY fire its condition holds, and never gated on a flag:
        the obligation, not a flag, is what settles it. True when raised now.
        `publication` names the verdict post (PUBLICATION_SLOTS) the alarm is
        about: such an alarm is publication too, so its own delivery never
        holds or blocks the verdict either (pre_finish)."""
        slot = slot or "alarm:" + fingerprint
        key = obligation_key(run_id, "send", slot)
        raised = key not in self.obligations()
        if raised:
            self.alarms.append({"trigger": trigger, "runId": run_id, "fingerprint": fingerprint, "detail": detail})
            self.decide(run_id, None, "alarm", "mechanical", trigger, fingerprint=fingerprint, detail=detail)
            rec = {"fingerprint": fingerprint, "hint": hint or {"trigger": trigger, "detail": detail}, "alarm": True}
            if thread_key:
                rec["threadKey"] = thread_key
            if publication:
                rec["publicationOf"] = publication
            crash_point("before-intent", "send", slot)
            self.record(run_id, "send", slot, "intent", None, rec)
            crash_point("after-journal", "send", slot)
        if key not in self.driven:
            self.send(run_id, "alarm", slot)
        return raised

    # -- effects ------------------------------------------------------------

    def _budget_refusal(self, run_id, fingerprint, lane):
        """(scope, reason) or None, within one LANE (alarm or ordinary): each
        lane has the helper's limits on its own, so the two never starve each
        other. scope `fire` clears next fire; `run` and `fingerprint` never."""
        obs = [o for o in self.obligations().values()
               if o["runId"] == run_id and o["kind"] == "send" and is_alarm_send(run_id, o["slot"]) == lane]
        sent_attempts = sum(o["attempt"] for o in obs)
        if self.fire_sends.get((run_id, lane), 0) >= BUDGET_PER_FIRE:
            return "fire", "per-fire budget {} reached".format(BUDGET_PER_FIRE)
        if sent_attempts >= BUDGET_PER_RUN:
            return "run", "per-run budget {} reached".format(BUDGET_PER_RUN)
        if fingerprint:
            same = [o for o in obs if o["detail"].get("fingerprint") == fingerprint]
            if sum(o["attempt"] for o in same) >= BUDGET_PER_FINGERPRINT:
                return "fingerprint", "per-fingerprint budget {} reached for {}".format(BUDGET_PER_FINGERPRINT,
                                                                                         fingerprint)
        return None

    def _budget_refused(self, run_id, phase, slot, attempt, scope, reason):
        """Over budget: no delivery. A per-fire refusal waits for the next fire
        (an alarm's journaled intent stays open and is drained first). A
        per-run or per-fingerprint one never clears, so the obligation goes
        failed_terminal -- which permits only finish BLOCKED (spec rev 3),
        except for a verdict post (PUBLICATION_SLOTS) -- and, for an ordinary
        send, its alarm is journaled BEFORE that."""
        self.decide(run_id, phase, "alarm", "mechanical", "controller_send_budget", slot=slot, detail=reason)
        if scope == "fire":
            if not is_alarm_send(run_id, slot):
                self.alarms.append({"trigger": "controller_send_budget", "runId": run_id, "detail": reason,
                                    "slot": slot})
            return "budget"
        key = obligation_key(run_id, "send", slot)
        if not is_alarm_send(run_id, slot):
            self.ensure_alarm(run_id, "controller_send_budget", "send-budget:{}".format(key[:12]),
                              {"slot": slot, "reason": reason}, publication=publication_label("send", slot))
        self.record(run_id, "send", slot, "failed_terminal", attempt or None,
                    {"reason": "controller_send_budget: {}".format(reason)})
        return "failed_terminal"

    def _effect_failed(self, run_id, kind, slot, attempt, result, trigger):
        """A failed/unknown effect leaves the SAME attempt open (its re-run is
        idempotent: enqueue-send replays by id, GitHub searches its marker).
        MAX_EFFECT_FAILURES in a row make it terminal."""
        ob = self.obligations().get(obligation_key(run_id, kind, slot)) or {"detail": {}}
        n = int(ob["detail"].get("effectFailures") or 0) + 1
        detail = {"effectFailures": n, "outcome": result.get("outcome"), "error": result.get("error")}
        if n >= MAX_EFFECT_FAILURES:
            # Alarm intent BEFORE the terminal record: a kill between the two
            # re-runs this path next fire (the obligation is still open),
            # never a terminal state with no alarm behind it.
            if not is_alarm_send(run_id, slot):
                self.ensure_alarm(run_id, trigger, "{}:{}".format(trigger, obligation_key(run_id, kind, slot)[:12]),
                                  {"slot": slot, "error": result.get("error")}, publication=publication_label(kind, slot))
            self.record(run_id, kind, slot, "failed_terminal", attempt, dict(detail, reason="{} failures".format(n)))
            return "failed_terminal"
        self.record(run_id, kind, slot, "intent", attempt, detail)
        return "intent"

    def _send_exhausted(self, run_id, slot, key, attempt):
        if not is_alarm_send(run_id, slot):
            self.ensure_alarm(run_id, "controller_send_failed", "send-failed:{}".format(key[:12]),
                              {"slot": slot, "attempts": attempt}, publication=publication_label("send", slot))
        self.record(run_id, "send", slot, "failed_terminal", attempt, {"reason": "{} attempts failed".format(attempt)})
        return "failed_terminal"

    def send(self, run_id, phase, slot, fingerprint=None, hint=None, thread_key=None):
        """Chat send obligation with attempt-scoped ids and receipt recovery."""
        key = obligation_key(run_id, "send", slot)
        self.driven.add(key)
        ob = self.obligations().get(key)
        if ob and ob["state"] in TERMINAL_OK | {"abandoned", "failed_terminal"}:
            return ob["state"]
        attempt = ob["attempt"] if ob else 0
        if ob and ob["state"] == "failed" and attempt >= MAX_SEND_ATTEMPTS:
            # Killed between journaling the last attempt's failed receipt and
            # its failed_terminal: finish that path, never a new attempt.
            return self._send_exhausted(run_id, slot, key, attempt)
        if ob and ob["state"] == "enqueued":
            mid = send_id(key, attempt)
            receipt = self.receipts.get(mid)
            if receipt == "delivered":
                detail = {"messageId": mid}
                if mid in self.receipt_at:
                    detail["deliveredAt"] = self.receipt_at[mid]
                self.record(run_id, "send", slot, "delivered", attempt, detail)
                return "delivered"
            if receipt != "failed":
                # A missing receipt is ambiguous and waits; only a definitive
                # failed receipt advances the attempt.
                self.decide(run_id, phase, "wait", "wait", "awaiting delivery receipt", slot=slot, messageId=mid)
                return "enqueued"
            self.record(run_id, "send", slot, "failed", attempt, {"messageId": mid, "receipt": "failed"})
            if attempt >= MAX_SEND_ATTEMPTS:
                return self._send_exhausted(run_id, slot, key, attempt)
            ob = self.obligations().get(key)
        lane = is_alarm_send(run_id, slot)
        if ob:
            # An intent (a replayed attempt, or a journaled alarm) carries its
            # journaled payload; otherwise the caller's wins where it gave one.
            replay = ob["state"] == "intent"
            if replay or hint is None:
                hint = ob["detail"].get("hint", hint)
            if replay or thread_key is None:
                thread_key = ob["detail"].get("threadKey", thread_key)
            if replay or fingerprint is None:
                fingerprint = ob["detail"].get("fingerprint", fingerprint)
        if ob and ob["state"] == "intent" and attempt > 0:
            # Latest record is the intent itself, so no outcome was journaled:
            # killed between intent and enqueue. The helper is idempotent on
            # key#attempt (INSERT ... ON CONFLICT(id) DO NOTHING + read-back),
            # so re-running the SAME attempt is safe and is not a new send.
            next_attempt = attempt
        else:
            # A new attempt: nothing yet, a definitive failed receipt, or a
            # journaled alarm (intent at attempt 0) not yet delivered.
            next_attempt = attempt + 1
            refusal = self._budget_refusal(run_id, fingerprint, lane)
            if refusal:
                return self._budget_refused(run_id, phase, slot, attempt, *refusal)
            detail = {}
            if not ob:
                if fingerprint:
                    detail["fingerprint"] = fingerprint
                if hint:
                    detail["hint"] = hint
                if thread_key:
                    detail["threadKey"] = thread_key
                crash_point("before-intent", "send", slot)
            self.record(run_id, "send", slot, "intent", next_attempt, detail or None)
            crash_point("after-intent", "send", slot)
        mid = send_id(key, next_attempt)
        self.fire_sends[(run_id, lane)] = self.fire_sends.get((run_id, lane), 0) + 1
        retarget = (self.obligations().get(key) or {"detail": {}})["detail"].get("retarget")
        result = self.effects.perform({"type": "send", "runId": run_id, "slot": slot, "messageId": mid,
                                       "threadKey": thread_key or run_id, "fingerprint": fingerprint,
                                       "hint": hint or {}, "budgetRun": (run_id + ".alarms") if lane else run_id,
                                       "retarget": retarget})
        self.decide(run_id, phase, "send", "mechanical", "obligation due", slot=slot, key=key, attempt=next_attempt,
                    messageId=mid, effect=result["outcome"])
        crash_point("after-effect", "send", slot)
        if result["outcome"] == "shadow_refused":
            # Shadow assumes the enqueue and the delivery succeeded, so the
            # decision stream keeps moving; the journal says it was assumed.
            self.record(run_id, "send", slot, "done", next_attempt, {"outcome": "shadow_refused", "shadowAssumed": True})
            return "done"
        if result["outcome"] in ("enqueued", "replay"):
            self.record(run_id, "send", slot, "enqueued", next_attempt, {"messageId": mid, "outcome": result["outcome"]})
            if result["outcome"] == "replay" and self.receipts.get(mid) in ("delivered", "failed"):
                # A replay after a crash: the row was already there, and its
                # receipt may be too -- settle it now rather than a fire later.
                return self.send(run_id, phase, slot, fingerprint=fingerprint, hint=hint, thread_key=thread_key)
            return "enqueued"
        if retarget and result["outcome"] == "failed" and str(result.get("error") or "").startswith("mismatch"):
            # The helper already holds this id with the earlier verdict's text:
            # that post went out (or will), so it is superseded, not retried.
            have = next((h["detail"]["hint"] for h in reversed(self.obligations()[key]["history"][:-1])
                         if isinstance((h.get("detail") or {}).get("hint"), dict)
                         and h["detail"]["hint"] != hint), {})
            return self._publication_superseded(run_id, phase, "send", slot, have, hint or {}, next_attempt)
        if result["outcome"] == "deferred":
            # Never handed to the helper: not a failure, and not a send this
            # fire spent. The SAME attempt stays open and is replayed next fire.
            self.fire_sends[(run_id, lane)] -= 1
            self.record(run_id, "send", slot, "intent", next_attempt, {"outcome": "deferred", "error": result.get("error")})
            self.decide(run_id, phase, "wait", "wait", "send deferred: no time left in this fire", slot=slot, messageId=mid)
            return "intent"
        if result["outcome"] == "budget":
            # The helper's own budget (same limits, same transaction as the
            # insert) refused: its per-fire count clears next fire.
            scope = "fire" if "per-fire" in str(result.get("error")) else "run"
            return self._budget_refused(run_id, phase, slot, next_attempt, scope, result.get("error"))
        return self._effect_failed(run_id, "send", slot, next_attempt, result, "controller_send_failed")

    def github(self, run_id, phase, slot, hint=None):
        """GitHub write: marker-carrying body; ambiguous outcomes reconcile by search."""
        key = obligation_key(run_id, "gh", slot)
        ob = self.obligations().get(key)
        if ob and ob["state"] in TERMINAL_OK | {"abandoned", "failed_terminal"}:
            return ob["state"]
        # An intent this process planned moments ago (post_finish journals the
        # freeze close before marking the run done) has not been attempted yet;
        # any other bare intent -- including one from an earlier invocation of
        # the SAME fire -- has an unknown outcome and is reconciled.
        planned_now = key in self.planned
        self.planned.discard(key)
        reconcile = bool(ob and ob["state"] == "intent" and not planned_now)
        if reconcile:
            # Outcome unknown (timeout, 5xx, or a crash): never retried blind.
            # The effect is a search for <!-- smoke-ctl:<key> --> that writes
            # only when the marker is absent -- so it is not a second write.
            self.decide(run_id, phase, "gh_reconcile", "mechanical", "prior outcome unknown; search marker before write",
                        slot=slot, marker="<!-- smoke-ctl:{} -->".format(key))
        elif not planned_now:
            # A verdict post journals the verdict it carries (_align_publication).
            self.record(run_id, "gh", slot, "intent", 1,
                        {"hint": hint} if hint and publication_label("gh", slot) else None)
            crash_point("after-intent", "gh", slot)
        else:
            crash_point("after-intent", "gh", slot)
        d = (self.obligations().get(key) or {"detail": {}})["detail"]
        if publication_label("gh", slot) and isinstance(d.get("hint"), dict):
            hint = d["hint"]
        result = self.effects.perform({"type": "gh", "runId": run_id, "slot": slot, "hint": hint or {},
                                       "marker": "<!-- smoke-ctl:{} -->".format(key),
                                       "writeOnlyIfMarkerAbsent": reconcile, "retarget": d.get("retarget")})
        self.decide(run_id, phase, "gh", "mechanical", "obligation due", slot=slot, key=key, effect=result["outcome"],
                    afterReconcile=reconcile, **{k: result[k] for k in ("error", "labelsMapped", "labelsDropped",
                                                                   "duplicateOf", "trackerRejected") if result.get(k)})
        crash_point("after-effect", "gh", slot)
        if result["outcome"] == "shadow_refused":
            self.record(run_id, "gh", slot, "done", 1, {"outcome": result["outcome"], "shadowAssumed": True})
            return "done"
        if result["outcome"] == "held":
            # Nothing was written. `failed`, not failed_terminal: every later
            # attempt re-reads the finding, so a repair files it.
            self.ensure_alarm(run_id, "controller_finding_unrouted", "finding-unrouted:{}".format(key[:12]),
                              {"slot": slot, "error": result.get("error")})
            self.record(run_id, "gh", slot, "failed", 1, {"outcome": "held", "error": result.get("error")})
            return "held"
        if result["outcome"] == "done":
            self.record(run_id, "gh", slot, "done", 1, {k: result[k] for k in ("outcome", "via", "url", "state",
                                                                                "duplicateOf", "labelsMapped",
                                                                                "labelsDropped", "trackerRejected")
                                                         if k in result})
            if result.get("stale"):
                # The marker search found the body written before the post was
                # re-pointed: that one went out, so it is superseded.
                have = next((h["detail"]["hint"] for h in self.obligations()[key]["history"]
                             if isinstance((h.get("detail") or {}).get("hint"), dict)), {})
                return self._publication_superseded(run_id, phase, "gh", slot, have, hint or {})
            return "done"
        if result["outcome"] in ("unknown", "deferred"):
            # Stays a bare intent: the next fire reconciles by marker search.
            # `deferred` started no write this fire (no time left in it).
            self.record(run_id, "gh", slot, "intent", 1, {"outcome": result["outcome"], "error": result.get("error")})
            if result["outcome"] == "deferred":
                self.decide(run_id, phase, "wait", "wait", "GitHub write deferred: no time left in this fire", slot=slot)
            return "intent"
        return self._effect_failed(run_id, "gh", slot, 1, result, "controller_gh_failed")

    def gate_verb(self, run_id, phase, verb, argv_tail, verdict, effect_verb=None, trailing=None):
        key = obligation_key(run_id, "gate", verb)
        ob = self.obligations().get(key)
        if ob and ob["state"] in TERMINAL_OK | {"failed_terminal"}:
            return ob["state"]
        if not ob:
            self.record(run_id, "gate", verb, "intent", 1, {"args": argv_tail, "verdict": verdict})
            crash_point("after-intent", "gate", verb)
        # Both terminal verbs are crash-safe on retry: `finish` holds a
        # finishIntent and writes verdict.json once (smoke-pr-gate.sh:4147-4160),
        # and `challenger-timeout` answers "not the active run" once the slot
        # is gone (:4609-4626), which _gate reads as unknown -- so an intent
        # with no recorded outcome is simply re-offered. How a REFUSAL is
        # recorded depends on its code: see GATE_REFUSALS and the refused
        # branch below.
        result = self.effects.perform({"type": "gate", "runId": run_id, "verb": effect_verb or verb,
                                       "args": argv_tail, "trailing": trailing or []})
        self.decide(run_id, phase, "gate", "mechanical", "obligation due", verb=verb, args=argv_tail,
                    trailing=trailing or [], effect=result["outcome"])
        crash_point("after-effect", "gate", verb)
        if result["outcome"] in ("shadow_refused", "ok"):
            detail = {"outcome": result["outcome"], "args": argv_tail, "verdict": verdict}
            if trailing:
                detail["trailing"] = trailing
            if result["outcome"] == "shadow_refused":
                detail["shadowAssumed"] = True
            else:
                detail["result"] = result.get("result")
            kept = ((result.get("result") or {}).get("handoff") or {}).get("holdKept")
            if kept:
                # The verdict stands; the gate kept a hold this GO had no
                # disposition for. A human has to see that. Journaled before
                # the verb is done: a fire killed in between re-enters through
                # the open intent, whose recovery reads the gate's receipt.
                self.ensure_alarm(run_id, "controller_hold_kept", "hold-kept:{}".format(run_id[-24:]),
                                  {"verb": verb, "verdict": verdict, "holdKept": kept})
            self.record(run_id, "gate", verb, "done", 1, detail)
            return "done"
        if result["outcome"] == "refused":
            code = result.get("refusal")
            meaning = GATE_REFUSALS.get(code)
            if verb != "challenger-timeout" and meaning != "blind" and code != "lease-lapsed":
                # Only the lease fence's code applies to every lifecycle verb;
                # the rest are challenger-timeout's own preconditions, and one
                # on any other verb is a gate this controller does not know.
                meaning = None
            if meaning in ("blind", "wait"):
                # NOT a refusal to act on: the gate could not look, or its clock
                # has not reached the deadline yet. The verb stays open (intent)
                # and is re-offered next fire; recording it failed_terminal would
                # make it un-reselectable, and falling back to `finish` would
                # publish a verdict nobody proved -- a run-root fault is an
                # install fault, never evidence that nothing was filed
                # (smoke-pr-gate.sh:4649-4652), and neither is a lease directory
                # or lock the gate cannot open. A blind gate is a human's to fix:
                # one alarm, deduped on the run and verb. There is deliberately
                # no retry ceiling: the only things a ceiling could do are
                # publish an unproven BLOCKED or abandon the slot, and the run
                # is not silent meanwhile -- this alarm, plus the gate's own
                # overrun alarm, which re-arms on an interval for a run that
                # keeps holding its slot (smoke-pr-gate.sh:5046-5061).
                if meaning == "blind":
                    self.ensure_alarm(run_id, "controller_gate_blind", "gate-blind:{}".format(key[:12]),
                                      {"verb": verb, "refusal": code, "error": result.get("error")})
                self.record(run_id, "gate", verb, "intent", 1, {"outcome": "refused-transient", "refusal": code,
                                                               "error": result.get("error")})
                self.decide(run_id, phase, "wait", "wait", "gate could not act on this verb yet; retried",
                            verb=verb, refusal=code)
                return "intent"
            if meaning == "premise-false":
                # The challenger DID file, as far as the gate can see: the
                # timeout is moot, the refusal is permanent, and _publish_verb
                # publishes the frozen BLOCKED through `finish` instead. Expected
                # rather than a fault, so no operator alarm.
                self.record(run_id, "gate", verb, "failed_terminal", 1,
                            {"error": result.get("error"), "verdict": verdict, "refusal": code})
                self.decide(run_id, phase, "log", "mechanical", "challenger-timeout moot: the gate sees a disposition",
                            verb=verb, refusal=code)
                return "failed_terminal"
            # Everything else -- owner mismatch, GO after no-disposition,
            # `no-deadline`, and any refusal code this controller does not know
            # -- is permanent and escalated, and NOTHING is guessed from it:
            # _publish_verb falls back only on `disposition-filed`, so an
            # unknown code fails closed (the run is not published).
            self.ensure_alarm(run_id, "controller_gate_refused", "gate-refused:{}".format(key[:12]),
                              {"verb": verb, "verdict": verdict, "error": result.get("error"), "refusal": code})
            self.record(run_id, "gate", verb, "failed_terminal", 1,
                        {"error": result.get("error"), "verdict": verdict, "refusal": code})
            self.decide(run_id, phase, "escalate", "coordination_model", "controller_gate_refused", verb=verb,
                        refusal=code)
            return "failed_terminal"
        self.record(run_id, "gate", verb, "intent", 1, {"outcome": result["outcome"], "error": result.get("error")})
        return "intent"

    def dispatch(self, run_id, phase, slot, artifact_rel, run):
        """Fresh judgment one-shot (critic/adjudicator) via `ncl tasks create`.

        Journals dispatch intent BEFORE create. An intent with no recorded
        outcome is AMBIGUOUS: `ncl tasks list` shows only pending/paused tasks,
        so absence there does not prove absence. It is reconciled from a live
        task with the ctl-<key8> slug or the one-shot's start/output file,
        and otherwise never recreated: escalated.
        """
        key = obligation_key(run_id, "dispatch", slot)
        slug = "ctl-{}".format(key[:8])
        started_rel = "controller/dispatch-{}.started".format(slot)
        ob = self.obligations().get(key)
        if run.has(artifact_rel):
            if not ob or ob["state"] != "done":
                self.record(run_id, "dispatch", slot, "done", 1, {"evidence": artifact_rel})
            return "done"
        if ob and ob["state"] in ("done", "enqueued", "failed_terminal", "abandoned"):
            return ob["state"]
        # A deferred create never started (spawn refused it: no fire time), so
        # nothing can exist and it is created again, never held ambiguous.
        if ob and ob["state"] == "intent" and ob["detail"].get("deferred") is not True:
            # A bare intent means the fire died between journaling it and
            # recording the create's outcome (see the enqueued record below).
            live = [t for t in self.tasks if isinstance(t, dict) and (t.get("name") or "").startswith(slug)]
            started = run.file_state(started_rel) if run.exists else "absent"
            if not live and started == "blind":
                # Ambiguity is sticky and permits only BLOCKED (pre_finish), and
                # it is concluded here, outside pre_finish's sight check: a start
                # file the controller cannot look at is never evidence that the
                # one-shot did not start.
                return self._hold_blind(run_id, phase, "dispatch-started", {"path": run.path(started_rel)})
            if live or started == "present":
                self.record(run_id, "dispatch", slot, "enqueued", 1, {
                    "taskId": live[0].get("id") if live else None, "reconciled": True,
                    "via": "task" if live else started_rel})
                return "enqueued"
            if any(h.get("fire") == self.fire for h in ob["history"]):
                # The intent was journaled in THIS fire: the task listing was
                # captured before it, so its silence proves nothing yet. Judge
                # it against the next fire's listing, never recreate.
                return "intent"
            # Re-offered every fire it is reached (it is, while the intent is
            # ambiguous); the flag records the hold, it never silences the alarm.
            self.ensure_alarm(run_id, "controller_dispatch_ambiguous", "dispatch-ambiguous:{}".format(key[:12]),
                              {"slot": slot, "slug": slug})
            if not ob["detail"].get("ambiguous"):
                self.record(run_id, "dispatch", slot, "intent", 1, {"ambiguous": True})
            self.decide(run_id, phase, "escalate", "coordination_model", "controller_dispatch_ambiguous",
                        slot=slot, slug=slug)
            return "ambiguous"
        self.record(run_id, "dispatch", slot, "intent", 1, {"slug": slug, "deferred": None})
        crash_point("after-intent", "dispatch", slot)
        result = self.effects.perform({"type": "ncl_create", "runId": run_id, "slot": slot, "name": slug,
                                       "marker": "smoke-ctl:{}".format(key), "muteChat": True})
        if result["outcome"] == "deferred":
            # Journaled before any later step can die: a bare intent would read
            # as ambiguous. The next create's intent clears the flag.
            self.record(run_id, "dispatch", slot, "intent", 1, {"outcome": "deferred", "deferred": True})
            self.decide(run_id, phase, "wait", "wait", "dispatch deferred: no time left in this fire", slot=slot)
            crash_point("after-effect", "dispatch", slot)
            return "intent"
        self.decide(run_id, phase, "dispatch", "judgment", "fresh one-shot", slot=slot, slug=slug,
                    effect=result["outcome"])
        crash_point("after-effect", "dispatch", slot)
        if result["outcome"] == "shadow_refused":
            # Shadow assumes the task was created (as send() assumes delivery),
            # journaled as such, so a bare intent stays reserved for the crash
            # window. Reading the outcome off the LAST history record instead
            # let any later record on this key (rootWithoutCritic) turn a
            # shadow-assumed create into a false controller_dispatch_ambiguous.
            self.record(run_id, "dispatch", slot, "enqueued", 1,
                        {"outcome": "shadow_refused", "shadowAssumed": True, "taskId": None})
            return "enqueued"
        if result.get("taskId"):
            self.record(run_id, "dispatch", slot, "enqueued", 1, {"taskId": result["taskId"]})
            return "enqueued"
        if result["outcome"] == "failed":
            # ncl answered ok:false: the host refused the create, so no task
            # exists. Terminal (never recreated blind), escalated, GO blocked.
            self.ensure_alarm(run_id, "controller_dispatch_failed", "dispatch-failed:{}".format(key[:12]),
                              {"slot": slot, "error": result.get("error")})
            self.record(run_id, "dispatch", slot, "failed_terminal", 1, {"error": result.get("error")})
            return "failed_terminal"
        # Timeout or unknown: the intent stays bare (no outcome state) and is
        # reconciled from the next fire's task listing.
        self.record(run_id, "dispatch", slot, "intent", 1, {"outcome": "unknown", "error": result.get("error")})
        return "intent"

    def _owner_route(self, run_id):
        claim = self.obligations().get(obligation_key(run_id, "run", "claim"))
        if not claim:
            return "legacy"
        route = claim["detail"].get("ownerRoute")
        if route:
            return route
        if not self.live or self.owner_cutover is None:
            return "legacy"
        route = owner_route_for(self.obligations(), run_id,
                                self.owner_cutover)
        self.record(run_id, "run", "claim", claim["state"], detail={"ownerRoute": route})
        return route

    def _phase_owner_step(self, run_id, phase, step, done):
        ob = self.obligations().get(obligation_key(run_id, "owner", step))
        if ob and ob["state"] in ("done", "abandoned", "failed_terminal"):
            return ob["state"]
        if done and not ob:
            return "done"  # no dispatched owner to settle; existing artifact barrier accepted this phase
        # An accepted next phase never overlaps a retained worker from the previous one.
        for prior in self.obligations().values():
            if prior["runId"] != run_id or prior["kind"] != "owner" or prior["slot"] == step or prior["state"] not in ("intent", "enqueued"):
                continue
            receipt = prior["detail"].get("dispatch")
            status = self.effects.owner_status(receipt) if receipt else None
            if prior["detail"].get("dispatchIntent") or not status or status.get("settlement", {}).get("state") != "settled":
                self.decide(run_id, phase, "wait", "wait", "previous phase owner is not settled", step=prior["slot"])
                return "intent"
            self.record(run_id, "owner", prior["slot"], "done", detail={"checkpoint": status["settlement"]})
        pending = ob["detail"].get("dispatchIntent") if ob else None
        event, retry_of = (pending["eventKey"], pending.get("retryOf")) if pending else ("initial", None)
        if ob and ob["detail"].get("dispatch") and not pending:
            receipt = ob["detail"]["dispatch"]
            status = self.effects.owner_status(receipt)
            settled = status.get("settlement", {}) if status else {}
            if done and settled.get("state") == "settled":
                accepted = {"intake": "completion-contract.json", "lanes": "lanes evidence barrier",
                            "preliminary": "coordinator/preliminary.md", "synthesis": "synthesis.json",
                            "adjudicated": "synthesis.json"}
                self.record(run_id, "owner", step, "done", detail={"checkpoint": settled,
                            "acceptedCheck": accepted.get(step, step)})
                return "done"
            failed = status and (status.get("status") in ("failed", "expired") or
                                  (status.get("status") == "completed" and settled.get("outcome") == "error"))
            if failed and settled.get("executionSettled") is True and receipt.get("attempt", 0) < 2:
                retry_of = receipt["eventKey"]
                event = "{}-recovery-{}".format(receipt["eventKey"], receipt.get("attempt", 0) + 1)
            elif settled.get("state") == "settled" and ob["state"] == "intent" and \
                    (ob["detail"].get("tokenReissued") or ob["detail"].get("refusalChanged")):
                claim = self.obligations()[obligation_key(run_id, "run", "claim")]["detail"]
                refusal = refusal_digest(read_json_file(os.path.join(
                    self.args.run_root, run_id, "controller", "barrier-{}.json".format(step)))[0])
                event = "revision-" + hashlib.sha256(json.dumps(
                    [receipt["eventKey"], claim.get("ownerToken"), refusal], separators=(",", ":")).encode()).hexdigest()[:32]
            else:
                if settled.get("state") == "settled" and not done:
                    self.ensure_alarm(run_id, "controller_owner_checkpoint_missing", "owner-checkpoint:{}".format(step),
                                      {"step": step, "rowId": receipt["row_id"]})
                started = parse_iso(ob["history"][0].get("at"))
                overdue = started and self._dispatched_owner_overdue(run_id, step, (self.now - started).total_seconds())
                if overdue:
                    self.ensure_alarm(run_id, "controller_obligation_overdue", "owner-dispatch:{}".format(step),
                                      {"step": step, "rowId": receipt["row_id"], "status": status.get("status") if status else "unknown",
                                       "reason": overdue})
                self.decide(run_id, phase, "wait", "wait", "phase owner in flight or requires disposition", step=step)
                return "intent"
        if not ob:
            self.record(run_id, "owner", step, "intent", 1)
        result = self.effects.perform({"type": "owner_wake", "runId": run_id, "step": step,
                                       "dispatchEvent": event, "retryOf": retry_of})
        if result.get("outcome") == "admitted":
            self.record(run_id, "owner", step, "enqueued", 1, {
                "outcome": "admitted", "dispatch": result["dispatch"], "dispatchIntent": None,
                "briefedToken": result.get("briefedToken"), "briefedRefusal": result.get("briefedRefusal", ""),
                "tokenReissued": False, "refusalChanged": False})
        else:
            error = str(result.get("error") or "")[:200]
            self.decide(run_id, phase, "wait", "wait", "dispatch outcome unknown; replay same event", step=step,
                        detail={"eventKey": event, "error": error})
            # When the intent for THIS event was first journaled: the history
            # record that carries it, else the obligation's first record.
            ob = self.obligations().get(obligation_key(run_id, "owner", step)) or {}
            since = next((parse_iso(h.get("at")) for h in ob.get("history") or []
                          if ((h.get("detail") or {}).get("dispatchIntent") or {}).get("eventKey") == event), None)
            since = since or parse_iso(((ob.get("history") or [{}])[0]).get("at"))
            if since and (self.now - since).total_seconds() > DISPATCH_UNCONFIRMED_ALARM_SECONDS:
                self.ensure_alarm(run_id, "controller_dispatch_unconfirmed",
                                  "owner-dispatch-unconfirmed:{}:{}".format(step, event[:40]),
                                  {"step": step, "eventKey": event, "since": iso(since), "error": error})
        return "enqueued" if result.get("outcome") == "admitted" else "intent"

    def _dispatched_owner_overdue(self, run_id, step, age):
        """Past twice the SLA the step is overdue however busy its owner
        looks, so an owner looping on live writes still surfaces."""
        if age <= owner_step_sla(step):
            return None
        if age > 2 * owner_step_sla(step):
            return "past-ceiling"
        if smoke_owner_activity.owner_writing(os.path.join(self.args.run_root, run_id), self.now.timestamp()):
            return None
        return "owner-quiet"

    def owner_step(self, run_id, phase, step, done):
        """Judgment step for the retained owner. The wake is an effect: live
        writes <run>/controller/brief-<step>.md and the wrapper returns
        wakeAgent:true with {step, runId, brief}; shadow refuses it. A bare
        intent (a fire that died before the brief) is re-offered."""
        if self._owner_route(run_id) == "phase-dispatch":
            return self._phase_owner_step(run_id, phase, step, done)
        key = obligation_key(run_id, "owner", step)
        ob = self.obligations().get(key)
        brief = "controller/brief-{}.md".format(step)
        if done:
            if ob and ob["state"] not in ("done", "abandoned"):
                self.record(run_id, "owner", step, "done", 1)
            return "done"
        if ob and ob["state"] in ("abandoned", "failed_terminal"):
            return ob["state"]  # never re-enqueued
        if not ob or ob["state"] == "intent":
            if not ob:
                self.record(run_id, "owner", step, "intent", 1)
                crash_point("after-intent", "owner", step)
            result = self.effects.perform({"type": "owner_wake", "runId": run_id, "step": step})
            self.decide(run_id, phase, "wake_owner", "judgment", "owner step due", step=step, key=key, brief=brief,
                        wakeAgent=True, effect=result["outcome"], afterReconcile=bool(ob))
            crash_point("after-effect", "owner", step)
            if result["outcome"] in ("shadow_refused", "brief_written"):
                enqueued = {"brief": brief, "outcome": result["outcome"]}
                # Only once the brief is on disk (see _owner_wake's return):
                # _reissue_owner_token reads this to decide whether the step
                # still owes a re-offer, so recording it early would close the
                # transition a crash had not actually completed.
                if result.get("briefedToken"):
                    enqueued["briefedToken"] = result["briefedToken"]
                if "briefedRefusal" in result:
                    enqueued["briefedRefusal"] = result["briefedRefusal"]
                self.record(run_id, "owner", step, "enqueued", 1, enqueued)
                self.owner_wakes.append({"runId": run_id, "step": step, "brief": result.get("brief") or brief,
                                         "key": key, "since": iso(self.now)})
                return "enqueued"
            return "intent"
        if ob["state"] == "enqueued" and ob["detail"].get("outcome") == "brief_written" and \
                not os.path.lexists(os.path.join(self.args.run_root, run_id, "controller",
                                                 "brief-{}.ack".format(step))):
            # A written brief is only a wake once a woken owner acks it (the
            # router's first act). One wake per fire (fire_once picks); an
            # un-acked brief is re-offered up to OWNER_WAKE_OFFERS times, then
            # left to the SLA below.
            if int(ob["detail"].get("offers") or 1) < OWNER_WAKE_OFFERS:
                self.owner_wakes.append({"runId": run_id, "step": step,
                                         "brief": os.path.join(self.args.run_root, run_id, brief), "key": key,
                                         "since": ob["history"][0].get("at")})
        started = parse_iso(ob["history"][0].get("at"))
        if ob["state"] in ("intent", "enqueued") and started and \
                (self.now - started).total_seconds() > owner_step_sla(step):
            raised = self.ensure_alarm(run_id, "controller_obligation_overdue", "overdue:{}".format(key[:12]),
                                       {"obligation": "owner:{}".format(step)})
            if not ob["detail"].get("overdue"):
                self.record(run_id, "owner", step, ob["state"], 1, {"overdue": True})
            if raised:
                # There is no timeout verdict for a silent owner (the spec's
                # only timeout is the challenger's); resume vs abandon is the
                # same human call the gate's pr_run_stalled asks for
                # (smoke-pr-gate.sh:4788-4808), so it is counted as one.
                self.decide(run_id, phase, "escalate", "coordination_model", "owner step overdue", step=step)
        self.decide(run_id, phase, "wait", "wait", "owner step in progress", step=step)
        return "intent"

    # -- per-fire reconciliation --------------------------------------------

    def _claim_detail(self, wake, origin, claim=None):
        detail = {"origin": origin, "pr": wake.get("pr") if wake else claim["pr"],
                  "sha": wake.get("sourceSha") if wake else claim["sha"]}
        if wake:
            detail["isFreezePr"] = wake.get("isFreezePr")
        else:
            # The gate's own classification of the claimed head, written with
            # the slot: the only record of it once the claiming wake is lost.
            probe = claim.get("freezeProbe")
            if isinstance(probe, dict) and probe.get("sha") == claim["sha"] \
                    and isinstance(probe.get("isFreezePr"), bool):
                detail["isFreezePr"] = probe["isFreezePr"]
        if self.live:
            token = (wake or {}).get("coordinatorOwnerToken") or (claim or {}).get("owner")
            detail["ownerToken"] = token
            detail["wake"] = wake or {"trigger": "pr_build_settled", "runId": None, "pr": claim["pr"],
                                      "sourceSha": claim["sha"], "coordinatorOwnerToken": token,
                                      "recoveredFromGateState": True}
        return detail

    def _reissue_owner_token(self, run_id, token):
        """A recovery poll re-minted this run's lease under a fresh token while
        an owner step was IN FLIGHT.

        The gate is right to re-mint (that is how a coordinator that died is
        recovered) and `adopt`'s fence is right to refuse a stale owner
        (smoke-run-scaffold.sh:267-269, and `adopt` adds no authority check of
        its own, :707-711). What was missing is the third party: the owner THIS
        controller dispatched holds the retired token and has no way to learn
        the new one, because `controller/wake.json` -- the only file that
        carries it, and the file the intake brief names -- was written once, at
        intake. So the owner the controller itself dispatched can never satisfy
        the fence, and stops -- which is the correct behaviour, and why a
        run can bank few markers with the other lanes' evidence complete
        on disk.

        THE INVARIANT, and why this is not the poll-reclaim edge it started as:

            An in-flight owner step must have been briefed under the token the
            gate holds now.

        `briefedToken` is journaled with the step when its brief is actually
        written (owner_step, from _owner_wake's result), so the condition is
        re-derived every fire from durable state and never from "have I already
        done this". An edge trigger on reconcile_claims' poll-reclaim branch
        was not crash-safe: the claim record is fsynced first, so a death
        between the two records left the journaled token matching the wake, the
        branch skipped forever, and the owner enqueued on the old brief and a
        stale wake.json -- the exact wedge this exists to recover from. Now a
        crash anywhere in the sequence leaves the next fire able to finish it,
        because the next fire asks the same question of the same durable state
        and gets the same answer until the brief lands. Once `briefedToken`
        equals the live token it is a no-op, so it is safe to run every fire.

        The re-offer records the step back to `intent`, which makes owner_step
        perform its wake again: that rewrites wake.json with the live token
        (the only legitimate issue path -- copying the token out of gate state
        is impersonation, not adoption), removes the stale `.ack`, and writes a
        brief whose _brief_notes preamble says to run `adopt` before anything
        else. `done`/`abandoned`/`failed_terminal` steps are left alone:
        nothing is in flight to re-offer."""
        if not token:
            return
        for ob in list(self.obligations().values()):
            if ob["runId"] != run_id or ob["kind"] != "owner" or ob["state"] not in ("intent", "enqueued"):
                continue
            briefed = (ob.get("detail") or {}).get("briefedToken")
            evidence = "journal"
            if briefed == token:
                continue
            if briefed is None:
                evidence = "run-tree"
                # Journaled by a controller that did not track it: this file is
                # a live bind mount, so a run can be mid-flight across the
                # upgrade. The journal is silent -- the RUN TREE is not.
                # `controller/wake.json` is the file the owner is told to read
                # its token from (OWNER_BRIEF["intake"]) and the only file that
                # carries one to it, so its `coordinatorOwnerToken` IS what the
                # owner holds. Backfilling the gate's current token without
                # looking would make every later fire see equality and skip the
                # reissue forever -- on a run whose pre-upgrade poll had already
                # re-minted, that is exactly the wedge this exists to end.
                briefed = self._persisted_owner_token(run_id)
                if briefed is None:
                    evidence = "none"
                if briefed == token:
                    self.record(run_id, "owner", ob["slot"], ob["state"], ob["attempt"] or 1,
                                {"briefedToken": token})
                    continue
                # Either the run tree names a DIFFERENT token (a re-mint the
                # pre-upgrade controller never carried through -- genuine, fall
                # through and re-offer), or there is no readable wake at all.
                # No wake means no issued token, so the owner cannot satisfy
                # begin_active_run_fence whatever it is holding, and the safe
                # direction is to tell it: the re-offer writes wake.json with
                # the live token and asks for an `adopt`, which is a no-op when
                # the contract already names the caller (smoke-run-scaffold.sh
                # adopt, the "exact retry" branch: no write, no history entry).
                # So a spurious re-offer costs one owner turn and can corrupt
                # nothing, while a silent backfill costs the campaign.
            if ob["state"] == "intent" and (ob.get("detail") or {}).get("tokenReissued"):
                continue  # already mid-transition; owner_step finishes it this fire
            self.ensure_alarm(run_id, "controller_owner_token_reissued",
                              "token-reissued:{}:{}".format(run_id[-24:], token[-8:]),
                              {"step": ob["slot"],
                               "reason": "a recovery poll re-minted this run's lease; the dispatched owner must "
                                         "re-read controller/wake.json and run scaffold `adopt` before writing"})
            self.record(run_id, "owner", ob["slot"], "intent", ob["attempt"] or 1, {"tokenReissued": True})
            self.decide(run_id, ob["slot"], "wake_owner", "coordination_model",
                        "owner token reissued; step re-offered for adoption", step=ob["slot"],
                        evidence=evidence)

    def _reoffer_on_new_refusal(self, run_id, step):
        """Re-offer an ACKNOWLEDGED step whose barrier refusal has changed.

        the same failure again, by the likelier route. Round 1 covered first arrival:
        the barrier was already refusing when the brief was written, so the
        brief said so. The commoner order is the reverse -- the brief is issued
        while the barrier is merely waiting for markers, the owner acks it,
        then the owner writes evidence the barrier rejects. The next fire
        publishes the new refusal and returns `ownerWake: null`, because
        owner_step re-offers a wake only while the `.ack` is ABSENT
        (:2738-2748). The diagnosis is on disk and nobody is told to read it --
        the same dead end, reached the other way.

        THE TRIGGER IS A CHANGE IN THE REFUSAL, NOT "INVALID". Narrower than
        "the published answer changed", which would include `missing[]` and so
        wake the owner on its own marker writes; wider than "became invalid",
        which would leave an owner working against a refusal that has since
        moved on to different files or different reasons. See refusal_digest.
        A refusal that CLEARS re-offers nothing: there is nothing to say, and
        the phase advances on its own.

        Recorded against the step, so it is re-derived from durable state every
        fire exactly like `briefedToken`: a crash between the publish and the
        re-offer leaves the next fire owing the same re-offer. Re-offering does
        not extend the step's SLA -- owner_step measures from `history[0]`
        (:2749) -- so a run that keeps producing invalid evidence still ends at
        the overdue path rather than being woken forever."""
        ob = self.obligations().get(obligation_key(run_id, "owner", step))
        if not ob or ob["state"] not in ("intent", "enqueued"):
            return
        current = refusal_digest(read_json_file(
            os.path.join(self.args.run_root, run_id, "controller", "barrier-{}.json".format(step)))[0])
        if not current or current == (ob.get("detail") or {}).get("briefedRefusal"):
            return
        if ob["state"] == "intent":
            return  # a wake is already owed this fire; owner_step writes the current refusal into it
        self.record(run_id, "owner", step, "intent", ob["attempt"] or 1, {"refusalChanged": True})
        self.decide(run_id, step, "wake_owner", "coordination_model",
                    "barrier refusal changed under an acknowledged step; re-offered", step=step)

    def _persisted_owner_token(self, run_id):
        """The token the RUN TREE says the owner was issued, or None.

        `controller/wake.json` is written by _owner_wake with every brief and is
        what OWNER_BRIEF["intake"] tells the owner to take `SMOKE_GATE_OWNER`
        from, so it is the durable record of what the owner holds -- the
        evidence the journal lacks for a step briefed before `briefedToken`
        existed. Unreadable, absent, or carrying no token all answer None,
        which the caller reads as "no issued token", not as agreement."""
        doc, err = read_json_file(os.path.join(self.args.run_root, run_id, "controller", "wake.json"))
        if err or not isinstance(doc, dict):
            return None
        tok = doc.get("coordinatorOwnerToken")
        return tok if isinstance(tok, str) and tok else None

    def _legacy_hold(self, run_id, why):
        """A legacy run surfaced to the controller (a poll wake after its
        coordinator went quiet). It is never adopted: journaled under the
        cutover pseudo-run, alarmed once, left to a human. The saved wake is
        replayed every fire the run stays unjournaled (live worker, wakes/),
        so the alarm is re-offered, not gated on the hold record."""
        pseudo = PSEUDO_PREFIX + "cutover"
        key = obligation_key(pseudo, "hold", run_id)
        self.ensure_alarm(pseudo, "controller_cutover_legacy_run", "legacy:{}".format(run_id[-40:]),
                          {"legacyRunId": run_id, "reason": why})
        if key not in self.obligations():
            self.record(pseudo, "hold", run_id, "done", 1, {"reason": why})
        self.decide(pseudo, None, "escalate", "coordination_model", "legacy run left to its coordinator",
                    legacyRunId=run_id, why=why)

    def _gate_alarm(self, wake):
        trigger = wake.get("trigger")
        pseudo, fp, slot = gate_alarm_ids(wake, self.now)
        day = pseudo.rsplit(".", 1)[-1]
        # Journaled before delivery like every alarm, so a budget-refused
        # delivery still leaves the obligation (and the live worker's queue
        # entry is drained only once that obligation exists).
        if not self.ensure_alarm(pseudo, trigger, fp, None, slot=slot, hint={"gateAlarm": wake},
                                 thread_key=re.sub(r"[^A-Za-z0-9._:-]", "-", "gate-{}-{}".format(day, fp))[:120]):
            self.decide(pseudo, None, "alarm", "mechanical", trigger, fingerprint=fp)

    def _poll_alarm(self, wake, obs):
        if wake.get("trigger") == "pr_run_stalled" and wake.get("runId") and \
                wake["runId"] not in self.legacy and obligation_key(wake["runId"], "run", "claim") in obs:
            # One of OUR runs stopped stamping: the controller itself was
            # down. It is resumable only by a human (the wake's own hint).
            self.decide(wake["runId"], None, "escalate", "coordination_model", "pr_run_stalled on a controller run")
        self._gate_alarm(wake)

    def reconcile_claims(self):
        obs = self.obligations()
        claims = self.gate.active_claims()
        wake = (self.poll or {}).get("data") if isinstance(self.poll, dict) else None
        # Live: every wakeAgent:true poll result that is not a claim is an
        # alarm the legacy coordinator posted (PRP "Non-campaign triggers");
        # one the controller has no words for is posted verbatim, never dropped.
        is_alarm = isinstance(wake, dict) and wake.get("trigger") not in (None, "pr_build_settled") and \
            isinstance(self.poll, dict) and self.poll.get("wakeAgent") is True
        if self.live:
            # The live worker queues every alarm wake durably before stepping
            # (the gate latches it and will not emit it again), and passes
            # them here; each is journaled by its fingerprint, so a replay of
            # a queue entry already journaled is not a second post.
            for queued in self.queued_alarms:
                self._poll_alarm(queued, obs)
        if is_alarm and self.live:
            self._poll_alarm(wake, obs)
        elif isinstance(wake, dict) and wake.get("trigger") == "pr_build_settled" and wake.get("runId"):
            run = wake["runId"]
            if run in self.legacy:
                self._legacy_hold(run, "poll reclaimed a legacy run (resumedRunId={})".format(wake.get("resumedRunId")))
            elif RUN_ID_RE.match(run) and not run.startswith(PSEUDO_PREFIX):
                key = obligation_key(run, "run", "claim")
                if key not in obs:
                    # The gate's poll has already claimed; this is the first record
                    # of the run. A kill right here is recovered below on the next
                    # fire from gate state (controller_orphan_claim).
                    crash_point("before-run-record", "run", "claim")
                    self.record(run, "run", "claim", "enqueued", 1, self._claim_detail(wake, "poll-wake"))
                    crash_point("after-run-record", "run", "claim")
                elif self.live and wake.get("coordinatorOwnerToken") and \
                        obs[key]["detail"].get("ownerToken") != wake["coordinatorOwnerToken"] and \
                        obs[key]["state"] not in ("done", "abandoned"):
                    # Our own poll reclaimed our own stale run (the controller
                    # was down past PROGRESS_STALE_SECONDS): the wake carries the
                    # new token, and only the wake may hand one over.
                    self.record(run, "run", "claim", "enqueued", 1, dict(self._claim_detail(wake, "poll-reclaim"),
                                                                         reclaimed=True))
                    # THE WINDOW. This record is fsynced, and the gate latches
                    # the wake, so a kill here used to be unrecoverable: the
                    # journal's token already matched and nothing would ever
                    # look again. The re-offer is no longer sequenced behind it
                    # -- _reissue_owner_token re-derives what is owed from
                    # `briefedToken` on every fire -- and this seam is what the
                    # regression kills at.
                    crash_point("after-reclaim-record", "run", "claim")
                obs = self.obligations()
        for run, claim in sorted(claims.items()):
            if not RUN_ID_RE.match(run) or run.startswith(PSEUDO_PREFIX) or run in self.legacy:
                continue
            if self.live and claim.get("claimant") != "controller":
                # Not an orphan of ours: the gate records another claimant --
                # null is the legacy coordinator, e.g. a human-requested
                # campaign it claims and finishes itself -- and refuses every
                # cross-claimant verb ("Never both act on one run",
                # smoke-pr-gate.sh:1336-1347). Journaling it made this
                # controller alarm no-authority on it, then foreign-finish, and
                # plan a freeze-close write on a run it never held.
                # Shadow still mirrors it: comparing those runs is its job.
                continue
            if obligation_key(run, "run", "claim") not in obs:
                self.record(run, "run", "claim", "enqueued", 1, self._claim_detail(None, "recovered", claim))
                self.alarms.append({"trigger": "controller_orphan_claim", "runId": run, "pr": claim["pr"]})
                self.decide(run, None, "log", "mechanical", "controller_orphan_claim", pr=claim["pr"])

    def _authority(self, run_id, run_ob, claim):
        """Live: may this controller act on the run? Its journaled token must
        be the one the gate holds. A token that changed without our own wake
        means someone else holds the slot: never act, alarm once per loss. The gate
        must ALSO record the claim as the controller's (activeClaimant, set by
        a `poll` run with SMOKE_GATE_CLAIMANT=controller; smoke-pr-gate.sh
        claimant_guard): a legacy-claimed run is never ours even when its
        token is readable from a run file."""
        if not self.live:
            return True
        token = (run_ob or {}).get("detail", {}).get("ownerToken")
        holder = claim.get("owner")
        if token and holder and token == holder and claim.get("claimant") == "controller":
            if (run_ob or {}).get("detail", {}).get("noAuthority"):
                # Held again (our own poll reclaimed it): the flag describes the
                # present, so post_finish does not treat our run as another's.
                self.record(run_id, "run", "claim", run_ob["state"], 1, {"noAuthority": False})
            return True
        # Each loss is its own alarm: a run held again and then lost again
        # says so again, so post_finish's quiet close never follows a silent
        # loss. The first loss keeps the pre-counter fingerprint.
        seen = (run_ob or {}).get("detail", {})
        losses = max(1, seen.get("authorityLosses", 0) + (0 if seen.get("noAuthority") else 1))
        self.ensure_alarm(run_id, "controller_no_authority",
                          "no-authority:{}".format(run_id[-40:]) + (":{}".format(losses) if losses > 1 else ""),
                          {"journaled": bool(token), "gateHolder": bool(holder),
                           "tokenMatch": bool(token and token == holder), "claimant": claim.get("claimant")})
        if not seen.get("noAuthority"):
            self.record(run_id, "run", "claim", run_ob["state"] if run_ob else "enqueued", 1,
                        {"noAuthority": True, "authorityLosses": losses})
        self.decide(run_id, None, "escalate", "coordination_model", "controller_no_authority")
        return False

    def _finish_receipt(self, run_id, run_ob, verdict_doc):
        """complete | held | unknown. Our own terminal verb answering ok is a
        completion receipt (the gate prints ok only after its final state
        write). One observed completion is journaled, so a successor run later
        overwriting completedRunId cannot un-complete this one."""
        if (run_ob or {}).get("detail", {}).get("gateCompleted"):
            return "complete"
        obs = self.obligations()
        own_ok = any((obs.get(obligation_key(run_id, "gate", v)) or {}).get("detail", {}).get("outcome") == "ok"
                     for v in TERMINAL_VERBS + ("finish-resume",))
        fin = "complete" if own_ok else self.gate.finish_state(run_id, verdict_doc)
        if fin == "complete" and run_ob and run_ob["state"] not in ("done", "abandoned"):
            self.record(run_id, "run", "claim", run_ob["state"], 1, {"gateCompleted": True})
        return fin

    def _finish_incomplete(self, run_id, run_ob, claim, verdict_doc, fin):
        """verdict.json exists but the gate's finish has not completed. Live,
        with authority, re-run the gate's crash-safe `finish` with the verdict
        already on file: it resumes from verdict.json (smoke-pr-gate.sh:
        4002-4027, RUN_VERDICT_RESUMED) and redoes the idempotent hold/ledger
        and slot cleanup. Shadow waits. A completion that cannot be confirmed
        at all is alarmed and escalated; it never reaches post_finish. The
        alarm is re-offered on every such fire under its fixed key (the
        finishUnconfirmed flag records the state, it never silences it)."""
        verdict = verdict_doc.get("verdict")
        if fin == "unknown":
            if run_ob:
                self.ensure_alarm(run_id, "controller_finish_unconfirmed",
                                  "finish-unconfirmed:{}".format(run_id[-40:]), {"verdict": verdict})
                if not run_ob["detail"].get("finishUnconfirmed"):
                    self.record(run_id, "run", "claim", run_ob["state"], 1, {"finishUnconfirmed": True})
            self.decide(run_id, "verdict", "escalate", "coordination_model",
                        "verdict.json exists but the gate's completed state does not confirm it")
            return "verdict"
        if not self.live:
            self.decide(run_id, "verdict", "wait", "wait",
                        "gate finish partial: verdict.json written, slot still held", verdict=verdict)
            return "verdict"
        if claim is None or not self._authority(run_id, run_ob, claim):
            return "held"
        ob = self.obligations().get(obligation_key(run_id, "gate", "finish-resume"))
        if ob and ob["state"] == "done":
            # Resumed ok this fire; the next fire's state read confirms it.
            return "verdict"
        if ob and ob["state"] == "failed_terminal":
            return "verdict"
        # An unanswered resume is simply re-offered: the gate's finish is
        # idempotent on the same terminal facts.
        self.gate_verb(run_id, "verdict", "finish-resume",
                       [verdict_doc.get("sha") or claim.get("sha"), run_id, verdict], verdict, effect_verb="finish",
                       trailing=self._clear_hold_arg(run_id, verdict))
        return "verdict"

    def _alarm_overdue(self, run_id, phase):
        """Every pre-finish obligation stuck past its SLA raises its own alarm,
        once. A missing receipt otherwise waits silently, while the
        controller's progress stamps keep the gate's stale-run detection
        quiet. Never a resend: the obligation keeps its message id. (The
        gate's pr_run_overrun fires on claim AGE whatever the stamps say,
        smoke-pr-gate.sh:5038-5061: the run-level backstop.)"""
        obs = self.obligations()
        for ob in list(obs.values()):
            if ob["runId"] != run_id or ob["kind"] not in PRE_FINISH_KINDS or ob["slot"] in POST_FINISH_SLOTS:
                continue
            if ob["state"] not in ("intent", "enqueued") or ob["slot"].startswith("alarm:"):
                continue
            if ob["kind"] == "dispatch" and ob["detail"].get("ambiguous"):
                continue  # already escalated as ambiguous
            since = None
            for rec in reversed(ob["history"]):
                if rec.get("state") != ob["state"]:
                    break
                since = rec.get("at")
            started = parse_iso(since)
            sla = OWNER_STEP_SLA_SECONDS if ob["kind"] == "dispatch" else RECEIPT_SLA_SECONDS
            if not started or (self.now - started).total_seconds() <= sla:
                continue
            fp = "overdue:{}".format(ob["key"][:12])
            label = "{}:{}".format(ob["kind"], ob["slot"])
            detail = {"obligation": label, "state": ob["state"], "since": since}
            if ob["detail"].get("error"):
                detail["error"] = ob["detail"]["error"]  # why it is stuck, e.g. gh's refusal
            if self.ensure_alarm(run_id, "controller_obligation_overdue", fp, detail,
                                 publication=publication_label(ob["kind"], ob["slot"])):
                self.decide(run_id, phase, "escalate", "coordination_model", "obligation overdue", obligation=label)

    # -- one run ------------------------------------------------------------

    def step_run_guarded(self, run_id):
        """THE step-return boundary, and the only place a step outcome is
        judged: known-good outcomes pass, everything else journals an alarm
        (idempotent, keyed by run and cause) before it is returned. The check
        lives here rather than in the failing paths because deleting a
        per-path ensure_alarm reintroduces a silent return, while deleting
        this one fails the property test."""
        detail = None
        try:
            phase = self.step_run(run_id)
        except ControllerError as exc:
            phase, cause = "error", "step-error"
            detail = {"error": str(exc)[:300]}
        except Exception as exc:  # noqa: BLE001 -- an unforeseen step fault is still an alarm
            phase, cause = "error", "step-error"
            detail = {"error": "{}: {}".format(type(exc).__name__, str(exc)[:200])}
        else:
            if phase in STEP_OUTCOMES:
                return phase
            cause = "step-outcome"
            detail = {"outcome": str(phase)[:80]}
        self.step_errors.append(dict(detail, runId=run_id, cause=cause))
        self.ensure_alarm(run_id, "controller_step_failed",
                          "{}:{}".format(cause, run_id[-24:]), detail)
        return phase

    def _run_dir_expected(self, run_id):
        """The controller's own proof that <run> exists, so that not finding it
        means the controller cannot see it rather than that nobody wrote it.

        An owner step records `brief_written`/`admitted`/`briefedToken`/
        `dispatchIntent` only once <run>/controller/brief-<step>.md is on disk
        (_owner_wake writes the brief before either route records anything,
        :1516 and :1535; owner_step journals it after the effect returns,
        :2723-2733) -- a bare `intent` is deliberately NOT proof, since a fire
        can die before the brief lands. A `send:root` obligation is proof too:
        the root is posted only from a readable completion contract (step_run's
        ladder). Shadow owner steps (`shadow_refused`) write nothing and are
        not proof."""
        for ob in self.obligations().values():
            if ob["runId"] != run_id:
                continue
            if ob["kind"] == "send" and ob["slot"] == "root":
                return True
            d = ob.get("detail") or {}
            if ob["kind"] == "owner" and (d.get("outcome") in ("brief_written", "admitted") or
                                          d.get("briefedToken") or d.get("dispatchIntent")):
                return True
        return False

    def _hold_blind(self, run_id, phase, where, detail):
        """The ONE way a run the controller cannot see is handled: one alarm
        (deduped on the run), a journaled wait, and nothing concluded, frozen,
        posted or sent to the gate. A later fire that can see decides from
        what is actually there.

        Where it is enforced, and why each is needed:
          - step_run, every fire (`run-dir`): the run directory itself. Before
            this the ladder read an invisible directory as a run that had never
            been scaffolded, and routed a run in any phase back through the
            pre-root timeout (the PR #1066 closing-review P1).
          - pre_finish (`verdict`): the whole run tree (RunView.sight), because
            every verdict -- the timeout, an owner's early BLOCKED, the
            validated synthesis, a frozen verdict's replay, the overdue
            safety net -- is concluded there and nowhere else.
          - dispatch (`dispatch-started`): a crashed dispatch intent is judged
            ambiguous (sticky, and it permits only BLOCKED) from its start file
            being absent, outside the pre_finish funnel."""
        self.ensure_alarm(run_id, "controller_run_blind", "run-blind:{}".format(run_id[-40:]),
                          dict(detail, where=where))
        self.decide(run_id, phase, "wait", "wait", "run directory not fully visible: nothing is judged until it is",
                    where=where, **{k: v for k, v in detail.items() if k in ("path", "error")})
        return "blind"

    def step_run(self, run_id):
        obs = self.obligations()
        run_ob = obs.get(obligation_key(run_id, "run", "claim"))
        if run_ob and run_ob["state"] in ("done", "abandoned") and not self._post_finish_pending(run_id):
            return None
        claims = self.gate.active_claims()
        claim = claims.get(run_id)
        verdict_doc = self.gate.run_verdict(run_id)
        run = self.view(run_id)
        pr = (run_ob or {}).get("detail", {}).get("pr") or self.gate.pr_for_run(run_id)

        if verdict_doc and verdict_doc.get("error"):
            self.decide(run_id, None, "escalate", "coordination_model", "gate verdict.json unreadable",
                        error=verdict_doc.get("error"))
            return "unknown"
        if verdict_doc:
            fin = self._finish_receipt(run_id, run_ob, verdict_doc)
            if fin != "complete":
                # verdict.json alone is NOT a finished run: the gate writes it
                # before hold/ledger/slot cleanup. Never post_finish (and so
                # never freeze-close) until the gate's completed state agrees.
                return self._finish_incomplete(run_id, run_ob, claim, verdict_doc, fin)
            # Ours when this controller journaled a terminal verb for the run
            # that ran or may have run: whichever fire gets here, and however
            # many died on the way, reads the same answer from the journal.
            mine = False
            for verb in TERMINAL_VERBS + ("finish-resume",):
                own = obs.get(obligation_key(run_id, "gate", verb))
                if own and own["state"] == "intent":
                    # Our own terminal verb ran and the fire died before its
                    # outcome was journaled: verdict.json is that outcome.
                    self.record(run_id, "gate", verb, "done", 1, {
                        "outcome": "reconciled", "verdict": verdict_doc.get("verdict"),
                        "via": "gate runs/<runId>/verdict.json"})
                    self.decide(run_id, "verdict", "gate_reconcile", "mechanical",
                                "terminal verb outcome recovered from verdict.json", verb=verb,
                                verdict=verdict_doc.get("verdict"))
                    mine = True
                elif own and own["state"] == "done":
                    mine = True
            return self.post_finish(run_id, pr, verdict_doc.get("verdict"), external=not mine)
        if claim is None and pr in self.gate.error_prs:
            # Absence is only evidence when presence was readable.
            self.decide(run_id, None, "escalate", "coordination_model", "gate state for this PR is unreadable")
            return "unknown"
        for verb in TERMINAL_VERBS:
            own_finish = obs.get(obligation_key(run_id, "gate", verb))
            if own_finish and own_finish["state"] == "done":
                return self.post_finish(run_id, pr, own_finish["detail"].get("verdict"), external=False)
        if claim is None:
            # Not active and not finished: reclaimed or released. The alarm is
            # journaled FIRST; then pre-finish obligations are abandoned with
            # the reason on record -- except alarm posts, which still deliver.
            if self.live:
                self.ensure_alarm(run_id, "controller_run_released", "released:{}".format(run_id[-40:]),
                                  {"reason": "run no longer holds the gate slot and has no verdict"})
            obs = self.obligations()
            for ob in obs.values():
                if ob["runId"] == run_id and ob["state"] not in ("done", "delivered", "abandoned", "failed_terminal") \
                        and not (ob["kind"] == "send" and is_alarm_send(run_id, ob["slot"])):
                    self.record(run_id, ob["kind"], ob["slot"], "abandoned", ob["attempt"] or None,
                                {"reason": "run no longer holds the gate slot"})
            self.decide(run_id, "released", "log", "mechanical", "run lost the slot without a verdict")
            return "released"
        if not self._authority(run_id, run_ob, claim):
            return "held"
        if self.live:
            # Keep the claim live: a run goes reclaimable PROGRESS_STALE_SECONDS
            # after its last stamp (smoke-pr-gate.sh:1464-1478).
            ka = self.effects.keepalive(run_id, run_ob["detail"].get("ownerToken"))
            if ka and not ka.get("ok"):
                self.decide(run_id, None, "log", "mechanical", "progress stamp failed", error=ka.get("error"))

        # A directory the controller has written into but cannot see now is a
        # fault, never an unscaffolded run: held before anything below can read
        # it, write into it (the token re-issue writes briefs) or route it
        # (_hold_blind). The claim was kept alive above, so the run keeps its
        # slot while a human fixes the mount.
        expected = self._run_dir_expected(run_id)
        seen = run.visibility(expected)
        if seen != "blind" and (seen == "present") != run.exists:
            # The directory changed between the view's construction and this
            # look (an owner scaffolding it mid-fire, or a blip ending): the
            # cached view is stale in a direction nothing may judge from, so
            # it is read again rather than alarmed on.
            run = self.view(run_id)
            seen = run.visibility(expected)
        if seen == "blind":
            return self._hold_blind(run_id, None, "run-dir", {"path": run.dir})

        # Checked EVERY fire, before any owner_step can run, against the token
        # _authority has just proved is the gate's. Not on the poll-reclaim
        # edge: see _reissue_owner_token.
        if self.live:
            self._reissue_owner_token(run_id, run_ob["detail"].get("ownerToken"))

        self._alarm_overdue(run_id, None)

        # -- phase derivation (derived, never stored) --
        # THE CHALLENGER DEADLINE IS EVALUATED BEFORE INTAKE CAN RETURN.
        # Intake returns on every fire until a readable contract exists
        # and the intake step settles, and before this the deadline was only
        # evaluated further down, so a run whose owner never wrote a contract
        # (a provider park, a declination) held its PR slot with no terminal
        # path at all, past its deadline and for as long as nobody looked.
        # It runs here only
        # while the run has never posted its root (or its contract is
        # unreadable, where intake returns before the root post on every fire
        # anyway), because the root post is driven to its receipt only on the
        # fires that reach it below: past that point the check lives with the
        # lanes phase, after the root post, as it always has. `seen` is never
        # `blind` here (held above), so a run with no directory is one the
        # controller has never written into -- never briefed -- and not one
        # it merely cannot see this fire.
        if seen != "present" or run.contract_error or \
                obligation_key(run_id, "send", "root") not in self.obligations():
            ended = self._terminal_before_root(run_id, claim, run, pr)
            if ended:
                return ended
        if seen != "present" or run.contract_error:
            self.owner_step(run_id, "intake", "intake", done=False)
            if seen == "present" and run.contract_error not in ("missing",):
                self.decide(run_id, "intake", "escalate", "coordination_model",
                            "completion contract unreadable: {}".format(run.contract_error))
            return "intake"
        if self.owner_step(run_id, "intake", "intake", done=True) != "done":
            return "intake"

        if run.isdir("contact-sheet"):
            # The root post carries the critic's lines (PRP step 3), so it waits
            # for the fresh critic -- but only up to CRITIC_WAIT_SECONDS. A
            # critic that never answers (or an ambiguous dispatch, which is
            # escalated and blocks GO on its own) must not stall the campaign.
            critic = self.dispatch(run_id, "intake", "critic", CRITIC_ARTIFACT, run)
            if critic != "done":
                ob = self.obligations().get(obligation_key(run_id, "dispatch", "critic"))
                started = parse_iso(ob["history"][0].get("at")) if ob else None
                if started and (self.now - started).total_seconds() < CRITIC_WAIT_SECONDS:
                    self.decide(run_id, "intake", "wait", "wait", "critic pending before root post")
                    return "intake"
                if not ob["detail"].get("rootWithoutCritic"):
                    self.record(run_id, "dispatch", "critic", ob["state"], 1, {"rootWithoutCritic": True})
                    self.decide(run_id, "intake", "log", "mechanical",
                                "critic output not in by {}s; root post goes without the design check".format(
                                    CRITIC_WAIT_SECONDS))
        # A run follows the rule its root post states. One whose root was already
        # out when this rule came, or is replayed from a payload written before
        # it, has no `checksBy` and keeps its deadline and its early filing.
        root_ob = self.obligations().get(obligation_key(run_id, "send", "root"))
        if self._attempt_due(run_id, "root") and \
                (self.files_last(run_id) or not root_ob or root_ob["state"] != "intent"):
            hold_phase = "lanes" if root_ob else "intake"
            if not self._move_deadline(run_id, run_ob, claim, "root", hold_phase):
                return hold_phase
            self.record(run_id, "run", "claim", run_ob["state"], detail={"checksBy": claim.get("deadline") or ""})
        root = self.send(run_id, "lanes", "root")
        # PRP step 3: the sheet is a SEPARATE, later row so the host threads it
        # under the fresh root -- never before the root row exists.
        if run.has("contact-sheet/sheet.png") and root in ("enqueued", "delivered", "done"):
            self.send(run_id, "lanes", "root-sheet")

        # A verdict validated on an earlier fire is settled from the barrier on
        # every later one, whatever the phase files now say: live receipts
        # land a fire after the send, and a late challenger disposition must
        # not park a frozen challenger-timeout BLOCKED back in `lanes` (found
        # by the live replay). A frozen non-GO is
        # replayed as is; a frozen GO is re-validated and can only fall.
        vob = self.obligations().get(obligation_key(run_id, "verdict", "validated"))
        frozen = vob["detail"].get("verdict") if vob and vob["state"] == "done" else None
        # The call, once made, is followed up on every fire, like the root post:
        # its receipt sets the deadline judged below, and a GO needs it.
        called = obligation_key(run_id, "send", "evidence") in self.obligations()
        if called and frozen in (None, "GO"):
            self._call_challenger(run_id, run_ob, claim)
        if frozen:
            return self._replay_frozen_verdict(run_id, pr, claim, run, vob)
        self._take_filing(run_id, claim, run)

        # An owner may conclude BLOCKED or HUMAN_DECISION before the barriers
        # are ready (lanes that cannot be repaired). Neither verdict can clear
        # a PR, so it is taken from any phase once bound to this run; GO and
        # NO_GO still go through lanes -> preliminary -> challenger -> synthesis.
        # Found by the replay: 4/30 historical campaigns ended HUMAN_DECISION
        # over lanes the barrier never passed, and would otherwise stall.
        early, early_err = run.synthesis()
        if not early_err and isinstance(early, dict) and early.get("verdict") in ("BLOCKED", "HUMAN_DECISION"):
            held = self._hold_unrouted(run_id, pr, run, early, {"ready": False})
            if held:
                return held
            verdict, failed = validate_synthesis(run, claim.get("sha"), self.pr_heads.get(str(pr)),
                                                 {"ready": False}, run.last_identity_check(),
                                                 hold=self.live_hold(run_id), repo=self._repo())
            if self.owner_step(run_id, "synthesis", "synthesis", done=True) != "done":
                return "synthesis"
            return self.pre_finish(run_id, pr, verdict, failed, early)

        # ONE evaluation for every phase from lanes to await_challenger, before
        # any of them can judge or wait. Timeout BEFORE judgment: a run the
        # challenger deadline ends this fire must not wake its owner for a step
        # it will never use. It used to sit inside three of those phases (lanes
        # not ready, no preliminary, no disposition), which left the two that
        # wait on a settling owner -- lanes ready and preliminary written, on
        # the phase-dispatch route (_phase_owner_step) -- returning below it on
        # every fire. Nothing between here and the disposition check can end a
        # run with no disposition any other way, so evaluating it once, first,
        # reaches the same verdict those sites did on the same fire.
        timed = self._maybe_challenger_timeout(run_id, claim, run)
        if timed:
            return timed
        lanes = run.barrier("lanes")
        if not lanes.get("ready"):
            stopped = self._maybe_no_lane_work(run_id, claim, run)
            if stopped:
                return stopped
            # PUBLISHED BEFORE THE WAKE, not after: the brief is written by
            # owner_step's effect, and _brief_notes can only cite a file that
            # already exists.
            self.publish_barrier(run_id, "lanes", lanes)
            if self.live:
                self._reoffer_on_new_refusal(run_id, "lanes")
            self.owner_step(run_id, "lanes", "lanes", done=False)
            if lanes.get("invalid"):
                self.decide(run_id, "lanes", "escalate", "coordination_model",
                            "lane evidence invalid (redispatch is a judgment call)",
                            invalid=lanes.get("invalid"), reasons=(lanes.get("invalidReasons") or [])[:3])
            return "lanes"
        self.publish_barrier(run_id, "lanes", None)
        # Called when the last check is in, also while its owner's session has
        # yet to settle.
        files_last = self.files_last(run_id)
        if files_last and not called:
            self._call_challenger(run_id, run_ob, claim)
        if self.owner_step(run_id, "lanes", "lanes", done=True) != "done":
            return "lanes"

        if not run.has("coordinator/preliminary.md"):
            self.owner_step(run_id, "preliminary", "preliminary", done=False)
            return "preliminary"
        if self.owner_step(run_id, "preliminary", "preliminary", done=True) != "done":
            return "preliminary"

        if files_last and obligation_key(run_id, "send", "evidence") not in self.obligations():
            # Once the call is journaled, a GO waits for its receipt like for
            # any other post. Until then nothing here would say that it is owed.
            self.decide(run_id, "await_challenger", "wait", "wait", "the call to the challenger is still owed")
            return "await_challenger"
        if not run.filed():
            self.decide(run_id, "await_challenger", "wait", "wait", "challenger disposition pending",
                        deadline=claim.get("deadline"))
            return "await_challenger"
        # A filing that leaves checks out waits for the rest until the deadline,
        # which turns them into gaps. One that says BLOCKED has nothing to add.
        unseen = [lane for lane, status in run.reviews().items() if not status] if files_last else []
        deadline = parse_iso(claim.get("deadline"))
        if unseen and deadline and self.now < deadline and not run.challenger_blocked():
            self.decide(run_id, "await_challenger", "wait", "wait", "the challenger has not filed on every check",
                        unseen=unseen[:10], deadline=claim.get("deadline"))
            return "await_challenger"

        syn_barrier = run.barrier("synthesis")
        synthesis_doc, syn_err = run.synthesis()
        if syn_err == "missing":
            if not syn_barrier.get("ready"):
                self.publish_barrier(run_id, "synthesis", syn_barrier)
                # THE OWNER IS WOKEN HERE, not only once the barrier passes.
                # By this point every OTHER party's contribution the synthesis
                # barrier checks has already been gated above: the lanes
                # barrier is ready (:3403), coordinator/preliminary.md exists
                # (:3420) and challenger/disposition.md exists (:3426). What
                # the synthesis barrier can still report is therefore the
                # retained owner's -- `invalid[]` content it authored
                # (journeys/scope-dispositions.json, or
                # contact-sheet/dispositions.json under
                # SMOKE_VISUAL_DISPOSITIONS=1), or a `missing[]` disposition it
                # owes -- and the owner is the only judgment party the
                # controller can invoke. Returning without a wake left the
                # phase with no exit at all: the wrapper wakes on `ownerWake`
                # alone (smoke-controller-live.sh:168-175), so nobody was told;
                # and _maybe_synthesis_overdue_blocked needs the very
                # owner:synthesis obligation this branch declined to create
                # (:3461-3463), so the terminal BLOCKED safety net could not
                # fire either. This is the same blind spot as the lanes barrier
                #, on the sibling path.
                timed = self._maybe_synthesis_overdue_blocked(run_id, pr, run)
                if timed:
                    return timed
                if self.live:
                    self._reoffer_on_new_refusal(run_id, "synthesis")
                self.owner_step(run_id, "synthesis", "synthesis", done=False)
                if syn_barrier.get("invalid"):
                    self.decide(run_id, "synthesis", "escalate", "coordination_model",
                                "synthesis barrier invalid", invalid=syn_barrier.get("invalid"),
                                reasons=(syn_barrier.get("invalidReasons") or [])[:3])
                else:
                    self.decide(run_id, "synthesis", "wait", "wait", "synthesis barrier not ready",
                                missing=syn_barrier.get("missing"))
                return "synthesis"
            timed = self._maybe_synthesis_overdue_blocked(run_id, pr, run)
            if timed:
                return timed
            self.publish_barrier(run_id, "synthesis", None)
            self.owner_step(run_id, "synthesis", "synthesis", done=False)
            adj = self._adjudication(run_id, run)
            return adj or "synthesis"
        held = None if syn_err else self._hold_unrouted(run_id, pr, run, synthesis_doc, syn_barrier)
        if held:
            return held
        if self.owner_step(run_id, "synthesis", "synthesis", done=True) != "done":
            return "synthesis"
        self._adjudication(run_id, run)

        head = self.pr_heads.get(str(pr))
        verdict, failed = validate_synthesis(run, claim.get("sha"), head, syn_barrier, run.last_identity_check(),
                                             hold=self.live_hold(run_id), repo=self._repo(), files_last=files_last)
        return self.pre_finish(run_id, pr, verdict, failed, synthesis_doc if not syn_err else {})

    def _repo(self):
        return self.effects.cfg.get("repo") or getattr(self.args, "repo", None)

    def _hold_unrouted(self, run_id, pr, run, synthesis_doc, barrier):
        """None when no confirmed finding is left with no tracker and no issue
        file, or the synthesis step is closed (the owner cannot be woken for
        it; validate_synthesis fails it and the issue obligation's hold stops
        the wrapper). Otherwise the synthesis is refused through the synthesis
        barrier's invalid[] and the owner re-offered the step, before any
        issue obligation exists -- until the refusal outlives the owner SLA.
        The SLA runs from the first refusal, kept on the run's claim because
        an owner step the phase-dispatch route has not admitted yet has no
        record to carry it."""
        reasons = unrouted_findings(run, synthesis_doc, self._repo())
        ob = self.obligations().get(obligation_key(run_id, "owner", "synthesis"))
        claim = self.obligations().get(obligation_key(run_id, "run", "claim"))
        if not reasons or not claim or (ob and ob["state"] not in ("intent", "enqueued")):
            return None
        since = parse_iso(claim["detail"].get("unroutedSince"))
        if since and (self.now - since).total_seconds() > OWNER_STEP_SLA_SECONDS:
            return self._finish_unrouted_blocked(run_id, pr, synthesis_doc, reasons)
        self.publish_barrier(run_id, "synthesis", dict(
            barrier, ready=False, invalid=(barrier.get("invalid") or []) + ["synthesis.json"],
            invalidReasons=(barrier.get("invalidReasons") or []) + reasons))
        if self.live:
            self._reoffer_on_new_refusal(run_id, "synthesis")
        if not since:
            self.record(run_id, "run", "claim", claim["state"], detail={"unroutedSince": iso(self.now)})
        self.owner_step(run_id, "synthesis", "synthesis", done=False)
        self.decide(run_id, "synthesis", "escalate", "coordination_model", "confirmed finding has no tracker or issue",
                    invalid=["synthesis.json"], reasons=reasons[:3])
        return "synthesis"

    def _finish_unrouted_blocked(self, run_id, pr, synthesis_doc, reasons):
        """The unrouted refusal outlived the owner SLA: finish BLOCKED with no
        model, as an overdue synthesis after a BLOCKED challenger does, and
        without waiting on the owner's worker, which may never settle. The
        verdict is fixed here, so nothing a late write adds can make it GO."""
        self.decide(run_id, "synthesis", "log", "mechanical",
                    "confirmed finding still has no tracker or issue past the owner SLA; finishing BLOCKED model-free",
                    reasons=reasons[:3])
        return self.pre_finish(run_id, pr, "BLOCKED", ["{} (unrepaired past the owner SLA)".format(r) for r in reasons],
                               synthesis_doc)

    def _adjudication(self, run_id, run):
        """The owner asks for a fresh adjudicator by writing
        controller/adjudication-request.md (and no synthesis.json yet). The
        controller dispatches the muted one-shot; when its ruling lands the
        owner is woken again (`adjudicated`) to finish synthesis. The request
        is a pre-finish dispatch obligation, so an unanswered one blocks GO."""
        if not run.has("controller/adjudication-request.md"):
            return None
        state = self.dispatch(run_id, "synthesis", "adjudicator", ONESHOT_ARTIFACTS["adjudicator"], run)
        if state == "done":
            if not run.has("synthesis.json"):
                self.owner_step(run_id, "synthesis", "adjudicated", done=False)
            else:
                self.owner_step(run_id, "synthesis", "adjudicated", done=True)
            return None
        self.decide(run_id, "synthesis", "wait", "wait", "adjudication pending", state=state)
        return "synthesis"

    def _maybe_synthesis_overdue_blocked(self, run_id, pr, run):
        """Ruling on spec gap 3: the challenger concluded BLOCKED and the owner's
        synthesis step is past its SLA -> finish BLOCKED with no model. It can
        never produce GO (the verdict is fixed here), so it is fail-safe. Seen in
        the replay: the historical coordinator finished BLOCKED
        straight from the challenger and never wrote a synthesis."""
        ob = self.obligations().get(obligation_key(run_id, "owner", "synthesis"))
        if not ob or ob["state"] not in ("intent", "enqueued"):
            return None
        started = parse_iso(ob["history"][0].get("at"))
        if not started or (self.now - started).total_seconds() <= OWNER_STEP_SLA_SECONDS:
            return None
        challenge = run.challenge_complete()
        if not isinstance(challenge, dict) or challenge.get("disposition") != "BLOCKED":
            return None
        self.decide(run_id, "synthesis", "log", "mechanical",
                    "synthesis overdue after challenger BLOCKED; finishing BLOCKED model-free")
        return self.pre_finish(run_id, pr, "BLOCKED", [
            "synthesis overdue ({}s) and challenger disposition BLOCKED".format(OWNER_STEP_SLA_SECONDS)], {})

    def _replay_frozen_verdict(self, run_id, pr, claim, run, vob):
        """Settle a verdict validated on an earlier fire (see step_run). A
        frozen non-GO is replayed as is; a frozen GO is re-validated and can
        only fall."""
        frozen = vob["detail"].get("verdict")
        syn_doc, syn_err = run.synthesis()
        if frozen == "GO":
            verdict, failed = validate_synthesis(run, claim.get("sha"), self.pr_heads.get(str(pr)),
                                                 run.barrier("synthesis"), run.last_identity_check(),
                                                 hold=self.live_hold(run_id), repo=self._repo(),
                                                 files_last=self.files_last(run_id))
        else:
            verdict, failed = frozen, vob["detail"].get("failedChecks") or []
        return self.pre_finish(run_id, pr, verdict, failed, syn_doc if not syn_err else {},
                               terminal_verb=frozen_terminal_verb(vob["detail"]))

    def _terminal_before_root(self, run_id, claim, run, pr):
        """The terminal paths a run that has not left intake can still take,
        in the precedence the ladder below gives them:

        1. A non-GO verdict frozen on an earlier fire settles, whatever the
           phase files say now. The challenger-timeout this function raises
           takes two fires -- its verdict post is receipted on the second
           (issue comment) -- and a disposition landing between
           them makes the timeout condition false; without this the second
           fire would fall back into intake and the frozen verdict would never
           finish, which is the stall the ladder's own replay exists to
           end. A frozen GO is left to the ladder: it needs a disposition, so
           the deadline cannot be what ended it, and its re-validation waits
           on the root post the ladder drives.
        2. An owner's own BLOCKED/HUMAN_DECISION synthesis is taken by the
           ladder ("An owner may conclude ..." below) and is never pre-empted
           by a timeout -- but only where the ladder can reach it, which needs
           a readable contract: validate_synthesis binds its sourceSha to the
           contract's (:2036-2043), so without one it could only be BLOCKED.
        3. The challenger deadline itself."""
        vob = self.obligations().get(obligation_key(run_id, "verdict", "validated"))
        if vob and vob["state"] == "done" and vob["detail"].get("verdict") != "GO":
            return self._replay_frozen_verdict(run_id, pr, claim, run, vob)
        if run.exists and not run.contract_error:
            early, early_err = run.synthesis()
            if not early_err and isinstance(early, dict) and early.get("verdict") in ("BLOCKED", "HUMAN_DECISION"):
                return None
        self._take_filing(run_id, claim, run)
        timed = self._maybe_challenger_timeout(run_id, claim, run)
        if timed or not run.contract_error:
            return timed
        return self._maybe_no_lane_work(run_id, claim, run)

    def checks_by(self, run_id):
        """The checks' overall limit, for a run whose root post told the
        challenger to file after the last check. None for an older run."""
        ob = self.obligations().get(obligation_key(run_id, "run", "claim")) or {}
        return (ob.get("detail") or {}).get("checksBy")

    def files_last(self, run_id):
        return self.checks_by(run_id) is not None

    def view(self, run_id):
        run = RunView(self.args.run_root, run_id)
        if self.files_last(run_id):
            run.filing = self.obligations()[obligation_key(run_id, "run", "claim")]["detail"].get("filing") or {}
        return run

    def _take_filing(self, run_id, claim, run):
        """Journal the challenger's filing, for a run whose challenger files
        last. From here on the run is judged by that copy, which a newer
        version written by the deadline replaces until the verdict is fixed."""
        if not self.files_last(run_id):
            return
        ob = self.obligations()[obligation_key(run_id, "run", "claim")]
        run.filing = ob["detail"].get("filing") or {}
        filing, refused = run.read_filing(claim.get("sha"), parse_iso(claim.get("deadline")))
        if refused:
            self.decide(run_id, "await_challenger", "log", "mechanical", "the challenger's filing does not count", why=refused)
        if filing and filing != run.filing:
            self.record(run_id, "run", "claim", ob["state"], detail={"filing": filing})
            run.filing = filing

    def _attempt_due(self, run_id, slot):
        """Will send() put an attempt of this post out this fire? A first
        attempt, a replay of one that never reached the helper, or a new one
        after a definitive failed receipt."""
        ob = self.obligations().get(obligation_key(run_id, "send", slot))
        if ob is None:
            return True
        state, attempt = ob["state"], ob["attempt"]
        if state == "intent":
            return True
        if state == "enqueued":
            return self.receipts.get(send_id(ob["key"], attempt)) == "failed" and attempt < MAX_SEND_ATTEMPTS
        return state == "failed" and attempt < MAX_SEND_ATTEMPTS

    def _move_deadline(self, run_id, run_ob, claim, slot, hold_phase):
        """Before an attempt of `slot` goes out, the gate moves the deadline to
        what the run then waits for: the checks (root) or the challenger
        (evidence). False holds the post a fire, because the gate decided
        nothing: without the move, the deadline in force would end the run
        while it does what the post asks for. That deadline bounds the wait:
        past it the post goes out and the timeout path takes over."""
        if not self.live or not claim or (claim.get("startedAt") and not claim.get("provisional")):
            return True
        started = self.effects.challenger_start(run_id, run_ob["detail"].get("ownerToken"), root=slot == "root")
        if not started:
            return True
        deadline = parse_iso(claim.get("deadline"))
        if started.get("ok"):
            self._note_challenger_start(run_id, claim, started)
        elif deadline and self.now < deadline and \
                (self._undecided(run_id, started) or (slot == "root" and not started.get("refusal"))):
            self.decide(run_id, hold_phase, "wait", "wait", "challenger-start could not act yet; {} post deferred".format(
                slot), refusal=started.get("refusal"), error=started.get("error"))
            return False
        elif not started.get("refusal"):
            # A coded refusal (no deadline, window closed or expired) is the
            # gate stating a fact the timeout path already acts on; only an
            # uncoded failure is news.
            self.decide(run_id, "lanes", "log", "mechanical",
                        "challenger-start failed; the deadline in force stands", error=started.get("error"))
        return True

    def _undecided(self, run_id, started):
        """A refused `challenger-start` that is worth repeating: the gate could
        not look (alarmed), its lock was busy, it never answered, or the lease
        has lapsed and the next poll reclaims it."""
        meaning = GATE_REFUSALS.get(started.get("refusal"))
        if meaning == "blind":
            self.ensure_alarm(run_id, "controller_gate_blind", "gate-blind:challenger-start",
                              {"verb": "challenger-start", "refusal": started.get("refusal"),
                               "error": started.get("error")})
        return meaning in ("blind", "wait") or bool(started.get("retryable"))

    def _call_challenger(self, run_id, run_ob, claim):
        """Every check is in: tell the challenger once, and give it its window
        from the delivery of that post."""
        if self._attempt_due(run_id, "evidence") and \
                not self._move_deadline(run_id, run_ob, claim, "evidence", "await_challenger"):
            return
        if self.send(run_id, "await_challenger", "evidence") == "delivered" and self.live and claim:
            self._confirm_challenger_start(run_id, run_ob, claim)

    def _note_challenger_start(self, run_id, claim, started):
        self.gate.note_challenger_start(run_id, started["deadline"], started["startedAt"], started.get("provisional"))
        claim.update({"deadline": started["deadline"], "startedAt": started["startedAt"],
                      "provisional": started.get("provisional")})

    def _confirm_challenger_start(self, run_id, run_ob, claim):
        """The `evidence` post is delivered: move the challenger's start to the
        delivery time the host recorded, once. The outcome is journaled on that
        post's own obligation, so a settled confirm is never asked again; one
        the gate could not decide is asked again next fire with the same
        delivery time, so waiting costs the challenger nothing. The deadline in
        force bounds that: once it passes, the timeout path below acts."""
        ob = self.obligations().get(obligation_key(run_id, "send", "evidence"))
        detail = (ob or {}).get("detail") or {}
        if not detail.get("deliveredAt") or detail.get("challengerStart"):
            return
        started = self.effects.challenger_start(run_id, run_ob["detail"].get("ownerToken"),
                                                delivered_at=detail["deliveredAt"])
        if not started:
            return
        if started.get("ok"):
            self._note_challenger_start(run_id, claim, started)
            outcome = "confirmed"
        elif self._undecided(run_id, started):
            self.decide(run_id, "await_challenger", "wait", "wait", "challenger-start could not confirm the delivered post yet",
                        refusal=started.get("refusal"), error=started.get("error"))
            return
        else:
            if not started.get("refusal"):
                self.decide(run_id, "lanes", "log", "mechanical",
                            "challenger-start at delivery failed; the deadline in force stands",
                            error=started.get("error"))
            outcome = started.get("refusal") or "failed"
        self.record(run_id, "send", "evidence", ob["state"], ob["attempt"], {"challengerStart": outcome})

    def _maybe_challenger_timeout(self, run_id, claim, run):
        deadline = parse_iso(claim.get("deadline"))
        # has() is False for "could not look" too; that is safe ONLY because
        # the timeout concludes through pre_finish, which holds any run whose
        # tree it cannot fully read before freezing or posting anything.
        if not deadline or self.now < deadline or run.filed():
            return None
        call = self.obligations().get(obligation_key(run_id, "send", "evidence"))
        if call:
            if self.live and call["detail"].get("deliveredAt") and not call["detail"].get("challengerStart"):
                return None  # the gate has yet to count the window from that delivery
            checks_by = parse_iso(self.checks_by(run_id))
            if checks_by and self.now < checks_by and not run.barrier("lanes").get("ready"):
                return None  # a check is being redone, within the checks' own limit
        # `challenger-timeout` IS the terminal verb: it records no-disposition
        # and runs `finish ... BLOCKED` itself (smoke-pr-gate.sh:4673-4679), so
        # the controller must not call `finish` after it.
        why = self._checks_open(run) if self.files_last(run_id) and not call else "no disposition"
        return self.pre_finish(run_id, claim.get("pr"), "BLOCKED", ["challenger-timeout: {} by {}".format(
            why, claim.get("deadline"))], {}, terminal_verb="challenger-timeout")

    @staticmethod
    def _checks_open(run):
        names = ", ".join(lane for lane, m in run.markers().items() if m["error"])
        return "checks not finished ({})".format(names[:200] or "the lanes barrier refuses their evidence")

    def _nothing_running(self, run_id, run):
        """Positive evidence only, because "no lane finished yet" is also what a
        slow first lane looks like, and a `progress` stamp cannot tell them
        apart: the controller's own keepalive stamps on every fire. A challenger
        that filed BLOCKED has closed the campaign, and the host can say a
        dispatched owner's turn ended. Anything else, a status it cannot read
        and a brief-route owner it cannot see included, counts as still running."""
        if run.challenger_blocked():
            return True
        detail = (self.obligations().get(obligation_key(run_id, "owner", "lanes")) or {}).get("detail") or {}
        if not detail.get("dispatch") or detail.get("dispatchIntent"):
            return False
        status = self.effects.owner_status(detail["dispatch"])
        return bool(status) and (status.get("settlement") or {}).get("state") == "settled"

    def _maybe_no_lane_work(self, run_id, claim, run):
        """The lanes barrier is not ready and nothing else can end this run: the
        synthesis safety net sits behind that barrier, and the owner step is
        only ever re-offered. Goes out through `finish`, which the gate does
        not refuse on a disposition, and only as BLOCKED, so it can neither
        carry evidence forward nor clear a PR. Two ends: no lane finished and
        nothing is working on one; or, where the challenger files last, the
        checks' overall limit has passed with a filing already there, which
        `challenger-timeout` refuses."""
        limit = parse_iso(claim.get("deadline"))
        if self.files_last(run_id):
            checks_by = parse_iso(self.checks_by(run_id))
            if checks_by and self.now >= checks_by:
                return self.pre_finish(run_id, claim.get("pr"), "BLOCKED", ["lanes-timeout: {} by {}".format(
                    self._checks_open(run), iso(checks_by))], {})
            step = self.obligations().get(obligation_key(run_id, "owner", "lanes"))
            began = parse_iso(step["history"][0].get("at")) if step else None
            limit = began and began + dt.timedelta(seconds=IDLE_LANES_SECONDS)
        elif not run.has("challenger/disposition.md"):
            return None
        if not limit or self.now < limit or not run.no_lane_marker() or not self._nothing_running(run_id, run):
            return None
        return self.pre_finish(run_id, claim.get("pr"), "BLOCKED", [
            "no-lane-work: no lane finished by {} and nothing is running".format(iso(limit))], {})

    def pre_finish(self, run_id, pr, verdict, failed, synthesis_doc, terminal_verb="finish"):
        phase = "verdict"
        # EVERY verdict is concluded here and nowhere else, so this is where
        # "could not look" is kept from becoming one: nothing is frozen,
        # posted, filed or sent to the gate while any part of the run tree
        # cannot be read (RunView.sight, _hold_blind). `absent` passes -- a
        # run the controller never wrote into and cannot find (a run timed
        # out before it was ever briefed) has nothing to be blind to, and the
        # gate still reads the disposition through its own root before it
        # accepts a timeout.
        run = self.view(run_id)
        sight, why = run.sight(self._run_dir_expected(run_id))
        if sight == "blind":
            return self._hold_blind(run_id, phase, "verdict", why)
        # The verdict is frozen the first time it validates, because the
        # verdict post is rendered from it. Later fires only re-check a frozen
        # GO: if it no longer validates (the PR head moved, evidence changed),
        # finish goes BLOCKED with an alarm -- a GO is never upgraded into and
        # a non-GO is never changed after its post.
        vob = self.obligations().get(obligation_key(run_id, "verdict", "validated"))
        if vob is None:
            detail = {"verdict": verdict, "failedChecks": failed, "terminalVerb": terminal_verb}
            unchallenged = [lane for lane, status in run.reviews().items() if not status] if self.files_last(run_id) else []
            if unchallenged:
                detail["unchallenged"] = unchallenged
            self.record(run_id, "verdict", "validated", "done", 1, detail)
        else:
            frozen = vob["detail"].get("verdict")
            if frozen == "GO" and verdict != "GO":
                failed = failed + ["verdict changed after validation: GO no longer holds"]
                self.ensure_alarm(run_id, "controller_verdict_superseded", "verdict-superseded:{}".format(run_id[-24:]),
                                  {"failedChecks": failed})
                if not vob["detail"].get("superseded"):
                    self.record(run_id, "verdict", "validated", "done", 1, {"superseded": True})
                verdict = "BLOCKED"
            elif frozen != "GO":
                verdict, failed = frozen, vob["detail"].get("failedChecks") or []
                terminal_verb = frozen_terminal_verb(vob["detail"])
        self.decide(run_id, phase, "validate", "mechanical", "verdict validated", verdict=verdict, failedChecks=failed)
        findings = filed_finding_ids(synthesis_doc, run.markers())
        # EVERY check that can still change the verdict is settled before any
        # verdict post is prepared or sent, so a fire can never post one
        # verdict and finish another. The issues are driven first; while any
        # of them (or any other non-publication obligation) is still open the
        # verdict is not final and nothing is posted this fire. That cannot
        # starve the post: a fire whose time the issues spent defers it
        # (deferred, never a failure), and the next fire finds them settled.
        states = []
        refused_at = parse_iso((self.obligations().get(obligation_key(run_id, "run", "claim")) or {"detail": {}})[
            "detail"].get("unroutedSince"))
        for fid in findings:
            slot = "issue:{}".format(fid)
            state = self.github(run_id, phase, slot)
            if state == "held":
                # Waited on like any open obligation, up to the owner SLA,
                # counted from the synthesis refusal when one preceded it.
                ob = self.obligations()[obligation_key(run_id, "gh", slot)]
                started = min(t for t in (parse_iso(ob["history"][0].get("at")), refused_at, self.now) if t)
                age = (self.now - started).total_seconds()
                state = "intent"
                if age > OWNER_STEP_SLA_SECONDS:
                    state = "failed_terminal"
                    self.record(run_id, "gh", slot, state, 1, {"reason": "held unfiled for {}s: {}".format(
                        int(age), ob["detail"].get("error"))})
            states.append(("gh", slot, state))
        self._settle_alarm_sends(run_id)
        # failed_terminal and dispatch-ambiguous obligations keep their
        # escalation evidence and permit ONLY finish BLOCKED (spec rev 3) --
        # except a verdict post and the alarms about it: a post that cannot be
        # published says nothing about the build, so the verdict stands and
        # the failure is recorded beside it (_record_unpublished).
        blocking = []
        for ob in self.obligations().values():
            if ob["runId"] != run_id:
                continue
            if ob["state"] == "failed_terminal" and ob["kind"] != "gate":
                if not self._is_publication(ob):
                    blocking.append("obligation {}:{} is failed_terminal".format(ob["kind"], ob["slot"]))
            elif ob["kind"] == "dispatch" and ob["detail"].get("ambiguous"):
                # Sticky (spec rev 3): once escalated, a late artifact does not
                # clear the hold -- a human does, by finishing the run.
                blocking.append("obligation dispatch:{} is ambiguous".format(ob["slot"]))
        if blocking and verdict != "BLOCKED":
            failed = failed + blocking
            verdict = "BLOCKED"
        if verdict == "GO":
            # GO needs EVERY journaled pre-finish obligation receipted -- not just
            # the ones assembled above: a critic still enqueued, a root post or
            # alarm awaiting its receipt. Young ones are waited on; one older
            # than the owner SLA can no longer be assumed to land, so GO is
            # refused (BLOCKED, naming it) rather than waited on forever. The
            # verdict posts and their alarms are judged below, never here.
            for ob in self.obligations().values():
                if ob["runId"] != run_id or ob["kind"] not in PRE_FINISH_KINDS or ob["slot"] in POST_FINISH_SLOTS:
                    continue
                if ob["state"] in TERMINAL_OK or self._is_publication(ob):
                    continue
                if ob["kind"] == "dispatch" and run.has(ONESHOT_ARTIFACTS.get(ob["slot"], CRITIC_ARTIFACT)):
                    continue  # its evidence is in; dispatch() records done on its next pass
                started = parse_iso(ob["history"][0].get("at"))
                age = (self.now - started).total_seconds() if started else OWNER_STEP_SLA_SECONDS + 1
                label = "{}:{} is {}".format(ob["kind"], ob["slot"], ob["state"])
                if age > OWNER_STEP_SLA_SECONDS:
                    failed = failed + ["obligation {} after {}s (GO needs it receipted)".format(label, int(age))]
                    verdict = "BLOCKED"
                elif (ob["kind"], ob["slot"]) not in {(k, sl) for k, sl, _ in states}:
                    states.append((ob["kind"], ob["slot"], "enqueued" if ob["state"] == "enqueued" else "intent"))
        pending = [s for s in states if s[2] in ("intent", "enqueued", "budget")]
        if pending:
            self.decide(run_id, phase, "wait", "wait", "pre-finish obligations pending", pending=pending,
                        postsHeld=True)
            return "verdict"
        # The verdict is final for this fire. Each post is first aligned with
        # it (_align_publication): one that has not gone out is re-pointed at
        # this verdict, one that went out with another is never re-sent and
        # is alarmed. The PR comment goes after the chat post: its body lists
        # the findings matched to existing issues (_dedup_note).
        hint = {"verdict": verdict, "failedChecks": failed[:4]}
        for kind, slot in PUBLICATION_SLOTS:
            # Before EACH post, not once before both: a hold raised while the
            # chat post is being sent must not let the PR comment say GO.
            if verdict == "GO" and self._hold_changed(run_id, run, phase):
                return "verdict"
            if self._align_publication(run_id, phase, kind, slot, hint) == "superseded":
                continue
            states.append((kind, slot, self.send(run_id, phase, slot, hint=hint) if kind == "send" else
                           self.github(run_id, phase, slot, hint=hint)))
        unpublished = self._unpublished(run_id)
        vob = self.obligations().get(obligation_key(run_id, "verdict", "validated")) or {"detail": {}}
        if unpublished or vob["detail"].get("publicationFailed"):
            # Kept current: a post re-pointed and published since clears it.
            self._record_unpublished(run_id, phase, verdict, failed, unpublished)
        # A verdict post still open is waited on as before (a missing receipt
        # is ambiguous, never resent); only its age no longer refuses GO.
        pending = [s for s in states if s[2] in ("intent", "enqueued", "budget")]
        if pending:
            self.decide(run_id, phase, "wait", "wait", "pre-finish obligations pending", pending=pending)
            return "verdict"
        claim_sha = (self.gate.active_claims().get(run_id) or {}).get("sha")
        if verdict == "GO" and failed:
            # Unreachable by construction; asserted so a future edit cannot
            # turn a failed check into a GO finish.
            raise ControllerError("refusing finish GO with failed checks: {}".format(failed))
        if verdict == "GO" and self._hold_changed(run_id, run, phase):
            return "verdict"
        terminal_verb = self._publish_verb(run_id, run, terminal_verb)
        self.decide(run_id, phase, "finish", "mechanical", "all pre-finish obligations settled",
                    verdict=verdict, failedChecks=failed, verb=terminal_verb)
        state = self._terminal_call(run_id, phase, terminal_verb, claim_sha, verdict)
        if state == "failed_terminal" and terminal_verb == "challenger-timeout":
            # A refusal that proves the premise false changes the verb in the
            # fire that received it, not a fire later (_publish_verb reads the
            # same record). Any other refusal leaves the verb as it is, so the
            # run stays escalated and unpublished.
            fallback = self._publish_verb(run_id, run, terminal_verb)
            if fallback != terminal_verb:
                terminal_verb = fallback
                self.decide(run_id, phase, "finish", "mechanical", "challenger-timeout moot: publishing through finish",
                            verdict=verdict, failedChecks=failed, verb=terminal_verb)
                state = self._terminal_call(run_id, phase, terminal_verb, claim_sha, verdict)
        if state in TERMINAL_OK:
            # PRP step 7: the freeze-PR close follows finish in the same turn.
            return self.post_finish(run_id, pr, verdict, external=False)
        return "verdict"

    def _hold_changed(self, run_id, run, phase):
        """True when the live hold, read again now, no longer lets this run's
        synthesis finish GO. Validation read it earlier in this fire; a hold
        raised or replaced since then would otherwise be deleted by this GO's
        finish. Nothing is posted or finished this fire, and the next fire's
        frozen-GO re-validation concludes it (BLOCKED, superseded)."""
        doc, err = run.synthesis()
        moved, carried = hold_checks(run, doc if not err else None, self.live_hold(run_id))
        if not moved and not carried:
            return False
        self.decide(run_id, phase, "wait", "wait", "live hold changed after validation; GO is re-validated next fire",
                    failedChecks=moved, carried=carried)
        return True

    def _is_publication(self, ob):
        """A verdict post (PUBLICATION_SLOTS), or an alarm raised about one."""
        if (ob["kind"], ob["slot"]) in PUBLICATION_SLOTS:
            return True
        return ob["kind"] == "send" and str(ob["slot"]).startswith("alarm:") and \
            bool(self._publication_of(ob))

    def _publication_of(self, ob):
        """The verdict post an alarm is about, or None. New alarms carry it
        (`publicationOf`); one journaled by a controller that predates the
        field is read from its fingerprint (`<cause>:<key12>`, every cause that
        names a post's obligation key) or, failing that, from its hint."""
        d = ob.get("detail") or {}
        if d.get("publicationOf"):
            return d["publicationOf"]
        fp = str(d.get("fingerprint") or str(ob["slot"])[len("alarm:"):])
        m = re.fullmatch(r"(?:send-failed|send-budget|controller_send_failed|controller_gh_failed|overdue|"
                         r"publication-failed|publication-superseded):([0-9a-f]{12})", fp)
        for kind, slot in PUBLICATION_SLOTS:
            if m and obligation_key(ob["runId"], kind, slot)[:12] == m.group(1):
                return "{}:{}".format(kind, slot)
        hint = d.get("hint") if isinstance(d.get("hint"), dict) else {}
        detail = hint.get("detail") if isinstance(hint.get("detail"), dict) else {}
        trigger = hint.get("trigger")
        if trigger in ("controller_send_failed", "controller_send_budget") and detail.get("slot") == "verdict":
            return "send:verdict"
        if trigger == "controller_gh_failed" and detail.get("slot") == "pr-comment":
            return "gh:pr-comment"
        if trigger == "controller_obligation_overdue" and detail.get("obligation") in ("send:verdict", "gh:pr-comment"):
            return detail["obligation"]
        return None

    def _record_unpublished(self, run_id, phase, verdict, failed, unpublished):
        """The verdict stands; what could not be published is recorded on the
        verdict's own journal record (machine-readable, beside the verdict it
        did not carry), decided, and alarmed once per post. `publicationHint`
        is what the posts render after finish (_republish)."""
        for item in unpublished:
            kind, _, slot = item["obligation"].partition(":")
            label = publication_label(kind, slot)
            if label and item["state"] == "failed_terminal":
                self.ensure_alarm(run_id, "controller_publication_failed",
                                  "publication-failed:{}".format(obligation_key(run_id, kind, slot)[:12]),
                                  dict(item, verdict=verdict), publication=label)
        vob = self.obligations().get(obligation_key(run_id, "verdict", "validated"))
        hint = {"verdict": verdict, "failedChecks": failed[:4]}
        if vob and vob["detail"].get("publicationFailed") == unpublished and \
                vob["detail"].get("publicationHint") == hint:
            return
        self.record(run_id, "verdict", "validated", "done", 1, {"publicationFailed": unpublished,
                                                                "publicationHint": hint})
        self.decide(run_id, phase, "publication_failed", "mechanical",
                    "a verdict post could not be published; the validated verdict stands" if unpublished else
                    "every verdict post now carries the verdict; the earlier publication failure is cleared",
                    verdict=verdict, unpublished=unpublished)

    def _unpublished(self, run_id):
        """The run's verdict posts that did not publish the verdict: terminal
        (the posts, and the alarms about them), or superseded by a later
        verdict (_align_publication)."""
        out = []
        for ob in self.obligations().values():
            if ob["runId"] != run_id or not self._is_publication(ob):
                continue
            last = ob["history"][-1].get("detail") or {}
            if ob["detail"].get("superseded"):
                out.append({"obligation": "{}:{}".format(ob["kind"], ob["slot"]), "state": ob["state"],
                            "reason": ob["detail"].get("supersededReason")})
            elif ob["state"] == "failed_terminal":
                out.append({"obligation": "{}:{}".format(ob["kind"], ob["slot"]), "state": ob["state"],
                            "reason": last.get("reason")})
        return sorted(out, key=lambda x: x["obligation"])

    def _align_publication(self, run_id, phase, kind, slot, want):
        """Make a verdict post carry `want` (the verdict and failed checks
        this run now finishes with) before it is driven. "new"/"ok": nothing
        to change. "retargeted": the post has not gone out, so it is re-pointed
        -- its hint replaced and its payload rendered afresh under a new
        revision; the helper's id check (send) or the marker search (gh) still
        catches one that did go out (_publication_superseded). "superseded": it
        went out (or may have) with another verdict, so it is never re-sent,
        and an alarm states the verdict the run finishes with."""
        ob = self.obligations().get(obligation_key(run_id, kind, slot))
        if not ob:
            return "new"
        d = ob["detail"]
        if d.get("superseded"):
            return "superseded"
        have = d.get("hint")
        if have is None and kind == "send":
            # Every controller has journaled a chat post's hint with its first
            # intent; one without is a send refused by budget before any
            # intent, so no payload and no post exist.
            if ob["state"] not in TERMINAL_OK | {"abandoned"}:
                self.record(run_id, kind, slot, ob["state"], ob["attempt"] or None, {"hint": want})
            return "ok"
        if have is None:
            # A PR comment journaled before posts recorded their verdict (a
            # controller from before this install): what it carries, or the
            # write-once payload it left, is UNKNOWN. One that went out is
            # superseded; one still open is re-pointed, so its payload is
            # rendered afresh under a new identity and the marker search
            # decides whether the old one had already landed (stale ->
            # superseded).
            if ob["state"] in TERMINAL_OK:
                return self._publication_superseded(run_id, phase, kind, slot, {"verdict": "unknown"}, want)
            have = {}
        if have == want:
            return "ok"
        if ob["state"] in ("enqueued", "delivered", "done"):
            return self._publication_superseded(run_id, phase, kind, slot, have, want)
        n = int(d.get("retarget") or 0) + 1
        self.record(run_id, kind, slot, "failed" if ob["state"] == "failed" else "intent", ob["attempt"] or None,
                    {"hint": want, "retarget": n, "effectFailures": 0})
        self.decide(run_id, phase, "republish", "mechanical", "verdict post re-pointed at the verdict the run finishes "
                    "with", slot=slot, kind=kind, posted=have.get("verdict"), verdict=want.get("verdict"), retarget=n)
        return "retargeted"

    def _publication_superseded(self, run_id, phase, kind, slot, have, want, attempt=None):
        """A post that went out (or may have) with a verdict the run no longer
        finishes with. It is not re-sent and not waited on; the alarm, raised
        once, says which verdict the run finishes with."""
        label = "{}:{}".format(kind, slot)
        key = obligation_key(run_id, kind, slot)
        why = "carries {} but the run finishes {}".format(have.get("verdict"), want.get("verdict"))
        self.ensure_alarm(run_id, "controller_publication_superseded", "publication-superseded:{}".format(key[:12]),
                          {"obligation": label, "posted": have.get("verdict"), "verdict": want.get("verdict"),
                           "failedChecks": want.get("failedChecks")}, publication=label)
        ob = self.obligations().get(key) or {"state": "intent", "attempt": 0, "detail": {}}
        if not ob["detail"].get("superseded"):
            self.record(run_id, kind, slot, ob["state"] if ob["state"] in TERMINAL_OK else "abandoned",
                        attempt or ob["attempt"] or None, {"superseded": True, "supersededReason": why})
            self.decide(run_id, phase, "escalate", "coordination_model", "controller_publication_superseded",
                        slot=slot, kind=kind, reason_detail=why)
        return "superseded"

    def _terminal_call(self, run_id, phase, verb, claim_sha, verdict):
        args = [run_id] if verb == "challenger-timeout" else [claim_sha, run_id, verdict]
        return self.gate_verb(run_id, phase, verb, args, verdict, trailing=self._clear_hold_arg(run_id, verdict))

    def _clear_hold_arg(self, run_id, verdict):
        """The gate's --clear-hold authorization for a GO finish, re-derived at
        the call: the live hold's runId when this run's synthesis disposes of
        it as resolved or not-in-range with valid evidence. Otherwise nothing,
        and the gate keeps any other run's HUMAN_DECISION hold it finds."""
        if verdict != "GO":
            return []
        held, err = self.live_hold(run_id)
        if err or not held:
            return []
        run = RunView(self.args.run_root, run_id)
        doc, serr = run.synthesis()
        failed, carried = hold_checks(run, doc if not serr else None, (held, None))
        if failed or carried:
            return []
        return ["--clear-hold=" + held["runId"]]

    def _publish_verb(self, run_id, run, verb):
        """The terminal verb a (possibly replayed) verdict is published through.

        INVARIANT, keyed on the gate's machine-readable refusal code
        (GATE_REFUSALS), never on its prose or the controller's guess:
          - a verb refused for a PERMANENT reason is never re-selected;
          - a verb refused because the gate COULD NOT SEE (run root unset or
            unreadable) or has not reached the deadline is retried -- it is
            never recorded failed_terminal (gate_verb);
          - ONLY a refusal that proves the premise false (`disposition-filed`)
            changes the verb, to `finish`.
        The verb is frozen with the verdict, but `challenger-timeout` is
        refused by the real gate once it sees a disposition, and a disposition
        can land after the timeout froze its BLOCKED. gate_verb records a
        permanent refusal failed_terminal and afterwards returns it without
        calling the gate (this file, :2448-2449), so re-selecting the verb
        wedged the run for good -- a wedge since live mode (#945), found three
        ways in PR #1066: a fake gate that never refused, a frozen verb replayed
        after a late disposition, and a controller read of the disposition
        (nonempty_file, which rejects symlinks) that disagreed with the gate's
        `[ -s ]`. Round 3 of the same review found that falling back on ANY
        refusal was fail-open: a gate that cannot read the run root would have
        had a possibly healthy campaign published BLOCKED over a mount fault.

        1. Once the gate has refused `challenger-timeout` for this run with
           `disposition-filed`, the verdict goes out through `finish`, whatever
           the controller would predict: that record is the gate's own ground
           truth, so no divergence in how the two read the run tree -- a
           symlink, permissions, a race -- can send the moot verb again.
           `finish` BLOCKED has no disposition precondition
           (smoke-pr-gate.sh:3976-4127) and publishes the same verdict. Every
           other permanent refusal, including `no-deadline` and any code not in
           GATE_REFUSALS, leaves the verb as it is: escalated by gate_verb's
           alarm and NOT published -- an unknown code fails closed.
        2. Before any refusal, the controller predicts with the gate's own test
           -- `[ -s ]`: stat through symlinks, any file type, size > 0 -- only
           to avoid spending a fire on a refusal it can see coming. This is
           deliberately NOT RunView.has: nonempty_file rejects a symlink so a
           link cannot make evidence out of content outside the run tree, and
           that containment stays in force everywhere evidence is judged
           (including _maybe_challenger_timeout, which decides whether the
           challenger filed). Here only a size is read, never content, and the
           only thing it can change is WHICH verb publishes a BLOCKED that is
           already decided, so following the link grants nothing."""
        if verb != "challenger-timeout":
            return verb
        ob = self.obligations().get(obligation_key(run_id, "gate", "challenger-timeout"))
        if ob and ob["state"] == "failed_terminal":
            if GATE_REFUSALS.get(ob["detail"].get("refusal")) == "premise-false":
                return "finish"
            return verb  # permanent and escalated; gate_verb answers failed_terminal without a call
        try:
            if os.stat(run.path("challenger/disposition.md")).st_size > 0:
                return "finish"
        except OSError:
            pass
        return verb

    def _post_finish_pending(self, run_id):
        for ob in self.obligations().values():
            if ob["runId"] == run_id and ob["slot"] in POST_FINISH_SLOTS and ob["state"] not in (
                    "done", "delivered", "abandoned", "failed_terminal"):
                return True
        return bool(self._unpublished_after_finish(run_id))

    def _unpublished_after_finish(self, run_id):
        """The verdict posts still owed once THIS controller has finished the
        run: open (intent, enqueued, a failed receipt with attempts left), or
        failed_terminal on effect failures with a re-offer left -- for
        PUBLICATION_REDRIVE_SECONDS after the finish. A budget refusal or
        MAX_SEND_ATTEMPTS failed receipts are never re-offered: both are the
        host's own definitive answer."""
        run_ob = self.obligations().get(obligation_key(run_id, "run", "claim"))
        if not run_ob or run_ob["state"] != "done" or run_ob["detail"].get("finishedBy") != "controller":
            return []
        done_at = next((parse_iso(h.get("at")) for h in run_ob["history"] if h.get("state") == "done"), None)
        if not done_at or (self.now - done_at).total_seconds() > PUBLICATION_REDRIVE_SECONDS:
            return []
        out = []
        for kind, slot in PUBLICATION_SLOTS:
            ob = self.obligations().get(obligation_key(run_id, kind, slot))
            if not ob:
                continue
            last = ob["history"][-1].get("detail") or {}
            if ob["state"] in ("intent", "enqueued", "failed") or (
                    ob["state"] == "failed_terminal" and re.fullmatch(r"\d+ failures", str(last.get("reason"))) and
                    int(ob["detail"].get("publicationReoffers") or 0) < PUBLICATION_REOFFERS):
                out.append(ob)
        return out

    def _republish(self, run_id):
        """Drive the verdict posts the finish went out without, on the fires
        after it (never the finishing fire, which just drove them). A post
        that went terminal on effect failures is re-offered: its SAME attempt
        reopens with a fresh failure count, so the idempotent helper replay or
        the marker search decides whether it lands -- never a second post."""
        # Rendered from the verdict the run FINISHED with, never a hint or
        # payload left from before a later change of verdict.
        finished = (self.obligations().get(obligation_key(run_id, "run", "claim")) or {"detail": {}})["detail"].get(
            "verdict")
        vob = self.obligations().get(obligation_key(run_id, "verdict", "validated")) or {"detail": {}}
        hint = vob["detail"].get("publicationHint") or {}
        if hint.get("verdict") != finished:
            hint = {"verdict": finished, "failedChecks": []}
        for ob in self._unpublished_after_finish(run_id):
            if any(h.get("fire") == self.fire for h in ob["history"]):
                continue
            kind, slot = ob["kind"], ob["slot"]
            if self._align_publication(run_id, "finished", kind, slot, hint) == "superseded":
                continue
            ob = self.obligations()[ob["key"]]
            if ob["state"] == "failed_terminal":
                n = int(ob["detail"].get("publicationReoffers") or 0) + 1
                self.record(run_id, kind, slot, "intent", ob["attempt"] or 1,
                            {"effectFailures": 0, "publicationReoffers": n})
                self.decide(run_id, "finished", "republish", "mechanical", "verdict post re-offered after finish",
                            slot=slot, kind=kind, reoffer=n)
            state = self.send(run_id, "finished", slot) if kind == "send" else \
                self.github(run_id, "finished", slot, hint=hint)
            if state in TERMINAL_OK:
                self.decide(run_id, "finished", "log", "mechanical", "verdict post published after finish",
                            slot=slot, kind=kind)

    def _hold_kept(self, run_id, pv, obs, ordinary):
        """The hold this run's finish kept, or None. Sources, first answer wins:
        the gate result this controller journaled with its own terminal verb;
        the handoff ledger, append-only, whose latest line for the run wins as
        it does for the develop gate; the PR receipt, which the PR's next
        finish replaces, only while it still names the run; and the gate's own
        classification of the PR as ordinary, since only a freeze PR's finish
        touches the hold. With none of them and the ledger unreadable, the
        answer is unknown and the run's step fails rather than settle."""
        for verb in ("finish-resume",) + TERMINAL_VERBS:
            own = obs.get(obligation_key(run_id, "gate", verb)) or {}
            result = (own.get("detail") or {}).get("result")
            if own.get("state") == "done" and isinstance(result, dict) and isinstance(result.get("handoff"), dict):
                return result["handoff"].get("holdKept")
        found, kept, unread = False, None, None
        try:
            with open(self.ledger_path or os.devnull, "rb") as fh:
                for raw in fh:
                    try:
                        line = json.loads(raw.decode("utf-8"))
                    except (ValueError, UnicodeDecodeError):
                        continue
                    if isinstance(line, dict) and line.get("runId") == run_id:
                        found, kept = True, line.get("holdKept")
        except OSError as exc:
            found, unread = False, exc
        if found:
            return kept
        if isinstance(pv, dict) and pv.get("runId") == run_id and isinstance(pv.get("handoff"), dict):
            return pv["handoff"].get("holdKept")
        if ordinary:
            return None
        if unread is not None:
            raise ControllerError("cannot tell whether {}'s finish kept a hold: handoff ledger {} unreadable ({}) "
                                  "and the PR receipt names another run".format(run_id, self.ledger_path, unread))
        return None

    def post_finish(self, run_id, pr, verdict, external):
        obs = self.obligations()
        run_key = obligation_key(run_id, "run", "claim")
        if external and (obs.get(run_key) or {}).get("detail", {}).get("noAuthority"):
            # Finished by the run's holder, which was never this controller
            # (_authority alarmed that once already): no foreign-finish alarm,
            # and none of the post-finish writes -- a freeze-close here would
            # be this controller acting on a run it does not hold. One an
            # earlier controller already journaled (a planned or failed
            # freeze-close) is abandoned with the reason on record: left open,
            # _post_finish_pending would keep step_run off its done fast path.
            for ob in obs.values():
                if ob["runId"] == run_id and ob["slot"] in POST_FINISH_SLOTS \
                        and ob["state"] not in ("done", "delivered", "abandoned", "failed_terminal"):
                    self.record(run_id, ob["kind"], ob["slot"], "abandoned", ob["attempt"] or None,
                                {"reason": "run finished by its holder"})
            if obs[run_key]["state"] not in ("done", "abandoned"):
                self.record(run_id, "run", "claim", "done", 1, {"verdict": verdict, "finishedBy": "holder"})
            self.decide(run_id, "finished", "log", "mechanical", "run finished by its holder", verdict=verdict,
                        finishedBy="holder")
            return "finished"
        is_freeze = (obs.get(run_key) or {}).get("detail", {}).get("isFreezePr")
        ordinary = is_freeze is False
        pv = self.gate.pr_verdict(pr) if pr else None
        if isinstance(pv, dict) and pv.get("runId") == run_id and isinstance(pv.get("handoff"), dict):
            is_freeze = bool(pv["handoff"].get("written") or pv["handoff"].get("targetSha"))
        kept = self._hold_kept(run_id, pv, obs, ordinary)
        if kept:
            # On every path here, deduped by its key, so no crash or recovery
            # order can lose or repeat it.
            self.ensure_alarm(run_id, "controller_hold_kept", "hold-kept:{}".format(run_id[-24:]),
                              {"verb": "finish", "verdict": verdict, "holdKept": kept})
        # Required post-finish obligations are journaled BEFORE the run is
        # marked done, so a crash between the two leaves an open obligation
        # that the done early-return (step_run) still reconciles.
        if is_freeze and obligation_key(run_id, "gh", "freeze-close") not in obs:
            self.record(run_id, "gh", "freeze-close", "intent", 1, {"planned": True})
            self.planned.add(obligation_key(run_id, "gh", "freeze-close"))
        obs = self.obligations()
        if run_key in obs and obs[run_key]["state"] not in ("done", "abandoned"):
            if external and self.live:
                # Someone else finished a controller run (a person, or a legacy
                # session that ignored the cutover): say so, never silently.
                # Raised BEFORE the done record, so a kill between them
                # re-enters this path next fire.
                self.ensure_alarm(run_id, "controller_foreign_finish", "foreign-finish:{}".format(run_id[-40:]),
                                  {"verdict": verdict})
            self.record(run_id, "run", "claim", "done", 1, {"verdict": verdict, "finishedBy": "gate" if external else
                                                          "controller"})
            # Owner steps still waiting are moot once the verdict is written.
            for ob in list(self.obligations().values()):
                if ob["runId"] == run_id and ob["kind"] == "owner" and ob["state"] in ("intent", "enqueued"):
                    self.record(run_id, "owner", ob["slot"], "abandoned", 1, {"reason": "run finished"})
            crash_point("after-run-done", "run", "claim")
        if is_freeze or obligation_key(run_id, "gh", "freeze-close") in self.obligations():
            key = obligation_key(run_id, "gh", "freeze-close")
            ob = self.obligations().get(key)
            if ob and ob["state"] == "intent":
                started = parse_iso(ob["history"][0].get("at"))
                if started and (self.now - started).total_seconds() > POST_FINISH_SLA_SECONDS:
                    self.ensure_alarm(run_id, "controller_obligation_overdue", "overdue:{}".format(key[:12]),
                                      {"obligation": "gh:freeze-close"})
                    if not ob["detail"].get("overdue"):
                        self.record(run_id, "gh", "freeze-close", "intent", 1, {"overdue": True})
            self.github(run_id, "finished", "freeze-close")
        self._republish(run_id)
        self.decide(run_id, "finished", "log", "mechanical", "run finished", verdict=verdict,
                    finishedBy="gate" if external else "controller")
        return "finished"

    # -- fire ---------------------------------------------------------------

    def _settle_open_alarms(self, match):
        """Drive every open alarm send `match` selects to its receipt: an
        intent (killed before the enqueue) replays the SAME attempt, an
        enqueued one reads its receipt, a failed receipt retries. Each key at
        most once per fire (self.driven), so a send already driven by its own
        condition this fire is not re-run."""
        for ob in list(self.obligations().values()):
            if ob["kind"] != "send" or ob["state"] not in ("intent", "enqueued", "failed") or ob["key"] in self.driven:
                continue
            if not match(ob):
                continue
            self.send(ob["runId"], "alarm", ob["slot"], fingerprint=ob["detail"].get("fingerprint"),
                      hint=ob["detail"].get("hint"), thread_key=ob["detail"].get("threadKey"))

    def _settle_alarm_sends(self, run_id):
        """A run's alarm posts, settled before the GO barrier reads them, or it
        waits on a post delivered long ago and reads its age as unreceipted."""
        self._settle_open_alarms(lambda ob: ob["runId"] == run_id and ob["slot"].startswith("alarm:"))

    def _drain_alarms(self):
        """Every open alarm post, whatever its run's phase (or a done run's):
        a journaled-undelivered alarm (intent@0), a killed-after-intent one,
        an enqueued one awaiting its receipt, a failed receipt to retry."""
        self._settle_open_alarms(lambda ob: is_alarm_send(ob["runId"], ob["slot"]) and ob["runId"] not in self.legacy)

    def fire_once(self):
        # Alarms carried over from an earlier fire go FIRST, before any run
        # can spend this fire on ordinary work.
        self._drain_alarms()
        self.reconcile_claims()
        # A live controller steps the runs it journaled plus the gate's claims
        # that are its own; another claimant's run (reconcile_claims) is never
        # stepped, or _authority alarms no-authority on every coordinator run.
        claims = self.gate.active_claims()
        runs = set(self.journal.runs()) | {r for r, c in claims.items()
                                           if not self.live or c.get("claimant") == "controller"}
        summary = []
        for run_id in sorted(runs):
            if not RUN_ID_RE.match(run_id) or run_id.startswith(PSEUDO_PREFIX) or run_id in self.legacy:
                continue
            phase = self.step_run_guarded(run_id)
            if phase:
                summary.append({"runId": run_id, "phase": phase})
        # ...and those raised during this fire, if a lane slot is left.
        self._drain_alarms()
        return summary

    def pick_owner_wake(self):
        """At most ONE owner wake per fire: the task's one session runs one
        judgment turn at a time. Oldest due step first; a brief written this
        fire counts as its first offer, a re-offer is journaled."""
        obs = self.obligations()

        def still_due(w):
            # Filtered against the FINAL state of the fire: a step queued
            # early may since have been abandoned, or its run finished, timed
            # out or had its verdict frozen.
            ob = obs.get(w["key"])
            if not ob or ob["state"] != "enqueued":
                return False
            run_ob = obs.get(obligation_key(w["runId"], "run", "claim"))
            if not run_ob or run_ob["state"] in ("done", "abandoned"):
                return False
            if obligation_key(w["runId"], "verdict", "validated") in obs:
                return False
            return not any(obligation_key(w["runId"], "gate", v) in obs
                           for v in TERMINAL_VERBS + ("finish-resume",))

        live = [w for w in self.owner_wakes if self.live and still_due(w)]
        if not live:
            return None
        wake = sorted(live, key=lambda w: (str(w.get("since")), w["runId"], w["step"]))[0]
        ob = self.obligations().get(wake["key"]) or {"detail": {}}
        detail = ob["detail"]
        if detail.get("offerFire") != self.fire:
            # A re-run of the SAME fire (a supervisor retry, or a fire killed
            # before the wrapper printed its line) re-emits the wake without
            # counting another offer.
            offers = 1 if detail.get("offerFire") is None else int(detail.get("offers") or 1) + 1
            self.record(wake["runId"], "owner", wake["step"], "enqueued", 1, {"offers": offers, "offerFire": self.fire})
        return {"step": wake["step"], "runId": wake["runId"], "brief": wake["brief"]}


# ---------------------------------------------------------------------------
# cli


def resolve_mode(args):
    env = os.environ.get("SMOKE_CONTROLLER_MODE", "off")
    mode = "shadow" if args.shadow else env
    if mode not in MODES:
        raise ControllerError("SMOKE_CONTROLLER_MODE={!r} is not a mode (off|shadow|live)".format(mode))
    return mode


def append_decision(out_dir, decision):
    run_id = decision.get("runId") or "_global"
    if run_id != "_global" and not RUN_ID_RE.match(run_id):
        run_id = "_global"
    fd = open_contained(out_dir, [run_id, "decisions.ndjson"], os.O_WRONLY | os.O_APPEND | os.O_CREAT,
                        make_dirs=True)
    try:
        os.write(fd, (json.dumps(decision, sort_keys=True) + "\n").encode("utf-8"))
        os.fsync(fd)
    finally:
        os.close(fd)


def live_config(args):
    return {
        "repo": args.repo, "send_to": args.send_to, "gate_cmd": args.gate_cmd, "gh_cmd": args.gh_cmd,
        "ncl_cmd": args.ncl_cmd, "enqueue_cmd": args.enqueue_cmd, "outbox_root": args.outbox_root,
        "critic_log": args.critic_log, "challenger_mention": args.challenger_mention,
        "oneshot_model": args.oneshot_model, "oneshot_effort": args.oneshot_effort,
        "deadline": args.deadline_epoch,
    }


def owner_route_for(obligations, run_id, cutover):
    """The owner route a live controller with an enabled owner-dispatch cutover
    gives run_id: the one persisted on its claim, else legacy for a listed or
    already-owned run, else phase-dispatch."""
    claim = obligations.get(obligation_key(run_id, "run", "claim")) or {}
    route = (claim.get("detail") or {}).get("ownerRoute")
    if route:
        return route
    already_owned = any(o.get("runId") == run_id and o.get("kind") == "owner" for o in obligations.values())
    return "legacy" if run_id in cutover["legacyRuns"] or already_owned else "phase-dispatch"


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = p.add_subparsers(dest="command", required=True)
    env = os.environ.get
    for name in ("init", "step", "validate"):
        s = sub.add_parser(name)
        s.add_argument("--shadow", action="store_true", help="force shadow mode whatever SMOKE_CONTROLLER_MODE says")
        s.add_argument("--out-dir", default=env("SMOKE_CONTROLLER_OUT_DIR") or env("SMOKE_CONTROLLER_SHADOW_DIR"))
        s.add_argument("--gate-state-dir", default=env("SMOKE_GATE_STATE_DIR"))
        s.add_argument("--run-root", default=env("SMOKE_GATE_RUN_ROOT"))
        s.add_argument("--poll-json")
        s.add_argument("--alarm-queue-dir", help="live: queued gate alarm wakes (the live worker's durable queue)")
        s.add_argument("--receipts-json")
        s.add_argument("--tasks-json")
        s.add_argument("--pr-heads-json")
        s.add_argument("--now")
        s.add_argument("--fire")
        s.add_argument("--lock-timeout", type=float, default=30.0)
        # live only
        s.add_argument("--cutover-json")
        s.add_argument("--owner-dispatch-cutover-json", default=env("SMOKE_CONTROLLER_OWNER_DISPATCH_CUTOVER_JSON"),
                       help="opt-in boundary {enabled:true,legacyRuns:[...]}; active campaigns retain their route")
        s.add_argument("--repo", default=env("SMOKE_GATE_REPO"))
        s.add_argument("--send-to", default=env("SMOKE_CONTROLLER_SEND_TO"))
        s.add_argument("--gate-cmd", default=env("SMOKE_CONTROLLER_GATE_CMD"))
        s.add_argument("--gh-cmd", default=env("SMOKE_CONTROLLER_GH_CMD") or "gh")
        s.add_argument("--ncl-cmd", default=env("SMOKE_CONTROLLER_NCL_CMD") or "ncl")
        s.add_argument("--enqueue-cmd", default=env("SMOKE_CONTROLLER_ENQUEUE_CMD") or "bun /app/src/cli/enqueue-send.ts")
        s.add_argument("--outbox-root", default=env("SMOKE_CONTROLLER_OUTBOX_ROOT"))
        s.add_argument("--critic-log", default=env("SMOKE_CONTROLLER_CRITIC_LOG"))
        s.add_argument("--challenger-mention", default=env("SMOKE_CONTROLLER_CHALLENGER_MENTION"))
        s.add_argument("--oneshot-model", default=env("SMOKE_CONTROLLER_ONESHOT_MODEL"))
        s.add_argument("--oneshot-effort", default=env("SMOKE_CONTROLLER_ONESHOT_EFFORT"))
        s.add_argument("--deadline-epoch", type=float, default=None,
                       help="live: no effect subprocess may run past this wall-clock time")
    s = sub.add_parser("unanswered", help="the checks that still forbid a GO, for a run no controller drives")
    s.add_argument("run_dir")
    args = p.parse_args(argv)
    if args.command == "unanswered":
        run = RunView(*os.path.split(os.path.abspath(args.run_dir)))
        if run.contract_error or not isinstance(run.contract, dict):
            print(json.dumps({"ok": False, "error": "completion-contract.json {}".format(run.contract_error or "is no object")}))
            return 2
        run.filing = run.read_filing(run.contract.get("sourceSha"))[0] or {}
        doc, _ = run.synthesis()
        lanes = unanswered_checks(run, doc if isinstance(doc, dict) else None)
        print(json.dumps({"ok": not lanes, "unanswered": lanes}))
        return 1 if lanes else 0
    journal = None
    try:
        mode = resolve_mode(args)
        if mode == "off":
            print(json.dumps({"ok": True, "mode": "off", "wakeAgent": False}))
            return 0
        out_dir = args.out_dir or (os.path.join(args.gate_state_dir, "controller-shadow" if mode == "shadow" else
                                                "controller") if args.gate_state_dir else None)
        if not out_dir:
            raise ControllerError("no --out-dir and no SMOKE_GATE_STATE_DIR")
        journal = Journal(out_dir, mode)
        if not journal.lock(args.lock_timeout):
            print(json.dumps({"ok": True, "mode": mode, "wakeAgent": False, "skipped": "control.lock busy"}))
            return 0
        if args.command == "init":
            journal.init()
            print(json.dumps({"ok": True, "mode": mode, "initialized": journal.path}))
            return 0
        if args.command == "validate":
            # The full load (torn tail, record schema, born mode, per-record
            # mode) under control.lock, with no effect: the live worker runs
            # this BEFORE any progress stamp or poll.
            journal.load()
            print(json.dumps({"ok": True, "mode": mode, "valid": True, "records": len(journal.records)}))
            return 0
        effects = EffectLayer(mode, live_config(args) if mode == "live" else None)
        if mode == "live" and not args.run_root:
            raise ControllerError("live mode needs --run-root")
        journal.load()
        now = parse_iso(args.now) if args.now else dt.datetime.now(dt.timezone.utc).replace(microsecond=0)
        if now is None:
            raise ControllerError("--now {!r} is not ISO-8601".format(args.now))
        gate = GateView(args.gate_state_dir)
        ctl = Controller(args, journal, gate, effects, now, args.fire or iso(now))
        effects.bind(ctl)
        summary = ctl.fire_once()
        owner_wake = ctl.pick_owner_wake()
        print(json.dumps({"ok": True, "mode": mode, "wakeAgent": False, "fire": ctl.fire, "runs": summary,
                          "decisions": len(ctl.decisions),
                          "effectsRefused": len(effects.performed) if mode == "shadow" else 0,
                          "effectsPerformed": len(effects.performed) if mode == "live" else 0,
                          "ownerWake": owner_wake,
                          "alarms": ctl.alarms, "stepErrors": ctl.step_errors,
                          "gateStateErrors": gate.errors}, sort_keys=True))
        return 0
    except ControllerError as exc:
        alarm = "controller_journal_error" if isinstance(exc, JournalError) else "controller_error"
        print(json.dumps({"ok": False, "wakeAgent": False, "alarm": alarm, "error": str(exc)}))
        return 3
    finally:
        if journal is not None:
            journal.unlock()


if __name__ == "__main__":
    sys.exit(main())
