import { OpenCode } from '@opencode/client';

import layout from './opencode2-layout.json' with { type: 'json' };
import { openCode2Lease } from './opencode2-lease.js';
import type { OpenLease } from './opencode2-pool.js';

export function openCode2Opener(): OpenLease {
  return (launch, cwd, signal) =>
    openCode2Lease({ executable: layout.executable, cwd, env: launch.env, plugins: launch.plugins, signal }, OpenCode.make);
}
