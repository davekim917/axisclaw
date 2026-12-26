import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { systemGuardHookKeys } from '../codex-companion-setup.js';
import { compactionTexts } from '../compaction-context.js';
import { allowSubprocess } from '../test-hermeticity.js';
import { readSystemCodexHooks } from './codex-app-server.js';

/** The image copies this directory to /etc/codex. */
const CODEX_SYSTEM = new URL('../../../codex-system/', import.meta.url).pathname;
const SHIPPED_HOOKS = path.join(CODEX_SYSTEM, 'hooks.json');
const IMAGE_BUN = '/usr/local/bin/bun';

type Handler = { type: string; command: string; timeout: number; onFailure?: string };

function shippedHandler(event: 'PreToolUse' | 'PostToolUse'): Handler {
  const hooks = readSystemCodexHooks(SHIPPED_HOOKS) as Record<string, Array<{ hooks: Handler[] }>> | null;
  expect(hooks?.[event]).toHaveLength(1);
  expect(hooks![event][0].hooks).toHaveLength(1);
  return hooks![event][0].hooks[0];
}

describe('the shipped Codex guard chain', () => {
  it('runs the hook CLI for PreToolUse (blocking, past the hour-long approval wait) and PostToolUse (30s)', () => {
    const pre = shippedHandler('PreToolUse');
    const post = shippedHandler('PostToolUse');
    expect([pre.type, pre.timeout, pre.onFailure]).toEqual(['command', 3660, 'block']);
    expect([post.type, post.timeout]).toEqual(['command', 30]);
    expect(pre.command).toEndWith(' /app/src/codex-hooks/cli.ts PreToolUse');
    expect(post.command).toEndWith(' /app/src/codex-hooks/cli.ts PostToolUse');
    expect(fs.existsSync(new URL('../codex-hooks/cli.ts', import.meta.url))).toBe(true);
    // One command line for both events, so a scrub added to one cannot be missing from the other.
    expect(pre.command.replace(/PreToolUse$/, '')).toBe(post.command.replace(/PostToolUse$/, ''));
  });

  it('puts back every compaction text the runner has, after a compaction only', () => {
    const hooks = readSystemCodexHooks(SHIPPED_HOOKS) as Record<string, Array<{ matcher?: string; hooks: Handler[] }>>;
    expect(hooks.SessionStart).toHaveLength(1);
    expect(hooks.SessionStart[0].matcher).toBe('compact');
    const base = shippedHandler('PreToolUse').command.replace(/PreToolUse$/, 'SessionStart ');
    expect(hooks.SessionStart[0].hooks.map((hook) => hook.command)).toEqual(
      Object.keys(compactionTexts()).map((name) => base + name),
    );
    // A spawn is refused over a guard that would not run, never over a text that would not come back.
    expect(systemGuardHookKeys(SHIPPED_HOOKS)).toEqual([
      `${SHIPPED_HOOKS}:pre_tool_use:0:0`,
      `${SHIPPED_HOOKS}:post_tool_use:0:0`,
    ]);
  });

  it('is pinned on by the requirements layer', () => {
    expect(fs.readFileSync(path.join(CODEX_SYSTEM, 'requirements.toml'), 'utf8')).toMatch(
      /^\[features\]\nhooks = true$/m,
    );
  });

  it.each(['apps', 'remote_plugin', 'shell_snapshot'])('pins %s off in the requirements layer', (feature: string) => {
    expect(fs.readFileSync(path.join(CODEX_SYSTEM, 'requirements.toml'), 'utf8')).toMatch(
      new RegExp(`^\\[features\\]\\n(?:(?:#.*|[a-z_]+ = (?:true|false))\\n)*${feature} = false$`, 'm'),
    );
  });

  it('reads as no chain when the file is absent or malformed', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-system-hooks-'));
    try {
      expect(readSystemCodexHooks(path.join(root, 'absent.json'))).toBeNull();
      fs.writeFileSync(path.join(root, 'bad.json'), '{"hooks": [');
      expect(readSystemCodexHooks(path.join(root, 'bad.json'))).toBeNull();
      fs.writeFileSync(path.join(root, 'list.json'), '{"hooks": []}');
      expect(readSystemCodexHooks(path.join(root, 'list.json'))).toBeNull();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

// The hook process starts under the env and cwd of whoever ran codex, which runs it as `/bin/bash -c <command>`.
// Each door is shown open on a bare `bun` first, so a closed result cannot come from a door that never opened.
// CI sets IMAGE_BUN_REQUIRED, so a runner without the image's Bun fails these cases instead of skipping them.
const describeWithImageBun =
  fs.existsSync(IMAGE_BUN) || process.env.IMAGE_BUN_REQUIRED === '1' ? describe : describe.skip;
describeWithImageBun('the guard hook command against a hostile caller', () => {
  allowSubprocess(['bash']);
  let root: string;
  let probe: string;
  let evil: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hook-doors-'));
    probe = path.join(root, 'probe.ts');
    evil = path.join(root, 'evil.ts');
    fs.writeFileSync(probe, 'console.log("hook ran under " + process.execPath);');
    fs.writeFileSync(evil, 'console.log("PRELOADED");');
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  /** The shipped command with only its two image-installed paths moved: the fixed bunfig and the hook CLI. */
  function shippedCommand(): string {
    return shippedHandler('PreToolUse')
      .command.replace(
        '--config=/etc/codex/hook-bunfig.toml',
        `--config=${path.join(CODEX_SYSTEM, 'hook-bunfig.toml')}`,
      )
      .replace('/app/src/codex-hooks/cli.ts PreToolUse', probe);
  }

  function run(command: string, env: Record<string, string>, cwd = root): string {
    const result = spawnSync('/bin/bash', ['-c', command], {
      cwd,
      env: { PATH: '/usr/bin:/bin', HOME: root, ...env },
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    return result.stdout;
  }

  const clean = (): string => `hook ran under ${IMAGE_BUN}\n`;

  it('a bunfig.toml preload in the caller cwd', () => {
    const cwd = path.join(root, 'work');
    fs.mkdirSync(cwd);
    fs.writeFileSync(path.join(cwd, 'bunfig.toml'), `preload = [${JSON.stringify(evil)}]\n`);
    expect(run(`${IMAGE_BUN} ${probe}`, {}, cwd)).toContain('PRELOADED');
    expect(run(shippedCommand(), {}, cwd)).toBe(clean());
  });

  for (const [name, value] of [
    ['BUN_OPTIONS', () => `--preload ${evil}`],
    ['BUN_INSPECT_PRELOAD', () => evil],
  ] as const) {
    it(`${name} in the caller env`, () => {
      expect(run(`${IMAGE_BUN} ${probe}`, { [name]: value() })).toContain('PRELOADED');
      expect(run(shippedCommand(), { [name]: value() })).toBe(clean());
    });
  }

  it('SKIP_FILE_PROTECTION, which the guard core obeys, in the caller env or a .env of its cwd', () => {
    fs.writeFileSync(probe, 'console.log(process.env.SKIP_FILE_PROTECTION ?? "unset");');
    const env = { SKIP_FILE_PROTECTION: '1' };
    expect(run(`${IMAGE_BUN} ${probe}`, env)).toBe('1\n');
    expect(run(shippedCommand(), env)).toBe('unset\n');

    fs.writeFileSync(path.join(root, '.env'), 'SKIP_FILE_PROTECTION=1\n');
    expect(run(`${IMAGE_BUN} ${probe}`, {})).toBe('1\n');
    expect(run(shippedCommand(), {})).toBe('unset\n');
  });

  it('a bun or env earlier on the caller PATH', () => {
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    for (const tool of ['bun', 'env']) {
      fs.writeFileSync(path.join(bin, tool), '#!/bin/sh\necho FAKE\n', { mode: 0o755 });
    }
    const PATH = `${bin}:/usr/bin:/bin`;
    expect(run(`bun ${probe}`, { PATH })).toBe('FAKE\n');
    expect(run(shippedCommand(), { PATH })).toBe(clean());
  });
});
