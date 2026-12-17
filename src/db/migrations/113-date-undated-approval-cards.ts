import type { Migration } from './index.js';

const HOUR_MS = 60 * 60 * 1000;
const MAX_GATE_WINDOW_MS = HOUR_MS;
const GATE_ACTIONS = ['bash-gate', 'destructive-gate', 'prod-gate', 'send-gate'];

/**
 * Pending post and gate cards from before cards carried a deadline get the one their sweep already held them to, so a
 * claim's own deadline check (a click, a reject with reason) sees it. A post card had an hour from its posting; a gate
 * card had the window its hook filed, else an hour, from when the hook asked.
 */
export const migration113: Migration = {
  version: 113,
  name: 'date-undated-approval-cards',
  up(db) {
    const rows = db
      .prepare(
        `SELECT approval_id, action, request_id, created_at, payload FROM pending_approvals
         WHERE status = 'pending' AND expires_at IS NULL AND action IN ('post-as-owner', ${GATE_ACTIONS.map(() => '?').join(', ')})`,
      )
      .all(...GATE_ACTIONS) as Array<{
      approval_id: string;
      action: string;
      request_id: string;
      created_at: string;
      payload: string;
    }>;
    const date = db.prepare('UPDATE pending_approvals SET expires_at = ? WHERE approval_id = ? AND expires_at IS NULL');
    for (const row of rows) {
      const postedAt = Date.parse(row.created_at);
      if (!Number.isFinite(postedAt)) continue;
      let deadline = postedAt + HOUR_MS;
      if (row.action !== 'post-as-owner') {
        const askedAt = Number(/^gate-(\d+)-/.exec(row.request_id)?.[1] ?? Number.NaN);
        let windowMs: unknown;
        try {
          windowMs = (JSON.parse(row.payload) as { windowMs?: unknown }).windowMs;
          // eslint-disable-next-line no-catch-all/no-catch-all -- refuse an unreadable window: the card keeps the hour its sweep held it to
        } catch {
          // An unreadable payload names no window: the hour.
        }
        const window =
          typeof windowMs === 'number' && Number.isFinite(windowMs) && windowMs >= 1
            ? Math.min(Math.floor(windowMs), MAX_GATE_WINDOW_MS)
            : HOUR_MS;
        deadline = Math.min(Number.isFinite(askedAt) ? askedAt : postedAt, postedAt) + window;
      }
      date.run(new Date(deadline).toISOString(), row.approval_id);
    }
  },
};
