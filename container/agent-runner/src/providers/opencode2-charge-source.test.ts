import { Database } from 'bun:sqlite';
import { expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { applyOutboundPragmas } from '../mailbox/sqlite/connection.js';
import { auxiliaryNamespace, captureAuxiliary, captureReply, type PendingRequest } from './opencode2-auxiliary.js';
import { openCode2ChargeSource } from './opencode2-charge-source.js';
import { openCode2Reservations } from '../modules/mailbox/opencode2-reservations.js';

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc2-usage-'));
  const file = path.join(dir, 'opencode.db');
  const provider = new Database(file);
  provider.exec('PRAGMA journal_mode=WAL');
  const journal = new Database(path.join(dir, 'outbound.db'));
  provider.exec(`CREATE TABLE session_v2 (
    id TEXT PRIMARY KEY, title TEXT, parent_id TEXT, time_suspended INTEGER, cost REAL NOT NULL DEFAULT 0,
    tokens_input INTEGER NOT NULL DEFAULT 0, tokens_output INTEGER NOT NULL DEFAULT 0,
    tokens_reasoning INTEGER NOT NULL DEFAULT 0, tokens_cache_read INTEGER NOT NULL DEFAULT 0,
    tokens_cache_write INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT);
  CREATE TABLE event_sequence(aggregate_id TEXT PRIMARY KEY,seq INTEGER);
  CREATE TABLE session_message(id TEXT PRIMARY KEY,session_id TEXT,seq INTEGER,type TEXT,data TEXT);
  CREATE TABLE session_part(message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, data TEXT);
  CREATE INDEX message_types ON session_message(session_id,type,seq);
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

function auxiliary() {
  const f = fixture();
  const sessionID = 'parent';
  f.provider.exec("INSERT INTO event_sequence VALUES('parent',0)");
  f.source.baseline(sessionID);
  const request = (kind: 'title' | 'compaction' | 'generate' | 'primary') => ({
    sessionID, kind, model: { providerID: 'sample', id: 'blue' },
  });
  const save = f.provider.prepare('INSERT INTO kv VALUES(?, ?)');
  const storage = {
    async set(key: string, value: object) {
      save.run(auxiliaryNamespace + key, JSON.stringify(value));
    },
  };
  const capture = (kind: Parameters<typeof request>[0]) => captureAuxiliary(f.file, storage, request(kind));
  function spend(input: number) {
    f.provider.prepare("UPDATE session_v2 SET tokens_input=tokens_input+?, cost=cost+0.125 WHERE id='parent'").run(input);
    f.provider.exec("UPDATE event_sequence SET seq=seq+1 WHERE aggregate_id='parent'");
  }
  async function reply(pending: PendingRequest, input: number, stream = false, cost?: number) {
    const payload = JSON.stringify({ choices: [{[stream ? 'delta' : 'message']:{content:'sample output'}}], usage: {
      prompt_tokens:input, completion_tokens:0, total_tokens:input, cost,
    }});
    const content = stream ? 'data: ' + payload + '\r\n\r\ndata: [DONE]\r\n\r\n' : payload;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of [content.slice(0,7),content.slice(7,-7),content.slice(-7)])
          controller.enqueue(new TextEncoder().encode(part));
        controller.close();
      },
    });
    const event = { ...request(pending.kind),
      request: new Request('https://example.invalid/v1/chat/completions', {headers: {'x-fixture':'sample header'}}),
      response: new Response(body, {headers: {'content-type':stream ? 'text/event-stream' : 'application/json'}}),
    };
    captureReply(f.file,storage,event,pending);
    expect(await event.response.text()).toBe(content);
  }
  return { ...f, capture, spend, request, reply };
}

it.each(['late', 'failed'])('never credits a title on a %s generation dispatch save across a native checkpoint', async (timing) => {
  using f = auxiliary();
  using warn = spyOn(console,'warn').mockImplementation(() => {});
  openCode2Reservations(f.journal)('parent', new AbortController().signal, 'msg_root');
  f.provider.exec("INSERT INTO session_message VALUES('msg_root','parent',1,'user','{}')");
  const title = (await f.capture('title'))!;
  await f.reply(title, 7, true, 0.125);
  const gate = Promise.withResolvers<void>();
  const saving = captureAuxiliary(f.file, {
    async set(key, value) {
      await gate.promise;
      if (timing === 'failed') throw new Error('storage failed');
      f.provider.prepare('INSERT INTO kv VALUES(?,?)').run(auxiliaryNamespace + key, JSON.stringify(value));
    },
  }, f.request('generate'));
  f.step('native', 2, 4);
  f.provider.exec("UPDATE event_sequence SET seq=seq+1 WHERE aggregate_id='parent'");
  expect(f.source.advance('parent')).toMatchObject([{kind:'step'}]);
  gate.resolve();
  expect(Boolean(await saving)).toBe(timing === 'late');
  f.spend(7);
  const reader = openCode2ChargeSource(f.file, f.journal);
  expect(reader.advance('parent')).toMatchObject([{kind:'unattributed', model:null}]);
  expect(warn).toHaveBeenCalledWith(expect.any(String), 'parent', expect.objectContaining({
    message: 'Missing unique committed OpenCode title match',
  }));
  f.spend(7);
  f.provider.exec("UPDATE session_v2 SET title='sample output' WHERE id='parent'");
  reader.advance('parent');
  expect(reader.advance('parent')).toEqual([]);
  expect(f.journal.query(`SELECT sum(input_tokens) AS tokens, sum(cost_usd) AS cost,
    sum(turn_credit) AS credit, count(turn_id) AS owned FROM turn_usage WHERE input_tokens=7`).get())
    .toEqual({ tokens: 14, cost: 0.25, credit: 0, owned: 0 });
});

it.each(['same window', 'before reply', 'after reply', 'earlier charge', 'near match'])(
  'does not assign indistinguishable generation spend to a title (%s)', async (timing) => {
    using f = auxiliary();
    using warn = spyOn(console, 'warn').mockImplementation(() => {});
    openCode2Reservations(f.journal)('parent', new AbortController().signal, 'msg_root');
    f.provider.exec("INSERT INTO session_message VALUES('msg_root','parent',1,'user','{}')");
    const title = (await f.capture('title'))!;
    await f.capture('generate');
    expect(title.promptId).toBe('msg_root');
    function checkpoint() {
      f.step('native', 2, 3);
      f.provider.exec("UPDATE event_sequence SET seq=3 WHERE aggregate_id='parent'");
      f.source.advance('parent');
    }
    if (timing === 'before reply') checkpoint();
    if (timing === 'earlier charge') {
      f.spend(7);
      f.source.advance('parent');
    }
    await f.reply(title, 7, true, 0.125);
    if (timing === 'after reply') checkpoint();
    const reader = openCode2ChargeSource(f.file, f.journal);
    if (timing !== 'earlier charge') {
      f.spend(7);
      if (timing === 'near match') f.provider.exec("UPDATE session_v2 SET cost=1.6250000000000002 WHERE id='parent'");
      reader.advance('parent');
    }
    f.spend(7);
    reader.advance('parent');
    const replay = openCode2ChargeSource(f.file, f.journal);
    expect(replay.advance('parent')).toEqual([]);
    const charges = replay.recover('parent').filter((row) => row.kind !== 'step');
    expect(charges).toMatchObject([
      {kind:'unattributed', model:null, usage:{ input:7 }},
      {kind:'unattributed', model:null, usage:{ input:7 }},
    ]);
    expect(f.journal.query(`SELECT sum(input_tokens) AS tokens, sum(cost_usd) AS cost,
      sum(turn_credit) AS turns, count(turn_id) AS owned, count(model) AS models
      FROM turn_usage WHERE usage_key!='charge:native'`).get()).toEqual({
      tokens:14, cost:timing === 'near match' ? 0.2500000000000002 : 0.25, turns:0, owned:0, models:0,
    });
    expect(warn).toHaveBeenCalled();
  },
);

it.each([false, true])('requires matching request identities for equal replies (checkpoint between=%s)', async (split) => {
  using f = auxiliary();
  using warn = spyOn(console, 'warn').mockImplementation(() => {});
  const owner = openCode2Reservations(f.journal)('parent', new AbortController().signal, 'msg_root');
  f.provider.exec("INSERT INTO session_message VALUES('msg_root','parent',1,'user','{}')");
  const title = (await f.capture('title'))!;
  const generation = (await f.capture('generate'))!;
  await f.reply(generation, 7, false, 0.125);
  f.spend(7);
  if (split) f.source.advance('parent');
  await f.reply(title, 7, true, 0.125);
  f.spend(7);
  if (!split) f.provider.exec("UPDATE session_v2 SET title='sample output' WHERE id='parent'");
  const fresh = openCode2ChargeSource(f.file, f.journal);
  const rows = fresh.recover('parent');
  expect(rows).toHaveLength(2);
  if (split) {
    expect(rows).toMatchObject([{kind:'auxiliary', turnId:null}, {kind:'unattributed', model:null}]);
    expect(warn).toHaveBeenCalled();
  } else {
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind:'auxiliary',requestId:title.id,turnId:owner.turnId }),
      expect.objectContaining({ kind:'auxiliary',requestId:generation.id,turnId:null }),
    ]));
  }
  expect(fresh.advance('parent')).toEqual([]);
  expect(f.journal.query('SELECT sum(input_tokens) AS tokens,sum(cost_usd) AS cost,sum(turn_credit) AS turns,count(turn_id) AS owned FROM turn_usage').get())
    .toEqual({tokens:14,cost:0.25,turns:0,owned:split ? 0 : 1});
});

it('matches charged JSON and fragmented SSE by request ID across a checkpoint and journal reopen', async () => {
  using f = auxiliary();
  const owner = openCode2Reservations(f.journal)('parent',new AbortController().signal,'msg_bloom');
  f.provider.exec("INSERT INTO session_message VALUES('msg_bloom','parent',1,'user','{}')");
  const delayed = (await f.capture('title'))!;
  const fast = (await f.capture('generate'))!;
  await f.reply(fast, 11, false, 0.125);
  f.spend(11);
  const early = f.source.advance('parent');
  expect(early).toMatchObject([{kind:'auxiliary',requestId:fast.id,turnId:null,usage:{input:11}}]);
  f.provider.exec("INSERT INTO session_message VALUES('next','parent',2,'user','{}')");
  await f.reply(delayed, 13, true, 0.125);
  f.step('native', 3, 4);
  f.provider.exec("UPDATE event_sequence SET seq=seq+1 WHERE aggregate_id='parent'");
  f.source.advance('parent');
  f.provider.exec("UPDATE session_v2 SET title='sample output' WHERE id='parent'");
  f.spend(13);
  f.journal.exec("CREATE TRIGGER offline BEFORE INSERT ON turn_usage BEGIN SELECT RAISE(ABORT,'offline'); END");
  expect(() => f.source.advance('parent')).toThrow('offline');
  f.journal.exec('DROP TRIGGER offline');
  const fresh = openCode2ChargeSource(f.file,f.journal);
  expect(fresh.advance('parent')).toMatchObject([{
    kind:'auxiliary', requestId:delayed.id,turnId:owner.turnId, model:'sample/blue',usage:{input:13},
  }]);
  expect(fresh.recover('parent')).toHaveLength(3);
  expect(fresh.advance('parent')).toEqual([]);
  expect(f.journal.query("SELECT turn_id,turn_credit,supplemental,input_tokens FROM turn_usage WHERE input_tokens!=4 ORDER BY id").all()).toEqual([
    {turn_id:null,turn_credit:0,supplemental:0,input_tokens:11},
    {turn_id:owner.turnId,turn_credit:0,supplemental:1,input_tokens:13},
  ]);
  expect(JSON.stringify(f.provider.query('SELECT * FROM kv').all())).not.toMatch(/sample output|sample header/);
});

it.each(['no price','wrong price','wrong tokens','partial'])('keeps aggregate spend for %s reply evidence', async (scenario) => {
  using f = auxiliary();
  using warn = spyOn(console,'warn').mockImplementation(() => {});
  const a = (await f.capture('compaction'))!;
  const b = (await f.capture('generate'))!;
  await f.reply(b, 7, false, scenario === 'no price' ? undefined : 0.125);
  f.spend(7);
  if (scenario !== 'partial') await f.reply(a, scenario === 'wrong tokens' ? 9 : 8, true,
    scenario === 'no price' ? undefined : scenario === 'wrong price' ? 0.5 : 0.125);
  f.spend(8);
  expect(f.source.advance('parent')).toMatchObject([{kind:'unattributed',model:null,usage:{input:15,costUsd:'0.25'}}]);
  expect(f.source.advance('parent')).toEqual([]);
  expect(warn).toHaveBeenCalled();
  if (scenario === 'no price') expect(warn).toHaveBeenCalledWith(
    expect.any(String), 'generate', 'missing price or invalid usage',
  );
});

it('keeps a zero-cost rounding receipt when the reported price differs by one ULP', async () => {
  using f = auxiliary();
  const request = (await f.capture('generate'))!;
  await f.reply(request, 7, true, 0.125);
  f.spend(7);
  f.provider.exec("UPDATE session_v2 SET cost=1.6250000000000002 WHERE id='parent'");
  const rows = f.source.advance('parent');
  expect(rows).toMatchObject([
    { kind: 'auxiliary', usage: { costUsd: '0.125', input: 7 } },
    { kind: 'rounding', usage: { costUsd: '0', input: 0 }, remainderUsd: '0.0000000000000002' },
  ]);
  expect(f.journal.query('SELECT sum(cost_usd) AS usd FROM turn_usage').get()).toEqual({usd:0.125});
  expect(f.source.recover('parent')).toEqual(rows);
});

it('does not assign title regeneration with multiple inputs to the latest turn', async () => {
  using f = auxiliary();
  f.provider.exec(`INSERT INTO session_message VALUES('msg_first','parent',1,'user','{}');
    INSERT INTO session_message VALUES('msg_second','parent',2,'user','{}')`);
  expect((await f.capture('title'))!.promptId).toBeUndefined();
});

it.each(['oversize','error','multiple','broken','unsupported','endpoint','http'])(
  'passes through %s replies without saving or logging their contents', async (problem) => {
    using f = auxiliary();
    const pending = (await f.capture('generate'))!;
    const data = 'data: {"usage":{"prompt_tokens":7,"completion_tokens":0,"total_tokens":7,"cost":0.125}}\n\n';
    const extra = problem === 'oversize' ? 'x'.repeat(256 * 1024) : problem === 'multiple' ? data :
      problem === 'error' ? 'data: {"error":"private message"}\n\n' : 'data: {"private message":\ndata: 0}\n\n';
    const content = data + extra + 'data: [DONE]\n\n';
    const event = {
      ...f.request('generate'),
      request: new Request('https://example.invalid/' + (problem === 'endpoint' ? 'other' : 'chat/completions')),
      response: new Response(content, {status: problem === 'http' ? 403 : 200,
        headers: {'content-type': problem === 'unsupported' ? 'text/plain' : 'text/event-stream'}}),
    };
    using warn = spyOn(console,'warn').mockImplementation(() => {});
    let stored = false;
    captureReply(f.file, {set:async () => {stored=true;}},event,pending);
    expect(await event.response.text()).toBe(content);
    expect(stored).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private message');
  },
);

it('propagates cancellation before usage without making a receipt', async () => {
  using f = auxiliary();
  const pending = (await f.capture('generate'))!;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode('data: {}\n\n')); },
    cancel() { cancelled = true; },
  });
  const event = { ...f.request('generate'), request: new Request('https://example.invalid/chat/completions'),
    response:new Response(stream, {headers:{'content-type':'text/event-stream'}}) };
  let stored = false;
  using warn = spyOn(console,'warn').mockImplementation(() => {});
  captureReply(f.file, {set:async () => {stored=true;}},event,pending);
  const reader = event.response.body!.getReader();
  await reader.read();
  await reader.cancel();
  expect(cancelled).toBe(true);
  expect(stored).toBe(false);
  expect(warn).toHaveBeenCalledWith(expect.any(String), 'generate', 'consumer cancelled');
});

it('recovers distinct auxiliary intervals across a failed journal write and replay', async () => {
  using f = auxiliary();
  await f.capture('primary');
  expect(f.provider.prepare('SELECT * FROM kv').all()).toEqual([]);
  await f.capture('title');
  f.spend(10);
  f.step('native', 2, 5);
  f.provider.exec("UPDATE event_sequence SET seq=3 WHERE aggregate_id='parent'");
  await f.capture('generate');
  f.spend(14);
  await f.capture('compaction');
  f.spend(21);
  f.journal.exec(`CREATE TRIGGER refuse_interval BEFORE INSERT ON turn_usage WHEN NEW.usage_key LIKE 'charge:interval:%'
    BEGIN SELECT RAISE(ABORT,'interval unavailable'); END`);
  expect(() => f.source.advance('parent')).toThrow('interval unavailable');
  expect(f.journal.prepare('SELECT * FROM turn_usage').all()).toEqual([]);
  f.journal.exec('DROP TRIGGER refuse_interval');
  const reader = openCode2ChargeSource(f.file, f.journal);
  const rows = reader.advance('parent');
  expect(rows).toMatchObject([
    { kind: 'step', id: 'native', usage: { input: 5 } },
    { kind: 'unattributed', boundary: { kind: 'title' }, usage: { input: 10, costUsd: '0.125' },
      stepCosts: [{id: 'native', costUsd: '0.125'}] },
    { kind: 'unattributed', boundary: { kind: 'generate' }, usage: { input: 14, costUsd: '0.125' } },
    { kind: 'unattributed', boundary: { kind: 'compaction' }, usage: { input: 21, costUsd: '0.125' } },
  ]);
  expect(reader.recover('parent')).toEqual(rows);
  expect(reader.advance('parent')).toEqual([]);
  expect(f.journal.prepare(`SELECT sum(input_tokens) AS tokens, sum(cost_usd) AS cost, sum(turn_credit) AS turns,
      count(DISTINCT usage_key) AS charges FROM turn_usage`).get()).toEqual({ tokens: 50, cost: 0.5, turns: 0, charges: 4 });
});

it('assigns an in-flight boundary to the next half-open checkpoint interval', async () => {
  using f = auxiliary();
  await f.capture('title');
  f.spend(5);
  await f.capture('generate');
  expect(f.source.advance('parent')).toMatchObject([{ boundary: { kind: 'title' }, usage: { input: 5 } }]);
  f.spend(8);
  expect(f.source.advance('parent')).toMatchObject([{ boundary: { kind: 'generate' }, usage: { input: 8 } }]);
  expect(f.source.advance('parent')).toEqual([]);
});

it('recovers a checkpoint created before auxiliary sequences were available', async () => {
  using f = fixture();
  using warn = spyOn(console, 'warn').mockImplementation(() => {});
  f.source.baseline('parent');
  f.provider.exec("INSERT INTO event_sequence VALUES('parent',5); UPDATE session_v2 SET tokens_input=304 WHERE id='parent'");
  expect(f.source.advance('parent')).toMatchObject([{ kind: 'unattributed', usage: { input: 4 } }]);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('without auxiliary boundaries'), 'parent');
  expect(f.source.advance('parent')).toEqual([]);
});

it.each(['collision', 'corrupt', 'missing', 'excess', 'wrong namespace', 'no kv', 'no sequence', 'parent', 'cost', 'tokens'])('preserves aggregate spend on %s boundary evidence', async (scenario) => {
  using f = auxiliary();
  using warn = spyOn(console, 'warn').mockImplementation(() => {});
  if (scenario === 'missing') {
    await captureAuxiliary(f.file, { async set() { throw new Error('storage failed'); } }, f.request('title'));
  } else {
    await f.capture('title');
    if (scenario === 'corrupt') f.provider.exec("UPDATE kv SET value='{'");
    if (scenario === 'collision') await f.capture('generate');
    if (scenario === 'no kv') f.provider.exec('DROP TABLE kv');
    if (scenario === 'wrong namespace') f.provider.exec("UPDATE kv SET key='other:' || key");
    if (scenario === 'parent') f.provider.exec("UPDATE kv SET value=json_set(value,'$.balance.parentID','other')");
    if (scenario === 'cost') f.provider.exec("UPDATE kv SET value=json_set(value,'$.balance.costUsd',1.5)");
    if (scenario === 'tokens') f.provider.exec("UPDATE kv SET value=json_set(value,'$.balance.input','300')");
    if (scenario === 'excess') for (let i = 0; i < 128; i++) {
      f.provider.exec("UPDATE event_sequence SET seq=seq+1 WHERE aggregate_id='parent'");
      await f.capture('compaction');
    }
  }
  f.spend(10);
  if (scenario === 'no sequence') f.provider.exec('DROP TABLE event_sequence');
  const rows = f.source.advance('parent');
  expect(rows).toMatchObject([{ kind: 'unattributed', model: null, usage: { input: 10, costUsd: '0.125' } }]);
  expect(rows[0]).not.toHaveProperty('boundary');
  expect(warn).toHaveBeenCalled();
  if (scenario === 'excess') expect(warn).toHaveBeenCalledWith(expect.stringContaining('request limit'), 'parent', 128);
  if (scenario === 'missing') expect(warn).toHaveBeenCalledWith(expect.stringContaining('boundary unavailable'), 'title', expect.any(Error));
  expect(f.source.advance('parent')).toEqual([]);
});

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

it.each(['same', 'different', 'third differs', 'missing'])('resolves every coalesced wake before assigning spend (%s)', (mode) => {
  using f = fixture();
  f.source.baseline('parent');
  const reserve = openCode2Reservations(f.journal);
  const signal = new AbortController().signal;
  const { turnId } = reserve('parent', signal, 'msg_first');
  const input = f.provider.prepare('INSERT INTO session_message VALUES(?,?,?,?,?)');
  const tool = f.provider.prepare("INSERT INTO session_part VALUES(?,'parent',?,'tool',?)");
  input.run('msg_first', 'parent', 1, 'user', '{}');
  f.step('launch', 2, 1);
  input.run('idle1', 'parent', 3, 'idle', '{}');
  reserve('parent', signal, 'msg_other');
  input.run('msg_other', 'parent', 4, 'user', '{}');
  f.step('other', 5, 1);
  input.run('idle2', 'parent', 6, 'idle', '{}');
  for (let i = 0; i < (mode === 'third differs' ? 3 : 2); i++) {
    const child = 'leaf-' + i;
    const step = (mode === 'different' && i === 1) || i === 2 ? 'other' : 'launch';
    const prompt = 'prompt-' + i;
    const notice = 'notice-' + i;
    f.provider.prepare("INSERT INTO session_v2(id,parent_id) VALUES(?,'parent')").run(child);
    input.run(prompt, child, 1, 'user', JSON.stringify({ metadata: { nanoclawLaunch: step } }));
    tool.run(step, i, JSON.stringify({
      name: 'subagent', state: { status: 'completed', input: {}, metadata: {
        sessionID: child, nanoclawPrompt: prompt, nanoclawWake: mode === 'missing' && i === 1 ? undefined : notice,
      } },
    }));
    input.run(notice, 'parent', 7 + i, 'synthetic', JSON.stringify({ metadata: { source: 'subagent', childID: child } }));
  }
  f.step('wake', 10, 8);
  const owner = mode === 'same' ? turnId : null;
  expect(f.source.advance('parent').at(-1)).toMatchObject({ id: 'wake', turnId: owner });
  const replay = openCode2ChargeSource(f.file, f.journal);
  expect(replay.recover('parent').at(-1)).toMatchObject({ id: 'wake', turnId: owner });
  expect(replay.advance('parent')).toEqual([]);
    expect(f.journal.prepare("SELECT turn_id FROM opencode2_periods WHERE session='parent' AND opening='notice-0'").get())
      .toEqual({ turn_id: owner });
  expect(f.journal.prepare("SELECT turn_id,turn_credit,input_tokens FROM turn_usage WHERE usage_key='charge:wake'").all())
    .toEqual([{ turn_id: owner, turn_credit: 0, input_tokens: 8 }]);
});

it.each(['same batch', 'reopened', 'reuse', 'shell', 'other child', 'unrelated job', 'steering', 'undelivered', 'ambiguous'])(
  'uses the exact native notification to account for a parent wake (%s)', (scenario) => {
    using f = fixture();
    f.source.baseline('parent');
    const reserve = openCode2Reservations(f.journal);
    const signal = new AbortController().signal;
    const original = reserve('parent', signal, 'msg_launch', 'msg_launch', 'high', 'medium');
    const input = f.provider.prepare('INSERT INTO session_message VALUES(?,?,?,?,?)');
    input.run('msg_launch', 'parent', 1, 'user', '{}');
    f.step('launch', 2, 4);
    const tool = f.provider.prepare("INSERT INTO session_part VALUES('launch','parent',?,'tool',?)");
    const metadata = { sessionID: 'child', nanoclawPrompt: 'opening', nanoclawWake: 'notice' };
    const call = JSON.stringify({ name: 'subagent', state: { status: 'completed', input: { sessionID: 'child' }, metadata } });
    tool.run(0, call);
    if (scenario === 'ambiguous') tool.run(1, call);
    input.run('idle', 'parent', 3, 'idle', '{}');
    if (scenario === 'steering') input.run('prior', 'child', 1, 'user', '{}');
    if (scenario !== 'undelivered')
      input.run('opening', 'child', 2, 'user', JSON.stringify({ metadata: { nanoclawLaunch: 'launch' } }));
    const next = reserve('parent', signal, 'msg_next');
    input.run('msg_next', 'parent', 4, 'user', '{}');
    f.step('followup', 5, 5);
    if (scenario === 'reuse') {
      input.run('child-idle', 'child', 3, 'idle', '{}');
      input.run('second', 'child', 4, 'user', JSON.stringify({ metadata: { nanoclawLaunch: 'followup' } }));
      f.provider.prepare("INSERT INTO session_part VALUES('followup','parent',0,'tool',?)")
        .run(JSON.stringify({
          name: 'subagent', state: { status: 'completed', input: { sessionID: 'child' },
            metadata: { sessionID: 'child', nanoclawPrompt: 'second', nanoclawWake: 'next-notice' } },
        }));
    }
    input.run('idle2', 'parent', 6, 'idle', '{}');
    if (scenario !== 'same batch') f.source.advance('parent');
    const notice = scenario === 'reuse' ? 'next-notice' : scenario === 'unrelated job' ? 'other' : 'notice';
    input.run(notice, 'parent', 7, 'synthetic', JSON.stringify({
      metadata: { source: scenario === 'shell' ? 'shell' : 'subagent', childID: scenario === 'other child' ? 'other' : 'child' },
    }));
    f.step('wake', 8, 9);
    const restarted = openCode2ChargeSource(f.file, f.journal);
    const owner = scenario === 'reuse' ? next.turnId : ['same batch', 'reopened'].includes(scenario) ? original.turnId : null;
    expect(restarted.advance('parent').at(-1)).toMatchObject({ id: 'wake', turnId: owner });
    expect(restarted.advance('parent')).toEqual([]);
    expect(restarted.recover('parent').at(-1)).toMatchObject({ id: 'wake', turnId: owner });
    expect(f.journal.prepare("SELECT turn_id,turn_credit,input_tokens,effort FROM turn_usage WHERE usage_key='charge:wake'").all())
      .toEqual([{ turn_id: owner, turn_credit: 0, input_tokens: 9, effort: null }]);
  },
);

it.each(['shell wake', 'interrupted reuse'])('does not infer an owner from historical text after %s', (scenario) => {
  using f = fixture();
  const reserve = openCode2Reservations(f.journal);
  const signal = new AbortController().signal;
  const input = f.provider.prepare('INSERT INTO session_message VALUES(?,?,?,?,?)');
  const tool = f.provider.prepare("INSERT INTO session_part VALUES(?,'parent',0,'tool',?)");
  const call = (prompt: string, description: string, target?: string, status = 'completed') =>
    JSON.stringify({
      name: 'subagent',
      state: { status, input: { prompt, description, sessionID: target }, metadata: { sessionID: 'child' } },
    });
  f.source.baseline('parent');
  const first = reserve('parent', signal, 'msg_first');
  input.run('msg_first', 'parent', 1, 'user', '{}');
  f.step('create', 2, 2);
  tool.run('create', call('begin', 'Original title'));
  f.step('steer', 3, 2);
  tool.run('steer', call('same words', 'Steering', 'child'));
  input.run('idle', 'parent', 4, 'idle', '{}');
  input.run('opening', 'child', 1, 'user', JSON.stringify({ text: 'You are a subagent spawned by another session.\nbegin' }));
  input.run('steering', 'child', 2, 'user', JSON.stringify({ text: 'same words' }));
  f.step('initial', 3, 3, 'child');
  input.run('child-idle', 'child', 4, 'idle', '{}');
  f.source.advance('parent');
  const second = reserve('parent', signal, 'msg_second');
  input.run('msg_second', 'parent', 5, 'user', '{}');
  f.step('reuse', 6, 3);
  tool.run('reuse', call('same words', 'Later title', 'child', scenario === 'shell wake' ? 'completed' : 'error'));
  input.run('idle2', 'parent', 7, 'idle', '{}');
  input.run('next', 'child', 5, 'user', JSON.stringify({ text: 'same words' }));
  f.step('next-step', 6, 7, 'child');
  input.run('child-idle2', 'child', 7, 'idle', '{}');
  if (scenario === 'shell wake') {
    input.run('shell-result', 'child', 8, 'synthetic', JSON.stringify({ metadata: { source: 'shell', jobID: 'sample' } }));
    f.step('background', 9, 8, 'child');
    input.run('report', 'parent', 8, 'synthetic', JSON.stringify({
      metadata: { source: 'subagent', childID: 'child' }, description: 'Original title',
    }));
    f.step('wake', 9, 9);
  }
  const rows = f.source.advance('parent');
  const id = scenario === 'shell wake' ? 'wake' : 'next-step';
  expect(rows.find((row) => row.id === id)).toMatchObject({ turnId: null });
  const reopened = openCode2ChargeSource(f.file, f.journal);
  const parent = reopened.recover('parent');
  expect(parent.find((row) => row.id === 'create')).toMatchObject({ turnId: first.turnId });
  expect(parent.find((row) => row.id === 'reuse')).toMatchObject({ turnId: second.turnId });
  expect([...parent, ...reopened.recover('child')].find((row) => row.id === id)).toMatchObject({ turnId: null });
});

it.each(['missing','steered','linked'])('waits for the parent launch before binding a child (%s)', (mode) => {
  using f = fixture();
  const reserve = openCode2Reservations(f.journal);
  const signal = new AbortController().signal;
  const input = f.provider.prepare('INSERT INTO session_message VALUES(?,?,?,?,?)');
  const launch = f.provider.prepare("INSERT INTO session_part VALUES(?,'parent',0,'tool',?)");
  const call = (prompt: string, sessionID?: string, nanoclawPrompt?: string) =>
    JSON.stringify({
      name: 'subagent',
      state: {
        status: 'completed',
        input: { prompt, description: prompt, sessionID },
        metadata: { sessionID: 'child', nanoclawPrompt },
      },
    });
  f.source.baseline('parent');
  reserve('parent', signal, 'msg_initial');
  input.run('msg_initial', 'parent', 1, 'user', '{}');
  f.step('create', 2, 2);
  launch.run('create', call('begin'));
  if (mode === 'steered') {
    f.step('steer', 3, 2);
    launch.run('steer', call('check leaves', 'child'));
  }
  input.run('idle', 'parent', 4, 'idle', '{}');
  f.source.advance('parent');
  const newer = reserve('parent', signal, 'msg_next');
  input.run('msg_next', 'parent', 5, 'user', '{}');
  input.run('reuse', 'parent', 6, 'assistant', '{}');
  launch.run('reuse', call('check leaves', 'child', mode === 'linked' ? 'child-next' : undefined));
  input.run('child-idle', 'child', 1, 'idle', '{}');
  input.run('child-next', 'child', 2, 'user', JSON.stringify({ metadata: { nanoclawLaunch: 'reuse' } }));
  f.step('ready', 3, 9, 'child');
  f.source.drainIdle();
  expect(f.source.advance('parent')).toEqual([]);
  expect(() => f.source.recover('child')).toThrow('parent before its child');
  expect(f.journal.prepare("SELECT * FROM opencode2_periods WHERE session='child'").all()).toEqual([]);
  f.provider.exec(`UPDATE session_message SET data='{"time":{"completed":123}}' WHERE id='reuse'`);
  expect(f.source.advance('parent')).toMatchObject([
    { id: 'reuse', turnId: newer.turnId },
    { id: 'ready', turnId: mode === 'linked' ? newer.turnId : null },
  ]);
});

it.each(['before visit', 'after failed write', 'after commit', 'within grace'])(
  'closes ownership per charge when the parent finishes %s', (timing) => {
    using f = fixture();
    const now = Date.now();
    using clock = spyOn(Date, 'now').mockReturnValue(now);
    const { turnId } = openCode2Reservations(f.journal)('parent', new AbortController().signal, 'msg_owner');
    f.source.baseline('parent');
    f.source.baseline('child');
    f.provider.exec(`INSERT INTO session_message VALUES('msg_owner','parent',1,'user','{}');
      INSERT INTO session_message VALUES('launch','parent',2,'assistant','{}');
      INSERT INTO session_part VALUES('launch','parent',0,'tool',
        '{"name":"subagent","state":{"status":"completed","metadata":{"sessionID":"child","nanoclawPrompt":"opening"}}}');
      INSERT INTO session_message VALUES('opening','child',1,'user','{"metadata":{"nanoclawLaunch":"launch"}}')`);
    f.step('older', 2, 7, 'child');
    clock.mockReturnValue(now + 60000);
    f.step('younger', 3, 11, 'child');
    clock.mockReturnValue(now + 90000);
    using warn = spyOn(console, 'warn').mockImplementation(() => {});
    if (timing === 'after failed write') {
      f.journal.exec("CREATE TRIGGER fail BEFORE INSERT ON turn_usage BEGIN SELECT RAISE(ABORT,'refused'); END");
      expect(() => f.source.drainIdle('offline')).toThrow('refused');
      expect(f.journal.prepare('SELECT * FROM opencode2_usage_journal').all()).toEqual([]);
      f.journal.exec('DROP TRIGGER fail');
    }
    if (timing === 'after commit') f.source.drainIdle('offline');
    const timely = timing === 'within grace';
    f.provider.prepare("UPDATE session_message SET data=? WHERE id='launch'").run(
      JSON.stringify({time: {completed: now + (timely ? 89999 : 90001)}}),
    );
    clock.mockReturnValue(now + 180000);
    const restarted = openCode2ChargeSource(f.file, f.journal);
    for (let i = 0; i < 6; i++) restarted.drainIdle('offline');
    const replay = openCode2ChargeSource(f.file, f.journal);
    const rows = replay.recover('child').filter((r) => r.kind === 'step');
    expect(rows).toMatchObject([
      {id:'older', turnId: timely ? turnId : null, periodId:'opening'},
      {id:'younger', turnId, periodId:'opening'},
    ]);
    if (!timely) expect(rows[0]).toMatchObject({
      unresolvedParentStep: 'launch', ownerClosedAt: new Date(now + 90000).toISOString(),
    });
    expect(rows[1]).not.toHaveProperty('ownerClosedAt');
    expect(replay.advance('parent')).toEqual([]);
    expect(f.journal.prepare("SELECT turn_id,input_tokens,turn_credit FROM turn_usage WHERE usage_key IN ('charge:older','charge:younger') ORDER BY id").all()).toEqual([
      {turn_id: timely ? turnId : null, input_tokens:7,turn_credit:0},
      {turn_id: turnId,input_tokens:11,turn_credit:0},
    ]);
    expect(warn).toHaveBeenCalledTimes(timely ? 0 : 1);
  },
);

it.each([false, true])('advances offline past live visits to an expired child (restart=%s)', (restart) => {
  using f = fixture();
  f.source.baseline('parent');
  f.provider.exec(`INSERT INTO session_v2(id,parent_id) VALUES ('z-child','parent');
    INSERT INTO session_message VALUES('launch','parent',1,'assistant','{}');
    INSERT INTO session_message VALUES('opening','z-child',1,'user','{"metadata":{"nanoclawLaunch":"launch"}}')`);
  f.step('late', 2, 7, 'z-child');
  f.source.drainIdle('offline');
  using _clock = spyOn(Date, 'now').mockReturnValue(Date.now() + 90001);
  using warn = spyOn(console, 'warn').mockImplementation(() => {});
  const charges = () => f.journal.prepare('SELECT usage_key,turn_id,turn_credit,input_tokens FROM turn_usage').all();
  let reader = openCode2ChargeSource(f.file, f.journal);
  for (let i = 0; i < 4; i++) {
    if (restart) reader = openCode2ChargeSource(f.file, f.journal);
    reader.drainIdle('live');
    if (i === 0) expect(charges()).toEqual([]);
    reader.drainIdle('offline');
    expect(charges()).toHaveLength(1);
  }
  expect(charges()).toEqual([{ usage_key: 'charge:late', turn_id: null, turn_credit: 0, input_tokens: 7 }]);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(f.provider.prepare("SELECT id FROM session_message WHERE type='user'").all()).toEqual([{ id: 'opening' }]);
});

it.each([false, true])('continues offline session and sibling scans across restarts (live first=%s)', (liveFirst) => {
  using f = fixture();
  f.source.baseline('parent');
  f.provider.exec(`INSERT INTO session_v2(id,parent_id) VALUES ('z-child','parent');
    INSERT INTO session_v2(id) VALUES ('a-first');
    INSERT INTO session_message VALUES('launch','parent',1,'assistant','{}');
    INSERT INTO session_message VALUES('opening','z-child',1,'user','{"metadata":{"nanoclawLaunch":"launch"}}')`);
  f.source.enroll('a-first');
  f.step('early',1,2,'a-first');
  f.step('sibling',1,3,'child');
  f.step('late',2,7,'z-child');
  using _clock = spyOn(Date,'now').mockReturnValue(Date.now()+90001);
  using warn = spyOn(console,'warn').mockImplementation(() => {});
  for (let n=0;n<16;n++) {
    using db = new Database(f.journal.filename, { create:false, readwrite:true });
    const reader = openCode2ChargeSource(f.file,db);
    if (liveFirst) reader.drainIdle('live');
    reader.drainIdle('offline');
  }
  expect(f.journal.prepare('SELECT usage_key FROM turn_usage ORDER BY usage_key').all()).toEqual([
    {usage_key:'charge:early'},{usage_key:'charge:late'},{usage_key:'charge:sibling'},
  ]);
  expect(warn).toHaveBeenCalledTimes(1);
});

it.each([false, true])('bounds an incomplete launch across offline restarts (reused=%s)', (reused) => {
  using f = fixture();
  const now = Date.now();
  using clock = spyOn(Date, 'now').mockReturnValue(now);
  const reserve = openCode2Reservations(f.journal);
  f.source.baseline('parent');
  if (reused) {
    f.step('created', 1, 3);
    f.provider.exec(`INSERT INTO session_part VALUES('created','parent',0,'tool',
      '{"name":"subagent","state":{"status":"completed","metadata":{"sessionID":"child"}}}');
      INSERT INTO session_message VALUES('idle','parent',2,'idle','{}')`);
    f.source.advance('parent');
  }
  const { turnId } = reserve('parent', new AbortController().signal, 'msg_owner');
  f.provider.exec(`INSERT INTO session_message VALUES('msg_owner','parent',3,'user','{}');
    INSERT INTO session_message VALUES('launch','parent',4,'assistant','{}');
    INSERT INTO session_part VALUES('launch','parent',0,'tool',
      '{"name":"subagent","state":{"status":"completed","input":{"sessionID":"child"},"metadata":{"sessionID":"child","nanoclawPrompt":"opening"}}}');
    INSERT INTO session_message VALUES('opening','child',1,'user','{"metadata":{"nanoclawLaunch":"launch"}}');
    INSERT INTO session_v2(id) VALUES('unrelated')`);
  f.step('expense', 2, 7, 'child');
  f.source.enroll('unrelated');
  f.step('separate', 1, 11, 'unrelated');
  const visits = (state: 'live' | 'offline') => {
    using db = new Database(f.journal.filename, { create: false, readwrite: true });
    const reader = openCode2ChargeSource(f.file, db);
    for (let n = 0; n < 5; n++) reader.drainIdle(state);
  };
  const charges = () => f.journal.prepare(
    "SELECT input_tokens, cost_usd, turn_id, turn_credit FROM turn_usage WHERE usage_key='charge:expense'",
  ).all();
  visits('offline');
  clock.mockReturnValue(now + 89999);
  visits('offline');
  expect(charges()).toEqual([]);
  expect(f.journal.prepare("SELECT input_tokens FROM turn_usage WHERE usage_key='charge:separate'").all())
    .toEqual([{ input_tokens: 11 }]);
  clock.mockReturnValue(now + 90000);
  visits('live');
  expect(charges()).toEqual([]);
  using warn = spyOn(console, 'warn').mockImplementation(() => {});
  visits('offline');
  const expected = [{ input_tokens: 7, cost_usd: 0.125, turn_id: null, turn_credit: 0 }];
  expect(charges()).toEqual(expected);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('incomplete parent'), 'child', 'expense', 'launch');
  visits('offline');
  expect(f.journal.prepare("SELECT json_extract(receipt,'$.unresolvedParentStep') AS step FROM opencode2_usage_journal WHERE charge_id='expense'").all())
    .toEqual([{ step: 'launch' }]);
  f.provider.exec(`UPDATE session_message SET data='{"time":{"completed":123}}' WHERE id='launch'`);
  const reopened = openCode2ChargeSource(f.file, f.journal);
  expect(reopened.advance('parent')).toMatchObject([{ id: 'launch', turnId }]);
  expect(reopened.recover('child')).toMatchObject([{ id: 'expense', turnId: null, unresolvedParentStep: 'launch' }]);
  f.step('later', 3, 2, 'child');
  expect(reopened.advance('child')).toMatchObject([{ id: 'later', periodId: 'opening', turnId }]);
  visits('offline');
  expect(charges()).toEqual(expected);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(f.provider.prepare("SELECT id FROM session_message WHERE type='user' ORDER BY id").all())
    .toEqual([{ id: 'msg_owner' }, { id: 'opening' }]);
});

it('drains newer parent work past a permanently unfinished launch before charging its reused child', () => {
  using f = fixture();
  f.source.baseline('parent');
  f.step('created', 1, 3);
  f.provider.exec(`INSERT INTO session_part VALUES('created','parent',0,'tool',
    '{"name":"subagent","state":{"status":"completed","metadata":{"sessionID":"child"}}}')`);
  f.source.advance('parent');
  f.provider.exec(`INSERT INTO session_message VALUES('launch','parent',4,'assistant','{}');
    INSERT INTO session_message VALUES('idle','parent',5,'idle','{}');
    INSERT INTO session_message VALUES('opening','child',1,'user','{"metadata":{"nanoclawLaunch":"launch"}}')`);
  f.step('expense', 2, 7, 'child');
  f.step('later', 6, 11);
  using _clock = spyOn(Date, 'now').mockReturnValue(Date.now() + 90001);
  using warn = spyOn(console, 'warn').mockImplementation(() => {});
  const reader = openCode2ChargeSource(f.file, f.journal);
  for (let i = 0; i < 8; i++) reader.drainIdle('offline');
  expect(f.journal.prepare("SELECT usage_key,input_tokens FROM turn_usage ORDER BY id").all()).toEqual([
    { usage_key: 'charge:created', input_tokens: 3 },
    { usage_key: 'charge:later', input_tokens: 11 },
    { usage_key: 'charge:expense', input_tokens: 7 },
  ]);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(f.provider.prepare("SELECT data FROM session_message WHERE id='launch'").get()).toEqual({ data: '{}' });
});

it('commits the overdue prefix without expiring a newer child period or counting its balance early', () => {
  using f = fixture();
  const now = Date.now();
  using clock = spyOn(Date, 'now').mockReturnValue(now);
  f.source.baseline('parent');
  f.source.baseline('child');
  const reserve = openCode2Reservations(f.journal);
  const signal = new AbortController().signal;
  const input = f.provider.prepare('INSERT INTO session_message VALUES(?,?,?,?,?)');
  function period(seq: number) {
    const key = 'msg_' + seq;
    const owner = reserve('parent', signal, key);
    const launch = 'launch-' + seq;
    const prompt = 'opening-' + seq;
    input.run(key, 'parent', seq, 'user', '{}');
    input.run(launch, 'parent', seq + 1, 'assistant', '{}');
    f.provider.prepare("INSERT INTO session_part VALUES(?,'parent',0,'tool',?)").run(launch, JSON.stringify({
      name: 'subagent', state: { status: 'completed', input: { sessionID: 'child' },
        metadata: { sessionID: 'child', nanoclawPrompt: prompt } },
    }));
    input.run(prompt, 'child', seq, 'user', JSON.stringify({ metadata: { nanoclawLaunch: launch } }));
    f.step('expense-' + seq, seq + 1, seq, 'child');
    return owner.turnId;
  }
  period(1);
  input.run('idle', 'parent', 3, 'idle', '{}');
  input.run('child-idle', 'child', 3, 'idle', '{}');
  clock.mockReturnValue(now + 90000);
  const newer = period(4);
  const charges = () => f.journal.prepare(
    "SELECT turn_id,input_tokens,turn_credit FROM turn_usage WHERE usage_key LIKE 'charge:expense-%' ORDER BY id",
  ).all();
  using warn = spyOn(console, 'warn').mockImplementation(() => {});
  f.journal.exec(`CREATE TRIGGER unavailable BEFORE INSERT ON turn_usage
    BEGIN SELECT RAISE(ABORT,'journal unavailable'); END`);
  expect(() => f.source.drainIdle('offline')).toThrow('journal unavailable');
  expect(warn).not.toHaveBeenCalled();
  expect(charges()).toEqual([]);
  f.journal.exec('DROP TRIGGER unavailable');
  const reopened = openCode2ChargeSource(f.file, f.journal);
  reopened.drainIdle('offline');
  expect(charges()).toEqual([]);
  reopened.drainIdle('offline');
  const overdue = { turn_id: null, input_tokens: 1, turn_credit: 0 };
  expect(charges()).toEqual([overdue]);
  expect(f.journal.prepare("SELECT sum(input_tokens) AS input FROM turn_usage").get()).toEqual({ input: 1 });
  f.provider.exec(`UPDATE session_message SET data='{"time":{"completed":123}}' WHERE id IN ('launch-1','launch-4')`);
  reopened.advance('parent');
  reopened.recover('child');
  expect(charges()).toEqual([overdue, { turn_id: newer, input_tokens: 4, turn_credit: 0 }]);
  expect(f.journal.prepare("SELECT sum(input_tokens) AS input FROM turn_usage").get()).toEqual({ input: 5 });
});

it.each(['completed', 'missing'])('defers offline child billing until the parent step is %s', (outcome) => {
  using f = fixture();
  f.source.baseline('parent');
  const { turnId } = openCode2Reservations(f.journal)('parent', new AbortController().signal, 'msg_owner');
  f.provider.exec(`INSERT INTO session_message VALUES('msg_owner','parent',1,'user','{}');
    INSERT INTO session_message VALUES('launch','parent',2,'assistant','{}');
    INSERT INTO session_part VALUES('launch','parent',0,'tool',
      '{"name":"subagent","state":{"status":"completed","metadata":{"sessionID":"child","nanoclawPrompt":"opening"}}}');
    INSERT INTO session_message VALUES('opening','child',1,'user','{"metadata":{"nanoclawLaunch":"launch"}}')`);
  f.step('expense', 2, 7, 'child');
  const offline = openCode2ChargeSource(f.file, f.journal);
  offline.drainIdle('offline');
  offline.drainIdle('offline');
  expect(f.journal.prepare("SELECT step_count FROM opencode2_usage_checkpoint WHERE session_id='child'").get())
    .toEqual({ step_count: 0 });
  expect(f.journal.prepare('SELECT * FROM opencode2_periods').all()).toEqual([]);
  const charges = () => f.journal.prepare(
    "SELECT turn_id, turn_credit, input_tokens FROM turn_usage WHERE usage_key='charge:expense'",
  ).all();
  expect(charges()).toEqual([]);
  if (outcome === 'completed') {
    f.provider.exec(`UPDATE session_message SET data='{"time":{"completed":123}}' WHERE id='launch'`);
  } else {
    f.provider.exec("DELETE FROM session_part WHERE message_id='launch'; DELETE FROM session_message WHERE id='launch'");
  }
  const restarted = openCode2ChargeSource(f.file, f.journal);
  for (let i = 0; i < 6; i++) restarted.drainIdle('offline');
  restarted.advance('parent');
  restarted.recover('child');
  expect(charges()).toEqual([{ turn_id: outcome === 'completed' ? turnId : null, turn_credit: 0, input_tokens: 7 }]);
});

it('defers a discovered child until its linked launch is journaled and keeps child effort unknown', () => {
  using f = fixture();
  f.source.baseline('parent');
  f.source.baseline('child');
  const { turnId } = openCode2Reservations(f.journal)('parent', new AbortController().signal, 'msg_owner', 'msg_owner', 'high', 'medium');
  f.provider.exec("INSERT INTO session_message VALUES('msg_owner','parent',1,'user','{}')");
  f.step('launch', 2, 4);
  f.provider.exec(`INSERT INTO session_part VALUES('launch','parent',0,'tool',
    '{"name":"subagent","state":{"status":"completed","metadata":{"sessionID":"child","nanoclawPrompt":"opening"}}}');
    INSERT INTO session_message VALUES('opening','child',1,'user','{"metadata":{"nanoclawLaunch":"launch"}}')`);
  f.step('expense', 2, 7, 'child');
  f.provider.exec(`UPDATE session_message SET data=json_set(data,'$.model.id','green','$.model.variant','low')
    WHERE id='expense'`);
  expect(() => f.source.recover('child')).toThrow('parent before its child');
  expect(f.journal.prepare('SELECT * FROM opencode2_periods').all()).toEqual([]);
  f.source.advance('parent');
  expect(f.source.recover('child')).toMatchObject([{ turnId, usage: { input: 7 } }]);
  expect(f.journal.prepare('SELECT turn_id, model, effort, effort_requested FROM turn_usage ORDER BY id').all())
    .toEqual([
      { turn_id: turnId, model: 'sample/blue', effort: 'high', effort_requested: 'medium' },
      { turn_id: turnId, model: 'sample/green', effort: null, effort_requested: null },
    ]);
});

it.each(['wrong prompt', 'wrong step', 'duplicate', 'incomplete'])('keeps a child charge unassigned on %s launch evidence', (problem) => {
  using f = fixture();
  f.source.baseline('parent');
  openCode2Reservations(f.journal)('parent', new AbortController().signal, 'msg_root');
  const input = f.provider.prepare('INSERT INTO session_message VALUES(?,?,?,?,?)');
  input.run('msg_root', 'parent', 1, 'user', '{}');
  f.step('launch', 2, 4);
  const call = JSON.stringify({
    name: 'subagent',
    state: {
      status: problem === 'incomplete' ? 'error' : 'completed',
      input: { sessionID: 'child' },
      metadata: { sessionID: 'child', nanoclawPrompt: problem === 'wrong prompt' ? 'other' : 'opening' },
    },
  });
  const tool = f.provider.prepare("INSERT INTO session_part VALUES('launch','parent',?,'tool',?)");
  tool.run(0, call);
  if (problem === 'duplicate') tool.run(1, call);
  f.source.advance('parent');
  f.source.baseline('child');
  input.run('opening', 'child', 1, 'user', JSON.stringify({
    metadata: { nanoclawLaunch: problem === 'wrong step' ? 'another' : 'launch' },
  }));
  f.step('expense', 2, 7, 'child');
  expect(f.source.recover('child')).toMatchObject([{ turnId: null, usage: { input: 7 } }]);
});

it.each(['reserved', 'linked'])('recovers a %s child period after a failed write without borrowing a newer reservation', (mode) => {
  using f = fixture();
  const reserve = openCode2Reservations(f.journal);
  const signal = new AbortController().signal;
  f.source.baseline('parent');
  const input = f.provider.prepare('INSERT INTO session_message VALUES(?,?,?,?,?)');
  const tool = f.provider.prepare("INSERT INTO session_part VALUES(?,'parent',0,'tool',?)");
  function dispatch(seq: number, prompt: string) {
    const id = 'msg_' + seq;
    const { turnId } = reserve('parent', signal, id);
    input.run(id, 'parent', seq, 'user', '{}');
    f.step('launch-' + seq, seq + 1, 4);
    tool.run(
      'launch-' + seq,
      JSON.stringify({
        name: 'subagent',
        state: {
          status: 'completed',
          input: { prompt, description: 'Inspect', sessionID: seq === 1 ? undefined : 'child' },
          metadata: { sessionID: 'child', nanoclawPrompt: mode === 'linked' ? (seq === 1 ? 'msg_start' : 'msg_again') : undefined },
        },
      }),
    );
    input.run('idle-' + seq, 'parent', seq + 2, 'idle', '{}');
    return turnId;
  }
  const original = dispatch(1, 'check petals');
  if (mode === 'reserved') expect(reserve('child', signal, 'msg_start', 'msg_1').turnId).toBe(original);
  input.run(
    'msg_start',
    'child',
    1,
    'user',
    JSON.stringify({ metadata: { nanoclawLaunch: 'launch-1' }, text: 'You are a subagent spawned by another session.\ncheck petals' }),
  );
  f.step('late', 2, 9, 'child');
  input.run('end', 'child', 3, 'idle', '{}');
  const newer = dispatch(4, 'check leaves');
  if (mode === 'reserved') expect(reserve('child', signal, 'msg_again', 'msg_4').turnId).toBe(newer);
  input.run('msg_again', 'child', 4, 'user', JSON.stringify({ metadata: { nanoclawLaunch: 'launch-4' }, text: 'check leaves' }));
  f.step('reuse', 5, 7, 'child');
  input.run(
    'wake',
    'parent',
    7,
    'synthetic',
    JSON.stringify({
      metadata: { source: 'subagent', childID: 'child' },
      description: 'Inspect',
    }),
  );
  f.step('ambiguous', 8, 2);
  f.journal.exec(`CREATE TRIGGER offline BEFORE INSERT ON opencode2_usage_journal WHEN NEW.session_id='child'
    BEGIN SELECT RAISE(ABORT,'child offline'); END`);
  expect(() => f.source.advance('parent')).toThrow('child offline');
  expect(f.journal.prepare("SELECT * FROM opencode2_periods WHERE session='child'").all()).toEqual([]);
  f.journal.exec('DROP TRIGGER offline');
  const restarted = openCode2ChargeSource(f.file, f.journal);
  expect(restarted.advance('parent')).toMatchObject([
    { id: 'late', periodId: 'msg_start', turnId: original, usage: { input: 9 } },
    { id: 'reuse', periodId: 'msg_again', turnId: newer, usage: { input: 7 } },
  ]);
  expect(restarted.recover('parent').at(-1)).toMatchObject({ id: 'ambiguous', turnId: null });
  expect(restarted.advance('parent')).toEqual([]);
  f.journal.exec("DELETE FROM opencode2_usage_checkpoint WHERE session_id='child'");
  expect(() => restarted.advance('parent')).toThrow('Missing OpenCode usage baseline');
});

it('refuses an older checkpoint with receipts that never reached the mailbox', () => {
  using f = fixture();
  f.source.baseline('parent');
  f.step('legacy', 1, 12);
  f.source.advance('parent');
  f.journal.exec(`DELETE FROM turn_usage;
    CREATE TABLE prior AS SELECT session_id,balance,step_count,step_hash,charge_hash,through_seq,tail_hash
      FROM opencode2_usage_checkpoint;
    DROP TABLE opencode2_usage_checkpoint;
    ALTER TABLE prior RENAME TO opencode2_usage_checkpoint`);
  expect(() => openCode2ChargeSource(f.file, f.journal)).toThrow('pre-rollup');
  expect(f.journal.prepare('SELECT charge_id FROM opencode2_usage_journal').all()).toEqual([{ charge_id: 'legacy' }]);
});

it('retries the entire receipt when its mailbox increment cannot commit', () => {
  using f = fixture();
  f.source.baseline('parent');
  const { turnId } = openCode2Reservations(f.journal)('parent', new AbortController().signal, 'msg_owner');
  f.provider.exec("INSERT INTO session_message VALUES('msg_owner','parent',1,'user','{}')");
  f.step('initial-step', 2, 7);
  f.journal.exec('CREATE TRIGGER unavailable BEFORE INSERT ON turn_usage BEGIN SELECT RAISE(IGNORE); END');
  expect(() => f.source.advance('parent')).toThrow('charge insert was skipped');
  expect(f.journal.prepare('SELECT * FROM opencode2_usage_journal').all()).toEqual([]);
  f.journal.exec('DROP TRIGGER unavailable');
  const next = openCode2ChargeSource(f.file, f.journal);
  next.advance('parent');
  f.step('late-step', 3, 9);
  next.advance('parent');
  next.recover('parent');
  expect(
    f.journal.prepare('SELECT usage_key, turn_id, turn_credit, input_tokens FROM turn_usage ORDER BY id').all(),
  ).toEqual([
    { usage_key: 'charge:initial-step', turn_id: turnId, turn_credit: 1, input_tokens: 7 },
    { usage_key: 'charge:late-step', turn_id: turnId, turn_credit: 0, input_tokens: 9 },
  ]);
});

it('drains one idle session per tick after reopen and revisits claimed and locked sessions', () => {
  using f = fixture();
  f.source.baseline('parent');
  f.source.baseline('child');
  f.provider.exec("UPDATE session_v2 SET time_suspended=1 WHERE id='child'");
  f.step('child-step', 1, 4, 'child');
  f.provider.exec("UPDATE session_v2 SET tokens_input=tokens_input+6, cost=cost+0.25 WHERE id='parent'");
  using journal = new Database(f.journal.filename, { create: false, readwrite: true });
  journal.exec('PRAGMA busy_timeout=5000');
  const source = openCode2ChargeSource(f.file, journal);
  const rows = () => journal.prepare('SELECT input_tokens,turn_id,turn_credit FROM turn_usage ORDER BY id').all();
  source.drainIdle();
  expect(rows()).toEqual([]);
  f.journal.exec('BEGIN IMMEDIATE');
  expect(() => source.drainIdle()).toThrow(/locked|busy/i);
  f.journal.exec('ROLLBACK');
  expect(journal.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 });
  f.provider.exec("UPDATE session_v2 SET time_suspended=NULL WHERE id='child'");
  source.drainIdle();
  expect(rows()).toEqual([{ input_tokens: 4, turn_id: null, turn_credit: 0 }]);
  source.drainIdle();
  const changes = journal.prepare('SELECT total_changes() AS n');
  const before = changes.get();
  source.drainIdle();
  source.drainIdle();
  expect(changes.get()).toEqual(before);
  expect(rows()).toEqual([
    { input_tokens: 4, turn_id: null, turn_credit: 0 },
    { input_tokens: 6, turn_id: null, turn_credit: 0 },
  ]);
});

it('rechecks the provider file identity after cold startup', () => {
  using f = fixture();
  const missing = f.file + '.new';
  const cold = openCode2ChargeSource(missing, f.journal);
  cold.drainIdle();
  fs.linkSync(f.journal.filename, missing);
  expect(() => cold.enroll('parent')).toThrow('inside OpenCode');
});

it('does not wait for the outbound lock during initial schema creation', () => {
  using f = fixture();
  using writer = new Database(f.file + '.outbound');
  using blocker = new Database(writer.filename);
  writer.exec('PRAGMA busy_timeout=5000');
  blocker.exec('BEGIN IMMEDIATE');
  const start = performance.now();
  expect(() => openCode2ChargeSource(f.file, writer)).toThrow(/locked|busy/i);
  expect(performance.now() - start).toBeLessThan(1000);
  expect(writer.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 });
  blocker.exec('ROLLBACK');
  openCode2ChargeSource(f.file, writer).baseline('parent');
  expect(writer.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 });
}, 10000);

it('commits 300 idle steps in resumable batches and reconciles auxiliary usage only once', () => {
  using f = fixture();
  f.source.baseline('parent');
  f.provider.transaction(() => {
    for (let i = 1; i <= 300; i++) f.step('step-' + i, i, 1);
  })();
  const state = () =>
    f.journal
      .prepare(
        `SELECT step_count, through_seq,
    (SELECT count(*) FROM opencode2_usage_journal) AS receipts,
    (SELECT sum(input_tokens) FROM turn_usage) AS tokens,
    (SELECT sum(cost_usd) FROM turn_usage) AS cost FROM opencode2_usage_checkpoint`,
      )
      .get();
  f.source.drainIdle();
  expect(state()).toEqual({ step_count: 128, through_seq: 128, receipts: 129, tokens: 128, cost: 16 });
  f.provider.exec("UPDATE session_v2 SET tokens_input=tokens_input+5, cost=cost+0.25 WHERE id='parent'");
  using db = new Database(f.journal.filename, { create: false, readwrite: true });
  const reopened = openCode2ChargeSource(f.file, db);
  db.exec(`CREATE TRIGGER fail_batch BEFORE UPDATE ON opencode2_usage_checkpoint
    BEGIN SELECT RAISE(ABORT,'batch offline'); END`);
  expect(() => reopened.drainIdle()).toThrow('batch offline');
  expect(state()).toEqual({ step_count: 128, through_seq: 128, receipts: 129, tokens: 128, cost: 16 });
  db.exec('DROP TRIGGER fail_batch');
  reopened.drainIdle();
  expect(state()).toEqual({ step_count: 256, through_seq: 256, receipts: 258, tokens: 256, cost: 32 });
  reopened.drainIdle();
  const final = { step_count: 300, through_seq: 300, receipts: 303, tokens: 305, cost: 37.75 };
  expect(state()).toEqual(final);
  reopened.drainIdle();
  const intervals = reopened.recover('parent').filter((row) => row.kind !== 'step');
  expect(intervals.map((row) => row.stepCosts.length)).toEqual([128, 128, 44]);
  expect(intervals.map((row) => row.kind)).toEqual(['balanced', 'balanced', 'unattributed']);
  expect(intervals.flatMap((row) => row.stepCosts.map((step) => step.id))).toEqual(
    Array.from({ length: 300 }, (_, i) => 'step-' + (i + 1)),
  );
  let opening = '1.5';
  for (const { interval, stepCosts, remainderUsd } of intervals) {
    expect(interval.beforeUsd).toBe(opening);
    const sum = stepCosts.reduce((total, step) => total + Number(step.costUsd), 0);
    expect(Number(interval.afterUsd) - Number(interval.beforeUsd) - sum).toBe(Number(remainderUsd));
    opening = interval.afterUsd;
  }
  expect(opening).toBe('39.25');
  expect(db.prepare('SELECT count(*) AS n FROM turn_usage').get()).toEqual({ n: 301 });
  expect(intervals.filter((row) => row.kind === 'unattributed')).toMatchObject([
    { usage: { input: 5, costUsd: '0.25' } },
  ]);
  expect(state()).toEqual(final);
});

it('recovers committed steps after restart without removing an unfinished assistant row', () => {
  using f = fixture();
  f.source.baseline('child');
  f.provider.exec("INSERT INTO session_message VALUES('unfinished','child',1,'assistant','{}')");
  f.step('later', 2, 2, 'child');
  f.provider.transaction(() => {
    for (let i = 3; i <= 130; i++) f.step('extra-' + i, i, 1, 'child');
  })();
  using db = new Database(f.journal.filename, { create: false, readwrite: true });
  const restarted = openCode2ChargeSource(f.file, db);
  restarted.drainIdle();
  expect(f.journal.prepare('SELECT count(*) AS n FROM turn_usage').get()).toEqual({ n: 128 });
  restarted.drainIdle();
  restarted.drainIdle();
  expect(db.prepare('SELECT count(*) AS n, sum(input_tokens) AS tokens FROM turn_usage').get()).toEqual({
    n: 129, tokens: 130,
  });
  expect(restarted.recover('child').filter((row) => row.kind === 'step')).toHaveLength(129);
  expect(f.provider.prepare("SELECT data FROM session_message WHERE id='unfinished'").get()).toEqual({ data: '{}' });
});

it('recovers a claimed root only offline, once without clearing the claim or submitting a prompt', () => {
  using f = fixture();
  f.source.baseline('parent');
  const { turnId } = openCode2Reservations(f.journal)('parent', new AbortController().signal, 'msg_root');
  f.provider.exec(`INSERT INTO session_message VALUES('msg_root','parent',1,'user','{}');
    UPDATE session_v2 SET time_suspended=1 WHERE id='parent'`);
  f.step('committed', 2, 11);
  using journal = new Database(f.journal.filename, { create: false, readwrite: true });
  const restarted = openCode2ChargeSource(f.file, journal);
  const rows = () => journal.prepare('SELECT turn_id, turn_credit, input_tokens FROM turn_usage').all();
  restarted.drainIdle('live');
  expect(rows()).toEqual([]);
  restarted.drainIdle('offline');
  restarted.drainIdle('offline');
  expect(rows()).toEqual([{ turn_id: turnId, turn_credit: 1, input_tokens: 11 }]);
  expect(f.provider.prepare("SELECT time_suspended FROM session_v2 WHERE id='parent'").get()).toEqual({ time_suspended: 1 });
  expect(f.provider.prepare("SELECT id FROM session_message WHERE type='user'").all()).toEqual([{ id: 'msg_root' }]);
});

it('finds a billed child after a crash before the parent tool completes', () => {
  using f = fixture();
  f.provider.exec("INSERT INTO session_v2(id) VALUES ('root')");
  f.source.enroll('root');
  f.provider.exec(`INSERT INTO session_message VALUES('launch','root',1,'assistant','{}');
    INSERT INTO session_part VALUES('launch','root',0,'tool','{"name":"subagent","state":{"status":"running"}}');
    INSERT INTO session_v2(id,parent_id) VALUES ('leaf','root');
    UPDATE session_v2 SET time_suspended=1 WHERE id IN ('root','leaf')`);
  f.step('billed', 1, 7, 'leaf');
  f.step('unrelated', 1, 17, 'child');
  using db = new Database(f.journal.filename, { create: false, readwrite: true });
  const restarted = openCode2ChargeSource(f.file, db);
  using warn = spyOn(console, 'warn').mockImplementation(() => {});
  for (let i = 0; i < 6; i++) restarted.drainIdle('live');
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('still deferred'), 'root', 3);
  const charges = () => db.prepare<{usage_key: string}, []>('SELECT usage_key, input_tokens, turn_id, turn_credit FROM turn_usage').all();
  expect(charges()).toEqual([]);
  expect(db.prepare("SELECT step_count FROM opencode2_usage_checkpoint WHERE session_id='leaf'").get()).toEqual({ step_count: 0 });
  for (let i = 0; i < 6; i++) restarted.drainIdle('offline');
  expect(f.provider.prepare("SELECT time_suspended FROM session_v2 WHERE id='leaf'").get()).toEqual({ time_suspended: 1 });
  expect(charges()).toEqual([{ usage_key: 'charge:billed', input_tokens: 7, turn_id: null, turn_credit: 0 }]);
  f.provider.exec(`UPDATE session_v2 SET time_suspended=NULL WHERE id='root';
    UPDATE session_part SET data='{"name":"subagent","state":{"status":"completed","metadata":{"sessionID":"leaf"}}}' WHERE message_id='launch';
    UPDATE session_message SET data='{"time":{"completed":123}}' WHERE id='launch'`);
  expect(restarted.advance('root')).toMatchObject([{ id: 'launch' }]);
  expect(restarted.advance('root')).toEqual([]);
  expect(charges().filter((row) => row.usage_key === 'charge:billed')).toHaveLength(1);
  expect(restarted.recover('leaf')).toMatchObject([{ id: 'billed', turnId: null }]);
});

it.each(['IMMEDIATE', 'EXCLUSIVE', 'DEFERRED'])('recovers once without blocking on a %s lock after dispatch', (lock) => {
  using f = fixture();
  applyOutboundPragmas(f.journal);
  f.source.baseline('parent');
  f.step('pending', 1, 4);
  using blocker = new Database(f.journal.filename);
  blocker.exec('BEGIN ' + lock);
  if (lock === 'DEFERRED') blocker.prepare('SELECT * FROM opencode2_usage_checkpoint').all();
  const start = performance.now();
  expect(() => f.source.advance('parent')).toThrow(/locked|busy/i);
  expect(performance.now() - start).toBeLessThan(1500);
  expect(f.journal.inTransaction).toBe(false);
  blocker.exec('ROLLBACK');
  expect(f.journal.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 });
  expect(f.journal.prepare('SELECT step_count FROM opencode2_usage_checkpoint').get()).toEqual({ step_count: 0 });
  expect(f.journal.prepare('SELECT * FROM turn_usage').all()).toEqual([]);
  expect(f.provider.prepare("SELECT tokens_input FROM session_v2 WHERE id='parent'").get()).toEqual({ tokens_input: 304 });
  expect(f.source.advance('parent').map((row) => row.id)).toEqual(['pending']);
  expect(f.source.advance('parent')).toEqual([]);
  expect(f.source.recover('parent').map((row) => row.id)).toEqual(['pending']);
}, 15000);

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
  f.provider.exec('DELETE FROM session_message WHERE seq=2001');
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
