import { afterEach, beforeEach, expect, it } from 'bun:test';

import { getPendingMessages, markProcessing } from '../db/messages-in.js';
import { getInboundDb, getOutboundDb } from '../mailbox/sqlite/connection.js';
import { closeSessionDb, initTestSessionDb } from '../modules/mailbox/testing.js';
import { formatMessages } from '../formatter.js';
import { runPollLoop } from '../poll-loop.js';
import { MockProvider } from '../providers/mock.js';
import type { AgentQuery, ProviderEvent, QueryInput } from '../providers/types.js';
import { askUserQuestion } from './interactive.js';

beforeEach(() => {
  initTestSessionDb();
  getInboundDb().exec(
    `CREATE TABLE IF NOT EXISTS session_routing (id INTEGER PRIMARY KEY, channel_type TEXT, platform_id TEXT, thread_id TEXT);
     INSERT INTO session_routing VALUES (1, 'slack', 'slack:C0GARDEN', NULL)`,
  );
});
afterEach(() => closeSessionDb());

/** The two rows the host writes for a click: its recall, then the answer. */
function click(questionId: string, dueInMs: number): void {
  const now = new Date().toISOString();
  const due = new Date(Date.now() + dueInMs).toISOString();
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, process_after, trigger, content)
       VALUES ('recall-qr-1', 'system', ?, 'pending', ?, 0, '{"subtype":"recall_context","text":"beds"}')`,
    )
    .run(now, due);
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, process_after, trigger, platform_id, channel_type, content)
       VALUES ('qr-1', 'chat', ?, 'pending', ?, 1, 'ag-beds', 'agent', ?)`,
    )
    .run(
      now,
      due,
      JSON.stringify({
        type: 'question_response',
        questionId,
        selectedOption: 'yes',
        text: 'question_response question_id=q title=Water%20the%20beds question=Now%3F value=yes',
        sender: 'system',
        senderId: 'system',
        origin: 'host',
      }),
    );
}

async function ask(timeout: number) {
  const answer = askUserQuestion.handler({ title: 'Water the beds', question: 'Now?', options: ['Yes'], timeout });
  let id: string | undefined;
  while (!id) {
    id = (getOutboundDb().prepare('SELECT id FROM messages_out').get() as { id: string } | null)?.id;
    await Bun.sleep(5);
  }
  return { id, answer };
}

it('gives the click to the call that waits for it, and to nobody else', async () => {
  const { id, answer } = await ask(5);
  click(id, 2_500);
  expect((await answer).content).toEqual([{ type: 'text', text: 'yes' }]);
  await Bun.sleep(3_000);
  expect(getPendingMessages()).toEqual([]);
}, 15_000);

it('starts one turn for a click made after the container died, with the request and the question it answers', async () => {
  getInboundDb().exec(
    `INSERT INTO messages_in (id, kind, timestamp, status, trigger, content)
     VALUES ('recall-asked', 'system', '2026-01-05T12:00:00.000Z', 'pending', 0, '{"subtype":"recall_context","text":"beds"}'),
            ('asked', 'chat', '2026-01-05T12:00:00.000Z', 'pending', 1, '{"sender":"Rae","text":"Look after the garden."}')`,
  );
  markProcessing(['asked']);
  click('q-of-the-dead-call', 0);
  const queries: Array<{ prompt: string; pushes: string[] }> = [];
  const controller = new AbortController();
  const provider = Object.assign(new MockProvider(), {
    query: ({ prompt }: QueryInput): AgentQuery => {
      const record = { prompt, pushes: [] as string[] };
      queries.push(record);
      let stop = () => {};
      const stopped = new Promise<void>((resolve) => (stop = resolve));
      async function* events(): AsyncGenerator<ProviderEvent> {
        yield { type: 'init', continuation: 'fresh' };
        yield { type: 'result', text: '<internal>done</internal>' };
        await stopped;
      }
      return { push: (text) => void record.pushes.push(text), end: stop, abort: stop, events: events() };
    },
  });
  const loop = runPollLoop({
    provider,
    providerName: 'mock',
    cwd: '/tmp',
    signal: controller.signal,
    worktreeBaseline: null,
  });
  await Bun.sleep(3_000);
  controller.abort();
  await loop;
  expect(queries).toHaveLength(1);
  expect(queries[0].pushes).toEqual([]);
  expect(queries[0].prompt).toContain('Look after the garden.');
  expect(queries[0].prompt).toContain('title=Water%20the%20beds question=Now%3F value=yes');
  expect(getPendingMessages()).toEqual([]);
}, 15_000);

it('gives a click after the wait ended to the agent as a message', async () => {
  const { id, answer } = await ask(1);
  expect(await answer).toMatchObject({
    isError: true,
    content: [{ text: expect.stringContaining('arrives as a "question_response" message') }],
  });
  click(id, 0);
  expect(formatMessages(getPendingMessages())).toMatch(/origin="host".*question=Now%3F value=yes/s);
}, 15_000);
