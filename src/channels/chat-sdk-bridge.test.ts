import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Adapter, AdapterPostableMessage, RawMessage } from 'chat';

import { parseMarkdown } from 'chat';

import {
  createChatSdkBridge,
  parseRetryAfterMs,
  reconstructInboundText,
  resolveQuotedReply,
  splitForLimit,
} from './chat-sdk-bridge.js';
import { hostRelayBlocks, isSlackHostRelay } from './slack-host-relay.js';
import type { Message as ChatMessage } from 'chat';
import { parseMessageFlags } from '../flag-parser.js';

function stubAdapter(partial: Partial<Adapter>): Adapter {
  return { name: 'stub', ...partial } as unknown as Adapter;
}

interface RecordedPost {
  threadId: string;
  body: { markdown?: string; raw?: string };
}

/**
 * Build a bridge over a stub adapter that records every postMessage body so
 * tests can assert which delivery shape (markdown vs raw) was used.
 */
function recordingBridge(opts: {
  transformOutboundText?: (t: string) => string;
  transformOutboundMarkdown?: (t: string) => string;
}): { bridge: ReturnType<typeof createChatSdkBridge>; posts: RecordedPost[] } {
  const posts: RecordedPost[] = [];
  const adapter = stubAdapter({
    name: 'stub',
    channelIdFromThreadId: (t: string) => t,
    postMessage: async (threadId: string, body: { markdown?: string; raw?: string }) => {
      posts.push({ threadId, body });
      return { id: 'msg-stub', threadId, raw: {} };
    },
  } as unknown as Partial<Adapter>);
  const bridge = createChatSdkBridge({
    adapter,
    supportsThreads: true,
    ...opts,
  });
  return { bridge, posts };
}

interface PostCall {
  threadId: string;
  message: AdapterPostableMessage;
}

function makePostCapture() {
  const calls: PostCall[] = [];
  const postMessage = async (threadId: string, message: AdapterPostableMessage): Promise<RawMessage<unknown>> => {
    calls.push({ threadId, message });
    return { id: 'msg-stub', threadId, raw: {} };
  };
  return { calls, postMessage };
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe('splitForLimit', () => {
  it('returns a single chunk when text fits', () => {
    expect(splitForLimit('short text', 100)).toEqual(['short text']);
  });

  it('splits on paragraph boundaries when available', () => {
    const text = 'para one line one\npara one line two\n\npara two line one\npara two line two';
    const chunks = splitForLimit(text, 40);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(40);
  });

  it('falls back to line boundaries when no paragraph fits', () => {
    const text = 'alpha\nbravo\ncharlie\ndelta\necho\nfoxtrot';
    const chunks = splitForLimit(text, 15);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(15);
  });

  it('hard-cuts when no whitespace is available', () => {
    const text = 'a'.repeat(100);
    const chunks = splitForLimit(text, 30);
    expect(chunks.length).toBe(Math.ceil(100 / 30));
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(30);
    expect(chunks.join('')).toBe(text);
  });
});

describe('createChatSdkBridge', () => {
  // The bridge is now transport-only: forward inbound events, relay outbound
  // ops. All per-wiring engage / accumulate / drop / subscribe decisions live
  // in the router (src/router.ts routeInbound / evaluateEngage) and are
  // exercised by host-core.test.ts end-to-end. These tests only cover the
  // bridge's narrow, platform-adjacent surface.

  it('omits openDM when the underlying Chat SDK adapter has none', () => {
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({}),
      supportsThreads: false,
    });
    expect(bridge.openDM).toBeUndefined();
  });

  it('exposes openDM when the underlying adapter has one, and delegates directly', async () => {
    const openDMCalls: string[] = [];
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({
        openDM: async (userId: string) => {
          openDMCalls.push(userId);
          return `thread::${userId}`;
        },
        channelIdFromThreadId: (threadId: string) => `stub:${threadId.replace(/^thread::/, '')}`,
      }),
      supportsThreads: false,
    });
    expect(bridge.openDM).toBeDefined();
    const platformId = await bridge.openDM!('user-42');
    // Delegation: adapter.openDM → adapter.channelIdFromThreadId, no chat.openDM in between.
    expect(openDMCalls).toEqual(['user-42']);
    expect(platformId).toBe('stub:user-42');
  });

  it('exposes subscribe (lets the router initiate thread subscription on mention-sticky engage)', () => {
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({}),
      supportsThreads: true,
    });
    expect(typeof bridge.subscribe).toBe('function');
  });
});

