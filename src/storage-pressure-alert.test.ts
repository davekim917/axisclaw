import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  roleRows: [{ user_id: 'discord:owner-1' }],
  deliver: vi.fn().mockResolvedValue(undefined),
  ensureUserDm: vi.fn(),
  getDeliveryAdapter: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('./db/connection.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./db/connection.js')>()),
  getDb: () => ({ all: async () => mocks.roleRows }),
}));
vi.mock('./modules/permissions/user-dm.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./modules/permissions/user-dm.js')>()),
  ensureUserDm: (...args: unknown[]) => mocks.ensureUserDm(...args),
}));
vi.mock('./delivery.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./delivery.js')>()),
  getDeliveryAdapter: () => mocks.getDeliveryAdapter(),
}));
// NOT spread: log.ts installs process-wide uncaughtException/unhandledRejection
// handlers (including process.exit(1)) at module scope — importOriginal() would
// install those in this test file's worker. Kept as a complete stub instead.
// (davekim917/nanoclaw#355 review thread)
vi.mock('./log.js', () => ({
  setLogScrubber: vi.fn(),
  log: {
    info: vi.fn(),
    warn: (...args: unknown[]) => mocks.warn(...args),
    error: vi.fn(),
    debug: vi.fn(),
    fatal: vi.fn(),
  },
  isSurvivableIoError: vi.fn(() => false),
}));

import { _resetStoragePressureAlertForTesting, handleStoragePressureAlert } from './storage-pressure-alert.js';
import type { SessionReclaimReport, StorageReport } from './storage-manager.js';

function report(usagePct: number, sessionReclaim: SessionReclaimReport | null = null): StorageReport {
  const sizeBytes = 1_000_000;
  const usedBytes = Math.round((usagePct / 100) * sizeBytes);
  return {
    timestamp: '2026-07-19T00:00:00.000Z',
    mode: 'apply',
    policy: {
      enabled: true,
      filesystemPath: '/',
      cleanupThresholdPct: 85,
      admissionRefusePct: 90,
      idleArtifactMs: 1,
      worktreeReclaimMs: 1,
      sessionReclaimMs: 1,
      sessionReclaimPerTick: 50,
      sessionReclaimMaxMs: 120_000,
      sessionActiveCap: 0,
      regenerableSweepMs: 172_800_000,
      rescueRetentionMs: 2_592_000_000,
      scanCadenceMs: 1,
      dockerPruneCadenceMs: 21_600_000,
      dockerBuildCacheUnusedFor: '168h',
      cleanupTargetPct: 82,
      emergencyRetryMs: 60_000,
      candidateRetentionHours: 168,
      legacyImageGraceHours: 168,
    },
    filesystem: {
      before: { path: '/', sizeBytes, usedBytes, availableBytes: sizeBytes - usedBytes, usagePct },
      after: { path: '/', sizeBytes, usedBytes, availableBytes: sizeBytes - usedBytes, usagePct },
      actualReclaimedBytes: 12_345,
    },
    estimatedReclaimableBytes: 0,
    pressure: {
      level: usagePct >= 90 ? 'critical' : 'normal',
      cleanupTargetPct: 82,
      targetReached: usagePct <= 82,
      nextEmergencyRetryAt: '2026-07-19T00:01:00.000Z',
    },
    images: {
      dispositions: [
        {
          id: 'sha256:protected',
          repoTags: ['nanoclaw:stale-candidate'],
          createdAt: '2026-07-18T00:00:00.000Z',
          sizeBytes: 900_000,
          labels: {},
          disposition: 'protected',
          protectionReason: 'retention-lease',
          owner: 'stale-candidate',
          leaseExpiresAt: '2026-07-25T00:00:00.000Z',
        },
      ],
      protectedCount: 1,
      protectedBytes: 900_000,
      eligibleCount: 0,
      eligibleBytes: 0,
    },
    actions: [],
    pools: {
      'session-cache': { actions: 0, estimatedBytes: 0 },
      'thread-cache': { actions: 0, estimatedBytes: 0 },
      'topic-cache': { actions: 0, estimatedBytes: 0 },
      docker: { actions: 0, estimatedBytes: 0 },
    },
    skipped: {
      liveSessions: 0,
      liveThreads: 0,
      busySessions: 0,
      freshSessions: 0,
      freshThreads: 0,
      liveTopics: 0,
      freshTopics: 0,
      noManifestTrees: 0,
      unreadableTopics: 0,
      unreadableSessions: 0,
      noActivitySessions: 0,
      budgetDeferredSessions: 0,
    },
    sessionReclaim,
    warnings: [],
  };
}

