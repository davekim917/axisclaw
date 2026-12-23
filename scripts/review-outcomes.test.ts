import fs from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { allowSubprocess, enforceHermeticity } from '../src/test-hermeticity.js';

import {
  combineMergedPrSlices,
  computeMergedSearchSlices,
  extractFixesPrNumbers,
  fetchMergedPRs,
  filesOverlap,
  findFollowUp,
  findRevert,
  globsForRiskHigh,
  hasFixesPrLine,
  isFixTitle,
  isoWeekDateRange,
  isoWeekKey,
  isRevertOf,
  matchesAnyGlob,
  stripFencedAndCommented,
  type PullRequestData,
  verifyMergedPrTotalCount,
} from './review-outcomes.js';

enforceHermeticity();
allowSubprocess(['gh']);

function pr(overrides: Partial<PullRequestData> & { number: number }): PullRequestData {
  return {
    title: `pr #${overrides.number}`,
    body: '',
    mergedAt: '2026-09-01T00:00:00Z',
    files: [],
    baseRefName: 'main',
    ...overrides,
  };
}

describe('globsForRiskHigh', () => {
  const rule = (globs: unknown) => [{ 'changed-files': [{ 'any-glob-to-any-file': globs }] }];

  it('reads a glob list under risk:high', () => {
    expect(globsForRiskHigh({ 'risk:high': rule(['src/guard/**', 'src/router.ts']) })).toEqual([
      'src/guard/**',
      'src/router.ts',
    ]);
  });

  it('reads a bare string as one glob', () => {
    expect(globsForRiskHigh({ 'risk:high': rule('docs/**') })).toEqual(['docs/**']);
  });

  it('throws on a missing risk:high key', () => {
    expect(() => globsForRiskHigh({})).toThrow(/must be exactly/);
  });

  it('throws on a shape the labeler ANDs across two rules', () => {
    expect(() => globsForRiskHigh({ 'risk:high': [...rule(['a']), ...rule(['b'])] })).toThrow(/must be exactly/);
  });
});

describe('matchesAnyGlob', () => {
  const RISK_GLOBS = ['src/guard/**', 'src/router.ts', '.github/**', 'src/**/*guard*.ts', 'src/db/migrations/**'];

  it('matches a file under a directory glob', () => {
    expect(matchesAnyGlob('src/guard/index.ts', RISK_GLOBS)).toBe(true);
  });

  it('matches an exact-path glob', () => {
    expect(matchesAnyGlob('src/router.ts', RISK_GLOBS)).toBe(true);
  });

  it('matches a dotdir glob literally, not via wildcard dot handling', () => {
    expect(matchesAnyGlob('.github/workflows/ci.yml', RISK_GLOBS)).toBe(true);
  });

  it('matches a *guard* filename at depth', () => {
    expect(matchesAnyGlob('src/modules/self-mod/guard.ts', RISK_GLOBS)).toBe(true);
  });

  it('does not match an unrelated file', () => {
    expect(matchesAnyGlob('docs/readme.md', RISK_GLOBS)).toBe(false);
  });
});

describe('isFixTitle and a single Fixes-PR line', () => {
  it('matches conventional fix titles, case-insensitively', () => {
    expect(isFixTitle('fix(runner): foo')).toBe(true);
    expect(isFixTitle('Fix: bar')).toBe(true);
    expect(isFixTitle('fix!: breaking')).toBe(true);
    expect(isFixTitle('feat(x): not a fix')).toBe(false);
  });

  it('extracts the number from a Fixes-PR line', () => {
    expect(extractFixesPrNumbers('body text\nFixes-PR: #605\nmore text')).toEqual([605]);
  });

  it('is case-insensitive on the line and the value', () => {
    expect(extractFixesPrNumbers('fixes-pr: #12')).toEqual([12]);
  });

  it('returns no number for Fixes-PR: none', () => {
    expect(extractFixesPrNumbers('Fixes-PR: none')).toEqual([]);
  });

  it('returns no number when the line is absent', () => {
    expect(extractFixesPrNumbers('nothing here')).toEqual([]);
  });

  // Real body from davekim917/nanoclaw #642.
  it('matches a real Fixes-PR trailer', () => {
    const body = 'some text\n\nFixes-PR: #605\n\nhttps://claude.ai/code/session_x\n';
    expect(extractFixesPrNumbers(body)).toEqual([605]);
  });
});

