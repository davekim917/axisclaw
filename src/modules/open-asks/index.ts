/** A control session's own sweep can die unnoticed (a session cron expires after 7 days), so the host owns this. */
import { threadPermalink } from '../../thread-links.js';
import { getAgentGroup } from '../../db/agent-groups.js';
import { registerSweepDuty, registerSweepDutySource, SWEEP_DUTY_INVENTORY } from '../../host-sweep.js';
import { log } from '../../log.js';
import { notifyOperators, OPERATOR_ALERT_ONE_POST_CHARS, operatorAlertLength } from '../../operator-alert.js';
import { planAlerts, type Ask } from './asks.js';
import { backstopSinceMs, getMarks, listAsks, stampAlerts } from './store.js';

const SCAN_INTERVAL_MS = 5 * 60_000;
const MAX_LISTED = 10;

export interface BackstopDeps {
  now: () => number;
  listAsks: (nowMs: number) => Promise<Ask[]>;
  getMarks: typeof getMarks;
  sinceMs: () => Promise<number | null>;
  describe: (ask: Ask) => Promise<string>;
  notify: (text: string) => Promise<boolean>;
  stamp: typeof stampAlerts;
}

function ageText(ms: number): string {
  const hours = Math.floor(ms / 3_600_000);
  return hours >= 24
    ? `${Math.floor(hours / 24)}d ${hours % 24}h`
    : `${hours}h ${Math.floor((ms % 3_600_000) / 60_000)}m`;
}

async function describeAsk(ask: Ask, nowMs: number): Promise<string> {
  const group = (await getAgentGroup(ask.agentGroupId))?.name ?? ask.agentGroupId;
  const link = ask.threadId ? await threadPermalink(ask.threadId).catch(() => null) : null;
  const age = ageText(nowMs - Date.parse(ask.askedAt));
  return `• ${group}, ${age}: ${ask.text}${link ? ` — ${link}` : ''} (id \`${ask.id}\`)`;
}

function message(n: number, lines: string[]): string {
  const rest = n - lines.length;
  return [
    `${n} ask${n === 1 ? ' has' : 's have'} waited over 2h for you, with no Anderton on ${n === 1 ? 'it' : 'them'}:`,
    ...lines,
    ...(rest > 0 ? [`…and ${rest} more, sent on a later scan: \`ncl asks list\``] : []),
    'Reply in the thread, or close one settled elsewhere with `ncl asks resolve --id <id> --reason "…"`.',
  ].join('\n');
}

/**
 * Lists only what fits one post, so the asks it stamps are the ones delivered; the rest stay unstamped for a later scan.
 * The first ask is listed even alone over the limit, or it would never be sent.
 */
export async function runBackstop(deps: BackstopDeps): Promise<{ alerted: number }> {
  const sinceMs = await deps.sinceMs();
  if (sinceMs === null) return { alerted: 0 };
  const nowMs = deps.now();
  const asks = await deps.listAsks(nowMs);
  const due = planAlerts(asks, await deps.getMarks(asks.map((a) => a.id)), nowMs, sinceMs);
  if (due.length === 0) return { alerted: 0 };

  const lines: string[] = [];
  for (const ask of due.slice(0, MAX_LISTED)) {
    const line = await deps.describe(ask);
    if (
      lines.length > 0 &&
      operatorAlertLength(message(due.length, [...lines, line])) > OPERATOR_ALERT_ONE_POST_CHARS
    ) {
      break;
    }
    lines.push(line);
  }
  if (!(await deps.notify(message(due.length, lines)))) return { alerted: 0 };
  const listed = due.slice(0, lines.length);
  await deps.stamp(
    listed.map((a) => a.id),
    new Date(nowMs).toISOString(),
  );
  return { alerted: listed.length };
}

let scanning = false;
let lastScanAt = 0;

function registerOpenAsksSweepDuties(): void {
  registerSweepDuty({
    name: SWEEP_DUTY_INVENTORY.FORK9,
    phase: 'tick:housekeeping',
    order: 137,
    run: () => {
      if (scanning || Date.now() - lastScanAt < SCAN_INTERVAL_MS) return;
      scanning = true;
      lastScanAt = Date.now();
      // Detached: listing asks reads the archive once or twice per ask and must never hold the tick.
      void runBackstop({
        now: Date.now,
        listAsks: (nowMs) => listAsks({ nowMs }),
        getMarks,
        sinceMs: backstopSinceMs,
        describe: (ask) => describeAsk(ask, Date.now()),
        notify: (text) => notifyOperators(text, { source: 'open-asks' }, { requireCompleteDelivery: true }),
        stamp: stampAlerts,
      })
        .then((r) => {
          if (r.alerted) log.info('open-asks: owner alerted', r);
        })
        .catch((err) => log.warn('open-asks backstop failed', { err }))
        .finally(() => {
          scanning = false;
        });
    },
  });
}

registerSweepDutySource('open-asks', registerOpenAsksSweepDuties);
