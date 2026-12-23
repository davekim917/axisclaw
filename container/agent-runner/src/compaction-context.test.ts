import { afterEach, beforeEach, expect, it } from 'bun:test';

import { compactionReminder, compactionRestore } from './compaction-context.js';
import { getAgentMailbox } from './mailbox/index.js';
import { getInboundDb } from './mailbox/sqlite/connection.js';
import { closeSessionDb, initTestSessionDb } from './modules/mailbox/testing.js';
import { TASK_LIST_STATE_KEY } from './task-list.js';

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