describe('filesOverlap', () => {
  it('is true when any file is shared', () => {
    expect(filesOverlap(['a.ts', 'b.ts'], ['b.ts', 'c.ts'])).toBe(true);
  });

  it('is false with no shared files', () => {
    expect(filesOverlap(['a.ts'], ['b.ts'])).toBe(false);
  });

  it.each(['src/upstream-ratchet.json', 'pnpm-lock.yaml', 'container/agent-runner/bun.lock'])(
    'ignores %s, which tools regenerate as a side effect',
    (generated) => {
      expect(filesOverlap(['a.ts', generated], ['b.ts', generated])).toBe(false);
      expect(filesOverlap(['a.ts', generated], ['a.ts', generated])).toBe(true);
    },
  );

  it('is false when either side is empty', () => {
    expect(filesOverlap([], ['a.ts'])).toBe(false);
    expect(filesOverlap(['a.ts'], [])).toBe(false);
  });
});

describe('isRevertOf', () => {
  const target = pr({ number: 608, title: 'runner: end a task stream after its result' });

  it('matches a GitHub-template revert title', () => {
    const candidate = pr({ number: 610, title: 'Revert "runner: end a task stream after its result"' });
    expect(isRevertOf(candidate, target)).toBe(true);
  });

  // Real case: davekim917/nanoclaw #610 reverting #608 — title is the repo's own
  // conventional-commit form, not GitHub's `Revert "..."` template.
  it("matches this repo's real revert-title convention", () => {
    const candidate = pr({
      number: 610,
      title: 'revert(runner): back out ending a task stream after its result (#608)',
    });
    expect(isRevertOf(candidate, target)).toBe(true);
  });

  it('matches via a body line naming the PR, without a matching title', () => {
    const candidate = pr({ number: 611, title: 'chore: cleanup', body: 'Reverts #608 because it broke prod.' });
    expect(isRevertOf(candidate, target)).toBe(true);
  });

  // Real body text from #610: "This reverts #608 (merge `6b56f8a26`) ..."
  it('matches "This reverts #N" with text after the number reference', () => {
    const candidate = pr({
      number: 610,
      title: 'chore: rollback',
      body: 'This reverts #608 (merge `6b56f8a26`), which was never deployed.',
    });
    expect(isRevertOf(candidate, target)).toBe(true);
  });

  it('matches GitHub\'s default "This reverts pull request #N." body', () => {
    const candidate = pr({ number: 610, title: 'Revert "something else"', body: 'This reverts pull request #608.' });
    expect(isRevertOf(candidate, target)).toBe(true);
  });

  it('does not match a revert of a different PR number', () => {
    const candidate = pr({ number: 611, title: 'revert(x): back out #999', body: 'Reverts #999' });
    expect(isRevertOf(candidate, target)).toBe(false);
  });

  it('does not match an unrelated PR', () => {
    const candidate = pr({ number: 611, title: 'feat: add a thing', body: 'no relation' });
    expect(isRevertOf(candidate, target)).toBe(false);
  });
});

