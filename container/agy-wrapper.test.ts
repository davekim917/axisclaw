import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { allowSubprocess } from '../src/test-hermeticity.js';

describe('the agy launcher where the runner source is not mounted', () => {
  let dir: string;
  const agy = (...args: string[]) => {
    const { status, stdout } = spawnSync('sh', [path.join(dir, 'agy'), ...args], { encoding: 'utf8' });
    return { status, stdout: stdout.trim() };
  };

  beforeAll(() => {
    allowSubprocess(['sh']);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-wrapper-'));
    const real = path.join(dir, 'real');
    fs.writeFileSync(real, '#!/bin/sh\necho "started: $*"\n', { mode: 0o755 });
    const script = fs.readFileSync(path.join(import.meta.dirname, 'agy-wrapper.sh'), 'utf8');
    expect(script).toContain('/usr/local/libexec/agy');
    fs.writeFileSync(path.join(dir, 'agy'), script.replace('/usr/local/libexec/agy', real));
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('answers a question about agy itself', () => {
    expect(agy('--version')).toEqual({ status: 0, stdout: 'started: --version' });
  });

  it.each([[['--print', 'x']], [['--version', '--print', 'x']], [[]]])('refuses to start an agent: %j', (args) => {
    expect(agy(...args)).toEqual({ status: 2, stdout: '' });
  });
});
