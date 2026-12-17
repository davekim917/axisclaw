/**
 * OneCLI manual-approval handler.
 *
 * When the OneCLI gateway intercepts a credentialed request that needs human
 * approval, it holds the HTTP connection open and fires our
 * `configureManualApproval` callback. We:
 *   1. Deliver an ask_question card to the approver's DM (same routing as
 *      `requestApproval()`).
 *   2. Persist a `pending_approvals` row (action='onecli_credential') — the
 *      durable, restart-surviving record of the decision being awaited.
 *   3. Wait on an in-memory Promise: resolved by the approver's click
 *      (`resolveOneCLIApproval`) or by a local pre-TTL expiry timer.
 *
 * Resolution is ROW-keyed, so a card posted by a previous process stays
 * clickable: after a restart the gateway redelivers every request it still
 * holds (within one ~35s poll), and `handleRequest` re-arms the surviving row by
 * `request_id` instead of posting a second card. A click landing before that
 * redelivery is HELD on the row and consumed by it. Expiry is also row-driven,
 * because a timer dies with the process that armed it.
 */
import { OneCLI, type ApprovalRequest, type ManualApprovalHandle } from '@onecli-sh/sdk';

import {
  approvalResolutionLine,
  editApprovalCard,
  ONECLI_ACTION,
  pickApprover,
  postHostApprovalCard,
} from './primitive.js';
import { ONECLI_API_KEY, ONECLI_GATEWAY_URL, ONECLI_URL } from '../../config.js';
import { getAgentGroup } from '../../db/agent-groups.js';
import { decideRenderWrite, recordGateMarker } from '../approved-run/render-job-gate.js';
import {
  deletePendingApproval,
  getPendingApproval,
  getPendingApprovalsByAction,
  markPendingApprovalDelivered,
  transitionPendingApprovalStatus,
} from '../../db/sessions.js';
import type { ChannelDeliveryAdapter } from '../../delivery.js';
import { log } from '../../log.js';
import { notifyOwner } from '../../notify-owner.js';
import { onecliIdentityBaseCandidates } from '../../onecli-secrets.js';
import type { AgentGroup, PendingApproval } from '../../types.js';

export { ONECLI_ACTION };

type Decision = 'approve' | 'deny';
type ExpiryReason = 'no response' | 'host restarted';

const EXPIRY_SWEEP_MS = 60_000;
/** How long past its TTL a delivered decision is kept for a repeat of the same request. */
const DELIVERED_RETENTION_MS = 5 * 60_000;

const POLL_FAILURE_LOG_MS = 10 * 60_000;
const POLL_STALL_PAGE_MS = 5 * 60_000;

/** An http(s) URL without userinfo, query, fragment or trailing slash; undefined for anything else. */
function gatewayBase(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
    // eslint-disable-next-line no-catch-all/no-catch-all -- an unparseable setting names no gateway
  } catch {
    return undefined;
  }
}

const gatewayUrl = gatewayBase(ONECLI_GATEWAY_URL);
// '' rather than undefined: the SDK would fall back to process.env.ONECLI_GATEWAY_URL, which may be the refused value.
const onecli = new OneCLI({ url: ONECLI_URL, apiKey: ONECLI_API_KEY, gatewayUrl: gatewayUrl ?? '' });

/**
 * Where the poller asks and how it has fared; in memory, as a restart starts a new poller. An outage runs from one
 * answered poll to the next, and a page belongs to the outage it was sent for.
 */
const pollHealth = {
  gateway: gatewayHost(gatewayUrl),
  answeredAt: null as number | null,
  startedAt: Date.now(),
  failureLoggedAt: null as number | null,
  outage: 0,
  failures: 0,
  lastFailure: null as string | null,
  loggedSinceAnswer: false,
  paged: false,
  paging: false,
  stallLogged: false,
  pageFailureLogged: false,
};

function startOutage(): void {
  Object.assign(pollHealth, {
    outage: pollHealth.outage + 1,
    failures: 0,
    lastFailure: null,
    loggedSinceAnswer: false,
    paged: false,
    stallLogged: false,
    pageFailureLogged: false,
  });
}

interface PendingState {
  resolve: (decision: Decision) => void;
  timer: NodeJS.Timeout;
  promise: Promise<Decision>;
}

