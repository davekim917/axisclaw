/**
 * An idle chat container gives its slot to a queued wake. The admission queue, the wake and exit paths, the sweep, the
 * mailboxes and the central DB are real; only the container runtime and the control APIs a spawn calls are faked.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const root = uniqueTmpRoot('slot-handover');
  const realHome = process.env.HOME;
  // A spawn leases the Codex container logins it finds under the home directory.
  process.env.HOME = `${root}/home`;
  return {
    root,
    realHome,
    dataDir: `${root}/data`,
    groupsDir: `${root}/groups`,
    runtimeBin: 'nanoclaw-absent-container-runtime',
    children: new Map<string, { emit: (event: string, ...args: unknown[]) => boolean }>(),
    onStop: null as ((containerName: string) => Promise<void>) | null,
    stopReturnsEarly: false,
    /** `docker stop` and `docker kill` fail, and these containers live on. */
    unstoppable: new Set<string>(),
    spawnFails: false,
    afterWalk: null as (() => unknown) | null,
    gateUntilMs: null as number | null | Error,
    provider: null as string | null,
  };
});

vi.mock('../../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../config.js')>()),
  DATA_DIR: h.dataDir,
  GROUPS_DIR: h.groupsDir,
  CONTAINER_MEMORY_BUDGET: '4g',
  CONTAINER_MEMORY_RESERVATION: '2g',
  SELF_HEAL_ENABLED: true,
}));

vi.mock('../../log.js', () => ({
  setLogScrubber: vi.fn(),
  isSurvivableIoError: vi.fn(() => false),
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

vi.mock('../../container-runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../container-runtime.js')>()),
  CONTAINER_RUNTIME_BIN: h.runtimeBin,
  runtimeShowsRunning: async (name: string) => h.unstoppable.has(name),
  killContainerHard: async () => undefined,
  stopContainer: async (name: string) => {
    await h.onStop?.(name);
    if (h.unstoppable.has(name)) throw new Error('docker stop failed');
    if (!h.stopReturnsEarly) h.children.get(name)!.emit('close', 143);
  },
}));

vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  const { EventEmitter } = await import('node:events');
  return {
    ...real,
    spawn: ((...args: Parameters<typeof real.spawn>) => {
      if (args[0] !== h.runtimeBin) return real.spawn(...args);
      const argv = args[1] as readonly string[];
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        exitCode: null,
        kill: () => child.emit('close', null),
      });
      h.children.set(argv[argv.indexOf('--name') + 1], child);
      return child;
    }) as unknown as typeof real.spawn,
  };
});

vi.mock('../../container-runner.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../container-runner.js')>();
  return { ...real, containerSpawnProvider: (id: string) => h.provider ?? real.containerSpawnProvider(id) };
});
vi.mock('../../agent-runner-image-check.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agent-runner-image-check.js')>()),
  checkAgentRunnerDepsDrift: async (imageRef: string) => {
    if (h.spawnFails) throw new Error('this session cannot start');
    return {
      ok: true,
      imageRef,
      expected: 'test',
      actual: 'test',
      lookup: { kind: 'found' as const, value: 'test' },
      retried: false,
      message: 'in sync',
    };
  },
}));
vi.mock('../../onecli-apply.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../onecli-apply.js')>()),
  applyOnecliContainerConfig: async () => ({ applied: true, attempts: 1, durationsMs: [0], diagnosis: null }),
}));
vi.mock('../../onecli-secrets.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../onecli-secrets.js')>()),
  ensureOnecliAgent: async () => undefined,
  applyOnecliSecrets: async () => undefined,
}));
vi.mock('../../storage-maintenance-worker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../storage-maintenance-worker.js')>()),
  assertStorageAdmissionInBackground: async () => ({ allowed: true }),
}));
vi.mock('../bash-gate/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../bash-gate/index.js')>()),
  openGateDeadlineMs: async () => {
    if (h.gateUntilMs instanceof Error) throw h.gateUntilMs;
    return h.gateUntilMs;
  },
}));

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import BetterSqlite3 from 'better-sqlite3';