describe('findFollowUp', () => {
  const candidate = pr({ number: 500, files: ['src/a.ts', 'src/b.ts'] });

  it('prefers a Fixes-PR link over an overlapping fix title', () => {
    const linked = pr({ number: 501, body: 'Fixes-PR: #500', files: [] });
    const overlap = pr({ number: 502, title: 'fix: patch a', files: ['src/a.ts'] });
    expect(findFollowUp(candidate, [overlap, linked])).toEqual({ kind: 'link', prNumber: 501 });
  });

  it('falls back to file overlap when no link exists', () => {
    const overlap = pr({ number: 502, title: 'fix: patch a', files: ['src/a.ts', 'src/z.ts'] });
    expect(findFollowUp(candidate, [overlap])).toEqual({ kind: 'overlap', prNumber: 502 });
  });

  it('requires a fix title for the overlap fallback, not just shared files', () => {
    const notAFix = pr({ number: 502, title: 'feat: extend a', files: ['src/a.ts'] });
    expect(findFollowUp(candidate, [notAFix])).toEqual({ kind: 'none', prNumber: null });
  });

  it('requires shared files for the overlap fallback, not just a fix title', () => {
    const unrelatedFix = pr({ number: 502, title: 'fix: patch something else', files: ['src/z.ts'] });
    expect(findFollowUp(candidate, [unrelatedFix])).toEqual({ kind: 'none', prNumber: null });
  });

  it('returns none when nothing matches', () => {
    expect(findFollowUp(candidate, [])).toEqual({ kind: 'none', prNumber: null });
  });
});

describe('findRevert', () => {
  it('finds a revert PR among later PRs', () => {
    const target = pr({ number: 608 });
    const later = [pr({ number: 609, title: 'feat: unrelated' }), pr({ number: 610, title: 'revert: back out #608' })];
    expect(findRevert(target, later)).toBe(610);
  });

  it('returns null when nothing reverts it', () => {
    const target = pr({ number: 608 });
    expect(findRevert(target, [pr({ number: 609, title: 'feat: unrelated' })])).toBeNull();
  });
});

describe('isoWeekKey', () => {
  it('computes the ISO week for a known date', () => {
    expect(isoWeekKey('2026-09-10T12:00:00Z')).toBe('2026-W37');
  });

  it('handles a year boundary (ISO week can belong to the adjacent year)', () => {
    // 2025-01-01 falls in ISO week 1 of 2025, not week 53 of 2024, per the
    // calendar-year-of-the-fixed-anchor-weekday rule isoWeekKey implements.
    expect(isoWeekKey('2025-01-01T00:00:00Z')).toBe('2025-W01');
  });
});

describe('hasFixesPrLine', () => {
  it('is true for a linked Fixes-PR line', () => {
    expect(hasFixesPrLine('body\nFixes-PR: #10\nmore')).toBe(true);
  });

  it('is true for Fixes-PR: none — the convention was followed, even though there is no link', () => {
    expect(hasFixesPrLine('Fixes-PR: none')).toBe(true);
  });

  it('is false when the trailer is absent entirely', () => {
    expect(hasFixesPrLine('nothing here')).toBe(false);
  });

  it('counts a contradictory declaration as convention use, which extractFixesPrNumbers credits nothing', () => {
    for (const body of ['Fixes-PR: none #2', 'Fixes-PR: none\nFixes-PR: #2']) {
      expect(hasFixesPrLine(body)).toBe(true);
      expect(extractFixesPrNumbers(body)).toEqual([]);
    }
  });
});

describe('isoWeekDateRange', () => {
  it('round-trips with isoWeekKey for a known week', () => {
    const { startIso, endIso } = isoWeekDateRange('2026-W37');
    expect(startIso).toBe('2026-09-07T00:00:00.000Z');
    expect(endIso).toBe('2026-09-13T23:59:59.999Z');
    expect(isoWeekKey(startIso)).toBe('2026-W37');
    expect(isoWeekKey(endIso)).toBe('2026-W37');
  });

  it('round-trips across a year boundary (week 1 starts in the prior calendar year)', () => {
    const { startIso, endIso } = isoWeekDateRange('2025-W01');
    expect(startIso).toBe('2024-12-30T00:00:00.000Z');
    expect(endIso).toBe('2025-01-05T23:59:59.999Z');
    expect(isoWeekKey(startIso)).toBe('2025-W01');
    expect(isoWeekKey(endIso)).toBe('2025-W01');
  });

  it('throws on an invalid week key', () => {
    expect(() => isoWeekDateRange('garbage')).toThrow(/invalid ISO week key/);
  });
});

