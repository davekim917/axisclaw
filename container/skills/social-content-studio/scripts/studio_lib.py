#!/usr/bin/env python3
"""
Shared contract for the social-content-studio skill: constants, JSON IO, the
manifest state machine, strict manifest/shotlist/review validators, and the
ffmpeg/ffprobe helpers every script uses. Python 3 stdlib + ffmpeg/ffprobe only.

Every other script imports its rules from here, so a format cap, a banned
transition or a loudness window has exactly one definition.
"""
import contextlib
import ctypes
import datetime
import decimal
import errno
import fcntl
import hashlib
import http.client
import io
import json
import math
import os
import re
import secrets
import shutil
import socket
import stat
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

SCHEMA_VERSION = 1
WORKGROUP_ROOT = "/workspace/workgroup"
DEFAULT_ROOT = WORKGROUP_ROOT + "/artifacts/content-studio"
LOCAL_ROOT_HINT = "/workspace/agent/content-studio"
DEFAULT_MOUNTINFO = "/proc/self/mountinfo"
STORAGE_MODES = ("shared_workgroup", "local_only")
WORKFLOWS = ("video", "stills")
SPEND_LOG_REL = "stills/spend_log.jsonl"
USD_SCALE = 1_000_000
LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost"})
HTTP_USER_AGENT = "nanoclaw-social-content-studio/1.0"
HTTP_CHUNK_BYTES = 1 << 16
HTTP_MAX_RESPONSE_BYTES = 64 * 1024 * 1024
HTTP_MAX_ASSET_BYTES = 512 * 1024 * 1024
ASCII_INT_RE = re.compile(r"^[0-9]+$")
STILLS_ROUND_RE = re.compile(r"^stills-r[1-9]\d*$")
PROOF_LABEL_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,40}$")
PROOF_CROP_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}$")
PROOF_IMAGE_ROOTS = ("stills", "refs")
MIN_IMAGE_DIM_PX = 16
PRINT_FLAT_EXTS = frozenset({".ai", ".pdf", ".eps", ".svg", ".psd", ".tif", ".tiff"})
WORKGROUP_MEMORY_SUBDIR = "memory"
# The only mounts a shared project may sit on: the workgroup tree itself or its artifacts/ bind.
SHARED_MOUNT_SUBDIRS = ("", "artifacts")
SKILL_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RUBRIC_PATH = os.path.join(SKILL_DIR, "references", "critic-rubric.md")
AGENTS_DIR = os.path.join(SKILL_DIR, "agents")
ROLE_PROMPTS = ("showrunner", "art-director", "producer-editor", "video-critic")
CRITIC_ROLE_PATH = os.path.join(AGENTS_DIR, "video-critic.md")

PROJECT_DIRS = ["refs", "stills", "audio", "animatic", "clips", "out", "reviews"]

# --- Manifest state machine -------------------------------------------------

STATES = [
    "pitch",
    "script_approved",
    "animatic_approved",
    "production",
    "critic_kill",
    "critic_ship",
]

# Forward edges are taken only by their gate.py approval command; reopen takes only the backward ones.
FORWARD_TRANSITIONS = {
    "pitch": {"script_approved"},
    "script_approved": {"animatic_approved"},
    "animatic_approved": {"production"},
    "production": {"critic_kill", "critic_ship"},
    "critic_kill": set(),
    "critic_ship": set(),
}
REOPEN_TRANSITIONS = {
    "pitch": set(),
    "script_approved": {"pitch"},
    "animatic_approved": {"script_approved", "pitch"},
    "production": {"animatic_approved", "script_approved", "pitch"},
    "critic_kill": {"production", "animatic_approved", "script_approved", "pitch"},
    "critic_ship": set(),
}
TRANSITIONS = {s: FORWARD_TRANSITIONS[s] | REOPEN_TRANSITIONS[s] for s in FORWARD_TRANSITIONS}
REOPEN_TARGETS = ("production", "animatic_approved", "script_approved", "pitch")

APPROVAL_KEYS = ("script", "stills_spend", "animatic", "spend")

# --- Delivery route (send_file) -------------------------------------------------
# The runner and host accept exactly these shapes for send_file's thread_key and continue_thread.
THREAD_KEY_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]*$")
THREAD_KEY_MAX = 128
CONTINUE_THREAD_RE = re.compile(r"^(?:https://\S+|[A-Za-z0-9][A-Za-z0-9._:-]*)$")
CONTINUE_THREAD_MAX = 512
DESTINATION_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
ORIGIN_KEYS = {"destination", "thread", "thread_key"}
SHOWN_KEYS = {"path", "sha256", "staged_path", "at"}
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
SPEND_KINDS = ("stills", "production")

# --- Formats ----------------------------------------------------------------

FORMAT_RULES = {
    "founder-hybrid": {
        "max_generated_shots": 6,
        "min_dur": 10,
        "max_dur": 45,
        "allows_lip_sync": False,
        "summary": "Real founder/human footage or VO carries the voice; generated shots are B-roll or motion graphics only.",
    },
    "product-stunt": {
        "max_generated_shots": 5,
        "min_dur": 6,
        "max_dur": 25,
        "allows_lip_sync": False,
        "summary": "One physical product moment; the real product (label, shape) is composited from real plates.",
    },
    "graphic-motion": {
        "max_generated_shots": 12,
        "min_dur": 8,
        "max_dur": 35,
        "allows_lip_sync": False,
        "summary": "100% deterministic motion, cutout and type; no generated people.",
    },
    "constrained-character": {
        "max_generated_shots": 3,
        "min_dur": 6,
        "max_dur": 30,
        "allows_lip_sync": True,
        "summary": "1-3 continuous native audio-video (or multi-shot) takes; never a chain of talking-head clips.",
    },
}

ASPECT_RATIOS = {
    "9:16": (1080, 1920),
    "4:5": (1080, 1350),
    "2:3": (1600, 2400),
    "3:2": (2400, 1600),
    "1:1": (1080, 1080),
    "16:9": (1920, 1080),
}
DEFAULT_ASPECT = "9:16"
DEFAULT_FPS = 30

FRAMINGS = ("ecu", "cu", "mcu", "ms", "ws", "insert", "macro", "graphic")
EYELINES = ("camera-left", "camera-right", "direct", "insert", "graphic", "na")
ALLOWED_TRANSITIONS = ("hard_cut", "j_cut", "l_cut", "match_cut", "dissolve")
BANNED_TRANSITIONS = {
    "css_whip": "A CSS/post whip pan hides a mismatch instead of fixing it. Re-cut on motion (match_cut) or reshoot the take.",
    "css_swipe": "A swipe wipe reads as a slideshow. Use a motivated hard_cut/j_cut, or rebuild the beat.",
    "css_punch": "A digital punch-in over a defect is a cover-up. Regenerate the shot at the framing you need.",
    "static_png_patch": "A frozen PNG patched mid-line is a visible freeze. Regenerate or re-time the clip; never paper over it.",
    "reverse_pad": "Reversed footage used to pad length reads backwards (liquid, hair, smoke). Re-time the cut or generate a longer take.",
    "flash_cover": "A white flash used to hide a cut defect is a hack. Fix the cut itself or use a motivated dissolve.",
}
SPEAKER_VO = "VO"

# 1080x1920 vertical UI dead-zone union (TikTok/Reels/Shorts), scaled for other sizes.
SAFE_ZONES = {"top": 270, "bottom": 460, "right": 160, "left": 40}
SAFE_ZONE_REF = (1080, 1920)

# --- Mechanical QA thresholds -------------------------------------------------

LOUDNESS_MIN_LUFS = -16.5
LOUDNESS_MAX_LUFS = -11.5
TRUE_PEAK_MAX_DBTP = -0.5
SILENCE_MAX_S = 0.35
SILENCE_THRESHOLD_DB = -50
SILENCE_EDGE_S = 0.05
SILENCE_EDGE_MAX_S = 1.0
FREEZE_MIN_S = 1.8
FREEZE_NOISE_DB = -60
DURATION_TOLERANCE_S = 1.0
MAX_FILE_BYTES = 25 * 1024 * 1024

REVIEW_TRIGGERS = (
    "framing_anatomy",
    "brand_product_integrity",
    "transition_editing_hack",
    "script_hook_failure",
    "audio_sync_defect",
    "safe_zone_collision",
    "slideshow_static_motion",
    "craft_realism_floor",
)

ASK_BEGIN = "<!-- ORIGINAL-ASK:BEGIN -->"
ASK_END = "<!-- ORIGINAL-ASK:END -->"
ASK_PLACEHOLDER = "PASTE THE EXACT ASK VERBATIM"

IMAGE_EXTS = (".png", ".jpg", ".jpeg", ".webp")
AUDIO_EXTS = (".wav", ".mp3", ".aac", ".m4a", ".flac", ".ogg", ".mp4")
VIDEO_EXTS = (".mp4", ".mov")

# --- Media input allowlists ---------------------------------------------------

FFMPEG_PROTOCOL_WHITELIST = "file"
ALLOWED_VIDEO_DEMUXERS = "mov,mp4,m4a,3gp,3g2,mj2"
ALLOWED_AUDIO_DEMUXERS = "wav,mp3,aac,flac,ogg,mov,mp4,m4a,3gp,3g2,mj2"
ALLOWED_IMAGE_DEMUXERS = "image2,png_pipe,jpeg_pipe,webp_pipe"
DEMUXERS_BY_KIND = {"video": ALLOWED_VIDEO_DEMUXERS, "audio": ALLOWED_AUDIO_DEMUXERS, "image": ALLOWED_IMAGE_DEMUXERS}
EXTS_BY_KIND = {"video": VIDEO_EXTS, "audio": AUDIO_EXTS, "image": IMAGE_EXTS}
VIDEO_FORMAT_NAMES = {"mp4", "mov"}
# The image2 demuxer expands %d sequences and globs in a file name.
MEDIA_NAME_FORBIDDEN = set("%*?[]{}")

# --- Brand-context roots --------------------------------------------------------

DEFAULT_CONTEXT_ROOTS = (
    "/workspace/workgroup/brand",
    "/workspace/workgroup/artifacts",
    "/workspace/workgroup/shared",
    "/workspace/wiki",
)
DANGEROUS_EXACT_ROOTS = {"/", "/usr", "/var", "/tmp", "/workspace", "/workspace/agent"}
DANGEROUS_TREE_ROOTS = ("/etc", "/home", "/run", "/proc", "/sys", "/dev", "/root", "/boot")
DANGEROUS_ROOT_MARKERS = (".claude", ".codex", ".ssh", ".gnupg", ".aws", "creds", "secret", "credential")
CREDENTIAL_NAME_RE = re.compile(
    r"(^\.env($|\.)|\.env$|\.(pem|key|db|sqlite|sqlite3|p12|pfx|kdbx)$|credential|secret|token"
    r"|^id_(rsa|dsa|ecdsa|ed25519)|^\.(netrc|npmrc|pgpass|git-credentials)$)",
    re.IGNORECASE,
)
BRAND_CONTEXT_MAX_ENTRIES = 5000


class StudioError(Exception):
    """A rule violation with an actionable message; scripts exit 1 on it."""


