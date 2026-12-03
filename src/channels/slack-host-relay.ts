/**
 * The mark on a post the host makes in a person's Slack name: a block id with this prefix. Slack gives every block a
 * person composes an id of its own choosing, so a message carrying the prefix is the host's post, never that person's
 * words; the inbound path, thread history and quoted links all drop it on that mark alone.
 */
import { blockIdsOf } from '../slack-user-api.js';
import { splitForLimit } from './chat-sdk-bridge.js';

const HOST_RELAY_BLOCK_PREFIX = 'nanoclaw-host-relay-';

/** Slack's limit on a section block's text. */
const SECTION_TEXT_MAX = 3000;

/** `text` as section blocks, each carrying the mark; `nonce` keeps the ids unique per message, as Slack asks. */
export function hostRelayBlocks(text: string, nonce: string): Array<Record<string, unknown>> {
  return splitForLimit(text, SECTION_TEXT_MAX).map((part, i) => ({
    type: 'section',
    block_id: `${HOST_RELAY_BLOCK_PREFIX}${nonce}-${i}`,
    text: { type: 'mrkdwn', text: part },
  }));
}

export function hasHostRelayMark(blockIds: readonly string[] | undefined): boolean {
  return blockIds?.some((id) => id.startsWith(HOST_RELAY_BLOCK_PREFIX)) === true;
}

/** Whether a raw Slack message, as an event or a history row carries it, is a host post in a person's name. */
export function isSlackHostRelay(raw: unknown): boolean {
  return hasHostRelayMark(blockIdsOf((raw as { blocks?: unknown } | null | undefined)?.blocks));
}
