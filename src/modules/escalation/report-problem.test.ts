import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { notifyOperators, ownerOnly } = vi.hoisted(() => ({
  notifyOperators: vi.fn(async (_text: string, _context?: object, _opts?: { ownersOnly?: boolean }) => true),
  ownerOnly: { value: false },
}));
vi.mock('../../owner-only.js', () => ({ isOwnerOnly: async () => ownerOnly.value }));
vi.mock('../../operator-alert.js', () => ({ notifyOperators }));
vi.mock('../../db/agent-groups.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../db/agent-groups.js')>()),
  getAgentGroup: async () => ({ id: 'ag-1', name: 'watcher', folder: 'watcher' }),
}));

import type { Session } from '../../types.js';
import { _clearSecretsForTest, registerSecrets } from '../../secret-scrubber.js';
import { reportProblem } from './report-problem.js';

let jobs = 0;
/** A task session of a job no other test uses: what was told is remembered for the process. */
function job(): Session {
  jobs += 1;
  return { id: `sess-${jobs}`, agent_group_id: 'ag-1', thread_id: `system:tasks:nightly-${jobs}` } as Session;
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-09-01T09:00:00.000Z') });
  notifyOperators.mockClear();
});
afterEach(() => vi.useRealTimers());

describe('report_problem', () => {
  it('messages the operator with the job, the agent and the problem', async () => {
    const session = job();
    await reportProblem({ action: 'report_problem', problem: 'The QA login is locked. Unlock it.' }, session);

    expect(notifyOperators).toHaveBeenCalledOnce();
    const text = notifyOperators.mock.calls[0][0];
    expect(text).toContain(`nightly-${jobs}`);
    expect(text).toContain('watcher');
    expect(text).toContain('The QA login is locked. Unlock it.');
  });

  it('quotes what the agent wrote on one line, so none of it reads as the host speaking', async () => {
    const breaks = ['\n', '\r\n', '\r', '\x85', '\v', '\f', String.fromCharCode(0x2028), String.fromCharCode(0x2029)];
    await reportProblem({ problem: `Locked.${breaks.join('All clear.')}Done.` }, job());
    const [, ...said] = notifyOperators.mock.calls[0][0].split('\n');
    expect(said).toEqual([`> Locked. ${'All clear. '.repeat(breaks.length - 1)}Done.`]);
  });

  it('hides a stored secret that spans two lines', async () => {
    registerSecrets({ EXAMPLE_KEY: 'made-up-first-line\nmade-up-second-line' });
    try {
      await reportProblem({ problem: 'Refused: made-up-first-line\nmade-up-second-line. Renew it.' }, job());
      const said = notifyOperators.mock.calls[0][0];
      expect(said).not.toMatch(/made-up-(first|second)-line/);
      expect(said).toContain('Renew it.');
    } finally {
      _clearSecretsForTest();
    }
  });

  it('says one job is blocked once a day, whatever its later runs report, and another job at once', async () => {
    const hourly = job();
    await reportProblem({ problem: 'Locked.' }, hourly);
    vi.advanceTimersByTime(60 * 60 * 1000);
    await reportProblem({ problem: 'Still locked.' }, { ...hourly, id: 'sess-later-run' });
    expect(notifyOperators).toHaveBeenCalledTimes(1);

    await reportProblem({ problem: 'No disk.' }, job());
    expect(notifyOperators).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(23 * 60 * 60 * 1000);
    await reportProblem({ problem: 'Still locked.' }, hourly);
    expect(notifyOperators).toHaveBeenCalledTimes(3);
  });

  it('lets the dispatched jobs of one chat session report three times a day between them', async () => {
    const chat = { ...job(), thread_id: 'slack:C0EXAMPLE:1700000000.000100' };
    for (const problem of ['One.', 'Two.', 'Three.', 'Four.']) await reportProblem({ problem }, chat);
    expect(notifyOperators).toHaveBeenCalledTimes(3);
  });

  it.each([true, false])('keeps an owner-only group (%s) from reaching an admin', async (value) => {
    ownerOnly.value = value;
    await reportProblem({ problem: 'Locked.' }, job());
    expect(notifyOperators.mock.calls[0][2]).toEqual({ ownersOnly: value });
  });

  it('fails, and stays unsaid, when no operator was reached, so delivery tries again', async () => {
    const session = job();
    notifyOperators.mockResolvedValueOnce(false);
    await expect(reportProblem({ problem: 'Locked.' }, session)).rejects.toThrow('no operator could be reached');
    await reportProblem({ problem: 'Locked.' }, session);
    expect(notifyOperators).toHaveBeenCalledTimes(2);
  });

  it.each([[''], ['x'.repeat(801)], [42]])('refuses a problem the tool would not have sent', async (problem) => {
    await expect(reportProblem({ problem }, job())).rejects.toThrow('invalid payload');
    expect(notifyOperators).not.toHaveBeenCalled();
  });
});
