import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildNudgePrompt,
  isExplicitlyPaused,
  buildTakeoverPrompt,
  isHandedOffPark,
  isWaitingOnHuman,
  namedHuman,
  NUDGE_TASK_QUIET_ARGS,
  SELF_HEAL_COOLDOWN_MS,
  SELF_HEAL_SCAN_INTERVAL_MS,
  shouldSkipSelfHealScan,
  sweepClaimsSelfHeal,
  wiredCandidates,
  type SelfHealDeps,
  type SelfHealTaskInput,
} from './self-heal.js';
import { PARK_GRACE_MS, readClaims, resolveClaimsDir } from '../../claims-board.js';
import { readContainedFile } from '../../contained-fs.js';
import { closeDb, getRawDb, initTestDb } from '../../db/connection.js';
import { createAgentGroup, createSession, getDb, initMigratedTestDb } from '../../db/index.js';
import { log } from '../../log.js';
import { readLadder } from './ladder.js';

// Only needed by the one test that exercises the REAL createTask path; the rest
// inject a recording createTask and never reach dispatch.
vi.mock('../../cli/dispatch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../cli/dispatch.js')>()),
  dispatch: vi.fn(),
}));

// A call-through wrapper, not a stub: every test but one gets the real
// classifier untouched. The one exception (`hostile re-read handling` below)
// needs to swap a claim's file for something hostile in the instant between
// `readClaims` classifying it `stale` and self-heal's own re-read of the same
// slug — the same race an agent racing the sweep would exploit — and a plain
// import gives no hook to do that from inside a synchronous call.
vi.mock('../../claims-board.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../claims-board.js')>();
  return { ...actual, readClaims: vi.fn(actual.readClaims), resolveClaimsDir: vi.fn(actual.resolveClaimsDir) };
});

// Call-through, like the classifier above: only the link-swap case hooks it, to
// move `claims/` the instant after the host's read of a claim returns.
vi.mock('../../contained-fs.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contained-fs.js')>();
  return { ...actual, readContainedFile: vi.fn(actual.readContainedFile) };
});

// The routing-stamp rung reads a per-session inbound DB through the mailbox
// module's read-only session. Only the FILE is stubbed — the action still runs
// the module's real `getLatestTaskRoutingStamp` against an in-memory DB, so the
// production SQL is what these tests exercise, not a stub. `db: null` stands
// for "this session has no mailbox", which the seam answers as `undefined`.
const stamp = vi.hoisted(() => ({
  db: null as InstanceType<typeof Database> | null,
  // The options the probe threaded through, so a test can pin them. The read
  // funnel's defaults are the console fan-out's, not this caller's.
  lastOptions: undefined as unknown,
}));
vi.mock('../mailbox/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../mailbox/index.js')>();
  const { getLatestTaskRoutingStamp } = await import('../mailbox/ops/reads.js');
  return {
    ...actual,
    readSessionInbound: <T>(
      _location: unknown,
      action: (mailbox: { getLatestTaskRoutingStamp: (seriesId: string) => unknown }) => T,
      options?: unknown,
    ): T | undefined => {
      stamp.lastOptions = options;
      return stamp.db === null
        ? undefined
        : action({ getLatestTaskRoutingStamp: (seriesId: string) => getLatestTaskRoutingStamp(stamp.db!, seriesId) });
    },
  };
});

const HOUR = 60 * 60 * 1000;
const NOW = Date.parse('2026-08-20T12:00:00Z');

function root(claims: Record<string, unknown>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'self-heal-'));
  const claimsDir = path.join(dir, 'wg-a', 'claims');
  fs.mkdirSync(claimsDir, { recursive: true });
  for (const [slug, body] of Object.entries(claims)) {
    fs.writeFileSync(path.join(claimsDir, `${slug}.json`), JSON.stringify(body, null, 2));
  }
  return dir;
}

/** claimed `hoursAgo` with a 4h ttl — >6h ago is stale past the 2h grace. */
function claim(hoursAgo: number, extra: Record<string, unknown> = {}) {
  return {
    owner: 'ava',
    claimed_at: new Date(NOW - hoursAgo * HOUR).toISOString(),
    ttl_hours: 4,
    note: 'widget recount seam',
    thread_id: 'slack:C0AAA:1700000000.100001',
    ...extra,
  };
}

function readClaimFile(dir: string, slug: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(dir, 'wg-a', 'claims', `${slug}.json`), 'utf8')) as Record<
    string,
    unknown
  >;
}

function rung(slug: string) {
  return readLadder('wg-a', slug);
}

/** The claim may have been read and recorded, but no rung was spent on it. */
async function expectNoRung(slug: string): Promise<void> {
  const row = await rung(slug);
  expect({ ...row }).toMatchObject({ nudge_count: 0, nudged_at: null, exhausted_at: null, unresolved_at: null });
}

/**
 * Two delivered nudges, the second one cooldown before NOW, so the next scan at
 * NOW offers a takeover. The claim must already be stale two cooldowns ago.
 */
async function climbTwoNudges(dir: string): Promise<void> {
  for (const at of [NOW - 2 * SELF_HEAL_COOLDOWN_MS - 2000, NOW - SELF_HEAL_COOLDOWN_MS - 1000]) {
    expect(await sweepClaimsSelfHeal(at, deps(dir))).toMatchObject([{ action: 'nudge', applied: true }]);
  }
}

// Every scan reads and records the ladder in the central DB.
beforeEach(async () => {
  await initMigratedTestDb();
});

afterEach(async () => {
  await closeDb();
});

/** A board row in the state the prompt builders are asked about. */
const BOARD_CLAIM = {
  slug: 'seam',
  owner: 'ava',
  note: 'widget recount',
  threadId: 'slack:C0AAA:1',
  state: 'stale' as const,
  staleMs: 30 * HOUR,
  escalated: false,
};

const OWNER = { agentGroupId: 'ag-owner', messagingGroupId: 'mg-1', name: 'ava' };
const SIBLING = { agentGroupId: 'ag-sib', messagingGroupId: 'mg-1', name: 'sib' };

/** Fully resolvable targets + a recording createTask. Flags default to armed. */
function deps(dir: string, over: Partial<SelfHealDeps> = {}): SelfHealDeps & { sent: SelfHealTaskInput[] } {
  const sent: SelfHealTaskInput[] = [];
  return {
    root: dir,
    enabled: true,
    takeoverEnabled: true,
    resolveOwner: vi.fn(async () => OWNER),
    resolveSibling: vi.fn(async () => SIBLING),
    createTask: vi.fn(async (input: SelfHealTaskInput) => {
      sent.push(input);
      return true;
    }),
    resolveThreadUrl: vi.fn(async () => null),
    isOwnerLive: vi.fn(async () => false),
    sent,
    ...over,
  };
}

describe('exclusions — the claims self-heal must never touch', () => {
  it('never NUDGES a "waiting on <person>" claim — the ladder is not for human-blocked work', async () => {
    // 20h claimed on a 4h ttl: stale past grace, but 16h past due — inside the
    // PARK_GRACE_MS suppression window, so still silent.
    const dir = root({
      blocked: claim(20, { note: 'waiting on the owner: which OAuth flow for the retry path?' }),
    });
    const d = deps(dir);

    const outcomes = await sweepClaimsSelfHeal(NOW, d);

    expect(outcomes).toEqual([]);
    expect(d.sent).toEqual([]);
    await expectNoRung('blocked');
  });

  it('only anchors the exclusion at the start — prose that mentions waiting is not the discipline', () => {
    expect(isWaitingOnHuman('waiting on the owner: pick a flow')).toBe(true);
    expect(isWaitingOnHuman('  Waiting On Dana')).toBe(true);
    expect(isWaitingOnHuman('rewrote the parser while waiting on CI')).toBe(false);
  });

  it('never nudges a claim already parked WITH a handoff note, however far past PARK_GRACE_MS', async () => {
    const dir = root({
      handed: claim(80, {
        status: 'parked',
        parked_at: new Date(NOW - 40 * HOUR).toISOString(),
        note: 'not done: schema landed, handlers still TODO — start at src/widget/recount.ts',
      }),
    });
    const d = deps(dir);

    expect(await sweepClaimsSelfHeal(NOW, d)).toEqual([]);
    expect(d.sent).toEqual([]);
    await expectNoRung('handed');
  });

  it('never nudges an explicit operator pause, however old it becomes', async () => {
    const dir = root({
      held: claim(80, {
        status: 'paused',
        paused_at: new Date(NOW - 40 * HOUR).toISOString(),
        note: 'explicit operator hold; resume only on a new instruction',
      }),
    });
    const d = deps(dir);

    expect(await sweepClaimsSelfHeal(NOW, d)).toEqual([]);
    expect(d.sent).toEqual([]);
    expect(isExplicitlyPaused({ status: 'paused' })).toBe(true);
  });

  it('still nudges a park whose note says nothing — that is abandonment, not a handoff', async () => {
    const dir = root({
      dumped: claim(80, {
        status: 'parked',
        parked_at: new Date(NOW - 40 * HOUR).toISOString(),
        note: 'parked',
      }),
    });
    const d = deps(dir);

    const [outcome] = await sweepClaimsSelfHeal(NOW, d);
    expect(outcome).toMatchObject({ slug: 'dumped', action: 'nudge', applied: true });
    expect(d.sent).toHaveLength(1);
  });

  it('separates a handoff note from a walk-away by whether it names state AND next step', () => {
    expect(isHandedOffPark({ status: 'parked', note: 'not done: schema done, handlers TODO' })).toBe(true);
    expect(isHandedOffPark({ status: 'Parked', note: 'widget-intake seam, PR #42' })).toBe(true);
    expect(isHandedOffPark({ status: 'parked', note: 'parked' })).toBe(false);
    expect(isHandedOffPark({ status: 'parked', note: 'not done' })).toBe(false);
    expect(isHandedOffPark({ status: 'parked', note: '   ' })).toBe(false);
    expect(isHandedOffPark({ status: 'parked' })).toBe(false);
    // Only a PARKED claim gets the exemption — a live claim with a long note is
    // still just a claim someone stopped working.
    expect(isHandedOffPark({ note: 'schema done, handlers still TODO, start here' })).toBe(false);
  });

  it('never nudges a claim with no thread_id — there is no honest room to guess', async () => {
    const dir = root({ roomless: claim(30, { thread_id: undefined }) });
    const d = deps(dir);

    expect(await sweepClaimsSelfHeal(NOW, d)).toEqual([]);
    expect(d.sent).toEqual([]);
  });

  it('never nudges a claim that declares itself finished, or one that is not yet stale', async () => {
    const dir = root({
      done: claim(30, { released_at: new Date(NOW - 20 * HOUR).toISOString(), status: 'done' }),
      fresh: claim(1),
      ingrace: claim(5),
    });
    const d = deps(dir);

    expect(await sweepClaimsSelfHeal(NOW, d)).toEqual([]);
    expect(d.sent).toEqual([]);
  });
});

