import { log } from '../../log.js';
import type { Session } from '../../types.js';

const REASONS = ['account limit', 'login refused', 'process ended'];

/** Tool calls a provider failure or an account change cut off in a container, whose own log is gone when it exits. */
export async function handleCallsCancelled(content: Record<string, unknown>, session: Session): Promise<void> {
  const calls = Array.isArray(content.calls) ? content.calls.filter((call) => typeof call === 'string') : [];
  log.warn('Agent calls cancelled, not by a person', {
    sessionId: session.id,
    calls: calls.slice(0, 20).map((call) => call.slice(0, 100)),
    background: content.background === true,
    reason: REASONS.find((reason) => reason === content.reason) ?? 'other',
  });
}