import {
  containerStartedAtMs,
  containerIdentityFor,
  getActiveContainerSessionIds,
  isContainerRunning,
  isContainerSpawning,
  isWakeQueued,
  killContainer,
  wakeContainer,
} from '../../container-runner.js';
import { closeDb, getDb, initDb } from '../../db/connection.js';
import { getSessionClaim } from '../../db/coordination.js';
import { runMigrations } from '../../db/index.js';
import { getSession } from '../../db/sessions.js';
import { stopHostInstanceLease } from '../../host-instance.js';
import { _resetQuietSessionCacheForTesting, _sweepOnceForTesting, registerSweepDuty } from '../../host-sweep.js';
import { getAgentMailbox } from '../../mailbox/index.js';
import { heartbeatPath, writeSessionMessage } from '../../session-manager.js';
import { allowSubprocess } from '../../test-hermeticity.js';
import type { Session } from '../../types.js';
import { applyScheduleWake } from '../scheduled-wake/index.js';
import '../sweep-container-health/index.js';
import '../sweep-continuation/index.js';
import '../sweep-orphan-containers/index.js';
import '../sweep-scheduling/index.js';
import '../sweep-session-core/index.js';
import './index.js';

// Every case runs several whole spawn preludes.
vi.setConfig({ testTimeout: 90_000 });

registerSweepDuty({
  name: 'test-after-walk',
  phase: 'tick:post-session',
  order: 1,
  run: () => void h.afterWalk?.(),
});

const GROUP = 'ag-slots';
const MINUTE = 60_000;
const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();

function sessionFile(id: string, name: 'inbound.db' | 'outbound.db'): string {
  return path.join(h.dataDir, 'v2-sessions', GROUP, id, name);
}

function sql(id: string, name: 'inbound.db' | 'outbound.db', statement: string, ...args: unknown[]): unknown[] {
  const db = new BetterSqlite3(sessionFile(id, name));
  try {
    const prepared = db.prepare(statement);
    if (prepared.reader) return prepared.all(...args);
    prepared.run(...args);
    return [];
  } finally {
    db.close();
  }
}

async function until(done: () => boolean, failure: string): Promise<void> {
  await vi.waitFor(() => expect(done(), failure).toBe(true), { timeout: 20_000, interval: 5 });
}

async function seed(id: string): Promise<void> {
  fs.mkdirSync(path.dirname(sessionFile(id, 'inbound.db')), { recursive: true });
  getAgentMailbox().prepare({ agentGroupId: GROUP, sessionId: id });
  // From an earlier container: it says that one ran, and nothing about a slot given from here on.
  fs.writeFileSync(heartbeatPath(GROUP, id), '');
  await getDb().run(
    `INSERT INTO sessions (id, agent_group_id, messaging_group_id, thread_id, agent_provider, status,
                           container_status, last_active, created_at)
     VALUES (?, ?, NULL, ?, NULL, 'active', 'stopped', NULL, ?)`,
    id,
    GROUP,
    `slack:C1:${id}`,
    ago(60 * MINUTE),
  );
}

async function running(id: string): Promise<void> {
  await until(() => isContainerRunning(id) && !isContainerSpawning(id), `${id} never started`);
}

/** The runner's side of a finished turn: everything acknowledged, one delivered reply, idle since then. */
function finishTurn(id: string, idleForMs: number): void {
  const reply = `reply-${crypto.randomUUID()}`;
  for (const row of sql(id, 'inbound.db', "SELECT id FROM messages_in WHERE status = 'pending' AND trigger = 1")) {
    const messageId = (row as { id: string }).id;
    sql(
      id,
      'outbound.db',
      "INSERT OR REPLACE INTO processing_ack VALUES (?, 'completed', ?)",
      messageId,
      ago(idleForMs),
    );
  }
  sql(
    id,
    'outbound.db',
    "INSERT INTO messages_out (id, seq, timestamp, kind, content) VALUES (?, (SELECT COALESCE(MAX(seq), 1) + 2 FROM messages_out), ?, 'chat', '{}')",
    reply,
    ago(idleForMs),
  );
  sql(id, 'inbound.db', 'INSERT INTO delivered (message_out_id, delivered_at) VALUES (?, ?)', reply, ago(idleForMs));
  // A message this turn answered is not newer than its reply.
  sql(id, 'inbound.db', 'UPDATE messages_in SET timestamp = ? WHERE timestamp > ?', ago(idleForMs), ago(idleForMs));
  setExecuting(id, 0);
  fs.writeFileSync(heartbeatPath(GROUP, id), '');
}