describe('ladder', () => {
  it('nudges the owner in the claim thread on the first stale scan', async () => {
    const dir = root({ seam: claim(30) });
    const d = deps(dir);

    const [outcome] = await sweepClaimsSelfHeal(NOW, d);

    expect(outcome).toMatchObject({ slug: 'seam', action: 'nudge', applied: true, target: 'ag-owner' });
    expect(d.sent).toHaveLength(1);
    expect(d.sent[0].target).toEqual(OWNER);
    expect(d.sent[0].claim.threadId).toBe('slack:C0AAA:1700000000.100001');
    expect(d.sent[0].prompt).toContain('Automatic nudge 1 of 2');
  });

  it('holds the second nudge until the cooldown elapses, then sends it', async () => {
    const dir = root({ seam: claim(30) });
    const d = deps(dir);
    await sweepClaimsSelfHeal(NOW, d);

    expect(await sweepClaimsSelfHeal(NOW + 6 * HOUR, deps(dir))).toEqual([]);

    const later = deps(dir);
    const [outcome] = await sweepClaimsSelfHeal(NOW + SELF_HEAL_COOLDOWN_MS + 1000, later);
    expect(outcome).toMatchObject({ action: 'nudge', applied: true });
    expect(later.sent[0].prompt).toContain('Automatic nudge 2 of 2');
    expect((await rung('seam'))?.nudge_count).toBe(2);
  });

  it('takes over with a SIBLING one cooldown after the second nudge, then exhausts', async () => {
    const dir = root({ seam: claim(80) });
    await climbTwoNudges(dir);
    const d = deps(dir);

    const [takeover] = await sweepClaimsSelfHeal(NOW, d);

    expect(takeover).toMatchObject({ action: 'takeover', applied: true, target: 'ag-sib' });
    expect(d.sent[0].target).toEqual(SIBLING);
    expect(d.sent[0].prompt).toContain('claim.sh take seam');

    const after = deps(dir);
    const [exhausted] = await sweepClaimsSelfHeal(NOW + 2 * SELF_HEAL_COOLDOWN_MS, after);
    expect(exhausted).toMatchObject({ action: 'exhaust', applied: true });
    expect(after.sent).toEqual([]);
    expect((await rung('seam'))?.exhausted_at).toBe(new Date(NOW + 2 * SELF_HEAL_COOLDOWN_MS).toISOString());

    // Exhausted is terminal — it stays red on the board, and nothing fires again.
    const done = deps(dir);
    expect(await sweepClaimsSelfHeal(NOW + 9 * SELF_HEAL_COOLDOWN_MS, done)).toEqual([]);
    expect(done.sent).toEqual([]);
  });

  it('is idempotent within a scan window — a second scan re-sends nothing', async () => {
    const dir = root({ seam: claim(30) });
    await sweepClaimsSelfHeal(NOW, deps(dir));
    const second = deps(dir);

    expect(await sweepClaimsSelfHeal(NOW + 60_000, second)).toEqual([]);
    expect(second.sent).toEqual([]);
    expect((await rung('seam'))?.nudge_count).toBe(1);
  });

  it('does not burn a rung when delivery fails', async () => {
    const dir = root({ seam: claim(30) });
    const d = deps(dir, { createTask: async () => false });

    const [outcome] = await sweepClaimsSelfHeal(NOW, d);

    expect(outcome).toMatchObject({ applied: false, reason: 'delivery-failed' });
    await expectNoRung('seam');
  });

  it('skips rather than guesses when the owner cannot be resolved to a wired agent group', async () => {
    const dir = root({ seam: claim(30) });
    const d = deps(dir, { resolveOwner: async () => null });

    const [outcome] = await sweepClaimsSelfHeal(NOW, d);

    expect(outcome).toMatchObject({ applied: false, reason: 'owner-unresolved' });
    expect(d.sent).toEqual([]);
    expect(await rung('seam')).toMatchObject({ nudge_count: 0, nudged_at: null });
  });

  it('backs an unresolvable claim off for a day instead of re-deciding it every scan', async () => {
    // The hot loop this closes: 1035 "no deliverable target" warnings from 8
    // claims in one log, because nothing about a failed resolve was recorded.
    const dir = root({ seam: claim(30) });
    const d = deps(dir, { resolveOwner: async () => null });

    await sweepClaimsSelfHeal(NOW, d);
    expect((await rung('seam'))?.unresolved_at).toBe(new Date(NOW).toISOString());

    // Next scan, minutes later: silent.
    expect(await sweepClaimsSelfHeal(NOW + SELF_HEAL_SCAN_INTERVAL_MS, d)).toEqual([]);

    // A day later it tries again — a backoff, never a giving-up. The rung is
    // untouched, so it is still the FIRST nudge that is owed.
    const [retry] = await sweepClaimsSelfHeal(NOW + SELF_HEAL_COOLDOWN_MS + 1, d);
    expect(retry).toMatchObject({ action: 'nudge', reason: 'owner-unresolved', applied: false });
    expect((await rung('seam'))?.nudge_count).toBe(0);
  });

  it('re-arms immediately when the claim is re-claimed into a thread that may resolve', async () => {
    const dir = root({ seam: claim(30) });
    await sweepClaimsSelfHeal(NOW - 5 * HOUR, deps(dir, { resolveOwner: async () => null }));

    // claimed_at (30h ago) is OLDER than the failed resolve, so the backoff holds.
    expect(await sweepClaimsSelfHeal(NOW, deps(dir))).toEqual([]);

    // Re-claimed AFTER the failed resolve — new work, possibly a new thread.
    fs.writeFileSync(path.join(dir, 'wg-a', 'claims', 'seam.json'), JSON.stringify(claim(4, { ttl_hours: 0 })));
    const [reclaimed] = await sweepClaimsSelfHeal(NOW, deps(dir));
    expect(reclaimed).toMatchObject({ action: 'nudge', reason: 'first-nudge', applied: true });
  });

  it('spends no rung in shadow mode, so a dry run still reports every scan', async () => {
    const dir = root({ seam: claim(30) });
    const d = deps(dir, { resolveOwner: async () => null, enabled: false });

    await sweepClaimsSelfHeal(NOW, d);

    await expectNoRung('seam');
  });
});

describe('flags', () => {
  it('shadow mode detects and reports but spawns nothing and spends no rung', async () => {
    const dir = root({ seam: claim(30) });
    const d = deps(dir, { enabled: false });

    const [outcome] = await sweepClaimsSelfHeal(NOW, d);

    expect(outcome).toMatchObject({ slug: 'seam', action: 'nudge', applied: false, target: 'ag-owner' });
    expect(d.sent).toEqual([]);
    await expectNoRung('seam');
  });

  it('blocks takeover when only the takeover sub-flag is off', async () => {
    const dir = root({ seam: claim(80) });
    await climbTwoNudges(dir);
    const d = deps(dir, { takeoverEnabled: false });

    const [outcome] = await sweepClaimsSelfHeal(NOW, d);

    expect(outcome).toMatchObject({ action: 'takeover', applied: false, reason: 'takeover-disabled' });
    expect(d.sent).toEqual([]);
    expect((await rung('seam'))?.nudge_count).toBe(2);
  });

  it('still nudges when only the takeover sub-flag is off', async () => {
    const dir = root({ seam: claim(30) });
    const d = deps(dir, { takeoverEnabled: false });

    expect((await sweepClaimsSelfHeal(NOW, d))[0]).toMatchObject({ action: 'nudge', applied: true });
    expect(d.sent).toHaveLength(1);
  });
});

