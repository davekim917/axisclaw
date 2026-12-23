import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { expect, it } from 'vitest';

const NCL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../bin/ncl');

it('runs from anywhere through a symlink while pnpm is broken', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ncl-launcher-')));
  const script = (file: string, body: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  };
  try {
    fs.mkdirSync(path.join(root, 'checkout/bin'), { recursive: true });
    fs.copyFileSync(NCL, path.join(root, 'checkout/bin/ncl'));
    script('checkout/node_modules/.bin/tsx', 'printf "%s|" "$PWD" "$@"');
    script('path/pnpm', 'echo "Corepack is about to download pnpm"; exit 1');
    fs.symlinkSync(path.join(root, 'checkout/bin/ncl'), path.join(root, 'path/ncl'));

    const res = spawnSync(path.join(root, 'path/ncl'), ['groups', 'list', '--name', 'two words'], {
      cwd: os.tmpdir(),
      encoding: 'utf-8',
      env: { ...process.env, PATH: `${path.join(root, 'path')}:${process.env.PATH}` },
    });
    expect(res.stdout).toBe(`${path.join(root, 'checkout')}|src/cli/client.ts|groups|list|--name|two words|`);
    expect(res.status).toBe(0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
