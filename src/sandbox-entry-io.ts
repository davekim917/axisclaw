/**
 * The in-sandbox half of runSandboxedEntry (src/git-sandbox.ts): an entry reads its request from the mounted file
 * and prints one `RESULT <json>` line, the last of which the host reads.
 */
import fs from 'fs';

const REQUEST_FILE = '/opt/nanoclaw-request/request.json';

export function readSandboxRequest(): unknown {
  return JSON.parse(fs.readFileSync(REQUEST_FILE, 'utf8'));
}

export function printSandboxResult(value: unknown): void {
  console.log(`RESULT ${JSON.stringify(value)}`);
}