describe('accountability', () => {
  // Acting silently is the named worst case: after ANY action there must be a
  // durable record, held where the agent it acts on cannot edit it.
  it('records the rung and its time in the host ladder', async () => {
    const dir = root({ seam: claim(30) });

    await sweepClaimsSelfHeal(NOW, deps(dir));

    expect(await rung('seam')).toMatchObject({
      nudge_count: 1,
      nudged_at: new Date(NOW).toISOString(),
      exhausted_at: null,
      exhausted_by: null,
      unresolved_at: null,
    });
  });

  it('names the claim and the three-option contract in the prompt the agent receives', async () => {
    const dir = root({ seam: claim(30) });
    const d = deps(dir);

    await sweepClaimsSelfHeal(NOW, d);

    const prompt = d.sent[0].prompt;
    expect(prompt).toContain('`seam`');
    expect(prompt).toContain('claim.sh release seam');
    expect(prompt).toContain('@-mentions whoever owes it');
  });
});

describe('the ladder is host-owned: the claim file is read, never written or trusted for stamps', () => {
  const COOLDOWN = SELF_HEAL_COOLDOWN_MS;

  function claimText(dir: string, slug: string): string {
    return fs.readFileSync(path.join(dir, 'wg-a', 'claims', `${slug}.json`), 'utf8');
  }

  function rewriteClaim(dir: string, slug: string, body: Record<string, unknown>): void {
    fs.writeFileSync(path.join(dir, 'wg-a', 'claims', `${slug}.json`), JSON.stringify(body, null, 2));
  }

  function withoutStamps(body: Record<string, unknown>): Record<string, unknown> {
    const rest = { ...body };
    for (const key of ['auto_nudged_at', 'auto_nudge_count', 'auto_heal_exhausted_at', 'auto_heal_unresolved_at']) {
      delete rest[key];
    }
    return rest;
  }

  const LADDER: Array<[number, string]> = [
    [NOW, 'nudge'],
    [NOW + COOLDOWN + 1000, 'nudge'],
    [NOW + 2 * COOLDOWN + 2000, 'takeover'],
    [NOW + 3 * COOLDOWN + 3000, 'exhaust'],
  ];

  it('climbs nudge, nudge, takeover, exhaust without changing a byte of the claim file', async () => {
    const dir = root({ seam: claim(30) });
    const before = claimText(dir, 'seam');

    for (const [at, action] of LADDER) {
      const [outcome] = await sweepClaimsSelfHeal(at, deps(dir));
      expect(outcome).toMatchObject({ action, applied: true });
      expect(claimText(dir, 'seam')).toBe(before);
    }
    expect(await sweepClaimsSelfHeal(NOW + 9 * COOLDOWN, deps(dir))).toEqual([]);
  });

  it.each([
    [
      'a human escalation',
      () =>
        claim(44, {
          status: 'parked',
          parked_at: new Date(NOW - 40 * HOUR).toISOString(),
          note: 'waiting on the operator: choose the paint colour before the weekend',
        }),
      {},
      { action: 'escalate-human', applied: true },
    ],
    ['an unresolved backoff', () => claim(30), { resolveOwner: async () => null }, { reason: 'owner-unresolved' }],
  ])('records %s without writing the claim file', async (_case, body, over, expected) => {
    const dir = root({ seam: body() });
    const before = claimText(dir, 'seam');

    const [outcome] = await sweepClaimsSelfHeal(NOW, deps(dir, over as Partial<SelfHealDeps>));

    expect(outcome).toMatchObject(expected);
    expect(claimText(dir, 'seam')).toBe(before);
    expect(await sweepClaimsSelfHeal(NOW + HOUR, deps(dir, over as Partial<SelfHealDeps>))).toEqual([]);
  });

  it('writes nothing outside claims/ when an agent swaps claims/ for a link after each host read', async () => {
    const { readClaims: realReadClaims, resolveClaimsDir: realResolve } =
      await vi.importActual<typeof import('../../claims-board.js')>('../../claims-board.js');
    const { readContainedFile: realRead } =
      await vi.importActual<typeof import('../../contained-fs.js')>('../../contained-fs.js');
    const dir = root({ seam: claim(30) });
    const claimsDir = path.join(dir, 'wg-a', 'claims');
    const held = path.join(dir, 'wg-a', 'claims-held');
    const victim = fs.mkdtempSync(path.join(os.tmpdir(), 'self-heal-victim-'));
    const before = claimText(dir, 'seam');
    const real = { openSync: fs.openSync, renameSync: fs.renameSync, writeFileSync: fs.writeFileSync };
    // Every filesystem mutation the host makes during the scan, temporary ones
    // included. The agent's own swaps are not the host's.
    const writes: string[] = [];
    let agentActing = false;
    const asAgent = (fn: () => void) => {
      agentActing = true;
      try {
        fn();
      } finally {
        agentActing = false;
      }
    };
    const linked = () => fs.lstatSync(claimsDir).isSymbolicLink();
    // The agent puts the real directory back whenever the host resolves it, and
    // swaps in the link the moment a host read returns.
    const restore = () =>
      asAgent(() => {
        if (!linked()) return;
        fs.unlinkSync(claimsDir);
        fs.renameSync(held, claimsDir);
      });
    const swappedAfter: string[] = [];
    const swap = (label: string) =>
      asAgent(() => {
        if (linked()) return;
        fs.renameSync(claimsDir, held);
        fs.symlinkSync(victim, claimsDir);
        swappedAfter.push(label);
      });
    vi.mocked(readClaims).mockImplementation((workgroupId, now, r) => {
      restore();
      return realReadClaims(workgroupId, now, r);
    });
    vi.mocked(resolveClaimsDir).mockImplementation((r, workgroupId) => {
      restore();
      return realResolve(r, workgroupId);
    });
    vi.mocked(readContainedFile).mockImplementation((label, ...rest) => {
      const out = realRead(label, ...rest);
      if (label.startsWith('self-heal')) swap(label);
      return out;
    });
    const writeFlags = fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT;
    const spies = [
      vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
        const writing = typeof flags === 'number' ? (flags & writeFlags) !== 0 : flags !== undefined && flags !== 'r';
        if (writing && !agentActing) writes.push(`open ${String(file)}`);
        return real.openSync(file, flags, mode);
      }),
      vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (!agentActing) writes.push(`rename ${String(from)} -> ${String(to)}`);
        real.renameSync(from, to);
      }),
      vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
        if (!agentActing) writes.push(`write ${String(file)}`);
        real.writeFileSync(file, data, options);
      }),
    ];

    try {
      const outcomes = await sweepClaimsSelfHeal(NOW, deps(dir)).catch((err: unknown) => err);
      for (const spy of spies) spy.mockRestore();
      restore();

      expect(swappedAfter).toContain('self-heal');
      expect(writes).toEqual([]);
      expect(fs.readdirSync(victim)).toEqual([]);
      expect(outcomes).toMatchObject([{ action: 'nudge', applied: true }]);
      expect(claimText(dir, 'seam')).toBe(before);
    } finally {
      for (const spy of spies) spy.mockRestore();
      restore();
      vi.mocked(readClaims).mockImplementation(realReadClaims);
      vi.mocked(resolveClaimsDir).mockImplementation(realResolve);
      vi.mocked(readContainedFile).mockImplementation(realRead);
      fs.rmSync(victim, { recursive: true, force: true });
    }
  });

  it.each([
    ['zeroes auto_nudge_count', (body: Record<string, unknown>) => ({ ...body, auto_nudge_count: 0 })],
    ['deletes every stamp', withoutStamps],
  ])('does not reset the ladder when the agent %s in its claim', async (_case, tamper) => {
    const nudgedAt = NOW - 2 * HOUR;
    const dir = root({ seam: claim(30, { auto_nudge_count: 1, auto_nudged_at: new Date(nudgedAt).toISOString() }) });
    expect(await sweepClaimsSelfHeal(NOW, deps(dir))).toEqual([]);
    expect(readClaimFile(dir, 'seam')).toMatchObject({ auto_nudge_count: 1 });

    rewriteClaim(dir, 'seam', tamper(readClaimFile(dir, 'seam')));

    const soon = deps(dir);
    expect(await sweepClaimsSelfHeal(NOW + HOUR, soon)).toEqual([]);
    expect(soon.sent).toEqual([]);
    const later = deps(dir);
    await sweepClaimsSelfHeal(nudgedAt + COOLDOWN + 1000, later);
    expect(later.sent.map((s) => s.prompt)).toEqual([expect.stringContaining('Automatic nudge 2 of 2')]);
  });

  it('restarts the count on a re-claim in the same second as the last rung, once that rung has cooled down', async () => {
    const rungAt = NOW + 500;
    const dir = root({ seam: claim(30) });
    await sweepClaimsSelfHeal(rungAt, deps(dir));

    // claim.sh stamps whole seconds, so this re-claim reads as 500ms before the rung.
    rewriteClaim(dir, 'seam', { ...claim(30), claimed_at: '2026-08-20T12:00:00Z', ttl_hours: 0 });

    expect(await sweepClaimsSelfHeal(NOW + 3 * HOUR, deps(dir))).toEqual([]);
    expect(await sweepClaimsSelfHeal(rungAt + COOLDOWN + 1000, deps(dir))).toMatchObject([
      { action: 'nudge', reason: 'first-nudge', applied: true },
    ]);
  });

  it('restarts the ladder on a re-claim, even one the host had exhausted', async () => {
    const dir = root({ seam: claim(30) });
    for (const [at] of LADDER) await sweepClaimsSelfHeal(at, deps(dir));

    // claim.sh writes a fresh claim; it is stale again 8h later.
    const reclaimedAt = NOW + 3 * COOLDOWN + 4000;
    rewriteClaim(dir, 'seam', { ...claim(30), claimed_at: new Date(reclaimedAt).toISOString() });

    const first = deps(dir);
    expect(await sweepClaimsSelfHeal(reclaimedAt + 8 * HOUR, first)).toMatchObject([
      { action: 'nudge', reason: 'first-nudge', applied: true },
    ]);
    const second = deps(dir);
    expect(await sweepClaimsSelfHeal(reclaimedAt + 8 * HOUR + COOLDOWN + 1000, second)).toMatchObject([
      { action: 'nudge', reason: 'repeat-nudge', applied: true },
    ]);
  });

  describe('claimed_at is compared as text, never read as a time', () => {
    const MIN = 60 * 1000;
    const FUTURE = '2099-01-01T00:00:00Z';
    const PAST = '2001-01-01T00:00:00Z';

    /** Scans at each instant and returns every task the self-heal created, by name. */
    async function scanAt(dir: string, instants: number[], before?: (at: number) => void): Promise<string[]> {
      const names: string[] = [];
      for (const at of instants) {
        before?.(at);
        const d = deps(dir);
        await sweepClaimsSelfHeal(at, d);
        names.push(...d.sent.map((s) => s.name));
      }
      return names;
    }

    function parkedOnPerson(claimedAt: string) {
      return claim(80, {
        claimed_at: claimedAt,
        status: 'parked',
        parked_at: new Date(NOW - 40 * HOUR).toISOString(),
        note: 'waiting on the operator: approve the recount window',
      });
    }

    it('escalates a parked claim with a future claimed_at once, however many scans see it', async () => {
      const dir = root({ held: parkedOnPerson(FUTURE) });

      expect(
        await scanAt(dir, [NOW, NOW + 10 * MIN, NOW + 20 * MIN, NOW + COOLDOWN + 1000, NOW + 9 * COOLDOWN]),
      ).toEqual(['escalate held']);
    });

    it('escalates a parked claim whose claimed_at changes every scan at most once per cooldown', async () => {
      const dir = root({ held: parkedOnPerson(FUTURE) });
      let n = 0;
      const rotate = () =>
        rewriteClaim(dir, 'held', parkedOnPerson(`2099-01-01T00:00:${String(n++ % 60).padStart(2, '0')}Z`));

      expect(await scanAt(dir, [NOW, NOW + 10 * MIN, NOW + 20 * MIN, NOW + HOUR], rotate)).toEqual(['escalate held']);
      // Each new value is a re-claim, so once the cooldown has passed it is owed an escalation of its own.
      expect(await scanAt(dir, [NOW + COOLDOWN + 1000], rotate)).toEqual(['escalate held']);
    });

    it('climbs the whole ladder for an unparked claim with a future claimed_at and no ttl', async () => {
      const dir = root({ seam: claim(30, { claimed_at: FUTURE, ttl_hours: undefined }) });

      expect(
        await scanAt(dir, [
          NOW,
          NOW + 10 * MIN,
          NOW + COOLDOWN + 1000,
          NOW + COOLDOWN + 1000 + 10 * MIN,
          NOW + 2 * COOLDOWN + 2000,
          NOW + 3 * COOLDOWN + 3000,
          NOW + 3 * COOLDOWN + 3000 + 10 * MIN,
        ]),
      ).toEqual(['push seam', 'push seam', 'take over seam']);
      expect(await rung('seam')).toMatchObject({ exhausted_by: 'takeover' });
    });

    it.each([
      ['no ttl and a future claimed_at', { ttl_hours: undefined, claimed_at: FUTURE }],
      ['a text ttl and a future claimed_at', { ttl_hours: '4', claimed_at: FUTURE }],
      ['no ttl and an unparseable claimed_at', { ttl_hours: undefined, claimed_at: 'soon' }],
      ['no ttl and no claimed_at', { ttl_hours: undefined, claimed_at: undefined }],
    ])('nudges a claim with %s once per cooldown, not every scan', async (_case, shape) => {
      const dir = root({ seam: claim(30, shape) });

      expect(await scanAt(dir, [NOW, NOW + 10 * MIN, NOW + HOUR])).toEqual(['push seam']);
      expect(await scanAt(dir, [NOW + COOLDOWN + 1000])).toEqual(['push seam']);
    });

    it('records the value as text and when the host first read it, and moves that only when the value changes', async () => {
      const dir = root({ seam: claim(30, { claimed_at: FUTURE }) });
      await sweepClaimsSelfHeal(NOW, deps(dir, { enabled: false }));
      const seededAt = new Date(NOW).toISOString();
      expect(await rung('seam')).toMatchObject({ claimed_at_raw: FUTURE, claimed_at_first_seen: seededAt });

      await sweepClaimsSelfHeal(NOW + HOUR, deps(dir, { enabled: false }));
      expect(await rung('seam')).toMatchObject({ claimed_at_raw: FUTURE, claimed_at_first_seen: seededAt });

      rewriteClaim(dir, 'seam', claim(30, { claimed_at: PAST }));
      await sweepClaimsSelfHeal(NOW + 2 * HOUR, deps(dir, { enabled: false }));
      expect(await rung('seam')).toMatchObject({
        claimed_at_raw: PAST,
        claimed_at_first_seen: new Date(NOW + 2 * HOUR).toISOString(),
      });

      const fresh = root({ other: claim(30, { claimed_at: 'soon', ttl_hours: undefined }) });
      await sweepClaimsSelfHeal(NOW + 3 * HOUR, deps(fresh, { enabled: false }));
      expect(await readLadder('wg-a', 'other')).toMatchObject({
        claimed_at_raw: 'soon',
        claimed_at_first_seen: new Date(NOW + 3 * HOUR).toISOString(),
      });
    });

    it.each([
      ['a count', { auto_nudge_count: 2 }],
      ['an exhaustion', { auto_nudge_count: 3, auto_heal_exhausted_at: new Date(NOW - HOUR).toISOString() }],
      ['a count beside an unparseable rung time', { auto_nudge_count: 2, auto_nudged_at: 'yesterday' }],
    ])(
      'seeds %s without a readable legacy rung time as the fresh ladder the legacy code read it as',
      async (_case, legacy) => {
        const dir = root({ seam: claim(30, legacy) });

        expect(await sweepClaimsSelfHeal(NOW, deps(dir))).toMatchObject([
          { action: 'nudge', reason: 'first-nudge', applied: true },
        ]);
      },
    );

    it('keeps climbing when the agent rewrites its claim with the same claimed_at', async () => {
      const dir = root({ seam: claim(30) });
      await sweepClaimsSelfHeal(NOW, deps(dir));

      // What claim.sh park writes: the same claimed_at in a fresh file.
      rewriteClaim(dir, 'seam', { ...claim(30), note: 'parked: schema landed, handlers next' });

      const later = deps(dir);
      await sweepClaimsSelfHeal(NOW + COOLDOWN + 1000, later);
      expect(later.sent.map((s) => s.prompt)).toEqual([expect.stringContaining('Automatic nudge 2 of 2')]);
    });

    it.each([
      ['a backdated', PAST],
      ['a future', FUTURE],
    ])('treats %s claimed_at as a re-claim that restarts the count but not the cooldown', async (_case, value) => {
      const dir = root({ seam: claim(30) });
      await sweepClaimsSelfHeal(NOW, deps(dir));

      rewriteClaim(dir, 'seam', claim(30, { claimed_at: value, ttl_hours: undefined }));

      expect(await scanAt(dir, [NOW + 10 * MIN, NOW + HOUR])).toEqual([]);
      const later = deps(dir);
      await sweepClaimsSelfHeal(NOW + COOLDOWN + 1000, later);
      expect(later.sent.map((s) => s.prompt)).toEqual([expect.stringContaining('Automatic nudge 1 of 2')]);
    });
  });

  it('seeds the ladder from legacy stamps once, then never reads them from the file again', async () => {
    const dir = root({
      seam: claim(30, { auto_nudge_count: 2, auto_nudged_at: new Date(NOW - 25 * HOUR).toISOString() }),
      // Not stale at the first scan: the seed still carries its cooldown.
      quiet: claim(5, { auto_nudge_count: 1, auto_nudged_at: new Date(NOW - HOUR).toISOString() }),
    });

    expect(await sweepClaimsSelfHeal(NOW, deps(dir))).toMatchObject([
      { slug: 'seam', action: 'takeover', applied: true },
    ]);

    rewriteClaim(dir, 'seam', {
      ...readClaimFile(dir, 'seam'),
      auto_nudge_count: 1,
      auto_nudged_at: new Date(NOW - 25 * HOUR).toISOString(),
    });
    rewriteClaim(dir, 'quiet', withoutStamps(readClaimFile(dir, 'quiet')));

    const soon = deps(dir);
    expect(await sweepClaimsSelfHeal(NOW + 2 * HOUR, soon)).toEqual([]);
    expect(soon.sent).toEqual([]);
    expect(await sweepClaimsSelfHeal(NOW + COOLDOWN + 1000, deps(dir))).toMatchObject([
      { slug: 'quiet', action: 'nudge', reason: 'repeat-nudge' },
      { slug: 'seam', action: 'exhaust' },
    ]);
  });

  it('leaves the seed open when the workgroups root cannot be listed, then seeds once it can', async () => {
    const dir = root({
      seam: claim(30, { auto_nudge_count: 2, auto_nudged_at: new Date(NOW - 25 * HOUR).toISOString() }),
    });
    // A root that exists but is not a listable directory, without relying on file modes.
    fs.renameSync(dir, `${dir}-away`);
    fs.writeFileSync(dir, '');
    try {
      await expect(sweepClaimsSelfHeal(NOW - HOUR, deps(dir))).rejects.toThrow(/ENOTDIR/);
    } finally {
      fs.rmSync(dir);
      fs.renameSync(`${dir}-away`, dir);
    }

    expect(await sweepClaimsSelfHeal(NOW, deps(dir))).toMatchObject([{ action: 'takeover', applied: true }]);
  });

  it.each([
    ['an escalation (both stamps in one write)', NOW - 30 * HOUR, 'escalated', []],
    [
      'a spent takeover (exhausted a cooldown after its rung)',
      NOW - 60 * HOUR,
      'takeover',
      [{ action: 'escalate-human', applied: true }],
    ],
  ])(
    'seeds a legacy exhaustion from %s, which decides a later park on a person',
    async (_case, nudgedAt, exhaustedBy, expected) => {
      const dir = root({
        held: claim(80, {
          auto_nudge_count: 3,
          auto_nudged_at: new Date(nudgedAt).toISOString(),
          auto_heal_exhausted_at: new Date(NOW - 30 * HOUR).toISOString(),
          status: 'parked',
          parked_at: new Date(NOW - 26 * HOUR).toISOString(),
          note: 'waiting on the operator: approve the recount window',
        }),
      });

      await sweepClaimsSelfHeal(NOW - HOUR, deps(dir, { enabled: false }));
      expect(await rung('held')).toMatchObject({
        nudge_count: 3,
        exhausted_at: new Date(NOW - 30 * HOUR).toISOString(),
        exhausted_by: exhaustedBy,
      });

      expect(await sweepClaimsSelfHeal(NOW, deps(dir))).toMatchObject(expected);
      expect((await rung('held'))?.nudge_count).toBe(3);
    },
  );

  it('seeds in shadow mode too, so arming the flag later does not read stamps planted since', async () => {
    const dir = root({
      seam: claim(30, { auto_nudge_count: 2, auto_nudged_at: new Date(NOW - 25 * HOUR).toISOString() }),
    });
    expect(await sweepClaimsSelfHeal(NOW, deps(dir, { enabled: false }))).toMatchObject([
      { action: 'takeover', applied: false },
    ]);

    rewriteClaim(dir, 'seam', withoutStamps(readClaimFile(dir, 'seam')));

    expect(await sweepClaimsSelfHeal(NOW + HOUR, deps(dir))).toMatchObject([{ action: 'takeover', applied: true }]);
  });

  it.each([
    [
      'an exhausted stamp',
      {
        auto_nudge_count: 3,
        auto_nudged_at: new Date(NOW - 25 * HOUR).toISOString(),
        auto_heal_exhausted_at: new Date(NOW - HOUR).toISOString(),
      },
    ],
    ['a spent nudge count', { auto_nudge_count: 2, auto_nudged_at: new Date(NOW - 25 * HOUR).toISOString() }],
    ['an unresolved backoff', { auto_heal_unresolved_at: new Date(NOW - HOUR).toISOString() }],
  ])('gives a claim created after the seed a fresh ladder, whatever %s it plants', async (_case, planted) => {
    const dir = root({});
    expect(await sweepClaimsSelfHeal(NOW, deps(dir))).toEqual([]);

    rewriteClaim(dir, 'seam', claim(30, planted));

    const d = deps(dir);
    expect(await sweepClaimsSelfHeal(NOW + 60_000, d)).toMatchObject([
      { action: 'nudge', reason: 'first-nudge', applied: true },
    ]);
    expect(d.sent[0].prompt).toContain('Automatic nudge 1 of 2');
  });
});

