/** Local agent sessions on a workgroup's read-only Slack channel: the bind card's handler and the poster's tick. */
import { registerSweepDuty, registerSweepDutySource, SWEEP_DUTY_INVENTORY } from '../../host-sweep.js';
import '../../local-agent-bindings.js';
import { log } from '../../log.js';
import { runLocalAgentPoster } from '../../local-agent-poster.js';

function registerLocalAgentsDuties(): void {
  registerSweepDuty({
    name: SWEEP_DUTY_INVENTORY.FORK16,
    phase: 'tick:housekeeping',
    order: 145,
    // Not awaited: a pass makes Slack calls, which must never hold the tick. It also owns the timed edits (a wait
    // shown after two minutes, a root edited at most once a minute) and retries what an earlier pass could not post.
    run: () => {
      void runLocalAgentPoster().catch((err) => log.error('local-agents: poster tick failed', { err }));
    },
  });
}

registerSweepDutySource('local-agents', registerLocalAgentsDuties);
