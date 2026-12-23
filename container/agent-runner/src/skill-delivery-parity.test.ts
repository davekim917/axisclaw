import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { writeSkillStore } from './__test-fixtures__/skill-store.js';
import { planCodexPluginRegistration, syncAgentSkillsMirror, type AgentSkillsMirrorRoots } from './codex-companion-setup.js';
import { splitExcludedPlugins } from './plugin-exclusions.js';
import { isModelInvocationDisabled, readSkillMeta } from './plugin-skill-discovery.js';
import { discoverPlugins } from './providers/claude.js';
import { openCodeSkillPermission, openCodeSkillRoots } from './providers/opencode.js';

type Runtime = 'claude' | 'codex' | 'opencode' | 'opencode2';
const NONE = splitExcludedPlugins(undefined);

let root: string;
let store: string;
let expected: ReturnType<typeof writeSkillStore>;
const delivered = {} as Record<Runtime, Map<string, string>>;

/** Each skill directory a declared skill path holds, by frontmatter name: the path itself, or its children. */
function skillsIn(dirs: readonly string[]): Map<string, string> {
  const found = new Map<string, string>();
  for (const dir of dirs) {
    const candidates = fs.existsSync(path.join(dir, 'SKILL.md'))
      ? [dir]
      : fs.readdirSync(dir).map((entry) => path.join(dir, entry));
    for (const candidate of candidates) {
      const name = fs.existsSync(path.join(candidate, 'SKILL.md')) ? readSkillMeta(candidate)?.name : undefined;
      if (typeof name === 'string') found.set(name, candidate);
    }
  }
  return found;
}

function declaredSkillPaths(pluginDir: string, manifest: string, fallback: string[]): string[] {
  const { skills } = JSON.parse(fs.readFileSync(path.join(pluginDir, manifest), 'utf8')) as { skills?: string | string[] };
  return (skills === undefined ? fallback : [skills].flat()).map((rel) => path.resolve(pluginDir, rel));
}

function mirrorRoots(runtime: Runtime): AgentSkillsMirrorRoots {
  return {
    plugins: store,
    bundled: path.join(root, 'bundled'),
    target: path.join(root, runtime, '.agents', 'skills'),
  };
}

function mirrored(runtime: Runtime): Map<string, string> {
  syncAgentSkillsMirror(runtime, mirrorRoots(runtime));
  return skillsIn([mirrorRoots(runtime).target]);
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-parity-'));
  store = path.join(root, 'plugins');
  fs.mkdirSync(path.join(root, 'bundled'));
  expected = writeSkillStore(store);
  delivered.claude = skillsIn(
    discoverPlugins(store, NONE).plugins.flatMap((plugin) =>
      declaredSkillPaths(plugin.path, '.claude-plugin/plugin.json', ['./skills']),
    ),
  );
  const codexNative = planCodexPluginRegistration(store, NONE).flatMap((plan) =>
    plan.action === 'register' && plan.pluginDir ? declaredSkillPaths(plan.pluginDir, '.codex-plugin/plugin.json', []) : [],
  );
  delivered.codex = new Map([...skillsIn(codexNative), ...mirrored('codex')]);
  for (const runtime of ['opencode', 'opencode2'] as const) delivered[runtime] = mirrored(runtime);
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('skill delivery parity across runtimes', () => {
  it.each(['claude', 'opencode', 'opencode2'] as const)(
    '%s receives every skill in the plugin store, invoke-only ones included',
    (runtime) => {
      expect([...delivered[runtime].keys()].sort()).toEqual(expected.skills);
    },
  );

  it('codex receives every skill except those of a plugin it cannot register natively', () => {
    expect(expected.skills.filter((name) => !delivered.codex.has(name))).toEqual(expected.codexUnregistered);
  });

  it.each(['claude', 'opencode2'] as const)(
    '%s receives each invoke-only skill with its flag, and only those',
    (runtime) => {
      const flagged = [...delivered[runtime]].filter(([, dir]) => isModelInvocationDisabled(dir)).map(([name]) => name);
      expect(flagged.sort()).toEqual(expected.invokeOnly);
    },
  );

  it('a shared skill the group holds as a link is mirrored and outlives the link, and one it does not hold is not', () => {
    const shared = path.join(root, 'shared');
    const linked: AgentSkillsMirrorRoots = {
      plugins: path.join(root, 'no-plugins'),
      bundled: path.join(root, 'group-skills'),
      target: path.join(root, 'linked', '.agents', 'skills'),
    };
    for (const name of ['chart-notes', 'ledger-notes']) {
      fs.mkdirSync(path.join(shared, name), { recursive: true });
      fs.writeFileSync(path.join(shared, name, 'SKILL.md'), `---\nname: ${name}\ndescription: d\n---\n`);
      fs.writeFileSync(path.join(shared, name, 'run.sh'), 'echo ran');
    }
    fs.mkdirSync(linked.bundled);
    fs.symlinkSync(path.join(shared, 'chart-notes'), path.join(linked.bundled, 'chart-notes'));

    syncAgentSkillsMirror('codex', linked);

    expect([...skillsIn([linked.target]).keys()]).toEqual(['chart-notes']);
    fs.unlinkSync(path.join(linked.bundled, 'chart-notes'));
    expect(fs.readFileSync(path.join(linked.target, 'chart-notes', 'run.sh'), 'utf8')).toBe('echo ran');
  });

  it('opencode 1.x, which ignores the flag, denies exactly the invoke-only skills to its model', () => {
    expect(openCodeSkillPermission(openCodeSkillRoots({}, mirrorRoots('opencode')))).toEqual({
      '*': 'allow',
      ...Object.fromEntries(expected.invokeOnly.map((name) => [name, 'deny'])),
    });
  });
});
