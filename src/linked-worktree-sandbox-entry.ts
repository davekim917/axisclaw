/** Runs inside the git sandbox (src/linked-worktree-sandbox.ts starts it): one linked-worktree operation. */
import { runLinkedWorktreeOp, type LinkedWorktreeRequest } from './linked-worktree-ops.js';
import { printSandboxResult, readSandboxRequest } from './sandbox-entry-io.js';

try {
  printSandboxResult(runLinkedWorktreeOp(readSandboxRequest() as LinkedWorktreeRequest));
  // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: an operation that throws reports keep, so nothing is removed
} catch (err) {
  printSandboxResult({ verdict: 'keep', reason: `op-crashed: ${err instanceof Error ? err.message : String(err)}` });
}
