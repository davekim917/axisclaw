import fs from 'fs';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { ROOT, DATA_DIR } = vi.hoisted(() => {
  const root = uniqueTmpRoot('skill-selection-test');
  return { ROOT: root, DATA_DIR: `${root}/data` };
});

vi.mock('./config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./config.js')>()),
  DATA_DIR,
}));

import { selectedSkillNames } from './skill-selection.js';

const roots = { skillsRoot: path.join(ROOT, 'skills'), pluginsRoot: path.join(ROOT, 'plugins') };

function skill(name: string, extra = ''): void {
  fs.mkdirSync(path.join(roots.skillsRoot, name), { recursive: true });
  fs.writeFileSync(path.join(roots.skillsRoot, name, 'SKILL.md'), `---\nname: ${name}\ndescription: d\n${extra}---\n`);
}

function policy(body: Record<string, unknown>): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(path.join(DATA_DIR, 'plugin-scopes.json'), JSON.stringify({ version: 1, plugins: {}, ...body }));
}

const names = (skills: 'all' | string[], workgroupId: string, excludePlugins: string[] = []) =>
  selectedSkillNames({ skills }, { workgroupId, excludePlugins }, roots);

beforeEach(() => {
  skill('gate');
  skill('kit', 'metadata:\n  requires-plugin: vendor-kit\n');
  skill('web');
  fs.mkdirSync(path.join(roots.pluginsRoot, 'vendor-kit'), { recursive: true });
});

afterEach(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});

describe('selectedSkillNames', () => {
  it('selects every shared skill for "all" when no policy narrows it', () => {
    expect(names('all', 'client-wg')).toEqual(['gate', 'kit', 'web']);
  });

  it('gives a scoped skill only to its workgroups, named or not', () => {
    policy({ skills: { gate: ['client-wg'] } });
    expect(names('all', 'client-wg')).toContain('gate');
    expect(names('all', 'other-wg')).not.toContain('gate');
    expect(names(['gate', 'web'], 'other-wg')).toEqual(['web']);
  });

  it('adds the entry skill of a delivered pack to an explicit list', () => {
    policy({ packs: { 'vendor-kit': 'kit' } });
    expect(names(['web'], 'client-wg')).toEqual(['web', 'kit']);
    expect(names(['web'], 'client-wg', ['vendor-kit'])).toEqual(['web']);
  });

  it('withholds the entry skill of a plugin the group does not get', () => {
    expect(names('all', 'client-wg', ['vendor-kit'])).toEqual(['gate', 'web']);
    policy({ plugins: { 'vendor-kit': ['client-wg'] } });
    expect(names('all', 'other-wg')).toEqual(['gate', 'web']);
    expect(names('all', 'client-wg')).toContain('kit');
    fs.rmSync(path.join(roots.pluginsRoot, 'vendor-kit'), { recursive: true });
    expect(names('all', 'client-wg')).toEqual(['gate', 'web']);
  });
});
