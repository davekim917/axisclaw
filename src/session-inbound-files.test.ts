/**
 * Host-written inbound files live under a host-owned root, outside every tree an agent container can write. A link the
 * agent plants in its own session directory therefore has nothing to redirect: each writer's bytes land under
 * `<DATA_DIR>/v2-session-inbound/<agentGroupId>/<sessionId>/<messageId>/`, and the session's destroy removes that root.
 */
import { createHash } from 'crypto';
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { TEST_DIR } = vi.hoisted(() => ({ TEST_DIR: uniqueTmpRoot('session-inbound-files') }));

vi.mock('./config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./config.js')>()),
  DATA_DIR: TEST_DIR,
}));

vi.mock('./container-runner.js', async () => ({
  sessionStillActive: () => async () => true,
  sessionContainerLacksInboundMount: () => false,
}));

import { persistInboundAttachments } from './attachment-downloader.js';
import { closeDb, createAgentGroup, initMigratedTestDb } from './db/index.js';
import { createSession } from './db/sessions.js';
import { forwardAttachedFiles } from './modules/agent-to-agent/agent-route.js';
import { resolveInboundDbPath } from './modules/mailbox/host-inbound.js';
import { placeInboundFile, withRestartNotice } from './session-inbound-files.js';
import { destroySessionMailbox, initSessionFolder, sessionDir, writeSessionMessage } from './session-manager.js';

const AG = 'ag-inbound';
const SESS = 'sess-inbound';
const SOURCE_SESS = 'sess-source';
const MSG = 'msg-planted';
const BYTES = Buffer.from('attachment-bytes');

function now(): string {
  return new Date().toISOString();
}

function hostRoot(): string {
  return path.join(TEST_DIR, 'v2-session-inbound', AG, SESS);
}

interface Writer {
  /** The session-tree directory the writer used before the host-owned root. */
  legacyDir: string;
  /** The file name the writer stores for `note.txt`. */
  storedName: string;
  /** Runs the writer through its entry point; resolves the delivered attachment's localPath. */
  write(): Promise<string | undefined>;
}

const writers: Record<string, Writer> = {
  'router attachment store': {
    legacyDir: 'attachments',
    storedName: `note-${createHash('sha256').update(BYTES).digest('hex').slice(0, 8)}.txt`,
    async write() {
      const content = JSON.stringify({
        text: 'see attached',
        attachments: [{ name: 'note.txt', data: BYTES.toString('base64') }],
      });
      return JSON.parse(persistInboundAttachments(AG, SESS, MSG, content)).attachments[0].localPath;
    },
  },
  'channel inbox extraction': {
    legacyDir: 'inbox',
    storedName: 'note.txt',
    async write() {
      await writeSessionMessage(AG, SESS, {
        id: MSG,
        kind: 'chat',
        timestamp: now(),
        platformId: 'chat:example',
        channelType: 'example',
        threadId: null,
        content: JSON.stringify({
          text: 'see attached',
          attachments: [{ name: 'note.txt', data: BYTES.toString('base64') }],
        }),
      });
      const db = new Database(resolveInboundDbPath(sessionDir(AG, SESS)), { readonly: true });
      try {
        const row = db.prepare('SELECT content FROM messages_in WHERE id = ?').get(MSG) as { content: string };
        return JSON.parse(row.content).attachments[0].localPath;
      } finally {
        db.close();
      }
    },
  },
  'agent-to-agent forward': {
    legacyDir: 'inbox',
    storedName: 'note.txt',
    async write() {
      const outbox = path.join(sessionDir(AG, SOURCE_SESS), 'outbox', 'out-1');
      fs.mkdirSync(outbox, { recursive: true });
      fs.writeFileSync(path.join(outbox, 'note.txt'), BYTES);
      const forwarded = forwardAttachedFiles(
        { agentGroupId: AG, sessionId: SOURCE_SESS, messageId: 'out-1', filenames: ['note.txt'] },
        { agentGroupId: AG, sessionId: SESS, messageId: MSG },
      );
      return forwarded[0]?.localPath;
    },
  },
};

