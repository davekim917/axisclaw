import { afterEach, describe, expect, it, spyOn } from 'bun:test';

import * as mailbox from '../modules/mailbox/index.js';
import { awaitDeliveryAck, awaitGateAnswer } from './delivery-acks.js';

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
