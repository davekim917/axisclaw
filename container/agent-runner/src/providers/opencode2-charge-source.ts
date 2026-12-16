import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { withoutLockWait } from '../modules/mailbox/sqlite-lock.js';
import { ensureOpenCode2Schema, ensureTurnUsageSchema } from '../modules/mailbox/schema.js';
import { recordOpenCode2Charge } from '../modules/mailbox/turn-usage.js';
import { balanceFields, decodeBoundaries, readBoundaries, readReply, type Boundary, type Reply } from './opencode2-auxiliary.js';
import { executionEvidence, openCode2Ownership } from './opencode2-ownership.js';

const tokens = ['input', 'output', 'reasoning', 'cacheRead', 'cacheWrite'] as const;
const MAX_IDLE_STEPS = 128;
const OFFLINE_PARENT_GRACE_MS = 90_000;
type Usage = Record<(typeof tokens)[number], number> & { costUsd: string };
type Candidate = Pick<Boundary, 'id' | 'kind' | 'model'>;
type Balance = Usage & {
  parentID: string | null;
  pending?: Usage;
  eventSeq?: number;
  attempts?: Candidate[] | null;
  contested?: Usage;
};
type Step = Usage & { id: string; seq: number; providerID: string | null; modelID: string | null; completed: number };
type Checkpoint = {
  balance: string;
  step_count: number;
  through_seq: number;
  step_hash: string;
  charge_hash: string;
  tail_hash: string;
};
export type Charge = {
  id: string;
  sessionID: string;
  parentID: string | null;
  ts: string;
  provider: { beforeUsd: string; afterUsd: string };
  model: string | null;
  usage: Usage | null;
} & (
  | {
      kind: 'step';
      turnId: string | null;
      periodId: string | null;
      synthetic?: boolean;
      unresolvedParentStep?: string;
      ownerClosedAt?: string;
      effort?: string | null;
      effortRequested?: string | null;
    }
  | {
      kind: 'auxiliary';
      operation: Reply['kind'];
      requestId: string;
      turnId: string | null;
    }
  | {
      kind: 'balanced' | 'unattributed' | 'rounding' | 'unresolved';
      boundary?: Boundary;
      interval: { beforeUsd: string; afterUsd: string };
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
  return spacing < 0n ? magnitude << -spacing <= four : magnitude <= four << spacing;
}

function remainingCost(current: string, previous: string, additions: Charge[], pending = '0') {
  const amounts = [
    current,
    previous,
    pending,
    ...additions.flatMap((step) => (step.usage ? [step.usage.costUsd] : [])),
  ].map(decimal);
  const scale = amounts.reduce((max, amount) => Math.max(max, amount.scale), 0);
  const [total, prior, carried, ...steps] = amounts.map((amount) => amount.units * 10n ** BigInt(scale - amount.scale));
  const opening = prior + carried;
  const expected = steps.reduce((sum, step) => sum + step, opening);
  const interval = { beforeUsd: dollars(opening, scale), afterUsd: dollars(total, scale) };
  const accounted = dollars(expected - prior, scale);
  const remainder = total - expected;
  const remainderUsd = dollars(remainder, scale);
  const magnitude = remainder < 0n ? -remainder : remainder;
  const amountsUsd = { remainderUsd, accounted, interval, expectedUsd: dollars(expected, scale) };
  if (magnitude && withinFourUlps(magnitude, total > prior ? total : prior, scale))
    return { kind: 'rounding', ...amountsUsd } as const;
  return { kind: remainder < 0n ? 'unresolved' : 'unattributed', ...amountsUsd } as const;
}

function usage(row: Usage): Usage {
  decimal(row.costUsd);
  for (const key of tokens) {
    if (!Number.isSafeInteger(row[key]) || row[key] < 0) throw new Error('Invalid OpenCode usage counter: ' + key);
  }
  const { input, output, reasoning, cacheRead, cacheWrite, costUsd } = row;
  return { input, output, reasoning, cacheRead, cacheWrite, costUsd };
}

function readProvider<T>(file: string, read: (source: Database) => T): T {
  // Release the provider snapshot before attempting even the first accounting write.
  using source = new Database(file, { readonly: true });
  if (source.prepare<{ journal_mode: string }, []>('PRAGMA journal_mode').get()?.journal_mode !== 'wal')
    throw new Error('OpenCode charge snapshots require a WAL provider database');
  return source.transaction(() => read(source))();
}

function readSnapshot(
  file: string,
  sessionID: string,
  fresh: boolean,
  from: number,
  since: number | undefined,
  notifications: ReturnType<typeof openCode2Ownership>['notifications'],
  parent?: { id: string; through: number },
  idle?: 'live' | 'offline',
) {
  return readProvider(file, (source) => {
    let through: number | undefined;
    if (idle) {
      // A crash can leave a claim behind after step commit. Only the provider may release it.
      if (idle === 'live' && source.prepare('SELECT 1 FROM session_v2 WHERE id=? AND time_suspended IS NOT NULL').get(sessionID))
        return null;
      const pending = source
        .prepare<{ seq: number }, [string, number, number]>(
          `SELECT seq FROM session_message WHERE session_id=? AND type='assistant' AND seq>?
           AND json_extract(data,'$.time.completed') IS NOT NULL ORDER BY seq LIMIT ?`,
        )
        .all(sessionID, from, MAX_IDLE_STEPS + 1);
      if (pending.length > MAX_IDLE_STEPS) through = pending[MAX_IDLE_STEPS - 1].seq;
    }
    // The child can finish between snapshots, before its parent's launching step even completes.
    if (
      parent &&
      source
        .prepare(`SELECT 1 FROM session_message WHERE session_id=? AND type='assistant' AND seq>?
          AND (?=0 OR json_extract(data,'$.time.completed') IS NOT NULL) LIMIT 1`)
        .get(parent.id, parent.through, Number(idle === 'offline'))
    )
      return null;
    const raw = source
      .prepare(
        `SELECT ${balanceFields} FROM session_v2 WHERE id=?`,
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
      FROM session_message WHERE session_id=? AND type='assistant' AND seq BETWEEN ? AND ?
        AND json_extract(data,'$.time.completed') IS NOT NULL ORDER BY seq`,
      )
      .all(sessionID, from, through ?? Number.MAX_SAFE_INTEGER) as Step[];
    const evidence = executionEvidence(source, sessionID, balance.parentID, notifications);
    const origins = steps.map((step) => evidence(step.id, step.seq, step.completed + OFFLINE_PARENT_GRACE_MS));
    let boundaries: ReturnType<typeof readBoundaries> = [];
    let replies: ReturnType<typeof readBoundaries> = [];
    if (through === undefined) {
      try {
        const current = source.prepare<{seq:number}, [string]>(
          'SELECT seq FROM event_sequence WHERE aggregate_id=?',
        ).get(sessionID);
        if (current) {
          if (!Number.isSafeInteger(current.seq) || current.seq < 0) throw new Error('Invalid OpenCode sequence');
          balance.eventSeq = current.seq;
          if (since !== undefined) {
            boundaries = readBoundaries(source, sessionID, since, current.seq, MAX_IDLE_STEPS);
            replies = readBoundaries(source, sessionID, since, current.seq, MAX_IDLE_STEPS, true);
          }
        }
        // eslint-disable-next-line no-catch-all/no-catch-all -- refuses optional evidence and reports the error without blocking native charges
      } catch (error) {
        balance.attempts = null;
        console.warn('OpenCode 2 auxiliary snapshot unavailable', sessionID, error);
      }
    }
    return { balance, steps, boundaries, replies, partial: through !== undefined, origins };
  });
}

function remaining(previous: Balance, current: Balance, additions: Charge[], partial: boolean) {
  const delta = usage(current);
  if (previous.parentID !== current.parentID) throw new Error('Changed OpenCode session parent');
  usage(previous);
  if (previous.pending) usage(previous.pending);
  const subtotal = usage(current);
  for (const key of tokens) {
    if (current[key] < previous[key]) throw new Error('OpenCode counters decreased');
    subtotal[key] = previous.pending?.[key] ?? 0;
    for (const step of additions) if (step.usage) subtotal[key] += step.usage[key];
    delta[key] -= previous[key] + subtotal[key];
  }
  const { accounted, expectedUsd, ...cost } = remainingCost(
    current.costUsd,
    previous.costUsd,
    additions,
    previous.pending?.costUsd,
  );
  const stepCosts = additions.map(({ id, usage }) => ({ id, costUsd: usage?.costUsd ?? null }));
  const balanced = {
    kind: 'balanced' as const,
    interval: { beforeUsd: cost.interval.beforeUsd, afterUsd: expectedUsd },
    remainderUsd: '0',
    usage: null,
    stepCosts,
  };
  if (partial) {
    // The provider's total includes unseen steps. Keep the opening balance until the final batch.
    subtotal.costUsd = accounted;
    usage(delta);
    return { checkpoint: { ...previous, pending: usage(subtotal) }, residual: balanced };
  }
  delta.costUsd = cost.kind === 'unattributed' ? cost.remainderUsd : '0';
  usage(delta);
  if (cost.remainderUsd === '0' && tokens.every((key) => delta[key] === 0))
    return { checkpoint: current, residual: previous.pending ? balanced : null };
  return {
    checkpoint: current,
    residual: {
      ...cost,
      usage: delta,
      stepCosts,
    },
  };
}

// A checkpoint can advance on a native step while an earlier auxiliary request is still outstanding.
function carryAttempts(previous: Balance, balance: Balance, session: string, rows: ReturnType<typeof readBoundaries>) {
  if (previous.attempts === null || balance.attempts === null || previous.eventSeq == null || balance.eventSeq == null) {
    balance.attempts = null;
    return;
  }
  try {
    const starts = decodeBoundaries(session, rows, true).map(({id, kind, model}) => ({id, kind, model}));
    const attempts = [...(previous.attempts ?? []), ...starts];
    if (attempts.length > MAX_IDLE_STEPS || new Set(attempts.map((item) => item.id)).size !== attempts.length)
      throw new Error('Incomplete OpenCode request history');
    if (attempts.length) balance.attempts = attempts;
    if (previous.contested) balance.contested = previous.contested;
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuses request attribution when the candidate set cannot be recovered
  } catch {
    balance.attempts = null;
    console.warn('OpenCode 2 request history incomplete, retaining unowned usage', session);
  }
}

function reconcileReplies(
  rows: ReturnType<typeof readBoundaries>, total: Charge, previous: Balance, balance: Balance, steps: Charge[],
  reserved: ReturnType<typeof openCode2Ownership>['reserved'],
): Charge[] | undefined {
  if (!rows.length || previous.pending || total.kind !== 'unattributed' || !total.usage) return;
  if (!balance.attempts?.length) throw new Error('Missing OpenCode auxiliary dispatch evidence');
  const outstanding = new Map(balance.attempts.map((item) => [item.id, item]));
  const replies = rows.map((row): Charge => {
    const reply = readReply(total.sessionID, row);
    const start = outstanding.get(reply.id);
    if (!start || start.kind !== reply.kind || start.model !== reply.model)
      throw new Error('Unmatched OpenCode auxiliary reply');
    outstanding.delete(reply.id);
    return {
      turnId: reply.promptId && !total.parentID ? reserved(total.sessionID, reply.promptId) : null,
      id: 'auxiliary:' + reply.id, requestId: reply.id, operation: reply.kind, kind: 'auxiliary',
      sessionID: total.sessionID, parentID: total.parentID, provider: total.provider,
      model: reply.model, ts: reply.ts, usage: usage(reply.usage),
    };
  });
  const check = remaining(previous, balance, [...steps,...replies], false).residual;
  if (check) {
    if (check.kind !== 'rounding' || !check.usage || check.usage.costUsd !== '0' ||
        tokens.some((key) => check.usage![key] !== 0)) throw new Error('OpenCode auxiliary replies do not reconcile');
    replies.push({ ...total, ...check });
  }
  // A captured reply is not a commit. An unanswered peer may have supplied this exact increment.
  if (outstanding.size) {
    if (balance.attempts.length === 2 && outstanding.size === 1 && !balance.contested) {
      balance.contested = total.usage;
      balance.attempts = [...outstanding.values()];
    } else balance.attempts = null;
    throw new Error('Incomplete OpenCode auxiliary replies');
  }
  const contested = balance.contested;
  delete balance.attempts;
  delete balance.contested;
  if (contested && (rows.length !== 1 || tokens.every((key) => contested[key] === total.usage![key])))
    throw new Error('Indistinguishable OpenCode auxiliary charges across checkpoints');
  return replies;
}

// A request boundary is evidence of the balance at dispatch, not proof of what incurred the next delta.
function splitIntervals(
  previous: Balance,
  balance: Balance,
  through: number,
  steps: Step[],
  charges: Charge[],
  rows: ReturnType<typeof readBoundaries>,
  total: Charge,
): Charge[] {
  if (previous.pending || total.kind !== 'unattributed' || !total.usage) return [total];
  if (!rows.length) {
    console.warn('OpenCode 2 unattributed spend without auxiliary boundaries', total.sessionID);
    return [total];
  }
  if (steps.length !== charges.length || charges.some((charge, i) => charge.kind !== 'step' || charge.id !== steps[i].id))
    throw new Error('OpenCode auxiliary step alignment failed');
  const boundaries = decodeBoundaries(total.sessionID, rows);
  for (const item of boundaries) {
    if (!item.balance || item.balance.parentID !== balance.parentID) throw new Error('Invalid auxiliary parent');
    item.balance = { parentID: balance.parentID, ...usage(item.balance) };
  }
  const parts: Charge[] = [];
  let start = previous;
  let index = 0;
  let boundary: Boundary | undefined;
  for (const end of [...boundaries, undefined]) {
    const after = end?.balance ?? balance;
    const stop = end?.through ?? steps.at(-1)?.seq ?? through;
    const offset = index;
    while (index < steps.length && steps[index].seq <= stop) index++;
    if ((steps[index - 1]?.seq ?? through) !== stop) throw new Error('Discontinuous OpenCode auxiliary step boundary');
    const { residual } = remaining(start, after, charges.slice(offset,index), false);
    if (residual) {
      if (residual.kind !== 'unattributed' || !boundary) return [total];
      parts.push({
        id: 'interval:' + digest([total.sessionID, boundary.seq, boundary.id]),
        sessionID: total.sessionID,
        parentID: total.parentID,
        model: null,
        ts: total.ts,
        boundary,
        provider: { beforeUsd: start.costUsd, afterUsd: after.costUsd },
        ...residual,
      });
    }
    start = after;
    boundary = end;
  }
  if (remainingCost(total.usage.costUsd, '0', parts).remainderUsd !== '0' ||
      tokens.some((key) => parts.reduce((sum, part) => sum + part.usage![key], 0) !== total.usage![key])) {
    throw new Error('OpenCode auxiliary intervals do not reconcile');
  }
  return parts;
}

/** Journal in the runner's outbound DB. The provider file is opened read-only for each observation. */
export function openCode2ChargeSource(file: string, journal: Database) {
  return withoutLockWait(journal, () => initialize(file, journal));
}

function initialize(file: string, journal: Database) {
  const ledgerFile = journal.filename && journal.filename !== ':memory:' ? statSync(journal.filename) : undefined;
  function checkIdentity() {
    const providerFile = statSync(file, { throwIfNoEntry: false });
    if (providerFile && providerFile.dev === ledgerFile?.dev && providerFile.ino === ledgerFile.ino)
      throw new Error('Refusing to journal inside OpenCode');
  }
  checkIdentity();
  if (journal.prepare("SELECT 1 FROM sqlite_schema WHERE name='session_v2'").get())
    throw new Error('Refusing to journal inside OpenCode');
  const prior = journal.prepare("PRAGMA table_info('opencode2_usage_checkpoint')").all() as { name: string }[];
  if (prior.length && !prior.some((column) => column.name === 'rollup_version'))
    throw new Error('Refusing pre-rollup OpenCode 2 journal without mailbox accounting');
  const ownership = journal
    .transaction(() => {
      ensureOpenCode2Schema(journal);
      ensureTurnUsageSchema(journal);
      return openCode2Ownership(journal);
    })
    .immediate();
  const load = journal.prepare('SELECT * FROM opencode2_usage_checkpoint WHERE session_id=?');
  const read = journal.prepare('SELECT receipt FROM opencode2_usage_journal WHERE session_id=? ORDER BY seq');
  const tail = journal.prepare(
    'SELECT receipt FROM opencode2_usage_journal WHERE session_id=? ORDER BY seq DESC LIMIT 1',
  );
  const write = journal.prepare('INSERT INTO opencode2_usage_journal(session_id,charge_id,receipt) VALUES (?,?,?)');
  const save = journal.prepare(`INSERT INTO opencode2_usage_checkpoint
    (session_id,balance,step_count,step_hash,charge_hash,through_seq,tail_hash)
    VALUES (?,?,?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET balance=excluded.balance,step_count=excluded.step_count,
    step_hash=excluded.step_hash,charge_hash=excluded.charge_hash,through_seq=excluded.through_seq,tail_hash=excluded.tail_hash`);

  const creator = journal.prepare('SELECT 1 FROM opencode2_launches WHERE parent=? AND child=? AND created=1');
  function enrollChild(parentID: string, child: string) {
    const existing = load.get(child) as Checkpoint | null;
    if (existing) {
      if (JSON.parse(existing.balance).parentID !== parentID) throw new Error('Changed OpenCode child parent');
      return;
    }
    if (tail.get(child)) throw new Error('Missing OpenCode usage baseline');
    const opening: Balance = {
      parentID, costUsd: '0', input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0,
    };
    const start = JSON.stringify(opening);
    if (!save.run(child, start, 0, '', '', -1, digest([start, 0, '', '', null, null])).changes)
      throw new Error('OpenCode child enrollment failed');
  }

  // The provider can commit child work before the parent's tool result. Discover one direct child per visit.
  const resume = journal.prepare<{ position: string }, [string]>(
    'SELECT position FROM opencode2_idle_scan WHERE scope=?',
  );
  const savePosition = journal.prepare(`INSERT INTO opencode2_idle_scan(scope,position) VALUES(?,?)
    ON CONFLICT(scope) DO UPDATE SET position=excluded.position WHERE position<>excluded.position`);
  // A live visit can defer a charge that only an offline visit is allowed to settle.
  function scan(offline: boolean) {
    const positions = new Map<string, string>();
    return {
      position: (scope: string) => positions.get(scope) ?? resume.get(scope)?.position ?? '',
      move(scope: string, id: string) {
        // Rotate the starting point on the first offline visit. Later idle ticks need no cursor writes.
        if (offline && !positions.has(scope)) savePosition.run(scope, id);
        positions.set(scope, id);
      },
    };
  }
  const scans = { live: scan(false), offline: scan(true) };
  function discoverChild(parentID: string, cursor: ReturnType<typeof scan>) {
    checkIdentity();
    const after = cursor.position(parentID);
    const child = readProvider(file, (source) => {
      const nextChild = source.prepare<{ id: string }, [string, string]>(
        `SELECT id FROM session_v2 WHERE parent_id=? AND id>?
         AND (cost>0 OR tokens_input>0 OR tokens_output>0 OR tokens_reasoning>0 OR tokens_cache_read>0 OR tokens_cache_write>0)
         ORDER BY id LIMIT 1`,
      );
      return nextChild.get(parentID, after) ?? (after ? nextChild.get(parentID, '') : null);
    });
    if (!child) return;
    cursor.move(parentID, child.id);
    if (creator.get(parentID, child.id)) {
      if (!load.get(child.id)) throw new Error('Missing OpenCode child checkpoint');
      return;
    }
    journal.transaction(() => enrollChild(parentID, child.id)).deferred();
  }

  function observe(
    sessionID: string,
    mode: 'baseline' | 'enroll' | 'recover' | 'advance' | 'idle',
    parent?: { id: string; through: number },
    lease: 'live' | 'offline' = 'live',
  ) {
    if (journal.inTransaction) throw new Error('OpenCode recovery requires its own transaction');
    const incremental = mode === 'advance' || mode === 'idle';
    const cursor = load.get(sessionID) as Checkpoint | null;
    if (!cursor && (incremental || mode === 'recover')) throw new Error('Missing OpenCode usage baseline');
    if (cursor && !parent) {
      const { parentID } = JSON.parse(cursor.balance) as Balance;
      if (parentID && creator.get(parentID, sessionID)) {
        const checkpoint = load.get(parentID) as Checkpoint | null;
        if (!checkpoint) throw new Error('Missing OpenCode parent checkpoint');
        parent = { id: parentID, through: checkpoint.through_seq };
      }
    }
    checkIdentity();
    const snapshot = readSnapshot(
      file,
      sessionID,
      mode === 'enroll',
      incremental && cursor ? cursor.through_seq : -1,
      cursor ? (JSON.parse(cursor.balance) as Balance).eventSeq : undefined,
      ownership.notifications,
      parent,
      mode === 'idle' ? lease : undefined,
    );
    if (!snapshot) return null;
    const { balance, steps, origins } = snapshot;
    let partial = snapshot.partial;
    // The committed completion time survives a runner crash. Never expire a live or uncertain lease.
    const now = Date.now();
    const through = cursor?.through_seq ?? -1;
    const blocked = origins.findIndex((origin, i) =>
      origin.pendingParent && steps[i].seq > through &&
      (mode !== 'idle' || lease !== 'offline' || origin.deadline > now),
    );
    if (blocked !== -1) {
      if (mode !== 'idle' || blocked === 0 || steps[blocked - 1].seq <= through) return null;
      steps.length = origins.length = blocked;
      partial = true;
    }
    if (balance.parentID && !parent) {
      const checkpoint = load.get(balance.parentID) as Checkpoint | null;
      if (checkpoint && origins.some(({ link }) => link && link.seq > checkpoint.through_seq)) return null;
    }
    if (parent && parent.id !== balance.parentID) throw new Error('Changed OpenCode child parent');
    // Empty idle observations need no write lock on the shared outbound DB.
    const lock = mode === 'idle' ? 'deferred' : 'immediate';
    return journal
      .transaction(() => {
        const last = load.get(sessionID) as Checkpoint | null;
        if (last?.tail_hash !== cursor?.tail_hash) throw new Error('Concurrent OpenCode recovery');
        const rows = (incremental ? tail : read).all(sessionID) as { receipt: string }[];
        if (last && mode === 'enroll') throw new Error('OpenCode session already enrolled');
        if (!last && rows.length) throw new Error('Missing OpenCode usage baseline');
        const offset = incremental ? Number(Boolean(last?.step_count)) : (last?.step_count ?? 0);
        const anchor = steps[offset - 1];
        const priorReceipt = rows.at(-1)?.receipt;
        if (
          last &&
          (offset > steps.length ||
            (anchor?.seq ?? -1) !== last.through_seq ||
            digest([last.balance, last.step_count, last.step_hash, last.charge_hash, anchor, priorReceipt]) !==
              last.tail_hash ||
            (!incremental &&
              (extend('', steps.slice(0, offset)) !== last.step_hash ||
                extend(
                  '',
                  rows.map((r) => r.receipt),
                ) !== last.charge_hash)))
        )
          throw new Error('Discontinuous OpenCode usage history');
        const charges = incremental ? [] : rows.map((row) => JSON.parse(row.receipt) as Charge);
        const freshSteps = steps.slice(offset);
        const receipts: string[] = [];
        let checkpoint = balance;
        if (last) {
          const previous = JSON.parse(last.balance) as Balance;
          const provider = { beforeUsd: previous.costUsd, afterUsd: balance.costUsd };
          const added: Charge[] = freshSteps.map((step, index) => ({
            ...ownership.record(sessionID, step.id, origins[index + offset]),
            id: step.id,
            provider,
            sessionID,
            parentID: balance.parentID,
            ts: new Date(step.completed).toISOString(),
            kind: 'step',
            model: step.providerID && step.modelID ? step.providerID + '/' + step.modelID : null,
            usage: step.costUsd === null && tokens.every((key) => step[key] === null) ? null : usage(step),
          }));
          const batch = remaining(previous, balance, added, partial);
          checkpoint = batch.checkpoint;
          if (!partial) carryAttempts(previous, balance, sessionID, snapshot.boundaries);
          const { residual } = batch;
          if (residual) {
            const interval: Charge = {
              id: randomUUID(),
              sessionID,
              parentID: balance.parentID,
              ts: new Date().toISOString(),
              provider,
              model: null,
              ...residual,
            };
            try {
              const replies = reconcileReplies(snapshot.replies, interval, previous, balance, added, ownership.reserved);
              added.push(...(replies ?? splitIntervals(previous, balance, last.through_seq, freshSteps, added, snapshot.boundaries, interval)));
              // eslint-disable-next-line no-catch-all/no-catch-all -- refuses the breakdown and keeps the independently reconciled provider balance
            } catch (error) {
              console.warn('OpenCode 2 rejected auxiliary evidence, retaining unsplit balance', sessionID, error);
              added.push(interval);
            }
          }
          if (!added.length) return charges;
          // A later tool completion must preserve a checkpoint discovered from the child itself.
          for (const origin of origins.slice(offset)) {
            for (const tool of origin.launches) {
              if (tool.created) enrollChild(sessionID, tool.child);
            }
          }
          for (const charge of added) {
            const receipt = JSON.stringify(charge);
            if (write.run(sessionID, charge.id, receipt).changes !== 1)
              throw new Error('OpenCode usage journal insert was skipped');
            if (charge.kind !== 'balanced') recordOpenCode2Charge(journal, charge);
            receipts.push(receipt);
            charges.push(charge);
          }
        }
        const totals = JSON.stringify(checkpoint);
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
      [lock]();
  }
  const deferrals = new Map<string, number>();
  const next = journal.prepare<{ session_id: string }, [string]>(
    'SELECT session_id FROM opencode2_usage_checkpoint WHERE session_id>? ORDER BY session_id LIMIT 1',
  );
  return {
    drainIdle(lease: 'live' | 'offline' = 'live') {
      if (journal.inTransaction) throw new Error('OpenCode idle recovery requires its own transaction');
      withoutLockWait(journal, () => {
        const cursor = scans[lease];
        const row = next.get(cursor.position('')) ?? next.get('');
        if (!row) return;
        // Move on even when this session is missing or locked. The next pass will revisit it.
        const after = row.session_id;
        cursor.move('', after);
        const added = observe(after, 'idle', undefined, lease);
        if (added === null) {
          const visits = (deferrals.get(after) ?? 0) + 1;
          deferrals.set(after, visits);
          if (visits === 3 || visits % 30 === 0)
            console.warn('OpenCode 2 usage still deferred by pending execution or parent work', after, visits);
        } else {
          deferrals.delete(after);
          for (const charge of added) {
            if (charge.kind === 'step' && charge.unresolvedParentStep)
              console.warn('OpenCode 2 recorded child spend with incomplete parent', after, charge.id, charge.unresolvedParentStep);
          }
        }
        discoverChild(after, cursor);
      });
    },
    enroll(sessionID: string) {
      withoutLockWait(journal, () => observe(sessionID, 'enroll'));
    },
    baseline(sessionID: string) {
      withoutLockWait(journal, () => observe(sessionID, 'baseline'));
    },
    advance(sessionID: string) {
      return withoutLockWait(journal, () => advanceTree(sessionID));
    },
    recover(sessionID: string) {
      const charges = withoutLockWait(journal, () => observe(sessionID, 'recover'));
      if (!charges) throw new Error('Recover the OpenCode parent before its child');
      return charges;
    },
  };

  function advanceTree(sessionID: string) {
    const charges = observe(sessionID, 'advance');
    if (!charges) throw new Error('Recover the OpenCode parent before its child');
    const sessions = new Set([sessionID]);
    for (const id of sessions) {
      const through = (load.get(id) as Checkpoint).through_seq;
      for (const child of ownership.children(id)) {
        if (sessions.has(child)) throw new Error('Cyclic OpenCode launch history');
        const added = observe(child, 'advance', { id, through });
        if (!added) continue;
        sessions.add(child);
        charges.push(...added);
      }
    }
    return charges;
  }
}
