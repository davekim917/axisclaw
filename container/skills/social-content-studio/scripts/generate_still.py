#!/usr/bin/env python3
"""
Generate a 4K studio still inside a Social Content Studio project via the Gemini
image generation API behind OneCLI, verifying the recorded stills spend approval,
approved outbound inputs, hard fixed-point spend cap reservations, strict provider
egress, path confinement, and raw print-flat refusal.

  generate_still.py <project_dir> --out stills/<name>.jpg
                    (--prompt <text> | --prompt-file stills/<name>.txt)
                    --ref refs/<img1> [--ref refs/<img2> ...]
                    [--aspect-ratio 4:5] [--size 4K]
                    [--model gemini-nano-banana-2.1]
                    [--overwrite] [--dry-run]

Python 3 stdlib + ffmpeg/ffprobe only. Never reads raw API keys from disk;
sends a placeholder header that OneCLI replaces at the HTTPS proxy boundary.
"""
import argparse
import base64
import json
import os
import shutil
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import studio_lib as sl  # noqa: E402

DEFAULT_MODEL = "gemini-nano-banana-2.1"
DEFAULT_API_BASE = "https://generativelanguage.googleapis.com"
ALLOWED_REMOTE_HOSTS = frozenset({"generativelanguage.googleapis.com"})
DEFAULT_ASPECT_RATIO = "4:5"
DEFAULT_IMAGE_SIZE = "4K"
IMAGE_SIZES = ("1K", "2K", "4K")
GEMINI_ASPECT_RATIOS = ("1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9")
MAX_REFS = 14
REF_MAX_DIM_PX = 2048
REQUEST_TIMEOUT_S = 180
API_KEY_PLACEHOLDER = "onecli-placeholder"
MODEL_COST_MICRO_USD = {
    "gemini-nano-banana-2.1": {"1K": 70_000, "2K": 110_000, "4K": 160_000},
    "gemini-3.1-flash-image-preview": {"1K": 70_000, "2K": 110_000, "4K": 160_000},
    "gemini-3.1-flash-image": {"1K": 70_000, "2K": 110_000, "4K": 160_000},
    "gemini-3-pro-image": {"1K": 140_000, "2K": 140_000, "4K": 240_000},
    "gemini-3-pro-image-preview": {"1K": 140_000, "2K": 140_000, "4K": 240_000},
}
DEFINITIVE_UNBILLED_HTTP_CODES = frozenset({400, 401, 403, 404, 405, 413, 422, 429})
MIME_TO_EXT = {
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
}


def resolve_call_cost_micro_usd(model, image_size):
    """Return conservative micro-USD bound for a supported Gemini model and requested tier."""
    tiers = MODEL_COST_MICRO_USD.get(model)
    if tiers is None:
        raise sl.StudioError(f"--model {model!r} is not in supported Gemini models {sorted(MODEL_COST_MICRO_USD)}")
    if image_size not in tiers:
        raise sl.StudioError(f"--size {image_size!r} is not supported for {model!r}")
    return tiers[image_size]


def validate_api_base(api_base, *, allow_loopback=False):
    """Restrict egress strictly to https://generativelanguage.googleapis.com (loopback only via test seam)."""
    clean_base = api_base.rstrip("/")
    parsed = sl.validate_url(clean_base, allow_loopback_http=allow_loopback, what="--api-base", allow_query=False)
    host = (parsed.hostname or "").lower()
    if allow_loopback and host in sl.LOOPBACK_HOSTS:
        return clean_base, parsed.scheme.lower() == "http"
    if parsed.scheme.lower() == "https" and host in ALLOWED_REMOTE_HOSTS:
        return clean_base, False
    raise sl.StudioError(
        f"--api-base {sl.redact_url(clean_base)!r} targets unapproved host {host!r}; "
        f"only https://generativelanguage.googleapis.com is permitted"
    )


def validate_prompt_text(prompt, *, what="prompt"):
    return sl.validate_still_prompt_text(prompt, what=what)


def validate_prompt_file_rel(prompt_rel):
    return sl.validate_still_prompt_file_rel(prompt_rel, what="--prompt-file")


def validate_ref_rel(ref_rel):
    return sl.validate_still_ref_rel(ref_rel, what="--ref")


def validate_out_rel(out_rel):
    parts = sl._check_media_rel(out_rel, "image", what="--out")
    if parts[0] != "stills":
        raise sl.StudioError(f"--out {out_rel!r} must live under stills/")
    sl.check_still_output_namespace(out_rel, what="--out")
    return out_rel


