/**
 * `post_as_owner` and `upload_as_owner`: an agent posts, edits or uploads in the owner's Slack name through the host,
 * never with the token itself. The host holds the exact request once, in the approval row, and sends that.
 *
 * Every request takes a card showing it in full: in the thread, or in the group's `sends_as_user_id` DM from a session
 * with no conversation.
 */
import crypto from 'crypto';

import { getAgentGroup } from '../../db/agent-groups.js';
import {
  getApprovalByRequestId,
  getPendingApproval,
  getPendingApprovalsByAction,
  getSession,
  deletePendingApprovalIfUnchanged,
  transitionPendingApprovalStatus,
} from '../../db/sessions.js';
import { getMessagingGroup } from '../../db/messaging-groups.js';
import { readContainerConfig } from '../../container-config.js';
import { recordHtmlArtifactRefusal, reenterGuardedDeliveryAction, registerDeliveryAction } from '../../delivery.js';
import { DENY, HOLD, defineGuardedAction, type GuardInput } from '../../guard/index.js';
import { htmlArtifactRefusal } from '../../html-artifact.js';
import { log } from '../../log.js';
import { scrubSecrets } from '../../secret-scrubber.js';
import { readOutboxFiles, sessionMessageExists, withExistingMailboxSession } from '../../session-manager.js';
import { SessionDbMissingError } from '../mailbox/index.js';
import type { PendingApproval, Session } from '../../types.js';
import {
  editApprovalCard,
  notifyAgent,
  registerApprovalHandler,
  registerApprovalResolvedHandler,
  requestApprovalOutcome,
} from '../approvals/primitive.js';
import { OWNER_APPROVAL_WINDOW_MS, formatApprovalWindow } from '../approvals/window.js';
import { NOBODY_WATCHING, cardBodyBudget, chatlessCardBudget, chatlessSender, taskBrief } from '../bash-gate/index.js';
import { resolveUserChannelType } from '../permissions/user-dm.js';
import { sessionIsOwnerSafe } from '../permissions/task-slack-subject.js';
import { NO_ANSWER, type SlackResult, type SlackUserApi } from '../../slack-user-api.js';
import { ownerApiFor, ownerPostAgent } from './owner-api.js';

const REQUEST_ACTION = 'request_post_as_owner';
const POST_AS_OWNER_APPROVAL = 'post-as-owner';
const REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const CHANNEL_RE = /^[CDG][A-Z0-9]{6,}$/;
const TS_RE = /^\d{9,11}\.\d{6}$/;
const MAX_TEXT_CHARS = 4000;
const MAX_FILE_BYTES = 50 * 1024 * 1024;
/** Names no API: a stale container or crafted call reaches it, and whether a direct write would work here is unknown. */
const NOT_TURNED_ON =
  "posting as the owner is not turned on for this agent: post through your workgroup's own posting route, as its Slack skill or posting notes describe; if that route fails, report its exact error";
const OPS = ['post', 'update', 'upload'] as const;
type Op = (typeof OPS)[number];
/** Facts only the host sets; an agent's request never carries them in. */
const HOST_FIELDS = ['fileSha256', 'fileSize', 'approvalId'] as const;

/** Payloads the approval handler built; only these may carry host fields into a replay. */
const hostReplays = new WeakSet<object>();
/** What Slack answered, by request id, so a request whose result failed to record is never sent twice. */
const finished = new Map<string, { ok: true; receipt: string } | { error: string }>();
/** Why an approved replay sent nothing, keyed by approval id, so the card's resolution says so. */
const refusals = new Map<string, string>();

interface Request {
  requestId: string;
  op: Op;
  channel: string;
  threadTs?: string;
  ts?: string;
  /** A thread reply that Slack also shows in the channel. Absent rather than false, so a held grant compares equal. */
  replyBroadcast?: true;
  text: string;
  file?: string;
  /** The name the card shows and Slack receives; `file` stays the outbox name the bytes are read from. */
  uploadName?: string;
  title?: string;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v !== '' ? v : undefined;
}

