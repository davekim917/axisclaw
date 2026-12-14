/**
 * Scheduled task fires start the provider with no resumed continuation by
 * default, thread-bound or not; a --continuous, dispatch or retried fire, or any batch
 * holding a non-task row, resumes exactly as before.
 * Drives the real `runPollLoop` against a provider that records the
 * continuation each query was handed.
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { readFileSync } from 'fs';

import { getInboundDb, getOutboundDb } from './mailbox/sqlite/connection.js';
import { closeSessionDb, initTestSessionDb } from './modules/mailbox/testing.js';
import { getContinuation, setContinuation } from './db/session-state.js';
import { extractRouting } from './formatter.js';
import { getMessageIn, type MessageInRow } from './db/messages-in.js';
import { MockProvider } from './providers/mock.js';
import type { AgentQuery, QueryInput } from './providers/types.js';
import { processQuery, runPollLoop, selectInTurnFollowUps } from './poll-loop.js';
import { isFreshContextTaskBatch, taskRowFiresFresh } from './fresh-context-task.js';
import {
  getWorkContinuation,
  getLiveWorkContinuation,
  queueWorkContinuation,
  markWorkContinuationRunning,
  requeueWorkContinuationIfMatches,
} from './modules/mailbox/index.js';

class RecordingProvider extends MockProvider {
  readonly continuations: Array<string | undefined> = [];
  query(input: QueryInput): AgentQuery {
    this.continuations.push(input.continuation);
    return super.query(input);
  }
}

beforeEach(() => {
  initTestSessionDb();
  getInboundDb()
    .prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES ('discord-test', 'Discord Test', 'channel', 'discord', 'chan-1', NULL)`,
    )
    .run();
});

afterEach(() => {
  closeSessionDb();
});

function taskSession(threadId = 'system:tasks:series-a'): void {
  const db = getInboundDb();
  db.exec(
    'CREATE TABLE IF NOT EXISTS session_routing (id INTEGER PRIMARY KEY, channel_type TEXT, platform_id TEXT, thread_id TEXT)',
  );
  db.prepare('INSERT OR REPLACE INTO session_routing (id, thread_id) VALUES (1, ?)').run(threadId);
}

function insertRow(id: string, kind: 'task' | 'chat', content: object, threadId: string | null = null): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, thread_id, content, trigger)
       VALUES (?, ?, ?, 'pending', 'chan-1', 'discord', ?, ?, 1)`,
    )
    .run(id, kind, new Date().toISOString(), threadId, JSON.stringify(content));
}

async function waitForQueries(provider: RecordingProvider, n: number, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (provider.continuations.length < n) {
    if (Date.now() > deadline) throw new Error(`provider queried ${provider.continuations.length} of ${n} times`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function runOneBatch(provider: RecordingProvider): Promise<void> {
  const controller = new AbortController();
  const loop = runPollLoop({ provider, providerName: 'mock', cwd: '/tmp', signal: controller.signal });
  try {
    await waitForQueries(provider, 1);
    // Let the turn finish so the new continuation is persisted.
    await new Promise((resolve) => setTimeout(resolve, 300));
  } finally {
    controller.abort();
    await loop.catch(() => {});
  }
}

describe('scheduled task fires', () => {
  it('a parent-channel fire with no flag starts with no resumed continuation', async () => {
    setContinuation('mock', 'prior-session');
    insertRow('t1', 'task', { prompt: 'check the watch' });
    const provider = new RecordingProvider();

    await runOneBatch(provider);

    expect(provider.continuations[0]).toBeUndefined();
    // The fresh turn's own session is what gets stored, not the old one.
    expect(getContinuation('mock')).toStartWith('mock-session-');
  });

  it('a thread-bound fire starts fresh: the thread is where it posts, not a conversation', async () => {
    setContinuation('mock', 'prior-session');
    insertRow('t1', 'task', { prompt: 'post in the thread' }, 'thread-7');
    const provider = new RecordingProvider();

    await runOneBatch(provider);

    expect(provider.continuations[0]).toBeUndefined();
  });

  it('a --continuous fire resumes the stored continuation', async () => {
    setContinuation('mock', 'prior-session');
    insertRow('t1', 'task', { prompt: 'compare with last time', continuous: true });
    const provider = new RecordingProvider();

    await runOneBatch(provider);

    expect(provider.continuations[0]).toBe('prior-session');
  });

  it('a retry of an interrupted fire resumes the session that attempt stored', async () => {
    setContinuation('mock', 'interrupted-attempt-session');
    insertRow('t1', 'task', { prompt: 'check the watch' });
    getInboundDb().prepare('UPDATE messages_in SET tries = 1 WHERE id = ?').run('t1');
    const provider = new RecordingProvider();

    await runOneBatch(provider);

    expect(provider.continuations[0]).toBe('interrupted-attempt-session');
  });

  it('a fire that comes due while the previous query is still open ends it and starts fresh', async () => {
    setContinuation('mock', 'prior-session');
    insertRow('t1', 'task', { prompt: 'first fire' });
    const provider = new RecordingProvider();
    const controller = new AbortController();
    const loop = runPollLoop({ provider, providerName: 'mock', cwd: '/tmp', signal: controller.signal });
    try {
      await waitForQueries(provider, 1);
      // The mock keeps its stream open after the result, as the real providers do.
      await new Promise((resolve) => setTimeout(resolve, 300));
      insertRow('t2', 'task', { prompt: 'second fire' });
      await waitForQueries(provider, 2, 8000);
      expect(provider.continuations).toEqual([undefined, undefined]);
    } finally {
      controller.abort();
      await loop.catch(() => {});
    }
  });

  it.each(['system:tasks', 'system:tasks:series-a'])(
    'ends and logs a spent claim before a fresh fire in %s',
    async (threadId) => {
      taskSession(threadId);
      setContinuation('mock', 'prior-session');
      const work = {
        id: 'old',
        task: 'finish the report',
        phase: 'queued',
        chain: 1,
        resume_attempts: 2,
        runner_id: 'previous',
      };
      getOutboundDb()
        .prepare("INSERT INTO session_state (key, value, updated_at) VALUES ('work_continuation', ?, ?)")
        .run(JSON.stringify(work), new Date(Date.now() - 120 * 86_400_000).toISOString());
      insertRow('t1', 'task', { prompt: 'check the watch' });
      const provider = new RecordingProvider();
      const log = spyOn(console, 'error');
      try {
        await runOneBatch(provider);
        expect(provider.continuations).toEqual([undefined]);
        expect(getWorkContinuation()).toBeUndefined();
        expect(log).toHaveBeenCalledWith(
          expect.stringContaining('Ended durable continuation old reason=attempts-exhausted'),
        );
      } finally {
        log.mockRestore();
      }
    },
  );

  it('an unrelated launch preserves exhausted work without claiming it or carrying the old transcript', async () => {
    taskSession();
    const work = {
      id: 'saved',
      phase: 'queued',
      task: 'finish export',
      chain: 1,
      resume_attempts: 2,
      recovery_episode: 3,
    };
    getOutboundDb()
      .prepare("INSERT INTO session_state (key, value, updated_at) VALUES ('work_continuation', ?, ?)")
      .run(JSON.stringify(work), new Date().toISOString());
    setContinuation('mock', 'prior-session');
    insertRow('new', 'task', { prompt: 'check the watch' });
    const prior = process.env.NANOCLAW_EXHAUSTED_CONTINUATION;
    process.env.NANOCLAW_EXHAUSTED_CONTINUATION = JSON.stringify(['saved', 3, 2]);
    try {
      expect(getLiveWorkContinuation('boot')).toBeUndefined();
      expect(markWorkContinuationRunning('saved', 'new-runner')).toBeUndefined();
      const provider = new RecordingProvider();
      await runOneBatch(provider);
      expect(provider.continuations).toEqual([undefined]);
      expect(getWorkContinuation()).toEqual(work);
    } finally {
      if (prior === undefined) delete process.env.NANOCLAW_EXHAUSTED_CONTINUATION;
      else process.env.NANOCLAW_EXHAUSTED_CONTINUATION = prior;
    }
  });

  it('keeps an authorized final attempt and a running turn, but ends a spent claim or missing task source', () => {
    taskSession();
    insertRow('origin', 'task', { prompt: 'first fire' });
    getInboundDb().exec("UPDATE messages_in SET status = 'completed' WHERE id = 'origin'");
    const save = (phase: string, runner_id?: string) => {
      const work = {
        id: 'last',
        source_message_id: 'origin',
        task: 'finish the report',
        phase,
        chain: 1,
        resume_attempts: 2,
        runner_id,
      };
      getOutboundDb()
        .prepare("INSERT OR REPLACE INTO session_state (key, value, updated_at) VALUES ('work_continuation', ?, ?)")
        .run(JSON.stringify(work), new Date().toISOString());
    };
    save('queued');
    getOutboundDb()
      .prepare("UPDATE session_state SET updated_at = ? WHERE key = 'work_continuation'")
      .run(new Date(Date.now() - 8 * 86_400_000).toISOString());
    expect(getLiveWorkContinuation('boot')?.id).toBe('last');
    expect(markWorkContinuationRunning('last', 'active')?.id).toBe('last');
    expect(getLiveWorkContinuation('poll')?.id).toBe('last');
    expect(requeueWorkContinuationIfMatches('last', 'active', 'unstarted')).toBe(true);
    expect(getLiveWorkContinuation('poll')?.id).toBe('last');
    expect(markWorkContinuationRunning('last', 'active')?.id).toBe('last');
    expect(requeueWorkContinuationIfMatches('last', 'active')).toBe(true);
    expect(getLiveWorkContinuation('poll')).toBeUndefined();
    save('running', 'previous');
    expect(getLiveWorkContinuation('boot')).toBeUndefined();
    save('queued');
    getInboundDb().exec("DELETE FROM messages_in WHERE id = 'origin'");
    expect(getLiveWorkContinuation('poll')).toBeUndefined();
    expect(getWorkContinuation()).toBeUndefined();
  });

  it('drops deleted task work at idle admission without querying the provider', async () => {
    taskSession();
    insertRow('origin', 'task', { prompt: 'first fire' });
    expect(queueWorkContinuation('finish the report', 'origin').accepted).toBe(true);
    expect(getLiveWorkContinuation('boot')).toBeDefined();
    getInboundDb().exec("DELETE FROM messages_in WHERE id = 'origin'");
    const provider = new RecordingProvider();
    const log = spyOn(console, 'error');
    const controller = new AbortController();
    const loop = runPollLoop({ provider, providerName: 'mock', cwd: '/tmp', signal: controller.signal });
    try {
      const deadline = Date.now() + 3000;
      while (getWorkContinuation() && provider.continuations.length === 0 && Date.now() < deadline) await Bun.sleep(10);
      expect(provider.continuations).toHaveLength(0);
      expect(getWorkContinuation()).toBeUndefined();
      expect(log).toHaveBeenCalledWith(expect.stringContaining('reason=source-gone'));
    } finally {
      log.mockRestore();
      controller.abort();
      await loop;
    }
  });

  it.each([true, false])('checks the source at in-query admission (deleted=%s)', async (deleted) => {
    taskSession();
    insertRow('origin', 'task', { prompt: 'first fire' });
    getInboundDb().exec("UPDATE messages_in SET status = 'completed' WHERE id = 'origin'");
    const routing = extractRouting([getMessageIn('origin')!]);
    const pushes: string[] = [];
    async function* events() {
      yield { type: 'init' as const, continuation: 'prior-session' };
      expect(queueWorkContinuation('finish the report', 'origin').accepted).toBe(true);
      if (deleted) getInboundDb().exec("DELETE FROM messages_in WHERE id = 'origin'");
      yield { type: 'result' as const, text: 'first fire complete' };
    }
    const query: AgentQuery = {
      push: (message) => {
        pushes.push(message);
      },
      end: () => {},
      abort: () => {},
      events: events(),
    };
    await processQuery(query, routing, ['origin'], 'mock', undefined, 'first fire', undefined, {}, 'runner');
    if (deleted) {
      expect(pushes).toEqual([]);
      expect(getWorkContinuation()).toBeUndefined();
    } else {
      expect(pushes).toHaveLength(1);
      expect(pushes[0]).toContain('finish the report');
    }
  });

  it('a fire that comes due while a continue_work is queued resumes, so that work keeps its conversation', async () => {
    setContinuation('mock', 'prior-session');
    queueWorkContinuation('finish the report from the last fire');
    insertRow('t1', 'task', { prompt: 'check the watch' });
    const provider = new RecordingProvider();

    await runOneBatch(provider);

    expect(provider.continuations[0]).toBe('prior-session');
  });

  it('a fire that comes due while a wait wake is still pending resumes', async () => {
    setContinuation('mock', 'prior-session');
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, process_after, content, trigger)
         VALUES ('schedule-wake-w1', 'chat', ?, 'pending', ?, '{"text":"[system] check back"}', 1)`,
      )
      .run(new Date().toISOString(), new Date(Date.now() + 3_600_000).toISOString());
    insertRow('t1', 'task', { prompt: 'check the watch' });
    const provider = new RecordingProvider();

    await runOneBatch(provider);

    expect(provider.continuations[0]).toBe('prior-session');
  });

  it('a fire that comes due mid-turn is held, the turn is not ended, and the fire runs fresh once idle', async () => {
    setContinuation('mock', 'prior-session');
    insertRow('t1', 'task', { prompt: 'first fire' });
    const continuations: Array<string | undefined> = [];
    let resultSeen = false;
    const endCalls: boolean[] = [];
    let queries = 0;
    const provider = {
      supportsNativeSlashCommands: false,
      registerMemorySessionHook: () => {},
      isSessionInvalid: () => false,
      query: (input: QueryInput): AgentQuery => {
        continuations.push(input.continuation);
        const n = ++queries;
        let endedResolve: () => void = () => {};
        const ended = new Promise<void>((resolve) => (endedResolve = resolve));
        async function* events() {
          yield { type: 'init' as const, continuation: `session-${n}` };
          if (n === 1) await new Promise((resolve) => setTimeout(resolve, 1500));
          resultSeen = true;
          yield { type: 'result' as const, text: `fire ${n} done` };
          await ended;
        }
        return {
          push: () => {},
          end: () => {
            if (n === 1) endCalls.push(resultSeen);
            endedResolve();
          },
          abort: () => endedResolve(),
          events: events(),
        };
      },
    };
    const controller = new AbortController();
    const loop = runPollLoop({
      provider: provider as never,
      providerName: 'mock',
      cwd: '/tmp',
      signal: controller.signal,
    });
    try {
      const deadline = Date.now() + 10_000;
      while (continuations.length < 1) await new Promise((resolve) => setTimeout(resolve, 20));
      // Mid-turn: the first query has not produced its result yet.
      insertRow('t2', 'task', { prompt: 'second fire' });
      while (continuations.length < 2) {
        if (Date.now() > deadline) throw new Error('second fire never ran');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      // The first fire reset; the held second fire started fresh too, not in session-1.
      expect(continuations).toEqual([undefined, undefined]);
      expect(endCalls.length).toBeGreaterThan(0);
      expect(endCalls.every((afterResult) => afterResult)).toBe(true);
    } finally {
      controller.abort();
      await loop.catch(() => {});
    }
  }, 15_000);

  it('a chat row batched with a fire keeps the conversation', async () => {
    setContinuation('mock', 'prior-session');
    insertRow('t1', 'task', { prompt: 'check the watch' });
    insertRow('c1', 'chat', { sender: 'Alice', text: 'and what about yesterday?' });
    const provider = new RecordingProvider();

    await runOneBatch(provider);

    expect(provider.continuations[0]).toBe('prior-session');
  });

  it('a chat-only batch keeps the conversation', async () => {
    setContinuation('mock', 'prior-session');
    insertRow('c1', 'chat', { sender: 'Alice', text: 'hello again' });
    const provider = new RecordingProvider();

    await runOneBatch(provider);

    expect(provider.continuations[0]).toBe('prior-session');
  });
});

describe('isFreshContextTaskBatch', () => {
  const row = (kind: string, content: object | string, threadId: string | null = null): MessageInRow =>
    ({
      id: 'x',
      kind,
      thread_id: threadId,
      content: typeof content === 'string' ? content : JSON.stringify(content),
    }) as MessageInRow;

  it('is true only when every non-system row is a task that fires fresh', () => {
    expect(isFreshContextTaskBatch([row('task', { prompt: 'p' })])).toBe(true);
    expect(isFreshContextTaskBatch([row('system', { text: 'recall' }), row('task', { prompt: 'p' })])).toBe(true);
    expect(isFreshContextTaskBatch([row('task', { prompt: 'p' }), row('chat', { text: 'hi' })])).toBe(false);
    expect(isFreshContextTaskBatch([row('system', { text: 'recall' })])).toBe(false);
    expect(isFreshContextTaskBatch([])).toBe(false);
  });

  it('keeps --continuous, dispatch and retried fires, and unreadable rows, continuous; thread-bound starts fresh', () => {
    expect(taskRowFiresFresh(row('task', { prompt: 'p' }, 'thread-7'))).toBe(true);
    expect(taskRowFiresFresh(row('task', { prompt: 'p', continuous: true }, 'thread-7'))).toBe(false);
    expect(taskRowFiresFresh(row('task', { prompt: 'p', continuous: true }))).toBe(false);
    expect(taskRowFiresFresh(row('task', { prompt: 'p', continuous: false }))).toBe(true);
    expect(taskRowFiresFresh(row('task', { prompt: 'p', dispatch: { contextKey: 'k', eventKey: 'e' } }))).toBe(false);
    expect(taskRowFiresFresh({ ...row('task', { prompt: 'p' }), tries: 1 })).toBe(false);
    expect(taskRowFiresFresh(row('task', 'not json'))).toBe(false);
    expect(taskRowFiresFresh(row('chat', { text: 'hi' }))).toBe(false);
  });
});

const sharedCases = JSON.parse(readFileSync(new URL('./fresh-context-cases.json', import.meta.url), 'utf8')) as {
  cases: Array<{
    name: string;
    kind: string;
    thread_id: string | null;
    tries: number;
    content: string;
    runner: boolean;
  }>;
};

describe('shared fresh-fire cases (fresh-context-cases.json, also run by the host suite)', () => {
  for (const c of sharedCases.cases) {
    it(c.name, () => {
      const row = { id: 'x', kind: c.kind, thread_id: c.thread_id, tries: c.tries, content: c.content } as MessageInRow;
      expect(taskRowFiresFresh(row)).toBe(c.runner);
    });
  }
});

describe('selectInTurnFollowUps', () => {
  it('leaves a fresh task fire pending instead of pushing it into the running conversation', () => {
    const task = (id: string, content: object): MessageInRow =>
      ({ id, kind: 'task', trigger: 1, thread_id: null, content: JSON.stringify(content) }) as MessageInRow;
    const admitted = selectInTurnFollowUps([
      task('fresh', { prompt: 'p' }),
      task('kept', { prompt: 'p', continuous: true }),
    ]);
    expect(admitted.map((m) => m.id)).toEqual(['kept']);
    expect(selectInTurnFollowUps([task('fresh', { prompt: 'p' })])).toEqual([]);
  });

  it('admits a fire into the running conversation while the session holds open work', () => {
    queueWorkContinuation('finish the report');
    const task = { id: 'fresh', kind: 'task', trigger: 1, thread_id: null, content: '{"prompt":"p"}' } as MessageInRow;
    expect(selectInTurnFollowUps([task]).map((m) => m.id)).toEqual(['fresh']);
  });
});
