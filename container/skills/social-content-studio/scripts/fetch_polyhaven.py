#!/usr/bin/env python3
"""
Fetch CC0 HDRIs, PBR texture sets, or GLTF 3D models from the Poly Haven API
into a confined project directory, using Python 3 stdlib only.

  fetch_polyhaven.py <project_dir> --type <hdris|textures|models> --asset <id>
                     [--res 1k|2k|4k] [--out <rel_dir>] [--api-base <url>] [--dry-run]

All output paths (including GLTF `include` dependencies) are confined strictly
inside `<project_dir>/<out>` via studio_lib path guards and written atomically.
Remote URLs require https://; http:// is accepted only for loopback testing
(127.0.0.1 / localhost) when --api-base itself targets loopback http://.
"""
import argparse
import json
import os
import re
import sys
import urllib.parse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import studio_lib as sl  # noqa: E402

ASSET_TYPES = ("hdris", "textures", "models")
RESOLUTIONS = ("1k", "2k", "4k")
ASSET_ID_RE = re.compile(r"^[a-z0-9_]+$")
MD5_RE = re.compile(r"^[0-9a-f]{32}$", re.IGNORECASE)
DEFAULT_API_BASE = "https://api.polyhaven.com"
LOOPBACK_HOSTS = sl.LOOPBACK_HOSTS
USER_AGENT = sl.HTTP_USER_AGENT
BUNDLE_OWNER = "polyhaven"
REQUEST_TIMEOUT_S = 30
CHUNK_BYTES = sl.HTTP_CHUNK_BYTES

# DirectX normals (nor_dx) invert green in Blender Cycles.
TEXTURE_SKIP_KEYS = frozenset({
    "blend", "gltf", "mtlx", "fbx", "usd", "hdri", "backplates", "tonemapped", "colorchart", "nor_dx",
})

redact_url = sl.redact_url
validate_url = sl.validate_url
_error_detail = sl.http_error_detail
_expected_content_length = sl.expected_content_length
_build_opener = sl.build_http_opener


def _fetch_json(opener, url, *, allow_loopback_http, what="Poly Haven files metadata"):
    raw = sl.http_request_bytes(
        opener,
        url,
        allow_loopback_http=allow_loopback_http,
        timeout=REQUEST_TIMEOUT_S,
        what=what,
    )
    safe = redact_url(url)
    try:
        return json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as e:
        raise sl.StudioError(f"invalid JSON from {safe}: {type(e).__name__}")


def _stream_to_handle(opener, url, out_f, *, allow_loopback_http, expected_md5=None, what="download"):
    sl.http_stream_to_handle(
        opener,
        url,
        out_f,
        allow_loopback_http=allow_loopback_http,
        timeout=REQUEST_TIMEOUT_S,
        max_bytes=sl.HTTP_MAX_ASSET_BYTES,
        expected_md5=expected_md5,
        require_framing=True,
        what=what,
    )


def _filename_from_url(parsed, fallback):
    path = urllib.parse.unquote(parsed.path)
    name = path.rsplit("/", 1)[-1] if "/" in path else path
    candidate = name or fallback
    parts = sl.check_rel(candidate, what="asset filename")
    if len(parts) != 1:
        raise sl.StudioError(f"asset filename {candidate!r} must be a single file name")
    return candidate


def _extract_md5(entry):
    val = entry.get("md5") if isinstance(entry, dict) else None
    if val is None or val == "":
        return None
    if not isinstance(val, str) or not MD5_RE.fullmatch(val):
        raise sl.StudioError(f"invalid md5 checksum in Poly Haven payload: {val!r}")
    return val.lower()


def _plan_hdri(payload, asset, res, *, allow_loopback_http):
    hdri = payload.get("hdri")
    if not isinstance(hdri, dict):
        raise sl.StudioError(f"asset {asset!r} payload has no 'hdri' section")
    res_node = hdri.get(res)
    if not isinstance(res_node, dict):
        avail = sorted(k for k, v in hdri.items() if isinstance(v, dict))
        raise sl.StudioError(f"HDRI {asset!r} has no {res!r} resolution (available: {avail})")
    for fmt in ("exr", "hdr"):
        entry = res_node.get(fmt)
        if isinstance(entry, dict) and isinstance(entry.get("url"), str):
            parsed = validate_url(entry["url"], allow_loopback_http=allow_loopback_http,
                                  what=f"download URL for {asset} ({fmt})")
            name = _filename_from_url(parsed, f"{asset}_{res}.{fmt}")
            return [(name, entry["url"], _extract_md5(entry))]
    raise sl.StudioError(f"HDRI {asset!r} at {res!r} has neither 'exr' nor 'hdr' download URL")


