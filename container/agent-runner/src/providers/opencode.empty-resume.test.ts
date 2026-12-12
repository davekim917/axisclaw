import { describe, it, expect, beforeEach, afterEach, jest } from 'bun:test';

import { pathToFileURL } from 'node:url';

import {
  EMPTY_RESUME_ERROR,
  isEmptyOpenCodeResume,
  OpenCodeProvider,
  type OpenCodeRuntimeDeps,
  type OpenCodeRuntimeHandle,
} from './opencode.js';
import type { ProviderEvent } from './types.js';
import { memoryContextForSessionStart } from '../memory/session-hook.js';
import { closeSessionDb, initTestSessionDb } from '../modules/mailbox/testing.js';

// The empty-turn fallback reads session state through the outbound session DB
// (shouldPostInfraWarning), so every turn that ends without text needs one.
beforeEach(() => {
  initTestSessionDb();
});

afterEach(() => {
  closeSessionDb();
});

type Ev = { delayMs?: number; type: string; properties: Record<string, unknown> };

/**
 * Drives `query()` without spawning `opencode serve`: a scripted SSE stream, a
 * session factory that hands out ids in order, and a record of the prompts each
 * session received.
 */
function makeRuntime(script: Ev[][], sessionIds: string[]) {
  const prompts: Array<{ sessionId: string; parts: unknown[]; bodyKeys: string[]; model?: unknown }> = [];
  const turns: Array<{ model?: string; effort?: string; systemInstructions?: string }> = [];
  const created: string[] = [];
  const permissionReplies: unknown[] = [];
  let turnIndex = 0;
  let nextSession = 0;

  async function* stream(): AsyncGenerator<Ev, void, void> {
    while (turnIndex < script.length) {
      const events = script[turnIndex]!;
      turnIndex += 1;
      for (const { delayMs, ...ev } of events) {
        if (delayMs) jest.advanceTimersByTime(delayMs);
        yield ev;
      }
    }
    // Nothing left to replay; park so the generator never reports `done` (which
    // the provider treats as a stream failure).
    await new Promise(() => {});
  }

  const runtime: OpenCodeRuntimeHandle = {
    client: {
      session: {
        async create() {
          const id = sessionIds[nextSession] ?? `overflow-${nextSession}`;
          nextSession += 1;
          created.push(id);
          return { data: { id } };
        },
        async promptAsync(params) {
          prompts.push({
            sessionId: params.path.id,
            parts: params.body.parts,
            bodyKeys: Object.keys(params.body),
            model: params.body.model,
          });
          return {};
        },
      },
      async postSessionIdPermissionsPermissionId(params) {
        permissionReplies.push(params);
        return {};
      },
    },
    stream: stream() as OpenCodeRuntimeHandle['stream'],
    questionClient: {
      question: {
        async reply() {
          return { data: true };
        },
        async list() {
          return { data: [] };
        },
      },
    },
  };

  const deps: OpenCodeRuntimeDeps = {
    getRuntime: async (_options, _cwd, turn) => {
      turns.push(turn);
      return runtime;
    },
  };
  return { deps, prompts, turns, created, permissionReplies };
}

function idle(sessionID: string): Ev {
  return { type: 'session.idle', properties: { sessionID } };
}

function assistantEnvelope(sessionID: string, id: string): Ev {
  // OpenCode opens the assistant record when the turn starts, so this alone is
  // the quiet-idle signature — an envelope with nothing under it.
  return { type: 'message.updated', properties: { info: { id, role: 'assistant', sessionID } } };
}

function textPart(sessionID: string, messageID: string, id: string, text: string): Ev {
  return { type: 'message.part.updated', properties: { part: { id, type: 'text', messageID, sessionID, text } } };
}

function toolPart(sessionID: string, messageID: string, id: string): Ev {
  return { type: 'message.part.updated', properties: { part: { id, type: 'tool', messageID, sessionID } } };
}

