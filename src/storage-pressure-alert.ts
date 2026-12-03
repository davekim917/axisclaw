import { TIMEZONE } from './config.js';
import { log } from './log.js';
import { notifyOperators } from './operator-alert.js';
import type { SessionReclaimReport, StorageReport } from './storage-manager.js';
import { formatLocalTime } from './timezone.js';

const ALERT_REPEAT_MS = 6 * 60 * 60 * 1000;
const RECLAIM_STALL_ALERT_MS = 24 * 60 * 60 * 1000;

let pressureEpisodeActive = false;
let lastAlertMs = 0;
let reclaimStallEpisodeActive = false;
let reclaimStallEpisodeLastArchivedMs = -Infinity;
let reclaimBacklogFirstSeenMs: number | null = null;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes / 1024;
  let unit = units[0]!;
  for (let index = 1; index < units.length && value >= 1024; index += 1) {
    value /= 1024;
    unit = units[index]!;
  }
  return `${value.toFixed(value >= 10 ? 1 : 2)} ${unit}`;
}

function alertText(report: StorageReport): string {
  const usage = report.filesystem.after ?? report.filesystem.before;
  const protectedImages = report.images.dispositions.filter((image) => image.disposition === 'protected');
  const blockers = protectedImages.length
    ? protectedImages
        .map((image) => {
          const name = image.repoTags.join(', ') || image.id;
          const owner = image.owner ? ` owner=${image.owner}` : '';
          const expiry = image.leaseExpiresAt ? ` expires=${image.leaseExpiresAt}` : '';
          return `${name} (${image.protectionReason}, ${formatBytes(image.sizeBytes)}${owner}${expiry})`;
        })
        .join('; ')
    : 'none reported';

  return [
    'Storage pressure remains critical after safe cleanup; new container admission is blocked.',
    `Usage: ${usage?.usagePct ?? 'unknown'}% (target ${report.policy.cleanupTargetPct}%, refusal ${report.policy.admissionRefusePct}%).`,
    `Free: ${usage ? formatBytes(usage.availableBytes) : 'unknown'}. Reclaimed: ${formatBytes(report.filesystem.actualReclaimedBytes)}.`,
    `Protected blockers: ${blockers}.`,
    `Next emergency retry: ${report.pressure.nextEmergencyRetryAt ?? 'next maintenance sweep'}.`,
  ].join('\n');
}

function isoMs(value: string | null): number | null {
  if (value === null) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Since when the reclaimer has had a backlog and archived nothing. Both anchors are
 * durable (the journal's newest line, the oldest candidate's eligibility instant), so a host restart does not reset
 * the clock; only an overflow-only backlog, whose eligibility instant is unknown, falls back to the first sighting.
 */
function reclaimStalledSinceMs(reclaim: SessionReclaimReport, now: number): number {
  reclaimBacklogFirstSeenMs ??= now;
  const backlogSinceMs = Math.min(reclaimBacklogFirstSeenMs, isoMs(reclaim.oldestEligibleSince) ?? Infinity);
  return Math.max(backlogSinceMs, isoMs(reclaim.lastArchivedAt) ?? -Infinity);
}

function reclaimStallText(reclaim: SessionReclaimReport, stalledMs: number): string {
  const skips = Object.entries(reclaim.skipped)
    .filter(([, count]) => count > 0)
    .map(([reason, count]) => `${reason} ${count}`)
    .join(', ');
  return [
    `Session reclaim has archived nothing for ${Math.floor(stalledMs / 3_600_000)}h while ${reclaim.eligible} sessions are eligible, so idle session storage keeps growing.`,
    `Last archive: ${reclaim.lastArchivedAt ? formatLocalTime(reclaim.lastArchivedAt, TIMEZONE) : 'never'}.`,
    `Last pass: selected ${reclaim.selected}, failed ${reclaim.failed}, skipped ${skips || 'none'}.`,
  ].join('\n');
}

async function handleSessionReclaimStall(report: StorageReport, now: number): Promise<void> {
  const reclaim = report.sessionReclaim;
  // A pass that scanned nothing is evidence of neither progress nor a stall.
  if (!reclaim) return;
  // An archive by a pass this handler never saw (a forced cleanup) still shows up as a newer journal line.
  const lastArchivedMs = isoMs(reclaim.lastArchivedAt) ?? -Infinity;
  const archivedSinceAlert = reclaimStallEpisodeActive && lastArchivedMs > reclaimStallEpisodeLastArchivedMs;
  if (reclaim.eligible === 0 || reclaim.archived > 0 || archivedSinceAlert) {
    reclaimStallEpisodeActive = false;
    if (reclaim.eligible === 0) reclaimBacklogFirstSeenMs = null;
    return;
  }
  const stalledSinceMs = reclaimStalledSinceMs(reclaim, now);
  if (reclaimStallEpisodeActive || now - stalledSinceMs < RECLAIM_STALL_ALERT_MS) return;
  reclaimStallEpisodeActive = true;
  reclaimStallEpisodeLastArchivedMs = lastArchivedMs;
  log.warn('storage-manager: session reclaim stalled', { sessionReclaim: reclaim, stalledSinceMs });
  if (!(await notifyOperators(reclaimStallText(reclaim, now - stalledSinceMs), { source: 'storage-manager' }))) {
    reclaimStallEpisodeActive = false;
  }
}

export async function handleStoragePressureAlert(report: StorageReport, now = Date.now()): Promise<void> {
  await handleSessionReclaimStall(report, now);
  const usagePct = (report.filesystem.after ?? report.filesystem.before)?.usagePct;
  if (usagePct === undefined || usagePct < report.policy.admissionRefusePct) {
    pressureEpisodeActive = false;
    lastAlertMs = 0;
    return;
  }

  log.warn('storage-manager: critical pressure unresolved after safe cleanup', { report });
  const repeatDue = !pressureEpisodeActive || lastAlertMs === 0 || now - lastAlertMs >= ALERT_REPEAT_MS;
  pressureEpisodeActive = true;
  if (!repeatDue) return;

  // Recipient resolution, owner-first ordering and the one-bot rule live in
  // `operator-alert.ts` — the same seam the scheduled-task failure escalation
  // uses, so a change to how the host reaches a human happens in one place.
  if (await notifyOperators(alertText(report), { source: 'storage-manager' })) lastAlertMs = now;
}

export function _resetStoragePressureAlertForTesting(): void {
  pressureEpisodeActive = false;
  lastAlertMs = 0;
  reclaimStallEpisodeActive = false;
  reclaimStallEpisodeLastArchivedMs = -Infinity;
  reclaimBacklogFirstSeenMs = null;
}