function parse(content: Record<string, unknown>): Request | string {
  const requestId = str(content.requestId);
  if (!requestId || !REQUEST_ID_RE.test(requestId)) return 'the request id is missing or invalid';
  const op = content.op as Op;
  if (!OPS.includes(op)) return 'op must be post, update or upload';
  const channel = str(content.channel);
  if (!channel || !CHANNEL_RE.test(channel))
    return 'channel must be a Slack channel or DM id (C…, G… or D…), not a name';
  const threadTs = str(content.threadTs);
  if (threadTs !== undefined && !TS_RE.test(threadTs))
    return 'thread_ts must be a Slack message ts such as 1712345678.123456';
  const ts = str(content.ts);
  if (op === 'update' && (!ts || !TS_RE.test(ts))) return 'editing a message needs its ts';
  if (op === 'update' && threadTs !== undefined) return 'an edit takes no thread_ts: the message stays where it is';
  const replyBroadcast = content.replyBroadcast;
  if (replyBroadcast !== undefined && typeof replyBroadcast !== 'boolean')
    return 'reply_broadcast must be true or false';
  if (replyBroadcast && op !== 'post')
    return 'reply_broadcast is only for a new thread reply, not an edit or an upload';
  if (replyBroadcast && threadTs === undefined)
    return 'reply_broadcast needs thread_ts: only a thread reply can also go to the channel';
  // The card shows, and the approval sends, the same scrubbed text: an approver never okays one text and sends another.
  const text = typeof content.text === 'string' ? scrubSecrets(content.text) : '';
  if (op !== 'upload' && !text.trim()) return 'text is required';
  if (text.length > MAX_TEXT_CHARS) return `text is over ${MAX_TEXT_CHARS} characters; split it into shorter posts`;
  const file = str(content.file);
  if (op === 'upload' && !file) return 'an upload needs a file';
  return {
    requestId,
    op,
    channel,
    threadTs,
    ts: op === 'update' ? ts : undefined,
    replyBroadcast: replyBroadcast === true ? true : undefined,
    text,
    file,
    uploadName: file === undefined ? undefined : scrubSecrets(file),
    title: str(content.title) === undefined ? undefined : scrubSecrets(str(content.title)!),
  };
}

/** The request exactly as it was held for the card; a replay must match it field for field. */
function held(req: Request, extra: { fileSha256?: string; fileSize?: number }): Record<string, unknown> {
  return { ...req, ...extra };
}

async function settle(session: Session, requestId: string, outcome: { ok: true; receipt: string } | { error: string }) {
  await withExistingMailboxSession(session.agent_group_id, session.id, (mailbox) => {
    if ('ok' in outcome) mailbox.markDelivered(requestId, outcome.receipt);
    else mailbox.markDeliveryFailed(requestId, outcome.error);
  });
}

/** A refusal reaches the waiting tool call and, for a replay, the agent and the card too. */
async function refuse(content: Record<string, unknown>, session: Session, why: string): Promise<void> {
  const requestId = str(content.requestId);
  if (requestId && REQUEST_ID_RE.test(requestId)) {
    await settle(session, requestId, { error: why }).catch((err) =>
      log.warn('post_as_owner refusal could not be recorded', { requestId, err }),
    );
  }
  if (typeof content.approvalId === 'string') {
    refusals.set(content.approvalId, `Nothing was sent: ${why}`);
    await notifyAgent(session, `Post as the owner refused: ${why}`).catch((err) =>
      log.warn('Failed to tell the agent its post was refused', { err }),
    );
  }
}

function outboxFile(session: Session, req: Request): Buffer | string {
  const files = readOutboxFiles(session.agent_group_id, session.id, req.requestId, [req.file!]);
  const data = files?.[0]?.data;
  if (!data) return `the file ${req.file} was not handed to the host`;
  if (data.length === 0) return 'the file is empty';
  if (data.length > MAX_FILE_BYTES) return `the file is over ${MAX_FILE_BYTES / 1024 / 1024} MB`;
  return data;
}