function setExecuting(id: string, executing: 0 | 1): void {
  sql(
    id,
    'outbound.db',
    `INSERT INTO container_state (id, provider_executing, updated_at) VALUES (1, ?, ?)
     ON CONFLICT(id) DO UPDATE SET provider_executing = excluded.provider_executing`,
    executing,
    ago(0),
  );
}

async function startIdle(id: string, idleForMs: number): Promise<void> {
  await seed(id);
  expect(await wakeContainer((await getSession(id))!)).toBe(true);
  await running(id);
  finishTurn(id, idleForMs);
}

async function personWrites(id: string, messageId: string): Promise<void> {
  await writeSessionMessage(GROUP, id, {
    id: messageId,
    kind: 'chat-sdk',
    timestamp: ago(0),
    content: JSON.stringify({ text: 'Are the bean seeds in?', author: { isBot: false } }),
  });
}

/** A person's message for a session without a container, routed as the router does it: stored, then woken. */
async function personWaits(id: string): Promise<void> {
  await seed(id);
  await personWrites(id, `m-${id}`);
  expect(await wakeContainer((await getSession(id))!, 'interactive'), 'there was no queue').toBe(false);
}

/** What `ncl groups restart --message` does to a running session. */
async function restartWithInstruction(session: Session): Promise<void> {
  await writeSessionMessage(GROUP, session.id, {
    id: 'm-restart',
    kind: 'chat',
    timestamp: ago(0),
    content: JSON.stringify({ text: 'Go on with the seed order.' }),
    onWake: 1,
  });
  killContainer(session.id, 'restart', () => void wakeContainer(session), 'respawn_after_stop');
}

const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 50));

beforeEach(async () => {
  h.children.clear();
  h.onStop = null;
  h.afterWalk = null;
  h.stopReturnsEarly = false;
  h.spawnFails = false;
  h.gateUntilMs = null;
  h.provider = null;
  fs.mkdirSync(path.join(h.groupsDir, 'slots'), { recursive: true });
  fs.mkdirSync(h.dataDir, { recursive: true });
  const dbPath = path.join(h.dataDir, `central-${crypto.randomUUID()}.db`);
  const central = new BetterSqlite3(dbPath);
  runMigrations(central);
  central.close();
  await initDb(dbPath, { role: 'test' });
  await getDb().run("INSERT INTO workgroups (id, display_name, created_at) VALUES ('wg-slots', 'slots', ?)", ago(0));
  await getDb().run(
    "INSERT INTO agent_groups (id, name, folder, agent_provider, workgroup_id, created_at) VALUES (?, 'slots', 'slots', NULL, 'wg-slots', ?)",
    GROUP,
    ago(0),
  );
  vi.stubEnv('NANOCLAW_STORAGE_MANAGER_ENABLED', '0');
  allowSubprocess([h.runtimeBin]);
});

afterEach(async () => {
  h.onStop = null;
  h.stopReturnsEarly = false;
  h.unstoppable.clear();
  // Closing the rows first: a freed slot must not start the next queued session during cleanup.
  await getDb().run("UPDATE sessions SET status = 'closed'");
  for (const id of getActiveContainerSessionIds()) killContainer(id, 'test-cleanup');
  await until(() => getActiveContainerSessionIds().length === 0, 'containers were left over');
  await settled();
  _resetQuietSessionCacheForTesting();
  await stopHostInstanceLease();
  vi.unstubAllEnvs();
  await closeDb();
  fs.rmSync(h.root, { recursive: true, force: true });
});

afterAll(() => {
  if (h.realHome === undefined) delete process.env.HOME;
  else process.env.HOME = h.realHome;
});