const pending = new Map<string, PendingState>();
let handle: ManualApprovalHandle | null = null;
let adapterRef: ChannelDeliveryAdapter | null = null;
let expirySweep: NodeJS.Timeout | null = null;

/**
 * Generate a short approval id for card buttons.
 *
 * OneCLI's native request.id is a UUID, which pushes a card button past
 * Telegram's 64-byte `callback_data` limit.
 *
 * Instead we generate a 10-byte id (`oa-` + 8 base36 chars) for the card, and
 * keep the OneCLI request.id on the row (`request_id`) for audit and for
 * redelivery dedupe. The pending map, DB row, and button callback all use this
 * short id.
 */
function shortApprovalId(): string {
  return `oa-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Derived from the row at click time, so it survives a restart and a role
 * revoked between card and click takes effect immediately. Any eligible
 * approver may resolve an unpinned request: DM delivery is best-effort and can
 * land with an admin who is not the right decider.
 */
async function approversFor(row: PendingApproval): Promise<string[]> {
  if (row.approver_user_id) return [row.approver_user_id];
  return pickApprover(row.agent_group_id);
}

/**
 * Called from the approvals response handler when a card button is clicked.
 *
 * Row-keyed: the click works whether or not this process armed the card. A
 * live request resolves its waiting Promise; a card whose callback died with a
 * previous process takes the late-decision path.
 *
 * Returns true when this handler claims the response (the row is ours),
 * false only when the row is absent or belongs to another action.
 */
export async function resolveOneCLIApproval(
  approvalId: string,
  selectedOption: string,
  userId: string,
  onRefused?: (approvers: readonly string[]) => Promise<void>,
): Promise<boolean> {
  const row = await getPendingApproval(approvalId);
  if (!row || row.action !== ONECLI_ACTION) return false;

  // SECURITY: the clicker must be in the approver set. An empty userId (an
  // adapter that does not carry one) falls through with a warning.
  const approvers = await approversFor(row);
  // Fail closed on an empty set (the last approver's role revoked while the
  // card sat in a DM); the card then expires on the sweep.
  if (approvers.length === 0) {
    log.warn('OneCLI approval click rejected: no eligible approver for the originating agent group', {
      approvalId,
      agentGroupId: row.agent_group_id,
      userId,
    });
    await onRefused?.(approvers);
    return true;
  }
  if (userId && !approvers.includes(userId)) {
    log.warn('OneCLI approval click rejected: clicker not in approver set', {
      approvalId,
      userId,
      approvers,
    });
    await onRefused?.(approvers);
    return true;
  }
  if (!userId) {
    log.warn('OneCLI approval click carries no user id — resolving without an identity check', { approvalId });
  }

  if (selectedOption !== 'approve' && selectedOption !== 'reject') {
    log.warn('Ignoring OneCLI approval response with an unknown option', {
      approvalId,
      selectedOption,
      userId,
    });
    return true;
  }

  const decision: Decision = selectedOption === 'approve' ? 'approve' : 'deny';

  // Claim the row first: the expiry sweep and a click can race for it.
  if (
    !(await transitionPendingApprovalStatus(approvalId, 'pending', decision === 'approve' ? 'approved' : 'rejected'))
  ) {
    log.warn('OneCLI approval already resolved — ignoring duplicate click', {
      approvalId,
      status: (await getPendingApproval(approvalId))?.status ?? 'gone',
      userId,
    });
    return true;
  }

  const state = pending.get(approvalId);
  if (state) {
    pending.delete(approvalId);
    clearTimeout(state.timer);
    // Recorded before the gateway gets it, so a repeat of the request (the SDK's submit failed) gets the same answer
    // and the sweep never relabels it as lost. Nothing slow runs ahead of the decision.
    await markDelivered(approvalId, decision === 'approve' ? 'approved' : 'rejected', decision);
    state.resolve(decision);
    // The bridge edits no approval card on click; edit the card this ROW names, read after the claim for every copy.
    const claimed = (await getPendingApproval(approvalId)) ?? row;
    await editCardResolution(claimed, await approvalResolutionLine(claimed, selectedOption, userId));
    log.info('OneCLI approval resolved', { approvalId, decision, userId });
    return true;
  }

  // Nothing armed in memory, but the gateway may not have redelivered yet: the
  // row STAYS as the recorded decision for `handleRequest` to consume, or for
  // the sweep to settle once the TTL passes.
  await editCardResolution(row, await approvalResolutionLine(row, selectedOption, userId));
  log.info('OneCLI approval decided while unarmed — holding the decision for redelivery', {
    approvalId,
    decision,
    userId,
    expiresAt: row.expires_at,
  });
  return true;
}

/** A failed write still lets the decision through: the request is answered, only its repeat is not. */
async function markDelivered(approvalId: string, from: 'approved' | 'rejected', decision: Decision): Promise<void> {
  try {
    if (!(await markPendingApprovalDelivered(approvalId, from, decision))) {
      log.warn('OneCLI decision not recorded as delivered: the row moved first', { approvalId, decision });
    }
    // eslint-disable-next-line no-catch-all/no-catch-all -- the decision must reach the gateway whatever the write does
  } catch (err) {
    log.error('OneCLI decision could not be recorded as delivered', { approvalId, decision, err });
  }
}

function deliveredDecision(row: PendingApproval): Decision | null {
  try {
    const value = (JSON.parse(row.payload) as { deliveredDecision?: unknown }).deliveredDecision;
    return value === 'approve' || value === 'deny' ? value : null;
    // eslint-disable-next-line no-catch-all/no-catch-all -- a corrupt payload records no decision
  } catch {
    return null;
  }
}

/** A delivered row is kept a while past its TTL for a repeat of the request, then dropped without any card edit. */
async function dropSpentDelivery(row: PendingApproval): Promise<void> {
  const until = row.expires_at === null ? 0 : new Date(row.expires_at).getTime() + DELIVERED_RETENTION_MS;
  if (until > Date.now()) return;
  await deletePendingApproval(row.approval_id);
}

/**
 * A recorded decision whose TTL passed without a redelivery. The SDK has no
 * out-of-band decision API, so an approval card (already showing "✅ Approved")
 * must be corrected: the call ended and the agent has to retry. A rejection
 * needs no correction.
 */
async function settleUnconsumedDecision(row: PendingApproval): Promise<void> {
  if (row.status === 'delivered') return dropSpentDelivery(row);
  // Claimed from the status this pass read, so a row delivered since is never relabelled.
  if (!(await transitionPendingApprovalStatus(row.approval_id, row.status, 'expired'))) return;
  if (row.status === 'approved') {
    await editCardResolution(
      row,
      '✅ Approved — recorded, but the original request ended when the host restarted. Ask the agent to retry the action.',
    );
  }
  await deletePendingApproval(row.approval_id);
  log.info('OneCLI approval decision expired undelivered', {
    approvalId: row.approval_id,
    status: row.status,
  });
}

export function startOneCLIApprovalHandler(deliveryAdapter: ChannelDeliveryAdapter): void {
  if (handle) return;
  adapterRef = deliveryAdapter;

  reattachSurvivingApprovals().catch((err) => log.error('OneCLI approval re-attach failed', { err }));
  startOutage();
  Object.assign(pollHealth, { answeredAt: null, startedAt: Date.now(), failureLoggedAt: null });
  if (ONECLI_GATEWAY_URL && !gatewayUrl) {
    log.error('ONECLI_GATEWAY_URL is not an http(s) URL; the approval poller asks the OneCLI api for the gateway');
  }

  observeSuccessfulPolls(onecli, () => recordGateMarker());
  handle = onecli.configureManualApproval(async (request: ApprovalRequest): Promise<Decision> => {
    try {
      return await handleRequest(request);
    } catch (err) {
      log.error('OneCLI approval handler errored', { id: request.id, err });
      return 'deny';
    }
  });

  // Row-driven expiry: overdue rows expire on the sweep regardless of which
  // process armed them — a timer that dies with its process is not the record.
  expirySweep = setInterval(() => {
    void expireOverdueApprovals();
    pageIfPollerStalled();
  }, EXPIRY_SWEEP_MS);
  expirySweep.unref?.();

  log.info('OneCLI approval handler started', { gateway: pollHealth.gateway ?? 'looked up from the OneCLI api' });
}

/**
 * Runs `onPoll` after each approval poll the gateway answered with a list of requests. `configureManualApproval`
 * hands back a stop handle even when its loop never starts (a failed gateway-url lookup ends it silently), and the SDK
 * swallows every poll failure, so the lookup and poll methods of its approval client are wrapped: a failure is logged
 * here, and a poller with no answer for minutes pages the owner from the expiry sweep. Without the poll method nothing
 * is recorded, which the readiness check reads as not ready.
 */
export function observeSuccessfulPolls(client: OneCLI, onPoll: () => void): void {
  type Method = (...args: unknown[]) => Promise<unknown>;
  const approvals = (client as unknown as { approvalClient?: { poll?: Method; resolveGatewayUrl?: Method } })
    .approvalClient;
  const poll = approvals?.poll;
  if (!approvals || typeof poll !== 'function') {
    log.error('OneCLI SDK approval client has no poll method; approval poller readiness is not recorded');
    return;
  }
  // A restart of the handler observes the same client again: swap the callback, never wrap a wrapper.
  const wrapped = pollObservers.has(approvals);
  pollObservers.set(approvals, onPoll);
  if (wrapped) return;
  const lookup = approvals.resolveGatewayUrl;
  if (typeof lookup === 'function') {
    approvals.resolveGatewayUrl = async (...args: unknown[]) => {
      try {
        return await lookup.apply(approvals, args);
      } catch (err) {
        recordPollFailure(null, `the gateway address lookup failed: ${describePollFailure(err)}`);
        throw err;
      }
    };
  }
  approvals.poll = async (...args: unknown[]) => {
    const gateway = gatewayHost(args[0]) ?? pollHealth.gateway;
    let answer: { requests: unknown[] };
    let readable: unknown[];
    try {
      answer = (await poll.apply(approvals, args)) as { requests: unknown[] };
      if (!Array.isArray(answer?.requests)) throw new PollAnswerError('the answer is not a list of pending approvals');
      // The SDK's loop reads `request.id` from every entry. With nothing readable, throwing keeps its retry delay.
      readable = answer.requests.filter(
        (r) => typeof r === 'object' && r !== null && typeof (r as { id?: unknown }).id === 'string',
      );
      if (readable.length === 0 && answer.requests.length > 0) {
        throw new PollAnswerError('the answer holds a request with no id');
      }
    } catch (err) {
      // stop() aborts the poll in flight.
      if (!(err instanceof Error && err.name === 'AbortError')) recordPollFailure(gateway, describePollFailure(err));
      throw err;
    }
    if (readable.length !== answer.requests.length) {
      recordPollFailure(gateway, 'the answer holds a request with no id');
      return { ...answer, requests: readable };
    }
    recordPollAnswered(gateway);
    pollObservers.get(approvals)?.();
    return answer;
  };
}

class PollAnswerError extends Error {}

const pollObservers = new WeakMap<object, () => void>();

function gatewayHost(url: unknown): string | null {
  if (typeof url !== 'string' || !url) return null;
  try {
    return new URL(url).host;
    // eslint-disable-next-line no-catch-all/no-catch-all -- an unparseable address is reported as unknown
  } catch {
    return null;
  }
}

/** Fixed text, a status and a cause code only: an error message can quote the body or the URL. */
function describePollFailure(err: unknown): string {
  if (err instanceof SyntaxError) return 'the answer is not JSON';
  if (err instanceof PollAnswerError) return err.message;
  if (!(err instanceof Error)) return 'a non-error was thrown';
  const status = (err as { statusCode?: unknown }).statusCode;
  if (typeof status === 'number') return `HTTP ${status}`;
  const name = /^\w{1,40}$/.test(err.name) ? err.name : 'Error';
  const code = (err.cause as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? `${name} (${code})` : name;
}

function recordPollFailure(gateway: string | null, failure: string): void {
  pollHealth.gateway = gateway ?? pollHealth.gateway;
  pollHealth.failures += 1;
  pollHealth.lastFailure = failure;
  const now = Date.now();
  if (pollHealth.failureLoggedAt !== null && now - pollHealth.failureLoggedAt < POLL_FAILURE_LOG_MS) return;
  pollHealth.failureLoggedAt = now;
  pollHealth.loggedSinceAnswer = true;
  log.error('OneCLI approval poll failed; requests that need approval wait until the gateway times them out', {
    gateway: pollHealth.gateway ?? 'looked up from the OneCLI api',
    failure,
    failuresSinceLastAnswer: pollHealth.failures,
  });
}

function recordPollAnswered(gateway: string | null): void {
  if (pollHealth.loggedSinceAnswer || pollHealth.paged) {
    log.info('OneCLI approval poll answered again', { gateway, failedPolls: pollHealth.failures });
  }
  startOutage();
  Object.assign(pollHealth, { gateway, answeredAt: Date.now() });
}

/** One page per outage, sent again on later sweeps until it is delivered. */
function pageIfPollerStalled(): void {
  const since = pollHealth.answeredAt ?? pollHealth.startedAt;
  const silentMs = Date.now() - since;
  if (silentMs < POLL_STALL_PAGE_MS || pollHealth.paged || pollHealth.paging) return;
  const outage = pollHealth.outage;
  const where = pollHealth.gateway ?? 'the address the OneCLI api names';
  const failure = pollHealth.lastFailure ?? 'no poll has finished';
  const minutes = Math.round(silentMs / 60_000);
  if (!pollHealth.stallLogged) {
    log.error('OneCLI approval poller has had no answer; paging the owner', { gateway: where, minutes, failure });
    pollHealth.stallLogged = true;
  }
  pollHealth.paging = true;
  const undelivered = (detail: Record<string, unknown>) => {
    if (pollHealth.outage !== outage || pollHealth.pageFailureLogged) return;
    pollHealth.pageFailureLogged = true;
    log.warn('OneCLI approval poller page not delivered; retrying every sweep', detail);
  };
  void notifyOwner({
    title: 'OneCLI approvals are not being answered',
    body:
      `No approval poll to the OneCLI gateway at ${where} has been answered for ${minutes} minutes. Last failure: ` +
      `${failure}. Any credentialed call that needs approval waits until the gateway times it out, then fails.\n\n` +
      'Check: that the OneCLI gateway is running, and that ONECLI_GATEWAY_URL in .env names the gateway as the ' +
      'host reaches it (unset, the address comes from the OneCLI api). A change to ONECLI_GATEWAY_URL takes ' +
      'effect at the next host restart.',
    dmOnly: true,
  })
    .then((result) => {
      if (result.code !== 0) undelivered({ ...result });
      else if (pollHealth.outage === outage) pollHealth.paged = true;
    })
    .catch((err: unknown) => undelivered({ err }))
    .finally(() => {
      pollHealth.paging = false;
    });
}

export function stopOneCLIApprovalHandler(): void {
  handle?.stop();
  handle = null;
  if (expirySweep) {
    clearInterval(expirySweep);
    expirySweep = null;
  }
  for (const state of pending.values()) {
    clearTimeout(state.timer);
  }
  pending.clear();
  adapterRef = null;
}

/** Arm the in-memory Promise for a live request, with its pre-TTL expiry timer. */
function armPendingPromise(approvalId: string, expiresAt: string): Promise<Decision> {
  // Expiry timer fires just before the gateway's own TTL so our decision lands
  // in time to be recorded, even though the HTTP side will already be closing.
  const timeoutMs = Math.max(1000, new Date(expiresAt).getTime() - Date.now() - 1000);
  let state: PendingState;
  const promise = new Promise<Decision>((resolve) => {
    const timer = setTimeout(() => {
      // Identity check, not just presence: a redelivery may have replaced us.
      if (pending.get(approvalId) !== state) return;
      pending.delete(approvalId);
      expireApproval(approvalId, 'no response').catch((err) =>
        log.error('Failed to mark OneCLI approval expired', { approvalId, err }),
      );
      resolve('deny');
    }, timeoutMs);
    state = { resolve, timer, promise: undefined as unknown as Promise<Decision> };
  });
  state!.promise = promise;
  pending.set(approvalId, state!);
  return promise;
}

async function resolveOriginGroup(externalId: string | null | undefined): Promise<AgentGroup | undefined> {
  if (!externalId) return undefined;
  const [exact, ...stripped] = onecliIdentityBaseCandidates(externalId);
  if (!exact) return undefined;
  const exactGroup = await getAgentGroup(exact);
  if (exactGroup) return exactGroup;

  const matches: AgentGroup[] = [];
  for (const candidate of stripped) {
    const group = await getAgentGroup(candidate);
    if (group) matches.push(group);
  }
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    log.warn('Ambiguous derived OneCLI identity matches multiple agent groups; falling back to global approvers', {
      externalId,
      matchedGroupIds: matches.map((group) => group.id),
    });
  }
  return undefined;
}

async function handleRequest(request: ApprovalRequest): Promise<Decision> {
  const renderDecision = decideRenderWrite(request);
  if (renderDecision) return renderDecision;
  if (!adapterRef) return 'deny';

  // Redelivery dedupe: re-arm the card already posted, and share the waiting
  // Promise on a poll race rather than arming a competing one.
  const existing = (await getPendingApprovalsByAction(ONECLI_ACTION)).find((row) => row.request_id === request.id);
  if (existing?.status === 'delivered') {
    const recorded = deliveredDecision(existing);
    if (recorded) {
      log.info('Answered a repeated OneCLI request with its delivered decision', {
        approvalId: existing.approval_id,
        requestId: request.id,
        decision: recorded,
      });
      return recorded;
    }
  }
  if (existing && (existing.status === 'approved' || existing.status === 'rejected')) {
    // Decided before this redelivery arrived: hand over the held decision, kept for a repeat.
    const decided: Decision = existing.status === 'approved' ? 'approve' : 'deny';
    await markDelivered(existing.approval_id, existing.status, decided);
    log.info('Applied a decision recorded before the gateway redelivered', {
      approvalId: existing.approval_id,
      requestId: request.id,
      decision: decided,
    });
    return decided;
  }
  if (existing) {
    const armed = pending.get(existing.approval_id);
    if (armed) return armed.promise;
    log.info('Re-armed existing card for redelivered OneCLI approval request', {
      approvalId: existing.approval_id,
      requestId: request.id,
    });
    return armPendingPromise(existing.approval_id, request.expiresAt);
  }

  // OneCLI carries the spawn's derived identity, not always the raw agent_groups.id.
  const originGroup = await resolveOriginGroup(request.agent.externalId);
  const agentGroupId = originGroup?.id ?? null;
  const approvalId = shortApprovalId();

  const onecliTitle = 'Credentials Request';
  const onecliOptions = [
    { label: 'Approve', selectedLabel: '✅ Approved', value: 'approve', style: 'primary' as const },
    { label: 'Reject', selectedLabel: '❌ Rejected', value: 'reject', style: 'danger' as const },
  ];
  const card = await postHostApprovalCard(
    {
      approvalId,
      action: ONECLI_ACTION,
      requestId: request.id,
      agentGroupId,
      title: onecliTitle,
      question: () => buildQuestion(request, originGroup?.name ?? request.agent.name),
      options: onecliOptions,
      payload: (approver) => ({
        oneCliRequestId: request.id,
        method: request.method,
        host: request.host,
        path: request.path,
        bodyPreview: request.bodyPreview,
        agent: request.agent,
        approver,
      }),
      expiresAt: request.expiresAt,
      logLabel: 'OneCLI',
    },
    () => adapterRef,
  );
  if (!card.posted) {
    if (card.reason === 'no-approver') {
      log.warn('OneCLI approval auto-denied: no eligible approver', {
        id: request.id,
        host: request.host,
        agent: request.agent.externalId,
      });
    } else if (card.reason === 'no-dm') {
      // Privacy-safe like pickApprovalDelivery: a count, not the handles.
      log.warn('OneCLI approval auto-denied: no DM channel for any approver', {
        id: request.id,
        approverCount: card.approverCount,
      });
    } else {
      log.error('Failed to deliver OneCLI approval card', { approvalId, oneCliRequestId: request.id, err: card.err });
    }
    return 'deny';
  }

  return armPendingPromise(approvalId, request.expiresAt);
}

async function expireApproval(approvalId: string, reason: ExpiryReason): Promise<void> {
  const row = await getPendingApproval(approvalId);
  if (!row || row.action !== ONECLI_ACTION) return;

  // Same claim as a click: whichever of sweep/timer/click gets the row decides it.
  if (!(await transitionPendingApprovalStatus(approvalId, 'pending', 'expired'))) return;
  await editCardExpired(row, reason);
  await deletePendingApproval(approvalId);
  log.info('OneCLI approval expired', { approvalId, reason });
}

/**
 * Re-attach surviving rows after a restart instead of blanket-expiring them:
 * a still-open row stays decidable (resolution is row-keyed), an overdue one
 * gets an honest timeout edit.
 */
async function reattachSurvivingApprovals(): Promise<void> {
  const rows = await getPendingApprovalsByAction(ONECLI_ACTION);
  if (rows.length === 0) return;

  let rearmed = 0;
  let expired = 0;
  let held = 0;
  for (const row of rows) {
    const stillOpen = row.expires_at !== null && new Date(row.expires_at).getTime() > Date.now();
    if (row.status !== 'pending') {
      if (stillOpen) held += 1;
      else await settleUnconsumedDecision(row);
      continue;
    }
    if (!stillOpen) {
      await expireApproval(row.approval_id, 'host restarted');
      expired += 1;
      continue;
    }
    rearmed += 1;
    log.info('Re-armed OneCLI approval from previous process', {
      approvalId: row.approval_id,
      requestId: row.request_id,
      expiresAt: row.expires_at,
    });
  }
  log.info('OneCLI approval re-attach complete', { rearmed, held, expired });
}

/** Row-driven expiry sweep: overdue rows expire regardless of which process armed them. */
export async function expireOverdueApprovals(): Promise<void> {
  /* eslint-disable no-catch-all/no-catch-all -- the sweep must survive any single row's failure */
  try {
    for (const row of await getPendingApprovalsByAction(ONECLI_ACTION)) {
      if (row.expires_at !== null && new Date(row.expires_at).getTime() > Date.now()) continue;
      if (row.status !== 'pending') {
        await settleUnconsumedDecision(row);
        continue;
      }
      // Live requests have their own pre-TTL timer; the sweep owns the rest.
      if (pending.has(row.approval_id)) continue;
      await expireApproval(row.approval_id, 'no response');
    }
  } catch (err) {
    log.warn('OneCLI approval expiry sweep failed', { err });
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

export async function editCardExpired(row: PendingApproval, reason: ExpiryReason): Promise<void> {
  const resolution =
    reason === 'no response' ? '⏱️ Timed out — no response' : '⏱️ Timed out — host restarted before resolution';
  await editCardResolution(row, resolution);
}

/** Edits the card and every copy of it; a failed edit is logged per place. */
async function editCardResolution(row: PendingApproval, resolution: string): Promise<void> {
  if (!adapterRef) return;
  await editApprovalCard(row, [row.title, row.question, resolution].filter(Boolean).join('\n\n'), adapterRef);
}

/** The hosted gateway's structured request summary — not in the SDK's
 *  ApprovalRequest type (observed on api.onecli.sh): the action being
 *  performed plus labeled fields (To / Subject / Body for email sends). */
interface ApprovalSummary {
  action?: string;
  details?: { label: string; value: string }[];
}

const SUMMARY_VALUE_EXCERPT_CHARS = 900;

function buildQuestion(request: ApprovalRequest, agentName: string): string {
  const lines = [`*Agent:* ${agentName}`];

  const summary = (request as ApprovalRequest & { summary?: ApprovalSummary }).summary;
  if (summary?.details?.length) {
    if (summary.action) lines.push(`*Action:* ${summary.action}`);
    // A render bug here must never decide the request: handleRequest's catch
    // returns 'deny', so stay defensive — coerce non-string values instead of
    // assuming the gateway's shape, and keep the card under Slack's 3000-char
    // section limit or delivery itself fails.
    let budget = 2600;
    for (const { label, value } of summary.details) {
      const raw = typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value));
      const cap = Math.min(SUMMARY_VALUE_EXCERPT_CHARS, Math.max(0, budget));
      if (cap === 0) {
        lines.push(`_…${summary.details.length} field(s) omitted for length — see the audit payload._`);
        break;
      }
      const v = raw.length > cap ? `${raw.slice(0, cap)}…` : raw;
      budget -= v.length + String(label).length + 8;
      // Multi-line values (message bodies) read better fenced; short labeled
      // fields (To, Subject) inline.
      if (v.includes('\n')) lines.push(`*${label}:*`, '```', v, '```');
      else lines.push(`*${label}:* ${v}`);
    }
  } else if (request.bodyPreview) {
    lines.push('```', request.bodyPreview.slice(0, SUMMARY_VALUE_EXCERPT_CHARS * 2), '```');
    lines.push(`_${request.method} ${request.host}${request.path}_`);
  } else {
    lines.push(`_${request.method} ${request.host}${request.path}_`);
  }
  return lines.join('\n');
}
