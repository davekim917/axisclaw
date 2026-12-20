/**
 * The deploy's long-running-service restart, exercised rather than grepped.
 *
 * `scripts/deploy.sh` restarted `nanoclaw-v2` and nothing else, so
 * `nanoclaw-codex-sync.service` — `pnpm exec tsx src/codex-sync-watcher.ts`,
 * whose tsx process loads the TypeScript once at start — sat two days behind
 * main and kept re-mirroring a stale worker-model map (then in
 * `src/claude-agent-md.ts`, since deleted with the worker roster). A string assertion that
 * `deploy.sh` mentions that unit would have passed with the restart appended
 * BELOW the `systemctl restart nanoclaw-v2` that kills the script, i.e. on a
 * line that never runs. So these tests run the real tail of the script against
 * a fake `systemctl` that records every invocation and, for `nanoclaw-v2`,
 * SIGKILLs its caller the way systemd's default `control-group` KillMode does
 * (a detached launch changes the deploy's process group but not its cgroup).
 * Anything on the far side
 * of that restart is therefore unreachable in the harness too.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, spawnSync, type SpawnSyncReturns } from 'child_process';
import { fileURLToPath } from 'url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { scaledTimeout } from './test-timeout-scale.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = fs.readFileSync(path.join(root, 'scripts', 'deploy.sh'), 'utf-8');

/** Pull a top-level shell function out of deploy.sh by name. */
function shellFunction(name: string): string {
  const body = script.match(new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}$`, 'm'))?.[0];
  expect(body, `deploy.sh no longer defines ${name}()`).toBeDefined();
  return body!;
}

/**
 * Everything from the planted-host-dir sweep — the last step before the restart
 * sequence, and a different concern from it — to the end of the file. The
 * anchor sits ABOVE the sibling-restart block and stays above it however that
 * block or the crash-guard manifest is moved, so a mutation that relocates the
 * restarts below the nanoclaw-v2 handoff still lands inside this slice, and is
 * then caught by the SIGKILL.
 */
function deployTail(): string {
  const anchor = script.indexOf('write_status "running" "planted host-dir sweep" ""');
  expect(anchor, 'planted host-dir sweep anchor missing from deploy.sh').toBeGreaterThan(0);
  return script.slice(anchor);
}

interface FakeUnit {
  id: string;
  type: string;
  workingDirectory: string;
  active: boolean;
}

interface Harness {
  dir: string;
  bin: string;
  unitsFile: string;
  callsFile: string;
  repoRoot: string;
}

let harness: Harness;

/**
 * A `systemctl` that answers from a unit table, plus a `sudo` that just execs
 * its arguments so the stub is what `sudo systemctl restart X` reaches.
 *
 * KILL_ON models the real thing: `systemctl restart nanoclaw-v2` tears down the
 * cgroup the deploy script lives in. `sudo` is exec'd, not forked, so the
 * stub's PPID is the script shell itself.
 */
function writeFakes(bin: string, unitsFile: string, callsFile: string): void {
  fs.writeFileSync(path.join(bin, 'sudo'), '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
  // The slice opens with the planted-host-dir sweep (`pnpm exec tsx ...`),
  // which is somebody else's gate and already has its own tests.
  fs.writeFileSync(path.join(bin, 'pnpm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(
    path.join(bin, 'systemctl'),
    [
      '#!/bin/sh',
      `echo "$*" >> "${callsFile}"`,
      '[ -n "$SYSTEMCTL_BROKEN" ] && exit 1',
      'sub="$1"; shift',
      'case "$sub" in',
      '  list-units)',
      // The flag is the protection, so the double has to honour it: with
      // --state=active only active units are listed, without it (--all) every
      // loaded unit is. A fake that always filters would let the flag be
      // deleted and still pass.
      '    only_active=0',
      '    for arg in "$@"; do',
      '      [ "$arg" = "--state=active" ] && only_active=1',
      '    done',
      '    while IFS="|" read -r id type wd act; do',
      '      [ "$only_active" = 1 ] && [ "$act" != "1" ] && continue',
      '      if [ "$act" = "1" ]; then s="active running"; else s="inactive dead"; fi',
      '      printf "%s loaded %s Fake unit\\n" "$id" "$s"',
      `    done < "${unitsFile}"`,
      '    ;;',
      '  show)',
      '    first=1',
      '    for arg in "$@"; do',
      '      case "$arg" in --*) continue ;; esac',
      '      while IFS="|" read -r id type wd act; do',
      '        [ "$id" = "$arg" ] || continue',
      '        [ "$first" = 1 ] || printf "\\n"',
      '        first=0',
      // Deliberately not alphabetical, and Id in the middle: systemctl does not
      // promise an order, so the parser must key on the property name.
      '        printf "Type=%s\\nWorkingDirectory=%s\\nId=%s\\nEnvironment=\\n" "$type" "$wd" "$id"',
      `      done < "${unitsFile}"`,
      '    done',
      '    ;;',
      '  is-active)',
      '    for arg in "$@"; do',
      '      case "$arg" in --*) continue ;; esac',
      '      while IFS="|" read -r id type wd act; do',
      '        [ "$id" = "$arg" ] || continue',
      '        [ "$act" = "1" ] && exit 0',
      `      done < "${unitsFile}"`,
      '    done',
      '    exit 1',
      '    ;;',
      '  restart)',
      '    [ "$1" = "$KILL_ON" ] && kill -KILL "$PPID"',
      '    [ "$1" = "$FAIL_UNIT" ] && exit 1',
      '    ;;',
      'esac',
      'exit 0',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
}

function writeUnits(units: FakeUnit[]): void {
  fs.writeFileSync(
    harness.unitsFile,
    `${units.map((u) => `${u.id}|${u.type}|${u.workingDirectory}|${u.active ? 1 : 0}`).join('\n')}\n`,
  );
}

function runProbe(body: string, env: Record<string, string> = {}): SpawnSyncReturns<string> {
  const probe = path.join(harness.dir, 'probe.sh');
  fs.writeFileSync(probe, body);
  return spawnSync('bash', [probe], {
    cwd: harness.dir,
    env: { ...process.env, PATH: `${harness.bin}:${process.env.PATH}`, ...env },
    encoding: 'utf8',
  });
}

function runProbeBounded(
  body: string,
  env: Record<string, string>,
  timeoutMs: number,
): Promise<{ status: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  const probe = path.join(harness.dir, 'probe.sh');
  fs.writeFileSync(probe, body);
  return new Promise((resolve, reject) => {
    const child = spawn('bash', [probe], {
      cwd: harness.dir,
      env: { ...process.env, PATH: `${harness.bin}:${process.env.PATH}`, ...env },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err;
        }
      }
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr, timedOut });
    });
  });
}

function calls(): string[] {
  if (!fs.existsSync(harness.callsFile)) return [];
  return fs.readFileSync(harness.callsFile, 'utf-8').split('\n').filter(Boolean);
}

function restartCalls(): string[] {
  return calls()
    .filter((line) => line.startsWith('restart '))
    .map((line) => line.slice('restart '.length));
}

function status(): { status?: string; step?: string; error?: string } {
  return JSON.parse(fs.readFileSync(path.join(harness.dir, 'status.json'), 'utf-8')) as {
    status?: string;
    step?: string;
    error?: string;
  };
}

/** The crash-guard manifest onward, with the pieces the slice reads set up. */
function tailProbe(): string {
  return [
    '#!/usr/bin/env bash',
    `REPO_ROOT="${harness.repoRoot}"`,
    `STATUS_FILE="${path.join(harness.dir, 'status.json')}"`,
    `LOG="${path.join(harness.dir, 'deploy.log')}"`,
    // Overridable so a test can drive the manifest encoder's refusal path.
    'PRE_COMMIT="${PROBE_PRE_COMMIT:-0000000000000000000000000000000000000000}"',
    'IMAGE_SAVED_BASE=""',
    'MIGRATION_CHANGES=""',
    'RESTART_ATTEMPTED_UNITS=""',
    'COMMIT_RESTORED=0',
    'DEPLOY_HANDOFF=0',
    // Stands in for restore_before_restart: what the rollback would have to put
    // back is whatever this variable holds when the script leaves.
    `trap 'printf "%s" "$RESTART_ATTEMPTED_UNITS" > "${path.join(harness.dir, 'attempted')}"' EXIT`,
    shellFunction('write_status'),
    shellFunction('long_running_repo_units'),
    deployTail(),
    '',
  ].join('\n');
}

function attempted(): string[] {
  if (!fs.existsSync(path.join(harness.dir, 'attempted'))) return [];
  return fs.readFileSync(path.join(harness.dir, 'attempted'), 'utf-8').split(' ').filter(Boolean);
}

const THIS_HOST: FakeUnit[] = [
  { id: 'nanoclaw-v2.service', type: 'simple', workingDirectory: '/srv/checkout', active: true },
  { id: 'nanoclaw-codex-sync.service', type: 'simple', workingDirectory: '/srv/checkout', active: true },
  // oneshot: re-executed per timer fire, so it always has current code.
  { id: 'nanoclaw-storage-gc.service', type: 'oneshot', workingDirectory: '/srv/checkout', active: true },
  // Type=simple but not this checkout's code (this host really has one:
  // nanoclaw-container-limits.service -> /usr/local/sbin).
  { id: 'nanoclaw-container-limits.service', type: 'simple', workingDirectory: '', active: true },
  { id: 'sshd.service', type: 'notify', workingDirectory: '/', active: true },
];

beforeEach(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-siblings-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  harness = {
    dir,
    bin,
    unitsFile: path.join(dir, 'units'),
    callsFile: path.join(dir, 'calls'),
    repoRoot: '/srv/checkout',
  };
  // The slice runs `node scripts/write-deploy-json.mjs` by its
  // relative path, the way deploy.sh does from the repo root, while `data/` and
  // the logs have to land in the sandbox. Link the real scripts/ in rather than
  // copying a stand-in — a fake encoder here would test nothing.
  fs.symlinkSync(path.join(root, 'scripts'), path.join(dir, 'scripts'), 'dir');
  writeFakes(bin, harness.unitsFile, harness.callsFile);
  writeUnits(THIS_HOST);
});

afterEach(() => {
  fs.rmSync(harness.dir, { recursive: true, force: true });
});

describe('deploy long-running-service discovery', () => {
  function discover(units: FakeUnit[], env: Record<string, string> = {}): SpawnSyncReturns<string> {
    writeUnits(units);
    return runProbe(
      [
        '#!/usr/bin/env bash',
        `REPO_ROOT="${harness.repoRoot}"`,
        shellFunction('long_running_repo_units'),
        'if long_running_repo_units; then echo "rc=0"; else echo "rc=$?"; fi',
        '',
      ].join('\n'),
      env,
    );
  }

  it('finds every active non-oneshot unit rooted in this checkout, and nothing else', () => {
    const out = discover(THIS_HOST).stdout.trim().split('\n');
    expect(out).toEqual(['nanoclaw-v2.service', 'nanoclaw-codex-sync.service', 'rc=0']);
  });

  it('is not a list of names — a future watcher is found without editing deploy.sh', () => {
    // Not `Type=simple`, not `nanoclaw-`-prefixed, and its WorkingDirectory
    // carries systemd's optional `-` prefix. All three are shapes a hardcoded
    // second unit name, a `simple`-only filter or a naive parse would miss.
    const out = discover([
      ...THIS_HOST,
      { id: 'quota-daemon.service', type: 'notify', workingDirectory: '-/srv/checkout', active: true },
    ])
      .stdout.trim()
      .split('\n');
    expect(out).toContain('quota-daemon.service');
  });

  it('never starts a unit the operator has stopped or disabled', () => {
    const out = discover([
      ...THIS_HOST,
      { id: 'nanoclaw-parked.service', type: 'simple', workingDirectory: '/srv/checkout', active: false },
    ]).stdout;
    expect(out).not.toContain('nanoclaw-parked.service');
  });

  it('answers "could not look" with a non-zero exit, never with an empty list', () => {
    const broken = discover(THIS_HOST, { SYSTEMCTL_BROKEN: '1' });
    expect(broken.stdout.trim()).toBe('rc=1');
  });
});

/**
 * The shell's in-memory unit list dies with the `systemctl restart nanoclaw-v2`
 * that kills the script, so the post-handoff crash rollback
 * (src/deploy-crash-guard.ts `performRollback`) cannot read it. The manifest
 * carries it across. These tests pin the producing half of that contract;
 * src/deploy-crash-guard.test.ts pins the consuming half.
 */
describe('deploy records what it restarted for the crash guard', () => {
  function manifest(): { restartedUnits?: unknown } | null {
    const file = path.join(harness.dir, 'data', 'deploy-rollback.json');
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf-8')) as { restartedUnits?: unknown };
  }

  it('lists the units it restarted, as valid JSON', () => {
    runProbe(tailProbe(), { KILL_ON: 'nanoclaw-v2' });
    expect(manifest()?.restartedUnits).toEqual(['nanoclaw-codex-sync.service']);
  });

  it('emits an empty list, not an absent field, on a sibling-free host', () => {
    // Absent means "written by a deploy.sh that predates this"; `[]` means
    // "this deploy looked and found none". The guard reports them differently.
    writeUnits(THIS_HOST.filter((u) => u.id !== 'nanoclaw-codex-sync.service'));
    runProbe(tailProbe(), { KILL_ON: 'nanoclaw-v2' });
    expect(manifest()?.restartedUnits).toEqual([]);
  });

  it('survives a systemd-escaped unit id end to end (r2 [high] regression)', () => {
    // systemd escapes any byte a unit id may not carry literally as `\xNN`, so
    // a legitimate unit puts a BACKSLASH in the list. The old printf template
    // wrote it raw, the manifest stopped being JSON, and the guard's readJson
    // answered null on the next boot — losing automatic rollback for the host
    // and every sibling, silently, on a crashing deploy. The encoder's own
    // cases (quote, tab) are in scripts/write-deploy-json.test.ts;
    // this one proves the value reaches it intact through discovery, the
    // restart loop and the environment.
    const escaped = 'nanoclaw-worker@blue\\x2dgreen.service';
    writeUnits([...THIS_HOST, { id: escaped, type: 'simple', workingDirectory: '/srv/checkout', active: true }]);
    runProbe(tailProbe(), { KILL_ON: 'nanoclaw-v2' });
    // Parses at all — this is the assertion the defect broke.
    expect(manifest()?.restartedUnits).toEqual(['nanoclaw-codex-sync.service', escaped]);
    expect(restartCalls()).toEqual(['nanoclaw-codex-sync.service', escaped, 'nanoclaw-v2']);
  });

  it('arms no rollback point at all when a sibling restart failed', () => {
    // The manifest is written after the loop, so a deploy whose siblings did
    // not come back can never hand the crash guard a list it cannot trust.
    const run = runProbe(tailProbe(), { KILL_ON: 'nanoclaw-v2', FAIL_UNIT: 'nanoclaw-codex-sync.service' });
    expect(run.status).toBe(1);
    expect(manifest()).toBeNull();
  });

  it('refuses the handoff when the manifest cannot be written', () => {
    // A manifest that cannot be produced is the same silent loss the encoder
    // exists to prevent, one step earlier: deploying with no rollback point
    // while reporting ok. Fail here, where the trap still restores.
    const run = runProbe(tailProbe(), { KILL_ON: 'nanoclaw-v2', PROBE_PRE_COMMIT: 'not-a-sha' });
    expect(run.status).toBe(1);
    expect(run.signal).toBeNull();
    expect(manifest()).toBeNull();
    expect(fs.existsSync(path.join(harness.dir, 'data', 'deploy-rollback.json.tmp'))).toBe(false);
    expect(status()).toMatchObject({ status: 'failed', step: 'crash guard manifest' });
    // Never reached the host restart.
    expect(restartCalls()).not.toContain('nanoclaw-v2');
  });
});

describe('deploy restarts every long-running service before the handoff', () => {
  it('restarts the siblings on the reachable side of the script-killing restart', () => {
    const run = runProbe(tailProbe(), { KILL_ON: 'nanoclaw-v2' });
    // The fake killed the script exactly where systemd would, which is the
    // whole point: if the sibling restart moved below that line, the recorded
    // calls would stop at nanoclaw-v2 and this assertion would fail.
    expect(run.signal).toBe('SIGKILL');
    expect(restartCalls()).toEqual(['nanoclaw-codex-sync.service', 'nanoclaw-v2']);
    expect(status()).toMatchObject({ status: 'ok', step: 'done' });
  });

  it('deploys normally on a host that has no sibling services', () => {
    // A fork/upstream install never installs scripts/nanoclaw-codex-sync.service
    // (setup/service.ts:409-434 writes only the main unit). "No siblings" is a
    // legitimate answer and must not be read as a broken enumeration.
    writeUnits(THIS_HOST.filter((u) => u.id !== 'nanoclaw-codex-sync.service'));
    const run = runProbe(tailProbe(), { KILL_ON: 'nanoclaw-v2' });
    expect(run.signal).toBe('SIGKILL');
    expect(restartCalls()).toEqual(['nanoclaw-v2']);
    expect(status()).toMatchObject({ status: 'ok' });
  });

  it('reports failed, names the unit and never restarts the host when a sibling restart fails', () => {
    const run = runProbe(tailProbe(), { KILL_ON: 'nanoclaw-v2', FAIL_UNIT: 'nanoclaw-codex-sync.service' });
    expect(run.status).toBe(1);
    expect(run.signal).toBeNull();
    expect(restartCalls()).toEqual(['nanoclaw-codex-sync.service']);
    const s = status();
    expect(s.status).toBe('failed');
    expect(s.step).toBe('sibling service restart');
    expect(s.error).toContain('nanoclaw-codex-sync.service');
    // Recorded BEFORE the attempt, so the unit whose restart failed — the one
    // now in an unknown state — is exactly the one the rollback puts back.
    expect(attempted()).toEqual(['nanoclaw-codex-sync.service']);
  });

  it('keeps the operator-facing status parsable when the failing unit id carries a metacharacter', () => {
    // r3: the manifest got the encoder, `write_status` did not, so the failure
    // that names the unit still pasted it into a JSON template. This file is
    // what the announcer and the health alert read — a malformed one turns a
    // reported failure into silence at the moment somebody needed to hear it.
    const escaped = 'nanoclaw-worker@blue\\x2dgreen.service';
    writeUnits([...THIS_HOST, { id: escaped, type: 'simple', workingDirectory: '/srv/checkout', active: true }]);
    const run = runProbe(tailProbe(), { KILL_ON: 'nanoclaw-v2', FAIL_UNIT: escaped });
    expect(run.status).toBe(1);
    const raw = fs.readFileSync(path.join(harness.dir, 'status.json'), 'utf-8');
    expect(() => JSON.parse(raw), `deploy-status.json is not JSON: ${raw}`).not.toThrow();
    // And it is the real message, not the encoder fallback's placeholder.
    expect(status()).toMatchObject({ status: 'failed', step: 'sibling service restart' });
    expect(status().error).toContain(escaped);
  });

  it('refuses the deploy when the enumeration loses its own control unit', () => {
    // nanoclaw-v2 is running but the discovery cannot see it — a REPO_ROOT that
    // does not match the unit byte for byte, a moved `systemctl show` shape. The
    // same empty answer a sibling-free host gives, so the control is the only
    // thing that tells them apart.
    writeUnits(
      THIS_HOST.map((u) => (u.id === 'nanoclaw-v2.service' ? { ...u, workingDirectory: '/srv/checkout/' } : u)),
    );
    const run = runProbe(tailProbe(), { KILL_ON: 'nanoclaw-v2' });
    expect(run.status).toBe(1);
    expect(restartCalls()).toEqual([]);
    expect(status()).toMatchObject({ status: 'failed', step: 'sibling service restart' });
    expect(status().error).toContain('nanoclaw-v2.service');
  });

  it('refuses the deploy when systemctl cannot be read at all', () => {
    const run = runProbe(tailProbe(), { KILL_ON: 'nanoclaw-v2', SYSTEMCTL_BROKEN: '1' });
    expect(run.status).toBe(1);
    expect(restartCalls()).toEqual([]);
    expect(status()).toMatchObject({ status: 'failed', step: 'sibling service restart' });
    expect(status().error).toContain('enumerate');
  });
});

/**
 * `write_status` is the reporter of last resort. Routing it through an encoder
 * is what stops a unit id with a backslash from producing an unreadable
 * deploy-status.json — but if it DEPENDED on that encoder being runnable, a
 * failure that is node being unrunnable would report nothing at all, which is
 * the same silence by another route. So it falls back, and the fallback is
 * exercised rather than assumed.
 */
describe('deploy status survives an encoder that cannot run', () => {
  function statusProbe(status: string): string {
    // No scripts/ in this probe's cwd, so `node scripts/write-deploy-json.mjs`
    // cannot resolve — the shape of "the encoder is not available".
    fs.rmSync(path.join(harness.dir, 'scripts'));
    return [
      '#!/usr/bin/env bash',
      `STATUS_FILE="${path.join(harness.dir, 'status.json')}"`,
      `LOG="${path.join(harness.dir, 'deploy.log')}"`,
      shellFunction('write_status'),
      `write_status "${status}" "install" 'pnpm "install" failed\\'`,
      '',
    ].join('\n');
  }

  it('still writes valid JSON, naming the log that has the detail', () => {
    runProbe(statusProbe('failed'));
    const raw = fs.readFileSync(path.join(harness.dir, 'status.json'), 'utf-8');
    expect(() => JSON.parse(raw), `fallback status is not JSON: ${raw}`).not.toThrow();
    expect(status()).toMatchObject({ status: 'failed', step: 'encoder' });
    expect(status().error).toContain('logs/deploy.log');
  });

  it('does not turn a running or ok deploy into a failure', () => {
    // The announcer branches on `status`; a fallback that reported `failed`
    // for every write would invent an outage out of an encoder problem.
    for (const value of ['ok', 'running']) {
      fs.rmSync(path.join(harness.dir, 'status.json'), { force: true });
      runProbe(statusProbe(value));
      expect(status().status, value).toBe(value);
      fs.symlinkSync(path.join(root, 'scripts'), path.join(harness.dir, 'scripts'), 'dir');
    }
  });
});

describe('deploy rollback puts restarted siblings back on the restored build', () => {
  function rollbackProbe(porcelain: string): string {
    // `git`: `status --porcelain` answers $PORCELAIN, `reset --hard` succeeds.
    fs.writeFileSync(
      path.join(harness.bin, 'git'),
      '#!/bin/sh\nif [ "$1" = "status" ]; then printf "%s" "$PORCELAIN"; fi\nexit 0\n',
      { mode: 0o755 },
    );
    return [
      '#!/usr/bin/env bash',
      `STATUS_FILE="${path.join(harness.dir, 'status.json')}"`,
      `LOG="${path.join(harness.dir, 'deploy.log')}"`,
      'PRE_COMMIT="0000000000000000000000000000000000000000"',
      'IMAGE_SAVED_BASE=""',
      'ROLLBACK_READY=1',
      'DEPLOY_HANDOFF=0',
      'COMMIT_RESTORED=0',
      'RESTART_ATTEMPTED_UNITS="nanoclaw-codex-sync.service "',
      `PORCELAIN='${porcelain}'`,
      'export PORCELAIN',
      shellFunction('tracked_changes'),
      shellFunction('restore_before_restart'),
      'false',
      'restore_before_restart',
      '',
    ].join('\n');
  }

  it('restarts them back after the commit reset', () => {
    // Rolling the checkout back without this leaves the sibling resident on the
    // code the rollback just removed — the same class, mirrored.
    const run = runProbe(rollbackProbe(''));
    expect(run.status).toBe(1);
    expect(restartCalls()).toEqual(['nanoclaw-codex-sync.service']);
  });

  it('leaves them alone when the reset was skipped to preserve tracked changes', () => {
    // No reset means the checkout is still at the new commit, which is what the
    // sibling is already running; restarting it would change nothing.
    const run = runProbe(rollbackProbe(' M src/foo.ts'));
    expect(run.status).toBe(1);
    expect(restartCalls()).toEqual([]);
  });
});

describe('deploy resolves and restores custom CONTAINER_IMAGE from config', () => {
  it('parses CONTAINER_IMAGE ref, snapshot base, tag, and a distinct backup tag including :pre-deploy collisions', () => {
    const distDir = path.join(harness.dir, 'dist');
    fs.mkdirSync(distDir, { recursive: true });
    const probe = ['#!/usr/bin/env bash', shellFunction('resolve_spawn_image'), 'resolve_spawn_image', ''].join('\n');

    const cases: Array<[image: string, base: string, expected: [string, string, string, string, string]]> = [
      [
        'registry:5000/org/agent:custom-v2',
        'nanoclaw-agent',
        [
          'registry:5000/org/agent:custom-v2',
          'registry:5000/org/agent',
          'custom-v2',
          'registry:5000/org/agent:pre-deploy',
          'registry:5000/org/agent:deploy-candidate',
        ],
      ],
      [
        'registry:5000/org/agent',
        'nanoclaw-agent',
        [
          'registry:5000/org/agent',
          'registry:5000/org/agent',
          'latest',
          'registry:5000/org/agent:pre-deploy',
          'registry:5000/org/agent:deploy-candidate',
        ],
      ],
      [
        'custom-base:latest',
        'custom-base',
        ['custom-base:latest', 'custom-base', 'latest', 'custom-base:pre-deploy', 'custom-base:deploy-candidate'],
      ],
      [
        'example-agent:pre-deploy',
        'example-agent',
        [
          'example-agent:pre-deploy',
          'example-agent',
          'pre-deploy',
          'example-agent:pre-deploy-backup',
          'example-agent:deploy-candidate',
        ],
      ],
      [
        'example-agent:deploy-candidate',
        'example-agent',
        [
          'example-agent:deploy-candidate',
          'example-agent',
          'deploy-candidate',
          'example-agent:pre-deploy',
          'example-agent:deploy-candidate-next',
        ],
      ],
    ];
    for (const [image, base, expected] of cases) {
      fs.writeFileSync(
        path.join(distDir, 'config.js'),
        `export const CONTAINER_IMAGE = ${JSON.stringify(image)};\nexport const CONTAINER_IMAGE_BASE = ${JSON.stringify(base)};\n`,
      );
      const out = runProbe(probe, { CONTAINER_IMAGE: '', CONTAINER_IMAGE_BASE: '' });
      expect(out.status, out.stderr).toBe(0);
      expect(out.stdout.trimEnd().split('\t')).toEqual(expected);
      expect(new Set([expected[0], expected[3], expected[4]]).size).toBe(3);
    }
  });

  it('fails closed when ambient shell CONTAINER_IMAGE or CONTAINER_IMAGE_BASE disagrees with .env/service', () => {
    const distDir = path.join(harness.dir, 'dist');
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(
      path.join(harness.dir, '.env'),
      'CONTAINER_IMAGE=example-agent:prod\nCONTAINER_IMAGE_BASE=example-agent\n',
    );
    fs.writeFileSync(
      path.join(distDir, 'config.js'),
      [
        'import fs from "node:fs";',
        'const env = Object.fromEntries(fs.readFileSync(".env", "utf8").trim().split("\\n").map((l) => l.split("=")));',
        'export const CONTAINER_IMAGE_BASE = env.CONTAINER_IMAGE_BASE || "default-base";',
        'export const CONTAINER_IMAGE = env.CONTAINER_IMAGE || `${CONTAINER_IMAGE_BASE}:latest`;',
        '',
      ].join('\n'),
    );
    const probe = ['#!/usr/bin/env bash', shellFunction('resolve_spawn_image'), 'resolve_spawn_image', ''].join('\n');

    const clean = runProbe(probe, { CONTAINER_IMAGE: '', CONTAINER_IMAGE_BASE: '' });
    expect(clean.status, clean.stderr).toBe(0);
    expect(clean.stdout.trimEnd().split('\t')).toEqual([
      'example-agent:prod',
      'example-agent',
      'prod',
      'example-agent:pre-deploy',
      'example-agent:deploy-candidate',
    ]);

    const matching = runProbe(probe, {
      CONTAINER_IMAGE: 'example-agent:prod',
      CONTAINER_IMAGE_BASE: 'example-agent',
    });
    expect(matching.status, matching.stderr).toBe(0);

    const mismatchImage = runProbe(probe, {
      CONTAINER_IMAGE: 'example-agent:shell-override',
      CONTAINER_IMAGE_BASE: '',
    });
    expect(mismatchImage.status).toBe(1);
    expect(mismatchImage.stderr).toContain('ambient CONTAINER_IMAGE');
    expect(mismatchImage.stderr).toContain('example-agent:prod');

    const mismatchBase = runProbe(probe, {
      CONTAINER_IMAGE: '',
      CONTAINER_IMAGE_BASE: 'shell-only-base',
    });
    expect(mismatchBase.status).toBe(1);
    expect(mismatchBase.stderr).toContain('ambient CONTAINER_IMAGE_BASE');
  });

  it(
    'resolves CONTAINER_IMAGE from .env only and fails closed before calling docker when any systemd unit source mentions CONTAINER_IMAGE, is non-regular/invalid, or disagrees with ambient env',
    async () => {
      const distDir = path.join(harness.dir, 'dist');
      fs.mkdirSync(distDir, { recursive: true });
      const dotenvPath = path.join(harness.dir, '.env');
      const defaultDotenv = 'CONTAINER_IMAGE=example-agent:from-dotenv\nCONTAINER_IMAGE_BASE=example-agent\n';
      fs.writeFileSync(dotenvPath, defaultDotenv);
      fs.writeFileSync(
        path.join(distDir, 'config.js'),
        [
          'import fs from "node:fs";',
          'const env = Object.fromEntries(fs.readFileSync(".env", "utf8").trim().split("\\n").map((l) => l.split("=")));',
          'export const CONTAINER_IMAGE_BASE = env.CONTAINER_IMAGE_BASE || "default-base";',
          'export const CONTAINER_IMAGE = env.CONTAINER_IMAGE || `${CONTAINER_IMAGE_BASE}:latest`;',
          '',
        ].join('\n'),
      );
      const systemdPropsFile = path.join(harness.dir, 'systemd-props');
      fs.writeFileSync(
        path.join(harness.bin, 'systemctl'),
        [
          `#!${process.execPath}`,
          'const fs = require("node:fs");',
          'if (process.env.SYSTEMCTL_BROKEN) process.exit(1);',
          'const props = new Set(',
          '  process.argv.slice(2).filter((a) => a.startsWith("--property=")).map((a) => a.slice("--property=".length)),',
          ');',
          `const raw = fs.readFileSync(${JSON.stringify(systemdPropsFile)});`,
          'let start = 0;',
          'while (start < raw.length) {',
          '  let end = raw.indexOf(0x0a, start);',
          '  if (end === -1) end = raw.length;',
          '  const line = raw.subarray(start, end);',
          '  const eq = line.indexOf(0x3d);',
          '  if (eq > 0 && props.has(line.subarray(0, eq).toString("utf8"))) {',
          '    process.stdout.write(line);',
          '    process.stdout.write("\\n");',
          '  }',
          '  start = end + 1;',
          '}',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      const dockerCallsFile = path.join(harness.dir, 'docker-calls-systemd');
      fs.writeFileSync(path.join(harness.bin, 'docker'), `#!/bin/sh\necho "$*" >> "${dockerCallsFile}"\nexit 0\n`, {
        mode: 0o755,
      });
      const resolveBlockStart = script.indexOf('resolve_spawn_image() {');
      const imageCommitLine = script.match(/^IMAGE_COMMIT=\$\(docker inspect "\$SPAWN_IMAGE".*$/m)?.[0];
      expect(resolveBlockStart, 'resolve_spawn_image missing from deploy.sh').toBeGreaterThan(0);
      expect(imageCommitLine, 'IMAGE_COMMIT docker inspect call missing from deploy.sh').toBeDefined();
      const resolveBlockEnd = script.indexOf(imageCommitLine!, resolveBlockStart) + imageCommitLine!.length;
      const productionResolveAndInspect = script.slice(resolveBlockStart, resolveBlockEnd);
      const resolveLogFile = path.join(harness.dir, 'resolve-deploy.log');
      const probe = [
        '#!/usr/bin/env bash',
        `LOG="${resolveLogFile}"`,
        ': > "$LOG"',
        'trap \'[ -f "$LOG" ] && cat "$LOG" >&2\' EXIT',
        'write_status() { printf "STATUS:%s:%s:%s\\n" "$1" "$2" "$3" >&2; }',
        productionResolveAndInspect,
        'printf "%s\\t%s\\t%s\\t%s\\n" "$SPAWN_IMAGE" "$SPAWN_IMAGE_BASE" "$SPAWN_TAG" "$SPAWN_BACKUP_IMAGE"',
        '',
      ].join('\n');
      const unitErr = 'set CONTAINER_IMAGE in .env, not in the systemd unit';

      const envDir = path.join(harness.dir, 'env-files');
      const spacedDir = path.join(envDir, 'my env dir');
      fs.mkdirSync(spacedDir, { recursive: true });
      const unrelatedFile = path.join(spacedDir, 'unrelated.env');
      fs.writeFileSync(unrelatedFile, "# comment\n; semicolon comment\n\nNO_EQUALS_LINE\nNOTES=don't retry\nOTHER=1\n");
      const missingOptional = path.join(envDir, 'does-not-exist.env');
      fs.writeFileSync(
        systemdPropsFile,
        [
          'Environment=HOME=/srv',
          'PassEnvironment=LANG',
          'UnsetEnvironment=DEBUG',
          `EnvironmentFiles=${unrelatedFile} (ignore_errors=no)`,
          `EnvironmentFiles=${missingOptional} (ignore_errors=yes)`,
          `EnvironmentFiles=${spacedDir} (ignore_errors=yes)`,
          '',
        ].join('\n'),
      );
      const cleanDotenv = runProbe(probe, { CONTAINER_IMAGE: '', CONTAINER_IMAGE_BASE: '' });
      expect(cleanDotenv.status, cleanDotenv.stderr).toBe(0);
      expect(cleanDotenv.stdout.trimEnd().split('\t')).toEqual([
        'example-agent:from-dotenv',
        'example-agent',
        'from-dotenv',
        'example-agent:pre-deploy',
      ]);
      expect(fs.readFileSync(dockerCallsFile, 'utf8')).toContain('inspect example-agent:from-dotenv');

      fs.rmSync(dockerCallsFile, { force: true });
      for (const unitProp of [
        'Environment=HOME=/srv CONTAINER_IMAGE=example-agent:from-unit\nEnvironmentFiles=\n',
        'Environment=HOME=/srv CONTAINER_IMAGE_BASE=example-agent\nEnvironmentFiles=\n',
        'Environment=HOME=/srv\nPassEnvironment=CONTAINER_IMAGE\nEnvironmentFiles=\n',
        'Environment=HOME=/srv\nUnsetEnvironment=CONTAINER_IMAGE\nEnvironmentFiles=\n',
      ]) {
        fs.writeFileSync(systemdPropsFile, unitProp);
        const res = runProbe(probe, { CONTAINER_IMAGE: '', CONTAINER_IMAGE_BASE: '' });
        expect(res.status).toBe(1);
        expect(res.stderr).toContain(unitErr);
        expect(fs.existsSync(dockerCallsFile)).toBe(false);
      }

      for (const [name, content] of [
        ['plain-image.env', 'CONTAINER_IMAGE=example-agent:from-file\n'],
        ['bom-image.env', '\uFEFFCONTAINER_IMAGE=example-agent:from-file\n'],
        ['base-image.env', 'CONTAINER_IMAGE_BASE=example-agent\n'],
      ] as const) {
        const file = path.join(envDir, name);
        fs.writeFileSync(file, content, 'utf8');
        fs.writeFileSync(systemdPropsFile, `Environment=HOME=/srv\nEnvironmentFiles=${file} (ignore_errors=yes)\n`);
        const res = runProbe(probe, { CONTAINER_IMAGE: '', CONTAINER_IMAGE_BASE: '' });
        expect(res.status).toBe(1);
        expect(res.stderr).toContain(unitErr);
        expect(fs.existsSync(dockerCallsFile)).toBe(false);
      }

      const fifoPath = path.join(envDir, 'dynamic.fifo');
      const mkfifoRes = runProbe(`#!/usr/bin/env bash\nmkfifo "${fifoPath}"\n`);
      expect(mkfifoRes.status, mkfifoRes.stderr).toBe(0);
      fs.writeFileSync(systemdPropsFile, `Environment=HOME=/srv\nEnvironmentFiles=${fifoPath} (ignore_errors=yes)\n`);
      const fifoRefused = await runProbeBounded(probe, { CONTAINER_IMAGE: '', CONTAINER_IMAGE_BASE: '' }, 5_000);
      expect(fifoRefused.timedOut).toBe(false);
      expect(fifoRefused.status).toBe(1);
      expect(fifoRefused.stderr).toContain(unitErr);
      expect(fs.existsSync(dockerCallsFile)).toBe(false);

      fs.writeFileSync(
        systemdPropsFile,
        `Environment=HOME=/srv\nEnvironmentFiles=${missingOptional} (ignore_errors=no)\n`,
      );
      const missingRequired = runProbe(probe, { CONTAINER_IMAGE: '', CONTAINER_IMAGE_BASE: '' });
      expect(missingRequired.status).toBe(1);
      expect(missingRequired.stderr).toContain('cannot read systemd EnvironmentFile');
      expect(fs.existsSync(dockerCallsFile)).toBe(false);

      fs.writeFileSync(systemdPropsFile, `Environment=HOME=/srv\nEnvironmentFiles=${spacedDir} (ignore_errors=no)\n`);
      const requiredDirRefused = runProbe(probe, { CONTAINER_IMAGE: '', CONTAINER_IMAGE_BASE: '' });
      expect(requiredDirRefused.status).toBe(1);
      expect(requiredDirRefused.stderr).toContain('not a regular file');
      expect(fs.existsSync(dockerCallsFile)).toBe(false);

      const requiredNulFile = path.join(envDir, 'required-nul.env');
      fs.writeFileSync(requiredNulFile, Buffer.from('OTHER=ok\0tail\n', 'latin1'));
      fs.writeFileSync(
        systemdPropsFile,
        `Environment=HOME=/srv\nEnvironmentFiles=${requiredNulFile} (ignore_errors=no)\n`,
      );
      const requiredNulRefused = runProbe(probe, { CONTAINER_IMAGE: '', CONTAINER_IMAGE_BASE: '' });
      expect(requiredNulRefused.status).toBe(1);
      expect(requiredNulRefused.stderr).toContain('NUL');
      expect(fs.existsSync(dockerCallsFile)).toBe(false);

      const requiredBadUtf8File = path.join(envDir, 'required-bad-utf8.env');
      fs.writeFileSync(requiredBadUtf8File, Buffer.from([0x4f, 0x54, 0x48, 0x45, 0x52, 0x3d, 0xff, 0xfe, 0x0a]));
      fs.writeFileSync(
        systemdPropsFile,
        `Environment=HOME=/srv\nEnvironmentFiles=${requiredBadUtf8File} (ignore_errors=no)\n`,
      );
      const requiredBadUtf8Refused = runProbe(probe, { CONTAINER_IMAGE: '', CONTAINER_IMAGE_BASE: '' });
      expect(requiredBadUtf8Refused.status).toBe(1);
      expect(requiredBadUtf8Refused.stderr).toContain('invalid UTF-8');
      expect(fs.existsSync(dockerCallsFile)).toBe(false);

      fs.writeFileSync(
        systemdPropsFile,
        `Environment=HOME=/srv\nEnvironmentFiles=${path.join(envDir, '*.env')} (ignore_errors=yes)\n`,
      );
      const wildcardRefused = runProbe(probe, { CONTAINER_IMAGE: '', CONTAINER_IMAGE_BASE: '' });
      expect(wildcardRefused.status).toBe(1);
      expect(wildcardRefused.stderr).toContain('wildcard EnvironmentFile');
      expect(fs.existsSync(dockerCallsFile)).toBe(false);

      fs.writeFileSync(systemdPropsFile, Buffer.from('Environment=HOME=/srv\0tail\nEnvironmentFiles=\n', 'latin1'));
      const literalNul = runProbe(probe, { CONTAINER_IMAGE: '', CONTAINER_IMAGE_BASE: '' });
      expect(literalNul.status).toBe(1);
      expect(literalNul.stderr).toContain('NUL');
      expect(fs.existsSync(dockerCallsFile)).toBe(false);

      fs.writeFileSync(systemdPropsFile, 'Environment=HOME=/srv\nEnvironmentFiles=\n');
      try {
        fs.writeFileSync(
          dotenvPath,
          'CONTAINER_IMAGE=example-agent@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\nCONTAINER_IMAGE_BASE=example-agent\n',
        );
        const digestRefused = runProbe(probe, { CONTAINER_IMAGE: '', CONTAINER_IMAGE_BASE: '' });
        expect(digestRefused.status).toBe(1);
        expect(digestRefused.stderr).toContain('digest-pinned CONTAINER_IMAGE');
        expect(digestRefused.stderr).toContain('repository:tag');
        expect(fs.existsSync(dockerCallsFile)).toBe(false);

        fs.writeFileSync(dotenvPath, 'CONTAINER_IMAGE=example-agent:from-dotenv\nCONTAINER_IMAGE_BASE=example base\n');
        const badDotenvBase = runProbe(probe, { CONTAINER_IMAGE: '', CONTAINER_IMAGE_BASE: '' });
        expect(badDotenvBase.status).toBe(1);
        expect(badDotenvBase.stderr).toContain('whitespace or control');
        expect(fs.existsSync(dockerCallsFile)).toBe(false);

        fs.writeFileSync(
          dotenvPath,
          'CONTAINER_IMAGE=example-agent:from-dotenv\nCONTAINER_IMAGE_BASE=example\x7fbase\n',
        );
        const delDotenvBase = runProbe(probe, { CONTAINER_IMAGE: '', CONTAINER_IMAGE_BASE: '' });
        expect(delDotenvBase.status).toBe(1);
        expect(delDotenvBase.stderr).toContain('whitespace or control');
        expect(fs.existsSync(dockerCallsFile)).toBe(false);
      } finally {
        fs.writeFileSync(dotenvPath, defaultDotenv);
      }

      const broken = runProbe(probe, { CONTAINER_IMAGE: '', CONTAINER_IMAGE_BASE: '', SYSTEMCTL_BROKEN: '1' });
      expect(broken.status).toBe(1);
      expect(broken.stderr).toContain('systemctl show failed');
      expect(fs.existsSync(dockerCallsFile)).toBe(false);

      fs.writeFileSync(systemdPropsFile, 'Environment=HOME=/srv\nEnvironmentFiles=\n');
      const ambientMismatch = runProbe(probe, {
        CONTAINER_IMAGE: 'example-agent:shell-override',
        CONTAINER_IMAGE_BASE: '',
      });
      expect(ambientMismatch.status).toBe(1);
      expect(ambientMismatch.stderr).toContain('ambient CONTAINER_IMAGE');
      expect(fs.existsSync(dockerCallsFile)).toBe(false);

      const noSystemctlBin = path.join(harness.dir, 'no-systemctl-bin');
      fs.mkdirSync(noSystemctlBin, { recursive: true });
      fs.symlinkSync(process.execPath, path.join(noSystemctlBin, 'node'));
      fs.writeFileSync(path.join(noSystemctlBin, 'docker'), `#!/bin/sh\necho "$*" >> "${dockerCallsFile}"\nexit 0\n`, {
        mode: 0o755,
      });
      const noSystemctl = runProbe(
        [
          '#!/usr/bin/env bash',
          `LOG="${resolveLogFile}"`,
          ': > "$LOG"',
          'trap \'[ -f "$LOG" ] && /bin/cat "$LOG" >&2\' EXIT',
          `export PATH="${noSystemctlBin}"`,
          'write_status() { printf "STATUS:%s:%s:%s\\n" "$1" "$2" "$3" >&2; }',
          productionResolveAndInspect,
          '',
        ].join('\n'),
        {
          CONTAINER_IMAGE: '',
          CONTAINER_IMAGE_BASE: '',
        },
      );
      expect(noSystemctl.status).toBe(1);
      expect(noSystemctl.stderr).toContain('systemctl not found');
      expect(fs.existsSync(dockerCallsFile)).toBe(false);
    },
    scaledTimeout(15_000),
  );

  it('records imageRef and imageBackupRef in deploy-rollback.json and retags IMAGE_SAVED_BACKUP_REF on rollback', () => {
    const probeWithImage = tailProbe().replace(
      'IMAGE_SAVED_BASE=""',
      'IMAGE_SAVED_BASE="example-agent"\nIMAGE_SAVED_REF="example-agent:pre-deploy"\nIMAGE_SAVED_BACKUP_REF="example-agent:pre-deploy-backup"',
    );
    runProbe(probeWithImage, { KILL_ON: 'nanoclaw-v2' });
    const saved = JSON.parse(fs.readFileSync(path.join(harness.dir, 'data', 'deploy-rollback.json'), 'utf-8')) as {
      imageBase?: string;
      imageRef?: string;
      imageBackupRef?: string;
    };
    expect(saved.imageBase).toBe('example-agent');
    expect(saved.imageRef).toBe('example-agent:pre-deploy');
    expect(saved.imageBackupRef).toBe('example-agent:pre-deploy-backup');

    const dockerCallsFile = path.join(harness.dir, 'docker-calls');
    fs.writeFileSync(path.join(harness.bin, 'docker'), `#!/bin/sh\necho "$*" >> "${dockerCallsFile}"\nexit 0\n`, {
      mode: 0o755,
    });
    fs.writeFileSync(path.join(harness.bin, 'git'), '#!/bin/sh\nif [ "$1" = "status" ]; then printf ""; fi\nexit 0\n', {
      mode: 0o755,
    });
    const run = runProbe(
      [
        '#!/usr/bin/env bash',
        `STATUS_FILE="${path.join(harness.dir, 'status.json')}"`,
        `LOG="${path.join(harness.dir, 'deploy.log')}"`,
        'PRE_COMMIT="0000000000000000000000000000000000000000"',
        'IMAGE_SAVED_BASE="example-agent"',
        'IMAGE_SAVED_REF="example-agent:pre-deploy"',
        'IMAGE_SAVED_BACKUP_REF="example-agent:pre-deploy-backup"',
        'SPAWN_CANDIDATE_IMAGE="example-agent:deploy-candidate"',
        'CANDIDATE_BUILT=1',
        'CANDIDATE_PROMOTED=0',
        'ROLLBACK_READY=1',
        'DEPLOY_HANDOFF=0',
        'COMMIT_RESTORED=0',
        'RESTART_ATTEMPTED_UNITS=""',
        shellFunction('tracked_changes'),
        shellFunction('demote_candidate_image'),
        shellFunction('restore_before_restart'),
        'false',
        'restore_before_restart',
        '',
      ].join('\n'),
    );
    expect(run.status).toBe(1);
    expect(fs.readFileSync(dockerCallsFile, 'utf-8').trim().split('\n')).toEqual([
      'tag example-agent:pre-deploy-backup example-agent:pre-deploy',
      'image rm example-agent:deploy-candidate',
    ]);
  });
});

