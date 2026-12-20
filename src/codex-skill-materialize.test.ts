import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { refreshMaterializedCodexSkills } from './codex-skill-materialize.js';

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-skill-materialize-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('refreshMaterializedCodexSkills', () => {
  it('names each child it could not materialize, and still materializes the rest', () => {
    const plugin = path.join(root, 'sample-plugin');
    const skill = path.join(plugin, 'skills', 'review');
    fs.mkdirSync(skill, { recursive: true });
    fs.mkdirSync(path.join(plugin, 'shared'));
    fs.writeFileSync(path.join(plugin, 'shared', 'SKILL.md'), 'body\n');
    fs.symlinkSync('../../shared/SKILL.md', path.join(skill, 'SKILL.md'));
    fs.writeFileSync(path.join(skill, 'notes.md'), 'notes\n');
    fs.symlinkSync('../../shared/gone.md', path.join(skill, 'dangling.md'));
    fs.mkdirSync(path.join(plugin, '.nanoclaw', 'codex-skills'), { recursive: true });

    const result = refreshMaterializedCodexSkills(root);

    const out = path.join(plugin, '.nanoclaw', 'codex-skills', 'review');
    expect(result.refreshed).toEqual(['sample-plugin']);
    expect(result.failures).toEqual([expect.stringMatching(new RegExp('^' + out + '/dangling\\.md: ENOENT'))]);
    expect(fs.readFileSync(path.join(out, 'SKILL.md'), 'utf-8')).toBe('body\n');
    expect(fs.realpathSync(path.join(out, 'notes.md'))).toBe(fs.realpathSync(path.join(skill, 'notes.md')));
  });

  it('names a skill whose SKILL.md symlink is broken, and still materializes the rest beside a plain file', () => {
    const plugin = path.join(root, 'sample-plugin');
    const skills = path.join(plugin, 'skills');
    fs.mkdirSync(path.join(skills, 'good'), { recursive: true });
    fs.mkdirSync(path.join(skills, 'broken'), { recursive: true });
    fs.writeFileSync(path.join(skills, 'README.md'), 'index\n');
    fs.writeFileSync(path.join(plugin, 'SKILL.md'), 'body\n');
    fs.symlinkSync('../../SKILL.md', path.join(skills, 'good', 'SKILL.md'));
    fs.symlinkSync('../../gone.md', path.join(skills, 'broken', 'SKILL.md'));
    fs.mkdirSync(path.join(plugin, '.nanoclaw', 'codex-skills'), { recursive: true });

    expect(refreshMaterializedCodexSkills(root).failures).toEqual([
      path.join(skills, 'broken', 'SKILL.md') + ': broken symlink, its materialized copy is left stale',
    ]);
    expect(fs.readFileSync(path.join(plugin, '.nanoclaw', 'codex-skills', 'good', 'SKILL.md'), 'utf-8')).toBe('body\n');
  });
});
