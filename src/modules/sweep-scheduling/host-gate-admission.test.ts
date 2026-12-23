/**
 * The scheduling sweep and unrecorded gate results, end to end on real session
 * DBs. S5: a host-gated wake whose result cannot be recorded is not admitted;
 * the next tick runs the script again, and only a recorded execution is handed
 * to the container. S19: a spent task session is not closed while a container
 * gate row is still unrecorded, or a message it sent has no verdict yet, because
 * delivery never visits it again.
 */
import fs from 'fs';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { TEST_DATA_DIR } = vi.hoisted(() => ({ TEST_DATA_DIR: uniqueTmpRoot('host-gate-admission') }));

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual<typeof import('../../config.js')>('../../config.js');
  return { ...actual, DATA_DIR: TEST_DATA_DIR };
});

import { closeDb, createAgentGroup, createMessagingGroup, getDb, initMigratedTestDb } from '../../db/index.js';
import { deliverSessionMessages, setDeliveryAdapter } from '../../delivery.js';
import { createSession, getSession } from '../../db/sessions.js';
import { SWEEP_DUTY_INVENTORY, _listSweepRegistrationsForTesting, _sweepOnceForTesting } from '../../host-sweep.js';
import { inboundDbPath, outboundDbPath } from '../../mailbox/sqlite/paths.js';
import { admitDueTaskContexts, initSessionFolder, withExistingMailboxSession } from '../../session-manager.js';
import { allowSubprocess } from '../../test-hermeticity.js';
import { insertTaskRow } from '../scheduling/db.js';
import { _prepareDueWakeForTesting } from './index.js';
import '../sweep-session-core/index.js';

const AG = 'ag-gate';
const SESS = 'sess-gate';

beforeEach(async () => {
  allowSubprocess(['bash']);
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  await initMigratedTestDb();
  await createAgentGroup({
    id: AG,
    name: 'Gate',
    folder: 'gate',
    agent_provider: null,
    created_at: new Date().toISOString(),
  });
  await createSession({
    id: SESS,
    agent_group_id: AG,
    messaging_group_id: null,
    thread_id: 'system:tasks:watch',
    agent_provider: null,
    status: 'active',
    container_status: 'stopped',
    last_active: null,
    created_at: new Date().toISOString(),
  });
  initSessionFolder(AG, SESS);
});

