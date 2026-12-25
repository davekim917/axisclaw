import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const dirs = vi.hoisted(() => {
  const testRoot = uniqueTmpRoot('capabilities-test');
  return {
    TEST_ROOT: testRoot,
    GROUPS_DIR: `${testRoot}/groups`,
    DATA_DIR: `${testRoot}/data`,
  };
});

vi.mock('./config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./config.js')>()),
  GROUPS_DIR: dirs.GROUPS_DIR,
  // Hermetic: the plugin scope policy (src/plugin-scopes.ts) must never be read from the host.
  DATA_DIR: dirs.DATA_DIR,
}));

import { boundedNameList, buildSessionServicesSnapshot, getHostCapabilities } from './capabilities.js';
import { __resetCachesForTest, __setSecretsCacheForTest } from './onecli-secrets.js';
import { closeDb, createAgentGroup, getRawDb, initMigratedTestDb } from './db/index.js';
import { writeContainerConfig } from './container-config.js';
import { SIBLING_BOUND_FIELDS } from './sibling-parity.js';
import { PRE_TURN_BOUNDS, boundedCapabilities, type ContextNotice } from './modules/memory/pre-turn-context.js';
import type { AgentGroup } from './types.js';
import { DEFAULT_FLEET_MCP_SERVERS } from './fleet-mcp-default-servers.js';
import { resolveScopedCredentialEnv } from './container-runner.js';
import { containerRunsAsHostUser } from './github-token-file.js';

// The public export seeds no fleet MCP servers; src/fleet-mcp-default-servers.test.ts keeps the seed non-empty here.
const itSeeded = it.skipIf(Object.keys(DEFAULT_FLEET_MCP_SERVERS).length === 0);

function group(id: string, folder: string): AgentGroup {
  return { id, name: folder, folder, agent_provider: null, created_at: new Date().toISOString() } as AgentGroup;
}

function insertWorkgroup(id: string, onecliSecrets: string[]): void {
  getRawDb()
    .prepare(
      `INSERT INTO workgroups (id, display_name, onecli_secrets, mnemon_store_id, created_at)
       VALUES (?, ?, ?, ?, datetime('now'))`,
    )
    .run(id, id, JSON.stringify(onecliSecrets), `ag-${id}`);
}

async function createGroupInWorkgroup(agentGroup: AgentGroup, workgroupId: string): Promise<void> {
  await createAgentGroup(agentGroup);
  getRawDb().prepare('UPDATE agent_groups SET workgroup_id = ? WHERE id = ?').run(workgroupId, agentGroup.id);
  writeContainerConfig(agentGroup.folder, {
    mcpServers: {},
    packages: { apt: [], npm: [] },
    additionalMounts: [],
    skills: 'all',
    tools: [],
  });
}

beforeEach(async () => {
  fs.rmSync(dirs.TEST_ROOT, { recursive: true, force: true });
  fs.mkdirSync(dirs.GROUPS_DIR, { recursive: true });
  await initMigratedTestDb();
});

afterEach(async () => {
  await closeDb();
  fs.rmSync(dirs.TEST_ROOT, { recursive: true, force: true });
  // vitest.config.ts sets no `unstubEnvs`, so it defaults to false and
  // vi.stubEnv survives the test — leaking into later tests in this file and,
  // since process.env is per worker process, into later files in the same
  // worker. The GitHub capability gate keys off GITHUB_TOKEN, so a leaked stub
  // silently flips other tests into a token-present configuration.
  vi.unstubAllEnvs();
});

