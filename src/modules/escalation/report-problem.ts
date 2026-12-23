/**
 * A blocked run tells the operator directly. The message is tied to the job, never to one run of it: a tool call cannot
 * be matched to a single fire, and the operator needs only to know which job is stuck.
 */
import { getAgentGroup } from '../../db/agent-groups.js';
import { taskSeriesId } from '../../db/sessions.js';
import { registerDeliveryAction, type DeliveryActionResult } from '../../delivery.js';
import { unguarded } from '../../guard/index.js';
import { log } from '../../log.js';
import { notifyOperators } from '../../operator-alert.js';
import { isOwnerOnly } from '../../owner-only.js';
import { scrubSecrets } from '../../secret-scrubber.js';
import type { Session } from '../../types.js';

const MAX_PROBLEM_CHARS = 800;
/** A job blocked for weeks fires hourly; its operator hears of it daily. A host restart forgets this, which repeats one message. */
const REPEAT_AFTER_MS = 24 * 60 * 60 * 1000;
/** Dispatched jobs can share one chat session, which does not say which of them is asking. */
const SHARED_SESSION_LIMIT = 3;
const told = new Map<string, number[]>();

/**
 * On one line, so nothing the agent wrote can leave the quote and read as the host's own words. Scrubbed first: a
 * stored secret with a line break in it, such as a PEM key, no longer matches once the lines are joined.
 */
function quoted(text: string): string {
  return `> ${scrubSecrets(text).replace(/[\s\x85]+/g, ' ')}`;
}

export async function reportProblem(content: Record<string, unknown>, session: Session): Promise<DeliveryActionResult> {
  const problem = typeof content.problem === 'string' ? content.problem.trim() : '';
  if (!problem || problem.length > MAX_PROBLEM_CHARS) throw new Error('report_problem rejected: invalid payload');

  const seriesId = taskSeriesId(session.thread_id);
  const job = `${session.agent_group_id}:${seriesId ?? session.id}`;
  const now = Date.now();
  for (const [key, times] of told) {
    const recent = times.filter((at) => now - at < REPEAT_AFTER_MS);
    if (recent.length > 0) told.set(key, recent);
    else told.delete(key);
  }
  const before = told.get(job) ?? [];
  if (before.length >= (seriesId ? 1 : SHARED_SESSION_LIMIT)) {
    log.info('report_problem not repeated: the operator already heard from this job today', { job });
    return undefined;
  }

  const agent = (await getAgentGroup(session.agent_group_id))?.name ?? session.agent_group_id;
  const from = seriesId ? `scheduled job \`${seriesId}\` (${agent})` : `a background run of ${agent}`;
  const reached = await notifyOperators(
    `🚧 Blocked: ${from} says:\n${quoted(problem)}`,
    { source: 'report-problem', job },
    { ownersOnly: await isOwnerOnly(session.agent_group_id) },
  );
  // Thrown, so delivery retries it: a report that reached nobody must not count as told.
  if (!reached) throw new Error('report_problem: no operator could be reached');
  told.set(job, [...before, now]);
  return undefined;
}

registerDeliveryAction(
  'report_problem',
  reportProblem,
  unguarded('text-only DM to the operator; no state change, at most one per job per day'),
);
