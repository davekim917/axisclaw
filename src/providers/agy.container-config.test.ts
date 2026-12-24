/**
 * The agy provider's per-session home and its host-rendered, read-only config dir: the container gets its own copy of
 * the fleet's agy login, and none when there is none to copy; a home a previous container wrote cannot redirect the
 * host's writes; skills, MCP
 * servers and the instruction overflow arrive through a dir the container cannot edit.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { TEST_ROOT } = vi.hoisted(() => ({ TEST_ROOT: uniqueTmpRoot('agy-container-config') }));

vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  DATA_DIR: `${TEST_ROOT}/data`,
  GROUPS_DIR: `${TEST_ROOT}/groups`,
}));

vi.mock('../notify-owner.js', () => ({ notifyOwner: vi.fn(async () => ({ code: 0, message: 'delivered' })) }));

import {
  getProviderContainerConfig,
  providerChannelDefaultEnv,
  type ProviderContainerContext,
} from './provider-container-registry.js';
import { AGY_CHANNEL_DEFAULT_ENV, AGY_HOOKS_SOURCE, renderAgyMcpConfig, withAgyHeadless } from './agy.js';
import { _resetAgyLoginAlertsForTesting, agyLoginFile, agyLoginFileFor } from './agy-login.js';
import { sessionHostStateDirFor } from '../session-manager.js';

const FOLDER = 'example-agy';
const FLEET_LOGIN = agyLoginFileFor('refresh-token-SENTINEL-example');
const PLUGINS_HOME = path.join(TEST_ROOT, 'home');

function ctx(
  sessionDir: string,
  selectedSkills: string[] = [],
  workgroupExcludePlugins: string[] = [],
  workgroupId = 'wg-mine',
): ProviderContainerContext {
  return {
    sessionDir,
    agentGroupId: 'grp-1',
    agentGroupFolder: FOLDER,
    groupDir: path.join(TEST_ROOT, 'groups', FOLDER),
    selectedSkills,
    hostEnv: { HOME: TEST_ROOT } as NodeJS.ProcessEnv,
    workgroupId,
    workgroupExcludePlugins,
    deniedModels: [],
  };
}

function newSession(): string {
  fs.mkdirSync(TEST_ROOT, { recursive: true });
  return fs.mkdtempSync(path.join(TEST_ROOT, 'session-'));
}

function writeSkill(dir: string, name: string, body = 'skill body'): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name}\n---\n${body}\n`);
}

let homedirSpy: ReturnType<typeof vi.spyOn> | undefined;
beforeEach(() => {
  fs.mkdirSync(path.join(PLUGINS_HOME, 'plugins'), { recursive: true });
  fs.mkdirSync(path.join(TEST_ROOT, 'groups', FOLDER), { recursive: true });
  homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(PLUGINS_HOME);
  fs.mkdirSync(path.dirname(agyLoginFile()), { recursive: true, mode: 0o700 });
  fs.writeFileSync(agyLoginFile(), FLEET_LOGIN, { mode: 0o600 });
  _resetAgyLoginAlertsForTesting();
});
afterEach(() => {
  homedirSpy?.mockRestore();
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
});
afterAll(() => fs.rmSync(TEST_ROOT, { recursive: true, force: true }));

describe('agy provider container-config', () => {
  it("mounts a per-session ~/.gemini holding its own copy of the fleet's agy login, with each rendered item read-only over it", async () => {
    const sessionDir = newSession();

    const contribution = await getProviderContainerConfig('agy')!(ctx(sessionDir));

    const rendered = path.join(sessionDir, '.host', 'agy-config', 'render');
    const loginCopy = path.join(
      TEST_ROOT,
      'data',
      'agy-login',
      'sessions',
      path.basename(sessionDir),
      'antigravity-oauth-token',
    );
    expect(contribution.mounts).toEqual([
      { hostPath: path.join(sessionDir, 'agy'), containerPath: '/home/node/.gemini', readonly: false },
      {
        hostPath: loginCopy,
        containerPath: '/home/node/.gemini/antigravity-cli/antigravity-oauth-token',
        readonly: false,
      },
      {
        hostPath: path.join(sessionHostStateDirFor(sessionDir), 'agy-config'),
        containerPath: '/home/node/.gemini/config',
        readonly: false,
      },
      {
        hostPath: path.join(rendered, 'mcp_config.json'),
        containerPath: '/home/node/.gemini/config/mcp_config.json',
        readonly: true,
      },
      { hostPath: path.join(rendered, 'skills'), containerPath: '/home/node/.gemini/config/skills', readonly: true },
      { hostPath: path.join(rendered, 'AGENTS.md'), containerPath: '/home/node/.gemini/AGENTS.md', readonly: true },
      { hostPath: AGY_HOOKS_SOURCE, containerPath: '/home/node/.gemini/config/hooks.json', readonly: true },
      {
        hostPath: expect.stringMatching(/container\/agy-system\/plugins$/),
        containerPath: '/home/node/.gemini/config/plugins',
        readonly: true,
      },
    ]);
    expect(contribution.env).toEqual({ AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
    expect(providerChannelDefaultEnv('agy')).toEqual(AGY_CHANNEL_DEFAULT_ENV);
    expect(fs.readFileSync(loginCopy, 'utf-8')).toBe(FLEET_LOGIN);
    expect(fs.statSync(loginCopy).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(path.join(sessionDir, 'agy', 'antigravity-cli', 'antigravity-oauth-token'), 'utf-8')).toBe(
      '',
    );
  });

  it('copies the fleet login again over whatever the last container left in the session', async () => {
    const sessionDir = newSession();
    const first = await getProviderContainerConfig('agy')!(ctx(sessionDir));
    const copy = first.mounts!.find((m) => m.containerPath.endsWith('antigravity-oauth-token'))!.hostPath;
    fs.writeFileSync(copy, agyLoginFileFor('refresh-token-a-container-wrote'));

    await getProviderContainerConfig('agy')!(ctx(sessionDir));

    expect(fs.readFileSync(copy, 'utf-8')).toBe(FLEET_LOGIN);
    expect(fs.readFileSync(agyLoginFile(), 'utf-8')).toBe(FLEET_LOGIN);
  });

  it.each([
    ['absent', () => fs.rmSync(agyLoginFile())],
    [
      'without a refresh token',
      () => fs.writeFileSync(agyLoginFile(), JSON.stringify({ token: { access_token: 'x' } })),
    ],
    ['not JSON', () => fs.writeFileSync(agyLoginFile(), '{not json')],
  ])('refuses the spawn, naming the login command, when the fleet login is %s', async (_label, breakLogin) => {
    breakLogin();
    const sessionDir = newSession();
    await expect(getProviderContainerConfig('agy')!(ctx(sessionDir))).rejects.toThrow(
      /agy refused to start: .*agy acp --login/,
    );
    expect(fs.existsSync(path.join(TEST_ROOT, 'data', 'agy-login', 'sessions', path.basename(sessionDir)))).toBe(false);
  });

  it("makes every mount source and mountpoint, keeps agy's own config writes, and declares the layout", async () => {
    const sessionDir = newSession();
    await getProviderContainerConfig('agy')!(ctx(sessionDir));
    const state = path.join(sessionHostStateDirFor(sessionDir), 'agy-config');
    fs.mkdirSync(path.join(state, 'projects'));

    const contribution = await getProviderContainerConfig('agy')!(ctx(sessionDir));

    for (const mount of contribution.mounts!) expect(fs.existsSync(mount.hostPath)).toBe(true);
    const home = path.join(sessionDir, 'agy');
    expect(fs.lstatSync(path.join(home, 'config')).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(home, 'AGENTS.md'), 'utf-8')).toBe('');
    expect(fs.readFileSync(path.join(state, 'mcp_config.json'), 'utf-8')).toBe('');
    expect(fs.lstatSync(path.join(state, 'skills')).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(state, 'hooks.json'), 'utf-8')).toBe('');
    expect(fs.lstatSync(path.join(state, 'plugins')).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(state, '.migrated'), 'utf-8')).toBe('');
    expect(fs.existsSync(path.join(state, 'projects'))).toBe(true);
    expect(contribution.instructions).toEqual({
      maxBytesPerFile: 23_500,
      overflowPath: path.join(sessionDir, '.host', 'agy-config', 'render', 'AGENTS.md'),
      composesPluginRulesets: true,
    });
  });

  it('replaces a link planted at a mountpoint in the writable config dir instead of writing through it', async () => {
    const sessionDir = newSession();
    await getProviderContainerConfig('agy')!(ctx(sessionDir));
    const outsideFile = path.join(fs.mkdtempSync(path.join(TEST_ROOT, 'outside-')), 'victim');
    fs.writeFileSync(outsideFile, 'host file');
    const mountpoint = path.join(sessionHostStateDirFor(sessionDir), 'agy-config', 'mcp_config.json');
    fs.rmSync(mountpoint);
    fs.symlinkSync(outsideFile, mountpoint);

    await getProviderContainerConfig('agy')!(ctx(sessionDir));

    expect(fs.readFileSync(outsideFile, 'utf-8')).toBe('host file');
    expect(fs.lstatSync(mountpoint).isSymbolicLink()).toBe(false);
  });

  it('replaces planted links at the state dir and the token file instead of writing through them', async () => {
    const sessionDir = newSession();
    const outside = fs.mkdtempSync(path.join(TEST_ROOT, 'outside-'));
    const outsideFile = path.join(outside, 'victim');
    fs.writeFileSync(outsideFile, 'host file');
    fs.mkdirSync(path.join(sessionDir, 'agy'), { recursive: true });
    fs.symlinkSync(outside, path.join(sessionDir, 'agy', 'antigravity-cli'));

    await getProviderContainerConfig('agy')!(ctx(sessionDir));
    const stateDir = path.join(sessionDir, 'agy', 'antigravity-cli');
    expect(fs.lstatSync(stateDir).isDirectory()).toBe(true);
    expect(fs.readdirSync(outside)).toEqual(['victim']);

    fs.rmSync(path.join(stateDir, 'antigravity-oauth-token'));
    fs.symlinkSync(outsideFile, path.join(stateDir, 'antigravity-oauth-token'));
    await getProviderContainerConfig('agy')!(ctx(sessionDir));

    expect(fs.readFileSync(outsideFile, 'utf-8')).toBe('host file');
    expect(fs.lstatSync(path.join(stateDir, 'antigravity-oauth-token')).isSymbolicLink()).toBe(false);
  });
});

describe('agy in another provider’s container', () => {
  const contribution = { env: { EXAMPLE: '1' }, mounts: [{ hostPath: '/x', containerPath: '/x', readonly: true }] };
  const peer = (sessionDir: string, commandGuardMounted = true) =>
    withAgyHeadless('claude', contribution, { sessionDir }, commandGuardMounted);
  const copies = () => path.join(path.dirname(path.dirname(path.dirname(agyLoginFile()))), 'sessions');

  it('is signed in and guarded, without the group’s instructions, skills or MCP servers', () => {
    const sessionDir = newSession();
    const { mounts = [], env } = peer(sessionDir);

    expect(env).toEqual(contribution.env);
    expect(mounts[0]).toEqual(contribution.mounts[0]);
    const at = (item: string) => mounts.find((m) => m.containerPath === `/home/node/.gemini${item}`);
    const token = at('/antigravity-cli/antigravity-oauth-token')!;
    expect(fs.readFileSync(token.hostPath, 'utf-8')).toBe(FLEET_LOGIN);
    expect(fs.statSync(token.hostPath).mode & 0o777).toBe(0o600);
    expect(token.hostPath.startsWith(copies())).toBe(true);
    expect(at('/config/hooks.json')).toMatchObject({ hostPath: AGY_HOOKS_SOURCE, readonly: true });
    expect(at('/config/plugins')).toMatchObject({ readonly: true });
    expect(at('/config/mcp_config.json')).toMatchObject({ readonly: true });
    expect(JSON.parse(fs.readFileSync(at('/config/mcp_config.json')!.hostPath, 'utf-8'))).toEqual({ mcpServers: {} });
    expect([at('/AGENTS.md'), at('/config/skills')]).toEqual([undefined, undefined]);
  });

  it('starts every spawn from an empty home', () => {
    const sessionDir = newSession();
    const home = () => peer(sessionDir).mounts!.find((m) => m.containerPath === '/home/node/.gemini')!.hostPath;
    fs.writeFileSync(path.join(home(), 'AGENTS.md'), 'left behind');

    expect(fs.readdirSync(home()).sort()).toEqual(['antigravity-cli', 'config']);
  });

  it('is withheld where the command guard is not mounted, and an earlier copy is removed', () => {
    const sessionDir = newSession();
    peer(sessionDir);
    expect(fs.readdirSync(copies())).toEqual([path.basename(sessionDir)]);

    expect(peer(sessionDir, false)).toBe(contribution);
    expect(fs.readdirSync(copies())).toEqual([]);
  });

  it.each([
    ['no login', () => fs.rmSync(agyLoginFile())],
    ['a login other users can read', () => fs.chmodSync(agyLoginFile(), 0o644)],
  ])('is left out, and the spawn goes on, on a host with %s', (_label, change) => {
    change();
    expect(peer(newSession())).toBe(contribution);
  });
});

describe('agy skills', () => {
  it('copies bundled, plugin and template skills as real files, honouring exclusions, workgroup scopes and containment', async () => {
    const plugins = path.join(PLUGINS_HOME, 'plugins');
    writeSkill(path.join(plugins, 'example-skills', 'skills', 'alpha'), 'alpha', 'ALPHA_BODY');
    fs.writeFileSync(path.join(plugins, 'example-skills', 'skills', 'alpha', 'notes.md'), 'IN_REPO_NOTES');
    fs.symlinkSync(
      path.join(plugins, 'example-skills', 'skills', 'alpha', 'notes.md'),
      path.join(plugins, 'example-skills', 'skills', 'alpha', 'linked-notes.md'),
    );
    const secret = path.join(TEST_ROOT, 'host-secret.txt');
    fs.writeFileSync(secret, 'HOST_SECRET_7f3a');
    fs.symlinkSync(secret, path.join(plugins, 'example-skills', 'skills', 'alpha', 'escape.md'));
    writeSkill(path.join(plugins, 'excluded-skills', 'skills', 'beta'), 'beta');
    writeSkill(path.join(plugins, 'scoped-skills', 'skills', 'gamma'), 'gamma');
    fs.mkdirSync(path.join(plugins, 'scoped-skills', 'skills', 'scoped-support'), { recursive: true });
    fs.writeFileSync(path.join(plugins, 'scoped-skills', 'skills', 'scoped-support', 'notes.md'), 'OUT_OF_SCOPE_9e4d');
    // An allowed plugin whose skills dir links into the out-of-scope one: nothing of the latter may come through.
    fs.mkdirSync(path.join(plugins, 'allowed-linker', '.agents'), { recursive: true });
    fs.symlinkSync(
      path.join(plugins, 'scoped-skills', 'skills'),
      path.join(plugins, 'allowed-linker', '.agents', 'skills'),
    );
    writeSkill(path.join(plugins, 'own-workgroup-skills', 'skills', 'epsilon'), 'epsilon');
    // A plugin whose skills dir links out of its repository: discovery follows it, the copy must not.
    const shared = path.join(TEST_ROOT, 'host-shared-skills');
    writeSkill(path.join(shared, 'zeta'), 'zeta');
    fs.writeFileSync(path.join(shared, 'zeta', 'private.md'), 'HOST_PRIVATE_2c9b');
    fs.mkdirSync(path.join(plugins, 'linked-skills', '.agents'), { recursive: true });
    fs.symlinkSync(shared, path.join(plugins, 'linked-skills', '.agents', 'skills'));
    writeSkill(path.join(plugins, 'workgroup-excluded', 'skills', 'delta'), 'delta');
    fs.mkdirSync(path.join(TEST_ROOT, 'data'), { recursive: true });
    fs.writeFileSync(
      path.join(TEST_ROOT, 'data', 'plugin-scopes.json'),
      JSON.stringify({
        version: 1,
        plugins: { 'scoped-skills': ['wg-other'], 'own-workgroup-skills': ['wg-mine'] },
      }),
    );
    fs.writeFileSync(
      path.join(TEST_ROOT, 'groups', FOLDER, 'container.json'),
      JSON.stringify({ excludePlugins: ['excluded-skills'] }),
    );
    writeSkill(path.join(TEST_ROOT, 'data', 'v2-sessions', 'grp-1', '.claude-shared', 'skills', 'tmpl'), 'tmpl');
    const bundled = fs.readdirSync(path.join(process.cwd(), 'container', 'skills'))[0];
    const sessionDir = newSession();
    const skillsDir = path.join(sessionDir, '.host', 'agy-config', 'render', 'skills');
    writeSkill(path.join(skillsDir, 'stale'), 'stale');

    await getProviderContainerConfig('agy')!(ctx(sessionDir, [bundled], ['workgroup-excluded']));

    expect(fs.readdirSync(skillsDir).sort()).toEqual(['alpha', bundled, 'epsilon', 'tmpl'].sort());
    const alpha = path.join(skillsDir, 'alpha');
    expect(fs.readFileSync(path.join(alpha, 'SKILL.md'), 'utf-8')).toContain('ALPHA_BODY');
    expect(fs.lstatSync(path.join(alpha, 'linked-notes.md')).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(alpha, 'linked-notes.md'), 'utf-8')).toBe('IN_REPO_NOTES');
    expect(fs.existsSync(path.join(alpha, 'escape.md'))).toBe(false);
    expect(fs.existsSync(path.join(skillsDir, bundled, 'SKILL.md'))).toBe(true);
  });
});

describe('agy skills: support folders', () => {
  it('renders a folder beside a plugin’s skills, and never the plugins beside a single-skill repository', async () => {
    const plugins = path.join(PLUGINS_HOME, 'plugins');
    writeSkill(path.join(plugins, 'loom-kit', 'skills', 'weave'), 'weave');
    fs.mkdirSync(path.join(plugins, 'loom-kit', 'skills', 'shared-notes'), { recursive: true });
    fs.writeFileSync(path.join(plugins, 'loom-kit', 'skills', 'shared-notes', 'notes.md'), 'SHARED_NOTES');
    writeSkill(path.join(plugins, 'solo-skill'), 'solo-skill');
    fs.mkdirSync(path.join(plugins, 'other-tenant'), { recursive: true });
    fs.writeFileSync(path.join(plugins, 'other-tenant', 'private.md'), 'OTHER_TENANT');
    const sessionDir = newSession();
    const skillsDir = path.join(sessionDir, '.host', 'agy-config', 'render', 'skills');

    await getProviderContainerConfig('agy')!(ctx(sessionDir, [], []));

    expect(fs.readFileSync(path.join(skillsDir, 'shared-notes', 'notes.md'), 'utf8')).toBe('SHARED_NOTES');
    expect(fs.existsSync(path.join(skillsDir, 'solo-skill', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(skillsDir, 'other-tenant'))).toBe(false);
  });
});

describe('agy skills: packs', () => {
  it('renders none of a pack’s skills, only the selected skill that stands for it', async () => {
    writeSkill(path.join(PLUGINS_HOME, 'plugins', 'remotion-skills', 'skills', 'kit-one'), 'kit-one');
    fs.mkdirSync(path.join(TEST_ROOT, 'data'), { recursive: true });
    fs.writeFileSync(
      path.join(TEST_ROOT, 'data', 'plugin-scopes.json'),
      JSON.stringify({ version: 1, plugins: {}, packs: { 'remotion-skills': 'remotion' } }),
    );
    const sessionDir = newSession();
    await getProviderContainerConfig('agy')!(ctx(sessionDir, ['remotion'], []));
    expect(fs.readdirSync(path.join(sessionDir, '.host', 'agy-config', 'render', 'skills'))).toEqual(['remotion']);
  });
});

describe('agy skills: quoted frontmatter names', () => {
  it('renders a skill whose frontmatter quotes its name under the decoded name', async () => {
    const dir = path.join(PLUGINS_HOME, 'plugins', 'tutor', 'skills', 'socratic-tutor');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'SKILL.md'),
      '---\nname: "socratic-tutor"\ndescription: "Teach by questions"\n---\nbody\n',
    );
    const sessionDir = newSession();
    const skillsDir = path.join(sessionDir, '.host', 'agy-config', 'render', 'skills');

    await getProviderContainerConfig('agy')!(ctx(sessionDir, [], []));

    expect(fs.readdirSync(skillsDir)).toContain('socratic-tutor');
    expect(fs.readdirSync(skillsDir)).not.toContain('"socratic-tutor"');
  });
});

describe('agy skills: invoke-only and sub-plugin skills', () => {
  it('renders an invoke-only skill with its flag, and the orchestrate sub-plugin skill', async () => {
    const plugins = path.join(PLUGINS_HOME, 'plugins');
    const manual = path.join(plugins, 'quill-kit', 'skills', 'quill-review');
    fs.mkdirSync(manual, { recursive: true });
    fs.writeFileSync(
      path.join(manual, 'SKILL.md'),
      '---\nname: quill-review\ndescription: d\ndisable-model-invocation: true\n---\nbody\n',
    );
    writeSkill(path.join(plugins, 'bootstrap', 'plugins', 'orchestrate', 'skills', 'orchestrate'), 'orchestrate');
    const sessionDir = newSession();
    const skillsDir = path.join(sessionDir, '.host', 'agy-config', 'render', 'skills');

    await getProviderContainerConfig('agy')!(ctx(sessionDir, [], []));

    expect(fs.readdirSync(skillsDir)).toEqual(expect.arrayContaining(['orchestrate', 'quill-review']));
    expect(fs.readFileSync(path.join(skillsDir, 'quill-review', 'SKILL.md'), 'utf8')).toContain(
      'disable-model-invocation: true',
    );
  });
});

describe('agy mcp_config.json', () => {
  it('renders the built-in server with its explicit env, plus every configured server in the shapes agy reads', () => {
    const rendered = JSON.parse(
      renderAgyMcpConfig(
        {
          docs: {
            type: 'http',
            url: 'https://mcp.example.test/mcp',
            headers: { Authorization: 'Bearer placeholder' },
            instructions: 'not for the config file',
          },
          tool: {
            command: './bin/server',
            args: ['${PLUGIN_ROOT}/main.js'],
            cwd: './srv',
            env: { STATE: '${PLUGIN_DATA}/state' },
            timeout: 610_000,
            pluginRoot: '/workspace/agent/plugins/demo',
            plugin: 'demo',
            displayName: 'Demo',
          },
          'slack-user-token': { command: 'bun', args: ['retired.ts'] },
        },
        {
          NANOCLAW_ASSISTANT_NAME: 'Example',
          NANOCLAW_THREAD_ID: 'thread-1',
          GIT_AUTHOR_NAME: 'Example Agent',
          GITHUB_TOKEN_FILE: '/run/secrets/gh-token',
          GH_TOKEN: 'credential-must-not-render',
          EXA_API_KEY: 'credential-must-not-render',
        },
      ),
    );

    expect(rendered).toEqual({
      mcpServers: {
        nanoclaw: {
          command: 'bun',
          args: ['run', '/app/src/mcp-tools/index.ts'],
          env: {
            NANOCLAW_ASSISTANT_NAME: 'Example',
            NANOCLAW_THREAD_ID: 'thread-1',
            GIT_AUTHOR_NAME: 'Example Agent',
            GITHUB_TOKEN_FILE: '/run/secrets/gh-token',
          },
          timeoutSeconds: 610,
        },
        docs: { serverUrl: 'https://mcp.example.test/mcp', headers: { Authorization: 'Bearer placeholder' } },
        tool: {
          command: '/workspace/agent/plugins/demo/bin/server',
          args: ['/workspace/agent/plugins/demo/main.js'],
          cwd: '/workspace/agent/plugins/demo/srv',
          env: {
            STATE: '/workspace/agent/plugin-data/demo/state',
            PLUGIN_ROOT: '/workspace/agent/plugins/demo',
            PLUGIN_DATA: '/workspace/agent/plugin-data/demo',
          },
          timeoutSeconds: 610,
        },
      },
    });
  });

  it("writes the spawn's servers into the read-only config dir", async () => {
    const sessionDir = newSession();
    const contribution = await getProviderContainerConfig('agy')!(ctx(sessionDir));

    contribution.renderMcpServers!({ docs: { type: 'http', url: 'https://mcp.example.test/mcp' } }, {});

    const file = path.join(sessionDir, '.host', 'agy-config', 'render', 'mcp_config.json');
    expect(Object.keys(JSON.parse(fs.readFileSync(file, 'utf-8')).mcpServers)).toEqual(['nanoclaw', 'docs']);
  });

  it('registers the bootstrap agy guard for every tool, fail-closed under the guard timeout', () => {
    const hooks = JSON.parse(fs.readFileSync(AGY_HOOKS_SOURCE, 'utf-8'));
    const entries = Object.values(hooks) as Array<{
      PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string; timeout: number }> }>;
    }>;

    expect(entries).toHaveLength(1);
    const [pre] = entries[0].PreToolUse;
    expect(pre.matcher).toBe('*');
    expect(pre.hooks[0].command).toMatch(
      /\/bin\/bash \/workspace\/plugins\/bootstrap\/plugins\/workflow-agents\/hooks\/agy-guard\.sh PreToolUse$/,
    );
    expect(pre.hooks[0].timeout).toBe(3660);
  });
});
