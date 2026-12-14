import { Database } from 'bun:sqlite';
import { expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { openCode2ChargeSource } from './opencode2-charge-source.js';

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc2-usage-'));
  const file = path.join(dir, 'opencode.db');
  const provider = new Database(file);
  provider.exec('PRAGMA journal_mode=WAL');
  const journal = new Database(path.join(dir, 'outbound.db'));
  provider.exec(`CREATE TABLE session_v2 (
    id TEXT PRIMARY KEY, parent_id TEXT, cost REAL NOT NULL DEFAULT 0,
    tokens_input INTEGER NOT NULL DEFAULT 0, tokens_output INTEGER NOT NULL DEFAULT 0,
    tokens_reasoning INTEGER NOT NULL DEFAULT 0, tokens_cache_read INTEGER NOT NULL DEFAULT 0,
    tokens_cache_write INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE session_message(id TEXT PRIMARY KEY,session_id TEXT,seq INTEGER,type TEXT,data TEXT);
  INSERT INTO session_v2 (id,cost,tokens_input) VALUES ('parent', 1.5, 300);
  INSERT INTO session_v2 (id,parent_id) VALUES ('child','parent');`);
  const source = openCode2ChargeSource(file, journal);
  function step(id: string, seq: number, input: number | null, session = 'parent', cost = 0.125) {
    const data = JSON.stringify({
      model: { providerID: 'sample', id: 'blue' },
      time: { completed: Date.now() },
      ...(input === null ? {} : { tokens: { input, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, cost }),
    });
    provider.transaction(() => {
      provider.prepare("INSERT INTO session_message VALUES(?,?,?,'assistant',?)").run(id, session, seq, data);
      if (input !== null)
        provider
          .prepare('UPDATE session_v2 SET tokens_input=tokens_input+?, cost=cost+? WHERE id=?')
          .run(input, cost, session);
    })();
  }
  return {
    file,
    provider,
    journal,
    source,
    step,
    [Symbol.dispose]() {
      journal.close();
      provider.close();
      fs.rmSync(dir, { force: true, recursive: true });
    },
  };
}

it('enrolls only unused roots and refuses to replace lost history on resume', () => {
  using f = fixture();
  expect(() => f.source.enroll('child')).toThrow('unused OpenCode root');
  expect(() => f.source.enroll('parent')).toThrow('unused OpenCode root');
  f.provider.exec("UPDATE session_v2 SET cost=0, tokens_input=0 WHERE id='parent'");
  f.source.enroll('parent');
  expect(() => f.source.enroll('parent')).toThrow('already enrolled');
  f.step('empty', 1, null);
  using lost = new Database(':memory:');
  const afterLoss = openCode2ChargeSource(f.file, lost);
  expect(() => afterLoss.recover('parent')).toThrow('Missing OpenCode usage baseline');
  expect(() => afterLoss.enroll('parent')).toThrow('unused OpenCode root');
  expect(lost.prepare('SELECT * FROM opencode2_usage_checkpoint').all()).toEqual([]);
  expect(f.source.recover('parent')).toMatchObject([{ id: 'empty', usage: null }]);
});

it('recovers a step rounded down by SQLite addition and advances the checkpoint', () => {
  using f = fixture();
  f.provider.exec("UPDATE session_v2 SET cost=0.3 WHERE id='parent'");
  f.source.baseline('parent');
  f.step('first', 1, 7, 'parent', 0.6);
  const rows = f.source.recover('parent');
  const provider = { beforeUsd: '0.3', afterUsd: '0.8999999999999999' };
  expect(rows).toMatchObject([
    { kind: 'step', id: 'first', usage: { costUsd: '0.6' }, provider },
    { kind: 'rounding', usage: { costUsd: '0' }, remainderUsd: '-0.0000000000000001', provider },
  ]);
  expect(f.source.recover('parent')).toEqual(rows);
});

it.each([0, 1])('records upward rounding with %i auxiliary tokens across reopen', (extra) => {
  using f = fixture();
  f.provider.exec("UPDATE session_v2 SET cost=1 WHERE id='parent'");
  f.source.baseline('parent');
  f.step('first', 1, 7, 'parent', 1);
  f.provider.prepare("UPDATE session_v2 SET cost=2.000000000000001, tokens_output=? WHERE id='parent'").run(extra);
  const rows = f.source.recover('parent');
  expect(rows).toHaveLength(2);
  expect(rows[1]).toMatchObject({
    kind: 'rounding',
    model: null,
    usage: { output: extra, costUsd: '0' },
    provider: { beforeUsd: '1', afterUsd: '2.000000000000001' },
    stepCosts: [{ id: 'first', costUsd: '1' }],
    remainderUsd: '0.000000000000001',
  });
  using reopened = new Database(f.journal.filename, { create: false, readwrite: true });
  expect(openCode2ChargeSource(f.file, reopened).recover('parent')).toEqual(rows);
});

it('uses the provider balances for the ULP boundary when the expected total rounds up to two', () => {
  using f = fixture();
  f.provider.exec("UPDATE session_v2 SET cost=1.9 WHERE id='parent'");
  f.source.baseline('parent');
  f.step('first', 1, 1, 'parent', 0.099_999_999_999_999_99);
  f.provider.exec("UPDATE session_v2 SET cost=1.9999999999999987 WHERE id='parent'");
  expect(f.source.recover('parent')[1]).toMatchObject({
    kind: 'unresolved',
    remainderUsd: '-0.' + '129'.padStart(17, '0'),
    usage: { costUsd: '0' },
  });
});

it('does not invent a cost-only interval when decimal steps balance exactly', () => {
  using f = fixture();
  f.source.baseline('child');
  f.step('one', 1, 1, 'child', 0.1);
  f.step('two', 2, 1, 'child', 0.2);
  f.provider.exec("UPDATE session_v2 SET cost=0.3 WHERE id='child'");
  expect(f.source.recover('child').map((row) => row.id)).toEqual(['one', 'two']);
});

it('retains the decimal token of a step written in exponent notation', () => {
  using f = fixture();
  f.source.baseline('child');
  f.step('exact', 1, 1, 'child', 1);
  f.provider.exec(`UPDATE session_message SET data=replace(data,'"cost":1','"cost":9.9999999999999999999e-1')`);
  expect(f.source.recover('child')).toMatchObject([
    { kind: 'step', usage: { costUsd: '9.9999999999999999999e-1' } },
    { kind: 'rounding', usage: { costUsd: '0' }, remainderUsd: '0.' + '1'.padStart(20, '0') },
  ]);
});

it.each([
  ['2.000000000000002', 'unattributed', '0.000000000000002'],
  ['1.999999999999998', 'unresolved', '-0.000000000000002'],
  ['2.125', 'unattributed', '0.125'],
  ['0.75', 'unresolved', '-1.25'],
])('journals a total of %s beyond four ULPs as %s and advances', (total, kind, remainderUsd) => {
  using f = fixture();
  f.provider.exec("UPDATE session_v2 SET cost=1 WHERE id='parent'");
  f.source.baseline('parent');
  f.step('first', 1, 1, 'parent', 1);
  f.provider.prepare("UPDATE session_v2 SET cost=? WHERE id='parent'").run(total);
  const rows = f.source.recover('parent');
  expect(rows).toMatchObject([
    { kind: 'step', id: 'first', usage: { costUsd: '1' } },
    {
      kind,
      provider: { beforeUsd: '1', afterUsd: total },
      stepCosts: [{ id: 'first', costUsd: '1' }],
      remainderUsd,
      usage: { costUsd: kind === 'unattributed' ? remainderUsd : '0' },
    },
  ]);
  using reopened = new Database(f.journal.filename, { create: false, readwrite: true });
  const source = openCode2ChargeSource(f.file, reopened);
  expect(source.recover('parent')).toEqual(rows);
  f.step('second', 2, 1, 'parent', 0);
  expect(source.recover('parent')).toMatchObject([
    ...rows,
    { id: 'second', provider: { beforeUsd: total, afterUsd: total } },
  ]);
});

it('keeps provider commits across failed accounting writes and replays each native step once', () => {
  using f = fixture();
  f.step('prior', 1, 3);
  f.source.baseline('parent');
  f.journal.exec(`CREATE TRIGGER refuse_checkpoint BEFORE UPDATE ON opencode2_usage_checkpoint
    BEGIN SELECT RAISE(ABORT,'checkpoint failed'); END`);
  f.step('first', 2, 7);
  expect(() => f.source.recover('parent')).toThrow('checkpoint failed');
  expect(f.journal.prepare('SELECT * FROM opencode2_usage_journal').all()).toEqual([]);
  f.step('second', 3, 7);
  expect(f.provider.prepare("SELECT tokens_input FROM session_v2 WHERE id='parent'").get()).toEqual({
    tokens_input: 317,
  });
  expect(
    f.provider.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'opencode2_%' OR type='trigger'").all(),
  ).toEqual([]);
  f.journal.exec('DROP TRIGGER refuse_checkpoint');
  const reopened = openCode2ChargeSource(f.file, f.journal);
  const rows = reopened.recover('parent');
  expect(rows).toMatchObject([
    { id: 'first', kind: 'step', model: 'sample/blue', usage: { input: 7, costUsd: '0.125' } },
    { id: 'second', kind: 'step', model: 'sample/blue', usage: { input: 7, costUsd: '0.125' } },
  ]);
  reopened.baseline('parent');
  expect(reopened.recover('parent')).toEqual(rows);
});

it('keeps the last checkpoint through a busy journal and recovers once after unlock', () => {
  using f = fixture();
  f.source.baseline('parent');
  f.step('pending', 1, 4);
  f.journal.exec('PRAGMA busy_timeout=0');
  using blocker = new Database(f.journal.filename);
  blocker.exec('BEGIN IMMEDIATE');
  expect(() => f.source.advance('parent')).toThrow(/locked|busy/i);
  blocker.exec('ROLLBACK');
  expect(f.source.advance('parent').map((row) => row.id)).toEqual(['pending']);
  expect(f.source.advance('parent')).toEqual([]);
  expect(f.source.recover('parent').map((row) => row.id)).toEqual(['pending']);
});

it('advances from the indexed boundary without parsing earlier steps or replaying old receipts', () => {
  using f = fixture();
  f.provider.exec('CREATE INDEX step_cursor ON session_message(session_id,type,seq)');
  f.source.baseline('parent');
  f.provider.transaction(() => {
    for (let n = 1; n <= 2000; n++) f.step('step-' + n, n, 1);
  })();
  expect(f.source.advance('parent')).toHaveLength(2000);
  const reopened = openCode2ChargeSource(f.file, f.journal);
  f.provider.exec("UPDATE session_message SET data='invalid' WHERE seq=1");
  f.journal.exec("UPDATE opencode2_usage_journal SET receipt='invalid' WHERE seq=1");
  f.step('next', 2001, 1);
  expect(reopened.advance('parent').map((row) => row.id)).toEqual(['next']);
  expect(reopened.advance('parent')).toEqual([]);
  expect(() => reopened.recover('parent')).toThrow();
  f.provider.exec("DELETE FROM session_message WHERE seq=2001");
  expect(() => reopened.advance('parent')).toThrow('Discontinuous');
});

it('excludes an uncommitted provider step, preserves missing usage and separates unassigned balances', () => {
  using f = fixture();
  f.source.baseline('child');
  f.provider.exec('BEGIN');
  f.step('pending', 1, 2, 'child');
  expect(f.source.recover('child')).toEqual([]);
  f.provider.exec('ROLLBACK');
  f.step('missing', 1, null, 'child');
  f.provider.exec(
    "UPDATE session_v2 SET tokens_output=11 WHERE id='child'; UPDATE session_v2 SET tokens_output=13 WHERE id='child'",
  );
  const rows = f.source.recover('child');
  expect(rows).toMatchObject([
    { id: 'missing', parentID: 'parent', kind: 'step', usage: null },
    { parentID: 'parent', kind: 'unattributed', model: null, usage: { output: 13 } },
  ]);
  expect(f.source.recover('child')).toEqual(rows);
  expect(() => f.source.recover('parent')).toThrow('baseline');
});

it('refuses the provider database as journal and fails closed on a missing receipt, a reset or a revert', () => {
  using f = fixture();
  expect(() => openCode2ChargeSource(f.file, f.provider)).toThrow('inside OpenCode');
  f.source.baseline('parent');
  f.step('first', 1, 7);
  f.source.recover('parent');
  f.provider.exec("UPDATE session_v2 SET tokens_input=2 WHERE id='parent'");
  expect(() => f.source.recover('parent')).toThrow('decreased');
  f.provider.exec("UPDATE session_v2 SET tokens_input=307 WHERE id='parent'; DELETE FROM session_message");
  expect(() => f.source.recover('parent')).toThrow('Discontinuous');
  f.source.baseline('child');
  f.step('other', 1, 1, 'child');
  f.source.recover('child');
  f.journal.exec("DELETE FROM opencode2_usage_journal WHERE session_id='child'");
  expect(() => f.source.recover('child')).toThrow('Discontinuous');
});

it('does not advance past ignored receipts or account for a step the provider counters do not cover', () => {
  using f = fixture();
  f.source.baseline('parent');
  f.journal.exec(
    'CREATE TRIGGER ignore_write BEFORE INSERT ON opencode2_usage_journal BEGIN SELECT RAISE(IGNORE); END',
  );
  f.step('first', 1, 7);
  expect(() => f.source.recover('parent')).toThrow('skipped');
  f.journal.exec('DROP TRIGGER ignore_write');
  f.provider.exec("UPDATE session_v2 SET tokens_input=301 WHERE id='parent'");
  expect(() => f.source.recover('parent')).toThrow('Invalid OpenCode usage counter');
  f.provider.exec("UPDATE session_v2 SET tokens_input=307 WHERE id='parent'");
  expect(f.source.recover('parent')).toMatchObject([{ id: 'first', usage: { input: 7 } }]);
});
