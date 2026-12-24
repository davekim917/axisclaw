#!/usr/bin/env python3
"""
End-to-end and negative tests for the social-content-studio scripts.

Every fixture is invented (Solara Botanicals / Solara Citrus Spritz) and every
media file is synthesized by ffmpeg into a temp dir at test time; nothing binary
is committed. Scripts run as subprocesses with a scrubbed environment, exactly as
an agent runs them.

Run: python3 -m unittest discover -s container/skills/social-content-studio/scripts -p 'test_*.py' -v
"""
import base64
import contextlib
import errno
import hashlib
import http.client
import http.server
import io
import json
import math
import os
import re
import select
import shlex
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import shutil
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import studio_lib as sl  # noqa: E402

BRAND = "Solara Botanicals"
PRODUCT = "Solara Citrus Spritz"
SLUG = "solara-citrus-spritz-launch"
SENTINEL = "AUTHOR-ONLY-SENTINEL-7Q2"
ASK = ("Make a 8-second vertical Reel for the Solara Citrus Spritz launch: the can hitting ice,\n"
       "real label, one line of VO. No talking heads.")
W, H, FPS, DUR = 1080, 1920, 30, 8.0
CAND = "out/candidate-v1.mp4"
ORIGIN = {"destination": "studio-chat", "thread": "1700000000.000100", "thread_key": f"studio-{'solara-citrus-spritz-launch'}"}
ORIGIN_ARGS = ["--destination", ORIGIN["destination"], "--thread", ORIGIN["thread"]]
ANIMATIC = "animatic/animatic-v1.mp4"
OVERLAY_ROOT = "1303 1127 0:57 / / rw,relatime - overlay overlay rw,lowerdir=1/fs:2/fs,upperdir=3/fs,workdir=3/work"
ENC_V = ["-c:v", "libx264", "-preset", "ultrafast", "-crf", "30", "-pix_fmt", "yuv420p", "-threads", "2"]
ENC_A = ["-c:a", "aac", "-b:a", "128k", "-ar", "48000"]


def mountinfo(path, *mounts):
    """Write a /proc/self/mountinfo in the kernel's format: the container root overlay plus (mount_point, fstype, opts)."""
    lines = [OVERLAY_ROOT]
    for i, (mp, fstype, opts) in enumerate(mounts):
        lines.append(f"{1400 + i} 1303 253:3 /srv/data {mp.replace(' ', chr(92) + '040')} {opts},relatime - {fstype} /dev/vda3 rw")
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    return path


class SecondaryIoTrap:
    """A FIFO and a loopback listener that record whether anything opened them."""

    def __init__(self, fifo):
        self.fifo = fifo
        os.mkfifo(fifo)
        self.srv = socket.socket()
        self.srv.bind(("127.0.0.1", 0))
        self.srv.listen(8)
        self.port = self.srv.getsockname()[1]

    def watch(self, fn):
        """Run fn() while polling the FIFO for a reader; return (fn result, fifo opened, connections)."""
        opened, stop = [], threading.Event()

        def poll():
            while not stop.is_set():
                try:
                    os.close(os.open(self.fifo, os.O_WRONLY | os.O_NONBLOCK))
                    opened.append(True)
                except OSError:
                    pass
                time.sleep(0.005)
        t = threading.Thread(target=poll)
        t.start()
        try:
            result = fn()
        finally:
            stop.set()
            t.join()
        conns = 0
        while select.select([self.srv], [], [], 0.1)[0]:
            self.srv.accept()[0].close()
            conns += 1
        return result, bool(opened), conns

    def close(self):
        self.srv.close()


def tone(amp, freq, dur):
    return f"aevalsrc={amp}*sin(2*PI*{freq}*t)|{amp}*sin(2*PI*{freq}*t):s=48000:d={dur}"


def ffmpeg(*args):
    subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", *args], check=True,
                   stdin=subprocess.DEVNULL)


def make_candidate(path, w=W, h=H, dur=DUR, audio=True, mute=None, freeze=None):
    """testsrc2 motion + steady -14.7 LUFS stereo tone. mute=(a, b) zeroes audio; freeze=(a, b) holds one frame."""
    if freeze:
        a, b = freeze
        n = int(round((b - a) * FPS))
        src = f"testsrc2=s={w}x{h}:r={FPS}"
        graph = (f"{src}:d={a},fps={FPS}[p0];{src}:d=0.5,trim=end_frame=1,loop=loop={n - 1}:size=1:start=0,"
                 f"setpts=N/{FPS}/TB,fps={FPS}[p1];{src}:d={dur - b},fps={FPS}[p2];[p0][p1][p2]concat=n=3[v]")
        cmd = ["-filter_complex", graph]
        vmap = ["-map", "[v]"]
    else:
        cmd = ["-f", "lavfi", "-i", f"testsrc2=s={w}x{h}:r={FPS}:d={dur}"]
        vmap = ["-map", "0:v"]
    if audio:
        cmd += ["-f", "lavfi", "-i", tone(0.2, 440, dur)]
        amap = ["-map", f"{0 if freeze else 1}:a"]
        if mute:
            amap += ["-af", f"volume=enable='between(t,{mute[0]},{mute[1]})':volume=0"]
        ffmpeg(*cmd, *vmap, *amap, *ENC_V, *ENC_A, "-t", str(dur), path)
    else:
        ffmpeg(*cmd, *vmap, *ENC_V, "-an", "-t", str(dur), path)


class Studio:
    """Runs the scripts as an agent would: subprocess, scrubbed env, temp HOME."""

    def __init__(self, home):
        self.env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": home, "LC_ALL": "C.UTF-8"}

    def run(self, script, *args):
        return subprocess.run([sys.executable, os.path.join(HERE, script), *map(str, args)],
                              env=self.env, stdin=subprocess.DEVNULL, capture_output=True, text=True)

    def ok(self, script, *args):
        p = self.run(script, *args)
        if p.returncode != 0:
            raise AssertionError(f"{script} {args} exited {p.returncode}\nSTDOUT:\n{p.stdout}\nSTDERR:\n{p.stderr}")
        return p


def baseline_shots():
    return [
        {"id": "s01", "duration_s": 2, "framing": "ws", "eyeline": "insert", "transition_in": "hard_cut",
         "action": "The can drops into crushed ice", "engine": "kling-v3", "caption": "Cold-pressed citrus.",
         "still_path": "stills/s01.png", "notes": SENTINEL},
        {"id": "s02", "duration_s": 2, "framing": "cu", "eyeline": "insert", "transition_in": "match_cut",
         "action": "Condensation runs down the label", "engine": "kling-v3", "still_path": "stills/s02.png"},
        {"id": "s03", "duration_s": 2, "framing": "macro", "eyeline": "insert", "transition_in": "j_cut",
         "action": "Bubbles rise past the real-plate label", "engine": "seedance-2", "speaker": "VO",
         "dialogue": "Bright, dry, done.", "audio_path": "audio/s03-vo.wav", "still_path": "stills/s03.png"},
        {"id": "s04", "duration_s": 2, "framing": "insert", "eyeline": "insert", "transition_in": "hard_cut",
         "action": "Hero pack shot, real label composite", "engine": "real-plate-composite", "generated": False,
         "caption": "Solara Citrus Spritz — it's 100% 'real': no %{tricks}", "still_path": "stills/s04.png"},
    ]


def read_json(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def write_json(path, data):
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)


def edit_json(path, fn):
    data = read_json(path)
    fn(data)
    write_json(path, data)


def probe(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-print_format", "json", "-show_format", "-show_streams", path],
                         check=True, capture_output=True, text=True).stdout
    return json.loads(out)


def pixel(path, t, x, y):
    """The (r, g, b) of one decoded pixel of the frame at t seconds."""
    raw = subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-ss", f"{t}", "-i", path, "-frames:v", "1",
                          "-vf", f"format=rgb24,crop=1:1:{x}:{y}", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
                         check=True, capture_output=True, stdin=subprocess.DEVNULL).stdout
    return tuple(raw[:3])


def image_pixel(path, x, y):
    """The (r, g, b) of one decoded pixel of a still image."""
    raw = subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-i", path, "-frames:v", "1",
                          "-vf", f"format=rgb24,crop=1:1:{x}:{y}", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
                         check=True, capture_output=True, stdin=subprocess.DEVNULL).stdout
    return tuple(raw[:3])


def send_file_calls(stdout):
    return [json.loads(line.split(" ", 1)[1]) for line in stdout.splitlines() if line.startswith("SEND_FILE ")]


def review_doc(rnd, verdict, video, sha, auto_kill=(), *, project=None, policy_id=None, sheet_sha=None):
    if sheet_sha is None:
        if project is not None:
            sheet_sha = read_json(os.path.join(project, sl.preflight_report_rel(sha)))["safezone_sheet_sha256"]
        else:
            sheet_sha = "0" * 64
    return {
        "schema_version": 1, "round": rnd, "verdict": verdict, "video_path": video, "video_sha256": sha,
        "safe_zone_policy_id": sl.safe_zone_policy_id() if policy_id is None else policy_id,
        "safezone_sheet_sha256": sheet_sha,
        "critic": {"runtime": "agy", "model": "test-critic", "fresh_context": True},
        "playback": {"watched_natively": True, "audio_heard": True, "full_plays": 2},
        "auto_kill": list(auto_kill), "summary": "fixture review",
    }


class StudioTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        for tool in ("ffmpeg", "ffprobe"):
            if shutil.which(tool) is None:
                raise RuntimeError(f"{tool} is required for these tests (apt-get install ffmpeg)")
        cls.tmp = os.path.realpath(tempfile.mkdtemp(prefix="studio-test-"))
        cls.studio = Studio(os.path.join(cls.tmp, "home"))
        os.makedirs(os.path.join(cls.tmp, "home"))
        cls.root = os.path.join(cls.tmp, "projects")
        cls.flow = {}
        cls.base = cls._build_production_project(SLUG)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    @classmethod
    def _build_production_project(cls, slug):
        st, flow = cls.studio, cls.flow
        cls.brand_context = os.path.join(cls.tmp, "brand", "solara-style-guide.md")
        os.makedirs(os.path.dirname(cls.brand_context))
        with open(cls.brand_context, "w", encoding="utf-8") as f:
            f.write("# Solara Botanicals style guide\nLow-key light, real citrus, no glow cards.\n")
        cls.context_root = os.path.dirname(cls.brand_context)
        flow["init"] = st.ok("init_project.py", "--slug", slug, "--brand", BRAND, "--product", PRODUCT,
                             "--format", "product-stunt", "--root", cls.root, "--brand-context", cls.brand_context,
                             "--approved-context-root", cls.context_root)
        p = os.path.join(cls.root, slug)
        brief = os.path.join(p, "brief.md")
        with open(brief, encoding="utf-8") as f:
            text = f.read()
        text = text.replace(sl.ASK_PLACEHOLDER, ASK).replace("## 5. Working Notes (never sent to the critic)\n\n-",
                                                            f"## 5. Working Notes (never sent to the critic)\n\n- {SENTINEL}")
        with open(brief, "w", encoding="utf-8") as f:
            f.write(text)
        for i, color in enumerate(["0xE8A33D", "0xF2C14E", "0x4F9D69", "0x1F3A5F"], start=1):
            ffmpeg("-f", "lavfi", "-i", f"color=c={color}:s={W}x{H}", "-frames:v", "1", os.path.join(p, "stills", f"s0{i}.png"))
        ffmpeg("-f", "lavfi", "-i", "color=c=0xF2C14E:s=800x1200", "-frames:v", "1", os.path.join(p, "refs", "spritz-front.png"))
        ffmpeg("-f", "lavfi", "-i", tone(0.2, 220, 1.5), os.path.join(p, "audio", "s03-vo.wav"))
        ffmpeg("-f", "lavfi", "-i", tone(0.08, 330, DUR), os.path.join(p, "audio", "bed.wav"))

        def set_shots(s):
            s["shots"] = baseline_shots()
            s["music_bed"] = "audio/bed.wav"
        edit_json(os.path.join(p, "shotlist.json"), set_shots)

        st.ok("gate.py", "approve-script", p, "--by", "Test Lead", "--note", SENTINEL, *ORIGIN_ARGS)
        flow["animatic"] = st.ok("build_animatic.py", p, "--safezones")
        animatic = os.path.join(p, ANIMATIC)
        flow["animatic_path"] = animatic
        flow["animatic_preflight"] = st.run("preflight_cut.py", p, ANIMATIC, "--animatic-mode")
        cls.show_animatic(p)
        st.ok("gate.py", "approve-animatic", p, "--animatic", ANIMATIC, "--sha256", sl.sha256_file(animatic),
              "--by", "Test Lead")
        st.ok("gate.py", "start-production", p, "--estimated-spend-usd", "12", "--by", "Test Producer")
        make_candidate(os.path.join(p, "out", "candidate-v1.mp4"))
        return p

    @classmethod
    def show_animatic(cls, p, *sheet):
        """Run prepare-send for the project's animatic, as the dispatcher does before sending it."""
        r = cls.studio.ok("gate.py", "prepare-send", p, "--kind", "animatic", "--file", ANIMATIC,
                          "--expected-sha256", sl.sha256_file(os.path.join(p, ANIMATIC)), *sheet)
        return send_file_calls(r.stdout)

    # --- helpers -----------------------------------------------------------

    def copy_base(self, name):
        dst = os.path.join(self.tmp, "copies", name)
        shutil.copytree(self.base, dst)
        return dst

    def candidate(self, p):
        return os.path.join(p, CAND)

    def preflight(self, p, video, *flags):
        proc = self.studio.run("preflight_cut.py", p, video, *flags)
        animatic = "--animatic-mode" in flags
        rep_path = os.path.join(p, sl.preflight_report_rel(sl.sha256_file(os.path.join(p, video)), animatic_mode=animatic))
        self.assertTrue(os.path.isfile(rep_path), proc.stdout + proc.stderr)
        rep = read_json(rep_path)
        failed = {c["id"] for c in rep["checks"] if c["status"] == "fail"}
        return proc, rep, failed

    def assert_fails_only(self, p, video, expected, *flags):
        proc, rep, failed = self.preflight(p, video, *flags)
        self.assertEqual(proc.returncode, 1, proc.stdout)
        self.assertEqual(rep["status"], "FAIL")
        self.assertEqual(failed, set(expected), proc.stdout)
        self.assertIn("FIX:", proc.stdout)
        return rep

    # --- happy path --------------------------------------------------------

    def test_end_to_end_happy_path(self):
        m = read_json(os.path.join(self.base, "manifest.json"))
        self.assertEqual([h["to"] for h in m["history"]], ["pitch", "script_approved", "animatic_approved", "production"])
        self.assertEqual(m["approvals"]["spend"]["estimated_usd"], 12)
        self.assertEqual(m["brand_context"], [self.brand_context])
        self.assertEqual((m["storage_mode"], m["approvals"]["animatic"]["path"]), ("local_only", ANIMATIC))
        self.assertEqual(m["origin"], ORIGIN)
        shown = m["shown"]["animatic"]
        self.assertEqual((shown["path"], shown["sha256"]), (ANIMATIC, m["frozen"]["animatic_sha256"]))
        with open(os.path.join(self.base, "brief.md"), encoding="utf-8") as f:
            self.assertIn(self.brand_context, f.read())

        animatic = self.flow["animatic_path"]
        info = probe(animatic)
        v = [s for s in info["streams"] if s["codec_type"] == "video"][0]
        a = [s for s in info["streams"] if s["codec_type"] == "audio"]
        self.assertEqual((v["codec_name"], v["width"], v["height"], v["r_frame_rate"]), ("h264", W, H, "30/1"))
        self.assertEqual([s["codec_name"] for s in a], ["aac"])
        self.assertAlmostEqual(float(info["format"]["duration"]), DUR, delta=0.15)
        self.assertEqual(m["frozen"]["animatic_sha256"], sl.sha256_file(animatic))
        self.assertIn(f"SHA256 {sl.sha256_file(animatic)}", self.flow["animatic"].stdout)
        self.assertEqual(self.flow["animatic_preflight"].returncode, 0, self.flow["animatic_preflight"].stdout)

        p = self.copy_base("happy")
        video = self.candidate(p)
        proc, rep, failed = self.preflight(p, CAND)
        self.assertEqual(proc.returncode, 0, proc.stdout)
        self.assertEqual((rep["status"], rep["mode"], failed), ("PASS", "production", set()))
        self.assertEqual((rep["video_sha256"], rep["video_path"]), (sl.sha256_file(video), CAND))
        self.assertTrue(sl.LOUDNESS_MIN_LUFS <= rep["measurements"]["integrated_lufs"] <= sl.LOUDNESS_MAX_LUFS)
        sheet = os.path.join(p, sl.safezone_sheet_rel(sl.sha256_file(video)))
        self.assertEqual(rep["safezone_sheet"], sl.safezone_sheet_rel(sl.sha256_file(video)))
        sv = probe(sheet)["streams"][0]
        self.assertEqual((sv["width"], sv["height"]), (6 * (W // 4 + 8), H // 4 + 8))

        pk = self.studio.ok("critic_packet.py", p, CAND, "--round", "1")
        packet_path = os.path.join(p, "reviews", "critic-packet-r1.md")
        with open(packet_path, encoding="utf-8") as f:
            packet = f.read()
        sha = sl.sha256_file(video)
        self.assertIn(sha, packet)
        self.assertIn(sha, pk.stdout)
        for line in ASK.splitlines():
            self.assertIn("> " + line, packet)
        self.assertIn(os.path.join(p, "refs", "spritz-front.png"), packet)
        rubric_copy = os.path.join(p, "reviews", "critic-rubric-r1.md")
        self.assertIn(rubric_copy, packet)
        with open(rubric_copy, encoding="utf-8") as a, open(sl.RUBRIC_PATH, encoding="utf-8") as b:
            self.assertEqual(a.read(), b.read())
        self.assertIn('TypeName: "self"', packet)
        role_copy = os.path.join(p, "reviews", "critic-role-r1.md")
        self.assertIn(role_copy, packet)
        with open(role_copy, encoding="utf-8") as a, open(sl.CRITIC_ROLE_PATH, encoding="utf-8") as b:
            self.assertEqual(a.read(), b.read())
        self.assertNotIn(SENTINEL, packet)
        self.assertNotIn(self.brand_context, packet)
        self.assertNotIn("Test Lead", packet)
        self.assertNotIn("Test Producer", packet)
        self.assertIn("extract_spot_frames.py", packet)
        self.assertIsNone(re.search(r"\bffmpeg\s+-", packet), "the packet must not carry a raw ffmpeg command")
        self.assertIn(f'"video_path": "{CAND}"', packet)
        mask = os.umask(0)
        os.umask(mask)
        for written in (packet_path, sheet, self.flow["animatic_path"]):
            self.assertEqual(stat.S_IMODE(os.stat(written).st_mode), 0o666 & ~mask, written)

        review = os.path.join(p, "reviews", "review-r1.json")
        write_json(review, review_doc(1, "SHIP", CAND, sha, project=p))
        with open(os.path.join(p, "reviews", "review-r1.md"), "w") as f:
            f.write("SHIP\n")
        self.studio.ok("gate.py", "record-critic", p, "--verdict", "ship", "--video", CAND, "--review", "reviews/review-r1.json",
                       "--by", "agy-critic")
        m2 = read_json(os.path.join(p, "manifest.json"))
        self.assertEqual((m2["state"], m2["frozen"]["candidate_sha256"], m2["frozen"]["candidate_path"]),
                         ("critic_ship", sha, CAND))

    # --- negative: gates ---------------------------------------------------

    def test_production_preflight_fails_when_animatic_gate_skipped(self):
        slug = "solara-skip-animatic"
        self.studio.ok("init_project.py", "--slug", slug, "--brand", BRAND, "--format", "product-stunt", "--root", self.root)
        p = os.path.join(self.root, slug)
        for d in ("stills", "audio", "out"):
            shutil.copytree(os.path.join(self.base, d), os.path.join(p, d), dirs_exist_ok=True)
        shutil.copy(os.path.join(self.base, "shotlist.json"), os.path.join(p, "shotlist.json"))
        self.studio.ok("gate.py", "approve-script", p, "--by", "Test Lead", *ORIGIN_ARGS)
        jump = self.studio.run("gate.py", "start-production", p, "--estimated-spend-usd", "5", "--by", "Test Producer")
        self.assertEqual(jump.returncode, 1)
        self.assertEqual(read_json(os.path.join(p, "manifest.json"))["state"], "script_approved")
        self.assert_fails_only(p, CAND, {"manifest.gates"})

    def test_production_preflight_fails_without_spend_approval(self):
        p = self.copy_base("no-spend")
        edit_json(os.path.join(p, "manifest.json"), lambda m: m["approvals"].pop("spend"))
        self.assertEqual(read_json(os.path.join(p, "manifest.json"))["state"], "production")
        self.assert_fails_only(p, CAND, {"manifest.gates"})

    def test_reopen_to_script_revokes_the_animatic_approval(self):
        p = self.copy_base("reopen")
        video = self.candidate(p)
        self.assertEqual(self.preflight(p, CAND)[0].returncode, 0)
        sha = sl.sha256_file(video)
        review = os.path.join(p, "reviews", "review-r1.json")
        write_json(review, review_doc(1, "KILL", CAND, sha, [
            {"trigger": "script_hook_failure", "at_s": 0.5, "evidence": "hook lands at 2.4s"}], project=p))
        with open(os.path.join(p, "reviews", "review-r1.md"), "w") as f:
            f.write("KILL\n")
        self.studio.ok("gate.py", "record-critic", p, "--verdict", "kill", "--video", CAND, "--review", "reviews/review-r1.json", "--by", "agy-critic")
        self.studio.ok("gate.py", "reopen", p, "--to", "script_approved", "--by", "Test Lead")
        m = read_json(os.path.join(p, "manifest.json"))
        self.assertNotIn("animatic", m["approvals"])
        self.assertIsNone(m["frozen"]["animatic_sha256"])
        self.assertIsNone(m["shown"]["animatic"])
        self.assert_fails_only(p, CAND, {"manifest.gates"})

    def test_record_critic_refuses_a_review_of_another_file_or_verdict(self):
        p = self.copy_base("record-critic")
        video = self.candidate(p)
        self.assertEqual(self.preflight(p, CAND)[0].returncode, 0)
        sha = sl.sha256_file(video)
        review = os.path.join(p, "reviews", "review-r1.json")
        with open(os.path.join(p, "reviews", "review-r1.md"), "w") as f:
            f.write("SHIP\n")
        cases = [
            ("other file", review_doc(1, "SHIP", CAND, "0" * 64), "ship", "not this candidate"),
            ("verdict mismatch", review_doc(1, "SHIP", CAND, sha, project=p), "kill", "disagrees"),
            ("contact-sheet review", dict(review_doc(1, "SHIP", CAND, sha, project=p),
                                          playback={"watched_natively": False, "audio_heard": False}), "ship", "watched_natively"),
        ]
        for name, doc, verdict, msg in cases:
            with self.subTest(name):
                write_json(review, doc)
                r = self.studio.run("gate.py", "record-critic", p, "--verdict", verdict, "--video", CAND,
                                    "--review", "reviews/review-r1.json", "--by", "agy-critic")
                self.assertEqual(r.returncode, 1)
                self.assertIn(msg, r.stderr)
        self.assertEqual(read_json(os.path.join(p, "manifest.json"))["state"], "production")

    # --- negative: shotlist rules -------------------------------------------

    def test_banned_transitions_fail_preflight(self):
        for name in ("css_whip", "static_png_patch", "reverse_pad"):
            with self.subTest(name):
                p = self.copy_base(f"banned-{name}")
                edit_json(os.path.join(p, "shotlist.json"), lambda s: s["shots"][1].update(transition_in=name))
                self.assert_fails_only(p, CAND, {"shotlist.transitions", "shotlist.approved"})

    def test_format_shot_cap_exceeded_fails_preflight(self):
        def shots(n):
            tmpl = baseline_shots()[1]
            durs = [round(DUR / n, 3)] * (n - 1)
            durs.append(round(DUR - sum(durs), 3))
            return [dict(tmpl, id=f"g{i:02d}", duration_s=d) for i, d in enumerate(durs)]
        for fmt, n in (("product-stunt", 6), ("constrained-character", 4)):
            with self.subTest(fmt):
                p = self.copy_base(f"cap-{fmt}")
                edit_json(os.path.join(p, "manifest.json"), lambda m: m.update(format=fmt))
                edit_json(os.path.join(p, "shotlist.json"), lambda s: s.update(format=fmt, shots=shots(n)))
                self.assert_fails_only(p, CAND, {"shotlist.shot_cap", "shotlist.approved"})

    def test_preflight_refuses_a_beat_sheet_edited_after_the_script_approval(self):
        def set_shot(**fields):
            return lambda s: s["shots"][1].update(**fields)

        def swap(s):
            s["shots"][0], s["shots"][1] = s["shots"][1], s["shots"][0]
        edits = [
            ("duration", set_shot(duration_s=2.5)),
            ("caption", set_shot(caption="A line nobody approved.")),
            ("dialogue", lambda s: s["shots"][2].update(dialogue="Rewritten.")),
            ("action", set_shot(action="Something else happens")),
            ("shot order", swap),
            ("generated", set_shot(generated=False)),
            ("fps", lambda s: s.update(fps=24)),
        ]
        for name, edit in edits:
            with self.subTest(name):
                p = self.copy_base("edited-" + name.replace(" ", "-"))
                edit_json(os.path.join(p, "shotlist.json"), edit)
                self.assert_fails_only(p, CAND, {"shotlist.approved"})

        p = self.copy_base("edited-production-fields")
        edit_json(os.path.join(p, "shotlist.json"), lambda s: (
            s.update(music_bed=None),
            s["shots"][1].update(engine="another-engine", silence_ok=True, freeze_ok=True, still_path="stills/s01.png",
                                 notes="retake", generated=True)))
        proc, _, failed = self.preflight(p, CAND)
        self.assertEqual((proc.returncode, failed), (0, set()), proc.stdout)

    def test_a_script_approved_before_its_digest_was_recorded_warns(self):
        p = self.copy_base("legacy-approval")
        edit_json(os.path.join(p, "manifest.json"), lambda m: m["approvals"]["script"].pop("shotlist_sha256"))
        proc, rep, _ = self.preflight(p, CAND)
        self.assertEqual(proc.returncode, 0, proc.stdout)
        self.assertEqual({c["id"]: c["status"] for c in rep["checks"]}["shotlist.approved"], "warn")

    # --- negative: media -----------------------------------------------------

    def test_missing_audio_stream_fails_preflight(self):
        p = self.copy_base("no-audio")
        make_candidate(self.candidate(p), audio=False)
        rep = self.assert_fails_only(p, CAND, {"audio.stream"})
        self.assertEqual({c["id"]: c["status"] for c in rep["checks"]}["audio.loudness"], "skip")

    def test_duration_mismatch_fix_never_says_edit_the_shotlist(self):
        p = self.copy_base("long-cut")
        make_candidate(self.candidate(p), dur=DUR + 2)
        rep = self.assert_fails_only(p, CAND, {"video.duration"})
        fix = {c["id"]: c["fix"] for c in rep["checks"]}["video.duration"]
        self.assertIn("gate.py reopen", fix)
        self.assertNotIn("shotlist.json", fix)

    def test_landscape_render_fails_vertical_shotlist(self):
        p = self.copy_base("landscape")
        make_candidate(self.candidate(p), w=1920, h=1080)
        self.assert_fails_only(p, CAND, {"video.dimensions"})

    def test_interior_silence_dropout_fails_unless_shot_marks_it_ok(self):
        p = self.copy_base("silence")
        make_candidate(self.candidate(p), mute=(3.0, 3.6))
        self.assert_fails_only(p, CAND, {"audio.silence"})
        edit_json(os.path.join(p, "shotlist.json"), lambda s: s["shots"][1].update(silence_ok=True))
        proc, rep, failed = self.preflight(p, CAND)
        self.assertEqual((proc.returncode, failed), (0, set()), proc.stdout)

    def test_dead_tail_audio_fails_preflight(self):
        p = self.copy_base("dead-tail")
        make_candidate(self.candidate(p), mute=(5.0, DUR + 1))
        self.assert_fails_only(p, CAND, {"audio.silence"})

    def test_unintended_freeze_fails_production_preflight(self):
        p = self.copy_base("freeze")
        make_candidate(self.candidate(p), freeze=(2.0, 4.5))
        self.assert_fails_only(p, CAND, {"video.freeze"})

    # --- negative: critic handoff --------------------------------------------

    def test_critic_packet_refuses_a_video_changed_after_preflight(self):
        p = self.copy_base("tamper")
        video = self.candidate(p)
        self.assertEqual(self.preflight(p, CAND)[0].returncode, 0)
        self.studio.ok("critic_packet.py", p, CAND, "--round", "1")
        with open(video, "ab") as f:
            f.write(b"\0" * 16)
        r = self.studio.run("critic_packet.py", p, CAND, "--round", "2")
        self.assertEqual(r.returncode, 1)
        self.assertIn("no production preflight for this exact file", r.stderr)
        self.assertFalse(os.path.exists(os.path.join(p, "reviews", "critic-packet-r2.md")))

    def test_critic_packet_carries_no_shotlist_or_manifest_findings(self):
        p = self.copy_base("blind-packet")
        self.studio.ok("gate.py", "reopen", p, "--to", "pitch", "--by", "Test Lead")

        def flip(s):
            s["shots"][0].update(speaker="maker-sentinel", eyeline="camera-left")
            s["shots"][1].update(speaker="maker-sentinel", eyeline="camera-right")
        edit_json(os.path.join(p, "shotlist.json"), flip)
        self.studio.ok("gate.py", "approve-script", p, "--by", "Test Lead", *ORIGIN_ARGS)
        self.assertEqual(self.preflight(p, ANIMATIC, "--animatic-mode")[0].returncode, 0)
        self.show_animatic(p)
        self.studio.ok("gate.py", "approve-animatic", p, "--animatic", ANIMATIC, "--sha256",
                       sl.sha256_file(os.path.join(p, ANIMATIC)), "--by", "Test Lead")
        self.studio.ok("gate.py", "start-production", p, "--estimated-spend-usd", "12", "--by", "Test Producer")
        proc, rep, _ = self.preflight(p, CAND)
        self.assertEqual(proc.returncode, 0, proc.stdout)
        self.assertIn("maker-sentinel", {c["id"]: c["detail"] for c in rep["checks"]}["shotlist.eyeline"])
        self.studio.ok("critic_packet.py", p, CAND, "--round", "1")
        with open(os.path.join(p, "reviews", "critic-packet-r1.md"), encoding="utf-8") as f:
            packet = f.read()
        for leak in ("maker-sentinel", "eyeline", "| `shotlist.", "| `manifest."):
            self.assertNotIn(leak, packet)
        for kept in ("| `video.duration` | PASS |", "| `audio.loudness` | PASS |", "| `safezone.sheet` | PASS |"):
            self.assertIn(kept, packet)

    def test_critic_packet_refuses_a_safezone_sheet_of_another_file(self):
        p = self.copy_base("stale-sheet")
        _, cand_rep, _ = self.preflight(p, CAND)
        _, anim_rep, _ = self.preflight(p, ANIMATIC, "--animatic-mode")
        self.assertNotEqual(cand_rep["safezone_sheet"], anim_rep["safezone_sheet"])
        shutil.copy(os.path.join(p, anim_rep["safezone_sheet"]), os.path.join(p, cand_rep["safezone_sheet"]))
        r = self.studio.run("critic_packet.py", p, CAND, "--round", "1")
        self.assertEqual(r.returncode, 1)
        self.assertIn(f"{cand_rep['safezone_sheet']} no longer matches the one its preflight recorded", r.stderr)

    def test_animatic_mode_preflight_does_not_unlock_the_critic(self):
        p = self.copy_base("animatic-unlock")
        proc, rep, _ = self.preflight(p, CAND, "--animatic-mode")
        self.assertEqual((proc.returncode, rep["mode"]), (0, "animatic"), proc.stdout)
        r = self.studio.run("critic_packet.py", p, CAND, "--round", "1")
        self.assertEqual(r.returncode, 1)
        self.assertIn("no production preflight", r.stderr)

    # --- animatic audio ------------------------------------------------------

    def test_animatic_never_drops_audio_silently(self):
        p = self.copy_base("scratch")

        def strip(s):
            s["music_bed"] = None
            for shot in s["shots"]:
                shot.pop("audio_path", None)
        edit_json(os.path.join(p, "shotlist.json"), strip)
        r = self.studio.run("build_animatic.py", p)
        self.assertEqual(r.returncode, 1)
        self.assertIn("--silent-scratch", r.stderr)
        self.studio.ok("build_animatic.py", p, "--silent-scratch", "--out", "animatic/scratch.mp4")
        scratch = os.path.join(p, "animatic", "scratch.mp4")
        self.assertEqual([s["codec_name"] for s in probe(scratch)["streams"] if s["codec_type"] == "audio"], ["aac"])
        self.assert_fails_only(p, "animatic/scratch.mp4", {"audio.loudness"}, "--animatic-mode")
        proc, _, failed = self.preflight(p, "animatic/scratch.mp4", "--animatic-mode", "--allow-quiet-animatic")
        self.assertEqual((proc.returncode, failed), (0, set()), proc.stdout)

    def test_reference_docs_match_studio_lib(self):
        refs = os.path.join(sl.SKILL_DIR, "references")
        with open(os.path.join(refs, "format-catalog.md"), encoding="utf-8") as f:
            fmt_text = f.read()
        rows = {line.split("|")[1].strip().strip("`"): line for line in fmt_text.splitlines() if line.startswith("| `")}
        for name, r in sl.FORMAT_RULES.items():
            with self.subTest(format=name):
                cells = [c.strip() for c in rows[name].split("|")]
                self.assertEqual(cells[2], str(r["max_generated_shots"]))
                self.assertEqual(cells[3], f"{r['min_dur']}–{r['max_dur']}s")
                self.assertEqual(cells[4], "yes" if r["allows_lip_sync"] else "no")
        for side, px in sl.SAFE_ZONES.items():
            with self.subTest(safe_zone=side):
                self.assertIn(f"{side} {px}px", fmt_text)
        self.assertIn(f"({sl.SAFE_ZONES['top']}px of {sl.SAFE_ZONE_REF[1]})", fmt_text)
        with open(os.path.join(refs, "critic-rubric.md"), encoding="utf-8") as f:
            rubric_ids = {line.split("|")[1].strip().strip("`") for line in f if line.startswith("| `")}
        self.assertEqual(rubric_ids, set(sl.REVIEW_TRIGGERS))

    def test_role_prompts_exist_and_are_non_empty(self):
        for role in sl.ROLE_PROMPTS:
            with self.subTest(role=role):
                path = os.path.join(sl.AGENTS_DIR, f"{role}.md")
                self.assertTrue(os.path.isfile(path), path)
                with open(path, encoding="utf-8") as f:
                    self.assertTrue(f.read().strip(), f"{path} is empty")
        self.assertEqual(sl.CRITIC_ROLE_PATH, os.path.join(sl.AGENTS_DIR, "video-critic.md"))

    def test_init_refuses_to_overwrite_a_project(self):
        r = self.studio.run("init_project.py", "--slug", SLUG, "--brand", BRAND, "--format", "product-stunt",
                            "--root", self.root)
        self.assertEqual(r.returncode, 1)
        self.assertIn("already exists", r.stderr)
        r = self.studio.run("init_project.py", "--slug", "solara-missing-context", "--brand", BRAND,
                            "--format", "product-stunt", "--root", self.root,
                            "--brand-context", os.path.join(self.tmp, "no-such-guide.md"))
        self.assertEqual(r.returncode, 2)
        self.assertIn("--brand-context", r.stderr)
        self.assertFalse(os.path.exists(os.path.join(self.root, "solara-missing-context")))
        self.assertEqual(read_json(os.path.join(self.base, "manifest.json"))["state"], "production")

    # --- finding 1: project path confinement -----------------------------------

    def outside_dir(self, name):
        d = os.path.join(self.tmp, "outside", name)
        os.makedirs(d)
        return d

    def test_scripts_refuse_absolute_and_traversal_paths(self):
        p = self.copy_base("abs-paths")
        abs_cand = self.candidate(p)
        escape = os.path.join(os.path.dirname(p), "escape.mp4")
        cases = [
            ("animatic --out absolute", "build_animatic.py", (p, "--out", os.path.join(p, "animatic", "x.mp4")), "is absolute"),
            ("animatic --out ..", "build_animatic.py", (p, "--out", "../escape.mp4"), "'..'"),
            ("preflight absolute video", "preflight_cut.py", (p, abs_cand), "is absolute"),
            ("preflight .. video", "preflight_cut.py", (p, "out/../out/candidate-v1.mp4"), "'..'"),
            ("approve-animatic absolute", "gate.py", ("approve-animatic", p, "--animatic", os.path.join(p, ANIMATIC),
                                                      "--sha256", "0" * 64, "--by", "Test Lead"), "is absolute"),
            ("record-critic absolute video", "gate.py", ("record-critic", p, "--verdict", "ship", "--video", abs_cand,
                                                         "--review", "reviews/review-r1.json", "--by", "c"), "is absolute"),
            ("record-critic absolute review", "gate.py", ("record-critic", p, "--verdict", "ship", "--video", CAND,
                                                          "--review", os.path.join(p, "reviews", "review-r1.json"),
                                                          "--by", "c"), "is absolute"),
            ("critic packet absolute video", "critic_packet.py", (p, abs_cand, "--round", "1"), "is absolute"),
        ]
        for name, script, args, msg in cases:
            with self.subTest(name):
                r = self.studio.run(script, *args)
                self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
                self.assertIn(msg, r.stderr)
        self.assertFalse(os.path.lexists(escape))
        self.assertEqual(read_json(os.path.join(p, "manifest.json"))["state"], "production")

    def test_shotlist_media_paths_must_stay_in_the_project(self):
        for field in ("still_path", "audio_path", "music_bed"):
            with self.subTest(field):
                p = self.copy_base(f"traversal-{field}")

                def poison(s):
                    if field == "music_bed":
                        s["music_bed"] = "../outside/bed.wav"
                    else:
                        s["shots"][2][field] = "../outside/x.png"
                edit_json(os.path.join(p, "shotlist.json"), poison)
                rep = self.assert_fails_only(p, CAND, {"shotlist.schema"})
                self.assertIn(field, {c["id"]: c["detail"] for c in rep["checks"]}["shotlist.schema"])
                r = self.studio.run("build_animatic.py", p, "--out", "animatic/poisoned.mp4")
                self.assertEqual(r.returncode, 1)
                self.assertIn("[shotlist.schema]", r.stderr)
                self.assertIn("'..'", r.stderr)

    def test_symlinks_out_of_the_project_are_refused(self):
        outside = self.outside_dir("symlinks")
        ffmpeg("-f", "lavfi", "-i", f"color=c=red:s={W}x{H}", "-frames:v", "1", os.path.join(outside, "foreign.png"))

        p = self.copy_base("symlink-still")
        os.unlink(os.path.join(p, "stills", "s01.png"))
        os.symlink(os.path.join(outside, "foreign.png"), os.path.join(p, "stills", "s01.png"))
        r = self.studio.run("build_animatic.py", p, "--out", "animatic/linked.mp4")
        self.assertEqual(r.returncode, 1)
        self.assertIn("stills/s01.png is a symlink", r.stderr)

        p = self.copy_base("symlink-ref")
        self.assertEqual(self.preflight(p, CAND)[0].returncode, 0)
        os.symlink(os.path.join(outside, "foreign.png"), os.path.join(p, "refs", "foreign.png"))
        r = self.studio.run("critic_packet.py", p, CAND, "--round", "1")
        self.assertEqual(r.returncode, 1)
        self.assertIn("refs/foreign.png is a symlink", r.stderr)

        p = self.copy_base("symlink-target")
        victim = os.path.join(outside, "victim.jpg")
        with open(victim, "wb") as f:
            f.write(b"untouched")
        os.symlink(victim, os.path.join(p, sl.safezone_sheet_rel(sl.sha256_file(self.candidate(p)))))
        r = self.studio.run("preflight_cut.py", p, CAND)
        self.assertEqual(r.returncode, 1)
        self.assertIn("refusing to write through it", r.stderr)
        with open(victim, "rb") as f:
            self.assertEqual(f.read(), b"untouched")

        p = self.copy_base("symlink-reviews")
        sink = self.outside_dir("reviews-sink")
        shutil.rmtree(os.path.join(p, "reviews"))
        os.symlink(sink, os.path.join(p, "reviews"))
        for script, args in (("preflight_cut.py", (p, CAND)), ("critic_packet.py", (p, CAND, "--round", "1"))):
            with self.subTest(script):
                r = self.studio.run(script, *args)
                self.assertEqual(r.returncode, 1)
                self.assertIn("reviews is a symlink", r.stderr)
        self.assertEqual(os.listdir(sink), [])

    def test_brand_context_must_sit_in_an_approved_root(self):
        approved = os.path.join(self.tmp, "approved-brand")
        os.makedirs(os.path.join(approved, "kit"))
        for rel, body in (("guide.md", "# guide\n"), (".env", "API_KEY=x\n"), ("kit/logo.png", "png"),
                          ("kit/api-token.txt", "t")):
            with open(os.path.join(approved, rel), "w") as f:
                f.write(body)
        stray = os.path.join(self.tmp, "stray-guide.md")
        with open(stray, "w") as f:
            f.write("# stray\n")
        os.makedirs(os.path.join(approved, "vault"))
        with open(os.path.join(approved, "vault", "credentials.json"), "w") as f:
            f.write("{}")
        for kit, link, target in (("linked-palette-kit", "palette.json", os.path.join(approved, "vault", "credentials.json")),
                                  ("linked-guide-kit", "guide.md", os.path.join(approved, "guide.md"))):
            os.makedirs(os.path.join(approved, kit))
            with open(os.path.join(approved, kit, "logo.png"), "w") as f:
                f.write("png")
            os.symlink(target, os.path.join(approved, kit, link))
        cases = [
            ("dir linking to a credential file in the root", ["--brand-context", os.path.join(approved, "linked-palette-kit")],
             "contains a symlink 'palette.json'"),
            ("dir linking to a normal file in the root", ["--brand-context", os.path.join(approved, "linked-guide-kit")],
             "contains a symlink 'guide.md'"),
            ("outside every root", ["--brand-context", stray], "outside the approved brand-context roots"),
            (".env inside a root", ["--brand-context", os.path.join(approved, ".env")], "credential or secret"),
            ("dir holding a token file", ["--brand-context", os.path.join(approved, "kit")], "credential-looking entry"),
            ("the root itself", ["--brand-context", approved], "outside the approved brand-context roots"),
            ("root '/'", ["--approved-context-root", "/", "--brand-context", stray], "system or home tree"),
            ("root under /etc", ["--approved-context-root", "/etc/ssl", "--brand-context", stray], "system or home tree"),
            ("credential-looking root", ["--approved-context-root", os.path.join(self.tmp, "secrets")], "credential or agent-config"),
        ]
        for i, (name, extra, msg) in enumerate(cases):
            with self.subTest(name):
                slug = f"solara-context-{i}"
                r = self.studio.run("init_project.py", "--slug", slug, "--brand", BRAND, "--format", "product-stunt",
                                    "--root", self.root, "--approved-context-root", approved, *extra)
                self.assertEqual(r.returncode, 2, r.stderr)
                self.assertIn(msg, r.stderr)
                self.assertFalse(os.path.exists(os.path.join(self.root, slug)))
        self.studio.ok("init_project.py", "--slug", "solara-context-ok", "--brand", BRAND, "--format", "product-stunt",
                       "--root", self.root, "--approved-context-root", approved,
                       "--brand-context", os.path.join(approved, "guide.md"))

    # --- finding 2: media secondary I/O ------------------------------------------

    def test_playlists_saved_as_media_fail_at_probe_without_secondary_io(self):
        p = self.copy_base("playlists")
        trap = SecondaryIoTrap(os.path.join(p, "out", "trap.mp4"))
        self.addCleanup(trap.close)
        url = f"http://127.0.0.1:{trap.port}/seg.ts"
        hls = f"#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:1\n#EXTINF:1.0,\n{url}\n#EXTINF:1.0,\ntrap.mp4\n#EXT-X-ENDLIST\n"
        files = {"out/hls-disguised.mp4": hls, "out/playlist.m3u8": hls,
                 "out/concat-disguised.mp4": "ffconcat version 1.0\nfile 'trap.mp4'\n"}
        for rel, body in files.items():
            with open(os.path.join(p, rel), "w") as f:
                f.write(body)

        def plain_probe(rel):
            return subprocess.run(["ffprobe", "-v", "error", "-show_format", os.path.join(p, rel)],
                                  capture_output=True, timeout=60, stdin=subprocess.DEVNULL)
        for rel in ("out/concat-disguised.mp4", "out/playlist.m3u8"):
            with self.subTest(control=rel):
                _, opened, _ = trap.watch(lambda: plain_probe(rel))
                self.assertTrue(opened, "control: an unrestricted probe must open the trap, or this test proves nothing")

        reports_before = sorted(os.listdir(os.path.join(p, "reviews")))
        for rel, msg in (("out/hls-disguised.mp4", "ffprobe refused"), ("out/concat-disguised.mp4", "ffprobe refused"),
                         ("out/playlist.m3u8", "must end in")):
            with self.subTest(rel):
                r, opened, conns = trap.watch(lambda: subprocess.run(
                    [sys.executable, os.path.join(HERE, "preflight_cut.py"), p, rel], env=self.studio.env,
                    capture_output=True, text=True, timeout=60, stdin=subprocess.DEVNULL))
                self.assertEqual(r.returncode, 1, r.stdout)
                self.assertIn(msg, r.stderr)
                self.assertEqual((opened, conns), (False, 0))
        for rel in ("out/hls-disguised.mp4", "out/playlist.m3u8", "out/concat-disguised.mp4"):
            with self.subTest(probe=rel):
                def probe_it():
                    with self.assertRaisesRegex(sl.StudioError, "ffprobe refused"):
                        sl.ffprobe(os.path.join(p, rel))
                _, opened, conns = trap.watch(probe_it)
                self.assertEqual((opened, conns), (False, 0))
        self.assertEqual(sorted(os.listdir(os.path.join(p, "reviews"))), reports_before)

    def test_ffmpeg_inputs_without_whitelists_are_refused_before_running(self):
        for cmd in (["ffprobe", "-v", "error", "-i", "x.mp4"], ["ffmpeg", "-i", "x.mp4", "-f", "null", "-"],
                    ["ffmpeg", "-protocol_whitelist", "file", "-i", "x.mp4", "-f", "null", "-"]):
            with self.subTest(cmd=cmd):
                with self.assertRaisesRegex(sl.StudioError, "lacks -protocol_whitelist/-format_whitelist"):
                    sl.run(cmd)

    def test_extract_spot_frames_writes_only_validated_frames_into_reviews(self):
        p = self.copy_base("spot")
        r = self.studio.ok("extract_spot_frames.py", p, CAND, "--round", "1", "--at", "1", "--duration", "1",
                           "--label", "hero-pour")
        spot = os.path.join(p, "reviews", "spot-r1")
        frames = sorted(os.listdir(spot))
        self.assertEqual(frames, [f"hero-pour-{i:03d}.png" for i in range(1, 6)], r.stdout)
        for name in frames:
            with open(os.path.join(spot, name), "rb") as f:
                self.assertEqual(f.read(8), b"\x89PNG\r\n\x1a\n")
        os.symlink(self.candidate(p), os.path.join(p, "out", "linked.mp4"))
        base = ["--round", "1", "--at", "1", "--duration", "1"]
        cases = [
            ("absolute video", [self.candidate(p), *base, "--label", "a"], "is absolute"),
            ("traversal", ["out/../out/candidate-v1.mp4", *base, "--label", "a"], "'..'"),
            ("symlinked video", ["out/linked.mp4", *base, "--label", "a"], "is a symlink"),
            ("uppercase label", [CAND, *base, "--label", "Hero"], "--label"),
            ("shell metacharacters", [CAND, *base, "--label", "x;touch pwned"], "--label"),
            ("command substitution", [CAND, *base, "--label", "$(id)"], "--label"),
            ("path in label", [CAND, *base, "--label", "../../escape"], "--label"),
            ("duration too long", [CAND, "--round", "1", "--at", "1", "--duration", "6", "--label", "a"], "--duration"),
            ("fps too high", [CAND, *base, "--label", "a", "--fps", "11"], "--fps"),
            ("negative start", [CAND, "--round", "1", "--at", "-1", "--duration", "1", "--label", "a"], "--at"),
            ("round zero", [CAND, "--round", "0", "--at", "1", "--duration", "1", "--label", "a"], "--round"),
        ]
        for name, args, msg in cases:
            with self.subTest(name):
                r = self.studio.run("extract_spot_frames.py", p, *args)
                self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
                self.assertIn(msg, r.stderr)
        self.assertEqual(sorted(os.listdir(spot)), frames)
        self.assertFalse(os.path.exists(os.path.join(p, "pwned")))

        sink = self.outside_dir("spot-sink")
        shutil.rmtree(os.path.join(p, "reviews"))
        os.symlink(sink, os.path.join(p, "reviews"))
        r = self.studio.run("extract_spot_frames.py", p, CAND, *base, "--label", "a")
        self.assertEqual(r.returncode, 1)
        self.assertIn("reviews is a symlink", r.stderr)
        self.assertEqual(os.listdir(sink), [])

    # --- the spending line: an agent decides below it, a person at it ----------------
    def test_spending_line_wants_the_persons_message(self):
        link = ["--ref", "https://chat.example/approval/1"]
        for slug, cap, agent_may, person_must in (
            ("solara-line-default-cap", "100", [["99.99"]], ["100"]),
            ("solara-line-low-cap", "20", [["20"], ["50", "--budget-usd-cap", "60"]], ["60", "--budget-usd-cap", "100"]),
            ("solara-line-persons-cap", "20", [["50", "--budget-usd-cap", "60", *link], ["50", "--budget-usd-cap", "55"]],
             ["50", "--budget-usd-cap", "70"]),
        ):
            with self.subTest(slug=slug):
                self.studio.ok("init_project.py", "--slug", slug, "--brand", BRAND, "--format", "product-stunt",
                               "--workflow", "stills", "--budget-usd-cap", cap, "--root", self.root)
                p = os.path.join(self.root, slug)
                spend = ["gate.py", "approve-stills-spend", p, "--by", "Test Agent", "--estimated-spend-usd"]
                for step in agent_may:
                    self.studio.ok(*spend, *step)
                for ref, why in (([], "needs a person's approval: pass --ref"), (["--ref", "the agent agreed"], "--ref"),
                                 (["--ref", "https://"], "--ref")):
                    refused = self.studio.run(*spend, *person_must, *ref)
                    self.assertEqual(refused.returncode, 1)
                    self.assertIn(why, refused.stderr)
                self.assertEqual(len(read_json(os.path.join(p, "manifest.json"))["spend_approvals"]), len(agent_may))
                self.studio.ok(*spend, *person_must, *link)

    def test_what_a_reopened_production_cost_still_counts_toward_the_line(self):
        p = self.copy_base("line-reopened")
        start = ["gate.py", "start-production", p, "--by", "Test Agent", "--estimated-spend-usd"]
        reopen = ["gate.py", "reopen", p, "--by", "Test Agent", "--to"]
        self.studio.ok(*reopen, "animatic_approved")
        self.studio.ok(*start, "78")  # with the $12 of the base project, $90
        self.studio.ok(*reopen, "animatic_approved")
        refused = self.studio.run(*start, "10")
        self.assertEqual(refused.returncode, 1)
        self.assertIn("a project total of $100.00 needs a person's approval", refused.stderr)
        self.studio.ok(*start, "9.99")
        self.studio.ok(*reopen, "script_approved")
        stills = ["gate.py", "approve-stills-spend", p, "--by", "Test Agent", "--estimated-spend-usd", "0.01"]
        self.assertIn("a project total of $100.00 needs a person's approval", self.studio.run(*stills).stderr)
        self.studio.ok(*stills, "--ref", "https://chat.example/approval/1")

    # --- finding 3: paid stills need a recorded spend first --------------------------

    def test_paid_stills_need_an_approval_that_counts_against_the_cap(self):
        slug = "solara-paid-stills"
        self.studio.ok("init_project.py", "--slug", slug, "--brand", BRAND, "--format", "product-stunt", "--root", self.root)
        p = os.path.join(self.root, slug)
        for d in ("stills", "audio", "out", "refs", "animatic"):
            shutil.copytree(os.path.join(self.base, d), os.path.join(p, d), dirs_exist_ok=True)
        shutil.copy(os.path.join(self.base, "shotlist.json"), os.path.join(p, "shotlist.json"))
        shutil.copy(os.path.join(self.base, "brief.md"), os.path.join(p, "brief.md"))
        edit_json(os.path.join(p, "shotlist.json"), lambda s: s["shots"][0].update(paid_still=True))
        self.studio.ok("gate.py", "approve-script", p, "--by", "Test Lead", *ORIGIN_ARGS)
        animatic_sha = sl.sha256_file(os.path.join(p, ANIMATIC))

        refused = self.studio.run("gate.py", "approve-animatic", p, "--animatic", ANIMATIC, "--sha256", animatic_sha,
                                  "--by", "Test Lead")
        self.assertEqual(refused.returncode, 1)
        self.assertIn("approve-stills-spend", refused.stderr)
        rep = self.assert_fails_only(p, ANIMATIC, {"manifest.stills_spend"}, "--animatic-mode")
        [fix] = [c["fix"] for c in rep["checks"] if c["id"] == "manifest.stills_spend"]
        self.assertIn("by the spending line in SKILL.md", fix)
        over = self.studio.run("gate.py", "approve-stills-spend", p, "--estimated-spend-usd", "150", "--by", "Test Producer")
        self.assertEqual(over.returncode, 1)
        self.assertIn("exceeds", over.stderr)

        self.studio.ok("gate.py", "approve-stills-spend", p, "--estimated-spend-usd", "30", "--by", "Test Producer",
                       "--ref", "https://chat.example/approval/1")
        m = read_json(os.path.join(p, "manifest.json"))
        self.assertEqual((m["state"], len(m["history"])), ("script_approved", 2))
        self.assertEqual((m["approvals"]["stills_spend"]["estimated_usd"], m["estimated_spend_usd"]), (30, 30))
        self.assertEqual([(e["kind"], e["estimated_usd"]) for e in m["spend_approvals"]], [("stills", 30)])
        self.assertEqual(self.preflight(p, ANIMATIC, "--animatic-mode")[0].returncode, 0)
        self.show_animatic(p)
        self.studio.ok("gate.py", "approve-animatic", p, "--animatic", ANIMATIC, "--sha256", animatic_sha, "--by", "Test Lead")

        over = self.studio.run("gate.py", "start-production", p, "--estimated-spend-usd", "80", "--by", "Test Producer")
        self.assertEqual(over.returncode, 1)
        self.assertIn("$30.00 + production estimate $80.00", over.stderr)
        at_line = self.studio.run("gate.py", "start-production", p, "--estimated-spend-usd", "70", "--by", "Test Agent")
        self.assertEqual(at_line.returncode, 1)
        self.assertIn("a project total of $100.00 needs a person's approval", at_line.stderr)
        self.assertEqual(read_json(os.path.join(p, "manifest.json"))["state"], "animatic_approved")
        self.studio.ok("gate.py", "start-production", p, "--estimated-spend-usd", "60", "--by", "Test Producer")
        m = read_json(os.path.join(p, "manifest.json"))
        self.assertEqual((m["state"], m["estimated_spend_usd"]), ("production", 90))
        self.assertEqual([e["kind"] for e in m["spend_approvals"]], ["stills", "production"])
        self.assertEqual(self.preflight(p, CAND)[0].returncode, 0)

        sha = sl.sha256_file(self.candidate(p))
        write_json(os.path.join(p, "reviews", "review-r1.json"), review_doc(1, "KILL", CAND, sha, [
            {"trigger": "brand_product_integrity", "at_s": 1.0, "evidence": "label redrawn"}], project=p))
        with open(os.path.join(p, "reviews", "review-r1.md"), "w") as f:
            f.write("KILL\n")
        self.studio.ok("gate.py", "record-critic", p, "--verdict", "kill", "--video", CAND,
                       "--review", "reviews/review-r1.json", "--by", "agy-critic")
        self.studio.ok("gate.py", "reopen", p, "--to", "script_approved", "--by", "Test Lead")
        m = read_json(os.path.join(p, "manifest.json"))
        self.assertEqual(sorted(m["approvals"]), ["script"])
        self.assertEqual((m["estimated_spend_usd"], len(m["spend_approvals"])), (0, 2))
        self.assert_fails_only(p, ANIMATIC, {"manifest.stills_spend"}, "--animatic-mode")

    # --- finding 4: credential handling, delegation and publishing in the docs -------

    def test_docs_follow_onecli_denials_and_keep_disclosure_and_publishing_human_gated(self):
        texts = {}
        for rel in ("SKILL.md", "agents/producer-editor.md", "agents/art-director.md", "references/engine-routing.md"):
            with open(os.path.join(sl.SKILL_DIR, rel), encoding="utf-8") as f:
                texts[rel] = f.read()
        for rel in ("SKILL.md", "agents/producer-editor.md"):
            with self.subTest(rel):
                t = texts[rel]
                for needle in ("access_restricted", "ncl secrets grant", "credential_not_found", "ncl secrets intake",
                               "app_not_connected"):
                    self.assertIn(needle, t)
                self.assertIsNone(re.search(r"401[^.]*sibling", t), "a 401 must never route a step to a sibling")
                self.assertRegex(t.lower(), r"never (delegate the step to|ask)\s+a\s+sibling")
                self.assertRegex(t.lower(), r"publishing is human-only")
        skill = texts["SKILL.md"]
        self.assertNotRegex(skill, r"(?i)if no destination is wired, mention")
        self.assertRegex(skill, r"ask the human requester or the operator\s+to authorize that specific delegated action")
        self.assertIn("agent_message_policy", skill)
        self.assertRegex(skill, r"Never delegate to reach a credential\s+or a secret")
        for rel in ("agents/video-critic.md",):
            with open(os.path.join(sl.SKILL_DIR, rel), encoding="utf-8") as f:
                texts[rel] = f.read()
        for rel in ("SKILL.md", "agents/producer-editor.md", "agents/video-critic.md"):
            with self.subTest(receiver=rel):
                self.assertRegex(texts[rel], r"handoff-check <project> --role receiver --expect")
        for rel in ("SKILL.md", "agents/producer-editor.md", "references/engine-routing.md"):
            with self.subTest(media_rule=rel):
                flat = " ".join(texts[rel].split())
                self.assertIn("-protocol_whitelist file -format_whitelist", flat)
                for allow in (sl.ALLOWED_VIDEO_DEMUXERS, sl.ALLOWED_AUDIO_DEMUXERS, sl.ALLOWED_IMAGE_DEMUXERS):
                    self.assertIn(f"`{allow}`", flat)
                self.assertIn("never `-safe 0`", flat)
        omits = []
        for dirpath, _, filenames in os.walk(sl.SKILL_DIR):
            for name in filenames:
                if name.endswith((".md", ".py")) and name != "test_studio.py":
                    with open(os.path.join(dirpath, name), encoding="utf-8") as f:
                        omits += [f"{name}: {line.strip()}" for line in f if re.search(r"(?i)\bomit\b", line)]
        self.assertEqual(omits, [], "no send may rely on an omitted route")
        flat_skill = " ".join(skill.split())
        for needle in ("prepare-send <project> --kind animatic", "prepare-send <project> --kind ship",
                       "explicit `to`, `thread_key` and `continue_thread`", "--destination <dest> --thread <thread>",
                       "--sha256 <sha>", "never send by default routing"):
            with self.subTest(routing=needle):
                self.assertIn(needle, flat_skill)
        for gate, anchor in (("Gate 2", "Ask for approval with the files attached."), ("SHIP", "On SHIP, deliver the exact file:")):
            with self.subTest(send_file=gate):
                after = flat_skill[flat_skill.index(anchor):][:800]
                self.assertIn("`send_file`", after)
                self.assertIn("SHA-256", after)
        for rel in ("SKILL.md", "agents/art-director.md", "references/engine-routing.md"):
            with self.subTest(spend=rel):
                self.assertIn("approve-stills-spend", texts[rel])
                self.assertRegex(texts[rel].lower(), r"before\s+(the\s+first\s+)?(paid\s+)?(still\s+)?call|halt before")

    # --- finding 5: path handoffs need a verified shared workgroup mount --------------

    def test_init_under_the_workgroup_root_requires_a_verified_shared_mount(self):
        wg = os.path.join(self.tmp, "mnt", "work group")
        os.makedirs(os.path.join(wg, "artifacts"))
        root = os.path.join(wg, "artifacts", "content-studio")
        info = os.path.join(self.tmp, "mnt")
        memory_only = mountinfo(os.path.join(info, "memory-only.txt"),
                                (f"{wg}/memory", "ext4", "rw"), (f"{wg}/.memory-write.lock", "ext4", "rw"))
        tmpfs = mountinfo(os.path.join(info, "tmpfs.txt"), (wg, "tmpfs", "rw"))
        read_only = mountinfo(os.path.join(info, "ro.txt"), (wg, "ext4", "ro"))
        mounted = mountinfo(os.path.join(info, "mounted.txt"), (wg, "ext4", "rw"), (f"{wg}/memory", "ext4", "rw"))
        other_sub = mountinfo(os.path.join(info, "other-sub.txt"), (f"{wg}/scratch", "ext4", "rw"))
        in_memory = os.path.join(wg, "memory", "content-studio")

        def init(slug, mi, *extra):
            return self.studio.run("init_project.py", "--slug", slug, "--brand", BRAND, "--format", "product-stunt",
                                   "--workgroup-root", wg, "--mountinfo", mi, *extra)
        for name, mi, msg, at in (("memory-only mode", memory_only, "sits on the mount at '/'", root),
                                  ("tmpfs", tmpfs, "container-local memory", root), ("read-only", read_only, "read-only", root),
                                  ("another sub-mount", other_sub, "not the shared workgroup mount",
                                   os.path.join(wg, "scratch", "content-studio"))):
            with self.subTest(name):
                r = init("solara-unmounted", mi, "--root", at)
                self.assertEqual(r.returncode, 1, r.stdout)
                self.assertIn("not a verified shared mount", r.stderr)
                self.assertIn(msg, r.stderr)
                self.assertIn("--local-only", r.stderr)
                self.assertFalse(os.path.exists(os.path.join(at, "solara-unmounted")))

        for name, mi in (("memory-only mount", memory_only), ("full mount", mounted)):
            with self.subTest(memory_tree=name):
                r = init("solara-in-memory", mi, "--root", in_memory)
                self.assertEqual(r.returncode, 1, r.stdout)
                self.assertIn("inside the workgroup memory tree", r.stderr)
                self.assertIn("--local-only", r.stderr)
                self.assertFalse(os.path.exists(os.path.join(in_memory, "solara-in-memory")))
        self.assertEqual(init("solara-mounted", mounted, "--root", root).returncode, 0)
        m = read_json(os.path.join(root, "solara-mounted", "manifest.json"))
        self.assertEqual(m["storage_mode"], "shared_workgroup")

        alias = os.path.join(self.tmp, "agent-folder")
        os.makedirs(alias)
        os.symlink(os.path.join(wg, "artifacts"), os.path.join(alias, "artifacts"))
        for name, extra in (("direct", ["--root", root]), ("via symlink alias", ["--root", os.path.join(alias, "artifacts")])):
            with self.subTest(local_only=name):
                r = init("solara-local", mounted, *extra, "--local-only")
                self.assertEqual(r.returncode, 2)
                self.assertIn("--local-only refuses", r.stderr)
        local_root = os.path.join(self.tmp, "agent-local")
        self.assertEqual(init("solara-local", memory_only, "--root", local_root, "--local-only").returncode, 0)
        self.assertEqual(read_json(os.path.join(local_root, "solara-local", "manifest.json"))["storage_mode"], "local_only")

    def test_cross_agent_handoff_fails_closed_without_a_live_shared_mount(self):
        wg = os.path.join(self.tmp, "handoff-wg")
        root = os.path.join(wg, "artifacts", "content-studio")
        os.makedirs(root)
        p = os.path.join(root, SLUG)
        shutil.copytree(self.base, p)
        mounted = mountinfo(os.path.join(self.tmp, "handoff-mounted.txt"), (wg, "ext4", "rw"))
        unmounted = mountinfo(os.path.join(self.tmp, "handoff-unmounted.txt"), (f"{wg}/memory", "ext4", "rw"))
        self.assertEqual(self.preflight(p, CAND)[0].returncode, 0)

        def packet(rnd, mi):
            return self.studio.run("critic_packet.py", p, CAND, "--round", rnd, "--cross-agent",
                                   "--workgroup-root", wg, "--mountinfo", mi)

        def handoff(mi):
            return self.studio.run("gate.py", "handoff-check", p, "--workgroup-root", wg, "--mountinfo", mi)
        local = packet("1", mounted)
        self.assertEqual((local.returncode, handoff(mounted).returncode), (1, 1))
        self.assertIn("storage_mode is 'local_only'", local.stderr)

        edit_json(os.path.join(p, "manifest.json"), lambda m: m.update(storage_mode="shared_workgroup"))
        lost = packet("1", unmounted)
        self.assertEqual((lost.returncode, handoff(unmounted).returncode), (1, 1))
        self.assertIn("shared mount is not active", lost.stderr)
        self.assertFalse(os.path.exists(os.path.join(p, "reviews", "critic-packet-r1.md")))

        sent = packet("1", mounted)
        self.assertEqual((sent.returncode, handoff(mounted).returncode), (0, 0))
        self.assertTrue(os.path.isfile(os.path.join(p, "reviews", "critic-packet-r1.md")))

        printed = [line.split(" ", 1)[1] for line in sent.stdout.splitlines() if line.startswith("RECEIVER-CHECK ")]
        self.assertEqual(len(printed), 1, sent.stdout)
        argv = shlex.split(printed[0])
        self.assertEqual(argv[:5], ["python3", os.path.join(HERE, "gate.py"), "handoff-check", p, "--role"])
        expects = [argv[i + 1] for i, a in enumerate(argv) if a == "--expect"]
        self.assertEqual(expects[:2], [CAND, "reviews/critic-packet-r1.md"])
        seams = ["--workgroup-root", wg, "--mountinfo"]
        ok = subprocess.run([sys.executable, *argv[1:], *seams, mounted], env=self.studio.env,
                            capture_output=True, text=True, stdin=subprocess.DEVNULL)
        self.assertEqual(ok.returncode, 0, ok.stderr)
        self.assertIn("receiver can open manifest.json and", ok.stdout)

        def receiver(mi, *expect):
            return self.studio.run("gate.py", "handoff-check", p, "--role", "receiver", *expect,
                                   "--workgroup-root", wg, "--mountinfo", mi)
        for name, mi, expect, msg in (
                ("memory-only receiver", unmounted, ["--expect", CAND], "older memory-only mount"),
                ("artifact missing", mounted, ["--expect", "out/not-yet-copied.mp4"], "cannot open the handoff"),
                ("no expectation", mounted, [], "at least one --expect")):
            with self.subTest(receiver=name):
                r = receiver(mi, *expect)
                self.assertEqual(r.returncode, 1, r.stdout)
                self.assertIn(msg, r.stderr)

    def test_handoff_checks_refuse_a_project_in_the_workgroup_memory_tree(self):
        wg = os.path.join(self.tmp, "memory-wg")
        p = os.path.join(wg, "memory", "content-studio", SLUG)
        os.makedirs(os.path.dirname(p))
        shutil.copytree(self.base, p)
        edit_json(os.path.join(p, "manifest.json"), lambda m: m.update(storage_mode="shared_workgroup"))
        full = mountinfo(os.path.join(self.tmp, "memory-wg-full.txt"), (wg, "ext4", "rw"), (f"{wg}/memory", "ext4", "rw"))
        for role in (["--role", "sender"], ["--role", "receiver", "--expect", CAND]):
            with self.subTest(role=role[1]):
                r = self.studio.run("gate.py", "handoff-check", p, *role, "--workgroup-root", wg, "--mountinfo", full)
                self.assertEqual(r.returncode, 1, r.stdout)
                self.assertIn("inside the workgroup memory tree", r.stderr)

# --- delivery: explicit route and digest-bound sends ------------------------------

    def script_approved_project(self, slug):
        self.studio.ok("init_project.py", "--slug", slug, "--brand", BRAND, "--format", "product-stunt", "--root", self.root)
        p = os.path.join(self.root, slug)
        for d in ("stills", "audio", "refs"):
            shutil.copytree(os.path.join(self.base, d), os.path.join(p, d), dirs_exist_ok=True)
        os.makedirs(os.path.join(p, "animatic"), exist_ok=True)
        shutil.copy(os.path.join(self.base, ANIMATIC), os.path.join(p, ANIMATIC))
        for f in ("shotlist.json", "brief.md"):
            shutil.copy(os.path.join(self.base, f), os.path.join(p, f))
        self.studio.ok("gate.py", "approve-script", p, "--by", "Test Lead", *ORIGIN_ARGS)
        return p

    def test_approve_script_records_an_explicit_valid_origin(self):
        slug = "solara-origin"
        self.studio.ok("init_project.py", "--slug", slug, "--brand", BRAND, "--format", "product-stunt", "--root", self.root)
        p = os.path.join(self.root, slug)
        shutil.copy(os.path.join(self.base, "shotlist.json"), os.path.join(p, "shotlist.json"))
        good = {"--destination": "studio-chat", "--thread": "1700000000.000100"}
        cases = [
            ("no destination", {"--thread": good["--thread"]}, 2, "--destination"),
            ("no thread", {"--destination": good["--destination"]}, 2, "--thread"),
            ("destination with a space", dict(good, **{"--destination": "studio chat"}), 1, "origin.destination"),
            ("thread with a space", dict(good, **{"--thread": "not a thread"}), 1, "origin.thread"),
            ("http link", dict(good, **{"--thread": "http://chat.example/thread/1"}), 1, "origin.thread"),
            ("thread too long", dict(good, **{"--thread": "t" * 513}), 1, "origin.thread"),
            ("leading separator key", dict(good, **{"--thread-key": "-studio"}), 1, "origin.thread_key"),
            ("key too long", dict(good, **{"--thread-key": "k" * 129}), 1, "origin.thread_key"),
        ]
        for name, flags, code, msg in cases:
            with self.subTest(name):
                r = self.studio.run("gate.py", "approve-script", p, "--by", "Test Lead",
                                    *[f"{k}={v}" for k, v in flags.items()])
                self.assertEqual(r.returncode, code, r.stderr)
                self.assertIn(msg, r.stderr)
                m = read_json(os.path.join(p, "manifest.json"))
                self.assertEqual((m["state"], m["origin"]), ("pitch", None))
        self.studio.ok("gate.py", "approve-script", p, "--by", "Test Lead", *ORIGIN_ARGS,
                       "--thread", "https://chat.example/threads/1700000000.000100")
        self.assertEqual(read_json(os.path.join(p, "manifest.json"))["origin"]["thread_key"], f"studio-{slug}")

    def test_prepare_send_ship_sends_only_the_reviewed_bytes_on_an_explicit_route(self):
        p = self.copy_base("ship-send")
        video = self.candidate(p)
        self.assertEqual(self.preflight(p, CAND)[0].returncode, 0)
        sha = sl.sha256_file(video)
        write_json(os.path.join(p, "reviews", "review-r1.json"), review_doc(1, "SHIP", CAND, sha, project=p))
        with open(os.path.join(p, "reviews", "review-r1.md"), "w") as f:
            f.write("SHIP\n")
        self.studio.ok("gate.py", "record-critic", p, "--verdict", "ship", "--video", CAND,
                       "--review", "reviews/review-r1.json", "--by", "agy-critic")

        sent = self.studio.ok("gate.py", "prepare-send", p, "--kind", "ship", "--file", CAND)
        calls = send_file_calls(sent.stdout)
        self.assertEqual(len(calls), 1, sent.stdout)
        call = calls[0]
        self.assertEqual((call["to"], call["thread_key"], call["continue_thread"], call["filename"]),
                         (ORIGIN["destination"], ORIGIN["thread_key"], ORIGIN["thread"], "candidate-v1.mp4"))
        self.assertEqual(call["path"], os.path.join(p, "out", f"ship-{sha[:16]}.mp4"))
        self.assertIn(sha, call["text"])
        self.assertEqual(stat.S_IMODE(os.stat(call["path"]).st_mode), 0o444)
        self.assertEqual(sl.sha256_file(call["path"]), sha)

        with open(video, "ab") as f:
            f.write(b"\0" * 16)
        changed = self.studio.run("gate.py", "prepare-send", p, "--kind", "ship", "--file", CAND)
        self.assertEqual(changed.returncode, 1)
        self.assertIn("changed since record-critic", changed.stderr)
        make_candidate(video, dur=DUR, mute=(1.0, 1.4))
        replaced = self.studio.run("gate.py", "prepare-send", p, "--kind", "ship", "--file", CAND)
        self.assertEqual(replaced.returncode, 1)
        self.assertIn("changed since record-critic", replaced.stderr)
        other = self.studio.run("gate.py", "prepare-send", p, "--kind", "ship", "--file", ANIMATIC)
        self.assertEqual(other.returncode, 1)
        self.assertIn("is not the shipped candidate", other.stderr)
        for name, origin, msg in (("missing", None, "origin (the originating destination"),
                                  ("invalid key", dict(ORIGIN, thread_key="-x"), "origin.thread_key")):
            with self.subTest(origin=name):
                edit_json(os.path.join(p, "manifest.json"), lambda m: m.update(origin=origin))
                r = self.studio.run("gate.py", "prepare-send", p, "--kind", "ship", "--file", CAND)
                self.assertEqual(r.returncode, 1)
                self.assertIn(msg, r.stderr)
                self.assertNotIn("SEND_FILE", r.stdout)

    def test_animatic_approval_freezes_exactly_the_bytes_that_were_shown(self):
        p = self.script_approved_project("solara-shown")
        sha = sl.sha256_file(os.path.join(p, ANIMATIC))

        def approve(digest=sha):
            return self.studio.run("gate.py", "approve-animatic", p, "--animatic", ANIMATIC, "--sha256", digest,
                                   "--by", "Test Lead")
        unshown = approve()
        self.assertEqual(unshown.returncode, 1)
        self.assertIn("run gate.py prepare-send --kind animatic", unshown.stderr)
        stale = self.studio.run("gate.py", "prepare-send", p, "--kind", "animatic", "--file", ANIMATIC,
                                "--expected-sha256", "0" * 64)
        self.assertEqual(stale.returncode, 1)
        self.assertIn("changed after it was built", stale.stderr)
        self.assertIsNone(read_json(os.path.join(p, "manifest.json"))["shown"]["animatic"])
        saved = read_json(os.path.join(p, "manifest.json"))["origin"]
        edit_json(os.path.join(p, "manifest.json"), lambda m: m.update(origin=None))
        no_route = self.studio.run("gate.py", "prepare-send", p, "--kind", "animatic", "--file", ANIMATIC,
                                   "--expected-sha256", sha)
        self.assertEqual(no_route.returncode, 1)
        self.assertIn("origin", no_route.stderr)
        edit_json(os.path.join(p, "manifest.json"), lambda m: m.update(origin=saved))

        self.assertEqual(self.preflight(p, ANIMATIC, "--animatic-mode")[0].returncode, 0)
        calls = self.show_animatic(p)
        self.assertEqual([c["filename"] for c in calls],
                         ["animatic-v1.mp4", os.path.basename(sl.safezone_sheet_rel(sha, animatic_mode=True))])
        for c in calls:
            self.assertEqual((c["to"], c["thread_key"], c["continue_thread"]),
                             (ORIGIN["destination"], "studio-solara-shown", ORIGIN["thread"]))
            self.assertEqual(stat.S_IMODE(os.stat(c["path"]).st_mode), 0o444)
        self.assertEqual(sl.sha256_file(calls[0]["path"]), sha)
        shown = read_json(os.path.join(p, "manifest.json"))["shown"]["animatic"]
        self.assertEqual((shown["path"], shown["sha256"], shown["staged_path"]),
                         (ANIMATIC, sha, f"animatic/delivery-{sha[:16]}.mp4"))

        wrong = approve("f" * 64)
        self.assertEqual(wrong.returncode, 1)
        self.assertIn("is not what was shown", wrong.stderr)
        live = os.path.join(p, ANIMATIC)
        with open(live, "rb") as f:
            original = f.read()
        make_candidate(live, dur=DUR)
        swapped = approve()
        self.assertEqual(swapped.returncode, 1)
        self.assertIn("changed after it was shown", swapped.stderr)
        self.assertEqual(read_json(os.path.join(p, "manifest.json"))["state"], "script_approved")
        with open(live, "wb") as f:
            f.write(original)
        self.assertEqual(approve().returncode, 0)
        self.assertEqual(read_json(os.path.join(p, "manifest.json"))["frozen"]["animatic_sha256"], sha)

# --- rework: reopen and fresh script reapproval -------------------------------------

    def kill_base_copy(self, name):
        p = self.copy_base(name)
        self.assertEqual(self.preflight(p, CAND)[0].returncode, 0)
        sha = sl.sha256_file(self.candidate(p))
        write_json(os.path.join(p, "reviews", "review-r1.json"), review_doc(1, "KILL", CAND, sha, [
            {"trigger": "script_hook_failure", "at_s": 0.5, "evidence": "the hook lands late"}], project=p))
        with open(os.path.join(p, "reviews", "review-r1.md"), "w") as f:
            f.write("KILL\n")
        self.studio.ok("gate.py", "record-critic", p, "--verdict", "kill", "--video", CAND,
                       "--review", "reviews/review-r1.json", "--by", "agy-critic")
        return p

    def assert_back_at_pitch(self, p, came_from):
        m = read_json(os.path.join(p, "manifest.json"))
        self.assertEqual((m["state"], m["approvals"], m["estimated_spend_usd"]), ("pitch", {}, 0))
        self.assertEqual(m["shown"], {"animatic": None})
        self.assertEqual(m["frozen"], {"animatic_sha256": None, "candidate_sha256": None, "candidate_path": None})
        self.assertEqual((m["history"][-1]["from"], m["history"][-1]["to"]), (came_from, "pitch"))
        self.assertEqual(m["origin"], ORIGIN)
        for cmd in (["approve-animatic", "--animatic", ANIMATIC, "--sha256", "0" * 64],
                    ["start-production", "--estimated-spend-usd", "1"]):
            with self.subTest(blocked=cmd[0]):
                r = self.studio.run("gate.py", cmd[0], p, *cmd[1:], "--by", "Test Lead")
                self.assertEqual(r.returncode, 1)
                self.assertIn("illegal approval transition 'pitch'", r.stderr)

    def test_reopen_to_pitch_from_production_needs_a_fresh_script_approval(self):
        p = self.copy_base("rework-pitch")
        self.studio.ok("gate.py", "reopen", p, "--to", "pitch", "--by", "Test Lead", "--note", "VO line changes")
        self.assert_back_at_pitch(p, "production")
        self.assert_fails_only(p, CAND, {"manifest.gates"})

        edit_json(os.path.join(p, "shotlist.json"), lambda s: s["shots"][0].update(caption="Cold-pressed. Bright. Done."))
        self.studio.ok("gate.py", "approve-script", p, "--by", "Test Lead", *ORIGIN_ARGS)
        built = self.studio.ok("build_animatic.py", p, "--safezones", "--out", "animatic/animatic-v2.mp4")
        sha = re.search(r"^SHA256 ([0-9a-f]{64})$", built.stdout, re.MULTILINE).group(1)
        self.assertEqual(self.preflight(p, "animatic/animatic-v2.mp4", "--animatic-mode")[0].returncode, 0)
        self.studio.ok("gate.py", "prepare-send", p, "--kind", "animatic", "--file", "animatic/animatic-v2.mp4",
                       "--expected-sha256", sha)
        self.studio.ok("gate.py", "approve-animatic", p, "--animatic", "animatic/animatic-v2.mp4", "--sha256", sha,
                       "--by", "Test Lead")
        self.studio.ok("gate.py", "start-production", p, "--estimated-spend-usd", "12", "--by", "Test Producer")
        proc, rep, failed = self.preflight(p, CAND)
        self.assertEqual((proc.returncode, failed), (0, set()), proc.stdout)
        m = read_json(os.path.join(p, "manifest.json"))
        self.assertEqual([h["to"] for h in m["history"]][-5:],
                         ["production", "pitch", "script_approved", "animatic_approved", "production"])

    def test_reopen_to_pitch_after_a_kill_clears_every_approval(self):
        p = self.kill_base_copy("rework-kill-pitch")
        self.studio.ok("gate.py", "reopen", p, "--to", "pitch", "--by", "Test Lead")
        self.assert_back_at_pitch(p, "critic_kill")

    def test_reopen_targets_clear_exactly_what_follows_them(self):
        for target, came_from, kept in (("script_approved", "production", ["script"]),
                                        ("animatic_approved", "production", ["animatic", "script"]),
                                        ("production", "critic_kill", ["animatic", "script", "spend"])):
            with self.subTest(target):
                p = self.kill_base_copy(f"rework-{target}") if came_from == "critic_kill" else self.copy_base(f"rework-{target}")
                before = read_json(os.path.join(p, "manifest.json"))
                self.studio.ok("gate.py", "reopen", p, "--to", target, "--by", "Test Lead")
                m = read_json(os.path.join(p, "manifest.json"))
                self.assertEqual((m["state"], sorted(m["approvals"])), (target, kept))
                self.assertEqual((m["frozen"]["candidate_sha256"], m["frozen"]["candidate_path"]), (None, None))
                keeps_animatic = target in ("animatic_approved", "production")
                self.assertEqual(m["frozen"]["animatic_sha256"],
                                 before["frozen"]["animatic_sha256"] if keeps_animatic else None)
                self.assertEqual(m["shown"]["animatic"] is None, not keeps_animatic)
        p = self.copy_base("rework-illegal")
        same = self.studio.run("gate.py", "reopen", p, "--to", "production", "--by", "Test Lead")
        self.assertEqual(same.returncode, 1)
        self.assertIn("illegal reopen transition 'production' -> 'production'", same.stderr)
        forward = self.studio.run("gate.py", "approve-script", p, "--by", "Test Lead", *ORIGIN_ARGS)
        self.assertEqual(forward.returncode, 1)
        self.assertIn("illegal approval transition 'production' -> 'script_approved'", forward.stderr)
        p = self.copy_base("rework-shipped")
        self.assertEqual(self.preflight(p, CAND)[0].returncode, 0)
        write_json(os.path.join(p, "reviews", "review-r1.json"),
                   review_doc(1, "SHIP", CAND, sl.sha256_file(self.candidate(p)), project=p))
        with open(os.path.join(p, "reviews", "review-r1.md"), "w") as f:
            f.write("SHIP\n")
        self.studio.ok("gate.py", "record-critic", p, "--verdict", "ship", "--video", CAND,
                       "--review", "reviews/review-r1.json", "--by", "agy-critic")
        for target in sl.REOPEN_TARGETS:
            with self.subTest(shipped=target):
                r = self.studio.run("gate.py", "reopen", p, "--to", target, "--by", "Test Lead")
                self.assertEqual(r.returncode, 1)
                self.assertIn("illegal reopen transition 'critic_ship'", r.stderr)

    # --- Gate 2: each animatic's own safe-zone sheet -----------------------------------

    def second_animatic(self, p):
        edit_json(os.path.join(p, "shotlist.json"), lambda s: s["shots"][0].update(still_path="stills/s02.png"))
        built = self.studio.ok("build_animatic.py", p, "--safezones", "--out", "animatic/animatic-v2.mp4")
        return re.search(r"^SHA256 ([0-9a-f]{64})$", built.stdout, re.MULTILINE).group(1)

    def test_each_preflight_writes_its_own_digest_keyed_safe_zone_sheet(self):
        p = self.copy_base("two-sheets")
        sha1 = sl.sha256_file(os.path.join(p, ANIMATIC))
        sha2 = self.second_animatic(p)
        _, rep1, _ = self.preflight(p, ANIMATIC, "--animatic-mode")
        first = sl.sha256_file(os.path.join(p, rep1["safezone_sheet"]))
        _, rep2, _ = self.preflight(p, "animatic/animatic-v2.mp4", "--animatic-mode")
        self.assertEqual((rep1["safezone_sheet"], rep2["safezone_sheet"]),
                         (sl.safezone_sheet_rel(sha1, animatic_mode=True), sl.safezone_sheet_rel(sha2, animatic_mode=True)))
        self.assertNotEqual(rep1["safezone_sheet"], rep2["safezone_sheet"])
        self.assertEqual(sl.sha256_file(os.path.join(p, rep1["safezone_sheet"])), first)
        self.assertEqual(rep1["safezone_sheet_sha256"], first)

    def test_prepare_send_animatic_sends_only_its_own_preflighted_sheet(self):
        p = self.script_approved_project("solara-sheet")
        sha = sl.sha256_file(os.path.join(p, ANIMATIC))

        def prepare(*extra):
            return self.studio.run("gate.py", "prepare-send", p, "--kind", "animatic", "--file", ANIMATIC,
                                   "--expected-sha256", sha, *extra)
        missing = prepare()
        self.assertEqual(missing.returncode, 1)
        self.assertIn("no animatic preflight for this exact file", missing.stderr)

        edit_json(os.path.join(p, "shotlist.json"), lambda s: s["shots"][1].update(transition_in="css_whip"))
        self.assertEqual(self.preflight(p, ANIMATIC, "--animatic-mode")[1]["status"], "FAIL")
        failing = prepare()
        self.assertEqual(failing.returncode, 1)
        self.assertIn("is not a passing animatic preflight", failing.stderr)
        edit_json(os.path.join(p, "shotlist.json"), lambda s: s["shots"][1].update(transition_in="match_cut"))
        _, rep, _ = self.preflight(p, ANIMATIC, "--animatic-mode")
        self.assertEqual(rep["status"], "PASS")

        self.second_animatic(p)
        _, rep2, _ = self.preflight(p, "animatic/animatic-v2.mp4", "--animatic-mode")
        other = prepare("--sheet", rep2["safezone_sheet"])
        self.assertEqual(other.returncode, 1)
        self.assertIn("is not this animatic's safe-zone sheet", other.stderr)
        own_sheet = os.path.join(p, rep["safezone_sheet"])
        with open(own_sheet, "rb") as f:
            original = f.read()
        shutil.copy(os.path.join(p, rep2["safezone_sheet"]), own_sheet)
        altered = prepare()
        self.assertEqual(altered.returncode, 1)
        self.assertIn("changed after preflight", altered.stderr)
        self.assertIsNone(read_json(os.path.join(p, "manifest.json"))["shown"]["animatic"])
        with open(own_sheet, "wb") as f:
            f.write(original)

        calls = send_file_calls(self.studio.ok("gate.py", "prepare-send", p, "--kind", "animatic", "--file", ANIMATIC,
                                               "--expected-sha256", sha).stdout)
        self.assertEqual([sl.sha256_file(c["path"]) for c in calls], [sha, rep["safezone_sheet_sha256"]])
        for c in calls:
            self.assertEqual(stat.S_IMODE(os.stat(c["path"]).st_mode), 0o444)
            self.assertEqual((c["to"], c["thread_key"], c["continue_thread"]),
                             (ORIGIN["destination"], "studio-solara-sheet", ORIGIN["thread"]))
        shown = read_json(os.path.join(p, "manifest.json"))["shown"]["animatic"]
        self.assertEqual((shown["sheet"]["path"], shown["sheet"]["sha256"]),
                         (rep["safezone_sheet"], rep["safezone_sheet_sha256"]))

    def test_default_animatic_is_a_clean_preview_and_diagnostics_are_opt_in(self):
        p = self.script_approved_project("solara-clean")
        z = sl.scaled_safe_zones(W, H)
        orange, slate_grey = (0xE8, 0xA3, 0x3D), (0x2A, 0x2A, 0x2A)
        top_band, header = (W // 2, z["top"] // 2), (W // 2, z["top"] + 24 + max(18, W // 30) // 2)
        caption = (W // 2, H - z["bottom"] - 60)

        def build(out, *flags):
            self.studio.ok("build_animatic.py", p, "--out", out, *flags)
            return os.path.join(p, out)

        def near(rgb, want, tol=16):
            return all(abs(a - b) <= tol for a, b in zip(rgb, want))

        clean = build("animatic/clean.mp4")
        self.assertTrue(near(pixel(clean, 1.0, *top_band), orange), "top UI band is tinted by default")
        self.assertTrue(near(pixel(clean, 1.0, *header), orange), "debug header burned by default")
        self.assertFalse(near(pixel(clean, 1.0, *caption), orange), "caption preview missing")
        proc, rep, _ = self.preflight(p, "animatic/clean.mp4", "--animatic-mode")
        self.assertEqual((proc.returncode, rep["status"]), (0, "PASS"), proc.stdout)

        zoned = build("animatic/zoned.mp4", "--safezones")
        self.assertLess(pixel(zoned, 1.0, *top_band)[1], orange[1] - 30, "--safezones must tint the top band red")
        labelled = build("animatic/labelled.mp4", "--burn-labels")
        self.assertFalse(near(pixel(labelled, 1.0, *header), orange), "--burn-labels must burn the header")

        edit_json(os.path.join(p, "shotlist.json"), lambda s: s["shots"][1].pop("still_path"))
        slated = build("animatic/slated.mp4", "--allow-slates")
        self.assertTrue(near(pixel(slated, 3.0, *top_band), slate_grey), "slate should be plain grey")
        self.assertFalse(near(pixel(slated, 3.0, *header), slate_grey), "a slate must carry its header")
        self.assertTrue(near(pixel(slated, 1.0, *header), orange), "a real still must stay clean beside a slate")
        build("animatic/slated-labelled.mp4", "--allow-slates", "--burn-labels")

    def test_animatics_differing_only_in_audio_get_distinct_safe_zone_sheets(self):
        p = self.script_approved_project("solara-audio-only")
        ffmpeg("-f", "lavfi", "-i", tone(0.08, 440, DUR), os.path.join(p, "audio", "bed-alt.wav"))
        self.studio.ok("build_animatic.py", p, "--out", ANIMATIC, "--force")
        edit_json(os.path.join(p, "shotlist.json"), lambda s: s.update(music_bed="audio/bed-alt.wav"))
        self.studio.ok("build_animatic.py", p, "--out", "animatic/animatic-v2.mp4")
        _, rep1, _ = self.preflight(p, ANIMATIC, "--animatic-mode")
        _, rep2, _ = self.preflight(p, "animatic/animatic-v2.mp4", "--animatic-mode")
        self.assertEqual((rep1["status"], rep2["status"]), ("PASS", "PASS"))
        self.assertNotEqual(rep1["video_sha256"], rep2["video_sha256"])
        self.assertNotEqual(sl.sha256_file(os.path.join(p, rep1["safezone_sheet"])),
                            sl.sha256_file(os.path.join(p, rep2["safezone_sheet"])),
                            "send_file refuses a second sheet with the same bytes as the first")

    def test_prepare_send_animatic_captions_explain_the_preview_in_plain_words(self):
        p = self.script_approved_project("solara-captions")
        built = self.studio.ok("build_animatic.py", p, "--out", ANIMATIC, "--force")
        sha = re.search(r"^SHA256 ([0-9a-f]{64})$", built.stdout, re.MULTILINE).group(1)
        _, rep, _ = self.preflight(p, ANIMATIC, "--animatic-mode")
        self.assertEqual(rep["status"], "PASS")
        calls = send_file_calls(self.studio.ok("gate.py", "prepare-send", p, "--kind", "animatic", "--file", ANIMATIC,
                                               "--expected-sha256", sha).stdout)
        name = os.path.basename(ANIMATIC)
        self.assertEqual([c["text"] for c in calls], [
            f"Gate 2 timing preview (still-frame animatic, $0 — real video motion happens in Gate 3): {name} · "
            f"SHA-256 {sha}",
            f"Safe-zone check for {name} (red = Reels/TikTok UI dead zones) · SHA-256 {rep['safezone_sheet_sha256']}",
        ])
        for c in calls:
            self.assertEqual((c["to"], c["thread_key"], c["continue_thread"]),
                             (ORIGIN["destination"], "studio-solara-captions", ORIGIN["thread"]))

    def test_gate2_docs_build_the_clean_animatic(self):
        with open(os.path.join(sl.SKILL_DIR, "SKILL.md"), encoding="utf-8") as f:
            skill = f.read()
        gate2 = skill[skill.index("### Gate 2"):skill.index("### Gate 3")]
        builds = [ln.strip() for ln in gate2.splitlines() if "scripts/build_animatic.py" in ln]
        self.assertEqual(builds, ["python3 <skill-dir>/scripts/build_animatic.py <project>"])
        self.assertIn("$0 still-frame timing preview", gate2)

# --- preflight reads one snapshot ---------------------------------------------------

    SWAP_DURING = (
        "import shutil, sys\n"
        "sys.path.insert(0, sys.argv[1])\n"
        "import preflight_cut\n"
        "point, source, live = sys.argv[2:5]\n"
        "original = getattr(preflight_cut, point)\n"
        "def swapped(*args, **kwargs):\n"
        "    shutil.copyfile(source, live)\n"
        "    return original(*args, **kwargs)\n"
        "setattr(preflight_cut, point, swapped)\n"
        "sys.argv = ['preflight_cut.py', *sys.argv[5:]]\n"
        "preflight_cut.main()\n"
    )

    def preflight_with_rebuild(self, p, rel, replacement, point, tmpdir, *flags):
        """Preflight rel while another process overwrites it with replacement just before `point` runs."""
        wrapper = os.path.join(self.tmp, "swap_during_preflight.py")
        with open(wrapper, "w", encoding="utf-8") as f:
            f.write(self.SWAP_DURING)
        env = dict(self.studio.env, TMPDIR=tmpdir)
        return subprocess.run([sys.executable, wrapper, HERE, point, replacement, os.path.join(p, rel), p, rel, *flags],
                              env=env, capture_output=True, text=True, stdin=subprocess.DEVNULL, timeout=300)

    def test_a_rebuild_during_preflight_cannot_mix_two_files_into_one_report(self):
        tmpdir = os.path.join(self.tmp, "preflight-tmp")
        os.makedirs(tmpdir)
        reference = self.copy_base("snapshot-reference")
        _, clean, _ = self.preflight(reference, CAND)
        clean_sheet = sl.sha256_file(os.path.join(reference, clean["safezone_sheet"]))
        rebuilt = os.path.join(self.tmp, "rebuilt-candidate.mp4")
        make_candidate(rebuilt, freeze=(1.0, 7.0))
        other = self.copy_base("snapshot-other")
        shutil.copy(rebuilt, self.candidate(other))
        _, other_rep, _ = self.preflight(other, CAND)
        other_sheet = sl.sha256_file(os.path.join(other, other_rep["safezone_sheet"]))
        self.assertNotEqual(clean_sheet, other_sheet)
        sha_a = sl.sha256_file(self.candidate(reference))

        for point in ("analyse", "safezone_sheet"):
            with self.subTest(rebuilt_before=point):
                p = self.copy_base(f"snapshot-{point}")
                r = self.preflight_with_rebuild(p, CAND, rebuilt, point, tmpdir)
                self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
                self.assertEqual(sl.sha256_file(self.candidate(p)), sl.sha256_file(rebuilt))
                rep = read_json(os.path.join(p, sl.preflight_report_rel(sha_a)))
                self.assertEqual((rep["video_sha256"], rep["status"], rep["safezone_sheet"]),
                                 (sha_a, "PASS", clean["safezone_sheet"]))
                sheet = sl.sha256_file(os.path.join(p, rep["safezone_sheet"]))
                self.assertEqual((sheet, rep["safezone_sheet_sha256"]), (clean_sheet, clean_sheet))
                self.assertNotEqual(sheet, other_sheet)
                self.assertEqual(rep["measurements"]["duration_s"], clean["measurements"]["duration_s"])
                refused = self.studio.run("critic_packet.py", p, CAND, "--round", "1")
                self.assertEqual(refused.returncode, 1)
                self.assertIn("no production preflight for this exact file", refused.stderr)
                self.assertEqual(os.listdir(tmpdir), [])

        p = self.script_approved_project("solara-snapshot")
        sha_v2 = self.second_animatic(p)
        r = self.preflight_with_rebuild(p, ANIMATIC, os.path.join(p, "animatic", "animatic-v2.mp4"), "safezone_sheet",
                                        tmpdir, "--animatic-mode")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        sha_v1 = sl.sha256_file(os.path.join(self.base, ANIMATIC))
        rep = read_json(os.path.join(p, sl.preflight_report_rel(sha_v1, animatic_mode=True)))
        self.assertEqual(rep["video_sha256"], sha_v1)
        for expected in (sha_v2, sha_v1):
            with self.subTest(prepare_send_expects=expected[:8]):
                refused = self.studio.run("gate.py", "prepare-send", p, "--kind", "animatic", "--file", ANIMATIC,
                                          "--expected-sha256", expected)
                self.assertEqual(refused.returncode, 1)
                self.assertRegex(refused.stderr, "no animatic preflight for this exact file|changed after it was built")
        self.assertEqual(os.listdir(tmpdir), [])

        with open(os.path.join(p, "out", "playlist-disguised.mp4"), "w") as f:
            f.write("ffconcat version 1.0\nfile 'missing.mp4'\n")
        failed = subprocess.run([sys.executable, os.path.join(HERE, "preflight_cut.py"), p, "out/playlist-disguised.mp4"],
                                env=dict(self.studio.env, TMPDIR=tmpdir), capture_output=True, text=True,
                                stdin=subprocess.DEVNULL, timeout=120)
        self.assertEqual(failed.returncode, 1)
        self.assertIn("ffprobe refused", failed.stderr)
        self.assertEqual(os.listdir(tmpdir), [])

    def test_printed_dispatcher_commands_survive_spaces_in_the_video_name(self):
        p = self.copy_base("spaced-name")
        spaced = "out/candidate v1 final.mp4"
        shutil.copy(self.candidate(p), os.path.join(p, spaced))
        self.assertEqual(self.preflight(p, spaced)[0].returncode, 0)
        self.studio.ok("critic_packet.py", p, spaced, "--round", "1")
        with open(os.path.join(p, "reviews", "critic-packet-r1.md"), encoding="utf-8") as f:
            packet = f.read()
        commands = re.findall(r"^\s*`(python3 [^`]+)`$", packet, re.MULTILINE)
        record = [shlex.split(c) for c in commands if " record-critic " in c]
        spot = [shlex.split(c) for c in commands if "extract_spot_frames.py" in c]
        ship = [shlex.split(c) for c in commands if " prepare-send " in c]
        self.assertEqual((len(record), len(spot), len(ship)), (1, 1, 1), commands)
        self.assertEqual(ship[0][2:6], ["prepare-send", p, "--kind", "ship"])
        self.assertEqual(ship[0][ship[0].index("--file") + 1], spaced)
        for argv in (record[0], spot[0]):
            self.assertIn(p, argv)
        self.assertEqual(record[0][record[0].index("--video") + 1], spaced)
        self.assertEqual(record[0][record[0].index("--review") + 1], "reviews/review-r1.json")
        self.assertEqual(spot[0][3], spaced)
        block = re.search(r"```json\n(.*?)\n```", packet, re.DOTALL)
        self.assertIsNotNone(block, "the packet carries a JSON review example")
        example = json.loads(block.group(1))
        self.assertEqual(example["video_path"], spaced)

    def test_record_critic_accepts_every_review_trigger_and_rejects_unknown(self):
        seeded = self.copy_base("trigger-seeded")
        self.assertEqual(self.preflight(seeded, CAND)[0].returncode, 0)
        sha = sl.sha256_file(self.candidate(seeded))
        for trigger in sl.REVIEW_TRIGGERS:
            with self.subTest(trigger=trigger):
                p = os.path.join(self.tmp, f"trigger-{trigger}")
                shutil.copytree(seeded, p)
                evidence = f"observed concrete failure for {trigger}"
                write_json(os.path.join(p, "reviews", "review-r1.json"), review_doc(1, "KILL", CAND, sha, [
                    {"trigger": trigger, "at_s": 2.4, "evidence": evidence}], project=p))
                with open(os.path.join(p, "reviews", "review-r1.md"), "w", encoding="utf-8") as f:
                    f.write(f"KILL\nt=2.4 · {trigger} · {evidence}\n")
                self.studio.ok("gate.py", "record-critic", p, "--verdict", "kill", "--video", CAND,
                               "--review", "reviews/review-r1.json", "--by", "agy-critic")
                self.assertEqual(read_json(os.path.join(p, "manifest.json"))["state"], "critic_kill")

        p = os.path.join(self.tmp, "trigger-invalid")
        shutil.copytree(seeded, p)
        write_json(os.path.join(p, "reviews", "review-r1.json"), review_doc(1, "KILL", CAND, sha, [
            {"trigger": "not_a_real_trigger", "at_s": 1.0, "evidence": "bogus"}], project=p))
        with open(os.path.join(p, "reviews", "review-r1.md"), "w", encoding="utf-8") as f:
            f.write("KILL\n")
        bad = self.studio.run("gate.py", "record-critic", p, "--verdict", "kill", "--video", CAND,
                              "--review", "reviews/review-r1.json", "--by", "agy-critic")
        self.assertEqual(bad.returncode, 1)
        self.assertIn("auto_kill[0] needs trigger in", bad.stderr)
        self.assertEqual(read_json(os.path.join(p, "manifest.json"))["state"], "production")

    def test_tightened_safe_zones_apply_to_animatic_and_safezone_sheet(self):
        self.assertEqual(sl.SAFE_ZONES, {"top": 270, "bottom": 460, "right": 160, "left": 40})
        p = self.script_approved_project("solara-tight-zones")
        orange = (0xE8, 0xA3, 0x3D)

        def near(rgb, want, tol=16):
            return all(abs(a - b) <= tol for a, b in zip(rgb, want))

        self.studio.ok("build_animatic.py", p, "--out", "animatic/tight-clean.mp4")
        clean = os.path.join(p, "animatic", "tight-clean.mp4")
        self.assertTrue(near(pixel(clean, 1.0, 540, 1540), orange), "caption must stay above bottom 460px exclusion zone")
        self.assertFalse(near(pixel(clean, 1.0, 540, 1400), orange), "caption must land above y=1460")

        self.studio.ok("build_animatic.py", p, "--safezones", "--out", "animatic/tight-zoned.mp4")
        zoned = os.path.join(p, "animatic", "tight-zoned.mp4")
        for label, xy in (("top-expanded", (540, 240)), ("bottom-expanded", (540, 1520)),
                          ("right-expanded", (930, 960)), ("left-band", (20, 960))):
            with self.subTest(animatic_zone=label):
                self.assertLess(pixel(zoned, 1.0, *xy)[1], orange[1] - 30, f"{label} should be red-tinted")
        self.assertTrue(near(pixel(zoned, 1.0, 540, 960), orange), "interior safe area must stay unshaded")

        # Preflight safe-zone contact sheet scales 1080x1920 -> 270x480 tiles (+4px white pad on all sides):
        # scaled dead zones are top=68, bottom=115, right=40, left=10.
        proc, rep, _ = self.preflight(p, "animatic/tight-clean.mp4", "--animatic-mode")
        self.assertEqual((proc.returncode, rep["status"]), (0, "PASS"), proc.stdout)
        self.assertEqual(rep["safe_zone_policy_id"], sl.safe_zone_policy_id())
        self.assertEqual(rep["safe_zone_policy"], sl.safe_zone_policy())
        sheet = os.path.join(p, rep["safezone_sheet"])
        for label, xy in (("sheet-top-expanded", (4 + 135, 4 + 56)),
                          ("sheet-bottom-expanded", (4 + 135, 4 + 385)),
                          ("sheet-right-expanded", (4 + 233, 4 + 240))):
            with self.subTest(sheet_zone=label):
                self.assertLess(image_pixel(sheet, *xy)[1], orange[1] - 30, f"{label} should be red-tinted")
        self.assertTrue(near(image_pixel(sheet, 4 + 135, 4 + 240), orange), "sheet interior must stay unshaded")

    def test_stale_safe_zone_policy_evidence_is_refused_across_all_gates(self):
        p_anim = self.script_approved_project("solara-stale-anim")
        anim_rel = "animatic/stale-check.mp4"
        self.studio.ok("build_animatic.py", p_anim, "--out", anim_rel)
        anim_sha = sl.sha256_file(os.path.join(p_anim, anim_rel))
        proc, rep, _ = self.preflight(p_anim, anim_rel, "--animatic-mode")
        self.assertEqual((proc.returncode, rep["status"]), (0, "PASS"))
        rep_abs = os.path.join(p_anim, sl.preflight_report_rel(anim_sha, animatic_mode=True))

        legacy_anim_rel = f"reviews/preflight-animatic-{anim_sha[:8]}.json"
        shutil.move(rep_abs, os.path.join(p_anim, legacy_anim_rel))
        r_legacy_prep = self.studio.run("gate.py", "prepare-send", p_anim, "--kind", "animatic",
                                        "--file", anim_rel, "--expected-sha256", anim_sha)
        self.assertEqual(r_legacy_prep.returncode, 1)
        self.assertIn("no animatic preflight for this exact file", r_legacy_prep.stderr)

        shutil.move(os.path.join(p_anim, legacy_anim_rel), rep_abs)
        edit_json(rep_abs, lambda d: d.update(safe_zone_policy_id="00000000"))
        r_stale_prep = self.studio.run("gate.py", "prepare-send", p_anim, "--kind", "animatic",
                                       "--file", anim_rel, "--expected-sha256", anim_sha)
        self.assertEqual(r_stale_prep.returncode, 1)
        self.assertIn("different safe-zone policy", r_stale_prep.stderr)

        edit_json(rep_abs, lambda d: d.update(safe_zone_policy_id=sl.safe_zone_policy_id()))
        self.studio.ok("gate.py", "prepare-send", p_anim, "--kind", "animatic",
                       "--file", anim_rel, "--expected-sha256", anim_sha)
        edit_json(os.path.join(p_anim, "manifest.json"),
                  lambda m: m["shown"]["animatic"]["sheet"].pop("safe_zone_policy_id", None))
        r_stale_app = self.studio.run("gate.py", "approve-animatic", p_anim, "--animatic", anim_rel,
                                      "--sha256", anim_sha, "--by", "Test Lead")
        self.assertEqual(r_stale_app.returncode, 1)
        self.assertIn("outdated safe-zone policy", r_stale_app.stderr)

        p_prod = self.copy_base("solara-stale-prod")
        self.assertEqual(self.preflight(p_prod, CAND)[0].returncode, 0)
        cand_sha = sl.sha256_file(self.candidate(p_prod))
        prod_rep_abs = os.path.join(p_prod, sl.preflight_report_rel(cand_sha))
        current_sheet_sha = read_json(prod_rep_abs)["safezone_sheet_sha256"]
        edit_json(prod_rep_abs, lambda d: d.pop("safe_zone_policy_id", None))

        r_pkt = self.studio.run("critic_packet.py", p_prod, CAND, "--round", "1")
        self.assertEqual(r_pkt.returncode, 1)
        self.assertIn("different safe-zone policy", r_pkt.stderr)

        write_json(os.path.join(p_prod, "reviews", "review-r1.json"),
                   review_doc(1, "SHIP", CAND, cand_sha, [], sheet_sha=current_sheet_sha))
        with open(os.path.join(p_prod, "reviews", "review-r1.md"), "w", encoding="utf-8") as f:
            f.write("SHIP\n")
        r_rec = self.studio.run("gate.py", "record-critic", p_prod, "--verdict", "ship",
                                "--video", CAND, "--review", "reviews/review-r1.json", "--by", "agy-critic")
        self.assertEqual(r_rec.returncode, 1)
        self.assertIn("different safe-zone policy", r_rec.stderr)

        edit_json(prod_rep_abs, lambda d: d.update(safe_zone_policy_id=sl.safe_zone_policy_id()))
        legacy_review = review_doc(1, "SHIP", CAND, cand_sha, [], sheet_sha=current_sheet_sha)
        legacy_review.pop("safe_zone_policy_id")
        legacy_review.pop("safezone_sheet_sha256")
        for case_name, bad_doc, msg in (
            ("missing review policy fields", legacy_review, "missing review keys"),
            ("old review policy id", review_doc(1, "SHIP", CAND, cand_sha, [], policy_id="00000000", sheet_sha=current_sheet_sha),
             "safe-zone policy"),
            ("old review sheet sha", review_doc(1, "SHIP", CAND, cand_sha, [], sheet_sha="1" * 64),
             "safe-zone sheet"),
        ):
            with self.subTest(stale_review=case_name):
                write_json(os.path.join(p_prod, "reviews", "review-r1.json"), bad_doc)
                r_old = self.studio.run("gate.py", "record-critic", p_prod, "--verdict", "ship",
                                        "--video", CAND, "--review", "reviews/review-r1.json", "--by", "agy-critic")
                self.assertEqual(r_old.returncode, 1)
                self.assertIn(msg, r_old.stderr)
        self.assertEqual(read_json(os.path.join(p_prod, "manifest.json"))["state"], "production")

        write_json(os.path.join(p_prod, "reviews", "review-r1.json"),
                   review_doc(1, "SHIP", CAND, cand_sha, [], sheet_sha=current_sheet_sha))
        self.studio.ok("gate.py", "record-critic", p_prod, "--verdict", "ship",
                       "--video", CAND, "--review", "reviews/review-r1.json", "--by", "agy-critic")
        edit_json(os.path.join(p_prod, "manifest.json"),
                  lambda m: m["frozen"].update(safe_zone_policy_id="00000000"))
        r_stale_ship = self.studio.run("gate.py", "prepare-send", p_prod, "--kind", "ship", "--file", CAND)
        self.assertEqual(r_stale_ship.returncode, 1)
        self.assertIn("critic_ship is terminal", r_stale_ship.stderr)

        os.unlink(prod_rep_abs)
        r_stale_ship_no_cur = self.studio.run("gate.py", "prepare-send", p_prod, "--kind", "ship", "--file", CAND)
        self.assertEqual(r_stale_ship_no_cur.returncode, 1)
        self.assertIn("critic_ship is terminal", r_stale_ship_no_cur.stderr)

    def test_dir_fd_primitives_refuse_moved_out_parents_and_no_clobber_staging(self):
        proj = self.copy_base("solara-dirfd")
        outside = self.outside_dir("dirfd-outside")
        moved_sub = os.path.join(self.tmp, "moved-sub")
        moved_bparent = os.path.join(self.tmp, "moved-bparent")

        os.makedirs(os.path.join(proj, "sub"), exist_ok=True)
        with self.assertRaises(sl.StudioError):
            with sl.atomic_output(proj, "sub/out.txt") as tmpf:
                with open(tmpf, "w", encoding="utf-8") as f:
                    f.write("must-not-escape")
                os.rename(os.path.join(proj, "sub"), moved_sub)
                os.symlink(outside, os.path.join(proj, "sub"))
        self.assertEqual(os.listdir(outside), [])
        self.assertEqual(os.listdir(moved_sub), [])

        os.makedirs(os.path.join(proj, "bparent"), exist_ok=True)
        with self.assertRaises(sl.StudioError):
            with sl.atomic_bundle(proj, "bparent/pkg", owner="test_owner") as b:
                b.write_text("item.txt", "must-not-escape")
                os.rename(os.path.join(proj, "bparent"), moved_bparent)
                with open(os.path.join(moved_bparent, "user-file.txt"), "w", encoding="utf-8") as uf:
                    uf.write("keep-me")
                os.symlink(outside, os.path.join(proj, "bparent"))
        self.assertEqual(os.listdir(outside), [])
        self.assertEqual(os.listdir(moved_bparent), ["user-file.txt"])

        intervening = os.path.join(proj, "out", "ship-existing.mp4")
        with open(intervening, "wb") as f:
            f.write(b"EXISTING-OWNER-BYTES")
        with self.assertRaises(sl.StudioError):
            sl.stage_readonly(proj, b"NEW-BYTES", hashlib.sha256(b"NEW-BYTES").hexdigest(), "out/ship-existing.mp4")
        with open(intervening, "rb") as f:
            self.assertEqual(f.read(), b"EXISTING-OWNER-BYTES")

        raced = os.path.join(proj, "out", "ship-raced.mp4")
        orig_write_all = sl._write_all_fd

        def race_write_all(fd, data):
            orig_write_all(fd, data)
            if not os.path.exists(raced):
                with open(raced, "wb") as rf:
                    rf.write(b"INTERVENING-RACE-BYTES")

        sl._write_all_fd = race_write_all
        try:
            with self.assertRaises(sl.StudioError):
                sl.stage_readonly(proj, b"LOSING-BYTES", hashlib.sha256(b"LOSING-BYTES").hexdigest(), "out/ship-raced.mp4")
        finally:
            sl._write_all_fd = orig_write_all
        with open(raced, "rb") as f:
            self.assertEqual(f.read(), b"INTERVENING-RACE-BYTES")
        self.assertFalse(any(n.startswith(".tmp-") for n in os.listdir(os.path.join(proj, "out"))))

        orig_renameat2 = sl._renameat2
        calls = [0]

        def fail_second_rename(sfd, sname, dfd, dname, flags):
            calls[0] += 1
            if calls[0] == 2:
                raise OSError(errno.EIO, "simulated mid-publish failure")
            return orig_renameat2(sfd, sname, dfd, dname, flags)

        sl._renameat2 = fail_second_rename
        try:
            with self.assertRaises(sl.StudioError):
                sl.publish_files_noclobber(
                    proj, "reviews/spot-rollback",
                    [("cut-001.png", b"F1"), ("cut-002.png", b"F2")],
                    unique_prefix="cut-", what="spot frame",
                )
        finally:
            sl._renameat2 = orig_renameat2
        self.assertEqual(os.listdir(os.path.join(proj, "reviews", "spot-rollback")), [])

        def fail_write_all(fd, data):
            raise OSError(errno.ENOSPC, "simulated write failure")

        sl._write_all_fd = fail_write_all
        try:
            with self.assertRaises(OSError):
                sl.publish_files_noclobber(
                    proj, "reviews/spot-rollback",
                    [("cut-001.png", b"F1")],
                    unique_prefix="cut-", what="spot frame",
                )
        finally:
            sl._write_all_fd = orig_write_all
        self.assertEqual(os.listdir(os.path.join(proj, "reviews", "spot-rollback")), [])

        moved_mid = os.path.join(self.tmp, "moved-mid-commit")
        mid_parent = os.path.join(proj, "bmid")
        os.makedirs(mid_parent, exist_ok=True)
        moved_flag = [False]

        def move_during_commit_write(fd, data):
            orig_write_all(fd, data)
            if not moved_flag[0]:
                moved_flag[0] = True
                os.rename(mid_parent, moved_mid)
                with open(os.path.join(moved_mid, "keep.txt"), "w", encoding="utf-8") as kf:
                    kf.write("untouched")

        sl._write_all_fd = move_during_commit_write
        try:
            with self.assertRaises(sl.StudioError):
                with sl.atomic_bundle(proj, "bmid/pkg", owner="test_owner") as b:
                    b.write_text("a.txt", "first")
                    b.write_text("b.txt", "second")
        finally:
            sl._write_all_fd = orig_write_all
        self.assertTrue(os.path.isfile(os.path.join(moved_mid, "keep.txt")))
        self.assertFalse(os.path.exists(os.path.join(moved_mid, "pkg")))
        for entry in os.listdir(moved_mid):
            if entry.startswith(".tmp-bundle-"):
                self.assertFalse(os.path.exists(os.path.join(moved_mid, entry, sl.BUNDLE_META_NAME)))

        existing_snap = os.path.join(self.tmp, "existing-snap")
        os.makedirs(existing_snap, exist_ok=True)
        keep_snap = os.path.join(existing_snap, "keep.txt")
        with open(keep_snap, "w", encoding="utf-8") as f:
            f.write("do-not-delete")
        with self.assertRaises(sl.StudioError):
            sl._write_verified_snapshot(existing_snap, [("a.txt", b"data")])
        with open(keep_snap, encoding="utf-8") as f:
            self.assertEqual(f.read(), "do-not-delete")

        cleanup_snap = os.path.join(self.tmp, "cleanup-snap")
        snap_calls = [0]

        def fail_second_snap_write(fd, data):
            snap_calls[0] += 1
            if snap_calls[0] == 1:
                orig_write_all(fd, data)
                with open(os.path.join(cleanup_snap, "third-party.txt"), "w", encoding="utf-8") as tf:
                    tf.write("keep-third-party")
                return
            raise OSError(errno.ENOSPC, "simulated snapshot write failure")

        sl._write_all_fd = fail_second_snap_write
        try:
            with self.assertRaises(OSError):
                sl._write_verified_snapshot(cleanup_snap, [("a.txt", b"one"), ("b.txt", b"two")])
        finally:
            sl._write_all_fd = orig_write_all
        self.assertFalse(os.path.exists(os.path.join(cleanup_snap, "a.txt")))
        with open(os.path.join(cleanup_snap, "third-party.txt"), encoding="utf-8") as tf:
            self.assertEqual(tf.read(), "keep-third-party")

        reuse_snap = os.path.join(self.tmp, "reuse-snap")
        reuse_swapped = [False]

        def swap_reused_subdir(fd, data):
            orig_write_all(fd, data)
            if not reuse_swapped[0]:
                reuse_swapped[0] = True
                os.rename(os.path.join(reuse_snap, "sub"), os.path.join(self.tmp, "reuse-sub-old"))
                os.mkdir(os.path.join(reuse_snap, "sub"), 0o700)

        sl._write_all_fd = swap_reused_subdir
        try:
            with self.assertRaisesRegex(sl.StudioError, "staging subdir replaced concurrently"):
                sl._write_verified_snapshot(reuse_snap, [("sub/a.txt", b"1"), ("sub/b.txt", b"2")])
        finally:
            sl._write_all_fd = orig_write_all

        root_swap_snap = os.path.join(self.tmp, "root-swap-snap")
        root_swapped = [False]

        def swap_snap_root(fd, data):
            orig_write_all(fd, data)
            if not root_swapped[0]:
                root_swapped[0] = True
                os.rename(root_swap_snap, os.path.join(self.tmp, "root-swap-old"))
                os.mkdir(root_swap_snap, 0o700)

        sl._write_all_fd = swap_snap_root
        try:
            with self.assertRaisesRegex(sl.StudioError, "directory moved or replaced concurrently"):
                sl._write_verified_snapshot(root_swap_snap, [("a.txt", b"1")])
        finally:
            sl._write_all_fd = orig_write_all

        local_stage_holder = [None]
        with sl.atomic_bundle(proj, "out/local-clean-pkg", owner="test_owner") as b:
            b.write_text("sub/owned.txt", "owned-bytes")
            local_stage_holder[0] = b._local_stage
            with open(os.path.join(b._local_stage, "third-party.txt"), "w", encoding="utf-8") as tf:
                tf.write("preserve-me")
        local_stage = local_stage_holder[0]
        self.assertFalse(os.path.exists(os.path.join(local_stage, "sub", "owned.txt")))
        self.assertFalse(os.path.exists(os.path.join(local_stage, "sub")))
        with open(os.path.join(local_stage, "third-party.txt"), encoding="utf-8") as tf:
            self.assertEqual(tf.read(), "preserve-me")
        os.unlink(os.path.join(local_stage, "third-party.txt"))
        os.rmdir(local_stage)

        out_replaced_path = [None]
        with self.assertRaisesRegex(sl.StudioError, "staged output was replaced concurrently"):
            with sl.atomic_output(proj, "out/replaced-staged.txt", suffix=".txt") as tmpf:
                out_replaced_path[0] = tmpf
                os.unlink(tmpf)
                with open(tmpf, "w", encoding="utf-8") as rf:
                    rf.write("UNOWNED-REPLACEMENT")
        self.assertFalse(os.path.exists(os.path.join(proj, "out", "replaced-staged.txt")))
        with open(out_replaced_path[0], encoding="utf-8") as rf:
            self.assertEqual(rf.read(), "UNOWNED-REPLACEMENT")
        os.unlink(out_replaced_path[0])
        os.rmdir(os.path.dirname(out_replaced_path[0]))

        with self.assertRaisesRegex(sl.StudioError, "cannot open staged output"):
            with sl.atomic_output(proj, "out/missing-staged.txt", suffix=".txt") as tmpf:
                os.unlink(tmpf)

        existing_keep = os.path.join(proj, "out", "nonempty-keep.txt")
        with open(existing_keep, "w", encoding="utf-8") as ef:
            ef.write("VALID-ARTIFACT")
        with self.assertRaisesRegex(sl.StudioError, "staged output is empty"):
            with sl.atomic_output(proj, "out/nonempty-keep.txt", suffix=".txt"):
                pass
        with open(existing_keep, encoding="utf-8") as ef:
            self.assertEqual(ef.read(), "VALID-ARTIFACT")

        out_stage_dir = [None]
        with sl.atomic_output(proj, "out/owned-staged.txt", suffix=".txt") as tmpf:
            out_stage_dir[0] = os.path.dirname(tmpf)
            with open(tmpf, "w", encoding="utf-8") as wf:
                wf.write("OWNED-OK")
            with open(os.path.join(out_stage_dir[0], "third-party.txt"), "w", encoding="utf-8") as tf:
                tf.write("keep-out-third-party")
        with open(os.path.join(proj, "out", "owned-staged.txt"), encoding="utf-8") as rf:
            self.assertEqual(rf.read(), "OWNED-OK")
        self.assertFalse(os.path.exists(os.path.join(out_stage_dir[0], "out.txt")))
        with open(os.path.join(out_stage_dir[0], "third-party.txt"), encoding="utf-8") as tf:
            self.assertEqual(tf.read(), "keep-out-third-party")
        os.unlink(os.path.join(out_stage_dir[0], "third-party.txt"))
        os.rmdir(out_stage_dir[0])

    def test_fetch_polyhaven_downloads_assets_atomically_and_enforces_security_boundaries(self):
        hdri_bytes = b"#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 1 +X 1\n\x00\x00\x00\x00"
        diff_bytes = b"\xff\xd8\xff\xe0SOLARA-DIFF-2K"
        diff_4k_bytes = b"\xff\xd8\xff\xe0SOLARA-DIFF-4K"
        rough_bytes = b"\xff\xd8\xff\xe0SOLARA-ROUGH-2K"
        nor_bytes = b"\xff\xd8\xff\xe0SOLARA-NOR-GL-2K"
        disp_bytes = b"\x89PNG\r\n\x1a\nSOLARA-DISP-2K"
        gltf_bytes = b'{"asset":{"version":"2.0"},"buffers":[{"uri":"solara_citrus_slice.bin"}]}'
        bin_bytes = b"\x00\x01\x02\x03SOLARA-MESH-BIN"
        tex_bytes = b"\xff\xd8\xff\xe0SOLARA-CITRUS-DIFF"

        def md5_of(data):
            return hashlib.md5(data).hexdigest()

        files_map = {
            "/dl/solara_studio_01_4k.exr": hdri_bytes,
            "/dl/solara_travertine_diff_2k.jpg": diff_bytes,
            "/dl/solara_travertine_diff_4k.jpg": diff_4k_bytes,
            "/dl/solara_travertine_rough_2k.jpg": rough_bytes,
            "/dl/solara_travertine_nor_gl_2k.jpg": nor_bytes,
            "/dl/solara_travertine_disp_2k.png": disp_bytes,
            "/dl/solara_citrus_slice_2k.gltf": gltf_bytes,
            "/dl/solara_citrus_slice.bin": bin_bytes,
            "/dl/solara_citrus_diff_2k.jpg": tex_bytes,
            "/dl/corrupt.hdr": b"corrupted-payload",
        }

        class FakePolyHavenHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format, *args):  # noqa: A002
                pass

            def _send(self, code, body, ctype="application/octet-stream", extra_headers=()):
                self.send_response(code)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                for k, v in extra_headers:
                    self.send_header(k, v)
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                base = f"http://127.0.0.1:{self.server.server_port}"
                path_only = self.path.split("?", 1)[0]
                if path_only == "/files/solara_studio_01":
                    body = json.dumps({
                        "hdri": {
                            "4k": {"exr": {"url": f"{base}/dl/solara_studio_01_4k.exr", "md5": md5_of(hdri_bytes)}},
                        },
                    }).encode("utf-8")
                    return self._send(200, body, "application/json")
                if path_only == "/files/solara_travertine":
                    body = json.dumps({
                        "Diffuse": {
                            "2k": {"jpg": {"url": f"{base}/dl/solara_travertine_diff_2k.jpg", "md5": md5_of(diff_bytes)}},
                            "4k": {"jpg": {"url": f"{base}/dl/solara_travertine_diff_4k.jpg", "md5": md5_of(diff_4k_bytes)}},
                        },
                        "Rough": {
                            "2k": {"jpg": {"url": f"{base}/dl/solara_travertine_rough_2k.jpg", "md5": md5_of(rough_bytes)}},
                            "4k": {"jpg": {"url": f"{base}/dl/solara_travertine_rough_2k.jpg", "md5": md5_of(rough_bytes)}},
                        },
                        "nor_gl": {"2k": {"jpg": {"url": f"{base}/dl/solara_travertine_nor_gl_2k.jpg", "md5": md5_of(nor_bytes)}}},
                        "nor_dx": {"2k": {"jpg": {"url": f"{base}/dl/should_skip_dx.jpg"}}},
                        "Displacement": {"2k": {"png": {"url": f"{base}/dl/solara_travertine_disp_2k.png", "md5": md5_of(disp_bytes)}}},
                        "blend": {"2k": {"blend": {"url": f"{base}/dl/should_skip.blend"}}},
                    }).encode("utf-8")
                    return self._send(200, body, "application/json")
                if path_only == "/files/solara_partial_fail":
                    body = json.dumps({
                        "Diffuse": {"2k": {"jpg": {"url": f"{base}/dl/solara_travertine_diff_4k.jpg", "md5": md5_of(diff_4k_bytes)}}},
                        "Rough": {"2k": {"jpg": {"url": f"{base}/dl/corrupt.hdr", "md5": "0" * 32}}},
                    }).encode("utf-8")
                    return self._send(200, body, "application/json")
                if path_only == "/files/solara_citrus_slice":
                    body = json.dumps({
                        "gltf": {
                            "2k": {
                                "gltf": {
                                    "url": f"{base}/dl/solara_citrus_slice_2k.gltf",
                                    "md5": md5_of(gltf_bytes),
                                    "include": {
                                        "solara_citrus_slice.bin": {"url": f"{base}/dl/solara_citrus_slice.bin", "md5": md5_of(bin_bytes)},
                                        "textures/solara_citrus_diff_2k.jpg": {"url": f"{base}/dl/solara_citrus_diff_2k.jpg", "md5": md5_of(tex_bytes)},
                                    },
                                },
                            },
                        },
                    }).encode("utf-8")
                    return self._send(200, body, "application/json")
                if path_only == "/files/bad_remote_http":
                    body = json.dumps({
                        "hdri": {"2k": {"hdr": {"url": "http://cdn.evil.example/solara_2k.hdr?sig=SUPERSECRET_SIG"}}},
                    }).encode("utf-8")
                    return self._send(200, body, "application/json")
                if path_only == "/files/bad_signed_404":
                    body = json.dumps({
                        "hdri": {"2k": {"hdr": {"url": f"{base}/dl/missing.hdr?X-Amz-Signature=SUPERSECRET_SIG&token=SECRET_TOK"}}},
                    }).encode("utf-8")
                    return self._send(200, body, "application/json")
                if path_only == "/files/bad_del_url":
                    body = json.dumps({
                        "hdri": {"2k": {"hdr": {"url": f"{base}/dl/x\x7f.hdr?sig=SUPERSECRET_DEL"}}},
                    }).encode("utf-8")
                    return self._send(200, body, "application/json")
                if path_only == "/files/bad_nfkc_url":
                    body = json.dumps({
                        "hdri": {"2k": {"hdr": {"url": "https://alice:TOPSECRET_NFKC@127.0.0.1\u2100/a.exr"}}},
                    }).encode("utf-8")
                    return self._send(200, body, "application/json")
                if path_only == "/files/bad_partial_206":
                    body = json.dumps({
                        "hdri": {"2k": {"hdr": {"url": f"{base}/dl/partial206.hdr"}}},
                    }).encode("utf-8")
                    return self._send(200, body, "application/json")
                if path_only == "/dl/partial206.hdr":
                    return self._send(206, b"0123456789", extra_headers=[("Content-Range", "bytes 0-9/100")])
                if path_only == "/files/bad_truncated":
                    body = json.dumps({
                        "hdri": {"2k": {"hdr": {"url": f"{base}/dl/truncated.hdr"}}},
                    }).encode("utf-8")
                    return self._send(200, body, "application/json")
                if path_only == "/dl/truncated.hdr":
                    self.send_response(200)
                    self.send_header("Content-Type", "application/octet-stream")
                    self.send_header("Content-Length", "100")
                    self.end_headers()
                    self.wfile.write(b"only-20-bytes-here!!")
                    self.wfile.flush()
                    self.close_connection = True
                    return
                if path_only == "/files/bad_json_meta":
                    return self._send(200, b"{not-json", "application/json")
                if path_only == "/files/bad_include_traversal":
                    body = json.dumps({
                        "gltf": {
                            "2k": {
                                "gltf": {
                                    "url": f"{base}/dl/solara_citrus_slice_2k.gltf",
                                    "include": {
                                        "../escape.bin": {"url": f"{base}/dl/solara_citrus_slice.bin"},
                                    },
                                },
                            },
                        },
                    }).encode("utf-8")
                    return self._send(200, body, "application/json")
                if path_only == "/files/bad_redirect":
                    body = json.dumps({
                        "hdri": {"2k": {"hdr": {"url": f"{base}/redirect-remote"}}},
                    }).encode("utf-8")
                    return self._send(200, body, "application/json")
                if path_only == "/redirect-remote":
                    return self._send(302, b"", extra_headers=[("Location", "http://cdn.evil.example/downgraded.hdr")])
                if path_only == "/files/bad_checksum":
                    body = json.dumps({
                        "hdri": {"2k": {"hdr": {"url": f"{base}/dl/corrupt.hdr", "md5": "0" * 32}}},
                    }).encode("utf-8")
                    return self._send(200, body, "application/json")
                if path_only in files_map:
                    return self._send(200, files_map[path_only])
                return self._send(404, b"not found")

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), FakePolyHavenHandler)
        thread = threading.Thread(target=srv.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        api_base = f"http://127.0.0.1:{srv.server_port}"

        p = self.copy_base("polyhaven")

        dry = self.studio.ok("fetch_polyhaven.py", p, "--type", "hdris", "--asset", "solara_studio_01",
                             "--res", "4k", "--api-base", api_base, "--dry-run")
        dry_doc = json.loads(dry.stdout)
        self.assertEqual(dry_doc, {
            "asset": "solara_studio_01",
            "type": "hdris",
            "res": "4k",
            "out_dir": "refs/polyhaven/hdris/solara_studio_01",
            "dry_run": True,
            "files": ["refs/polyhaven/hdris/solara_studio_01/solara_studio_01_4k.exr"],
        })
        self.assertFalse(os.path.exists(os.path.join(p, "refs", "polyhaven")))

        r_hdri = self.studio.ok("fetch_polyhaven.py", p, "--type", "hdris", "--asset", "solara_studio_01",
                                "--res", "4k", "--api-base", api_base)
        m_hdri = json.loads(r_hdri.stdout)
        self.assertEqual(m_hdri["dry_run"], False)
        self.assertEqual(m_hdri["files"], ["refs/polyhaven/hdris/solara_studio_01/solara_studio_01_4k.exr"])
        with open(os.path.join(p, m_hdri["files"][0]), "rb") as f:
            self.assertEqual(f.read(), hdri_bytes)

        r_tex = self.studio.ok("fetch_polyhaven.py", p, "--type", "textures", "--asset", "solara_travertine",
                               "--res", "2k", "--out", "refs/surfaces/travertine", "--api-base", api_base)
        m_tex = json.loads(r_tex.stdout)
        expected_tex = {
            "refs/surfaces/travertine/solara_travertine_diff_2k.jpg": diff_bytes,
            "refs/surfaces/travertine/solara_travertine_disp_2k.png": disp_bytes,
            "refs/surfaces/travertine/solara_travertine_nor_gl_2k.jpg": nor_bytes,
            "refs/surfaces/travertine/solara_travertine_rough_2k.jpg": rough_bytes,
        }
        self.assertEqual(sorted(m_tex["files"]), sorted(expected_tex))
        for rel, want in expected_tex.items():
            with open(os.path.join(p, rel), "rb") as f:
                self.assertEqual(f.read(), want)

        r_existing = self.studio.run("fetch_polyhaven.py", p, "--type", "textures", "--asset", "solara_travertine",
                                     "--res", "4k", "--out", "refs/surfaces/travertine", "--api-base", api_base)
        self.assertEqual(r_existing.returncode, 1)
        self.assertIn("already exists", r_existing.stderr)
        for rel, want in expected_tex.items():
            with open(os.path.join(p, rel), "rb") as f:
                self.assertEqual(f.read(), want)
        self.assertFalse(any(n.startswith(".tmp-bundle-") for n in os.listdir(os.path.join(p, "refs", "surfaces"))))

        r_partial = self.studio.run("fetch_polyhaven.py", p, "--type", "textures", "--asset", "solara_partial_fail",
                                    "--res", "2k", "--out", "refs/surfaces/partial", "--api-base", api_base)
        self.assertEqual(r_partial.returncode, 1)
        self.assertIn("checksum mismatch", r_partial.stderr)
        self.assertFalse(os.path.exists(os.path.join(p, "refs", "surfaces", "partial")))
        self.assertFalse(any(n.startswith(".tmp-bundle-") for n in os.listdir(os.path.join(p, "refs", "surfaces"))))

        r_trunc = self.studio.run("fetch_polyhaven.py", p, "--type", "hdris", "--asset", "bad_truncated",
                                  "--res", "2k", "--out", "refs/surfaces/trunc", "--api-base", api_base)
        self.assertEqual(r_trunc.returncode, 1)
        self.assertIn("incomplete transfer", r_trunc.stderr)
        self.assertFalse(os.path.exists(os.path.join(p, "refs", "surfaces", "trunc")))

        r_206 = self.studio.run("fetch_polyhaven.py", p, "--type", "hdris", "--asset", "bad_partial_206",
                                "--res", "2k", "--out", "refs/surfaces/partial206", "--api-base", api_base)
        self.assertEqual(r_206.returncode, 1)
        self.assertIn("HTTP 206", r_206.stderr)
        self.assertFalse(os.path.exists(os.path.join(p, "refs", "surfaces", "partial206")))

        r_unowned_dir = self.studio.run("fetch_polyhaven.py", p, "--type", "hdris", "--asset", "solara_studio_01",
                                        "--res", "4k", "--out", "refs", "--api-base", api_base)
        self.assertEqual(r_unowned_dir.returncode, 1)
        self.assertIn("already exists", r_unowned_dir.stderr)

        r_mod = self.studio.ok("fetch_polyhaven.py", p, "--type", "models", "--asset", "solara_citrus_slice",
                               "--res", "2k", "--api-base", api_base)
        m_mod = json.loads(r_mod.stdout)
        expected_mod = {
            "refs/polyhaven/models/solara_citrus_slice/solara_citrus_slice_2k.gltf": gltf_bytes,
            "refs/polyhaven/models/solara_citrus_slice/solara_citrus_slice.bin": bin_bytes,
            "refs/polyhaven/models/solara_citrus_slice/textures/solara_citrus_diff_2k.jpg": tex_bytes,
        }
        self.assertEqual(sorted(m_mod["files"]), sorted(expected_mod))
        for rel, want in expected_mod.items():
            with open(os.path.join(p, rel), "rb") as f:
                self.assertEqual(f.read(), want)

        outside = self.outside_dir("polyhaven-sink")
        os.symlink(outside, os.path.join(p, "refs", "linked-out"))
        cases = [
            ("traversal --out", ["--type", "hdris", "--asset", "solara_studio_01", "--out", "../escape", "--api-base", api_base], "'..'"),
            ("absolute --out", ["--type", "hdris", "--asset", "solara_studio_01", "--out", outside, "--api-base", api_base], "is absolute"),
            ("symlink --out", ["--type", "hdris", "--asset", "solara_studio_01", "--out", "refs/linked-out", "--api-base", api_base], "is a symlink"),
            ("uppercase --asset", ["--type", "hdris", "--asset", "SolaraStudio", "--api-base", api_base], "--asset"),
            ("traversal --asset", ["--type", "hdris", "--asset", "../secret", "--api-base", api_base], "--asset"),
            ("dash --asset", ["--type", "hdris", "--asset", "solara-studio", "--api-base", api_base], "--asset"),
            ("remote http api-base", ["--type", "hdris", "--asset", "solara_studio_01", "--api-base", "http://api.polyhaven.com"], "plain http://"),
            ("file scheme api-base", ["--type", "hdris", "--asset", "solara_studio_01", "--api-base", "file:///etc"], "disallowed scheme"),
            ("remote http payload url", ["--type", "hdris", "--asset", "bad_remote_http", "--api-base", api_base], "plain http://"),
            ("traversal include path", ["--type", "models", "--asset", "bad_include_traversal", "--api-base", api_base], "'..'"),
            ("redirect to remote http", ["--type", "hdris", "--asset", "bad_redirect", "--api-base", api_base], "plain http://"),
            ("checksum mismatch", ["--type", "hdris", "--asset", "bad_checksum", "--api-base", api_base], "checksum mismatch"),
            ("bad json meta", ["--type", "hdris", "--asset", "bad_json_meta", "--api-base", api_base], "invalid JSON"),
        ]
        for name, extra, msg in cases:
            with self.subTest(reject=name):
                r = self.studio.run("fetch_polyhaven.py", p, *extra)
                self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
                self.assertIn(msg, r.stderr)

        for secret_case, extra, forbidden in (
            ("embedded creds", ["--type", "hdris", "--asset", "solara_studio_01",
                                "--api-base", "https://alice:TOPSECRET_PW@127.0.0.1"],
             ("alice", "TOPSECRET_PW")),
            ("signed 404", ["--type", "hdris", "--asset", "bad_signed_404", "--api-base", api_base],
             ("SUPERSECRET_SIG", "SECRET_TOK")),
            ("signed remote http", ["--type", "hdris", "--asset", "bad_remote_http", "--api-base", api_base],
             ("SUPERSECRET_SIG",)),
            ("query in api-base", ["--type", "hdris", "--asset", "solara_studio_01",
                                   "--api-base", "https://api.polyhaven.com?key=SECRET_API_KEY"],
             ("SECRET_API_KEY",)),
            ("del in api-base", ["--type", "hdris", "--asset", "solara_studio_01",
                                 "--api-base", f"{api_base}/x\x7f?sig=SUPERSECRET_DEL"],
             ("SUPERSECRET_DEL",)),
            ("del in payload url", ["--type", "hdris", "--asset", "bad_del_url", "--api-base", api_base],
             ("SUPERSECRET_DEL",)),
            ("malformed nfkc authority in payload", ["--type", "hdris", "--asset", "bad_nfkc_url", "--api-base", api_base],
             ("alice", "TOPSECRET_NFKC")),
        ):
            with self.subTest(redact=secret_case):
                r = self.studio.run("fetch_polyhaven.py", p, *extra)
                self.assertEqual(r.returncode, 1)
                for leak in forbidden:
                    self.assertNotIn(leak, r.stderr)

        self.assertEqual(os.listdir(outside), [])
        self.assertFalse(os.path.exists(os.path.join(os.path.dirname(p), "escape")))
        self.assertFalse(os.path.exists(os.path.join(p, "refs", "polyhaven", "models", "bad_include_traversal")))
        self.assertFalse(os.path.exists(os.path.join(p, "refs", "polyhaven", "hdris", "bad_checksum")))

    def test_build_still_proof_extracts_native_crops_sheet_and_rejects_escapes(self):
        self.studio.ok("init_project.py", "--slug", "solara-still-proof", "--brand", BRAND,
                       "--format", "product-stunt", "--aspect-ratio", "4:5", "--root", self.root)
        p = os.path.join(self.root, "solara-still-proof")
        still_rel = "stills/solara-hero.png"
        still_abs = os.path.join(p, still_rel)
        sl.run([
            "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
            "-f", "lavfi", "-i", "color=c=0x102030:s=640x800:d=0.1",
            "-vf", "drawbox=x=120:y=140:w=200:h=160:color=0xdc2828:t=fill,"
                   "drawbox=x=180:y=500:w=240:h=180:color=0x24b450:t=fill",
            "-frames:v", "1", still_abs,
        ])
        still_sha = sl.sha256_file(still_abs)

        def receipt_rel_from(stdout):
            lines = [line.split(" ", 1)[1].strip() for line in stdout.splitlines() if line.startswith("RECEIPT ")]
            self.assertEqual(len(lines), 1, stdout)
            return lines[0]

        r = self.studio.ok(
            "build_still_proof.py", p, still_rel, "--round", "1", "--label", "hero-upright",
            "--crop", "upper=120:140:200:160", "--crop", "lower=180:500:240:180",
        )
        self.assertIn(f"SHA256 {still_sha}", r.stdout)
        receipt_rel = receipt_rel_from(r.stdout)
        rec = read_json(os.path.join(p, receipt_rel))
        self.assertEqual((rec["image_path"], rec["image_sha256"], rec["width"], rec["height"]),
                         (still_rel, still_sha, 640, 800))
        self.assertEqual([(c["name"], c["w"], c["h"]) for c in rec["crops"]],
                         [("upper", 200, 160), ("lower", 240, 180)])
        for c, want_rgb in zip(rec["crops"], ((0xDC, 0x28, 0x28), (0x24, 0xB4, 0x50))):
            crop_abs = os.path.join(p, c["path"])
            self.assertEqual(sl.sha256_file(crop_abs), c["sha256"])
            st = sl.ffprobe(crop_abs, kind="image")["streams"][0]
            self.assertEqual((st["width"], st["height"]), (c["w"], c["h"]))
            got = image_pixel(crop_abs, c["w"] // 2, c["h"] // 2)
            self.assertTrue(all(abs(a - b) <= 18 for a, b in zip(got, want_rgb)), f"{c['name']} got {got} want {want_rgb}")

        sheet_abs = os.path.join(p, rec["proof_sheet"])
        self.assertEqual(sl.sha256_file(sheet_abs), rec["proof_sheet_sha256"])
        sheet_st = sl.ffprobe(sheet_abs, kind="image")["streams"][0]
        self.assertEqual((sheet_st["width"], sheet_st["height"]), (3 * (640 + 8), 480 + 8))

        r_alt = self.studio.ok(
            "build_still_proof.py", p, still_rel, "--round", "1", "--label", "hero-upright",
            "--crop", "upper=130:150:180:140",
        )
        alt_receipt_rel = receipt_rel_from(r_alt.stdout)
        self.assertNotEqual(alt_receipt_rel, receipt_rel)
        self.assertEqual(sl.sha256_file(os.path.join(p, rec["crops"][0]["path"])), rec["crops"][0]["sha256"])
        r_dup = self.studio.run(
            "build_still_proof.py", p, still_rel, "--round", "1", "--label", "hero-upright",
            "--crop", "upper=120:140:200:160", "--crop", "lower=180:500:240:180",
        )
        self.assertEqual(r_dup.returncode, 1)
        self.assertIn("already exists", r_dup.stderr)

        jpg_rel = "stills/solara-4x5.jpg"
        jpg_abs = os.path.join(p, jpg_rel)
        sl.run([
            "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
            "-f", "lavfi", "-i", "color=c=0x182838:s=1080x1350:d=0.1",
            "-pix_fmt", "yuvj420p", "-frames:v", "1", "-q:v", "2", jpg_abs,
        ])
        r_def = self.studio.ok("build_still_proof.py", p, jpg_rel, "--round", "2", "--label", "hero-default")
        self.assertIn("CROP upper ", r_def.stdout)
        self.assertIn("CROP lower ", r_def.stdout)
        rec_def = read_json(os.path.join(p, receipt_rel_from(r_def.stdout)))
        self.assertEqual([c["name"] for c in rec_def["crops"]], ["upper", "lower"])
        for c in rec_def["crops"]:
            st = sl.ffprobe(os.path.join(p, c["path"]), kind="image")["streams"][0]
            self.assertEqual((st["width"], st["height"]), (c["w"], c["h"]), f"default crop {c['name']} rounded")
        r_odd = self.studio.ok("build_still_proof.py", p, jpg_rel, "--round", "3", "--label", "hero-odd",
                               "--crop", "odd=1:1:17:19")
        rec_odd = read_json(os.path.join(p, receipt_rel_from(r_odd.stdout)))
        odd_st = sl.ffprobe(os.path.join(p, rec_odd["crops"][0]["path"]), kind="image")["streams"][0]
        self.assertEqual((odd_st["width"], odd_st["height"]), (17, 19))

        # Raw 400x200 image: left half (x<200) red, right half (x>=200) blue -> rotated 90 CW: top half red, bottom half blue.
        exif_raw = os.path.join(p, "stills", "raw-rot.jpg")
        sl.run([
            "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
            "-f", "lavfi", "-i", "color=c=0xdc2828:s=400x200:d=0.1",
            "-vf", "drawbox=x=200:y=0:w=200:h=200:color=0x2460dc:t=fill",
            "-pix_fmt", "yuvj420p", "-frames:v", "1", "-q:v", "2", exif_raw,
        ])
        exif_body = (b"Exif\x00\x00MM\x00\x2a\x00\x00\x00\x08"
                     b"\x00\x01\x01\x12\x00\x03\x00\x00\x00\x01\x00\x06\x00\x00\x00\x00\x00\x00")
        app1 = b"\xff\xe1" + (len(exif_body) + 2).to_bytes(2, "big") + exif_body
        with open(exif_raw, "rb") as f:
            raw_bytes = f.read()
        self.assertTrue(raw_bytes.startswith(b"\xff\xd8"))
        rot_rel = "stills/solara-exif6.jpg"
        rot_abs = os.path.join(p, rot_rel)
        with open(rot_abs, "wb") as f:
            f.write(raw_bytes[:2] + app1 + raw_bytes[2:])
        r_rot = self.studio.ok("build_still_proof.py", p, rot_rel, "--round", "4", "--label", "exif-default")
        rec_rot = read_json(os.path.join(p, receipt_rel_from(r_rot.stdout)))
        self.assertEqual((rec_rot["width"], rec_rot["height"]), (200, 400))
        r_bot = self.studio.ok("build_still_proof.py", p, rot_rel, "--round", "5", "--label", "exif-bottom",
                               "--crop", "bot=20:250:140:100")
        rec_bot = read_json(os.path.join(p, receipt_rel_from(r_bot.stdout)))
        bot_rgb = image_pixel(os.path.join(p, rec_bot["crops"][0]["path"]), 70, 50)
        self.assertGreater(bot_rgb[2], bot_rgb[0] + 80, f"EXIF bottom crop should be blue, got {bot_rgb}")

        outside = self.outside_dir("still-outside")
        ext_img = os.path.join(outside, "ext.png")
        shutil.copyfile(still_abs, ext_img)
        os.symlink(ext_img, os.path.join(p, "stills", "linked.png"))
        fake_jpg = os.path.join(p, "stills", "fake.jpg")
        with open(fake_jpg, "w", encoding="utf-8") as f:
            f.write(f"ffconcat version 1.0\nfile '{ext_img}'\n")
        tiny_rel = "stills/tiny.png"
        sl.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
                "-f", "lavfi", "-i", "color=c=0x102030:s=15x16:d=0.1", "-frames:v", "1", os.path.join(p, tiny_rel)])
        orphan_dir = os.path.join(p, "reviews", "stills-r9")
        os.makedirs(orphan_dir)
        os.symlink(outside, os.path.join(p, "reviews", "stills-r10"))
        sym_bundle_name = os.path.basename(rec["bundle_dir"]).replace("hero-upright", "symout")
        os.symlink(outside, os.path.join(orphan_dir, sym_bundle_name))
        seven_crops = [item for i in range(7) for item in ("--crop", f"c{i}={i * 20}:0:16:16")]

        cases = [
            ("out of bounds", [still_rel, "--round", "1", "--label", "oob", "--crop", "bad=500:100:200:100"], "exceeds image bounds"),
            ("too small crop", [still_rel, "--round", "1", "--label", "tiny", "--crop", "bad=10:10:8:8"], "at least 16x16"),
            ("too many crops", [still_rel, "--round", "1", "--label", "many", *seven_crops], "at most 6 --crop"),
            ("tiny source image", [tiny_rel, "--round", "1", "--label", "tinysrc"], "smaller than 16x16"),
            ("duplicate crop", [still_rel, "--round", "1", "--label", "dup", "--crop", "a=0:0:32:32", "--crop", "a=32:0:32:32"], "duplicate --crop"),
            ("bad crop syntax", [still_rel, "--round", "1", "--label", "syn", "--crop", "not-a-crop"], "invalid --crop"),
            ("round zero", [still_rel, "--round", "0", "--label", "r0"], "--round must be >= 1"),
            ("bad label", [still_rel, "--round", "1", "--label", "../escape"], "--label"),
            ("absolute image", [ext_img, "--round", "1", "--label", "abs"], "is absolute"),
            ("symlink image", ["stills/linked.png", "--round", "1", "--label", "sym"], "is a symlink"),
            ("symlink bundle target", [still_rel, "--round", "9", "--label", "symout",
                                       "--crop", "upper=120:140:200:160", "--crop", "lower=180:500:240:180"], "is a symlink"),
            ("symlink round dir", [still_rel, "--round", "10", "--label", "symdir"], "is a symlink"),
            ("disguised playlist", ["stills/fake.jpg", "--round", "1", "--label", "fake"], "ffprobe refused"),
        ]
        for name, extra, msg in cases:
            with self.subTest(reject=name):
                bad = self.studio.run("build_still_proof.py", p, *extra)
                self.assertEqual(bad.returncode, 1, bad.stdout + bad.stderr)
                self.assertIn(msg, bad.stderr)
        self.assertEqual(os.listdir(orphan_dir), [sym_bundle_name])
        self.assertEqual(os.listdir(outside), ["ext.png"])

    def test_extract_spot_frames_source_cadence_and_critic_packet_still_proof(self):
        wg = os.path.join(self.tmp, "proof-wg")
        p = os.path.join(wg, "artifacts", "content-studio", "solara-cadence-proof")
        os.makedirs(os.path.dirname(p), exist_ok=True)
        shutil.copytree(self.base, p)
        edit_json(os.path.join(p, "manifest.json"), lambda m: m.update(storage_mode="shared_workgroup"))
        mounted = mountinfo(os.path.join(self.tmp, "proof-wg-mounted.txt"), (wg, "ext4", "rw"))
        self.assertEqual(self.preflight(p, CAND)[0].returncode, 0)

        r_sc = self.studio.ok("extract_spot_frames.py", p, CAND, "--round", "1", "--at", "1",
                              "--duration", "0.5", "--source-cadence", "--label", "impact")
        sc_frames = sorted(f for f in os.listdir(os.path.join(p, "reviews", "spot-r1")) if f.startswith("impact-"))
        self.assertGreaterEqual(len(sc_frames), 14, r_sc.stdout)
        self.assertLessEqual(len(sc_frames), 17, r_sc.stdout)
        r_dup_spot = self.studio.run("extract_spot_frames.py", p, CAND, "--round", "1", "--at", "1",
                                     "--duration", "0.2", "--source-cadence", "--label", "impact")
        self.assertEqual(r_dup_spot.returncode, 1)
        self.assertIn("already exists", r_dup_spot.stderr)
        r_bad_dur = self.studio.run("extract_spot_frames.py", p, CAND, "--round", "1", "--at", "1",
                                    "--duration", "1.5", "--source-cadence", "--label", "bad")
        self.assertEqual(r_bad_dur.returncode, 1)
        self.assertIn("--source-cadence", r_bad_dur.stderr)
        r_bad_combo = self.studio.run("extract_spot_frames.py", p, CAND, "--round", "1", "--at", "1",
                                      "--duration", "0.5", "--source-cadence", "--fps", "5", "--label", "bad")
        self.assertEqual(r_bad_combo.returncode, 1)
        self.assertIn("cannot be combined", r_bad_combo.stderr)

        r_proof = self.studio.ok("build_still_proof.py", p, "stills/s01.png", "--round", "1", "--label", "hero",
                                 "--crop", "upper=100:100:200:200")
        receipt_rel = [line.split(" ", 1)[1].strip() for line in r_proof.stdout.splitlines() if line.startswith("RECEIPT ")][0]
        receipt_sha = [line.split(" ", 1)[1].strip() for line in r_proof.stdout.splitlines() if line.startswith("RECEIPT_SHA256 ")][0]
        rec = read_json(os.path.join(p, receipt_rel))
        proof_arg = f"{receipt_rel}={receipt_sha}"

        r_no_sha = self.studio.run("critic_packet.py", p, CAND, "--round", "1", "--still-proof", receipt_rel)
        self.assertEqual(r_no_sha.returncode, 1)
        self.assertIn("must include the receipt digest", r_no_sha.stderr)

        r_wrong_sha = self.studio.run("critic_packet.py", p, CAND, "--round", "1",
                                      "--still-proof", f"{receipt_rel}={'0' * 64}")
        self.assertEqual(r_wrong_sha.returncode, 1)
        self.assertIn("hashes to", r_wrong_sha.stderr)

        forged = dict(rec)
        forged["crops"] = [dict(rec["crops"][0], path="manifest.json", sha256=sl.sha256_file(os.path.join(p, "manifest.json")))]
        forged_rel = "reviews/forged-proof.json"
        write_json(os.path.join(p, forged_rel), forged)
        forged_sha = sl.sha256_file(os.path.join(p, forged_rel))
        r_forged_path = self.studio.run("critic_packet.py", p, CAND, "--round", "1",
                                        "--still-proof", f"{forged_rel}={forged_sha}")
        self.assertEqual(r_forged_path.returncode, 1)
        self.assertIn("must match reviews/stills-r<N>/<bundle>/proof.json", r_forged_path.stderr)

        forged_bundle = "reviews/stills-r1/hero-00000000-00000000"
        os.makedirs(os.path.join(p, forged_bundle), exist_ok=True)
        write_json(os.path.join(p, forged_bundle, sl.BUNDLE_META_NAME), {
            "schema_version": 1, "owner": "still_proof", "files": ["proof.jpg", "upper-100.jpg", "proof.json"],
        })
        shutil.copyfile(os.path.join(p, rec["proof_sheet"]), os.path.join(p, forged_bundle, "proof.jpg"))
        forged_in_bundle = dict(rec, bundle_dir=forged_bundle, proof_sheet=f"{forged_bundle}/proof.jpg",
                                crops=[dict(rec["crops"][0], path="manifest.json",
                                            sha256=sl.sha256_file(os.path.join(p, "manifest.json")))])
        forged_in_rel = f"{forged_bundle}/proof.json"
        write_json(os.path.join(p, forged_in_rel), forged_in_bundle)
        forged_in_sha = sl.sha256_file(os.path.join(p, forged_in_rel))
        r_forged_crop = self.studio.run("critic_packet.py", p, CAND, "--round", "1",
                                        "--still-proof", f"{forged_in_rel}={forged_in_sha}")
        self.assertEqual(r_forged_crop.returncode, 1)
        self.assertIn("must be owned bundle member", r_forged_crop.stderr)

        sent = self.studio.ok("critic_packet.py", p, CAND, "--round", "1", "--still-proof", proof_arg,
                              "--cross-agent", "--mountinfo", mounted, "--workgroup-root", wg)
        with open(os.path.join(p, "reviews", "critic-packet-r1.md"), encoding="utf-8") as f:
            packet = f.read()
        self.assertIn("## 3b. Still macro proof inputs", packet)
        self.assertIn(os.path.join(p, receipt_rel), packet)
        self.assertIn(os.path.join(p, rec["crops"][0]["path"]), packet)
        self.assertIn("--source-cadence", packet)
        self.assertIn("max(0, impact_t - 0.25)", packet)

        role_r1 = os.path.join(p, "reviews", "critic-role-r1.md")
        rubric_r1 = os.path.join(p, "reviews", "critic-rubric-r1.md")
        with open(role_r1, "rb") as f:
            orig_role_bytes = f.read()
        with open(rubric_r1, "rb") as f:
            orig_rubric_bytes = f.read()
        with open(role_r1, "wb") as f:
            f.write(b"SENTINEL-ROLE")
        r_dup_pkt = self.studio.run("critic_packet.py", p, CAND, "--round", "1", "--still-proof", proof_arg)
        self.assertEqual(r_dup_pkt.returncode, 1)
        with open(role_r1, "rb") as f:
            self.assertEqual(f.read(), b"SENTINEL-ROLE")
        with open(role_r1, "wb") as f:
            f.write(orig_role_bytes)
        with open(rubric_r1, "rb") as f:
            self.assertEqual(f.read(), orig_rubric_bytes)

        printed = [line.split(" ", 1)[1] for line in sent.stdout.splitlines() if line.startswith("RECEIVER-CHECK ")]
        self.assertEqual(len(printed), 1, sent.stdout)
        argv = shlex.split(printed[0])
        self.assertIn("--expect-sha256", argv)
        seams = ["--workgroup-root", wg, "--mountinfo", mounted]
        snap_dir = os.path.join(self.tmp, "critic-verified-snap")
        ok_recv = subprocess.run([sys.executable, *argv[1:], "--snapshot-dir", snap_dir, *seams], env=self.studio.env,
                                 capture_output=True, text=True, stdin=subprocess.DEVNULL)
        self.assertEqual(ok_recv.returncode, 0, ok_recv.stderr)
        snap_pkt = os.path.join(snap_dir, "reviews", "critic-packet-r1.md")
        snap_crop = os.path.join(snap_dir, rec["crops"][0]["path"])
        self.assertEqual(stat.S_IMODE(os.stat(snap_pkt).st_mode), 0o444)
        self.assertEqual(sl.sha256_file(snap_crop), rec["crops"][0]["sha256"])

        verify_lines = [line.split(" ", 1)[1] for line in sent.stdout.splitlines() if line.startswith("VERIFY-CHECK ")]
        self.assertEqual(len(verify_lines), 1, sent.stdout)
        v_argv = shlex.split(verify_lines[0])
        snap_local = os.path.join(self.tmp, "critic-local-snap")
        ok_verify = subprocess.run([sys.executable, *v_argv[1:], "--snapshot-dir", snap_local], env=self.studio.env,
                                   capture_output=True, text=True, stdin=subprocess.DEVNULL)
        self.assertEqual(ok_verify.returncode, 0, ok_verify.stderr)
        cand_sha = sl.sha256_file(self.candidate(p))
        self.assertIn(f"--snapshot-dir <snapshot-dir> --expected-sha256 {cand_sha}", packet)
        self.assertIn(f"<snapshot-dir>/{CAND}", packet)
        opening = packet.split("## 1.", 1)[0]
        self.assertIn(
            f"Your role, scope and bans are in `<snapshot-dir>/reviews/critic-role-r1.md` (materialized from\n"
            f"`{role_r1}`, a copy of the skill's `agents/video-critic.md`); read the snapshot copy first.",
            opening,
        )
        self.assertIn("Do not rerun `RECEIVER-CHECK`", packet)
        self.assertEqual(sl.sha256_file(os.path.join(snap_local, CAND)), cand_sha)
        self.assertEqual(sl.sha256_file(os.path.join(snap_local, rec["crops"][0]["path"])), rec["crops"][0]["sha256"])

        pkt_abs = os.path.join(p, "reviews", "critic-packet-r1.md")
        with open(pkt_abs, "ab") as f:
            f.write(b"\n<!-- replaced -->\n")
        bad_pkt_recv = subprocess.run([sys.executable, *argv[1:], *seams], env=self.studio.env,
                                      capture_output=True, text=True, stdin=subprocess.DEVNULL)
        self.assertEqual(bad_pkt_recv.returncode, 1)
        self.assertIn("hashes to", bad_pkt_recv.stderr)
        with open(pkt_abs, "w", encoding="utf-8") as f:
            f.write(packet)

        with open(self.candidate(p), "ab") as f:
            f.write(b"live-video-tamper")
        r_live_tampered_spot = self.studio.run(
            "extract_spot_frames.py", p, CAND, "--round", "1", "--at", "1", "--duration", "0.5",
            "--label", "tamper-live", "--expected-sha256", cand_sha,
        )
        self.assertEqual(r_live_tampered_spot.returncode, 1)
        self.assertIn("refusing to extract spot frames from modified video bytes", r_live_tampered_spot.stderr)
        r_snap_spot = self.studio.ok(
            "extract_spot_frames.py", p, CAND, "--round", "1", "--at", "1", "--duration", "0.5",
            "--label", "from-snap", "--snapshot-dir", snap_local, "--expected-sha256", cand_sha,
        )
        self.assertIn("FRAME reviews/spot-r1/from-snap-001.png", r_snap_spot.stdout)
        shutil.copyfile(os.path.join(snap_local, CAND), self.candidate(p))

        crop_abs = os.path.join(p, rec["crops"][0]["path"])
        with open(crop_abs, "ab") as f:
            f.write(b"tamper")
        self.assertEqual(sl.sha256_file(snap_crop), rec["crops"][0]["sha256"])
        bad_recv = subprocess.run([sys.executable, *argv[1:], *seams], env=self.studio.env,
                                  capture_output=True, text=True, stdin=subprocess.DEVNULL)
        self.assertEqual(bad_recv.returncode, 1)
        self.assertIn("hashes to", bad_recv.stderr)
        r_tampered = self.studio.run("critic_packet.py", p, CAND, "--round", "2", "--still-proof", proof_arg)
        self.assertEqual(r_tampered.returncode, 1)
        self.assertIn("no longer matches recorded sha256", r_tampered.stderr)

    def test_editorial_still_aspect_ratios_scaffold_cleanly(self):
        for aspect, want_wh in (("2:3", (1600, 2400)), ("3:2", (2400, 1600))):
            with self.subTest(aspect=aspect):
                slug = f"solara-still-{aspect.replace(':', 'x')}"
                self.studio.ok("init_project.py", "--slug", slug, "--brand", BRAND, "--format", "product-stunt",
                               "--aspect-ratio", aspect, "--root", self.root)
                p = os.path.join(self.root, slug)
                m = read_json(os.path.join(p, "manifest.json"))
                sl_doc = read_json(os.path.join(p, "shotlist.json"))
                self.assertEqual(m["aspect_ratio"], aspect)
                self.assertEqual((sl_doc["width"], sl_doc["height"]), want_wh)

    def test_stills_only_workflow_spend_approval_and_prepare_send_still(self):
        slug = "solara-stills-only-campaign"
        self.studio.ok("init_project.py", "--slug", slug, "--brand", BRAND, "--product", PRODUCT,
                       "--format", "product-stunt", "--workflow", "stills", "--aspect-ratio", "4:5",
                       "--budget-usd-cap", "25", "--root", self.root)
        p = os.path.join(self.root, slug)
        shutil.copy(os.path.join(self.base, "shotlist.json"), os.path.join(p, "shotlist.json"))
        m = read_json(os.path.join(p, "manifest.json"))
        self.assertEqual(m["workflow"], "stills")
        status_doc = json.loads(self.studio.ok("gate.py", "status", p).stdout)
        self.assertEqual(status_doc["workflow"], "stills")

        r_partial = self.studio.run("gate.py", "approve-stills-spend", p, "--estimated-spend-usd", "5",
                                    "--by", "Test Producer", "--destination", ORIGIN["destination"])
        self.assertEqual(r_partial.returncode, 1)
        self.assertIn("both --destination and --thread", r_partial.stderr)

        r_submicro = self.studio.run("gate.py", "approve-stills-spend", p, "--estimated-spend-usd", "0.0000004",
                                     "--by", "Test Producer")
        self.assertEqual(r_submicro.returncode, 1)
        self.assertIn("at least $0.000001", r_submicro.stderr)
        self.assertEqual(sl.usd_to_micro(0.0000009, rounding="floor"), 0)

        v_slug = "solara-video-route-guard"
        self.studio.ok("init_project.py", "--slug", v_slug, "--brand", BRAND, "--format", "product-stunt",
                       "--root", self.root)
        vp = os.path.join(self.root, v_slug)
        r_vpitch = self.studio.run("gate.py", "approve-stills-spend", vp, "--estimated-spend-usd", "5",
                                   "--by", "Test Producer")
        self.assertEqual(r_vpitch.returncode, 1)
        self.assertIn("script_approved", r_vpitch.stderr)
        r_vorigin = self.studio.run("gate.py", "set-origin", vp, "--by", "Test Producer", *ORIGIN_ARGS)
        self.assertEqual(r_vorigin.returncode, 1)
        self.assertIn("--workflow stills", r_vorigin.stderr)

        self.studio.ok("gate.py", "set-origin", p, "--by", "Test Producer", *ORIGIN_ARGS)
        for cmd in (
            ["set-origin", p, "--by", "Test Producer", "--destination", "other-channel", "--thread", "1700000000.999999"],
            ["approve-stills-spend", p, "--estimated-spend-usd", "5", "--by", "Test Producer",
             "--destination", "other-channel", "--thread", "1700000000.999999"],
            ["approve-script", p, "--by", "Test Producer", "--destination", "other-channel", "--thread", "1700000000.999999"],
        ):
            r_swap = self.studio.run("gate.py", *cmd)
            self.assertEqual(r_swap.returncode, 1, cmd)
            self.assertIn("refusing to replace", r_swap.stderr)

        self.studio.ok("gate.py", "approve-stills-spend", p, "--estimated-spend-usd", "5",
                       "--by", "Test Producer", "--ref", "https://chat.example/p1", *ORIGIN_ARGS)
        m2 = read_json(os.path.join(p, "manifest.json"))
        self.assertEqual(m2["state"], "pitch")
        self.assertEqual(m2["origin"]["destination"], ORIGIN["destination"])
        self.assertEqual(m2["origin"]["thread"], ORIGIN["thread"])

        still_rel = "stills/hero-locked.png"
        ffmpeg("-f", "lavfi", "-i", "color=c=0x2266aa:s=320x400", "-frames:v", "1", os.path.join(p, still_rel))
        ffmpeg("-f", "lavfi", "-i", "color=c=0x448844:s=320x400", "-frames:v", "1", os.path.join(p, "refs/pack.png"))
        still_sha = sl.sha256_file(os.path.join(p, still_rel))

        r_proof = self.studio.ok("build_still_proof.py", p, still_rel, "--round", "1", "--label", "hero",
                                 "--crop", "label=40:80:200:180")
        receipt_rel = [line.split(" ", 1)[1].strip() for line in r_proof.stdout.splitlines() if line.startswith("RECEIPT ")][0]
        receipt_sha = [line.split(" ", 1)[1].strip() for line in r_proof.stdout.splitlines() if line.startswith("RECEIPT_SHA256 ")][0]
        proof_arg = f"{receipt_rel}={receipt_sha}"

        r_no_ship = self.studio.run("gate.py", "prepare-send", p, "--kind", "still", "--file", still_rel, "--proof", proof_arg)
        self.assertEqual(r_no_ship.returncode, 1)
        self.assertIn("no recorded blind still critic SHIP", r_no_ship.stderr)

        vb = self.copy_base("solara-video-no-still-send")
        ffmpeg("-f", "lavfi", "-i", "color=c=0x2266aa:s=320x400", "-frames:v", "1", os.path.join(vb, still_rel))
        r_vproof = self.studio.ok("build_still_proof.py", vb, still_rel, "--round", "1", "--label", "hero",
                                  "--crop", "label=40:80:200:180")
        v_rec = [line.split(" ", 1)[1].strip() for line in r_vproof.stdout.splitlines() if line.startswith("RECEIPT ")][0]
        v_sha = [line.split(" ", 1)[1].strip() for line in r_vproof.stdout.splitlines() if line.startswith("RECEIPT_SHA256 ")][0]
        r_vsend = self.studio.run("gate.py", "prepare-send", vb, "--kind", "still", "--file", still_rel,
                                  "--proof", f"{v_rec}={v_sha}")
        self.assertEqual(r_vsend.returncode, 1)
        self.assertIn("--workflow stills", r_vsend.stderr)

        os.makedirs(os.path.join(p, "reviews/optical"), exist_ok=True)
        opt_partial_rel = "reviews/optical/partial.json"
        write_json(os.path.join(p, opt_partial_rel), {
            "status": "PASS_PREFLIGHT_ONLY", "out_path": still_rel, "out_sha256": still_sha,
        })
        opt_partial_sha = sl.sha256_file(os.path.join(p, opt_partial_rel))
        opt_pass_rel = "reviews/optical/hero.json"
        write_json(os.path.join(p, opt_pass_rel), {
            "status": "PASS", "out_path": still_rel, "out_sha256": still_sha,
        })
        opt_pass_sha = sl.sha256_file(os.path.join(p, opt_pass_rel))

        rev_bad_json_opt = "reviews/still-review-r1-badopt.json"
        write_json(os.path.join(p, rev_bad_json_opt), {
            "schema_version": 1,
            "round": 1,
            "verdict": "SHIP",
            "image_path": still_rel,
            "image_sha256": still_sha,
            "proof_receipt": receipt_rel,
            "proof_receipt_sha256": receipt_sha,
            "optical_stats_path": opt_partial_rel,
            "optical_stats_sha256": opt_partial_sha,
            "critic": {"runtime": "test-critic", "model": "frontier", "fresh_context": True},
            "inspected_native_crops": True,
            "auto_kill": [],
            "summary": "Embedded partial optical receipt must fail.",
        })
        with open(os.path.join(p, "reviews/still-review-r1-badopt.md"), "w", encoding="utf-8") as f:
            f.write("SHIP\n")
        r_emb_opt = self.studio.run("gate.py", "record-still-critic", p, "--verdict", "ship",
                                    "--file", still_rel, "--proof", proof_arg, "--review", rev_bad_json_opt,
                                    "--by", "Test Critic")
        self.assertEqual(r_emb_opt.returncode, 1)
        self.assertIn("full PASS optical lock receipt", r_emb_opt.stderr)

        rev_r1_rel = "reviews/still-review-r1.json"
        write_json(os.path.join(p, rev_r1_rel), {
            "schema_version": 1,
            "round": 1,
            "verdict": "SHIP",
            "image_path": still_rel,
            "image_sha256": still_sha,
            "proof_receipt": receipt_rel,
            "proof_receipt_sha256": receipt_sha,
            "optical_stats_path": opt_pass_rel,
            "optical_stats_sha256": opt_pass_sha,
            "critic": {"runtime": "test-critic", "model": "frontier", "fresh_context": True},
            "inspected_native_crops": True,
            "auto_kill": [],
            "summary": "All 100% label and seam crops crisp.",
        })
        with open(os.path.join(p, "reviews/still-review-r1.md"), "w", encoding="utf-8") as f:
            f.write("SHIP\n")

        r_bad_opt = self.studio.run("gate.py", "record-still-critic", p, "--verdict", "ship",
                                    "--file", still_rel, "--proof", proof_arg, "--review", rev_r1_rel,
                                    "--optical-stats", f"{opt_partial_rel}={opt_partial_sha}", "--by", "Test Critic")
        self.assertEqual(r_bad_opt.returncode, 1)
        self.assertIn("disagrees with review JSON", r_bad_opt.stderr)

        self.studio.ok("gate.py", "record-still-critic", p, "--verdict", "ship",
                       "--file", still_rel, "--proof", proof_arg, "--review", rev_r1_rel, "--by", "Test Critic")

        self.assertEqual(self.studio.run("gate.py", "prepare-send", p, "--kind", "still", "--file", still_rel).returncode, 1)
        self.assertEqual(self.studio.run("gate.py", "prepare-send", p, "--kind", "still", "--file", still_rel,
                                         "--proof", f"{receipt_rel}={'0' * 64}").returncode, 1)
        self.assertEqual(self.studio.run("gate.py", "prepare-send", p, "--kind", "still", "--file", "refs/pack.png",
                                         "--proof", proof_arg).returncode, 1)
        self.assertEqual(self.studio.run("gate.py", "prepare-send", p, "--kind", "still", "--file", still_rel,
                                         "--proof", proof_arg, "--expected-sha256", "0" * 64).returncode, 1)

        sent = self.studio.ok("gate.py", "prepare-send", p, "--kind", "still", "--file", still_rel, "--proof", proof_arg)
        send_lines = [json.loads(line.split(" ", 1)[1]) for line in sent.stdout.splitlines() if line.startswith("SEND_FILE ")]
        self.assertEqual(len(send_lines), 1, sent.stdout)
        self.assertEqual(send_lines[0]["to"], ORIGIN["destination"])
        self.assertEqual(send_lines[0]["continue_thread"], ORIGIN["thread"])
        self.assertEqual(send_lines[0]["filename"], "hero-locked.png")
        self.assertEqual(send_lines[0]["expected_sha256"], still_sha)
        self.assertNotIn("proof.jpg", send_lines[0]["path"])
        self.assertEqual(stat.S_IMODE(os.stat(send_lines[0]["path"]).st_mode), 0o444)

        rev_r2_rel = "reviews/still-review-r2.json"
        write_json(os.path.join(p, rev_r2_rel), {
            "schema_version": 1,
            "round": 2,
            "verdict": "KILL",
            "image_path": still_rel,
            "image_sha256": still_sha,
            "proof_receipt": receipt_rel,
            "proof_receipt_sha256": receipt_sha,
            "critic": {"runtime": "test-critic", "model": "frontier", "fresh_context": True},
            "inspected_native_crops": True,
            "auto_kill": [{"trigger": "seam_halo", "evidence": "halo at shoulder edge"}],
            "summary": "Seam halo on second look.",
        })
        with open(os.path.join(p, "reviews/still-review-r2.md"), "w", encoding="utf-8") as f:
            f.write("KILL\n")
        self.studio.ok("gate.py", "record-still-critic", p, "--verdict", "kill",
                       "--file", still_rel, "--proof", proof_arg, "--review", rev_r2_rel, "--by", "Test Critic")
        self.studio.ok("gate.py", "record-still-critic", p, "--verdict", "kill",
                       "--file", still_rel, "--proof", proof_arg, "--review", rev_r2_rel, "--by", "Test Critic")
        self.assertEqual(len(read_json(os.path.join(p, "manifest.json"))["still_reviews"]), 2)
        self.studio.ok("gate.py", "record-still-critic", p, "--verdict", "ship",
                       "--file", still_rel, "--proof", proof_arg, "--review", rev_r1_rel, "--by", "Test Critic")
        r_killed = self.studio.run("gate.py", "prepare-send", p, "--kind", "still", "--file", still_rel, "--proof", proof_arg)
        self.assertEqual(r_killed.returncode, 1)
        self.assertIn("no recorded blind still critic SHIP", r_killed.stderr)

        with open(os.path.join(p, still_rel), "ab") as f:
            f.write(b"mutated")
        r_mut = self.studio.run("gate.py", "prepare-send", p, "--kind", "still", "--file", still_rel, "--proof", proof_arg)
        self.assertEqual(r_mut.returncode, 1)
        self.assertIn("no longer matches", r_mut.stderr)

        ffmpeg("-f", "lavfi", "-i", "color=c=0xaa4422:s=320x400", "-frames:v", "1", "-y", os.path.join(p, still_rel))
        still_sha_b = sl.sha256_file(os.path.join(p, still_rel))
        self.assertNotEqual(still_sha_b, still_sha)
        r_proof_b = self.studio.ok("build_still_proof.py", p, still_rel, "--round", "3", "--label", "hero-b",
                                   "--crop", "label=40:80:200:180")
        rec_b = [line.split(" ", 1)[1].strip() for line in r_proof_b.stdout.splitlines() if line.startswith("RECEIPT ")][0]
        rec_b_sha = [line.split(" ", 1)[1].strip() for line in r_proof_b.stdout.splitlines() if line.startswith("RECEIPT_SHA256 ")][0]
        rev_b_rel = "reviews/still-review-r1-b.json"
        write_json(os.path.join(p, rev_b_rel), {
            "schema_version": 1,
            "round": 1,
            "verdict": "SHIP",
            "image_path": still_rel,
            "image_sha256": still_sha_b,
            "proof_receipt": rec_b,
            "proof_receipt_sha256": rec_b_sha,
            "critic": {"runtime": "test-critic", "model": "frontier", "fresh_context": True},
            "inspected_native_crops": True,
            "auto_kill": [],
            "summary": "Reused filename new bytes clean at 100%.",
        })
        with open(os.path.join(p, "reviews/still-review-r1-b.md"), "w", encoding="utf-8") as f:
            f.write("SHIP\n")
        r_reuse = self.studio.ok("gate.py", "record-still-critic", p, "--verdict", "ship",
                                 "--file", still_rel, "--proof", f"{rec_b}={rec_b_sha}",
                                 "--review", rev_b_rel, "--by", "Test Critic")
        self.assertIn(f"SHIP for {still_rel} ({still_sha_b[:8]})", r_reuse.stdout)
        self.assertNotIn(still_sha[:8], r_reuse.stdout)

    def test_generate_still_enforces_spend_cap_refuses_print_flats_and_commits_atomically(self):
        import generate_still as gs  # noqa: E402
        from unittest import mock

        slug = "solara-gen-still-guards"
        self.studio.ok("init_project.py", "--slug", slug, "--brand", BRAND, "--product", PRODUCT,
                       "--format", "product-stunt", "--workflow", "stills", "--budget-usd-cap", "10", "--root", self.root)
        p = os.path.join(self.root, slug)
        ref_rel = "refs/pack_front.png"
        ffmpeg("-f", "lavfi", "-i", "color=c=0x1188cc:s=160x200", "-frames:v", "1", os.path.join(p, ref_rel))
        gen_png_path = os.path.join(self.tmp, "mock-gen-4k.png")
        ffmpeg("-f", "lavfi", "-i", "color=c=0xcc8822:s=320x400", "-frames:v", "1", gen_png_path)
        with open(gen_png_path, "rb") as f:
            gen_png_b64 = base64.b64encode(f.read()).decode("ascii")

        recorded = []
        mode_box = {"mode": "ok"}
        pause_entered = threading.Event()
        pause_release = threading.Event()

        class _MockGemini(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_GET(self):
                if self.path == "/slow-trickle":
                    self.send_response(200)
                    self.send_header("Content-Type", "application/octet-stream")
                    self.send_header("Content-Length", "15")
                    self.end_headers()
                    for _ in range(15):
                        try:
                            self.wfile.write(b"a")
                            self.wfile.flush()
                        except OSError:
                            return
                        time.sleep(0.04)
                    return
                if self.path == "/slow-headers":
                    try:
                        self.wfile.write(b"HTTP/1.1 200 OK\r\n")
                        self.wfile.flush()
                        for i in range(15):
                            time.sleep(0.04)
                            self.wfile.write(f"X-Slow-{i}: 1\r\n".encode("ascii"))
                            self.wfile.flush()
                        self.wfile.write(b"Content-Length: 2\r\n\r\nok")
                        self.wfile.flush()
                    except OSError:
                        return
                    return
                self.send_response(404)
                self.end_headers()

            def do_POST(self):
                cl = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(cl)
                recorded.append({
                    "path": self.path,
                    "api_key": self.headers.get("x-goog-api-key"),
                    "body": json.loads(raw.decode("utf-8")),
                })
                m_now = mode_box["mode"]
                if m_now == "400":
                    self.send_response(400)
                    self.send_header("Content-Length", "11")
                    self.end_headers()
                    self.wfile.write(b"bad request")
                    return
                if m_now == "429":
                    self.send_response(429)
                    self.send_header("Content-Length", "9")
                    self.end_headers()
                    self.wfile.write(b"rate-lim!")
                    return
                if m_now == "500":
                    self.send_response(500)
                    self.send_header("Content-Length", "5")
                    self.end_headers()
                    self.wfile.write(b"error")
                    return
                if m_now == "302":
                    self.send_response(302)
                    self.send_header("Location", "https://evil.example/steal")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                if m_now == "bad_json":
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", "3")
                    self.end_headers()
                    self.wfile.write(b"{no")
                    return
                body_doc = {
                    "responseId": "mock-gemini\u2028-resp-1" if m_now == "under_hold" else "mock-gemini-resp-1",
                    "candidates": [{
                        "content": {
                            "parts": [{
                                "inlineData": {"mimeType": "image/png", "data": gen_png_b64}
                            }]
                        }
                    }],
                    "usageMetadata": {
                        "promptTokenCount": 500,
                        "thoughtsTokenCount": 500,
                        "candidatesTokenCount": 3_780,
                        "totalTokenCount": 4_780,
                    },
                }
                if m_now == "no_usage":
                    body_doc.pop("usageMetadata", None)
                elif m_now == "partial_unreadable_thoughts":
                    body_doc["usageMetadata"] = {
                        "promptTokenCount": 500,
                        "thoughtsTokenCount": None,
                        "candidatesTokenCount": 3_780,
                        "totalTokenCount": 4_280,
                    }
                elif m_now == "image_omitted_cand":
                    body_doc["usageMetadata"] = {
                        "promptTokenCount": 500,
                        "thoughtsTokenCount": 350_000,
                        "totalTokenCount": 350_500,
                    }
                elif m_now == "absent_cand_covered":
                    body_doc["usageMetadata"] = {
                        "promptTokenCount": 500,
                        "thoughtsTokenCount": 500,
                        "totalTokenCount": 4_780,
                    }
                elif m_now == "absent_cand_over_hold":
                    body_doc["usageMetadata"] = {
                        "promptTokenCount": 100_000,
                        "thoughtsTokenCount": 50_000,
                        "totalTokenCount": 250_000,
                    }
                elif m_now == "image_zero_img_tok":
                    body_doc["usageMetadata"] = {
                        "promptTokenCount": 500,
                        "thoughtsTokenCount": 350_000,
                        "candidatesTokenCount": 50,
                        "candidatesTokensDetails": [{"modality": "TEXT", "tokenCount": 50}],
                        "totalTokenCount": 350_550,
                    }
                elif m_now == "image_zero_img_tok_over":
                    body_doc["usageMetadata"] = {
                        "promptTokenCount": 500,
                        "thoughtsTokenCount": 360_000,
                        "candidatesTokenCount": 50,
                        "candidatesTokensDetails": [{"modality": "TEXT", "tokenCount": 50}],
                        "totalTokenCount": 360_550,
                    }
                elif m_now in ("over_hold", "pause_over_hold"):
                    if m_now == "pause_over_hold":
                        pause_entered.set()
                        pause_release.wait(timeout=15)
                    body_doc["usageMetadata"] = {
                        "promptTokenCount": 100_000,
                        "thoughtsTokenCount": 50_000,
                        "candidatesTokenCount": 100_000,
                        "totalTokenCount": 250_000,
                    }
                elif m_now == "under_hold":
                    body_doc["usageMetadata"] = {
                        "promptTokenCount": 500,
                        "thoughtsTokenCount": 500,
                        "candidatesTokenCount": 3_780,
                        "totalTokenCount": 4_780,
                    }
                elif m_now == "malformed_and_over":
                    body_doc["usageMetadata"] = {
                        "promptTokenCount": "not-an-int",
                        "thoughtsTokenCount": 400_000,
                        "candidatesTokenCount": 10_000,
                        "totalTokenCount": 410_000,
                    }
                elif m_now == "overflow_usage":
                    body_doc["usageMetadata"] = {
                        "promptTokenCount": "__HUGE_INT__",
                        "thoughtsTokenCount": 400_000,
                    }
                elif m_now == "over_hold_no_image":
                    body_doc = {
                        "candidates": [{"content": {"parts": [{"text": "refused"}]}}],
                        "usageMetadata": {
                            "promptTokenCount": 100_000,
                            "candidatesTokenCount": 100_000,
                            "totalTokenCount": 200_000,
                        },
                    }
                payload_str = json.dumps(body_doc)
                if m_now == "overflow_usage":
                    payload_str = payload_str.replace('"__HUGE_INT__"', "9" * 5000)
                payload = payload_str.encode("utf-8")
                try:
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                except OSError:
                    return

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _MockGemini)
        port = srv.server_address[1]
        api_base = f"http://127.0.0.1:{port}"
        th = threading.Thread(target=srv.serve_forever, daemon=True)
        th.start()
        try:
            r_no_flag = self.studio.run("generate_still.py", p, "--out", "stills/raw/01.jpg",
                                        "--prompt", "Studio shot", "--ref", ref_rel, "--api-base", api_base)
            self.assertEqual(r_no_flag.returncode, 2)
            self.assertIn("unrecognized arguments", r_no_flag.stderr)

            for bad_url in ("http://127.0.0.1:8080", "http://example.com", "https://evil.example/tok/SECRET_PATH_TOK"):
                with self.assertRaises(sl.StudioError) as cm:
                    gs.validate_api_base(bad_url)
                self.assertNotIn("SECRET_PATH_TOK", str(cm.exception))

            opener = sl.build_http_opener(True, allow_redirects=False)
            for ep in ("/slow-trickle", "/slow-headers"):
                t0 = time.monotonic()
                with self.assertRaises(sl.StudioError):
                    sl.http_request_bytes(opener, f"{api_base}{ep}", allow_loopback_http=True, timeout=0.20)
                self.assertLess(time.monotonic() - t0, 0.45, ep)

            tls_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            tls_sock.bind(("127.0.0.1", 0))
            tls_sock.listen(2)
            tls_port = tls_sock.getsockname()[1]
            accepted = []

            def _stall_tls_server():
                while True:
                    try:
                        conn, _ = tls_sock.accept()
                        accepted.append(conn)
                    except OSError:
                        return

            tls_th = threading.Thread(target=_stall_tls_server, daemon=True)
            tls_th.start()
            try:
                t0 = time.monotonic()
                with self.assertRaises(sl.StudioError):
                    sl.http_request_bytes(opener, f"https://127.0.0.1:{tls_port}/", allow_loopback_http=False, timeout=0.20)
                self.assertLess(time.monotonic() - t0, 0.45)

                real_connect = http.client.HTTPConnection.connect

                def _slow_tcp_connect(conn_self):
                    time.sleep(0.14)
                    return real_connect(conn_self)

                conn_cls = sl._deadline_conn_factory(http.client.HTTPSConnection, time.monotonic() + 0.22)
                conn = conn_cls("127.0.0.1", tls_port, timeout=0.22)
                t0 = time.monotonic()
                try:
                    with mock.patch.object(http.client.HTTPConnection, "connect", _slow_tcp_connect):
                        with self.assertRaises((TimeoutError, OSError)):
                            conn.connect()
                finally:
                    conn.close()
                self.assertLess(time.monotonic() - t0, 0.32)

                attempts = []

                class _SlowAddrSocket:
                    def __init__(self, *_a, **_kw):
                        self.timeout = None

                    def settimeout(self, t):
                        self.timeout = t

                    def connect(self, sa):
                        attempts.append((sa, self.timeout))
                        time.sleep(0.08)
                        raise TimeoutError("timed out")

                    def close(self):
                        pass

                fake_addrs = [
                    (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 1)),
                    (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 2)),
                ]
                t0 = time.monotonic()
                with mock.patch("socket.getaddrinfo", return_value=fake_addrs), \
                     mock.patch("socket.socket", _SlowAddrSocket):
                    with self.assertRaises(TimeoutError):
                        sl._deadline_create_connection(("127.0.0.1", 1), deadline=time.monotonic() + 0.07)
                self.assertLess(time.monotonic() - t0, 0.13)
                self.assertEqual(len(attempts), 1)
            finally:
                tls_sock.close()
                for c in accepted:
                    c.close()

            r_no_ap = self.studio.run("generate_still.py", p, "--out", "stills/raw/01.jpg",
                                      "--prompt", "Studio shot", "--ref", ref_rel, "--dry-run")
            self.assertEqual(r_no_ap.returncode, 1)
            self.assertIn("approve-stills-spend", r_no_ap.stderr)
            self.assertEqual(len(recorded), 0)

            sub_ceil_str = "2.65" + "9" * 28
            self.assertEqual(sl.usd_to_micro(sub_ceil_str, rounding="floor"), 2_659_999)
            self.assertEqual(sl.usd_to_micro("2.66" + "0" * 28 + "1", rounding="ceil"), 2_660_001)
            with self.assertRaises(sl.StudioError):
                sl.usd_to_micro("  " + "2.65" + "9" * 60 + "  ", rounding="floor")
            self.studio.ok("gate.py", "approve-stills-spend", p, "--estimated-spend-usd", sub_ceil_str,
                           "--by", "Test Producer", *ORIGIN_ARGS)
            self.assertEqual(read_json(os.path.join(p, "manifest.json"))["approvals"]["stills_spend"]["estimated_usd"], 2.659999)
            ref_sha = sl.sha256_file(os.path.join(p, ref_rel))
            r_no_sha = self.studio.run("gate.py", "approve-still-inputs", p, "--by", "Test Producer", "--ref", ref_rel)
            self.assertEqual(r_no_sha.returncode, 1)
            self.assertIn("<rel-path>=<64-hex-sha256>", r_no_sha.stderr)
            r_bad_sha = self.studio.run("gate.py", "approve-still-inputs", p, "--by", "Test Producer",
                                        "--ref", f"{ref_rel}={'0' * 64}")
            self.assertEqual(r_bad_sha.returncode, 1)
            self.assertIn("expected inspected", r_bad_sha.stderr)
            self.studio.ok("gate.py", "approve-still-inputs", p, "--by", "Test Producer", "--ref", f"{ref_rel}={ref_sha}")
            r_ceil_block = self.studio.run("generate_still.py", p, "--out", "stills/raw/01.jpg",
                                           "--prompt", "Studio shot", "--ref", ref_rel, "--dry-run")
            self.assertEqual(r_ceil_block.returncode, 1)
            self.assertIn("blocked by spend cap", r_ceil_block.stderr)
            with self.assertRaises(sl.StudioError) as cm_live_ceil:
                gs.generate_still(p, "stills/raw/01.jpg", prompt="Studio shot", refs=[ref_rel],
                                  api_base=api_base, allow_loopback=True)
            self.assertIn("blocked by spend cap", str(cm_live_ceil.exception))
            self.assertEqual(len(recorded), 0)

            self.studio.ok("gate.py", "approve-stills-spend", p, "--estimated-spend-usd", "8.10",
                           "--by", "Test Producer", *ORIGIN_ARGS)

            ref2_rel = "refs/pack_side.png"
            ffmpeg("-f", "lavfi", "-i", "color=c=0x118888:s=160x200", "-frames:v", "1", os.path.join(p, ref2_rel))
            r_unapproved_ref = self.studio.run("generate_still.py", p, "--out", "stills/raw/01.jpg",
                                               "--prompt", "Studio shot", "--ref", ref2_rel, "--dry-run")
            self.assertEqual(r_unapproved_ref.returncode, 1)
            self.assertIn("approve-still-inputs", r_unapproved_ref.stderr)

            for ext in (".ai", ".pdf", ".eps", ".svg", ".psd", ".tif", ".tiff"):
                flat_rel = f"refs/artwork{ext}"
                with open(os.path.join(p, flat_rel), "wb") as f:
                    f.write(b"%PDF-1.7 raw print flat")
                r_flat = self.studio.run("generate_still.py", p, "--out", "stills/raw/flat.jpg",
                                         "--prompt", "Studio shot", "--ref", flat_rel, "--dry-run")
                self.assertEqual(r_flat.returncode, 1)
                self.assertIn("raw print/vector flat", r_flat.stderr)
            self.assertEqual(len(recorded), 0)

            with open(os.path.join(p, "stills/bad.svg"), "w", encoding="utf-8") as f:
                f.write("<svg/>")
            with open(os.path.join(p, "refs/note.txt"), "w", encoding="utf-8") as f:
                f.write("not under prompts/")
            with open(os.path.join(p, "stills/prompt.txt"), "w", encoding="utf-8") as f:
                f.write("Editorial 4K studio shot")

            pf_sha = sl.sha256_file(os.path.join(p, "stills/prompt.txt"))
            self.studio.ok("gate.py", "approve-still-inputs", p, "--by", "Test Producer",
                           "--ref", f"{ref_rel}={ref_sha}", "--prompt-file", f"stills/prompt.txt={pf_sha}")

            for extra, msg in (
                (["--out", "refs/escape.jpg", "--prompt", "x", "--ref", ref_rel], "must live under stills/"),
                (["--out", "stills/../escape.jpg", "--prompt", "x", "--ref", ref_rel], "'..' component"),
                (["--out", "stills/raw/a\u2028b.jpg", "--prompt", "x", "--ref", ref_rel], "line separator"),
                (["--out", "stills/raw/a\u2029b.jpg", "--prompt", "x", "--ref", ref_rel], "line separator"),
                (["--out", "stills/raw/a\x85b.jpg", "--prompt", "x", "--ref", ref_rel], "line separator"),
                (["--out", "stills/raw/a\nb.jpg", "--prompt", "x", "--ref", ref_rel], "line separator"),
                (["--out", "stills/delivery-abcdef0123456789.png", "--overwrite", "--prompt", "x", "--ref", ref_rel], "reserved delivery"),
                (["--out", "stills/x.jpg", "--prompt-file", "stills/bad.svg", "--ref", ref_rel], "raw print/vector"),
                (["--out", "stills/x.jpg", "--prompt-file", "refs/note.txt", "--ref", ref_rel], "must be a .txt or .md"),
                (["--out", "stills/x.jpg", "--prompt", "<svg>art</svg>", "--ref", ref_rel], "embedded artwork"),
                (["--out", "stills/x.jpg", "--prompt", "x"], "at least one --ref"),
            ):
                r_bad = self.studio.run("generate_still.py", p, *extra, "--dry-run")
                self.assertEqual(r_bad.returncode, 1)
                self.assertIn(msg, r_bad.stderr)
            self.assertEqual(len(recorded), 0)

            # Active reservation must block atomic_output, atomic_bundle, safe_makedirs, and init_project --root without creating dirs.
            rid_block, _, _ = sl.reserve_still_spend(
                p,
                cost_micro_usd=160_000,
                model=gs.DEFAULT_MODEL,
                out_rel="stills/raw/reserved_slot.png",
                aspect_ratio="4:5",
                image_size="4K",
                allow_overwrite=False,
                ref_digests=[(ref_rel, ref_sha)],
            )
            try:
                with self.assertRaises(sl.StudioError) as cm_ao:
                    with sl.atomic_output(p, "stills/raw/reserved_slot.png/animatic.mp4", suffix=".mp4", what="--out"):
                        pass
                self.assertIn("in-flight reserved generation", str(cm_ao.exception))
                self.assertFalse(os.path.lexists(os.path.join(p, "stills/raw/reserved_slot.png")))

                with self.assertRaises(sl.StudioError) as cm_ab:
                    sl.check_bundle_target(p, "stills/raw/reserved_slot.png/bundle", what="--out")
                self.assertIn("in-flight reserved generation", str(cm_ab.exception))
                self.assertFalse(os.path.lexists(os.path.join(p, "stills/raw/reserved_slot.png")))

                with self.assertRaises(sl.StudioError) as cm_ab2:
                    with sl.atomic_bundle(p, "stills/raw/reserved_slot.png", owner="test", what="--out") as b:
                        b.write_text("a.txt", "x")
                self.assertIn("in-flight reserved generation", str(cm_ab2.exception))
                self.assertFalse(os.path.lexists(os.path.join(p, "stills/raw/reserved_slot.png")))

                with self.assertRaises(sl.StudioError) as cm_md:
                    sl.safe_makedirs(p, "stills/raw/reserved_slot.png/sub")
                self.assertIn("in-flight reserved generation", str(cm_md.exception))
                self.assertFalse(os.path.lexists(os.path.join(p, "stills/raw/reserved_slot.png")))

                r_init_conflict = self.studio.run(
                    "init_project.py", "--slug", "nested-slug",
                    "--brand", BRAND, "--format", "product-stunt",
                    "--root", os.path.join(p, "stills/raw/reserved_slot.png"),
                    "--local-only",
                )
                self.assertEqual(r_init_conflict.returncode, 1)
                self.assertIn("nested studio projects", r_init_conflict.stderr)
                self.assertFalse(os.path.lexists(os.path.join(p, "stills/raw/reserved_slot.png")))

                with self.assertRaises(sl.StudioError) as cm_snap:
                    sl._write_verified_snapshot(os.path.join(p, "stills/raw/reserved_slot.png"), [("a.txt", b"x")])
                self.assertIn("in-flight reserved generation", str(cm_snap.exception))
                self.assertFalse(os.path.lexists(os.path.join(p, "stills/raw/reserved_slot.png")))

                link_parent = os.path.join(self.tmp, "snap_link_parent")
                os.symlink(os.path.join(p, "stills/raw"), link_parent)
                try:
                    with self.assertRaises(sl.StudioError):
                        sl._write_verified_snapshot(os.path.join(link_parent, "reserved_slot.png"), [("a.txt", b"x")])
                    self.assertFalse(os.path.lexists(os.path.join(p, "stills/raw/reserved_slot.png")))
                finally:
                    os.unlink(link_parent)

                p_other = os.path.join(self.tmp, "snap_other_dir")
                os.makedirs(p_other, exist_ok=True)
                snap_sub = os.path.join(p, "refs", "snap_real_parent")
                os.makedirs(snap_sub, exist_ok=True)
                dyn_link = os.path.join(self.tmp, "dyn_ancestor_link")
                os.symlink(os.path.join(p, "refs"), dyn_link)
                lock_held = threading.Event()
                snap_done = {}

                def _run_snap():
                    lock_held.wait(5.0)
                    snap_done["path"] = sl._write_verified_snapshot(
                        os.path.join(dyn_link, "snap_real_parent", "ok_snap"),
                        [("a.txt", b"ok")],
                    )

                t = threading.Thread(target=_run_snap)
                try:
                    proj_ino = os.lstat(p).st_ino
                    pid = os.getpid()
                    with sl.project_lock(p):
                        t.start()
                        lock_held.set()
                        if os.path.exists("/proc/locks"):
                            deadline = time.monotonic() + 5.0
                            blocked = False
                            while time.monotonic() < deadline:
                                with open("/proc/locks") as lf:
                                    for line in lf:
                                        if "-> FLOCK" in line and f" {pid} " in line and f":{proj_ino} " in line:
                                            blocked = True
                                            break
                                if blocked:
                                    break
                                time.sleep(0.005)
                            self.assertTrue(blocked, "worker did not enter kernel flock wait before symlink retarget")
                        else:
                            time.sleep(0.08)
                        os.unlink(dyn_link)
                        os.symlink(p_other, dyn_link)
                    t.join(5.0)
                    self.assertFalse(t.is_alive())
                    self.assertEqual(snap_done.get("path"), os.path.realpath(os.path.join(snap_sub, "ok_snap")))
                    self.assertFalse(os.path.exists(os.path.join(p_other, "snap_real_parent")))
                finally:
                    if os.path.lexists(dyn_link):
                        os.unlink(dyn_link)
                    shutil.rmtree(snap_sub, ignore_errors=True)
                    shutil.rmtree(p_other, ignore_errors=True)

                exec_only_sub = os.path.join(p, "refs", "exec_only_parent")
                os.makedirs(exec_only_sub, exist_ok=True)
                os.chmod(p, 0o111)
                try:
                    with self.assertRaises(sl.StudioError):
                        sl._write_verified_snapshot(os.path.join(exec_only_sub, "blocked_snap"), [("a.txt", b"x")])
                    self.assertFalse(os.path.lexists(os.path.join(exec_only_sub, "blocked_snap")))
                finally:
                    os.chmod(p, 0o755)
                    shutil.rmtree(exec_only_sub, ignore_errors=True)
            finally:
                sl.finalize_still_spend(p, rid_block, status="released", actual_micro_usd=0)

            manual_nested = os.path.join(p, "refs", "nested-proj")
            os.makedirs(os.path.join(manual_nested, "stills"), exist_ok=True)
            shutil.copy2(os.path.join(p, "manifest.json"), os.path.join(manual_nested, "manifest.json"))
            try:
                with self.assertRaises(sl.StudioError) as cm_nested:
                    sl.reserve_still_spend(
                        manual_nested, cost_micro_usd=160_000, model=gs.DEFAULT_MODEL,
                        out_rel="stills/nested.png", aspect_ratio="4:5", image_size="4K",
                        ref_digests=[(ref_rel, ref_sha)],
                    )
                self.assertIn("nested studio projects", str(cm_nested.exception))
            finally:
                shutil.rmtree(manual_nested, ignore_errors=True)

            r_dry = self.studio.ok("generate_still.py", p, "--out", "stills/raw/01.jpg",
                                   "--prompt-file", "stills/prompt.txt", "--ref", ref_rel, "--dry-run")
            dry_doc = json.loads(r_dry.stdout)
            self.assertTrue(dry_doc["dry_run"])
            self.assertEqual((dry_doc["model"], dry_doc["image_size"], dry_doc["estimated_usd"], dry_doc["cap_usd"]),
                             ("gemini-nano-banana-3", "4K", 2.66, 8.1))
            for size_arg in ("1K", "2K", "4K"):
                r_sz = self.studio.ok("generate_still.py", p, "--out", "stills/raw/01.jpg",
                                      "--prompt-file", "stills/prompt.txt", "--ref", ref_rel,
                                      "--size", size_arg, "--dry-run")
                sz_doc = json.loads(r_sz.stdout)
                self.assertEqual((sz_doc["model"], sz_doc["image_size"], sz_doc["estimated_usd"]),
                                 ("gemini-nano-banana-3", size_arg, 2.66))
            r_leg_dry = self.studio.ok("generate_still.py", p, "--out", "stills/raw/01.jpg",
                                       "--prompt-file", "stills/prompt.txt", "--ref", ref_rel,
                                       "--model", "gemini-nano-banana-2.1", "--dry-run")
            leg_doc = json.loads(r_leg_dry.stdout)
            self.assertEqual((leg_doc["model"], leg_doc["image_size"], leg_doc["estimated_usd"]),
                             ("gemini-nano-banana-2.1", "4K", 0.16))
            self.assertFalse(os.path.exists(os.path.join(p, "stills/raw/01.jpg")))
            self.assertEqual(len(recorded), 0)

            real_fsync = os.fsync
            fsync_calls = {"n": 0}

            def _fail_dir_fsync(fd):
                fsync_calls["n"] += 1
                if fsync_calls["n"] == 2:
                    raise OSError(errno.EIO, "dir fsync failed")
                return real_fsync(fd)

            with mock.patch("os.fsync", side_effect=_fail_dir_fsync):
                with self.assertRaises(sl.StudioError):
                    sl.safe_write_text(p, "stills/fsync-check.txt", "x", fsync=True)

            r1 = gs.generate_still(
                p, "stills/raw/01.jpg", prompt="Editorial 4K studio shot", refs=[ref_rel],
                prompt_file_digest=("stills/prompt.txt", pf_sha), aspect_ratio="4:5", image_size="4K",
                api_base=api_base, allow_loopback=True,
            )
            self.assertEqual((r1["out_path"], r1["width"], r1["height"], r1["model"]), ("stills/raw/01.jpg", 320, 400, "gemini-nano-banana-3"))
            self.assertEqual(r1["cumulative_usd"], 2.66)
            self.assertEqual(len(recorded), 1)
            self.assertEqual(recorded[0]["path"], "/v1beta/models/gemini-nano-banana-3:generateContent")
            self.assertEqual(recorded[0]["api_key"], "onecli-placeholder")
            gc0 = recorded[0]["body"]["generationConfig"]
            self.assertEqual(gc0["imageConfig"], {"aspectRatio": "4:5", "imageSize": "4K"})
            self.assertEqual(gc0["candidateCount"], 1)
            self.assertEqual(gc0["thinkingConfig"], {"thinkingLevel": "MEDIUM"})
            self.assertNotIn("maxOutputTokens", gc0)

            with self.assertRaises(sl.StudioError) as cm_dup:
                gs.generate_still(p, "stills/raw/01.jpg", prompt="Again", refs=[ref_rel], api_base=api_base, allow_loopback=True)
            self.assertIn("already exists", str(cm_dup.exception))
            self.assertEqual(len(recorded), 1)

            os.makedirs(os.path.join(p, "stills/raw/dir_target.jpg"), exist_ok=True)
            with self.assertRaises(sl.StudioError) as cm_ow_dir:
                gs.generate_still(p, "stills/raw/dir_target.jpg", prompt="x", refs=[ref_rel],
                                  overwrite=True, api_base=api_base, allow_loopback=True)
            self.assertIn("not a regular file", str(cm_ow_dir.exception))
            self.assertEqual(len(recorded), 1)

            for code in ("400", "429"):
                mode_box["mode"] = code
                with self.assertRaises(sl.StudioError) as cm_4xx:
                    gs.generate_still(p, "stills/raw/02.jpg", prompt="Shot 2", refs=[ref_rel],
                                      api_base=api_base, allow_loopback=True)
                self.assertIn(f"HTTP {code}", str(cm_4xx.exception))
                self.assertEqual(sl.read_spend_total_micro(p), 2_660_000)

            mode_box["mode"] = "ok"
            r2 = gs.generate_still(p, "stills/raw/02_ok.jpg", prompt="Shot 2 ok", refs=[ref_rel],
                                   api_base=api_base, allow_loopback=True)
            self.assertEqual(r2["cumulative_usd"], 5.32)

            mode_box["mode"] = "500"
            with self.assertRaises(sl.StudioError) as cm_500:
                gs.generate_still(p, "stills/raw/02.jpg", prompt="Shot 2", refs=[ref_rel],
                                  api_base=api_base, allow_loopback=True)
            self.assertIn("HTTP 500", str(cm_500.exception))
            self.assertFalse(os.path.exists(os.path.join(p, "stills/raw/02.jpg")))
            self.assertEqual(sl.read_spend_total_micro(p), 7_980_000)

            r_lower_cap = self.studio.run("gate.py", "approve-stills-spend", p, "--estimated-spend-usd", "0.20",
                                          "--by", "Test Producer")
            self.assertEqual(r_lower_cap.returncode, 1)
            self.assertIn("below existing stills ledger exposure", r_lower_cap.stderr)

            calls_before_cap = len(recorded)
            mode_box["mode"] = "ok"
            with self.assertRaises(sl.StudioError) as cm_cap:
                gs.generate_still(p, "stills/raw/03.jpg", prompt="Shot 3", refs=[ref_rel],
                                  api_base=api_base, allow_loopback=True)
            self.assertIn("blocked by spend cap", str(cm_cap.exception))
            self.assertEqual(len(recorded), calls_before_cap)

            os.remove(os.path.join(p, sl.SPEND_LOG_REL))
            with self.assertRaises(sl.StudioError) as cm_miss:
                gs.generate_still(p, "stills/raw/04.jpg", prompt="Shot 4", refs=[ref_rel],
                                  api_base=api_base, allow_loopback=True)
            self.assertIn("refusing to reset spend", str(cm_miss.exception))
            self.assertEqual(len(recorded), calls_before_cap)

            for lost_mode, expect_err in (
                ("500", "HTTP 500"),
                ("302", "redirect"),
                ("bad_json", "invalid JSON"),
                ("no_usage", None),
                ("partial_unreadable_thoughts", None),
                ("image_omitted_cand", None),
                ("image_zero_img_tok", None),
            ):
                sp_lost = self.script_approved_project(f"solara-nb3-lost-{lost_mode.replace('_', '-')}")
                edit_json(os.path.join(sp_lost, "manifest.json"), lambda m: m.update(budget_usd_cap=10))
                ffmpeg("-f", "lavfi", "-i", "color=c=0x7733aa:s=160x200", "-frames:v", "1", os.path.join(sp_lost, ref_rel))
                lost_sha = sl.sha256_file(os.path.join(sp_lost, ref_rel))
                self.studio.ok("gate.py", "approve-stills-spend", sp_lost, "--estimated-spend-usd", "6.00",
                               "--by", "Test Producer")
                self.studio.ok("gate.py", "approve-still-inputs", sp_lost, "--by", "Test Producer",
                               "--ref", f"{ref_rel}={lost_sha}")
                mode_box["mode"] = lost_mode
                if expect_err is not None:
                    with self.assertRaises(sl.StudioError) as cm_lost:
                        gs.generate_still(sp_lost, "stills/raw/u1.jpg", prompt="Lost usage", refs=[ref_rel],
                                          api_base=api_base, allow_loopback=True)
                    self.assertIn(expect_err.lower(), str(cm_lost.exception).lower())
                else:
                    gs.generate_still(sp_lost, "stills/raw/u1.jpg", prompt="Missing usage", refs=[ref_rel],
                                      api_base=api_base, allow_loopback=True)
                self.assertEqual(sl.read_spend_total_micro(sp_lost), 2_660_000)
                calls_after_lost = len(recorded)
                mode_box["mode"] = "ok"
                for next_out, next_model in (("stills/raw/u2_nb3.jpg", gs.DEFAULT_MODEL),
                                             ("stills/raw/u2_leg.jpg", "gemini-nano-banana-2.1")):
                    with self.assertRaises(sl.StudioError) as cm_lost_block:
                        gs.generate_still(sp_lost, next_out, prompt="Blocked after unknown usage", refs=[ref_rel],
                                          model=next_model, api_base=api_base, allow_loopback=True)
                    self.assertIn("unverified measured spend", str(cm_lost_block.exception))
                self.assertEqual(len(recorded), calls_after_lost)

            sp_over = self.script_approved_project("solara-nb3-over-hold")
            edit_json(os.path.join(sp_over, "manifest.json"), lambda m: m.update(budget_usd_cap=10))
            ffmpeg("-f", "lavfi", "-i", "color=c=0x1188cc:s=160x200", "-frames:v", "1", os.path.join(sp_over, ref_rel))
            over_sha = sl.sha256_file(os.path.join(sp_over, ref_rel))
            self.studio.ok("gate.py", "approve-stills-spend", sp_over, "--estimated-spend-usd", "6.00",
                           "--by", "Test Producer")
            self.studio.ok("gate.py", "approve-still-inputs", sp_over, "--by", "Test Producer",
                           "--ref", f"{ref_rel}={over_sha}")
            mode_box["mode"] = "over_hold"
            calls_before_over = len(recorded)
            real_extract = gs.extract_generated_image
            mid_blocked = []

            def _extract_with_concurrent(payload_doc):
                with self.assertRaises(sl.StudioError) as cm_mid:
                    gs.generate_still(sp_over, "stills/raw/over_mid.jpg", prompt="Concurrent", refs=[ref_rel],
                                      api_base=api_base, allow_loopback=True)
                mid_blocked.append(str(cm_mid.exception))
                return real_extract(payload_doc)

            with mock.patch.object(gs, "extract_generated_image", side_effect=_extract_with_concurrent):
                r_over = gs.generate_still(sp_over, "stills/raw/over1.jpg", prompt="Over hold", refs=[ref_rel],
                                           api_base=api_base, allow_loopback=True)
            self.assertEqual(len(mid_blocked), 1)
            self.assertIn("blocked by spend cap", mid_blocked[0])
            self.assertEqual(len(recorded), calls_before_over + 1)
            self.assertEqual(r_over["spend_usd"], 3.525)
            self.assertEqual(sl.read_spend_total_micro(sp_over), 3_525_000)
            calls_after_over = len(recorded)
            with self.assertRaises(sl.StudioError) as cm_over_block:
                gs.generate_still(sp_over, "stills/raw/over2.jpg", prompt="Blocked next", refs=[ref_rel],
                                  api_base=api_base, allow_loopback=True)
            self.assertIn("blocked by spend cap", str(cm_over_block.exception))
            self.assertEqual(len(recorded), calls_after_over)

            sp_fail = self.script_approved_project("solara-nb3-write-fail")
            edit_json(os.path.join(sp_fail, "manifest.json"), lambda m: m.update(budget_usd_cap=10))
            ffmpeg("-f", "lavfi", "-i", "color=c=0x44aa66:s=160x200", "-frames:v", "1", os.path.join(sp_fail, ref_rel))
            fail_sha = sl.sha256_file(os.path.join(sp_fail, ref_rel))
            self.studio.ok("gate.py", "approve-stills-spend", sp_fail, "--estimated-spend-usd", "5.00",
                           "--by", "Test Producer")
            self.studio.ok("gate.py", "approve-still-inputs", sp_fail, "--by", "Test Producer",
                           "--ref", f"{ref_rel}={fail_sha}")
            mode_box["mode"] = "over_hold_no_image"
            with mock.patch.object(sl, "finalize_still_spend", side_effect=sl.StudioError("disk full")):
                with self.assertRaises(sl.StudioError):
                    gs.generate_still(sp_fail, "stills/raw/f1.jpg", prompt="Fail fin", refs=[ref_rel],
                                      api_base=api_base, allow_loopback=True)
            self.assertEqual(sl.read_spend_total_micro(sp_fail), 3_150_000)
            calls_after_fail = len(recorded)
            with self.assertRaises(sl.StudioError) as cm_fail_block:
                gs.generate_still(sp_fail, "stills/raw/f2.jpg", prompt="Blocked after fail", refs=[ref_rel],
                                  api_base=api_base, allow_loopback=True)
            self.assertIn("blocked by spend cap", str(cm_fail_block.exception))
            self.assertEqual(len(recorded), calls_after_fail)

            sp_partial = self.script_approved_project("solara-nb3-absent-cand-ok")
            edit_json(os.path.join(sp_partial, "manifest.json"), lambda m: m.update(budget_usd_cap=10))
            ffmpeg("-f", "lavfi", "-i", "color=c=0x227799:s=160x200", "-frames:v", "1", os.path.join(sp_partial, ref_rel))
            partial_sha = sl.sha256_file(os.path.join(sp_partial, ref_rel))
            self.studio.ok("gate.py", "approve-stills-spend", sp_partial, "--estimated-spend-usd", "6.00",
                           "--by", "Test Producer")
            self.studio.ok("gate.py", "approve-still-inputs", sp_partial, "--by", "Test Producer",
                           "--ref", f"{ref_rel}={partial_sha}")
            mode_box["mode"] = "absent_cand_covered"
            r_p1 = gs.generate_still(sp_partial, "stills/raw/p1.jpg", prompt="Absent cand covered", refs=[ref_rel],
                                     api_base=api_base, allow_loopback=True)
            self.assertEqual(r_p1["spend_usd"], 2.66)
            r_p_dry = self.studio.ok("generate_still.py", sp_partial, "--out", "stills/raw/p2.jpg",
                                     "--prompt", "Next dry run after partial metadata", "--ref", ref_rel, "--dry-run")
            self.assertTrue(json.loads(r_p_dry.stdout)["dry_run"])
            mode_box["mode"] = "ok"
            r_p2 = gs.generate_still(sp_partial, "stills/raw/p2.jpg", prompt="Next paid after partial metadata",
                                     refs=[ref_rel], api_base=api_base, allow_loopback=True)
            self.assertEqual(r_p2["cumulative_usd"], 5.32)

            sp_po = self.script_approved_project("solara-nb3-absent-cand-over")
            edit_json(os.path.join(sp_po, "manifest.json"), lambda m: m.update(budget_usd_cap=10))
            ffmpeg("-f", "lavfi", "-i", "color=c=0x229977:s=160x200", "-frames:v", "1", os.path.join(sp_po, ref_rel))
            po_sha = sl.sha256_file(os.path.join(sp_po, ref_rel))
            self.studio.ok("gate.py", "approve-stills-spend", sp_po, "--estimated-spend-usd", "6.00",
                           "--by", "Test Producer")
            self.studio.ok("gate.py", "approve-still-inputs", sp_po, "--by", "Test Producer",
                           "--ref", f"{ref_rel}={po_sha}")
            mode_box["mode"] = "absent_cand_over_hold"
            r_po1 = gs.generate_still(sp_po, "stills/raw/po1.jpg", prompt="Absent cand over hold", refs=[ref_rel],
                                      api_base=api_base, allow_loopback=True)
            self.assertEqual(r_po1["spend_usd"], 3.525)
            mode_box["mode"] = "ok"
            r_po_leg = gs.generate_still(sp_po, "stills/raw/po2_leg.jpg", prompt="Legacy fits under cap", refs=[ref_rel],
                                         model="gemini-nano-banana-2.1", api_base=api_base, allow_loopback=True)
            self.assertEqual(r_po_leg["cumulative_usd"], 3.685)
            with self.assertRaises(sl.StudioError) as cm_po_cap:
                gs.generate_still(sp_po, "stills/raw/po3_nb3.jpg", prompt="NB3 blocked by cap not unresolved",
                                  refs=[ref_rel], api_base=api_base, allow_loopback=True)
            self.assertIn("blocked by spend cap", str(cm_po_cap.exception))

            def _make_double_write_project(slug, stills_est, budget_cap):
                sp_dw = self.script_approved_project(slug)
                edit_json(os.path.join(sp_dw, "manifest.json"), lambda m: m.update(budget_usd_cap=budget_cap))
                ffmpeg("-f", "lavfi", "-i", "color=c=0x558844:s=160x200", "-frames:v", "1", os.path.join(sp_dw, ref_rel))
                dw_sha = sl.sha256_file(os.path.join(sp_dw, ref_rel))
                self.studio.ok("gate.py", "approve-stills-spend", sp_dw, "--estimated-spend-usd", stills_est,
                               "--by", "Test Producer")
                self.studio.ok("gate.py", "approve-still-inputs", sp_dw, "--by", "Test Producer",
                               "--ref", f"{ref_rel}={dw_sha}")
                return sp_dw

            def _assert_fail_closed_and_reconcile(sp_dw, tag):
                calls_before = len(recorded)
                for next_out, next_model in ((f"stills/raw/{tag}_next_nb3.jpg", gs.DEFAULT_MODEL),
                                             (f"stills/raw/{tag}_next_leg.jpg", "gemini-nano-banana-2.1")):
                    r_dry_blk = self.studio.run("generate_still.py", sp_dw, "--out", next_out,
                                                "--prompt", "Dry run blocked after lost overage", "--ref", ref_rel,
                                                "--model", next_model, "--dry-run")
                    self.assertEqual(r_dry_blk.returncode, 1)
                    self.assertIn("unverified measured spend", r_dry_blk.stderr)
                    with self.assertRaises(sl.StudioError) as cm_fc:
                        gs.generate_still(sp_dw, next_out, prompt="Blocked after lost overage", refs=[ref_rel],
                                          model=next_model, api_base=api_base, allow_loopback=True)
                    self.assertIn("unverified measured spend", str(cm_fc.exception))
                self.assertEqual(len(recorded), calls_before)
                with open(os.path.join(sp_dw, sl.SPEND_LOG_REL), encoding="utf-8") as sf:
                    open_rids = [json.loads(line)["reservation_id"] for line in sf if line.strip() and json.loads(line).get("status") == "reserved"]
                self.assertEqual(len(open_rids), 1)
                rid_dw = open_rids[0]
                r_no_ev = self.studio.run("gate.py", "reconcile-still-spend", sp_dw, "--reservation", rid_dw,
                                          "--actual-spend-usd", "3.525", "--by", "Test Producer")
                self.assertEqual(r_no_ev.returncode, 1)
                self.assertIn("billing evidence", r_no_ev.stderr)
                r_neg = self.studio.run("gate.py", "reconcile-still-spend", sp_dw, "--reservation", rid_dw,
                                        "--actual-spend-usd", "-1", "--by", "Test Producer",
                                        "--note", "Negative bill invalid")
                self.assertEqual(r_neg.returncode, 1)
                for bad_args in (
                    ["--by", "Test Producer", "--note", "Provider billing\u2028export"],
                    ["--by", "Test Producer", "--note", "Provider billing\u2029export"],
                    ["--by", "Test Producer", "--note", "Line1\nLine2"],
                    ["--by", "Test Producer", "--note", "Caf\u00e9 invoice"],
                    ["--by", "Test Producer", "--ref", "https://billing.example/inv\u20281"],
                    ["--by", "Test\u2029Producer", "--note", "Valid ASCII note"],
                ):
                    r_bad_ascii = self.studio.run(
                        "gate.py", "reconcile-still-spend", sp_dw, "--reservation", rid_dw,
                        "--actual-spend-usd", "3.525", *bad_args,
                    )
                    self.assertEqual(r_bad_ascii.returncode, 1, bad_args)
                    self.assertIn("printable ASCII", r_bad_ascii.stderr)
                self.studio.ok("gate.py", "reconcile-still-spend", sp_dw, "--reservation", rid_dw,
                               "--actual-spend-usd", "3.525", "--by", "Test Producer",
                               "--note", "Provider billing export confirms $3.525",
                               "--ref", "https://billing.example/invoices/dw-1")
                with open(os.path.join(sp_dw, sl.SPEND_LOG_REL), encoding="utf-8") as sf:
                    rec_lines = sf.read().splitlines()
                self.assertEqual(len(rec_lines), 1)
                self.assertEqual(sl.read_spend_total_micro(sp_dw), 3_525_000)
                with self.assertRaises(sl.StudioError) as cm_re_down:
                    sl.finalize_still_spend(sp_dw, rid_dw, status="released", actual_micro_usd=0)
                self.assertIn("downgrade committed", str(cm_re_down.exception))
                sl.finalize_still_spend(
                    sp_dw, rid_dw, status="committed", actual_micro_usd=2_660_000,
                    extra={"reconciled": {"tampered": True}},
                )
                self.assertEqual(sl.read_spend_total_micro(sp_dw), 3_525_000)
                with open(os.path.join(sp_dw, sl.SPEND_LOG_REL), encoding="utf-8") as sf:
                    re_checked = json.loads(sf.read().splitlines()[0])
                self.assertEqual(re_checked["actual_micro_usd"], 3_525_000)
                self.assertEqual(re_checked["reconciled"]["note"], "Provider billing export confirms $3.525")
                self.assertEqual(re_checked["reconciled"]["verified_billed_usd"], 3.525)
                r_re_dup = self.studio.run("gate.py", "reconcile-still-spend", sp_dw, "--reservation", rid_dw,
                                           "--actual-spend-usd", "3.525", "--by", "Test Producer",
                                           "--note", "Duplicate attempt")
                self.assertEqual(r_re_dup.returncode, 1)
                self.assertIn("not an unresolved", r_re_dup.stderr)
                r_dry_cap = self.studio.run("generate_still.py", sp_dw, "--out", f"stills/raw/{tag}_after_nb3.jpg",
                                            "--prompt", "NB3 exceeds cap after $3.525 reconcile", "--ref", ref_rel, "--dry-run")
                self.assertEqual(r_dry_cap.returncode, 1)
                self.assertIn("blocked by spend cap", r_dry_cap.stderr)
                self.assertIn("Record a revised estimate first (SKILL.md, Spending line)", r_dry_cap.stderr)
                r_dry_leg = self.studio.ok("generate_still.py", sp_dw, "--out", f"stills/raw/{tag}_after_leg.jpg",
                                           "--prompt", "Legacy fits after $3.525 reconcile", "--ref", ref_rel,
                                           "--model", "gemini-nano-banana-2.1", "--dry-run")
                self.assertEqual(json.loads(r_dry_leg.stdout)["cumulative_usd"], 3.525)
                mode_box["mode"] = "ok"
                r_after_leg = gs.generate_still(sp_dw, f"stills/raw/{tag}_after_leg.jpg",
                                                prompt="Legacy live after reconcile", refs=[ref_rel],
                                                model="gemini-nano-banana-2.1", api_base=api_base, allow_loopback=True)
                self.assertEqual(r_after_leg["cumulative_usd"], 3.685)
                with open(os.path.join(sp_dw, sl.SPEND_LOG_REL), encoding="utf-8") as sf:
                    rewritten_rows = [json.loads(line) for line in sf.read().splitlines() if line.strip()]
                self.assertEqual(len(rewritten_rows), 2)
                self.assertEqual(sum(sl._spend_entry_micro(r) for r in rewritten_rows), 3_685_000)
                self.assertEqual(rewritten_rows[0]["reconciled"]["note"], "Provider billing export confirms $3.525")
                self.assertEqual(rewritten_rows[0]["reconciled"]["ref"], "https://billing.example/invoices/dw-1")
                mode_box["mode"] = "over_hold"

            mode_box["mode"] = "over_hold"
            sp_loud1 = _make_double_write_project("solara-nb3-write-loud-1", "6.00", 10)
            st_exc = sl.StudioError("disk full")
            with mock.patch.object(sl, "raise_still_reservation", side_effect=st_exc), \
                 mock.patch.object(sl, "finalize_still_spend", side_effect=sl.StudioError("disk full")):
                with self.assertRaises(sl.StudioError) as cm_loud:
                    gs.generate_still(sp_loud1, "stills/raw/l1.jpg", prompt="Loud fail", refs=[ref_rel],
                                      api_base=api_base, allow_loopback=True)
            self.assertIn("failed to record measured spend overage", str(cm_loud.exception))
            self.assertIs(cm_loud.exception.__cause__, st_exc)
            _assert_fail_closed_and_reconcile(sp_loud1, "l1")

            sp_loud2 = _make_double_write_project("solara-nb3-write-loud-2", "6.00", 10)
            rt_fin = RuntimeError("boom")
            with mock.patch.object(sl, "raise_still_reservation", side_effect=sl.StudioError("disk full")), \
                 mock.patch.object(sl, "finalize_still_spend", side_effect=rt_fin):
                with self.assertRaises(RuntimeError) as cm_rt:
                    gs.generate_still(sp_loud2, "stills/raw/l2.jpg", prompt="Runtime fail", refs=[ref_rel],
                                      api_base=api_base, allow_loopback=True)
            self.assertIs(cm_rt.exception, rt_fin)
            self.assertTrue(any("failed to record measured spend overage" in n for n in getattr(cm_rt.exception, "__notes__", ())))
            _assert_fail_closed_and_reconcile(sp_loud2, "l2")

            sp_loud3 = _make_double_write_project("solara-nb3-write-loud-3", "6.00", 10)
            rt_exc = RuntimeError("boom")
            with mock.patch.object(sl, "raise_still_reservation", side_effect=rt_exc), \
                 mock.patch.object(sl, "finalize_still_spend", side_effect=sl.StudioError("disk full")):
                with self.assertRaises(RuntimeError) as cm_rt2:
                    gs.generate_still(sp_loud3, "stills/raw/l3.jpg", prompt="Reverse runtime fail", refs=[ref_rel],
                                      api_base=api_base, allow_loopback=True)
            self.assertIs(cm_rt2.exception, rt_exc)
            self.assertTrue(any("failed to record measured spend overage" in n for n in getattr(cm_rt2.exception, "__notes__", ())))
            _assert_fail_closed_and_reconcile(sp_loud3, "l3")

            sp_g3 = _make_double_write_project("solara-nb3-gate3-unresolved", "2.66", 6)
            with mock.patch.object(sl, "raise_still_reservation", side_effect=sl.StudioError("disk full")), \
                 mock.patch.object(sl, "finalize_still_spend", side_effect=sl.StudioError("disk full")):
                with self.assertRaises(sl.StudioError):
                    gs.generate_still(sp_g3, "stills/raw/g3.jpg", prompt="Gate 3 lost overage", refs=[ref_rel],
                                      api_base=api_base, allow_loopback=True)
            self.assertEqual(self.preflight(sp_g3, ANIMATIC, "--animatic-mode")[0].returncode, 0)
            self.show_animatic(sp_g3)
            self.studio.ok("gate.py", "approve-animatic", sp_g3, "--animatic", ANIMATIC,
                           "--sha256", sl.sha256_file(os.path.join(sp_g3, ANIMATIC)), "--by", "Test Lead")
            r_g3_blk = self.studio.run("gate.py", "start-production", sp_g3, "--estimated-spend-usd", "3.34",
                                       "--by", "Test Producer")
            self.assertEqual(r_g3_blk.returncode, 1)
            self.assertIn("unverified measured spend", r_g3_blk.stderr)
            self.assertEqual(read_json(os.path.join(sp_g3, "manifest.json"))["state"], "animatic_approved")
            with open(os.path.join(sp_g3, sl.SPEND_LOG_REL), encoding="utf-8") as sf:
                g3_rid = json.loads(sf.readline())["reservation_id"]
            self.studio.ok("gate.py", "reconcile-still-spend", sp_g3, "--reservation", g3_rid,
                           "--actual-spend-usd", "3.525", "--by", "Test Producer",
                           "--note", "Provider billing export confirms $3.525")
            r_g3_over = self.studio.run("gate.py", "start-production", sp_g3, "--estimated-spend-usd", "3.34",
                                        "--by", "Test Producer")
            self.assertEqual(r_g3_over.returncode, 1)
            self.assertIn("exceeds", r_g3_over.stderr)
            self.studio.ok("gate.py", "start-production", sp_g3, "--estimated-spend-usd", "2.47",
                           "--by", "Test Producer")
            self.assertEqual(read_json(os.path.join(sp_g3, "manifest.json"))["state"], "production")

            sp_re = _make_double_write_project("solara-nb3-reopen-prod", "6.00", 15)
            self.assertEqual(self.preflight(sp_re, ANIMATIC, "--animatic-mode")[0].returncode, 0)
            self.show_animatic(sp_re)
            self.studio.ok("gate.py", "approve-animatic", sp_re, "--animatic", ANIMATIC,
                           "--sha256", sl.sha256_file(os.path.join(sp_re, ANIMATIC)), "--by", "Test Lead")
            self.studio.ok("gate.py", "start-production", sp_re, "--estimated-spend-usd", "8.00",
                           "--by", "Test Producer")
            mode_box["mode"] = "over_hold"
            with mock.patch.object(sl, "raise_still_reservation", side_effect=sl.StudioError("disk full")), \
                 mock.patch.object(sl, "finalize_still_spend", side_effect=sl.StudioError("disk full")):
                with self.assertRaises(sl.StudioError):
                    gs.generate_still(sp_re, "stills/raw/re1.jpg", prompt="Post-Gate-3 unresolved", refs=[ref_rel],
                                      api_base=api_base, allow_loopback=True)
            os.makedirs(os.path.join(sp_re, "out"), exist_ok=True)
            shutil.copy2(self.candidate(self.base), os.path.join(sp_re, CAND))
            self.assertEqual(self.preflight(sp_re, CAND)[0].returncode, 0)
            re_sha = sl.sha256_file(os.path.join(sp_re, CAND))
            write_json(os.path.join(sp_re, "reviews", "review-r1.json"), review_doc(1, "KILL", CAND, re_sha, [
                {"trigger": "script_hook_failure", "at_s": 0.5, "evidence": "hook missed"}], project=sp_re))
            with open(os.path.join(sp_re, "reviews", "review-r1.md"), "w", encoding="utf-8") as f:
                f.write("KILL\n")
            self.studio.ok("gate.py", "record-critic", sp_re, "--verdict", "kill", "--video", CAND,
                           "--review", "reviews/review-r1.json", "--by", "agy-critic")
            r_re_blk = self.studio.run("gate.py", "reopen", sp_re, "--to", "production", "--by", "Test Lead")
            self.assertEqual(r_re_blk.returncode, 1)
            self.assertIn("unverified measured spend", r_re_blk.stderr)
            self.assertEqual(read_json(os.path.join(sp_re, "manifest.json"))["state"], "critic_kill")
            with open(os.path.join(sp_re, sl.SPEND_LOG_REL), encoding="utf-8") as sf:
                re_rid = json.loads(sf.readline())["reservation_id"]
            self.studio.ok("gate.py", "reconcile-still-spend", sp_re, "--reservation", re_rid,
                           "--actual-spend-usd", "7.50", "--by", "Test Producer",
                           "--note", "Provider billing confirms $7.50 overage")
            r_re_cap = self.studio.run("gate.py", "reopen", sp_re, "--to", "production", "--by", "Test Lead")
            self.assertEqual(r_re_cap.returncode, 1)
            self.assertIn("exceeds", r_re_cap.stderr)
            self.assertEqual(read_json(os.path.join(sp_re, "manifest.json"))["state"], "critic_kill")
            self.studio.ok("gate.py", "reopen", sp_re, "--to", "animatic_approved", "--by", "Test Lead")
            self.studio.ok("gate.py", "start-production", sp_re, "--estimated-spend-usd", "7.50",
                           "--by", "Test Producer")
            self.assertEqual(read_json(os.path.join(sp_re, "manifest.json"))["state"], "production")

            def _spawn_nb3_worker(proj_dir, out_rel, prompt_text, *, env=None, media_timeout=None):
                code = (
                    "import sys; sys.path.insert(0, sys.argv[1]); import generate_still as gs, studio_lib as sl\n"
                    "if sys.argv[7]:\n"
                    "    gs.MEDIA_TIMEOUT_S = float(sys.argv[7])\n"
                    "try:\n"
                    "    gs.generate_still(sys.argv[2], sys.argv[3], prompt=sys.argv[4], refs=[sys.argv[5]], "
                    "api_base=sys.argv[6], allow_loopback=True)\n"
                    "except sl.StudioError as e:\n"
                    "    print(f'ERROR: {e}', file=sys.stderr); sys.exit(1)\n"
                )
                return subprocess.Popen(
                    [sys.executable, "-c", code, HERE, proj_dir, out_rel, prompt_text, ref_rel, api_base,
                     "" if media_timeout is None else str(media_timeout)],
                    env=(self.studio.env if env is None else env),
                    stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                )

            def _wait_flock_blocked(proc, proj_ino):
                if os.path.exists("/proc/locks"):
                    deadline = time.monotonic() + 5.0
                    while time.monotonic() < deadline:
                        if proc.poll() is not None:
                            out, err = proc.communicate()
                            self.fail(f"process exited early ({proc.returncode}) before flock wait: {out}\n{err}")
                        with open("/proc/locks") as lf:
                            for line in lf:
                                if "-> FLOCK" in line and f" {proc.pid} " in line and f":{proj_ino} " in line:
                                    return
                        time.sleep(0.01)
                    self.fail(f"process {proc.pid} did not enter kernel flock wait on inode {proj_ino}")
                time.sleep(0.15)
                self.assertIsNone(proc.poll())

            sp_lock = _make_double_write_project("solara-nb3-project-lock-live", "6.00", 10)
            lock_ino = os.lstat(sp_lock).st_ino
            pause_entered.clear()
            pause_release.clear()
            mode_box["mode"] = "pause_over_hold"
            calls_before_lock = len(recorded)
            w1 = _spawn_nb3_worker(sp_lock, "stills/raw/live1.jpg", "Live worker holding project_lock")
            w_rec = None
            w2 = None
            try:
                self.assertTrue(pause_entered.wait(timeout=10), "NB3 worker did not reach paused HTTP POST")
                with open(os.path.join(sp_lock, sl.SPEND_LOG_REL), encoding="utf-8") as sf:
                    live_rows = [json.loads(line) for line in sf.read().splitlines() if line.strip()]
                self.assertEqual(len(live_rows), 1)
                self.assertEqual(live_rows[0]["status"], "reserved")
                live_rid = live_rows[0]["reservation_id"]
                w_rec = subprocess.Popen(
                    [sys.executable, os.path.join(HERE, "gate.py"), "reconcile-still-spend", sp_lock,
                     "--reservation", live_rid, "--actual-spend-usd", "0.12",
                     "--by", "Test Producer", "--note", "Premature cross-process reconcile"],
                    env=self.studio.env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                )
                w2 = _spawn_nb3_worker(sp_lock, "stills/raw/live2.jpg", "Second process paid call")
                _wait_flock_blocked(w_rec, lock_ino)
                _wait_flock_blocked(w2, lock_ino)
                self.assertEqual(len(recorded), calls_before_lock + 1)
                with open(os.path.join(sp_lock, sl.SPEND_LOG_REL), encoding="utf-8") as sf:
                    still_live = [json.loads(line) for line in sf.read().splitlines() if line.strip()]
                self.assertEqual(len(still_live), 1)
                self.assertEqual(still_live[0]["status"], "reserved")
                pause_release.set()
                w1_out, w1_err = w1.communicate(timeout=15)
                self.assertEqual(w1.returncode, 0, f"{w1_out}\n{w1_err}")
                rec_out, rec_err = w_rec.communicate(timeout=15)
                self.assertEqual(w_rec.returncode, 1, f"{rec_out}\n{rec_err}")
                self.assertIn("not an unresolved", rec_err)
                w2_out, w2_err = w2.communicate(timeout=15)
                self.assertEqual(w2.returncode, 1, f"{w2_out}\n{w2_err}")
                self.assertIn("blocked by spend cap", w2_err)
                self.assertEqual(len(recorded), calls_before_lock + 1)
                self.assertEqual(sl.read_spend_total_micro(sp_lock), 3_525_000)
            finally:
                pause_release.set()
                for proc in (w1, w_rec, w2):
                    if proc is not None and proc.poll() is None:
                        proc.kill()
                        proc.wait(timeout=5)

            sp_kill = _make_double_write_project("solara-nb3-project-lock-kill", "6.00", 10)
            pause_entered.clear()
            pause_release.clear()
            mode_box["mode"] = "pause_over_hold"
            calls_before_kill = len(recorded)
            wk = _spawn_nb3_worker(sp_kill, "stills/raw/kill1.jpg", "Killed mid-HTTP worker")
            try:
                self.assertTrue(pause_entered.wait(timeout=10), "Killed worker did not reach paused HTTP POST")
                wk.kill()
                wk.wait(timeout=5)
            finally:
                pause_release.set()
                if wk.poll() is None:
                    wk.kill()
                    wk.wait(timeout=5)
            self.assertEqual(len(recorded), calls_before_kill + 1)
            with open(os.path.join(sp_kill, sl.SPEND_LOG_REL), encoding="utf-8") as sf:
                kill_rows = [json.loads(line) for line in sf.read().splitlines() if line.strip()]
            self.assertEqual(len(kill_rows), 1)
            self.assertEqual(kill_rows[0]["status"], "reserved")
            kill_rid = kill_rows[0]["reservation_id"]
            mode_box["mode"] = "ok"
            with self.assertRaises(sl.StudioError) as cm_kill_blk:
                gs.generate_still(sp_kill, "stills/raw/kill2.jpg", prompt="Blocked after SIGKILL",
                                  refs=[ref_rel], api_base=api_base, allow_loopback=True)
            self.assertIn("unverified measured spend", str(cm_kill_blk.exception))
            self.assertEqual(len(recorded), calls_before_kill + 1)
            self.studio.ok("gate.py", "reconcile-still-spend", sp_kill, "--reservation", kill_rid,
                           "--actual-spend-usd", "3.525", "--by", "Test Producer",
                           "--note", "Verified $3.525 after SIGKILL")
            self.assertEqual(sl.read_spend_total_micro(sp_kill), 3_525_000)
            with self.assertRaises(sl.StudioError) as cm_kill_cap:
                gs.generate_still(sp_kill, "stills/raw/kill3_nb3.jpg", prompt="Exceeds remaining cap",
                                  refs=[ref_rel], api_base=api_base, allow_loopback=True)
            self.assertIn("blocked by spend cap", str(cm_kill_cap.exception))
            self.assertEqual(len(recorded), calls_before_kill + 1)
            r_kill_leg = gs.generate_still(sp_kill, "stills/raw/kill4_leg.jpg", prompt="Within remaining cap",
                                           refs=[ref_rel], model="gemini-nano-banana-2.1",
                                           api_base=api_base, allow_loopback=True)
            self.assertEqual(r_kill_leg["cumulative_usd"], 3.685)

            sp_sep = _make_double_write_project("solara-nb3-line-sep-path", "6.00", 10)
            u2028_prompt_rel = "stills/p\u20281.txt"
            with open(os.path.join(sp_sep, u2028_prompt_rel), "w", encoding="utf-8") as pf:
                pf.write("Existing base-approved prompt with U+2028 in filename")
            u2028_prompt_sha = sl.sha256_file(os.path.join(sp_sep, u2028_prompt_rel))
            u2028_ref_rel = "refs/ref\u2028front.png"
            ffmpeg("-f", "lavfi", "-i", "color=c=0x558844:s=160x200", "-frames:v", "1", os.path.join(sp_sep, u2028_ref_rel))
            u2028_ref_sha = sl.sha256_file(os.path.join(sp_sep, u2028_ref_rel))
            sep_ref_sha = sl.sha256_file(os.path.join(sp_sep, ref_rel))
            self.studio.ok("gate.py", "approve-still-inputs", sp_sep, "--by", "Test Producer",
                           "--ref", f"{ref_rel}={sep_ref_sha}",
                           "--ref", f"{u2028_ref_rel}={u2028_ref_sha}",
                           "--prompt-file", f"{u2028_prompt_rel}={u2028_prompt_sha}")
            self.studio.ok("gate.py", "status", sp_sep)
            calls_before_sep = len(recorded)
            with self.assertRaises(sl.StudioError) as cm_sep:
                gs.generate_still(sp_sep, "stills/raw/bad\u2028name.jpg", prompt="Embedded U+2028 out path",
                                  refs=[ref_rel], api_base=api_base, allow_loopback=True)
            self.assertIn("line separator", str(cm_sep.exception))
            with self.assertRaises(sl.StudioError) as cm_sep_ref:
                gs.generate_still(sp_sep, "stills/raw/safe.jpg", prompt="Embedded U+2028 ref path",
                                  refs=[u2028_ref_rel], api_base=api_base, allow_loopback=True)
            self.assertIn("line separator", str(cm_sep_ref.exception))
            with self.assertRaises(sl.StudioError) as cm_sep_res:
                sl.reserve_still_spend(
                    sp_sep, cost_micro_usd=2_660_000, model=gs.DEFAULT_MODEL, out_rel="stills/raw/bad\u2028name.jpg",
                    aspect_ratio="4:5", image_size="4K", ref_digests=[(ref_rel, sep_ref_sha)],
                )
            self.assertIn("line separator", str(cm_sep_res.exception))
            self.assertEqual(len(recorded), calls_before_sep)

            sp_stall = _make_double_write_project("solara-nb3-media-timeout", "10.00", 15)
            stall_ino = os.lstat(sp_stall).st_ino
            real_ffprobe = shutil.which("ffprobe")
            self.assertIsNotNone(real_ffprobe)
            stub_dir = tempfile.mkdtemp(prefix="studio-ffprobe-stall-", dir=self.tmp)
            stall_pid_file = os.path.join(stub_dir, "stall.pid")
            stub_ffprobe = os.path.join(stub_dir, "ffprobe")
            with open(stub_ffprobe, "w", encoding="utf-8") as sf:
                sf.write(
                    "#!/bin/sh\n"
                    'case "$*" in\n'
                    f'  *generated.*) echo $$ > {shlex.quote(stall_pid_file + ".tmp")} && '
                    f'mv {shlex.quote(stall_pid_file + ".tmp")} {shlex.quote(stall_pid_file)} && exec sleep 30 ;;\n'
                    "esac\n"
                    f'exec {shlex.quote(real_ffprobe)} "$@"\n'
                )
            os.chmod(stub_ffprobe, 0o755)
            stall_env = dict(self.studio.env)
            stall_env["PATH"] = f"{stub_dir}:{stall_env['PATH']}"
            pause_entered.clear()
            pause_release.clear()
            mode_box["mode"] = "pause_over_hold"
            calls_before_stall = len(recorded)
            ws1 = _spawn_nb3_worker(
                sp_stall, "stills/raw/stall1.jpg", "Stalled post-response ffprobe",
                env=stall_env, media_timeout=0.35,
            )
            ws2 = None
            stall_pid = None
            try:
                self.assertTrue(pause_entered.wait(timeout=10), "media-stall worker did not reach paused HTTP POST")
                ws2 = _spawn_nb3_worker(sp_stall, "stills/raw/stall2.jpg", "Waiting worker after media stall")
                _wait_flock_blocked(ws2, stall_ino)
                t_stall0 = time.monotonic()
                pause_release.set()
                ws1_out, ws1_err = ws1.communicate(timeout=5)
                self.assertLess(time.monotonic() - t_stall0, 3.0)
                self.assertEqual(ws1.returncode, 1, f"{ws1_out}\n{ws1_err}")
                self.assertIn("timed out", ws1_err)
                self.assertTrue(os.path.exists(stall_pid_file), "ffprobe stall stub did not start")
                with open(stall_pid_file, encoding="utf-8") as pf:
                    stall_pid = int(pf.read().strip())
                with self.assertRaises(ProcessLookupError):
                    os.kill(stall_pid, 0)
                with open(os.path.join(sp_stall, sl.SPEND_LOG_REL), encoding="utf-8") as sf:
                    stall_rows = [json.loads(line) for line in sf.read().splitlines() if line.strip()]
                self.assertEqual(len(stall_rows), 1)
                self.assertEqual(stall_rows[0]["status"], "ambiguous")
                self.assertEqual(stall_rows[0]["actual_micro_usd"], 3_525_000)
                self.assertEqual(sl.read_spend_total_micro(sp_stall), 3_525_000)
                ws2_out, ws2_err = ws2.communicate(timeout=5)
                self.assertEqual(ws2.returncode, 1, f"{ws2_out}\n{ws2_err}")
                self.assertIn("unverified measured spend", ws2_err)
                self.assertEqual(len(recorded), calls_before_stall + 1)
            finally:
                pause_release.set()
                for proc in (ws1, ws2):
                    if proc is not None and proc.poll() is None:
                        proc.kill()
                        proc.wait(timeout=5)
                if stall_pid is not None:
                    try:
                        os.kill(stall_pid, 9)
                    except ProcessLookupError:
                        pass
                shutil.rmtree(stub_dir, ignore_errors=True)

            sp_dns = _make_double_write_project("solara-nb3-dns-timeout", "10.00", 15)
            dns_ino = os.lstat(sp_dns).st_ino
            dns_dir = tempfile.mkdtemp(prefix="studio-dns-stall-", dir=self.tmp)
            dns_locked_file = os.path.join(dns_dir, "in_lock")
            dns_go_file = os.path.join(dns_dir, "go")
            dns_code = (
                "import os, socket, sys, threading, time; sys.path.insert(0, sys.argv[1])\n"
                "import generate_still as gs, studio_lib as sl\n"
                "gs.REQUEST_TIMEOUT_S = 0.35\n"
                "real_http = sl.http_request_bytes\n"
                "def _gated_http(*a, **kw):\n"
                "    open(sys.argv[7], 'w').close()\n"
                "    dl = time.monotonic() + 10.0\n"
                "    while not os.path.exists(sys.argv[8]) and time.monotonic() < dl:\n"
                "        time.sleep(0.01)\n"
                "    return real_http(*a, **kw)\n"
                "sl.http_request_bytes = _gated_http\n"
                "socket.getaddrinfo = lambda *a, **kw: threading.Event().wait(30)\n"
                "try:\n"
                "    gs.generate_still(sys.argv[2], sys.argv[3], prompt=sys.argv[4], refs=[sys.argv[5]], "
                "api_base=sys.argv[6], allow_loopback=True)\n"
                "except sl.StudioError as e:\n"
                "    print(f'ERROR: {e}', file=sys.stderr); sys.exit(1)\n"
            )
            calls_before_dns = len(recorded)
            wd1 = subprocess.Popen(
                [sys.executable, "-c", dns_code, HERE, sp_dns, "stills/raw/dns1.jpg", "Stalled getaddrinfo",
                 ref_rel, api_base, dns_locked_file, dns_go_file],
                env=self.studio.env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            )
            wd2 = None
            try:
                wait_dl = time.monotonic() + 5.0
                while time.monotonic() < wait_dl and not os.path.exists(dns_locked_file):
                    if wd1.poll() is not None:
                        out, err = wd1.communicate()
                        self.fail(f"dns-stall worker exited early ({wd1.returncode}): {out}\n{err}")
                    time.sleep(0.01)
                self.assertTrue(os.path.exists(dns_locked_file), "dns-stall worker did not enter locked HTTP stage")
                wd2 = _spawn_nb3_worker(sp_dns, "stills/raw/dns2.jpg", "Waiting worker after stalled DNS")
                _wait_flock_blocked(wd2, dns_ino)
                t_dns0 = time.monotonic()
                open(dns_go_file, "w").close()
                wd1_out, wd1_err = wd1.communicate(timeout=5)
                self.assertLess(time.monotonic() - t_dns0, 2.5)
                self.assertEqual(wd1.returncode, 1, f"{wd1_out}\n{wd1_err}")
                self.assertIn("TimeoutError", wd1_err)
                with open(os.path.join(sp_dns, sl.SPEND_LOG_REL), encoding="utf-8") as sf:
                    dns_rows = [json.loads(line) for line in sf.read().splitlines() if line.strip()]
                self.assertEqual(len(dns_rows), 1)
                self.assertEqual(dns_rows[0]["status"], "ambiguous")
                self.assertEqual(dns_rows[0]["actual_micro_usd"], 2_660_000)
                self.assertEqual(sl.read_spend_total_micro(sp_dns), 2_660_000)
                wd2_out, wd2_err = wd2.communicate(timeout=5)
                self.assertEqual(wd2.returncode, 1, f"{wd2_out}\n{wd2_err}")
                self.assertIn("unverified measured spend", wd2_err)
                self.assertEqual(len(recorded), calls_before_dns)
            finally:
                for proc in (wd1, wd2):
                    if proc is not None and proc.poll() is None:
                        proc.kill()
                        proc.wait(timeout=5)
                shutil.rmtree(dns_dir, ignore_errors=True)

            sp_edge = self.script_approved_project("solara-nb3-usage-edges")
            edit_json(os.path.join(sp_edge, "manifest.json"), lambda m: m.update(budget_usd_cap=20))
            ffmpeg("-f", "lavfi", "-i", "color=c=0x2266aa:s=160x200", "-frames:v", "1", os.path.join(sp_edge, ref_rel))
            edge_sha = sl.sha256_file(os.path.join(sp_edge, ref_rel))
            self.studio.ok("gate.py", "approve-stills-spend", sp_edge, "--estimated-spend-usd", "15.00",
                           "--by", "Test Producer")
            self.studio.ok("gate.py", "approve-still-inputs", sp_edge, "--by", "Test Producer",
                           "--ref", f"{ref_rel}={edge_sha}")
            mode_box["mode"] = "under_hold"
            r_under = gs.generate_still(sp_edge, "stills/raw/e1.jpg", prompt="Under hold", refs=[ref_rel],
                                        api_base=api_base, allow_loopback=True)
            self.assertEqual(r_under["spend_usd"], 2.66)
            mode_box["mode"] = "under_hold"
            with mock.patch.object(gs, "_transcode_image", side_effect=sl.StudioError("transcode fail")):
                with self.assertRaises(sl.StudioError):
                    gs.generate_still(sp_edge, "stills/raw/e1_fail.jpg", prompt="Transcode fail preserves evidence",
                                      refs=[ref_rel], api_base=api_base, allow_loopback=True)
            with open(os.path.join(sp_edge, sl.SPEND_LOG_REL), encoding="utf-8") as sf:
                ev_rows = [json.loads(line) for line in sf if line.strip()]
            self.assertEqual(ev_rows[-1]["status"], "ambiguous")
            self.assertEqual(ev_rows[-1]["response_id"], "mock-gemini-resp-1")
            self.assertEqual(ev_rows[-1]["measured_micro_usd"], 117_900)
            self.studio.ok("gate.py", "reconcile-still-spend", sp_edge, "--reservation", ev_rows[-1]["reservation_id"],
                           "--actual-spend-usd", "0.1179", "--by", "Test Producer",
                           "--note", "Matched mock-gemini-resp-1 $0.1179")
            with open(os.path.join(sp_edge, sl.SPEND_LOG_REL), encoding="utf-8") as sf:
                ev_after = [json.loads(line) for line in sf.read().splitlines() if line.strip()]
            self.assertEqual(ev_after[-1]["status"], "committed")
            self.assertEqual(ev_after[-1]["reconciled"]["verified_billed_usd"], 0.1179)
            self.assertEqual(ev_after[-1]["actual_micro_usd"], 2_660_000)
            mode_box["mode"] = "overflow_usage"
            r_ovf = gs.generate_still(sp_edge, "stills/raw/e4.jpg", prompt="Overflow count", refs=[ref_rel],
                                      api_base=api_base, allow_loopback=True)
            self.assertEqual(r_ovf["spend_usd"], 3.0)
            self.assertFalse(r_ovf["usage_measured"])
            self.assertTrue(r_ovf["reservation_id"].startswith("res-"))
            calls_after_ovf = len(recorded)
            with self.assertRaises(sl.StudioError) as cm_ovf_block:
                gs.generate_still(sp_edge, "stills/raw/e5.jpg", prompt="Blocked after overflow", refs=[ref_rel],
                                  api_base=api_base, allow_loopback=True)
            self.assertIn("unverified measured spend", str(cm_ovf_block.exception))
            self.assertEqual(len(recorded), calls_after_ovf)
            self.studio.ok("gate.py", "reconcile-still-spend", sp_edge, "--reservation", r_ovf["reservation_id"],
                           "--actual-spend-usd", "3.00", "--by", "Test Producer",
                           "--note", "Verified $3.00 after 5000-digit parser sentinel")
            self.assertEqual(sl.read_spend_total_micro(sp_edge), 8_320_000)
            out_buf = io.StringIO()
            err_buf = io.StringIO()
            with mock.patch.object(sys, "argv", ["generate_still.py", sp_edge, "--out", "stills/raw/e5_cli.jpg",
                                                 "--prompt", "CLI unresolved warning", "--ref", ref_rel]), \
                 mock.patch.object(gs, "generate_still", return_value=r_ovf), \
                 contextlib.redirect_stdout(out_buf), contextlib.redirect_stderr(err_buf):
                gs.main()
            self.assertIn(f"RESERVATION_ID {r_ovf['reservation_id']}", out_buf.getvalue())
            self.assertIn("USAGE_STATUS unresolved", out_buf.getvalue())
            self.assertIn(f"WARNING: unresolved billing for reservation {r_ovf['reservation_id']}", err_buf.getvalue())

            sp_no_img = self.script_approved_project("solara-nb3-over-no-img")
            edit_json(os.path.join(sp_no_img, "manifest.json"), lambda m: m.update(budget_usd_cap=10))
            ffmpeg("-f", "lavfi", "-i", "color=c=0x2266aa:s=160x200", "-frames:v", "1", os.path.join(sp_no_img, ref_rel))
            no_img_sha = sl.sha256_file(os.path.join(sp_no_img, ref_rel))
            self.studio.ok("gate.py", "approve-stills-spend", sp_no_img, "--estimated-spend-usd", "9.00",
                           "--by", "Test Producer")
            self.studio.ok("gate.py", "approve-still-inputs", sp_no_img, "--by", "Test Producer",
                           "--ref", f"{ref_rel}={no_img_sha}")
            mode_box["mode"] = "over_hold_no_image"
            with self.assertRaises(sl.StudioError):
                gs.generate_still(sp_no_img, "stills/raw/e3.jpg", prompt="No image", refs=[ref_rel],
                                  api_base=api_base, allow_loopback=True)
            self.assertEqual(sl.read_spend_total_micro(sp_no_img), 3_150_000)
            calls_after_no_img = len(recorded)
            mode_box["mode"] = "ok"
            with self.assertRaises(sl.StudioError) as cm_no_img_block:
                gs.generate_still(sp_no_img, "stills/raw/e3_next.jpg", prompt="Blocked after ambiguous", refs=[ref_rel],
                                  api_base=api_base, allow_loopback=True)
            self.assertIn("unverified measured spend", str(cm_no_img_block.exception))
            self.assertEqual(len(recorded), calls_after_no_img)

            sp_mal = self.script_approved_project("solara-nb3-malformed-over")
            edit_json(os.path.join(sp_mal, "manifest.json"), lambda m: m.update(budget_usd_cap=10))
            ffmpeg("-f", "lavfi", "-i", "color=c=0x226688:s=160x200", "-frames:v", "1", os.path.join(sp_mal, ref_rel))
            mal_sha = sl.sha256_file(os.path.join(sp_mal, ref_rel))
            self.studio.ok("gate.py", "approve-stills-spend", sp_mal, "--estimated-spend-usd", "9.00",
                           "--by", "Test Producer")
            self.studio.ok("gate.py", "approve-still-inputs", sp_mal, "--by", "Test Producer",
                           "--ref", f"{ref_rel}={mal_sha}")
            mode_box["mode"] = "malformed_and_over"
            r_mal = gs.generate_still(sp_mal, "stills/raw/m1.jpg", prompt="Malformed prompt count", refs=[ref_rel],
                                      api_base=api_base, allow_loopback=True)
            self.assertEqual(r_mal["spend_usd"], 3.3)
            calls_after_mal = len(recorded)
            mode_box["mode"] = "ok"
            with self.assertRaises(sl.StudioError) as cm_mal_block:
                gs.generate_still(sp_mal, "stills/raw/m2.jpg", prompt="Blocked after malformed usage", refs=[ref_rel],
                                  api_base=api_base, allow_loopback=True)
            self.assertIn("unverified measured spend", str(cm_mal_block.exception))
            self.assertEqual(len(recorded), calls_after_mal)
            with open(os.path.join(sp_mal, sl.SPEND_LOG_REL), encoding="utf-8") as sf:
                mal_rid = json.loads(sf.readline())["reservation_id"]
            self.studio.ok("gate.py", "reconcile-still-spend", sp_mal, "--reservation", mal_rid,
                           "--actual-spend-usd", "2.66", "--by", "Test Producer",
                           "--note", "Invoice verified $2.66 below $3.30 recorded",
                           "--ref", "https://billing.example/invoices/mal-1")
            with open(os.path.join(sp_mal, sl.SPEND_LOG_REL), encoding="utf-8") as sf:
                mal_row = json.loads(sf.readline())
            self.assertEqual(mal_row["reconciled"]["verified_billed_usd"], 2.66)
            self.assertEqual(mal_row["actual_micro_usd"], 3_300_000)
            self.assertEqual(sl.read_spend_total_micro(sp_mal), 3_300_000)
            r_mal_next = gs.generate_still(sp_mal, "stills/raw/m2.jpg", prompt="Allowed after reconcile", refs=[ref_rel],
                                           api_base=api_base, allow_loopback=True)
            self.assertEqual(r_mal_next["cumulative_usd"], 5.96)
            sp_img_fail = self.script_approved_project("solara-nb3-img-zero-over")
            edit_json(os.path.join(sp_img_fail, "manifest.json"), lambda m: m.update(budget_usd_cap=10))
            ffmpeg("-f", "lavfi", "-i", "color=c=0x884422:s=160x200", "-frames:v", "1", os.path.join(sp_img_fail, ref_rel))
            img_fail_sha = sl.sha256_file(os.path.join(sp_img_fail, ref_rel))
            self.studio.ok("gate.py", "approve-stills-spend", sp_img_fail, "--estimated-spend-usd", "6.00",
                           "--by", "Test Producer")
            self.studio.ok("gate.py", "approve-still-inputs", sp_img_fail, "--by", "Test Producer",
                           "--ref", f"{ref_rel}={img_fail_sha}")
            mode_box["mode"] = "image_zero_img_tok_over"
            with mock.patch.object(sl, "raise_still_reservation", side_effect=sl.StudioError("transient write fail")):
                with self.assertRaises(sl.StudioError):
                    gs.generate_still(sp_img_fail, "stills/raw/z1.jpg", prompt="Zero image tokens overage fail",
                                      refs=[ref_rel], api_base=api_base, allow_loopback=True)
            calls_after_img_fail = len(recorded)
            mode_box["mode"] = "ok"
            with self.assertRaises(sl.StudioError) as cm_img_fail_block:
                gs.generate_still(sp_img_fail, "stills/raw/z2.jpg", prompt="Blocked after zero image token ambiguous",
                                  refs=[ref_rel], api_base=api_base, allow_loopback=True)
            self.assertIn("unverified measured spend", str(cm_img_fail_block.exception))
            self.assertEqual(len(recorded), calls_after_img_fail)
            self.assertEqual(
                gs.nb3_measure_usage({"usageMetadata": {"candidatesTokensDetails": [{"modality": "IMAGE", "tokenCount": 10**400}]}}),
                (0, False),
            )
            self.assertEqual(
                gs.nb3_measure_usage({
                    "usageMetadata": {
                        "promptTokenCount": 100,
                        "candidatesTokenCount": 100,
                        "candidatesTokensDetails": [{"modality": "AUDIO", "tokenCount": 100}],
                        "totalTokenCount": 200,
                    }
                })[1],
                False,
            )
            self.assertEqual(
                gs.nb3_measure_usage({
                    "usageMetadata": {
                        "promptTokenCount": 100,
                        "candidatesTokenCount": 50,
                        "candidatesTokensDetails": [{"modality": "IMAGE", "tokenCount": 100}],
                        "totalTokenCount": 200,
                    }
                })[1],
                False,
            )
            self.assertEqual(
                gs.nb3_measure_usage({
                    "usageMetadata": {
                        "promptTokenCount": 500,
                        "thoughtsTokenCount": 500,
                        "candidatesTokensDetails": [{"modality": "IMAGE", "tokenCount": 3_780}],
                        "totalTokenCount": 4_780,
                    }
                }),
                (117_900, True),
            )
            self.assertEqual(
                gs.nb3_measure_usage({
                    "usageMetadata": {
                        "promptTokenCount": 500,
                        "thoughtsTokenCount": 500,
                        "candidatesTokensDetails": [{"modality": "TEXT", "tokenCount": 50}],
                        "totalTokenCount": 1_050,
                    }
                })[1],
                False,
            )
            self.assertEqual(
                gs.nb3_measure_usage({
                    "usageMetadata": {
                        "promptTokenCount": 500,
                        "candidatesTokenCount": 50,
                        "candidatesTokensDetails": [{"modality": "TEXT", "tokenCount": 50}],
                        "totalTokenCount": 4_830,
                    }
                })[1],
                False,
            )
            self.assertEqual(
                gs.nb3_measure_usage({
                    "usageMetadata": {
                        "promptTokenCount": 500,
                        "thoughtsTokenCount": 500,
                        "totalTokenCount": 1_001,
                    }
                })[1],
                False,
            )
            self.assertEqual(
                gs.nb3_measure_usage({
                    "usageMetadata": {
                        "promptTokenCount": 500,
                        "thoughtsTokenCount": 500,
                        "candidatesTokensDetails": [{"modality": "IMAGE", "tokenCount": 0}],
                        "totalTokenCount": 10_000,
                    }
                })[1],
                False,
            )
            self.assertEqual(
                gs.nb3_measure_usage({
                    "usageMetadata": {
                        "promptTokenCount": 500,
                        "totalTokenCount": 1_620,
                    }
                }, image_size="1K")[1],
                True,
            )
            self.assertEqual(
                gs.nb3_measure_usage({
                    "usageMetadata": {
                        "promptTokenCount": 500,
                        "totalTokenCount": 1_619,
                    }
                }, image_size="1K")[1],
                False,
            )
            self.assertEqual(
                gs.nb3_measure_usage({
                    "usageMetadata": {
                        "promptTokenCount": 500,
                        "totalTokenCount": 2_180,
                    }
                }, image_size="2K")[1],
                True,
            )
            mode_box["mode"] = "ok"

            vp = self.script_approved_project("solara-prod-ledger-exposure")
            edit_json(os.path.join(vp, "manifest.json"), lambda m: m.update(budget_usd_cap=10))
            ffmpeg("-f", "lavfi", "-i", "color=c=0x1188cc:s=160x200", "-frames:v", "1", os.path.join(vp, ref_rel))
            vp_ref_sha = sl.sha256_file(os.path.join(vp, ref_rel))
            self.studio.ok("gate.py", "approve-stills-spend", vp, "--estimated-spend-usd", "0.50", "--by", "Test Producer")
            self.studio.ok("gate.py", "approve-still-inputs", vp, "--by", "Test Producer", "--ref", f"{ref_rel}={vp_ref_sha}")
            rid, _, _ = sl.reserve_still_spend(
                vp, cost_micro_usd=480_000, model="gemini-nano-banana-2.1", out_rel="stills/raw/hold.jpg",
                aspect_ratio="4:5", image_size="4K", ref_digests=[(ref_rel, vp_ref_sha)],
            )
            for bad_out in ("stills/raw/hold.jpg", "stills/raw/hold.jpg/nested.jpg"):
                with self.assertRaises(sl.StudioError) as cm_inflight:
                    sl.reserve_still_spend(
                        vp, cost_micro_usd=160_000, model="gemini-nano-banana-2.1", out_rel=bad_out,
                        aspect_ratio="4:5", image_size="4K", allow_overwrite=True,
                        ref_digests=[(ref_rel, vp_ref_sha)],
                    )
                self.assertIn("in-flight reserved generation", str(cm_inflight.exception))
            for opt_args in (
                ["--target", ref_rel, "--ref", ref_rel, "--out", "stills/raw/hold.jpg"],
                ["--target", ref_rel, "--ref", ref_rel, "--out", "stills/raw/hold.jpg/sub.jpg"],
                ["--target", ref_rel, "--preflight-only", "--stats-out", "stills/raw/hold.jpg/stats.json"],
            ):
                r_opt_hold = self.studio.run("optical_lock.py", vp, *opt_args)
                self.assertEqual(r_opt_hold.returncode, 1, opt_args)
                self.assertIn("in-flight reserved generation", r_opt_hold.stderr)
            self.assertFalse(os.path.exists(os.path.join(vp, "stills/raw/hold.jpg")))
            sl.finalize_still_spend(vp, rid, status="committed", actual_micro_usd=480_000)
            edit_json(os.path.join(vp, "manifest.json"),
                      lambda m: m["approvals"]["stills_spend"].update(estimated_usd=0.10))
            self.assertEqual(self.preflight(vp, ANIMATIC, "--animatic-mode")[0].returncode, 0)
            self.show_animatic(vp)
            self.studio.ok("gate.py", "approve-animatic", vp, "--animatic", ANIMATIC,
                           "--sha256", sl.sha256_file(os.path.join(vp, ANIMATIC)), "--by", "Test Lead")
            r_prod_over = self.studio.run("gate.py", "start-production", vp, "--estimated-spend-usd", "9.60",
                                          "--by", "Test Producer")
            self.assertEqual(r_prod_over.returncode, 1)
            self.assertIn("exceeds", r_prod_over.stderr)

            z_slug = "solara-zero-budget-video"
            self.studio.ok("init_project.py", "--slug", z_slug, "--brand", BRAND, "--format", "product-stunt",
                           "--budget-usd-cap", "0", "--root", self.root)
            zp = os.path.join(self.root, z_slug)
            self.studio.ok("gate.py", "approve-script", zp, "--by", "Test Lead", *ORIGIN_ARGS)
            shutil.copy2(os.path.join(vp, ANIMATIC), os.path.join(zp, ANIMATIC))
            self.assertEqual(self.preflight(zp, ANIMATIC, "--animatic-mode")[0].returncode, 0)
            self.show_animatic(zp)
            self.studio.ok("gate.py", "approve-animatic", zp, "--animatic", ANIMATIC,
                           "--sha256", sl.sha256_file(os.path.join(zp, ANIMATIC)), "--by", "Test Lead")
            r_zover = self.studio.run("gate.py", "start-production", zp, "--estimated-spend-usd", "0.01", "--by", "Test Producer")
            self.assertEqual(r_zover.returncode, 1)
            self.studio.ok("gate.py", "start-production", zp, "--estimated-spend-usd", "0", "--by", "Test Producer")
            self.assertEqual(read_json(os.path.join(zp, "manifest.json"))["state"], "production")
            f_slug = "solara-decimal-cap-floor"
            self.studio.ok("init_project.py", "--slug", f_slug, "--brand", BRAND, "--format", "product-stunt",
                           "--workflow", "stills", "--budget-usd-cap", sub_ceil_str, "--root", self.root)
            self.assertEqual(read_json(os.path.join(self.root, f_slug, "manifest.json"))["budget_usd_cap"], 2.659999)
        finally:
            srv.shutdown()
            srv.server_close()

    def test_optical_lock_policy_confinement_and_preflight_contracts(self):
        import optical_lock as ol  # noqa: E402

        self.assertEqual(ol.parse_box_spec("0.1,0.2,0.8,0.9"), (0.1, 0.2, 0.8, 0.9))
        for bad in ("0.5,0.2,0.5,0.9", "-0.1,0.2,0.5,0.8", "0.1,0.2,1.2,0.9", "0.1,0.2,0.8", "nan,0.2,0.8,0.9"):
            with self.assertRaises(sl.StudioError):
                ol.parse_box_spec(bad)

        self.assertEqual(ol.validate_stats_out_rel("reviews/optical/01.json"), "reviews/optical/01.json")
        self.assertEqual(ol.validate_stats_out_rel("stills/locked/01-stats.json"), "stills/locked/01-stats.json")
        for bad_stats in ("reviews/proof.json", "reviews/optical-01.json", "reviews/optical/preflight-1.json",
                          "reviews/optical/still-review-r1.json", "out/bad.json",
                          "stills/delivery-abcdef0123456789.json", "stills/spend_log.jsonl"):
            with self.assertRaises(sl.StudioError):
                ol.validate_stats_out_rel(bad_stats)

        r_ok_ref, r_ok_tgt = ol._aggregate_cv_rmse(
            [[0.04, 0.09], [0.04, 0.09]], [[0.16, 0.25], [0.16, 0.25]],
            [[[0.04], [0.09]], [[0.04], [0.09]]], [[[0.16], [0.25]], [[0.16], [0.25]]],
            expected_folds=2, n_boxes=2,
        )
        self.assertAlmostEqual(r_ok_ref, math.sqrt(0.065), places=6)
        self.assertAlmostEqual(r_ok_tgt, math.sqrt(0.205), places=6)
        r_miss_fold = ol._aggregate_cv_rmse(
            [[0.04]], [[0.16]], [[[0.04]]], [[[0.16]]], expected_folds=2, n_boxes=1,
        )
        self.assertEqual(r_miss_fold, (float("inf"), float("inf")))
        r_empty_box = ol._aggregate_cv_rmse(
            [[0.04], [0.04]], [[0.16], [0.16]], [[[0.04], [0.04]], []], [[[0.16], [0.16]], []],
            expected_folds=2, n_boxes=2,
        )
        self.assertEqual(r_empty_box, (float("inf"), float("inf")))
        self.assertIsNone(ol._json_metric(float("inf")))

        class _MaskBool:
            def __init__(self, vals):
                self.vals = vals

            def __and__(self, other):
                return _MaskBool([a and b for a, b in zip(self.vals, other.vals)])

        class _Col:
            def __init__(self, vals):
                self.vals = vals

            def __ge__(self, v):
                return _MaskBool([x >= v for x in self.vals])

            def __lt__(self, v):
                return _MaskBool([x < v for x in self.vals])

        class _Pts2D:
            def __init__(self, pts):
                self.pts = pts

            def __getitem__(self, key):
                _, col = key
                return _Col([p[col] for p in self.pts])

        boundary_pts = _Pts2D([
            (349.0, 150.0),
            (350.0, 120.0),
            (499.0, 219.0),
            (500.0, 150.0),
            (400.0, 119.0),
            (400.0, 220.0),
        ])
        mask_res = ol._box_inlier_mask(boundary_pts, (0.35, 0.12, 0.50, 0.22), 1000, 1000, None)
        self.assertEqual(mask_res.vals, [False, True, True, False, False, False])

        mode_hi, ratio_hi, warn_hi = ol.select_lock_mode("auto", 800, 1000, [(0.1, 0.1, 0.5, 0.5)])
        self.assertEqual((mode_hi, round(ratio_hi, 2), warn_hi), ("full", 0.8, []))
        mode_lo, ratio_lo, warn_lo = ol.select_lock_mode("auto", 300, 1000, [(0.1, 0.1, 0.5, 0.5)])
        self.assertEqual((mode_lo, round(ratio_lo, 2), warn_lo), ("surgical", 0.3, []))
        mode_fb, _, warn_fb = ol.select_lock_mode("auto", 300, 1000, [])
        self.assertEqual(mode_fb, "full")
        self.assertTrue(warn_fb)
        with self.assertRaises(sl.StudioError):
            ol.select_lock_mode("surgical", 800, 1000, [])

        st_ok, _, fails_ok, warns_ok = ol.evaluate_preflight_metrics(
            highlight_clip_pct=0.2, cutout_overall_holes_pct=0.5, inliers=80, active_inliers=25,
            min_box_inliers=8, tps_rmse_px=0.35, tps_rmse_target_px=0.70, seam_chroma_spike_px=0,
        )
        self.assertEqual((st_ok, fails_ok, warns_ok), ("PASS", [], []))

        st_part, _, fails_part, _ = ol.evaluate_preflight_metrics(highlight_clip_pct=0.2, partial=True)
        self.assertEqual((st_part, fails_part), ("PASS_PREFLIGHT_ONLY", []))

        st_glass_warn, _, fails_gw, warns_gw = ol.evaluate_preflight_metrics(
            highlight_clip_pct=0.5, cutout_overall_holes_pct=31.0, cutout_lock_holes_pct=0.0,
            has_label_boxes=True, inliers=90, active_inliers=20, min_box_inliers=6, tps_rmse_px=0.40,
            tps_rmse_target_px=0.80, seam_chroma_spike_px=0,
        )
        self.assertEqual((st_glass_warn, fails_gw), ("PASS", []))
        self.assertTrue(any("cutout_glass_alpha" in w for w in warns_gw))

        for kwargs, needle in (
            ({"highlight_clip_pct": 2.5}, "highlight_headroom"),
            ({"highlight_clip_pct": 0.1, "cutout_overall_holes_pct": 28.0}, "cutout_alpha_holes"),
            ({"highlight_clip_pct": 0.1, "cutout_overall_holes_pct": 30.0, "cutout_lock_holes_pct": 12.0,
              "has_label_boxes": True}, "cutout_lock_alpha"),
            ({"highlight_clip_pct": 0.1, "inliers": 12}, "geometry_inliers"),
            ({"highlight_clip_pct": 0.1, "inliers": 80, "active_inliers": 3}, "geometry_active_inliers"),
            ({"highlight_clip_pct": 0.1, "inliers": 80, "active_inliers": 30, "min_box_inliers": 2}, "geometry_box_inliers"),
            ({"highlight_clip_pct": 0.1, "inliers": 80, "tps_rmse_px": 2.1}, "geometry_tps_ref_rmse"),
            ({"highlight_clip_pct": 0.1, "inliers": 80, "tps_rmse_px": float("inf")}, "geometry_tps_ref_rmse"),
            ({"highlight_clip_pct": 0.1, "inliers": 80, "tps_rmse_target_px": 4.2}, "geometry_tps_target_rmse"),
            ({"highlight_clip_pct": 0.1, "inliers": 80, "tps_rmse_target_px": float("inf")}, "geometry_tps_target_rmse"),
            ({"highlight_clip_pct": 0.1, "seam_chroma_spike_px": 25}, "seam_chroma_spike"),
        ):
            st_bad, _, fails_bad, _ = ol.evaluate_preflight_metrics(**kwargs)
            self.assertEqual(st_bad, "FAIL")
            self.assertTrue(any(needle in f for f in fails_bad), fails_bad)

        slug = "solara-optlock-cli"
        self.studio.ok("init_project.py", "--slug", slug, "--brand", BRAND, "--format", "product-stunt",
                       "--workflow", "stills", "--root", self.root)
        p = os.path.join(self.root, slug)
        for extra, msg in (
            (["--target", "../outside.jpg", "--preflight-only"], "'..' component"),
            (["--target", "stills/a.jpg", "--ref", "refs/b.png", "--out", "refs/escape.jpg"], "must live under"),
            (["--target", "stills/a.jpg", "--ref", "refs/b.png", "--out", "stills/delivery-abcdef0123456789.png", "--overwrite"], "reserved delivery"),
            (["--target", "stills/a.jpg", "--ref", "refs/b.png", "--out", "stills/o.jpg", "--mode", "surgical"], "--patch-box"),
            (["--target", "stills/a.jpg", "--preflight-only", "--stats-out", "out/bad.json"], "--stats-out"),
            (["--target", "stills/a.jpg", "--preflight-only", "--stats-out", "reviews/proof.json"], "reserved review/gate filename"),
            (["--target", "stills/a.jpg", "--preflight-only", "--stats-out", "stills/delivery-abcdef0123456789.json", "--overwrite"], "reserved delivery"),
            (["--target", "stills/a.jpg", "--ref", "refs/b.png", "--out", "stills/o.jpg", "--label-box", "0.8,0.2,0.2,0.9"], "0 <= x0 < x1 <= 1"),
        ):
            r_bad = self.studio.run("optical_lock.py", p, *extra)
            self.assertEqual(r_bad.returncode, 1)
            self.assertIn(msg, r_bad.stderr)


if __name__ == "__main__":
    unittest.main()
