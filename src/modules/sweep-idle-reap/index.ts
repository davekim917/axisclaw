/**
 * Idle reaps on the `session:health` exclusive chain: heal (10) → task reap
 * (20) → chat reap (30) → SLA (40). Known hazard: the task idle reaper can
 * kill a task-script container mid-run. After the walk, when wakes are queued
 * for memory, idle chat containers give up their slots before the quiet floor.
 */
import { isTaskThread } from '../../db/sessions.js';
import {
  containerIdentityFor,
  containerSpawnProvider,
  containerStartedAtMs,
  isContainerRunning,
  killContainer,
  slotWouldStartQueuedWake,
} from '../../container-runner.js';
import { log } from '../../log.js';
import { providerReportsBackgroundWork } from '../../providers/provider-container-registry.js';
import { withExistingMailboxSession } from '../../session-manager.js';
import type { Session } from '../../types.js';
import { isContinuationParked, type HostWorkContinuation, type NanoclawMailboxSession } from '../mailbox/index.js';
import {
  observeContainer,
  registerSweepDuty,
  registerSweepDutySource,
  SWEEP_DUTY_INVENTORY,
  type SweepSessionContext,
  type SweepTickContext,
} from '../../host-sweep.js';

import { CHAT_IDLE_REAP_KILL, hasKillEvidence, readKillEvidence } from '../sweep-continuation/kill-state.js';
import { heldAwakeUntilMs } from '../sweep-container-health/held-awake.js';
import { startChatReapFollowUp } from './reap-follow-up.js';
import { executionIdle, shouldReapIdleTaskContainer } from './task-idle.js';
export { shouldReapIdleTaskContainer } from './task-idle.js';

const id = SWEEP_DUTY_INVENTORY;

function holdsLiveContinuation(continuation: HostWorkContinuation | null): boolean {
  return continuation !== null && !isContinuationParked(continuation);
}

/**
 * Chat containers get a quiet-duration floor before reaping (a human may reply
 * within seconds). Keys on provider-agnostic signals, not `provider_status`
 * (only Codex writes it past startup). `provider_executing` must block the
 * reap: a turn waiting on a background agent emits nothing and holds no row,
 * claim or continuation, so message quiet is not idleness.
 */
export const CHAT_IDLE_REAP_MS = 15 * 60 * 1000;

export function shouldReapIdleChatContainer(
  threadId: string | null,
  dueMessageCount: number,
  processingClaimCount: number,
  providerExecuting: boolean,
  hasActiveContinuation: boolean,
  lastOutboundAtMs: number | null,
  lastInboundAtMs: number | null,
  now: number,
): boolean {
  const idleSinceMs = chatIdleSinceMs(
    threadId,
    dueMessageCount,
    processingClaimCount,
    providerExecuting,
    hasActiveContinuation,
    lastOutboundAtMs,
    lastInboundAtMs,
  );
  return idleSinceMs !== null && now - idleSinceMs >= CHAT_IDLE_REAP_MS;
}

/** When a chat container last did anything, or null while it has something to do. */
function chatIdleSinceMs(
  threadId: string | null,
  dueMessageCount: number,
  processingClaimCount: number,
  providerExecuting: boolean,
  hasActiveContinuation: boolean,
  lastOutboundAtMs: number | null,
  lastInboundAtMs: number | null,
): number | null {
  if (isTaskThread(threadId)) return null; // task threads use shouldReapIdleTaskContainer
  if (dueMessageCount !== 0 || processingClaimCount !== 0 || hasActiveContinuation) return null;
  if (providerExecuting) return null;
  if (lastOutboundAtMs === null) return null;
  // Idleness is the newest activity in EITHER direction: a container that has
  // consumed a fresh message but not yet emitted anything looks idle from
  // outbound alone, and no other guard covers it.
  return Math.max(lastOutboundAtMs, lastInboundAtMs ?? 0);
}

