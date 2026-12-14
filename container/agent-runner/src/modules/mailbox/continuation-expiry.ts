export const WORK_CONTINUATION_RESUME_MAX_ATTEMPTS = 2;

type RecoveryState = { phase: 'queued' | 'running'; runner_id?: string; resume_attempts: number };

// The host records authorization before spawning. A runner claim is the first evidence it started.
export function isAwaitingContinuationClaim(work: RecoveryState): boolean {
  return (
    work.phase === 'queued' &&
    work.runner_id === undefined &&
    work.resume_attempts <= WORK_CONTINUATION_RESUME_MAX_ATTEMPTS
  );
}

export function taskContinuationEndReason(
  work: RecoveryState & { source_message_id?: string },
  sourceExists: (id: string) => boolean,
): 'source-gone' | 'attempts-exhausted' | undefined {
  if (work.source_message_id && !sourceExists(work.source_message_id)) return 'source-gone';
  if (work.resume_attempts >= WORK_CONTINUATION_RESUME_MAX_ATTEMPTS && !isAwaitingContinuationClaim(work)) {
    return 'attempts-exhausted';
  }
  return undefined;
}

export function continuationAuthorization(work: {
  id: string;
  recovery_episode: number;
  resume_attempts: number;
}): string {
  return JSON.stringify([work.id, work.recovery_episode, work.resume_attempts]);
}
