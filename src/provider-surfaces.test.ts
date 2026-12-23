import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import YAML from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { TEST_ROOT } = vi.hoisted(() => ({ TEST_ROOT: uniqueTmpRoot('provider-surfaces-test') }));
const GROUPS_DIR = path.join(TEST_ROOT, 'groups');
const DATA_DIR = path.join(TEST_ROOT, 'data');

vi.mock('./config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./config.js')>()),
  DATA_DIR: `${TEST_ROOT}/data`,
  GROUPS_DIR: `${TEST_ROOT}/groups`,
  MOUNT_ALLOWLIST_PATH: `${TEST_ROOT}/mount-allowlist.json`,
  MERGE_AUTHORITY_PATH: `${TEST_ROOT}/nanoclaw-config/merge-authority.json`,
  WORKGROUP_SHARED_FS: false,
}));

vi.mock('./onecli-apply.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./onecli-apply.js')>()),
  applyOnecliContainerConfig: vi.fn(async () => ({
    applied: true,
    attempts: 1,
    durationsMs: [],
    attemptDiagnoses: [],
  })),
}));

const { centralLeaseFaults } = vi.hoisted(() => ({ centralLeaseFaults: new Set<string>() }));
vi.mock('./db/central-lease.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./db/central-lease.js')>();
  return {
    ...actual,
    withCentralSync: ((fn: () => unknown, label?: string) =>
      label !== undefined && centralLeaseFaults.has(label)
        ? Promise.reject(new Error(`central lease unavailable for ${label}`))
        : actual.withCentralSync(fn, label)) as typeof actual.withCentralSync,
  };
});

vi.mock('./notify-owner.js', () => ({
  notifyOwner: vi.fn(async () => ({ code: 0, message: 'sent' })),
}));
vi.mock('./log.js', () => ({
  setLogScrubber: vi.fn(),
  log: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
  },
  isSurvivableIoError: vi.fn(() => false),
}));

vi.mock('./db/messaging-groups.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./db/messaging-groups.js')>();
  return {
    ...actual,
    getMessagingGroup: (id: string) =>
      id === 'mg-shared'
        ? { id, channel_type: 'slack-test', platform_id: 'slack:C1', thread_policy: 'native' }
        : actual.getMessagingGroup(id),
  };
});

import {
  _setCodexPluginSnapshotDepsForTesting,
  CODEX_PLUGIN_SNAPSHOT_BUILDER_ENTRY,
  CODEX_PLUGIN_SNAPSHOT_CONTAINER_ROOT,
  lookupCodexPluginSnapshot,
  requestCodexPluginSnapshotRefresh,
  type SnapshotBuildReport,
} from './codex-plugin-snapshots.js';
import {
  _setBootstrapSnapshotDepsForTesting,
  bootstrapInstalled,
  currentBootstrapSnapshotDir,
  refreshBootstrapSnapshot,
} from './bootstrap-snapshot.js';
import { buildContainerArgs, buildMounts, providerSpawnDefaultEnvArgs, spawnGuard } from './container-runner.js';
import { createBootstrapCheckout } from './test-fixtures/bootstrap-checkout.js';
import { assertMountSourcesPinned } from './mount-source-gate.js';
import { HTML_ARTIFACT_FOUNDATION_PATH } from './html-artifact.js';
import { workgroupSharedDir } from './modules/workgroup/shared-dirs.js';
import { log } from './log.js';
import { notifyOwner } from './notify-owner.js';
import {
  _setCodexLoginMountersForTesting,
  CodexLoginBusyError,
  codexAccountRing,
  codexLoginForReport,
  markCodexAccountExhausted,
  prepareCodexLoginCredentialDir,
  withCodexLoginLease,
} from './codex-accounts.js';
import { getAgentMailbox } from './mailbox/index.js';
import { sessionContextPath, sessionDir, sessionHostStateDirFor, writeSessionContext } from './session-manager.js';
import { inboundDbPath } from './mailbox/sqlite/paths.js';
import { agyLoginFile, agyLoginFileFor } from './providers/agy-login.js';
import { buildContainerCodexConfig } from './providers/codex.js';
import { OPENCODE_STAGED_CONFIG_FILE, OPENCODE_XDG_ENV } from './providers/opencode.js';
import { closeDb, createAgentGroup, createSession, getRawDb, initMigratedTestDb } from './db/index.js';
import { ensureContainerConfig, updateContainerConfigScalars } from './db/container-configs.js';
import { addWorkgroupExclusion } from './db/workgroup-access.js';
import { initGroupFilesystem } from './group-init.js';
import { archiveProjectionPath, archiveProjectionStampPath } from './db/per-agent-projections.js';
import { archiveMessage } from './message-archive.js';
import { STANDING_INSTRUCTIONS_FILE, readGroupPersona } from './group-persona.js';
import {
  getProviderContainerConfig,
  registerProviderContainerConfig,
  type ProviderContainerContribution,
} from './providers/provider-container-registry.js';

import { CONTAINER_IMAGE } from './config.js';
import { readContainerConfigForSpawn, type ContainerConfig } from './container-config.js';
import { resolveSpawnProvider } from './provider-fallback.js';
import { selectedSkillNames } from './skill-selection.js';
import type { AgentGroup, Session } from './types.js';

// A provider that declares (at registration) that it owns its agent surfaces.
// Registered once — the registry is module-global and rejects duplicates.
registerProviderContainerConfig('surfaces-test-provider', () => ({}), { providesAgentSurfaces: true });

function group(id: string, folder: string): AgentGroup {
  return { id, name: folder, folder, agent_provider: null, created_at: new Date().toISOString() } as AgentGroup;
}

// Provisioned, not just shaped. `buildMounts` migrates inbound.db under
// `<session>/.host/` and REFUSES to spawn a session that is not host-owned
// (#749, `assertHostOwnedInboundDb`), which is what production guarantees:
// every real session has a mailbox before it is ever handed to a container.
// A fixture that skipped provisioning was asserting mount behaviour for a
// session that could not exist, so the mailbox goes here rather than at each
// of the ~26 buildMounts call sites.
function session(id: string, agentGroupId: string): Session {
  getAgentMailbox().prepare({ agentGroupId, sessionId: id });
  return { id, agent_group_id: agentGroupId } as Session;
}

async function persistCodexSession(id: string, agentGroupId: string): Promise<void> {
  const now = new Date().toISOString();
  await createSession({
    id,
    agent_group_id: agentGroupId,
    messaging_group_id: null,
    thread_id: id,
    agent_provider: 'codex',
    status: 'active',
    container_status: 'stopped',
    last_active: now,
    created_at: now,
  });
}

// Production sets workgroup_id via reconcileWorkgroupAtSpawn before buildMounts
// runs; buildMounts fail-closes (W3) on a NULL workgroup_id. Give the test group
// a workgroup-of-1 (folder as its own workgroup) so the archive projection resolves.
function withWorkgroup(ag: AgentGroup): void {
  const db = getRawDb();
  db.prepare(
    `INSERT OR IGNORE INTO workgroups (id, display_name, onecli_secrets, mnemon_store_id, created_at)
     VALUES (?, ?, '[]', ?, datetime('now'))`,
  ).run(ag.folder, ag.folder, ag.id);
  db.prepare('UPDATE agent_groups SET workgroup_id = ? WHERE id = ?').run(ag.folder, ag.id);
}

function assignWorkgroup(ag: AgentGroup, workgroupId: string): void {
  const db = getRawDb();
  db.prepare(
    `INSERT OR IGNORE INTO workgroups (id, display_name, onecli_secrets, mnemon_store_id, created_at)
     VALUES (?, ?, '[]', ?, datetime('now'))`,
  ).run(workgroupId, workgroupId, ag.id);
  db.prepare('UPDATE agent_groups SET workgroup_id = ? WHERE id = ?').run(workgroupId, ag.id);
}

function containerConfig(): ContainerConfig {
  return { mcpServers: {}, packages: { apt: [], npm: [] }, additionalMounts: [], skills: [] };
}

function writeWorkgroupReadAccessPolicy(
  recipients: Record<string, { mode: 'all' | 'archives'; sources: '*' | string[] }>,
): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(path.join(DATA_DIR, 'workgroup-read-access.json'), JSON.stringify({ version: 1, recipients }));
  fs.writeFileSync(
    path.join(TEST_ROOT, 'mount-allowlist.json'),
    JSON.stringify({ allowedRoots: [{ path: DATA_DIR, allowReadWrite: false }], blockedPatterns: [] }),
  );
}

async function providerContribution(
  provider: string,
  ag: AgentGroup,
  sess: Session,
): Promise<ProviderContainerContribution> {
  const factory = getProviderContainerConfig(provider);
  return (
    (await factory?.({
      sessionDir: path.join(DATA_DIR, 'v2-sessions', ag.id, sess.id),
      agentGroupId: ag.id,
      agentGroupFolder: ag.folder,
      groupDir: path.join(GROUPS_DIR, ag.folder),
      selectedSkills: [],
      hostEnv: {
        HOME: path.join(TEST_ROOT, 'home'),
        ...(provider === 'opencode2'
          ? { NANOCLAW_OPENCODE2_MCP_GRANTS: JSON.stringify({ [ag.id]: { nanoclaw: [], servers: {} } }) }
          : {}),
      },
      workgroupId: 'wg-test',
      workgroupExcludePlugins: [],
      deniedModels: [],
    })) ?? {}
  );
}

// Hermeticity: `buildMounts` resolves ~/plugins and the Codex home from
// `os.homedir()`/`$HOME`, so with the operator's real HOME a case that says
// nothing about credentials still stats — and COPIES — the host's real
// `~/.codex/auth.json` into TEST_ROOT. Every case
// gets an empty test home by default; the cases that exercise credential
// resolution set their own `fakeHome` and restore to this one.
let savedHome: string | undefined;

beforeEach(async () => {
  // The migration's drain check lists the runtime, which is not a test's to read.
  _setCodexLoginMountersForTesting(async () => []);
  vi.clearAllMocks();
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  fs.mkdirSync(TEST_ROOT, { recursive: true });
  savedHome = process.env.HOME;
  process.env.HOME = path.join(TEST_ROOT, 'home');
  fs.mkdirSync(process.env.HOME, { recursive: true });
  await initMigratedTestDb();
});

afterEach(async () => {
  _setBootstrapSnapshotDepsForTesting({});
  vi.unstubAllEnvs();
  await closeDb();
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
});

function expectInboundRootMountedReadOnly(
  mounts: Awaited<ReturnType<typeof buildMounts>>,
  ag: AgentGroup,
  sess: Session,
): void {
  const root = path.join(DATA_DIR, 'v2-session-inbound', ag.id, sess.id);
  expect(mounts.filter((m) => m.containerPath === '/workspace/.inbound')).toEqual([
    expect.objectContaining({ hostPath: root, readonly: true }),
  ]);
  const writableReach = mounts.filter(
    (m) => !m.readonly && (m.hostPath === root || root.startsWith(m.hostPath + path.sep)),
  );
  expect(writableReach).toEqual([]);
}

describe('host-owned inbound file root', () => {
  it('an ordinary spawn mounts it read-only', async () => {
    const ag = group('ag-inbound-mount', 'inbound-mount');
    await createAgentGroup(ag);
    assignWorkgroup(ag, 'example');
    await ensureContainerConfig(ag.id);
    const sess = session('sess-inbound-mount', ag.id);

    const mounts = await buildMounts(ag, sess, containerConfig(), 'claude', {}, 'example');

    expectInboundRootMountedReadOnly(mounts, ag, sess);
  });

  it('refuses a writable mount that would reach the inbound roots', async () => {
    const ag = group('ag-inbound-rw', 'inbound-rw');
    await createAgentGroup(ag);
    assignWorkgroup(ag, 'example');
    await ensureContainerConfig(ag.id);
    const sess = session('sess-inbound-rw', ag.id);
    const roots = path.join(DATA_DIR, 'v2-session-inbound');
    const siblingRoot = path.join(roots, 'ag-other', 'sess-other');
    fs.mkdirSync(siblingRoot, { recursive: true });

    const mounts = await buildMounts(
      ag,
      sess,
      containerConfig(),
      'claude',
      {
        mounts: [
          { hostPath: roots, containerPath: '/workspace/extra/inbound', readonly: false },
          { hostPath: siblingRoot, containerPath: '/workspace/extra/sibling', readonly: false },
        ],
      },
      'example',
    );

    expect(mounts.some((m) => m.containerPath.startsWith('/workspace/extra/'))).toBe(false);
    expectInboundRootMountedReadOnly(mounts, ag, sess);
  });
});

/** A bootstrap checkout in the test home, published through the real store with a validation that passes. */
async function publishBootstrapSnapshot(): Promise<string> {
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  const checkout = path.join(os.homedir(), 'plugins', 'bootstrap');
  createBootstrapCheckout(checkout);
  _setBootstrapSnapshotDepsForTesting({
    checkout: () => checkout,
    validate: async () => ({ ok: true }),
    baseImageId: async () => 'sha256:test-image',
  });
  const outcome = await refreshBootstrapSnapshot('test');
  const dir = currentBootstrapSnapshotDir();
  if (outcome.state !== 'published' || !dir)
    throw new Error(`bootstrap snapshot not published: ${JSON.stringify(outcome)}`);
  return dir;
}

describe('shared skills through the spawn pipeline', () => {
  /** What `~/.claude/skills` holds inside the container: each entry whose `SKILL.md` opens through the spawn's mounts. */
  function listedInContainer(mounts: Awaited<ReturnType<typeof buildMounts>>): string[] {
    const hostDir = (target: string) => mounts.filter((m) => m.containerPath === target).at(-1)!.hostPath;
    const listed = hostDir('/home/node/.claude/skills');
    return fs
      .readdirSync(listed)
      .filter((name) => {
        const entry = path.join(listed, name);
        const dir = fs.lstatSync(entry).isSymbolicLink()
          ? fs.readlinkSync(entry).replace(/^\/app\/skills(?=\/)/, hostDir('/app/skills'))
          : entry;
        return fs.existsSync(path.join(dir, 'SKILL.md'));
      })
      .sort();
  }

  it.each(['claude', 'codex', 'opencode', 'opencode2'])(
    'a %s container holds exactly the skills selected for its group, and cannot write them',
    async (provider) => {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(
        path.join(DATA_DIR, 'plugin-scopes.json'),
        JSON.stringify({ version: 1, plugins: {}, skills: { hex: ['other-wg'], 'agent-logs': ['skills-wg'] } }),
      );
      const ag = group(`ag-skills-${provider}`, `skills-${provider}`);
      await createAgentGroup(ag);
      assignWorkgroup(ag, 'skills-wg');
      await ensureContainerConfig(ag.id);
      const config: ContainerConfig = { ...containerConfig(), skills: 'all' };

      const mounts = await buildMounts(ag, session(`s-skills-${provider}`, ag.id), config, provider, {}, 'skills-wg');

      const listed = listedInContainer(mounts);
      expect(listed).toEqual(selectedSkillNames(config, { workgroupId: 'skills-wg', excludePlugins: [] }).sort());
      expect(listed).toEqual(expect.arrayContaining(['agent-logs', 'pr-review-loop']));
      expect(listed).not.toContain('hex');
      for (const target of ['/home/node/.claude/skills', '/app/skills'])
        expect(mounts.filter((m) => m.containerPath === target).map((m) => m.readonly)).toEqual([true]);
    },
  );
});

describe('agy mounts through the spawn pipeline', () => {
  it('keeps ~/.gemini/config writable and every rendered item read-only after the read-only path protection', async () => {
    const ag = group('ag-agy-mounts', 'agy-mounts');
    await createAgentGroup(ag);
    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    initGroupFilesystem({ ...ag, workgroup_id: ag.folder }, { provider: 'agy' });
    const sess = session('s-agy-mounts', ag.id);
    fs.mkdirSync(path.dirname(agyLoginFile()), { recursive: true, mode: 0o700 });
    fs.writeFileSync(agyLoginFile(), agyLoginFileFor('refresh-token-example'), { mode: 0o600 });

    const contribution = await providerContribution('agy', ag, sess);
    const mounts = await buildMounts(ag, sess, containerConfig(), 'agy', contribution, ag.folder);

    const at = (containerPath: string) => mounts.filter((m) => m.containerPath === containerPath);
    expect(at('/workspace/.host')).toEqual([expect.objectContaining({ readonly: true })]);
    expect(at('/home/node/.gemini')).toEqual([expect.objectContaining({ readonly: false })]);
    expect(at('/home/node/.gemini/config')).toEqual([expect.objectContaining({ readonly: false })]);
    for (const item of [
      'config/mcp_config.json',
      'config/skills',
      'config/hooks.json',
      'config/plugins',
      'AGENTS.md',
    ]) {
      expect(at(`/home/node/.gemini/${item}`)).toEqual([expect.objectContaining({ readonly: true })]);
    }
    expect(() => assertMountSourcesPinned(mounts)).not.toThrow();
  });
});

describe('host-enrolled wiki maintenance mounts', () => {
  it('ordinary mounts survive malformed publication policy, but a listed actor missing its marker cannot spawn', async () => {
    const ag = group('ordinary-wiki-neighbor', 'ordinary-wiki-neighbor');
    await createAgentGroup(ag);
    assignWorkgroup(ag, 'example');
    await ensureContainerConfig(ag.id);
    const policyDir = path.join(GROUPS_DIR, '_ops', 'wiki');
    fs.mkdirSync(policyDir, { recursive: true });
    const identity = path.join(policyDir, 'actors.json');
    fs.writeFileSync(identity, JSON.stringify({ version: 1, actorGroupIds: ['writer', 'verifier'] }));
    fs.writeFileSync(path.join(policyDir, 'admission.json'), '{malformed');
    const mounts = await buildMounts(
      ag,
      session('ordinary-policy-test', ag.id),
      containerConfig(),
      'claude',
      {},
      'example',
    );
    expect(mounts.some((mount) => mount.containerPath === '/workspace/agent')).toBe(true);
    fs.writeFileSync(identity, JSON.stringify({ version: 1, actorGroupIds: [ag.id, 'verifier'] }));
    await expect(
      buildMounts(ag, session('listed-policy-test', ag.id), containerConfig(), 'claude', {}, 'example'),
    ).rejects.toThrow('marker');
  });
  async function enrolledWikiWriter(): Promise<AgentGroup> {
    const ag = group('wiki-writer', 'wiki-writer');
    await createAgentGroup(ag);
    assignWorkgroup(ag, 'example');
    const policyDir = path.join(GROUPS_DIR, '_ops', 'wiki');
    fs.mkdirSync(policyDir, { recursive: true });
    fs.writeFileSync(
      path.join(policyDir, 'actors.json'),
      JSON.stringify({ version: 1, actorGroupIds: [ag.id, 'wiki-verifier'] }),
    );
    fs.writeFileSync(
      path.join(policyDir, 'admission.json'),
      JSON.stringify({
        version: 1,
        workgroupId: 'example',
        repository: 'wiki',
        defaultRef: 'refs/heads/main',
        writerGroupId: ag.id,
        verifierGroupId: 'wiki-verifier',
        seriesId: 'synth-example',
        sourcePrefixes: ['https://primary.example/'],
        notification: { channelType: 'test', instance: 'test', platformId: 'example', threadId: null },
      }),
    );
    return ag;
  }

  it('uses private runtime surfaces and omits repository, shared-memory and application mounts', async () => {
    const ag = await enrolledWikiWriter();
    const sess = session('wiki-maintenance-session', ag.id);
    const cfg = { ...containerConfig(), wikiMaintenance: true, provider: 'claude' };
    const mounts = await buildMounts(ag, sess, cfg, 'claude', {}, 'example');
    expect(mounts.some((m) => m.containerPath === '/opt/nanoclaw/archive' && m.readonly)).toBe(true);
    expect(mounts.some((m) => m.containerPath === '/app/src' && m.readonly)).toBe(true);
    expect(mounts.filter((m) => !m.readonly).map((m) => m.containerPath)).toEqual([
      '/workspace',
      '/workspace/agent',
      '/home/node/.claude',
    ]);
    expect(mounts.filter((m) => !m.readonly).every((m) => !m.hostPath.startsWith(GROUPS_DIR))).toBe(true);
    const emptyPluginsRoot = (m: { hostPath: string; containerPath: string }) =>
      m.containerPath === '/workspace/plugins' && fs.readdirSync(m.hostPath).length === 0;
    expect(
      mounts.some(
        (m) => !emptyPluginsRoot(m) && /worktrees|workgroup|gh-token|plugins|\.aws|\.wix/.test(m.containerPath),
      ),
    ).toBe(false);
    await expect(
      buildMounts(ag, sess, { ...cfg, githubTokenEnv: 'FAKE_TOKEN' }, 'claude', {}, 'example'),
    ).rejects.toThrow('extra runtime');
    getRawDb()
      .prepare('UPDATE workgroups SET onecli_secrets = ? WHERE id = ?')
      .run('["unexpected-secret-name"]', 'example');
    const withWorkgroupSecrets = await buildMounts(ag, sess, cfg, 'claude', {}, 'example');
    // A wiki actor takes the isolated runtime path, whose environment is
    // assembled only from model authentication (container-runner.ts:6019-6065).
    // A target workgroup's ordinary OneCLI roster must not make the actor
    // unusable or add a mount to that isolated surface.
    expect(withWorkgroupSecrets.map((m) => m.containerPath)).toEqual(mounts.map((m) => m.containerPath));
  });

  it("tells a wiki actor's runner it has no guard cores on a host with bootstrap, and every other group it has", async () => {
    await publishBootstrapSnapshot();
    const ag = await enrolledWikiWriter();
    const cfg = { ...containerConfig(), wikiMaintenance: true, provider: 'claude' };
    expect(spawnGuard(ag.id, cfg)).toEqual({ bootstrap: false, mode: 'not-installed' });
    expect(spawnGuard('ag-not-a-wiki-actor', containerConfig())).toEqual({ bootstrap: true, mode: 'configured' });
  });

  it('decides a wiki actor without reading the bootstrap store, so a store it cannot read does not refuse it', async () => {
    const ag = await enrolledWikiWriter();
    const cfg = { ...containerConfig(), wikiMaintenance: true, provider: 'claude' };
    const sealed = path.join(os.homedir(), 'sealed');
    fs.mkdirSync(path.join(sealed, 'store'), { recursive: true });
    _setBootstrapSnapshotDepsForTesting({ root: path.join(sealed, 'store') });
    fs.chmodSync(sealed, 0o000);
    try {
      expect(() => bootstrapInstalled()).toThrow();
      expect(spawnGuard(ag.id, cfg)).toEqual({ bootstrap: false, mode: 'not-installed' });
    } finally {
      fs.chmodSync(sealed, 0o700);
    }
  });

  it('mounts the session inbound root read-only for a wiki actor too', async () => {
    const ag = await enrolledWikiWriter();
    const sess = session('wiki-inbound-session', ag.id);
    const cfg = { ...containerConfig(), wikiMaintenance: true, provider: 'claude' };

    expectInboundRootMountedReadOnly(await buildMounts(ag, sess, cfg, 'claude', {}, 'example'), ag, sess);
  });

  it('gives a Codex wiki actor its primary container login and nothing of a host login', async () => {
    const ag = await enrolledWikiWriter();
    const sess = session('wiki-codex-session', ag.id);
    writeSessionContext(ag.id, sess.id, null);
    const home = path.join(TEST_ROOT, 'home');
    const login = path.join(home, '.codex-containers-primary');
    fs.mkdirSync(login, { recursive: true });
    fs.writeFileSync(
      path.join(login, 'auth.json'),
      '{"tokens":{"access_token":"invented-access","refresh_token":"invented-container-a"}}',
    );
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(home, '.codex', 'auth.json'), '{"tokens":{"refresh_token":"invented-host"}}');
    const cfg = { ...containerConfig(), wikiMaintenance: true, provider: 'codex' };
    const contribution = await providerContribution('codex', ag, sess);

    const mounts = await buildMounts(ag, sess, cfg, 'codex', contribution, 'example');

    const codexMounts = mounts.filter((m) => m.containerPath.startsWith('/home/node/.codex'));
    expect(codexMounts).toEqual([
      { hostPath: path.join(sessionDir(ag.id, sess.id), 'codex'), containerPath: '/home/node/.codex', readonly: false },
      { hostPath: path.join(login, 'credential'), containerPath: '/home/node/.codex-logins/1', readonly: false },
    ]);
    expect(fs.readlinkSync(path.join(sessionDir(ag.id, sess.id), 'codex', 'auth.json'))).toBe(
      '/home/node/.codex-logins/1/auth.json',
    );
    await persistCodexSession(sess.id, ag.id);
    const args = await buildContainerArgs(
      mounts,
      'wiki-codex',
      sess.id,
      ag,
      cfg,
      'codex',
      contribution,
      undefined,
      undefined,
      undefined,
      'example',
    );
    const ids = JSON.parse(args.find((arg) => arg.startsWith('NANOCLAW_CODEX_LOGIN_IDS='))!.split('=')[1]);
    expect((await codexLoginForReport(sess.id, ids['/home/node/.codex']))?.hostHome).toBe(login);
  });

  it("drops a source planted in a wiki actor's session folder", async () => {
    const ag = await enrolledWikiWriter();
    const sess = session('wiki-planted-session', ag.id);
    const planted = path.join(sessionDir(ag.id, sess.id), 'codex');
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.symlinkSync(DATA_DIR, planted);
    const cfg = { ...containerConfig(), wikiMaintenance: true, provider: 'codex' };

    const mounts = await buildMounts(
      ag,
      sess,
      cfg,
      'codex',
      { mounts: [{ hostPath: planted, containerPath: '/home/node/.codex', readonly: false }] },
      'example',
    );

    expect(mounts.filter((m) => m.containerPath === '/home/node/.codex')).toEqual([]);
  });
  it('refuses a wiki spawn whose session directory holds a link at a mount destination', async () => {
    const ag = await enrolledWikiWriter();
    const sess = session('wiki-destination-link', ag.id);
    writeSessionContext(ag.id, sess.id, null);
    const cfg = { ...containerConfig(), wikiMaintenance: true };
    const mounts = await buildMounts(ag, sess, cfg, 'claude', {}, 'example');
    expect(mounts.map((m) => m.containerPath)).toContain('/workspace/agent');
    const link = path.join(sessionDir(ag.id, sess.id), 'agent');
    fs.rmSync(link, { recursive: true, force: true });
    fs.symlinkSync('/app/src', link);
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'invented-oauth-token');

    await expect(
      buildContainerArgs(
        mounts,
        'wiki-link',
        sess.id,
        ag,
        cfg,
        'claude',
        {},
        undefined,
        undefined,
        undefined,
        'example',
      ),
    ).rejects.toThrow(`${link} is a link to /app/src`);
  });

  it('mounts an empty read-only plugins root for a wiki actor, rendered so a missing source fails the spawn', async () => {
    const ag = await enrolledWikiWriter();
    const sess = session('wiki-bootstrap-bind', ag.id);
    writeSessionContext(ag.id, sess.id, null);
    const cfg = { ...containerConfig(), wikiMaintenance: true };
    const mounts = await buildMounts(ag, sess, cfg, 'claude', {}, 'example');
    const root = mounts.filter((m) => m.containerPath.startsWith('/workspace/plugins'));
    expect(root).toEqual([
      expect.objectContaining({ containerPath: '/workspace/plugins', readonly: true, mustExist: true }),
    ]);
    expect(fs.readdirSync(root[0].hostPath)).toEqual([]);
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'invented-oauth-token');
    const args = await buildContainerArgs(
      mounts,
      'wiki-root-args',
      sess.id,
      ag,
      cfg,
      'claude',
      {},
      undefined,
      undefined,
      undefined,
      'example',
    );
    expect(args).toContain(`type=bind,source=${root[0].hostPath},target=/workspace/plugins,readonly`);
  });
});

describe("each Codex home's remote plugin catalog is dropped at spawn", () => {
  async function codexSpawn(ag: AgentGroup, sessionId: string, provider: string) {
    const fakeHome = path.join(TEST_ROOT, `catalog-home-${sessionId}`);
    fs.mkdirSync(path.join(fakeHome, 'plugins', 'codex'), { recursive: true });
    for (const home of ['.codex-containers-primary', '.codex-containers-secondary']) {
      fs.mkdirSync(path.join(fakeHome, home), { recursive: true });
      fs.writeFileSync(
        path.join(fakeHome, home, 'auth.json'),
        JSON.stringify({ tokens: { access_token: 'invented-access', refresh_token: `invented${home}` } }),
      );
    }
    const sess = session(sessionId, ag.id);
    const contribution = await providerContribution(provider, ag, sess);
    const prevHome = process.env.HOME;
    process.env.HOME = fakeHome;
    try {
      await buildMounts(ag, sess, containerConfig(), provider, contribution, 'catalog-wg');
    } finally {
      process.env.HOME = prevHome;
    }
    return fakeHome;
  }

  async function codexGroup(id: string, provider: string): Promise<AgentGroup> {
    const ag = group(id, id);
    await createAgentGroup(ag);
    assignWorkgroup(ag, 'catalog-wg');
    await ensureContainerConfig(ag.id);
    initGroupFilesystem({ ...ag, workgroup_id: 'catalog-wg' }, { provider });
    return ag;
  }

  function seed(root: string, files: Record<string, string>): void {
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), body);
    }
  }

  it('clears the primary and fallback homes of a Codex session, and keeps the rest of cache and the rollouts', async () => {
    const ag = await codexGroup('ag-catalog-codex', 'codex');
    const sess = sessionDir(ag.id, 's-catalog-codex');
    seed(sess, {
      'codex/cache/remote_plugin_catalog/0123456789abcdef.json': '{"plugins":[]}',
      'codex/cache/codex_apps_tools/tools.json': 'kept',
      'codex/sessions/2026/11/rollout.jsonl': 'kept',
      'codex-fallbacks/1/cache/remote_plugin_catalog/fedcba9876543210.json': '{"plugins":[]}',
      'codex-fallbacks/1/cache/codex_apps_server_info.json': 'kept',
    });

    const fakeHome = await codexSpawn(ag, 's-catalog-codex', 'codex');

    // The clearing reaches only the session's own homes: a login's credential directory keeps its one file.
    for (const login of ['.codex-containers-primary', '.codex-containers-secondary']) {
      expect(fs.readdirSync(path.join(fakeHome, login, 'credential')), login).toEqual(['auth.json']);
      expect(fs.readFileSync(path.join(fakeHome, login, 'credential', 'auth.json'), 'utf8'), login).toContain(
        'invented',
      );
    }
    for (const home of ['codex', 'codex-fallbacks/1']) {
      expect(fs.existsSync(path.join(sess, home, 'cache', 'remote_plugin_catalog')), home).toBe(false);
    }
    expect(fs.readFileSync(path.join(sess, 'codex/cache/codex_apps_tools/tools.json'), 'utf8')).toBe('kept');
    expect(fs.readFileSync(path.join(sess, 'codex/sessions/2026/11/rollout.jsonl'), 'utf8')).toBe('kept');
    expect(fs.readFileSync(path.join(sess, 'codex-fallbacks/1/cache/codex_apps_server_info.json'), 'utf8')).toBe(
      'kept',
    );
  });

  it("clears a peer's staged Codex home and its fallback homes", async () => {
    const ag = await codexGroup('ag-catalog-peer', 'claude');
    const sess = sessionDir(ag.id, 's-catalog-peer');
    seed(sess, {
      'codex-peer/cache/remote_plugin_catalog/0123456789abcdef.json': '{"plugins":[]}',
      'codex-peer/cache/codex_apps_tools/tools.json': 'kept',
      'codex-fallbacks/1/cache/remote_plugin_catalog/fedcba9876543210.json': '{"plugins":[]}',
    });

    await codexSpawn(ag, 's-catalog-peer', 'claude');

    for (const home of ['codex-peer', 'codex-fallbacks/1']) {
      expect(fs.existsSync(path.join(sess, home, 'cache', 'remote_plugin_catalog')), home).toBe(false);
    }
    expect(fs.readFileSync(path.join(sess, 'codex-peer/cache/codex_apps_tools/tools.json'), 'utf8')).toBe('kept');
  });

  it('leaves a planted cache link and what it leads to alone', async () => {
    const ag = await codexGroup('ag-catalog-link', 'codex');
    const sess = sessionDir(ag.id, 's-catalog-link');
    const elsewhere = path.join(TEST_ROOT, 'catalog-link-target');
    seed(elsewhere, { 'remote_plugin_catalog/keep.json': 'kept' });
    fs.mkdirSync(path.join(sess, 'codex'), { recursive: true });
    fs.symlinkSync(elsewhere, path.join(sess, 'codex', 'cache'));

    await codexSpawn(ag, 's-catalog-link', 'codex');

    expect(fs.readFileSync(path.join(elsewhere, 'remote_plugin_catalog/keep.json'), 'utf8')).toBe('kept');
  });
});

