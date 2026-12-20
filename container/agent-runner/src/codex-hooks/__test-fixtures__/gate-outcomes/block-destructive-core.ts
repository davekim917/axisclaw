/** Every command gates; its text picks what the approval and the post-approval check answer. */
export const IS_NANOCLAW = true;

export function evaluateBashCommand(
  command: string,
  opts?: { skipGate?: boolean },
): { action: 'allow' | 'block' | 'gate'; reason?: string } {
  if (!opts?.skipGate) return { action: 'gate', reason: 'stub gated command' };
  if (command.includes('POST_THROWS')) throw new Error('post-check blew up');
  return { action: 'allow' };
}

export function consumeGateApproval(command: string): boolean {
  return command.includes('APPROVED_ALREADY');
}

export function runNanoclawGate(command: string): 'approved' | 'denied' | 'timeout' {
  if (command.includes('GATE_THROWS')) throw new Error('gate blew up');
  if (command.includes('GATE_DENIED')) return 'denied';
  if (command.includes('GATE_TIMEOUT')) return 'timeout';
  return 'approved';
}

export function evaluateSelfApproval(): { action: 'allow' } {
  return { action: 'allow' };
}
export function evaluateSnowflakeConnector(): { action: 'allow' } {
  return { action: 'allow' };
}
export function evaluateGitCloneDestination(): { action: 'allow' } {
  return { action: 'allow' };
}
