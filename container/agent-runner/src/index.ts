/**
 * NanoClaw Agent Runner v2 — process entry.
 *
 * Boots the mailbox, runs the early task gate, and loads the agent (runner-main.ts) only when the gate leaves work
 * for it. Keep this file's static imports to what the gate needs: most container spawns are scheduled fires that
 * never wake an agent, and every module loaded here is paid for by each one.
 */
// Module barrel — loads registration modules, including the singular mailbox slot.
import './modules/index.js';
import { loadConfig } from './config.js';
import { getAgentMailbox, readMailboxContext } from './mailbox/index.js';
import { runEarlyTaskGate } from './scheduling/early-gate.js';
import { ACCOUNT_SOCKET_ENV } from './cli/account-client.js';
import { startAccountService, type AccountService } from './cli/account-service.js';
import { activeCredentialRing, takeOauthLogins } from './providers/claude-credential-ring.js';

function log(msg: string): void {
  console.error(`[agent-runner] ${msg}`);
}

/** Every shell of the container finds it in the environment, so it starts before anything copies process.env. */
async function serveAccounts(): Promise<AccountService | undefined> {
  // Kept when the start fails: a headless run then says that nobody answers, instead of signing in some other way.
  process.env[ACCOUNT_SOCKET_ENV] = 'not-started';
  try {
    const service = await startAccountService(activeCredentialRing(process.env));
    process.env[ACCOUNT_SOCKET_ENV] = service.socketPath;
    return service;
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuses headless runs only; the agent itself still runs
  } catch (err) {
    log(`Headless runs cannot reach the workgroup's accounts: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

async function main(): Promise<void> {
  loadConfig();
  const mailbox = getAgentMailbox();
  await mailbox.start(await readMailboxContext());
  const accounts = await serveAccounts();
  // Before the gate: its scripts are the first children.
  const claudeLogins = takeOauthLogins(process.env);
  const gate = await runEarlyTaskGate({ log });
  if (gate.exit) {
    await accounts?.stop();
    await mailbox.stop();
    process.exit(0);
  }
  const { runAgent } = await import('./runner-main.js');
  try {
    await runAgent({ afterScripts: gate.afterScripts, accounts, claudeLogins });
  } finally {
    await mailbox.stop();
  }
}

main().catch((err) => {
  log(`Fatal error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
