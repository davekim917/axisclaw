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
    fs.writeFileSync(real, '#!/bin/sh\necho "started: $*${SKIP_FILE_PROTECTION+ unprotected}"\n', { mode: 0o755 });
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

  /** Runs a launcher with a `bun` that answers the launch check, and only when told to read no .env. */
  const launched = (launcher: string, script: string, answer: string, args = ['--print', 'x']) => {
    const bin = fs.mkdtempSync(path.join(dir, 'bin-'));
    fs.writeFileSync(path.join(bin, 'bun'), `#!/bin/sh\n[ "$1" = --no-env-file ] || exit 1\n${answer}\n`, {
      mode: 0o755,
    });
    fs.writeFileSync(path.join(bin, launcher), script);
    const { stdout } = spawnSync('sh', [path.join(bin, launcher), ...args], {
      encoding: 'utf8',
      env: { PATH: `${bin}:${process.env.PATH}`, SKIP_FILE_PROTECTION: '1' },
    });
    return stdout.trim();
  };

  it('checks and starts a run without the switch that turns file protection off', () => {
    const script = fs.readFileSync(path.join(dir, 'agy'), 'utf8');
    expect(launched('agy', script, '[ -z "${SKIP_FILE_PROTECTION+set}" ]')).toBe('started: --print x');
  });

  it.each(['--print', '-p'])('takes %s before the permissions flag, which agy reads as the prompt', (print) => {
    const script = fs.readFileSync(path.join(dir, 'agy'), 'utf8');
    const showCheck = 'printf "[%s]" "$@"; echo';
    expect(launched('agy', script, showCheck, [print, '--dangerously-skip-permissions', 'two  words'])).toBe(
      `[--no-env-file][/app/src/cli/agy.ts][--dangerously-skip-permissions][${print}][two  words]
started: --dangerously-skip-permissions ${print} two  words`,
    );
    for (const untouched of [
      ['--dangerously-skip-permissions', '--print=x'],
      ['--dangerously-skip-permissions is what I typed'],
    ]) {
      const args = [print, ...untouched];
      expect(launched('agy', script, 'exit 0', args)).toBe(`started: ${args.join(' ')}`);
    }
  });

  it('reads no .env for the claude launcher either', () => {
    const script = fs.readFileSync(path.join(import.meta.dirname, 'claude-review-wrapper.sh'), 'utf8');
    const real = path.join(dir, 'real');
    // 64: an ordinary call, which goes to the CLI.
    expect(launched('claude', script.replace('/pnpm/claude-real', real), 'exit 64')).toContain('started: --print x');
  });
});
