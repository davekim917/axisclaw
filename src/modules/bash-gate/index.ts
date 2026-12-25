/**
 * Admin-approval gates for in-container Bash: `request_bash_gate` (soft
 * sensitive, e.g. email send) and `request_destructive_gate`. Distinct action
 * names so cards, logs and policy can differ; shared ack mechanics.
 *
 * The container hook writes the request (requestId === messages_out.id) and
 * polls inbound.db's `delivered` table for requestId; approve, reject or
 * timeout writes the decision there. Without a registered handler the
 * container-side hook blocks until its own timeout on every send.
 */

import { createHash } from 'crypto';

import { containerStartedAtMs, getContainerIdentity, hasPendingAdoption } from '../../container-runner.js';
import { registerDeliveryAction } from '../../delivery.js';
import { unguarded } from '../../guard/index.js';
import { getMessagingGroup } from '../../db/messaging-groups.js';
import { withExistingMailboxSession } from '../../session-manager.js';
import { log } from '../../log.js';
import { readSessionInbound, SessionDbMissingError, SessionDbUnopenableError } from '../mailbox/index.js';
import { getAgentGroup } from '../../db/agent-groups.js';
import { withCentralSync } from '../../db/central-lease.js';
import { readContainerConfig, resolveGroupTimezone } from '../../container-config.js';
import { formatLocalTime } from '../../timezone.js';
import { hasAdminPrivilege } from '../permissions/db/user-roles.js';
import { resolveUserChannelType } from '../permissions/user-dm.js';
import { getUser } from '../permissions/db/users.js';
import type { PendingApproval, Session } from '../../types.js';
import {
  deletePendingApproval,
  getApprovalByRequestId,
  getPendingApproval,
  getPendingApprovalsByAction,
  getPendingApprovalsBySession,
  getSession,
  transitionPendingApprovalStatus,
  updateApprovalIfUnchanged,
} from '../../db/sessions.js';

import {
  APPROVAL_RESOLUTION_MAX_UNITS,
  editApprovalCard,
  editApprovalCardResolution,
  headUnits,
  registerApprovalHandler,
  registerApprovalResolvedHandler,
  requestApproval,
  notifyAgent,
  type ApprovalDeclined,
  type ApprovalHandlerContext,
  type ApprovalKept,
} from '../approvals/primitive.js';
import { finalizeReject } from '../approvals/finalize.js';
import {
  EMAIL_CARD_WINDOW_MS,
  EMAIL_YES_WINDOW_MS,
  OWNER_APPROVAL_WINDOW_MS,
  formatApprovalWindow,
} from '../approvals/window.js';

// A request that names no window comes from a hook that predates it, and that hook waits one hour.
const LEGACY_GATE_WAIT_MS = 60 * 60 * 1000;

/** How long the hook that filed a request waits for its answer, which is as long as its card may stay open. */
function gateWindowMs(waitMs: unknown): number {
  return typeof waitMs === 'number' && Number.isFinite(waitMs) && waitMs >= 1
    ? Math.min(Math.floor(waitMs), OWNER_APPROVAL_WINDOW_MS)
    : LEGACY_GATE_WAIT_MS;
}
const GATE_CARD_TITLE_MAX_CHARS = 140;
// The card body (summary, command preview, footer) is budgeted in UTF-16 units so
// that both the posted card and its approve/reject edit (title, body and resolution
// line as one message) fit the platform's text limit; past it the footer, the
// command's tail or the resolution line would be dropped silently.
const GATE_COMMAND_PREVIEW_MIN_UNITS = 600;

const WITHDRAW_ACTION = 'gate-withdraw';
/** Withdraw cards being posted, so two quick messages from one sender post one card. */
const offering = new Set<string>();
const WITHDRAW_OPTIONS = [
  { label: 'Withdraw', selectedLabel: '↩️ Withdrawn', value: 'approve', style: 'danger' as const },
];

const pendingTimeouts = new Map<string, NodeJS.Timeout>();

/**
 * Lets the router skip the gate query in the common case. Not persisted, so after a host restart an adopted
 * container's open gate is missing here and a follow-up offers no Withdraw.
 */
const sessionsWithActiveGates = new Set<string>();

export function sessionHasActiveGates(sessionId: string): boolean {
  return sessionsWithActiveGates.has(sessionId);
}

interface BashGatePayload {
  requestId: string;
  label: string;
  summary: string;
  command: string;
  sessionId: string;
  /** The receipt of the request this card was rendered from; absent on cards posted before receipts existed. */
  receipt?: string;
  /** The filing hook's wait; absent on cards posted before hooks named one. */
  windowMs?: number;
  /** Set when the hook filed the instant its wait ends, so it rechecks its clock after it reads an answer. */
  deadlineFiled?: true;
  /** Set on an email card that outlives its hook. */
  openEmail?: OpenEmail;
}

/** The hook waiting on a card: the request it filed, that request's receipt, and when it stops waiting. */
interface GateWaiter {
  requestId: string;
  receipt: string;
  deadlineMs: number;
  toolUseId?: string;
}

/**
 * An email card that stays open after its hook gave up. On an `approved` row the yes is unused: moving the row to
 * `delivered` uses it up, and that happens before any hook is answered.
 */
interface OpenEmail {
  /** The request without its id, tool call and wait: a later request with the same key is the same email. */
  key: string;
  waiter: GateWaiter | null;
  /** A yes kept for a later run: `given` until the agent has been told to run the send again. */
  yes?: 'given' | 'told';
}

/**
 * A hook that files no deadline checks its clock only before it reads, so it can take an approval that committed after
 * the card closed. Its card is never approved; the agent files a fresh one by running the action again.
 */
const LEGACY_WAITER_REFUSAL =
  'not approved: the request came from a gate hook older than this release, which cannot be approved safely. Nothing ran. Run the action again; it files a fresh card.';

/**
 * Names the exact request a card is rendered from. The container's gate hook computes the same value over the request
 * it filed and releases its command only when an approval carries a match, so a request rewritten in the
 * agent-writable outbound DB before the host read it approves nothing. Every producer writes
 * `JSON.stringify(request)`, which re-serializing the parsed object reproduces byte for byte.
 */
export function gateReceipt(content: Record<string, unknown>): string {
  return 'gate-v1:' + createHash('sha256').update(JSON.stringify(content), 'utf8').digest('hex');
}

/**
 * Runs long after the dispatching drain, in its own short session. Existing-only:
 * a session whose mailbox is gone has no container polling for the decision.
 */
/**
 * Writes a gate's answer. An approval with `deadline` is judged against it again once the mailbox is open, since
 * opening it can wait: past it, the hook has stopped waiting, so the gate times out instead. False when it did.
 */
async function writeGateAck(
  session: Session,
  requestId: string,
  outcome: 'approved' | 'rejected' | 'timeout',
  errorText?: string,
  receipt: string | null = null,
  deadline?: { atMs: number; timeoutText: string },
): Promise<boolean> {
  let approved = outcome === 'approved';
  await withExistingMailboxSession(session.agent_group_id, session.id, (mailbox) => {
    if (approved && deadline && Date.now() >= deadline.atMs) approved = false;
    if (approved) {
      mailbox.markGateApproved(requestId, receipt);
    } else {
      mailbox.markDeliveryFailed(requestId, outcome === 'approved' ? deadline!.timeoutText : (errorText ?? outcome));
    }
  });
  return approved || outcome !== 'approved';
}

function clearPending(requestId: string): void {
  const handle = pendingTimeouts.get(requestId);
  if (handle) {
    clearTimeout(handle);
    pendingTimeouts.delete(requestId);
  }
}

function armGateTimer(
  category: GateCategory,
  requestId: string,
  deadlineMs: number,
  onDeadline: () => Promise<unknown>,
): void {
  const timer = setTimeout(
    () => {
      pendingTimeouts.delete(requestId);
      onDeadline().catch((err) => log.error(`${category.logPrefix} gate timeout handler failed`, { requestId, err }));
    },
    Math.max(0, deadlineMs - Date.now()),
  );
  timer.unref(); // don't block process shutdown on a pending gate
  pendingTimeouts.set(requestId, timer);
}

