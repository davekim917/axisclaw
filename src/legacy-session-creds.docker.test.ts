import fs from 'fs';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const { TEST_ROOT } = vi.hoisted(() => ({ TEST_ROOT: uniqueTmpRoot('legacy-session-creds-docker') }));

vi.mock('./config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./config.js')>()),
  DATA_DIR: `${TEST_ROOT}/data`,
}));

import { CONTAINER_IMAGE } from './config.js';
import { CONTAINER_RUNTIME_BIN, runRuntime } from './container-runtime.js';
import { retireLegacySessionCreds } from './legacy-session-creds.js';
import { allowSubprocess } from './test-hermeticity.js';

// Opt-in: it starts a real container from an agent image. The nightly ci-full sandbox-tests job builds one and runs it.
describe.skipIf(process.env.NANOCLAW_DOCKER_TESTS !== '1')('retireLegacySessionCreds in a real container', () => {
  // A worktree derives its own image name; this names an agent image that exists on the machine.
  const image = process.env.NANOCLAW_DOCKER_TEST_IMAGE ?? CONTAINER_IMAGE;
  const sessions = path.join(TEST_ROOT, 'data', 'v2-sessions', 'ag-docker');
  const external = path.join(TEST_ROOT, 'other-tenant');

  beforeAll(() => {
    allowSubprocess([CONTAINER_RUNTIME_BIN]);
    fs.mkdirSync(path.join(external, 'aws'), { recursive: true });
    fs.writeFileSync(path.join(external, 'aws', 'credentials'), 'other tenant');
  });

  afterAll(() => {
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  it('deletes the legacy kind dirs and keeps the agent files and every link target', async () => {
    const dir = path.join(sessions, 'sess-legacy');
    fs.mkdirSync(path.join(dir, 'creds', 'aws'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.host'));
    fs.writeFileSync(path.join(dir, 'creds', 'aws', 'credentials'), '[revoked]\n');
    fs.mkdirSync(path.join(dir, 'creds', 'snowflake'));
    fs.writeFileSync(path.join(dir, 'creds', 'notes.md'), 'agent work');
    fs.symlinkSync(external, path.join(dir, 'creds', 'dbt'));

    await retireLegacySessionCreds(dir, image);

    expect(fs.readdirSync(path.join(dir, 'creds')).sort()).toEqual(['dbt', 'notes.md']);
    expect(fs.readlinkSync(path.join(dir, 'creds', 'dbt'))).toBe(external);
    expect(fs.readFileSync(path.join(external, 'aws', 'credentials'), 'utf8')).toBe('other tenant');
  }, 60_000);

  it('leaves a host directory behind a planted creds link intact', async () => {
    const dir = path.join(sessions, 'sess-planted');
    fs.mkdirSync(path.join(dir, '.host'), { recursive: true });
    fs.symlinkSync(external, path.join(dir, 'creds'));

    await retireLegacySessionCreds(dir, image);

    expect(fs.readlinkSync(path.join(dir, 'creds'))).toBe(external);
    expect(fs.readdirSync(external)).toEqual(['aws']);
    expect(fs.readFileSync(path.join(external, 'aws', 'credentials'), 'utf8')).toBe('other tenant');
  }, 60_000);

  it('fails when a staged directory survives the removal', async () => {
    const dir = path.join(sessions, 'sess-stuck');
    fs.mkdirSync(path.join(dir, 'creds', 'aws', 'locked'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.host'));
    fs.writeFileSync(path.join(dir, 'creds', 'aws', 'locked', 'f'), 'x');
    fs.chmodSync(path.join(dir, 'creds', 'aws', 'locked'), 0o555);
    try {
      await expect(retireLegacySessionCreds(dir, image)).rejects.toThrow();
    } finally {
      fs.chmodSync(path.join(dir, 'creds', 'aws', 'locked'), 0o755);
    }
  }, 60_000);

  it('fails when creds cannot be searched to see what is left', async () => {
    const dir = path.join(sessions, 'sess-unsearchable');
    fs.mkdirSync(path.join(dir, 'creds', 'aws'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.host'));
    fs.chmodSync(path.join(dir, 'creds'), 0o600);
    try {
      await expect(retireLegacySessionCreds(dir, image)).rejects.toThrow('creds is not searchable');
    } finally {
      fs.chmodSync(path.join(dir, 'creds'), 0o755);
    }
  }, 60_000);

  it('replaces a stale helper left under the same name', async () => {
    const id = `sess-stale-${process.pid}-${Date.now()}`;
    const dir = path.join(sessions, id);
    fs.mkdirSync(path.join(dir, 'creds', 'aws'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.host'));
    const name = `nanoclaw-legacy-creds-${id}`;
    await runRuntime(['create', '--name', name, image, 'true'], 30_000);
    try {
      await retireLegacySessionCreds(dir, image);

      expect(fs.existsSync(path.join(dir, 'creds'))).toBe(false);
    } finally {
      await runRuntime(['rm', '-f', name], 30_000);
    }
  }, 60_000);
});
