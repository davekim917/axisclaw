/**
 * Sweep duty: every 30 minutes, rebuild the Codex plugin snapshot of each ~/plugins repo that changed and prune the
 * superseded ones. The first tick after boot runs it, so a deploy or an edit made while the host was down is picked
 * up before the plugin updater's first pull. In memory on purpose: a restart only moves the next pass up.
 */
import { requestCodexPluginSnapshotRefresh } from '../../codex-plugin-snapshots.js';
import { registerSweepDuty, registerSweepDutySource, SWEEP_DUTY_INVENTORY } from '../../host-sweep.js';

const REFRESH_INTERVAL_MS = 30 * 60_000;

let nextRunAt = 0;

function registerCodexPluginSnapshotDuty(): void {
  registerSweepDuty({
    name: SWEEP_DUTY_INVENTORY.FORK17,
    phase: 'tick:housekeeping',
    order: 144,
    run: () => {
      if (Date.now() < nextRunAt) return;
      nextRunAt = Date.now() + REFRESH_INTERVAL_MS;
      // Detached: the repo walk and the builder container must never hold the tick.
      void requestCodexPluginSnapshotRefresh({ reason: 'sweep' });
    },
  });
}

registerSweepDutySource('codex-plugin-snapshots', registerCodexPluginSnapshotDuty);
