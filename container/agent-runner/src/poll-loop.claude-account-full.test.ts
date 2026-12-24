import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { _resetConfig, _setConfigForTest } from './config.js';
import { getUndeliveredMessages } from './db/messages-out.js';
import { getInboundDb } from './mailbox/sqlite/connection.js';
import { sqliteSetState } from './mailbox/sqlite/operations.js';
import { MEMORY_SESSION_HOOK } from './memory/session-hook.js';
import { queueWorkContinuation } from './modules/mailbox/session-state.js';
import { closeSessionDb, initTestSessionDb } from './modules/mailbox/testing.js';
import { formatCredentialRetryPrompt } from './credential-rotation-notice.js';
import { runPollLoop } from './poll-loop.js';
import { _setSdkQueryForTesting, ClaudeProvider } from './providers/claude.js';

type Outcome =
  | 'weekly'
  | 'five-hour'
  | 'model-weekly'
  | 'acted-then-weekly'
  | 'plan-ended'
  | 'plan-ended-reworded'
  | 'org-disabled'
  | 'payment-due'
  | 'overloaded'
  | 'quotes-plan-ended'
  | 'ok';

const RING = { CLAUDE_CODE_OAUTH_TOKEN: 'a', CLAUDE_CODE_OAUTH_TOKEN_2: 'b', CLAUDE_CODE_OAUTH_TOKEN_3: 'c' };
const RESET_S = Math.floor(Date.parse('2126-01-05T06:00:00Z') / 1000);
const INSPECT = 'Before repeating side effects, inspect durable effects already produced';
const FIVE_HOUR_RESET_MS = Date.now() + 2 * 60 * 60_000;
const PLAN_ENDED_TEXT =
  "Claude Code can't use your Claude subscription, usually because your plan has ended or a payment is past due · " +
  'Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly)';
const ACCOUNT_REFUSED_CHAT =
  "Error: This workgroup's Claude account can't be used right now, usually because its plan has ended or a payment " +
  'is past due; whoever manages the account needs to fix that before I can answer.';
const REFUSALS = {
  'plan-ended': [403, 'oauth_org_not_allowed', PLAN_ENDED_TEXT],
  'plan-ended-reworded': [403, 'oauth_org_not_allowed', 'New words.'],
  'org-disabled': [400, 'unknown', 'API Error: 400 This organization has been disabled.'],
  'payment-due': [402, 'unknown', "API Error: 402 Your organization's payment is past due."],
  overloaded: [529, 'server_error', 'API Error: 529 Overloaded'],
} as const;
const ZERO_USAGE = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };

let outcomes: Record<string, Outcome>;
let asked: string[];
let prompts: string[];
let home: string;
const savedHome = process.env.HOME;
const savedToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;

function rejected(rateLimitType: string, resetsAt = RESET_S): unknown {
  return { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType, resetsAt } };
}

/** The pair of records CLI 2.1.354 emits when the API refuses a request. */
function* refusedCall(status: number, error: string, text: string): Generator<unknown> {
  yield {
    type: 'assistant',
    parent_tool_use_id: null,
    error,
    request_id: 'req_011EXAMPLE00000000000003',
    is_api_error_message: true,
    api_error_status: status,
    message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text }], usage: ZERO_USAGE },
  };
  yield {
    type: 'result',
    subtype: 'success',
    is_error: true,
    api_error_status: status,
    terminal_reason: 'api_error',
    result: text,
    usage: ZERO_USAGE,
  };
}

function* recordsFor(outcome: Outcome): Generator<unknown> {
  yield { type: 'system', subtype: 'init', session_id: 'session-1' };
  if (outcome in REFUSALS) return yield* refusedCall(...REFUSALS[outcome as keyof typeof REFUSALS]);
  if (outcome === 'quotes-plan-ended') {
    const result = `${PLAN_ENDED_TEXT}\n<message to="discord-test">answered</message>`;
    yield { type: 'result', subtype: 'success', is_error: false, result };
    return;
  }
  if (outcome === 'weekly') {
    yield rejected('seven_day');
    return;
  }
  if (outcome === 'five-hour') {
    yield rejected('five_hour', Math.floor(FIVE_HOUR_RESET_MS / 1000));
    return;
  }
  if (outcome === 'model-weekly') {
    yield rejected('seven_day_opus');
    return;
  }
  if (outcome === 'acted-then-weekly') {
    yield {
      type: 'assistant',
      parent_tool_use_id: null,
      message: { content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'git push' } }] },
    };
    yield rejected('seven_day');
    return;
  }
  yield {
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: '<message to="discord-test">answered</message>',
  };
}

