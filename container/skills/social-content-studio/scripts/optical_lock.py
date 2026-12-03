#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = [
#   "numpy>=1.26,<3",
#   "opencv-python-headless>=4.10,<5",
#   "pillow>=10.0,<13",
#   "scipy>=1.13,<2",
# ]
# ///
"""
Deterministic Optical Lock & Mechanical Stills Preflight for Social Content Studio.

Run inside a container or host with uv (PEP 723 self-contained dependencies):
  uv run <skill-dir>/scripts/optical_lock.py <project_dir>
      --target stills/raw/01_hero.jpg --ref refs/product_cutout.png
      --out stills/locked/01_hero_locked.jpg
      [--mode auto|full|surgical]
      [--ref-box x0,y0,x1,y1]
      [--label-box x0,y0,x1,y1]...
      [--patch-box x0,y0,x1,y1]...
      [--target-roi x0,y0,x1,y1]
      [--stats-out reviews/optical/01.json]
      [--preflight-only]

Core policy helpers use Python 3 stdlib only so unit tests run under `python3 -I`.
"""
import argparse
import json
import math
import os
import shutil
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import studio_lib as sl  # noqa: E402

MODES = ("auto", "full", "surgical")
LOW_RES_RATIO_THRESHOLD = 0.70
MAX_HIGHLIGHT_CLIP_PCT = 2.0
MAX_CUTOUT_HOLES_PCT = 25.0
MAX_LOCK_REGION_HOLES_PCT = 10.0
DEFAULT_MIN_INLIERS = 24
DEFAULT_MAX_REF_RMSE_PX = 1.25
DEFAULT_MAX_TARGET_RMSE_PX = 3.0
MAX_SEAM_CHROMA_SPIKE_PX = 20
DEFAULT_FEATHER_PX = 24
DEFAULT_GRAIN_AMP = 0.035
MIN_EFFECTIVE_MASK_PX = 64
TPS_GRID_STRIDE = 8
TPS_SMOOTHING = 0.002
OUTPUT_ROOTS = ("stills",)
INPUT_ROOTS = ("refs", "stills")
RESERVED_STATS_NAMES = frozenset({"proof.json", sl.BUNDLE_META_NAME, sl.MANIFEST_REL, sl.SHOTLIST_REL})


def parse_box_spec(raw, *, flag="--box"):
    """Parse normalized x0,y0,x1,y1 box with 0 <= x0 < x1 <= 1 and 0 <= y0 < y1 <= 1."""
    if not isinstance(raw, str):
        raise sl.StudioError(f"{flag} must be a string 'x0,y0,x1,y1'")
    parts = [p.strip() for p in raw.split(",")]
    if len(parts) != 4:
        raise sl.StudioError(f"{flag} {raw!r} must have 4 comma-separated floats: x0,y0,x1,y1")
    try:
        vals = tuple(float(p) for p in parts)
    except ValueError:
        raise sl.StudioError(f"{flag} {raw!r} contains non-numeric coordinates")
    if not all(math.isfinite(v) for v in vals):
        raise sl.StudioError(f"{flag} {raw!r} coordinates must be finite numbers")
    x0, y0, x1, y1 = vals
    if not (0.0 <= x0 < x1 <= 1.0 and 0.0 <= y0 < y1 <= 1.0):
        raise sl.StudioError(f"{flag} {raw!r} must satisfy 0 <= x0 < x1 <= 1 and 0 <= y0 < y1 <= 1")
    return (x0, y0, x1, y1)


def validate_stats_out_rel(stats_out_rel):
    parts = sl.check_still_output_namespace(stats_out_rel, what="--stats-out")
    if not stats_out_rel.lower().endswith(".json"):
        raise sl.StudioError(f"--stats-out {stats_out_rel!r} must end in .json")
    leaf = parts[-1]
    if leaf in RESERVED_STATS_NAMES or leaf.startswith(("preflight-", "review-r", "still-review-r")):
        raise sl.StudioError(f"--stats-out {stats_out_rel!r} uses a reserved review/gate filename")
    valid_review_dir = len(parts) >= 3 and parts[0] == sl.REVIEWS_REL and parts[1] == "optical"
    valid_stills_dir = parts[0] == "stills"
    if not (valid_review_dir or valid_stills_dir):
        raise sl.StudioError(
            f"--stats-out {stats_out_rel!r} must live under reviews/optical/ or stills/"
        )
    return stats_out_rel


def _json_metric(val, digits=4):
    if val is None or not sl._is_num(val):
        return None
    return round(float(val), digits)


def select_lock_mode(requested_mode, ref_label_w, target_label_w, patch_boxes):
    """Decide 'full' vs 'surgical' lock mode from ref-to-target label resolution ratio."""
    if requested_mode not in MODES:
        raise sl.StudioError(f"--mode must be one of {MODES}, got {requested_mode!r}")
    if not (sl._is_num(ref_label_w) and ref_label_w > 0 and sl._is_num(target_label_w) and target_label_w > 0):
        raise sl.StudioError("ref_label_w and target_label_w must be positive numbers")
    ratio = float(ref_label_w) / float(target_label_w)
    warnings = []
    if requested_mode == "surgical":
        if not patch_boxes:
            raise sl.StudioError("--mode surgical requires at least one --patch-box x0,y0,x1,y1")
        return "surgical", ratio, warnings
    if requested_mode == "full":
        if ratio < LOW_RES_RATIO_THRESHOLD:
            warnings.append(
                f"low-res ref ({ratio:.2f}x < {LOW_RES_RATIO_THRESHOLD:.2f}x) forced into full mode; "
                "inspect 100% macro crops for paper-texture softness or switch to --mode auto with --patch-box"
            )
        return "full", ratio, warnings
    if ratio < LOW_RES_RATIO_THRESHOLD:
        if patch_boxes:
            return "surgical", ratio, warnings
        warnings.append(
            f"low-res ref ({ratio:.2f}x < {LOW_RES_RATIO_THRESHOLD:.2f}x) with no --patch-box; "
            "falling back to full mode with gentle grain preservation"
        )
    return "full", ratio, warnings


