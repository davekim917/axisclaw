/** The longest an approval hook waits; the host never keeps a card open past its own window of the same length. */
export const MAX_GATE_WAIT_MS = 4 * 60 * 60 * 1000;
/** What a hook that names no wait holds out for, and what the host allows a request that names none. */
export const UNNAMED_GATE_WAIT_MS = 60 * 60 * 1000;
/** Seconds between a hook's wait running out and the runtime killing it, so the hook still answers a deny itself. */
export const GATE_HOOK_KILL_MARGIN_S = 60;
