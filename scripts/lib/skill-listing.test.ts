import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { parsePluginPolicy } from '../../src/plugin-scopes.js';
import {
  lostTexts,
  newestSkillListing,
  parseSkillListing,
  pluginListEntries,
  pluginListImpact,
  SKILL_LIST_CHAR_CAP,
  type SkillListing,
  UnknownListingFormat,
} from './skill-listing.js';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-listing-'));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const LIST = ['Skills:', '', '- welcome', '- web: Browse the web.', '- kit:one', '- kit:two (plugin): Second.'].join(
  '\n',
);

function record(session: string, file: string, text: string, asBlocks = false, change: object = {}): void {
  const dir = path.join(root, 'v2-sessions', 'ag-1', session, '.claude-projects', '-workspace-agent');
  fs.mkdirSync(dir, { recursive: true });
  const content = asBlocks ? [{ type: 'text', text }] : text;
  const attachment = { type: 'skill_listing', skillCount: parseSkillListing(text).length };
  const row = { type: 'attachment', timestamp: file, attachment, rendered: [{ content }], ...change };
  fs.writeFileSync(path.join(dir, `${file}.jsonl`), `{"type":"user"}\n${JSON.stringify(row)}\n`);
}

describe('parseSkillListing', () => {
  it('reads each entry with whether it still has its text', () => {
    expect(parseSkillListing(LIST).map((s) => [s.name, s.hasText])).toEqual([
      ['welcome', false],
      ['web', true],
      ['kit:one', false],
      ['kit:two', true],
    ]);
  });
});

describe('newestSkillListing', () => {
  it('reads both recorded shapes, and reports only texts we did not drop ourselves', () => {
    record('sess-1', 'a', LIST, true);
    const listing = newestSkillListing(root, 'ag-1', 0)!;
    expect(listing.chars).toBe(LIST.length);
    expect(lostTexts(listing)).toEqual(['kit:one']);

    fs.rmSync(path.join(root, 'v2-sessions'), { recursive: true });
    record('sess-1', 'b', '- web: Browse.');
    expect(lostTexts(newestSkillListing(root, 'ag-1', 0)!)).toEqual([]);
  });

  it.each([
    ['its entries are written another way', { rendered: [{ content: '* web — Browse.' }] }],
    ['only some entries are written as expected', { rendered: [{ content: '- web: Browse.' }] }],
    ['it carries no rendered text', { rendered: undefined }],
    ['no session records one', { attachment: { type: 'skills' } }],
  ])('throws when %s, so an unread list never passes for a clean one', (_label, change) => {
    record('sess-1', 'a', LIST, false, change);
    expect(() => newestSkillListing(root, 'ag-1', 0)).toThrow(UnknownListingFormat);
  });

  it('is null for a group with no session since the given time', () => {
    record('sess-1', 'a', LIST);
    expect(newestSkillListing(root, 'ag-1', Date.now() + 60_000)).toBeNull();
    expect(newestSkillListing(root, 'ag-2', 0)).toBeNull();
  });
});

describe('what a plugin adds', () => {
  beforeEach(() => {
    const write = (rel: string, body: string) => {
      fs.mkdirSync(path.dirname(path.join(root, 'kit', rel)), { recursive: true });
      fs.writeFileSync(path.join(root, 'kit', rel), body);
    };
    write('.claude-plugin/plugin.json', '{"name":"kit"}');
    write('skills/one/SKILL.md', '---\nname: one\ndescription: First.\nwhen_to_use: Always.\n---\n');
    write('skills/typed/SKILL.md', '---\nname: typed\ndescription: T.\ndisable-model-invocation: true\n---\n');
    write('commands/go.md', '---\ndescription: Go.\n---\n');
  });

  it('counts skills and commands, not the ones only a person can start', () => {
    expect(pluginListEntries(path.join(root, 'kit'))).toEqual([
      { name: 'kit:one', hasText: true, chars: '- kit:one: First. Always.'.length },
      { name: 'kit:go', hasText: true, chars: '- kit:go: Go.'.length },
    ]);
  });

  it('totals each group it reaches once, and warns over the cap or when texts are already lost', () => {
    const entries = pluginListEntries(path.join(root, 'kit'));
    const added = entries.reduce((n, e) => n + e.chars + 1, 0);
    const listing = (chars: number, text: string): SkillListing => ({ at: '', chars, skills: parseSkillListing(text) });
    const group = (folder: string, l: SkillListing | null, excludePlugins: string[] = [], workgroupId = 'a') => ({
      id: folder,
      folder,
      workgroupId,
      excludePlugins,
      listing: l,
    });
    const policy = parsePluginPolicy('{"version":1,"plugins":{"kit":["a"]}}');
    const lines = pluginListImpact('kit', [{ source: 'kit', entries }], policy, [
      group('room', listing(1_000, '- web: W.')),
      group('has-it', listing(1_000, '- kit:one\n- web: W.')),
      group('full', listing(SKILL_LIST_CHAR_CAP - 5, '- web: W.')),
      group('losing', listing(1_000, '- web')),
      group('opted-out', listing(1_000, '- web: W.'), ['kit']),
      group('elsewhere', listing(1_000, '- web: W.'), [], 'b'),
      group('silent', null),
    ]);
    expect(lines).toEqual([
      `room: at least ${1_000 + added} of 30000 characters`,
      `has-it: at least ${1_000 + added - '- kit:one\n'.length} of 30000 characters`,
      `WARNING full: at least ${SKILL_LIST_CHAR_CAP - 5 + added} of 30000 characters`,
      `WARNING losing: at least ${1_000 + added} of 30000 characters, and 1 other skills already lost their text`,
    ]);
  });

  it('leaves out a sub-plugin the group opts out of', () => {
    const one = { source: 'kit/plugins/one', entries: parseSkillListing('- one:a: A.') };
    const two = { source: 'kit/plugins/two', entries: parseSkillListing('- two:b: Bee.') };
    const listing = { at: '', chars: 100, skills: parseSkillListing('- web: W.') };
    const group = { id: 'g', folder: 'g', workgroupId: 'a', excludePlugins: ['kit/plugins/two'], listing };
    const policy = parsePluginPolicy('{"version":1,"plugins":{}}');
    expect(pluginListImpact('kit', [one, two], policy, [group])).toEqual(['g: at least 112 of 30000 characters']);
  });

  it('counts a pack’s one entry in place of the entries the last session still listed', () => {
    const vendor = parseSkillListing('- kit:one\n- kit:two: Second.');
    const listing = { at: '', chars: 100, skills: [...vendor, ...parseSkillListing('- web: W.')] };
    const group = { id: 'g', folder: 'g', workgroupId: 'a', excludePlugins: [], listing };
    const policy = parsePluginPolicy('{"version":1,"plugins":{}}');
    const pack = [{ source: 'kit', entries: parseSkillListing('- kit: K.') }];
    const total = 100 - '- kit:one\n- kit:two: Second.\n'.length + '- kit: K.\n'.length;
    expect(pluginListImpact('kit', pack, policy, [group], vendor)).toEqual([
      `g: at least ${total} of 30000 characters`,
    ]);
  });
});
