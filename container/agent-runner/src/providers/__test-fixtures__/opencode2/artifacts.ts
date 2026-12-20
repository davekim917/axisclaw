import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import layout from '../../opencode2-layout.json' with { type: 'json' };

const version = '2.5.1';
const binaries = {
  x64: 'sha512-U0NG5ofVscMnoZoDas9NUfZ+6dDc26Tm1yhBBpcR2LioteLzy4dyKjxYVFTFjS0UinqiKLn0iJfbDzG4XUONjg==',
  arm64: 'sha512-2CZ0V0Fd5be4B1K+eh9B8UISg+LxifXlwsiOMGCCgZswYeqVrPLu7XbXA0+WYk/sAAC6sydUer8YJxoEJJwMpA==',
};
export function cliArtifact() {
  if (process.platform !== 'linux' || (process.arch !== 'arm64' && process.arch !== 'x64'))
    throw new Error('OpenCode 2 live path requires Linux x64 or arm64');
  const name = '@opencode/cli-linux-' + process.arch;
  const integrity = binaries[process.arch];
  const filename = path.basename(name) + '-' + version + '.tgz';
  return {
    name,
    version,
    filename,
    file: path.resolve(import.meta.dir, '../../../../node_modules/.cache/oc2-transport', filename),
    verify(archive: Uint8Array) {
      const actual = 'sha512-' + new Bun.CryptoHasher('sha512').update(archive).digest('base64');
      if (actual !== integrity) throw new Error(`Integrity mismatch for ${name}@${version}`);
    },
  };
}

export function imagePaths(root: string): [string, string][] {
  const { file, verify } = cliArtifact();
  const archive = fs.readFileSync(file);
  verify(archive);
  execFileSync('/usr/bin/tar', ['-xzf', '-', '--strip-components=1', '--no-same-owner', 'package/bin/opencode'], {
    cwd: root,
    input: archive,
    env: { PATH: '/usr/bin:/bin' },
    timeout: 30000,
  });
  const bin = path.join(root, 'local-bin');
  fs.mkdirSync(bin);
  fs.copyFileSync(path.join(root, 'bin/opencode'), path.join(bin, path.basename(layout.executable)));
  fs.chmodSync(path.join(bin, path.basename(layout.executable)), 0o755);
  const share = path.dirname(path.dirname(layout.catalog));
  const catalog = path.join(root, 'share', path.relative(share, layout.catalog));
  fs.mkdirSync(path.dirname(catalog), { recursive: true });
  const vendored = path.resolve(import.meta.dir, '../../../../../opencode2-models.json.gz');
  fs.writeFileSync(catalog, Bun.gunzipSync(fs.readFileSync(vendored)));
  return [
    [bin, path.dirname(layout.executable)],
    [path.join(root, 'share'), share],
  ];
}
