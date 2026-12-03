import { getChannelAdapter } from './channels/channel-registry.js';
import { getDb } from './db/connection.js';

export const UNKNOWN_CHANNEL_KEY = 'unknown';

/**
 * Discord's middle segment is the guild, not the channel: keying on it would collapse every Discord channel into one
 * bucket.
 */
const EXTRA_SEGMENT_PLATFORMS: Record<string, number> = { discord: 3 };

/** Deepest channel key we will ever consider (Discord threads carry four segments). */
const MAX_KEY_SEGMENTS = 4;

/**
 * The channel key of a thread id: the longest prefix that is a wired `messaging_groups.platform_id` in `known` wins.
 * Never throws; an unreadable id goes to the shared UNKNOWN_CHANNEL_KEY bucket, never a per-row singleton.
 */
export function threadChannelKey(threadId: string | null | undefined, known?: ReadonlySet<string>): string {
  if (typeof threadId !== 'string') return UNKNOWN_CHANNEL_KEY;
  const segments = threadId.trim().split(':');
  const platform = segments[0];
  if (!platform || segments.length < 2 || !segments[1]) return UNKNOWN_CHANNEL_KEY;

  if (known) {
    for (let n = Math.min(segments.length, MAX_KEY_SEGMENTS); n >= 2; n--) {
      const candidate = segments.slice(0, n).join(':');
      if (known.has(candidate)) return candidate;
    }
  }

  const want = EXTRA_SEGMENT_PLATFORMS[platform] ?? 2;
  const depth = Math.min(want, segments.length);
  // A `discord:<guild>` with no channel segment is not a channel key; fall back
  // rather than emit a guild id that would swallow the whole server.
  if (depth < want && want > 2) return UNKNOWN_CHANNEL_KEY;
  const key = segments.slice(0, depth).join(':');
  return segments[depth - 1] ? key : UNKNOWN_CHANNEL_KEY;
}

/**
 * The thread's `messaging_groups.platform_id`. A two-segment slice would yield the GUILD for Discord
 * (`discord:<guild>:<channel>`) and match nothing, so the wired platform ids decide.
 */
export async function threadPlatformId(threadId: string): Promise<string> {
  let known: Set<string> | undefined;
  try {
    const rows = await getDb().all<{ platform_id: string }>('SELECT DISTINCT platform_id FROM messaging_groups');
    known = new Set(rows.map((r) => r.platform_id));
  } catch {
    // No DB (early boot, unit tests) — the parser's own segment rule stands in.
  }
  return threadChannelKey(threadId, known);
}

/**
 * Channel types that could own this thread, best first. The thread id prefix is the bare platform, which is an
 * adapter key only in a single-workspace install; per-workspace types (`slack-acme`, …) are looked up via
 * `messaging_groups`, with the bare prefix as the last candidate. Rows for one `platform_id` are one workspace, so
 * which sibling type wins does not change the link.
 */
async function threadChannelTypes(threadId: string): Promise<string[]> {
  const prefix = threadId.split(':')[0] ?? '';
  try {
    const rows = await getDb().all<{ channel_type: string }>(
      `SELECT DISTINCT channel_type FROM messaging_groups WHERE platform_id = ? ORDER BY channel_type`,
      await threadPlatformId(threadId),
    );
    return [...rows.map((r) => r.channel_type), prefix];
  } catch {
    // No DB (early boot, unit tests) — the bare prefix is the only candidate.
    return [prefix];
  }
}

/** Permalink to a thread, or null when no online adapter can build one exactly. Never throws. */
export async function threadPermalink(threadId: string): Promise<string | null> {
  const platformId = await threadPlatformId(threadId);
  for (const channelType of await threadChannelTypes(threadId)) {
    try {
      const link = getChannelAdapter(channelType)?.permalink?.(platformId, threadId);
      if (link) return link;
    } catch {
      continue;
    }
  }
  return null;
}