describe('storage pressure administrator alerts', () => {
  const now = Date.parse('2026-07-19T00:00:00.000Z');

  beforeEach(() => {
    vi.clearAllMocks();
    _resetStoragePressureAlertForTesting();
    mocks.getDeliveryAdapter.mockReturnValue({ deliver: mocks.deliver });
    mocks.ensureUserDm.mockResolvedValue({ channel_type: 'discord', platform_id: 'dm-owner-1' });
  });

  it('sends one alert per pressure episode and repeats no sooner than six hours', async () => {
    await handleStoragePressureAlert(report(93), now);
    await handleStoragePressureAlert(report(93), now + 60_000);
    await handleStoragePressureAlert(report(93), now + 6 * 60 * 60 * 1000);

    expect(mocks.deliver).toHaveBeenCalledTimes(2);
    expect(mocks.deliver.mock.calls[0]?.[4]).toContain('Storage pressure remains critical');
    expect(mocks.deliver.mock.calls[0]?.[4]).toContain('stale-candidate');
  });

  it('resets deduplication after recovery below 90 percent', async () => {
    await handleStoragePressureAlert(report(93), now);
    await handleStoragePressureAlert(report(89), now + 60_000);
    await handleStoragePressureAlert(report(93), now + 120_000);

    expect(mocks.deliver).toHaveBeenCalledTimes(2);
  });

  it('alerts through exactly ONE bot even when the owner has identities on every platform', async () => {
    mocks.roleRows = [{ user_id: 'slack-a:owner' }, { user_id: 'slack-b:owner' }, { user_id: 'discord:owner' }];
    try {
      await handleStoragePressureAlert(report(93), now);
      expect(mocks.deliver).toHaveBeenCalledTimes(1);
      expect(mocks.ensureUserDm).toHaveBeenCalledTimes(1);
    } finally {
      mocks.roleRows = [{ user_id: 'discord:owner-1' }];
    }
  });

  it('fails over to the next identity only when the first is unreachable', async () => {
    mocks.roleRows = [{ user_id: 'slack-a:owner' }, { user_id: 'discord:owner' }];
    mocks.ensureUserDm.mockResolvedValueOnce(null).mockResolvedValueOnce({
      channel_type: 'discord',
      platform_id: 'dm-owner-1',
    });
    try {
      await handleStoragePressureAlert(report(93), now);
      expect(mocks.deliver).toHaveBeenCalledTimes(1);
      expect(mocks.ensureUserDm).toHaveBeenCalledTimes(2);
    } finally {
      mocks.roleRows = [{ user_id: 'discord:owner-1' }];
    }
  });

  it('fails safely when adapters or administrators are unreachable', async () => {
    mocks.getDeliveryAdapter.mockReturnValue(null);
    await expect(handleStoragePressureAlert(report(93), now)).resolves.toBeUndefined();

    _resetStoragePressureAlertForTesting();
    mocks.getDeliveryAdapter.mockReturnValue({ deliver: mocks.deliver });
    mocks.ensureUserDm.mockResolvedValue(null);
    await expect(handleStoragePressureAlert(report(93), now)).resolves.toBeUndefined();
    expect(mocks.deliver).not.toHaveBeenCalled();
    expect(mocks.warn).toHaveBeenCalled();
  });
});

