import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { allowSubprocess, enforceHermeticity } from '../src/test-hermeticity.js';

allowSubprocess(['node', 'mkfifo']);
enforceHermeticity();

const REPAIR = path.resolve('container/skills/memory-lint/memory-repair.mjs');
const LINT = path.resolve('container/skills/memory-lint/memory-lint.mjs');
const CONTINUED_LINK = '- [More of this map](index-continued.md)';

let workgroup: string;
let root: string;

beforeEach(() => {
  workgroup = uniqueTmpRoot('memory-repair');
  root = path.join(workgroup, 'memory');
  fs.mkdirSync(root, { recursive: true });
});

afterEach(() => {
  fs.rmSync(workgroup, { recursive: true, force: true });
});

function put(relative: string, content: string): void {
  fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
  fs.writeFileSync(path.join(root, relative), content);
}

function read(relative: string): string {
  return fs.readFileSync(path.join(root, relative), 'utf8');
}

function snapshot(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (relative: string): void => {
    for (const entry of fs.readdirSync(path.join(dir, relative), { withFileTypes: true })) {
      const next = relative === '' ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) walk(next);
      else if (entry.isFile()) files[next] = fs.readFileSync(path.join(dir, next), 'utf8');
    }
  };
  walk('');
  return files;
}

function run(script: string, ...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync('node', [script, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH }, timeout: 60_000 });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

interface Repair {
  writes: Array<{ path: string; action: 'create' | 'change' }>;
  skipped: number;
  notes: { rootFull: number; notUtf8: number; unrepresentable: number; splitBlocked: string | null };
  before: { findings: number; unreachable: number };
  after: { findings: number; unreachable: number; indexBytes: number | null };
}

function repair(...args: string[]): Repair {
  const result = run(REPAIR, root, '--json', ...args);
  expect([result.status, result.stderr]).toEqual([0, '']);
  return JSON.parse(result.stdout) as Repair;
}

function lint(): { findings: number; unreachable: string[]; danglingLinks: Array<{ target: string }> } {
  return JSON.parse(run(LINT, root, '--json').stdout) as {
    findings: number;
    unreachable: string[];
    danglingLinks: Array<{ target: string }>;
  };
}

const TEMPLATE = fs.readFileSync(path.resolve('container/agent-runner/src/memory/templates/index.md'), 'utf8');

const FILLER = Array.from({ length: 70 }, (_, n) => `- Standing fact ${n}: invoices close on the fifth.\n`).join('');
const ROOT = `---\nokf_version: "0.1"\n---\n\n# Memory Index\n\n## Map\n\n- [Vendors](vendors/index.md)\n${FILLER}`;

function seed(): void {
  put('index.md', ROOT);
  put('vendors/index.md', '# Vendors\n- [Acme Widgets](acme-widgets.md)\n');
  put('vendors/acme-widgets.md', 'Ships on Tuesdays.\n');
  put('vendors/globex.md', '---\ntype: vendor\ndescription: "Globex terms: net 30"\n---\n# Globex\n');
  put('runbooks/restart.md', '# Restart the relay\n\nStop, then start.\n');
  put('runbooks/Legacy.MD', '# Legacy failover\n');
  put('runbooks/.md', 'A note saved with no name.\n');
  put('runbooks/deep/notes.md', 'No heading and no description.\n');
  put('orphans/index.md', '# Orphans\n- [Note](note.md)\n');
  put('orphans/note.md', 'Only its own index links it.\n');
  put('preferences/jordan-example.md', '---\nids: [U0EXAMPLE1]\n---\nShort replies.\n');
  put('preferences/index.md', '# People\n');
  put('preferences/archive/old.md', '# Old team notes\n');
  put('imports/old-agent/notes.md', 'Preserved copy.\n');
}

