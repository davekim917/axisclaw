import { log } from './log.js';

const FIX = 'Fix: restart the host to clear it (`sudo systemctl restart nanoclaw-v2`).';

/** Stall episodes the owner has been told about: a duty or session and the tick generation that started it. */
const delivered = new Set<string>();
const sending = new Set<string>();

/**
 * Pages each tick duty and session still running under an abandoned tick, from the sweep's own running maps. Called
 * at the abandonment and at the start of every tick: a page that did not send goes again on the next call. Kept in
 * memory: a restart ends every stall anyway. The sweep never awaits it.
 */
export function syncStalledDutyPages(
  tickDuties: ReadonlyMap<string, number>,
  sessions: ReadonlyMap<string, number>,
): Promise<void> {
  const pages = [
    ...[...tickDuties].map(([duty, generation]) => ({
      key: `duty:${duty}:${generation}`,
      title: `Host sweep stalled on ${duty}`,
      body:
        `The sweep duty "${duty}" has not finished, so its tick was abandoned. Every later tick skips it while the ` +
        `stuck call is still running, so its work has stopped.\n\n${FIX}`,
    })),
    ...[...sessions].map(([session, generation]) => ({
      key: `session:${session}:${generation}`,
      title: `Host sweep stalled on session ${session}`,
      body:
        `The sweep of session ${session} has not finished, so its tick was abandoned. Every later tick skips that ` +
        `session while the stuck call is still running, so its due work (wakes, retries, reaping) has stopped.\n\n${FIX}`,
    })),
  ];
  const holding = new Set(pages.map((page) => page.key));
  for (const key of delivered) if (!holding.has(key)) delivered.delete(key);
  const due = pages.filter((page) => !delivered.has(page.key) && !sending.has(page.key));
  if (due.length === 0) return Promise.resolve();
  for (const page of due) sending.add(page.key);
  // Dynamic: notify-owner imports the Slack adapter module as it loads.
  return import('./notify-owner.js')
    .then(async ({ notifyOwner }) => {
      for (const page of due) {
        const result = await notifyOwner({ title: page.title, body: page.body, dmOnly: true }).catch(
          (err: unknown) => ({ code: 1, message: String(err) }),
        );
        if (result.code === 0) delivered.add(page.key);
        else log.warn('Host sweep stall page not delivered — retrying next tick', { key: page.key, ...result });
      }
    })
    .catch((err: unknown) => log.warn('Host sweep stall pages failed', { err }))
    .finally(() => {
      for (const page of due) sending.delete(page.key);
    });
}