describe('an idle chat container gives its slot to a queued wake', () => {
  it('starts a waiting person within one sweep, in the slot of the longest idle container', async () => {
    await startIdle('sess-idle-short', 1 * MINUTE);
    await startIdle('sess-idle-long', 3 * MINUTE);
    await personWaits('sess-person');

    await _sweepOnceForTesting();

    await running('sess-person');
    expect(getActiveContainerSessionIds().sort()).toEqual(['sess-idle-short', 'sess-person']);
  });

  it('serves the person before a scheduled run that queued first', async () => {
    await startIdle('sess-idle', 1 * MINUTE);
    await startIdle('sess-busy', 1 * MINUTE);
    setExecuting('sess-busy', 1);
    await seed('sess-scheduled');
    expect(await wakeContainer((await getSession('sess-scheduled'))!, 'scheduled')).toBe(false);
    await personWaits('sess-person');

    await _sweepOnceForTesting();

    await running('sess-person');
    expect(getActiveContainerSessionIds().sort()).toEqual(['sess-busy', 'sess-person']);
    expect(['sess-person', 'sess-scheduled'].filter(isWakeQueued)).toEqual(['sess-scheduled']);

    finishTurn('sess-person', 1 * MINUTE);
    await _sweepOnceForTesting();
    await running('sess-scheduled');
    expect(isWakeQueued('sess-scheduled')).toBe(false);
  });

  it('gives the slot of a container away although a message was filed in its session just now', async () => {
    await startIdle('sess-idle', 5 * MINUTE);
    await startIdle('sess-busy', 1 * MINUTE);
    setExecuting('sess-busy', 1);
    await writeSessionMessage(GROUP, 'sess-idle', {
      id: 'm-filed',
      kind: 'chat-sdk',
      timestamp: ago(0),
      content: JSON.stringify({ text: 'Rain today.', author: { isBot: false } }),
      trigger: 0,
    });
    await personWaits('sess-person');

    await _sweepOnceForTesting();

    await running('sess-person');
    expect(isContainerRunning('sess-idle')).toBe(false);
  });

  it('ends nothing while no wake is queued', async () => {
    await startIdle('sess-a', 5 * MINUTE);
    await startIdle('sess-b', 5 * MINUTE);

    await _sweepOnceForTesting();
    await settled();

    expect(getActiveContainerSessionIds().sort()).toEqual(['sess-a', 'sess-b']);
  });

  it('keeps a container with anything running or waiting, and gives its slot away once that is over', async () => {
    const id = 'sess-idle';
    const saveState = (key: string, value: unknown): void =>
      void sql(id, 'outbound.db', 'INSERT INTO session_state VALUES (?, ?, ?)', key, JSON.stringify(value), ago(0));
    const dropState = (): void => void sql(id, 'outbound.db', 'DELETE FROM session_state');
    const dropPending = (): void => void sql(id, 'inbound.db', "DELETE FROM messages_in WHERE status = 'pending'");
    const states: { state: string; enter: () => unknown; leave: () => unknown }[] = [
      {
        state: 'a turn, sub-agent or background command is running',
        enter: () => setExecuting(id, 1),
        leave: () => setExecuting(id, 0),
      },
      {
        state: 'a message is claimed',
        enter: () => sql(id, 'outbound.db', "INSERT INTO processing_ack VALUES ('m-1', 'processing', ?)", ago(0)),
        leave: () => sql(id, 'outbound.db', 'DELETE FROM processing_ack'),
      },
      {
        state: 'a message is due',
        enter: () => personWrites(id, 'm-due'),
        leave: dropPending,
      },
      {
        state: 'a continuation is saved',
        enter: () =>
          saveState('work_continuation', {
            id: 'saved',
            phase: 'queued',
            task: 'finish the seed order',
            chain: 1,
            resume_attempts: 0,
          }),
        leave: dropState,
      },
      {
        state: 'a saved continuation cannot be read',
        enter: () =>
          sql(id, 'outbound.db', "INSERT INTO session_state VALUES ('work_continuation', 'cut o', ?)", ago(0)),
        leave: dropState,
      },
      { state: 'a wait is due within the quiet floor', enter: () => armWait(id, 5 * MINUTE), leave: dropPending },
      {
        state: 'a wait came due since its session was swept',
        enter: async () => {
          await armWait(id, 60 * MINUTE);
          h.afterWalk = () => waitsComeDue(id);
        },
        leave: () => {
          h.afterWalk = null;
          dropPending();
        },
      },
      {
        state: 'its reply is not delivered yet',
        enter: () => sql(id, 'inbound.db', "UPDATE delivered SET message_out_id = 'x-' || message_out_id"),
        leave: () => sql(id, 'inbound.db', 'UPDATE delivered SET message_out_id = substr(message_out_id, 3)'),
      },
      {
        state: 'a request its runner wrote has not reached the host yet',
        enter: () =>
          sql(
            id,
            'outbound.db',
            "INSERT INTO messages_out (id, seq, timestamp, kind, content) VALUES ('wait-sys-1', 9001, ?, 'system', '{}')",
            ago(6 * MINUTE),
          ),
        leave: () => sql(id, 'outbound.db', "DELETE FROM messages_out WHERE id = 'wait-sys-1'"),
      },
      {
        state: 'it left files that are only on disk',
        enter: () =>
          saveState('worktree_in_flight', {
            at: ago(0),
            checkouts: [
              {
                name: 'app@feat-x',
                branch: 'feat/x',
                upstream: null,
                upstream_head: null,
                files: ['src/a.ts'],
                file_count: 1,
                unpushed: 0,
              },
            ],
          }),
        leave: dropState,
      },
      {
        state: 'its record of files on disk cannot be read',
        enter: () =>
          sql(id, 'outbound.db', "INSERT INTO session_state VALUES ('worktree_in_flight', 'cut o', ?)", ago(0)),
        leave: dropState,
      },
      {
        state: 'one checkout in its record cannot be read',
        enter: () => saveState('worktree_in_flight', { at: ago(0), checkouts: [{ name: 7 }] }),
        leave: dropState,
      },
      {
        state: 'its task list cannot be read',
        enter: () => sql(id, 'outbound.db', "INSERT INTO session_state VALUES ('task_list', 'cut o', ?)", ago(0)),
        leave: dropState,
      },
      {
        state: 'one item of its task list cannot be read',
        enter: () =>
          saveState('task_list', {
            version: 1,
            touchedAt: ago(0),
            items: [
              { text: 'Water the bed.', status: 'done' },
              { text: 'Order\x00 the seeds.', status: 'pending' },
            ],
          }),
        leave: dropState,
      },
      {
        state: 'the time of its task list cannot be read',
        enter: () =>
          saveState('task_list', {
            version: 1,
            touchedAt: 'this morning',
            items: [{ text: 'Order the seeds.', status: 'pending' }],
          }),
        leave: dropState,
      },
      {
        state: 'its task list is in a form this host does not know',
        enter: () => saveState('task_list', { version: 2, touchedAt: ago(0), items: [] }),
        leave: dropState,
      },
      {
        state: 'a person has not answered its approval card',
        enter: () => (h.gateUntilMs = Date.now() + MINUTE),
        leave: () => (h.gateUntilMs = null),
      },
      {
        state: 'its approval cards cannot be looked up',
        enter: () => (h.gateUntilMs = new Error('central database is busy')),
        leave: () => (h.gateUntilMs = null),
      },
      {
        state: 'its provider does not report background work',
        enter: () => (h.provider = 'codex'),
        leave: () => (h.provider = null),
      },
    ];
    await startIdle(id, 5 * MINUTE);
    await startIdle('sess-busy', 1 * MINUTE);
    setExecuting('sess-busy', 1);
    await personWaits('sess-person');
    const settledRecords = (): void => {
      saveState('worktree_in_flight', { at: ago(0), checkouts: [] });
      saveState('task_list', { version: 1, finished: true, touchedAt: ago(0), items: [] });
    };

    for (const { state, enter, leave } of states) {
      await enter();
      await _sweepOnceForTesting();
      await settled();
      expect(getActiveContainerSessionIds().sort(), state).toEqual(['sess-busy', id]);
      await leave();
      finishTurn(id, 5 * MINUTE);
    }

    settledRecords();
    await _sweepOnceForTesting();
    await running('sess-person');
    expect(isContainerRunning(id)).toBe(false);
  });
});

