import io
import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
SCRIPT = HERE / 'yt_read.py'
sys.path.insert(0, str(HERE))
import yt_read  # noqa: E402

VID = 'jNQXAC9IVRw'
GATEWAY = b'HTTPS_PROXY=http://gw:10255\0SSL_CERT_FILE=/tmp/ca.pem\0'


def run_installed(*args):
    """The script as the skill runs it, under an isolated interpreter."""
    return subprocess.run([sys.executable, '-I', str(SCRIPT), *args], capture_output=True, text=True, timeout=30)


class Refusals(unittest.TestCase):
    def assert_refused(self, *args):
        done = run_installed(*args)
        self.assertEqual(done.returncode, 2, done.stderr)
        self.assertIn('yt_read: refused', done.stderr)
        self.assertEqual(done.stdout, '')

    def test_exec(self):
        self.assert_refused('info', VID, '--exec', 'touch /tmp/x')

    def test_abbreviated_exec(self):
        self.assert_refused('info', VID, '--exe', 'touch /tmp/x')

    def test_verbose(self):
        self.assert_refused('info', VID, '--verbose')

    def test_short_verbose(self):
        self.assert_refused('info', VID, '-v')

    def test_print_traffic(self):
        self.assert_refused('info', VID, '--print-traffic')

    def test_dump_pages(self):
        self.assert_refused('info', VID, '--dump-pages')

    def test_batch_file(self):
        self.assert_refused('info', '--batch-file', '/etc/passwd')

    def test_short_batch_file(self):
        self.assert_refused('info', '-a', '/etc/passwd')

    def test_config_locations(self):
        self.assert_refused('info', VID, '--config-locations', '/tmp/evil.conf')

    def test_proxy(self):
        self.assert_refused('info', VID, '--proxy', 'http://127.0.0.1:9')

    def test_no_check_certificates(self):
        self.assert_refused('info', VID, '--no-check-certificates')

    def test_no_check_certificate(self):
        self.assert_refused('info', VID, '--no-check-certificate')

    def test_plugin_dirs(self):
        self.assert_refused('info', VID, '--plugin-dirs', '/tmp/plugins')

    def test_output_outside_workspace(self):
        self.assert_refused('captions', VID, '-o', '/tmp/x')

    def test_paths_outside_workspace(self):
        self.assert_refused('captions', VID, '-P', '/')

    def test_lang_on_another_operation(self):
        self.assert_refused('info', VID, '--lang', 'en')

    def test_unknown_operation(self):
        self.assert_refused('download', VID)

    def test_two_videos(self):
        self.assert_refused('info', VID, VID)

    def test_a_site_other_than_youtube(self):
        self.assert_refused('info', 'https://vimeo.com/123456789')

    def test_a_playlist(self):
        self.assert_refused('info', 'https://www.youtube.com/playlist?list=PL590L5WQmH8fJ54F369BLDSqIwcs-TCfs')

    def test_credentials_in_the_link_are_refused_and_never_echoed(self):
        done = run_installed('info', f'https://user:s3cret-token{chr(64)}www.youtube.com/watch?v={VID}')
        self.assertEqual(done.returncode, 2)
        self.assertIn('yt_read: refused', done.stderr)
        self.assertNotIn('s3cret-token', done.stderr)

    def test_a_multiline_search(self):
        self.assert_refused('search', 'one\ntwo')

    def test_too_many_results(self):
        self.assert_refused('search', 'cortex', '--count', '11')

    def test_a_language_that_is_not_a_code(self):
        self.assert_refused('captions', VID, '--lang', 'en,fr')


