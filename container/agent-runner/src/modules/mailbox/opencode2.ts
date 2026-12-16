import { getOutboundDb } from '../../mailbox/sqlite/connection.js';
import type { OpenCode2Options } from '../../providers/opencode2.js';
import { openCode2ChargeSource } from '../../providers/opencode2-charge-source.js';
import { openCode2Database } from '../../providers/opencode2-host.js';
import type { OpenLease } from '../../providers/opencode2-pool.js';
import { openCode2Reservations } from './opencode2-reservations.js';

export function openCode2RunnerBindings(
  lease: OpenLease,
  lifetime: AbortSignal,
): NonNullable<OpenCode2Options['openCode2']> {
  const outbound = getOutboundDb();
  return {
    lease,
    lifetime,
    reservePrompt: openCode2Reservations(outbound),
    charges: () => openCode2ChargeSource(openCode2Database, outbound),
  };
}
