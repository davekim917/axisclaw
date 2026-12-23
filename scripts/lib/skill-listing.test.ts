import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { parsePluginPolicy } from '../../src/plugin-scopes.js';
import {
  CODEX_SKILL_LIST_CHAR_CAP,
  listedGroups,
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
  const timestamp = new Date().toISOString();
  const row = { type: 'attachment', timestamp, attachment, rendered: [{ content }], ...change };
  fs.writeFileSync(path.join(dir, `${file}.jsonl`), `{"type":"user"}\n${JSON.stringify(row)}\n`);
}

const CODEX_LIST = ['- web: Browse the web. (file: r0/web/SKILL.md)', '- kit:one: (file: r1/one/SKILL.md)'];

function recordCodex(file: string, entries: readonly string[], home = 'codex', timestamp = new Date().toISOString()) {
  const dir = path.join(root, 'v2-sessions', 'ag-1', 'sess-1', home, 'sessions', '2026', '01', '02');
  fs.mkdirSync(dir, { recursive: true });
  const text = [
    '<skills_instructions>',
    '## Skills',
    '### Available skills',
    ...entries,
    '</skills_instructions>',
  ].join('\n');
  const payload = { type: 'message', role: 'developer', content: [{ type: 'input_text', text }] };
  const row = { timestamp, type: 'response_item', payload };
  fs.writeFileSync(path.join(dir, `${file}.jsonl`), `{"type":"session_meta"}\n${JSON.stringify(row)}\n`);
}

const group = (provider = 'claude', hostStartedMs = 0) => ({ id: 'ag-1', provider, hostStartedMs });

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
    const listing = newestSkillListing(root, group())!;
    expect(listing.chars).toBe(LIST.length);
    expect(lostTexts(listing)).toEqual(['kit:one']);

    fs.rmSync(path.join(root, 'v2-sessions'), { recursive: true });
    record('sess-1', 'b', '- web: Browse.');
    expect(lostTexts(newestSkillListing(root, group())!)).toEqual([]);
  });

  it.each([
    ['its entries are written another way', { rendered: [{ content: '* web — Browse.' }] }],
    ['only some entries are written as expected', { rendered: [{ content: '- web: Browse.' }] }],
    ['it carries no rendered text', { rendered: undefined }],
    ['no session records one', { attachment: { type: 'skills' } }],
    ['a block of it is null', { rendered: [{ content: [null] }] }],
  ])('throws when %s, so an unread list never passes for a clean one', (_label, change) => {
    record('sess-1', 'a', LIST, false, change);
    expect(() => newestSkillListing(root, group())).toThrow(UnknownListingFormat);
  });

  it('is null for a group with no session since the given time', () => {
    record('sess-1', 'a', LIST);
    expect(newestSkillListing(root, group(), Date.now() + 60_000)).toBeNull();
    expect(newestSkillListing(root, { ...group(), id: 'ag-2' })).toBeNull();
  });

  it('is null when the only list is from before the host last started', () => {
    record('sess-1', 'a', LIST);
    expect(newestSkillListing(root, group('claude', Date.now() + 60_000))).toBeNull();
  });

  it('is null when the list has no readable date, or the host no recorded start', () => {
    record('sess-1', 'a', LIST, false, { timestamp: 'unknown' });
    expect(newestSkillListing(root, group())).toBeNull();

    record('sess-1', 'a', LIST);
    const db = new Database(path.join(root, 'v2.db'));
    db.exec(`CREATE TABLE workgroups (id TEXT, exclude_plugins TEXT);
      CREATE TABLE agent_groups (id TEXT, folder TEXT, workgroup_id TEXT);
      CREATE TABLE host_instances (started_at TEXT);
      INSERT INTO agent_groups VALUES ('ag-1', 'no-such-folder', NULL);`);
    expect(newestSkillListing(root, listedGroups(root)[0]!)).toBeNull();
    db.prepare('INSERT INTO host_instances VALUES (?)').run(new Date(Date.now() - 60_000).toISOString());
    db.close();
    expect(newestSkillListing(root, listedGroups(root)[0]!)?.chars).toBe(LIST.length);
  });

  it('reads the list of the group’s own provider, against that provider’s cap', () => {
    record('sess-1', 'a', LIST);
    expect(newestSkillListing(root, group('codex'))).toBeNull();

    recordCodex('b', CODEX_LIST, 'codex-fallbacks/1');
    const listing = newestSkillListing(root, group('codex'))!;
    expect(listing.cap).toBe(CODEX_SKILL_LIST_CHAR_CAP);
    expect(listing.chars).toBe(`${CODEX_LIST.join('\n')}\n`.length);
    expect(lostTexts(listing)).toEqual(['kit:one']);

    expect(newestSkillListing(root, group())).toMatchObject({ chars: LIST.length, cap: SKILL_LIST_CHAR_CAP });
    expect(newestSkillListing(root, group('agy'))).toBeNull();
  });

  it('goes by when a list was recorded, not by the age of a copied file', () => {
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
    const host = group('codex', Date.now() - 60_000);
    recordCodex('a', CODEX_LIST, 'codex-fallbacks/1', ago(120_000));
    expect(newestSkillListing(root, host)).toBeNull();

    const newest = ago(10_000);
    recordCodex('b', CODEX_LIST, 'codex', newest);
    // Each written after the newest list, as a copy is; more of them than any small sample would read past.
    for (let i = 0; i < 10; i += 1) recordCodex(`copy-${i}`, CODEX_LIST, 'codex-fallbacks/1', ago(20_000 + i));
    expect(newestSkillListing(root, host)?.at).toBe(newest);
  });

  it('throws on a Codex list with an entry written another way', () => {
    recordCodex('a', [...CODEX_LIST, '- two [r1]: Second.']);
    expect(() => newestSkillListing(root, group('codex'))).toThrow(UnknownListingFormat);
  });
});