def evaluate_preflight_metrics(
    *,
    highlight_clip_pct,
    cutout_overall_holes_pct=None,
    cutout_lock_holes_pct=None,
    has_label_boxes=False,
    inliers=None,
    active_inliers=None,
    min_box_inliers=None,
    tps_rmse_px=None,
    tps_rmse_target_px=None,
    seam_chroma_spike_px=None,
    min_inliers=DEFAULT_MIN_INLIERS,
    max_rmse_px=DEFAULT_MAX_REF_RMSE_PX,
    max_target_rmse_px=DEFAULT_MAX_TARGET_RMSE_PX,
    partial=False,
):
    """Evaluate mechanical preflight measurements; return (status, checks, failures, warnings)."""
    checks = []
    failures = []
    warnings = []

    def _add(check_id, ok, detail, *, warn_only=False):
        status = "pass" if ok else ("warn" if warn_only else "fail")
        checks.append({"id": check_id, "status": status, "detail": detail})
        if not ok:
            if warn_only:
                warnings.append(f"{check_id}: {detail}")
            else:
                failures.append(f"{check_id}: {detail}")

    if not sl._is_num(highlight_clip_pct) or highlight_clip_pct < 0:
        raise sl.StudioError(f"invalid highlight_clip_pct {highlight_clip_pct!r}")
    _add(
        "still.highlight_headroom",
        highlight_clip_pct < MAX_HIGHLIGHT_CLIP_PCT,
        f"clipped highlight pixels {highlight_clip_pct:.2f}% (limit < {MAX_HIGHLIGHT_CLIP_PCT:.1f}%)",
    )

    if cutout_overall_holes_pct is not None:
        if has_label_boxes and cutout_lock_holes_pct is not None:
            _add(
                "still.cutout_lock_alpha",
                cutout_lock_holes_pct < MAX_LOCK_REGION_HOLES_PCT,
                f"active lock-region alpha holes {cutout_lock_holes_pct:.2f}% (limit < {MAX_LOCK_REGION_HOLES_PCT:.1f}%)",
            )
            if cutout_overall_holes_pct >= MAX_CUTOUT_HOLES_PCT:
                _add(
                    "still.cutout_glass_alpha",
                    False,
                    f"overall cutout interior alpha holes {cutout_overall_holes_pct:.2f}% "
                    f"(>= {MAX_CUTOUT_HOLES_PCT:.1f}%; label lock ok, but glass cutout needs solid-silhouette fix)",
                    warn_only=True,
                )
        else:
            _add(
                "still.cutout_alpha_holes",
                cutout_overall_holes_pct < MAX_CUTOUT_HOLES_PCT,
                f"cutout interior alpha holes {cutout_overall_holes_pct:.2f}% (limit < {MAX_CUTOUT_HOLES_PCT:.1f}%)",
            )

    if inliers is not None:
        _add(
            "still.geometry_inliers",
            int(inliers) >= int(min_inliers),
            f"RANSAC inliers {int(inliers)} (minimum {int(min_inliers)}; below threshold indicates geometry mismatch — route to 3D twin)",
        )

    if active_inliers is not None:
        min_active = min(10, max(4, int(min_inliers) // 2))
        _add(
            "still.geometry_active_inliers",
            int(active_inliers) >= min_active,
            f"active lock-region inliers {int(active_inliers)} (minimum {min_active})",
        )

    if min_box_inliers is not None:
        min_per_box = 4
        _add(
            "still.geometry_box_inliers",
            int(min_box_inliers) >= min_per_box,
            f"weakest active box inliers {int(min_box_inliers)} (minimum {min_per_box} per active region)",
        )

    if tps_rmse_px is not None:
        ok_rmse = sl._is_num(tps_rmse_px) and float(tps_rmse_px) <= float(max_rmse_px)
        ref_str = f"{float(tps_rmse_px):.3f} ref px" if sl._is_num(tps_rmse_px) else "unverified (incomplete fold or zero held-out box samples)"
        _add(
            "still.geometry_tps_ref_rmse",
            ok_rmse,
            f"held-out TPS CV RMSE {ref_str} (limit <= {float(max_rmse_px):.2f} ref px)",
        )
        if ok_rmse and float(tps_rmse_px) > 0.5:
            warnings.append(
                f"still.geometry_tps_ref_rmse: {float(tps_rmse_px):.3f} ref px (> 0.50 ref px ideal); inspect 100% macro crops"
            )

    if tps_rmse_target_px is not None:
        ok_tgt = sl._is_num(tps_rmse_target_px) and float(tps_rmse_target_px) <= float(max_target_rmse_px)
        tgt_str = f"{float(tps_rmse_target_px):.3f} target px" if sl._is_num(tps_rmse_target_px) else "unverified (incomplete fold or zero held-out box samples)"
        _add(
            "still.geometry_tps_target_rmse",
            ok_tgt,
            f"held-out TPS CV RMSE {tgt_str} (limit <= {float(max_target_rmse_px):.2f} target px)",
        )

    if seam_chroma_spike_px is not None:
        _add(
            "still.seam_chroma_spike",
            int(seam_chroma_spike_px) < MAX_SEAM_CHROMA_SPIKE_PX,
            f"seam chroma spike pixels {int(seam_chroma_spike_px)} (limit < {MAX_SEAM_CHROMA_SPIKE_PX})",
        )

    if failures:
        status = "FAIL"
    elif partial:
        status = "PASS_PREFLIGHT_ONLY"
    else:
        status = "PASS"
    return status, checks, failures, warnings


def _require_imaging_deps():
    missing = []
    mods = {}
    for name, pkg in (
        ("numpy", "numpy"),
        ("cv2", "opencv-python-headless"),
        ("PIL.Image", "pillow"),
        ("PIL.ImageOps", "pillow"),
        ("scipy.interpolate", "scipy"),
    ):
        try:
            mods[name] = __import__(name, fromlist=["*"])
        except ImportError:
            missing.append(pkg)
    if missing:
        pkgs = ", ".join(sorted(set(missing)))
        raise sl.StudioError(
            f"missing imaging dependencies ({pkgs}); invoke with: uv run {os.path.abspath(__file__)} ..."
        )
    return mods["numpy"], mods["cv2"], mods["PIL.Image"], mods["PIL.ImageOps"], mods["scipy.interpolate"]


def _load_image_rgba(path, np, Image, ImageOps):
    with Image.open(path) as im:
        im = ImageOps.exif_transpose(im)
        has_alpha = ("A" in im.getbands()) or ("transparency" in im.info)
        rgba = np.asarray(im.convert("RGBA"), dtype=np.uint8)
    return rgba[:, :, :3].copy(), (rgba[:, :, 3].copy() if has_alpha else None)


def _srgb_to_linear(arr, np):
    x = np.clip(arr.astype(np.float32) / 255.0, 0.0, 1.0)
    return np.where(x <= 0.04045, x / 12.92, np.power((x + 0.055) / 1.055, 2.4))


def _linear_to_srgb_u8(arr, np):
    x = np.clip(arr, 0.0, 1.0)
    srgb = np.where(x <= 0.0031308, x * 12.92, 1.055 * np.power(x, 1.0 / 2.4) - 0.055)
    return np.clip(np.round(srgb * 255.0), 0, 255).astype(np.uint8)


def _measure_cutout_holes(alpha, lock_mask, np, cv2):
    """Measure missing interior alpha holes inside the foreground silhouette hull."""
    fg = (alpha >= 128).astype(np.uint8)
    contours, _ = cv2.findContours(fg, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    if not contours:
        return 100.0, (100.0 if lock_mask is not None else None)
    largest = max(contours, key=cv2.contourArea)
    hull_mask = np.zeros_like(fg)
    cv2.drawContours(hull_mask, [largest], -1, 1, thickness=cv2.FILLED)
    interior_total = int(hull_mask.sum())
    if interior_total == 0:
        return 100.0, (100.0 if lock_mask is not None else None)
    holes = (hull_mask == 1) & (fg == 0)
    overall_pct = 100.0 * float(holes.sum()) / float(interior_total)
    lock_pct = None
    if lock_mask is not None:
        lock_in = (lock_mask > 0.5) & (hull_mask == 1)
        ltot = int(lock_in.sum())
        lock_pct = 100.0 if ltot == 0 else (100.0 * float((lock_in & (fg == 0)).sum()) / float(ltot))
    return overall_pct, lock_pct


def _measure_highlight_clip_pct(rgb, mask, np):
    max_ch = rgb.max(axis=2)
    if mask is not None:
        sel = mask > 0.1
        if int(sel.sum()) == 0:
            raise sl.StudioError("highlight headroom check received an empty mask")
        region = max_ch[sel]
    else:
        region = max_ch.reshape(-1)
    return 100.0 * float((region >= 252).sum()) / float(max(1, region.size))


def _box_to_px(box, w, h):
    x0, y0, x1, y1 = box
    px0 = max(0, min(w - 1, int(round(x0 * w))))
    py0 = max(0, min(h - 1, int(round(y0 * h))))
    px1 = max(px0 + 1, min(w, int(round(x1 * w))))
    py1 = max(py0 + 1, min(h, int(round(y1 * h))))
    return px0, py0, px1, py1


def _default_ref_box(ref_w, ref_h, ref_alpha, np):
    if ref_alpha is None:
        return (0.0, 0.0, 1.0, 1.0)
    ys, xs = np.where(ref_alpha >= 128)
    if xs.size == 0:
        return (0.0, 0.0, 1.0, 1.0)
    return (
        float(xs.min()) / ref_w,
        float(ys.min()) / ref_h,
        float(xs.max() + 1) / ref_w,
        float(ys.max() + 1) / ref_h,
    )


def _box_inlier_mask(in_src, box, ref_w, ref_h, np):
    bx0, by0, bx1, by1 = _box_to_px(box, ref_w, ref_h)
    return (
        (in_src[:, 0] >= float(bx0)) & (in_src[:, 0] < float(bx1))
        & (in_src[:, 1] >= float(by0)) & (in_src[:, 1] < float(by1))
    )


def _count_active_inliers(in_src, active_boxes, ref_w, ref_h, np):
    if len(in_src) == 0 or not active_boxes:
        return 0, 0
    union_hit = np.zeros(len(in_src), dtype=bool)
    per_box = []
    for box in active_boxes:
        m = _box_inlier_mask(in_src, box, ref_w, ref_h, np)
        union_hit |= m
        per_box.append(int(m.sum()))
    return int(union_hit.sum()), min(per_box)


def _project_ref_bbox(H, ref_box_px, tgt_w, tgt_h, np, cv2):
    rx0, ry0, rx1, ry1 = ref_box_px
    corners = np.float32([[[rx0, ry0]], [[rx1, ry0]], [[rx1, ry1]], [[rx0, ry1]]])
    proj = cv2.perspectiveTransform(corners, H).reshape(-1, 2)
    pad = 48
    tx0 = max(0, int(math.floor(proj[:, 0].min())) - pad)
    ty0 = max(0, int(math.floor(proj[:, 1].min())) - pad)
    tx1 = min(tgt_w, int(math.ceil(proj[:, 0].max())) + pad)
    ty1 = min(tgt_h, int(math.ceil(proj[:, 1].max())) + pad)
    if tx1 <= tx0 + 4 or ty1 <= ty0 + 4:
        return None
    return (tx0, ty0, tx1, ty1)


def _build_resized_maps(H_inv, center, scale, rbf, tx0, ty0, bw, bh, np, cv2):
    # OpenCV INTER_CUBIC (a=-0.75) introduces periodic sawtooth error on linear ramps;
    # evaluate H_inv analytically per pixel and bilinearly upsample only the smooth TPS residual.
    gw = max(4, bw // TPS_GRID_STRIDE + 1)
    gh = max(4, bh // TPS_GRID_STRIDE + 1)
    gx = tx0 + (np.arange(gw, dtype=np.float64) + 0.5) * (bw / float(gw)) - 0.5
    gy = ty0 + (np.arange(gh, dtype=np.float64) + 0.5) * (bh / float(gh)) - 0.5
    grid_x, grid_y = np.meshgrid(gx, gy)
    query = np.column_stack([grid_x.ravel(), grid_y.ravel()])
    residual_coarse = rbf((query - center) / scale).reshape(gh, gw, 2).astype(np.float32)
    res_x = cv2.resize(residual_coarse[:, :, 0], (bw, bh), interpolation=cv2.INTER_LINEAR)
    res_y = cv2.resize(residual_coarse[:, :, 1], (bw, bh), interpolation=cv2.INTER_LINEAR)

    xs = (tx0 + np.arange(bw, dtype=np.float64))[None, :]
    ys = (ty0 + np.arange(bh, dtype=np.float64))[:, None]
    denom = H_inv[2, 0] * xs + H_inv[2, 1] * ys + H_inv[2, 2]
    if not np.all(np.isfinite(denom)) or np.any(np.abs(denom) <= 1e-9):
        raise sl.StudioError("degenerate homography denominator inside projected target box")
    base_x = (H_inv[0, 0] * xs + H_inv[0, 1] * ys + H_inv[0, 2]) / denom
    base_y = (H_inv[1, 0] * xs + H_inv[1, 1] * ys + H_inv[1, 2]) / denom
    map_x = (base_x + res_x).astype(np.float32)
    map_y = (base_y + res_y).astype(np.float32)
    return map_x, map_y


def _sample_resized_maps(map_x, map_y, pts_dst, tx0, ty0, np, cv2):
    lx = (pts_dst[:, 0] - tx0).astype(np.float32).reshape(-1, 1)
    ly = (pts_dst[:, 1] - ty0).astype(np.float32).reshape(-1, 1)
    bh, bw = map_x.shape[:2]
    in_bounds = (
        (lx[:, 0] >= 0.0) & (lx[:, 0] <= float(bw - 1))
        & (ly[:, 0] >= 0.0) & (ly[:, 0] <= float(bh - 1))
    )
    sx = cv2.remap(map_x, lx, ly, interpolation=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE).ravel()
    sy = cv2.remap(map_y, lx, ly, interpolation=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE).ravel()
    return np.column_stack([sx.astype(np.float64), sy.astype(np.float64)]), in_bounds


def _match_sift_ransac(ref_rgb, ref_mask_u8, tgt_rgb, tgt_roi_px, np, cv2):
    rx0, ry0, rx1, ry1 = tgt_roi_px
    ref_gray = cv2.cvtColor(ref_rgb, cv2.COLOR_RGB2GRAY)
    tgt_crop = cv2.cvtColor(tgt_rgb[ry0:ry1, rx0:rx1], cv2.COLOR_RGB2GRAY)

    sift = cv2.SIFT_create(nfeatures=6000, contrastThreshold=0.025)
    kp_ref, des_ref = sift.detectAndCompute(ref_gray, ref_mask_u8)
    kp_tgt, des_tgt = sift.detectAndCompute(tgt_crop, None)
    if des_ref is None or des_tgt is None or len(kp_ref) < 8 or len(kp_tgt) < 8:
        return None, np.zeros((0, 2), dtype=np.float64), np.zeros((0, 2), dtype=np.float64), 0

    matcher = cv2.BFMatcher(cv2.NORM_L2)
    knn = matcher.knnMatch(des_ref, des_tgt, k=2)
    good = [m for pair in knn if len(pair) == 2 for m, n in [pair] if m.distance < 0.75 * n.distance]
    if len(good) < 8:
        return None, np.zeros((0, 2), dtype=np.float64), np.zeros((0, 2), dtype=np.float64), 0

    src_pts = np.float64([kp_ref[m.queryIdx].pt for m in good])
    dst_pts = np.float64([[kp_tgt[m.trainIdx].pt[0] + rx0, kp_tgt[m.trainIdx].pt[1] + ry0] for m in good])
    H, inlier_mask = cv2.findHomography(src_pts, dst_pts, cv2.RANSAC, 5.0, maxIters=5000, confidence=0.995)
    if H is None or inlier_mask is None:
        return None, np.zeros((0, 2), dtype=np.float64), np.zeros((0, 2), dtype=np.float64), 0

    mask_bool = inlier_mask.ravel().astype(bool)
    in_src = src_pts[mask_bool]
    in_dst = dst_pts[mask_bool]
    # Deduplicate near-identical target keypoints so RBF system stays well-conditioned.
    if len(in_dst) > 1:
        keys = np.round(in_dst * 2.0).astype(np.int64)
        _, uniq_idx = np.unique(keys, axis=0, return_index=True)
        uniq_idx = np.sort(uniq_idx)
        in_src = in_src[uniq_idx]
        in_dst = in_dst[uniq_idx]
    return H, in_src, in_dst, int(len(in_src))


def _select_tps_control_indices(in_src, active_boxes, ref_w, ref_h, np, max_pts=400):
    n = len(in_src)
    if n <= max_pts:
        return np.arange(n, dtype=np.int64)
    chosen = set()
    if active_boxes:
        quota = max(4, max_pts // (2 * len(active_boxes)))
        for box in active_boxes:
            b_idx = np.flatnonzero(_box_inlier_mask(in_src, box, ref_w, ref_h, np))
            if len(b_idx) == 0:
                continue
            if len(b_idx) <= quota:
                chosen.update(int(i) for i in b_idx)
            else:
                pick = np.linspace(0, len(b_idx) - 1, quota, dtype=np.int64)
                chosen.update(int(b_idx[p]) for p in pick)
    if len(chosen) > max_pts:
        arr = np.array(sorted(chosen), dtype=np.int64)
        return arr[np.linspace(0, len(arr) - 1, max_pts, dtype=np.int64)]
    rem = max_pts - len(chosen)
    if rem > 0:
        pool = np.array([i for i in range(n) if i not in chosen], dtype=np.int64)
        if len(pool) <= rem:
            chosen.update(int(i) for i in pool)
        else:
            pick = np.linspace(0, len(pool) - 1, rem, dtype=np.int64)
            chosen.update(int(pool[p]) for p in pick)
    return np.array(sorted(chosen), dtype=np.int64)


def _rmse_from_sq_groups(groups):
    vals = [float(v) for g in groups for v in g]
    if not vals:
        return float("inf")
    if any(not math.isfinite(v) or v < 0.0 for v in vals):
        return float("inf")
    return math.sqrt(sum(vals) / float(len(vals)))


def _aggregate_cv_rmse(sq_ref, sq_tgt, box_sq_ref, box_sq_tgt, *, expected_folds, n_boxes):
    if expected_folds < 2 or len(sq_ref) != expected_folds or len(sq_tgt) != expected_folds:
        return float("inf"), float("inf")
    if len(box_sq_ref) != n_boxes or len(box_sq_tgt) != n_boxes:
        return float("inf"), float("inf")
    cv_rmse_ref = _rmse_from_sq_groups(sq_ref)
    cv_rmse_tgt = _rmse_from_sq_groups(sq_tgt)
    for bi in range(n_boxes):
        if not box_sq_ref[bi] or not box_sq_tgt[bi]:
            return float("inf"), float("inf")
        cv_rmse_ref = max(cv_rmse_ref, _rmse_from_sq_groups(box_sq_ref[bi]))
        cv_rmse_tgt = max(cv_rmse_tgt, _rmse_from_sq_groups(box_sq_tgt[bi]))
    return cv_rmse_ref, cv_rmse_tgt


def _fit_tps_and_cv_rmse(H, in_src, in_dst, ref_box_px, tgt_w, tgt_h, active_boxes, ref_w, ref_h, np, cv2, interpolate):
    """Fit H_inv + TPS residual and measure leakage-free 5-fold CV RMSE on the exact resized compositor map."""
    n = len(in_src)
    if n < 10:
        raise sl.StudioError(f"only {n} RANSAC inliers; cannot fit thin-plate spline")
    try:
        H_inv = np.linalg.inv(H)
    except np.linalg.LinAlgError:
        raise sl.StudioError("singular homography; cannot invert target->ref mapping")

    idx = _select_tps_control_indices(in_src, active_boxes, ref_w, ref_h, np, max_pts=400)
    pts_src = in_src[idx]
    pts_dst = in_dst[idx]

    k = min(5, len(pts_dst) // 4)
    if k >= 2:
        order = np.arange(len(pts_dst))
        sq_ref = []
        sq_tgt = []
        box_sq_ref = [[] for _ in active_boxes]
        box_sq_tgt = [[] for _ in active_boxes]
        fold_failed = False
        for fold in range(k):
            val_mask = (order % k) == fold
            tr_mask = ~val_mask
            H_fold, _ = cv2.findHomography(pts_src[tr_mask], pts_dst[tr_mask], 0)
            if H_fold is None:
                fold_failed = True
                break
            try:
                H_fold_inv = np.linalg.inv(H_fold)
            except np.linalg.LinAlgError:
                fold_failed = True
                break
            fold_bbox = _project_ref_bbox(H_fold, ref_box_px, tgt_w, tgt_h, np, cv2)
            if fold_bbox is None:
                fold_failed = True
                break
            ftx0, fty0, ftx1, fty1 = fold_bbox
            tr_base = cv2.perspectiveTransform(pts_dst[tr_mask].reshape(-1, 1, 2), H_fold_inv).reshape(-1, 2)
            tr_res = pts_src[tr_mask] - tr_base
            c_fold = pts_dst[tr_mask].mean(axis=0)
            s_fold = max(1.0, float(np.linalg.norm(pts_dst[tr_mask].max(axis=0) - pts_dst[tr_mask].min(axis=0))) * 0.5)
            try:
                rbf_cv = interpolate.RBFInterpolator(
                    (pts_dst[tr_mask] - c_fold) / s_fold, tr_res, kernel="thin_plate_spline", smoothing=TPS_SMOOTHING
                )
            except np.linalg.LinAlgError:
                fold_failed = True
                break
            try:
                f_map_x, f_map_y = _build_resized_maps(
                    H_fold_inv, c_fold, s_fold, rbf_cv, ftx0, fty0, ftx1 - ftx0, fty1 - fty0, np, cv2
                )
            except sl.StudioError:
                fold_failed = True
                break
            pred_src, in_bounds = _sample_resized_maps(f_map_x, f_map_y, pts_dst[val_mask], ftx0, fty0, np, cv2)
            val_src = pts_src[val_mask]
            err_ref = np.where(in_bounds, np.linalg.norm(pred_src - val_src, axis=1), np.inf)
            pred_dst = cv2.perspectiveTransform(pred_src.reshape(-1, 1, 2), H_fold).reshape(-1, 2)
            true_dst = cv2.perspectiveTransform(val_src.reshape(-1, 1, 2), H_fold).reshape(-1, 2)
            err_tgt = np.where(in_bounds, np.linalg.norm(pred_dst - true_dst, axis=1), np.inf)
            sq_ref.append(err_ref ** 2)
            sq_tgt.append(err_tgt ** 2)
            for bi, box in enumerate(active_boxes):
                bm = _box_inlier_mask(val_src, box, ref_w, ref_h, np)
                if np.any(bm):
                    box_sq_ref[bi].append((err_ref[bm]) ** 2)
                    box_sq_tgt[bi].append((err_tgt[bm]) ** 2)
        if fold_failed:
            cv_rmse_ref = float("inf")
            cv_rmse_tgt = float("inf")
        else:
            cv_rmse_ref, cv_rmse_tgt = _aggregate_cv_rmse(
                sq_ref, sq_tgt, box_sq_ref, box_sq_tgt, expected_folds=k, n_boxes=len(active_boxes)
            )
    else:
        cv_rmse_ref = float("inf")
        cv_rmse_tgt = float("inf")

    base_src = cv2.perspectiveTransform(pts_dst.reshape(-1, 1, 2).astype(np.float64), H_inv).reshape(-1, 2)
    residual_src = pts_src - base_src
    center = pts_dst.mean(axis=0)
    scale = max(1.0, float(np.linalg.norm(pts_dst.max(axis=0) - pts_dst.min(axis=0))) * 0.5)
    try:
        rbf_full = interpolate.RBFInterpolator(
            (pts_dst - center) / scale, residual_src, kernel="thin_plate_spline", smoothing=TPS_SMOOTHING
        )
    except np.linalg.LinAlgError:
        raise sl.StudioError("singular thin-plate spline system; cannot fit non-rigid residual")
    return (H_inv, center, scale, rbf_full), cv_rmse_ref, cv_rmse_tgt


def _warp_ref_tps(ref_rgb, ref_mask_f32, tgt_h, tgt_w, H, tps_model, ref_box_px, np, cv2):
    """Evaluate H_inv + TPS residual on pixel-center-aligned grid matching cv2.resize and remap cleanly."""
    H_inv, center, scale, rbf_full = tps_model
    bbox = _project_ref_bbox(H, ref_box_px, tgt_w, tgt_h, np, cv2)
    if bbox is None:
        raise sl.StudioError("projected reference footprint falls outside target frame")
    tx0, ty0, tx1, ty1 = bbox
    map_x, map_y = _build_resized_maps(H_inv, center, scale, rbf_full, tx0, ty0, tx1 - tx0, ty1 - ty0, np, cv2)

    warped_rgb = cv2.remap(
        ref_rgb, map_x, map_y, interpolation=cv2.INTER_LANCZOS4, borderMode=cv2.BORDER_CONSTANT, borderValue=(0, 0, 0)
    )
    warped_mask = cv2.remap(
        ref_mask_f32, map_x, map_y, interpolation=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=0.0
    )
    return bbox, map_x, map_y, warped_rgb, np.clip(warped_mask, 0.0, 1.0)


def _relight_and_composite_linear(target_crop, warped_rgb, warped_mask, *, closing_px, grain_amp, feather_px, res_ratio, np, cv2):
    """Per-channel morphological-closing linear-RGB illumination transfer and linear-RGB smoothstep composite."""
    tgt_lin = _srgb_to_linear(target_crop, np)
    ref_lin = _srgb_to_linear(warped_rgb, np)

    bh, bw = target_crop.shape[:2]
    if closing_px <= 0:
        closing_px = max(21, int(round(min(bw, bh) * 0.06)) | 1)
    else:
        closing_px = max(5, int(closing_px) | 1)
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (closing_px, closing_px))
    sigma = max(3.0, closing_px * 0.65)

    gains = np.empty_like(ref_lin)
    valid = warped_mask > 0.5
    for c in range(3):
        t_env = cv2.morphologyEx(tgt_lin[:, :, c], cv2.MORPH_CLOSE, kernel)
        r_env = cv2.morphologyEx(ref_lin[:, :, c], cv2.MORPH_CLOSE, kernel)
        t_env = cv2.GaussianBlur(t_env, (0, 0), sigmaX=sigma, sigmaY=sigma)
        r_env = cv2.GaussianBlur(r_env, (0, 0), sigmaX=sigma, sigmaY=sigma)
        g = np.clip(t_env / np.maximum(r_env, 0.02), 0.12, 3.2)
        gains[:, :, c] = cv2.GaussianBlur(g, (0, 0), sigmaX=max(2.0, sigma * 0.35), sigmaY=max(2.0, sigma * 0.35))

    luma_gain = 0.2126 * gains[:, :, 0] + 0.7152 * gains[:, :, 1] + 0.0722 * gains[:, :, 2]
    med_luma = max(1e-4, float(np.median(luma_gain[valid])) if int(valid.sum()) > 16 else float(np.median(luma_gain)))
    rel_luma = luma_gain / med_luma
    for c in range(3):
        wb_c = float(np.median(gains[:, :, c][valid])) if int(valid.sum()) > 16 else float(np.median(gains[:, :, c]))
        expected_c = wb_c * rel_luma
        gains[:, :, c] = np.clip(gains[:, :, c], expected_c * 0.85, expected_c * 1.18)
    relit_lin = ref_lin * gains

    if grain_amp > 0:
        tgt_low = cv2.GaussianBlur(tgt_lin, (0, 0), sigmaX=2.0, sigmaY=2.0)
        tgt_luma = 0.2126 * tgt_lin[:, :, 0] + 0.7152 * tgt_lin[:, :, 1] + 0.0722 * tgt_lin[:, :, 2]
        gx_l = cv2.Sobel(tgt_luma, cv2.CV_32F, 1, 0, ksize=3)
        gy_l = cv2.Sobel(tgt_luma, cv2.CV_32F, 0, 1, ksize=3)
        grad_mag = np.sqrt(gx_l * gx_l + gy_l * gy_l)
        paper_flatness = np.exp(-grad_mag / 0.04)[:, :, None]
        tooth = np.clip(tgt_lin - tgt_low, -float(grain_amp), float(grain_amp)) * paper_flatness
        tooth_weight = 0.35 if res_ratio < 0.85 else 0.15
        relit_lin = relit_lin + tooth * tooth_weight

    if res_ratio < 0.90:
        blur_lin = cv2.GaussianBlur(relit_lin, (0, 0), sigmaX=1.0)
        relit_lin = np.clip(relit_lin * 1.22 - blur_lin * 0.22, 0.0, 1.0)

    if feather_px > 0:
        fg_u8 = (warped_mask > 0.5).astype(np.uint8)
        dist = cv2.distanceTransform(fg_u8, cv2.DIST_L2, 5)
        t = np.clip(dist / float(feather_px), 0.0, 1.0)
        blend_mask = (t * t * (3.0 - 2.0 * t)) * warped_mask
    else:
        blend_mask = warped_mask

    alpha_3 = blend_mask[:, :, None]
    comp_lin = relit_lin * alpha_3 + tgt_lin * (1.0 - alpha_3)
    return _linear_to_srgb_u8(comp_lin, np), blend_mask


def _measure_seam_chroma_spikes(orig_crop, comp_crop, blend_mask, np, cv2):
    """Detect unnatural neon/chartreuse hue+saturation halo spikes along the feathered composite boundary."""
    seam = (blend_mask > 0.05) & (blend_mask < 0.95)
    if int(seam.sum()) == 0:
        return 0
    hsv_orig = cv2.cvtColor(orig_crop, cv2.COLOR_RGB2HSV).astype(np.float32)
    hsv_comp = cv2.cvtColor(comp_crop, cv2.COLOR_RGB2HSV).astype(np.float32)
    sat_jump = hsv_comp[:, :, 1] - hsv_orig[:, :, 1]
    raw_hdiff = np.abs(hsv_comp[:, :, 0] - hsv_orig[:, :, 0])
    hue_shift = np.minimum(raw_hdiff, 180.0 - raw_hdiff)
    chroma_delta = np.linalg.norm(comp_crop.astype(np.float32) - orig_crop.astype(np.float32), axis=2)
    spikes = (
        seam
        & (sat_jump > 50.0)
        & (hsv_comp[:, :, 1] > 155.0)
        & (hsv_comp[:, :, 2] > 110.0)
        & (hue_shift > 15.0)
        & (chroma_delta > 60.0)
    )
    return int(spikes.sum())


def _save_image_atomic(project_dir, out_rel, rgb_u8, *, overwrite, Image):
    out_ext = os.path.splitext(out_rel)[1].lower()
    im = Image.fromarray(rgb_u8, mode="RGB")
    out_cm = sl.atomic_output(
        project_dir, out_rel, suffix=out_ext, what="--out", no_clobber=not overwrite, fsync=True
    )
    with out_cm as dst:
        if out_ext in (".jpg", ".jpeg"):
            im.save(dst, format="JPEG", quality=96, subsampling=0)
        elif out_ext == ".png":
            im.save(dst, format="PNG")
        elif out_ext == ".webp":
            im.save(dst, format="WEBP", quality=95)
        else:
            raise sl.StudioError(f"unsupported output extension {out_ext!r}")
    return out_cm.sha256


def run_optical_lock(
    project_dir,
    *,
    target_rel,
    ref_rel=None,
    out_rel=None,
    mode="auto",
    ref_box=None,
    label_boxes=(),
    patch_boxes=(),
    target_roi=None,
    feather_px=DEFAULT_FEATHER_PX,
    closing_px=0,
    grain_amp=DEFAULT_GRAIN_AMP,
    min_inliers=DEFAULT_MIN_INLIERS,
    max_rmse_px=DEFAULT_MAX_REF_RMSE_PX,
    max_target_rmse_px=DEFAULT_MAX_TARGET_RMSE_PX,
    stats_out_rel=None,
    preflight_only=False,
    overwrite=False,
):
    tgt_parts = sl._check_media_rel(target_rel, "image", what="--target")
    if tgt_parts[0] not in INPUT_ROOTS:
        raise sl.StudioError(f"--target {target_rel!r} must live under {INPUT_ROOTS}")
    if ref_rel is not None:
        ref_parts = sl._check_media_rel(ref_rel, "image", what="--ref")
        if ref_parts[0] not in INPUT_ROOTS:
            raise sl.StudioError(f"--ref {ref_rel!r} must live under {INPUT_ROOTS}")
    elif not preflight_only:
        raise sl.StudioError("--ref is required unless --preflight-only is set")

    if not preflight_only:
        if not out_rel:
            raise sl.StudioError("--out is required unless --preflight-only is set")
        out_parts = sl._check_media_rel(out_rel, "image", what="--out")
        if out_parts[0] not in OUTPUT_ROOTS:
            raise sl.StudioError(f"--out {out_rel!r} must live under {OUTPUT_ROOTS}")
        sl.check_still_output_namespace(out_rel, what="--out")

    if stats_out_rel is not None:
        validate_stats_out_rel(stats_out_rel)
        if not preflight_only and out_rel:
            if sl._paths_overlap(sl.check_rel(out_rel, "--out"), sl.check_rel(stats_out_rel, "--stats-out")):
                raise sl.StudioError(f"--out {out_rel!r} and --stats-out {stats_out_rel!r} overlap")

    def _check_output_slots_locked():
        manifest = sl.load_manifest(project_dir)
        if not preflight_only and out_rel:
            sl.assert_still_output_unreserved_locked(project_dir, manifest, out_rel, what="--out")
            _, out_abs = sl.write_target(project_dir, out_rel, what="--out")
            if not overwrite and os.path.lexists(out_abs):
                raise sl.StudioError(f"--out {out_rel!r} already exists; pass --overwrite or choose a new path")
        if stats_out_rel is not None:
            sl.assert_still_output_unreserved_locked(project_dir, manifest, stats_out_rel, what="--stats-out")
            _, stats_abs = sl.write_target(project_dir, stats_out_rel, what="--stats-out")
            if not overwrite and os.path.lexists(stats_abs):
                raise sl.StudioError(f"--stats-out {stats_out_rel!r} already exists; pass --overwrite or choose a new path")

    def _write_stats_locked(report_doc):
        if stats_out_rel is None:
            return
        with sl.project_lock(project_dir):
            manifest = sl.load_manifest(project_dir)
            sl.assert_still_output_unreserved_locked(project_dir, manifest, stats_out_rel, what="--stats-out")
            _, stats_abs = sl.write_target(project_dir, stats_out_rel, what="--stats-out")
            if not overwrite and os.path.lexists(stats_abs):
                raise sl.StudioError(f"--stats-out {stats_out_rel!r} already exists; pass --overwrite or choose a new path")
            sl.safe_save_json(project_dir, stats_out_rel, report_doc, no_clobber=not overwrite, fsync=True)

    if mode not in MODES:
        raise sl.StudioError(f"--mode must be one of {MODES}, got {mode!r}")
    if mode == "surgical" and not patch_boxes and not preflight_only:
        raise sl.StudioError("--mode surgical requires at least one --patch-box x0,y0,x1,y1")
    if feather_px < 0 or feather_px > 200:
        raise sl.StudioError(f"--feather-px must be in 0..200 (got {feather_px!r})")
    if not sl._is_num(grain_amp) or grain_amp < 0 or grain_amp > 0.25:
        raise sl.StudioError(f"--grain-amp must be in 0..0.25 (got {grain_amp!r})")
    if min_inliers < 10:
        raise sl.StudioError(f"--min-inliers must be >= 10 (got {min_inliers!r})")
    if not sl._is_num(max_rmse_px) or max_rmse_px <= 0:
        raise sl.StudioError(f"--max-rmse-px must be > 0 (got {max_rmse_px!r})")
    if not sl._is_num(max_target_rmse_px) or max_target_rmse_px <= 0:
        raise sl.StudioError(f"--max-target-rmse-px must be > 0 (got {max_target_rmse_px!r})")

    parsed_ref_box = parse_box_spec(ref_box, flag="--ref-box") if ref_box else None
    parsed_label_boxes = [parse_box_spec(b, flag="--label-box") for b in label_boxes]
    parsed_patch_boxes = [parse_box_spec(b, flag="--patch-box") for b in patch_boxes]
    parsed_tgt_roi = parse_box_spec(target_roi, flag="--target-roi") if target_roi else (0.0, 0.0, 1.0, 1.0)

    with sl.project_lock(project_dir):
        _check_output_slots_locked()

    np, cv2, Image, ImageOps, interpolate = _require_imaging_deps()

    snap_dir = tempfile.mkdtemp(prefix="studio-optlock-")
    try:
        tgt_sub = os.path.join(snap_dir, "tgt")
        os.mkdir(tgt_sub, 0o700)
        tgt_snap, tgt_sha = sl.snapshot_media(project_dir, target_rel, "image", tgt_sub)
        tgt_rgb, _ = _load_image_rgba(tgt_snap, np, Image, ImageOps)
        tgt_h, tgt_w = tgt_rgb.shape[:2]
        tgt_roi_px = _box_to_px(parsed_tgt_roi, tgt_w, tgt_h)

        if ref_rel is None:
            roi_mask = np.zeros((tgt_h, tgt_w), dtype=np.float32)
            roi_mask[tgt_roi_px[1]:tgt_roi_px[3], tgt_roi_px[0]:tgt_roi_px[2]] = 1.0
            clip_pct = _measure_highlight_clip_pct(tgt_rgb, roi_mask, np)
            status, checks, failures, warnings = evaluate_preflight_metrics(
                highlight_clip_pct=clip_pct, partial=True
            )
            report = {
                "schema_version": sl.SCHEMA_VERSION,
                "status": status,
                "mode": "preflight_only",
                "skipped_checks": [
                    "still.cutout_alpha_holes",
                    "still.geometry_inliers",
                    "still.geometry_active_inliers",
                    "still.geometry_tps_ref_rmse",
                    "still.geometry_tps_target_rmse",
                    "still.seam_chroma_spike",
                ],
                "target_path": target_rel,
                "target_sha256": tgt_sha,
                "target_dims": [tgt_w, tgt_h],
                "metrics": {"highlight_clip_pct": round(clip_pct, 4)},
                "checks": checks,
                "warnings": warnings,
            }
            _write_stats_locked(report)
            if status == "FAIL":
                raise sl.StudioError("mechanical preflight FAILED: " + "; ".join(failures))
            return report

        ref_sub = os.path.join(snap_dir, "ref")
        os.mkdir(ref_sub, 0o700)
        ref_snap, ref_sha = sl.snapshot_media(project_dir, ref_rel, "image", ref_sub)
        ref_rgb, ref_alpha = _load_image_rgba(ref_snap, np, Image, ImageOps)
        ref_h, ref_w = ref_rgb.shape[:2]

        eff_ref_box = parsed_ref_box or _default_ref_box(ref_w, ref_h, ref_alpha, np)
        rb_x0, rb_y0, rb_x1, rb_y1 = _box_to_px(eff_ref_box, ref_w, ref_h)

        feat_mask = np.zeros((ref_h, ref_w), dtype=np.uint8)
        feat_mask[rb_y0:rb_y1, rb_x0:rb_x1] = 255
        if ref_alpha is not None:
            feat_mask = np.where(ref_alpha >= 128, feat_mask, 0).astype(np.uint8)

        H, in_src, in_dst, n_inliers = _match_sift_ransac(ref_rgb, feat_mask, tgt_rgb, tgt_roi_px, np, cv2)
        if H is None or n_inliers < min_inliers:
            cutout_overall_pct = _measure_cutout_holes(ref_alpha, None, np, cv2)[0] if ref_alpha is not None else None
            clip_pct = _measure_highlight_clip_pct(tgt_rgb, None, np)
            status, checks, failures, warnings = evaluate_preflight_metrics(
                highlight_clip_pct=clip_pct,
                cutout_overall_holes_pct=cutout_overall_pct,
                inliers=n_inliers,
                min_inliers=min_inliers,
                max_rmse_px=max_rmse_px,
                max_target_rmse_px=max_target_rmse_px,
            )
            report = {
                "schema_version": sl.SCHEMA_VERSION,
                "status": "FAIL",
                "mode": mode,
                "target_path": target_rel,
                "target_sha256": tgt_sha,
                "ref_path": ref_rel,
                "ref_sha256": ref_sha,
                "metrics": {
                    "highlight_clip_pct": round(clip_pct, 4),
                    "inliers": n_inliers,
                    "cutout_overall_holes_pct": None if cutout_overall_pct is None else round(cutout_overall_pct, 4),
                },
                "checks": checks,
                "warnings": warnings,
            }
            _write_stats_locked(report)
            raise sl.StudioError("optical lock refused: " + "; ".join(failures))

        measure_box = parsed_label_boxes[0] if parsed_label_boxes else eff_ref_box
        mb_x0, mb_y0, mb_x1, mb_y1 = _box_to_px(measure_box, ref_w, ref_h)
        ref_label_w = float(mb_x1 - mb_x0)
        m_corners = np.float32([[[mb_x0, mb_y0]], [[mb_x1, mb_y0]], [[mb_x1, mb_y1]], [[mb_x0, mb_y1]]])
        proj_m = cv2.perspectiveTransform(m_corners, H).reshape(-1, 2)
        target_label_w = max(1.0, float(np.linalg.norm(proj_m[1] - proj_m[0]) + np.linalg.norm(proj_m[2] - proj_m[3])) * 0.5)

        chosen_mode, res_ratio, mode_warnings = select_lock_mode(mode, ref_label_w, target_label_w, parsed_patch_boxes)
        active_boxes = parsed_patch_boxes if chosen_mode == "surgical" else (parsed_label_boxes or [eff_ref_box])
        has_active_subboxes = bool(parsed_patch_boxes) if chosen_mode == "surgical" else bool(parsed_label_boxes)
        active_inliers, min_box_inliers = _count_active_inliers(in_src, active_boxes, ref_w, ref_h, np)

        tps_model, tps_rmse_ref_px, tps_rmse_tgt_px = _fit_tps_and_cv_rmse(
            H, in_src, in_dst, (rb_x0, rb_y0, rb_x1, rb_y1), tgt_w, tgt_h, active_boxes, ref_w, ref_h,
            np, cv2, interpolate,
        )

        comp_ref_mask = np.zeros((ref_h, ref_w), dtype=np.float32)
        box_masks = []
        for bx in active_boxes:
            x0, y0, x1, y1 = _box_to_px(bx, ref_w, ref_h)
            bm = np.zeros((ref_h, ref_w), dtype=np.float32)
            bm[y0:y1, x0:x1] = 1.0
            box_masks.append(bm)
            comp_ref_mask[y0:y1, x0:x1] = 1.0

        cutout_overall_pct = None
        cutout_lock_pct = None
        if ref_alpha is not None:
            if has_active_subboxes:
                per_box_holes = []
                for bm in box_masks:
                    ov, lh = _measure_cutout_holes(ref_alpha, bm, np, cv2)
                    cutout_overall_pct = ov
                    per_box_holes.append(lh)
                cutout_lock_pct = max(per_box_holes)
            else:
                cutout_overall_pct, cutout_lock_pct = _measure_cutout_holes(ref_alpha, None, np, cv2)
            # Erode 1px inward from cutout edge to prevent dark/white fringe halos on glass borders.
            a_bin = (ref_alpha >= 200).astype(np.uint8)
            a_eroded = cv2.erode(a_bin, np.ones((3, 3), np.uint8), iterations=1).astype(np.float32)
            comp_ref_mask *= a_eroded
            box_masks = [bm * a_eroded for bm in box_masks]

        bbox, map_x, map_y, warped_rgb, warped_mask = _warp_ref_tps(
            ref_rgb, comp_ref_mask, tgt_h, tgt_w, H, tps_model, (rb_x0, rb_y0, rb_x1, rb_y1), np, cv2
        )
        per_box_effective = []
        for bi, bm in enumerate(box_masks):
            wb = cv2.remap(bm, map_x, map_y, interpolation=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=0.0)
            cnt = int((wb > 0.5).sum())
            per_box_effective.append(cnt)
            if cnt < MIN_EFFECTIVE_MASK_PX:
                raise sl.StudioError(
                    f"active lock box #{bi + 1} covers only {cnt} px after warp (minimum {MIN_EFFECTIVE_MASK_PX} px); "
                    "refusing empty or out-of-frame lock region"
                )
        effective_px = int((warped_mask > 0.5).sum())

        tx0, ty0, tx1, ty1 = bbox
        orig_crop = tgt_rgb[ty0:ty1, tx0:tx1]

        if preflight_only:
            clip_pct = _measure_highlight_clip_pct(orig_crop, warped_mask, np)
            status, checks, failures, pf_warnings = evaluate_preflight_metrics(
                highlight_clip_pct=clip_pct,
                cutout_overall_holes_pct=cutout_overall_pct,
                cutout_lock_holes_pct=cutout_lock_pct,
                has_label_boxes=has_active_subboxes,
                inliers=n_inliers,
                active_inliers=active_inliers,
                min_box_inliers=min_box_inliers,
                tps_rmse_px=tps_rmse_ref_px,
                tps_rmse_target_px=tps_rmse_tgt_px,
                min_inliers=min_inliers,
                max_rmse_px=max_rmse_px,
                max_target_rmse_px=max_target_rmse_px,
                partial=True,
            )
            report = {
                "schema_version": sl.SCHEMA_VERSION,
                "status": status,
                "mode": chosen_mode,
                "skipped_checks": ["still.seam_chroma_spike"],
                "target_path": target_rel,
                "target_sha256": tgt_sha,
                "ref_path": ref_rel,
                "ref_sha256": ref_sha,
                "metrics": {
                    "highlight_clip_pct": round(clip_pct, 4),
                    "inliers": n_inliers,
                    "active_inliers": active_inliers,
                    "min_box_inliers": min_box_inliers,
                    "effective_mask_px": effective_px,
                    "min_box_effective_px": min(per_box_effective),
                    "tps_rmse_px": _json_metric(tps_rmse_ref_px),
                    "tps_rmse_target_px": _json_metric(tps_rmse_tgt_px),
                    "ref_label_w_px": round(ref_label_w, 1),
                    "target_label_w_px": round(target_label_w, 1),
                    "res_ratio": round(res_ratio, 4),
                    "cutout_overall_holes_pct": None if cutout_overall_pct is None else round(cutout_overall_pct, 4),
                    "cutout_lock_holes_pct": None if cutout_lock_pct is None else round(cutout_lock_pct, 4),
                },
                "checks": checks,
                "warnings": mode_warnings + pf_warnings,
            }
            _write_stats_locked(report)
            if status == "FAIL":
                raise sl.StudioError("mechanical preflight FAILED: " + "; ".join(failures))
            return report

        comp_crop, blend_mask = _relight_and_composite_linear(
            orig_crop, warped_rgb, warped_mask,
            closing_px=closing_px, grain_amp=grain_amp, feather_px=feather_px, res_ratio=res_ratio, np=np, cv2=cv2,
        )
        clip_pct = _measure_highlight_clip_pct(comp_crop, warped_mask, np)
        seam_spikes = _measure_seam_chroma_spikes(orig_crop, comp_crop, blend_mask, np, cv2)

        status, checks, failures, pf_warnings = evaluate_preflight_metrics(
            highlight_clip_pct=clip_pct,
            cutout_overall_holes_pct=cutout_overall_pct,
            cutout_lock_holes_pct=cutout_lock_pct,
            has_label_boxes=has_active_subboxes,
            inliers=n_inliers,
            active_inliers=active_inliers,
            min_box_inliers=min_box_inliers,
            tps_rmse_px=tps_rmse_ref_px,
            tps_rmse_target_px=tps_rmse_tgt_px,
            seam_chroma_spike_px=seam_spikes,
            min_inliers=min_inliers,
            max_rmse_px=max_rmse_px,
            max_target_rmse_px=max_target_rmse_px,
            partial=False,
        )
        all_warnings = mode_warnings + pf_warnings
        report = {
            "schema_version": sl.SCHEMA_VERSION,
            "status": status,
            "mode": chosen_mode,
            "target_path": target_rel,
            "target_sha256": tgt_sha,
            "ref_path": ref_rel,
            "ref_sha256": ref_sha,
            "out_path": out_rel,
            "metrics": {
                "highlight_clip_pct": round(clip_pct, 4),
                "inliers": n_inliers,
                "active_inliers": active_inliers,
                "min_box_inliers": min_box_inliers,
                "effective_mask_px": effective_px,
                "min_box_effective_px": min(per_box_effective),
                "tps_rmse_px": _json_metric(tps_rmse_ref_px),
                "tps_rmse_target_px": _json_metric(tps_rmse_tgt_px),
                "ref_label_w_px": round(ref_label_w, 1),
                "target_label_w_px": round(target_label_w, 1),
                "res_ratio": round(res_ratio, 4),
                "seam_chroma_spike_px": seam_spikes,
                "cutout_overall_holes_pct": None if cutout_overall_pct is None else round(cutout_overall_pct, 4),
                "cutout_lock_holes_pct": None if cutout_lock_pct is None else round(cutout_lock_pct, 4),
            },
            "checks": checks,
            "warnings": all_warnings,
        }
        if status != "PASS":
            _write_stats_locked(report)
            raise sl.StudioError("optical lock preflight FAILED: " + "; ".join(failures))

        out_rgb = tgt_rgb.copy()
        out_rgb[ty0:ty1, tx0:tx1] = comp_crop
        with sl.project_lock(project_dir):
            _check_output_slots_locked()
            out_sha = _save_image_atomic(project_dir, out_rel, out_rgb, overwrite=overwrite, Image=Image)
            report["out_sha256"] = out_sha
            if stats_out_rel:
                sl.safe_save_json(project_dir, stats_out_rel, report, no_clobber=not overwrite, fsync=True)
        return report
    finally:
        shutil.rmtree(snap_dir, ignore_errors=True)


def main():
    p = argparse.ArgumentParser(description="Deterministic SIFT+TPS optical lock and mechanical still preflight.")
    p.add_argument("project_dir")
    p.add_argument("--target", required=True, help="Project-relative raw still path (under stills/ or refs/)")
    p.add_argument("--ref", default=None, help="Project-relative real product photo/cutout (under refs/ or stills/)")
    p.add_argument("--out", default=None, help="Project-relative locked still output path under stills/")
    p.add_argument("--mode", default="auto", choices=MODES,
                   help="Lock mode: auto (default, switches to surgical if ref < 70%% target width and --patch-box set), full, or surgical")
    p.add_argument("--ref-box", default=None, metavar="X0,Y0,X1,Y1",
                   help="Optional normalized [0..1] packaging face box in --ref for SIFT matching (default: alpha bbox)")
    p.add_argument("--label-box", action="append", default=[], metavar="X0,Y0,X1,Y1",
                   help="Repeatable normalized [0..1] label/collar box(es) in --ref coordinates for full-mode compositing")
    p.add_argument("--patch-box", action="append", default=[], metavar="X0,Y0,X1,Y1",
                   help="Repeatable normalized [0..1] micro-copy box(es) in --ref coordinates for surgical mode")
    p.add_argument("--target-roi", default=None, metavar="X0,Y0,X1,Y1",
                   help="Optional normalized [0..1] search ROI in --target when multiple bottles/props appear")
    p.add_argument("--feather-px", type=int, default=DEFAULT_FEATHER_PX, help=f"Edge feather radius in px (default {DEFAULT_FEATHER_PX})")
    p.add_argument("--closing-px", type=int, default=0, help="Morphological closing kernel diameter in px (0 = auto)")
    p.add_argument("--grain-amp", type=float, default=DEFAULT_GRAIN_AMP, help=f"Paper-tooth grain clamp amplitude (default {DEFAULT_GRAIN_AMP})")
    p.add_argument("--min-inliers", type=int, default=DEFAULT_MIN_INLIERS, help=f"Minimum RANSAC inliers (default {DEFAULT_MIN_INLIERS})")
    p.add_argument("--max-rmse-px", type=float, default=DEFAULT_MAX_REF_RMSE_PX, help=f"Maximum held-out TPS CV RMSE in ref px (default {DEFAULT_MAX_REF_RMSE_PX})")
    p.add_argument("--max-target-rmse-px", type=float, default=DEFAULT_MAX_TARGET_RMSE_PX, help=f"Maximum held-out TPS CV RMSE in target px (default {DEFAULT_MAX_TARGET_RMSE_PX})")
    p.add_argument("--stats-out", default=None, help="Optional project-relative JSON receipt under reviews/optical/ or stills/")
    p.add_argument("--preflight-only", action="store_true", help="Run mechanical preflight checks without writing --out (emits PASS_PREFLIGHT_ONLY)")
    p.add_argument("--overwrite", action="store_true", help="Allow overwriting an existing --out or --stats-out file")
    args = p.parse_args()
    try:
        rep = run_optical_lock(
            args.project_dir,
            target_rel=args.target,
            ref_rel=args.ref,
            out_rel=args.out,
            mode=args.mode,
            ref_box=args.ref_box,
            label_boxes=args.label_box,
            patch_boxes=args.patch_box,
            target_roi=args.target_roi,
            feather_px=args.feather_px,
            closing_px=args.closing_px,
            grain_amp=args.grain_amp,
            min_inliers=args.min_inliers,
            max_rmse_px=args.max_rmse_px,
            max_target_rmse_px=args.max_target_rmse_px,
            stats_out_rel=args.stats_out,
            preflight_only=args.preflight_only,
            overwrite=args.overwrite,
        )
    except sl.StudioError as e:
        print(f"ERROR: {e}", file=sys.stderr)
        sys.exit(1)

    m = rep["metrics"]
    if rep.get("out_path"):
        print(f"OUTPUT {rep['out_path']}")
        print(f"SHA256 {rep['out_sha256']}")
    print(f"STATUS {rep['status']}")
    print(f"MODE {rep['mode']}")
    if "inliers" in m:
        print(f"INLIERS {m['inliers']}")
    if "active_inliers" in m:
        print(f"ACTIVE_INLIERS {m['active_inliers']}")
    if m.get("tps_rmse_px") is not None:
        print(f"TPS_RMSE_PX {m['tps_rmse_px']:.4f}")
    if m.get("tps_rmse_target_px") is not None:
        print(f"TPS_RMSE_TARGET_PX {m['tps_rmse_target_px']:.4f}")
    if "res_ratio" in m:
        print(f"RES_RATIO {m['res_ratio']:.3f}")
    print(f"HIGHLIGHT_CLIP_PCT {m['highlight_clip_pct']:.2f}")
    if "seam_chroma_spike_px" in m:
        print(f"SEAM_CHROMA_SPIKE_PX {m['seam_chroma_spike_px']}")
    for w in rep.get("warnings", []):
        print(f"WARN {w}", file=sys.stderr)


if __name__ == "__main__":
    main()
