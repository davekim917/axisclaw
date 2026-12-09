/**
 * The container-side ncl transport, R3: it used to open both session DBs with
 * bun:sqlite by path. It now goes through the registered mailbox's operations,
 * so this exercises the round trip against the in-memory session pair.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';

import { getInboundDb, getOutboundDb } from '../mailbox/sqlite/connection.js';
import { getAgentMailbox } from '../mailbox/index.js';
import { closeSessionDb, initTestSessionDb } from '../modules/mailbox/testing.js';
import { main, pollResponse, writeRequest } from './ncl.js';
import * as mailboxReads from '../modules/mailbox/index.js';
import { checkRequest } from './request-status.js';

beforeEach(() => {
  initTestSessionDb();
});

afterEach(() => {
  closeSessionDb();
});

describe('ncl container transport', () => {
  test('ncl transport round-trips a request and response through mailbox operations', async () => {
    const mailbox = getAgentMailbox();
    const requestId = 'cli-r3-round-trip';

    await writeRequest(mailbox, { id: requestId, command: 'groups-list', args: { json: true } });

    const outRow = getOutboundDb().prepare('SELECT * FROM messages_out WHERE id = ?').get(requestId) as {
      seq: number;
      kind: string;
      content: string;
    };
    expect(outRow.kind).toBe('system');
    // Container writes claim odd sequences; the host claims even ones.
    expect(outRow.seq % 2).toBe(1);
    expect(JSON.parse(outRow.content)).toEqual({
      action: 'cli_request',
      requestId,
      command: 'groups-list',
      args: { json: true },
    });

    // The host answers by writing a pending cli_response into inbound.db.
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, content)
         VALUES (?, ?, 'system', ?, 'pending', 0, ?)`,
      )
      .run(
        'resp-1',
        2,
        '2026-09-03T00:00:00.000Z',
        JSON.stringify({
          action: 'cli_response',
          requestId,
          frame: { id: requestId, ok: true, data: [{ name: 'acme' }], human: 'acme' },
        }),
      );

    const frame = await pollResponse(mailbox, requestId, 5_000);
    expect(frame).toEqual({ id: requestId, ok: true, data: [{ name: 'acme' }], human: 'acme' });

    // The response row is acked so the agent-runner's poll skips it.
    const ack = getOutboundDb().prepare('SELECT status FROM processing_ack WHERE message_id = ?').get('resp-1') as {
      status: string;
    };
    expect(ack.status).toBe('completed');
  });

  test('pollResponse returns null when no response arrives before the deadline', async () => {
    const mailbox = getAgentMailbox();
    expect(await pollResponse(mailbox, 'cli-never-answered', 10)).toBeNull();
  });
});

/** A response row in the shape the host's `cli_request` delivery action writes. */
function insertHostResponse(requestId: string, frame: unknown, seq = 2): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, content)
       VALUES (?, ?, 'system', ?, 'pending', 0, ?)`,
    )
    .run(
      `cli-resp-${requestId}`,
      seq,
      '2026-09-03T00:00:00.000Z',
      JSON.stringify({ type: 'cli_response', requestId, frame }),
    );
}

function noStdin() {
  return Object.assign((async function* () {})(), { isTTY: true as const });
}

describe('ncl when the response deadline passes', () => {
  let priorExitCode: typeof process.exitCode;
  beforeEach(() => {
    priorExitCode = process.exitCode;
    process.exitCode = 0;
  });
  afterEach(() => {
    process.exitCode = priorExitCode ?? 0;
  });

  /** Runs `main` against the in-memory pair without letting it close the pair, so the test can read it afterwards. */
  async function runMain(argv: string[], deadlineMs?: number) {
    const mailbox = getAgentMailbox();
    const stop = spyOn(mailbox, 'stop').mockImplementation(async () => {});
    const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true);
    const stdout = spyOn(process.stdout, 'write').mockImplementation(() => true);
    process.exitCode = 0;
    try {
      await main(argv, noStdin(), deadlineMs);
      return {
        stderr: stderr.mock.calls.map(([chunk]) => String(chunk)).join(''),
        stdout: stdout.mock.calls.map(([chunk]) => String(chunk)).join(''),
        exitCode: process.exitCode,
      };
    } finally {
      stop.mockRestore();
      stderr.mockRestore();
      stdout.mockRestore();
    }
  }

  test('a timeout reports an unknown outcome with the request id, and the check then reads the late result', async () => {
    const timedOut = await runMain(['tasks', 'append-log', '--msg', 'note'], 20);

    const request = getOutboundDb().prepare('SELECT id FROM messages_out').get() as { id: string };
    expect(timedOut.exitCode).toBe(3);
    expect(timedOut.stderr).toContain('whether the command ran is unknown');
    expect(timedOut.stderr).toContain(`ncl check-request ${request.id}`);
    expect(timedOut.stderr).not.toContain('timed out');

    // Before the host reaches it, the check says so and keeps the unknown exit code.
    const early = await runMain(['check-request', request.id]);
    expect(early.exitCode).toBe(3);
    expect(early.stderr).toContain('still queued or running');

    // The host ran it after ncl stopped waiting.
    insertHostResponse(request.id, { id: request.id, ok: true, data: { appended: true }, human: 'appended' });
    const late = await runMain(['check-request', request.id]);
    expect(late).toEqual({ stderr: '', stdout: 'appended\n', exitCode: 0 });
    const ack = getOutboundDb()
      .prepare('SELECT status FROM processing_ack WHERE message_id = ?')
      .get(`cli-resp-${request.id}`) as { status: string };
    expect(ack.status).toBe('completed');
  });

  test('a late response that ran and failed exits 1, like the command itself would have', async () => {
    await writeRequest(getAgentMailbox(), { id: 'cli-late-fail', command: 'tasks-update', args: {} });
    insertHostResponse('cli-late-fail', {
      id: 'cli-late-fail',
      ok: false,
      error: { code: 'invalid-args', message: 'no such task' },
    });

    const result = await runMain(['check-request', 'cli-late-fail']);
    expect(result).toEqual({ stderr: 'error (invalid-args): no such task\n', stdout: '', exitCode: 1 });
  });

  test('--json replays an error frame on stdout and exits 0, as plain ncl --json does', async () => {
    const frame = { id: 'cli-json-fail', ok: false, error: { code: 'invalid-args', message: 'no such task' } };
    await writeRequest(getAgentMailbox(), { id: 'cli-json-fail', command: 'tasks-update', args: {} });
    insertHostResponse('cli-json-fail', frame);

    const result = await runMain(['check-request', 'cli-json-fail', '--json']);
    expect(result).toEqual({ stderr: '', stdout: JSON.stringify(frame, null, 2) + '\n', exitCode: 0 });
  });

  test('an id this session never sent is a usage error, not an unknown outcome', async () => {
    const result = await runMain(['check-request', 'cli-never-sent']);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toBe('ncl: no request cli-never-sent in this session.\n');
  });
});

describe('checkRequest', () => {
  test('finds a response the runner already acked', async () => {
    const mailbox = getAgentMailbox();
    await writeRequest(mailbox, { id: 'cli-acked', command: 'groups-list', args: {} });
    insertHostResponse('cli-acked', { id: 'cli-acked', ok: true, data: [] });
    getInboundDb().prepare("UPDATE messages_in SET status = 'completed' WHERE id = 'cli-resp-cli-acked'").run();

    expect(await checkRequest(mailbox, 'cli-acked')).toEqual({
      state: 'answered',
      frame: { id: 'cli-acked', ok: true, data: [] },
    });
  });

  test('an outbound row that is not an ncl request is not one it can check', async () => {
    const mailbox = getAgentMailbox();
    await mailbox.run(() =>
      mailbox.operations.writeMessageOut({
        id: 'owner-post-1',
        kind: 'system',
        content: JSON.stringify({ action: 'post_as_owner', requestId: 'owner-post-1' }),
      }),
    );

    expect(await checkRequest(mailbox, 'owner-post-1')).toEqual({ state: 'unknown-request' });
  });

  test('a row that merely shares the response id is neither read nor acked', async () => {
    const mailbox = getAgentMailbox();
    await writeRequest(mailbox, { id: 'cli-shadowed', command: 'groups-list', args: {} });
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, content)
         VALUES ('cli-resp-cli-shadowed', 2, 'task', '2026-09-03T00:00:00.000Z', 'pending', 1, '{"prompt":"x"}')`,
      )
      .run();

    expect(await checkRequest(mailbox, 'cli-shadowed')).toEqual({ state: 'pending' });
    expect(getOutboundDb().prepare('SELECT 1 FROM processing_ack').get()).toBeNull();
  });

  test('a non-system row carrying a request envelope is not a request', async () => {
    const mailbox = getAgentMailbox();
    await mailbox.run(() =>
      mailbox.operations.writeMessageOut({
        id: 'cli-in-chat',
        kind: 'chat',
        content: JSON.stringify({ action: 'cli_request', requestId: 'cli-in-chat', command: 'groups-list', args: {} }),
      }),
    );

    expect(await checkRequest(mailbox, 'cli-in-chat')).toEqual({ state: 'unknown-request' });
  });

  test('a success frame whose human view is not text is neither reported as an answer nor acked', async () => {
    const mailbox = getAgentMailbox();
    await writeRequest(mailbox, { id: 'cli-bad-human', command: 'groups-list', args: {} });
    insertHostResponse('cli-bad-human', { id: 'cli-bad-human', ok: true, data: [], human: {} });

    expect(await checkRequest(mailbox, 'cli-bad-human')).toEqual({ state: 'pending' });
    expect(getOutboundDb().prepare('SELECT 1 FROM processing_ack').get()).toBeNull();
  });

  test('a response the host commits while the receipt is being read is still the answer', async () => {
    const mailbox = getAgentMailbox();
    await writeRequest(mailbox, { id: 'cli-racing', command: 'groups-list', args: {} });
    const frame = { id: 'cli-racing', ok: true, data: [] };
    // The host's order: response row first, then the delivery receipt.
    const readReceipt = spyOn(mailboxReads, 'readDeliveredRow').mockImplementation(() => {
      insertHostResponse('cli-racing', frame);
      return { status: 'delivered', platform_message_id: null, error: null };
    });
    try {
      expect(await checkRequest(mailbox, 'cli-racing')).toEqual({ state: 'answered', frame });
    } finally {
      readReceipt.mockRestore();
    }
  });

  test('a failure frame with no error is neither reported as an answer nor acked', async () => {
    const mailbox = getAgentMailbox();
    await writeRequest(mailbox, { id: 'cli-errorless', command: 'groups-list', args: {} });
    insertHostResponse('cli-errorless', { id: 'cli-errorless', ok: false });

    expect(await checkRequest(mailbox, 'cli-errorless')).toEqual({ state: 'pending' });
    expect(getOutboundDb().prepare('SELECT 1 FROM processing_ack').get()).toBeNull();
  });

  test('a row whose request names another id is not that request', async () => {
    const mailbox = getAgentMailbox();
    await mailbox.run(() =>
      mailbox.operations.writeMessageOut({
        id: 'cli-outer',
        kind: 'system',
        content: JSON.stringify({ action: 'cli_request', requestId: 'cli-inner', command: 'groups-list', args: {} }),
      }),
    );

    expect(await checkRequest(mailbox, 'cli-outer')).toEqual({ state: 'unknown-request' });
  });

  test('a response with no usable frame is neither reported as an answer nor acked', async () => {
    const mailbox = getAgentMailbox();
    await writeRequest(mailbox, { id: 'cli-frameless', command: 'groups-list', args: {} });
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, content)
         VALUES ('cli-resp-cli-frameless', 2, 'system', '2026-09-03T00:00:00.000Z', 'pending', 0, ?)`,
      )
      .run(JSON.stringify({ type: 'cli_response', requestId: 'cli-frameless' }));

    expect(await checkRequest(mailbox, 'cli-frameless')).toEqual({ state: 'pending' });
    expect(getOutboundDb().prepare('SELECT 1 FROM processing_ack').get()).toBeNull();
  });

  test('a request the host marked handled with no response on record is reported as such', async () => {
    const mailbox = getAgentMailbox();
    await writeRequest(mailbox, { id: 'cli-handled', command: 'groups-list', args: {} });
    getInboundDb()
      .prepare(
        `INSERT INTO delivered (message_out_id, platform_message_id, status, delivered_at)
         VALUES ('cli-handled', NULL, 'delivered', '2026-09-03T00:00:00.000Z')`,
      )
      .run();

    expect(await checkRequest(mailbox, 'cli-handled')).toEqual({ state: 'unanswered' });
  });

  test('reports a request the host gave up on, with its error', async () => {
    const mailbox = getAgentMailbox();
    await writeRequest(mailbox, { id: 'cli-abandoned', command: 'groups-list', args: {} });
    getInboundDb()
      .prepare(
        `INSERT INTO delivered (message_out_id, platform_message_id, status, error, delivered_at)
         VALUES ('cli-abandoned', NULL, 'failed', 'mailbox write failed', '2026-09-03T00:00:00.000Z')`,
      )
      .run();

    expect(await checkRequest(mailbox, 'cli-abandoned')).toEqual({ state: 'abandoned', error: 'mailbox write failed' });
  });
});
