#!/usr/bin/env python3
"""
Record an explicit, append-only gate transition in <project>/manifest.json.

  approve-script        pitch -> script_approved              (shotlist must pass; records its digest and the delivery route)
  set-origin            stills workflow in pitch, write-once  (records the originating route for $0 or paid stills)
  approve-still-inputs  record SHA-256 of verified non-print-flat --ref / --prompt-file inputs before paid generation
  prepare-send          stage the exact bytes for send_file and print its explicit route (animatic | ship | still)
  approve-stills-spend  in script_approved (or pitch when workflow=stills), no transition (the settled spend, BEFORE any paid still call)
  reconcile-still-spend record verified provider billing for an unresolved default-model still reservation (retains >= hold)
  record-still-critic   records a blind 100% macro still critic verdict (SHIP | KILL) bound to image + proof receipt SHA-256
  approve-animatic      script_approved -> animatic_approved  (only the bytes prepare-send showed, re-hashed now)
  start-production      animatic_approved -> production       (records the production spend approval)
  record-critic         production -> critic_ship | critic_kill (binds the review to the exact candidate SHA-256)
  reopen                back to an earlier gate, clearing every approval downstream of it:
                        production | animatic_approved | script_approved | pitch (pitch clears the script approval too)
  handoff-check         sender: exit 0 only if a same-workgroup agent can read the project by path;
                        --role receiver: exit 0 only if THIS container can open the manifest and every --expect file
  status                print the current state and approvals

Every transition names --by (who approved or performed it) and is appended to
manifest.history; earlier entries are never rewritten. Spend approvals are
appended to manifest.spend_approvals, so history holds only state transitions.
Every path argument is relative to the project directory.
"""
import argparse
import json
import os
import shutil
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import studio_lib as sl  # noqa: E402


def approval(args, **extra):
    rec = {"by": args.by, "at": sl.utc_now(), "note": args.note or ""}
    if getattr(args, "ref", None):
        rec["ref"] = args.ref
    rec.update(extra)
    return rec


def require_from(m, frm, to):
    """Refuse an approval command outside the one state it moves forward from."""
    if m["state"] != frm:
        raise sl.StudioError(f"illegal approval transition {m['state']!r} -> {to!r}: this approval moves forward only "
                             f"from {frm!r}. To redo an earlier gate, use gate.py reopen.")


def _build_origin(m, args):
    origin = {"destination": args.destination, "thread": args.thread,
              "thread_key": args.thread_key or f"studio-{m['slug']}"}
    errs = sl.origin_errors(origin)
    if errs:
        raise sl.StudioError("the originating route is invalid; establish the exact destination and thread the ask "
                             "came from, and stop rather than guess:\n  - " + "\n  - ".join(errs))
    return origin


def _set_origin_once(m, origin):
    if m["origin"] is not None and m["origin"] != origin:
        raise sl.StudioError("origin is already recorded; refusing to replace the originating delivery route")
    m["origin"] = origin


def cmd_approve_script(project, m, args):
    require_from(m, "pitch", "script_approved")
    shotlist = sl.load_shotlist(project)
    findings = sl.shotlist_findings(shotlist, m["format"])
    if findings:
        lines = [f"[{f['check']}] {f['message']}" + (f" -> {f['fix']}" if f["fix"] else "") for f in findings]
        raise sl.StudioError("shotlist.json fails its rules; fix before approving the script:\n  - " + "\n  - ".join(lines))
    origin = _build_origin(m, args)
    _set_origin_once(m, origin)
    sl.transition(m, "script_approved", args.by, args.note)
    m["approvals"]["script"] = approval(args, shotlist_sha256=sl.script_digest(shotlist))


def send_args(origin, path, filename, text, expected_sha256):
    return {"to": origin["destination"], "thread_key": origin["thread_key"], "continue_thread": origin["thread"],
            "path": path, "filename": filename, "text": text, "expected_sha256": expected_sha256}


def cmd_set_origin(project, m, args):
    wf = m.get("workflow", "video")
    if wf != "stills":
        raise sl.StudioError("set-origin applies only to --workflow stills projects; video projects record origin at approve-script")
    if m["state"] != "pitch":
        raise sl.StudioError(f"set-origin runs in state 'pitch' (now {m['state']!r})")
    if not sl._nonempty_str(args.by):
        raise sl.StudioError("--by must name who recorded the originating route")
    _set_origin_once(m, _build_origin(m, args))


def _parse_rel_sha_arg(raw, flag):
    if not isinstance(raw, str) or "=" not in raw:
        raise sl.StudioError(f"{flag} must be <rel-path>=<64-hex-sha256> of the inspected file")
    rel, want = raw.rsplit("=", 1)
    if not sl.SHA256_RE.fullmatch(want):
        raise sl.StudioError(f"{flag} digest for {rel!r} must be 64-char lowercase hex sha256")
    return rel, want


