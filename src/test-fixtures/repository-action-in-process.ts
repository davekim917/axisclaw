/**
 * Publish's, transfer's and checkout's sandbox operations, run in-process against a test's fixtures: the production mount plan is
 * computed (so its root checks and refusals apply) and the answer takes a JSON round trip, as the real sandbox would
 * give them. The sandbox itself is tested on its own.
 */
import { runRepositoryActionOp, type RepositoryActionRequest } from '../repository-action-ops.js';
import type { repositoryActionMounts } from '../repository-action-sandbox.js';

/** Takes the real mount planner from the mock's importOriginal, so this module never imports the mocked one. */
export function repositoryActionsInProcess(mounts: typeof repositoryActionMounts) {
  return async (request: RepositoryActionRequest, roots: readonly string[]) => {
    mounts(request, roots);
    return JSON.parse(JSON.stringify(runRepositoryActionOp(request)));
  };
}
