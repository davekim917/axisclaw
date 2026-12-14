import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { discoverPortableSkills } from './plugin-skill-discovery.js';

const OPENCODE_DELIVERY = { nativePluginLoading: false, mirrorIsSoleDelivery: true, ignoresModelInvocationFlag: true };
const CLAUDE_DELIVERY = { nativePluginLoading: false, mirrorIsSoleDelivery: false, ignoresModelInvocationFlag: false };

let tmpDir: string;
beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-plugin-disc-'));
});
afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function writeSkillMd(dir: string, text: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), text);
}

describe('runner discoverPortableSkills: invoke-only skills and OpenCode', () => {
  it('hides disable-model-invocation: true from opencode in nested and top-level layouts, keeps it for claude', () => {
    writeSkillMd(path.join(tmpDir, 'bootstrap', 'plugins', 'reframe', 'skills', 'sharpen'), '---\nname: sharpen\ndisable-model-invocation: true\n---\nbody\n');
    writeSkillMd(path.join(tmpDir, 'reframe', 'skills', 'reframe'), '---\nname: reframe\ndisable-model-invocation: true # manual only\n---\nbody\n');
    writeSkillMd(path.join(tmpDir, 'reframe', 'skills', 'plain'), '---\nname: plain\n---\nbody\n');
    const opencode = discoverPortableSkills(tmpDir, { runtime: 'opencode', delivery: OPENCODE_DELIVERY }).map((s) => s.name);
    expect(opencode).not.toContain('sharpen');
    expect(opencode).not.toContain('reframe');
    expect(opencode).toContain('plain');
    const claude = discoverPortableSkills(tmpDir, { runtime: 'claude', delivery: CLAUDE_DELIVERY }).map((s) => s.name);
    expect(claude).toEqual(expect.arrayContaining(['sharpen', 'reframe', 'plain']));
  });

  it('takes a quoted name from the parsed frontmatter', () => {
    writeSkillMd(path.join(tmpDir, 'tutor', 'skills', 'tutor-dir'), '---\nname: "socratic-tutor"\ndescription: "Teach by questions"\n---\nbody\n');
    const names = discoverPortableSkills(tmpDir, { runtime: 'claude', delivery: CLAUDE_DELIVERY }).map((s) => s.name);
    expect(names).toContain('socratic-tutor');
    expect(names).not.toContain('"socratic-tutor"');
  });

  it('hides only a parsed boolean true: continuation lines, plain multi-line strings, malformed YAML, no fence', () => {
    const dir = path.join(tmpDir, 'plug', 'skills');
    writeSkillMd(path.join(dir, 'continued'), '---\nname: continued\ndisable-model-invocation:\n  true\n---\nbody\n');
    writeSkillMd(path.join(dir, 'true-later'), '---\nname: true-later\ndisable-model-invocation: true\n  later\n---\nbody\n');
    writeSkillMd(path.join(dir, 'bad-flow'), '---\nname: bad-flow\ndescription: [\ndisable-model-invocation: true\n---\nbody\n');
    writeSkillMd(path.join(dir, 'quoted'), '---\nname: quoted\ndisable-model-invocation: "true"\n---\nbody\n');
    writeSkillMd(path.join(dir, 'dup-last-true'), '---\nname: dup-last-true\ndisable-model-invocation: false\ndisable-model-invocation: true\n---\nbody\n');
    writeSkillMd(path.join(dir, 'dup-last-false'), '---\nname: dup-last-false\ndisable-model-invocation: true\ndisable-model-invocation: false\n---\nbody\n');
    writeSkillMd(path.join(dir, 'merged'), '---\nname: merged\nbase: &b\n  disable-model-invocation: true\n<<: *b\n---\nbody\n');
    writeSkillMd(path.join(dir, 'no-fence'), '---\nname: no-fence\ndisable-model-invocation: true\nno closing fence\n');
    let names: string[] = [];
    expect(() => {
      names = discoverPortableSkills(tmpDir, { runtime: 'opencode', delivery: OPENCODE_DELIVERY }).map((s) => s.name);
    }).not.toThrow();
    expect(names).not.toContain('continued');
    expect(names).not.toContain('dup-last-true');
    expect(names).not.toContain('merged');
    expect(names).toEqual(expect.arrayContaining(['true-later', 'bad-flow', 'quoted', 'no-fence', 'dup-last-false']));
  });
});