/**
 * When this chat container went idle, if it may give up its slot before the quiet floor; null when it may not. The
 * floor is also what protects the states the reap cannot see, so each is asked for here: a `wait` due within the
 * floor, anything the runner wrote that is still on its way out, a continuation or work record that cannot be read, and
 * unfinished work whose follow-up wake would take the slot straight back.
 */
function slotIdleSinceMs(session: Session, mailbox: NanoclawMailboxSession): number | null {
  // Due rows before claims: a row the container takes in between then shows up as one or the other. A row that came
  // due since the walk is not admitted yet, and would bring the session straight back.
  const dueCount = mailbox.countDueMessages() + mailbox.listDueAdmissionRows().length;
  const observed = observeContainer(mailbox, session.id);
  const startedAtMs = containerStartedAtMs(observed.containerIdentity?.containerName ?? null);
  const waitDueAt = mailbox.getNextScheduledWakeAt();
  const work = mailbox.readWorkContinuation();
  const delivered = mailbox.getDeliveredIds();
  if (
    startedAtMs === null ||
    (waitDueAt !== null && Date.parse(waitDueAt) - Date.now() < CHAT_IDLE_REAP_MS) ||
    mailbox.listOutboundMessageIds().some((messageId) => !delivered.has(messageId)) ||
    mailbox.pendingDeliveryRefusalNotices().length > 0 ||
    mailbox.hasUnreadableWorkRecord() ||
    hasKillEvidence(readKillEvidence(mailbox, startedAtMs))
  ) {
    return null;
  }
  return chatIdleSinceMs(
    session.thread_id,
    dueCount,
    observed.processingClaimCount,
    observed.containerState?.provider_executing !== 0,
    work === null ? mailbox.readContinuationPresence() !== null : holdsLiveContinuation(work),
    observed.lastOutboundAtMs,
    observed.lastInboundAtMs,
  );
}

/**
 * The last look before a chat container is stopped: closes its inbox if it is still idle, so that it cannot begin a
 * message on its way out. Only for a container this host spawned, whose runner is known to honour the closed inbox.
 */
async function closeInboxIfIdle(
  session: Session,
  stillIdle: (mailbox: NanoclawMailboxSession) => boolean,
): Promise<boolean> {
  const containerName = containerIdentityFor(session.id)?.containerName;
  if (containerName === undefined) return false;
  const closed = await withExistingMailboxSession(session.agent_group_id, session.id, (mailbox) =>
    mailbox.closeInboxIf(containerName, () => stillIdle(mailbox)),
  );
  return closed === true;
}

/** Runs one container's check; one that cannot be read keeps its slot. */
async function orKeep<T>(session: Session, check: () => Promise<T>): Promise<T | null> {
  try {
    return await check();
    // eslint-disable-next-line no-catch-all/no-catch-all -- deny: a container that cannot be read is not ended
  } catch (err) {
    log.warn('Could not tell whether a container is idle; it keeps its slot', { sessionId: session.id, err });
    return null;
  }
}

async function heldAwake(session: Session): Promise<boolean> {
  const heldUntil = await heldAwakeUntilMs(session.id, { unknownGateHolds: true });
  return heldUntil !== null && heldUntil > Date.now();
}

/** Ends the longest-idle chat containers, each only if it starts a queued wake; the exit admits the queue's head. */
async function handOverIdleSlots(ctx: SweepTickContext): Promise<void> {
  const idle: { session: Session; sinceMs: number }[] = [];
  for (const session of ctx.sessions) {
    if (!isContainerRunning(session.id) || !slotWouldStartQueuedWake(session.id)) continue;
    if (!providerReportsBackgroundWork(containerSpawnProvider(session.id))) continue;
    const sinceMs = await orKeep(session, () =>
      withExistingMailboxSession(session.agent_group_id, session.id, (mailbox) => slotIdleSinceMs(session, mailbox)),
    );
    if (typeof sinceMs === 'number') idle.push({ session, sinceMs });
  }
  idle.sort((a, b) => a.sinceMs - b.sinceMs);
  for (const { session, sinceMs } of idle) {
    const closed = await orKeep(
      session,
      async () =>
        !(await heldAwake(session)) &&
        (await closeInboxIfIdle(
          session,
          (mailbox) => slotWouldStartQueuedWake(session.id) && slotIdleSinceMs(session, mailbox) !== null,
        )),
    );
    if (!closed) continue;
    log.info('Ending an idle chat container early: a queued wake needs its slot', {
      sessionId: session.id,
      threadId: session.thread_id,
      idleMs: Date.now() - sinceMs,
    });
    killContainer(session.id, CHAT_IDLE_REAP_KILL);
  }
}

