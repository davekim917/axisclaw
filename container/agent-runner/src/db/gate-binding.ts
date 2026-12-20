/**
 * Binds a gate approval to the exact request a hook filed. The request row sits in the agent-writable outbound DB, so
 * the host's card can describe a row the agent rewrote after the hook wrote it. The host records a receipt of the
 * request it rendered on the approval, in the host-only inbound DB; the hook releases its command only when that
 * receipt matches the request it filed or vetted.
 */
import { readOutboundContent } from '../modules/mailbox/index.js';
import type { DeliveryAck } from './delivery-acks.js';

export function approvalCoversRequest(ack: DeliveryAck, receipt: string): boolean {
  return ack.status === 'delivered' && ack.gateReceipt === receipt;
}

export const UNBOUND_APPROVAL =
  'the approval does not cover this exact request: the request was changed after it was filed, or the host is ' +
  'older than this container and records no receipt. Nothing ran. Do not retry; tell the user.';

/** A staged request as stored, or null when no such row exists or its content is not a JSON object. */
export function readStagedRequest(requestId: string): Record<string, unknown> | null {
  const content = readOutboundContent(requestId);
  if (content === undefined) return null;
  try {
    const parsed = JSON.parse(content) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
