/**
 * The return from a provider fallback, driven through the real poll loop: the host restarts the session on its
 * primary with a `provider_fallback_return` wake, and only the primary answering that wake may tell the thread the
 * primary is back or end its failure streak.
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { _resetConfig, _setConfigForTest } from './config.js';
import { getAgentMailbox } from './mailbox/index.js';
import { getInboundDb, getOutboundDb } from './mailbox/sqlite/connection.js';
import { closeSessionDb, initTestSessionDb } from './modules/mailbox/testing.js';
import { getPendingMessages, type MessageInRow } from './db/messages-in.js';
import { getUndeliveredMessages } from './db/messages-out.js';
import { getActiveRepositoryMountBarrier, getCarriedScriptWake } from './modules/mailbox/index.js';
import { classifyTrigger } from './modules/mailbox/selection.js';
import type { AgentProvider, AgentQuery, QueryInput } from './providers/types.js';
import { runPollLoop, STALE_SESSION_NOTICE } from './poll-loop.js';
import { applyPreTaskScripts } from './scheduling/task-script.js';
import { getContinuation, setContinuation } from './db/session-state.js';
import { confirmProviderTurn, markProviderTurnUnconfirmed } from './provider-turn-completed.js';
import { resetGuardCorePathsForTest, setGuardCorePathsForTest } from './guard-core-paths.js';

const RETURN_WAKE = {
  text: '[system] This session ran on claude while codex was unavailable.',
  sender: 'system',
  senderId: 'system',
  _system: { kind: 'provider_fallback_return', provider: 'codex', from: 'claude' },
};

beforeEach(() => {
  // Pre-task scripts here are benign; this stub allows them without the bootstrap checkout.
  setGuardCorePathsForTest({ destructive: new URL('./codex-hooks/__test-fixtures__/guard-core-stub.ts', import.meta.url).pathname });
  initTestSessionDb();
  markProviderTurnUnconfirmed();
  _setConfigForTest({ provider: 'codex', providerFallback: { provider: 'claude' } });
  const db = getInboundDb();
  db.run(
    'CREATE TABLE IF NOT EXISTS session_routing (id INTEGER PRIMARY KEY, channel_type TEXT, platform_id TEXT, thread_id TEXT)',
  );
  db.run("INSERT OR REPLACE INTO session_routing VALUES (1, 'slack', 'C1', 'T1')");
  // Shaped as the host's `writeSystemWake` writes it.
  db.prepare(
    `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, thread_id, content, on_wake)
     VALUES ('provider-return-1', 'chat', ?, 'pending', 'ag-1', 'agent', NULL, ?, 1)`,
  ).run(new Date().toISOString(), JSON.stringify(RETURN_WAKE));
});

afterEach(() => {
  resetGuardCorePathsForTest();
  _resetConfig();
  closeSessionDb();
});

class OneTurnProvider implements AgentProvider {
  readonly supportsNativeSlashCommands = false;
  constructor(private readonly failure: Error | null) {}
  registerMemorySessionHook(): void {}
  isSessionInvalid(): boolean {
    return false;
  }
  query(_input: QueryInput): AgentQuery {
    const failure = this.failure;
    const events = {
      async *[Symbol.asyncIterator]() {
        if (failure) throw failure;
        yield { type: 'init', continuation: 'codex-thread-2' } as const;
        yield { type: 'result', text: '' } as const;
      },
    };
    return { resolvedModel: 'gpt-test', resolvedEffort: null, push() {}, end() {}, events, abort() {} } as AgentQuery;
  }
}

/** Like the real providers: the event stream stays open after a `result`, waiting for follow-up pushes. */
class OpenStreamProvider implements AgentProvider {
  readonly supportsNativeSlashCommands = false;
  registerMemorySessionHook(): void {}
  isSessionInvalid(): boolean {
    return false;
  }
  query(_input: QueryInput): AgentQuery {
    let release: () => void = () => {};
    const closed = new Promise<void>((resolve) => (release = resolve));
    const events = {
      async *[Symbol.asyncIterator]() {
        yield { type: 'init', continuation: 'codex-thread-2' } as const;
        yield { type: 'result', text: '' } as const;
        await closed;
      },
    };
    return {
      resolvedModel: 'gpt-test',
      resolvedEffort: null,
      push() {},
      end: () => release(),
      events,
      abort: () => release(),
    } as AgentQuery;
  }
}

/** A saved conversation that cannot be resumed, then a fresh one that answers. */
class StaleThenFreshProvider implements AgentProvider {
  readonly supportsNativeSlashCommands = false;
  readonly queries: Array<{ prompt: string; continuation?: string }> = [];
  registerMemorySessionHook(): void {}
  isSessionInvalid(err: unknown): boolean {
    return String(err).includes('thread/resume timed out');
  }
  query(input: QueryInput): AgentQuery {
    this.queries.push({ prompt: input.prompt, continuation: input.continuation });
    const resuming = input.continuation !== undefined;
    const events = {
      async *[Symbol.asyncIterator]() {
        if (resuming) throw new Error('thread/resume timed out for saved thread stuck-thread');
        yield { type: 'init', continuation: 'fresh-thread' } as const;
        yield { type: 'result', text: '' } as const;
      },
    };
    return { resolvedModel: 'gpt-test', resolvedEffort: null, push() {}, end() {}, events, abort() {} } as AgentQuery;
  }
}

function outRows(): Array<{ kind: string; thread_id: string | null; content: Record<string, unknown> }> {
  return getUndeliveredMessages().map((m) => ({
    kind: m.kind,
    thread_id: m.thread_id,
    content: JSON.parse(m.content) as Record<string, unknown>,
  }));
}

const actions = (): unknown[] => outRows().map((r) => r.content.action);
const chatTexts = (): string[] =>
  outRows()
    .filter((r) => r.kind === 'chat')
    .map((r) => String(r.content.text));

