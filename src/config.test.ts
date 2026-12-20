import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { getContainerImageBase } from './install-slug.js';

describe('TASK_SCRIPT_TIMEOUT_MS', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  // The constant is captured at module import (config.ts documents the
  // import-order trap itself), so each case re-imports with its own env.
  it('defaults to 120s when the env var is absent', async () => {
    vi.resetModules();
    delete process.env.NANOCLAW_TASK_SCRIPT_TIMEOUT_MS;
    const cfg = await import('./config.js');
    expect(cfg.TASK_SCRIPT_TIMEOUT_MS).toBe(120_000);
  });

  it('clamps absurd overrides to ten minutes', async () => {
    vi.resetModules();
    vi.stubEnv('NANOCLAW_TASK_SCRIPT_TIMEOUT_MS', '120000000');
    const cfg = await import('./config.js');
    expect(cfg.TASK_SCRIPT_TIMEOUT_MS).toBe(600_000);
  });

  it('accepts a sane override and rejects garbage back to the default', async () => {
    vi.resetModules();
    vi.stubEnv('NANOCLAW_TASK_SCRIPT_TIMEOUT_MS', '45000');
    let cfg = await import('./config.js');
    expect(cfg.TASK_SCRIPT_TIMEOUT_MS).toBe(45_000);

    vi.resetModules();
    vi.stubEnv('NANOCLAW_TASK_SCRIPT_TIMEOUT_MS', 'not-a-number');
    cfg = await import('./config.js');
    expect(cfg.TASK_SCRIPT_TIMEOUT_MS).toBe(120_000);
  });
});

describe('REPOSITORY_MOUNT_QUIESCENCE_TIMEOUT_MS', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  // Ten minutes, not the 120s that still applies to every other quiescence
  // caller: publish/transfer run off the serial delivery drain, so waiting
  // longer for siblings to reach a safe point no longer freezes the fleet.
  it('defaults to ten minutes when the env var is absent', async () => {
    vi.resetModules();
    delete process.env.NANOCLAW_REPOSITORY_QUIESCE_TIMEOUT_MS;
    const cfg = await import('./config.js');
    expect(cfg.REPOSITORY_MOUNT_QUIESCENCE_TIMEOUT_MS).toBe(600_000);
  });

  it('accepts an override, clamps an absurd one to thirty minutes, and rejects garbage', async () => {
    vi.resetModules();
    vi.stubEnv('NANOCLAW_REPOSITORY_QUIESCE_TIMEOUT_MS', '900000');
    let cfg = await import('./config.js');
    expect(cfg.REPOSITORY_MOUNT_QUIESCENCE_TIMEOUT_MS).toBe(900_000);

    vi.resetModules();
    vi.stubEnv('NANOCLAW_REPOSITORY_QUIESCE_TIMEOUT_MS', '120000000');
    cfg = await import('./config.js');
    expect(cfg.REPOSITORY_MOUNT_QUIESCENCE_TIMEOUT_MS).toBe(30 * 60_000);

    vi.resetModules();
    vi.stubEnv('NANOCLAW_REPOSITORY_QUIESCE_TIMEOUT_MS', 'not-a-number');
    cfg = await import('./config.js');
    expect(cfg.REPOSITORY_MOUNT_QUIESCENCE_TIMEOUT_MS).toBe(600_000);
  });

  it('leaves the task-script knob on its own default and ceiling', async () => {
    vi.resetModules();
    vi.stubEnv('NANOCLAW_TASK_SCRIPT_TIMEOUT_MS', '120000000');
    const cfg = await import('./config.js');
    expect(cfg.TASK_SCRIPT_TIMEOUT_MS).toBe(600_000);
  });
});

