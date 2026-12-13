import { describe, expect, it, jest, mock } from 'bun:test';

import { openCode2Runtime } from './opencode2-runtime.js';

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
  const session = {
    create: mock(async () => ({ id: sessionID, model, location })),
    get: mock(async () => ({ id: sessionID, model: selected, location })),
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
          await new Promise(() => {});
        }
        if (item.type === 'server.connected') order.push('connected');
        yield item;
      }
    })();
  });
  const lease = {
    client: { session, event: { subscribe }, plugin: { list: mock() } },
    cwd: location.directory,
    plugins: { verify, plugins: [] },
    signal: lifetime.signal,
    submissions: { tail: Promise.resolve() },
    close,
  };
  const seen: string[] = [];
  const turn = { model, text: 'input', reservePrompt, onEvent: (item: { type: string }) => seen.push(item.type) };
  return {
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
    pulse: () => pulse(),
    released: () => subscribed.aborted,
  };
}

describe('OpenCode 2 runtime', () => {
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
      [connected, event(delivery.type, { inboxID: 'msg_two' }), done],
    );
    const gate = Promise.withResolvers<void>();
    const switched = { ...model, variant: 'high' };
    f.session.switchModel.mockImplementationOnce(async () => {
      expect(f.seen.at(-1)).toBe(done.type);
      gate.resolve();
    });
    f.session.get
      .mockResolvedValueOnce({ id: sessionID, model, location })
      .mockResolvedValueOnce({ id: sessionID, model: switched, location });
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
    const f = fixture([connected, delivery, done], [connected, event(delivery.type, { inboxID: 'msg_last' }), done]);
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
