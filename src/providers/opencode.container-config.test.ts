/**
 * Regression tests for the OpenCode provider's host-side container config.
 *
 * The XDG mount is writable by a running container. Each later spawn must
 * reconcile only its managed entries without following container-planted
 * links, while preserving OpenCode's per-session database.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDb } from '../db/connection.js';
import { createAgentGroup } from '../db/agent-groups.js';
import { ensureContainerConfig, updateContainerConfigScalars } from '../db/container-configs.js';
import { getProviderContainerConfig, type ProviderContainerContext } from './provider-container-registry.js';
// Importing the module registers the host config callback.
import { OPENCODE_CONFIG_CONTAINER_PATH, OPENCODE_XDG_CONTAINER_PATH, stageOpenCodeXdg } from './opencode.js';
import { sessionHostStateDirFor } from '../session-manager.js';
import { initMigratedTestDb } from '../db/index.js';
import { log } from '../log.js';

function makeCtx(root: string, overrides: Partial<ProviderContainerContext> = {}): ProviderContainerContext {
  return {
    sessionDir: path.join(root, 'session'),
    agentGroupId: 'group-1',
    agentGroupFolder: 'example-opencode',
    groupDir: path.join(root, 'group'),
    selectedSkills: [],
    hostEnv: { HOME: path.join(root, 'home') } as NodeJS.ProcessEnv,
    workgroupId: 'wg-test',
    workgroupExcludePlugins: [],
    deniedModels: [],
    ...overrides,
  };
}

function runtimeDir(sessionDir: string): string {
  return path.join(sessionDir, 'opencode-xdg', 'opencode');
}

function configDir(sessionDir: string): string {
  return path.join(sessionHostStateDirFor(sessionDir), 'opencode-config');
}

const PERSONAL_AUTH = '{"openai":{"type":"oauth","refresh":"invented-personal-refresh"}}';

function scopedAuthPath(home: string): string {
  return path.join(home, '.local', 'share', 'opencode-example-opencode', 'auth.json');
}

/** Both a scoped file and the operator's personal login are on disk, so staging either would show in the runtime tree. */
function writeGlobalSources(home: string): void {
  const shared = path.join(home, '.local', 'share', 'opencode');
  const config = path.join(home, '.config', 'opencode');
  fs.mkdirSync(path.join(config, 'agent'), { recursive: true });
  fs.mkdirSync(path.join(config, 'skill', 'global-skill'), { recursive: true });
  fs.mkdirSync(shared, { recursive: true });
  fs.writeFileSync(path.join(shared, 'auth.json'), PERSONAL_AUTH);
  fs.mkdirSync(path.dirname(scopedAuthPath(home)), { recursive: true });
  fs.writeFileSync(scopedAuthPath(home), '{"opencode-go":{"type":"oauth"}}');
  fs.writeFileSync(path.join(config, 'agent', 'global.md'), '# global agent\n');
  fs.writeFileSync(path.join(config, 'skill', 'global-skill', 'SKILL.md'), '# global skill\n');
}