function assistantWithUsage(
  sessionID: string,
  id: string,
  tokens: { input: number; output: number },
  cost: number,
): Ev {
  return {
    type: 'message.updated',
    properties: {
      info: { id, role: 'assistant', sessionID, providerID: 'nvidia', modelID: 'test-model', cost, tokens },
    },
  };
}

function newProvider(deps: OpenCodeRuntimeDeps): OpenCodeProvider {
  const provider = new OpenCodeProvider({}, deps);
  provider.registerMemorySessionHook({ command: 'noop', matcher: undefined } as never);
  return provider;
}

async function drainUntilResult(events: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const seen: ProviderEvent[] = [];
  for await (const ev of events) {
    if (ev.type === 'activity') continue;
    seen.push(ev);
    if (ev.type === 'result') break;
  }
  return seen;
}

/** Drains until the generator throws, returning the error. Fails if it does not. */
async function drainExpectingThrow(events: AsyncIterable<ProviderEvent>): Promise<Error> {
  try {
    for await (const ev of events) {
      if (ev.type === 'result') break;
    }
  } catch (err) {
    return err as Error;
  }
  throw new Error('expected the query to raise a stale-session error, but it completed');
}

describe('isEmptyOpenCodeResume', () => {
  it('test_oc_resume_only_resumes_recover: a fresh session that stays dry is never recovered', () => {
    // A brand-new session with no output is a model/tools miss, not a dead
    // continuation — recovering it would double the spend for the same silence.
    expect(isEmptyOpenCodeResume({ resumedExistingSession: false, sawAssistantWork: false })).toBe(false);
  });

  it('test_oc_resume_dead_continuation_detected: a silent resume is a dead continuation', () => {
    expect(isEmptyOpenCodeResume({ resumedExistingSession: true, sawAssistantWork: false })).toBe(true);
  });

  it('test_oc_resume_work_blocks_recovery: any assistant work keeps the session', () => {
    expect(isEmptyOpenCodeResume({ resumedExistingSession: true, sawAssistantWork: true })).toBe(false);
  });
});

