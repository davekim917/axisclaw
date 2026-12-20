import { describe, expect, it } from 'vitest';

import { parseFleetProbeArgs } from './fleet-probe.js';

describe('parseFleetProbeArgs', () => {
  it('takes one target and converts the timeout to milliseconds', () => {
    expect(parseFleetProbeArgs({ group: 'fleet-probe-codex', timeout: '90', 'expect-tool': 'schedule_wake' })).toEqual({
      group: 'fleet-probe-codex',
      all: false,
      timeoutMs: 90_000,
      expectTool: 'schedule_wake',
      expectModel: undefined,
      text: undefined,
    });
    expect(parseFleetProbeArgs({ all: true })).toMatchObject({ all: true, group: undefined, timeoutMs: 300_000 });
  });

  it.each([
    [{}, 'exactly one of --group'],
    [{ group: 'fleet-probe-a', all: true }, 'exactly one of --group'],
    [{ group: true }, '--group takes one non-empty value'],
    [{ all: true, timeout: '5' }, '--timeout is whole seconds'],
    [{ all: true, timeout: '1.5' }, '--timeout is whole seconds'],
  ])('refuses %j', (raw, message) => {
    expect(() => parseFleetProbeArgs(raw as Record<string, unknown>)).toThrow(message);
  });
});