describe('anti-noise — a nudge must produce work, not chat', () => {
  it('tells the agent to post NOTHING when it finishes, releases or parks', () => {
    const prompt = buildNudgePrompt(BOARD_CLAIM, 'x');

    expect(prompt).toContain('Post NOTHING for 1, 2 or 4');
    // The clause that produced 22 channel posts in a day.
    expect(prompt).not.toContain('say here');
    expect(prompt).not.toContain('say so here');
    expect(prompt).not.toContain('and say so');
    // The reason not to post has to name something a person can still open.
    expect(prompt).not.toContain('Observatory');
  });

  it('keeps mentioning a blocker (human or agent) as the ONE sanctioned post, self-contained', () => {
    const prompt = buildNudgePrompt(BOARD_CLAIM, 'x');

    // The mention is the delivery mechanism: notification for a human, wake for an agent.
    expect(prompt).toContain('post ONE message that @-mentions whoever owes it');
    expect(prompt).toContain('a human or another agent');
    expect(prompt).toContain('ONLY sanctioned post');
    // The reader gets this one notification, so it has to carry its own context.
    expect(prompt).toContain('stand alone');
    expect(prompt).toContain('which claim');
    // And it must not leave the agent room to hedge by posting anyway.
    expect(prompt).toContain('Do not hedge');
  });

  it('never tells a takeover to announce that it took the claim', () => {
    const prompt = buildTakeoverPrompt(BOARD_CLAIM);

    expect(prompt).toContain('Post nothing: the take rewrites the owner on the board');
    expect(prompt).toContain('Post ONE message saying why this should NOT be taken over');
    expect(prompt).not.toContain('say here that you own it now');
  });

  it('enforces it at the write layer too — one chat send, no streaming status', () => {
    // Instructions demonstrably do not hold on their own; these are the
    // agent-runner-side caps the nudge task is actually created with.
    expect(NUDGE_TASK_QUIET_ARGS).toEqual({ quiet_status: true, chat_limit: 1 });
    // NOT mute_chat — that would silence the human-blocker post too.
    expect(NUDGE_TASK_QUIET_ARGS).not.toHaveProperty('mute_chat');
  });

  it('the REAL task-create path carries those caps into tasks-create', async () => {
    const { dispatch } = await import('../../cli/dispatch.js');
    vi.mocked(dispatch).mockResolvedValue({ id: 'x', ok: true, data: { series_id: 's' } } as never);
    const dir = root({ seam: claim(30) });

    // No createTask override — this exercises defaultCreateTask.
    await sweepClaimsSelfHeal(NOW, {
      root: dir,
      enabled: true,
      resolveOwner: async () => OWNER,
      resolveSibling: async () => SIBLING,
      isOwnerLive: async () => false,
    });

    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(vi.mocked(dispatch).mock.calls[0]![0].args).toMatchObject({
      group: 'ag-owner',
      quiet_status: true,
      chat_limit: 1,
    });
  });
});

