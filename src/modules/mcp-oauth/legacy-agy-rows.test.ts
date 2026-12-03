/**
 * An agy login imported before agy logged itself in leaves two integrations behind. Until the deploy runbook removes
 * them (docs/agy-login.md), the ordinary refresh keeps their bearers fresh without spreading them to the workgroup, and
 * `remove --delete-secret` clears each one, declaration first.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-oauth-legacy-agy-'));

vi.mock('../../config.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../config.js')>();
  return {
    ...real,
    get DATA_DIR() {
      return path.join(tmpRoot, 'data');
    },
    get GROUPS_DIR() {
      return path.join(tmpRoot, 'groups');
    },
  };
});

const secretWrites: Array<{ name: string; value: string }> = [];
const secretDeletes: string[] = [];
vi.mock('../../onecli-secret-writer.js', () => ({
  existingSecretOnHost: async (name: string) => ({ id: `id-${name}`, name }),
  putOnecliBearerSecret: async (spec: { name: string }, value: string) => {
    secretWrites.push({ name: spec.name, value });
    return { id: `id-${spec.name}`, name: spec.name };
  },
  findOnecliSecretByName: async () => undefined,
  deleteOnecliSecret: async (id: string) => {
    secretDeletes.push(id);
    return true;
  },
}));

import { readContainerConfig } from '../../container-config.js';
import { getAllWorkgroupOnecliSecrets } from '../../db/agent-groups.js';
import { closeDb, createAgentGroup, getDb, initMigratedTestDb } from '../../db/index.js';
import { getMcpOAuthIntegration, upsertMcpOAuthIntegration } from '../../db/mcp-oauth-integrations.js';
import { allowSubprocess, enforceHermeticity } from '../../test-hermeticity.js';
import { refreshExpiringMcpOAuthIntegrations, removeIntegration } from './service.js';
import { readMcpOAuthBundle, writeMcpOAuthBundle } from './store.js';

enforceHermeticity();
// The container.json update takes the cross-process config lock.
allowSubprocess(['flock']);

const USERINFO_SCOPES = 'openid https://www.googleapis.com/auth/userinfo.email';
const PAIR = [
  {
    name: 'agy-example',
    secret: 'AgyExample-MCP-Example',
    host: 'daily-cloudcode-pa.googleapis.com',
    path: null,
    scopes: null,
  },
  {
    name: 'agy-example-userinfo',
    secret: 'AgyExampleUserinfo-MCP-Example',
    host: 'www.googleapis.com',
    path: '/oauth2/v2/userinfo',
    scopes: USERINFO_SCOPES,
  },
] as const;

const tokenRequests: URLSearchParams[] = [];
const google = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
  tokenRequests.push(new URLSearchParams(String(init?.body)));
  return new Response(
    JSON.stringify({ access_token: `access-${tokenRequests.length}`, token_type: 'Bearer', expires_in: 3599 }),
    {
      status: 200,
      headers: { 'content-type': 'application/json' },
    },
  );
});

beforeEach(async () => {
  await initMigratedTestDb();
  const now = new Date().toISOString();
  await getDb().run("INSERT INTO workgroups (id, display_name, created_at) VALUES ('wg-example', 'example', ?)", now);
  await createAgentGroup({
    id: 'ag-example',
    name: 'example',
    folder: 'example',
    agent_provider: null,
    created_at: now,
  });
  await getDb().run("UPDATE agent_groups SET workgroup_id = 'wg-example' WHERE id = 'ag-example'");
  fs.mkdirSync(path.join(tmpRoot, 'groups', 'example'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpRoot, 'groups', 'example', 'container.json'),
    JSON.stringify({ provider: 'agy', onecliSecrets: ['Exa', ...PAIR.map((p) => p.secret)] }),
  );
  for (const p of PAIR) {
    await upsertMcpOAuthIntegration({
      name: p.name,
      agent_group_id: 'ag-example',
      mcp_url: `https://${p.host}`,
      resource: null,
      grant_type: 'authorization_code',
      authorization_endpoint: 'https://accounts.google.com/o/oauth2/auth',
      token_endpoint: 'https://oauth2.googleapis.com/token',
      registration_endpoint: null,
      issuer: 'https://accounts.google.com',
      scopes: p.scopes,
      redirect_uri: 'https://antigravity.google/oauth-callback',
      bearer_secret_name: p.secret,
      bearer_secret_id: `id-${p.secret}`,
      host_pattern: p.host,
      path_pattern: p.path,
      status: 'active',
      status_detail: null,
      expires_at: '2026-01-01T00:00:00.000Z',
      last_refresh_at: null,
    });
    writeMcpOAuthBundle({
      name: p.name,
      clientId: 'client-example',
      clientSecret: 'secret-example',
      refreshToken: 'refresh-example',
      updatedAt: '',
    });
  }
  secretWrites.length = 0;
  secretDeletes.length = 0;
  tokenRequests.length = 0;
});

afterEach(async () => {
  await closeDb();
  fs.rmSync(path.join(tmpRoot, 'data'), { recursive: true, force: true });
  fs.rmSync(path.join(tmpRoot, 'groups'), { recursive: true, force: true });
});

afterAll(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

describe('a legacy agy pair before its one-time removal', () => {
  it("is refreshed at each row's own scope and stays declared on the group alone", async () => {
    const outcome = await refreshExpiringMcpOAuthIntegrations(google);

    expect(outcome.refreshed.sort()).toEqual(['agy-example', 'agy-example-userinfo']);
    expect(tokenRequests.map((r) => r.get('scope'))).toEqual(expect.arrayContaining([null, USERINFO_SCOPES]));
    expect(secretWrites.map((w) => w.name).sort()).toEqual(PAIR.map((p) => p.secret).sort());
    expect(readContainerConfig('example').onecliSecrets).toEqual(['Exa', ...PAIR.map((p) => p.secret)]);
    expect((await getAllWorkgroupOnecliSecrets()).flatMap((w) => w.secrets)).toEqual([]);
  });

  it("is cleared by remove --delete-secret, declaration first, keeping the group's other secrets", async () => {
    for (const p of PAIR) {
      const removed = await removeIntegration(p.name, { deleteSecret: true });
      expect(removed).toMatchObject({
        removedRow: true,
        removedBundle: true,
        removedSecret: true,
        undeclaredSecret: true,
      });
      expect(await getMcpOAuthIntegration(p.name)).toBeUndefined();
      expect(readMcpOAuthBundle(p.name)).toBeUndefined();
    }
    expect(secretDeletes).toEqual(PAIR.map((p) => `id-${p.secret}`));
    expect(readContainerConfig('example').onecliSecrets).toEqual(['Exa']);
  });
});
