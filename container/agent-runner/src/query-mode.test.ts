/**
 * A session with its own room runs task rows and people's messages in separate queries. Drives the real
 * `runPollLoop` against a provider whose first turn is slow, so the second row arrives mid-turn, as a person's reply
 * did four and eight minutes into dispatched work. All identifiers are invented.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import type { MessageInRow } from './db/messages-in.js';
import { setContinuation } from './db/session-state.js';
import { getInboundDb, getOutboundDb } from './mailbox/sqlite/connection.js';
import { queueWorkContinuation } from './modules/mailbox/index.js';
import { closeSessionDb, initTestSessionDb } from './modules/mailbox/testing.js';
import { runPollLoop } from './poll-loop.js';
import type { AgentQuery, QueryInput } from './providers/types.js';
import { rowsForNewQuery, rowsForQuery } from './query-mode.js';

const THREAD = 'chan-1:thread-1';
const DISPATCH = {
  prompt: 'Build the forecast for topic-1.',
  dispatch: { contextKey: 'watch/topic-1', eventKey: 'e1' },
};
const REPLY = { sender: 'Dana', senderId: 'person-1', text: 'Why is this being built in another thread?' };

function insertRow(id: string, kind: 'task' | 'chat', content: object, onWake = 0): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, thread_id, content, trigger, on_wake)
       VALUES (?, ?, ?, 'pending', 'chan-1', 'discord', ?, ?, 1, ?)`,
    )
    .run(id, kind, new Date().toISOString(), THREAD, JSON.stringify(content), onWake);
}

function inRoom(): void {
  const db = getInboundDb();
  db.exec(
    'CREATE TABLE IF NOT EXISTS session_routing (id INTEGER PRIMARY KEY, channel_type TEXT, platform_id TEXT, thread_id TEXT)',
  );
  db.prepare("INSERT OR REPLACE INTO session_routing VALUES (1, 'discord', 'chan-1', ?)").run(THREAD);
}

/** Records each query's opening prompt, continuation and pushes; the first turn takes 1.5s, and an abort cuts it. */
function slowFirstTurnProvider() {
  const queries: Array<{
    prompt: string;
    continuation: string | undefined;
    pushes: string[];
    endedBeforeResult: boolean;
    aborted: boolean;
  }> = [];
  const provider = {
    supportsNativeSlashCommands: false,
    registerMemorySessionHook: () => {},
    isSessionInvalid: () => false,
    query: (input: QueryInput): AgentQuery => {
      const record = {
        prompt: input.prompt,
        continuation: input.continuation,
        pushes: [] as string[],
        endedBeforeResult: false,
        aborted: false,
      };
      queries.push(record);
      const n = queries.length;
      let endedResolve: () => void = () => {};
      const ended = new Promise<void>((resolve) => (endedResolve = resolve));
      let abortResolve: () => void = () => {};
      const abortedSignal = new Promise<void>((resolve) => (abortResolve = resolve));
      let resultSent = false;
      async function* events() {
        yield { type: 'init' as const, continuation: `session-${n}` };
        if (n === 1) await Promise.race([new Promise((resolve) => setTimeout(resolve, 1500)), abortedSignal]);
        if (record.aborted) return;
        resultSent = true;
        yield { type: 'result' as const, text: `answer ${n}` };
        await ended;
      }
      return {
        resolvedModel: 'mock:group-default',
        resolvedEffort: null,
        push: (message: string) => {
          record.pushes.push(message);
        },
        end: () => {
          if (!resultSent) record.endedBeforeResult = true;
          endedResolve();
        },
        abort: () => {
          record.aborted = true;
          abortResolve();
          endedResolve();
        },
        events: events(),
      };
    },
  };
  return { provider, queries };
}