def _plan_textures(payload, asset, res, *, allow_loopback_http):
    plan = []
    for key, val in sorted(payload.items()):
        if key in TEXTURE_SKIP_KEYS or not isinstance(val, dict):
            continue
        res_node = val.get(res)
        if not isinstance(res_node, dict):
            continue
        prefs = ("png", "exr", "jpg") if "disp" in key.lower() else ("jpg", "png", "exr")
        for fmt in prefs:
            entry = res_node.get(fmt)
            if isinstance(entry, dict) and isinstance(entry.get("url"), str):
                parsed = validate_url(entry["url"], allow_loopback_http=allow_loopback_http,
                                      what=f"download URL for {asset} ({key}/{fmt})")
                name = _filename_from_url(parsed, f"{asset}_{key.lower()}_{res}.{fmt}")
                plan.append((name, entry["url"], _extract_md5(entry)))
                break
    if not plan:
        raise sl.StudioError(f"texture {asset!r} has no PBR map files at resolution {res!r}")
    return plan


def _plan_model(payload, asset, res, *, allow_loopback_http):
    gltf = payload.get("gltf")
    if not isinstance(gltf, dict):
        raise sl.StudioError(f"model {asset!r} payload has no 'gltf' section")
    res_node = gltf.get(res)
    if not isinstance(res_node, dict):
        avail = sorted(k for k, v in gltf.items() if isinstance(v, dict))
        raise sl.StudioError(f"model {asset!r} has no gltf {res!r} resolution (available: {avail})")
    node = res_node["gltf"] if isinstance(res_node.get("gltf"), dict) and "url" in res_node["gltf"] else res_node
    if not isinstance(node, dict) or not isinstance(node.get("url"), str):
        raise sl.StudioError(f"model {asset!r} gltf {res!r} entry is missing a download URL")
    parsed = validate_url(node["url"], allow_loopback_http=allow_loopback_http,
                          what=f"download URL for {asset} (gltf)")
    main_name = _filename_from_url(parsed, f"{asset}_{res}.gltf")
    plan = [(main_name, node["url"], _extract_md5(node))]
    include = node.get("include")
    if include is not None:
        if not isinstance(include, dict):
            raise sl.StudioError(f"model {asset!r} gltf 'include' must be a JSON object")
        for inc_rel, inc_entry in sorted(include.items()):
            sl.check_rel(inc_rel, what="gltf include path")
            if not isinstance(inc_entry, dict) or not isinstance(inc_entry.get("url"), str):
                raise sl.StudioError(f"model {asset!r} include entry {inc_rel!r} is missing a download URL")
            validate_url(inc_entry["url"], allow_loopback_http=allow_loopback_http,
                         what=f"download URL for {inc_rel}")
            plan.append((inc_rel, inc_entry["url"], _extract_md5(inc_entry)))
    return plan


def plan_downloads(payload, asset_type, asset, res, *, allow_loopback_http=False):
    if not isinstance(payload, dict):
        raise sl.StudioError("Poly Haven files response must be a JSON object")
    if asset_type == "hdris":
        return _plan_hdri(payload, asset, res, allow_loopback_http=allow_loopback_http)
    if asset_type == "textures":
        return _plan_textures(payload, asset, res, allow_loopback_http=allow_loopback_http)
    if asset_type == "models":
        return _plan_model(payload, asset, res, allow_loopback_http=allow_loopback_http)
    raise sl.StudioError(f"unsupported --type {asset_type!r}")


