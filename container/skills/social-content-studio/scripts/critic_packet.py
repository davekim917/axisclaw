#!/usr/bin/env python3
"""
Build the Gate 4 blind critic handoff:
  critic_packet.py <project-dir> <project-relative video.mp4> --round <N> [--cross-agent]

Refuses unless a production-mode PASS preflight exists for the exact SHA-256 of
the video. Writes reviews/critic-packet-r<N>.md holding only the video path and
hash, the verbatim original ask, the real product reference paths, the preflight
checks on the cut itself and the safe-zone sheet, the rubric path, and the critic instructions. No
manifest history, shotlist notes or author working notes ever go in.

--cross-agent (the critic runs in another agent's container, not as an in-session
subagent) fails closed unless the project is on a verified shared workgroup mount.
"""
import argparse
import hashlib
import json
import os
import shlex
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import studio_lib as sl  # noqa: E402


SCRIPTS_DIR = os.path.dirname(os.path.realpath(__file__))
SPOT_SCRIPT = os.path.join(SCRIPTS_DIR, "extract_spot_frames.py")
GATE_SCRIPT = os.path.join(SCRIPTS_DIR, "gate.py")
# Preflight checks on the author's plan, not on the cut.
AUTHOR_CHECKS = ("shotlist.", "manifest.")


def _load_still_proof(project, spec):
    return sl.load_still_proof(project, spec, flag="--still-proof")


