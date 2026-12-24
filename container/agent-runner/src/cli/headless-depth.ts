/**
 * A headless run can start another one with the same command. Two deep leaves a delegated run its own reviewer; a run
 * that starts itself stops there instead of filling the container. The launchers count, one level per run, and the
 * runner's own session is level 0.
 */
const MAX_HEADLESS_DEPTH = 2;

export function headlessDepthRefusal(env: NodeJS.ProcessEnv): string | null {
  return Number(env.NANOCLAW_HEADLESS_DEPTH ?? 0) < MAX_HEADLESS_DEPTH
    ? null
    : `this is already a headless run inside a headless run, which may not start another`;
}
