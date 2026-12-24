/** What a headless run asks the runner (account-service.ts): which account it may use, and that one refused it. */
import net from 'node:net';

import { isCredentialFamily, type CredentialSlot } from '../providers/claude-credential-ring.js';
import type { AccountRefusal } from '../providers/claude-review-classification.js';
import type { CodexAccountRefusal } from '../providers/codex-refusal.js';

export const ACCOUNT_SOCKET_ENV = 'NANOCLAW_ACCOUNT_SOCKET';

/** `tried` holds the fingerprints of the accounts this run used, the last one being the one `refusal` is about. */
export interface NextAccountRequest {
  tried: string[];
  refusal?: AccountRefusal;
}

export interface CodexHomeRequest {
  codexHome: string;
  refusal?: { classification: CodexAccountRefusal; resetAt?: string | null };
}

/** The runner answers from memory and a local database; past this it will not. */
const ANSWER_WAIT_MS = 15_000;

/** Anything but a whole answer is an error, never "no account": the run would then sign in some other way. */
async function askRunner<T>(
  socketPath: string,
  request: NextAccountRequest | CodexHomeRequest,
  isAnswer: (value: unknown) => value is T,
  stop?: AbortSignal,
  waitMs = ANSWER_WAIT_MS,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error('the runner did not answer for its accounts'));
    const socket = net.createConnection(socketPath, () => socket.write(`${JSON.stringify(request)}\n`));
    const giveUp = () => {
      socket.destroy();
      fail();
    };
    const deadline = setTimeout(giveUp, waitMs);
    if (stop?.aborted) giveUp();
    stop?.addEventListener('abort', giveUp, { once: true });
    let received = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => (received += chunk));
    socket.once('error', fail);
    socket.once('close', () => {
      clearTimeout(deadline);
      stop?.removeEventListener('abort', giveUp);
      try {
        const answer: unknown = JSON.parse(received);
        if (isAnswer(answer)) resolve(answer);
        // eslint-disable-next-line no-catch-all/no-catch-all -- refuses: whatever came back, it was no answer
      } catch {
        // Refused below, with every other answer that is not a whole one.
      }
      fail();
    });
  });
}

function namesAnAccount(value: unknown): value is { account: CredentialSlot | null } {
  const { account } = (value ?? {}) as { account?: Partial<Record<keyof CredentialSlot, unknown>> | null };
  if (account === null) return true;
  const isText = (field: unknown) => typeof field === 'string' && field !== '';
  return isText(account?.name) && isText(account?.value) && isCredentialFamily(account?.envName);
}

export async function requestNextAccount(
  socketPath: string,
  request: NextAccountRequest,
  stop?: AbortSignal,
  waitMs?: number,
): Promise<CredentialSlot | null> {
  return (await askRunner(socketPath, request, namesAnAccount, stop, waitMs)).account;
}

export interface CodexHomeAnswer {
  /** Whether the account of the home rests, after noting the refusal when there is one. */
  rests: boolean;
  /** The homes to move on to from it, in order. */
  next: string[];
}

export async function askAboutCodexHome(socketPath: string, request: CodexHomeRequest): Promise<CodexHomeAnswer> {
  const isWhole = (value: unknown): value is CodexHomeAnswer => {
    const { rests, next } = (value ?? {}) as Record<string, unknown>;
    return typeof rests === 'boolean' && Array.isArray(next) && next.every((home) => typeof home === 'string');
  };
  return askRunner(socketPath, request, isWhole);
}
