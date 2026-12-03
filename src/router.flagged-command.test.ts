/**
 * A flagged admin command (`-e high /clear`) over the real router, flag parser, command gate and session DBs. The
 * runner sees the text with its flags stripped and runs `/clear` on it unasked, so the gate must judge that text.
 * The permissions module is loaded so the sender resolves to a user, as on the host. Only what leaves the process is
 * faked: the container runner and the message archive. All identifiers are invented.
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

const { TEST_DIR } = vi.hoisted(() => ({ TEST_DIR: uniqueTmpRoot('test-router-flagged-command') }));

import type { InboundEvent } from './channels/adapter.js';
import { getDb } from './db/connection.js';
import { closeDb, createAgentGroup, initMigratedTestDb } from './db/index.js';
import { createMessagingGroup, createMessagingGroupAgent } from './db/messaging-groups.js';
import { inboundDbPath, outboundDbPath } from './mailbox/sqlite/paths.js';
import { grantRole } from './modules/permissions/db/user-roles.js';
import { createUser } from './modules/permissions/db/users.js';
import { routeInbound } from './router.js';
import './modules/permissions/index.js';

const CHANNEL = 'slack-fixture';
const PLATFORM_ID = 'slack:C0FIXTURE1';
const PERSON = 'U0FIXTURE7';

function message(id: string, text: string): InboundEvent {
  return {
    channelType: CHANNEL,
    platformId: PLATFORM_ID,
    threadId: null,
    message: {
      id,
      kind: 'chat-sdk',
      timestamp: new Date().toISOString(),
      content: JSON.stringify({ text, author: { userId: PERSON, fullName: 'Fixture Person', isBot: false } }),
    },
  };
}

async function onlySession(): Promise<string> {
  const rows = await getDb().all<{ id: string }>("SELECT id FROM sessions WHERE agent_group_id = 'ag-1'");
  expect(rows).toHaveLength(1);
  return rows[0]!.id;
}

function texts(dbPath: string): string[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    const table = dbPath.endsWith('inbound.db') ? 'messages_in' : 'messages_out';
    return (
      db.prepare(`SELECT content FROM ${table} WHERE kind IN ('chat', 'chat-sdk') ORDER BY seq`).all() as Array<{
        content: string;
      }>
    ).map((row) => (JSON.parse(row.content) as { text: string }).text);
  } finally {
    db.close();
  }
}

/** A first message provisions the session and both of its DBs, as an established conversation has. */
async function establishedSession(): Promise<string> {
  await routeInbound(message('1700000000.000100', 'hello'));
  const sessionId = await onlySession();
  new Database(outboundDbPath('ag-1', sessionId)).close();
  return sessionId;
}

beforeEach(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  await initMigratedTestDb();
  const at = new Date().toISOString();
  await createAgentGroup({ id: 'ag-1', name: 'ava', folder: 'ava', agent_provider: null, created_at: at });
  await createMessagingGroup({
    id: 'mg-1',
    channel_type: CHANNEL,
    platform_id: PLATFORM_ID,
    name: '#qa-room',
    is_group: 1,
    unknown_sender_policy: 'public',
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
    session_mode: 'shared',
    priority: 0,
    default_model: null,
    default_effort: null,
    default_tone: null,
    instructions_profile: null,
    created_at: at,
  });
});

afterEach(async () => {
  vi.clearAllMocks();
  await closeDb();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('a flagged admin command', () => {
  it('is refused for a person who is not an admin, with no settings notice and no row for the runner', async () => {
    const sessionId = await establishedSession();

    await routeInbound(message('1700000000.000200', '-e high /clear'));

    expect(texts(inboundDbPath('ag-1', sessionId))).toEqual(['hello']);
    const notices = texts(outboundDbPath('ag-1', sessionId));
    expect(notices).toEqual([expect.stringContaining('Permission denied: /clear')]);
  });

  it("still reaches the runner as /clear for an admin, with the flag's notice", async () => {
    const at = new Date().toISOString();
    await createUser({ id: `${CHANNEL}:${PERSON}`, kind: CHANNEL, display_name: 'Fixture Person', created_at: at });
    await grantRole({
      user_id: `${CHANNEL}:${PERSON}`,
      role: 'owner',
      agent_group_id: null,
      granted_by: null,
      granted_at: at,
    });
    const sessionId = await establishedSession();

    await routeInbound(message('1700000000.000200', '-e high /clear'));

    expect(texts(inboundDbPath('ag-1', sessionId))).toEqual(['hello', '/clear']);
    expect(texts(outboundDbPath('ag-1', sessionId))).toEqual([expect.stringMatching(/^⚙️/)]);
  });
});

it('routes an Ultrafast request to a Codex session with its typed speed intent', async () => {
  await getDb().run("UPDATE agent_groups SET agent_provider = 'codex' WHERE id = 'ag-1'");
  const sessionId = await establishedSession();

  await routeInbound(message('1700000000.000200', '-uf1 on summarize'));

  const db = new Database(inboundDbPath('ag-1', sessionId), { readonly: true });
  try {
    const row = db
      .prepare("SELECT content FROM messages_in WHERE kind = 'chat-sdk' ORDER BY seq DESC LIMIT 1")
      .get() as {
      content: string;
    };
    expect(JSON.parse(row.content)).toMatchObject({ text: 'summarize', flagIntent: { turnSpeed: 'ultrafast' } });
  } finally {
    db.close();
  }
  expect(texts(outboundDbPath('ag-1', sessionId))).toEqual(['⚙️ Ultrafast (this turn) → ON']);
});
