/**
 * Spawn-time routing alone never brings back a fallback session whose
 * container stays busy enough to outlive every idle reap.
 */
import { readContainerConfig } from '../../container-config.js';
import {
  containerIdentityFor,
  isContainerStopping,
  killContainer,
  sameContainerIdentity,
  sessionStillActive,
  type ContainerIdentity,
} from '../../container-runner.js';
import { runRuntime } from '../../container-runtime.js';
import {
  SWEEP_DUTY_INVENTORY,
  asSessionContext,
  registerSweepDuty,
  registerSweepDutySource,
  writeSystemWake,
  type ContainerObservation,
  type SweepSessionContext,
  type WakePlan,
} from '../../host-sweep.js';
import { log } from '../../log.js';
import { resolveProviderName } from '../../db/container-configs.js';
import { isProviderUnavailable } from '../../db/provider-health.js';
import { PROVIDER_FALLBACK_APPLIED_ENV } from '../../provider-fallback.js';
import { requestWake } from '../../request-wake.js';

const PROVIDER_RETURN_ID_PREFIX = 'provider-return-';
/** Past this bound the inspect fails and this session's return waits for a later tick. */
const INSPECT_TIMEOUT_MS = 5_000;

export function isBetweenTurns(
  plan: Pick<WakePlan, 'dueCount' | 'workContinuation'>,
  observed: Pick<ContainerObservation, 'containerState' | 'processingClaimCount'>,
): boolean {
  if (plan.dueCount !== 0 || observed.processingClaimCount !== 0) return false;
  if (observed.containerState?.provider_executing === 1) return false;
  return plan.workContinuation?.phase !== 'running';
}

/**
 * The spawn marker is read back from the container itself so an adopted container (started by an earlier host)
 * is judged the same way as one this host spawned. The comparison runs inside the runtime's template: the
 * container env also carries credentials, which must never reach this process.
 */
async function readFallbackMarker(containerName: string): Promise<boolean> {
  const marker = `${PROVIDER_FALLBACK_APPLIED_ENV}=1`;
  const output = await runRuntime(
    ['inspect', '--format', `{{range .Config.Env}}{{if eq . "${marker}"}}1{{end}}{{end}}`, containerName],
    INSPECT_TIMEOUT_MS,
  );
  return output.trim() === '1';
}

/** Per session, the last container judged: a container's env cannot change, so each is inspected once. */
const fallbackMarkerBySession = new Map<string, { containerName: string; onFallback: boolean }>();

function evictEndedContainers(): void {
  for (const [sessionId, entry] of fallbackMarkerBySession) {
    if (containerIdentityFor(sessionId)?.containerName !== entry.containerName)
      fallbackMarkerBySession.delete(sessionId);
  }
}

type ReadFallbackMarker = (containerName: string) => boolean | Promise<boolean>;

async function containerOnFallback(
  sessionId: string,
  containerName: string,
  readMarker: ReadFallbackMarker,
): Promise<boolean | null> {
  const cached = fallbackMarkerBySession.get(sessionId);
  if (cached?.containerName === containerName) return cached.onFallback;
  try {
    const onFallback = await readMarker(containerName);
    evictEndedContainers();
    fallbackMarkerBySession.set(sessionId, { containerName, onFallback });
    return onFallback;
  } catch (err) {
    log.debug('provider-return: could not read the fallback marker — skipping this tick', { sessionId, err });
    return null;
  }
}

export function _resetProviderReturnForTesting(): void {
  fallbackMarkerBySession.clear();
}

export function _fallbackMarkerCacheSizeForTesting(): number {
  return fallbackMarkerBySession.size;
}