async function precheck(content: Record<string, unknown>, session: Session): Promise<boolean> {
  const done = typeof content.requestId === 'string' ? finished.get(content.requestId) : undefined;
  if (done) {
    // Already sent; only recording the result failed. Record it again rather than ask or send a second time.
    await settle(session, content.requestId as string, done);
    return false;
  }
  const replay = hostReplays.has(content);
  if (!replay) for (const field of HOST_FIELDS) delete content[field];
  if (!replay && typeof content.requestId === 'string') {
    // A card already went out for this request (a retry after its pending mark failed): never decide it again.
    const carded = await getApprovalByRequestId(content.requestId, session.id, POST_AS_OWNER_APPROVAL);
    if (carded) {
      if (carded.status === 'pending') {
        await withExistingMailboxSession(session.agent_group_id, session.id, (m) =>
          m.markPending(content.requestId as string),
        );
      }
      return false;
    }
  }
  const req = parse(content);
  if (typeof req === 'string') {
    await refuse(content, session, req);
    return false;
  }
  const group = await getAgentGroup(session.agent_group_id);
  const cfg = group ? readContainerConfig(group.folder) : undefined;
  if (!cfg?.post_as_owner) {
    await refuse(content, session, NOT_TURNED_ON);
    return false;
  }
  if (!group?.workgroup_id) {
    await refuse(content, session, 'posting as the owner needs this agent to belong to a workgroup');
    return false;
  }
  if (!ownerPostAgent(group.workgroup_id)) {
    await refuse(
      content,
      session,
      "posting as the owner needs a workgroup id of lowercase letters, digits and hyphens, at most 51 characters; this agent's workgroup id is not one",
    );
    return false;
  }
  if (!(await sessionIsOwnerSafe(session, cfg.slack_user_token?.also_allowed_in))) {
    await refuse(
      content,
      session,
      "this conversation is not one of the owner's own Slack contexts, so it cannot post as them",
    );
    return false;
  }
  if (req.op === 'upload') {
    const data = outboxFile(session, req);
    if (typeof data === 'string') {
      await refuse(content, session, data);
      return false;
    }
    content.fileSha256 = crypto.createHash('sha256').update(data).digest('hex');
    content.fileSize = data.length;
    return true;
  }
  return true;
}

function decide(input: GuardInput) {
  if (input.actor.kind !== 'agent') return DENY('posts as the owner are requested by an agent');
  return HOLD('the owner or an admin approves this exact post');
}

/** A card posted before cards carried their own deadline promised an hour. */
const UNDATED_CARD_WINDOW_MS = 60 * 60 * 1000;

function cardDeadlineMs(card: PendingApproval): number {
  return card.expires_at !== null ? Date.parse(card.expires_at) : Date.parse(card.created_at) + UNDATED_CARD_WINDOW_MS;
}

function grantCoversRequest(grant: PendingApproval, input: GuardInput): boolean {
  let was: Record<string, unknown>;
  try {
    was = JSON.parse(grant.payload) as Record<string, unknown>;
    // eslint-disable-next-line no-catch-all/no-catch-all -- an unreadable grant covers nothing
  } catch {
    return false;
  }
  if (Date.now() >= cardDeadlineMs(grant)) return false;
  const req = parse(input.payload);
  if (typeof req === 'string') return false;
  const now = held(req, {
    fileSha256: input.payload.fileSha256 as string | undefined,
    fileSize: input.payload.fileSize as number | undefined,
  });
  // A grant stored before upload names were scrubbed still covers the upload when scrubbing left its name unchanged.
  if (!('uploadName' in was) && now.uploadName === now.file) was = { ...was, uploadName: now.uploadName };
  const keys = new Set([...Object.keys(was), ...Object.keys(now)]);
  return [...keys].every((k) => was[k] === now[k]);
}

const postAsOwnerExecute = defineGuardedAction({
  action: 'post_as_owner.execute',
  grantActionName: POST_AS_OWNER_APPROVAL,
  decide,
  grantCoversRequest,
});

/** Card text shows the exact characters; a triple backtick inside would close the fence, so it is shown spaced. */
/**
 * The card shows the exact characters. A triple backtick would close the fence, and the chat library turns
 * `{{emoji:name}}` into an emoji even inside one, so both are shown broken by a zero-width space.
 */
