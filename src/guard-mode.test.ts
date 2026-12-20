import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { resolveGuardMode } from './guard-mode.js';

describe('resolveGuardMode', () => {
  let root: string;
  let plugins: string;
  let checkout: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-mode-'));
    plugins = path.join(root, 'plugins');
    checkout = path.join(plugins, 'bootstrap');
  });

  afterEach(() => {
    fs.chmodSync(root, 0o700);
    if (fs.existsSync(plugins)) fs.chmodSync(plugins, 0o700);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ['no plugins directory and no setting', undefined],
    ['no plugins directory and the setting at none', 'none' as const],
  ])('is not-installed for a host that never had bootstrap: %s', (_label, setting) => {
    expect(resolveGuardMode(checkout, setting)).toBe('not-installed');
    fs.mkdirSync(plugins);
    expect(resolveGuardMode(checkout, setting)).toBe('not-installed');
  });

  it('is configured when setup recorded a checkout that is gone', () => {
    expect(resolveGuardMode(checkout, 'bootstrap')).toBe('configured');
  });

  it.each([
    ['a checkout directory', () => fs.mkdirSync(path.join(plugins, 'bootstrap'), { recursive: true })],
    [
      'a dangling link',
      () => {
        fs.mkdirSync(plugins);
        fs.symlinkSync(path.join(root, 'gone'), path.join(plugins, 'bootstrap'));
      },
    ],
    ['a plugins path that is a file', () => fs.writeFileSync(plugins, '')],
    ['a plugins root that is a dangling link', () => fs.symlinkSync(path.join(root, 'gone'), plugins)],
    [
      'a plugins directory it cannot search',
      () => {
        fs.mkdirSync(path.join(plugins, 'bootstrap'), { recursive: true });
        fs.chmodSync(plugins, 0o000);
      },
    ],
  ])('is configured, whatever the setting, for %s', (_label, arrange) => {
    arrange();
    expect([resolveGuardMode(checkout, undefined), resolveGuardMode(checkout, 'none')]).toEqual([
      'configured',
      'configured',
    ]);
  });
});
