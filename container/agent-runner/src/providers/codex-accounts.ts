/**
 * Which of the container's Codex accounts rest, and in which order they serve: one memory and one order for the
 * runner's own session and for every `codex exec` (codex-exec.sh asks over the account socket).
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { RUNTIME_CODEX_DIR } from '../codex-home-sentinel.js';
import { writeMessageOut } from '../db/messages-out.js';
import { restsUntil } from './account-rest.js';
import type { CodexAccountRefusal } from './codex-refusal.js';
import type { ProviderEvent } from './types.js';

const refusedUntil = new Map<string, number>();

/** What the host names by Codex home in one variable; anything it could not have written counts as nothing. */
export function parseByCodexHome(raw: string | undefined): Readonly<Record<string, string>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw ?? '{}');
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  return Object.fromEntries(
    Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  );
}

/** The homes after the container's own one, in serving order. */
export function codexFallbackHomes(): string[] {
  const homes = (process.env.CODEX_FALLBACK_HOMES ?? '').split(':');
  return homes.map((home) => home.trim()).filter(Boolean);
}

/** A peer's own home is the one its plugins are registered in. */
function codexHomeRing(): string[] {
  const own = fs.existsSync(RUNTIME_CODEX_DIR) ? RUNTIME_CODEX_DIR : path.join(process.env.HOME ?? '', '.codex');
  return [own, ...codexFallbackHomes()];
}

/** Homes that link to one login are one account. */
function accountOf(home: string): string {
  const login = path.join(home, 'auth.json');
  return fs.existsSync(login) ? fs.realpathSync(login) : home;
}

export function restCodexHome(home: string, resetAt?: string | null): void {
  refusedUntil.set(accountOf(home), restsUntil(resetAt, Date.now()));
}

export function codexHomeRests(home: string): boolean {
  const account = accountOf(home);
  // The marks the host had when it started this container.
  const marks = Object.entries(parseByCodexHome(process.env.CODEX_RESTING_HOMES))
    .filter(([marked]) => accountOf(marked) === account)
    .map(([, until]) => Date.parse(until));
  return [refusedUntil.get(account) ?? 0, ...marks].some((until) => until > Date.now());
}

/** The homes to move on to from `current`: round the ring from it, those whose account rests last. */
export function codexHomesAfter(current: string, ring: readonly string[] = codexHomeRing()): string[] {
  const at = ring.findIndex((home) => accountOf(home) === accountOf(current));
  const round = [...ring.slice(at + 1), ...ring.slice(0, Math.max(at, 0))];
  return [...round.filter((home) => !codexHomeRests(home)), ...round.filter(codexHomeRests)];
}

type CodexRefusalEvent = Extract<ProviderEvent, { type: 'codex_account_exhausted' | 'codex_login_refused' }>;

/** Tells the host: new containers start past a spent account, and the owner hears about a refused login. */
export async function reportCodexRefusal(event: CodexRefusalEvent): Promise<void> {
  const { type: action, loginId = null } = event;
  const report =
    event.type === 'codex_account_exhausted'
      ? { action, home: event.home, resetAt: event.resetAt ?? null, loginId }
      : { action, loginId };
  await writeMessageOut({ id: `msg-${randomUUID()}`, kind: 'system', content: JSON.stringify(report) });
}

/** What a `codex exec` found out about the account it ran on. */
export async function codexExecRefused(
  home: string,
  classification: CodexAccountRefusal,
  resetAt: string | null,
): Promise<void> {
  restCodexHome(home, resetAt);
  // The host's id for each home's login, quoted back so that it marks only that login.
  const ids = parseByCodexHome(process.env.NANOCLAW_CODEX_LOGIN_IDS);
  const known = Object.keys(ids).find((candidate) => accountOf(candidate) === accountOf(home));
  const loginId = known === undefined ? null : ids[known];
  if (classification === 'quota') {
    await reportCodexRefusal({ type: 'codex_account_exhausted', home, resetAt, loginId });
  } else if (loginId) {
    await reportCodexRefusal({ type: 'codex_login_refused', loginId });
  }
}