async function armWait(id: string, inMs: number): Promise<void> {
  await applyScheduleWake(
    {
      wake_id: crypto.randomUUID(),
      process_after: new Date(Date.now() + inMs).toISOString(),
      prompt: 'Check the bed.',
    },
    (await getSession(id))!,
  );
}

function waitsComeDue(id: string): void {
  sql(id, 'inbound.db', 'UPDATE messages_in SET process_after = ? WHERE process_after IS NOT NULL', ago(1));
}

const dueRows = (id: string): string[] =>
  (
    sql(id, 'inbound.db', "SELECT id FROM messages_in WHERE status = 'pending' AND trigger = 1 ORDER BY seq") as {
      id: string;
    }[]
  ).map((row) => row.id);

/** What the runner's poll would take now: nothing while its inbox is closed. */
const runnable = (id: string): string[] =>
  (
    sql(
      id,
      'inbound.db',
      `SELECT id FROM messages_in
        WHERE status = 'pending' AND trigger = 1 AND NOT EXISTS (SELECT 1 FROM inbox_closed)
          AND (process_after IS NULL OR datetime(process_after) <= datetime('now'))
        ORDER BY seq`,
    ) as { id: string }[]
  ).map((row) => row.id);

describe('one stop per waiting session', () => {
  it('ends no container that would not start a queued wake by itself', async () => {
    await startIdle('sess-a', 3 * MINUTE);
    await startIdle('sess-b', 2 * MINUTE);
    const config = path.join(h.groupsDir, 'slots', 'container.json');
    fs.writeFileSync(config, JSON.stringify({ resources: { memory: { requestMb: 4096, limitMb: 4096 } } }));
    await personWaits('sess-large');

    await _sweepOnceForTesting();
    await settled();

    expect(getActiveContainerSessionIds().sort()).toEqual(['sess-a', 'sess-b']);
  });

  it('counts a stop until the container is gone, and lets it begin nothing meanwhile', async () => {
    await startIdle('sess-first', 3 * MINUTE);
    await startIdle('sess-second', 2 * MINUTE);
    await personWaits('sess-person');
    const firstContainer = containerIdentityFor('sess-first')!.containerName;
    h.stopReturnsEarly = true;
    const stopped: string[] = [];
    h.onStop = async (name) => void stopped.push(name);

    await _sweepOnceForTesting();
    await settled();
    await personWrites('sess-first', 'm-late');
    setExecuting('sess-first', 1);
    await _sweepOnceForTesting();
    await settled();

    expect(new Set(stopped), 'a second container was stopped').toEqual(new Set([firstContainer]));
    expect(stopped.length, 'the stop was not repeated').toBeGreaterThan(1);
    expect(runnable('sess-first')).toEqual([]);
    expect(dueRows('sess-first')).toEqual(['m-late']);

    h.children.get(firstContainer)!.emit('close', 143);
    await running('sess-person');
    expect(getActiveContainerSessionIds().sort()).toEqual(['sess-person', 'sess-second']);
  });
});

