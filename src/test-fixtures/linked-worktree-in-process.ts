import { runLinkedWorktreeOp } from '../linked-worktree-ops.js';
import type * as LinkedWorktreeSandbox from '../linked-worktree-sandbox.js';

/**
 * The linked-worktree module with its operations run in-process, recording each request. For tests of what cleanup
 * decides and does; the sandbox and its mounts are tested on their own.
 */
export function withInProcessLinkedOps(
  actual: typeof LinkedWorktreeSandbox,
  requests: unknown[],
): typeof LinkedWorktreeSandbox {
  return {
    ...actual,
    linkedWorktreeOps: {
      run: async (request) => {
        requests.push(request);
        return runLinkedWorktreeOp(request);
      },
    },
  };
}
