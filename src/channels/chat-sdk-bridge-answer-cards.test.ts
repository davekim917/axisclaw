/**
 * No pending_approvals card is edited by the bridge on click.
 *
 * Same harness as chat-sdk-bridge-byline.test.ts: the bridge's real onAction
 * handler, driven through the real Chat SDK dispatch. All the bridge knows is
 * the id the button carried — not whether the clicked message is that
 * approval's own card, nor whether the clicker may decide it — so an edit here
 * would write the approval's title and question into whatever message was
 * clicked and label it resolved, moments before the handler refuses the click.
 * The host edits the card the ROW names once the click is bound and authorized
 * (modules/approvals/primitive.ts editApprovalCardResolution), so a refused,
 * unauthorized or losing click leaves every card exactly as it was.
 *
 * Answer cards (choice cards) were the first cards to work this way and
 * are kept here as the case that must not regress; the rule now covers every
 * approval card, which the last two cases pin.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Adapter, Chat } from 'chat';

const captured = vi.hoisted(() => ({ chat: null as unknown }));

vi.mock('../webhook-server.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../webhook-server.js')>()),
  registerWebhookAdapter: vi.fn((chat: unknown) => {
    captured.chat = chat;
  }),
}));

// The classification must come from the render read itself. getPendingApproval
// stands in for any second read: a test makes it answer "gone", as it would
// if the winning click deleted the row between two reads.
vi.mock('../db/sessions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../db/sessions.js')>();
  return { ...actual, getPendingApproval: vi.fn(actual.getPendingApproval) };
});

import { closeDb, createAgentGroup, createSession, initMigratedTestDb } from '../db/index.js';
import { createPendingApproval, createPendingQuestion, getPendingApproval } from '../db/sessions.js';
import type { ChannelSetup } from './adapter.js';
import { createChatSdkBridge, handleForwardedEvent } from './chat-sdk-bridge.js';

const ANSWER_ACTION = 'test_answer_card';

async function seedCard(id: string, action: string): Promise<void> {
  await createPendingApproval({
    approval_id: id,
    request_id: id,
    action,
    payload: '{}',
    created_at: new Date().toISOString(),
    title: 'Release',
    question: 'Which change ships?',
    options_json: JSON.stringify([
      { label: 'Ship', selectedLabel: 'Ship', value: 'ship' },
      { label: 'Hold', selectedLabel: 'Hold', value: 'hold' },
    ]),
  });
}

async function click(
  questionId: string,
  bridgeConfig: Partial<Parameters<typeof createChatSdkBridge>[0]> = {},
): Promise<{ edits: unknown[]; actions: string[] }> {
  const edits: unknown[] = [];
  const actions: string[] = [];
  const adapter = {
    name: 'stub',
    initialize: async () => {},
    channelIdFromThreadId: (threadId: string) => `stub:${threadId}`,
    editMessage: async (_threadId: string, _messageId: string, content: unknown) => {
      edits.push(content);
    },
  } as unknown as Adapter;
  const bridge = createChatSdkBridge({ adapter, supportsThreads: false, ...bridgeConfig });
  await bridge.setup({
    onInbound: async () => {},
    onInboundEvent: async () => {},
    onMetadata: () => {},
    onAction: (id: string, value: string, userId: string) => {
      actions.push(`${id}:${value}:${userId}`);
    },
  } as ChannelSetup);

  const chat = captured.chat as Chat;
  await chat.processAction(
    {
      actionId: `ncq:${questionId}:0`,
      adapter,
      messageId: 'msg-1',
      raw: {},
      threadId: 'T-1',
      user: { userId: 'U1', userName: 'member' } as never,
      value: '0',
    },
    undefined,
  );
  return { edits, actions };
}

async function discordClick(
  questionId: string,
  message: Record<string, unknown> = {
    id: 'discord-msg-1',
    embeds: [{ title: 'Release', description: 'Which change ships?' }],
  },
): Promise<{ bodies: unknown[]; onAction: ReturnType<typeof vi.fn> }> {
  const fetchMock = vi.fn(async (_input: unknown, _init?: RequestInit) => new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetchMock);
  const onAction = vi.fn();
  await handleForwardedEvent(
    JSON.stringify({
      type: 'GATEWAY_INTERACTION_CREATE',
      data: {
        type: 3,
        id: 'interaction-1',
        token: 'token-1',
        data: { custom_id: `ncq:${questionId}:0` },
        member: { user: { id: 'U1' } },
        message,
      },
    }),
    { name: 'gateway-stub', handleWebhook: vi.fn(async () => new Response('ok')) } as unknown as Adapter,
    { onInbound: async () => {}, onInboundEvent: async () => {}, onMetadata: () => {}, onAction },
    'bot-token',
  );
  return { bodies: fetchMock.mock.calls.map((call) => JSON.parse(call[1]!.body as string)), onAction };
}

beforeEach(async () => {
  captured.chat = null;
  const actual = await vi.importActual<typeof import('../db/sessions.js')>('../db/sessions.js');
  vi.mocked(getPendingApproval).mockImplementation(actual.getPendingApproval);
  await initMigratedTestDb();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await closeDb();
});

async function seedQuestion(id: string): Promise<void> {
  const createdAt = new Date().toISOString();
  await createAgentGroup({ id: 'ag-q', name: 'Agent', folder: 'agent', agent_provider: null, created_at: createdAt });
  await createSession({
    id: 'sess-q',
    agent_group_id: 'ag-q',
    messaging_group_id: null,
    thread_id: null,
    agent_provider: null,
    status: 'active',
    container_status: 'stopped',
    last_active: null,
    created_at: createdAt,
  });
  await createPendingQuestion({
    question_id: id,
    session_id: 'sess-q',
    message_out_id: 'out-q',
    platform_id: null,
    channel_type: null,
    thread_id: null,
    title: 'Seat',
    question: 'Use seat qa1, password: Fake-Pw-7. Done?',
    options: [{ label: 'Done', selectedLabel: 'Done', value: 'done' }],
    created_at: createdAt,
  });
}

describe('a question card re-rendered on click', () => {
  it('Slack: edits in the scrubbed question, never the stored original', async () => {
    await seedQuestion('q-s');

    const { edits } = await click('q-s');

    expect(JSON.stringify(edits)).toContain('password: [redacted] Done?');
    expect(JSON.stringify(edits)).not.toContain('Fake-Pw-7');
  });

  it('Slack: replaces the card in its own blocks, so the code-safe text matches the card it posted', async () => {
    await seedQuestion('q-se');
    const editCard = vi.fn(async (_tid: string, _messageId: string, _card: unknown) => {});

    const { edits, actions } = await click('q-se', { channelType: 'slack', editCard });

    expect(edits).toEqual([]);
    expect(actions).toEqual(['q-se:done:U1']);
    expect(editCard.mock.calls).toEqual([
      [
        'T-1',
        'msg-1',
        {
          type: 'card',
          title: 'Seat',
          children: [
            { type: 'text', content: 'Use seat qa1, password: [redacted] Done?' },
            { type: 'text', content: 'Decision: Done — member', style: 'muted' },
          ],
        },
      ],
    ]);
  });

  it('Discord: updates the message with the scrubbed question', async () => {
    await seedQuestion('q-d');

    const { bodies } = await discordClick('q-d');

    expect(JSON.stringify(bodies)).toContain('password: [redacted] Done?');
    expect(JSON.stringify(bodies)).not.toContain('Fake-Pw-7');
  });

  it('Discord: closes a Components V2 card in its own components, which take no plain content', async () => {
    await seedQuestion('q-v2');

    const { bodies } = await discordClick('q-v2', {
      id: 'discord-msg-1',
      flags: 1 << 15,
      components: [
        {
          type: 17,
          accent_color: 0xf5a623,
          components: [
            { type: 10, content: '## Seat' },
            { type: 10, content: '-# Decision: pending' },
            { type: 1, components: [{ type: 2, style: 2, label: 'Done', custom_id: 'ncq:q-v2:0\n0' }] },
          ],
        },
      ],
    });

    expect(bodies).toEqual([
      {
        type: 7,
        data: {
          components: [
            {
              type: 17,
              accent_color: 0x80848e,
              components: [
                { type: 10, content: '## Seat' },
                { type: 10, content: '-# Decision: Done' },
              ],
            },
          ],
          allowed_mentions: { parse: [] },
        },
      },
    ]);
  });
});

describe('chat-sdk-bridge answer cards', () => {
  it('dispatches an answer-card click without editing the card', async () => {
    await seedCard('ans-1', ANSWER_ACTION);

    const { edits, actions } = await click('ans-1');

    expect(actions).toEqual(['ans-1:ship:U1']);
    expect(edits).toEqual([]);
  });

  it('classifies from the render read: a row gone for any later read still skips the edit', async () => {
    await seedCard('ans-2', ANSWER_ACTION);
    vi.mocked(getPendingApproval).mockResolvedValue(undefined);

    const { edits, actions } = await click('ans-2');

    expect(actions).toEqual(['ans-2:ship:U1']);
    expect(edits).toEqual([]);
  });

  it('Discord: acknowledges an answer-card click without updating the message', async () => {
    await seedCard('ans-d', ANSWER_ACTION);

    const { bodies, onAction } = await discordClick('ans-d');

    expect(bodies).toEqual([{ type: 6 }]);
    expect(onAction).toHaveBeenCalledWith('ans-d', 'ship', 'U1', 'discord-msg-1', undefined, null);
  });

  it('Discord: classifies from the render read too', async () => {
    await seedCard('ans-d2', ANSWER_ACTION);
    vi.mocked(getPendingApproval).mockResolvedValue(undefined);

    const { bodies } = await discordClick('ans-d2');

    expect(bodies).toEqual([{ type: 6 }]);
  });

  it('Discord: a plain approval card is acknowledged without an UPDATE_MESSAGE either', async () => {
    await seedCard('appr-d', 'test_approval_card');

    const { bodies } = await discordClick('appr-d');

    // type 6, not 7: nothing of the card's content goes back to the platform.
    expect(bodies).toEqual([{ type: 6 }]);
  });

  it('dispatches a plain approval-card click without editing the clicked message', async () => {
    await seedCard('appr-1', 'test_approval_card');

    const { edits, actions } = await click('appr-1');

    expect(actions).toEqual(['appr-1:ship:U1']);
    expect(edits).toEqual([]);
  });
});
