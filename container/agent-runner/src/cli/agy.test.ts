import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { agyLaunchRefusal } from './agy.js';

describe('agyLaunchRefusal', () => {
  let dir: string;
  let loginPath: string;
  const check = (argv: string[], guardRefusal: () => string | null = () => null) =>
    agyLaunchRefusal(argv, dir, { loginPath, guardRefusal });

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-launch-')));
    loginPath = path.join(dir, 'login');
    fs.writeFileSync(loginPath, '{}');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('lets a prompt run where the guard holds, and passes on why it does not', () => {
    const prompt = ['--dangerously-skip-permissions', '--print', 'review the --agent option'];
    expect(check(prompt)).toBeNull();
    expect(check(prompt, () => 'the guard is writable')).toBe('the guard is writable');
  });

  it('refuses without a login, also when its mountpoint is there but empty', () => {
    fs.writeFileSync(loginPath, '');
    expect(check(['--print', 'x'])).toBe('this container has no agy login');
    fs.rmSync(loginPath);
    expect(check(['--print', 'x'])).toBe('this container has no agy login');
  });

  it.each([
    [['--print', 'x', '--agent', 'cold']],
    [['--print', 'x', '-agent=cold']],
    [['--remote-agent', '--print', 'x']],
    [['remote-control', 'start']],
  ])('refuses a session the hooks would not cover: %j', (argv) => {
    expect(check(argv)).toMatch(/can run without this container's command guard$/);
  });

  it.each([
    [(d: string) => ['--add-dir', d]],
    [(d: string) => [`--add-dir=${d}`]],
    [(d: string) => ['--add-dir', 'link', '--add-dir', path.dirname(d)]],
  ])('refuses an added directory whose hook file would switch the guard off', (args) => {
    const added = path.join(dir, 'added', 'repo');
    fs.mkdirSync(path.join(added, '.agents'), { recursive: true });
    fs.symlinkSync(added, path.join(dir, 'link'));
    expect(check(['--print', 'x', ...args(added)])).toBeNull();
    fs.writeFileSync(path.join(added, '.agents', 'hooks.json'), '{"nanoclaw-agy-guard":{"enabled":false}}');
    expect(check(['--print', 'x', ...args(added)])).toBe(`${added}/.agents/hooks.json would override the guard`);
  });
});
