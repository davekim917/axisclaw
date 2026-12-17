import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { gateEntries, parseEntry, renderEntry, type Entry, type ScanSources } from './gate.js';
import { main, publish, type PublishOptions } from './publish.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-logs-test-'));
  roots.push(dir);
  return dir;
}

// An install with one invented client workgroup and one invented person in its registry.
function fixtureInstall(): ScanSources {
  const installRoot = tempDir();
  fs.mkdirSync(path.join(installRoot, 'data', 'repositories'), { recursive: true });
  fs.mkdirSync(path.join(installRoot, 'groups'));
  fs.mkdirSync(path.join(installRoot, '.nanoclaw'));
  const db = new Database(path.join(installRoot, 'data', 'v2.db'));
  db.exec(`
    CREATE TABLE workgroups (id TEXT, display_name TEXT);
    CREATE TABLE users (id TEXT, display_name TEXT);
    CREATE TABLE container_configs (assistant_name TEXT);
    CREATE TABLE agent_groups (id TEXT, name TEXT, folder TEXT, workgroup_id TEXT);
    CREATE TABLE messaging_groups (id TEXT, platform_id TEXT, instance TEXT, name TEXT);
  `);
  db.prepare('INSERT INTO workgroups VALUES (?, ?)').run('wg-fixture', 'Quillfeather Provisions');
  db.prepare('INSERT INTO users VALUES (?, ?)').run('slack:U0FIXTURE1', 'Marisol Vantreek');
  db.prepare('INSERT INTO users VALUES (?, ?)').run('slack:U0FIXTURE2', 'Ольга Тестова');
  db.prepare('INSERT INTO users VALUES (?, ?)').run('slack:U0FIXTURE3', 'Тест Review');
  db.close();
  fs.writeFileSync(
    path.join(installRoot, '.nanoclaw', 'public-boundary-identifiers'),
    'brindlewood\nqz-v\nD\u{2BC}\u{E1}veric\n\u{C9}build\n',
  );
  return {
    installRoot,
    dbPath: path.join(installRoot, 'data', 'v2.db'),
    identifiersPath: path.join(installRoot, '.nanoclaw', 'public-boundary-identifiers'),
    publicNames: ['GitHub'],
    scratchDir: path.join(installRoot, 'scratch'),
  };
}

const CLEAN: Entry = {
  name: 'stale-review.md',
  date: '2026-12-16',
  span: 'day',
  title: 'A review of an old commit approved code that never shipped',
  happened: 'An automated review passed, but it had read a commit that a later push replaced.',
  changed: 'The merge step now refuses unless the review names the exact commit being merged.',
  lesson: 'Tie every approval to the exact thing it approved; an approval of something nearby is not one.',
};

function withField(field: 'title' | 'happened' | 'changed' | 'lesson', text: string): Entry {
  return { ...CLEAN, [field]: text };
}

