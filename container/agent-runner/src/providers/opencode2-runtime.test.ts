import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, jest, mock, spyOn } from 'bun:test';

import { _resetConfig, _setConfigForTest } from '../config.js';
import { applyOutboundPragmas, getInboundDb, getOutboundDb } from '../mailbox/sqlite/connection.js';
import { openCode2Reservations } from '../modules/mailbox/opencode2-reservations.js';
import { initTestSessionDb, initTestSessionDbAt, closeSessionDb } from '../modules/mailbox/testing.js';
import { getWorkContinuation, queueWorkContinuation } from '../modules/mailbox/session-state.js';
import { getPendingMessages, markProcessing } from '../db/messages-in.js';
import { getContinuation, setContinuation } from '../db/session-state.js';
import { clearStaleProcessingAcks } from '../db/container-state.js';
import { CUT_TURN_TASK, processQuery, runPollLoop } from '../poll-loop.js';
import { MEMORY_SESSION_HOOK } from '../memory/session-hook.js';
import { createProvider } from './factory.js';
import { openCode2Plugins } from './opencode2-plugins.js';
import './opencode2.js';
import { ProviderRequestRejectedError } from './types.js';
import { rules, InvalidOpenCode2Session } from './opencode2-session.js';
import { openCode2Runtime } from './opencode2-runtime.js';
import { OpenCode2StartupFailure } from './opencode2-lease.js';
import { OpenCode2ServerUnconfirmed } from './opencode2-pool.js';

const model = { id: 'test', providerID: 'sample', variant: 'low' };
const sessionID = 'ses_sample';
const location = { directory: '/sample' };
const event = (type: string, data: Record<string, unknown> = {}) => ({ type, data: { sessionID, ...data } });
const connected = event('server.connected');
const delivery = event('session.inbox.delivered', { inboxID: 'msg_new' });
const done = event('session.execution.succeeded');
const ended = (text: string, ordinal = 0) => event('session.text.ended', { text, ordinal });

function fixture(...batches: ReturnType<typeof event>[][]) {
  const order: string[] = [];
  const lifetime = new AbortController();
  const blocked = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let pulse: () => void;
  let selected = model;
  let subscribed: AbortSignal;
  const close = mock(async () => lifetime.abort());
  const verify = mock(async () => {
    order.push('verify');
  });
  const reservePrompt = mock(async () => {
    order.push('reserve');
    return 'msg_new';
  });
  const prompt = mock(async ({ id, sessionID }: { id: string; sessionID: string }) => {
    order.push('prompt');
    return { id, sessionID };
  });
  const permissions = rules(false);
  const session = {
    update: mock(async () => {}),
    interrupt: mock(async () => {}),
    inbox: { cancel: mock(async () => {}) },
    message: {
      get: mock(async (_: unknown): Promise<any> => {
        throw Object.assign(new Error('Message not found'), { _tag: 'MessageNotFoundError' });
      }),
    },
    form: {
      list: mock(async () => [] as any[]),
      reply: mock(async (_: unknown) => {}),
      cancel: mock(async (_: unknown, _opts: unknown) => {}),
    },
    create: mock(async () => ({ id: sessionID, model, location, permissions })),
    get: mock(async () => ({ id: sessionID, model: selected, location, permissions })),
    switchModel: mock(async (input: { model: typeof model }) => {
      selected = input.model;
    }),
    prompt,
  };
  const subscribe = mock(({ onActivity, signal }: { onActivity: () => void; signal: AbortSignal }) => {
    pulse = onActivity;
    subscribed = signal;
    const batch = batches.shift()!;
    return (async function* () {
      for (const item of batch) {
        if (item.type === 'silent') {
          blocked.resolve();
          await resume.promise;
        }
        if (item.type === 'server.connected') order.push('connected');
        yield item;
      }
    })();
  });
  const lease = {
    client: {
      session,
      shell: { remove: mock(async (_: unknown) => {}) },
      event: { subscribe },
      plugin: { list: mock() },
      experimental: {
        migration: { v1: { status: mock(async () => ({ status: 'completed' })) } },
        session: { wait: mock(async () => {}) },
        job: { list: mock(async () => [] as any[]), cancel: mock(async (_: unknown) => {}) },
      },
      message: { list: mock(async () => ({ data: [{ id: 'msg_old', type: 'assistant' }] as any[], cursor: {} })) },
      model: {
        list: mock(async () => ({
          data: [{ providerID: 'sample', id: 'test', variants: ['low', 'medium', 'high', 'max'].map((id) => ({ id })) }],
        })),
      },
      form: { list: mock(async () => ({ location, data: [] as any[] })) },
      permission: {
        request: { list: mock(async () => ({ location, data: [] })) },
        list: mock(async () => [] as any[]),
        reply: mock(async (_: unknown) => {}),
      },
    },
    cwd: location.directory,
    plugins: { verify, plugins: [] },
    signal: lifetime.signal,
    submissions: { tail: Promise.resolve() },
    isReaped: mock(() => false),
    close,
  };
  const seen: string[] = [];
  const turn = { model, text: 'input', reservePrompt, onEvent: (item: { type: string }) => seen.push(item.type) };
  return {
    lease,
    providerLifetime: new AbortController(),
    charges: {
      enroll: mock((_id: string) => {}),
      advance: mock((_id: string) => [] as never[]),
      drainIdle: mock(() => {}),
    },
    client: lease.client,
    runtime: openCode2Runtime(lease),
    other: openCode2Runtime({ ...lease }),
    turn,
    seen,
    session,
    verify,
    subscribe,
    close,
    order,
    blocked: blocked.promise,
    resume: resume.resolve,
    pulse: () => pulse(),
    released: () => subscribed.aborted,
  };
}

const providerLifetimes = new Set<AbortController>();
afterEach(() => {
  for (const lifetime of providerLifetimes) lifetime.abort();
  providerLifetimes.clear();
});

function registered(
  f: ReturnType<typeof fixture>,
  mismatch = false,
  open = async () => f.lease,
  charges = () => f.charges,
  selection: { model?: string; effort?: string; env?: Record<string, string> } = { model: 'sample/test', effort: 'low' },
) {
  providerLifetimes.add(f.providerLifetime);
  const policy = JSON.stringify({ plugins: openCode2Plugins('/workspace/plugins/bootstrap', false).plugins });
  const read = spyOn(fs, 'readFileSync').mockReturnValueOnce(policy);
  try {
    const options = {
      model: selection.model,
      effort: selection.effort,
      env: {
        ...selection.env,
        NANOCLAW_OPENCODE2_MCP_TOOLS: '{}',
        NANOCLAW_OPENCODE2_POLICY_SHA256: createHash('sha256').update(policy).update('{}').digest('hex'),
      },
      openCode2: {
        lifetime: f.providerLifetime.signal,
        lease: open,
        charges,
        reservePrompt: mismatch ? () => ({ promptId: 'msg_other', turnId: 'other' }) : openCode2Reservations(),
      },
    };
    const provider = createProvider('opencode2', options);
    provider.registerMemorySessionHook(MEMORY_SESSION_HOOK);
    return provider;
  } finally {
    read.mockRestore();
  }
}
const input = { cwd: location.directory, prompt: 'start' };
const consume = async <T>(events: AsyncIterable<T>) => {
  const rows = [];
  for await (const value of events) rows.push(value);
  return rows;
};

