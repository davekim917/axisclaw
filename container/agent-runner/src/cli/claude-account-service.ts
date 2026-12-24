/**
 * The runner's side of a headless `claude -p`: a local socket on which the launcher asks for the account of its next
 * attempt. One JSON request per connection, ended by a newline.
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { nextAccount } from '../providers/claude-accounts.js';
import { tokenFingerprint, type CredentialSlot } from '../providers/claude-credential-ring.js';
import { REFUSAL_KINDS } from '../providers/claude-review-classification.js';
import type { NextAccountRequest } from './claude-account-client.js';

const MAX_MESSAGE_BYTES = 64 * 1024;

export interface ClaudeAccountService {
  readonly socketPath: string;
  stop(): Promise<void>;
}

function isRequest(value: unknown): value is NextAccountRequest {
  const { tried, refusal } = (value ?? {}) as { tried?: unknown; refusal?: Record<string, unknown> | null };
  if (!Array.isArray(tried) || !tried.every((entry) => typeof entry === 'string')) return false;
  if (refusal === undefined) return true;
  if (!REFUSAL_KINDS.has(refusal?.classification)) return false;
  return Object.values(refusal ?? {}).every((entry) => entry === null || typeof entry === 'string');
}

/** `ring` is the container's own, read before the runner's session moves process.env to another of its accounts. */
export async function startClaudeAccountService(ring: readonly CredentialSlot[]): Promise<ClaudeAccountService> {
  const privateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-claude-accounts-'));
  const socketPath = path.join(privateDir, 'accounts.sock');
  /** Fingerprints of the accounts named so far: only one of these can have refused a run. */
  const named = new Set<string | undefined>();
  const answer = async (line: string): Promise<CredentialSlot | null> => {
    const request: unknown = JSON.parse(line);
    if (!isRequest(request) || (request.refusal && !named.has(request.tried.at(-1))))
      throw new Error('invalid request');
    const account = await nextAccount(ring, request.tried, request.refusal);
    if (account) named.add(tokenFingerprint(account));
    return account;
  };

  const server = net.createServer((socket) => {
    let received = '';
    socket.setEncoding('utf8');
    socket.on('error', () => undefined); // The launcher was killed.
    socket.on('data', (chunk: string) => {
      const waiting = !received.includes('\n');
      received += chunk;
      if (received.length > MAX_MESSAGE_BYTES) {
        socket.destroy();
        return;
      }
      if (!waiting || !received.includes('\n')) return;
      void answer(received)
        .then((account) => socket.end(JSON.stringify({ account })))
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
