/**
 * The sweep's reschedule is load-bearing: a throw anywhere in the tick body
 * must still re-arm the 60s timer. Before the try/catch wrapper, an unguarded
 * throw rejected sweep()'s promise, the reschedule never ran, `running` stayed
 * true so startHostSweep() was a permanent no-op, and log.ts swallowed the
 * unhandledRejection — so the process kept running with a dead sweep and every
 * health signal read green. Live: 2026-08-06 ~22:20 ET.
 *
 * Own file, not host-sweep.test.ts: this one needs fake timers and starts the
 * real timer chain.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockRunReconcilerSweep = vi.fn();

// runReconcilerSweep was the earliest UNGUARDED call in the tick body, which is
// why the production failure reached the wrapper through it. Seam 2 made the
// registry the guard for every tick duty, so its throw is now isolated one
// level lower — this case still pins the property that matters: whatever a duty
// does, the next tick happens.
vi.mock('./modules/orchestrator-dispatch/reconciler.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./modules/orchestrator-dispatch/reconciler.js')>()),
  runReconcilerSweep: () => mockRunReconcilerSweep(),
  runReconcilerOnStartup: vi.fn(),
}));

const activeSessions = vi.hoisted(() => ({ rows: [] as unknown[] }));
vi.mock('./db/sessions.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./db/sessions.js')>();
  return { ...real, getActiveSessions: () => activeSessions.rows };
});

vi.mock('./db/agent-groups.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./db/agent-groups.js')>();
  return { ...real, getAgentGroup: () => undefined };
});

// Seam mocks for the duties whose real bodies leave the process. Both cases
// here run a WHOLE tick, and until seam 2 isolated a tick duty's throw the
// first one stopped at the reconciler and never reached these — so the storage
// worker thread was really walking the disk and reporting real usage, and the
// claims duties were really reaching GitHub. Every duty that keeps its own
// cadence, its own guard, or its own DB access is left alone: the reschedule
// property is about the tick completing and re-arming, not about doing less.
const spawnAttempts = vi.hoisted(() => [] as string[]);
// T13 (storage-maintenance) runs after T6 (orchestrator-reconciler) in
// tick:post-session, so its call count shows how far a tick got.
const storageRuns = vi.hoisted(() => ({ count: 0 }));

/**
 * A tripwire, not a functional mock. It records the call (every caller here
 * already wraps its real work in try/catch, so an uncaught-throw-only tripwire
 * could fire and still leave a test green) and then throws.
 */
function childProcessTripwire(record: string[]): Record<string, (...args: unknown[]) => never> {
  const attempted =
    (name: string) =>
    (...args: unknown[]): never => {
      record.push(name);
      throw new Error(`host-sweep-reschedule.test: real process spawn attempted (${name}(${JSON.stringify(args[0])}))`);
    };
  return {
    exec: attempted('exec'),
    execFile: attempted('execFile'),
    execSync: attempted('execSync'),
    execFileSync: attempted('execFileSync'),
    spawn: attempted('spawn'),
    spawnSync: attempted('spawnSync'),
    fork: attempted('fork'),
  };
}

vi.mock('child_process', () => childProcessTripwire(spawnAttempts));
vi.mock('node:child_process', () => childProcessTripwire(spawnAttempts));