describe('OpenCode 2 mailbox follow-ups', () => {
  const routing = {
    platformId: 'sample',
    channelType: 'discord',
    threadId: null,
    inReplyTo: 'initial',
    quietStatus: false,
    taskRun: false,
    selfWake: false,
  };
  function pending(id: string) {
    getInboundDb()
      .prepare(
        "INSERT INTO messages_in (id,kind,timestamp,status,trigger,content) VALUES (?, 'chat', ?, 'pending', 1, ?)",
      )
      .run(id, new Date().toISOString(), JSON.stringify({ sender: 'Operator', text: 'follow me' }));
  }
  function run(q: ReturnType<ReturnType<typeof registered>['query']>) {
    return processQuery(q, routing, [], 'opencode2', undefined, 'start', undefined, { ultracode: false });
  }
  for (const [row, name, failure] of [
    ['ambiguous', 'does not re-admit an ambiguous submitted follow-up', 'not resent'],
    ['unsent', 'retains the reserved ID when releasing an unsent follow-up', 'did not connect'],
    ['missing', 'releases a follow-up when its POST explicitly reports a missing session', 'continuation lost'],
  ] as const) {
    it(
      name,
      async () => {
        initTestSessionDb();
        _setConfigForTest({ provider: 'opencode2' });

        const first = event(delivery.type),
          second = event(delivery.type);
        const f = fixture(
          [connected, first, ended('<internal>ok</internal>'), done],
          row === 'unsent' ? [done] : [connected, second, event('session.tool.called')],
          [connected, second, ended('<internal>ok</internal>'), done],
        );
        if (row === 'missing')
          f.session.prompt
            .mockImplementationOnce(async ({ id, sessionID }) => ({ id, sessionID }))
            .mockRejectedValueOnce({ _tag: 'SessionNotFoundError' });
        const provider = registered(f);
        const q = provider.query(input);
        Object.assign(first.data, { inboxID: q.initialPromptId });
        const push = q.push;
        let follow: string | void;
        q.push = (...args) => {
          follow = push(...args);
          Object.assign(second.data, { inboxID: follow });
          return follow;
        };
        f.client.message.list
          .mockResolvedValueOnce({ data: [{ id: 'earlier', type: 'assistant' }], cursor: {} })
          .mockRejectedValueOnce(new Error('history unavailable'));
        pending(row);
        try {
          await expect(run(q)).rejects.toThrow(failure);
          expect(follow).toMatch(/^msg_/);
          expect(f.session.prompt).toHaveBeenCalledTimes(row === 'unsent' ? 1 : 2);
          expect(getWorkContinuation()).toBeUndefined();
          const replay = getPendingMessages().map((m) => m.id);
          if (row === 'ambiguous') {
            expect(replay).toEqual([]);
            expect(
              getOutboundDb().prepare('SELECT status FROM processing_ack WHERE message_id=?').get(row),
            ).toMatchObject({ status: 'completed' });
          } else {
            expect(replay).toEqual([row]);
            expect(provider.query({ ...input, inboundMessageIds: replay }).initialPromptId).toBe(follow);
            const stop = new AbortController();
            const query = provider.query.bind(provider);
            const prompts: string[] = [];
            provider.query = (request) => {
              prompts.push(request.prompt);
              const turn = query(request);
              turn.end();
              return turn;
            };
            provider.onExchangeComplete = () => stop.abort();
            await runPollLoop({
              provider,
              providerName: 'opencode2',
              cwd: location.directory,
              worktreeBaseline: null,
              signal: AbortSignal.any([stop.signal, AbortSignal.timeout(2500)]),
            });
            expect(prompts).toEqual([expect.stringContaining('follow me')]);
            expect(prompts[0]).not.toContain(CUT_TURN_TASK);
          }
        } finally {
          q.abort();
          closeSessionDb();
          _resetConfig();
        }
      },
      12000,
    );
  }
  it('keeps the pushed continue_work owner when a crash after usage replays it as an opening turn', async () => {
    const { outbound } = initTestSessionDb();
    _setConfigForTest({ provider: 'opencode2' });
    const stop = new AbortController();
    try {
      const queued = queueWorkContinuation('finish the sample report');
      if (!queued.accepted) throw new Error('expected a queued continuation');
      const first = event(delivery.type);
      const pushed = event(delivery.type);
      const resumed = event(delivery.type);
      const answer = ended('<internal>no reply</internal>');
      const f = fixture([connected, first, answer, done], [connected, pushed, answer, done]);
      const query = registered(f).query(input);
      Object.assign(first.data, { inboxID: query.initialPromptId });
      const push = query.push;
      query.push = (...args) => {
        const id = push(...args);
        Object.assign(pushed.data, { inboxID: id });
        query.end();
        return id;
      };
      // Freeze the durable state at the crash boundary, after the continuation's usage write.
      outbound.exec(`CREATE TEMP TRIGGER crash_before_clear BEFORE DELETE ON session_state
        WHEN OLD.key = 'work_continuation' AND (SELECT count(*) FROM turn_usage) = 2
        BEGIN SELECT RAISE(IGNORE); END`);
      await run(query);
      outbound.exec('DROP TRIGGER crash_before_clear');
      expect(getWorkContinuation()).toMatchObject({ id: queued.continuation.id, phase: 'running' });
      const usage = () =>
        (outbound.prepare('SELECT turn_id FROM turn_usage ORDER BY id').all() as { turn_id: string }[]).map(
          (row) => row.turn_id,
        );
      const [opening, owned] = usage();
      expect(owned).toBeTruthy();
      expect(owned).not.toBe(opening);

      // The host counts the attempt and releases the previous runner's claim before respawn.
      outbound.exec(`UPDATE session_state SET value = json_remove(json_set(value, '$.phase', 'queued', '$.resume_attempts', 1), '$.runner_id')
        WHERE key = 'work_continuation'`);
      const retry = fixture([connected, resumed, answer, done]);
      const provider = registered(retry);
      retry.session.prompt.mockImplementationOnce(async ({ id, sessionID }) => {
        Object.assign(resumed.data, { inboxID: id });
        return { id, sessionID };
      });
      provider.onExchangeComplete = ({ status }) => {
        if (status === 'completed') stop.abort();
      };
      await runPollLoop({
        provider,
        providerName: 'opencode2',
        cwd: location.directory,
        worktreeBaseline: null,
        signal: AbortSignal.any([stop.signal, AbortSignal.timeout(2500)]),
      });
      expect(getWorkContinuation()).toBeUndefined();
      expect(retry.session.prompt).toHaveBeenCalledTimes(1);
      expect(resumed.data.inboxID).not.toBe(pushed.data.inboxID);
      expect(usage()).toEqual([opening, owned]);
      expect(outbound.prepare('SELECT turn_id FROM opencode2_prompt_reservations WHERE prompt_id=?').get(resumed.data.inboxID)).toEqual({
        turn_id: owned,
      });
      expect(outbound.prepare('SELECT owner_key FROM opencode2_turns WHERE turn_id=?').get(owned)).toEqual({
        owner_key: 'work:' + queued.continuation.id,
      });
    } finally {
      stop.abort();
      closeSessionDb();
      _resetConfig();
    }
  }, 8000);

  it.each(['task-list policy change', 'missing session at POST'])(
    'starts a fresh session with the same turn owner on %s',
    async (reason) => {
      initTestSessionDb();
      _setConfigForTest({ provider: 'opencode2' });
      const first = event(delivery.type);
      const missing = reason === 'missing session at POST';
      const f = fixture(...(missing ? [[connected]] : []), [
        connected,
        first,
        ended('<internal>no reply</internal>'),
        done,
      ]);
      const provider = registered(f);
      const query = provider.query.bind(provider);
      const prompts: string[] = [];
      provider.query = (request) => {
        const turn = query(request);
        prompts.push(turn.initialPromptId!);
        turn.end();
        return turn;
      };
      const stop = new AbortController();
      provider.onExchangeComplete = ({ status }) => {
        if (status === 'completed') stop.abort();
      };
      const old = 'ses_prior';
      setContinuation('opencode2', old);
      f.session.get.mockResolvedValueOnce({ id: old, model, location, permissions: rules(!missing) });
      if (missing) f.session.prompt.mockRejectedValueOnce({ _tag: 'SessionNotFoundError' });
      f.session.prompt.mockImplementationOnce(async ({ id, sessionID }) => {
        Object.assign(first.data, { inboxID: id });
        return { id, sessionID };
      });
      pending('settings-change');
      try {
        await runPollLoop({
          provider,
          providerName: 'opencode2',
          cwd: location.directory,
          worktreeBaseline: null,
          signal: AbortSignal.any([stop.signal, AbortSignal.timeout(2500)]),
        });
        expect(f.session.get).toHaveBeenCalledWith({ sessionID: old }, expect.anything());
        expect(f.session.update).not.toHaveBeenCalled();
        expect(f.session.create).toHaveBeenCalledTimes(1);
        expect(f.charges.enroll.mock.calls).toEqual([[sessionID]]);
        expect(f.charges.advance.mock.calls).toEqual(missing ? [[old], [sessionID]] : [[sessionID]]);
        expect(f.session.prompt.mock.calls.map(([p]) => p.sessionID)).toEqual(missing ? [old, sessionID] : [sessionID]);
        expect(new Set(prompts).size).toBe(2);
        const db = getOutboundDb();
        const turns = db.prepare('SELECT owner_key, turn_id FROM opencode2_turns').all() as {
          owner_key: string;
          turn_id: string;
        }[];
        expect(turns).toEqual([{ owner_key: prompts[0], turn_id: expect.any(String) }]);
        const { turn_id } = turns[0];
        expect(db.prepare('SELECT prompt_id,turn_id FROM opencode2_prompt_reservations ORDER BY rowid').all()).toEqual(
          (missing ? prompts : prompts.slice(1)).map((prompt_id) => ({ prompt_id, turn_id })),
        );
        expect(db.prepare("SELECT turn_id FROM turn_usage WHERE provider='opencode2'").all()).toEqual([{ turn_id }]);
        expect(getContinuation('opencode2')).toBe(sessionID);
      } finally {
        stop.abort();
        closeSessionDb();
        _resetConfig();
      }
    },
    8000,
  );
  it.each(['reader', 'writer', 'wake'])('reclaims a deferred batch after shared journal cleanup (%s)', async (kind) => {
    const wake = kind === 'wake';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-lock-'));
    const { outbound: writer } = initTestSessionDbAt(path.join(dir, 'outbound.db'));
    _setConfigForTest({ provider: 'opencode2' });
    const stop = new AbortController();
    let unlock: ReturnType<typeof setTimeout> | undefined;
    try {
      using blocker = new Database(writer.filename);
      if (wake) writer.exec('PRAGMA busy_timeout=0');
      else applyOutboundPragmas(writer);
      const first = event(delivery.type);
      const f = fixture([connected, first, ended('<internal>ok</internal>'), done]);
      let delayed = 0;
      let dispatchedWhileLocked = false;
      const lock = writer.transaction(() => []);
      f.charges.advance.mockImplementationOnce(() => {
        if (kind === 'reader') {
          blocker.exec('BEGIN');
          blocker.prepare('SELECT * FROM opencode2_turns').all();
        } else blocker.exec('BEGIN IMMEDIATE');
        if (wake) {
          try {
            return lock.immediate();
          } finally {
            blocker.exec('ROLLBACK');
            pending('replacement-only');
            getInboundDb().exec("UPDATE messages_in SET on_wake=1 WHERE id='replacement-only'");
          }
        }
        const start = performance.now();
        unlock = setTimeout(() => {
          delayed = performance.now() - start;
          dispatchedWhileLocked = f.session.prompt.mock.calls.length > 0;
          blocker.exec('ROLLBACK');
        }, 150);
        return [];
      });
      const provider = registered(f);
      const query = provider.query.bind(provider);
      const prompts: string[] = [];
      provider.query = (request) => {
        const q = query(request);
        prompts.push(q.initialPromptId!);
        Object.assign(first.data, { inboxID: q.initialPromptId });
        q.end();
        return q;
      };
      provider.onExchangeComplete = ({ status }) => {
        if (status === 'completed') stop.abort();
      };
      setContinuation('opencode2', sessionID);
      pending('retry-me');
      if (wake) getInboundDb().exec("UPDATE messages_in SET on_wake=1 WHERE id='retry-me'");
      await runPollLoop({
        provider, providerName: 'opencode2', cwd: location.directory, worktreeBaseline: null,
        signal: AbortSignal.any([stop.signal, AbortSignal.timeout(4500)]),
      });
      expect(prompts).toEqual([prompts[0], prompts[0]]);
      if (!wake) {
        expect(dispatchedWhileLocked).toBe(false);
        expect(delayed).toBeGreaterThan(0);
        expect(delayed).toBeLessThan(1500);
        expect(writer.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 });
        expect(writer.inTransaction).toBe(false);
      }
      expect(f.session.prompt).toHaveBeenCalledTimes(1);
      expect(f.charges.advance).toHaveBeenCalledTimes(3);
      expect(getPendingMessages()).toEqual([]);
      expect(getPendingMessages(true).map((m) => m.id)).toEqual(wake ? ['replacement-only'] : []);
    } finally {
      clearTimeout(unlock);
      stop.abort();
      closeSessionDb();
      _resetConfig();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 8000);

  it('re-claims a crashed batch under its prompt ID and settles it under the original turn', async () => {
    initTestSessionDb();
    _setConfigForTest({ provider: 'opencode2' });
    const stop = new AbortController();
    try {
      // The previous container claimed the batch, reserved its prompt and submitted it before stopping mid-step.
      pending('crashed');
      markProcessing(['crashed']);
      const held =
        'msg_' +
        createHash('sha256')
          .update(JSON.stringify(['crashed']))
          .digest('hex');
      const { turnId } = openCode2Reservations()(sessionID, new AbortController().signal, held);
      setContinuation('opencode2', sessionID);
      const retried = event(delivery.type);
      const f = fixture([connected, retried, ended('<internal>ok</internal>'), done]);
      f.session.message.get.mockResolvedValueOnce({ id: held, type: 'user' });
      f.client.message.list.mockImplementation(async (request: { type?: string }) =>
        request.type === 'assistant'
          ? { data: [{ id: 'msg_old', type: 'assistant' }], cursor: {} }
          : {
              data: [
                { id: 'msg_step', type: 'assistant', error: { message: 'Step interrupted' } },
                { id: held, type: 'user' },
              ],
              cursor: {},
            },
      );
      f.session.prompt.mockImplementationOnce(async ({ id, sessionID }) => {
        Object.assign(retried.data, { inboxID: id });
        return { id, sessionID };
      });
      const provider = registered(f);
      const query = provider.query.bind(provider);
      const prompts: string[] = [];
      provider.query = (request) => {
        const q = query(request);
        prompts.push(q.initialPromptId!);
        q.end();
        return q;
      };
      provider.onExchangeComplete = ({ status }) => {
        if (status === 'completed') stop.abort();
      };
      await runPollLoop({
        provider,
        providerName: 'opencode2',
        cwd: location.directory,
        worktreeBaseline: null,
        signal: AbortSignal.any([stop.signal, AbortSignal.timeout(2500)]),
      });
      expect(prompts).toEqual([held]);
      const sent = f.session.prompt.mock.calls.map(([input]) => input.id);
      expect(sent).toHaveLength(1);
      expect(sent[0]).not.toBe(held);
      expect(
        getOutboundDb().prepare('SELECT turn_id FROM opencode2_prompt_reservations WHERE prompt_id=?').get(sent[0]),
      ).toEqual({ turn_id: turnId });
      expect(getOutboundDb().prepare("SELECT status FROM processing_ack WHERE message_id='crashed'").get()).toEqual({
        status: 'completed',
      });
      expect(getPendingMessages()).toEqual([]);
    } finally {
      stop.abort();
      closeSessionDb();
      _resetConfig();
    }
  }, 8000);

  it('keeps a throwing push claimed until stale-claim recovery', async () => {
    initTestSessionDb();
    _setConfigForTest({ provider: 'opencode2' });
    const first = event(delivery.type);
    const f = fixture([connected, first, event('silent')]);
    const q = registered(f).query(input);
    Object.assign(first.data, { inboxID: q.initialPromptId });
    const release = Promise.withResolvers<void>();
    const closing = Promise.withResolvers<void>();
    f.close.mockImplementation(async () => {
      closing.resolve();
      await release.promise;
    });
    const push = q.push;
    let attempted = false;
    q.push = (...args) => {
      attempted = true;
      release.resolve();
      return push(...args);
    };
    try {
      const running = run(q);
      await f.blocked;
      q.abort();
      await closing.promise;
      pending('during-abort');
      await running;
      expect(attempted).toBe(true);
      expect(getPendingMessages().map((m) => m.id)).not.toContain('during-abort');
      clearStaleProcessingAcks();
      expect(getPendingMessages().map((m) => m.id)).toContain('during-abort');
    } finally {
      release.resolve();
      closeSessionDb();
      _resetConfig();
    }
  }, 12000);
  it.each([
    ['an opener failure without cleanup evidence', 'lost'],
    ['a close that never confirms', 'close'],
    ['a startup failure whose server was reaped', 'reaped'],
  ] as const)(
    'ends the runner with the claim kept after %s, and a fresh runner answers it',
    async (_name, row) => {
      initTestSessionDb();
      _setConfigForTest({ provider: 'opencode2' });
      const ids = row === 'close' ? ['first', 'second', 'third'] : ['first', 'second'];
      const delivered = event(delivery.type);
      const f = fixture([connected, delivered, ended('<internal>ok</internal>'), done]);
      let opened = 0;
      const open = mock(async () => {
        if (row === 'close' || ++opened > 1) return f.lease;
        throw row === 'lost'
          ? new Error('startup lost')
          : new OpenCode2StartupFailure(new Error('startup error'), () => true);
      });
      const loop = (provider: ReturnType<typeof registered>, batches: string[]) => {
        const query = provider.query.bind(provider);
        let calls = 0;
        provider.query = (request) => {
          if (row === 'close' && calls++ === 1)
            Object.assign(f.lease, {
              signal: AbortSignal.abort(),
              close: mock(async () => {
                throw new Error('cleanup incomplete');
              }),
            });
          const q = query(request);
          Object.assign(delivered.data, { inboxID: q.initialPromptId });
          q.end();
          return q;
        };
        const stop = new AbortController();
        let next = 1;
        provider.onExchangeComplete = () => {
          if (next < batches.length) pending(batches[next++]);
          else stop.abort();
        };
        if (batches.length) pending(batches[0]);
        return runPollLoop({
          provider,
          providerName: 'opencode2',
          cwd: location.directory,
          worktreeBaseline: null,
          signal: AbortSignal.any([stop.signal, AbortSignal.timeout(3000)]),
        }).then(
          () => undefined,
          (exit: unknown) => exit,
        );
      };
      const acks = () =>
        Object.fromEntries(
          (
            getOutboundDb().prepare('SELECT message_id, status FROM processing_ack').all() as {
              message_id: string;
              status: string;
            }[]
          ).map((ack) => [ack.message_id, ack.status]),
        );
      const chat = () =>
        (
          getOutboundDb().prepare("SELECT content FROM messages_out WHERE kind='chat' ORDER BY seq").all() as {
            content: string;
          }[]
        ).map((message) => JSON.parse(message.content).text);
      try {
        const exit = await loop(registered(f, false, open), ids);
        if (row === 'reaped') {
          expect(exit).toBeUndefined();
          expect(open).toHaveBeenCalledTimes(2);
          expect(acks()).toEqual({ first: 'completed', second: 'completed' });
          expect(chat()).toEqual(['Error: startup error']);
          return;
        }
        const cause = row === 'lost' ? 'startup lost' : 'cleanup incomplete';
        expect(exit).toBeInstanceOf(OpenCode2ServerUnconfirmed);
        expect((exit as Error).message).toBe(
          `OpenCode 2 will not start a server until the previous one is confirmed stopped: ${cause}`,
        );
        expect(open).toHaveBeenCalledTimes(1);
        const kept = ids.at(-1)!;
        expect(acks()).toEqual({
          ...Object.fromEntries(ids.slice(0, -1).map((id) => [id, 'completed'])),
          [kept]: 'processing',
        });
        expect(chat()).toEqual([`Error: ${cause}`]);

        // The replacement container's runner starts with no unconfirmed server and gives the kept batch a real attempt.
        const again = mock(async (): Promise<typeof f.lease> => {
          throw new Error('startup lost again');
        });
        expect(await loop(registered(fixture(), false, again), [])).toBeUndefined();
        expect(again).toHaveBeenCalledTimes(1);
        expect(acks()[kept]).toBe('completed');
        expect(chat()).toEqual([`Error: ${cause}`, 'Error: startup lost again']);
      } finally {
        closeSessionDb();
        _resetConfig();
      }
    },
    12000,
  );
});

describe('registered OpenCode 2 query', () => {
  beforeEach(() => {
    initTestSessionDb();
  });
  afterEach(() => closeSessionDb());
  it('retries idle usage without a prompt or lease and stops on provider shutdown', () => {
    const f = fixture();
    const open = mock(async () => f.lease);
    const source = mock(() => f.charges).mockImplementationOnce(() => {
      throw new Error('initialization failed');
    });
    using log = spyOn(console, 'error').mockImplementation(() => {});
    f.charges.drainIdle.mockImplementationOnce(() => {
      throw new Error('offline');
    });
    jest.useFakeTimers();
    try {
      registered(f, false, open, source);
      jest.advanceTimersByTime(6000);
      expect(source).toHaveBeenCalledTimes(2);
      expect(log).toHaveBeenCalledTimes(2);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('idle usage recovery failed'), expect.any(Error));
      expect(f.charges.drainIdle).toHaveBeenCalledTimes(2);
      expect(f.charges.drainIdle).toHaveBeenCalledWith('offline');
      expect(open).not.toHaveBeenCalled();
      f.providerLifetime.abort();
      jest.advanceTimersByTime(4000);
      expect(f.charges.drainIdle).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not poll the journal while a lease is executing', async () => {
    const first = event(delivery.type);
    const f = fixture([connected, first, event('silent'), ended('ok'), done]);
    jest.useFakeTimers();
    try {
      const q = registered(f).query(input);
      Object.assign(first.data, { inboxID: q.initialPromptId });
      q.end();
      const doneReading = consume(q.events);
      await f.blocked;
      jest.advanceTimersByTime(4000);
      expect(f.charges.drainIdle).not.toHaveBeenCalled();
      f.resume();
      await doneReading;
      jest.advanceTimersByTime(2000);
      expect(f.charges.drainIdle).toHaveBeenCalledTimes(1);
      expect(f.charges.drainIdle).toHaveBeenLastCalledWith('live');
      f.lease.isReaped.mockReturnValue(true);
      jest.advanceTimersByTime(2000);
      expect(f.charges.drainIdle).toHaveBeenLastCalledWith('offline');
      expect(f.session.prompt).toHaveBeenCalledTimes(1);
    } finally {
      f.resume();
      jest.useRealTimers();
    }
  });

  it.each([false, true])('refuses dispatch on a failed usage checkpoint (resuming=%s)', async (resume) => {
    const f = fixture([connected, delivery, done]);
    const check = resume ? f.charges.advance : f.charges.enroll;
    check.mockImplementationOnce(() => {
      throw new Error('missing usage checkpoint');
    });
    const q = registered(f).query({ ...input, continuation: resume ? sessionID : undefined });
    await expect(consume(q.events)).rejects.toThrow('usage checkpoint');
    expect(check).toHaveBeenCalledWith(sessionID);
    expect(f.session.prompt).not.toHaveBeenCalled();
    expect(getOutboundDb().prepare('SELECT * FROM opencode2_turns').all()).toEqual([]);
  });

  it('keeps the submitted outcome on a journal failure and retries before a push', async () => {
    const first = event(delivery.type);
    const next = event(delivery.type);
    const f = fixture([connected, first, ended('ok'), done], [connected, next, ended('again'), done]);
    const q = registered(f).query(input);
    Object.assign(first.data, { inboxID: q.initialPromptId });
    Object.assign(next.data, { inboxID: q.push('follow up') });
    q.end();
    const error = new Error('journal unavailable');
    using log = spyOn(console, 'error').mockImplementation(() => {});
    f.charges.advance.mockImplementationOnce(() => {
      throw error;
    });
    f.charges.advance.mockImplementationOnce(() => {
      expect(f.session.prompt).toHaveBeenCalledTimes(1);
      return [];
    });
    const events = await consume(q.events);
    expect(events.filter((e) => e.type === 'result').map((e) => e.text)).toEqual(['ok', 'again']);
    expect(f.charges.enroll).toHaveBeenCalledTimes(1);
    expect(f.charges.advance).toHaveBeenCalledTimes(3);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('usage recovery pending'), sessionID, error);
    expect(f.session.prompt).toHaveBeenCalledTimes(2);
  });

  it('blocks the queued push before reservation if post-submission recovery is still failing', async () => {
    const first = event(delivery.type);
    const f = fixture([connected, first, ended('ok'), done]);
    const q = registered(f).query(input);
    Object.assign(first.data, { inboxID: q.initialPromptId });
    q.push('follow up');
    q.end();
    using log = spyOn(console, 'error').mockImplementation(() => {});
    f.charges.advance.mockImplementation(() => {
      throw new Error('journal unavailable');
    });
    await expect(consume(q.events)).rejects.toThrow('usage checkpoint');
    expect(log).toHaveBeenCalledTimes(1);
    expect(f.charges.advance).toHaveBeenCalledTimes(2);
    expect(f.session.prompt).toHaveBeenCalledTimes(1);
    expect(getOutboundDb().prepare('SELECT prompt_id FROM opencode2_prompt_reservations').all()).toEqual([
      { prompt_id: q.initialPromptId },
    ]);
  });

  it('observes failed executions without changing the provider error', async () => {
    const first = event(delivery.type);
    const f = fixture([connected, first, event('session.execution.failed', { error: { message: 'model failed' } })]);
    const q = registered(f).query(input);
    Object.assign(first.data, { inboxID: q.initialPromptId });
    await expect(consume(q.events)).rejects.toThrow('model failed');
    expect(f.charges.advance).toHaveBeenCalledWith(sessionID);
  });

  it('runs the host-rendered model and effort when neither the turn nor container.json names one', async () => {
    const first = event(delivery.type);
    const f = fixture([connected, first, ended('ok'), done]);
    const env = { NANOCLAW_OPENCODE2_MODEL: 'sample/test', NANOCLAW_OPENCODE2_EFFORT: 'low' };
    const q = registered(f, false, undefined, undefined, { env }).query(input);
    Object.assign(first.data, { inboxID: q.initialPromptId });
    q.end();
    const results = (await consume(q.events)).filter((e) => e.type === 'result');
    expect(f.session.create.mock.calls[0][0]).toMatchObject({ model });
    expect(results).toMatchObject([{ text: 'ok', usage: { model: 'sample/test', effort: 'low' } }]);
  });

  it("forwards media the group's declarations open only to the group's own model, not a channel pin", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc2-media-'));
    const audio = path.join(dir, 'note.mp3');
    fs.writeFileSync(audio, 'fixture');
    try {
      const forwarded: Record<string, unknown> = {};
      for (const declared of ['sample/group', 'sample/test']) {
        const first = event(delivery.type);
        const f = fixture([connected, first, ended('ok'), done]);
        const env = {
          NANOCLAW_OPENCODE2_MODEL: 'sample/test',
          NANOCLAW_OPENCODE2_EFFORT: 'low',
          NANOCLAW_OPENCODE2_MODEL_INPUT_MODALITIES: 'audio',
          NANOCLAW_OPENCODE2_DECLARED_MODEL: declared,
        };
        const q = registered(f, false, undefined, undefined, { env }).query({
          ...input,
          attachments: [{ filename: 'note.mp3', mime: 'audio/mpeg', path: audio }],
        });
        Object.assign(first.data, { inboxID: q.initialPromptId });
        q.end();
        await consume(q.events);
        forwarded[declared] = (f.session.prompt.mock.calls[0][0] as { files?: unknown }).files;
      }
      expect(forwarded).toEqual({
        'sample/group': undefined,
        'sample/test': [{ uri: 'file://' + audio, name: 'note.mp3' }],
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not dispatch after the mailbox refuses a reservation', async () => {
    const f = fixture([connected, delivery, done]);
    const q = registered(f).query(input);
    getOutboundDb().exec(
      `CREATE TRIGGER offline BEFORE INSERT ON opencode2_prompt_reservations BEGIN SELECT RAISE(ABORT,'write refused'); END`,
    );
    await expect(consume(q.events)).rejects.toThrow('could not persist');
    expect(f.session.prompt).not.toHaveBeenCalled();
    expect(getOutboundDb().prepare('SELECT * FROM opencode2_turns').all()).toEqual([]);
  });

  async function abortBehindBusyTurn(setup: (f: ReturnType<typeof fixture>) => void) {
    const first = event(delivery.type);
    const second = event(delivery.type);
    const f = fixture([connected, first, ended('one'), done], [connected, second, event('silent'), ended('two'), done]);
    const provider = registered(f);
    const idle = provider.query(input);
    const busy = provider.query(input);
    Object.assign(first.data, { inboxID: idle.initialPromptId });
    Object.assign(second.data, { inboxID: busy.initialPromptId });
    const iterator = idle.events[Symbol.asyncIterator]();
    let item = await iterator.next();
    while (!item.done && item.value.type !== 'result') item = await iterator.next();
    expect(item.done).toBe(false);
    const stopped = iterator.next().catch((error) => error);
    setup(f);
    busy.end();
    const active = consume(busy.events);
    await f.blocked;
    jest.useFakeTimers();
    try {
      idle.abort();
      for (let i = 0; i < 3; i++) {
        jest.advanceTimersByTime(5000);
        f.pulse();
      }
    } finally {
      jest.useRealTimers();
    }
    try {
      const outcome = await Promise.race([stopped, new Promise((resolve) => setImmediate(resolve, 'still waiting'))]);
      expect(outcome).toBeInstanceOf(ProviderRequestRejectedError);
      expect(outcome).toMatchObject({ message: expect.stringContaining('shutdown') });
      expect(f.close).not.toHaveBeenCalled();
      expect(f.client.experimental.job.list).not.toHaveBeenCalled();
    } finally {
      f.resume();
    }
    expect((await active).at(-1)).toMatchObject({ type: 'result', text: 'two' });
    return f;
  }

  it('bounds idle abort while another turn holds the lease and still runs the queued cleanup', async () => {
    const lookup = Promise.withResolvers<void>();
    const f = await abortBehindBusyTurn(({ client }) => {
      client.experimental.job.list.mockImplementationOnce(async () => {
        lookup.resolve();
        return [];
      });
    });
    await lookup.promise;
    expect(f.client.experimental.job.list).toHaveBeenCalledTimes(1);
  });

  it('logs a rejected lease close after the iterator shutdown deadline', async () => {
    const failure = new Error('supervisor could not confirm cleanup');
    const closing = Promise.withResolvers<void>();
    const log = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await abortBehindBusyTurn(({ client, close }) => {
        client.experimental.job.list.mockRejectedValueOnce(new Error('session missing'));
        close.mockImplementationOnce(async () => {
          closing.resolve();
          throw failure;
        });
      });
      await closing.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(log).toHaveBeenCalledWith('OpenCode background shell cleanup failed', failure);
    } finally {
      log.mockRestore();
    }
  });

  it('bounds the active iterator even if its lease close has not settled', async () => {
    const first = event(delivery.type);
    const f = fixture([connected, first, event('silent')]);
    const q = registered(f).query(input);
    Object.assign(first.data, { inboxID: q.initialPromptId });
    const closing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    f.close.mockImplementation(async () => {
      closing.resolve();
      await release.promise;
    });
    const stopped = consume(q.events).catch((error) => error);
    await f.blocked;
    jest.useFakeTimers();
    try {
      q.abort();
      await closing.promise;
      jest.advanceTimersByTime(14999);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(await Promise.race([stopped, Promise.resolve('still waiting')])).toBe('still waiting');
      jest.advanceTimersByTime(1);
    } finally {
      jest.useRealTimers();
    }
    const outcome = await Promise.race([stopped, new Promise((resolve) => setImmediate(resolve, 'still waiting'))]);
    release.resolve();
    expect(outcome).toBeInstanceOf(ProviderRequestRejectedError);
    expect(outcome).toMatchObject({ message: expect.stringContaining('shutdown') });
  });

  it('keeps successful cleanup when the result consumer resumes past the deadline', async () => {
    const first = event(delivery.type);
    const f = fixture([connected, first, ended('done'), done]);
    const q = registered(f).query(input);
    Object.assign(first.data, { inboxID: q.initialPromptId });
    for await (const e of q.events) {
      if (e.type !== 'result') continue;
      jest.useFakeTimers();
      try {
        q.abort();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(f.client.experimental.job.list).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(16000);
      } finally {
        jest.useRealTimers();
      }
    }
  });

  it('queues lease reuse behind a failed follow-up’s abort lookup', async () => {
    const first = event(delivery.type);
    const replay = event(delivery.type);
    const old = fixture(
      [connected, first, ended('one'), done],
      [connected],
      [connected, replay, ended('wrong lease'), done],
    );
    const fresh = fixture([connected, replay, ended('recovered'), done]);
    old.session.prompt
      .mockImplementationOnce(async ({ id, sessionID }) => ({ id, sessionID }))
      .mockRejectedValueOnce({ _tag: 'SessionNotFoundError' });
    const lookup = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    old.client.experimental.job.list.mockImplementationOnce(async () => {
      lookup.resolve();
      await release.promise;
      throw new Error('session missing');
    });
    const open = mock(async () => fresh.lease).mockResolvedValueOnce(old.lease);
    const provider = registered(old, false, open);
    const previous = provider.query(input);
    Object.assign(first.data, { inboxID: previous.initialPromptId });
    previous.push('follow-up');
    previous.end();
    await expect(consume(previous.events)).rejects.toThrow('continuation lost');
    previous.abort();
    await lookup.promise;

    const next = provider.query({ ...input, prompt: 'follow-up' });
    Object.assign(replay.data, { inboxID: next.initialPromptId });
    next.end();
    const result = consume(next.events);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const creates = old.session.create.mock.calls.length + fresh.session.create.mock.calls.length;
    release.resolve();
    const events = await result;
    expect(creates).toBe(1);
    expect(old.close).toHaveBeenCalledTimes(1);
    expect(fresh.close).not.toHaveBeenCalled();
    expect(fresh.session.prompt).toHaveBeenCalledTimes(1);
    expect(events.at(-1)).toMatchObject({ type: 'result', text: 'recovered' });
  });
  it('removes a child shell started after the parent result on idle abort', async () => {
    const first = event(delivery.type);
    const f = fixture([connected, first, event('session.tool.called'), ended('started'), done]);
    const q = registered(f).query(input);
    Object.assign(first.data, { inboxID: q.initialPromptId });
    for await (const e of q.events) {
      if (e.type !== 'result') continue;
      f.client.experimental.job.list.mockResolvedValue([
        { kind: 'shell', shellID: 'shell_earlier', id: 'job_earlier', time: { started: 1 } },
        {
          kind: 'shell',
          shellID: 'shell_owned',
          id: 'job_owned',
          sessionID: 'ses_child',
          status: 'running',
          time: { started: Date.now() },
        },
      ]);
      q.abort();
    }
    expect(f.client.experimental.job.list).toHaveBeenCalledWith(
      { sessionID, descendants: true, status: 'running' },
      expect.anything(),
    );
    expect(f.client.shell.remove.mock.calls.map(([x]) => x)).toEqual([{ id: 'shell_owned', location }]);
  });
  it('keeps pushed work queued across the first result, then drains after end', async () => {
    const first = event(delivery.type);
    const second = event(delivery.type);
    const f = fixture(
      [
        connected,
        first,
        event('session.step.started'),
        ended('before'),
        event('session.tool.called'),
        event('session.step.started'),
        ended('one'),
        done,
      ],
      [connected, second, ended('two'), done],
    );
    const q = registered(f).query(input);
    Object.assign(first.data, { inboxID: q.initialPromptId });
    const events = q.events[Symbol.asyncIterator]();
    expect((await events.next()).value.type).toBe('init');
    const pushed = q.push('second');
    Object.assign(second.data, { inboxID: pushed });
    q.end();
    expect(() => q.push('unaccepted')).toThrow('ended');
    const out = [];
    for await (const item of q.events) {
      out.push(item);
      if (item.type === 'result') expect(q.hasQueuedWork?.()).toBe(item.text === 'one');
    }
    expect(out).toContainEqual({ type: 'interim_text', text: 'before' });
    expect(out.filter((e) => e.type === 'result')).toMatchObject([
      { text: 'one', steps: 2, answeredPrompts: [q.initialPromptId] },
      { text: 'two', answeredPrompts: [pushed] },
    ]);
    expect(f.session.create).toHaveBeenCalledTimes(1);
  });
  it('refuses a reservation mismatch before dispatch', async () => {
    const f = fixture();
    await expect(consume(registered(f, true).query(input).events)).rejects.toThrow('reservation mismatch');
    expect(f.session.prompt).not.toHaveBeenCalled();
  });
  it('ends an aborted iterator after teardown without starting queued work', async () => {
    const first = event(delivery.type);
    const f = fixture([connected, first, event('silent')]);
    const q = registered(f).query(input);
    Object.assign(first.data, { inboxID: q.initialPromptId });
    q.push('pending');
    const result = consume(q.events);
    await f.blocked;
    q.abort();
    expect((await result).some((e: any) => e.type === 'result')).toBe(false);
    expect(f.close).toHaveBeenCalledTimes(1);
    expect(f.session.prompt).toHaveBeenCalledTimes(1);
  });
  it('allows recap only for a stale opening continuation', async () => {
    const initial = fixture();
    const provider = registered(initial);
    initial.session.get.mockRejectedValueOnce({ _tag: 'SessionNotFoundError' });
    const startup = await consume(provider.query({ ...input, continuation: sessionID }).events).catch((error) => error);
    expect(provider.isSessionInvalid(startup)).toBe(true);
    const first = event(delivery.type);
    const f = fixture([connected, first, ended('one'), done]);
    f.session.get.mockRejectedValueOnce({ _tag: 'SessionNotFoundError' });
    const q = registered(f).query(input);
    Object.assign(first.data, { inboxID: q.initialPromptId });
    q.push('follow-up');
    q.end();
    await expect(consume(q.events)).rejects.toBeInstanceOf(ProviderRequestRejectedError);
    expect(f.session.prompt).toHaveBeenCalledTimes(1);
  });
  it('sends the Active Runtime update whenever it differs from what the session was last told', async () => {
    const efforts = [undefined, 'high', undefined, undefined];
    const deliveries = efforts.map(() => event(delivery.type));
    const f = fixture(...deliveries.map((first) => [connected, first, ended('ok'), done]));
    const provider = registered(f);
    for (const [turn, effort] of efforts.entries()) {
      const q = provider.query({ ...input, continuation: turn ? sessionID : undefined, effort });
      Object.assign(deliveries[turn].data, { inboxID: q.initialPromptId });
      q.end();
      await consume(q.events);
    }
    const updates = f.session.prompt.mock.calls.map(([sent]) =>
      String((sent as { text?: string }).text).includes('Active Runtime update'),
    );
    expect(updates).toEqual([false, true, true, false]);
  });
  it('never fabricates a successful response for an empty result', async () => {
    const first = event(delivery.type);
    const f = fixture([connected, first, done]);
    const q = registered(f).query(input);
    Object.assign(first.data, { inboxID: q.initialPromptId });
    q.end();
    await expect(consume(q.events)).rejects.toThrow('empty response');
  });
});

describe('OpenCode 2 runtime', () => {
  it('does not reconcile or close the server for an explicit rejected POST', async () => {
    const f = fixture([connected]);
    f.session.prompt.mockRejectedValueOnce({ _tag: 'InvalidRequestError', message: 'Invalid attachment' });
    await expect(f.runtime.submit(f.turn)).rejects.toThrow('Invalid attachment');
    expect(f.client.experimental.session.wait).not.toHaveBeenCalled();
    expect(f.client.message.list).not.toHaveBeenCalled();
    expect(f.close).not.toHaveBeenCalled();
  });
  it('waits beyond ten seconds for a tool still running when its stream disconnects', async () => {
    jest.useFakeTimers();
    try {
      const f = fixture([connected, delivery, event('session.tool.called')]);
      const waiting = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      f.client.experimental.session.wait.mockImplementationOnce(async () => {
        waiting.resolve();
        await release.promise;
      });
      f.client.message.list.mockResolvedValueOnce({
        cursor: {},
        data: [
          { type: 'idle', outcome: 'succeeded' },
          { type: 'assistant', content: [{ type: 'text', text: 'complete' }] },
          { type: 'user', id: 'msg_new' },
        ],
      });
      const run = f.runtime.submit(f.turn);
      await waiting.promise;
      jest.advanceTimersByTime(45000);
      expect(f.close).not.toHaveBeenCalled();
      release.resolve();
      expect((await run).text).toBe('complete');
      expect(f.session.prompt).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });
  it('bounds recovery even if a reconnected stream continues to send heartbeats', async () => {
    jest.useFakeTimers();
    try {
      const f = fixture([connected, delivery, connected]);
      const waiting = Promise.withResolvers<void>();
      f.client.experimental.session.wait.mockImplementationOnce(async () => {
        waiting.resolve();
        await new Promise(() => {});
      });
      const run = f.runtime.submit(f.turn);
      await waiting.promise;
      jest.advanceTimersByTime(80000);
      f.pulse();
      jest.advanceTimersByTime(10000);
      await expect(run).rejects.toThrow('recovery timed out');
      expect(f.close).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });
  it('answers matching permissions only once and rejects required, question and task-list requests', async () => {
    const shell = { sessionID, id: 'shell', action: 'shell' };
    const f = fixture([
      connected,
      delivery,
      event('permission.asked', shell),
      event('permission.asked', { ...shell, sessionID: 'other', id: 'foreign' }),
      done,
    ]);
    f.session.create.mockResolvedValueOnce({ id: sessionID, model, location, permissions: rules(true) });
    f.client.permission.list.mockResolvedValueOnce([
      shell,
      { ...shell, id: 'required', metadata: { required: true } },
      { sessionID, id: 'question', action: 'question' },
      { sessionID, id: 'todo', action: 'todowrite' },
    ]);
    await f.runtime.submit({ ...f.turn, taskList: true });
    expect(f.client.permission.reply.mock.calls.map(([input]) => input)).toEqual([
      { sessionID, requestID: 'shell', decision: 'once' },
      { sessionID, requestID: 'required', decision: 'reject' },
      { sessionID, requestID: 'question', decision: 'reject' },
      { sessionID, requestID: 'todo', decision: 'reject' },
    ]);
  });

  it('routes pending and live questions by session ancestry and exact global location', async () => {
    const question = {
      id: 'form_a',
      sessionID,
      title: 'ask',
      metadata: { kind: 'question' },
      fields: [
        { key: 'q0', type: 'string', custom: true },
        { key: 'q1', type: 'multiselect', custom: true },
      ],
    };
    const global = { ...question, id: 'form_b', sessionID: 'global' };
    const child = { ...question, id: 'form_c', sessionID: 'ses_child' };
    const f = fixture([
      connected,
      { ...event('form.created', { form: global }), location: { directory: '/different' } },
      delivery,
      event('form.created', { form: question }),
      event('form.created', { form: child }),
      done,
    ]);
    f.session.get.mockResolvedValueOnce({
      id: child.sessionID,
      location,
      parentID: sessionID,
      model,
      permissions: rules(false),
    });
    f.session.form.list.mockResolvedValueOnce([question]);
    f.client.form.list.mockResolvedValueOnce({ location, data: [question, global] });
    await f.runtime.submit(f.turn);
    expect(f.session.form.reply.mock.calls.map(([target]) => target)).toEqual(
      [question, global, child].map((form) => ({
        sessionID: form.sessionID,
        formID: form.id,
        answer: {
          q0: expect.stringContaining('ask_user_question'),
          q1: [expect.stringContaining('ask_user_question')],
        },
      })),
    );
    expect(f.session.form.reply.mock.calls[1][1].headers).toEqual({ 'x-opencode-directory': '%2Fsample' });
    expect(f.session.form.cancel).not.toHaveBeenCalled();
  });

  it('does not settle a foreign global form and cancels unsupported input for its own turn', async () => {
    const form = { sessionID: 'global', id: 'form_foreign', fields: [] };
    const f = fixture([
      connected,
      delivery,
      { ...event('form.created', { form }), location: { directory: '/other' } },
      event('form.created', { form: { ...form, id: 'own', sessionID } }),
      done,
    ]);
    await expect(f.runtime.submit(f.turn)).rejects.toThrow('unsupported interactive');
    expect(f.session.form.cancel).toHaveBeenCalledTimes(1);
    expect(f.session.form.cancel.mock.calls[0][0]).toMatchObject({ sessionID, formID: 'own' });
    expect(f.close).toHaveBeenCalledTimes(1);
  });

  it('refuses incomplete migration and distinguishes missing history from a transient lookup failure', async () => {
    const f = fixture();
    const resume = { ...f.turn, sessionID };
    f.client.experimental.migration.v1.status.mockResolvedValueOnce({ status: 'running' });
    await expect(f.runtime.submit(resume)).rejects.toThrow('migration');
    f.session.get.mockRejectedValueOnce({ _tag: 'SessionNotFoundError' });
    await expect(f.runtime.submit(resume)).rejects.toBeInstanceOf(InvalidOpenCode2Session);
    f.client.message.list.mockResolvedValueOnce({ data: [], cursor: {} });
    await expect(f.runtime.submit(resume)).rejects.toBeInstanceOf(InvalidOpenCode2Session);
    const transient = new Error('upstream 404');
    f.session.get.mockRejectedValueOnce(transient);
    await expect(f.runtime.submit(resume)).rejects.toBe(transient);
    expect(f.session.prompt).not.toHaveBeenCalled();
  });

  it('classifies an empty resume as stale only with a stored empty turn for that prompt', async () => {
    const f = fixture([connected, delivery, done]);
    f.client.message.list
      .mockResolvedValueOnce({ data: [{ id: 'old', type: 'assistant' }], cursor: {} })
      .mockResolvedValueOnce({
        data: [
          { type: 'idle', outcome: 'succeeded' },
          { type: 'user', id: 'msg_new' },
        ],
        cursor: {},
      });
    await expect(f.runtime.submit({ ...f.turn, sessionID })).rejects.toBeInstanceOf(InvalidOpenCode2Session);
    expect(f.session.prompt).toHaveBeenCalledTimes(1);
  });

  it('never replaces a stored shell deny with an auto-approved ask', async () => {
    const f = fixture([connected, delivery, ended('not allowed'), done]);
    const permissions = rules(false).map((rule) =>
      rule.action === 'shell' ? { ...rule, effect: 'deny' as const } : rule,
    );
    f.session.get.mockResolvedValueOnce({ id: sessionID, model, location, permissions });
    await expect(f.runtime.submit({ ...f.turn, sessionID })).rejects.toThrow('permissions');
    expect(f.session.update).not.toHaveBeenCalled();
    expect(f.session.prompt).not.toHaveBeenCalled();
  });
  it('answers a new permission request while a disconnected turn is waiting to settle', async () => {
    const f = fixture([connected, delivery]);
    const reply = Promise.withResolvers<void>();
    f.client.permission.list.mockResolvedValueOnce([]).mockResolvedValue([{ id: 'late', action: 'shell', sessionID }]);
    f.client.permission.reply.mockImplementation(async () => {
      reply.resolve();
    });
    f.client.experimental.session.wait.mockImplementation(async () => reply.promise);
    f.client.message.list.mockResolvedValueOnce({
      cursor: {},
      data: [
        { type: 'idle', outcome: 'succeeded' },
        { type: 'assistant', content: [{ type: 'text', text: 'recovered' }] },
        { type: 'user', id: 'msg_new' },
      ],
    });
    const answer = await openCode2Runtime(f.lease, { idleMs: 1700 }).submit(f.turn);
    expect(answer.text).toBe('recovered');
    expect(f.client.permission.reply.mock.calls.map(([r]) => r)).toEqual([
      { sessionID, requestID: 'late', decision: 'once' },
    ]);
    expect(f.session.prompt).toHaveBeenCalledTimes(1);
  });
  it('refuses missing permissions without changing the stored policy', async () => {
    const f = fixture();
    const drifted = { id: sessionID, model, location, permissions: [] };
    f.session.get.mockResolvedValue(drifted);
    await expect(f.runtime.submit({ ...f.turn, sessionID })).rejects.toThrow('permissions');
    expect(f.session.update).not.toHaveBeenCalled();
    expect(f.session.prompt).not.toHaveBeenCalled();
  });

  for (const rejected of [false, true]) {
    it('recovers only the first completed answer for the reserved ID across pages, lost POST=' + rejected, async () => {
      const f = fixture([connected, delivery, ended('partial')]);
      if (rejected) f.session.prompt.mockRejectedValueOnce(new Error('transport lost'));
      const assistant = (text: string) => ({ type: 'assistant', content: [{ type: 'text', text }] });
      const idle = { type: 'idle', outcome: 'succeeded' };
      f.client.message.list
        .mockResolvedValueOnce({
          data: [idle, assistant('later'), { type: 'user', id: 'msg_other' }, idle],
          cursor: { next: 'next' },
        })
        .mockResolvedValueOnce({ data: [assistant('stored'), { type: 'user', id: 'msg_new' }], cursor: {} });
      expect(await f.runtime.submit(f.turn)).toEqual({ id: 'msg_new', sessionID, text: 'stored' });
      expect(f.turn.reservePrompt).toHaveBeenCalledTimes(1);
      expect(f.session.prompt).toHaveBeenCalledTimes(1);
      expect(f.close).not.toHaveBeenCalled();
    });
  }
  it('never replays an ambiguous prompt or inherits the next prompt’s answer', async () => {
    const f = fixture([connected, delivery]);
    f.client.message.list.mockResolvedValueOnce({
      data: [
        { type: 'idle', outcome: 'succeeded' },
        { type: 'assistant', content: [{ type: 'text', text: 'wrong' }] },
        { type: 'user', id: 'msg_next' },
        { type: 'user', id: 'msg_new' },
      ],
      cursor: {},
    });
    await expect(f.runtime.submit(f.turn)).rejects.toThrow('not resent');
    expect(f.session.prompt).toHaveBeenCalledTimes(1);
    expect(f.close).toHaveBeenCalledTimes(1);
  });
  it('cancels descendant jobs and interrupts the session before closing on abort', async () => {
    const f = fixture([connected, delivery, event('silent')]);
    f.client.experimental.job.list.mockResolvedValueOnce([
      { id: 'job', kind: 'codemode' },
      { id: 'child', kind: 'subagent', childSessionID: 'ses_child' },
    ]);
    const controller = new AbortController();
    const promise = f.runtime.submit({ ...f.turn, signal: controller.signal });
    await f.blocked;
    controller.abort(new Error('cancelled'));
    await expect(promise).rejects.toThrow('cancelled');
    expect(f.client.experimental.job.cancel.mock.calls[0][0]).toEqual({ id: 'job' });
    expect(f.session.interrupt.mock.calls.map(([i]) => i.sessionID).sort()).toEqual(['ses_child', sessionID]);
    expect(f.close).toHaveBeenCalledTimes(1);
  });

  it('waits for this session and prompt before accepting text, retries or a terminal outcome', async () => {
    const f = fixture([
      connected,
      event('session.inbox.delivered', { inboxID: 'msg_prior' }),
      ended('old'),
      event('session.retry.scheduled', { attempt: 4 }),
      done,
      event(delivery.type, { inboxID: 'msg_new', sessionID: 'ses_other' }),
      event('session.execution.failed'),
      event('session.execution.interrupted'),
      delivery,
      event('session.text.delta', { delta: 'partial' }),
      ended('before a tool'),
      event('session.step.started'),
      event('session.retry.scheduled', { attempt: 2 }),
      event(done.type, { sessionID: 'ses_child' }),
      event('session.idle'),
      event('session.compaction.ended'),
      ended('world', 1),
      ended('hello '),
      ended('hello '),
      done,
      ended('later'),
    ]);
    expect(await f.runtime.submit(f.turn)).toEqual({ sessionID, id: 'msg_new', text: 'hello world' });
    expect(f.order).toEqual(['verify', 'reserve', 'connected', 'verify', 'prompt']);
    expect(f.session.prompt.mock.calls[0][0]).toEqual({ id: 'msg_new', sessionID, text: 'input', delivery: 'queue' });
    expect(f.seen[0]).toBe(delivery.type);
    expect(f.seen).toContain('session.text.delta');
    expect(f.seen.filter((type) => type === done.type)).toHaveLength(1);
    expect(f.seen.at(-1)).toBe(done.type);
    expect(f.released()).toBe(true);
    expect(f.close).not.toHaveBeenCalled();
  });

  it('ignores a plugin notification from an unrelated location', async () => {
    const other = { ...event('plugin.updated'), location: { directory: '/elsewhere' } };
    const f = fixture([connected, delivery, other, done]);
    expect((await f.runtime.submit(f.turn)).id).toBe('msg_new');
  });

  it('serializes follow-ups through the prior terminal, switches the continuation and rechecks plugins', async () => {
    const f = fixture(
      [connected, delivery, ended('first'), done],
      [connected, event(delivery.type, { inboxID: 'msg_two' }), ended('second'), done],
    );
    const gate = Promise.withResolvers<void>();
    const switched = { ...model, variant: 'high' };
    f.session.switchModel.mockImplementationOnce(async () => {
      expect(f.seen.at(-1)).toBe(done.type);
      gate.resolve();
    });
    f.session.get
      .mockResolvedValueOnce({ id: sessionID, model, location, permissions: rules(false) })
      .mockResolvedValueOnce({ id: sessionID, model: switched, location, permissions: rules(false) });
    const first = f.runtime.submit(f.turn);
    const second = f.runtime.submit({ ...f.turn, model: switched, sessionID, reservePrompt: async () => 'msg_two' });
    expect((await first).text).toBe('first');
    await gate.promise;
    expect((await second).id).toBe('msg_two');
    expect(f.session.create).toHaveBeenCalledTimes(1);
    expect(f.session.switchModel.mock.calls[0][0]).toEqual({ sessionID, model: switched });
    expect(f.verify).toHaveBeenCalledTimes(4);
  });

  it('never dispatches if ownership or plugin checks fail', async () => {
    const f = fixture([connected]);
    f.verify.mockRejectedValueOnce(new Error('guard removed'));
    await expect(f.runtime.submit(f.turn)).rejects.toThrow('guard removed');
    expect(f.session.prompt).not.toHaveBeenCalled();
    const g = fixture([connected]);
    g.turn.reservePrompt.mockRejectedValueOnce(new Error('storage unavailable'));
    await expect(g.runtime.submit(g.turn)).rejects.toThrow('storage unavailable');
    expect(g.session.prompt).not.toHaveBeenCalled();
    expect(g.close).not.toHaveBeenCalled();
  });

  it('refuses a continuation from another directory before changing its model', async () => {
    const f = fixture([connected]);
    f.session.get.mockResolvedValueOnce({ id: sessionID, model, location: { directory: '/other' } });
    await expect(f.runtime.submit({ ...f.turn, sessionID, model: { ...model, id: 'new' } })).rejects.toThrow(
      'location',
    );
    expect(f.session.switchModel).not.toHaveBeenCalled();
    expect(f.session.prompt).not.toHaveBeenCalled();
  });

  it('checks the stream handshake and prompt acknowledgement', async () => {
    const f = fixture([done]);
    await expect(f.runtime.submit(f.turn)).rejects.toThrow('did not connect');
    expect(f.session.prompt).not.toHaveBeenCalled();
    const g = fixture([connected, delivery, done]);
    g.session.prompt.mockResolvedValueOnce({ sessionID, id: 'msg_old' });
    await expect(g.runtime.submit(g.turn)).rejects.toThrow('different prompt');
    expect(g.seen).toEqual([]);
    expect(g.close).toHaveBeenCalledTimes(1);
  });

  for (const [reason, events] of [
    ['disconnected', [delivery, ended('incomplete')]],
    ['cancelled queued prompt', [event('session.inbox.cancelled', { inboxID: 'msg_new' })]],
    ['interrupted', [delivery, event('session.execution.interrupted', { reason: 'shutdown' })]],
    ['model refused', [delivery, event('session.execution.failed', { error: { message: 'model refused' } })]],
    ['retry limit', [delivery, event('session.retry.scheduled', { attempt: 3 })]],
    ['configuration changed', [event('plugin.updated')]],
  ] as const) {
    it(`rejects rather than reporting success on ${reason}`, async () => {
      const f = fixture([connected, ...events, ...(reason === 'disconnected' ? [] : [done])]);
      await expect(f.runtime.submit(f.turn)).rejects.toThrow(reason);
      expect(f.released()).toBe(true);
      const uncertain = ['disconnected', 'retry limit', 'configuration changed'].includes(reason);
      expect(f.close).toHaveBeenCalledTimes(uncertain ? 1 : 0);
    });
  }

  for (const delivered of [false, true]) {
    it(`bounds a stalled read with heartbeat, delivered=${delivered}`, async () => {
      jest.useFakeTimers();
      try {
        const f = fixture([connected, ...(delivered ? [delivery] : []), event('silent')]);
        const result = f.runtime.submit(f.turn);
        await f.blocked;
        jest.advanceTimersByTime(89000);
        f.pulse();
        if (delivered) jest.advanceTimersByTime(89000);
        expect(f.close).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1000);
        await expect(result).rejects.toThrow(delivered ? 'event timeout' : 'admission timed out');
        expect(f.released()).toBe(true);
        expect(f.close).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });
  }

  it('bounds an event callback even when transport heartbeats continue', async () => {
    jest.useFakeTimers();
    try {
      const f = fixture([connected, delivery, ended('queued behind callback'), done]);
      const started = Promise.withResolvers<void>();
      const stuck = f.runtime.submit({
        ...f.turn,
        onEvent: () => {
          started.resolve();
          return new Promise<void>(() => {});
        },
      });
      await started.promise;
      for (let i = 0; i < 9; i++) {
        jest.advanceTimersByTime(9999);
        f.pulse();
      }
      expect(f.released()).toBe(false);
      jest.advanceTimersByTime(9);
      const releasedAtDeadline = f.released();
      // Allow a broken implementation's ordinary idle timer to settle the test, even under fake time.
      jest.advanceTimersByTime(90000);
      await expect(stuck).rejects.toThrow('callback');
      expect(releasedAtDeadline).toBe(true);
      expect(f.released()).toBe(true);
      expect(f.close).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('continues after a clean terminal failure', async () => {
    const f = fixture(
      [connected, delivery, event('session.execution.failed', { error: { message: 'model refused' } })],
      [connected, event(delivery.type, { inboxID: 'msg_two' }), ended('recovered'), done],
    );
    const first = f.runtime.submit(f.turn);
    const follow = f.runtime.submit({ ...f.turn, sessionID, reservePrompt: async () => 'msg_two' });
    await expect(first).rejects.toThrow('model refused');
    expect((await follow).text).toBe('recovered');
    expect(f.close).not.toHaveBeenCalled();
  });

  it('cancels a queued turn immediately without overtaking the active turn', async () => {
    const f = fixture(
      [connected, delivery, done],
      [connected, event(delivery.type, { inboxID: 'msg_last' }), ended('last'), done],
    );
    const hold = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const first = f.runtime.submit({
      ...f.turn,
      onEvent: async () => {
        started.resolve();
        await hold.promise;
      },
    });
    await started.promise;
    const cancel = new AbortController();
    const skipped = f.runtime.submit({ ...f.turn, signal: cancel.signal });
    const last = f.other.submit({ ...f.turn, sessionID, reservePrompt: async () => 'msg_last' });
    cancel.abort(new Error('withdrawn'));
    await expect(skipped).rejects.toThrow('withdrawn');
    await Bun.sleep(1);
    expect(f.session.prompt).toHaveBeenCalledTimes(1);
    hold.resolve();
    await first;
    expect((await last).id).toBe('msg_last');
    expect(f.session.prompt).toHaveBeenCalledTimes(2);
    expect(f.close).not.toHaveBeenCalled();
  });

  it('aborts a silent read and does not send queued work on the dead lease', async () => {
    const f = fixture([connected, delivery, event('silent')]);
    const controller = new AbortController();
    const first = f.runtime.submit({ ...f.turn, signal: controller.signal });
    const second = f.runtime.submit(f.turn);
    await f.blocked;
    controller.abort(new Error('caller cancelled'));
    const results = await Promise.allSettled([first, second]);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    expect(f.session.prompt).toHaveBeenCalledTimes(1);
    expect(f.released()).toBe(true);
  });
});

const held = [
  'answered',
  'interrupted',
  'resent',
  'resent after marker',
  'foreign',
  'foreign after marker',
  'truncated',
  'succeeded without answer',
] as const;
it.each(held)('settles a prompt ID the resumed session already holds (%s)', async (state) => {
  const f = fixture([connected, event('session.inbox.delivered', { inboxID: 'msg_retry' }), ended('resent'), done]);
  const user = (id: string) => ({ id, type: 'user' });
  f.session.message.get.mockResolvedValueOnce(user('msg_new'));
  if (state.startsWith('resent')) f.session.message.get.mockResolvedValueOnce(user('msg_retry'));
  const answered = [
    { id: 'msg_idle', type: 'idle', outcome: 'succeeded' },
    { id: 'msg_answer', type: 'assistant', content: [{ type: 'text', text: 'kept' }] },
  ];
  const stopped = { id: 'msg_step', type: 'assistant', error: { message: 'Step interrupted' } };
  const marker = { id: 'msg_marker', type: 'idle', outcome: 'interrupted' };
  const history = {
    answered: [...answered, user('msg_new')],
    interrupted: [stopped, user('msg_new')],
    resent: [...answered, user('msg_retry'), stopped, user('msg_new')],
    'resent after marker': [...answered, user('msg_retry'), marker, stopped, user('msg_new')],
    foreign: [...answered, user('msg_later'), stopped, user('msg_new')],
    'foreign after marker': [...answered, user('msg_later'), marker, stopped, user('msg_new')],
    truncated: answered,
    'succeeded without answer': [{ id: 'msg_idle', type: 'idle', outcome: 'succeeded' }, stopped, user('msg_new')],
  }[state];
  f.client.message.list.mockImplementation(async (input: { type?: string }) =>
    input.type === 'assistant'
      ? { data: [{ id: 'msg_old', type: 'assistant' }], cursor: {} }
      : { data: history as any[], cursor: state === 'truncated' ? { next: 'older' } : {} },
  );
  const attempts: number[] = [];
  const reservePrompt = async (_: string, _signal: AbortSignal, attempt: number) => {
    attempts.push(attempt);
    return attempt ? 'msg_retry' : 'msg_new';
  };
  const submitted = mock((_: boolean) => {});
  const result = f.runtime.submit({ ...f.turn, sessionID, reservePrompt, onSubmission: submitted });
  if (state === 'foreign' || state === 'foreign after marker' || state === 'truncated' || state === 'succeeded without answer') {
    const refused = await result.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(f.session.prompt).not.toHaveBeenCalled();
    expect(refused).toBeInstanceOf(ProviderRequestRejectedError);
    expect((refused as Error).message).toContain(
      state === 'truncated' ? 'beyond the history scanned' : 'without a settled answer',
    );
    return;
  }
  expect(await result).toEqual({
    sessionID,
    id: state === 'answered' ? 'msg_new' : 'msg_retry',
    text: state === 'interrupted' ? 'resent' : 'kept',
  });
  expect(attempts).toEqual(state === 'answered' ? [0] : [0, 1]);
  expect(f.session.prompt.mock.calls.map(([input]) => input.id)).toEqual(state === 'interrupted' ? ['msg_retry'] : []);
  expect(submitted).toHaveBeenCalledWith(true);
});