def build_packet(project, video_rel, rnd, cross_agent=False, still_proofs=()):
    """(packet markdown, receiver pre-check command or None)."""
    video_abs = sl.media_path(project, video_rel, "video", what="<video>")
    sha = sl.read_project_bytes(project, video_rel, "<video>")[1]
    rep, _rep_path, sheet_rel, _sheet_data, sheet_sha = sl.load_passing_preflight(
        project, video_rel, sha, animatic_mode=False
    )
    policy_id = rep["safe_zone_policy_id"]
    root = sl.project_root(project)
    sheet = os.path.join(root, sheet_rel)
    verified_proofs = [_load_still_proof(project, spec) for spec in still_proofs]

    with sl.safe_open_read(project, sl.BRIEF_REL, what="brief.md") as f:
        ask = sl.extract_original_ask(f.read())
    refs = sl.list_ref_images(project)
    if not refs:
        raise sl.StudioError("refs/ has no product reference images (png/jpg/webp); the critic needs the real product to judge integrity")
    for path in (sl.RUBRIC_PATH, sl.CRITIC_ROLE_PATH):
        if not os.path.isfile(path):
            raise sl.StudioError(f"skill file missing: {path}")

    reviews = os.path.join(root, sl.REVIEWS_REL)
    rubric_name = f"critic-rubric-r{rnd}.md"
    role_name = f"critic-role-r{rnd}.md"
    packet_name = f"critic-packet-r{rnd}.md"
    rubric_rel = f"{sl.REVIEWS_REL}/{rubric_name}"
    role_rel = f"{sl.REVIEWS_REL}/{role_name}"
    packet_rel = f"{sl.REVIEWS_REL}/{packet_name}"
    rubric = os.path.join(root, rubric_rel)
    role = os.path.join(root, role_rel)
    with sl._open_nofollow(sl.RUBRIC_PATH, "rb") as f:
        rubric_bytes = f.read()
    with sl._open_nofollow(sl.CRITIC_ROLE_PATH, "rb") as f:
        role_bytes = f.read()
    rubric_sha = hashlib.sha256(rubric_bytes).hexdigest()
    role_sha = hashlib.sha256(role_bytes).hexdigest()
    review_json_rel = f"{sl.REVIEWS_REL}/review-r{rnd}.json"
    review_json = os.path.join(root, review_json_rel)
    review_md = os.path.join(root, sl.REVIEWS_REL, f"review-r{rnd}.md")
    m = rep.get("measurements", {})
    checks = "\n".join(f"| `{c['id']}` | {c['status'].upper()} | {c['detail']} |" for c in rep["checks"]
                       if not c["id"].startswith(AUTHOR_CHECKS))
    ask_block = "\n".join("> " + line if line.strip() else ">" for line in ask.splitlines())
    ref_lines = "\n".join(f"- `<snapshot-dir>/{r}` (project: `{os.path.join(root, r)}`)" for r in refs)
    still_proof_section = ""
    proof_expects = []
    digest_map = {}

    def _bind_digest(rel_path, digest):
        prev = digest_map.get(rel_path)
        if prev is not None and prev != digest:
            raise sl.StudioError(f"conflicting SHA-256 digests recorded for {rel_path!r}")
        digest_map[rel_path] = digest

    _bind_digest(video_rel, sha)
    _bind_digest(role_rel, role_sha)
    _bind_digest(rubric_rel, rubric_sha)
    _bind_digest(sheet_rel, sheet_sha)
    for r in refs:
        _bind_digest(r, sl.read_project_bytes(project, r, "product ref")[1])
    if verified_proofs:
        blocks = []
        for sp in verified_proofs:
            proof_expects.extend([sp["receipt"], sp["image_path"], sp["proof_sheet"], *(cp for _, cp, _ in sp["crops"])])
            _bind_digest(sp["receipt"], sp["receipt_sha256"])
            _bind_digest(sp["image_path"], sp["image_sha256"])
            _bind_digest(sp["proof_sheet"], sp["proof_sheet_sha256"])
            for _, cp, csha in sp["crops"]:
                _bind_digest(cp, csha)
            crop_lines = "\n".join(
                f"  - Macro crop `{name}` (100%): `<snapshot-dir>/{cp}` (project: `{os.path.join(root, cp)}`)"
                for name, cp, _ in sp["crops"]
            )
            blocks.append(
                f"- **Proof bundle `{sp['label']}`** (receipt `<snapshot-dir>/{sp['receipt']}`, "
                f"project `{os.path.join(root, sp['receipt'])}`, sha256 `{sp['receipt_sha256'][:8]}`):\n"
                f"  - Candidate still (`{sp['image_sha256'][:8]}`): `<snapshot-dir>/{sp['image_path']}` (project: `{os.path.join(root, sp['image_path'])}`)\n"
                f"  - Proof sheet: `<snapshot-dir>/{sp['proof_sheet']}` (project: `{os.path.join(root, sp['proof_sheet'])}`)\n"
                f"{crop_lines}"
            )
        still_proof_section = "\n## 3b. Still macro proof inputs\n\n" + "\n".join(blocks) + "\n"
    expect_digests = [f"{rel_path}={digest}" for rel_path, digest in digest_map.items()]
    q = shlex.quote
    spot_cmd = (f"python3 {q(SPOT_SCRIPT)} {q(root)} {q(video_rel)} "
                f"--round {rnd} --at <t> --duration 1.5 --label <label> "
                f"--snapshot-dir <snapshot-dir> --expected-sha256 {sha}")
    record_cmd = (f"python3 {q(GATE_SCRIPT)} record-critic {q(root)} --verdict <ship|kill> --video {q(video_rel)} "
                  f"--review {q(review_json_rel)} --by <critic-id>")
    prepare_cmd = f"python3 {q(GATE_SCRIPT)} prepare-send {q(root)} --kind ship --file {q(video_rel)}"
    expects = [video_rel, packet_rel, role_rel, rubric_rel, sheet_rel, *refs, *proof_expects]
    first_step = (
        "0. **Verified cross-agent snapshot:** the receiving parent ran `RECEIVER-CHECK --snapshot-dir <snapshot-dir>`\n"
        "   before starting you. Do not rerun `RECEIVER-CHECK` or open `manifest.json`; open every review input\n"
        "   strictly from `<snapshot-dir>/<rel>`.\n"
        if cross_agent else ""
    )
    start = ("""Hand the critic to the other agent over the private destination using the `RECEIVER-CHECK` line printed by
`critic_packet.py` (it binds the packet's own SHA-256 and every input digest). The message carries only these lines:

> First run `<RECEIVER-CHECK> --snapshot-dir <fresh-private-dir>`. If it fails, stop and reply with its message.
> Then start a fresh-context subagent with no history fork that reads `<snapshot-dir>/reviews/critic-role-r""" + f"{rnd}.md`, then\n"
             + f"> `<snapshot-dir>/{packet_rel}`, and follows them exactly using the snapshot inputs. Write nothing except the review files and spot frames.\n"
             if cross_agent else f"""Run the `VERIFY-CHECK` line printed by `critic_packet.py` with `--snapshot-dir <fresh-private-dir>` to verify all
input digests and materialize a read-only (`0444`) snapshot, then start the critic as a fresh-context `agy` subagent
(`invoke_subagent` with `TypeName: "self"`, leaving history fork off). Pass only this instruction as the prompt:

> Read `<snapshot-dir>/{role_rel}`, then `<snapshot-dir>/{packet_rel}`, and follow them exactly using the verified snapshot inputs.
> Write nothing except the review files and spot frames.
""")
    review_example = (
        "{\n"
        '  "schema_version": 1,\n'
        f'  "round": {rnd},\n'
        '  "verdict": "SHIP or KILL",\n'
        f'  "video_path": {json.dumps(video_rel)},\n'
        f'  "video_sha256": "{sha}",\n'
        f'  "safe_zone_policy_id": "{policy_id}",\n'
        f'  "safezone_sheet_sha256": "{sheet_sha}",\n'
        '  "critic": {"runtime": "agy", "model": "<exact model id>", "fresh_context": true},\n'
        '  "playback": {"watched_natively": true, "audio_heard": true, "full_plays": 2},\n'
        f'  "auto_kill": [{{"trigger": "<one of the {len(sl.REVIEW_TRIGGERS)} trigger ids>", "at_s": 3.2, "evidence": "<what you saw/heard>"}}],\n'
        '  "summary": "<one paragraph: the verdict and the single biggest reason>",\n'
        '  "notes": ["<optional non-blocking observations>"]\n'
        "}"
    )
    stills_rule = (
        "except the verified candidate still paths explicitly listed in §3b above"
        if verified_proofs else "or any other file in the project"
    )
    packet_text = f"""# Blind Critic Packet — round {rnd}

You are the Gate 4 critic. Your role, scope and bans are in `<snapshot-dir>/{role_rel}` (materialized from
`{role}`, a copy of the skill's `agents/video-critic.md`); read the snapshot copy first. You have no
production history and you must not look for any. Judge only what is in this verified snapshot. Your verdict
is binary: **SHIP** or **KILL**.

## 1. The cut

- **Verified snapshot video (open this):** `<snapshot-dir>/{video_rel}` (project-relative: `{video_rel}`, live path `{video_abs}`)
- **SHA-256:** `{sha}`
- **Format:** `{rep.get('format')}` · {m.get('width')}x{m.get('height')} · {m.get('duration_s')}s

## 2. The original ask (verbatim)

{ask_block}

## 3. Real product references

{ref_lines}
{still_proof_section}
## 4. Mechanical preflight (already PASSED — do not re-litigate these numbers)

- Integrated loudness {m.get('integrated_lufs')} LUFS · true peak {m.get('true_peak_dbtp')} dBTP · {m.get('size_bytes')} bytes
- **Safe-zone sheet (open snapshot):** `<snapshot-dir>/{sheet_rel}` (project: `{sheet}`, policy `{policy_id}` · SHA-256 `{sheet_sha}` · red = platform UI dead zones)

| Check | Status | Detail |
|---|---|---|
{checks}

## 5. How to review

Read every review input strictly from `<snapshot-dir>/<rel>` (the read-only `0444` directory materialized by
`VERIFY-CHECK` or `RECEIVER-CHECK --snapshot-dir <snapshot-dir>`). Never reopen mutable live project paths for
reads; write only `reviews/review-r{rnd}.json`, `reviews/review-r{rnd}.md`, and `extract_spot_frames.py` outputs
into the project.

{first_step}1. Open the rubric snapshot: `<snapshot-dir>/{rubric_rel}` (project copy: `{rubric}`). Apply it exactly.
2. **Pass 1 (mandatory):** open the verified video snapshot natively with `read_file` on `<snapshot-dir>/{video_rel}`
   and watch **and listen** end to end, first as a scrolling viewer (the first 1.5s with the sound off in your head),
   then as an editor. Nothing replaces this pass: not a contact sheet, not extracted frames.
3. **Pass 2 (spot frames):** native playback samples motion at about 1fps, so a sub-second morph can fall
   between frames. Extract 5fps spot frames around every hero product shot, lip-sync line, hand or face,
   and any suspect cut boundary, and inspect them. Use only the helper (it reads `<snapshot-dir>/{video_rel}`,
   verifies `--expected-sha256 {sha}`, and writes under `{reviews}/spot-r{rnd}/`):
   `{spot_cmd}`
   For general 5fps spot checks, set `<t>` about 0.5s before the moment. Around suspect liquid/physics impacts
   or stalled camera endpoints where 5fps sampling can mask 6–15fps cache stepping, center a short native-cadence
   window on the impact (`--at <max(0, impact_t - 0.25)> --duration 0.5 --source-cadence`, without `--fps`) using a
   distinct `--label` per extraction so sequences never mix.
4. Open each product reference image (`<snapshot-dir>/<ref>`), the safe-zone sheet (`<snapshot-dir>/{sheet_rel}`),
   and any §3b still macro proof crops (`<snapshot-dir>/<crop>`) with `read_file`.
5. Do **not** open `manifest.json`, `shotlist.json`, `brief.md`, `clips/`, `stills/` ({stills_rule}):
   they carry the author's context and break the blind review.
6. Any single Auto-KILL trigger in the rubric is a KILL. Otherwise SHIP only if you would post it on the
   brand's account today, unchanged.

## 6. Write your verdict to exactly these two files

- `{review_json}`:

```json
{review_example}
```

- `{review_md}`: the same verdict for humans — verdict first, then each Auto-KILL hit with its timestamp,
  then at most three notes.

A SHIP carries an empty `auto_kill` list. Copy `video_sha256`, `safe_zone_policy_id`, and `safezone_sheet_sha256`
above exactly; the gate refuses a review bound to any other file or safe-zone sheet.

## 7. For the dispatcher

{start}
Add no context, excuses or production notes. When both review files exist, record the verdict (replace
`<ship|kill>` and `<critic-id>`):
`{record_cmd}`

On SHIP, run this immediately before sending:
`{prepare_cmd}`
It re-hashes the cut against the reviewed SHA-256 `{sha}`, stages a read-only copy and prints one `SEND_FILE`
line: the exact `send_file` arguments, with explicit `to`, `thread_key` and `continue_thread` for the originating
thread. Pass exactly those. If it fails, or no originating route is recorded, stop and ask: never send a file
without an explicit route, and never post only a container path.
"""
    packet_bytes = packet_text.encode("utf-8")
    packet_sha = hashlib.sha256(packet_bytes).hexdigest()
    expect_digests.append(f"{packet_rel}={packet_sha}")
    verify_cmd = (
        f"python3 {q(GATE_SCRIPT)} handoff-check {q(root)} --role verify "
        + " ".join(f"--expect-sha256 {q(d)}" for d in expect_digests)
    )
    receiver_cmd = (
        f"python3 {q(GATE_SCRIPT)} handoff-check {q(root)} --role receiver "
        + " ".join(f"--expect {q(r)}" for r in expects)
        + " " + " ".join(f"--expect-sha256 {q(d)}" for d in expect_digests)
    ) if cross_agent else None
    return {
        "root": root,
        "packet_rel": packet_rel,
        "packet_name": packet_name,
        "role_name": role_name,
        "rubric_name": rubric_name,
        "packet_bytes": packet_bytes,
        "role_bytes": role_bytes,
        "rubric_bytes": rubric_bytes,
        "packet_sha": packet_sha,
        "video_sha": sha,
        "verify_cmd": verify_cmd,
        "receiver_cmd": receiver_cmd,
    }


