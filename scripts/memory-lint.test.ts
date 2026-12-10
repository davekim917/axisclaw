import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { parsePreferenceFrontmatter, PRE_TURN_BOUNDS } from '../src/modules/memory/pre-turn-context.js';
import { allowSubprocess, enforceHermeticity } from '../src/test-hermeticity.js';

allowSubprocess(['node', 'mkfifo']);
enforceHermeticity();

const SCRIPT = path.resolve('container/skills/memory-lint/memory-lint.mjs');

let root: string;

afterEach(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

function tree(files: Record<string, string>): string {
  root = uniqueTmpRoot('memory-lint');
  fs.mkdirSync(root, { recursive: true });
  for (const [relative, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    fs.writeFileSync(path.join(root, relative), content);
  }
  return root;
}

function run(...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync('node', [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH },
    timeout: 30_000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

interface Report {
  files: number;
  indexBytes: number | null;
  indexLimit: number;
  indexOverLimit: boolean;
  danglingLinks: Array<{ index: string; target: string }>;
  unreachable: string[];
  duplicates: string[][];
  inertPreferences: Array<{ file: string; reason: 'name' | 'no-ids' | 'ids-shared'; sharedWith: string[] }>;
  archived: Array<{ folder: string; files: number }>;
  findings: number;
}

function lint(dir: string): Report {
  const { status, stdout, stderr } = run(dir, '--json');
  expect(stderr).toBe('');
  const report = JSON.parse(stdout) as Report;
  expect(status).toBe(report.findings === 0 ? 0 : 1);
  return report;
}

const MAP = '# Map\n- [Vendors](vendors/index.md)\n';
const VENDORS = '# Vendors\n- [Acme Widgets](acme-widgets.md)\n';

describe('memory-lint.mjs', () => {
  it('reports nothing for a tree whose index reaches every file', () => {
    const report = lint(
      tree({ 'index.md': MAP, 'vendors/index.md': VENDORS, 'vendors/acme-widgets.md': 'Ships on Tuesdays.\n' }),
    );
    expect(report).toEqual({
      files: 3,
      indexBytes: MAP.length,
      indexLimit: 2_500,
      indexOverLimit: false,
      danglingLinks: [],
      unreachable: [],
      duplicates: [],
      inertPreferences: [],
      archived: [],
      findings: 0,
    });
  });

  it('measures the root index against the bound the host injects it under', () => {
    expect(lint(tree({ 'index.md': 'x' })).indexLimit).toBe(PRE_TURN_BOUNDS.markdownCoreChars);
  });

  it('flags a root index one byte over the bound and not one at it', () => {
    const at = lint(tree({ 'index.md': 'x'.repeat(2_500) }));
    expect([at.indexOverLimit, at.findings]).toEqual([false, 0]);
    // 'é' is two UTF-8 bytes: 1,251 characters, within the host's character cut, but 2,501 bytes, past the runner's.
    const over = lint(tree({ 'index.md': 'é'.repeat(1_250) + 'x' }));
    expect([over.indexBytes, over.indexOverLimit, over.findings]).toEqual([2_501, true, 1]);
  });

  it('flags an index link to a missing .md path or folder, wherever it sits in the raw text', () => {
    const report = lint(
      tree({
        'index.md':
          `${MAP}- [Gone](retired/plan.md)\n- [Folder](archive/)\n- [Web](https://example.com/x.md)\n` +
          '- [Here](./)\n- [Page](notes)\n```md\n- [Example](fenced-missing.md)\n```\n',
        'vendors/index.md': `${VENDORS}- [Old](old-vendor.md#terms)\n`,
        'vendors/acme-widgets.md': 'Ships on Tuesdays. See [nowhere](nowhere.md).\n',
      }),
    );
    expect(report.danglingLinks).toEqual([
      { index: 'index.md', target: 'retired/plan.md' },
      { index: 'index.md', target: 'archive' },
      { index: 'index.md', target: 'fenced-missing.md' },
      { index: 'vendors/index.md', target: 'vendors/old-vendor.md' },
    ]);
    expect(report.findings).toBe(4);
  });

  it("checks the links in the root map's continuation file like an index's", () => {
    const report = lint(
      tree({
        'index.md': '# Map\n- [More of this map](index-continued.md)\n',
        'index-continued.md': '- [Vendors](vendors/index.md)\n- [Gone](retired.md)\n',
        'vendors/index.md': '# Vendors\n',
      }),
    );
    expect(report.danglingLinks).toEqual([{ index: 'index-continued.md', target: 'retired.md' }]);
  });

  it.each([
    ['a directory', (at: string) => fs.mkdirSync(at)],
    ['a FIFO', (at: string) => expect(spawnSync('mkfifo', [at]).status).toBe(0)],
  ])('counts a link to a Markdown name held by %s as dangling', (_label, make) => {
    const dir = tree({ 'index.md': '# Map\n- [More of this map](index-continued.md)\n' });
    make(path.join(dir, 'index-continued.md'));
    expect(lint(dir).danglingLinks).toEqual([{ index: 'index.md', target: 'index-continued.md' }]);
  });

  it('reaches a file named anywhere in the raw text, and ignores a .md token that names nothing', () => {
    const report = lint(
      tree({
        'index.md':
          '# Map\n- [Vendors](vendors/)\n- Pricing rules live in `pricing/rules.md`, see also ghost.md.\n' +
          '```\nrunbooks/restart.md\n```\n> Quoted: [Q](quoted.md)\n',
        'vendors/index.md': VENDORS,
        'vendors/acme-widgets.md': 'Contact: [Jordan](../people/jordan-example.md)\n',
        'people/jordan-example.md': 'Prefers email.\n',
        'pricing/rules.md': 'Round up.\n',
        'pricing/draft.md': 'Unlinked draft.\n',
        'runbooks/restart.md': 'Named only inside a fence.\n',
        'quoted.md': 'Linked only inside a quote.\n',
        'orphans/index.md': '- [Note](note.md)\n',
        'orphans/note.md': 'Only its own index links it.\n',
        'preferences/jordan-example.md': '---\nids: [U0EXAMPLE1]\n---\nShort replies.\n',
        'preferences/archive/old.md': 'Not read by the preference lane.\n',
      }),
    );
    expect([report.danglingLinks, report.unreachable]).toEqual([
      [],
      ['orphans/index.md', 'orphans/note.md', 'preferences/archive/old.md', 'pricing/draft.md'],
    ]);
  });

  it('exempts files under an imports, imported, generated or node_modules folder at any depth, and counts them per folder', () => {
    const report = lint(
      tree({
        'index.md': MAP,
        'vendors/index.md': VENDORS,
        'vendors/acme-widgets.md': 'Ships on Tuesdays.\n',
        'imports/old-agent/notes.md': 'Preserved copy.\n',
        'imports/old-agent/system/index.md': '- [Gone](retired.md)\n',
        'imported/a.md': 'Preserved.\n',
        'generated/report.md': 'Built output.\n',
        'node_modules/pkg/README.md': 'Package readme.\n',
        'vendors/imports/x.md': 'Nested preserved.\n',
        'vendors/imported/y.md': 'Nested preserved.\n',
        'vendors/generated/z.md': 'Nested output.\n',
        'tools/node_modules/pkg/CHANGELOG.md': 'Nested package.\n',
        'imports/old-agent/generated/build.md': 'An archive inside an archive counts under the outer one.\n',
        'imports-notes.md': 'Near miss: a file, not a folder.\n',
        'my-imports/x.md': 'Near miss: a folder whose name only contains the word.\n',
        'generated.md': 'Near miss: the bare name as a file.\n',
      }),
    );
    expect(report.unreachable).toEqual(['generated.md', 'imports-notes.md', 'my-imports/x.md']);
    expect(report.danglingLinks).toEqual([]);
    expect(report.archived).toEqual([
      { folder: 'generated', files: 1 },
      { folder: 'imported', files: 1 },
      { folder: 'imports', files: 3 },
      { folder: 'node_modules', files: 1 },
      { folder: 'tools/node_modules', files: 1 },
      { folder: 'vendors/generated', files: 1 },
      { folder: 'vendors/imported', files: 1 },
      { folder: 'vendors/imports', files: 1 },
    ]);
    expect([report.files, report.findings]).toEqual([16, 3]);
  });

  it('does not offer a preserved copy as a duplicate to remove', () => {
    const report = lint(
      tree({
        'index.md': '- [Def](system/definition.md)\n- [A](a.md)\n- [B](b.md)\n',
        'system/definition.md': 'same body\n',
        'imports/old-agent/system/definition.md': 'same body\n',
        'a.md': 'twin\n',
        'b.md': 'twin\n',
        'generated/a.md': 'twin\n',
      }),
    );
    expect([report.duplicates, report.findings]).toEqual([[['a.md', 'b.md']], 1]);
  });

  it('prints the archived count per folder on its own line, outside the findings', () => {
    const dir = tree({
      'index.md': MAP,
      'vendors/index.md': VENDORS,
      'vendors/acme-widgets.md': 'x\n',
      'imports/a.md': 'a\n',
      'imports/b.md': 'b\n',
    });
    const { status, stdout } = run(dir);
    expect(status).toBe(0);
    expect(stdout).toContain('memory lint: clean');
    expect(stdout).toContain(
      'archived folders, exempt (never link, move or delete their files): 1\n  imports: 2 Markdown files',
    );
  });

  it('finishes a pathological index quickly', () => {
    const started = Date.now();
    const report = lint(
      tree({ 'index.md': `${'](x'.repeat(500_000)}${'a'.repeat(2_000_000)}](<a${'('.repeat(100_000)}\n` }),
    );
    expect(report.danglingLinks).toEqual([]);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('marks every file unreachable when the root index is missing', () => {
    const report = lint(tree({ 'vendors/index.md': VENDORS, 'vendors/acme-widgets.md': 'x\n' }));
    expect([report.indexBytes, report.unreachable]).toEqual([null, ['vendors/acme-widgets.md', 'vendors/index.md']]);
  });

  it.each([
    ['only exempt files', { 'preferences/jordan-example.md': '---\nids: [U0EXAMPLE1]\n---\nShort replies.\n' }],
    ['no Markdown at all', {}],
  ])('counts a missing root index as a finding in a tree with %s', (_name, files) => {
    const dir = tree(files);
    expect([lint(dir).unreachable, lint(dir).findings]).toEqual([[], 1]);
    expect(run(dir)).toMatchObject({ status: 1, stdout: expect.stringContaining('memory lint: 1 finding(s)') });
  });

  it('groups byte-identical files and leaves same-size different files alone', () => {
    const report = lint(
      tree({
        'index.md': '- [A](a.md)\n- [B](sub/b.md)\n- [C](c.md)\n- [D](d.md)\n',
        'a.md': 'same body\n',
        'sub/b.md': 'same body\n',
        'c.md': 'diff body\n',
        'd.md': 'other\n',
      }),
    );
    expect([report.duplicates, report.findings]).toEqual([[['a.md', 'sub/b.md']], 1]);
  });

  it('does not follow or lint a symlink, and a link through one is missing', () => {
    const dir = tree({
      'index.md': `${MAP}- [Through](linked/secret.md)\n- [Alias](alias.md)\n`,
      'vendors/index.md': VENDORS,
      'vendors/acme-widgets.md': 'x\n',
    });
    const outside = uniqueTmpRoot('memory-lint-outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'secret.md'), 'x\n');
    fs.symlinkSync(outside, path.join(dir, 'linked'));
    fs.symlinkSync(path.join(dir, 'vendors/acme-widgets.md'), path.join(dir, 'alias.md'));
    const report = lint(dir);
    expect([report.files, report.unreachable, report.duplicates]).toEqual([3, [], []]);
    expect(report.danglingLinks).toEqual([{ index: 'index.md', target: 'linked/secret.md' }]);
  });

  it('prints counts and paths, never file content, and exits 1 on findings', () => {
    const dir = tree({ 'index.md': MAP, 'vendors/index.md': VENDORS, 'vendors/acme-widgets.md': 'x\n' });
    fs.writeFileSync(path.join(dir, 'orphan.md'), 'CONTENT-MARKER\n');
    const { status, stdout } = run(dir);
    expect(status).toBe(1);
    expect(stdout).toContain('files no link path from index.md reaches: 1\n  orphan.md');
    expect(stdout).not.toContain('CONTENT-MARKER');
  });

  it('reads the ids a preference file declares exactly as the host does', async () => {
    const { preferenceIds, PREFERENCE_READ_BYTES } = (await import(pathToFileURL(SCRIPT).href)) as {
      preferenceIds: (content: string) => string[];
      PREFERENCE_READ_BYTES: number;
    };
    expect(PREFERENCE_READ_BYTES).toBe(PRE_TURN_BOUNDS.markdownFileBytes);
    const cases: Array<[content: string, ids: string[]]> = [
      ['---\nids: [U1, U2]\n---\nbody', ['U1', 'U2']],
      ['---\ntype: preference\ndescription: How to talk to Jordan\nids: [U1]\n---\nbody', ['U1']],
      ['---\ntype: preference\nnote: >\n  wrapped value\n\nids: [U1]\n---\nbody', ['U1']],
      ['---\ntype: preference\ncustom.key: v\nids:[U1]\n---', ['U1']],
      ['---\nids: [U1]\n---\nBody\n---\nMore body', ['U1']],
      [
        "---\nids: [email:o'brien@example.com, discord:Carol Vale]\n---\nbody",
        ["email:o'brien@example.com", 'discord:Carol Vale'],
      ],
      ['---\nids: ["U1", \'U2\']\n---\nbody', ['"U1"', "'U2'"]],
      ['---\nids: ["note, \'U1\', text"]\n---\nbody', ['"note', "'U1'", 'text"']],
      ['---\nids: ["note\\", \'U1\', text"]\n---\nbody', ['"note\\"', "'U1'", 'text"']],
      ['---\ntype: preference\n---\nids: [U1]\n', []],
      ['---\ntype: preference\n---\n---\nids: [U1]\n---\nbody', []],
      ['---\nname: U1\ntitle: U1\n---\nbody', []],
      ['---\nids:\n  - U1\n---\nbody', []],
      ['---\nmeta:\n  ids: [U1]\n---\nbody', []],
      ['---\nids: [U1]\nids: [U2]\n---\nbody', []],
      ['---\nids: [U1]\nprose that is no key\n# Heading\n---\nbody', []],
      ['---\n\n    indented code\nids: [U1]\n---\nbody', []],
      ['---\n\nStatus: draft\nids: [U1]\n---\n\nA rule, then a setext heading.', []],
      ['---\nids: [U1]\nno closing fence', []],
      ['---\nids: [U1]\n', []],
      ['ids: [U1]\n---\n', []],
      ['# Jordan\n---\nids: [U1]\n---\n', []],
    ];
    for (const [content, ids] of cases) {
      expect([content, parsePreferenceFrontmatter(content).ids]).toEqual([content, ids]);
      expect([content, preferenceIds(content)]).toEqual([content, ids]);
    }
  });

  it('flags a preference file that declares no ids, or only ids another file also declares', () => {
    const dir = tree({
      'index.md': '# Map\n- [People](preferences/index.md)\n',
      'preferences/index.md': '---\nids: [U0EXAMPLE5]\n---\n# People\n',
      'preferences/jordan-example.md': '---\ntype: preference\nids: [U0EXAMPLE1]\n---\nShort replies.\n',
      'preferences/riley-example.md': '---\ntype: preference\ndescription: How to talk to Riley\n---\nTables.\n',
      'preferences/sam-example.md': '---\nids: [U0EXAMPLE2]\n---\nPlain words.\n',
      'preferences/sam-example-notes.md': '---\nids: [U0EXAMPLE2]\n---\nNo jargon.\n',
      'preferences/kai-example.md': '---\nids: [U0EXAMPLE3, U0EXAMPLE4]\n---\nTerse.\n',
      'preferences/kai-example-old.md': '---\nids: [U0EXAMPLE3]\n---\nVerbose.\n',
      'preferences/drew-example.md': '---\nids: [U0EXAMPLE5]\n---\nBullets.\n',
      'preferences/quinn-example.md': '---\nids: ["U0EXAMPLE8"]\n---\nQuoted ids.\n',
      'preferences/sky-example.md': '---\nids: [U0EXAMPLE5, "U0EXAMPLE11"]\n---\nShared bare id, quoted other.\n',
      'preferences/twice-example.md': '---\nids: [U0EXAMPLE9, U0EXAMPLE9]\n---\nOne id, written twice.\n',
      'preferences/.md': '---\nids: [U0EXAMPLE10]\n---\nNo stem.\n',
      'preferences/Morgan-example.MD': '---\nids: [U0EXAMPLE6]\n---\nUpper-case extension.\n',
      'preferences/long-example.md': `---\ndescription: ${'é'.repeat(PRE_TURN_BOUNDS.markdownFileBytes / 2)}\nids: [U0EXAMPLE7]\n---\nPast the read bound.\n`,
      'preferences/archive/old.md': 'Not read by the preference lane.\n',
    });
    const report = lint(dir);
    expect([report.inertPreferences, report.findings]).toEqual([
      [
        { file: 'preferences/.md', reason: 'name', sharedWith: [] },
        { file: 'preferences/Morgan-example.MD', reason: 'name', sharedWith: [] },
        {
          file: 'preferences/drew-example.md',
          reason: 'ids-shared',
          sharedWith: ['preferences/index.md', 'preferences/sky-example.md'],
        },
        {
          file: 'preferences/index.md',
          reason: 'ids-shared',
          sharedWith: ['preferences/drew-example.md', 'preferences/sky-example.md'],
        },
        { file: 'preferences/kai-example-old.md', reason: 'ids-shared', sharedWith: ['preferences/kai-example.md'] },
        { file: 'preferences/long-example.md', reason: 'no-ids', sharedWith: [] },
        { file: 'preferences/quinn-example.md', reason: 'quoted', sharedWith: [] },
        { file: 'preferences/riley-example.md', reason: 'no-ids', sharedWith: [] },
        { file: 'preferences/sam-example-notes.md', reason: 'ids-shared', sharedWith: ['preferences/sam-example.md'] },
        { file: 'preferences/sam-example.md', reason: 'ids-shared', sharedWith: ['preferences/sam-example-notes.md'] },
        {
          file: 'preferences/sky-example.md',
          reason: 'ids-shared',
          sharedWith: ['preferences/drew-example.md', 'preferences/index.md'],
        },
      ],
      12,
    ]);
    expect(run(dir).stdout).toContain(
      'preference file findings (keep one file per person: merge their notes into it, never repeat an id across files): 11\n' +
        '  preferences/.md: never read as itself; name it <person>.md\n' +
        '  preferences/Morgan-example.MD: never read as itself; name it <person>.md\n' +
        '  preferences/drew-example.md: every bare id it declares is also declared by preferences/index.md, preferences/sky-example.md; ignored for id matching\n',
    );
  });

  it('treats a closing fence that only the read cut forms as no fence', () => {
    const opening = '---\nids: [U0EXAMPLE12]\ndescription: ';
    const pad = 'x'.repeat(PRE_TURN_BOUNDS.markdownFileBytes - opening.length - '\n---'.length);
    const report = lint(tree({ 'preferences/cut-example.md': `${opening}${pad}\n---x\nBody.\n` }));
    expect(report.inertPreferences).toEqual([{ file: 'preferences/cut-example.md', reason: 'no-ids', sharedWith: [] }]);
  });

  it('does not flag an idless preferences/index.md, the folder map', () => {
    const report = lint(
      tree({ 'index.md': '# Map\n- [People](preferences/index.md)\n', 'preferences/index.md': '# People\n' }),
    );
    expect([report.inertPreferences, report.findings]).toEqual([[], 0]);
  });

  it('exits 2 with the reason on stderr when it cannot run', () => {
    root = uniqueTmpRoot('memory-lint-absent');
    expect(run(path.join(root, 'memory'))).toMatchObject({ status: 2, stdout: '' });
    expect(run()).toMatchObject({ status: 2, stderr: 'usage: memory-lint.mjs <memory-root> [--json]\n' });
  });
});
