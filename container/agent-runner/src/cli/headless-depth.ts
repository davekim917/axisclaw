/**
 * A headless run can start another one with the same command. Two deep leaves a delegated run its own reviewer; a run
 * that starts itself stops there instead of filling the container. The launchers count, one level per run, and the
 * runner's own session is level 0.
 */
const MAX_HEADLESS_DEPTH = 2;
export const HEADLESS_DEPTH_ENV = 'NANOCLAW_HEADLESS_DEPTH';

export function headlessDepthRefusal(env: NodeJS.ProcessEnv): string | null {
  return Number(env[HEADLESS_DEPTH_ENV] ?? 0) < MAX_HEADLESS_DEPTH
    ? null
    : `this is already a headless run inside a headless run, which may not start another`;
}

/** For codex-exec.sh, with the command's name as its argument. */
if (import.meta.main) {
  const refusal = headlessDepthRefusal(process.env);
  if (refusal) {
    process.stderr.write(`${process.argv[2]}: refused: ${refusal}\n`);
    process.exitCode = 2;
  }
}
