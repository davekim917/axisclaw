import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { runPinned } from './pinned.js';

const { TEST_DIR } = vi.hoisted(() => ({ TEST_DIR: uniqueTmpRoot('test-pinned') }));
vi.mock('../../config.js', async () => ({ ...(await vi.importActual('../../config.js')), DATA_DIR: TEST_DIR }));

beforeAll(() => fs.mkdirSync(TEST_DIR, { recursive: true }));
afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

function run(script: string, timeout = 30_000) {
  const file = path.join(TEST_DIR, 'script.py');
  fs.writeFileSync(file, script);
  const pin = { path: file, sha256: createHash('sha256').update(script).digest('hex') };
  return runPinned('the check', pin, [], 'input', timeout);
}

describe('runPinned', () => {
  it('hands the script PATH and HOME, and no token or proxy of the host', async () => {
    vi.stubEnv('SHOP_TOKEN', 'invented');
    vi.stubEnv('HTTPS_PROXY', 'http://127.0.0.1:1');
    // A CI runner adds a name of its own to every process, so the test asks about these four.
    const names = await run(
      "import json, os\nprint(json.dumps([k for k in ('HOME', 'HTTPS_PROXY', 'PATH', 'SHOP_TOKEN') if k in os.environ]))",
    );
    expect(names).toMatchObject({ stdout: '["HOME", "PATH"]\n' });
  });

  it.each([
    ['a crash', "import sys\nsys.stderr.write('a private word')\nsys.exit(3)", 'the check exited with code 3'],
    ['too much output', "print('x' * (17 * 1024 * 1024))", 'the check printed too much'],
  ])('says how %s ended in its own words only', async (_name, script, error) => {
    expect(await run(script)).toEqual({ error });
  });

  it('takes no answer from a script that is over its time, even one that has answered and wants to finish', async () => {
    const script = [
      'import os, signal, time',
      "print('[null]', flush=True)",
      'signal.signal(signal.SIGTERM, lambda *_: os._exit(0))',
      'time.sleep(30)',
    ].join('\n');
    expect(await run(script, 3000)).toEqual({ error: 'the check ran over its time' });
  });
});
