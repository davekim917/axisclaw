import Database from 'better-sqlite3';
import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { TEST_DIR } = vi.hoisted(() => ({
  TEST_DIR: globalThis.uniqueTmpRoot('system-wake'),
}));

vi.mock('./config.js', async () => {
  const actual = await vi.importActual('./config.js');
  return { ...actual, DATA_DIR: TEST_DIR, GROUPS_DIR: `${TEST_DIR}/groups` };
});

import { writeSystemWake } from './host-sweep.js';
import { inboundDbPath, outboundDbPath } from './mailbox/sqlite/paths.js';
import { initSessionFolder, withExistingMailboxSession } from './session-manager.js';
import type { Session } from './types.js';

const session: Session = {
  id: 'sess-test',
  agent_group_id: 'ag-test',
  messaging_group_id: null,
  thread_id: null,
  agent_provider: null,
  status: 'active',
  container_status: 'stopped',
  last_active: null,
  created_at: new Date().toISOString(),
};

beforeEach(() => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  initSessionFolder('ag-test', 'sess-test');
});

afterEach(() => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

function wakeSystemField(id: string): Record<string, unknown> {
  const db = new Database(inboundDbPath('ag-test', 'sess-test'), { readonly: true });
  try {
    const row = db.prepare('SELECT content FROM messages_in WHERE id = ?').get(id) as { content: string };
    return JSON.parse(row.content)._system as Record<string, unknown>;
  } finally {
    db.close();
  }
}

describe('writeSystemWake', () => {
  it('stamps a recovery note with the outbound watermark of the work it is about, so a later stop can end it', async () => {
    const out = new Database(outboundDbPath('ag-test', 'sess-test'));
    try {
      out
        .prepare(
          "INSERT INTO messages_out (id, seq, timestamp, kind, content) VALUES ('o1', 9, datetime('now'), 'chat', '{}')",
        )
        .run();
    } finally {
      out.close();
    }

    await withExistingMailboxSession('ag-test', 'sess-test', (mailbox) =>
      writeSystemWake(mailbox, session, 'provider-heal-1', '[system] resume', { kind: 'agent_provider_heal' }),
    );

    expect(wakeSystemField('provider-heal-1')).toEqual({ kind: 'agent_provider_heal', request_seq: 9 });
  });

  it('carries no stamp when the session has written nothing yet', async () => {
    await withExistingMailboxSession('ag-test', 'sess-test', (mailbox) =>
      writeSystemWake(mailbox, session, 'provider-heal-2', '[system] resume', { kind: 'agent_provider_heal' }),
    );

    expect(wakeSystemField('provider-heal-2')).toEqual({ kind: 'agent_provider_heal' });
  });
});
