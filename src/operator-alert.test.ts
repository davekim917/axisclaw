import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  roleRows: [] as Array<{ user_id: string; priority?: number }>,
  deliver: vi.fn<(...a: unknown[]) => Promise<string>>(),
  ensureUserDm: vi.fn(),
  adapter: null as unknown,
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
  getDeliveryAdapter: () => mocks.adapter,
}));
vi.mock('./log.js', () => ({
  setLogScrubber: vi.fn(),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
  isSurvivableIoError: vi.fn(() => false),
}));

import {
  HOST_NOTICE_HEADER,
  OPERATOR_ALERT_DEADLINE_MS,
  OPERATOR_ALERT_STEP_TIMEOUT_MS,
  notifyOperators,
} from './operator-alert.js';
import { registerSecrets } from './secret-scrubber.js';
import type { Adapter } from 'chat';
import { createChatSdkBridge } from './channels/chat-sdk-bridge.js';

beforeEach(() => {
  mocks.roleRows = [{ user_id: 'discord:owner-1' }];
  mocks.deliver.mockReset().mockResolvedValue('plat-1');
  mocks.ensureUserDm.mockReset().mockResolvedValue({ channel_type: 'discord', platform_id: 'dm-1' });
  mocks.adapter = { deliver: mocks.deliver };
});