afterEach(async () => {
  vi.useRealTimers();
  await closeDb();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

describe('S5 withholds a host-gated occurrence it could not record', () => {
  it('is not admitted, is re-run next tick, and is admitted only once its result is on record', async () => {
    const inbound = new Database(inboundDbPath(AG, SESS));
    insertTaskRow(inbound, {
      id: 'occ-wake',
      seriesId: 'watch',
      processAfter: '2020-01-01T00:00:00.000Z',
      recurrence: null,
      content: JSON.stringify({
        prompt: 'handle it',
        script: `echo run >> ${TEST_DATA_DIR}/runs\necho '{"wakeAgent":true,"data":{"n":1}}'`,
        scriptHost: true,
      }),
    });
    const tick = () => withExistingMailboxSession(AG, SESS, (mailbox) => _prepareDueWakeForTesting(mailbox, AG, SESS));
    const row = () =>
      inbound.prepare('SELECT status, trigger, content FROM messages_in WHERE id = ?').get('occ-wake') as {
        status: string;
        trigger: number;
        content: string;
      };
    const runs = () => fs.readFileSync(`${TEST_DATA_DIR}/runs`, 'utf8').trim().split('\n').length;

    await getDb().run('ALTER TABLE task_run_outcomes RENAME TO task_run_outcomes_unreachable');
    expect((await tick())?.admittedTasks).toBe(0);
    expect(row()).toMatchObject({ status: 'pending', trigger: 0 });
    expect(JSON.parse(row().content).scriptOutput).toBeUndefined();

    expect((await tick())?.admittedTasks).toBe(0);
    expect(runs()).toBe(2);

    await getDb().run('ALTER TABLE task_run_outcomes_unreachable RENAME TO task_run_outcomes');
    expect((await tick())?.admittedTasks).toBe(1);
    expect(runs()).toBe(3);
    expect(row()).toMatchObject({ status: 'pending', trigger: 1 });
    expect(JSON.parse(row().content).scriptOutput).toEqual({ n: 1 });
    expect(
      await getDb().all("SELECT observation, outcome FROM task_run_outcomes WHERE outbound_id = 'gate:occ-wake'"),
    ).toEqual([{ observation: 'wake', outcome: 'ok' }]);
    inbound.close();
  });

  it('withholds only the unrecorded row; the rest of the session is admitted', async () => {
    const inbound = new Database(inboundDbPath(AG, SESS));
    for (const id of ['occ-unrecorded', 'occ-recorded']) {
      insertTaskRow(inbound, {
        id,
        seriesId: id,
        processAfter: '2020-01-01T00:00:00.000Z',
        recurrence: null,
        content: JSON.stringify({ prompt: 'host-gated', script: 'true', scriptHost: true }),
      });
    }
    const trigger = (id: string) =>
      (inbound.prepare('SELECT trigger FROM messages_in WHERE id = ?').get(id) as { trigger: number }).trigger;
    const admit = (withheld: ReadonlySet<string>) =>
      withExistingMailboxSession(AG, SESS, (mailbox) => admitDueTaskContexts(mailbox, AG, SESS, withheld));

    expect(await admit(new Set(['occ-unrecorded']))).toBe(1);
    expect(trigger('occ-unrecorded')).toBe(0);
    expect(trigger('occ-recorded')).toBe(1);

    expect(await admit(new Set())).toBe(1);
    expect(trigger('occ-unrecorded')).toBe(1);
    inbound.close();
  });

  it('runs a due host-gated task while refusal notice writes keep failing', async () => {
    const inbound = new Database(inboundDbPath(AG, SESS));
    try {
      inbound.exec(`
        CREATE TRIGGER fail_notice BEFORE INSERT ON messages_in
        WHEN NEW.id = 'delivery-failed-desk-test'
        BEGIN SELECT RAISE(ABORT, 'notice write failed'); END
      `);
      await withExistingMailboxSession(AG, SESS, (mailbox) =>
        mailbox.markDeliveryFailed('desk-test', 'The HTML artifact was refused.', 0),
      );
      insertTaskRow(inbound, {
        id: 'occ-independent',
        seriesId: 'watch',
        processAfter: new Date().toISOString(),
        recurrence: null,
        content: JSON.stringify({
          prompt: 'Check the scheduled intake.',
          script: `echo '{"wakeAgent":true,"data":{"checked":true}}'`,
          scriptHost: true,
        }),
      });
      const notice = inbound.prepare("SELECT refusal_notice_seq FROM delivered WHERE message_out_id = 'desk-test'");
      const noticeCount = inbound.prepare(
        "SELECT count(*) AS count FROM messages_in WHERE id = 'delivery-failed-desk-test'",
      );

      await _sweepOnceForTesting();
      const task = inbound.prepare("SELECT trigger, content FROM messages_in WHERE id = 'occ-independent'").get() as {
        trigger: number;
        content: string;
      };
      expect(task.trigger).toBe(1);
      expect(JSON.parse(task.content).scriptOutput).toEqual({ checked: true });
      expect(notice.get()).toEqual({ refusal_notice_seq: 0 });
      expect(noticeCount.get()).toEqual({ count: 0 });

      inbound
        .prepare(
          "UPDATE messages_in SET status = 'completed' WHERE id IN ('occ-independent', 'recall-occ-independent')",
        )
        .run();
      insertTaskRow(inbound, {
        id: 'occ-future',
        seriesId: 'watch',
        processAfter: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        recurrence: null,
        content: JSON.stringify({ prompt: 'Check later.' }),
      });
      await _sweepOnceForTesting();
      expect(notice.get()).toEqual({ refusal_notice_seq: 0 });
      expect(noticeCount.get()).toEqual({ count: 0 });

      inbound.exec('DROP TRIGGER fail_notice');
      await _sweepOnceForTesting();
      expect(notice.get()).toEqual({ refusal_notice_seq: null });
      expect(noticeCount.get()).toEqual({ count: 1 });
    } finally {
      inbound.close();
    }
  });
});

/** The state S19 leaves the one session in. */
async function collectSpentSession(): Promise<string> {
  const s19 = _listSweepRegistrationsForTesting().duties.find((d) => d.name === SWEEP_DUTY_INVENTORY.S19)!;
  const session = (await getSession(SESS))!;
  await withExistingMailboxSession(AG, SESS, (mailbox) =>
    s19.run({ session, agentGroupId: AG, mailbox, alive: false, plan: {} } as never),
  );
  return (await getSession(SESS))!.status;
}

describe('S19 keeps a finished one-shot task open while a message it sent has no verdict', () => {
  function finishedTaskThatWrote(messageId: string, writtenAt: string): void {
    const inbound = new Database(inboundDbPath(AG, SESS));
    insertTaskRow(inbound, {
      id: 'occ-once',
      seriesId: 'watch',
      processAfter: '2020-01-01T00:00:00.000Z',
      recurrence: null,
      content: JSON.stringify({ prompt: 'report once' }),
    });
    inbound.prepare("UPDATE messages_in SET status = 'completed' WHERE id = 'occ-once'").run();
    inbound.close();
    const outbound = new Database(outboundDbPath(AG, SESS));
    outbound
      .prepare(
        `INSERT INTO messages_out (id, seq, timestamp, kind, platform_id, channel_type, content)
         VALUES (?, 1, ?, 'chat', 'telegram:123', 'telegram', '{"text":"the beds are dry"}')`,
      )
      .run(messageId, writtenAt);
    outbound.close();
  }

  it('through every try and until the agent has read that it failed', async () => {
    await createMessagingGroup({
      id: 'mg-beds',
      channel_type: 'telegram',
      platform_id: 'telegram:123',
      name: 'Beds',
      is_group: 1,
      unknown_sender_policy: 'public',
      created_at: new Date().toISOString(),
    });
    await getDb().run(
      `INSERT INTO agent_destinations (agent_group_id, local_name, target_type, target_id, created_at)
       VALUES (?, 'beds', 'channel', 'mg-beds', ?)`,
      AG,
      new Date().toISOString(),
    );
    const deliver = vi.fn().mockRejectedValue(new Error('channel archived'));
    setDeliveryAdapter({ deliver });
    finishedTaskThatWrote('report', new Date().toISOString());

    expect(await collectSpentSession()).toBe('active');
    for (let tries = 1; tries <= 3; tries++) {
      await deliverSessionMessages((await getSession(SESS))!);
      expect(deliver).toHaveBeenCalledTimes(tries);
      expect(await collectSpentSession()).toBe('active');
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 20_000 });
    }

    const inbound = new Database(inboundDbPath(AG, SESS));
    const readByAgent = inbound.prepare(
      "UPDATE messages_in SET status = 'completed' WHERE id IN ('delivery-failed-report', 'recall-delivery-failed-report')",
    );
    expect(readByAgent.run().changes).toBe(2);
    inbound.close();
    expect(await collectSpentSession()).toBe('closed');
  });

  it('but not for longer than a day', async () => {
    finishedTaskThatWrote('never-settled', new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString());
    expect(await collectSpentSession()).toBe('closed');
  });

  it.each([
    [1, 'active'],
    [25, 'closed'],
  ])('%i hours after a failure whose notice could not be written, it is %s', async (hours, status) => {
    const failedAt = new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
    finishedTaskThatWrote('report', failedAt);
    const inbound = new Database(inboundDbPath(AG, SESS));
    inbound
      .prepare(
        `INSERT INTO delivered (message_out_id, status, error, delivered_at, refusal_notice_seq)
         VALUES ('report', 'failed', 'channel archived', ?, 1)`,
      )
      .run(failedAt);
    inbound.close();

    expect(await collectSpentSession()).toBe(status);
  });
});