function fence(text: string): string {
  return '```\n' + text.replace(/```/g, '`\u200b`\u200b`').replace(/\{\{(?=emoji:)/gi, '{\u200b{') + '\n```';
}

function cardTitle(req: Request): string {
  if (req.op === 'update') return '✏️ Edit your message';
  if (req.op === 'upload') return '📎 Upload as you';
  return '✉️ Post as you';
}

function cardBody(req: Request, size: number | undefined, sha: string | undefined, head: string[], who: string) {
  const where = `<#${req.channel}>${req.threadTs ? `, in the thread of ${req.threadTs}` : ''}`;
  const parts = [...head];
  if (req.op === 'update') parts.push(`Edit your message ${req.ts} in ${where} to exactly:`, fence(req.text));
  else if (req.op === 'upload') {
    parts.push(
      `Upload \`${req.uploadName}\` (${size} bytes, sha256 ${sha?.slice(0, 12)}) to ${where}${req.title ? `, titled "${req.title}"` : ''}.`,
    );
    if (req.text) parts.push('With this comment, exactly:', fence(req.text));
  } else {
    const alsoChannel = req.replyBroadcast
      ? `, and also send it to <#${req.channel}> (this may notify its members)`
      : '';
    parts.push(`Post to ${where}${alsoChannel}, exactly:`, fence(req.text));
  }
  parts.push(`_${who} Reject, or no answer within ${formatApprovalWindow(OWNER_APPROVAL_WINDOW_MS)}, sends nothing._`);
  return parts.join('\n\n');
}

async function requestHold(content: Record<string, unknown>, session: Session): Promise<void> {
  const req = parse(content) as Request;
  const size = content.fileSize as number | undefined;
  const sha = content.fileSha256 as string | undefined;
  const title = cardTitle(req);
  let delivery: { deliveryTarget: 'thread' } | { deliveryTarget: 'admin'; approverUserId: string };
  let question: string;
  if (session.messaging_group_id) {
    const platformId = (await getMessagingGroup(session.messaging_group_id))?.platform_id;
    question = cardBody(req, size, sha, [], 'Only an owner or admin of this agent can approve.');
    if (question.length > cardBodyBudget(platformId, title)) {
      return refuse(content, session, 'it is too long to show in full on a card; split it into shorter posts');
    }
    delivery = { deliveryTarget: 'thread' };
  } else {
    const approverUserId = await chatlessSender(session);
    if (!approverUserId) {
      return refuse(
        content,
        session,
        `${NOBODY_WATCHING} No one is set to approve posts from background sessions here.`,
      );
    }
    const brief = taskBrief(session);
    const head = [`_Asked by a background task with no conversation${brief ? `: ${brief}` : ''}_`];
    question = cardBody(req, size, sha, head, 'Only you can approve.');
    if (question.length > chatlessCardBudget(await resolveUserChannelType(approverUserId), title)) {
      return refuse(content, session, `${NOBODY_WATCHING} It is too long to show in full on a card.`);
    }
    delivery = { deliveryTarget: 'admin', approverUserId };
  }
  const outcome = await requestApprovalOutcome({
    session,
    agentName: session.agent_group_id,
    action: POST_AS_OWNER_APPROVAL,
    requestId: req.requestId,
    payload: held(req, { fileSha256: sha, fileSize: size }),
    title,
    question,
    ...delivery,
    expiresAt: new Date(Date.now() + OWNER_APPROVAL_WINDOW_MS).toISOString(),
  });
  if (outcome === 'posted') {
    await withExistingMailboxSession(session.agent_group_id, session.id, (m) => m.markPending(req.requestId));
    return;
  }
  await refuse(
    content,
    session,
    outcome === 'duplicate-request'
      ? 'this request is already waiting on a card'
      : 'the approval card could not be posted',
  );
}

type OwnerSendResult = SlackResult & { refusedHtml?: true };

async function send(
  api: SlackUserApi,
  session: Session,
  req: Request,
  sha: unknown,
  workgroupId: string | null,
): Promise<OwnerSendResult> {
  const linkRefusal = await htmlArtifactRefusal({ text: req.text }, undefined, workgroupId);
  if (linkRefusal) return { ok: false, error: scrubSecrets(linkRefusal), local: true, refusedHtml: true };
  if (req.op === 'update') return api.updateMessage(req.channel, req.ts!, req.text);
  if (req.op === 'post' && req.replyBroadcast) {
    return api.postMessage(req.channel, req.text, req.threadTs, undefined, { replyBroadcast: true });
  }
  if (req.op === 'post') return api.postMessage(req.channel, req.text, req.threadTs);
  // The bytes sent are the bytes hashed here, so a file rewritten after the guard read it is not what uploads.
  const data = outboxFile(session, req);
  if (typeof data === 'string') return { ok: false, error: data, local: true };
  if (crypto.createHash('sha256').update(data).digest('hex') !== sha) {
    return { ok: false, error: 'the file changed after it was approved', local: true };
  }
  const file = { filename: req.uploadName!, data };
  const refusal = await htmlArtifactRefusal({}, [file], workgroupId);
  if (refusal) return { ok: false, error: scrubSecrets(refusal), local: true, refusedHtml: true };
  return api.uploadFile(
    req.channel,
    { name: req.uploadName!, bytes: data },
    { threadTs: req.threadTs, title: req.title, comment: req.text || undefined },
  );
}

/**
 * Records a sent request's result. On the "send" path a failure throws, so the delivery loop retries and `finished`
 * re-records it; an approved replay has no retry, so it logs and lets the agent's notice carry the result.
 */
async function settleOrSurface(
  session: Session,
  requestId: string,
  outcome: { ok: true; receipt: string } | { error: string },
  replay: boolean,
): Promise<void> {
  try {
    await settle(session, requestId, outcome);
  } catch (err) {
    if (!replay) throw err;
    log.warn('post_as_owner result could not be recorded; the agent is told directly', { requestId, err });
  }
}

async function execute(content: Record<string, unknown>, session: Session): Promise<{ deferAck: true }> {
  const req = parse(content) as Request;
  const replay = typeof content.approvalId === 'string';
  const workgroupId = (await getAgentGroup(session.agent_group_id))?.workgroup_id ?? null;
  const agent = ownerPostAgent(workgroupId);
  let result: OwnerSendResult;
  try {
    result = agent
      ? await send(await ownerApiFor(agent), session, req, content.fileSha256, workgroupId)
      : { ok: false, error: 'this agent no longer belongs to a workgroup that can post as the owner', local: true };
    // eslint-disable-next-line no-catch-all/no-catch-all -- every failure is reported to the requester, never retried
  } catch (err) {
    log.warn('post_as_owner send failed', { requestId: req.requestId, err });
    result = { ok: false, error: NO_ANSWER };
  }
  if (!result.ok) {
    const why =
      result.error === NO_ANSWER
        ? 'Slack did not answer, so it may or may not have gone out; check the channel before asking again'
        : result.local
          ? `${result.error}; nothing was sent`
          : `Slack refused it (${result.error}); nothing was sent`;
    finished.set(req.requestId, { error: why });
    if (replay) refusals.set(content.approvalId as string, why);
    if (result.refusedHtml) {
      await recordHtmlArtifactRefusal(session, req.requestId, why);
      return { deferAck: true };
    }
    // Before recording, which can throw: the waiting tool call may have stopped listening before Slack answered.
    await notifyAgent(session, `Post as the owner failed: ${why}. Request ${req.requestId}.`);
    await settleOrSurface(session, req.requestId, { error: why }, replay);
    return { deferAck: true };
  }
  const receipt = result.ts ?? result.fileId ?? '';
  finished.set(req.requestId, { ok: true, receipt });
  await settleOrSurface(session, req.requestId, { ok: true, receipt }, replay);
  log.info('Posted as the owner', { requestId: req.requestId, op: req.op, channel: req.channel, replay });
  if (replay) {
    const done =
      req.op === 'upload'
        ? `uploaded (file ${receipt})`
        : `${req.op === 'update' ? 'edited' : 'posted'} (ts ${receipt})`;
    await notifyAgent(session, `Approved and ${done} in ${req.channel}. Request ${req.requestId}.`);
  }
  return { deferAck: true };
}

registerDeliveryAction(REQUEST_ACTION, execute, {
  guardAction: postAsOwnerExecute,
  precheck,
  requestHold,
  ownsAck: true,
  onDeny: (content, session, reason) =>
    refuse(
      content,
      session,
      typeof content.approvalId === 'string'
        ? `the approval no longer covers this request (${reason}); ask again for a fresh card`
        : reason,
    ),
});

registerApprovalHandler(
  POST_AS_OWNER_APPROVAL,
  async (ctx) => {
    const payload = { ...ctx.payload, approvalId: ctx.approval.approval_id };
    hostReplays.add(payload);
    await reenterGuardedDeliveryAction(REQUEST_ACTION)({ session: ctx.session, payload, approval: ctx.approval });
    const refused = refusals.get(ctx.approval.approval_id);
    if (refused) {
      refusals.delete(ctx.approval.approval_id);
      return { declined: refused };
    }
  },
  { adminClickOnly: true, namedApproverOnly: true },
);

/** A reject with a reason resolves twice (at the click and when the hold ends); the agent hears it once. */
const declined = new Set<string>();

registerApprovalResolvedHandler(async ({ approval, session, outcome }) => {
  if (outcome !== 'reject' || approval.action !== POST_AS_OWNER_APPROVAL) return;
  if (declined.has(approval.approval_id)) return;
  declined.add(approval.approval_id);
  await settle(session, approval.request_id, { error: 'Declined on the card; nothing was sent.' });
  await notifyAgent(session, `"${approval.title}" was declined. Nothing was sent. Request ${approval.request_id}.`);
});

/**
 * Closes the post cards whose window has passed. The claim comes first, so no click lands after it; then the agent's
 * request is settled once with the timeout, whatever happens to the card; then each place the card was posted is
 * edited once, a card the platform no longer has counting as closed (editApprovalCard logs it and goes on), and the
 * row goes. A row left `expired` by a host that stopped part-way is finished the same way on the next sweep.
 */
const EXPIRED_CARD_RETRY_MS = 60 * 60 * 1000;
/** Places of an expired card this process has closed, so a retry edits only the ones that failed. */
const closedPlaces = new Map<string, Set<string>>();

export async function expireOverduePostCards(now: number = Date.now()): Promise<number> {
  let count = 0;
  for (const card of await getPendingApprovalsByAction(POST_AS_OWNER_APPROVAL)) {
    if (!card.session_id || cardDeadlineMs(card) > now) continue;
    if (card.status === 'pending') {
      if (!(await transitionPendingApprovalStatus(card.approval_id, 'pending', 'expired'))) continue;
    } else if (card.status !== 'expired') {
      continue;
    }
    const window = formatApprovalWindow(cardDeadlineMs(card) - Date.parse(card.created_at));
    const session = await getSession(card.session_id);
    // Settling and telling are retried, each sweep, until both land; the note's id is fixed, so a note a stopped host
    // already wrote is found rather than written twice.
    const noteId = `post-timeout-${card.approval_id}`;
    let settled = !session;
    let told = !session;
    // A note is written only after the request is settled, so one already there means both are done: settling again
    // would only rewrite when it was.
    if (session) told = await sessionMessageExists(session.agent_group_id, session.id, noteId).catch(() => false);
    if (session && told) settled = true;
    if (session && !told) {
      try {
        await withExistingMailboxSession(session.agent_group_id, session.id, (mailbox) =>
          mailbox.markDeliveryFailedIfUnsettled(card.request_id, `No answer within ${window}; nothing was sent.`),
        );
        settled = true;
        // eslint-disable-next-line no-catch-all/no-catch-all -- refuse to drop the row unsettled: it stays expired and the next sweep settles it again, a session whose mailbox is gone having nobody to tell.
      } catch (err) {
        settled = err instanceof SessionDbMissingError;
        if (!settled) log.warn('post_as_owner timeout could not be recorded', { requestId: card.request_id, err });
      }
      if (settled) {
        told = await notifyAgent(
          session,
          `"${card.title}" got no answer within ${window}. Nothing was sent. Request ${card.request_id}.`,
          { id: noteId },
        ).then(
          () => true,
          (err) => {
            log.warn('Failed to tell the agent its post timed out', { err });
            return false;
          },
        );
      }
    }
    const closedText = [card.title, card.question, `🕒 No answer within ${window}; nothing was sent.`].join('\n\n');
    const closed = closedPlaces.get(card.approval_id) ?? new Set<string>();
    closedPlaces.set(card.approval_id, closed);
    // Read again: the card's message id may have been saved since the list was read.
    const current = (await getPendingApproval(card.approval_id)) ?? card;
    const edited = await editApprovalCard(current, closedText, undefined, closed);
    // The row is what makes the next sweep finish a step that failed; an hour past the deadline it is given up, logged.
    if (!(edited && told) && now - cardDeadlineMs(card) < EXPIRED_CARD_RETRY_MS) continue;
    if (!(edited && told)) {
      log.warn('post_as_owner expired card given up unfinished', {
        approvalId: card.approval_id,
        edited,
        told,
        settled,
      });
    }
    if (!(await deletePendingApprovalIfUnchanged(current))) continue;
    closedPlaces.delete(card.approval_id);
    count++;
  }
  return count;
}