def encode_ref_jpeg_b64(project_dir, ref_rel, snap_dir, idx):
    """Snapshot a confined reference image and normalize it via allowlisted ffmpeg (<=2048px JPEG)."""
    sub = os.path.join(snap_dir, f"ref-{idx}")
    os.mkdir(sub, 0o700)
    snap, sha = sl.snapshot_media(project_dir, ref_rel, "image", sub)
    w, h = sl.probe_image_size(snap)
    out_jpg = os.path.join(sub, "encoded.jpg")
    vf = f"scale='min({REF_MAX_DIM_PX},iw)':'min({REF_MAX_DIM_PX},ih)':force_original_aspect_ratio=decrease"
    cmd = [
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
        *sl.media_input("image", snap),
        "-vf", vf,
        "-frames:v", "1", "-q:v", "2", "-f", "image2", "-c:v", "mjpeg", "-update", "1",
        out_jpg,
    ]
    sl.run(cmd)
    with open(out_jpg, "rb") as f:
        encoded = f.read()
    if not encoded:
        raise sl.StudioError(f"failed to encode reference image {ref_rel!r}")
    return {
        "ref": ref_rel,
        "sha256": sha,
        "width": w,
        "height": h,
        "mime_type": "image/jpeg",
        "b64": base64.b64encode(encoded).decode("ascii"),
    }


def extract_generated_image(payload):
    """Extract (image_bytes, mime_type) from a Gemini generateContent JSON payload."""
    if not isinstance(payload, dict):
        raise sl.StudioError("Gemini response must be a JSON object")
    candidates = payload.get("candidates")
    if not isinstance(candidates, list) or not candidates:
        block = payload.get("promptFeedback")
        raise sl.StudioError(f"Gemini returned no image candidates (promptFeedback={block!r})")
    for cand in candidates:
        content = cand.get("content") if isinstance(cand, dict) else None
        parts = content.get("parts") if isinstance(content, dict) else None
        if not isinstance(parts, list):
            continue
        for part in parts:
            if not isinstance(part, dict):
                continue
            inline = part.get("inlineData") or part.get("inline_data")
            if not isinstance(inline, dict):
                continue
            raw_b64 = inline.get("data")
            mime = inline.get("mimeType") or inline.get("mime_type") or "image/png"
            if isinstance(raw_b64, str) and raw_b64.strip():
                try:
                    img_bytes = base64.b64decode(raw_b64, validate=True)
                except ValueError as e:
                    raise sl.StudioError(f"Gemini response returned invalid base64 image data: {e}")
                if not img_bytes:
                    raise sl.StudioError("Gemini response returned empty image bytes")
                return img_bytes, str(mime).lower().split(";", 1)[0].strip()
    finish = [c.get("finishReason") for c in candidates if isinstance(c, dict)]
    raise sl.StudioError(f"Gemini response contained no image part (finishReason={finish!r})")


def _transcode_image(src_path, dst_path, dst_ext):
    cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y", *sl.media_input("image", src_path),
           "-frames:v", "1"]
    if dst_ext in (".jpg", ".jpeg"):
        cmd += ["-q:v", "2", "-f", "image2", "-c:v", "mjpeg", "-update", "1"]
    elif dst_ext == ".png":
        cmd += ["-f", "image2", "-c:v", "png", "-update", "1"]
    elif dst_ext == ".webp":
        cmd += ["-quality", "95", "-f", "webp"]
    else:
        raise sl.StudioError(f"unsupported output image extension {dst_ext!r}")
    sl.run(cmd + [dst_path])


