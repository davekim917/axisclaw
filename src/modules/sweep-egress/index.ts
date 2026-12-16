import fs from 'node:fs';
import path from 'node:path';

import { DATA_DIR } from '../../config.js';
import { probeWorkgroupEgress, workgroupEgress } from '../../workgroup-egress.js';
import { ensureEgressNetwork } from '../../egress-lockdown.js';
import { log } from '../../log.js';
import { registerSweepDuty, registerSweepDutySource, SWEEP_DUTY_INVENTORY } from '../../host-sweep.js';

let running = false;

async function checkRouter(): Promise<void> {
  let verdict: 'healthy' | 'wrong IP' | 'unreachable';
  try {
    const policy = workgroupEgress();
    if (!policy) return;
    verdict = await probeWorkgroupEgress(policy);
  } catch (err) {
    log.error('Cannot verify workgroup egress', { err });
    verdict = 'unreachable';
  }
  const state = path.join(DATA_DIR, 'workgroup-egress.alert');
  const last = fs.existsSync(state) ? fs.readFileSync(state, 'utf8') : 'healthy';
  if (last === verdict) return;
  const { notifyOwner } = await import('../../notify-owner.js');
  const result = await notifyOwner({
    title: verdict === 'healthy' ? 'Workgroup VPN recovered' : 'Workgroup VPN failure',
    body:
      verdict === 'healthy'
        ? 'The router again reports the expected exit IP. Recheck service logs before resuming work.'
        : 'Pause work on the protected network. Router source check: ' +
          verdict +
          '. See Workgroup VPN in host operations.',
    dmOnly: true,
  });
  if (result.code !== 0) {
    log.error('Workgroup VPN alert undelivered, retrying next sweep', { ...result });
    return;
  }
  fs.writeFileSync(state, verdict);
}

function registerEgressSweepDuties(): void {
  registerSweepDuty({
    name: SWEEP_DUTY_INVENTORY.T2,
    phase: 'tick:pre-session',
    order: 10,
    run: () => {
      // Re-heal the egress network so running agents keep their gateway hop
      // if it was detached out-of-band. A heal failure is not a leak (agents
      // stay on the internal net), so log and continue.
      try {
        ensureEgressNetwork();
      } catch (err) {
        log.error('Egress lockdown re-heal failed', { err });
      }
      if (running) return;
      running = true;
      void checkRouter()
        .catch((err) => log.error('Workgroup VPN alert failed', { err }))
        .finally(() => {
          running = false;
        });
    },
  });
}

registerSweepDutySource('sweep-egress', registerEgressSweepDuties);
