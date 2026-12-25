/** How long an owner has to answer a card before the request it holds is dropped. */
export const OWNER_APPROVAL_WINDOW_MS = 60 * 60 * 1000;
/** How long an email card stays open, whether or not the agent still waits on it. */
export const EMAIL_CARD_WINDOW_MS = 72 * 60 * 60 * 1000;
/** How long a yes given after the agent stopped waiting lets it send that email. */
export const EMAIL_YES_WINDOW_MS = 24 * 60 * 60 * 1000;

/** A window as a card states it: whole hours past the first as hours, anything else in minutes. */
export function formatApprovalWindow(ms: number, minuteWord: 'min' | 'minutes' = 'min'): string {
  const minutes = Math.round(ms / 60_000);
  return minutes > 60 && minutes % 60 === 0 ? `${minutes / 60} hours` : `${minutes} ${minuteWord}`;
}
