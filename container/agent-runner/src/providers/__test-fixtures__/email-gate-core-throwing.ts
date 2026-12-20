/** An email-gate core whose evaluator throws. Pointed at via setGuardCorePathsForTest({ emailGate }). */
export function evaluateEmailSend(): never {
  throw new Error('STUB-CORE: evaluateEmailSend boom');
}
