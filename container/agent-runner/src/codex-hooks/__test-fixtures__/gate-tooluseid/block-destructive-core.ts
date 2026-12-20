/**
 * Records the tool call id and working directory `runNanoclawGate` was called
 * with, and the directory `evaluateBashCommand` judged the command in, so a test
 * can prove the in-tree Codex chain gives the session-DB gate what the plugin's
 * codex-guard gives it. Either one differing stages two approval cards for one
 * command: the shared card is joined only when both requests match field for field.
 *
 * The recording goes to a FILE, not a module-level variable: the runner imports
 * the core dynamically and bun memoizes the module, so a test that read an
 * export would be reading whatever the previous test left behind.
 *
 * Pointed at via setGuardCorePathsForTest({ destructive }) in runner.test.ts.
 */
import fs from 'fs';

export const IS_NANOCLAW = true;

export function evaluateBashCommand(
  _command: string,
  opts?: { skipGate?: boolean; cwd?: string },
): { action: 'allow' | 'block' | 'gate'; reason?: string } {
  const sink = process.env.NANOCLAW_TEST_GATE_ARG_SINK;
  if (sink) fs.appendFileSync(`${sink}.evaluate`, JSON.stringify({ cwd: opts?.cwd ?? null }) + '\n');
  return opts?.skipGate ? { action: 'allow' } : { action: 'gate', reason: 'stub gated command' };
}

export function consumeGateApproval(): boolean {
  return false; // force the real staging path
}

export function runNanoclawGate(
  _command: string,
  _reason: string,
  _onStageError?: (e: unknown) => void,
  toolUseId?: string,
  cwd?: string,
): 'approved' | 'denied' | 'timeout' {
  const sink = process.env.NANOCLAW_TEST_GATE_ARG_SINK;
  if (sink) {
    const request = JSON.stringify({ toolUseId: toolUseId ?? null, cwd: cwd ?? null });
    fs.writeFileSync(sink, request);
    fs.appendFileSync(`${sink}.requests`, request + '\n');
  }
  return 'approved';
}

export function evaluateSelfApproval(): { action: 'allow' } {
  return { action: 'allow' };
}
export function evaluateSnowflakeConnector(): { action: 'allow' } {
  return { action: 'allow' };
}
export function evaluateGitCloneDestination(): { action: 'allow' } {
  return { action: 'allow' };
}
