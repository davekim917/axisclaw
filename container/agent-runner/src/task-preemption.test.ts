/**
 * A person's message in a room preempts a busy task run: the run stops at the next tool boundary, the person gets
 * their own conversation, and the task's rows re-run afterwards in the same session. Drives the real `runPollLoop`.
 * All identifiers are invented.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { setContinuation } from './db/session-state.js';
import { getInboundDb, getOutboundDb } from './mailbox/sqlite/connection.js';
import { getAgentMailbox } from './mailbox/index.js';
import { getTaskPreemptions, getWorkContinuation, queueWorkContinuation } from './modules/mailbox/index.js';
import { closeSessionDb, initTestSessionDb } from './modules/mailbox/testing.js';
import { runPollLoop } from './poll-loop.js';
import type { AgentQuery, QueryInput } from './providers/types.js';

const THREAD = 'chan-1:thread-1';
const DISPATCH = {
  prompt: 'Build the forecast for topic-1.',
  dispatch: { contextKey: 'watch/topic-1', eventKey: 'e1' },
};
const REPLY = { sender: 'Dana', senderId: 'person-1', text: 'Is the forecast using last week?' };

function insertRow(id: string, kind: 'task' | 'chat', content: object): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, thread_id, content, trigger, on_wake)
       VALUES (?, ?, ?, 'pending', 'chan-1', 'discord', ?, ?, 1, 0)`,
    )
    .run(id, kind, new Date().toISOString(), THREAD, JSON.stringify(content));
}

function inRoom(): void {
  const db = getInboundDb();
  db.exec(
    'CREATE TABLE IF NOT EXISTS session_routing (id INTEGER PRIMARY KEY, channel_type TEXT, platform_id TEXT, thread_id TEXT)',
  );
  db.prepare("INSERT OR REPLACE INTO session_routing VALUES (1, 'discord', 'chan-1', ?)").run(THREAD);
}

function outbound(kind: string): Array<{ content: string }> {
  return getOutboundDb().prepare('SELECT content FROM messages_out WHERE kind = ? ORDER BY seq').all(kind) as Array<{
    content: string;
  }>;
}

function ackOf(id: string): string | undefined {
  return (
    getOutboundDb().prepare('SELECT status FROM processing_ack WHERE message_id = ?').get(id) as {
      status: string;
    } | null
  )?.status;
}

/**
 * The first query is a task run that stays busy until aborted, with `tools` reporting its tool calls in flight; every
 * later query answers at once.
 */
function provider(
  opts: {
    resultAfterAbort?: boolean;
    reportsToolCalls?: boolean;
    answersPushes?: 'result' | 'settled';
    failsFirstPush?: boolean;
    failsQuery?: number;
  } = {},
) {
  const tools = { inFlight: [] as { tool: string; ageMs: number }[], background: false };
  const queries: Array<{
    prompt: string;
    continuation: string | undefined;
    aborted: boolean;
    abortedAt?: number;
    pushes: string[];
  }> = [];
  let failedPush = false;
  const p = {
    supportsNativeSlashCommands: false,
    registerMemorySessionHook: () => {},
    isSessionInvalid: () => false,
    query: (input: QueryInput): AgentQuery => {
      const record = {
        prompt: input.prompt,
        continuation: input.continuation,
        aborted: false,
        pushes: [] as string[],
      } as (typeof queries)[0];
      queries.push(record);
      const n = queries.length;
      let release: () => void = () => {};
      const ended = new Promise<void>((resolve) => (release = resolve));
      // Pushes not yet answered, in order; each is answered by its own event when `answersPushes` is set.
      const unanswered: string[] = [];
      let wake: () => void = () => {};
      let isEnded = false;
      void ended.then(() => {
        isEnded = true;
        wake();
      });
      async function* events() {
        yield { type: 'init' as const, continuation: `session-${n}` };
        if (n === 1) {
          await ended;
          if (record.aborted && !opts.resultAfterAbort) return;
        }
        if (n === opts.failsQuery) throw new Error('upstream refused the turn');
        yield { type: 'result' as const, text: `answer ${n}` };
        if (opts.answersPushes) {
          for (;;) {
            if (unanswered.length === 0) await new Promise<void>((resolve) => (wake = resolve));
            if (isEnded) return;
            const id = unanswered.shift()!;
            yield opts.answersPushes === 'settled'
              ? { type: 'settled' as const, unansweredPrompts: [id] }
              : { type: 'result' as const, text: `answer to ${id}`, answeredPrompts: [id] };
          }
        }
        await ended;
      }
      return {
        resolvedModel: 'mock:group-default',
        resolvedEffort: null,
        push: (message: string) => {
          if (opts.failsFirstPush && !failedPush) {
            failedPush = true;
            throw new Error('push rejected');
          }
          record.pushes.push(message);
          const id = `push-${n}-${record.pushes.length}`;
          unanswered.push(id);
          wake();
          return id;
        },
        ...(opts.reportsToolCalls === false ? {} : { foregroundToolsInFlight: () => tools.inFlight }),
        hasBackgroundWork: () => tools.background,
        end: () => release(),
        abort: () => {
          record.aborted = true;
          record.abortedAt = Date.now();
          release();
        },
        events: events(),
      };
    },
  };
  return { provider: p, queries, tools };
}

