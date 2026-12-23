/**
 * Core MCP tools: send_message, send_file, edit_message, add_reaction.
 *
 * All outbound tools resolve destinations via the local destination map
 * (see destinations.ts). Agents reference destinations by name; the map
 * translates name → routing tuple. Permission enforcement happens on
 * the host side in delivery.ts via the agent_destinations table.
 */
import crypto from 'crypto';
import { outcomeReportingEnabled } from '../outcome-reporting.js';
import {
  OUTCOME_LIMITS,
  OUTCOME_PURPOSES,
  renderWorkOutcome,
  type TrustedRequestIdentity,
} from '../outcome-reporting-schema.js';
import fs from 'fs';
import path from 'path';

import { getConfig } from '../config.js';
import { awaitDeliveryAck } from '../db/delivery-acks.js';
import { findByName, getAllDestinations } from '../destinations.js';
import { getMessageIdBySeq, getRoutingBySeq, writeMessageOut } from '../db/messages-out.js';
import { chatBudgetExhausted, isChatMuted } from '../modules/mailbox/index.js';

const STILL_ALLOWED =
  'Messages to another agent, request_choice, escalate_to_owner and, for a muted task that is blocked, report_problem still work. Do not look for another way to post.';

export function chatSendDenial(): string | null {
  if (isChatMuted()) {
    return `Nothing was sent. Chat sends are disabled for this task (mute_chat). Put what you found where the task tells you to; your final text goes to the run log. ${STILL_ALLOWED}`;
  }
  if (chatBudgetExhausted()) {
    return `Nothing was sent. This task has used up its chat posts for this turn (chat_limit). Do not post follow-ups or summaries. If something essential is missing, add it to the message you already sent with edit_message. ${STILL_ALLOWED}`;
  }
  return null;
}

/** For a write the budget refused after `chatSendDenial` had passed: another send took the last post in between. */
export function refusedByBudget() {
  return err(chatSendDenial() ?? 'Nothing was sent: this task had no chat posts left.');
}
import { getCurrentInReplyTo } from '../db/session-state.js';
import { withStatusSubtext } from '../turn-status.js';
import { resolveRequestCandidate } from '../modules/mailbox/session-state.js';
import { getSessionRouting, getTaskSeriesId, inheritedThreadFor } from '../db/session-routing.js';
import { registerTools } from './server.js';
import { err, generateId, log, ok } from './tool-helpers.js';
import type { McpToolDefinition } from './types.js';
import { CONTINUE_THREAD_DESCRIPTION, parseContinueThread } from './continue-thread.js';

export const SEND_FILE_MAX_BYTES = 50 * 1024 * 1024; // Slack's own cap is 1GB but most adapters fail long before
const SEND_FILE_ALLOWED_PREFIXES = [
  '/workspace/agent',
  '/workspace/worktrees',
  '/workspace/workgroup',
  '/workspace/extra',
  '/tmp/',
];
/**
 * agy's image-generator saves into the calling conversation's artifacts dir, and generate_image takes no output path.
 * That dir also holds transcripts and tool output, so only a file named the way the generator names its images
 * (`<ImageName>_<digits>.<ext>`, directly in the conversation's dir) can be sent from it.
 */
const AGY_ARTIFACTS_ROOT = '/home/node/.gemini/antigravity-cli/brain';

