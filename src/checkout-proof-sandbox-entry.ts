/**
 * Runs inside the git sandbox (src/checkout-proof-worker.ts starts it), from the running build's own module dir:
 * one clone-checkout disposability proof against the read-only checkout mount. The request arrives as a mounted
 * file, since an inherited-tags record can outgrow one argument. Prints one `RESULT <json>` line for the host.
 */
import fs from 'fs';

import { PROOF_CRASHED, provenDisposable, WORKER_BUDGET } from './checkout-proof.js';

const REQUEST_FILE = '/opt/nanoclaw-request/request.json';

try {
  const request = JSON.parse(fs.readFileSync(REQUEST_FILE, 'utf8')) as {
    path: string;
    inheritedTags: Array<[string, string]> | null;
    liveTopic: boolean;
  };
  const tags = request.inheritedTags ? new Map(request.inheritedTags) : null;
  console.log(
    `RESULT ${JSON.stringify(provenDisposable(request.path, 'all', tags, request.liveTopic, WORKER_BUDGET))}`,
  );
  // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: a proof that throws reports not-disposable, so the checkout is kept
} catch (err) {
  console.log(
    `RESULT ${JSON.stringify({ ok: false, reason: `${PROOF_CRASHED}: ${err instanceof Error ? err.message : String(err)}` })}`,
  );
}
