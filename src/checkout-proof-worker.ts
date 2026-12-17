/**
 * Clone-checkout disposability proofs, run in the git sandbox. A topic or scratch clone is agent-writable, so the
 * proof's Git (src/checkout-proof.ts) runs only in a disposable container whose one data mount is that checkout,
 * read-only: anything its config names runs there, never on the host. A sandbox that cannot answer proves nothing,
 * and the checkout is kept.
 */
import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

import { CONTAINER_IMAGE, DATA_DIR, GROUPS_DIR } from './config.js';
import { provenBindSource, runSandbox, type SandboxMount } from './git-sandbox.js';
import { log } from './log.js';

export interface CheckoutProofRequest {
  path: string;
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

/** The running build's own module dir (`dist/` in production, `src/` under a test), so a proof runs the deployed code. */
const MODULE_FILE = fileURLToPath(import.meta.url);
const MODULE_DIR = path.dirname(MODULE_FILE);
const REPO_ROOT = path.dirname(MODULE_DIR);
const SANDBOX_SOURCE_ROOT = '/opt/nanoclaw';
const SANDBOX_MODULE_DIR = `${SANDBOX_SOURCE_ROOT}/${path.basename(MODULE_DIR)}`;
const SANDBOX_REQUEST_DIR = '/opt/nanoclaw-request';
/** Git's own per-command timeouts bound a proof; this bounds a wedged container, inside the repository lock. */
const PROOF_SANDBOX_TIMEOUT_MS = 4 * 60 * 1000;

/** `checkout` as a link-free bind source under the data or groups root it lies in, or null when it lies in neither. */
function checkoutSource(checkout: string, roots: readonly string[]): string | null {
  const resolved = path.resolve(checkout);
  for (const root of roots) {
    const rel = path.relative(fs.realpathSync(root), resolved);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    return provenBindSource(root, ...rel.split(path.sep));
  }
  return null;
}

/** The running build, its dependencies, the request, and the checkout itself: all read-only. */
export function checkoutProofMounts(source: string, requestDir: string): SandboxMount[] {
  return [
    { source: provenBindSource(REPO_ROOT, path.basename(MODULE_DIR)), target: SANDBOX_MODULE_DIR, readonly: true },
    {
      source: provenBindSource(REPO_ROOT, 'node_modules'),
      target: `${SANDBOX_SOURCE_ROOT}/node_modules`,
      readonly: true,
    },
    { source: requestDir, target: SANDBOX_REQUEST_DIR, readonly: true },
    { source, target: source, readonly: true },
  ];
}

function parseProof(stdout: string): CheckoutProof {
  const line = stdout
    .split('\n')
    .reverse()
    .find((candidate) => candidate.startsWith('RESULT '));
  if (!line) throw new Error('checkout proof sandbox printed no result');
  const parsed = JSON.parse(line.slice('RESULT '.length)) as Partial<CheckoutProof>;
  if (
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
  let requestDir: string | null = null;
  try {
    const source = checkoutSource(request.path, roots);
    if (source === null) return { ok: false, reason: 'proof-path-outside-roots' };
    const tmp = fs.realpathSync(os.tmpdir());
    requestDir = provenBindSource(tmp, path.basename(fs.mkdtempSync(path.join(tmp, 'nanoclaw-proof-'))));
    fs.writeFileSync(
      path.join(requestDir, 'request.json'),
      JSON.stringify({
        path: source,
        inheritedTags: request.inheritedTags ? [...request.inheritedTags] : null,
        liveTopic: request.liveTopic,
      }),
    );
    const stdout = await runSandbox({
      name: `nanoclaw-git-sandbox-proof-${createHash('sha256').update(source).digest('hex').slice(0, 16)}`,
      image,
      mounts: checkoutProofMounts(source, requestDir),
      entrypoint: 'bun',
      argv: [`${SANDBOX_MODULE_DIR}/checkout-proof-sandbox-entry${path.extname(MODULE_FILE)}`],
      env: { HOME: '/tmp' },
      timeoutMs: PROOF_SANDBOX_TIMEOUT_MS,
      memory: '1g',
      pids: 128,
      cpus: '1',
    });
    return parseProof(stdout);
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: a proof the sandbox could not give keeps the checkout
  } catch (err) {
    log.warn('Checkout proof sandbox failed; keeping the checkout', { path: request.path, err });
    return { ok: false, reason: PROOF_SANDBOX_FAILED };
  } finally {
    if (requestDir) fs.rmSync(requestDir, { recursive: true, force: true });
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