function agyGeneratedImagePattern(root: string): RegExp {
  const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped}/[0-9a-f-]{36}/[^/]+_\\d+\\.(?:jpe?g|png|webp)$`, 'i');
}

export function isAgyGeneratedImagePath(p: string, root: string = AGY_ARTIFACTS_ROOT): boolean {
  return agyGeneratedImagePattern(root).test(p);
}

/**
 * The bytes of an agy-generated image, or why it cannot be read. The file is opened without following a link and
 * non-blocking so a FIFO never stalls the open, then checked and read through that one descriptor. Its directory must
 * be a real path too, since O_NOFOLLOW covers only the last component.
 */
export function readAgyGeneratedImage(
  p: string,
  maxBytes: number,
  root: string = AGY_ARTIFACTS_ROOT,
  toolName = 'send_file',
): { content: Buffer } | { error: string } {
  if (!isAgyGeneratedImagePath(p, root)) return { error: `Path not allowed for ${toolName}.` };
  try {
    if (fs.realpathSync(path.dirname(p)) !== path.dirname(p)) return { error: `Path not allowed for ${toolName}.` };
  } catch {
    return { error: `Path not allowed for ${toolName}.` };
  }
  let fd: number;
  try {
    fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch {
    return { error: `Path not allowed for ${toolName}.` };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { error: `Path not allowed for ${toolName}.` };
    if (stat.size === 0) return { error: 'File is empty.' };
    if (stat.size > maxBytes) {
      return { error: `File too large (${(stat.size / 1024 / 1024).toFixed(1)}MB). Max ${maxBytes / 1024 / 1024}MB.` };
    }
    return { content: fs.readFileSync(fd) };
  } finally {
    fs.closeSync(fd);
  }
}
const SEND_FILE_ACK_TIMEOUT_MS = 30_000;

// Dedup by content and requested route: browser-driver agents often send the same snapshot repeatedly. Per-container.
const sentFiles = new Map<string, string>();

// The prefix set is send_file's security boundary. Match on a path-separator boundary so a lookalike
// (/workspace/workgroup-evil) cannot satisfy /workspace/workgroup. Mirrors poll-loop.ts's isAllowedFileEventPath.
export function isAllowedFilePath(p: string, prefixes: readonly string[] = SEND_FILE_ALLOWED_PREFIXES): boolean {
  return prefixes.some((prefix) => {
    const boundary = prefix.endsWith(path.sep) ? prefix : `${prefix}${path.sep}`;
    return p === prefix || p.startsWith(boundary);
  });
}

function destinationList(): string {
  const all = getAllDestinations();
  if (all.length === 0) return '(none)';
  return all.map((d) => d.name).join(', ');
}

// A model can carry the final-response envelope habit into send_message; strip only one complete top-level
// envelope, so XML in prose or code blocks stays user content.
const ROUTING_MESSAGE_OPENER_RE = /<message\s+to="([^"]*)"\s*>/g;
const ROUTING_MESSAGE_LEADING_OPENER_RE = /^\s*<message\s+to="[^"]*"\s*>/;
const ROUTING_MESSAGE_CLOSER = '</message>';

/**
 * Recognize a leading `<message to="...">...</message>` envelope ending at the FIRST closing tag. Uses indexOf,
 * not a tempered regex: under Bun/JSC that regex silently fails to match bodies above ~688KB. A nested
 * un-addressed `<message>` leaves trailing content, so the whole thing is rejected rather than unwrapped.
 */
function stripRoutingEnvelope(text: string): string | undefined {
  const opener = text.match(ROUTING_MESSAGE_LEADING_OPENER_RE);
  if (!opener) return undefined;
  const contentStart = opener[0].length;
  const closeIdx = text.indexOf(ROUTING_MESSAGE_CLOSER, contentStart);
  if (closeIdx === -1) return undefined;
  const rest = text.slice(closeIdx + ROUTING_MESSAGE_CLOSER.length);
  if (!/^\s*$/.test(rest)) return undefined;
  return text.slice(contentStart, closeIdx);
}

function normalizeToolMessageText(
  text: string,
  callerTool: 'send_message' | 'send_file' | 'edit_message',
): { text: string } | { error: string } {
  if (!ROUTING_MESSAGE_LEADING_OPENER_RE.test(text)) return { text };

  const openers = [...text.matchAll(ROUTING_MESSAGE_OPENER_RE)];
  if (openers.length !== 1) {
    const destinations = [...new Set(openers.map((opener) => opener[1]))];
    const detail = destinations.length > 1 ? ` to multiple destinations (${destinations.join(', ')})` : '';
    return {
      error: `text contains multiple routing message envelopes${detail}. ` + `Use one ${callerTool} call per message.`,
    };
  }

  const envelope = stripRoutingEnvelope(text);
  if (envelope === undefined) {
    return {
      error:
        'text starts with a routing message envelope but is not one complete `<message to="...">...</message>` block.',
    };
  }

  return {
    error:
      'text uses an obsolete `<message to="...">...</message>` delivery envelope. ' +
      `Pass the body directly to ${callerTool}; its routing fields are authoritative.`,
  };
}

// Mirrors the host's THREAD_KEY_PATTERN (src/db/thread-key-anchors.ts); the host's check is the one that holds.
const THREAD_KEY_MAX_LENGTH = 128;
const THREAD_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

const THREAD_KEY_DESCRIPTION =
  'Optional stable id for ONE incident or topic (e.g. "db-backup-job-42-since-run-9001"). First post with a key is a new top-level post; later posts with the SAME key — any fire, any day — go in that post\'s thread; a NEW key is a new top-level post, so mint a new key when an incident ends and another begins. Omit for ordinary messages. Letters, digits, . _ : - only; max 128 chars. Leaves the current thread, including in the channel you are in: to keep replying here, omit it.';

const IN_PLACE_THREAD_KEY_DESCRIPTION =
  'Optional. The thread_key the target message was sent with, when it went into an incident thread — routes this to the message inside that thread. Omit otherwise.';

export function parseThreadKey(raw: unknown): { threadKey: string | null } | { error: string } {
  if (raw === undefined || raw === null) return { threadKey: null };
  if (typeof raw !== 'string') return { error: 'thread_key must be a string' };
  const key = raw.trim();
  if (!key) return { threadKey: null };
  if (key.length > THREAD_KEY_MAX_LENGTH) {
    return { error: `thread_key is too long (${key.length} characters, max ${THREAD_KEY_MAX_LENGTH})` };
  }
  if (!THREAD_KEY_PATTERN.test(key)) {
    return {
      error: 'thread_key may contain only letters, digits, and . _ : - and must start with a letter or digit',
    };
  }
  return { threadKey: key };
}

/**
 * Resolve a destination name to routing fields.
 *
 * If `to` is omitted, use the session's default reply routing (channel +
 * thread the conversation is in) — the agent replies in place.
 *
 * If `to` is specified, look up the named destination. A send to the chat the
 * conversation is in continues its thread (`inheritedThreadFor`); a send to any
 * other chat starts a new conversation.
 *
 * `leaveThread` drops the inherited thread: the host only resolves a keyed
 * post (and the thread it continues) for a row that names no thread.
 */
export function resolveRouting(
  to: string | undefined,
  leaveThread = false,
): { channel_type: string; platform_id: string; thread_id: string | null; resolvedName: string } | { error: string } {
  if (!to) {
    if (getTaskSeriesId()) {
      return { error: `to is required for task sessions. Options: ${destinationList()}` };
    }

    const session = getSessionRouting();
    if (session.channel_type && session.platform_id) {
      return {
        channel_type: session.channel_type,
        platform_id: session.platform_id,
        thread_id: leaveThread ? null : inheritedThreadFor(session.platform_id),
        resolvedName: '(current conversation)',
      };
    }

    // Legacy/internal sessions may lack a routing row: fall back only when exactly one destination exists.
    const all = getAllDestinations();
    if (all.length === 0) return { error: 'No destinations configured.' };
    if (all.length > 1) {
      return {
        error: `You have multiple destinations — specify "to". Options: ${all.map((d) => d.name).join(', ')}`,
      };
    }
    to = all[0].name;
  }

  const dest = findByName(to);
  if (!dest) return { error: `Unknown destination "${to}". Known: ${destinationList()}` };
  if (dest.type === 'channel') {
    return {
      channel_type: dest.channelType!,
      platform_id: dest.platformId!,
      thread_id: leaveThread ? null : inheritedThreadFor(dest.platformId!),
      resolvedName: to,
    };
  }
  return { channel_type: 'agent', platform_id: dest.agentGroupId!, thread_id: null, resolvedName: to };
}

/** The host stays the enforcer; without readable config this answers no and the host's refusal still applies. */
function isReservedOutcomeChannel(platformId: string): boolean {
  try {
    return getConfig().outcomeReportingExternalChannels.includes(platformId);
  } catch {
    return false;
  }
}

export const sendMessage: McpToolDefinition = {
  tool: {
    name: 'send_message',
    description:
      'Send a structured public message. Omit `to` for the CURRENT conversation; pass it only for a requested different destination. Use reply for requested interaction, outcome for one finished human work item, urgent/decision for material exceptions, handoff for actionable coordination, and progress only for an internal work record. The harness owns acknowledgment/liveness. A container file path is not user-accessible: attach it with send_file, or excerpt its content here instead of naming the path.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        to: {
          type: 'string',
          description: 'Destination name (e.g., "family", "worker-1"). Optional when replying in this conversation.',
        },
        text: {
          type: 'string',
          description: `Message content. For purpose="outcome": one line, at most ${OUTCOME_LIMITS.summary} characters, giving the product result and why it matters. A longer or multi-line outcome is refused.`,
        },
        purpose: {
          type: 'string',
          enum: [...OUTCOME_PURPOSES],
          description:
            'Required for opted-in channel sends. Progress stays internal; outcome is one finished human work item; reply is requested human interaction; urgent/decision preserve real incidents and authority; handoff is actionable coordination.',
        },
        outcome: {
          type: 'object',
          description: `The rest of an outcome report. With \`text\` and the labels added when it is posted, at most ${OUTCOME_LIMITS.report} characters in total.`,
          properties: {
            workItem: {
              type: 'string',
              description:
                'Legacy original GitHub PR/issue or Slack request URL. Omit when using the harness requestId.',
            },
            requestId: {
              type: 'integer',
              description:
                'Harness-supplied id from the original inbound <message id="…"> or <task id="…">. Required when several requests are available.',
            },
            verified: {
              type: 'string',
              maxLength: OUTCOME_LIMITS.verified,
              description: `One line, at most ${OUTCOME_LIMITS.verified} characters: what you checked and the result.`,
            },
            evidence: {
              type: 'string',
              maxLength: OUTCOME_LIMITS.evidence,
              description: `Optional accessible HTTPS evidence link, at most ${OUTCOME_LIMITS.evidence} characters.`,
            },
            remaining: {
              type: 'string',
              maxLength: OUTCOME_LIMITS.remaining,
              description: `Optional. One line, at most ${OUTCOME_LIMITS.remaining} characters: what is left and who owns it.`,
            },
            needsYou: {
              type: 'string',
              maxLength: OUTCOME_LIMITS.needsYou,
              description: `Optional. One line, at most ${OUTCOME_LIMITS.needsYou} characters: the decision or action you need from the person.`,
            },
          },
          required: ['verified'],
        },
        thread_key: { type: 'string', description: THREAD_KEY_DESCRIPTION },
        continue_thread: { type: 'string', description: CONTINUE_THREAD_DESCRIPTION },
      },
      required: ['text'],
    },
  },
  async handler(args) {
    const rawText = args.text as string;
    if (!rawText) return err('text is required');
    const normalized = normalizeToolMessageText(rawText, 'send_message');
    if ('error' in normalized) return err(normalized.error);
    let text = normalized.text;
    if (!text) return err('text is required');

    const key = parseThreadKey(args.thread_key);
    if ('error' in key) return err(key.error);
    const cont = parseContinueThread(args.continue_thread, key.threadKey);
    if ('error' in cont) return err(cont.error);

    const purpose = args.purpose;
    const reportsOutcome = outcomeReportingEnabled() && purpose === 'outcome';
    const routing = resolveRouting(args.to as string | undefined, key.threadKey !== null && !reportsOutcome);
    if ('error' in routing) return err(routing.error);

    const policy = outcomeReportingEnabled() && routing.channel_type !== 'agent';
    if (policy && !OUTCOME_PURPOSES.some((value) => value === purpose))
      return err(
        'Choose an explicit purpose: progress stays internal; outcome, reply, urgent, decision or actionable handoff may reach the channel.',
      );
    let reportedOutcome = args.outcome;
    if (policy && purpose === 'outcome' && cont.continueThread)
      return err(
        'An outcome reports in its own request thread and cannot take continue_thread. Send it without, or post to the other thread with purpose reply or handoff.',
      );
    if (policy && purpose === 'outcome' && isReservedOutcomeChannel(routing.platform_id))
      return err(
        'This channel has an existing terminal reporter. Hand off the outcome through that route; do not post a competing report.',
      );
    if (policy && purpose === 'outcome') {
      try {
        const rawOutcome = args.outcome as Record<string, unknown> | undefined;
        let trustedRequest: TrustedRequestIdentity | undefined;
        if (rawOutcome?.workItem === undefined) {
          const candidate = resolveRequestCandidate(rawOutcome?.requestId);
          // The runner validates only that this request id came from its trusted candidate set.
          // The host reopens that inbound row and derives the authoritative origin key.
          trustedRequest = {
            sessionId: 'runner-validation',
            messageId: candidate.messageId,
            sequence: candidate.sequence,
          };
          reportedOutcome = { ...rawOutcome, requestId: candidate.sequence };
        }
        text = renderWorkOutcome(text, reportedOutcome, trustedRequest).text;
      } catch (error) {
        return err(error instanceof Error ? error.message : String(error));
      }
    }
    const internal = policy && purpose === 'progress';
    const id = generateId();
    const denial = internal || routing.channel_type === 'agent' ? null : chatSendDenial();
    if (denial) return err(denial);
    const seq = await writeMessageOut(
      withStatusSubtext({
        id,
        in_reply_to: getCurrentInReplyTo(),
        kind: internal ? 'work_log' : 'chat',
        // Agent-composed reply text, eligible for the status subtext.
        agentReply: !internal,
        platform_id: routing.platform_id,
        channel_type: routing.channel_type,
        thread_id: routing.thread_id,
        content: JSON.stringify({
          text,
          ...(key.threadKey ? { threadKey: key.threadKey } : {}),
          ...(cont.continueThread ? { continueThread: cont.continueThread } : {}),
          ...(policy
            ? {
                reporting: {
                  version: 1,
                  purpose,
                  ...(purpose === 'outcome' ? { outcome: reportedOutcome, summary: normalized.text } : {}),
                },
              }
            : {}),
        }),
      }),
    );

    if (seq < 0) return refusedByBudget();
    if (internal) return ok(`Recorded internally (id: ${seq}); no channel message was sent.`);
    if (policy && purpose === 'outcome') {
      const ack = await awaitDeliveryAck(id, 5000);
      if (!ack)
        return ok(
          `Outcome queued (id: ${seq}); delivery unconfirmed. Reuse the same work item; do not report delivery as confirmed or create a replacement key.`,
        );
      if (ack.status === 'failed') return err(`Outcome not delivered: ${ack.error ?? 'host rejected delivery'}`);
      return ok(
        `Outcome receipt confirmed (id: ${seq}, platform_message_id: ${ack.platformMessageId ?? 'unknown'}). This may reuse an already delivered report; do not post a second summary.`,
      );
    }
    log(`send_message: #${seq} → ${routing.resolvedName}`);
    return ok(`Message queued for ${routing.resolvedName} (id: ${seq}). Delivery is unconfirmed.`);
  },
};

