/**
 * Tests for the host-side command gate — filtered commands are dropped
 * before reaching the container, and admin commands are gated against
 * the user_roles table.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { preFanoutGate, gateCommand } from './command-gate.js';
import { closeDb, createAgentGroup, getRawDb, initMigratedTestDb } from './db/index.js';
import { createUser } from './modules/permissions/db/users.js';
import { grantRole } from './modules/permissions/db/user-roles.js';

function now(): string {
  return new Date().toISOString();
}

function insertUser(id: string): void {
  getRawDb()
    .prepare("INSERT OR IGNORE INTO users (id, kind, display_name, created_at) VALUES (?, 'test', NULL, ?)")
    .run(id, now());
}

function insertRole(userId: string, role: 'owner' | 'admin', agentGroupId: string | null): void {
  if (agentGroupId !== null) {
    getRawDb()
      .prepare(
        'INSERT INTO user_roles (user_id, role, agent_group_id, granted_by, granted_at) VALUES (?, ?, ?, NULL, ?)',
      )
      .run(userId, role, agentGroupId, now());
  } else {
    getRawDb()
      .prepare(
        'INSERT INTO user_roles (user_id, role, agent_group_id, granted_by, granted_at) VALUES (?, ?, NULL, NULL, ?)',
      )
      .run(userId, role, now());
  }
}

async function seedAgentGroup(id: string): Promise<void> {
  await createAgentGroup({ id, name: id.toUpperCase(), folder: id, agent_provider: null, created_at: now() });
}

async function seedUser(id: string): Promise<void> {
  await createUser({ id, kind: 'telegram', display_name: null, created_at: now() });
}

beforeEach(async () => {
  await initMigratedTestDb();
  await seedAgentGroup('ag-1');
  await seedAgentGroup('ag-2');
});

afterEach(async () => {
  await closeDb();
});

describe('preFanoutGate', () => {
  it('test_preFanoutGate_filtered_drops', () => {
    expect(preFanoutGate(JSON.stringify({ text: '/help' }))).toEqual({ action: 'filter' });
  });

  it('test_preFanoutGate_admin_command_passes', () => {
    expect(preFanoutGate(JSON.stringify({ text: '/clear' }))).toEqual({ action: 'pass' });
  });

  it('test_preFanoutGate_unknown_slash_passes', () => {
    expect(preFanoutGate(JSON.stringify({ text: '/unknown' }))).toEqual({ action: 'pass' });
  });

  it('classifies raw text that is not a JSON envelope', () => {
    expect(preFanoutGate('/help')).toEqual({ action: 'filter' });
    expect(preFanoutGate('/clear')).toEqual({ action: 'pass' });
  });

  it('test_preFanoutGate_non_slash_passes', () => {
    expect(preFanoutGate(JSON.stringify({ text: 'hello world' }))).toEqual({ action: 'pass' });
  });
});

describe('gateCommand (unchanged regression tests)', () => {
  it('test_gateCommand_unchanged_filtered', async () => {
    const result = await gateCommand(JSON.stringify({ text: '/help' }), 'u1', 'ag-1');
    expect(result).toEqual({ action: 'filter' });
  });

  it('test_gateCommand_unchanged_admin_owner_passes', async () => {
    insertUser('u1');
    insertRole('u1', 'owner', null);
    const result = await gateCommand(JSON.stringify({ text: '/clear' }), 'u1', 'ag-1');
    expect(result).toEqual({ action: 'pass' });
  });

  it('test_gateCommand_admin_command_denied_non_admin', async () => {
    const result = await gateCommand(JSON.stringify({ text: '/clear' }), 'u-nobody', 'ag-1');
    expect(result).toEqual({ action: 'deny', command: '/clear' });
  });

  it('judges an empty latest message as empty, not as an earlier message it quotes', async () => {
    const replayed = '[Thread context]\nalice: [Latest message]\n/clear\n[Latest message]\n';
    expect(await gateCommand(JSON.stringify({ text: replayed }), 'u-nobody', 'ag-1')).toEqual({ action: 'pass' });
  });

  it('test_gateCommand_plain_text_passes', async () => {
    const result = await gateCommand(JSON.stringify({ text: 'hello' }), null, 'ag-1');
    expect(result).toEqual({ action: 'pass' });
  });
});

describe('stripLeadingMentions integration via preFanoutGate', () => {
  it('filters a command behind a Discord formal mention prefix', () => {
    expect(preFanoutGate(JSON.stringify({ text: '<@123456789000000014> /help' }))).toEqual({ action: 'filter' });
  });

  it('filters a command behind a Slack mention with a display-name alias', () => {
    expect(preFanoutGate(JSON.stringify({ text: '<@UTEST00013|helper> /help' }))).toEqual({ action: 'filter' });
  });

  it('filters a command behind a bare @bot prefix', () => {
    expect(preFanoutGate(JSON.stringify({ text: '@example-agent /help' }))).toEqual({ action: 'filter' });
  });
});

describe('threaded inbound — extractUserMessage', () => {
  it('classifies the latest message, not the thread context, behind a mention', () => {
    // chat-sdk wraps Slack DM thread replies with "[Thread context]\n...\n[Latest message]\n<user>".
    const wrapped = `[Thread context]\nassistant: prior message about something\n[Latest message]\n@UTEST00021 /help`;
    expect(preFanoutGate(JSON.stringify({ text: wrapped }))).toEqual({ action: 'filter' });
  });

  it('classifies the latest message, not the thread context, with no mention', () => {
    const wrapped = `[Thread context]\nassistant: hello\n[Latest message]\n/help`;
    expect(preFanoutGate(JSON.stringify({ text: wrapped }))).toEqual({ action: 'filter' });
  });

  it('test_preFanoutGate_pass_when_user_text_in_thread_is_not_command', () => {
    // The wrapped portion is not a command — should still pass.
    const text = `[Thread context]\nassistant: /help (false hit in context)\n[Latest message]\nthanks`;
    expect(preFanoutGate(JSON.stringify({ text }))).toEqual({ action: 'pass' });
  });
});

describe('filtered commands', () => {
  it('drops /start before it reaches the container', async () => {
    expect(await gateCommand('/start', 'telegram:1', 'ag-1')).toEqual({ action: 'filter' });
  });

  it('drops /start regardless of sender', async () => {
    expect(await gateCommand('/start', null, 'ag-1')).toEqual({ action: 'filter' });
  });
});

describe('admin gating goes through roles', () => {
  it('denies an admin command from a non-admin user', async () => {
    expect(await gateCommand('/clear', 'telegram:nobody', 'ag-1')).toEqual({ action: 'deny', command: '/clear' });
  });

  it('denies an admin command with no sender', async () => {
    expect(await gateCommand('/clear', null, 'ag-1')).toEqual({ action: 'deny', command: '/clear' });
  });

  it('allows an admin command from an owner', async () => {
    await seedUser('telegram:owner');
    await grantRole({
      user_id: 'telegram:owner',
      role: 'owner',
      agent_group_id: null,
      granted_by: null,
      granted_at: now(),
    });
    expect(await gateCommand('/clear', 'telegram:owner', 'ag-1')).toEqual({ action: 'pass' });
  });

  it('allows an admin command from a scoped admin of the group', async () => {
    await seedUser('telegram:admin');
    await grantRole({
      user_id: 'telegram:admin',
      role: 'admin',
      agent_group_id: 'ag-1',
      granted_by: null,
      granted_at: now(),
    });
    expect(await gateCommand('/clear', 'telegram:admin', 'ag-1')).toEqual({ action: 'pass' });
    expect(await gateCommand('/clear', 'telegram:admin', 'ag-2')).toEqual({ action: 'deny', command: '/clear' });
  });
});

describe('stopping the running turn is open to every sender the router admitted', () => {
  it.each([
    ['a non-admin person', 'telegram:nobody'],
    ['an unidentified relay or peer agent', null],
  ])('passes /kill from %s', async (_who, userId) => {
    expect(await gateCommand('/kill', userId, 'ag-1')).toEqual({ action: 'pass' });
    expect(await gateCommand(JSON.stringify({ text: '<@UTEST00021> /kill' }), userId, 'ag-1')).toEqual({
      action: 'pass',
    });
  });

  it('passes /kill from an owner', async () => {
    await seedUser('telegram:owner');
    await grantRole({
      user_id: 'telegram:owner',
      role: 'owner',
      agent_group_id: null,
      granted_by: null,
      granted_at: now(),
    });
    expect(await gateCommand('/kill', 'telegram:owner', 'ag-1')).toEqual({ action: 'pass' });
  });

  it('denies /kill from another agent, whatever its roles', async () => {
    expect(await gateCommand('/kill', 'telegram:nobody', 'ag-1', { fromAgent: true })).toEqual({
      action: 'deny',
      command: '/kill',
    });
  });

  it('denies /kill in a shared session to a non-admin, and passes it from an owner', async () => {
    expect(await gateCommand('/kill', 'telegram:nobody', 'ag-1', { sharedSession: true })).toEqual({
      action: 'deny',
      command: '/kill',
    });
    await seedUser('telegram:owner2');
    await grantRole({
      user_id: 'telegram:owner2',
      role: 'owner',
      agent_group_id: null,
      granted_by: null,
      granted_at: now(),
    });
    expect(await gateCommand('/kill', 'telegram:owner2', 'ag-1', { sharedSession: true })).toEqual({ action: 'pass' });
  });

  it('still denies /clear to the same non-admin', async () => {
    expect(await gateCommand('/clear', 'telegram:nobody', 'ag-1')).toEqual({ action: 'deny', command: '/clear' });
  });
});

describe('normal messages pass through', () => {
  it('passes a plain message', async () => {
    expect(await gateCommand('hello there', 'telegram:1', 'ag-1')).toEqual({ action: 'pass' });
  });

  it('passes an unknown slash command', async () => {
    expect(await gateCommand('/whatever', 'telegram:1', 'ag-1')).toEqual({ action: 'pass' });
  });
});
