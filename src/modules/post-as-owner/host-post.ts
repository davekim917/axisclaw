/**
 * A post the host makes in the owner's Slack name, through the owner-posting writer. Slack delivers it back as a
 * message from the owner, so every post carries the host-relay mark (`src/channels/slack-host-relay.ts`), on which the
 * inbound path, thread history and quoted links drop it: words the host posts as the owner were never the owner's.
 */
import { randomUUID } from 'crypto';

import { hasHostRelayMark, hostRelayBlocks } from '../../channels/slack-host-relay.js';
import { getAgentGroup } from '../../db/agent-groups.js';
import { recordHostOwnerRelay } from '../../db/host-owner-relays.js';
import { log } from '../../log.js';
import { MISSING_SCOPE, NO_ANSWER } from '../../slack-user-api.js';
import { isChannelVariant } from '../../types.js';
import { ownerApiFor, ownerPostingIdentity } from './owner-api.js';

export type HostOwnerPostOutcome =
  | { outcome: 'posted'; ts: string }
  /** No owner identity here (not Slack, no workgroup, no vaulted token): the caller posts its own way, unremarked. */
  | { outcome: 'unavailable' }
  /** Nothing in the owner's name is left standing. */
  | { outcome: 'failed'; reason: string }
  /** Slack did not answer: it may have posted, marked. */
  | { outcome: 'unknown'; reason: string };

const CHANNEL_RE = /^[CDG][A-Z0-9]{6,}$/;
const TS_RE = /^\d{9,11}\.\d{6}$/;

/**
 * Set when Slack stored an owner post without the mark: nothing could tell its copy from the owner's own words, so no
 * further post goes out in the owner's name until the host restarts.
 */
let unmarkedStop: string | null = null;

const isSlack = (channelType: string) => channelType === 'slack' || isChannelVariant(channelType, 'slack');

/** Posts `text` as the owner into a Slack thread of the agent group's workgroup. */
export async function postAsOwnerFromHost(input: {
  agentGroupId: string;
  channelType: string;
  platformId: string;
  threadId: string;
  text: string;
}): Promise<HostOwnerPostOutcome> {
  if (!isSlack(input.channelType)) return { outcome: 'unavailable' };
  if (unmarkedStop) return { outcome: 'failed', reason: unmarkedStop };
  const workgroupId = (await getAgentGroup(input.agentGroupId))?.workgroup_id;
  let agent: string | null;
  try {
    agent = await ownerPostingIdentity(workgroupId);
    // eslint-disable-next-line no-catch-all/no-catch-all -- an unreadable vault posts nothing as the owner; the caller is told why
  } catch (err) {
    return {
      outcome: 'failed',
      reason: `the vault could not be read (${err instanceof Error ? err.message : String(err)})`,
    };
  }
  if (!agent) return { outcome: 'unavailable' };

  const channel = input.platformId.startsWith('slack:') ? input.platformId.slice('slack:'.length) : '';
  const threadTs = input.threadId.startsWith(`${input.platformId}:`)
    ? input.threadId.slice(input.platformId.length + 1)
    : '';
  if (!CHANNEL_RE.test(channel) || !TS_RE.test(threadTs)) {
    return { outcome: 'failed', reason: `not a Slack thread address (${input.platformId}, ${input.threadId})` };
  }

  const api = await ownerApiFor(agent);
  // The owner client lets an edit through when its token cannot read the conversation and no relay record names the
  // message; a send Slack never answers goes unrecorded, so none is made where the token cannot read.
  const readable = await api.messageBlockIds(channel, threadTs);
  if (!readable.ok && readable.error === MISSING_SCOPE) {
    log.info('Owner relay goes out as the bot: the owner token cannot read this conversation', {
      threadId: input.threadId,
    });
    return { outcome: 'unavailable' };
  }
  if (!readable.ok) return { outcome: 'failed', reason: `the thread could not be read first (${readable.error})` };
  // Again after the last await: a concurrent post may have tripped the stop while this one waited.
  if (unmarkedStop) return { outcome: 'failed', reason: unmarkedStop };
  let sent;
  try {
    sent = await api.postMessage(channel, input.text, threadTs, hostRelayBlocks(input.text, randomUUID()));
    // eslint-disable-next-line no-catch-all/no-catch-all -- a send that threw may have reached Slack, so it is unknown, never retried
  } catch (err) {
    return { outcome: 'unknown', reason: `the send threw (${err instanceof Error ? err.message : String(err)})` };
  }
  if (!sent.ok) {
    if (sent.error === NO_ANSWER) return { outcome: 'unknown', reason: 'Slack did not answer' };
    return { outcome: 'failed', reason: sent.local ? sent.error! : `Slack refused it (${sent.error})` };
  }
  if (!sent.ts) return { outcome: 'unknown', reason: 'Slack answered without the message ts' };
  if (hasHostRelayMark(sent.blockIds)) {
    const ts = sent.ts;
    await recordHostOwnerRelay(agent, channel, ts).catch((err: unknown) =>
      log.error('Owner relay not recorded: an edit through a token that cannot read its channel would not be refused', {
        threadId: input.threadId,
        ts,
        err,
      }),
    );
    log.info('Posted as the owner from the host', { threadId: input.threadId, ts });
    return { outcome: 'posted', ts };
  }

  // Before any await: a concurrent post resuming in between would pass the stop.
  unmarkedStop = 'Slack stored an earlier owner post without its host-relay mark; owner posts are off until restart';
  const removed = await api.deleteMessage(channel, sent.ts).catch((err: unknown) => ({
    ok: false as const,
    error: err instanceof Error ? err.message : String(err),
  }));
  log.error('Owner post stored without its host-relay mark: deleted it and stopped owner posts', {
    threadId: input.threadId,
    ts: sent.ts,
    deleted: removed.ok,
    ...(removed.ok ? {} : { deleteError: removed.error }),
  });
  return {
    outcome: 'failed',
    reason: removed.ok
      ? 'Slack stored it without its host-relay mark, so it was deleted'
      : `Slack stored it without its host-relay mark, and deleting it failed (${removed.error})`,
  };
}

export function _resetHostOwnerPostsForTest(): void {
  unmarkedStop = null;
}
