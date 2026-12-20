import { expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { allowWritesTo } from '../test-hermeticity.js';
import layout from './opencode2-layout.json' with { type: 'json' };
import { headlessStateBase, openCode2Headless } from './opencode2-headless.js';
import { STATE_ROOTS } from './opencode2-opener.js';

const runnerRoots = (state: string) => STATE_ROOTS.map((name) => path.join(state, name === 'TMPDIR' ? 'tmp' : name));

it("keeps a headless call's state out of the runner's roots when the shell inherits the runner's TMPDIR", () => {
  const roots = ['data', 'state', 'cache', 'tmp'].map((name) => path.join(layout.state, name));
  const base = headlessStateBase(path.join(layout.state, 'tmp'), roots);
  expect(base === layout.state || base.startsWith(layout.state + path.sep)).toBe(false);
  expect(headlessStateBase(path.join(layout.state, 'tmp', 'nested'), roots)).toBe(base);
});

it('uses the caller TMPDIR when it lies outside every runner root', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'headless-base-'));
  allowWritesTo(root);
  try {
    const tmp = path.join(root, 'shell-tmp');
    fs.mkdirSync(tmp);
    expect(headlessStateBase(tmp, runnerRoots(path.join(root, 'xdg')))).toBe(fs.realpathSync(tmp));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('sees through a link into a runner root', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'headless-base-'));
  allowWritesTo(root);
  try {
    const roots = runnerRoots(path.join(root, 'xdg'));
    for (const dir of roots) fs.mkdirSync(dir, { recursive: true });
    const link = path.join(root, 'tmp-link');
    fs.symlinkSync(roots[3], link);
    const base = headlessStateBase(link, roots);
    expect(roots.some((dir) => base === fs.realpathSync(dir) || base.startsWith(fs.realpathSync(dir) + path.sep))).toBe(
      false,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('refuses when no candidate lies outside the runner roots', () => {
  expect(() => headlessStateBase('/tmp/x', ['/tmp'])).toThrow("outside the OpenCode 2 runner's state roots");
});

// Either flag would replace the launcher's own managed server with one it did not start.
it.each([
  ['run', '--standalone'],
  ['run', '--standalone=true'],
  ['run', '--no-standalone'],
  ['models', '--server', 'http://127.0.0.1:1'],
  ['models', '--server=http://127.0.0.1:1'],
  ['run', '--no-server'],
])('refuses %s %s before anything starts', async (...argv) => {
  const errors = spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect(await openCode2Headless(argv, {}, os.tmpdir(), AbortSignal.timeout(5000))).toBe(2);
    expect(errors.mock.calls.map(([message]) => String(message).split(':')[0])).toEqual(['usage']);
  } finally {
    errors.mockRestore();
  }
});
