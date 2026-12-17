/**
 * The shell side of the Codex launch gate, run by the codex shim and codex-exec.sh in a container.
 *   (no arguments)   under their lock, before a peer codex call: registers the runtime home's plugins unless this
 *                    container already did, then prints the home codex may run in.
 *   --check <home>   before any launch: `requireRegisteredCodexHome`, never registering.
 * A non-zero exit refuses the call.
 */
import path from 'path';

import { codexHomeRegistered, requireRegisteredCodexHome, RUNTIME_CODEX_DIR } from './codex-home-sentinel.js';

/** The runtime home once its plugins are registered: registers them unless this container already did; throws to refuse. */
export async function registeredCodexHome(home: string = RUNTIME_CODEX_DIR): Promise<string> {
  if (codexHomeRegistered(home)) return home;
  const { completeDeferredCodexRegistration } = await import('./codex-companion-setup.js');
  // The caller's PATH leads with the codex shim; registration spawns the real binary codex-exec.sh resolved.
  const realCodex = process.env.CODEX_REAL_BIN;
  if (realCodex) process.env.PATH = `${path.dirname(realCodex)}:${process.env.PATH ?? ''}`;
  return completeDeferredCodexRegistration({ home });
}

if (import.meta.main) {
  try {
    if (process.argv[2] === '--check') {
      const home = process.argv[3];
      if (!home) throw new Error('--check needs a Codex home');
      requireRegisteredCodexHome(home);
    } else {
      process.stdout.write(`${await registeredCodexHome()}\n`);
    }
  } catch (err) {
    console.error(`codex: refused — ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
