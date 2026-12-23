import { Database } from 'bun:sqlite';
import fs from 'node:fs';

import { findByName } from '../destinations.js';
import { getSessionRouting } from '../db/session-routing.js';
import { registerTools } from './server.js';
import { err, ok } from './tool-helpers.js';
import type { McpToolDefinition } from './types.js';

const ARCHIVE_PATH = '/workspace/archive.db';

function log(msg: string): void {
  console.error(`[thread-search] ${msg}`);
}

/**
 * The archive is the agent group's one projection, shared by its sessions, so the host can be appending to it while
 * this container reads: wait out its write lock rather than fail the search.
 */
const ARCHIVE_BUSY_TIMEOUT_MS = 5000;

export function openArchiveDb(filePath: string): Database {
  const db = new Database(filePath, { readonly: true });
  db.run(`PRAGMA busy_timeout = ${ARCHIVE_BUSY_TIMEOUT_MS}`);
  return db;
}

let archivePath = ARCHIVE_PATH;
let _db: Database | null = null;
/** Null for a test-injected handle, which is never reopened. */
let _dbInode: number | null = null;

function currentInode(): number | null {
  try {
    return fs.statSync(archivePath).ino;
  } catch {
    return null;
  }
}

/** A rebuild renames a new projection over the path, so a handle on the replaced file is reopened. */
function getDb(): Database | null {
  const inode = currentInode();
  if (_db && (_dbInode === null || _dbInode === inode)) return _db;
  if (_db) {
    _db.close();
    _db = null;
  }
  try {
    _db = openArchiveDb(archivePath);
    _dbInode = inode;
    return _db;
  } catch (e) {
    log(`Archive not available at ${archivePath}: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

/** Test seam. Tests must not `mock.module('bun:sqlite')`: bun module mocks are process-global and survive `mock.restore()`. */
export function _setArchiveDbForTest(db: Database | null): void {
  _db = db;
  _dbInode = null;
}

/** Test seam: the archive path, normally the session's link to its group projection. */
export function _setArchivePathForTest(filePath: string | null): void {
  archivePath = filePath ?? ARCHIVE_PATH;
}

/**
 * Sibling bots archive one conversation under their own channel_types, but their adapter emits the BASE prefix
 * (`slack:C123`) for every bot; that prefix is the only evidence two rows are one conversation. Native adapters
 * emit unprefixed ids and keep matching on their exact channel_type.
 */
function channelFamily(channelType: string): string {
  const dash = channelType.indexOf('-');
  return dash > 0 ? channelType.slice(0, dash) : channelType;
}

function isPooled(channelType: string, platformId: string): boolean {
  return platformId.startsWith(`${channelFamily(channelType)}:`);
}

/** isPooled in SQL, over the row aliased `t`. */
const POOLED_SQL = (t: string): string =>
  `substr(${t}.platform_id, 1, instr(${t}.channel_type || '-', '-')) = ` +
  `substr(${t}.channel_type, 1, instr(${t}.channel_type || '-', '-') - 1) || ':'`;

function sanitizeFtsQuery(q: string): string {
  // FTS5 ANDs space-separated terms, far too strict for chat; OR them and let BM25 rank.
  const terms = q
    .replace(/[^\w\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter((w) => w.length > 1)
    .map((w) => `"${w}"`);
  return terms.join(' OR ');
}

interface SearchHitRow {
  thread_id: string | null;
  channel_type: string;
  channel_name: string | null;
  platform_id: string | null;
  latest_message_at: string;
  match_count: number;
  first_snippet: string | null;
}

export const searchThreadsTool: McpToolDefinition = {
  tool: {
    name: 'search_threads',
    description:
      'Full-text search of past conversations in this agent group. Returns threads ranked by relevance (BM25), with a snippet around each match. Use when the user asks things like "find the thread where we discussed X" or "what did we decide about Y last week".',
    inputSchema: {
      type: 'object' as const,
      properties: {
        query: { type: 'string', description: 'Keywords or phrase to search for.' },
        limit: { type: 'number', description: 'Max thread hits to return (default 10, max 30).' },
      },
      required: ['query'],
    },
  },
  handler: async (args: Record<string, unknown>) => {
    const query = typeof args.query === 'string' ? args.query : '';
    const limit = typeof args.limit === 'number' ? Math.min(Math.max(1, args.limit), 30) : 10;
    if (!query.trim()) return err('query is required');

    const db = getDb();
    if (!db) return err('archive database not mounted — host may be too old for thread search');

    const sanitized = sanitizeFtsQuery(query);
    if (!sanitized) return ok('No searchable tokens in query.');

    // A thread's copy under the caller's own adapter wins the displayed
    // channel_type, so read_thread on the result reads the caller's copy.
    let ownChannelType = '';
    try {
      ownChannelType = getSessionRouting().channel_type ?? '';
    } catch {
      // best-effort: without routing, any sibling's copy is shown
    }
    let rows: SearchHitRow[];
    try {
      rows = db
        .prepare(
          // bun:sqlite named params need the `$` prefix in both SQL and JS keys.
          // MATERIALIZED is load-bearing: without it SQLite inlines the CTE and bm25() errors outside its MATCH context.
          `WITH matches AS MATERIALIZED (
             SELECT rowid, bm25(messages_archive_fts) AS score
             FROM messages_archive_fts
             WHERE messages_archive_fts MATCH $q
           )
           SELECT
             a.thread_id,
             CASE WHEN ${POOLED_SQL('a')}
               THEN COALESCE(
                 (SELECT b.channel_type FROM messages_archive b
                   WHERE b.channel_type = $own AND b.platform_id = a.platform_id AND b.thread_id IS a.thread_id
                   LIMIT 1),
                 MIN(a.channel_type))
               ELSE MIN(a.channel_type)
             END AS channel_type,
             MAX(a.channel_name) AS channel_name,
             a.platform_id,
             MAX(a.sent_at) AS latest_message_at,
             COUNT(*) AS match_count,
             MIN(m.score) AS best_score,
             (SELECT snippet(messages_archive_fts, 0, '[', ']', '…', 12)
              FROM messages_archive_fts
              WHERE messages_archive_fts MATCH $q AND rowid = a.rowid
              LIMIT 1) AS first_snippet
           FROM messages_archive a
           JOIN matches m ON m.rowid = a.rowid
           -- One row per conversation: sibling copies pool, see POOLED_SQL.
           GROUP BY CASE WHEN ${POOLED_SQL('a')} THEN '' ELSE a.channel_type END, a.platform_id, a.thread_id
           ORDER BY best_score ASC
           LIMIT $limit`,
        )
        .all({ $q: sanitized, $limit: limit, $own: ownChannelType }) as SearchHitRow[];
    } catch (e) {
      return err(`FTS search failed: ${e instanceof Error ? e.message : String(e)}`);
    }

    if (rows.length === 0) return ok('No threads matched that query.');

    const lines = rows.map((r, i) => {
      const where = r.channel_name ? `#${r.channel_name}` : `${r.channel_type}:${r.platform_id}`;
      const loc = r.thread_id ? `${where} thread=${r.thread_id}` : where;
      return `${i + 1}. ${loc}\n   ${r.match_count} match(es), latest ${r.latest_message_at}\n   …${r.first_snippet ?? ''}…`;
    });
    return ok(`Found ${rows.length} thread(s):\n\n${lines.join('\n\n')}`);
  },
};