def cmd_approve_still_inputs(project, m, args):
    wf = m.get("workflow", "video")
    allowed = ("pitch", "script_approved") if wf == "stills" else ("script_approved", "animatic_approved", "production")
    if m["state"] not in allowed:
        raise sl.StudioError(f"approve-still-inputs runs in {allowed} for workflow {wf!r} (now {m['state']!r})")
    if not sl._nonempty_str(args.by):
        raise sl.StudioError("--by must name who verified and approved these outbound generation inputs")
    if not args.ref and not args.prompt_file:
        raise sl.StudioError("pass at least one --ref or --prompt-file to approve")
    asi = m.setdefault("approved_still_inputs", {"refs": [], "prompt_files": []})
    asi.setdefault("refs", [])
    asi.setdefault("prompt_files", [])
    now = sl.utc_now()
    snap_dir = tempfile.mkdtemp(prefix="studio-approve-inputs-")
    try:
        for idx, ref_arg in enumerate(args.ref):
            ref_rel, want_sha = _parse_rel_sha_arg(ref_arg, "--ref")
            sl.validate_still_ref_rel(ref_rel, what="--ref")
            sub = os.path.join(snap_dir, f"ref-{idx}")
            os.mkdir(sub, 0o700)
            snap, sha = sl.snapshot_media(project, ref_rel, "image", sub)
            if sha != want_sha:
                raise sl.StudioError(
                    f"--ref {ref_rel!r} hashes to {sha[:8]}, expected inspected {want_sha[:8]}; re-inspect before approving"
                )
            sl.probe_image_size(snap)
            if not any(e["path"] == ref_rel and e["sha256"] == sha for e in asi["refs"]):
                asi["refs"].append({"path": ref_rel, "sha256": sha, "by": args.by, "at": now})
        for pf_arg in args.prompt_file:
            pf_rel, want_sha = _parse_rel_sha_arg(pf_arg, "--prompt-file")
            sl.validate_still_prompt_file_rel(pf_rel, what="--prompt-file")
            raw, sha = sl.read_project_bytes(project, pf_rel, what="--prompt-file")
            if sha != want_sha:
                raise sl.StudioError(
                    f"--prompt-file {pf_rel!r} hashes to {sha[:8]}, expected inspected {want_sha[:8]}; re-inspect before approving"
                )
            try:
                text = raw.decode("utf-8")
            except UnicodeDecodeError:
                raise sl.StudioError(f"--prompt-file {pf_rel!r} must be valid UTF-8 text")
            sl.validate_still_prompt_text(text, what=f"--prompt-file {pf_rel!r}")
            if not any(e["path"] == pf_rel and e["sha256"] == sha for e in asi["prompt_files"]):
                asi["prompt_files"].append({"path": pf_rel, "sha256": sha, "by": args.by, "at": now})
    finally:
        shutil.rmtree(snap_dir, ignore_errors=True)


