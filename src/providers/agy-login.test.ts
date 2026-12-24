/**
 * The fleet's agy login on the host: what a spawn copies, how a host that imported a grant before agy logged itself in
 * seeds it, and when the owner is paged.
 */
import fs from 'fs';
import path from 'path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { TEST_ROOT, pages } = vi.hoisted(() => ({
  TEST_ROOT: uniqueTmpRoot('agy-login'),
  pages: [] as Array<{ title: string; body: string }>,
}));

vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  DATA_DIR: `${TEST_ROOT}/data`,
  GROUPS_DIR: `${TEST_ROOT}/groups`,
}));

const { spawnProviders } = vi.hoisted(() => ({ spawnProviders: new Map<string, string>() }));
vi.mock('../container-runner.js', () => ({
  containerSpawnProvider: (sessionId: string) => spawnProviders.get(sessionId) ?? null,
}));

vi.mock('../notify-owner.js', () => ({
  notifyOwner: vi.fn(async (opts: { title: string; body: string }) => {
    pages.push({ title: opts.title, body: opts.body });
    return { code: 0, message: 'delivered' };
  }),
}));

import { closeDb, createAgentGroup, initMigratedTestDb } from '../db/index.js';
import { getMcpOAuthIntegration, upsertMcpOAuthIntegration } from '../db/mcp-oauth-integrations.js';
import { writeMcpOAuthBundle } from '../modules/mcp-oauth/store.js';
import type { Session } from '../types.js';
import {
  _resetAgyLoginAlertsForTesting,
  agyLoginFile,
  agyLoginFileFor,
  agyLoginForSpawn,
  handleProviderLoginRefused,
  readAgyLogin,
  removeOrphanedAgyLogins,
  removeSessionAgyLogin,
  writeSessionAgyLogin,
  seedAgyLoginFromLegacyGrant,
} from './agy-login.js';

const DATA_DIR = `${TEST_ROOT}/data`;
const REFRESH = 'refresh-token-SENTINEL-1f2e';
const SESSION = { id: 'sess-example', agent_group_id: 'ag-example', agent_provider: 'agy' } as Session;

async function legacyRow(name: string, refreshToken: string | undefined, over: Record<string, unknown> = {}) {
  await upsertMcpOAuthIntegration({
    name,
    agent_group_id: 'ag-example',
    mcp_url: `https://${name}.example.test`,
    resource: null,
    grant_type: 'authorization_code',
    authorization_endpoint: 'https://accounts.google.com/o/oauth2/auth',
    token_endpoint: 'https://oauth2.googleapis.com/token',
    registration_endpoint: null,
    issuer: 'https://accounts.google.com',
    scopes: null,
    redirect_uri: 'https://antigravity.google/oauth-callback',
    bearer_secret_name: `${name}-secret`,
    bearer_secret_id: null,
    host_pattern: 'daily-cloudcode-pa.googleapis.com',
    path_pattern: null,
    status: 'active',
    status_detail: null,
    expires_at: null,
    last_refresh_at: null,
    ...over,
  });
  writeMcpOAuthBundle(
    { name, clientId: 'client-example', ...(refreshToken ? { refreshToken } : {}), updatedAt: '' },
    DATA_DIR,
  );
}

function writeLogin(contents: string): void {
  fs.mkdirSync(path.dirname(agyLoginFile()), { recursive: true, mode: 0o700 });
  fs.writeFileSync(agyLoginFile(), contents, { mode: 0o600 });
}

beforeEach(async () => {
  await initMigratedTestDb();
  await createAgentGroup({
    id: 'ag-example',
    name: 'example',
    folder: 'example',
    agent_provider: null,
    created_at: new Date().toISOString(),
  });
  pages.length = 0;
  spawnProviders.clear();
  _resetAgyLoginAlertsForTesting();
});

afterEach(async () => {
  await closeDb();
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
});

afterAll(() => fs.rmSync(TEST_ROOT, { recursive: true, force: true }));

