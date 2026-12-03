import { onOutboundDelivered, type DeliveredOutbound } from '../../delivery-events.js';
import { log } from '../../log.js';
import { scrubSecrets } from '../../secret-scrubber.js';
import { readSessionInbound, readSessionOutbound } from '../mailbox/index.js';
import type { MessageFeedRow } from '../mailbox/ops/reads.js';
import type { CallRoute } from './registry.js';

const POLL_MS = 500;
const BATCH = 200;

export type FeedEvent =
  | { type: 'inbound'; sender: string; text: string; bot: boolean }
  | { type: 'progress'; text: string; inReplyTo: string | null }
  | { type: 'reply'; text: string; inReplyTo: string | null }
  | { type: 'turn-end' };

interface FeedContent {
  text?: unknown;
  sender?: unknown;
  senderId?: unknown;
  origin?: unknown;
  author?: { fullName?: unknown; userName?: unknown; isBot?: unknown };
  reporting?: { purpose?: unknown };
}

function parse(content: string): FeedContent | null {
  try {
    const parsed = JSON.parse(scrubSecrets(content)) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as FeedContent) : null;
  } catch {
    return null;
  }
}

const sameRoute = (
  at: { channelType: string | null; platformId: string | null; threadId: string | null },
  route: CallRoute,
) => at.channelType === route.channelType && at.platformId === route.platformId && at.threadId === route.threadId;

const rowRoute = (row: MessageFeedRow) => ({
  channelType: row.channel_type,
  platformId: row.platform_id,
  threadId: row.thread_id ?? null,
});

/**
 * The agent's step labels. `work_log` is not progress: it holds the turn's whole suppressed output, including text
 * meant for other destinations.
 */
function progressEvent(row: MessageFeedRow, route: CallRoute): FeedEvent | null {
  if (row.kind !== 'status') return null;
  const content = parse(row.content);
  if (!content || content.reporting?.purpose === 'liveness') return null;
  const text = typeof content.text === 'string' ? content.text.trim() : '';
  if (!text || !sameRoute(rowRoute(row), route)) return null;
  return { type: 'progress', text, inReplyTo: row.in_reply_to };
}

function inboundEvent(row: MessageFeedRow, route: CallRoute, ownIdPrefix: string): FeedEvent | null {
  if ((row.kind !== 'chat' && row.kind !== 'chat-sdk') || row.id.startsWith(ownIdPrefix)) return null;
  if (!sameRoute(rowRoute(row), route)) return null;
  const content = parse(row.content);
  if (!content || content.origin === 'host' || content.sender === 'system' || content.senderId === 'system')
    return null;
  const text = typeof content.text === 'string' ? content.text.trim() : '';
  if (!text) return null;
  const name = [content.sender, content.author?.fullName, content.author?.userName].find(
    (v): v is string => typeof v === 'string' && v.length > 0,
  );
  return { type: 'inbound', sender: name ?? 'Someone', text, bot: content.author?.isBot === true };
}

/**
 * What delivery posted is what the caller hears; delivery has already scrubbed, rewritten and placed it. A post the
 * call wrote itself, under its own ids, the voice was already told about.
 */
function deliveredEvent(
  event: DeliveredOutbound,
  sessionId: string,
  route: CallRoute,
  ownIdPrefix: string,
): FeedEvent | null {
  if (event.sessionId !== sessionId || event.outboundId.startsWith(ownIdPrefix)) return null;
  if (event.action !== undefined) return event.action === 'turn_end' ? { type: 'turn-end' } : null;
  const text = event.post?.text.trim();
  if (!text || !sameRoute(event.post!, route)) return null;
  return { type: 'reply', text, inReplyTo: event.inReplyTo };
}

/** A message in the call's thread, as the app's thread history shows it. */
export interface ThreadLine {
  speaker: string;
  text: string;
}

async function threadSoFar(location: FeedLocation, route: CallRoute): Promise<ThreadLine[]> {
  // Imported when read: the mobile reader reaches back into this module through the voice-call service.
  const { threadAsShown } = await import('../mobile/thread-messages.js');
  const shown = await threadAsShown({
    platformId: route.platformId,
    threadId: route.threadId,
    agents: [
      {
        sessionId: location.sessionId,
        agentGroupId: location.agentGroupId,
        channelType: route.channelType,
        name: location.agentName,
      },
    ],
    dm: false,
    starter: null,
    taskThreadStarters: [],
  });
  return shown.map(({ speaker, text }) => ({ speaker, text }));
}

interface FeedLocation {
  agentGroupId: string;
  sessionId: string;
  /** The name the agent's own posts show under. */
  agentName: string;
  dataDir?: string;
}

export interface SessionFeed {
  /** The thread before the call, oldest first; empty when it cannot be read. */
  recent: Promise<ThreadLine[]>;
  close(): void;
}

/**
 * Follows the call's session: the agent's replies and turn ends as delivery posts them, its progress as the runner
 * writes it, and people's messages as the host routes them in. Reports only what happens after it starts.
 */
export function followSessionFeed(
  location: FeedLocation,
  route: CallRoute,
  ownIdPrefix: string,
  onEvent: (event: FeedEvent) => void,
): SessionFeed {
  const read = (afterOut: number | null, afterIn: number | null, limit: number) => ({
    out: readSessionOutbound(location, (db) => db.listOutboundFeed(afterOut, limit)) ?? [],
    in: readSessionInbound(location, (db) => db.listInboundFeed(afterIn, limit)) ?? [],
  });

  const recent = threadSoFar(location, route).catch((err: unknown) => {
    log.warn('Voice call: thread history read failed', { sessionId: location.sessionId, err });
    return [];
  });
  let lastOut = 0;
  let lastIn = 0;
  try {
    const rows = read(null, null, 1);
    lastOut = rows.out[0]?.seq ?? 0;
    lastIn = rows.in[0]?.seq ?? 0;
  } catch (err) {
    log.warn('Voice call: session read failed at start', { sessionId: location.sessionId, err });
  }

  let closed = false;
  const stopDelivered = onOutboundDelivered((delivered) => {
    if (closed) return;
    const event = deliveredEvent(delivered, location.sessionId, route, ownIdPrefix);
    if (event) onEvent(event);
  });
  const poll = () => {
    if (closed) return;
    try {
      const rows = read(lastOut, lastIn, BATCH);
      const events = [
        ...rows.out.map((r) => ({ seq: r.seq, event: progressEvent(r, route) })),
        ...rows.in.map((r) => ({ seq: r.seq, event: inboundEvent(r, route, ownIdPrefix) })),
      ].sort((a, b) => a.seq - b.seq);
      for (const r of rows.out) lastOut = Math.max(lastOut, r.seq);
      for (const r of rows.in) lastIn = Math.max(lastIn, r.seq);
      for (const { event } of events) if (event) onEvent(event);
    } catch (err) {
      log.warn('Voice call: session read failed', { sessionId: location.sessionId, err });
    }
  };
  const timer = setInterval(poll, POLL_MS);
  timer.unref();
  return {
    recent,
    close() {
      closed = true;
      stopDelivered();
      clearInterval(timer);
    },
  };
}
