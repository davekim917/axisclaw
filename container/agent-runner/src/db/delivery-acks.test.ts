import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import * as mailbox from '../modules/mailbox/index.js';
import { getInboundDb } from '../mailbox/sqlite/connection.js';
import { closeSessionDb, initTestSessionDb } from '../modules/mailbox/testing.js';
import { awaitDeliveryAck, awaitGateAnswer } from './delivery-acks.js';
import { getPendingMessages } from './messages-in.js';

beforeEach(() => {
  initTestSessionDb();
});
afterEach(() => closeSessionDb());

const APPROVED = { status: 'delivered', gate_receipt: 'gate-v1:fixture' } as mailbox.DeliveredRow;

/** A read that returns the approval only after `readMs`, as a read held behind the host's write lock does. */
function slowRead(readMs: number) {
  return spyOn(mailbox, 'readDeliveredRow').mockImplementation(() => {
    const until = Date.now() + readMs;
    while (Date.now() < until) {
      // The read outlasts the deadline.
    }
    return APPROVED;
  });
}

describe('awaitGateAnswer: one deadline, kept where the answer is read', () => {
  let spy: ReturnType<typeof spyOn> | undefined;
  afterEach(() => spy?.mockRestore());

  it.each([
    ['an approval read before the deadline is the answer', 0, 'delivered'],
    ['an approval whose read finishes after the deadline is a timeout', 120, null],
  ])('%s', async (_what, readMs, expected) => {
    spy = slowRead(readMs);
    const ack = await awaitGateAnswer('gate-fixture', Date.now() + 60);
    expect(ack?.status ?? null).toBe(expected);
  });

  it('an ordinary delivery ack keeps a row read past its timeout', async () => {
    spy = slowRead(120);
    expect((await awaitDeliveryAck('msg-fixture', 60))?.status).toBe('delivered');
  });
});

describe('awaitDeliveryAck and the host wake about the same failure', () => {
  it.each([
    ['a failure the tool reports is never told by the wake', 'failed', 'failed', []],
    ['a verdict the tool stopped waiting for is told by the wake', null, null, ['delivery-failed-sent']],
  ])('%s', async (_what, verdict, reported, pendingAfter) => {
    const pending = () => getPendingMessages().map((m) => m.id);
    getInboundDb().exec(`INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, content)
      VALUES ('delivery-failed-sent', 2, 'chat', '2026-01-05T12:00:00.000Z', 'pending', 1, '{"sender":"system","senderId":"system"}')`);

    const waiting = awaitDeliveryAck('sent', 400);
    expect(pending()).toEqual([]);
    if (verdict) {
      getInboundDb()
        .prepare("INSERT INTO delivered (message_out_id, status, delivered_at) VALUES ('sent', ?, '')")
        .run(verdict);
    }

    expect((await waiting)?.status ?? null).toBe(reported);
    expect(pending()).toEqual(pendingAfter);
  });
});
