/** The host's spent-account marks use the same retry and cap, so a respawn and the host agree on when one is back. */
const REFUSAL_RETRY_MS = 60 * 60_000;
const REFUSAL_MAX_MS = 7 * 24 * 60 * 60_000;

/** When an account that refused a call at `now` is worth another one. */
export function restsUntil(resetAt: string | null | undefined, now: number): number {
  const reset = Date.parse(resetAt ?? '');
  return reset > now ? Math.min(reset, now + REFUSAL_MAX_MS) : now + REFUSAL_RETRY_MS;
}
