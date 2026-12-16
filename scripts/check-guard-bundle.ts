/**
 * Deploy gate for the guard bundle every container spawned after the restart loads: runs the plugin updater's host
 * check once and exits 1 with its reason unless the bundle loads and judges commands.
 *
 * Usage: tsx scripts/check-guard-bundle.ts
 */
import os from 'os';
import path from 'path';

import { probeContainerGuardCore } from '../src/plugin-updater.js';

probeContainerGuardCore(path.join(os.homedir(), 'plugins')).then(
  ([row]) => {
    if (!row || row.error) {
      process.stderr.write(`guard bundle: ${row?.error ?? 'the check returned no result'}\n`);
      process.exit(1);
    }
    process.stdout.write('guard bundle: loads, blocks rm -rf / and allows git status\n');
    process.exit(0);
  },
  (err: unknown) => {
    process.stderr.write(`guard bundle: the check failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  },
);
