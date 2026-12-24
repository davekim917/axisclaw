#!/usr/bin/env python3
"""
Mechanical QA gate for a cut: preflight_cut.py <project-dir> <project-relative video.mp4>

Runs every check (it never stops at the first failure) and writes
reviews/preflight-<sha8>-<policy8>.json (reviews/preflight-animatic-<sha8>-<policy8>.json
in --animatic-mode) plus the safe-zone sheet reviews/safezone-<sha8>-<policy8>.jpg
(reviews/safezone-animatic-<sha8>-<policy8>.jpg), both keyed by the video's digest and
the active safe-zone policy id. The sheet carries that <sha8> in its top-left dead zone,
so two cuts whose sampled frames match still get sheets with different bytes. Exit 0 = PASS, 1 = FAIL.

Production mode (default) requires the script and animatic approvals and the
'production' state, and adds the freeze check. --animatic-mode needs only the
script approval; --allow-quiet-animatic additionally waives the loudness floor
for a --silent-scratch animatic (the true-peak ceiling still applies).

The video is opened only through the file protocol and the MP4/MOV demuxer, so
a playlist or concat script saved as .mp4 fails at probe time without opening
anything else. Every check, the safe-zone sheet and the recorded digest come
from one read-only snapshot of the video, so a rebuild during the run cannot
mix two files into one report. A shot marked paid_still needs a recorded stills spend approval.
"""
import argparse
import os
import re
import shutil
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import studio_lib as sl  # noqa: E402

SHOTLIST_CHECKS = ("shotlist.schema", "shotlist.format_match", "shotlist.transitions", "shotlist.shot_cap",
                   "shotlist.duration_range", "shotlist.lip_sync")
SHEET_TILES = 6
NUM = r"(-?inf|-?\d+(?:\.\d+)?)"


class Report:
    def __init__(self):
        self.checks = []

    def add(self, cid, status, detail, fix=""):
        self.checks.append({"id": cid, "status": status, "detail": detail, "fix": fix})

    def failed(self):
        return [c["id"] for c in self.checks if c["status"] == "fail"]


def overlap_outside(start, end, timeline, exempt):
    """Seconds of [start, end] that fall in shots not exempted by exempt(shot)."""
    if not timeline:
        return end - start
    return sum(max(0.0, min(end, e) - max(start, s)) for shot, s, e in timeline if not exempt(shot))


def parse_intervals(log, start_key, end_key, duration):
    starts = [float(x) for x in re.findall(start_key + r":\s*" + NUM, log)]
    ends = [float(x) for x in re.findall(end_key + r":\s*" + NUM, log)]
    out = []
    for i, s in enumerate(starts):
        e = ends[i] if i < len(ends) else duration
        out.append((max(0.0, s), min(duration, e)))
    return out


def analyse(video, has_audio, has_video, freeze, duration):
    graph, maps = [], []
    if has_audio:
        graph.append(f"[0:a:0]ebur128=peak=true:framelog=verbose,"
                     f"silencedetect=noise={sl.SILENCE_THRESHOLD_DB}dB:d={sl.SILENCE_MAX_S}[aout]")
        maps += ["-map", "[aout]"]
    if freeze and has_video:
        graph.append(f"[0:v:0]freezedetect=n={sl.FREEZE_NOISE_DB}dB:d={sl.FREEZE_MIN_S}[vout]")
        maps += ["-map", "[vout]"]
    if not graph:
        return {}
    p = sl.run(["ffmpeg", "-hide_banner", "-nostats", *sl.media_input("video", video),
                "-filter_complex", ";".join(graph)] + maps + ["-f", "null", "-"])
    log = p.stderr
    res = {}
    if has_audio:
        summary = log.rsplit("Summary:", 1)[-1]
        i = re.search(r"I:\s+" + NUM + r" LUFS", summary)
        pk = re.search(r"Peak:\s+" + NUM + r" dBFS", summary)
        if not i or not pk:
            raise sl.StudioError("could not parse the ebur128 summary from ffmpeg")
        res["integrated_lufs"] = float(i.group(1))
        res["true_peak_dbtp"] = float(pk.group(1))
        res["silences"] = parse_intervals(log, "silence_start", "silence_end", duration)
    if freeze and has_video:
        res["freezes"] = parse_intervals(log, "lavfi.freezedetect.freeze_start", "lavfi.freezedetect.freeze_end", duration)
    return res


