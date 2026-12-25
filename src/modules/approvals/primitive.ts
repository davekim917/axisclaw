/**
 * Approvals primitive — the public API that other modules call.
 *
 * Two surfaces:
 *   - `requestApproval()` — queue an approval request, deliver the card to
 *     the right admin DM, record the pending_approvals row. Used by any
 *     module that needs admin confirmation before doing something sensitive.
 *   - `registerApprovalHandler(action, handler)` — called at module import
 *     time. When the admin approves a pending row with matching `action`,
 *     the response handler dispatches into the registered callback. Optional
 *     modules (self-mod, future module gates) register here.
 *
 * Approver picking lives here too. The picks functions walk user_roles
 * (owner, global admin, scoped admin) and resolve to a reachable DM via the
 * permissions module's user-dm helper.
 *
 * Tier: default module. Permissions is an optional module, so importing from
 * it here is technically a tier inversion — but the host bundles both with
 * main, and the alternative (a third "permissions-primitive" default module
 * exposing just user-roles/user-dms) is more churn than it's worth. Revisit
 * if either module becomes genuinely optional.
 */
import type { OutboundFile } from '../../channels/adapter.js';
import { normalizeOptions, type NormalizedOption, type RawOption } from '../../channels/ask-question.js';
import { getMessagingGroup, getMessagingGroupByPlatform } from '../../db/messaging-groups.js';
import {
  createPendingApproval,
  deletePendingApproval,
  getPendingApproval,
  getPendingApprovalsByAction,
  getSession,
  transitionPendingApprovalStatus,
  updatePendingApprovalMessageId,
  updatePendingApprovalQuestion,
} from '../../db/sessions.js';
import {
  getDeliveryAdapter,
  settleSessionStatusAfterPublicDelivery,
  type ChannelDeliveryAdapter,
} from '../../delivery.js';
import { requestWake } from '../../request-wake.js';
import { log } from '../../log.js';
import { writeSessionMessage } from '../../session-manager.js';
import type { MessagingGroup, PendingApproval, Session } from '../../types.js';
import { getAdminsOfAgentGroup, getGlobalAdmins, getOwners, isOwnerAsync } from '../permissions/db/user-roles.js';
import { displayNameAcrossBots } from '../../slack-user-identity.js';
import { ensureUserDm, resolveUserChannelType } from '../permissions/user-dm.js';
import { isOwnerOnly, ownerOnlyCardMayShowIn } from '../../owner-only.js';
import { cardCopies, cardMessageGone, closeCardPlace, copyPlace, type CardPlace } from './card-copies.js';

/**
 * Card value for the "Reject with reason…" button. Selecting it doesn't
 * finalize the reject — it holds the row and captures the approver's next DM
 * as a one-line reason relayed to the requesting agent. See reason-capture.ts.
 */
export const REJECT_WITH_REASON_VALUE = 'reject_with_reason';

/**
 * Three-button approval UI. Plain Reject is the instant fast path; "Reject with
 * reason…" opts into the reason-capture flow. Shared by every module approval
 * (create_agent, install_packages, add_mcp_server); OneCLI credential cards
 * keep their own two-button set in onecli-approvals.ts.
 */
const APPROVAL_OPTIONS: RawOption[] = [
  { label: 'Approve', selectedLabel: '✅ Approved', value: 'approve', style: 'primary' },
  { label: 'Reject', selectedLabel: '❌ Rejected', value: 'reject', style: 'danger' },
  { label: 'Reject with reason…', selectedLabel: '📝 Rejected (awaiting reason)', value: REJECT_WITH_REASON_VALUE },
];

// ── Approval handler registry ──
// Modules that want to be called back when an admin approves a pending row
// register here at import time, keyed by the `action` string they used in
// their `requestApproval()` calls.

export interface ApprovalHandlerContext {
  session: Session;
  payload: Record<string, unknown>;
  /**
   * The verified approval row — the grant an approved continuation carries
   * when it re-enters its guarded entry point. Still live here; resolution
   * deletes it after the handler returns, so a grant executes exactly once.
   */
  approval: PendingApproval;
  /** User ID of the admin who approved. Empty string if unknown. */
  userId: string;
  /** Send a system chat message to the requesting agent's session. */
  notify: (text: string) => Promise<void>;
}

export interface ApprovalDeclined {
  declined: string;
}

/** The yes is recorded on the row for later use, so the row stays; `kept` follows the approver's line on the card. */
export interface ApprovalKept {
  kept: string;
}

export type ApprovalHandler = (ctx: ApprovalHandlerContext) => Promise<void | ApprovalDeclined | ApprovalKept>;

const approvalHandlers = new Map<string, ApprovalHandler>();
const adminClickActions = new Set<string>();
const namedApproverActions = new Set<string>();
const requestNames = new Map<string, (approval: PendingApproval) => string | null>();