async function runUntil(provider: AgentProvider, done: () => boolean): Promise<void> {
  const controller = new AbortController();
  const loop = runPollLoop({ provider, providerName: 'codex', cwd: '/tmp', signal: controller.signal });
  const deadline = Date.now() + 8_000;
  while (!done() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  // Lets anything the turn writes after the awaited row land before the assertions.
  await new Promise((r) => setTimeout(r, 300));
  controller.abort();
  await Promise.race([loop, new Promise((r) => setTimeout(r, 2_000))]);
  if (!done()) throw new Error(`turn never finished; rows were ${JSON.stringify(outRows())}`);
}

describe('returning from a provider fallback', () => {
  it('tells the thread and ends the streak once the primary answers the return wake', async () => {
    await runUntil(new OneTurnProvider(null), () => actions().includes('provider_turn_completed'));

    expect(chatTexts()).toEqual(['⚙️ codex is available again — this thread has moved back from claude.']);
    expect(outRows().find((r) => r.kind === 'chat')?.thread_id).toBe('T1');
    const report = outRows().find((r) => r.content.action === 'provider_turn_completed')!.content;
    expect(report.provider).toBe('codex');
    expect(Number.isFinite(Date.parse(String(report.completedAt)))).toBe(true);
  });

  it('does not wait for the query stream to close before telling the thread and the host', async () => {
    await runUntil(new OpenStreamProvider(), () => actions().includes('provider_turn_completed'));

    expect(chatTexts()).toEqual(['⚙️ codex is available again — this thread has moved back from claude.']);
  });

  it('says nothing and clears nothing when the primary fails the return wake', async () => {
    await runUntil(new OneTurnProvider(new Error('Timeout waiting for turn/start response (60000ms)')), () =>
      actions().includes('provider_unavailable'),
    );

    expect(actions()).not.toContain('provider_turn_completed');
    expect(chatTexts().filter((t) => t.includes('available again'))).toEqual([]);
  });
});

describe('confirmProviderTurn', () => {
  const wake = [{ content: JSON.stringify(RETURN_WAKE) }] as MessageInRow[];
  const noop = (): void => {};

  it('reports once per container until an outage re-arms it', async () => {
    await confirmProviderTurn([], { providerName: 'codex', onFallback: false }, noop);
    await confirmProviderTurn([], { providerName: 'codex', onFallback: false }, noop);
    expect(actions().filter((a) => a === 'provider_turn_completed')).toHaveLength(1);

    markProviderTurnUnconfirmed();
    await confirmProviderTurn([], { providerName: 'codex', onFallback: false }, noop);
    expect(actions().filter((a) => a === 'provider_turn_completed')).toHaveLength(2);
  });

  it('posts no return line from a container still on the fallback', async () => {
    const handled = await confirmProviderTurn(wake, { providerName: 'claude', onFallback: true }, noop);
    expect(handled).toBe(false);
    expect(chatTexts()).toEqual([]);
    expect(actions()).toEqual(['provider_turn_completed']);
  });

  it('returns true only when the primary actually writes the provider-return note', async () => {
    const handled = await confirmProviderTurn(wake, { providerName: 'codex', onFallback: false }, noop);
    expect(handled).toBe(true);
    expect(chatTexts()).toEqual(['⚙️ codex is available again — this thread has moved back from claude.']);
  });

  it('reports nothing for a group with no declared fallback', async () => {
    _setConfigForTest({ provider: 'codex' });
    const handled = await confirmProviderTurn(wake, { providerName: 'codex', onFallback: false }, noop);
    expect(handled).toBe(false);
    expect(outRows()).toEqual([]);
  });
});

describe('a saved conversation that will not resume', () => {
  it('is answered on a fresh one that is told its memory was reset, with no outage reported', async () => {
    setContinuation('codex', 'stuck-thread');
    const provider = new StaleThenFreshProvider();

    await runUntil(provider, () => actions().includes('provider_turn_completed'));

    expect(provider.queries.map((q) => q.continuation)).toEqual(['stuck-thread', undefined]);
    expect(provider.queries[1].prompt).toContain(STALE_SESSION_NOTICE.trim());
    expect(actions()).not.toContain('provider_unavailable');
    expect(getContinuation('codex')).toBe('fresh-thread');
  });
});

describe('idle provider-return system notice (host-to-runner contract)', () => {
  const IDLE_RETURN_NOTICE = {
    subtype: 'provider_fallback_return',
    text: '[system] This session ran on claude while codex was unavailable. Your container was stopped between turns to move it back to codex.',
    _system: { kind: 'provider_fallback_return', provider: 'codex', from: 'claude' },
  };

  class RecordingProvider implements AgentProvider {
    readonly supportsNativeSlashCommands = false;
    readonly queries: Array<{ prompt: string; continuation?: string }> = [];
    constructor(private readonly replyText = '<message to="here">ok</message>') {}
    registerMemorySessionHook(): void {}
    isSessionInvalid(): boolean {
      return false;
    }
    query(input: QueryInput): AgentQuery {
      this.queries.push({ prompt: input.prompt, continuation: input.continuation });
      const text = this.replyText;
      const events = {
        async *[Symbol.asyncIterator]() {
          yield { type: 'init', continuation: 'codex-primary-1' } as const;
          yield { type: 'result', text } as const;
        },
      };
      return { resolvedModel: 'gpt-test', resolvedEffort: null, push() {}, end() {}, events, abort() {} } as AgentQuery;
    }
  }

  function resetToIdleNotice(opts: { inRoom: boolean }): void {
    const db = getInboundDb();
    db.run('DELETE FROM messages_in');
    if (!opts.inRoom) {
      db.run('DELETE FROM session_routing');
    }
    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content, on_wake)
       VALUES ('provider-return-idle', 2, 'system', ?, 'pending', 0, 'ag-1', 'agent', NULL, ?, 1)`,
    ).run(new Date().toISOString(), JSON.stringify(IDLE_RETURN_NOTICE));
  }

  it('preserves recurring taskRun, fresh-context reset, outcome logging, and hides the notice from a dying fallback container', async () => {
    resetToIdleNotice({ inRoom: false });
    const db = getInboundDb();
    db.prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES ('slack-room', 'Slack Room', 'channel', 'slack', 'C1', NULL)`,
    ).run();
    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content, on_wake)
       VALUES ('task-fire-1', 4, 'task', ?, 'pending', 1, 'C1', 'slack', NULL, ?, 0)`,
    ).run(new Date().toISOString(), JSON.stringify({ prompt: 'run scheduled digest' }));

    // A dying fallback container (isFirstPoll=false) cannot steal the on_wake=1 return notice.
    expect(getPendingMessages(false).map((m) => m.id)).toEqual(['task-fire-1']);

    // Prior conversation must be reset by the fresh-context scheduled fire, not kept alive by the return notice.
    setContinuation('codex', 'old-task-session');
    const provider = new RecordingProvider('<message to="slack-room">should not deliver in task run</message>');
    await runUntil(provider, () => actions().includes('provider_turn_completed'));

    expect(provider.queries).toHaveLength(1);
    expect(provider.queries[0].continuation).toBeUndefined();
    expect(provider.queries[0].prompt).toContain('<system_notice kind="provider_fallback_return">');
    expect(provider.queries[0].prompt).not.toContain('<thread_context');
    // Task-only safety guard still suppresses final-text <message> blocks and records task_log.
    expect(chatTexts().filter((t) => t.includes('should not deliver in task run'))).toEqual([]);
    expect(outRows().some((r) => r.kind === 'task_log')).toBe(true);
    expect(chatTexts()).toEqual(['⚙️ codex is available again — this thread has moved back from claude.']);
    const ack = getOutboundDb()
      .prepare("SELECT status FROM processing_ack WHERE message_id = 'provider-return-idle'")
      .get() as { status: string } | undefined;
    expect(ack?.status).toBe('completed');
  });

  it('delivers the idle return notice to confirmProviderTurn even when maxMessagesPerPrompt is 1', async () => {
    resetToIdleNotice({ inRoom: true });
    _setConfigForTest({ provider: 'codex', providerFallback: { provider: 'claude' }, maxMessagesPerPrompt: 1 });
    const db = getInboundDb();
    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content, on_wake)
       VALUES ('human-1', 4, 'chat', ?, 'pending', 1, 'C1', 'slack', 'T1', ?, 0)`,
    ).run(new Date().toISOString(), JSON.stringify({ sender: 'Operator', text: 'hello after idle stop' }));

    const provider = new RecordingProvider('hello back');
    await runUntil(provider, () => actions().includes('provider_turn_completed'));

    expect(provider.queries).toHaveLength(1);
    expect(provider.queries[0].prompt).toContain('<system_notice kind="provider_fallback_return">');
    expect(provider.queries[0].prompt).toContain('hello after idle stop');
    expect(chatTexts()).toContain('⚙️ codex is available again — this thread has moved back from claude.');
    const ack = getOutboundDb()
      .prepare("SELECT status FROM processing_ack WHERE message_id = 'provider-return-idle'")
      .get() as { status: string } | undefined;
    expect(ack?.status).toBe('completed');
  });

  it('releases the idle return notice instead of completing it when a fallback turn runs, leaving it for the primary', async () => {
    resetToIdleNotice({ inRoom: true });
    const db = getInboundDb();
    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content, on_wake)
       VALUES ('human-on-fallback', 4, 'chat', ?, 'pending', 1, 'C1', 'slack', 'T1', ?, 0)`,
    ).run(new Date().toISOString(), JSON.stringify({ sender: 'Operator', text: 'still on fallback' }));

    const fallbackProvider = new RecordingProvider('fallback reply');
    const controller = new AbortController();
    const loop = runPollLoop({
      provider: fallbackProvider,
      providerName: 'claude',
      providerFallbackActive: true,
      cwd: '/tmp',
      signal: controller.signal,
    });
    const deadline = Date.now() + 8_000;
    while (!actions().includes('provider_turn_completed') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    await new Promise((r) => setTimeout(r, 200));
    controller.abort();
    await Promise.race([loop, new Promise((r) => setTimeout(r, 2_000))]);

    expect(chatTexts().filter((t) => t.includes('available again'))).toEqual([]);
    const ackAfterFallback = getOutboundDb()
      .prepare("SELECT status FROM processing_ack WHERE message_id = 'provider-return-idle'")
      .get() as { status: string } | null;
    expect(ackAfterFallback).toBeNull();

    // Once the primary boots for the next human turn, it sees the uncompleted notice, posts the return line, and completes it.
    markProviderTurnUnconfirmed();
    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content, on_wake)
       VALUES ('human-on-primary', 6, 'chat', ?, 'pending', 1, 'C1', 'slack', 'T1', ?, 0)`,
    ).run(new Date().toISOString(), JSON.stringify({ sender: 'Operator', text: 'back on primary' }));

    const primaryProvider = new RecordingProvider('primary reply');
    await runUntil(primaryProvider, () => chatTexts().some((t) => t.includes('available again')));

    expect(chatTexts()).toContain('⚙️ codex is available again — this thread has moved back from claude.');
    const ackAfterPrimary = getOutboundDb()
      .prepare("SELECT status FROM processing_ack WHERE message_id = 'provider-return-idle'")
      .get() as { status: string } | undefined;
    expect(ackAfterPrimary?.status).toBe('completed');
  });

  it('keeps classifyTrigger truthful for accompanying human and scheduled turns', () => {
    const returnRow: MessageInRow = {
      id: 'provider-return-idle',
      kind: 'system',
      timestamp: new Date().toISOString(),
      status: 'pending',
      trigger: 0,
      on_wake: 1,
      platform_id: 'ag-1',
      channel_type: 'agent',
      thread_id: null,
      content: JSON.stringify(IDLE_RETURN_NOTICE),
    };
    const humanRow: MessageInRow = {
      id: 'human-1',
      kind: 'chat',
      timestamp: new Date().toISOString(),
      status: 'pending',
      trigger: 1,
      on_wake: 0,
      platform_id: 'C1',
      channel_type: 'slack',
      thread_id: 'T1',
      content: JSON.stringify({ sender: 'Operator', text: 'hi' }),
    };
    const taskRow: MessageInRow = {
      id: 'task-1',
      kind: 'task',
      timestamp: new Date().toISOString(),
      status: 'pending',
      trigger: 1,
      on_wake: 0,
      platform_id: 'C1',
      channel_type: 'slack',
      thread_id: null,
      content: JSON.stringify({ prompt: 'digest' }),
    };

    expect(classifyTrigger([returnRow, humanRow])).toBe('human');
    expect(classifyTrigger([returnRow, taskRow])).toBe('scheduled');
  });

  it('keeps provider_fallback_return uncompleted when /kill is the first wake and delivers it on the next substantive primary turn in the same live container', async () => {
    resetToIdleNotice({ inRoom: true });
    const db = getInboundDb();
    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content, on_wake)
       VALUES ('stop-1', 4, 'chat', ?, 'pending', 1, 'C1', 'slack', 'T1', ?, 0)`,
    ).run(new Date().toISOString(), JSON.stringify({ sender: 'Operator', text: '/kill' }));

    const provider = new RecordingProvider('after kill reply');
    const controller = new AbortController();
    const loop = runPollLoop({ provider, providerName: 'codex', cwd: '/tmp', signal: controller.signal });
    const waitFor = async (predicate: () => boolean): Promise<void> => {
      const deadline = Date.now() + 8_000;
      while (!predicate() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      if (!predicate()) throw new Error(`timed out; rows were ${JSON.stringify(outRows())}`);
    };

    // Wait for /kill to be handled first (no provider query yet, return notice still uncompleted).
    await waitFor(() => chatTexts().some((t) => t.includes('Stopped by Operator.')));
    expect(provider.queries).toHaveLength(0);
    const ackAfterKill = getOutboundDb()
      .prepare("SELECT status FROM processing_ack WHERE message_id = 'provider-return-idle'")
      .get() as { status: string } | null;
    expect(ackAfterKill).toBeNull();

    // Next human turn arrives in the SAME live container (isFirstPoll is now false) and must still receive the notice.
    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content, on_wake)
       VALUES ('human-after-kill', 6, 'chat', ?, 'pending', 1, 'C1', 'slack', 'T1', ?, 0)`,
    ).run(new Date().toISOString(), JSON.stringify({ sender: 'Operator', text: 'resume work now' }));

    await waitFor(() => actions().includes('provider_turn_completed'));
    await new Promise((r) => setTimeout(r, 200));
    controller.abort();
    await Promise.race([loop, new Promise((r) => setTimeout(r, 2_000))]);

    expect(provider.queries).toHaveLength(1);
    expect(provider.queries[0].prompt).toContain('<system_notice kind="provider_fallback_return">');
    expect(provider.queries[0].prompt).toContain('resume work now');
    expect(chatTexts()).toContain('⚙️ codex is available again — this thread has moved back from claude.');
    const ackAfterPrimary = getOutboundDb()
      .prepare("SELECT status FROM processing_ack WHERE message_id = 'provider-return-idle'")
      .get() as { status: string } | undefined;
    expect(ackAfterPrimary?.status).toBe('completed');
  });

  it('delivers provider_fallback_return on a subsequent primary container when the container exits after a /kill first wake', async () => {
    resetToIdleNotice({ inRoom: true });
    const db = getInboundDb();
    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content, on_wake)
       VALUES ('stop-only-1', 4, 'chat', ?, 'pending', 1, 'C1', 'slack', 'T1', ?, 0)`,
    ).run(new Date().toISOString(), JSON.stringify({ sender: 'Operator', text: '/kill' }));

    const firstContainerProvider = new RecordingProvider('unused');
    await runUntil(firstContainerProvider, () => chatTexts().some((t) => t.includes('Stopped by Operator.')));
    expect(firstContainerProvider.queries).toHaveLength(0);
    const ackAfterExit = getOutboundDb()
      .prepare("SELECT status FROM processing_ack WHERE message_id = 'provider-return-idle'")
      .get() as { status: string } | null;
    expect(ackAfterExit).toBeNull();

    // New primary container boots for a later human message and picks up the pending on_wake=1 return notice.
    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content, on_wake)
       VALUES ('human-next-container', 6, 'chat', ?, 'pending', 1, 'C1', 'slack', 'T1', ?, 0)`,
    ).run(new Date().toISOString(), JSON.stringify({ sender: 'Operator', text: 'hello on next container' }));

    const secondContainerProvider = new RecordingProvider('answered on next container');
    await runUntil(secondContainerProvider, () => actions().includes('provider_turn_completed'));

    expect(secondContainerProvider.queries).toHaveLength(1);
    expect(secondContainerProvider.queries[0].prompt).toContain('<system_notice kind="provider_fallback_return">');
    expect(secondContainerProvider.queries[0].prompt).toContain('hello on next container');
    expect(chatTexts()).toContain('⚙️ codex is available again — this thread has moved back from claude.');
    const ackAfterSecond = getOutboundDb()
      .prepare("SELECT status FROM processing_ack WHERE message_id = 'provider-return-idle'")
      .get() as { status: string } | undefined;
    expect(ackAfterSecond?.status).toBe('completed');
  });

  it('does not confirm or complete provider_fallback_return on a synthetic resume result (answeredPrompts: []), waiting for the real prompt result', async () => {
    resetToIdleNotice({ inRoom: true });
    const db = getInboundDb();
    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content, on_wake)
       VALUES ('human-synthetic', 4, 'chat', ?, 'pending', 1, 'C1', 'slack', 'T1', ?, 0)`,
    ).run(new Date().toISOString(), JSON.stringify({ sender: 'Operator', text: 'after resume' }));

    let releaseRealTurn: () => void = () => {};
    const waitForRealTurn = new Promise<void>((resolve) => (releaseRealTurn = resolve));
    let syntheticObserved = false;

    const syntheticThenRealProvider: AgentProvider = {
      supportsNativeSlashCommands: true,
      registerMemorySessionHook() {},
      isSessionInvalid: () => false,
      query(_input: QueryInput): AgentQuery {
        const events = {
          async *[Symbol.asyncIterator]() {
            yield { type: 'init', continuation: 'claude-resumed' } as const;
            // Synthetic resume turn arrives before our initial prompt is consumed.
            yield { type: 'result', text: '', isError: false, answeredPrompts: [] } as const;
            syntheticObserved = true;
            await waitForRealTurn;
            yield { type: 'result', text: 'real answer', isError: false, answeredPrompts: ['p-initial'] } as const;
          },
        };
        return {
          resolvedModel: 'claude-test',
          resolvedEffort: null,
          initialPromptId: 'p-initial',
          push() {},
          end() {
            releaseRealTurn();
          },
          events,
          abort() {
            releaseRealTurn();
          },
        } as AgentQuery;
      },
    };

    const controller = new AbortController();
    const loop = runPollLoop({
      provider: syntheticThenRealProvider,
      providerName: 'codex',
      cwd: '/tmp',
      signal: controller.signal,
    });
    const deadline = Date.now() + 8_000;
    while (!syntheticObserved && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 150));

    // After the synthetic answeredPrompts: [] result, the notice must NOT be completed or released, and no return line posted.
    expect(actions()).not.toContain('provider_turn_completed');
    expect(chatTexts().filter((t) => t.includes('available again'))).toEqual([]);
    const ackDuringSynthetic = getOutboundDb()
      .prepare("SELECT status FROM processing_ack WHERE message_id = 'provider-return-idle'")
      .get() as { status: string } | null;
    expect(ackDuringSynthetic?.status).toBe('processing');

    // Now let the real prompt result answer 'p-initial'.
    releaseRealTurn();
    while (!actions().includes('provider_turn_completed') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    await new Promise((r) => setTimeout(r, 200));
    controller.abort();
    await Promise.race([loop, new Promise((r) => setTimeout(r, 2_000))]);

    expect(chatTexts()).toContain('⚙️ codex is available again — this thread has moved back from claude.');
    const ackAfterReal = getOutboundDb()
      .prepare("SELECT status FROM processing_ack WHERE message_id = 'provider-return-idle'")
      .get() as { status: string } | undefined;
    expect(ackAfterReal?.status).toBe('completed');
  });

  it('confirms and completes provider_fallback_return on idle settlement when the prompt echo was missing (answeredPrompts: [] then settled)', async () => {
    resetToIdleNotice({ inRoom: true });
    const db = getInboundDb();
    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content, on_wake)
       VALUES ('human-settled', 4, 'chat', ?, 'pending', 1, 'C1', 'slack', 'T1', ?, 0)`,
    ).run(new Date().toISOString(), JSON.stringify({ sender: 'Operator', text: 'echo dropped' }));

    let releaseSettle: () => void = () => {};
    const waitForSettle = new Promise<void>((resolve) => (releaseSettle = resolve));
    let unmatchedObserved = false;

    const settledProvider: AgentProvider = {
      supportsNativeSlashCommands: true,
      registerMemorySessionHook() {},
      isSessionInvalid: () => false,
      query(_input: QueryInput): AgentQuery {
        const events = {
          async *[Symbol.asyncIterator]() {
            yield { type: 'init', continuation: 'claude-resumed' } as const;
            yield { type: 'result', text: 'answered without echo', isError: false, answeredPrompts: [] } as const;
            unmatchedObserved = true;
            await waitForSettle;
            yield { type: 'settled', unansweredPrompts: ['p-initial'] } as const;
          },
        };
        return {
          resolvedModel: 'claude-test',
          resolvedEffort: null,
          initialPromptId: 'p-initial',
          push() {},
          end() {
            releaseSettle();
          },
          events,
          abort() {
            releaseSettle();
          },
        } as AgentQuery;
      },
    };

    const controller = new AbortController();
    const loop = runPollLoop({
      provider: settledProvider,
      providerName: 'codex',
      cwd: '/tmp',
      signal: controller.signal,
    });
    const deadline = Date.now() + 8_000;
    while (!unmatchedObserved && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 150));

    expect(actions()).not.toContain('provider_turn_completed');
    const ackBeforeSettle = getOutboundDb()
      .prepare("SELECT status FROM processing_ack WHERE message_id = 'provider-return-idle'")
      .get() as { status: string } | null;
    expect(ackBeforeSettle?.status).toBe('processing');

    releaseSettle();
    while (!actions().includes('provider_turn_completed') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    await new Promise((r) => setTimeout(r, 200));
    controller.abort();
    await Promise.race([loop, new Promise((r) => setTimeout(r, 2_000))]);

    expect(chatTexts()).toContain('⚙️ codex is available again — this thread has moved back from claude.');
    const ackAfterSettle = getOutboundDb()
      .prepare("SELECT status FROM processing_ack WHERE message_id = 'provider-return-idle'")
      .get() as { status: string } | undefined;
    expect(ackAfterSettle?.status).toBe('completed');
  });

  it('delivers an on_wake=1 provider_fallback_return notice on poll #2+ of a replacement primary container even if it only becomes due after poll #1', async () => {
    resetToIdleNotice({ inRoom: true });
    const db = getInboundDb();
    // Keep the notice deterministically not-yet-due during poll #1 (SQLite datetime() truncates sub-seconds).
    db.prepare("UPDATE messages_in SET process_after = '2099-01-01T00:00:00.000Z' WHERE id = 'provider-return-idle'").run();
    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content, on_wake)
       VALUES ('human-poll-1', 4, 'chat', ?, 'pending', 1, 'C1', 'slack', 'T1', ?, 0)`,
    ).run(new Date().toISOString(), JSON.stringify({ sender: 'Operator', text: 'independent wake on poll 1' }));

    // A fallback container (includeOnWakeProviderReturn: false) still cannot see the on_wake=1 notice on poll #2+.
    expect(
      getPendingMessages(false, { includeOnWakeProviderReturn: false }).map((m) => m.id),
    ).not.toContain('provider-return-idle');

    const provider = new RecordingProvider('ok');
    const controller = new AbortController();
    const loop = runPollLoop({ provider, providerName: 'codex', cwd: '/tmp', signal: controller.signal });
    const waitFor = async (predicate: () => boolean): Promise<void> => {
      const deadline = Date.now() + 8_000;
      while (!predicate() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      if (!predicate()) throw new Error(`timed out; rows were ${JSON.stringify(outRows())}`);
    };

    try {
      // Poll #1 answers the independent message before the notice becomes due.
      await waitFor(() => provider.queries.length >= 1);
      expect(provider.queries[0].prompt).not.toContain('provider_fallback_return');

      // Now make the notice due and send a second human turn (poll #2+, isFirstPoll=false).
      db.prepare("UPDATE messages_in SET process_after = NULL WHERE id = 'provider-return-idle'").run();
      expect(
        getPendingMessages(false, { includeOnWakeProviderReturn: true }).map((m) => m.id),
      ).toContain('provider-return-idle');
      expect(
        getPendingMessages(false, { includeOnWakeProviderReturn: false }).map((m) => m.id),
      ).not.toContain('provider-return-idle');

      markProviderTurnUnconfirmed();
      db.prepare(
        `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content, on_wake)
         VALUES ('human-poll-2', 6, 'chat', ?, 'pending', 1, 'C1', 'slack', 'T1', ?, 0)`,
      ).run(new Date().toISOString(), JSON.stringify({ sender: 'Operator', text: 'second turn after backoff' }));

      await waitFor(() => chatTexts().some((t) => t.includes('available again')));
      await new Promise((r) => setTimeout(r, 200));
    } finally {
      controller.abort();
      await Promise.race([loop, new Promise((r) => setTimeout(r, 2_000))]);
    }

    expect(provider.queries).toHaveLength(2);
    expect(provider.queries[1].prompt).toContain('<system_notice kind="provider_fallback_return">');
    expect(provider.queries[1].prompt).toContain('second turn after backoff');
    const ack = getOutboundDb()
      .prepare("SELECT status FROM processing_ack WHERE message_id = 'provider-return-idle'")
      .get() as { status: string } | undefined;
    expect(ack?.status).toBe('completed');
  });

  it('closes an open idle primary stream cleanly when provider_fallback_return becomes due so the outer loop delivers and confirms it with the follow-up', async () => {
    resetToIdleNotice({ inRoom: true });
    const db = getInboundDb();
    db.prepare("UPDATE messages_in SET process_after = '2099-01-01T00:00:00.000Z' WHERE id = 'provider-return-idle'").run();
    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content, on_wake)
       VALUES ('human-open-1', 4, 'chat', ?, 'pending', 1, 'C1', 'slack', 'T1', ?, 0)`,
    ).run(new Date().toISOString(), JSON.stringify({ sender: 'Operator', text: 'opens persistent stream' }));

    const prompts: string[] = [];
    const pushedOnFirstStream: string[] = [];
    let firstStreamEnded = false;
    let firstStreamAborted = false;
    let firstResultEmitted = false;

    const persistentProvider: AgentProvider = {
      query(input: QueryInput): AgentQuery {
        const idx = prompts.length;
        prompts.push(input.prompt);
        let releaseStream!: () => void;
        const stayOpen = new Promise<void>((resolve) => {
          releaseStream = resolve;
        });
        const events = {
          async *[Symbol.asyncIterator]() {
            yield { type: 'init', continuation: `open-sess-${idx}` } as const;
            yield {
              type: 'result',
              text: `<internal>reply-${idx}</internal>`,
              isError: false,
              answeredPrompts: [`p-${idx}`],
            } as const;
            if (idx === 0) {
              firstResultEmitted = true;
              await stayOpen;
            }
          },
        };
        return {
          resolvedModel: 'codex-test',
          resolvedEffort: null,
          initialPromptId: `p-${idx}`,
          push(prompt: string) {
            if (idx === 0) pushedOnFirstStream.push(prompt);
          },
          end() {
            if (idx === 0) firstStreamEnded = true;
            releaseStream();
          },
          events,
          abort() {
            if (idx === 0) firstStreamAborted = true;
            releaseStream();
          },
        } as AgentQuery;
      },
    };

    const controller = new AbortController();
    const loop = runPollLoop({
      provider: persistentProvider,
      providerName: 'codex',
      cwd: '/tmp',
      signal: controller.signal,
    });
    const waitFor = async (predicate: () => boolean): Promise<void> => {
      const deadline = Date.now() + 8_000;
      while (!predicate() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      if (!predicate()) throw new Error(`timed out; prompts=${prompts.length}, rows=${JSON.stringify(outRows())}`);
    };

    try {
      // Query #1 answers human-open-1 and stays open (idle) while provider-return-idle is not yet due.
      await waitFor(() => firstResultEmitted);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).not.toContain('provider_fallback_return');
      expect(firstStreamEnded).toBe(false);

      // Make provider-return-idle due and insert a follow-up while query #1 is STILL OPEN.
      db.prepare("UPDATE messages_in SET process_after = NULL WHERE id = 'provider-return-idle'").run();
      db.prepare(
        `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content, on_wake)
         VALUES ('human-open-2', 6, 'chat', ?, 'pending', 1, 'C1', 'slack', 'T1', ?, 0)`,
      ).run(new Date().toISOString(), JSON.stringify({ sender: 'Operator', text: 'follow-up while stream is open' }));

      await waitFor(() => chatTexts().some((t) => t.includes('available again')));
      await new Promise((r) => setTimeout(r, 200));
    } finally {
      controller.abort();
      await Promise.race([loop, new Promise((r) => setTimeout(r, 2_000))]);
    }

    // Stream #1 ended cleanly (never aborted, never pushed the follow-up without the notice).
    expect(firstStreamEnded).toBe(true);
    expect(firstStreamAborted).toBe(false);
    expect(pushedOnFirstStream).toEqual([]);

    // Outer loop reopened query #2 with both the notice and the follow-up, then confirmed and completed both.
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('<system_notice kind="provider_fallback_return">');
    expect(prompts[1]).toContain('follow-up while stream is open');
    const noticeAck = getOutboundDb()
      .prepare("SELECT status FROM processing_ack WHERE message_id = 'provider-return-idle'")
      .get() as { status: string } | undefined;
    const followUpAck = getOutboundDb()
      .prepare("SELECT status FROM processing_ack WHERE message_id = 'human-open-2'")
      .get() as { status: string } | undefined;
    expect(noticeAck?.status).toBe('completed');
    expect(followUpAck?.status).toBe('completed');
  });

  it('rechecks provider_fallback_return after an awaited live settings change so a notice becoming due mid-await still hands off to the outer loop', async () => {
    resetToIdleNotice({ inRoom: true });
    const db = getInboundDb();
    db.prepare("UPDATE messages_in SET process_after = '2099-01-01T00:00:00.000Z' WHERE id = 'provider-return-idle'").run();
    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content, on_wake)
       VALUES ('human-await-1', 4, 'chat', ?, 'pending', 1, 'C1', 'slack', 'T1', ?, 0)`,
    ).run(new Date().toISOString(), JSON.stringify({ sender: 'Operator', text: 'opens stream before await' }));

    const prompts: string[] = [];
    const pushedOnFirstStream: string[] = [];
    let applySettingsCalls = 0;
    let firstStreamEnded = false;
    let firstStreamAborted = false;
    let firstResultEmitted = false;

    const liveSettingsProvider: AgentProvider = {
      query(input: QueryInput): AgentQuery {
        const idx = prompts.length;
        prompts.push(input.prompt);
        let releaseStream!: () => void;
        const stayOpen = new Promise<void>((resolve) => {
          releaseStream = resolve;
        });
        const events = {
          async *[Symbol.asyncIterator]() {
            yield { type: 'init', continuation: `await-sess-${idx}` } as const;
            yield {
              type: 'result',
              text: `<internal>reply-${idx}</internal>`,
              isError: false,
              answeredPrompts: [`p-${idx}`],
            } as const;
            if (idx === 0) {
              firstResultEmitted = true;
              await stayOpen;
            }
          },
        };
        return {
          resolvedModel: 'codex-test',
          resolvedEffort: null,
          initialPromptId: `p-${idx}`,
          async applySettings() {
            applySettingsCalls += 1;
            // Notice becomes due AFTER the top-of-tick check already passed, while live settings are awaited.
            db.prepare("UPDATE messages_in SET process_after = NULL WHERE id = 'provider-return-idle'").run();
          },
          push(prompt: string) {
            if (idx === 0) pushedOnFirstStream.push(prompt);
          },
          end() {
            if (idx === 0) firstStreamEnded = true;
            releaseStream();
          },
          events,
          abort() {
            if (idx === 0) firstStreamAborted = true;
            releaseStream();
          },
        } as AgentQuery;
      },
    };

    const controller = new AbortController();
    const loop = runPollLoop({
      provider: liveSettingsProvider,
      providerName: 'codex',
      cwd: '/tmp',
      signal: controller.signal,
    });
    const waitFor = async (predicate: () => boolean): Promise<void> => {
      const deadline = Date.now() + 8_000;
      while (!predicate() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      if (!predicate()) throw new Error(`timed out; prompts=${prompts.length}, rows=${JSON.stringify(outRows())}`);
    };

    try {
      await waitFor(() => firstResultEmitted);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).not.toContain('provider_fallback_return');

      // Insert a follow-up carrying a live settings change while provider-return-idle is STILL not yet due.
      db.prepare(
        `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content, on_wake)
         VALUES ('human-await-2', 6, 'chat', ?, 'pending', 1, 'C1', 'slack', 'T1', ?, 0)`,
      ).run(
        new Date().toISOString(),
        JSON.stringify({
          sender: 'Operator',
          text: 'follow-up during applySettings',
          flagIntent: { stickyEffort: 'high' },
          flagAck: 'effort: high',
        }),
      );

      await waitFor(() => chatTexts().some((t) => t.includes('available again')));
      await new Promise((r) => setTimeout(r, 200));
    } finally {
      controller.abort();
      await Promise.race([loop, new Promise((r) => setTimeout(r, 2_000))]);
    }

    expect(applySettingsCalls).toBe(1);
    expect(firstStreamEnded).toBe(true);
    expect(firstStreamAborted).toBe(false);
    expect(pushedOnFirstStream).toEqual([]);

    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('<system_notice kind="provider_fallback_return">');
    expect(prompts[1]).toContain('follow-up during applySettings');
    const noticeAck = getOutboundDb()
      .prepare("SELECT status FROM processing_ack WHERE message_id = 'provider-return-idle'")
      .get() as { status: string } | undefined;
    const followUpAck = getOutboundDb()
      .prepare("SELECT status FROM processing_ack WHERE message_id = 'human-await-2'")
      .get() as { status: string } | undefined;
    expect(noticeAck?.status).toBe('completed');
    expect(followUpAck?.status).toBe('completed');
  });

  it('carries woken pre-task script output when provider_fallback_return arrives mid-script so a cursor-advancing script runs once and both deliver together', async () => {
    resetToIdleNotice({ inRoom: true });
    const db = getInboundDb();
    db.prepare("UPDATE messages_in SET process_after = '2099-01-01T00:00:00.000Z' WHERE id = 'provider-return-idle'").run();
    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content, on_wake)
       VALUES ('task-open-1', 4, 'task', ?, 'pending', 1, 'C1', 'slack', 'T1', ?, 0)`,
    ).run(
      new Date().toISOString(),
      JSON.stringify({ taskId: 'watcher-1', prompt: 'open task stream', continuous: true }),
    );

    const scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-return-script-'));
    const runsFile = path.join(scriptDir, 'runs');
    const cursorFile = path.join(scriptDir, 'cursor');
    const startedFile = path.join(scriptDir, 'started');
    const releaseFile = path.join(scriptDir, 'release');
    // Stateful cursor-advancing script: wakes once (creating cursor), returns wakeAgent=false if ever rerun.
    const cursorScript = [
      `echo 1 >> ${JSON.stringify(runsFile)}`,
      `if [ -f ${JSON.stringify(cursorFile)} ]; then`,
      `  echo '{"wakeAgent": false}'`,
      `  exit 0`,
      `fi`,
      `touch ${JSON.stringify(startedFile)}`,
      `for _ in $(seq 1 200); do [ -f ${JSON.stringify(releaseFile)} ] && break; sleep 0.02; done`,
      `touch ${JSON.stringify(cursorFile)}`,
      `echo '{"wakeAgent": true, "data": {"cursorBatch": 42}}'`,
    ].join('\n');

    const prompts: string[] = [];
    const pushedOnFirstStream: string[] = [];
    let firstStreamEnded = false;
    let firstStreamAborted = false;
    let firstResultEmitted = false;

    const persistentTaskProvider: AgentProvider = {
      query(input: QueryInput): AgentQuery {
        const idx = prompts.length;
        prompts.push(input.prompt);
        let releaseStream!: () => void;
        const stayOpen = new Promise<void>((resolve) => {
          releaseStream = resolve;
        });
        const events = {
          async *[Symbol.asyncIterator]() {
            yield { type: 'init', continuation: `task-sess-${idx}` } as const;
            yield {
              type: 'result',
              text: `<internal>task-done-${idx}</internal>`,
              isError: false,
              answeredPrompts: [`p-${idx}`],
            } as const;
            if (idx === 0) {
              firstResultEmitted = true;
              await stayOpen;
            }
          },
        };
        return {
          resolvedModel: 'codex-test',
          resolvedEffort: null,
          initialPromptId: `p-${idx}`,
          push(prompt: string) {
            if (idx === 0) pushedOnFirstStream.push(prompt);
          },
          end() {
            if (idx === 0) firstStreamEnded = true;
            releaseStream();
          },
          events,
          abort() {
            if (idx === 0) firstStreamAborted = true;
            releaseStream();
          },
        } as AgentQuery;
      },
    };

    const controller = new AbortController();
    const loop = runPollLoop({
      provider: persistentTaskProvider,
      providerName: 'codex',
      cwd: '/tmp',
      signal: controller.signal,
    });
    const waitFor = async (predicate: () => boolean): Promise<void> => {
      const deadline = Date.now() + 8_000;
      while (!predicate() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      if (!predicate()) throw new Error(`timed out; prompts=${prompts.length}, rows=${JSON.stringify(outRows())}`);
    };

    let scriptRuns = 0;
    try {
      await waitFor(() => firstResultEmitted);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).not.toContain('provider_fallback_return');

      // Insert a continuous scripted follow-up task while provider-return-idle is STILL not yet due.
      db.prepare(
        `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content, on_wake)
         VALUES ('task-script-2', 6, 'task', ?, 'pending', 1, 'C1', 'slack', 'T1', ?, 0)`,
      ).run(
        new Date().toISOString(),
        JSON.stringify({
          taskId: 'watcher-1',
          prompt: 'process cursor batch',
          continuous: true,
          script: cursorScript,
        }),
      );

      // Wait until the pre-task script is actively running inside the follow-up poll, then make the notice due.
      await waitFor(() => fs.existsSync(startedFile));
      db.prepare("UPDATE messages_in SET process_after = NULL WHERE id = 'provider-return-idle'").run();
      fs.writeFileSync(releaseFile, 'go');

      await waitFor(() => chatTexts().some((t) => t.includes('available again')));
      await new Promise((r) => setTimeout(r, 200));
    } finally {
      controller.abort();
      await Promise.race([loop, new Promise((r) => setTimeout(r, 2_000))]);
      scriptRuns = fs.existsSync(runsFile) ? fs.readFileSync(runsFile, 'utf8').trim().split('\n').filter(Boolean).length : 0;
      fs.rmSync(scriptDir, { recursive: true, force: true });
      fs.rmSync('/tmp/task-script-task-script-2.sh', { force: true });
    }

    expect(scriptRuns).toBe(1);
    expect(firstStreamEnded).toBe(true);
    expect(firstStreamAborted).toBe(false);
    expect(pushedOnFirstStream).toEqual([]);

    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('<system_notice kind="provider_fallback_return">');
    expect(prompts[1]).toContain('process cursor batch');
    expect(prompts[1]).toContain('"cursorBatch": 42');
    const noticeAck = getOutboundDb()
      .prepare("SELECT status FROM processing_ack WHERE message_id = 'provider-return-idle'")
      .get() as { status: string } | undefined;
    const taskAck = getOutboundDb()
      .prepare("SELECT status FROM processing_ack WHERE message_id = 'task-script-2'")
      .get() as { status: string } | undefined;
    expect(noticeAck?.status).toBe('completed');
    expect(taskAck?.status).toBe('completed');
  });

  it('carries woken pre-task script output across busy settings deferral before a due provider_fallback_return notice drains the stream', async () => {
    resetToIdleNotice({ inRoom: true });
    const db = getInboundDb();
    db.prepare("UPDATE messages_in SET process_after = '2099-01-01T00:00:00.000Z' WHERE id = 'provider-return-idle'").run();
    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content, on_wake)
       VALUES ('task-busy-1', 4, 'task', ?, 'pending', 1, 'C1', 'slack', 'T1', ?, 0)`,
    ).run(
      new Date().toISOString(),
      JSON.stringify({ taskId: 'watcher-busy', prompt: 'long running task turn', continuous: true }),
    );

    const scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-return-busy-script-'));
    const runsFile = path.join(scriptDir, 'runs');
    const cursorFile = path.join(scriptDir, 'cursor');
    // Stateful cursor-advancing script: wakes once (creating cursor), returns wakeAgent=false if ever rerun.
    const cursorScript = [
      `echo 1 >> ${JSON.stringify(runsFile)}`,
      `if [ -f ${JSON.stringify(cursorFile)} ]; then`,
      `  echo '{"wakeAgent": false}'`,
      `  exit 0`,
      `fi`,
      `touch ${JSON.stringify(cursorFile)}`,
      `echo '{"wakeAgent": true, "data": {"cursorBatch": 99}}'`,
    ].join('\n');

    const prompts: string[] = [];
    const pushedOnFirstStream: string[] = [];
    let firstStreamEnded = false;
    let firstStreamAborted = false;
    let firstStreamStarted = false;
    let releaseTurn1Result!: () => void;
    const holdTurn1Busy = new Promise<void>((resolve) => {
      releaseTurn1Result = resolve;
    });

    const busyImmutableProvider: AgentProvider = {
      query(input: QueryInput): AgentQuery {
        const idx = prompts.length;
        prompts.push(input.prompt);
        let releaseStream!: () => void;
        const stayOpen = new Promise<void>((resolve) => {
          releaseStream = resolve;
        });
        const events = {
          async *[Symbol.asyncIterator]() {
            yield { type: 'init', continuation: `busy-sess-${idx}` } as const;
            if (idx === 0) {
              firstStreamStarted = true;
              // Hold turn 1 busy (turnIdle === false) so the scripted follow-up hits the busy settings deferral.
              await holdTurn1Busy;
            }
            yield {
              type: 'result',
              text: `<internal>busy-done-${idx}</internal>`,
              isError: false,
              answeredPrompts: [`p-${idx}`],
            } as const;
            if (idx === 0) {
              await stayOpen;
            }
          },
        };
        return {
          resolvedModel: 'codex-test',
          resolvedEffort: null,
          requiresRestartForRuntimeContext: true,
          initialPromptId: `p-${idx}`,
          async applySettings() {},
          push(prompt: string) {
            if (idx === 0) pushedOnFirstStream.push(prompt);
          },
          end() {
            if (idx === 0) firstStreamEnded = true;
            releaseStream();
          },
          events,
          abort() {
            if (idx === 0) firstStreamAborted = true;
            releaseTurn1Result();
            releaseStream();
          },
        } as AgentQuery;
      },
    };

    const controller = new AbortController();
    const loop = runPollLoop({
      provider: busyImmutableProvider,
      providerName: 'codex',
      cwd: '/tmp',
      signal: controller.signal,
    });
    const waitFor = async (predicate: () => boolean): Promise<void> => {
      const deadline = Date.now() + 8_000;
      while (!predicate() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      if (!predicate()) throw new Error(`timed out; prompts=${prompts.length}, rows=${JSON.stringify(outRows())}`);
    };

    let scriptRuns = 0;
    let carriedDuringBusy: { output: unknown } | undefined;
    try {
      await waitFor(() => firstStreamStarted);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).not.toContain('provider_fallback_return');

      // Insert a continuous scripted follow-up with a changed effort pin while turn 1 is BUSY and notice is NOT due.
      db.prepare(
        `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content, on_wake)
         VALUES ('task-busy-2', 6, 'task', ?, 'pending', 1, 'C1', 'slack', 'T1', ?, 0)`,
      ).run(
        new Date().toISOString(),
        JSON.stringify({
          taskId: 'watcher-busy',
          prompt: 'process busy cursor batch',
          continuous: true,
          flagIntent: { turnEffort: 'high' },
          script: cursorScript,
        }),
      );

      // Busy deferral must carry the woken script output into outbound session_state while turn 1 is still running.
      await waitFor(() => getCarriedScriptWake('task-busy-2') !== undefined);
      carriedDuringBusy = getCarriedScriptWake('task-busy-2');
      expect(firstStreamEnded).toBe(false);

      // Now provider_fallback_return becomes due and turn 1 finishes; stream #1 drains and outer loop delivers both.
      db.prepare("UPDATE messages_in SET process_after = NULL WHERE id = 'provider-return-idle'").run();
      releaseTurn1Result();

      await waitFor(() => chatTexts().some((t) => t.includes('available again')));
      await new Promise((r) => setTimeout(r, 200));
    } finally {
      releaseTurn1Result();
      controller.abort();
      await Promise.race([loop, new Promise((r) => setTimeout(r, 2_000))]);
      scriptRuns = fs.existsSync(runsFile)
        ? fs.readFileSync(runsFile, 'utf8').trim().split('\n').filter(Boolean).length
        : 0;
      fs.rmSync(scriptDir, { recursive: true, force: true });
      fs.rmSync('/tmp/task-script-task-busy-2.sh', { force: true });
    }

    expect(carriedDuringBusy).toEqual({ output: { cursorBatch: 99 } });
    expect(scriptRuns).toBe(1);
    expect(firstStreamEnded).toBe(true);
    expect(firstStreamAborted).toBe(false);
    expect(pushedOnFirstStream).toEqual([]);

    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('<system_notice kind="provider_fallback_return">');
    expect(prompts[1]).toContain('process busy cursor batch');
    expect(prompts[1]).toContain('"cursorBatch": 99');
    const noticeAck = getOutboundDb()
      .prepare("SELECT status FROM processing_ack WHERE message_id = 'provider-return-idle'")
      .get() as { status: string } | undefined;
    const taskAck = getOutboundDb()
      .prepare("SELECT status FROM processing_ack WHERE message_id = 'task-busy-2'")
      .get() as { status: string } | undefined;
    expect(noticeAck?.status).toBe('completed');
    expect(taskAck?.status).toBe('completed');
  });

  it('awaits an in-flight follow-up pre-task script during stream teardown before returning to the outer loop', async () => {
    resetToIdleNotice({ inRoom: true });
    const db = getInboundDb();
    db.prepare("UPDATE messages_in SET process_after = '2099-01-01T00:00:00.000Z' WHERE id = 'provider-return-idle'").run();
    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content, on_wake)
       VALUES ('task-teardown-1', 4, 'task', ?, 'pending', 1, 'C1', 'slack', 'T1', ?, 0)`,
    ).run(
      new Date().toISOString(),
      JSON.stringify({ taskId: 'watcher-teardown', prompt: 'open stream before teardown', continuous: true }),
    );

    const scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-return-teardown-script-'));
    const runsFile = path.join(scriptDir, 'runs');
    const cursorFile = path.join(scriptDir, 'cursor');
    const startedFile = path.join(scriptDir, 'started');
    const releaseFile = path.join(scriptDir, 'release');
    // Stateful cursor-advancing script: blocks until releaseFile, advances cursor once, returns wakeAgent=false on rerun.
    const cursorScript = [
      `echo 1 >> ${JSON.stringify(runsFile)}`,
      `if [ -f ${JSON.stringify(cursorFile)} ]; then`,
      `  echo '{"wakeAgent": false}'`,
      `  exit 0`,
      `fi`,
      `touch ${JSON.stringify(startedFile)}`,
      `for _ in $(seq 1 200); do [ -f ${JSON.stringify(releaseFile)} ] && break; sleep 0.02; done`,
      `touch ${JSON.stringify(cursorFile)}`,
      `echo '{"wakeAgent": true, "data": {"cursorBatch": 77}}'`,
    ].join('\n');

    const prompts: string[] = [];
    const pushedOnFirstStream: string[] = [];
    let firstResultEmitted = false;
    let closeFirstStream!: () => void;
    const holdFirstStreamOpen = new Promise<void>((resolve) => {
      closeFirstStream = resolve;
    });

    const teardownProvider: AgentProvider = {
      query(input: QueryInput): AgentQuery {
        const idx = prompts.length;
        prompts.push(input.prompt);
        const events = {
          async *[Symbol.asyncIterator]() {
            yield { type: 'init', continuation: `teardown-sess-${idx}` } as const;
            yield {
              type: 'result',
              text: `<internal>teardown-done-${idx}</internal>`,
              isError: false,
              answeredPrompts: [`p-${idx}`],
            } as const;
            if (idx === 0) {
              firstResultEmitted = true;
              await holdFirstStreamOpen;
            }
          },
        };
        return {
          resolvedModel: 'codex-test',
          resolvedEffort: null,
          initialPromptId: `p-${idx}`,
          push(prompt: string) {
            if (idx === 0) pushedOnFirstStream.push(prompt);
          },
          end() {
            if (idx === 0) closeFirstStream();
          },
          events,
          abort() {
            if (idx === 0) closeFirstStream();
          },
        } as AgentQuery;
      },
    };

    const controller = new AbortController();
    const loop = runPollLoop({
      provider: teardownProvider,
      providerName: 'codex',
      cwd: '/tmp',
      signal: controller.signal,
    });
    const waitFor = async (predicate: () => boolean): Promise<void> => {
      const deadline = Date.now() + 8_000;
      while (!predicate() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      if (!predicate()) throw new Error(`timed out; prompts=${prompts.length}, rows=${JSON.stringify(outRows())}`);
    };

    const countRuns = (): number =>
      fs.existsSync(runsFile) ? fs.readFileSync(runsFile, 'utf8').trim().split('\n').filter(Boolean).length : 0;

    let scriptRuns = 0;
    try {
      await waitFor(() => firstResultEmitted);
      expect(prompts).toHaveLength(1);

      db.prepare(
        `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content, on_wake)
         VALUES ('task-teardown-2', 6, 'task', ?, 'pending', 1, 'C1', 'slack', 'T1', ?, 0)`,
      ).run(
        new Date().toISOString(),
        JSON.stringify({
          taskId: 'watcher-teardown',
          prompt: 'process teardown cursor batch',
          continuous: true,
          script: cursorScript,
        }),
      );

      // Wait until the follow-up pre-task script is blocked in-flight, then make the notice due and close stream #1.
      await waitFor(() => fs.existsSync(startedFile));
      db.prepare("UPDATE messages_in SET process_after = NULL WHERE id = 'provider-return-idle'").run();
      closeFirstStream();

      // processQuery must await the in-flight follow-up poll so the outer loop cannot start a second script run early.
      await new Promise((r) => setTimeout(r, 200));
      expect(prompts).toHaveLength(1);
      expect(countRuns()).toBe(1);

      // Let the in-flight script finish and carry its output; outer loop then opens query #2 with both rows.
      fs.writeFileSync(releaseFile, 'go');
      await waitFor(() => chatTexts().some((t) => t.includes('available again')));
      await new Promise((r) => setTimeout(r, 200));
    } finally {
      fs.writeFileSync(releaseFile, 'go');
      closeFirstStream();
      controller.abort();
      await Promise.race([loop, new Promise((r) => setTimeout(r, 2_000))]);
      scriptRuns = countRuns();
      fs.rmSync(scriptDir, { recursive: true, force: true });
      fs.rmSync('/tmp/task-script-task-teardown-2.sh', { force: true });
    }

    expect(scriptRuns).toBe(1);
    expect(pushedOnFirstStream).toEqual([]);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('<system_notice kind="provider_fallback_return">');
    expect(prompts[1]).toContain('process teardown cursor batch');
    expect(prompts[1]).toContain('"cursorBatch": 77');
    const noticeAck = getOutboundDb()
      .prepare("SELECT status FROM processing_ack WHERE message_id = 'provider-return-idle'")
      .get() as { status: string } | undefined;
    const taskAck = getOutboundDb()
      .prepare("SELECT status FROM processing_ack WHERE message_id = 'task-teardown-2'")
      .get() as { status: string } | undefined;
    expect(noticeAck?.status).toBe('completed');
    expect(taskAck?.status).toBe('completed');
  });

  it('persists a woken pre-task script output before a throwing late pendingForFollowUp recheck so the script never reruns', async () => {
    resetToIdleNotice({ inRoom: true });
    const db = getInboundDb();
    db.prepare("UPDATE messages_in SET process_after = '2099-01-01T00:00:00.000Z' WHERE id = 'provider-return-idle'").run();
    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content, on_wake)
       VALUES ('task-throw-1', 4, 'task', ?, 'pending', 1, 'C1', 'slack', 'T1', ?, 0)`,
    ).run(
      new Date().toISOString(),
      JSON.stringify({ taskId: 'watcher-throw', prompt: 'open stream before throw', continuous: true }),
    );

    const scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-return-throw-script-'));
    const runsFile = path.join(scriptDir, 'runs');
    const cursorFile = path.join(scriptDir, 'cursor');
    const startedFile = path.join(scriptDir, 'started');
    const releaseFile = path.join(scriptDir, 'release');
    const cursorScript = [
      `echo 1 >> ${JSON.stringify(runsFile)}`,
      `if [ -f ${JSON.stringify(cursorFile)} ]; then`,
      `  echo '{"wakeAgent": false}'`,
      `  exit 0`,
      `fi`,
      `touch ${JSON.stringify(startedFile)}`,
      `for _ in $(seq 1 200); do [ -f ${JSON.stringify(releaseFile)} ] && break; sleep 0.02; done`,
      `touch ${JSON.stringify(cursorFile)}`,
      `echo '{"wakeAgent": true, "data": {"cursorBatch": 88}}'`,
    ].join('\n');

    const prompts: string[] = [];
    const pushedOnFirstStream: string[] = [];
    let firstResultEmitted = false;
    let firstStreamEnded = false;

    const persistentProvider: AgentProvider = {
      query(input: QueryInput): AgentQuery {
        const idx = prompts.length;
        prompts.push(input.prompt);
        let releaseStream!: () => void;
        const stayOpen = new Promise<void>((resolve) => {
          releaseStream = resolve;
        });
        const events = {
          async *[Symbol.asyncIterator]() {
            yield { type: 'init', continuation: `throw-sess-${idx}` } as const;
            yield {
              type: 'result',
              text: `<internal>throw-done-${idx}</internal>`,
              isError: false,
              answeredPrompts: [`p-${idx}`],
            } as const;
            if (idx === 0) {
              firstResultEmitted = true;
              await stayOpen;
            }
          },
        };
        return {
          resolvedModel: 'codex-test',
          resolvedEffort: null,
          initialPromptId: `p-${idx}`,
          push(prompt: string) {
            if (idx === 0) pushedOnFirstStream.push(prompt);
          },
          end() {
            if (idx === 0) firstStreamEnded = true;
            releaseStream();
          },
          events,
          abort() {
            releaseStream();
          },
        } as AgentQuery;
      },
    };

    const ops = getAgentMailbox().operations;
    const realGetPending = ops.getPendingMessages.bind(ops);
    let throwNextPendingRead = false;
    let threwAtLateRecheck = false;
    const pendingSpy = spyOn(ops, 'getPendingMessages').mockImplementation((limit, isFirstPoll, options) => {
      if (throwNextPendingRead) {
        throwNextPendingRead = false;
        threwAtLateRecheck = true;
        throw new Error('simulated transient SQLITE_BUSY during late pendingForFollowUp');
      }
      return realGetPending(limit, isFirstPoll, options);
    });

    const controller = new AbortController();
    const loop = runPollLoop({
      provider: persistentProvider,
      providerName: 'codex',
      cwd: '/tmp',
      signal: controller.signal,
    });
    const waitFor = async (predicate: () => boolean): Promise<void> => {
      const deadline = Date.now() + 8_000;
      while (!predicate() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      if (!predicate()) throw new Error(`timed out; prompts=${prompts.length}, rows=${JSON.stringify(outRows())}`);
    };

    let scriptRuns = 0;
    try {
      await waitFor(() => firstResultEmitted);
      expect(prompts).toHaveLength(1);

      db.prepare(
        `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content, on_wake)
         VALUES ('task-throw-2', 6, 'task', ?, 'pending', 1, 'C1', 'slack', 'T1', ?, 0)`,
      ).run(
        new Date().toISOString(),
        JSON.stringify({
          taskId: 'watcher-throw',
          prompt: 'process throw cursor batch',
          continuous: true,
          script: cursorScript,
        }),
      );

      // Wait until the script is actively running, then arm a single throw for the late pendingForFollowUp recheck.
      await waitFor(() => fs.existsSync(startedFile));
      db.prepare("UPDATE messages_in SET process_after = NULL WHERE id = 'provider-return-idle'").run();
      throwNextPendingRead = true;
      fs.writeFileSync(releaseFile, 'go');

      await waitFor(() => chatTexts().some((t) => t.includes('available again')));
      await new Promise((r) => setTimeout(r, 200));
    } finally {
      pendingSpy.mockRestore();
      fs.writeFileSync(releaseFile, 'go');
      controller.abort();
      await Promise.race([loop, new Promise((r) => setTimeout(r, 2_000))]);
      scriptRuns = fs.existsSync(runsFile)
        ? fs.readFileSync(runsFile, 'utf8').trim().split('\n').filter(Boolean).length
        : 0;
      fs.rmSync(scriptDir, { recursive: true, force: true });
      fs.rmSync('/tmp/task-script-task-throw-2.sh', { force: true });
    }

    expect(threwAtLateRecheck).toBe(true);
    expect(scriptRuns).toBe(1);
    expect(firstStreamEnded).toBe(true);
    expect(pushedOnFirstStream).toEqual([]);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('<system_notice kind="provider_fallback_return">');
    expect(prompts[1]).toContain('process throw cursor batch');
    expect(prompts[1]).toContain('"cursorBatch": 88');
    const noticeAck = getOutboundDb()
      .prepare("SELECT status FROM processing_ack WHERE message_id = 'provider-return-idle'")
      .get() as { status: string } | undefined;
    const taskAck = getOutboundDb()
      .prepare("SELECT status FROM processing_ack WHERE message_id = 'task-throw-2'")
      .get() as { status: string } | undefined;
    expect(noticeAck?.status).toBe('completed');
    expect(taskAck?.status).toBe('completed');
  });

  it('stops starting later follow-up scripts when a repository mount barrier activates mid-batch and reuses the first persisted output once cleared', async () => {
    resetToIdleNotice({ inRoom: true });
    const db = getInboundDb();
    db.prepare("UPDATE messages_in SET process_after = '2099-01-01T00:00:00.000Z' WHERE id = 'provider-return-idle'").run();
    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content, on_wake)
       VALUES ('task-fence-0', 4, 'task', ?, 'pending', 1, 'C1', 'slack', 'T1', ?, 0)`,
    ).run(
      new Date().toISOString(),
      JSON.stringify({ taskId: 'watcher-fence', prompt: 'open stream before fence', continuous: true }),
    );

    const scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-return-fence-script-'));
    const runs1File = path.join(scriptDir, 'runs1');
    const runs2File = path.join(scriptDir, 'runs2');
    const cursor1File = path.join(scriptDir, 'cursor1');
    const started1File = path.join(scriptDir, 'started1');
    const release1File = path.join(scriptDir, 'release1');
    const script1 = [
      `echo 1 >> ${JSON.stringify(runs1File)}`,
      `if [ -f ${JSON.stringify(cursor1File)} ]; then`,
      `  echo '{"wakeAgent": false}'`,
      `  exit 0`,
      `fi`,
      `touch ${JSON.stringify(started1File)}`,
      `for _ in $(seq 1 200); do [ -f ${JSON.stringify(release1File)} ] && break; sleep 0.02; done`,
      `touch ${JSON.stringify(cursor1File)}`,
      `echo '{"wakeAgent": true, "data": {"batch": 1}}'`,
    ].join('\n');
    const script2 = [
      `echo 1 >> ${JSON.stringify(runs2File)}`,
      `echo '{"wakeAgent": true, "data": {"batch": 2}}'`,
    ].join('\n');

    const prompts: string[] = [];
    const pushedOnFirstStream: string[] = [];
    let firstResultEmitted = false;
    let firstStreamEnded = false;

    const persistentProvider: AgentProvider = {
      query(input: QueryInput): AgentQuery {
        const idx = prompts.length;
        prompts.push(input.prompt);
        let releaseStream!: () => void;
        const stayOpen = new Promise<void>((resolve) => {
          releaseStream = resolve;
        });
        const events = {
          async *[Symbol.asyncIterator]() {
            yield { type: 'init', continuation: `fence-sess-${idx}` } as const;
            yield {
              type: 'result',
              text: `<internal>fence-done-${idx}</internal>`,
              isError: false,
              answeredPrompts: [`p-${idx}`],
            } as const;
            if (idx === 0) {
              firstResultEmitted = true;
              await stayOpen;
            }
          },
        };
        return {
          resolvedModel: 'codex-test',
          resolvedEffort: null,
          initialPromptId: `p-${idx}`,
          push(prompt: string) {
            if (idx === 0) pushedOnFirstStream.push(prompt);
          },
          end() {
            if (idx === 0) firstStreamEnded = true;
            releaseStream();
          },
          events,
          abort() {
            releaseStream();
          },
        } as AgentQuery;
      },
    };

    const controller = new AbortController();
    const loop = runPollLoop({
      provider: persistentProvider,
      providerName: 'codex',
      cwd: '/tmp',
      signal: controller.signal,
    });
    const waitFor = async (predicate: () => boolean): Promise<void> => {
      const deadline = Date.now() + 8_000;
      while (!predicate() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      if (!predicate()) throw new Error(`timed out; prompts=${prompts.length}, rows=${JSON.stringify(outRows())}`);
    };
    const countRuns = (file: string): number =>
      fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).length : 0;

    let runs1AfterFence = 0;
    let runs2AfterFence = 0;
    let finalRuns1 = 0;
    let finalRuns2 = 0;
    try {
      await waitFor(() => firstResultEmitted);
      expect(prompts).toHaveLength(1);

      // Enqueue two scripted follow-up tasks in the same batch while no barrier is active.
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content, on_wake)
         VALUES ('task-fence-1', 6, 'task', ?, 'pending', 1, 'C1', 'slack', 'T1', ?, 0)`,
      ).run(
        now,
        JSON.stringify({ taskId: 'watcher-fence-1', prompt: 'first fenced task', continuous: true, script: script1 }),
      );
      db.prepare(
        `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content, on_wake)
         VALUES ('task-fence-2', 8, 'task', ?, 'pending', 1, 'C1', 'slack', 'T1', ?, 0)`,
      ).run(
        now,
        JSON.stringify({ taskId: 'watcher-fence-2', prompt: 'second fenced task', continuous: true, script: script2 }),
      );

      // While script 1 is actively running, activate the repository mount barrier and let script 1 finish.
      await waitFor(() => fs.existsSync(started1File));
      db.prepare(
        "INSERT INTO repo_ingress_fence (id, epoch, generation, state) VALUES (1, 'repository-publish:req-fence', 'gen-fence', 'active')",
      ).run();
      fs.writeFileSync(release1File, 'go');

      // Script 1 persists its output and the post-script barrier ends stream #1 without starting script 2.
      await waitFor(() => firstStreamEnded && getCarriedScriptWake('task-fence-1') !== undefined);
      await new Promise((r) => setTimeout(r, 200));
      runs1AfterFence = countRuns(runs1File);
      runs2AfterFence = countRuns(runs2File);
      expect(prompts).toHaveLength(1);
      expect(getCarriedScriptWake('task-fence-1')).toEqual({ output: { batch: 1 } });

      // Clear the repository barrier and make provider-return-idle due; outer loop reuses script 1's output and runs script 2 once.
      db.prepare("UPDATE messages_in SET process_after = NULL WHERE id = 'provider-return-idle'").run();
      db.prepare('DELETE FROM repo_ingress_fence WHERE id = 1').run();

      await waitFor(() => chatTexts().some((t) => t.includes('available again')));
      await new Promise((r) => setTimeout(r, 200));
    } finally {
      fs.writeFileSync(release1File, 'go');
      controller.abort();
      await Promise.race([loop, new Promise((r) => setTimeout(r, 2_000))]);
      finalRuns1 = countRuns(runs1File);
      finalRuns2 = countRuns(runs2File);
      fs.rmSync(scriptDir, { recursive: true, force: true });
      fs.rmSync('/tmp/task-script-task-fence-1.sh', { force: true });
      fs.rmSync('/tmp/task-script-task-fence-2.sh', { force: true });
    }

    expect(runs1AfterFence).toBe(1);
    expect(runs2AfterFence).toBe(0);
    expect(finalRuns1).toBe(1);
    expect(finalRuns2).toBe(1);
    expect(pushedOnFirstStream).toEqual([]);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('<system_notice kind="provider_fallback_return">');
    expect(prompts[1]).toContain('first fenced task');
    expect(prompts[1]).toContain('"batch": 1');
    expect(prompts[1]).toContain('second fenced task');
    expect(prompts[1]).toContain('"batch": 2');
    for (const id of ['provider-return-idle', 'task-fence-1', 'task-fence-2']) {
      const ack = getOutboundDb()
        .prepare('SELECT status FROM processing_ack WHERE message_id = ?')
        .get(id) as { status: string } | undefined;
      expect(ack?.status).toBe('completed');
    }
  });

  it('persists wakeAgent=true output before writeGateRow fails, retries gate publication from carry without rerunning, and delivers with the return notice', async () => {
    resetToIdleNotice({ inRoom: true });
    const db = getInboundDb();
    const scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-return-gate-retry-'));
    const runsFile = path.join(scriptDir, 'runs');
    const cursorFile = path.join(scriptDir, 'cursor');
    const cursorScript = [
      `echo 1 >> ${JSON.stringify(runsFile)}`,
      `if [ -f ${JSON.stringify(cursorFile)} ]; then`,
      `  echo '{"wakeAgent": false}'`,
      `  exit 0`,
      `fi`,
      `touch ${JSON.stringify(cursorFile)}`,
      `echo '{"wakeAgent": true, "data": {"cursorBatch": 55}, "observation": {"kind": "new", "count": 1}}'`,
    ].join('\n');

    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content, on_wake)
       VALUES ('task-gate-retry', 4, 'task', ?, 'pending', 1, 'C1', 'slack', 'T1', ?, 0)`,
    ).run(
      new Date().toISOString(),
      JSON.stringify({
        taskId: 'watcher-gate-retry',
        prompt: 'process gate-retry cursor batch',
        continuous: true,
        script: cursorScript,
      }),
    );

    const countRuns = (): number =>
      fs.existsSync(runsFile) ? fs.readFileSync(runsFile, 'utf8').trim().split('\n').filter(Boolean).length : 0;

    const provider = new RecordingProvider('ok');
    const controller = new AbortController();
    let scriptRunsAfterFail = 0;
    let finalScriptRuns = 0;
    try {
      const pending = getPendingMessages(true, { includeOnWakeProviderReturn: true });
      // Force writeGateRow to fail while outbound session_state stays writable.
      getOutboundDb().exec('ALTER TABLE messages_out RENAME TO messages_out_unreachable');
      let failedAttempt!: Awaited<ReturnType<typeof applyPreTaskScripts>>;
      try {
        failedAttempt = await applyPreTaskScripts(pending);
      } finally {
        getOutboundDb().exec('ALTER TABLE messages_out_unreachable RENAME TO messages_out');
      }

      scriptRunsAfterFail = countRuns();
      expect(failedAttempt.keep.filter((m) => m.id === 'task-gate-retry')).toEqual([]);
      expect(failedAttempt.skipped).toEqual([]);
      expect(getCarriedScriptWake('task-gate-retry')).toEqual({
        output: { cursorBatch: 55 },
        gatePending: true,
        hasObservation: true,
        observation: { kind: 'new', count: 1 },
      });

      // Next poll retries writeGateRow from the saved carry without rerunning the cursor-advancing script.
      const loop = runPollLoop({ provider, providerName: 'codex', cwd: '/tmp', signal: controller.signal });
      const waitFor = async (predicate: () => boolean): Promise<void> => {
        const deadline = Date.now() + 8_000;
        while (!predicate() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
        if (!predicate()) throw new Error(`timed out; rows=${JSON.stringify(outRows())}`);
      };
      try {
        await waitFor(() => chatTexts().some((t) => t.includes('available again')));
        await new Promise((r) => setTimeout(r, 200));
      } finally {
        controller.abort();
        await Promise.race([loop, new Promise((r) => setTimeout(r, 2_000))]);
      }
      finalScriptRuns = countRuns();
    } finally {
      fs.rmSync(scriptDir, { recursive: true, force: true });
      fs.rmSync('/tmp/task-script-task-gate-retry.sh', { force: true });
    }

    expect(scriptRunsAfterFail).toBe(1);
    expect(finalScriptRuns).toBe(1);
    expect(getCarriedScriptWake('task-gate-retry')).toBeUndefined();
    expect(provider.queries).toHaveLength(1);
    expect(provider.queries[0].prompt).toContain('<system_notice kind="provider_fallback_return">');
    expect(provider.queries[0].prompt).toContain('process gate-retry cursor batch');
    expect(provider.queries[0].prompt).toContain('"cursorBatch": 55');

    const gateRows = (
      getOutboundDb()
        .prepare("SELECT content FROM messages_out WHERE kind = 'task_log'")
        .all() as Array<{ content: string }>
    )
      .map((r) => JSON.parse(r.content) as { gate?: Record<string, unknown> })
      .filter((c) => c.gate?.occurrenceId === 'task-gate-retry');
    expect(gateRows).toEqual([
      {
        gate: {
          occurrenceId: 'task-gate-retry',
          wakeAgent: true,
          observation: { kind: 'new', count: 1 },
        },
      },
    ]);
    for (const id of ['provider-return-idle', 'task-gate-retry']) {
      const ack = getOutboundDb()
        .prepare('SELECT status FROM processing_ack WHERE message_id = ?')
        .get(id) as { status: string } | undefined;
      expect(ack?.status).toBe('completed');
    }
  });

  it('rechecks shouldStop after classifyScript so teardown or a fence arriving during classification stops script 2 while keeping script 1 persisted', async () => {
    resetToIdleNotice({ inRoom: true });
    const db = getInboundDb();
    const scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-return-cls-stop-'));
    const runs1File = path.join(scriptDir, 'runs1');
    const runs2File = path.join(scriptDir, 'runs2');
    const cursor1File = path.join(scriptDir, 'cursor1');
    const script1 = [
      `echo 1 >> ${JSON.stringify(runs1File)}`,
      `if [ -f ${JSON.stringify(cursor1File)} ]; then`,
      `  echo '{"wakeAgent": false}'`,
      `  exit 0`,
      `fi`,
      `touch ${JSON.stringify(cursor1File)}`,
      `echo '{"wakeAgent": true, "data": {"batch": 1}}'`,
    ].join('\n');
    const script2 = [
      `echo 1 >> ${JSON.stringify(runs2File)}`,
      `echo '{"wakeAgent": true, "data": {"batch": 2}}'`,
    ].join('\n');

    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content, on_wake)
       VALUES ('task-cls-1', 4, 'task', ?, 'pending', 1, 'C1', 'slack', 'T1', ?, 0)`,
    ).run(now, JSON.stringify({ taskId: 'cls-1', prompt: 'first classified task', continuous: true, script: script1 }));
    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content, on_wake)
       VALUES ('task-cls-2', 6, 'task', ?, 'pending', 1, 'C1', 'slack', 'T1', ?, 0)`,
    ).run(now, JSON.stringify({ taskId: 'cls-2', prompt: 'second classified task', continuous: true, script: script2 }));

    const countRuns = (file: string): number =>
      fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).length : 0;

    const events: string[] = [];
    let runs1AfterStop = 0;
    let runs2AfterStop = 0;
    let finalRuns1 = 0;
    let finalRuns2 = 0;
    let secondRun!: Awaited<ReturnType<typeof applyPreTaskScripts>>;
    try {
      // Activate a real repository mount barrier while script 2's classifyScript call is pending so the
      // pre-classify check sees false and ONLY the post-classify check observes true and stops script 2.
      const firstRun = await applyPreTaskScripts(getPendingMessages(false), {
        shouldStop: () => {
          const stopped = getActiveRepositoryMountBarrier() !== null;
          events.push(`stop:${stopped}`);
          return stopped;
        },
        classify: async (script) => {
          const which = script === script1 ? 1 : 2;
          events.push(`classify:${which}`);
          if (which === 2) {
            expect(getActiveRepositoryMountBarrier()).toBeNull();
            await new Promise((r) => setTimeout(r, 10));
            db.prepare(
              "INSERT INTO repo_ingress_fence (id, epoch, generation, state) VALUES (1, 'repository-publish:req-cls', 'gen-cls', 'active')",
            ).run();
          }
          return { safe: true };
        },
      });
      runs1AfterStop = countRuns(runs1File);
      runs2AfterStop = countRuns(runs2File);
      expect(firstRun.keep.map((m) => m.id)).toEqual(['task-cls-1']);
      expect(getCarriedScriptWake('task-cls-1')).toEqual({ output: { batch: 1 } });

      // Clear the barrier; the subsequent run reuses script 1's persisted output and executes script 2 once.
      db.prepare('DELETE FROM repo_ingress_fence WHERE id = 1').run();
      secondRun = await applyPreTaskScripts(getPendingMessages(false));
      finalRuns1 = countRuns(runs1File);
      finalRuns2 = countRuns(runs2File);
    } finally {
      fs.rmSync(scriptDir, { recursive: true, force: true });
      fs.rmSync('/tmp/task-script-task-cls-1.sh', { force: true });
      fs.rmSync('/tmp/task-script-task-cls-2.sh', { force: true });
    }

    expect(events).toEqual(['stop:false', 'classify:1', 'stop:false', 'stop:false', 'classify:2', 'stop:true']);
    expect(runs1AfterStop).toBe(1);
    expect(runs2AfterStop).toBe(0);
    expect(finalRuns1).toBe(1);
    expect(finalRuns2).toBe(1);
    expect(secondRun.keep.map((m) => m.id)).toEqual(['task-cls-1', 'task-cls-2']);
    expect(JSON.parse(secondRun.keep[0]!.content).scriptOutput).toEqual({ batch: 1 });
    expect(JSON.parse(secondRun.keep[1]!.content).scriptOutput).toEqual({ batch: 2 });
  });

  it('records markScriptSkipped before the post-script repository barrier check so a throwing barrier read never reruns a wakeAgent=false script', async () => {
    resetToIdleNotice({ inRoom: true });
    const db = getInboundDb();
    db.prepare("UPDATE messages_in SET process_after = '2099-01-01T00:00:00.000Z' WHERE id = 'provider-return-idle'").run();
    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content, on_wake)
       VALUES ('task-skip-0', 4, 'task', ?, 'pending', 1, 'C1', 'slack', 'T1', ?, 0)`,
    ).run(
      new Date().toISOString(),
      JSON.stringify({ taskId: 'watcher-skip', prompt: 'open stream before gated skip', continuous: true }),
    );

    const scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-return-skip-throw-'));
    const runsFile = path.join(scriptDir, 'runs');
    const cursorFile = path.join(scriptDir, 'cursor');
    const startedFile = path.join(scriptDir, 'started');
    const releaseFile = path.join(scriptDir, 'release');
    const gatedScript = [
      `echo 1 >> ${JSON.stringify(runsFile)}`,
      `touch ${JSON.stringify(startedFile)}`,
      `for _ in $(seq 1 200); do [ -f ${JSON.stringify(releaseFile)} ] && break; sleep 0.02; done`,
      `touch ${JSON.stringify(cursorFile)}`,
      `echo '{"wakeAgent": false}'`,
    ].join('\n');

    const prompts: string[] = [];
    let firstResultEmitted = false;
    let releaseFirstStream: (() => void) | null = null;
    const persistentProvider: AgentProvider = {
      name: 'codex',
      query(input: QueryInput): AgentQuery {
        const idx = prompts.length;
        prompts.push(input.prompt);
        let releaseStream = (): void => {};
        const endGate = new Promise<void>((resolve) => {
          releaseStream = resolve;
          if (idx === 0) releaseFirstStream = resolve;
        });
        const events = (async function* () {
          yield { type: 'init' as const, continuation: `skip-sess-${idx}` };
          yield {
            type: 'result' as const,
            text: `<internal>skip-done-${idx}</internal>`,
            isError: false,
            answeredPrompts: [`p-skip-${idx}`],
          };
          if (idx === 0) {
            firstResultEmitted = true;
            await endGate;
          }
        })();
        return {
          initialPromptId: `p-skip-${idx}`,
          push() {
            return `pushed-${idx}`;
          },
          end() {
            releaseStream();
          },
          events,
          abort() {
            releaseStream();
          },
        } as AgentQuery;
      },
    };

    let threwAtPostScriptBarrier = false;
    const realConsoleError = console.error;
    const errorSpy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      if (args.map(String).join(' ').includes('Follow-up poll error:') && args.map(String).join(' ').includes('epoch')) {
        threwAtPostScriptBarrier = true;
      }
      realConsoleError(...args);
    });

    const controller = new AbortController();
    const loop = runPollLoop({
      provider: persistentProvider,
      providerName: 'codex',
      cwd: '/tmp',
      signal: controller.signal,
    });
    const waitFor = async (predicate: () => boolean): Promise<void> => {
      const deadline = Date.now() + 8_000;
      while (!predicate() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      if (!predicate()) throw new Error(`timed out; prompts=${prompts.length}, rows=${JSON.stringify(outRows())}`);
    };

    let fenceBroken = false;
    const restoreFence = (): void => {
      if (!fenceBroken) return;
      db.exec('DROP TABLE IF EXISTS repo_ingress_fence; ALTER TABLE repo_ingress_fence_bak RENAME TO repo_ingress_fence;');
      fenceBroken = false;
    };

    let ackBeforeRestore: string | undefined;
    let scriptRuns = 0;
    try {
      await waitFor(() => firstResultEmitted);
      expect(prompts).toHaveLength(1);

      db.prepare(
        `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content, on_wake)
         VALUES ('task-skip-throw', 6, 'task', ?, 'pending', 1, 'C1', 'slack', 'T1', ?, 0)`,
      ).run(
        new Date().toISOString(),
        JSON.stringify({
          taskId: 'watcher-skip-throw',
          prompt: 'gated follow-up task',
          continuous: true,
          script: gatedScript,
        }),
      );

      // While the wakeAgent=false script is running, break repo_ingress_fence so the post-script
      // getActiveRepositoryMountBarrier() read throws after applyPreTaskScripts returns.
      await waitFor(() => fs.existsSync(startedFile));
      db.exec(
        'ALTER TABLE repo_ingress_fence RENAME TO repo_ingress_fence_bak; CREATE TABLE repo_ingress_fence (id INTEGER PRIMARY KEY);',
      );
      fenceBroken = true;
      fs.writeFileSync(releaseFile, 'go');

      await waitFor(() => threwAtPostScriptBarrier);
      const ackRow = getOutboundDb()
        .prepare("SELECT status FROM processing_ack WHERE message_id = 'task-skip-throw'")
        .get() as { status: string } | undefined;
      ackBeforeRestore = ackRow?.status;

      // Restore the barrier table and let subsequent follow-up polls run: the skipped task must not rerun.
      restoreFence();
      await new Promise((r) => setTimeout(r, 600));
    } finally {
      restoreFence();
      errorSpy.mockRestore();
      fs.writeFileSync(releaseFile, 'go');
      releaseFirstStream?.();
      controller.abort();
      await Promise.race([loop, new Promise((r) => setTimeout(r, 2_000))]);
      scriptRuns = fs.existsSync(runsFile)
        ? fs.readFileSync(runsFile, 'utf8').trim().split('\n').filter(Boolean).length
        : 0;
      fs.rmSync(scriptDir, { recursive: true, force: true });
      fs.rmSync('/tmp/task-script-task-skip-throw.sh', { force: true });
    }

    expect(threwAtPostScriptBarrier).toBe(true);
    expect(ackBeforeRestore).toBe('completed');
    expect(scriptRuns).toBe(1);
    expect(prompts).toHaveLength(1);
    const taskAck = getOutboundDb()
      .prepare("SELECT status FROM processing_ack WHERE message_id = 'task-skip-throw'")
      .get() as { status: string } | undefined;
    expect(taskAck?.status).toBe('completed');
  });
});
