import base64
from email.parser import BytesParser
import errno
import gzip
import hashlib
import http.server
import json
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock
import zlib

SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, SCRIPTS_DIR)
import render_3d_modal as r3d  # noqa: E402
import studio_lib as sl  # noqa: E402


def _make_png(width, height, *, rgba=True):
    ct = 6 if rgba else 2
    bpp = 4 if rgba else 3

    def ch(tag, data):
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, ct, 0, 0, 0)
    raw = b"".join(b"\x00" + bytes([60] * (width * bpp)) for _ in range(height))
    return b"\x89PNG\r\n\x1a\n" + ch(b"IHDR", ihdr) + ch(b"IDAT", zlib.compress(raw)) + ch(b"IEND", b"")


def _make_glb_with_embedded_png(png_bytes):
    pad = (4 - (len(png_bytes) % 4)) % 4
    bin_chunk = png_bytes + (b"\x00" * pad)
    gltf = {
        "asset": {"version": "2.0"},
        "buffers": [{"byteLength": len(png_bytes)}],
        "bufferViews": [{"buffer": 0, "byteOffset": 0, "byteLength": len(png_bytes)}],
        "images": [{"bufferView": 0, "mimeType": "image/png"}],
    }
    json_raw = json.dumps(gltf, separators=(",", ":")).encode("utf-8")
    jpad = (4 - (len(json_raw) % 4)) % 4
    json_chunk = json_raw + (b" " * jpad)
    total_len = 12 + 8 + len(json_chunk) + 8 + len(bin_chunk)
    return (
        b"glTF"
        + struct.pack("<II", 2, total_len)
        + struct.pack("<II", len(json_chunk), 0x4E4F534A)
        + json_chunk
        + struct.pack("<II", len(bin_chunk), 0x004E4942)
        + bin_chunk
    )


def _parse_multipart(content_type, body):
    msg = BytesParser().parsebytes(
        f"Content-Type: {content_type}\r\nMIME-Version: 1.0\r\n\r\n".encode("utf-8") + body
    )
    parts = {}
    for part in msg.get_payload():
        name = part.get_param("name", header="content-disposition")
        filename = part.get_param("filename", header="content-disposition")
        parts[name] = (filename, part.get_payload(decode=True))
    return parts


