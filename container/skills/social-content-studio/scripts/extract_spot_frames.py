#!/usr/bin/env python3
"""
Gate 4 spot frames, for the blind critic's second pass:

  extract_spot_frames.py <project_dir> <rel-video> --round <N> --at <seconds> --duration <seconds> --label <slug> [--fps 5]

Writes reviews/spot-r<N>/<label>-001.png ... from <duration> seconds of the
video starting at <at>. The video must be a project-relative MP4/MOV inside the
project; it is opened only through the file protocol and the MP4/MOV demuxer.
ffmpeg runs from an argument list (no shell) and renders into a fresh private
directory, so no existing file or symlink is ever written through.
"""
import argparse
import os
import re
import shutil
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import studio_lib as sl  # noqa: E402

LABEL_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,40}$")
MIN_DURATION_S, MAX_DURATION_S = 0.2, 5.0
MAX_SOURCE_CADENCE_DURATION_S = 1.0
MAX_SOURCE_CADENCE_FRAMES = 60
MIN_FPS, MAX_FPS = 1, 10


def validate(args):
    if not LABEL_RE.fullmatch(args.label):
        raise sl.StudioError(f"--label {args.label!r} must match {LABEL_RE.pattern} (lowercase letters, digits, '-' and '_')")
    if args.round < 1:
        raise sl.StudioError("--round must be >= 1")
    if not (args.at >= 0):
        raise sl.StudioError("--at must be >= 0 seconds")
    if args.expected_sha256 is not None and not sl.SHA256_RE.fullmatch(args.expected_sha256):
        raise sl.StudioError("--expected-sha256 must be a 64-character lowercase hex SHA-256")
    if args.snapshot_dir is not None and (not sl._nonempty_str(args.snapshot_dir) or not os.path.isabs(args.snapshot_dir)):
        raise sl.StudioError("--snapshot-dir must be an absolute directory path")
    if args.source_cadence:
        if args.fps is not None:
            raise sl.StudioError("--source-cadence cannot be combined with --fps")
        if not (MIN_DURATION_S <= args.duration <= MAX_SOURCE_CADENCE_DURATION_S):
            raise sl.StudioError(
                f"--duration with --source-cadence must be {MIN_DURATION_S}..{MAX_SOURCE_CADENCE_DURATION_S} seconds"
            )
    else:
        fps = 5 if args.fps is None else args.fps
        if not (MIN_DURATION_S <= args.duration <= MAX_DURATION_S):
            raise sl.StudioError(f"--duration must be {MIN_DURATION_S}..{MAX_DURATION_S} seconds")
        if not (MIN_FPS <= fps <= MAX_FPS):
            raise sl.StudioError(f"--fps must be {MIN_FPS}..{MAX_FPS}")


def extract(project, video_rel, rnd, at, duration, label, fps, source_cadence=False,
            expected_sha256=None, snapshot_dir=None):
    sl.require_tools("ffmpeg", "ffprobe")
    sl.require_existing_dir(project, sl.REVIEWS_REL, what="reviews/")
    work = tempfile.mkdtemp(prefix="studio-spot-")
    try:
        source_root = snapshot_dir if snapshot_dir is not None else project
        video, actual_sha = sl.snapshot_media(source_root, video_rel, "video", work)
        if expected_sha256 is not None and actual_sha != expected_sha256:
            raise sl.StudioError(
                f"{video_rel} hashes to {actual_sha[:8]}, expected {expected_sha256[:8]}; "
                "refusing to extract spot frames from modified video bytes"
            )
        length = float(sl.ffprobe(video).get("format", {}).get("duration", 0) or 0)
        if at >= length:
            raise sl.StudioError(f"--at {at}s is past the end of the video ({length:.2f}s)")
        spot_rel = f"{sl.REVIEWS_REL}/spot-r{rnd}"
        frames_dir = os.path.join(work, "frames")
        os.mkdir(frames_dir, 0o700)
        cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-ss", f"{at:.3f}",
               *sl.media_input("video", video), "-t", f"{duration:.3f}"]
        if source_cadence:
            cmd += ["-fps_mode", "passthrough", "-frames:v", str(MAX_SOURCE_CADENCE_FRAMES)]
        else:
            cmd += ["-vf", f"fps={fps}"]
        cmd += ["-start_number", "1", "-f", "image2", os.path.join(frames_dir, "%03d.png")]
        sl.run(cmd)
        frames = sorted(f for f in os.listdir(frames_dir) if f.endswith(".png"))
        if not frames:
            raise sl.StudioError(f"no frames extracted at {at}s; pick a time inside the video")
        pairs = [(os.path.join(frames_dir, name), f"{label}-{name}") for name in frames]
        return sl.publish_unique_prefix_files(project, spot_rel, f"{label}-", pairs, what="spot frame")
    finally:
        shutil.rmtree(work, ignore_errors=True)


def main():
    p = argparse.ArgumentParser(description="Extract Gate 4 spot frames from a project video.")
    p.add_argument("project_dir")
    p.add_argument("video", help="Project-relative path of the cut, e.g. out/<slug>-v1.mp4")
    p.add_argument("--round", type=int, required=True)
    p.add_argument("--at", type=float, required=True, help="Start time in seconds")
    p.add_argument("--duration", type=float, required=True, help=f"{MIN_DURATION_S}..{MAX_DURATION_S} seconds")
    p.add_argument("--label", required=True, help="Short slug for the moment, e.g. hero-pour")
    p.add_argument("--fps", type=int, default=None, help=f"{MIN_FPS}..{MAX_FPS} (default 5)")
    p.add_argument("--source-cadence", action="store_true",
                   help=f"Extract every native source frame without resampling (duration <= {MAX_SOURCE_CADENCE_DURATION_S}s, cap {MAX_SOURCE_CADENCE_FRAMES} frames)")
    p.add_argument("--expected-sha256", default=None,
                   help="Require snapshotted video bytes to match this exact SHA-256 before extracting")
    p.add_argument("--snapshot-dir", default=None,
                   help="Read <video> from a verified read-only handoff snapshot directory instead of the live project")
    args = p.parse_args()
    try:
        validate(args)
        fps = 5 if args.fps is None else args.fps
        written = extract(args.project_dir, args.video, args.round, args.at, args.duration,
                          args.label, fps, source_cadence=args.source_cadence,
                          expected_sha256=args.expected_sha256, snapshot_dir=args.snapshot_dir)
    except sl.StudioError as e:
        print(f"ERROR: {e}", file=sys.stderr)
        sys.exit(1)
    for rel in written:
        print(f"FRAME {rel}")


if __name__ == "__main__":
    main()