describe('OpenCodeProvider — empty-resume recovery', () => {
  it('passes resolved provider, model, and effort via turn systemInstructions alongside agent identity instructions', async () => {
    const sessionId = 'sess-runtime';
    const { deps, prompts, turns } = makeRuntime(
      [[assistantEnvelope(sessionId, 'm1'), textPart(sessionId, 'm1', 'p1', 'done'), idle(sessionId)]],
      [sessionId],
    );

    const query = newProvider(deps).query({
      prompt: 'hello',
      cwd: '/workspace/agent',
      model: 'opencode-go/test-model',
      effort: 'medium',
      systemContext: { instructions: 'You are the agent.' },
    });
    await drainUntilResult(query.events);

    const promptText = (prompts.at(0)?.parts[0] as { text?: string } | undefined)?.text;
    const systemText = turns.at(0)?.systemInstructions ?? '';
    expect(promptText).toBe('hello');
    expect(prompts.at(0)?.bodyKeys).not.toContain('system');
    expect(systemText).toContain('You are the agent.');
    expect(systemText).toContain('provider "opencode", model "opencode-go/test-model", and reasoning effort "medium"');
    query.abort();
  });

  it('sends a per-turn registry alias to the server as the slug it names', async () => {
    process.env.NANOCLAW_OPENCODE_MODEL_ALIASES = JSON.stringify({ savant: 'subq/subq-savant-latest' });
    try {
      const sessionId = 'sess-alias';
      const { deps, prompts, turns } = makeRuntime(
        [[assistantEnvelope(sessionId, 'm1'), textPart(sessionId, 'm1', 'p1', 'done'), idle(sessionId)]],
        [sessionId],
      );

      const query = newProvider(deps).query({ prompt: 'hello', cwd: '/workspace/agent', model: 'Savant' });
      await drainUntilResult(query.events);

      expect(query.resolvedModel).toBe('subq/subq-savant-latest');
      expect(turns.at(0)?.model).toBe('subq/subq-savant-latest');
      expect(prompts.at(0)?.model).toEqual({ providerID: 'subq', modelID: 'subq-savant-latest' });
      query.abort();
    } finally {
      delete process.env.NANOCLAW_OPENCODE_MODEL_ALIASES;
    }
  });

  it('test_oc_resume_raises_stale_session: a silent resume raises rather than replaying inline', async () => {
    // Recovery belongs to the poll-loop's stale-session branch, which clears the
    // continuation, resets the provider context, re-arms the memory bootstrap
    // and retries with a recap from the per-session DB. Replaying inline here
    // would skip all four and lose the conversation history.
    const resumed = 'sess-dead';
    const { deps, prompts, created } = makeRuntime(
      [[assistantEnvelope(resumed, 'm1'), idle(resumed)]],
      ['sess-should-not-be-used'],
    );

    const provider = newProvider(deps);
    const query = provider.query({ prompt: 'hello', continuation: resumed, cwd: '/workspace/agent' });
    const err = await drainExpectingThrow(query.events);

    expect(err.message).toContain(EMPTY_RESUME_ERROR);
    expect(err.message).toContain(resumed);
    // No fresh session is created here, and the dead one was prompted exactly once.
    expect(created).toEqual([]);
    expect(prompts.map((p) => p.sessionId)).toEqual([resumed]);
    query.abort();
  });

  it('test_oc_resume_error_is_session_invalid: the runner classifies that error as a stale session', () => {
    // This is the whole contract with the poll-loop: `isSessionInvalid` is what
    // selects the recap-bearing recovery branch. If the marker and the matcher
    // ever drift apart, the turn surfaces as a plain error instead.
    const provider = newProvider(makeRuntime([], []).deps);
    expect(provider.isSessionInvalid(new Error(`${EMPTY_RESUME_ERROR} (session sess-dead)`))).toBe(true);
    // Unrelated failures still classify as they did.
    expect(provider.isSessionInvalid(new Error('some unrelated provider failure'))).toBe(false);
  });

  it('test_oc_resume_clears_active_session: the dead id is dropped so nothing resumes it again', async () => {
    const resumed = 'sess-dead';
    const { deps } = makeRuntime([[assistantEnvelope(resumed, 'm1'), idle(resumed)]], ['sess-unused']);
    const provider = newProvider(deps);
    const query = provider.query({ prompt: 'hello', continuation: resumed, cwd: '/workspace/agent' });
    await drainExpectingThrow(query.events);
    expect((provider as unknown as { activeSessionId?: string }).activeSessionId).toBeUndefined();
    query.abort();
  });

  it('test_oc_resume_tool_only_turn_is_work: a turn that produced a tool part is not recovered', async () => {
    // The assistant said nothing but did something. Recovering would discard the
    // history for a turn that genuinely ran.
    const resumed = 'sess-live';
    const { deps, prompts, created } = makeRuntime(
      [[assistantEnvelope(resumed, 'm1'), toolPart(resumed, 'm1', 'p1'), idle(resumed)]],
      ['sess-should-not-be-used'],
    );

    const query = newProvider(deps).query({ prompt: 'hello', continuation: resumed, cwd: '/workspace/agent' });
    const seen = await drainUntilResult(query.events);

    expect(created).toEqual([]);
    expect(prompts.map((p) => p.sessionId)).toEqual([resumed]);
    expect(seen.filter((e) => e.type === 'init')).toHaveLength(1);
    expect(seen.at(-1)?.type).toBe('result');
    query.abort();
  });

  it('test_oc_resume_errored_turn_is_work: a provider error on the assistant record is not recovered', async () => {
    // An errored turn marks a LIVE session whose request failed. Recovering it
    // would throw away the history and bury the error.
    const resumed = 'sess-live';
    const { deps } = makeRuntime(
      [
        [
          {
            type: 'message.updated',
            properties: { info: { id: 'm1', role: 'assistant', sessionID: resumed, error: { name: 'ProviderError' } } },
          },
          idle(resumed),
        ],
      ],
      ['sess-should-not-be-used'],
    );

    const query = newProvider(deps).query({ prompt: 'hello', continuation: resumed, cwd: '/workspace/agent' });
    const seen = await drainUntilResult(query.events);
    expect(seen.at(-1)?.type).toBe('result');
    query.abort();
  });

  it('test_oc_resume_fresh_session_not_recovered: an opening query with no continuation never raises', async () => {
    const fresh = 'sess-new';
    const { deps, prompts, created } = makeRuntime(
      [[assistantEnvelope(fresh, 'm1'), idle(fresh)]],
      [fresh, 'sess-should-not-be-used'],
    );

    const query = newProvider(deps).query({ prompt: 'hello', cwd: '/workspace/agent' });
    const seen = await drainUntilResult(query.events);

    // Exactly one session created (the opening one) and one prompt sent — the
    // dry turn surfaces through the empty-turn warning, not as an error.
    expect(created).toEqual([fresh]);
    expect(prompts).toHaveLength(1);
    expect(seen.at(-1)?.type).toBe('result');
    query.abort();
  });

  it("test_oc_resume_subagent_usage_still_summed: a subagent session's spend stays in the turn usage", async () => {
    // sumOpenCodeTurnUsage deliberately sums EVERY assistant message the turn
    // saw, subagents included, because those are real spend. The session
    // narrowing the recovery needs must not narrow that sum.
    const own = 'sess-own';
    const sub = 'sess-subagent';
    const { deps } = makeRuntime(
      [
        [
          assistantWithUsage(own, 'm1', { input: 100, output: 10 }, 0.01),
          textPart(own, 'm1', 'p1', 'working'),
          assistantWithUsage(own, 'm3', { input: 50, output: 5 }, 0.005),
          textPart(own, 'm3', 'p3', 'answer'),
          assistantWithUsage(sub, 'm2', { input: 500, output: 50 }, 0.05),
          idle(own),
        ],
      ],
      [own],
    );

    const query = newProvider(deps).query({ prompt: 'hello', cwd: '/workspace/agent' });
    const seen = await drainUntilResult(query.events);
    const result = seen.at(-1) as Extract<ProviderEvent, { type: 'result' }>;
    expect(result.usage).toMatchObject({ inputTokens: 650, outputTokens: 65 });
    expect(result.steps).toBe(3);
    query.abort();
  });

  it("test_oc_resume_foreign_session_work_does_not_count: another session's output does not keep a dead resume", async () => {
    // A concurrent session producing parts says nothing about whether THIS
    // continuation is alive, so it must not suppress the recovery.
    const resumed = 'sess-dead';
    const other = 'sess-other';
    const { deps } = makeRuntime(
      [
        [
          assistantEnvelope(resumed, 'm1'),
          assistantEnvelope(other, 'm2'),
          textPart(other, 'm2', 'p1', 'someone else'),
          idle(resumed),
        ],
      ],
      ['sess-unused'],
    );

    const query = newProvider(deps).query({ prompt: 'hello', continuation: resumed, cwd: '/workspace/agent' });
    const err = await drainExpectingThrow(query.events);
    expect(err.message).toContain(EMPTY_RESUME_ERROR);
    query.abort();
  });
});

