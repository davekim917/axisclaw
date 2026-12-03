/**
 * Owner pages for OAuth integrations, read from the rows every sweep tick by a duty of their own, so they still run
 * while the refresh duty is stuck. Only fixed text, the integration's name and values this host wrote reach a page: a
 * token endpoint's own words can echo the credential sent to it.
 */
import { TIMEZONE } from '../../config.js';
import type { McpOAuthIntegration } from '../../db/mcp-oauth-integrations.js';
import { log } from '../../log.js';
import { notifyOwner } from '../../notify-owner.js';
import { formatLocalStamp } from '../../timezone.js';
import { REFRESH_MARGIN_MS, UNKNOWN_EXPIRY_REFRESH_INTERVAL_MS } from './service.js';

/** Consecutive ticks a row may sit inside its refresh margin without renewing, or in `error`, before it pages. */
const STREAK_TICKS = 3;

interface IntegrationPage {
  /** The integration, the state, and the row's own timestamp for that state: a new episode is a new key. */
  key: string;
  title: string;
  body: string;
}

const DOC = 'docs/mcp-oauth-integrations.md';

/** Points to the docs rather than printing a command: a login's right flags differ by provider (see Provider notes). */
function integrationFix(row: McpOAuthIntegration): string {
  if (row.grant_type === 'client_credentials') {
    return `enter a new pair with \`ncl secrets intake --client-credentials ${row.name}\` (${DOC}, "Client-credentials integrations")`;
  }
  return `log ${row.name} in again as ${DOC} describes ("Logging in", with its provider's flags from "Provider notes")`;
}

const RETRY = 'retry now with `ncl integrations refresh`; if the grant is dead, ';
/** How long a tick may spend sending pages: well inside the sweep's stall bound, whatever Slack does. */
export const PAGE_SEND_BUDGET_MS = 20_000;
const stamp = (ms: number): string => formatLocalStamp(new Date(ms), TIMEZONE);

function expiryMs(row: McpOAuthIntegration): number {
  return row.expires_at === null ? NaN : Date.parse(row.expires_at);
}

/** Ticks in a row each integration has spent inside its refresh margin with the same `last_refresh_at`. */
const dueTicks = new Map<string, { lastRefreshAt: string | null; ticks: number }>();

function countDueTicks(rows: McpOAuthIntegration[], nowMs: number): void {
  const due = new Set<string>();
  for (const row of rows) {
    if (row.status !== 'active' && row.status !== 'error') continue;
    if (!(expiryMs(row) - nowMs <= REFRESH_MARGIN_MS)) continue;
    due.add(row.name);
    const seen = dueTicks.get(row.name);
    dueTicks.set(row.name, {
      lastRefreshAt: row.last_refresh_at,
      ticks: seen && seen.lastRefreshAt === row.last_refresh_at ? seen.ticks + 1 : 1,
    });
  }
  for (const name of dueTicks.keys()) if (!due.has(name)) dueTicks.delete(name);
}

/**
 * When each integration's current run of `error` ticks began, and how many ticks it has lasted. A change to its
 * timestamps starts a new run: a credential replacement that clears them and fails again is a new episode.
 */
const errorTicks = new Map<string, { stamps: string; since: number; ticks: number }>();

function countErrorTicks(rows: McpOAuthIntegration[], nowMs: number): void {
  const failing = new Set<string>();
  for (const row of rows) {
    if (row.status !== 'error') continue;
    failing.add(row.name);
    const stamps = `${row.last_refresh_at ?? 'null'}|${row.expires_at ?? 'null'}`;
    const seen = errorTicks.get(row.name);
    errorTicks.set(
      row.name,
      seen && seen.stamps === stamps
        ? { stamps, since: seen.since, ticks: seen.ticks + 1 }
        : { stamps, since: nowMs, ticks: 1 },
    );
  }
  for (const name of errorTicks.keys()) if (!failing.has(name)) errorTicks.delete(name);
}