class HttpStatusError(StudioError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = int(code)


_HELD_DIR_LOCKS = threading.local()


def _held_locks():
    held = getattr(_HELD_DIR_LOCKS, "counts", None)
    if held is None:
        held = {}
        _HELD_DIR_LOCKS.counts = held
    return held


class project_lock:
    """Exclusive flock on the verified project root directory fd (re-entrant per thread)."""

    def __init__(self, project_dir):
        self.project_dir = project_dir
        self._fd = None
        self._key = None
        self._acquired = False

    def __enter__(self):
        fd = _open_project_root_fd(self.project_dir)
        try:
            st = os.fstat(fd)
            key = (st.st_dev, st.st_ino)
            held = _held_locks()
            if key not in held:
                fcntl.flock(fd, fcntl.LOCK_EX)
                try:
                    live_st = os.lstat(os.path.abspath(self.project_dir))
                    live_path = os.readlink(f"/proc/self/fd/{fd}")
                except OSError as e:
                    fcntl.flock(fd, fcntl.LOCK_UN)
                    raise StudioError(f"cannot verify project directory {self.project_dir} after locking ({e.strerror})")
                if (
                    (live_st.st_dev, live_st.st_ino) != key
                    or live_path.endswith(" (deleted)")
                    or live_path != os.path.realpath(self.project_dir)
                ):
                    fcntl.flock(fd, fcntl.LOCK_UN)
                    raise StudioError(f"project directory {self.project_dir} changed while waiting for project lock")
                held[key] = 1
                self._acquired = True
            else:
                held[key] += 1
                self._acquired = False
            self._fd = fd
            self._key = key
            return fd
        except BaseException:
            os.close(fd)
            raise

    def __exit__(self, exc_type, exc, tb):
        try:
            held = _held_locks()
            if self._key is not None and self._key in held:
                held[self._key] -= 1
                if held[self._key] <= 0:
                    del held[self._key]
                    if self._acquired and self._fd is not None:
                        fcntl.flock(self._fd, fcntl.LOCK_UN)
        finally:
            if self._fd is not None:
                os.close(self._fd)
                self._fd = None
            self._key = None
            self._acquired = False
        return False


# --- Generic helpers --------------------------------------------------------


def utc_now():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _open_nofollow(path, mode="r"):
    """Open an existing regular file without following a symlink in its last component."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    except FileNotFoundError:
        raise StudioError(f"missing file: {path}")
    except OSError as e:
        raise StudioError(f"cannot open {path} ({e.strerror}); a symlink is never followed")
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        os.close(fd)
        raise StudioError(f"{path} is not a regular file")
    return os.fdopen(fd, mode, encoding=None if "b" in mode else "utf-8")


def sha256_file(path):
    h = hashlib.sha256()
    with _open_nofollow(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def load_json(path):
    with _open_nofollow(path) as f:
        try:
            return json.load(f)
        except json.JSONDecodeError as e:
            raise StudioError(f"{path} is not valid JSON: {e}")


# --- Project path confinement ----------------------------------------------------


def rel_path_error(rel):
    """Why rel is not an acceptable project-relative path, or None."""
    if not isinstance(rel, str) or rel == "":
        return "must be a non-empty project-relative path"
    if "\0" in rel or "\\" in rel:
        return f"{rel!r} contains a NUL byte or a backslash"
    if os.path.isabs(rel):
        return f"{rel!r} is absolute; give a path relative to the project directory"
    if any(part in ("", ".", "..") for part in rel.split("/")):
        return f"{rel!r} has an empty, '.' or '..' component; give a plain path inside the project"
    return None


def check_rel(rel, what="path"):
    err = rel_path_error(rel)
    if err:
        raise StudioError(f"{what}: {err}")
    return rel.split("/")


def project_root(project_dir):
    """The project's real path. The project directory itself must be a real directory, not a symlink."""
    if not _nonempty_str(project_dir) or "\0" in project_dir:
        raise StudioError("project directory must be a non-empty path")
    p = os.path.abspath(project_dir)
    try:
        st = os.lstat(p)
    except FileNotFoundError:
        raise StudioError(f"project directory not found: {project_dir}")
    if stat.S_ISLNK(st.st_mode):
        raise StudioError(f"project directory {project_dir} is a symlink; pass the real directory")
    if not stat.S_ISDIR(st.st_mode):
        raise StudioError(f"project directory {project_dir} is not a directory")
    return os.path.realpath(p)


def _inside(path, root):
    return path.startswith(root.rstrip(os.sep) + os.sep)


def confined_path(project_dir, rel, *, must_exist=False, allow_dir=False, what="path"):
    """Absolute path of rel inside project_dir, refusing absolute paths, '..' and every symlink on the way."""
    root = project_root(project_dir)
    parts = check_rel(rel, what)
    cur = root
    for i, part in enumerate(parts):
        cur = os.path.join(cur, part)
        shown = "/".join(parts[: i + 1])
        try:
            st = os.lstat(cur)
        except FileNotFoundError:
            if must_exist:
                raise StudioError(f"{what} not found: {rel}")
            break
        if stat.S_ISLNK(st.st_mode):
            raise StudioError(f"{what} {rel!r}: {shown} is a symlink; project paths never pass through symlinks")
        last = i == len(parts) - 1
        if not last and not stat.S_ISDIR(st.st_mode):
            raise StudioError(f"{what} {rel!r}: {shown} is not a directory")
        if last:
            if stat.S_ISDIR(st.st_mode):
                if not allow_dir:
                    raise StudioError(f"{what} {rel!r} is a directory, not a file")
            elif not stat.S_ISREG(st.st_mode):
                raise StudioError(f"{what} {rel!r} is not a regular file")
    full = os.path.join(root, *parts)
    if not _inside(os.path.realpath(full), root):
        raise StudioError(f"{what} {rel!r} resolves outside the project directory")
    return full


_DIR_OPEN_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
_FILE_OPEN_RO = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
_FILE_CREATE_EXCL = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC
_FILE_CREATE_RO_EXCL = os.O_RDONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC
BUNDLE_META_NAME = ".studio-bundle.json"
_RENAMEAT2_NOREPLACE = 1
_RENAMEAT2_FN = False
_SYS_OPENAT2 = 437
_RESOLVE_NO_MAGICLINKS = 0x02
_RESOLVE_NO_SYMLINKS = 0x04
_RESOLVE_BENEATH = 0x08
_OPENAT2_RESOLVE = _RESOLVE_NO_MAGICLINKS | _RESOLVE_NO_SYMLINKS | _RESOLVE_BENEATH
_SYSCALL_FN = False


class _OpenHow(ctypes.Structure):
    _fields_ = [("flags", ctypes.c_uint64), ("mode", ctypes.c_uint64), ("resolve", ctypes.c_uint64)]


def _get_libc_syscall():
    global _SYSCALL_FN
    if _SYSCALL_FN is False:
        try:
            lib = ctypes.CDLL(None, use_errno=True)
            fn = getattr(lib, "syscall", None)
            if fn is not None:
                fn.restype = ctypes.c_long
            _SYSCALL_FN = fn
        except OSError:
            _SYSCALL_FN = None
    return _SYSCALL_FN


def _openat2_beneath(root_fd, rel_path, flags, mode=0):
    fn = _get_libc_syscall()
    if fn is None:
        return None
    how = _OpenHow(flags, mode, _OPENAT2_RESOLVE)
    rel_b = os.fsencode(rel_path or ".")
    while True:
        ctypes.set_errno(0)
        fd = fn(ctypes.c_long(_SYS_OPENAT2), ctypes.c_int(root_fd), ctypes.c_char_p(rel_b),
                ctypes.byref(how), ctypes.c_size_t(ctypes.sizeof(how)))
        if fd >= 0:
            return int(fd)
        err = ctypes.get_errno()
        if err == errno.EINTR:
            continue
        if err == errno.ENOSYS:
            return None
        raise OSError(err, os.strerror(err), rel_path)


def _get_renameat2():
    global _RENAMEAT2_FN
    if _RENAMEAT2_FN is False:
        try:
            lib = ctypes.CDLL(None, use_errno=True)
            fn = getattr(lib, "renameat2", None)
            if fn is not None:
                fn.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
                fn.restype = ctypes.c_int
            _RENAMEAT2_FN = fn
        except OSError:
            _RENAMEAT2_FN = None
    return _RENAMEAT2_FN


def _renameat2(src_fd, src_name, dst_fd, dst_name, flags):
    fn = _get_renameat2()
    if fn is None:
        raise StudioError("atomic bundle commit requires Linux renameat2")
    ctypes.set_errno(0)
    rc = fn(src_fd, os.fsencode(src_name), dst_fd, os.fsencode(dst_name), flags)
    if rc != 0:
        err = ctypes.get_errno()
        raise OSError(err, os.strerror(err), src_name, None, dst_name)


def _current_umask():
    try:
        with open("/proc/self/status", encoding="utf-8") as f:
            for line in f:
                if line.startswith("Umask:"):
                    return int(line.split(":", 1)[1].strip(), 8)
    except (OSError, ValueError):
        pass
    mask = os.umask(0)
    os.umask(mask)
    return mask


def _open_project_root_fd(project_dir):
    if not _nonempty_str(project_dir) or "\0" in project_dir:
        raise StudioError("project directory must be a non-empty path")
    p = os.path.abspath(project_dir)
    try:
        return os.open(p, _DIR_OPEN_FLAGS)
    except FileNotFoundError:
        raise StudioError(f"project directory not found: {project_dir}")
    except OSError as e:
        try:
            st = os.lstat(p)
        except OSError:
            raise StudioError(f"cannot open project directory {project_dir}: {e.strerror}")
        if stat.S_ISLNK(st.st_mode):
            raise StudioError(f"project directory {project_dir} is a symlink; pass the real directory")
        if not stat.S_ISDIR(st.st_mode):
            raise StudioError(f"project directory {project_dir} is not a directory")
        raise StudioError(f"cannot open project directory {project_dir}: {e.strerror}")


def _classify_dir_open_error(parent_fd, part, shown, rel, what, err):
    # Linux returns ENOTDIR (not ELOOP) for O_DIRECTORY|O_NOFOLLOW on symlinks; lstat distinguishes symlink vs non-dir.
    try:
        st = os.lstat(part, dir_fd=parent_fd)
    except FileNotFoundError:
        return StudioError(f"{what} not found: {rel}")
    except OSError:
        return StudioError(f"{what} {rel!r}: cannot open {shown} ({err.strerror})")
    if stat.S_ISLNK(st.st_mode):
        return StudioError(f"{what} {rel!r}: {shown} is a symlink; project paths never pass through symlinks")
    if not stat.S_ISDIR(st.st_mode):
        return StudioError(f"{what} {rel!r}: {shown} is not a directory")
    return StudioError(f"{what} {rel!r}: cannot open {shown} ({err.strerror})")


def _walk_from_fd(base_fd, parts, *, create=False, rel_display="", what="path",
                  project_dir=None, base_parts=(), root_fd=None):
    cur_fd = os.dup(base_fd)
    try:
        for i, part in enumerate(parts):
            shown = "/".join(parts[: i + 1])
            if create:
                if project_dir is not None:
                    _assert_fd_in_project(cur_fd, project_dir, list(base_parts) + list(parts[:i]), what, root_fd=root_fd)
                try:
                    os.mkdir(part, dir_fd=cur_fd)
                except FileExistsError:
                    pass
                except OSError as e:
                    raise _classify_dir_open_error(cur_fd, part, shown, rel_display or shown, what, e)
            try:
                next_fd = _openat2_beneath(cur_fd, part, _DIR_OPEN_FLAGS)
                if next_fd is None:
                    next_fd = os.open(part, _DIR_OPEN_FLAGS, dir_fd=cur_fd)
            except OSError as e:
                raise _classify_dir_open_error(cur_fd, part, shown, rel_display or shown, what, e)
            os.close(cur_fd)
            cur_fd = next_fd
        return cur_fd
    except BaseException:
        os.close(cur_fd)
        raise


def _walk_dir_fd(project_dir, parts, *, create=False, rel_display="", what="path", root_fd=None):
    own_root = None
    if root_fd is None:
        own_root = _open_project_root_fd(project_dir)
        use_root = own_root
    else:
        use_root = root_fd
    try:
        if not parts:
            return os.dup(use_root)
        if not create:
            rel = "/".join(parts)
            try:
                fd = _openat2_beneath(use_root, rel, _DIR_OPEN_FLAGS)
                if fd is not None:
                    return fd
            except OSError:
                pass
        return _walk_from_fd(use_root, parts, create=create, rel_display=rel_display, what=what,
                             project_dir=project_dir, base_parts=(), root_fd=use_root)
    finally:
        if own_root is not None:
            os.close(own_root)


def _assert_fd_in_project(fd, project_dir, rel_parts, what, *, root_fd=None):
    root_real = project_root(project_dir)
    expected = os.path.join(root_real, *rel_parts) if rel_parts else root_real
    if root_fd is not None:
        try:
            root_live = os.readlink(f"/proc/self/fd/{root_fd}")
        except OSError as e:
            raise StudioError(f"{what}: cannot verify locked project root handle ({e.strerror})")
        if root_live.endswith(" (deleted)") or root_live != root_real:
            raise StudioError(f"{what}: project root moved or removed concurrently; refusing operation")
    cur_st = os.fstat(fd)
    check_fd = _walk_dir_fd(project_dir, rel_parts, create=False,
                            rel_display="/".join(rel_parts), what=what, root_fd=root_fd)
    try:
        chk_st = os.fstat(check_fd)
    finally:
        os.close(check_fd)
    if (chk_st.st_dev, chk_st.st_ino) != (cur_st.st_dev, cur_st.st_ino):
        raise StudioError(f"{what}: target directory was replaced concurrently; refusing operation")
    try:
        live = os.readlink(f"/proc/self/fd/{fd}")
    except OSError as e:
        raise StudioError(f"{what}: cannot verify open handle confinement ({e.strerror})")
    if live.endswith(" (deleted)") or live != expected or (rel_parts and not _inside(live, root_real)):
        raise StudioError(f"{what}: target directory moved or removed outside the project root; refusing operation")


def _fd_in_project_ok(fd, project_dir, rel_parts, what, *, root_fd=None):
    try:
        _assert_fd_in_project(fd, project_dir, rel_parts, what, root_fd=root_fd)
        return True
    except StudioError:
        return False


def _lstat_leaf_fd(parent_fd, leaf, rel_path, what):
    try:
        st = os.lstat(leaf, dir_fd=parent_fd)
    except FileNotFoundError:
        return None
    except OSError as e:
        raise StudioError(f"cannot inspect {what} {rel_path!r}: {e.strerror}")
    if stat.S_ISLNK(st.st_mode):
        raise StudioError(f"{what} {rel_path!r} is a symlink; refusing to write through it")
    if not stat.S_ISREG(st.st_mode):
        raise StudioError(f"{what} {rel_path!r} exists and is not a regular file")
    return st


def _write_fd_atomic(parent_fd, leaf, rel_path, what, write_fn, *,
                     project_dir, parent_parts, mode=None, no_clobber=False, fsync=False, root_fd=None,
                     on_renamed=None, on_renamed_parent_fd=None):
    tmp_name = f".tmp-{secrets.token_hex(8)}"
    open_mode = 0o666 if mode is None else mode
    fd = None
    tmp_st = None
    closed = True
    pst = os.fstat(parent_fd)
    pkey = (pst.st_dev, pst.st_ino)
    lock_here = pkey not in _held_locks()
    if lock_here:
        fcntl.flock(parent_fd, fcntl.LOCK_EX)
    try:
        try:
            _assert_fd_in_project(parent_fd, project_dir, parent_parts, what, root_fd=root_fd)
            _lstat_leaf_fd(parent_fd, leaf, rel_path, what)
            fd = _openat2_beneath(parent_fd, tmp_name, _FILE_CREATE_EXCL, open_mode)
            if fd is None:
                fd = os.open(tmp_name, _FILE_CREATE_EXCL, open_mode, dir_fd=parent_fd)
            closed = False
            tmp_st = os.fstat(fd)
            write_fn(fd)
            _assert_fd_in_project(parent_fd, project_dir, parent_parts, what, root_fd=root_fd)
            if mode is not None:
                os.fchmod(fd, mode)
            if fsync:
                os.fsync(fd)
            os.close(fd)
            closed = True
            _assert_fd_in_project(parent_fd, project_dir, parent_parts, what, root_fd=root_fd)
            cur_tmp = os.lstat(tmp_name, dir_fd=parent_fd)
            if (cur_tmp.st_dev, cur_tmp.st_ino) != (tmp_st.st_dev, tmp_st.st_ino):
                raise StudioError(f"{what} {rel_path!r}: staging file changed concurrently")
            _lstat_leaf_fd(parent_fd, leaf, rel_path, what)
            if no_clobber:
                _renameat2(parent_fd, tmp_name, parent_fd, leaf, _RENAMEAT2_NOREPLACE)
            else:
                os.replace(tmp_name, leaf, src_dir_fd=parent_fd, dst_dir_fd=parent_fd)
            if on_renamed is not None:
                on_renamed()
            if on_renamed_parent_fd is not None:
                on_renamed_parent_fd(os.dup(parent_fd))
            if fsync:
                os.fsync(parent_fd)
        except BaseException:
            if not closed and fd is not None:
                os.close(fd)
            if tmp_st is not None and _fd_in_project_ok(parent_fd, project_dir, parent_parts, what, root_fd=root_fd):
                try:
                    cur_tmp = os.lstat(tmp_name, dir_fd=parent_fd)
                    if (cur_tmp.st_dev, cur_tmp.st_ino) == (tmp_st.st_dev, tmp_st.st_ino):
                        os.unlink(tmp_name, dir_fd=parent_fd)
                except OSError:
                    pass
            raise
    finally:
        if lock_here:
            fcntl.flock(parent_fd, fcntl.LOCK_UN)


def safe_makedirs(project_dir, rel_dir, what="directory"):
    """Create rel_dir inside the project one component at a time via dir_fd, refusing any symlink or non-directory."""
    root = project_root(project_dir)
    parts = check_rel(rel_dir, what)
    with project_lock(project_dir) as lock_fd:
        _check_project_output_unreserved_locked(project_dir, rel_dir, what=what, root_fd=lock_fd)
        fd = _walk_dir_fd(project_dir, parts, create=True, rel_display=rel_dir, what=what, root_fd=lock_fd)
        try:
            _assert_fd_in_project(fd, project_dir, parts, what, root_fd=lock_fd)
        finally:
            os.close(fd)
    return os.path.join(root, *parts)


def require_existing_dir(project_dir, rel_dir, what="directory"):
    """Verify rel_dir already exists as a real directory inside the project via dir_fd."""
    parts = check_rel(rel_dir, what)
    fd = _walk_dir_fd(project_dir, parts, create=False, rel_display=rel_dir, what=what)
    try:
        _assert_fd_in_project(fd, project_dir, parts, what)
    finally:
        os.close(fd)


def write_target(project_dir, rel_path, what):
    """(parent dir, final path) for a write: parent verified via dir_fd, target neither a symlink nor a directory."""
    root = project_root(project_dir)
    parts = check_rel(rel_path, what)
    parent_fd = _walk_dir_fd(project_dir, parts[:-1], create=True, rel_display=rel_path, what=what)
    try:
        _assert_fd_in_project(parent_fd, project_dir, parts[:-1], what)
        _lstat_leaf_fd(parent_fd, parts[-1], rel_path, what)
    finally:
        os.close(parent_fd)
    parent = os.path.join(root, *parts[:-1]) if len(parts) > 1 else root
    return parent, os.path.join(parent, parts[-1])


def safe_write_bytes(project_dir, rel_path, data, what="file", *, mode=None, no_clobber=False, fsync=False, reservation_id=None, on_renamed=None, on_renamed_parent_fd=None):
    parts = check_rel(rel_path, what)
    with project_lock(project_dir) as lock_fd:
        _check_project_output_unreserved_locked(
            project_dir, rel_path, what=what, exclude_reservation_id=reservation_id, root_fd=lock_fd
        )
        parent_fd = _walk_dir_fd(project_dir, parts[:-1], create=True, rel_display=rel_path, what=what, root_fd=lock_fd)
        try:
            def _write(fd):
                view = memoryview(data)
                written = 0
                while written < len(view):
                    written += os.write(fd, view[written:])

            try:
                _write_fd_atomic(parent_fd, parts[-1], rel_path, what, _write,
                                 project_dir=project_dir, parent_parts=parts[:-1],
                                 mode=mode, no_clobber=no_clobber, fsync=fsync, root_fd=lock_fd,
                                 on_renamed=on_renamed, on_renamed_parent_fd=on_renamed_parent_fd)
            except OSError as e:
                if no_clobber and e.errno == errno.EEXIST:
                    raise StudioError(f"{what} {rel_path!r} already exists; refusing to overwrite existing files")
                raise StudioError(f"cannot write {what} {rel_path!r}: {e.strerror}")
        finally:
            os.close(parent_fd)
    return os.path.join(project_root(project_dir), *parts)


def _open_private_stage_dir(prefix, what):
    stage_path = tempfile.mkdtemp(prefix=prefix)
    try:
        stage_fd = os.open(stage_path, _DIR_OPEN_FLAGS)
    except OSError as e:
        raise StudioError(f"{what}: cannot open private staging directory ({e.strerror})")
    try:
        stage_st = os.fstat(stage_fd)
        if stage_st.st_uid != os.geteuid() or stat.S_IMODE(stage_st.st_mode) != 0o700 or os.listdir(stage_fd):
            raise StudioError(f"{what}: private staging directory ownership check failed")
        return stage_path, stage_fd, stage_st
    except BaseException:
        os.close(stage_fd)
        raise


def _cleanup_private_stage_dir(stage_path, stage_fd, stage_st, created_files, created_dirs, what):
    if stage_fd is not None:
        if stage_st is not None:
            cur = os.fstat(stage_fd)
            if (cur.st_dev, cur.st_ino) == (stage_st.st_dev, stage_st.st_ino):
                _cleanup_owned_entries(stage_fd, created_files, created_dirs, what)
        os.close(stage_fd)
    if stage_path is not None and stage_st is not None:
        try:
            cur_root = os.lstat(stage_path)
            if (cur_root.st_dev, cur_root.st_ino) == (stage_st.st_dev, stage_st.st_ino):
                os.rmdir(stage_path)
        except OSError:
            pass


class atomic_output:
    """Context manager: stages in a private 0700 temp file and commits through a verified dir_fd."""

    def __init__(self, project_dir, rel_path, suffix="", what="output", *, mode=None, no_clobber=False, fsync=False, reservation_id=None):
        self.project_dir = project_dir
        self.rel_path = rel_path
        self.parts = check_rel(rel_path, what)
        self.suffix = suffix
        self.what = what
        self.mode = mode
        self.no_clobber = no_clobber
        self.fsync = fsync
        self.reservation_id = reservation_id
        self.sha256 = None
        self.renamed = False
        self._parent_fd = None
        self._stage_dir = None
        self._stage_fd = None
        self._stage_st = None
        self._stage_file_fd = None
        self._stage_file_st = None
        self._stage_leaf = "out" + self.suffix
        if "/" in self._stage_leaf or "\0" in self._stage_leaf or self._stage_leaf in ("", ".", ".."):
            raise StudioError(f"{what}: invalid staging suffix {suffix!r}")
        self._stage_path = None

    def _cleanup_local(self):
        created_files = [([self._stage_leaf], self._stage_file_st)] if self._stage_file_st is not None else []
        _cleanup_private_stage_dir(self._stage_dir, self._stage_fd, self._stage_st, created_files, [], self.what)
        if self._stage_file_fd is not None:
            os.close(self._stage_file_fd)
            self._stage_file_fd = None
        self._stage_fd = None
        self._stage_dir = None
        self._stage_st = None
        self._stage_file_st = None

    def __enter__(self):
        with project_lock(self.project_dir) as lock_fd:
            _check_project_output_unreserved_locked(
                self.project_dir, self.rel_path, what=self.what, exclude_reservation_id=self.reservation_id, root_fd=lock_fd
            )
            self._parent_fd = _walk_dir_fd(self.project_dir, self.parts[:-1], create=True,
                                           rel_display=self.rel_path, what=self.what, root_fd=lock_fd)
            try:
                _assert_fd_in_project(self._parent_fd, self.project_dir, self.parts[:-1], self.what, root_fd=lock_fd)
                _lstat_leaf_fd(self._parent_fd, self.parts[-1], self.rel_path, self.what)
            except BaseException:
                os.close(self._parent_fd)
                self._parent_fd = None
                raise
        try:
            self._stage_dir, self._stage_fd, self._stage_st = _open_private_stage_dir("studio-out-", self.what)
            try:
                pin_fd = _openat2_beneath(self._stage_fd, self._stage_leaf, _FILE_CREATE_RO_EXCL, 0o600)
                if pin_fd is None:
                    pin_fd = os.open(self._stage_leaf, _FILE_CREATE_RO_EXCL, 0o600, dir_fd=self._stage_fd)
            except OSError as e:
                raise StudioError(f"{self.what} {self.rel_path!r}: cannot create staged output ({e.strerror})")
            self._stage_file_fd = pin_fd
            self._stage_file_st = os.fstat(pin_fd)
            self._stage_path = os.path.join(self._stage_dir, self._stage_leaf)
            return self._stage_path
        except BaseException:
            self._cleanup_local()
            os.close(self._parent_fd)
            self._parent_fd = None
            raise

    def __exit__(self, exc_type, exc, tb):
        try:
            if exc_type is None:
                _assert_owned_dir_identity(self._stage_fd, self._stage_st, self._stage_dir, self.what)

                digest_box = [None]

                def _copy_staged(dst_fd):
                    try:
                        src_fd = _openat2_beneath(self._stage_fd, self._stage_leaf, _FILE_OPEN_RO)
                        if src_fd is None:
                            src_fd = os.open(self._stage_leaf, _FILE_OPEN_RO, dir_fd=self._stage_fd)
                    except OSError as e:
                        raise StudioError(f"{self.what} {self.rel_path!r}: cannot open staged output ({e.strerror})")
                    src_st = os.fstat(src_fd)
                    if not stat.S_ISREG(src_st.st_mode):
                        os.close(src_fd)
                        raise StudioError(f"{self.what} {self.rel_path!r}: staged output is not a regular file")
                    if (src_st.st_dev, src_st.st_ino) != (self._stage_file_st.st_dev, self._stage_file_st.st_ino):
                        os.close(src_fd)
                        raise StudioError(f"{self.what} {self.rel_path!r}: staged output was replaced concurrently")
                    if src_st.st_size == 0:
                        os.close(src_fd)
                        raise StudioError(f"{self.what} {self.rel_path!r}: staged output is empty; refusing to publish zero-byte file")
                    copied = 0
                    h = hashlib.sha256()
                    with os.fdopen(src_fd, "rb") as fin:
                        while True:
                            chunk = fin.read(1 << 20)
                            if not chunk:
                                break
                            h.update(chunk)
                            _write_all_fd(dst_fd, chunk)
                            copied += len(chunk)
                    if copied == 0:
                        raise StudioError(f"{self.what} {self.rel_path!r}: staged output is empty; refusing to publish zero-byte file")
                    digest_box[0] = h.hexdigest()

                def _mark_renamed():
                    self.renamed = True
                    self.sha256 = digest_box[0]

                with project_lock(self.project_dir) as lock_fd:
                    _check_project_output_unreserved_locked(
                        self.project_dir, self.rel_path, what=self.what, exclude_reservation_id=self.reservation_id, root_fd=lock_fd
                    )
                    try:
                        _write_fd_atomic(self._parent_fd, self.parts[-1], self.rel_path, self.what,
                                         _copy_staged, project_dir=self.project_dir,
                                         parent_parts=self.parts[:-1], mode=self.mode,
                                         no_clobber=self.no_clobber, fsync=self.fsync, root_fd=lock_fd,
                                         on_renamed=_mark_renamed)
                    except OSError as e:
                        if self.no_clobber and e.errno == errno.EEXIST:
                            raise StudioError(f"{self.what} {self.rel_path!r} already exists; refusing to overwrite existing files")
                        raise StudioError(f"cannot commit {self.what} {self.rel_path!r}: {e.strerror}")
                self.sha256 = digest_box[0]
        finally:
            self._cleanup_local()
            if self._parent_fd is not None:
                os.close(self._parent_fd)
                self._parent_fd = None
        return False


def _check_bundle_target_locked(project_dir, bundle_rel, lock_fd, *, what="bundle"):
    parts = check_rel(bundle_rel, what)
    _check_project_output_unreserved_locked(project_dir, bundle_rel, what=what, root_fd=lock_fd)
    cur_fd = os.dup(lock_fd)
    try:
        for i, part in enumerate(parts[:-1]):
            shown = "/".join(parts[: i + 1])
            try:
                next_fd = _openat2_beneath(cur_fd, part, _DIR_OPEN_FLAGS)
                if next_fd is None:
                    next_fd = os.open(part, _DIR_OPEN_FLAGS, dir_fd=cur_fd)
            except FileNotFoundError:
                return
            except OSError as e:
                raise _classify_dir_open_error(cur_fd, part, shown, bundle_rel, what, e)
            os.close(cur_fd)
            cur_fd = next_fd
        _assert_fd_in_project(cur_fd, project_dir, parts[:-1], what, root_fd=lock_fd)
        leaf = parts[-1]
        try:
            st = os.lstat(leaf, dir_fd=cur_fd)
        except FileNotFoundError:
            return
        if stat.S_ISLNK(st.st_mode):
            raise StudioError(f"{what} {bundle_rel!r}: {bundle_rel} is a symlink; project paths never pass through symlinks")
        if not stat.S_ISDIR(st.st_mode):
            raise StudioError(f"{what} {bundle_rel!r} exists and is not a directory")
        raise StudioError(f"{what} {bundle_rel!r} already exists; refusing to overwrite existing files")
    finally:
        os.close(cur_fd)


def check_bundle_target(project_dir, bundle_rel, *, what="bundle", root_fd=None):
    """Verify bundle_rel does not exist, does not overlap an active reservation, and stays confined without creating dirs."""
    if root_fd is not None:
        _check_bundle_target_locked(project_dir, bundle_rel, root_fd, what=what)
        return
    with project_lock(project_dir) as lock_fd:
        _check_bundle_target_locked(project_dir, bundle_rel, lock_fd, what=what)


def _assert_owned_dir_identity(fd, expected_st, expected_path, what):
    cur = os.fstat(fd)
    if (cur.st_dev, cur.st_ino) != (expected_st.st_dev, expected_st.st_ino):
        raise StudioError(f"{what}: directory identity changed concurrently")
    try:
        live = os.readlink(f"/proc/self/fd/{fd}")
        path_st = os.lstat(expected_path)
    except OSError as e:
        raise StudioError(f"{what}: cannot verify directory identity ({e.strerror})")
    if (live.endswith(" (deleted)") or live != os.path.realpath(expected_path)
            or (path_st.st_dev, path_st.st_ino) != (expected_st.st_dev, expected_st.st_ino)):
        raise StudioError(f"{what}: directory moved or replaced concurrently")


def _open_owned_member_dir(base_fd, dir_parts, dir_seen, created_dirs, what):
    cur_fd = os.dup(base_fd)
    try:
        for i, seg in enumerate(dir_parts):
            prefix = tuple(dir_parts[: i + 1])
            if prefix not in dir_seen:
                try:
                    os.mkdir(seg, 0o700, dir_fd=cur_fd)
                except FileExistsError:
                    raise StudioError(f"{what}: staging directory modified concurrently")
                nxt = _openat2_beneath(cur_fd, seg, _DIR_OPEN_FLAGS)
                if nxt is None:
                    nxt = os.open(seg, _DIR_OPEN_FLAGS, dir_fd=cur_fd)
                nxt_st = os.fstat(nxt)
                if nxt_st.st_uid != os.geteuid() or stat.S_IMODE(nxt_st.st_mode) != 0o700:
                    os.close(nxt)
                    raise StudioError(f"{what}: staging subdir ownership check failed")
                created_dirs.append((list(prefix), nxt_st))
                dir_seen[prefix] = (nxt_st.st_dev, nxt_st.st_ino)
            else:
                nxt = _openat2_beneath(cur_fd, seg, _DIR_OPEN_FLAGS)
                if nxt is None:
                    nxt = os.open(seg, _DIR_OPEN_FLAGS, dir_fd=cur_fd)
                nxt_st = os.fstat(nxt)
                if (nxt_st.st_dev, nxt_st.st_ino) != dir_seen[prefix]:
                    os.close(nxt)
                    raise StudioError(f"{what}: staging subdir replaced concurrently")
            os.close(cur_fd)
            cur_fd = nxt
        return cur_fd
    except BaseException:
        os.close(cur_fd)
        raise


def _cleanup_owned_entries(base_fd, created_files, created_dirs, what):
    for parts, file_st in reversed(created_files):
        try:
            d_fd = _walk_from_fd(base_fd, parts[:-1], create=False, what=what)
            try:
                cur = os.lstat(parts[-1], dir_fd=d_fd)
                if (cur.st_dev, cur.st_ino) == (file_st.st_dev, file_st.st_ino):
                    os.unlink(parts[-1], dir_fd=d_fd)
            finally:
                os.close(d_fd)
        except (OSError, StudioError):
            pass
    for dir_parts, dir_st in sorted(created_dirs, key=lambda x: len(x[0]), reverse=True):
        try:
            d_fd = _walk_from_fd(base_fd, dir_parts[:-1], create=False, what=what)
            try:
                cur = os.lstat(dir_parts[-1], dir_fd=d_fd)
                if (cur.st_dev, cur.st_ino) == (dir_st.st_dev, dir_st.st_ino):
                    os.rmdir(dir_parts[-1], dir_fd=d_fd)
            finally:
                os.close(d_fd)
        except (OSError, StudioError):
            pass


def _write_all_fd(fd, data):
    view = memoryview(data)
    written = 0
    while written < len(view):
        written += os.write(fd, view[written:])


class atomic_bundle:
    """Context manager: stages members in a private 0700 dir and commits no-clobber under flock via renameat2."""

    def __init__(self, project_dir, bundle_rel, owner, *, what="bundle"):
        if not _nonempty_str(owner):
            raise StudioError("bundle owner must be a non-empty string")
        self.project_dir = project_dir
        self.bundle_rel = bundle_rel
        self.parts = check_rel(bundle_rel, what)
        self.owner = owner
        self.what = what
        self._local_stage = None
        self._local_fd = None
        self._local_st = None
        self._local_dir_seen = {}
        self._local_created_dirs = []
        self._local_created_files = []
        self._files = set()

    def __enter__(self):
        check_bundle_target(self.project_dir, self.bundle_rel, what=self.what)
        self._local_stage, self._local_fd, self._local_st = _open_private_stage_dir("studio-bundle-", self.what)
        return self

    def open_write(self, rel_sub):
        sub_parts = check_rel(rel_sub, what=f"{self.what} member")
        if rel_sub == BUNDLE_META_NAME or sub_parts[0] == BUNDLE_META_NAME:
            raise StudioError(f"{self.what} member {rel_sub!r} uses reserved bundle metadata name")
        if rel_sub in self._files:
            raise StudioError(f"duplicate {self.what} member {rel_sub!r}")
        _assert_owned_dir_identity(self._local_fd, self._local_st, self._local_stage, self.what)
        dir_fd = _open_owned_member_dir(
            self._local_fd, sub_parts[:-1], self._local_dir_seen, self._local_created_dirs, self.what
        )
        try:
            fd = _openat2_beneath(dir_fd, sub_parts[-1], _FILE_CREATE_EXCL, 0o600)
            if fd is None:
                fd = os.open(sub_parts[-1], _FILE_CREATE_EXCL, 0o600, dir_fd=dir_fd)
            self._local_created_files.append((sub_parts, os.fstat(fd)))
        finally:
            os.close(dir_fd)
        self._files.add(rel_sub)
        return os.fdopen(fd, "wb")

    def write_bytes(self, rel_sub, data):
        with self.open_write(rel_sub) as f:
            f.write(data)

    def write_text(self, rel_sub, text):
        self.write_bytes(rel_sub, text.encode("utf-8"))

    def save_json(self, rel_sub, data):
        self.write_text(rel_sub, json.dumps(data, indent=2, ensure_ascii=False) + "\n")

    def copy_from(self, src_path, rel_sub):
        with _open_nofollow(src_path, "rb") as fin, self.open_write(rel_sub) as fout:
            while True:
                chunk = fin.read(1 << 20)
                if not chunk:
                    break
                fout.write(chunk)

    def _cleanup_commit_stage(self, parent_fd, stage_name, stage_fd, stage_st, created_files, created_dirs, *, root_fd=None):
        if not _fd_in_project_ok(parent_fd, self.project_dir, self.parts[:-1], self.what, root_fd=root_fd):
            return
        if stage_fd is not None and _fd_in_project_ok(
            stage_fd, self.project_dir, self.parts[:-1] + [stage_name], self.what, root_fd=root_fd
        ):
            _cleanup_owned_entries(stage_fd, created_files, created_dirs, self.what)
        if stage_name is not None and stage_st is not None:
            try:
                cur_st = os.lstat(stage_name, dir_fd=parent_fd)
                if (cur_st.st_dev, cur_st.st_ino) == (stage_st.st_dev, stage_st.st_ino):
                    os.rmdir(stage_name, dir_fd=parent_fd)
            except OSError:
                pass

    def _commit(self):
        _assert_owned_dir_identity(self._local_fd, self._local_st, self._local_stage, self.what)
        with project_lock(self.project_dir) as root_fd:
            check_bundle_target(self.project_dir, self.bundle_rel, what=self.what, root_fd=root_fd)
            if self.parts[:-1]:
                parent_fd = _walk_from_fd(root_fd, self.parts[:-1], create=True,
                                          rel_display=self.bundle_rel, what=self.what,
                                          project_dir=self.project_dir, base_parts=(), root_fd=root_fd)
            else:
                parent_fd = os.dup(root_fd)

            stage_name = None
            stage_fd = None
            stage_st = None
            created_files = []
            created_dirs = []
            dir_seen = {}
            committed = False
            try:
                try:
                    _assert_fd_in_project(parent_fd, self.project_dir, self.parts[:-1], self.what, root_fd=root_fd)
                    stage_name = f".tmp-bundle-{secrets.token_hex(8)}"
                    os.mkdir(stage_name, 0o700, dir_fd=parent_fd)
                    stage_fd = _openat2_beneath(parent_fd, stage_name, _DIR_OPEN_FLAGS)
                    if stage_fd is None:
                        stage_fd = os.open(stage_name, _DIR_OPEN_FLAGS, dir_fd=parent_fd)
                    stage_st = os.fstat(stage_fd)
                    if (stage_st.st_uid != os.geteuid()
                            or stat.S_IMODE(stage_st.st_mode) != 0o700
                            or os.listdir(stage_fd)):
                        raise StudioError(f"{self.what} {self.bundle_rel!r}: staging directory ownership check failed")
                    stage_parts = self.parts[:-1] + [stage_name]
                    _assert_fd_in_project(stage_fd, self.project_dir, stage_parts, self.what, root_fd=root_fd)

                    for rel_sub in sorted(self._files):
                        sub_parts = check_rel(rel_sub, what=f"{self.what} member")
                        _assert_fd_in_project(stage_fd, self.project_dir, stage_parts, self.what, root_fd=root_fd)
                        cur_fd = _open_owned_member_dir(
                            stage_fd, sub_parts[:-1], dir_seen, created_dirs, f"{self.what} {self.bundle_rel!r}"
                        )
                        try:
                            dst_fd = _openat2_beneath(cur_fd, sub_parts[-1], _FILE_CREATE_EXCL, 0o666)
                            if dst_fd is None:
                                dst_fd = os.open(sub_parts[-1], _FILE_CREATE_EXCL, 0o666, dir_fd=cur_fd)
                            created_files.append((sub_parts, os.fstat(dst_fd)))
                            try:
                                src_fd = _openat2_beneath(self._local_fd, rel_sub, _FILE_OPEN_RO)
                                if src_fd is None:
                                    src_fd = os.open(rel_sub, _FILE_OPEN_RO, dir_fd=self._local_fd)
                                with os.fdopen(src_fd, "rb") as fin:
                                    while True:
                                        chunk = fin.read(1 << 20)
                                        if not chunk:
                                            break
                                        _write_all_fd(dst_fd, chunk)
                            finally:
                                os.close(dst_fd)
                        finally:
                            os.close(cur_fd)

                    _assert_fd_in_project(stage_fd, self.project_dir, stage_parts, self.what, root_fd=root_fd)
                    meta_bytes = (json.dumps({
                        "schema_version": SCHEMA_VERSION,
                        "owner": self.owner,
                        "files": sorted(self._files),
                    }, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
                    meta_fd = _openat2_beneath(stage_fd, BUNDLE_META_NAME, _FILE_CREATE_EXCL, 0o444)
                    if meta_fd is None:
                        meta_fd = os.open(BUNDLE_META_NAME, _FILE_CREATE_EXCL, 0o444, dir_fd=stage_fd)
                    created_files.append(([BUNDLE_META_NAME], os.fstat(meta_fd)))
                    try:
                        _write_all_fd(meta_fd, meta_bytes)
                    finally:
                        os.close(meta_fd)

                    _assert_fd_in_project(parent_fd, self.project_dir, self.parts[:-1], self.what, root_fd=root_fd)
                    _assert_fd_in_project(stage_fd, self.project_dir, stage_parts, self.what, root_fd=root_fd)
                    cur_st = os.lstat(stage_name, dir_fd=parent_fd)
                    if (cur_st.st_dev, cur_st.st_ino) != (stage_st.st_dev, stage_st.st_ino):
                        raise StudioError(f"{self.what} {self.bundle_rel!r}: staging directory changed concurrently")
                    final_dir_mode = 0o777 & ~_current_umask()
                    for dir_parts, dir_st in created_dirs:
                        d_fd = _walk_from_fd(stage_fd, dir_parts, create=False, what=self.what)
                        try:
                            d_cur = os.fstat(d_fd)
                            if (d_cur.st_dev, d_cur.st_ino) != (dir_st.st_dev, dir_st.st_ino):
                                raise StudioError(f"{self.what} {self.bundle_rel!r}: staging subdir changed concurrently")
                            os.fchmod(d_fd, final_dir_mode)
                        finally:
                            os.close(d_fd)
                    os.fchmod(stage_fd, final_dir_mode)
                    _assert_fd_in_project(parent_fd, self.project_dir, self.parts[:-1], self.what, root_fd=root_fd)
                    _assert_fd_in_project(stage_fd, self.project_dir, stage_parts, self.what, root_fd=root_fd)
                    cur_st = os.lstat(stage_name, dir_fd=parent_fd)
                    if (cur_st.st_dev, cur_st.st_ino) != (stage_st.st_dev, stage_st.st_ino):
                        raise StudioError(f"{self.what} {self.bundle_rel!r}: staging directory changed concurrently")
                    try:
                        _renameat2(parent_fd, stage_name, parent_fd, self.parts[-1], _RENAMEAT2_NOREPLACE)
                    except OSError as e:
                        if e.errno == errno.EEXIST:
                            raise StudioError(f"{self.what} {self.bundle_rel!r} already exists; refusing to overwrite existing files")
                        raise StudioError(f"cannot commit {self.what} {self.bundle_rel!r}: {e.strerror}")
                    committed = True
                finally:
                    if not committed:
                        self._cleanup_commit_stage(
                            parent_fd, stage_name, stage_fd, stage_st, created_files, created_dirs, root_fd=root_fd
                        )
                    if stage_fd is not None:
                        os.close(stage_fd)
            finally:
                os.close(parent_fd)

    def __exit__(self, exc_type, exc, tb):
        try:
            if exc_type is None:
                self._commit()
        finally:
            _cleanup_private_stage_dir(
                self._local_stage, self._local_fd, self._local_st,
                self._local_created_files, self._local_created_dirs, self.what,
            )
            self._local_fd = None
            self._local_stage = None
            self._local_st = None
        return False


def safe_write_text(project_dir, rel_path, text, what="file", *, no_clobber=False, fsync=False, reservation_id=None, on_renamed=None, on_renamed_parent_fd=None):
    return safe_write_bytes(project_dir, rel_path, text.encode("utf-8"), what=what,
                            no_clobber=no_clobber, fsync=fsync, reservation_id=reservation_id,
                            on_renamed=on_renamed, on_renamed_parent_fd=on_renamed_parent_fd)


def safe_save_json(project_dir, rel_path, data, *, no_clobber=False, fsync=False):
    return safe_write_text(project_dir, rel_path, json.dumps(data, indent=2, ensure_ascii=False) + "\n",
                           what="json", no_clobber=no_clobber, fsync=fsync)


def safe_copy_into(src, project_dir, rel_dst, *, no_clobber=False):
    with _open_nofollow(src, "rb") as f:
        data = f.read()
    return safe_write_bytes(project_dir, rel_dst, data, what="copy", no_clobber=no_clobber)


def publish_files_noclobber(project_dir, rel_dir, name_bytes_pairs, *, unique_prefix=None, what="files"):
    """Publish a set of sibling files into rel_dir under one flock without clobbering existing targets."""
    dir_parts = check_rel(rel_dir, what)
    staged = []
    seen = set()
    for leaf, data in name_bytes_pairs:
        if "/" in leaf or leaf in ("", ".", "..") or leaf in seen:
            raise StudioError(f"{what}: invalid or duplicate member filename {leaf!r}")
        if unique_prefix is not None and not leaf.startswith(unique_prefix):
            raise StudioError(f"{what}: member {leaf!r} does not start with {unique_prefix!r}")
        seen.add(leaf)
        staged.append((leaf, data))
    dir_fd = _walk_dir_fd(project_dir, dir_parts, create=True, rel_display=rel_dir, what=what)
    try:
        fcntl.flock(dir_fd, fcntl.LOCK_EX)
        try:
            _assert_fd_in_project(dir_fd, project_dir, dir_parts, what)
            existing = set(os.listdir(dir_fd))
            if unique_prefix is not None and any(entry.startswith(unique_prefix) for entry in existing):
                raise StudioError(
                    f"{rel_dir}/{unique_prefix}* already exists; use a distinct --label or new --round so runs never mix"
                )
            for leaf, _ in staged:
                if leaf in existing:
                    raise StudioError(f"{rel_dir}/{leaf} already exists; refusing to overwrite existing files")
            tmps = []
            published = []
            try:
                for leaf, data in staged:
                    _assert_fd_in_project(dir_fd, project_dir, dir_parts, what)
                    tmp_name = f".tmp-{secrets.token_hex(8)}"
                    fd = _openat2_beneath(dir_fd, tmp_name, _FILE_CREATE_EXCL, 0o666)
                    if fd is None:
                        fd = os.open(tmp_name, _FILE_CREATE_EXCL, 0o666, dir_fd=dir_fd)
                    tmp_st = os.fstat(fd)
                    tmps.append((tmp_name, tmp_st, leaf))
                    try:
                        _write_all_fd(fd, data)
                    finally:
                        os.close(fd)
                for tmp_name, tmp_st, leaf in tmps:
                    _assert_fd_in_project(dir_fd, project_dir, dir_parts, what)
                    cur = os.lstat(tmp_name, dir_fd=dir_fd)
                    if (cur.st_dev, cur.st_ino) != (tmp_st.st_dev, tmp_st.st_ino):
                        raise StudioError(f"{what}: staging file changed concurrently")
                    try:
                        _renameat2(dir_fd, tmp_name, dir_fd, leaf, _RENAMEAT2_NOREPLACE)
                    except OSError as e:
                        if e.errno == errno.EEXIST:
                            raise StudioError(f"{rel_dir}/{leaf} already exists; refusing to overwrite existing files")
                        raise StudioError(f"cannot commit {what} {rel_dir}/{leaf}: {e.strerror}")
                    published.append((leaf, tmp_st))
                return [f"{rel_dir}/{leaf}" for leaf, _ in published]
            except BaseException:
                if _fd_in_project_ok(dir_fd, project_dir, dir_parts, what):
                    for tmp_name, tmp_st, _ in tmps:
                        try:
                            cur = os.lstat(tmp_name, dir_fd=dir_fd)
                            if (cur.st_dev, cur.st_ino) == (tmp_st.st_dev, tmp_st.st_ino):
                                os.unlink(tmp_name, dir_fd=dir_fd)
                        except OSError:
                            pass
                    for leaf, tmp_st in published:
                        try:
                            cur = os.lstat(leaf, dir_fd=dir_fd)
                            if (cur.st_dev, cur.st_ino) == (tmp_st.st_dev, tmp_st.st_ino):
                                os.unlink(leaf, dir_fd=dir_fd)
                        except OSError:
                            pass
                raise
        finally:
            fcntl.flock(dir_fd, fcntl.LOCK_UN)
    finally:
        os.close(dir_fd)


def publish_unique_prefix_files(project_dir, rel_dir, prefix, src_name_pairs, what="sequence"):
    """Publish a complete set of prefix-named files into rel_dir under one flock without clobbering or mixing runs."""
    pairs = []
    for src_path, leaf in src_name_pairs:
        with _open_nofollow(src_path, "rb") as fin:
            pairs.append((leaf, fin.read()))
    return publish_files_noclobber(project_dir, rel_dir, pairs, unique_prefix=prefix, what=what)


def safe_open_read(project_dir, rel, mode="r", what="file"):
    parts = check_rel(rel, what)
    root_fd = _open_project_root_fd(project_dir)
    fd = None
    try:
        try:
            fd = _openat2_beneath(root_fd, "/".join(parts), _FILE_OPEN_RO)
        except OSError:
            fd = None
        if fd is None:
            parent_fd = _walk_from_fd(root_fd, parts[:-1], create=False, rel_display=rel, what=what)
            try:
                _assert_fd_in_project(parent_fd, project_dir, parts[:-1], what)
                try:
                    fd = os.open(parts[-1], _FILE_OPEN_RO, dir_fd=parent_fd)
                except FileNotFoundError:
                    raise StudioError(f"{what} not found: {rel}")
                except OSError as e:
                    try:
                        st = os.lstat(parts[-1], dir_fd=parent_fd)
                    except OSError:
                        raise StudioError(f"cannot open {rel} ({e.strerror}); a symlink is never followed")
                    if stat.S_ISLNK(st.st_mode):
                        raise StudioError(f"{what} {rel!r}: {rel} is a symlink; project paths never pass through symlinks")
                    raise StudioError(f"cannot open {rel} ({e.strerror}); a symlink is never followed")
            finally:
                os.close(parent_fd)
    finally:
        os.close(root_fd)
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        os.close(fd)
        raise StudioError(f"{what} {rel!r} is not a regular file")
    root_real = project_root(project_dir)
    expected_file = os.path.join(root_real, *parts)
    try:
        live_file = os.readlink(f"/proc/self/fd/{fd}")
    except OSError as e:
        os.close(fd)
        raise StudioError(f"{what} {rel!r}: cannot verify file confinement ({e.strerror})")
    if live_file.endswith(" (deleted)") or live_file != expected_file or not _inside(live_file, root_real):
        os.close(fd)
        raise StudioError(f"{what} {rel!r}: file moved outside the project root; refusing read")
    return os.fdopen(fd, mode, encoding=None if "b" in mode else "utf-8")


def load_project_json(project_dir, rel):
    with safe_open_read(project_dir, rel) as f:
        try:
            return json.load(f)
        except json.JSONDecodeError as e:
            raise StudioError(f"{rel} is not valid JSON: {e}")


def _check_media_rel(rel, kind, what=None):
    what = what or f"{kind} path"
    if isinstance(rel, str) and MEDIA_NAME_FORBIDDEN & set(rel):
        raise StudioError(f"{what} {rel!r} contains one of {''.join(sorted(MEDIA_NAME_FORBIDDEN))}; rename the file")
    if isinstance(rel, str) and not rel.lower().endswith(EXTS_BY_KIND[kind]):
        raise StudioError(f"{what} {rel!r} must end in one of {EXTS_BY_KIND[kind]}")
    return check_rel(rel, what)


def media_path(project_dir, rel, kind, what=None):
    """A confined, existing media file of the given kind, with a name the demuxers read literally."""
    what = what or f"{kind} path"
    _check_media_rel(rel, kind, what)
    return confined_path(project_dir, rel, must_exist=True, what=what)


MANIFEST_REL = "manifest.json"
SHOTLIST_REL = "shotlist.json"
BRIEF_REL = "brief.md"
REVIEWS_REL = "reviews"


DIGEST_PREFIX_LEN = 8


def safe_zone_policy():
    """Canonical safe-zone margins and reference frame bound into preflight evidence."""
    return {
        "ref": list(SAFE_ZONE_REF),
        "margins": {k: SAFE_ZONES[k] for k in ("top", "bottom", "right", "left")},
    }


def safe_zone_policy_id():
    doc = json.dumps(safe_zone_policy(), separators=(",", ":"), sort_keys=True)
    return hashlib.sha256(doc.encode("utf-8")).hexdigest()[:DIGEST_PREFIX_LEN]


def preflight_report_rel(sha, animatic_mode=False):
    prefix = "preflight-animatic-" if animatic_mode else "preflight-"
    return f"{REVIEWS_REL}/{prefix}{sha[:DIGEST_PREFIX_LEN]}-{safe_zone_policy_id()}.json"


def safezone_sheet_rel(sha, animatic_mode=False):
    prefix = "safezone-animatic-" if animatic_mode else "safezone-"
    return f"{REVIEWS_REL}/{prefix}{sha[:DIGEST_PREFIX_LEN]}-{safe_zone_policy_id()}.jpg"


def load_passing_preflight(project_dir, video_rel, sha, *, animatic_mode=False):
    """Load and verify passing preflight evidence bound to exact video bytes and active safe-zone policy."""
    mode = "animatic" if animatic_mode else "production"
    rep_rel = preflight_report_rel(sha, animatic_mode=animatic_mode)
    try:
        rep = load_project_json(project_dir, rep_rel)
    except StudioError:
        if animatic_mode:
            raise StudioError(
                f"no animatic preflight for this exact file ({rep_rel}); run preflight_cut.py "
                f"<project> {video_rel} --animatic-mode and fix it until it passes"
            )
        raise StudioError(
            f"no production preflight for this exact file (sha256 {sha[:8]}, {rep_rel}). The video changed "
            "after preflight, the safe-zone policy changed, or preflight never ran: run preflight_cut.py on it first."
        )
    if animatic_mode:
        if (rep.get("video_sha256"), rep.get("mode"), rep.get("status"), rep.get("video_path")) != (
            sha, "animatic", "PASS", video_rel
        ):
            raise StudioError(
                f"{rep_rel} is not a passing animatic preflight of {video_rel} at {sha[:8]} "
                f"(mode {rep.get('mode')!r}, status {rep.get('status')!r}); re-run preflight_cut.py --animatic-mode"
            )
    else:
        if rep.get("video_sha256") != sha:
            raise StudioError(f"{rep_rel} is for {str(rep.get('video_sha256'))[:8]}, not {sha[:8]}; re-run preflight_cut.py")
        if rep.get("mode") != mode:
            raise StudioError("only a production-mode preflight unlocks the critic (animatic preflights do not)")
        if rep.get("status") != "PASS":
            raise StudioError(f"preflight status is {rep.get('status')}; fix the failures and re-run preflight_cut.py")
        if video_rel is not None and rep.get("video_path") != video_rel:
            raise StudioError(f"{rep_rel} was written for {rep.get('video_path')!r}, not {video_rel!r}; re-run preflight_cut.py")
    want_policy_id = safe_zone_policy_id()
    if rep.get("safe_zone_policy_id") != want_policy_id or rep.get("safe_zone_policy") != safe_zone_policy():
        raise StudioError(
            f"{rep_rel} was recorded under a different safe-zone policy "
            f"({rep.get('safe_zone_policy_id')!r}, expected {want_policy_id!r}); re-run preflight_cut.py"
        )
    sheet_rel, sheet_want = rep.get("safezone_sheet"), rep.get("safezone_sheet_sha256")
    if not sheet_rel or not sheet_want:
        raise StudioError(f"{rep_rel} records no safe-zone sheet; re-run preflight_cut.py")
    try:
        sheet_data, sheet_sha = read_project_bytes(project_dir, sheet_rel, "safe-zone sheet")
    except StudioError:
        raise StudioError(f"the safe-zone sheet {sheet_rel} is missing or unreadable; re-run preflight_cut.py")
    if sheet_sha != sheet_want:
        if animatic_mode:
            raise StudioError(
                f"{sheet_rel} changed after preflight (hashes to {sheet_sha[:8]}, preflight recorded "
                f"{sheet_want[:8]}); re-run preflight_cut.py --animatic-mode"
            )
        raise StudioError(
            f"the safe-zone sheet {sheet_rel} no longer matches the one its preflight recorded; "
            "re-run preflight_cut.py on this video"
        )
    return rep, rep_rel, sheet_rel, sheet_data, sheet_sha


def frame_size(aspect_ratio):
    if aspect_ratio not in ASPECT_RATIOS:
        raise StudioError(f"aspect_ratio {aspect_ratio!r} not in {sorted(ASPECT_RATIOS)}")
    return ASPECT_RATIOS[aspect_ratio]


def scaled_safe_zones(width, height):
    sx, sy = width / SAFE_ZONE_REF[0], height / SAFE_ZONE_REF[1]
    return {
        "top": round(SAFE_ZONES["top"] * sy),
        "bottom": round(SAFE_ZONES["bottom"] * sy),
        "right": round(SAFE_ZONES["right"] * sx),
        "left": round(SAFE_ZONES["left"] * sx),
    }


def _is_num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def _nonempty_str(v):
    return isinstance(v, str) and v.strip() != ""


# --- Manifest ---------------------------------------------------------------

MANIFEST_KEYS = {
    "schema_version", "slug", "brand", "product", "format", "workflow", "aspect_ratio", "state",
    "budget_usd_cap", "estimated_spend_usd", "approvals", "frozen", "history", "brand_context",
    "storage_mode", "spend_approvals", "origin", "shown", "still_reviews", "stills_spend_count",
    "approved_still_inputs",
}
MANIFEST_OPTIONAL_KEYS = {
    "product", "brand_context", "workflow", "still_reviews", "stills_spend_count", "approved_still_inputs",
}
APPROVED_STILL_INPUT_ENTRY_KEYS = {"path", "sha256", "by", "at"}
MANIFEST_STILL_REVIEW_KEYS = {
    "round", "verdict", "image_path", "image_sha256", "proof_receipt", "proof_receipt_sha256",
    "review_path", "by", "at",
}
MANIFEST_STILL_REVIEW_OPTIONAL = {"note", "optical_stats_path", "optical_stats_sha256"}
STILL_REVIEW_KEYS = {
    "schema_version", "round", "verdict", "image_path", "image_sha256", "proof_receipt",
    "proof_receipt_sha256", "critic", "inspected_native_crops", "auto_kill", "summary",
}
STILL_REVIEW_OPTIONAL = {"notes", "optical_stats_path", "optical_stats_sha256"}
FROZEN_KEYS = {"animatic_sha256", "candidate_sha256", "candidate_path"}
FROZEN_OPTIONAL_KEYS = {"safe_zone_policy_id", "safezone_sheet_sha256"}
HISTORY_KEYS = {"from", "to", "by", "at", "note"}
SPEND_APPROVAL_KEYS = {"kind", "by", "at", "note", "estimated_usd", "cap_usd"}
SPEND_APPROVAL_OPTIONAL = {"ref"}


def validate_manifest(m):
    """Return a list of error strings (empty = valid)."""
    errs = []
    if not isinstance(m, dict):
        return ["manifest.json must be a JSON object"]
    unknown = set(m) - MANIFEST_KEYS
    if unknown:
        errs.append(f"unknown manifest keys: {sorted(unknown)}")
    missing = (MANIFEST_KEYS - MANIFEST_OPTIONAL_KEYS) - set(m)
    if missing:
        errs.append(f"missing manifest keys: {sorted(missing)}")
        return errs
    if m["schema_version"] != SCHEMA_VERSION:
        errs.append(f"schema_version must be {SCHEMA_VERSION}")
    for k in ("slug", "brand"):
        if not _nonempty_str(m[k]):
            errs.append(f"{k} must be a non-empty string")
    if m["format"] not in FORMAT_RULES:
        errs.append(f"format {m['format']!r} not in {sorted(FORMAT_RULES)}")
    wf = m.get("workflow", "video")
    if wf not in WORKFLOWS:
        errs.append(f"workflow {wf!r} not in {WORKFLOWS}")
    ssc = m.get("stills_spend_count", 0)
    if not isinstance(ssc, int) or isinstance(ssc, bool) or ssc < 0:
        errs.append("stills_spend_count must be an integer >= 0")
    sr = m.get("still_reviews", [])
    if not isinstance(sr, list):
        errs.append("still_reviews must be a list")
    else:
        for i, entry in enumerate(sr):
            if (not isinstance(entry, dict) or not MANIFEST_STILL_REVIEW_KEYS <= set(entry)
                    or set(entry) - MANIFEST_STILL_REVIEW_KEYS - MANIFEST_STILL_REVIEW_OPTIONAL):
                errs.append(f"still_reviews[{i}] has missing or unknown keys")
                continue
            if (not isinstance(entry["round"], int) or isinstance(entry["round"], bool) or entry["round"] < 1
                    or entry["verdict"] not in ("SHIP", "KILL")
                    or rel_path_error(entry["image_path"]) or rel_path_error(entry["proof_receipt"])
                    or rel_path_error(entry["review_path"])
                    or not (isinstance(entry["image_sha256"], str) and SHA256_RE.fullmatch(entry["image_sha256"]))
                    or not (isinstance(entry["proof_receipt_sha256"], str) and SHA256_RE.fullmatch(entry["proof_receipt_sha256"]))
                    or not _nonempty_str(entry["by"]) or not _nonempty_str(entry["at"])):
                errs.append(f"still_reviews[{i}] has invalid verdict, path, digest, or metadata")
    asi = m.get("approved_still_inputs")
    if asi is not None:
        if not isinstance(asi, dict) or set(asi) - {"refs", "prompt_files"}:
            errs.append("approved_still_inputs must be an object with keys from ['prompt_files', 'refs']")
        else:
            for bucket in ("refs", "prompt_files"):
                items = asi.get(bucket, [])
                if not isinstance(items, list):
                    errs.append(f"approved_still_inputs.{bucket} must be a list")
                    continue
                for i, item in enumerate(items):
                    if (not isinstance(item, dict) or set(item) != APPROVED_STILL_INPUT_ENTRY_KEYS
                            or rel_path_error(item["path"])
                            or not (isinstance(item["sha256"], str) and SHA256_RE.fullmatch(item["sha256"]))
                            or not _nonempty_str(item["by"]) or not _nonempty_str(item["at"])):
                        errs.append(f"approved_still_inputs.{bucket}[{i}] has invalid path, digest, or metadata")
    bc = m.get("brand_context", [])
    if not isinstance(bc, list) or not all(_nonempty_str(p) and os.path.isabs(p) for p in bc):
        errs.append("brand_context must be a list of absolute paths")
    if m["aspect_ratio"] not in ASPECT_RATIOS:
        errs.append(f"aspect_ratio {m['aspect_ratio']!r} not in {sorted(ASPECT_RATIOS)}")
    if m["state"] not in STATES:
        errs.append(f"state {m['state']!r} not in {STATES}")
    if m["storage_mode"] not in STORAGE_MODES:
        errs.append(f"storage_mode {m['storage_mode']!r} not in {STORAGE_MODES}")
    for k in ("budget_usd_cap", "estimated_spend_usd"):
        if not _is_num(m[k]) or m[k] < 0:
            errs.append(f"{k} must be a number >= 0")
    ap = m["approvals"]
    if not isinstance(ap, dict) or set(ap) - set(APPROVAL_KEYS):
        errs.append(f"approvals must be an object with keys from {APPROVAL_KEYS}")
    else:
        for k, v in ap.items():
            if not isinstance(v, dict) or not _nonempty_str(v.get("by")) or not _nonempty_str(v.get("at")):
                errs.append(f"approvals.{k} must record non-empty 'by' and 'at'")
        anim = ap.get("animatic")
        if isinstance(anim, dict) and rel_path_error(anim.get("path")):
            errs.append(f"approvals.animatic.path {rel_path_error(anim.get('path'))}")
        for k in ("stills_spend", "spend"):
            v = ap.get(k)
            if isinstance(v, dict) and not all(_is_num(v.get(f)) and v[f] >= 0 for f in ("estimated_usd", "cap_usd")):
                errs.append(f"approvals.{k} must record numeric estimated_usd and cap_usd >= 0")
    sa = m["spend_approvals"]
    if not isinstance(sa, list):
        errs.append("spend_approvals must be a list")
    else:
        for i, e in enumerate(sa):
            if not isinstance(e, dict) or not SPEND_APPROVAL_KEYS <= set(e) \
                    or set(e) - SPEND_APPROVAL_KEYS - SPEND_APPROVAL_OPTIONAL:
                errs.append(f"spend_approvals[{i}] must have {sorted(SPEND_APPROVAL_KEYS)} (+ optional ref)")
                continue
            if e["kind"] not in SPEND_KINDS or not _nonempty_str(e["by"]) or not _nonempty_str(e["at"]) \
                    or not _is_num(e["estimated_usd"]) or not _is_num(e["cap_usd"]):
                errs.append(f"spend_approvals[{i}] needs kind in {SPEND_KINDS}, by, at, numeric estimated_usd/cap_usd")
    if m["origin"] is None:
        if m["state"] != "pitch":
            errs.append("origin (the originating destination, thread and thread_key) is required past 'pitch'; "
                        "gate.py approve-script records it")
    else:
        errs.extend(origin_errors(m["origin"]))
    sh = m["shown"]
    if not isinstance(sh, dict) or set(sh) != {"animatic"}:
        errs.append("shown must be an object with exactly the key 'animatic'")
    elif sh["animatic"] is not None:
        a = sh["animatic"]
        if not isinstance(a, dict) or not SHOWN_KEYS <= set(a) or set(a) - SHOWN_KEYS - {"sheet"} \
                or rel_path_error(a["path"]) or rel_path_error(a["staged_path"]) \
                or not (isinstance(a["sha256"], str) and SHA256_RE.fullmatch(a["sha256"])):
            errs.append("shown.animatic must record project-relative path and staged_path, a sha256 and at")
    fr = m["frozen"]
    if not isinstance(fr, dict) or not FROZEN_KEYS <= set(fr) or set(fr) - FROZEN_KEYS - FROZEN_OPTIONAL_KEYS:
        errs.append(f"frozen must have {sorted(FROZEN_KEYS)} (+ optional {sorted(FROZEN_OPTIONAL_KEYS)})")
    else:
        if fr["candidate_path"] is not None and rel_path_error(fr["candidate_path"]):
            errs.append(f"frozen.candidate_path {rel_path_error(fr['candidate_path'])}")
        pid = fr.get("safe_zone_policy_id")
        if pid is not None and not (isinstance(pid, str) and len(pid) == DIGEST_PREFIX_LEN and all(c in "0123456789abcdef" for c in pid)):
            errs.append("frozen.safe_zone_policy_id must be an 8-char lowercase hex policy digest")
        ssha = fr.get("safezone_sheet_sha256")
        if ssha is not None and not (isinstance(ssha, str) and SHA256_RE.fullmatch(ssha)):
            errs.append("frozen.safezone_sheet_sha256 must be a 64-char lowercase hex sha256")
    hist = m["history"]
    if not isinstance(hist, list) or not hist:
        errs.append("history must be a non-empty list")
    else:
        prev = None
        for i, h in enumerate(hist):
            if not isinstance(h, dict) or set(h) != HISTORY_KEYS:
                errs.append(f"history[{i}] must have exactly {sorted(HISTORY_KEYS)}")
                break
            if h["from"] != prev:
                errs.append(f"history[{i}].from={h['from']!r} breaks the chain (expected {prev!r})")
            if prev is not None and h["to"] not in TRANSITIONS.get(prev, set()):
                errs.append(f"history[{i}] {prev!r} -> {h['to']!r} is not a legal transition")
            prev = h["to"]
        if hist[0].get("to") != "pitch":
            errs.append("history must start with a transition into 'pitch'")
        if prev != m["state"]:
            errs.append(f"state {m['state']!r} does not match the last history entry {prev!r}")
    return errs


def origin_errors(origin):
    """Why origin is not an explicit, valid send_file route, as a list of messages."""
    if not isinstance(origin, dict) or set(origin) != ORIGIN_KEYS:
        return [f"origin must have exactly {sorted(ORIGIN_KEYS)}"]
    errs = []
    if not (isinstance(origin["destination"], str) and DESTINATION_RE.fullmatch(origin["destination"])):
        errs.append(f"origin.destination {origin['destination']!r} must be the dispatcher's destination name for the "
                    "originating chat (letters, digits, . _ -)")
    t = origin["thread"]
    if not (isinstance(t, str) and len(t) <= CONTINUE_THREAD_MAX and CONTINUE_THREAD_RE.fullmatch(t)):
        errs.append(f"origin.thread {t!r} must be the originating thread's id (letters, digits, . _ : -) or its "
                    f"https link, at most {CONTINUE_THREAD_MAX} characters")
    k = origin["thread_key"]
    if not (isinstance(k, str) and len(k) <= THREAD_KEY_MAX and THREAD_KEY_RE.fullmatch(k)):
        errs.append(f"origin.thread_key {k!r} must be letters, digits, . _ : - (starting with a letter or digit), "
                    f"at most {THREAD_KEY_MAX} characters")
    return errs


def require_origin(manifest):
    """The explicit send_file route, or StudioError: a file is never sent by omission."""
    origin = manifest.get("origin")
    errs = ["origin is not recorded"] if origin is None else origin_errors(origin)
    if errs:
        raise StudioError("no explicit delivery route: " + "; ".join(errs) + ". Record the originating destination "
                          "and thread with gate.py approve-script (or approve-stills-spend for stills workflow); "
                          "if you cannot establish them, stop and ask, never send without them.")
    return origin


def read_project_bytes(project_dir, rel, what="file"):
    """The exact bytes of a confined project file and their SHA-256, read once."""
    with safe_open_read(project_dir, rel, "rb", what=what) as f:
        data = f.read()
    return data, hashlib.sha256(data).hexdigest()


def snapshot_media(project_dir, rel, kind, into_dir):
    """(read-only private copy of a confined media file, SHA-256 of exactly the copied bytes)."""
    _check_media_rel(rel, kind)
    snap = os.path.join(into_dir, kind + os.path.splitext(rel)[1].lower())
    h = hashlib.sha256()
    with safe_open_read(project_dir, rel, "rb", what=f"{kind} path") as fin, open(snap, "xb") as fout:
        for chunk in iter(lambda: fin.read(1 << 20), b""):
            h.update(chunk)
            fout.write(chunk)
    os.chmod(snap, 0o444)
    sha = h.hexdigest()
    if sha256_file(snap) != sha:
        raise StudioError(f"snapshot of {rel} does not hash to the bytes read; re-run")
    return snap, sha


def stage_readonly(project_dir, data, sha, rel):
    """Write data read-only (0444) at a content-addressed rel path without clobbering, and prove its SHA-256."""
    parts = check_rel(rel, "staged copy")
    parent_fd = _walk_dir_fd(project_dir, parts[:-1], create=True, rel_display=rel, what="staged copy")
    try:
        _assert_fd_in_project(parent_fd, project_dir, parts[:-1], "staged copy")
        leaf = parts[-1]
        root_real = project_root(project_dir)
        expected_file = os.path.join(root_real, *parts)

        def _read_leaf_sha():
            try:
                fd = os.open(leaf, _FILE_OPEN_RO, dir_fd=parent_fd)
            except OSError as e:
                raise StudioError(f"cannot read staged copy {rel!r}: {e.strerror}")
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode):
                os.close(fd)
                raise StudioError(f"staged copy {rel!r} is not a regular file")
            if stat.S_IMODE(st.st_mode) != 0o444:
                os.close(fd)
                raise StudioError(f"staged copy {rel!r} mode is {oct(stat.S_IMODE(st.st_mode))}, expected 0o444")
            try:
                live = os.readlink(f"/proc/self/fd/{fd}")
            except OSError as e:
                os.close(fd)
                raise StudioError(f"staged copy {rel!r}: cannot verify confinement ({e.strerror})")
            if live.endswith(" (deleted)") or live != expected_file or not _inside(live, root_real):
                os.close(fd)
                raise StudioError(f"staged copy {rel!r}: moved outside project root")
            with os.fdopen(fd, "rb") as f:
                return hashlib.sha256(f.read()).hexdigest()

        def _write(fd):
            _write_all_fd(fd, data)

        try:
            _write_fd_atomic(parent_fd, leaf, rel, "staged copy", _write,
                             project_dir=project_dir, parent_parts=parts[:-1],
                             mode=0o444, no_clobber=True)
        except OSError as e:
            if e.errno != errno.EEXIST:
                raise StudioError(f"cannot stage {rel!r}: {e.strerror}")
            if _read_leaf_sha() != sha:
                raise StudioError(f"{rel} exists with different bytes; refusing to reuse it")
        if _read_leaf_sha() != sha:
            raise StudioError(f"staged copy {rel} does not hash to {sha}; refusing to send it")
    finally:
        os.close(parent_fd)
    return os.path.join(project_root(project_dir), *parts)


def load_manifest(project_dir):
    m = load_project_json(project_dir, MANIFEST_REL)
    errs = validate_manifest(m)
    if errs:
        raise StudioError("invalid manifest.json:\n  - " + "\n  - ".join(errs))
    return m


def transition(manifest, to_state, by, note="", reopen=False):
    """Append a legal forward (approval) or reopen transition in place; raise on any other."""
    frm = manifest["state"]
    edges = REOPEN_TRANSITIONS if reopen else FORWARD_TRANSITIONS
    if to_state not in edges[frm]:
        legal = sorted(edges[frm]) or ["(none)"]
        kind = "reopen" if reopen else "approval"
        raise StudioError(f"illegal {kind} transition {frm!r} -> {to_state!r}; legal {kind} targets from {frm!r}: {legal}")
    if not _nonempty_str(by):
        raise StudioError("--by must name who approved or performed this transition")
    manifest["history"].append({"from": frm, "to": to_state, "by": by, "at": utc_now(), "note": note or ""})
    manifest["state"] = to_state


# --- Shotlist ---------------------------------------------------------------

SHOTLIST_KEYS = {"schema_version", "format", "fps", "width", "height", "music_bed", "shots"}
SHOT_REQUIRED = {"id", "duration_s", "framing", "eyeline", "transition_in", "action", "engine"}
SHOT_OPTIONAL_STR = {"speaker", "dialogue", "caption", "still_path", "audio_path", "clip_path", "notes"}
SHOT_PATH_KEYS = ("still_path", "audio_path", "clip_path")
PATH_FIX = "Use a plain project-relative path such as stills/s01.png; copy outside files into the project first."
SHOT_OPTIONAL_BOOL = {"generated", "silence_ok", "freeze_ok", "paid_still"}
SHOT_KEYS = SHOT_REQUIRED | SHOT_OPTIONAL_STR | SHOT_OPTIONAL_BOOL


def finding(check, message, fix=""):
    return {"check": check, "message": message, "fix": fix}


def is_generated(shot):
    return shot.get("generated", True)


def total_duration(shotlist):
    return round(sum(s["duration_s"] for s in shotlist["shots"]), 3)


def shot_timeline(shotlist):
    """[(shot, start_s, end_s)] in cut order."""
    out, t = [], 0.0
    for s in shotlist["shots"]:
        out.append((s, t, t + s["duration_s"]))
        t += s["duration_s"]
    return out


def shotlist_findings(sl, manifest_format=None):
    """Every rule violation in a shotlist, as findings grouped by check id.

    Check ids: shotlist.schema, shotlist.transitions, shotlist.format_match,
    shotlist.shot_cap, shotlist.duration_range, shotlist.lip_sync.
    Schema findings stop the format checks (they need valid shots).
    """
    out = []
    if not isinstance(sl, dict):
        return [finding("shotlist.schema", "shotlist.json must be a JSON object")]
    unknown = set(sl) - SHOTLIST_KEYS
    if unknown:
        out.append(finding("shotlist.schema", f"unknown shotlist keys: {sorted(unknown)}"))
    missing = (SHOTLIST_KEYS - {"music_bed"}) - set(sl)
    if missing:
        out.append(finding("shotlist.schema", f"missing shotlist keys: {sorted(missing)}"))
        return out
    if sl["schema_version"] != SCHEMA_VERSION:
        out.append(finding("shotlist.schema", f"schema_version must be {SCHEMA_VERSION}"))
    if sl["format"] not in FORMAT_RULES:
        out.append(finding("shotlist.schema", f"format {sl['format']!r} not in {sorted(FORMAT_RULES)}"))
    for k in ("fps", "width", "height"):
        if not isinstance(sl[k], int) or isinstance(sl[k], bool) or sl[k] <= 0:
            out.append(finding("shotlist.schema", f"{k} must be a positive integer"))
    if sl.get("music_bed") is not None and rel_path_error(sl["music_bed"]):
        out.append(finding("shotlist.schema", f"music_bed must be a project-relative path or null: {rel_path_error(sl['music_bed'])}",
                           PATH_FIX))
    shots = sl["shots"]
    if not isinstance(shots, list) or not shots:
        out.append(finding("shotlist.schema", "shots must be a non-empty list"))
        return out
    seen = set()
    for i, s in enumerate(shots):
        where = f"shots[{i}]"
        if not isinstance(s, dict):
            out.append(finding("shotlist.schema", f"{where} must be an object"))
            continue
        where = f"shot {s.get('id', i)!r}"
        unk = set(s) - SHOT_KEYS
        if unk:
            out.append(finding("shotlist.schema", f"{where}: unknown keys {sorted(unk)}"))
        miss = SHOT_REQUIRED - set(s)
        if miss:
            out.append(finding("shotlist.schema", f"{where}: missing {sorted(miss)}"))
            continue
        if not _nonempty_str(s["id"]):
            out.append(finding("shotlist.schema", f"{where}: id must be a non-empty string"))
        elif s["id"] in seen:
            out.append(finding("shotlist.schema", f"{where}: duplicate id"))
        seen.add(s.get("id"))
        if not _is_num(s["duration_s"]) or s["duration_s"] <= 0:
            out.append(finding("shotlist.schema", f"{where}: duration_s must be > 0"))
        if s["framing"] not in FRAMINGS:
            out.append(finding("shotlist.schema", f"{where}: framing {s['framing']!r} not in {FRAMINGS}"))
        if s["eyeline"] not in EYELINES:
            out.append(finding("shotlist.schema", f"{where}: eyeline {s['eyeline']!r} not in {EYELINES}"))
        tr = s["transition_in"]
        if tr in BANNED_TRANSITIONS:
            out.append(finding("shotlist.transitions", f"{where}: banned transition {tr!r}", BANNED_TRANSITIONS[tr]))
        elif tr not in ALLOWED_TRANSITIONS:
            out.append(finding("shotlist.transitions", f"{where}: transition {tr!r} not in {ALLOWED_TRANSITIONS}",
                               "Use one motivated transition from the allowed list."))
        for k in ("action", "engine"):
            if not _nonempty_str(s[k]):
                out.append(finding("shotlist.schema", f"{where}: {k} must be a non-empty string"))
        for k in SHOT_OPTIONAL_STR & set(s):
            if not isinstance(s[k], str):
                out.append(finding("shotlist.schema", f"{where}: {k} must be a string"))
            elif k in SHOT_PATH_KEYS and rel_path_error(s[k]):
                out.append(finding("shotlist.schema", f"{where}: {k} {rel_path_error(s[k])}", PATH_FIX))
        for k in SHOT_OPTIONAL_BOOL & set(s):
            if not isinstance(s[k], bool):
                out.append(finding("shotlist.schema", f"{where}: {k} must be true or false"))
        if s.get("dialogue") and not _nonempty_str(s.get("speaker")):
            out.append(finding("shotlist.schema", f"{where}: dialogue needs a speaker (use 'VO' for voice-over)"))
    if any(f["check"] == "shotlist.schema" for f in out) or sl["format"] not in FORMAT_RULES:
        return out

    fmt = sl["format"]
    rules = FORMAT_RULES[fmt]
    if manifest_format is not None and manifest_format != fmt:
        out.append(finding("shotlist.format_match", f"shotlist format {fmt!r} != manifest format {manifest_format!r}",
                           "The Gate 0 format pick lives in manifest.json; make shotlist.json match it."))
    gen = sum(1 for s in shots if is_generated(s))
    if gen > rules["max_generated_shots"]:
        out.append(finding("shotlist.shot_cap",
                           f"{gen} generated shots > {fmt} cap of {rules['max_generated_shots']}",
                           "Cut beats, merge shots into one continuous take, or replace generated shots with real footage/graphics."))
    tot = total_duration(sl)
    if not (rules["min_dur"] <= tot <= rules["max_dur"]):
        out.append(finding("shotlist.duration_range",
                           f"total {tot}s outside {fmt} range {rules['min_dur']}-{rules['max_dur']}s",
                           "Re-time the beat sheet to fit the format."))
    if not rules["allows_lip_sync"]:
        for s in shots:
            if is_generated(s) and s.get("dialogue") and s.get("speaker") != SPEAKER_VO:
                out.append(finding("shotlist.lip_sync",
                                   f"shot {s['id']!r}: generated on-camera dialogue in {fmt}, which allows no lip-sync",
                                   "Use real footage for on-camera lines, mark the line speaker 'VO', or switch to constrained-character at Gate 0."))
    return out


def eyeline_warnings(sl):
    """180-degree rule: a speaker who looks camera-left in one shot and camera-right in another has crossed the line."""
    seen, warns = {}, []
    for s in sl.get("shots", []):
        sp, ey = s.get("speaker"), s.get("eyeline")
        if not sp or sp == SPEAKER_VO or ey not in ("camera-left", "camera-right"):
            continue
        if sp in seen and seen[sp][1] != ey:
            warns.append(f"speaker {sp!r} looks {seen[sp][1]} in shot {seen[sp][0]!r} but {ey} in shot {s['id']!r}")
        seen.setdefault(sp, (s["id"], ey))
    return warns


SCRIPT_KEYS = ("format", "fps", "width", "height")
# engine, paths, notes and the *_ok flags are set during art direction and production.
SCRIPT_SHOT_KEYS = ("id", "framing", "eyeline", "transition_in", "action", "speaker", "dialogue", "caption")


def script_digest(sl):
    """SHA-256 of what the script approval covers: the frame, and each shot's beat in cut order."""
    beats = [[s.get(k) or None for k in SCRIPT_SHOT_KEYS] + [float(s["duration_s"]), is_generated(s)] for s in sl["shots"]]
    doc = json.dumps([[sl[k] for k in SCRIPT_KEYS], beats], ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(doc.encode("utf-8")).hexdigest()


def load_shotlist(project_dir):
    return load_project_json(project_dir, SHOTLIST_REL)


def paid_still_shots(shotlist):
    return [s.get("id") for s in shotlist.get("shots", []) if isinstance(s, dict) and s.get("paid_still") is True]


def stills_spend_problem(manifest, shotlist):
    """Why the shotlist's paid stills are not covered by a recorded spend approval, or None."""
    paid = paid_still_shots(shotlist)
    if paid and "stills_spend" not in manifest["approvals"]:
        return (f"shots {paid} use paid stills but no stills spend approval is recorded. A paid still-image call "
                "needs its shot list and cost settled and recorded first: gate.py approve-stills-spend")
    return None


# --- Review -----------------------------------------------------------------

REVIEW_KEYS = {
    "schema_version", "round", "verdict", "video_path", "video_sha256",
    "safe_zone_policy_id", "safezone_sheet_sha256",
    "critic", "playback", "auto_kill", "summary", "notes",
}


def validate_review(r):
    errs = []
    if not isinstance(r, dict):
        return ["review must be a JSON object"]
    unknown = set(r) - REVIEW_KEYS
    if unknown:
        errs.append(f"unknown review keys: {sorted(unknown)}")
    missing = (REVIEW_KEYS - {"notes"}) - set(r)
    if missing:
        return errs + [f"missing review keys: {sorted(missing)}"]
    if r["schema_version"] != SCHEMA_VERSION:
        errs.append(f"schema_version must be {SCHEMA_VERSION}")
    if not isinstance(r["round"], int) or isinstance(r["round"], bool) or r["round"] < 1:
        errs.append("round must be an integer >= 1")
    if r["verdict"] not in ("SHIP", "KILL"):
        errs.append("verdict must be exactly 'SHIP' or 'KILL'")
    if rel_path_error(r["video_path"]):
        errs.append(f"video_path {rel_path_error(r['video_path'])}")
    if not (isinstance(r["video_sha256"], str) and SHA256_RE.fullmatch(r["video_sha256"])):
        errs.append("video_sha256 must be a 64-char lowercase hex SHA-256")
    if not (isinstance(r["safe_zone_policy_id"], str) and re.fullmatch(r"[0-9a-f]{8}", r["safe_zone_policy_id"])):
        errs.append("safe_zone_policy_id must be an 8-char lowercase hex digest")
    if not (isinstance(r["safezone_sheet_sha256"], str) and SHA256_RE.fullmatch(r["safezone_sheet_sha256"])):
        errs.append("safezone_sheet_sha256 must be a 64-char lowercase hex SHA-256")
    c = r["critic"]
    if not isinstance(c, dict) or not _nonempty_str(c.get("runtime")) or not _nonempty_str(c.get("model")):
        errs.append("critic must record runtime and model")
    elif c.get("fresh_context") is not True:
        errs.append("critic.fresh_context must be true: the critic gets only the blind packet")
    p = r["playback"]
    if not isinstance(p, dict) or p.get("watched_natively") is not True or p.get("audio_heard") is not True:
        errs.append("playback.watched_natively and playback.audio_heard must be true (native read_file playback, not a contact sheet)")
    ak = r["auto_kill"]
    if not isinstance(ak, list):
        errs.append("auto_kill must be a list")
    else:
        for i, a in enumerate(ak):
            if not isinstance(a, dict) or a.get("trigger") not in REVIEW_TRIGGERS or not _is_num(a.get("at_s")) \
                    or not _nonempty_str(a.get("evidence")):
                errs.append(f"auto_kill[{i}] needs trigger in {REVIEW_TRIGGERS}, numeric at_s, and evidence")
        if r["verdict"] == "SHIP" and ak:
            errs.append("a SHIP verdict cannot carry auto_kill triggers")
        if r["verdict"] == "KILL" and not ak and not _nonempty_str(r.get("summary")):
            errs.append("a KILL verdict needs at least one auto_kill trigger or a summary saying why")
    if not isinstance(r["summary"], str):
        errs.append("summary must be a string")
    return errs


# --- Brief ------------------------------------------------------------------


def extract_original_ask(brief_text):
    if ASK_BEGIN not in brief_text or ASK_END not in brief_text:
        raise StudioError(f"brief.md has no {ASK_BEGIN} ... {ASK_END} block; restore it and paste the ask verbatim")
    ask = brief_text.split(ASK_BEGIN, 1)[1].split(ASK_END, 1)[0].strip()
    if not ask or ASK_PLACEHOLDER in ask:
        raise StudioError("brief.md original-ask block is still the placeholder; paste the exact ask verbatim")
    return ask


def list_ref_images(project_dir):
    """Project-relative refs/ images. A symlinked refs/ or a symlinked image inside it is refused, not skipped."""
    root_fd = _open_project_root_fd(project_dir)
    try:
        try:
            refs_fd = _openat2_beneath(root_fd, "refs", _DIR_OPEN_FLAGS)
            if refs_fd is None:
                refs_fd = os.open("refs", _DIR_OPEN_FLAGS, dir_fd=root_fd)
        except FileNotFoundError:
            return []
        except OSError as e:
            raise _classify_dir_open_error(root_fd, "refs", "refs", "refs", "refs/", e)
        try:
            _assert_fd_in_project(refs_fd, project_dir, ["refs"], "refs/")
            out = []
            for name in sorted(os.listdir(refs_fd)):
                if not name.lower().endswith(IMAGE_EXTS):
                    continue
                st = os.lstat(name, dir_fd=refs_fd)
                if stat.S_ISLNK(st.st_mode):
                    raise StudioError(f"refs/{name} is a symlink; copy the real product photo into refs/")
                if stat.S_ISREG(st.st_mode):
                    out.append(f"refs/{name}")
            return out
        finally:
            os.close(refs_fd)
    finally:
        os.close(root_fd)


# --- Brand context --------------------------------------------------------------


def context_root_error(root):
    """Why root may not be an approved brand-context root, or None."""
    if not _nonempty_str(root) or not os.path.isabs(root):
        return f"{root!r} must be an absolute directory"
    for p in (os.path.normpath(root), os.path.realpath(root)):
        low = p.lower()
        if p in DANGEROUS_EXACT_ROOTS or any(p == t or _inside(p, t) for t in DANGEROUS_TREE_ROOTS):
            return f"{root!r} ({p}) is a system or home tree"
        hit = [m for m in DANGEROUS_ROOT_MARKERS if m in low]
        if hit:
            return f"{root!r} ({p}) looks like a credential or agent-config tree ({', '.join(hit)})"
    if not os.path.isdir(root):
        return f"{root!r} is not an existing directory"
    return None


def _credential_like(rel_parts):
    return [p for p in rel_parts if CREDENTIAL_NAME_RE.search(p)]


def validate_brand_context(path, roots):
    """Real path of one --brand-context entry, or StudioError.

    It must exist, resolve with no dangling link, sit strictly inside an approved
    root, and neither be nor contain a credential-looking file. An attached
    directory may contain no symlink at any depth.
    """
    p = os.path.abspath(path)
    if not os.path.lexists(p):
        raise StudioError(f"--brand-context {path!r} not found")
    real = os.path.realpath(p)
    if not os.path.exists(real):
        raise StudioError(f"--brand-context {path!r} is a dangling symlink")
    real_roots = [os.path.realpath(r) for r in roots if os.path.isdir(r)]
    owner = next((r for r in real_roots if _inside(real, r)), None)
    if owner is None:
        raise StudioError(
            f"--brand-context {path!r} resolves to {real}, which is outside the approved brand-context roots "
            f"{list(roots)}. Move or copy the brand files into one of them (e.g. /workspace/workgroup/brand/<brand>/), "
            "or, on an install that keeps brand files elsewhere, pass --approved-context-root <dir>.")
    bad = _credential_like(os.path.relpath(real, owner).split(os.sep)) or _credential_like([os.path.basename(p)])
    if bad:
        raise StudioError(f"--brand-context {path!r} looks like a credential or secret file ({bad}); never attach one")
    if os.path.isdir(real):
        seen = 0
        for dirpath, dirnames, filenames in os.walk(real, followlinks=False):
            for name in dirnames + filenames:
                seen += 1
                if seen > BRAND_CONTEXT_MAX_ENTRIES:
                    raise StudioError(f"--brand-context {path!r} holds over {BRAND_CONTEXT_MAX_ENTRIES} entries; attach a narrower directory")
                full = os.path.join(dirpath, name)
                rel = os.path.relpath(full, real)
                if stat.S_ISLNK(os.lstat(full).st_mode):
                    raise StudioError(f"--brand-context {path!r} contains a symlink {rel!r}; an attached directory may "
                                      "hold no symlinks, so copy the real file in or attach it directly")
                if CREDENTIAL_NAME_RE.search(name):
                    raise StudioError(f"--brand-context {path!r} contains a credential-looking entry {rel!r}; remove it or attach a narrower path")
    return real


# --- Shared workgroup mount -------------------------------------------------------


def _unescape_mount(field):
    return re.sub(r"\\([0-7]{3})", lambda m: chr(int(m.group(1), 8)), field)


def parse_mountinfo(text):
    """[(mount_point, mount_options, fs_type)] from /proc/self/mountinfo text, in table order."""
    out = []
    for line in text.splitlines():
        fields = line.split(" ")
        if len(fields) < 10 or "-" not in fields[6:]:
            continue
        sep = fields.index("-", 6)
        out.append((_unescape_mount(fields[4]), fields[5], fields[sep + 1]))
    return out


def in_workgroup_memory(path, workgroup_root=WORKGROUP_ROOT):
    real, memory = os.path.realpath(path), os.path.join(os.path.realpath(workgroup_root), WORKGROUP_MEMORY_SUBDIR)
    return real == memory or _inside(real, memory)


def under_workgroup(path, workgroup_root=WORKGROUP_ROOT):
    real, wg = os.path.realpath(path), os.path.realpath(workgroup_root)
    return real == wg or _inside(real, wg)


def verify_shared_workgroup_mount(project_dir, *, mountinfo_path=DEFAULT_MOUNTINFO, workgroup_root=WORKGROUP_ROOT):
    """(ok, detail): whether project_dir is on the writable shared workgroup mount, outside its memory tree.

    The mount that holds a path is the deepest mount point above it. Without the
    workgroup tree mounted that is the container's own root filesystem, even when
    other mounts (memory, a lock file) sit beneath the workgroup path.
    """
    real, wg = os.path.realpath(project_dir), os.path.realpath(workgroup_root)
    if not (real == wg or _inside(real, wg)):
        return False, f"{real} is not under {wg}"
    if in_workgroup_memory(real, wg):
        return False, (f"{real} is inside the workgroup memory tree {os.path.join(wg, WORKGROUP_MEMORY_SUBDIR)}, "
                       f"which holds memory only; put studio projects under {os.path.join(wg, 'artifacts')}")
    try:
        with open(mountinfo_path, encoding="utf-8", errors="replace") as f:
            table = parse_mountinfo(f.read())
    except OSError as e:
        return False, f"cannot read the mount table {mountinfo_path}: {e.strerror}"
    best = None
    for mp, opts, fstype in table:
        if mp == "/" or real == mp or _inside(real, mp):
            if best is None or len(mp) >= len(best[0]):
                best = (mp, opts, fstype)
    if best is None:
        return False, f"no mount in {mountinfo_path} holds {real}"
    mp, opts, fstype = best
    allowed = [os.path.join(wg, d) if d else wg for d in SHARED_MOUNT_SUBDIRS]
    if mp not in allowed:
        return False, (f"{real} sits on the mount at {mp!r} ({fstype}), not the shared workgroup mount "
                       f"({' or '.join(allowed)})")
    if fstype in ("tmpfs", "ramfs"):
        return False, f"{real} sits on a {fstype} at {mp!r}, which is container-local memory"
    if "rw" not in opts.split(","):
        return False, f"the mount at {mp!r} is read-only"
    return True, f"{real} is on the shared mount at {mp!r} ({fstype})"


def require_cross_agent_handoff(project_dir, manifest, *, mountinfo_path=DEFAULT_MOUNTINFO,
                                workgroup_root=WORKGROUP_ROOT):
    """Fail closed unless another agent in this workgroup can read the same project at the same path."""
    if manifest.get("storage_mode") != "shared_workgroup":
        raise StudioError(
            f"cross-agent handoff refused: storage_mode is {manifest.get('storage_mode')!r}. A path handed to another "
            "agent only works on a verified shared workgroup mount; this project is in local storage. Keep the work "
            "in-session, or move it with an explicitly authorized artifact transfer.")
    ok, detail = verify_shared_workgroup_mount(project_dir, mountinfo_path=mountinfo_path, workgroup_root=workgroup_root)
    if not ok:
        raise StudioError(
            f"cross-agent handoff refused: {detail}. The workgroup shared mount is not active in this container, so "
            "another agent would not see these files. Stop and get the shared mount restored, or keep the work in-session.")
    return detail


def _pin_verified_snapshot_parent(snapshot_dir):
    snap_abs = os.path.normpath(snapshot_dir)
    parent_abs, leaf = os.path.split(snap_abs)
    if not leaf or leaf in (".", ".."):
        raise StudioError("--snapshot-dir must name a new leaf directory")
    try:
        parent_fd = os.open(parent_abs, _DIR_OPEN_FLAGS)
    except OSError as e:
        raise StudioError(f"cannot open parent of --snapshot-dir {snapshot_dir!r}: {e.strerror}")
    try:
        parent_live = os.readlink(f"/proc/self/fd/{parent_fd}")
    except OSError as e:
        os.close(parent_fd)
        raise StudioError(f"--snapshot-dir {snapshot_dir!r}: cannot verify parent handle ({e.strerror})")
    if parent_live.endswith(" (deleted)"):
        os.close(parent_fd)
        raise StudioError(f"--snapshot-dir {snapshot_dir!r}: parent directory was removed")
    return parent_fd, parent_live, leaf


def _write_verified_snapshot(snapshot_dir, verified_bytes):
    if not _nonempty_str(snapshot_dir) or "\0" in snapshot_dir or not os.path.isabs(snapshot_dir):
        raise StudioError("--snapshot-dir must be an absolute path to a new private directory")
    parent_fd, parent_live, leaf = _pin_verified_snapshot_parent(snapshot_dir)
    try:
        canonical_snap = os.path.join(parent_live, leaf)
        ancestors = _scan_ancestor_projects(parent_live, canonical_snap)
        with contextlib.ExitStack() as stack:
            locked = []
            for anc, rel, _initial_id in ancestors:
                lock_fd = stack.enter_context(project_lock(anc))
                lst = os.fstat(lock_fd)
                locked.append((anc, rel, (lst.st_dev, lst.st_ino), lock_fd))
            for anc, rel, _anc_id, lock_fd in locked:
                _check_project_output_unreserved_locked(anc, rel, what="--snapshot-dir", root_fd=lock_fd)
            expected_ancestors = [(anc, rel, anc_id) for anc, rel, anc_id, _fd in locked]
            if _scan_ancestor_projects(parent_live, canonical_snap) != expected_ancestors:
                raise StudioError(
                    f"--snapshot-dir {snapshot_dir!r}: ancestor studio project hierarchy or inode changed concurrently"
                )
            for anc, _rel, _anc_id, lock_fd in locked:
                try:
                    lock_live = os.readlink(f"/proc/self/fd/{lock_fd}")
                except OSError as e:
                    raise StudioError(f"--snapshot-dir {snapshot_dir!r}: cannot re-verify ancestor lock ({e.strerror})")
                if lock_live.endswith(" (deleted)") or lock_live != anc:
                    raise StudioError(f"--snapshot-dir {snapshot_dir!r}: ancestor project {anc!r} moved concurrently")
            try:
                live_now = os.readlink(f"/proc/self/fd/{parent_fd}")
            except OSError as e:
                raise StudioError(f"--snapshot-dir {snapshot_dir!r}: cannot re-verify parent handle ({e.strerror})")
            if live_now.endswith(" (deleted)") or live_now != parent_live:
                raise StudioError(f"--snapshot-dir {snapshot_dir!r}: parent directory moved concurrently")
            try:
                os.mkdir(leaf, 0o700, dir_fd=parent_fd)
            except FileExistsError:
                raise StudioError(f"--snapshot-dir {snapshot_dir!r} already exists; pass a fresh path")
            except OSError as e:
                raise StudioError(f"cannot create --snapshot-dir {snapshot_dir!r}: {e.strerror}")
            snap_fd = _openat2_beneath(parent_fd, leaf, _DIR_OPEN_FLAGS)
            if snap_fd is None:
                snap_fd = os.open(leaf, _DIR_OPEN_FLAGS, dir_fd=parent_fd)
            owned_root = False
            snap_st = None
            created_files = []
            created_dirs = []
            dir_seen = {}
            try:
                snap_st = os.fstat(snap_fd)
                leaf_st = os.lstat(leaf, dir_fd=parent_fd)
                if (
                    snap_st.st_uid != os.geteuid()
                    or stat.S_IMODE(snap_st.st_mode) != 0o700
                    or (leaf_st.st_dev, leaf_st.st_ino) != (snap_st.st_dev, snap_st.st_ino)
                    or os.listdir(snap_fd)
                ):
                    raise StudioError(f"--snapshot-dir {snapshot_dir!r}: ownership check failed")
                owned_root = True
                for rel, data in verified_bytes:
                    parts = check_rel(rel, "--snapshot-dir member")
                    cur_fd = _open_owned_member_dir(
                        snap_fd, parts[:-1], dir_seen, created_dirs, f"--snapshot-dir {snapshot_dir!r}"
                    )
                    try:
                        f_fd = _openat2_beneath(cur_fd, parts[-1], _FILE_CREATE_EXCL, 0o444)
                        if f_fd is None:
                            f_fd = os.open(parts[-1], _FILE_CREATE_EXCL, 0o444, dir_fd=cur_fd)
                        created_files.append((parts, os.fstat(f_fd)))
                        try:
                            _write_all_fd(f_fd, data)
                            os.fchmod(f_fd, 0o444)
                        finally:
                            os.close(f_fd)
                    finally:
                        os.close(cur_fd)
                _assert_owned_dir_identity(snap_fd, snap_st, canonical_snap, f"--snapshot-dir {snapshot_dir!r}")
            except BaseException:
                if owned_root:
                    _cleanup_owned_entries(snap_fd, created_files, created_dirs, "snapshot")
                os.close(snap_fd)
                if owned_root and snap_st is not None:
                    try:
                        if os.readlink(f"/proc/self/fd/{parent_fd}") == parent_live:
                            cur_root = os.lstat(leaf, dir_fd=parent_fd)
                            if (cur_root.st_dev, cur_root.st_ino) == (snap_st.st_dev, snap_st.st_ino):
                                os.rmdir(leaf, dir_fd=parent_fd)
                    except OSError:
                        pass
                raise
            os.close(snap_fd)
    finally:
        os.close(parent_fd)
    return canonical_snap


def require_receiver_handoff(project_dir, expects, *, expect_digests=(), snapshot_dir=None, local_only=False,
                             mountinfo_path=DEFAULT_MOUNTINFO, workgroup_root=WORKGROUP_ROOT):
    """Fail closed unless THIS container can open the manifest and verify every expected handoff file.

    When snapshot_dir is supplied, materialize read-only (0444) copies of the exact verified bytes into
    a fresh 0700 directory so the critic consumes what was verified without reopening mutable paths.
    """
    stale = ("This container may still be running on an older memory-only mount (a container keeps its spawn-time "
             "mounts until it exits); it needs a fresh spawn or restart before it can take this handoff. Stop and "
             "report this to the dispatcher; do not start the work.")
    if not expects and not expect_digests:
        raise StudioError("--role receiver needs at least one --expect <project-relative path>")
    if local_only:
        detail = f"local verified handoff at {project_root(project_dir)}"
    else:
        ok, detail = verify_shared_workgroup_mount(project_dir, mountinfo_path=mountinfo_path, workgroup_root=workgroup_root)
        if not ok:
            raise StudioError(f"receiver handoff refused: {detail}. {stale}")
    verified_bytes = []
    verified_rels = set()
    try:
        manifest = load_manifest(project_dir)
        if not local_only and manifest["storage_mode"] != "shared_workgroup":
            raise StudioError(f"storage_mode is {manifest['storage_mode']!r}, not 'shared_workgroup'")
        for rel in expects:
            with safe_open_read(project_dir, rel, "rb", what="--expect") as f:
                f.read(1)
        for spec in expect_digests:
            if "=" not in spec:
                raise StudioError(f"invalid --expect-sha256 {spec!r}; expected <rel>=<64-hex-sha256>")
            rel, want = spec.rsplit("=", 1)
            if not SHA256_RE.fullmatch(want):
                raise StudioError(f"invalid --expect-sha256 digest {want!r} for {rel!r}")
            data, got = read_project_bytes(project_dir, rel, what="--expect-sha256")
            if got != want:
                raise StudioError(f"{rel} hashes to {got[:8]}, expected {want[:8]}")
            if rel not in verified_rels:
                verified_bytes.append((rel, data))
                verified_rels.add(rel)
    except StudioError as e:
        if local_only:
            raise StudioError(f"handoff verification refused: {e}")
        raise StudioError(f"receiver handoff refused: cannot open the handoff on the shared mount ({e}). {stale}")
    snap_note = ""
    if snapshot_dir is not None:
        if not verified_bytes:
            raise StudioError("--snapshot-dir requires at least one --expect-sha256 entry")
        snap_abs = _write_verified_snapshot(snapshot_dir, verified_bytes)
        snap_note = f"; snapshot={snap_abs}"
    total = len(expects) + len(expect_digests)
    return f"receiver can open manifest.json and {total} expected file(s); {detail}{snap_note}"


# --- ffmpeg / ffprobe -------------------------------------------------------


def require_tools(*names):
    missing = [n for n in names if shutil.which(n) is None]
    if missing:
        raise StudioError(
            f"required tool(s) not on PATH: {', '.join(missing)}. Install ffmpeg (it ships ffprobe), "
            "e.g. 'apt-get install ffmpeg', or run inside the agent container, which includes it."
        )


def media_input(kind, path):
    """ffmpeg/ffprobe input args for one media file: file protocol only, the kind's demuxers only."""
    return ["-protocol_whitelist", FFMPEG_PROTOCOL_WHITELIST, "-format_whitelist", DEMUXERS_BY_KIND[kind], "-i", path]


def lavfi_input(graph):
    return ["-f", "lavfi", "-i", graph]


def _opt(seg, name):
    return seg[seg.index(name) + 1] if name in seg[:-1] else None


def assert_input_whitelists(cmd):
    """Refuse an ffmpeg/ffprobe argv with any file input that is not protocol- and format-whitelisted."""
    tool = os.path.basename(cmd[0])
    if tool not in ("ffmpeg", "ffprobe"):
        return
    seg_start, inputs = 1, 0
    for i, a in enumerate(cmd):
        if a in ("-filter_complex", "-vf", "-af", "-lavfi") and i + 1 < len(cmd) and "movie" in cmd[i + 1]:
            raise StudioError("internal: a movie/amovie filter would open files outside the whitelist")
        if a != "-i":
            continue
        inputs += 1
        seg = cmd[seg_start:i]
        if _opt(seg, "-f") == "lavfi":
            if "-format_whitelist" in seg or "movie" in cmd[i + 1]:
                raise StudioError("internal: a lavfi input takes no format whitelist and no movie source")
        elif _opt(seg, "-protocol_whitelist") != FFMPEG_PROTOCOL_WHITELIST \
                or _opt(seg, "-format_whitelist") not in DEMUXERS_BY_KIND.values():
            raise StudioError(f"internal: {tool} input {cmd[i + 1]!r} lacks -protocol_whitelist/-format_whitelist")
        seg_start = i + 2
    if tool == "ffprobe" and inputs != 1:
        raise StudioError("internal: ffprobe must name exactly one -i input")


def run(cmd, check=True, timeout=None):
    assert_input_whitelists(cmd)
    try:
        p = subprocess.run(
            cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, stdin=subprocess.DEVNULL, text=True, timeout=timeout
        )
    except subprocess.TimeoutExpired:
        raise StudioError(f"command timed out after {timeout}s: {' '.join(cmd[:6])} ...")
    if check and p.returncode != 0:
        tail = "\n".join(p.stderr.strip().splitlines()[-15:])
        raise StudioError(f"command failed ({p.returncode}): {' '.join(cmd[:6])} ...\n{tail}")
    return p


def ffprobe(path, kind="video", *, timeout=None):
    """Probe one media file through the whitelists; a video must also demux as MP4/MOV."""
    require_tools("ffprobe")
    p = run(["ffprobe", "-v", "error", "-print_format", "json", "-show_format", "-show_streams",
             *media_input(kind, path)], check=False, timeout=timeout)
    if p.returncode != 0:
        tail = "\n".join(p.stderr.strip().splitlines()[-3:])
        raise StudioError(
            f"ffprobe refused {os.path.basename(path)}: it is not a plain {kind} file in an allowed container "
            f"({DEMUXERS_BY_KIND[kind]}). Playlists, concat scripts and other formats are never opened.\n{tail}")
    info = json.loads(p.stdout)
    if kind == "video":
        names = set(str(info.get("format", {}).get("format_name", "")).split(","))
        if not names & VIDEO_FORMAT_NAMES:
            raise StudioError(f"{os.path.basename(path)} demuxed as {sorted(names)}, not MP4/MOV")
    return info


FONT_CANDIDATES = (
    "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/truetype/liberation2/LiberationSans-Bold.ttf",
    "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
)


def find_font():
    for f in FONT_CANDIDATES:
        if os.path.isfile(f):
            return f
    if shutil.which("fc-match"):
        p = run(["fc-match", "-f", "%{file}", "sans:bold"], check=False)
        if p.returncode == 0 and os.path.isfile(p.stdout.strip()):
            return p.stdout.strip()
    raise StudioError("no TrueType font found for drawtext burn-in; install fonts-liberation or fonts-dejavu-core")


FILTER_SAFE_PATH = re.compile(r"^[A-Za-z0-9_./-]+$")


def filter_path(p):
    """A path spliced into a filtergraph option; refuses any character the graph parser would read as syntax."""
    if not FILTER_SAFE_PATH.match(p):
        raise StudioError(f"internal temp path has unsafe characters for a filtergraph: {p}")
    return p


def _display_rotation_deg(snap_path, stream, *, timeout=None):
    p = run(["ffprobe", "-v", "error", "-print_format", "json", "-show_frames",
             "-read_intervals", "%+#1", *media_input("image", snap_path)], check=False, timeout=timeout)
    frame_sd = []
    if p.returncode == 0 and p.stdout.strip():
        frames = json.loads(p.stdout).get("frames", [])
        if frames:
            frame_sd = frames[0].get("side_data_list", []) or []
    for sd in [*frame_sd, *(stream.get("side_data_list", []) or [])]:
        if "rotation" in sd:
            try:
                return float(sd["rotation"])
            except (TypeError, ValueError):
                pass
    return 0.0


def probe_image_size(snap_path, *, min_dim=MIN_IMAGE_DIM_PX, timeout=None):
    """Return display-oriented (width, height) for a snapshotted image via allowlisted ffprobe."""
    info = ffprobe(snap_path, kind="image", timeout=timeout)
    stream = next((s for s in info.get("streams", []) if s.get("codec_type") == "video"), None)
    if not stream:
        raise StudioError(f"{os.path.basename(snap_path)} contains no decodable image stream")
    w, h = int(stream.get("width") or 0), int(stream.get("height") or 0)
    if abs(int(round(_display_rotation_deg(snap_path, stream, timeout=timeout)))) % 180 == 90:
        w, h = h, w
    if w < min_dim or h < min_dim:
        raise StudioError(f"image dimensions {w}x{h} are smaller than {min_dim}x{min_dim}")
    return w, h


def load_still_proof(project, spec, *, flag="--still-proof"):
    """Verify an immutable build_still_proof.py receipt (<rel-proof.json>=<sha256>) and all bundle files."""
    if "=" not in spec:
        raise StudioError(
            f"{flag} {spec!r} must include the receipt digest as <rel-proof-json>=<64-hex-sha256> "
            "(pass RECEIPT and RECEIPT_SHA256 printed by build_still_proof.py)"
        )
    proof_rel, expected_receipt_sha = spec.rsplit("=", 1)
    if not SHA256_RE.fullmatch(expected_receipt_sha):
        raise StudioError(f"{flag} {proof_rel!r}: expected a 64-char lowercase hex SHA-256 receipt digest")
    parts = check_rel(proof_rel, what=flag)
    if len(parts) != 4 or parts[0] != REVIEWS_REL or not STILLS_ROUND_RE.fullmatch(parts[1]) or parts[3] != "proof.json":
        raise StudioError(f"{flag} {proof_rel!r} must match {REVIEWS_REL}/stills-r<N>/<bundle>/proof.json")
    bundle_rel = "/".join(parts[:3])
    raw_bytes, actual_receipt_sha = read_project_bytes(project, proof_rel, what=flag)
    if actual_receipt_sha != expected_receipt_sha:
        raise StudioError(f"{flag} {proof_rel!r} hashes to {actual_receipt_sha[:8]}, expected {expected_receipt_sha[:8]}")
    try:
        rec = json.loads(raw_bytes.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as e:
        raise StudioError(f"{flag} {proof_rel!r} is not valid JSON: {e}")
    if not isinstance(rec, dict) or rec.get("schema_version") != SCHEMA_VERSION:
        raise StudioError(f"{flag} {proof_rel!r} has invalid schema_version")

    meta = load_project_json(project, f"{bundle_rel}/{BUNDLE_META_NAME}")
    if (not isinstance(meta, dict) or meta.get("schema_version") != SCHEMA_VERSION
            or meta.get("owner") != "still_proof" or not isinstance(meta.get("files"), list)):
        raise StudioError(f"{flag} {proof_rel!r}: bundle {bundle_rel!r} is not an owned still_proof bundle")
    owned_files = set(meta["files"])

    label = rec.get("label")
    image_rel = rec.get("image_path")
    image_sha = rec.get("image_sha256")
    sheet_rel = rec.get("proof_sheet")
    sheet_sha = rec.get("proof_sheet_sha256")
    spec_sha = rec.get("crop_spec_sha256")
    crops = rec.get("crops")
    if (not isinstance(label, str) or not PROOF_LABEL_RE.fullmatch(label)
            or rec.get("bundle_dir") != bundle_rel
            or rel_path_error(image_rel) or not (isinstance(image_sha, str) and SHA256_RE.fullmatch(image_sha))
            or sheet_rel != f"{bundle_rel}/proof.jpg" or "proof.jpg" not in owned_files
            or not (isinstance(sheet_sha, str) and SHA256_RE.fullmatch(sheet_sha))
            or not (isinstance(spec_sha, str) and SHA256_RE.fullmatch(spec_sha))
            or not isinstance(crops, list) or not crops):
        raise StudioError(f"{flag} {proof_rel!r} has invalid bundle metadata, image, sheet, or crop fields")

    image_parts = _check_media_rel(image_rel, "image", what="still proof image")
    if image_parts[0] not in PROOF_IMAGE_ROOTS:
        raise StudioError(f"{flag} {proof_rel!r}: image_path {image_rel!r} must live under {PROOF_IMAGE_ROOTS}")
    if read_project_bytes(project, image_rel, "still proof image")[1] != image_sha:
        raise StudioError(f"{flag} {proof_rel!r}: {image_rel} no longer matches recorded sha256")
    if read_project_bytes(project, sheet_rel, "still proof sheet")[1] != sheet_sha:
        raise StudioError(f"{flag} {proof_rel!r}: {sheet_rel} no longer matches recorded sha256")

    crop_tuples = []
    crop_entries = []
    seen_names = set()
    for i, c in enumerate(crops):
        if (not isinstance(c, dict) or not isinstance(c.get("name"), str)
                or not PROOF_CROP_NAME_RE.fullmatch(c["name"]) or c["name"] in seen_names
                or not all(isinstance(c.get(k), int) and not isinstance(c.get(k), bool) for k in ("x", "y", "w", "h"))
                or not (isinstance(c.get("sha256"), str) and SHA256_RE.fullmatch(c["sha256"]))):
            raise StudioError(f"{flag} {proof_rel!r}: invalid crops[{i}] entry")
        seen_names.add(c["name"])
        member = f"{c['name']}-100.jpg"
        want_crop_rel = f"{bundle_rel}/{member}"
        if c.get("path") != want_crop_rel or member not in owned_files:
            raise StudioError(f"{flag} {proof_rel!r}: crops[{i}].path must be owned bundle member {want_crop_rel!r}")
        if read_project_bytes(project, want_crop_rel, f"still proof crop {c['name']}")[1] != c["sha256"]:
            raise StudioError(f"{flag} {proof_rel!r}: {want_crop_rel} no longer matches recorded sha256")
        crop_tuples.append([c["name"], c["x"], c["y"], c["w"], c["h"]])
        crop_entries.append((c["name"], want_crop_rel, c["sha256"]))

    want_spec_sha = hashlib.sha256(json.dumps(crop_tuples, separators=(",", ":")).encode("utf-8")).hexdigest()
    want_bundle_name = f"{label}-{image_sha[:DIGEST_PREFIX_LEN]}-{want_spec_sha[:DIGEST_PREFIX_LEN]}"
    if spec_sha != want_spec_sha or parts[2] != want_bundle_name:
        raise StudioError(f"{flag} {proof_rel!r}: bundle directory or crop_spec_sha256 disagrees with crops")

    return {
        "receipt": proof_rel,
        "receipt_sha256": actual_receipt_sha,
        "label": label,
        "image_path": image_rel,
        "image_sha256": image_sha,
        "proof_sheet": sheet_rel,
        "proof_sheet_sha256": sheet_sha,
        "crops": crop_entries,
    }


def validate_still_review(r):
    """Return a list of error strings for a blind still critic review JSON (empty = valid)."""
    errs = []
    if not isinstance(r, dict):
        return ["still review must be a JSON object"]
    unknown = set(r) - STILL_REVIEW_KEYS - STILL_REVIEW_OPTIONAL
    if unknown:
        errs.append(f"unknown still review keys: {sorted(unknown)}")
    missing = STILL_REVIEW_KEYS - set(r)
    if missing:
        errs.append(f"missing still review keys: {sorted(missing)}")
        return errs
    if r["schema_version"] != SCHEMA_VERSION:
        errs.append(f"schema_version must be {SCHEMA_VERSION}")
    if not isinstance(r["round"], int) or isinstance(r["round"], bool) or r["round"] < 1:
        errs.append("round must be an integer >= 1")
    if r["verdict"] not in ("SHIP", "KILL"):
        errs.append(f"verdict must be 'SHIP' or 'KILL' (got {r['verdict']!r})")
    if rel_path_error(r["image_path"]):
        errs.append(f"image_path {rel_path_error(r['image_path'])}")
    if not (isinstance(r["image_sha256"], str) and SHA256_RE.fullmatch(r["image_sha256"])):
        errs.append("image_sha256 must be a 64-char lowercase hex sha256")
    if rel_path_error(r["proof_receipt"]):
        errs.append(f"proof_receipt {rel_path_error(r['proof_receipt'])}")
    if not (isinstance(r["proof_receipt_sha256"], str) and SHA256_RE.fullmatch(r["proof_receipt_sha256"])):
        errs.append("proof_receipt_sha256 must be a 64-char lowercase hex sha256")
    c = r["critic"]
    if not isinstance(c, dict) or not _nonempty_str(c.get("runtime")) or not _nonempty_str(c.get("model")):
        errs.append("critic must record non-empty runtime and model")
    elif c.get("fresh_context") is not True:
        errs.append("critic.fresh_context must be true")
    if r["inspected_native_crops"] is not True:
        errs.append("inspected_native_crops must be true")
    ak = r["auto_kill"]
    if not isinstance(ak, list):
        errs.append("auto_kill must be a list")
    else:
        for i, item in enumerate(ak):
            if not isinstance(item, dict) or not _nonempty_str(item.get("trigger")) or not _nonempty_str(item.get("evidence")):
                errs.append(f"auto_kill[{i}] must have non-empty trigger and evidence")
        if r["verdict"] == "SHIP" and ak:
            errs.append("verdict SHIP must have an empty auto_kill list")
        if r["verdict"] == "KILL" and not ak:
            errs.append("verdict KILL must list at least one auto_kill finding")
    if not _nonempty_str(r["summary"]):
        errs.append("summary must be a non-empty string")
    if "optical_stats_path" in r or "optical_stats_sha256" in r:
        if rel_path_error(r.get("optical_stats_path")) or not (
            isinstance(r.get("optical_stats_sha256"), str) and SHA256_RE.fullmatch(r["optical_stats_sha256"])
        ):
            errs.append("optical_stats_path and optical_stats_sha256 must both be valid when present")
    return errs


def redact_url(url):
    """Strip userinfo, path, query string, and fragment so credentials or path-carried tokens never appear in errors."""
    if not isinstance(url, str):
        return "<redacted URL>"
    try:
        parsed = urllib.parse.urlsplit(url)
    except ValueError:
        return "<redacted URL>"
    scheme = parsed.scheme.lower()
    try:
        host = (parsed.hostname or "").lower()
        port = parsed.port
    except ValueError:
        return f"{scheme}://<redacted>" if scheme else "<redacted URL>"
    if not scheme:
        return "<redacted URL>"
    if not host:
        return f"{scheme}://<missing-host>"
    host_display = f"[{host}]" if ":" in host else host
    port_suffix = f":{port}" if port is not None else ""
    return f"{scheme}://{host_display}{port_suffix}"


def validate_url(url, *, allow_loopback_http=False, what="URL", allow_query=True):
    """Validate an HTTP(S) URL; require https:// except loopback http:// when explicitly enabled."""
    if not isinstance(url, str) or not url.strip() or any(ord(c) <= 32 or ord(c) >= 127 for c in url):
        raise StudioError(f"{what} must be a non-empty printable ASCII URL without whitespace or control characters")
    safe = redact_url(url)
    try:
        parsed = urllib.parse.urlsplit(url)
        host = (parsed.hostname or "").lower()
        _ = parsed.port
    except ValueError:
        raise StudioError(f"{what} {safe!r} is malformed")
    scheme = parsed.scheme.lower()
    if scheme not in ("https", "http"):
        raise StudioError(f"{what} {safe!r} has disallowed scheme {scheme!r}; only https:// is allowed")
    if not host:
        raise StudioError(f"{what} {safe!r} is missing a host")
    if parsed.username is not None or parsed.password is not None:
        raise StudioError(f"{what} {safe!r} must not contain embedded credentials")
    if not allow_query and (parsed.query or parsed.fragment):
        raise StudioError(f"{what} {safe!r} must not contain a query string or fragment")
    if scheme == "https":
        return parsed
    if allow_loopback_http and host in LOOPBACK_HOSTS:
        return parsed
    raise StudioError(
        f"{what} {safe!r} uses plain http://; remote URLs must use https:// "
        "(http:// is allowed only for loopback 127.0.0.1 / localhost)"
    )


def http_error_detail(err):
    if isinstance(err, urllib.error.URLError):
        reason = err.reason
        if isinstance(reason, OSError):
            return reason.strerror or type(reason).__name__
        return type(reason).__name__
    if isinstance(err, OSError):
        return err.strerror or type(err).__name__
    return type(err).__name__


def expected_content_length(resp, what):
    cl = resp.headers.get("Content-Length") if resp.headers is not None else None
    if cl is None:
        return None
    raw = cl.strip()
    if not ASCII_INT_RE.fullmatch(raw):
        raise StudioError(f"{what} returned malformed Content-Length header")
    return int(raw)


class _DeadlineSocketIO(io.RawIOBase):
    def __init__(self, sock, deadline):
        self._sock = sock
        self._raw = sock.makefile("rb", buffering=0)
        self._deadline = deadline

    def readable(self):
        return True

    def readinto(self, b):
        rem = self._deadline - time.monotonic()
        if rem <= 0:
            raise TimeoutError("HTTP transfer deadline exceeded")
        self._sock.settimeout(rem)
        n = self._raw.readinto(b)
        if time.monotonic() > self._deadline:
            raise TimeoutError("HTTP transfer deadline exceeded")
        return n

    def close(self):
        try:
            self._raw.close()
        finally:
            super().close()


def _make_deadline_response_class(deadline):
    class _DeadlineHTTPResponse(http.client.HTTPResponse):
        def __init__(self, sock, *args, **kwargs):
            super().__init__(sock, *args, **kwargs)
            if deadline is not None:
                old_fp = self.fp
                self.fp = io.BufferedReader(_DeadlineSocketIO(sock, deadline))
                old_fp.close()

    return _DeadlineHTTPResponse


def _deadline_getaddrinfo(host, port, deadline):
    rem = deadline - time.monotonic()
    if rem <= 0:
        raise TimeoutError("HTTP transfer deadline exceeded")
    done = threading.Event()
    box = {}

    def _resolve():
        try:
            box["res"] = socket.getaddrinfo(host, port, 0, socket.SOCK_STREAM)
        except BaseException as exc:
            box["exc"] = exc
        finally:
            done.set()

    threading.Thread(target=_resolve, daemon=True).start()
    rem = deadline - time.monotonic()
    if rem <= 0 or not done.wait(rem):
        raise TimeoutError("HTTP transfer deadline exceeded")
    if "exc" in box:
        raise box["exc"]
    return box["res"]


def _deadline_create_connection(address, timeout=None, source_address=None, *, deadline=None):
    if deadline is None:
        return socket.create_connection(address, timeout, source_address)
    host, port = address
    last_exc = None
    for af, socktype, proto, _canonname, sa in _deadline_getaddrinfo(host, port, deadline):
        rem = deadline - time.monotonic()
        if rem <= 0:
            raise TimeoutError("HTTP transfer deadline exceeded")
        sock = None
        try:
            sock = socket.socket(af, socktype, proto)
            sock.settimeout(rem)
            if source_address:
                sock.bind(source_address)
            sock.connect(sa)
            if time.monotonic() > deadline:
                sock.close()
                raise TimeoutError("HTTP transfer deadline exceeded")
            return sock
        except OSError as exc:
            last_exc = exc
            if sock is not None:
                sock.close()
    if last_exc is not None:
        raise last_exc
    raise OSError("getaddrinfo returns an empty list")


def _deadline_conn_factory(base_cls, deadline):
    resp_cls = _make_deadline_response_class(deadline)

    class _DeadlineConn(base_cls):
        response_class = resp_cls

        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            if deadline is not None:
                self._create_connection = lambda addr, timeout=None, src=None: _deadline_create_connection(
                    addr, timeout, src, deadline=deadline
                )

        def _refresh_timeout(self):
            if deadline is None:
                return
            rem = deadline - time.monotonic()
            if rem <= 0:
                raise TimeoutError("HTTP transfer deadline exceeded")
            self.timeout = rem
            if self.sock is not None:
                self.sock.settimeout(rem)

        def _tunnel(self):
            self._refresh_timeout()
            super()._tunnel()
            self._refresh_timeout()

        def connect(self):
            self._refresh_timeout()
            if issubclass(base_cls, http.client.HTTPSConnection):
                http.client.HTTPConnection.connect(self)
                self._refresh_timeout()
                server_hostname = self._tunnel_host if self._tunnel_host else self.host
                self.sock = self._context.wrap_socket(self.sock, server_hostname=server_hostname)
            else:
                super().connect()
            self._refresh_timeout()

        def send(self, data):
            self._refresh_timeout()
            super().send(data)

    return _DeadlineConn


def build_http_opener(allow_loopback_http, *, allow_redirects=True):
    class _BoundedDrainFp:
        def __init__(self, fp, limit=4096, deadline=None, req=None):
            self._fp = fp
            self._limit = limit
            self._deadline = deadline
            self._req = req

        def read(self, n=-1):
            if self._deadline is not None:
                rem = self._deadline - time.monotonic()
                if rem <= 0:
                    return b""
                _set_response_timeout(self._fp, rem)
            cap = self._limit if n is None or n < 0 else min(n, self._limit)
            return self._fp.read1(cap) if hasattr(self._fp, "read1") else self._fp.read(cap)

        def close(self):
            try:
                return self._fp.close()
            finally:
                if self._deadline is not None and self._req is not None:
                    rem = self._deadline - time.monotonic()
                    if rem <= 0:
                        raise StudioError(f"redirect from {redact_url(self._req.full_url)} exceeded total transfer deadline")
                    self._req.timeout = rem

        def __getattr__(self, name):
            return getattr(self._fp, name)

    class _DeadlineHTTPHandler(urllib.request.HTTPHandler):
        def http_open(self, req):
            dl = getattr(req, "_studio_deadline", None)
            if dl is not None:
                rem = dl - time.monotonic()
                if rem <= 0:
                    raise StudioError(f"request to {redact_url(req.full_url)} exceeded total transfer deadline")
                req.timeout = rem
            return self.do_open(_deadline_conn_factory(http.client.HTTPConnection, dl), req)

    class _DeadlineHTTPSHandler(urllib.request.HTTPSHandler):
        def https_open(self, req):
            dl = getattr(req, "_studio_deadline", None)
            if dl is not None:
                rem = dl - time.monotonic()
                if rem <= 0:
                    raise StudioError(f"request to {redact_url(req.full_url)} exceeded total transfer deadline")
                req.timeout = rem
            return self.do_open(_deadline_conn_factory(http.client.HTTPSConnection, dl), req, context=self._context)

    class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            if not allow_redirects:
                raise HttpStatusError(code, f"unexpected HTTP {code} redirect from {redact_url(req.full_url)}")
            resolved = urllib.parse.urljoin(req.full_url, newurl)
            validate_url(resolved, allow_loopback_http=allow_loopback_http, what="redirect URL")
            new = super().redirect_request(req, fp, code, msg, headers, resolved)
            if new is not None:
                dl = getattr(req, "_studio_deadline", None)
                if dl is not None:
                    rem = dl - time.monotonic()
                    if rem <= 0:
                        raise StudioError(f"redirect from {redact_url(req.full_url)} exceeded total transfer deadline")
                    new._studio_deadline = dl
                    new.timeout = rem
            return new

        def http_error_302(self, req, fp, code, msg, headers):
            if not allow_redirects:
                try:
                    fp.close()
                except Exception:
                    pass
                raise HttpStatusError(code, f"unexpected HTTP {code} redirect from {redact_url(req.full_url)}")
            dl = getattr(req, "_studio_deadline", None)
            if dl is not None:
                rem = dl - time.monotonic()
                if rem <= 0:
                    raise StudioError(f"redirect from {redact_url(req.full_url)} exceeded total transfer deadline")
                req.timeout = rem
            return super().http_error_302(req, _BoundedDrainFp(fp, deadline=dl, req=req), code, msg, headers)

        http_error_301 = http_error_303 = http_error_307 = http_error_308 = http_error_302

    return urllib.request.build_opener(_DeadlineHTTPHandler(), _DeadlineHTTPSHandler(), _SafeRedirectHandler())


def _set_response_timeout(resp, seconds):
    cur = resp
    for _ in range(4):
        if cur is None:
            break
        raw = getattr(cur, "raw", None)
        sock = getattr(raw, "_sock", None) if raw is not None else getattr(cur, "_sock", None)
        if sock is not None and hasattr(sock, "settimeout"):
            sock.settimeout(seconds)
            return
        cur = getattr(cur, "fp", None)


def http_stream_to_handle(opener, url, out_f, *, allow_loopback_http, method="GET", headers=None, data=None,
                          timeout=30, max_bytes=HTTP_MAX_ASSET_BYTES, expected_md5=None,
                          require_framing=False, what="HTTP request"):
    validate_url(url, allow_loopback_http=allow_loopback_http, what=what)
    safe = redact_url(url)
    req_headers = {"User-Agent": HTTP_USER_AGENT}
    if headers:
        req_headers.update(headers)
    req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
    h = hashlib.md5() if expected_md5 is not None else None
    deadline = time.monotonic() + float(timeout)
    req._studio_deadline = deadline
    try:
        with opener.open(req, timeout=timeout) as resp:
            if time.monotonic() > deadline:
                raise StudioError(f"{what} from {safe} exceeded total transfer deadline ({timeout}s)")
            status = getattr(resp, "status", None)
            if status is not None and status != 200:
                raise HttpStatusError(status, f"{what} returned HTTP {status} for {safe}; full HTTP 200 response required")
            final_url = resp.geturl()
            if final_url:
                validate_url(final_url, allow_loopback_http=allow_loopback_http, what=f"final {what}")
            expected_len = expected_content_length(resp, what)
            if expected_len is not None and expected_len > max_bytes:
                raise StudioError(f"{what} from {safe} declared {expected_len} bytes, exceeding {max_bytes}-byte limit")
            if require_framing and expected_md5 is None and expected_len is None and not getattr(resp, "chunked", False):
                raise StudioError(
                    f"{what} from {safe} has no Content-Length, chunked framing, or MD5; refusing unverified transfer"
                )
            total = 0
            read_chunk = resp.read1 if hasattr(resp, "read1") else resp.read
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise StudioError(f"{what} from {safe} exceeded total transfer deadline ({timeout}s)")
                _set_response_timeout(resp, remaining)
                buf = read_chunk(HTTP_CHUNK_BYTES)
                if time.monotonic() > deadline:
                    raise StudioError(f"{what} from {safe} exceeded total transfer deadline ({timeout}s)")
                if not buf:
                    break
                total += len(buf)
                if total > max_bytes:
                    raise StudioError(f"{what} from {safe} exceeded {max_bytes}-byte response limit")
                out_f.write(buf)
                if h is not None:
                    h.update(buf)
            if expected_len is not None and total != expected_len:
                raise StudioError(f"incomplete transfer for {what} from {safe}: expected {expected_len} bytes, got {total}")
            if getattr(resp, "length", None) not in (None, 0):
                raise StudioError(f"incomplete transfer for {what} from {safe}")
    except StudioError:
        raise
    except urllib.error.HTTPError as e:
        raise HttpStatusError(e.code, f"{what} failed with HTTP {e.code} for {safe}")
    except (urllib.error.URLError, http.client.HTTPException, OSError) as e:
        raise StudioError(f"{what} failed for {safe}: {http_error_detail(e)}")
    if h is not None and h.hexdigest() != expected_md5:
        raise StudioError(f"checksum mismatch for {what}: expected md5 {expected_md5}, got {h.hexdigest()}")


def http_request_bytes(opener, url, *, allow_loopback_http, method="GET", headers=None, data=None,
                       timeout=30, max_bytes=HTTP_MAX_RESPONSE_BYTES, what="HTTP request"):
    buf = io.BytesIO()
    http_stream_to_handle(
        opener, url, buf, allow_loopback_http=allow_loopback_http, method=method,
        headers=headers, data=data, timeout=timeout, max_bytes=max_bytes, what=what,
    )
    return buf.getvalue()


MAX_USD_AMOUNT = decimal.Decimal("1000000000")
MAX_USD_STR_LEN = 64


def usd_to_micro(usd, *, rounding="floor"):
    if isinstance(usd, bool):
        raise StudioError(f"invalid USD amount {usd!r}")
    if isinstance(usd, str):
        if len(usd) > MAX_USD_STR_LEN:
            raise StudioError(f"invalid USD amount {usd!r}")
        raw = usd.strip()
        if not raw:
            raise StudioError(f"invalid USD amount {usd!r}")
        try:
            dec = decimal.Decimal(raw)
        except decimal.InvalidOperation:
            raise StudioError(f"invalid USD amount {usd!r}")
    elif isinstance(usd, decimal.Decimal):
        dec = usd
    elif _is_num(usd):
        dec = decimal.Decimal(str(usd))
    else:
        raise StudioError(f"invalid USD amount {usd!r}")
    if not dec.is_finite() or dec < 0 or dec > MAX_USD_AMOUNT:
        raise StudioError(f"invalid USD amount {usd!r}")
    if rounding == "floor":
        mode = decimal.ROUND_FLOOR
    elif rounding == "ceil":
        mode = decimal.ROUND_CEILING
    else:
        raise StudioError(f"unsupported rounding mode {rounding!r}")
    try:
        with decimal.localcontext() as ctx:
            ctx.prec = max(28, len(dec.as_tuple().digits) + 12)
            ctx.rounding = mode
            scaled = dec * decimal.Decimal(USD_SCALE)
            return int(scaled.to_integral_value(rounding=mode))
    except (decimal.InvalidOperation, decimal.Overflow, ValueError):
        raise StudioError(f"invalid USD amount {usd!r}")


def micro_to_usd(micro):
    return round(int(micro) / float(USD_SCALE), 6)


RESERVED_STILL_LEAF_PREFIXES = ("delivery-", "ship-")
STILL_REF_ROOTS = ("refs", "stills")
STILL_PROMPT_FILE_ROOTS = ("stills", "prompts")
STILL_PROMPT_FILE_EXTS = (".txt", ".md")
STILL_PROMPT_MAX_BYTES = 32 * 1024
STILL_FORBIDDEN_PROMPT_MARKERS = ("<svg", "%pdf-", "data:image/")


def validate_still_ref_rel(ref_rel, *, what="--ref"):
    if not isinstance(ref_rel, str) or not ref_rel.strip():
        raise StudioError(f"{what} must be a non-empty project-relative image path")
    ext = os.path.splitext(ref_rel)[1].lower()
    if ext in PRINT_FLAT_EXTS:
        raise StudioError(
            f"{what} {ref_rel!r} is a raw print/vector flat ({ext}); never upload raw print flats to an external AI "
            "model. Render locally onto a raster photo or apply typography locally with optical_lock.py."
        )
    parts = _check_media_rel(ref_rel, "image", what=what)
    if parts[0] not in STILL_REF_ROOTS:
        raise StudioError(f"{what} {ref_rel!r} must live under {STILL_REF_ROOTS}")
    return ref_rel


def validate_still_prompt_file_rel(prompt_rel, *, what="--prompt-file"):
    parts = check_rel(prompt_rel, what=what)
    ext = os.path.splitext(prompt_rel)[1].lower()
    if ext in PRINT_FLAT_EXTS:
        raise StudioError(f"{what} {prompt_rel!r} has raw print/vector extension {ext}; refused")
    if parts[0] not in STILL_PROMPT_FILE_ROOTS or ext not in STILL_PROMPT_FILE_EXTS:
        raise StudioError(f"{what} {prompt_rel!r} must be a .txt or .md file under {STILL_PROMPT_FILE_ROOTS}")
    return prompt_rel


def validate_still_prompt_text(prompt, *, what="prompt"):
    if not isinstance(prompt, str) or not prompt.strip():
        raise StudioError(f"{what} must be non-empty")
    if len(prompt.encode("utf-8")) > STILL_PROMPT_MAX_BYTES:
        raise StudioError(f"{what} exceeds {STILL_PROMPT_MAX_BYTES}-byte limit")
    low = prompt.lower()
    if any(marker in low for marker in STILL_FORBIDDEN_PROMPT_MARKERS):
        raise StudioError(f"{what} contains embedded artwork/data-URI markup; refused")
    return prompt.strip()


def check_still_output_namespace(rel_path, what="--out"):
    parts = check_rel(rel_path, what)
    for seg in parts:
        if seg == "spend_log.jsonl" or seg.startswith(RESERVED_STILL_LEAF_PREFIXES):
            raise StudioError(f"{what} {rel_path!r} uses a reserved delivery/ledger path component {seg!r}")
    return parts


def _paths_overlap(parts_a, parts_b):
    n = min(len(parts_a), len(parts_b))
    return tuple(parts_a[:n]) == tuple(parts_b[:n])


def _read_regular_file_at_fd(dir_fd, name, display_rel, what):
    """Read a regular UTF-8 file relative to dir_fd without following symlinks or blocking on FIFOs."""
    try:
        fd = _openat2_beneath(dir_fd, name, _FILE_OPEN_RO)
        if fd is None:
            fd = os.open(name, _FILE_OPEN_RO, dir_fd=dir_fd)
    except FileNotFoundError:
        return None
    except OSError as e:
        if e.errno in (errno.ELOOP, errno.ENOTDIR, errno.EISDIR, errno.EXDEV):
            raise StudioError(f"{what} {display_rel!r} must be a regular file inside the project ({e.strerror})")
        raise StudioError(f"cannot open {what} {display_rel!r}: {e.strerror}")
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise StudioError(f"{what} {display_rel!r} must be a regular file")
        with os.fdopen(fd, "r", encoding="utf-8") as f:
            fd = None
            return f.read()
    finally:
        if fd is not None:
            os.close(fd)


def _load_manifest_from_fd(root_fd):
    raw = _read_regular_file_at_fd(root_fd, MANIFEST_REL, MANIFEST_REL, "manifest")
    if raw is None:
        return None
    try:
        m = json.loads(raw)
    except json.JSONDecodeError as e:
        raise StudioError(f"invalid JSON in {MANIFEST_REL}: {e}")
    if not isinstance(m, dict):
        raise StudioError(f"{MANIFEST_REL} must be a JSON object")
    errs = validate_manifest(m)
    if errs:
        raise StudioError("invalid manifest.json:\n  - " + "\n  - ".join(errs))
    return m


def _assert_no_active_still_reservation_locked(
    project_dir, manifest, out_rel, *, what="--out", exclude_reservation_id=None, root_fd=None
):
    assert_not_nested_project(project_dir, what="project")
    out_parts = check_rel(out_rel, what)
    entries = _read_spend_entries_locked(project_dir, manifest, root_fd=root_fd)
    for e in entries:
        if e.get("status") != "reserved":
            continue
        if exclude_reservation_id is not None and e.get("reservation_id") == exclude_reservation_id:
            continue
        reserved_paths = []
        res_path = e.get("out_path")
        if isinstance(res_path, str):
            reserved_paths.append(res_path)
        extra_paths = e.get("extra_out_paths")
        if isinstance(extra_paths, list):
            reserved_paths.extend(p for p in extra_paths if isinstance(p, str))
        for rp in reserved_paths:
            if not rel_path_error(rp):
                res_parts = check_rel(rp, "reserved out_path")
                if _paths_overlap(out_parts, res_parts):
                    raise StudioError(
                        f"{what} {out_rel!r} conflicts with in-flight reserved generation path {rp!r}; wait or use a new path"
                    )


def _check_project_output_unreserved_locked(
    project_dir, rel_path, *, what="output", exclude_reservation_id=None, root_fd=None
):
    if rel_path in (MANIFEST_REL, SPEND_LOG_REL):
        return
    own_root = None
    if root_fd is None:
        own_root = _open_project_root_fd(project_dir)
        use_root = own_root
    else:
        use_root = root_fd
    try:
        manifest = _load_manifest_from_fd(use_root)
        if manifest is None:
            return
        if manifest.get("stills_spend_count", 0) == 0:
            try:
                stills_fd = _openat2_beneath(use_root, "stills", _DIR_OPEN_FLAGS)
                if stills_fd is None:
                    stills_fd = os.open("stills", _DIR_OPEN_FLAGS, dir_fd=use_root)
            except FileNotFoundError:
                return
            except OSError as e:
                raise StudioError(f"stills/ cannot be opened ({e.strerror})")
            try:
                if _lstat_leaf_fd(stills_fd, "spend_log.jsonl", SPEND_LOG_REL, "spend log") is None:
                    return
            finally:
                os.close(stills_fd)
        _assert_no_active_still_reservation_locked(
            project_dir, manifest, rel_path, what=what, exclude_reservation_id=exclude_reservation_id, root_fd=use_root
        )
    finally:
        if own_root is not None:
            os.close(own_root)


def _canonicalize_with_nonexistent_tail(target_path):
    cur = os.path.abspath(target_path)
    tail = []
    while not os.path.lexists(cur):
        parent = os.path.dirname(cur)
        if parent == cur:
            break
        tail.append(os.path.basename(cur))
        cur = parent
    base = os.path.realpath(cur)
    return os.path.join(base, *reversed(tail)) if tail else base


def _lstat_project_marker(cur_fd, cur_dir, name):
    try:
        return os.lstat(name, dir_fd=cur_fd) if cur_fd is not None else os.lstat(os.path.join(cur_dir, name))
    except (FileNotFoundError, NotADirectoryError):
        return None
    except OSError as e:
        raise StudioError(f"cannot inspect studio project marker {os.path.join(cur_dir, name)!r}: {e.strerror}")


def _scan_ancestor_projects(start_dir, canonical_target):
    """Walk start_dir up to / and return outermost-to-innermost [(dir, rel, (dev, ino)), ...]."""
    found = []
    cur = start_dir
    while True:
        cur_fd = None
        missing = False
        try:
            cur_fd = os.open(cur, _DIR_OPEN_FLAGS)
        except OSError as e:
            if e.errno in (errno.ENOENT, errno.ENOTDIR):
                missing = True
            elif e.errno not in (errno.EACCES, errno.EPERM):
                raise StudioError(f"cannot inspect ancestor directory {cur!r}: {e.strerror}")
        if not missing:
            try:
                dir_st = os.fstat(cur_fd) if cur_fd is not None else os.lstat(cur)
                m_st = _lstat_project_marker(cur_fd, cur, MANIFEST_REL)
                s_st = _lstat_project_marker(cur_fd, cur, "stills")
            except StudioError:
                raise
            except OSError as e:
                raise StudioError(f"cannot inspect ancestor directory {cur!r}: {e.strerror}")
            finally:
                if cur_fd is not None:
                    os.close(cur_fd)
            if m_st is not None and s_st is not None and stat.S_ISREG(m_st.st_mode) and stat.S_ISDIR(s_st.st_mode):
                rel = os.path.relpath(canonical_target, cur).replace(os.sep, "/")
                found.append((cur, rel, (dir_st.st_dev, dir_st.st_ino)))
        parent = os.path.dirname(cur)
        if parent == cur:
            break
        cur = parent
    found.reverse()
    return found


def find_ancestor_studio_projects(target_path):
    """Return (canonical_target, [(ancestor_root, rel_path), ...]) outermost to innermost."""
    canon = _canonicalize_with_nonexistent_tail(target_path)
    return canon, [(anc, rel) for anc, rel, _id in _scan_ancestor_projects(os.path.dirname(canon), canon)]


def assert_not_nested_project(target_path, *, what="project"):
    _canon, ancestors = find_ancestor_studio_projects(target_path)
    if ancestors:
        raise StudioError(
            f"{what} {target_path!r} lies inside existing studio project {ancestors[0][0]!r}; nested studio projects are not allowed"
        )


def assert_still_output_unreserved_locked(
    project_dir, manifest, out_rel, *, what="--out", exclude_reservation_id=None, root_fd=None
):
    check_still_output_namespace(out_rel, what=what)
    _assert_no_active_still_reservation_locked(
        project_dir, manifest, out_rel, what=what, exclude_reservation_id=exclude_reservation_id, root_fd=root_fd
    )


def approved_stills_cap_micro(manifest):
    ap = manifest.get("approvals", {}).get("stills_spend")
    if not isinstance(ap, dict):
        raise StudioError(
            "no stills spend approval recorded in manifest.json; run gate.py approve-stills-spend before any paid still call"
        )
    est = ap.get("estimated_usd")
    cap = ap.get("cap_usd")
    if not (_is_num(est) and est > 0 and _is_num(cap) and cap > 0):
        raise StudioError("manifest.json approvals.stills_spend has invalid estimated_usd or cap_usd")
    cap_micro = min(usd_to_micro(est, rounding="floor"), usd_to_micro(cap, rounding="floor"))
    if cap_micro <= 0:
        raise StudioError("manifest.json approvals.stills_spend floors to zero micro-USD")
    return cap_micro


def verify_approved_still_inputs(manifest, *, ref_digests=(), prompt_file_digest=None):
    asi = manifest.get("approved_still_inputs") or {}
    approved_refs = {(e["path"], e["sha256"]) for e in asi.get("refs", [])}
    for rel, sha in ref_digests:
        if (rel, sha) not in approved_refs:
            raise StudioError(
                f"--ref {rel!r} ({sha[:8]}) is not approved for outbound generation; confirm it is a product/scene "
                f"photo (never print-ready artwork) and run gate.py approve-still-inputs --ref {rel}={sha} first"
            )
    if prompt_file_digest is not None:
        pf_rel, pf_sha = prompt_file_digest
        approved_prompts = {(e["path"], e["sha256"]) for e in asi.get("prompt_files", [])}
        if (pf_rel, pf_sha) not in approved_prompts:
            raise StudioError(
                f"--prompt-file {pf_rel!r} ({pf_sha[:8]}) is not approved for outbound generation; "
                f"run gate.py approve-still-inputs --prompt-file {pf_rel}={pf_sha} first"
            )


def _read_spend_entries_locked(project_dir, manifest, *, root_fd=None):
    expected_count = manifest.get("stills_spend_count", 0)
    own_root = None
    if root_fd is None:
        own_root = _open_project_root_fd(project_dir)
        use_root = own_root
    else:
        use_root = root_fd
    try:
        try:
            stills_fd = _openat2_beneath(use_root, "stills", _DIR_OPEN_FLAGS)
            if stills_fd is None:
                stills_fd = os.open("stills", _DIR_OPEN_FLAGS, dir_fd=use_root)
        except OSError as e:
            raise StudioError(f"stills/ cannot be opened ({e.strerror})")
        try:
            text = _read_regular_file_at_fd(stills_fd, "spend_log.jsonl", SPEND_LOG_REL, "spend log")
        finally:
            os.close(stills_fd)
    finally:
        if own_root is not None:
            os.close(own_root)
    if text is None:
        if expected_count > 0:
            raise StudioError(
                f"{SPEND_LOG_REL} is missing while manifest.json records {expected_count} spend entries; refusing to reset spend"
            )
        return []
    entries = []
    for idx, line in enumerate(text.splitlines(), 1):
        s = line.strip()
        if not s:
            continue
        try:
            rec = json.loads(s)
        except json.JSONDecodeError as e:
            raise StudioError(f"{SPEND_LOG_REL} line {idx} is invalid JSON: {e}")
        if not isinstance(rec, dict):
            raise StudioError(f"{SPEND_LOG_REL} line {idx} must be a JSON object")
        entries.append(rec)
    if len(entries) < expected_count:
        raise StudioError(
            f"{SPEND_LOG_REL} has {len(entries)} entries, fewer than manifest.json stills_spend_count ({expected_count}); refusing truncated ledger"
        )
    return entries


def _spend_entry_micro(rec):
    status = rec.get("status")
    if status == "released":
        val = rec.get("actual_micro_usd", 0)
    elif status == "reserved":
        val = rec.get("estimated_micro_usd")
    elif status in ("committed", "ambiguous"):
        val = rec.get("actual_micro_usd", rec.get("estimated_micro_usd"))
    else:
        raise StudioError(f"unknown spend log status {status!r} in {SPEND_LOG_REL}")
    if not isinstance(val, int) or isinstance(val, bool) or val < 0:
        raise StudioError(f"invalid micro-USD value {val!r} in {SPEND_LOG_REL}")
    return val


def is_unresolved_still_spend_entry(rec):
    """True when a spend-log row's measured cost is unresolved and must block further spend."""
    if rec.get("model") != "gemini-nano-banana-3":
        return False
    st = rec.get("status")
    if st in ("reserved", "ambiguous"):
        return True
    return st == "committed" and rec.get("usage_measured") is not True and not isinstance(rec.get("reconciled"), dict)


def assert_no_unresolved_still_spend(entries, *, action="paid still"):
    """Fail closed if any spend-log entry has unverified measured spend."""
    for e in entries:
        if is_unresolved_still_spend_entry(e):
            st = e.get("status")
            rid = e.get("reservation_id") or "<unknown>"
            raise StudioError(
                f"{action} blocked: unresolved {st} gemini-nano-banana-3 reservation {rid!r} "
                f"in {SPEND_LOG_REL} has unverified measured spend; reconcile with "
                "`gate.py reconcile-still-spend` using provider billing evidence before continuing"
            )


def read_spend_total_micro(project_dir):
    """Return conservative micro-USD sum (committed + ambiguous + active reservations) under project_lock."""
    with project_lock(project_dir) as lock_fd:
        manifest = _load_manifest_from_fd(lock_fd)
        if manifest is None:
            raise StudioError(f"{MANIFEST_REL} not found in {project_dir}")
        entries = _read_spend_entries_locked(project_dir, manifest, root_fd=lock_fd)
        return sum(_spend_entry_micro(e) for e in entries)


def read_resolved_spend_total_micro(project_dir, *, action="production start"):
    """Return micro-USD spend total after failing closed on any unresolved still-spend entry."""
    with project_lock(project_dir) as lock_fd:
        manifest = _load_manifest_from_fd(lock_fd)
        if manifest is None:
            raise StudioError(f"{MANIFEST_REL} not found in {project_dir}")
        entries = _read_spend_entries_locked(project_dir, manifest, root_fd=lock_fd)
        assert_no_unresolved_still_spend(entries, action=action)
        return sum(_spend_entry_micro(e) for e in entries)


def read_spend_total(project_dir):
    return micro_to_usd(read_spend_total_micro(project_dir))


def check_still_output_slot_readonly_locked(project_dir, rel_path, *, overwrite, what="--out", root_fd=None):
    parts = check_rel(rel_path, what)
    try:
        parent_fd = _walk_dir_fd(project_dir, parts[:-1], create=False, rel_display=rel_path, what=what, root_fd=root_fd)
    except StudioError as e:
        if "not found:" in str(e):
            return
        raise
    try:
        _assert_fd_in_project(parent_fd, project_dir, parts[:-1], what, root_fd=root_fd)
        st = _lstat_leaf_fd(parent_fd, parts[-1], rel_path, what)
        if not overwrite and st is not None:
            raise StudioError(f"{what} {rel_path!r} already exists; pass --overwrite or use a new filename")
    finally:
        os.close(parent_fd)


def preflight_still_spend_locked(
    project_dir,
    *,
    cost_micro_usd,
    out_rel,
    allow_overwrite=False,
    ref_digests=(),
    prompt_file_digest=None,
    extra_out_paths=(),
    request_digest=None,
    root_fd,
):
    if not isinstance(cost_micro_usd, int) or isinstance(cost_micro_usd, bool) or cost_micro_usd <= 0:
        raise StudioError(f"cost_micro_usd must be a positive integer (got {cost_micro_usd!r})")
    manifest = _load_manifest_from_fd(root_fd)
    if manifest is None:
        raise StudioError(f"{MANIFEST_REL} not found in {project_dir}")
    cap_micro = approved_stills_cap_micro(manifest)
    verify_approved_still_inputs(manifest, ref_digests=ref_digests, prompt_file_digest=prompt_file_digest)
    assert_not_nested_project(project_dir, what="project")
    entries = _read_spend_entries_locked(project_dir, manifest, root_fd=root_fd)
    if request_digest is not None:
        is_v2 = isinstance(request_digest, str) and request_digest.startswith("v2:")
        for e in entries:
            st = e.get("status")
            if st not in ("reserved", "ambiguous"):
                continue
            existing_dig = e.get("request_digest")
            if existing_dig == request_digest:
                rid = e.get("reservation_id") or "<unknown>"
                raise StudioError(
                    f"duplicate render blocked: identical request matches unresolved {st} reservation {rid!r} "
                    f"in {SPEND_LOG_REL}; reconcile whether the prior call billed or produced output before resubmitting"
                )
            is_legacy_str = isinstance(existing_dig, str) and not existing_dig.startswith("v2:")
            is_legacy_modal = (
                not isinstance(existing_dig, str)
                and isinstance(e.get("model"), str)
                and e["model"].startswith("modal-blender-")
            )
            if is_v2 and (is_legacy_str or is_legacy_modal):
                rid = e.get("reservation_id") or "<unknown>"
                raise StudioError(
                    f"unresolved legacy {st} reservation {rid!r} in {SPEND_LOG_REL} uses a pre-canonical request digest "
                    "and cannot be proven distinct; reconcile that reservation before dispatching another render"
                )
    slot_specs = [(out_rel, "--out")]
    for idx, extra_rel in enumerate(extra_out_paths):
        slot_specs.append((extra_rel, "--meta-out" if idx == 0 else f"extra_out[{idx}]"))
    checked_parts = []
    for ref_rel, _ref_sha in ref_digests:
        if isinstance(ref_rel, str) and ref_rel.splitlines() != [ref_rel]:
            raise StudioError(f"--ref: {ref_rel!r} contains a line separator")
    for rel, what in slot_specs:
        if isinstance(rel, str) and rel.splitlines() != [rel]:
            raise StudioError(f"{what}: {rel!r} contains a line separator")
        parts = check_rel(rel, what)
        for prev_parts, prev_what in checked_parts:
            if _paths_overlap(parts, prev_parts):
                raise StudioError(f"{what} {rel!r} must not overlap {prev_what}")
        checked_parts.append((parts, what))
        assert_still_output_unreserved_locked(project_dir, manifest, rel, what=what, root_fd=root_fd)
        check_still_output_slot_readonly_locked(project_dir, rel, overwrite=allow_overwrite, what=what, root_fd=root_fd)
    current_micro = sum(_spend_entry_micro(e) for e in entries)
    if current_micro + cost_micro_usd > cap_micro:
        raise StudioError(
            f"paid still blocked by spend cap: existing ${micro_to_usd(current_micro):.4f} + call cost "
            f"${micro_to_usd(cost_micro_usd):.4f} = ${micro_to_usd(current_micro + cost_micro_usd):.4f} "
            f"exceeds approved cap ${micro_to_usd(cap_micro):.2f}. Record a revised estimate first (SKILL.md, Spending line)."
        )
    assert_no_unresolved_still_spend(entries, action="paid still")
    return manifest, entries, current_micro, cap_micro


def preflight_still_spend(
    project_dir,
    *,
    cost_micro_usd,
    out_rel,
    allow_overwrite=False,
    ref_digests=(),
    prompt_file_digest=None,
    extra_out_paths=(),
    request_digest=None,
):
    """Read-only preflight sharing the exact lock, cap, digest, and output-slot checks of reserve_still_spend."""
    with project_lock(project_dir) as lock_fd:
        _manifest, _entries, current_micro, cap_micro = preflight_still_spend_locked(
            project_dir,
            cost_micro_usd=cost_micro_usd,
            out_rel=out_rel,
            allow_overwrite=allow_overwrite,
            ref_digests=ref_digests,
            prompt_file_digest=prompt_file_digest,
            extra_out_paths=extra_out_paths,
            request_digest=request_digest,
            root_fd=lock_fd,
        )
        return current_micro, cap_micro


def _check_printable_ascii(val, what):
    if not isinstance(val, str):
        raise StudioError(f"{what} must be a string")
    if any(ord(ch) < 0x20 or ord(ch) > 0x7E for ch in val):
        raise StudioError(f"{what} must contain only printable ASCII characters")
    return val.strip()


def reserve_still_spend(
    project_dir,
    *,
    cost_micro_usd,
    model,
    out_rel,
    aspect_ratio,
    image_size,
    allow_overwrite=False,
    ref_digests=(),
    prompt_file_digest=None,
    extra_out_paths=(),
    request_digest=None,
    extra=None,
):
    """Atomically verify live manifest approval, approved inputs, cap, and output slot under project_lock."""
    with project_lock(project_dir) as lock_fd:
        manifest, entries, current_micro, cap_micro = preflight_still_spend_locked(
            project_dir,
            cost_micro_usd=cost_micro_usd,
            out_rel=out_rel,
            allow_overwrite=allow_overwrite,
            ref_digests=ref_digests,
            prompt_file_digest=prompt_file_digest,
            extra_out_paths=extra_out_paths,
            request_digest=request_digest,
            root_fd=lock_fd,
        )
        slot_specs = [(out_rel, "--out")]
        for idx, extra_rel in enumerate(extra_out_paths):
            slot_specs.append((extra_rel, "--meta-out" if idx == 0 else f"extra_out[{idx}]"))
        for rel, what in slot_specs:
            _, target_abs = write_target(project_dir, rel, what=what)
            if not allow_overwrite and os.path.lexists(target_abs):
                raise StudioError(f"{what} {rel!r} already exists; pass --overwrite or use a new filename")
        rid = "res-" + secrets.token_hex(8)
        entry = {
            "reservation_id": rid,
            "status": "reserved",
            "ts_utc": utc_now(),
            "model": model,
            "out_path": out_rel,
            "aspect_ratio": aspect_ratio,
            "image_size": image_size,
            "estimated_micro_usd": cost_micro_usd,
            "cap_micro_usd": cap_micro,
            "estimated_usd": micro_to_usd(cost_micro_usd),
            "cap_usd": micro_to_usd(cap_micro),
        }
        if extra:
            for k, v in extra.items():
                if k not in entry:
                    entry[k] = v
        if extra_out_paths:
            entry["extra_out_paths"] = list(extra_out_paths)
        if request_digest is not None:
            entry["request_digest"] = request_digest
        prev_entries = list(entries)
        prev_manifest = json.loads(json.dumps(manifest))
        entries.append(entry)
        manifest["stills_spend_count"] = len(entries)
        errs = validate_manifest(manifest)
        if errs:
            raise StudioError("refusing to write invalid manifest:\n  - " + "\n  - ".join(errs))
        prev_payload = "".join(json.dumps(e, ensure_ascii=False) + "\n" for e in prev_entries)
        payload = "".join(json.dumps(e, ensure_ascii=False) + "\n" for e in entries)
        try:
            safe_write_text(project_dir, SPEND_LOG_REL, payload, what="spend log", fsync=True)
        except BaseException as log_exc:
            try:
                safe_write_text(project_dir, SPEND_LOG_REL, prev_payload, what="spend log", fsync=True)
            except BaseException as rb_exc:
                raise StudioError(
                    f"failed writing {SPEND_LOG_REL} for pre-dispatch reservation {rid} ({log_exc}); "
                    f"rollback also failed ({rb_exc}). Reconcile {rid} before retrying."
                ) from log_exc
            raise StudioError(
                f"failed writing {SPEND_LOG_REL} for pre-dispatch reservation {rid} ({log_exc}); "
                f"rolled back cleanly (no request sent)."
            ) from log_exc
        try:
            safe_save_json(project_dir, MANIFEST_REL, manifest, fsync=True)
        except BaseException as save_exc:
            # Restore manifest before removing the new ledger row so a post-rename fsync failure cannot leave manifest_count > len(entries).
            try:
                safe_save_json(project_dir, MANIFEST_REL, prev_manifest, fsync=True)
            except BaseException as mrb_exc:
                raise StudioError(
                    f"failed updating {MANIFEST_REL} after reserving {rid} ({save_exc}); "
                    f"could not restore {MANIFEST_REL} ({mrb_exc}), so conservative row {rid} was kept in "
                    f"{SPEND_LOG_REL} to preserve ledger readability. Reconcile {rid} before retrying."
                ) from save_exc
            try:
                safe_write_text(project_dir, SPEND_LOG_REL, prev_payload, what="spend log", fsync=True)
            except BaseException as rb_exc:
                raise StudioError(
                    f"failed updating {MANIFEST_REL} after reserving {rid} ({save_exc}); "
                    f"restored {MANIFEST_REL} but rollback of {SPEND_LOG_REL} failed ({rb_exc}). "
                    f"Reconcile {rid} before retrying."
                ) from save_exc
            raise StudioError(
                f"failed updating {MANIFEST_REL} for pre-dispatch reservation {rid} ({save_exc}); "
                f"rolled back {MANIFEST_REL} and {SPEND_LOG_REL} cleanly (no request sent)."
            ) from save_exc
        return rid, current_micro, cap_micro


def raise_still_reservation(project_dir, reservation_id, *, cost_micro_usd, extra=None):
    """Raise a reserved spend entry's cost monotonically with fsync."""
    if not isinstance(cost_micro_usd, int) or isinstance(cost_micro_usd, bool) or cost_micro_usd <= 0:
        raise StudioError(f"cost_micro_usd must be a positive integer (got {cost_micro_usd!r})")
    with project_lock(project_dir) as lock_fd:
        manifest = _load_manifest_from_fd(lock_fd)
        if manifest is None:
            raise StudioError(f"{MANIFEST_REL} not found in {project_dir}")
        entries = _read_spend_entries_locked(project_dir, manifest, root_fd=lock_fd)
        target_entry = None
        for e in entries:
            if e.get("reservation_id") == reservation_id:
                target_entry = e
                break
        if target_entry is None:
            raise StudioError(f"spend reservation {reservation_id!r} not found in {SPEND_LOG_REL}")
        if target_entry.get("status") != "reserved":
            raise StudioError(f"refusing to raise non-reserved spend entry {reservation_id!r}")
        existing = _spend_entry_micro(target_entry)
        if cost_micro_usd <= existing:
            return sum(_spend_entry_micro(e) for e in entries)
        if isinstance(extra, dict):
            for k in ("response_id", "measured_micro_usd", "measured_usd"):
                if k in extra:
                    target_entry[k] = extra[k]
        target_entry["estimated_micro_usd"] = cost_micro_usd
        target_entry["estimated_usd"] = micro_to_usd(cost_micro_usd)
        payload = "".join(json.dumps(e, ensure_ascii=False) + "\n" for e in entries)
        safe_write_text(project_dir, SPEND_LOG_REL, payload, what="spend log", fsync=True)
        return sum(_spend_entry_micro(e) for e in entries)


def finalize_still_spend(project_dir, reservation_id, *, status, actual_micro_usd, extra=None):
    """Update a reserved spend entry to 'committed', 'released', or 'ambiguous' atomically with fsync."""
    if status not in ("committed", "released", "ambiguous"):
        raise StudioError(f"invalid final spend status {status!r}")
    if not isinstance(actual_micro_usd, int) or isinstance(actual_micro_usd, bool) or actual_micro_usd < 0:
        raise StudioError(f"actual_micro_usd must be a non-negative integer (got {actual_micro_usd!r})")
    if status == "released" and actual_micro_usd != 0:
        raise StudioError("released spend entry must have actual_micro_usd == 0")
    with project_lock(project_dir) as lock_fd:
        manifest = _load_manifest_from_fd(lock_fd)
        if manifest is None:
            raise StudioError(f"{MANIFEST_REL} not found in {project_dir}")
        entries = _read_spend_entries_locked(project_dir, manifest, root_fd=lock_fd)
        target_entry = None
        for e in entries:
            if e.get("reservation_id") == reservation_id:
                target_entry = e
                break
        if target_entry is None:
            raise StudioError(f"spend reservation {reservation_id!r} not found in {SPEND_LOG_REL}")
        if target_entry.get("status") == "committed" and status != "committed":
            raise StudioError(
                f"refusing to downgrade committed spend reservation {reservation_id!r} to {status!r}"
            )
        reconciled_rec = target_entry.get("reconciled")
        if isinstance(reconciled_rec, dict):
            actual_micro_usd = max(_spend_entry_micro(target_entry), actual_micro_usd)
        target_entry["status"] = status
        target_entry["actual_micro_usd"] = actual_micro_usd
        target_entry["actual_usd"] = micro_to_usd(actual_micro_usd)
        target_entry["finished_at"] = utc_now()
        if extra:
            for k, v in extra.items():
                if isinstance(reconciled_rec, dict) and k in ("reconciled", "status", "actual_micro_usd", "actual_usd"):
                    continue
                target_entry[k] = v
        total_micro = sum(_spend_entry_micro(e) for e in entries)
        target_entry["cumulative_micro_usd"] = total_micro
        target_entry["cumulative_usd"] = micro_to_usd(total_micro)
        payload = "".join(json.dumps(e, ensure_ascii=False) + "\n" for e in entries)
        safe_write_text(project_dir, SPEND_LOG_REL, payload, what="spend log", fsync=True)
        return total_micro


def reconcile_still_spend(project_dir, reservation_id, *, actual_micro_usd, by, note="", ref=""):
    """Reconcile an unresolved still-spend entry from provider billing evidence without lowering spend."""
    if not _nonempty_str(reservation_id):
        raise StudioError("--reservation must name a reservation_id from stills/spend_log.jsonl")
    clean_by = _check_printable_ascii(by, "--by")
    if not clean_by:
        raise StudioError("--by must name the human who approved this spend reconciliation")
    clean_note = _check_printable_ascii(note, "--note")
    clean_ref = _check_printable_ascii(ref, "--ref")
    if not clean_note and not clean_ref:
        raise StudioError("pass --note or --ref documenting the provider billing evidence")
    if not isinstance(actual_micro_usd, int) or isinstance(actual_micro_usd, bool) or actual_micro_usd < 0:
        raise StudioError(f"actual_micro_usd must be a non-negative integer (got {actual_micro_usd!r})")
    with project_lock(project_dir) as lock_fd:
        manifest = _load_manifest_from_fd(lock_fd)
        if manifest is None:
            raise StudioError(f"{MANIFEST_REL} not found in {project_dir}")
        entries = _read_spend_entries_locked(project_dir, manifest, root_fd=lock_fd)
        target_entry = None
        for e in entries:
            if e.get("reservation_id") == reservation_id:
                target_entry = e
                break
        if target_entry is None:
            raise StudioError(f"spend reservation {reservation_id!r} not found in {SPEND_LOG_REL}")
        if not is_unresolved_still_spend_entry(target_entry):
            raise StudioError(
                f"spend reservation {reservation_id!r} is not an unresolved spend entry "
                f"(status={target_entry.get('status')!r}, model={target_entry.get('model')!r})"
            )
        prior_status = target_entry.get("status")
        prior_micro = _spend_entry_micro(target_entry)
        est_micro = target_entry.get("estimated_micro_usd")
        floor_micro = prior_micro
        if isinstance(est_micro, int) and not isinstance(est_micro, bool) and est_micro > floor_micro:
            floor_micro = est_micro
        retained_micro = max(floor_micro, actual_micro_usd)
        now = utc_now()
        target_entry["status"] = "committed"
        target_entry["actual_micro_usd"] = retained_micro
        target_entry["actual_usd"] = micro_to_usd(retained_micro)
        if not target_entry.get("finished_at"):
            target_entry["finished_at"] = now
        rec_meta = {
            "by": clean_by,
            "at": now,
            "prior_status": prior_status,
            "prior_micro_usd": prior_micro,
            "verified_billed_micro_usd": actual_micro_usd,
            "verified_billed_usd": micro_to_usd(actual_micro_usd),
            "retained_micro_usd": retained_micro,
            "retained_usd": micro_to_usd(retained_micro),
            "note": clean_note,
        }
        if clean_ref:
            rec_meta["ref"] = clean_ref
        target_entry["reconciled"] = rec_meta
        total_micro = sum(_spend_entry_micro(e) for e in entries)
        target_entry["cumulative_micro_usd"] = total_micro
        target_entry["cumulative_usd"] = micro_to_usd(total_micro)
        payload = "".join(json.dumps(e, ensure_ascii=False) + "\n" for e in entries)
        safe_write_text(project_dir, SPEND_LOG_REL, payload, what="spend log", fsync=True)
        return dict(target_entry), total_micro