describe('OpenCodeProvider — local-process crash classification', () => {
  it('does not treat a session.error carrying the stream-end text as a dropped stream', async () => {
    const sessionId = 'sess-error';
    const { deps } = makeRuntime(
      [
        [
          assistantEnvelope(sessionId, 'm1'),
          {
            type: 'session.error',
            properties: {
              sessionID: sessionId,
              error: { data: { message: 'OpenCode SSE stream ended unexpectedly' } },
            },
          },
        ],
      ],
      [sessionId],
    );
    const provider = newProvider(deps);
    const err = await drainExpectingThrow(
      provider.query({ prompt: 'hello', cwd: '/workspace/agent' }).events as AsyncGenerator<ProviderEvent>,
    );
    expect(err.message).toBe('OpenCode SSE stream ended unexpectedly');
    expect(provider.isLocalProcessCrash(err)).toBe(false);
  });
});

describe('OpenCodeProvider — permission replies', () => {
  it('answers a permission request once, even when it arrives under both event names', async () => {
    const sessionId = 'sess-permission';
    const asked = { id: 'per_1', sessionID: sessionId, permission: 'bash', patterns: ['echo hi'] };
    const { deps, permissionReplies } = makeRuntime(
      [
        [
          { type: 'permission.asked', properties: asked },
          { type: 'permission.updated', properties: asked },
          assistantEnvelope(sessionId, 'm1'),
          textPart(sessionId, 'm1', 'p1', 'done'),
          idle(sessionId),
        ],
      ],
      [sessionId],
    );
    const query = newProvider(deps).query({ prompt: 'hello', cwd: '/workspace/agent' });
    await drainUntilResult(query.events as AsyncGenerator<ProviderEvent>);
    query.end();
    expect(permissionReplies).toEqual([{ path: { id: sessionId, permissionID: 'per_1' }, body: { response: 'once' } }]);
  });
});