describe('buildSessionServicesSnapshot', () => {
  it('resolves Atlassian and SELECT configuration per folder without cross-folder leakage', async () => {
    const envNames = [
      'ATLASSIAN_BASE_URL',
      'ATLASSIAN_BASE_URL_TENANT_ALPHA',
      'ATLASSIAN_BASE_URL_TENANT_BETA',
      'SELECT_ORGANIZATION_ID',
      'SELECT_ORGANIZATION_ID_TENANT_ALPHA',
      'SELECT_ORGANIZATION_ID_TENANT_BETA',
    ];
    const original = new Map(envNames.map((name) => [name, process.env[name]]));
    for (const name of envNames) delete process.env[name];
    process.env.ATLASSIAN_BASE_URL_TENANT_ALPHA = 'https://example.atlassian.net';
    process.env.SELECT_ORGANIZATION_ID_TENANT_ALPHA = 'example-organization';

    try {
      insertWorkgroup('tenant-alpha', ['Select-Example']);
      const alpha = group('ag-tenant-alpha', 'tenant-alpha');
      await createGroupInWorkgroup(alpha, 'tenant-alpha');
      writeContainerConfig(alpha.folder, {
        mcpServers: {},
        packages: { apt: [], npm: [] },
        additionalMounts: [],
        skills: 'all',
        tools: ['atlassian'],
      });

      insertWorkgroup('tenant-beta', ['Select-Example']);
      const beta = group('ag-tenant-beta', 'tenant-beta');
      await createGroupInWorkgroup(beta, 'tenant-beta');
      writeContainerConfig(beta.folder, {
        mcpServers: {},
        packages: { apt: [], npm: [] },
        additionalMounts: [],
        skills: 'all',
        tools: ['atlassian'],
      });

      const alphaSnapshot = buildSessionServicesSnapshot(alpha.id);
      const alphaAtlassian = (await alphaSnapshot).services.find((service) => service.name.startsWith('Atlassian'));
      const alphaSelect = (await alphaSnapshot).services.find((service) => service.name.startsWith('SELECT'));
      expect(alphaAtlassian?.useFor).toContain('https://example.atlassian.net');
      expect(alphaSelect?.useFor).toContain('/api/example-organization/');

      const betaSnapshot = buildSessionServicesSnapshot(beta.id);
      const betaAtlassian = (await betaSnapshot).services.find((service) => service.name.startsWith('Atlassian'));
      const betaSelect = (await betaSnapshot).services.find((service) => service.name.startsWith('SELECT'));
      expect(betaAtlassian?.useFor).toContain('ATLASSIAN_BASE_URL is not configured');
      expect(betaAtlassian?.useFor).not.toContain('https://example.atlassian.net');
      expect(betaSelect?.useFor).toContain('/api/<organization_id>/');
      expect(betaSelect?.useFor).toContain('SELECT_ORGANIZATION_ID is not configured');
      expect(betaSelect?.useFor).not.toContain('example-organization');
    } finally {
      for (const [name, value] of original) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it('surfaces Cloudflare when the workgroup secret and MCP server are both wired', async () => {
    insertWorkgroup('example-studio', ['Cloudflare-ExampleStudio']);
    const ag = group('ag-example-studio', 'example-studio');
    await createGroupInWorkgroup(ag, 'example-studio');
    writeContainerConfig(ag.folder, {
      mcpServers: {
        'cloudflare-api': {
          command: 'bun',
          args: ['/app/src/remote-mcp-bridge.ts', 'https://mcp.cloudflare.com/mcp'],
          env: {
            REMOTE_MCP_NAME: 'cloudflare-api',
            REMOTE_MCP_AUTHORIZATION: 'Bearer placeholder',
          },
        },
      },
      packages: { apt: [], npm: [] },
      additionalMounts: [],
      skills: 'all',
      tools: [],
    });

    const snapshot = buildSessionServicesSnapshot(ag.id);

    const service = (await snapshot).services.find((s) => s.name === 'Cloudflare');
    expect(service).toBeDefined();
    expect(service?.mcpNamespace).toBe('mcp__cloudflare-api__*');
    expect(service?.scopes).toEqual(['example-studio']);
    expect(service?.useFor).toContain('mcp.cloudflare.com/mcp');
    expect(service?.useFor).toContain('mcp__cloudflare-api__search');
    expect(service?.useFor).toContain('mcp__cloudflare-api__execute');
    expect(service?.useFor).toContain('S3-compatible access-key/secret pair is not exposed');

    // ...and the roster line the agent actually reads names the same handle.
    const entry = boundedCapabilities(await snapshot, []).services.find((s) => s.name === 'Cloudflare');
    expect(entry?.via).toBe('mcp__cloudflare-api__*');
  });

  it('keeps every authored capability detail inside the pre-turn truncation bound', async () => {
    // These strings no longer ride in the pre-turn block — the roster does, and
    // `get_capabilities({ service })` serves these whole. But the operative
    // sentence of each one ("never tell the owner you can't X without first
    // trying Y") is still written LAST, so any future clip from the END would
    // remove exactly the part that does the work, and an entry that outgrows
    // `capabilityDetailChars` is one the runner's fresh-context fallback would
    // also have to shorten. Keep the ceiling as an authoring bound: fail here,
    // then tighten the prose or raise the bound deliberately.
    //
    // Exercised through an OWNER-SAFE session, not a bare group-level snapshot.
    // Without a messaging group `sessionKnown` is false, which routes Slack to
    // a short "withheld in this snapshot" string and skips the long
    // file-attachment prose entirely — the branch most at risk would never be
    // measured, and the guard would pass while the real string overflowed.
    insertWorkgroup('example-retail', [
      'Slack-User-Token-ExampleRetail',
      'Cloudflare-ExampleRetail',
      'Wix-ExampleRetail',
    ]);
    const ag = group('ag-wide', 'example-retail-wide');
    await createGroupInWorkgroup(ag, 'example-retail');
    const OWNER_SAFE_MG = 'mg-owner-dm';
    writeContainerConfig(ag.folder, {
      mcpServers: {},
      packages: { apt: [], npm: [] },
      additionalMounts: [],
      skills: 'all',
      tools: [],
      slack_user_token: { enabled: true, also_allowed_in: [OWNER_SAFE_MG] },
    } as Parameters<typeof writeContainerConfig>[1]);
    vi.stubEnv('GITHUB_TOKEN', 'dummy');

    const snapshot = buildSessionServicesSnapshot(ag.id, OWNER_SAFE_MG);
    expect((await snapshot).services.length).toBeGreaterThan(0);

    // Guard the guard: prove we actually took the owner-safe branch, so this
    // test can never silently regress into measuring the short string again.
    const slack = (await snapshot).services.find((s) => s.name === 'Slack');
    expect(slack?.useFor).toContain('LIVE in THIS session');

    const oversized = (await snapshot).services.flatMap((s) =>
      (['useFor', 'activation'] as const)
        .filter((f) => (s[f]?.length ?? 0) > PRE_TURN_BOUNDS.capabilityDetailChars)
        .map((f) => `${s.name}.${f}=${s[f]?.length}`),
    );
    expect(oversized).toEqual([]);
    expect((await snapshot).services.length).toBeLessThanOrEqual(PRE_TURN_BOUNDS.capabilityServices);
  });

  describe('Slack', () => {
    const OWNER_SAFE_MG = 'mg-owner-safe';

    async function slackGroup(opts: {
      secret: boolean;
      enabled?: boolean;
      postAsOwner?: boolean;
    }): Promise<AgentGroup> {
      insertWorkgroup('example-retail', opts.secret ? ['Slack-User-Token-ExampleRetail'] : ['Anthropic']);
      const ag = group('ag-slack', 'example-retail-slack');
      await createGroupInWorkgroup(ag, 'example-retail');
      writeContainerConfig(ag.folder, {
        mcpServers: {},
        packages: { apt: [], npm: [] },
        additionalMounts: [],
        skills: 'all',
        tools: [],
        slack_user_token: {
          ...(opts.enabled === undefined ? {} : { enabled: opts.enabled }),
          also_allowed_in: [OWNER_SAFE_MG],
        },
        ...(opts.postAsOwner ? { post_as_owner: true } : {}),
      } as Parameters<typeof writeContainerConfig>[1]);
      return ag;
    }

    async function slackEntry(agentGroupId: string, messagingGroupId?: string | null) {
      return (await buildSessionServicesSnapshot(agentGroupId, messagingGroupId)).services.find(
        (s) => s.name === 'Slack',
      );
    }

    it('owner-safe: states curl is the whole surface, how to read a permalink, and never mentions an MCP', async () => {
      const ag = await slackGroup({ secret: true, enabled: true });
      const slack = await slackEntry(ag.id, OWNER_SAFE_MG);

      expect(slack?.cli).toBe('curl');
      expect(slack?.useFor).toContain('curl https://slack.com/api/<method>');
      expect(slack?.useFor).toContain('NO auth header');
      for (const method of [
        'conversations.history',
        'conversations.replies',
        'search.messages',
        'users.info',
        'chat.postMessage',
      ]) {
        expect(slack?.useFor).toContain(method);
      }
      expect(slack?.useFor).toContain('p1700000000100009');
      expect(slack?.useFor).toContain('1700000000.100009');
      expect(slack?.useFor).not.toMatch(/mcp__slack|user-token MCP|MCP \(if loaded\)/);
      // Posting needs an optional scope; the entry must not promise it unconditionally.
      expect(slack?.useFor).toContain('chat:write');
    });

    it("owner-safe: promises no DM read, and names missing_scope as the token's limit", async () => {
      const ag = await slackGroup({ secret: true, enabled: true });
      const slack = await slackEntry(ag.id, OWNER_SAFE_MG);

      expect(slack?.summary).not.toMatch(/DM/);
      expect(slack?.useFor).not.toMatch(/read a Slack DM/);
      expect(slack?.useFor).toContain('may exclude DMs, search and files: `missing_scope` is that limit');
      expect(slack?.useFor).toContain(
        'a channels-only token instead searches channels with POST `assistant.search.context`',
      );
      expect(slack?.useFor).toContain('and cannot search DMs');
      expect(slack?.useFor).toContain('"channel_types":["public_channel","private_channel"]');
    });

    it('owner-safe with post_as_owner: points writes at the tools, never at a raw chat.postMessage', async () => {
      const ag = await slackGroup({ secret: true, enabled: true, postAsOwner: true });
      const slack = await slackEntry(ag.id, OWNER_SAFE_MG);

      expect(slack?.useFor).toContain('`post_as_owner` tool');
      expect(slack?.useFor).toContain('`upload_as_owner`');
      expect(slack?.useFor).not.toContain('chat.postMessage');
      expect(slack?.useFor?.length).toBeLessThanOrEqual(PRE_TURN_BOUNDS.capabilityDetailChars);
    });

    it('owner-safe: the permalink recipe survives the runner fallback’s per-string clip', async () => {
      // The runner's fresh-context bootstrap keeps only the first
      // MAX_CAPABILITY_STRING_CHARS (600) minus its marker of every string
      // (container/agent-runner/src/memory/bootstrap.ts:8, :13, :20-24). The
      // host bound is 2,500, so the operative recipe has to be authored first.
      const ag = await slackGroup({ secret: true });
      const slack = await slackEntry(ag.id, OWNER_SAFE_MG);
      const kept = slack!.useFor!.slice(0, 600 - '[truncated:fresh-context-bootstrap]'.length);

      expect(kept).toContain('curl https://slack.com/api/<method>');
      expect(kept).toContain('NO auth header');
      expect(kept).toContain('1700000000.100009');
      expect(kept).toContain('conversations.replies?channel=C0123&ts=');
    });

    it('owner-safe: the files.slack.com fix does not rely on the naming convention alone', async () => {
      // An explicit onecli_secret_names list is authoritative
      // (src/onecli-secrets.ts:589-592), so "name it slack+user" would leave an
      // unlisted file credential injected in shared channels.
      const ag = await slackGroup({ secret: true });
      const slack = await slackEntry(ag.id, OWNER_SAFE_MG);
      expect(slack?.useFor).toContain('files.slack.com');
      expect(slack?.useFor).not.toContain('with `slack` and `user` in its name');
    });

    it('non-owner-safe: keeps the WITHHELD text and drops the MCP mention', async () => {
      const ag = await slackGroup({ secret: true, enabled: true });
      const slack = await slackEntry(ag.id, 'mg-some-shared-channel');

      expect(slack?.useFor).toMatch(/^WITHHELD IN THIS SESSION/);
      expect(slack?.useFor).toContain('slack_user_token.also_allowed_in');
      expect(slack?.useFor).not.toMatch(/MCP/);
    });

    it('group-level (no session): describes the scoping without claiming access here', async () => {
      const ag = await slackGroup({ secret: true });
      const slack = await slackEntry(ag.id);

      expect(slack?.useFor).toContain('withheld everywhere else');
      expect(slack?.useFor).not.toContain('LIVE in THIS session');
      expect(slack?.useFor).not.toMatch(/mcp__slack/);
    });

    it('is marked to survive the pre-turn capability budget in every branch', async () => {
      const ag = await slackGroup({ secret: true });
      for (const mg of [OWNER_SAFE_MG, 'mg-some-shared-channel', undefined]) {
        expect((await slackEntry(ag.id, mg))?.retainUnderBudget).toBe(true);
      }
    });

    it('retired `enabled` flag: neither grants an entry without the secret nor withholds one with it', async () => {
      const enabledNoSecret = await slackGroup({ secret: false, enabled: true });
      expect(await slackEntry(enabledNoSecret.id, OWNER_SAFE_MG)).toBeUndefined();

      await closeDb();
      fs.rmSync(dirs.TEST_ROOT, { recursive: true, force: true });
      fs.mkdirSync(dirs.GROUPS_DIR, { recursive: true });
      await initMigratedTestDb();

      const disabledWithSecret = await slackGroup({ secret: true, enabled: false });
      expect((await slackEntry(disabledWithSecret.id, OWNER_SAFE_MG))?.useFor).toContain('LIVE in THIS session');
    });
  });

  it('does not surface Cloudflare unless both its secret and MCP server are wired', async () => {
    insertWorkgroup('example-studio', ['Cloudflare-ExampleStudio']);
    const secretOnly = group('ag-secret-only', 'example-studio-secret-only');
    await createGroupInWorkgroup(secretOnly, 'example-studio');

    const noSecretWorkgroup = 'example-studio-no-secret';
    insertWorkgroup(noSecretWorkgroup, []);
    const mcpOnly = group('ag-mcp-only', 'example-studio-mcp-only');
    await createGroupInWorkgroup(mcpOnly, noSecretWorkgroup);
    writeContainerConfig(mcpOnly.folder, {
      mcpServers: {
        'cloudflare-api': {
          command: 'bun',
          args: ['/app/src/remote-mcp-bridge.ts', 'https://mcp.cloudflare.com/mcp'],
        },
      },
      packages: { apt: [], npm: [] },
      additionalMounts: [],
      skills: 'all',
      tools: [],
    });

    expect((await buildSessionServicesSnapshot(secretOnly.id)).services.some((s) => s.name === 'Cloudflare')).toBe(
      false,
    );
    expect((await buildSessionServicesSnapshot(mcpOnly.id)).services.some((s) => s.name === 'Cloudflare')).toBe(false);
  });

  it('describes the tools and MCP servers its workgroup grants, and none of them to a wiki actor', async () => {
    insertWorkgroup('example-retail', []);
    getRawDb()
      .prepare(`UPDATE workgroups SET tools = ?, mcp_servers = ? WHERE id = 'example-retail'`)
      .run(
        JSON.stringify(['flowctl', 'linear']),
        JSON.stringify({
          estuary: { command: 'bun', args: ['bridge.ts'], displayName: 'Estuary Docs', description: 'Estuary docs.' },
        }),
      );
    const member = group('ag-retail', 'example-retail');
    await createGroupInWorkgroup(member, 'example-retail');
    const wiki = group('ag-retail-wiki', 'example-retail-wiki');
    await createGroupInWorkgroup(wiki, 'example-retail');
    writeContainerConfig(wiki.folder, {
      mcpServers: {},
      packages: { apt: [], npm: [] },
      additionalMounts: [],
      skills: [],
      tools: [],
      wikiMaintenance: true,
    });

    const names = (await buildSessionServicesSnapshot(member.id)).services.map((s) => s.name);
    expect(names).toContain('Estuary flowctl');
    expect(names).toContain('Estuary Docs');

    const unlisted = group('ag-retail-child', 'example-retail-child');
    await createGroupInWorkgroup(unlisted, 'example-retail');
    writeContainerConfig(unlisted.folder, {
      mcpServers: {},
      packages: { apt: [], npm: [] },
      additionalMounts: [],
      skills: 'all',
    });
    const unlistedNames = (await buildSessionServicesSnapshot(unlisted.id)).services.map((s) => s.name);
    expect(unlistedNames).toContain('Estuary flowctl');
    // Every workgroup grant is described to a member with no list, and nothing the workgroup does not grant.
    expect(unlistedNames).toContain('Linear');
    expect(unlistedNames).not.toContain('Datafold');

    const wikiNames = (await buildSessionServicesSnapshot(wiki.id)).services.map((s) => s.name);
    expect(wikiNames).not.toContain('Estuary flowctl');
    expect(wikiNames).not.toContain('Estuary Docs');
  });

  it('describes only the scoped credentials its workgroup owns, as the spawn stages them', async () => {
    const home = `${dirs.TEST_ROOT}/owned-home`;
    fs.mkdirSync(`${home}/.config/gws/accounts`, { recursive: true });
    for (const account of ['client-a', 'shared'])
      fs.writeFileSync(`${home}/.config/gws/accounts/${account}.json`, '{}');
    fs.mkdirSync(`${home}/.aws`, { recursive: true });
    fs.writeFileSync(`${home}/.aws/credentials`, '[client-a]\nk = a\n[shared]\nk = s\n');
    fs.mkdirSync(`${home}/.snowflake`, { recursive: true });
    fs.writeFileSync(`${home}/.snowflake/connections.toml`, '[client-a]\n[shared]\n');
    vi.stubEnv('HOME', home);
    fs.mkdirSync(dirs.DATA_DIR, { recursive: true });
    fs.writeFileSync(
      `${dirs.DATA_DIR}/credential-ownership.json`,
      JSON.stringify({
        version: 1,
        credentials: {
          'google-workspace': { 'client-a': ['client-a'] },
          aws: { 'client-a': ['client-a'] },
          snowflake: { 'client-a': ['client-a'] },
        },
      }),
    );
    insertWorkgroup('other-wg', []);
    insertWorkgroup('client-a', []);
    // Named after the owning workgroup on purpose: the snapshot checks the workgroup, never the folder.
    const outsider = group('ag-owned-outsider', 'client-a');
    const owner = group('ag-owned-owner', 'owner-member');
    await createGroupInWorkgroup(outsider, 'other-wg');
    await createGroupInWorkgroup(owner, 'client-a');
    for (const ag of [outsider, owner]) {
      writeContainerConfig(ag.folder, {
        mcpServers: {},
        packages: { apt: [], npm: [] },
        additionalMounts: [],
        skills: 'all',
        tools: ['google-workspace', 'aws', 'snowflake'],
      });
    }
    const scopes = async (id: string) =>
      Object.fromEntries(
        (await buildSessionServicesSnapshot(id)).services
          .filter((s) => ['Google Workspace', 'AWS', 'Snowflake'].includes(s.name))
          .map((s) => [s.name, s.name === 'Google Workspace' ? s.credentialPaths : s.scopes]),
      );

    // The policy fails closed: `shared` has no owner, so it is described to no workgroup.
    expect(await scopes(outsider.id)).toEqual({ 'Google Workspace': [], AWS: [], Snowflake: [] });
    expect(await scopes(owner.id)).toEqual({
      'Google Workspace': ['/home/node/.config/gws/accounts/client-a.json'],
      AWS: ['client-a'],
      Snowflake: ['client-a'],
    });
  });

  it("looks up flowctl's key by workgroup, so another workgroup's group cannot reach it through credentialFolder", async () => {
    vi.stubEnv('FLOW_AUTH_TOKEN_EXAMPLE_RETAIL', 'retail-key');
    const flowctlOnly = {
      mcpServers: {},
      packages: { apt: [], npm: [] },
      additionalMounts: [],
      skills: [],
      tools: ['flowctl'],
    };
    insertWorkgroup('example-retail', []);
    insertWorkgroup('example-agency', []);
    const sibling = group('ag-retail-codex', 'example-retail-codex');
    await createGroupInWorkgroup(sibling, 'example-retail');
    writeContainerConfig(sibling.folder, flowctlOnly);
    const outsider = group('ag-agency', 'example-agency');
    await createGroupInWorkgroup(outsider, 'example-agency');
    writeContainerConfig(outsider.folder, { ...flowctlOnly, credentialFolder: 'example-retail' });

    const flowctl = async (id: string) =>
      (await buildSessionServicesSnapshot(id)).services.find((s) => s.name === 'Estuary flowctl');
    expect((await flowctl(sibling.id))?.activation).toContain('FLOW_AUTH_TOKEN_EXAMPLE_RETAIL');
    expect((await flowctl(outsider.id))?.summary).toBe(
      'flowctl declared but FLOW_AUTH_TOKEN_EXAMPLE_AGENCY is unset on the host — ask the operator',
    );
  });

  it('surfaces Profound when the workgroup declares the Profound OneCLI secret', async () => {
    insertWorkgroup('example-retail', ['Profound']);
    const ag = group('ag-retail', 'example-retail');
    await createGroupInWorkgroup(ag, 'example-retail');

    const snapshot = buildSessionServicesSnapshot(ag.id);

    const service = (await snapshot).services.find((s) => s.name === 'Profound');
    expect(service).toBeDefined();
    expect(service?.cli).toBe('curl');
    expect(service?.scopes).toEqual(['example-retail']);
    expect(service?.useFor).toContain('api.tryprofound.com');
    expect(service?.useFor).toContain('X-API-Key');
    expect(service?.useFor).not.toContain('/app/skills/profound/SKILL.md');

    const entry = boundedCapabilities(await snapshot, []).services.find((s) => s.name === 'Profound');
    expect(entry?.via).toBe('curl');
    expect(entry?.use).toContain('api.tryprofound.com');
  });

  it.each([
    ['every dbt var set', ['DBT_CLOUD_API_URL', 'DBT_CLOUD_ACCOUNT_ID', 'DBT_HOST', 'DBT_PROD_ENV_ID']],
    ['no account id', ['DBT_CLOUD_API_URL', 'DBT_HOST', 'DBT_PROD_ENV_ID']],
    ['no API URL', ['DBT_HOST', 'DBT_PROD_ENV_ID']],
  ])(
    'tells a dbt agent the gateway adds the token, naming only env vars its container receives (%s)',
    async (_name, set) => {
      insertWorkgroup('example-dbt', []);
      const ag = group('ag-example-dbt', 'example-dbt');
      await createGroupInWorkgroup(ag, 'example-dbt');
      writeContainerConfig(ag.folder, {
        mcpServers: {},
        packages: { apt: [], npm: [] },
        additionalMounts: [],
        skills: 'all',
        tools: ['dbt-mcp'],
      });
      for (const base of set) vi.stubEnv(`${base}_EXAMPLE_DBT`, `stub-${base.toLowerCase()}`);

      const services = (await buildSessionServicesSnapshot(ag.id)).services.filter((s) =>
        s.name.startsWith('dbt Cloud'),
      );
      expect(services.map((s) => s.name).sort()).toEqual(
        set.includes('DBT_CLOUD_API_URL') ? ['dbt Cloud', 'dbt Cloud (dbt-mcp)'] : ['dbt Cloud (dbt-mcp)'],
      );

      const containerEnv = Object.keys(resolveScopedCredentialEnv({}, ag.folder));
      for (const service of services) {
        const text = [service.summary, service.activation, service.useFor].join('\n');
        const named = [...text.matchAll(/\$([A-Z][A-Z0-9_]*)/g)].map((m) => m[1]);
        if (set.includes('DBT_CLOUD_API_URL')) expect(named.length).toBeGreaterThan(0);
        expect(containerEnv).toEqual(expect.arrayContaining(named));
        expect(text).not.toMatch(/Authorization:/);
      }
      if (set.includes('DBT_CLOUD_API_URL')) {
        expect(services.find((s) => s.name === 'dbt Cloud')?.summary).toContain('gateway adds the token');
      }
      const dbtMcp = services.find((s) => s.name === 'dbt Cloud (dbt-mcp)');
      expect(dbtMcp?.useFor).toContain('follow `pagination`');
      if (set.includes('DBT_CLOUD_ACCOUNT_ID')) {
        expect(dbtMcp?.useFor).toContain('`list_projects`');
        expect(dbtMcp?.summary).toContain('job-run history');
      } else {
        expect(dbtMcp?.useFor).not.toMatch(/list_projects|list_jobs/);
        expect(dbtMcp?.summary).not.toContain('job-run history');
      }
      expect(JSON.stringify(dbtMcp)).not.toMatch(/execute_sql|text_to_sql|get_related_models|`search`/);
    },
  );

  it('describes Looker as gateway-authenticated from the instance URL alone, naming no client credential', async () => {
    insertWorkgroup('example-bi', []);
    const ag = group('ag-example-bi', 'example-bi');
    await createGroupInWorkgroup(ag, 'example-bi');
    writeContainerConfig(ag.folder, {
      mcpServers: {},
      packages: { apt: [], npm: [] },
      additionalMounts: [],
      skills: 'all',
      tools: ['looker'],
    });
    vi.stubEnv('LOOKER_BASE_URL_EXAMPLE_BI', 'https://example.cloud.looker.test');

    const looker = (await buildSessionServicesSnapshot(ag.id)).services.find((s) => s.name === 'Looker');

    expect(looker?.summary).toBe(
      'Query explores and see their SQL, browse models/explores/fields, run and build Looks and dashboards',
    );
    expect(looker?.useFor).toContain('OneCLI gateway adds a short-lived Looker token');
    expect(looker?.useFor).toContain('a hidden field can still be queried by its exact name');
    expect(looker?.useFor).not.toMatch(/get_project|get_connection/);
    expect(JSON.stringify(looker)).not.toMatch(/LOOKER_CLIENT_|client_secret/);
  });

  it('does not surface Profound without the Profound OneCLI secret', async () => {
    insertWorkgroup('example-labs', []);
    const ag = group('ag-example-labs', 'example-labs');
    await createGroupInWorkgroup(ag, 'example-labs');

    const snapshot = buildSessionServicesSnapshot(ag.id);

    expect((await snapshot).services.some((s) => s.name === 'Profound')).toBe(false);
  });

  it('does not advertise universal MCPs excluded from the effective container config', async () => {
    insertWorkgroup('restricted', []);
    const ag = group('ag-restricted', 'restricted');
    await createGroupInWorkgroup(ag, 'restricted');
    writeContainerConfig(ag.folder, {
      mcpServers: {},
      packages: { apt: [], npm: [] },
      additionalMounts: [],
      skills: 'all',
      tools: [],
      excludeMcpServers: ['exa', 'pocket', 'granola'],
    });

    const names = (await buildSessionServicesSnapshot(ag.id)).services.map((service) => service.name);

    expect(names).not.toContain('Exa');
    expect(names).not.toContain('Pocket');
    expect(names).not.toContain('Granola');
  });

  itSeeded('describes every MCP server the container gets, including one only the group declares', async () => {
    insertWorkgroup('derived', []);
    const ag = group('ag-derived', 'derived');
    await createGroupInWorkgroup(ag, 'derived');
    writeContainerConfig(ag.folder, {
      mcpServers: {
        acme: { type: 'http', url: 'https://mcp.acme.test/mcp', description: 'Acme widgets.' },
        plainly: { type: 'http', url: 'https://mcp.plain.test/mcp' },
      },
      packages: { apt: [], npm: [] },
      additionalMounts: [],
      skills: 'all',
      tools: [],
    });

    const services = (await buildSessionServicesSnapshot(ag.id)).services;

    // Fleet default, inherited by every group with no per-group wiring at all.
    const exa = services.find((s) => s.name === 'Exa');
    expect(exa?.mcpNamespace).toBe('mcp__exa__*');
    expect(exa?.useFor).toContain('Web search, research, and code context');

    // The group's own entry, described by its own `description`.
    const acme = services.find((s) => s.name === 'Acme');
    expect(acme?.mcpNamespace).toBe('mcp__acme__*');
    expect(acme?.useFor).toBe('Acme widgets.');

    // No description: a generic line that names the transport and claims
    // nothing about what the server does.
    const plainly = services.find((s) => s.name === 'Plainly');
    expect(plainly?.useFor).toContain('https://mcp.plain.test/mcp');
    expect(plainly?.useFor).toContain('mcp__plainly__*');
  });

  itSeeded('never advertises a retired server, or trips over a malformed one', async () => {
    insertWorkgroup('stale', []);
    const ag = group('ag-stale', 'stale');
    await createGroupInWorkgroup(ag, 'stale');
    writeContainerConfig(ag.folder, {
      mcpServers: {
        // The documented stale entry: the runner deletes it from the merged
        // map on every spawn, so a capability line for it would be a promise
        // of a tool that cannot exist.
        'slack-user-token': { type: 'http', url: 'https://slack.test/mcp' },
        broken: null as never,
      },
      packages: { apt: [], npm: [] },
      additionalMounts: [],
      skills: 'all',
      tools: [],
    });

    const names = (await buildSessionServicesSnapshot(ag.id)).services.map((service) => service.name);

    expect(names).not.toContain('Slack-user-token');
    expect(names.some((n) => /slack-user-token/i.test(n))).toBe(false);
    expect(names).not.toContain('Broken');
    // The rest of the snapshot still builds.
    expect(names).toContain('Exa');
  });

  it('lists a server only a plugin declares, retained under budget like a fleet entry', async () => {
    const home = `${dirs.TEST_ROOT}/plugin-home`;
    fs.mkdirSync(`${home}/plugins/word-tools`, { recursive: true });
    const glossary = { type: 'http', url: 'https://glossary.example.com/mcp' };
    fs.writeFileSync(`${home}/plugins/word-tools/.mcp.json`, JSON.stringify({ mcpServers: { glossary } }));
    vi.stubEnv('HOME', home);
    insertWorkgroup('ws-plugin', []);
    const ag = group('ag-plugin', 'ws-plugin');
    await createGroupInWorkgroup(ag, 'ws-plugin');

    const { services } = await buildSessionServicesSnapshot(ag.id);
    expect(services.find((service) => service.mcpNamespace === 'mcp__glossary__*')?.retainUnderBudget).toBe(true);
  });

  itSeeded('survives the capability budget on a widest-wired group, universals intact', async () => {
    // The regression this pins: the derived MCP entries are appended to the
    // services array, and BOTH capability budgets evict from the END
    // (`evictCapability`, src/modules/memory/pre-turn-context.ts). Appended,
    // the migrated universals would be first out on exactly the groups that
    // have the most wired. So they are spliced in where the five hardcoded
    // blocks used to sit, and marked `retainUnderBudget` because a fleet
    // default is the fleet's baseline, not a group's extra.
    //
    // The fixture is an invented wide group, not any production group.
    insertWorkgroup('wide-shop', ['Slack-User-Token-WideShop']);
    const ag = group('ag-wide-shop', 'wide-shop');
    await createGroupInWorkgroup(ag, 'wide-shop');
    const OWNER_SAFE_MG = 'mg-owner-dm-wide';
    // A wide group's container.json shape, trimmed to what this file can
    // build: a tool list, three mcpServers (two
    // remote-mcp-bridge stdio servers and one http), and owner-safe Slack.
    writeContainerConfig(ag.folder, {
      mcpServers: {
        dropbox: {
          type: 'stdio',
          command: 'bun',
          args: ['/app/src/remote-mcp-bridge.ts', 'https://mcp.dropbox.com/mcp'],
          env: { REMOTE_MCP_NAME: 'dropbox', REMOTE_MCP_AUTHORIZATION: 'Bearer onecli-managed' },
        },
        amplitude: {
          command: 'bun',
          args: ['/app/src/remote-mcp-bridge.ts', 'https://mcp.amplitude.com/mcp'],
          env: { REMOTE_MCP_NAME: 'amplitude', REMOTE_MCP_AUTHORIZATION: 'Bearer onecli-managed' },
        },
        exa: { type: 'http', url: 'https://mcp.exa.ai/mcp' },
      },
      packages: { apt: [], npm: [] },
      additionalMounts: [],
      skills: 'all',
      tools: [
        'granola',
        'pocket',
        'google-workspace:wide-shop',
        'exa',
        'snowflake:ws',
        'github',
        'looker',
        'hex',
        'atlassian',
        'dbt-mcp',
        'dbt:wide_shop_analytics',
        'datafold',
        'dropbox',
        'aws:ws-a',
        'aws:ws-b',
      ],
      slack_user_token: { enabled: true, also_allowed_in: [OWNER_SAFE_MG] },
    } as Parameters<typeof writeContainerConfig>[1]);

    const snapshot = await buildSessionServicesSnapshot(ag.id, OWNER_SAFE_MG);
    const universals = ['Pocket', 'Exa', 'Granola'];

    // Structure first: the fleet universals are marked retained, a
    // group-specific server is not, and the derived block sits BEFORE the
    // tool-gated entries that follow it — the position the hardcoded blocks
    // held, so eviction order for everything else is unchanged.
    for (const name of universals) {
      expect(snapshot.services.find((service) => service.name === name)?.retainUnderBudget, name).toBe(true);
    }
    expect(snapshot.services.find((service) => service.name === 'Dropbox')?.retainUnderBudget).toBeUndefined();
    const names = snapshot.services.map((service) => service.name);
    for (const later of ['Datafold', 'Looker', 'Hex', 'Slack']) {
      if (names.includes(later)) expect(names.indexOf('Pocket')).toBeLessThan(names.indexOf(later));
    }

    // Then under pressure. The block is a roster now, so natural content
    // cannot reach `capabilityTotalChars`: the hint is capped at
    // `capabilityRosterUseChars` (160), so even 32 maxed-out entries — the
    // `capabilityServices` ceiling — come to roughly 8.3k of the 10k. The one
    // input that still can is a long NAME, and that is operator-reachable: a
    // stored MCP server's `displayName` is checked only for "non-empty
    // string", with no length bound (src/container-config.ts:446), and
    // becomes the entry's name verbatim. So pad names, and prove the
    // safety net has not been left inert by the roster change.
    const PAD = ' padding'.repeat(80);
    const pressured = {
      ...snapshot,
      services: snapshot.services.map((service) => ({ ...service, name: `${service.name}${PAD}` })),
    };
    const notices: ContextNotice[] = [];
    const bounded = boundedCapabilities(pressured, notices);
    const survived = bounded.services.map((service) => service.name.replace(PAD, ''));

    expect(JSON.stringify(bounded.services).length).toBeLessThanOrEqual(PRE_TURN_BOUNDS.capabilityTotalChars);
    // Something HAD to go, or this is not a budget test at all.
    expect(survived.length).toBeLessThan(snapshot.services.length);
    // ...and none of it was a fleet universal.
    for (const name of universals) {
      expect(survived, `${name} evicted by the capability budget`).toContain(name);
    }
    const droppedDetail = notices
      .filter((notice) => notice.code === 'capability-total-budget' || notice.code === 'capability-count')
      .map((notice) => notice.detail ?? '')
      .join(' ');
    for (const name of universals) expect(droppedDetail).not.toContain(name);

    // A bridge-backed stdio server names the endpoint it dials, not `bun`.
    const dropbox = snapshot.services.find((service) => service.name === 'Dropbox');
    expect(dropbox?.useFor).toContain('https://mcp.dropbox.com/mcp');
    expect(dropbox?.useFor).not.toContain('(bun)');
    expect(dropbox?.useFor?.length ?? 0).toBeLessThanOrEqual(120);
  });

  describe('always-on roster', () => {
    const OWNER_SAFE_MG = 'mg-owner-dm-roster';

    /**
     * Every scoped host value a hand-written entry gates on. Stubbed present so
     * the fixture below takes each entry's LONGEST branch — the "credentials
     * missing, ask the operator" branches are shorter, so a fixture without
     * these would measure a roster no live group has.
     */
    function stubScopedHostEnv(): void {
      for (const name of [
        'GITHUB_TOKEN',
        'RENDER_API_KEY',
        'RENDER_WORKSPACE_ID',
        'CLOUDFLARE_API_TOKEN',
        'CLOUDFLARE_ACCOUNT_ID',
        'DBT_CLOUD_API_TOKEN',
        'DBT_CLOUD_API_URL',
        'DBT_CLOUD_ACCOUNT_ID',
        'DBT_HOST',
        'DBT_PROD_ENV_ID',
        'LOOKER_BASE_URL',
        'ATLASSIAN_BASE_URL',
        'SELECT_ORGANIZATION_ID',
      ]) {
        vi.stubEnv(name, `stub-${name.toLowerCase()}`);
      }
    }

    /**
     * An invented wide group with nearly every hand-written entry in
     * `buildSessionServicesSnapshotFrom` present, the env-gated `dbt Cloud`
     * (curl) entry included. A roster budget asserted only against the
     * services one group happens to hold is a ratchet a newly added service can walk
     * past. Every service this file can build is in here, so a long hint
     * authored for any of them trips the budget assertion.
     */
    async function widestGroup(): Promise<AgentGroup> {
      insertWorkgroup('roster-shop', [
        'Slack-User-Token-RosterShop',
        'Select-RosterShop',
        'Profound',
        'Fivetran-RosterShop',
        'Cloudflare-RosterShop',
        'Wix-RosterShop',
      ]);
      const ag = group('ag-roster-shop', 'roster-shop');
      await createGroupInWorkgroup(ag, 'roster-shop');
      writeContainerConfig(ag.folder, {
        mcpServers: {
          dropbox: {
            type: 'stdio',
            command: 'bun',
            args: ['/app/src/remote-mcp-bridge.ts', 'https://mcp.dropbox.com/mcp'],
            env: { REMOTE_MCP_NAME: 'dropbox', REMOTE_MCP_AUTHORIZATION: 'Bearer onecli-managed' },
          },
          amplitude: {
            command: 'bun',
            args: ['/app/src/remote-mcp-bridge.ts', 'https://mcp.amplitude.com/mcp'],
            env: { REMOTE_MCP_NAME: 'amplitude', REMOTE_MCP_AUTHORIZATION: 'Bearer onecli-managed' },
          },
          'cloudflare-api': {
            command: 'bun',
            args: ['/app/src/remote-mcp-bridge.ts', 'https://mcp.cloudflare.com/mcp'],
            env: { REMOTE_MCP_NAME: 'cloudflare-api', REMOTE_MCP_AUTHORIZATION: 'Bearer onecli-managed' },
          },
        },
        packages: { apt: [], npm: [] },
        additionalMounts: [],
        skills: 'all',
        wixHostAuth: true,
        tools: [
          'granola',
          'pocket',
          'google-workspace:roster-shop',
          'exa',
          'snowflake:rs',
          'github',
          'looker',
          'hex',
          'atlassian',
          'dbt-mcp',
          'dbt:roster_shop_analytics',
          'datafold',
          'dropbox',
          'linear',
          'render',
          'aws:rs-a',
          'aws:rs-b',
        ],
        slack_user_token: { enabled: true, also_allowed_in: [OWNER_SAFE_MG] },
      } as unknown as Parameters<typeof writeContainerConfig>[1]);
      stubScopedHostEnv();
      return ag;
    }

    /** Every entry this file's fixtures can produce a hand-written hint for. */
    const HAND_WRITTEN = [
      'Google Workspace',
      'Snowflake',
      'AWS',
      'dbt',
      'dbt Cloud',
      'GitHub',
      'Render',
      'Linear',
      'Datafold',
      'Atlassian',
      'dbt Cloud (dbt-mcp)',
      'Looker',
      'Hex',
      'Slack',
      'Cloudflare',
      'Wix',
      'SELECT',
      'Profound',
      'Fivetran',
    ];

    it('drops NOTHING on the widest-wired shape, and fits the roster budget', async () => {
      // The whole point of the change. Before it, the block carried every
      // service's full `useFor`/`activation` prose, and a wide group's block
      // overran the 10,000-char budget that evicts from the end, so its last
      // services were never announced to that agent at all — the exact "I can't
      // do that about a tool I have" failure the block exists to prevent.
      // This fixture carries every hand-written entry, so it is wider than a
      // real group.
      const ag = await widestGroup();
      const snapshot = await buildSessionServicesSnapshot(ag.id, OWNER_SAFE_MG);
      const notices: ContextNotice[] = [];
      const roster = boundedCapabilities(snapshot, notices);

      // The budget is only a ratchet if the fixture it measures holds every
      // service a hint can be authored for.
      const names = roster.services.map((s) => s.name);
      for (const hand of HAND_WRITTEN) expect(names, hand).toContain(hand);
      expect(roster.services.map((s) => s.name)).toEqual(snapshot.services.map((s) => s.name));
      expect(notices).toEqual([]);
      expect(JSON.stringify(roster).length).toBeLessThanOrEqual(PRE_TURN_BOUNDS.capabilityRosterChars);
      // Nothing survives without a hint, or the roster is just a name list.
      expect(roster.services.filter((s) => (s.use ?? '') === '')).toEqual([]);
      // Every entry says how it is reached.
      expect(roster.services.filter((s) => s.via === '')).toEqual([]);
      // The standing instruction rides with it — this is what stops the agent
      // reading a bare list and still hedging about access.
      expect(roster.howToUse).toContain('never tell the user you lack one of them');
      expect(roster.howToUse).toContain('get_capabilities');
    });

    describe('safety imperatives stay always-on', () => {
      // The roster moved every service's how-to prose behind
      // `get_capabilities`. That is right for reference an agent looks up
      // BEFORE acting, and wrong for a prohibition: by the time it has run
      // `wix login` or added its own Authorization header to explain a 401,
      // the harm is done and the tool call that would have warned it was never
      // made. These assertions are the contract that the class stays in the
      // always-on text — as one preamble sentence, plus per-service instances
      // on the entries whose specific mistake has actually been made.
      //
      // Two invented shapes that hold the relevant services: one with GitHub + Google Workspace + a Cloudflare MCP + the
      // Wix CLI, and one with GitHub + Google Workspace + Snowflake + dbt +
      // Render + Linear + AWS.

      async function cloudflareWixShaped(): Promise<AgentGroup> {
        insertWorkgroup('acme-shop', ['Cloudflare-AcmeShop']);
        const ag = group('ag-acme-shop', 'acme-shop');
        await createGroupInWorkgroup(ag, 'acme-shop');
        writeContainerConfig(ag.folder, {
          mcpServers: {
            'cloudflare-api': {
              command: 'bun',
              args: ['/app/src/remote-mcp-bridge.ts', 'https://mcp.cloudflare.com/mcp'],
              env: { REMOTE_MCP_NAME: 'cloudflare-api', REMOTE_MCP_AUTHORIZATION: 'Bearer onecli-managed' },
            },
          },
          packages: { apt: [], npm: [] },
          additionalMounts: [],
          skills: 'all',
          wixHostAuth: true,
          tools: ['github:acme-shop', 'granola', 'pocket', 'google-workspace:acme-shop', 'exa'],
        } as unknown as Parameters<typeof writeContainerConfig>[1]);
        vi.stubEnv('GITHUB_TOKEN', 'dummy');
        return ag;
      }

      async function warehouseShaped(): Promise<AgentGroup> {
        insertWorkgroup('initech-shop', []);
        const ag = group('ag-initech-shop', 'initech-shop');
        await createGroupInWorkgroup(ag, 'initech-shop');
        writeContainerConfig(ag.folder, {
          mcpServers: {},
          packages: { apt: [], npm: [] },
          additionalMounts: [],
          skills: 'all',
          tools: [
            'github:initech-shop',
            'granola',
            'snowflake:warehouse-a',
            'dbt:warehouse-a-snowflake',
            'google-workspace:initech-shop',
            'render:initech-shop',
            'exa',
            'pocket',
            'linear',
            'aws:initech',
          ],
        } as Parameters<typeof writeContainerConfig>[1]);
        vi.stubEnv('GITHUB_TOKEN', 'dummy');
        vi.stubEnv('RENDER_API_KEY', 'dummy');
        return ag;
      }

      /** The whole always-on text an agent reads: preamble plus every hint. */
      function rosterText(roster: ReturnType<typeof boundedCapabilities>): string {
        return [roster.howToUse, ...roster.services.map((s) => `${s.name} — ${s.via} — ${s.use ?? ''}`)].join('\n');
      }

      it("advertises the folder's own database variables and nothing else", async () => {
        const ag = await warehouseShaped();
        vi.stubEnv('RENDER_PG_URL_INITECH_SHOP_MAIN', 'postgres://app:made-up-pw@initech-shop');
        vi.stubEnv('RENDER_REDIS_URL_INITECH_SHOP_CACHE', 'redis://initech-shop');
        vi.stubEnv('RENDER_PG_URL_OTHER_INITECH_SHOP_MAIN', 'postgres://other');
        vi.stubEnv('RENDER_PG_INITECH_SHOP_OLD', 'postgres://old-shape');
        // The host sets these by folder, so a missing Render key must not hide them.
        vi.stubEnv('RENDER_API_KEY', '');
        const databases = async (id: string) =>
          (await buildSessionServicesSnapshot(id)).services.find((s) => s.name === 'Databases')?.activation;
        const named =
          'Your database URLs are in these env vars: RENDER_PG_URL_INITECH_SHOP_MAIN, RENDER_REDIS_URL_INITECH_SHOP_CACHE.';
        expect(await databases(ag.id)).toContain(named);
        expect((await databases(ag.id))?.includes('$PGPASSFILE')).toBe(containerRunsAsHostUser());

        const sibling = group('ag-initech-reviewer', 'initech-reviewer');
        await createGroupInWorkgroup(sibling, 'initech-shop');
        expect(await databases(sibling.id)).toBeUndefined();
        const own = { mcpServers: {}, packages: { apt: [], npm: [] }, additionalMounts: [], skills: 'all' as const };
        writeContainerConfig(sibling.folder, { ...own, credentialFolder: ag.folder });
        expect(await databases(sibling.id)).toBe(await databases(ag.id));

        vi.stubEnv('RENDER_PG_URL_INITECH_SHOP_MAIN', 'postgres://initech-shop');
        expect(await databases(ag.id)).toBe(named);
      });

      it('routes production Render changes to the approved-run tools only for a group a Render target lists', async () => {
        const ag = await warehouseShaped();
        const renderActivation = async () =>
          (await buildSessionServicesSnapshot(ag.id)).services.find((s) => s.name === 'Render')?.activation ?? '';
        expect(await renderActivation()).not.toContain('propose_render_change');

        fs.mkdirSync(`${dirs.DATA_DIR}/approved-run`, { recursive: true });
        const backend = { label: 'Initech backend', plaintextEnv: [] };
        const target = (
          agentGroups: string[],
          mode = 'execute',
          resources: Record<string, unknown> = { 'srv-aaaaaaaaaaaaaaaaaaaa': backend },
        ) => ({
          id: 'initech-render',
          label: 'Initech Render',
          kind: 'render',
          mode,
          agentGroups,
          approvers: ['slack:U0EXAMPLE1'],
          execute: { onecliAgent: 'approved-run-initech-render', adminUserId: 'usr-aaaaaaaaaaaaaaaaaaaa' },
          resources,
        });
        const write = (agentGroups: string[], mode?: string, resources?: Record<string, unknown>) =>
          fs.writeFileSync(
            `${dirs.DATA_DIR}/approved-run/targets.json`,
            JSON.stringify({ targets: [target(agentGroups, mode, resources)] }),
          );

        write(['ag-someone-else']);
        expect(await renderActivation()).not.toContain('propose_render_change');
        write([ag.id]);
        const text = await renderActivation();
        expect(text).toContain('Production (Initech backend)');
        expect(text).toContain('`propose_render_change` with target `initech-render`');
        expect(text).toContain('`render_env_read`');
        expect(text).toContain('`RENDER_PG_URL_*`');
        expect(text).toContain('never the owner connection string from Render');
        expect(text).toContain('dashboard steps for a human');
        expect(text).not.toContain('blocked at the gateway');
        expect(text).toContain(
          'Production (Initech backend): your own key is there only for deploying Initech backend and reading status',
        );
        expect(text).not.toContain('a restart of');

        write([ag.id], 'execute', {
          'srv-aaaaaaaaaaaaaaaaaaaa': { ...backend, restarts: true, deploys: true },
          'srv-bbbbbbbbbbbbbbbbbbbb': { label: 'Initech worker', plaintextEnv: [] },
          'crn-cccccccccccccccccccc': { label: 'Initech nightly', plaintextEnv: [], restarts: true, deploys: true },
          'dpg-dddddddddddddddddddd': { label: 'Initech db', plaintextEnv: [] },
        });
        const optedIn = await renderActivation();
        expect(optedIn).toContain(
          'Production (Initech backend, Initech worker, Initech nightly, Initech db): your own key is there only for deploying Initech worker and reading status, events and logs, even where Render accepts more from it. An env-var write or delete, a one-off job, a restart of Initech backend, a deploy of Initech backend, Initech nightly, an auto-deploy toggle, a backup of Initech db, a custom domain or routes go through `propose_render_change`',
        );

        write([ag.id], 'execute', { 'srv-aaaaaaaaaaaaaaaaaaaa': { ...backend, deploys: true } });
        expect(await renderActivation()).toContain(
          'Production (Initech backend): your own key is there only for reading status, events and logs, even where',
        );

        write([ag.id], 'execute', { 'srv-aaaaaaaaaaaaaaaaaaaa': { ...backend, oneOffJobs: false } });
        expect(await renderActivation()).toContain(
          "One-off jobs on Initech backend are blocked at the gateway: don't propose them or try the render CLI; tell the operator.",
        );

        write([ag.id], 'read');
        const readOnly = await renderActivation();
        expect(readOnly).toContain(
          'Initech backend: env reads go through `render_env_read` with target `initech-render`',
        );
        expect(readOnly).not.toContain('propose_render_change');
        expect(readOnly).not.toContain('Production (Initech backend)');
      });

      it('names each Snowflake approved-run target and the roles it runs as, only for a group the target lists', async () => {
        const ag = await warehouseShaped();
        const snowflake = async (id = ag.id) =>
          (await buildSessionServicesSnapshot(id)).services.find((s) => s.name === 'Snowflake');
        expect((await snowflake())?.approvedRun).toBeUndefined();
        expect((await snowflake())?.summary).not.toContain('propose_run');

        fs.mkdirSync(`${dirs.DATA_DIR}/approved-run`, { recursive: true });
        const write = (agentGroups: string[], allowedRoles: string[], extra: Record<string, unknown> = {}) =>
          fs.writeFileSync(
            `${dirs.DATA_DIR}/approved-run/targets.json`,
            JSON.stringify({
              targets: [
                {
                  id: 'initech-snowflake',
                  label: 'Initech Snowflake',
                  kind: 'snowflake',
                  mode: 'execute',
                  agentGroups,
                  approvers: ['slack:U0EXAMPLE1'],
                  allowedRoles,
                  defaultRole: 'USERADMIN',
                  classifier: {
                    path: '/opt/example/classify.py',
                    sha256: 'a'.repeat(64),
                    snowRoot: '/opt/example/snow',
                  },
                  execute: {
                    account: 'example-account',
                    user: 'APPROVED_RUN_EXAMPLE',
                    onecliAgent: 'approved-run-example',
                    warehouse: null,
                  },
                  ...extra,
                },
              ],
            }),
          );

        write(['ag-someone-else'], ['SECURITYADMIN']);
        expect((await snowflake())?.approvedRun).toBeUndefined();

        write([ag.id], ['SECURITYADMIN', 'SYSADMIN']);
        const listed = await snowflake();
        expect(listed?.approvedRun).toEqual([
          { target: 'initech-snowflake', roles: ['SECURITYADMIN', 'SYSADMIN', 'USERADMIN'] },
        ]);
        expect(listed?.retainUnderBudget).toBe(true);
        expect(listed?.summary).toBe(
          "No SQL connection; grants/roles/users your role can't do: `propose_run` target `initech-snowflake` runs as SECURITYADMIN/SYSADMIN/USERADMIN",
        );
        expect(listed?.useFor).toContain('target `initech-snowflake` runs as SECURITYADMIN, SYSADMIN, USERADMIN');
        expect(listed?.useFor).toContain(
          'refused: granting a system role (ACCOUNTADMIN, ORGADMIN, SECURITYADMIN, USERADMIN, SYSADMIN, PUBLIC) or granting anything to one',
        );
        expect(listed?.useFor).toContain('Running as one of the listed roles is the normal case');
        expect(listed?.useFor).toContain('Never name ACCOUNTADMIN or ORGADMIN anywhere in the file');
        expect(listed?.useFor).toContain('SECURITYADMIN holds MANAGE GRANTS');
        expect(listed?.useFor).not.toContain('procedures');

        write([ag.id], ['SECURITYADMIN', 'ENG_R'], {
          verifiedSources: [
            { repo: 'initech/analytics', branches: ['main'], roles: ['ENG_R'], schemas: ['DEV_DB.CONFIG'] },
          ],
        });
        expect((await snowflake())?.useFor).toContain(
          'target `initech-snowflake` also creates procedures and tables in DEV_DB.CONFIG as ENG_R, only from a file merged on main of initech/analytics and proposed with source { repo: "initech/analytics", commit, path }.',
        );

        const longRoles = Array.from({ length: 6 }, (_, i) => `EXAMPLE_RELEASE_OWNER_ROLE_${i}`);
        write([ag.id], longRoles);
        const crowded = await snowflake();
        expect(crowded?.summary?.length).toBeLessThanOrEqual(PRE_TURN_BOUNDS.capabilityRosterUseChars);
        expect(crowded?.summary).toContain('`propose_run` (targets and roles: get_capabilities)');
        expect(crowded?.approvedRun?.[0]?.roles).toEqual([...longRoles, 'USERADMIN']);
        expect(crowded?.useFor).not.toContain('MANAGE GRANTS');

        const noTool = group('ag-no-snowflake-tool', 'no-snowflake-tool');
        await createAgentGroup(noTool);
        writeContainerConfig(noTool.folder, {
          mcpServers: {},
          packages: { apt: [], npm: [] },
          additionalMounts: [],
          skills: 'all',
          tools: [],
        });
        write([noTool.id], ['SECURITYADMIN']);
        expect((await snowflake(noTool.id))?.approvedRun).toEqual([
          { target: 'initech-snowflake', roles: ['SECURITYADMIN', 'USERADMIN'] },
        ]);
      });

      it.each([
        ['cloudflare+wix shape', () => cloudflareWixShaped()],
        ['warehouse shape', () => warehouseShaped()],
      ])('%s: the login/auth prohibition is in the always-on text', async (_label, makeGroup) => {
        const ag = await makeGroup();
        const text = rosterText(boundedCapabilities(await buildSessionServicesSnapshot(ag.id), []));

        // The class, once, in the preamble — so a service with no hand-written
        // hint is covered too.
        expect(text).toContain('NEVER run an interactive login or auth command in this container');
        expect(text).toContain('gh auth login');
        expect(text).toContain('wix login');
        expect(text).toContain('NEVER set your own `Authorization` header');
        expect(text).toContain('report it to the operator instead of re-authenticating');

        // Both shapes hold GitHub and Google Workspace, so both carry those
        // per-service instances.
        expect(text).toContain('Never run `gh auth login`');
        expect(text).toContain('GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE');
        expect(text).toContain('`auth_method: none`');
      });

      it('cloudflare+wix shape: the Cloudflare and Wix imperatives are on their own lines', async () => {
        const ag = await cloudflareWixShaped();
        const roster = boundedCapabilities(await buildSessionServicesSnapshot(ag.id), []);
        const use = (name: string) => roster.services.find((s) => s.name === name)?.use ?? '';

        // Two false "the credential is dead" calls came from this probe.
        expect(use('Cloudflare')).toContain('Never verify with /user/tokens/verify');
        expect(use('Cloudflare')).toContain('send no Authorization header of your own');
        // This group has the mounted `~/.wix` but no Wix REST secret, so its
        // line is the CLI half only — and that half carries its imperative.
        expect(use('Wix')).toContain('never run `wix login`');
        expect(use('Wix')).not.toContain('wixapis.com');
      });

      it('cloudflare+wix shape with a cf token: the CLI entry is a separate, resolvable name', async () => {
        const ag = await cloudflareWixShaped();
        const tokenEnv = `CLOUDFLARE_API_TOKEN_${ag.folder.toUpperCase().replace(/-/g, '_')}`;
        vi.stubEnv(tokenEnv, 'placeholder_for_onecli_proxy');
        const services = (await buildSessionServicesSnapshot(ag.id)).services;

        expect(services.filter((s) => s.name === 'Cloudflare')).toHaveLength(1);
        const cli = services.find((s) => s.name === 'Cloudflare CLI');
        expect(cli?.activation).toContain('cf cli search');
        expect(cli?.activation).toContain(tokenEnv);
        expect(cli?.activation).toContain('Never run `cf auth login`');
      });

      it('the Wix REST imperative rides the REST half of the line', async () => {
        // A guessed site id writes to the WRONG SITE, so the rule belongs
        // wherever the REST surface is advertised.
        const ag = await widestGroup();
        const roster = boundedCapabilities(await buildSessionServicesSnapshot(ag.id, OWNER_SAFE_MG), []);
        const wix = roster.services.find((s) => s.name === 'Wix')?.use ?? '';
        expect(wix).toContain('www.wixapis.com REST');
        expect(wix).toContain('never hardcoded or guessed');
        expect(wix).toContain('never run `wix login`');
      });

      it('a long account list cannot clip the Google Workspace warning off the end', async () => {
        // Round 1, P2. The account list is the only unbounded part of that
        // hint, `boundedText` clips from the END, and the imperative is
        // written there — so five modestly named accounts silently amputated
        // the `auth_method: none` explanation. The previous no-clipping test
        // ran in an environment with no account files at all, so it exercised
        // only the static branch; this one creates them.
        const home = `${dirs.TEST_ROOT}/fake-home`;
        fs.mkdirSync(`${home}/.config/gws/accounts`, { recursive: true });
        const accounts = [
          'operations-team-shared',
          'finance-team-shared',
          'marketing-team-shared',
          'support-team-shared',
          'engineering-team-shared',
        ];
        for (const name of accounts) fs.writeFileSync(`${home}/.config/gws/accounts/${name}.json`, '{}');
        // os.homedir() reads $HOME first on POSIX, which is how the snapshot
        // builder's account lookup is reachable from a hermetic test at all.
        vi.stubEnv('HOME', home);

        insertWorkgroup('gws-many', []);
        const ag = group('ag-gws-many', 'gws-many');
        await createGroupInWorkgroup(ag, 'gws-many');
        writeContainerConfig(ag.folder, {
          mcpServers: {},
          packages: { apt: [], npm: [] },
          additionalMounts: [],
          skills: 'all',
          tools: ['google-workspace'],
        } as Parameters<typeof writeContainerConfig>[1]);

        const gws = (await buildSessionServicesSnapshot(ag.id)).services.find(
          (service) => service.name === 'Google Workspace',
        );
        // Guard the guard: prove the accounts were actually found, or this
        // test silently measures the static no-account branch again.
        expect(gws?.credentialPaths).toHaveLength(accounts.length);
        expect(gws?.summary?.length ?? 0).toBeLessThanOrEqual(PRE_TURN_BOUNDS.capabilityRosterUseChars);
        expect(gws?.summary).toContain('GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE');
        expect(gws?.summary).toContain('`auth_method: none`');
        // Over budget the list collapses to a count rather than being cut.
        expect(gws?.summary).toContain('5 available');
      });

      it('boundedNameList collapses rather than truncates', () => {
        expect(boundedNameList(['alpha', 'beta'])).toBe('alpha, beta');
        // One long name is as dangerous as many short ones.
        expect(boundedNameList(['a'.repeat(80)])).toBe('1 available — get_capabilities for names');
        expect(boundedNameList(Array.from({ length: 9 }, (_, i) => `profile-${i}`))).toBe(
          '9 available — get_capabilities for names',
        );
      });

      it('no hint is clipped, so no imperative can be cut off the end', async () => {
        // `boundedText` clips from the END and every imperative is written
        // last, so a clip removes exactly the part that does the work. Prove
        // the bound is not reached rather than trusting that it is not.
        const ag = await widestGroup();
        const roster = boundedCapabilities(await buildSessionServicesSnapshot(ag.id, OWNER_SAFE_MG), []);
        expect(roster.services.filter((s) => (s.use ?? '').includes('[truncated'))).toEqual([]);
      });
    });

    it('keeps every roster hint inside its bound', async () => {
      // A hint clipped mid-word is the failure mode a per-field cap hides.
      // Fail here instead, so a service added with a paragraph for a `summary`
      // is caught at authoring time.
      const ag = await widestGroup();
      const snapshot = await buildSessionServicesSnapshot(ag.id, OWNER_SAFE_MG);
      const oversized = snapshot.services
        .filter((s) => (s.summary?.length ?? 0) > PRE_TURN_BOUNDS.capabilityRosterUseChars)
        .map((s) => `${s.name}=${s.summary?.length}`);
      expect(oversized).toEqual([]);
    });

    it('shows Slack as WITHHELD in a non-owner-safe session, and says so in the roster line', async () => {
      // The safety statement has to survive the reduction: a roster line that
      // reads like availability would have the agent promising the owner a
      // Slack read it cannot perform here.
      const ag = await widestGroup();
      const snapshot = await buildSessionServicesSnapshot(ag.id, 'mg-shared-channel');
      const roster = boundedCapabilities(snapshot, []);
      const slack = roster.services.find((s) => s.name === 'Slack');
      expect(slack?.use).toContain('WITHHELD IN THIS SESSION');
      // ...and the full text is still there to be fetched on demand.
      expect(snapshot.services.find((s) => s.name === 'Slack')?.useFor).toContain(
        'WITHHELD IN THIS SESSION (by design)',
      );
    });

    itSeeded('degrades one malformed stored field instead of losing the whole snapshot', async () => {
      // Round 3, P2, reported for `description` and enumerated as a class:
      // `displayName`, `description`, `url`, `args` and `command` are all typed
      // as strings but none of them is type-checked on the way in from a
      // hand-edited container.json — `validateMcpServers` refuses only SSE
      // (src/container-config.ts:575) and `parseMcpServerConfig`, which does
      // check them (src/container-config.ts:445-452), only runs on CLI intake.
      // A throw here is caught by both callers, so `buildPreTurnContext`
      // degrades to an EMPTY roster and `writeCapabilitiesSnapshot` writes
      // nothing: one bad entry would hide every valid service.
      insertWorkgroup('malformed', []);
      const ag = group('ag-malformed', 'malformed');
      await createGroupInWorkgroup(ag, 'malformed');
      writeContainerConfig(ag.folder, {
        mcpServers: {
          nulldesc: { type: 'http', url: 'https://mcp.example.com/a', description: null },
          objdesc: { type: 'http', url: 'https://mcp.example.com/b', description: { text: 'nope' } },
          badname: { type: 'http', url: 'https://mcp.example.com/c', displayName: 42 },
          badargs: { command: 'bun', args: 'not-an-array' },
          badcommand: { command: 7 },
        },
        packages: { apt: [], npm: [] },
        additionalMounts: [],
        skills: 'all',
        tools: [],
      } as unknown as Parameters<typeof writeContainerConfig>[1]);

      const snapshot = await buildSessionServicesSnapshot(ag.id);
      const byName = (name: string) => snapshot.services.find((s) => s.name === name);

      // Nothing threw, and every fleet universal is still here.
      for (const universal of ['Pocket', 'Exa', 'Granola']) {
        expect(byName(universal), universal).toBeDefined();
      }
      // A bad `description` falls back to the generic line, as an absent one does.
      expect(byName('Nulldesc')?.summary).toBe('https://mcp.example.com/a');
      expect(byName('Objdesc')?.useFor).toContain('https://mcp.example.com/b');
      // A bad `displayName` falls back to the capitalized server name.
      expect(byName('Badname')).toBeDefined();
      // A bad `args` / `command` says so instead of printing `undefined`.
      expect(byName('Badargs')?.summary).toBe('bun');
      expect(byName('Badcommand')?.summary).toBe('endpoint unknown');
      for (const service of snapshot.services) expect(typeof service.summary).toBe('string');

      // And the roster still renders every one of them.
      const notices: ContextNotice[] = [];
      const roster = boundedCapabilities(snapshot, notices);
      expect(roster.services).toHaveLength(snapshot.services.length);
      expect(notices).toEqual([]);
    });

    it('names the endpoint of a `{url}` entry that carries no `type`', async () => {
      // `HttpMcpServerConfig.type` is required in the type
      // (src/container-config.ts:109) but nothing validates it on the way in —
      // `validateMcpServers` refuses only SSE (src/container-config.ts:575) —
      // so a hand-edited container.json reaches the snapshot with `{ url }`
      // alone. `mcpEndpoint` used to narrow that to the stdio arm and print
      // `undefined` as the endpoint.
      insertWorkgroup('untyped', []);
      const ag = group('ag-untyped', 'untyped');
      await createGroupInWorkgroup(ag, 'untyped');
      writeContainerConfig(ag.folder, {
        mcpServers: { untyped: { url: 'https://mcp.example.com/mcp' } },
        packages: { apt: [], npm: [] },
        additionalMounts: [],
        skills: 'all',
        tools: [],
      } as unknown as Parameters<typeof writeContainerConfig>[1]);

      const entry = (await buildSessionServicesSnapshot(ag.id)).services.find((s) => s.name === 'Untyped');
      expect(entry?.useFor).toContain('https://mcp.example.com/mcp');
      expect(entry?.useFor).not.toContain('undefined');
      expect(entry?.summary).toBe('https://mcp.example.com/mcp');
    });

    itSeeded('derives a hint for a stored MCP server, and names the endpoint when it has no description', async () => {
      const ag = await widestGroup();
      const snapshot = await buildSessionServicesSnapshot(ag.id, OWNER_SAFE_MG);
      // Fleet entry: derived from the stored `description`.
      const pocket = snapshot.services.find((s) => s.name === 'Pocket');
      expect(pocket?.summary).toBe('Personal knowledge / memory via https://public.heypocketai.com/mcp.');
      // Group entry with no description: the endpoint it dials, not `bun`,
      // and not a sentence restating the namespace `via` already carries.
      const dropbox = snapshot.services.find((s) => s.name === 'Dropbox');
      expect(dropbox?.summary).toBe('https://mcp.dropbox.com/mcp');
    });
  });

  itSeeded('keeps the migrated universal text verbatim and never doubles an entry', async () => {
    insertWorkgroup('universal', []);
    const ag = group('ag-universal', 'universal');
    await createGroupInWorkgroup(ag, 'universal');

    const services = (await buildSessionServicesSnapshot(ag.id)).services;

    expect(services.filter((s) => s.name === 'Pocket')).toHaveLength(1);
    expect(services.find((s) => s.name === 'Pocket')?.useFor).toBe(
      'Personal knowledge / memory via https://public.heypocketai.com/mcp. Auth pre-injected (Authorization: Bearer). Use Pocket tools to save references, recall prior context, search personal knowledge.',
    );
    expect(services.find((s) => s.name === 'Exa')?.useFor).toContain(
      'Web search, research, and code context. Prefer exa over ad-hoc WebSearch/WebFetch',
    );
    expect(services.find((s) => s.name === 'Granola')?.useFor).toContain('Meeting transcripts + notes');
  });

  it('test_capability_and_parity_output_omit_legacy_gitnexus_field', async () => {
    fs.mkdirSync(`${dirs.TEST_ROOT}/container/nanoclaw-plugin`, { recursive: true });
    fs.mkdirSync(`${dirs.TEST_ROOT}/plugins/gitnexus`, { recursive: true });
    fs.mkdirSync(`${dirs.TEST_ROOT}/plugins/ordinary-plugin`, { recursive: true });
    insertWorkgroup('legacy', []);
    const ag = group('ag-legacy', 'legacy');
    await createGroupInWorkgroup(ag, 'legacy');
    writeContainerConfig(ag.folder, {
      mcpServers: {},
      packages: { apt: [], npm: [] },
      additionalMounts: [],
      skills: 'all',
      tools: [],
      gitnexusInjectAgentsMd: true,
    });

    const previousHome = process.env.HOME;
    process.env.HOME = dirs.TEST_ROOT;
    try {
      const capabilities = getHostCapabilities();
      const capabilityGroup = (await capabilities).agentGroups.find((candidate) => candidate.id === ag.id);
      expect(capabilityGroup).toBeDefined();
      expect(capabilityGroup).not.toHaveProperty('gitnexusInjectAgentsMd');
      expect((await capabilities).plugins.builtin).not.toContain('nanoclaw-hooks');
      expect((await capabilities).plugins.installed).not.toContain('gitnexus');
      expect((await capabilities).plugins.installed).toContain('ordinary-plugin');
      expect(SIBLING_BOUND_FIELDS.has('gitnexusInjectAgentsMd')).toBe(false);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
  });

  it('names a workgroup-scoped plugin only to groups in its workgroups (src/plugin-scopes.ts)', async () => {
    fs.mkdirSync(`${dirs.TEST_ROOT}/plugins/client-plugin`, { recursive: true });
    fs.mkdirSync(`${dirs.TEST_ROOT}/plugins/shared-plugin`, { recursive: true });
    fs.mkdirSync(dirs.DATA_DIR, { recursive: true });
    fs.writeFileSync(
      `${dirs.DATA_DIR}/plugin-scopes.json`,
      JSON.stringify({ version: 1, plugins: { 'client-plugin': ['client-wg'] } }),
    );
    insertWorkgroup('client-wg', []);
    insertWorkgroup('other-wg', []);
    const member = group('ag-caps-member', 'caps-member');
    const outsider = group('ag-caps-outsider', 'caps-outsider');
    await createGroupInWorkgroup(member, 'client-wg');
    await createGroupInWorkgroup(outsider, 'other-wg');

    const previousHome = process.env.HOME;
    process.env.HOME = dirs.TEST_ROOT;
    try {
      const memberInstalled = (await getHostCapabilities(member.id, undefined, 'client-wg')).plugins.installed;
      const outsiderInstalled = (await getHostCapabilities(outsider.id, undefined, 'other-wg')).plugins.installed;
      const unresolved = (await getHostCapabilities(member.id)).plugins.installed;
      const hostWide = (await getHostCapabilities()).plugins.installed;
      expect(memberInstalled).toEqual(expect.arrayContaining(['client-plugin', 'shared-plugin']));
      expect(outsiderInstalled).toContain('shared-plugin');
      expect(outsiderInstalled).not.toContain('client-plugin');
      expect(unresolved).not.toContain('client-plugin');
      expect(hostWide).toEqual(expect.arrayContaining(['client-plugin', 'shared-plugin']));
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
  });
});

describe('GitHub App sentinel scoping', () => {
  // Fills the host-level App token cache WITHOUT network: write a throwaway
  // RSA key, stub fetch to a mint response, mint once via the module under
  // the same key the capabilities builder reads.
  async function warmAppCache(env: NodeJS.ProcessEnv): Promise<void> {
    const { clearGitHubAppTokenCache, resolveGitHubAppToken } = await import('./github-app-token.js');
    clearGitHubAppTokenCache();
    // Real RSA key so the RS256 signing path runs and the mint succeeds —
    // without it resolveGitHubAppToken fail-closes and the cache stays cold.
    const keyDir = uniqueTmpRoot('cap-gh');
    fs.mkdirSync(keyDir, { recursive: true });
    const keyPath = `${keyDir}/key.pem`;
    const crypto = await import('crypto');
    fs.writeFileSync(
      keyPath,
      crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'pem' },
      }).privateKey,
    );
    env.GITHUB_APP_PRIVATE_KEY_PATH = keyPath;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ token: 'ghs_test', expires_at: new Date(Date.now() + 3600_000).toISOString() }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );
    await resolveGitHubAppToken(env);
  }

  it('a PAT group never receives App-cache expiry or App-shape guidance', async () => {
    insertWorkgroup('example-pat', []);
    const ag = group('ag-pat-group', 'example-pat');
    await createGroupInWorkgroup(ag, 'example-pat');
    // Host happens to hold App config + warm cache from ANOTHER group's use.
    process.env.GITHUB_APP_ID = '1';
    process.env.GITHUB_APP_INSTALLATION_ID = '42';
    await warmAppCache(process.env);

    vi.stubEnv('GITHUB_TOKEN', 'ghp_static_pat');
    const snapshot = buildSessionServicesSnapshot(ag.id);
    const gh = (await snapshot).services.find((s) => s.name === 'GitHub');
    expect(gh).toBeDefined();
    expect(gh?.expiresAt).toBeUndefined();
    expect(gh?.activation ?? '').not.toContain('HEALTHY App installation token');
    delete process.env.GITHUB_APP_ID;
    delete process.env.GITHUB_APP_INSTALLATION_ID;
  });

  it('a sentinel group gets expiresAt matching the cache plus the App-shape guidance', async () => {
    insertWorkgroup('example-app', []);
    const ag = group('ag-app-group', 'example-app');
    await createGroupInWorkgroup(ag, 'example-app');
    process.env.GITHUB_APP_ID = '1';
    process.env.GITHUB_APP_INSTALLATION_ID = '42';
    await warmAppCache(process.env);

    vi.stubEnv('GITHUB_TOKEN', 'app:github');
    const snapshot = buildSessionServicesSnapshot(ag.id);
    const gh = (await snapshot).services.find((s) => s.name === 'GitHub');
    expect(gh?.expiresAt).toBeDefined();
    expect(Number.isFinite(Date.parse(gh!.expiresAt!))).toBe(true);
    expect(gh?.activation ?? '').toContain('HEALTHY App installation token');
    delete process.env.GITHUB_APP_ID;
    delete process.env.GITHUB_APP_INSTALLATION_ID;
  });
});