describe('gateEntries', () => {
  it('passes a general lesson with no names, numbers or code', () => {
    expect(gateEntries([CLEAN], fixtureInstall())).toEqual([]);
  });

  it.each([
    [
      'a client company from the registry',
      'happened',
      'The quillfeather provisions pipeline failed overnight.',
      ['scanner:private-identifier', 'private-name'],
    ],
    [
      'a person from the registry',
      'changed',
      'Review now goes to marisol vantreek before merge.',
      ['scanner:private-identifier', 'private-name'],
    ],
    [
      'a name from the operator inventory',
      'lesson',
      'Ask the brindlewood team first.',
      ['scanner:private-identifier', 'private-name'],
    ],
    ['a short name the scanner matches only beside a context word', 'lesson', 'Ask qzv first.', ['private-name']],
    [
      'a person the registry does not know',
      'happened',
      'The deploy broke after Dana changed the schedule.',
      ['proper-name'],
    ],
    ['an internal table name', 'happened', 'The orders_daily_rollup table double counted refunds.', ['code-name']],
    ['a dotted metric name', 'changed', 'The alert now reads revenue.net_margin instead.', ['code-name']],
    ['a number from work', 'happened', 'Conversion fell by 12 points.', ['number']],
    ['a number spelled out', 'happened', 'Conversion fell by forty percent overnight.', ['number']],
    ['an @handle', 'lesson', 'Ask @ops-lead before a restart.', ['handle']],
    ['an unknown abbreviation', 'title', 'The QZR sync lost a night of rows', ['proper-name']],
    ['a short inventory name split by other punctuation', 'lesson', 'Ask qz . v first.', ['private-name']],
    ['typographic punctuation', 'lesson', 'Ask first \u{2013} always.', ['plain-text']],
    ['an ASCII spelling of a name with a modifier apostrophe', 'lesson', "Ask d'averic first.", ['private-name']],
    ['a look-alike letter', 'lesson', 'Ask the brindlewоod team first.', ['plain-text']],
  ] as const)('refuses %s', (_label, field, text, rules) => {
    expect(gateEntries([withField(field, text)], fixtureInstall())).toEqual(
      rules.map((rule) => ({ entry: 'stale-review.md', field, rule })),
    );
  });

  it('does not hold a word that is only part of an accented name', () => {
    expect(gateEntries([withField('happened', 'The build broke after a merge.')], fixtureInstall())).toEqual([]);
  });

  it('lets a listed public name through mid-sentence', () => {
    expect(
      gateEntries([withField('happened', 'A check on GitHub went green on the wrong commit.')], fixtureInstall()),
    ).toEqual([]);
  });

  it('refuses to run without the operator identifier inventory', () => {
    const sources = fixtureInstall();
    fs.rmSync(sources.identifiersPath);
    expect(() => gateEntries([CLEAN], sources)).toThrow();
  });

  it.each([
    ['a table', 'DROP TABLE users', /users lacks id, display_name/],
    ['a column', 'ALTER TABLE users DROP COLUMN display_name', /users lacks display_name/],
    [
      'an adapter instance column',
      'ALTER TABLE messaging_groups DROP COLUMN instance',
      /messaging_groups lacks instance/,
    ],
  ])('refuses to run when the registry lacks %s it names people from', (_label, sql, message) => {
    const sources = fixtureInstall();
    const db = new Database(sources.dbPath);
    db.exec(sql);
    db.close();
    expect(() => gateEntries([CLEAN], sources)).toThrow(message);
  });

  it('refuses to run when the repository store is missing', () => {
    const sources = fixtureInstall();
    fs.rmSync(path.join(sources.installRoot, 'data', 'repositories'), { recursive: true });
    expect(() => gateEntries([CLEAN], sources)).toThrow(/repositories/);
  });
});

describe('parseEntry', () => {
  it('round-trips the rendered entry', () => {
    const { name, ...fields } = CLEAN;
    expect(parseEntry(name, renderEntry(fields))).toEqual(CLEAN);
  });

  it.each([
    ['an extra paragraph', (text: string) => `${text}\nSee the thread for detail.\n`],
    ['an unknown span', (text: string) => text.replace(' · day · ', ' · quarter · ')],
    ['an impossible date', (text: string) => text.replace('2026-12-16', '2026-02-30')],
    ['a missing field', (text: string) => text.replace('**Lesson:** ', '**Takeaway:** ')],
  ])('refuses %s', (_label, mutate) => {
    const { name, ...fields } = CLEAN;
    expect(parseEntry(name, mutate(renderEntry(fields)))).toBeNull();
  });
});

