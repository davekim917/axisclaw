import { ALLOW, DENY, HOLD, defineGuardedAction, type GuardInput } from '../../guard/index.js';
import type { PendingApproval } from '../../types.js';

import { stepContexts } from './classify.js';

export const APPROVED_RUN_ACTION = 'approved-run';
/** Approvers are often away; the request is sha-bound, so a late answer still runs exactly what was shown. */
const CARD_TTL_MS = 24 * 60 * 60 * 1000;

function decide(input: GuardInput) {
  if (input.actor.kind !== 'agent') return DENY('approved runs are proposed by an agent');
  const c = input.payload.classification as { tier?: unknown; denyReasons?: string[]; asks?: unknown } | undefined;
  if (!c || typeof input.payload.sha256 !== 'string') return DENY('the host has not classified this file');
  if (c.tier !== 'card') return DENY(c.denyReasons?.join('; ') || 'denied by the classifier');
  // No list means nobody worked out what the request does, so a person decides.
  const asks = Array.isArray(c.asks) ? [...(c.asks as string[])] : ['a named approver decides this file'];
  // Once a card is out, its answer and its age decide, even if the request would run by itself by now.
  if (typeof input.payload.approvalId === 'string') asks.push('a card was posted for it');
  return asks.length ? HOLD(asks.join('; ')) : ALLOW('nothing in it needs a person');
}

function grantCoversRequest(grant: PendingApproval, input: GuardInput): boolean {
  let held: Record<string, unknown>;
  try {
    held = JSON.parse(grant.payload) as Record<string, unknown>;
    // eslint-disable-next-line no-catch-all/no-catch-all -- an unreadable grant covers nothing
  } catch {
    return false;
  }
  if (Date.now() - Date.parse(grant.created_at) > CARD_TTL_MS) return false;
  return (
    held.sha256 === input.payload.sha256 &&
    held.target === input.payload.target &&
    held.targetSha === input.payload.targetSha &&
    stepContexts(held.classification) === stepContexts(input.payload.classification)
  );
}

export const approvedRunExecute = defineGuardedAction({
  action: 'approved_run.execute',
  grantActionName: APPROVED_RUN_ACTION,
  decide,
  grantCoversRequest,
});
