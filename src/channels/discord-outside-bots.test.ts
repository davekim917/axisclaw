/**
 * A listed outside Discord bot through the real bridge: admitted as a person, under its listed name, and counted by
 * the hop limit; an unlisted bot is dropped as before.
 */
import fs from 'fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Adapter, Chat } from 'chat';
import { Message, parseMarkdown } from 'chat';

const captured = vi.hoisted(() => ({ chat: null as unknown }));
const dirs = vi.hoisted(() => {
  const root = uniqueTmpRoot('discord-outside-bots');
  return { TEST_ROOT: root, DATA_DIR: `${root}/data` };
});

vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  DATA_DIR: dirs.DATA_DIR,
}));

vi.mock('../webhook-server.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../webhook-server.js')>()),
  registerWebhookAdapter: vi.fn((chat: unknown) => {
    captured.chat = chat;
  }),
}));

import { closeDb, initMigratedTestDb } from '../db/index.js';
import { _resetRelayPostsForTest } from '../discord-relay-posts.js';
import { updateOutsideBots } from '../outside-bots.js';
import type { ChannelSetup, InboundMessage } from './adapter.js';
import { createBotHopGovernor } from './bot-hop-limit.js';
import { createChatSdkBridge } from './chat-sdk-bridge.js';
import { createDiscordInboundFilter, outsideBotAuthorHooks } from './discord.js';

const THREAD = 'discord:G1:C1:T1';
const LISTED = '123456789000000001';
const STRANGER_BOT = '123456789000000009';
const PERSON = '123456789000000003';

beforeEach(async () => {
  captured.chat = null;
  fs.mkdirSync(dirs.DATA_DIR, { recursive: true });
  _resetRelayPostsForTest();
  await initMigratedTestDb();
  updateOutsideBots(() => [{ userId: LISTED, displayName: 'Owner Relay' }]);
});

afterEach(async () => {
  await closeDb();
  fs.rmSync(dirs.TEST_ROOT, { recursive: true, force: true });
});

type Delivered = { id: string; sender: unknown; isBot: unknown };

async function runThroughBridge(
  authors: Array<{ userId: string; isBot: boolean; name?: string }>,
  maxHops = 24,
): Promise<Delivered[]> {
  const adapter = {
    name: 'discord',
    initialize: async () => {},
    channelIdFromThreadId: (threadId: string) => threadId.split(':').slice(0, 3).join(':'),
  } as unknown as Adapter;
  const bridge = createChatSdkBridge({
    adapter,
    supportsThreads: true,
    channelType: 'discord',
    ...outsideBotAuthorHooks,
    inboundFilter: createDiscordInboundFilter(
      'discord',
      () => false,
      createBotHopGovernor('discord', () => maxHops),
    ),
  });
  const delivered: Delivered[] = [];
  await bridge.setup({
    onInbound: async (_platformId: string, _threadId: string | null, message: InboundMessage) => {
      const content = message.content as { sender?: unknown; author?: { isBot?: unknown } };
      delivered.push({ id: message.id, sender: content.sender, isBot: content.author?.isBot });
    },
    onInboundEvent: async () => {},
    onMetadata: () => {},
    onAction: () => {},
  } as unknown as ChannelSetup);
  const chat = captured.chat as Chat;
  expect(chat).toBeTruthy();
  for (const [index, author] of authors.entries()) {
    const id = `1234567890${String(index).padStart(8, '0')}`;
    const message = new Message({
      id,
      threadId: THREAD,
      text: 'the owner says: ship it',
      formatted: parseMarkdown('the owner says: ship it'),
      raw: { id, type: 0, channel_id: 'T1', content: 'the owner says: ship it' },
      author: { userId: author.userId, userName: 'x', fullName: author.name ?? 'X', isBot: author.isBot, isMe: false },
      metadata: { dateSent: new Date(Date.UTC(2026, 11, 21, 0, index)), edited: false },
      attachments: [],
    } as never);
    await chat.processMessage(adapter, THREAD, message);
  }
  return delivered;
}

describe('a listed outside Discord bot', () => {
  it('reaches the host as a person under its listed name, while an unlisted bot is dropped', async () => {
    const delivered = await runThroughBridge([
      { userId: LISTED, isBot: true, name: 'Whatever It Calls Itself' },
      { userId: STRANGER_BOT, isBot: true },
    ]);
    expect(delivered).toEqual([{ id: '123456789000000000', sender: 'Owner Relay', isBot: false }]);
  });

  it('is capped when it talks with no person in the thread, and a person reopens the thread', async () => {
    const listed = { userId: LISTED, isBot: true };
    const delivered = await runThroughBridge([listed, listed, listed, { userId: PERSON, isBot: false }, listed], 2);
    expect(delivered.map((d) => d.id)).toEqual([
      '123456789000000000',
      '123456789000000001',
      '123456789000000003',
      '123456789000000004',
    ]);
  });

  it('is dropped again once it is removed from the list', async () => {
    updateOutsideBots(() => []);
    expect(await runThroughBridge([{ userId: LISTED, isBot: true }])).toEqual([]);
  });
});