export async function sweepProviderReturn(
  ctx: SweepSessionContext,
  deps: { readMarker?: ReadFallbackMarker } = {},
): Promise<boolean> {
  const { session, observed, plan } = ctx;
  if (!observed || !isBetweenTurns(plan, observed)) return false;
  const target: ContainerIdentity | null = observed.containerIdentity;
  if (!target) return false;

  let containerConfig: ReturnType<typeof readContainerConfig>;
  try {
    containerConfig = readContainerConfig(ctx.agentGroupFolder);
  } catch (err) {
    log.debug('provider-return: container config unreadable — skipping', { sessionId: session.id, err });
    return false;
  }
  // Asked directly, not inferred from the spawn resolver: it also picks the primary when the fallback is in cooldown.
  const primaryProvider = resolveProviderName(session.agent_provider, containerConfig.provider);
  if (await isProviderUnavailable(session.agent_group_id, primaryProvider)) return false;
  if ((await containerOnFallback(session.id, target.containerName, deps.readMarker ?? readFallbackMarker)) !== true) {
    return false;
  }

  const fallbackProvider = containerConfig.providerFallback?.provider ?? 'its fallback provider';
  // The plan and observation are snapshots from before the awaits above: the container may have been replaced or
  // taken a turn since, and both are rechecked with no yield before the wake row.
  const outcome = await ctx.run((mailbox) => {
    // A stop that started during the awaits is someone else's decision about this container: leave it to them.
    if (!sameContainerIdentity(containerIdentityFor(session.id), target) || isContainerStopping(session.id)) {
      return 'replaced';
    }
    const current = {
      dueCount: mailbox.countDueMessages(),
      workContinuation: mailbox.readWorkContinuation(),
      containerState: mailbox.getContainerState(),
      processingClaimCount: mailbox.getProcessingClaimRows().length,
    };
    if (!isBetweenTurns(current, current)) return 'busy';
    const wakeId = `${PROVIDER_RETURN_ID_PREFIX}${Date.now()}`;
    const system = { kind: 'provider_fallback_return', provider: primaryProvider, from: fallbackProvider };
    if (current.workContinuation !== null) {
      writeSystemWake(
        mailbox,
        session,
        wakeId,
        `[system] This session ran on ${fallbackProvider} while ${primaryProvider} was unavailable. Your container ` +
          `was restarted between turns to move it back to ${primaryProvider}. Nothing was in flight, but if you are now ` +
          `on ${primaryProvider} your conversation memory does not include what happened on ${fallbackProvider}: ` +
          `catch up from this thread and your durable notes before acting. If work was underway, continue it; ` +
          `otherwise stay silent.`,
        system,
      );
      return 'wake';
    }
    // Idle between turns: record the gap notice as a non-triggering system metadata row (`on_wake = 1` hides it
    // from the dying fallback container; `kind = 'system'` keeps it out of chat routing, task classification, and
    // fresh-context resets; no recall partner means due-admission never promotes it).
    mailbox.insertMessageIfNew({
      id: wakeId,
      kind: 'system',
      timestamp: new Date().toISOString(),
      platformId: session.agent_group_id,
      channelType: 'agent',
      threadId: null,
      content: JSON.stringify({
        subtype: 'provider_fallback_return',
        text:
          `[system] This session ran on ${fallbackProvider} while ${primaryProvider} was unavailable. Your container ` +
          `was stopped between turns to move it back to ${primaryProvider}. If you are now on ${primaryProvider} ` +
          `your conversation memory does not include what happened on ${fallbackProvider}: catch up from this thread ` +
          `and your durable notes before acting.`,
        _system: system,
      }),
      processAfter: null,
      recurrence: null,
      trigger: 0,
      onWake: 1,
    });
    return 'stop_only';
  });
  // A replacement claims the phase so no later duty acts on the stale observation either.
  if (outcome === 'replaced') return true;
  if (outcome !== 'wake' && outcome !== 'stop_only') return false;

  if (!sameContainerIdentity(containerIdentityFor(session.id), target) || isContainerStopping(session.id)) return true;
  fallbackMarkerBySession.delete(session.id);
  if (outcome === 'wake') {
    log.warn('provider-return: primary available again — restarting the fallback container', {
      sessionId: session.id,
      containerName: target.containerName,
      primaryProvider,
      fallbackProvider,
    });
    killContainer(
      session.id,
      'provider fallback ended — returning to the primary',
      async () => {
        await requestWake(session, 'container-restart', {
          priority: 'interactive',
          guard: sessionStillActive(session.id),
        });
      },
      'respawn_after_stop',
    );
    return true;
  }
  log.warn('provider-return: primary available again — stopping idle fallback container', {
    sessionId: session.id,
    containerName: target.containerName,
    primaryProvider,
    fallbackProvider,
  });
  killContainer(session.id, 'provider fallback ended — returning to the primary');
  return true;
}

function registerProviderReturnSweepDuties(): void {
  registerSweepDuty({
    name: SWEEP_DUTY_INVENTORY.FORK6,
    phase: 'session:health',
    order: 15,
    // After self-heal (a failing container is healed, not returned), before the idle reaps.
    claims: (ctx) => sweepProviderReturn(ctx),
    run: (ctx) => {
      log.debug('Provider-fallback return handled this tick', { sessionId: asSessionContext(ctx).session.id });
    },
  });
}

registerSweepDutySource('sweep-provider-return', registerProviderReturnSweepDuties);