describe('computeMergedSearchSlices — P2, per-ISO-week GitHub search slicing', () => {
  it('covers the window exactly: no gap, no overlap, and the partial first and last weeks are truncated to the bounds', () => {
    // Spans a partial W37, a whole W38, and a partial W39 (W37: Sep 7-13, W38: Sep
    // 14-20, W39: Sep 21-27 — from the isoWeekDateRange tests above).
    const sinceIso = '2026-09-08T12:00:00.000Z';
    const untilIso = '2026-09-22T06:00:00.000Z';
    const slices = computeMergedSearchSlices(sinceIso, untilIso);
    expect(slices).toEqual([
      { startIso: '2026-09-08T12:00:00.000Z', endIso: '2026-09-13T23:59:59.999Z' },
      { startIso: '2026-09-14T00:00:00.000Z', endIso: '2026-09-20T23:59:59.999Z' },
      { startIso: '2026-09-21T00:00:00.000Z', endIso: '2026-09-22T06:00:00.000Z' },
    ]);
    // No gap, no overlap: each slice after the first starts exactly 1ms after the
    // previous one ends.
    for (let i = 1; i < slices.length; i += 1) {
      const previousEndMs = new Date(slices[i - 1]!.endIso).getTime();
      const thisStartMs = new Date(slices[i]!.startIso).getTime();
      expect(thisStartMs).toBe(previousEndMs + 1);
    }
    expect(slices[0]!.startIso).toBe(sinceIso); // partial first week, truncated to the request
    expect(slices[slices.length - 1]!.endIso).toBe(untilIso); // partial last week, truncated to the request
  });

  it('returns exactly one slice when since and until fall in the same ISO week', () => {
    const slices = computeMergedSearchSlices('2026-09-09T00:00:00.000Z', '2026-09-11T00:00:00.000Z');
    expect(slices).toEqual([{ startIso: '2026-09-09T00:00:00.000Z', endIso: '2026-09-11T00:00:00.000Z' }]);
  });

  it('returns no slices when until precedes since', () => {
    expect(computeMergedSearchSlices('2026-09-11T00:00:00.000Z', '2026-09-09T00:00:00.000Z')).toEqual([]);
  });
});

describe('combineMergedPrSlices — P2, de-dup and fail-on-cap', () => {
  it('de-duplicates a PR that appears in two slices (a mergedAt exactly on a boundary), counting it once', () => {
    const boundaryPr = pr({ number: 42, mergedAt: '2026-09-13T23:59:59.000Z' });
    const result = combineMergedPrSlices([
      { slice: { startIso: '2026-09-07T00:00:00.000Z', endIso: '2026-09-13T23:59:59.999Z' }, prs: [boundaryPr] },
      { slice: { startIso: '2026-09-14T00:00:00.000Z', endIso: '2026-09-20T23:59:59.999Z' }, prs: [boundaryPr] },
    ]);
    expect(result.filter((p) => p.number === 42)).toHaveLength(1);
  });

  it('merges distinct PRs across slices with no loss', () => {
    const result = combineMergedPrSlices([
      { slice: { startIso: 'a', endIso: 'b' }, prs: [pr({ number: 1 }), pr({ number: 2 })] },
      { slice: { startIso: 'c', endIso: 'd' }, prs: [pr({ number: 3 })] },
    ]);
    expect(result.map((p) => p.number).sort((a, b) => a - b)).toEqual([1, 2, 3]);
  });

  it('fails loudly — throws, never truncates silently — when a single slice returns >=1,000 rows', () => {
    const capped = Array.from({ length: 1000 }, (_, i) => pr({ number: i + 1 }));
    expect(() =>
      combineMergedPrSlices([
        { slice: { startIso: '2026-09-07T00:00:00.000Z', endIso: '2026-09-13T23:59:59.999Z' }, prs: capped },
      ]),
    ).toThrow(/1,000|1000/);
  });

  it('does not throw for a slice just under the cap (999 rows)', () => {
    const almostCapped = Array.from({ length: 999 }, (_, i) => pr({ number: i + 1 }));
    expect(() =>
      combineMergedPrSlices([
        { slice: { startIso: '2026-09-07T00:00:00.000Z', endIso: '2026-09-13T23:59:59.999Z' }, prs: almostCapped },
      ]),
    ).not.toThrow();
  });
});

