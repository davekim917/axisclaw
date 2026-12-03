import { describe, expect, it } from 'vitest';

import { settingsWishes, wishFlags } from './settings-wish.js';

const flagsFor = (said: string, final = true, agentName = 'Atlas') =>
  settingsWishes(said, final, agentName).map(wishFlags);

describe('settingsWishes', () => {
  it.each([
    ['Switch to extra high effort.', ['-e xhigh']],
    ['can you go x high effort for this?', ['-e xhigh']],
    ['use maximum effort.', ['-e max']],
    ['Set the effort to medium.', ['-e medium']],
    ['bump it up to high effort.', ['-e high']],
    ['turn the effort down to low.', ['-e low']],
    ['switch the model to sonnet.', ['-m sonnet']],
    ['Use opus five five.', ['-m opus55']],
    ['use sonnet 5.5 please.', ['-m sonnet55']],
    ['use opus four point six.', ['-m opus46']],
    ['use GPT 6.1 sol.', ['-m gpt6.1-sol']],
    ['go back to the default model.', ["-m ''"]],
    ['reset the effort.', ["-e ''"]],
    ['go back to the default settings.', ["-m '' -e ''"]],
    ['Use max effort and redo the summary.', ['-e max']],
    ['Atlas, switch to opus at max effort, then rerun it.', ['-m opus', '-e max']],
    ['Atlas switch to opus and use max effort.', ['-m opus', '-e max']],
    ["okay let's use max effort.", ['-e max']],
    ['please go ahead and switch to sonnet.', ['-m sonnet']],
  ])('reads "%s" as the flags %j', (said, flags) => {
    expect(flagsFor(said)).toEqual(flags);
  });

  it.each([
    ['a model the parser has no alias for, which it then refuses', 'use opus 4.5.', ['-m opus4.5']],
    ['a model no provider has', 'switch to gemini.', []],
    ['a negated switch', "Don't switch to max effort.", []],
    ['a question about a switch', 'did you switch to max effort?', []],
    ['a question whether to switch', 'do we need to switch to max effort?', []],
    ['a mention that asks nothing', 'high effort is expensive.', []],
    ['an effort level without the word effort', 'switch to max.', []],
    ['a family word that names no model', 'use a haiku here.', []],
    ['a statement of what people use', 'we use opus for code review.', []],
    ['a statement of what others run', 'they run sonnet in prod.', []],
    ['the caller about themselves', 'let me try haiku.', []],
    ['a statement of an effort used', 'we use max reasoning there.', []],
  ])('reads %s as no switch it can make: "%s"', (_name, said, flags) => {
    expect(flagsFor(said)).toEqual(flags);
  });

  it.each([
    ['a model that may still get its version', 'use opus five', [], ['-m opus5']],
    ['a version that may still get its point', 'use opus 5', [], ['-m opus5']],
    ['a version ended by a dot that may be a decimal point', 'use opus 5.', [], ['-m opus5']],
    ['a word that has not finished arriving', 'use max effort and', [], ['-e max']],
    ['a switch with a whole word after it', 'use max effort and redo', ['-e max'], ['-e max']],
  ])('holds %s until a word follows or the turn ends: "%s"', (_name, said, midTurn, atTurnEnd) => {
    expect([flagsFor(said, false), flagsFor(said, true)]).toEqual([midTurn, atTurnEnd]);
  });
});
