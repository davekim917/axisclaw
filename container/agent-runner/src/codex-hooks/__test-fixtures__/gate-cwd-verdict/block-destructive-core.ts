/**
 * A core whose verdict depends on the directory it is given, the way the real core's checks do (a conflict in progress
 * refuses `git add -A` in that checkout): it blocks when `<cwd>/.git/MERGE_HEAD` exists and gates otherwise. A test can
 * then tell which directory a handler judged by the verdict it got, not only by the arguments it passed. Every
 * evaluation's directory, and every request staged, are appended to files named by NANOCLAW_TEST_GATE_ARG_SINK.
 */
import fs from 'fs';
import path from 'path';

export const IS_NANOCLAW = true;

export function evaluateBashCommand(
  command: string,
  opts?: { skipGate?: boolean; cwd?: string },
): { action: 'allow' | 'block' | 'gate'; reason?: string } {
  const sink = process.env.NANOCLAW_TEST_GATE_ARG_SINK;
  if (sink) fs.appendFileSync(`${sink}.evaluate`, JSON.stringify({ cwd: opts?.cwd ?? null }) + '\n');
  const dir = opts?.cwd ?? process.cwd();
  if (/\bgit add -A\b/.test(command) && fs.existsSync(path.join(dir, '.git', 'MERGE_HEAD'))) {
    return { action: 'block', reason: 'stub: a conflict is in progress in this checkout' };
  }
  return opts?.skipGate ? { action: 'allow' } : { action: 'gate', reason: 'stub gated command' };
}

export function consumeGateApproval(): boolean {
  return false;
}

export function runNanoclawGate(
  _command: string,
  _reason: string,
  _onStageError?: (e: unknown) => void,
  toolUseId?: string,
  cwd?: string,
): 'approved' | 'denied' | 'timeout' {
  const sink = process.env.NANOCLAW_TEST_GATE_ARG_SINK;
  if (sink) fs.appendFileSync(`${sink}.requests`, JSON.stringify({ toolUseId: toolUseId ?? null, cwd: cwd ?? null }) + '\n');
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