describe('createChatSdkBridge — fetchThreadHistory anchor', () => {
  // Discord auto-creates a thread when a user replies to a channel-root
  // message; the parent message lives in the parent channel, outside what
  // `fetchMessages(threadId)` returns. The fetchThreadAnchor hook prepends
  // that anchor so the agent's first wake inside the thread sees what the
  // user is replying to.

  function adapterWithFetchMessages(
    msgs: Array<{ id: string; text: string; sender: string; iso: string; userId?: string }>,
  ) {
    return stubAdapter({
      fetchMessages: async () => ({
        messages: msgs.map((m) => ({
          id: m.id,
          text: m.text,
          author: { userId: m.userId, fullName: m.sender, userName: m.sender, isMe: false },
          metadata: { dateSent: new Date(m.iso) },
        })),
      }),
    } as unknown as Partial<Adapter>);
  }

  it('prepends the anchor messages returned by fetchThreadAnchor (M0 + M1, in chronological order)', async () => {
    const bridge = createChatSdkBridge({
      adapter: adapterWithFetchMessages([
        { id: 'in-1', text: 'reply inside thread', sender: 'Operator', iso: '2026-05-03T13:00:00Z' },
      ]),
      supportsThreads: true,
      fetchThreadAnchor: async () => [
        {
          sender: 'Example Agent',
          text: 'wiki lint findings — 3 categories',
          timestamp: '2026-05-03T10:00:00Z',
          isAnchor: true,
        },
        {
          sender: 'Operator',
          text: '@Example Agent fix stale claims',
          timestamp: '2026-05-03T10:30:00Z',
          isAnchor: true,
        },
      ],
    });
    const history = await bridge.fetchThreadHistory!('discord:g:c:t', { limit: 50 });
    expect(history).toHaveLength(3);
    expect(history[0].text).toBe('wiki lint findings — 3 categories');
    expect(history[0].isAnchor).toBe(true);
    expect(history[1].text).toBe('@Example Agent fix stale claims');
    expect(history[1].isAnchor).toBe(true);
    expect(history[2].sender).toBe('Operator');
    expect(history[2].isAnchor).toBeUndefined();
  });

  it('skips the anchor when fetchThreadAnchor returns null (forum threads, channel root, errors)', async () => {
    const bridge = createChatSdkBridge({
      adapter: adapterWithFetchMessages([
        { id: 'in-1', text: 'reply inside thread', sender: 'Operator', iso: '2026-05-03T12:00:00Z' },
      ]),
      supportsThreads: true,
      fetchThreadAnchor: async () => null,
    });
    const history = await bridge.fetchThreadHistory!('discord:g:c:t', { limit: 50 });
    expect(history).toHaveLength(1);
    expect(history[0].sender).toBe('Operator');
  });

  it('does not duplicate when the anchor is already in the in-thread results (forum threads)', async () => {
    const sharedIso = '2026-05-03T10:00:00Z';
    const sharedText = 'forum starter post';
    const bridge = createChatSdkBridge({
      adapter: adapterWithFetchMessages([
        { id: 'starter', text: sharedText, sender: 'Example Agent', iso: sharedIso },
        { id: 'in-1', text: 'reply', sender: 'Operator', iso: '2026-05-03T12:00:00Z' },
      ]),
      supportsThreads: true,
      fetchThreadAnchor: async () => [
        { sender: 'Example Agent', text: sharedText, timestamp: sharedIso, isAnchor: true },
      ],
    });
    const history = await bridge.fetchThreadHistory!('discord:g:c:t', { limit: 50 });
    expect(history.filter((m) => m.text === sharedText)).toHaveLength(1);
  });

  it('still returns in-thread history when fetchThreadAnchor throws', async () => {
    const bridge = createChatSdkBridge({
      adapter: adapterWithFetchMessages([
        { id: 'in-1', text: 'reply', sender: 'Operator', iso: '2026-05-03T12:00:00Z' },
      ]),
      supportsThreads: true,
      fetchThreadAnchor: async () => {
        throw new Error('network down');
      },
    });
    const history = await bridge.fetchThreadHistory!('discord:g:c:t', { limit: 50 });
    expect(history).toHaveLength(1);
    expect(history[0].sender).toBe('Operator');
  });

  it('forwards excludeMessageId to fetchThreadAnchor (so adapters can skip when anchor == trigger)', async () => {
    let receivedExclude: string | undefined;
    const bridge = createChatSdkBridge({
      adapter: adapterWithFetchMessages([]),
      supportsThreads: true,
      fetchThreadAnchor: async (_t, opts) => {
        receivedExclude = opts?.excludeMessageId;
        return null;
      },
    });
    await bridge.fetchThreadHistory!('discord:g:c:t', { limit: 50, excludeMessageId: 'mention-msg-id' });
    expect(receivedExclude).toBe('mention-msg-id');
  });

  it('applies transformInboundText to in-thread message text', async () => {
    // Codex review #97: live messages go through messageToInbound which
    // applies transformInboundText. The thread-history path was bypassing
    // it, so a resumed thread saw raw snowflakes in [Thread context] even
    // after live messages stopped leaking them.
    const bridge = createChatSdkBridge({
      adapter: adapterWithFetchMessages([
        { id: 'in-1', text: 'hey <@123> can you check', sender: 'Operator', iso: '2026-05-03T12:00:00Z' },
        { id: 'in-2', text: 'sure thing', sender: 'Example Agent', iso: '2026-05-03T12:01:00Z' },
      ]),
      supportsThreads: true,
      transformInboundText: (t) => t.replace(/<@123>/g, '@Example Agent-Codex'),
    });
    const history = await bridge.fetchThreadHistory!('discord:g:c:t', { limit: 50 });
    expect(history.map((m) => m.text)).toEqual(['hey @Example Agent-Codex can you check', 'sure thing']);
  });

  it('applies transformInboundSender to stale sibling bylines in thread history', async () => {
    const bridge = createChatSdkBridge({
      adapter: adapterWithFetchMessages([
        {
          id: 'in-1',
          text: 'assignment',
          sender: 'Beacon',
          userId: 'U-JORDAN',
          iso: '2026-05-03T12:00:00Z',
        },
        {
          id: 'in-2',
          text: 'question',
          sender: 'Operator',
          userId: 'U-HUMAN',
          iso: '2026-05-03T12:01:00Z',
        },
      ]),
      supportsThreads: true,
      transformInboundSender: (author) => (author.userId === 'U-JORDAN' ? 'Jordan' : null),
    });
    const history = await bridge.fetchThreadHistory!('slack:C:T', { limit: 50 });
    expect(history.map((m) => m.sender)).toEqual(['Jordan', 'Operator']);
  });

  it("leaves a host post in a person's name out of thread history", async () => {
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({
        fetchMessages: async () => ({
          messages: [
            {
              id: 'host-copy',
              text: '[relayed] go — Relay',
              raw: { blocks: hostRelayBlocks('[relayed] go — Relay', 'n1') },
              author: { userId: 'U-HUMAN', fullName: 'Operator', userName: 'Operator', isMe: false },
              metadata: { dateSent: new Date('2026-05-03T12:00:00Z') },
            },
            {
              id: 'own',
              text: 'ship it',
              raw: { blocks: [{ type: 'rich_text', block_id: 'Xy1z', elements: [] }] },
              author: { userId: 'U-HUMAN', fullName: 'Operator', userName: 'Operator', isMe: false },
              metadata: { dateSent: new Date('2026-05-03T12:01:00Z') },
            },
          ],
        }),
      } as unknown as Partial<Adapter>),
      supportsThreads: true,
      isHostPost: isSlackHostRelay,
    });
    const history = await bridge.fetchThreadHistory!('slack:C:T', { limit: 50 });
    expect(history.map((m) => `${m.sender}: ${m.text}`)).toEqual(['Operator: ship it']);
  });

  it('applies transformInboundText to anchor messages too', async () => {
    // The mention-trigger anchor on Discord auto-threads sits outside
    // fetchMessages but is prepended into history. Without applying the
    // transform there, the very first wake on a thread can still surface
    // raw `<@id>` to the agent.
    const bridge = createChatSdkBridge({
      adapter: adapterWithFetchMessages([
        { id: 'in-1', text: 'on it', sender: 'Example Agent', iso: '2026-05-03T13:00:00Z' },
      ]),
      supportsThreads: true,
      fetchThreadAnchor: async () => [
        {
          sender: 'Operator',
          text: 'hey <@123> have <@456> handle this',
          timestamp: '2026-05-03T10:00:00Z',
          isAnchor: true,
        },
      ],
      transformInboundText: (t) => t.replace(/<@123>/g, '@Example Agent').replace(/<@456>/g, '@Example Agent-Codex'),
    });
    const history = await bridge.fetchThreadHistory!('discord:g:c:t', { limit: 50 });
    expect(history[0].text).toBe('hey @Example Agent have @Example Agent-Codex handle this');
    expect(history[0].isAnchor).toBe(true);
  });

  it('de-dupes anchors against in-thread results on transformed text, not raw', async () => {
    // For forum threads the anchor IS the first in-thread message; if we
    // de-duped on raw text against transformed text the same starter post
    // would survive twice. Comparison must be on normalized text on both
    // sides.
    const rawText = 'starter <@123> hi';
    const transformedText = 'starter @Example Agent hi';
    const bridge = createChatSdkBridge({
      adapter: adapterWithFetchMessages([
        { id: 'starter', text: rawText, sender: 'Example Agent', iso: '2026-05-03T10:00:00Z' },
      ]),
      supportsThreads: true,
      fetchThreadAnchor: async () => [
        { sender: 'Example Agent', text: rawText, timestamp: '2026-05-03T10:00:00Z', isAnchor: true },
      ],
      transformInboundText: (t) => t.replace(/<@123>/g, '@Example Agent'),
    });
    const history = await bridge.fetchThreadHistory!('discord:g:c:t', { limit: 50 });
    expect(history.filter((m) => m.text === transformedText)).toHaveLength(1);
  });
});

