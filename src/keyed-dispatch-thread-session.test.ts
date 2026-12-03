/**
 * `ncl tasks dispatch --thread-key` over real session state: real central DB, real `resolveSession`, real per-session
 * `inbound.db`, and the real router for replies. Only what leaves the process is faked: the container runner and the
 * platform. All identifiers are invented.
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
  GROUPS_DIR: `${TEST_DIR}/groups`,
}));

vi.mock('./message-archive.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./message-archive.js')>()),
  archiveMessage: vi.fn(),
}));

const { TEST_DIR } = vi.hoisted(() => ({ TEST_DIR: uniqueTmpRoot('test-keyed-dispatch-thread') }));

import type { ChannelAdapter, InboundEvent } from './channels/adapter.js';
import { dispatch } from './cli/dispatch.js';
import type { CallerContext } from './cli/frame.js';
import { wakeContainer } from './container-runner.js';
import { deliverSessionMessages, setDeliveryAdapter } from './delivery.js';
import { getDb } from './db/connection.js';
import { closeDb, createAgentGroup, initMigratedTestDb } from './db/index.js';
import { createMessagingGroup, createMessagingGroupAgent } from './db/messaging-groups.js';
import { getSession, taskSeriesId, taskThreadId, updateSession } from './db/sessions.js';
import { recordThreadKeyAnchor } from './db/thread-key-anchors.js';
import { log } from './log.js';
import { inboundDbPath, outboundDbPath } from './mailbox/sqlite/paths.js';
import { dispatchSeriesId } from './modules/mailbox/index.js';
import { resolveTaskSession } from './session-manager.js';
import type { SessionMode } from './types.js';
import './cli/resources/tasks.js';

const CHANNEL = 'discord-fixture';
const SIBLING_CHANNEL = 'discord-fixture-sibling';
const PLATFORM_ID = 'discord:guild-fixture:room-fixture';
const ROOT = 'root-fixture';
const THREAD = `${PLATFORM_ID}:${ROOT}`;
const KEY = 'topic-fixture-42';
const CONTEXT = `watch/${KEY}`;
const TOPIC_FILE = `/workspace/workgroup/watch/topics/${KEY}.md`;
const BRIEF = `You own topic ${KEY}. Read the topic file ${TOPIC_FILE} first, then post under thread_key "${KEY}".`;

function makeAdapter(channelType: string): ChannelAdapter {
  return {
    name: channelType,
    channelType,
    supportsThreads: true,
    async setup() {},
    async teardown() {},
    isConnected: () => true,
    async deliver() {
      return undefined;
    },
    async fetchThreadHistory() {
      return [];
    },
  };
}

async function withAdapters<T>(fn: () => Promise<T>): Promise<T> {
  const { registerChannelAdapter, initChannelAdapters, teardownChannelAdapters } =
    await import('./channels/channel-registry.js');
  for (const channelType of [CHANNEL, SIBLING_CHANNEL]) {
    registerChannelAdapter(channelType, { factory: () => makeAdapter(channelType) });
  }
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

/** The work's agent and a sibling agent on its own bot in the same room, both as the fleet wires them. */
async function seed(sessionMode: SessionMode = 'per-thread'): Promise<string> {
  const at = new Date().toISOString();
  const rooms = [
    { group: 'ag-1', name: 'ava', mg: 'mg-1', channelType: CHANNEL },
    { group: 'ag-2', name: 'ava-sibling', mg: 'mg-2', channelType: SIBLING_CHANNEL },
  ];
  for (const room of rooms) {
    await createAgentGroup({
      id: room.group,
      name: room.name,
      folder: room.name,
      agent_provider: null,
      created_at: at,
    });
    await createMessagingGroup({
      id: room.mg,
      channel_type: room.channelType,
      platform_id: PLATFORM_ID,
      name: '#ops-room',
      is_group: 1,
      unknown_sender_policy: 'public',
      created_at: at,
    });
    await createMessagingGroupAgent({
      id: `w-${room.mg}`,
      messaging_group_id: room.mg,
      agent_group_id: room.group,
      engage_mode: 'mention',
      engage_pattern: null,
      sender_scope: 'all',
      ignored_message_policy: 'accumulate',
      session_mode: room.group === 'ag-1' ? sessionMode : 'per-thread',
      priority: 0,
      default_model: null,
      default_effort: null,
      default_tone: null,
      instructions_profile: null,
      created_at: at,
    });
  }
  // The watcher's own scheduled series, which posts the opening post and dispatches the work.
  const { session: fire } = await resolveTaskSession('ag-1', 'watch-1');
  return fire.id;
}

