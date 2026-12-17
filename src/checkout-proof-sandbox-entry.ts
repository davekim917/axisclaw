/**
 * Runs inside the git sandbox (src/checkout-proof-worker.ts starts it), from the running build's own module dir:
 * one disposability proof against the read-only checkout mount; a clone at scope `all`, a linked worktree at HEAD.
 */
import { PROOF_CRASHED, provenDisposable, WORKER_BUDGET } from './checkout-proof.js';
import { printSandboxResult, readSandboxRequest } from './sandbox-entry-io.js';

try {
  const request = readSandboxRequest() as {
    path: string;
    shape: 'clone' | 'linked';
    inheritedTags: Array<[string, string]> | null;
    liveTopic: boolean;
  };
  const tags = request.inheritedTags ? new Map(request.inheritedTags) : null;
  const scope = request.shape === 'linked' ? 'head' : 'all';
  printSandboxResult(provenDisposable(request.path, scope, tags, request.liveTopic, WORKER_BUDGET));
  // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: a proof that throws reports not-disposable, so the checkout is kept
} catch (err) {
  printSandboxResult({ ok: false, reason: `${PROOF_CRASHED}: ${err instanceof Error ? err.message : String(err)}` });
}
