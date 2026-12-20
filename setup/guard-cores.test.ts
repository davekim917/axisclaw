import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { recordGuardCores } from './guard-cores.js';

describe('recordGuardCores', () => {
  const origCwd = process.cwd();
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-guard-cores-'));
    process.chdir(root);
  });

  afterEach(() => {
    process.chdir(origCwd);
    fs.rmSync(root, { recursive: true, force: true });
  });

  const envFile = () => fs.readFileSync(path.join(root, '.env'), 'utf8');

  it('records none for an install with no bootstrap checkout', () => {
    expect(recordGuardCores(path.join(root, 'plugins'))).toEqual({ value: 'none', recorded: true });
    expect(envFile()).toBe('NANOCLAW_GUARD_CORES=none\n');
  });

  it('records bootstrap when a checkout is present', () => {
    fs.mkdirSync(path.join(root, 'plugins', 'bootstrap'), { recursive: true });
    expect(recordGuardCores(path.join(root, 'plugins'))).toEqual({ value: 'bootstrap', recorded: true });
    expect(envFile()).toBe('NANOCLAW_GUARD_CORES=bootstrap\n');
  });

  it('records bootstrap for a dangling checkout link, which the host reads as configured', () => {
    fs.mkdirSync(path.join(root, 'plugins'));
    fs.symlinkSync(path.join(root, 'gone'), path.join(root, 'plugins', 'bootstrap'));
    expect(recordGuardCores(path.join(root, 'plugins'))).toEqual({ value: 'bootstrap', recorded: true });
  });

  it('records bootstrap over an earlier none once a checkout is there', () => {
    fs.writeFileSync(path.join(root, '.env'), 'NANOCLAW_GUARD_CORES=none\n');
    fs.mkdirSync(path.join(root, 'plugins', 'bootstrap'), { recursive: true });
    expect(recordGuardCores(path.join(root, 'plugins'))).toEqual({ value: 'bootstrap', recorded: true });
    expect(envFile()).toBe('NANOCLAW_GUARD_CORES=bootstrap\n');
  });

  it("keeps the operator's value on a later run", () => {
    fs.writeFileSync(path.join(root, '.env'), 'TZ=UTC\nNANOCLAW_GUARD_CORES=bootstrap\n');
    expect(recordGuardCores(path.join(root, 'plugins'))).toEqual({ value: 'bootstrap', recorded: false });
    expect(envFile()).toBe('TZ=UTC\nNANOCLAW_GUARD_CORES=bootstrap\n');
  });
});
