/** What the `claude` launcher and the runner's account service (claude-account-service.ts) say to each other. */
import net from 'node:net';

import { isCredentialFamily, type CredentialSlot } from '../providers/claude-credential-ring.js';
import type { AccountRefusal } from '../providers/claude-review-classification.js';

export const CLAUDE_ACCOUNT_SOCKET_ENV = 'NANOCLAW_CLAUDE_ACCOUNT_SOCKET';

/** `tried` holds the fingerprints of the accounts this run used, the last one being the one `refusal` is about. */
export interface NextAccountRequest {
  tried: string[];
  refusal?: AccountRefusal;
}

/** The runner answers from memory and a local database; past this it will not. */
const ANSWER_WAIT_MS = 15_000;

function isAnswer(value: unknown): value is { account: CredentialSlot | null } {
  const { account } = (value ?? {}) as { account?: Partial<Record<keyof CredentialSlot, unknown>> | null };
  if (account === null) return true;
  const isText = (field: unknown) => typeof field === 'string' && field !== '';
  return isText(account?.name) && isText(account?.value) && isCredentialFamily(account?.envName);
}

/** Anything but a whole answer is an error, never "no account": the run would then sign in some other way. */
export async function requestNextAccount(
  socketPath: string,
  request: NextAccountRequest,
  stop?: AbortSignal,
  waitMs = ANSWER_WAIT_MS,
): Promise<CredentialSlot | null> {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error('the runner did not name an account'));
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
        if (isAnswer(answer)) resolve(answer.account);
        // eslint-disable-next-line no-catch-all/no-catch-all -- refuses: whatever came back, it named no account
      } catch {
        // Refused below, with every other answer that names no account.
      }
      fail();
    });
  });
}
