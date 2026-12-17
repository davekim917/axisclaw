import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

/** Deliberately nonexistent: codex refuses to start on it instead of falling back to the default home. */
export const FAILED_CODEX_HOME = '/nonexistent/codex-runtime-setup-failed';

/** The peer-mode home a Claude or OpenCode container runs codex in, once its plugins are registered. */
export const RUNTIME_CODEX_DIR = '/home/node/.codex-runtime';
/** A Codex home's plugin registration verdict, written by `writeCodexRegistrationVerdict`. */
export const PLUGINS_REGISTERED_MARKER = '.nanoclaw-plugins-registered';

/**
 * Nonexistent too: until the first codex call registers the plugins, a codex reached around the shim refuses to start
 * unless its caller names a CODEX_HOME itself, which every home in the container permits.
 */
export const PENDING_CODEX_HOME = '/nonexistent/codex-plugins-register-on-first-codex-call';

export const DEFERRED_REGISTRATION_CLI = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'codex-plugin-registration.ts',
);

/** Names the launch gate's CLI, so the codex shim and codex-exec.sh check a home's verdict before codex starts. */
export function codexVerdictEnv(): Record<string, string> {
  return { NANOCLAW_CODEX_VERDICT: DEFERRED_REGISTRATION_CLI };
}

export type CodexRegistrationVerdict = { ok: true } | { ok: false; reason: string };

/**
 * Records, atomically, whether this container registered the plugins of `home`. Stamped with the container's hostname,
 * which is its id: a home that outlives the container (a mounted primary or fallback) carries no verdict forward.
 */
export function writeCodexRegistrationVerdict(home: string, verdict: CodexRegistrationVerdict): void {
  const flat = (value: string): string => value.replace(/[\t\r\n]+/g, ' ');
  const line = verdict.ok ? 'ok' : `failed\t${flat(verdict.reason)}`;
  const marker = path.join(home, PLUGINS_REGISTERED_MARKER);
  fs.writeFileSync(`${marker}.tmp`, `${os.hostname()}\t${new Date().toISOString()}\t${line}\n`);
  fs.renameSync(`${marker}.tmp`, marker);
}

/**
 * The one gate every Codex launch passes: throws unless this container recorded a successful plugin registration for
 * `home`. No verdict, an unreadable one, or one another container wrote refuses like a failed one.
 */
export function requireRegisteredCodexHome(home: string): void {
  let text: string;
  try {
    text = fs.readFileSync(path.join(home, PLUGINS_REGISTERED_MARKER), 'utf-8');
  } catch (err) {
    throw new Error(`Codex refused under ${home}: no plugin registration verdict (${(err as Error).message})`, {
      cause: err,
    });
  }
  const [host, , kind, reason] = text.replace(/\n$/, '').split('\t');
  if (host !== os.hostname()) {
    throw new Error(`Codex refused under ${home}: its plugin registration verdict was not written by this container`);
  }
  if (kind === 'ok') return;
  if (kind === 'failed') throw new Error(`Codex refused under ${home}: ${reason ?? 'plugin registration failed'}`);
  throw new Error(`Codex refused under ${home}: unreadable plugin registration verdict`);
}

export function codexHomeRegistered(home: string): boolean {
  try {
    requireRegisteredCodexHome(home);
    return true;
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuses: a home the gate refuses counts as not registered
  } catch {
    return false;
  }
}