describe('readAgyLogin', () => {
  it('returns the file as agy wrote it', () => {
    const login = JSON.stringify({ token: { access_token: 'a', refresh_token: REFRESH }, auth_method: 'consumer' });
    writeLogin(login);
    expect(readAgyLogin()).toBe(login);
  });

  it('refuses a link, and never quotes a file it cannot parse', () => {
    const real = path.join(TEST_ROOT, 'elsewhere');
    fs.mkdirSync(TEST_ROOT, { recursive: true });
    fs.writeFileSync(real, agyLoginFileFor(REFRESH));
    fs.mkdirSync(path.dirname(agyLoginFile()), { recursive: true, mode: 0o700 });
    fs.symlinkSync(real, agyLoginFile());
    expect(() => readAgyLogin()).toThrow(/is not a regular file/);

    fs.rmSync(agyLoginFile());
    writeLogin(`{"token": {"refresh_token": "${REFRESH}"`);
    let message = '';
    try {
      readAgyLogin();
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/holds no refresh token/);
    expect(message).not.toContain(REFRESH);
  });

  it('refuses a login another user could read, or a directory on its path they could reach', () => {
    writeLogin(agyLoginFileFor(REFRESH));
    fs.chmodSync(agyLoginFile(), 0o644);
    expect(() => readAgyLogin()).toThrow(/open to other users \(mode 644; needs 600\)/);
    fs.chmodSync(agyLoginFile(), 0o600);
    fs.chmodSync(path.join(DATA_DIR, 'agy-login'), 0o755);
    expect(() => readAgyLogin()).toThrow(/agy-login is open to other users \(mode 755; needs 700\)/);
  });
});

