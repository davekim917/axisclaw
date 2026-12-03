#!/usr/bin/env python3
"""
Build the Gate 2 timed still-frame animatic MP4 from shotlist.json.

Each shot shows its still_path for duration_s (scaled and letterboxed to the
shotlist width x height), with the shot's caption preview burned in above the
bottom UI zone so caption timing and placement can be judged. By default the
frame is otherwise clean: the safe-zone check is preflight_cut.py's separate
contact sheet. --safezones tints the platform UI dead zones red on the video
itself and --burn-labels burns the shot id, framing, transition and duration
at the top; both are opt-in diagnostics. A grey slate for a shot with no still
(--allow-slates) always carries that header, marked SLATE. Audio is the mix of
each shot's audio_path (placed at the shot's start) and the music_bed. With no
audio at all the build stops unless --silent-scratch asks for a quiet room-tone
and cue-beep track, so an animatic never loses its sound silently.

Output: H.264 + AAC at the exact width/height/fps. Prints the path and SHA-256.
Every input and --out is a project-relative path; media inputs are opened only
through the file protocol and their kind's demuxers.
"""
import argparse
import os
import shutil
import sys
import tempfile
import textwrap

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import studio_lib as sl  # noqa: E402

LOUDNORM = "loudnorm=I=-14:TP=-1.5:LRA=11"
ROOM_TONE_AMPLITUDE = 0.02
CUE_BEEP = "sine=frequency=880:sample_rate=48000:duration=0.08"


def next_version_rel(project):
    n = 1
    while os.path.lexists(os.path.join(project, "animatic", f"animatic-v{n}.mp4")):
        n += 1
    return f"animatic/animatic-v{n}.mp4"


def zone_boxes(w, h):
    z = sl.scaled_safe_zones(w, h)
    c = "color=red@0.30:t=fill"
    return ",".join([
        f"drawbox=x=0:y=0:w={w}:h={z['top']}:{c}",
        f"drawbox=x=0:y={h - z['bottom']}:w={w}:h={z['bottom']}:{c}",
        f"drawbox=x={w - z['right']}:y={z['top']}:w={z['right']}:h={h - z['top'] - z['bottom']}:{c}",
        f"drawbox=x=0:y={z['top']}:w={z['left']}:h={h - z['top'] - z['bottom']}:{c}",
    ])