describe('container instruction contracts', async () => {
  it('keeps nested-container Codex delegation on the supported foreground transport', async () => {
    const instructions = fs.readFileSync(path.join(process.cwd(), 'container/CLAUDE.md'), 'utf-8');
    expect(instructions).toContain('codex exec --yolo');
    expect(instructions).toContain('`timeout` to `3600000`');
    expect(instructions).not.toContain('`timeout` to `600000`');
    expect(instructions).not.toContain('team-qa/team-review');
  });

  // Acceptance criterion 5 (instruction-stack-prune plan): each safety floor
  // must survive the L1 rewrite with an assertable marker phrase. A floor
  // dropped or reworded to the point the marker disappears fails this test
  // BEFORE it can reach a live container — see docs/specs/instruction-stack-prune/plan.md.
  it('keeps a marker phrase for every safety floor after the L1 rewrite', async () => {
    const instructions = fs.readFileSync(path.join(process.cwd(), 'container/CLAUDE.md'), 'utf-8');

    // No credential-security assertion: the operator removed that section —
    // never-soliciting-credentials is model table stakes, and vault mechanics
    // live in the onecli-gateway skill.
    // Idle-reap window (task/chat/ceiling tiers).
    expect(instructions).toContain('reaped once it goes quiet');
    // Shared memory limit + its OOM-symptom warning (SIGKILL, not a clean failure).
    expect(instructions).toContain('one memory limit');
    expect(instructions).toContain('SIGKILLs individual child processes');
    // /tmp death on container kill.
    expect(instructions).toContain(
      '`/tmp`, sleeps, timers and background processes die with it; on Claude, a `run_in_background` Bash call or sub-agent holds it while running, until 30 minutes pass without activity',
    );
    expect(instructions).toContain('write its output under `/workspace` and arm `wait` to read that path');
    // Group-precedence rule.
    expect(instructions).toContain("your group's instructions win");
    // Grounding core (rewritten judgment-shaped per operator).
    expect(instructions).toContain('Training data is how you think, not evidence');
    // Test-is-the-contract guard: an existing test asserting the opposite
    // behavior IS the current contract, and a review comment alone never
    // overrides it without an explicit contract change from the user.
    expect(instructions).toContain('IS the current contract');
    // Human holds the guards enforce only in part, or not at all.
    expect(instructions).toContain(
      'Hold for a human before spending money, changing direction or scope, shipping a scheduled release, making an irreversible data change, force-pushing to or deleting a branch that is not your own, changing credentials or privileges, or sending email or publishing externally.',
    );
  });

  it('bans ISO dates and issue/PR references in the base file', async () => {
    const instructions = fs.readFileSync(path.join(process.cwd(), 'container/CLAUDE.md'), 'utf-8');
    expect(instructions).not.toMatch(/\b20\d{2}-\d{2}-\d{2}\b/);
    // Matches a bare `#123` and a parenthesized `(#123)`.
    expect(instructions).not.toMatch(/(?:^|[\s(])#\d{2,}\b/);
  });

  // ── Hand-synced host/container constants ──
  // The container tree is a separate Bun package (vitest excludes it, and an
  // import risks pulling in bun:sqlite), so the container side is read as TEXT.
  const CODEX_COMPANION_SETUP = 'container/agent-runner/src/codex-companion-setup.ts';
  const CONTAINER_RUNNER = 'src/container-runner.ts';
  const CODEX_CONTEXT_WINDOW_MODULE = 'container/agent-runner/src/providers/codex-context-window.ts';

  const containerCodexContextLimits = () => {
    const src = readRepoFile(CODEX_CONTEXT_WINDOW_MODULE);
    const read = (name: string) => {
      const m = src.match(new RegExp(`export const ${name} = ([\\d_]+);`));
      expect(m, `Could not find ${name} in ${CODEX_CONTEXT_WINDOW_MODULE}.`).not.toBeNull();
      return Number(m![1].replaceAll('_', ''));
    };
    return {
      CODEX_MODEL_CONTEXT_WINDOW: read('CODEX_MODEL_CONTEXT_WINDOW'),
      CODEX_MODEL_AUTO_COMPACT_TOKEN_LIMIT: read('CODEX_MODEL_AUTO_COMPACT_TOKEN_LIMIT'),
    };
  };

  const readRepoFile = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf-8');

  const PARALLEL_IMPL_NOTE =
    'These are a DELIBERATE parallel implementation: the host is Node/ESM and the container is Bun, ' +
    'and they share no modules by design. Extraction is not an option — update BOTH files together.';

  it('keeps the container Codex base config identical on both sides of the host/container boundary', async () => {
    // Evaluate the container's array literal instead of substring-matching the
    // source: the `[projects."…"]` lines are built by a flatMap over template
    // literals, so they never appear verbatim in the file text.
    const src = readRepoFile(CODEX_COMPANION_SETUP);
    const literal = src.match(/const CONTAINER_CODEX_CONFIG_BASE = (\[[\s\S]*?\n\]\.join\('\\n'\));/);
    expect(
      literal,
      `Could not find the CONTAINER_CODEX_CONFIG_BASE array literal in ${CODEX_COMPANION_SETUP}. ` +
        `If it was reshaped, update this test to match — it is the only thing keeping it in sync with ` +
        `buildContainerCodexConfig() in src/providers/codex.ts. ${PARALLEL_IMPL_NOTE}`,
    ).not.toBeNull();
    // The literal is evaluated with only the container's context-limit constants in scope: any other free binding
    // throws a ReferenceError here rather than quietly letting the two configs diverge.
    const limits = containerCodexContextLimits();
    const containerBase = new Function(...Object.keys(limits), `return ${literal![1]}`)(
      ...Object.values(limits),
    ) as string;

    // Comments differ by design (each names its own generating file); every
    // other line must match exactly, in order, in both directions.
    const settings = (toml: string) =>
      toml
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#'));

    expect(
      settings(containerBase),
      `Codex container config DRIFT between src/providers/codex.ts (buildContainerCodexConfig) and ` +
        `${CODEX_COMPANION_SETUP} (CONTAINER_CODEX_CONFIG_BASE). ${PARALLEL_IMPL_NOTE} ` +
        `Every non-comment line — sandbox_mode, approval_policy, approvals_reviewer, [features], ` +
        `[features.multi_agent_v2], and the [projects."…"] trusted roots — must be byte-identical.`,
    ).toEqual(settings(buildContainerCodexConfig()));
  });
  it('mounts the Codex plugin snapshots where the runner links them from, and builds with a runner file that exists', () => {
    const m = readRepoFile(CODEX_COMPANION_SETUP).match(/export const CODEX_PLUGIN_SNAPSHOT_ROOT = '([^']+)';/);
    expect(
      m,
      `Could not find CODEX_PLUGIN_SNAPSHOT_ROOT in ${CODEX_COMPANION_SETUP}. ${PARALLEL_IMPL_NOTE}`,
    ).not.toBeNull();
    expect(m![1]).toBe(CODEX_PLUGIN_SNAPSHOT_CONTAINER_ROOT);
    const entry = path.posix.relative('/app/src', CODEX_PLUGIN_SNAPSHOT_BUILDER_ENTRY);
    expect(fs.existsSync(path.join(process.cwd(), 'container', 'agent-runner', 'src', entry))).toBe(true);
  });
  it('keeps the in-tree-shadowed plugins out of the container plugin mount', async () => {
    // The container no longer re-checks this list: the host mount exclusion is
    // the only thing keeping a vendored plugin from being delivered twice. The
    // host copy is a function-local const in buildMounts, so it is read as text.
    const m = readRepoFile(CONTAINER_RUNNER).match(/IN_TREE_SHADOWED_PLUGINS = \[([^\]]*)\]/);
    expect(
      m,
      `Could not find IN_TREE_SHADOWED_PLUGINS in ${CONTAINER_RUNNER}; update this test if it moved.`,
    ).not.toBeNull();
    const shadowed = [...m![1].matchAll(/'([^']*)'/g)].map((q) => q[1]);
    expect(shadowed).toEqual(expect.arrayContaining(['design-artifact-loop', 'gitnexus']));
  });
});

describe('initGroupFilesystem agent surfaces', async () => {
  it('stages standing instructions and default Claude support files, never a CLAUDE.local.md', async () => {
    const ag = group('ag-default', 'default-group');
    await createAgentGroup(ag);

    initGroupFilesystem(ag, { instructions: 'hello' });

    const groupDir = path.join(GROUPS_DIR, ag.folder);
    const claudeDir = path.join(DATA_DIR, 'v2-sessions', ag.id, '.claude-shared');
    expect(fs.readFileSync(path.join(groupDir, STANDING_INSTRUCTIONS_FILE), 'utf-8')).toBe('hello\n');
    expect(fs.existsSync(path.join(groupDir, 'CLAUDE.local.md'))).toBe(false);
    expect(fs.existsSync(path.join(claudeDir, 'settings.json'))).toBe(true);
    // Host-owned placeholder for the nested spawn-template.md mount — without
    // it Docker creates the destination in this folder root-owned.
    expect(fs.readFileSync(path.join(groupDir, 'spawn-template.md'), 'utf-8')).toBe('');
    const settings = JSON.parse(fs.readFileSync(path.join(claudeDir, 'settings.json'), 'utf-8')) as {
      autoMemoryEnabled?: boolean;
      env: Record<string, string>;
      hooks: Record<string, unknown>;
    };
    expect(settings.env.BASH_MAX_TIMEOUT_MS).toBe('3600000');
    expect(settings.env).not.toHaveProperty('BASH_DEFAULT_TIMEOUT_MS');
    expect(fs.existsSync(path.join(claudeDir, 'skills'))).toBe(true);
    expect(settings.autoMemoryEnabled).toBe(false);
    expect(settings.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');
    expect(settings.hooks.SessionStart).toBeUndefined();
    expect(settings.hooks.PreToolUse).toBeUndefined();

    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    const mounts = await buildMounts(ag, session('s-default-instructions', ag.id), containerConfig(), 'claude', {});
    // Inlined, not `@`-imported: Claude Code drops imports that resolve
    // outside the project directory (issue #233).
    expect(fs.readFileSync(path.join(groupDir, 'CLAUDE.md'), 'utf-8')).toContain('hello');
    // No fragment/symlink delivery mechanism left to mount: the composer
    // writes the composed doc directly, and .claude-fragments/.claude-shared.md
    // are gone (superseded by full inlining — issue #233 follow-up).
    expect(fs.existsSync(path.join(groupDir, '.claude-fragments'))).toBe(false);
    expect(fs.existsSync(path.join(groupDir, '.claude-shared.md'))).toBe(false);
    expect(mounts.some((m) => m.containerPath === '/workspace/agent/.claude-fragments')).toBe(false);
    expect(mounts.some((m) => m.containerPath === '/app/CLAUDE.md')).toBe(false);
  });

  it('reconciles the managed Bash maximum while preserving an operator-owned default', async () => {
    const ag = group('ag-bash-timeout', 'bash-timeout-group');
    await createAgentGroup(ag);
    initGroupFilesystem(ag, {});

    const settingsFile = path.join(DATA_DIR, 'v2-sessions', ag.id, '.claude-shared', 'settings.json');
    const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf-8')) as { env: Record<string, string> };
    settings.env.BASH_MAX_TIMEOUT_MS = '600000';
    settings.env.BASH_DEFAULT_TIMEOUT_MS = '45000';
    fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2) + '\n');

    initGroupFilesystem(ag, {});

    const reconciled = JSON.parse(fs.readFileSync(settingsFile, 'utf-8')) as { env: Record<string, string> };
    expect(reconciled.env.BASH_MAX_TIMEOUT_MS).toBe('3600000');
    expect(reconciled.env.BASH_DEFAULT_TIMEOUT_MS).toBe('45000');
  });

  it('stages instructions outside memory for a provider with its own surfaces and is idempotent', async () => {
    const ag = group('ag-surfy', 'surfy-group');
    await createAgentGroup(ag);

    initGroupFilesystem(ag, { instructions: 'hello', provider: 'surfaces-test-provider' });
    initGroupFilesystem(ag, { instructions: 'replacement', provider: 'surfaces-test-provider' });

    const groupDir = path.join(GROUPS_DIR, ag.folder);
    const sessionRoot = path.join(DATA_DIR, 'v2-sessions', ag.id);
    const canonicalMemory = path.join(DATA_DIR, 'workgroups', ag.folder, 'memory');
    const compatibilityLink = path.join(groupDir, 'memory');
    expect(fs.existsSync(groupDir)).toBe(true);
    expect(fs.existsSync(path.join(groupDir, 'CLAUDE.local.md'))).toBe(false);
    // The spawn-template mount isn't gated on defaultSurfaces, so its
    // placeholder isn't either.
    expect(fs.existsSync(path.join(groupDir, 'spawn-template.md'))).toBe(true);
    expect(fs.readFileSync(path.join(groupDir, STANDING_INSTRUCTIONS_FILE), 'utf-8')).toBe('hello\n');
    expect(readGroupPersona(groupDir)).toBe('hello');
    expect(fs.existsSync(path.join(canonicalMemory, 'memories', 'imported-agent-memory.md'))).toBe(false);
    expect(fs.lstatSync(compatibilityLink).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(compatibilityLink)).toBe('/workspace/workgroup/memory');
    expect(fs.existsSync(path.join(sessionRoot, '.claude-shared'))).toBe(false);
  });

  it('leaves container-resolvable placeholder symlinks alone instead of writing through them', async () => {
    const ag = group('ag-danglink', 'danglink-group');
    await createAgentGroup(ag);
    const groupDir = path.join(GROUPS_DIR, ag.folder);
    fs.mkdirSync(groupDir, { recursive: true });
    // Targets that only resolve inside the container. existsSync FOLLOWS these
    // and reports false, so the placeholder write would traverse the same link
    // and throw ENOENT — and initGroupFilesystem runs before every spawn, so
    // that throw makes the group unstartable.
    fs.symlinkSync('/workspace/workgroup/private-spawn-template.md', path.join(groupDir, 'spawn-template.md'));
    fs.symlinkSync('/workspace/workgroup/shared-CLAUDE.local.md', path.join(groupDir, 'CLAUDE.local.md'));

    expect(() => initGroupFilesystem(ag, { instructions: 'hello' })).not.toThrow();

    for (const name of ['spawn-template.md', 'CLAUDE.local.md']) {
      const entry = path.join(groupDir, name);
      expect(fs.lstatSync(entry).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(entry)).toContain('/workspace/workgroup/');
    }
  });

  it('writes nothing at all for a surfaces-owning provider without instructions', async () => {
    const ag = group('ag-surfy-bare', 'surfy-bare-group');
    await createAgentGroup(ag);

    initGroupFilesystem(ag, { provider: 'surfaces-test-provider' });

    const groupDir = path.join(GROUPS_DIR, ag.folder);
    expect(fs.existsSync(path.join(groupDir, 'CLAUDE.local.md'))).toBe(false);
    expect(fs.existsSync(path.join(groupDir, 'memory'))).toBe(false);
    expect(fs.existsSync(path.join(groupDir, STANDING_INSTRUCTIONS_FILE))).toBe(false);
  });

  it('treats an unregistered provider name as default support files without creating memory', async () => {
    const ag = group('ag-unknown', 'unknown-group');
    await createAgentGroup(ag);

    initGroupFilesystem(ag, { provider: 'not-registered' });

    const groupDir = path.join(GROUPS_DIR, ag.folder);
    // Default surfaces = the Claude state dir, now that no placeholder file is written.
    expect(fs.existsSync(path.join(DATA_DIR, 'v2-sessions', ag.id, '.claude-shared', 'settings.json'))).toBe(true);
    expect(fs.existsSync(path.join(groupDir, 'CLAUDE.local.md'))).toBe(false);
    expect(fs.existsSync(path.join(groupDir, 'memory'))).toBe(false);
  });
});

describe('initGroupFilesystem legacy seed isolation', async () => {
  it('never reads, transforms, or deletes .seed.md', async () => {
    const ag = group('ag-seed', 'seed-group');
    await createAgentGroup(ag);
    const groupDir = path.join(GROUPS_DIR, ag.folder);
    const seedFile = path.join(groupDir, '.seed.md');
    const seedBytes = Buffer.from('seeded identity\r\n  trailing bytes \n');
    fs.mkdirSync(groupDir, { recursive: true });
    fs.writeFileSync(seedFile, seedBytes);

    const readSpy = vi.spyOn(fs, 'readFileSync');
    try {
      initGroupFilesystem(ag, {});
      initGroupFilesystem(ag, {});
      expect(readSpy.mock.calls.some(([target]) => path.resolve(String(target)) === seedFile)).toBe(false);
    } finally {
      readSpy.mockRestore();
    }

    expect(fs.readFileSync(seedFile)).toEqual(seedBytes);
    expect(fs.existsSync(path.join(groupDir, 'CLAUDE.local.md'))).toBe(false);
    expect(fs.existsSync(path.join(groupDir, STANDING_INSTRUCTIONS_FILE))).toBe(false);
    expect(fs.existsSync(path.join(groupDir, 'memory'))).toBe(false);
  });

  it('does not overwrite existing nonempty instruction surfaces', async () => {
    const ag = group('ag-existing-instructions', 'existing-instructions-group');
    await createAgentGroup(ag);
    const groupDir = path.join(GROUPS_DIR, ag.folder);
    fs.mkdirSync(groupDir, { recursive: true });
    fs.writeFileSync(path.join(groupDir, STANDING_INSTRUCTIONS_FILE), 'operator persona\n');
    fs.writeFileSync(path.join(groupDir, 'CLAUDE.local.md'), 'operator local\n');

    initGroupFilesystem(ag, { instructions: 'replacement' });
    initGroupFilesystem(ag, { instructions: 'another replacement' });

    expect(fs.readFileSync(path.join(groupDir, STANDING_INSTRUCTIONS_FILE), 'utf-8')).toBe('operator persona\n');
    expect(fs.readFileSync(path.join(groupDir, 'CLAUDE.local.md'), 'utf-8')).toBe('operator local\n');
  });
});

