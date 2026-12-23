import fs from 'node:fs';
import path from 'node:path';

import { expect, it } from 'vitest';

import { answeredSinceDue, IS_ANSWER_SQL } from './sweep.js';

it('counts the same rows as an answer as the runner does', () => {
  const selection = path.resolve(
    import.meta.dirname,
    '../../../../container/agent-runner/src/modules/mailbox/selection.ts',
  );
  expect(fs.readFileSync(selection, 'utf8')).toContain(`const IS_ANSWER_SQL = "${IS_ANSWER_SQL}";`);
});

it.each([
  ['2026-01-05T12:00:00.400Z', true],
  ['2026-01-05T11:59:59.900Z', false],
])('for a row due at 12:00:00.900, a reply at %s answers it: %s', (repliedAt, answers) => {
  expect(answeredSinceDue(repliedAt, '2026-01-05T12:00:00.900Z')).toBe(answers);
});