export const sendFile: McpToolDefinition = {
  tool: {
    name: 'send_file',
    description:
      'Send a file from your workspace. Omit `to` to post in the current conversation (the thread/channel you are working in) — the default, regardless of destination count. Pass `to` only to reach a different destination than the current conversation. Use this to deliver artifacts you produced — charts, PDFs, generated images, reports, self-contained HTML — rather than dumping their contents into chat. A container path is never openable by the user directly; this is how they actually receive the file.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        to: { type: 'string', description: 'Destination name. Optional when replying in this conversation.' },
        path: { type: 'string', description: 'File path (relative to /workspace/agent/ or absolute)' },
        text: { type: 'string', description: 'Optional accompanying message' },
        filename: { type: 'string', description: 'Display name (default: basename of path)' },
        thread_key: { type: 'string', description: THREAD_KEY_DESCRIPTION },
        continue_thread: { type: 'string', description: CONTINUE_THREAD_DESCRIPTION },
        expected_sha256: {
          type: 'string',
          description: 'Optional 64-character lowercase hex SHA-256; refuses to send if the opened file bytes differ.',
        },
        resend: {
          type: 'boolean',
          description: 'Send a file again to a place it already went to. Without it, identical content is refused there.',
        },
      },
      required: ['path'],
    },
  },
  async handler(args) {
    const filePath = args.path as string;
    if (!filePath) return err('path is required');

    let expectedSha256: string | null = null;
    if (args.expected_sha256 !== undefined) {
      if (typeof args.expected_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(args.expected_sha256)) {
        return err('expected_sha256 must be a 64-character lowercase hex SHA-256 digest.');
      }
      expectedSha256 = args.expected_sha256;
    }

    // Reject a caption wrapped in a routing envelope before anything is staged.
    let caption = '';
    if (args.text) {
      const normalized = normalizeToolMessageText(args.text as string, 'send_file');
      if ('error' in normalized) return err(normalized.error);
      caption = normalized.text;
    }

    const key = parseThreadKey(args.thread_key);
    if ('error' in key) return err(key.error);
    const cont = parseContinueThread(args.continue_thread, key.threadKey);
    if ('error' in cont) return err(cont.error);

    const routing = resolveRouting(args.to as string | undefined, key.threadKey !== null);
    if ('error' in routing) return err(routing.error);
    const denial = routing.channel_type === 'agent' ? null : chatSendDenial();
    if (denial) return err(denial);

    const resolvedPath = path.isAbsolute(filePath) ? filePath : path.resolve('/workspace/agent', filePath);
    if (!fs.existsSync(resolvedPath)) return err(`File not found: ${filePath}`);

    let realPath: string;
    let fileContent: Buffer;
    if (isAgyGeneratedImagePath(resolvedPath)) {
      const image = readAgyGeneratedImage(resolvedPath, SEND_FILE_MAX_BYTES);
      if ('error' in image) return err(image.error);
      realPath = resolvedPath;
      fileContent = image.content;
    } else {
      // Follow symlinks for the allowlist check so a link inside /workspace
      // pointing to a host-sensitive file can't sneak out via send_file.
      try {
        realPath = fs.realpathSync(resolvedPath);
      } catch {
        return err('Path not allowed for send_file.');
      }
      if (!isAllowedFilePath(realPath)) {
        return err(`Path not allowed for send_file. Files must be under ${SEND_FILE_ALLOWED_PREFIXES.join(', ')}.`);
      }

      const stat = fs.statSync(realPath);
      if (stat.size === 0) return err('File is empty.');
      if (stat.size > SEND_FILE_MAX_BYTES) {
        return err(
          `File too large (${(stat.size / 1024 / 1024).toFixed(1)}MB). Max ${SEND_FILE_MAX_BYTES / 1024 / 1024}MB.`,
        );
      }
      fileContent = fs.readFileSync(realPath);
    }

    // path.basename strips any traversal in the optional display name.
    const filename = path.basename((args.filename as string) || path.basename(realPath));

    const contentHash = crypto.createHash('sha256').update(fileContent).digest('hex');
    if (expectedSha256 && contentHash !== expectedSha256) {
      return err(
        `Digest mismatch for "${filename}": file hashes to ${contentHash.slice(0, 12)}, expected ${expectedSha256.slice(0, 12)}. NOT sent.`,
      );
    }
    const threadKey = routing.channel_type === 'agent' ? null : key.threadKey;
    const sentKey = [routing.channel_type, routing.platform_id, routing.thread_id, threadKey, contentHash].join();
    const prior = sentFiles.get(sentKey);
    if (prior && args.resend !== true) {
      return err(
        `Duplicate content: "${filename}" is identical to "${prior}", already sent or queued to ${routing.resolvedName}. NOT sent. To send it again on purpose, pass resend: true. If this is a browser screenshot, the page likely hasn't changed — navigate or wait for re-render, then re-capture.`,
      );
    }

    const id = generateId();
    const outboxDir = path.join('/workspace/outbox', id);
    fs.mkdirSync(outboxDir, { recursive: true });
    fs.writeFileSync(path.join(outboxDir, filename), fileContent);

    const seq = await writeMessageOut(
      withStatusSubtext({
        id,
        in_reply_to: getCurrentInReplyTo(),
        kind: 'chat',
        // A captioned file is stamped like a reply; a bare file gets no subtext line.
        agentReply: caption.trim() !== '',
        platform_id: routing.platform_id,
        channel_type: routing.channel_type,
        thread_id: routing.thread_id,
        content: JSON.stringify(
          key.threadKey
            ? {
                text: caption,
                files: [filename],
                threadKey: key.threadKey,
                ...(cont.continueThread ? { continueThread: cont.continueThread } : {}),
              }
            : { text: caption, files: [filename] },
        ),
      }),
    );

    if (seq < 0) return refusedByBudget();
    log(`send_file: ${id} → ${routing.resolvedName} (${filename}), awaiting host ack`);

    // Wait for the host's delivery ack, or uploads that silently failed (scope, size) would report success.
    const ack = await awaitDeliveryAck(id, SEND_FILE_ACK_TIMEOUT_MS);
    if (!ack) {
      // The upload may already have reached the platform, so dedupe a retry.
      sentFiles.set(sentKey, filename);
      return ok(
        `File "${filename}" queued for ${routing.resolvedName} (id: ${id}) — delivery unconfirmed (host did not respond within ${SEND_FILE_ACK_TIMEOUT_MS / 1000}s).`,
      );
    }
    if (ack.status === 'delivered') {
      sentFiles.set(sentKey, filename);
      return ok(
        `File "${filename}" delivered to ${routing.resolvedName} (id: ${id}${ack.platformMessageId ? `, platform_message_id: ${ack.platformMessageId}` : ''}).`,
      );
    }
    // Don't record the hash, so a corrected retry is allowed.
    return err(
      `File upload failed for "${filename}" to ${routing.resolvedName}: ${ack.error ?? 'unknown error'}. The file is staged at ${realPath}.`,
    );
  },
};