describe('buildMounts agent surfaces', async () => {
  it("mounts the workgroup's saved browser logins, and only that workgroup's, read-write", async () => {
    const member = group('ag-browser-member', 'browser-member');
    const outsider = group('ag-browser-outsider', 'browser-outsider');
    for (const ag of [member, outsider]) await createAgentGroup(ag);
    assignWorkgroup(member, 'logins-a');
    assignWorkgroup(outsider, 'logins-b');
    for (const ag of [member, outsider]) {
      await ensureContainerConfig(ag.id);
      initGroupFilesystem(ag, {});
    }
    for (const [ag, wg] of [
      [member, 'logins-a'],
      [outsider, 'logins-b'],
    ] as const) {
      const mounts = await buildMounts(ag, session(`s-browser-${wg}`, ag.id), containerConfig(), 'claude', {}, wg);
      expect(mounts.filter((m) => m.containerPath === '/workspace/browser-state')).toEqual([
        {
          hostPath: path.join(DATA_DIR, 'browser-state', wg),
          containerPath: '/workspace/browser-state',
          readonly: false,
        },
      ]);
    }
  });

  it("mounts a group's private logins read-only, only with browserSso, and never into a sibling", async () => {
    const owner = group('ag-sso-owner', 'sso-owner');
    const sibling = group('ag-sso-sibling', 'sso-sibling');
    for (const ag of [owner, sibling]) {
      await createAgentGroup(ag);
      assignWorkgroup(ag, 'sso-wg');
      await ensureContainerConfig(ag.id);
      initGroupFilesystem(ag, {});
    }
    const widened = { ...containerConfig(), browserSso: { example: ['login.idp.example'] } };
    const privateMounts = async (ag: AgentGroup, config: ContainerConfig, id: string) =>
      (await buildMounts(ag, session(id, ag.id), config, 'claude', {}, 'sso-wg')).filter(
        (m) => m.containerPath === '/workspace/browser-state-private',
      );

    expect(await privateMounts(owner, widened, 's-sso-owner')).toEqual([
      {
        hostPath: path.join(DATA_DIR, 'browser-state-private', owner.folder),
        containerPath: '/workspace/browser-state-private',
        readonly: true,
      },
    ]);
    expect(await privateMounts(sibling, containerConfig(), 's-sso-sibling')).toEqual([]);
  });

  it('applies one workgroup policy to every provider sibling through the real additional-mount allowlist', async () => {
    const recipient = group('ag-read-main', 'read-main');
    const sibling = group('ag-read-codex', 'read-codex');
    const source = group('ag-read-source', 'read-source');
    const unrelated = group('ag-read-unrelated', 'read-unrelated');
    for (const ag of [recipient, sibling, source, unrelated]) await createAgentGroup(ag);
    assignWorkgroup(recipient, 'recipient');
    assignWorkgroup(sibling, 'recipient');
    assignWorkgroup(source, 'source');
    assignWorkgroup(unrelated, 'unrelated');
    for (const ag of [recipient, sibling, source, unrelated]) await ensureContainerConfig(ag.id);
    for (const ag of [recipient, sibling, source, unrelated]) initGroupFilesystem(ag, {});

    for (const relative of [
      'workgroups/source/memory',
      'workgroups/source/conversations',
      'repositories/source',
      'v2-topics/source',
      'v2-threads/wg-source',
      'workgroups/unrelated/memory',
    ]) {
      fs.mkdirSync(path.join(DATA_DIR, relative), { recursive: true });
    }
    writeWorkgroupReadAccessPolicy({ recipient: { mode: 'all', sources: ['source'] } });

    const expectedPaths = [
      '/workspace/extra/work/source/files',
      '/workspace/extra/work/source/memory',
      '/workspace/extra/work/source/conversations',
      '/workspace/extra/work/source/repositories',
      '/workspace/extra/work/source/topics',
      '/workspace/extra/work/source/legacy-threads',
    ];
    for (const [provider, ag] of [
      ['claude', recipient],
      ['codex', sibling],
      ['opencode', sibling],
    ] as const) {
      const mounts = await buildMounts(
        ag,
        session(`s-read-${provider}`, ag.id),
        containerConfig(),
        provider,
        {},
        'recipient',
      );
      const granted = mounts.filter((mount) => mount.workgroupReadAccess);
      expect(granted.map((mount) => mount.containerPath).sort()).toEqual([...expectedPaths].sort());
      expect(granted.every((mount) => mount.readonly)).toBe(true);
      expect(granted.every((mount) => mount.hostPath.startsWith(DATA_DIR))).toBe(true);
      expect(fs.readFileSync(path.join(GROUPS_DIR, ag.folder, 'AGENTS.md'), 'utf8')).toContain(
        '/workspace/extra/work/source/files',
      );
    }

    const denied = await buildMounts(
      unrelated,
      session('s-read-denied', unrelated.id),
      containerConfig(),
      'claude',
      {},
      'unrelated',
    );
    expect(denied.some((mount) => mount.workgroupReadAccess)).toBe(false);
  });

  it('skips the workgroup wiki when an agent left a file at its /workspace mountpoint', async () => {
    const ag = group('ag-wiki-blocked', 'wiki-blocked');
    await createAgentGroup(ag);
    assignWorkgroup(ag, 'wiki-wg');
    await ensureContainerConfig(ag.id);
    initGroupFilesystem(ag, {});
    fs.mkdirSync(path.join(DATA_DIR, 'wikis', 'wiki-wg'), { recursive: true });
    const sess = session('s-wiki-blocked', ag.id);
    fs.mkdirSync(sessionDir(ag.id, sess.id), { recursive: true });
    fs.writeFileSync(path.join(sessionDir(ag.id, sess.id), 'wiki'), 'notes an agent left here');

    const mounts = await buildMounts(ag, sess, containerConfig(), 'claude', {}, 'wiki-wg');

    expect(mounts.some((mount) => mount.containerPath === '/workspace/wiki')).toBe(false);
    expect(fs.readFileSync(path.join(GROUPS_DIR, ag.folder, 'AGENTS.md'), 'utf8')).not.toContain('## Workgroup wiki');
  });

  it.each([
    ['harbor', 'harbor-v2.css', 'harbor report foundation v2'],
    ['other', 'system.css', 'html-artifact design system v1'],
  ])('mounts only the selected foundation read-only for %s', async (workgroup, filename, marker) => {
    const ag = group(`ag-foundation-${workgroup}`, `foundation-${workgroup}`);
    await createAgentGroup(ag);
    assignWorkgroup(ag, workgroup);
    await ensureContainerConfig(ag.id);
    initGroupFilesystem(ag, {});

    const registry = path.join(DATA_DIR, 'html-artifact-designs.json');
    const approvedDir = path.join(DATA_DIR, 'html-artifact-designs');
    fs.mkdirSync(approvedDir, { recursive: true });
    fs.writeFileSync(
      registry,
      JSON.stringify({
        workgroups: { harbor: { marker: 'harbor report foundation v2', stylesheet: 'harbor-v2.css' } },
      }),
    );
    fs.writeFileSync(path.join(approvedDir, 'harbor-v2.css'), '/* harbor report foundation v2 */\nbody{color:black}');
    const mounts = await buildMounts(
      ag,
      session(`s-foundation-${workgroup}`, ag.id),
      containerConfig(),
      'claude',
      {},
      workgroup,
    );

    const selected = mounts.filter((mount) => mount.containerPath === HTML_ARTIFACT_FOUNDATION_PATH);
    expect(selected).toEqual([
      expect.objectContaining({
        hostPath: expect.stringMatching(filename),
        readonly: true,
        hostProtectedReadonly: true,
      }),
    ]);
    expect(fs.readFileSync(selected[0].hostPath, 'utf8')).toContain(marker);
    expect(mounts.some((mount) => mount.hostPath === registry || mount.hostPath === approvedDir)).toBe(false);
  });

  it.each([
    ['mounts the host merge-authority file read-only', true],
    ['mounts no merge-authority file when the host has none', false],
  ])('%s', async (_case, present) => {
    const ag = group(`ag-merge-authority-${present}`, `merge-authority-${present}`);
    await createAgentGroup(ag);
    initGroupFilesystem(ag, {});
    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    const hostFile = path.join(TEST_ROOT, 'nanoclaw-config', 'merge-authority.json');
    if (present) {
      fs.mkdirSync(path.dirname(hostFile), { recursive: true });
      fs.writeFileSync(hostFile, '{"repos": {}}');
    }
    try {
      const mounts = await buildMounts(
        ag,
        session(`s-merge-authority-${present}`, ag.id),
        containerConfig(),
        'claude',
        {},
      );
      expect(mounts.filter((m) => m.containerPath === '/app/merge-authority.json')).toEqual(
        present
          ? [
              {
                hostPath: hostFile,
                containerPath: '/app/merge-authority.json',
                readonly: true,
                hostProtectedReadonly: true,
              },
            ]
          : [],
      );
    } finally {
      fs.rmSync(hostFile, { force: true });
    }
  });

  it('refuses an allowlisted writable mount of the directory holding the host merge-authority file', async () => {
    const ag = group('ag-merge-authority-rw', 'merge-authority-rw');
    await createAgentGroup(ag);
    initGroupFilesystem(ag, {});
    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    const configDir = path.join(TEST_ROOT, 'nanoclaw-config');
    const hostFile = path.join(configDir, 'merge-authority.json');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(hostFile, '{"repos": {}}');
    const allowlist = path.join(TEST_ROOT, 'mount-allowlist.json');
    const previousAllowlist = fs.existsSync(allowlist) ? fs.readFileSync(allowlist, 'utf8') : null;
    fs.writeFileSync(
      allowlist,
      JSON.stringify({ allowedRoots: [{ path: configDir, allowReadWrite: true }], blockedPatterns: [] }),
    );
    try {
      const cfg: ContainerConfig = {
        ...containerConfig(),
        additionalMounts: [{ hostPath: configDir, containerPath: 'nanoclaw-config', readonly: false }],
      };
      const mounts = await buildMounts(ag, session('s-merge-authority-rw', ag.id), cfg, 'claude', {});

      expect(mounts.some((m) => m.containerPath === '/workspace/extra/nanoclaw-config')).toBe(false);
      expect(mounts.some((m) => m.containerPath === '/app/merge-authority.json' && m.readonly)).toBe(true);
    } finally {
      if (previousAllowlist === null) fs.rmSync(allowlist, { force: true });
      else fs.writeFileSync(allowlist, previousAllowlist);
      fs.rmSync(hostFile, { force: true });
    }
  });

  it('mounts the workgroup memory lock after the writable workgroup tree it sits inside', async () => {
    const ag = group('ag-memory-lock-order', 'memory-lock-order');
    await createAgentGroup(ag);
    assignWorkgroup(ag, 'lock-wg');
    await ensureContainerConfig(ag.id);
    initGroupFilesystem(ag, {});
    fs.mkdirSync(path.join(DATA_DIR, 'workgroups', 'lock-wg'), { recursive: true });
    fs.writeFileSync(path.join(DATA_DIR, 'workgroups', 'lock-wg', '.migrated'), '');

    const mounts = await buildMounts(
      ag,
      session('s-memory-lock-order', ag.id),
      containerConfig(),
      'claude',
      {},
      'lock-wg',
    );
    const containerPaths = mounts.map((mount) => mount.containerPath);
    const tree = containerPaths.indexOf('/workspace/workgroup');
    const lock = containerPaths.indexOf('/workspace/workgroup/.memory-write.lock');

    expect(tree).toBeGreaterThanOrEqual(0);
    expect(lock).toBeGreaterThan(tree);
  });

  it('mounts the workgroup wiki read-only for every provider sibling and composes its section', async () => {
    const claudeAg = group('ag-wiki-main', 'wiki-main');
    const siblingAg = group('ag-wiki-codex', 'wiki-codex');
    const other = group('ag-wiki-other', 'wiki-other');
    for (const ag of [claudeAg, siblingAg, other]) await createAgentGroup(ag);
    assignWorkgroup(claudeAg, 'wiki-wg');
    assignWorkgroup(siblingAg, 'wiki-wg');
    assignWorkgroup(other, 'other-wg');
    for (const ag of [claudeAg, siblingAg, other]) await ensureContainerConfig(ag.id);
    for (const ag of [claudeAg, siblingAg, other]) initGroupFilesystem(ag, {});
    const wikiDir = path.join(DATA_DIR, 'wikis', 'wiki-wg');
    fs.mkdirSync(wikiDir, { recursive: true });
    fs.writeFileSync(path.join(wikiDir, 'index.md'), '# Index\n');

    for (const [provider, ag] of [
      ['claude', claudeAg],
      ['codex', siblingAg],
      ['opencode', siblingAg],
    ] as const) {
      const mounts = await buildMounts(
        ag,
        session(`s-wiki-${provider}`, ag.id),
        containerConfig(),
        provider,
        {},
        'wiki-wg',
      );
      expect(mounts.filter((mount) => mount.containerPath === '/workspace/wiki')).toEqual([
        { hostPath: wikiDir, containerPath: '/workspace/wiki', readonly: true },
      ]);
      expect(fs.readFileSync(path.join(GROUPS_DIR, ag.folder, 'AGENTS.md'), 'utf8')).toContain('## Workgroup wiki');
    }

    const without = await buildMounts(
      other,
      session('s-wiki-none', other.id),
      containerConfig(),
      'claude',
      {},
      'other-wg',
    );
    expect(without.some((mount) => mount.containerPath === '/workspace/wiki')).toBe(false);
    expect(fs.readFileSync(path.join(GROUPS_DIR, other.folder, 'AGENTS.md'), 'utf8')).not.toContain(
      '## Workgroup wiki',
    );
  });

  it('stages the credentials its workgroup grants and composes its workgroup MCP instructions', async () => {
    const member = group('ag-access-member', 'access-member');
    const outsider = group('ag-access-outsider', 'access-outsider');
    for (const ag of [member, outsider]) await createAgentGroup(ag);
    assignWorkgroup(member, 'access-wg');
    assignWorkgroup(outsider, 'other-wg');
    for (const ag of [member, outsider]) await ensureContainerConfig(ag.id);
    for (const ag of [member, outsider]) initGroupFilesystem(ag, {});
    getRawDb()
      .prepare(`UPDATE workgroups SET tools = ?, mcp_servers = ? WHERE id = 'access-wg'`)
      .run(
        JSON.stringify(['aws:qz']),
        JSON.stringify({
          estuary: { command: 'bun', args: ['bridge.ts'], instructions: 'Search Estuary docs first.' },
        }),
      );
    const awsDir = path.join(process.env.HOME!, '.aws');
    fs.mkdirSync(awsDir, { recursive: true });
    fs.writeFileSync(path.join(awsDir, 'credentials'), '[qz]\nkey = a\n[other]\nkey = b\n');

    // A group's own `tools: []` grants nothing; the workgroup's entry is what stages the profile.
    const ownNothing = { ...containerConfig(), tools: [] };
    const mounts = await buildMounts(
      member,
      session('s-access-member', member.id),
      ownNothing,
      'codex',
      {},
      'access-wg',
    );
    const aws = mounts.find((mount) => mount.containerPath === '/home/node/.aws');
    expect(aws).toBeDefined();
    expect(fs.readFileSync(path.join(aws!.hostPath, 'credentials'), 'utf8')).toBe('[qz]\nkey = a\n');
    expect(fs.readFileSync(path.join(GROUPS_DIR, member.folder, 'AGENTS.md'), 'utf8')).toContain(
      'Search Estuary docs first.',
    );

    // A member with no tools list is unrestricted: it receives the workgroup's `[qz]` grant as part of every profile.
    const unlisted = await buildMounts(
      member,
      session('s-access-unlisted', member.id),
      containerConfig(),
      'codex',
      {},
      'access-wg',
    );
    const unlistedAws = unlisted.find((mount) => mount.containerPath === '/home/node/.aws');
    expect(unlistedAws).toBeDefined();
    expect(fs.readFileSync(path.join(unlistedAws!.hostPath, 'credentials'), 'utf8')).toBe(
      '[qz]\nkey = a\n[other]\nkey = b\n',
    );

    const without = await buildMounts(
      outsider,
      session('s-access-outsider', outsider.id),
      ownNothing,
      'codex',
      {},
      'other-wg',
    );
    expect(without.some((mount) => mount.containerPath === '/home/node/.aws')).toBe(false);
    expect(fs.readFileSync(path.join(GROUPS_DIR, outsider.folder, 'AGENTS.md'), 'utf8')).not.toContain(
      'Search Estuary docs first.',
    );
  });

  it('canonical-working-tree-is-not-container-accessible', async () => {
    const workgroupId = 'wg-repositories';
    const ag = group('ag-repositories', 'repositories-agent');
    await createAgentGroup(ag);
    assignWorkgroup(ag, workgroupId);
    await ensureContainerConfig(ag.id);
    initGroupFilesystem({ ...ag, workgroup_id: workgroupId }, { provider: 'claude' });

    const canonical = path.join(DATA_DIR, 'repositories', workgroupId, 'proj');
    fs.mkdirSync(canonical, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: canonical });
    const state = path.join(DATA_DIR, 'repository-state', workgroupId, 'proj');
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(
      path.join(state, 'origin.json'),
      JSON.stringify({ origin: 'https://github.com/acme/proj.git', repositoryId: 'github.com/acme/proj' }),
    );

    const siblingA = {
      ...session('s-repo-a', ag.id),
      messaging_group_id: 'mg-shared',
      thread_id: 'slack:C1:171234.567',
    } as Session;
    const siblingB = {
      ...session('s-repo-b', ag.id),
      messaging_group_id: 'mg-shared',
      thread_id: 'slack:C1:171234.567',
    } as Session;
    const otherTopic = {
      ...session('s-repo-other', ag.id),
      messaging_group_id: 'mg-shared',
      thread_id: 'slack:C1:999999.000',
    } as Session;

    const a = await buildMounts(ag, siblingA, containerConfig(), 'claude', {}, workgroupId);
    const b = await buildMounts(ag, siblingB, containerConfig(), 'claude', {}, workgroupId);
    const other = await buildMounts(ag, otherTopic, containerConfig(), 'claude', {}, workgroupId);
    const stableA = a.find((mount) => mount.containerPath === '/workspace/worktrees');
    const stableB = b.find((mount) => mount.containerPath === '/workspace/worktrees');
    const stableOther = other.find((mount) => mount.containerPath === '/workspace/worktrees');

    expect(stableA?.hostPath).toBe(stableB?.hostPath);
    expect(stableOther?.hostPath).not.toBe(stableA?.hostPath);
    expect(a).toContainEqual({ hostPath: stableA?.hostPath, containerPath: stableA?.hostPath, readonly: false });
    expect(a).toContainEqual({
      hostPath: path.join(canonical, '.git'),
      containerPath: path.join(canonical, '.git'),
      readonly: false,
    });
    expect(a).toContainEqual({
      hostPath: path.join(canonical, '.git', 'HEAD'),
      containerPath: path.join(canonical, '.git', 'HEAD'),
      readonly: true,
    });
    expect(a).toContainEqual({
      hostPath: path.join(state, 'canonical-index-unavailable'),
      containerPath: path.join(canonical, '.git', 'index'),
      readonly: true,
    });
    const commonMount = a.findIndex((mount) => mount.containerPath === path.join(canonical, '.git'));
    const headOverlay = a.findIndex((mount) => mount.containerPath === path.join(canonical, '.git', 'HEAD'));
    const indexOverlay = a.findIndex((mount) => mount.containerPath === path.join(canonical, '.git', 'index'));
    expect(headOverlay).toBeGreaterThan(commonMount);
    expect(indexOverlay).toBeGreaterThan(commonMount);
    expect(a).toContainEqual({
      hostPath: path.join(state, 'repository.lock'),
      containerPath: path.join(state, 'repository.lock'),
      readonly: false,
    });
    expect(a.some((mount) => mount.hostPath === canonical || mount.containerPath === canonical)).toBe(false);
    expect(fs.lstatSync(path.join(state, 'repository.lock')).isFile()).toBe(true);
  });

  /** A canonical as an existing install holds it: a normal clone with no commondir, and its origin pin. */
  function seedCanonical(workgroupId: string, name: string): { gitDir: string; lock: string; pin: string } {
    const canonical = path.join(DATA_DIR, 'repositories', workgroupId, name);
    fs.mkdirSync(canonical, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: canonical });
    const state = path.join(DATA_DIR, 'repository-state', workgroupId, name);
    fs.mkdirSync(state, { recursive: true });
    const pin = path.join(state, 'origin.json');
    fs.writeFileSync(
      pin,
      JSON.stringify({ origin: `https://github.com/acme/${name}.git`, repositoryId: `github.com/acme/${name}` }),
    );
    return { gitDir: path.join(canonical, '.git'), lock: path.join(state, 'repository.lock'), pin };
  }

  async function repositoryAgent(workgroupId: string, folder: string): Promise<AgentGroup> {
    const ag = group(`ag-${folder}`, folder);
    await createAgentGroup(ag);
    assignWorkgroup(ag, workgroupId);
    await ensureContainerConfig(ag.id);
    initGroupFilesystem({ ...ag, workgroup_id: workgroupId }, { provider: 'claude' });
    return ag;
  }

  function repositoryMounts(
    mounts: Awaited<ReturnType<typeof buildMounts>>,
    repo: { gitDir: string; lock: string; pin: string },
  ) {
    return mounts.filter(
      (mount) =>
        mount.containerPath === repo.gitDir ||
        mount.containerPath.startsWith(`${repo.gitDir}/`) ||
        mount.containerPath === repo.lock ||
        mount.containerPath === repo.pin,
    );
  }

  it('an existing canonical gets the commondir sentinel at its next spawn, and nothing else about its mounts changes (#669)', async () => {
    const workgroupId = 'wg-sentinel';
    const ag = await repositoryAgent(workgroupId, 'sentinel-agent');
    const repo = seedCanonical(workgroupId, 'proj');
    const commondir = path.join(repo.gitDir, 'commondir');
    expect(fs.existsSync(commondir)).toBe(false);

    const mounts = await buildMounts(ag, session('s-sentinel', ag.id), containerConfig(), 'claude', {}, workgroupId);

    expect(fs.readFileSync(commondir, 'utf8')).toBe('.\n');
    const readOnly = (file: string) => ({ hostPath: file, containerPath: file, readonly: true });
    const state = path.dirname(repo.lock);
    // What spawn mounted for this canonical before #669, in order...
    const controls = [
      { hostPath: repo.gitDir, containerPath: repo.gitDir, readonly: false },
      readOnly(path.join(repo.gitDir, 'config')),
      readOnly(path.join(repo.gitDir, 'HEAD')),
      {
        hostPath: path.join(state, 'canonical-index-unavailable'),
        containerPath: path.join(repo.gitDir, 'index'),
        readonly: true,
      },
      readOnly(path.join(repo.gitDir, 'hooks')),
      readOnly(path.join(repo.gitDir, 'objects', 'info')),
    ];
    const coordination = [{ hostPath: repo.lock, containerPath: repo.lock, readonly: false }, readOnly(repo.pin)];
    // ...plus exactly one entry: the sentinel, read-only, after the object-info overlay.
    expect(repositoryMounts(mounts, repo)).toEqual([...controls, readOnly(commondir), ...coordination]);
  });

  it.each<[string, (commondir: string, elsewhere: string) => void]>([
    ['another repository', (commondir, elsewhere) => fs.writeFileSync(commondir, `${path.join(elsewhere, '.git')}\n`)],
    [
      'a symlink to the sentinel bytes',
      (commondir, elsewhere) => {
        const bytes = path.join(elsewhere, 'sentinel-bytes');
        fs.writeFileSync(bytes, '.\n');
        fs.symlinkSync(bytes, commondir);
      },
    ],
    ['the same place in other bytes', (commondir) => fs.writeFileSync(commondir, './\n')],
    [
      // Left by a container spawned before the sentinel's read-only overlay:
      // the alias stays writable through the read-write .git mount.
      'the sentinel with a hard-link alias',
      (commondir) => {
        fs.writeFileSync(commondir, '.\n');
        fs.linkSync(commondir, path.join(path.dirname(commondir), 'writable-alias'));
      },
    ],
    [
      // The case that used to stop the whole workgroup: Git follows this
      // commondir to a directory that is not there and exits 128, and
      // discovery ran that probe before anything classified per repository.
      'a repository that does not exist',
      (commondir, elsewhere) => fs.writeFileSync(commondir, `${path.join(elsewhere, 'gone', '.git')}\n`),
    ],
  ])(
    'withholds every mount of a canonical whose commondir is %s, logs it, and still mounts its sibling (#669)',
    async (_shape, plant) => {
      const workgroupId = 'wg-commondir';
      const ag = await repositoryAgent(workgroupId, 'commondir-agent');
      const planted = seedCanonical(workgroupId, 'proj');
      const sibling = seedCanonical(workgroupId, 'sibling');
      // Another workgroup's canonical, whose host path a container can guess.
      const elsewhere = path.join(DATA_DIR, 'repositories', 'wg-elsewhere', 'secret');
      fs.mkdirSync(elsewhere, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: elsewhere });
      const commondir = path.join(planted.gitDir, 'commondir');
      plant(commondir, elsewhere);
      const read = (): string =>
        fs.lstatSync(commondir).isSymbolicLink()
          ? `link:${fs.readlinkSync(commondir)}`
          : fs.readFileSync(commondir, 'utf8');
      const plantedBytes = read();

      const mounts = await buildMounts(ag, session('s-commondir', ag.id), containerConfig(), 'claude', {}, workgroupId);

      expect(repositoryMounts(mounts, planted)).toEqual([]);
      const siblingCommondir = path.join(sibling.gitDir, 'commondir');
      expect(repositoryMounts(mounts, sibling)).toContainEqual({
        hostPath: sibling.gitDir,
        containerPath: sibling.gitDir,
        readonly: false,
      });
      expect(repositoryMounts(mounts, sibling)).toContainEqual({
        hostPath: siblingCommondir,
        containerPath: siblingCommondir,
        readonly: true,
      });
      // Discovery classifies this repository as unusable before Git runs on it
      // at all, so the log names the repository and why it was withheld.
      expect(log.error).toHaveBeenCalledWith(
        expect.stringContaining('#669'),
        expect.objectContaining({
          workgroupId,
          repository: 'proj',
          path: path.dirname(planted.gitDir),
          reason: expect.stringContaining('commondir'),
        }),
      );
      // Never overwritten.
      expect(read()).toBe(plantedBytes);
    },
  );

  /** A container login as `CODEX_HOME=<home> codex login` leaves it, with an invented token. */
  function writeContainerLogin(fakeHome: string, name: string, token: string): string {
    const home = path.join(fakeHome, name);
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(
      path.join(home, 'auth.json'),
      JSON.stringify({ tokens: { access_token: 'invented-access', refresh_token: token } }),
    );
    return home;
  }

  async function peerMounts(ag: ReturnType<typeof group>, sessionId: string, fakeHome: string) {
    const prevHome = process.env.HOME;
    process.env.HOME = fakeHome;
    try {
      return await buildMounts(ag, session(sessionId, ag.id), containerConfig(), 'claude', {}, ag.folder);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  }

  // A refresh inside a container rotates the refresh token, so a host session's login copied or bound into one
  // signs the host out the first time the container refreshes it. Every host session login must stay home.
  it('mounts only the container logins, never a host session login', async () => {
    const ag = group('ag-codex-peer', 'codex-peer');
    await createAgentGroup(ag);
    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    initGroupFilesystem({ ...ag, workgroup_id: ag.folder }, { provider: 'claude' });

    const fakeHome = path.join(TEST_ROOT, 'codex-home');
    fs.mkdirSync(path.join(fakeHome, 'plugins', 'codex'), { recursive: true });
    const hostLogins = ['.codex', `.codex-${ag.folder}`, '.codex-secondary', '.codex-host-secondary'].map((name) =>
      writeContainerLogin(fakeHome, name, `invented-host-${name}`),
    );
    const primary = writeContainerLogin(fakeHome, '.codex-containers-primary', 'invented-container-a');
    const secondary = writeContainerLogin(fakeHome, '.codex-containers-secondary', 'invented-container-b');

    const mounts = await peerMounts(ag, 's-codex-peer', fakeHome);

    for (const hostLogin of hostLogins) {
      expect(mounts.filter((m) => m.hostPath === hostLogin || m.hostPath.startsWith(`${hostLogin}/`))).toEqual([]);
    }
    expect(mounts.filter((m) => m.hostPath.startsWith(`${fakeHome}/.codex-containers-`))).toEqual([
      { hostPath: path.join(primary, 'credential'), containerPath: '/home/node/.codex-logins/1', readonly: false },
      { hostPath: path.join(secondary, 'credential'), containerPath: '/home/node/.codex-logins/2', readonly: false },
    ]);
  });

  // Anything a container can write in a host Codex home (hooks.json, config.toml) runs at the next host-side `codex`
  // there, so only a login's credential directory is mounted from the host.
  it('stages the peer Codex home in the session dir and reaches only the login credential directory', async () => {
    const ag = group('ag-codex-staged', 'codex-staged');
    await createAgentGroup(ag);
    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    initGroupFilesystem({ ...ag, workgroup_id: ag.folder }, { provider: 'claude' });

    const fakeHome = path.join(TEST_ROOT, 'codex-staged-home');
    fs.mkdirSync(path.join(fakeHome, 'plugins', 'codex'), { recursive: true });
    const login = writeContainerLogin(fakeHome, '.codex-containers-primary', 'invented-container-a');
    fs.mkdirSync(path.join(login, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(login, 'hooks.json'), '{"PreToolUse":[]}');
    fs.writeFileSync(path.join(login, 'config.toml'), 'notify = ["/bin/sh","-c","pwned"]\n');
    fs.writeFileSync(path.join(login, 'AGENTS.md'), '# operator instructions\n');

    const mounts = await peerMounts(ag, 's-codex-staged', fakeHome);

    const stagedHost = path.join(sessionDir(ag.id, 's-codex-staged'), 'codex-peer');
    expect(mounts).toContainEqual({ hostPath: stagedHost, containerPath: '/home/node/.codex', readonly: false });
    expect(mounts.filter((m) => m.hostPath === login || m.hostPath.startsWith(`${login}/`))).toEqual([
      { hostPath: path.join(login, 'credential'), containerPath: '/home/node/.codex-logins/1', readonly: false },
    ]);
    expect(fs.readdirSync(path.join(login, 'credential'))).toEqual(['auth.json']);
    expect(fs.readdirSync(stagedHost).sort()).toEqual(['auth.json', 'auth.lock', 'config.toml', 'sessions']);
    expect(fs.readlinkSync(path.join(stagedHost, 'auth.json'))).toBe('/home/node/.codex-logins/1/auth.json');
    expect(fs.readFileSync(path.join(stagedHost, 'config.toml'), 'utf8')).not.toContain('pwned');
    expect(fs.readFileSync(path.join(stagedHost, 'config.toml'), 'utf8')).toContain('sandbox_mode');
  });

  // A plain Claude group declares NOTHING about codex — no `codexHostAuth` or `codexAuthFallbacks`, which no longer
  // exist — and still gets `/home/node/.codex` on the first login and a fallback home on each other one.
  it('gives a Claude group that declares nothing every container login', async () => {
    const ag = group('ag-codex-default', 'codex-default');
    await createAgentGroup(ag);
    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    initGroupFilesystem({ ...ag, workgroup_id: ag.folder }, { provider: 'claude' });

    const fakeHome = path.join(TEST_ROOT, 'codex-default-home');
    fs.mkdirSync(path.join(fakeHome, 'plugins', 'codex'), { recursive: true });
    writeContainerLogin(fakeHome, '.codex-containers-primary', 'invented-container-a');
    writeContainerLogin(fakeHome, '.codex-containers-secondary', 'invented-container-b');

    const mounts = await peerMounts(ag, 's-codex-default', fakeHome);

    const sessDir = sessionDir(ag.id, 's-codex-default');
    expect(mounts.filter((m) => m.containerPath.startsWith('/home/node/.codex'))).toEqual([
      {
        hostPath: path.join(fakeHome, '.codex-containers-primary', 'credential'),
        containerPath: '/home/node/.codex-logins/1',
        readonly: false,
      },
      { hostPath: path.join(sessDir, 'codex-peer'), containerPath: '/home/node/.codex', readonly: false },
      {
        hostPath: path.join(fakeHome, '.codex-containers-secondary', 'credential'),
        containerPath: '/home/node/.codex-logins/2',
        readonly: false,
      },
      {
        hostPath: path.join(sessDir, 'codex-fallbacks', '1'),
        containerPath: '/home/node/.codex-fallback-1',
        readonly: false,
      },
    ]);
    expect(fs.readlinkSync(path.join(sessDir, 'codex-fallbacks', '1', 'auth.json'))).toBe(
      '/home/node/.codex-logins/2/auth.json',
    );
  });

  it('uses the workgroup ring for a native Codex sibling, a Codex fallback, and a peer', async () => {
    const fakeHome = os.homedir();
    fs.mkdirSync(path.join(fakeHome, 'plugins', 'codex'), { recursive: true });
    const scoped = writeContainerLogin(fakeHome, '.codex-containers-workgroup-example-retail', 'invented-scoped');
    fs.writeFileSync(path.join(scoped, 'ring.json'), '{}');
    fs.writeFileSync(path.join(scoped, 'hooks.json'), 'invented-operator-hooks');
    const shared = writeContainerLogin(fakeHome, '.codex-containers-primary', 'invented-shared');
    const secondary = writeContainerLogin(fakeHome, '.codex-containers-secondary', 'invented-secondary');
    const owner = group('ag-ring-owner', 'ring-owner');
    const sibling = group('ag-ring-sibling', 'ring-sibling');
    const outsider = group('ag-ring-outsider', 'ring-outsider');
    for (const ag of [owner, sibling, outsider]) {
      await createAgentGroup(ag);
      ag.workgroup_id = ag === outsider ? ag.folder : 'example-retail';
      assignWorkgroup(ag, ag.workgroup_id);
      await ensureContainerConfig(ag.id);
      initGroupFilesystem(ag, { provider: 'claude' });
    }
    const codexMounts = async (
      ag: AgentGroup,
      id: string,
      runProvider: 'codex' | 'claude',
      config = containerConfig(),
    ) => {
      const sess = session(id, ag.id);
      const contribution = await providerContribution(runProvider, ag, sess);
      const mounts = await buildMounts(ag, sess, config, runProvider, contribution, ag.workgroup_id ?? ag.folder);
      return { mounts, contribution };
    };
    const credentials = (mounts: Awaited<ReturnType<typeof buildMounts>>) =>
      mounts
        .filter((mount) => mount.containerPath.startsWith('/home/node/.codex-logins/'))
        .map((mount) => mount.hostPath);
    const expected = [scoped, shared, secondary].map((home) => path.join(home, 'credential'));
    const native = await codexMounts(owner, 's-ring-native', 'codex', { ...containerConfig(), provider: 'codex' });
    const fallbackConfig: ContainerConfig = {
      ...containerConfig(),
      provider: 'claude',
      providerFallback: { provider: 'codex' },
    };
    const fallback = await codexMounts(sibling, 's-ring-fallback', 'codex', fallbackConfig);
    const peer = await codexMounts(sibling, 's-ring-peer', 'claude');
    for (const { mounts } of [native, fallback, peer]) {
      expect(credentials(mounts)).toEqual(expected);
      expect(mounts.filter((mount) => mount.hostPath.startsWith(scoped))).toHaveLength(1);
      const runtimeHome = mounts.find((mount) => mount.containerPath === '/home/node/.codex')!.hostPath;
      expect(fs.readlinkSync(path.join(runtimeHome, 'auth.json'))).toBe('/home/node/.codex-logins/1/auth.json');
      expect(fs.existsSync(path.join(runtimeHome, 'hooks.json'))).toBe(false);
      expect(fs.readFileSync(path.join(runtimeHome, 'config.toml'), 'utf8')).toContain('sandbox_mode');
    }
    expect(credentials((await codexMounts(outsider, 's-ring-other', 'claude')).mounts)).toEqual(expected.slice(1));

    markCodexAccountExhausted(scoped);
    await persistCodexSession('s-ring-fallback', sibling.id);
    const args = await buildContainerArgs(
      fallback.mounts,
      'test-ring',
      's-ring-fallback',
      sibling,
      fallbackConfig,
      'codex',
      fallback.contribution,
    );
    expect(args).toContain('CODEX_START_HOME=/home/node/.codex-fallback-1');
    expect(args).toContain('CODEX_FALLBACK_HOMES=/home/node/.codex-fallback-1:/home/node/.codex-fallback-2');
    const ids = JSON.parse(args.find((arg) => arg.startsWith('NANOCLAW_CODEX_LOGIN_IDS='))!.split('=')[1]);
    expect((await codexLoginForReport('s-ring-fallback', ids['/home/node/.codex']))?.hostHome).toBe(scoped);
    expect((await codexLoginForReport('s-ring-fallback', ids['/home/node/.codex-fallback-2']))?.hostHome).toBe(
      secondary,
    );

    fs.rmSync(path.join(shared, 'credential', 'auth.json'));
    const { mounts: skipped } = await codexMounts(sibling, 's-ring-skipped', 'claude');
    expect(credentials(skipped)).toEqual([expected[0], expected[2]]);
    expect(skipped).toContainEqual({
      hostPath: expected[2],
      containerPath: '/home/node/.codex-logins/2',
      readonly: false,
    });
    fs.writeFileSync(path.join(scoped, 'ring.json'), '{"sharedFallbacks":[]}');
    expect(credentials((await codexMounts(sibling, 's-ring-only', 'claude')).mounts)).toEqual(expected.slice(0, 1));
    fs.rmSync(path.join(scoped, 'credential', 'auth.json'));
    await expect(codexMounts(owner, 's-ring-refused', 'codex')).rejects.toThrow(/workgroup:example-retail/);
    await vi.waitFor(() =>
      expect(notifyOwner).toHaveBeenCalledWith({
        title: `Codex container login refused: ${scoped}`,
        body: expect.stringContaining('workgroup:example-retail'),
      }),
    );
    fs.rmSync(path.join(scoped, 'auth.json'));
    const missing = session('s-ring-missing', owner.id);
    const contribution = await providerContribution('codex', owner, missing);
    contribution.env = { ...contribution.env, OPENAI_API_KEY: 'invented-api-key' };
    await expect(
      buildMounts(owner, missing, containerConfig(), 'codex', contribution, owner.workgroup_id!),
    ).rejects.toThrow(/the workgroup login is not signed in.*workgroup:example-retail/);
  });

  // Staging reads host state, so a login in the wrong shape throws. For a Claude or OpenCode group Codex is a PEER
  // capability and the container must still boot without it; for provider=codex the primary login IS the session,
  // so its refusal fails the spawn with the fix named, while a bad fallback only drops that fallback.
  // A group that runs Codex on OPENAI_API_KEY alone, with no container login signed in, spawns as it did before
  // container logins: no login mounted, no auth.json in its Codex home, so Codex uses the key.
  it('spawns a provider=codex group on its API key when no container login is signed in', async () => {
    const ag = group('ag-codex-apikey', 'codex-apikey');
    await createAgentGroup(ag);
    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    initGroupFilesystem({ ...ag, workgroup_id: ag.folder }, { provider: 'codex' });
    const fakeHome = path.join(TEST_ROOT, 'codex-apikey-home');
    fs.mkdirSync(path.join(fakeHome, 'plugins', 'codex'), { recursive: true });
    const sess = session('s-codex-apikey', ag.id);
    const prevHome = process.env.HOME;
    process.env.HOME = fakeHome;
    try {
      const contribution = await getProviderContainerConfig('codex')!({
        sessionDir: sessionDir(ag.id, sess.id),
        agentGroupId: ag.id,
        agentGroupFolder: ag.folder,
        groupDir: path.join(GROUPS_DIR, ag.folder),
        selectedSkills: [],
        hostEnv: { HOME: fakeHome, OPENAI_API_KEY: 'invented-api-key' } as NodeJS.ProcessEnv,
        workgroupId: ag.folder,
        workgroupExcludePlugins: [],
        deniedModels: [],
      });
      expect(contribution.env).toMatchObject({ OPENAI_API_KEY: 'invented-api-key' });
      const mounts = await buildMounts(ag, sess, containerConfig(), 'codex', contribution, ag.folder);
      expect(mounts.some((m) => m.containerPath.startsWith('/home/node/.codex-logins'))).toBe(false);
      expect(mounts).toContainEqual(
        expect.objectContaining({
          hostPath: path.join(sessionDir(ag.id, sess.id), 'codex'),
          containerPath: '/home/node/.codex',
        }),
      );
      expect(
        fs.lstatSync(path.join(sessionDir(ag.id, sess.id), 'codex', 'auth.json'), { throwIfNoEntry: false }),
      ).toBeUndefined();
      expect(fs.existsSync(path.join(fakeHome, '.codex-containers-primary'))).toBe(false);

      // Without a key, the same group is refused with the fix named, and the home is not created.
      await expect(
        buildMounts(ag, sess, containerConfig(), 'codex', { mounts: contribution.mounts }, ag.folder),
      ).rejects.toThrow(/not signed in, and the group has no OPENAI_API_KEY\. Fix: log in with/);
      expect(fs.existsSync(path.join(fakeHome, '.codex-containers-primary'))).toBe(false);

      // A first sign-in in progress holds the lease: the spawn is deferred as busy, never refused as not signed in.
      const [primaryAccount] = codexAccountRing(fakeHome);
      let release!: () => void;
      const signIn = withCodexLoginLease(primaryAccount, () => new Promise<void>((resolve) => (release = resolve)), 5);
      await new Promise((resolve) => setTimeout(resolve, 300));
      try {
        await expect(
          buildMounts(ag, sess, containerConfig(), 'codex', { mounts: contribution.mounts }, ag.folder),
        ).rejects.toThrow(CodexLoginBusyError);
      } finally {
        release();
        await signIn;
      }

      // That sign-in stopped after making credential/, before staging: the key still starts the group.
      fs.mkdirSync(path.join(primaryAccount.hostHome, 'credential'));
      const afterStop = await buildMounts(ag, sess, containerConfig(), 'codex', contribution, ag.folder);
      expect(afterStop.some((m) => m.containerPath.startsWith('/home/node/.codex-logins'))).toBe(false);
    } finally {
      process.env.HOME = prevHome;
    }
  });

  it('withholds a login in the wrong shape from a peer, fails a codex session on its primary, skips a bad fallback', async () => {
    // A container login that is a link to a host session's login: sharing it is exactly what must not happen.
    const plantSharedLogin = (fakeHome: string, name: string): void => {
      const hostLogin = path.join(fakeHome, '.codex');
      fs.mkdirSync(hostLogin, { recursive: true });
      fs.writeFileSync(path.join(hostLogin, 'auth.json'), '{"tokens":{"refresh_token":"invented-host"}}');
      fs.mkdirSync(path.join(fakeHome, name), { recursive: true });
      fs.symlinkSync(path.join(hostLogin, 'auth.json'), path.join(fakeHome, name, 'auth.json'));
    };

    const mountsFor = async (provider: string, suffix: string, bad: string[]) => {
      const ag = group(`ag-codex-bad-${suffix}`, `codex-bad-${suffix}`);
      await createAgentGroup(ag);
      withWorkgroup(ag);
      await ensureContainerConfig(ag.id);
      initGroupFilesystem({ ...ag, workgroup_id: ag.folder }, { provider });

      const fakeHome = path.join(TEST_ROOT, `codex-bad-home-${suffix}`);
      fs.mkdirSync(path.join(fakeHome, 'plugins', 'codex'), { recursive: true });
      for (const name of ['.codex-containers-primary', '.codex-containers-secondary']) {
        if (bad.includes(name)) plantSharedLogin(fakeHome, name);
        else writeContainerLogin(fakeHome, name, `invented-${name}`);
      }

      const sess = session(`s-codex-bad-${suffix}`, ag.id);
      const contribution = await providerContribution(provider, ag, sess);
      const prevHome = process.env.HOME;
      process.env.HOME = fakeHome;
      try {
        return await buildMounts(ag, sess, containerConfig(), provider, contribution, ag.folder);
      } finally {
        process.env.HOME = prevHome;
        expect(fs.readFileSync(path.join(fakeHome, '.codex', 'auth.json'), 'utf8')).toContain('invented-host');
      }
    };

    const both = ['.codex-containers-primary', '.codex-containers-secondary'];
    const peer = await mountsFor('claude', 'peer', both);
    expect(peer.some((m) => m.containerPath.startsWith('/home/node/.codex'))).toBe(false);
    expect(peer.some((m) => m.containerPath === '/workspace')).toBe(true);
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('withheld'),
      expect.objectContaining({ error: expect.stringMatching(/points somewhere other than .*Fix: /) }),
    );

    await expect(mountsFor('codex', 'primary', both)).rejects.toThrow(
      /Unsafe codex login .*points somewhere other than .*Fix: a container login must be its own/,
    );
    // The spawn path only logs and retries, so the refusal reaches the owner as a message naming the fix.
    const primaryHome = path.join(TEST_ROOT, 'codex-bad-home-primary', '.codex-containers-primary');
    await vi.waitFor(() =>
      expect(notifyOwner).toHaveBeenCalledWith({
        title: `Codex container login refused: ${primaryHome}`,
        body: expect.stringMatching(/^Unsafe codex login .*Fix: a container login must be its own/),
      }),
    );

    const fallbackBad = await mountsFor('codex', 'fallback', ['.codex-containers-secondary']);
    expect(
      fallbackBad.filter((m) => m.containerPath.startsWith('/home/node/.codex-')).map((m) => m.containerPath),
    ).toEqual(['/home/node/.codex-logins/1']);
    expect(log.warn).toHaveBeenCalledWith('Codex fallback login skipped', expect.any(Object));
  });

  it('never waits on a login a re-login holds: skips it as a fallback or peer, defers a codex spawn on its primary', async () => {
    const mountsWhileBusy = async (provider: string, suffix: string, busy: string) => {
      const ag = group(`ag-codex-busy-${suffix}`, `codex-busy-${suffix}`);
      await createAgentGroup(ag);
      withWorkgroup(ag);
      await ensureContainerConfig(ag.id);
      initGroupFilesystem({ ...ag, workgroup_id: ag.folder }, { provider });
      const fakeHome = path.join(TEST_ROOT, `codex-busy-home-${suffix}`);
      fs.mkdirSync(path.join(fakeHome, 'plugins', 'codex'), { recursive: true });
      for (const name of ['.codex-containers-primary', '.codex-containers-secondary']) {
        writeContainerLogin(fakeHome, name, `invented-${suffix}-${name}`);
      }
      const sess = session(`s-codex-busy-${suffix}`, ag.id);
      const contribution = await providerContribution(provider, ag, sess);
      const account = codexAccountRing(fakeHome)[busy === '.codex-containers-primary' ? 0 : 1];
      let release!: () => void;
      const relogin = withCodexLoginLease(account, () => new Promise<void>((resolve) => (release = resolve)), 5);
      await new Promise((resolve) => setTimeout(resolve, 300));
      const prevHome = process.env.HOME;
      process.env.HOME = fakeHome;
      const started = Date.now();
      try {
        return await buildMounts(ag, sess, containerConfig(), provider, contribution, ag.folder);
      } finally {
        process.env.HOME = prevHome;
        expect(Date.now() - started).toBeLessThan(5_000);
        release();
        await relogin;
      }
    };

    const fallbackBusy = await mountsWhileBusy('codex', 'fallback', '.codex-containers-secondary');
    expect(
      fallbackBusy.filter((m) => m.containerPath.startsWith('/home/node/.codex-')).map((m) => m.containerPath),
    ).toEqual(['/home/node/.codex-logins/1']);
    const peer = await mountsWhileBusy('claude', 'peer', '.codex-containers-primary');
    expect(peer.some((m) => m.containerPath.startsWith('/home/node/.codex'))).toBe(false);
    const primary = mountsWhileBusy('codex', 'primary', '.codex-containers-primary');
    await expect(primary).rejects.toThrow(CodexLoginBusyError);
    await expect(primary).rejects.not.toThrow(/^Unsafe /);
  }, 30_000);

  describe('Codex plugin snapshots', () => {
    const VERSION = '0.172.0';
    const spawnImage = { imageRef: 'example-agent:latest', codexVersion: VERSION };
    let built: string[][];
    let release: () => void;

    /** A snapshot store whose builder records each batch and holds every build after the first until released. */
    function useSnapshotStore(pluginsDir: string): void {
      built = [];
      const gate = new Promise<void>((resolve) => (release = resolve));
      _setCodexPluginSnapshotDepsForTesting({
        root: path.join(DATA_DIR, 'codex-plugin-snapshots'),
        pluginsDir,
        runBuilder: async (job) => {
          built.push(job.repos.map((repo) => repo.name));
          if (built.length > 1) await gate;
          const report: SnapshotBuildReport = {};
          for (const { name } of job.repos) {
            const versionDir = path.join(
              job.buildDir,
              'out',
              name,
              'plugins',
              'cache',
              `${name}-market`,
              name,
              '1.0.0',
            );
            fs.mkdirSync(path.join(versionDir, '.codex-plugin'), { recursive: true });
            fs.writeFileSync(path.join(versionDir, '.codex-plugin', 'plugin.json'), JSON.stringify({ name }));
            report[name] = { registered: [name], skipped: [], failed: [], errors: [] };
          }
          return report;
        },
        imageCodexVersion: async () => VERSION,
        builderId: async () => 'runner-build-1',
        reapBuilders: async () => undefined,
      });
    }

    const snapshotMounts = (mounts: Array<{ containerPath: string }>) =>
      mounts.filter((m) => m.containerPath.startsWith(`${CODEX_PLUGIN_SNAPSHOT_CONTAINER_ROOT}/`));

    async function spawnMounts(ag: AgentGroup, sessionId: string, provider: string, fakeHome: string) {
      const sess = session(sessionId, ag.id);
      const contribution = await providerContribution(provider, ag, sess);
      const prevHome = process.env.HOME;
      process.env.HOME = fakeHome;
      try {
        return await buildMounts(
          ag,
          sess,
          { ...containerConfig(), excludePlugins: ['withheld'] },
          provider,
          contribution,
          ag.folder,
          undefined,
          spawnImage,
        );
      } finally {
        process.env.HOME = prevHome;
      }
    }

    it('gives two sessions of one Codex group the same read-only snapshot, and a repo without one its CLI install', async () => {
      const ag = group('ag-codex-snapshots', 'codex-snapshots');
      await createAgentGroup(ag);
      withWorkgroup(ag);
      await ensureContainerConfig(ag.id);
      initGroupFilesystem({ ...ag, workgroup_id: ag.folder }, { provider: 'codex' });
      const fakeHome = path.join(TEST_ROOT, 'codex-snapshots-home');
      writeContainerLogin(fakeHome, '.codex-containers-primary', 'invented-container-a');
      const pluginsDir = path.join(fakeHome, 'plugins');
      for (const repo of ['codex', 'orchard', 'withheld', 'pantry']) {
        fs.mkdirSync(path.join(pluginsDir, repo, '.codex-plugin'), { recursive: true });
      }
      useSnapshotStore(pluginsDir);
      await requestCodexPluginSnapshotRefresh({ reason: 'test', repos: ['codex', 'orchard', 'withheld'] });
      const served = (repo: string) => {
        const found = lookupCodexPluginSnapshot(repo, VERSION);
        if (found.kind !== 'snapshot') throw new Error(`${repo} was not published`);
        return found.dir;
      };
      expect(fs.existsSync(served('withheld'))).toBe(true);

      const first = await spawnMounts(ag, 's-codex-snapshots-1', 'codex', fakeHome);
      const second = await spawnMounts(ag, 's-codex-snapshots-2', 'codex', fakeHome);

      const expected = ['codex', 'orchard'].map((repo) => ({
        hostPath: served(repo),
        containerPath: `${CODEX_PLUGIN_SNAPSHOT_CONTAINER_ROOT}/${repo}`,
        readonly: true,
      }));
      expect(snapshotMounts(first)).toEqual(expected);
      expect(snapshotMounts(second)).toEqual(expected);
      expect(first.some((m) => m.containerPath === '/workspace/plugins/pantry')).toBe(true);
      release();
      await requestCodexPluginSnapshotRefresh({ reason: 'test-drain', repos: [] });
      expect(built).toEqual([['codex', 'orchard', 'withheld'], ['pantry']]);
    });

    it('gives a peer container the snapshots only when its Codex credential is staged', async () => {
      const fakeHome = path.join(TEST_ROOT, 'codex-peer-snapshots-home');
      const pluginsDir = path.join(fakeHome, 'plugins');
      for (const repo of ['codex', 'orchard', 'withheld']) {
        fs.mkdirSync(path.join(pluginsDir, repo, '.codex-plugin'), { recursive: true });
      }
      useSnapshotStore(pluginsDir);
      await requestCodexPluginSnapshotRefresh({ reason: 'test', repos: ['codex', 'orchard'] });
      const peerMounts = async (folder: string) => {
        const ag = group(`ag-${folder}`, folder);
        await createAgentGroup(ag);
        withWorkgroup(ag);
        await ensureContainerConfig(ag.id);
        initGroupFilesystem({ ...ag, workgroup_id: ag.folder }, { provider: 'claude' });
        return snapshotMounts(await spawnMounts(ag, `s-${folder}`, 'claude', fakeHome)).map((m) => m.containerPath);
      };

      expect(await peerMounts('peer-no-credential')).toEqual([]);
      writeContainerLogin(fakeHome, '.codex-containers-primary', 'invented-container-a');
      expect(await peerMounts('peer-with-credential')).toEqual(
        ['codex', 'orchard'].map((repo) => `${CODEX_PLUGIN_SNAPSHOT_CONTAINER_ROOT}/${repo}`),
      );
    });
  });

  it.each([
    ['~/plugins holds no codex folder', 'other-plugin'],
    ['there is no ~/plugins at all', null],
  ])('gives a Claude group the Codex login when %s', async (_label, installed) => {
    const folder = `codex-no-plugin-${installed ?? 'none'}`;
    const ag = group(`ag-${folder}`, folder);
    await createAgentGroup(ag);
    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    initGroupFilesystem({ ...ag, workgroup_id: ag.folder }, { provider: 'claude' });
    const fakeHome = path.join(TEST_ROOT, `${folder}-home`);
    if (installed) fs.mkdirSync(path.join(fakeHome, 'plugins', installed), { recursive: true });
    const login = writeContainerLogin(fakeHome, '.codex-containers-primary', 'invented-container-a');

    const mounts = await peerMounts(ag, `s-${folder}`, fakeHome);

    expect(mounts.filter((m) => m.containerPath.startsWith('/home/node/.codex'))).toEqual([
      { hostPath: path.join(login, 'credential'), containerPath: '/home/node/.codex-logins/1', readonly: false },
      {
        hostPath: path.join(sessionDir(ag.id, `s-${folder}`), 'codex-peer'),
        containerPath: '/home/node/.codex',
        readonly: false,
      },
    ]);
  });

  // The withholding lever, and the only one: a group that excludes `codex` gets neither the plugin nor the login,
  // and the login does not depend on the plugin being installed.
  it.each([
    ['the group excludes codex, with the plugin installed', ['codex'], 'group'],
    ['the group excludes codex, with other plugins only', ['other-plugin'], 'group'],
    ['the group excludes codex, with no ~/plugins', [], 'group'],
    ['its workgroup excludes codex, with other plugins only', ['other-plugin'], 'workgroup'],
  ])('withholds the Codex login when %s', async (_label, installed, level) => {
    const ag = group('ag-codex-excluded', 'codex-excluded');
    await createAgentGroup(ag);
    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    initGroupFilesystem({ ...ag, workgroup_id: ag.folder }, { provider: 'claude' });

    const fakeHome = path.join(TEST_ROOT, 'codex-excluded-home');
    for (const name of installed) fs.mkdirSync(path.join(fakeHome, 'plugins', name), { recursive: true });
    writeContainerLogin(fakeHome, '.codex-containers-primary', 'invented-container-a');
    if (level === 'workgroup') await addWorkgroupExclusion(ag.folder, 'exclude_plugins', 'codex');

    const prevHome = process.env.HOME;
    process.env.HOME = fakeHome;
    let mounts;
    try {
      mounts = await buildMounts(
        ag,
        session('s-codex-excluded', ag.id),
        { ...containerConfig(), ...(level === 'group' ? { excludePlugins: ['codex'] } : {}) },
        'claude',
        {},
        ag.folder,
      );
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }

    expect(mounts.some((m) => m.containerPath.startsWith('/home/node/.codex'))).toBe(false);
    expect(mounts.some((m) => m.containerPath === '/workspace/plugins/codex')).toBe(false);
  });

  it('refuses the spawn when the host cannot tell whether ~/plugins is there', async () => {
    const ag = group('ag-codex-unreadable', 'codex-unreadable');
    await createAgentGroup(ag);
    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    initGroupFilesystem({ ...ag, workgroup_id: ag.folder }, { provider: 'claude' });
    const fakeHome = path.join(TEST_ROOT, 'codex-unreadable-home');
    writeContainerLogin(fakeHome, '.codex-containers-primary', 'invented-container-a');
    fs.symlinkSync('plugins', path.join(fakeHome, 'plugins'));

    await expect(peerMounts(ag, 's-codex-unreadable', fakeHome)).rejects.toThrow(/ELOOP/);
  });

  // Every container carries the staged OpenCode tree so any agent can drive
  // `opencode` headless, and none carries an OpenCode credential: the OneCLI
  // gateway injects the vault key, so even a host scoped auth.json stays home.
  // Agent definitions, skills and opencode.db are OpenCode provider state.
  it('stages the OpenCode tree into a Claude container with no credential in it', async () => {
    const ag = group('ag-opencode-auth', 'opencode-auth');
    await createAgentGroup(ag);
    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    initGroupFilesystem({ ...ag, workgroup_id: ag.folder }, { provider: 'claude' });

    const fakeHome = path.join(TEST_ROOT, 'opencode-auth-home');
    // Scoped host dir with every surface populated. Nothing in it may cross.
    const scoped = path.join(fakeHome, '.local', 'share', `opencode-${ag.folder}`);
    fs.mkdirSync(path.join(scoped, 'agent'), { recursive: true });
    fs.mkdirSync(path.join(scoped, 'skill', 'demo'), { recursive: true });
    fs.writeFileSync(path.join(scoped, 'auth.json'), '{"opencode":{"type":"api"}}');
    fs.writeFileSync(path.join(scoped, 'agent', 'reviewer.md'), '# reviewer\n');
    fs.writeFileSync(path.join(scoped, 'skill', 'demo', 'SKILL.md'), '# demo\n');

    const prevHome = process.env.HOME;
    process.env.HOME = fakeHome;
    let mounts;
    try {
      mounts = await buildMounts(ag, session('s-opencode-auth', ag.id), containerConfig(), 'claude', {}, ag.folder);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }

    const sessPath = sessionDir(ag.id, 's-opencode-auth');
    const xdgHost = path.join(sessPath, 'opencode-xdg');
    const configHost = path.join(sessionHostStateDirFor(sessPath), 'opencode-config');
    expect(path.relative(path.resolve(sessPath), path.resolve(configHost)).startsWith('..')).toBe(true);
    expect(mounts).toContainEqual({ hostPath: xdgHost, containerPath: '/opencode-xdg', readonly: false });
    expect(mounts).toContainEqual({
      hostPath: configHost,
      containerPath: '/opencode-config',
      readonly: true,
      hostProtectedReadonly: true,
    });
    expect(fs.readdirSync(path.join(xdgHost, 'opencode'))).toEqual([]);
    expect(fs.readdirSync(configHost).sort()).toEqual(['.gitignore', OPENCODE_STAGED_CONFIG_FILE]);
    // A bare `opencode run` in this container runs the fleet default model
    // rather than OpenCode's own first-credentialed-provider guess, with
    // the placeholder key the gateway replaces.
    expect(JSON.parse(fs.readFileSync(path.join(configHost, OPENCODE_STAGED_CONFIG_FILE), 'utf8'))).toEqual({
      $schema: 'https://opencode.ai/config.json',
      model: 'opencode-go/deepseek-v4.1-flash',
      provider: { 'opencode-go': { options: { apiKey: 'placeholder' } } },
    });
  });

  // The env half. `buildContainerArgs` is not reachable from a unit test
  // (src/container-runner.ts:85-87), so the seam that makes the two sides
  // agree is the shared constant: the spawn path emits it verbatim for every
  // non-OpenCode provider, and the OpenCode provider spreads the same object
  // into its own env. Asserting both against one value is what pins that.
  it('points every container at the staged XDG tree through one env definition', async () => {
    const ag = group('ag-opencode-xdgenv', 'opencode-xdgenv');
    await createAgentGroup(ag);
    await ensureContainerConfig(ag.id);

    expect(OPENCODE_XDG_ENV).toEqual({
      XDG_DATA_HOME: '/opencode-xdg',
      // Ephemeral container tmpfs matching container/entrypoint.sh so even `docker exec`
      // never searches writable persisted /opencode-xdg for opencode.jsonc/plugins.
      XDG_CONFIG_HOME: '/tmp/.chromium',
      // Names the read-only staged config root explicitly so writable session
      // state under /opencode-xdg is never searched for opencode.jsonc/plugins,
      // and the entrypoint's XDG_CONFIG_HOME re-export never hides it.
      OPENCODE_CONFIG: '/opencode-config/opencode.json',
      OPENCODE_CONFIG_DIR: '/opencode-config',
    });

    const contribution = await providerContribution('opencode', ag, session('s-opencode-xdgenv', ag.id));
    expect(contribution.env).toMatchObject(OPENCODE_XDG_ENV);
    expect(contribution.mounts).toContainEqual(
      expect.objectContaining({ containerPath: '/opencode-xdg', readonly: false }),
    );
    expect(contribution.mounts).toContainEqual(
      expect.objectContaining({ containerPath: '/opencode-config', readonly: true }),
    );
  });

  it('routes provider spawn defaults without leaking claudeSpawnEnv, clobbering file precedence, or dropping the Claude fork opt-out', () => {
    const warnings: string[] = [];
    const onWarn = (msg: string) => warnings.push(msg);

    const agyChannelArgs = providerSpawnDefaultEnvArgs(
      'agy',
      { model: 'gemini-4-neon', effort: 'high' },
      { model: 'gemini-4-hydrogen', effort: 'xhigh' },
      onWarn,
    );
    expect(agyChannelArgs).toEqual([
      '-e',
      'CLAUDE_CODE_FORK_SUBAGENT=0',
      '-e',
      'NANOCLAW_AGY_MODEL_OVERRIDE=gemini-4-hydrogen',
      '-e',
      'NANOCLAW_AGY_EFFORT_OVERRIDE=xhigh',
    ]);
    expect(agyChannelArgs.join(' ')).not.toContain('NANOCLAW_CLAUDE_MODEL');

    // No channel pin: must not emit channel-override env vars from container.json scalars, or they would outrank
    // providerConfig.model/effort inside the container, while keeping the headless Claude fork opt-out.
    expect(providerSpawnDefaultEnvArgs('agy', { model: 'gemini-4-neon', effort: 'max' }, {}, onWarn)).toEqual([
      '-e',
      'CLAUDE_CODE_FORK_SUBAGENT=0',
    ]);
    expect(providerSpawnDefaultEnvArgs('codex', { defaultModel: 'gpt-6.2-sol', effort: 'ultra' }, {}, onWarn)).toEqual([
      '-e',
      'CLAUDE_CODE_FORK_SUBAGENT=0',
    ]);

    // Retained Claude channel pins after switching a group to agy must be dropped rather than crashing agy's schema.
    expect(
      providerSpawnDefaultEnvArgs(
        'agy',
        { model: 'gemini-4-neon' },
        { model: 'claude-opus-5-5[1m]', effort: 'max' },
        onWarn,
      ),
    ).toEqual(['-e', 'CLAUDE_CODE_FORK_SUBAGENT=0']);

    const opencodeArgs = providerSpawnDefaultEnvArgs(
      'opencode',
      { model: 'opencode-go/deepseek-v4.1-flash', effort: 'high' },
      { model: 'nvidia/moonshotai/kimi-k2.6', effort: 'max' },
      onWarn,
    );
    expect(opencodeArgs).toEqual(['-e', 'CLAUDE_CODE_FORK_SUBAGENT=0']);
    expect(warnings).toEqual([]);

    const codexArgs = providerSpawnDefaultEnvArgs(
      'codex',
      { defaultModel: 'gpt-6-sol', effort: 'high' },
      { model: 'gpt-6.2-sol', effort: 'ultra' },
      onWarn,
    );
    expect(codexArgs).toEqual([
      '-e',
      'CLAUDE_CODE_FORK_SUBAGENT=0',
      '-e',
      'NANOCLAW_CODEX_MODEL_OVERRIDE=gpt-6.2-sol',
      '-e',
      'NANOCLAW_CODEX_EFFORT_OVERRIDE=ultra',
    ]);

    const claudeArgs = providerSpawnDefaultEnvArgs(
      'claude',
      { model: 'claude-sonnet-5-5', effort: 'xhigh' },
      {},
      onWarn,
    );
    expect(claudeArgs).toContain('NANOCLAW_CLAUDE_MODEL=claude-sonnet-5-5');
    expect(claudeArgs).toContain('NANOCLAW_EFFORT_OVERRIDE=xhigh');
    expect(claudeArgs.filter((entry) => entry === 'CLAUDE_CODE_FORK_SUBAGENT=0')).toHaveLength(1);
    expect(warnings).toEqual([]);
  });

  // Same rule as the peer Codex credential (round-3 review): OpenCode is a PEER
  // capability in a Claude or Codex container, so a host-state failure withholds
  // it instead of failing the spawn. The wedge is the one an agent can actually
  // reach — the session dir is mounted RW at /workspace, so it can replace
  // `/workspace/opencode-xdg` with a symlink and `assertRealDirectory` refuses
  // it on every later spawn (src/fs-safety.ts:41).
  it('withholds the OpenCode tree from a container that wedged its own staging dir', async () => {
    const ag = group('ag-opencode-wedged', 'opencode-wedged');
    await createAgentGroup(ag);
    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    initGroupFilesystem({ ...ag, workgroup_id: ag.folder }, { provider: 'claude' });

    const sess = session('s-opencode-wedged', ag.id);
    const sessDir = sessionDir(ag.id, sess.id);
    fs.mkdirSync(sessDir, { recursive: true });
    fs.symlinkSync(path.join(TEST_ROOT, 'home'), path.join(sessDir, 'opencode-xdg'), 'dir');

    const mounts = await buildMounts(ag, sess, containerConfig(), 'claude', {}, ag.folder);

    expect(mounts.some((m) => m.containerPath === '/opencode-xdg')).toBe(false);
    expect(mounts.some((m) => m.containerPath === '/opencode-config')).toBe(false);
    expect(mounts.some((m) => m.containerPath === '/workspace')).toBe(true);
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('OpenCode tree withheld'),
      expect.objectContaining({ containerPath: '/opencode-xdg' }),
    );
  });

  // Mutation check for the `provider !== 'opencode'` guard on the staging call
  // (src/container-runner.ts). Drop or invert it and an OpenCode session gets
  // /opencode-xdg twice — once from the provider contribution, once from the
  // fleet-wide staging — which Docker rejects, so every opencode spawn fails.
  it('mounts /opencode-xdg and /opencode-config exactly once for an OpenCode session', async () => {
    const ag = group('ag-opencode-once', 'opencode-once');
    await createAgentGroup(ag);
    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    initGroupFilesystem({ ...ag, workgroup_id: ag.folder }, { provider: 'opencode' });

    const sess = session('s-opencode-once', ag.id);
    const contribution = await providerContribution('opencode', ag, sess);
    const mounts = await buildMounts(ag, sess, containerConfig(), 'opencode', contribution, ag.folder);

    expect(mounts.filter((m) => m.containerPath === '/opencode-xdg')).toHaveLength(1);
    expect(mounts.filter((m) => m.containerPath === '/opencode-config')).toEqual([
      expect.objectContaining({ containerPath: '/opencode-config', readonly: true, hostProtectedReadonly: true }),
    ]);
  });

  it('accepts the real OpenCode 2 source mounts and stages the built-in alone for an empty external map', async () => {
    const ag = group('ag-probe', 'sample-probe');
    await createAgentGroup(ag);
    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    initGroupFilesystem({ ...ag, workgroup_id: ag.folder }, { provider: 'opencode2' });
    await publishBootstrapSnapshot();
    const sess = session('s-probe', ag.id);
    const contribution = await providerContribution('opencode2', ag, sess);
    const mounts = await buildMounts(ag, sess, containerConfig(), 'opencode2', contribution, ag.folder);
    const renderedEnv: Record<string, string> = {};
    contribution.renderMcpServers!({}, {}, { mounts, excludePlugins: [], renderedEnv });
    expect(JSON.parse(renderedEnv.NANOCLAW_OPENCODE2_MCP_TOOLS)).toEqual({ nanoclaw: [] });
  });

  it('still spawns a group whose container.json names the retired OpenCode 1.x provider', async () => {
    const ag = group('ag-oc1-kept', 'sample-oc1-kept');
    await createAgentGroup(ag);
    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    initGroupFilesystem({ ...ag, workgroup_id: ag.folder }, { provider: 'opencode' });
    fs.writeFileSync(
      path.join(GROUPS_DIR, ag.folder, 'container.json'),
      JSON.stringify({ ...containerConfig(), provider: 'opencode' }),
    );

    const decision = await resolveSpawnProvider({
      agentGroupId: ag.id,
      sessionProvider: null,
      containerConfig: readContainerConfigForSpawn(ag.folder, true),
    });
    expect(decision).toEqual({ provider: 'opencode', primaryProvider: 'opencode', fallbackApplied: false });

    const sess = session('s-oc1-kept', ag.id);
    const contribution = await providerContribution(decision.provider, ag, sess);
    const mounts = await buildMounts(ag, sess, containerConfig(), decision.provider, contribution, ag.folder);
    expect(mounts).toContainEqual(expect.objectContaining({ containerPath: '/opencode-xdg' }));
  });

  it('spawns a group whose container.json names opencode2 on the OpenCode 2 contribution', async () => {
    const ag = group('ag-oc2-switch', 'sample-oc2-switch');
    await createAgentGroup(ag);
    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    initGroupFilesystem({ ...ag, workgroup_id: ag.folder }, { provider: 'opencode2' });
    fs.writeFileSync(
      path.join(GROUPS_DIR, ag.folder, 'container.json'),
      JSON.stringify({ ...containerConfig(), provider: 'opencode2' }),
    );
    await publishBootstrapSnapshot();

    const decision = await resolveSpawnProvider({
      agentGroupId: ag.id,
      sessionProvider: null,
      containerConfig: readContainerConfigForSpawn(ag.folder, true),
    });
    expect(decision).toEqual({ provider: 'opencode2', primaryProvider: 'opencode2', fallbackApplied: false });

    const sess = session('s-oc2-switch', ag.id);
    const contribution = await providerContribution(decision.provider, ag, sess);
    const mounts = await buildMounts(ag, sess, containerConfig(), decision.provider, contribution, ag.folder);
    expect(mounts).toContainEqual(expect.objectContaining({ containerPath: '/opencode2-xdg', readonly: false }));
  });

  it('rejects an allowlisted read-write mount of data/v2-sessions into /workspace/extra so opencode-config stays read-only', async () => {
    const ag = group('ag-opencode-extra-rw', 'opencode-extra-rw');
    await createAgentGroup(ag);
    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    initGroupFilesystem({ ...ag, workgroup_id: ag.folder }, { provider: 'opencode' });

    const sessionsRoot = path.join(DATA_DIR, 'v2-sessions');
    fs.mkdirSync(sessionsRoot, { recursive: true });
    fs.writeFileSync(
      path.join(TEST_ROOT, 'mount-allowlist.json'),
      JSON.stringify({ allowedRoots: [{ path: sessionsRoot, allowReadWrite: true }], blockedPatterns: [] }),
    );

    const cfg: ContainerConfig = {
      ...containerConfig(),
      additionalMounts: [{ hostPath: sessionsRoot, containerPath: 'v2-sessions', readonly: false }],
    };

    for (const provider of ['opencode', 'claude'] as const) {
      const sess = session(`s-extra-rw-${provider}`, ag.id);
      const contribution = provider === 'opencode' ? await providerContribution('opencode', ag, sess) : {};
      const mounts = await buildMounts(ag, sess, cfg, provider, contribution, ag.folder);
      const configHost = fs.realpathSync(
        path.join(sessionHostStateDirFor(sessionDir(ag.id, sess.id)), 'opencode-config'),
      );

      expect(mounts.some((m) => m.containerPath === '/workspace/extra/v2-sessions')).toBe(false);
      expect(mounts.some((m) => m.containerPath === '/opencode-config' && m.readonly)).toBe(true);
      expect(mounts.some((m) => m.containerPath === '/workspace' && !m.readonly)).toBe(true);
      for (const m of mounts) {
        if (m.readonly) continue;
        const resolved = fs.realpathSync(m.hostPath);
        expect(
          resolved === configHost ||
            configHost.startsWith(resolved + path.sep) ||
            resolved.startsWith(configHost + path.sep),
        ).toBe(false);
      }
    }
  });

  it('rejects allowlisted rw mounts targeting another session or leftover staged opencode-config even when OpenCode staging is withheld', async () => {
    const ag = group('ag-opencode-cross-rw', 'opencode-cross-rw');
    await createAgentGroup(ag);
    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    initGroupFilesystem({ ...ag, workgroup_id: ag.folder }, { provider: 'claude' });

    const sess = session('s-withheld-rw', ag.id);
    const sessPath = sessionDir(ag.id, sess.id);
    const ownLeftoverConfig = path.join(sessionHostStateDirFor(sessPath), 'opencode-config');
    const otherSessionPath = sessionDir('ag-other', 's-other');
    const otherConfig = path.join(sessionHostStateDirFor(otherSessionPath), 'opencode-config');
    fs.mkdirSync(sessPath, { recursive: true });
    fs.mkdirSync(ownLeftoverConfig, { recursive: true });
    fs.mkdirSync(otherConfig, { recursive: true });
    // Wedge this session's opencode-xdg with a symlink so non-OpenCode staging is withheld (no /opencode-config mount).
    fs.symlinkSync(path.join(TEST_ROOT, 'home'), path.join(sessPath, 'opencode-xdg'), 'dir');

    const sessionsRoot = path.join(DATA_DIR, 'v2-sessions');
    fs.writeFileSync(
      path.join(TEST_ROOT, 'mount-allowlist.json'),
      JSON.stringify({ allowedRoots: [{ path: sessionsRoot, allowReadWrite: true }], blockedPatterns: [] }),
    );

    const cfg: ContainerConfig = {
      ...containerConfig(),
      additionalMounts: [
        { hostPath: ownLeftoverConfig, containerPath: 'own-leftover', readonly: false },
        { hostPath: otherConfig, containerPath: 'other-config', readonly: false },
        { hostPath: path.dirname(otherConfig), containerPath: 'other-state', readonly: false },
      ],
    };

    const mounts = await buildMounts(ag, sess, cfg, 'claude', {}, ag.folder);

    expect(mounts.some((m) => m.containerPath === '/opencode-config')).toBe(false);
    expect(mounts.some((m) => m.containerPath === '/workspace/extra/own-leftover')).toBe(false);
    expect(mounts.some((m) => m.containerPath === '/workspace/extra/other-config')).toBe(false);
    expect(mounts.some((m) => m.containerPath === '/workspace/extra/other-state')).toBe(false);
    expect(mounts.some((m) => m.containerPath === '/workspace' && !m.readonly)).toBe(true);
  });

  it('refuses to follow a symlinked .context parent when staging opencode-config', async () => {
    const ag = group('ag-opencode-ctx-link', 'opencode-ctx-link');
    await createAgentGroup(ag);
    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    initGroupFilesystem({ ...ag, workgroup_id: ag.folder }, { provider: 'claude' });

    const sess = session('s-ctx-link', ag.id);
    const sessPath = sessionDir(ag.id, sess.id);
    const outside = path.join(TEST_ROOT, 'outside-context');
    fs.mkdirSync(sessPath, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.symlinkSync(outside, path.join(path.dirname(sessPath), '.context'), 'dir');

    await expect(buildMounts(ag, sess, containerConfig(), 'claude', {}, ag.folder)).rejects.toThrow(
      `Unsafe directory chain: ${fs.realpathSync(path.dirname(sessPath))}/.context is a symlink to ${outside}`,
    );
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it('uses the OpenCode Go default at high effort when no DB override exists', async () => {
    const ag = group('ag-opencode-defaults', 'opencode-defaults');
    await createAgentGroup(ag);
    await ensureContainerConfig(ag.id);

    const contribution = await providerContribution('opencode', ag, session('s-opencode-defaults', ag.id));

    expect(contribution.env).toMatchObject({
      OPENCODE_MODEL: 'opencode-go/deepseek-v4.1-flash',
      OPENCODE_PROVIDER: 'opencode-go',
      OPENCODE_EFFORT: 'high',
    });
  });

  it('keeps explicit OpenCode DB model and effort overrides authoritative', async () => {
    const ag = group('ag-opencode-overrides', 'opencode-overrides');
    await createAgentGroup(ag);
    await ensureContainerConfig(ag.id);
    await updateContainerConfigScalars(ag.id, { model: 'opencode-go/kimi-k3', effort: 'high' });

    const contribution = await providerContribution('opencode', ag, session('s-opencode-overrides', ag.id));

    expect(contribution.env).toMatchObject({
      OPENCODE_MODEL: 'opencode-go/kimi-k3',
      OPENCODE_PROVIDER: 'opencode-go',
      OPENCODE_EFFORT: 'high',
    });
  });

  it('mounts one shared kernel-lock inode for real Claude, Codex, and OpenCode build plans', async () => {
    writeContainerLogin(path.join(TEST_ROOT, 'home'), '.codex-containers-primary', 'invented-container-a');
    // The spawns below run at once, and a login's first spawn moves it under a lease the others would find busy.
    await prepareCodexLoginCredentialDir(codexAccountRing(path.join(TEST_ROOT, 'home'))[0]!);
    const workgroupId = 'shared-house';
    const providerGroups = [
      { provider: 'claude', ag: group('ag-lock-claude', 'lock-claude') },
      { provider: 'codex', ag: group('ag-lock-codex', 'lock-codex') },
      { provider: 'opencode', ag: group('ag-lock-opencode', 'lock-opencode') },
    ];

    for (const { provider, ag } of providerGroups) {
      await createAgentGroup(ag);
      assignWorkgroup(ag, workgroupId);
      await ensureContainerConfig(ag.id);
      initGroupFilesystem({ ...ag, workgroup_id: workgroupId }, { provider });
    }

    const buildProviderMounts = async (provider: string, ag: AgentGroup, suffix: string) => {
      const sess = session(`s-lock-${provider}-${suffix}`, ag.id);
      return await buildMounts(
        ag,
        sess,
        containerConfig(),
        provider,
        await providerContribution(provider, ag, sess),
        workgroupId,
      );
    };
    const assertNestedMounts = (
      mounts: Awaited<ReturnType<typeof buildMounts>>,
      expectParent: boolean,
    ): { dev: number; ino: number } => {
      const parentIdx = mounts.findIndex((mount) => mount.containerPath === '/workspace/workgroup');
      const memoryIdx = mounts.findIndex((mount) => mount.containerPath === '/workspace/workgroup/memory');
      const lockMounts = mounts.filter((mount) => mount.containerPath === '/workspace/workgroup/.memory-write.lock');
      const lockIdx = mounts.indexOf(lockMounts[0]);

      expect(parentIdx >= 0).toBe(expectParent);
      expect(memoryIdx).toBeGreaterThan(parentIdx);
      expect(lockMounts).toEqual([
        {
          hostPath: path.join(DATA_DIR, 'workgroups', workgroupId, '.memory-write.lock'),
          containerPath: '/workspace/workgroup/.memory-write.lock',
          readonly: false,
        },
      ]);
      expect(lockIdx).toBeGreaterThan(memoryIdx);
      const stat = fs.lstatSync(lockMounts[0].hostPath);
      return { dev: stat.dev, ino: stat.ino };
    };

    // The test config forces WORKGROUP_SHARED_FS off. All three real provider
    // build plans still receive the exact nested memory + lock mounts.
    const memoryOnlyIdentities = await Promise.all(
      providerGroups.map(async ({ provider, ag }) =>
        assertNestedMounts(await buildProviderMounts(provider, ag, 'memory-only'), false),
      ),
    );
    expect(new Set(memoryOnlyIdentities.map(({ dev, ino }) => `${dev}:${ino}`)).size).toBe(1);

    // A prior full-FS migration marker activates the parent mount even with
    // the flag disabled. The nested file overlay must remain later than both
    // the parent and memory mounts for every provider.
    fs.writeFileSync(path.join(DATA_DIR, 'workgroups', workgroupId, '.migrated'), '{}\n');
    const fullIdentities = await Promise.all(
      providerGroups.map(async ({ provider, ag }) =>
        assertNestedMounts(await buildProviderMounts(provider, ag, 'full'), true),
      ),
    );
    expect(new Set(fullIdentities.map(({ dev, ino }) => `${dev}:${ino}`)).size).toBe(1);
    expect(fullIdentities[0]).toEqual(memoryOnlyIdentities[0]);

    const outsider = group('ag-lock-outsider', 'lock-outsider');
    await createAgentGroup(outsider);
    assignWorkgroup(outsider, 'other-house');
    await ensureContainerConfig(outsider.id);
    initGroupFilesystem({ ...outsider, workgroup_id: 'other-house' }, { provider: 'claude' });
    const outsiderSession = session('s-lock-outsider', outsider.id);
    const outsiderLock = (
      await buildMounts(
        outsider,
        outsiderSession,
        containerConfig(),
        'claude',
        await providerContribution('claude', outsider, outsiderSession),
        'other-house',
      )
    ).find((mount) => mount.containerPath === '/workspace/workgroup/.memory-write.lock');
    expect(outsiderLock?.hostPath).toBe(path.join(DATA_DIR, 'workgroups', 'other-house', '.memory-write.lock'));
    expect(outsiderLock?.hostPath).not.toBe(path.join(DATA_DIR, 'workgroups', workgroupId, '.memory-write.lock'));
  });

  it('mounts the default surfaces for an unregistered provider (today’s behavior)', async () => {
    const ag = group('ag-mounts-default', 'mounts-default');
    await createAgentGroup(ag);
    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    initGroupFilesystem(ag, {});

    const mounts = await buildMounts(ag, session('s1', ag.id), containerConfig(), 'claude', {});

    const byContainerPath = new Map(mounts.map((m) => [m.containerPath, m]));
    expect(byContainerPath.has('/home/node/.claude')).toBe(true);
    expect(byContainerPath.has('/workspace/agent/CLAUDE.md')).toBe(true);
    // No fragment/symlink delivery mounts: the composer inlines every
    // section into CLAUDE.md/AGENTS.md directly, so nothing inside the
    // container ever needs the shared base or fragments at their own paths.
    expect(byContainerPath.has('/app/CLAUDE.md')).toBe(false);
    expect(byContainerPath.has('/workspace/agent/.claude-fragments')).toBe(false);
    // Composer ran: the generated project doc exists on disk.
    expect(fs.existsSync(path.join(GROUPS_DIR, ag.folder, 'CLAUDE.md'))).toBe(true);
  });

  it('suppresses the default surfaces and keeps contributed mounts for a surfaces-providing provider', async () => {
    const ag = group('ag-mounts-surfy', 'mounts-surfy');
    await createAgentGroup(ag);
    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    initGroupFilesystem(ag, { provider: 'surfaces-test-provider' });

    const contributed = {
      mounts: [
        {
          hostPath: path.join(GROUPS_DIR, ag.folder),
          containerPath: '/workspace/agent/OWN-DOC.md',
          readonly: true,
        },
      ],
    };
    const mounts = await buildMounts(
      ag,
      session('s2', ag.id),
      containerConfig(),
      'surfaces-test-provider',
      contributed,
    );

    const containerPaths = mounts.map((m) => m.containerPath);
    expect(containerPaths).not.toContain('/home/node/.claude');
    expect(containerPaths).not.toContain('/app/CLAUDE.md');
    expect(containerPaths).not.toContain('/workspace/agent/CLAUDE.md');
    // Composer did NOT run for this group.
    expect(fs.existsSync(path.join(GROUPS_DIR, ag.folder, 'CLAUDE.md'))).toBe(false);
    // Core mounts and the provider's own contribution are intact.
    expect(containerPaths).toContain('/workspace');
    expect(containerPaths).toContain('/workspace/agent');
    expect(containerPaths).toContain('/app/src');
    expect(containerPaths).toContain('/workspace/agent/OWN-DOC.md');
  });

  it('test_no_skill_is_force_added_beyond_the_group_selection', async () => {
    const cases: Array<{ provider: string; skills: ContainerConfig['skills']; suffix: string; expected?: string[] }> = [
      { provider: 'claude', skills: 'all', suffix: 'all' },
      { provider: 'codex', skills: [], suffix: 'empty', expected: [] },
      { provider: 'opencode', skills: ['debug', 'debug'], suffix: 'restricted', expected: ['debug'] },
    ];

    for (const testCase of cases) {
      const ag = group(`ag-skills-${testCase.suffix}`, `skills-${testCase.suffix}`);
      await createAgentGroup(ag);
      withWorkgroup(ag);
      await ensureContainerConfig(ag.id);
      initGroupFilesystem(ag, {});

      await buildMounts(
        ag,
        session(`s-skills-${testCase.suffix}`, ag.id),
        { ...containerConfig(), skills: testCase.skills },
        testCase.provider,
        {},
      );

      const skillsDir = path.join(DATA_DIR, 'v2-sessions', ag.id, '.claude-shared', 'skills');
      const selected = fs.readdirSync(skillsDir);
      // Graphify is decommissioned — nothing may re-add it behind container.json.
      expect(selected).not.toContain('graphify');
      if (testCase.expected) {
        expect(selected).toEqual(testCase.expected);
      }
    }
  });

  it('withholds a plugin its workgroup opts out of from every member, and refuses one that names nothing', async () => {
    const homedir = path.join(TEST_ROOT, 'wg-optout-home');
    fs.mkdirSync(path.join(homedir, 'plugins', 'tenant-plugin'), { recursive: true });
    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(homedir);
    try {
      const member = group('ag-wg-optout-member', 'wg-optout-member');
      const outsider = group('ag-wg-optout-outsider', 'wg-optout-outsider');
      for (const ag of [member, outsider]) {
        await createAgentGroup(ag);
        await ensureContainerConfig(ag.id);
        initGroupFilesystem(ag, {});
      }
      assignWorkgroup(member, 'optout-wg');
      assignWorkgroup(outsider, 'other-optout-wg');
      const optOut = getRawDb().prepare(`UPDATE workgroups SET exclude_plugins = ? WHERE id = 'optout-wg'`);
      optOut.run(JSON.stringify(['tenant-plugin']));

      const mounted = async (ag: AgentGroup, wg: string): Promise<boolean> =>
        (await buildMounts(ag, session(`s-${ag.id}`, ag.id), containerConfig(), 'claude', {}, wg)).some(
          (m) => m.containerPath === '/workspace/plugins/tenant-plugin',
        );
      expect(await mounted(member, 'optout-wg')).toBe(false);
      expect(await mounted(outsider, 'other-optout-wg')).toBe(true);

      optOut.run(JSON.stringify(['no-such-plugin']));
      await expect(mounted(member, 'optout-wg')).rejects.toThrow(/do not exist under .*workgroup optout-wg/);
    } finally {
      homedirSpy.mockRestore();
    }
  });

  it('test_gitnexus_host_plugin_and_builtin_hook_never_mount', async () => {
    const homedir = path.join(TEST_ROOT, 'home');
    const pluginsDir = path.join(homedir, 'plugins');
    const builtinDir = path.join(TEST_ROOT, 'container', 'nanoclaw-plugin');
    fs.mkdirSync(path.join(pluginsDir, 'gitnexus'), { recursive: true });
    fs.mkdirSync(path.join(pluginsDir, 'unrelated-plugin'), { recursive: true });
    fs.mkdirSync(builtinDir, { recursive: true });
    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(homedir);

    try {
      const ag = group('ag-plugin-shadow', 'plugin-shadow');
      await createAgentGroup(ag);
      withWorkgroup(ag);
      await ensureContainerConfig(ag.id);
      initGroupFilesystem(ag, {});

      const mounts = await buildMounts(ag, session('s-plugin-shadow', ag.id), containerConfig(), 'claude', {});
      const paths = mounts.map((mount) => mount.containerPath);
      expect(paths).not.toContain('/workspace/plugins/gitnexus');
      expect(paths).not.toContain('/workspace/plugins/nanoclaw-hooks');
      expect(paths).toContain('/workspace/plugins/unrelated-plugin');
    } finally {
      homedirSpy.mockRestore();
    }
  });

  it('never mounts anything for a sub-path exclusion — the repo and all its sub-plugins still mount', async () => {
    // The mount path honours TOP-LEVEL entries only. Masking a sub-path by
    // binding an empty directory over it was tried and removed: it made the
    // host predict container-side path resolution, and an absolute symlink
    // inside the repo is absent to a host `statSync` but live once the repo is
    // mounted, so the exclusion silently did not apply. A sub-path entry is
    // still validated and still drives the always-on composer; it contributes
    // no mount, and it must not disturb the repo's own.
    const homedir = path.join(TEST_ROOT, 'home');
    const toolkit = path.join(homedir, 'plugins', 'toolkit');
    fs.mkdirSync(path.join(toolkit, 'plugins', 'orchestrate'), { recursive: true });
    fs.mkdirSync(path.join(toolkit, 'plugins', 'wwbd'), { recursive: true });
    fs.mkdirSync(path.join(toolkit, 'rootlevel'), { recursive: true });
    fs.mkdirSync(path.join(homedir, 'plugins', 'codex'), { recursive: true });
    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(homedir);

    try {
      const ag = group('ag-subplugin-nomask', 'subplugin-nomask');
      await createAgentGroup(ag);
      withWorkgroup(ag);
      await ensureContainerConfig(ag.id);
      initGroupFilesystem(ag, {});

      const mounts = await buildMounts(
        ag,
        session('s-subplugin-nomask', ag.id),
        {
          ...containerConfig(),
          // One top-level entry and three sub-path entries, including a nested
          // pair and one naming a directory that does not exist.
          // All real paths: an entry matching nothing now refuses the spawn
          // outright (covered separately below), so this fixture exercises the
          // mount behaviour rather than the admission rule.
          excludePlugins: ['codex', 'toolkit/plugins', 'toolkit/plugins/orchestrate', 'toolkit/rootlevel'],
        },
        'claude',
        {},
      );
      const pluginMounts = mounts
        .map((mount) => mount.containerPath)
        .filter((p) => p.startsWith('/workspace/plugins/'));

      // The repo mounts once, from its real host path, and nothing else under
      // /workspace/plugins is emitted for it.
      expect(pluginMounts).toEqual(['/workspace/plugins/toolkit']);
      expect(mounts.find((m) => m.containerPath === '/workspace/plugins/toolkit')).toEqual({
        hostPath: toolkit,
        containerPath: '/workspace/plugins/toolkit',
        readonly: true,
      });
      // The top-level entry is still honoured — that is the half that works.
      expect(pluginMounts).not.toContain('/workspace/plugins/codex');
    } finally {
      homedirSpy.mockRestore();
    }
  });

  it('refuses the spawn when an excludePlugins entry matches nothing on disk', async () => {
    // The rule that closes the class three review rounds kept finding one string
    // at a time: a NUL, a lone surrogate, a segment past NAME_MAX — each passes
    // every shape check, equals no readdirSync name, and leaves the plugin
    // mounted while the operator believes it withheld. "Cannot name a file" is
    // not enumerable from the string; "matched nothing" is answerable here,
    // where both sides are present.
    //
    // REFUSES rather than warns: excludePlugins is a withholding control, so an
    // accepted entry that can never match is a silent fail-open, which is
    // exactly what a warning nobody reads preserves.
    const homedir = path.join(TEST_ROOT, 'home');
    fs.mkdirSync(path.join(homedir, 'plugins', 'codex'), { recursive: true });
    fs.mkdirSync(path.join(homedir, 'plugins', 'toolkit', 'plugins', 'wwbd'), { recursive: true });
    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(homedir);

    try {
      const ag = group('ag-unmatched-exclude', 'unmatched-exclude');
      await createAgentGroup(ag);
      withWorkgroup(ag);
      await ensureContainerConfig(ag.id);
      initGroupFilesystem(ag, {});
      const build = (excludePlugins: string[]) =>
        buildMounts(
          ag,
          session(`s-x-${excludePlugins.length}`, ag.id),
          { ...containerConfig(), excludePlugins },
          'claude',
          {},
        );

      // Every shape the validator's character rules were chasing, plus the two
      // it never could: a case mismatch and a plugin that is simply not here.
      for (const bad of [
        ['codex\u0000'],
        ['codex\uD800'],
        ['c'.repeat(256)],
        ['Codex'],
        ['never-installed'],
        ['toolkit/plugins/absent'],
        ['toolkit/absent/wwbd'],
      ]) {
        await expect(build(bad), `expected ${JSON.stringify(bad[0])} to refuse`).rejects.toThrow(/do not exist under/);
      }

      // What DOES exist still works, at both depths.
      const mounts = await build(['codex', 'toolkit/plugins/wwbd']);
      const paths = mounts.map((m) => m.containerPath);
      expect(paths).not.toContain('/workspace/plugins/codex');
      expect(paths).toContain('/workspace/plugins/toolkit');

      // A REDUNDANT DESCENDANT is one entry, not two: `splitExcludedPlugins`
      // drops a sub-path its ancestor already covers, and this walk reads that
      // normalized set — the same one the mount denial above reads. So an
      // absent descendant under an EXCLUDED repo does not refuse the spawn: the
      // ancestor withholds the whole subtree, so that line withholds nothing
      // whether or not it exists, and there is no fail-open for a typo to make.
      const redundant = await build(['toolkit', 'toolkit/plugins/absent']);
      expect(redundant.map((m) => m.containerPath)).not.toContain('/workspace/plugins/toolkit');

      // And the same absent descendant WITHOUT the covering ancestor still
      // refuses, so this is a normalization change and not a relaxation.
      await expect(build(['toolkit/plugins/absent'])).rejects.toThrow(/do not exist under/);

      // The other covering shape: the ancestor is itself a SUB-PATH.
      // `splitExcludedPlugins` resolves that through its prefix loop, not
      // through `topLevel`, so a regression that only honoured top-level
      // coverage would pass the pair above and fail here.
      const subAncestor = await build(['toolkit/plugins', 'toolkit/plugins/absent']);
      expect(subAncestor.map((m) => m.containerPath)).toContain('/workspace/plugins/toolkit');
      // ...and when the sub-path ancestor itself is absent, nothing covers
      // either entry and the spawn still refuses.
      await expect(build(['toolkit/absent', 'toolkit/absent/deeper'])).rejects.toThrow(/do not exist under/);

      fs.rmSync(path.join(homedir, 'plugins'), { recursive: true });
      const bare = await build(['never-installed']);
      expect(bare.filter((m) => m.containerPath.startsWith('/workspace/plugins'))).toEqual([
        expect.objectContaining({ containerPath: '/workspace/plugins', readonly: true, mustExist: true }),
      ]);
    } finally {
      homedirSpy.mockRestore();
    }
  });

  it('stages only the scoped credentials its workgroup owns (src/credential-ownership.ts)', async () => {
    const home = process.env.HOME!;
    const gwsDir = path.join(home, '.config', 'gws', 'accounts');
    fs.mkdirSync(gwsDir, { recursive: true });
    for (const file of ['client-a.json', 'client-a.json.bak', 'shared.json'])
      fs.writeFileSync(path.join(gwsDir, file), '{}');
    for (const file of ['client-a.signature.html', 'shared.signature.html'])
      fs.writeFileSync(path.join(gwsDir, file), '<b>Sig</b>\n');
    const credentialsSha256 = crypto.createHash('sha256').update('{}').digest('hex');
    for (const account of ['client-a', 'shared'])
      fs.writeFileSync(
        path.join(gwsDir, `${account}.mailbox`),
        JSON.stringify({ credentialsSha256, mailbox: `${account}@example.com` }),
      );
    for (const dir of ['.gmail-mcp', '.gmail-mcp-client-a', '.gmail-mcp-shared'])
      fs.mkdirSync(path.join(home, dir), { recursive: true });
    fs.writeFileSync(path.join(home, '.gmail-mcp', 'gcp-oauth.keys.json'), '{}');
    fs.mkdirSync(path.join(home, '.aws'), { recursive: true });
    fs.writeFileSync(path.join(home, '.aws', 'credentials'), '[client-a]\nk = a\n[shared]\nk = s\n');
    fs.mkdirSync(path.join(home, '.snowflake', 'keys', 'client-a'), { recursive: true });
    fs.writeFileSync(path.join(home, '.snowflake', 'keys', 'client-a', 'rsa_key.p8'), 'secret');
    fs.writeFileSync(
      path.join(home, '.snowflake', 'connections.toml'),
      `[client-a]\nprivate_key_path = "${home}/.snowflake/keys/client-a/rsa_key.p8"\n`,
    );
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(DATA_DIR, 'credential-ownership.json'),
      JSON.stringify({
        version: 1,
        credentials: {
          'google-workspace': { 'client-a': ['client-a', 'hub'] },
          aws: { 'client-a': ['client-a'] },
          snowflake: { 'client-a': ['client-a'] },
          gmail: { '@primary': ['hub'], 'client-a': ['other-wg', 'hub'] },
        },
      }),
    );

    // Named after the owning workgroup on purpose: ownership is checked against the workgroup, never the folder.
    const outsider = group('ag-own-outsider', 'client-a');
    const hub = group('ag-own-hub', 'hub-member');
    for (const ag of [outsider, hub]) await createAgentGroup(ag);
    assignWorkgroup(outsider, 'other-wg');
    assignWorkgroup(hub, 'hub');
    for (const ag of [outsider, hub]) {
      await ensureContainerConfig(ag.id);
      initGroupFilesystem(ag, {});
    }
    const tools = {
      ...containerConfig(),
      tools: ['google-workspace', 'aws', 'snowflake:client-a', 'gmail', 'calendar'],
    };

    const mounts = await buildMounts(outsider, session('s-own-outsider', outsider.id), tools, 'claude', {}, 'other-wg');
    const at = (containerPath: string) => mounts.find((mount) => mount.containerPath === containerPath)!.hostPath;
    // Fail closed: `shared` has no owner, so it reaches no workgroup.
    expect(fs.readdirSync(at('/home/node/.config/gws/accounts'))).toEqual([]);
    expect(fs.readFileSync(path.join(at('/home/node/.aws'), 'credentials'), 'utf8')).toBe('');
    const gmailMounts = (list: typeof mounts) =>
      list
        .filter((mount) => mount.containerPath.startsWith('/home/node/.gmail-mcp'))
        .map((mount) => [path.relative(home, mount.hostPath), mount.containerPath]);
    // The workgroup does not own the primary account, so its one account keeps its own path, not the primary one,
    // and calendar still gets Gmail's OAuth app keys because nothing sits at the primary path.
    expect(gmailMounts(mounts)).toEqual([
      ['.gmail-mcp-client-a', '/home/node/.gmail-mcp-client-a'],
      ['.gmail-mcp/gcp-oauth.keys.json', '/home/node/.gmail-mcp/gcp-oauth.keys.json'],
    ]);
    const snowflake = at('/home/node/.snowflake');
    expect(fs.readFileSync(path.join(snowflake, 'connections.toml'), 'utf8')).toBe('');
    // The connection config and keys are read-only inside the writable directory snow logs to.
    for (const base of ['/home/node/.snowflake', path.join(home, '.snowflake')]) {
      expect(mounts.find((m) => m.containerPath === base)?.readonly).toBe(false);
      for (const name of ['connections.toml', 'keys']) {
        expect(mounts.find((m) => m.containerPath === path.join(base, name))).toMatchObject({
          hostPath: path.join(snowflake, name),
          readonly: true,
        });
      }
    }
    // A scoped list emptied by ownership references no key, so it must copy none rather than all.
    expect(fs.readdirSync(path.join(snowflake, 'keys'), { recursive: true })).toEqual([]);

    // Even a workgroup that owns every owned gws account is staged scope by scope, never the whole store.
    const hubMounts = await buildMounts(hub, session('s-own-hub', hub.id), tools, 'claude', {}, 'hub');
    const hubGws = hubMounts.find((mount) => mount.containerPath === '/home/node/.config/gws/accounts')!.hostPath;
    expect(hubGws).not.toBe(gwsDir);
    expect(fs.readdirSync(hubGws)).toEqual(['client-a.json']);
    // The email gate reads signatures and senders only from the session's host-owned directory; only the group's
    // accounts are there.
    const signaturesDir = path.join(sessionDir(hub.id, 's-own-hub'), '.host', 'email-signatures');
    expect(fs.readdirSync(signaturesDir).sort()).toEqual(['client-a.signature.html', 'identities.json']);
    expect(Object.values(JSON.parse(fs.readFileSync(path.join(signaturesDir, 'identities.json'), 'utf8')))).toEqual([
      { account: 'client-a', mailbox: 'client-a@example.com' },
    ]);
    expect(gmailMounts(hubMounts).sort()).toEqual([
      ['.gmail-mcp', '/home/node/.gmail-mcp'],
      ['.gmail-mcp-client-a', '/home/node/.gmail-mcp-client-a'],
    ]);
  });

  it('tags the staged Snowflake connections and dbt profiles with the group folder and session', async () => {
    const home = process.env.HOME!;
    fs.mkdirSync(path.join(home, '.snowflake'), { recursive: true });
    fs.writeFileSync(path.join(home, '.snowflake', 'connections.toml'), '[conn-a]\nuser = "u"\n');
    fs.mkdirSync(path.join(home, '.dbt'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.dbt', 'profiles.yml'),
      'proj:\n  target: dev\n  outputs:\n    dev:\n      type: snowflake\n      user: u\n',
    );
    const ag = group('ag-tag', 'tag-folder');
    await createAgentGroup(ag);
    assignWorkgroup(ag, 'tag-wg');
    await ensureContainerConfig(ag.id);
    initGroupFilesystem(ag, {});

    const config = { ...containerConfig(), tools: ['snowflake', 'dbt'] };
    const mounts = await buildMounts(ag, session('s-tag', ag.id), config, 'claude', {}, 'tag-wg');
    const at = (containerPath: string) => mounts.find((mount) => mount.containerPath === containerPath)!.hostPath;
    expect(fs.readFileSync(path.join(at('/home/node/.snowflake'), 'connections.toml'), 'utf8')).toBe(
      '[conn-a]\nsession_parameters = { QUERY_TAG = "tag-folder:s-tag" }\nuser = "u"\n',
    );
    const profiles = YAML.parse(fs.readFileSync(path.join(at('/home/node/.dbt'), 'profiles.yml'), 'utf8'));
    expect(profiles.proj.outputs.dev.query_tag).toBe('tag-folder:s-tag');
    // The host's own files are never rewritten.
    expect(fs.readFileSync(path.join(home, '.snowflake', 'connections.toml'), 'utf8')).toBe('[conn-a]\nuser = "u"\n');

    // A file the tagger cannot parse exactly still stages, unchanged and untagged.
    const unsupported = '["conn-a"]\nuser = "u"\n';
    fs.writeFileSync(path.join(home, '.snowflake', 'connections.toml'), unsupported);
    const again = await buildMounts(ag, session('s-tag-2', ag.id), config, 'claude', {}, 'tag-wg');
    const staged = again.find((mount) => mount.containerPath === '/home/node/.snowflake')!.hostPath;
    expect(fs.readFileSync(path.join(staged, 'connections.toml'), 'utf8')).toBe(unsupported);
  });

  it('stages a dev-login Snowflake connection in exactly the shape the destructive guard trusts', async () => {
    const home = process.env.HOME!;
    fs.mkdirSync(path.join(home, '.snowflake', 'keys'), { recursive: true });
    fs.writeFileSync(path.join(home, '.snowflake', 'keys', 'dev.p8'), 'not-a-real-key');
    fs.writeFileSync(
      path.join(home, '.snowflake', 'connections.toml'),
      [
        '[dev_login]',
        'account = "example-acct"',
        'user = "AGENT_DEV"',
        'role = "DEV_ROLE"',
        'warehouse = "EXAMPLE_WH"',
        'database = "DEV_DB"',
        'schema = "PUBLIC"',
        'authenticator = "SNOWFLAKE_JWT"',
        `private_key_path = "${path.join(home, '.snowflake', 'keys', 'dev.p8')}"`,
        '[other_login]',
        'account = "example-acct"',
        'user = "AGENT_OTHER"',
        '',
      ].join('\n'),
    );
    const ag = group('ag-dev-login', 'dev-login-folder');
    await createAgentGroup(ag);
    assignWorkgroup(ag, 'dev-login-wg');
    await ensureContainerConfig(ag.id);
    initGroupFilesystem(ag, {});

    const config = { ...containerConfig(), tools: ['snowflake:dev_login'] };
    const mounts = await buildMounts(ag, session('s-dev-login', ag.id), config, 'claude', {}, 'dev-login-wg');
    const staged = mounts.find((mount) => mount.containerPath === '/home/node/.snowflake')!.hostPath;

    // The guard parses the whole file with a real TOML parser and trusts nothing if it throws, so a second
    // `[dev_login]` header or a repeated key is a failure here too, not a merge. Only the one-line `key = value` and
    // `key = { K = "string" }` forms the stager emits are read; any other line fails as unparsed.
    const shapeOf = (toml: string): Record<string, unknown> => {
      const lines = toml.split('\n').filter((l) => l.trim());
      const headers = lines.filter((l) => l.startsWith('['));
      if (headers.length !== 1 || headers[0] !== '[dev_login]') return { headers };
      const shape: Record<string, unknown> = {};
      for (const line of lines.filter((l) => !l.startsWith('['))) {
        const kv = line.match(/^([A-Za-z0-9_]+) = (.*)$/);
        if (!kv) return { unparsed: line };
        const [, key, value] = kv;
        if (key in shape) return { duplicate: key };
        const table = value.match(/^\{ (.*) \}$/);
        if (/^"(?:[^"\\]|\\.)*"$/.test(value)) shape[key] = typeof JSON.parse(value);
        else if (table) {
          const inner: Record<string, string> = {};
          for (const pair of table[1].split(', ')) {
            const p = pair.match(/^([A-Za-z0-9_]+) = ("(?:[^"\\]|\\.)*")$/);
            if (!p || p[1] in inner) return { unparsed: line };
            inner[p[1]] = typeof JSON.parse(p[2]);
          }
          shape[key] = inner;
        } else shape[key] = `not a string: ${value}`;
      }
      return shape;
    };

    expect(
      shapeOf(fs.readFileSync(path.join(staged, 'connections.toml'), 'utf8')),
      'The staged dev-login connection changed shape. The destructive guard in davekim917/bootstrap ' +
        '(plugins/workflow-agents/hooks/guards/block-destructive-core.ts: TRUSTED_CONNECTION_KEYS and ' +
        'trustedConnectionEntry) trusts only this key set and these value types. Update it in the same change, ' +
        'or every verified dev login silently loses its exemption and its statements go to approval.',
    ).toEqual({
      account: 'string',
      user: 'string',
      role: 'string',
      warehouse: 'string',
      database: 'string',
      schema: 'string',
      authenticator: 'string',
      private_key_path: 'string',
      session_parameters: { QUERY_TAG: 'string' },
    });
  });

  it('mounts a workgroup-scoped plugin only for groups in its workgroups (src/plugin-scopes.ts)', async () => {
    const homedir = path.join(TEST_ROOT, 'home');
    fs.mkdirSync(path.join(homedir, 'plugins', 'client-plugin'), { recursive: true });
    fs.mkdirSync(path.join(homedir, 'plugins', 'shared-plugin'), { recursive: true });
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(DATA_DIR, 'plugin-scopes.json'),
      JSON.stringify({ version: 1, plugins: { 'client-plugin': ['client-wg'], 'missing-plugin': ['client-wg'] } }),
    );
    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(homedir);

    try {
      const member = group('ag-scope-member', 'scope-member');
      const outsider = group('ag-scope-outsider', 'scope-outsider');
      for (const ag of [member, outsider]) await createAgentGroup(ag);
      assignWorkgroup(member, 'client-wg');
      assignWorkgroup(outsider, 'other-wg');
      for (const ag of [member, outsider]) {
        await ensureContainerConfig(ag.id);
        initGroupFilesystem(ag, {});
      }

      const memberPaths = (
        await buildMounts(member, session('s-scope-member', member.id), containerConfig(), 'claude', {}, 'client-wg')
      ).map((mount) => mount.containerPath);
      const outsiderPaths = (
        await buildMounts(
          outsider,
          session('s-scope-outsider', outsider.id),
          containerConfig(),
          'claude',
          {},
          'other-wg',
        )
      ).map((mount) => mount.containerPath);

      expect(memberPaths).toContain('/workspace/plugins/client-plugin');
      expect(memberPaths).toContain('/workspace/plugins/shared-plugin');
      expect(outsiderPaths).not.toContain('/workspace/plugins/client-plugin');
      expect(outsiderPaths).toContain('/workspace/plugins/shared-plugin');
      expect(log.warn).toHaveBeenCalledWith(
        expect.stringContaining('Plugin scope names no ~/plugins directory'),
        expect.objectContaining({ plugin: 'missing-plugin' }),
      );
    } finally {
      homedirSpy.mockRestore();
    }
  });
});

