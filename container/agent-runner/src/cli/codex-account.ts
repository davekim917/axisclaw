#!/usr/bin/env bun
/**
 * codex-exec.sh's way to the runner's memory of the Codex accounts: `codex-account.ts <home> [<refusal> [<epoch>]]` notes
 * the refusal, when there is one, prints the homes to move on to from that home, in order, and exits 3 while its
 * account rests, 0 when it may be used.
 */
import type { CodexAccountRefusal } from '../providers/codex-refusal.js';
import { ACCOUNT_SOCKET_ENV, askAboutCodexHome } from './account-client.js';

const RESTS = 3;

const [codexHome, classification, epoch] = process.argv.slice(2);
const refusal = classification && {
  classification: classification as CodexAccountRefusal,
  resetAt: epoch ? new Date(Number(epoch) * 1000).toISOString() : null,
};
const request = { codexHome, ...(refusal ? { refusal } : {}) };
try {
  const { rests, next } = await askAboutCodexHome(process.env[ACCOUNT_SOCKET_ENV] ?? '', request);
  for (const home of next) console.log(home);
  process.exitCode = rests ? RESTS : 0;
  // eslint-disable-next-line no-catch-all/no-catch-all -- abort: the run goes on by itself and says what it could not share
} catch (err) {
  console.error(
    `codex-exec: ${err instanceof Error ? err.message : err}; ${codexHome} is used as if nobody had tried it`,
  );
  process.exitCode = 1;
}