describe('seedAgyLoginFromLegacyGrant', () => {
  it("writes agy's own token file from the imported refresh token, private, and leaves the grant alone", async () => {
    await legacyRow('agy-example', REFRESH);
    await legacyRow('agy-example-userinfo', REFRESH, {
      host_pattern: 'www.googleapis.com',
      path_pattern: '/oauth2/v2/userinfo',
    });

    expect(await seedAgyLoginFromLegacyGrant()).toBe(true);

    const written = JSON.parse(fs.readFileSync(agyLoginFile(), 'utf-8'));
    expect(written).toEqual({
      token: {
        access_token: 'seed-placeholder',
        token_type: 'Bearer',
        refresh_token: REFRESH,
        expiry: '1970-01-01T00:00:00Z',
      },
      auth_method: 'consumer',
      id_token_email: 'agent@example.invalid',
    });
    expect(fs.statSync(agyLoginFile()).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(agyLoginFile())).mode & 0o777).toBe(0o700);
    expect(await getMcpOAuthIntegration('agy-example')).toBeDefined();
  });

  it('takes the main row, and two imports of the same account still seed', async () => {
    await legacyRow('agy-one', REFRESH);
    await legacyRow('agy-two', REFRESH);
    await legacyRow('agy-one-userinfo', 'a-userinfo-bundle-token', {
      host_pattern: 'www.googleapis.com',
      path_pattern: '/oauth2/v2/userinfo',
    });
    expect(await seedAgyLoginFromLegacyGrant()).toBe(true);
    expect(JSON.parse(fs.readFileSync(agyLoginFile(), 'utf-8')).token.refresh_token).toBe(REFRESH);
  });

  it('seeds nothing without an imported grant, or when two main rows disagree', async () => {
    expect(await seedAgyLoginFromLegacyGrant()).toBe(false);

    await legacyRow('other-login', REFRESH, { redirect_uri: 'http://127.0.0.1:8765/callback' });
    await legacyRow('agy-no-token', undefined);
    expect(await seedAgyLoginFromLegacyGrant()).toBe(false);

    await legacyRow('agy-one', 'refresh-one');
    await legacyRow('agy-two', 'refresh-two');
    expect(await seedAgyLoginFromLegacyGrant()).toBe(false);
    expect(fs.existsSync(agyLoginFile())).toBe(false);
  });

  it('takes the import NANOCLAW_AGY_FLEET_LOGIN names among disagreeing ones, and refuses when it names none', async () => {
    await legacyRow('agy-one', 'refresh-one');
    await legacyRow('agy-two', 'refresh-two');
    vi.stubEnv('NANOCLAW_AGY_FLEET_LOGIN', 'agy-two');
    try {
      expect(await seedAgyLoginFromLegacyGrant()).toBe(true);
      expect(JSON.parse(fs.readFileSync(agyLoginFile(), 'utf-8')).token.refresh_token).toBe('refresh-two');

      fs.rmSync(agyLoginFile());
      vi.stubEnv('NANOCLAW_AGY_FLEET_LOGIN', 'agy-gone');
      expect(await seedAgyLoginFromLegacyGrant()).toBe(false);
      expect(fs.existsSync(agyLoginFile())).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('never replaces a login installed while it ran', async () => {
    await legacyRow('agy-example', REFRESH);
    const relogin = agyLoginFileFor('refresh-token-from-a-fresh-login');
    writeLogin(relogin);
    await seedAgyLoginFromLegacyGrant();
    expect(fs.readFileSync(agyLoginFile(), 'utf-8')).toBe(relogin);
    expect(fs.readdirSync(path.dirname(agyLoginFile()))).toEqual(['antigravity-oauth-token']);
  });
});

describe('agyLoginForSpawn', () => {
  it('seeds a missing login from the imported grant and hands it to the spawn', async () => {
    await legacyRow('agy-example', REFRESH);
    expect(JSON.parse(await agyLoginForSpawn()).token.refresh_token).toBe(REFRESH);
    expect(pages).toEqual([]);
  });

  it('pages the owner once per problem with the login command, and again after a working login', async () => {
    await expect(agyLoginForSpawn()).rejects.toThrow(/no agy login at .*agy acp --login/);
    await expect(agyLoginForSpawn()).rejects.toThrow(/no agy login/);
    await vi.waitFor(() => expect(pages).toHaveLength(1));
    expect(pages[0].title).toMatch(/agy login missing/);
    expect(pages[0].body).toContain(`HOME=${DATA_DIR}/agy-login`);
    expect(pages[0].body).toContain('agy acp --login');

    writeLogin(agyLoginFileFor(REFRESH));
    await agyLoginForSpawn();
    fs.rmSync(agyLoginFile());
    await expect(agyLoginForSpawn()).rejects.toThrow(/no agy login/);
    await vi.waitFor(() => expect(pages).toHaveLength(2));
  });
});

describe('handleProviderLoginRefused', () => {
  it('pages once per login file, and again once the login is replaced', async () => {
    writeLogin(agyLoginFileFor(REFRESH));
    spawnProviders.set(SESSION.id, 'agy');
    const report = { action: 'provider_login_refused', provider: 'agy', message: 'authentication failed or timed out' };

    await handleProviderLoginRefused(report, SESSION);
    await handleProviderLoginRefused(report, SESSION);
    await vi.waitFor(() => expect(pages).toHaveLength(1));
    expect(pages[0].title).toMatch(/agy login refused/);
    expect(pages[0].body).toContain('agy acp --login');
    expect(pages[0].body).not.toContain('authentication failed');

    // A successful spawn in between must not re-arm it: every container copies the same dead login.
    await agyLoginForSpawn();
    await handleProviderLoginRefused(report, SESSION);
    expect(pages).toHaveLength(1);

    const later = new Date(Date.now() + 60_000);
    writeLogin(agyLoginFileFor('refresh-token-after-a-new-login'));
    fs.utimesSync(agyLoginFile(), later, later);
    await handleProviderLoginRefused(report, SESSION);
    await vi.waitFor(() => expect(pages).toHaveLength(2));
  });

  it('pages nobody for a report naming another provider, or from a session this host did not spawn on agy', async () => {
    writeLogin(agyLoginFileFor(REFRESH));
    spawnProviders.set(SESSION.id, 'agy');
    await handleProviderLoginRefused({ provider: 'claude', message: 'authentication failed' }, SESSION);
    spawnProviders.set(SESSION.id, 'claude');
    await handleProviderLoginRefused({ provider: 'agy', message: 'authentication failed' }, SESSION);
    spawnProviders.delete(SESSION.id);
    await handleProviderLoginRefused({ provider: 'agy', message: 'authentication failed' }, SESSION);
    expect(pages).toEqual([]);
  });
});

describe('session copies', () => {
  it("are written private under the login's own directory, and removed with the session's agy runs", () => {
    const copy = writeSessionAgyLogin('sess-example', agyLoginFileFor(REFRESH));
    expect(copy).toBe(path.join(DATA_DIR, 'agy-login', 'sessions', 'sess-example', 'antigravity-oauth-token'));
    expect(fs.statSync(copy).mode & 0o777).toBe(0o600);
    for (const dir of [path.dirname(copy), path.dirname(path.dirname(copy)), path.join(DATA_DIR, 'agy-login')]) {
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    }
    writeSessionAgyLogin('sess-example', agyLoginFileFor('refresh-token-two'));
    expect(JSON.parse(fs.readFileSync(copy, 'utf-8')).token.refresh_token).toBe('refresh-token-two');

    removeSessionAgyLogin('sess-example');
    expect(fs.existsSync(path.dirname(copy))).toBe(false);
  });

  it('that cannot be listed never stop the boot', () => {
    fs.mkdirSync(path.join(DATA_DIR, 'agy-login'), { recursive: true });
    fs.writeFileSync(path.join(DATA_DIR, 'agy-login', 'sessions'), 'not a directory');
    expect(() => removeOrphanedAgyLogins(new Set())).not.toThrow();
  });

  it('refuse a session id that is not one path segment', () => {
    expect(() => writeSessionAgyLogin('../escape', agyLoginFileFor(REFRESH))).toThrow(/path segment/);
    removeSessionAgyLogin('..');
    expect(fs.existsSync(DATA_DIR)).toBe(false);
  });
});