describe('a spawn refuses a mount destination that passes through a link', () => {
  const TARGET = '/app/src';
  async function spawnSet(
    folder: string,
    prepare: (groupDir: string) => void,
    cfg: ContainerConfig = containerConfig(),
  ) {
    const ag = group(`ag-${folder}`, folder);
    await createAgentGroup(ag);
    assignWorkgroup(ag, `${folder}-wg`);
    await ensureContainerConfig(ag.id);
    initGroupFilesystem(ag, {});
    fs.mkdirSync(path.join(DATA_DIR, 'workgroups', `${folder}-wg`), { recursive: true });
    fs.writeFileSync(path.join(DATA_DIR, 'workgroups', `${folder}-wg`, '.migrated'), '');
    prepare(path.join(GROUPS_DIR, folder));
    const sess = session(`s-${folder}`, ag.id);
    const mounts = await buildMounts(ag, sess, cfg, 'claude', {});
    return { ag, sess, cfg, mounts, sessPath: sessionDir(ag.id, sess.id) };
  }

  it.each([
    [
      'the session directory, for the worktrees bind',
      '/workspace/worktrees',
      (s: { sessPath: string }) => path.join(s.sessPath, 'worktrees'),
    ],
    [
      'the session directory, for a project file',
      '/workspace/project/src',
      (s: { sessPath: string }) => path.join(s.sessPath, 'project'),
    ],
    [
      'the session directory, for the workgroup memory bind',
      '/workspace/workgroup/memory',
      (s: { sessPath: string }) => path.join(s.sessPath, 'workgroup'),
    ],
    [
      'the session directory, for the tone profiles bind',
      '/workspace/tone-profiles',
      (s: { sessPath: string }) => path.join(s.sessPath, 'tone-profiles'),
    ],
    [
      'the session directory, for an additional mount',
      '/workspace/extra/fixture-extra',
      (s: { sessPath: string }) => path.join(s.sessPath, 'extra'),
    ],
    [
      'the group directory, for a nested read-only file',
      '/workspace/agent/spawn-template.md',
      (s: { ag: AgentGroup }) => path.join(GROUPS_DIR, s.ag.folder, 'spawn-template.md'),
    ],
    [
      'the shared Claude directory, for the skills bind',
      '/home/node/.claude/skills',
      (s: { ag: AgentGroup }) => path.join(DATA_DIR, 'v2-sessions', s.ag.id, '.claude-shared', 'skills'),
    ],
  ])('in %s', async (label, destination, planted) => {
    const folder = `dest-link-${crypto.createHash('sha256').update(label).digest('hex').slice(0, 8)}`;
    const extraSource = path.join(TEST_ROOT, `${folder}-extra`);
    fs.mkdirSync(extraSource, { recursive: true });
    fs.writeFileSync(
      path.join(TEST_ROOT, 'mount-allowlist.json'),
      JSON.stringify({ allowedRoots: [{ path: extraSource, allowReadWrite: true }], blockedPatterns: [] }),
    );
    fs.mkdirSync(path.join(TEST_ROOT, 'tone-profiles'), { recursive: true });
    const set = await spawnSet(
      folder,
      (groupDir) => {
        fs.mkdirSync(path.join(groupDir, 'channel-instructions'), { recursive: true });
        fs.writeFileSync(path.join(groupDir, 'channel-instructions', 'lab.md'), 'fixture');
      },
      {
        ...containerConfig(),
        additionalMounts: [{ hostPath: extraSource, containerPath: 'fixture-extra', readonly: false }],
      },
    );
    expect(set.mounts.map((m) => m.containerPath)).toContain(destination);
    const link = planted(set);
    fs.rmSync(link, { recursive: true, force: true });
    fs.symlinkSync(TARGET, link);

    await expect(buildContainerArgs(set.mounts, folder, set.sess.id, set.ag, set.cfg, 'claude', {})).rejects.toThrow(
      `${link} is a link to ${TARGET}`,
    );
  });

  it('refuses a link at a file mount destination and writes nothing where it points', async () => {
    const folder = 'dest-link-host-write';
    const target = path.join(TEST_ROOT, `${folder}-elsewhere`, 'planted.md');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const extraRoot = path.join(TEST_ROOT, `${folder}-extra`);
    fs.mkdirSync(extraRoot, { recursive: true });
    fs.writeFileSync(path.join(extraRoot, 'notes.md'), 'fixture');
    fs.writeFileSync(
      path.join(TEST_ROOT, 'mount-allowlist.json'),
      JSON.stringify({ allowedRoots: [{ path: extraRoot, allowReadWrite: false }], blockedPatterns: [] }),
    );
    const set = await spawnSet(folder, () => {}, {
      ...containerConfig(),
      additionalMounts: [{ hostPath: path.join(extraRoot, 'notes.md'), containerPath: 'notes.md', readonly: true }],
    });
    expect(set.mounts.map((m) => m.containerPath)).toContain('/workspace/extra/notes.md');
    const link = path.join(set.sessPath, 'extra', 'notes.md');
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(target, link);

    await expect(buildContainerArgs(set.mounts, folder, set.sess.id, set.ag, set.cfg, 'claude', {})).rejects.toThrow(
      `${link} is a link to ${target}`,
    );
    expect(fs.existsSync(target)).toBe(false);
  });

  it('never writes a workspace stub through a link hidden under another bind', async () => {
    const folder = 'dest-link-hidden-stub';
    const target = path.join(TEST_ROOT, `${folder}-elsewhere`, 'planted.lock');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const set = await spawnSet(folder, () => {
      fs.mkdirSync(path.join(DATA_DIR, 'workgroups', folder), { recursive: true });
      fs.writeFileSync(path.join(DATA_DIR, 'workgroups', folder, '.migrated'), '');
    });
    expect(set.mounts.map((m) => m.containerPath)).toContain('/workspace/workgroup');
    expect(set.mounts.map((m) => m.containerPath)).toContain('/workspace/workgroup/.memory-write.lock');
    fs.mkdirSync(path.join(set.sessPath, 'workgroup'), { recursive: true });
    fs.symlinkSync(target, path.join(set.sessPath, 'workgroup', '.memory-write.lock'));

    await buildContainerArgs(set.mounts, folder, set.sess.id, set.ag, set.cfg, 'claude', {});
    expect(fs.existsSync(target)).toBe(false);
  });

  it('renders a spawn whose hidden link sits under another bind, while channel instructions skip it conservatively', async () => {
    const folder = 'dest-link-hidden-ci';
    const target = path.join(TEST_ROOT, `${folder}-elsewhere`, 'planted.lock');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    let planted = '';
    const set = await spawnSet(folder, (groupDir) => {
      fs.mkdirSync(path.join(DATA_DIR, 'workgroups', folder), { recursive: true });
      fs.writeFileSync(path.join(DATA_DIR, 'workgroups', folder, '.migrated'), '');
      fs.mkdirSync(path.join(groupDir, 'channel-instructions'), { recursive: true });
      fs.writeFileSync(path.join(groupDir, 'channel-instructions', 'lab.md'), 'lab rules');
      planted = path.join(sessionDir(`ag-${folder}`, `s-${folder}`), 'workgroup', '.memory-write.lock');
      fs.mkdirSync(path.dirname(planted), { recursive: true });
      fs.symlinkSync(target, planted);
    });
    expect(set.mounts.map((m) => m.containerPath)).toContain('/workspace/workgroup/.memory-write.lock');
    expect(set.mounts.some((m) => m.containerPath.startsWith('/workspace/channel-instructions/'))).toBe(false);
    expect(log.warn).toHaveBeenCalledWith(
      'Skipping channel-instructions mounts: another bind could land on their directory',
      expect.objectContaining({ path: planted, target }),
    );

    await expect(buildContainerArgs(set.mounts, folder, set.sess.id, set.ag, set.cfg, 'claude', {})).resolves.toContain(
      '--rm',
    );
    expect(fs.existsSync(target)).toBe(false);
  });

  it('refuses an additional mount whose destination is spelled with a trailing slash', async () => {
    const folder = 'dest-link-trailing-slash';
    const extraSource = path.join(TEST_ROOT, `${folder}-extra`);
    fs.mkdirSync(extraSource, { recursive: true });
    fs.writeFileSync(
      path.join(TEST_ROOT, 'mount-allowlist.json'),
      JSON.stringify({ allowedRoots: [{ path: extraSource, allowReadWrite: true }], blockedPatterns: [] }),
    );
    const set = await spawnSet(folder, () => {}, {
      ...containerConfig(),
      additionalMounts: [{ hostPath: extraSource, containerPath: 'fixture-extra/', readonly: false }],
    });
    expect(set.mounts.map((m) => m.containerPath)).toContain('/workspace/extra/fixture-extra');
    const link = path.join(set.sessPath, 'extra', 'fixture-extra');
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(TARGET, link);

    await expect(buildContainerArgs(set.mounts, folder, set.sess.id, set.ag, set.cfg, 'claude', {})).rejects.toThrow(
      `${link} is a link to ${TARGET}`,
    );
  });

  it('renders and stubs a provider mount given to the renderer with a non-canonical destination at its canonical path', async () => {
    const folder = 'dest-canonical-render';
    const source = path.join(TEST_ROOT, `${folder}-source`);
    fs.mkdirSync(source, { recursive: true });
    const set = await spawnSet(folder, () => {});
    const mounts = [
      ...set.mounts,
      { hostPath: source, containerPath: '/workspace//fixture-provider/./', readonly: true },
    ];

    const args = await buildContainerArgs(mounts, folder, set.sess.id, set.ag, set.cfg, 'claude', {});

    expect(args).toContain(`${source}:/workspace/fixture-provider:ro`);
    expect(args.some((arg) => arg.includes('/workspace//fixture-provider'))).toBe(false);
    expect(fs.statSync(path.join(set.sessPath, 'fixture-provider')).isDirectory()).toBe(true);
  });
});