interface TranscriptRow {
  role: string;
  sender_name: string | null;
  text: string;
  sent_at: string;
  channel_name: string | null;
  total: number;
}

const DEFAULT_TRANSCRIPT_LIMIT = 200;
const MAX_TRANSCRIPT_LIMIT = 500;

interface TranscriptPage {
  rows: TranscriptRow[];
  total: number;
  offset: number;
  limit: number;
  clampedFrom: number | null;
}

function transcriptPaging(args: Record<string, unknown>): { limit: number; offset: number; clampedFrom: number | null } {
  const asked = typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : null;
  const limit =
    asked === null ? DEFAULT_TRANSCRIPT_LIMIT : Math.min(Math.max(1, Math.floor(asked)), MAX_TRANSCRIPT_LIMIT);
  const offset =
    typeof args.offset === 'number' && Number.isFinite(args.offset)
      ? Math.min(Math.max(0, Math.floor(args.offset)), Number.MAX_SAFE_INTEGER)
      : 0;
  return { limit, offset, clampedFrom: asked !== null && asked > MAX_TRANSCRIPT_LIMIT ? asked : null };
}

const MESSAGE_KEY_SQL =
  "platform_id, thread_id, sent_at, CASE WHEN sender_id IS NULL THEN NULL ELSE substr(sender_id, instr(sender_id, ':') + 1) END, text";

