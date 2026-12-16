import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, describe, expect, it } from 'vitest';

import { acquireCodexLoginLease, codexAccountRing, workgroupCodexAccount } from '../src/codex-accounts.js';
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
function runLogin(root: string, codex: string, docker: string, slot = 'primary', flags: string[] = []) {
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'codex'), `#!/bin/sh\n${codex}`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\n${docker}`, { mode: 0o755 });
  const script = spawn(
    path.join(REPO, 'node_modules', '.bin', 'tsx'),
    [path.join(REPO, 'scripts', 'codex-container-login.ts'), slot, '--device-auth', ...flags],
    {
      cwd: REPO,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        HOME: root,
        PATH: `${bin}:${process.env.PATH}`,
        NANOCLAW_CODEX_LOGIN_LEASE_SEC: '12',
      },
    },
  );
  let stderr = '';
  let stdout = '';
  script.stderr!.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  script.stdout!.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  const exited = new Promise<number | null>((resolve) => script.once('close', (code) => resolve(code)));
  return { script, exited, stderr: () => stderr, stdout: () => stdout };
}

describe('codex-container-login', () => {
  it('installs the device login in a dedicated workgroup home using a scratch CODEX_HOME', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-login-script-'));
    roots.push(root);
    const scoped = workgroupCodexAccount('example-retail', root)!;
    const login = runLogin(
      root,
      '[ "$1 $2" = "login --device-auth" ] || exit 3\n' +
        'case "$CODEX_HOME" in "$HOME"/.codex-containers-workgroup-example-retail/.relogin-*) ;; *) exit 4;; esac\n' +
        'printf \'{"tokens":{"access_token":"invented-access","refresh_token":"invented-refresh"}}\' > "$CODEX_HOME/auth.json"\n',
      'exit 0\n',
      'workgroup:example-retail',
    );
    const code = await login.exited;
    expect(code, login.stderr()).toBe(0);
    expect(fs.readlinkSync(path.join(scoped.hostHome, 'auth.json'))).toBe('credential/auth.json');
    expect(fs.existsSync(path.join(scoped.hostHome, 'credential', 'auth.json'))).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(scoped.hostHome, 'ring.json'), 'utf8'))).toEqual({});
    expect(login.stdout()).toContain('Enrolled workgroup example-retail');
    expect(fs.existsSync(path.join(root, '.codex'))).toBe(false);
  });

  it('preserves the existing ring across re-login and requires explicit replacement to change it', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-login-script-'));
    roots.push(root);
    const scoped = workgroupCodexAccount('example-retail', root)!;
    const ring = path.join(scoped.hostHome, 'ring.json');
    const codex =
      '[ "$1 $2 $# " = "login --device-auth 2 " ] || exit 4\n' +
      'printf \'{"tokens":{"access_token":"invented-access","refresh_token":"invented-refresh"}}\' > "$CODEX_HOME/auth.json"\n';
    const launch = (flags: string[]) => runLogin(root, codex, 'exit 0\n', 'workgroup:example-retail', flags);
    const enroll = launch(['--workgroup-only']);
    expect(await enroll.exited, enroll.stderr()).toBe(0);
    const initial = fs.readFileSync(ring, 'utf8');
    expect(JSON.parse(initial)).toEqual({ sharedFallbacks: [] });
    const relogin = launch([]);
    expect(await relogin.exited, relogin.stderr()).toBe(0);
    expect(fs.readFileSync(ring, 'utf8')).toBe(initial);
    const replace = launch(['--replace-ring']);
    expect(await replace.exited, replace.stderr()).toBe(0);
    expect(JSON.parse(fs.readFileSync(ring, 'utf8'))).toEqual({});
    const refused = launch(['--workgroup-only']);
    expect(await refused.exited).toBe(1);
    expect(refused.stderr()).toContain('--workgroup-only --replace-ring');
    expect(refused.stdout()).not.toContain('Enrolled');
    expect(JSON.parse(fs.readFileSync(ring, 'utf8'))).toEqual({});
  }, 45_000);

  it('leaves no enrollment when device login fails', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-login-script-'));
    roots.push(root);
    const scoped = workgroupCodexAccount('example-retail', root)!;
    const login = runLogin(root, 'exit 1\n', 'exit 0\n', 'workgroup:example-retail');
    expect(await login.exited).toBe(1);
    expect(login.stdout()).not.toContain('Enrolled');
    expect(fs.existsSync(path.join(scoped.hostHome, 'ring.json'))).toBe(false);
  });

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