def fetch_asset(project_dir, asset_type, asset, res="2k", out_rel=None, api_base=DEFAULT_API_BASE, dry_run=False):
    if asset_type not in ASSET_TYPES:
        raise sl.StudioError(f"--type must be one of {ASSET_TYPES}, got {asset_type!r}")
    if not isinstance(asset, str) or not ASSET_ID_RE.fullmatch(asset):
        raise sl.StudioError(f"--asset {asset!r} must match {ASSET_ID_RE.pattern} (lowercase letters, digits, '_')")
    if res not in RESOLUTIONS:
        raise sl.StudioError(f"--res must be one of {RESOLUTIONS}, got {res!r}")

    clean_base = api_base.rstrip("/")
    parsed_base = validate_url(clean_base, allow_loopback_http=True, what="--api-base", allow_query=False)
    allow_loopback_http = parsed_base.scheme.lower() == "http"

    rel_dir = out_rel if out_rel is not None else f"refs/polyhaven/{asset_type}/{asset}"
    sl.check_bundle_target(project_dir, rel_dir, what="--out")

    opener = _build_opener(allow_loopback_http)
    files_url = f"{clean_base}/files/{asset}"
    payload = _fetch_json(opener, files_url, allow_loopback_http=allow_loopback_http)

    plan = plan_downloads(payload, asset_type, asset, res, allow_loopback_http=allow_loopback_http)

    validated = []
    seen_subs = set()
    for rel_sub, url, expected_md5 in plan:
        sub_parts = sl.check_rel(rel_sub, what="target relative path")
        if rel_sub == sl.BUNDLE_META_NAME or sub_parts[0] == sl.BUNDLE_META_NAME:
            raise sl.StudioError(f"target {rel_sub!r} uses reserved bundle metadata name")
        validate_url(url, allow_loopback_http=allow_loopback_http, what=f"download URL for {rel_sub}")
        if rel_sub in seen_subs:
            raise sl.StudioError(f"duplicate target path in Poly Haven manifest: {rel_dir}/{rel_sub!r}")
        seen_subs.add(rel_sub)
        validated.append((rel_sub, f"{rel_dir}/{rel_sub}", url, expected_md5))

    if dry_run:
        return {
            "asset": asset,
            "type": asset_type,
            "res": res,
            "out_dir": rel_dir,
            "dry_run": True,
            "files": [rel_dest for _, rel_dest, _, _ in validated],
        }

    saved = []
    with sl.atomic_bundle(project_dir, rel_dir, owner=BUNDLE_OWNER, what="--out") as bundle:
        for rel_sub, rel_dest, url, expected_md5 in validated:
            with bundle.open_write(rel_sub) as out_f:
                _stream_to_handle(
                    opener,
                    url,
                    out_f,
                    allow_loopback_http=allow_loopback_http,
                    expected_md5=expected_md5,
                    what=rel_dest,
                )
            saved.append(rel_dest)

    return {
        "asset": asset,
        "type": asset_type,
        "res": res,
        "out_dir": rel_dir,
        "dry_run": False,
        "files": saved,
    }


def main():
    p = argparse.ArgumentParser(description="Fetch CC0 Poly Haven HDRIs, PBR textures, or GLTF models into a project.")
    p.add_argument("project_dir")
    p.add_argument("--type", required=True, choices=ASSET_TYPES, dest="asset_type",
                   help="Poly Haven asset category")
    p.add_argument("--asset", required=True, help="Poly Haven asset id (lowercase letters, digits, '_')")
    p.add_argument("--res", default="2k", choices=RESOLUTIONS, help="Target resolution (default 2k)")
    p.add_argument("--out", default=None, help="Project-relative output directory (default refs/polyhaven/<type>/<asset>)")
    p.add_argument("--api-base", default=DEFAULT_API_BASE,
                   help="Poly Haven API base URL (https:// required; loopback http:// allowed for tests)")
    p.add_argument("--dry-run", action="store_true",
                   help="Validate metadata, URLs, and target paths without writing files")
    args = p.parse_args()
    try:
        manifest = fetch_asset(
            args.project_dir,
            args.asset_type,
            args.asset,
            res=args.res,
            out_rel=args.out,
            api_base=args.api_base,
            dry_run=args.dry_run,
        )
    except sl.StudioError as e:
        print(f"ERROR: {e}", file=sys.stderr)
        sys.exit(1)
    print(json.dumps(manifest, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