/**
 * One page of a thread, oldest first, one row per message. Every workgroup sibling archives its own copy of a
 * message (under its own channel_type, sender_id prefixed with that adapter), so rows are grouped on the host's
 * archive message key: platform, thread, sent_at, sender without its adapter prefix, text. Without that, a thread
 * read by three siblings returns each message three times and the page limit covers a third of the thread.
 */
function readTranscriptPage(
  db: Database,
  where: string,
  params: Array<string | null>,
  paging: { limit: number; offset: number; clampedFrom: number | null },
): TranscriptPage {
  const rows = db
    .prepare(
      `WITH messages AS (
         SELECT MIN(id) AS first_id, MIN(role) AS role, MAX(sender_name) AS sender_name, text, sent_at,
                MAX(channel_name) AS channel_name
         FROM messages_archive
         WHERE ${where}
         GROUP BY ${MESSAGE_KEY_SQL}
       )
       SELECT role, sender_name, text, sent_at, channel_name, COUNT(*) OVER () AS total
       FROM messages
       ORDER BY sent_at ASC, first_id ASC
       LIMIT ? OFFSET ?`,
    )
    .all(...params, paging.limit, paging.offset) as TranscriptRow[];
  const total =
    rows[0]?.total ??
    (
      db
        .prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM messages_archive WHERE ${where} GROUP BY ${MESSAGE_KEY_SQL})`)
        .get(...params) as { n: number }
    ).n;
  return { rows, total, ...paging };
}

/**
 * The first line carries the completeness verdict because a long transcript can exceed the caller's tool-result
 * limit and be saved to a file, where a trailing notice is the part least likely to be read.
 */
function transcriptHeader(label: string, page: TranscriptPage, repeat: string): string {
  const { rows, total, offset, limit, clampedFrom } = page;
  if (offset === 0 && rows.length === total) return `${label} (${total} message(s)):`;
  const clamp = clampedFrom === null ? '' : ` limit ${clampedFrom} is above the maximum of ${MAX_TRANSCRIPT_LIMIT}; used ${limit}.`;
  if (rows.length === 0) {
    return `${label}: INCOMPLETE — offset ${offset} is past the end; the thread has ${total} message(s). Read from offset=0.${clamp}`;
  }
  const oldest = rows[0];
  const newest = rows[rows.length - 1];
  const first = offset + 1;
  const last = offset + rows.length;
  const after = total - last;
  const parts = [
    `${label}: INCOMPLETE — messages ${first}-${last} of ${total}, oldest first, ${oldest?.sent_at} to ${newest?.sent_at}.`,
  ];
  if (offset > 0) parts.push(`${offset} earlier message(s) not shown (offset=0 reads from the start).`);
  if (after > 0) {
    parts.push(
      `${after} later message(s) not shown. Call ${repeat} and offset=${last} for the next page` +
        (after > limit ? `, or offset=${total - limit} for the newest ${limit}.` : '.'),
    );
  }
  return `${parts.join(' ')}${clamp}`;
}

function renderTranscriptPage(label: string, page: TranscriptPage, repeat = 'again with the same arguments'): string {
  if (page.total === 0) return 'No archived messages found.';
  const header = transcriptHeader(label, page, repeat);
  if (page.rows.length === 0) return header;
  const transcript = page.rows.map((r) => `[${r.sent_at}] ${r.sender_name ?? r.role}: ${r.text}`).join('\n');
  return `${header}\n\n${transcript}`;
}

function parseSlackUrl(url: string): { channel: string; ts: string; threadTs?: string } | null {
  // https://<workspace>.slack.com/archives/<channel_id>/p<ts_without_dot>?thread_ts=<thread_ts>
  const m = url.match(/slack\.com\/archives\/([A-Z0-9]+)\/p(\d{10})(\d+)(?:\?.*)?$/);
  if (!m) return null;
  const [, channel, sec, frac] = m;
  const ts = `${sec}.${frac}`;
  const threadTsMatch = url.match(/[?&]thread_ts=([0-9.]+)/);
  return { channel, ts, threadTs: threadTsMatch ? threadTsMatch[1] : undefined };
}

/** A Discord thread is itself a channel, so `channel` can be a thread's id. A thread opened on a message has its id. */
function parseDiscordUrl(url: string): { guild: string; channel: string; message?: string } | null {
  const m = url.match(/discord(?:app)?\.com\/channels\/(\d+)\/(\d+)(?:\/(\d+))?/);
  if (!m) return null;
  const [, guild, channel, message] = m;
  return { guild, channel, message };
}

export const resolveThreadLinkTool: McpToolDefinition = {
  tool: {
    name: 'resolve_thread_link',
    description:
      'Load the messages from a pasted Slack or Discord thread link. Returns the thread as a transcript (sender, text, timestamp). Use when the user pastes a URL and asks to "reference this thread".',
    inputSchema: {
      type: 'object' as const,
      properties: {
        url: { type: 'string', description: 'Slack or Discord message/thread URL.' },
        limit: { type: 'number', description: 'Max messages to return (default 200, max 500).' },
        offset: { type: 'number', description: 'Messages to skip from the oldest, to read the next page (default 0).' },
      },
      required: ['url'],
    },
  },
  handler: async (args: Record<string, unknown>) => {
    const url = typeof args.url === 'string' ? args.url : '';
    const paging = transcriptPaging(args);
    if (!url.trim()) return err('url is required');

    const db = getDb();
    if (!db) return err('archive database not mounted');

    // The channel type can carry a suffix: 'slack-<workspace>', 'discord-<agent>'.
    let where: string;
    let params: string[];
    const slack = parseSlackUrl(url);
    const discord = parseDiscordUrl(url);
    if (slack) {
      where = "channel_type LIKE 'slack%' AND platform_id = ? AND thread_id = ?";
      params = [`slack:${slack.channel}`, `slack:${slack.channel}:${slack.threadTs ?? slack.ts}`];
    } else if (discord) {
      where = "channel_type LIKE 'discord%' AND (thread_id LIKE ? OR thread_id = ?)";
      params = [
        `discord:${discord.guild}:%:${discord.channel}`,
        `discord:${discord.guild}:${discord.channel}:${discord.message}`,
      ];
    } else {
      return err('Could not parse URL — only Slack and Discord thread links are supported.');
    }

    let page: TranscriptPage;
    try {
      page = readTranscriptPage(db, where, params, paging);
    } catch (e) {
      return err(`lookup failed: ${e instanceof Error ? e.message : String(e)}`);
    }

    if (page.total === 0) return ok('No archived messages found for that link.');

    const channelName = page.rows.find((r) => r.channel_name)?.channel_name ?? null;
    return ok(renderTranscriptPage(channelName ? `Thread transcript from #${channelName}` : 'Thread transcript', page));
  },
};

