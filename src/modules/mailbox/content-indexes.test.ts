import fs from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { INBOUND_SCHEMA } from '../../db/schema.js';
import { tryRunWithStorageCleanupClaim } from '../../storage-activity.js';
import { _resetContentIndexPassForTesting, indexLargeInboundDbs } from './content-indexes.js';
import { getLatestTaskEvent } from './ops/reads.js';
import { hasMatchingBootstrapRecall } from './ops/recall.js';
import { migrateMessagesInTable } from './schema.js';

const ROOT = uniqueTmpRoot('content-indexes');
const SESSION = path.join(ROOT, 'group', 'sess-1');
const DB_PATH = path.join(SESSION, 'inbound.db');
const ORIGIN = 'sess-parent';

let seq = 0;
function insert(db: Database.Database, id: string, kind: string, content: string, status = 'completed'): void {
  db.prepare(
    `INSERT INTO messages_in (id, seq, kind, timestamp, status, content) VALUES (?, ?, ?, '2026-06-01T00:00:00.000Z', ?, ?)`,
  ).run(id, (seq += 2), kind, status, content);
}

function withDb<T>(action: (db: Database.Database) => T): T {
  const db = new Database(DB_PATH);
  try {
    return action(db);
  } finally {
    db.close();
  }
}

const indexNames = () =>
  withDb((db) =>
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE name IN ('idx_messages_in_task_origin', 'idx_messages_in_recall_epoch') ORDER BY name",
      )
      .pluck()
      .all(),
  );

const pass = (over: Partial<Parameters<typeof indexLargeInboundDbs>[0]> = {}) =>
  indexLargeInboundDbs({ sessionsRoot: ROOT, isContainerRunning: () => false, minBytes: 1, ...over });

beforeEach(() => {
  _resetContentIndexPassForTesting();
  fs.mkdirSync(SESSION, { recursive: true });
  withDb((db) => {
    db.exec(INBOUND_SCHEMA);
    migrateMessagesInTable(db);
  });
});

afterEach(() => fs.rmSync(ROOT, { recursive: true, force: true }));

describe.each([['without the indexes'], ['with the indexes']])('reads by a value inside content, %s', (label) => {
  const prepare = () => {
    if (label === 'with the indexes') expect(pass()).toBe(1);
  };

  it.each([
    ['names the same origin', JSON.stringify({ originSessionId: ORIGIN }), ORIGIN],
    ['names another origin', JSON.stringify({ originSessionId: 'sess-other' }), null],
    ['sorts below the origin', JSON.stringify({ originSessionId: '!' }), null],
    ['sorts above the origin', JSON.stringify({ originSessionId: 'zzz' }), null],
    ['names no origin', JSON.stringify({ prompt: 'p' }), null],
    ['has a null origin', JSON.stringify({ originSessionId: null }), null],
    ['has an empty origin', JSON.stringify({ originSessionId: '' }), null],
    ['has a number for an origin', JSON.stringify({ originSessionId: 7 }), null],
    ['has a boolean for an origin', JSON.stringify({ originSessionId: true }), null],
    ['has an object for an origin', JSON.stringify({ originSessionId: { id: ORIGIN } }), null],
    ['has a list for an origin', JSON.stringify({ originSessionId: [ORIGIN] }), null],
    ['is not JSON', 'not json', null],
    ['is empty', '', null],
  ])('trusts the newest origin only while an older task row %s', (_label, older, origin) => {
    withDb((db) => insert(db, 't-old', 'task', older));
    prepare();
    withDb((db) => {
      insert(db, 'chat', 'chat', JSON.stringify({ originSessionId: 'sess-other' }));
      insert(db, 't-new', 'task', JSON.stringify({ originSessionId: ORIGIN, prompt: 'newest' }));
      expect(getLatestTaskEvent(db)).toEqual({ originSessionId: origin, prompt: 'newest' });
    });
  });

  it.each([
    ['7', JSON.stringify({ originSessionId: 7 })],
    ['0', JSON.stringify({ prompt: 'no origin' })],
    ['1', JSON.stringify({ originSessionId: true })],
    ['0', 'not json'],
  ])('does not take the origin %j for the older row %j', (origin, older) => {
    withDb((db) => insert(db, 't-old', 'task', older));
    prepare();
    withDb((db) => {
      insert(db, 't-new', 'task', JSON.stringify({ originSessionId: origin }));
      expect(getLatestTaskEvent(db)?.originSessionId).toBeNull();
    });
  });

  it('follows a task row that is rewritten in place', () => {
    withDb((db) => insert(db, 't-old', 'task', JSON.stringify({ originSessionId: ORIGIN })));
    prepare();
    withDb((db) => {
      insert(db, 't-new', 'task', JSON.stringify({ originSessionId: ORIGIN }));
      expect(getLatestTaskEvent(db)?.originSessionId).toBe(ORIGIN);
      db.prepare("UPDATE messages_in SET content = 'broken' WHERE id = 't-old'").run();
      expect(getLatestTaskEvent(db)?.originSessionId).toBeNull();
    });
  });

  it.each([
    ['a full recall of this epoch', {}, 'recall-1', 'completed', true],
    ['one whose turn failed', {}, 'recall-1', 'failed', false],
    ['the recall being written', {}, 'recall-self', 'completed', false],
    ['another provider', { provider: 'codex' }, 'recall-1', 'completed', false],
    ['another epoch', { contextEpoch: 4 }, 'recall-1', 'completed', false],
    ['an epoch written as text', { contextEpoch: '3' }, 'recall-1', 'completed', false],
    ['a recall without the capabilities', { trustedCapabilities: undefined }, 'recall-1', 'completed', false],
    ['another kind of note', { subtype: 'other' }, 'recall-1', 'completed', false],
    ['a system row that is no recall', {}, 'note-1', 'completed', false],
  ])('answers whether the introduction was sent, for %s', (_label, over, id, status, sent) => {
    const recall = {
      subtype: 'recall_context',
      provider: 'claude',
      contextEpoch: 3,
      trustedCapabilities: { services: [] },
      ...over,
    };
    withDb((db) => insert(db, 'recall-broken', 'system', 'not json'));
    prepare();
    withDb((db) => {
      insert(db, id, 'system', JSON.stringify(recall), status);
      expect(hasMatchingBootstrapRecall(db, 'recall-self', 'claude', 3)).toBe(sent);
    });
  });
});

