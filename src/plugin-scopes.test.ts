import fs from 'fs';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { DATA_DIR, warn } = vi.hoisted(() => ({
  DATA_DIR: `${uniqueTmpRoot('plugin-scopes-test')}/data`,
  warn: vi.fn(),
}));

vi.mock('./config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./config.js')>()),
  DATA_DIR,
}));

// NOT spread: log.ts installs process-wide handlers at module scope.
vi.mock('./log.js', () => ({
  setLogScrubber: vi.fn(),
  log: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn(), fatal: vi.fn() },
  isSurvivableIoError: vi.fn(() => false),
}));

import { validateExcludePlugins } from './plugin-exclusions.js';
import {
  PLUGIN_SCOPES_POLICY_PATH,
  loadPluginPolicy,
  loadPluginScopes,
  packedPlugins,
  parsePluginPolicy,
  parsePluginScopes,
  pluginAllowedForWorkgroup,
  scopedPluginNames,
  warnUnmatchedPluginScopes,
} from './plugin-scopes.js';

function writePolicy(policy: unknown): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(PLUGIN_SCOPES_POLICY_PATH, typeof policy === 'string' ? policy : JSON.stringify(policy));
}

beforeEach(() => {
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

afterEach(() => {
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

describe('loadPluginScopes', () => {
  it('scopes nothing when there is no policy file', () => {
    expect(PLUGIN_SCOPES_POLICY_PATH).toBe(path.join(DATA_DIR, 'plugin-scopes.json'));
    expect(loadPluginScopes().size).toBe(0);
  });

  it('reads plugin → workgroup lists', () => {
    writePolicy({ version: 1, plugins: { 'client-plugin': ['client-wg', 'client-dev'], retired: [] } });
    const scopes = loadPluginScopes();
    expect([...(scopes.get('client-plugin') ?? [])]).toEqual(['client-wg', 'client-dev']);
    expect([...(scopes.get('retired') ?? [])]).toEqual([]);
    expect([...scopedPluginNames(scopes)].sort()).toEqual(['client-plugin', 'retired']);
  });

  it('throws on a policy that does not parse rather than guessing', () => {
    writePolicy('{ not json');
    expect(() => loadPluginScopes()).toThrow('JSON parse failed');
  });

  it.each([
    ['a non-object top level', []],
    ['a wrong version', { version: 2, plugins: {} }],
    ['an unknown top-level key', { version: 1, plugins: {}, extra: true }],
    ['plugins that is not an object', { version: 1, plugins: ['client-plugin'] }],
    ['a plugin name with a separator', { version: 1, plugins: { 'a/b': ['client-wg'] } }],
    ['a plugin name of ..', { version: 1, plugins: { '..': ['client-wg'] } }],
    ['a workgroup list that is not an array', { version: 1, plugins: { 'client-plugin': 'client-wg' } }],
    ['a workgroup ID that is not a slug', { version: 1, plugins: { 'client-plugin': ['Client WG'] } }],
  ])('throws on %s', (_label, policy) => {
    expect(() => parsePluginScopes(JSON.stringify(policy))).toThrow('Invalid plugin scope policy');
  });

  it('keeps a narrower plugin-name rule than excludePlugins, whose names the operator did not choose', () => {
    expect(validateExcludePlugins(['c++-tools'])).toEqual(['c++-tools']);
    expect(() => parsePluginScopes(JSON.stringify({ version: 1, plugins: { 'c++-tools': ['client-wg'] } }))).toThrow(
      'Invalid plugin scope policy',
    );
  });
});

describe('pluginAllowedForWorkgroup', () => {
  const scopes = parsePluginScopes(
    JSON.stringify({ version: 1, plugins: { 'client-plugin': ['client-wg'], retired: [] } }),
  );

  it('delivers an unscoped plugin everywhere, as before', () => {
    expect(pluginAllowedForWorkgroup('shared-plugin', 'other-wg', scopes)).toBe(true);
    expect(pluginAllowedForWorkgroup('shared-plugin', undefined, scopes)).toBe(true);
  });

  it('delivers a scoped plugin only to its workgroups', () => {
    expect(pluginAllowedForWorkgroup('client-plugin', 'client-wg', scopes)).toBe(true);
    expect(pluginAllowedForWorkgroup('client-plugin', 'other-wg', scopes)).toBe(false);
  });

  it('withholds a scoped plugin when the workgroup is unknown', () => {
    expect(pluginAllowedForWorkgroup('client-plugin', undefined, scopes)).toBe(false);
    expect(pluginAllowedForWorkgroup('client-plugin', null, scopes)).toBe(false);
  });

  it('delivers a plugin scoped to an empty list nowhere', () => {
    expect(pluginAllowedForWorkgroup('retired', 'client-wg', scopes)).toBe(false);
  });
});

describe('warnUnmatchedPluginScopes', () => {
  it('warns once for a scoped name that matches no plugin directory, and never for one that does', () => {
    warn.mockClear();
    const scopes = parsePluginScopes(
      JSON.stringify({ version: 1, plugins: { 'typo-plugin': ['client-wg'], 'real-plugin': ['client-wg'] } }),
    );
    warnUnmatchedPluginScopes(scopes, ['real-plugin', 'shared-plugin']);
    warnUnmatchedPluginScopes(scopes, ['real-plugin', 'shared-plugin']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][1]).toMatchObject({ plugin: 'typo-plugin' });
  });
});

describe('skills and packs in the policy', () => {
  const root = path.dirname(DATA_DIR);
  const pluginsRoot = path.join(root, 'plugins');
  const skillsRoot = path.join(root, 'skills');
  const packed = (packs: Record<string, string>) =>
    packedPlugins(parsePluginPolicy(JSON.stringify({ version: 1, plugins: {}, packs })), { pluginsRoot, skillsRoot });

  beforeEach(() => {
    warn.mockClear();
    fs.rmSync(root, { recursive: true, force: true });
    fs.mkdirSync(path.join(pluginsRoot, 'vendor-kit', 'skills', 'one'), { recursive: true });
    fs.mkdirSync(path.join(skillsRoot, 'kit'), { recursive: true });
    fs.writeFileSync(
      path.join(skillsRoot, 'kit', 'SKILL.md'),
      '---\nname: kit\ndescription: d\nmetadata:\n  requires-plugin: vendor-kit\n---\n',
    );
  });

  it('reads both optional keys, and a file without them scopes no skill and packs no plugin', () => {
    writePolicy({ version: 1, plugins: {}, skills: { gate: ['client-wg'] }, packs: { 'vendor-kit': 'kit' } });
    const policy = loadPluginPolicy();
    expect([...(policy.skills.get('gate') ?? [])]).toEqual(['client-wg']);
    expect([...policy.packs]).toEqual([['vendor-kit', 'kit']]);

    writePolicy({ version: 1, plugins: {} });
    expect(loadPluginPolicy()).toMatchObject({ skills: new Map(), packs: new Map() });
  });

  it.each([
    ['a skill list that is not an array', { skills: { gate: 'client-wg' } }],
    ['a pack that names no skill', { packs: { 'vendor-kit': '' } }],
    ['a pack whose skill is a path', { packs: { 'vendor-kit': '../kit' } }],
    ['packs that is not an object', { packs: ['vendor-kit'] }],
    ['a null skills key, which must not read as "nothing scoped"', { skills: null }],
    ['a scope on the skill that stands for a pack', { packs: { 'vendor-kit': 'kit' }, skills: { kit: ['client-wg'] } }],
    ['bootstrap as a pack, which would withhold the guards', { packs: { bootstrap: 'kit' } }],
  ])('throws on %s', (_label, extra) => {
    expect(() => parsePluginPolicy(JSON.stringify({ version: 1, plugins: {}, ...extra }))).toThrow(
      'Invalid plugin scope policy',
    );
  });

  it('packs a plugin whose entry skill exists', () => {
    expect(packed({ 'vendor-kit': 'kit' })).toEqual(['vendor-kit']);
    expect(warn).not.toHaveBeenCalled();
  });

  it('keeps a plugin registered when only a person can start its entry skill', () => {
    const typed = 'metadata:\n  requires-plugin: vendor-kit\ndisable-model-invocation: true\n';
    fs.writeFileSync(path.join(skillsRoot, 'kit', 'SKILL.md'), `---\nname: kit\ndescription: d\n${typed}---\n`);
    expect(packed({ 'vendor-kit': 'kit' })).toEqual([]);
  });

  it.each(['gone', 'other'])('keeps a plugin registered, and says so, when "%s" does not stand for it', (skill) => {
    fs.mkdirSync(path.join(skillsRoot, 'other'));
    fs.writeFileSync(path.join(skillsRoot, 'other', 'SKILL.md'), '---\nname: other\ndescription: d\n---\n');
    expect(packed({ 'vendor-kit': skill })).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ plugin: 'vendor-kit' }));
  });

  it.each([
    ['a hooks folder', 'hooks/hooks.json', '{}'],
    ['hooks in its manifest', '.claude-plugin/plugin.json', '{"name":"k","hooks":"./h.json"}'],
    ['hooks in its Codex manifest', '.codex-plugin/plugin.json', '{"name":"k","hooks":"./h.json"}'],
    ['a tool server', '.mcp.json', '{}'],
    ["a sub-plugin's standing directive", 'plugins/sub/always-on.md', 'rule'],
    ['an operator override of a directive', '.nanoclaw-always-on.md', 'rule'],
    ['tool guards', 'nanoclaw-plugin.json', '{}'],
    ['a sub-plugin with hooks', 'plugins/sub/hooks/hooks.json', '{}'],
    ['a Codex-only sub-plugin with hooks', 'sub/.codex-plugin/plugin.json', '{"name":"s","hooks":{}}'],
    ['declared subagents', '.claude-plugin/plugin.json', '{"name":"k","agents":"./a"}'],
    ['subagents as deep as they are mirrored', 'a/b/c/agents/helper.md', '---\nname: helper\n---\n'],
    ['a plugin its marketplace publishes from far down', 'a/b/c/d/e/f/hooks/hooks.json', '{}'],
    ['a plugin its marketplace publishes from a hidden folder', '.agents/kit/hooks/hooks.json', '{}'],
    ['anything, when a manifest does not parse', '.claude-plugin/plugin.json', '{'],
  ])('keeps a plugin registered when packing it would drop %s', (_label, file, body) => {
    const target = path.join(pluginsRoot, 'vendor-kit', file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body);
    expect(packed({ 'vendor-kit': 'kit' })).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ plugin: 'vendor-kit' }));
  });

  it('finds subagents in a folder that a hidden link reaches first', () => {
    const plugin = path.join(pluginsRoot, 'vendor-kit');
    fs.mkdirSync(path.join(plugin, 'agents'));
    fs.writeFileSync(path.join(plugin, 'agents', 'helper.md'), '---\nname: helper\n---\n');
    fs.symlinkSync('agents', path.join(plugin, '.agents'));
    expect(packed({ 'vendor-kit': 'kit' })).toEqual([]);
  });

  const entrySkill = (metadata: string) =>
    fs.writeFileSync(
      path.join(skillsRoot, 'kit', 'SKILL.md'),
      `---\nname: kit\ndescription: d\nmetadata:\n  ${metadata}\n---\n`,
    );

  it('packs several plugins behind one skill that works without them', () => {
    fs.mkdirSync(path.join(pluginsRoot, 'voice-of-ana'));
    entrySkill('fronts-plugins: vendor-kit voice-of-*');
    expect(packed({ 'vendor-kit': 'kit', 'voice-of-ana': 'kit' })).toEqual(['vendor-kit', 'voice-of-ana']);
  });

  it.each(['fronts-plugins: "*"', 'fronts-plugins: vendor', 'fronts-plugins: kit-*'])(
    'keeps a plugin registered when its entry skill has only %s',
    (metadata) => {
      entrySkill(metadata);
      expect(packed({ 'vendor-kit': 'kit' })).toEqual([]);
    },
  );

  const DIRECTIVE_HOOK = 'cat "${CLAUDE_PLUGIN_ROOT}/always-on.md"';
  const directivePlugin = (command: string, event = 'SessionStart', type = 'command') => {
    const plugin = path.join(pluginsRoot, 'vendor-kit');
    fs.mkdirSync(path.join(plugin, '.claude-plugin'), { recursive: true });
    fs.mkdirSync(path.join(plugin, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(plugin, 'always-on.md'), 'rule');
    fs.writeFileSync(path.join(plugin, '.claude-plugin/plugin.json'), '{"name":"k","hooks":"./hooks/k.json"}');
    fs.writeFileSync(
      path.join(plugin, 'hooks/k.json'),
      JSON.stringify({ hooks: { [event]: [{ matcher: 'startup', hooks: [{ type, command }] }] } }),
    );
  };

  it('packs a plugin whose only hook prints its standing directive, which the composer delivers', () => {
    directivePlugin(DIRECTIVE_HOOK);
    expect(packed({ 'vendor-kit': 'kit' })).toEqual(['vendor-kit']);
  });

  it('packs it with the hook in the default file too', () => {
    directivePlugin(DIRECTIVE_HOOK);
    const hooks = path.join(pluginsRoot, 'vendor-kit', 'hooks');
    fs.renameSync(path.join(hooks, 'k.json'), path.join(hooks, 'hooks.json'));
    fs.writeFileSync(path.join(pluginsRoot, 'vendor-kit', '.claude-plugin/plugin.json'), '{"name":"k"}');
    expect(packed({ 'vendor-kit': 'kit' })).toEqual(['vendor-kit']);
  });

  it.each([
    ['does more than print it', `${DIRECTIVE_HOOK} && ./more.sh`, 'SessionStart', 'command'],
    ['runs at another event', DIRECTIVE_HOOK, 'PreToolUse', 'command'],
    ['is no command', DIRECTIVE_HOOK, 'SessionStart', 'prompt'],
  ])('keeps a plugin registered when its directive hook %s', (_label, command, event, type) => {
    directivePlugin(command, event, type);
    expect(packed({ 'vendor-kit': 'kit' })).toEqual([]);
  });

  it('keeps a plugin registered when its directive hook has no directive to print', () => {
    directivePlugin(DIRECTIVE_HOOK);
    fs.rmSync(path.join(pluginsRoot, 'vendor-kit', 'always-on.md'));
    expect(packed({ 'vendor-kit': 'kit' })).toEqual([]);
  });

  it('keeps a plugin registered when the composer would refuse its directive', () => {
    directivePlugin(DIRECTIVE_HOOK);
    const outside = path.join(root, 'elsewhere.md');
    fs.writeFileSync(outside, 'rule');
    fs.rmSync(path.join(pluginsRoot, 'vendor-kit', 'always-on.md'));
    fs.symlinkSync(outside, path.join(pluginsRoot, 'vendor-kit', 'always-on.md'));
    expect(packed({ 'vendor-kit': 'kit' })).toEqual([]);
  });
});