def _verify_optical_stats(project, opt_rel, opt_want, target_rel, target_sha):
    if not sl.SHA256_RE.fullmatch(opt_want):
        raise sl.StudioError("optical_stats digest must be 64-char lowercase hex sha256")
    opt_raw, opt_sha = sl.read_project_bytes(project, opt_rel, what="--optical-stats")
    if opt_sha != opt_want:
        raise sl.StudioError(f"--optical-stats {opt_rel!r} hashes to {opt_sha[:8]}, expected {opt_want[:8]}")
    try:
        opt_doc = json.loads(opt_raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as e:
        raise sl.StudioError(f"--optical-stats {opt_rel!r} is not valid JSON: {e}")
    if (not isinstance(opt_doc, dict) or opt_doc.get("status") != "PASS"
            or opt_doc.get("out_path") != target_rel or opt_doc.get("out_sha256") != target_sha):
        raise sl.StudioError(
            f"--optical-stats {opt_rel!r} is not a full PASS optical lock receipt for {target_rel!r} ({target_sha[:8]})"
        )
    return opt_rel, opt_sha


def cmd_record_still_critic(project, m, args):
    wf = m.get("workflow", "video")
    if wf == "stills":
        if m["state"] not in ("pitch", "script_approved"):
            raise sl.StudioError(f"record-still-critic runs in pitch/script_approved for stills workflow (now {m['state']!r})")
    elif m["state"] not in ("script_approved", "animatic_approved", "production"):
        raise sl.StudioError(f"record-still-critic cannot run in state {m['state']!r}")
    if not sl._nonempty_str(args.by):
        raise sl.StudioError("--by must name the blind still critic")
    parts = sl.check_rel(args.file, "--file")
    if parts[0] != "stills":
        raise sl.StudioError(f"--file {args.file!r} must live under stills/")
    sl.media_path(project, args.file, "image", what="--file")
    if not args.review.endswith(".json"):
        raise sl.StudioError("--review must be reviews/still-review-r<N>.json")
    with sl.safe_open_read(project, args.review[:-len(".json")] + ".md", "rb", what="still review markdown companion"):
        pass
    sha = sl.read_project_bytes(project, args.file, "--file")[1]
    proof = sl.load_still_proof(project, args.proof, flag="--proof")
    if proof["image_path"] != args.file:
        raise sl.StudioError(f"--proof names {proof['image_path']!r}, not --file {args.file!r}")
    if proof["image_sha256"] != sha:
        raise sl.StudioError(f"{args.file} hashes to {sha[:8]}, not the {proof['image_sha256'][:8]} recorded in --proof")
    review = sl.load_project_json(project, args.review)
    errs = sl.validate_still_review(review)
    if errs:
        raise sl.StudioError("invalid still review:\n  - " + "\n  - ".join(errs))
    if review["image_path"] != args.file or review["image_sha256"] != sha:
        raise sl.StudioError(f"still review is bound to {review['image_path']!r} ({review['image_sha256'][:8]}), not {args.file!r} ({sha[:8]})")
    if review["proof_receipt"] != proof["receipt"] or review["proof_receipt_sha256"] != proof["receipt_sha256"]:
        raise sl.StudioError("still review proof_receipt / proof_receipt_sha256 does not match --proof")
    if review["verdict"] != args.verdict.upper():
        raise sl.StudioError(f"--verdict {args.verdict} disagrees with still review verdict {review['verdict']}")
    rec = {
        "round": review["round"],
        "verdict": review["verdict"],
        "image_path": args.file,
        "image_sha256": sha,
        "proof_receipt": proof["receipt"],
        "proof_receipt_sha256": proof["receipt_sha256"],
        "review_path": args.review,
        "by": args.by,
        "at": sl.utc_now(),
        "note": args.note or "",
    }
    cli_opt = None
    if args.optical_stats:
        if "=" not in args.optical_stats:
            raise sl.StudioError("--optical-stats must be <rel-json>=<64-hex-sha256>")
        cli_opt = tuple(args.optical_stats.rsplit("=", 1))
    rev_opt = (review["optical_stats_path"], review["optical_stats_sha256"]) if "optical_stats_path" in review else None
    if cli_opt and rev_opt and cli_opt != rev_opt:
        raise sl.StudioError(f"--optical-stats {cli_opt[0]!r} disagrees with review JSON optical_stats_path {rev_opt[0]!r}")
    chosen_opt = cli_opt or rev_opt
    if chosen_opt:
        opt_rel, opt_sha = _verify_optical_stats(project, chosen_opt[0], chosen_opt[1], args.file, sha)
        rec["optical_stats_path"] = opt_rel
        rec["optical_stats_sha256"] = opt_sha

    existing = [
        r for r in m.get("still_reviews", [])
        if r.get("image_path") == args.file and r.get("image_sha256") == sha
    ]
    if existing:
        same_round = [r for r in existing if r["round"] == rec["round"]]
        if same_round:
            prior = same_round[0]
            sig_keys = ("verdict", "proof_receipt", "proof_receipt_sha256", "review_path",
                        "optical_stats_path", "optical_stats_sha256")
            if all(prior.get(k) == rec.get(k) for k in sig_keys):
                return prior
            raise sl.StudioError(
                f"still review round {rec['round']} already recorded for {args.file!r} ({sha[:8]}) with different fields"
            )
        max_round = max(r["round"] for r in existing)
        if rec["round"] < max_round:
            raise sl.StudioError(
                f"still review round {rec['round']} is older than recorded round {max_round} for {args.file!r} ({sha[:8]}); "
                "cannot replay an older verdict"
            )
    m.setdefault("still_reviews", []).append(rec)
    return rec


def cmd_prepare_send(project, m, args):
    """Stage the exact verified bytes read-only and return the send_file calls to make, in order."""
    origin = sl.require_origin(m)
    data, sha = sl.read_project_bytes(project, args.file, "--file")
    name = os.path.basename(args.file)
    if args.kind != "still" and args.proof:
        raise sl.StudioError("--proof applies only to --kind still")
    if args.kind == "still":
        if m.get("workflow", "video") != "stills":
            raise sl.StudioError("--kind still is allowed only on --workflow stills projects")
        if args.sheet or args.expected_sha256:
            raise sl.StudioError("--sheet and --expected-sha256 apply to --kind animatic; --kind still uses --proof")
        if not args.proof:
            raise sl.StudioError("--proof <rel-proof.json>=<sha256> is required for --kind still: "
                                 "run build_still_proof.py and pass its RECEIPT=RECEIPT_SHA256")
        parts = sl.check_rel(args.file, "--file")
        if parts[0] != "stills":
            raise sl.StudioError(f"--file {args.file!r} for --kind still must live under stills/")
        sl.media_path(project, args.file, "image", what="--file")
        proof = sl.load_still_proof(project, args.proof, flag="--proof")
        if proof["image_path"] != args.file:
            raise sl.StudioError(f"--proof names {proof['image_path']!r}, not --file {args.file!r}")
        if proof["image_sha256"] != sha:
            raise sl.StudioError(f"{args.file} now hashes to {sha[:8]}, not the {proof['image_sha256'][:8]} "
                                 "recorded in --proof; re-run build_still_proof.py and inspect the crops again")
        matching = [
            r for r in m.get("still_reviews", [])
            if r.get("image_path") == args.file and r.get("image_sha256") == sha
        ]
        if not matching:
            raise sl.StudioError(
                f"no recorded blind still critic SHIP for {args.file!r} ({sha[:8]}); "
                "run fresh-context macro QC and gate.py record-still-critic --verdict ship first"
            )
        rounds = [r["round"] for r in matching]
        if len(rounds) != len(set(rounds)):
            raise sl.StudioError(f"manifest.json has duplicate still review rounds for {args.file!r} ({sha[:8]})")
        latest = max(matching, key=lambda r: r["round"])
        if latest.get("verdict") != "SHIP":
            raise sl.StudioError(
                f"no recorded blind still critic SHIP for {args.file!r} ({sha[:8]}); "
                f"latest recorded round {latest['round']} verdict is {latest.get('verdict')!r}"
            )
        if latest.get("proof_receipt") != proof["receipt"] or latest.get("proof_receipt_sha256") != proof["receipt_sha256"]:
            raise sl.StudioError(
                f"--proof {proof['receipt']!r} does not match the proof receipt bound to the recorded SHIP "
                f"({latest.get('proof_receipt')!r})"
            )
        ext = os.path.splitext(args.file)[1].lower()
        staged_rel = f"stills/delivery-{sha[:16]}{ext}"
        return sha, [send_args(origin, sl.stage_readonly(project, data, sha, staged_rel), name,
                               f"STILL: {name} · SHA-256 {sha}", sha)], False
    if args.kind == "animatic":
        if m["state"] != "script_approved":
            raise sl.StudioError(f"an animatic is shown for approval in state 'script_approved' (now {m['state']!r})")
        sl.media_path(project, args.file, "video", what="--file")
        if not args.expected_sha256:
            raise sl.StudioError("--expected-sha256 is required: pass the SHA-256 build_animatic.py printed")
        if sha != args.expected_sha256:
            raise sl.StudioError(f"{args.file} hashes to {sha}, not the expected {args.expected_sha256}; the file "
                                 "changed after it was built. Rebuild and preflight it, then prepare it again.")
        rep, _rep_rel, sheet_src, sheet_data, sheet_sha = sl.load_passing_preflight(
            project, args.file, sha, animatic_mode=True
        )
        if args.sheet and args.sheet != sheet_src:
            raise sl.StudioError(f"--sheet {args.sheet!r} is not this animatic's safe-zone sheet ({sheet_src!r})")
        staged_rel = f"animatic/delivery-{sha[:16]}.mp4"
        sheet_staged = f"animatic/delivery-sheet-{sheet_sha[:16]}.jpg"
        sends = [
            send_args(origin, sl.stage_readonly(project, data, sha, staged_rel), name,
                      f"Gate 2 timing preview (still-frame animatic, $0 — real video motion happens in Gate 3): {name} · SHA-256 {sha}", sha),
            send_args(origin, sl.stage_readonly(project, sheet_data, sheet_sha, sheet_staged),
                      os.path.basename(sheet_src), f"Safe-zone check for {name} (red = Reels/TikTok UI dead zones) · SHA-256 {sheet_sha}", sheet_sha),
        ]
        m["shown"]["animatic"] = {
            "path": args.file, "sha256": sha, "staged_path": staged_rel, "at": sl.utc_now(),
            "sheet": {
                "path": sheet_src,
                "sha256": sheet_sha,
                "staged_path": sheet_staged,
                "safe_zone_policy_id": rep["safe_zone_policy_id"],
            },
        }
        return sha, sends, True
    if args.sheet or args.expected_sha256:
        raise sl.StudioError("--sheet and --expected-sha256 apply to --kind animatic; a ship is bound to the "
                             "candidate record-critic froze")
    if m["state"] != "critic_ship":
        raise sl.StudioError(f"only a SHIP is delivered (state is {m['state']!r})")
    if args.file != m["frozen"]["candidate_path"]:
        raise sl.StudioError(f"--file {args.file!r} is not the shipped candidate {m['frozen']['candidate_path']!r}")
    if sha != m["frozen"]["candidate_sha256"]:
        raise sl.StudioError(f"{args.file} now hashes to {sha}, not the {m['frozen']['candidate_sha256']} the critic "
                             "reviewed; it changed since record-critic. Do not send it.")
    if m["frozen"].get("safe_zone_policy_id") != sl.safe_zone_policy_id():
        raise sl.StudioError(
            "this SHIP was recorded under an outdated safe-zone policy or sheet and cannot be delivered "
            "(critic_ship is terminal; start a new project under the active safe-zone policy)"
        )
    rep, _rep_rel, _sheet_rel, _sheet_data, sheet_sha = sl.load_passing_preflight(
        project, args.file, sha, animatic_mode=False
    )
    if (m["frozen"].get("safe_zone_policy_id") != rep["safe_zone_policy_id"]
            or m["frozen"].get("safezone_sheet_sha256") != sheet_sha):
        raise sl.StudioError(
            "this SHIP was recorded under an outdated safe-zone policy or sheet and cannot be delivered "
            "(critic_ship is terminal; start a new project under the active safe-zone policy)"
        )
    staged_rel = f"out/ship-{sha[:16]}.mp4"
    return sha, [send_args(origin, sl.stage_readonly(project, data, sha, staged_rel), name,
                           f"SHIP: {name} · SHA-256 {sha}", sha)], False


def stills_estimate(m):
    return m["approvals"].get("stills_spend", {}).get("estimated_usd", 0)


SPENDING_LINE_MICRO = 100_000_000


def record_spend(m, args, kind, est, cap, total_micro):
    """Write the live spend approval and append it to the spend log. A person's message is wanted for a project at the line,
    a cap raised to it, and a cap raised above the last one a person set."""
    if not sl._nonempty_str(args.by):
        raise sl.StudioError("--by must name who approved this spend")
    # A reopen clears the live approval of a production, not the money it cost; the log keeps every one.
    total_micro += sum(sl.usd_to_micro(e["estimated_usd"], rounding="ceil") for e in m["spend_approvals"] if e["kind"] == "production")
    cap_micro = sl.usd_to_micro(cap, rounding="ceil")
    persons_caps = [sl.usd_to_micro(e["cap_usd"], rounding="ceil") for e in m["spend_approvals"] if e.get("ref")]
    raised = cap_micro > sl.usd_to_micro(m["budget_usd_cap"], rounding="ceil") and (
        cap_micro >= SPENDING_LINE_MICRO or cap_micro > (persons_caps or [cap_micro])[-1])
    asks = total_micro >= SPENDING_LINE_MICRO or raised
    if asks and not args.ref:
        raise sl.StudioError(
            f"{'raising the cap to ' + _fmt_usd(cap_micro) if raised else 'a project total of ' + _fmt_usd(total_micro)} "
            "needs a person's approval: pass --ref with the https link to that person's message, and their name in --by.")
    if asks:
        sl.validate_url(args.ref, what="--ref")
    rec = approval(args, estimated_usd=est, cap_usd=cap)
    m["approvals"]["stills_spend" if kind == "stills" else "spend"] = rec
    m["spend_approvals"].append(dict(rec, kind=kind))
    m["budget_usd_cap"] = cap


def _fmt_usd(micro):
    val = sl.micro_to_usd(micro)
    return f"${val:.2f}" if int(micro) % 10_000 == 0 else f"${val:.6f}"


def cmd_approve_stills_spend(project, m, args):
    wf = m.get("workflow", "video")
    allowed_states = ("pitch", "script_approved") if wf == "stills" else ("script_approved",)
    if m["state"] not in allowed_states:
        raise sl.StudioError(
            f"stills spend is approved in {allowed_states} for workflow {wf!r} (now {m['state']!r})"
        )
    est_micro = sl.usd_to_micro(args.estimated_spend_usd, rounding="floor")
    cap_raw = m["budget_usd_cap"] if args.budget_usd_cap is None else args.budget_usd_cap
    cap_micro = sl.usd_to_micro(cap_raw, rounding="floor")
    if est_micro <= 0:
        raise sl.StudioError("--estimated-spend-usd must be at least $0.000001; zero-cost stills need no spend approval")
    if cap_micro <= 0:
        raise sl.StudioError("--budget-usd-cap must be at least $0.000001")
    est = sl.micro_to_usd(est_micro)
    cap = sl.micro_to_usd(cap_micro)
    if est_micro > cap_micro:
        raise sl.StudioError(
            f"estimated stills spend {_fmt_usd(est_micro)} exceeds the {_fmt_usd(cap_micro)} ceiling. Re-scope, or raise it with "
            "--budget-usd-cap <new cap>; SKILL.md, Spending line, says when that needs a person's message in --ref.")
    spent_micro = sl.read_spend_total_micro(project)
    if min(est_micro, cap_micro) < spent_micro:
        raise sl.StudioError(
            f"stills approval {_fmt_usd(min(est_micro, cap_micro))} is below existing stills ledger "
            f"exposure {_fmt_usd(spent_micro)}; refusing to lower cap below committed/held spend"
        )
    has_route_arg = bool(args.destination or args.thread or args.thread_key)
    if has_route_arg:
        if wf != "stills":
            raise sl.StudioError("--destination/--thread/--thread-key on approve-stills-spend apply only to "
                                 "--workflow stills projects; video projects record origin at approve-script")
        if not (args.destination and args.thread):
            raise sl.StudioError("pass both --destination and --thread together to record the originating delivery route")
        _set_origin_once(m, _build_origin(m, args))
    record_spend(m, args, "stills", est, cap, est_micro)
    m["estimated_spend_usd"] = est


def cmd_reconcile_still_spend(project, _m, args):
    actual_micro = sl.usd_to_micro(args.actual_spend_usd, rounding="ceil")
    return sl.reconcile_still_spend(
        project,
        args.reservation,
        actual_micro_usd=actual_micro,
        by=args.by,
        note=args.note,
        ref=args.ref,
    )


def cmd_approve_animatic(project, m, args):
    sl.media_path(project, args.animatic, "video", what="--animatic")
    require_from(m, "script_approved", "animatic_approved")
    problem = sl.stills_spend_problem(m, sl.load_shotlist(project))
    if problem:
        raise sl.StudioError(problem)
    shown = m["shown"]["animatic"]
    if shown is None:
        raise sl.StudioError("no shown animatic recorded: run gate.py prepare-send --kind animatic and send exactly "
                             "what it staged before the human can approve it")
    if args.animatic != shown["path"] or args.sha256 != shown["sha256"]:
        raise sl.StudioError(f"--animatic {args.animatic!r} / --sha256 {args.sha256} is not what was shown "
                             f"({shown['path']!r}, {shown['sha256']})")
    sha = sl.read_project_bytes(project, args.animatic, "--animatic")[1]
    staged_sha = sl.read_project_bytes(project, shown["staged_path"], "shown animatic")[1]
    if sha != shown["sha256"] or staged_sha != shown["sha256"]:
        raise sl.StudioError("the animatic changed after it was shown: the file on disk or its staged copy no longer "
                             f"hashes to {shown['sha256']}. Show the current file again and get a fresh approval.")
    sheet = shown.get("sheet")
    if not isinstance(sheet, dict) or sheet.get("safe_zone_policy_id") != sl.safe_zone_policy_id():
        raise sl.StudioError(
            "the shown animatic safe-zone sheet was recorded under an outdated safe-zone policy; "
            "re-run preflight_cut.py --animatic-mode and gate.py prepare-send --kind animatic, then show both again"
        )
    if sl.read_project_bytes(project, sheet["staged_path"], "shown safe-zone sheet")[1] != sheet["sha256"]:
        raise sl.StudioError("the safe-zone sheet shown with the animatic changed; show both again")
    _rep, _rep_rel, _sheet_rel, _sheet_data, sheet_sha = sl.load_passing_preflight(
        project, args.animatic, sha, animatic_mode=True
    )
    if sheet_sha != sheet["sha256"]:
        raise sl.StudioError("the safe-zone sheet shown with the animatic no longer matches current preflight; show both again")
    sl.transition(m, "animatic_approved", args.by, args.note)
    m["approvals"]["animatic"] = approval(args, path=args.animatic, sha256=sha)
    m["frozen"]["animatic_sha256"] = sha


def cmd_start_production(project, m, args):
    require_from(m, "animatic_approved", "production")
    if "animatic" not in m["approvals"]:
        raise sl.StudioError("no animatic approval recorded; run approve-animatic first")
    prod_micro = sl.usd_to_micro(args.estimated_spend_usd, rounding="ceil")
    cap_raw = m["budget_usd_cap"] if args.budget_usd_cap is None else args.budget_usd_cap
    cap_micro = sl.usd_to_micro(cap_raw, rounding="floor")
    stills_est_micro = sl.usd_to_micro(stills_estimate(m), rounding="ceil")
    ledger_micro = sl.read_resolved_spend_total_micro(project, action="start-production")
    stills_micro = max(stills_est_micro, ledger_micro)
    stills = sl.micro_to_usd(stills_micro)
    est = sl.micro_to_usd(prod_micro)
    cap = sl.micro_to_usd(cap_micro)
    if stills_micro + prod_micro > cap_micro:
        raise sl.StudioError(
            f"approved stills {_fmt_usd(stills_micro)} + production estimate {_fmt_usd(prod_micro)} = {_fmt_usd(stills_micro + prod_micro)} "
            f"exceeds the {_fmt_usd(cap_micro)} cap. Re-scope, or raise it with --budget-usd-cap <new cap>; "
            "SKILL.md, Spending line, says when that needs a person's message in --ref.")
    sl.transition(m, "production", args.by, args.note)
    record_spend(m, args, "production", est, cap, stills_micro + prod_micro)
    m["estimated_spend_usd"] = sl.micro_to_usd(stills_micro + prod_micro)


def cmd_record_critic(project, m, args):
    require_from(m, "production", "critic_ship" if args.verdict.upper() == "SHIP" else "critic_kill")
    sl.media_path(project, args.video, "video", what="--video")
    if not args.review.endswith(".json"):
        raise sl.StudioError("--review must be reviews/review-r<N>.json")
    with sl.safe_open_read(project, args.review[:-len(".json")] + ".md", "rb", what="review markdown companion"):
        pass
    sha = sl.read_project_bytes(project, args.video, "--video")[1]
    rep, _rep_rel, _sheet_rel, _sheet_data, sheet_sha = sl.load_passing_preflight(
        project, args.video, sha, animatic_mode=False
    )
    review = sl.load_project_json(project, args.review)
    errs = sl.validate_review(review)
    if errs:
        raise sl.StudioError("invalid review:\n  - " + "\n  - ".join(errs))
    if review["video_sha256"] != sha:
        raise sl.StudioError(f"review is for {review['video_sha256'][:8]}, not this candidate {sha[:8]}; the critic must re-watch")
    if review["video_path"] != args.video:
        raise sl.StudioError(f"review names video_path {review['video_path']!r}, not --video {args.video!r}")
    if review["safe_zone_policy_id"] != rep["safe_zone_policy_id"]:
        raise sl.StudioError(
            f"review is bound to safe-zone policy {review['safe_zone_policy_id']!r}, not active policy "
            f"{rep['safe_zone_policy_id']!r}; the critic must re-review against the updated safe-zone sheet"
        )
    if review["safezone_sheet_sha256"] != sheet_sha:
        raise sl.StudioError(
            f"review is bound to safe-zone sheet {review['safezone_sheet_sha256'][:8]}, not current sheet "
            f"{sheet_sha[:8]}; the critic must re-review against the updated safe-zone sheet"
        )
    if review["verdict"] != args.verdict.upper():
        raise sl.StudioError(f"--verdict {args.verdict} disagrees with the review's verdict {review['verdict']}")
    to = "critic_ship" if review["verdict"] == "SHIP" else "critic_kill"
    sl.transition(m, to, args.by, args.note or f"round {review['round']}: {review['verdict']}")
    m["frozen"]["candidate_sha256"] = sha
    m["frozen"]["candidate_path"] = args.video
    m["frozen"]["safe_zone_policy_id"] = rep["safe_zone_policy_id"]
    m["frozen"]["safezone_sheet_sha256"] = sheet_sha


def cmd_reopen(project, m, args):
    sl.transition(m, args.to, args.by, args.note, reopen=True)
    if args.to == "production":
        ledger_micro = sl.read_resolved_spend_total_micro(project, action="reopen --to production")
        stills_micro = max(sl.usd_to_micro(stills_estimate(m), rounding="ceil"), ledger_micro)
        prod_micro = sl.usd_to_micro(m["approvals"].get("spend", {}).get("estimated_usd", 0), rounding="ceil")
        cap_micro = sl.usd_to_micro(m["budget_usd_cap"], rounding="floor")
        if stills_micro + prod_micro > cap_micro:
            raise sl.StudioError(
                f"stills spend {_fmt_usd(stills_micro)} + production estimate {_fmt_usd(prod_micro)} = "
                f"{_fmt_usd(stills_micro + prod_micro)} exceeds the {_fmt_usd(cap_micro)} cap; "
                "reopen --to animatic_approved and run start-production with a revised estimate."
            )
    m["frozen"]["candidate_sha256"] = None
    m["frozen"]["candidate_path"] = None
    m["frozen"].pop("safe_zone_policy_id", None)
    m["frozen"].pop("safezone_sheet_sha256", None)
    if args.to in ("animatic_approved", "script_approved", "pitch"):
        m["approvals"].pop("spend", None)
    if args.to in ("script_approved", "pitch"):
        m["approvals"].pop("animatic", None)
        m["approvals"].pop("stills_spend", None)
        m["frozen"]["animatic_sha256"] = None
        m["shown"]["animatic"] = None
    if args.to == "pitch":
        m["approvals"].pop("script", None)
    if args.to == "production":
        m["estimated_spend_usd"] = sl.micro_to_usd(stills_micro + prod_micro)
    else:
        m["estimated_spend_usd"] = sl.micro_to_usd(
            sl.usd_to_micro(stills_estimate(m), rounding="ceil")
            + sl.usd_to_micro(m["approvals"].get("spend", {}).get("estimated_usd", 0), rounding="ceil")
        )


COMMANDS = {
    "approve-script": cmd_approve_script,
    "set-origin": cmd_set_origin,
    "approve-still-inputs": cmd_approve_still_inputs,
    "approve-stills-spend": cmd_approve_stills_spend,
    "record-still-critic": cmd_record_still_critic,
    "approve-animatic": cmd_approve_animatic,
    "start-production": cmd_start_production,
    "record-critic": cmd_record_critic,
    "reopen": cmd_reopen,
}


def main():
    p = argparse.ArgumentParser(description="Record an append-only gate transition.")
    sub = p.add_subparsers(dest="cmd", required=True)

    def add(name, help_):
        sp = sub.add_parser(name, help=help_)
        sp.add_argument("project_dir")
        if name not in ("status", "handoff-check", "prepare-send"):
            sp.add_argument("--by", required=True, help="Who approved / performed this (name + channel)")
            sp.add_argument("--note", default="")
        return sp

    sp = add("approve-script", "Gate 1: script & beat sheet approved; records the originating route")
    sp.add_argument("--ref", default="", help="Approval permalink")
    sp.add_argument("--destination", required=True,
                    help="The dispatcher's destination name for the chat the ask came from")
    sp.add_argument("--thread", required=True,
                    help="The originating thread: its id as search_threads prints it, or its https permalink")
    sp.add_argument("--thread-key", default="", help="send_file thread_key for this project (default studio-<slug>)")
    sp = add("set-origin", "stills workflow (pitch): record the originating chat route once, including for $0 stills")
    sp.add_argument("--destination", required=True, help="Originating chat destination name for send_file")
    sp.add_argument("--thread", required=True, help="Originating thread id or https permalink")
    sp.add_argument("--thread-key", default="", help="send_file thread_key (default studio-<slug>)")
    sp = add("approve-still-inputs", "Record SHA-256 of verified non-print-flat --ref / --prompt-file inputs before paid generation")
    sp.add_argument("--ref", action="append", default=[], metavar="REL_IMG=SHA256",
                    help="Repeatable verified product/scene photo and its inspected SHA-256 under refs/ or stills/ (never print-ready artwork)")
    sp.add_argument("--prompt-file", action="append", default=[], metavar="REL_TXT=SHA256",
                    help="Repeatable verified .txt/.md prompt file and its inspected SHA-256 under stills/ or prompts/")
    sp = add("record-still-critic", "Record a blind 100% macro still critic verdict (SHIP | KILL) bound to image + proof receipt")
    sp.add_argument("--verdict", required=True, choices=["ship", "kill", "SHIP", "KILL"])
    sp.add_argument("--file", required=True, help="Project-relative candidate still path under stills/")
    sp.add_argument("--proof", required=True, metavar="REL_JSON=SHA256",
                    help="build_still_proof.py receipt and SHA-256 (reviews/stills-r<N>/<bundle>/proof.json=<sha256>)")
    sp.add_argument("--review", required=True, help="reviews/still-review-r<N>.json")
    sp.add_argument("--optical-stats", default="", metavar="REL_JSON=SHA256",
                    help="Optional optical_lock.py PASS receipt and SHA-256")
    sp = add("prepare-send", "Stage the exact bytes for send_file and print the explicit send_file arguments")
    sp.add_argument("--kind", required=True, choices=["animatic", "ship", "still"])
    sp.add_argument("--file", required=True, help="Project-relative file to send")
    sp.add_argument("--expected-sha256", default="", help="animatic: the SHA-256 build_animatic.py printed")
    sp.add_argument("--sheet", default="", help="animatic: its safe-zone sheet (default: the one its passing preflight recorded)")
    sp.add_argument("--proof", default="", metavar="REL_JSON=SHA256",
                    help="still: build_still_proof.py receipt and SHA-256 (reviews/stills-r<N>/<bundle>/proof.json=<sha256>)")
    sp = add("approve-stills-spend", "Gate 2 (or stills workflow pitch): record the settled spend and cap BEFORE any paid still call")
    sp.add_argument("--estimated-spend-usd", required=True, help="Total estimate for the paid stills (decimal USD)")
    sp.add_argument("--budget-usd-cap", default=None, help="Raise the ceiling (decimal USD); to $100 or more, or above the last one a person set, it needs --ref")
    sp.add_argument("--ref", default="", help="https link to the approving person's message; required for a project total or a raised ceiling of $100 or more, and to raise one a person set")
    sp.add_argument("--destination", default="", help="stills workflow: originating chat destination name for send_file")
    sp.add_argument("--thread", default="", help="stills workflow: originating thread id or https permalink")
    sp.add_argument("--thread-key", default="", help="stills workflow: send_file thread_key (default studio-<slug>)")
    sp = add("reconcile-still-spend", "Record verified provider billing for an unresolved default-model still reservation (retains >= hold)")
    sp.add_argument("--reservation", required=True, help="Unresolved reservation_id from stills/spend_log.jsonl")
    sp.add_argument("--actual-spend-usd", required=True, help="Verified billed amount in decimal USD (ledger retains max(hold, exposure, verified))")
    sp.add_argument("--ref", default="", help="Approval or provider billing evidence permalink")
    sp = add("approve-animatic", "Gate 2: animatic approved")
    sp.add_argument("--animatic", required=True, help="Project-relative path of the approved animatic MP4")
    sp.add_argument("--sha256", required=True, help="SHA-256 of the animatic shown to the human (from prepare-send)")
    sp.add_argument("--ref", default="")
    sp = add("start-production", "Gate 3: spend approved, production starts")
    sp.add_argument("--estimated-spend-usd", required=True, help="Production spend estimate (decimal USD)")
    sp.add_argument("--budget-usd-cap", default=None, help="Raise the cap (decimal USD); to $100 or more, or above the last one a person set, it needs --ref")
    sp.add_argument("--ref", default="", help="https link to the approving person's message; required for a project total or a raised cap of $100 or more, and to raise one a person set")
    sp = add("record-critic", "Gate 4: record the blind critic's verdict")
    sp.add_argument("--verdict", required=True, choices=["ship", "kill", "SHIP", "KILL"])
    sp.add_argument("--video", required=True, help="Project-relative path of the candidate")
    sp.add_argument("--review", required=True, help="reviews/review-r<N>.json")
    add("reopen", "Go back to an earlier gate; every approval downstream of it is cleared").add_argument(
        "--to", required=True, choices=sl.REOPEN_TARGETS,
        help="pitch: the script, dialogue or timing changes and needs a fresh approve-script; script_approved: "
             "stills/animatic rework under the same script; animatic_approved: production rework under the same "
             "animatic; production: re-cut after a KILL")
    sp = add("handoff-check", "Exit 0 only if a same-workgroup agent can read this project by path")
    sp.add_argument("--role", choices=["sender", "receiver", "verify"], default="sender",
                    help="receiver: cross-agent container pre-check; verify: local or cross-agent digest check + optional snapshot")
    sp.add_argument("--expect", action="append", default=[], metavar="REL",
                    help="Repeatable (receiver/verify): a project-relative file the handoff needs")
    sp.add_argument("--expect-sha256", action="append", default=[], metavar="REL=SHA256",
                    help="Repeatable (receiver/verify): a project-relative file and exact expected SHA-256")
    sp.add_argument("--snapshot-dir", default=None, metavar="ABS_DIR",
                    help="Optional (receiver/verify): fresh 0700 directory to materialize read-only (0444) copies of verified bytes")
    sp.add_argument("--mountinfo", default=sl.DEFAULT_MOUNTINFO, help="Mount table to verify (tests only)")
    sp.add_argument("--workgroup-root", default=sl.WORKGROUP_ROOT, help="Workgroup mount point (tests only)")
    add("status", "Print state and approvals")
    args = p.parse_args()

    project = args.project_dir
    try:
        if args.cmd == "handoff-check" and args.role in ("receiver", "verify"):
            print("OK " + sl.require_receiver_handoff(
                project, args.expect, expect_digests=args.expect_sha256,
                snapshot_dir=args.snapshot_dir, local_only=(args.role == "verify"),
                mountinfo_path=args.mountinfo, workgroup_root=args.workgroup_root,
            ))
            return
        if args.cmd == "status":
            m = sl.load_manifest(project)
            out = {k: m[k] for k in ("slug", "format", "state", "storage_mode", "origin", "approvals", "frozen")}
            out["workflow"] = m.get("workflow", "video")
            if m.get("still_reviews"):
                out["still_reviews"] = m["still_reviews"]
            print(json.dumps(out, indent=2))
            return
        if args.cmd == "handoff-check":
            m = sl.load_manifest(project)
            print("OK " + sl.require_cross_agent_handoff(project, m, mountinfo_path=args.mountinfo,
                                                         workgroup_root=args.workgroup_root))
            return
        with sl.project_lock(project):
            m = sl.load_manifest(project)
            if args.cmd == "prepare-send":
                sha, sends, changed = cmd_prepare_send(project, m, args)
                if changed:
                    errs = sl.validate_manifest(m)
                    if errs:
                        raise sl.StudioError("refusing to write an invalid manifest:\n  - " + "\n  - ".join(errs))
                    sl.safe_save_json(project, sl.MANIFEST_REL, m, fsync=True)
                print(f"SHA256 {sha}")
                for s in sends:
                    print("SEND_FILE " + json.dumps(s, ensure_ascii=False))
                return
            if args.cmd == "reconcile-still-spend":
                entry, total_micro = cmd_reconcile_still_spend(project, m, args)
                rec = entry["reconciled"]
                print(
                    f"OK reconciled {entry['reservation_id']} ({rec['prior_status']} -> committed) "
                    f"verified {_fmt_usd(rec['verified_billed_micro_usd'])}, retained {_fmt_usd(entry['actual_micro_usd'])} "
                    f"(cumulative {_fmt_usd(total_micro)}) by {rec['by']} at {rec['at']}"
                )
                return
            cmd_result = COMMANDS[args.cmd](project, m, args)
            errs = sl.validate_manifest(m)
            if errs:
                raise sl.StudioError("refusing to write an invalid manifest:\n  - " + "\n  - ".join(errs))
            sl.safe_save_json(project, sl.MANIFEST_REL, m, fsync=True)
    except sl.StudioError as e:
        print(f"ERROR: {e}", file=sys.stderr)
        sys.exit(1)
    if args.cmd == "approve-stills-spend":
        s = m["approvals"]["stills_spend"]
        print(f"OK stills spend ${s['estimated_usd']:.2f} (cap ${s['cap_usd']:.2f}) approved by {s['by']} at {s['at']}")
        return
    if args.cmd == "set-origin":
        o = m["origin"]
        print(f"OK origin {o['destination']} ({o['thread']}) recorded by {args.by}")
        return
    if args.cmd == "approve-still-inputs":
        asi = m.get("approved_still_inputs") or {}
        print(f"OK approved still inputs ({len(asi.get('refs', []))} refs, {len(asi.get('prompt_files', []))} prompt_files) by {args.by}")
        return
    if args.cmd == "record-still-critic":
        r = cmd_result
        print(f"OK still critic {r['verdict']} for {r['image_path']} ({r['image_sha256'][:8]}) by {r['by']} at {r['at']}")
        return
    last = m["history"][-1]
    print(f"OK {last['from']} -> {last['to']} by {last['by']} at {last['at']}")


if __name__ == "__main__":
    main()