describe('a wake that cannot start', () => {
  const failures = ['it is refused', 'its container dies before the runner polls'];
  it.each(failures)('gets one idle container, and no second one until it has run: %s', async (failure) => {
    await startIdle('sess-a', 5 * MINUTE);
    await startIdle('sess-b', 4 * MINUTE);
    await personWaits('sess-person');
    h.spawnFails = failure === 'it is refused';
    await _sweepOnceForTesting();
    await until(() => !isContainerRunning('sess-a'), 'no slot was freed');
    if (!h.spawnFails) {
      await running('sess-person');
      h.children.get(containerIdentityFor('sess-person')!.containerName)!.emit('close', 125);
    }
    await settled();
    h.spawnFails = false;
    // Another session takes the slot that was given back.
    await startIdle('sess-c', 3 * MINUTE);
    const retry = async (): Promise<boolean> => wakeContainer((await getSession('sess-person'))!, 'interactive');
    expect(await retry()).toBe(false);

    await _sweepOnceForTesting();
    await settled();
    expect(getActiveContainerSessionIds().sort()).toEqual(['sess-b', 'sess-c']);

    // Somebody waiting behind it still gets a slot.
    await personWaits('sess-next');
    await _sweepOnceForTesting();
    await running('sess-next');
    await running('sess-person');

    // Its runner has shown itself, so the next time it waits it counts again.
    fs.writeFileSync(heartbeatPath(GROUP, 'sess-person'), '');
    finishTurn('sess-next', 1 * MINUTE);
    killContainer('sess-person', 'test');
    await until(() => !isContainerRunning('sess-person'), 'sess-person never stopped');
    await startIdle('sess-d', 1 * MINUTE);
    await personWrites('sess-person', 'm-again');
    expect(await retry()).toBe(false);
    await _sweepOnceForTesting();
    await running('sess-person');
  });
});