describe('OneCLI gateway roster line', () => {
  afterEach(() => __resetCachesForTest());

  const vault = [
    { id: '00000000-0000-0000-0000-000000000001', name: 'TypeSafe', hostPattern: 'api.typesafe.ai', pathPattern: null },
    {
      id: '00000000-0000-0000-0000-000000000002',
      name: 'Example-Notes',
      hostPattern: 'mcp.example.com',
      pathPattern: '/mcp',
    },
    { id: '00000000-0000-0000-0000-000000000003', name: 'Linear', hostPattern: 'api.example.com', pathPattern: '/mcp' },
    {
      id: '00000000-0000-0000-0000-000000000004',
      name: 'Slack-Reader-Tenant',
      hostPattern: 'slack.com',
      pathPattern: null,
    },
    {
      id: '00000000-0000-0000-0000-000000000005',
      name: 'Anthropic',
      hostPattern: 'api.anthropic.com',
      pathPattern: null,
    },
    {
      id: '00000000-0000-0000-0000-000000000006',
      name: 'Google-Maps',
      hostPattern: 'maps.googleapis.com',
      pathPattern: null,
    },
  ];

  async function rosterLine(secrets: string[]) {
    __setSecretsCacheForTest(vault);
    insertWorkgroup('wg-gw', secrets);
    const g = group('ag-wg-gw', 'wg-gw');
    await createGroupInWorkgroup(g, 'wg-gw');
    const snap = await buildSessionServicesSnapshot(g.id);
    return snap.services.find((service) => service.name === 'OneCLI gateway');
  }

  it('names the REST host of each granted gateway secret', async () => {
    const entry = await rosterLine(['TypeSafe', 'Google-Maps']);
    expect(entry?.scopes).toEqual(['api.typesafe.ai', 'maps.googleapis.com']);
    expect(entry?.summary).toContain('no key in env');
  });

  it('never lists MCP-scoped, Slack or model-provider secrets', async () => {
    expect(await rosterLine(['Example-Notes', 'Linear', 'Slack-Reader-Tenant', 'Anthropic'])).toBeUndefined();
  });

  it('skips malformed vault rows instead of throwing on the turn path', async () => {
    __setSecretsCacheForTest([
      null,
      { id: 'x', name: 'Broken', hostPattern: 42 },
      { id: 7, name: 'NoId' },
      ...vault,
    ] as unknown as Parameters<typeof __setSecretsCacheForTest>[0]);
    insertWorkgroup('wg-bad', ['Broken', 'NoId', 'TypeSafe']);
    const g = group('ag-wg-bad', 'wg-bad');
    await createGroupInWorkgroup(g, 'wg-bad');
    const snap = await buildSessionServicesSnapshot(g.id);
    expect(snap.services.find((service) => service.name === 'OneCLI gateway')?.scopes).toEqual(['api.typesafe.ai']);
  });

  it('omits the line when the secrets cache is cold instead of blocking the turn', async () => {
    __resetCachesForTest();
    insertWorkgroup('wg-cold', ['TypeSafe']);
    const g = group('ag-wg-cold', 'wg-cold');
    await createGroupInWorkgroup(g, 'wg-cold');
    vi.stubEnv('ONECLI_URL', 'http://127.0.0.1:9');
    const snap = await buildSessionServicesSnapshot(g.id);
    expect(snap.services.some((service) => service.name === 'OneCLI gateway')).toBe(false);
  });
});
