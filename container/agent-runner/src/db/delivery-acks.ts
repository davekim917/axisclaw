/**
 * Wait for the host's delivery verdict in inbound.db's `delivered` table, so send_file can surface upload
 * failures instead of fire-and-forget.
 */
import { readDeliveredRow, releaseProcessingClaims, type DeliveredRow } from '../modules/mailbox/index.js';
import { markCompleted, markProcessing } from './messages-in.js';

export interface DeliveryAck {
  status: 'delivered' | 'failed';
  platformMessageId?: string;
  error?: string;
  /** On an approved gate, the receipt of the request its card was rendered from. */
  gateReceipt?: string;
}

const POLL_INTERVAL_MS = 300;
/** Same value as the host's (`src/modules/mailbox/ops/delivery.ts`): the id of its wake about a failed message. */
const DELIVERY_FAILED_NOTICE_PREFIX = 'delivery-failed-';

function readRow(messageId: string): DeliveredRow | undefined {
  const row = readDeliveredRow(messageId);
  // 'pending' is the host holding a gate: keep polling, or toAck() would treat it as failed before the human saw the card.
  if (row && row.status === 'pending') return undefined;
  return row;
}

function toAck(row: DeliveredRow): DeliveryAck {
  if (row.status === 'delivered') {
    return {
      status: 'delivered',
      platformMessageId: row.platform_message_id ?? undefined,
      ...(typeof row.gate_receipt === 'string' ? { gateReceipt: row.gate_receipt } : {}),
    };
  }
  return {
    status: 'failed',
    error: row.error ?? undefined,
  };
}

/** null on timeout: the host may still deliver, so callers report "sent; delivery unconfirmed", not failure. */
export async function awaitDeliveryAck(messageId: string, timeoutMs: number): Promise<DeliveryAck | null> {
  // Held while the caller waits: it reports a failure itself, and being told twice invites sending twice.
  const notice = [`${DELIVERY_FAILED_NOTICE_PREFIX}${messageId}`];
  markProcessing(notice);
  let reported = false;
  try {
    const ack = await pollAck(messageId, Date.now() + timeoutMs, false);
    reported = ack?.status === 'failed';
    return ack;
  } finally {
    if (reported) markCompleted(notice);
    else releaseProcessingClaims(notice);
  }
}

/**
 * An approval gate's answer, or null once `deadlineAtMs` passes. An answer whose read finishes at or after the
 * deadline is null too: the host closes the card at that instant, and its write can commit after its own clock check.
 */
export async function awaitGateAnswer(messageId: string, deadlineAtMs: number): Promise<DeliveryAck | null> {
  return pollAck(messageId, deadlineAtMs, true);
}

async function pollAck(messageId: string, deadline: number, strict: boolean): Promise<DeliveryAck | null> {
  for (let first = true; first || Date.now() < deadline; first = false) {
    if (!first) await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    const row = readRow(messageId);
    if (row) return strict && Date.now() >= deadline ? null : toAck(row);
  }
  return null;
}
