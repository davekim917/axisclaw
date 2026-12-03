import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The registry's live adapter map has no injection seam (adapters self-register on import and are instantiated by
// initChannelAdapters), so permalink resolution is exercised through a mocked lookup.
vi.mock('./channels/channel-registry.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./channels/channel-registry.js')>()),
  getChannelAdapter: vi.fn(() => undefined),
}));

import { getChannelAdapter } from './channels/channel-registry.js';
import { closeDb, getDb, initMigratedTestDb } from './db/index.js';
import { threadChannelKey, threadPermalink, threadPlatformId, UNKNOWN_CHANNEL_KEY } from './thread-links.js';

async function addMessagingGroup(id: string, channelType: string, platformId: string): Promise<void> {
  await getDb().run(
    'INSERT INTO messaging_groups (id, channel_type, instance, platform_id, created_at) VALUES (?, ?, ?, ?, ?)',
    id,
    channelType,
    channelType,
    platformId,
    new Date().toISOString(),
  );
}

beforeEach(async () => {
  await initMigratedTestDb();
  vi.mocked(getChannelAdapter).mockImplementation(() => undefined);
});

afterEach(async () => {
  await closeDb();
  vi.clearAllMocks();
});

describe('threadChannelKey', () => {
  const known = new Set([
    'slack:CTESTCHAN01',
    'slack:DTESTUSER01',
    'discord:123456789012345678:123456789098765432',
    'discord:@me:123456789055556666',
  ]);

  it('takes the middle segment of a standard three-part Slack thread id', () => {
    expect(threadChannelKey('slack:CTESTCHAN01:1700000000.444444', known)).toBe('slack:CTESTCHAN01');
    // …and without the wiring directory, from the shape alone.
    expect(threadChannelKey('slack:COTHERCHAN2:1700000000.555555')).toBe('slack:COTHERCHAN2');
  });

  it('collapses every thread in one channel to the same key', () => {
    const a = threadChannelKey('slack:CTESTCHAN01:1700000000.444444', known);
    const b = threadChannelKey('slack:CTESTCHAN01:1700000000.333333', known);
    expect(a).toBe(b);
  });

  it('keeps Slack DM ids (channel segment beginning D) as their own channel', () => {
    expect(threadChannelKey('slack:DTESTUSER01:1700000000.111111', known)).toBe('slack:DTESTUSER01');
    // One-colon form — a DM thread id with no timestamp at all.
    expect(threadChannelKey('slack:DTESTUSER01', known)).toBe('slack:DTESTUSER01');
    // Trailing empty timestamp, present in the live data.
    expect(threadChannelKey('slack:DTESTUSER02:')).toBe('slack:DTESTUSER02');
  });

  it('keeps Discord guild AND channel snowflakes — the middle segment alone is the guild', () => {
    const general = 'discord:123456789012345678:123456789098765432';
    expect(threadChannelKey(`${general}:123456789033334444`, known)).toBe(general);
    expect(threadChannelKey(general, known)).toBe(general);
    // Two different channels in the SAME guild must not collapse together.
    expect(threadChannelKey('discord:123456789012345678:123456789011112222')).not.toBe(threadChannelKey(general));
    expect(threadChannelKey('discord:@me:123456789055556666', known)).toBe('discord:@me:123456789055556666');
  });

  it('buckets the tasks pseudo-channel', () => {
    expect(threadChannelKey('system:tasks:example-task-0001')).toBe('system:tasks');
    expect(threadChannelKey('system:tasks:example-task-0002')).toBe('system:tasks');
  });

  it('degrades legacy bare thread ids to one stable bucket', () => {
    expect(threadChannelKey('1700000000.222222')).toBe(UNKNOWN_CHANNEL_KEY);
    expect(threadChannelKey('spawn-abcdef0123456789')).toBe(UNKNOWN_CHANNEL_KEY);
  });

  it('never throws on a malformed id', () => {
    for (const bad of [null, undefined, '', '   ', ':', '::', ':foo', 'slack:', 'discord:123456789012345678']) {
      expect(() => threadChannelKey(bad)).not.toThrow();
      expect(threadChannelKey(bad)).toBe(UNKNOWN_CHANNEL_KEY);
    }
  });
});