def build(project, shotlist, out, safezones, silent_scratch, allow_slates, burn_labels=False):
    w, h, fps = shotlist["width"], shotlist["height"], shotlist["fps"]
    timeline = sl.shot_timeline(shotlist)
    total = sl.total_duration(shotlist)
    zones = sl.scaled_safe_zones(w, h)

    stills, missing_stills = {}, []
    for shot, _, _ in timeline:
        sp = shot.get("still_path")
        if sp and os.path.lexists(sl.confined_path(project, sp, what=f"shot {shot['id']!r} still_path")):
            stills[shot["id"]] = sl.media_path(project, sp, "image", what=f"shot {shot['id']!r} still_path")
        else:
            missing_stills.append(shot["id"])
    if missing_stills and not allow_slates:
        raise sl.StudioError(
            f"shots without an existing still_path: {missing_stills}. Add the Gate 2 stills to stills/, "
            "or pass --allow-slates to render labelled grey slates for them.")

    audio_items = []
    for shot, start, _ in timeline:
        ap = shot.get("audio_path")
        if ap:
            audio_items.append((sl.media_path(project, ap, "audio", what=f"shot {shot['id']!r} audio_path"), start))
    bed = shotlist.get("music_bed")
    bed_full = sl.media_path(project, bed, "audio", what="music_bed") if bed else None
    has_real_audio = bool(audio_items or bed_full)
    if not has_real_audio and not silent_scratch:
        raise sl.StudioError(
            "no audio: no shot has audio_path and there is no music_bed. Add scratch VO/music, or pass "
            "--silent-scratch to synthesize a quiet room-tone + cue-beep track on purpose.")

    tmp = tempfile.mkdtemp(prefix="animatic-")
    try:
        font = os.path.join(tmp, "font.ttf")
        shutil.copyfile(sl.find_font(), font)
        cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y"]
        filters = []
        idx = 0
        vlabels = []
        fs_label = max(18, w // 30)
        fs_caption = max(20, w // 22)
        for n, (shot, start, end) in enumerate(timeline):
            dur = shot["duration_s"]
            if shot["id"] in stills:
                cmd += ["-loop", "1", "-framerate", str(fps), "-t", f"{dur:.3f}", *sl.media_input("image", stills[shot["id"]])]
            else:
                cmd += ["-t", f"{dur:.3f}", *sl.lavfi_input(f"color=c=0x2a2a2a:s={w}x{h}:r={fps}")]
            chain = (
                f"[{idx}:v]scale={w}:{h}:force_original_aspect_ratio=decrease,"
                f"pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps={fps},format=yuv420p,"
                f"trim=duration={dur:.3f},setpts=PTS-STARTPTS"
            )
            is_slate = shot["id"] in missing_stills
            if burn_labels or is_slate:
                label = os.path.join(tmp, f"label{n}.txt")
                with open(label, "w", encoding="utf-8") as f:
                    slate = " · SLATE" if is_slate else ""
                    f.write(f"{shot['id']} · {shot['framing']} · {shot['transition_in']} · {dur:g}s{slate}")
                chain += (
                    f",drawtext=fontfile={sl.filter_path(font)}:textfile={sl.filter_path(label)}:expansion=none:"
                    f"fontsize={fs_label}:fontcolor=white:box=1:boxcolor=black@0.6:boxborderw=12:"
                    f"x=(w-tw)/2:y={zones['top'] + 24}"
                )
            cap = (shot.get("caption") or "").strip()
            if cap:
                capfile = os.path.join(tmp, f"caption{n}.txt")
                with open(capfile, "w", encoding="utf-8") as f:
                    f.write(textwrap.fill(cap, 26))
                chain += (
                    f",drawtext=fontfile={sl.filter_path(font)}:textfile={sl.filter_path(capfile)}:expansion=none:"
                    f"fontsize={fs_caption}:fontcolor=white:box=1:boxcolor=black@0.55:boxborderw=14:"
                    f"line_spacing=8:x=(w-tw)/2:y=h-{zones['bottom'] + 40}-th"
                )
            if safezones:
                chain += "," + zone_boxes(w, h)
            filters.append(chain + f"[v{n}]")
            vlabels.append(f"[v{n}]")
            idx += 1
        filters.append("".join(vlabels) + f"concat=n={len(vlabels)}:v=1:a=0[vout]")

        fmt = "aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo"
        alabels = []
        for k, (path, start) in enumerate(audio_items):
            cmd += sl.media_input("audio", path)
            ms = int(round(start * 1000))
            filters.append(f"[{idx}:a]{fmt},adelay=delays={ms}:all=1[a{k}]")
            alabels.append(f"[a{k}]")
            idx += 1
        if bed_full:
            cmd += sl.media_input("audio", bed_full)
            filters.append(f"[{idx}:a]{fmt},atrim=0:{total:.3f}[abed]")
            alabels.append("[abed]")
            idx += 1
        if not has_real_audio:
            cmd += sl.lavfi_input(
                f"anoisesrc=color=pink:amplitude={ROOM_TONE_AMPLITUDE}:sample_rate=48000:duration={total:.3f}")
            filters.append(f"[{idx}:a]{fmt}[aroom]")
            alabels.append("[aroom]")
            idx += 1
            for n, (_, start, _) in enumerate(timeline):
                cmd += sl.lavfi_input(CUE_BEEP)
                ms = int(round(start * 1000))
                filters.append(f"[{idx}:a]{fmt},volume=0.25,adelay=delays={ms}:all=1[beep{n}]")
                alabels.append(f"[beep{n}]")
                idx += 1
        mix = f"{''.join(alabels)}amix=inputs={len(alabels)}:normalize=0:duration=longest" if len(alabels) > 1 \
            else f"{alabels[0]}anull"
        tail = f",apad=whole_dur={total:.3f},atrim=0:{total:.3f}"
        if has_real_audio:
            tail += f",{LOUDNORM},{fmt}"
        filters.append(mix + tail + "[aout]")

        cmd += [
            "-filter_complex", ";".join(filters),
            "-map", "[vout]", "-map", "[aout]",
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p", "-r", str(fps),
            "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2",
            "-t", f"{total:.3f}", "-movflags", "+faststart", "-f", "mp4",
        ]
        with sl.atomic_output(project, out, suffix=".mp4", what="--out") as tmp_out:
            sl.run(cmd + [tmp_out])
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    return missing_stills, has_real_audio


def main():
    p = argparse.ArgumentParser(description="Build a timed still-frame animatic MP4 from shotlist.json.")
    p.add_argument("project_dir")
    p.add_argument("--out", default=None, help="Project-relative .mp4 output (default animatic/animatic-v<N>.mp4)")
    p.add_argument("--force", action="store_true", help="Overwrite --out if it exists")
    p.add_argument("--safezones", action="store_true",
                   help="Diagnostic: tint the platform UI dead zones red on the video itself (preflight's "
                        "safe-zone sheet already shows them separately)")
    p.add_argument("--burn-labels", action="store_true",
                   help="Diagnostic: burn the shot id, framing, transition and duration at the top of every shot "
                        "(slates always carry it)")
    p.add_argument("--silent-scratch", action="store_true",
                   help="No audio supplied on purpose: synthesize quiet room tone + a cue beep per shot")
    p.add_argument("--allow-slates", action="store_true", help="Render labelled slates for shots with no still")
    args = p.parse_args()
    project = args.project_dir
    try:
        sl.require_tools("ffmpeg", "ffprobe")
        shotlist = sl.load_shotlist(project)
        manifest_format = sl.load_project_json(project, sl.MANIFEST_REL).get("format")
        findings = sl.shotlist_findings(shotlist, manifest_format)
        if findings:
            raise sl.StudioError("shotlist.json fails its rules:\n  - " + "\n  - ".join(
                f"[{f['check']}] {f['message']}" + (f" -> {f['fix']}" if f["fix"] else "") for f in findings))
        out = args.out or next_version_rel(project)
        out_full = sl.confined_path(project, out, what="--out")
        if not out.lower().endswith(".mp4"):
            raise sl.StudioError(f"--out {out!r} must end in .mp4")
        if os.path.lexists(out_full) and not args.force:
            raise sl.StudioError(f"{out} exists; pass --force or choose another --out")
        slates, real_audio = build(project, shotlist, out, args.safezones, args.silent_scratch, args.allow_slates,
                                    args.burn_labels)
    except sl.StudioError as e:
        print(f"ERROR: {e}", file=sys.stderr)
        sys.exit(1)
    if slates:
        print(f"WARN: slates rendered for shots without stills: {slates}", file=sys.stderr)
    if not real_audio:
        print("WARN: audio is synthetic room tone + cue beeps (--silent-scratch); preflight it with "
              "--animatic-mode --allow-quiet-animatic", file=sys.stderr)
    print(f"ANIMATIC {out}")
    print(f"SHA256 {sl.sha256_file(out_full)}")


if __name__ == "__main__":
    main()
