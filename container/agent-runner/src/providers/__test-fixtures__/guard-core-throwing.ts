/**
 * Throwing-core stub: the named evaluators are functions but throw when called.
 * claude.ts's hooks must refuse the call (not crash the turn). Pointed at via setGuardCorePathsForTest({ destructive }).
 */
export function evaluateSelfApproval(): { action: 'allow' | 'block' } {
  throw new Error('STUB-CORE: evaluateSelfApproval boom');
}
export function evaluateSnowflakeConnector(): { action: 'allow' | 'block' } {
  throw new Error('STUB-CORE: evaluateSnowflakeConnector boom');
}
export function evaluateGitCloneDestination(): { action: 'allow' | 'block' } {
  throw new Error('STUB-CORE: evaluateGitCloneDestination boom');
}