async function untilQueries(queries: unknown[], n: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (queries.length < n) {
    if (Date.now() > deadline) throw new Error(`provider queried ${queries.length} of ${n} times`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await new Promise((resolve) => setTimeout(resolve, 300));
}

function outbound(kind: string): Array<{ in_reply_to: string | null; content: string }> {
  return getOutboundDb()
    .prepare('SELECT in_reply_to, content FROM messages_out WHERE kind = ? ORDER BY seq')
    .all(kind) as Array<{
    in_reply_to: string | null;
    content: string;
  }>;
}

async function run(first: () => void, midTurn: () => void, expectedQueries = 2) {
  const { provider, queries } = slowFirstTurnProvider();
  first();
  const controller = new AbortController();
  const loop = runPollLoop({
    provider: provider as never,
    providerName: 'mock',
    cwd: '/tmp',
    signal: controller.signal,
  });
  try {
    await untilQueries(queries, 1);
    midTurn();
    await untilQueries(queries, expectedQueries);
  } finally {
    controller.abort();
    await loop.catch(() => {});
  }
  return queries;
}

beforeEach(() => {
  initTestSessionDb();
  getInboundDb()
    .prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES ('ops-room', 'Ops Room', 'channel', 'discord', 'chan-1', NULL)`,
    )
    .run();
  setContinuation('mock', 'prior-session');
});

afterEach(() => {
  closeSessionDb();
});

describe('a session with its own room', () => {
  it("answers a person's reply that arrives mid-work in the same conversation, once the work's turn ends", async () => {
    inRoom();
    const queries = await run(
      () => insertRow('d1', 'task', DISPATCH),
      () => insertRow('c1', 'chat', REPLY),
    );

    expect(queries[0]).toMatchObject({ pushes: [], aborted: false, endedBeforeResult: false });
    expect(queries[1]!.prompt).toContain(REPLY.text);
    expect(queries.map((q) => q.continuation)).toEqual(['prior-session', 'session-1']);
    expect(outbound('task_log').map((r) => JSON.parse(r.content).taskMessageIds)).toEqual([['d1']]);
    expect(outbound('chat').map((r) => JSON.parse(r.content).text)).toEqual(['answer 2']);
  }, 20_000);

  it('runs a dispatch row that comes due mid-conversation as a task run of its own, which posts nothing', async () => {
    inRoom();
    const queries = await run(
      () => insertRow('c1', 'chat', REPLY),
      () => insertRow('d1', 'task', DISPATCH),
    );

    expect(queries[0]!.pushes).toEqual([]);
    expect(queries[1]!.prompt).toContain(DISPATCH.prompt);
    expect(outbound('chat').map((r) => JSON.parse(r.content).text)).toEqual(['answer 1']);
    expect(outbound('task_log').map((r) => JSON.parse(r.content).taskMessageIds)).toEqual([['d1']]);
  }, 20_000);
});

describe('a session with its own room, around lifecycle notes and continuations', () => {
  it('opens with a note only a first poll can see, then runs the dispatch row as a task run', async () => {
    inRoom();
    const note = { sender: 'system', senderId: 'system', text: '[system] The host restarted; say what was done.' };
    const queries = await run(
      () => {
        insertRow('d1', 'task', DISPATCH);
        insertRow('n1', 'chat', note, 1);
      },
      () => {},
    );

    expect(queries[0]!.prompt).toContain(note.text);
    expect(queries[0]!.prompt).not.toContain(DISPATCH.prompt);
    expect(queries[1]!.prompt).toContain(DISPATCH.prompt);
    expect(outbound('task_log').map((r) => JSON.parse(r.content).taskMessageIds)).toEqual([['d1']]);
  }, 20_000);

  it("answers a reply before the work's queued continuation, which then resumes in its own query", async () => {
    inRoom();
    const queries = await run(
      () => {
        insertRow('d1', 'task', DISPATCH);
        queueWorkContinuation('Finish the forecast and post it.', 'd1');
      },
      () => insertRow('c1', 'chat', REPLY),
      3,
    );

    expect(queries[0]!.pushes).toEqual([]);
    expect(queries[1]!.prompt).toContain(REPLY.text);
    expect(queries[1]!.pushes).toEqual([]);
    expect(queries[2]!.prompt).toContain('Finish the forecast and post it.');
  }, 30_000);
});

describe('a slash command during dispatched work', () => {
  it('waits for the work to finish instead of aborting it', async () => {
    inRoom();
    const { provider, queries } = slowFirstTurnProvider();
    insertRow('d1', 'task', DISPATCH);
    const controller = new AbortController();
    const loop = runPollLoop({
      provider: provider as never,
      providerName: 'mock',
      cwd: '/tmp',
      signal: controller.signal,
    });
    try {
      await untilQueries(queries, 1);
      insertRow('c1', 'chat', { ...REPLY, text: '/clear' });
      const deadline = Date.now() + 10_000;
      while (outbound('chat').length === 0) {
        if (Date.now() > deadline) throw new Error('/clear never ran');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    } finally {
      controller.abort();
      await loop.catch(() => {});
    }

    expect(queries[0]).toMatchObject({ aborted: false, endedBeforeResult: false });
    expect(outbound('task_log').map((r) => JSON.parse(r.content).taskMessageIds)).toEqual([['d1']]);
    expect(outbound('chat').map((r) => JSON.parse(r.content).text)).toEqual(['Session cleared.']);
  }, 20_000);
});

describe('rowsForQuery', () => {
  const row = (id: string, kind: string, trigger = 1): MessageInRow =>
    ({ id, kind, trigger, content: kind === 'system' ? '{"subtype":"recall_context"}' : '{}' }) as MessageInRow;
  const pending = [row('d1', 'task'), row('recall-c1', 'system'), row('c1', 'chat'), row('c0', 'chat', 0)];
  const note = {
    ...row('n1', 'chat'),
    content: '{"sender":"system","text":"[system] memory pressure"}',
  } as MessageInRow;

  it('in a room, holds the other mode with its recall row, and only a waiting trigger ends an idle query', () => {
    inRoom();
    expect(rowsForQuery(pending, true)).toEqual({ rows: [pending[0]!], held: true });
    expect(rowsForQuery(pending, false)).toEqual({ rows: pending.slice(1), held: true });
    expect(rowsForQuery([row('d1', 'task'), row('c0', 'chat', 0)], true).held).toBe(false);
  });

  it('lets a host note join a running query of either mode, but opens a task query with task rows alone', () => {
    inRoom();
    expect(rowsForQuery([note], true)).toEqual({ rows: [note], held: false });
    expect(rowsForQuery([note], false)).toEqual({ rows: [note], held: false });
    expect(rowsForNewQuery([row('d1', 'task'), note]).map((r) => r.id)).toEqual(['d1']);
    expect(rowsForNewQuery([note, row('c1', 'chat')]).map((r) => r.id)).toEqual(['n1', 'c1']);
  });

  it('in a task session, mixes as before', () => {
    expect(rowsForQuery(pending, true)).toEqual({ rows: pending, held: false });
  });
});