const CLAUDE = { provider: 'claude', hostStartedMs: 0 };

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
    const listing = (chars: number, text: string, cap = SKILL_LIST_CHAR_CAP): SkillListing => ({
      at: '',
      chars,
      cap,
      skills: parseSkillListing(text),
    });
    const group = (folder: string, l: SkillListing | null, excludePlugins: string[] = [], workgroupId = 'a') => ({
      id: folder,
      folder,
      workgroupId,
      excludePlugins,
      provider: 'claude',
      hostStartedMs: 0,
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
      group('other-cap', listing(SKILL_LIST_CHAR_CAP - 5, '- web: W.', 64_000)),
      group('silent', null),
    ]);
    expect(lines).toEqual([
      `room: at least ${1_000 + added} of 30000 characters`,
      `has-it: at least ${1_000 + added - '- kit:one\n'.length} of 30000 characters`,
      `WARNING full: at least ${SKILL_LIST_CHAR_CAP - 5 + added} of 30000 characters`,
      `WARNING losing: at least ${1_000 + added} of 30000 characters, and 1 other skills already lost their text`,
      `other-cap: at least ${SKILL_LIST_CHAR_CAP - 5 + added} of 64000 characters`,
      'not measured, no list of their own provider since the host last started: silent (claude)',
    ]);
  });

  it('leaves out a sub-plugin the group opts out of', () => {
    const one = { source: 'kit/plugins/one', entries: parseSkillListing('- one:a: A.') };
    const two = { source: 'kit/plugins/two', entries: parseSkillListing('- two:b: Bee.') };
    const listing = { at: '', chars: 100, cap: SKILL_LIST_CHAR_CAP, skills: parseSkillListing('- web: W.') };
    const g = { id: 'g', folder: 'g', workgroupId: 'a', excludePlugins: ['kit/plugins/two'], ...CLAUDE, listing };
    const policy = parsePluginPolicy('{"version":1,"plugins":{}}');
    expect(pluginListImpact('kit', [one, two], policy, [g])).toEqual(['g: at least 112 of 30000 characters']);
  });

  it('counts a pack’s one entry in place of the entries the last session still listed', () => {
    const vendor = parseSkillListing('- kit:one\n- kit:two: Second.');
    const skills = [...vendor, ...parseSkillListing('- web: W.')];
    const listing = { at: '', chars: 100, cap: SKILL_LIST_CHAR_CAP, skills };
    const g = { id: 'g', folder: 'g', workgroupId: 'a', excludePlugins: [], ...CLAUDE, listing };
    const policy = parsePluginPolicy('{"version":1,"plugins":{}}');
    const pack = [{ source: 'kit', entries: parseSkillListing('- kit: K.') }];
    const total = 100 - '- kit:one\n- kit:two: Second.\n'.length + '- kit: K.\n'.length;
    expect(pluginListImpact('kit', pack, policy, [g], vendor)).toEqual([`g: at least ${total} of 30000 characters`]);
  });
});
