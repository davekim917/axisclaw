/**
 * Slack message shares (a forwarded or unfurled message) carry the shared message's text, author, time and blocks. Each
 * is decided once here, before anything reads the link: a host post in a person's name, or a share whose blocks are
 * missing so that cannot be ruled out, is removed; any other share stays, attributed and never fetched, since a fetch
 * fails for a conversation the bot is not in. Its text and attribution come from the one attachment that passed, never
 * from the adapter's preview, which a cached later unfurl can replace. A message permalink with no share in the event
 * keeps only its URL and fetch, for the same reason.
 */
import type { LinkPreview } from 'chat';

import { blockIdsOf } from '../slack-user-api.js';
import type { ForwardedShare, InboundLinkScreen } from './chat-sdk-bridge.js';
import { hasHostRelayMark } from './slack-host-relay.js';

type Attachment = Record<string, unknown>;
type ScreenedLink = LinkPreview & { forwarded?: ForwardedShare };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const nonEmpty = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value : undefined;

/** The message a permalink names, whatever its scheme, query (`thread_ts`, `cid`) or a trailing slash. */
function permalinkOf(url: unknown): { key: string; ts: string } | undefined {
  if (typeof url !== 'string' || !URL.canParse(url)) return undefined;
  const { protocol, hostname, pathname } = new URL(url);
  if (protocol !== 'https:' && protocol !== 'http:') return undefined;
  if (hostname !== 'slack.com' && !hostname.endsWith('.slack.com')) return undefined;
  const match = /^\/archives\/([A-Z0-9]+)\/p(\d{7,})\/?$/.exec(pathname);
  if (!match) return undefined;
  const [, channel, digits] = match;
  return { key: `${channel}/${digits}`, ts: `${digits.slice(0, -6)}.${digits.slice(-6)}` };
}

/** Block ids of the shared original, from the share's `blocks` and `message_blocks`; null when it carries none. */
function originalBlockIds(attachment: Attachment): string[] | null {
  const wrapped = Array.isArray(attachment.message_blocks) ? attachment.message_blocks : [];
  const sets = [
    attachment.blocks,
    ...wrapped.map((entry) => (isRecord(entry) && isRecord(entry.message) ? entry.message.blocks : undefined)),
  ].filter((blocks): blocks is unknown[] => Array.isArray(blocks) && blocks.length > 0);
  return sets.length > 0 ? sets.flatMap((blocks) => blockIdsOf(blocks)) : null;
}

const shareText = (attachment: Attachment): string | undefined =>
  nonEmpty(attachment.text) ?? nonEmpty(attachment.fallback);

/**
 * The one attachment a share is taken from: its own blocks clear it, its `ts` is the permalink's message and it has
 * text to render.
 */
function clearedSource(attachments: Attachment[], ts: string): Attachment | undefined {
  const verdicts = attachments.map(originalBlockIds);
  if (verdicts.some((ids) => ids !== null && hasHostRelayMark(ids))) return undefined;
  return attachments.find(
    (attachment, i) => verdicts[i] !== null && nonEmpty(attachment.ts) === ts && shareText(attachment) !== undefined,
  );
}

function forwardedFrom(url: string, source: Attachment): ScreenedLink {
  const text = shareText(source);
  const author = nonEmpty(source.author_name);
  const authorId = nonEmpty(source.author_id);
  return {
    url,
    ...(text ? { description: text } : {}),
    forwarded: {
      ...(author ? { author } : {}),
      ...(authorId ? { authorId } : {}),
      postedAt: new Date(Number(source.ts) * 1000).toISOString(),
    },
  };
}

export const screenSlackShares: InboundLinkScreen = (links, raw) => {
  const shares = new Map<string, Attachment[]>();
  for (const attachment of Array.isArray(raw.attachments) ? raw.attachments : []) {
    if (!isRecord(attachment) || (attachment.is_share !== true && attachment.is_msg_unfurl !== true)) continue;
    const permalink = permalinkOf(nonEmpty(attachment.from_url) ?? nonEmpty(attachment.original_url));
    if (permalink) shares.set(permalink.key, [...(shares.get(permalink.key) ?? []), attachment]);
  }
  const emitted = new Set<string>();
  return links.flatMap((link): ScreenedLink[] => {
    const { fetchMessage: _fetch, ...plain } = link as LinkPreview & { fetchMessage?: unknown };
    const permalink = permalinkOf(link.url);
    // The adapter's own matcher also takes a lookalike such as `https://example.org?next=x.slack.com/archives/…`.
    if (!permalink) return [plain];
    const attachments = shares.get(permalink.key);
    if (!attachments) {
      const { title: _title, description: _description, imageUrl: _image, siteName: _site, ...bare } = link;
      return [bare];
    }
    if (emitted.has(permalink.key)) return [];
    emitted.add(permalink.key);
    const source = clearedSource(attachments, permalink.ts);
    return source ? [forwardedFrom(link.url, source)] : [];
  });
};