describe('the 15-minute idle reap', () => {
  it('keeps the inbox closed until the old container is proven gone, also after its client is', async () => {
    await startIdle('sess-idle', 16 * MINUTE);
    const old = containerIdentityFor('sess-idle')!.containerName;
    h.unstoppable.add(old);

    await _sweepOnceForTesting();
    await settled();
    expect(isContainerRunning('sess-idle'), 'its slot was freed while it lives').toBe(true);

    h.children.get(old)!.emit('close', 1);
    await settled();
    await personWrites('sess-idle', 'm-late');
    expect(await wakeContainer((await getSession('sess-idle'))!)).toBe(false);
    expect(h.children.size, 'a second container started beside it').toBe(1);
    expect(runnable('sess-idle')).toEqual([]);

    h.unstoppable.clear();
    expect(await wakeContainer((await getSession('sess-idle'))!)).toBe(true);
    await running('sess-idle');
    expect(runnable('sess-idle')).toEqual(['m-late']);
  });

  it('repeats a stop without taking back the restart that was asked for meanwhile', async () => {
    await startIdle('sess-idle', 16 * MINUTE);
    const session = (await getSession('sess-idle'))!;
    const old = containerIdentityFor('sess-idle')!.containerName;
    const stops: string[] = [];
    h.stopReturnsEarly = true;
    h.onStop = async (name) => void stops.push(name);
    await _sweepOnceForTesting();
    await settled();
    await restartWithInstruction(session);
    await settled();
    // A plain stop decided before the restart came, and asked for after it.
    killContainer('sess-idle', 'test');

    await _sweepOnceForTesting();
    await settled();

    expect(new Set(stops)).toEqual(new Set([old]));
    expect((await getSessionClaim('sess-idle'))?.stop_intent).toBe('respawn_after_stop');
    expect(runnable('sess-idle')).toEqual([]);

    h.children.get(old)!.emit('close', 143);
    await running('sess-idle');
    expect(runnable('sess-idle')).toEqual(['m-restart']);
  });

  it('is not needed for a failed restart: the sweep repeats its stop, also with the instruction waiting', async () => {
    await startIdle('sess-idle', 1 * MINUTE);
    await startIdle('sess-busy', 1 * MINUTE);
    setExecuting('sess-busy', 1);
    const old = containerIdentityFor('sess-idle')!.containerName;
    h.unstoppable.add(old);
    await restartWithInstruction((await getSession('sess-idle'))!);
    await settled();
    // Queued: the slot is not free while the container lives.
    await personWaits('sess-person');
    expect(containerIdentityFor('sess-idle')?.containerName).toBe(old);

    h.unstoppable.clear();
    await _sweepOnceForTesting();
    await running('sess-person');
    killContainer('sess-busy', 'test');

    await running('sess-idle');
    expect(runnable('sess-idle')).toEqual(['m-restart']);
  });

  it('leaves the inbox open when unfinished work is owed a wake after the exit', async () => {
    await startIdle('sess-idle', 16 * MINUTE);
    sql(
      'sess-idle',
      'outbound.db',
      "INSERT INTO session_state VALUES ('task_list', ?, ?)",
      JSON.stringify({
        version: 1,
        touchedAt: ago(0),
        items: [{ text: 'Order the bean seeds.', status: 'pending' }],
      }),
      ago(0),
    );
    const closed: unknown[] = [];
    h.onStop = async () => void closed.push(...sql('sess-idle', 'inbound.db', 'SELECT id FROM inbox_closed'));

    await _sweepOnceForTesting();
    await until(() => !isContainerRunning('sess-idle'), 'the idle container was not reaped');
    await settled();

    expect(closed).toEqual([]);
    expect(sql('sess-idle', 'inbound.db', "SELECT id FROM messages_in WHERE id LIKE 'reap-respawn-%'")).toHaveLength(1);
  });

  it('leaves everything that arrives during the stop to the next container, in its order', async () => {
    await startIdle('sess-idle', 16 * MINUTE);
    let takenByDyingContainer = ['not asked'];
    h.onStop = async () => {
      await personWrites('sess-idle', 'm-1');
      // A keyed task dispatch puts an admitted task straight into the thread's session.
      sql(
        'sess-idle',
        'inbound.db',
        "INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, content) VALUES ('task-2', (SELECT MAX(seq) + 2 FROM messages_in), 'task', ?, 'pending', 1, '{}')",
        ago(0),
      );
      takenByDyingContainer = runnable('sess-idle');
    };

    await _sweepOnceForTesting();
    await until(() => !isContainerRunning('sess-idle'), 'the idle container was not reaped');
    await personWrites('sess-idle', 'm-3');
    await wakeContainer((await getSession('sess-idle'))!);
    await running('sess-idle');

    expect(takenByDyingContainer).toEqual([]);
    expect(runnable('sess-idle')).toEqual(['m-1', 'task-2', 'm-3']);
  });

  it('leaves a restart that comes during the stop its instruction for the first poll', async () => {
    await startIdle('sess-idle', 16 * MINUTE);
    const session = (await getSession('sess-idle'))!;
    h.onStop = () => restartWithInstruction(session);
    const before = containerIdentityFor('sess-idle')!.containerName;

    await _sweepOnceForTesting();
    await until(
      () => isContainerRunning('sess-idle') && containerIdentityFor('sess-idle')!.containerName !== before,
      'the restart did not bring the session back',
    );
    await running('sess-idle');

    expect(runnable('sess-idle')).toEqual(['m-restart']);
  });
});