vi.mock('./egress-lockdown.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./egress-lockdown.js')>()),
  ensureEgressNetwork: () => undefined,
}));
vi.mock('./storage-maintenance-worker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./storage-maintenance-worker.js')>()),
  runStorageMaintenanceInBackground: async () => {
    storageRuns.count++;
    return null;
  },
  stopStorageMaintenanceWorker: () => undefined,
}));
vi.mock('./storage-pressure-alert.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./storage-pressure-alert.js')>()),
  handleStoragePressureAlert: () => undefined,
}));
vi.mock('./modules/claims/reconcile.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./modules/claims/reconcile.js')>()),
  reconcileMergedClaims: async () => undefined,
}));
vi.mock('./modules/claims/self-heal.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./modules/claims/self-heal.js')>()),
  sweepClaimsSelfHeal: async () => undefined,
}));
vi.mock('./repo-fence-recovery.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./repo-fence-recovery.js')>()),
  sweepOrphanedRepoIngressFences: async () => null,
}));
vi.mock('./github-app-token.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./github-app-token.js')>()),
  refreshExpiringGitHubAppTokens: async () => undefined,
}));
vi.mock('./modules/approvals/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./modules/approvals/index.js')>()),
  sweepAwaitingReasonRejects: async () => undefined,
}));
const oauth = vi.hoisted(() => ({ refreshHangs: false, rows: [] as unknown[] }));
vi.mock('./modules/mcp-oauth/service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./modules/mcp-oauth/service.js')>()),
  refreshExpiringMcpOAuthIntegrations: () =>
    oauth.refreshHangs
      ? new Promise(() => undefined)
      : Promise.resolve({ checked: 0, refreshed: [], failed: [], needsLogin: [] }),
}));
vi.mock('./db/mcp-oauth-integrations.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./db/mcp-oauth-integrations.js')>()),
  listMcpOAuthIntegrations: async () => oauth.rows,
}));
const ownerPages = vi.hoisted(() => [] as Array<{ title: string; body: string; code: number; dmOnly?: boolean }>);
const pageFailures = vi.hoisted(() => ({ remaining: 0 }));
vi.mock('./notify-owner.js', () => ({
  notifyOwner: async (opts: { title: string; body: string; dmOnly?: boolean }) => {
    const code = pageFailures.remaining > 0 ? 1 : 0;
    if (code) pageFailures.remaining--;
    ownerPages.push({ title: opts.title, body: opts.body, code, dmOnly: opts.dmOnly });
    return { code, message: code ? 'slack down' : 'delivered' };
  },
}));
vi.mock('./modules/sweep-central/session-title-sweep.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./modules/sweep-central/session-title-sweep.js')>()),
  runSessionTitleSweep: async () => undefined,
}));

import {
  _lastSweepTickStatsForTesting,
  SWEEP_INTERVAL_MS,
  SWEEP_TICK_STALL_MS,
  startHostSweep,
  stopHostSweep,
} from './host-sweep.js';
import { log } from './log.js';
// T6 orchestrator-reconciler now lives in this family module, registering at
// import — needed so the case below (which drives a whole real tick through
// the registry) actually finds it registered. See src/modules/index.ts.
import './modules/sweep-orchestrator/index.js';
// T13 (storage-maintenance), the probe for how far a tick got; its body is the
// storage worker mock above.
import './modules/sweep-storage/index.js';
import './modules/mcp-oauth/index.js';

