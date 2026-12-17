/**
 * Deploy gate for the guards every container spawned after the restart loads: publishes the bootstrap guard snapshot
 * for the checkout and the current agent image if needed, and exits 1 with the reason unless one passed validation.
 *
 * Usage: tsx scripts/check-guard-bundle.ts
 */
import { bootstrapSnapshotGate } from '../src/bootstrap-snapshot.js';

bootstrapSnapshotGate().then(
  ({ ok, message }) => {
    (ok ? process.stdout : process.stderr).write(`guard snapshot: ${message}\n`);
    process.exit(ok ? 0 : 1);
  },
  (err: unknown) => {
    process.stderr.write(`guard snapshot: the check failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  },
);
