import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { allowSubprocess, allowWritesTo, enforceHermeticity } from '../src/test-hermeticity.js';

enforceHermeticity();
allowSubprocess(['bun']);

const REPO_BUNFIG = path.join(import.meta.dirname, '..', 'bunfig.toml');
const SENTINEL = 'NANOCLAW_BUNFIG_ENV_SENTINEL';

/** Runs a Bun script from a directory holding a .env, as a script run from the checkout root does. */
function sentinelSeenFrom(withRepoBunfig: boolean): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bunfig-env-'));
  allowWritesTo(dir);
  try {
    fs.writeFileSync(path.join(dir, '.env'), `${SENTINEL}=from-dotenv\n`);
    if (withRepoBunfig) fs.copyFileSync(REPO_BUNFIG, path.join(dir, 'bunfig.toml'));
    return execFileSync('bun', ['-e', `process.stdout.write(process.env.${SENTINEL} ?? 'unset')`], {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: dir },
      encoding: 'utf8',
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('Bun scripts run from the checkout', () => {
  it('do not load the checkout .env', () => {
    expect(sentinelSeenFrom(true)).toBe('unset');
  });

  it('would load it without the repo bunfig', () => {
    expect(sentinelSeenFrom(false)).toBe('from-dotenv');
  });
});
