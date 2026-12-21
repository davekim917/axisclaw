import fs from 'fs';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { TEST_DATA_DIR } = vi.hoisted(() => ({ TEST_DATA_DIR: uniqueTmpRoot('voice-call-writes') }));

vi.mock('../../config.js', async (orig) => ({
  ...(await orig<typeof import('../../config.js')>()),
  DATA_DIR: TEST_DATA_DIR,
}));

const { writeCallMessage } = await import('./call-writes.js');
const { initSessionFolder } = await import('../../session-manager.js');
const { inboundDbPath } = await import('../../mailbox/sqlite/paths.js');
const { closeDb, createAgentGroup, createMessagingGroup, initMigratedTestDb } = await import('../../db/index.js');
const { createSession } = await import('../../db/sessions.js');

const route = {
  channelType: 'discord',
  instance: 'discord',
  platformId: 'discord:G1:C1',
  threadId: 'discord:G1:T1',
  messagingGroupId: 'mg-call',
};

beforeEach(async () => {
  await initMigratedTestDb();
  await createMessagingGroup({
    id: route.messagingGroupId,
    channel_type: route.channelType,
    platform_id: route.platformId,
    name: 'calls',
    is_group: 1,
    unknown_sender_policy: 'strict',
    created_at: new Date().toISOString(),
  });
});

afterEach(async () => {
  await closeDb();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

describe('a call request reaches the session of every provider the fleet runs', () => {
  it.each(['claude', 'codex', 'agy', 'opencode'])('%s', async (provider) => {
    const agentGroupId = `ag-${provider}`;
    const sessionId = `sess-${provider}`;
    const at = new Date().toISOString();
    await createAgentGroup({
      id: agentGroupId,
      name: provider,
      folder: provider,
      agent_provider: provider,
      created_at: at,
    });
    await createSession({
      id: sessionId,
      agent_group_id: agentGroupId,
      messaging_group_id: route.messagingGroupId,
      thread_id: route.threadId,
      agent_provider: provider,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: at,
    });
    initSessionFolder(agentGroupId, sessionId);

    const content = JSON.stringify({ text: 'Check the nightly run.', sender: 'Rae Doe', senderId: 'U0RAE' });
    await writeCallMessage(
      { agentGroupId, sessionId, route },
      { id: 'voice-call1-1', content, wake: true },
      () => true,
    );

    const db = new Database(inboundDbPath(agentGroupId, sessionId), { readonly: true });
    try {
      const recall = db.prepare("SELECT id, content FROM messages_in WHERE kind = 'system'").all() as Array<{
        id: string;
        content: string;
      }>;
      expect(
        recall.map((row) => {
          const { subtype, provider: recalledFor } = JSON.parse(row.content);
          return { id: row.id, subtype, provider: recalledFor };
        }),
      ).toEqual([{ id: 'recall-voice-call1-1', subtype: 'recall_context', provider }]);
      expect(
        db
          .prepare(
            "SELECT id, kind, trigger, channel_type, platform_id, thread_id, content FROM messages_in WHERE kind = 'chat'",
          )
          .all(),
      ).toEqual([
        {
          id: 'voice-call1-1',
          kind: 'chat',
          trigger: 1,
          channel_type: route.channelType,
          platform_id: route.platformId,
          thread_id: route.threadId,
          content,
        },
      ]);
    } finally {
      db.close();
    }
  });
});
