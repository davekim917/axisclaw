import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { discoverPortableSkills, isModelInvocationDisabled } from './plugin-skill-discovery.js';

const CLAUDE_DELIVERY = { nativePluginLoading: false, mirrorIsSoleDelivery: false };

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

describe('runner skill frontmatter', () => {
  it('takes a quoted name from the parsed frontmatter', () => {
    writeSkillMd(path.join(tmpDir, 'tutor', 'skills', 'tutor-dir'), '---\nname: "socratic-tutor"\ndescription: "Teach by questions"\n---\nbody\n');
    const names = discoverPortableSkills(tmpDir, { runtime: 'claude', delivery: CLAUDE_DELIVERY }).map((s) => s.name);
    expect(names).toContain('socratic-tutor');
    expect(names).not.toContain('"socratic-tutor"');
  });

  it('takes only a parsed boolean true for invoke-only: continuation lines, plain multi-line strings, malformed YAML, no fence', () => {
    const dir = tmpDir;
    writeSkillMd(path.join(dir, 'continued'), '---\nname: continued\ndisable-model-invocation:\n  true\n---\nbody\n');
    writeSkillMd(path.join(dir, 'true-later'), '---\nname: true-later\ndisable-model-invocation: true\n  later\n---\nbody\n');
    writeSkillMd(path.join(dir, 'bad-flow'), '---\nname: bad-flow\ndescription: [\ndisable-model-invocation: true\n---\nbody\n');
    writeSkillMd(path.join(dir, 'quoted'), '---\nname: quoted\ndisable-model-invocation: "true"\n---\nbody\n');
    writeSkillMd(path.join(dir, 'dup-last-true'), '---\nname: dup-last-true\ndisable-model-invocation: false\ndisable-model-invocation: true\n---\nbody\n');
    writeSkillMd(path.join(dir, 'dup-last-false'), '---\nname: dup-last-false\ndisable-model-invocation: true\ndisable-model-invocation: false\n---\nbody\n');
    writeSkillMd(path.join(dir, 'merged'), '---\nname: merged\nbase: &b\n  disable-model-invocation: true\n<<: *b\n---\nbody\n');
    writeSkillMd(path.join(dir, 'no-fence'), '---\nname: no-fence\ndisable-model-invocation: true\nno closing fence\n');
    const invokeOnly = fs.readdirSync(dir).filter((name) => isModelInvocationDisabled(path.join(dir, name)));
    expect(invokeOnly.sort()).toEqual(['continued', 'dup-last-true', 'merged']);
  });
});