describe('notifyOperators', () => {
  it('delivers to the owner and reports a real receipt', async () => {
    expect(await notifyOperators('something broke')).toBe(true);
    expect(mocks.deliver).toHaveBeenCalledTimes(1);
  });

  it('reports FAILURE when there is no adapter, so no caller stamps a cooldown on nothing', async () => {
    mocks.adapter = null;
    expect(await notifyOperators('something broke')).toBe(false);
  });

  it('reports failure when no owner or global admin exists', async () => {
    mocks.roleRows = [];
    expect(await notifyOperators('something broke')).toBe(false);
    expect(mocks.deliver).not.toHaveBeenCalled();
  });

  it('reports failure when every recipient send throws', async () => {
    mocks.deliver.mockRejectedValue(new Error('slack down'));
    expect(await notifyOperators('something broke')).toBe(false);
  });

  it('a delivery that never settles is a failed recipient, not a suspended caller', async () => {
    vi.useFakeTimers();
    try {
      mocks.roleRows = [{ user_id: 'discord:owner-1' }, { user_id: 'slack:admin-2' }];
      mocks.deliver.mockReset();
      mocks.deliver.mockImplementationOnce(() => new Promise<string>(() => undefined)).mockResolvedValueOnce('plat-2');

      const result = notifyOperators('something broke');
      await vi.advanceTimersByTimeAsync(OPERATOR_ALERT_STEP_TIMEOUT_MS);

      // Failed over to the next recipient exactly as a throw would.
      expect(await result).toBe(true);
      expect(mocks.deliver).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports failure, and returns, when every step hangs', async () => {
    vi.useFakeTimers();
    try {
      mocks.roleRows = [{ user_id: 'discord:owner-1' }, { user_id: 'slack:admin-2' }];
      mocks.ensureUserDm.mockReset();
      mocks.ensureUserDm.mockImplementationOnce(() => new Promise(() => undefined));
      mocks.ensureUserDm.mockResolvedValueOnce({ channel_type: 'slack', platform_id: 'dm-2' });
      mocks.deliver.mockReset().mockImplementation(() => new Promise<string>(() => undefined));

      const result = notifyOperators('something broke');
      await vi.advanceTimersByTimeAsync(2 * OPERATOR_ALERT_STEP_TIMEOUT_MS);

      expect(await result).toBe(false);
      expect(mocks.deliver).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds the whole call, however many recipients hang', async () => {
    vi.useFakeTimers();
    try {
      mocks.roleRows = Array.from({ length: 25 }, (_, i) => ({ user_id: `slack:admin-${i}` }));
      mocks.deliver.mockReset().mockImplementation(() => new Promise<string>(() => undefined));

      let settled: boolean | undefined;
      const result = notifyOperators('something broke').then((r) => (settled = r));
      await vi.advanceTimersByTimeAsync(OPERATOR_ALERT_DEADLINE_MS - 1);
      expect(settled).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);

      expect(await result).toBe(false);
      // The deadline, not the recipient count, decided how many were tried.
      expect(mocks.deliver).toHaveBeenCalledTimes(
        Math.ceil(OPERATOR_ALERT_DEADLINE_MS / OPERATOR_ALERT_STEP_TIMEOUT_MS),
      );
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not start a send with no time left to wait for it', async () => {
    vi.useFakeTimers();
    try {
      mocks.roleRows = [{ user_id: 'slack:admin-1' }, { user_id: 'slack:admin-2' }];
      // DM resolution answers, but the deadline has passed by the time it does.
      mocks.ensureUserDm.mockReset().mockImplementation(async () => {
        vi.setSystemTime(Date.now() + OPERATOR_ALERT_DEADLINE_MS);
        return { channel_type: 'slack', platform_id: 'dm' };
      });

      expect(await notifyOperators('something broke')).toBe(false);

      // An abandoned send can still land; one never started cannot.
      expect(mocks.deliver).not.toHaveBeenCalled();
      expect(mocks.ensureUserDm).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends through ONE bot only, even with several owner rows', async () => {
    mocks.roleRows = [{ user_id: 'discord:owner-1' }, { user_id: 'slack:owner-1' }];
    expect(await notifyOperators('something broke')).toBe(true);
    expect(mocks.deliver).toHaveBeenCalledTimes(1);
  });

  it('tries the primary Discord bot before its siblings, keeping every other route in its usual place', async () => {
    mocks.roleRows = [
      { user_id: 'discord-codex:owner-1', priority: 0 },
      { user_id: 'discord-opencode:owner-1', priority: 0 },
      { user_id: 'discord:owner-1', priority: 0 },
      { user_id: 'slack-team:owner-1', priority: 0 },
      { user_id: 'slack:owner-1', priority: 0 },
      { user_id: 'discord-codex:admin-2', priority: 1 },
      { user_id: 'discord:admin-2', priority: 1 },
    ];
    mocks.ensureUserDm.mockResolvedValue(null);
    expect(await notifyOperators('something broke')).toBe(false);
    expect(mocks.ensureUserDm.mock.calls.map((c) => c[0])).toEqual([
      'discord:owner-1',
      'discord-codex:owner-1',
      'discord-opencode:owner-1',
      'slack-team:owner-1',
      'slack:owner-1',
      'discord:admin-2',
      'discord-codex:admin-2',
    ]);
  });

  it('opens every alert with a line saying the host sent it, not the agent', async () => {
    await notifyOperators('something broke');
    const body = JSON.parse(mocks.deliver.mock.calls[0]![4] as string) as { text: string };
    expect(body.text).toBe(`${HOST_NOTICE_HEADER}\nsomething broke`);
  });

  it('with requireCompleteDelivery, an alert whose continuation fails through the real bridge is not delivered', async () => {
    let posts = 0;
    const bridge = createChatSdkBridge({
      adapter: {
        name: 'stub',
        postMessage: async () => {
          posts += 1;
          if (posts === 2) throw new Error('connection reset');
          return { id: `id-${posts}`, threadId: 'x', raw: {} };
        },
      } as unknown as Adapter,
      supportsThreads: true,
      maxTextLength: 120,
    });
    mocks.adapter = {
      deliver: (_type: string, platformId: string, threadId: string | null, kind: string, content: string) =>
        bridge.deliver(platformId, threadId, { kind, content: JSON.parse(content) }),
    };
    const long = `${'A'.repeat(100)}\n${'B'.repeat(100)}`;

    expect(await notifyOperators(long, {}, { requireCompleteDelivery: true })).toBe(false);
    posts = 0;
    expect(await notifyOperators(long)).toBe(true);
  });

  it('with ownersOnly, never falls over to an admin', async () => {
    mocks.roleRows = [
      { user_id: 'discord:owner-1', priority: 0 },
      { user_id: 'slack:admin-2', priority: 1 },
    ];
    mocks.deliver.mockRejectedValue(new Error('down'));
    expect(await notifyOperators('something broke', {}, { ownersOnly: true })).toBe(false);
    expect(mocks.ensureUserDm.mock.calls.flat()).toEqual(['discord:owner-1']);
  });

  it('falls over to the next recipient when the first is unreachable', async () => {
    mocks.roleRows = [{ user_id: 'discord:owner-1' }, { user_id: 'slack:owner-1' }];
    mocks.ensureUserDm.mockResolvedValueOnce(null);
    expect(await notifyOperators('something broke')).toBe(true);
    expect(mocks.deliver).toHaveBeenCalledTimes(1);
  });

  // Codex round 3, P1. The registry resolves adapters by EXACT key
  // (`getChannelAdapterExact(instance ?? channelType)`), so on a multi-bot
  // install an alert sent without the instance looks up a bare `discord`
  // adapter that does not exist — undeliverable — or reaches the wrong bot.
  // This PR exists because the previous notification path was undeliverable
  // when it mattered; shipping a second one would fix nothing.
  it("routes through the owner DM's resolved adapter instance", async () => {
    mocks.ensureUserDm.mockResolvedValue({
      channel_type: 'discord',
      platform_id: 'dm-1',
      instance: 'discord-ops-bot',
    });
    expect(await notifyOperators('something broke')).toBe(true);
    // 7th argument is the instance the registry keys on.
    expect(mocks.deliver.mock.calls[0]![6]).toBe('discord-ops-bot');
  });

  it('falls back to the channel type when the DM has no named instance', async () => {
    mocks.ensureUserDm.mockResolvedValue({ channel_type: 'discord', platform_id: 'dm-1', instance: null });
    expect(await notifyOperators('something broke')).toBe(true);
    expect(mocks.deliver.mock.calls[0]![6]).toBe('discord');
  });

  it('scrubs secrets out of the alert body', async () => {
    // Alerts quote what failed, and what failed is often agent or command
    // output. The outbound scrubber in delivery.ts is not on this path.
    registerSecrets({ TEST_TOKEN: 'sk-super-secret-value' });
    await notifyOperators('the task died carrying sk-super-secret-value in its output');
    const body = JSON.parse(mocks.deliver.mock.calls[0]![4] as string) as { text: string };
    expect(body.text).not.toContain('sk-super-secret-value');
    expect(body.text).toContain('[REDACTED]');
  });
});
