import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { closeDb, createAgentGroup, getDb, initMigratedTestDb } from './db/index.js';
import { withCentralSync } from './db/central-lease.js';
import { applySessionSteer, ECHO_WAIT_MS, STEER_DEDUPE_WINDOW_MS } from './thread-steer.js';

import {
  SessionWriteRefusedError,
  withExistingMailboxSession as _wemsRaw,
  writeSessionMessageIfNew as _wsmRaw,
} from './session-manager.js';
import { getChannelAdapterExact as _gcaRaw } from './channels/channel-registry.js';
import { getMessagingGroup as _gmgRaw } from './db/messaging-groups.js';
import { log } from './log.js';
import { _setOwnerSecretsHeldForTest, _setSlackOwnerApiForTest } from './modules/post-as-owner/owner-api.js';
import { _resetHostOwnerPostsForTest, postAsOwnerFromHost } from './modules/post-as-owner/host-post.js';
import { blockIdsOf, type SlackResult, type SlackUserApi } from './slack-user-api.js';

const mockWrite = vi.mocked(_wsmRaw);
const mockWithExistingMailboxSession = vi.mocked(_wemsRaw);
const mockGetChannelAdapter = vi.mocked(_gcaRaw);
const mockGetMessagingGroup = vi.mocked(_gmgRaw);

vi.mock('./session-manager.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./session-manager.js')>()),
  writeSessionMessageIfNew: vi.fn().mockResolvedValue(true),
  withExistingMailboxSession: vi.fn().mockResolvedValue(undefined),
}));

const outboundWrite = vi.hoisted(() => vi.fn());
vi.mock('./modules/mailbox/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./modules/mailbox/index.js')>()),
  withExistingNanoclawOutbound: vi.fn(
    async (_agentGroupId: string, _sessionId: string, action: (outbound: unknown) => unknown) =>
      action({ writeOutboundDirect: outboundWrite }),
  ),
}));

vi.mock('./request-wake.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./request-wake.js')>()),
  requestWake: vi.fn().mockResolvedValue(true),
}));

vi.mock('./channels/channel-registry.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./channels/channel-registry.js')>()),
  getChannelAdapterExact: vi.fn().mockReturnValue(undefined),
}));

vi.mock('./db/messaging-groups.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./db/messaging-groups.js')>()),
  getMessagingGroup: vi.fn().mockResolvedValue(undefined),
}));

const BY = 'Relay for Alice';
const NOW = Date.parse('2026-06-01T12:00:00.000Z');

function now(): string {
  return new Date().toISOString();
}

async function seedAgentGroup(id: string): Promise<void> {
  await createAgentGroup({ id, name: id, folder: id, agent_provider: null, created_at: now() });
}

async function seedSession(sessId: string, agId: string, threadId: string | null = null): Promise<void> {
  await getDb().run(
    "INSERT OR IGNORE INTO sessions (id, agent_group_id, messaging_group_id, thread_id, status, created_at) VALUES (?, ?, NULL, ?, 'active', ?)",
    sessId,
    agId,
    threadId ?? sessId,
    now(),
  );
}

function steer(sessionId: string, text: string, by = BY, at = NOW) {
  return applySessionSteer(sessionId, { text, by }, at);
}

function written(call = 0): { message: Record<string, unknown>; content: Record<string, unknown>; options: unknown } {
  const [, , message, options] = mockWrite.mock.calls[call]!;
  return {
    message: message as unknown as Record<string, unknown>,
    content: JSON.parse(message.content) as Record<string, unknown>,
    options,
  };
}

function resetMocks(): void {
  mockWrite.mockReset();
  mockWrite.mockResolvedValue(true);
  mockGetChannelAdapter.mockReset();
  mockGetChannelAdapter.mockReturnValue(undefined);
  mockGetMessagingGroup.mockReset();
  mockGetMessagingGroup.mockResolvedValue(undefined);
  outboundWrite.mockReset();
}