describe('verifyMergedPrTotalCount — P3 #2 (#706 round 4), search total_count cross-check', () => {
  // A malformed or unparsed `merged:` search bound doesn't error — it silently returns a
  // valid-looking but wrong result set, no slice ever near combineMergedPrSlices' >=1000
  // cap. `fetchTotal`/`wait` are stubbed here exactly so these cases never shell out to
  // `gh` or actually pause wall-clock time (see the function's own doc comment).
  const window = { repo: 'owner/repo', sinceIso: '2026-09-07T00:00:00.000Z', untilIso: '2026-09-13T23:59:59.999Z' };

  it('passes when the first read already matches the combined count — no wait, no retry', () => {
    let calls = 0;
    const fetchTotal = (): number => {
      calls += 1;
      return 45;
    };
    const wait = vi.fn();
    expect(() => verifyMergedPrTotalCount(45, window, fetchTotal, wait)).not.toThrow();
    expect(calls).toBe(1);
    expect(wait).not.toHaveBeenCalled();
  });

  it('retries once after a mismatch, and passes when the retry clears it (search-index lag on a just-completed merge)', () => {
    const totals = [44, 45]; // first read misses the just-merged PR; retry catches up
    let calls = 0;
    const fetchTotal = (): number => totals[calls++]!;
    const wait = vi.fn();
    expect(() => verifyMergedPrTotalCount(45, window, fetchTotal, wait)).not.toThrow();
    expect(calls).toBe(2);
    expect(wait).toHaveBeenCalledTimes(1);
    expect(wait).toHaveBeenCalledWith(expect.any(Number));
  });

  it('throws, naming both the combined count and the search total, when the mismatch persists past the retry', () => {
    const fetchTotal = (): number => 47; // never agrees with the combined count below
    const wait = vi.fn();
    expect(() => verifyMergedPrTotalCount(45, window, fetchTotal, wait)).toThrow(
      /45 unique pull request.*47|47.*45 unique pull request/s,
    );
    expect(wait).toHaveBeenCalledTimes(1); // one retry attempted before giving up, never more
  });
});

describe('stripFencedAndCommented', () => {
  it('leaves plain text untouched', () => {
    expect(stripFencedAndCommented('plain\nFixes-PR: #605\nmore')).toBe('plain\nFixes-PR: #605\nmore');
  });

  it('drops a fenced code block entirely, including any Fixes-PR line inside it', () => {
    const out = stripFencedAndCommented('before\n```\nFixes-PR: #605\n```\nafter');
    expect(out).not.toContain('Fixes-PR');
    expect(out).toContain('before');
    expect(out).toContain('after');
  });

  it('drops an HTML comment entirely', () => {
    const out = stripFencedAndCommented('before\n<!-- Fixes-PR: #605 -->\nafter');
    expect(out).not.toContain('Fixes-PR');
  });

  it('runs an unclosed fence to the end of the body', () => {
    const out = stripFencedAndCommented('kept\n```\nFixes-PR: #605\nstill inside, never closed');
    expect(out).not.toContain('Fixes-PR');
    expect(out).toContain('kept');
  });
});

describe('extractFixesPrNumbers — P3', () => {
  it('extracts multiple numbers from one line', () => {
    expect(extractFixesPrNumbers('Fixes-PR: #605, #620')).toEqual([605, 620]);
  });

  it('extracts numbers from separate Fixes-PR lines', () => {
    expect(extractFixesPrNumbers('Fixes-PR: #605\nsome text\nFixes-PR: #620')).toEqual([605, 620]);
  });

  it('ignores a cross-repo owner/repo#N reference', () => {
    expect(extractFixesPrNumbers('Fixes-PR: nanocoai/nanoclaw#605')).toEqual([]);
  });

  it('ignores an "(upstream ...)" parenthetical', () => {
    expect(extractFixesPrNumbers('Fixes-PR: none (upstream #605 already covers this)')).toEqual([]);
  });

  it('credits nothing when none and a number both appear on the same line', () => {
    expect(extractFixesPrNumbers('Fixes-PR: none #2')).toEqual([]);
  });

  it('credits nothing when none and a number appear on separate lines', () => {
    expect(extractFixesPrNumbers('Fixes-PR: none\nFixes-PR: #2')).toEqual([]);
  });

  it('strips a Fixes-PR line inside a fenced code block before reading the rest', () => {
    expect(extractFixesPrNumbers('before\n```\nFixes-PR: #605\n```\nFixes-PR: #620')).toEqual([620]);
  });

  it('strips a Fixes-PR line inside an HTML comment before reading the rest', () => {
    expect(extractFixesPrNumbers('<!-- Fixes-PR: #605 -->\nFixes-PR: #620')).toEqual([620]);
  });
});

