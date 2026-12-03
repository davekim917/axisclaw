#!/usr/bin/env python3
"""
Render a 3D product twin still inside a Social Content Studio project via an
authenticated stateless Modal Blender 5.3 Cycles HTTPS endpoint behind OneCLI.

  render_3d_modal.py <project_dir>
      --endpoint https://<workspace>--<label>.modal.run
      --mesh refs/product.obj.gz
      --spec-file refs/render_spec.json
      --out stills/twin_01.png
      [--sleeve-tex 0:albedo=refs/label_albedo.png ...]
      [--meta-out stills/twin_01.meta.json]
      [--overwrite] [--dry-run]

Python 3 stdlib + ffmpeg/ffprobe only. Never reads raw Modal proxy tokens from
disk; sends placeholder Modal-Key / Modal-Secret headers that OneCLI injects at
the HTTPS proxy boundary. Requires trusted MODAL_BLENDER_ALLOWED_HOST runtime
configuration matching --endpoint before any upload.
"""
import argparse
import base64
import contextlib
import gzip
import hashlib
import io
import json
import math
import os
import re
import secrets
import shutil
import struct
import sys
import tempfile
import zlib

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import studio_lib as sl  # noqa: E402

REQUEST_TIMEOUT_S = 145
# Conservative upper bound: 140s Modal function timeout + 60s scaledown window on L40S ($0.000553/s) plus CPU/RAM burst.
MODAL_GPU_STILL_COST_MICRO_USD = 150_000
# Only edge-proxy rejections guaranteed to fail before Modal allocates a GPU container are released at $0.
DEFINITIVE_UNBILLED_HTTP_CODES = frozenset({401, 403, 404, 429})

MIN_DIM_PX = 256
MAX_DIM_PX = 4096
MAX_PIXELS = 16_777_216
MIN_SAMPLES = 8
MAX_SAMPLES = 256
MAX_SPEC_BYTES = 65_536
MAX_MESH_UPLOAD_BYTES = 64 * 1024 * 1024
MAX_MESH_DECOMPRESSED_BYTES = 128 * 1024 * 1024
MAX_TEXTURE_BYTES = 25 * 1024 * 1024
MAX_TOTAL_UPLOAD_BYTES = 128 * 1024 * 1024
MULTIPART_OVERHEAD_BYTES = 1_048_576
MAX_WIRE_BODY_BYTES = MAX_TOTAL_UPLOAD_BYTES + MULTIPART_OVERHEAD_BYTES
MAX_OUTPUT_PNG_BYTES = 32 * 1024 * 1024
MAX_RESPONSE_BYTES = 48 * 1024 * 1024
MAX_TEXTURE_DIM = 16_384
MAX_TEXTURE_PIXELS = 67_108_864
MAX_GLB_IMAGES = 32
MAX_GLB_TOTAL_TEXTURE_PIXELS = MAX_TEXTURE_PIXELS * 4
MAX_GLB_JSON_BYTES = 16 * 1024 * 1024
MAX_SLEEVES = 8
MAX_DROP_OBJECTS = 32
MAX_MATERIAL_OVERRIDES = 16
LABEL_ROUGHNESS_FLOOR = 0.45

