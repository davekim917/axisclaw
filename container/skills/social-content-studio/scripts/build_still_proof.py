#!/usr/bin/env python3
"""
100% native-resolution macro crops and digest-bound proof contact sheet for still QC:

  build_still_proof.py <project_dir> <rel-image> --round <N> --label <slug> [--crop name=x:y:w:h]...

Extracts each requested crop at exact 1:1 native pixel resolution (zero downscaling)
alongside a labeled overview+macro proof sheet (`proof.jpg`) and a SHA-256 receipt
(`proof.json`), publishing the entire bundle atomically under
reviews/stills-r<N>/<label>-<sha8>-<spec8>/.

Python 3 stdlib + ffmpeg/ffprobe only. All paths stay confined inside <project_dir>,
and every ffmpeg/ffprobe call enforces file-protocol and image-demuxer allowlists.
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import studio_lib as sl  # noqa: E402

BUNDLE_OWNER = "still_proof"
LABEL_RE = sl.PROOF_LABEL_RE
CROP_NAME_RE = sl.PROOF_CROP_NAME_RE
CROP_SPEC_RE = re.compile(r"^([a-z0-9][a-z0-9_-]{0,31})=(\d+):(\d+):(\d+):(\d+)$")
MIN_CROP_PX = sl.MIN_IMAGE_DIM_PX
MAX_CROPS = 6
TILE_W = 640
TILE_H = 480
HEADER_H = 36


def crop_spec_digest(crops):
    """Canonical SHA-256 of resolved [(name, x, y, w, h)] for bundle naming; duplicate paths are refused."""
    doc = json.dumps([[name, x, y, w, h] for name, x, y, w, h in crops], separators=(",", ":"))
    return hashlib.sha256(doc.encode("utf-8")).hexdigest()


def parse_crops(raw_specs, width, height):
    """Return validated [(name, x, y, w, h)] within [0..width, 0..height]."""
    if not raw_specs:
        cw = max(MIN_CROP_PX, min(width, int(round(width * 0.60))))
        x0 = max(0, (width - cw) // 2)
        up_h = max(MIN_CROP_PX, min(height, int(round(height * 0.34))))
        up_y = max(0, min(int(round(height * 0.16)), height - up_h))
        lo_h = max(MIN_CROP_PX, min(height, int(round(height * 0.34))))
        lo_y = max(0, min(int(round(height * 0.54)), height - lo_h))
        return [("upper", x0, up_y, cw, up_h), ("lower", x0, lo_y, cw, lo_h)]

    if len(raw_specs) > MAX_CROPS:
        raise sl.StudioError(f"at most {MAX_CROPS} --crop specs allowed (got {len(raw_specs)})")
    seen = set()
    crops = []
    for spec in raw_specs:
        m = CROP_SPEC_RE.fullmatch(spec)
        if not m:
            raise sl.StudioError(
                f"invalid --crop {spec!r}; expected name=x:y:w:h with lowercase name matching {CROP_NAME_RE.pattern}"
            )
        name = m.group(1)
        x, y, w, h = (int(m.group(i)) for i in range(2, 6))
        if name in seen:
            raise sl.StudioError(f"duplicate --crop name {name!r}")
        seen.add(name)
        if w < MIN_CROP_PX or h < MIN_CROP_PX:
            raise sl.StudioError(f"--crop {name!r} ({w}x{h}) must be at least {MIN_CROP_PX}x{MIN_CROP_PX} pixels")
        if x + w > width or y + h > height:
            raise sl.StudioError(
                f"--crop {name!r} ({x}:{y}:{w}:{h}) exceeds image bounds {width}x{height}"
            )
        crops.append((name, x, y, w, h))
    return crops


def probe_image_size(snap_path):
    return sl.probe_image_size(snap_path, min_dim=MIN_CROP_PX)


def build_proof_sheet(snap_dir, snap_path, staged_crops, out_path, label, sha):
    stamp = sha[:sl.DIGEST_PREFIX_LEN]
    font = os.path.join(snap_dir, "font.ttf")
    shutil.copyfile(sl.find_font(), font)
    font_opt = sl.filter_path(font)
    cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y"]
    tiles = [("full", snap_path)] + [(name + " 100%", path) for name, path in staged_crops]
    graph = []
    labels = []
    body_h = TILE_H - HEADER_H
    for i, (title, path) in enumerate(tiles):
        cmd += sl.media_input("image", path)
        caption = f"{label} - {title}" if i > 0 else f"{label} - full ({stamp})"
        safe_cap = caption.replace(":", " ").replace("'", "")
        graph.append(
            f"[{i}:v:0]scale={TILE_W}:{body_h}:force_original_aspect_ratio=decrease,"
            f"pad={TILE_W}:{body_h}:(ow-iw)/2:(oh-ih)/2:color=0x141618,"
            f"pad={TILE_W}:{TILE_H}:0:{HEADER_H}:color=0x1e2226,"
            f"drawtext=fontfile={font_opt}:text='{safe_cap}':expansion=none:"
            f"fontsize=20:fontcolor=white:x=12:y=8,"
            f"pad={TILE_W + 8}:{TILE_H + 8}:4:4:color=0x0c0e10[t{i}]"
        )
        labels.append(f"[t{i}]")
    graph.append("".join(labels) + f"hstack=inputs={len(tiles)}[sheet]")
    cmd += ["-filter_complex", ";".join(graph), "-map", "[sheet]", "-frames:v", "1", "-q:v", "2",
            "-f", "image2", "-c:v", "mjpeg", "-update", "1"]
    sl.run(cmd + [out_path])


def build_still_proof(project, image_rel, rnd, label, raw_crops):
    if rnd < 1:
        raise sl.StudioError("--round must be >= 1")
    if not LABEL_RE.fullmatch(label):
        raise sl.StudioError(f"--label {label!r} must match {LABEL_RE.pattern}")
    sl.require_tools("ffmpeg", "ffprobe")
    sl.require_existing_dir(project, sl.REVIEWS_REL, what="reviews/")

    snap_dir = tempfile.mkdtemp(prefix="studio-stillproof-")
    try:
        snap, sha = sl.snapshot_media(project, image_rel, "image", snap_dir)
        width, height = probe_image_size(snap)
        crops = parse_crops(raw_crops, width, height)
        stamp = sha[:sl.DIGEST_PREFIX_LEN]
        spec_sha = crop_spec_digest(crops)
        spec_stamp = spec_sha[:sl.DIGEST_PREFIX_LEN]
        bundle_rel = f"{sl.REVIEWS_REL}/stills-r{rnd}/{label}-{stamp}-{spec_stamp}"
        sheet_rel = f"{bundle_rel}/proof.jpg"
        receipt_rel = f"{bundle_rel}/proof.json"

        sl.check_bundle_target(project, bundle_rel, what="still proof bundle")

        staged_crops = []
        staged_meta = []
        for name, x, y, w, h in crops:
            stage_path = os.path.join(snap_dir, f"crop-{name}.jpg")
            cmd = [
                "ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
                *sl.media_input("image", snap),
                # exact=1 prevents chroma-subsampled JPEGs (e.g. yuvj420p) from silently rounding odd coords/dims.
                "-vf", f"crop={w}:{h}:{x}:{y}:exact=1",
                "-frames:v", "1", "-q:v", "2", "-f", "image2", "-c:v", "mjpeg", "-update", "1",
            ]
            sl.run(cmd + [stage_path])
            member = f"{name}-100.jpg"
            staged_crops.append((name, stage_path))
            staged_meta.append((name, x, y, w, h, stage_path, member, f"{bundle_rel}/{member}",
                                sl.sha256_file(stage_path)))

        stage_sheet = os.path.join(snap_dir, "proof-sheet.jpg")
        build_proof_sheet(snap_dir, snap, staged_crops, stage_sheet, label, sha)
        sheet_sha = sl.sha256_file(stage_sheet)

        crop_entries = [
            {"name": name, "x": x, "y": y, "w": w, "h": h, "path": crop_rel, "sha256": crop_sha}
            for name, x, y, w, h, _, _, crop_rel, crop_sha in staged_meta
        ]
        receipt = {
            "schema_version": sl.SCHEMA_VERSION,
            "round": rnd,
            "label": label,
            "bundle_dir": bundle_rel,
            "crop_spec_sha256": spec_sha,
            "image_path": image_rel,
            "image_sha256": sha,
            "width": width,
            "height": height,
            "crops": crop_entries,
            "proof_sheet": sheet_rel,
            "proof_sheet_sha256": sheet_sha,
        }
        receipt_bytes = (json.dumps(receipt, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
        receipt_sha = hashlib.sha256(receipt_bytes).hexdigest()
        with sl.atomic_bundle(project, bundle_rel, owner=BUNDLE_OWNER, what="still proof bundle") as bundle:
            for _, _, _, _, _, stage_path, member, _, _ in staged_meta:
                bundle.copy_from(stage_path, member)
            bundle.copy_from(stage_sheet, "proof.jpg")
            bundle.write_bytes("proof.json", receipt_bytes)
        return receipt, receipt_rel, receipt_sha
    finally:
        shutil.rmtree(snap_dir, ignore_errors=True)


def main():
    p = argparse.ArgumentParser(description="Extract 100% native macro crops and a digest-bound proof sheet for a still.")
    p.add_argument("project_dir")
    p.add_argument("image", help="Project-relative still path, e.g. stills/hero-01.jpg")
    p.add_argument("--round", type=int, required=True, help="Review round (>= 1)")
    p.add_argument("--label", required=True, help="Short slug for this still, e.g. hero-upright")
    p.add_argument("--crop", action="append", default=[], metavar="NAME=X:Y:W:H",
                   help="Repeatable 1:1 native pixel crop (default: centered upper + lower regions)")
    args = p.parse_args()
    try:
        receipt, receipt_rel, receipt_sha = build_still_proof(
            args.project_dir, args.image, args.round, args.label, args.crop
        )
    except sl.StudioError as e:
        print(f"ERROR: {e}", file=sys.stderr)
        sys.exit(1)
    for c in receipt["crops"]:
        print(f"CROP {c['name']} {c['path']} ({c['w']}x{c['h']})")
    print(f"SHEET {receipt['proof_sheet']}")
    print(f"RECEIPT {receipt_rel}")
    print(f"RECEIPT_SHA256 {receipt_sha}")
    print(f"SHA256 {receipt['image_sha256']}")


if __name__ == "__main__":
    main()