// #653 is the PR that originally shipped this file — its own body quotes another PR's
// revert-shaped title and refers to a real revert in prose, mid-sentence. These are its
// EXACT lines (gh pr view 653 --json body), never a paraphrase — the false positive
// depends on precisely where each line starts.
describe('isRevertOf — #653 false-positive regression (P2 #3)', () => {
  it('does not read a quoted revert title or descriptive prose as a revert declaration', () => {
    const target = pr({ number: 608, title: 'runner: end a task stream after its result' });
    const candidate = pr({
      number: 653,
      title: 'feat(scripts): review-outcomes, the risk-based review measurement query',
      body: [
        "- **Revert matching** — I had to generalize this beyond the literal brief. This repo's real",
        '  revert PRs don\'t follow GitHub\'s auto-revert template (`Revert "..."` title, "This',
        '  reverts pull request #N." body); e.g. #610 reverting #608 is titled',
        '  `revert(runner): back out ending a task stream after its result (#608)` — the same',
        '  conventional-commit prefix `FIX_TITLE_RE` uses for fixes. So the title rule is',
        '',
        '  extraction, fix-title/overlap matching, revert matching including the real #610 shape,',
        '',
        'class is consistent with the one real revert in the window (#610 reverting #608) — #608',
      ].join('\n'),
    });
    expect(isRevertOf(candidate, target)).toBe(false);
  });
});

describe('fetchMergedPRs', () => {
  afterEach(() => vi.unstubAllEnvs());

  /** Puts a `gh` on PATH that answers the PR list, one PR's file pages and the search count. */
  function fakeGh(answers: { list: unknown[]; filePages: unknown[][]; total: number }): void {
    const bin = globalThis.uniqueTmpRoot('review-outcomes-gh');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'list'), JSON.stringify(answers.list));
    fs.writeFileSync(path.join(bin, 'files'), JSON.stringify(answers.filePages));
    fs.writeFileSync(path.join(bin, 'total'), String(answers.total));
    const script = `#!/bin/sh
case "$*" in
  "pr list "*) cat "${bin}/list" ;;
  "api repos/example/repo/pulls/2/files "*) cat "${bin}/files" ;;
  *search/issues*) cat "${bin}/total" ;;
  *) echo "unexpected gh $*" >&2; exit 1 ;;
esac
`;
    fs.writeFileSync(path.join(bin, 'gh'), script, { mode: 0o755 });
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
  }

  const raw = { title: 't', body: null, mergedAt: '2026-09-02T00:00:00Z', baseRefName: 'main' };

  it('reads every file of a PR whose listed files GitHub cut short', () => {
    fakeGh({
      list: [
        { ...raw, number: 1, changedFiles: 1, files: [{ path: 'a.ts' }] },
        { ...raw, number: 2, changedFiles: 3, files: [{ path: 'b.ts' }] },
      ],
      filePages: [[{ filename: 'b.ts' }, { filename: 'c.ts' }], [{ filename: 'd.ts' }]],
      total: 2,
    });
    const prs = fetchMergedPRs('example/repo', '2026-09-01T00:00:00Z', '2026-09-03T00:00:00Z');
    expect(prs.map(({ number, body, files }) => ({ number, body, files }))).toEqual([
      { number: 1, body: '', files: ['a.ts'] },
      { number: 2, body: '', files: ['b.ts', 'c.ts', 'd.ts'] },
    ]);
  });
});