class Render3DModalTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="test-render3d-")
        self.proj = os.path.join(self.tmp, "demo-proj")
        subprocess.run(
            [
                sys.executable,
                "-I",
                os.path.join(SCRIPTS_DIR, "init_project.py"),
                "--slug",
                "demo-proj",
                "--brand",
                "Solara",
                "--product",
                "Citrus Spritz",
                "--format",
                "product-stunt",
                "--workflow",
                "stills",
                "--aspect-ratio",
                "4:5",
                "--budget-usd-cap",
                "5.00",
                "--root",
                self.tmp,
                "--local-only",
            ],
            check=True,
            capture_output=True,
            text=True,
        )
        subprocess.run(
            [
                sys.executable,
                "-I",
                os.path.join(SCRIPTS_DIR, "gate.py"),
                "approve-stills-spend",
                self.proj,
                "--estimated-spend-usd",
                "4.50",
                "--by",
                "operator",
                "--destination",
                "test-dest",
                "--thread",
                "t-1",
            ],
            check=True,
            capture_output=True,
            text=True,
        )
        with open(os.path.join(self.proj, "refs", "bottle.obj"), "wb") as f:
            f.write(b"v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n")
        with open(os.path.join(self.proj, "refs", "bottle.obj.gz"), "wb") as f:
            f.write(gzip.compress(b"v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n"))
        with open(os.path.join(self.proj, "refs", "spec.json"), "w", encoding="utf-8") as f:
            json.dump(
                {
                    "meshFormat": "obj",
                    "width": 256,
                    "height": 256,
                    "samples": 16,
                    "transparentBackground": True,
                    "sleeves": [{"name": "front", "z0Frac": 0.25, "z1Frac": 0.70}],
                },
                f,
            )
        with open(os.path.join(self.proj, "refs", "albedo.png"), "wb") as f:
            f.write(_make_png(32, 32, rgba=True))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_endpoint_host_pinning_raw_url_validation_and_contract_prechecks(self):
        host = "studio--blender-cycles-render.modal.run"
        ep = f"https://{host}"
        with self.assertRaises(sl.StudioError):
            r3d.validate_modal_endpoint(ep, allowed_host="")
        with self.assertRaises(sl.StudioError):
            r3d.validate_modal_endpoint("https://other--blender-cycles-render.modal.run", allowed_host=host)
        self.assertEqual(r3d.validate_modal_endpoint(ep + "/", allowed_host=host), (ep, False))
        self.assertEqual(
            r3d.validate_modal_endpoint(f"HTTPS://{host.upper()}:443/", allowed_host=host),
            (ep, False),
        )

        for bad in [
            " " + ep,
            ep + " ",
            ep + "?",
            ep + "#",
            ep + "//",
            "http://" + host,
            "https://evil.example.com/render",
            "https://user:secret@" + host,
            f"https://{host}:8443",
            f"https://{host}/extra",
            f"https://{host}?x=1",
            "https://singlelabel.modal.run",
            "https://a.b.modal.run",
            "https://127.0.0.1:8000",
        ]:
            with self.assertRaises(sl.StudioError):
                r3d.validate_modal_endpoint(bad, allowed_host=host)

        for bad_mesh, payload in [
            ("refs/bad.blend", b"BLENDER"),
            ("refs/bad.tar.gz", b"DATA"),
            ("refs/mismatch.glb", b"glTF"),
            ("refs/bad_directive.obj", b"mtllib evil.mtl\nv 0 0 0\n"),
            ("refs/corrupt.obj.gz", b"not-a-gzip-stream"),
        ]:
            with open(os.path.join(self.proj, bad_mesh), "wb") as f:
                f.write(payload)
            spec_for_bad = "refs/spec.json"
            if bad_mesh.endswith(".obj.gz"):
                with open(os.path.join(self.proj, "refs", "spec_gz.json"), "w", encoding="utf-8") as sf:
                    json.dump({"width": 256, "height": 256, "samples": 16}, sf)
                spec_for_bad = "refs/spec_gz.json"
            with self.assertRaises(sl.StudioError):
                r3d.render_3d_modal(
                    self.proj,
                    endpoint=ep,
                    allowed_host=host,
                    mesh_rel=bad_mesh,
                    spec_rel=spec_for_bad,
                    out_rel="stills/out.png",
                    dry_run=True,
                )

        for bad_spec in [
            {"meshFormat": "obj", "width": 128, "height": 256, "samples": 16},
            {"meshFormat": "obj", "width": 256, "height": 256, "samples": 512},
            {"meshFormat": "obj", "width": 256, "height": 256, "samples": 16, "unknownField": 1},
            {"meshFormat": "obj", "width": 256, "height": 256, "samples": 16, "sleeves": []},
        ]:
            with open(os.path.join(self.proj, "refs", "bad_spec.json"), "w", encoding="utf-8") as f:
                json.dump(bad_spec, f)
            with self.assertRaises(sl.StudioError):
                r3d.render_3d_modal(
                    self.proj,
                    endpoint=ep,
                    allowed_host=host,
                    mesh_rel="refs/bottle.obj",
                    spec_rel="refs/bad_spec.json",
                    out_rel="stills/out.png",
                    sleeve_textures=["0:albedo=refs/albedo.png"],
                    dry_run=True,
                )

        with open(os.path.join(self.proj, "stills", "input_tex.png"), "wb") as f:
            f.write(_make_png(32, 32, rgba=True))
        with open(os.path.join(self.proj, "stills", "input_spec.json"), "w", encoding="utf-8") as f:
            json.dump({"width": 256, "height": 256, "samples": 16, "sleeves": [{"z0Frac": 0.2, "z1Frac": 0.8}]}, f)
        with self.assertRaises(sl.StudioError):
            r3d.render_3d_modal(
                self.proj,
                endpoint=ep,
                allowed_host=host,
                mesh_rel="refs/bottle.obj",
                spec_rel="stills/input_spec.json",
                out_rel="stills/input_tex.png",
                sleeve_textures=["0:albedo=stills/input_tex.png"],
                overwrite=True,
                dry_run=True,
            )
        with self.assertRaises(sl.StudioError):
            r3d.render_3d_modal(
                self.proj,
                endpoint=ep,
                allowed_host=host,
                mesh_rel="refs/bottle.obj",
                spec_rel="stills/input_spec.json",
                out_rel="stills/out.png",
                meta_out_rel="stills/input_spec.json",
                overwrite=True,
                dry_run=True,
            )

        dry = r3d.render_3d_modal(
            self.proj,
            endpoint=ep,
            allowed_host=host,
            mesh_rel="refs/bottle.obj.gz",
            spec_rel="stills/input_spec.json",
            out_rel="stills/nested/out.png",
            sleeve_textures=["0:albedo=refs/albedo.png"],
            dry_run=True,
        )
        self.assertTrue(dry["dry_run"])
        self.assertEqual(dry["mesh_format"], "obj.gz")
        self.assertEqual(dry["estimated_exposure_usd"], 0.15)
        self.assertTrue(dry["request_digest"].startswith("v2:"))
        self.assertFalse(os.path.exists(os.path.join(self.proj, "stills", "nested")))
        self.assertEqual(sl.read_spend_total_micro(self.proj), 0)

        tiny_png = _make_png(1, 1, rgba=True)
        with open(os.path.join(self.proj, "refs", "tiny_1x1.png"), "wb") as f:
            f.write(tiny_png)
        with open(os.path.join(self.proj, "refs", "tiny_embed.glb"), "wb") as f:
            f.write(_make_glb_with_embedded_png(tiny_png))
        dry_1x1 = r3d.render_3d_modal(
            self.proj,
            endpoint=ep,
            allowed_host=host,
            mesh_rel="refs/tiny_embed.glb",
            spec_rel="stills/input_spec.json",
            out_rel="stills/tiny_out.png",
            sleeve_textures=["0:albedo=refs/tiny_1x1.png"],
            dry_run=True,
        )
        self.assertEqual(dry_1x1["mesh_format"], "glb")

        big_obj = (b"v 0 0 0\n" * 250) + b"f 1 2 3\n"
        big_obj_gz = gzip.compress(big_obj)
        with open(os.path.join(self.proj, "refs", "compressible.obj.gz"), "wb") as f:
            f.write(big_obj_gz)
        with open(os.path.join(self.proj, "stills", "input_spec.json"), "r", encoding="utf-8") as sf:
            norm_len = len(
                json.dumps(r3d._validate_and_normalize_spec(json.load(sf), "obj.gz"), ensure_ascii=False).encode("utf-8")
            )
        decomp_cap = norm_len + len(big_obj_gz) + 200
        self.assertLess(norm_len + len(big_obj_gz), decomp_cap)
        self.assertGreater(norm_len + len(big_obj), decomp_cap)
        with mock.patch.object(r3d, "MAX_TOTAL_UPLOAD_BYTES", decomp_cap), mock.patch.object(
            sl, "preflight_still_spend", side_effect=AssertionError("preflight must not run")
        ):
            with self.assertRaises(sl.StudioError):
                r3d.render_3d_modal(
                    self.proj,
                    endpoint=ep,
                    allowed_host=host,
                    mesh_rel="refs/compressible.obj.gz",
                    spec_rel="stills/input_spec.json",
                    out_rel="stills/cap_zero_tex.png",
                    dry_run=True,
                )

        wire_framing_cap = norm_len + len(big_obj_gz) + 20
        with mock.patch.object(r3d, "MAX_WIRE_BODY_BYTES", wire_framing_cap), mock.patch.object(
            sl, "preflight_still_spend", side_effect=AssertionError("preflight must not run")
        ):
            with self.assertRaises(sl.StudioError):
                r3d.render_3d_modal(
                    self.proj,
                    endpoint=ep,
                    allowed_host=host,
                    mesh_rel="refs/compressible.obj.gz",
                    spec_rel="stills/input_spec.json",
                    out_rel="stills/cap_framing.png",
                    dry_run=True,
                )

    def test_strict_png_verification_rejects_bad_crcs_missing_iend_and_tampering(self):
        png = _make_png(256, 256, rgba=True)

        def wrap(img):
            return {
                "imageBase64": base64.b64encode(img).decode("ascii"),
                "sha256": hashlib.sha256(img).hexdigest(),
                "width": 256,
                "height": 256,
                "channels": 4,
                "format": "png",
                "telemetry": {
                    "gpuName": "NVIDIA L40S",
                    "computeDevice": "OPTIX",
                    "renderSeconds": 1.2,
                    "samples": 16,
                    "blenderVersion": "5.3.0",
                },
            }

        valid = wrap(png)
        out_png, out_sha, _ = r3d._verify_png_response(valid, 256, 256, True, 16)
        self.assertEqual((out_png, out_sha), (png, valid["sha256"]))

        bad_ihdr_crc = bytearray(png)
        bad_ihdr_crc[8 + 4 + 4 + 13] ^= 0x01
        bad_idat_crc = bytearray(png)
        iend_pos = png.rfind(b"IEND")
        bad_idat_crc[iend_pos - 5] ^= 0x01
        bad_iend_crc = bytearray(png)
        bad_iend_crc[-1] ^= 0x01
        missing_iend = png[: iend_pos - 4]
        trailing_bytes = png + b"\x00"
        bomb_raw = b"\x00" * (256 * (1 + 256 * 4) + 8192)
        ihdr_chunk = png[8 : 8 + 4 + 4 + 13 + 4]
        bomb_idat_data = zlib.compress(bomb_raw)
        bomb_idat_crc = zlib.crc32(b"IDAT" + bomb_idat_data) & 0xFFFFFFFF
        bomb_png = (
            b"\x89PNG\r\n\x1a\n"
            + ihdr_chunk
            + struct.pack(">I", len(bomb_idat_data))
            + b"IDAT"
            + bomb_idat_data
            + struct.pack(">I", bomb_idat_crc)
            + png[iend_pos - 4 :]
        )
        actl_data = struct.pack(">II", 2, 0)
        actl_crc = zlib.crc32(b"acTL" + actl_data) & 0xFFFFFFFF
        apng = (
            b"\x89PNG\r\n\x1a\n"
            + ihdr_chunk
            + struct.pack(">I", len(actl_data))
            + b"acTL"
            + actl_data
            + struct.pack(">I", actl_crc)
            + png[8 + 4 + 4 + 13 + 4 :]
        )

        for tampered in (
            bytes(bad_ihdr_crc),
            bytes(bad_idat_crc),
            bytes(bad_iend_crc),
            missing_iend,
            trailing_bytes,
            apng,
        ):
            with self.assertRaises(sl.StudioError):
                r3d._verify_png_response(wrap(tampered), 256, 256, True, 16)

        real_decompressobj = zlib.decompressobj
        flush_called = {"n": 0}

        class _NoFlushSpy:
            def __init__(self, inner):
                self._inner = inner

            def decompress(self, data, max_length=0):
                return self._inner.decompress(data, max_length)

            def flush(self, *args, **kwargs):
                flush_called["n"] += 1
                raise AssertionError("flush() must not be called on bounded PNG IDAT decode")

            def __getattr__(self, name):
                return getattr(self._inner, name)

        with mock.patch.object(zlib, "decompressobj", side_effect=lambda *a, **kw: _NoFlushSpy(real_decompressobj(*a, **kw))):
            with self.assertRaises(sl.StudioError):
                r3d._verify_png_response(wrap(bomb_png), 256, 256, True, 16)
        self.assertEqual(flush_called["n"], 0)

        for bad_payload in [
            {**valid, "sha256": "0" * 64},
            {**valid, "width": 512},
            {**valid, "telemetry": {**valid["telemetry"], "blenderVersion": "5.2.0"}},
            {**valid, "telemetry": {**valid["telemetry"], "computeDevice": "METAL"}},
            {**valid, "imageBase64": valid["imageBase64"] + "\n"},
        ]:
            with self.assertRaises(sl.StudioError):
                r3d._verify_png_response(bad_payload, 256, 256, True, 16)

    def test_roundtrip_multipart_spend_holds_redirects_and_recovery(self):
        png = _make_png(256, 256, rgba=True)
        mode = {"status": 200, "png": png, "headers": {}, "body": b"", "ct": "", "calls": 0, "location": None}

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                pass

            def do_POST(self):
                mode["calls"] += 1
                length = int(self.headers.get("Content-Length", "0"))
                body = self.rfile.read(length)
                mode["headers"] = dict(self.headers)
                mode["ct"] = self.headers.get("Content-Type", "")
                mode["body"] = body
                if mode["status"] == 200:
                    img = mode["png"]
                    req_parts = _parse_multipart(mode["ct"], body)
                    req_spec = json.loads(req_parts["spec"][1].decode("utf-8"))
                    payload = json.dumps({
                        "imageBase64": base64.b64encode(img).decode("ascii"),
                        "sha256": hashlib.sha256(img).hexdigest(),
                        "width": req_spec["width"],
                        "height": req_spec["height"],
                        "channels": 4 if req_spec.get("transparentBackground") else 3,
                        "format": "png",
                        "telemetry": {
                            "gpuName": "NVIDIA L40S",
                            "computeDevice": "OPTIX",
                            "renderSeconds": 1.2,
                            "samples": req_spec["samples"],
                            "blenderVersion": "5.3.0",
                        },
                    }).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                elif mode["status"] == 302:
                    self.send_response(302)
                    self.send_header("Location", mode["location"])
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                else:
                    self.send_response(mode["status"])
                    self.send_header("Content-Length", "0")
                    self.end_headers()

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            ep = f"http://127.0.0.1:{srv.server_address[1]}"
            with open(os.path.join(self.proj, "refs", "spec_inferred.json"), "w", encoding="utf-8") as f:
                json.dump(
                    {
                        "width": 256,
                        "height": 256,
                        "samples": 16,
                        "transparentBackground": True,
                        "sleeves": [{"name": "front", "z0Frac": 0.25, "z1Frac": 0.70}],
                    },
                    f,
                )
            res = r3d.render_3d_modal(
                self.proj,
                endpoint=ep,
                mesh_rel="refs/bottle.obj.gz",
                spec_rel="refs/spec_inferred.json",
                out_rel="stills/twin_01.png",
                sleeve_textures=["0:albedo=refs/albedo.png"],
                meta_out_rel="stills/twin_01.meta.json",
                allow_loopback=True,
            )
            self.assertEqual((res["width"], res["height"], res["channels"]), (256, 256, 4))
            self.assertEqual(res["sha256"], hashlib.sha256(png).hexdigest())
            self.assertEqual(mode["headers"].get("Modal-Key"), r3d.MODAL_KEY_PLACEHOLDER)
            self.assertEqual(mode["headers"].get("Modal-Secret"), r3d.MODAL_SECRET_PLACEHOLDER)
            parts = _parse_multipart(mode["ct"], mode["body"])
            sent_spec = json.loads(parts["spec"][1].decode("utf-8"))
            self.assertEqual(sent_spec["meshFormat"], "obj.gz")
            self.assertEqual(parts["mesh"][0], "bottle.obj.gz")
            self.assertEqual(parts["sleeve_0_albedo"][0], "albedo.png")
            self.assertEqual(sl.read_spend_total_micro(self.proj), r3d.MODAL_GPU_STILL_COST_MICRO_USD)
            with open(os.path.join(self.proj, "stills", "twin_01.meta.json"), "r", encoding="utf-8") as f:
                sidecar_receipt = json.load(f)
            with open(os.path.join(self.proj, sl.SPEND_LOG_REL), "r", encoding="utf-8") as f:
                committed_row = json.loads(f.read().strip().splitlines()[-1])
            self.assertEqual(sidecar_receipt, res)
            self.assertEqual(committed_row["receipt"], res)
            self.assertEqual(committed_row["estimated_exposure_usd"], 0.15)
            self.assertEqual(committed_row["cost_basis"], "upper_bound_estimate")

            mode["status"] = 401
            with self.assertRaises(sl.StudioError):
                r3d.render_3d_modal(
                    self.proj,
                    endpoint=ep,
                    mesh_rel="refs/bottle.obj",
                    spec_rel="refs/spec.json",
                    out_rel="stills/twin_401.png",
                    allow_loopback=True,
                )
            self.assertEqual(sl.read_spend_total_micro(self.proj), r3d.MODAL_GPU_STILL_COST_MICRO_USD)

            mode["status"] = 422
            with self.assertRaises(sl.StudioError):
                r3d.render_3d_modal(
                    self.proj,
                    endpoint=ep,
                    mesh_rel="refs/bottle.obj",
                    spec_rel="refs/spec.json",
                    out_rel="stills/twin_422.png",
                    allow_loopback=True,
                )
            self.assertEqual(sl.read_spend_total_micro(self.proj), 2 * r3d.MODAL_GPU_STILL_COST_MICRO_USD)
            with open(os.path.join(self.proj, sl.SPEND_LOG_REL), "r", encoding="utf-8") as f:
                amb_row = json.loads(f.read().strip().splitlines()[-1])
            self.assertEqual(amb_row["status"], "ambiguous")
            self.assertEqual(amb_row["estimated_exposure_usd"], 0.15)
            self.assertEqual(amb_row["cost_basis"], "upper_bound_estimate")

            calls_before_dup = mode["calls"]
            with self.assertRaises(sl.StudioError) as dup_ctx:
                r3d.render_3d_modal(
                    self.proj,
                    endpoint=ep.upper() + "/",
                    mesh_rel="refs/bottle.obj",
                    spec_rel="refs/spec.json",
                    out_rel="stills/twin_422_retry.png",
                    allow_loopback=True,
                )
            self.assertEqual(mode["calls"], calls_before_dup)
            self.assertIn("res-", str(dup_ctx.exception))

            with open(os.path.join(self.proj, "refs", "spec_resdup.json"), "w", encoding="utf-8") as f:
                json.dump({"meshFormat": "obj", "width": 256, "height": 256, "samples": 20, "transparentBackground": True}, f)
            canon_ep, _ = r3d.validate_modal_endpoint("https://STUDIO--blender-cycles-render.modal.run:443/", allowed_host="studio--blender-cycles-render.modal.run")
            with open(os.path.join(self.proj, "refs", "bottle.obj"), "rb") as f:
                obj_bytes = f.read()
            norm_resdup = r3d._validate_and_normalize_spec({"meshFormat": "obj", "width": 256, "height": 256, "samples": 20, "transparentBackground": True}, "obj")
            resdup_digest = r3d._compute_request_digest(canon_ep, norm_resdup, obj_bytes, [])
            rid_resdup, _, _ = sl.reserve_still_spend(
                self.proj,
                cost_micro_usd=r3d.MODAL_GPU_STILL_COST_MICRO_USD,
                model="modal-blender-5.3.0",
                out_rel="stills/resdup_active.png",
                aspect_ratio="256x256",
                image_size="20spp",
                request_digest=resdup_digest,
                extra={"estimated_exposure_usd": 0.15, "cost_basis": "upper_bound_estimate"},
            )
            with open(os.path.join(self.proj, sl.SPEND_LOG_REL), "r", encoding="utf-8") as f:
                res_row = json.loads(f.read().strip().splitlines()[-1])
            self.assertEqual(res_row["estimated_exposure_usd"], 0.15)
            self.assertEqual(res_row["cost_basis"], "upper_bound_estimate")
            with self.assertRaises(sl.StudioError):
                r3d.render_3d_modal(
                    self.proj,
                    endpoint="https://studio--blender-cycles-render.modal.run",
                    allowed_host="studio--blender-cycles-render.modal.run",
                    mesh_rel="refs/bottle.obj",
                    spec_rel="refs/spec_resdup.json",
                    out_rel="stills/resdup_other.png",
                    dry_run=True,
                )
            sl.finalize_still_spend(self.proj, rid_resdup, status="released", actual_micro_usd=0)

            rid_legacy, _, _ = sl.reserve_still_spend(
                self.proj,
                cost_micro_usd=r3d.MODAL_GPU_STILL_COST_MICRO_USD,
                model="modal-blender-5.3.0",
                out_rel="stills/legacy_active.png",
                aspect_ratio="256x256",
                image_size="20spp",
                request_digest="a" * 64,
            )
            with self.assertRaises(sl.StudioError) as legacy_ctx:
                r3d.render_3d_modal(
                    self.proj,
                    endpoint="https://studio--blender-cycles-render.modal.run",
                    allowed_host="studio--blender-cycles-render.modal.run",
                    mesh_rel="refs/bottle.obj",
                    spec_rel="refs/spec_resdup.json",
                    out_rel="stills/after_legacy.png",
                    dry_run=True,
                )
            self.assertIn("pre-canonical request digest", str(legacy_ctx.exception))
            self.assertIn(rid_legacy, str(legacy_ctx.exception))
            sl.finalize_still_spend(self.proj, rid_legacy, status="released", actual_micro_usd=0)

            rid_legacy_nodig, _, _ = sl.reserve_still_spend(
                self.proj,
                cost_micro_usd=r3d.MODAL_GPU_STILL_COST_MICRO_USD,
                model="modal-blender-5.3.0",
                out_rel="stills/legacy_nodig_active.png",
                aspect_ratio="256x256",
                image_size="20spp",
            )
            with self.assertRaises(sl.StudioError) as nodig_ctx:
                r3d.render_3d_modal(
                    self.proj,
                    endpoint="https://studio--blender-cycles-render.modal.run",
                    allowed_host="studio--blender-cycles-render.modal.run",
                    mesh_rel="refs/bottle.obj",
                    spec_rel="refs/spec_resdup.json",
                    out_rel="stills/after_legacy_nodig.png",
                    dry_run=True,
                )
            self.assertIn(rid_legacy_nodig, str(nodig_ctx.exception))
            sl.finalize_still_spend(self.proj, rid_legacy_nodig, status="released", actual_micro_usd=0)

            rid_other_still, _, _ = sl.reserve_still_spend(
                self.proj,
                cost_micro_usd=10_000,
                model="gemini-test-still",
                out_rel="stills/unrelated_still.png",
                aspect_ratio="4:5",
                image_size="4K",
            )
            dry_after_other = r3d.render_3d_modal(
                self.proj,
                endpoint="https://studio--blender-cycles-render.modal.run",
                allowed_host="studio--blender-cycles-render.modal.run",
                mesh_rel="refs/bottle.obj",
                spec_rel="refs/spec_resdup.json",
                out_rel="stills/after_unrelated_still.png",
                dry_run=True,
            )
            self.assertTrue(dry_after_other["dry_run"])
            sl.finalize_still_spend(self.proj, rid_other_still, status="released", actual_micro_usd=0)

            with self.assertRaises(sl.StudioError):
                sl.reserve_still_spend(
                    self.proj,
                    cost_micro_usd=r3d.MODAL_GPU_STILL_COST_MICRO_USD,
                    model="modal-blender-5.3.0",
                    out_rel="stills/new_missing_parent/" + ("a" * 300) + ".png",
                    aspect_ratio="256x256",
                    image_size="16spp",
                )
            self.assertEqual(sl.read_spend_total_micro(self.proj), 2 * r3d.MODAL_GPU_STILL_COST_MICRO_USD)

            mode["status"] = 302
            mode["location"] = "http://[::1:bad/secret-token"
            with open(os.path.join(self.proj, "refs", "spec_redir.json"), "w", encoding="utf-8") as f:
                json.dump({"meshFormat": "obj", "width": 256, "height": 256, "samples": 24, "transparentBackground": True}, f)
            calls_before_redir = mode["calls"]
            with self.assertRaises(sl.StudioError) as redir_ctx:
                r3d.render_3d_modal(
                    self.proj,
                    endpoint=ep,
                    mesh_rel="refs/bottle.obj",
                    spec_rel="refs/spec_redir.json",
                    out_rel="stills/twin_redir.png",
                    allow_loopback=True,
                )
            self.assertEqual(mode["calls"], calls_before_redir + 1)
            self.assertNotIn("secret-token", str(redir_ctx.exception))
            self.assertNotIn("[::1:bad", str(redir_ctx.exception))

            rid_active, _, _ = sl.reserve_still_spend(
                self.proj,
                cost_micro_usd=r3d.MODAL_GPU_STILL_COST_MICRO_USD,
                model="modal-blender-5.3.0",
                out_rel="stills/other_render.png",
                aspect_ratio="256x256",
                image_size="16spp",
                extra_out_paths=("stills/shared.meta.json",),
            )
            calls_before_race = mode["calls"]
            with self.assertRaises(sl.StudioError):
                r3d.render_3d_modal(
                    self.proj,
                    endpoint=ep,
                    mesh_rel="refs/bottle.obj",
                    spec_rel="refs/spec_redir.json",
                    out_rel="stills/distinct.png",
                    meta_out_rel="stills/shared.meta.json",
                    overwrite=True,
                    allow_loopback=True,
                )
            self.assertEqual(mode["calls"], calls_before_race)
            sl.finalize_still_spend(self.proj, rid_active, status="released", actual_micro_usd=0)

            mode["status"] = 200
            with open(os.path.join(self.proj, "refs", "spec_metaerr.json"), "w", encoding="utf-8") as f:
                json.dump({"meshFormat": "obj", "width": 256, "height": 256, "samples": 32, "transparentBackground": True}, f)
            real_safe_write_text = sl.safe_write_text

            def fail_meta_write(proj_dir, rel_path, text, what="file", **kwargs):
                if rel_path == "stills/fail.meta.json":
                    raise sl.StudioError("injected meta write failure")
                return real_safe_write_text(proj_dir, rel_path, text, what=what, **kwargs)

            with mock.patch.object(sl, "safe_write_text", side_effect=fail_meta_write):
                with self.assertRaises(sl.StudioError) as meta_ctx:
                    r3d.render_3d_modal(
                        self.proj,
                        endpoint=ep,
                        mesh_rel="refs/bottle.obj",
                        spec_rel="refs/spec_metaerr.json",
                        out_rel="stills/committed_meta_fail.png",
                        meta_out_rel="stills/fail.meta.json",
                        allow_loopback=True,
                    )
            self.assertIn("Do not re-render", str(meta_ctx.exception))
            self.assertIn('"sha256"', str(meta_ctx.exception))
            self.assertTrue(os.path.exists(os.path.join(self.proj, "stills", "committed_meta_fail.png")))
            with open(os.path.join(self.proj, sl.SPEND_LOG_REL), "r", encoding="utf-8") as f:
                last_entry = json.loads(f.read().strip().splitlines()[-1])
            self.assertEqual(last_entry["status"], "committed")
            self.assertEqual(last_entry["receipt"]["sha256"], hashlib.sha256(png).hexdigest())

            with open(os.path.join(self.proj, "refs", "spec_metaonce.json"), "w", encoding="utf-8") as f:
                json.dump({"meshFormat": "obj", "width": 256, "height": 256, "samples": 34, "transparentBackground": True}, f)
            meta_once_calls = {"n": 0}

            def fail_meta_once(proj_dir, rel_path, text, what="file", **kwargs):
                if rel_path == "stills/meta_once.meta.json":
                    meta_once_calls["n"] += 1
                    if meta_once_calls["n"] == 1:
                        raise sl.StudioError("transient sidecar write error")
                return real_safe_write_text(proj_dir, rel_path, text, what=what, **kwargs)

            with mock.patch.object(sl, "safe_write_text", side_effect=fail_meta_once):
                mo_res = r3d.render_3d_modal(
                    self.proj,
                    endpoint=ep,
                    mesh_rel="refs/bottle.obj",
                    spec_rel="refs/spec_metaonce.json",
                    out_rel="stills/meta_once.png",
                    meta_out_rel="stills/meta_once.meta.json",
                    allow_loopback=True,
                )
            self.assertEqual(meta_once_calls["n"], 2)
            with open(os.path.join(self.proj, "stills", "meta_once.meta.json"), "r", encoding="utf-8") as f:
                self.assertEqual(json.load(f), mo_res)

            with open(os.path.join(self.proj, "refs", "spec_metanoreplay.json"), "w", encoding="utf-8") as f:
                json.dump({"meshFormat": "obj", "width": 256, "height": 256, "samples": 36, "transparentBackground": True}, f)
            meta_replay_writes = {"n": 0}
            fin_once = {"n": 0}
            real_fin_nr = sl.finalize_still_spend

            def track_meta_write(proj_dir, rel_path, text, what="file", **kwargs):
                if rel_path == "stills/meta_noreplay.meta.json":
                    meta_replay_writes["n"] += 1
                return real_safe_write_text(proj_dir, rel_path, text, what=what, **kwargs)

            def fail_fin_before_rename_once(proj_dir, rid_arg, **kwargs):
                fin_once["n"] += 1
                if fin_once["n"] == 1:
                    raise sl.StudioError("transient pre-rename ledger commit error")
                return real_fin_nr(proj_dir, rid_arg, **kwargs)

            with mock.patch.object(sl, "safe_write_text", side_effect=track_meta_write), mock.patch.object(
                sl, "finalize_still_spend", side_effect=fail_fin_before_rename_once
            ):
                nr_res = r3d.render_3d_modal(
                    self.proj,
                    endpoint=ep,
                    mesh_rel="refs/bottle.obj",
                    spec_rel="refs/spec_metanoreplay.json",
                    out_rel="stills/meta_noreplay.png",
                    meta_out_rel="stills/meta_noreplay.meta.json",
                    allow_loopback=True,
                )
            self.assertEqual(meta_replay_writes["n"], 1)
            self.assertEqual(fin_once["n"], 2)
            with open(os.path.join(self.proj, "stills", "meta_noreplay.meta.json"), "r", encoding="utf-8") as f:
                self.assertEqual(json.load(f), nr_res)
            with open(os.path.join(self.proj, sl.SPEND_LOG_REL), "r", encoding="utf-8") as f:
                nr_row = json.loads(f.read().strip().splitlines()[-1])
            self.assertEqual(nr_row["cumulative_usd"], nr_res["cumulative_usd"])

            for ov_idx, ov_flag in enumerate((False, True)):
                meta_subdir = os.path.join(self.proj, "stills", f"meta_ds_{ov_idx}")
                os.makedirs(meta_subdir, exist_ok=True)
                subdir_stat = os.stat(meta_subdir)
                subdir_key = (subdir_stat.st_dev, subdir_stat.st_ino)
                spec_name = f"refs/spec_metadirsync_{ov_idx}.json"
                with open(os.path.join(self.proj, spec_name), "w", encoding="utf-8") as f:
                    json.dump(
                        {"meshFormat": "obj", "width": 256, "height": 256, "samples": 37 + ov_idx * 20, "transparentBackground": True},
                        f,
                    )
                real_fsync = os.fsync
                real_renameat2 = sl._renameat2
                real_replace = os.replace
                sync_inodes = []
                meta_renames = {"n": 0}
                meta_leaf = f"meta_dirsync_{ov_idx}.meta.json"

                def spy_fsync(fd):
                    st = os.fstat(fd)
                    key = (st.st_dev, st.st_ino)
                    if key == subdir_key:
                        sync_inodes.append(key)
                        if len(sync_inodes) == 1:
                            raise OSError(errno.EIO, "injected sidecar dir EIO")
                    return real_fsync(fd)

                def spy_renameat2(src_fd, src_name, dst_fd, dst_name, flags):
                    if dst_name == meta_leaf:
                        meta_renames["n"] += 1
                    return real_renameat2(src_fd, src_name, dst_fd, dst_name, flags)

                def spy_replace(src, dst, **kwargs):
                    if dst == meta_leaf:
                        meta_renames["n"] += 1
                    return real_replace(src, dst, **kwargs)

                with mock.patch.object(os, "fsync", side_effect=spy_fsync), mock.patch.object(
                    sl, "_renameat2", side_effect=spy_renameat2
                ), mock.patch.object(os, "replace", side_effect=spy_replace):
                    mds_res = r3d.render_3d_modal(
                        self.proj,
                        endpoint=ep,
                        mesh_rel="refs/bottle.obj",
                        spec_rel=spec_name,
                        out_rel=f"stills/meta_dirsync_{ov_idx}.png",
                        meta_out_rel=f"stills/meta_ds_{ov_idx}/{meta_leaf}",
                        overwrite=ov_flag,
                        allow_loopback=True,
                    )
                self.assertEqual(meta_renames["n"], 1)
                self.assertEqual(sync_inodes, [subdir_key, subdir_key])
                with open(os.path.join(meta_subdir, meta_leaf), "r", encoding="utf-8") as f:
                    self.assertEqual(json.load(f), mds_res)

            real_project_lock = sl.project_lock
            lock_once = {"tripped": False}
            with open(os.path.join(self.proj, "refs", "spec_lockonce.json"), "w", encoding="utf-8") as f:
                json.dump({"meshFormat": "obj", "width": 256, "height": 256, "samples": 62, "transparentBackground": True}, f)

            def fail_lock_once_after_png(pdir):
                if not lock_once["tripped"] and os.path.exists(os.path.join(self.proj, "stills", "lock_once.png")):
                    lock_once["tripped"] = True
                    raise OSError(errno.ENOLCK, "transient ENOLCK")
                return real_project_lock(pdir)

            with mock.patch.object(sl, "project_lock", side_effect=fail_lock_once_after_png):
                lo_res = r3d.render_3d_modal(
                    self.proj,
                    endpoint=ep,
                    mesh_rel="refs/bottle.obj",
                    spec_rel="refs/spec_lockonce.json",
                    out_rel="stills/lock_once.png",
                    allow_loopback=True,
                )
            self.assertTrue(lock_once["tripped"])
            self.assertEqual(lo_res["sha256"], hashlib.sha256(png).hexdigest())

            with open(os.path.join(self.proj, "refs", "spec_lockalways.json"), "w", encoding="utf-8") as f:
                json.dump({"meshFormat": "obj", "width": 256, "height": 256, "samples": 66, "transparentBackground": True}, f)
            lock_always_calls = {"n": 0}

            def fail_lock_always_after_png(pdir):
                if os.path.exists(os.path.join(self.proj, "stills", "lock_always.png")):
                    lock_always_calls["n"] += 1
                    raise OSError(errno.ENOLCK, "persistent ENOLCK")
                return real_project_lock(pdir)

            with mock.patch.object(sl, "project_lock", side_effect=fail_lock_always_after_png):
                with self.assertRaises(sl.StudioError) as la_ctx:
                    r3d.render_3d_modal(
                        self.proj,
                        endpoint=ep,
                        mesh_rel="refs/bottle.obj",
                        spec_rel="refs/spec_lockalways.json",
                        out_rel="stills/lock_always.png",
                        allow_loopback=True,
                    )
            self.assertEqual(lock_always_calls["n"], 2)
            self.assertIn("Do not re-render", str(la_ctx.exception))
            self.assertIn("res-", str(la_ctx.exception))
            self.assertIn(hashlib.sha256(png).hexdigest(), str(la_ctx.exception))
            with open(os.path.join(self.proj, sl.SPEND_LOG_REL), "r", encoding="utf-8") as f:
                la_rid = json.loads(f.read().strip().splitlines()[-1])["reservation_id"]
            sl.finalize_still_spend(self.proj, la_rid, status="released", actual_micro_usd=0)

            with open(os.path.join(self.proj, "refs", "spec_lockkb.json"), "w", encoding="utf-8") as f:
                json.dump({"meshFormat": "obj", "width": 256, "height": 256, "samples": 68, "transparentBackground": True}, f)
            lock_kb_calls = {"n": 0}

            def fail_lock_kb_after_png(pdir):
                if os.path.exists(os.path.join(self.proj, "stills", "lock_kb.png")):
                    lock_kb_calls["n"] += 1
                    raise KeyboardInterrupt("operator cancel")
                return real_project_lock(pdir)

            with mock.patch.object(sl, "project_lock", side_effect=fail_lock_kb_after_png):
                with self.assertRaises(sl.StudioError) as kb_ctx:
                    r3d.render_3d_modal(
                        self.proj,
                        endpoint=ep,
                        mesh_rel="refs/bottle.obj",
                        spec_rel="refs/spec_lockkb.json",
                        out_rel="stills/lock_kb.png",
                        allow_loopback=True,
                    )
            self.assertEqual(lock_kb_calls["n"], 1)
            self.assertIn("Do not re-render", str(kb_ctx.exception))
            self.assertIn("res-", str(kb_ctx.exception))
            with open(os.path.join(self.proj, sl.SPEND_LOG_REL), "r", encoding="utf-8") as f:
                kb_rid = json.loads(f.read().strip().splitlines()[-1])["reservation_id"]
            sl.finalize_still_spend(self.proj, kb_rid, status="released", actual_micro_usd=0)

            rep_subdir = os.path.join(self.proj, "stills", "meta_ds_replace")
            rep_backup = os.path.join(self.proj, "stills", "meta_ds_replace_old")
            os.makedirs(rep_subdir, exist_ok=True)
            rep_orig_stat = os.stat(rep_subdir)
            rep_orig_key = (rep_orig_stat.st_dev, rep_orig_stat.st_ino)
            rep_state = {"new_key": None, "synced_keys": []}
            real_fsync_rep = os.fsync
            with open(os.path.join(self.proj, "refs", "spec_metareplace.json"), "w", encoding="utf-8") as f:
                json.dump({"meshFormat": "obj", "width": 256, "height": 256, "samples": 70, "transparentBackground": True}, f)

            def spy_fsync_replace(fd):
                st = os.fstat(fd)
                key = (st.st_dev, st.st_ino)
                if key == rep_orig_key and rep_state["new_key"] is None:
                    rep_state["synced_keys"].append(key)
                    os.rename(rep_subdir, rep_backup)
                    os.mkdir(rep_subdir)
                    nst = os.stat(rep_subdir)
                    rep_state["new_key"] = (nst.st_dev, nst.st_ino)
                    raise OSError(errno.EIO, "injected sidecar dir EIO before dir replacement")
                if rep_state["new_key"] is not None and key == rep_state["new_key"]:
                    rep_state["synced_keys"].append(key)
                return real_fsync_rep(fd)

            with mock.patch.object(os, "fsync", side_effect=spy_fsync_replace):
                with self.assertRaises(sl.StudioError) as rep_ctx:
                    r3d.render_3d_modal(
                        self.proj,
                        endpoint=ep,
                        mesh_rel="refs/bottle.obj",
                        spec_rel="refs/spec_metareplace.json",
                        out_rel="stills/meta_ds_replace.png",
                        meta_out_rel="stills/meta_ds_replace/receipt.meta.json",
                        allow_loopback=True,
                    )
            self.assertIsNotNone(rep_state["new_key"])
            self.assertNotIn(rep_state["new_key"], rep_state["synced_keys"])
            self.assertIn("Do not re-render", str(rep_ctx.exception))
            self.assertIn("replaced concurrently", str(rep_ctx.exception))

            with open(os.path.join(self.proj, "refs", "spec_rereadkb.json"), "w", encoding="utf-8") as f:
                json.dump({"meshFormat": "obj", "width": 256, "height": 256, "samples": 72, "transparentBackground": True}, f)
            rr_fin_calls = {"n": 0}
            rr_reread_tripped = {"done": False}
            real_read_rr = sl._read_spend_entries_locked

            def fail_fin_eio(proj_dir, rid_arg, **kwargs):
                rr_fin_calls["n"] += 1
                raise OSError(errno.EIO, "injected finalize EIO")

            def interrupt_on_reread(*args, **kwargs):
                if rr_fin_calls["n"] == 1 and not rr_reread_tripped["done"]:
                    rr_reread_tripped["done"] = True
                    raise KeyboardInterrupt("cancel during recovery reread")
                return real_read_rr(*args, **kwargs)

            with mock.patch.object(sl, "finalize_still_spend", side_effect=fail_fin_eio), mock.patch.object(
                sl, "_read_spend_entries_locked", side_effect=interrupt_on_reread
            ):
                with self.assertRaises(sl.StudioError) as rr_kb_ctx:
                    r3d.render_3d_modal(
                        self.proj,
                        endpoint=ep,
                        mesh_rel="refs/bottle.obj",
                        spec_rel="refs/spec_rereadkb.json",
                        out_rel="stills/reread_kb.png",
                        allow_loopback=True,
                    )
            self.assertEqual(rr_fin_calls["n"], 1)
            self.assertTrue(rr_reread_tripped["done"])
            rr_msg = str(rr_kb_ctx.exception)
            self.assertIn("Do not re-render", rr_msg)
            self.assertIn("stills/reread_kb.png", rr_msg)
            self.assertIn(hashlib.sha256(png).hexdigest(), rr_msg)
            self.assertIn("res-", rr_msg)
            self.assertIn("receipt=", rr_msg)
            with open(os.path.join(self.proj, sl.SPEND_LOG_REL), "r", encoding="utf-8") as f:
                rr_kb_rid = json.loads(f.read().strip().splitlines()[-1])["reservation_id"]
            sl.finalize_still_spend(self.proj, rr_kb_rid, status="released", actual_micro_usd=0)

            with open(os.path.join(self.proj, "refs", "spec_metacap2.json"), "w", encoding="utf-8") as f:
                json.dump({"meshFormat": "obj", "width": 256, "height": 256, "samples": 38, "transparentBackground": True}, f)
            meta_cap_calls = {"n": 0}
            fin_cap_calls = {"n": 0}

            def fail_meta_cap(proj_dir, rel_path, text, what="file", **kwargs):
                if rel_path == "stills/meta_cap2.meta.json":
                    meta_cap_calls["n"] += 1
                    raise sl.StudioError("persistent sidecar failure")
                return real_safe_write_text(proj_dir, rel_path, text, what=what, **kwargs)

            def fail_fin_cap_once(proj_dir, rid_arg, **kwargs):
                fin_cap_calls["n"] += 1
                if fin_cap_calls["n"] == 1:
                    raise sl.StudioError("transient pre-rename ledger commit error")
                return real_fin_nr(proj_dir, rid_arg, **kwargs)

            with mock.patch.object(sl, "safe_write_text", side_effect=fail_meta_cap), mock.patch.object(
                sl, "finalize_still_spend", side_effect=fail_fin_cap_once
            ):
                with self.assertRaises(sl.StudioError) as mc_ctx:
                    r3d.render_3d_modal(
                        self.proj,
                        endpoint=ep,
                        mesh_rel="refs/bottle.obj",
                        spec_rel="refs/spec_metacap2.json",
                        out_rel="stills/meta_cap2.png",
                        meta_out_rel="stills/meta_cap2.meta.json",
                        allow_loopback=True,
                    )
            self.assertEqual(meta_cap_calls["n"], 2)
            self.assertEqual(fin_cap_calls["n"], 2)
            self.assertIn("Do not re-render", str(mc_ctx.exception))
            with open(os.path.join(self.proj, sl.SPEND_LOG_REL), "r", encoding="utf-8") as f:
                mc_row = json.loads(f.read().strip().splitlines()[-1])
            self.assertEqual(mc_row["status"], "committed")
            self.assertEqual(mc_row["cumulative_usd"], mc_row["receipt"]["cumulative_usd"])

            total_before_rb = sl.read_spend_total_micro(self.proj)
            real_save_json = sl.safe_save_json
            save_calls = {"n": 0}

            def fail_after_rename_once(proj_dir, rel_path, data, **kwargs):
                save_calls["n"] += 1
                real_save_json(proj_dir, rel_path, data, **kwargs)
                if save_calls["n"] == 1:
                    raise sl.StudioError("injected dir fsync error after rename")

            with mock.patch.object(sl, "safe_save_json", side_effect=fail_after_rename_once):
                with self.assertRaises(sl.StudioError) as rb_ctx:
                    sl.reserve_still_spend(
                        self.proj,
                        cost_micro_usd=r3d.MODAL_GPU_STILL_COST_MICRO_USD,
                        model="modal-blender-5.3.0",
                        out_rel="stills/rollback_slot.png",
                        aspect_ratio="256x256",
                        image_size="16spp",
                    )
            self.assertIn("rolled back", str(rb_ctx.exception))
            self.assertEqual(sl.read_spend_total_micro(self.proj), total_before_rb)

            def fail_save_always_after_rename(proj_dir, rel_path, data, **kwargs):
                if save_calls["n"] == 2:
                    real_save_json(proj_dir, rel_path, data, **kwargs)
                save_calls["n"] += 1
                raise sl.StudioError("persistent disk error")

            with mock.patch.object(sl, "safe_save_json", side_effect=fail_save_always_after_rename):
                with self.assertRaises(sl.StudioError) as rb_keep_ctx:
                    sl.reserve_still_spend(
                        self.proj,
                        cost_micro_usd=r3d.MODAL_GPU_STILL_COST_MICRO_USD,
                        model="modal-blender-5.3.0",
                        out_rel="stills/rollback_keep.png",
                        aspect_ratio="256x256",
                        image_size="16spp",
                    )
            self.assertIn("conservative row", str(rb_keep_ctx.exception))
            self.assertEqual(sl.read_spend_total_micro(self.proj), total_before_rb + r3d.MODAL_GPU_STILL_COST_MICRO_USD)
            with open(os.path.join(self.proj, sl.SPEND_LOG_REL), "r", encoding="utf-8") as f:
                kept_rid = json.loads(f.read().strip().splitlines()[-1])["reservation_id"]
            sl.finalize_still_spend(self.proj, kept_rid, status="released", actual_micro_usd=0)

            mode["status"] = 200
            with open(os.path.join(self.proj, "refs", "spec_commitsync.json"), "w", encoding="utf-8") as f:
                json.dump({"meshFormat": "obj", "width": 256, "height": 256, "samples": 48, "transparentBackground": True}, f)
            real_finalize = sl.finalize_still_spend

            def fail_after_commit_rename(proj_dir, rid_arg, **kwargs):
                real_finalize(proj_dir, rid_arg, **kwargs)
                raise sl.StudioError("post-commit dir fsync error")

            with mock.patch.object(sl, "finalize_still_spend", side_effect=fail_after_commit_rename):
                with self.assertRaises(sl.StudioError) as cs_ctx:
                    r3d.render_3d_modal(
                        self.proj,
                        endpoint=ep,
                        mesh_rel="refs/bottle.obj",
                        spec_rel="refs/spec_commitsync.json",
                        out_rel="stills/commit_sync_err.png",
                        allow_loopback=True,
                    )
            self.assertIn("already committed", str(cs_ctx.exception))
            self.assertIn("Do not re-render", str(cs_ctx.exception))
            with open(os.path.join(self.proj, sl.SPEND_LOG_REL), "r", encoding="utf-8") as f:
                cs_row = json.loads(f.read().strip().splitlines()[-1])
            self.assertEqual(cs_row["status"], "committed")
            self.assertEqual(cs_row["receipt"]["sha256"], hashlib.sha256(png).hexdigest())

            with open(os.path.join(self.proj, "refs", "spec_dirsync.json"), "w", encoding="utf-8") as f:
                json.dump({"meshFormat": "obj", "width": 256, "height": 256, "samples": 56, "transparentBackground": True}, f)
            real_write_fd_atomic = sl._write_fd_atomic

            def fail_png_dir_sync(*args, **kwargs):
                on_renamed = kwargs.get("on_renamed")
                if args[1] == "png_dirsync_err.png":
                    res_w = real_write_fd_atomic(*args, **kwargs)
                    if on_renamed is not None:
                        raise sl.StudioError("injected parent dir fsync failure after PNG rename")
                    return res_w
                return real_write_fd_atomic(*args, **kwargs)

            with mock.patch.object(sl, "_write_fd_atomic", side_effect=fail_png_dir_sync):
                with self.assertRaises(sl.StudioError) as ds_ctx:
                    r3d.render_3d_modal(
                        self.proj,
                        endpoint=ep,
                        mesh_rel="refs/bottle.obj",
                        spec_rel="refs/spec_dirsync.json",
                        out_rel="stills/png_dirsync_err.png",
                        allow_loopback=True,
                    )
            self.assertIn("Do not re-render", str(ds_ctx.exception))
            self.assertIn(hashlib.sha256(png).hexdigest(), str(ds_ctx.exception))
            self.assertTrue(os.path.exists(os.path.join(self.proj, "stills", "png_dirsync_err.png")))
            with open(os.path.join(self.proj, sl.SPEND_LOG_REL), "r", encoding="utf-8") as f:
                ds_row = json.loads(f.read().strip().splitlines()[-1])
            self.assertEqual(ds_row["status"], "committed")
            self.assertEqual(ds_row["receipt"]["sha256"], hashlib.sha256(png).hexdigest())

            with open(os.path.join(self.proj, "refs", "spec_readretry.json"), "w", encoding="utf-8") as f:
                json.dump({"meshFormat": "obj", "width": 256, "height": 256, "samples": 60, "transparentBackground": True}, f)
            real_read_entries = sl._read_spend_entries_locked
            read_state = {"tripped": False}

            def transient_read_once(*args, **kwargs):
                if not read_state["tripped"] and os.path.exists(os.path.join(self.proj, "stills", "read_retry_ok.png")):
                    read_state["tripped"] = True
                    raise sl.StudioError("transient post-pub ledger read error")
                return real_read_entries(*args, **kwargs)

            with mock.patch.object(sl, "_read_spend_entries_locked", side_effect=transient_read_once):
                retry_res = r3d.render_3d_modal(
                    self.proj,
                    endpoint=ep,
                    mesh_rel="refs/bottle.obj",
                    spec_rel="refs/spec_readretry.json",
                    out_rel="stills/read_retry_ok.png",
                    allow_loopback=True,
                )
            self.assertTrue(read_state["tripped"])
            self.assertEqual(retry_res["sha256"], hashlib.sha256(png).hexdigest())
            with open(os.path.join(self.proj, sl.SPEND_LOG_REL), "r", encoding="utf-8") as f:
                rr_row = json.loads(f.read().strip().splitlines()[-1])
            self.assertEqual(rr_row["status"], "committed")

            mode["status"] = 500
            with open(os.path.join(self.proj, "refs", "spec_settleerr.json"), "w", encoding="utf-8") as f:
                json.dump({"meshFormat": "obj", "width": 256, "height": 256, "samples": 40, "transparentBackground": True}, f)
            with mock.patch.object(sl, "finalize_still_spend", side_effect=sl.StudioError("ledger locked")):
                with self.assertRaises(sl.StudioError) as settle_ctx:
                    r3d.render_3d_modal(
                        self.proj,
                        endpoint=ep,
                        mesh_rel="refs/bottle.obj",
                        spec_rel="refs/spec_settleerr.json",
                        out_rel="stills/settle_err.png",
                        allow_loopback=True,
                    )
            self.assertIn("failed to settle reservation", str(settle_ctx.exception))
            self.assertIn("res-", str(settle_ctx.exception))
        finally:
            srv.shutdown()
            srv.server_close()


if __name__ == "__main__":
    unittest.main()
