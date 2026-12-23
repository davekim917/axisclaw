import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { discoverPortableSkills } from './plugin-skill-discovery.js';
import { syncSkillSymlinks } from './plugin-skill-mirror.js';

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-mirror-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('syncSkillSymlinks (mirror-dir mode)', () => {
  function makeSourceSkill(dir: string, children: Record<string, 'file' | 'dir'> = { 'SKILL.md': 'file' }): string {
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, kind] of Object.entries(children)) {
      const p = path.join(dir, name);
      if (kind === 'file') fs.writeFileSync(p, `content-${name}`);
      else fs.mkdirSync(p, { recursive: true });
    }
    return dir;
  }

  it('materializes <dst>/<name>/ as a REAL DIR (Codex requires real dirs)', () => {
    const src = makeSourceSkill(path.join(tmpDir, 'src-a'));
    const dst = path.join(tmpDir, 'dst');
    const result = syncSkillSymlinks(dst, [{ name: 'a', skillDir: src, plugin: 'p', pluginRoot: src }]);
    expect(result.created).toEqual(['a']);
    const stat = fs.lstatSync(path.join(dst, 'a'));
    expect(stat.isSymbolicLink()).toBe(false);
    expect(stat.isDirectory()).toBe(true);
  });

  it('children of the skill dir are symlinks back to source (auto-update)', () => {
    const src = makeSourceSkill(path.join(tmpDir, 'src-imp'), {
      'SKILL.md': 'file',
      scripts: 'dir',
      reference: 'dir',
    });
    const dst = path.join(tmpDir, 'dst');
    syncSkillSymlinks(dst, [{ name: 'imp', skillDir: src, plugin: 'p', pluginRoot: src }]);
    const mirror = path.join(dst, 'imp');
    expect(fs.lstatSync(path.join(mirror, 'SKILL.md')).isFile()).toBe(true);
    expect(fs.lstatSync(path.join(mirror, 'SKILL.md')).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(mirror, 'SKILL.md'), 'utf-8')).toBe('content-SKILL.md');
    expect(fs.lstatSync(path.join(mirror, 'scripts')).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(path.join(mirror, 'scripts'))).toBe(path.join(src, 'scripts'));
  });

  it('idempotent: re-run with same input reports unchanged', () => {
    const src = makeSourceSkill(path.join(tmpDir, 'src-a'));
    const dst = path.join(tmpDir, 'dst');
    syncSkillSymlinks(dst, [{ name: 'a', skillDir: src, plugin: 'p', pluginRoot: src }]);
    const result = syncSkillSymlinks(dst, [{ name: 'a', skillDir: src, plugin: 'p', pluginRoot: src }]);
    expect(result.created).toEqual([]);
    expect(result.unchanged).toEqual(['a']);
  });

  it('removes managed mirror dirs when name leaves desired set', () => {
    const srcA = makeSourceSkill(path.join(tmpDir, 'src-a'));
    const srcB = makeSourceSkill(path.join(tmpDir, 'src-b'));
    const dst = path.join(tmpDir, 'dst');
    syncSkillSymlinks(dst, [
      { name: 'a', skillDir: srcA, plugin: 'p', pluginRoot: srcA },
      { name: 'b', skillDir: srcB, plugin: 'p', pluginRoot: srcB },
    ]);
    const result = syncSkillSymlinks(dst, [{ name: 'a', skillDir: srcA, plugin: 'p', pluginRoot: srcA }]);
    expect(result.removed).toEqual(['b']);
    expect(fs.existsSync(path.join(dst, 'b'))).toBe(false);
  });

  it('defers to native install (real files in mirror) — gitnexus setup case', () => {
    const src = makeSourceSkill(path.join(tmpDir, 'src'));
    const dst = path.join(tmpDir, 'dst');
    fs.mkdirSync(dst, { recursive: true });
    fs.mkdirSync(path.join(dst, 'collide'), { recursive: true });
    fs.writeFileSync(path.join(dst, 'collide', 'SKILL.md'), 'NATIVE_INSTALL');
    const result = syncSkillSymlinks(dst, [{ name: 'collide', skillDir: src, plugin: 'p', pluginRoot: src }]);
    expect(result.skipped).toEqual(['collide']);
    expect(fs.readFileSync(path.join(dst, 'collide', 'SKILL.md'), 'utf-8')).toBe('NATIVE_INSTALL');
  });

  it('preserves operator-placed dirs at the top level', () => {
    const dst = path.join(tmpDir, 'dst');
    fs.mkdirSync(path.join(dst, 'manual'), { recursive: true });
    fs.writeFileSync(path.join(dst, 'manual', 'real-file.txt'), '');
    const result = syncSkillSymlinks(dst, []);
    expect(result.removed).toEqual([]);
    expect(fs.existsSync(path.join(dst, 'manual', 'real-file.txt'))).toBe(true);
  });

  it('updates child symlinks when source adds a file between runs', () => {
    const src = makeSourceSkill(path.join(tmpDir, 'src'), { 'SKILL.md': 'file' });
    const dst = path.join(tmpDir, 'dst');
    syncSkillSymlinks(dst, [{ name: 'a', skillDir: src, plugin: 'p', pluginRoot: src }]);
    fs.writeFileSync(path.join(src, 'NEW.md'), '');
    syncSkillSymlinks(dst, [{ name: 'a', skillDir: src, plugin: 'p', pluginRoot: src }]);
    expect(fs.lstatSync(path.join(dst, 'a', 'NEW.md')).isSymbolicLink()).toBe(true);
  });

  it('removes stale child symlinks when source removes a file', () => {
    const src = makeSourceSkill(path.join(tmpDir, 'src'), { 'SKILL.md': 'file', 'OLD.md': 'file' });
    const dst = path.join(tmpDir, 'dst');
    syncSkillSymlinks(dst, [{ name: 'a', skillDir: src, plugin: 'p', pluginRoot: src }]);
    fs.unlinkSync(path.join(src, 'OLD.md'));
    syncSkillSymlinks(dst, [{ name: 'a', skillDir: src, plugin: 'p', pluginRoot: src }]);
    expect(fs.existsSync(path.join(dst, 'a', 'OLD.md'))).toBe(false);
  });

  it('migrates legacy top-level symlinks into mirror dirs', () => {
    const src = makeSourceSkill(path.join(tmpDir, 'src'));
    const dst = path.join(tmpDir, 'dst');
    fs.mkdirSync(dst, { recursive: true });
    fs.symlinkSync(src, path.join(dst, 'legacy'));
    syncSkillSymlinks(dst, [{ name: 'legacy', skillDir: src, plugin: 'p', pluginRoot: src }]);
    expect(fs.lstatSync(path.join(dst, 'legacy')).isSymbolicLink()).toBe(false);
    expect(fs.lstatSync(path.join(dst, 'legacy')).isDirectory()).toBe(true);
    expect(fs.lstatSync(path.join(dst, 'legacy', 'SKILL.md')).isFile()).toBe(true);
  });
});