describe('prompt builders', () => {
  const board = BOARD_CLAIM;

  it('shares one contract between the human and autonomous nudge paths', () => {
    const human = buildNudgePrompt(board, 'Pushed forward by an operator via the Observatory');
    const auto = buildNudgePrompt(board, 'Automatic nudge 1 of 2 from the host (self-heal)');

    expect(human).toContain('Pushed forward by an operator via the Observatory');
    expect(auto).toContain('Automatic nudge 1 of 2');
    // Everything after the origin clause is identical — that is the point.
    expect(human.slice(human.indexOf('the claim'))).toBe(auto.slice(auto.indexOf('the claim')));
  });

  it('labels a parked claim by when it was parked, not as overdue', () => {
    const prompt = buildNudgePrompt({ ...board, state: 'parked' }, 'x');
    expect(prompt).toContain('30h since parked');
    expect(buildNudgePrompt(board, 'x')).toContain('30h past due');
  });

  it('puts the thread link in every builder when there is one, and nothing when there is not', () => {
    for (const build of [
      (u?: string | null) => buildNudgePrompt(board, 'x', u),
      (u?: string | null) => buildTakeoverPrompt(board, u),
    ]) {
      expect(build('https://x/thread')).toContain('https://x/thread');
      expect(build(null)).not.toContain('reply THERE');
      expect(build()).toBe(build(null));
    }
  });

  it('lets a session that is not the owner leave a claim whose owning thread is still working on it', () => {
    const prompt = buildNudgePrompt(board, 'x');
    expect(prompt).not.toContain('no fourth option');
    expect(prompt).toMatch(/4\. .*still being worked in its own thread/);
    expect(prompt).toContain('leave the claim exactly as it is');
  });

  it('offers takeover only two options, and never "finish it"', () => {
    const prompt = buildTakeoverPrompt(board);
    expect(prompt).toContain('owned by ava');
    expect(prompt).toContain('claim.sh take seam');
    expect(prompt).not.toContain('1. Finish it');
  });
});