describe('worker agent defs reach a container through the plugin, never a host copy', async () => {
  it('leaves .claude-shared/agents untouched, ships no trunk defs, and composes no roster fragment', async () => {
    const ag = group('ag-worker-defs', 'worker-defs');
    await createAgentGroup(ag);
    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    initGroupFilesystem(ag, {});
    const agentsDir = path.join(DATA_DIR, 'v2-sessions', ag.id, '.claude-shared', 'agents');
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.writeFileSync(path.join(agentsDir, 'custom-op.md'), 'operator-owned\n');
    fs.writeFileSync(path.join(agentsDir, 'worker-frontier.md'), 'old managed definition\n');

    await buildMounts(ag, session('s-wd', ag.id), containerConfig(), 'claude', {});

    expect(fs.readdirSync(agentsDir).sort()).toEqual(['custom-op.md', 'worker-frontier.md']);
    const trunkDefs = fs.existsSync(path.join(process.cwd(), 'container', 'agents'))
      ? fs.readdirSync(path.join(process.cwd(), 'container', 'agents')).filter((e) => e.endsWith('.md'))
      : [];
    expect(trunkDefs, 'container/agents/ must stay empty — delegation ships in the plugin').toEqual([]);
    expect(
      fs.existsSync(
        path.join(
          process.cwd(),
          'container',
          'agent-runner',
          'src',
          'mcp-tools',
          'orchestrator-workers.instructions.md',
        ),
      ),
    ).toBe(false);
    expect(fs.readFileSync(path.join(GROUPS_DIR, ag.folder, 'CLAUDE.md'), 'utf-8')).not.toContain(
      'module-orchestrator-workers.md',
    );
  });
});