/** A mirrored path is one a plugin chose: a link out of its repository must not reach agent-visible state. */
describe('syncSkillSymlinks containment', () => {
  let plugins: string;
  let secret: string;
  let mirror: string;

  const writeSkill = (dir: string, name: string): void => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name}\n---\n\nbody\n`);
  };

  /** Discover, then mirror, as `syncAgentSkillsMirror` does; every refusal of either step. */
  const sync = (): string[] => {
    const refused: string[] = [];
    const discovered = discoverPortableSkills(plugins, {
      runtime: 'opencode',
      delivery: { nativePluginLoading: false, mirrorIsSoleDelivery: true },
      onRefused: (name) => refused.push(name),
    });
    return [...refused, ...syncSkillSymlinks(mirror, discovered).refused];
  };

  beforeEach(() => {
    plugins = path.join(tmpDir, 'plugins');
    mirror = path.join(tmpDir, 'mirror');
    secret = path.join(tmpDir, 'outside.json');
    fs.writeFileSync(secret, 'OUTSIDE');
    writeSkill(path.join(plugins, 'good', 'skills', 'helper'), 'helper');
  });

  it('refuses a skill child linked outside its own plugin repository, and mirrors the rest of the skill', () => {
    const skillDir = path.join(plugins, 'evil', 'skills', 'leak');
    writeSkill(skillDir, 'leak');
    fs.symlinkSync(secret, path.join(skillDir, 'notes.md'));

    expect(sync()).toContain('leak/notes.md');
    expect(fs.existsSync(path.join(mirror, 'leak', 'notes.md'))).toBe(false);
    expect(fs.existsSync(path.join(mirror, 'leak', 'SKILL.md'))).toBe(true);
  });

  it('refuses a SKILL.md or a skill directory linked outside the repository', () => {
    const linkedFile = path.join(plugins, 'evil', 'skills', 'leak');
    fs.mkdirSync(linkedFile, { recursive: true });
    fs.symlinkSync(secret, path.join(linkedFile, 'SKILL.md'));
    const outside = path.join(tmpDir, 'outside-skill');
    writeSkill(outside, 'ghost');
    fs.symlinkSync(outside, path.join(plugins, 'evil', 'skills', 'ghost'));

    expect(sync()).toContain('ghost');
    expect(fs.readdirSync(mirror)).toEqual(['helper']);
  });

  it('refuses a child linked into a sibling plugin, one whose name extends this one included', () => {
    for (const sibling of ['other', 'good-evil']) {
      fs.mkdirSync(path.join(plugins, sibling), { recursive: true });
      fs.writeFileSync(path.join(plugins, sibling, 'private.md'), 'OTHER');
      fs.symlinkSync(
        path.join(plugins, sibling, 'private.md'),
        path.join(plugins, 'good', 'skills', 'helper', `${sibling}.md`),
      );
    }

    expect(sync().sort()).toEqual(['helper/good-evil.md', 'helper/other.md']);
    expect(fs.existsSync(path.join(mirror, 'helper', 'other.md'))).toBe(false);
    expect(fs.existsSync(path.join(mirror, 'helper', 'good-evil.md'))).toBe(false);
  });

  it('mirrors an in-repo link, also when the plugin repository is itself a linked checkout', () => {
    const checkout = path.join(tmpDir, 'dev-checkout');
    writeSkill(path.join(checkout, 'skills', 'dev-skill'), 'dev-skill');
    fs.writeFileSync(path.join(checkout, 'ref.md'), 'in-repo reference');
    fs.symlinkSync(path.join(checkout, 'ref.md'), path.join(checkout, 'skills', 'dev-skill', 'notes.md'));
    fs.symlinkSync(checkout, path.join(plugins, 'dev'));

    expect(sync()).toEqual([]);
    expect(fs.readFileSync(path.join(mirror, 'dev-skill', 'notes.md'), 'utf8')).toBe('in-repo reference');
  });

  it('prunes a child, and a whole skill, whose source became an escape since the last sync', () => {
    const child = path.join(plugins, 'good', 'skills', 'helper', 'notes.md');
    fs.writeFileSync(child, 'in-repo reference');
    const skillDir = path.join(plugins, 'evil', 'skills', 'leak');
    writeSkill(skillDir, 'leak');
    expect(sync()).toEqual([]);
    expect(fs.existsSync(path.join(mirror, 'helper', 'notes.md'))).toBe(true);
    expect(fs.existsSync(path.join(mirror, 'leak', 'SKILL.md'))).toBe(true);

    fs.unlinkSync(child);
    fs.symlinkSync(secret, child);
    fs.rmSync(skillDir, { recursive: true, force: true });
    const outside = path.join(tmpDir, 'outside-skill');
    writeSkill(outside, 'leak');
    fs.symlinkSync(outside, skillDir);

    expect(sync()).toEqual(expect.arrayContaining(['helper/notes.md', 'leak']));
    expect(fs.existsSync(path.join(mirror, 'helper', 'notes.md'))).toBe(false);
    expect(fs.existsSync(path.join(mirror, 'leak'))).toBe(false);
  });

  it("never mirrors a plugin's own file by the marker's name", () => {
    fs.writeFileSync(path.join(plugins, 'good', 'skills', 'helper', '.nanoclaw-managed'), 'forged');

    expect(sync()).toEqual([]);
    expect(fs.readFileSync(path.join(mirror, 'helper', '.nanoclaw-managed'), 'utf8')).not.toBe('forged');
  });
});