PINNED_BLENDER_VERSION = "5.3.0"
SUPPORTED_COMPUTE_DEVICES = frozenset({"OPTIX", "CUDA", "CPU"})
ALLOWED_TEXTURE_SLOTS = frozenset({"albedo", "metallic", "roughness", "alpha"})
MESH_SUFFIX_TO_FORMAT = ((".obj.gz", "obj.gz"), (".obj", "obj"), (".glb", "glb"))
ALLOWED_MESH_FORMATS = frozenset({"obj", "obj.gz", "glb"})
ALLOWED_OBJ_DIRECTIVES = frozenset({"v", "vt", "vn", "vp", "f", "l", "p", "o", "g", "s", "usemtl"})
ALLOWED_AXES = frozenset({"X", "Y", "Z", "NEGATIVE_X", "NEGATIVE_Y", "NEGATIVE_Z"})
ALLOWED_LIGHTING_PRESETS = frozenset({"studio_clean", "studio_dramatic", "warm_bar", "transparent_cutout"})
ALLOWED_MATERIAL_PRESETS = frozenset(
    {"clear_glass", "tinted_glass", "clear_liquid", "amber_liquid", "brushed_metal", "matte_ceramic"}
)
ALLOWED_CAMERA_PRESETS = frozenset({"hero_front", "hero_3q", "hero_low", "macro_label", "transparent_cutout"})
ALLOWED_SPEC_FIELDS = frozenset({
    "meshFormat",
    "width",
    "height",
    "samples",
    "transparentBackground",
    "lightingPreset",
    "camera",
    "meshScale",
    "upAxis",
    "forwardAxis",
    "primaryObject",
    "dropObjects",
    "sleeves",
    "materialOverrides",
    "exposure",
})
ALLOWED_CAMERA_FIELDS = frozenset({"preset", "azimuthDeg", "elevationDeg", "distanceFactor", "targetZFrac", "lensMm"})
ALLOWED_SLEEVE_FIELDS = frozenset({
    "name",
    "z0Frac",
    "z1Frac",
    "radialOffsetM",
    "uFrontOffset",
    "roughnessFloor",
    "metallicScale",
    "targetObject",
})
ALLOWED_MATERIAL_OVERRIDE_FIELDS = frozenset({"objectName", "preset", "colorRgb", "roughness", "ior"})
ALLOWED_HOST_ENV = "MODAL_BLENDER_ALLOWED_HOST"
MODAL_ENDPOINT_HOST_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?--[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.modal\.run$")
SAFE_NAME_RE = re.compile(r"^[A-Za-z0-9_.\- ]{1,64}$")
SAFE_FILENAME_RE = re.compile(r"^[A-Za-z0-9._-]+$")
MODAL_KEY_PLACEHOLDER = "onecli-placeholder"
MODAL_SECRET_PLACEHOLDER = "onecli-placeholder"
RESPONSE_KEYS = frozenset({"imageBase64", "sha256", "width", "height", "channels", "format", "telemetry"})
TELEMETRY_KEYS = frozenset({"gpuName", "computeDevice", "renderSeconds", "samples", "blenderVersion"})
_PNG_SIG = b"\x89PNG\r\n\x1a\n"
_JPEG_SIG = b"\xff\xd8\xff"
_GLB_CHUNK_JSON = 0x4E4F534A
_GLB_CHUNK_BIN = 0x004E4942
_JPEG_SOF_MARKERS = frozenset({
    0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF,
})
_JPEG_STANDALONE_MARKERS = frozenset({0x01, 0xD0, 0xD1, 0xD2, 0xD3, 0xD4, 0xD5, 0xD6, 0xD7, 0xD8, 0xD9})


def validate_modal_endpoint(endpoint, *, allowed_host=None, allow_loopback=False):
    """Pin egress to the operator-approved https://<workspace>--<label>.modal.run host with canonical URL output."""
    if not isinstance(endpoint, str) or not endpoint or endpoint != endpoint.strip():
        raise sl.StudioError("--endpoint must be a non-empty URL without leading or trailing whitespace")
    if "?" in endpoint or "#" in endpoint:
        raise sl.StudioError(f"--endpoint {sl.redact_url(endpoint)!r} must not contain a query string or fragment")
    parsed = sl.validate_url(endpoint, allow_loopback_http=allow_loopback, what="--endpoint", allow_query=False)
    if parsed.path not in ("", "/"):
        raise sl.StudioError(f"--endpoint {sl.redact_url(endpoint)!r} must target the root endpoint path")
    scheme = parsed.scheme.lower()
    host = (parsed.hostname or "").lower()
    port = parsed.port
    host_fmt = f"[{host}]" if ":" in host else host
    default_port = 443 if scheme == "https" else 80
    port_suffix = "" if (port is None or port == default_port) else f":{port}"
    canonical = f"{scheme}://{host_fmt}{port_suffix}"
    if allow_loopback and host in sl.LOOPBACK_HOSTS:
        return canonical, scheme == "http"
    configured = (os.environ.get(ALLOWED_HOST_ENV, "") if allowed_host is None else allowed_host).strip().lower()
    if not configured or MODAL_ENDPOINT_HOST_RE.fullmatch(configured) is None:
        raise sl.StudioError(
            f"{ALLOWED_HOST_ENV} must be configured to the exact approved <workspace>--<label>.modal.run hostname "
            "before uploading 3D assets"
        )
    if (
        scheme == "https"
        and MODAL_ENDPOINT_HOST_RE.fullmatch(host) is not None
        and port in (None, 443)
        and host == configured
    ):
        return canonical, False
    raise sl.StudioError(
        f"--endpoint {sl.redact_url(endpoint)!r} does not match approved renderer host {configured!r}"
    )


def validate_out_rel(out_rel):
    parts = sl._check_media_rel(out_rel, "image", what="--out")
    if parts[0] != "stills" or os.path.splitext(out_rel)[1].lower() != ".png":
        raise sl.StudioError(f"--out {out_rel!r} must be a .png path under stills/")
    sl.check_still_output_namespace(out_rel, what="--out")
    return out_rel


def validate_meta_rel(meta_rel):
    parts = sl.check_rel(meta_rel, "--meta-out")
    if parts[0] != "stills" or not meta_rel.lower().endswith(".json"):
        raise sl.StudioError(f"--meta-out {meta_rel!r} must be a .json path under stills/")
    sl.check_still_output_namespace(meta_rel, what="--meta-out")
    return meta_rel


def _infer_mesh_format(mesh_rel):
    low = mesh_rel.lower()
    for suffix, fmt in MESH_SUFFIX_TO_FORMAT:
        if low.endswith(suffix):
            return fmt
    raise sl.StudioError(f"--mesh {mesh_rel!r} must end with .obj, .obj.gz, or .glb (never .blend)")


def _parse_sleeve_tex_arg(raw):
    if "=" not in raw or ":" not in raw.split("=", 1)[0]:
        raise sl.StudioError(f"--sleeve-tex {raw!r} must have the form <index>:<slot>=<rel-path>")
    lhs, rel_path = raw.split("=", 1)
    idx_str, slot = lhs.split(":", 1)
    if not idx_str.isdigit() or slot not in ALLOWED_TEXTURE_SLOTS:
        raise sl.StudioError(f"--sleeve-tex {raw!r} has invalid sleeve index or slot ({sorted(ALLOWED_TEXTURE_SLOTS)})")
    parts = sl.check_rel(rel_path, "--sleeve-tex")
    if parts[0] not in ("refs", "stills"):
        raise sl.StudioError(f"--sleeve-tex {rel_path!r} must live under refs/ or stills/")
    ext = os.path.splitext(rel_path)[1].lower()
    if ext not in (".png", ".jpg", ".jpeg"):
        raise sl.StudioError(f"--sleeve-tex {rel_path!r} must be a PNG or JPEG image")
    return int(idx_str), f"sleeve_{int(idx_str)}_{slot}", rel_path


def _read_confined_bytes(project_dir, rel_path, max_bytes, what):
    sl.check_rel(rel_path, what)
    with sl.safe_open_read(project_dir, rel_path, "rb", what=what) as f:
        data = f.read(max_bytes + 1)
    if not data:
        raise sl.StudioError(f"{what} {rel_path!r} is empty")
    if len(data) > max_bytes:
        raise sl.StudioError(f"{what} {rel_path!r} exceeds {max_bytes} byte limit")
    return data


def _safe_multipart_filename(rel_path, what):
    base = os.path.basename(rel_path)
    if not SAFE_FILENAME_RE.fullmatch(base):
        raise sl.StudioError(f"{what} filename {base!r} contains characters not permitted in multipart upload headers")
    return base


def _require_int(value, field, lo, hi):
    if isinstance(value, bool) or not isinstance(value, int) or value < lo or value > hi:
        raise sl.StudioError(f"--spec-file {field} must be an integer in [{lo}, {hi}]")
    return value


def _require_float(value, field, lo, hi):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise sl.StudioError(f"--spec-file {field} must be a number")
    out = float(value)
    if not math.isfinite(out) or out < lo or out > hi:
        raise sl.StudioError(f"--spec-file {field} must be finite and in [{lo}, {hi}]")
    return out


def _require_name(value, field):
    if not isinstance(value, str) or SAFE_NAME_RE.fullmatch(value) is None:
        raise sl.StudioError(f"--spec-file {field} must be a safe ASCII identifier")
    return value


def _validate_and_normalize_spec(spec_obj, inferred_mesh_format):
    if not isinstance(spec_obj, dict):
        raise sl.StudioError("--spec-file must be a JSON object")
    unknown = set(spec_obj.keys()) - ALLOWED_SPEC_FIELDS
    if unknown:
        raise sl.StudioError(f"--spec-file contains unknown fields: {sorted(unknown)}")
    declared_fmt = spec_obj.get("meshFormat")
    if declared_fmt is None:
        mesh_format = inferred_mesh_format
    else:
        if not isinstance(declared_fmt, str) or declared_fmt not in ALLOWED_MESH_FORMATS:
            raise sl.StudioError(f"--spec-file meshFormat must be one of {sorted(ALLOWED_MESH_FORMATS)}")
        if declared_fmt != inferred_mesh_format:
            raise sl.StudioError(
                f"--spec-file meshFormat {declared_fmt!r} does not match --mesh format {inferred_mesh_format!r}"
            )
        mesh_format = declared_fmt

    width = _require_int(spec_obj.get("width", 1080), "width", MIN_DIM_PX, MAX_DIM_PX)
    height = _require_int(spec_obj.get("height", 1920), "height", MIN_DIM_PX, MAX_DIM_PX)
    if width * height > MAX_PIXELS:
        raise sl.StudioError(f"--spec-file width*height must not exceed {MAX_PIXELS}")
    samples = _require_int(spec_obj.get("samples", 64), "samples", MIN_SAMPLES, MAX_SAMPLES)
    transparent = spec_obj.get("transparentBackground", False)
    if not isinstance(transparent, bool):
        raise sl.StudioError("--spec-file transparentBackground must be a boolean")

    lighting = spec_obj.get("lightingPreset", "transparent_cutout" if transparent else "studio_clean")
    if not isinstance(lighting, str) or lighting not in ALLOWED_LIGHTING_PRESETS:
        raise sl.StudioError(f"--spec-file lightingPreset must be one of {sorted(ALLOWED_LIGHTING_PRESETS)}")

    cam_raw = spec_obj.get("camera")
    if cam_raw is None:
        camera = "hero_front"
    elif isinstance(cam_raw, str):
        if cam_raw not in ALLOWED_CAMERA_PRESETS:
            raise sl.StudioError(f"--spec-file camera preset must be one of {sorted(ALLOWED_CAMERA_PRESETS)}")
        camera = cam_raw
    elif isinstance(cam_raw, dict):
        unknown_cam = set(cam_raw.keys()) - ALLOWED_CAMERA_FIELDS
        if unknown_cam:
            raise sl.StudioError(f"--spec-file unknown camera fields: {sorted(unknown_cam)}")
        preset = cam_raw.get("preset", "hero_front")
        if not isinstance(preset, str) or preset not in ALLOWED_CAMERA_PRESETS:
            raise sl.StudioError(f"--spec-file camera.preset must be one of {sorted(ALLOWED_CAMERA_PRESETS)}")
        camera = {"preset": preset}
        bounds = {
            "azimuthDeg": (-180.0, 180.0),
            "elevationDeg": (-45.0, 85.0),
            "distanceFactor": (1.1, 10.0),
            "targetZFrac": (0.0, 1.0),
            "lensMm": (18.0, 200.0),
        }
        for key, (lo, hi) in bounds.items():
            if key in cam_raw:
                camera[key] = _require_float(cam_raw[key], f"camera.{key}", lo, hi)
    else:
        raise sl.StudioError("--spec-file camera must be a preset name or object")

    up_axis = spec_obj.get("upAxis", "Y")
    forward_axis = spec_obj.get("forwardAxis", "NEGATIVE_Z")
    if up_axis not in ALLOWED_AXES or forward_axis not in ALLOWED_AXES:
        raise sl.StudioError("--spec-file upAxis/forwardAxis are invalid")
    if up_axis.removeprefix("NEGATIVE_") == forward_axis.removeprefix("NEGATIVE_"):
        raise sl.StudioError("--spec-file upAxis and forwardAxis must be orthogonal")

    drop_raw = spec_obj.get("dropObjects", [])
    if not isinstance(drop_raw, list) or len(drop_raw) > MAX_DROP_OBJECTS:
        raise sl.StudioError(f"--spec-file dropObjects must be a list of at most {MAX_DROP_OBJECTS} entries")
    drop_objects = [_require_name(name, f"dropObjects[{i}]") for i, name in enumerate(drop_raw)]

    primary_object = None
    if spec_obj.get("primaryObject") is not None:
        primary_object = _require_name(spec_obj["primaryObject"], "primaryObject")

    sleeves_raw = spec_obj.get("sleeves")
    sleeves = []
    if sleeves_raw is not None:
        if not isinstance(sleeves_raw, list) or len(sleeves_raw) > MAX_SLEEVES:
            raise sl.StudioError(f"--spec-file sleeves must be a list of at most {MAX_SLEEVES} entries")
        for idx, entry in enumerate(sleeves_raw):
            if not isinstance(entry, dict):
                raise sl.StudioError(f"--spec-file sleeves[{idx}] must be an object")
            unknown_s = set(entry.keys()) - ALLOWED_SLEEVE_FIELDS
            if unknown_s:
                raise sl.StudioError(f"--spec-file sleeves[{idx}] unknown fields: {sorted(unknown_s)}")
            z0 = _require_float(entry.get("z0Frac"), f"sleeves[{idx}].z0Frac", 0.0, 0.99)
            z1 = _require_float(entry.get("z1Frac"), f"sleeves[{idx}].z1Frac", 0.01, 1.0)
            if z1 <= z0 + 1e-4:
                raise sl.StudioError(f"--spec-file sleeves[{idx}].z1Frac must exceed z0Frac")
            item = {
                "name": _require_name(entry.get("name", f"sleeve_{idx}"), f"sleeves[{idx}].name"),
                "z0Frac": z0,
                "z1Frac": z1,
                "radialOffsetM": _require_float(
                    entry.get("radialOffsetM", 0.00025), f"sleeves[{idx}].radialOffsetM", 0.0, 0.01
                ),
                "uFrontOffset": _require_float(
                    entry.get("uFrontOffset", 0.5), f"sleeves[{idx}].uFrontOffset", -1.0, 2.0
                ),
                "roughnessFloor": _require_float(
                    entry.get("roughnessFloor", LABEL_ROUGHNESS_FLOOR),
                    f"sleeves[{idx}].roughnessFloor",
                    LABEL_ROUGHNESS_FLOOR,
                    1.0,
                ),
                "metallicScale": _require_float(
                    entry.get("metallicScale", 1.0), f"sleeves[{idx}].metallicScale", 0.0, 1.0
                ),
            }
            if entry.get("targetObject") is not None:
                item["targetObject"] = _require_name(entry["targetObject"], f"sleeves[{idx}].targetObject")
            sleeves.append(item)

    overrides_raw = spec_obj.get("materialOverrides")
    overrides = []
    if overrides_raw is not None:
        if not isinstance(overrides_raw, list) or len(overrides_raw) > MAX_MATERIAL_OVERRIDES:
            raise sl.StudioError(
                f"--spec-file materialOverrides must be a list of at most {MAX_MATERIAL_OVERRIDES} entries"
            )
        for idx, entry in enumerate(overrides_raw):
            if not isinstance(entry, dict):
                raise sl.StudioError(f"--spec-file materialOverrides[{idx}] must be an object")
            unknown_m = set(entry.keys()) - ALLOWED_MATERIAL_OVERRIDE_FIELDS
            if unknown_m:
                raise sl.StudioError(f"--spec-file materialOverrides[{idx}] unknown fields: {sorted(unknown_m)}")
            preset = entry.get("preset")
            if not isinstance(preset, str) or preset not in ALLOWED_MATERIAL_PRESETS:
                raise sl.StudioError(f"--spec-file materialOverrides[{idx}].preset is invalid")
            item = {
                "objectName": _require_name(entry.get("objectName"), f"materialOverrides[{idx}].objectName"),
                "preset": preset,
            }
            if "colorRgb" in entry:
                rgb = entry["colorRgb"]
                if not isinstance(rgb, list) or len(rgb) != 3:
                    raise sl.StudioError(f"--spec-file materialOverrides[{idx}].colorRgb must be a 3-element RGB list")
                item["colorRgb"] = [_require_float(c, f"materialOverrides[{idx}].colorRgb[{i}]", 0.0, 1.0) for i, c in enumerate(rgb)]
            if "roughness" in entry:
                item["roughness"] = _require_float(entry["roughness"], f"materialOverrides[{idx}].roughness", 0.0, 1.0)
            if "ior" in entry:
                item["ior"] = _require_float(entry["ior"], f"materialOverrides[{idx}].ior", 1.0, 2.5)
            overrides.append(item)

    default_scale = 1.0 if mesh_format == "glb" else 0.001
    normalized = {
        "meshFormat": mesh_format,
        "width": width,
        "height": height,
        "samples": samples,
        "transparentBackground": transparent,
        "lightingPreset": lighting,
        "camera": camera,
        "meshScale": _require_float(spec_obj.get("meshScale", default_scale), "meshScale", 1e-5, 100.0),
        "upAxis": up_axis,
        "forwardAxis": forward_axis,
        "dropObjects": drop_objects,
        "sleeves": sleeves,
        "materialOverrides": overrides,
        "exposure": _require_float(spec_obj.get("exposure", 0.1), "exposure", -3.0, 3.0),
    }
    if primary_object is not None:
        normalized["primaryObject"] = primary_object
    return normalized


def _validate_png_chunks_strict(
    png,
    *,
    expected_width=None,
    expected_height=None,
    expected_color_types=(2, 6),
    require_8bit_noninterlaced=True,
    decode_idat=True,
    max_dim=MAX_DIM_PX,
    max_pixels=MAX_PIXELS,
    max_bytes=MAX_OUTPUT_PNG_BYTES,
    what="PNG",
):
    if not png or len(png) > max_bytes or not png.startswith(_PNG_SIG):
        raise sl.StudioError(f"{what} is empty, oversized, or missing the PNG signature")
    pos = len(_PNG_SIG)
    n = len(png)
    width = height = bit_depth = color_type = interlace = None
    saw_ihdr = False
    saw_idat = False
    idat_closed = False
    saw_iend = False
    idat_chunks = []

    while pos < n:
        if pos + 12 > n:
            raise sl.StudioError(f"{what} has a truncated chunk header")
        chunk_len = struct.unpack(">I", png[pos : pos + 4])[0]
        chunk_type = png[pos + 4 : pos + 8]
        data_start = pos + 8
        data_end = data_start + chunk_len
        if data_end + 4 > n:
            raise sl.StudioError(f"{what} chunk {chunk_type!r} extends past end of file")
        chunk_data = png[data_start:data_end]
        expected_crc = struct.unpack(">I", png[data_end : data_end + 4])[0]
        actual_crc = zlib.crc32(chunk_type + chunk_data) & 0xFFFFFFFF
        if actual_crc != expected_crc:
            raise sl.StudioError(f"{what} chunk {chunk_type!r} failed CRC verification")
        pos = data_end + 4

        if not saw_ihdr:
            if chunk_type != b"IHDR" or chunk_len != 13:
                raise sl.StudioError(f"{what} must begin with a valid 13-byte IHDR chunk")
            width, height, bit_depth, color_type, comp, filt, interlace = struct.unpack(">IIBBBBB", chunk_data)
            if (
                width < 1
                or height < 1
                or width > max_dim
                or height > max_dim
                or width * height > max_pixels
                or comp != 0
                or filt != 0
            ):
                raise sl.StudioError(f"{what} IHDR fields are invalid or out of bounds")
            if expected_width is not None and width != expected_width:
                raise sl.StudioError(f"{what} width {width} != expected {expected_width}")
            if expected_height is not None and height != expected_height:
                raise sl.StudioError(f"{what} height {height} != expected {expected_height}")
            if color_type not in expected_color_types:
                raise sl.StudioError(f"{what} color_type {color_type} is not allowed")
            if require_8bit_noninterlaced and (bit_depth != 8 or interlace != 0):
                raise sl.StudioError(f"{what} must be 8-bit non-interlaced PNG")
            saw_ihdr = True
            continue

        if chunk_type == b"IDAT":
            if idat_closed:
                raise sl.StudioError(f"{what} has non-contiguous IDAT chunks")
            saw_idat = True
            if decode_idat:
                idat_chunks.append(chunk_data)
        elif chunk_type == b"acTL":
            raise sl.StudioError(f"{what} animated PNG (APNG) is not permitted")
        elif chunk_type == b"IEND":
            if chunk_len != 0 or not saw_idat:
                raise sl.StudioError(f"{what} IEND is malformed or precedes IDAT")
            saw_iend = True
            if pos != n:
                raise sl.StudioError(f"{what} contains trailing bytes after IEND")
            break
        else:
            if saw_idat:
                idat_closed = True

    if not saw_ihdr or not saw_idat or not saw_iend:
        raise sl.StudioError(f"{what} is missing required IHDR/IDAT/IEND framing")

    if decode_idat and bit_depth == 8 and interlace == 0 and color_type in (0, 2, 4, 6):
        channels = {0: 1, 2: 3, 4: 2, 6: 4}[color_type]
        row_bytes = 1 + width * channels
        expected_raw_len = height * row_bytes
        decomp = zlib.decompressobj()
        try:
            raw = decomp.decompress(b"".join(idat_chunks), expected_raw_len + 1)
        except zlib.error as exc:
            raise sl.StudioError(f"{what} IDAT zlib stream is corrupt: {exc}")
        if len(raw) != expected_raw_len or not decomp.eof or decomp.unconsumed_tail or decomp.unused_data:
            raise sl.StudioError(f"{what} IDAT decompressed payload does not match image dimensions")
        for row_idx in range(height):
            if raw[row_idx * row_bytes] > 4:
                raise sl.StudioError(f"{what} contains invalid PNG scanline filter byte")

    return width, height, bit_depth, color_type


def _parse_jpeg_dimensions(raw, what):
    pos = 2
    n = len(raw)
    while pos < n:
        if raw[pos] != 0xFF:
            raise sl.StudioError(f"{what} has an invalid JPEG marker stream")
        while pos < n and raw[pos] == 0xFF:
            pos += 1
        if pos >= n:
            break
        marker = raw[pos]
        pos += 1
        if marker in _JPEG_STANDALONE_MARKERS:
            if marker == 0xD9:
                break
            continue
        if marker == 0xDA:
            break
        if pos + 2 > n:
            raise sl.StudioError(f"{what} has a truncated JPEG segment")
        seg_len = struct.unpack(">H", raw[pos : pos + 2])[0]
        if seg_len < 2 or pos + seg_len > n:
            raise sl.StudioError(f"{what} has an out-of-bounds JPEG segment")
        if marker in _JPEG_SOF_MARKERS:
            if seg_len < 7:
                raise sl.StudioError(f"{what} has a truncated JPEG SOF frame")
            _precision, height, width = struct.unpack(">BHH", raw[pos + 2 : pos + 7])
            return width, height
        pos += seg_len
    raise sl.StudioError(f"{what} JPEG is missing a valid SOF dimension header")


def _validate_texture_bytes(raw, what, *, expected_ext=None):
    if not raw or len(raw) > MAX_TEXTURE_BYTES:
        raise sl.StudioError(f"{what} must be 1..{MAX_TEXTURE_BYTES} bytes")
    if raw.startswith(_PNG_SIG):
        width, height, _bd, _ct = _validate_png_chunks_strict(
            raw,
            expected_color_types=(0, 2, 3, 4, 6),
            require_8bit_noninterlaced=False,
            decode_idat=True,
            max_dim=MAX_TEXTURE_DIM,
            max_pixels=MAX_TEXTURE_PIXELS,
            max_bytes=MAX_TEXTURE_BYTES,
            what=what,
        )
        ext = ".png"
    elif raw.startswith(_JPEG_SIG):
        width, height = _parse_jpeg_dimensions(raw, what)
        if width < 1 or height < 1 or width > MAX_TEXTURE_DIM or height > MAX_TEXTURE_DIM or width * height > MAX_TEXTURE_PIXELS:
            raise sl.StudioError(f"{what} JPEG dimensions exceed limits")
        ext = ".jpg"
    else:
        raise sl.StudioError(f"{what} must be a valid PNG or JPEG image")
    if expected_ext is not None:
        norm = ".jpg" if expected_ext == ".jpeg" else expected_ext
        if norm != ext:
            raise sl.StudioError(f"{what} bytes ({ext}) do not match filename extension ({expected_ext})")
    _verify_texture_decodable_ffmpeg(raw, ext, width, height, what)
    return ext, width, height


def _validate_obj_safe(text):
    buf = ""
    for raw_line in text.splitlines():
        stripped_right = raw_line.rstrip(" \t\r")
        if stripped_right.endswith("\\"):
            buf += stripped_right[:-1] + " "
            continue
        logical = (buf + raw_line.rstrip("\r")).strip()
        buf = ""
        if not logical or logical.startswith("#"):
            continue
        directive = logical.split(None, 1)[0].lower()
        if directive not in ALLOWED_OBJ_DIRECTIVES:
            raise sl.StudioError(f"--mesh OBJ directive {directive!r} is not permitted by the worker")
    if buf.strip() and not buf.strip().startswith("#"):
        directive = buf.strip().split(None, 1)[0].lower()
        if directive not in ALLOWED_OBJ_DIRECTIVES:
            raise sl.StudioError(f"--mesh OBJ directive {directive!r} is not permitted by the worker")


def _contains_uri_key(node, depth=0):
    if depth > 64:
        raise sl.StudioError("--mesh GLB JSON nesting exceeds depth limit")
    if isinstance(node, dict):
        for key, value in node.items():
            if isinstance(key, str) and key.lower() == "uri":
                return True
            if _contains_uri_key(value, depth + 1):
                return True
    elif isinstance(node, list):
        for item in node:
            if _contains_uri_key(item, depth + 1):
                return True
    return False


def _validate_glb_safe(raw):
    if len(raw) < 20 or raw[:4] != b"glTF":
        raise sl.StudioError("--mesh is not a binary glTF (GLB) file")
    version, declared_len = struct.unpack("<II", raw[4:12])
    if version != 2 or declared_len != len(raw):
        raise sl.StudioError("--mesh GLB header version or length mismatch")
    offset = 12
    json_chunk = None
    bin_chunk = b""
    chunk_index = 0
    while offset < len(raw):
        if offset + 8 > len(raw):
            raise sl.StudioError("--mesh GLB chunk header is truncated")
        chunk_len, chunk_type = struct.unpack("<II", raw[offset : offset + 8])
        offset += 8
        if chunk_len % 4 != 0 or offset + chunk_len > len(raw):
            raise sl.StudioError("--mesh GLB chunk length is misaligned or out of bounds")
        chunk_data = raw[offset : offset + chunk_len]
        offset += chunk_len
        if chunk_index == 0:
            if chunk_type != _GLB_CHUNK_JSON or chunk_len > MAX_GLB_JSON_BYTES:
                raise sl.StudioError("--mesh GLB first chunk must be a bounded JSON chunk")
            json_chunk = chunk_data
        elif chunk_index == 1:
            if chunk_type != _GLB_CHUNK_BIN:
                raise sl.StudioError("--mesh GLB second chunk must be a BIN chunk")
            bin_chunk = chunk_data
        else:
            raise sl.StudioError("--mesh GLB contains unsupported extra chunks")
        chunk_index += 1
    if json_chunk is None:
        raise sl.StudioError("--mesh GLB is missing its JSON chunk")
    try:
        gltf = json.loads(json_chunk.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise sl.StudioError("--mesh GLB JSON chunk is invalid UTF-8 JSON")
    if not isinstance(gltf, dict):
        raise sl.StudioError("--mesh GLB JSON chunk must be an object")
    if _contains_uri_key(gltf):
        raise sl.StudioError("--mesh GLB external or URI asset references are not permitted")
    buffers = gltf.get("buffers", [])
    if not isinstance(buffers, list) or len(buffers) > 1:
        raise sl.StudioError("--mesh GLB must reference at most one embedded BIN buffer")
    if buffers:
        buf0 = buffers[0]
        if not isinstance(buf0, dict):
            raise sl.StudioError("--mesh GLB buffer entry must be an object")
        blen = buf0.get("byteLength")
        if isinstance(blen, bool) or not isinstance(blen, int) or blen < 0 or blen > len(bin_chunk):
            raise sl.StudioError("--mesh GLB buffer byteLength exceeds embedded BIN chunk")
    views = gltf.get("bufferViews", [])
    if not isinstance(views, list):
        raise sl.StudioError("--mesh GLB bufferViews must be a list")
    images = gltf.get("images", [])
    if not isinstance(images, list) or len(images) > MAX_GLB_IMAGES:
        raise sl.StudioError(f"--mesh GLB images must be a list of at most {MAX_GLB_IMAGES} entries")
    total_pixels = 0
    for idx, img in enumerate(images):
        if not isinstance(img, dict):
            raise sl.StudioError(f"--mesh GLB images[{idx}] must be an object")
        bv_idx = img.get("bufferView")
        mime = img.get("mimeType")
        if isinstance(bv_idx, bool) or not isinstance(bv_idx, int) or bv_idx < 0 or bv_idx >= len(views):
            raise sl.StudioError(f"--mesh GLB images[{idx}] must reference an embedded bufferView")
        if mime not in ("image/png", "image/jpeg"):
            raise sl.StudioError(f"--mesh GLB images[{idx}] must use PNG or JPEG mimeType")
        view = views[bv_idx]
        if not isinstance(view, dict) or view.get("buffer", 0) != 0:
            raise sl.StudioError(f"--mesh GLB images[{idx}] bufferView must target embedded buffer 0")
        if "extensions" in img or "extensions" in view:
            raise sl.StudioError(f"--mesh GLB images[{idx}] extensions or compressed bufferViews are not permitted")
        v_off = view.get("byteOffset", 0)
        v_len = view.get("byteLength")
        if (
            isinstance(v_off, bool)
            or not isinstance(v_off, int)
            or v_off < 0
            or isinstance(v_len, bool)
            or not isinstance(v_len, int)
            or v_len <= 0
            or v_off + v_len > len(bin_chunk)
        ):
            raise sl.StudioError(f"--mesh GLB images[{idx}] bufferView bounds are invalid")
        ext, w, h = _validate_texture_bytes(bin_chunk[v_off : v_off + v_len], f"glb.images[{idx}]")
        if (mime == "image/png" and ext != ".png") or (mime == "image/jpeg" and ext != ".jpg"):
            raise sl.StudioError(f"--mesh GLB images[{idx}] bytes do not match mimeType")
        total_pixels += w * h
        if total_pixels > MAX_GLB_TOTAL_TEXTURE_PIXELS:
            raise sl.StudioError("--mesh GLB aggregate embedded image pixels exceed limit")


def _validate_mesh_bytes(raw, mesh_format):
    if mesh_format == "obj.gz":
        if len(raw) < 18 or raw[:2] != b"\x1f\x8b":
            raise sl.StudioError("--mesh is not a valid gzip stream")
        chunks = []
        total = 0
        try:
            with gzip.GzipFile(fileobj=io.BytesIO(raw), mode="rb") as gz:
                while True:
                    chunk = gz.read(65_536)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > MAX_MESH_DECOMPRESSED_BYTES:
                        raise sl.StudioError("--mesh decompressed OBJ exceeds 128 MiB limit")
                    chunks.append(chunk)
        except sl.StudioError:
            raise
        except (gzip.BadGzipFile, zlib.error, OSError, EOFError, ValueError):
            raise sl.StudioError("--mesh is a corrupt gzip stream")
        data = b"".join(chunks)
    elif mesh_format == "obj":
        data = raw
    elif mesh_format == "glb":
        _validate_glb_safe(raw)
        return len(raw)
    else:
        raise sl.StudioError(f"unsupported meshFormat {mesh_format!r}")
    if not data or b"\x00" in data:
        raise sl.StudioError("--mesh OBJ must be non-empty text without NUL bytes")
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        raise sl.StudioError("--mesh OBJ must be valid UTF-8 text")
    _validate_obj_safe(text)
    return len(data)


def _build_multipart_body(fields, files):
    boundary = "----nanoclaw-blender-" + secrets.token_hex(16)
    parts = []
    for name, value in fields:
        parts.append(
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="{name}"\r\n\r\n'.encode("utf-8")
            + value.encode("utf-8")
            + b"\r\n"
        )
    for name, filename, content in files:
        if not SAFE_FILENAME_RE.fullmatch(filename):
            raise sl.StudioError(f"invalid multipart filename {filename!r}")
        parts.append(
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="{name}"; filename="{filename}"\r\n'
            f"Content-Type: application/octet-stream\r\n\r\n".encode("utf-8")
            + content
            + b"\r\n"
        )
    parts.append(f"--{boundary}--\r\n".encode("utf-8"))
    return f"multipart/form-data; boundary={boundary}", b"".join(parts)


def _verify_png_response(payload, expected_width, expected_height, expected_transparent, expected_samples):
    if not isinstance(payload, dict) or set(payload.keys()) != RESPONSE_KEYS:
        raise sl.StudioError("Modal Blender worker returned an unexpected JSON shape")
    encoded = payload.get("imageBase64")
    sha = payload.get("sha256")
    if not isinstance(encoded, str) or not encoded or not isinstance(sha, str) or not sl.SHA256_RE.match(sha):
        raise sl.StudioError("Modal Blender worker returned invalid image encoding or hash")
    try:
        png = base64.b64decode(encoded, validate=True)
    except ValueError as e:
        raise sl.StudioError(f"Modal Blender worker returned invalid base64: {e}")
    if not png or len(png) > MAX_OUTPUT_PNG_BYTES or base64.b64encode(png).decode("ascii") != encoded:
        raise sl.StudioError("Modal Blender worker returned non-canonical or oversized PNG data")
    actual_sha = hashlib.sha256(png).hexdigest()
    if actual_sha != sha:
        raise sl.StudioError("Modal Blender worker PNG SHA-256 mismatch")

    expected_channels = 4 if expected_transparent else 3
    expected_color_type = 6 if expected_transparent else 2
    w, h, _bd, _ct = _validate_png_chunks_strict(
        png,
        expected_width=expected_width,
        expected_height=expected_height,
        expected_color_types=(expected_color_type,),
        require_8bit_noninterlaced=True,
        decode_idat=True,
        max_dim=MAX_DIM_PX,
        max_pixels=MAX_PIXELS,
        max_bytes=MAX_OUTPUT_PNG_BYTES,
        what="Modal Blender worker PNG",
    )
    if (
        payload.get("width") != w
        or payload.get("height") != h
        or payload.get("channels") != expected_channels
        or payload.get("format") != "png"
    ):
        raise sl.StudioError("Modal Blender worker PNG metadata did not match spec")

    tel = payload.get("telemetry")
    if not isinstance(tel, dict) or set(tel.keys()) != TELEMETRY_KEYS:
        raise sl.StudioError("Modal Blender worker telemetry shape is invalid")
    if (
        not isinstance(tel.get("gpuName"), str)
        or not tel["gpuName"].strip()
        or tel.get("computeDevice") not in SUPPORTED_COMPUTE_DEVICES
        or not sl._is_num(tel.get("renderSeconds"))
        or tel["renderSeconds"] < 0
        or isinstance(tel.get("samples"), bool)
        or tel.get("samples") != expected_samples
        or tel.get("blenderVersion") != PINNED_BLENDER_VERSION
    ):
        raise sl.StudioError("Modal Blender worker telemetry did not match pinned runtime")
    return png, actual_sha, tel


def _verify_staged_png_decodable(staged_path, expected_width, expected_height):
    probed_w, probed_h = sl.probe_image_size(staged_path)
    if (probed_w, probed_h) != (expected_width, expected_height):
        raise sl.StudioError(f"ffprobe dimensions {probed_w}x{probed_h} != expected {expected_width}x{expected_height}")
    sl.run([
        "ffmpeg", "-hide_banner", "-v", "error", "-xerror", "-nostdin",
        "-err_detect", "+crccheck+bitstream+buffer+explode",
        *sl.media_input("image", staged_path),
        "-f", "null", "-",
    ])
    return probed_w, probed_h


def _verify_texture_decodable_ffmpeg(raw_bytes, ext, expected_width, expected_height, what):
    snap_dir = tempfile.mkdtemp(prefix="studio-texcheck-")
    try:
        path = os.path.join(snap_dir, "tex" + ext)
        with open(path, "wb") as f:
            f.write(raw_bytes)
        info = sl.ffprobe(path, kind="image")
        stream = next((s for s in info.get("streams", []) if s.get("codec_type") == "video"), None)
        if not stream:
            raise sl.StudioError(f"{what} contains no decodable image stream")
        probed_w, probed_h = int(stream.get("width") or 0), int(stream.get("height") or 0)
        if probed_w < 1 or probed_h < 1 or (probed_w, probed_h) != (expected_width, expected_height):
            raise sl.StudioError(
                f"{what} decoded dimensions {probed_w}x{probed_h} != header {expected_width}x{expected_height}"
            )
        sl.run([
            "ffmpeg", "-hide_banner", "-v", "error", "-xerror", "-nostdin",
            "-err_detect", "+crccheck+bitstream+buffer+explode",
            *sl.media_input("image", path),
            "-f", "null", "-",
        ])
    except sl.StudioError as exc:
        raise sl.StudioError(f"{what} failed full image decode check: {exc}")
    finally:
        shutil.rmtree(snap_dir, ignore_errors=True)


def _compute_request_digest(endpoint, normalized_spec, mesh_bytes, tex_files):
    payload = {
        "v": 2,
        "endpoint": endpoint,
        "spec": normalized_spec,
        "mesh_sha256": hashlib.sha256(mesh_bytes).hexdigest(),
        "textures": sorted(
            (field_name, hashlib.sha256(raw).hexdigest()) for field_name, _fname, raw in tex_files
        ),
    }
    encoded = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return "v2:" + hashlib.sha256(encoded).hexdigest()


def render_3d_modal(
    project_dir,
    *,
    endpoint,
    mesh_rel,
    spec_rel,
    out_rel,
    sleeve_textures=(),
    meta_out_rel=None,
    overwrite=False,
    dry_run=False,
    allowed_host=None,
    allow_loopback=False,
):
    sl.require_tools("ffmpeg", "ffprobe")
    clean_endpoint, allow_loopback_http = validate_modal_endpoint(
        endpoint, allowed_host=allowed_host, allow_loopback=allow_loopback
    )
    validate_out_rel(out_rel)
    out_parts = sl.check_rel(out_rel, "--out")
    output_specs = [(out_rel, out_parts, "--out")]
    if meta_out_rel is not None:
        validate_meta_rel(meta_out_rel)
        meta_parts = sl.check_rel(meta_out_rel, "--meta-out")
        if sl._paths_overlap(out_parts, meta_parts):
            raise sl.StudioError("--meta-out must not overlap --out")
        output_specs.append((meta_out_rel, meta_parts, "--meta-out"))

    mesh_parts = sl.check_rel(mesh_rel, "--mesh")
    if mesh_parts[0] not in ("refs", "stills"):
        raise sl.StudioError(f"--mesh {mesh_rel!r} must live under refs/ or stills/")
    inferred_mesh_format = _infer_mesh_format(mesh_rel)
    mesh_filename = _safe_multipart_filename(mesh_rel, "--mesh")

    spec_parts = sl.check_rel(spec_rel, "--spec-file")
    if spec_parts[0] not in ("refs", "stills") or not spec_rel.lower().endswith(".json"):
        raise sl.StudioError(f"--spec-file {spec_rel!r} must be a .json file under refs/ or stills/")

    parsed_textures = []
    input_specs = [(mesh_rel, mesh_parts, "--mesh"), (spec_rel, spec_parts, "--spec-file")]
    for raw_tex in sleeve_textures:
        idx, field_name, rel_path = _parse_sleeve_tex_arg(raw_tex)
        tex_parts = sl.check_rel(rel_path, "--sleeve-tex")
        parsed_textures.append((idx, field_name, rel_path))
        input_specs.append((rel_path, tex_parts, "--sleeve-tex"))

    for out_r, o_parts, out_what in output_specs:
        for in_r, i_parts, in_what in input_specs:
            if sl._paths_overlap(o_parts, i_parts):
                raise sl.StudioError(f"{out_what} {out_r!r} must not overlap input {in_what} {in_r!r}")

    spec_bytes = _read_confined_bytes(project_dir, spec_rel, MAX_SPEC_BYTES, "--spec-file")
    try:
        spec_obj = json.loads(spec_bytes.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as e:
        raise sl.StudioError(f"--spec-file {spec_rel!r} is invalid JSON: {e}")

    normalized_spec = _validate_and_normalize_spec(spec_obj, inferred_mesh_format)
    normalized_spec_json = json.dumps(normalized_spec, ensure_ascii=False)
    if len(normalized_spec_json.encode("utf-8")) > MAX_SPEC_BYTES:
        raise sl.StudioError(f"normalized --spec-file exceeds {MAX_SPEC_BYTES} byte limit")

    width = normalized_spec["width"]
    height = normalized_spec["height"]
    samples = normalized_spec["samples"]
    transparent = normalized_spec["transparentBackground"]
    sleeve_count = len(normalized_spec["sleeves"])

    mesh_bytes = _read_confined_bytes(project_dir, mesh_rel, MAX_MESH_UPLOAD_BYTES, "--mesh")
    decompressed_mesh_bytes = _validate_mesh_bytes(mesh_bytes, normalized_spec["meshFormat"])

    spec_wire_len = len(normalized_spec_json.encode("utf-8"))
    total_wire_bytes = spec_wire_len + len(mesh_bytes)
    total_worker_bytes = spec_wire_len + max(len(mesh_bytes), decompressed_mesh_bytes)
    if total_wire_bytes > MAX_TOTAL_UPLOAD_BYTES or total_worker_bytes > MAX_TOTAL_UPLOAD_BYTES:
        raise sl.StudioError("total multipart upload (including decompressed mesh) exceeds 128 MiB limit")
    tex_files = []
    seen_fields = set()
    for idx, field_name, rel_path in parsed_textures:
        if idx >= sleeve_count:
            raise sl.StudioError(
                f"--sleeve-tex {field_name!r} references sleeve index {idx}, "
                f"but --spec-file defines {sleeve_count} sleeve(s)"
            )
        if field_name in seen_fields:
            raise sl.StudioError(f"duplicate --sleeve-tex slot {field_name!r}")
        seen_fields.add(field_name)
        raw = _read_confined_bytes(project_dir, rel_path, MAX_TEXTURE_BYTES, "--sleeve-tex")
        _validate_texture_bytes(
            raw, f"--sleeve-tex {field_name}", expected_ext=os.path.splitext(rel_path)[1].lower()
        )
        total_wire_bytes += len(raw)
        total_worker_bytes += len(raw)
        if total_wire_bytes > MAX_TOTAL_UPLOAD_BYTES or total_worker_bytes > MAX_TOTAL_UPLOAD_BYTES:
            raise sl.StudioError("total multipart upload (including decompressed mesh) exceeds 128 MiB limit")
        tex_files.append((field_name, _safe_multipart_filename(rel_path, "--sleeve-tex"), raw))

    content_type, body = _build_multipart_body(
        [("spec", normalized_spec_json)],
        [("mesh", mesh_filename, mesh_bytes), *tex_files],
    )
    if len(body) > MAX_WIRE_BODY_BYTES:
        raise sl.StudioError(f"multipart HTTP body ({len(body)} bytes) exceeds {MAX_WIRE_BODY_BYTES} byte wire limit")

    extra_out_paths = (meta_out_rel,) if meta_out_rel is not None else ()
    request_digest = _compute_request_digest(clean_endpoint, normalized_spec, mesh_bytes, tex_files)

    if dry_run:
        current_micro, cap_micro = sl.preflight_still_spend(
            project_dir,
            cost_micro_usd=MODAL_GPU_STILL_COST_MICRO_USD,
            out_rel=out_rel,
            allow_overwrite=overwrite,
            extra_out_paths=extra_out_paths,
            request_digest=request_digest,
        )
        return {
            "dry_run": True,
            "endpoint": sl.redact_url(clean_endpoint),
            "mesh": mesh_rel,
            "mesh_format": normalized_spec["meshFormat"],
            "spec_file": spec_rel,
            "out_path": out_rel,
            "meta_out_path": meta_out_rel,
            "textures": [name for name, _, _ in tex_files],
            "upload_bytes": len(body),
            "request_digest": request_digest,
            "estimated_exposure_usd": sl.micro_to_usd(MODAL_GPU_STILL_COST_MICRO_USD),
            "cost_basis": "upper_bound_estimate",
            "cumulative_usd": sl.micro_to_usd(current_micro),
            "cap_usd": sl.micro_to_usd(cap_micro),
        }

    estimate_meta = {
        "estimated_exposure_usd": sl.micro_to_usd(MODAL_GPU_STILL_COST_MICRO_USD),
        "cost_basis": "upper_bound_estimate",
    }
    rid, _prev_micro, cap_micro = sl.reserve_still_spend(
        project_dir,
        cost_micro_usd=MODAL_GPU_STILL_COST_MICRO_USD,
        model=f"modal-blender-{PINNED_BLENDER_VERSION}",
        out_rel=out_rel,
        aspect_ratio=f"{width}x{height}",
        image_size=f"{samples}spp",
        allow_overwrite=overwrite,
        extra_out_paths=extra_out_paths,
        request_digest=request_digest,
        extra=estimate_meta,
    )
    finalized = False
    png_committed = False
    try:
        opener = sl.build_http_opener(allow_loopback_http, allow_redirects=False)
        raw_resp = sl.http_request_bytes(
            opener,
            clean_endpoint,
            allow_loopback_http=allow_loopback_http,
            method="POST",
            headers={
                "Content-Type": content_type,
                "Accept": "application/json",
                "Modal-Key": MODAL_KEY_PLACEHOLDER,
                "Modal-Secret": MODAL_SECRET_PLACEHOLDER,
            },
            data=body,
            timeout=REQUEST_TIMEOUT_S,
            max_bytes=MAX_RESPONSE_BYTES,
            what="Modal Blender 3D twin render",
        )
        try:
            payload = json.loads(raw_resp.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as e:
            raise sl.StudioError(f"Modal Blender worker returned invalid JSON: {type(e).__name__}")

        png_bytes, _sha256, telemetry = _verify_png_response(payload, width, height, transparent, samples)

        snap_dir = tempfile.mkdtemp(prefix="studio-render3d-")
        try:
            staged = os.path.join(snap_dir, "render.png")
            with open(staged, "wb") as f:
                f.write(png_bytes)
            probed_w, probed_h = _verify_staged_png_decodable(staged, width, height)
            out_cm = sl.atomic_output(
                project_dir,
                out_rel,
                suffix=".png",
                what="--out",
                no_clobber=not overwrite,
                fsync=True,
                reservation_id=rid,
            )
            png_sync_err = None
            try:
                with out_cm as dst:
                    shutil.copyfile(staged, dst)
            except BaseException as pub_exc:
                if not out_cm.renamed:
                    raise
                png_sync_err = pub_exc
            png_committed = True
            saved_sha256 = out_cm.sha256 or _sha256

            receipt_stub = {
                "reservation_id": rid,
                "request_digest": request_digest,
                "out_path": out_rel,
                "sha256": saved_sha256,
                "width": probed_w,
                "height": probed_h,
                "channels": 4 if transparent else 3,
                "telemetry": telemetry,
                "estimated_exposure_usd": sl.micro_to_usd(MODAL_GPU_STILL_COST_MICRO_USD),
                "cost_basis": "upper_bound_estimate",
                "cap_usd": sl.micro_to_usd(cap_micro),
            }
            receipt = None
            meta_renamed = meta_out_rel is None
            meta_synced = meta_out_rel is None
            meta_attempts = 0
            meta_err = None
            meta_parent_fd = None
            settle_errors = []
            already_committed_after_err = False
            try:
                with contextlib.ExitStack() as lock_stack:
                    lock_fd = None
                    for _lock_try in range(2):
                        try:
                            lock_fd = lock_stack.enter_context(sl.project_lock(project_dir))
                            break
                        except (OSError, sl.StudioError) as exc:
                            settle_errors.append(exc)
                        except BaseException as exc:
                            settle_errors.append(exc)
                            break

                    manifest_live = None
                    entries_live = None
                    if lock_fd is not None:
                        for _read_try in range(2):
                            try:
                                manifest_live = sl._load_manifest_from_fd(lock_fd)
                                if manifest_live is None:
                                    raise sl.StudioError(f"{sl.MANIFEST_REL} is missing during commit")
                                entries_live = sl._read_spend_entries_locked(project_dir, manifest_live, root_fd=lock_fd)
                                break
                            except (OSError, sl.StudioError) as exc:
                                settle_errors.append(exc)
                            except BaseException as exc:
                                settle_errors.append(exc)
                                break

                    if entries_live is not None:
                        existing_row = next((r for r in entries_live if r.get("reservation_id") == rid), None)
                        if existing_row is not None and existing_row.get("status") == "committed":
                            receipt = existing_row.get("receipt") or receipt_stub
                            finalized = True
                        else:
                            cum_micro = sum(sl._spend_entry_micro(e) for e in entries_live)
                            receipt = {
                                **receipt_stub,
                                "cumulative_usd": sl.micro_to_usd(cum_micro),
                            }
                            cancelled = False
                            while not meta_synced and meta_attempts < 2:
                                meta_attempts += 1
                                if not meta_renamed:
                                    def _mark_meta_renamed():
                                        nonlocal meta_renamed
                                        meta_renamed = True

                                    def _capture_meta_parent_fd(dup_fd):
                                        nonlocal meta_parent_fd
                                        if meta_parent_fd is not None:
                                            os.close(meta_parent_fd)
                                        meta_parent_fd = dup_fd

                                    try:
                                        sl.safe_write_text(
                                            project_dir,
                                            meta_out_rel,
                                            json.dumps(receipt, indent=2, ensure_ascii=False) + "\n",
                                            what="--meta-out",
                                            no_clobber=not overwrite,
                                            fsync=True,
                                            reservation_id=rid,
                                            on_renamed=_mark_meta_renamed,
                                            on_renamed_parent_fd=_capture_meta_parent_fd,
                                        )
                                        meta_renamed = True
                                        meta_synced = True
                                        meta_err = None
                                    except (OSError, sl.StudioError) as exc:
                                        meta_err = exc
                                    except BaseException as exc:
                                        settle_errors.append(exc)
                                        cancelled = True
                                        break
                                else:
                                    try:
                                        if meta_parent_fd is None:
                                            raise sl.StudioError("lost original parent directory handle after sidecar rename")
                                        m_parts = sl.check_rel(meta_out_rel, "--meta-out")
                                        sl._assert_fd_in_project(
                                            meta_parent_fd,
                                            project_dir,
                                            m_parts[:-1],
                                            "--meta-out",
                                            root_fd=lock_fd,
                                        )
                                        if sl._lstat_leaf_fd(meta_parent_fd, m_parts[-1], meta_out_rel, "--meta-out") is None:
                                            raise sl.StudioError(f"--meta-out {meta_out_rel!r} vanished before directory sync")
                                        os.fsync(meta_parent_fd)
                                        meta_synced = True
                                        meta_err = None
                                    except (OSError, sl.StudioError) as exc:
                                        meta_err = sl.StudioError(f"cannot sync --meta-out {meta_out_rel!r}: {exc}")
                                    except BaseException as exc:
                                        settle_errors.append(exc)
                                        cancelled = True
                                        break

                            extra_ledger = {
                                **estimate_meta,
                                "out_sha256": saved_sha256,
                                "telemetry": telemetry,
                                "receipt": receipt,
                            }
                            if meta_err is not None:
                                extra_ledger["meta_out_error"] = str(meta_err)
                            if png_sync_err is not None:
                                extra_ledger["png_sync_error"] = str(png_sync_err)

                            if not cancelled:
                                for _fin_try in range(2):
                                    try:
                                        sl.finalize_still_spend(
                                            project_dir,
                                            rid,
                                            status="committed",
                                            actual_micro_usd=MODAL_GPU_STILL_COST_MICRO_USD,
                                            extra=extra_ledger,
                                        )
                                        finalized = True
                                        break
                                    except (OSError, sl.StudioError) as exc:
                                        settle_errors.append(exc)
                                        try:
                                            cur_entries = sl._read_spend_entries_locked(project_dir, manifest_live, root_fd=lock_fd)
                                            cur_row = next((r for r in cur_entries if r.get("reservation_id") == rid), None)
                                            if cur_row is not None and cur_row.get("status") == "committed":
                                                receipt = cur_row.get("receipt") or receipt
                                                already_committed_after_err = True
                                                finalized = True
                                                break
                                        except (OSError, sl.StudioError):
                                            pass
                                        except BaseException as reread_exc:
                                            settle_errors.append(reread_exc)
                                            break
                                    except BaseException as exc:
                                        settle_errors.append(exc)
                                        break
            finally:
                if meta_parent_fd is not None:
                    os.close(meta_parent_fd)

            if not finalized:
                summary_receipt = receipt or receipt_stub
                err_text = "; ".join(str(e) for e in settle_errors)
                raise sl.StudioError(
                    f"render saved ({out_rel} sha256={saved_sha256}) but post-publication commit for reservation "
                    f"{rid!r} failed ({err_text}). Do not re-render; reconcile {rid!r} with "
                    f"receipt={json.dumps(summary_receipt, ensure_ascii=False)}"
                ) from settle_errors[-1]

            if already_committed_after_err:
                raise sl.StudioError(
                    f"render saved ({out_rel} sha256={saved_sha256}) and reservation {rid!r} is already "
                    f"committed in {sl.SPEND_LOG_REL}, but post-commit sync raised: {settle_errors[-1]}. "
                    f"Do not re-render; receipt={json.dumps(receipt or receipt_stub, ensure_ascii=False)}"
                ) from settle_errors[-1]

            if png_sync_err is not None:
                raise sl.StudioError(
                    f"render saved and committed (reservation {rid!r}, {out_rel} sha256={saved_sha256}) "
                    f"but directory sync raised: {png_sync_err}. Do not re-render; "
                    f"receipt={json.dumps(receipt, ensure_ascii=False)}"
                ) from png_sync_err

            if meta_err is not None:
                raise sl.StudioError(
                    f"render committed (reservation {rid!r}, {out_rel} sha256={saved_sha256}) "
                    f"but failed writing --meta-out {meta_out_rel!r}: {meta_err}. "
                    f"Do not re-render; recover the receipt from {sl.SPEND_LOG_REL} "
                    f"or receipt={json.dumps(receipt, ensure_ascii=False)}"
                )
            return receipt
        finally:
            shutil.rmtree(snap_dir, ignore_errors=True)
    except BaseException as exc:
        if not finalized and not png_committed:
            definitive_unbilled = (
                isinstance(exc, sl.HttpStatusError) and exc.code in DEFINITIVE_UNBILLED_HTTP_CODES
            )
            extra = {
                **estimate_meta,
                **({"http_status": exc.code} if isinstance(exc, sl.HttpStatusError) else {"error": type(exc).__name__}),
            }
            try:
                sl.finalize_still_spend(
                    project_dir,
                    rid,
                    status=("released" if definitive_unbilled else "ambiguous"),
                    actual_micro_usd=(0 if definitive_unbilled else MODAL_GPU_STILL_COST_MICRO_USD),
                    extra=extra,
                )
            except BaseException as settle_exc:
                raise sl.StudioError(
                    f"{exc}; additionally failed to settle reservation {rid!r} ({settle_exc}) — "
                    f"reconcile {rid!r} in {sl.SPEND_LOG_REL}"
                ) from exc
        raise


def main(argv=None):
    ap = argparse.ArgumentParser(description="Render a 3D product twin via a stateless Modal Blender 5.3 endpoint.")
    ap.add_argument("project_dir")
    ap.add_argument("--endpoint", required=True, help="Exact https://<workspace>--<label>.modal.run URL matching MODAL_BLENDER_ALLOWED_HOST")
    ap.add_argument("--mesh", required=True, help="Project-relative .obj, .obj.gz, or .glb path under refs/ or stills/")
    ap.add_argument("--spec-file", required=True, help="Project-relative JSON spec file under refs/ or stills/")
    ap.add_argument("--out", required=True, help="Project-relative .png output path under stills/")
    ap.add_argument("--sleeve-tex", action="append", default=[], help="Sleeve texture as <idx>:<slot>=<rel-path>")
    ap.add_argument("--meta-out", default=None, help="Optional project-relative .json receipt path under stills/")
    ap.add_argument("--overwrite", action="store_true")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args(argv)
    try:
        res = render_3d_modal(
            args.project_dir,
            endpoint=args.endpoint,
            mesh_rel=args.mesh,
            spec_rel=args.spec_file,
            out_rel=args.out,
            sleeve_textures=args.sleeve_tex,
            meta_out_rel=args.meta_out,
            overwrite=args.overwrite,
            dry_run=args.dry_run,
        )
        print(json.dumps(res, indent=2, ensure_ascii=False))
    except sl.StudioError as e:
        print(f"ERROR: {e}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
