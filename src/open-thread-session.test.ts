/**
 * `ncl threads open` over real session state: real central DB, real `resolveSession`, real per-session `inbound.db`,
 * and the real router for the reply. Only what leaves the process is faked: the container runner and the platform.
 * All identifiers are invented.
 */
import fs from 'fs';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./container-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./container-runner.js')>()),
  wakeContainer: vi.fn().mockResolvedValue(true),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

vi.mock('./config.js', async () => ({
  ...(await vi.importActual<typeof import('./config.js')>('./config.js')),
  DATA_DIR: TEST_DIR,
}));

vi.mock('./message-archive.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./message-archive.js')>()),
  archiveMessage: vi.fn(),
}));

vi.mock('./thread-links.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./thread-links.js')>()),
  threadPermalink: vi.fn().mockResolvedValue(null),
}));

const { TEST_DIR, state } = vi.hoisted(() => ({
  TEST_DIR: uniqueTmpRoot('test-open-thread-session'),
  state: { failBriefWrite: false },
}));

vi.mock('./session-manager.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./session-manager.js')>();
  return {
    ...real,
    writeSessionMessage: vi.fn((...args: Parameters<typeof real.writeSessionMessage>) =>
      state.failBriefWrite ? Promise.reject(new Error('session db unavailable')) : real.writeSessionMessage(...args),
    ),
  };
});

import { resolveRequester } from './caller-identity.js';
import type { ChannelAdapter, InboundEvent } from './channels/adapter.js';
import { lookup } from './cli/registry.js';
import { wakeContainer } from './container-runner.js';
import { getDb } from './db/connection.js';
import { closeDb, createAgentGroup, initMigratedTestDb } from './db/index.js';
import { createMessagingGroup, createMessagingGroupAgent } from './db/messaging-groups.js';
import { getSession, isTaskThread } from './db/sessions.js';
import { inboundDbPath } from './mailbox/sqlite/paths.js';
import type { SessionMode } from './types.js';
import './cli/resources/threads.js';

const CHANNEL = 'slack-fixture';
const PLATFORM_ID = 'slack:C0FIXTURE1';
const PARENT_TS = '1700000000.000100';
const THREAD = `${PLATFORM_ID}:${PARENT_TS}`;
const BRIEF = 'Check that the nightly export finished and say what failed, if anything.';

const postParent = vi.fn();
const createThread = vi.fn();

function makeAdapter(): ChannelAdapter {
  return {
    name: CHANNEL,
    channelType: CHANNEL,
    supportsThreads: true,
    async setup() {},
    async teardown() {},
    isConnected: () => true,
    async deliver() {
      return undefined;
    },
    postParent,
    createThread,
  };
}

async function withAdapter<T>(fn: () => Promise<T>): Promise<T> {
  const { registerChannelAdapter, initChannelAdapters, teardownChannelAdapters } =
    await import('./channels/channel-registry.js');
  registerChannelAdapter(CHANNEL, { factory: () => makeAdapter() });
  await initChannelAdapters(() => ({
    onInbound: () => {},
    onInboundEvent: () => {},
    onMetadata: () => {},
    onAction: () => {},
  }));
  try {
    return await fn();
  } finally {
    await teardownChannelAdapters();
  }
}

async function seed(sessionMode: SessionMode): Promise<void> {
  const at = new Date().toISOString();
  await createAgentGroup({ id: 'ag-1', name: 'ava', folder: 'ava', agent_provider: null, created_at: at });
  await createMessagingGroup({
    id: 'mg-1',
    channel_type: CHANNEL,
    platform_id: PLATFORM_ID,
    name: '#qa-room',
    is_group: 1,
    unknown_sender_policy: 'strict',
    created_at: at,
  });
  await createMessagingGroupAgent({
    id: 'w-1',
    messaging_group_id: 'mg-1',
    agent_group_id: 'ag-1',
    engage_mode: 'pattern',
    engage_pattern: '.',
    sender_scope: 'all',
    ignored_message_policy: 'drop',
    session_mode: sessionMode,
    priority: 0,
    default_model: null,
    default_effort: null,
    default_tone: null,
    instructions_profile: null,
    created_at: at,
  });
}

async function openThread(by = 'Relay for Alice') {
  const cmd = lookup('threads-open')!;
  return cmd.handler(
    cmd.parseArgs({ group: 'ag-1', channel: '#qa-room', title: 'Nightly export check', brief: BRIEF, by }),
    { caller: 'host' },
  ) as Promise<{ threadId: string; sessionId: string }>;
}

async function sessionsOf(agentGroupId: string) {
  return getDb().all<{ id: string; messaging_group_id: string | null; thread_id: string | null }>(
    "SELECT id, messaging_group_id, thread_id FROM sessions WHERE agent_group_id = ? AND status = 'active'",
    agentGroupId,
  );
}

/** The conversation's messages, without the host's own context rows (recall) that precede any first message. */
function inboundMessages(sessionId: string) {
  const db = new Database(inboundDbPath('ag-1', sessionId), { readonly: true });
  try {
    return db
      .prepare(
        `SELECT id, kind, trigger, channel_type, platform_id, thread_id, content FROM messages_in
          WHERE kind IN ('chat', 'chat-sdk') ORDER BY seq`,
      )
      .all() as Array<{
      id: string;
      kind: string;
      trigger: number;
      channel_type: string | null;
      platform_id: string | null;
      thread_id: string | null;
      content: string;
    }>;
  } finally {
    db.close();
  }
}