describe('createChatSdkBridge — outbound transform path', () => {
  // The transform mode determines whether the adapter sees `markdown` or `raw`.
  // `markdown` is required for adapters that emit rich blocks (Slack Block Kit
  // tables, Discord ASCII tables) — those code paths are gated on the message
  // arriving as `markdown` or `ast`. `raw` is appropriate when the transform
  // has already pre-rendered to platform-native syntax (Telegram mrkdwn).

  it('transformOutboundText forces raw delivery (legacy behavior preserved)', async () => {
    const { bridge, posts } = recordingBridge({
      transformOutboundText: (t) => t.toUpperCase(),
    });
    await bridge.deliver('thread-1', null, {
      kind: 'chat',
      content: { text: 'hello *world*' },
    } as never);
    expect(posts).toHaveLength(1);
    expect(posts[0].body).toEqual({ raw: 'HELLO *WORLD*' });
  });

  it('transformOutboundMarkdown keeps markdown delivery (rich-block features still fire)', async () => {
    const { bridge, posts } = recordingBridge({
      transformOutboundMarkdown: (md) => md.replace(/^## (.+)$/gm, '**$1**'),
    });
    await bridge.deliver('thread-1', null, {
      kind: 'chat',
      content: { text: '## Heading\n\n| a | b |\n|---|---|\n| 1 | 2 |' },
    } as never);
    expect(posts).toHaveLength(1);
    expect(posts[0].body.markdown).toBeDefined();
    expect(posts[0].body.raw).toBeUndefined();
    expect(posts[0].body.markdown).toBe('**Heading**\n\n| a | b |\n|---|---|\n| 1 | 2 |');
  });

  it('no transform → markdown delivery, content unchanged', async () => {
    const { bridge, posts } = recordingBridge({});
    await bridge.deliver('thread-1', null, {
      kind: 'chat',
      content: { text: '**bold** text' },
    } as never);
    expect(posts).toHaveLength(1);
    expect(posts[0].body).toEqual({ markdown: '**bold** text' });
  });

  it('transformOutboundText wins when both are set (legacy precedence)', async () => {
    const { bridge, posts } = recordingBridge({
      transformOutboundText: () => 'TEXT-WINS',
      transformOutboundMarkdown: () => 'MARKDOWN-LOSES',
    });
    await bridge.deliver('thread-1', null, {
      kind: 'chat',
      content: { text: 'whatever' },
    } as never);
    expect(posts).toHaveLength(1);
    expect(posts[0].body).toEqual({ raw: 'TEXT-WINS' });
  });

  it('status-kind narration does not resolve into a live mention (2026-08-18 incident)', async () => {
    // Stand-in for resolveSlackMentions: rewrites @Barry -> <@UBARRY> the
    // same way the real Slack/Discord rewriter would, so this test fails if
    // the zero-width neutralization stops happening.
    const mentionRewriter = (t: string): string => t.replace(/@Barry\b/g, '<@UBARRY>');
    const { bridge, posts } = recordingBridge({ transformOutboundMarkdown: mentionRewriter });

    await bridge.deliver('thread-1', null, {
      kind: 'status',
      content: { text: 'drafting the post... keeping it concise without mentioning @Barry' },
    } as never);

    expect(posts).toHaveLength(1);
    const delivered = posts[0].body.markdown as string;
    expect(delivered).not.toContain('<@UBARRY>');
    // Zero-width space breaks the rewriter's match but reads identically —
    // strip it and the original prose is untouched.
    expect(delivered.replace(/\u200b/g, '')).toBe('drafting the post... keeping it concise without mentioning @Barry');
  });

  it('chat-kind mentions still resolve normally (real addressing keeps working)', async () => {
    const mentionRewriter = (t: string): string => t.replace(/@robin\b/g, '<@UROBIN>');
    const { bridge, posts } = recordingBridge({ transformOutboundMarkdown: mentionRewriter });

    await bridge.deliver('thread-1', null, {
      kind: 'chat',
      content: { text: '@robin can you take this one?' },
    } as never);

    expect(posts).toHaveLength(1);
    expect(posts[0].body.markdown).toBe('<@UROBIN> can you take this one?');
  });
});

describe('createChatSdkBridge.deliver — ask_question cards', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('caps rendered ask_question titles before creating the Card header', async () => {
    const { calls, postMessage } = makePostCapture();
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({ postMessage }),
      supportsThreads: false,
    });

    await bridge.deliver('slack:C123', 'slack:C123:1790000000.000300', {
      kind: 'chat-sdk',
      content: {
        type: 'ask_question',
        questionId: 'q-long-title',
        title: 'Question '.repeat(30),
        question: 'Pick one',
        options: ['Approve', 'Reject'],
      },
    });

    expect(calls).toHaveLength(1);
    const msg = calls[0].message as { card?: { title?: string; children: unknown[] }; fallbackText?: string };
    const renderedTitle = msg.card?.title ?? '';
    expect(Array.from(renderedTitle)).toHaveLength(150);
    expect(renderedTitle).toMatch(/…$/);
    expect(hasLoneSurrogate(renderedTitle)).toBe(false);
    expect(msg.card?.children[0]).toEqual({ type: 'text', content: 'Pick one' });
    expect(msg.fallbackText?.startsWith(renderedTitle)).toBe(true);
  });

  it('posts no card whose question Slack would cut beside its buttons, so Approve never grants unseen scope', async () => {
    const { calls, postMessage } = makePostCapture();
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({ postMessage }),
      channelType: 'slack',
      supportsThreads: false,
    });
    const packages = Array.from({ length: 20 }, (_, i) => `@example-scope/package-with-a-long-name-${i}`);
    const question = `Install these packages?\n\n${packages.map((name) => `- ${name}: ${'why it is needed '.repeat(7)}`).join('\n')}`;
    expect(question.length).toBeGreaterThan(3000);

    await expect(
      bridge.deliver('slack:C123', null, {
        kind: 'chat-sdk',
        content: {
          type: 'ask_question',
          questionId: 'q-scope',
          title: 'Approve install',
          question,
          options: ['Approve'],
        },
      }),
    ).rejects.toThrow('where Slack cuts it');
    expect(calls).toEqual([]);
  });

  it('posts no card whose options Slack would cut to the same label', async () => {
    const { calls, postMessage } = makePostCapture();
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({ postMessage }),
      channelType: 'slack',
      supportsThreads: false,
    });
    const prefix = 'Deploy the example service with the new connection pool settings to ';
    const options = [`${prefix}staging only`, `${prefix}production too`];
    expect(options.every((label) => label.length > 75 && label.startsWith(prefix.slice(0, 74)))).toBe(true);

    await expect(
      bridge.deliver('slack:C123', null, {
        kind: 'chat-sdk',
        content: { type: 'ask_question', questionId: 'q-labels', title: 'Deploy', question: 'Where?', options },
      }),
    ).rejects.toThrow('where Slack cuts them');
    expect(calls).toEqual([]);
  });

  it('posts no card whose question Slack would cut once it expands emoji placeholders', async () => {
    const { calls, postMessage } = makePostCapture();
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({ postMessage }),
      channelType: 'slack',
      supportsThreads: false,
    });
    const question = `${'{{emoji:info}}'.repeat(180)} Also install example-extra-package`;
    expect(question.length).toBeLessThanOrEqual(3000);

    await expect(
      bridge.deliver('slack:C123', null, {
        kind: 'chat-sdk',
        content: {
          type: 'ask_question',
          questionId: 'q-emoji',
          title: 'Approve install',
          question,
          options: ['Approve'],
        },
      }),
    ).rejects.toThrow('once Slack expands its emoji');
    expect(calls).toEqual([]);
  });

  it('keeps a question up to Slack’s cap whole in the card body', async () => {
    const { calls, postMessage } = makePostCapture();
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({ postMessage }),
      channelType: 'slack',
      supportsThreads: false,
    });
    const question = `Run \`print(2 ** 3)\`? ${'context '.repeat(355)}`;
    expect(question.length).toBeGreaterThan(2800);
    expect(question.length).toBeLessThanOrEqual(3000);

    await bridge.deliver('slack:C123', null, {
      kind: 'chat-sdk',
      content: { type: 'ask_question', questionId: 'q-fits', title: 'Run code', question, options: ['Approve'] },
    });

    expect((calls[0].message as { card: { children: unknown[] } }).card.children[0]).toEqual({
      type: 'text',
      content: question,
    });
  });

  it('posts a Slack question through the card post, which adds what the adapter cannot', async () => {
    const { calls, postMessage } = makePostCapture();
    const postCard = vi.fn(async (_tid: string, _card: unknown) => 'slack-card-ts');
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({ postMessage }),
      channelType: 'slack',
      postCard,
      supportsThreads: true,
    });

    const id = await bridge.deliver('slack:C123', 'slack:C123:1790000000.000300', {
      kind: 'chat-sdk',
      content: {
        type: 'ask_question',
        questionId: 'q-slack',
        title: 'Approve deploy',
        question: '**ledger-sync** is green.\n• Migrations: 2\n• Tests: 412 / 412',
        options: [
          { label: 'Approve', value: 'approve', style: 'primary' },
          { label: 'Reject', value: 'reject', style: 'danger' },
        ],
      },
    });

    expect(id).toBe('slack-card-ts');
    expect(calls).toEqual([]);
    const [tid, card] = postCard.mock.calls[0]!;
    expect(tid).toBe('slack:C123:1790000000.000300');
    expect(card).toEqual({
      type: 'card',
      title: 'Approve deploy',
      children: [
        { type: 'text', content: '**ledger-sync** is green.' },
        {
          type: 'fields',
          children: [
            { type: 'field', label: 'Migrations', value: '2' },
            { type: 'field', label: 'Tests', value: '412 / 412' },
          ],
        },
        { type: 'text', content: 'Decision: pending', style: 'muted' },
        {
          type: 'actions',
          children: [
            { type: 'button', id: 'ncq:q-slack:0', label: 'Approve', value: '0', style: 'primary' },
            { type: 'button', id: 'ncq:q-slack:1', label: 'Reject', value: '1', style: 'danger' },
          ],
        },
      ],
    });
  });

  it('posts a secret-intake card past Slack’s cap whole on Discord, which shows 4,096 characters', async () => {
    const { calls, postMessage } = makePostCapture();
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({ postMessage }),
      channelType: 'discord',
      supportsThreads: false,
    });
    const body = `Paste the key for these hosts:\n${Array.from({ length: 60 }, (_, i) => `- api-${i}.example.com`).join('\n')}\n${'note '.repeat(400)}`;
    expect(body.length).toBeGreaterThan(3000);
    expect(body.length).toBeLessThan(4096);

    await bridge.deliver('discord:G1:C1', null, {
      kind: 'chat-sdk',
      content: { type: 'secret_intake', intakeId: 'intake-1', title: 'Key needed', body },
    });

    expect((calls[0].message as { card: { subtitle?: string } }).card.subtitle).toBe(body);
  });

  it('puts decision context in the card body', async () => {
    const { calls, postMessage } = makePostCapture();
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({ postMessage }),
      supportsThreads: false,
    });

    await bridge.deliver('discord:GUILD:CHANNEL', null, {
      kind: 'chat-sdk',
      content: {
        type: 'ask_question',
        questionId: 'approval-with-detail',
        title: 'Install Packages Request',
        question: 'Agent "example-group" wants to install WebKit libraries. Approve?',
        options: ['Approve', 'Reject'],
      },
    });

    const msg = calls[0].message as { card?: { children: unknown[] }; fallbackText?: string };
    expect(msg.card?.children[0]).toEqual({
      type: 'text',
      content: 'Agent "example-group" wants to install WebKit libraries. Approve?',
    });
    expect(msg.fallbackText).toContain('Agent "example-group" wants to install WebKit libraries. Approve?');
  });

  it('posts a Discord question as a Components V2 card, which no client can hide the way it hides an embed', async () => {
    const postMessage = vi.fn(async () => {
      throw new Error('Discord card delivery must not fall back to the embed-only adapter path');
    });
    const fetchMock = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) =>
        new Response(JSON.stringify({ id: 'discord-message-1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const postCard = vi.fn(async () => 'agent-card');
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({ name: 'discord', postMessage }),
      channelType: 'discord-codex',
      botToken: 'test-bot-token',
      postCard,
      supportsThreads: true,
      maxTextLength: 2000,
    });

    const id = await bridge.deliver('discord:GUILD:PARENT', 'discord:GUILD:PARENT:THREAD', {
      kind: 'chat-sdk',
      content: {
        type: 'ask_question',
        questionId: 'q-discord-content',
        title: 'Install Packages Request',
        question: 'Agent "example-group" wants to install WebKit libraries. Approve?',
        options: [
          { label: 'Approve', value: 'approve', style: 'primary' },
          { label: 'Reject', value: 'reject', style: 'danger' },
        ],
      },
    });

    expect(id).toBe('discord-message-1');
    expect(postMessage).not.toHaveBeenCalled();
    expect(postCard).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://discord.com/api/v10/channels/THREAD/messages');
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bot test-bot-token');
    const body = JSON.parse(init?.body as string);
    expect(body.flags).toBe(1 << 15);
    expect(body.allowed_mentions).toEqual({ parse: [] });
    expect(body.content).toBeUndefined();
    expect(body.embeds).toBeUndefined();
    expect(body.components).toEqual([
      {
        type: 17,
        accent_color: 0xf5a623,
        components: [
          { type: 10, content: '## Install Packages Request' },
          { type: 10, content: 'Agent "example-group" wants to install WebKit libraries. Approve?' },
          { type: 10, content: '-# Decision: pending' },
          {
            type: 1,
            components: [
              { type: 2, style: 3, label: 'Approve', custom_id: 'ncq:q-discord-content:0\n0' },
              { type: 2, style: 4, label: 'Reject', custom_id: 'ncq:q-discord-content:1\n1' },
            ],
          },
        ],
      },
    ]);
  });

  it('posts no Discord question Discord would cut, so its buttons never grant what the card hides', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: 'never' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({ name: 'discord' }),
      botToken: 'test-bot-token',
      supportsThreads: false,
    });

    await expect(
      bridge.deliver('discord:GUILD:CHANNEL', null, {
        kind: 'chat-sdk',
        content: {
          type: 'ask_question',
          questionId: 'q-long',
          title: 'Approve',
          question: `Grant these?\n\n${'- scope: read and write\n'.repeat(160)}`,
          options: ['Approve'],
        },
      }),
    ).rejects.toThrow('where Discord would cut it');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('splits Discord options into rows of at most five buttons', async () => {
    const fetchMock = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) =>
        new Response(JSON.stringify({ id: 'discord-message-rows' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({ name: 'discord' }),
      botToken: 'test-bot-token',
      supportsThreads: false,
    });

    await bridge.deliver('discord:GUILD:CHANNEL', null, {
      kind: 'chat-sdk',
      content: {
        type: 'ask_question',
        questionId: 'q-rows',
        title: 'Choose',
        question: 'Pick one',
        options: ['One', 'Two', 'Three', 'Four', 'Five', 'Six'],
      },
    });

    const body = JSON.parse(fetchMock.mock.calls[0][1]?.body as string);
    const rows = (body.components[0].components as Array<{ type: number; components?: unknown[] }>).filter(
      (c) => c.type === 1,
    );
    expect(rows.map((row) => row.components!.length)).toEqual([5, 1]);
  });
});