async function postOpeningPost(): Promise<void> {
  await recordThreadKeyAnchor(
    { agentGroupId: 'ag-1', messagingGroupId: 'mg-1', threadKey: KEY },
    ROOT,
    new Date().toISOString(),
  );
}

function fireCtx(fireSessionId: string): CallerContext {
  return { caller: 'agent', agentGroupId: 'ag-1', sessionId: fireSessionId, messagingGroupId: '' };
}

interface Dispatched {
  admission: string;
  session_id: string;
  row_id: string;
  thread_id?: string;
  thread_warning?: string;
}

async function dispatchWork(fireSessionId: string, args: Record<string, unknown> = {}): Promise<Dispatched> {
  const resp = await dispatch(
    {
      id: `dispatch-${Math.random().toString(36).slice(2)}`,
      command: 'tasks-dispatch',
      args: { context_key: CONTEXT, event_key: 'event-1', thread_key: KEY, prompt: BRIEF, ...args },
    },
    fireCtx(fireSessionId),
  );
  if (!resp.ok) throw new Error(resp.error.message);
  return resp.data as Dispatched;
}

async function sessionsOf(agentGroupId: string) {
  return getDb().all<{ id: string; messaging_group_id: string | null; thread_id: string | null }>(
    "SELECT id, messaging_group_id, thread_id FROM sessions WHERE agent_group_id = ? AND status = 'active' ORDER BY created_at, id",
    agentGroupId,
  );
}

/** The session's work and conversation, without the host's own context rows. */
function inbound(sessionId: string) {
  const db = new Database(inboundDbPath('ag-1', sessionId), { readonly: true });
  try {
    return db
      .prepare(
        `SELECT id, kind, trigger, status, channel_type, platform_id, thread_id, content FROM messages_in
          WHERE kind IN ('task', 'chat', 'chat-sdk') ORDER BY seq`,
      )
      .all() as Array<{
      id: string;
      kind: string;
      trigger: number;
      status: string;
      channel_type: string | null;
      platform_id: string | null;
      thread_id: string | null;
      content: string;
    }>;
  } finally {
    db.close();
  }
}

async function mailboxesHolding(rowId: string): Promise<string[]> {
  const sessions = await getDb().all<{ id: string }>("SELECT id FROM sessions WHERE agent_group_id = 'ag-1'");
  return sessions
    .filter(({ id }) => fs.existsSync(inboundDbPath('ag-1', id)))
    .filter(({ id }) => {
      const db = new Database(inboundDbPath('ag-1', id), { readonly: true });
      try {
        return db.prepare('SELECT 1 FROM messages_in WHERE id = ?').get(rowId) !== undefined;
      } finally {
        db.close();
      }
    })
    .map(({ id }) => id);
}

interface Reply {
  text: string;
  attachments?: ReadonlyArray<{ name: string; mimeType: string; data: string }>;
}

const REPLY: Reply = { text: 'Why is this being built somewhere else?' };

function personReply(channelType: string, id: string, isMention: boolean, reply: Reply): InboundEvent {
  return {
    channelType,
    platformId: PLATFORM_ID,
    threadId: THREAD,
    message: {
      id,
      kind: 'chat-sdk',
      timestamp: new Date().toISOString(),
      isMention,
      content: JSON.stringify({
        ...reply,
        author: { userId: 'person-fixture', fullName: 'Fixture Person', isBot: false },
      }),
    },
  };
}

