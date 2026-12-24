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
import { CLAUDE_ACCOUNT_SOCKET_ENV } from './cli/claude-account-client.js';
import { startClaudeAccountService, type ClaudeAccountService } from './cli/claude-account-service.js';
import { activeCredentialRing } from './providers/claude-credential-ring.js';

function log(msg: string): void {
  console.error(`[agent-runner] ${msg}`);
}

/** Every shell of the container finds it in the environment, so it starts before anything copies process.env. */
async function startAccountService(): Promise<ClaudeAccountService | undefined> {
  // Kept when the start fails: a headless claude then says that nobody answers, instead of signing in some other way.
  process.env[CLAUDE_ACCOUNT_SOCKET_ENV] = 'not-started';
  try {
    const service = await startClaudeAccountService(activeCredentialRing(process.env));
    process.env[CLAUDE_ACCOUNT_SOCKET_ENV] = service.socketPath;
    return service;
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuses headless claude only; the agent itself still runs
  } catch (err) {
    log(`Headless claude cannot reach the workgroup's accounts: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

async function main(): Promise<void> {
  loadConfig();
  const mailbox = getAgentMailbox();
  await mailbox.start(await readMailboxContext());
  const claudeAccounts = await startAccountService();
  const gate = await runEarlyTaskGate({ log });
  if (gate.exit) {
    await claudeAccounts?.stop();
    await mailbox.stop();
    process.exit(0);
  }
  const { runAgent } = await import('./runner-main.js');
  try {
    await runAgent({ afterScripts: gate.afterScripts, claudeAccounts });
  } finally {
    await mailbox.stop();
  }
}

main().catch((err) => {
  log(`Fatal error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
