import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, describe, expect, it } from 'vitest';

import { acquireCodexLoginLease, codexAccountRing } from '../src/codex-accounts.js';
import { allowSubprocess, enforceHermeticity } from '../src/test-hermeticity.js';

enforceHermeticity();
allowSubprocess(['tsx', 'flock']);

const REPO = path.resolve(import.meta.dirname, '..');
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function until<T>(probe: () => Promise<T | undefined> | T | undefined, ms: number): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** The script in a scratch home, with a fake `codex` and `docker` on PATH and no inherited environment. */
function runLogin(root: string, codex: string, docker: string) {
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'codex'), `#!/bin/sh\n${codex}`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\n${docker}`, { mode: 0o755 });
  const script = spawn(
    path.join(REPO, 'node_modules', '.bin', 'tsx'),
    [path.join(REPO, 'scripts', 'codex-container-login.ts'), 'primary'],
    {
      cwd: REPO,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { HOME: root, PATH: `${bin}:${process.env.PATH}`, NANOCLAW_CODEX_LOGIN_LEASE_SEC: '12' },
    },
  );
  let stderr = '';
  script.stderr!.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const exited = new Promise<number | null>((resolve) => script.once('close', (code) => resolve(code)));
  return { script, exited, stderr: () => stderr };
}

describe('codex-container-login', () => {
  it('installs nothing when the lease ends during the install listing', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-login-script-'));
    roots.push(root);
    const [account] = codexAccountRing(root);
    // codex signs in at once; the runtime answers the drain, then stalls past the limit on the install's listing.
    const login = runLogin(
      root,
      `printf '{"tokens":{"access_token":"invented-access","refresh_token":"invented-refresh"}}' > "$CODEX_HOME/auth.json"\n`,
      'n=$(cat "$HOME/docker-calls" 2>/dev/null || echo 0); n=$((n + 1)); echo $n > "$HOME/docker-calls"\n' +
        '[ "$n" -ge 2 ] && sleep 10\nexit 0\n',
    );
    try {
      expect(await login.exited).toBe(1);
      expect(login.stderr()).toMatch(/outlasted its 12 s lease/);
      expect(fs.existsSync(path.join(account.hostHome, 'credential'))).toBe(false);
    } finally {
      try {
        process.kill(-login.script.pid!, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }
  }, 90_000);

  it('ends its lease at the limit while suspended, then kills codex login and installs nothing', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-login-script-'));
    roots.push(root);
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    // A codex that never finishes a sign-in: it records its pid, then waits.
    fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\necho $$ > "$CODEX_HOME/../codex-started"\nexec sleep 60\n', {
      mode: 0o755,
    });
    // No runtime: the drain sees no container, and the script never reaches the host's real one.
    fs.writeFileSync(path.join(bin, 'docker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const [account] = codexAccountRing(root);
    const script = spawn(
      path.join(REPO, 'node_modules', '.bin', 'tsx'),
      [path.join(REPO, 'scripts', 'codex-container-login.ts'), 'primary'],
      {
        cwd: REPO,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { HOME: root, PATH: `${bin}:${process.env.PATH}`, NANOCLAW_CODEX_LOGIN_LEASE_SEC: '12' },
      },
    );
    let stderr = '';
    script.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    const exited = new Promise<number | null>((resolve) => script.once('close', (code) => resolve(code)));
    try {
      const started = path.join(account.hostHome, 'codex-started');
      const codexPid = Number(
        await until(() => (fs.existsSync(started) ? fs.readFileSync(started, 'utf8') : undefined), 30_000),
      );
      // Ctrl-Z: the whole job stops, the sign-in's own timers included.
      process.kill(-script.pid!, 'SIGSTOP');
      const lease = await until(
        () => acquireCodexLoginLease(account, { shared: true, waitSec: 0 }).catch(() => undefined),
        25_000,
      );
      await lease.release();
      process.kill(-script.pid!, 'SIGCONT');
      expect(await exited).toBe(1);
      expect(stderr).toMatch(/outlasted its 12 s lease/);
      expect(() => process.kill(codexPid, 0)).toThrow(/ESRCH/);
      expect(fs.existsSync(path.join(account.hostHome, 'credential', 'auth.json'))).toBe(false);
    } finally {
      try {
        process.kill(-script.pid!, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }
  }, 90_000);
});
