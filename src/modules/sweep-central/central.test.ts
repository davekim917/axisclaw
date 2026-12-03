/**
 * Acceptance cases for the central-housekeeping sweep family (convergence
 * seam 2, S2-PR4 — F-4.1..F-4.4 in
 * docs/specs/upstream-host-sweep-seam/plan.md §8).
 *
 * F-4.4 lives in src/host-sweep-registry.test.ts (it proves a registry-level
 * property — a throw from this family's receipts-prune duty does not abort
 * the rest of the tick — not a property of this module's own code).
 *
 * F-4.1's receipts prune, and all of F-4.2/F-4.3, port the retention
 * / margin / cap / cooldown / backoff assertions that already prove these
 * duties' underlying behavior in their own files — this module only wraps
 * them at the tick:housekeeping registration boundary, so the ported
 * assertions here re-prove the exact numbers the wrapper now depends on
 * (7-day receipt retention, the GitHub App 10-minute refresh margin), without
 * duplicating those files' full suites.
 *
 * F-4.3 (session-title caps/cooldowns/backoffs) lives in the SIBLING file
 * `session-title-sweep.test.ts`, not inlined here: it needs llm.js's REAL
 * credential-rotation reset helpers, and `vi.mock` is hoisted per FILE, not
 * per `describe` block. Its top describe carries an `F-4.3a` label so the
 * case is still traceable to F-4.3.
 *
 * Codex review finding (efb8350a..838d84f6, accepted): F-4.1..F-4.3 above
 * call each duty's underlying function DIRECTLY, so a coordinate could be
 * right while the registered `run` wrapper itself no-ops or calls the wrong
 * dependency and the suite would stay green. The
 * "the registered duties call their expected dependency" describe below
 * closes that gap for T7/T10 by fetching each duty from the SAME
 * registry accessor R-7 uses (`_listSweepRegistrationsForTesting`, keyed by
 * `SWEEP_DUTY_INVENTORY`) and invoking its `run(ctx)`. T15 gets the same
 * treatment in its own sibling file instead — for the identical
 * `vi.mock` per-file hoisting reason as F-4.3a/b above, since a mocked
 * dependency wrapped in a spy still needs the OTHER exports of that same
 * `vi.mock`'d module (llm.js) to stay real or fully mocked, matching that
 * file's own fixture, not this one's.
 */
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDb, getRawDb, initMigratedTestDb } from '../../db/index.js';
import {
  claimChannelIngress,
  completeChannelIngress,
  pruneChannelIngressReceipts,
  type ChannelIngressReceiptKey,
} from '../../db/channel-ingress-receipts.js';
import { _listSweepRegistrationsForTesting, SWEEP_DUTY_INVENTORY, type SweepTickContext } from '../../host-sweep.js';
import { log } from '../../log.js';
// Side-effect import — registers this family's duties into the shared
// registry singleton (via `registerSweepDutySource`) so
// `_listSweepRegistrationsForTesting()` below can find them by name. Every
// dependency below is spied via `vi.mock(..., importOriginal)` so the wrap
// still calls through to the real implementation by default — the existing
// direct-body cases above keep exercising real behavior unchanged.
import './index.js';

vi.mock('../../db/channel-ingress-receipts.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../db/channel-ingress-receipts.js')>();
  return { ...real, pruneChannelIngressReceipts: vi.fn(real.pruneChannelIngressReceipts) };
});
vi.mock('../../github-app-token.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../github-app-token.js')>();
  return { ...real, refreshExpiringGitHubAppTokens: vi.fn(real.refreshExpiringGitHubAppTokens) };
});

