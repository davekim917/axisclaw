/**
 * The runner's side of a headless run: a local socket on which the `claude` launcher and codex-exec.sh ask about the
 * workgroup's accounts. One JSON request per connection, ended by a newline.
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { nextAccount } from '../providers/claude-accounts.js';
import { tokenFingerprint, type CredentialSlot } from '../providers/claude-credential-ring.js';
import { REFUSAL_KINDS } from '../providers/claude-review-classification.js';
import { codexExecRefused, codexHomeRests, codexHomesAfter } from '../providers/codex-accounts.js';
import { CODEX_REFUSAL_KINDS } from '../providers/codex-refusal.js';
import type { CodexHomeRequest, NextAccountRequest } from './account-client.js';

const MAX_MESSAGE_BYTES = 64 * 1024;

export interface AccountService {
  readonly socketPath: string;
  stop(): Promise<void>;
}

function isRequest(value: unknown): value is NextAccountRequest | CodexHomeRequest {
  const { tried, codexHome, refusal } = (value ?? {}) as Record<string, unknown> & {
    refusal?: Record<string, unknown> | null;
  };
  const isCodex = typeof codexHome === 'string';
  if (!isCodex && !(Array.isArray(tried) && tried.every((entry) => typeof entry === 'string'))) return false;
  if (refusal === undefined) return true;
  if (!(isCodex ? CODEX_REFUSAL_KINDS : REFUSAL_KINDS).has(refusal?.classification)) return false;
  return Object.values(refusal ?? {}).every((entry) => entry === null || typeof entry === 'string');
}

/** `claudeRing` is the container's own, read before the runner's session moves process.env to another of its accounts. */
export async function startAccountService(claudeRing: readonly CredentialSlot[]): Promise<AccountService> {
  const privateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-accounts-'));
  const socketPath = path.join(privateDir, 'accounts.sock');
  /** Fingerprints of the Claude accounts named so far: only one of these can have refused a run. */
  const named = new Set<string | undefined>();
  const answer = async (line: string): Promise<object> => {
    const request: unknown = JSON.parse(line);
    if (!isRequest(request)) throw new Error('invalid request');
    if ('codexHome' in request) {
      const { codexHome, refusal } = request;
      if (refusal) await codexExecRefused(codexHome, refusal.classification, refusal.resetAt ?? null);
      return { rests: codexHomeRests(codexHome), next: codexHomesAfter(codexHome) };
    }
    if (request.refusal && !named.has(request.tried.at(-1))) throw new Error('invalid request');
    const account = await nextAccount(claudeRing, request.tried, request.refusal);
    if (account) named.add(tokenFingerprint(account));
    return { account };
  };

  const server = net.createServer((socket) => {
    let received = '';
    socket.setEncoding('utf8');
    socket.on('error', () => undefined); // The caller was killed.
    socket.on('data', (chunk: string) => {
      const waiting = !received.includes('\n');
      received += chunk;
      if (received.length > MAX_MESSAGE_BYTES) {
        socket.destroy();
        return;
      }
      if (!waiting || !received.includes('\n')) return;
      void answer(received)
        .then((reply) => socket.end(JSON.stringify(reply)))
        .catch(() => socket.destroy());
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  return {
    socketPath,
    async stop() {
      server.close();
      fs.rmSync(privateDir, { recursive: true, force: true });
    },
  };
}