export const editMessage: McpToolDefinition = {
  tool: {
    name: 'edit_message',
    description: 'Edit a previously sent message. Targets the same destination the original message was sent to.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        messageId: { type: 'integer', description: 'Message ID (the numeric id shown in messages)' },
        text: { type: 'string', description: 'New message content' },
        thread_key: { type: 'string', description: IN_PLACE_THREAD_KEY_DESCRIPTION },
      },
      required: ['messageId', 'text'],
    },
  },
  async handler(args) {
    const seq = Number(args.messageId);
    const rawText = args.text as string;
    if (!seq || !rawText) return err('messageId and text are required');
    const key = parseThreadKey(args.thread_key);
    if ('error' in key) return err(key.error);
    const normalized = normalizeToolMessageText(rawText, 'edit_message');
    if ('error' in normalized) return err(normalized.error);
    const text = normalized.text;
    if (!text) return err('messageId and text are required');

    const platformId = getMessageIdBySeq(seq);
    if (!platformId) return err(`Message #${seq} not found`);

    const routing = getRoutingBySeq(seq);
    if (!routing || !routing.channel_type || !routing.platform_id) {
      return err(`Cannot determine destination for message #${seq}`);
    }

    const id = generateId();
    await writeMessageOut(
      withStatusSubtext({
        id,
        kind: 'chat',
        agentReply: true,
        platform_id: routing.platform_id,
        channel_type: routing.channel_type,
        thread_id: routing.thread_id,
        content: JSON.stringify(
          key.threadKey
            ? { operation: 'edit', messageId: platformId, text, threadKey: key.threadKey }
            : { operation: 'edit', messageId: platformId, text },
        ),
      }),
    );

    log(`edit_message: #${seq} → ${platformId}`);
    return ok(`Message edit queued for #${seq}`);
  },
};