describe('memory-repair.mjs', () => {
  it('reports counts and paths on a dry run and writes nothing, not even the lock file', () => {
    seed();
    const before = snapshot(workgroup);

    const result = run(REPAIR, root);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('before: 9 finding(s): 8 unreachable');
    expect(result.stdout).toContain('after, if applied:');
    expect(result.stdout).toContain('entry(ies) left out: the root has no room within the cap');
    expect(result.stdout).not.toContain('Ships on Tuesdays');
    expect(snapshot(workgroup)).toEqual(before);
  });

  it('never rewrites a full root on an ordinary run: it holds back the entries that do not fit and counts them', () => {
    seed();
    const before = read('index.md');

    const result = repair('--apply');

    expect(read('index.md')).toBe(before);
    expect(fs.existsSync(path.join(root, 'index-continued.md'))).toBe(false);
    expect(result.notes.rootFull).toBeGreaterThan(0);
    expect(read('vendors/index.md')).toContain('- [globex](globex.md) — Globex terms: net 30');
  });

  it('with --split-root leaves the lint clean, writes only index files and the continuation, invents no entry text, and moves whole root lines verbatim', () => {
    seed();
    const before = snapshot(root);

    const result = repair('--apply', '--split-root');

    expect([result.after.findings, lint().findings, result.skipped]).toEqual([0, 0, 0]);
    const changed = Object.keys(snapshot(root)).filter((file) => before[file] !== read(file));
    expect(changed.every((file) => path.posix.basename(file) === 'index.md' || file === 'index-continued.md')).toBe(true);
    expect(read('vendors/index.md')).toBe(
      '# Vendors\n- [Acme Widgets](acme-widgets.md)\n\n## Map\n\n- [globex](globex.md) — Globex terms: net 30\n',
    );
    expect(read('runbooks/index.md')).toBe(
      '# runbooks\n\n## Map\n- [.md](.md)\n- [Legacy](Legacy.MD) — Legacy failover\n- [restart](restart.md) — Restart the relay\n- [deep/](deep/index.md)\n',
    );
    expect(read('runbooks/deep/index.md')).toBe('# deep\n\n## Map\n- [notes](notes.md)\n');
    expect(read('preferences/index.md')).toBe('# People\n\n## Map\n\n- [archive/](archive/index.md)\n');
    expect(read('imports/old-agent/notes.md')).toBe('Preserved copy.\n');

    const newRoot = read('index.md');
    expect(Buffer.byteLength(newRoot)).toBeLessThanOrEqual(2_500);
    expect(newRoot.endsWith(`\n${CONTINUED_LINK}\n`)).toBe(true);
    const lines = (text: string) => text.split('\n').filter((line) => line !== '');
    expect(lines(newRoot.slice(0, -`${CONTINUED_LINK}\n`.length) + read('index-continued.md'))).toEqual(
      lines(`${ROOT}- [orphans/](orphans/index.md) — Orphans\n- [runbooks/](runbooks/index.md)\n- [preferences/](preferences/index.md) — People\n`),
    );
  });

  it('changes nothing on a second run', () => {
    seed();
    repair('--apply', '--split-root');
    const repaired = snapshot(root);

    expect(repair('--apply').writes).toEqual([]);
    expect(repair('--apply', '--split-root').writes).toEqual([]);
    expect(snapshot(root)).toEqual(repaired);
  });

  it('moves a later overflow ahead of the earlier one, deleting nothing', () => {
    seed();
    repair('--apply', '--split-root');
    const earlier = read('index-continued.md');
    const grown = `${read('index.md')}${FILLER}`;
    put('index.md', grown);

    repair('--apply', '--split-root');

    const newRoot = read('index.md');
    expect(Buffer.byteLength(newRoot)).toBeLessThanOrEqual(2_500);
    expect((newRoot + read('index-continued.md')).replace(`${CONTINUED_LINK}\n`, '')).toBe(grown + earlier);
    expect(lint().findings).toBe(0);
  });

  it('keeps every copy of the continuation link when the root also ends with one', () => {
    put('vendors/index.md', '# Vendors\n');
    put('index.md', `${ROOT.replace(FILLER, `${CONTINUED_LINK}\n${FILLER}`)}${CONTINUED_LINK}\n`);
    const count = (text: string) => text.split('\n').filter((line) => line === CONTINUED_LINK).length;
    const before = count(read('index.md'));

    repair('--apply', '--split-root');

    expect(count(read('index.md')) + count(read('index-continued.md'))).toBe(before);
  });

  it('never splits a line: a root whose first line alone is past the cap stays as it is, and says why', () => {
    const root0 = `- ${'x'.repeat(2_600)}\n- [Vendors](vendors/index.md)\n`;
    put('index.md', root0);
    put('vendors/index.md', '# Vendors\n');

    const result = repair('--apply', '--split-root');

    expect([read('index.md'), fs.existsSync(path.join(root, 'index-continued.md'))]).toEqual([root0, false]);
    expect(result.notes.splitBlocked).toContain('a line is never split');
  });

  it('does not split while the continuation path holds something other than a regular file, and does not block on it', () => {
    seed();
    const before = read('index.md');
    expect(spawnSync('mkfifo', [path.join(root, 'index-continued.md')]).status).toBe(0);

    const result = repair('--apply', '--split-root');

    expect(read('index.md')).toBe(before);
    expect(result.notes.splitBlocked).toBe('index-continued.md exists and is not a regular Markdown file');
  });

  it('leaves an index that is not valid UTF-8 byte for byte as it was, and counts it', () => {
    put('index.md', '# Memory Index\n\n## Map\n\n- [Notes](notes/index.md)\n');
    const legacy = Buffer.concat([Buffer.from('# Notes\nOld dash: '), Buffer.from([0x96]), Buffer.from('\n')]);
    fs.mkdirSync(path.join(root, 'notes'));
    fs.writeFileSync(path.join(root, 'notes', 'index.md'), legacy);
    put('notes/kickoff.md', '# Kickoff\n');

    const result = repair('--apply');

    expect(fs.readFileSync(path.join(root, 'notes', 'index.md')).equals(legacy)).toBe(true);
    expect(result.notes.notUtf8).toBe(1);
  });

  it('splices an entry into an index without changing any byte already there, a byte-order mark included', () => {
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    const head = Buffer.concat([bom, Buffer.from('# Notes\r\nTab\there, NUL \0, e\u{301} decomposed.\n\n## Map\n\n- [Kickoff](kickoff.md)\n')]);
    const tail = Buffer.from('\n## Later\nKept.\n');
    put('index.md', '# Memory Index\n\n## Map\n\n- [Notes](notes/index.md)\n');
    put('notes/kickoff.md', '# Kickoff\n');
    put('notes/retro.md', '# Retro\n');
    fs.writeFileSync(path.join(root, 'notes', 'index.md'), Buffer.concat([head, tail]));

    repair('--apply');

    expect(fs.readFileSync(path.join(root, 'notes', 'index.md'))).toEqual(
      Buffer.concat([head, Buffer.from('- [retro](retro.md) — Retro\n'), tail]),
    );
  });

  it("keeps each file's byte-order mark at its front when it splits the root", () => {
    seed();
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    const rootBytes = Buffer.concat([bom, Buffer.from(ROOT)]);
    const earlier = Buffer.from('- [Earlier overflow](runbooks/restart.md)\n');
    fs.writeFileSync(path.join(root, 'index.md'), rootBytes);
    fs.writeFileSync(path.join(root, 'index-continued.md'), Buffer.concat([bom, earlier]));

    repair('--apply', '--split-root');

    const newRoot = fs.readFileSync(path.join(root, 'index.md'));
    const continued = fs.readFileSync(path.join(root, 'index-continued.md'));
    expect([newRoot.subarray(0, 3), continued.subarray(0, 3)]).toEqual([bom, bom]);
    expect(continued.subarray(continued.length - earlier.length)).toEqual(earlier);
    const kept = newRoot.subarray(0, newRoot.length - Buffer.byteLength(`${CONTINUED_LINK}\n`));
    expect(rootBytes.subarray(0, kept.length)).toEqual(kept);
    expect(continued.subarray(3).toString('utf8').startsWith(rootBytes.subarray(kept.length).toString('utf8'))).toBe(true);
  });

  it('adds no entry the lint cannot read, and so adds none again on the next run', () => {
    const long = '漢'.repeat(80);
    put('index.md', '# Memory Index\n\n## Map\n');
    put(`${long}/${long}/note.md`, '# Deep note\n');
    fs.mkdirSync(path.join(root, long, 'index.md'));
    fs.mkdirSync(path.join(root, long, long, 'index.md'));

    const first = repair('--apply');
    const second = repair('--apply');

    expect([first.notes.unrepresentable, read('index.md'), second.writes]).toEqual([1, '# Memory Index\n\n## Map\n', []]);
  });

  it.each([[''], ['/'], ['/.']])('refuses a memory root that is a symlink, named as root%s, before it takes any lock', (suffix) => {
    const real = path.join(workgroup, 'elsewhere', 'memory');
    fs.mkdirSync(real, { recursive: true });
    fs.rmSync(root, { recursive: true });
    fs.symlinkSync(real, root);

    const result = run(REPAIR, `${root}${suffix}`, '--apply');

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('the memory root is a symlink');
    expect(fs.existsSync(path.join(workgroup, 'elsewhere', '.memory-write.lock'))).toBe(false);
  });

  it('lists a file in the nearest existing index rather than create an index a reference already reaches through the root', () => {
    put('index.md', '# Memory Index\n\n## Map\n\n- [Team](team/index.md)\n');
    put('team/index.md', '# Team\n\nPast decisions: archive/index.md\n');
    put('archive/index.md', '# Archive\n- [Old plan](old-plan.md)\n');
    put('archive/old-plan.md', 'Superseded.\n');
    put('team/archive/retro.md', '# Team retro\n');

    const result = repair('--apply');

    expect(fs.existsSync(path.join(root, 'team', 'archive', 'index.md'))).toBe(false);
    expect(read('team/index.md')).toContain('- [retro](archive/retro.md) — Team retro');
    expect([result.after.findings, lint().unreachable]).toEqual([0, []]);
  });

  it('gives a tree of exempt files alone the shipped root index', () => {
    put('preferences/jordan-example.md', '---\nids: [U0EXAMPLE1]\n---\nShort replies.\n');
    put('imports/old-agent/notes.md', 'Preserved copy.\n');

    repair('--apply');

    expect(read('index.md')).toBe(TEMPLATE);
    expect(lint().unreachable).toEqual([]);
  });

  it('never writes through a linked folder outside the tree', () => {
    put('index.md', '# Memory Index\n\n## Map\n');
    const outside = path.join(workgroup, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'note.md'), 'Outside.\n');
    fs.symlinkSync(outside, path.join(root, 'linked'));

    repair('--apply');

    expect(fs.readdirSync(outside)).toEqual(['note.md']);
  });

  it('exits 2 with the reason when it cannot read the tree', () => {
    fs.rmSync(root, { recursive: true });
    const result = run(REPAIR, root);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('memory-repair:');
  });
});
