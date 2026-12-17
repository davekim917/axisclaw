import { provenDisposable, WORKER_BUDGET } from '../checkout-proof.js';
import type * as CheckoutProofWorker from '../checkout-proof-worker.js';

/**
 * The checkout-proof module with its default prover swapped for the same proof run in-process, recording each
 * proved path (a linked worktree's with `#head`). For tests of what cleanup decides from a proof; the sandbox itself
 * is tested on its own.
 */
export function withInProcessProofs(
  actual: typeof CheckoutProofWorker,
  requests: string[],
): typeof CheckoutProofWorker {
  const inProcess: CheckoutProofWorker.CheckoutProver = async (request) => {
    const scope = request.shape === 'linked' ? 'head' : 'all';
    requests.push(scope === 'head' ? `${request.path}#head` : request.path);
    return provenDisposable(request.path, scope, request.inheritedTags, request.liveTopic, WORKER_BUDGET);
  };
  return { ...actual, openCheckoutProofs: (prove = inProcess) => actual.openCheckoutProofs(prove) };
}