def generate_still(
    project_dir,
    out_rel,
    *,
    prompt,
    refs,
    prompt_file_digest=None,
    allow_no_refs=False,
    aspect_ratio=DEFAULT_ASPECT_RATIO,
    image_size=DEFAULT_IMAGE_SIZE,
    model=DEFAULT_MODEL,
    api_base=DEFAULT_API_BASE,
    allow_loopback=False,
    overwrite=False,
    dry_run=False,
):
    sl.require_tools("ffmpeg", "ffprobe")
    if aspect_ratio not in GEMINI_ASPECT_RATIOS:
        raise sl.StudioError(f"--aspect-ratio must be one of {GEMINI_ASPECT_RATIOS}, got {aspect_ratio!r}")
    if image_size not in IMAGE_SIZES:
        raise sl.StudioError(f"--size must be one of {IMAGE_SIZES}, got {image_size!r}")
    cost_micro = resolve_call_cost_micro_usd(model, image_size)
    validate_out_rel(out_rel)
    clean_prompt = validate_prompt_text(prompt, what="--prompt-file" if prompt_file_digest else "--prompt")

    ref_list = list(refs or ())
    if not ref_list and not allow_no_refs:
        raise sl.StudioError("at least one --ref product photo is required (pass --allow-no-refs only for empty backplates)")
    if len(ref_list) > MAX_REFS:
        raise sl.StudioError(f"at most {MAX_REFS} --ref images allowed (got {len(ref_list)})")
    for ref_rel in ref_list:
        validate_ref_rel(ref_rel)

    clean_base, allow_loopback_http = validate_api_base(api_base, allow_loopback=allow_loopback)

    snap_dir = tempfile.mkdtemp(prefix="studio-genstill-")
    try:
        encoded_refs = [encode_ref_jpeg_b64(project_dir, r, snap_dir, i) for i, r in enumerate(ref_list)]
        ref_digests = [(r["ref"], r["sha256"]) for r in encoded_refs]

        if dry_run:
            with sl.project_lock(project_dir):
                manifest = sl.load_manifest(project_dir)
                cap_micro = sl.approved_stills_cap_micro(manifest)
                sl.verify_approved_still_inputs(
                    manifest, ref_digests=ref_digests, prompt_file_digest=prompt_file_digest
                )
                sl.assert_still_output_unreserved_locked(project_dir, manifest, out_rel)
                _, out_abs = sl.write_target(project_dir, out_rel, what="--out")
                if not overwrite and os.path.lexists(out_abs):
                    raise sl.StudioError(f"--out {out_rel!r} already exists; pass --overwrite or use a new filename")
                current_micro = sl.read_spend_total_micro(project_dir)
                if current_micro + cost_micro > cap_micro:
                    raise sl.StudioError(
                        f"dry-run blocked by spend cap: existing ${sl.micro_to_usd(current_micro):.4f} + call cost "
                        f"${sl.micro_to_usd(cost_micro):.4f} > approved cap ${sl.micro_to_usd(cap_micro):.2f}"
                    )
            return {
                "dry_run": True,
                "out_path": out_rel,
                "model": model,
                "aspect_ratio": aspect_ratio,
                "image_size": image_size,
                "refs": [r["ref"] for r in encoded_refs],
                "estimated_usd": sl.micro_to_usd(cost_micro),
                "cumulative_usd": sl.micro_to_usd(current_micro),
                "cap_usd": sl.micro_to_usd(cap_micro),
            }

        parts = [
            {"inlineData": {"mimeType": r["mime_type"], "data": r["b64"]}}
            for r in encoded_refs
        ]
        parts.append({"text": clean_prompt})
        body = {
            "contents": [{"parts": parts}],
            "generationConfig": {
                "responseModalities": ["IMAGE"],
                "imageConfig": {
                    "aspectRatio": aspect_ratio,
                    "imageSize": image_size,
                },
            },
        }
        body_bytes = json.dumps(body, ensure_ascii=False).encode("utf-8")

        rid, _prev_micro, cap_micro = sl.reserve_still_spend(
            project_dir,
            cost_micro_usd=cost_micro,
            model=model,
            out_rel=out_rel,
            aspect_ratio=aspect_ratio,
            image_size=image_size,
            allow_overwrite=overwrite,
            ref_digests=ref_digests,
            prompt_file_digest=prompt_file_digest,
        )
        try:
            url = f"{clean_base}/v1beta/models/{model}:generateContent"
            opener = sl.build_http_opener(allow_loopback_http, allow_redirects=False)
            raw_resp = sl.http_request_bytes(
                opener,
                url,
                allow_loopback_http=allow_loopback_http,
                method="POST",
                headers={
                    "Content-Type": "application/json",
                    "x-goog-api-key": API_KEY_PLACEHOLDER,
                },
                data=body_bytes,
                timeout=REQUEST_TIMEOUT_S,
                what="Gemini still generation",
            )
            try:
                payload = json.loads(raw_resp.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError) as e:
                raise sl.StudioError(f"Gemini still generation returned invalid JSON: {type(e).__name__}")
            img_bytes, mime_type = extract_generated_image(payload)

            src_ext = MIME_TO_EXT.get(mime_type)
            if src_ext is None:
                raise sl.StudioError(f"Gemini returned unsupported image MIME type {mime_type!r}")
            raw_stage = os.path.join(snap_dir, "generated" + src_ext)
            with open(raw_stage, "wb") as f:
                f.write(img_bytes)
            sl.probe_image_size(raw_stage)

            out_ext = os.path.splitext(out_rel)[1].lower()
            out_cm = sl.atomic_output(
                project_dir, out_rel, suffix=out_ext, what="--out", no_clobber=not overwrite, fsync=True, reservation_id=rid
            )
            with out_cm as dst:
                norm_out = ".jpg" if out_ext == ".jpeg" else out_ext
                if norm_out == src_ext:
                    shutil.copyfile(raw_stage, dst)
                else:
                    _transcode_image(raw_stage, dst, out_ext)
                w, h = sl.probe_image_size(dst)

            out_sha = out_cm.sha256
            cum_micro = sl.finalize_still_spend(
                project_dir,
                rid,
                status="committed",
                actual_micro_usd=cost_micro,
                extra={
                    "sha256": out_sha,
                    "width": w,
                    "height": h,
                    "refs": [r["ref"] for r in encoded_refs],
                },
            )
            return {
                "dry_run": False,
                "out_path": out_rel,
                "sha256": out_sha,
                "width": w,
                "height": h,
                "model": model,
                "aspect_ratio": aspect_ratio,
                "image_size": image_size,
                "spend_usd": sl.micro_to_usd(cost_micro),
                "cumulative_usd": sl.micro_to_usd(cum_micro),
                "cap_usd": sl.micro_to_usd(cap_micro),
            }
        except BaseException as exc:
            definitive_unbilled = (
                isinstance(exc, sl.HttpStatusError) and exc.code in DEFINITIVE_UNBILLED_HTTP_CODES
            )
            try:
                sl.finalize_still_spend(
                    project_dir,
                    rid,
                    status=("released" if definitive_unbilled else "ambiguous"),
                    actual_micro_usd=(0 if definitive_unbilled else cost_micro),
                    extra={"error": type(exc).__name__},
                )
            except sl.StudioError:
                pass
            raise
    finally:
        shutil.rmtree(snap_dir, ignore_errors=True)


