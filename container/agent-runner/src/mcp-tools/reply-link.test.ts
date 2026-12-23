import { afterEach, beforeEach, expect, it } from 'bun:test';

import { getPendingMessages, markProcessing } from '../db/messages-in.js';
import { setCurrentReplyRoute } from '../db/session-state.js';
import { getInboundDb, getOutboundDb } from '../mailbox/sqlite/connection.js';
import { clearStaleProcessingAcks } from '../modules/mailbox/container-state.js';
import { closeSessionDb, initTestSessionDb } from '../modules/mailbox/testing.js';
import { sendMessage } from './core.js';
import { askUserQuestion, sendCard } from './interactive.js';
import { requestChoice } from './request-choice.js';

beforeEach(() => {
  initTestSessionDb();
  process.env.NANOCLAW_OUTCOME_REPORTING = '1';
  getInboundDb().exec(`
    CREATE TABLE IF NOT EXISTS session_routing (id INTEGER PRIMARY KEY, channel_type TEXT, platform_id TEXT, thread_id TEXT);
    INSERT INTO session_routing VALUES (1, 'slack', 'slack:C0GARDEN', 'slack:C0GARDEN:100.1');
    INSERT INTO messages_in (id, kind, timestamp, status, trigger, content)
      VALUES ('asked', 'chat', '2026-01-05T12:00:00.000Z', 'pending', 1, '{"sender":"Rae Doe","text":"which bed is dry?"}')`);
  setCurrentReplyRoute({ inReplyTo: 'asked', platformId: 'slack:C0GARDEN', threadId: 'slack:C0GARDEN:100.1' });
});

afterEach(() => {
  delete process.env.NANOCLAW_OUTCOME_REPORTING;
  closeSessionDb();
});

const card = { root: 'c', elements: { c: { type: 'Card', props: { title: 'Beds' }, children: [] } } };

it.each([
  ['send_card', [], () => sendCard.handler({ spec: card, fallbackText: 'Beds' })],
  ['ask_user_question', ['asked'], () => askUserQuestion.handler({ title: 'Beds', question: 'Water it?', options: ['Yes'], timeout: 1 })],
  ['request_choice', [], () => requestChoice.handler({ title: 'Beds', question: 'Which?', options: [{ label: 'A', value: 'a' }] })],
])('a turn that dies after a progress note is run again; after %s, %j is', async (_tool, runAgain, post) => {
  const rows = () => getOutboundDb().prepare('SELECT kind FROM messages_out ORDER BY seq').all().length;
  const afterDeath = () => {
    clearStaleProcessingAcks();
    return getPendingMessages().map((m) => m.id);
  };
  markProcessing(['asked']);
  await sendMessage.handler({ text: 'Checking the beds', purpose: 'progress' });
  expect(afterDeath()).toEqual(['asked']);

  markProcessing(['asked']);
  // A card waits for the host's answer, and there is no host here: go on once its row is written.
  void Promise.resolve(post()).catch(() => undefined);
  const deadline = Date.now() + 5_000;
  while (rows() < 2 && Date.now() < deadline) await Bun.sleep(10);
  expect(rows()).toBe(2);
  expect(afterDeath()).toEqual(runAgain);
}, 15_000);