describe('OpenCodeProvider — plugin-backed system instruction layer without user-part duplication', () => {
  const memoryStartup = memoryContextForSessionStart('startup');

  it('keeps user parts raw on fresh and push() turns and supplies current instructions, Active Runtime, and memory guidance to the server runtime without body.system', async () => {
    const sessionId = 'sess-fresh-push';
    const { deps, prompts, turns } = makeRuntime(
      [
        [assistantEnvelope(sessionId, 'm1'), textPart(sessionId, 'm1', 'p1', 'first reply'), idle(sessionId)],
        [assistantEnvelope(sessionId, 'm2'), textPart(sessionId, 'm2', 'p2', 'second reply'), idle(sessionId)],
      ],
      [sessionId],
    );

    const query = newProvider(deps).query({
      prompt: 'turn one',
      cwd: '/workspace/agent',
      model: 'opencode-go/test-model',
      effort: 'medium',
      systemContext: { instructions: 'UNIQUE_AGENT_INSTRUCTIONS' },
    });
    const iter = query.events[Symbol.asyncIterator]();
    const waitResult = async (): Promise<void> => {
      for (;;) {
        const { value, done } = await iter.next();
        if (done) throw new Error('query stream ended before result');
        if (value.type === 'result') return;
      }
    };
    await waitResult();
    query.push('turn two');
    await waitResult();
    query.abort();

    expect(turns).toHaveLength(1);
    const systemText = turns[0]?.systemInstructions ?? '';
    expect(systemText).toContain('UNIQUE_AGENT_INSTRUCTIONS');
    expect(systemText).toContain('## Active Runtime');
    expect(systemText).toContain('provider "opencode", model "opencode-go/test-model", and reasoning effort "medium"');
    if (memoryStartup) expect(systemText).toContain(memoryStartup);

    expect(prompts).toHaveLength(2);
    for (const [idx, expectedPrompt] of ['turn one', 'turn two'].entries()) {
      const partText = (prompts[idx]?.parts[0] as { text?: string } | undefined)?.text ?? '';
      expect(partText).toBe(expectedPrompt);
      expect(partText).not.toContain('UNIQUE_AGENT_INSTRUCTIONS');
      expect(partText).not.toContain('## Active Runtime');
      expect(prompts[idx]?.bodyKeys).not.toContain('system');
    }
  });

  it('passes updated channel rules and Active Runtime to the server runtime on a resumed turn after container respawn while keeping user parts raw', async () => {
    const sessionId = 'sess-resumed-respawn';
    const { deps, prompts, turns, created } = makeRuntime(
      [
        [assistantEnvelope(sessionId, 'm1'), textPart(sessionId, 'm1', 'p1', 'turn 1'), idle(sessionId)],
        [assistantEnvelope(sessionId, 'm2'), textPart(sessionId, 'm2', 'p2', 'turn 2'), idle(sessionId)],
      ],
      [sessionId],
    );

    const provider1 = newProvider(deps);
    const q1 = provider1.query({
      prompt: 'first',
      cwd: '/workspace/agent',
      model: 'opencode-go/model-a',
      effort: 'medium',
      systemContext: { instructions: 'CHANNEL_RULES_V1' },
    });
    await drainUntilResult(q1.events);
    q1.abort();

    // Simulate a respawned container resuming the existing OpenCode session with new channel rules, model, and effort.
    const provider2 = newProvider(deps);
    const q2 = provider2.query({
      prompt: 'after respawn',
      continuation: sessionId,
      cwd: '/workspace/agent',
      model: 'opencode-go/model-b',
      effort: 'high',
      systemContext: { instructions: 'CHANNEL_RULES_V2' },
    });
    await drainUntilResult(q2.events);
    q2.abort();

    expect(created).toEqual([sessionId]);
    expect(prompts).toHaveLength(2);
    expect(turns).toHaveLength(2);
    const p2Text = (prompts[1]?.parts[0] as { text?: string } | undefined)?.text ?? '';
    const p2System = turns[1]?.systemInstructions ?? '';
    expect(p2Text).toBe('after respawn');
    expect(p2Text).not.toContain('CHANNEL_RULES_V2');
    expect(p2Text).not.toContain('## Active Runtime');
    expect(prompts[1]?.bodyKeys).not.toContain('system');
    expect(p2System).toContain('CHANNEL_RULES_V2');
    expect(p2System).not.toContain('CHANNEL_RULES_V1');
    expect(p2System).toContain('provider "opencode", model "opencode-go/model-b", and reasoning effort "high"');
    if (memoryStartup) expect(p2System).toContain(memoryStartup);
  });

  it('replays raw prompt parts with current turn systemInstructions on a fresh-session retry after an empty resume', async () => {
    const dead = 'sess-dead';
    const fresh = 'sess-fresh-after-dead';
    const { deps, prompts, turns, created } = makeRuntime(
      [
        [assistantEnvelope(dead, 'm1'), idle(dead)],
        [assistantEnvelope(fresh, 'm2'), textPart(fresh, 'm2', 'p2', 'recovered'), idle(fresh)],
      ],
      [fresh],
    );

    const provider = newProvider(deps);
    const resumedQuery = provider.query({
      prompt: 'hello',
      continuation: dead,
      cwd: '/workspace/agent',
      systemContext: { instructions: 'UNIQUE_AGENT_INSTRUCTIONS' },
    });
    const err = await drainExpectingThrow(resumedQuery.events);
    expect(err.message).toContain(EMPTY_RESUME_ERROR);
    resumedQuery.abort();

    const freshQuery = provider.query({
      prompt: 'hello with recap',
      continuation: undefined,
      cwd: '/workspace/agent',
      systemContext: { instructions: 'UNIQUE_AGENT_INSTRUCTIONS' },
    });
    await drainUntilResult(freshQuery.events);
    freshQuery.abort();

    expect(created).toEqual([fresh]);
    expect(prompts).toHaveLength(2);
    expect((prompts[0]?.parts[0] as { text?: string } | undefined)?.text).toBe('hello');
    expect(prompts[0]?.bodyKeys).not.toContain('system');
    expect(turns[0]?.systemInstructions).toContain('UNIQUE_AGENT_INSTRUCTIONS');
    expect((prompts[1]?.parts[0] as { text?: string } | undefined)?.text).toBe('hello with recap');
    expect(prompts[1]?.bodyKeys).not.toContain('system');
    expect(turns[1]?.systemInstructions).toContain('UNIQUE_AGENT_INSTRUCTIONS');
    expect(turns[1]?.systemInstructions).toContain('## Active Runtime');
  });

  it('does not yield init when promptAsync fails, and sends raw parts with runtime systemInstructions on retry', async () => {
    const prompts: Array<{ sessionId: string; parts: unknown[]; bodyKeys: string[] }> = [];
    const turns: Array<{ systemInstructions?: string }> = [];
    let attempt = 0;
    async function* stream(): AsyncGenerator<Ev, void, void> {
      yield assistantEnvelope('sess-ok', 'm1');
      yield textPart('sess-ok', 'm1', 'p1', 'ok');
      yield idle('sess-ok');
      await new Promise(() => {});
    }
    const runtime: OpenCodeRuntimeHandle = {
      client: {
        session: {
          async create() {
            attempt += 1;
            return { data: { id: attempt === 1 ? 'sess-aborted' : 'sess-ok' } };
          },
          async promptAsync(params) {
            prompts.push({ sessionId: params.path.id, parts: params.body.parts, bodyKeys: Object.keys(params.body) });
            if (attempt === 1) return { error: { message: 'connection dropped before prompt accepted' } };
            return {};
          },
        },
        async postSessionIdPermissionsPermissionId() {
          return {};
        },
      },
      stream: stream() as OpenCodeRuntimeHandle['stream'],
      questionClient: {
        question: {
          async reply() {
            return { data: true };
          },
          async list() {
            return { data: [] };
          },
        },
      },
    };
    const provider = newProvider({
      getRuntime: async (_options, _cwd, turn) => {
        turns.push(turn);
        return runtime;
      },
    });
    const seenBeforeFail: ProviderEvent[] = [];
    const failedQuery = provider.query({
      prompt: 'first attempt',
      cwd: '/workspace/agent',
      systemContext: { instructions: 'UNIQUE_AGENT_INSTRUCTIONS' },
    });
    await expect(
      (async () => {
        for await (const ev of failedQuery.events) seenBeforeFail.push(ev);
      })(),
    ).rejects.toThrow(/connection dropped/);
    expect(seenBeforeFail.filter((e) => e.type === 'init')).toEqual([]);
    failedQuery.abort();

    const retryQuery = provider.query({
      prompt: 'second attempt',
      cwd: '/workspace/agent',
      systemContext: { instructions: 'UNIQUE_AGENT_INSTRUCTIONS' },
    });
    const retryEvents = await drainUntilResult(retryQuery.events);
    expect(retryEvents.find((e) => e.type === 'init')).toEqual({ type: 'init', continuation: 'sess-ok' });
    expect((prompts[1]?.parts[0] as { text?: string } | undefined)?.text).toBe('second attempt');
    expect(prompts[1]?.bodyKeys).not.toContain('system');
    expect(turns[1]?.systemInstructions).toContain('UNIQUE_AGENT_INSTRUCTIONS');
    retryQuery.abort();
  });
});

