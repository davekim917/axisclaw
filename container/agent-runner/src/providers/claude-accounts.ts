/**
 * Which Claude account serves next and which ones rest: one memory for the runner's own session and for every
 * `claude -p` in the container. Session state holds it, so it outlives the container, and only the runner writes it.
 */
import { SQLiteError } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';

import { writeMessageOut } from '../db/messages-out.js';
import { getCredentialRefusals, setCredentialRefusals } from '../modules/mailbox/session-state.js';
import { tokenFingerprint, type CredentialSlot } from './claude-credential-ring.js';
import { ACCOUNT_REFUSED, type AccountRefusal } from './claude-review-classification.js';
import type { SpentCredential } from './types.js';

/** The host's spent-account marks use the same retry and cap, so a respawn and the host agree on when a slot is back. */
const REFUSAL_RETRY_MS = 60 * 60_000;
const REFUSAL_MAX_MS = 7 * 24 * 60 * 60_000;

function log(msg: string): void {
  console.error(`[claude-accounts] ${msg}`);
}

/** Fingerprint to the time the account is usable again. A busy database costs a call to a refused account, no more. */
function readResting(now: number): Record<string, string> {
  let stored: Record<string, string> = {};
  try {
    stored = getCredentialRefusals('claude');
  } catch (err) {
    if (!(err instanceof SQLiteError)) throw err;
    log(`Could not read credential refusals: ${err.message}`);
  }
  const live = Object.fromEntries(Object.entries(stored).filter(([, until]) => Date.parse(until) > now));
  if (Object.keys(live).length < Object.keys(stored).length) writeResting(live);
  return live;
}

function writeResting(resting: Record<string, string>): void {
  try {
    setCredentialRefusals('claude', resting);
  } catch (err) {
    if (!(err instanceof SQLiteError)) throw err;
    log(`Failed to save credential refusals: ${err.message}`);
  }
}

/** Ring order is the operator's priority; accounts believed refused come after it, those the host marked spent last. */
export function inServingOrder(ring: readonly CredentialSlot[]): CredentialSlot[] {
  const resting = readResting(Date.now());
  const spent = new Set((process.env.CLAUDE_SPENT_SLOTS ?? '').split(','));
  const rank = (slot: CredentialSlot) => (spent.has(slot.name) ? 2 : tokenFingerprint(slot) in resting ? 1 : 0);
  return [...ring].sort((a, b) => rank(a) - rank(b));
}

export function restAccount(slot: CredentialSlot, refusal: AccountRefusal): void {
  const now = Date.now();
  const reset = Date.parse(refusal.resetAt ?? '');
  const until = reset > now ? Math.min(reset, now + REFUSAL_MAX_MS) : now + REFUSAL_RETRY_MS;
  writeResting({ ...readResting(now), [tokenFingerprint(slot)]: new Date(until).toISOString() });
}

export function accountServed(slot: CredentialSlot): void {
  const { [tokenFingerprint(slot)]: rested, ...others } = readResting(Date.now());
  if (rested) writeResting(others);
}

/** What the host must know about `slot`, when `refusal` is about the whole account and not a passing error. */
export function spentAccount(slot: CredentialSlot, refusal: AccountRefusal): SpentCredential | null {
  const account = { slot: slot.name, fingerprint: tokenFingerprint(slot) };
  if (refusal.classification === ACCOUNT_REFUSED) return { ...account, resetAt: null, refusal: refusal.refusal };
  if (refusal.classification !== 'rate_limit' && refusal.classification !== 'quota') return null;
  // A model-scoped window (a pinned tier spent) leaves the account serving other models.
  if (refusal.window !== 'five_hour' && refusal.window !== 'seven_day') return null;
  return { ...account, resetAt: typeof refusal.resetAt === 'string' ? refusal.resetAt : null };
}

/** Tells the host, so that new containers do not start on the account. */
export async function reportSpentAccount(spent: SpentCredential): Promise<void> {
  const { slot, fingerprint, resetAt, refusal } = spent;
  await writeMessageOut({
    id: `msg-${randomUUID()}`,
    kind: 'system',
    content: JSON.stringify({ action: 'claude_account_exhausted', slot, fingerprint, resetAt, refusal }),
  });
}

/**
 * The account for a headless run's next attempt, or null when each was tried. `tried` holds fingerprints, the last
 * one being the account that `refusal` is about.
 */
export async function nextAccount(
  ring: readonly CredentialSlot[],
  tried: readonly string[],
  refusal?: AccountRefusal,
): Promise<CredentialSlot | null> {
  const refused = ring.find((slot) => tokenFingerprint(slot) === tried.at(-1));
  // Only subscription accounts rest: API keys are a pool without resets, which the host does not track.
  if (refusal && refused?.envName === 'CLAUDE_CODE_OAUTH_TOKEN') {
    restAccount(refused, refusal);
    const spent = spentAccount(refused, refusal);
    if (spent) await reportSpentAccount(spent);
  }
  return inServingOrder(ring).find((slot) => !tried.includes(tokenFingerprint(slot))) ?? null;
}
