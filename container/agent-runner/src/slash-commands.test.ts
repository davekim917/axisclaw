import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';

import { getContinuation, setContinuation } from './db/session-state.js';
import { getUndeliveredMessages } from './db/messages-out.js';
import { getInboundDb, getOutboundDb } from './mailbox/sqlite/connection.js';
import { queueWorkContinuation } from './modules/mailbox/index.js';
import { closeSessionDb, initTestSessionDb } from './modules/mailbox/testing.js';
import { runPollLoop } from './poll-loop.js';
import type { AgentQuery, ProviderEvent, QueryInput } from './providers/types.js';
import { _setCurlForTesting } from './upload-trace.js';

beforeAll(() => _setCurlForTesting(() => ({ ok: true, out: '{"error":"unauthorized"}\n401' })));
afterAll(() => _setCurlForTesting());
beforeEach(() => {
  initTestSessionDb();
  getInboundDb().exec(
    `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
     VALUES ('garden', 'Garden', 'channel', 'discord', 'garden', NULL), ('shed', 'Shed', 'channel', 'discord', 'shed', NULL)`,
  );
});
afterEach(() => closeSessionDb());

function insertChat(id: string, text: string, { trigger = 1, room = 'garden' } = {}): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, content, trigger)
       VALUES (?, 'chat', ?, 'pending', ?, 'discord', ?, ?)`,
    )
    .run(id, new Date().toISOString(), room, JSON.stringify({ sender: 'Rae', senderId: 'person-1', text }), trigger);
}
function insertTogether(messages: Record<string, string>): void {
  getInboundDb().transaction(() => {
    for (const [id, text] of Object.entries(messages)) insertChat(id, text);
  })();
}

const posted = () =>
  getUndeliveredMessages()
    .filter((m) => m.kind === 'chat')
    .map((m) => `${m.platform_id}: ${JSON.parse(m.content).text}`);
const ackOf = (id: string) =>
  (
    getOutboundDb().prepare('SELECT status FROM processing_ack WHERE message_id = ?').get(id) as {
      status: string;
    } | null
  )?.status;

async function until(what: string, holds: () => boolean): Promise<void> {
  const deadline = Date.now() + 8_000;
  while (!holds()) {
    if (Date.now() > deadline) throw new Error(`never happened: ${what}`);
    await Bun.sleep(10);
  }
}

/** Each prompt is a turn of its own, announced by one `init` for them all; a turn that names seeds lasts until `finish`. */
async function withLoop(
  during: (run: { asked: string[]; aborted: () => boolean; finish: () => void }) => Promise<void>,
): Promise<void> {
  const asked: string[] = [];
  let aborted = false;
  let finish = () => {};
  const provider = {
    supportsNativeSlashCommands: true,
    registerMemorySessionHook: () => {},
    isSessionInvalid: () => false,
    query: ({ prompt }: QueryInput): AgentQuery => {
      const queue: Array<{ id: string; text: string }> = [];
      let ended = false;
      let wake = () => {};
      const push = (text: string) => {
        const id = `prompt-${asked.push(text)}`;
        queue.push({ id, text });
        wake();
        return id;
      };
      const initialPromptId = push(prompt);
      let stopped = false;
      async function* events(): AsyncGenerator<ProviderEvent> {
        yield { type: 'init', continuation: `session-${asked.length}` };
        for (;;) {
          while (queue.length === 0) {
            if (ended) return;
            await new Promise<void>((resolve) => (wake = resolve));
          }
          const { id, text } = queue.shift()!;
          if (text.includes('seeds')) await new Promise<void>((resolve) => (finish = resolve));
          if (stopped) return;
          yield { type: 'result', text: `<message to="here">answer ${id}</message>`, answeredPrompts: [id] };
        }
      }
      return {
        initialPromptId,
        push,
        hasQueuedWork: () => queue.length > 0,
        end: () => {
          ended = true;
          wake();
        },
        abort: () => {
          aborted = stopped = ended = true;
          finish();
          wake();
        },
        events: events(),
      };
    },
  };
  const controller = new AbortController();
  const loop = runPollLoop({
    provider: provider as never,
    providerName: 'claude',
    cwd: '/tmp',
    signal: controller.signal,
    worktreeBaseline: null,
  });
  try {
    await during({ asked, aborted: () => aborted, finish: () => finish() });
  } finally {
    controller.abort();
    await loop;
  }
}

describe('a slash command sent while the agent is working', () => {
  it.each(['/cost', '/plant-report beans only'])(
    'waits for the turn, then opens a query of its own when it is %s',
    async (command) => {
      await withLoop(async ({ asked, aborted, finish }) => {
        insertChat('work', 'Order the seeds.');
        await until('the work starts', () => asked.length === 1);
        insertChat('command', command, { room: 'shed' });
        await Bun.sleep(1_500);
        expect([aborted(), asked.length, ackOf('work')]).toEqual([false, 1, 'processing']);
        finish();
        await until('the command is answered', () => ackOf('command') === 'completed');
        expect(ackOf('work')).toBe('completed');
        expect([aborted(), asked[1]]).toEqual([false, command]);
        expect(posted()).toEqual(['garden: answer prompt-1', 'shed: answer prompt-2']);
      });
    },
    20_000,
  );

  it('waits for the messages sent with it, and goes before queued work', async () => {
    await withLoop(async ({ asked, finish }) => {
      insertChat('work', 'Order the seeds.');
      await until('the work starts', () => asked.length === 1);
      queueWorkContinuation('Label the trays.');
      insertTogether({ first: '/cost', plain: 'Which seeds are late?', second: '/plant-report' });
      await until('the message is handed over', () => asked.length === 2);
      finish();
      await until('the work is done', () => ackOf('work') === 'completed');
      // The provider now runs the message without a new `init`, so the query looks idle.
      await Bun.sleep(1_500);
      expect([asked.length, ackOf('plain')]).toEqual([2, 'processing']);
      finish();
      await until('all are handed over', () => asked.length === 5);
      expect(asked[1]).toContain('Which seeds are late?');
      expect(asked.slice(2, 4)).toEqual(['/cost', '/plant-report']);
      expect(asked[4]).toContain('Label the trays.');
    });
  }, 20_000);

  it('reads a message that opens with a file path as a message', async () => {
    await withLoop(async ({ asked, aborted }) => {
      insertChat('work', 'Order the seeds.');
      await until('the work starts', () => asked.length === 1);
      insertChat('path', '/workspace/agent/beds.csv is the right file');
      await until('the message is handed over', () => asked.length === 2);
      expect(aborted()).toBe(false);
      expect(asked[1]).toMatch(
        /<message [^>]*sender="Rae"[^>]*>\/workspace\/agent\/beds\.csv is the right file<\/message>/,
      );
    });
  }, 20_000);

  it.each([
    ['/clear', 'garden: Session cleared.'],
    ['/kill', 'garden: Stopped by Rae.'],
  ])(
    'stops the work at once when it is %s',
    async (command, answer) => {
      await withLoop(async ({ asked, aborted }) => {
        insertChat('work', 'Order the seeds.');
        await until('the work starts', () => asked.length === 1);
        insertChat('command', command);
        await until('the command is answered', () => posted().length > 0);
        expect([aborted(), posted(), asked.length]).toEqual([true, [answer], 1]);
      });
    },
    20_000,
  );

  it('uploads the trace once the work is done', async () => {
    await withLoop(async ({ asked, aborted, finish }) => {
      insertChat('work', 'Order the seeds.');
      await until('the work starts', () => asked.length === 1);
      insertChat('command', '/upload-trace');
      await Bun.sleep(1_500);
      expect([aborted(), posted()]).toEqual([false, []]);
      finish();
      await until('the upload is answered', () => ackOf('command') === 'completed');
      expect([ackOf('work'), aborted(), asked.length, posted().length]).toEqual(['completed', false, 1, 2]);
    });
  }, 20_000);
});

it('takes commands and messages that waited over a restart one turn at a time', async () => {
  insertTogether({ first: '/cost', plain: 'Which beds are dry?', second: '/plant-report' });
  const waiting: Array<Array<string | undefined>> = [];
  await withLoop(async ({ asked }) => {
    for (const turn of [1, 2, 3]) {
      await until(`turn ${turn}`, () => asked.length === turn);
      waiting.push(['plain', 'first', 'second'].map(ackOf));
    }
    await until('the last is done', () => ackOf('second') === 'completed');
    expect(asked[0]).toContain('Which beds are dry?');
    expect(asked[0]).not.toContain('/cost');
    expect(asked.slice(1)).toEqual(['/cost', '/plant-report']);
  });
  expect(waiting.map((acks) => acks.slice(waiting.indexOf(acks) + 1))).toEqual([
    [undefined, undefined],
    [undefined],
    [],
  ]);
  expect(posted()).toEqual([1, 2, 3].map((n) => `garden: answer prompt-${n}`));
}, 20_000);

it('leaves nothing behind when the restart note is a command and a message waits', async () => {
  insertTogether({ plain: 'Which beds are dry?', note: '/plant-report' });
  getInboundDb().exec("UPDATE messages_in SET on_wake = 1 WHERE id = 'note'");
  await withLoop(async () => {
    await until('both are done', () => ackOf('plain') === 'completed' && ackOf('note') === 'completed');
  });
}, 20_000);

it.each(['/clear', '/upload-trace'])(
  'leaves %s to the agent it was sent to',
  async (command) => {
    setContinuation('claude', 'session-before');
    insertChat('for-the-peer', `@peer-agent ${command}`, { trigger: 0 });
    insertChat('work', 'Which beds are dry?');
    await withLoop(async ({ asked }) => {
      await until('the question is answered', () => ackOf('work') === 'completed');
      expect(asked[0]).toMatch(
        new RegExp(`<thread_context.*@peer-agent ${command}.*</thread_context>.*Which beds`, 's'),
      );
      expect(posted()).toEqual(['garden: answer prompt-1']);
      expect(getContinuation('claude')).toBe('session-1');
    });
  },
  20_000,
);
