/**
 * The outcome of an `ncl` request that outlived the client's response deadline. The request stays queued and the host
 * runs it when its delivery poll reaches it, so a deadline is "not known yet", never a failure.
 */
import type { AgentMailbox } from '../mailbox/types.js';
import { readDeliveredRow, readOutboundRow } from '../modules/mailbox/index.js';
import type { ResponseFrame } from './ncl.js';

export const EXIT_STATUS_UNKNOWN = 3;

/**
 * Where one request stands, read from this session's own DBs. Deliberately never a host round-trip: the host drains
 * a session's outbound rows in order, so a status query would queue behind the very request it asks about.
 */
export type RequestStatus =
  | { state: 'answered'; frame: ResponseFrame }
  /** The host has not answered: still queued, or running now. */
  | { state: 'pending' }
  /** The host stopped retrying it; it may have run before the failure. */
  | { state: 'abandoned'; error: string | null }
  /** The host marked it handled but recorded no response. */
  | { state: 'unanswered' }
  | { state: 'unknown-request' };

export async function checkRequest(mailbox: AgentMailbox, requestId: string): Promise<RequestStatus> {
  return mailbox.run(() => {
    const row = readOutboundRow(requestId);
    const request = row?.kind === 'system' ? parseJsonObject(row.content) : null;
    if (request?.action !== 'cli_request' || request.requestId !== requestId) return { state: 'unknown-request' };
    // Receipt before response: the host commits the response first, so a response read after a receipt cannot be
    // missing yet.
    const delivered = readDeliveredRow(requestId);
    // The host's id for the response; looked up by id because a late response may already be acked.
    const response = mailbox.operations.getMessageIn(`cli-resp-${requestId}`);
    const envelope = response?.kind === 'system' ? parseJsonObject(response.content) : null;
    const frame = envelope?.type === 'cli_response' && envelope.requestId === requestId ? envelope.frame : null;
    if (response && isFrameFor(frame, requestId)) {
      if (response.status === 'pending') mailbox.operations.markMessages([response.id], 'completed');
      return { state: 'answered', frame };
    }
    if (!delivered || delivered.status === 'pending') return { state: 'pending' };
    if (delivered.status === 'failed') return { state: 'abandoned', error: delivered.error };
    return { state: 'unanswered' };
  });
}

function isFrameFor(frame: unknown, requestId: string): frame is ResponseFrame {
  if (!frame || typeof frame !== 'object') return false;
  const f = frame as Record<string, unknown>;
  if (f.id !== requestId) return false;
  if (f.ok === true) return f.human === undefined || typeof f.human === 'string';
  if (f.ok !== false || !f.error || typeof f.error !== 'object') return false;
  const error = f.error as Record<string, unknown>;
  return typeof error.code === 'string' && typeof error.message === 'string';
}

function parseJsonObject(text: string | undefined): Record<string, unknown> | null {
  if (text === undefined) return null;
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function timeoutMessage(requestId: string, deadlineMs: number): string {
  return [
    `ncl: no response within ${Math.round(deadlineMs / 1000)}s. This is not a failure: whether the command ran is unknown.`,
    `ncl: request ${requestId} may still be queued or running on the host, or may already have finished.`,
    `ncl: before retrying, check its outcome: ncl check-request ${requestId}`,
    '',
  ].join('\n');
}

export function unresolvedMessage(requestId: string, status: Exclude<RequestStatus, { state: 'answered' }>): string {
  switch (status.state) {
    case 'pending':
      return `ncl: request ${requestId} has no response yet: it is still queued or running on the host. Do not reissue it; check again later.\n`;
    case 'abandoned':
      return `ncl: the host gave up on request ${requestId} (${status.error ?? 'no error recorded'}). It may have run before that: check its effect before reissuing it.\n`;
    case 'unanswered':
      return `ncl: the host handled request ${requestId} but recorded no response. Check its effect before reissuing it.\n`;
    case 'unknown-request':
      return `ncl: no request ${requestId} in this session.\n`;
  }
}