// Hermeticity (brief-common.md HARD RULE): the "registered duties" describe
// below runs real duty bodies via the registry, not just direct function
// calls. A tripwire, not a functional mock — it records the call and then
// throws, so a caller that swallows the throw (every duty here already wraps
// its real work in try/catch) still fails the test via the recorded array.
// vi.hoisted, not a plain const: `vi.mock` factories are hoisted above ALL
// other top-level code (including a plain `const`), and this file's
// `import './index.js'` pulls in the full host-sweep.js graph — the same
// temporal-dead-zone hazard as session-title-sweep.test.ts's `h.tmpDir`.
const spawnState = vi.hoisted(() => ({ spawns: [] as string[] }));
function childProcessTripwire(record: string[]): Record<string, (...args: unknown[]) => never> {
  const spawnAttempted =
    (name: string) =>
    (...args: unknown[]): never => {
      record.push(name);
      throw new Error(`central.test: real process spawn attempted (${name}(${JSON.stringify(args[0])}))`);
    };
  return {
    exec: spawnAttempted('exec'),
    execFile: spawnAttempted('execFile'),
    spawn: spawnAttempted('spawn'),
    execSync: spawnAttempted('execSync'),
    execFileSync: spawnAttempted('execFileSync'),
    spawnSync: spawnAttempted('spawnSync'),
    fork: spawnAttempted('fork'),
  };
}
vi.mock('child_process', () => childProcessTripwire(spawnState.spawns));
vi.mock('node:child_process', () => childProcessTripwire(spawnState.spawns));

describe('F-4.1 — each prune duty deletes exactly the rows its retention window covers', () => {
  const key: ChannelIngressReceiptKey = {
    channelType: 'discord',
    instance: 'discord',
    platformId: 'discord:g:c',
    messageId: 'm1',
  };

  beforeEach(async () => {
    await initMigratedTestDb();
  });

  afterEach(() => closeDb());

  it('channel-ingress-receipt prune: deletes completed receipts past the 7-day retention, keeps fresh ones', async () => {
    expect(await claimChannelIngress(key)).toBe(true);
    await completeChannelIngress(key);
    // Ported from src/db/channel-ingress-receipts.test.ts: 7-day default
    // retention, 8 days in the future crosses it.
    expect(await pruneChannelIngressReceipts(Date.now() + 8 * 24 * 60 * 60 * 1000)).toBe(1);
    // A row inside the window is not touched.
    expect(await claimChannelIngress(key)).toBe(true);
    await completeChannelIngress(key);
    expect(await pruneChannelIngressReceipts(Date.now())).toBe(0);
  });
});

// ── F-4.2 ──────────────────────────────────────────────────────────────────
// "the GitHub App token refresh acts only inside the refresh margin" — ported
// from src/github-app-token.test.ts's
// "refreshExpiringGitHubAppTokens re-mints only tokens inside the margin".

describe('F-4.2 — the GitHub App token refresh acts only inside the refresh margin', () => {
  const INSTALLATION_ID = '100000001';
  let keyPath: string;

  beforeEach(() => {
    keyPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gh-app-central-')), 'key.pem');
    fs.writeFileSync(
      keyPath,
      crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'pem' },
      }).privateKey,
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function appEnv(): NodeJS.ProcessEnv {
    return {
      GITHUB_APP_ID: '1000001',
      GITHUB_APP_INSTALLATION_ID: INSTALLATION_ID,
      GITHUB_APP_PRIVATE_KEY_PATH: keyPath,
    } as NodeJS.ProcessEnv;
  }

  function mintResponse(token: string, expiresInMs: number): Response {
    return new Response(JSON.stringify({ token, expires_at: new Date(Date.now() + expiresInMs).toISOString() }), {
      status: 201,
      headers: { 'content-type': 'application/json' },
    });
  }

  it('re-mints only when the cached token is inside the 10-minute refresh margin', async () => {
    const { clearGitHubAppTokenCache, mintOrReuseGitHubAppToken, refreshExpiringGitHubAppTokens } =
      await import('../../github-app-token.js');
    clearGitHubAppTokenCache();

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(mintResponse('ghs_old', 30 * 60 * 1000)));
    await mintOrReuseGitHubAppToken(appEnv());

    // Fresh token, far from expiry: no-op, zero mints.
    const idle = vi.fn();
    vi.stubGlobal('fetch', idle);
    await expect(refreshExpiringGitHubAppTokens(appEnv())).resolves.toBe(0);
    expect(idle).not.toHaveBeenCalled();

    // A 5-min-life token is inside the 10-min refresh margin the moment it is
    // cached, so the sweep must re-mint it.
    clearGitHubAppTokenCache();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(mintResponse('ghs_soon', 5 * 60 * 1000)));
    await mintOrReuseGitHubAppToken(appEnv());
    const refreshMock = vi.fn().mockResolvedValue(mintResponse('ghs_new', 60 * 60 * 1000));
    vi.stubGlobal('fetch', refreshMock);
    await expect(refreshExpiringGitHubAppTokens(appEnv())).resolves.toBe(1);
    await expect(mintOrReuseGitHubAppToken(appEnv())).resolves.toMatchObject({ token: 'ghs_new' });
  });
});

