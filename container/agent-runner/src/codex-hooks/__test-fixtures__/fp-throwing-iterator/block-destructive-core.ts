/** Every destructive export allows, so only the file-protection core beside it can refuse. */
export const IS_NANOCLAW = false;

export function evaluateBashCommand(): { action: 'allow' } {
  return { action: 'allow' };
}

export function consumeGateApproval(): boolean {
  return false;
}

export function runNanoclawGate(): 'denied' {
  return 'denied';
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