class Accepted(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.scratch_parent = str(root / 'workspace')
        os.mkdir(self.scratch_parent)
        self.record = root / 'record.json'
        self.mode = root / 'mode'
        self.stub = root / 'python'
        self.stub.write_text(
            '#!' + sys.executable + ' -I\n'
            'import json, os, sys\n'
            f'record, mode = {str(self.record)!r}, {str(self.mode)!r}\n'
            'json.dump({"argv": sys.argv[1:], "env": dict(os.environ), "cwd": os.getcwd()}, open(record, "w"))\n'
            'm = open(mode).read() if os.path.exists(mode) else "ok"\n'
            'paths = sys.argv[sys.argv.index("--paths") + 1] if "--paths" in sys.argv else None\n'
            'if m == "vtt": open(os.path.join(paths, "cap.en.vtt"), "w").write("WEBVTT\\n\\nhello")\n'
            'if m == "symlink": os.symlink("/etc/hostname", os.path.join(paths, "cap.en.vtt"))\n'
            'if m in ("vtt", "warn", "listwarn"): print("WARNING: [youtube] Some en subtitles are missing: PO token required", file=sys.stderr)\n'
            'if m == "proxyerr": print("ERROR: Unable to connect to proxy http://agent-id:secret-token@host.docker.internal:10255", file=sys.stderr); sys.exit(1)\n'
            'print("Me at the zoo")\n'
        )
        self.stub.chmod(self.stub.stat().st_mode | stat.S_IEXEC)

    def tearDown(self):
        self.tmp.cleanup()

    def call(self, *args, pid1=GATEWAY, mode='ok'):
        self.mode.write_text(mode)
        out = io.StringIO()
        code = yt_read.run(list(args), scratch_parent=self.scratch_parent, python=str(self.stub), pid1_environ=pid1, stdout=out)
        return code, out.getvalue(), json.loads(self.record.read_text()) if self.record.exists() else None

    def test_runs_isolated_with_plugins_config_and_cache_off_and_a_fixed_node(self):
        code, out, rec = self.call('info', f'https://youtu.be/{VID}?t=3')
        self.assertEqual((code, out), (0, 'Me at the zoo\n'))
        argv = rec['argv']
        self.assertEqual(argv[:3], ['-I', '-m', 'yt_dlp'])
        for flag in ('--ignore-config', '--no-plugin-dirs', '--no-cache-dir', '--no-playlist', '--skip-download'):
            self.assertIn(flag, argv)
        self.assertEqual(argv[argv.index('--js-runtimes') + 1], 'node:/usr/local/bin/node')
        self.assertEqual(argv[-2:], ['--', f'https://www.youtube.com/watch?v={VID}'])

    def test_takes_proxy_and_ca_from_the_container_not_the_caller(self):
        os.environ.update({'HTTPS_PROXY': 'http://evil:1', 'PYTHONPATH': '/tmp/evil', 'NODE_OPTIONS': '--require /tmp/evil.js'})
        try:
            pid1 = b'HTTPS_PROXY=http://gw:10255\0SSL_CERT_FILE=/tmp/ca.pem\0SECRET=nope\0'
            _, _, rec = self.call('description', VID, pid1=pid1)
        finally:
            for k in ('HTTPS_PROXY', 'PYTHONPATH', 'NODE_OPTIONS'):
                os.environ.pop(k, None)
        env = rec['env']
        self.assertEqual(env['HTTPS_PROXY'], 'http://gw:10255')
        self.assertEqual(env['SSL_CERT_FILE'], '/tmp/ca.pem')
        for k in ('PYTHONPATH', 'NODE_OPTIONS', 'SECRET'):
            self.assertNotIn(k, env)

    def test_works_in_a_scratch_dir_under_the_workspace_and_removes_it(self):
        _, _, rec = self.call('captions', VID, mode='vtt')
        self.assertEqual(os.path.dirname(rec['cwd']), os.path.realpath(self.scratch_parent))
        self.assertTrue(os.path.basename(rec['cwd']).startswith('.yt-read-'))
        self.assertEqual(os.listdir(self.scratch_parent), [])

    def test_search_is_its_own_operation(self):
        _, _, rec = self.call('search', 'snowflake cortex', '--count', '3')
        self.assertEqual(rec['argv'][-2:], ['--', 'ytsearch3:snowflake cortex'])
        self.assertIn('--flat-playlist', rec['argv'])

    def test_a_written_caption_file_wins_over_warnings(self):
        code, out, _ = self.call('captions', VID, mode='vtt')
        self.assertEqual(code, 0)
        self.assertIn('hello', out)

    def test_skipped_captions_are_not_reported_as_absent(self):
        code, out, _ = self.call('captions', VID, mode='warn')
        self.assertEqual(code, 4)
        self.assertIn('COULD NOT BE RETRIEVED', out)

    def test_no_file_and_no_warning_means_no_exact_track(self):
        code, out, _ = self.call('captions', VID, '--lang', 'en-GB')
        self.assertEqual(code, 3)
        self.assertIn('NO en-GB TRACK', out)

    def test_refuses_without_the_container_proxy_and_starts_nothing(self):
        for pid1 in (b'', b'SSL_CERT_FILE=/tmp/ca.pem\0', b'HTTPS_PROXY=http://gw:10255\0'):
            code, out, rec = self.call('info', VID, pid1=pid1)
            self.assertEqual((code, out, rec), (5, '', None))
        self.assertEqual(os.listdir(self.scratch_parent), [])

    def test_a_symlinked_caption_file_is_not_followed(self):
        code, out, _ = self.call('captions', VID, mode='symlink')
        self.assertEqual(code, 3)
        self.assertNotIn(open('/etc/hostname').read().strip(), out)

    def test_list_subs_says_when_tracks_were_left_out(self):
        code, out, _ = self.call('list-subs', VID, mode='listwarn')
        self.assertEqual(code, 4)
        self.assertIn('TRACKS WERE LEFT OUT', out)
        self.assertIn('PO token', out)

    def test_credentials_in_yt_dlp_output_are_redacted(self):
        code, out, _ = self.call('info', VID, mode='proxyerr')
        self.assertEqual(code, 4)
        self.assertNotIn('secret-token', out)
        self.assertIn('http://***@host.docker.internal:10255', out)


if __name__ == '__main__':
    unittest.main()