describe('threadPermalink — multi-workspace adapter resolution', () => {
  /** Registers adapters under EXACT channel-type keys, the way a live install does. */
  function registerAdapters(byChannelType: Record<string, { permalink?: (p: string, t: string) => string | null }>) {
    vi.mocked(getChannelAdapter).mockImplementation(
      (key: string) => byChannelType[key] as ReturnType<typeof getChannelAdapter>,
    );
  }

  it('resolves through the workspace-specific channel_type the thread’s channel is wired to', async () => {
    await addMessagingGroup('mg-a', 'slack-acme-support', 'slack:C0AAA');

    // Only the workspace-specific key is registered: the bare "slack" prefix is not an adapter key in a
    // multi-workspace install.
    registerAdapters({
      'slack-acme-support': { permalink: (p, t) => `https://acme.slack.com/archives/${p}/${t}` },
    });

    expect(await threadPermalink('slack:C0AAA:1700000000.000100')).toBe(
      'https://acme.slack.com/archives/slack:C0AAA/slack:C0AAA:1700000000.000100',
    );
  });

  it('falls back to the bare platform prefix for a single-workspace install', async () => {
    // No messaging_groups row for this channel at all — the prefix IS the key.
    registerAdapters({ slack: { permalink: () => 'https://one.slack.com/archives/C0BBB/p1700000000000100' } });

    expect(await threadPermalink('slack:C0BBB:1700000000.000100')).toBe(
      'https://one.slack.com/archives/C0BBB/p1700000000000100',
    );
  });

  it('skips a sibling type whose adapter is offline and keeps trying the rest', async () => {
    await addMessagingGroup('mg-b1', 'slack-acme-alpha', 'slack:C0CCC');
    await addMessagingGroup('mg-b2', 'slack-acme-beta', 'slack:C0CCC');

    // alpha sorts first but is not registered; beta must still answer.
    registerAdapters({ 'slack-acme-beta': { permalink: () => 'https://acme.slack.com/archives/C0CCC/p1' } });

    expect(await threadPermalink('slack:C0CCC:1700000000.000100')).toBe('https://acme.slack.com/archives/C0CCC/p1');
  });

  it('returns null for a platform no adapter owns — including non-channel thread ids', async () => {
    registerAdapters({ 'slack-acme-support': { permalink: () => 'https://acme.slack.com/archives/x/p1' } });

    // A task thread id ('system:tasks:<slug>') is not a channel and must not
    // be talked into one.
    expect(await threadPermalink('system:tasks:nightly-sweep-f2ee')).toBeNull();
    expect(await threadPermalink('teams:19:meeting')).toBeNull();
  });

  it('never throws when the owning adapter does', async () => {
    await addMessagingGroup('mg-c', 'slack-acme-support', 'slack:C0DDD');
    registerAdapters({
      'slack-acme-support': {
        permalink: () => {
          throw new Error('adapter exploded');
        },
      },
    });

    expect(await threadPermalink('slack:C0DDD:1700000000.000100')).toBeNull();
  });
});

describe('threadPlatformId — the channel key, whatever shape the platform uses', () => {
  it('resolves a Discord thread to its CHANNEL, not its guild', async () => {
    // A fixed two-segment slice would yield `discord:<guild>`, which matches no row.
    await addMessagingGroup('mg-d', 'discord', 'discord:guild-1:chan-1');
    expect(await threadPlatformId('discord:guild-1:chan-1:thread-1')).toBe('discord:guild-1:chan-1');
  });

  it('still resolves a Slack thread to its channel', async () => {
    await addMessagingGroup('mg-s', 'slack', 'slack:chan-1');
    expect(await threadPlatformId('slack:chan-1:ts-1')).toBe('slack:chan-1');
  });

  it('falls back to the two-segment key when nothing matches', async () => {
    // A task session's thread has no channel at all, and callers JOIN on the
    // result — a miss has to stay a harmless miss rather than throw.
    expect(await threadPlatformId('system:tasks:example-series-0001')).toBe('system:tasks');
    expect(await threadPlatformId('slack:chan-unwired:ts-1')).toBe('slack:chan-unwired');
  });
});
