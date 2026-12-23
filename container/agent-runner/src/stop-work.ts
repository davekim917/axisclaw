import type { MessageInRow } from './db/messages-in.js';
import { getMessageIn, markCompleted } from './db/messages-in.js';
import { isStopCommand, senderName } from './formatter.js';
import { getAgentMailbox } from './mailbox/index.js';
import type { MailboxOperations } from './mailbox/types.js';
import {
  cancelWorkContinuation,
  clearFailedProviderHealth,
  clearWorktreeInFlight,
  maxOutboundSeq,
  setStoppedThroughSeq,
  unfinishedWakeIdsBefore,
} from './modules/mailbox/index.js';
import { generateId } from './mcp-tools/tool-helpers.js';
import { isProviderFallbackReturnNotice } from './pending-batch.js';
import { markTaskListStale, taskListEnabled } from './task-list.js';

/**
 * A person stopped the work in this session: with /kill, or by writing in its room while a task ran there. The running
 * turn is already aborted; this removes everything that turn left that would start it again without a new message
 * from someone: a queued `continue_work`, every `wait` and recovery wake written before the stop and not yet run, the
 * in-flight worktree and task-list records the host reads as reasons to respawn after a reap, and a `failed` provider
 * status the host's self-heal would act on. It also records the outbound watermark the stop covers, so the host drops a
 * `wait` request from the stopped work that it has not yet turned into a wake.
 *
 * `ended` names the task fires the abort cut short, by the keys they were admitted under. Each of their task events
 * completes, with one non-error run summary of its own unless the fire's outcome was already written.
 */
export async function stopWork(
  stop: MessageInRow,
  ended?: { fires: string[]; written: Set<string> },
): Promise<{ note: string }> {
  setStoppedThroughSeq(maxOutboundSeq());
  clearFailedProviderHealth();
  cancelWorkContinuation();
  clearWorktreeInFlight();
  if (taskListEnabled()) markTaskListStale(getAgentMailbox().operations);
  markCompleted(unfinishedWakeIdsBefore(stop.seq ?? Number.MAX_SAFE_INTEGER));

  let by: string | null = null;
  try {
    by = senderName(JSON.parse(stop.content));
  } catch {
    by = null;
  }
  const note = by ? `Stopped by ${by}.` : 'Stopped.';
  const outcomes: Parameters<MailboxOperations['endTaskEvents']>[0] = [];
  const completed: string[] = [];
  for (const key of ended?.fires ?? []) {
    const events = key.split(',').filter((id) => getMessageIn(id)?.kind === 'task');
    if (!ended!.written.has(key)) {
      for (const id of events) {
        outcomes.push({
          id: generateId(),
          kind: 'task_log',
          inReplyTo: id,
          content: JSON.stringify({
            text: isStopCommand(stop)
              ? `${note} Not resumed.`
              : `Interrupted by ${by ?? 'a person'}'s message in its thread; not resumed.`,
            auto: true,
            taskMessageIds: [id],
          }),
        });
      }
    }
    completed.push(...events);
  }
  // One transaction: a crash leaves every ended event either completed with its outcome, or untouched.
  if (completed.length > 0) getAgentMailbox().operations.endTaskEvents(outcomes, completed);
  for (const key of ended?.fires ?? []) ended!.written.add(key);
  return { note };
}

/**
 * How a batch holding a stop splits. `now`: what a person wrote after the last stop (a choice card's answer included),
 * for the model. `ended`: everything up to the stop, and child results after it, which belong to the stopped work;
 * completed unread. Anything else after the stop (a later wake, recovery note, task fire or peer message) is for later
 * work and stays pending for the next poll. A recall row goes wherever the row it carries context for goes.
 */
export function splitAtStop(
  batch: MessageInRow[],
  stops: MessageInRow[],
): { now: MessageInRow[]; ended: MessageInRow[] } {
  const lastStop = Math.max(...stops.map((m) => m.seq ?? 0));
  const place = new Map<string, 'now' | 'ended' | 'later'>();
  for (const m of batch) {
    if (m.id.startsWith('recall-') || isProviderFallbackReturnNotice(m)) continue;
    if ((m.seq ?? 0) <= lastStop || isChildResult(m)) place.set(m.id, 'ended');
    else place.set(m.id, isPersonMessage(m) ? 'now' : 'later');
  }
  // An idle provider-return notice survives `/kill`: ride along if a person wrote after the stop, otherwise stay pending.
  const hasNow = [...place.values()].includes('now');
  for (const m of batch) {
    if (isProviderFallbackReturnNotice(m)) place.set(m.id, hasNow ? 'now' : 'later');
  }
  const placeOf = (m: MessageInRow): 'now' | 'ended' | 'later' =>
    place.get(m.id) ?? place.get(m.id.slice('recall-'.length)) ?? 'ended';
  return { now: batch.filter((m) => placeOf(m) === 'now'), ended: batch.filter((m) => placeOf(m) === 'ended') };
}

function isChildResult(m: MessageInRow): boolean {
  try {
    return (JSON.parse(m.content) as { _task_update?: unknown })._task_update !== undefined;
  } catch {
    return false;
  }
}

function isPersonMessage(m: MessageInRow): boolean {
  if ((m.kind !== 'chat' && m.kind !== 'chat-sdk') || m.trigger !== 1) return false;
  let content: { sender?: unknown; senderId?: unknown; origin?: unknown; event?: unknown };
  try {
    content = JSON.parse(m.content) as typeof content;
  } catch {
    return false;
  }
  // A card click is relayed by the host, but the answer in it is a person's.
  if (content.origin === 'host') return content.event === 'choice_response' || content.event === 'question_response';
  if (m.channel_type === 'agent') return false;
  return content.sender !== 'system' && content.senderId !== 'system';
}