// ── Codex finding — the registered duty must call its dependency ───────────
// T15's equivalent cases live in session-title-sweep.test.ts (see the file
// header comment).

describe('the registered central-housekeeping duties call their expected dependency', () => {
  const fakeTickCtx: SweepTickContext = { now: Date.now(), sessions: [], activeContainerSessionIds: new Set() };

  function registeredDuty(name: string) {
    const duty = _listSweepRegistrationsForTesting().duties.find((d) => d.name === name);
    if (!duty) throw new Error(`duty not registered: ${name}`);
    return duty;
  }

  beforeEach(async () => {
    // Truncate, never reassign: the tripwire factory closed over THIS array.
    spawnState.spawns.length = 0;
    await initMigratedTestDb();
    getRawDb()
      .prepare(
        "INSERT OR IGNORE INTO users (id, kind, display_name, created_at) VALUES ('u1', 'test', NULL, datetime('now'))",
      )
      .run();
  });

  afterEach(async () => {
    await closeDb();
    // NOT vi.restoreAllMocks(): the module-level `vi.mock(..., importOriginal)`
    // factories above wrap each real function as `vi.fn(real.impl)`, not a
    // `vi.spyOn` — restoreAllMocks() would clear that wrapping's implementation
    // for the rest of the file (a bare vi.fn() has no "original" to restore
    // to), silently turning every later call-through into a no-op. Each test
    // below clears only the spy(s) it uses and restores its own vi.spyOn.
  });

  it("github-app-token-refresh calls refreshExpiringGitHubAppTokens with no arguments, and a throw is logged with the wrapper's own string", async () => {
    const { refreshExpiringGitHubAppTokens } = await import('../../github-app-token.js');
    const spy = vi.mocked(refreshExpiringGitHubAppTokens);
    spy.mockClear();

    await registeredDuty(SWEEP_DUTY_INVENTORY.T7).run(fakeTickCtx);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith();

    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    try {
      spy.mockImplementationOnce(() => {
        throw new Error('mint boom');
      });
      await registeredDuty(SWEEP_DUTY_INVENTORY.T7).run(fakeTickCtx);
      expect(warn).toHaveBeenCalledWith(
        'GitHub App token refresh sweep step failed',
        expect.objectContaining({ err: expect.any(Error) }),
      );
    } finally {
      warn.mockRestore();
    }
    expect(spawnState.spawns).toEqual([]);
  });

  it('channel-ingress-receipt-prune calls pruneChannelIngressReceipts and its real DB effect fires', async () => {
    const spy = vi.mocked(pruneChannelIngressReceipts);
    spy.mockClear();
    const key: ChannelIngressReceiptKey = {
      channelType: 'discord',
      instance: 'discord',
      platformId: 'discord:g:c',
      messageId: 'via-registry',
    };
    expect(await claimChannelIngress(key)).toBe(true);
    await completeChannelIngress(key);
    getRawDb()
      .prepare(
        `UPDATE channel_ingress_receipts SET completed_at = datetime('now', '-8 days') WHERE message_id = 'via-registry'`,
      )
      .run();

    await registeredDuty(SWEEP_DUTY_INVENTORY.T10).run(fakeTickCtx);

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith();
    expect(await claimChannelIngress(key)).toBe(true);
    expect(spawnState.spawns).toEqual([]);
  });

  it('the child_process tripwire bites when a seam mock is removed', () => {
    const record: string[] = [];
    const tripwire = childProcessTripwire(record);
    expect(() => tripwire.execSync!('git pull')).toThrow(/real process spawn attempted/);
    expect(record).toEqual(['execSync']);
  });
});
