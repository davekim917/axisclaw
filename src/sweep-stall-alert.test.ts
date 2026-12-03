import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./log.js', () => ({
  log: { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined },
}));
const h = vi.hoisted(() => ({
  sent: [] as Array<{ title: string; dmOnly?: boolean }>,
  answers: [] as number[],
  hold: null as null | Promise<void>,
}));
vi.mock('./notify-owner.js', () => ({
  notifyOwner: async (opts: { title: string; dmOnly?: boolean }) => {
    if (h.hold) await h.hold;
    h.sent.push({ title: opts.title, dmOnly: opts.dmOnly });
    const code = h.answers.shift() ?? 0;
    return { code, message: code ? 'slack down' : 'delivered' };
  },
}));

import { syncStalledDutyPages } from './sweep-stall-alert.js';

const titles = (): string[] => h.sent.map((s) => s.title);

beforeEach(() => {
  h.sent.length = 0;
  h.answers = [];
  h.hold = null;
});

const m = (...entries: Array<[string, number]>): Map<string, number> => new Map(entries);
const none = m();

describe('syncStalledDutyPages', () => {
  it("pages the owner's DM for each stuck duty and session once, and again after it finished and stuck again", async () => {
    await syncStalledDutyPages(m(['duty-a', 1]), m(['sess-1', 1], ['sess-2', 1]));
    await syncStalledDutyPages(m(['duty-a', 1]), m(['sess-1', 1], ['sess-2', 1]));
    await syncStalledDutyPages(none, m(['sess-2', 1]));
    await syncStalledDutyPages(none, m(['sess-1', 3], ['sess-2', 1]));

    expect(titles()).toEqual([
      'Host sweep stalled on duty-a',
      'Host sweep stalled on session sess-1',
      'Host sweep stalled on session sess-2',
      'Host sweep stalled on session sess-1',
    ]);
    expect(h.sent.every((s) => s.dmOnly === true)).toBe(true);
    await syncStalledDutyPages(none, none);
  });

  it('pages a new stall of the same duty even when no call saw it finish in between', async () => {
    await syncStalledDutyPages(m(['duty-d', 4]), none);
    await syncStalledDutyPages(m(['duty-d', 6]), none);
    expect(titles()).toEqual(['Host sweep stalled on duty-d', 'Host sweep stalled on duty-d']);
    await syncStalledDutyPages(none, none);
  });

  it('sends a page that did not deliver again on the next call', async () => {
    h.answers = [1];
    await syncStalledDutyPages(m(['duty-b', 1]), none);
    await syncStalledDutyPages(m(['duty-b', 1]), none);
    await syncStalledDutyPages(m(['duty-b', 1]), none);
    expect(titles()).toEqual(['Host sweep stalled on duty-b', 'Host sweep stalled on duty-b']);
    await syncStalledDutyPages(none, none);
  });
});
