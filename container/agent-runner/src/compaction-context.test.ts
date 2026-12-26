import { afterEach, beforeEach, expect, it } from 'bun:test';

import { compactionReminder, compactionRestore, compactionTexts, textWithinBytes } from './compaction-context.js';
import { getAgentMailbox } from './mailbox/index.js';
import { getInboundDb } from './mailbox/sqlite/connection.js';
import { closeSessionDb, initTestSessionDb } from './modules/mailbox/testing.js';
import { TASK_LIST_STATE_KEY, taskListReminder, type TaskListState } from './task-list.js';

const savedTaskList = process.env.NANOCLAW_TASK_LIST;

beforeEach(() => {
  initTestSessionDb();
  process.env.NANOCLAW_TASK_LIST = '1';
  getInboundDb().exec(
    `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
     VALUES ('garden', 'Garden', 'channel', 'discord', 'chan-1', NULL), ('shed', 'Shed', 'channel', 'discord', 'chan-2', NULL)`,
  );
});

afterEach(() => {
  closeSessionDb();
  if (savedTaskList === undefined) delete process.env.NANOCLAW_TASK_LIST;
  else process.env.NANOCLAW_TASK_LIST = savedTaskList;
});

it('says a task list it cannot read is missing, and still names the destinations', () => {
  getAgentMailbox().operations.setState(TASK_LIST_STATE_KEY, '{"version":1,"items":[');
  const restored = compactionRestore('claude').parts.map((part) => part(10_000));
  for (const text of [restored.join('\n'), compactionReminder()]) {
    expect(text).toContain('you have 2 destinations (garden, shed)');
    expect(text).toContain('could not be read');
  }
});

it('keeps a text inside a byte limit when its characters take more than one byte, and the running task in it', () => {
  const waiting = Array.from({ length: 30 }, () => ({ text: '漢'.repeat(300), status: 'pending' }));
  const list = { title: 'Spring', items: [{ text: 'Paint the shed', status: 'in_progress' }, ...waiting] };
  const part = (maxChars: number) => taskListReminder(list as unknown as TaskListState, maxChars) ?? '';
  const text = textWithinBytes(part, 10_000);
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(10_000);
  expect(text).toContain('Paint the shed');
  expect(textWithinBytes(part, 100_000)).toBe(part(100_000));
});

it('keeps the running task and the omission note inside the byte limit when wide items come before narrow ones', () => {
  const pending = (text: string, length: number) => Array.from({ length }, () => ({ text: text.repeat(300), status: 'pending' }));
  const items = [{ text: 'Paint the shed', status: 'in_progress' }, ...pending('漢', 12), ...pending('a', 17)];
  const text = textWithinBytes(
    (maxChars) => taskListReminder({ title: 'Spring', items } as unknown as TaskListState, maxChars) ?? '',
    10_000,
  );
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(10_000);
  expect(text).toContain('Paint the shed');
  expect(text).toMatch(/more open items did not fit here/);
});

it('cuts a long destination roster to the byte limit and says how many it left out', () => {
  const insert = getInboundDb().prepare(
    `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
     VALUES (?, 'Plot', 'channel', 'discord', ?, NULL)`,
  );
  for (let i = 0; i < 200; i++) insert.run(`${'庭'.repeat(40)}-${i}`, `plot-${i}`);
  const text = textWithinBytes(compactionTexts().destinations, 10_000);
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(10_000);
  expect(text).toContain('you have 202 destinations');
  expect(text).toMatch(/ and \d+ more, left out here\)/);
});
