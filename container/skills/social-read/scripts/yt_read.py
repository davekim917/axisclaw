#!/opt/ytdlp-venv/bin/python3 -I
"""Read-only YouTube reads for the social-read skill: fixed operations with validated inputs, never yt-dlp's own CLI.

yt-dlp loads config files, plugins and Python/Node startup settings from places a checkout or the caller's environment
controls, prints its proxy map (OneCLI identity included) in verbose mode, and resolves abbreviated long options, so
a denylist of its options cannot hold. This script builds every yt-dlp argument itself, runs it with a fresh
environment whose proxy and CA settings come from the container's own (PID 1), and redacts URL credentials from what
it prints. It guards what fetched content can make yt-dlp do; it is not a boundary against the agent, which already
runs any command it likes.
"""

import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
from urllib.parse import parse_qs, urlsplit

NODE = '/usr/local/bin/node'
# The workspace mount root: the agent cannot replace it, so a fresh directory made directly in it stays where it was made.
SCRATCH_PARENT = '/workspace'
TIMEOUT_S = 120
MAX_OUTPUT_CHARS = 200_000
CONTAINER_ENV_KEYS = ('HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'SSL_CERT_FILE')
VIDEO_ID_RE = re.compile(r'^[A-Za-z0-9_-]{11}$')
LANG_RE = re.compile(r'^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$')
YOUTUBE_HOSTS = {'youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com'}
CREDENTIAL_RE = re.compile(r'([A-Za-z][A-Za-z0-9+.-]*://)[^/\s@]+@')
SKIPPED_RE = re.compile(r'subtitle|caption|po token', re.IGNORECASE)

USAGE = """usage:
  yt_read.py info <video>
  yt_read.py description <video>
  yt_read.py captions <video> [--lang <code>]   (default en)
  yt_read.py list-subs <video>
  yt_read.py search <query> [--count <1-10>]
<video> is an 11-character YouTube video id or a youtube.com / youtu.be link to one video."""


class Refused(Exception):
    pass


def video_id(raw):
    if VIDEO_ID_RE.match(raw):
        return raw
    try:
        url = urlsplit(raw)
    except ValueError as err:
        raise Refused(f'not a YouTube video: {raw!r}') from err
    host = (url.hostname or '').lower()
    if url.scheme not in ('http', 'https') or url.username or url.password or url.port:
        raise Refused(f'not a YouTube video: {raw!r}')
    candidate = None
    if host == 'youtu.be':
        candidate = url.path.strip('/')
    elif host in YOUTUBE_HOSTS:
        parts = [p for p in url.path.split('/') if p]
        if parts == ['watch']:
            candidate = (parse_qs(url.query).get('v') or [''])[0]
        elif len(parts) == 2 and parts[0] in ('shorts', 'live', 'embed'):
            candidate = parts[1]
    if not candidate or not VIDEO_ID_RE.match(candidate):
        raise Refused(f'not a single YouTube video: {raw!r}')
    return candidate


def watch_url(vid):
    return f'https://www.youtube.com/watch?v={vid}'


def parse(argv):
    """Returns (operation, value, options). Anything outside the grammar above is refused."""
    if not argv:
        raise Refused('no operation given')
    op, rest = argv[0], argv[1:]
    flags = {'captions': {'--lang'}, 'search': {'--count'}}.get(op, set())
    if op not in ('info', 'description', 'captions', 'list-subs', 'search'):
        raise Refused(f'unknown operation {op!r}')
    positional, options = [], {}
    i = 0
    while i < len(rest):
        token = rest[i]
        if token.startswith('-'):
            if token not in flags or i + 1 >= len(rest):
                raise Refused(f'option {token!r} is not accepted')
            options[token] = rest[i + 1]
            i += 2
            continue
        positional.append(token)
        i += 1
    if len(positional) != 1:
        raise Refused('give exactly one video, or one search query')
    value = positional[0]
    if op == 'search':
        if not value.strip() or len(value) > 200 or any(c in value for c in '\r\n'):
            raise Refused('a search query is one line of at most 200 characters')
        count = options.get('--count', '5')
        if not count.isdigit() or not 1 <= int(count) <= 10:
            raise Refused('--count must be 1 to 10')
        options['--count'] = count
        return op, value, options
    value = video_id(value)
    if op == 'captions':
        lang = options.get('--lang', 'en')
        if not LANG_RE.match(lang):
            raise Refused(f'--lang must be a language code like en or en-GB, not {lang!r}')
        options['--lang'] = lang
    return op, value, options


def ytdlp_args(op, value, options, scratch=None):
    common = [
        '--ignore-config',
        '--no-plugin-dirs',
        '--no-cache-dir',
        '--no-progress',
        '--compat-options', 'no-certifi',
        '--js-runtimes', f'node:{NODE}',
    ]
    if op == 'search':
        return common + ['--flat-playlist', '--print', '%(id)s %(title)s', '--', f'ytsearch{options["--count"]}:{value}']
    single = common + ['--no-playlist', '--skip-download']
    url = watch_url(value)
    if op == 'info':
        return single + ['--print', '%(title)s | %(channel)s | %(upload_date)s | %(duration_string)s', '--', url]
    if op == 'description':
        return single + ['--print', 'description', '--', url]
    if op == 'list-subs':
        return single + ['--list-subs', '--', url]
    return single + [
        '--write-subs', '--write-auto-subs', '--sub-langs', options['--lang'], '--sub-format', 'vtt',
        '--paths', scratch, '--output', 'cap', '--', url,
    ]


def container_env(environ_bytes):
    """The container's own proxy and CA settings, from PID 1's environment, which the caller cannot change."""
    env = {}
    for entry in environ_bytes.split(b'\0'):
        key, sep, val = entry.partition(b'=')
        name = key.decode('utf-8', 'replace')
        if sep and name in CONTAINER_ENV_KEYS:
            env[name] = val.decode('utf-8', 'replace')
    return env


def child_env(home, pid1_environ):
    """Refuses without the container's OneCLI proxy and CA settings, so yt-dlp never connects around the gateway."""
    container = container_env(pid1_environ)
    if not (container.get('HTTPS_PROXY') or container.get('https_proxy')) or not container.get('SSL_CERT_FILE'):
        raise Refused("the container's OneCLI proxy and CA settings are missing, so yt-dlp would connect directly")
    env = {'PATH': '/usr/local/bin:/usr/bin:/bin', 'HOME': home, 'LANG': 'C.UTF-8'}
    env.update(container)
    return env


def redact(text):
    return CREDENTIAL_RE.sub(r'\1***@', text)


def read_pid1_environ():
    try:
        with open('/proc/1/environ', 'rb') as f:
            return f.read()
    except OSError:
        return b''


def read_caption(scratch):
    """The first cap.*.vtt, opened without following a symlink and only if it is a regular file."""
    for name in sorted(os.listdir(scratch)):
        if not (name.startswith('cap.') and name.endswith('.vtt')):
            continue
        try:
            fd = os.open(os.path.join(scratch, name), os.O_RDONLY | os.O_NOFOLLOW)
        except OSError:
            continue
        with os.fdopen(fd, 'rb') as f:
            if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
                continue
            return f.read(MAX_OUTPUT_CHARS * 4).decode('utf-8', 'replace')[:MAX_OUTPUT_CHARS]
    return None


def refuse(err, usage=True):
    print(redact(f'yt_read: refused: {err}' + (f'\n{USAGE}' if usage else '')), file=sys.stderr)


def run(argv, scratch_parent=SCRATCH_PARENT, python=sys.executable, pid1_environ=None, stdout=sys.stdout):
    try:
        op, value, options = parse(argv)
    except Refused as err:
        refuse(err)
        return 2
    scratch = tempfile.mkdtemp(prefix='.yt-read-', dir=scratch_parent)
    try:
        try:
            env = child_env(scratch, read_pid1_environ() if pid1_environ is None else pid1_environ)
        except Refused as err:
            refuse(err, usage=False)
            return 5
        cmd = [python, '-I', '-m', 'yt_dlp', *ytdlp_args(op, value, options, scratch)]
        try:
            done = subprocess.run(cmd, cwd=scratch, env=env, capture_output=True, text=True, timeout=TIMEOUT_S)
        except subprocess.TimeoutExpired:
            print(f'yt_read: yt-dlp took longer than {TIMEOUT_S} seconds and was stopped', file=stdout)
            return 4
        out, err = redact(done.stdout), redact(done.stderr)
        problems = [
            line
            for line in err.splitlines()
            if line.startswith('ERROR') or (line.startswith('WARNING') and SKIPPED_RE.search(line))
        ]
        if op != 'captions':
            stdout.write(out[:MAX_OUTPUT_CHARS])
            if done.returncode != 0:
                stdout.write(f'yt_read: yt-dlp failed (exit {done.returncode}):\n{err[-2000:]}\n')
                return 4
            if op == 'list-subs' and problems:
                stdout.write('TRACKS WERE LEFT OUT OF THIS LISTING\n' + '\n'.join(problems[-5:]) + '\n')
                return 4
            return 0
        caption = read_caption(scratch)
        if caption is not None:
            stdout.write(caption)
            return 0
        if done.returncode != 0 or problems:
            stdout.write('CAPTIONS COULD NOT BE RETRIEVED\n' + '\n'.join(problems[-5:] or [err[-1000:]]) + '\n')
            return 4
        stdout.write(f'NO {options["--lang"]} TRACK. Run list-subs to look for a regional variant.\n')
        return 3
    finally:
        shutil.rmtree(scratch, ignore_errors=True)


if __name__ == '__main__':
    sys.exit(run(sys.argv[1:]))