describe('createChatSdkBridge.deliver — ask_question cards (button styles)', () => {
  // Approval cards color their buttons (Slack: primary→green, danger→red).
  // The bridge must forward the normalized option style into Button() and
  // omit it when unset — an invalid style surviving to Block Kit would fail
  // the whole card with invalid_blocks (effective auto-deny).

  interface CapturedButton {
    type?: string;
    id?: string;
    label?: string;
    value?: string;
    style?: string;
  }

  function buttonsFrom(calls: PostCall[]): CapturedButton[] {
    const msg = calls[0].message as {
      card?: { children?: Array<{ type?: string; children?: CapturedButton[] }> };
    };
    const actionsRow = msg.card?.children?.find((c) => c.type === 'actions');
    expect(actionsRow).toBeDefined();
    return actionsRow?.children ?? [];
  }

  it('passes each option style through to the Button, and omits it when unset', async () => {
    const { calls, postMessage } = makePostCapture();
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({ postMessage }),
      supportsThreads: false,
    });
    await bridge.deliver('slack:C1', null, {
      kind: 'chat-sdk',
      content: {
        type: 'ask_question',
        questionId: 'q-1',
        title: 'Approval needed',
        question: 'Allow the tool call?',
        options: [
          { label: 'Approve', style: 'primary' },
          { label: 'Deny', style: 'danger' },
          'Skip', // string shorthand — never styled
        ],
      },
    });
    expect(calls).toHaveLength(1);
    const buttons = buttonsFrom(calls);
    expect(buttons.map((b) => b.label)).toEqual(['Approve', 'Deny', 'Skip']);
    expect(buttons.map((b) => b.style)).toEqual(['primary', 'danger', undefined]);
  });

  it('drops invalid styles before they reach the Button (delivery goes through normalizeOptions)', async () => {
    const { calls, postMessage } = makePostCapture();
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({ postMessage }),
      supportsThreads: false,
    });
    await bridge.deliver('slack:C1', null, {
      kind: 'chat-sdk',
      content: {
        type: 'ask_question',
        questionId: 'q-2',
        title: 'Approval needed',
        question: 'Allow the tool call?',
        options: [{ label: 'Approve', style: 'chartreuse' }],
      },
    });
    const buttons = buttonsFrom(calls);
    expect(buttons).toHaveLength(1);
    expect(buttons[0].style).toBeUndefined();
  });
});