describe('indexLargeInboundDbs', () => {
  /** How the last statement `read` runs finds its rows, and whether it parses any stored content to do so. */
  const plan = (read: (db: Database.Database) => unknown): { rows: string; parsesContent: boolean } =>
    withDb((db) => {
      const statements: string[] = [];
      const prepare = db.prepare.bind(db);
      db.prepare = ((sql: string) => (statements.push(sql), prepare(sql))) as typeof db.prepare;
      read(db);
      const sql = statements.at(-1)!;
      const parameters = Array(sql.split('?').length - 1).fill('x');
      const rows = prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...parameters) as Array<{ detail: string }>;
      const steps = prepare(`EXPLAIN ${sql}`).all(...parameters) as Array<{ opcode: string; p4: string | null }>;
      return {
        rows: rows.map((row) => row.detail).join('\n'),
        parsesContent: steps.some((step) => /Function/.test(step.opcode) && /^json_/.test(step.p4 ?? '')),
      };
    });

  it('gives both reads an index they use', () => {
    withDb((db) => insert(db, 't', 'task', JSON.stringify({ originSessionId: ORIGIN })));
    pass();
    // The old predicate walks this index too, and still parses every row it finds there.
    expect(plan((db) => getLatestTaskEvent(db))).toEqual({
      rows: expect.stringContaining('USING INDEX idx_messages_in_task_origin'),
      parsesContent: false,
    });
    expect(plan((db) => hasMatchingBootstrapRecall(db, null, 'claude', 1)).rows).toContain(
      'SEARCH messages_in USING INDEX idx_messages_in_recall_epoch',
    );
  });

  it('leaves the file as old as it was, since its age says when the session was last used', () => {
    const past = new Date('2026-01-02T03:04:05.000Z');
    fs.utimesSync(DB_PATH, past, past);
    expect(pass()).toBe(1);
    expect(fs.statSync(DB_PATH).mtime).toEqual(past);
  });

  it.each([
    ['a small file', () => pass({ minBytes: 1024 * 1024 * 1024 })],
    ['a session with a running container', () => pass({ isContainerRunning: (id) => id === 'sess-1' })],
    [
      'a session something else has claimed',
      () => {
        let built = -1;
        tryRunWithStorageCleanupClaim(SESSION, () => (built = pass()));
        return built;
      },
    ],
  ])('skips %s', (_label, run) => {
    expect(run()).toBe(0);
    expect(indexNames()).toEqual([]);
  });

  it('goes on after a file it cannot read, and looks again an hour later', () => {
    const broken = path.join(ROOT, 'group', 'sess-0');
    fs.mkdirSync(broken);
    fs.writeFileSync(path.join(broken, 'inbound.db'), 'not a database, and long enough to be read as one');
    const now = Date.parse('2026-06-01T00:00:00.000Z');
    expect(pass({ now })).toBe(1);
    withDb((db) => db.exec('DROP INDEX idx_messages_in_task_origin'));
    expect(pass({ now: now + 59 * 60_000 })).toBe(0);
    expect(pass({ now: now + 60 * 60_000 })).toBe(1);
    expect(indexNames()).toEqual(['idx_messages_in_recall_epoch', 'idx_messages_in_task_origin']);
  });
});
