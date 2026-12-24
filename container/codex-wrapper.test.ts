import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { allowSubprocess } from '../src/test-hermeticity.js';

describe('the image command for codex', () => {
  let dir: string;
  beforeEach(() => {
    allowSubprocess(['sh']);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-wrapper-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const command = (name: string, body: string) => {
    fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return path.join(dir, name);
  };
  /** Runs a shipped launcher with the image's paths replaced by commands of this test. */
  const launch = (launcher: string, replaced: Record<string, string>, args: string[], env: Record<string, string>) => {
    let script = fs.readFileSync(path.join(import.meta.dirname, launcher), 'utf8');
    for (const [from, to] of Object.entries(replaced)) script = script.replaceAll(from, to);
    fs.writeFileSync(path.join(dir, 'launcher'), script);
    const { status, stdout } = spawnSync('sh', [path.join(dir, 'launcher'), ...args], {
      encoding: 'utf8',
      env: { PATH: `${dir}:${process.env.PATH}`, ...env },
    });
    return { status, stdout: stdout.trim() };
  };

  it.each([
    ['an agent, whose run may move to the next account', 1, true, 'shim: exec hi there'],
    ["the runner's own session", 0, true, 'real: exec hi there'],
    ['an image without the mounted skills', 1, false, 'real: exec hi there'],
  ])('codex is the right one for %s', (_label, byRunner, mounted, answer) => {
    const CODEX_REAL_BIN = command('codex-real', 'echo "real: $*"');
    const shim = mounted ? command('shim', 'echo "shim: $*"') : path.join(dir, 'absent');
    const replaced = {
      '/app/skills/pr-review-loop/scripts/codex-bin/codex': shim,
      '/usr/local/libexec/started-by-runner': command('started-by-runner', `exit ${byRunner}`),
    };
    expect(launch('codex-wrapper.sh', replaced, ['exec', 'hi there'], { CODEX_REAL_BIN }).stdout).toBe(answer);
  });
});