describe('a session that gave up its slot', () => {
  /** One slot is held by a running turn, the other goes from `sess-idle` to `sess-person`. */
  async function handOver(before: () => void | Promise<void> = () => {}): Promise<void> {
    await startIdle('sess-busy', 1 * MINUTE);
    setExecuting('sess-busy', 1);
    await seed('sess-idle');
    await personWrites('sess-idle', 'm-answered');
    expect(await wakeContainer((await getSession('sess-idle'))!)).toBe(true);
    await running('sess-idle');
    finishTurn('sess-idle', 1 * MINUTE);
    sql(
      'sess-idle',
      'outbound.db',
      "INSERT INTO session_state VALUES ('continuation:claude', 'conversation-1', ?)",
      ago(0),
    );
    await before();
    await personWaits('sess-person');
    await _sweepOnceForTesting();
    await running('sess-person');
    expect(isContainerRunning('sess-idle')).toBe(false);
  }

  it('does not come back while nothing new waits for it, and its answered message stays answered', async () => {
    await handOver();
    killContainer('sess-busy', 'test');
    await until(() => !isContainerRunning('sess-busy'), 'the busy container never stopped');

    await _sweepOnceForTesting();
    await settled();

    expect(isContainerRunning('sess-idle') || isContainerSpawning('sess-idle')).toBe(false);
    expect(dueRows('sess-idle')).toEqual([]);
  });

  it('keeps a message that arrives while it is being stopped, and wakes for that one only', async () => {
    let takenByDyingContainer = ['not asked'];
    h.onStop = async () => {
      await personWrites('sess-idle', 'm-late');
      takenByDyingContainer = runnable('sess-idle');
    };
    await handOver();
    h.onStop = null;
    expect(takenByDyingContainer, 'the container could begin it before it was gone').toEqual([]);
    finishTurn('sess-person', 1 * MINUTE);

    // The first sweep queues the wake, the next one frees the slot for it.
    await _sweepOnceForTesting();
    await settled();
    await _sweepOnceForTesting();

    await running('sess-idle');
    expect(runnable('sess-idle')).toEqual(['m-late']);
  });

  it('still gets its later wait: in the same conversation, at its time, once', async () => {
    await handOver(() => armWait('sess-idle', 60 * MINUTE));
    const [wait] = sql('sess-idle', 'inbound.db', "SELECT id FROM messages_in WHERE id LIKE 'schedule-wake-%'") as {
      id: string;
    }[];
    killContainer('sess-busy', 'test');
    await until(() => !isContainerRunning('sess-busy'), 'the busy container never stopped');
    await _sweepOnceForTesting();
    await settled();
    expect(isContainerRunning('sess-idle'), 'woke before its time').toBe(false);

    // Its hour passes.
    waitsComeDue('sess-idle');
    _resetQuietSessionCacheForTesting();
    await _sweepOnceForTesting();
    await running('sess-idle');
    expect(dueRows('sess-idle')).toEqual([wait.id]);
    expect((await getSession('sess-idle'))!.thread_id).toBe('slack:C1:sess-idle');
    expect(
      sql('sess-idle', 'outbound.db', "SELECT value FROM session_state WHERE key = 'continuation:claude'"),
    ).toEqual([{ value: 'conversation-1' }]);

    const startedAt = containerStartedAtMs(containerIdentityFor('sess-idle')!.containerName);
    finishTurn('sess-idle', 1 * MINUTE);
    killContainer('sess-idle', 'test');
    await until(() => !isContainerRunning('sess-idle'), 'the woken container never stopped');
    await _sweepOnceForTesting();
    await settled();
    expect(startedAt).not.toBeNull();
    expect(isContainerRunning('sess-idle') || isContainerSpawning('sess-idle'), 'the wait fired twice').toBe(false);
    expect(dueRows('sess-idle')).toEqual([]);
  });
});
