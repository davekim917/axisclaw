import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';

const tokens = ['input', 'output', 'reasoning', 'cacheRead', 'cacheWrite'] as const;
type Usage = Record<(typeof tokens)[number], number> & { costUsd: string };
type Balance = Usage & { parentID: string | null };
type Step = Usage & { id: string; seq: number; providerID: string | null; modelID: string | null; completed: number };
type Checkpoint = {
  balance: string;
  step_count: number;
  through_seq: number;
  step_hash: string;
  charge_hash: string;
  tail_hash: string;
};
type Charge = {
  id: string;
  sessionID: string;
  parentID: string | null;
  ts: string;
  provider: { beforeUsd: string; afterUsd: string };
  model: string | null;
  usage: Usage | null;
} & (
  | { kind: 'step' }
  | {
      kind: 'unattributed' | 'rounding' | 'unresolved';
      remainderUsd: string;
      stepCosts: { id: string; costUsd: string | null }[];
    }
);

function digest(rows: unknown[]) {
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

function extend(hash: string, rows: unknown[]) {
  for (const row of rows) hash = digest([hash, row]);
  return hash;
}

// SQLite's REAL-to-TEXT cast can lose digits. The session total uses its shortest round-trip decimal.
// Assistant JSON retains the original numeric token. Their decimal scales can differ.
function decimal(value: string) {
  const match = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(value);
  const exponent = Number(match?.[3] ?? 0);
  if (typeof value !== 'string' || !match || value.length > 350 || exponent < -324 || exponent > 308)
    throw new Error('Invalid OpenCode usage counter: costUsd');
  const fraction = match[2] ?? '';
  return { units: BigInt(match[1] + fraction), scale: fraction.length - exponent };
}

function dollars(units: bigint, scale: number): string {
  if (units < 0n) return '-' + dollars(-units, scale);
  if (!scale || !units) return units.toString();
  const digits = units.toString().padStart(scale + 1, '0');
  const fraction = digits.slice(-scale).replace(/0+$/, '');
  return digits.slice(0, -scale) + (fraction ? '.' + fraction : '');
}

function withinFourUlps(magnitude: bigint, larger: bigint, scale: number) {
  // Binary64 spacing is 2^(exponent - 52), with subnormals sharing the smallest normal spacing.
  const bits = new DataView(new ArrayBuffer(8));
  bits.setFloat64(0, Number(dollars(larger, scale)));
  const exponent = Math.max(1, bits.getUint16(0) >> 4) - 1023;
  const spacing = BigInt(exponent - 52);
  const four = 4n * 10n ** BigInt(scale);
  return spacing < 0n ? (magnitude << -spacing) <= four : magnitude <= (four << spacing);
}

function remainingCost(current: string, previous: string, additions: Charge[]) {
  const amounts = [current, previous, ...additions.flatMap((step) => (step.usage ? [step.usage.costUsd] : []))].map(
    decimal,
  );
  const scale = amounts.reduce((max, amount) => Math.max(max, amount.scale), 0);
  const [total, prior, ...steps] = amounts.map((amount) => amount.units * 10n ** BigInt(scale - amount.scale));
  const expected = steps.reduce((sum, step) => sum + step, prior);
  const remainder = total - expected;
  const remainderUsd = dollars(remainder, scale);
  const magnitude = remainder < 0n ? -remainder : remainder;
  if (magnitude && withinFourUlps(magnitude, total > prior ? total : prior, scale))
    return { kind: 'rounding', remainderUsd } as const;
  return { kind: remainder < 0n ? 'unresolved' : 'unattributed', remainderUsd } as const;
}

function usage(row: Usage): Usage {
  decimal(row.costUsd);
  for (const key of tokens) {
    if (!Number.isSafeInteger(row[key]) || row[key] < 0) throw new Error('Invalid OpenCode usage counter: ' + key);
  }
  const { input, output, reasoning, cacheRead, cacheWrite, costUsd } = row;
  return { input, output, reasoning, cacheRead, cacheWrite, costUsd };
}

function readSnapshot(file: string, sessionID: string, fresh: boolean, from: number) {
  // Release the provider snapshot before attempting even the first accounting write.
  using source = new Database(file, { readonly: true });
  if (source.prepare<{ journal_mode: string }, []>('PRAGMA journal_mode').get()?.journal_mode !== 'wal')
    throw new Error('OpenCode charge snapshots require a WAL provider database');
  return source.transaction(() => {
    const raw = source
      .prepare(
        `SELECT parent_id AS parentID, tokens_input AS input, tokens_output AS output,
        tokens_reasoning AS reasoning, tokens_cache_read AS cacheRead, tokens_cache_write AS cacheWrite, cost AS costUsd
      FROM session_v2 WHERE id=?`,
      )
      .get(sessionID) as (Omit<Balance, 'costUsd'> & { costUsd: number }) | null;
    if (!raw) throw new Error('Missing OpenCode session');
    const balance = { ...raw, costUsd: String(raw.costUsd) };
    usage(balance);
    if (
      fresh &&
      (balance.parentID !== null ||
        balance.costUsd !== '0' ||
        tokens.some((key) => balance[key] !== 0) ||
        source.prepare('SELECT 1 FROM session_message WHERE session_id=? LIMIT 1').get(sessionID))
    )
      throw new Error('Expected an unused OpenCode root session');
    const steps = source
      .prepare(
        `SELECT id, seq,
        json_extract(data,'$.model.providerID') AS providerID, json_extract(data,'$.model.id') AS modelID,
        json_extract(data,'$.time.completed') AS completed, nullif(data -> '$.cost','null') AS costUsd,
        json_extract(data,'$.tokens.input') AS input, json_extract(data,'$.tokens.output') AS output,
        json_extract(data,'$.tokens.reasoning') AS reasoning, json_extract(data,'$.tokens.cache.read') AS cacheRead,
        json_extract(data,'$.tokens.cache.write') AS cacheWrite
      FROM session_message WHERE session_id=? AND type='assistant' AND seq>=?
        AND json_extract(data,'$.time.completed') IS NOT NULL ORDER BY seq`,
      )
      .all(sessionID, from) as Step[];
    return { balance, steps };
  })();
}

function remaining(previous: Balance, current: Balance, additions: Charge[]) {
  const delta = usage(current);
  if (previous.parentID !== current.parentID) throw new Error('Changed OpenCode session parent');
  usage(previous);
  for (const key of tokens) {
    if (current[key] < previous[key]) throw new Error('OpenCode counters decreased');
    delta[key] -= previous[key];
    for (const step of additions) if (step.usage) delta[key] -= step.usage[key];
  }
  const cost = remainingCost(current.costUsd, previous.costUsd, additions);
  delta.costUsd = cost.kind === 'unattributed' ? cost.remainderUsd : '0';
  usage(delta);
  if (cost.remainderUsd === '0' && tokens.every((key) => delta[key] === 0)) return null;
  return {
    ...cost,
    usage: delta,
    stepCosts: additions.map(({ id, usage }) => ({ id, costUsd: usage?.costUsd ?? null })),
  };
}

/** Journal in the runner's outbound DB. The provider file is opened read-only for each observation. */
export function openCode2ChargeSource(file: string, journal: Database) {
  const providerFile = statSync(file);
  const ledgerFile = journal.filename && journal.filename !== ':memory:' ? statSync(journal.filename) : undefined;
  if (
    (providerFile.dev === ledgerFile?.dev && providerFile.ino === ledgerFile.ino) ||
    journal.prepare("SELECT 1 FROM sqlite_schema WHERE name='session_v2'").get()
  )
    throw new Error('Refusing to journal inside OpenCode');
  journal.exec(`
    CREATE TABLE IF NOT EXISTS opencode2_usage_checkpoint (
      session_id TEXT PRIMARY KEY NOT NULL, balance TEXT NOT NULL, step_count INTEGER NOT NULL,
      step_hash TEXT NOT NULL, charge_hash TEXT NOT NULL, through_seq INTEGER NOT NULL, tail_hash TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS opencode2_usage_journal (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
      charge_id TEXT NOT NULL UNIQUE, receipt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS opencode2_usage_session ON opencode2_usage_journal(session_id,seq);
  `);
  const load = journal.prepare('SELECT * FROM opencode2_usage_checkpoint WHERE session_id=?');
  const read = journal.prepare('SELECT receipt FROM opencode2_usage_journal WHERE session_id=? ORDER BY seq');
  const tail = journal.prepare('SELECT receipt FROM opencode2_usage_journal WHERE session_id=? ORDER BY seq DESC LIMIT 1');
  const write = journal.prepare('INSERT INTO opencode2_usage_journal(session_id,charge_id,receipt) VALUES (?,?,?)');
  const save =
    journal.prepare(`INSERT INTO opencode2_usage_checkpoint
    (session_id,balance,step_count,step_hash,charge_hash,through_seq,tail_hash)
    VALUES (?,?,?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET balance=excluded.balance,step_count=excluded.step_count,
    step_hash=excluded.step_hash,charge_hash=excluded.charge_hash,through_seq=excluded.through_seq,tail_hash=excluded.tail_hash`);

  function observe(sessionID: string, mode: 'baseline' | 'enroll' | 'recover' | 'advance') {
    if (journal.inTransaction) throw new Error('OpenCode recovery requires its own transaction');
    const incremental = mode === 'advance';
    const cursor = load.get(sessionID) as Checkpoint | null;
    if (!cursor && (incremental || mode === 'recover')) throw new Error('Missing OpenCode usage baseline');
    const { balance, steps } = readSnapshot(file, sessionID, mode === 'enroll', incremental ? cursor!.through_seq : -1);
    return journal
      .transaction(() => {
        const last = load.get(sessionID) as Checkpoint | null;
        if (last?.tail_hash !== cursor?.tail_hash) throw new Error('Concurrent OpenCode recovery');
        const rows = (incremental ? tail : read).all(sessionID) as { receipt: string }[];
        if (last && mode === 'enroll') throw new Error('OpenCode session already enrolled');
        if (!last && rows.length) throw new Error('Missing OpenCode usage baseline');
        const offset = incremental ? Number(last!.step_count > 0) : (last?.step_count ?? 0);
        const anchor = steps[offset - 1];
        const priorReceipt = rows.at(-1)?.receipt;
        if (
          last &&
          (offset > steps.length ||
            (anchor?.seq ?? -1) !== last.through_seq ||
            digest([last.balance, last.step_count, last.step_hash, last.charge_hash, anchor, priorReceipt]) !== last.tail_hash ||
            (!incremental && (extend('', steps.slice(0, offset)) !== last.step_hash ||
              extend('', rows.map((r) => r.receipt)) !== last.charge_hash)))
        )
          throw new Error('Discontinuous OpenCode usage history');
        const charges = incremental ? [] : rows.map((row) => JSON.parse(row.receipt) as Charge);
        const freshSteps = steps.slice(offset);
        const receipts: string[] = [];
        if (last) {
          const previous = JSON.parse(last.balance) as Balance;
          const provider = { beforeUsd: previous.costUsd, afterUsd: balance.costUsd };
          const added: Charge[] = freshSteps.map((step) => ({
            id: step.id,
            provider,
            sessionID,
            parentID: balance.parentID,
            ts: new Date(step.completed).toISOString(),
            kind: 'step',
            model: step.providerID && step.modelID ? step.providerID + '/' + step.modelID : null,
            usage: step.costUsd === null && tokens.every((key) => step[key] === null) ? null : usage(step),
          }));
          const residual = remaining(previous, balance, added);
          // Title and generation lack durable messages. A balance gap may span multiple requests.
          if (residual)
            added.push({
              id: randomUUID(),
              sessionID,
              parentID: balance.parentID,
              ts: new Date().toISOString(),
              provider,
              model: null,
              ...residual,
            });
          if (!added.length) return charges;
          for (const charge of added) {
            const receipt = JSON.stringify(charge);
            if (write.run(sessionID, charge.id, receipt).changes !== 1)
              throw new Error('OpenCode usage journal insert was skipped');
            receipts.push(receipt);
            charges.push(charge);
          }
        }
        const totals = JSON.stringify(balance);
        const count = (last?.step_count ?? 0) + freshSteps.length;
        const stepHash = extend(last?.step_hash ?? '', freshSteps);
        const chargeHash = extend(last?.charge_hash ?? '', receipts);
        const latest = steps.at(-1);
        const result = save.run(
          sessionID,
          totals,
          count,
          stepHash,
          chargeHash,
          latest?.seq ?? -1,
          digest([totals, count, stepHash, chargeHash, latest, receipts.at(-1) ?? priorReceipt]),
        );
        if (result.changes !== 1) throw new Error('OpenCode usage checkpoint was skipped');
        return charges;
      })
      .immediate();
  }
  return {
    enroll(sessionID: string) {
      observe(sessionID, 'enroll');
    },
    baseline(sessionID: string) {
      observe(sessionID, 'baseline');
    },
    advance(sessionID: string) {
      return observe(sessionID, 'advance');
    },
    recover(sessionID: string) {
      return observe(sessionID, 'recover');
    },
  };
}