type Plant = 'writer root' | 'message dir' | 'file';

/** Plants a link in the agent-writable session tree, aimed at a canary outside it; returns the canary. */
function plant(writer: Writer, where: Plant): string {
  const canary = path.join(TEST_DIR, 'canary');
  fs.mkdirSync(canary, { recursive: true });
  const root = path.join(sessionDir(AG, SESS), writer.legacyDir);
  if (where === 'writer root') {
    fs.rmSync(root, { recursive: true, force: true });
    fs.symlinkSync(canary, root);
  } else if (where === 'message dir') {
    fs.mkdirSync(root, { recursive: true });
    fs.symlinkSync(canary, path.join(root, MSG));
  } else {
    fs.mkdirSync(path.join(root, MSG), { recursive: true });
    fs.writeFileSync(path.join(canary, 'host-file'), 'untouched');
    fs.symlinkSync(path.join(canary, 'host-file'), path.join(root, MSG, writer.storedName));
  }
  return canary;
}

function canaryContents(canary: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of fs.readdirSync(canary, { recursive: true }) as string[]) {
    const full = path.join(canary, entry);
    if (fs.statSync(full).isFile()) out[entry] = fs.readFileSync(full, 'utf8');
  }
  return out;
}

beforeEach(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  await initMigratedTestDb();
  await createAgentGroup({ id: AG, name: 'Inbound', folder: 'inbound', agent_provider: null, created_at: now() });
  await createSession({
    id: SESS,
    agent_group_id: AG,
    messaging_group_id: null,
    thread_id: null,
    agent_provider: null,
    status: 'active',
    container_status: 'stopped',
    last_active: null,
    created_at: now(),
  });
  initSessionFolder(AG, SESS);
});

afterEach(async () => {
  await closeDb();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('host-written inbound files', () => {
  const cases = Object.keys(writers).flatMap((name) =>
    (['writer root', 'message dir', 'file'] as const).map((where) => [name, where] as const),
  );

  it.each(cases)('%s: a link planted at the %s neither redirects nor blocks the write', async (name, where) => {
    const writer = writers[name]!;
    const canary = plant(writer, where);
    const before = canaryContents(canary);

    const localPath = await writer.write();

    expect(canaryContents(canary)).toEqual(before);
    expect(localPath).toBe(`.inbound/${MSG}/${writer.storedName}`);
    expect(fs.readFileSync(path.join(hostRoot(), MSG, writer.storedName))).toEqual(BYTES);
  });

  it.each(['null', '[]', '{"attachments":[null,7,{"localPath":5}]}', '{"attachments":{}}', 'not json'])(
    'a restart notice is never built from content %s, which carries no host-owned file',
    (content) => {
      expect(withRestartNotice(content)).toBeNull();
    },
  );

  it.each([
    { messageId: '../x', filename: 'note.txt' },
    { messageId: 'a/b', filename: 'note.txt' },
    { messageId: MSG, filename: '../x' },
    { messageId: MSG, filename: 'a/b' },
  ])(
    'placeInboundFile refuses messageId $messageId, filename $filename, and writes nothing',
    ({ messageId, filename }) => {
      const inboundTree = path.join(TEST_DIR, 'v2-session-inbound');

      expect(() => placeInboundFile(sessionDir(AG, SESS), messageId, filename, { bytes: BYTES })).toThrow(
        /Expected one path entry/,
      );

      expect(fs.existsSync(inboundTree) ? fs.readdirSync(inboundTree, { recursive: true }) : []).toEqual([]);
    },
  );

  it('session destroy removes the session inbound root', async () => {
    fs.mkdirSync(path.join(hostRoot(), MSG), { recursive: true });
    fs.writeFileSync(path.join(hostRoot(), MSG, 'note.txt'), BYTES);

    await destroySessionMailbox(AG, SESS);

    expect(fs.existsSync(hostRoot())).toBe(false);
  });
});