describe('a claim whose owning session is still working', () => {
  const THREAD = 'slack:C0AAA:1700000000.100001';

  beforeEach(async () => {
    await getDb().run(`INSERT INTO workgroups (id, display_name, created_at) VALUES ('wg-a', 'A', ?)`, iso(-HOUR));
    await createAgentGroup({
      id: OWNER.agentGroupId,
      name: 'ava',
      folder: 'ava',
      agent_provider: null,
      created_at: iso(-HOUR),
    });
    await getDb().run(`UPDATE agent_groups SET workgroup_id = 'wg-a' WHERE id = ?`, OWNER.agentGroupId);
  });

  function iso(offsetMs: number): string {
    return new Date(NOW + offsetMs).toISOString();
  }

  async function ownerSession(containerStatus: 'running' | 'stopped', lastOutboundAt: string | null): Promise<void> {
    await createSession({
      id: 'sess-owner',
      agent_group_id: OWNER.agentGroupId,
      messaging_group_id: null,
      thread_id: THREAD,
      agent_provider: null,
      status: 'active',
      container_status: containerStatus,
      last_active: iso(-HOUR),
      created_at: iso(-30 * HOUR),
    });
    if (lastOutboundAt)
      await getDb().run('UPDATE sessions SET last_outbound_at = ? WHERE id = ?', lastOutboundAt, 'sess-owner');
  }

  it('leaves a stale claim alone, spending no rung, while its owner has a running container in the thread', async () => {
    await ownerSession('running', null);
    const dir = root({ seam: claim(30) });
    const d = deps(dir, { isOwnerLive: undefined });

    const [outcome] = await sweepClaimsSelfHeal(NOW, d);

    expect(outcome).toMatchObject({ slug: 'seam', action: 'nudge', applied: false, reason: 'owner-live' });
    expect(d.sent).toEqual([]);
    await expectNoRung('seam');
  });

  it('never offers a takeover while the owner posted in the thread within the hour', async () => {
    await ownerSession('stopped', iso(-20 * 60 * 1000));
    const dir = root({ seam: claim(80) });
    await climbTwoNudges(dir);
    const d = deps(dir, { isOwnerLive: undefined });

    const [outcome] = await sweepClaimsSelfHeal(NOW, d);

    expect(outcome).toMatchObject({ action: 'takeover', applied: false, reason: 'owner-live' });
    expect(d.sent).toEqual([]);
  });

  it('still nudges a task-thread claim whose recurring series is running and posted recently', async () => {
    await createSession({
      id: 'sess-series',
      agent_group_id: OWNER.agentGroupId,
      messaging_group_id: null,
      thread_id: 'system:tasks:dispatch-abc',
      agent_provider: null,
      status: 'active',
      container_status: 'running',
      last_active: iso(-5 * 60 * 1000),
      created_at: iso(-30 * HOUR),
    });
    await getDb().run('UPDATE sessions SET last_outbound_at = ? WHERE id = ?', iso(-10 * 60 * 1000), 'sess-series');
    const dir = root({ seam: claim(30, { thread_id: 'system:tasks:dispatch-abc' }) });
    const d = deps(dir, { isOwnerLive: undefined });

    const [outcome] = await sweepClaimsSelfHeal(NOW, d);

    expect(outcome).toMatchObject({ action: 'nudge', applied: true });
    expect(d.sent).toHaveLength(1);
  });

  it('keeps the one-a-day unresolved backoff when the owner is unresolvable and a sibling works the thread', async () => {
    await createAgentGroup({ id: 'ag-sib', name: 'sib', folder: 'sib', agent_provider: null, created_at: iso(-HOUR) });
    await getDb().run(`UPDATE agent_groups SET workgroup_id = 'wg-a' WHERE id = 'ag-sib'`);
    await createSession({
      id: 'sess-sib',
      agent_group_id: 'ag-sib',
      messaging_group_id: null,
      thread_id: THREAD,
      agent_provider: null,
      status: 'active',
      container_status: 'running',
      last_active: iso(-5 * 60 * 1000),
      created_at: iso(-30 * HOUR),
    });
    const dir = root({ seam: claim(30) });
    const d = deps(dir, { isOwnerLive: undefined, resolveOwner: async () => null });

    const [outcome] = await sweepClaimsSelfHeal(NOW, d);

    expect(outcome).toMatchObject({ action: 'nudge', applied: false, reason: 'owner-unresolved' });
    expect((await rung('seam'))?.unresolved_at).toBe(new Date(NOW).toISOString());
  });

  it('nudges as before once the owner has gone quiet', async () => {
    await ownerSession('stopped', iso(-3 * HOUR));
    const dir = root({ seam: claim(30) });
    const d = deps(dir, { isOwnerLive: undefined });

    const [outcome] = await sweepClaimsSelfHeal(NOW, d);

    expect(outcome).toMatchObject({ action: 'nudge', applied: true });
    expect(d.sent).toHaveLength(1);
  });
});

describe('throttle', () => {
  beforeEach(async () => {
    const { _resetSelfHealThrottleForTesting } = await import('./self-heal.js');
    _resetSelfHealThrottleForTesting();
  });

  it('gates the production scan to once per interval', () => {
    expect(shouldSkipSelfHealScan(NOW, NOW + 60_000)).toBe(true);
    expect(shouldSkipSelfHealScan(NOW, NOW + SELF_HEAL_SCAN_INTERVAL_MS)).toBe(false);
    expect(shouldSkipSelfHealScan(0, NOW)).toBe(false);
  });

  it('injecting a root bypasses the production scan throttle so tests stay deterministic', async () => {
    const dir = root({ seam: claim(30) });
    // Two scans a minute apart both run the detection (the second finds nothing
    // to do because of the stamp, not because of the throttle).
    expect((await sweepClaimsSelfHeal(NOW, deps(dir)))[0].applied).toBe(true);
    expect(await sweepClaimsSelfHeal(NOW + 1000, deps(dir))).toEqual([]);
  });
});

/**
 * `readClaims` never classifies a FIFO, an oversized file, or unparseable
 * JSON as `stale` in the first place — its own `readContainedFile` call
 * rejects all three before a `BoardClaim` is ever produced for that slug. So
 * reaching self-heal's OWN re-read of the same slug with one of those on disk
 * needs the file to still be a genuine, healthy, in-cap claim at the instant
 * `readClaims` classifies it, and hostile only a moment later — the exact
 * race an agent with write access to `claims/` (`container-runner.ts` mounts
 * it read-write; `work-claims/claim.sh` writes straight into it) could win
 * against the sweep. These tests reproduce that deterministically: the real
 * classifier runs first, then the file is swapped before control returns to
 * self-heal's loop.
 */
describe('sweepClaimsSelfHeal hostile re-read handling', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not block on a FIFO swapped in after classification, and skips it with a log', async () => {
    const dir = root({ trap: claim(30) });
    const file = path.join(dir, 'wg-a', 'claims', 'trap.json');
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const { readClaims: real } = await vi.importActual<typeof import('../../claims-board.js')>('../../claims-board.js');

    // O_NONBLOCK, and this assertion is what stands on it: with a plain
    // `readFileSync` back in place, this test does not FAIL, it HANGS —
    // opening a FIFO for reading blocks until a writer appears, and that
    // happens before any regular-file check can reject it.
    vi.mocked(readClaims).mockImplementationOnce((workgroupId, now, r) => {
      const result = real(workgroupId, now, r); // classifies the REAL file, still regular
      fs.rmSync(file);
      execFileSync('mkfifo', [file]);
      return result;
    });

    const outcomes = await sweepClaimsSelfHeal(NOW, deps(dir));

    expect(outcomes).toEqual([]); // skipped — no decision, no action, nothing to report
    expect(warn).toHaveBeenCalledWith(
      'self-heal: not a regular file, emitting nothing',
      expect.objectContaining({ relative: 'trap.json' }),
    );
  });

  it('skips a claim grown past the read cap between classification and re-read', async () => {
    const dir = root({ trap: claim(30) });
    const file = path.join(dir, 'wg-a', 'claims', 'trap.json');
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const { readClaims: real } = await vi.importActual<typeof import('../../claims-board.js')>('../../claims-board.js');

    vi.mocked(readClaims).mockImplementationOnce((workgroupId, now, r) => {
      const result = real(workgroupId, now, r); // classifies while still 2 KB, in cap
      fs.writeFileSync(file, JSON.stringify({ ...claim(30), note: 'x'.repeat(128 * 1024) }));
      return result;
    });

    const outcomes = await sweepClaimsSelfHeal(NOW, deps(dir));

    expect(outcomes).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      'self-heal: file is larger than the read cap, emitting nothing',
      expect.objectContaining({ relative: 'trap.json', cap: 64 * 1024 }),
    );
  });

  it('still nudges an untouched healthy claim through the same re-read path', async () => {
    // The control: nothing about the re-read path changes for a claim nobody
    // tampered with — same nudge behaviour the `ladder` suite already covers,
    // asserted again here so it sits next to the hostile cases it must not
    // regress alongside.
    const dir = root({ seam: claim(30) });
    const d = deps(dir);

    const [outcome] = await sweepClaimsSelfHeal(NOW, d);

    expect(outcome).toMatchObject({ slug: 'seam', action: 'nudge', applied: true, target: 'ag-owner' });
    expect(d.sent).toHaveLength(1);
  });

  it('keeps the rung of a nudge delivered while the claim was swapped for a FIFO', async () => {
    // The rung is the record that the nudge went out: dropping it would send
    // the same rung again next scan. Recording it must not depend on the claim
    // file still being readable after delivery.
    const dir = root({ seam: claim(30) });
    const file = path.join(dir, 'wg-a', 'claims', 'seam.json');
    const d = deps(dir, {
      createTask: async (_input: SelfHealTaskInput) => {
        fs.rmSync(file);
        execFileSync('mkfifo', [file]);
        return true;
      },
    });

    expect(await sweepClaimsSelfHeal(NOW, d)).toMatchObject([{ action: 'nudge', applied: true }]);
    expect((await rung('seam'))?.nudge_count).toBe(1);
  });
});

