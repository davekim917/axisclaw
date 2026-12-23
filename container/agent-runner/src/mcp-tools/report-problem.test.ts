import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { getOutboundDb } from '../mailbox/sqlite/connection.js';
import { setChatLimit } from '../modules/mailbox/session-state.js';
import { closeSessionDb, initTestSessionDb } from '../modules/mailbox/testing.js';
import { reportProblem } from './report-problem.js';

const TASK = 'system:tasks:nightly-1';
const CHAT = '1700000000.000100';
let inbound: ReturnType<typeof initTestSessionDb>['inbound'];

function inSession(threadId: string): void {
  inbound.exec(`CREATE TABLE IF NOT EXISTS session_routing
    (id INTEGER PRIMARY KEY, channel_type TEXT, platform_id TEXT, thread_id TEXT)`);
  inbound.prepare('INSERT OR REPLACE INTO session_routing (id, thread_id) VALUES (1, ?)').run(threadId);
}

beforeEach(() => {
  ({ inbound } = initTestSessionDb());
  inSession(TASK);
});
afterEach(() => {
  closeSessionDb();
});

const outboundRows = () =>
  getOutboundDb().prepare('SELECT kind, content FROM messages_out').all() as Array<{ kind: string; content: string }>;

describe('report_problem', () => {
  test('writes one system row, which a muted task may still send', async () => {
    const result = await reportProblem.handler({ problem: '  The QA login is locked. Unlock it.  ' });

    expect(result.isError).toBeUndefined();
    const rows = outboundRows();
    expect(rows.map((row) => row.kind)).toEqual(['system']);
    expect(JSON.parse(rows[0]!.content)).toEqual({
      action: 'report_problem',
      problem: 'The QA login is locked. Unlock it.',
    });
  });

  test('is refused in a conversation, and allowed there to a muted task', async () => {
    inSession(CHAT);
    const refused = await reportProblem.handler({ problem: 'The QA login is locked.' });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toContain('say what is blocked here');
    expect(outboundRows()).toEqual([]);

    setChatLimit(0);
    expect((await reportProblem.handler({ problem: 'The QA login is locked.' })).isError).toBeUndefined();
    expect(outboundRows()).toHaveLength(1);
  });

  test.each([
    ['an empty problem', '   '],
    ['an overlong problem', 'x'.repeat(801)],
    ['a number', 42],
  ])('refuses %s and writes nothing', async (_name, problem) => {
    expect((await reportProblem.handler({ problem })).isError).toBe(true);
    expect(outboundRows()).toEqual([]);
  });
});