describe('OpenCode stream boundaries', () => {
  const sessionID = 'sess-parent';
  const input = { prompt: 'hello', cwd: '/workspace', continuation: sessionID };
  const reply = [assistantEnvelope(sessionID, 'a'), textPart(sessionID, 'a', 'part', 'done'), idle(sessionID)];

  function resume(events: Ev[]) {
    return newProvider(makeRuntime([events], []).deps).query(input);
  }

  it.each(['session.compacted', 'permission.asked', 'permission.updated', 'question.asked'])(
    'counts %s alone as work only on the resumed session',
    async (type) => {
      const event = (owner: string) => ({ type, properties: { id: 'request', sessionID: owner } });
      const active = resume([event(sessionID), idle(sessionID)]);
      expect((await drainUntilResult(active.events)).at(-1)?.type).toBe('result');
      const quiet = resume([event('child'), idle(sessionID)]);
      expect((await drainExpectingThrow(quiet.events)).message).toContain(EMPTY_RESUME_ERROR);
    },
  );

  function retry(attempt: number, owner = sessionID): Ev {
    return {
      type: 'session.status',
      properties: { sessionID: owner, status: { type: 'retry', attempt, message: 'busy' } },
    };
  }

  it('allows two retries and ignores another session reaching its limit', async () => {
    const q = resume([retry(2), retry(3, 'child'), ...reply]);
    expect((await drainUntilResult(q.events)).at(-1)).toMatchObject({ type: 'result', text: 'done' });
  });

  it.each([3, 4])('surfaces the retry error at attempt %i', async (attempt) => {
    const q = resume([retry(attempt), ...reply]);
    expect((await drainExpectingThrow(q.events)).message).toBe(`OpenCode retry limit (${attempt}): busy`);
  });

  it.each([sessionID, undefined])('surfaces session.error for %p but skips another session', async (owner) => {
    const error = (id: string | undefined, message: string) => ({
      type: 'session.error',
      properties: { sessionID: id, error: { data: { message } } },
    });
    const q = resume([error('child', 'foreign'), error(owner, 'fatal'), ...reply]);
    expect((await drainExpectingThrow(q.events)).message).toBe('fatal');
  });

  it('keeps a quiet turn alive on heartbeats without reporting them as work or activity', async () => {
    jest.useFakeTimers();
    try {
      const beat = { type: 'server.heartbeat', properties: {}, delayMs: 60_000 };
      const q = resume([beat, beat, ...reply]);
      q.end();
      const events = [];
      for await (const event of q.events) events.push(event);
      expect(events.filter((e) => e.type === 'activity')).toHaveLength(reply.length);
      expect(events.at(-1)).toMatchObject({ type: 'result', text: 'done' });
      expect((await drainExpectingThrow(resume([beat, idle(sessionID)]).events)).message).toContain(EMPTY_RESUME_ERROR);
    } finally {
      jest.useRealTimers();
    }
  });

  it('times out after 90s of silence even if the next stream read returns a heartbeat', async () => {
    jest.useFakeTimers();
    try {
      const q = resume([{ type: 'server.heartbeat', properties: {}, delayMs: 95_000 }, ...reply]);
      expect((await drainExpectingThrow(q.events)).message).toBe('OpenCode event timeout (90000ms)');
    } finally {
      jest.useRealTimers();
    }
  });

  it('holds pushed media until the next prompt on the same session', async () => {
    const { deps, prompts } = makeRuntime([reply, reply], [sessionID]);
    const query = newProvider(deps).query({
      prompt: 'first',
      cwd: '/workspace',
      model: 'opencode-go/fixture',
      effort: 'xhigh',
    });
    expect(query.resolvedModel).toBe('opencode-go/fixture');
    expect(query.resolvedEffort).toBe('high');
    const iter = query.events[Symbol.asyncIterator]();
    expect((await iter.next()).value).toEqual({ type: 'init', continuation: sessionID });
    query.push('next', [{ path: import.meta.path, filename: 'sketch.png', mime: 'image/png' }]);
    query.end();
    let results = 0;
    for await (const event of query.events) {
      if (event.type !== 'result') continue;
      results++;
      expect(prompts).toHaveLength(results);
      expect(query.hasQueuedWork?.()).toBe(results === 1);
    }
    expect(results).toBe(2);
    expect(prompts[0].parts).toEqual([{ type: 'text', text: 'first' }]);
    expect(prompts[1]).toMatchObject({
      sessionId: sessionID,
      parts: [
        { type: 'text', text: 'next' },
        { type: 'file', filename: 'sketch.png', mime: 'image/png', url: pathToFileURL(import.meta.path).href },
      ],
    });
  });
});