export interface ApprovalHandlerOptions {
  /** Only an owner or admin of the agent group may answer, even on a card posted in the requesting thread. */
  adminClickOnly?: boolean;
  /** A card naming its approver acts as that person, so only they may answer it; the owner may not answer for them. */
  namedApproverOnly?: boolean;
  /** What a rejection note calls this request, after "Your"; null or absent names it by its action. */
  requestName?: (approval: PendingApproval) => string | null;
}

export function registerApprovalHandler(
  action: string,
  handler: ApprovalHandler,
  options: ApprovalHandlerOptions = {},
): void {
  if (approvalHandlers.has(action)) {
    log.warn('Approval handler re-registered (overwriting)', { action });
  }
  approvalHandlers.set(action, handler);
  if (options.adminClickOnly) adminClickActions.add(action);
  else adminClickActions.delete(action);
  if (options.namedApproverOnly) namedApproverActions.add(action);
  else namedApproverActions.delete(action);
  if (options.requestName) requestNames.set(action, options.requestName);
  else requestNames.delete(action);
}

export function approvalRequestName(approval: PendingApproval): string {
  return requestNames.get(approval.action)?.(approval) ?? `${approval.action} request`;
}

export function requiresAdminClick(action: string): boolean {
  return adminClickActions.has(action);
}

export function requiresNamedApprover(action: string): boolean {
  return namedApproverActions.has(action);
}

export function getApprovalHandler(action: string): ApprovalHandler | undefined {
  return approvalHandlers.get(action);
}

// ── Approval-resolved callbacks ──
// Modules that want to observe approval resolution (any action, approve or
// reject) register here at import time. The response handler fires every
// registered callback after the admin's decision is applied — e.g. a module
// clearing an "awaiting approval" status indicator it set when the card went
// out. Callback errors are logged and isolated; they never block resolution.
//
// A reject with reason fires at the click, so an action held elsewhere stops at
// once, and again when the hold ends. Handlers must tolerate the repeat.
//
// Only authorized clicks resolve an approval (the response handler's
// isAuthorizedApprovalClick gate runs first), so callbacks never fire for
// unauthorized responses.

export interface ApprovalResolvedEvent {
  approval: PendingApproval;
  session: Session;
  outcome: 'approve' | 'reject';
  /** Namespaced user ID (`<channel>:<handle>`) of the resolving admin. Empty string if unknown. */
  userId: string;
}

export type ApprovalResolvedHandler = (event: ApprovalResolvedEvent) => Promise<void> | void;

const approvalResolvedHandlers: ApprovalResolvedHandler[] = [];

export function registerApprovalResolvedHandler(handler: ApprovalResolvedHandler): void {
  approvalResolvedHandlers.push(handler);
}

/** Fire every registered approval-resolved callback. Called by the response handler. */
export async function notifyApprovalResolved(event: ApprovalResolvedEvent): Promise<void> {
  for (const handler of approvalResolvedHandlers) {
    try {
      await handler(event);
      // eslint-disable-next-line no-catch-all/no-catch-all -- isolation is the contract: one bad callback must not block resolution or other callbacks
    } catch (err) {
      log.error('Approval-resolved handler threw', {
        approvalId: event.approval.approval_id,
        action: event.approval.action,
        outcome: event.outcome,
        err,
      });
    }
  }
}

// ── Approver picking ──

/**
 * Ordered list of user IDs eligible to approve an action for the given agent
 * group. Preference: admins @ that group → global admins → owners.
 */
export async function pickApprover(agentGroupId: string | null): Promise<string[]> {
  if (agentGroupId && (await isOwnerOnly(agentGroupId))) return (await getOwners()).map((r) => r.user_id);
  const approvers: string[] = [];
  const seen = new Set<string>();
  const add = (id: string): void => {
    if (!seen.has(id)) {
      seen.add(id);
      approvers.push(id);
    }
  };

  if (agentGroupId) {
    for (const r of await getAdminsOfAgentGroup(agentGroupId)) add(r.user_id);
  }
  for (const r of await getGlobalAdmins()) add(r.user_id);
  for (const r of await getOwners()) add(r.user_id);

  return approvers;
}

/** Owners → global admins → admins @ that group: the reverse of pickApprover. */
export async function pickOwnersFirst(agentGroupId: string | null): Promise<string[]> {
  const roles = [
    ...(await getOwners()),
    ...(await getGlobalAdmins()),
    ...(agentGroupId ? await getAdminsOfAgentGroup(agentGroupId) : []),
  ];
  return [...new Set(roles.map((r) => r.user_id))];
}

/**
 * Walk the approver list and return the first (approverId, messagingGroup)
 * pair we can actually deliver to. Returns null if nobody is reachable.
 *
 * Tie-break: prefer approvers reachable on the same channel kind as the
 * origin; else first in list.
 *
 * `sameChannelTypeOnly`: no cross-channel-type fallback, for cards carrying a
 * user-originated message body, which must not leak into another workspace.
 * Agent-originated cards leave it off: their content is system-owned, and the
 * fallback keeps the owner reachable.
 */