/**
 * Resolve the channel to read plus the default `thread_id`: for the session's own channel that is the session's
 * thread, never "most recent thread" (which can be a sibling thread and yields cross-thread answers).
 */
function resolveRouting(args: {
  channel?: unknown;
  channel_type?: unknown;
  platform_id?: unknown;
}):
  | { channelType: string; platformId: string; channelName: string | null; sessionThreadId: string | null }
  | string {
  let sessionRouting: { channel_type: string | null; platform_id: string | null; thread_id: string | null } = {
    channel_type: null,
    platform_id: null,
    thread_id: null,
  };
  try {
    sessionRouting = getSessionRouting();
  } catch {
    // best-effort — session routing is only used to default thread_id
  }
  const sessionThreadIdForChannel = (ct: string, pid: string): string | null =>
    sessionRouting.channel_type === ct && sessionRouting.platform_id === pid ? sessionRouting.thread_id : null;

  const channelName = typeof args.channel === 'string' ? args.channel.trim() : '';
  if (channelName) {
    const dest = findByName(channelName);
    if (!dest) return `destination ${JSON.stringify(channelName)} not found in this session's map`;
    if (dest.type !== 'channel' || !dest.channelType || !dest.platformId) {
      return `destination ${JSON.stringify(channelName)} is not a channel (type=${dest.type})`;
    }
    return {
      channelType: dest.channelType,
      platformId: dest.platformId,
      channelName: dest.displayName,
      sessionThreadId: sessionThreadIdForChannel(dest.channelType, dest.platformId),
    };
  }
  const ct = typeof args.channel_type === 'string' ? args.channel_type : '';
  const pid = typeof args.platform_id === 'string' ? args.platform_id : '';
  if (ct && pid) {
    return {
      channelType: ct,
      platformId: pid,
      channelName: null,
      sessionThreadId: sessionThreadIdForChannel(ct, pid),
    };
  }
  if (!sessionRouting.channel_type || !sessionRouting.platform_id) {
    return 'no channel/channel_type+platform_id provided and session routing unavailable';
  }
  return {
    channelType: sessionRouting.channel_type,
    platformId: sessionRouting.platform_id,
    channelName: null,
    sessionThreadId: sessionRouting.thread_id,
  };
}