def main():
    p = argparse.ArgumentParser(description="Generate a studio still with hard fixed-point spend-cap and egress guards.")
    p.add_argument("project_dir")
    p.add_argument("--out", required=True, help="Project-relative output still path under stills/ (e.g. stills/raw/01_hero.jpg)")
    pg = p.add_mutually_exclusive_group(required=True)
    pg.add_argument("--prompt", help="Generation prompt text")
    pg.add_argument("--prompt-file", help="Project-relative .txt/.md file under stills/ or prompts/")
    p.add_argument("--ref", action="append", default=[], metavar="REL_IMG",
                   help="Repeatable product/scene reference photo under refs/ or stills/ (never raw print flats)")
    p.add_argument("--allow-no-refs", action="store_true",
                   help="Allow generating an empty backplate with zero --ref images")
    p.add_argument("--aspect-ratio", default=DEFAULT_ASPECT_RATIO, choices=GEMINI_ASPECT_RATIOS,
                   help=f"Requested output aspect ratio (default {DEFAULT_ASPECT_RATIO})")
    p.add_argument("--size", default=DEFAULT_IMAGE_SIZE, choices=IMAGE_SIZES,
                   help=f"Requested output resolution tier (default {DEFAULT_IMAGE_SIZE})")
    p.add_argument("--model", default=DEFAULT_MODEL, choices=sorted(MODEL_COST_MICRO_USD),
                   help=f"Supported Gemini image model id (default {DEFAULT_MODEL})")
    p.add_argument("--overwrite", action="store_true", help="Allow replacing an existing --out file")
    p.add_argument("--dry-run", action="store_true",
                   help="Validate manifest approval, approved inputs, spend cap, refs, and target path without calling the API")
    args = p.parse_args()
    try:
        prompt_file_digest = None
        if args.prompt_file:
            validate_prompt_file_rel(args.prompt_file)
            raw_prompt, pf_sha = sl.read_project_bytes(args.project_dir, args.prompt_file, what="--prompt-file")
            try:
                prompt = raw_prompt.decode("utf-8")
            except UnicodeDecodeError:
                raise sl.StudioError(f"--prompt-file {args.prompt_file!r} must be valid UTF-8 text")
            prompt_file_digest = (args.prompt_file, pf_sha)
        else:
            prompt = args.prompt
        res = generate_still(
            args.project_dir,
            args.out,
            prompt=prompt,
            refs=args.ref,
            prompt_file_digest=prompt_file_digest,
            allow_no_refs=args.allow_no_refs,
            aspect_ratio=args.aspect_ratio,
            image_size=args.size,
            model=args.model,
            api_base=DEFAULT_API_BASE,
            allow_loopback=False,
            overwrite=args.overwrite,
            dry_run=args.dry_run,
        )
    except sl.StudioError as e:
        print(f"ERROR: {e}", file=sys.stderr)
        sys.exit(1)

    if res["dry_run"]:
        print(json.dumps(res, indent=2, ensure_ascii=False))
        return
    print(f"OUTPUT {res['out_path']}")
    print(f"SHA256 {res['sha256']}")
    print(f"DIMS {res['width']}x{res['height']}")
    print(f"MODEL {res['model']}")
    print(f"SPEND_USD {res['spend_usd']:.4f}")
    print(f"CUMULATIVE_USD {res['cumulative_usd']:.4f}")
    print(f"CAP_USD {res['cap_usd']:.2f}")


if __name__ == "__main__":
    main()