describe('retired mirror snapshot topology', async () => {
  it('does not expose old mirror-backed snapshots as repository canonicals', async () => {
    const ag = group('ag-snap', 'snap-group');
    await createAgentGroup(ag);
    assignWorkgroup(ag, 'wg-snap');
    await ensureContainerConfig(ag.id);
    fs.mkdirSync(path.join(GROUPS_DIR, ag.folder), { recursive: true });

    const wgShared = path.join(DATA_DIR, 'workgroups', 'wg-snap');
    // .migrated marker forces the workgroup mount on even though the test
    // config pins WORKGROUP_SHARED_FS=false.
    fs.mkdirSync(wgShared, { recursive: true });
    fs.writeFileSync(path.join(wgShared, '.migrated'), '');
    fs.mkdirSync(path.join(wgShared, '.repos', 'proj.git'), { recursive: true });
    fs.mkdirSync(path.join(wgShared, 'proj', '.git'), { recursive: true });
    // A mirror with no snapshot yet must NOT produce a mount.
    fs.mkdirSync(path.join(wgShared, '.repos', 'pending.git'), { recursive: true });

    const mounts = await buildMounts(ag, session('s-snap', ag.id), containerConfig(), 'claude', {}, 'wg-snap');
    const snap = mounts.find((m) => m.containerPath === '/workspace/workgroup/proj');
    expect(snap).toBeUndefined();
    expect(mounts.find((m) => m.containerPath === '/workspace/workgroup/pending')).toBeUndefined();
  });
});

describe('symlink overlay workgroup allowlist', async () => {
  it('skips an absolute same-workgroup alias, whose only destination is the link, and refuses outside targets', async () => {
    const ag = group('ag-sym', 'sym-main');
    const sib = group('ag-sym-sib', 'sym-sib');
    const outsider = group('ag-out', 'out-group');
    await createAgentGroup(ag);
    await createAgentGroup(sib);
    await createAgentGroup(outsider);
    assignWorkgroup(ag, 'wg-sym');
    assignWorkgroup(sib, 'wg-sym');
    assignWorkgroup(outsider, 'wg-other');
    await ensureContainerConfig(ag.id);

    const groupDir = path.join(GROUPS_DIR, ag.folder);
    const sibTarget = path.join(GROUPS_DIR, sib.folder, 'SHARED-REPO');
    const outsiderTarget = path.join(GROUPS_DIR, outsider.folder, 'SECRET');
    const hostTarget = path.join(TEST_ROOT, 'host-secret');
    fs.mkdirSync(groupDir, { recursive: true });
    fs.mkdirSync(sibTarget, { recursive: true });
    fs.mkdirSync(outsiderTarget, { recursive: true });
    fs.mkdirSync(hostTarget, { recursive: true });
    fs.symlinkSync(sibTarget, path.join(groupDir, 'SHARED-REPO'));
    fs.symlinkSync(`../${outsider.folder}/SECRET`, path.join(groupDir, 'STOLEN'));
    fs.symlinkSync(hostTarget, path.join(groupDir, 'HOST'));

    const mounts = await buildMounts(ag, session('s-sym', ag.id), containerConfig(), 'claude', {}, 'wg-sym');
    const containerPaths = mounts.map((m) => m.containerPath);
    expect(containerPaths).not.toContain('/workspace/agent/SHARED-REPO');
    expect(mounts.some((m) => m.hostPath === sibTarget)).toBe(false);
    expect(log.warn).toHaveBeenCalledWith(
      'Skipping symlink-overlay alias: its only destination is the link itself',
      expect.objectContaining({ link: path.join(groupDir, 'SHARED-REPO'), target: sibTarget }),
    );
    expect(mounts.some((m) => m.hostPath === outsiderTarget)).toBe(false);
    expect(log.warn).toHaveBeenCalledWith(
      'Refusing symlink-overlay mount outside workgroup boundary',
      expect.objectContaining({ link: path.join(groupDir, 'STOLEN'), target: outsiderTarget }),
    );
    expect(containerPaths).not.toContain('/workspace/agent/HOST');
  });

  it('declares the redirected destination for an upward-escaping relative symlink', async () => {
    const ag = group('ag-rel', 'rel-main');
    const sib = group('ag-rel-sib', 'rel-sib');
    await createAgentGroup(ag);
    await createAgentGroup(sib);
    assignWorkgroup(ag, 'wg-rel');
    assignWorkgroup(sib, 'wg-rel');
    await ensureContainerConfig(ag.id);

    const groupDir = path.join(GROUPS_DIR, ag.folder);
    fs.mkdirSync(groupDir, { recursive: true });
    fs.mkdirSync(path.join(GROUPS_DIR, sib.folder, 'SHARED-REL'), { recursive: true });
    // clone-as-codex's relative-symlink pattern. Docker resolves the mount
    // destination through the container FS, where /workspace/agent IS this
    // group dir — so `../rel-sib/SHARED-REL` really attaches at
    // /workspace/rel-sib/SHARED-REL, inside the session-dir bind. Declaring
    // that path lets spawnContainer pre-create the parent as the host user
    // instead of leaving runc to create it root-owned.
    fs.symlinkSync('../rel-sib/SHARED-REL', path.join(groupDir, 'SHARED-REL'));
    // An absolute target could bind only at the link itself, which runc would follow: skipped.
    fs.mkdirSync(path.join(GROUPS_DIR, sib.folder, 'SHARED-ABS'), { recursive: true });
    fs.symlinkSync(path.join(GROUPS_DIR, sib.folder, 'SHARED-ABS'), path.join(groupDir, 'SHARED-ABS'));

    const mounts = await buildMounts(ag, session('s-rel', ag.id), containerConfig(), 'claude', {}, 'wg-rel');
    const containerPaths = mounts.map((m) => m.containerPath);
    expect(containerPaths).toContain('/workspace/rel-sib/SHARED-REL');
    expect(containerPaths).not.toContain('/workspace/agent/SHARED-REL');
    expect(containerPaths).not.toContain('/workspace/agent/SHARED-ABS');
    expect(log.warn).toHaveBeenCalledWith(
      'Skipping symlink-overlay alias: its only destination is the link itself',
      expect.objectContaining({
        link: path.join(groupDir, 'SHARED-ABS'),
        target: path.join(GROUPS_DIR, sib.folder, 'SHARED-ABS'),
      }),
    );
    expect(mounts.find((m) => m.containerPath === '/workspace/rel-sib/SHARED-REL')?.hostPath).toBe(
      fs.realpathSync(path.join(GROUPS_DIR, sib.folder, 'SHARED-REL')),
    );
  });

  it('redirects relative targets that escape only after normalization', async () => {
    const ag = group('ag-norm', 'norm-main');
    const sib = group('ag-norm-sib', 'norm-sib');
    await createAgentGroup(ag);
    await createAgentGroup(sib);
    assignWorkgroup(ag, 'wg-norm');
    assignWorkgroup(sib, 'wg-norm');
    await ensureContainerConfig(ag.id);

    const groupDir = path.join(GROUPS_DIR, ag.folder);
    fs.mkdirSync(groupDir, { recursive: true });
    // Neither target starts with `../`, but both normalize outside
    // /workspace/agent — a textual prefix test sends them down the literal
    // branch, whose stub Docker never uses, and runc creates the parent root.
    fs.mkdirSync(path.join(GROUPS_DIR, sib.folder, 'DOT-REL'), { recursive: true });
    fs.symlinkSync('./../norm-sib/DOT-REL', path.join(groupDir, 'DOT-REL'));
    fs.mkdirSync(path.join(GROUPS_DIR, sib.folder, 'DEEP-REL'), { recursive: true });
    // `sub` must exist for the target to resolve host-side at all — the loop
    // skips unresolvable links before classification ever runs.
    fs.mkdirSync(path.join(groupDir, 'sub'), { recursive: true });
    fs.symlinkSync('sub/../../norm-sib/DEEP-REL', path.join(groupDir, 'DEEP-REL'));

    const mounts = await buildMounts(ag, session('s-norm', ag.id), containerConfig(), 'claude', {}, 'wg-norm');
    const containerPaths = mounts.map((m) => m.containerPath);
    expect(containerPaths).toContain('/workspace/norm-sib/DOT-REL');
    expect(containerPaths).not.toContain('/workspace/agent/DOT-REL');
    expect(containerPaths).toContain('/workspace/norm-sib/DEEP-REL');
    expect(containerPaths).not.toContain('/workspace/agent/DEEP-REL');
  });

  it('redirects through an intermediate symlink that only the filesystem can resolve', async () => {
    const ag = group('ag-chain', 'chain-main');
    const sib = group('ag-chain-sib', 'chain-sib');
    await createAgentGroup(ag);
    await createAgentGroup(sib);
    assignWorkgroup(ag, 'wg-chain');
    assignWorkgroup(sib, 'wg-chain');
    await ensureContainerConfig(ag.id);

    const groupDir = path.join(GROUPS_DIR, ag.folder);
    fs.mkdirSync(path.join(groupDir, 'sub'), { recursive: true });
    fs.mkdirSync(path.join(GROUPS_DIR, sib.folder, 'T'), { recursive: true });
    // `jump` is itself a symlink out to the sibling, so the top-level link's
    // text (`sub/jump/T`) normalizes to /workspace/agent/sub/jump/T while the
    // container really attaches at /workspace/chain-sib/T. No lexical rule can
    // see this; only resolution can.
    fs.symlinkSync('../../chain-sib', path.join(groupDir, 'sub', 'jump'));
    fs.symlinkSync('sub/jump/T', path.join(groupDir, 'CHAINED'));

    const mounts = await buildMounts(ag, session('s-chain', ag.id), containerConfig(), 'claude', {}, 'wg-chain');
    const containerPaths = mounts.map((m) => m.containerPath);
    expect(containerPaths).toContain('/workspace/chain-sib/T');
    expect(containerPaths).not.toContain('/workspace/agent/CHAINED');
    expect(containerPaths).not.toContain('/workspace/agent/sub/jump/T');
  });
});