async function routeReply(id: string, reply: Reply = REPLY): Promise<void> {
  const { routeInbound } = await import('./router.js');
  // Each bot receives its own copy of one platform message; this one addresses the work's bot only.
  await routeInbound(personReply(CHANNEL, id, true, reply));
  await routeInbound(personReply(SIBLING_CHANNEL, id, false, reply));
}

function siblingRows(sessionId: string): number[] {
  const db = new Database(inboundDbPath('ag-2', sessionId), { readonly: true });
  try {
    return (
      db.prepare("SELECT trigger FROM messages_in WHERE kind IN ('chat', 'chat-sdk')").all() as Array<{
        trigger: number;
      }>
    ).map((row) => row.trigger);
  } finally {
    db.close();
  }
}

beforeEach(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  await initMigratedTestDb();
});

afterEach(async () => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  await closeDb();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('ncl tasks dispatch --thread-key', () => {
  it.each([
    [
      'a reply eight minutes in, with two images, before the work has posted',
      {
        text: 'Could another tool play a role here?',
        attachments: [
          { name: 'one.png', mimeType: 'image/png', data: Buffer.from('fixture-one').toString('base64') },
          { name: 'two.png', mimeType: 'image/png', data: Buffer.from('fixture-two').toString('base64') },
        ],
      },
      [[0]],
    ],
    ['a reply four minutes in, asking for a ticket', { text: 'Open a ticket for this, please.' }, []],
  ] as const)(
    "runs the work in its thread's session, so %s reaches the work and wakes no sibling",
    async (_name, reply, sibling) => {
      const fire = await seed();
      await withAdapters(async () => {
        await postOpeningPost();
        const work = await dispatchWork(fire);

        expect(work).toMatchObject({ admission: 'inserted', thread_id: THREAD });
        expect(work).not.toHaveProperty('thread_warning');
        const sessions = await sessionsOf('ag-1');
        expect(sessions).toEqual([
          { id: fire, messaging_group_id: null, thread_id: taskThreadId('watch-1') },
          { id: work.session_id, messaging_group_id: 'mg-1', thread_id: THREAD },
        ]);
        const [task] = inbound(work.session_id);
        expect(task).toMatchObject({
          kind: 'task',
          channel_type: CHANNEL,
          platform_id: PLATFORM_ID,
          thread_id: THREAD,
        });
        expect((await dispatchWork(fire)).admission).toBe('replay');

        await routeReply('reply-fixture-1', { ...reply });

        expect(await sessionsOf('ag-1')).toEqual(sessions);
        expect(inbound(work.session_id).map((r) => [r.kind, r.trigger])).toEqual([
          ['task', 1],
          ['chat-sdk', 1],
        ]);
        // A sibling keeps the reply as context, never woken: in a passive session when the reply has files the
        // archive cannot replay, otherwise in the archive alone.
        expect(
          (await getDb().all<{ id: string }>("SELECT id FROM sessions WHERE agent_group_id = 'ag-2'")).map(({ id }) =>
            siblingRows(id),
          ),
        ).toEqual(sibling);
        expect(new Set(vi.mocked(wakeContainer).mock.calls.map(([s]) => s.id))).toEqual(new Set([work.session_id]));
      });
    },
  );

  it('a reply after the work finished reaches the same session, whose first message names the key, dispatcher and topic file', async () => {
    const fire = await seed();
    await withAdapters(async () => {
      await postOpeningPost();
      const work = await dispatchWork(fire);
      const db = new Database(inboundDbPath('ag-1', work.session_id));
      db.prepare("UPDATE messages_in SET status = 'completed' WHERE id = ?").run(work.row_id);
      db.close();

      await routeReply('reply-fixture-2');

      expect((await sessionsOf('ag-1')).map((s) => s.id)).toEqual([fire, work.session_id]);
      const [first, reply] = inbound(work.session_id);
      expect(first).toMatchObject({ id: work.row_id, kind: 'task', status: 'completed' });
      expect(reply).toMatchObject({ kind: 'chat-sdk', trigger: 1, thread_id: THREAD });
      const content = JSON.parse(first!.content) as {
        prompt: string;
        originSessionId: string;
        dispatch: { contextKey: string; threadKey: string };
      };
      expect(content.dispatch).toMatchObject({ contextKey: CONTEXT, threadKey: KEY });
      expect(taskSeriesId((await getSession(content.originSessionId))?.thread_id ?? null)).toBe('watch-1');
      expect(content.prompt).toContain(TOPIC_FILE);
    });
  });

  it("records the work's run summary under its dispatch series, though its session is a thread's", async () => {
    const fire = await seed();
    await withAdapters(async () => {
      await postOpeningPost();
      const work = await dispatchWork(fire);
      const outbound = new Database(outboundDbPath('ag-1', work.session_id));
      outbound
        .prepare(
          `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, thread_id, in_reply_to, content)
           VALUES ('log-1', ?, 'task_log', NULL, NULL, NULL, ?, ?)`,
        )
        .run(
          new Date().toISOString(),
          work.row_id,
          JSON.stringify({ text: 'Forecast posted.', auto: true, taskMessageIds: [work.row_id] }),
        );
      outbound.close();

      const deliver = vi.fn().mockResolvedValue(undefined);
      setDeliveryAdapter({ deliver });
      await deliverSessionMessages((await getSession(work.session_id))!);

      expect(deliver).not.toHaveBeenCalled();

      const series = dispatchSeriesId(CONTEXT);
      expect(await getDb().all('SELECT series_id, session_id, outcome FROM task_run_outcomes')).toEqual([
        { series_id: series, session_id: work.session_id, outcome: 'ok' },
      ]);
      expect(fs.readFileSync(`${TEST_DIR}/groups/ava/tasks/${series}.md`, 'utf8')).toContain('Forecast posted.');
    });
  });

  it('re-places a context whose thread session was reclaimed on the same thread, and a reply reaches the new one', async () => {
    const fire = await seed();
    await withAdapters(async () => {
      await postOpeningPost();
      const work = await dispatchWork(fire);
      await updateSession(work.session_id, { status: 'closed' });

      const again = await dispatchWork(fire, { event_key: 'event-2' });
      expect(again).toMatchObject({ admission: 'inserted', thread_id: THREAD });
      expect(again.session_id).not.toBe(work.session_id);

      await routeReply('reply-fixture-3');
      expect(await sessionsOf('ag-1')).toEqual([
        { id: fire, messaging_group_id: null, thread_id: taskThreadId('watch-1') },
        { id: again.session_id, messaging_group_id: 'mg-1', thread_id: THREAD },
      ]);
      expect(inbound(again.session_id).map((r) => r.kind)).toEqual(['task', 'chat-sdk']);
    });
  });

  it("a reply after the thread's session was reclaimed starts one session whose first row names the key, context, task and brief", async () => {
    const fire = await seed();
    await withAdapters(async () => {
      await postOpeningPost();
      const work = await dispatchWork(fire);
      await updateSession(work.session_id, { status: 'closed' });

      await routeReply('reply-fixture-4');

      const active = (await sessionsOf('ag-1')).filter((s) => s.thread_id === THREAD);
      expect(active).toHaveLength(1);
      const [context, reply] = inbound(active[0]!.id);
      expect(context).toMatchObject({ kind: 'chat', trigger: 0 });
      const text = JSON.parse(context!.content).text as string;
      for (const part of [KEY, CONTEXT, 'watch-1', TOPIC_FILE]) expect(text).toContain(part);
      expect(reply).toMatchObject({ kind: 'chat-sdk', trigger: 1 });
    });
  });

  it('refuses a thread-bound context once replies there no longer reach its session; a new context runs unbound', async () => {
    const fire = await seed();
    await withAdapters(async () => {
      await postOpeningPost();
      await dispatchWork(fire);
      await getDb().run("UPDATE messaging_group_agents SET session_mode = 'agent-shared' WHERE id = 'w-mg-1'");

      expect((await dispatchWork(fire)).admission).toBe('replay');
      await expect(dispatchWork(fire, { event_key: 'event-2' })).rejects.toThrow(/no longer reach its session/);
      const fresh = await dispatchWork(fire, { context_key: `${CONTEXT}/2` });
      expect(fresh.thread_warning).toMatch(/reaches another session/);
    });
  });

  it('keeps a thread-bound context in its session: another route is refused, and a replay survives a moved anchor', async () => {
    const fire = await seed();
    await withAdapters(async () => {
      await postOpeningPost();
      await recordThreadKeyAnchor(
        { agentGroupId: 'ag-1', messagingGroupId: 'mg-1', threadKey: 'other-topic' },
        'root-other',
        new Date().toISOString(),
      );
      const work = await dispatchWork(fire);

      await expect(dispatchWork(fire, { thread_key: undefined })).rejects.toThrow(/dispatch context collision/);
      await expect(dispatchWork(fire, { thread_key: 'other-topic' })).rejects.toThrow(/dispatch context collision/);
      await recordThreadKeyAnchor(
        { agentGroupId: 'ag-1', messagingGroupId: 'mg-1', threadKey: KEY },
        'root-reposted',
        new Date().toISOString(),
      );
      expect(await dispatchWork(fire)).toMatchObject({
        admission: 'replay',
        session_id: work.session_id,
        thread_id: THREAD,
      });
      expect((await sessionsOf('ag-1')).map((s) => s.id)).toEqual([fire, work.session_id]);
    });
  });

  it.each([
    ['one keyed and one not', [{}, { thread_key: undefined }]],
    ['both keyed', [{}, {}]],
  ] as const)('admits one event dispatched twice at once (%s) in exactly one mailbox', async (_name, calls) => {
    const fire = await seed();
    await withAdapters(async () => {
      await postOpeningPost();
      const results = await Promise.allSettled(calls.map((args) => dispatchWork(fire, args)));

      const admitted = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
      expect(admitted.filter((r) => r.admission === 'inserted')).toHaveLength(1);
      expect(await mailboxesHolding(admitted[0]!.row_id)).toHaveLength(1);
    });
  });

  it.each([
    ['nothing has been posted under the key', 'per-thread', async () => {}, /nothing has been posted under it yet/],
    [
      "a reply in the key's thread reaches another session",
      'agent-shared',
      postOpeningPost,
      /a reply in its thread in #ops-room reaches another session/,
    ],
    [
      'the context already runs in its own task session',
      'per-thread',
      async (fire: string) => {
        await dispatchWork(fire, { thread_key: undefined, event_key: 'event-0' });
        await postOpeningPost();
      },
      /this context already runs in its own task session/,
    ],
  ] as const)('runs unbound and says why when %s', async (_name, mode, setup, reason) => {
    const fire = await seed(mode);
    const warn = vi.spyOn(log, 'warn');
    await withAdapters(async () => {
      await setup(fire);
      const work = await dispatchWork(fire);

      expect(work.admission).toBe('inserted');
      expect(work).not.toHaveProperty('thread_id');
      expect(work.thread_warning).toMatch(reason);
      expect(work.thread_warning).toContain(`thread key ${KEY}`);
      expect(await getSession(work.session_id)).toMatchObject({
        messaging_group_id: null,
        thread_id: taskThreadId(dispatchSeriesId(CONTEXT)),
      });
      expect(warn).toHaveBeenCalledWith(
        'Keyed dispatch runs outside its thread',
        expect.objectContaining({ agentGroupId: 'ag-1', threadKey: KEY }),
      );
    });
  });

  it('refuses a malformed key, a key alongside another route, and a muted thread', async () => {
    const fire = await seed();
    await postOpeningPost();
    await expect(dispatchWork(fire, { thread_key: 'has space' })).rejects.toThrow(/--thread-key must be/);
    await expect(dispatchWork(fire, { thread: true })).rejects.toThrow(/drop --thread$/);
    await expect(dispatchWork(fire, { mute_chat: true })).rejects.toThrow(/--mute-chat would also silence/);
    expect((await sessionsOf('ag-1')).map((s) => s.id)).toEqual([fire]);
  });
});