interface GateCategory {
  deliveryAction: string;
  approvalAction: string;
  defaultLabel: string;
  defaultSummary: string;
  logPrefix: string;
  titleEmoji: string;
  kindNoun: string;
  /** Owner or admin of the agent group only, though the card is posted in the thread. */
  adminClickOnly?: boolean;
  /** From a session with no conversation, the card goes to the group's `sends_as_user_id` instead of being refused. */
  chatlessToSender?: boolean;
  /**
   * The request may carry `pureSend`, which the container's email gate sets only when the command is the send alone and
   * its summary shows all of it, or `fullSummary`, the whole send when only a cut `summary` fits beside the command.
   * Either one, when it fits, is the card without the command.
   */
  summaryMayStandForCommand?: boolean;
  /**
   * The card never shows the command, and a whole `what` too long for the card is posted beside it as a file. With
   * `refusal`, a request the card cannot show whole is refused before any card; without, its card is the summary alone.
   */
  withoutCommand?: { refusal?: string; what: 'email' | 'post' };
  /** The card outlives its hook when the request holds all that is sent: see `emailCardLife`. */
  staysOpen?: boolean;
}

function tailUnits(text: string, units: number): string {
  if (text.length <= units) return text;
  let start = text.length - Math.max(0, units);
  if (start < text.length && /[\uDC00-\uDFFF]/.test(text[start])) start++;
  return text.slice(start);
}

// Head+tail preview: a long command's final arguments are often the most
// consequential part.
function commandPreview(command: string, units: number): string {
  if (command.length <= units) return command;
  const marker = '\n…[middle omitted; full command retained in the approval record]…\n';
  const headLength = Math.floor((units - marker.length) / 2);
  return headUnits(command, headLength) + marker + tailUnits(command, units - marker.length - headLength);
}

// The adapters' configured maxTextLength (Slack 2800, Discord 1900), copied because adapters are skill-installed and
// may be absent; 1900 also covers any other platform.
const SLACK_MESSAGE_MAX_UNITS = 2800;
const OTHER_MESSAGE_MAX_UNITS = 1900;

export function cardBodyBudget(platformId: string | undefined, title: string): number {
  const limit = platformId?.startsWith('slack:') ? SLACK_MESSAGE_MAX_UNITS : OTHER_MESSAGE_MAX_UNITS;
  // The edit is `title\n\nbody\n\nresolution`; Discord's post wraps the title as `**title**\n\n`, which is shorter.
  return limit - title.length - '\n\n\n\n'.length - APPROVAL_RESOLUTION_MAX_UNITS;
}

function cardFooter(category: GateCategory, windowMs: number, life: EmailCardLife): string {
  const unanswered = `Reject, or no answer within ${formatApprovalWindow(windowMs)}, cancels the`;
  if (life === 'open')
    return `_${unanswered} email. If the agent has stopped waiting when you approve, it can send exactly this email, once, within ${formatApprovalWindow(EMAIL_YES_WINDOW_MS)}._`;
  if (life === 'has-file')
    return `_${unanswered} email. An attached file could change later, so this card closes when the agent stops waiting._`;
  const who = category.adminClickOnly ? ' Only an owner or admin of this agent can approve.' : '';
  return `_${unanswered} ${category.kindNoun.toLowerCase()}.${who}_`;
}

function buildCardBody(
  footer: string,
  summary: string,
  command: string,
  budget: number,
  standalone: { pureSend: boolean; fullSummary: string | null },
  /** Heads a card that does not stand alone: where the whole message is, when the summary cuts it. */
  lead: string | null = null,
): { body: string; standsAlone: boolean } {
  const separator = '\n\n';
  for (const alone of [standalone.fullSummary, standalone.pureSend ? summary : null]) {
    if (alone === null) continue;
    const card = [alone, footer].join(separator);
    if (card.length <= budget) return { body: card, standsAlone: true };
  }
  const fence = (body: string) => '```\n' + body + '\n```';
  const fixed =
    footer.length +
    separator.length +
    (command ? fence('').length + separator.length : 0) +
    (lead === null ? 0 : lead.length + separator.length);
  const summaryUnits = budget - fixed - Math.min(GATE_COMMAND_PREVIEW_MIN_UNITS, command.length);
  const shownSummary = summary.length <= summaryUnits ? summary : headUnits(summary, summaryUnits - 1) + '…';
  const parts: string[] = lead === null ? [shownSummary] : [lead, shownSummary];
  if (command) {
    // The full command is persisted in the approval payload; the card preview
    // keeps head and tail so the approver never infers omitted final arguments.
    parts.push(fence(commandPreview(command, budget - fixed - shownSummary.length)));
  }
  parts.push(footer);
  return { body: parts.join(separator), standsAlone: false };
}

export const CARD_NEEDS_COMMAND =
  "Email send refused before any card: this card could not show the send without its shell command, and an email card never shows one. Send it again as its own Bash command in the shape the communication skill's email.md gives: the export line, a BODY heredoc, and the gws gmail call with plain values.";

const NATIVE_TOOL_REQUEST = /^tool:\S+$/;

/** 'waiting': the card closes with its hook, like every other gate's. */
type EmailCardLife = 'open' | 'has-file' | 'waiting';

/**
 * Whether a yes may be used by a later run. The request names a file only by its path, so one swapped in between would
 * go out unseen; a native tool's request names the tool and not its whole input. Either sign of a file counts.
 */