describe('deploy builds its agent image under a candidate tag and promotes it right before the restart', () => {
  const CANDIDATE = 'example-agent:deploy-candidate';
  const LATEST = 'example-agent:latest';
  let ids: string;
  let calls: string;

  beforeEach(() => {
    ids = path.join(harness.dir, 'image-ids');
    calls = path.join(harness.dir, 'promotion-calls');
    fs.writeFileSync(
      ids,
      `${LATEST}=sha256:built\n${CANDIDATE}=sha256:built\nexample-agent:pre-deploy=sha256:running\n`,
    );
    fs.writeFileSync(
      path.join(harness.bin, 'docker'),
      [
        '#!/bin/sh',
        `echo "docker $*" >> "${calls}"`,
        'if [ "$1" = "tag" ]; then',
        `  id=$(grep "^$2=" "${ids}" | cut -d= -f2-)`,
        `  grep -v "^$3=" "${ids}" > "${ids}.tmp"; echo "$3=$id" >> "${ids}.tmp"; mv "${ids}.tmp" "${ids}"`,
        'fi',
        'exit 0',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(harness.bin, 'git'),
      `#!/bin/sh\n[ "$1" = "status" ] && exit 0\necho "git $*" >> "${calls}"\nexit 0\n`,
      { mode: 0o755 },
    );
    fs.mkdirSync(path.join(harness.dir, 'node_modules', '.bin'), { recursive: true });
    fs.writeFileSync(
      path.join(harness.dir, 'node_modules', '.bin', 'tsx'),
      `#!/bin/sh\necho "tsx $*" >> "${calls}"\n[ "$2" = "$TSX_FAIL_ON" ] && exit 1\nexit 0\n`,
      { mode: 0o755 },
    );
  });

  const promotionProbe = (then: string[]): string =>
    [
      '#!/usr/bin/env bash',
      `STATUS_FILE="${path.join(harness.dir, 'status.json')}"`,
      `LOG="${path.join(harness.dir, 'deploy.log')}"`,
      'PRE_COMMIT="0000000000000000000000000000000000000000"',
      `SPAWN_IMAGE="${LATEST}"`,
      `SPAWN_CANDIDATE_IMAGE="${CANDIDATE}"`,
      'IMAGE_SAVED_BASE="example-agent"',
      `IMAGE_SAVED_REF="${LATEST}"`,
      'IMAGE_SAVED_BACKUP_REF="example-agent:pre-deploy"',
      'CANDIDATE_BUILT=1',
      'CANDIDATE_PROMOTED=0',
      'ROLLBACK_READY=1',
      'DEPLOY_HANDOFF=0',
      'COMMIT_RESTORED=0',
      'RESTART_ATTEMPTED_UNITS=""',
      shellFunction('tracked_changes'),
      shellFunction('promote_candidate_image'),
      shellFunction('demote_candidate_image'),
      shellFunction('restore_before_restart'),
      ...then,
      '',
    ].join('\n');
  const recorded = (): string[] => fs.readFileSync(calls, 'utf-8').trim().split('\n');
  const tagged = (): Record<string, string> =>
    Object.fromEntries(
      fs
        .readFileSync(ids, 'utf-8')
        .trim()
        .split('\n')
        .map((line) => line.split('=') as [string, string]),
    );
  const PROMOTE = `tsx scripts/check-guard-bundle.ts promote ${CANDIDATE}`;
  const RESET = 'git reset --hard 0000000000000000000000000000000000000000';

  it('promotes the candidate, then drops the candidate tag', () => {
    const run = runProbe(promotionProbe(['promote_candidate_image; echo "rc=$? promoted=$CANDIDATE_PROMOTED"']));

    expect(run.stdout.trim()).toBe('rc=0 promoted=1');
    expect(recorded()).toEqual([PROMOTE, `docker image rm ${CANDIDATE}`]);
  });

  it('puts the running image back, and leaves the pointer it never replaced, when promotion fails', () => {
    const run = runProbe(promotionProbe(['trap restore_before_restart EXIT', 'promote_candidate_image || exit 1']), {
      TSX_FAIL_ON: 'promote',
    });

    expect(run.status).toBe(1);
    expect(recorded()).toEqual([
      PROMOTE,
      `docker tag example-agent:pre-deploy ${LATEST}`,
      `docker image rm ${CANDIDATE}`,
      RESET,
    ]);
    expect(tagged()[LATEST]).toBe('sha256:running');
  });

  it('puts the running image and the replaced pointer back, before the checkout is reset, when the restart fails after promoting', () => {
    const run = runProbe(promotionProbe(['trap restore_before_restart EXIT', 'promote_candidate_image', 'exit 1']));

    expect(run.status).toBe(1);
    expect(recorded()).toEqual([
      PROMOTE,
      `docker image rm ${CANDIDATE}`,
      `docker tag example-agent:pre-deploy ${LATEST}`,
      'tsx scripts/check-guard-bundle.ts restore',
      `docker image rm ${CANDIDATE}`,
      RESET,
    ]);
    expect(tagged()[LATEST]).toBe('sha256:running');
  });

  it('puts the saved image back when the deploy fails before promoting, though only a running watcher moved the spawn tag', () => {
    fs.writeFileSync(
      ids,
      `${LATEST}=sha256:watcher-build\n${CANDIDATE}=sha256:built\nexample-agent:pre-deploy=sha256:running\n`,
    );
    const run = runProbe(promotionProbe(['trap restore_before_restart EXIT', 'exit 1']));

    expect(run.status).toBe(1);
    expect(recorded()).toEqual([
      `docker tag example-agent:pre-deploy ${LATEST}`,
      `docker image rm ${CANDIDATE}`,
      RESET,
    ]);
    expect(tagged()[LATEST]).toBe('sha256:running');
  });
});
