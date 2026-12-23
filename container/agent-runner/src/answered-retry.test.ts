import { afterEach, beforeEach, expect, it } from 'bun:test';

import { getUndeliveredMessages, writeMessageOut } from './db/messages-out.js';
import { getInboundDb, getOutboundDb } from './mailbox/sqlite/connection.js';
import { closeSessionDb, initTestSessionDb } from './modules/mailbox/testing.js';
import { runPollLoop } from './poll-loop.js';
import type { AgentQuery, ProviderEvent, QueryInput } from './providers/types.js';

beforeEach(() => {
  process.env.NANOCLAW_OUTCOME_REPORTING = '1';
  initTestSessionDb();
});
afterEach(() => {
  delete process.env.NANOCLAW_OUTCOME_REPORTING;
  closeSessionDb();
});

function insertChat(id: string, text: string, channel = 'chan-1'): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, content)
       VALUES (?, 'chat', ?, 'pending', ?, 'discord', ?)`,
    )
    .run(id, new Date().toISOString(), channel, JSON.stringify({ sender: 'Rae', senderId: 'person-1', text }));
}
const ackOf = (id: string) =>
  (
    getOutboundDb().prepare('SELECT status FROM processing_ack WHERE message_id = ?').get(id) as {
      status: string;
    } | null
  )?.status;
const chats = () => getUndeliveredMessages().filter((m) => m.kind === 'chat').length;

type Failure = 'crash' | 'overload' | 'limit' | 'stale' | 'too-long' | 'idle_timeout' | 'system_error';

/**
 * Every query answers its opening prompt and each push. `failsAt` names, query by query, where it fails instead: in its
 * opening turn, once idle, or on its first push. With `answersOnly`, the first query waits for a push and then posts one
 * reply for both, to that channel.
 */
function fakeProvider(
  failure: Failure,
  failsAt: Array<'opening' | 'idle' | 'push'>,
  {
    wrote,
    settles,
    silent,
    answersOnly,
  }: { wrote?: string; settles?: boolean; silent?: boolean; answersOnly?: string } = {},
) {
  const queries: Array<{ prompt: string; pushes: string[]; continuation?: string }> = [];
  const stops: Array<() => void> = [];
  const is = (kind: Failure) => (err: unknown) => err instanceof Error && err.message === kind;
  async function* fail(): AsyncGenerator<ProviderEvent> {
    if (failure !== 'idle_timeout' && failure !== 'system_error') throw new Error(failure);
    yield { type: 'error', message: failure, retryable: false, classification: failure };
  }
  const provider = {
    supportsNativeSlashCommands: true,
    registerMemorySessionHook: () => {},
    isLocalProcessCrash: is('crash'),
    isTransientOverload: is('overload'),
    isRetryable: is('limit'),
    rotateApiKey: () => ({ rotated: true, position: 2, ringSize: 2 }),
    isSessionInvalid: is('stale'),
    isContextTooLong: is('too-long'),
    query: ({ prompt, continuation }: QueryInput): AgentQuery => {
      const record = { prompt, pushes: [] as string[], continuation };
      const n = queries.push(record);
      const at = failsAt[n - 1];
      let wake = () => {};
      let ended = false;
      const post = (kind: string, more: object = {}) =>
        writeMessageOut({
          id: crypto.randomUUID(),
          kind,
          platform_id: 'chan-1',
          channel_type: 'discord',
          thread_id: null,
          content: '{"text":"answered"}',
          ...more,
        });
      async function* events(): AsyncGenerator<ProviderEvent> {
        yield { type: 'init', continuation: `session-${n}` };
        if (at === 'opening') {
          if (wrote) await post(wrote, { in_reply_to: 'opening' });
          yield* fail();
        }
        if (answersOnly && n === 1) {
          while (record.pushes.length === 0) await new Promise<void>((resolve) => (wake = resolve));
          await post('chat', { platform_id: answersOnly });
          yield { type: 'result', text: '<internal>done</internal>', answeredPrompts: ['opening', 'push-1'] };
          yield* fail();
        }
        if (!silent || n > 1) await post('chat');
        yield { type: 'result', text: '<internal>done</internal>', answeredPrompts: settles ? [] : ['opening'] };
        if (settles) yield { type: 'settled', unansweredPrompts: ['opening'] };
        if (at === 'idle') yield* fail();
        for (let answered = 0; ; answered++) {
          while (record.pushes.length <= answered && !ended) await new Promise<void>((resolve) => (wake = resolve));
          if (ended) return;
          if (at === 'push') yield* fail();
          await post('chat');
          yield { type: 'result', text: '<internal>done</internal>', answeredPrompts: [`push-${answered + 1}`] };
        }
      }
      const stop = () => {
        ended = true;
        wake();
      };
      stops.push(stop);
      return {
        initialPromptId: 'opening',
        push: (text) => {
          record.pushes.push(text);
          wake();
          return `push-${record.pushes.length}`;
        },
        end: stop,
        abort: stop,
        events: events(),
      };
    },
  };
  return { provider, queries, stopAll: () => stops.forEach((stop) => stop()) };
}

async function withLoop(
  { provider, queries, stopAll }: ReturnType<typeof fakeProvider>,
  during: (until: (holds: () => boolean) => Promise<void>) => Promise<void>,
): Promise<void> {
  const controller = new AbortController();
  const loop = runPollLoop({
    provider: provider as never,
    providerName: 'claude',
    cwd: '/tmp',
    signal: controller.signal,
    worktreeBaseline: null,
  });
  try {
    await during(async (holds) => {
      const deadline = Date.now() + 12_000;
      while (!holds()) {
        if (Date.now() > deadline) throw new Error(`never happened: ${JSON.stringify(queries)}`);
        await Bun.sleep(10);
      }
    });
  } finally {
    controller.abort();
    // The signal reaches a query the loop opened, not one a retry did.
    stopAll();
    await loop;
  }
}

it.each<[Failure, string, 'result' | 'settled']>([
  ['crash', '/plant-report beans', 'result'],
  ['crash', 'Order the bean seeds.', 'settled'],
  ['overload', '/plant-report beans', 'result'],
  ['limit', '/plant-report beans', 'result'],
  ['limit', 'Order the bean seeds.', 'result'],
  ['stale', 'Order the bean seeds.', 'result'],
  ['too-long', 'Order the bean seeds.', 'result'],
  ['system_error', 'Order the bean seeds.', 'result'],
  ['idle_timeout', 'Order the bean seeds.', 'result'],
])(
  'on a %s, does not run the answered "%s" again, and answers the message that failed',
  async (failure, opening, answeredBy) => {
    const fake = fakeProvider(failure, ['push'], { settles: answeredBy === 'settled' });
    await withLoop(fake, async (until) => {
      insertChat('opening', opening);
      await until(() => ackOf('opening') === 'completed');
      insertChat('second', 'And the tomatoes?');
      await until(() => ackOf('second') === 'completed');
    });
    const [, ...later] = fake.queries;
    expect(later).toEqual([
      { prompt: expect.stringContaining('And the tomatoes?'), pushes: [], continuation: 'session-1' },
    ]);
    expect(later[0].prompt).not.toContain(opening);
    expect(chats()).toBe(2);
  },
  25_000,
);

it.each<Failure>(['crash', 'limit', 'stale'])(
  'on a second %s, in the retry that answered the request, goes on from that retry with the next message only',
  async (failure) => {
    const fake = fakeProvider(failure, ['opening', 'push']);
    await withLoop(fake, async (until) => {
      insertChat('opening', 'Order the bean seeds.');
      await until(() => fake.queries.length === 2 && ackOf('opening') === 'completed');
      insertChat('second', 'And the tomatoes?');
      await until(() => ackOf('second') === 'completed');
    });
    expect(fake.queries.map((q) => q.prompt.includes('Order the bean seeds.'))).toEqual([true, true, false]);
    expect(fake.queries[2].prompt).toContain('And the tomatoes?');
    expect(fake.queries[2].continuation).toBe('session-2');
  },
  25_000,
);

it('starts nothing when the provider fails with every message answered', async () => {
  const fake = fakeProvider('crash', ['idle']);
  await withLoop(fake, async (until) => {
    insertChat('opening', 'Order the bean seeds.');
    await until(() => ackOf('opening') === 'completed');
    await Bun.sleep(1_500);
  });
  expect(fake.queries).toHaveLength(1);
  expect(chats()).toBe(1);
}, 15_000);

it.each(['work_log', 'task_list', 'chat-sdk'])(
  'runs a request again in full when its turn failed after only a %s row',
  async (wrote) => {
    const fake = fakeProvider('crash', ['opening'], { wrote });
    await withLoop(fake, async (until) => {
      insertChat('opening', 'Order the bean seeds.');
      await until(() => ackOf('opening') === 'completed');
    });
    expect(fake.queries).toHaveLength(2);
    expect(fake.queries[1].prompt).toContain('Order the bean seeds.');
  },
  15_000,
);

it('runs a request again in full when its turn ended without the reply and the nudge for it failed', async () => {
  const fake = fakeProvider('crash', ['push'], { silent: true });
  await withLoop(fake, async (until) => {
    insertChat('opening', 'Order the bean seeds.');
    await until(() => chats() === 1);
  });
  expect(fake.queries[0].pushes).toEqual([expect.stringContaining('Your reply has not been delivered')]);
  expect(fake.queries[1].prompt).toContain('Order the bean seeds.');
}, 15_000);

it('runs a request again in full when only a message from another channel got its reply', async () => {
  const fake = fakeProvider('crash', [], { answersOnly: 'chan-2' });
  await withLoop(fake, async (until) => {
    insertChat('opening', 'Order the bean seeds.');
    await until(() => fake.queries.length === 1);
    insertChat('second', 'And the tomatoes?', 'chan-2');
    await until(() => fake.queries.length === 2);
  });
  expect(fake.queries[1].prompt).toContain('Order the bean seeds.');
}, 15_000);