const fakeSdkQuery = ((args: { prompt?: AsyncIterable<unknown>; options?: { env?: Record<string, string> } }) => {
  const credential = args.options?.env?.CLAUDE_CODE_OAUTH_TOKEN ?? '';
  asked.push(credential);
  const stream = (async function* () {
    if (args.prompt && Symbol.asyncIterator in args.prompt) {
      const first = await args.prompt[Symbol.asyncIterator]().next();
      prompts.push(JSON.stringify(first.value));
    }
    yield* recordsFor(outcomes[credential]);
  })() as unknown as Record<string, unknown>;
  stream.interrupt = async () => {};
  return stream;
}) as unknown as NonNullable<Parameters<typeof _setSdkQueryForTesting>[0]>;

function inbound(id: string): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, thread_id, content)
       VALUES (?, 'chat', ?, 'pending', 'chan-1', 'discord', 'thread-1', ?)`,
    )
    .run(id, new Date().toISOString(), JSON.stringify({ sender: 'Operator', text: 'go' }));
}

const contents = (kind: string) =>
  getUndeliveredMessages()
    .filter((m) => m.kind === kind)
    .map((m) => m.content);
const answered = () => contents('chat').some((c) => c.includes('answered'));

const runUntilAnswered = (spawnAt?: number) => runUntil(answered, spawnAt);

/** Each call is a fresh container for the same session; `spawnAt` is the clock its spawn reads. */
async function runUntil(done: () => boolean, spawnAt?: number): Promise<void> {
  const provider = new ClaudeProvider({ env: RING });
  provider.registerMemorySessionHook(MEMORY_SESSION_HOOK);
  if (spawnAt !== undefined) setSystemTime(new Date(spawnAt));
  try {
    provider.restorePersistedCredentialSlot();
  } finally {
    setSystemTime();
  }
  const controller = new AbortController();
  const loop = Promise.race([
    runPollLoop({ provider, providerName: 'claude', cwd: home, signal: controller.signal }),
    new Promise((resolve) => setTimeout(resolve, 10_000)),
  ]);
  const deadline = Date.now() + 8000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out; asked ${asked.join()}`);
    await new Promise((r) => setTimeout(r, 25));
  }
  await new Promise((r) => setTimeout(r, 300));
  controller.abort();
  await loop.catch(() => {});
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-account-full-'));
  process.env.HOME = home;
  initTestSessionDb();
  _setConfigForTest({ provider: 'claude' });
  getInboundDb()
    .prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES ('discord-test', 'Discord Test', 'channel', 'discord', 'chan-1', NULL)`,
    )
    .run();
  outcomes = { a: 'ok', b: 'ok', c: 'ok' };
  asked = [];
  prompts = [];
  _setSdkQueryForTesting(fakeSdkQuery);
});

afterEach(() => {
  _setSdkQueryForTesting();
  _resetConfig();
  closeSessionDb();
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  if (savedToken === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  else process.env.CLAUDE_CODE_OAUTH_TOKEN = savedToken;
  delete process.env.CLAUDE_SPENT_SLOTS;
  fs.rmSync(home, { recursive: true, force: true });
});

describe('a slot refused at an account-wide limit', () => {
  it('tells the host which slot is spent until when, shows the rotation, and retries without the side-effect check', async () => {
    outcomes.a = 'weekly';
    inbound('m1');
    await runUntilAnswered();

    expect(asked).toEqual(['a', 'b']);
    expect(contents('system').map((c) => JSON.parse(c))).toContainEqual({
      action: 'claude_account_exhausted',
      slot: 'CLAUDE_CODE_OAUTH_TOKEN',
      fingerprint: createHash('sha256').update('a').digest('hex'),
      resetAt: new Date(RESET_S * 1000).toISOString(),
    });
    expect(contents('status').join('\n')).toContain('Claude credential rotating (rate_limit) → slot 2/3');
    expect(prompts[1]).toContain('refused by the API before it took any action');
    expect(prompts[1]).not.toContain(INSPECT);
  });

  it('keeps the side-effect check when the refused attempt had started a tool call', async () => {
    outcomes.a = 'acted-then-weekly';
    inbound('m1');
    await runUntilAnswered();

    expect(asked).toEqual(['a', 'b']);
    expect(prompts[1]).toContain(INSPECT);
  });
});

describe('a respawn after a refusal moved the session off its first slot', () => {
  async function refuseFirstSlotThenRecover(): Promise<void> {
    outcomes.a = 'five-hour';
    inbound('m1');
    await runUntilAnswered();
    expect(asked).toEqual(['a', 'b']);
    outcomes.a = 'ok';
    asked = [];
  }

  it('starts on the later slot before the refused slot resets, and on the first slot after', async () => {
    await refuseFirstSlotThenRecover();

    inbound('m2');
    await runUntilAnswered(FIVE_HOUR_RESET_MS - 60_000);
    expect(asked).toEqual(['b']);

    asked = [];
    inbound('m3');
    await runUntilAnswered(FIVE_HOUR_RESET_MS + 60_000);
    expect(asked).toEqual(['a']);
  });

  it('still skips the first slot after its reset while the host marks it spent', async () => {
    await refuseFirstSlotThenRecover();
    process.env.CLAUDE_SPENT_SLOTS = 'CLAUDE_CODE_OAUTH_TOKEN';

    inbound('m2');
    await runUntilAnswered(FIVE_HOUR_RESET_MS + 60_000);
    expect(asked).toEqual(['b']);
  });

  it('reads a slot saved before refusals carried a time as no refusal', async () => {
    sqliteSetState('credential_slot:claude:numbered', 'CLAUDE_CODE_OAUTH_TOKEN_3');
    process.env.CLAUDE_SPENT_SLOTS = 'CLAUDE_CODE_OAUTH_TOKEN';

    inbound('m1');
    await runUntilAnswered();
    expect(asked).toEqual(['b']);
  });
});

describe('a ring that refuses twice', () => {
  it('keeps the side-effect check after an earlier attempt acted, even when the later one did not', async () => {
    outcomes.a = 'acted-then-weekly';
    outcomes.b = 'weekly';
    inbound('m1');
    await runUntilAnswered();

    expect(asked).toEqual(['a', 'b', 'c']);
    expect(prompts[2]).toContain(INSPECT);
  });
});

describe('a durable continuation refused at an account-wide limit', () => {
  it('tells the host and shows the rotation, like a batch retry', async () => {
    outcomes.a = 'weekly';
    queueWorkContinuation('finish the report');
    const provider = new ClaudeProvider({ env: RING });
    provider.registerMemorySessionHook(MEMORY_SESSION_HOOK);
    provider.restorePersistedCredentialSlot();
    const controller = new AbortController();
    const loop = runPollLoop({ provider, providerName: 'claude', cwd: home, signal: controller.signal });
    const deadline = Date.now() + 8000;
    while (!asked.includes('b')) {
      if (Date.now() > deadline) throw new Error(`timed out; asked ${asked.join()}`);
      await new Promise((r) => setTimeout(r, 25));
    }
    await new Promise((r) => setTimeout(r, 300));
    controller.abort();
    await loop.catch(() => {});

    expect(contents('system').map((c) => JSON.parse(c).action)).toContain('claude_account_exhausted');
    expect(contents('status').join('\n')).toContain('Claude credential rotating (rate_limit) → slot 2/3');
    expect(prompts[1]).not.toContain(INSPECT);
  });
});

describe('a slot refused at a model-scoped limit', () => {
  it('rotates without marking the account spent, since it still serves other models', async () => {
    outcomes.a = 'model-weekly';
    inbound('m1');
    await runUntilAnswered();

    expect(asked[0]).toBe('a');
    expect(asked).toContain('b');
    expect(contents('system').map((c) => JSON.parse(c).action)).not.toContain('claude_account_exhausted');
  });
});

describe('an account the API turns away', () => {
  const systemRows = () => contents('system').map((c) => JSON.parse(c) as Record<string, unknown>);

  it.each<[keyof typeof REFUSALS]>([['plan-ended'], ['plan-ended-reworded'], ['org-disabled'], ['payment-due']])(
    'moves a turn refused as %s to the next account, and the next spawn skips the refused one for an hour',
    async (outcome) => {
      outcomes.a = outcome;
      inbound('m1');
      const refusedAt = Date.now();
      await runUntilAnswered();

      expect(asked).toEqual(['a', 'b']);
      expect(contents('chat')).toHaveLength(1);
      expect(systemRows()).toContainEqual({
        action: 'claude_account_exhausted',
        slot: 'CLAUDE_CODE_OAUTH_TOKEN',
        fingerprint: createHash('sha256').update('a').digest('hex'),
        resetAt: null,
        refusal: REFUSALS[outcome][2],
      });
      const notice = contents('status').join('\n');
      expect(notice).toContain('Claude account was turned away, so another one is used → slot 2/3');
      expect(notice).not.toContain('retryable error');

      outcomes.a = 'ok';
      asked = [];
      inbound('m2');
      await runUntilAnswered(refusedAt + 30 * 60_000);
      expect(asked).toEqual(['b']);

      asked = [];
      inbound('m3');
      await runUntilAnswered(refusedAt + 62 * 60_000);
      expect(asked).toEqual(['a']);
    },
  );

  it("says once, in plain words, that the workgroup's account is the problem when every one is refused", async () => {
    outcomes = { a: 'plan-ended', b: 'plan-ended', c: 'plan-ended' };
    inbound('m1');
    await runUntil(() => contents('chat').length > 0);

    expect(asked).toEqual(['a', 'b', 'c']);
    expect(contents('chat').map((c) => JSON.parse(c).text)).toEqual([ACCOUNT_REFUSED_CHAT]);
  });

  it('hands the turn to the fallback provider when every one is refused, and keeps chat quiet', async () => {
    _setConfigForTest({ provider: 'claude', providerFallback: { provider: 'codex' } });
    outcomes = { a: 'plan-ended', b: 'plan-ended', c: 'plan-ended' };
    inbound('m1');
    await runUntil(() => systemRows().some((row) => row.action === 'provider_unavailable'));

    expect(asked).toEqual(['a', 'b', 'c']);
    expect(contents('chat')).toEqual([]);
  });

  it('blames the limit, not the plan, when the other accounts are only spent', async () => {
    outcomes = { a: 'plan-ended', b: 'weekly', c: 'weekly' };
    inbound('m1');
    await runUntil(() => contents('chat').length > 0);

    expect(asked).toEqual(['a', 'b', 'c']);
    expect(contents('chat')).toHaveLength(1);
    expect(contents('chat')[0]).toContain('Rate limit [seven_day]');
  });

  it('gives the usual overload sentence when the other accounts are overloaded', async () => {
    outcomes = { a: 'plan-ended', b: 'overloaded', c: 'overloaded' };
    inbound('m1');
    await runUntil(() => contents('chat').length > 0);

    expect(asked).toEqual(['a', 'b', 'c']);
    expect(contents('chat')).toHaveLength(1);
    expect(contents('chat')[0]).toContain("Anthropic's API stayed overloaded");
    expect(contents('chat')[0]).not.toContain('transient_overload');
  });

  it('delivers a healthy answer that opens with the same sentence', async () => {
    outcomes.a = 'quotes-plan-ended';
    inbound('m1');
    await runUntilAnswered();

    expect(asked).toEqual(['a']);
  });
});

describe('formatCredentialRetryPrompt', () => {
  const rotation = { rotated: true, position: 2, ringSize: 3 };

  it('asks for the side-effect check unless no attempt acted', () => {
    expect(formatCredentialRetryPrompt('the batch', [], rotation, false, true)).toContain(INSPECT);
    const quiet = formatCredentialRetryPrompt('the batch', [], rotation, false, false);
    expect(quiet).not.toContain(INSPECT);
    expect(quiet).toEndWith('the batch');
  });

  it('keeps the side-effect check on a retry that rotated nothing, acted or not', () => {
    expect(formatCredentialRetryPrompt('the batch', [], undefined, false, false)).toContain(INSPECT);
  });
});