describe('session reclaim stall alerts', () => {
  const now = Date.parse('2026-11-24T12:00:00.000Z');
  const HOUR = 60 * 60 * 1000;
  const iso = (ms: number) => new Date(ms).toISOString();

  function stalled(overrides: Partial<SessionReclaimReport> = {}): SessionReclaimReport {
    return {
      eligible: 120,
      selected: 50,
      archived: 0,
      failed: 0,
      skipped: {
        deadline: 50,
        'cleanup-claim-held': 0,
        'container-running': 0,
        'open-work': 0,
        'activity-changed': 0,
        'row-claim-lost': 0,
        'row-changed-after-archive': 0,
        unremovable: 0,
      },
      oldestEligibleSince: iso(now - 60 * 24 * HOUR),
      lastArchivedAt: iso(now - 25 * HOUR),
      ...overrides,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    _resetStoragePressureAlertForTesting();
    mocks.getDeliveryAdapter.mockReturnValue({ deliver: mocks.deliver });
    mocks.ensureUserDm.mockResolvedValue({ channel_type: 'discord', platform_id: 'dm-owner-1' });
  });

  it('alerts once per episode below the pressure line, on the first pass after a restart', async () => {
    await handleStoragePressureAlert(report(74, stalled()), now);
    await handleStoragePressureAlert(report(74, stalled()), now + HOUR);

    expect(mocks.deliver).toHaveBeenCalledTimes(1);
    const text = mocks.deliver.mock.calls[0]?.[4] as string;
    expect(text).toContain('Session reclaim has archived nothing for 25h while 120 sessions are eligible');
    expect(text).toContain('Last pass: selected 50, failed 0, skipped deadline 50.');
  });

  it('waits out 24 hours, and a pass that scanned nothing neither starts nor ends the wait', async () => {
    await handleStoragePressureAlert(report(74, stalled({ lastArchivedAt: iso(now - 23 * HOUR) })), now);
    await handleStoragePressureAlert(report(74, null), now + 2 * HOUR);
    expect(mocks.deliver).not.toHaveBeenCalled();

    await handleStoragePressureAlert(report(74, stalled({ lastArchivedAt: iso(now - 23 * HOUR) })), now + 2 * HOUR);
    await handleStoragePressureAlert(report(74, null), now + 3 * HOUR);
    await handleStoragePressureAlert(report(74, stalled({ lastArchivedAt: iso(now - 23 * HOUR) })), now + 4 * HOUR);
    expect(mocks.deliver).toHaveBeenCalledTimes(1);
  });

  it('an archive ends the episode, and the next 24-hour stall alerts again', async () => {
    await handleStoragePressureAlert(report(74, stalled()), now);
    await handleStoragePressureAlert(report(74, stalled({ archived: 3, lastArchivedAt: iso(now + HOUR) })), now + HOUR);
    await handleStoragePressureAlert(report(74, stalled({ lastArchivedAt: iso(now + HOUR) })), now + 24 * HOUR);
    expect(mocks.deliver).toHaveBeenCalledTimes(1);

    await handleStoragePressureAlert(report(74, stalled({ lastArchivedAt: iso(now + HOUR) })), now + 25 * HOUR);
    expect(mocks.deliver).toHaveBeenCalledTimes(2);
  });

  it('keeps one episode while the backlog persists, even when its anchor moves', async () => {
    await handleStoragePressureAlert(report(74, stalled()), now);
    const overflowOnly = stalled({ oldestEligibleSince: null, lastArchivedAt: null });
    await handleStoragePressureAlert(report(74, overflowOnly), now + HOUR);
    await handleStoragePressureAlert(report(74, overflowOnly), now + 26 * HOUR);

    expect(mocks.deliver).toHaveBeenCalledTimes(1);
  });

  it('ends the episode on an archive made by a pass it never saw', async () => {
    await handleStoragePressureAlert(report(74, stalled()), now);
    await handleStoragePressureAlert(report(74, stalled({ lastArchivedAt: iso(now + HOUR) })), now + 2 * HOUR);
    await handleStoragePressureAlert(report(74, stalled({ lastArchivedAt: iso(now + HOUR) })), now + 25 * HOUR);

    expect(mocks.deliver).toHaveBeenCalledTimes(2);
  });

  it('counts a backlog from when it became eligible, not from a quiet spell before it', async () => {
    await handleStoragePressureAlert(
      report(74, stalled({ oldestEligibleSince: iso(now - HOUR), lastArchivedAt: iso(now - 30 * 24 * HOUR) })),
      now,
    );
    expect(mocks.deliver).not.toHaveBeenCalled();
  });

  it('times an overflow-only backlog from its first sighting', async () => {
    const overflowOnly = stalled({ oldestEligibleSince: null, lastArchivedAt: null });
    await handleStoragePressureAlert(report(74, overflowOnly), now);
    await handleStoragePressureAlert(report(74, overflowOnly), now + 23 * HOUR);
    expect(mocks.deliver).not.toHaveBeenCalled();

    await handleStoragePressureAlert(report(74, overflowOnly), now + 24 * HOUR);
    expect(mocks.deliver).toHaveBeenCalledTimes(1);
    expect(mocks.deliver.mock.calls[0]?.[4]).toContain('Last archive: never.');
  });

  it('stays quiet with no backlog', async () => {
    await handleStoragePressureAlert(report(74, stalled({ eligible: 0, selected: 0, lastArchivedAt: null })), now);
    expect(mocks.deliver).not.toHaveBeenCalled();
  });
});