describe('publish', () => {
  type Setup = PublishOptions & { bare: string; outbox: string };

  function setup(): Setup {
    const root = tempDir();
    const bare = path.join(root, 'remote.git');
    const home = path.join(root, 'home');
    fs.mkdirSync(home);
    const gitEnv = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1' };
    execFileSync('git', ['init', '--quiet', '--bare', bare], { env: gitEnv });
    fs.mkdirSync(path.join(root, 'group', 'agent-logs-outbox'), { recursive: true });
    const { scratchDir: _scratch, ...sources } = fixtureInstall();
    return {
      bare,
      groupDir: path.join(root, 'group'),
      outbox: path.join(root, 'group', 'agent-logs-outbox'),
      stateDir: path.join(root, 'state'),
      remote: bare,
      branch: 'main',
      sources,
      gitEnv,
    };
  }

  function arm(options: PublishOptions): void {
    fs.mkdirSync(options.stateDir, { recursive: true });
    fs.writeFileSync(path.join(options.stateDir, 'armed'), '');
  }

  function draft(dir: string, entry: Entry): void {
    const { name, ...fields } = entry;
    fs.writeFileSync(path.join(dir, name), renderEntry(fields));
  }

  function git(options: Setup, ...args: string[]): string {
    return execFileSync('git', ['--git-dir', options.bare, ...args], { env: options.gitEnv, encoding: 'utf8' });
  }

  function remoteRefs(options: Setup): string[] {
    return git(options, 'for-each-ref', '--format=%(refname)').split('\n').filter(Boolean);
  }

  function seedRemote(options: Setup, branch: string, build: (dir: string) => void): void {
    const seed = tempDir();
    const env = {
      ...options.gitEnv,
      GIT_AUTHOR_NAME: 'Seed',
      GIT_AUTHOR_EMAIL: 'seed@example.invalid',
      GIT_COMMITTER_NAME: 'Seed',
      GIT_COMMITTER_EMAIL: 'seed@example.invalid',
    };
    execFileSync('git', ['init', '--quiet', '-b', branch, seed], { env });
    build(seed);
    execFileSync('git', ['add', '-A'], { cwd: seed, env });
    execFileSync('git', ['commit', '--quiet', '-m', 'seed'], { cwd: seed, env });
    execFileSync('git', ['push', '--quiet', options.bare, branch], { cwd: seed, env });
  }

  it('gates but pushes nothing until armed, and leaves the outbox as it found it', () => {
    const options = setup();
    draft(options.outbox, CLEAN);
    const result = publish(options);
    expect(result).toMatchObject({ armed: false, published: [], held: [], skipped: [] });
    expect(result.waiting.map((entry) => entry.name)).toEqual(['stale-review.md']);
    expect(remoteRefs(options)).toEqual([]);
    expect(fs.readdirSync(options.outbox)).toEqual(['stale-review.md']);
  });

  it('publishes into the month file of the entry date under the pinned identity, once, while the agent has not deleted it yet', () => {
    const options = setup();
    arm(options);
    draft(options.outbox, CLEAN);
    const sha256 = createHash('sha256')
      .update(fs.readFileSync(path.join(options.outbox, 'stale-review.md')))
      .digest('hex');
    expect(publish(options)).toMatchObject({ published: [{ name: 'stale-review.md', sha256 }], waiting: [] });
    expect(remoteRefs(options)).toEqual(['refs/heads/main']);
    expect(git(options, 'show', 'main:2026-12.md')).toContain(renderEntry(CLEAN));
    expect(git(options, 'log', '-1', '--format=%an <%ae>', 'main').trim()).toBe(
      'agent-logs <agent-logs@users.noreply.github.com>',
    );
    expect(fs.readdirSync(options.outbox)).toEqual(['stale-review.md']);
    expect(publish(options).published).toEqual([{ name: 'stale-review.md', sha256 }]);
    expect(git(options, 'rev-list', '--count', 'main').trim()).toBe('1');
  });

  it('publishes nothing while any entry is held, and returns no text for the held one', () => {
    const options = setup();
    arm(options);
    draft(options.outbox, CLEAN);
    draft(options.outbox, { ...withField('happened', 'The orders_daily_rollup table broke.'), name: 'bad.md' });
    const result = publish(options);
    expect(result.published).toEqual([]);
    expect(result.held).toEqual([{ entry: 'bad.md', field: 'happened', rule: 'code-name' }]);
    expect(result.waiting.map((entry) => entry.name)).toEqual(['stale-review.md']);
    expect(JSON.stringify(result)).not.toContain('orders_daily_rollup');
    expect(remoteRefs(options)).toEqual([]);
  });

  it('refuses to start the branch beside other branches', () => {
    const options = setup();
    arm(options);
    seedRemote(options, 'other', (dir) => fs.writeFileSync(path.join(dir, 'notes.md'), 'unrelated\n'));
    draft(options.outbox, CLEAN);
    expect(() => publish(options)).toThrow(/no main/);
    expect(remoteRefs(options)).toEqual(['refs/heads/other']);
  });

  it('refuses a month file in the log repository that is a link', () => {
    const options = setup();
    arm(options);
    const outside = path.join(tempDir(), 'outside.md');
    fs.writeFileSync(outside, 'untouched\n');
    seedRemote(options, 'main', (dir) => fs.symlinkSync(outside, path.join(dir, '2026-12.md')));
    draft(options.outbox, CLEAN);
    expect(() => publish(options)).toThrow(/not a regular file/);
    expect(git(options, 'rev-list', '--count', 'main').trim()).toBe('1');
    expect(fs.readFileSync(outside, 'utf8')).toBe('untouched\n');
  });

  it.each([
    ['a nested path', 'some-group/agent-logs-outbox'],
    ['a path outside the groups directory', '../outside'],
  ])('refuses %s as the group before reading anything', (_label, group) => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(main(['--group', group, '--remote', 'unused'])).toBe(1);
      expect(String(stderr.mock.calls.at(-1)?.[0])).toMatch(/Invalid group folder/);
    } finally {
      stderr.mockRestore();
    }
  });

  it('skips links, folders and a linked outbox without reading or touching what they point to', () => {
    const options = setup();
    const elsewhere = tempDir();
    draft(elsewhere, CLEAN);
    fs.symlinkSync(path.join(elsewhere, 'stale-review.md'), path.join(options.outbox, 'linked.md'));
    fs.mkdirSync(path.join(options.outbox, 'folder.md'));
    expect(publish(options)).toMatchObject({ skipped: ['folder.md', 'linked.md'], waiting: [] });
    fs.rmSync(options.outbox, { recursive: true });
    fs.symlinkSync(elsewhere, options.outbox);
    expect(publish(options)).toMatchObject({ skipped: ['(outbox)'], waiting: [] });
    expect(fs.readdirSync(elsewhere)).toEqual(['stale-review.md']);
  });

  it('reads only the folder it opened when the outbox and a file in it are swapped for links mid-run', () => {
    const options = setup();
    const elsewhere = tempDir();
    const decoy = { ...withField('lesson', 'Read only what you opened.'), name: 'first.md' };
    draft(elsewhere, decoy);
    const secret = path.join(tempDir(), 'secret.md');
    fs.writeFileSync(secret, renderEntry({ ...CLEAN }));
    draft(options.outbox, { ...CLEAN, name: 'first.md' });
    draft(options.outbox, { ...CLEAN, name: 'second.md' });
    const moved = `${options.outbox}-moved`;
    const result = publish(options, {
      afterList: () => {
        fs.renameSync(options.outbox, moved);
        fs.symlinkSync(elsewhere, options.outbox);
        fs.rmSync(path.join(moved, 'second.md'));
        fs.symlinkSync(secret, path.join(moved, 'second.md'));
      },
    });
    expect(result.skipped).toEqual(['second.md']);
    expect(result.waiting).toEqual([{ name: 'first.md', text: renderEntry(CLEAN) }]);
    expect(fs.readdirSync(elsewhere)).toEqual(['first.md']);
    expect(fs.readFileSync(path.join(elsewhere, 'first.md'), 'utf8')).toBe(renderEntry(decoy));
    expect(fs.readFileSync(secret, 'utf8')).toBe(renderEntry(CLEAN));
  });
});
