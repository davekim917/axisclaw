/**
 * Binds a gate approval to the exact request a hook filed. The request row sits in the agent-writable outbound DB, so
 * the host's card can describe a row the agent rewrote after the hook wrote it. The host records a receipt of the
 * request it rendered on the approval, in the host-only inbound DB; the hook releases its command only when that
 * receipt matches the request it filed or vetted.
 */
import { createHash } from 'node:crypto';

import { readOutboundContent } from '../modules/mailbox/index.js';
import type { DeliveryAck } from './delivery-acks.js';

/**
 * The host computes the same value over the request object it parsed and rendered. A request written as
 * `JSON.stringify(request)` re-serializes byte for byte, so both sides hash the same string.
 */
export function gateRequestReceipt(request: Record<string, unknown>): string {
  return 'gate-v1:' + createHash('sha256').update(JSON.stringify(request), 'utf8').digest('hex');
}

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

/**
 * Whether a peer's staged request is the one this hook would itself file for the same tool call, so that approving
 * it approves this hook's command. Every field the card renders must match, and so must the tool call, or a request
 * filed by another call with the same command would release both calls on one approval.
 */
export function peerRequestMatches(
  peer: Record<string, unknown>,
  requestId: string,
  own: Record<string, unknown>,
): boolean {
  if (peer.requestId !== requestId) return false;
  if (typeof own.toolUseId !== 'string' || !own.toolUseId) return false;
  const keys = new Set([...Object.keys(own), ...Object.keys(peer)]);
  keys.delete('requestId');
  // Each hook files the instant its own wait ends; the joiner waits to the earlier of the two.
  keys.delete('deadlineAt');
  for (const key of keys) {
    if (JSON.stringify(peer[key]) !== JSON.stringify(own[key])) return false;
  }
  return true;
}
