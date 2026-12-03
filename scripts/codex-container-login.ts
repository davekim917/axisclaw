/**
 * Signs a container Codex login in again: `pnpm exec tsx scripts/codex-container-login.ts <primary|secondary>
 * [codex login options, e.g. --device-auth]`. It holds the login's maintenance lease throughout, so no container is
 * admitted on the login meanwhile, and waits for every running container that mounts it to exit before replacing
 * anything. `codex login` runs in a scratch home inside the login home, so it revokes nothing and follows no link a
 * container left; the new `auth.json` is validated, then renamed into `credential/`. An install a crash left
 * staged is finished first. Never `CODEX_HOME=~/.codex-containers-… codex login`: that unlinks the home's link,
 * revokes the old grant and writes a second login.
 *
 * The lease lasts at most `NANOCLAW_CODEX_LOGIN_LEASE_SEC` (15 minutes), the drain included, even if this is
 * suspended: past it the lease ends, `codex login` is killed and nothing is installed, so no sign-in defers Codex
 * spawns for longer.
 */
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

import {
  codexAccountRing,
  drainCodexLogin,
  finishCodexLoginInstall,
  installCodexContainerLogin,
  withCodexLoginLease,
} from '../src/codex-accounts.js';

const LEASE_SEC = Number(process.env.NANOCLAW_CODEX_LOGIN_LEASE_SEC) || 15 * 60;
/** Stop this long before the holder's own limit, so nothing is installed in the moment the lease ends. */
const LEASE_MARGIN_SEC = 5;

function runCodexLogin(args: string[], env: NodeJS.ProcessEnv, leaseEnded: Promise<void>): Promise<number | string> {
  return new Promise((resolve) => {
    const child = spawn('codex', ['login', ...args], { stdio: 'inherit', env });
    void leaseEnded.then(() => child.kill('SIGKILL'));
    child.once('error', (err) => resolve(err.message));
    child.once('close', (code, signal) => resolve(code ?? signal ?? 'no status'));
  });
}

async function main(): Promise<number> {
  const which = process.argv[2];
  const account = codexAccountRing()[which === 'primary' ? 0 : which === 'secondary' ? 1 : -1];
  if (!account) {
    console.error('usage: pnpm exec tsx scripts/codex-container-login.ts <primary|secondary> [codex login options]');
    return 2;
  }
  fs.mkdirSync(account.hostHome, { recursive: true, mode: 0o700 });
  return withCodexLoginLease(
    account,
    async (lease) => {
      const budgetMs = (LEASE_SEC - LEASE_MARGIN_SEC) * 1000;
      const deadline = Date.now() + budgetMs;
      let ended = false;
      void lease.ended.then(() => (ended = true));
      const expired = (): boolean => ended || Date.now() >= deadline;
      const outlasted = `The sign-in outlasted its ${LEASE_SEC} s lease, which has ended; ${account.hostHome} is unchanged.`;
      const timedOut = (): number => {
        console.error(outlasted);
        return 1;
      };
      await drainCodexLogin(
        account,
        (mounters) =>
          console.error(`Waiting for ${mounters.join(', ')} to exit before replacing ${account.hostHome} …`),
        { timeoutMs: budgetMs },
      );
      if (expired()) return timedOut();
      if (finishCodexLoginInstall(account)) {
        console.log(`Finished an interrupted install of ${account.hostHome}; run again to sign in anew.`);
        return 0;
      }
      // A sign-in killed at its limit skips its own cleanup and can leave a fresh, never-installed login behind.
      for (const name of fs.readdirSync(account.hostHome)) {
        if (name.startsWith('.relogin-'))
          fs.rmSync(path.join(account.hostHome, name), { recursive: true, force: true });
      }
      const scratch = fs.mkdtempSync(path.join(account.hostHome, '.relogin-'));
      try {
        fs.writeFileSync(path.join(scratch, 'config.toml'), 'cli_auth_credentials_store = "file"\n', { mode: 0o600 });
        const status = await runCodexLogin(process.argv.slice(3), { ...process.env, CODEX_HOME: scratch }, lease.ended);
        if (expired()) return timedOut();
        if (status !== 0) {
          console.error(`codex login exited ${status}; ${account.hostHome} is unchanged.`);
          return 1;
        }
        await installCodexContainerLogin(account, path.join(scratch, 'auth.json'), {
          beforeWrite: () => {
            if (expired()) throw new Error(outlasted);
          },
        });
        console.log(`Signed in: ${account.hostHome}/credential/auth.json. Containers use it from their next spawn.`);
        return 0;
      } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
      }
    },
    24 * 60 * 60,
    LEASE_SEC,
  );
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  },
);