export const addReaction: McpToolDefinition = {
  tool: {
    name: 'add_reaction',
    description:
      'Add an emoji reaction to an inbound message, addressed by the numeric #N id shown on it. Good for lightweight acknowledgment when a full reply would be noise — eyes for seen, white_check_mark for done.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        messageId: { type: 'integer', description: 'Message ID (the numeric id shown in messages)' },
        emoji: { type: 'string', description: 'Emoji name (e.g., thumbs_up, heart, check)' },
        thread_key: { type: 'string', description: IN_PLACE_THREAD_KEY_DESCRIPTION },
      },
      required: ['messageId', 'emoji'],
    },
  },
  async handler(args) {
    const seq = Number(args.messageId);
    const emoji = args.emoji as string;
    if (!seq || !emoji) return err('messageId and emoji are required');
    const key = parseThreadKey(args.thread_key);
    if ('error' in key) return err(key.error);

    const platformId = getMessageIdBySeq(seq);
    if (!platformId) return err(`Message #${seq} not found`);

    const routing = getRoutingBySeq(seq);
    if (!routing || !routing.channel_type || !routing.platform_id) {
      return err(`Cannot determine destination for message #${seq}`);
    }

    const id = generateId();
    await writeMessageOut({
      id,
      kind: 'chat',
      platform_id: routing.platform_id,
      channel_type: routing.channel_type,
      thread_id: routing.thread_id,
      content: JSON.stringify(
        key.threadKey
          ? { operation: 'reaction', messageId: platformId, emoji, threadKey: key.threadKey }
          : { operation: 'reaction', messageId: platformId, emoji },
      ),
    });

    log(`add_reaction: #${seq} → ${emoji} on ${platformId}`);
    return ok(`Reaction queued for #${seq}`);
  },
};

registerTools([sendMessage, sendFile, editMessage, addReaction]);
