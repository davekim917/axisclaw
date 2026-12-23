import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import type { MessageInRow } from '../db/messages-in.js';
import { getUndeliveredMessages } from '../db/messages-out.js';
import { applyOutboundPragmas } from '../mailbox/sqlite/connection.js';
import { addChatLimit, spendChatPost } from '../modules/mailbox/session-state.js';
import { closeSessionDb, initTestSessionDbAt } from '../modules/mailbox/testing.js';
import { applyChatBudget } from '../poll-loop.js';
import { allowSubprocess, resetHermeticityAllowances } from '../test-hermeticity.js';

let dir: string;
let client: Client;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-budget-'));
  const { inbound, outbound } = initTestSessionDbAt(path.join(dir, 'outbound.db'));
  applyOutboundPragmas(outbound);
  inbound.exec(`
    CREATE TABLE IF NOT EXISTS session_routing
      (id INTEGER PRIMARY KEY, channel_type TEXT, platform_id TEXT, thread_id TEXT, spawn_task_id TEXT, session_id TEXT);
    INSERT INTO session_routing (id, channel_type, platform_id, thread_id) VALUES (1, 'slack', 'slack:C0GARDEN', '1700000000.000100');
    INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
      VALUES ('garden', 'Garden', 'channel', 'slack', 'slack:C0GARDEN', NULL), ('peer', 'Peer', 'agent', NULL, NULL, 'ag-2')`);
  fs.writeFileSync(path.join(dir, 'inbound.db'), inbound.serialize());
  // The server uses fixed container paths; point its session files and its workspace at this directory.
  const preload = path.join(dir, 'session-files.ts');
  fs.writeFileSync(
    preload,
    `import { plugin } from 'bun';
     plugin({ name: 'session-files', setup(build) {
       build.onLoad({ filter: /(mailbox\\/(sqlite\\/connection|schema)|mcp-tools\\/core)\\.ts$/ }, async ({ path }) => ({
         contents: (await Bun.file(path).text()).replaceAll("'/workspace/", ${JSON.stringify(`'${dir}/`)}),
         loader: 'ts',
       }));
     } });`,
  );
  allowSubprocess([process.execPath]);
  client = new Client({ name: 'chat-budget-test', version: '1' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ['--preload', preload, path.join(import.meta.dir, 'index.ts')],
      env: { PATH: process.env.PATH ?? '', HOME: dir, NODE_ENV: 'production', NANOCLAW_OUTCOME_REPORTING: '0' },
      stderr: 'ignore',
    }),
  );
});

afterEach(async () => {
  await client.close();
  closeSessionDb();
  resetHermeticityAllowances();
  fs.rmSync(dir, { recursive: true, force: true });
});

const startRun = (content: Record<string, unknown>) =>
  applyChatBudget([{ kind: 'task', content: JSON.stringify({ prompt: 'watch', ...content }) } as MessageInRow]);

async function call(name: string, args: Record<string, unknown>): Promise<{ refused: boolean; text: string }> {
  const result = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  return { refused: result.isError === true, text: result.content[0].text };
}

const posted = () => getUndeliveredMessages().map((m) => [m.kind, m.channel_type]);

const card = { root: 'c', elements: { c: { type: 'Card', props: { title: 'Soil' }, children: [] } } };
const POSTS = [
  ['send_message', { to: 'garden', text: 'soil is dry' }],
  ['send_file', { to: 'garden', path: 'note.txt' }],
  ['send_card', { spec: card, fallbackText: 'Soil' }],
  ['ask_user_question', { title: 'Water', question: 'Water it?', options: ['Yes', 'No'], timeout: 1 }],
] as const;
const post = ([tool, args]: (typeof POSTS)[number]) => call(tool, args);

describe('the chat budget in the MCP server process', () => {
  beforeEach(() => {
    fs.mkdirSync(path.join(dir, 'agent'));
    fs.writeFileSync(path.join(dir, 'agent', 'note.txt'), 'soil is dry');
  });

  it('refuses a muted task every channel post, says so, and leaves the other lanes open', async () => {
    startRun({ muteChat: true });
    for (const attempt of POSTS) {
      const answer = await post(attempt);
      expect([attempt[0], answer]).toEqual([attempt[0], { refused: true, text: expect.stringContaining('Nothing was sent') }]);
    }
    expect(posted()).toEqual([]);

    expect((await call('send_message', { to: 'peer', text: 'please water it' })).refused).toBe(false);
    expect((await call('escalate_to_owner', { question: 'Is this brief from you?' })).refused).toBe(false);
    expect(posted()).toEqual([
      ['chat', 'agent'],
      ['system', null],
    ]);
  }, 30_000);

  it('counts messages, files, cards and questions against one limit', async () => {
    startRun({ chatLimit: POSTS.length });
    for (const [i, attempt] of POSTS.entries()) {
      // A file or card waits for the host's answer, and there is no host here: go on once the row is written.
      void post(attempt).catch(() => undefined);
      const deadline = Date.now() + 10_000;
      while (posted().length <= i && Date.now() < deadline) await Bun.sleep(20);
      expect([attempt[0], posted().length]).toEqual([attempt[0], i + 1]);
    }
    expect(await post(POSTS[0])).toEqual({ refused: true, text: expect.stringContaining('used up its chat posts') });
    expect(posted()).toHaveLength(POSTS.length);
  }, 60_000);

  it('keeps a post another process spends while a joining run adds its own', async () => {
    startRun({ chatLimit: 2 });
    const spender = Bun.spawn(
      [
        process.execPath,
        '-e',
        `import { Database } from 'bun:sqlite';
         const db = new Database(process.argv[1]);
         db.exec("BEGIN IMMEDIATE; UPDATE session_state SET value = '1/2' WHERE key = 'chat_budget'");
         console.log('spending');
         Bun.sleepSync(500);
         db.exec('COMMIT');`,
        path.join(dir, 'outbound.db'),
      ],
      { stdout: 'pipe', stderr: 'inherit' },
    );
    await spender.stdout.getReader().read();
    addChatLimit(1);
    expect(await spender.exited).toBe(0);
    expect([spendChatPost(), spendChatPost(), spendChatPost()]).toEqual([true, true, false]);
  }, 30_000);

  it('allows exactly the limit when posts race, and the next run gets its own', async () => {
    startRun({ chatLimit: 2 });
    const burst = () =>
      Promise.all([1, 2, 3, 4].map((n) => call('send_message', { to: 'garden', text: `reading ${n}` })));
    expect((await burst()).filter((a) => a.refused)).toHaveLength(2);
    expect(posted()).toHaveLength(2);

    startRun({ chatLimit: 2 });
    await burst();
    expect(posted()).toHaveLength(4);
  }, 30_000);
});