function registerIdleReapSweepDuties(): void {
  registerSweepDuty({
    name: id.FORK20,
    phase: 'tick:post-session',
    order: 5,
    run: handOverIdleSlots,
  });

  registerSweepDuty({
    name: id.S12,
    phase: 'session:health',
    order: 20,
    claims: (ctx) =>
      shouldReapIdleTaskContainer(
        ctx.session.thread_id,
        ctx.plan.dueCount,
        ctx.observed!.processingClaimCount,
        ctx.observed!.containerState?.provider_executing === 1,
        holdsLiveContinuation(ctx.plan.workContinuation),
      ),
    run: (ctx) => {
      const { session } = ctx as SweepSessionContext;
      log.info('Reaping idle scheduled-task container', { sessionId: session.id, threadId: session.thread_id });
      killContainer(session.id, 'scheduled-task-idle');
    },
  });

  registerSweepDuty({
    name: id.S13,
    phase: 'session:health',
    order: 30,
    claims: async (ctx) => {
      const now = Date.now();
      const quiet = shouldReapIdleChatContainer(
        ctx.session.thread_id,
        ctx.plan.dueCount,
        ctx.observed!.processingClaimCount,
        ctx.observed!.containerState?.provider_executing === 1,
        holdsLiveContinuation(ctx.plan.workContinuation),
        ctx.observed!.lastOutboundAtMs,
        ctx.observed!.lastInboundAtMs,
        now,
      );
      if (!quiet) return false;
      const heldUntil = await heldAwakeUntilMs(ctx.session.id);
      if (heldUntil !== null && heldUntil > now) return false;
      if (containerSpawnProvider(ctx.session.id) === null) return true;
      // Unfinished work is owed a wake after the exit, and only this process knows it: the inbox stays open, so that a
      // host that dies first leaves a container the next one adopts and reaps again.
      let owedWake = false;
      const startedAtMs = containerStartedAtMs(containerIdentityFor(ctx.session.id)?.containerName ?? null);
      const closed = await closeInboxIfIdle(ctx.session, (mailbox) => {
        owedWake = hasKillEvidence(readKillEvidence(mailbox, startedAtMs));
        return (
          !owedWake &&
          executionIdle(
            mailbox.countDueMessages(),
            mailbox.getProcessingClaimRows().length,
            mailbox.getContainerState()?.provider_executing === 1,
            holdsLiveContinuation(mailbox.readWorkContinuation()),
          )
        );
      });
      return closed || owedWake;
    },
    run: (ctx) => {
      const sessionCtx = ctx as SweepSessionContext;
      const { session } = sessionCtx;
      log.info('Reaping idle chat container', {
        sessionId: session.id,
        threadId: session.thread_id,
        idleFloorMs: CHAT_IDLE_REAP_MS,
      });
      const containerName = containerIdentityFor(session.id)?.containerName ?? null;
      killContainer(session.id, CHAT_IDLE_REAP_KILL, () =>
        startChatReapFollowUp(sessionCtx, containerName, Math.round(CHAT_IDLE_REAP_MS / 60_000)),
      );
    },
  });
}

registerSweepDutySource('sweep-idle-reap', registerIdleReapSweepDuties);