describe('host sweep reschedule', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockRunReconcilerSweep.mockReset();
    activeSessions.rows = [];
    // Truncate, never reassign: the tripwire factory closed over THIS array.
    spawnAttempts.length = 0;
    storageRuns.count = 0;
    ownerPages.length = 0;
    pageFailures.remaining = 0;
  });

  afterEach(() => {
    stopHostSweep();
    vi.useRealTimers();
    // Both cases advance fake timers and run whole tick bodies, so this is the
    // assertion that actually fails if a seam mock above is ever weakened.
    expect(spawnAttempts).toEqual([]);
  });

  // Seam-2 R-8: carried unchanged, now driven through the duty registry.
  // `runReconcilerSweep` is the `orchestrator-reconciler` duty's whole body.
  it('re-arms the timer even when the tick body throws', async () => {
    mockRunReconcilerSweep.mockImplementation(() => {
      throw new Error('boom');
    });

    // waitFor, not a bare advance: a tick awaits real dynamic imports, before the reconciler and after it, and those
    // do not resolve on the timer queue. The next tick is armed only when this one ends, so the clock moves after that.
    const ticksBefore = _lastSweepTickStatsForTesting().ticks;
    const tickEnded = (n: number) =>
      vi.waitFor(() => expect(_lastSweepTickStatsForTesting().ticks).toBe(ticksBefore + n), { timeout: 30_000 });
    startHostSweep();
    await vi.waitFor(() => expect(mockRunReconcilerSweep).toHaveBeenCalledTimes(1));
    await tickEnded(1);

    // The whole point: a second tick happens after a throwing first one.
    await vi.advanceTimersByTimeAsync(SWEEP_INTERVAL_MS);
    await vi.waitFor(() => expect(mockRunReconcilerSweep).toHaveBeenCalledTimes(2));
    await tickEnded(2);
    await vi.advanceTimersByTimeAsync(SWEEP_INTERVAL_MS);
    await vi.waitFor(() => expect(mockRunReconcilerSweep).toHaveBeenCalledTimes(3));
  });

  // A tick that never SETTLES, where the case above throws. Live 2026-09-11: a
  // duty awaited through an event-loop stall never resumed, the chain never
  // re-armed, and the sweep stayed dead ~7h with no error (#637).
  it('abandons a tick stuck on a duty that never settles, names the duty, and keeps ticking', async () => {
    let release: () => void = () => {};
    mockRunReconcilerSweep.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const error = vi.spyOn(log, 'error').mockImplementation(() => {});

    startHostSweep();
    await vi.waitFor(() => expect(mockRunReconcilerSweep).toHaveBeenCalledTimes(1));
    expect(storageRuns.count).toBe(0);

    await vi.advanceTimersByTimeAsync(SWEEP_TICK_STALL_MS);
    await vi.waitFor(() =>
      expect(error).toHaveBeenCalledWith(
        'Host sweep tick stalled — abandoning it and rescheduling',
        expect.objectContaining({ duty: 'orchestrator-reconciler', window: 'tick:post-session' }),
      ),
    );

    // The next tick runs through, except that it never re-enters the duty
    // still stuck under the abandoned tick.
    await vi.advanceTimersByTimeAsync(SWEEP_INTERVAL_MS);
    await vi.waitFor(() => expect(storageRuns.count).toBe(1));
    expect(mockRunReconcilerSweep).toHaveBeenCalledTimes(1);

    // The stuck duty finally settles. The abandoned tick stops at its next
    // checkpoint instead of running the rest of its phase...
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(storageRuns.count).toBe(1);
    // ...and the next tick runs the duty again.
    await vi.advanceTimersByTimeAsync(SWEEP_INTERVAL_MS);
    await vi.waitFor(() => expect(mockRunReconcilerSweep).toHaveBeenCalledTimes(2));
    error.mockRestore();
  });

  it("pages the owner's DM when it abandons a stalled duty, and again only after the duty recovered and stuck again", async () => {
    let release: () => void = () => {};
    mockRunReconcilerSweep.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const error = vi.spyOn(log, 'error').mockImplementation(() => {});

    startHostSweep();
    await vi.waitFor(() => expect(mockRunReconcilerSweep).toHaveBeenCalledTimes(1));
    expect(ownerPages).toEqual([]);

    await vi.advanceTimersByTimeAsync(SWEEP_TICK_STALL_MS);
    await vi.waitFor(() => expect(ownerPages).toHaveLength(1));
    expect(ownerPages[0]).toMatchObject({ title: 'Host sweep stalled on orchestrator-reconciler', dmOnly: true });
    expect(ownerPages[0].body).toContain('sudo systemctl restart nanoclaw-v2');
    await vi.advanceTimersByTimeAsync(SWEEP_INTERVAL_MS);
    expect(ownerPages).toHaveLength(1);

    release();
    await vi.advanceTimersByTimeAsync(SWEEP_INTERVAL_MS);
    mockRunReconcilerSweep.mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)));
    await vi.advanceTimersByTimeAsync(SWEEP_INTERVAL_MS);
    await vi.advanceTimersByTimeAsync(SWEEP_TICK_STALL_MS);
    await vi.waitFor(() => expect(ownerPages).toHaveLength(2));
    release();
    await vi.advanceTimersByTimeAsync(0);
    error.mockRestore();
  });

  it('pages a stalled duty again on a later tick when the first page could not be sent', async () => {
    let release: () => void = () => {};
    mockRunReconcilerSweep.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    pageFailures.remaining = 1;
    const error = vi.spyOn(log, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});

    startHostSweep();
    await vi.waitFor(() => expect(mockRunReconcilerSweep).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(SWEEP_TICK_STALL_MS);
    await vi.waitFor(() => expect(ownerPages).toHaveLength(1));
    expect(ownerPages[0].code).toBe(1);

    await vi.advanceTimersByTimeAsync(SWEEP_INTERVAL_MS);
    await vi.waitFor(() => expect(ownerPages).toHaveLength(2));
    expect(ownerPages[1]).toMatchObject({ title: 'Host sweep stalled on orchestrator-reconciler', code: 0 });

    await vi.advanceTimersByTimeAsync(SWEEP_INTERVAL_MS);
    expect(ownerPages).toHaveLength(2);
    release();
    await vi.advanceTimersByTimeAsync(0);
    error.mockRestore();
    warn.mockRestore();
  });

  it('keeps paging OAuth integrations while the refresh duty is stuck under an abandoned tick', async () => {
    oauth.refreshHangs = true;
    const now = Date.now();
    oauth.rows = [
      {
        name: 'alpha-docs',
        agent_group_id: 'ag-test',
        mcp_url: 'https://alpha-docs.example.test/mcp',
        resource: null,
        grant_type: 'authorization_code',
        authorization_endpoint: 'https://auth.alpha-docs.example.test/authorize',
        token_endpoint: 'https://auth.alpha-docs.example.test/token',
        registration_endpoint: null,
        issuer: null,
        scopes: null,
        redirect_uri: 'http://127.0.0.1:8765/callback',
        bearer_secret_name: 'alpha-docs-bearer',
        bearer_secret_id: 'id-alpha-docs',
        host_pattern: 'alpha-docs.example.test',
        path_pattern: null,
        status: 'active',
        status_detail: null,
        expires_at: new Date(now + 5 * 60_000).toISOString(),
        last_refresh_at: new Date(now - 55 * 60_000).toISOString(),
        created_at: new Date(now - 120 * 60_000).toISOString(),
        updated_at: new Date(now - 55 * 60_000).toISOString(),
      },
    ];
    const error = vi.spyOn(log, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});

    startHostSweep();
    await vi.advanceTimersByTimeAsync(SWEEP_TICK_STALL_MS);
    await vi.advanceTimersByTimeAsync(3 * SWEEP_INTERVAL_MS);
    await vi.waitFor(() =>
      expect(ownerPages.map((p) => p.title)).toEqual(
        expect.arrayContaining([
          'Host sweep stalled on mcp-oauth-refresh',
          'OAuth integration alpha-docs: token expired',
        ]),
      ),
    );
    oauth.refreshHangs = false;
    oauth.rows = [];
    error.mockRestore();
    warn.mockRestore();
  });

  // A session the host cannot open used to return the same silent quiet-until
  // as a genuinely idle one, so 24 session dirs with no inbound.db were skipped
  // forever with zero log output.
  it('reports unreadable sessions instead of silently treating them as quiet', async () => {
    activeSessions.rows = [{ id: 'sess-unreadable', agent_group_id: 'gone', last_active: null }];
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});

    startHostSweep();
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith(
        'Host sweep: sessions skipped as UNREADABLE (not quiet)',
        expect.objectContaining({
          count: 1,
          samples: [{ sessionId: 'sess-unreadable', reason: 'agent group missing' }],
        }),
      ),
    );
    warn.mockRestore();
  });
});