def main():
    ap = argparse.ArgumentParser(description="Build the blind Gate 4 critic packet.")
    ap.add_argument("project_dir")
    ap.add_argument("video", help="Project-relative path of the cut, e.g. out/<slug>-v1.mp4")
    ap.add_argument("--round", type=int, required=True, dest="rnd")
    ap.add_argument("--still-proof", action="append", default=[], metavar="REL_JSON=SHA256",
                    help="Repeatable build_still_proof.py receipt and SHA-256 (reviews/stills-r<N>/<bundle>/proof.json=<sha256>)")
    ap.add_argument("--cross-agent", action="store_true",
                    help="The critic runs in another agent's container: require a verified shared workgroup mount")
    ap.add_argument("--mountinfo", default=sl.DEFAULT_MOUNTINFO, help="Mount table to verify (tests only)")
    ap.add_argument("--workgroup-root", default=sl.WORKGROUP_ROOT, help="Workgroup mount point (tests only)")
    args = ap.parse_args()
    project = args.project_dir
    try:
        if args.rnd < 1:
            raise sl.StudioError("--round must be >= 1")
        if args.cross_agent:
            sl.require_cross_agent_handoff(project, sl.load_manifest(project), mountinfo_path=args.mountinfo,
                                           workgroup_root=args.workgroup_root)
        sl.require_existing_dir(project, sl.REVIEWS_REL, what="reviews/")
        out_rel = f"{sl.REVIEWS_REL}/critic-packet-r{args.rnd}.md"
        if os.path.lexists(sl.confined_path(project, out_rel, what="packet")):
            raise sl.StudioError(f"{out_rel} exists; each review round gets a new --round number")
        built = build_packet(project, args.video, args.rnd, cross_agent=args.cross_agent,
                             still_proofs=args.still_proof)
        sl.publish_files_noclobber(
            project,
            sl.REVIEWS_REL,
            [
                (built["role_name"], built["role_bytes"]),
                (built["rubric_name"], built["rubric_bytes"]),
                (built["packet_name"], built["packet_bytes"]),
            ],
            what="packet",
        )
        out = os.path.join(built["root"], built["packet_rel"])
    except sl.StudioError as e:
        print(f"ERROR: {e}", file=sys.stderr)
        sys.exit(1)
    print(f"PACKET {out}")
    print(f"PACKET_SHA256 {built['packet_sha']}")
    print(f"SHA256 {built['video_sha']}")
    print(f"VERIFY-CHECK {built['verify_cmd']}")
    if built["receiver_cmd"]:
        print(f"RECEIVER-CHECK {built['receiver_cmd']}")


if __name__ == "__main__":
    main()
