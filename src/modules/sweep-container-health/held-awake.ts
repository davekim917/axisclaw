import { log } from '../../log.js';
import { openGateDeadlineMs } from '../bash-gate/index.js';
import { previewHeldUntilMs } from '../preview/service.js';
import { voiceCallHeldUntilMs } from '../voice-call/registry.js';

/**
 * Every reason a running session counts as active while its turn is quiet, as the instant the last of them lapses
 * (null with none). Both the chat idle reap and the stuck ceiling read this, so a new reason is added here once.
 *
 * - an approval gate the current container filed and is waiting on, with its heartbeat quiet;
 * - an open live preview, whose visitors use the app the container serves;
 * - a voice call link not yet used, or a live call, whose caller is talking to the agent.
 */
export async function heldAwakeUntilMs(
  sessionId: string,
  options: { unknownGateHolds?: boolean } = {},
): Promise<number | null> {
  const unknownGateHolds = options.unknownGateHolds ?? false;
  const gate = await openGateDeadlineMs(sessionId).catch((err: unknown) => {
    log.warn('Gate deadline lookup failed this tick', { sessionId, heldAwake: unknownGateHolds, err });
    return unknownGateHolds ? Infinity : null;
  });
  const reasons = [gate, previewHeldUntilMs(sessionId), voiceCallHeldUntilMs(sessionId)].filter(
    (at): at is number => at !== null,
  );
  return reasons.length > 0 ? Math.max(...reasons) : null;
}
