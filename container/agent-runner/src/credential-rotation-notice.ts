/**
 * Notice for a turn replayed on a rotated credential. Without it the agent reads
 * the exhausted credential's "usage limit · resets …" text in its own history
 * and schedules a wake instead of continuing. Every sentence must hold on the
 * weakest path: rotation also fires on retryable non-limit errors, and neither
 * provider verifies that backgrounded shell commands died with the attempt.
 */

import type { MessageInRow } from './db/messages-in.js';

export interface CredentialRotationInfo {
  /** 1-based position of the credential now active (primary is 1). */
  position: number;
  ringSize: number;
}

/** Emit only when a rotation actually happened, never for a plain retry. */
export function formatCredentialRotationNotice(info: CredentialRotationInfo): string {
  return (
    '<runner-credential-rotation>\n' +
    'The previous attempt at this batch was interrupted by an upstream failure on the credential it was running on ' +
    '(a usage limit, or a retryable API error such as an overload or upstream error). ' +
    `The runner rotated to a different credential (slot ${info.position} of ${info.ringSize}) and this attempt is running on it.\n` +
    'Any "You\'ve hit your … limit · resets …" text in your conversation history describes the PREVIOUS credential ' +
    'and does not apply to this attempt: do not pause, schedule a wake, or wait for a reset because of it.\n' +
    'Subagents launched by the previous attempt (Agent tool, including run_in_background) died with it; their ' +
    'partial work on disk survives. Backgrounded shell commands are different: the runner does not verify whether ' +
    'they survived, so check (process list, output files) before re-running anything with side effects. ' +
    'Inspect what landed, then re-dispatch only what is still needed.\n' +
    '</runner-credential-rotation>'
  );
}

/**
 * The prompt is replaced by a pointer when the resumed transcript already holds
 * it, so the batch is not in context twice. Pass `rotation` only from the
 * rotation retry: the notice must never appear on a retry that swapped nothing.
 * `acted: false` (no attempt at this batch started a tool call) drops the
 * instruction to inspect side effects, since there are none.
 */
export function formatCredentialRetryPrompt(
  prompt: string,
  batch: MessageInRow[],
  rotation?: { rotated: boolean; position?: number; ringSize?: number },
  promptAlreadyInTranscript = false,
  acted = true,
): string {
  const payload = promptAlreadyInTranscript
    ? 'The interrupted batch is the inbound message this attempt already recorded above in this conversation; it is not repeated here.\n'
    : prompt;
  if (!acted && rotation?.rotated) {
    return (
      '<runner-retry-provenance>\n' +
      'The previous attempt at this batch was refused by the API before it took any action, so there is nothing to ' +
      'inspect or undo. It ran on a credential that has since been rotated: any usage-limit text in this ' +
      'conversation describes that credential, not this attempt.\n' +
      '</runner-retry-provenance>\n\n' +
      payload
    );
  }
  const task = batch.find((message) => message.kind === 'task');
  const occurrence = task ? ` Task occurrence ID: ${JSON.stringify(task.id)}.` : '';
  const rotationNotice =
    rotation?.rotated && rotation.position !== undefined && rotation.ringSize !== undefined
      ? `${formatCredentialRotationNotice({ position: rotation.position, ringSize: rotation.ringSize })}\n\n`
      : '';
  return (
    '<runner-retry-provenance>\n' +
    'A retryable failure interrupted an earlier attempt for this same inbound batch.' +
    `${occurrence} The runner has not recorded a completed result for this batch. ` +
    'Treat the repeated payload below as retry context, not a new delivery. ' +
    'Before repeating side effects, inspect durable effects already produced, then continue the unfinished work.\n' +
    '</runner-retry-provenance>\n\n' +
    rotationNotice +
    payload
  );
}
