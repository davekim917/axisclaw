/**
 * Malformed email-gate core: importable, exports evaluateEmailSend, but returns a verdict with an UNKNOWN action
 * ('bogus'). The hook must refuse the call rather than read the non-'gate' action as an allow. Pointed at via
 * setGuardCorePathsForTest({ emailGate }).
 */
export function evaluateEmailSend(
  _command: string,
  _env: { isScheduledTask: boolean },
): { action: 'allow' | 'gate' } {
  return { action: 'bogus' as unknown as 'allow' }; // malformed → must NOT be honored
}
