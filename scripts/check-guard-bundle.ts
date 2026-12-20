/**
 * Deploy gate for the guards every container spawned after the restart loads. Publishes the bootstrap guard snapshot
 * for the checkout and the agent image if needed, and exits 1 with the reason unless one passed validation.
 *
 * Usage:
 *   tsx scripts/check-guard-bundle.ts                  the spawn image
 *   tsx scripts/check-guard-bundle.ts --image <ref>    an image the deploy built under another tag; staged, not live
 *   tsx scripts/check-guard-bundle.ts promote <ref>    the spawn tag moves to the candidate, and its pointer goes live
 *   tsx scripts/check-guard-bundle.ts restore          the pointer the last promotion replaced goes live again
 */
import {
  bootstrapSnapshotGate,
  promoteBootstrapSnapshotCandidate,
  restoreBootstrapSnapshotPrevious,
} from '../src/bootstrap-snapshot.js';

function run(args: string[]): Promise<{ ok: boolean; message: string }> {
  if (args.length === 0) return bootstrapSnapshotGate();
  if (args.length === 2 && args[0] === '--image' && args[1]) return bootstrapSnapshotGate(args[1]);
  if (args.length === 2 && args[0] === 'promote' && args[1]) return promoteBootstrapSnapshotCandidate(args[1]);
  if (args.length === 1 && args[0] === 'restore') return restoreBootstrapSnapshotPrevious();
  return Promise.resolve({ ok: false, message: `unknown arguments: ${args.join(' ')}` });
}

run(process.argv.slice(2)).then(
  ({ ok, message }) => {
    (ok ? process.stdout : process.stderr).write(`guard snapshot: ${message}\n`);
    process.exit(ok ? 0 : 1);
  },
  (err: unknown) => {
    process.stderr.write(`guard snapshot: the check failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  },
);