describe('.env allowlist and defaults in config.ts', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('includes every envConfig.<KEY> read in config.ts inside the readEnvFile allowlist', () => {
    const source = fs.readFileSync(path.join(import.meta.dirname, 'config.ts'), 'utf-8');
    const allowlistMatch = source.match(/const envConfig = readEnvFile\(\[([\s\S]*?)\]\);/);
    expect(allowlistMatch).not.toBeNull();
    const allowlisted = new Set([...allowlistMatch![1].matchAll(/'([A-Z0-9_]+)'/g)].map((m) => m[1]));
    const accessed = new Set([...source.matchAll(/\benvConfig\.([A-Z0-9_]+)\b/g)].map((m) => m[1]));

    expect(accessed.size).toBeGreaterThan(0);
    for (const key of accessed) {
      expect(allowlisted.has(key), `envConfig.${key} is read in config.ts but missing from readEnvFile([...])`).toBe(
        true,
      );
    }
    for (const key of allowlisted) {
      expect(accessed.has(key), `${key} is in readEnvFile([...]) but never read via envConfig.${key}`).toBe(true);
    }
  });

  it('honors .env values when process.env keys are unset', async () => {
    const origCwd = process.cwd();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-config-env-'));
    const envKeys = [
      'DEFAULT_AGENT_PROVIDER',
      'CONTAINER_TIMEOUT',
      'IDLE_TIMEOUT',
      'MAX_MESSAGES_PER_PROMPT',
      'CONTAINER_IMAGE',
      'CONTAINER_IMAGE_BASE',
      'CONTAINER_MAX_OUTPUT_SIZE',
    ] as const;
    const saved = new Map<string, string | undefined>();
    for (const key of envKeys) {
      saved.set(key, process.env[key]);
      delete process.env[key];
    }

    try {
      fs.writeFileSync(
        path.join(tmpDir, '.env'),
        [
          'DEFAULT_AGENT_PROVIDER=codex',
          'CONTAINER_TIMEOUT=900000',
          'IDLE_TIMEOUT=600000',
          'MAX_MESSAGES_PER_PROMPT=25',
          'CONTAINER_IMAGE=example-agent:custom',
          'CONTAINER_IMAGE_BASE=example-agent-base',
          'CONTAINER_MAX_OUTPUT_SIZE=2048',
        ].join('\n') + '\n',
      );
      process.chdir(tmpDir);
      vi.resetModules();
      const cfg = await import('./config.js');
      expect(cfg.DEFAULT_AGENT_PROVIDER).toBe('codex');
      expect(cfg.CONTAINER_TIMEOUT).toBe(900_000);
      expect(cfg.IDLE_TIMEOUT).toBe(600_000);
      expect(cfg.MAX_MESSAGES_PER_PROMPT).toBe(25);
      expect(cfg.CONTAINER_IMAGE).toBe('example-agent:custom');
      expect(cfg.CONTAINER_IMAGE_BASE).toBe('example-agent-base');
      expect(cfg.CONTAINER_MAX_OUTPUT_SIZE).toBe(2048);

      fs.writeFileSync(path.join(tmpDir, '.env'), 'CONTAINER_IMAGE_BASE=example-agent-base\n');
      vi.resetModules();
      const baseOnlyCfg = await import('./config.js');
      expect(baseOnlyCfg.CONTAINER_IMAGE_BASE).toBe('example-agent-base');
      expect(baseOnlyCfg.CONTAINER_IMAGE).toBe('example-agent-base:latest');
    } finally {
      process.chdir(origCwd);
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('resolves CONTAINER_IMAGE and CONTAINER_IMAGE_BASE from .env or install default, ignoring process.env', async () => {
    const origCwd = process.cwd();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-config-img-'));
    vi.stubEnv('CONTAINER_IMAGE', 'inherited:wrong');
    vi.stubEnv('CONTAINER_IMAGE_BASE', 'inherited-wrong');

    try {
      process.chdir(tmpDir);
      const expectedDefaultBase = getContainerImageBase(process.cwd());

      fs.writeFileSync(
        path.join(tmpDir, '.env'),
        'CONTAINER_IMAGE=example-agent:custom\nCONTAINER_IMAGE_BASE=example-agent-base\n',
      );
      vi.resetModules();
      const bothCfg = await import('./config.js');
      expect(bothCfg.CONTAINER_IMAGE_BASE).toBe('example-agent-base');
      expect(bothCfg.CONTAINER_IMAGE).toBe('example-agent:custom');

      fs.writeFileSync(path.join(tmpDir, '.env'), 'CONTAINER_IMAGE_BASE=example-agent-base\n');
      vi.resetModules();
      const baseOnlyCfg = await import('./config.js');
      expect(baseOnlyCfg.CONTAINER_IMAGE_BASE).toBe('example-agent-base');
      expect(baseOnlyCfg.CONTAINER_IMAGE).toBe('example-agent-base:latest');

      fs.rmSync(path.join(tmpDir, '.env'), { force: true });
      vi.resetModules();
      const defaultCfg = await import('./config.js');
      expect(defaultCfg.CONTAINER_IMAGE_BASE).toBe(expectedDefaultBase);
      expect(defaultCfg.CONTAINER_IMAGE).toBe(`${expectedDefaultBase}:latest`);
    } finally {
      process.chdir(origCwd);
      vi.unstubAllEnvs();
      vi.resetModules();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('NANOCLAW_GUARD_CORES', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it.each([
    ['none', 'none'],
    [' none ', 'none'],
    ['bootstrap', 'bootstrap'],
    ['off', 'bootstrap'],
    [undefined, undefined],
    ['', undefined],
  ])('reads %j as %s: an unknown value counts as a recorded checkout', async (raw, expected) => {
    const { guardCoresSetting } = await import('./config.js');
    expect(guardCoresSetting(raw)).toBe(expected);
  });

  it('is read from .env only, so a process env var cannot change it', async () => {
    const origCwd = process.cwd();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-cores-env-'));
    vi.stubEnv('NANOCLAW_GUARD_CORES', 'none');
    try {
      process.chdir(tmpDir);
      vi.resetModules();
      expect((await import('./config.js')).GUARD_CORES).toBeUndefined();
      fs.writeFileSync(path.join(tmpDir, '.env'), 'NANOCLAW_GUARD_CORES=none\n');
      vi.resetModules();
      expect((await import('./config.js')).GUARD_CORES).toBe('none');
    } finally {
      process.chdir(origCwd);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