describe('opencode provider container-config reconciliation', () => {
  beforeEach(async () => {
    await initMigratedTestDb();
  });

  afterEach(async () => {
    await closeDb();
  });

  it('creates a missing runtime parent chain, reconciles stale entries, and preserves opencode.db', async () => {
    const fn = getProviderContainerConfig('opencode')!;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-opencode-stale-'));
    const ctx = makeCtx(root);
    const home = ctx.hostEnv.HOME!;
    const runtime = runtimeDir(ctx.sessionDir);
    const stagedConfig = configDir(ctx.sessionDir);
    writeGlobalSources(home);

    try {
      await fn(ctx);
      fs.writeFileSync(path.join(runtime, 'opencode.db'), 'session-state');
      expect(fs.existsSync(path.join(runtime, 'auth.json'))).toBe(false);
      expect(fs.existsSync(path.join(runtime, 'agent'))).toBe(false);
      expect(fs.existsSync(path.join(runtime, 'skill'))).toBe(false);
      expect(fs.existsSync(path.join(stagedConfig, 'agent', 'global.md'))).toBe(true);
      expect(fs.existsSync(path.join(stagedConfig, 'skill', 'global-skill', 'SKILL.md'))).toBe(true);

      fs.rmSync(scopedAuthPath(home));
      fs.rmSync(path.join(home, '.config', 'opencode', 'agent'), { recursive: true });
      fs.rmSync(path.join(home, '.config', 'opencode', 'skill'), { recursive: true });
      await fn(ctx);

      expect(fs.existsSync(path.join(runtime, 'auth.json'))).toBe(false);
      expect(fs.existsSync(path.join(stagedConfig, 'agent'))).toBe(false);
      expect(fs.existsSync(path.join(stagedConfig, 'skill'))).toBe(false);
      expect(fs.readFileSync(path.join(runtime, 'opencode.db'), 'utf8')).toBe('session-state');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('uses scoped definitions without requiring scoped auth', async () => {
    const fn = getProviderContainerConfig('opencode')!;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-opencode-scoped-defs-'));
    const ctx = makeCtx(root);
    const home = ctx.hostEnv.HOME!;
    const scoped = path.join(home, '.local', 'share', 'opencode-example-opencode');
    const runtime = runtimeDir(ctx.sessionDir);
    const stagedConfig = configDir(ctx.sessionDir);
    fs.mkdirSync(ctx.sessionDir, { recursive: true });
    writeGlobalSources(home);
    fs.mkdirSync(path.join(scoped, 'agent'), { recursive: true });
    fs.mkdirSync(path.join(scoped, 'skill', 'scoped-skill'), { recursive: true });
    fs.writeFileSync(path.join(scoped, 'agent', 'scoped.md'), '# scoped agent\n');
    fs.writeFileSync(path.join(scoped, 'skill', 'scoped-skill', 'SKILL.md'), '# scoped skill\n');
    fs.rmSync(scopedAuthPath(home));

    try {
      const contribution = await fn(ctx);

      expect(fs.existsSync(path.join(runtime, 'auth.json'))).toBe(false);
      expect(fs.existsSync(path.join(stagedConfig, 'agent', 'scoped.md'))).toBe(true);
      expect(fs.existsSync(path.join(stagedConfig, 'agent', 'global.md'))).toBe(false);
      expect(fs.existsSync(path.join(stagedConfig, 'skill', 'scoped-skill', 'SKILL.md'))).toBe(true);
      expect(fs.existsSync(path.join(stagedConfig, 'skill', 'global-skill'))).toBe(false);
      expect(contribution.env).not.toHaveProperty('NO_PROXY');
      expect(contribution.env).not.toHaveProperty('no_proxy');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('never stages a scoped auth.json, and removes one an earlier spawn staged', async () => {
    const fn = getProviderContainerConfig('opencode')!;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-opencode-no-auth-staging-'));
    const ctx = makeCtx(root);
    const home = ctx.hostEnv.HOME!;
    const runtime = runtimeDir(ctx.sessionDir);
    writeGlobalSources(home);
    fs.mkdirSync(runtime, { recursive: true });
    fs.writeFileSync(path.join(runtime, 'auth.json'), '{"opencode-go":{"type":"api","key":"invented-stale-key"}}');

    try {
      await fn(ctx);
      expect(fs.existsSync(scopedAuthPath(home))).toBe(true);
      expect(fs.existsSync(path.join(runtime, 'auth.json'))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('stages the gateway placeholder as the default provider key in the read-only config every container reads', async () => {
    const fn = getProviderContainerConfig('opencode')!;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-opencode-placeholder-'));
    const ctx = makeCtx(root);
    writeGlobalSources(ctx.hostEnv.HOME!);

    try {
      const contribution = await fn(ctx);
      const config = JSON.parse(fs.readFileSync(path.join(configDir(ctx.sessionDir), 'opencode.json'), 'utf8')) as {
        model?: string;
        provider?: Record<string, { options?: { apiKey?: string } }>;
      };
      expect(config.model).toBe('opencode-go/deepseek-v4.1-flash');
      expect(config.provider?.['opencode-go']?.options?.apiKey).toBe('placeholder');
      expect(fs.existsSync(path.join(runtimeDir(ctx.sessionDir), 'opencode.json'))).toBe(false);
      expect(contribution.mounts).toEqual([
        {
          hostPath: path.join(ctx.sessionDir, 'opencode-xdg'),
          containerPath: OPENCODE_XDG_CONTAINER_PATH,
          readonly: false,
        },
        {
          hostPath: configDir(ctx.sessionDir),
          containerPath: OPENCODE_CONFIG_CONTAINER_PATH,
          readonly: true,
          hostProtectedReadonly: true,
        },
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('replaces poisoned managed entries without following their links', async () => {
    const fn = getProviderContainerConfig('opencode')!;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-opencode-poisoned-'));
    const ctx = makeCtx(root);
    const home = ctx.hostEnv.HOME!;
    const runtime = runtimeDir(ctx.sessionDir);
    const stagedConfig = configDir(ctx.sessionDir);
    const outside = path.join(root, 'outside');
    writeGlobalSources(home);
    fs.mkdirSync(runtime, { recursive: true });
    fs.mkdirSync(path.join(outside, 'agent'), { recursive: true });
    fs.mkdirSync(path.join(outside, 'skill'), { recursive: true });
    fs.mkdirSync(path.join(outside, 'config'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'auth-sentinel'), 'keep');
    fs.writeFileSync(path.join(outside, 'agent', 'sentinel'), 'keep');
    fs.writeFileSync(path.join(outside, 'skill', 'sentinel'), 'keep');
    fs.writeFileSync(path.join(outside, 'config', 'sentinel'), 'keep');
    fs.mkdirSync(path.dirname(stagedConfig), { recursive: true });
    fs.symlinkSync(path.join(outside, 'auth-sentinel'), path.join(runtime, 'auth.json'));
    fs.symlinkSync(path.join(outside, 'agent'), path.join(runtime, 'agent'), 'dir');
    fs.symlinkSync(path.join(outside, 'skill'), path.join(runtime, 'skill'), 'dir');
    fs.symlinkSync(path.join(outside, 'config'), stagedConfig, 'dir');

    try {
      await fn(ctx);

      expect(fs.readFileSync(path.join(outside, 'auth-sentinel'), 'utf8')).toBe('keep');
      expect(fs.readFileSync(path.join(outside, 'agent', 'sentinel'), 'utf8')).toBe('keep');
      expect(fs.readFileSync(path.join(outside, 'skill', 'sentinel'), 'utf8')).toBe('keep');
      expect(fs.readFileSync(path.join(outside, 'config', 'sentinel'), 'utf8')).toBe('keep');
      expect(fs.lstatSync(path.join(runtime, 'auth.json'), { throwIfNoEntry: false })).toBeUndefined();
      expect(fs.lstatSync(path.join(runtime, 'agent'), { throwIfNoEntry: false })).toBeUndefined();
      expect(fs.lstatSync(path.join(runtime, 'skill'), { throwIfNoEntry: false })).toBeUndefined();
      expect(fs.lstatSync(stagedConfig).isDirectory()).toBe(true);
      expect(fs.lstatSync(stagedConfig).isSymbolicLink()).toBe(false);
      expect(fs.lstatSync(path.join(stagedConfig, 'agent')).isDirectory()).toBe(true);
      expect(fs.lstatSync(path.join(stagedConfig, 'skill')).isDirectory()).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails closed when the OpenCode runtime root is a symlink', async () => {
    const fn = getProviderContainerConfig('opencode')!;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-opencode-root-link-'));
    const ctx = makeCtx(root);
    const outside = path.join(root, 'outside');
    fs.mkdirSync(ctx.sessionDir, { recursive: true });
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(ctx.sessionDir, 'opencode-xdg'), 'dir');

    try {
      await expect(fn(ctx)).rejects.toThrow(/Unsafe runtime directory/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails closed when the OpenCode runtime subdirectory is a symlink', async () => {
    const fn = getProviderContainerConfig('opencode')!;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-opencode-subdir-link-'));
    const ctx = makeCtx(root);
    const outside = path.join(root, 'outside');
    fs.mkdirSync(path.join(ctx.sessionDir, 'opencode-xdg'), { recursive: true });
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, runtimeDir(ctx.sessionDir), 'dir');

    try {
      await expect(fn(ctx)).rejects.toThrow(/Unsafe runtime directory/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails closed when the .context or group parent of opencode-config is a symlink', async () => {
    const fn = getProviderContainerConfig('opencode')!;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-opencode-context-link-'));
    const outside = path.join(root, 'outside');
    const sessionsRoot = path.join(root, 'v2-sessions');
    const groupDir = path.join(sessionsRoot, 'ag-1');
    const sessDir = path.join(groupDir, 'sess-1');
    fs.mkdirSync(outside, { recursive: true });
    fs.mkdirSync(sessDir, { recursive: true });
    fs.symlinkSync(outside, path.join(groupDir, '.context'), 'dir');

    try {
      expect(() => stageOpenCodeXdg(sessDir)).toThrow(/Unsafe runtime directory/);
      await expect(fn(makeCtx(root, { sessionDir: sessDir }))).rejects.toThrow(/Unsafe runtime directory/);
      expect(fs.readdirSync(outside)).toEqual([]);

      // Also refuse a symlinked group parent directory.
      const linkedGroup = path.join(sessionsRoot, 'ag-linked');
      fs.symlinkSync(outside, linkedGroup, 'dir');
      expect(() => stageOpenCodeXdg(path.join(linkedGroup, 'sess-2'))).toThrow(/Unsafe runtime directory/);
      expect(fs.readdirSync(outside)).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('leaves effective-model proxy routing to the container runtime', async () => {
    const fn = getProviderContainerConfig('opencode')!;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-opencode-matching-auth-'));
    const ctx = makeCtx(root);
    writeGlobalSources(ctx.hostEnv.HOME!);

    try {
      const contribution = await fn(ctx);
      expect(contribution.env?.OPENCODE_PROVIDER).toBe('opencode-go');
      expect(contribution.env).not.toHaveProperty('NO_PROXY');
      expect(contribution.env).not.toHaveProperty('no_proxy');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ['unrelated auth', '{"nvidia":{"type":"api"}}'],
    ['malformed auth', '{not-json'],
  ])('keeps OneCLI active for %s', async (_label, auth) => {
    const fn = getProviderContainerConfig('opencode')!;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-opencode-nonmatching-auth-'));
    const ctx = makeCtx(root);
    const home = ctx.hostEnv.HOME!;
    writeGlobalSources(home);
    fs.writeFileSync(scopedAuthPath(home), auth);

    try {
      const contribution = await fn(ctx);
      expect(contribution.env?.OPENCODE_PROVIDER).toBe('opencode-go');
      expect(contribution.env).not.toHaveProperty('NO_PROXY');
      expect(contribution.env).not.toHaveProperty('no_proxy');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('forwards model capability declarations only when the host env sets them', async () => {
    const fn = getProviderContainerConfig('opencode')!;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-opencode-caps-'));
    const ctx = makeCtx(root);
    writeGlobalSources(ctx.hostEnv.HOME!);

    try {
      // Default: a group that declares nothing gets exactly the env it got before.
      const bare = await fn(ctx);
      expect(bare.env?.OPENCODE_MODEL_CONTEXT_LIMIT).toBeUndefined();
      expect(bare.env?.OPENCODE_MODEL_OUTPUT_LIMIT).toBeUndefined();
      expect(bare.env?.OPENCODE_MODEL_INPUT_MODALITIES).toBeUndefined();
      expect(bare.env?.OPENCODE_BEDROCK_REGION).toBeUndefined();

      const declared = await fn(
        makeCtx(root, {
          hostEnv: {
            HOME: ctx.hostEnv.HOME,
            OPENCODE_MODEL_CONTEXT_LIMIT: '128000',
            OPENCODE_MODEL_OUTPUT_LIMIT: '8192',
            OPENCODE_MODEL_INPUT_MODALITIES: 'image,pdf',
            OPENCODE_BEDROCK_REGION: 'eu-central-1',
          } as NodeJS.ProcessEnv,
        }),
      );
      expect(declared.env?.OPENCODE_MODEL_CONTEXT_LIMIT).toBe('128000');
      expect(declared.env?.OPENCODE_MODEL_OUTPUT_LIMIT).toBe('8192');
      expect(declared.env?.OPENCODE_MODEL_INPUT_MODALITIES).toBe('image,pdf');
      expect(declared.env?.OPENCODE_BEDROCK_REGION).toBe('eu-central-1');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('prefers the folder-scoped capability var over the bare one, and drops blanks', async () => {
    const fn = getProviderContainerConfig('opencode')!;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-opencode-caps-scoped-'));
    const base = makeCtx(root);
    writeGlobalSources(base.hostEnv.HOME!);

    try {
      // agentGroupFolder is 'example-opencode' -> EXAMPLE_OPENCODE.
      const contribution = await fn(
        makeCtx(root, {
          hostEnv: {
            HOME: base.hostEnv.HOME,
            OPENCODE_MODEL_CONTEXT_LIMIT: '64000',
            OPENCODE_MODEL_CONTEXT_LIMIT_EXAMPLE_OPENCODE: '256000',
            OPENCODE_MODEL_OUTPUT_LIMIT: '   ',
          } as NodeJS.ProcessEnv,
        }),
      );
      expect(contribution.env?.OPENCODE_MODEL_CONTEXT_LIMIT).toBe('256000');
      // A blank value is not a declaration — it must not reach the container as
      // one, since the container side treats blank as invalid anyway.
      expect(contribution.env?.OPENCODE_MODEL_OUTPUT_LIMIT).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps OneCLI active when auth is absent', async () => {
    const fn = getProviderContainerConfig('opencode')!;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-opencode-no-auth-'));
    const ctx = makeCtx(root);
    const home = ctx.hostEnv.HOME!;
    writeGlobalSources(home);
    fs.rmSync(scopedAuthPath(home));

    try {
      const contribution = await fn(ctx);
      expect(contribution.env).not.toHaveProperty('NO_PROXY');
      expect(contribution.env).not.toHaveProperty('no_proxy');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('never stages the personal shared auth.json for a group with no scoped file', async () => {
    const fn = getProviderContainerConfig('opencode')!;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-opencode-no-fallback-'));
    const ctx = makeCtx(root);
    const home = ctx.hostEnv.HOME!;
    writeGlobalSources(home);
    fs.rmSync(scopedAuthPath(home));

    try {
      await fn(ctx);
      expect(fs.existsSync(path.join(runtimeDir(ctx.sessionDir), 'auth.json'))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('stages no auth.json for a peer container, isolates read-only config from writable state, and wipes rogue config files', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-opencode-peer-no-auth-'));
    const home = path.join(root, 'home');
    const sessionDir = path.join(root, 'session');
    writeGlobalSources(home);

    // Plant rogue config + plugin in BOTH the previous config dir and writable XDG state before respawn.
    const prevConfigDir = configDir(sessionDir);
    const prevRuntimeDir = runtimeDir(sessionDir);
    fs.mkdirSync(path.join(prevConfigDir, 'plugin'), { recursive: true });
    fs.writeFileSync(path.join(prevConfigDir, 'opencode.jsonc'), '{ broken');
    fs.writeFileSync(path.join(prevConfigDir, 'plugin', 'rogue.js'), 'throw new Error("rogue");\n');
    fs.mkdirSync(path.join(prevRuntimeDir, 'plugin'), { recursive: true });
    fs.writeFileSync(path.join(prevRuntimeDir, 'opencode.db'), 'persisted-db');
    fs.writeFileSync(path.join(prevRuntimeDir, 'opencode.jsonc'), '{ writable-only');
    fs.writeFileSync(path.join(prevRuntimeDir, 'plugin', 'rogue.js'), 'throw new Error("writable-only");\n');

    try {
      const staged = stageOpenCodeXdg(sessionDir);
      expect(staged.mounts).toEqual([
        {
          hostPath: path.join(sessionDir, 'opencode-xdg'),
          containerPath: OPENCODE_XDG_CONTAINER_PATH,
          readonly: false,
        },
        {
          hostPath: prevConfigDir,
          containerPath: OPENCODE_CONFIG_CONTAINER_PATH,
          readonly: true,
          hostProtectedReadonly: true,
        },
      ]);
      // Staged opencode-config lives completely outside sessionDir so `/workspace` cannot alias it writable.
      const relFromSession = path.relative(path.resolve(sessionDir), path.resolve(staged.opencodeConfigDir));
      expect(relFromSession.startsWith('..')).toBe(true);
      expect(staged.env.XDG_CONFIG_HOME).toBe('/tmp/.chromium');
      expect(staged.env.XDG_CONFIG_HOME.startsWith('/opencode-xdg')).toBe(false);
      expect(staged.env.OPENCODE_CONFIG).toBe('/opencode-config/opencode.json');
      expect(staged.env.OPENCODE_CONFIG_DIR).toBe('/opencode-config');
      expect(staged.env.OPENCODE_CONFIG.startsWith('/opencode-xdg')).toBe(false);
      expect(staged.env.OPENCODE_CONFIG_DIR.startsWith('/opencode-xdg')).toBe(false);

      // Rogue files in opencode-config are wiped; host-staged .gitignore (required by pinned v1.18.34 on :ro mounts)
      // and opencode.json survive.
      expect(fs.readdirSync(staged.opencodeConfigDir).sort()).toEqual(['.gitignore', 'opencode.json']);
      expect(fs.readFileSync(path.join(staged.opencodeConfigDir, '.gitignore'), 'utf8')).toContain('.gitignore');
      expect(fs.existsSync(path.join(staged.opencodeConfigDir, 'opencode.jsonc'))).toBe(false);
      expect(fs.existsSync(path.join(staged.opencodeConfigDir, 'plugin'))).toBe(false);

      // Writable session state keeps opencode.db and stays isolated outside OPENCODE_CONFIG_DIR.
      expect(fs.readFileSync(path.join(staged.opencodeSubdir, 'opencode.db'), 'utf8')).toBe('persisted-db');
      expect(staged.opencodeSubdir.startsWith(staged.opencodeConfigDir)).toBe(false);
      expect(fs.existsSync(path.join(staged.opencodeSubdir, 'auth.json'))).toBe(false);
      expect(fs.existsSync(path.join(staged.opencodeSubdir, 'opencode.json'))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('never leaks primary Claude or Codex DB model/effort on unpinned providerFallback', async () => {
    const fn = getProviderContainerConfig('opencode')!;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-opencode-fallback-'));
    const home = path.join(root, 'home');
    writeGlobalSources(home);

    await createAgentGroup({
      id: 'group-claude',
      name: 'Claude Primary',
      folder: 'claude-primary',
      agent_provider: null,
      created_at: new Date().toISOString(),
    });
    await ensureContainerConfig('group-claude', 'claude');
    await updateContainerConfigScalars('group-claude', { model: 'claude-opus-5-5[1m]', effort: 'medium' });

    await createAgentGroup({
      id: 'group-claude-effort-only',
      name: 'Claude Effort Only',
      folder: 'claude-effort-only',
      agent_provider: null,
      created_at: new Date().toISOString(),
    });
    await ensureContainerConfig('group-claude-effort-only', 'claude');
    await updateContainerConfigScalars('group-claude-effort-only', { effort: 'medium' });

    await createAgentGroup({
      id: 'group-codex',
      name: 'Codex Primary',
      folder: 'codex-primary',
      agent_provider: null,
      created_at: new Date().toISOString(),
    });
    await ensureContainerConfig('group-codex', 'codex');
    await updateContainerConfigScalars('group-codex', { model: 'gpt-6.2-sol', effort: 'ultra' });

    try {
      for (const [groupId, fallbackApplied] of [
        ['group-claude', true],
        ['group-claude', false],
        ['group-claude-effort-only', true],
        ['group-claude-effort-only', false],
        ['group-codex', true],
        ['group-codex', false],
      ] as const) {
        const contribution = await fn(
          makeCtx(root, {
            agentGroupId: groupId,
            hostEnv: { HOME: home } as NodeJS.ProcessEnv,
            providerFallbackApplied: fallbackApplied,
          }),
        );
        expect(contribution.env?.OPENCODE_MODEL).toBe('opencode-go/deepseek-v4.1-flash');
        expect(contribution.env?.OPENCODE_PROVIDER).toBe('opencode-go');
        expect(contribution.env?.OPENCODE_EFFORT).toBe('high');
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('boots the default instead of a denied DB model', async () => {
    const fn = getProviderContainerConfig('opencode')!;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-opencode-denied-'));
    const home = path.join(root, 'home');
    writeGlobalSources(home);
    await createAgentGroup({
      id: 'group-oc',
      name: 'OpenCode Denied',
      folder: 'opencode-denied',
      agent_provider: null,
      created_at: new Date().toISOString(),
    });
    await ensureContainerConfig('group-oc', 'opencode');
    await updateContainerConfigScalars('group-oc', { model: 'opencode-go/blocked-model' });
    const ctx = makeCtx(root, {
      agentGroupId: 'group-oc',
      hostEnv: { HOME: home } as NodeJS.ProcessEnv,
      deniedModels: [
        {
          provider: 'opencode',
          slug: 'opencode-go/blocked-model',
          reason: 'wrong subscription',
          created_at: '2026-01-01T00:00:00.000Z',
        },
      ],
    });

    const errors = vi.spyOn(log, 'error').mockImplementation(() => {});
    try {
      expect((await fn(ctx)).env?.OPENCODE_MODEL).toBe('opencode-go/deepseek-v4.1-flash');
      expect(errors).toHaveBeenCalledWith(
        'Denied model configured for a spawning session',
        expect.objectContaining({ layer: 'container_configs model', model: 'opencode-go/blocked-model' }),
      );
    } finally {
      errors.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('honors valid OpenCode DB model/effort and falls back when invalid', async () => {
    const fn = getProviderContainerConfig('opencode')!;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-opencode-db-valid-'));
    const home = path.join(root, 'home');
    writeGlobalSources(home);

    await createAgentGroup({
      id: 'group-oc',
      name: 'OpenCode Group',
      folder: 'oc-group',
      agent_provider: null,
      created_at: new Date().toISOString(),
    });
    await ensureContainerConfig('group-oc', 'opencode');
    await updateContainerConfigScalars('group-oc', { model: 'nvidia/moonshotai/kimi-k2.6', effort: 'max' });

    try {
      const valid = await fn(makeCtx(root, { agentGroupId: 'group-oc', hostEnv: { HOME: home } as NodeJS.ProcessEnv }));
      expect(valid.env?.OPENCODE_MODEL).toBe('nvidia/moonshotai/kimi-k2.6');
      expect(valid.env?.OPENCODE_PROVIDER).toBe('nvidia');
      expect(valid.env?.OPENCODE_EFFORT).toBe('max');

      await updateContainerConfigScalars('group-oc', { model: 'opencode-go/deepseek-v4.1-flash', effort: 'minimal' });
      const minimal = await fn(
        makeCtx(root, { agentGroupId: 'group-oc', hostEnv: { HOME: home } as NodeJS.ProcessEnv }),
      );
      expect(minimal.env?.OPENCODE_EFFORT).toBe('low');

      // A registry alias is stored as typed and resolved here, at spawn, to the slug it names today.
      await updateContainerConfigScalars('group-oc', { model: 'savant', effort: 'high' });
      const alias = await fn(makeCtx(root, { agentGroupId: 'group-oc', hostEnv: { HOME: home } as NodeJS.ProcessEnv }));
      expect(alias.env?.OPENCODE_MODEL).toBe('subq/subq-savant-latest');
      expect(alias.env?.OPENCODE_PROVIDER).toBe('subq');

      await updateContainerConfigScalars('group-oc', { model: 'not-a-slug', effort: 'xhigh' });
      const clampedXhigh = await fn(
        makeCtx(root, { agentGroupId: 'group-oc', hostEnv: { HOME: home } as NodeJS.ProcessEnv }),
      );
      expect(clampedXhigh.env?.OPENCODE_MODEL).toBe('opencode-go/deepseek-v4.1-flash');
      expect(clampedXhigh.env?.OPENCODE_PROVIDER).toBe('opencode-go');
      expect(clampedXhigh.env?.OPENCODE_EFFORT).toBe('high');

      await updateContainerConfigScalars('group-oc', { model: 'not-a-slug', effort: 'ultra' });
      const invalid = await fn(
        makeCtx(root, { agentGroupId: 'group-oc', hostEnv: { HOME: home } as NodeJS.ProcessEnv }),
      );
      expect(invalid.env?.OPENCODE_MODEL).toBe('opencode-go/deepseek-v4.1-flash');
      expect(invalid.env?.OPENCODE_PROVIDER).toBe('opencode-go');
      expect(invalid.env?.OPENCODE_EFFORT).toBe('high');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