function personReply(id: string): InboundEvent {
  return {
    channelType: CHANNEL,
    platformId: PLATFORM_ID,
    threadId: THREAD,
    message: {
      id,
      kind: 'chat-sdk',
      timestamp: new Date().toISOString(),
      content: JSON.stringify({
        text: 'Also check the weekly one.',
        author: { userId: 'U0FIXTURE9', fullName: 'Fixture Person', isBot: false },
      }),
    },
  };
}

beforeEach(async () => {
  state.failBriefWrite = false;
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  await initMigratedTestDb();
  postParent.mockResolvedValue({ messageId: PARENT_TS });
  createThread.mockResolvedValue({ threadId: PARENT_TS, messageId: '1700000000.000200' });
});

afterEach(async () => {
  vi.clearAllMocks();
  await closeDb();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('ncl threads open', () => {
  it("gives the brief to the thread's own session, and a person's reply in the thread continues it", async () => {
    await seed('shared');
    await withAdapter(async () => {
      const opened = await openThread();

      const sessions = await sessionsOf('ag-1');
      expect(sessions).toEqual([{ id: opened.sessionId, messaging_group_id: 'mg-1', thread_id: THREAD }]);
      expect(isTaskThread(sessions[0]!.thread_id)).toBe(false);

      const [brief, ...rest] = inboundMessages(opened.sessionId);
      expect(rest).toEqual([]);
      expect(brief).toMatchObject({
        kind: 'chat',
        trigger: 1,
        channel_type: CHANNEL,
        platform_id: PLATFORM_ID,
        thread_id: THREAD,
      });
      expect(JSON.parse(brief!.content)).toMatchObject({ sender: 'Relay for Alice (ncl threads open)' });
      expect(JSON.parse(brief!.content).text).toContain(`"""\n${BRIEF}\n"""`);
      expect(vi.mocked(wakeContainer).mock.calls.map(([s]) => s.id)).toEqual([opened.sessionId]);

      const { routeInbound } = await import('./router.js');
      await routeInbound(personReply('1700000000.000300'));

      expect(await sessionsOf('ag-1')).toEqual(sessions);
      expect(inboundMessages(opened.sessionId).map((r) => r.kind)).toEqual(['chat', 'chat-sdk']);
    });
  });

  it('scrubs a credential-labelled value from the opening message the platform receives', async () => {
    await seed('per-thread');
    await withAdapter(async () => {
      const cmd = lookup('threads-open')!;
      await cmd.handler(
        cmd.parseArgs({
          group: 'ag-1',
          channel: '#qa-room',
          title: 'Nightly export check',
          brief: 'Log in with password: Fake-Pw-1 and check the export.',
          by: 'Relay for Alice',
        }),
        { caller: 'host' },
      );
    });
    const firstMessage = String(createThread.mock.calls[0]![3]);
    expect(firstMessage).toContain('password: [redacted]');
    expect(firstMessage).not.toContain('Fake-Pw-1');
  });

  it('scrubs a title before cutting it to 80 characters, so no password prefix survives the cut', async () => {
    await seed('per-thread');
    await withAdapter(async () => {
      const cmd = lookup('threads-open')!;
      await cmd.handler(
        cmd.parseArgs({
          group: 'ag-1',
          channel: '#qa-room',
          title: 'Quarterly release validation team shared staging account login — Password: ToyOnly77',
          brief: 'Check the staging login.',
          by: 'Relay for Alice',
        }),
        { caller: 'host' },
      );
    });
    const title = String(createThread.mock.calls[0]![2]);
    expect(title).toHaveLength(80);
    expect(title).not.toContain('ToyOn');
  });

  it('refuses before posting where a reply in a new thread would reach another session', async () => {
    await seed('agent-shared');
    await withAdapter(async () => {
      await expect(openThread()).rejects.toThrow(/would not reach the thread's session/);
    });
    expect(postParent).not.toHaveBeenCalled();
    expect(await sessionsOf('ag-1')).toEqual([]);
  });

  it('identifies nobody by the brief, whatever opener label it carries', async () => {
    await seed('per-thread');
    await withAdapter(async () => {
      const opened = await openThread('system');
      const { routeInbound } = await import('./router.js');
      await routeInbound(personReply('1700000000.000300'));

      const session = await getSession(opened.sessionId);
      expect(await resolveRequester(session!)).toEqual({ kind: 'unclear', reason: 'unidentified' });
    });
  });

  it('leaves the session unengaged when the brief could not be stored, so a reply replays the thread', async () => {
    await seed('per-thread');
    state.failBriefWrite = true;
    await withAdapter(async () => {
      await expect(openThread()).rejects.toThrow(/but the agent was not given the brief/);
    });
    const [session] = await sessionsOf('ag-1');
    expect((await getSession(session!.id))?.engaged_at ?? null).toBeNull();
  });
});
