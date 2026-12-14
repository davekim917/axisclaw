import { setTimeout as delay } from 'node:timers/promises';
import { ProviderAdmissionDeferredError } from '../../providers/types.js';
/** The repository ingress fence as an admission gate, so poll-loop.ts never knows a fence exists. */
import { clearTickRepositoryBarrier, getActiveRepositoryMountBarrier, setTickRepositoryBarrier } from './selection.js';
import { acknowledgeRepositoryMountBarrier, getRepositoryMountBarrierAck } from './session-state.js';

let reportedFailure: string | null = null;

/**
 * Hold admission while the host holds a repository fence, and publish the ack the host waits for (only this
 * idle boundary acks; mid-turn observers only drain). The WHOLE path fails CLOSED here: `evaluateAdmission`
 * treats a throwing gate as not holding, and a swallowed failure would start a turn under an active fence. A
 * held tick touches no heartbeat, so a broken DB gets the container reaped.
 */
export function repositoryFenceAdmissionGate(): boolean {
  try {
    const token = getActiveRepositoryMountBarrier();
    setTickRepositoryBarrier(token);
    if (token !== null && getRepositoryMountBarrierAck() !== token) acknowledgeRepositoryMountBarrier(token);
    reportedFailure = null;
    return token !== null;
  } catch (error) {
    const message = String(error);
    if (reportedFailure !== message) {
      reportedFailure = message;
      console.error(`[admission] repository fence check failed — holding admission: ${message}`);
    }
    clearTickRepositoryBarrier();
    return true;
  }
}

export function sqliteLockCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^SQLITE_(BUSY|LOCKED)(_|$)/.test(code) ? code : undefined;
}

export async function retryDeferredCleanup(write: () => void): Promise<void> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      write();
      return;
    } catch (cause) {
      if (!sqliteLockCode(cause)) throw cause;
      if (Date.now() >= deadline)
        throw new ProviderAdmissionDeferredError('Outbound DB still locked during admission cleanup', { cause });
      await delay(100);
    }
  }
}
