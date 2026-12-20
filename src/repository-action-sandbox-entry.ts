/** Runs inside the git sandbox (src/repository-action-sandbox.ts starts it): one publish or transfer operation. */
import { runRepositoryActionOp, type RepositoryActionRequest } from './repository-action-ops.js';
import { printSandboxResult, readSandboxRequest } from './sandbox-entry-io.js';

try {
  printSandboxResult(runRepositoryActionOp(readSandboxRequest() as RepositoryActionRequest));
  // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: an operation that throws reports a failure, so the host moves nothing
} catch (err) {
  printSandboxResult({ op: 'failed', error: err instanceof Error ? err.message : String(err) });
}
