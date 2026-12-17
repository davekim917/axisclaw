/**
 * An approval card can be posted in more than one place: the card itself, and a copy in the DM of each person who can
 * answer it or in the workgroup's approvals channel. Only the host records a copy, so a click counts on the card or
 * on a recorded copy, never on a card an agent posted with the same approval id.
 */
import { appendPendingApprovalCardCopy, getPendingApproval } from '../../db/sessions.js';
import { getDeliveryAdapter, type ChannelDeliveryAdapter } from '../../delivery.js';
import { log } from '../../log.js';
import type { PendingApproval } from '../../types.js';

export interface ApprovalCardCopy {
  channel_type: string;
  platform_id: string;
  instance: string | null;
  platform_message_id: string;
  /** A copy in the workgroup's approvals channel, deleted rather than edited once the card resolves. */
  queue?: true;
}

function isCopy(raw: unknown): raw is ApprovalCardCopy {
  if (!raw || typeof raw !== 'object') return false;
  const c = raw as Record<string, unknown>;
  return (
    typeof c.channel_type === 'string' &&
    !!c.channel_type &&
    typeof c.platform_id === 'string' &&
    !!c.platform_id &&
    typeof c.platform_message_id === 'string' &&
    !!c.platform_message_id &&
    (c.instance === null || typeof c.instance === 'string') &&
    (c.queue === undefined || c.queue === true)
  );
}

function holdsCopyList(approval: Pick<PendingApproval, 'card_copies'>): boolean {
  try {
    return Array.isArray(JSON.parse(approval.card_copies ?? '[]'));
    // eslint-disable-next-line no-catch-all/no-catch-all -- a corrupt list is not a list
  } catch {
    return false;
  }
}

export function cardCopies(approval: Pick<PendingApproval, 'card_copies'>): ApprovalCardCopy[] {
  try {
    const parsed: unknown = JSON.parse(approval.card_copies ?? '[]');
    return Array.isArray(parsed) ? parsed.filter(isCopy) : [];
    // eslint-disable-next-line no-catch-all/no-catch-all -- a corrupt list names no copies, so none of their clicks count
  } catch {
    return [];
  }
}

/** The recorded copy a click was made on: same channel, same conversation, same message. */
export function clickedCopy(
  approval: Pick<PendingApproval, 'card_copies'>,
  click: { channelType: string; platformId: string; messageId?: string | null },
): ApprovalCardCopy | undefined {
  if (!click.platformId || !click.messageId) return undefined;
  return cardCopies(approval).find(
    (c) =>
      c.platform_id === click.platformId &&
      c.platform_message_id === click.messageId &&
      (c.channel_type === click.channelType || c.instance === click.channelType),
  );
}

/** Records one more copy of the card while it is open; false otherwise. Only card-pointer.ts records copies. */
export async function recordCardCopy(approvalId: string, copy: ApprovalCardCopy): Promise<boolean> {
  return appendPendingApprovalCardCopy(approvalId, JSON.stringify(copy));
}

const SETTLE_POLL_MS = 250;
const SETTLE_MAX_MS = 10_000;

/**
 * For a copy that landed while an answer held the card: records it whenever the card is open again within
 * SETTLE_MAX_MS (a choice whose answer could not be relayed goes back to pending, perhaps more than once), and returns
 * false once the card is gone, its stored list is not a list, or the deadline passes, so the copy is closed.
 */
export async function recordOnceSettled(approvalId: string, copy: ApprovalCardCopy): Promise<boolean> {
  const deadline = Date.now() + SETTLE_MAX_MS;
  for (;;) {
    const row = await getPendingApproval(approvalId);
    if (!row) return false;
    if (row.status === 'pending') {
      if (!holdsCopyList(row)) return false;
      if (await recordCardCopy(approvalId, copy)) return true;
    }
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MS));
  }
}

export interface CardPlace {
  channelType: string;
  platformId: string;
  threadId: string | null;
  messageId: string;
  instance: string;
  queue?: true;
}

export function copyPlace(copy: ApprovalCardCopy): CardPlace {
  return {
    channelType: copy.channel_type,
    platformId: copy.platform_id,
    threadId: null,
    messageId: copy.platform_message_id,
    instance: copy.instance ?? copy.channel_type,
    ...(copy.queue ? { queue: true as const } : {}),
  };
}

/**
 * Shows `newBody` with no buttons in one place. An approvals-channel copy is deleted instead, so that channel holds
 * only open cards; one that cannot be deleted is closed in place like any other. `outcome`, the part of `newBody`
 * after the card's own text, is what a card that keeps its layout when closed (Discord's) shows in place of its buttons.
 */
/** Slack's `message_not_found` and Discord's Unknown Message (10008): the card is no longer there to close. */
export function cardMessageGone(err: unknown): boolean {
  const e = err as { code?: unknown; data?: { error?: unknown }; message?: unknown } | null;
  return (
    e?.data?.error === 'message_not_found' ||
    e?.code === 10008 ||
    e?.code === 'message_not_found' ||
    (typeof e?.message === 'string' && /\bmessage_not_found\b|Unknown Message/.test(e.message))
  );
}

export async function closeCardPlace(
  adapter: ChannelDeliveryAdapter,
  approvalId: string,
  place: CardPlace,
  newBody: string,
  outcome?: string,
): Promise<void> {
  if (place.queue && adapter.deleteMessage) {
    try {
      await adapter.deleteMessage(place.channelType, place.platformId, place.threadId, place.messageId, place.instance);
      return;
      // eslint-disable-next-line no-catch-all/no-catch-all -- any failed delete falls back to closing the card in place
    } catch (err) {
      log.warn('Could not delete an approvals-channel card; closing it in place', { approvalId, err });
    }
  }
  await adapter.deliver(
    place.channelType,
    place.platformId,
    place.threadId,
    'chat-sdk',
    JSON.stringify({
      operation: 'edit',
      messageId: place.messageId,
      text: newBody,
      clearActions: true,
      ...(outcome !== undefined ? { outcome } : {}),
    }),
    undefined,
    place.instance,
  );
}

export async function closeLateCardCopy(
  approvalId: string,
  copy: ApprovalCardCopy,
  newBody: string,
  outcome?: string,
): Promise<void> {
  const adapter = getDeliveryAdapter();
  if (adapter) await closeCardPlace(adapter, approvalId, copyPlace(copy), newBody, outcome);
}