describe('wiredCandidates — where a claim can actually be reached', () => {
  beforeEach(async () => {
    await initTestDb();
    const db = getRawDb();
    db.exec(`
      CREATE TABLE agent_groups (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, folder TEXT NOT NULL UNIQUE,
        agent_provider TEXT, workgroup_id TEXT, created_at TEXT NOT NULL
      );
      CREATE TABLE messaging_groups (
        id TEXT PRIMARY KEY, channel_type TEXT NOT NULL, platform_id TEXT NOT NULL,
        instance TEXT, name TEXT, created_at TEXT NOT NULL, UNIQUE(channel_type, platform_id)
      );
      CREATE TABLE messaging_group_agents (
        id TEXT PRIMARY KEY, messaging_group_id TEXT NOT NULL, agent_group_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, agent_group_id TEXT NOT NULL, messaging_group_id TEXT,
        thread_id TEXT, status TEXT DEFAULT 'active', created_at TEXT NOT NULL
      );
      CREATE TABLE task_thread_anchors (
        session_id TEXT NOT NULL, channel_type TEXT NOT NULL, platform_id TEXT NOT NULL,
        thread_platform_id TEXT NOT NULL, created_at TEXT NOT NULL,
        PRIMARY KEY (session_id, channel_type, platform_id)
      );
      INSERT INTO agent_groups VALUES ('ag-1', 'agent-a', 'agent-a', 'claude', 'wg-a', '2026-08-01T00:00:00Z');
      INSERT INTO messaging_groups VALUES ('mg-1', 'slack-example', 'slack:C0AAA', NULL, '#channel-a', '2026-08-01T00:00:00Z');
      INSERT INTO messaging_group_agents VALUES ('w-1', 'mg-1', 'ag-1', '2026-08-01T00:00:00Z');
      INSERT INTO sessions VALUES ('sess-task', 'ag-1', NULL, 'system:tasks:nightly-sweep-abcd', 'active', '2026-08-01T00:00:00Z');
    `);
  });

  afterEach(async () => {
    await closeDb();
    stamp.db?.close();
    stamp.db = null;
  });

  function anchor(channelType: string, platformId: string, threadPlatformId: string, createdAt: string): void {
    getRawDb()
      .prepare('INSERT INTO task_thread_anchors VALUES (?, ?, ?, ?, ?)')
      .run('sess-task', channelType, platformId, threadPlatformId, createdAt);
  }

  it('resolves a scheduled-task claim to the series owner and the room it talks in', async () => {
    // The 78% case: a `system:tasks:*` thread has no messaging group of its
    // own, so the channel join returns nothing and the claim was un-nudgeable
    // forever. The session row IS the owner; the anchor is where it speaks.
    anchor('slack-example', 'slack:C0AAA', '1700000000.200001', '2026-08-18T12:00:00Z');

    expect(await wiredCandidates('wg-a', 'system:tasks:nightly-sweep-abcd')).toEqual([
      {
        agentGroupId: 'ag-1',
        messagingGroupId: 'mg-1',
        name: 'agent-a',
        folder: 'agent-a',
        deliverThreadId: 'slack:C0AAA:1700000000.200001',
      },
    ]);
  });

  it('picks the newest anchor when a series has spoken in more than one room', async () => {
    anchor('slack-example', 'slack:C0AAA', '1111.0001', '2026-08-19T00:00:00Z');
    getRawDb()
      .prepare('INSERT INTO messaging_groups VALUES (?, ?, ?, NULL, ?, ?)')
      .run('mg-2', 'slack-example', 'slack:C0BBB', '#channel-b', '2026-08-01T00:00:00Z');
    getRawDb()
      .prepare('INSERT INTO messaging_group_agents VALUES (?, ?, ?, ?)')
      .run('w-2', 'mg-2', 'ag-1', '2026-08-01T00:00:00Z');
    anchor('slack-example', 'slack:C0BBB', '2222.0002', '2026-08-21T00:00:00Z');

    const [row] = await wiredCandidates('wg-a', 'system:tasks:nightly-sweep-abcd');
    expect(row.deliverThreadId).toBe('slack:C0BBB:2222.0002');
  });

  /** The series' routing stamp, on a real in-memory `messages_in`. */
  function stampRouting(platformId: string | null, channelType: string, threadId: string | null): void {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE messages_in (
      id TEXT PRIMARY KEY, seq INTEGER, kind TEXT, series_id TEXT,
      platform_id TEXT, channel_type TEXT, thread_id TEXT
    )`);
    db.prepare('INSERT INTO messages_in VALUES (?, 1, ?, ?, ?, ?, ?)').run(
      'row-1',
      'task',
      'nightly-sweep-abcd',
      platformId,
      channelType,
      threadId,
    );
    stamp.db = db;
  }

  it('prefers where the series LANDED over where its replies are addressed', async () => {
    // The two are not the same fact: an anchor is where output actually went,
    // the stamp is only where an unaddressed reply falls back to. Collapsing
    // them nudges into the default channel for any series that posts elsewhere.
    anchor('slack-example', 'slack:C0AAA', '1700000000.200001', '2026-08-18T12:00:00Z');
    stampRouting('slack:C0AAA', 'slack-example', null);

    const [row] = await wiredCandidates('wg-a', 'system:tasks:nightly-sweep-abcd');
    expect(row.deliverThreadId).toBe('slack:C0AAA:1700000000.200001');
  });

  // The read funnel defaults to the console fan-out's 1s busy_timeout and no
  // journal recovery. The `withInboundDb` this replaced opened READ-WRITE with
  // busy_timeout 5000, and a read-write open is what rolls a hot journal back,
  // so defaulting here would make the probe stricter than the code it replaced:
  // a contended session would start failing it, and one whose host write was
  // interrupted would fail it permanently.
  it("threads the replaced open's 5s timeout and journal recovery, not the fan-out defaults", async () => {
    stampRouting('slack:C0AAA', 'slack-example', null);
    stamp.lastOptions = undefined;

    await wiredCandidates('wg-a', 'system:tasks:nightly-sweep-abcd');

    expect(stamp.lastOptions).toEqual({ busyTimeoutMs: 5000, recoverJournal: true });
  });

  it('falls back to the routing stamp when the series never anchored', async () => {
    stampRouting('slack:C0AAA', 'slack-example', null);

    expect(await wiredCandidates('wg-a', 'system:tasks:nightly-sweep-abcd')).toEqual([
      {
        agentGroupId: 'ag-1',
        messagingGroupId: 'mg-1',
        name: 'agent-a',
        folder: 'agent-a',
        // null, not undefined — the channel, with no thread. Anything that
        // collapses these two sends the nudge to the claim's task session.
        deliverThreadId: null,
      },
    ]);
  });

  it('skips a newer anchor in a channel the owner is not wired to', async () => {
    // A destination grant lets a series post where its agent is not wired; nobody there can be nudged.
    getRawDb()
      .prepare('INSERT INTO messaging_groups VALUES (?, ?, ?, NULL, ?, ?)')
      .run('mg-2', 'slack-example', 'slack:C0BBB', '#channel-b', '2026-08-01T00:00:00Z');
    anchor('slack-example', 'slack:C0BBB', '2222.0002', '2026-08-21T00:00:00Z');
    stampRouting('slack:C0AAA', 'slack-example', null);

    const [row] = await wiredCandidates('wg-a', 'system:tasks:nightly-sweep-abcd');
    expect(row).toMatchObject({ messagingGroupId: 'mg-1', deliverThreadId: null });

    anchor('slack-example', 'slack:C0AAA', '1111.0001', '2026-08-19T00:00:00Z');
    const [older] = await wiredCandidates('wg-a', 'system:tasks:nightly-sweep-abcd');
    expect(older).toMatchObject({ messagingGroupId: 'mg-1', deliverThreadId: 'slack:C0AAA:1111.0001' });
  });

  it('resolves nothing rather than guessing when the series never posted and never routed', async () => {
    expect(await wiredCandidates('wg-a', 'system:tasks:nightly-sweep-abcd')).toEqual([]);
  });

  it('resolves nothing for an --isolated series, which stamped no routing on purpose', async () => {
    stampRouting(null, 'slack-example', null);
    expect(await wiredCandidates('wg-a', 'system:tasks:nightly-sweep-abcd')).toEqual([]);
  });

  it('never crosses a workgroup boundary', async () => {
    anchor('slack-example', 'slack:C0AAA', '1700000000.200001', '2026-08-18T12:00:00Z');
    expect(await wiredCandidates('wg-other', 'system:tasks:nightly-sweep-abcd')).toEqual([]);
  });

  it('still resolves an ordinary channel thread through the wiring join', async () => {
    const rows = await wiredCandidates('wg-a', 'slack:C0AAA:1700000000.100001');
    expect(rows).toEqual([{ agentGroupId: 'ag-1', messagingGroupId: 'mg-1', name: 'agent-a', folder: 'agent-a' }]);
  });
});

describe('human-blocked claims — a suppression window, not an exemption', () => {
  /** Parked `hoursAgo`, on a note that names a person. */
  function blocked(hoursAgo: number, extra: Record<string, unknown> = {}) {
    return claim(hoursAgo + 4, {
      status: 'parked',
      parked_at: new Date(NOW - hoursAgo * HOUR).toISOString(),
      note: 'waiting on the operator: choose the paint colour before the weekend',
      ...extra,
    });
  }

  it('stays silent inside PARK_GRACE_MS', async () => {
    const d = deps(root({ held: blocked(20) }));

    expect(await sweepClaimsSelfHeal(NOW, d)).toEqual([]);
    expect(d.sent).toEqual([]);
  });

  it('escalates ONCE past the window, then never again', async () => {
    // The live bug: two claims parked on "waiting on <people>" for ~40h, still
    // rendering as a human owing a decision, with no notification ever sent.
    const dir = root({ held: blocked(40) });
    const d = deps(dir);

    const [outcome] = await sweepClaimsSelfHeal(NOW, d);

    expect(outcome).toMatchObject({ slug: 'held', action: 'escalate-human', applied: true, target: 'ag-owner' });
    expect(d.sent).toHaveLength(1);
    expect(d.sent[0].target).toEqual(OWNER);
    expect(d.sent[0].name).toBe('escalate held');

    // Recorded terminal on delivery — and in the field effectiveState
    // actually reads, or the one-shot would repeat every day.
    expect(await rung('held')).toMatchObject({
      exhausted_at: new Date(NOW).toISOString(),
      nudged_at: new Date(NOW).toISOString(),
    });

    for (const later of [SELF_HEAL_COOLDOWN_MS + 1, 9 * SELF_HEAL_COOLDOWN_MS]) {
      const again = deps(dir);
      expect(await sweepClaimsSelfHeal(NOW + later, again)).toEqual([]);
      expect(again.sent).toEqual([]);
    }
  });

  /** What `claim.sh park` writes: a fresh file keeping only owner, claimed_at, ttl and thread. */
  function parkAsClaimSh(dir: string, slug: string, parkedAt: number, note: string): void {
    const prev = readClaimFile(dir, slug);
    fs.writeFileSync(
      path.join(dir, 'wg-a', 'claims', `${slug}.json`),
      JSON.stringify({
        owner: prev.owner,
        session_id: 'container-1',
        claimed_at: prev.claimed_at,
        status: 'parked',
        parked_at: new Date(parkedAt).toISOString(),
        note,
        ttl_hours: prev.ttl_hours,
        thread_id: prev.thread_id,
      }),
    );
  }

  it('escalates once a claim whose takeover was spent is parked on a person, and only once', async () => {
    const dir = root({ seam: claim(80) });
    await climbTwoNudges(dir);
    expect(await sweepClaimsSelfHeal(NOW, deps(dir))).toMatchObject([{ action: 'takeover', applied: true }]);
    expect(await sweepClaimsSelfHeal(NOW + SELF_HEAL_COOLDOWN_MS + 1000, deps(dir))).toMatchObject([
      { action: 'exhaust', applied: true },
    ]);

    const parkedAt = NOW + SELF_HEAL_COOLDOWN_MS + 2000;
    parkAsClaimSh(dir, 'seam', parkedAt, 'waiting on the operator: approve the recount window');

    const d = deps(dir);
    expect(await sweepClaimsSelfHeal(parkedAt + PARK_GRACE_MS + HOUR, d)).toMatchObject([
      { slug: 'seam', action: 'escalate-human', applied: true },
    ]);
    expect(d.sent[0].name).toBe('escalate seam');
    for (const later of [SELF_HEAL_COOLDOWN_MS, 9 * SELF_HEAL_COOLDOWN_MS]) {
      const again = deps(dir);
      expect(await sweepClaimsSelfHeal(parkedAt + PARK_GRACE_MS + HOUR + later, again)).toEqual([]);
      expect(again.sent).toEqual([]);
    }
  });

  it('never escalates a second time when an escalated claim is parked on a person again', async () => {
    const dir = root({ held: blocked(40) });
    expect(await sweepClaimsSelfHeal(NOW, deps(dir))).toMatchObject([{ action: 'escalate-human', applied: true }]);

    const parkedAt = NOW + HOUR;
    parkAsClaimSh(dir, 'held', parkedAt, 'waiting on the reviewer: sign off the paint colour');

    for (const at of [parkedAt + PARK_GRACE_MS + HOUR, parkedAt + PARK_GRACE_MS + SELF_HEAL_COOLDOWN_MS]) {
      const again = deps(dir);
      expect(await sweepClaimsSelfHeal(at, again)).toEqual([]);
      expect(again.sent).toEqual([]);
    }
  });

  it('demands an @-mention of the named human, because a bare name notifies nobody', async () => {
    const d = deps(root({ held: blocked(40) }));
    await sweepClaimsSelfHeal(NOW, d);

    const prompt = d.sent[0].prompt;
    expect(prompt).toContain('the operator');
    expect(prompt).toContain('👉 @<person>');
    expect(prompt).toContain('@-mentions the operator');
    // It must not read as a nudge: there is no work to push here.
    expect(prompt).not.toContain('Automatic nudge');
  });

  it.each([
    ['escalation', () => blocked(40), false],
    ['nudge', () => claim(30), false],
    ['takeover', () => claim(80), true],
  ])(
    'a %s says its post lands in the claim thread, so it never sends the reader away from it',
    async (_case, body, climb) => {
      const url = 'https://acme.slack.com/archives/C0AAA/p1700000000100001?thread_ts=1700000000.100001&cid=C0AAA';
      const resolveThreadUrl = vi.fn(async () => url);
      const dir = root({ held: body() });
      if (climb) await climbTwoNudges(dir);
      const d = deps(dir, { resolveThreadUrl });
      await sweepClaimsSelfHeal(NOW, d);

      expect(resolveThreadUrl).toHaveBeenCalledWith('slack:C0AAA:1700000000.100001');
      const prompt = d.sent[0].prompt;
      expect(prompt).toContain(`lands in the claim's thread (${url})`);
      expect(prompt).not.toContain('not under your post');
      expect(prompt).not.toContain('top of a channel');
      // A post sent elsewhere is the one case the link still earns its place.
      expect(prompt).toContain('Only a post you send somewhere else needs that link and a request to reply THERE');
    },
  );

  it.each([
    ['the claim thread', OWNER, 'slack:C0AAA:1700000000.100001'],
    [
      "a task-series claim's delivery thread",
      { ...OWNER, deliverThreadId: 'slack:C0BBB:1786000000.000001' },
      'slack:C0BBB:1786000000.000001',
    ],
  ])('names the thread the REAL task is created in: %s', async (_case, target, thread) => {
    const { dispatch } = await import('../../cli/dispatch.js');
    vi.mocked(dispatch).mockClear();
    vi.mocked(dispatch).mockResolvedValue({ id: 'x', ok: true, data: { series_id: 's' } } as never);
    const resolveThreadUrl = vi.fn(async () => 'https://x/thread');

    await sweepClaimsSelfHeal(NOW, {
      root: root({ held: blocked(40) }),
      enabled: true,
      resolveOwner: async () => target,
      resolveThreadUrl,
      isOwnerLive: async () => false,
    });

    expect(vi.mocked(dispatch).mock.calls[0]![0].args).toMatchObject({ thread_id: thread });
    expect(resolveThreadUrl).toHaveBeenCalledWith(thread);
  });

  it('links the delivery thread for a task-series claim, never its task-session thread', async () => {
    const resolveThreadUrl = vi.fn(async () => 'https://x/thread');
    const d = deps(root({ held: blocked(40) }), {
      resolveThreadUrl,
      resolveOwner: vi.fn(async () => ({ ...OWNER, deliverThreadId: 'slack:C0BBB:1786000000.000001' })),
    });
    await sweepClaimsSelfHeal(NOW, d);
    expect(resolveThreadUrl).toHaveBeenCalledWith('slack:C0BBB:1786000000.000001');

    const channelOnly = vi.fn(async () => 'unused');
    const d2 = deps(root({ 'held-too': blocked(40) }), {
      resolveThreadUrl: channelOnly,
      resolveOwner: vi.fn(async () => ({ ...OWNER, deliverThreadId: null })),
    });
    await sweepClaimsSelfHeal(NOW, d2);
    expect(channelOnly).not.toHaveBeenCalled();
    expect(d2.sent[0].prompt).not.toContain('reply THERE');
  });

  it('reads the person straight out of the note, however the note names them', () => {
    expect(namedHuman('waiting on the operator: approve the window')).toBe('the operator');
    expect(namedHuman('Waiting On the reviewer or the operator: pick one')).toBe('the reviewer or the operator');
    expect(namedHuman('waiting on somebody, eventually')).toBe('whoever you are waiting on');
  });

  it('does not burn the one escalation on a failed delivery', async () => {
    const dir = root({ held: blocked(40) });
    const d = deps(dir, { createTask: async () => false });

    expect(await sweepClaimsSelfHeal(NOW, d)).toMatchObject([{ applied: false, reason: 'delivery-failed' }]);
    await expectNoRung('held');
  });

  it('still refuses to guess a room when the claim has no thread', async () => {
    const d = deps(root({ held: blocked(40, { thread_id: undefined }) }));

    expect(await sweepClaimsSelfHeal(NOW, d)).toEqual([]);
    expect(d.sent).toEqual([]);
  });

  it('says nothing about a human-blocked claim that already declared itself finished', async () => {
    const d = deps(root({ held: blocked(40, { released_at: new Date(NOW - 20 * HOUR).toISOString() }) }));

    expect(await sweepClaimsSelfHeal(NOW, d)).toEqual([]);
    expect(d.sent).toEqual([]);
  });
});
