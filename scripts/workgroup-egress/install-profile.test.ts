import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';

import { allowSubprocess } from '../../src/test-hermeticity.js';

allowSubprocess(['python3']);
const key = (byte: number) => Buffer.alloc(32, byte).toString('base64');
const profile = `[Interface]
PrivateKey = ${key(1)}
Address = 10.70.0.2/32, fd00::2/128
DNS = 10.70.0.1
[Peer]
PublicKey = ${key(2)}
AllowedIPs = 0.0.0.0/0, ::/0
Endpoint = 192.0.2.1:51820
`;
const withPsk = profile + `PresharedKey = ${key(3)}\n`;

function fixture() {
  const root = uniqueTmpRoot('vpn-profile');
  fs.mkdirSync(root, { mode: 0o700 });
  const input = path.join(root, 'invented profile.conf');
  const dir = path.join(root, 'nanoclaw', 'vpn');
  const run = (contents: string, collision: 'empty' | 'identical' | 'different' | '' = '') => {
    fs.writeFileSync(input, contents, { mode: 0o600 });
    const result = spawnSync(
      'python3',
      [
        '-I',
        '-B',
        '-c',
        `import pathlib, runpy, shutil, sys
main = runpy.run_path('scripts/workgroup-egress/install-profile.py')['main']
dest, collision = pathlib.Path(sys.argv[2]), sys.argv[3]
verify = main.__globals__['verify']
def race(stage, files):
    verify(stage, files)
    if stage == dest:
        return
    if collision == 'empty':
        dest.mkdir(mode=0o700)
    else:
        shutil.copytree(stage, dest)
        if collision == 'different':
            (dest / 'key').write_text('other')
    (dest.parent / 'winner').write_text(str(dest.stat().st_ino))
if collision:
    main.__globals__['verify'] = race
main([sys.argv[1]], dest)`,
        input,
        dir,
        collision,
      ],
      { encoding: 'utf8' },
    );
    expect(result.error).toBeUndefined();
    for (const secret of [key(1), key(3), 'bad-secret', 'Traceback'])
      expect(result.stdout + result.stderr).not.toContain(secret);
    return result.status;
  };
  return { dir, run };
}

it('rejects unknown fields in either section before staging, including a misspelled PSK', () => {
  const { dir, run } = fixture();
  for (const input of [
    withPsk.replace('PresharedKey', 'PresharedKye'),
    profile.replace('[Peer]', 'Unknown = bad-secret\n[Peer]'),
  ]) {
    expect(run(input)).toBe(1);
    expect(fs.existsSync(path.dirname(dir))).toBe(false);
  }
});

it.each(['empty', 'identical', 'different'] as const)(
  'preserves and verifies a concurrent %s installation',
  (winner) => {
    const { dir, run } = fixture();
    expect(run(withPsk, winner)).toBe(winner === 'identical' ? 0 : 1);
    const parent = path.dirname(dir);
    expect(fs.readdirSync(parent).sort()).toEqual(['vpn', 'winner']);
    expect(String(fs.statSync(dir).ino)).toBe(fs.readFileSync(path.join(parent, 'winner'), 'utf8'));
    if (winner === 'empty') expect(fs.readdirSync(dir)).toEqual([]);
    if (winner === 'different') expect(fs.readFileSync(path.join(dir, 'key'), 'utf8')).toBe('other');
  },
);

it.each([true, false])('verifies a private installation, PSK present = %s', (psk) => {
  const { dir, run } = fixture();
  const contents = (psk ? withPsk : profile).replaceAll('\n', '\r\n');
  expect(run(contents)).toBe(0);
  expect(run(contents)).toBe(0);
  const files = psk ? ['key', 'psk', 'router.env'] : ['key', 'router.env'];
  expect(fs.readdirSync(dir).sort()).toEqual(files);
  for (const name of ['', ...files]) {
    const info = fs.lstatSync(path.join(dir, name));
    expect(info.uid).toBe(process.geteuid!());
    expect(info.mode & 0o7777).toBe(name ? 0o600 : 0o700);
  }
  const read = (file: string) => fs.readFileSync(path.join(dir, file), 'utf8');
  expect(read('key')).toBe(key(1) + '\n');
  if (psk) expect(read('psk')).toBe(key(3) + '\n');
  expect(read('router.env')).toBe(
    fs
      .readFileSync('scripts/workgroup-egress/router.env.example', 'utf8')
      .replace('REPLACE_WITH_PEER_PUBLIC_KEY', key(2)),
  );
});

it('rejects malformed or incompatible profiles without echoing lines or leaving files', () => {
  const { dir, run } = fixture();
  for (const input of [
    withPsk + 'bad-secret\n',
    withPsk + '[Peer]\n',
    profile.replace(key(1), 'bad-secret'),
    withPsk.replace(key(3), 'bad-secret'),
    profile.replace('0.0.0.0/0', '10.0.0.0/8'),
    profile.replace('0.0.0.0/0', '0.0.0 .0/0'),
    profile.replace('10.70.0.1', '127.0.0.1'),
    profile.replace('10.70.0.1', '192.0.2.1'),
    profile.replace('192.0.2.1', 'bad-secret'),
    profile.replace('DNS', 'PostUp'),
  ]) {
    expect(run(input)).toBe(1);
    expect(fs.existsSync(dir)).toBe(false);
  }
});

it('refuses a stale PSK, changed keys, unsafe permissions and symlinks', () => {
  const { dir, run } = fixture();
  expect(run(withPsk)).toBe(0);
  expect(run(profile)).toBe(1);
  expect(run(withPsk.replace(key(1), key(4)))).toBe(1);
  const file = path.join(dir, 'key');
  expect(fs.readFileSync(file, 'utf8')).toBe(key(1) + '\n');
  fs.chmodSync(file, 0o644);
  expect(run(withPsk)).toBe(1);
  fs.chmodSync(file, 0o600);
  fs.renameSync(dir, dir + '-original');
  fs.symlinkSync(dir + '-original', dir);
  expect(run(withPsk)).toBe(1);
});