describe('createChatSdkBridge.deliver — display cards (send_card)', () => {
  const spec = (card: Record<string, unknown>, ...children: Array<[string, Record<string, unknown>]>) => ({
    root: 'card',
    elements: {
      card: { type: 'Card', props: card, children: children.map(([key]) => key) },
      ...Object.fromEntries(children.map(([key, el]) => [key, { children: [], ...el }])),
    },
  });

  it('renders the spec into a Chat SDK card and posts it with its fallback text', async () => {
    const { calls, postMessage } = makePostCapture();
    const bridge = createChatSdkBridge({ adapter: stubAdapter({ postMessage }), supportsThreads: false });
    const id = await bridge.deliver('telegram:42', null, {
      kind: 'chat-sdk',
      content: {
        type: 'card',
        spec: spec(
          { title: 'Daily' },
          ['plate', { type: 'Text', props: { content: 'Your plate today' } }],
          ['links', { type: 'Actions', props: {}, children: ['open'] }],
          ['open', { type: 'LinkButton', props: { label: 'Open', url: 'https://example.com' } }],
        ),
        fallbackText: 'Daily: your plate',
      },
    });
    expect(id).toBe('msg-stub');
    expect(calls).toHaveLength(1);
    expect(calls[0].message).toEqual({
      card: {
        type: 'card',
        title: 'Daily',
        subtitle: undefined,
        imageUrl: undefined,
        children: [
          { type: 'text', content: 'Your plate today', style: undefined },
          { type: 'actions', children: [{ type: 'link-button', label: 'Open', url: 'https://example.com' }] },
        ],
      },
      fallbackText: 'Daily: your plate',
    });
  });

  it('caps rendered send_card titles without splitting emoji code points', async () => {
    const { calls, postMessage } = makePostCapture();
    const bridge = createChatSdkBridge({ adapter: stubAdapter({ postMessage }), supportsThreads: false });
    await bridge.deliver('slack:C123', null, {
      kind: 'chat-sdk',
      content: {
        type: 'card',
        spec: spec({ title: `${'A'.repeat(148)}🚨 tail` }, ['body', { type: 'Text', props: { content: 'body' } }]),
        fallbackText: 'body',
      },
    });

    const msg = calls[0].message as { card?: { title?: string } };
    const renderedTitle = msg.card?.title ?? '';
    const renderedCodePoints = Array.from(renderedTitle);
    expect(renderedCodePoints).toHaveLength(150);
    expect(renderedCodePoints.at(-2)).toBe('🚨');
    expect(renderedCodePoints.at(-1)).toBe('…');
    expect(hasLoneSurrogate(renderedTitle)).toBe(false);
  });

  it('hands an agent card to the platform poster, title fitted, instead of the adapter', async () => {
    const { calls, postMessage } = makePostCapture();
    const postCard = vi.fn(async () => 'agent-card-1');
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({ name: 'discord', postMessage }),
      channelType: 'discord',
      postCard,
      supportsThreads: true,
    });
    const id = await bridge.deliver('discord:GUILD:PARENT', 'discord:GUILD:PARENT:THREAD', {
      kind: 'chat-sdk',
      content: {
        type: 'card',
        spec: spec({ title: 'A'.repeat(200) }, ['body', { type: 'Text', props: { content: 'Your plate today' } }]),
        fallbackText: 'Your plate today',
      },
    });
    expect(id).toBe('agent-card-1');
    expect(calls).toHaveLength(0);
    expect(postCard).toHaveBeenCalledTimes(1);
    const [threadId, card] = postCard.mock.calls[0] as unknown as [string, { title: string; children: unknown[] }];
    expect(threadId).toBe('discord:GUILD:PARENT:THREAD');
    expect(Array.from(card.title)).toHaveLength(150);
    expect(card.children).toEqual([{ type: 'text', content: 'Your plate today', style: undefined }]);
  });

  it('refuses a click-back Button and an empty card without posting (display cards carry links only)', async () => {
    const { calls, postMessage } = makePostCapture();
    const bridge = createChatSdkBridge({ adapter: stubAdapter({ postMessage }), supportsThreads: false });
    const deliver = (cardSpec: unknown) =>
      bridge.deliver('discord:guild:chan', null, {
        kind: 'chat-sdk',
        content: { type: 'card', spec: cardSpec, fallbackText: 'x' },
      });
    await expect(
      deliver(
        spec(
          { title: 'Card' },
          ['row', { type: 'Actions', props: {}, children: ['add'] }],
          ['add', { type: 'Button', props: { id: 'add', label: 'Add' } }],
        ),
      ),
    ).rejects.toThrow('add: unknown component "Button"');
    await expect(deliver(spec({}))).rejects.toThrow('the Card needs a title, an image or at least one child');
    expect(calls).toHaveLength(0);
  });

  it('falls through to the text branch for non-card chat-sdk payloads (no regression)', async () => {
    const { calls, postMessage } = makePostCapture();
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({ postMessage }),
      supportsThreads: false,
    });
    await bridge.deliver('telegram:42', null, {
      kind: 'chat-sdk',
      content: { text: 'plain hello' },
    });
    expect(calls).toHaveLength(1);
    const msg = calls[0].message as { markdown?: string };
    expect(msg.markdown).toBe('plain hello');
  });
});

describe('parseRetryAfterMs', () => {
  it('extracts retry_after from Discord 429 JSON', () => {
    const err = new Error(
      'Discord API error: 429 {"message": "You are being rate limited.", "retry_after": 0.3, "global": false}',
    );
    expect(parseRetryAfterMs(err)).toBe(300);
  });

  it('rounds up sub-millisecond values', () => {
    const err = new Error('Discord API error: 429 {"retry_after": 0.0001}');
    expect(parseRetryAfterMs(err)).toBe(1);
  });

  it('handles whole-second retry_after', () => {
    const err = new Error('Discord API error: 429 {"retry_after": 5}');
    expect(parseRetryAfterMs(err)).toBe(5000);
  });

  it('handles Slack-style "Retry-After: N" header', () => {
    const err = new Error('slack rate_limited: Retry-After: 2');
    expect(parseRetryAfterMs(err)).toBe(2000);
  });

  it('falls back to 1000ms when 429 marker exists but value is missing', () => {
    const err = new Error('429 too many requests');
    expect(parseRetryAfterMs(err)).toBe(1000);
  });

  it('returns null for non-rate-limit errors', () => {
    expect(parseRetryAfterMs(new Error('500 internal server error'))).toBeNull();
    expect(parseRetryAfterMs(new Error('connection refused'))).toBeNull();
  });

  it('returns null for non-Error inputs', () => {
    expect(parseRetryAfterMs(null)).toBeNull();
    expect(parseRetryAfterMs(undefined)).toBeNull();
    expect(parseRetryAfterMs('429 plain string')).toBeNull();
    expect(parseRetryAfterMs({ status: 429 })).toBeNull();
  });
});

