/** Runs inside the git sandbox (src/repository-activation-sandbox.ts starts it): one activation operation. */
import { runActivationOp, type ActivationRequest } from './repository-activation-ops.js';
import { printSandboxResult, readSandboxRequest } from './sandbox-entry-io.js';

try {
  printSandboxResult(runActivationOp(readSandboxRequest() as ActivationRequest));
  // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: an operation that throws reports a failure, so the host adopts nothing
} catch (err) {
  printSandboxResult({ op: 'failed', error: err instanceof Error ? err.message : String(err) });
}