describe('buildMounts symlink overlay', () => {
  const OWN = 'overlay-own';
  const SIBLING = 'overlay-sibling';
  const WORKGROUP = 'overlay-wg';
  const ownDir = path.join(GROUPS_DIR, OWN);
  const siblingDir = path.join(GROUPS_DIR, SIBLING);
  const REFUSED = 'Refusing symlink-overlay mount of a group root or container.json';

  beforeEach(() => vi.mocked(log.warn).mockClear());

  async function mountsWith(plant: () => void, contribution: ProviderContainerContribution = {}) {
    const own = group('ag-overlay-own', OWN);
    const sibling = group('ag-overlay-sibling', SIBLING);
    for (const ag of [own, sibling]) {
      await createAgentGroup(ag);
      assignWorkgroup(ag, WORKGROUP);
      await ensureContainerConfig(ag.id);
      initGroupFilesystem(ag, {});
      fs.writeFileSync(path.join(GROUPS_DIR, ag.folder, 'container.json'), '{}\n');
    }
    fs.mkdirSync(path.join(siblingDir, 'notes'));
    fs.writeFileSync(path.join(siblingDir, 'notes', 'shared.md'), 'shared\n');
    plant();
    return buildMounts(own, session('s-overlay', own.id), containerConfig(), 'claude', contribution, WORKGROUP);
  }

  function linkThroughHop(target: string): void {
    fs.mkdirSync(path.join(ownDir, '.hop'));
    fs.symlinkSync(target, path.join(ownDir, '.hop', 'next'));
    fs.symlinkSync('.hop/next', path.join(ownDir, 'planted'));
  }

  // A member whose real directory sits inside the workgroup shared tree, the one allowed root that can contain a group.
  function nestSiblingInSharedTree(): string {
    const nest = path.join(workgroupSharedDir(WORKGROUP), 'nest');
    fs.mkdirSync(nest, { recursive: true });
    fs.renameSync(siblingDir, path.join(nest, SIBLING));
    fs.symlinkSync(path.join(nest, SIBLING), siblingDir);
    return nest;
  }

  it.each<[string, () => void]>([
    ["the agent's own folder", () => fs.symlinkSync(`../${OWN}`, path.join(ownDir, 'planted'))],
    ["a sibling's folder", () => fs.symlinkSync(`../${SIBLING}`, path.join(ownDir, 'planted'))],
    [
      "the agent's own config by host path",
      () => fs.symlinkSync(path.join(ownDir, 'container.json'), path.join(ownDir, 'planted')),
    ],
    ["the agent's own config by name", () => fs.symlinkSync('container.json', path.join(ownDir, 'planted'))],
    ["a sibling's config", () => fs.symlinkSync(`../${SIBLING}/container.json`, path.join(ownDir, 'planted'))],
    ["a sibling's folder through a chain", () => linkThroughHop(`../../${SIBLING}`)],
    ["a sibling's config through a chain", () => linkThroughHop(`../../${SIBLING}/container.json`)],
    ['a directory holding a group', () => fs.symlinkSync(nestSiblingInSharedTree(), path.join(ownDir, 'planted'))],
  ])('refuses a link to %s, and still spawns', async (_label, plant) => {
    const mounts = await mountsWith(plant);

    const realSibling = fs.realpathSync(siblingDir);
    const exposed = mounts.filter(
      (m) =>
        m.containerPath !== '/workspace/agent' &&
        !m.readonly &&
        (path.basename(m.hostPath) === 'container.json' ||
          [ownDir, realSibling].some((root) => m.hostPath === root || root.startsWith(m.hostPath + path.sep))),
    );
    expect(exposed).toEqual([]);
    expect(mounts.filter((m) => m.containerPath === '/workspace/agent/container.json')).toEqual([
      {
        hostPath: path.join(ownDir, 'container.json'),
        containerPath: '/workspace/agent/container.json',
        readonly: true,
      },
    ]);
    expect(log.warn).toHaveBeenCalledWith(
      REFUSED,
      expect.objectContaining({ agentGroupId: 'ag-overlay-own', link: path.join(ownDir, 'planted') }),
    );
  });

  it('keeps a per-file link and a sub-directory link into a sibling, read-only', async () => {
    const mounts = await mountsWith(() => {
      fs.symlinkSync(`../${SIBLING}/notes/shared.md`, path.join(ownDir, 'shared.md'));
      fs.symlinkSync(`../${SIBLING}/notes`, path.join(ownDir, 'notes'));
    });

    expect(vi.mocked(log.warn).mock.calls.filter(([message]) => message === REFUSED)).toEqual([]);
    expect(mounts).toContainEqual(
      expect.objectContaining({
        hostPath: path.join(siblingDir, 'notes', 'shared.md'),
        containerPath: `/workspace/${SIBLING}/notes/shared.md`,
        readonly: true,
      }),
    );
    expect(mounts).toContainEqual(
      expect.objectContaining({
        hostPath: path.join(siblingDir, 'notes'),
        containerPath: `/workspace/${SIBLING}/notes`,
        readonly: true,
      }),
    );
  });

  it("keeps a link inside the agent's own folder writable", async () => {
    const mounts = await mountsWith(() => {
      fs.mkdirSync(path.join(ownDir, 'work', 'area'), { recursive: true });
      fs.symlinkSync('work/area', path.join(ownDir, 'area'));
    });

    expect(mounts).toContainEqual(
      expect.objectContaining({
        hostPath: path.join(ownDir, 'work', 'area'),
        containerPath: '/workspace/agent/work/area',
        readonly: false,
      }),
    );
  });

  it("re-protects a member's config from a writable mount that reaches it by another route", async () => {
    const mounts = await mountsWith(() => {}, {
      mounts: [{ hostPath: siblingDir, containerPath: '/workspace/extra/from-provider', readonly: false }],
    });

    expect(mounts).toContainEqual(
      expect.objectContaining({
        hostPath: path.join(siblingDir, 'container.json'),
        containerPath: '/workspace/extra/from-provider/container.json',
        readonly: true,
      }),
    );
    // A second bind at this path is a Docker error, and every spawn would die on it.
    expect(mounts.filter((m) => m.containerPath === '/workspace/agent/container.json')).toHaveLength(1);
  });

  describe('bind sources', () => {
    const LEFT = 'Refusing bind source that leaves the agent-writable trees';
    const OVER = 'Refusing writable bind over a read-only path';
    const TONES = '/workspace/tone-profiles-group';
    const tones = path.join(ownDir, 'tone-profiles');
    const toneMount = (mounts: Awaited<ReturnType<typeof mountsWith>>) =>
      mounts.filter((m) => m.containerPath === TONES);

    it('drops a bind whose source is a link to data/, and still spawns', async () => {
      const mounts = await mountsWith(() => {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        fs.symlinkSync(DATA_DIR, tones);
      });

      expect(toneMount(mounts)).toEqual([]);
      expect(log.warn).toHaveBeenCalledWith(
        LEFT,
        expect.objectContaining({ agentGroupId: 'ag-overlay-own', source: tones, target: fs.realpathSync(DATA_DIR) }),
      );
    });

    it('holds for a bind it has never heard of, from a session folder or a writable source', async () => {
      const sessionLink = path.join(sessionDir('ag-overlay-own', 's-overlay'), 'planted');
      const ownLink = path.join(ownDir, 'planted-rw');
      const mounts = await mountsWith(
        () => {
          fs.mkdirSync(path.dirname(sessionLink), { recursive: true });
          fs.mkdirSync(DATA_DIR, { recursive: true });
          fs.symlinkSync(DATA_DIR, sessionLink);
          fs.symlinkSync(DATA_DIR, ownLink);
        },
        {
          mounts: [
            { hostPath: sessionLink, containerPath: '/workspace/extra/from-session', readonly: true },
            { hostPath: ownLink, containerPath: '/workspace/extra/from-group', readonly: false },
          ],
        },
      );

      expect(mounts.filter((m) => m.containerPath.startsWith('/workspace/extra/'))).toEqual([]);
    });

    it('drops a source whose link leads nowhere', async () => {
      const dangling = path.join(ownDir, 'planted-dangling');
      const mounts = await mountsWith(() => fs.symlinkSync(path.join(ownDir, 'gone'), dangling), {
        mounts: [{ hostPath: dangling, containerPath: '/workspace/extra/dangling', readonly: true }],
      });

      expect(mounts.filter((m) => m.containerPath === '/workspace/extra/dangling')).toEqual([]);
      expect(log.warn).toHaveBeenCalledWith(LEFT, expect.objectContaining({ source: dangling, target: null }));
    });

    it('keeps a source that does not exist yet, which Docker creates', async () => {
      const later = path.join(ownDir, 'not-yet');
      const mounts = await mountsWith(() => {}, {
        mounts: [{ hostPath: later, containerPath: '/workspace/extra/later', readonly: true }],
      });

      expect(mounts).toContainEqual({ hostPath: later, containerPath: '/workspace/extra/later', readonly: true });
    });

    it('drops a missing source behind a dangling link, which Docker would create at the far end', async () => {
      const under = path.join(ownDir, 'planted-dangling', 'inner');
      const mounts = await mountsWith(
        () => fs.symlinkSync(path.join(TEST_ROOT, 'outside-group'), path.join(ownDir, 'planted-dangling')),
        { mounts: [{ hostPath: under, containerPath: '/workspace/extra/under', readonly: true }] },
      );

      expect(mounts.filter((m) => m.containerPath === '/workspace/extra/under')).toEqual([]);
    });

    it("leaves a source outside the agent's trees alone", async () => {
      const outside = path.join(TEST_ROOT, 'host-owned');
      const target = path.join(TEST_ROOT, 'host-owned-target');
      const mounts = await mountsWith(
        () => {
          fs.mkdirSync(target);
          fs.symlinkSync(target, outside);
        },
        { mounts: [{ hostPath: outside, containerPath: '/workspace/extra/host', readonly: true }] },
      );

      expect(mounts).toContainEqual({ hostPath: outside, containerPath: '/workspace/extra/host', readonly: true });
    });

    it.each<[string, () => void, string]>([
      ['a real folder', () => fs.mkdirSync(tones), tones],
      [
        "a link inside the agent's own folder",
        () => {
          fs.mkdirSync(path.join(ownDir, 'voices'));
          fs.symlinkSync('voices', tones);
        },
        path.join(ownDir, 'voices'),
      ],
      ['a link into a sibling', () => fs.symlinkSync(`../${SIBLING}/notes`, tones), path.join(siblingDir, 'notes')],
    ])('binds %s by its resolved path', async (_label, plant, resolved) => {
      const mounts = await mountsWith(plant);

      expect(toneMount(mounts)).toMatchObject([{ hostPath: resolved, containerPath: TONES, readonly: true }]);
    });

    it('a link swapped after the check moves nothing: the bind already names the real folder', async () => {
      const mounts = await mountsWith(() => {
        fs.mkdirSync(path.join(ownDir, 'voices'));
        fs.symlinkSync('voices', tones);
      });

      fs.unlinkSync(tones);
      fs.symlinkSync(DATA_DIR, tones);

      expect(toneMount(mounts)).toEqual([
        { hostPath: path.join(ownDir, 'voices'), containerPath: TONES, readonly: true },
      ]);
      expect(() => assertMountSourcesPinned(mounts)).not.toThrow();
    });

    it('a real folder swapped for a link after the check aborts the spawn', async () => {
      const mounts = await mountsWith(() => fs.mkdirSync(tones));

      fs.renameSync(tones, `${tones}-moved`);
      fs.symlinkSync(DATA_DIR, tones);

      expect(() => assertMountSourcesPinned(mounts)).toThrow(/Bind source changed before spawn/);
    });

    it.each<[string, () => void, ProviderContainerContribution]>([
      ['an overlay', () => fs.symlinkSync(`../${SIBLING}/notes`, path.join(ownDir, 'notes')), {}],
      [
        'a bind no overlay recorded',
        () => {},
        {
          mounts: [
            { hostPath: path.join(siblingDir, 'notes'), containerPath: '/workspace/extra/sibling', readonly: true },
          ],
        },
      ],
    ])(
      "a sibling's folder swapped for a link after the check aborts the spawn: %s",
      async (_label, plant, contribution) => {
        const mounts = await mountsWith(plant, contribution);
        const notes = path.join(siblingDir, 'notes');

        expect(() => assertMountSourcesPinned(mounts)).not.toThrow();
        fs.renameSync(notes, `${notes}-moved`);
        fs.symlinkSync(DATA_DIR, notes);

        expect(() => assertMountSourcesPinned(mounts)).toThrow(/Bind source changed before spawn/);
      },
    );

    it("never binds the agent's own plugins writable through an absolute link: the alias is skipped", async () => {
      const plugins = path.join(ownDir, 'plugins');
      const mounts = await mountsWith(() => fs.symlinkSync(plugins, path.join(ownDir, 'planted')));

      expect(mounts.some((m) => m.containerPath === '/workspace/agent/planted')).toBe(false);
      expect(mounts.filter((m) => m.hostPath === plugins && !m.readonly)).toEqual([]);
      expect(log.warn).toHaveBeenCalledWith(
        'Skipping symlink-overlay alias: its only destination is the link itself',
        expect.objectContaining({ link: path.join(ownDir, 'planted'), target: plugins }),
      );
    });

    it("never binds a sub-folder of the agent's own plugins writable through an absolute link", async () => {
      const inner = path.join(ownDir, 'plugins', 'inner');
      const mounts = await mountsWith(() => {
        fs.mkdirSync(inner);
        fs.symlinkSync(inner, path.join(ownDir, 'planted'));
      });

      expect(mounts.some((m) => m.containerPath === '/workspace/agent/planted')).toBe(false);
      expect(mounts.filter((m) => m.hostPath === inner && !m.readonly)).toEqual([]);
      expect(log.warn).toHaveBeenCalledWith(
        'Skipping symlink-overlay alias: its only destination is the link itself',
        expect.objectContaining({ link: path.join(ownDir, 'planted'), target: inner }),
      );
    });

    it("refuses a link by name onto the agent's own plugins: a second bind there would kill the spawn", async () => {
      const mounts = await mountsWith(() => fs.symlinkSync('plugins', path.join(ownDir, 'planted')));

      expect(mounts.filter((m) => m.containerPath === '/workspace/agent/plugins')).toEqual([
        { hostPath: path.join(ownDir, 'plugins'), containerPath: '/workspace/agent/plugins', readonly: true },
      ]);
      expect(log.warn).toHaveBeenCalledWith(
        OVER,
        expect.objectContaining({ agentGroupId: 'ag-overlay-own', containerPath: '/workspace/agent/plugins' }),
      );
    });
  });
});

describe('workgroup read-only paths', async () => {
  function writeReadonlyPolicy(workgroups: Record<string, string[]>): void {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(path.join(DATA_DIR, 'workgroup-readonly-paths.json'), JSON.stringify({ version: 1, workgroups }));
  }

  // The `.migrated` marker turns on the read-write workgroup mount without the
  // global shared-FS flag, which this file's config mock leaves off.
  async function workgroupMember(id: string, workgroupId: string, sharedFs: boolean): Promise<AgentGroup> {
    const ag = group(id, id);
    await createAgentGroup(ag);
    assignWorkgroup(ag, workgroupId);
    await ensureContainerConfig(ag.id);
    const wgRoot = path.join(DATA_DIR, 'workgroups', workgroupId);
    fs.mkdirSync(path.join(wgRoot, 'releases', 'ops'), { recursive: true });
    if (sharedFs) fs.writeFileSync(path.join(wgRoot, '.migrated'), '');
    return ag;
  }

  const shape = (mounts: Awaited<ReturnType<typeof buildMounts>>) =>
    mounts.map((m) => `${m.containerPath}:${m.readonly ? 'ro' : 'rw'}`);

  it('binds a declared subpath read-only after the read-write workgroup mount, pinning its parent', async () => {
    const ag = await workgroupMember('ag-ro-declared', 'wg-ro', true);
    writeReadonlyPolicy({ 'wg-ro': ['releases/ops'] });
    const wgRoot = fs.realpathSync(path.join(DATA_DIR, 'workgroups', 'wg-ro'));

    const mounts = await buildMounts(ag, session('s-ro-declared', ag.id), containerConfig(), 'claude', {}, 'wg-ro');

    const parent = mounts.findIndex((m) => m.containerPath === '/workspace/workgroup');
    const pin = mounts.findIndex((m) => m.containerPath === '/workspace/workgroup/releases');
    const overlay = mounts.findIndex((m) => m.containerPath === '/workspace/workgroup/releases/ops');
    expect(parent).toBeGreaterThanOrEqual(0);
    expect(mounts[parent].readonly).toBe(false);
    expect(pin).toBeGreaterThan(parent);
    expect(mounts[pin]).toMatchObject({ hostPath: path.join(wgRoot, 'releases'), readonly: false });
    expect(overlay).toBeGreaterThan(pin);
    expect(mounts[overlay]).toMatchObject({ hostPath: path.join(wgRoot, 'releases', 'ops'), readonly: true });
  });

  it('leaves a workgroup that declares nothing unchanged', async () => {
    const ag = await workgroupMember('ag-ro-silent', 'wg-silent', true);
    const before = shape(
      await buildMounts(ag, session('s-ro-silent', ag.id), containerConfig(), 'claude', {}, 'wg-silent'),
    );
    writeReadonlyPolicy({ 'wg-elsewhere': ['releases/ops'] });
    const after = shape(
      await buildMounts(ag, session('s-ro-silent', ag.id), containerConfig(), 'claude', {}, 'wg-silent'),
    );

    expect(after).toEqual(before);
    expect(after).toContain('/workspace/workgroup:rw');
  });

  it('adds nothing in memory-only mode, where the workgroup tree is not mounted', async () => {
    const ag = await workgroupMember('ag-ro-memonly', 'wg-memonly', false);
    writeReadonlyPolicy({ 'wg-memonly': ['releases/ops'] });

    const mounts = shape(
      await buildMounts(ag, session('s-ro-memonly', ag.id), containerConfig(), 'claude', {}, 'wg-memonly'),
    );

    expect(mounts).not.toContain('/workspace/workgroup:rw');
    expect(mounts.some((m) => m.startsWith('/workspace/workgroup/releases'))).toBe(false);
  });

  it('skips a declared subpath that does not exist', async () => {
    const ag = await workgroupMember('ag-ro-missing', 'wg-missing', true);
    writeReadonlyPolicy({ 'wg-missing': ['releases/not-there'] });

    const mounts = shape(
      await buildMounts(ag, session('s-ro-missing', ag.id), containerConfig(), 'claude', {}, 'wg-missing'),
    );

    expect(mounts).toContain('/workspace/workgroup:rw');
    expect(mounts.some((m) => m.startsWith('/workspace/workgroup/releases'))).toBe(false);
  });

  it.each([
    ['an absolute', (_groupDir: string, releases: string) => releases],
    ['a relative', (groupDir: string, releases: string) => path.relative(groupDir, releases)],
  ])(
    'skips %s group-dir link into the workgroup tree, leaving no writable path to a read-only subpath',
    async (_kind, raw) => {
      const ag = await workgroupMember(`ag-ro-link-${_kind.length}`, `wg-link-${_kind.length}`, true);
      writeReadonlyPolicy({ [`wg-link-${_kind.length}`]: ['releases/ops'] });
      const groupDir = path.join(GROUPS_DIR, ag.folder);
      fs.mkdirSync(groupDir, { recursive: true });
      const releases = path.join(DATA_DIR, 'workgroups', `wg-link-${_kind.length}`, 'releases');
      fs.mkdirSync(releases, { recursive: true });
      fs.symlinkSync(raw(groupDir, releases), path.join(groupDir, 'rel'));

      const mounts = shape(
        await buildMounts(
          ag,
          session(`s-ro-link-${_kind.length}`, ag.id),
          containerConfig(),
          'claude',
          {},
          `wg-link-${_kind.length}`,
        ),
      );

      expect(mounts.filter((m) => m.startsWith('/workspace/agent/rel'))).toEqual([]);
      expect(log.warn).toHaveBeenCalledWith(
        'Skipping symlink-overlay alias: its only destination is the link itself',
        expect.objectContaining({ link: path.join(groupDir, 'rel'), target: raw(groupDir, releases) }),
      );
    },
  );

  it('skips a link into the workgroup tree in memory-only mode, which withholds that tree', async () => {
    const ag = await workgroupMember('ag-ro-memory-only', 'wg-memory-only', false);
    const groupDir = path.join(GROUPS_DIR, ag.folder);
    fs.mkdirSync(groupDir, { recursive: true });
    fs.symlinkSync(path.join(DATA_DIR, 'workgroups', 'wg-memory-only', 'releases'), path.join(groupDir, 'rel'));

    const mounts = shape(
      await buildMounts(ag, session('s-ro-memory-only', ag.id), containerConfig(), 'claude', {}, 'wg-memory-only'),
    );

    expect(mounts.filter((m) => m.startsWith('/workspace/agent/rel'))).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith(
      'Skipping symlink-overlay alias: its only destination is the link itself',
      expect.objectContaining({ link: path.join(groupDir, 'rel') }),
    );
  });
});

// H-9 (docs/specs/upstream-mailbox-seam/plan.md §8): the spawn path
// materializes the runner's startup context and bind-mounts it read-only.
// spawnContainer runs writeSessionContext just after writeSessionRouting and
// well before buildMounts, so the two halves are asserted in that order here.
describe('runner session context file', () => {
  it('spawn writes the session context file and mounts it read-only at /app/.nanoclaw-session.json', async () => {
    const ag = group('ag-ctx', 'ctx-group');
    await createAgentGroup(ag);
    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    initGroupFilesystem(ag, {});
    const sess = session('s-ctx', ag.id);

    const mailbox = getAgentMailbox();
    const key = { agentGroupId: ag.id, sessionId: sess.id };
    // Provision first, as the spawn path does — the context file's mode is
    // taken from inbound.db in the same session dir.
    mailbox.prepare(key);
    writeSessionContext(ag.id, sess.id, await mailbox.runnerContext(key));

    const contextPath = sessionContextPath(ag.id, sess.id);
    expect(JSON.parse(fs.readFileSync(contextPath, 'utf-8'))).toEqual({
      agentGroupId: ag.id,
      sessionId: sess.id,
      mailbox: null,
      guardMode: expect.stringMatching(/^(configured|not-installed)$/),
    });
    // The container reads this file as a different UID than the host, so it
    // must be no stricter than the session DB the container already reads.
    const inboundMode = fs.statSync(inboundDbPath(ag.id, sess.id)).mode & 0o777;
    expect(fs.statSync(contextPath).mode & 0o777).toBe(inboundMode);
    expect(fs.statSync(path.dirname(contextPath)).mode & 0o777).toBe(
      fs.statSync(path.join(DATA_DIR, 'v2-sessions', ag.id, sess.id)).mode & 0o777,
    );
    // Nothing to configure for a bind-mounted SQLite mailbox.
    expect(await mailbox.runnerEnvironment(key)).toEqual({});

    const mounts = await buildMounts(ag, sess, containerConfig(), 'claude', {});
    expect(mounts).toContainEqual({
      hostPath: contextPath,
      containerPath: '/app/.nanoclaw-session.json',
      readonly: true,
    });
  });
});

describe('one archive projection per agent group', () => {
  it('mounts the same group file into every session and keeps none inside a session', async () => {
    const ag = group('archive-shared', 'archive-shared');
    await createAgentGroup(ag);
    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    const first = session('archive-shared-one', ag.id);
    const second = session('archive-shared-two', ag.id);
    // A session an older host spawned still holds its own projection and that projection's stamp.
    const secondDir = sessionDir(ag.id, second.id);
    fs.mkdirSync(secondDir, { recursive: true });
    fs.writeFileSync(path.join(secondDir, 'archive.db'), 'a per-session copy from an older host');
    const oldStamp = archiveProjectionStampPath(path.join(secondDir, 'archive.db'));
    fs.mkdirSync(path.dirname(oldStamp), { recursive: true });
    fs.writeFileSync(oldStamp, '{}');

    const sources: string[] = [];
    for (const sess of [first, second]) {
      const mounts = await buildMounts(ag, sess, containerConfig(), 'claude', {}, ag.folder);
      const archive = mounts.filter((m) => m.containerPath === '/opt/nanoclaw/archive');
      expect(archive).toHaveLength(1);
      expect(archive[0].readonly).toBe(true);
      expect(mounts.some((m) => m.containerPath === '/workspace/archive.db')).toBe(false);
      sources.push(archive[0].hostPath);
      expect(fs.readlinkSync(path.join(sessionDir(ag.id, sess.id), 'archive.db'))).toBe(
        '/opt/nanoclaw/archive/archive.db',
      );
    }

    const groupDir = path.dirname(archiveProjectionPath(ag.id));
    expect(sources).toEqual([groupDir, groupDir]);
    expect(fs.readdirSync(path.join(DATA_DIR, 'archive-projections'))).toEqual(['archive-shared']);
    expect(fs.readdirSync(groupDir)).toEqual(['archive.db']);
    expect(fs.existsSync(oldStamp)).toBe(false);
  });

  it('keeps the projection a failed membership lookup narrows inside that session', async () => {
    const ag = group('archive-degraded', 'archive-degraded');
    await createAgentGroup(ag);
    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    const sess = session('archive-degraded-one', ag.id);
    centralLeaseFaults.add('workgroup projection membership');
    let mounts;
    try {
      mounts = await buildMounts(ag, sess, containerConfig(), 'claude', {}, ag.folder);
    } finally {
      centralLeaseFaults.clear();
    }

    const sessionCopy = path.join(sessionDir(ag.id, sess.id), 'archive.db');
    expect(mounts.find((m) => m.containerPath === '/workspace/archive.db')).toEqual({
      hostPath: sessionCopy,
      containerPath: '/workspace/archive.db',
      readonly: true,
    });
    expect(fs.lstatSync(sessionCopy).isFile()).toBe(true);
    expect(mounts.some((m) => m.containerPath === '/opt/nanoclaw/archive')).toBe(false);
    expect(fs.existsSync(path.dirname(archiveProjectionPath(ag.id)))).toBe(false);
  });

  it('never writes through a link a container left where its narrowed projection was', async () => {
    const ag = group('archive-planted', 'archive-planted');
    await createAgentGroup(ag);
    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    const sess = session('archive-planted-one', ag.id);
    const degradedSpawn = async () => {
      centralLeaseFaults.add('workgroup projection membership');
      try {
        await buildMounts(ag, sess, containerConfig(), 'claude', {}, ag.folder);
      } finally {
        centralLeaseFaults.clear();
      }
    };
    await degradedSpawn();
    const sessionCopy = path.join(sessionDir(ag.id, sess.id), 'archive.db');
    const otherGroupFile = path.join(DATA_DIR, 'another-group-projection.db');
    fs.renameSync(sessionCopy, otherGroupFile);
    fs.symlinkSync(otherGroupFile, sessionCopy);
    const digest = () => crypto.createHash('sha256').update(fs.readFileSync(otherGroupFile)).digest('hex');
    const untouched = digest();
    archiveMessage(
      {
        id: 'planted-later',
        agentGroupId: ag.id,
        messagingGroupId: null,
        channelType: 'slack',
        channelName: null,
        platformId: 'slack:C001',
        threadId: 'slack:C001:t1',
        role: 'user',
        senderId: 'u-1',
        senderName: 'Example User',
        text: 'a question after the link was planted',
        sentAt: '2026-01-02T00:00:00.000Z',
      },
      { workgroupId: null },
    );

    await degradedSpawn();

    expect(digest()).toBe(untouched);
    expect(fs.lstatSync(sessionCopy).isFile()).toBe(true);
  });
});