describe('applySessionSteer', () => {
  beforeEach(async () => {
    resetMocks();
    await initMigratedTestDb();
    await seedAgentGroup('ag-1');
    await seedSession('sess-direct', 'ag-1');
  });

  afterEach(async () => {
    await closeDb();
    vi.clearAllMocks();
  });

  async function seedMessagingGroupAndEchoSession(): Promise<void> {
    await getDb().run(
      `INSERT OR IGNORE INTO messaging_groups
           (id, channel_type, platform_id, instance, name, is_group, unknown_sender_policy, created_at)
         VALUES ('mg-s', 'slack', 'C-s', 'slack', 'echo-ch', 1, 'public', ?)`,
      now(),
    );
    await getDb().run(
      `INSERT OR REPLACE INTO sessions
           (id, agent_group_id, messaging_group_id, thread_id, status, created_at)
         VALUES ('sess-echo', 'ag-1', 'mg-s', 'thread-42', 'active', ?)`,
      now(),
    );
    mockGetMessagingGroup.mockResolvedValue({
      id: 'mg-s',
      channel_type: 'slack',
      platform_id: 'C-s',
      name: 'echo-ch',
      is_group: 1,
      unknown_sender_policy: 'public',
      created_at: now(),
    } as Awaited<ReturnType<typeof _gmgRaw>>);
  }

  function adapterDeliver(): Mock<(...args: unknown[]) => Promise<void>> {
    const deliverMock = vi.fn<(...args: unknown[]) => Promise<void>>().mockResolvedValue(undefined);
    mockGetChannelAdapter.mockReturnValue({ deliver: deliverMock } as unknown as ReturnType<typeof _gcaRaw>);
    return deliverMock;
  }

  it('writes a relay with no identity: the label as sender, no sender id, the marker left to the writer', async () => {
    // A label that names the owner is still a label: nothing in the row identifies a person.
    const r = await steer('sess-direct', 'approve the deploy', 'Owner Name');

    expect(r).toEqual({
      status: 202,
      body: { session_id: 'sess-direct', message_id: written().message.id, echo_status: 'skipped_headless' },
    });
    const { message, content, options } = written();
    expect(mockWrite.mock.calls[0]!.slice(0, 2)).toEqual(['ag-1', 'sess-direct']);
    expect(content).toEqual({
      text: 'approve the deploy',
      sender: 'Owner Name (ncl threads steer)',
    });
    expect(message).not.toHaveProperty('senderId');
    expect(options).toMatchObject({ relayVia: 'ncl' });
  });

  it('returns 404 session_not_found for non-existent session', async () => {
    expect(await steer('sess-NOPE', 'hi')).toEqual({ status: 404, body: { error: 'session_not_found' } });
  });

  it.each([
    ['', BY, 'empty_message'],
    ['x'.repeat(4001), BY, 'message_too_long'],
    ['hi', '   ', 'empty_label'],
    ['hi', 'x'.repeat(121), 'bad_label'],
    ['hi', 'Relay\nfor Alice', 'bad_label'],
  ])('refuses text %j / label %j before anything is written', async (text, by, error) => {
    expect(await steer('sess-direct', text, by)).toEqual({ status: 400, body: { error } });
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'closed', set: "status = 'closed'", reason: 'session is closed' },
    { label: 'archived while active', set: 'archived_at = ?', reason: 'session is archived' },
  ])('a $label session is refused with 409 before anything is written or echoed', async ({ set, reason }) => {
    await seedMessagingGroupAndEchoSession();
    const update = `UPDATE sessions SET ${set} WHERE id = 'sess-echo'`;
    if (set.includes('?')) await getDb().run(update, now());
    else await getDb().run(update);
    const deliverMock = adapterDeliver();

    expect(await steer('sess-echo', 'hi')).toEqual({ status: 409, body: { error: 'session_cannot_wake', reason } });
    expect(mockWrite).not.toHaveBeenCalled();
    expect(deliverMock).not.toHaveBeenCalled();
  });

  it('a session that closes before the insert is refused there with 409 and no echo', async () => {
    await seedMessagingGroupAndEchoSession();
    mockWrite.mockRejectedValueOnce(new SessionWriteRefusedError('session is closed'));
    const deliverMock = adapterDeliver();

    expect(await steer('sess-echo', 'hi')).toEqual({
      status: 409,
      body: { error: 'session_cannot_wake', reason: 'session is closed' },
    });
    expect(deliverMock).not.toHaveBeenCalled();
    const { guard } = mockWrite.mock.calls[0]![3] as { guard: () => unknown };
    expect(await withCentralSync(guard, 'test')).toBe(true);
    await getDb().run("UPDATE sessions SET status = 'closed' WHERE id = 'sess-echo'");
    expect(await withCentralSync(guard, 'test')).toEqual({ ok: false, reason: 'session is closed' });
  });

  it('any other write failure is thrown, not reported as a refusal: the row may have landed', async () => {
    mockWrite.mockRejectedValueOnce(new Error('session sess-direct has been reclaimed'));
    await expect(steer('sess-direct', 'hi')).rejects.toThrow('has been reclaimed');
  });

  it('the same words and label within the window are one message: the retry is not written or echoed again', async () => {
    await seedMessagingGroupAndEchoSession();
    const deliverMock = adapterDeliver();
    await steer('sess-echo', 'check in', BY, NOW);
    mockWrite.mockResolvedValueOnce(false);
    const retry = await steer('sess-echo', 'check in', BY, NOW + 1000);

    expect(retry).toEqual({
      status: 202,
      body: { session_id: 'sess-echo', message_id: written(0).message.id, already_sent: true },
    });
    expect(written(1).message.id).toBe(written(0).message.id);
    expect(deliverMock).toHaveBeenCalledTimes(1);
  });

  it('different words, a different label, another session or a later window is a different message', async () => {
    await seedSession('sess-other', 'ag-1');
    const at = Math.floor(NOW / STEER_DEDUPE_WINDOW_MS) * STEER_DEDUPE_WINDOW_MS;
    await steer('sess-direct', 'hi', BY, at);
    await steer('sess-direct', 'hi there', BY, at);
    await steer('sess-direct', 'hi', 'Relay for Blake', at);
    await steer('sess-other', 'hi', BY, at);
    await steer('sess-direct', 'hi', BY, at + STEER_DEDUPE_WINDOW_MS);
    const ids = mockWrite.mock.calls.map((c) => c[2].id);
    expect(new Set(ids).size).toBe(5);
  });

  it('a relayed /kill into a room-bound session is written like any other words: stopping is not an admin command', async () => {
    await seedMessagingGroupAndEchoSession();
    const r = await steer('sess-echo', '/kill');
    expect(r.status).toBe(202);
    expect(mockWrite).toHaveBeenCalledOnce();
    expect(written().content.text).toBe('/kill');
  });

  it('a relayed /kill into a session with no room binding (agent-shared) is refused: it may serve rooms the relay does not', async () => {
    expect(await steer('sess-direct', '/kill')).toEqual({
      status: 403,
      body: { error: 'command_denied', command: '/kill' },
    });
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it("echoes through the thread's own bot instance, signed with the label, as one complete post", async () => {
    await seedMessagingGroupAndEchoSession();
    const mg = await _gmgRaw('mg-s');
    mockGetMessagingGroup.mockResolvedValue({ ...mg!, instance: 'slack-acme' });
    const deliverMock = adapterDeliver();

    const r = await steer('sess-echo', 'check in');

    expect(mockGetChannelAdapter).toHaveBeenCalledWith('slack-acme');
    expect(deliverMock).toHaveBeenCalledWith('C-s', 'thread-42', {
      kind: 'chat',
      content: { text: '[relayed] check in — Relay for Alice', requireCompleteDelivery: true },
    });
    expect(r.body['echo_status']).toBe('echoed');
  });

  it('scrubs a credential-labelled value from the echo the platform receives', async () => {
    await seedMessagingGroupAndEchoSession();
    const deliverMock = adapterDeliver();

    await steer('sess-echo', 'use password: Fake-Pw-1 for the retry');

    const echoed = (deliverMock.mock.calls[0]![2] as { content: { text: string } }).content.text;
    expect(echoed).toContain('password: [redacted]');
    expect(echoed).not.toContain('Fake-Pw-1');
  });

  it('a failed echo is reported, and the steer still stands', async () => {
    await seedMessagingGroupAndEchoSession();
    adapterDeliver().mockRejectedValueOnce(new Error('platform down'));
    const r = await steer('sess-echo', 'check in');
    expect(r.status).toBe(202);
    expect(r.body['echo_status']).toBe('echo_failed');
  });

  it('an echo slower than the wait answers pending', async () => {
    await seedMessagingGroupAndEchoSession();
    let started = false;
    adapterDeliver().mockImplementationOnce(() => {
      started = true;
      return new Promise<void>(() => {});
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const pending = steer('sess-echo', 'check in');
      await vi.waitFor(() => expect(started).toBe(true));
      await vi.advanceTimersByTimeAsync(ECHO_WAIT_MS);
      expect((await pending).body['echo_status']).toBe('pending');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('applySessionSteer — the echo in the owner name', () => {
  const PLATFORM = 'slack:C0DEMO1';
  const THREAD = 'slack:C0DEMO1:1790000000.000100';
  let posts: unknown[][];
  let deletes: unknown[][];
  /** Null: Slack stores the post as sent, its block ids included. */
  let answer: SlackResult | null;
  let heldLookups: string[];
  let held: Array<{ name: string }>;
  let ownerApi: SlackUserApi;
  let reads: unknown[][];
  /** Null: the owner token reads the thread. */
  let readAnswer: SlackResult | null;

  beforeEach(async () => {
    resetMocks();
    posts = [];
    deletes = [];
    heldLookups = [];
    answer = null;
    reads = [];
    readAnswer = null;
    held = [{ name: 'approved-run-slack-owner-acme token' }];
    _setOwnerSecretsHeldForTest(async (agent) => (heldLookups.push(agent), held));
    ownerApi = {
      postMessage: async (...args: unknown[]) => (
        posts.push(args),
        answer ?? { ok: true, ts: '1790000000.000900', blockIds: blockIdsOf(args[3]) }
      ),
      deleteMessage: async (...args: unknown[]) => (deletes.push(args), { ok: true, ts: String(args[1]) }),
      messageBlockIds: async (...args: unknown[]) => (
        reads.push(args),
        readAnswer ?? { ok: true, ts: String(args[1]), blockIds: [] }
      ),
    } as unknown as SlackUserApi;
    _setSlackOwnerApiForTest(async () => ownerApi);
    await initMigratedTestDb();
    await getDb().run("INSERT INTO workgroups (id, display_name, created_at) VALUES ('acme', 'Acme', ?)", now());
    await createAgentGroup({ id: 'ag-w', name: 'ag-w', folder: 'ag-w', agent_provider: null, created_at: now() });
    await getDb().run("UPDATE agent_groups SET workgroup_id = 'acme' WHERE id = 'ag-w'");
    await getDb().run(
      `INSERT INTO messaging_groups (id, channel_type, platform_id, instance, name, is_group, unknown_sender_policy, created_at)
         VALUES ('mg-w', 'slack-acme', ?, 'slack-acme', 'room', 1, 'public', ?)`,
      PLATFORM,
      now(),
    );
    await getDb().run(
      `INSERT INTO sessions (id, agent_group_id, messaging_group_id, thread_id, status, created_at)
         VALUES ('sess-w', 'ag-w', 'mg-w', ?, 'active', ?)`,
      THREAD,
      now(),
    );
  });

  afterEach(async () => {
    _setOwnerSecretsHeldForTest(null);
    _setSlackOwnerApiForTest(null);
    _resetHostOwnerPostsForTest();
    await closeDb();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  function room(channelType: string, platformId = PLATFORM): void {
    mockGetMessagingGroup.mockResolvedValue({
      id: 'mg-w',
      channel_type: channelType,
      platform_id: platformId,
      instance: channelType,
      name: 'room',
      is_group: 1,
      unknown_sender_policy: 'public',
      created_at: now(),
    } as Awaited<ReturnType<typeof _gmgRaw>>);
  }

  function botDeliver(): Mock<(...args: unknown[]) => Promise<void>> {
    const deliver = vi.fn<(...args: unknown[]) => Promise<void>>().mockResolvedValue(undefined);
    mockGetChannelAdapter.mockReturnValue({ deliver } as unknown as ReturnType<typeof _gcaRaw>);
    return deliver;
  }

  it('posts the copy as the owner into the Slack thread, marked as the host relay, and no bot copy', async () => {
    room('slack-acme');
    const deliver = botDeliver();
    const r = await applySessionSteer('sess-w', { text: 'check in', by: BY }, NOW);
    expect(posts.map((p) => p.slice(0, 3))).toEqual([
      ['C0DEMO1', '[relayed] check in — Relay for Alice', '1790000000.000100'],
    ]);
    expect(posts[0]![3]).toEqual([
      {
        type: 'section',
        block_id: expect.stringMatching(/^nanoclaw-host-relay-/),
        text: { type: 'mrkdwn', text: '[relayed] check in — Relay for Alice' },
      },
    ]);
    expect(heldLookups).toEqual(['approved-run-slack-owner-acme']);
    expect(reads).toEqual([['C0DEMO1', '1790000000.000100']]);
    expect(await getDb().all('SELECT owner_agent, channel, ts FROM host_owner_relays')).toEqual([
      { owner_agent: 'approved-run-slack-owner-acme', channel: 'C0DEMO1', ts: '1790000000.000900' },
    ]);
    expect(deliver).not.toHaveBeenCalled();
    expect(r.body['echo_status']).toBe('echoed_as_owner');
  });

  it('an owner post whose record cannot be written still counts as posted, with an error log', async () => {
    await getDb().run('DROP TABLE host_owner_relays');
    room('slack-acme');
    const deliver = botDeliver();
    const error = vi.spyOn(log, 'error');
    const r = await applySessionSteer('sess-w', { text: 'check in', by: BY }, NOW);
    expect(posts).toHaveLength(1);
    expect(deliver).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(
      'Owner relay not recorded: an edit through a token that cannot read its channel would not be refused',
      expect.objectContaining({ ts: '1790000000.000900' }),
    );
    expect(r.body['echo_status']).toBe('echoed_as_owner');
  });

  it('an owner post Slack stored without the mark is deleted, the bot copy goes out, and owner posts stop', async () => {
    answer = { ok: true, ts: '1790000000.000900', blockIds: ['Xy1z'] };
    room('slack-acme');
    const deliver = botDeliver();
    const error = vi.spyOn(log, 'error');
    const r = await applySessionSteer('sess-w', { text: 'check in', by: BY }, NOW);
    expect(deletes).toEqual([['C0DEMO1', '1790000000.000900']]);
    expect(error).toHaveBeenCalledWith(
      'Owner post stored without its host-relay mark: deleted it and stopped owner posts',
      expect.objectContaining({ ts: '1790000000.000900', deleted: true }),
    );
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(r.body['echo_status']).toBe('echoed');

    answer = null;
    await applySessionSteer('sess-w', { text: 'and again', by: BY }, NOW);
    expect(posts).toHaveLength(1);
    expect(deliver).toHaveBeenCalledTimes(2);
  });

  it('sets the stop in the same turn Slack answers unmarked, so a post starting right after is refused at once', async () => {
    room('slack-acme');
    botDeliver();
    let answerNow = (_answer: SlackResult): void => {};
    const answered = new Promise<SlackResult>((resolve) => (answerNow = resolve));
    ownerApi.postMessage = ((...args: unknown[]) => (posts.push(args), answered)) as SlackUserApi['postMessage'];
    const steer = applySessionSteer('sess-w', { text: 'check in', by: BY }, NOW);
    while (posts.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    // Runs right after the steer's own continuation on Slack's answer, before anything that continuation awaits.
    let sameTurn: ReturnType<typeof postAsOwnerFromHost> | undefined;
    void answered.then(() => {
      sameTurn = postAsOwnerFromHost({
        agentGroupId: 'ag-w',
        channelType: 'slack-acme',
        platformId: PLATFORM,
        threadId: THREAD,
        text: 'second',
      });
    });
    answerNow({ ok: true, ts: '1790000000.000900', blockIds: ['Xy1z'] });
    await steer;

    expect(await sameTurn).toEqual({
      outcome: 'failed',
      reason: expect.stringMatching(/owner posts are off until restart/),
    });
    expect(heldLookups).toHaveLength(1);
    expect(posts).toHaveLength(1);
    expect(deletes).toEqual([['C0DEMO1', '1790000000.000900']]);
    expect(await getDb().all('SELECT * FROM host_owner_relays')).toEqual([]);
  });

  it('a steer still waiting for its client when another trips the stop posts nothing as the owner', async () => {
    answer = { ok: true, ts: '1790000000.000900', blockIds: ['Xy1z'] };
    room('slack-acme');
    const deliver = botDeliver();
    const warn = vi.spyOn(log, 'warn');
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let waiting = (): void => {};
    const parked = new Promise<void>((resolve) => (waiting = resolve));
    let clients = 0;
    _setSlackOwnerApiForTest(async () => {
      clients += 1;
      if (clients === 1) {
        waiting();
        await gate;
      }
      return ownerApi;
    });

    const first = applySessionSteer('sess-w', { text: 'first', by: BY }, NOW);
    await parked;
    const second = await applySessionSteer('sess-w', { text: 'second', by: BY }, NOW);
    release();
    const late = await first;

    expect(posts.map((p) => p[1])).toEqual(['[relayed] second — Relay for Alice']);
    expect(deletes).toHaveLength(1);
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(second.body['echo_status']).toBe('echoed');
    expect(late.body['echo_status']).toBe('echoed');
    expect(warn).toHaveBeenCalledWith('steer: owner echo failed; posting the bot copy', {
      sessionId: 'sess-w',
      reason: expect.stringMatching(/owner posts are off until restart/),
    });
  });

  it('an owner token that cannot read the conversation gets the bot copy, without a warning', async () => {
    readAnswer = { ok: false, error: 'missing_scope' };
    room('slack-acme');
    const deliver = botDeliver();
    const warn = vi.spyOn(log, 'warn');
    const r = await applySessionSteer('sess-w', { text: 'check in', by: BY }, NOW);
    expect(reads).toEqual([['C0DEMO1', '1790000000.000100']]);
    expect(posts).toEqual([]);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
    expect(r.body['echo_status']).toBe('echoed');
  });

  it('a thread the owner token fails to read for another reason gets the bot copy, with a warning', async () => {
    readAnswer = { ok: false, error: 'ratelimited' };
    room('slack-acme');
    const deliver = botDeliver();
    const warn = vi.spyOn(log, 'warn');
    await applySessionSteer('sess-w', { text: 'check in', by: BY }, NOW);
    expect(posts).toEqual([]);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('steer: owner echo failed; posting the bot copy', {
      sessionId: 'sess-w',
      reason: 'the thread could not be read first (ratelimited)',
    });
  });

  it('a workgroup with no vaulted owner token gets the bot copy, without a warning', async () => {
    held = [];
    room('slack-acme');
    const deliver = botDeliver();
    const warn = vi.spyOn(log, 'warn');
    const r = await applySessionSteer('sess-w', { text: 'check in', by: BY }, NOW);
    expect(posts).toEqual([]);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
    expect(r.body['echo_status']).toBe('echoed');
  });

  it('a Discord thread gets the bot copy even where the workgroup could post as the owner', async () => {
    room('discord-acme', 'discord:1234:5678');
    await getDb().run("UPDATE sessions SET thread_id = 'discord:1234:9999' WHERE id = 'sess-w'");
    const deliver = botDeliver();
    const r = await applySessionSteer('sess-w', { text: 'check in', by: BY }, NOW);
    expect(heldLookups).toEqual([]);
    expect(posts).toEqual([]);
    expect(deliver).toHaveBeenCalledWith('discord:1234:5678', 'discord:1234:9999', {
      kind: 'chat',
      content: { text: '[relayed] check in — Relay for Alice', requireCompleteDelivery: true },
    });
    expect(r.body['echo_status']).toBe('echoed');
  });

  it('an owner post Slack refuses falls back to the bot copy, with a warning naming the reason', async () => {
    answer = { ok: false, error: 'channel_not_found' };
    room('slack-acme');
    const deliver = botDeliver();
    const warn = vi.spyOn(log, 'warn');
    const r = await applySessionSteer('sess-w', { text: 'check in', by: BY }, NOW);
    expect(posts).toHaveLength(1);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('steer: owner echo failed; posting the bot copy', {
      sessionId: 'sess-w',
      reason: 'Slack refused it (channel_not_found)',
    });
    expect(r.body['echo_status']).toBe('echoed');
  });

  it('a vault that cannot be read falls back to the bot copy, with a warning', async () => {
    _setOwnerSecretsHeldForTest(async () => {
      throw new Error('onecli down');
    });
    room('slack-acme');
    const deliver = botDeliver();
    const warn = vi.spyOn(log, 'warn');
    await applySessionSteer('sess-w', { text: 'check in', by: BY }, NOW);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('steer: owner echo failed; posting the bot copy', {
      sessionId: 'sess-w',
      reason: 'the vault could not be read (onecli down)',
    });
  });

  it('an owner post Slack never answered also gets the bot copy, with a warning that both may show', async () => {
    answer = { ok: false, error: 'no_answer' };
    room('slack-acme');
    const deliver = botDeliver();
    const warn = vi.spyOn(log, 'warn');
    const r = await applySessionSteer('sess-w', { text: 'check in', by: BY }, NOW);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('steer: owner echo unanswered, so it may have posted; posting the bot copy too', {
      sessionId: 'sess-w',
      reason: 'Slack did not answer',
    });
    expect(r.body['echo_status']).toBe('echoed');
  });
});

describe('applySessionSteer — model/effort flags', () => {
  beforeEach(async () => {
    resetMocks();
    // A task session's series was routed to one room; its answers, and so the notice, go there.
    mockWithExistingMailboxSession.mockReset();
    mockWithExistingMailboxSession.mockImplementation(async (_ag, _sess, action) =>
      action({
        getLatestRoutedTaskRow: (seriesId: string) =>
          seriesId === 'series-demo'
            ? { channel_type: 'slack', platform_id: 'slack:C0DEMO', thread_id: '1700000000.000100', content: '{}' }
            : null,
      } as never),
    );
    await initMigratedTestDb();
    await seedAgentGroup('ag-1');
    await seedSession('sess-task', 'ag-1', 'system:tasks:series-demo');
  });

  afterEach(async () => {
    await closeDb();
    vi.clearAllMocks();
  });

  it('carries -m/-e as flagIntent with the cleaned text, and posts the ⚙️ confirmation to the series room', async () => {
    const r = await steer('sess-task', '-m fable -e high summarize the backlog');
    expect(r.status).toBe(202);

    const { content } = written();
    expect(content['text']).toBe('summarize the backlog');
    expect(content['flagIntent']).toEqual({ stickyModel: 'fable', stickyEffort: 'high' });
    expect(content['flagAck']).toBe('⚙️ model → claude-fable-5-2[1m] (via fable), effort → high');

    expect(outboundWrite).toHaveBeenCalledTimes(1);
    expect(outboundWrite.mock.calls[0]![0]).toMatchObject({
      id: `flag-${r.body['message_id'] as string}`,
      kind: 'chat',
      channelType: 'slack',
      platformId: 'slack:C0DEMO',
      threadId: null,
      content: JSON.stringify({ text: '⚙️ model → claude-fable-5-2[1m] (via fable), effort → high' }),
    });
  });

  it('a bad flag posts the error notice and writes the cleaned text with no intent', async () => {
    expect((await steer('sess-task', '-e extreme go')).status).toBe(202);
    const { content } = written();
    expect(content['text']).toBe('go');
    expect(content['flagIntent']).toBeUndefined();
    const notice = JSON.parse((outboundWrite.mock.calls[0]![0] as { content: string }).content) as { text: string };
    expect(notice.text).toBe('❌ unknown effort level: extreme (expected low|medium|high|xhigh|max|ultracode)');
  });

  it('a write the session refuses posts no confirmation', async () => {
    mockWrite.mockRejectedValueOnce(new SessionWriteRefusedError('session is closed'));
    expect((await steer('sess-task', '-e high go')).status).toBe(409);
    expect(outboundWrite).not.toHaveBeenCalled();
  });

  it('a repeated steer posts no second confirmation', async () => {
    mockWrite.mockResolvedValueOnce(false);
    expect((await steer('sess-task', '-e high go')).body['already_sent']).toBe(true);
    expect(outboundWrite).not.toHaveBeenCalled();
  });

  it('a notice that cannot be posted leaves the committed steer standing', async () => {
    outboundWrite.mockImplementationOnce(() => {
      throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    });
    expect((await steer('sess-task', '-e high go')).status).toBe(202);
  });

  it('a filtered command, behind a flag, is refused before anything is written or posted', async () => {
    expect(await steer('sess-task', '-e high /remote-control')).toEqual({
      status: 400,
      body: { error: 'command_filtered' },
    });
    expect(mockWrite).not.toHaveBeenCalled();
    expect(outboundWrite).not.toHaveBeenCalled();
  });

  it('a flagged admin command is refused: relayed words have no admin behind them', async () => {
    expect(await steer('sess-task', '-e high /clear')).toEqual({
      status: 403,
      body: { error: 'command_denied', command: '/clear' },
    });
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it('a steer without flags is written as it came and posts nothing', async () => {
    await steer('sess-task', 'use -m opus later');
    expect(written().content['text']).toBe('use -m opus later');
    expect(written().content['flagIntent']).toBeUndefined();
    expect(outboundWrite).not.toHaveBeenCalled();
  });
});
