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