function emailCardLife(category: GateCategory, content: Record<string, unknown>, command: string): EmailCardLife {
  if (!category.staysOpen || !Number.isFinite(content.deadlineAt)) return 'waiting';
  if (!command || NATIVE_TOOL_REQUEST.test(command)) return 'waiting';
  const call = command.slice(Math.max(0, command.indexOf('gws')));
  const listed = [content.summary, content.fullSummary, content.wholeEmail].some(
    (text) => typeof text === 'string' && /^Attachments: /m.test(text.split(/^Message\b/m)[0]),
  );
  return listed || /(?:^|[\s'"])(?:-a|--attach)(?![\w-])/.test(call) ? 'has-file' : 'open';
}

function sameEmailKey(content: Record<string, unknown>): string {
  const { requestId: _id, toolUseId: _call, waitMs: _wait, deadlineAt: _deadline, ...shown } = content;
  return gateReceipt(shown);
}

function wholeText(what: string): string {
  return `📎 The whole ${what}, exactly as it will be sent, for the approval card that follows.`;
}

function wholeFilename(what: string, requestId: string): string {
  return `${what}-${requestId.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 64)}.txt`;
}

function wholeLead(what: string, filename: string): string {
  return `📎 The whole ${what} is in the file \`${filename}\` posted here with this card.`;
}

function buildCardTitle(category: GateCategory, label: string): string {
  const title = `${category.titleEmoji} ${label}`;
  const codePoints = Array.from(title);
  if (codePoints.length <= GATE_CARD_TITLE_MAX_CHARS) return title;
  return (
    codePoints
      .slice(0, GATE_CARD_TITLE_MAX_CHARS - 1)
      .join('')
      .trimEnd() + '…'
  );
}

export const NOBODY_WATCHING =
  'Refused, and retrying will not change it: this session has no conversation, so nobody is watching to approve ' +
  'this. Hand the step to a person: say in your report exactly what needs to run and why, then stop.';
const TASK_BRIEF_MAX_UNITS = 200;

export function taskBrief(session: Session): string | null {
  try {
    const prompt = readSessionInbound(
      { agentGroupId: session.agent_group_id, sessionId: session.id },
      (mailbox) => mailbox.getLatestTaskEvent()?.prompt ?? null,
    );
    const line = prompt
      ?.split('\n')
      .find((l) => l.trim())
      ?.trim();
    if (!line) return null;
    return line.length <= TASK_BRIEF_MAX_UNITS ? line : headUnits(line, TASK_BRIEF_MAX_UNITS - 1) + '…';
  } catch (err) {
    log.warn('Gate card could not read the task that asked', { sessionId: session.id, err });
    return null;
  }
}

export function chatlessCardBudget(dmChannelType: string | null, title: string): number {
  return cardBodyBudget(dmChannelType?.startsWith('slack') ? 'slack:' : undefined, title);
}

/** The group's `sends_as_user_id`, while that person is an owner or admin of the group; null otherwise. */
export async function chatlessSender(session: Session): Promise<string | null> {
  const group = await getAgentGroup(session.agent_group_id);
  const approverUserId = group ? readContainerConfig(group.folder).sends_as_user_id : undefined;
  if (!approverUserId) return null;
  const allowed = await withCentralSync(
    () => hasAdminPrivilege(approverUserId, session.agent_group_id),
    'chat-less send approver',
  );
  return allowed ? approverUserId : null;
}

/** How much of a post a card describes in place of the post: enough to recognise it, never a copy. */
const POST_PREVIEW_UNITS = 300;

/**
 * Text shown as typed in a card's chat Markdown: an invisible space before each character chat would read as markup or
 * an emoji placeholder, and after each & and each < that would ping or link, so no entity is decoded and no mention or
 * link is parsed. Every character shows as itself. Plain text, never a code block a fence could end.
 */
function shownAsTyped(text: string): string {
  return text
    .replace(/[*_~`|>{}[\]\\]/g, (ch) => `\u200b${ch}`)
    .replace(/&/g, '&\u200b')
    .replace(/<(?=[!@#a-z])/gi, '<\u200b');
}

/** The start of `text` as quoted lines, with a line saying how much is left out. */
function previewLines(text: string): string[] {
  const shown = headUnits(text, POST_PREVIEW_UNITS);
  const quoted = shownAsTyped(shown)
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
  const left = text.length - shown.length;
  return [quoted, ...(left > 0 ? [`(${left.toLocaleString('en-US')} more characters not shown)`] : [])];
}

/** The post's parts as the hook sent them beside the summary; null when it sent none, or not in this shape. */
function postFieldsOf(value: unknown): { text: string; channel?: string; notification?: string } | null {
  if (!value || typeof value !== 'object') return null;
  const { text, channel, notification } = value as Record<string, unknown>;
  if (typeof text !== 'string') return null;
  return {
    text,
    ...(typeof channel === 'string' ? { channel } : {}),
    ...(typeof notification === 'string' ? { notification } : {}),
  };
}

/**
 * A post card that cannot show the post itself (a DM, or a thread where its file could not be posted): the summary's
 * opening line, what the post is and where it goes, and the start of its text and notification, never a copy of it.
 * Its parts come only from the hook's `postFields`, never from the summary's text.
 */
function postDescription(summary: string, postFields: unknown): string {
  const fields = postFieldsOf(postFields);
  const where = fields?.channel !== undefined ? `\`${fields.channel.replace(/`/g, 'ʼ')}\`` : 'Slack';
  const count = (t: string) => t.length.toLocaleString('en-US');
  if (fields === null) {
    return [
      summary.split('\n\n')[0],
      'Post to Slack as you: not previewable on this card. It is sent exactly as the agent wrote it.',
    ].join('\n\n');
  }
  return [
    summary.split('\n\n')[0],
    `Post to ${where} as you: ${count(fields.text)} characters with Slack formatting, not previewable on this card. It is sent exactly as the agent wrote it.`,
    'It starts:',
    ...previewLines(fields.text),
    ...(fields.notification === undefined
      ? []
      : [`Notification text, ${count(fields.notification)} characters, starts:`, ...previewLines(fields.notification)]),
  ].join('\n\n');
}

/**
 * The card for a gate filed where nobody is watching, or the refusal the agent reads instead. Only a post goes to a
 * person, and only to the one whose credentials it posts with; the card shows its whole text, because that person has
 * no thread around it to fill in what a cut leaves out.
 */
async function chatlessCard(
  category: GateCategory,
  windowMs: number,
  session: Session,
  title: string,
  post: {
    /** The post's summary when it shows the whole post. */
    shown: string | null;
    summary: string;
    sendParts: unknown;
    postFields: unknown;
  },
): Promise<string | { approverUserId: string; question: string }> {
  if (!category.chatlessToSender) return NOBODY_WATCHING;
  const approverUserId = await chatlessSender(session);
  if (!approverUserId) return `${NOBODY_WATCHING} No one is set to approve posts from background sessions here.`;
  const hasText = Array.isArray(post.sendParts) && typeof post.sendParts[0] === 'string';
  // As on main: a background post is carded only when the hook read the exact text it sends.
  if (!hasText) return `${NOBODY_WATCHING} The post's text could not be read from the command to show on a card.`;

  const footer = `_Reject, or no answer within ${formatApprovalWindow(windowMs)}, cancels the ${category.kindNoun}._`;
  // No line of the task's prompt: it can be the very command the card must not show.
  const card = (body: string) => ['_Asked by a background task with no conversation_', body, footer].join('\n\n');
  const dmChannel = await resolveUserChannelType(approverUserId);
  // The post as the hook shows it whole, when that fits; else a description, which always does.
  if (post.shown !== null && card(post.shown).length <= chatlessCardBudget(dmChannel, title)) {
    return { approverUserId, question: card(post.shown) };
  }
  return { approverUserId, question: card(postDescription(post.summary, post.postFields)) };
}

function createGateHandler(category: GateCategory) {
  return async function handleGateRequest(
    content: Record<string, unknown>,
    session: Session,
  ): Promise<{ deferAck: true }> {
    // Taken before anything reads the request, over the same object every field below is rendered from.
    const receipt = gateReceipt(content);
    const label = typeof content.label === 'string' ? content.label : category.defaultLabel;
    const summary =
      typeof content.summary === 'string' && content.summary.trim() ? content.summary : category.defaultSummary;
    // Keep the full command: truncating would drop consequential trailing flags.
    const command = typeof content.command === 'string' ? content.command : '';
    const requestId = typeof content.requestId === 'string' ? (content.requestId as string) : '';
    if (!requestId) {
      log.warn(`${category.deliveryAction} missing requestId`, { content });
      // Still defer: the container polls for a decision on its own requestId,
      // and auto-acking would falsely unblock it.
      return { deferAck: true };
    }

    if (filedByEarlierContainer(session.id, requestId)) {
      await writeGateAck(session, requestId, 'rejected', STOPPED_BEFORE_POSTED_ERROR);
      log.info('Gate request from a replaced container refused', { sessionId: session.id, requestId });
      return { deferAck: true };
    }
    const windowMs = gateWindowMs(content.waitMs);
    // The hook's own deadline, when it filed one, can only shorten the window: it was fixed before the request was.
    const filedDeadlineMs =
      typeof content.deadlineAt === 'number' && Number.isFinite(content.deadlineAt) ? content.deadlineAt : Infinity;
    // One instant the timer, the card's stored deadline and the click check all use, fixed before anything is awaited.
    const now = Date.now();
    const deadlineMs = Math.min(now + windowMs, (requestedAtMs(requestId) ?? now) + windowMs, filedDeadlineMs);
    const remainingMs = deadlineMs - now;
    // The card states the time it has left, which is less than its window when the request reached the host late.
    const shownMs = remainingMs;
    if (remainingMs <= 0) {
      await writeGateAck(session, requestId, 'timeout', EXPIRED_BEFORE_POSTED_ERROR);
      log.info('Gate request expired before it was posted', { sessionId: session.id, requestId });
      return { deferAck: true };
    }
    const life = emailCardLife(category, content, command);
    const waiter: GateWaiter = {
      requestId,
      receipt,
      deadlineMs,
      ...(typeof content.toolUseId === 'string' ? { toolUseId: content.toolUseId } : {}),
    };
    const emailKey = life === 'open' ? sameEmailKey(content) : null;
    if (emailKey !== null && (await answerFromEarlierCard(category, session, emailKey, waiter)))
      return { deferAck: true };
    const cardMs = life === 'open' ? EMAIL_CARD_WINDOW_MS : shownMs;
    const footer = cardFooter(category, cardMs, life);
    const title = buildCardTitle(category, label);
    const platformId = session.messaging_group_id
      ? (await getMessagingGroup(session.messaging_group_id))?.platform_id
      : undefined;
    const budget = cardBodyBudget(platformId, title);
    const standalone =
      category.summaryMayStandForCommand === true
        ? {
            pureSend: content.pureSend === true,
            fullSummary:
              typeof content.fullSummary === 'string' && content.fullSummary.trim() ? content.fullSummary : null,
          }
        : { pureSend: false, fullSummary: null };
    const wholeEmail =
      category.summaryMayStandForCommand === true && typeof content.wholeEmail === 'string' && content.wholeEmail.trim()
        ? content.wholeEmail
        : null;
    // The text alone goes in the file beside the card, which the summary says, so the file is always posted with it.
    const textInFile =
      category.summaryMayStandForCommand === true && content.textInFile === true && wholeEmail !== null;
    const cardCommand = category.withoutCommand ? '' : command;
    let card = buildCardBody(footer, summary, cardCommand, budget, standalone);
    // The whole request as its card would show it with no command; null when the hook gave no summary that stands alone.
    const shownWhole =
      typeof content.summary === 'string' && content.summary.trim()
        ? textInFile
          ? summary
          : (standalone.fullSummary ?? (standalone.pureSend ? summary : null))
        : null;
    let chatless: { approverUserId: string; question: string } | null = null;
    if (!session.messaging_group_id) {
      const decided = await chatlessCard(category, shownMs, session, title, {
        shown: textInFile ? null : shownWhole,
        summary,
        sendParts: content.sendParts,
        postFields: content.postFields,
      });
      if (typeof decided === 'string') {
        await writeGateAck(session, requestId, 'rejected', decided);
        log.info(`${category.logPrefix} gate refused: the session has no conversation`, {
          sessionId: session.id,
          requestId,
        });
        return { deferAck: true };
      }
      chatless = decided;
    }
    if (category.withoutCommand?.refusal) {
      // A native tool's card is its summary alone, so that summary has to show something.
      const nativeTool = NATIVE_TOOL_REQUEST.test(command);
      const what = category.withoutCommand.what;
      const unshowable = nativeTool
        ? !(typeof content.summary === 'string' && content.summary.trim())
        : textInFile
          ? shownWhole === null ||
            !buildCardBody(
              footer,
              summary,
              '',
              budget,
              standalone,
              wholeLead(what, wholeFilename(what, requestId)),
            ).body.includes(summary)
          : shownWhole === null || (chatless === null && !card.standsAlone && wholeEmail === null);
      if (unshowable) {
        await writeGateAck(session, requestId, 'rejected', category.withoutCommand.refusal);
        log.info(`${category.logPrefix} gate refused: the card would need the command`, {
          sessionId: session.id,
          requestId,
        });
        return { deferAck: true };
      }
    }
    await supersedeOrphanedGates(session);
    sessionsWithActiveGates.add(session.id);

    // Schedule the timeout before dispatching, so a throw below still
    // auto-resolves the container side.
    armGateTimer(category, requestId, deadlineMs, () =>
      emailKey === null
        ? expireGate(category, session.id, requestId, session, windowMs)
        : stopWaiting(category, session, requestId),
    );

    const payload: BashGatePayload = {
      requestId,
      label,
      summary,
      command,
      sessionId: session.id,
      receipt,
      windowMs,
      ...(Number.isFinite(filedDeadlineMs) ? { deadlineFiled: true as const } : {}),
      ...(emailKey === null ? {} : { openEmail: { key: emailKey, waiter } }),
    };

    // A card that does not stand alone shows a cut summary, and a command preview drops the middle of a long command.
    const what = category.withoutCommand?.what ?? 'email';
    const before =
      chatless === null && (textInFile || !card.standsAlone) && wholeEmail !== null
        ? {
            text: wholeText(what),
            files: [{ filename: wholeFilename(what, requestId), data: Buffer.from(wholeEmail, 'utf8') }],
            // A post keeps its card when the file cannot be posted: the card then describes the post.
            ...(category.withoutCommand?.what === 'post'
              ? {
                  withoutIt: buildCardBody(footer, postDescription(summary, content.postFields), '', budget, {
                    pureSend: true,
                    fullSummary: null,
                  }).body,
                }
              : {}),
          }
        : undefined;
    if (before)
      card = buildCardBody(footer, summary, cardCommand, budget, standalone, wholeLead(what, before.files[0].filename));

    const approvalDelivered = await requestApproval({
      session,
      agentName: session.agent_group_id,
      action: category.approvalAction,
      requestId,
      // The card's own deadline, so a click after it, a host restart having dropped the timer, claims nothing.
      expiresAt: new Date(emailKey === null ? deadlineMs : now + cardMs).toISOString(),
      payload: payload as unknown as Record<string, unknown>,
      title,
      question: chatless?.question ?? card.body,
      ...(before ? { before } : {}),
      // In-thread: thread access IS the authority for work-level gates
      // (response-handler.ts doesn't check clicker identity) unless the category
      // is adminClickOnly. Self-mod and credential approvals stay admin-DM.
      ...(chatless
        ? { deliveryTarget: 'admin' as const, approverUserId: chatless.approverUserId }
        : { deliveryTarget: 'thread' as const }),
    });
    if (!approvalDelivered) {
      clearPending(requestId);
      sessionsWithActiveGates.delete(session.id);
      await writeGateAck(
        session,
        requestId,
        'rejected',
        `${category.approvalAction} delivery failed: approval request could not be posted.`,
      );
      return { deferAck: true };
    }

    // Mark 'pending' so the delivery loop's dedup skips it; otherwise every
    // poll re-dispatches the gate and posts another card.
    await withExistingMailboxSession(session.agent_group_id, session.id, (mailbox) => mailbox.markPending(requestId));

    return { deferAck: true };
  };
}

function createApprovalHandler(logPrefix: string) {
  return async function handleGateApproval(
    ctx: ApprovalHandlerContext,
  ): Promise<void | ApprovalDeclined | ApprovalKept> {
    const { payload, userId } = ctx;
    const p = payload as unknown as BashGatePayload;
    if (p.openEmail) return answerEmailCard(ctx.approval, ctx.session, logPrefix);
    if (!p.requestId || !p.sessionId) {
      log.warn(`${logPrefix} gate approval with malformed payload`, { payload });
      return;
    }
    if (filedByEarlierContainer(p.sessionId, p.requestId)) {
      clearPending(p.requestId);
      try {
        await releaseActiveGate(p.sessionId, ctx.approval.approval_id);
        await writeGateAck(ctx.session, p.requestId, 'rejected', STOPPED_BEFORE_ANSWERED_ERROR);
      } catch (err) {
        log.warn('Failed to settle a gate whose container stopped', { requestId: p.requestId, err });
      }
      log.info(`${logPrefix} gate approved after its container stopped; nothing ran`, {
        requestId: p.requestId,
        userId,
      });
      return {
        declined:
          '⏭️ The agent stopped before this was answered, so nothing ran. It will ask again if it still needs this.',
      };
    }
    clearPending(p.requestId);
    sessionsWithActiveGates.delete(p.sessionId);
    const session = await getSession(p.sessionId);
    if (!session) {
      log.warn(`${logPrefix} gate approval for unknown session`, { sessionId: p.sessionId, requestId: p.requestId });
      return;
    }

    // Judged just before the answer is written, with nothing awaited between: a host restart drops the timer, and a
    // click in the window's last moments must not record an approval the hook has already stopped waiting for.
    const windowMs = cardWindowMs(ctx.approval);
    const deadlineMs = gateDeadlineMs(ctx.approval);
    const timeoutText = `${logPrefix} gate timed out after ${formatApprovalWindow(windowMs, 'minutes')}.`;
    if (Date.now() >= deadlineMs) {
      try {
        await writeGateAck(session, p.requestId, 'timeout', timeoutText);
        await releaseActiveGate(p.sessionId, ctx.approval.approval_id);
      } catch (err) {
        log.warn('Failed to settle a gate answered after its window', { requestId: p.requestId, err });
      }
      log.info(`${logPrefix} gate approved after its window; nothing ran`, { requestId: p.requestId, userId });
      return { declined: '🕒 This was answered after its approval window closed, so nothing ran.' };
    }

    if (p.deadlineFiled !== true) {
      const refusal = `${logPrefix} gate ${LEGACY_WAITER_REFUSAL}`;
      try {
        await writeGateAck(session, p.requestId, 'timeout', refusal);
        await releaseActiveGate(p.sessionId, ctx.approval.approval_id);
        // eslint-disable-next-line no-catch-all/no-catch-all -- deny: nothing was approved, and the expiry sweep times out a card this could not settle
      } catch (err) {
        log.warn('Failed to settle a gate from an older hook', { requestId: p.requestId, err });
      }
      void Promise.resolve(notifyAgent(session, `${refusal} (${p.label})`)).catch((err) =>
        log.warn(`${logPrefix} legacy gate notification failed`, { requestId: p.requestId, err }),
      );
      log.info(`${logPrefix} gate from an older hook approved; refused`, { requestId: p.requestId, userId });
      return {
        declined:
          '⏭️ This request came from a gate hook older than this release, so it cannot be approved. Nothing ran; the agent will run it again for a fresh card.',
      };
    }

    // Only invoked on Approve; Reject is handled in response-handler.ts.
    const receipt = typeof p.receipt === 'string' ? p.receipt : null;
    if (
      !(await writeGateAck(session, p.requestId, 'approved', undefined, receipt, { atMs: deadlineMs, timeoutText }))
    ) {
      await releaseActiveGate(p.sessionId, ctx.approval.approval_id);
      log.info(`${logPrefix} gate approved as its window closed; nothing ran`, { requestId: p.requestId, userId });
      return { declined: '🕒 This was answered after its approval window closed, so nothing ran.' };
    }
    await closeWithdrawOffers(ctx.approval.approval_id);
    log.info(`${logPrefix} gate approved`, { requestId: p.requestId, userId });
    // Best-effort, never awaited: an awaited rejection whose fallback notify
    // also fails leaves the approval row clickable, replaying the ack.
    void Promise.resolve(notifyAgent(session, `${logPrefix} gate approved: ${p.label}`)).catch((err) =>
      log.warn(`${logPrefix} gate approval notification failed`, { requestId: p.requestId, err }),
    );
  };
}

const BASH_GATE: GateCategory = {
  deliveryAction: 'request_bash_gate',
  approvalAction: 'bash-gate',
  defaultLabel: 'Bash command',
  defaultSummary: 'The agent wants to run a sensitive command.',
  logPrefix: 'Bash',
  titleEmoji: '⚠️',
  kindNoun: 'command',
  summaryMayStandForCommand: true,
  withoutCommand: { refusal: CARD_NEEDS_COMMAND, what: 'email' },
  staysOpen: true,
};
const DESTRUCTIVE_GATE: GateCategory = {
  deliveryAction: 'request_destructive_gate',
  approvalAction: 'destructive-gate',
  defaultLabel: 'Destructive command',
  defaultSummary: 'The agent wants to run a destructive command.',
  logPrefix: 'Destructive',
  titleEmoji: '🛑',
  kindNoun: 'destructive command',
};
const PROD_GATE: GateCategory = {
  deliveryAction: 'request_prod_gate',
  approvalAction: 'prod-gate',
  defaultLabel: 'Change an owner or admin must approve',
  defaultSummary: 'The agent wants to make a change that only an owner or admin can approve.',
  logPrefix: 'Owner-or-admin',
  titleEmoji: '🚨',
  kindNoun: 'change',
  adminClickOnly: true,
};
const SEND_GATE: GateCategory = {
  deliveryAction: 'request_send_gate',
  approvalAction: 'send-gate',
  defaultLabel: 'Post in your name',
  defaultSummary: 'The agent wants to post as you.',
  logPrefix: 'Send',
  titleEmoji: '✉️',
  kindNoun: 'post',
  adminClickOnly: true,
  chatlessToSender: true,
  summaryMayStandForCommand: true,
  withoutCommand: { what: 'post' },
};
const GATE_CATEGORIES = [BASH_GATE, DESTRUCTIVE_GATE, PROD_GATE, SEND_GATE];

for (const category of GATE_CATEGORIES) {
  registerDeliveryAction(
    category.deliveryAction,
    createGateHandler(category),
    unguarded(`request path only; execution waits for the registered ${category.approvalAction} approval handler`),
  );
  registerApprovalHandler(category.approvalAction, createApprovalHandler(category.logPrefix), {
    adminClickOnly: category.adminClickOnly,
    namedApproverOnly: category.chatlessToSender,
    requestName: (approval) => (openEmailOf(approval) ? `request to send an email (${labelOf(approval)})` : null),
  });
}
registerApprovalHandler(WITHDRAW_ACTION, handleWithdraw);

// A container polls for its gate's decision, and an agent's hook that stops waiting may run the command, so a
// reject is written as soon as the approval layer reports it.
registerApprovalResolvedHandler(async ({ approval, session, outcome }) => {
  if (outcome !== 'reject' || !isGateAction(approval.action)) return;
  const requestId = waitingRequestId((await getPendingApproval(approval.approval_id)) ?? approval);
  if (requestId) {
    await writeGateAck(session, requestId, 'rejected', 'Rejected by an approver.');
    clearPending(requestId);
  }
  await releaseActiveGate(session.id, approval.approval_id);
  log.info('Gate rejected', { requestId: approval.request_id, action: approval.action });
});

/**
 * Times a gate out: the waiting command reads a timeout, and the card, if its row is still pending, says nothing ran.
 * Only an approve stops it. A reject whose own ack never landed still fails the gate here, and its row is left to the
 * reject's owner.
 */
async function expireGate(
  category: GateCategory,
  sessionId: string,
  requestId: string,
  session: Session | undefined,
  windowMs: number,
  rowRequired = false,
): Promise<boolean> {
  const pending = await getApprovalByRequestId(requestId, sessionId, category.approvalAction);
  const rejected = pending?.status === 'rejected' || pending?.status === 'awaiting_reason';
  const claimed = !pending
    ? !rowRequired
    : rejected ||
      pending.status === 'expired' ||
      (await transitionPendingApprovalStatus(pending.approval_id, 'pending', 'expired'));
  if (!claimed) return false;
  log.warn(`${category.logPrefix} gate timed out`, { requestId, sessionId });
  if (session) {
    try {
      await writeGateAck(
        session,
        requestId,
        'timeout',
        `${category.logPrefix} gate timed out after ${formatApprovalWindow(windowMs, 'minutes')}.`,
      );
    } catch (err) {
      if (!(err instanceof SessionDbMissingError || err instanceof SessionDbUnopenableError)) throw err;
    }
  }
  if (pending && !rejected) {
    await editApprovalCard(
      pending,
      `🕒 *${pending.title}* — timed out\n\nNo approval received within ${formatApprovalWindow(windowMs, 'minutes')}. The ${category.kindNoun} was not run.`,
    );
    await deletePendingApproval(pending.approval_id);
  }
  if (!rejected) await releaseActiveGate(sessionId, pending?.approval_id ?? '');
  return true;
}

/**
 * Expires gates whose window has passed with no timer left to do it (a host restart drops every armed timer), and
 * finishes any gate already claimed as expired whose cleanup failed part-way.
 */
export async function expireOverdueGates(now: number = Date.now()): Promise<number> {
  let expired = 0;
  for (const category of GATE_CATEGORIES) {
    for (const p of await getPendingApprovalsByAction(category.approvalAction)) {
      if (!p.session_id) continue;
      if (openEmailOf(p)) {
        try {
          if (await tendEmailCard(category, p, now)) expired++;
          // eslint-disable-next-line no-catch-all/no-catch-all -- deny: the card keeps its state, sends nothing, and the next sweep tries again
        } catch (err) {
          log.warn('Failed to tend an open email card', { approvalId: p.approval_id, err });
        }
        continue;
      }
      if (pendingTimeouts.has(p.request_id)) continue;
      // A superseded gate is closed by its replacement; only one whose close never finished is left to tidy here.
      if (p.status === 'superseded') {
        if (gateDeadlineMs(p) + GATE_HOOK_MARGIN_MS > now) continue;
        try {
          await editApprovalCard(p, supersededCardText(p));
          await deletePendingApproval(p.approval_id);
          await releaseActiveGate(p.session_id, p.approval_id);
        } catch (err) {
          log.warn('Failed to finish closing a superseded gate', { approvalId: p.approval_id, err });
        }
        continue;
      }
      if ((p.status === 'approved' || p.status === 'rejected') && gateDeadlineMs(p) + GATE_HOOK_MARGIN_MS <= now) {
        try {
          await closeAbandonedGate(category, p);
          expired++;
        } catch (err) {
          log.warn('Failed to close an abandoned gate', { approvalId: p.approval_id, err });
        }
        continue;
      }
      const overdue = p.status === 'pending' && gateDeadlineMs(p) <= now;
      if (!overdue && p.status !== 'expired') continue;
      try {
        if (
          await expireGate(category, p.session_id, p.request_id, await getSession(p.session_id), cardWindowMs(p), true)
        )
          expired++;
      } catch (err) {
        log.warn('Failed to expire an overdue gate', { approvalId: p.approval_id, err });
      }
    }
  }
  return expired;
}

/**
 * Closes a gate whose answer was claimed but never finished: the host died, or the answer's own writes failed. Its
 * hook has stopped waiting by now, so no ack is written; for an approve, whether the command ran is only known in the
 * agent's thread.
 */
async function closeAbandonedGate(category: GateCategory, p: PendingApproval): Promise<void> {
  const outcome =
    p.status === 'rejected'
      ? `The ${category.kindNoun} was not run.`
      : `Check the agent's thread to see whether the ${openEmailOf(p) ? 'email went out' : `${category.kindNoun} ran`}.`;
  await editApprovalCard(p, `⏹️ *${p.title}* — closed\n\nThis answer was never finished being applied. ${outcome}`);
  await deletePendingApproval(p.approval_id);
  await releaseActiveGate(p.session_id!, p.approval_id);
  log.info('Closed a gate whose answer was never finished', { approvalId: p.approval_id, status: p.status });
}

export function _dropGateTimersForTesting(): void {
  for (const handle of pendingTimeouts.values()) clearTimeout(handle);
  pendingTimeouts.clear();
}

async function releaseActiveGate(sessionId: string, resolvedApprovalId: string): Promise<void> {
  await closeWithdrawOffers(resolvedApprovalId);
  const siblings = (await getPendingApprovalsBySession(sessionId)).filter(
    (p) => isGateAction(p.action) && p.approval_id !== resolvedApprovalId && someoneWaits(p),
  );
  if (siblings.length === 0) sessionsWithActiveGates.delete(sessionId);
}

function isGateAction(action: string): boolean {
  return GATE_CATEGORIES.some((category) => category.approvalAction === action);
}

/**
 * Every producer stamps a request id with the container's clock at the moment it asked, and the host names a
 * container before starting it, so an id older than the current container's name came from a container that is gone.
 */
function requestedAtMs(requestId: string): number | null {
  const match = /^gate-(\d+)-/.exec(requestId);
  return match ? Number(match[1]) : null;
}

/**
 * True when no live container can be waiting on this request. A container is named before it starts, so with no
 * name the session either has no container or one still spawning, and neither filed this; an adopted survivor whose
 * name the runtime could not report may have, so it is given the benefit of the doubt.
 */
function filedByEarlierContainer(sessionId: string, requestId: string): boolean {
  const name = getContainerIdentity(sessionId);
  if (name === null) return !hasPendingAdoption(sessionId);
  const startedAt = containerStartedAtMs(name);
  const askedAt = requestedAtMs(requestId);
  return startedAt !== null && askedAt !== null && askedAt < startedAt;
}

const STOPPED_BEFORE_ANSWERED_ERROR = 'The agent stopped before this approval was answered.';
const STOPPED_BEFORE_POSTED_ERROR = 'The agent stopped before this approval request was posted.';
const EXPIRED_BEFORE_POSTED_ERROR = 'The approval window ran out before this request was posted.';

// The plugin's gate hook waits a minute past the host's timeout for the decision it writes.
const GATE_HOOK_MARGIN_MS = 2 * 60 * 1000;

/** The window the card was posted with. */
function cardWindowMs(p: PendingApproval): number {
  return gateWindowMs(gatePayload(p).windowMs);
}

/** When a gate's card closes: its window from the ask, or the card's stored deadline when that is sooner. */
function gateDeadlineMs(p: PendingApproval): number {
  const stored = p.expires_at === null ? Infinity : Date.parse(p.expires_at);
  return Math.min(gateAskedAtMs(p) + cardWindowMs(p), Number.isNaN(stored) ? Infinity : stored);
}

/** Never later than the host's post time, so a future-dated id cannot stretch a gate. */
function gateAskedAtMs(p: PendingApproval): number {
  const postedAt = Date.parse(p.created_at);
  return Math.min(requestedAtMs(p.request_id) ?? postedAt, postedAt);
}

/**
 * When the session's open gate stops waiting, or null with none open. A container waiting on its gate does no
 * provider work, so its heartbeat goes quiet for up to the gate's whole window. Only gates its current container
 * filed count: an earlier container's card has nobody waiting on it.
 */
export async function openGateDeadlineMs(sessionId: string): Promise<number | null> {
  let deadline: number | null = null;
  for (const category of GATE_CATEGORIES) {
    for (const p of await getPendingApprovalsByAction(category.approvalAction)) {
      // An approved gate still counts until its row is gone: its hook has not read the answer until the ack is written.
      if (p.session_id !== sessionId || (p.status !== 'pending' && p.status !== 'approved')) continue;
      const requestId = waitingRequestId(p);
      if (requestId === null || filedByEarlierContainer(sessionId, requestId)) continue;
      const at = (openEmailOf(p)?.waiter?.deadlineMs ?? gateDeadlineMs(p)) + GATE_HOOK_MARGIN_MS;
      if (Number.isFinite(at)) deadline = Math.max(deadline ?? at, at);
    }
  }
  return deadline;
}

function gatePayload(p: PendingApproval): Partial<BashGatePayload> {
  try {
    return JSON.parse(p.payload) as Partial<BashGatePayload>;
    // eslint-disable-next-line no-catch-all/no-catch-all -- deny: an unreadable payload names no window and holds no usable yes
  } catch {
    return {};
  }
}

function openEmailOf(p: PendingApproval): OpenEmail | null {
  return gatePayload(p).openEmail ?? null;
}

function labelOf(p: PendingApproval): string {
  return gatePayload(p).label ?? p.title;
}

function withOpenEmail(p: PendingApproval, openEmail: OpenEmail): string {
  return JSON.stringify({ ...gatePayload(p), openEmail });
}

/** The request whose hook a card answers; null for an email card nobody waits on. */
function waitingRequestId(p: PendingApproval): string | null {
  const email = openEmailOf(p);
  return email ? (email.waiter?.requestId ?? null) : p.request_id;
}

function someoneWaits(p: PendingApproval): boolean {
  const email = openEmailOf(p);
  return !email || (email.waiter !== null && !filedByEarlierContainer(p.session_id!, email.waiter.requestId));
}

// The hook polls twice a second and drops an answer it reads after its deadline, so a yes in the last moments is kept
// for the next run instead of being written to a hook that may miss it.
const LAST_ANSWER_MARGIN_MS = 5_000;

function hookStillReads(sessionId: string, waiter: GateWaiter): boolean {
  return (
    Date.now() < waiter.deadlineMs - LAST_ANSWER_MARGIN_MS && !filedByEarlierContainer(sessionId, waiter.requestId)
  );
}

/**
 * Uses up the yes on an `approved` card, then answers the hook. In that order: a host or container that dies in
 * between leaves the email unsent and the agent asking again, never a second send from one yes.
 */
async function useYes(
  p: PendingApproval,
  session: Session,
  waiter: GateWaiter,
): Promise<'sent' | 'hook-gone' | 'already-used'> {
  if (!(await transitionPendingApprovalStatus(p.approval_id, 'approved', 'delivered'))) return 'already-used';
  const answered = await writeGateAck(session, waiter.requestId, 'approved', undefined, waiter.receipt, {
    atMs: waiter.deadlineMs - LAST_ANSWER_MARGIN_MS,
    timeoutText: 'The agent stopped waiting before this approval could reach it.',
  });
  if (answered) return 'sent';
  await transitionPendingApprovalStatus(p.approval_id, 'delivered', 'approved');
  return 'hook-gone';
}

/** Answers a request from a card this session already has for the same email. False: it needs a card of its own. */
async function answerFromEarlierCard(
  category: GateCategory,
  session: Session,
  key: string,
  waiter: GateWaiter,
): Promise<boolean> {
  const cards = (await getPendingApprovalsByAction(category.approvalAction)).filter(
    (p) => p.session_id === session.id && openEmailOf(p)?.key === key && Date.parse(p.expires_at ?? '') > Date.now(),
  );
  for (const p of cards) {
    const holder = openEmailOf(p)!.waiter;
    if (p.status !== 'approved' || (holder && hookStillReads(session.id, holder))) continue;
    const used = await useYes(p, session, waiter);
    if (used === 'already-used') continue;
    if (used === 'sent') await deletePendingApproval(p.approval_id);
    log.info('Email request met an earlier approval', { approvalId: p.approval_id, requestId: waiter.requestId, used });
    return true;
  }
  for (const p of cards) {
    if (p.status !== 'pending') continue;
    // The host stopped while posting this one, so nobody can see it.
    if (!p.platform_message_id) {
      if (await transitionPendingApprovalStatus(p.approval_id, 'pending', 'expired'))
        await deletePendingApproval(p.approval_id);
      continue;
    }
    const email = openEmailOf(p)!;
    const holder = email.waiter && hookStillReads(session.id, email.waiter) ? email.waiter : null;
    const other = holder && holder.requestId !== waiter.requestId ? holder : null;
    // Two hooks guard one tool call and both must be answered, so each keeps its own card.
    if (other?.toolUseId && other.toolUseId === waiter.toolUseId) continue;
    const joined = { ...waiter, deadlineMs: Math.min(waiter.deadlineMs, Date.parse(p.expires_at!)) };
    if (!(await updateApprovalIfUnchanged(p, withOpenEmail(p, { ...email, waiter: joined }))))
      return answerFromEarlierCard(category, session, key, waiter);
    if (other) {
      clearPending(other.requestId);
      await writeGateAck(session, other.requestId, 'rejected', 'A newer request for the same email holds the card.');
    }
    sessionsWithActiveGates.add(session.id);
    armGateTimer(category, waiter.requestId, joined.deadlineMs, () => stopWaiting(category, session, waiter.requestId));
    await withExistingMailboxSession(session.agent_group_id, session.id, (mailbox) =>
      mailbox.markPending(waiter.requestId),
    );
    log.info('Email request joined its open card', { approvalId: p.approval_id, requestId: waiter.requestId });
    return true;
  }
  return false;
}

/** Applies a yes: to the hook still waiting, or else as a permission the agent's next identical send uses up. */
async function answerEmailCard(
  clicked: PendingApproval,
  session: Session,
  logPrefix: string,
): Promise<void | ApprovalDeclined | ApprovalKept> {
  // Read again after the claim: a later request for the same email may have joined the card since the click was read.
  const p = await getPendingApproval(clicked.approval_id);
  const email = p && openEmailOf(p);
  // An identical send that arrived just after the click has used the yes.
  if (p?.status !== 'approved' || !email) return;
  const { approval_id: approvalId } = p;
  if (Date.parse(p.expires_at ?? '') <= Date.now()) {
    await tellCardClosed(p, email, session);
    return { declined: '🕒 This was answered after the card closed, so the email was not sent.' };
  }
  if (email.waiter && hookStillReads(session.id, email.waiter) && (await useYes(p, session, email.waiter)) === 'sent') {
    clearPending(email.waiter.requestId);
    await releaseActiveGate(session.id, approvalId);
    log.info(`${logPrefix} gate approved`, { requestId: email.waiter.requestId, approvalId });
    void Promise.resolve(notifyAgent(session, `${logPrefix} gate approved: ${labelOf(p)}`)).catch((err) =>
      log.warn(`${logPrefix} gate approval notification failed`, { approvalId, err }),
    );
    return;
  }
  const until = new Date(Date.now() + EMAIL_YES_WINDOW_MS).toISOString();
  const kept = withOpenEmail(p, { ...email, waiter: null, yes: 'given' });
  if (email.waiter) clearPending(email.waiter.requestId);
  await releaseActiveGate(session.id, approvalId);
  if (!(await updateApprovalIfUnchanged(p, kept, until))) return;
  log.info('Email approved after its hook stopped waiting', { approvalId });
  await tellApproved({ ...p, payload: kept, expires_at: until }, session);
  return { kept: YES_KEPT };
}

const YES_KEPT = `The agent can send it once, within ${formatApprovalWindow(EMAIL_YES_WINDOW_MS)}.`;

async function tellApproved(p: PendingApproval, session: Session): Promise<void> {
  try {
    await notifyAgent(
      session,
      `Your email was approved (${labelOf(p)}), but it has not been sent yet. Run exactly the same command again before ${await localTime(session, p.expires_at!)}: it goes out once, without a new card. If anything in the email changes, a new card is posted instead. The command:\n\n${gatePayload(p).command}`,
    );
    await updateApprovalIfUnchanged(p, withOpenEmail(p, { ...openEmailOf(p)!, yes: 'told' }));
    // eslint-disable-next-line no-catch-all/no-catch-all -- deny: nothing is sent; the yes stays on the row and the sweep tells the agent
  } catch (err) {
    log.warn('Could not tell the agent its email was approved; the sweep retries', { approvalId: p.approval_id, err });
  }
}

async function localTime(session: Session, iso: string): Promise<string> {
  return formatLocalTime(iso, await resolveGroupTimezone(session.agent_group_id));
}

/** The hook's wait is over: its card stays open, held for nobody, and the agent is told so if it is still there. */
async function stopWaiting(category: GateCategory, session: Session | undefined, requestId: string): Promise<void> {
  const p = (await getPendingApprovalsByAction(category.approvalAction)).find(
    (row) => row.status === 'pending' && openEmailOf(row)?.waiter?.requestId === requestId,
  );
  // A card at its own end is closed by the sweep, which tells the agent that instead.
  if (!p || Date.parse(p.expires_at!) <= Date.now()) return;
  if (!(await updateApprovalIfUnchanged(p, withOpenEmail(p, { ...openEmailOf(p)!, waiter: null })))) return;
  await releaseActiveGate(p.session_id!, p.approval_id);
  if (!session) return;
  const text = `Nobody has answered your email card yet (${labelOf(p)}). The card stays open until ${await localTime(session, p.expires_at!)}. Don't send this email another way and don't ask again: you will get a message when it is answered. You can end your turn.`;
  await ackStoppedHook(session, requestId, text);
  if (!filedByEarlierContainer(session.id, requestId)) await notifyAgent(session, text);
}

async function ackStoppedHook(session: Session, requestId: string, text: string): Promise<void> {
  try {
    await writeGateAck(session, requestId, 'timeout', text);
    // eslint-disable-next-line no-catch-all/no-catch-all -- deny: the hook has stopped reading, so its command stays blocked without this answer
  } catch (err) {
    log.warn('Could not settle an email request whose hook stopped waiting', { requestId, err });
  }
}

/** Claimed email cards the last sweep saw: one still there a sweep later was left by a host that stopped mid-answer. */
const claimedLastSweep = new Set<string>();

/** The sweep's part in an email card's life; true when it closed one. */
async function tendEmailCard(category: GateCategory, p: PendingApproval, now: number): Promise<boolean> {
  const email = openEmailOf(p)!;
  const session = await getSession(p.session_id!);
  if (p.status === 'awaiting_reason') return false;
  const open = p.status === 'pending' || (p.status === 'approved' && email.yes !== undefined);
  const live = Date.parse(p.expires_at ?? '') > now;
  if (open && live && email.yes !== 'given') {
    claimedLastSweep.delete(p.approval_id);
    const { waiter } = email;
    if (waiter && waiter.deadlineMs <= now && !pendingTimeouts.has(waiter.requestId))
      await stopWaiting(category, session, waiter.requestId);
    return false;
  }
  if (open && !live) {
    if (!(await transitionPendingApprovalStatus(p.approval_id, p.status, 'expired'))) return false;
    await closeEmailCard(p, email, session);
    return true;
  }
  if (!claimedLastSweep.has(p.approval_id)) {
    claimedLastSweep.add(p.approval_id);
    return false;
  }
  claimedLastSweep.delete(p.approval_id);
  if (!session) {
    await deletePendingApproval(p.approval_id);
  } else if (p.status === 'approved') {
    if (email.yes) await tellApproved(p, session);
    const result = email.yes ? { kept: YES_KEPT } : await answerEmailCard(p, session, category.logPrefix);
    if (result && 'declined' in result) {
      await editApprovalCard(p, [p.title, p.question, result.declined].join('\n\n'));
    } else {
      await editApprovalCardResolution(p, 'approve', '', result?.kept);
    }
    if (!result || 'declined' in result) await deletePendingApproval(p.approval_id);
    return false;
  } else if (p.status === 'rejected') {
    await finalizeReject(p, session, '');
  } else if (p.status === 'expired') {
    await closeEmailCard(p, email, session);
  } else {
    await closeAbandonedGate(category, p);
  }
  return true;
}

async function closeEmailCard(p: PendingApproval, email: OpenEmail, session: Session | undefined): Promise<void> {
  if (session) await tellCardClosed(p, email, session);
  const why = email.yes
    ? `approval ran out\n\nIt was approved, but the agent did not send it within ${formatApprovalWindow(EMAIL_YES_WINDOW_MS)}.`
    : `closed\n\nNobody answered within ${formatApprovalWindow(EMAIL_CARD_WINDOW_MS)}.`;
  await editApprovalCard(p, `🕒 *${p.title}* — ${why} The email was not sent.`);
  await deletePendingApproval(p.approval_id);
  await releaseActiveGate(p.session_id!, p.approval_id);
}

async function tellCardClosed(p: PendingApproval, email: OpenEmail, session: Session): Promise<void> {
  const text = email.yes
    ? `The approval for your email ran out (${labelOf(p)}): it was not sent within ${formatApprovalWindow(EMAIL_YES_WINDOW_MS)} of the yes. If it still matters, send it again, which posts a new card.`
    : `Your email card closed (${labelOf(p)}): nobody answered within ${formatApprovalWindow(EMAIL_CARD_WINDOW_MS)}, so the email was not sent. If it still matters, send it again, which posts a new card.`;
  if (email.waiter) {
    clearPending(email.waiter.requestId);
    await ackStoppedHook(session, email.waiter.requestId, text);
  }
  try {
    await notifyAgent(session, text);
    // eslint-disable-next-line no-catch-all/no-catch-all -- deny: the card still closes and nothing is sent when its session can take no message
  } catch (err) {
    log.warn('Could not tell the agent its email card closed', { approvalId: p.approval_id, err });
  }
}

const SUPERSEDED_ERROR = 'Superseded: the agent restarted and asked again.';

function supersededCardText(p: PendingApproval): string {
  return `⏭️ *${p.title}* — superseded\n\nThe agent restarted before this was answered and asked again in a newer card. Answer that one.`;
}

/** Closes the cards an earlier container of this session filed: that container is gone, so an answer reaches nobody. */
async function supersedeOrphanedGates(session: Session): Promise<void> {
  for (const p of await getPendingApprovalsBySession(session.id)) {
    if (!isGateAction(p.action) || openEmailOf(p) || !filedByEarlierContainer(session.id, p.request_id)) continue;
    // Claimed before the card is closed, so a copy still landing is refused and closes itself. Its own status, so the
    // sweep and the gate's timer never take it for a timeout still being cleaned up.
    if (p.status === 'pending' && !(await transitionPendingApprovalStatus(p.approval_id, 'pending', 'superseded')))
      continue;
    try {
      await writeGateAck(session, p.request_id, 'rejected', SUPERSEDED_ERROR);
    } catch (err) {
      log.warn('Failed to settle superseded gate', { approvalId: p.approval_id, err });
    }
    clearPending(p.request_id);
    try {
      await editApprovalCard(p, supersededCardText(p));
    } catch (err) {
      log.warn('Failed to edit superseded gate card', { approvalId: p.approval_id, err });
    }
    await deletePendingApproval(p.approval_id);
    await closeWithdrawOffers(p.approval_id);
    log.info('Gate superseded by a restarted container', { approvalId: p.approval_id, requestId: p.request_id });
  }
}

/**
 * Rejects one open gate outside the card: the waiting command reads `reason`, and the card shows `cardText`.
 * False when the gate was already answered, or its decision could not be written (its timeout still applies).
 */
async function settleGate(
  p: PendingApproval,
  session: Session,
  reason: string,
  cardText: string,
): Promise<'settled' | 'answered' | 'failed'> {
  if (!(await transitionPendingApprovalStatus(p.approval_id, 'pending', 'rejected'))) return 'answered';
  const requestId = waitingRequestId(p);
  try {
    if (requestId) await writeGateAck(session, requestId, 'rejected', reason);
  } catch (err) {
    await transitionPendingApprovalStatus(p.approval_id, 'rejected', 'pending');
    log.warn('Failed to settle a gate; its timeout still applies', { approvalId: p.approval_id, err });
    return 'failed';
  }
  if (requestId) clearPending(requestId);
  try {
    await editApprovalCard(p, cardText);
  } catch (err) {
    log.warn('Failed to edit a settled gate card', { approvalId: p.approval_id, err });
  }
  await deletePendingApproval(p.approval_id);
  await releaseActiveGate(session.id, p.approval_id);
  return 'settled';
}

interface WithdrawPayload {
  gateApprovalId: string;
  sender: string;
}

/**
 * A message into a session whose turn waits on a gate leaves the gate open; the agent reads the message once the
 * gate is answered or times out. A sender who cannot answer the gate gets a card only they can press to withdraw it,
 * since nothing else they can do frees the turn before the timeout.
 */
export async function offerGateWithdraw(sessionId: string, sender: string | null): Promise<void> {
  if (!sender) return;
  const session = await getSession(sessionId);
  if (!session) return;
  // The response handler's import chain reaches the router, which imports this module.
  const { canAnswerApproval } = await import('../approvals/response-handler.js');
  for (const gate of await getPendingApprovalsBySession(sessionId)) {
    if (!isGateAction(gate.action) || gate.status !== 'pending' || !someoneWaits(gate)) continue;
    const requestId = `withdraw:${gate.approval_id}:${sender}`;
    if (offering.has(requestId)) continue;
    offering.add(requestId);
    try {
      if (await canAnswerApproval(gate, sender)) continue;
      if (await getApprovalByRequestId(requestId, sessionId, WITHDRAW_ACTION)) continue;
      await postWithdraw(session, gate, sender, requestId);
      // The gate may have been answered while the card was posted, after its settle closed the offers it could see.
      if ((await getPendingApproval(gate.approval_id))?.status !== 'pending')
        await closeWithdrawOffers(gate.approval_id);
    } finally {
      offering.delete(requestId);
    }
  }
}

async function postWithdraw(session: Session, gate: PendingApproval, sender: string, requestId: string): Promise<void> {
  const name = (await getUser(sender))?.display_name || sender;
  const payload: WithdrawPayload = { gateApprovalId: gate.approval_id, sender };
  await requestApproval({
    session,
    agentName: session.agent_group_id,
    action: WITHDRAW_ACTION,
    requestId,
    payload: payload as unknown as Record<string, unknown>,
    title: headUnits(`↩️ Withdraw: ${gate.title}`, GATE_CARD_TITLE_MAX_CHARS),
    question: `${name}, the agent reads your message once the card above is answered. Withdraw that card to stop it waiting now: nothing it asked for runs.`,
    deliveryTarget: 'thread',
    approverUserId: sender,
    options: WITHDRAW_OPTIONS,
  });
}

/** A Withdraw card whose gate was settled some other way is closed, so no live button is left behind. */
async function closeWithdrawOffers(gateApprovalId: string): Promise<void> {
  if (!gateApprovalId) return;
  for (const offer of await getPendingApprovalsByAction(WITHDRAW_ACTION)) {
    if (offer.status !== 'pending' || withdrawPayload(offer)?.gateApprovalId !== gateApprovalId) continue;
    if (!(await transitionPendingApprovalStatus(offer.approval_id, 'pending', 'rejected'))) continue;
    try {
      await editApprovalCard(
        offer,
        `${offer.title}\n\nThe card above is no longer waiting, so there is nothing to withdraw.`,
      );
    } catch (err) {
      log.warn('Failed to close a Withdraw card', { approvalId: offer.approval_id, err });
    }
    await deletePendingApproval(offer.approval_id);
  }
}

function withdrawPayload(offer: PendingApproval): Partial<WithdrawPayload> | null {
  try {
    return JSON.parse(offer.payload) as Partial<WithdrawPayload>;
    // eslint-disable-next-line no-catch-all/no-catch-all -- a corrupt payload names no gate, so it is never closed here
  } catch {
    return null;
  }
}

async function handleWithdraw(ctx: ApprovalHandlerContext): Promise<void | ApprovalDeclined> {
  const { gateApprovalId } = ctx.payload as unknown as WithdrawPayload;
  const gate = typeof gateApprovalId === 'string' ? await getPendingApproval(gateApprovalId) : undefined;
  const session = gate ? await getSession(gate.session_id ?? '') : undefined;
  if (!gate || !session || !isGateAction(gate.action) || gate.status !== 'pending') {
    return { declined: 'That card was already answered, so there was nothing to withdraw.' };
  }
  const name = (await getUser(ctx.userId))?.display_name || ctx.userId;
  const settled = await settleGate(
    gate,
    session,
    `Withdrawn by ${name}.`,
    `↩️ *${gate.title}* — withdrawn\n\n${name} withdrew it before anyone answered. Nothing ran.`,
  );
  if (settled === 'answered') return { declined: 'That card was already answered, so there was nothing to withdraw.' };
  if (settled === 'failed')
    return { declined: 'It could not be withdrawn; the card above still times out on its own.' };
  log.info('Gate withdrawn by its requester', { approvalId: gate.approval_id, userId: ctx.userId });
}
