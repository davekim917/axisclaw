import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  RECONCILE_LEDGER_ACTOR,
  _resetReconcileStateForTesting,
  decideReconcile,
  ledgerLine,
  parseGitHubRefs,
  reconcileMergedClaims,
  refKey,
  type GitHubRef,
  type RefLookup,
  type RefState,
} from './reconcile.js';

const REPO = 'org-a/repo-a';
const NOW = Date.parse('2026-08-22T19:00:00Z');

function root(claims: Record<string, unknown>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claims-reconcile-'));
  const claimsDir = path.join(dir, 'wg-a', 'claims');
  fs.mkdirSync(claimsDir, { recursive: true });
  for (const [slug, body] of Object.entries(claims)) {
    fs.writeFileSync(path.join(claimsDir, `${slug}.json`), JSON.stringify(body, null, 2));
  }
  return dir;
}

function claim(extra: Record<string, unknown> = {}) {
  return {
    owner: 'agent-a',
    session_id: 'abcdef123456',
    claimed_at: '2026-08-21T02:00:00Z',
    ttl_hours: 4,
    note: 'widget seam',
    thread_id: 'slack:chan-1:1700000000.100006',
    ...extra,
  };
}

const claimsDirOf = (dir: string) => path.join(dir, 'wg-a', 'claims');
const exists = (dir: string, slug: string) => fs.existsSync(path.join(claimsDirOf(dir), `${slug}.json`));
const ledger = (dir: string) =>
  fs
    .readFileSync(path.join(claimsDirOf(dir), 'ledger.ndjson'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Record<string, unknown>);

/** Every ref answers from this table; anything missing is `absent` (a 404). */
function lookupFrom(table: Record<number, RefState | RefLookup>) {
  return vi.fn(async (ref: GitHubRef): Promise<RefLookup> => {
    const hit = table[ref.number];
    if (!hit) return { state: 'absent' };
    return typeof hit === 'string' ? { state: hit } : hit;
  });
}

function deps(dir: string, table: Record<number, RefState | RefLookup>, over = {}) {
  return {
    root: dir,
    enabled: true,
    defaultRepo: () => REPO,
    lookup: lookupFrom(table),
    ...over,
  };
}

beforeEach(() => _resetReconcileStateForTesting());
afterEach(() => vi.restoreAllMocks());

describe('parseGitHubRefs', () => {
  it('reads the slug AND the note — neither alone is the whole claim', () => {
    // A parse that trusted either source alone would miss one.
    expect(parseGitHubRefs('gh-418', 'PR #412 looks ready', REPO).map(refKey)).toEqual([
      'org-a/repo-a#412',
      'org-a/repo-a#418',
    ]);
  });

  it('matches whole digit runs, so #4121 is never read as 412', () => {
    expect(parseGitHubRefs('', 'follow-up to #4121', REPO).map(refKey)).toEqual(['org-a/repo-a#4121']);
    expect(parseGitHubRefs('gh-4121', '', REPO).map(refKey)).toEqual(['org-a/repo-a#4121']);
  });

  it('takes a slug number only where the slug is naming a reference', () => {
    expect(parseGitHubRefs('proj-412-widget-labels', '', REPO).map(refKey)).toEqual(['org-a/repo-a#412']);
    expect(parseGitHubRefs('proj-gh-222-318-recount', '', REPO).map(refKey)).toEqual(['org-a/repo-a#222']);
    expect(parseGitHubRefs('proj-batch-pr405-fixes', '', REPO).map(refKey)).toEqual(['org-a/repo-a#405']);
    // A number buried in the name is part of the name; read as a reference it
    // would point at whatever unrelated PR or issue carries that number.
    expect(parseGitHubRefs('team-launch-notes-7700-x', '', REPO)).toEqual([]);
    expect(parseGitHubRefs('proj-summary-317', '', REPO)).toEqual([]);
    // Leading zero / single digit: #1 is a real merged PR in any active repo.
    expect(parseGitHubRefs('team-pr416-01-label-key', '', REPO).map(refKey)).toEqual(['org-a/repo-a#416']);
  });

  it('lets a reference name its own repository, and never double-counts it', () => {
    const refs = parseGitHubRefs('', 'see org-b/repo-b#42 and https://github.com/org-c/repo-c/pull/7', REPO);
    expect(refs.map(refKey)).toEqual(['org-c/repo-c#7', 'org-b/repo-b#42']);
    // 42 must NOT also register against the default repo.
    expect(refs.map(refKey)).not.toContain('org-a/repo-a#42');
  });

  it('yields nothing for bare numbers when no default repository is configured', () => {
    expect(parseGitHubRefs('gh-418', 'and #412', undefined)).toEqual([]);
    expect(parseGitHubRefs('gh-418', 'and org-b/repo-b#412', undefined).map(refKey)).toEqual(['org-b/repo-b#412']);
  });
});

describe('decideReconcile', () => {
  it('clears only on a verified merge', () => {
    expect(decideReconcile(['merged'])).toBe('clear');
    expect(decideReconcile(['closed'])).toBe('keep');
    expect(decideReconcile(['absent'])).toBe('keep');
    expect(decideReconcile([])).toBe('keep');
  });

  it('keeps a claim while anything it references is still open', () => {
    expect(decideReconcile(['merged', 'open'])).toBe('keep');
    expect(decideReconcile(['open'])).toBe('keep');
  });

  it('does not let a dead branch block a real merge', () => {
    expect(decideReconcile(['closed', 'merged'])).toBe('clear');
  });
});

describe('ledgerLine', () => {
  it('matches claim.sh ledger_append: key order, elisions, and pr as a number', () => {
    expect(
      ledgerLine({
        event: 'cleared_merged',
        slug: 'gh-418',
        owner: 'agent-a',
        by: RECONCILE_LEDGER_ACTOR,
        at: '2026-08-22T19:00:00.000Z',
        claimedAt: '2026-08-21T02:00:00Z',
        threadId: 'slack:chan-1:1',
        pr: 412,
        note: 'a note',
      }),
    ).toBe(
      '{"event":"cleared_merged","slug":"gh-418","owner":"agent-a","by":"host-claims-reconcile",' +
        '"at":"2026-08-22T19:00:00.000Z","claimed_at":"2026-08-21T02:00:00Z","thread_id":"slack:chan-1:1",' +
        '"pr":412,"note":"a note"}',
    );
  });

  it('elides the optional keys claim.sh elides, and keeps note last', () => {
    expect(ledgerLine({ event: 'cleared_merged', slug: 's', owner: 'o', by: 'b', at: 't', note: 'n' })).toBe(
      '{"event":"cleared_merged","slug":"s","owner":"o","by":"b","at":"t","note":"n"}',
    );
  });
});

describe('reconcileMergedClaims', () => {
  it('closes a claim whose PR merged — ledgers it, then deletes the file', async () => {
    const dir = root({
      'proj-412-widget-labels': claim({ status: 'parked', note: 'waiting on the operator: PR #412 ready' }),
    });

    const [outcome] = await reconcileMergedClaims(NOW, deps(dir, { 412: 'merged' }));

    expect(outcome).toMatchObject({ slug: 'proj-412-widget-labels', action: 'cleared', pr: 412, applied: true });
    // Closing is DELETING — a status flag would leave the row on the board.
    expect(exists(dir, 'proj-412-widget-labels')).toBe(false);
    expect(ledger(dir)).toEqual([
      {
        event: 'cleared_merged',
        slug: 'proj-412-widget-labels',
        owner: 'agent-a',
        by: RECONCILE_LEDGER_ACTOR,
        at: new Date(NOW).toISOString(),
        claimed_at: '2026-08-21T02:00:00Z',
        thread_id: 'slack:chan-1:1700000000.100006',
        pr: 412,
        note: 'waiting on the operator: PR #412 ready',
      },
    ]);
  });

  it('leaves a claim whose PR was closed WITHOUT merging', async () => {
    const dir = root({ 'gh-405': claim() });

    expect(await reconcileMergedClaims(NOW, deps(dir, { 405: 'closed' }))).toEqual([]);
    expect(exists(dir, 'gh-405')).toBe(true);
  });

  it('leaves every claim when GitHub errors — an outage must not empty the board', async () => {
    const dir = root({ 'gh-412': claim(), 'gh-418': claim({ note: 'PR #412 ready' }) });
    const lookup = vi.fn(async () => {
      throw new Error('GitHub returned 403 for org-a/repo-a#412');
    });

    expect(await reconcileMergedClaims(NOW, deps(dir, {}, { lookup }))).toEqual([]);
    expect(exists(dir, 'gh-412')).toBe(true);
    expect(exists(dir, 'gh-418')).toBe(true);
    expect(fs.existsSync(path.join(claimsDirOf(dir), 'ledger.ndjson'))).toBe(false);
  });

  it('does not read #4121 as a merged #412', async () => {
    const dir = root({ 'gh-4121': claim({ note: 'follow-up to #4121' }) });

    expect(await reconcileMergedClaims(NOW, deps(dir, { 412: 'merged' }))).toEqual([]);
    expect(exists(dir, 'gh-4121')).toBe(true);
  });

  it('keeps a claim whose issue a human reopened, however much merged around it', async () => {
    const dir = root({ 'gh-226': claim({ note: 'PR #220 merged too early; reopened' }) });

    expect(await reconcileMergedClaims(NOW, deps(dir, { 220: 'merged', 226: 'open' }))).toEqual([]);
    expect(exists(dir, 'gh-226')).toBe(true);
  });

  it('never touches a claim that references nothing, and never calls GitHub for it', async () => {
    const dir = root({ 'sample-without-numbers': claim({ note: 'no references here' }) });
    const d = deps(dir, { 1: 'merged' });

    expect(await reconcileMergedClaims(NOW, d)).toEqual([]);
    expect(d.lookup).not.toHaveBeenCalled();
    expect(exists(dir, 'sample-without-numbers')).toBe(true);
  });

  it('reports but does not delete in shadow mode', async () => {
    const dir = root({ 'gh-412': claim() });

    const [outcome] = await reconcileMergedClaims(NOW, deps(dir, { 412: 'merged' }, { enabled: false }));

    expect(outcome).toMatchObject({ action: 'cleared', applied: false });
    expect(exists(dir, 'gh-412')).toBe(true);
    expect(fs.existsSync(path.join(claimsDirOf(dir), 'ledger.ndjson'))).toBe(false);
  });

  it('records the most recent merge when several references landed', async () => {
    const dir = root({ 'gh-412': claim({ note: 'follows #390' }) });

    const [outcome] = await reconcileMergedClaims(
      NOW,
      deps(dir, {
        390: { state: 'merged', mergedAt: '2026-08-01T00:00:00Z' },
        412: { state: 'merged', mergedAt: '2026-08-22T17:00:00Z' },
      }),
    );

    expect(outcome.pr).toBe(412);
  });

  it('asks GitHub once per terminal reference, however many scans and claims share it', async () => {
    const dir = root({
      'gh-418': claim({ note: 'PR #412 ready' }),
      'gh-419': claim({ note: 'PR #412 ready too' }),
    });
    const d = deps(dir, { 412: 'merged' });

    await reconcileMergedClaims(NOW, d);

    // 412 merged (terminal, cached) + 418 and 419 absent (terminal, cached).
    expect(d.lookup.mock.calls.map(([r]) => r.number).sort()).toEqual([412, 418, 419]);
    d.lookup.mockClear();
    await reconcileMergedClaims(NOW, deps(dir, {}, { lookup: d.lookup }));
    expect(d.lookup).not.toHaveBeenCalled();
  });

  it('leaves the claim in place when the ledger append fails', async () => {
    const dir = root({ 'gh-412': claim() });
    // A read-only claims directory: `flock` cannot create its lock file.
    fs.chmodSync(claimsDirOf(dir), 0o500);
    try {
      const [outcome] = await reconcileMergedClaims(NOW, deps(dir, { 412: 'merged' }));
      expect(outcome).toMatchObject({ action: 'kept', reason: 'ledger-failed', applied: false });
      expect(exists(dir, 'gh-412')).toBe(true);
    } finally {
      fs.chmodSync(claimsDirOf(dir), 0o700);
    }
  });
});
