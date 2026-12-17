/**
 * Clone-checkout disposability proofs, run in the git sandbox. A topic or scratch clone is agent-writable, so the
 * proof's Git (src/checkout-proof.ts) runs only in a disposable container whose one data mount is that checkout,
 * read-only: anything its config names runs there, never on the host. A sandbox that cannot answer proves nothing,
 * and the checkout is kept.
 */
import { createHash } from 'crypto';

import { CONTAINER_IMAGE, DATA_DIR, GROUPS_DIR } from './config.js';
import { provenUnderRoots, runSandboxedEntry, type SandboxMount } from './git-sandbox.js';
import { linkedCanonicalGitDir } from './checkout-proof.js';
import { log } from './log.js';

export interface CheckoutProofRequest {
  path: string;
  /** A clone is proved at scope `all`, a linked worktree at its HEAD. */
  shape: 'clone' | 'linked';
  inheritedTags: ReadonlyMap<string, string> | null;
  liveTopic: boolean;
}

export interface CheckoutProof {
  ok: boolean;
  reason: string;
  /** The first ignored path the proof would not take, for the log. */
  path?: string;
}

/** A proof that was never given: kept, and never cached as the checkout's own refusal. */
export const PROOF_SANDBOX_FAILED = 'proof-sandbox-failed';
export const PROOFS_CLOSED = 'proofs-closed';

export type CheckoutProver = (request: CheckoutProofRequest) => Promise<CheckoutProof>;

export interface CheckoutProofs {
  prove(request: CheckoutProofRequest): Promise<CheckoutProof>;
  close(): void;
}

/** Git's own per-command timeouts bound a proof; this bounds a wedged container, inside the repository lock. */
const PROOF_SANDBOX_TIMEOUT_MS = 4 * 60 * 1000;

/** The checkout, and for a linked worktree its canonical's .git, both read-only: a proof writes nothing. */
export function checkoutProofDataMounts(
  source: string,
  shape: CheckoutProofRequest['shape'],
  roots: readonly string[],
): SandboxMount[] {
  const mounts: SandboxMount[] = [{ source, target: source, readonly: true }];
  if (shape === 'linked') {
    const gitDir = linkedCanonicalGitDir(source);
    const gitSource = gitDir === null ? null : provenUnderRoots(gitDir, roots);
    if (gitSource === null) throw new Error(`linked worktree names no canonical under the data root: ${source}`);
    mounts.push({ source: gitSource, target: gitSource, readonly: true });
  }
  return mounts;
}

function parseProof(value: unknown): CheckoutProof {
  const parsed = value as Partial<CheckoutProof> | null;
  if (
    !parsed ||
    typeof parsed.ok !== 'boolean' ||
    typeof parsed.reason !== 'string' ||
    (parsed.path !== undefined && typeof parsed.path !== 'string')
  ) {
    throw new Error('checkout proof sandbox printed a malformed result');
  }
  return { ok: parsed.ok, reason: parsed.reason, ...(parsed.path === undefined ? {} : { path: parsed.path }) };
}

/**
 * One sandbox per proof, scoped to that checkout. Its result can be forged only by a program the checkout itself
 * names, and then it only vouches for that same checkout, which its writer could already delete.
 */
export async function proveCheckoutInSandbox(
  request: CheckoutProofRequest,
  roots: readonly string[] = [DATA_DIR, GROUPS_DIR],
  image: string = CONTAINER_IMAGE,
): Promise<CheckoutProof> {
  try {
    const source = provenUnderRoots(request.path, roots);
    if (source === null) return { ok: false, reason: 'proof-path-outside-roots' };
    return await runSandboxedEntry({
      entry: 'checkout-proof-sandbox-entry',
      request: {
        path: source,
        shape: request.shape,
        inheritedTags: request.inheritedTags ? [...request.inheritedTags] : null,
        liveTopic: request.liveTopic,
      },
      mounts: checkoutProofDataMounts(source, request.shape, roots),
      name: `nanoclaw-git-sandbox-proof-${createHash('sha256').update(source).digest('hex').slice(0, 16)}`,
      image,
      timeoutMs: PROOF_SANDBOX_TIMEOUT_MS,
      memory: '1g',
      pids: 128,
      cpus: '1',
      parse: parseProof,
    });
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: a proof the sandbox could not give keeps the checkout
  } catch (err) {
    log.warn('Checkout proof sandbox failed; keeping the checkout', { path: request.path, err });
    return { ok: false, reason: PROOF_SANDBOX_FAILED };
  }
}

/** The proofs for one cleanup pass; after close, every proof refuses. */
export function openCheckoutProofs(prove: CheckoutProver = proveCheckoutInSandbox): CheckoutProofs {
  let closed = false;
  return {
    prove: (request) => (closed ? Promise.resolve({ ok: false, reason: PROOFS_CLOSED }) : prove(request)),
    close() {
      closed = true;
    },
  };
}
