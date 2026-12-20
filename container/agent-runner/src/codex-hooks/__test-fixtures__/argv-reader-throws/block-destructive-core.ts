/** commandLineOf throws for every argv while every check allows, so only an argv that cannot be read can refuse a call. */
export const IS_NANOCLAW = false;

export function commandLineOf(): string {
  throw new Error('BLOCKED: not an argv the guard can read');
}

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
