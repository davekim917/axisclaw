import { Database } from 'bun:sqlite';
import { expect, it } from 'bun:test';
import { installChargeSource, recoverCharges } from './opencode2-charge-source.js';

function fixture() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE session_v2 (
    id TEXT PRIMARY KEY, parent_id TEXT, cost REAL NOT NULL DEFAULT 0,
    tokens_input INTEGER NOT NULL DEFAULT 0, tokens_output INTEGER NOT NULL DEFAULT 0,
    tokens_reasoning INTEGER NOT NULL DEFAULT 0, tokens_cache_read INTEGER NOT NULL DEFAULT 0,
    tokens_cache_write INTEGER NOT NULL DEFAULT 0
  );
  INSERT INTO session_v2 (id,cost,tokens_input) VALUES ('parent', 1.5, 300);`);
  installChargeSource(db);
  return db;
}

it('excludes the initial balance, keeps identical increments distinct, and never rebooks the total', () => {
  using db = fixture();
  expect(recoverCharges(db, 'parent')).toEqual([]);
  const add = db.prepare("UPDATE session_v2 SET cost=cost+0.125, tokens_input=tokens_input+7 WHERE id='parent'");
  add.run();
  const first = recoverCharges(db, 'parent');
  installChargeSource(db);
  add.run();
  const rows = recoverCharges(db, 'parent');
  expect(rows).toHaveLength(2);
  expect(rows[0]).toEqual(first[0]);
  expect(rows[1].id).not.toEqual(rows[0].id);
  expect(rows.map((r) => r.usage)).toEqual(
    Array(2).fill({ input: 7, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0.125 }),
  );
  expect(recoverCharges(db, 'parent')).toEqual(rows);
});

it('isolates child spend and represents a counter write without measured usage explicitly', () => {
  using db = fixture();
  db.exec(`INSERT INTO session_v2 (id,parent_id) VALUES ('child','parent');
    UPDATE session_v2 SET cost=cost WHERE id='child';
    UPDATE session_v2 SET tokens_output=11 WHERE id='child';`);
  expect(recoverCharges(db, 'child')).toMatchObject([
    { parentID: 'parent', usage: null },
    { parentID: 'parent', usage: { output: 11 } },
  ]);
  expect(recoverCharges(db, 'parent')).toEqual([]);
});

it('rolls back a failed write with its charge and records the retry only once', () => {
  using db = fixture();
  db.exec(`CREATE TRIGGER refuse_charge BEFORE INSERT ON nanoclaw_oc2_usage_v1
    BEGIN SELECT RAISE(ABORT, 'charge write failed'); END`);
  expect(() => db.exec('UPDATE session_v2 SET tokens_input=404')).toThrow('charge write failed');
  expect(db.prepare('SELECT tokens_input FROM session_v2').get()).toEqual({ tokens_input: 300 });
  db.exec('DROP TRIGGER refuse_charge');
  db.exec('BEGIN; UPDATE session_v2 SET tokens_input=404;');
  expect(() => recoverCharges(db, 'parent')).toThrow('committed snapshot');
  db.exec('ROLLBACK');
  expect(recoverCharges(db, 'parent')).toEqual([]);
  db.exec('UPDATE session_v2 SET tokens_input=404');
  expect(recoverCharges(db, 'parent')).toMatchObject([{ usage: { input: 104 } }]);
});

it('refuses missing evidence on reinstall or replay', () => {
  using db = fixture();
  db.exec('DROP TRIGGER nanoclaw_oc2_usage_v1_change; UPDATE session_v2 SET tokens_input=400');
  expect(() => installChargeSource(db)).toThrow('changed');
  expect(() => recoverCharges(db, 'parent')).toThrow('changed');
});

it('rejects a missing change between commits, a missing tail, or a reset', () => {
  using db = fixture();
  db.exec(
    'UPDATE session_v2 SET tokens_input=400; UPDATE session_v2 SET tokens_input=500; DELETE FROM nanoclaw_oc2_usage_v1 WHERE seq=2',
  );
  expect(() => recoverCharges(db, 'parent')).toThrow('Discontinuous');
  db.exec('DELETE FROM nanoclaw_oc2_usage_v1 WHERE seq=3');
  expect(() => recoverCharges(db, 'parent')).toThrow('reconcile');
  using reset = fixture();
  reset.exec('UPDATE session_v2 SET tokens_input=1');
  expect(() => recoverCharges(reset, 'parent')).toThrow('Discontinuous');
});
