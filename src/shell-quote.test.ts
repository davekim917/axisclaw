import { describe, expect, it } from 'vitest';

import { shellQuote } from './shell-quote.js';

describe('shellQuote', () => {
  it('printed commands survive a copy-paste for any valid path', () => {
    // A pasted command must keep each value one argument, never read as an option.
    expect(shellQuote('src/host-sweep.ts')).toBe('src/host-sweep.ts');
    expect(shellQuote('a file.md')).toBe("'a file.md'");
    expect(shellQuote("it's.md")).toBe(`'it'\\''s.md'`);
    expect(shellQuote('line\nbreak.md')).toBe("'line\nbreak.md'");
    expect(shellQuote('--not-a-flag.md')).toBe("'--not-a-flag.md'");
    expect(shellQuote('-dash.md')).toBe("'-dash.md'");
    expect(shellQuote('naïve.md')).toBe("'naïve.md'");
    expect(shellQuote('')).toBe("''");
    expect(shellQuote('a;rm -rf /.md')).toBe("'a;rm -rf /.md'");
  });
});
