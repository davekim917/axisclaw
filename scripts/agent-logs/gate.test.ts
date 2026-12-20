import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { loadPublicNames } from '../public-export/gate.js';
import { _clearSecretsForTest, registerSecrets } from '../../src/secret-scrubber.js';
import { entryId, gateEntries, gatePrivateEntries, parseEntry, renderEntry, type Entry, type ScanSources } from './gate.js';
import contextualSecretShapes from '../../tests/fixtures/contextual-secret-shapes.json' with { type: 'json' };
import knownSecretShapes from '../../tests/fixtures/mcp-known-secret-shapes.json' with { type: 'json' };
import { loadFromEntryFiles, loadFromLogRepo, main as outboundMain, releaseOutbound } from './outbound.js';
import { loadHarvestSources, main, publish, VOCABULARY_FILE, type PublishOptions } from './publish.js';

// A scrubber that fails on one marker, to prove a failing secret check hands in nothing.
vi.mock('../../src/secret-scrubber.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/secret-scrubber.js')>();
  return {
    ...real,
    containsSecret: (text: string) => {
      if (text.includes('SCRUBBER-FAULT-FIXTURE')) throw new Error('scrubber fault');
      return real.containsSecret(text);
    },
  };
});

/** Every credential shape the shared scrubber knows, each as a line of text that carries it. */
const SECRET_SHAPES: Array<{ name: string; text: string; secret: string }> = [
  ...(knownSecretShapes as Array<{ name: string; value: string }>).map(({ name, value }) => ({
    name,
    text: `seen: ${value} end`,
    secret: value,
  })),
  ...(contextualSecretShapes as Array<{ name: string; text: string; secret: string }>),
];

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
    // brindlewood is also in the operator inventory above: an install name wins over the vocabulary.
    vocabulary: ['accepted_values', 'maxWorkers', 'vitest', 'frozen-lockfile', 'COUNT DISTINCT', 'SELECT', 'FROM', 'models', 'UUID', 'timeout', 'sleep', 'head', 'tail', 'materialized', 'incremental', 'dbt', 'test', 'source', 'git', 'pull', 'brindlewood'],
    scratchDir: path.join(installRoot, 'scratch'),
  };
}

const CLEAN: Entry = {
  name: 'stale-review.md',
  date: '2026-12-16',
  span: 'day',
  title: 'A review of an old commit approved code that never shipped',
  areas: ['review loop', 'verification'],
  failure: 'An automated review passed, but it had read a commit that a later push replaced.',
  cause: 'The approval named the pull request, not the commit it read.',
  fix: 'The merge step now refuses unless the review names the exact commit being merged.',
  guard: 'A merge check compares the reviewed commit with the head it is about to merge.',
  apply: 'Tie every approval to the exact thing it approved; an approval of something nearby is not one.',
  replaces: [],
};

type TextField = 'title' | 'failure' | 'cause' | 'fix' | 'guard' | 'apply';

function withField(field: TextField, text: string): Entry {
  return { ...CLEAN, [field]: text };
}