def safezone_sheet(project, video, duration, width, height, sheet_rel, sha):
    stamp = sha[:8]
    if not re.fullmatch(r"[0-9a-f]{8}", stamp):
        raise sl.StudioError(f"safe-zone sheet stamp {stamp!r} is not a hex digest prefix")
    tw = max(2, (width // 4) // 2 * 2)
    th = max(2, (height // 4) // 2 * 2)
    z = sl.scaled_safe_zones(tw, th)
    c = "color=red@0.45:t=fill"
    boxes = ",".join([
        f"drawbox=x=0:y=0:w={tw}:h={z['top']}:{c}",
        f"drawbox=x=0:y={th - z['bottom']}:w={tw}:h={z['bottom']}:{c}",
        f"drawbox=x={tw - z['right']}:y={z['top']}:w={z['right']}:h={th - z['top'] - z['bottom']}:{c}",
        f"drawbox=x=0:y={z['top']}:w={z['left']}:h={th - z['top'] - z['bottom']}:{c}",
    ])
    cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y"]
    graph, labels = [], []
    for i in range(SHEET_TILES):
        t = duration * (i + 0.5) / SHEET_TILES
        cmd += ["-ss", f"{t:.3f}", *sl.media_input("video", video)]
        graph.append(f"[{i}:v:0]scale={tw}:{th},setsar=1,{boxes},pad={tw + 8}:{th + 8}:4:4:color=white[t{i}]")
        labels.append(f"[t{i}]")
    graph.append("".join(labels) + f"hstack=inputs={SHEET_TILES}[stack]")
    font_dir = tempfile.mkdtemp(prefix="safezone-font-")
    try:
        font = os.path.join(font_dir, "font.ttf")
        shutil.copyfile(sl.find_font(), font)
        graph.append(f"[stack]drawtext=fontfile={sl.filter_path(font)}:text={stamp}:expansion=none:"
                     f"fontsize={max(10, th // 32)}:fontcolor=white:box=1:boxcolor=black@0.7:boxborderw=3:"
                     f"x=8:y=8[sheet]")
        cmd += ["-filter_complex", ";".join(graph), "-map", "[sheet]", "-frames:v", "1", "-q:v", "3",
                "-f", "image2", "-c:v", "mjpeg", "-update", "1"]
        with sl.atomic_output(project, sheet_rel, suffix=".jpg", what="safe-zone sheet") as tmp:
            sl.run(cmd + [tmp])
    finally:
        shutil.rmtree(font_dir, ignore_errors=True)


def main():
    ap = argparse.ArgumentParser(description="Mechanical QA gate for a social cut.")
    ap.add_argument("project_dir")
    ap.add_argument("video", help="Project-relative path of the cut, e.g. out/<slug>-v1.mp4")
    ap.add_argument("--animatic-mode", action="store_true", help="Gate 2 animatic: no animatic approval or freeze check")
    ap.add_argument("--allow-quiet-animatic", action="store_true",
                    help="With --animatic-mode only: waive the loudness floor for a --silent-scratch animatic")
    args = ap.parse_args()
    project, video_rel = args.project_dir, args.video
    if args.allow_quiet_animatic and not args.animatic_mode:
        print("ERROR: --allow-quiet-animatic only applies with --animatic-mode", file=sys.stderr)
        sys.exit(2)
    snap_dir = None
    try:
        sl.require_tools("ffmpeg", "ffprobe")
        sl.media_path(project, video_rel, "video", what="<video>")
        sl.confined_path(project, sl.REVIEWS_REL, allow_dir=True, what="reviews/")
        snap_dir = tempfile.mkdtemp(prefix="studio-preflight-")
        video, sha = sl.snapshot_media(project, video_rel, "video", snap_dir)
        mode = "animatic" if args.animatic_mode else "production"
        rep = Report()
        meas = {}

        # 1. Manifest gates
        manifest = None
        try:
            manifest = sl.load_manifest(project)
            rep.add("manifest.valid", "pass", f"state {manifest['state']}")
        except sl.StudioError as e:
            rep.add("manifest.valid", "fail", str(e), "Restore a valid manifest.json; gate.py writes it, never hand-edit.")
        if manifest:
            ap_ = manifest["approvals"]
            if mode == "production":
                missing = [k for k in ("script", "animatic", "spend") if k not in ap_]
                if missing or manifest["state"] != "production":
                    rep.add("manifest.gates", "fail",
                            f"state {manifest['state']!r}, missing approvals {missing}",
                            "Get the script and animatic approved (gate.py approve-script / approve-animatic) and "
                            "record the spend approval with gate.py start-production before producing a candidate.")
                else:
                    rep.add("manifest.gates", "pass", "script + animatic + spend approved, state production")
            else:
                if "script" not in ap_:
                    rep.add("manifest.gates", "fail", "script approval missing",
                            "Gate 1 comes first: gate.py approve-script.")
                else:
                    rep.add("manifest.gates", "pass", "script approved")

        # 2. Shotlist rules
        shotlist, timeline = None, []
        try:
            shotlist = sl.load_shotlist(project)
            findings = sl.shotlist_findings(shotlist, manifest["format"] if manifest else None)
        except sl.StudioError as e:
            findings = [sl.finding("shotlist.schema", str(e))]
        schema_bad = any(f["check"] == "shotlist.schema" for f in findings)
        for cid in SHOTLIST_CHECKS:
            fs = [f for f in findings if f["check"] == cid]
            if fs:
                rep.add(cid, "fail", "; ".join(f["message"] for f in fs), " ".join(sorted({f["fix"] for f in fs if f["fix"]})))
            elif schema_bad and cid != "shotlist.schema":
                rep.add(cid, "skip", "shotlist schema invalid")
            else:
                rep.add(cid, "pass", "ok")
        if schema_bad:
            rep.add("manifest.stills_spend", "skip", "shotlist schema invalid")
        elif manifest:
            problem = sl.stills_spend_problem(manifest, shotlist)
            if problem:
                rep.add("manifest.stills_spend", "fail", problem,
                        "Settle the shot list and cost by the spending line in SKILL.md, record it with "
                        "gate.py approve-stills-spend, and only then make paid still calls.")
            else:
                rep.add("manifest.stills_spend", "pass",
                        "stills spend approved" if sl.paid_still_shots(shotlist) else "no paid stills")
        if not schema_bad:
            script = manifest["approvals"].get("script") if manifest else None
            if script and "shotlist_sha256" not in script:
                rep.add("shotlist.approved", "warn", "the script approval recorded no beat-sheet digest to compare",
                        "A script approved again with gate.py approve-script records one.")
            elif script and script["shotlist_sha256"] != sl.script_digest(shotlist):
                rep.add("shotlist.approved", "fail", "the beat sheet changed after the script was approved",
                        "Put the approved beats back. If the script itself must change, reopen with gate.py reopen "
                        "<project> --to pitch --by <who> and get the revised script re-approved (gate.py approve-script).")
            elif script:
                rep.add("shotlist.approved", "pass", "matches the approved script")
            timeline = sl.shot_timeline(shotlist)
            warns = sl.eyeline_warnings(shotlist)
            rep.add("shotlist.eyeline", "warn" if warns else "pass", "; ".join(warns) or "no 180-degree flips",
                    "Keep each speaker's eyeline on one side of the line, or motivate the cross on camera." if warns else "")
            exp_w, exp_h, exp_dur = shotlist["width"], shotlist["height"], sl.total_duration(shotlist)
        else:
            exp_w, exp_h = sl.frame_size(manifest["aspect_ratio"]) if manifest else (None, None)
            exp_dur = None

        # 3. ffprobe container checks
        probe = sl.ffprobe(video)
        vstreams = [s for s in probe.get("streams", []) if s.get("codec_type") == "video"]
        astreams = [s for s in probe.get("streams", []) if s.get("codec_type") == "audio"]
        duration = float(probe.get("format", {}).get("duration", 0) or 0)
        size = os.path.getsize(video)
        v = vstreams[0] if vstreams else None
        meas.update({"duration_s": round(duration, 3), "size_bytes": size,
                     "width": v and v.get("width"), "height": v and v.get("height"),
                     "video_codec": v and v.get("codec_name"),
                     "audio_codec": astreams[0].get("codec_name") if astreams else None})
        if v and v.get("codec_name") == "h264":
            rep.add("video.codec", "pass", "h264")
        else:
            rep.add("video.codec", "fail", f"video codec {meas['video_codec']!r}", "Export H.264 (libx264, yuv420p).")
        if astreams and astreams[0].get("codec_name") == "aac":
            rep.add("audio.stream", "pass", "aac")
        elif astreams:
            rep.add("audio.stream", "fail", f"audio codec {meas['audio_codec']!r}", "Export AAC audio (-c:a aac).")
        else:
            rep.add("audio.stream", "fail", "no audio stream", "Mux the VO/music/SFX mix into the MP4 as AAC.")
        if v and (v.get("width"), v.get("height")) == (exp_w, exp_h):
            rep.add("video.dimensions", "pass", f"{exp_w}x{exp_h}")
        else:
            rep.add("video.dimensions", "fail",
                    f"{meas['width']}x{meas['height']}, expected {exp_w}x{exp_h}",
                    "Render at the shotlist's exact width x height; never letterbox a landscape master into vertical.")
        if exp_dur is None:
            rep.add("video.duration", "skip", "no valid shotlist total")
        elif abs(duration - exp_dur) <= sl.DURATION_TOLERANCE_S:
            rep.add("video.duration", "pass", f"{duration:.2f}s vs shotlist {exp_dur}s")
        else:
            rep.add("video.duration", "fail", f"{duration:.2f}s vs shotlist {exp_dur}s (±{sl.DURATION_TOLERANCE_S}s)",
                    "Re-cut to the approved timing. If the timing itself must change, reopen with "
                    "gate.py reopen <project> --to pitch --by <who> and get the revised script re-approved "
                    "(gate.py approve-script).")
        if size <= sl.MAX_FILE_BYTES:
            rep.add("file.size", "pass", f"{size / 1e6:.1f} MB")
        else:
            rep.add("file.size", "fail", f"{size / 1e6:.1f} MB > {sl.MAX_FILE_BYTES / 1e6:.0f} MB",
                    "Re-encode with a higher CRF or two-pass bitrate.")

        # 4-5. Audio and freeze analysis (one decode pass)
        a_ok = bool(astreams)
        res = analyse(video, a_ok, bool(v), mode == "production", duration)
        meas.update(res)
        if a_ok:
            lufs, tp = res["integrated_lufs"], res["true_peak_dbtp"]
            floor_waived = args.allow_quiet_animatic
            if lufs > sl.LOUDNESS_MAX_LUFS or (lufs < sl.LOUDNESS_MIN_LUFS and not floor_waived):
                rep.add("audio.loudness", "fail",
                        f"{lufs} LUFS outside {sl.LOUDNESS_MIN_LUFS}..{sl.LOUDNESS_MAX_LUFS}",
                        "Normalize the final mix to about -14 LUFS integrated (ffmpeg loudnorm I=-14:TP=-1.5).")
            else:
                rep.add("audio.loudness", "pass",
                        f"{lufs} LUFS" + (" (floor waived: --allow-quiet-animatic)" if floor_waived and lufs < sl.LOUDNESS_MIN_LUFS else ""))
            if tp > sl.TRUE_PEAK_MAX_DBTP:
                rep.add("audio.true_peak", "fail", f"{tp} dBTP > {sl.TRUE_PEAK_MAX_DBTP}",
                        "Add a true-peak limiter at -1.0 dBTP.")
            else:
                rep.add("audio.true_peak", "pass", f"{tp} dBTP")
            interior, edge, dead = [], [], []
            for s, e in res["silences"]:
                if e - s <= sl.SILENCE_MAX_S:
                    continue
                if s <= sl.SILENCE_EDGE_S or e >= duration - sl.SILENCE_EDGE_S:
                    if e - s > sl.SILENCE_EDGE_MAX_S:
                        dead.append((s, e))
                    else:
                        edge.append((s, e))
                elif overlap_outside(s, e, timeline, lambda sh: sh.get("silence_ok", False)) > sl.SILENCE_MAX_S:
                    interior.append((s, e))
            fmt = lambda xs: ", ".join(f"{s:.2f}-{e:.2f}s" for s, e in xs)  # noqa: E731
            if interior or dead:
                parts = []
                if interior:
                    parts.append(f"interior dropouts > {sl.SILENCE_MAX_S}s at {fmt(interior)}")
                if dead:
                    parts.append(f"head/tail dead air > {sl.SILENCE_EDGE_MAX_S}s at {fmt(dead)}")
                detail = "; ".join(parts)
                rep.add("audio.silence", "fail", detail,
                        "Fill the gap (room tone, music bed, J/L-cut the next line) or mark the shot silence_ok: true if the beat is intentional.")
            elif edge:
                rep.add("audio.silence", "warn", f"head/tail silence at {fmt(edge)}",
                        "Check the first 1.5s hook has sound and the tail is a deliberate button.")
            else:
                rep.add("audio.silence", "pass", "no dropouts")
        else:
            for cid in ("audio.loudness", "audio.true_peak", "audio.silence"):
                rep.add(cid, "skip", "no audio stream")
        if mode == "production":
            if not v:
                rep.add("video.freeze", "skip", "no video stream")
            else:
                bad = [(s, e) for s, e in res.get("freezes", [])
                       if overlap_outside(s, e, timeline,
                                          lambda sh: sh.get("framing") == "graphic" or sh.get("freeze_ok", False))
                       >= sl.FREEZE_MIN_S]
                if bad:
                    rep.add("video.freeze", "fail",
                            "frozen frames at " + ", ".join(f"{s:.2f}-{e:.2f}s" for s, e in bad),
                            "Regenerate or re-time the take; a held frame is only allowed on framing 'graphic' or freeze_ok shots.")
                else:
                    rep.add("video.freeze", "pass", "no unintended freezes")
        else:
            rep.add("video.freeze", "skip", "animatic mode (stills are frozen by design)")

        sheet_rel = None
        sheet_sha = None
        if v and duration > 0:
            sheet_rel = sl.safezone_sheet_rel(sha, animatic_mode=args.animatic_mode)
            safezone_sheet(project, video, duration, v["width"], v["height"], sheet_rel, sha)
            sheet_sha = sl.read_project_bytes(project, sheet_rel, "safe-zone sheet")[1]
            rep.add("safezone.sheet", "pass", sheet_rel)
        else:
            rep.add("safezone.sheet", "fail", "no video to sample")
        if sl.sha256_file(video) != sha:
            raise sl.StudioError("the preflight snapshot changed during the run; re-run preflight_cut.py")

        # 7. Report
        status = "FAIL" if rep.failed() else "PASS"
        report = {
            "schema_version": sl.SCHEMA_VERSION,
            "mode": mode,
            "status": status,
            "checked_at": sl.utc_now(),
            "video_path": video_rel,
            "video_sha256": sha,
            "shotlist_total_s": exp_dur,
            "format": shotlist.get("format") if isinstance(shotlist, dict) else None,
            "safe_zone_policy_id": sl.safe_zone_policy_id(),
            "safe_zone_policy": sl.safe_zone_policy(),
            "safezone_sheet": sheet_rel,
            "safezone_sheet_sha256": sheet_sha,
            "measurements": meas,
            "checks": rep.checks,
        }
        out = sl.preflight_report_rel(sha, animatic_mode=args.animatic_mode)
        sl.safe_save_json(project, out, report)
    except sl.StudioError as e:
        print(f"ERROR: {e}", file=sys.stderr)
        sys.exit(1)
    finally:
        if snap_dir:
            shutil.rmtree(snap_dir, ignore_errors=True)

    for c in rep.checks:
        line = f"{c['status'].upper():5} {c['id']}: {c['detail']}"
        if c["status"] in ("fail", "warn") and c["fix"]:
            line += f"\n      FIX: {c['fix']}"
        print(line)
    print(f"{status} {mode} preflight {sha[:8]} -> {out}")
    sys.exit(0 if status == "PASS" else 1)


if __name__ == "__main__":
    main()
