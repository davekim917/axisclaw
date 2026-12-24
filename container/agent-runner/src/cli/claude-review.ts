/** What the image's `claude` command (container/claude-review-wrapper.sh) runs before, or in place of, the CLI. */
import { CLAUDE_ACCOUNT_SOCKET_ENV, requestNextAccount } from './claude-account-client.js';
import { claudeCyclePlan, runClaudeCycle } from './claude-cycle.js';
import { headlessDepthRefusal } from './headless-depth.js';

async function main(): Promise<void> {
  const [mode, ...argv] = process.argv.slice(2);
  // Without a runner to ask (an image check), a headless run signs in with what its own environment holds.
  const socketPath = process.env[CLAUDE_ACCOUNT_SOCKET_ENV];
  const plan = socketPath ? claudeCyclePlan(argv) : null;
  if (mode === '--nanoclaw-review-eligible') {
    const refusal = argv.includes('-p') || argv.includes('--print') ? headlessDepthRefusal(process.env) : null;
    if (refusal) process.stderr.write(`claude: refused: ${refusal}\n`);
    process.exitCode = refusal ? 65 : plan ? 0 : 64;
    return;
  }
  if (mode !== '--nanoclaw-review' || !plan || !socketPath) {
    process.stderr.write('claude launcher: internal invocation error\n');
    process.exitCode = 2;
    return;
  }
  try {
    const code = await runClaudeCycle(plan, {
      nextAccount: (request, stop) => requestNextAccount(socketPath, request, stop),
    });
    await new Promise((resolve) => process.stdout.write('', resolve));
    // Explicit: a stdin nothing closes would otherwise hold the process open after the run.
    process.exit(code);
  } catch (err) {
    process.stderr.write(`claude launcher: ${err instanceof Error ? err.message : 'request failed'}\n`);
    process.exit(2);
  }
}

if (import.meta.main) void main();