async function runUntil(
  setup: () => void,
  midTurn: (tools: ReturnType<typeof provider>['tools']) => void,
  done: (queries: ReturnType<typeof provider>['queries']) => boolean,
  settleMs = 0,
  providerOpts: {
    resultAfterAbort?: boolean;
    providerName?: string;
    reportsToolCalls?: boolean;
    answersPushes?: 'result' | 'settled';
    failsFirstPush?: boolean;
    failsQuery?: number;
  } = {},
) {
  const { provider: p, queries, tools } = provider(providerOpts);
  setup();
  const controller = new AbortController();
  const loop = runPollLoop({
    provider: p as never,
    providerName: providerOpts.providerName ?? 'mock',
    cwd: '/tmp',
    signal: controller.signal,
  });
  // A simulated crash rejects the loop mid-test; observe it only at teardown.
  const settled = loop.catch(() => {});
  try {
    const start = Date.now();
    while (queries.length === 0) {
      if (Date.now() - start > 10_000) throw new Error('no query opened');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    midTurn(tools);
    const deadline = Date.now() + 15_000;
    while (!done(queries)) {
      if (Date.now() > deadline) throw new Error('condition never held');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await new Promise((resolve) => setTimeout(resolve, settleMs));
  } finally {
    controller.abort();
    await settled;
  }
  return { queries, tools };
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
  inRoom();
});

afterEach(() => {
  closeSessionDb();
});

function taskLogs(): Array<{ in_reply_to: string | null; content: Record<string, unknown> }> {
  return (
    getOutboundDb()
      .prepare("SELECT in_reply_to, content FROM messages_out WHERE kind = 'task_log' ORDER BY seq")
      .all() as Array<{
      in_reply_to: string | null;
      content: string;
    }>
  ).map((r) => ({ in_reply_to: r.in_reply_to, content: JSON.parse(r.content) as Record<string, unknown> }));
}

const INTERRUPTED = "Interrupted by Dana's message in its thread; not resumed.";

describe("a person's message during a task run in its room", () => {
  it('ends the run with one interrupted outcome and answers the person in the same session, without resuming', async () => {
    const { queries } = await runUntil(
      () => insertRow('d1', 'task', DISPATCH),
      () => insertRow('c1', 'chat', REPLY),
      (q) => q.length === 2 && outbound('chat').length > 0,
      1_000,
    );

    expect(queries).toHaveLength(2);
    expect(queries[0]!.aborted).toBe(true);
    expect(queries[1]!.prompt).toContain(REPLY.text);
    expect(queries[1]!.prompt).toContain('This message interrupted dispatched work');
    expect(queries[1]!.prompt).toContain('Queued follow-ups in this thread');
    expect(queries[1]!.prompt).toContain(DISPATCH.prompt);
    expect(queries.map((q) => q.continuation)).toEqual(['prior-session', 'session-1']);
    expect(taskLogs()).toEqual([
      { in_reply_to: 'd1', content: { text: INTERRUPTED, auto: true, taskMessageIds: ['d1'] } },
    ]);
    expect(ackOf('d1')).toBe('completed');
    expect(getTaskPreemptions()).toMatchObject([{ taskIds: ['d1'], personMessageIds: ['c1'], cut: [] }]);
  }, 30_000);

  it('waits for a running tool call to return, and names background work it cut', async () => {
    let returnedAt = 0;
    const { queries } = await runUntil(
      () => insertRow('d1', 'task', DISPATCH),
      (tools) => {
        tools.inFlight = [{ tool: 'Bash', ageMs: 5_000 }];
        tools.background = true;
        insertRow('c1', 'chat', REPLY);
        setTimeout(() => {
          returnedAt = Date.now();
          tools.inFlight = [];
        }, 1_500);
      },
      (q) => q.length >= 2,
    );

    expect(queries[0]!.abortedAt!).toBeGreaterThanOrEqual(returnedAt);
    expect(getTaskPreemptions()[0]!.waitMs).toBeGreaterThanOrEqual(1_000);
    expect(getTaskPreemptions()[0]!.cut).toEqual(['background shells or sub-agents that were still running']);
  }, 30_000);

  it('stops at the wait cap when a tool call does not return', async () => {
    process.env.NANOCLAW_TASK_PREEMPT_WAIT_MS = '800';
    try {
      const { queries } = await runUntil(
        () => insertRow('d1', 'task', DISPATCH),
        (tools) => {
          tools.inFlight = [{ tool: 'Bash', ageMs: 60_000 }];
          insertRow('c1', 'chat', REPLY);
        },
        (q) => q.length >= 2,
      );

      expect(queries[0]!.aborted).toBe(true);
      expect(getTaskPreemptions()[0]!.waitMs).toBeGreaterThanOrEqual(800);
      expect(getTaskPreemptions()[0]!.waitMs).toBeLessThan(5_000);
      expect(getTaskPreemptions()[0]!.cut).toEqual(['a Bash call that had run 60s']);
    } finally {
      delete process.env.NANOCLAW_TASK_PREEMPT_WAIT_MS;
    }
  }, 30_000);

  it('ignores a result the provider delivers after the abort: every event of the fire, pushed ones included, ends interrupted', async () => {
    await runUntil(
      () => insertRow('d1', 'task', DISPATCH),
      () => {
        insertRow('d2', 'task', { ...DISPATCH, prompt: 'Refresh the second board.' });
        setTimeout(() => insertRow('c1', 'chat', REPLY), 1_500);
      },
      (q) => q.length === 2 && outbound('chat').length > 0,
      500,
      { resultAfterAbort: true },
    );

    expect(taskLogs().map((l) => [l.in_reply_to, l.content.text])).toEqual([
      ['d1', INTERRUPTED],
      ['d2', INTERRUPTED],
    ]);
    expect(ackOf('d1')).toBe('completed');
    expect(ackOf('d2')).toBe('completed');
  }, 30_000);

  it('leaves providers that cannot report their tool calls (agy, OpenCode, Codex) on the old hold', async () => {
    const { queries } = await runUntil(
      () => insertRow('d1', 'task', DISPATCH),
      () => insertRow('c1', 'chat', REPLY),
      () => true,
      2_000,
      { providerName: 'agy', reportsToolCalls: false },
    );

    expect(queries).toHaveLength(1);
    expect(getTaskPreemptions()).toEqual([]);
  }, 30_000);

  it('gives each event of an unanswered fire its own interrupted outcome', async () => {
    await runUntil(
      () => {
        insertRow('d1', 'task', DISPATCH);
        insertRow('d2', 'task', { ...DISPATCH, prompt: 'Refresh the second board.' });
      },
      () => insertRow('c1', 'chat', REPLY),
      (q) => q.length === 2 && outbound('chat').length > 0,
      500,
    );

    expect(taskLogs()).toEqual([
      { in_reply_to: 'd1', content: { text: INTERRUPTED, auto: true, taskMessageIds: ['d1'] } },
      { in_reply_to: 'd2', content: { text: INTERRUPTED, auto: true, taskMessageIds: ['d2'] } },
    ]);
    expect(ackOf('d2')).toBe('completed');
  }, 30_000);

  it("ends the fire's own queued continuation with it", async () => {
    const { queries } = await runUntil(
      () => {
        insertRow('d1', 'task', DISPATCH);
        queueWorkContinuation('Finish the forecast and post it.', 'd1');
      },
      () => insertRow('c1', 'chat', REPLY),
      (q) => q.length === 2 && outbound('chat').length > 0,
      1_500,
    );

    expect(queries).toHaveLength(2);
    expect(getWorkContinuation()).toBeUndefined();
  }, 30_000);

  it('leaves a preempted fire unsettled, for a retry, when stopWork never commits', async () => {
    await runUntil(
      () => insertRow('d1', 'task', DISPATCH),
      () => {
        getOutboundDb().exec(
          "CREATE TRIGGER crash_before_commit BEFORE INSERT ON messages_out WHEN NEW.kind = 'task_log' BEGIN SELECT RAISE(ABORT, 'simulated crash'); END;",
        );
        insertRow('c1', 'chat', REPLY);
      },
      () => true,
      2_500,
      { resultAfterAbort: true },
    );

    expect(ackOf('d1')).not.toBe('completed');
    expect(taskLogs()).toEqual([]);
  }, 30_000);

  it('does not put the interruption note ahead of a slash command; it waits for a plain message', async () => {
    const { queries } = await runUntil(
      () => insertRow('d1', 'task', DISPATCH),
      () => {
        insertRow('c1', 'chat', REPLY);
        insertRow('s1', 'chat', { ...REPLY, text: '/compact' });
      },
      (q) => q.length >= 3,
      500,
    );

    expect(queries[1]!.prompt).toContain('This message interrupted');
    expect(queries[1]!.prompt).not.toContain('/compact');
    expect(queries[2]!.prompt).toContain('/compact');
    expect(queries[2]!.prompt).not.toContain('This message interrupted');
  }, 30_000);

  describe('the interruption note on messages pushed into the active query', () => {
    const FOLLOW = 'And the regional split?';
    const LATER = 'Thanks, that works.';
    const NOTE = 'This message interrupted';
    const AFTER = 'One more thing.';
    const thenNewQuery = (at: number) => {
      setTimeout(() => insertRow('k9', 'chat', { ...REPLY, text: '/clear' }), at);
      setTimeout(() => insertRow('c9', 'chat', { ...REPLY, text: AFTER }), at + 1_500);
    };
    const carrying = (queries: Array<{ prompt: string; pushes: string[] }>, text: string) =>
      queries.flatMap((x) => [x.prompt, ...x.pushes]).filter((t) => t.includes(text));
    // The query that took the note fails and gives it back. A command opens the next one, so the pushes there carry it.
    const carriedPastCommand = (answersPushes?: 'result' | 'settled', failsFirstPush = false) =>
      runUntil(
        () => insertRow('d1', 'task', DISPATCH),
        () => {
          insertRow('c1', 'chat', REPLY);
          insertRow('s1', 'chat', { ...REPLY, text: '/compact' });
          setTimeout(() => insertRow('c2', 'chat', { ...REPLY, text: FOLLOW }), 1_500);
          setTimeout(() => insertRow('c3', 'chat', { ...REPLY, text: LATER }), 3_500);
          thenNewQuery(5_000);
        },
        (q) => carrying(q, AFTER).length > 0,
        500,
        { ...(answersPushes ? { answersPushes } : {}), failsFirstPush, failsQuery: 2 },
      );
    const pushOf = (queries: Array<{ pushes: string[] }>, text: string, query = 2) =>
      queries[query]!.pushes.filter((t) => t.includes(text));

    it('gives it to the first plain push, and once a result answers that push, not to the next', async () => {
      const { queries } = await carriedPastCommand('result');

      expect(queries).toHaveLength(4);
      expect(queries[2]!.prompt).not.toContain(NOTE);
      expect(pushOf(queries, FOLLOW)).toEqual([expect.stringContaining(NOTE)]);
      expect(pushOf(queries, LATER)).toEqual([expect.not.stringContaining(NOTE)]);
      expect(carrying(queries, AFTER)).toEqual([expect.not.stringContaining(NOTE)]);
    }, 30_000);

    it('spends it when the provider settles that push without its own result', async () => {
      const { queries } = await carriedPastCommand('settled');

      expect(pushOf(queries, FOLLOW)).toEqual([expect.stringContaining(NOTE)]);
      expect(pushOf(queries, LATER)).toEqual([expect.not.stringContaining(NOTE)]);
      expect(carrying(queries, AFTER)).toEqual([expect.not.stringContaining(NOTE)]);
    }, 30_000);

    it('gives it to one push at a time while unanswered, and back to the next query when its push never was', async () => {
      const { queries } = await carriedPastCommand();

      expect(pushOf(queries, FOLLOW)).toEqual([expect.stringContaining(NOTE)]);
      expect(pushOf(queries, LATER)).toEqual([expect.not.stringContaining(NOTE)]);
      expect(
        queries
          .slice(3)
          .flatMap((x) => [x.prompt, ...x.pushes])
          .filter((t) => t.includes(NOTE)),
      ).toHaveLength(1);
    }, 30_000);

    it('gives it back for the next message when the push that took it fails before it is registered', async () => {
      const { queries } = await carriedPastCommand('result', true);

      expect(pushOf(queries, FOLLOW)).toEqual([]);
      expect(pushOf(queries, LATER)).toEqual([expect.stringContaining(NOTE)]);
    }, 30_000);

    it('does not repeat it on a push once the opening prompt that carried it was answered', async () => {
      const { queries } = await runUntil(
        () => insertRow('d1', 'task', DISPATCH),
        () => {
          insertRow('c1', 'chat', REPLY);
          setTimeout(() => insertRow('c2', 'chat', { ...REPLY, text: FOLLOW }), 1_500);
          thenNewQuery(3_000);
        },
        (q) => carrying(q, AFTER).length > 0,
        500,
        { answersPushes: 'result' },
      );

      expect(queries[1]!.prompt).toContain(NOTE);
      expect(pushOf(queries, FOLLOW, 1)).toEqual([expect.not.stringContaining(NOTE)]);
      expect(carrying(queries, AFTER)).toEqual([expect.not.stringContaining(NOTE)]);
    }, 30_000);
  });

  it('/kill ends the run and stops, with no re-run', async () => {
    const { queries } = await runUntil(
      () => insertRow('d1', 'task', DISPATCH),
      () => insertRow('k1', 'chat', { ...REPLY, text: '/kill' }),
      () => outbound('chat').length > 0,
      1_000,
    );

    expect(queries).toHaveLength(1);
    expect(outbound('chat').map((r) => JSON.parse(r.content).text)).toEqual(['Stopped by Dana.']);
    expect(taskLogs().map((l) => l.content.text)).toEqual(['Stopped by Dana. Not resumed.']);
    expect(ackOf('d1')).toBe('completed');
  }, 30_000);

  it('clears a wake the interrupted work had scheduled, as /kill does', async () => {
    await runUntil(
      () => insertRow('d1', 'task', DISPATCH),
      () => {
        getInboundDb()
          .prepare(
            `INSERT INTO messages_in (id, seq, kind, timestamp, status, process_after, platform_id, channel_type, thread_id, content, trigger, on_wake)
             VALUES ('schedule-wake-1', 1, 'chat', ?, 'pending', '2099-01-01T00:00:00.000Z', 'chan-1', 'discord', ?, ?, 1, 0)`,
          )
          .run(new Date().toISOString(), THREAD, JSON.stringify({ sender: 'system', text: 'check the forecast' }));
        insertRow('c1', 'chat', REPLY);
      },
      (q) => q.length === 2 && outbound('chat').length > 0,
      500,
    );

    expect(ackOf('schedule-wake-1')).toBe('completed');
  }, 30_000);

  it('ends a pushed fire and the continuation it ran in when a person interrupts a resumed continuation', async () => {
    const { queries } = await runUntil(
      () => {
        insertRow('d0', 'task', DISPATCH);
        getOutboundDb()
          .prepare("INSERT INTO processing_ack (message_id, status, status_changed) VALUES ('d0', 'completed', ?)")
          .run(new Date().toISOString());
        queueWorkContinuation('Finish the forecast and post it.', 'd0');
      },
      () => {
        insertRow('d2', 'task', { ...DISPATCH, prompt: 'Refresh the second board.' });
        setTimeout(() => insertRow('c1', 'chat', REPLY), 1_500);
      },
      (q) => q.length === 2 && outbound('chat').length > 0,
      500,
    );

    expect(queries[0]!.prompt).toContain('Finish the forecast and post it.');
    expect(queries[1]!.prompt).toContain(REPLY.text);
    expect(taskLogs().map((l) => [l.in_reply_to, l.content.text])).toEqual([['d2', INTERRUPTED]]);
    expect(ackOf('d2')).toBe('completed');
    expect(getWorkContinuation()).toBeUndefined();
  }, 30_000);

  it("does not let a bot's message interrupt the work", async () => {
    const { queries } = await runUntil(
      () => insertRow('d1', 'task', DISPATCH),
      () => insertRow('b1', 'chat', { sender: 'Alert Bot', author: { isBot: true }, text: 'deploy finished' }),
      () => true,
      2_000,
    );

    expect(queries).toHaveLength(1);
    expect(getTaskPreemptions()).toEqual([]);
    expect(taskLogs()).toEqual([]);
  }, 30_000);
});

describe('stopWork ending task events', () => {
  it('commits outcomes and completions together, so a failed write leaves every event untouched', () => {
    insertRow('d1', 'task', DISPATCH);
    insertRow('d2', 'task', DISPATCH);
    const outcome = (id: string) => ({
      id: 'log-1',
      kind: 'task_log',
      inReplyTo: id,
      content: JSON.stringify({ text: 'Stopped.', auto: true, taskMessageIds: [id] }),
    });

    expect(() => getAgentMailbox().operations.endTaskEvents([outcome('d1'), outcome('d2')], ['d1', 'd2'])).toThrow();

    expect(taskLogs()).toEqual([]);
    expect(ackOf('d1')).toBeUndefined();
    expect(ackOf('d2')).toBeUndefined();
  });
});