export const readThreadTool: McpToolDefinition = {
  tool: {
    name: 'read_thread',
    description:
      'Read the archived transcript of a thread. Designed for cross-thread lookups ("what did we decide in #other-channel", "pull up the thread about Y") AND for recovering deep context inside the current thread when recent history isn\'t enough. When `thread_id` is omitted the tool returns the single most recent thread in the resolved channel — and refuses if the resolved channel is the same as the current session, because "most recent" is unreliable in busy channels (it could pick a sibling thread). To read the current thread, pass `thread_id` explicitly. Returns at most `limit` messages, oldest first; when the thread holds more, the first line starts INCOMPLETE and names the `offset` that reads the next page.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        channel: { type: 'string', description: 'Destination name from the agent\'s destinations map.' },
        channel_type: { type: 'string', description: 'Raw channel_type (e.g. "slack", "discord"). Used with platform_id.' },
        platform_id: { type: 'string', description: 'Raw platform id. Used with channel_type.' },
        thread_id: { type: 'string', description: 'Specific thread id to load. If omitted, loads the most recent thread in the channel — refused when that channel is the current session\'s channel (pass thread_id explicitly).' },
        limit: { type: 'number', description: 'Max messages to return (default 200, max 500).' },
        offset: { type: 'number', description: 'Messages to skip from the oldest, to read the next page (default 0).' },
      },
    },
  },
  handler: async (args: Record<string, unknown>) => {
    const routing = resolveRouting(args);
    if (typeof routing === 'string') return err(routing);
    const threadId = typeof args.thread_id === 'string' && args.thread_id.trim() ? args.thread_id.trim() : null;
    const paging = transcriptPaging(args);

    const db = getDb();
    if (!db) return err('archive database not mounted');

    // Refuse the current channel's "most recent thread" fallback, which can silently pick a sibling thread. An
    // explicit thread_id is allowed, including the current one.
    if (!threadId && routing.sessionThreadId) {
      return err(
        'no thread_id provided and the resolved channel matches the current session — ' +
          'pass thread_id explicitly (use the current session\'s thread_id to read this thread\'s archive)',
      );
    }

    // Pooled conversations read every sibling's copy (see isPooled); anything
    // else reads exactly its own channel_type.
    const pooled = isPooled(routing.channelType, routing.platformId);
    const family = pooled ? channelFamily(routing.channelType) : routing.channelType;
    const familyLike = pooled ? `${family}-%` : null; // LIKE NULL never matches

    let resolvedThreadId = threadId;
    if (!resolvedThreadId) {
      try {
        const latest = db
          .prepare(
            `SELECT thread_id FROM messages_archive
             WHERE (channel_type = ? OR channel_type LIKE ?) AND platform_id = ?
             ORDER BY sent_at DESC LIMIT 1`,
          )
          .get(family, familyLike, routing.platformId) as { thread_id: string | null } | undefined;
        resolvedThreadId = latest?.thread_id ?? null;
      } catch (e) {
        return err(`thread lookup failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    let page: TranscriptPage;
    try {
      page = readTranscriptPage(
        db,
        '(channel_type = ? OR channel_type LIKE ?) AND platform_id = ? AND (thread_id = ? OR (thread_id IS NULL AND ? IS NULL))',
        [family, familyLike, routing.platformId, resolvedThreadId, resolvedThreadId],
        paging,
      );
    } catch (e) {
      return err(`lookup failed: ${e instanceof Error ? e.message : String(e)}`);
    }

    const channelLabel = routing.channelName ?? `${routing.channelType}:${routing.platformId}`;
    const threadLabel = resolvedThreadId ? ` thread=${resolvedThreadId}` : '';
    // A thread picked as the channel's most recent can change between calls, so the next page names it.
    const repeat =
      threadId || !resolvedThreadId
        ? undefined
        : `read_thread with channel_type="${routing.channelType}", platform_id="${routing.platformId}", thread_id="${resolvedThreadId}", limit=${paging.limit}`;
    return ok(renderTranscriptPage(`Thread transcript from ${channelLabel}${threadLabel}`, page, repeat));
  },
};

const readThreadByKeyTool: McpToolDefinition = {
  tool: {
    name: 'read_thread_by_key',
    description:
      'Read the most recent archived thread in another named channel. ONLY call this when the user explicitly asks to review the most recent conversation in a DIFFERENT channel (e.g. "catch me up on #eng-ops"). Do NOT call this to recover context for the thread you are currently in — for that, use `read_current_thread`.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        key: { type: 'string', description: 'Destination name (key) from the destinations map.' },
        limit: { type: 'number', description: 'Max messages to return (default 200, max 500).' },
        offset: { type: 'number', description: 'Messages to skip from the oldest, to read the next page (default 0).' },
      },
      required: ['key'],
    },
  },
  handler: async (args: Record<string, unknown>) => {
    const key = typeof args.key === 'string' ? args.key.trim() : '';
    if (!key) return err('key is required');
    return readThreadTool.handler({ channel: key, limit: args.limit, offset: args.offset });
  },
};

const readCurrentThreadTool: McpToolDefinition = {
  tool: {
    name: 'read_current_thread',
    description:
      'Read the archived transcript of the THREAD YOU ARE IN. Use when the user asks you to review history beyond what you already have in context — e.g. after a session reset, after compaction, or when they reference messages from earlier in the same conversation that you no longer remember. Pulls from the host-maintained archive (host writes every chat in/out), so it contains the full thread regardless of how the SDK\'s session state evolved.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        limit: { type: 'number', description: 'Max messages to return (default 200, max 500).' },
        offset: { type: 'number', description: 'Messages to skip from the oldest, to read the next page (default 0).' },
      },
    },
  },
  handler: async (args: Record<string, unknown>) => {
    let session: { channel_type: string | null; platform_id: string | null; thread_id: string | null };
    try {
      session = getSessionRouting();
    } catch (e) {
      return err(`session routing unavailable: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!session.channel_type || !session.platform_id) {
      return err('session routing unavailable — no current thread to read');
    }
    if (!session.thread_id) {
      return err(
        'this session has no thread_id (the channel adapter does not use threads) — there is no separate thread archive to read',
      );
    }
    return readThreadTool.handler({
      channel_type: session.channel_type,
      platform_id: session.platform_id,
      thread_id: session.thread_id,
      limit: args.limit,
      offset: args.offset,
    });
  },
};

const threadSearchTools: McpToolDefinition[] = [
  searchThreadsTool,
  resolveThreadLinkTool,
  readThreadTool,
  readThreadByKeyTool,
  readCurrentThreadTool,
];

registerTools(threadSearchTools);
