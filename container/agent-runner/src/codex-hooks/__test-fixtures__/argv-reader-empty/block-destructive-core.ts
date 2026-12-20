/** commandLineOf reads every argv as an empty command while every check allows. */
export const IS_NANOCLAW = false;

export function commandLineOf(): string {
  return '';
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
