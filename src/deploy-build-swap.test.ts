/** The build step of scripts/deploy.sh, run against a fake pnpm that records what the host could import meanwhile. */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { afterEach, beforeEach, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const buildDist = fs
  .readFileSync(path.join(root, 'scripts', 'deploy.sh'), 'utf-8')
  .match(/^build_dist\(\) \{\n[\s\S]*?^\}$/m)?.[0];

let dir: string;
const inDir = (...parts: string[]): string => path.join(dir, ...parts);
const read = (...parts: string[]): string => fs.readFileSync(inDir(...parts), 'utf-8');

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-build-'));
  for (const sub of ['bin', 'dist', 'dist.next']) fs.mkdirSync(inDir(sub));
  fs.writeFileSync(inDir('dist', 'index.js'), 'old');
  fs.writeFileSync(inDir('dist', 'removed-module.js'), 'old');
  fs.writeFileSync(inDir('dist.next', 'left-by-a-cut-deploy.js'), 'old');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function deployBuild(exitCode: number): number | null {
  fs.writeFileSync(
    inDir('bin', 'pnpm'),
    `#!/usr/bin/env bash
cat dist/index.js > seen-during-build
echo "$BUILD_DIR $*" > called-with
mkdir -p "$BUILD_DIR"
echo -n new > "$BUILD_DIR/index.js"
exit ${exitCode}
`,
    { mode: 0o755 },
  );
  expect(buildDist, 'deploy.sh no longer defines build_dist()').toBeDefined();
  const run = spawnSync('bash', ['-c', `set -euo pipefail\n${buildDist}\nbuild_dist || exit 1`], {
    cwd: dir,
    env: { ...process.env, PATH: `${inDir('bin')}:${process.env.PATH}` },
  });
  return run.status;
}

it('keeps the running build importable until the new one is whole, then replaces all of it', () => {
  expect(deployBuild(0)).toBe(0);

  expect(read('seen-during-build')).toBe('old');
  expect(read('called-with').trim()).toBe('dist.next run build --outDir dist.next');
  expect(fs.readdirSync(inDir('dist'))).toEqual(['index.js']);
  expect(read('dist', 'index.js')).toBe('new');
  expect(fs.readdirSync(dir).filter((name) => name.startsWith('dist'))).toEqual(['dist']);
});

it('does not build on top of leftovers it could not clear', () => {
  fs.writeFileSync(inDir('bin', 'rm'), '#!/usr/bin/env bash\nexit 1\n', { mode: 0o755 });
  expect(deployBuild(0)).toBe(1);

  expect(fs.existsSync(inDir('called-with'))).toBe(false);
  expect(read('dist', 'index.js')).toBe('old');
});

it('leaves the running build alone when the new one fails', () => {
  expect(deployBuild(2)).toBe(1);

  expect(fs.readdirSync(inDir('dist')).sort()).toEqual(['index.js', 'removed-module.js']);
  expect(read('dist', 'index.js')).toBe('old');
});