export async function pickApprovalDelivery(
  approvers: string[],
  originChannelType: string,
  /**
   * `instance` stamps a cold-created DM row. Callers that dispatch on the
   * returned row's instance must pass it: a bare channel type resolves no
   * adapter when every bot is a named instance.
   */
  options: { sameChannelTypeOnly?: boolean; instance?: string } = {},
): Promise<{ userId: string; messagingGroup: MessagingGroup } | null> {
  if (originChannelType) {
    for (const userId of approvers) {
      // Not a split on the id's `:` prefix: a Teams id is `29:<aad-id>`.
      if ((await resolveUserChannelType(userId)) !== originChannelType) continue;
      // privacySafeLogs: keeps the approver's handle and raw platform errors out of the host log.
      const mg = await ensureUserDm(userId, { instance: options.instance, privacySafeLogs: true });
      if (mg) return { userId, messagingGroup: mg };
    }
  }
  if (options.sameChannelTypeOnly) return null;
  // The origin instance belongs to a different platform here; never stamp it on this DM row.
  for (const userId of approvers) {
    const mg = await ensureUserDm(userId, { privacySafeLogs: true });
    if (mg) return { userId, messagingGroup: mg };
  }
  return null;
}

// ── Request API ──

/**
 * Send a system chat to the agent's session. The one writer that keeps
 * `origin: 'host'`, and `event` survives no other writer either, so a note that
 * echoes someone's text cannot pass for a host event. `id` lets a caller check
 * afterwards whether the note landed.
 */
