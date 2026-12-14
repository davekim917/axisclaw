import type { Database } from 'bun:sqlite';

// OpenCode 2.5.1 projects primary and auxiliary spend in the same transaction as the counter update.
// The standalone CLI does not retain the internal events that caused those updates.
const counters = [
  'tokens_input',
  'tokens_output',
  'tokens_reasoning',
  'tokens_cache_read',
  'tokens_cache_write',
  'cost',
] as const;
type Counter = (typeof counters)[number];
type Totals = Record<Counter, number>;
type Observation = Totals &
  Record<`before_${Counter}`, number> & {
    seq: number;
    charge_id: string;
    parent_id: string | null;
    ts: string;
    baseline: number;
  };

const table = 'nanoclaw_oc2_usage_v1';
const fields = counters.join(', ');
const previous = counters.map((c) => 'before_' + c).join(', ');
const values = (alias: string) => counters.map((c) => alias + '.' + c).join(', ');
const columns = `session_id, parent_id, baseline, ${previous}, ${fields}`;
const schema = [
  `CREATE TABLE ${table} (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    charge_id TEXT NOT NULL UNIQUE DEFAULT (lower(hex(randomblob(16)))),
    ts TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    session_id TEXT NOT NULL, parent_id TEXT, baseline INTEGER NOT NULL,
    ${counters.map((c) => `before_${c} ${c === 'cost' ? 'REAL' : 'INTEGER'} NOT NULL, ${c} ${c === 'cost' ? 'REAL' : 'INTEGER'} NOT NULL`).join(',\n    ')}
  )`,
  `CREATE INDEX ${table}_session ON ${table}(session_id,seq)`,
  `CREATE TRIGGER ${table}_start AFTER INSERT ON session_v2 BEGIN
    INSERT INTO ${table} (${columns}) VALUES (NEW.id,NEW.parent_id,1,${values('NEW')},${values('NEW')});
  END`,
  `CREATE TRIGGER ${table}_change AFTER UPDATE OF ${fields} ON session_v2 BEGIN
    INSERT INTO ${table} (${columns}) VALUES (NEW.id,NEW.parent_id,0,${values('OLD')},${values('NEW')});
  END`,
];

function installed(db: Database) {
  const rows = db.prepare('SELECT sql FROM sqlite_schema WHERE name = ? OR name GLOB ?').all(table, table + '_*') as {
    sql: string;
  }[];
  if (!rows.length) return false;
  if (rows.length !== schema.length || schema.some((sql) => !rows.some((row) => row.sql === sql)))
    throw new Error('Incomplete or changed OpenCode charge source');
  return true;
}

/** Probe-only, on a disposable provider database after CLI migrations and before any test work. */
export function installChargeSource(db: Database) {
  db.transaction(() => {
    if (installed(db)) return;
    for (const statement of schema) db.exec(statement);
    // Imported sessions already have lifetime totals. These are a starting point, never a charge.
    db.exec(`INSERT INTO ${table} (${columns}) SELECT id,parent_id,1,${fields},${fields} FROM session_v2`);
  }).immediate();
}

function validate(totals: Totals) {
  for (const c of counters) {
    if (!Number.isFinite(totals[c]) || totals[c] < 0 || (c !== 'cost' && !Number.isSafeInteger(totals[c])))
      throw new Error('Invalid OpenCode usage counter: ' + c);
  }
}

/** Replay one consistent snapshot. Attribution requires independent evidence of the request and its owner. */
export function recoverCharges(db: Database, sessionID: string) {
  if (db.inTransaction) throw new Error('Charge recovery requires a committed snapshot');
  return db.transaction(() => {
    if (!installed(db)) throw new Error('Missing OpenCode charge source');
    const totals = db.prepare(`SELECT ${fields} FROM session_v2 WHERE id=?`).get(sessionID) as Totals | null;
    const [start, ...changes] = db
      .prepare(`SELECT * FROM ${table} WHERE session_id=? ORDER BY seq`)
      .all(sessionID) as Observation[];
    if (!totals || start?.baseline !== 1) throw new Error('Missing OpenCode session or usage baseline');
    validate(start);
    let last = start;
    const charges = changes.map((row) => {
      validate(row);
      if (row.baseline || counters.some((c) => row[`before_${c}`] !== last[c] || row[c] < last[c]))
        throw new Error('Discontinuous OpenCode usage history');
      const usage = {
        input: row.tokens_input - last.tokens_input,
        output: row.tokens_output - last.tokens_output,
        reasoning: row.tokens_reasoning - last.tokens_reasoning,
        cacheRead: row.tokens_cache_read - last.tokens_cache_read,
        cacheWrite: row.tokens_cache_write - last.tokens_cache_write,
        costUsd: row.cost - last.cost,
      };
      const measured = counters.some((c) => row[c] !== last[c]);
      last = row;
      return {
        id: row.charge_id,
        seq: row.seq,
        sessionID,
        parentID: row.parent_id,
        ts: row.ts,
        usage: measured ? usage : null,
      };
    });
    if (counters.some((c) => totals[c] !== last[c]))
      throw new Error('OpenCode charges do not reconcile with session totals');
    return charges;
  })();
}
