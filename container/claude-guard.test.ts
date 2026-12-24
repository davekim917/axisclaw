import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { allowSubprocess } from '../src/test-hermeticity.js';

const SYSTEM = path.join(import.meta.dirname, 'claude-system');
const RUNNER = 7;
const CLAUDE = { args: ['claude', '-p'] };

interface Process {
  args: string[];
  exe?: string;
  /** Its session (setsid); the runner's when left out. */
  session?: number;
}

describe('the managed Claude guard hook', () => {
  let dir: string;

  beforeEach(() => {
    allowSubprocess(['sh']);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-guard-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  /** Runs the shipped hook under a made-up process tree: `chain` is the CLI, then its parent, and so on up to PID 1. */
  function judge(chain: Process[], { children = `${RUNNER} 900 `, plugin = 'whole', guard = 'runner' } = {}) {
    const root = fs.mkdtempSync(path.join(dir, 'case-'));
    const proc = path.join(root, 'proc');
    const pids = [process.pid, ...chain.slice(1).map((entry, i) => (entry === runner ? RUNNER : 5_000_000 + i))];
    chain.forEach((entry, i) => {
      const at = path.join(proc, String(pids[i]));
      fs.mkdirSync(at, { recursive: true });
      fs.writeFileSync(
        path.join(at, 'stat'),
        `${pids[i]} (a (odd) name) S ${pids[i + 1] ?? 1} ${pids[i]} ${entry.session ?? 1} 0\n`,
      );
      fs.writeFileSync(path.join(at, 'cmdline'), entry.args.join('\0') + '\0');
      fs.symlinkSync(entry.exe ?? '/pnpm/claude.exe', path.join(at, 'exe'));
    });
    fs.mkdirSync(path.join(proc, '1/task/1'), { recursive: true });
    if (children) fs.writeFileSync(path.join(proc, '1/task/1/children'), children);
    const replaced = {
      '/proc/': `${proc}/`,
      '/usr/local/bin/bun': path.join(root, 'handler'),
      '/bin/bash': path.join(root, 'handler'),
      '/usr/local/libexec/started-by-runner': path.join(root, 'started-by-runner'),
      '/workspace/plugins/bootstrap': path.join(root, 'bootstrap'),
    };
    const install = (source: string, name: string) => {
      let script = fs.readFileSync(path.join(import.meta.dirname, source), 'utf8');
      for (const [from, to] of Object.entries(replaced)) script = script.replaceAll(from, to);
      fs.writeFileSync(path.join(root, name), script, { mode: 0o755 });
    };
    install('started-by-runner.sh', 'started-by-runner');
    install('claude-system/guard.sh', 'guard.sh');
    fs.writeFileSync(path.join(root, 'handler'), '#!/bin/sh\necho "judged${SKIP_FILE_PROTECTION+ unprotected}"\n', {
      mode: 0o755,
    });
    const hooks = path.join(root, 'bootstrap/plugins/workflow-agents/hooks');
    if (plugin !== 'absent') fs.mkdirSync(hooks, { recursive: true });
    if (plugin === 'whole') fs.writeFileSync(path.join(hooks, 'codex-guard.sh'), '');
    const { status, stdout } = spawnSync('sh', [path.join(root, 'guard.sh'), guard], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, SKIP_FILE_PROTECTION: '1' },
    });
    return status === 0 ? stdout.trim() || 'passes' : `status ${status}`;
  }

  const runner: Process = { args: ['bun', '/app/src/index.ts'], exe: '/usr/local/bin/bun' };
  const shim: Process = { args: ['/bin/sh', '/pnpm/claude-real', '--verbose'], exe: '/usr/bin/dash' };
  const shell = (session?: number): Process => ({ args: ['bash', '-c', 'claude -p x'], exe: '/usr/bin/bash', session });

  it.each([
    ['itself', [CLAUDE, runner]],
    ['through the image command', [CLAUDE, shim, runner]],
  ])('passes the session the runner started %s', (_label, chain) => {
    expect(judge(chain)).toBe('passes');
  });

  it.each([
    ['from an agent shell', [CLAUDE, shell(), CLAUDE, runner]],
    ['from an agent shell, through the image command', [CLAUDE, shim, shell(), CLAUDE, runner]],
    ['by a task script', [{ ...CLAUDE, session: 40 }, shell(40), runner]],
    ['by a task script that execs it', [{ ...CLAUDE, session: 40 }, runner]],
    ['and left behind by its shell', [CLAUDE]],
  ])('judges a Claude started %s', (_label, chain) => {
    expect(judge(chain)).toBe('judged');
  });

  it('judges every Claude where the runner cannot be told', () => {
    expect(judge([CLAUDE, runner], { children: '' })).toBe('judged');
  });

  it('leaves the plugin guard out only where bootstrap is not mounted, and refuses when only the guard is gone', () => {
    const chain = [CLAUDE, shell(), CLAUDE, runner];
    expect(judge(chain, { guard: 'plugin' })).toBe('judged');
    expect(judge(chain, { guard: 'plugin', plugin: 'absent' })).toBe('passes');
    expect(judge(chain, { guard: 'plugin', plugin: 'without its guard' })).toBe('status 2');
    expect(judge(chain, { guard: 'other' })).toBe('status 2');
  });

  it('is what the policy runs before every tool call and every shell command of a loading skill', () => {
    const { hooks } = JSON.parse(fs.readFileSync(path.join(SYSTEM, 'managed-settings.json'), 'utf8'));
    for (const event of ['PreToolUse', 'PreSkillShellCommand']) {
      const [entry, ...others] = hooks[event];
      expect([others.length, entry.matcher]).toEqual([0, undefined]);
      expect(
        entry.hooks.map((h: { command: string; args: string[]; onFailure: string }) => [
          h.command,
          h.args,
          h.onFailure,
        ]),
      ).toEqual([
        ['/etc/claude-code/guard.sh', ['runner'], 'block'],
        ['/etc/claude-code/guard.sh', ['plugin'], 'block'],
      ]);
    }
  });
});
