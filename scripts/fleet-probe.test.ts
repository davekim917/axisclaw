import { describe, expect, it } from 'vitest';

import { exitCodeFor } from './fleet-probe.js';

describe('exitCodeFor', () => {
  it.each([
    ['a passing verdict', { pass: true }, 0],
    ['a failing verdict', { pass: false }, 1],
    ['a probe that could not run', { pass: false, error: 'no agent group' }, 2],
    ['an all-groups run that passed', { state: 'pass', results: [] }, 0],
    ['an all-groups run that failed', { state: 'fail', results: [] }, 1],
    ['an all-groups run with no test groups', { state: 'no-test-groups', results: [] }, 2],
  ])('%s', (_name, data, code) => {
    expect(exitCodeFor({ id: 'r', ok: true, data })).toBe(code);
  });

  it('exits 2 when the host refused the command', () => {
    expect(exitCodeFor({ id: 'r', ok: false, error: { code: 'invalid-args', message: 'bad' } })).toBe(2);
  });
});