describe('S19 keeps a spent task session open while a gate row is unrecorded', () => {
  it('closes it only once delivery has recorded the row', async () => {
    const inbound = new Database(inboundDbPath(AG, SESS));
    const outbound = new Database(outboundDbPath(AG, SESS));
    // A one-shot occurrence the container ran and acked: nothing live is left.
    insertTaskRow(inbound, {
      id: 'occ-once',
      seriesId: 'watch',
      processAfter: '2020-01-01T00:00:00.000Z',
      recurrence: null,
      content: JSON.stringify({ prompt: 'check once', script: 'true' }),
    });
    inbound.prepare("UPDATE messages_in SET status = 'completed' WHERE id = 'occ-once'").run();
    outbound
      .prepare(`INSERT INTO messages_out (id, seq, timestamp, kind, content) VALUES ('gate-once', 1, ?, 'task_log', ?)`)
      .run(new Date().toISOString(), JSON.stringify({ gate: { occurrenceId: 'occ-once', wakeAgent: false } }));

    expect(await collectSpentSession()).toBe('active');

    inbound
      .prepare("INSERT INTO delivered (message_out_id, status, delivered_at) VALUES ('gate-once', 'delivered', ?)")
      .run(new Date().toISOString());
    expect(await collectSpentSession()).toBe('closed');
    inbound.close();
    outbound.close();
  });
});
