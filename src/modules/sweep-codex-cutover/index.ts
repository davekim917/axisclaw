/**
 * Sweep duty: every 10 minutes, whether any running container still holds a host Codex login, or a copy of one, from
 * before the container logins (clear, stragglers, or unknown), logged each time. `codexCutoverAlert` decides when the
 * owner gets a DM. Nothing here stops a container: each moves over at its own next spawn.
 */
import fs from 'fs';
import path from 'path';

import {
  codexCutoverAlert,
  gatherCodexCutoverVerdict,
  liveAlertKeys,
  nextHostCodexRefreshMs,
  UNKNOWN_CHECKS_BEFORE_ALERT,
} from '../../codex-login-cutover.js';
import { DATA_DIR } from '../../config.js';
import { inspectContainerMounts, listInstallContainersWithScope } from '../../container-runtime.js';
import { registerSweepDuty, registerSweepDutySource, SWEEP_DUTY_INVENTORY } from '../../host-sweep.js';
import { log } from '../../log.js';
import { heartbeatPath } from '../../session-manager.js';

const CHECK_INTERVAL_MS = 10 * 60_000;
/** A listing slower than this is an `unknown` verdict, not a check that never ends. */
const LISTING_TIMEOUT_MS = 60_000;
const ALERT_STATE = path.join(DATA_DIR, 'codex-login-cutover-alert.json');

// The first check waits one interval: boot already has the runtime busy with adoption.
let nextRunAt = Date.now() + CHECK_INTERVAL_MS;
let running = false;

function heartbeatAgeMs(groupId: string | null, sessionId: string | null, nowMs: number): number | null {
  if (!groupId || !sessionId) return null;
  const stat = fs.statSync(heartbeatPath(groupId, sessionId), { throwIfNoEntry: false });
  return stat ? nowMs - stat.mtimeMs : null;
}

/**
 * The alerts delivered, and the unknown verdicts in a row: held in memory for the life of the process, read from disk
 * once and written through after each change, so a host restart neither repeats nor resets them, and a write that
 * fails loses nothing before one.
 */
interface AlertState {
  keys: string[];
  unknownInARow: number;
}

function readState(): AlertState {
  try {
    const state = JSON.parse(fs.readFileSync(ALERT_STATE, 'utf8')) as { keys?: unknown; unknownInARow?: unknown };
    return {
      keys: Array.isArray(state.keys) ? state.keys.filter((k): k is string => typeof k === 'string') : [],
      unknownInARow: typeof state.unknownInARow === 'number' ? state.unknownInARow : 0,
    };
    // eslint-disable-next-line no-catch-all/no-catch-all -- no record yet means no alert sent yet
  } catch {
    return { keys: [], unknownInARow: 0 };
  }
}

let state: AlertState | undefined;
/** False while the file is behind `state`: a failed write is tried again on the next check, changed or not. */
let saved = true;

/** Never throws: a state that cannot be recorded must not stop the alert it follows. */
function writeState(state: AlertState): void {
  try {
    fs.writeFileSync(ALERT_STATE, JSON.stringify(state));
    saved = true;
    // eslint-disable-next-line no-catch-all/no-catch-all -- any write failure is reported and the check goes on
  } catch (err) {
    saved = false;
    log.warn('Codex login cutover: could not record its state', {
      path: ALERT_STATE,
      code: (err as NodeJS.ErrnoException).code ?? String(err),
    });
  }
}

async function checkCutover(): Promise<void> {
  const nowMs = Date.now();
  const windowMs = nextHostCodexRefreshMs();
  const verdict = await gatherCodexCutoverVerdict({
    list: () => listInstallContainersWithScope(LISTING_TIMEOUT_MS),
    inspect: inspectContainerMounts,
    heartbeatAgeMs: (groupId, sessionId) => heartbeatAgeMs(groupId, sessionId, nowMs),
  });
  const prior = (state ??= readState());
  const unknownInARow = verdict.kind === 'unknown' ? prior.unknownInARow + 1 : 0;
  if (unknownInARow > 0 && unknownInARow < UNKNOWN_CHECKS_BEFORE_ALERT) nextRunAt = 0;
  if (verdict.kind !== 'clear')
    log.warn('Codex login cutover: not every container is off the host Codex logins', { verdict, unknownInARow });
  const keys = liveAlertKeys(prior.keys, nowMs, windowMs);
  const alert = codexCutoverAlert(verdict, nowMs, windowMs, new Set(keys), unknownInARow);
  if (alert) {
    // Dynamic: notify-owner imports the Slack adapter module, which registers the adapter as it loads.
    const { notifyOwner } = await import('../../notify-owner.js');
    const result = await notifyOwner({ title: alert.title, body: alert.body, dmOnly: true });
    if (result.code === 0) keys.push(...alert.keys.filter((k) => !keys.includes(k)));
    else log.warn('Codex login cutover: could not DM the owner', { ...result });
  }
  state = { keys, unknownInARow };
  if (!saved || JSON.stringify(state) !== JSON.stringify(prior)) writeState(state);
}

function registerCodexCutoverDuty(): void {
  registerSweepDuty({
    name: SWEEP_DUTY_INVENTORY.FORK13,
    phase: 'tick:housekeeping',
    order: 142,
    run: () => {
      if (running || Date.now() < nextRunAt) return;
      running = true;
      nextRunAt = Date.now() + CHECK_INTERVAL_MS;
      // Detached: a runtime listing must never hold the tick.
      void checkCutover()
        .catch((err) => log.warn('Codex login cutover check failed', { err }))
        .finally(() => {
          running = false;
        });
    },
  });
}

registerSweepDutySource('codex-login-cutover', registerCodexCutoverDuty);
