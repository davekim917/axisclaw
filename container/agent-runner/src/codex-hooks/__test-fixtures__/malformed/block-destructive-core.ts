/** Only the destructive guard's own exports are broken; the checks the chain asks before it allow. */
export const evaluateBashCommand = 'not-a-function';
export const consumeGateApproval = 123;
export const runNanoclawGate = null;
export const IS_NANOCLAW = 'nope';

export function evaluateSelfApproval(): { action: 'allow' } {
  return { action: 'allow' };
}
export function evaluateSnowflakeConnector(): { action: 'allow' } {
  return { action: 'allow' };
}
export function evaluateGitCloneDestination(): { action: 'allow' } {
  return { action: 'allow' };
}