describe('gateEntries', () => {
  it('passes a general lesson with no names, numbers or code', () => {
    expect(gateEntries([CLEAN], fixtureInstall())).toEqual([]);
  });

  it.each([
    [
      'a client company from the registry',
      'failure',
      'The quillfeather provisions pipeline failed overnight.',
      ['scanner:private-identifier', 'private-name'],
    ],
    [
      'a person from the registry',
      'fix',
      'Review now goes to marisol vantreek before merge.',
      ['scanner:private-identifier', 'private-name'],
    ],
    [
      'a name from the operator inventory',
      'apply',
      'Ask the brindlewood team first.',
      ['scanner:private-identifier', 'private-name'],
    ],
    ['a short name the scanner matches only beside a context word', 'apply', 'Ask qzv first.', ['private-name']],
    [
      'a person the registry does not know',
      'failure',
      'The deploy broke after Dana changed the schedule.',
      ['proper-name'],
    ],
    ['an internal table name', 'failure', 'The orders_daily_rollup table double counted refunds.', ['code-name']],
    ['a dotted metric name', 'fix', 'The alert now reads revenue.net_margin instead.', ['code-name']],
    ['a number from work', 'failure', 'Conversion fell by 12 points.', ['number']],
    ['a number spelled out', 'failure', 'Conversion fell by forty percent overnight.', ['number']],
    ['an @handle', 'apply', 'Ask @ops-lead before a restart.', ['handle']],
    ['an unknown abbreviation', 'title', 'The QZR sync lost a night of rows', ['proper-name']],
    ['a short inventory name split by other punctuation', 'apply', 'Ask qz . v first.', ['private-name']],
    ['typographic punctuation', 'apply', 'Ask first \u{2013} always.', ['plain-text']],
    ['an ASCII spelling of a name with a modifier apostrophe', 'apply', "Ask d'averic first.", ['private-name']],
    ['a look-alike letter', 'apply', 'Ask the brindlewоod team first.', ['plain-text']],
    ['an internal table name in a code span', 'fix', 'Add a test on `orders_daily_rollup` first.', ['code-name']],
    [
      'a vocabulary term that is also an install name',
      'apply',
      'Run `brindlewood` before merge.',
      ['scanner:private-identifier', 'private-name'],
    ],
    ['a large number in a code span', 'fix', 'Run vitest with `maxWorkers=12` on the host.', ['number', 'code-name']],
    ['a small number that is a figure', 'failure', 'Conversion fell by ten points.', ['number']],
    ['a small digit that is a figure', 'failure', 'Conversion fell by 3 points.', ['number']],
    ['a percent sign', 'fix', 'Two retries cut failures by 5%.', ['number']],
    ['an issue number', 'fix', 'The retry landed in #4.', ['number']],
    ['a decimal', 'failure', 'Round 2.5 failed.', ['number']],
    ['a year', 'failure', 'Since 2026 the check ran twice.', ['number']],
    ['an unclosed code span', 'fix', 'Run `vitest before merge.', ['code-name']],
    ['a command span naming an install model', 'fix', 'Run `vitest --project orders_daily_rollup` first.', ['code-name']],
    ['a command span that does not start with a public tool', 'fix', 'Run `nightly-rollup --full` first.', ['code-name']],
    ['a hyphenated name after a public command', 'fix', 'Run `vitest run nightly-rollup` first.', ['code-name']],
    ['a spelled-out figure inside a command span', 'fix', 'Run `vitest run forty` first.', ['number', 'code-name']],
    ['a figure beside a technique word in the next sentence', 'failure', 'The count fell to 7. Review the report.', ['number']],
    ['a figure as a setting in a code span', 'failure', 'The check ran `select revenue=9` first.', ['number', 'code-name']],
    ['a figure beside a listed setting', 'fix', 'Run vitest with `maxWorkers=2 conversion=7` on the host.', ['number', 'code-name']],
    ['bare figures after a listed command', 'fix', 'Wrap it in `timeout 3 4 0 0 0 0 0` first.', ['number', 'code-name']],
    ['a colon-joined name in a code span', 'fix', 'Query `select mart:fct:orders:daily:rollup` first.', ['code-name']],
    ['a colon-joined name after a listed flag', 'fix', 'Run `dbt test --select source:orders` first.', ['code-name']],
    ['adjacent code spans glued into a name', 'fix', 'Run `dbt`fct`dbt` first.', ['code-name']],
    ['an unlisted word between listed keywords', 'fix', 'Run `SELECT x FROM y` first.', ['code-name']],
    ['a small number as a listed setting', 'fix', 'Run vitest with `maxWorkers=2` on a shared host.', ['number', 'code-name']],
    ['a small number after a listed flag', 'fix', 'Run `vitest --maxWorkers 2` on the host.', ['number', 'code-name']],
    ['a run of small settings that carries figures', 'fix', 'Set `timeout=3 sleep=4 head=0 tail=7` first.', ['number', 'code-name']],
    ['a zero-padded number in a code span', 'fix', 'Run `vitest --maxWorkers 007` first.', ['number', 'code-name']],
    ['a zero-padded number beside a technique word', 'apply', 'Stop after round 010.', ['number']],
    ['a round range', 'apply', 'Stop patching after round 2-3 and redesign.', ['number']],
    ['a small count of a technique', 'apply', 'Use two reviewers from different model families.', ['number']],
    ['a figure spelled as separate digits', 'failure', 'It stopped at round 1 5 0.', ['number']],
    ['a figure split by hyphens', 'failure', 'The cutoff year was 1-9-8-4.', ['number']],
    [
      'a figure before a closing quote and a technique word',
      'failure',
      'The report said "the count fell to 7." Review the report.',
      ['number'],
    ],
  ] as const)('refuses %s', (_label, field, text, rules) => {
    expect(gateEntries([withField(field, text)], fixtureInstall())).toEqual(
      rules.map((rule) => ({ entry: 'stale-review.md', field, rule })),
    );
  });

  it.each([
    ['a public flag in a code span', 'fix', 'Install with `--frozen-lockfile` in automation.'],
    ['a public test name in prose', 'guard', 'An accepted_values test on every status column.'],
    ['a public tool mid-sentence', 'failure', 'Tests under Vitest hung on the shared host.'],
    ['a public command whose every token is listed', 'fix', 'Run `git pull` before merge.'],
    ['a listed setting with a listed value in a code span', 'fix', 'Set `materialized=incremental` on the model.'],
    ['the plural of a common abbreviation', 'failure', 'Several PRs merged with stale CI results.'],
    ['the plural of a vocabulary abbreviation', 'failure', 'The parser read UUIDs as numbers.'],
    ['a multiword public term in a code span', 'guard', 'A `COUNT DISTINCT` check on the key.'],
    ['a multiword public term inside a longer code span', 'guard', 'Check `SELECT COUNT DISTINCT` on the key.'],
  ] as const)('allows %s', (_label, field, text) => {
    expect(gateEntries([withField(field, text)], fixtureInstall())).toEqual([]);
  });

  it('loads the shipped vocabulary', () => {
    expect(loadPublicNames(VOCABULARY_FILE)).toEqual(expect.arrayContaining(['dbt', 'accepted_values', 'vitest']));
  });

  it('does not hold a word that is only part of an accented name', () => {
    expect(gateEntries([withField('failure', 'The build broke after a merge.')], fixtureInstall())).toEqual([]);
  });

  it('lets a listed public name through mid-sentence', () => {
    expect(
      gateEntries([withField('failure', 'A check on GitHub went green on the wrong commit.')], fixtureInstall()),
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

describe('gatePrivateEntries', () => {
  // The users table also holds a placeholder, a phrase and a tool's name, none of them people, and one-word people.
  function privateInstall() {
    const { publicNames: _p, ...install } = fixtureInstall();
    const db = new Database(install.dbPath);
    const insert = db.prepare('INSERT INTO users VALUES (?, ?)');
    insert.run('slack:U0FIXTURE4', 'unknown');
    insert.run('slack:U0FIXTURE5', 'The Lantern of Brass');
    insert.run('slack:U0FIXTURE6', 'Vitest');
    insert.run('slack:U0FIXTURE7', 'Teodric');
    insert.run('slack:U0FIXTURE8', 'Pieter van Oostrum');
    insert.run('slack:U0FIXTURE9', 'Vitest Source');
    insert.run('slack:U0FIXTUREA', 'brindlecat');
    insert.run('slack:U0FIXTUREB', 'will');
    insert.run('slack:U0FIXTUREC', 'Mark');
    insert.run('slack:U0FIXTURED', 'Corwin Long');
    insert.run('slack:U0FIXTUREE', 'Grace Park');
    db.close();
    return install;
  }

  it('passes a lesson naming a client company, a table, a metric and technique numbers', () => {
    const entry = withField(
      'failure',
      'The Quillfeather Provisions orders_daily_rollup table double counted refunds after 3 review rounds on 2026-12-01.',
    );
    const notPeople = withField('fix', 'The Vitest Source run now fails when an unknown brass table is read.');
    expect(gatePrivateEntries([notPeople], privateInstall())).toEqual([]);
    expect(gatePrivateEntries([entry], privateInstall())).toEqual([]);
  });

  it.each([
    ['a token shape', 'fix', 'The job log printed ghp_FIXTUREfixtureFIXTUREfixture01 in full.', ['credential']],
    ['an authorization header', 'fix', 'The probe sent Authorization: Bearer fixture-not-a-token-value.', ['credential']],
    ['an email address', 'apply', 'Send the summary to finance.lead@example.com first.', ['handle']],
    ['a person the registry knows', 'fix', 'Review now goes to marisol vantreek before merge.', ['person-name']],
    ['that person by given name', 'apply', 'Ask Marisol before a restart.', ['person-name']],
    ['a person the registry knows by one name', 'apply', 'Teodric signs off the release.', ['person-name']],
    ['a person by surname alone', 'apply', 'Vantreek signs off the release.', ['person-name']],
    ['a person the registry knows by a lowercase handle', 'apply', 'Ask brindlecat before a restart.', ['person-name']],
    ['a phone number', 'apply', 'Call the desk at 415-555-0134 when the sync stalls.', ['long-number']],
    ['a phone number with an area code in parentheses', 'apply', 'Call the desk at (415) 555-0134 when it stalls.', ['long-number']],
    ['a person with a lowercase surname particle', 'fix', 'Review now goes to Pieter van Oostrum before merge.', ['person-name']],
    ['a row-level identifier', 'failure', 'Order 98765432101 was counted twice.', ['long-number']],
    ['typographic punctuation', 'apply', 'Ask first \u{2013} always.', ['plain-text']],
  ])('refuses %s', (_label, field, text, rules) => {
    const findings = gatePrivateEntries([withField(field as TextField, text)], privateInstall());
    expect(findings.map((finding) => finding.rule).sort()).toEqual([...rules].sort());
    expect(findings.every((finding) => finding.field === field)).toBe(true);
  });

  it.each(SECRET_SHAPES.map((shape) => [shape.name, shape.text, shape.secret]))(
    'refuses a credential, naming its kind and never its value: %s',
    (_name, text, secret) => {
      const findings = gatePrivateEntries([withField('fix', text.replace(/\n/g, ' '))], privateInstall());
      const finding = findings.find((candidate) => candidate.rule === 'credential');
      expect(finding).toMatchObject({ entry: CLEAN.name, field: 'fix', detail: expect.any(String) });
      expect(JSON.stringify(findings)).not.toContain(secret);
    },
  );

  it('names the person it held, so the agent knows what to rewrite', () => {
    expect(gatePrivateEntries([withField('apply', 'Ask Marisol before a restart.')], privateInstall())).toEqual([
      { entry: CLEAN.name, field: 'apply', rule: 'person-name', detail: 'Marisol' },
    ]);
  });

  it('does not hold common words that are also registry names, given names or surnames', () => {
    const entry = withField('apply', 'Mark the run as failed; it will take long, and Corwin Long signs off.');
    expect(gatePrivateEntries([entry], privateInstall())).toEqual([
      { entry: CLEAN.name, field: 'apply', rule: 'person-name', detail: 'Corwin Long' },
    ]);
    const plain = withField('apply', 'Mark the run as failed; it will take long, past the grace period in the park.');
    expect(gatePrivateEntries([plain], privateInstall())).toEqual([]);
    expect(gatePrivateEntries([withField('fix', 'Grace Park signs off the release.')], privateInstall())).toEqual([
      { entry: CLEAN.name, field: 'fix', rule: 'person-name', detail: 'Grace Park' },
    ]);
  });

  it('refuses a person named in a Replaces id', () => {
    const entry: Entry = { ...CLEAN, span: 'week', replaces: ['2026-12-01-marisol-vantreek-approved-the-change'] };
    expect(gatePrivateEntries([entry], privateInstall())).toEqual([
      { entry: CLEAN.name, field: 'replaces', rule: 'person-name', detail: 'marisol-vantreek' },
    ]);
  });

  it('refuses to run without the operator identifier inventory', () => {
    const install = privateInstall();
    fs.rmSync(install.identifiersPath);
    expect(() => gatePrivateEntries([CLEAN], install)).toThrow();
  });
});

describe('parseEntry', () => {
  it('round-trips the rendered entry', () => {
    const { name, ...fields } = CLEAN;
    expect(parseEntry(name, renderEntry(fields))).toEqual(CLEAN);
  });

  it('round-trips a pattern entry that replaces earlier ones', () => {
    const merged: Entry = { ...CLEAN, span: 'week', replaces: ['2026-12-01-an-old-lesson', '2026-12-02-another'] };
    const { name, ...fields } = merged;
    expect(renderEntry(fields)).toContain('\n\n**Replaces:** 2026-12-01-an-old-lesson, 2026-12-02-another\n');
    expect(parseEntry(name, renderEntry(fields))).toEqual(merged);
  });

  it.each([
    ['an extra paragraph', (text: string) => `${text}\nSee the thread for detail.\n`],
    ['an unknown span', (text: string) => text.replace(' · day · ', ' · quarter · ')],
    ['an impossible date', (text: string) => text.replace('2026-12-16', '2026-02-30')],
    ['a missing field', (text: string) => text.replace('**Guard:** ', '**Takeaway:** ')],
    ['an area not on the list', (text: string) => text.replace('**Areas:** review loop', '**Areas:** misc')],
    [
      'more than three areas',
      (text: string) => text.replace('verification', 'verification, security, harness, orchestration'),
    ],
    ['a repeated area', (text: string) => text.replace('verification', 'review loop')],
    ['a Replaces line on a daily entry', (text: string) => `${text}\n**Replaces:** 2026-12-01-an-old-lesson\n`],
    [
      'a Replaces id that is not an id',
      (text: string) => `${text.replace(' · day · ', ' · week · ')}\n**Replaces:** An Old Lesson\n`,
    ],
    [
      'a Replaces line naming the entry itself',
      (text: string) => `${text.replace(' · day · ', ' · week · ')}\n**Replaces:** ${entryId(CLEAN.date, CLEAN.title)}\n`,
    ],
    [
      'the first published shape',
      () =>
        '## 2026-12-16 · day · Old\n\n**What happened:** a.\n\n**What changed:** b.\n\n**Lesson:** c.\n',
    ],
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
      harvestSources: [{ repository: 'example-org/agent-host', records: ['merged-pull-requests', 'review-notes'] }],
      gitEnv,
      visibility: () => 'private',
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

  it('regenerates one reference file per area and an index of ids from every entry', () => {
    const options = setup();
    arm(options);
    const other = { ...CLEAN, name: 'other.md', title: 'A second lesson about secrets', areas: ['security' as const] };
    draft(options.outbox, CLEAN);
    draft(options.outbox, other);
    expect(publish(options).published.map((entry) => entry.name)).toEqual(['other.md', 'stale-review.md']);
    const index = git(options, 'show', 'main:areas/README.md');
    expect(index).toContain('| [review loop](review-loop.md) | 1 |');
    expect(index).toContain(`- \`${entryId(CLEAN.date, CLEAN.title)}\` ${CLEAN.title} ([2026-12](../2026-12.md))`);
    expect(index).toContain('| [data modeling](data-modeling.md) | 0 |');
    expect(git(options, 'show', 'main:areas/security.md')).toContain(renderEntry(other));
    expect(git(options, 'show', 'main:areas/security.md')).not.toContain(CLEAN.title);
    expect(git(options, 'show', 'main:areas/verification.md')).toContain(renderEntry(CLEAN));
    expect(git(options, 'show', 'main:areas/data-modeling.md')).toContain('No lessons yet.');
  });

  it('removes the entries a later one replaces, once, from the month files and the index', () => {
    const options = setup();
    arm(options);
    draft(options.outbox, CLEAN);
    publish(options);
    fs.rmSync(path.join(options.outbox, CLEAN.name));
    const merged: Entry = {
      ...CLEAN,
      name: 'merged.md',
      date: '2026-12-21',
      span: 'week',
      title: 'Approvals must name the commit they read',
      replaces: [entryId(CLEAN.date, CLEAN.title)],
    };
    draft(options.outbox, merged);
    expect(publish(options).published.map((entry) => entry.name)).toEqual(['merged.md']);
    const month = git(options, 'show', 'main:2026-12.md');
    expect(month).toBe(`# 2026-12\n\n${renderEntry(merged)}`);
    expect(git(options, 'show', 'main:areas/README.md')).not.toContain(CLEAN.title);
    expect(publish(options).published.map((entry) => entry.name)).toEqual(['merged.md']);
    expect(git(options, 'rev-list', '--count', 'main').trim()).toBe('2');
  });

  it('keeps first-shape entries, counts them as not re-filed, and drops them when an entry re-files them', () => {
    const options = setup();
    arm(options);
    const legacy = '## 2026-12-10 · day · An old lesson\n\n**What happened:** a.\n\n**What changed:** b.\n\n**Lesson:** c.\n';
    seedRemote(options, 'main', (dir) => fs.writeFileSync(path.join(dir, '2026-12.md'), `# 2026-12\n\n${legacy}`));
    draft(options.outbox, CLEAN);
    publish(options);
    expect(git(options, 'show', 'main:2026-12.md')).toContain(legacy);
    expect(git(options, 'show', 'main:areas/README.md')).toContain('1 older entries in the first shape');
    expect(git(options, 'show', 'main:areas/README.md')).toContain('- `2026-12-10-an-old-lesson` An old lesson');
    fs.rmSync(path.join(options.outbox, CLEAN.name));
    const refiled: Entry = {
      ...CLEAN,
      name: 'refiled.md',
      date: '2026-11-30',
      span: 'week',
      title: 'An old lesson',
      replaces: ['2026-12-10-an-old-lesson'],
    };
    draft(options.outbox, refiled);
    expect(publish(options).held).toEqual([]);
    expect(git(options, 'show', 'main:2026-12.md')).toBe(`# 2026-12\n\n${renderEntry(CLEAN)}`);
    expect(git(options, 'show', 'main:2026-11.md')).toBe(`# 2026-11\n\n${renderEntry(refiled)}`);
    expect(git(options, 'show', 'main:areas/README.md')).not.toContain('first shape');
  });

  it.each([
    [
      'a Replaces id that names no published entry',
      { ...CLEAN, span: 'week' as const, title: 'A merged lesson', replaces: ['2026-01-01-nothing-here'] },
      [{ entry: 'stale-review.md', field: 'replaces', rule: 'replaces-unknown' }],
    ],
    [
      'an entry whose id is taken by a different published entry',
      { ...CLEAN, apply: 'A different rule under the same title.' },
      [{ entry: 'stale-review.md', field: 'title', rule: 'duplicate-id' }],
    ],
  ])('holds %s and pushes nothing', (_label, entry, held) => {
    const options = setup();
    arm(options);
    seedRemote(options, 'main', (dir) => fs.writeFileSync(path.join(dir, '2026-12.md'), `# 2026-12\n\n${renderEntry(CLEAN)}`));
    draft(options.outbox, entry);
    const result = publish(options);
    expect(result).toMatchObject({ published: [], held });
    expect(git(options, 'rev-list', '--count', 'main').trim()).toBe('1');
  });

  it('holds a Replaces id that two published first-shape entries share', () => {
    const options = setup();
    arm(options);
    const legacy = (lesson: string) =>
      `## 2026-12-10 · day · An old lesson\n\n**What happened:** a.\n\n**What changed:** b.\n\n**Lesson:** ${lesson}\n`;
    seedRemote(options, 'main', (dir) =>
      fs.writeFileSync(path.join(dir, '2026-12.md'), `# 2026-12\n\n${legacy('c.')}\n${legacy('d.')}`),
    );
    draft(options.outbox, { ...CLEAN, span: 'week', replaces: ['2026-12-10-an-old-lesson'] });
    expect(publish(options)).toMatchObject({
      published: [],
      held: [{ entry: 'stale-review.md', field: 'replaces', rule: 'replaces-ambiguous' }],
    });
    expect(git(options, 'rev-list', '--count', 'main').trim()).toBe('1');
  });

  it('keeps every replaced id, so a stale copy stays held after its replacement is itself replaced', () => {
    const options = setup();
    arm(options);
    draft(options.outbox, CLEAN);
    publish(options);
    fs.rmSync(path.join(options.outbox, CLEAN.name));
    const second: Entry = { ...CLEAN, name: 'second.md', span: 'week', title: 'Second', replaces: [entryId(CLEAN.date, CLEAN.title)] };
    draft(options.outbox, second);
    publish(options);
    fs.rmSync(path.join(options.outbox, second.name));
    const third: Entry = { ...CLEAN, name: 'third.md', span: 'week', title: 'Third', replaces: [entryId(second.date, second.title)] };
    draft(options.outbox, third);
    publish(options);
    expect(git(options, 'show', 'main:areas/replaced-ids.txt')).toBe(
      `${entryId(CLEAN.date, CLEAN.title)}\n${entryId(second.date, second.title)}\n`,
    );
    draft(options.outbox, CLEAN);
    expect(publish(options).held).toEqual([{ entry: 'stale-review.md', field: 'title', rule: 'replaced' }]);
    expect(git(options, 'show', 'main:2026-12.md')).toBe(`# 2026-12\n\n${renderEntry(third)}`);
  });

  it('holds a backfill entry that arrives through the outbox', () => {
    const options = setup();
    draft(options.outbox, { ...CLEAN, span: 'backfill' });
    expect(publish(options).held).toEqual([{ entry: 'stale-review.md', rule: 'format' }]);
  });

  it('holds a stale copy of a replaced entry instead of publishing it again', () => {
    const options = setup();
    arm(options);
    draft(options.outbox, CLEAN);
    publish(options);
    const merged: Entry = {
      ...CLEAN,
      name: 'merged.md',
      span: 'week',
      title: 'Approvals must name the commit they read',
      replaces: [entryId(CLEAN.date, CLEAN.title)],
    };
    draft(options.outbox, merged);
    expect(publish(options).held).toEqual([]);
    expect(publish(options)).toMatchObject({
      published: [],
      held: [{ entry: 'stale-review.md', field: 'title', rule: 'replaced' }],
    });
    expect(git(options, 'show', 'main:2026-12.md')).toBe(`# 2026-12\n\n${renderEntry(merged)}`);
    expect(git(options, 'rev-list', '--count', 'main').trim()).toBe('2');
  });

  it.each([
    ['a heading someone wrote by hand', '## a heading someone wrote by hand\n'],
    [
      'a first-shape entry with an empty paragraph',
      '## 2026-12-10 · day · Old\n\n**What happened:** \n\n**What changed:** b.\n\n**Lesson:** c.\n',
    ],
    [
      'a first-shape entry with trailing space in a paragraph',
      '## 2026-12-10 · day · Old\n\n**What happened:** a. \n\n**What changed:** b.\n\n**Lesson:** c.\n',
    ],
  ])('refuses a month file holding %s', (_label, block) => {
    const options = setup();
    arm(options);
    seedRemote(options, 'main', (dir) => fs.writeFileSync(path.join(dir, '2026-12.md'), `# 2026-12\n\n${block}`));
    draft(options.outbox, CLEAN);
    expect(() => publish(options)).toThrow(/neither known shape/);
    expect(git(options, 'rev-list', '--count', 'main').trim()).toBe('1');
  });

  it('writes a dry run from a host folder without pushing or recording status, even when armed', () => {
    const options = setup();
    arm(options);
    const entriesDir = path.join(tempDir(), 'backfill');
    fs.mkdirSync(entriesDir);
    draft(entriesDir, CLEAN);
    const dryRunDir = path.join(tempDir(), 'dry-run');
    const result = publish({ ...options, entriesDir, dryRunDir });
    expect(result).toMatchObject({ published: [], held: [], dryRun: { dir: dryRunDir } });
    expect(result.dryRun?.changed).toEqual(expect.arrayContaining(['2026-12.md', 'areas/README.md']));
    expect(fs.readFileSync(path.join(dryRunDir, '2026-12.md'), 'utf8')).toBe(`# 2026-12\n\n${renderEntry(CLEAN)}`);
    expect(fs.readFileSync(path.join(dryRunDir, 'areas', 'review-loop.md'), 'utf8')).toContain(renderEntry(CLEAN));
    expect(remoteRefs(options)).toEqual([]);
    expect(fs.existsSync(path.join(options.stateDir, 'status.json'))).toBe(false);
  });

  it('writes a dry-run preview when every entry is already published', () => {
    const options = setup();
    seedRemote(options, 'main', (dir) => fs.writeFileSync(path.join(dir, '2026-12.md'), `# 2026-12\n\n${renderEntry(CLEAN)}`));
    draft(options.outbox, CLEAN);
    const dryRunDir = path.join(tempDir(), 'dry-run');
    expect(publish({ ...options, dryRunDir }).dryRun).toEqual({ dir: dryRunDir, changed: [] });
    expect(fs.readFileSync(path.join(dryRunDir, '2026-12.md'), 'utf8')).toBe(`# 2026-12\n\n${renderEntry(CLEAN)}`);
  });

  it('refuses a dry-run folder inside the state folder, and a folder named armed does not arm', () => {
    const options = setup();
    draft(options.outbox, CLEAN);
    fs.mkdirSync(options.stateDir, { recursive: true });
    const alias = path.join(tempDir(), 'alias');
    fs.symlinkSync(options.stateDir, alias);
    for (const dryRunDir of [path.join(options.stateDir, 'armed'), path.join(options.stateDir, '..preview'), path.join(alias, 'armed')]) {
      expect(() => publish({ ...options, dryRunDir })).toThrow(/outside/);
    }
    fs.mkdirSync(path.join(options.stateDir, 'armed'), { recursive: true });
    expect(publish(options)).toMatchObject({ armed: false, published: [] });
    expect(remoteRefs(options)).toEqual([]);
  });

  it('passes the configured harvest sources to the agent', () => {
    const options = setup();
    expect(publish(options).harvest.sources).toEqual(options.harvestSources);
  });

  it('publishes nothing while any entry is held, and returns no text for the held one', () => {
    const options = setup();
    arm(options);
    draft(options.outbox, CLEAN);
    draft(options.outbox, { ...withField('failure', 'The job log printed ghp_FIXTUREfixtureFIXTUREfixture01 in full.'), name: 'bad.md' });
    const result = publish(options);
    expect(result.published).toEqual([]);
    expect(result.held).toEqual([{ entry: 'bad.md', field: 'failure', rule: 'credential', detail: 'token shape' }]);
    expect(result.waiting.map((entry) => entry.name)).toEqual(['stale-review.md']);
    expect(JSON.stringify(result)).not.toContain('ghp_FIXTURE');
    expect(remoteRefs(options)).toEqual([]);
  });

  it('refuses to push to a log repository that is not private, and asks only when about to push', () => {
    for (const visibility of ['public', 'internal', 'unknown', '']) {
      const options = setup();
      const asked = vi.fn(() => visibility);
      draft(options.outbox, CLEAN);
      publish({ ...options, visibility: asked });
      expect(asked).not.toHaveBeenCalled();
      arm(options);
      expect(() => publish({ ...options, visibility: asked })).toThrow(/not private/);
      expect(asked).toHaveBeenCalledWith(options.remote);
      expect(remoteRefs(options)).toEqual([]);
    }
  });

  it('refuses a workgroup source the registry lacks', () => {
    const options = setup();
    expect(() => publish({ ...options, harvestSources: [{ workgroup: 'no-such-workgroup', records: ['memory'] }] })).toThrow(
      /no-such-workgroup/,
    );
  });

  describe('host memory bundle', () => {
    const NOW = Date.parse('2026-12-18T12:00:00Z');
    const HOUR = 60 * 60 * 1000;

    function notes(): string {
      const dir = tempDir();
      return dir;
    }

    function note(dir: string, name: string, text: string, ageHours: number): void {
      fs.writeFileSync(path.join(dir, name), text);
      const at = new Date(NOW - ageHours * HOUR);
      fs.utimesSync(path.join(dir, name), at, at);
    }

    function withMemory(dir: string, records: Array<'feedback' | 'project' | 'hub'> = ['feedback', 'project']): Setup {
      return { ...setup(), harvestSources: [{ hostMemory: dir, records }], now: () => NOW };
    }

    it('hands in the named kinds changed since the last fire, oldest first, and only once', () => {
      const dir = notes();
      note(dir, 'project_b.md', 'A project note.', 2);
      note(dir, 'feedback_a.md', 'Rule. The token was ghp_FIXTUREfixtureFIXTUREfixture01.', 5);
      note(dir, 'reference_c.md', 'Not a named kind.', 1);
      note(dir, 'MEMORY.md', 'The index.', 1);
      note(dir, 'feedback_old.md', 'Older than the first lookback.', 72);
      fs.symlinkSync(path.join(dir, 'project_b.md'), path.join(dir, 'feedback_link.md'));
      const options = withMemory(dir);
      const first = publish(options);
      expect(first.harvest.sources).toEqual([{ hostMemory: 'harvest.bundle', records: ['feedback', 'project'] }]);
      expect(first.harvest.bundle?.files.map((file) => file.name)).toEqual(['project_b.md']);
      expect(first.harvest.bundle?.withheld).toEqual(['feedback_a.md']);
      expect(first.harvest.bundle?.remaining).toBe(0);
      expect(fs.readFileSync(path.join(options.stateDir, 'status.json'), 'utf8')).not.toContain('A project note.');
      expect(publish(options).harvest.bundle).toEqual({ files: [], withheld: [], remaining: 0 });
      note(dir, 'feedback_a.md', 'Rule, revised.', 0);
      expect(publish(options).harvest.bundle?.files.map((file) => [file.name, file.text])).toEqual([
        ['feedback_a.md', 'Rule, revised.'],
      ]);
    });

    it('caps a bundle, truncates a long note, and carries the rest to the next fire', () => {
      const dir = notes();
      for (let index = 0; index < 20; index++) note(dir, `feedback_n${String(index).padStart(2, '0')}.md`, 'x'.repeat(15 * 1024), 30 - index);
      note(dir, 'project_long.md', 'y'.repeat(40 * 1024), 0);
      const options = withMemory(dir);
      const first = publish(options).harvest.bundle!;
      const second = publish(options).harvest.bundle!;
      expect(first.files.length).toBeGreaterThan(0);
      expect(first.remaining).toBe(21 - first.files.length);
      expect([...first.files, ...second.files].map((file) => file.name)).toEqual([
        ...Array.from({ length: 20 }, (_, index) => `feedback_n${String(index).padStart(2, '0')}.md`),
        'project_long.md',
      ]);
      expect(second.remaining).toBe(0);
      expect(second.files.at(-1)).toMatchObject({ name: 'project_long.md', truncated: true });
      expect(second.files.at(-1)!.text.length).toBe(16 * 1024);
      for (const bundle of [first, second]) expect(Buffer.byteLength(JSON.stringify(bundle.files))).toBeLessThanOrEqual(192 * 1024);
    });

    it('withholds a note holding a credential, even past the cut', () => {
      const dir = notes();
      note(dir, 'feedback_cut.md', `${'x'.repeat(16 * 1024 - 14)} sk-ant-FIXTUREfixtureFIXTUREfixture01 tail`, 1);
      const bundle = publish(withMemory(dir)).harvest.bundle!;
      expect(bundle).toEqual({ files: [], withheld: ['feedback_cut.md'], remaining: 0 });
    });

    it('withholds every credential shape the shared scrubber knows, and hands none of it in', () => {
      const dir = notes();
      SECRET_SHAPES.forEach((shape, index) => note(dir, `feedback_s${String(index).padStart(2, '0')}.md`, `A rule.\n${shape.text}\n`, 3));
      note(dir, 'feedback_clean.md', 'A rule with nothing secret in it.', 2);
      const result = publish(withMemory(dir));
      expect(result.harvest.bundle?.files.map((file) => file.name)).toEqual(['feedback_clean.md']);
      expect(result.harvest.bundle?.withheld).toHaveLength(SECRET_SHAPES.length);
      const wake = JSON.stringify(result);
      for (const shape of SECRET_SHAPES) expect(wake).not.toContain(shape.secret);
    });

    it('withholds a note holding a value from the host env file', () => {
      const dir = notes();
      registerSecrets({ FIXTURE_SERVICE_KEY: 'opaque-value-without-a-known-shape' });
      try {
        note(dir, 'feedback_env.md', 'The service key opaque-value-without-a-known-shape leaked here.', 1);
        expect(publish(withMemory(dir)).harvest.bundle?.withheld).toEqual(['feedback_env.md']);
      } finally {
        _clearSecretsForTest();
      }
    });

    it('registers the host env file values, and hands in no bundle when the file cannot be read', () => {
      const dir = notes();
      const envDir = tempDir();
      const envFile = path.join(envDir, '.env');
      fs.writeFileSync(envFile, 'FIXTURE_SERVICE_TOKEN=opaque-env-value-without-a-shape\n');
      try {
        note(dir, 'feedback_env.md', 'It leaked opaque-env-value-without-a-shape here.', 2);
        note(dir, 'feedback_ok.md', 'A rule.', 1);
        const read = publish({ ...withMemory(dir), envFile }).harvest.bundle;
        expect(read).toMatchObject({ withheld: ['feedback_env.md'] });
        expect(read?.files.map((file) => file.name)).toEqual(['feedback_ok.md']);
      } finally {
        _clearSecretsForTest();
      }
      const missing = { ...withMemory(dir), envFile: path.join(envDir, 'absent.env') };
      const result = publish(missing);
      expect(result.harvest.bundle).toBeUndefined();
      expect(result.harvest.bundleError).toMatch(/env file could not be read \(ENOENT\); no notes were handed in/);
      expect(JSON.parse(fs.readFileSync(path.join(missing.stateDir, 'status.json'), 'utf8')).harvest.bundleError).toMatch(/ENOENT/);
      expect(fs.existsSync(path.join(missing.stateDir, 'bundle-cursor.json'))).toBe(false);
    });

    it('hands in no bundle and keeps the cursor when the secret check fails', () => {
      const dir = notes();
      note(dir, 'feedback_a.md', 'A rule.', 2);
      note(dir, 'feedback_b.md', 'SCRUBBER-FAULT-FIXTURE', 1);
      const options = withMemory(dir);
      const failed = publish(options).harvest;
      expect(failed.bundle).toBeUndefined();
      expect(failed.bundleError).toMatch(/no notes were handed in/);
      fs.writeFileSync(path.join(dir, 'feedback_b.md'), 'Fixed.');
      fs.utimesSync(path.join(dir, 'feedback_b.md'), new Date(NOW - HOUR), new Date(NOW - HOUR));
      expect(publish(options).harvest.bundle?.files.map((file) => file.name)).toEqual(['feedback_a.md', 'feedback_b.md']);
    });

    it('moves the cursor only when the caller commits it, after the status is written', () => {
      const dir = notes();
      note(dir, 'feedback_a.md', 'A rule.', 1);
      const options = { ...withMemory(dir), deferBundleCursor: true };
      const first = publish(options);
      expect(fs.existsSync(path.join(options.stateDir, 'status.json'))).toBe(true);
      expect(fs.existsSync(path.join(options.stateDir, 'bundle-cursor.json'))).toBe(false);
      expect(JSON.stringify(first)).not.toContain('commitBundleCursor');
      expect(publish(options).harvest.bundle?.files.map((file) => file.name)).toEqual(['feedback_a.md']);
      publish(options).commitBundleCursor?.();
      expect(publish(options).harvest.bundle?.files).toEqual([]);
    });

    it('hands the same notes in again after a fire that failed', () => {
      const dir = notes();
      note(dir, 'feedback_a.md', 'A rule.', 1);
      const options = withMemory(dir);
      arm(options);
      draft(options.outbox, CLEAN);
      expect(() => publish({ ...options, visibility: () => 'public' })).toThrow(/not private/);
      expect(publish(options).harvest.bundle?.files.map((file) => file.name)).toEqual(['feedback_a.md']);
    });

    it('builds no bundle for a host folder run', () => {
      const dir = notes();
      note(dir, 'feedback_a.md', 'A rule.', 1);
      const options = withMemory(dir);
      const entries = tempDir();
      draft(entries, CLEAN);
      const result = publish({ ...options, groupDir: undefined, entriesDir: entries, dryRunDir: path.join(tempDir(), 'dry') });
      expect(result.harvest.bundle).toBeUndefined();
    });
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
    const decoy = { ...withField('apply', 'Read only what you opened.'), name: 'first.md' };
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

describe('outbound', () => {
  const NAMED = { ...withField('failure', 'The Quillfeather Provisions rollup double counted refunds.'), title: 'A rollup double counted refunds' };

  function logRepo(...entries: Entry[]): string {
    const dir = tempDir();
    fs.writeFileSync(
      path.join(dir, '2026-12.md'),
      `# 2026-12\n${entries.map(({ name: _name, ...fields }) => `\n${renderEntry(fields)}`).join('')}`,
    );
    return dir;
  }

  it('writes entries that pass the public tier to a new folder, named by id, without touching the log', () => {
    const repo = logRepo(CLEAN, NAMED);
    const before = fs.readFileSync(path.join(repo, '2026-12.md'), 'utf8');
    const out = path.join(tempDir(), 'out');
    const id = entryId(CLEAN.date, CLEAN.title);
    expect(releaseOutbound(loadFromLogRepo(repo, [id]), [], fixtureInstall(), out)).toEqual({ passed: [id], held: [] });
    expect(fs.readFileSync(path.join(out, `${id}.md`), 'utf8')).toBe(renderEntry(CLEAN));
    expect(fs.readFileSync(path.join(repo, '2026-12.md'), 'utf8')).toBe(before);
  });

  it('holds an entry the private tier allowed and writes nothing while anything is held', () => {
    const repo = logRepo(CLEAN, NAMED);
    const out = path.join(tempDir(), 'out');
    const ids = [entryId(CLEAN.date, CLEAN.title), entryId(NAMED.date, NAMED.title)];
    const result = releaseOutbound(loadFromLogRepo(repo, ids), [], fixtureInstall(), out);
    expect(result.passed).toEqual([]);
    expect(result.held).toEqual(
      expect.arrayContaining([{ entry: `${ids[1]}.md`, field: 'failure', rule: 'private-name' }]),
    );
    expect(result.held.every((finding) => finding.entry === `${ids[1]}.md`)).toBe(true);
    expect(fs.existsSync(out)).toBe(false);
  });

  it('drops a Replaces line, whose ids are private titles, and refuses a token shape', () => {
    const merged: Entry = { ...CLEAN, span: 'week', replaces: ['2026-12-01-quillfeather-provisions-rollup-broke'] };
    const out = path.join(tempDir(), 'out');
    const id = entryId(CLEAN.date, CLEAN.title);
    expect(releaseOutbound([merged], [], fixtureInstall(), out).passed).toEqual([id]);
    expect(fs.readFileSync(path.join(out, `${id}.md`), 'utf8')).not.toContain('Replaces');
    const leaked = withField('fix', 'Rotate a key like sk-ant-FIXTUREfixtureFIXTUREfixture01 at once.');
    expect(releaseOutbound([leaked], [], fixtureInstall(), path.join(tempDir(), 'out')).held).toContainEqual({
      entry: CLEAN.name,
      field: 'fix',
      rule: 'credential',
    });
  });

  it('refuses an id the log does not hold, and an output folder that already exists', () => {
    const repo = logRepo(CLEAN);
    expect(() => loadFromLogRepo(repo, ['2026-12-16-no-such-lesson'])).toThrow(/no such entry/);
    const out = tempDir();
    expect(() =>
      releaseOutbound(loadFromLogRepo(repo, [entryId(CLEAN.date, CLEAN.title)]), [], fixtureInstall(), out),
    ).toThrow();
  });

  it('holds a rewritten draft that is not the entry template, and a file that is not an entry', () => {
    const drafts = tempDir();
    const { name: _name, ...fields } = CLEAN;
    fs.writeFileSync(path.join(drafts, 'good.md'), renderEntry(fields));
    fs.writeFileSync(path.join(drafts, 'loose.md'), 'A lesson in free prose.\n');
    fs.writeFileSync(path.join(drafts, 'Notes.txt'), 'scratch\n');
    const loaded = loadFromEntryFiles(drafts);
    expect(loaded.entries.map((entry) => entry.name)).toEqual(['good.md']);
    expect(loaded.held).toEqual([
      { entry: 'Notes.txt', rule: 'format' },
      { entry: 'loose.md', rule: 'format' },
    ]);
    const out = path.join(tempDir(), 'out');
    expect(releaseOutbound(loaded.entries, loaded.held, fixtureInstall(), out).passed).toEqual([]);
    expect(fs.existsSync(out)).toBe(false);
  });

  it('refuses an output folder inside the entries it reads', () => {
    const repo = logRepo(CLEAN);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(outboundMain(['--out', path.join(repo, 'out'), '--log-repo', repo, '--ids', entryId(CLEAN.date, CLEAN.title)])).toBe(1);
    expect(stderr.mock.calls.join('')).toMatch(/outside the entries/);
    stderr.mockRestore();
    expect(fs.existsSync(path.join(repo, 'out'))).toBe(false);
  });
});

describe('loadHarvestSources', () => {
  function sourcesFile(content: unknown): string {
    const file = path.join(tempDir(), 'sources.json');
    fs.writeFileSync(file, JSON.stringify(content));
    return file;
  }

  it('reads one source per entry, of each kind', () => {
    const sources = [
      { repository: 'example-org/agent-host', records: ['merged-pull-requests', 'skill-history'] },
      { workgroup: 'example-retail', records: ['memory', 'analytics-verify', 'review-notes'] },
      { hostMemory: '/srv/example/memory', records: ['feedback', 'project', 'hub'] },
    ];
    expect(loadHarvestSources(sourcesFile({ sources }))).toEqual(sources);
  });

  it.each([
    ['an empty list', { sources: [] }],
    ['an unknown record kind', { sources: [{ repository: 'example-org/agent-host', records: ['chat-history'] }] }],
    ['a repository that is not owner/name', { sources: [{ repository: 'agent-host', records: ['closed-issues'] }] }],
    ['a workgroup with a repository record', { sources: [{ workgroup: 'example-retail', records: ['merged-pull-requests'] }] }],
    ['a workgroup id that is a path', { sources: [{ workgroup: '../example-retail', records: ['memory'] }] }],
    ['a relative host memory folder', { sources: [{ hostMemory: 'memory', records: ['feedback'] }] }],
    ['a host memory folder with dot segments', { sources: [{ hostMemory: '/srv/example/../memory', records: ['feedback'] }] }],
    [
      'two kinds in one source',
      { sources: [{ repository: 'example-org/agent-host', workgroup: 'example-retail', records: ['review-notes'] }] },
    ],
    ['an extra key', { sources: [{ workgroup: 'example-retail', records: ['memory'], path: '/srv' }] }],
    ['a repeated record', { sources: [{ workgroup: 'example-retail', records: ['memory', 'memory'] }] }],
    [
      'two host memory sources',
      {
        sources: [
          { hostMemory: '/srv/a', records: ['feedback'] },
          { hostMemory: '/srv/b', records: ['hub'] },
        ],
      },
    ],
  ])('refuses %s', (_label, content) => {
    expect(() => loadHarvestSources(sourcesFile(content))).toThrow();
  });

  it('refuses a missing file', () => {
    expect(() => loadHarvestSources(path.join(tempDir(), 'absent.json'))).toThrow();
  });
});
