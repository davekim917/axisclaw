import { execFileSync } from 'child_process';

import type { SandboxRun } from '../git-sandbox.js';

/**
 * Runs a sandbox's entrypoint and argv as a host child process, so a test can check the fixed script's Git behaviour
 * against a fixture repository. Tests that use it prove only that behaviour; the isolation is the docker test's.
 */
export function runSandboxOnHost(run: SandboxRun): Promise<string> {
  return Promise.resolve(
    execFileSync(run.entrypoint, [...run.argv], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...run.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
  );
}