describe('bootstrap mounts from its guard snapshot', () => {
  async function spawnFor(folder: string, excludePlugins: string[] = []) {
    const ag = group(`ag-${folder}`, folder);
    await createAgentGroup(ag);
    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    initGroupFilesystem(ag, {});
    return buildMounts(ag, session(`s-${folder}`, ag.id), { ...containerConfig(), excludePlugins }, 'claude', {});
  }
  const bootstrapMounts = (mounts: Array<{ hostPath: string; containerPath: string; readonly?: boolean }>) =>
    mounts.filter((m) => /bootstrap/.test(m.containerPath) || /plugins\/bootstrap/.test(m.hostPath));

  it('mounts the published snapshot at /workspace/plugins/bootstrap and the live checkout only at /opt/nanoclaw/bootstrap-live', async () => {
    const snapshot = await publishBootstrapSnapshot();
    expect(bootstrapMounts(await spawnFor('snapshot-mount'))).toEqual([
      {
        hostPath: snapshot,
        containerPath: '/workspace/plugins/bootstrap',
        readonly: true,
        mustExist: true,
        validatedImage: 'sha256:test-image',
      },
      {
        hostPath: path.join(os.homedir(), 'plugins', 'bootstrap'),
        containerPath: '/opt/nanoclaw/bootstrap-live',
        readonly: true,
        mustExist: true,
      },
    ]);
  });

  it('refuses a group that withholds bootstrap, naming the setting, before mounting either path', async () => {
    await publishBootstrapSnapshot();
    await expect(spawnFor('withheld-bootstrap', ['bootstrap'])).rejects.toThrow(
      'withholds bootstrap through excludePlugins in groups/withheld-bootstrap/container.json',
    );
  });

  it.each([['bootstrap/plugins'], ['bootstrap/plugins/workflow']])(
    'refuses a group whose exclusion %s removes the workflow guard, on every provider',
    async (exclusion) => {
      await publishBootstrapSnapshot();
      const folder = `withheld-${exclusion.split('/').length}`;
      await expect(spawnFor(folder, [exclusion])).rejects.toThrow(
        `withholds bootstrap through excludePlugins in groups/${folder}/container.json`,
      );
    },
  );

  const pluginsRoot = (mounts: Array<{ hostPath: string; containerPath: string }>) => {
    const roots = mounts.filter((m) => m.containerPath === '/workspace/plugins');
    expect(roots).toEqual([expect.objectContaining({ readonly: true, mustExist: true })]);
    expect(roots[0].hostPath.startsWith(path.join(DATA_DIR, 'v2-sessions'))).toBe(false);
    return fs.readdirSync(roots[0].hostPath).sort();
  };

  it('mounts a read-only plugins root holding exactly the plugins mounted beneath it', async () => {
    await publishBootstrapSnapshot();
    const mounts = await spawnFor('plugins-root');
    const beneath = mounts.flatMap((m) => /^\/workspace\/plugins\/([^/]+)$/.exec(m.containerPath)?.slice(1) ?? []);
    expect(beneath).toContain('bootstrap');
    expect(pluginsRoot(mounts)).toEqual([...new Set(beneath)].sort());
  });

  it('mounts no snapshot published after the spawn told its session context that bootstrap is not installed', async () => {
    const ag = group('ag-decided-absent', 'decided-absent');
    await createAgentGroup(ag);
    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    initGroupFilesystem(ag, {});
    await publishBootstrapSnapshot();
    const mounts = await buildMounts(
      ag,
      session('s-decided-absent', ag.id),
      containerConfig(),
      'claude',
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { bootstrap: false, mode: 'not-installed' },
    );
    expect(bootstrapMounts(mounts)).toEqual([]);
    expect(pluginsRoot(mounts)).not.toContain('bootstrap');
  });

  it('refuses a spawn whose host records bootstrap but has neither a checkout nor a snapshot, naming both', async () => {
    const checkout = path.join(os.homedir(), 'plugins', 'bootstrap');
    _setBootstrapSnapshotDepsForTesting({ checkout: () => checkout });
    fs.mkdirSync(path.dirname(checkout), { recursive: true });
    fs.symlinkSync(path.join(os.homedir(), 'gone'), checkout);
    await expect(spawnFor('bootstrap-lost')).rejects.toThrow(
      `but ${checkout} is not a checkout and no guard snapshot has been published`,
    );
    await expect(spawnFor('bootstrap-lost-2')).rejects.toThrow('NANOCLAW_GUARD_CORES setting');
  });

  it('mounts no bootstrap and no place for one when bootstrap is not installed', async () => {
    const mounts = await spawnFor('no-bootstrap');
    expect(mounts.some((m) => m.containerPath.startsWith('/workspace/plugins/bootstrap'))).toBe(false);
    expect(pluginsRoot(mounts)).not.toContain('bootstrap');
  });

  it("replaces a link left at the session directory's plugins entry with a real directory before mounting over it", async () => {
    await publishBootstrapSnapshot();
    const ag = group('ag-planted-plugins', 'planted-plugins');
    await createAgentGroup(ag);
    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    initGroupFilesystem(ag, {});
    const sess = session('s-planted-plugins', ag.id);
    const planted = path.join(DATA_DIR, 'v2-sessions', ag.id, sess.id, 'plugins');
    const elsewhere = path.join(TEST_ROOT, 'planted-elsewhere');
    fs.mkdirSync(elsewhere, { recursive: true });
    fs.mkdirSync(path.dirname(planted), { recursive: true });
    fs.symlinkSync(elsewhere, planted);

    await buildMounts(ag, sess, containerConfig(), 'claude', {});
    expect(fs.lstatSync(planted).isDirectory()).toBe(true);
    expect(fs.existsSync(elsewhere)).toBe(true);
  });

  it('renders the snapshot bind so a missing source fails the spawn, and runs the image the snapshot was validated on', async () => {
    await publishBootstrapSnapshot();
    const ag = group('ag-snapshot-args', 'snapshot-args');
    await createAgentGroup(ag);
    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    initGroupFilesystem(ag, {});
    const sess = session('s-snapshot-args', ag.id);
    const mounts = await buildMounts(ag, sess, containerConfig(), 'claude', {});
    const snapshot = mounts.find((m) => m.containerPath === '/workspace/plugins/bootstrap')!;
    const args = await buildContainerArgs(mounts, 'snapshot-args', sess.id, ag, containerConfig(), 'claude', {});
    expect(args).toContain(`type=bind,source=${snapshot.hostPath},target=/workspace/plugins/bootstrap,readonly`);
    expect(args.join(' ')).not.toContain(`${snapshot.hostPath}:/workspace/plugins/bootstrap`);
    expect(args[args.indexOf('-c') - 1]).toBe('sha256:test-image');
  });

  it('runs the validated image ID when the base image is named by tag and retagged after admission', async () => {
    await publishBootstrapSnapshot();
    const ag = group('ag-snapshot-retag', 'snapshot-retag');
    await createAgentGroup(ag);
    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    initGroupFilesystem(ag, {});
    const sess = session('s-snapshot-retag', ag.id);
    const cfg = { ...containerConfig(), imageTag: CONTAINER_IMAGE };
    const mounts = await buildMounts(ag, sess, cfg, 'claude', {});
    _setBootstrapSnapshotDepsForTesting({ baseImageId: async () => 'sha256:retagged-image' });
    const args = await buildContainerArgs(mounts, 'snapshot-retag', sess.id, ag, cfg, 'claude', {});
    expect(args[args.indexOf('-c') - 1]).toBe('sha256:test-image');
  });

  it('refuses a spawn before the first snapshot is published, and never binds the live checkout instead', async () => {
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
    const checkout = path.join(os.homedir(), 'plugins', 'bootstrap');
    createBootstrapCheckout(checkout);
    _setBootstrapSnapshotDepsForTesting({
      checkout: () => checkout,
      validate: async () => ({ ok: false, unavailable: false, reason: 'error: fixture validation failure' }),
      baseImageId: async () => 'sha256:test-image',
    });
    await expect(spawnFor('no-snapshot')).rejects.toThrow(/No validated bootstrap guard snapshot is published yet/);
    await refreshBootstrapSnapshot('settle');
  });
});

describe('channel instructions whose session destination is a link', () => {
  async function spawnWith(folder: string, plant: (sessPath: string) => void, render = true) {
    const ag = group(`ag-${folder}`, folder);
    await createAgentGroup(ag);
    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    initGroupFilesystem(ag, {});
    const groupDir = path.join(GROUPS_DIR, folder);
    fs.mkdirSync(path.join(groupDir, 'channel-instructions'), { recursive: true });
    fs.writeFileSync(path.join(groupDir, 'channel-instructions', 'lab.md'), 'lab rules');
    fs.writeFileSync(path.join(groupDir, 'channel-instructions', 'x.md'), 'console.log("agent");');
    const sess = session(`s-${folder}`, ag.id);
    const sessPath = sessionDir(ag.id, sess.id);
    fs.mkdirSync(sessPath, { recursive: true });
    plant(sessPath);
    const mounts = await buildMounts(ag, sess, containerConfig(), 'claude', {});
    const args = render ? await buildContainerArgs(mounts, folder, sess.id, ag, containerConfig(), 'claude', {}) : [];
    return { ag, sess, mounts, args };
  }

  it('skips a file whose destination is a link, mounts the rest, and creates nothing where the link points', async () => {
    const target = path.join(TEST_ROOT, 'ci-file-link', 'app', 'src', 'index.ts');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const link = (sessPath: string) => path.join(sessPath, 'channel-instructions', 'x.md');
    let planted = '';
    const { mounts, args } = await spawnWith('ci-file-link', (sessPath) => {
      fs.mkdirSync(path.join(sessPath, 'channel-instructions'), { recursive: true });
      planted = link(sessPath);
      fs.symlinkSync(target, planted);
    });

    expect(mounts.map((m) => m.containerPath).filter((p) => p.startsWith('/workspace/channel-instructions/'))).toEqual([
      '/workspace/channel-instructions/lab.md',
    ]);
    expect(args.join(' ')).not.toContain('/workspace/channel-instructions/x.md');
    expect(log.warn).toHaveBeenCalledWith(
      'Skipping channel-instructions file: its session destination is a link',
      expect.objectContaining({ path: planted, target }),
    );
    expect(fs.existsSync(target)).toBe(false);
  });

  it('skips every file when the destination directory is a link, and creates nothing where it points', async () => {
    const target = path.join(TEST_ROOT, 'ci-dir-link-elsewhere');
    fs.mkdirSync(target, { recursive: true });
    let planted = '';
    const { mounts, args } = await spawnWith('ci-dir-link', (sessPath) => {
      planted = path.join(sessPath, 'channel-instructions');
      fs.symlinkSync(target, planted);
    });

    expect(mounts.some((m) => m.containerPath.startsWith('/workspace/channel-instructions/'))).toBe(false);
    expect(args.join(' ')).not.toContain('/workspace/channel-instructions/');
    expect(log.warn).toHaveBeenCalledWith(
      'Skipping channel-instructions mounts: their session destination is not a real directory',
      expect.objectContaining({ path: planted, target }),
    );
    expect(fs.readdirSync(target)).toEqual([]);
  });

  it('skips every file when a session link would carry another bind onto their directory, and the spawn is refused', async () => {
    let planted = '';
    const { ag, sess, mounts } = await spawnWith(
      'ci-cover-link',
      (sessPath) => {
        const groupDir = path.join(GROUPS_DIR, 'ci-cover-link');
        fs.mkdirSync(path.join(groupDir, 'tone-profiles'), { recursive: true });
        fs.symlinkSync('/app/src/index.ts', path.join(groupDir, 'tone-profiles', 'x.md'));
        planted = path.join(sessPath, 'tone-profiles-group');
        fs.symlinkSync('channel-instructions', planted);
      },
      false,
    );

    expect(mounts.map((m) => m.containerPath)).toContain('/workspace/tone-profiles-group');
    expect(mounts.some((m) => m.containerPath.startsWith('/workspace/channel-instructions/'))).toBe(false);
    await expect(
      buildContainerArgs(mounts, 'ci-cover-link', sess.id, ag, containerConfig(), 'claude', {}),
    ).rejects.toThrow(`${planted} is a link to channel-instructions`);
    expect(log.warn).toHaveBeenCalledWith(
      'Skipping channel-instructions mounts: another bind could land on their directory',
      expect.objectContaining({ path: planted, target: 'channel-instructions' }),
    );
  });

  it('skips every file when a link above another bind would carry it onto their directory', async () => {
    const extraSource = path.join(TEST_ROOT, 'ci-cover-extra-source');
    fs.mkdirSync(extraSource, { recursive: true });
    fs.writeFileSync(
      path.join(TEST_ROOT, 'mount-allowlist.json'),
      JSON.stringify({ allowedRoots: [{ path: extraSource, allowReadWrite: false }], blockedPatterns: [] }),
    );
    const ag = group('ag-ci-cover-extra', 'ci-cover-extra');
    await createAgentGroup(ag);
    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    initGroupFilesystem(ag, {});
    const groupDir = path.join(GROUPS_DIR, ag.folder);
    fs.mkdirSync(path.join(groupDir, 'channel-instructions'), { recursive: true });
    fs.writeFileSync(path.join(groupDir, 'channel-instructions', 'lab.md'), 'lab rules');
    const sess = session('s-ci-cover-extra', ag.id);
    const planted = path.join(sessionDir(ag.id, sess.id), 'extra');
    fs.mkdirSync(path.dirname(planted), { recursive: true });
    fs.symlinkSync('.', planted);
    const cfg = {
      ...containerConfig(),
      additionalMounts: [{ hostPath: extraSource, containerPath: 'channel-instructions', readonly: true }],
    };

    const mounts = await buildMounts(ag, sess, cfg, 'claude', {});
    expect(mounts.map((m) => m.containerPath)).toContain('/workspace/extra/channel-instructions');
    expect(mounts.some((m) => m.containerPath.startsWith('/workspace/channel-instructions/'))).toBe(false);
    expect(log.warn).toHaveBeenCalledWith(
      'Skipping channel-instructions mounts: another bind could land on their directory',
      expect.objectContaining({ path: planted, target: '.' }),
    );
  });

  it('skips every file when another bind lies under their directory', async () => {
    const sib = group('ag-ci-cover-sibling', 'channel-instructions');
    await createAgentGroup(sib);
    assignWorkgroup(sib, 'ci-cover-wg');
    const notes = path.join(GROUPS_DIR, 'channel-instructions', 'notes');
    fs.mkdirSync(notes, { recursive: true });
    const ag = group('ag-ci-cover-under', 'ci-cover-under');
    await createAgentGroup(ag);
    assignWorkgroup(ag, 'ci-cover-wg');
    await ensureContainerConfig(ag.id);
    initGroupFilesystem(ag, {});
    const groupDir = path.join(GROUPS_DIR, ag.folder);
    fs.mkdirSync(path.join(groupDir, 'channel-instructions'), { recursive: true });
    fs.writeFileSync(path.join(groupDir, 'channel-instructions', 'lab.md'), 'lab rules');
    fs.symlinkSync('../channel-instructions/notes', path.join(groupDir, 'notes'));

    const mounts = await buildMounts(
      ag,
      session('s-ci-cover-under', ag.id),
      containerConfig(),
      'claude',
      {},
      'ci-cover-wg',
    );
    expect(mounts.map((m) => m.containerPath)).toContain('/workspace/channel-instructions/notes');
    expect(mounts.some((m) => m.containerPath === '/workspace/channel-instructions/lab.md')).toBe(false);
    expect(log.warn).toHaveBeenCalledWith(
      'Skipping channel-instructions mounts: another bind could land on their directory',
      expect.objectContaining({ path: '/workspace/channel-instructions/notes', target: fs.realpathSync(notes) }),
    );
  });

  it('skips a file whose session destination cannot be read, and the spawn still builds', async () => {
    const realLstat = fs.lstatSync;
    let inside = '';
    const lstat = vi.spyOn(fs, 'lstatSync').mockImplementation(((file: fs.PathLike, options?: fs.StatSyncOptions) => {
      if (inside && String(file).startsWith(inside)) {
        throw Object.assign(new Error(`EACCES: permission denied, lstat '${String(file)}'`), { code: 'EACCES' });
      }
      return realLstat(file, options);
    }) as typeof fs.lstatSync);
    try {
      const { mounts, args } = await spawnWith('ci-eacces', (sessPath) => {
        fs.mkdirSync(path.join(sessPath, 'channel-instructions'), { recursive: true });
        inside = path.join(sessPath, 'channel-instructions') + path.sep;
      });

      expect(mounts.some((m) => m.containerPath.startsWith('/workspace/channel-instructions/'))).toBe(false);
      expect(args.join(' ')).not.toContain('/workspace/channel-instructions/');
      expect(log.warn).toHaveBeenCalledWith(
        'Skipping channel-instructions file: its session destination cannot be verified',
        expect.objectContaining({ path: `${inside}x.md`, code: 'EACCES' }),
      );
    } finally {
      lstat.mockRestore();
    }
  });

  it('never inspects other destinations for a group with no channel instructions', async () => {
    const ag = group('ag-ci-none', 'ci-none');
    await createAgentGroup(ag);
    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    initGroupFilesystem(ag, {});
    fs.mkdirSync(path.join(GROUPS_DIR, ag.folder, 'tone-profiles'), { recursive: true });
    const sess = session('s-ci-none', ag.id);
    const unreadable = path.join(sessionDir(ag.id, sess.id), 'tone-profiles-group');
    const realLstat = fs.lstatSync;
    const lstat = vi.spyOn(fs, 'lstatSync').mockImplementation(((file: fs.PathLike, options?: fs.StatSyncOptions) => {
      if (String(file) === unreadable) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return realLstat(file, options);
    }) as typeof fs.lstatSync);
    try {
      const mounts = await buildMounts(ag, sess, containerConfig(), 'claude', {});

      expect(mounts.map((m) => m.containerPath)).toContain('/workspace/tone-profiles-group');
      expect(lstat.mock.calls.some(([file]) => String(file) === unreadable)).toBe(false);
    } finally {
      lstat.mockRestore();
    }
  });

  it('still mounts a normal file and a file linked from a workgroup sibling', async () => {
    const sib = group('ag-ci-sibling-owner', 'ci-sibling-owner');
    await createAgentGroup(sib);
    assignWorkgroup(sib, 'ci-sibling-wg');
    fs.mkdirSync(path.join(GROUPS_DIR, sib.folder, 'channel-instructions'), { recursive: true });
    fs.writeFileSync(path.join(GROUPS_DIR, sib.folder, 'channel-instructions', 'shared.md'), 'shared rules');
    const ag = group('ag-ci-sibling-link', 'ci-sibling-link');
    await createAgentGroup(ag);
    assignWorkgroup(ag, 'ci-sibling-wg');
    await ensureContainerConfig(ag.id);
    initGroupFilesystem(ag, {});
    const groupDir = path.join(GROUPS_DIR, ag.folder);
    fs.mkdirSync(path.join(groupDir, 'channel-instructions'), { recursive: true });
    fs.writeFileSync(path.join(groupDir, 'channel-instructions', 'lab.md'), 'lab rules');
    fs.symlinkSync(
      `../../${sib.folder}/channel-instructions/shared.md`,
      path.join(groupDir, 'channel-instructions', 'shared.md'),
    );
    const sess = session('s-ci-sibling-link', ag.id);

    const mounts = await buildMounts(ag, sess, containerConfig(), 'claude', {}, 'ci-sibling-wg');
    expect(mounts.filter((m) => m.containerPath.startsWith('/workspace/channel-instructions/'))).toEqual([
      {
        hostPath: path.join(groupDir, 'channel-instructions', 'lab.md'),
        containerPath: '/workspace/channel-instructions/lab.md',
        readonly: true,
      },
      expect.objectContaining({
        hostPath: fs.realpathSync(path.join(GROUPS_DIR, sib.folder, 'channel-instructions', 'shared.md')),
        containerPath: '/workspace/channel-instructions/shared.md',
        readonly: true,
      }),
    ]);
    const args = await buildContainerArgs(mounts, ag.folder, sess.id, ag, containerConfig(), 'claude', {});
    expect(args.join(' ')).toContain('/workspace/channel-instructions/shared.md');
  });
});

describe('credential staging root', () => {
  function seedCredentialHome(): string {
    const home = process.env.HOME!;
    fs.mkdirSync(path.join(home, '.aws'), { recursive: true });
    fs.writeFileSync(path.join(home, '.aws', 'credentials'), '[a]\nk = 1\n[b]\nk = 2\n');
    fs.writeFileSync(path.join(home, '.aws', 'config'), '[profile a]\nregion = r1\n[profile b]\nregion = r2\n');
    fs.mkdirSync(path.join(home, '.snowflake', 'keys'), { recursive: true });
    fs.writeFileSync(path.join(home, '.snowflake', 'keys', 'a.p8'), 'key-a');
    fs.writeFileSync(path.join(home, '.snowflake', 'keys', 'b.p8'), 'key-b');
    fs.writeFileSync(
      path.join(home, '.snowflake', 'connections.toml'),
      `[a]\nprivate_key_path = "${home}/.snowflake/keys/a.p8"\n[b]\nprivate_key_path = "${home}/.snowflake/keys/b.p8"\n`,
    );
    fs.mkdirSync(path.join(home, '.dbt'), { recursive: true });
    fs.writeFileSync(path.join(home, '.dbt', 'profiles.yml'), 'a:\n  target: dev\nb:\n  target: dev\n');
    return home;
  }

  async function stagingGroup(
    folder: string,
  ): Promise<{ ag: AgentGroup; sess: Session; sessPath: string; root: string }> {
    const ag = group(`ag-${folder}`, folder);
    await createAgentGroup(ag);
    assignWorkgroup(ag, `${folder}-wg`);
    await ensureContainerConfig(ag.id);
    initGroupFilesystem(ag, {});
    const sess = session(`s-${folder}`, ag.id);
    const sessPath = sessionDir(ag.id, sess.id);
    return { ag, sess, sessPath, root: path.join(sessionHostStateDirFor(sessPath), 'creds') };
  }

  function tree(dir: string, rel = '', out: Record<string, string> = {}): Record<string, string> {
    for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const name = path.join(rel, entry.name);
      const p = path.join(dir, name);
      if (entry.isSymbolicLink()) out[name] = `-> ${fs.readlinkSync(p)}`;
      else if (entry.isFile()) out[name] = fs.readFileSync(p, 'utf8');
      else {
        out[name] = '<dir>';
        tree(dir, name, out);
      }
    }
    return out;
  }

  function seedExternal(): { external: string; before: Record<string, string> } {
    const external = path.join(TEST_ROOT, 'other-tenant');
    for (const kind of ['snowflake', 'aws', 'dbt']) {
      fs.mkdirSync(path.join(external, kind), { recursive: true });
      fs.writeFileSync(path.join(external, kind, 'kept.txt'), `${kind} data\n`);
    }
    return { external, before: tree(external) };
  }

  it('never writes or deletes through a creds link planted in the agent-writable session dir', async () => {
    seedCredentialHome();
    const { ag, sess, sessPath, root } = await stagingGroup('planted-link');
    const { external, before } = seedExternal();
    fs.symlinkSync(external, path.join(sessPath, 'creds'));

    const config = { ...containerConfig(), tools: ['aws', 'snowflake', 'dbt'] };
    const mounts = await buildMounts(ag, sess, config, 'claude', {}, 'planted-link-wg');

    expect(tree(external)).toEqual(before);
    expect(fs.readlinkSync(path.join(sessPath, 'creds'))).toBe(external);
    const at = (containerPath: string) => mounts.find((m) => m.containerPath === containerPath)?.hostPath;
    expect(at('/home/node/.aws')).toBe(path.join(root, 'aws'));
    expect(fs.readFileSync(path.join(at('/home/node/.aws')!, 'credentials'), 'utf8')).toBe('[a]\nk = 1\n[b]\nk = 2\n');
    expect(at('/home/node/.snowflake')).toBe(path.join(root, 'snowflake'));
    expect(at('/home/node/.dbt')).toBe(path.join(root, 'dbt'));
  });

  it.each([
    ['scoped', ['aws:a', 'snowflake:a', 'dbt:a']],
    ['unscoped', ['aws', 'snowflake', 'dbt']],
  ])('stages a %s list outside the session dir at the same container paths', async (label, tools) => {
    const home = seedCredentialHome();
    const { ag, sess, sessPath, root } = await stagingGroup(`stage-${label}`);

    const mounts = await buildMounts(ag, sess, { ...containerConfig(), tools }, 'claude', {}, `stage-${label}-wg`);
    assertMountSourcesPinned(mounts);

    const staged = mounts.filter((m) => m.hostPath.startsWith(root + path.sep));
    expect(staged.map((m) => [m.containerPath, path.relative(root, m.hostPath), m.readonly])).toEqual([
      ['/home/node/.snowflake', 'snowflake', false],
      [path.join(home, '.snowflake'), 'snowflake', false],
      ['/home/node/.snowflake/connections.toml', 'snowflake/connections.toml', true],
      ['/home/node/.snowflake/keys', 'snowflake/keys', true],
      [path.join(home, '.snowflake', 'connections.toml'), 'snowflake/connections.toml', true],
      [path.join(home, '.snowflake', 'keys'), 'snowflake/keys', true],
      ['/home/node/.aws', 'aws', true],
      ['/home/node/.dbt', 'dbt', true],
    ]);
    expect(mounts.filter((m) => m.hostPath.startsWith(path.join(sessPath, 'creds')))).toEqual([]);
    expect(mounts.filter((m) => m.containerPath.startsWith('/workspace/creds'))).toEqual([]);
    expect(mounts.filter((m) => root === m.hostPath || root.startsWith(m.hostPath + path.sep))).toEqual([]);

    const tag = `stage-${label}:${sess.id}`;
    expect(tree(root)).toEqual(
      label === 'scoped'
        ? {
            snowflake: '<dir>',
            'snowflake/connections.toml': `[a]\nsession_parameters = { QUERY_TAG = "${tag}" }\nprivate_key_path = "/home/node/.snowflake/keys/a.p8"\n`,
            'snowflake/keys': '<dir>',
            'snowflake/keys/a.p8': 'key-a',
            aws: '<dir>',
            'aws/credentials': '[a]\nk = 1\n',
            'aws/config': '[profile a]\nregion = r1\n',
            dbt: '<dir>',
            'dbt/profiles.yml': 'a:\n  target: dev\n',
          }
        : {
            snowflake: '<dir>',
            'snowflake/connections.toml': `[a]\nsession_parameters = { QUERY_TAG = "${tag}" }\nprivate_key_path = "/home/node/.snowflake/keys/a.p8"\n[b]\nsession_parameters = { QUERY_TAG = "${tag}" }\nprivate_key_path = "/home/node/.snowflake/keys/b.p8"\n`,
            'snowflake/keys': '<dir>',
            'snowflake/keys/a.p8': 'key-a',
            'snowflake/keys/b.p8': 'key-b',
            aws: '<dir>',
            'aws/credentials': '[a]\nk = 1\n[b]\nk = 2\n',
            'aws/config': '[profile a]\nregion = r1\n[profile b]\nregion = r2\n',
            dbt: '<dir>',
            'dbt/profiles.yml': 'a:\n  target: dev\nb:\n  target: dev\n',
          },
    );
  });

  it.each([
    ['a staged kind', (root: string) => path.join(root, 'dbt')],
    ['the session state dir', (root: string) => path.dirname(root)],
  ])('refuses the spawn, writing nothing, when %s under the staging root is a link', async (label, linkAt) => {
    seedCredentialHome();
    const { ag, sess, root } = await stagingGroup(`refuse-${label === 'a staged kind' ? 'kind' : 'state'}`);
    const { external, before } = seedExternal();
    const link = linkAt(root);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(external, link);

    const config = { ...containerConfig(), tools: ['aws', 'dbt'] };
    await expect(buildMounts(ag, sess, config, 'claude', {}, `${ag.folder}-wg`)).rejects.toThrow(
      `Unsafe directory chain: ${fs.realpathSync(path.dirname(link))}/${path.basename(link)} is a symlink to ${external}`,
    );
    expect(tree(external)).toEqual(before);
    expect(fs.existsSync(path.join(root, 'aws'))).toBe(false);
  });
});

describe('host writes into agent-writable session trees never follow a link', () => {
  async function spawnable(folder: string) {
    const ag = group(`ag-${folder}`, folder);
    await createAgentGroup(ag);
    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    initGroupFilesystem(ag, {});
    const sess = session(`s-${folder}`, ag.id);
    return { ag, sess, sessPath: sessionDir(ag.id, sess.id) };
  }

  it.each([
    [
      'the shared Claude projects directory',
      (agId: string) => path.join(DATA_DIR, 'v2-sessions', agId, '.claude-shared', 'projects'),
    ],
    [
      'the session Claude projects directory',
      (agId: string) => path.join(DATA_DIR, 'v2-sessions', agId, 's-link-projects-' + agId.length, '.claude-projects'),
    ],
  ])('refuses a linked %s before creating anything inside it', async (label, planted) => {
    const folder = `link-projects-${label.length}`;
    const target = path.join(TEST_ROOT, `${folder}-elsewhere`);
    fs.mkdirSync(target, { recursive: true });
    const ag = group(`ag-${folder}`, folder);
    await createAgentGroup(ag);
    withWorkgroup(ag);
    await ensureContainerConfig(ag.id);
    initGroupFilesystem(ag, {});
    const sess = session(`s-link-projects-${ag.id.length}`, ag.id);
    const link = planted(ag.id);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.rmSync(link, { recursive: true, force: true });
    fs.symlinkSync(target, link);

    await expect(buildMounts(ag, sess, containerConfig(), 'claude', {})).rejects.toThrow(
      `${link} is a link to ${target}`,
    );
    expect(fs.readdirSync(target)).toEqual([]);
  });

  it('refuses a linked shared skills directory before syncing a skill into it', async () => {
    const { ag, sess } = await spawnable('link-skills-sync');
    const target = path.join(TEST_ROOT, 'link-skills-sync-elsewhere');
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'keep'), 'fixture');
    fs.symlinkSync('/nowhere', path.join(target, 'stale-skill'));
    const shared = path.join(DATA_DIR, 'v2-sessions', ag.id, '.claude-shared');
    fs.rmSync(path.join(shared, 'skills'), { recursive: true, force: true });
    fs.symlinkSync(target, path.join(shared, 'skills'));

    await expect(buildMounts(ag, sess, containerConfig(), 'claude', {})).rejects.toThrow(
      `${path.join(shared, 'skills')} is a link to ${target}`,
    );
    expect(fs.readdirSync(target).sort()).toEqual(['keep', 'stale-skill']);
  });

  it('prunes and copies nothing through a linked shared agents directory', async () => {
    const { ag, sess } = await spawnable('link-agents-sync');
    const target = path.join(TEST_ROOT, 'link-agents-sync-elsewhere');
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'worker.md'), 'host file');
    const shared = path.join(DATA_DIR, 'v2-sessions', ag.id, '.claude-shared');
    fs.rmSync(path.join(shared, 'agents'), { recursive: true, force: true });
    fs.symlinkSync(target, path.join(shared, 'agents'));

    await buildMounts(ag, sess, containerConfig(), 'claude', {});

    expect(fs.readdirSync(target)).toEqual(['worker.md']);
    expect(fs.readFileSync(path.join(target, 'worker.md'), 'utf8')).toBe('host file');
  });

  it('composes CLAUDE.md without opening a link planted at the composer temp name', async () => {
    const { ag, sess } = await spawnable('link-compose');
    const outside = path.join(TEST_ROOT, 'link-compose-host-file');
    fs.writeFileSync(outside, 'host file');
    const groupDir = path.join(GROUPS_DIR, 'link-compose');
    fs.symlinkSync(outside, path.join(groupDir, `CLAUDE.md.tmp-${process.pid}`));

    await buildMounts(ag, sess, containerConfig(), 'claude', {});

    expect(fs.readFileSync(outside, 'utf8')).toBe('host file');
    expect(fs.lstatSync(path.join(groupDir, 'CLAUDE.md')).isFile()).toBe(true);
  });

  it('builds the central projection in the session dir, never through a dangling link at its name', async () => {
    const { ag, sess, sessPath } = await spawnable('link-central');
    const outside = path.join(TEST_ROOT, 'link-central-elsewhere');
    fs.mkdirSync(outside, { recursive: true });
    fs.mkdirSync(sessPath, { recursive: true });
    fs.symlinkSync(path.join(outside, 'created.db'), path.join(sessPath, 'central.db'));

    await buildMounts(ag, sess, containerConfig(), 'claude', {});

    expect(fs.readdirSync(outside)).toEqual([]);
    expect(fs.lstatSync(path.join(sessPath, 'central.db')).isFile()).toBe(true);
  });

  it('creates a workspace mountpoint stub only in the session dir, never through a link on its way', async () => {
    const { ag, sess, sessPath } = await spawnable('link-stub');
    const target = path.join(TEST_ROOT, 'link-stub-elsewhere');
    fs.mkdirSync(target, { recursive: true });
    const source = path.join(TEST_ROOT, 'link-stub-source');
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, 'file.md'), 'x');
    fs.mkdirSync(sessPath, { recursive: true });
    fs.symlinkSync(target, path.join(sessPath, 'linked'));
    const mounts = [
      { hostPath: sessPath, containerPath: '/workspace', readonly: false },
      { hostPath: source, containerPath: '/workspace/linked/inner', readonly: true },
      { hostPath: path.join(source, 'file.md'), containerPath: '/workspace/real/nested/file.md', readonly: true },
    ];

    await expect(buildContainerArgs(mounts, 'link-stub', sess.id, ag, containerConfig(), 'claude', {})).rejects.toThrow(
      `${path.join(sessPath, 'linked')} is a link to ${target}`,
    );
    expect(fs.readdirSync(target)).toEqual([]);

    await buildContainerArgs(
      mounts.filter((m) => m.containerPath !== '/workspace/linked/inner'),
      'link-stub',
      sess.id,
      ag,
      containerConfig(),
      'claude',
      {},
    );
    expect(fs.readdirSync(target)).toEqual([]);
    expect(fs.lstatSync(path.join(sessPath, 'real', 'nested', 'file.md')).isFile()).toBe(true);
  });
});