describe('createChatSdkBridge.deliver — edit path (status post-then-edit)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('truncates to a single edit instead of posting additional chunks for oversize status text', async () => {
    // Bug B regression guard. Previously, oversize status edits called
    // editMessage(chunk0) THEN postMessage(chunk1..N). The new posts were
    // not registered in delivery.ts:statusTracking and survived the orphan
    // cleanup on chat delivery, leaving stale "thinking-block tails"
    // visible to the user (they looked like a second thinking block — sometimes
    // even resembling response text when the agent's reasoning was draft-shaped).
    const edits: Array<{ threadId: string; messageId: string; body: { markdown?: string } }> = [];
    const posts: Array<{ threadId: string }> = [];
    const adapter = stubAdapter({
      editMessage: async (threadId: string, messageId: string, body: { markdown?: string }) => {
        edits.push({ threadId, messageId, body });
      },
      postMessage: async (threadId: string) => {
        posts.push({ threadId });
        return { id: 'extra-chunk', threadId, raw: {} };
      },
    } as unknown as Partial<Adapter>);
    const bridge = createChatSdkBridge({ adapter, supportsThreads: true, maxTextLength: 50 });

    // 200 char status — splits into 4 chunks of 50 under the old code.
    const longStatus = 'a'.repeat(200);
    await bridge.deliver('discord:c1', null, {
      kind: 'status',
      content: { operation: 'edit', messageId: 'msg-original', text: longStatus },
    });

    expect(edits).toHaveLength(1);
    expect(edits[0].messageId).toBe('msg-original');
    // Truncated, ends with ellipsis, ≤ limit (the ellipsis itself adds 1 char).
    expect(edits[0].body.markdown!.length).toBeLessThanOrEqual(51);
    expect(edits[0].body.markdown!.endsWith('…')).toBe(true);
    // Critical invariant: zero additional posts.
    expect(posts).toHaveLength(0);
  });

  it('passes short status text through unchanged (no truncation when it fits)', async () => {
    const edits: Array<{ body: { markdown?: string } }> = [];
    const adapter = stubAdapter({
      editMessage: async (_t: string, _m: string, body: { markdown?: string }) => {
        edits.push({ body });
      },
      postMessage: async () => ({ id: 'unused', threadId: 'x', raw: {} }),
    } as unknown as Partial<Adapter>);
    const bridge = createChatSdkBridge({ adapter, supportsThreads: true, maxTextLength: 50 });
    await bridge.deliver('discord:c1', null, {
      kind: 'status',
      content: { operation: 'edit', messageId: 'msg-x', text: 'short status' },
    });
    expect(edits[0].body.markdown).toBe('short status');
  });

  it("Discord: a clearActions edit strips a content card's buttons after the text edit", async () => {
    const order: string[] = [];
    const editMessage = vi.fn(async () => {
      order.push('edit');
    });
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      order.push(init?.method === 'PATCH' ? 'clear' : 'read');
      return new Response(JSON.stringify({ id: 'card-1', flags: 0 }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({ name: 'discord', editMessage } as unknown as Partial<Adapter>),
      channelType: 'discord',
      botToken: 'test-bot-token',
      supportsThreads: true,
    });

    await bridge.deliver('discord:GUILD:PARENT', 'discord:GUILD:PARENT:THREAD', {
      kind: 'chat-sdk',
      content: { operation: 'edit', messageId: 'card-1', text: 'Ship\n\n✅ Ship — Owner', clearActions: true },
    });

    expect(order).toEqual(['read', 'edit', 'clear']);
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe('https://discord.com/api/v10/channels/THREAD/messages/card-1');
    expect(init?.method).toBe('PATCH');
    expect(JSON.parse(init?.body as string)).toEqual({ components: [] });
  });

  it('Discord: a rate-limited component clear is retried', async () => {
    const fetchMock = vi
      .fn(async (_input: string | URL | Request, _init?: RequestInit) => new Response('{}', { status: 200 }))
      .mockResolvedValueOnce(new Response('{}', { status: 200 }))
      .mockResolvedValueOnce(new Response('{"retry_after": 0}', { status: 429 }));
    vi.stubGlobal('fetch', fetchMock);
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({ name: 'discord', editMessage: async () => {} } as unknown as Partial<Adapter>),
      channelType: 'discord',
      botToken: 'test-bot-token',
      supportsThreads: true,
    });

    await bridge.deliver('discord:GUILD:PARENT', null, {
      kind: 'chat-sdk',
      content: { operation: 'edit', messageId: 'card-1', text: 'Resolved', clearActions: true },
    });

    expect(fetchMock.mock.calls.map((call) => call[1]?.method ?? 'GET')).toEqual(['GET', 'PATCH', 'GET', 'PATCH']);
  });

  it.each([
    ['may not read it', () => new Response('{"message": "Missing Access", "code": 50001}', { status: 403 })],
    [
      'loses the connection',
      () => {
        throw new TypeError('fetch failed');
      },
    ],
  ])('Discord: a clearActions edit falls back to the text edit when the bot %s', async (_name, read) => {
    const editMessage = vi.fn(async () => {});
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) =>
      init?.method === 'PATCH' ? new Response('{}', { status: 200 }) : read(),
    );
    vi.stubGlobal('fetch', fetchMock);
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({ name: 'discord', editMessage } as unknown as Partial<Adapter>),
      channelType: 'discord',
      botToken: 'test-bot-token',
      supportsThreads: true,
    });

    await bridge.deliver('discord:GUILD:PARENT', 'discord:GUILD:PARENT:THREAD', {
      kind: 'chat-sdk',
      content: { operation: 'edit', messageId: 'card-1', text: 'Resolved', clearActions: true },
    });

    expect(editMessage).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[1]![1]?.body as string)).toEqual({ components: [] });
  });

  it('Discord: a card it cannot read, whose text edit Discord refuses, is closed as a V2 card with no buttons', async () => {
    const editMessage = vi.fn(async () => {
      throw new Error('Discord API error 400: Cannot send content on a message with the IS_COMPONENTS_V2 flag');
    });
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) =>
      init?.method === 'PATCH'
        ? new Response('{}', { status: 200 })
        : new Response('{"message": "Missing Access", "code": 50001}', { status: 403 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({ name: 'discord', editMessage } as unknown as Partial<Adapter>),
      channelType: 'discord',
      botToken: 'test-bot-token',
      supportsThreads: true,
    });

    await bridge.deliver('discord:GUILD:PARENT', 'discord:GUILD:PARENT:THREAD', {
      kind: 'chat-sdk',
      content: { operation: 'edit', messageId: 'card-1', text: 'Ship\n\n✅ Ship — Owner', clearActions: true },
    });

    expect(editMessage).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls.map((call) => call[1]?.method ?? 'GET')).toEqual(['GET', 'PATCH']);
    expect(JSON.parse(fetchMock.mock.calls[1]![1]?.body as string)).toEqual({
      components: [
        {
          type: 17,
          accent_color: 0x80848e,
          components: [
            { type: 10, content: 'Ship' },
            { type: 10, content: '-# ✅ Ship — Owner' },
          ],
        },
      ],
      allowed_mentions: { parse: [] },
    });
  });

  it('Discord: closes a card it cannot read with its whole text, not the part a content message holds', async () => {
    const editMessage = vi.fn(async () => {
      throw new Error('Discord API error 400: Cannot send content on a message with the IS_COMPONENTS_V2 flag');
    });
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) =>
      init?.method === 'PATCH' ? new Response('{}', { status: 200 }) : new Response('{}', { status: 403 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({ name: 'discord', editMessage } as unknown as Partial<Adapter>),
      channelType: 'discord',
      botToken: 'test-bot-token',
      supportsThreads: true,
      maxTextLength: 1900,
    });
    const question = `Grant these?\n\n${'- scope: read and write\n'.repeat(120)}Only after the freeze.`;

    await bridge.deliver('discord:GUILD:PARENT', 'discord:GUILD:PARENT:THREAD', {
      kind: 'chat-sdk',
      content: {
        operation: 'edit',
        messageId: 'card-1',
        text: `Grant\n\n${question}\n\n✅ Approved — Owner`,
        outcome: '✅ Approved — Owner',
        clearActions: true,
      },
    });

    const [container] = JSON.parse(fetchMock.mock.calls[1]![1]?.body as string).components;
    expect(container.components).toEqual([
      { type: 10, content: `Grant\n\n${question}` },
      { type: 10, content: '-# ✅ Approved — Owner' },
    ]);
  });

  it('Discord: a rate-limited read is retried, never answered with a content edit', async () => {
    const editMessage = vi.fn(async () => {});
    const fetchMock = vi
      .fn(async (_input: string | URL | Request, _init?: RequestInit) => new Response('{}', { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'retry-after': '0' } }));
    vi.stubGlobal('fetch', fetchMock);
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({ name: 'discord', editMessage } as unknown as Partial<Adapter>),
      channelType: 'discord',
      botToken: 'test-bot-token',
      supportsThreads: true,
    });

    await bridge.deliver('discord:GUILD:PARENT', null, {
      kind: 'chat-sdk',
      content: { operation: 'edit', messageId: 'card-1', text: 'Resolved', clearActions: true },
    });

    expect(fetchMock.mock.calls.map((call) => call[1]?.method ?? 'GET')).toEqual(['GET', 'GET', 'PATCH']);
    expect(editMessage).toHaveBeenCalledTimes(1);
  });

  it('Discord: a clearActions edit closes a Components V2 card in its own components, which take no text edit', async () => {
    const editMessage = vi.fn(async () => {});
    const posted = {
      id: 'card-1',
      flags: 1 << 15,
      components: [
        {
          type: 17,
          accent_color: 0xf5a623,
          components: [
            { type: 10, content: '## Ship' },
            { type: 10, content: '**Change**  example-api 1.2' },
            { type: 10, content: '-# Decision: pending' },
            { type: 1, components: [{ type: 2, style: 3, label: 'Ship', custom_id: 'ncq:q:0\n0' }] },
          ],
        },
      ],
    };
    const fetchMock = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) =>
        new Response(JSON.stringify(posted), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({ name: 'discord', editMessage } as unknown as Partial<Adapter>),
      channelType: 'discord',
      botToken: 'test-bot-token',
      supportsThreads: true,
    });

    await bridge.deliver('discord:GUILD:PARENT', 'discord:GUILD:PARENT:THREAD', {
      kind: 'chat-sdk',
      content: {
        operation: 'edit',
        messageId: 'card-1',
        text: 'Ship\n\n✅ Ship it\n\nafter the freeze — Owner',
        outcome: '✅ Ship it\n\nafter the freeze — Owner',
        clearActions: true,
      },
    });

    expect(editMessage).not.toHaveBeenCalled();
    const [url, init] = fetchMock.mock.calls[1]!;
    expect(url).toBe('https://discord.com/api/v10/channels/THREAD/messages/card-1');
    expect(init?.method).toBe('PATCH');
    expect(JSON.parse(init?.body as string)).toEqual({
      components: [
        {
          type: 17,
          accent_color: 0x80848e,
          components: [
            { type: 10, content: '## Ship' },
            { type: 10, content: '**Change**  example-api 1.2' },
            { type: 10, content: '-# ✅ Ship it\n\n-# after the freeze — Owner' },
          ],
        },
      ],
      allowed_mentions: { parse: [] },
    });
  });

  it('Discord: an ordinary edit makes no component-clearing call', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const bridge = createChatSdkBridge({
      adapter: stubAdapter({ name: 'discord', editMessage: async () => {} } as unknown as Partial<Adapter>),
      channelType: 'discord',
      botToken: 'test-bot-token',
      supportsThreads: true,
    });

    await bridge.deliver('discord:GUILD:PARENT', null, {
      kind: 'status',
      content: { operation: 'edit', messageId: 'status-1', text: 'thinking…' },
    });

    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('createChatSdkBridge.deliver — status fresh-post truncation', () => {
  it('truncates oversize status fresh-post to a single chunk (no orphan thinking-block tail)', async () => {
    // Bug observed in production after Fix B: a 2028-char STATUS was the
    // FIRST status of a turn, so delivery.ts wrapped it as a fresh post
    // (statusTracking was empty after the prior chat reply cleared it).
    // The bridge's post-path then split into multiple chunks; only the
    // first chunk's id was tracked, chunks 2+ posted as untracked Discord
    // messages and survived orphan-cleanup as a visible "second thinking
    // block" to the user — matching exactly the symptom reported.
    const calls: Array<{ markdown?: string }> = [];
    const adapter = stubAdapter({
      postMessage: async (_threadId: string, body: { markdown?: string }) => {
        calls.push(body);
        return { id: `id-${calls.length}`, threadId: 'x', raw: {} };
      },
    } as unknown as Partial<Adapter>);
    const bridge = createChatSdkBridge({ adapter, supportsThreads: true, maxTextLength: 50 });

    const longStatus = '> 💭 ' + 'a'.repeat(200);
    const id = await bridge.deliver('discord:c1', null, {
      kind: 'status',
      content: { text: longStatus },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].markdown!.length).toBeLessThanOrEqual(51);
    expect(calls[0].markdown!.endsWith('…')).toBe(true);
    expect(id).toBe('id-1');
  });

  it('chat fresh-post still splits and posts all chunks (no regression)', async () => {
    const calls: Array<{ markdown?: string }> = [];
    const targets: string[] = [];
    const adapter = stubAdapter({
      postMessage: async (threadId: string, body: { markdown?: string }) => {
        targets.push(threadId);
        calls.push(body);
        return { id: `id-${calls.length}`, threadId: 'x', raw: {} };
      },
    } as unknown as Partial<Adapter>);
    const bridge = createChatSdkBridge({ adapter, supportsThreads: true, maxTextLength: 30 });
    const text = 'A'.repeat(30) + '\n' + 'B'.repeat(30) + '\n' + 'C'.repeat(30);
    await bridge.deliver('discord:c1', null, { kind: 'chat', content: { text } });
    expect(calls).toHaveLength(3);
    expect(calls[0].markdown).toContain('A');
    expect(calls[1].markdown).toContain('B');
    expect(calls[2].markdown).toContain('C');
    // Without threadContinuationChunks every chunk stays channel-level.
    expect(targets).toEqual(['discord:c1', 'discord:c1', 'discord:c1']);
  });

  it('threadContinuationChunks: channel-level continuation chunks thread under the first chunk', async () => {
    // Regression guard: a 4.2k channel-level post on Slack split into two
    // sibling parents; the second parent carried the @-mention, so the
    // mentioned peer threaded the whole run under the wrong root.
    const targets: string[] = [];
    const adapter = stubAdapter({
      postMessage: async (threadId: string) => {
        targets.push(threadId);
        return { id: `ts-${targets.length}`, threadId, raw: {} };
      },
    } as unknown as Partial<Adapter>);
    const bridge = createChatSdkBridge({
      adapter,
      supportsThreads: true,
      maxTextLength: 30,
      threadContinuationChunks: true,
    });
    const text = 'A'.repeat(30) + '\n' + 'B'.repeat(30) + '\n' + 'C'.repeat(30);
    const id = await bridge.deliver('slack:C1', null, { kind: 'chat', content: { text } });
    expect(targets).toEqual(['slack:C1', 'slack:C1:ts-1', 'slack:C1:ts-1']);
    expect(id).toBe('ts-1');
  });

  it('threadContinuationChunks: a continuation chunk that cannot thread falls back to channel level, not truncation', async () => {
    const targets: string[] = [];
    const adapter = stubAdapter({
      postMessage: async (threadId: string) => {
        targets.push(threadId);
        if (threadId !== 'discord:g:c1') throw new Error('Missing Permissions');
        return { id: `m-${targets.length}`, threadId, raw: {} };
      },
    } as unknown as Partial<Adapter>);
    const bridge = createChatSdkBridge({
      adapter,
      supportsThreads: true,
      maxTextLength: 30,
      threadContinuationChunks: true,
    });
    const text = 'A'.repeat(30) + '\n' + 'B'.repeat(30) + '\n' + 'C'.repeat(30);
    const id = await bridge.deliver('discord:g:c1', null, { kind: 'chat', content: { text } });
    // Chunk 2 tries the thread once, then it and chunk 3 land at channel level.
    expect(targets).toEqual(['discord:g:c1', 'discord:g:c1:m-1', 'discord:g:c1', 'discord:g:c1']);
    expect(id).toBe('m-1');
  });

  it('threadContinuationChunks: thread-targeted deliveries keep all chunks on the given thread', async () => {
    const targets: string[] = [];
    const adapter = stubAdapter({
      postMessage: async (threadId: string) => {
        targets.push(threadId);
        return { id: `ts-${targets.length}`, threadId, raw: {} };
      },
    } as unknown as Partial<Adapter>);
    const bridge = createChatSdkBridge({
      adapter,
      supportsThreads: true,
      maxTextLength: 30,
      threadContinuationChunks: true,
    });
    const text = 'A'.repeat(30) + '\n' + 'B'.repeat(30) + '\n' + 'C'.repeat(30);
    await bridge.deliver('slack:C1', 'slack:C1:root', { kind: 'chat', content: { text } });
    expect(targets).toEqual(['slack:C1:root', 'slack:C1:root', 'slack:C1:root']);
  });

  it('short status delivered verbatim (no spurious ellipsis)', async () => {
    const calls: Array<{ markdown?: string }> = [];
    const adapter = stubAdapter({
      postMessage: async (_threadId: string, body: { markdown?: string }) => {
        calls.push(body);
        return { id: 'id-1', threadId: 'x', raw: {} };
      },
    } as unknown as Partial<Adapter>);
    const bridge = createChatSdkBridge({ adapter, supportsThreads: true, maxTextLength: 100 });
    await bridge.deliver('discord:c1', null, {
      kind: 'status',
      content: { text: '> 💭 short thinking' },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].markdown).toBe('> 💭 short thinking');
  });
});

describe('createChatSdkBridge.deliver — post path 429 retry', () => {
  it('retries a chunk on 429 and posts all chunks', async () => {
    // Bug A regression guard. A 5400-char chat reply splits into multiple
    // chunks; if Discord 429s on chunk 2 with retry_after=0.3, the prior
    // code dropped chunks 2+ silently. The user saw their chat reply
    // truncated mid-stream — exactly the symptom Example Agent kept reporting.
    const calls: Array<{ chunkText: string }> = [];
    let rateLimitCount = 0;
    const adapter = stubAdapter({
      postMessage: async (_threadId: string, body: { markdown?: string }) => {
        calls.push({ chunkText: body.markdown ?? '' });
        // Simulate Discord rate-limiting chunk 2 once, then succeeding.
        if (calls.length === 2 && rateLimitCount === 0) {
          rateLimitCount++;
          throw new Error('Discord API error: 429 {"retry_after": 0.05, "global": false}');
        }
        return { id: `id-${calls.length}`, threadId: 'x', raw: {} };
      },
    } as unknown as Partial<Adapter>);
    const bridge = createChatSdkBridge({ adapter, supportsThreads: true, maxTextLength: 30 });

    // 90 chars → 3 chunks of 30.
    const text = 'A'.repeat(30) + '\n' + 'B'.repeat(30) + '\n' + 'C'.repeat(30);
    const id = await bridge.deliver('discord:c1', null, { kind: 'chat', content: { text } });

    // 4 calls total: chunk 1, chunk 2 (429), chunk 2 (retry success), chunk 3.
    expect(calls).toHaveLength(4);
    // All three actual chunks landed.
    expect(calls[0].chunkText).toContain('A');
    expect(calls[1].chunkText).toContain('B');
    expect(calls[2].chunkText).toContain('B'); // retry of chunk 2
    expect(calls[3].chunkText).toContain('C');
    // First-chunk id is preserved (host caches this in delivered table).
    expect(id).toBe('id-1');
  });

  it('first chunk 429 also retries (no premature throw)', async () => {
    const calls: number[] = [];
    let firstChunk429 = 0;
    const adapter = stubAdapter({
      postMessage: async () => {
        calls.push(Date.now());
        if (calls.length === 1 && firstChunk429 === 0) {
          firstChunk429++;
          throw new Error('Discord API error: 429 {"retry_after": 0.05}');
        }
        return { id: 'id-ok', threadId: 'x', raw: {} };
      },
    } as unknown as Partial<Adapter>);
    const bridge = createChatSdkBridge({ adapter, supportsThreads: true, maxTextLength: 30 });
    const id = await bridge.deliver('discord:c1', null, { kind: 'chat', content: { text: 'short' } });
    expect(calls).toHaveLength(2); // 429 then retry
    expect(id).toBe('id-ok');
  });

  it('non-429 mid-message error still truncates rather than duplicating', async () => {
    // Existing contract preserved: a true network failure on chunk 2 still
    // returns chunk 1's id and stops, so the host doesn't retry the whole
    // message and re-post chunk 1 → duplicate.
    const calls: number[] = [];
    const adapter = stubAdapter({
      postMessage: async () => {
        calls.push(calls.length + 1);
        if (calls.length === 2) throw new Error('connection reset');
        return { id: `id-${calls.length}`, threadId: 'x', raw: {} };
      },
    } as unknown as Partial<Adapter>);
    const bridge = createChatSdkBridge({ adapter, supportsThreads: true, maxTextLength: 30 });
    const text = 'A'.repeat(30) + '\n' + 'B'.repeat(30) + '\n' + 'C'.repeat(30);
    const id = await bridge.deliver('discord:c1', null, { kind: 'chat', content: { text } });
    expect(calls).toHaveLength(2);
    expect(id).toBe('id-1');
  });

  it('strict complete delivery rejects a later chunk failure', async () => {
    const calls: number[] = [];
    const adapter = stubAdapter({
      postMessage: async () => {
        calls.push(calls.length + 1);
        if (calls.length === 2) throw new Error('connection reset');
        return { id: `id-${calls.length}`, threadId: 'x', raw: {} };
      },
    } as unknown as Partial<Adapter>);
    const bridge = createChatSdkBridge({ adapter, supportsThreads: true, maxTextLength: 30 });
    const text = 'A'.repeat(30) + '\n' + 'B'.repeat(30);

    await expect(
      bridge.deliver('discord:c1', null, { kind: 'chat', content: { text, requireCompleteDelivery: true } }),
    ).rejects.toThrow('connection reset');
    expect(calls).toHaveLength(2);
  });

  it('non-429 first-chunk error throws so host can retry from scratch', async () => {
    const adapter = stubAdapter({
      postMessage: async () => {
        throw new Error('connection refused');
      },
    } as unknown as Partial<Adapter>);
    const bridge = createChatSdkBridge({ adapter, supportsThreads: true, maxTextLength: 30 });
    await expect(bridge.deliver('discord:c1', null, { kind: 'chat', content: { text: 'short' } })).rejects.toThrow(
      'connection refused',
    );
  });

  it('gives up after MAX_RATE_LIMIT_RETRIES persistent 429s on a mid-message chunk', async () => {
    const calls: number[] = [];
    const adapter = stubAdapter({
      postMessage: async () => {
        calls.push(calls.length + 1);
        if (calls.length >= 2) throw new Error('Discord API error: 429 {"retry_after": 0.01}');
        return { id: 'id-1', threadId: 'x', raw: {} };
      },
    } as unknown as Partial<Adapter>);
    const bridge = createChatSdkBridge({ adapter, supportsThreads: true, maxTextLength: 30 });
    const text = 'A'.repeat(30) + '\n' + 'B'.repeat(30);
    const id = await bridge.deliver('discord:c1', null, { kind: 'chat', content: { text } });
    // Chunk 1 ok (1 call) + chunk 2 first attempt (1) + 3 retries = 5 total.
    expect(calls.length).toBe(1 + 1 + 3);
    expect(id).toBe('id-1');
  });
});

describe('resolveQuotedReply', () => {
  const msg = (links: unknown): ChatMessage => ({ links }) as unknown as ChatMessage;

  it('resolves the first link exposing a fetchMessage into reply context', async () => {
    const m = msg([
      { url: 'https://x' }, // no fetchMessage — skipped
      {
        fetchMessage: async () => ({
          id: 'm1',
          text: 'the quoted text',
          author: { userId: 'U-OPERATOR', fullName: 'Operator' },
        }),
      },
    ]);
    expect(await resolveQuotedReply(m)).toEqual({
      id: 'm1',
      sender: 'Operator',
      senderId: 'U-OPERATOR',
      text: 'the quoted text',
    });
  });

  it('falls back to userName when fullName is absent', async () => {
    const m = msg([{ fetchMessage: async () => ({ text: 'hi', author: { userName: 'donthe' } }) }]);
    expect(await resolveQuotedReply(m)).toMatchObject({ sender: 'donthe', text: 'hi' });
  });

  it('returns null when there are no resolvable links', async () => {
    expect(await resolveQuotedReply(msg(undefined))).toBeNull();
    expect(await resolveQuotedReply(msg([]))).toBeNull();
    expect(await resolveQuotedReply(msg([{ url: 'https://x' }]))).toBeNull();
  });

  it('returns null (never throws) when fetchMessage rejects', async () => {
    const m = msg([
      {
        fetchMessage: async () => {
          throw new Error('slack 403');
        },
      },
    ]);
    expect(await resolveQuotedReply(m)).toBeNull();
  });

  it('returns null when the resolved message has no usable text', async () => {
    const m = msg([{ fetchMessage: async () => ({ text: '   ', author: { fullName: 'Operator' } }) }]);
    expect(await resolveQuotedReply(m)).toBeNull();
  });

  it("attaches nothing for a link to a host post in a person's name", async () => {
    const m = msg([
      {
        fetchMessage: async () => ({
          id: 'host-copy',
          text: '[relayed] go — Relay',
          raw: { blocks: hostRelayBlocks('[relayed] go — Relay', 'n1') },
          author: { userId: 'U-OPERATOR', fullName: 'Operator' },
        }),
      },
    ]);
    expect(await resolveQuotedReply(m, undefined, isSlackHostRelay)).toBeNull();
  });

  it('returns null on timeout — never stalls the inbound path', async () => {
    const m = msg([{ fetchMessage: () => new Promise((res) => setTimeout(() => res({ text: 'late' }), 100)) }]);
    expect(await resolveQuotedReply(m, 10)).toBeNull();
  });
});

describe('reconstructInboundText', () => {
  // The AST the Chat SDK attaches as `message.formatted`. We build it with the
  // SDK's own markdown parser so the test exercises the real node shapes.
  const ast = (md: string) => parseMarkdown(md);

  it('preserves the newline between a flag line and a numbered list (the prod bug)', () => {
    const md =
      '-e xhigh\n1. Approved\n2. Approved\n3. Refills should come from the spare bin (SAMPLE_TABLE), not the old A4 tray';
    const out = reconstructInboundText(ast(md));
    expect(out).toBe(
      '-e xhigh\n\n1. Approved\n2. Approved\n3. Refills should come from the spare bin (SAMPLE_TABLE), not the old A4 tray',
    );
  });

  it('does NOT escape snake_case / glob identifiers (unlike stringifyMarkdown)', () => {
    const out = reconstructInboundText(ast('use table SAMPLE_TABLE join sample_layer on user_id, run my_func() 3*4'));
    expect(out).toBe('use table SAMPLE_TABLE join sample_layer on user_id, run my_func() 3*4');
  });

  it('keeps unordered list markers and nesting', () => {
    const out = reconstructInboundText(ast('items:\n- one\n- two\n  - nested'));
    expect(out).toBe('items:\n\n- one\n- two\n  - nested');
  });

  it('preserves ordered-list start offset', () => {
    const out = reconstructInboundText(ast('5. five\n6. six'));
    expect(out).toBe('5. five\n6. six');
  });

  it('preserves fenced code blocks', () => {
    const out = reconstructInboundText(ast('run:\n```sql\nselect a_b from t\n```'));
    expect(out).toBe('run:\n\n```sql\nselect a_b from t\n```');
  });

  it('leaves a single-paragraph message identical to the old flatten', () => {
    expect(reconstructInboundText(ast('-e xhigh do the thing'))).toBe('-e xhigh do the thing');
  });

  it('returns null for an empty/unusable AST so callers fall back to .text', () => {
    expect(reconstructInboundText(undefined)).toBeNull();
    expect(reconstructInboundText({ type: 'root', children: [] })).toBeNull();
    expect(reconstructInboundText(ast('   '))).toBeNull();
  });

  it('end-to-end: rebuilt text lets the flag parser extract -e xhigh cleanly', () => {
    const md = '@helper -e xhigh\n1. Approved\n2. Approved\n3. Catch up on SAMPLE_TABLE';
    const rebuilt = reconstructInboundText(ast(md))!;
    const parsed = parseMessageFlags(rebuilt);
    expect(parsed.errors).toEqual([]);
    expect(parsed.intent).toEqual({ stickyEffort: 'xhigh' });
    expect(parsed.cleanedText).toBe('1. Approved\n2. Approved\n3. Catch up on SAMPLE_TABLE');
  });

  it('end-to-end: the OLD flatten is what produced the bogus effort value', () => {
    // Documents the regression guard: mdastToString-style flattening (what the
    // SDK's .text does) concatenates list items with no separator, so -e's \S*
    // swallows the run-on. This is the behavior reconstructInboundText replaces.
    const flattened = '@helper -e xhighApprovedApprovedCatch up on SAMPLE_TABLE';
    const parsed = parseMessageFlags(flattened);
    expect(parsed.errors[0]).toMatch(/unknown effort level: xhighApprovedApprovedCatch/);
  });
});