export async function notifyAgent(
  session: Session,
  text: string,
  opts: { id?: string; event?: string } = {},
): Promise<void> {
  await writeSessionMessage(
    session.agent_group_id,
    session.id,
    {
      id: opts.id ?? `sys-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      kind: 'chat',
      timestamp: new Date().toISOString(),
      platformId: session.agent_group_id,
      channelType: 'agent',
      threadId: null,
      content: JSON.stringify({
        text,
        sender: 'system',
        senderId: 'system',
        origin: 'host',
        ...(opts.event ? { event: opts.event } : {}),
      }),
    },
    { hostOrigin: true },
  );
  const fresh = await getSession(session.id);
  if (fresh) {
    requestWake(fresh, 'inbound-message').catch((err) =>
      log.error('Failed to wake container after notification', { err }),
    );
  }
}

export interface RequestApprovalOptions {
  session: Session;
  agentName: string;
  /** Free-form action identifier. Must match the key the consumer registered via registerApprovalHandler. */
  action: string;
  /** Stored in `pending_approvals.request_id`; defaults to the generated approvalId. */
  requestId?: string;
  /** JSON-serializable opaque payload. Carried on the pending_approvals row, handed to the handler on approve. */
  payload: Record<string, unknown>;
  /** Card title shown to the admin. */
  title: string;
  /** Card body shown to the admin. */
  question: string;
  /**
   * `'admin'` (default) DMs the first reachable admin, and a copy to every other person in that DM's workspace who can
   * answer it. `'thread'` posts into the
   * originating conversation, and thread access IS the approval authority there:
   * the clicker is not checked against pickApprover (choice actions excepted).
   */
  deliveryTarget?: 'thread' | 'admin';
  /** Deliver the card to this specific user instead of all of the session group's admins. */
  approverUserId?: string;
  /** Ordered override of the pickApprover chain; ignored when approverUserId is set. */
  approvers?: string[];
  /**
   * With `approvers` chosen for one action's authority: only the approver the card reaches may answer it, since the
   * click check otherwise asks about the session's own agent group, not the action's.
   */
  onlyRecipientAnswers?: boolean;
  /** An admin card meant for the owner: its copies go only to the other owners who can answer it, never to an admin. */
  copiesToOwnersOnly?: boolean;
  /** Custom buttons; pair with registerChoiceHandler on the same action, or clicks get approve/reject semantics. */
  options?: RawOption[];
  /**
   * An owner-only group's card asked for a thread records `answerToRequester: true` in its payload, so the answer
   * returns to the session that asked wherever the card was posted and whatever the policy says when it is clicked.
   */
  recordAnswerToRequester?: boolean;
  /**
   * With deliveryTarget 'thread': post here instead of the session's own
   * conversation. The caller must already have authorized it.
   */
  conversation?: { channelType: string; platformId: string; threadId: string | null; instance?: string | null };
  /**
   * Posted where the card goes, just before it: what the approver must see that the card cannot hold. When it cannot
   * be posted, the card goes with `withoutIt` as its question, or, without that, no card is and the agent is told why.
   */
  before?: ApprovalBefore;
  /** When the card stops being answerable: a click after it is refused when the row is claimed. Default: never. */
  expiresAt?: string;
}

/** A message with files that goes where a card goes, just before it. */
export interface ApprovalBefore {
  text: string;
  files: OutboundFile[];
  /** The card's question when this cannot be posted: the card then goes without it, instead of not at all. */
  withoutIt?: string;
}

/**
 * `duplicate-request`: another live row holds this `requestId`; nothing was
 * written and the agent was NOT notified (the caller owns the wording).
 * `failed`: the agent has already been notified.
 */
export type ApprovalOutcome = 'posted' | 'duplicate-request' | 'failed';

/**
 * Queue an approval request. Picks an approver, delivers the card to their
 * DM, and records the pending_approvals row. Fire-and-forget from the
 * caller's perspective — the admin's response kicks off the registered
 * approval handler for this action via the response dispatcher.
 *
 * The insert is also the RESERVATION: an action whose `requestId` must be
 * unique declares a partial unique index and reads `duplicate-request`. A
 * caller's own pre-check cannot replace it; two sessions can both pass one.
 */
export async function requestApprovalOutcome(opts: RequestApprovalOptions): Promise<ApprovalOutcome> {
  const {
    session,
    action,
    payload,
    title,
    question,
    agentName,
    deliveryTarget: requestedTarget = 'admin',
    approverUserId: requestedApprover,
    approvers: requestedApprovers,
    onlyRecipientAnswers = false,
    options: customOptions,
  } = opts;
  const cardOptions = customOptions ?? APPROVAL_OPTIONS;
  // An owner-only group's cards are answered by an owner alone, whoever the caller named. An action that must be
  // approved by the person it names keeps that person, who must then be an owner.
  const ownerOnly = await isOwnerOnly(session.agent_group_id);
  const keepsNamed = !!requestedApprover && requiresNamedApprover(action);
  if (ownerOnly && keepsNamed && !(await isOwnerAsync(requestedApprover))) {
    await notifyAgent(
      session,
      `${action} failed: this agent answers only its owner, and the person who must approve this is not an owner.`,
    );
    return 'failed';
  }
  let deliveryTarget = requestedTarget;
  if (ownerOnly && requestedTarget === 'thread') {
    const c = opts.conversation;
    const askedIn = c
      ? await getMessagingGroupByPlatform(c.channelType, c.platformId, c.instance ?? undefined)
      : session.messaging_group_id
        ? await getMessagingGroup(session.messaging_group_id)
        : undefined;
    if (!askedIn || !(await ownerOnlyCardMayShowIn(askedIn))) deliveryTarget = 'admin';
  }
  const storedPayload =
    opts.recordAnswerToRequester && ownerOnly && requestedTarget === 'thread'
      ? { ...payload, answerToRequester: true }
      : payload;
  const toOwnerDm = (): Promise<ApprovalOutcome> =>
    requestApprovalOutcome({ ...opts, payload: storedPayload, deliveryTarget: 'admin', conversation: undefined });
  const dmFallback = ownerOnly && deliveryTarget === 'thread';
  const approverUserId = ownerOnly && !keepsNamed ? undefined : requestedApprover;
  const approverOverride = ownerOnly ? undefined : requestedApprovers;

  let answerer = approverUserId ?? null;
  let dmRecipient: string | null = null;
  let destination: {
    channelType: string;
    platformId: string;
    threadId: string | null;
    label: string;
    instance?: string | null;
  };
  if (deliveryTarget === 'thread' && opts.conversation) {
    const c = opts.conversation;
    destination = {
      channelType: c.channelType,
      platformId: c.platformId,
      threadId: c.threadId,
      instance: c.instance ?? null,
      label: `conversation ${c.channelType}/${c.platformId}${c.threadId ? ':' + c.threadId : ''}`,
    };
  } else if (deliveryTarget === 'thread') {
    if (!session.messaging_group_id) {
      await notifyAgent(session, `${action} failed: session has no originating channel to post approval in.`);
      return 'failed';
    }
    const mg = await getMessagingGroup(session.messaging_group_id);
    if (!mg) {
      await notifyAgent(session, `${action} failed: originating channel not found.`);
      return 'failed';
    }
    destination = {
      channelType: mg.channel_type,
      platformId: mg.platform_id,
      threadId: session.thread_id,
      instance: mg.instance,
      label: `thread ${mg.channel_type}/${mg.platform_id}${session.thread_id ? ':' + session.thread_id : ''}`,
    };
  } else {
    const approvers = approverUserId
      ? [approverUserId]
      : (approverOverride ?? (await pickApprover(session.agent_group_id)));
    if (approvers.length === 0) {
      await notifyAgent(session, `${action} failed: no owner or admin configured to approve.`);
      return 'failed';
    }
    const originChannelType = session.messaging_group_id
      ? ((await getMessagingGroup(session.messaging_group_id))?.channel_type ?? '')
      : '';
    const target = await pickApprovalDelivery(approvers, originChannelType);
    if (!target) {
      await notifyAgent(session, `${action} failed: no DM channel found for any eligible approver.`);
      return 'failed';
    }
    if (onlyRecipientAnswers) answerer = target.userId;
    dmRecipient = target.userId;
    destination = {
      channelType: target.messagingGroup.channel_type,
      platformId: target.messagingGroup.platform_id,
      threadId: null,
      instance: target.messagingGroup.instance,
      label: `admin DM ${target.userId}`,
    };
  }

  const approvalId = `appr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const normalizedOptions = normalizeOptions(cardOptions);
  const reserved = await createPendingApproval({
    approval_id: approvalId,
    session_id: session.id,
    agent_group_id: session.agent_group_id,
    request_id: opts.requestId ?? approvalId,
    action,
    payload: JSON.stringify(storedPayload),
    created_at: new Date().toISOString(),
    title,
    question,
    options_json: JSON.stringify(normalizedOptions),
    // Routing columns let the host edit the card later; platform_message_id is backfilled below.
    channel_type: destination.channelType,
    platform_id: destination.platformId,
    thread_id: destination.threadId,
    instance: destination.instance ?? null,
    approver_user_id: answerer,
    expires_at: opts.expiresAt ?? null,
  });
  // Honour the reservation BEFORE anything is posted: false here is the
  // action-scoped unique index refusing a second live row for this requestId.
  if (!reserved) {
    log.info('Approval request refused: requestId already has a live row', {
      action,
      requestId: opts.requestId ?? approvalId,
      agentGroupId: session.agent_group_id,
      sessionId: session.id,
    });
    return 'duplicate-request';
  }

  const adapter = getDeliveryAdapter();
  if (!adapter) {
    await deletePendingApproval(approvalId);
    log.error('Failed to deliver approval card', {
      action,
      approvalId,
      target: destination.label,
      err: 'delivery adapter unavailable',
    });
    await notifyAgent(session, `${action} failed: delivery adapter unavailable for ${destination.label}.`);
    return 'failed';
  }

  let before = opts.before;
  let cardQuestion = question;
  if (before) {
    let beforeId: string | undefined;
    let cause = 'the channel returned no message id';
    try {
      beforeId = await adapter.deliver(
        destination.channelType,
        destination.platformId,
        destination.threadId,
        'chat-sdk',
        JSON.stringify({ text: before.text, requireCompleteDelivery: true }),
        before.files,
        destination.instance ?? undefined,
      );
      // eslint-disable-next-line no-catch-all/no-catch-all -- any failure to post it means no card, which the agent is told below
    } catch (err) {
      cause = err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300);
      log.error('Failed to deliver what goes before an approval card', { action, approvalId, err });
    }
    if (!beforeId && before.withoutIt !== undefined) {
      log.warn('Approval card posted without what goes before it', { action, approvalId, cause });
      cardQuestion = before.withoutIt;
      await updatePendingApprovalQuestion(approvalId, cardQuestion);
      before = undefined;
    } else if (!beforeId) {
      await deletePendingApproval(approvalId);
      if (dmFallback) return toOwnerDm();
      await notifyAgent(
        session,
        `${action} failed: ${before.files.map((f) => f.filename).join(', ')} could not be posted to ${destination.label} (${cause}), and the card needs it, so no card was posted. Do not retry; tell the user.`,
      );
      return 'failed';
    }
  }

  // What goes before the card can take long enough to post that the card's own deadline has passed; a card posted
  // then would offer an Approve nothing can honour.
  if (opts.expiresAt && Date.parse(opts.expiresAt) <= Date.now()) {
    await deletePendingApproval(approvalId);
    log.warn('Approval card not posted: its deadline passed before it could be', { action, approvalId });
    await notifyAgent(
      session,
      `${action} failed: the approval window ran out before the card could be posted to ${destination.label}.`,
    );
    return 'failed';
  }

  try {
    const platformMsgId = await adapter.deliver(
      destination.channelType,
      destination.platformId,
      destination.threadId,
      'chat-sdk',
      JSON.stringify({
        type: 'ask_question',
        questionId: approvalId,
        title,
        question: cardQuestion,
        options: cardOptions,
      }),
      undefined,
      destination.instance ?? undefined,
    );
    // A card whose row went while it posted (its deadline passed, its sweep found no message to close) is taken down,
    // so no button is left that nothing can honour.
    if (platformMsgId && !(await updatePendingApprovalMessageId(approvalId, platformMsgId))) {
      await adapter
        .deleteMessage?.(
          destination.channelType,
          destination.platformId,
          destination.threadId,
          platformMsgId,
          destination.instance ?? undefined,
        )
        .catch((err: unknown) =>
          log.warn('A card posted after its row was gone could not be taken down', { approvalId, err }),
        );
      return 'posted';
    }
  } catch (err) {
    await deletePendingApproval(approvalId);
    log.error('Failed to deliver approval card', { action, approvalId, target: destination.label, err });
    if (dmFallback) return toOwnerDm();
    await notifyAgent(session, `${action} failed: could not deliver approval request to ${destination.label}.`);
    return 'failed';
  }

  await settleSessionStatusAfterPublicDelivery(session.id, {
    conversation: {
      channelType: destination.channelType,
      platformId: destination.platformId,
      threadId: destination.threadId,
    },
    waitWhenElsewhere: true,
  });

  log.info('Approval requested', { action, approvalId, agentName, target: destination.label, deliveryTarget });
  // Not awaited: a slow or failing DM must not hold the caller, which may still have to mark its request pending.
  if (dmRecipient) {
    const reached = dmRecipient;
    void import('./card-pointer.js')
      .then(({ copyToOtherAnswerers }) =>
        copyToOtherAnswerers(approvalId, [reached], { before, ownersOnly: opts.copiesToOwnersOnly }),
      )
      .catch((err: unknown) => log.warn('Card copies to other answerers failed', { approvalId, err }));
  } else if (deliveryTarget === 'thread') {
    void import('./card-pointer.js')
      .then(({ sendCardPointer }) => sendCardPointer(approvalId, session, before))
      .catch((err: unknown) => log.warn('Card pointer DM failed', { approvalId, err }));
  }
  return 'posted';
}

/** Only for actions with no unique index on `requestId`, which never see 'duplicate-request'. */
export async function requestApproval(opts: RequestApprovalOptions): Promise<boolean> {
  return (await requestApprovalOutcome(opts)) === 'posted';
}

/** Every place this card is shown: the card itself, and each recorded copy, including one recorded after `approval` was read. */
async function cardLocations(approval: PendingApproval): Promise<CardPlace[]> {
  const places: CardPlace[] = [];
  // Skips the card itself when the row lacks a routing column, including a platform message id the adapter never returned.
  if (approval.channel_type && approval.platform_id && approval.platform_message_id) {
    places.push({
      channelType: approval.channel_type,
      platformId: approval.platform_id,
      threadId: approval.thread_id,
      messageId: approval.platform_message_id,
      // Dispatch is exact-key: a bare channel type finds no adapter when every bot is a named instance.
      instance: approval.instance ?? approval.channel_type,
    });
  }
  let fresh: PendingApproval | undefined;
  try {
    fresh = await getPendingApproval(approval.approval_id);
    // eslint-disable-next-line no-catch-all/no-catch-all -- an edit never throws to its caller; the copies already held still get it
  } catch (err) {
    log.warn('Could not re-read an approval for its card copies', { approvalId: approval.approval_id, err });
  }
  const copies = [...cardCopies(approval), ...(fresh ? cardCopies(fresh) : [])];
  const seen = new Set<string>();
  for (const copy of copies) {
    const key = `${copy.platform_id}\n${copy.platform_message_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    places.push(copyPlace(copy));
  }
  return places;
}

/** Edits the card and every copy of it, so answering any one of them closes them all. */
/**
 * A card with no agent session behind it: the host asks, and the approver chain of `agentGroupId` (with none, the
 * owners and global admins) answers in a DM. The row is the record a click, an expiry or a restart resolves from.
 */
export interface HostApprovalCard {
  approvalId: string;
  action: string;
  requestId: string;
  agentGroupId: string | null;
  title: string;
  /** Rendered only once an approver with a DM is found, so a render fault never displaces those denials. */
  question: () => string;
  options: Array<{ label: string; selectedLabel: string; value: string; style?: 'primary' | 'danger' }>;
  /** Built once the approver is known, so the row can record whom the card reached. */
  payload: (approverUserId: string) => Record<string, unknown>;
  expiresAt: string | null;
  /** Names the caller in this primitive's own log lines. */
  logLabel: string;
}

export type HostApprovalPost =
  | { posted: true; approverUserId: string }
  | { posted: false; reason: 'no-approver' }
  | { posted: false; reason: 'no-dm'; approverCount: number }
  | { posted: false; reason: 'delivery-failed'; err: unknown };

/** Nothing is recorded unless the card was delivered; copies to the other answerers follow without being awaited. */
export async function postHostApprovalCard(
  card: HostApprovalCard,
  /** Read at delivery time: an adapter stopped during the lookups above posts nothing. */
  adapter: () => ChannelDeliveryAdapter | null,
): Promise<HostApprovalPost> {
  const approvers = await pickApprover(card.agentGroupId);
  if (approvers.length === 0) return { posted: false, reason: 'no-approver' };
  // No origin channel preference: a host request carries none, so the first approver with a reachable DM wins.
  const target = await pickApprovalDelivery(approvers, '');
  if (!target) return { posted: false, reason: 'no-dm', approverCount: approvers.length };
  const question = card.question();

  let platformMessageId: string | undefined;
  try {
    const live = adapter();
    if (!live) throw new Error('the delivery adapter stopped before the card was posted');
    platformMessageId = await live.deliver(
      target.messagingGroup.channel_type,
      target.messagingGroup.platform_id,
      null,
      'chat-sdk',
      JSON.stringify({
        type: 'ask_question',
        questionId: card.approvalId,
        title: card.title,
        question,
        options: card.options,
      }),
      undefined,
      // ensureUserDm may resolve the DM through a named instance (its registry lookup falls back across instances of a
      // channel type); dispatch is exact-key, so the card must be addressed to the instance that owns the conversation.
      target.messagingGroup.instance,
    );
    // eslint-disable-next-line no-catch-all/no-catch-all -- an undelivered card is reported to the caller, which decides
  } catch (err) {
    return { posted: false, reason: 'delivery-failed', err };
  }

  await createPendingApproval({
    approval_id: card.approvalId,
    session_id: null,
    request_id: card.requestId,
    action: card.action,
    payload: JSON.stringify(card.payload(target.userId)),
    created_at: new Date().toISOString(),
    agent_group_id: card.agentGroupId,
    channel_type: target.messagingGroup.channel_type,
    platform_id: target.messagingGroup.platform_id,
    instance: target.messagingGroup.instance ?? null,
    platform_message_id: platformMessageId ?? null,
    expires_at: card.expiresAt,
    status: 'pending',
    title: card.title,
    question,
    options_json: JSON.stringify(card.options),
  });
  void import('./card-pointer.js')
    .then(({ copyToOtherAnswerers }) => copyToOtherAnswerers(card.approvalId, [target.userId]))
    .catch((err: unknown) =>
      log.warn(`${card.logLabel} card copies to other answerers failed`, { approvalId: card.approvalId, err }),
    );
  return { posted: true, approverUserId: target.userId };
}

interface HostApprovalHandlerContext {
  payload: Record<string, unknown>;
  /** Still live here; resolution deletes it after the handler returns. */
  approval: PendingApproval;
  userId: string;
}

export type HostApprovalHandler = (ctx: HostApprovalHandlerContext) => Promise<void | ApprovalDeclined>;

export const ONECLI_ACTION = 'onecli_credential';

const hostApprovalHandlers = new Map<string, HostApprovalHandler>();
/** Actions whose cards only a click resolves: no host CLI answer counts, from anyone. */
const clickOnlyHostActions = new Set<string>();
/**
 * Host cards this process is answering or expiring right now, counted per call: a losing duplicate adds and removes
 * only its own count, never the winner's. Any other claimed row was cut off by a restart.
 */
const hostApprovalsInFlight = new Map<string, number>();

/** What an approved host card does. Clicks, `ncl approvals approve` and the sweep all resolve by the row. */
export function registerHostApprovalHandler(
  action: string,
  handler: HostApprovalHandler,
  opts: { clickOnly?: boolean } = {},
): void {
  if (action === ONECLI_ACTION) {
    throw new Error('OneCLI credential rows are resolved and expired by the OneCLI handler only.');
  }
  if (hostApprovalHandlers.has(action)) log.warn('Host approval handler re-registered (overwriting)', { action });
  hostApprovalHandlers.set(action, handler);
  if (opts.clickOnly) clickOnlyHostActions.add(action);
  else clickOnlyHostActions.delete(action);
}

export function isClickOnlyHostAction(action: string): boolean {
  return clickOnlyHostActions.has(action);
}

/** Runs `fn` with the approval marked in flight, so the sweep leaves it to this process. */
export async function withHostApprovalInFlight<T>(approvalId: string, fn: () => Promise<T>): Promise<T> {
  hostApprovalsInFlight.set(approvalId, (hostApprovalsInFlight.get(approvalId) ?? 0) + 1);
  try {
    return await fn();
  } finally {
    const left = (hostApprovalsInFlight.get(approvalId) ?? 1) - 1;
    if (left > 0) hostApprovalsInFlight.set(approvalId, left);
    else hostApprovalsInFlight.delete(approvalId);
  }
}

async function closeHostCard(row: PendingApproval, resolution: string): Promise<void> {
  await editApprovalCard(row, [row.title, row.question, resolution].filter(Boolean).join('\n\n'));
  await deletePendingApproval(row.approval_id);
}

const TIMED_OUT = '⏱️ Timed out — no response';
const OUTCOME_UNKNOWN =
  '✅ Approved, but the host restarted before this answer finished, so whether it was applied is unknown. Nothing was retried; check before asking again.';

/** Claims an overdue pending host card as expired, then closes it. False when something else claimed it first. */
export async function expireHostApproval(row: PendingApproval): Promise<boolean> {
  return withHostApprovalInFlight(row.approval_id, async () => {
    if (!(await transitionPendingApprovalStatus(row.approval_id, 'pending', 'expired'))) return false;
    await closeHostCard(row, TIMED_OUT);
    log.info('Host approval expired', { approvalId: row.approval_id, action: row.action });
    return true;
  });
}

export function getHostApprovalHandler(action: string): HostApprovalHandler | undefined {
  return hostApprovalHandlers.get(action);
}

/**
 * Each tick, over every registered host action's rows: an overdue pending card expires, and a claim this process is
 * not working on (a restart cut it off) is closed with what is known. An approved action is never replayed: whether it
 * was applied is unknown, and the card says so.
 */
export async function sweepHostApprovals(now = Date.now()): Promise<void> {
  for (const action of hostApprovalHandlers.keys()) {
    for (const row of await getPendingApprovalsByAction(action)) {
      if (row.session_id || hostApprovalsInFlight.has(row.approval_id)) continue;
      if (row.status === 'pending') {
        if (row.expires_at !== null && new Date(row.expires_at).getTime() <= now) await expireHostApproval(row);
        continue;
      }
      if (row.status === 'approved') {
        log.warn('Host approval was claimed before a restart and its outcome is unknown; closed without replaying it', {
          approvalId: row.approval_id,
          action,
        });
        await closeHostCard(row, OUTCOME_UNKNOWN);
      } else if (row.status === 'rejected') {
        await closeHostCard(row, '❌ Rejected');
      } else if (row.status === 'expired') {
        await closeHostCard(row, TIMED_OUT);
      }
    }
  }
}

/** True when every copy of the card was edited; a caller that must not lose the edit keeps its record and retries. */
/**
 * Closes every place the card is shown; false when one could not be. A place the platform no longer has counts as
 * closed. `closed` names places already closed, which are skipped, and gains each one closed here.
 */
export async function editApprovalCard(
  approval: PendingApproval,
  newBody: string,
  adapter = getDeliveryAdapter(),
  closed?: Set<string>,
): Promise<boolean> {
  if (!adapter) return false;
  // What follows the card's own title and question is the outcome; a body that rewrites them is the outcome whole.
  const head = [approval.title, approval.question].filter(Boolean).join('\n\n');
  const outcome = head && newBody.startsWith(`${head}\n\n`) ? newBody.slice(head.length + 2) : newBody;
  let edited = true;
  for (const place of await cardLocations(approval)) {
    const key = `${place.channelType} ${place.platformId} ${place.messageId}`;
    if (closed?.has(key)) continue;
    try {
      await closeCardPlace(adapter, approval.approval_id, place, newBody, outcome);
      closed?.add(key);
    } catch (err) {
      if (cardMessageGone(err)) {
        closed?.add(key);
        log.info('Approval card already gone from its platform', {
          approvalId: approval.approval_id,
          messageId: place.messageId,
        });
        continue;
      }
      edited = false;
      log.warn('Failed to edit approval card', { approvalId: approval.approval_id, messageId: place.messageId, err });
    }
  }
  return edited;
}

/** The longest resolution line a card edit appends; a card that budgets its own body reserves exactly this. */
export const APPROVAL_RESOLUTION_MAX_UNITS = 160;

export function headUnits(text: string, units: number): string {
  if (text.length <= units) return text;
  let end = Math.max(0, units);
  if (end > 0 && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
  return text.slice(0, end);
}

export function fitResolutionLine(line: string): string {
  return line.length <= APPROVAL_RESOLUTION_MAX_UNITS
    ? line
    : headUnits(line, APPROVAL_RESOLUTION_MAX_UNITS - 1).trimEnd() + '…';
}

/** An empty `userId` (the sweep finalizing an unanswered hold) drops the byline. */
export async function approvalResolutionLine(
  approval: PendingApproval,
  selectedOption: string,
  userId: string,
): Promise<string> {
  let selectedLabel = selectedOption;
  try {
    const parsed: unknown = JSON.parse(approval.options_json);
    const matched = Array.isArray(parsed)
      ? (parsed as NormalizedOption[]).find((o) => o?.value === selectedOption)
      : undefined;
    if (matched) selectedLabel = matched.selectedLabel || matched.label || selectedOption;
    // eslint-disable-next-line no-catch-all/no-catch-all -- corrupt metadata just means the raw value is the best label available
  } catch {
    /* fall through to the raw value */
  }
  const name = userId ? (await displayNameAcrossBots(userId)) || userId : '';
  return fitResolutionLine(name ? `${selectedLabel} — ${name}` : selectedLabel);
}

/**
 * The bridge edits no approval card on click; this edits the card the ROW
 * names, only once a click is bound and authorized, so a refused or losing
 * click leaves every card as it was.
 */
export async function editApprovalCardResolution(
  approval: PendingApproval,
  selectedOption: string,
  userId: string,
  note?: string,
): Promise<void> {
  const line = await approvalResolutionLine(approval, selectedOption, userId);
  const resolution = note ? fitResolutionLine(`${line}. ${note}`) : line;
  await editApprovalCard(approval, [approval.title, approval.question, resolution].filter(Boolean).join('\n\n'));
}