function integrationPages(rows: McpOAuthIntegration[], nowMs: number): IntegrationPage[] {
  const pages: IntegrationPage[] = [];
  for (const row of rows) {
    const page = (state: string, since: string | null, title: string, body: string, fix: string): void => {
      pages.push({
        key: `${row.name}:${state}:${since ?? ''}`,
        title: `OAuth integration ${row.name}: ${title}`,
        body: `${body}\n\nFix: ${fix}`,
      });
    };
    if (row.status === 'needs_login') {
      page(
        'needs_login',
        row.updated_at,
        'needs a new login',
        'Its grant no longer refreshes. `ncl integrations list` shows why.',
        integrationFix(row),
      );
    }
    const expires = expiryMs(row);
    if (expires <= nowMs) {
      page(
        'expired',
        row.expires_at,
        'token expired',
        `Its token expired at ${stamp(expires)} and has not been renewed, so every call that needs it fails.`,
        row.status === 'active' || row.status === 'error' ? `${RETRY}${integrationFix(row)}` : integrationFix(row),
      );
    }
    const due = dueTicks.get(row.name);
    if (due && due.ticks >= STREAK_TICKS && !(expires <= nowMs)) {
      page(
        'overdue',
        row.last_refresh_at,
        'refresh overdue',
        `It has been due for a refresh for ${due.ticks} sweep ticks without renewing; its token expires at ` +
          `${stamp(expires)}. A refresh that keeps failing or never finishes leaves it to expire.`,
        `${RETRY}${integrationFix(row)}; if the refresh never finishes, check the host log for the sweep`,
      );
    }
    const lastMs = row.last_refresh_at === null ? NaN : Date.parse(row.last_refresh_at);
    const interval = refreshIntervalMs(row, lastMs);
    if ((row.status === 'active' || row.status === 'error') && nowMs - lastMs > 2 * interval) {
      page(
        'failing',
        row.last_refresh_at,
        'refresh keeps failing',
        `Its last successful refresh was at ${stamp(lastMs)}, more than twice the interval it should renew in, so ` +
          'refreshes keep failing. `ncl integrations list` shows why.',
        `${RETRY}${integrationFix(row)}`,
      );
    }
    const errored = errorTicks.get(row.name);
    if (row.status === 'error' && errored && errored.ticks >= STREAK_TICKS) {
      page(
        'error',
        `${errored.since}|${errored.stamps}`,
        'stuck in error',
        `It has been in error on every sweep tick since ${stamp(errored.since)}, ${errored.ticks} in a row, so its refresh ` +
          'keeps failing. `ncl integrations list` shows why.',
        `${RETRY}${integrationFix(row)}`,
      );
    }
  }
  return pages;
}

/** How often a healthy row renews: its token's lifetime less the margin, or the fallback interval with no expiry. */
function refreshIntervalMs(row: McpOAuthIntegration, lastMs: number): number {
  const lifetime = expiryMs(row) - lastMs;
  if (!Number.isFinite(lifetime)) return UNKNOWN_EXPIRY_REFRESH_INTERVAL_MS;
  return Math.max(lifetime - REFRESH_MARGIN_MS, REFRESH_MARGIN_MS);
}

const delivered = new Set<string>();
let sending = false;

export interface OwnerMessage {
  title: string;
  body: string;
}

async function ownerDm(message: OwnerMessage): Promise<boolean> {
  try {
    return (await notifyOwner({ title: message.title, body: message.body, dmOnly: true })).code === 0;
  } catch (err) {
    log.warn('MCP OAuth owner page failed to send', { err });
    return false;
  }
}

/** Discord cuts a message at 2000 characters, and a receipt must not cover a page the owner never saw. */
const MESSAGE_CHARS = 1800;

function combine(pages: IntegrationPage[]): OwnerMessage {
  if (pages.length === 1) return { title: pages[0].title, body: pages[0].body };
  return {
    title: `${pages.length} OAuth integration problems`,
    body: pages.map((page) => `*${page.title}*\n${page.body}`).join('\n\n'),
  };
}

/** The first pages that fit one message, never fewer than one; the rest wait for the next tick. */
function batch(pages: IntegrationPage[]): IntegrationPage[] {
  let n = 1;
  while (n < pages.length) {
    const next = combine(pages.slice(0, n + 1));
    if (next.title.length + next.body.length > MESSAGE_CHARS) break;
    n++;
  }
  return pages.slice(0, n);
}

/**
 * The open states not yet delivered go out together in one DM per tick, and are all recorded as delivered only when it
 * is. The duty waits at most `PAGE_SEND_BUDGET_MS` for that DM; one still running then is left to finish (every call
 * `notifyOwner` makes has its own timeout), and no new one starts until it has, so a slow success is recorded rather
 * than sent again. Kept in memory: a restart pages each open state again.
 */
export async function pageIntegrations(
  rows: McpOAuthIntegration[],
  nowMs: number,
  send: (message: OwnerMessage) => Promise<boolean> = ownerDm,
): Promise<void> {
  countDueTicks(rows, nowMs);
  countErrorTicks(rows, nowMs);
  const pages = integrationPages(rows, nowMs);
  const holding = new Set(pages.map((p) => p.key));
  for (const key of delivered) if (!holding.has(key)) delivered.delete(key);
  const unsent = batch(pages.filter((page) => !delivered.has(page.key)));
  if (unsent.length === 0 || sending) return;
  sending = true;
  const attempt = send(combine(unsent))
    .catch(() => false)
    .then((sent) => {
      if (sent) for (const page of unsent) delivered.add(page.key);
      else log.warn('MCP OAuth owner page not delivered — retrying next tick', { keys: unsent.map((p) => p.key) });
    })
    .finally(() => {
      sending = false;
    });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outOfTime = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, PAGE_SEND_BUDGET_MS);
  });
  await Promise.race([attempt, outOfTime]).finally(() => clearTimeout(timer));
}

export function _resetIntegrationPagesForTesting(): void {
  delivered.clear();
  dueTicks.clear();
  errorTicks.clear();
  sending = false;
}
