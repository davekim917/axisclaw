import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  resetGuardCorePathsForTest,
  setGuardCoreDirForTest,
  setGuardCorePathsForTest,
  setGuardSessionContextForTest,
} from '../guard-core.js';
import { pinnedGuardHooksDir } from '../../scripts/guard-pin.js';
import { normalizeCodexHookInput, runPreToolUseChain, type ArgvReader } from './runner.js';

/** The pinned bootstrap bundle; a tree that is not fetched fails the rows that need it rather than skipping them. */
const realCore = () => path.join(pinnedGuardHooksDir(), 'guards', 'guard-core.mjs');
// The plugin's codex-guard reads a Codex argv with this core's `commandLineOf`; both sides must read one text.
const realReader = async (): Promise<ArgvReader> =>
  ((await import(realCore())) as { commandLineOf: ArgvReader }).commandLineOf;
const SEND = 'gws gmail +send --to person8@fixture1.example.com --body hi';

// Every Bash call through the chain asks the email core and the card builder too; they answer from the pinned bundle
// unless a test says otherwise.
beforeEach(() => {
  setGuardCorePathsForTest({ emailGate: realCore(), gateCard: realCore() });
});

describe('normalizeCodexHookInput', () => {
  it('translates exec_command → Bash', () => {
    const out = normalizeCodexHookInput({ tool_name: 'exec_command', tool_input: { command: 'ls' } });
    expect(out.tool_name).toBe('Bash');
  });

  it('translates local_shell_call → Bash', () => {
    const out = normalizeCodexHookInput({ tool_name: 'local_shell_call' });
    expect(out.tool_name).toBe('Bash');
  });

  describe('with the pinned plugin core', () => {
    it('joins array commands', async () => {
      const out = normalizeCodexHookInput(
        { tool_name: 'shell', tool_input: { command: ['ls', '-la'] } },
        await realReader(),
      );
      expect((out.tool_input as { command: string }).command).toBe('ls -la');
    });

    it.each([
      [['bash', '-lc', 'git status'], 'git status'],
      [['/bin/zsh', '-c', 'rm -rf build'], 'rm -rf build'],
      [['echo', 'a; rm -rf ~'], "echo 'a; rm -rf ~'"],
      [['bash', '-c', 'echo hi', 'extra'], "bash -c 'echo hi' extra"],
      [['printf', "it's"], "printf 'it'\\''s'"],
      [['bash', '-l', '-c', SEND], SEND],
      [['bash', '--login', '-c', SEND], SEND],
      [['bash', '-c', '--', SEND], SEND],
    ])('reads argv %j as the command line %s, as the plugin guard reads it', async (argv, expected) => {
      const read = await realReader();
      const out = normalizeCodexHookInput({ tool_name: 'shell', tool_input: { command: argv } }, read);
      expect((out.tool_input as { command: string }).command).toBe(expected);
      expect(read(argv)).toBe(expected);
    });

    it('reads an array cmd the same way', async () => {
      const out = normalizeCodexHookInput(
        { tool_name: 'exec_command', tool_input: { cmd: ['bash', '-lc', 'ls -la'] } },
        await realReader(),
      );
      expect((out.tool_input as { command: string }).command).toBe('ls -la');
    });
  });

  it('with no core to read argv, quotes only the words that need it and unwraps nothing', () => {
    const out = normalizeCodexHookInput({ tool_name: 'shell', tool_input: { command: ['bash', '-lc', 'git status'] } });
    expect((out.tool_input as { command: string }).command).toBe("bash -lc 'git status'");
    const send = normalizeCodexHookInput({ tool_name: 'shell', tool_input: { command: SEND.split(' ') } });
    expect((send.tool_input as { command: string }).command).toBe(SEND);
  });

  it('a core that refuses the argv leaves it quoted, never empty', () => {
    const refuse = () => {
      throw new Error('BLOCKED: not an array of strings');
    };
    const out = normalizeCodexHookInput({ tool_name: 'shell', tool_input: { command: ['rm', 7] } }, refuse);
    expect((out.tool_input as { command: string }).command).toBe('rm 7');
  });

  it('falls back to cmd when command absent', () => {
    const out = normalizeCodexHookInput({ tool_name: 'exec_command', tool_input: { cmd: 'pwd' } });
    expect((out.tool_input as { command: string }).command).toBe('pwd');
  });

  it('promotes tool_response → tool_output', () => {
    const out = normalizeCodexHookInput({ tool_name: 'Bash', tool_response: { exit_code: 0 } });
    expect(out.tool_output).toEqual({ exit_code: 0 });
  });

  it('leaves non-shell tool_name untouched', () => {
    const out = normalizeCodexHookInput({ tool_name: 'WebFetch', tool_input: { url: 'https://example.com' } });
    expect(out.tool_name).toBe('WebFetch');
  });
});

describe('runPreToolUseChain — guardrails', () => {
  const savedEnv: Record<string, string | undefined> = {};
  // The self-approval, Snowflake and git-clone checks live in the core, so these rows judge with the pinned bundle.
  beforeEach(() => {
    // Snapshot env vars the hooks read.
    for (const k of ['NANOCLAW_IS_SCHEDULED_TASK']) savedEnv[k] = process.env[k];
    setGuardCorePathsForTest({ destructive: realCore(), fileProtection: realCore() });
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetGuardCorePathsForTest();
  });

  it('blocks git clone into /workspace/agent', async () => {
    const out = (await runPreToolUseChain({
      tool_name: 'exec_command',
      tool_input: { command: 'git clone https://github.com/x/y /workspace/agent/y' },
    })) as { hookSpecificOutput?: { permissionDecision?: string } };
    expect(out.hookSpecificOutput?.permissionDecision).toBe('deny');
  });

  it('allows git mutation inside .worktrees shared checkouts', async () => {
    const out = (await runPreToolUseChain({
      tool_name: 'exec_command',
      tool_input: { command: 'git -C /workspace/workgroup/.worktrees/shared commit -m x' },
    })) as { continue?: boolean; hookSpecificOutput?: { permissionDecision?: string } };
    expect(out.hookSpecificOutput?.permissionDecision).toBeUndefined();
  });

  it('blocks .claude-destructive-gate self-approval', async () => {
    const out = (await runPreToolUseChain({
      tool_name: 'exec_command',
      tool_input: { command: 'touch .claude-destructive-gate' },
    })) as { hookSpecificOutput?: { permissionDecision?: string } };
    expect(out.hookSpecificOutput?.permissionDecision).toBe('deny');
  });

  it('blocks python snowflake.connector', async () => {
    const out = (await runPreToolUseChain({
      tool_name: 'shell',
      tool_input: { command: 'python -c "import snowflake.connector; ..."' },
    })) as { hookSpecificOutput?: { permissionDecision?: string } };
    expect(out.hookSpecificOutput?.permissionDecision).toBe('deny');
  });

  it('allows benign bash untouched — the rewrite hook has nothing to do', async () => {
    const out = (await runPreToolUseChain({
      tool_name: 'exec_command',
      tool_input: { command: 'ls -la' },
    })) as
      | { continue?: boolean }
      | { hookSpecificOutput?: { hookEventName?: string; updatedInput?: { command?: string } } };
    // `ls -la` is neither `codex exec` nor a jest run, and no credential prefix
    // is prepended any more, so the chain returns a plain continue. The stdin
    // prefix is Claude-only and must not appear here.
    expect(out).toEqual({ continue: true });
  });

  it('rewrites a jest run in the shape Codex accepts: updatedInput only beside permissionDecision allow', async () => {
    const command = 'npx jest src/a.test.ts';
    const out = (await runPreToolUseChain({ tool_name: 'Bash', tool_input: { command } })) as {
      hookSpecificOutput?: { hookEventName?: string; permissionDecision?: string; updatedInput?: { command?: string } };
    };
    expect(Object.keys(out.hookSpecificOutput ?? {}).sort()).toEqual(['hookEventName', 'permissionDecision', 'updatedInput']);
    expect(out.hookSpecificOutput?.hookEventName).toBe('PreToolUse');
    expect(out.hookSpecificOutput?.permissionDecision).toBe('allow');
    expect(out.hookSpecificOutput?.updatedInput?.command).not.toBe(command);
    expect(out.hookSpecificOutput?.updatedInput?.command).toContain(command);
  });

  describe('for a Claude the agent started', () => {
    const headless = (
      tool_name: string,
      tool_input: Record<string, unknown>,
      permission_mode = 'default',
      hook_event_name = 'PreToolUse',
    ) =>
      runPreToolUseChain(
        { hook_event_name, tool_name, tool_input, permission_mode, tool_use_id: 'toolu_headless' },
        true,
      ) as Promise<{
        continue?: boolean;
        hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string; updatedInput?: unknown };
      }>;

    it('rewrites a command only where Claude runs it unchecked, and never answers its check', async () => {
      const out = await headless('Bash', { command: 'ls -la' }, 'bypassPermissions');
      expect(out.hookSpecificOutput).toEqual({
        hookEventName: 'PreToolUse',
        updatedInput: { command: 'exec </dev/null\nls -la' },
      } as never);
      // Claude would judge the rewritten command, or refuse it outright in a loading skill.
      expect(await headless('Bash', { command: 'npx jest' }, 'dontAsk')).toEqual({ continue: true });
      expect(await headless('Bash', { command: 'ls' }, 'bypassPermissions', 'PreSkillShellCommand')).toEqual({
        continue: true,
      });
    });

    it('protects a file from the notebook tool too', async () => {
      setGuardCorePathsForTest({ destructive: realCore(), fileProtection: realCore() });
      const out = await headless('NotebookEdit', { notebook_path: '/workspace/agent/.env', new_source: 'x' });
      expect(out.hookSpecificOutput?.permissionDecision).toBe('deny');
      expect(await headless('NotebookEdit', { notebook_path: '/workspace/agent/a.ipynb' })).toEqual({ continue: true });
    });

    it('refuses any other tool that runs a command, and lets the rest through', async () => {
      const out = await headless('Monitor', { command: 'ls -la', description: 'watch' });
      expect(out.hookSpecificOutput?.permissionDecision).toBe('deny');
      expect(out.hookSpecificOutput?.permissionDecisionReason).toContain('Run the command with Bash');
      expect(await headless('Read', { file_path: '/workspace/agent/a.md' })).toEqual({ continue: true });
    });
  });

  it('allows /tmp-only git clone', async () => {
    const out = (await runPreToolUseChain({
      tool_name: 'exec_command',
      tool_input: { command: 'git clone https://github.com/x/y /tmp/y' },
    })) as { continue?: boolean; hookSpecificOutput?: { permissionDecision?: string } };
    // A chained hook may insert updatedInput; assert nothing was denied.
    expect(out.hookSpecificOutput?.permissionDecision).toBeUndefined();
  });

  it('passes through non-Bash tools', async () => {
    const out = (await runPreToolUseChain({
      tool_name: 'WebFetch',
      tool_input: { url: 'https://example.com' },
    })) as { continue?: boolean };
    expect(out.continue).toBe(true);
  });
});

describe('runPreToolUseChain — subagents start fresh', () => {
  const decision = async (tool_name: string, tool_input: unknown) =>
    (
      (await runPreToolUseChain({ tool_name, tool_input: tool_input as Record<string, unknown> })) as {
        hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
      }
    ).hookSpecificOutput?.permissionDecision;

  it.each([
    ['spawn_agent', { message: 'x', fork_context: false }],
    ['collaborationspawn_agent', { message: 'x', fork_turns: 'none' }],
    ['collaborationspawn_agent', { message: 'x', fork_turns: ' NONE ' }],
  ])('lets %s through with the fresh control %j', async (tool, input) => {
    expect(await decision(tool, input)).toBeUndefined();
  });

  it.each([
    ['spawn_agent', { message: 'x', fork_context: true }],
    ['collaborationspawn_agent', { message: 'x', fork_turns: 'all' }],
    ['collaborationspawn_agent', { message: 'x', fork_turns: '3' }],
    ['collaborationspawn_agent', { message: 'x' }],
    ['spawn_agent', { message: 'x', fork_context: false, fork_turns: 'none' }],
    ['spawn_agent', { message: 'x', fork_context: 'false' }],
    ['spawn_agent', null],
  ])('denies %s with %j', async (tool, input) => {
    expect(await decision(tool, input)).toBe('deny');
  });

  it('leaves other tools alone', async () => {
    expect(await decision('send_input', { message: 'x', fork_turns: 'all' })).toBeUndefined();
  });
});

describe('runPreToolUseChain — destructive-action guard wiring', () => {
  // Point the guard loader at the in-repo stub core (the real core lives in the
  // bootstrap repo; its verdicts are validated there). This tests that runner.ts
  // calls the core and maps verdicts → codex deny/continue correctly.
  const FIXTURE = new URL('./__test-fixtures__/guard-core-stub.ts', import.meta.url).pathname;
  beforeEach(() => {
    setGuardCorePathsForTest({ destructive: FIXTURE });
  });
  afterEach(() => {
    resetGuardCorePathsForTest();
  });

  it('denies a hard-blocked command (core → block)', async () => {
    const out = (await runPreToolUseChain({
      tool_name: 'exec_command',
      tool_input: { command: 'echo STUB_BLOCK' },
    })) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
    expect(out.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(out.hookSpecificOutput?.permissionDecisionReason).toContain('stub hard-block');
  });

  it('denies a gated command when no session-DB gate exists (core → gate, IS_NANOCLAW false → fail-closed)', async () => {
    const out = (await runPreToolUseChain({
      tool_name: 'exec_command',
      tool_input: { command: 'echo STUB_GATE' },
    })) as { hookSpecificOutput?: { permissionDecision?: string } };
    expect(out.hookSpecificOutput?.permissionDecision).toBe('deny');
  });

  it('allows a benign command (core → allow)', async () => {
    const out = (await runPreToolUseChain({
      tool_name: 'exec_command',
      tool_input: { command: 'echo benign-ok' },
    })) as { hookSpecificOutput?: { permissionDecision?: string } };
    expect(out.hookSpecificOutput?.permissionDecision).toBeUndefined();
  });

  it('fails CLOSED (denies) when the guard core is unavailable', async () => {
    // CONTRACT INVERSION (D17/C4): the destructive guard is now fail-CLOSED.
    // A missing/unimportable core must DENY, not allow — the previous fail-open
    // behavior (this test's old assertion) was the security gap this feature
    // closes. The reason text surfaces the unavailability so the agent reports
    // rather than retrying.
    setGuardCorePathsForTest({ destructive: '/nonexistent/guard-core.ts' });
    const out = (await runPreToolUseChain({
      tool_name: 'exec_command',
      tool_input: { command: 'echo benign-after-core-gone' },
    })) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
    expect(out.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(out.hookSpecificOutput?.permissionDecisionReason).toContain('guard unavailable');
  });

  // QA cross-model finding (codex #1): validateGuardCore only proves the export
  // is a function — a malformed-but-importable core whose evaluateBashCommand
  // RETURNS a non-verdict (undefined / unknown action) would previously throw on
  // the `verdict.action` access OUTSIDE the try/catch, escape the chain, and hit
  // the CLI's fail-OPEN handler. The verdict-shape guard must DENY instead.
  it('test_codex_destructive_fail_closed_malformed_verdict: denies when the core returns undefined', async () => {
    setGuardCorePathsForTest({
      destructive: new URL('./__test-fixtures__/malformed-verdict/block-destructive-core.ts', import.meta.url).pathname,
    });
    const out = (await runPreToolUseChain({
      tool_name: 'exec_command',
      tool_input: { command: 'echo VERDICT_UNDEFINED' },
    })) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
    expect(out.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(out.hookSpecificOutput?.permissionDecisionReason).toContain('malformed verdict');
  });

  it('test_codex_destructive_fail_closed_unknown_action: denies when the core returns an unknown action', async () => {
    setGuardCorePathsForTest({
      destructive: new URL('./__test-fixtures__/malformed-verdict/block-destructive-core.ts', import.meta.url).pathname,
    });
    const out = (await runPreToolUseChain({
      tool_name: 'exec_command',
      tool_input: { command: 'echo anything-else-gives-banana-action' },
    })) as { hookSpecificOutput?: { permissionDecision?: string } };
    expect(out.hookSpecificOutput?.permissionDecision).toBe('deny');
  });

  it.each([
    ['an approval whose post-approval check throws', 'echo APPROVED_ALREADY POST_THROWS', 'Destructive-command guard errored'],
    ['a gate that throws', 'echo GATE_THROWS', 'approval gate errored'],
    ['a gate the user declined', 'echo GATE_DENIED', 'Cancelled by user'],
    ['a gate that timed out', 'echo GATE_TIMEOUT', 'Timed out waiting for user approval'],
  ])('denies %s, saying which', async (_label, command, reason) => {
    setGuardCorePathsForTest({
      destructive: new URL('./__test-fixtures__/gate-outcomes/block-destructive-core.ts', import.meta.url).pathname,
    });
    const d = decisionOf(await runPreToolUseChain({ tool_name: 'exec_command', tool_input: { command } }));
    expect([d.denied, d.reason]).toEqual([true, expect.stringContaining(reason)]);
  });

  it('allows a gated command once its gate approves and the post-approval check allows', async () => {
    setGuardCorePathsForTest({
      destructive: new URL('./__test-fixtures__/gate-outcomes/block-destructive-core.ts', import.meta.url).pathname,
    });
    const d = decisionOf(await runPreToolUseChain({ tool_name: 'exec_command', tool_input: { command: 'echo GATE_APPROVED' } }));
    expect(d.denied).toBe(false);
  });

  // QA codex re-pass #2: the initial verdict was shape-validated, but the
  // post-approval skipGate re-check allowed any non-block action — a malformed
  // post-verdict (gate→approved→{action:'banana'}) fell through to allow.
  it('test_codex_destructive_fail_closed_malformed_postcheck: denies on a malformed post-approval verdict', async () => {
    setGuardCorePathsForTest({
      destructive: new URL('./__test-fixtures__/malformed-postcheck/block-destructive-core.ts', import.meta.url)
        .pathname,
    });
    const out = (await runPreToolUseChain({
      tool_name: 'exec_command',
      tool_input: { command: 'echo gated-then-malformed-postcheck' },
    })) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
    expect(out.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(out.hookSpecificOutput?.permissionDecisionReason).toContain('malformed post-approval verdict');
  });

  // codex #126 N1: consumeGateApproval returning a TRUTHY NON-BOOLEAN ({}) must
  // not count as "already approved" — the strict `=== true` check falls through
  // to real gate staging, which here can't stage → deny (NOT a skip-gate allow).
  it('test_codex_gate_nonboolean_approval_fails_closed: truthy-non-boolean consumeGateApproval denies', async () => {
    setGuardCorePathsForTest({
      destructive: new URL('./__test-fixtures__/gate-postcheck/block-destructive-core.ts', import.meta.url).pathname,
    });
    const out = (await runPreToolUseChain({
      tool_name: 'exec_command',
      tool_input: { command: 'echo NONBOOL_APPROVAL' },
    })) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
    expect(out.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(out.hookSpecificOutput?.permissionDecisionReason).toContain('stage');
  });

  // codex #126 N2: a repeated `gate` after an approval is consumed (a stale core
  // ignoring skipGate) must DENY — only an explicit `allow` post-verdict passes.
  it('test_codex_gate_repeated_after_approval_fails_closed: post-approval gate denies', async () => {
    setGuardCorePathsForTest({
      destructive: new URL('./__test-fixtures__/gate-postcheck/block-destructive-core.ts', import.meta.url).pathname,
    });
    const out = (await runPreToolUseChain({
      tool_name: 'exec_command',
      tool_input: { command: 'echo GATE_AFTER_APPROVAL' },
    })) as { hookSpecificOutput?: { permissionDecision?: string } };
    expect(out.hookSpecificOutput?.permissionDecision).toBe('deny');
  });

  // codex #126 N3: a file-protection core returning a falsy NON-null ({undefined})
  // for an edit must DENY (fail-closed), not fall through to allow.
  it('test_codex_file_protection_malformed_result_fails_closed: falsy-non-null denies the edit', async () => {
    setGuardCorePathsForTest({
      destructive: new URL('./__test-fixtures__/fp-malformed-result/block-destructive-core.ts', import.meta.url)
        .pathname,
    });
    const out = (await runPreToolUseChain({
      tool_name: 'Write',
      tool_input: { file_path: 'src/index.ts' },
    })) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
    expect(out.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(out.hookSpecificOutput?.permissionDecisionReason).toContain('malformed');
  });

  it('denies an edit to a protected path (file-protection core → blocked)', async () => {
    const out = (await runPreToolUseChain({
      tool_name: 'Write',
      tool_input: { file_path: 'app/STUB_PROTECTED.env' },
    })) as { hookSpecificOutput?: { permissionDecision?: string } };
    expect(out.hookSpecificOutput?.permissionDecision).toBe('deny');
  });

  it('allows an edit to a safe path', async () => {
    const out = (await runPreToolUseChain({
      tool_name: 'Write',
      tool_input: { file_path: 'src/index.ts' },
    })) as { hookSpecificOutput?: { permissionDecision?: string } };
    expect(out.hookSpecificOutput?.permissionDecision).toBeUndefined();
  });
});

// ── Shared fixture paths for the fail-closed suites ──
const STUB_GUARD_CORE = new URL('./__test-fixtures__/guard-core-stub.ts', import.meta.url).pathname;
const MALFORMED_CORE = new URL('./__test-fixtures__/malformed/block-destructive-core.ts', import.meta.url).pathname;
const THROWING_CORE = new URL('./__test-fixtures__/throwing/block-destructive-core.ts', import.meta.url).pathname;

/** Normalize a chain result to a single block/allow signal. Two deny shapes
 *  exist: the tool denylist returns top-level { decision: 'block' }; the guards
 *  return { hookSpecificOutput: { permissionDecision: 'deny', ... } }. `denied`
 *  is true for either; `reason` carries the guard reason when present. */
function decisionOf(out: unknown): { decision?: string; reason?: string; denied: boolean } {
  const o = out as {
    decision?: string;
    hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
  };
  const hso = o?.hookSpecificOutput;
  const denied = o?.decision === 'block' || hso?.permissionDecision === 'deny';
  return { decision: hso?.permissionDecision, reason: hso?.permissionDecisionReason, denied };
}

describe('the pinned guard bundle alone, with no node_modules', () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-bundle-'));
    for (let dir = root; dir !== path.dirname(dir); dir = path.dirname(dir))
      expect(fs.existsSync(path.join(dir, 'node_modules'))).toBe(false);
    const core = path.join(root, 'guard-core.mjs');
    fs.copyFileSync(realCore(), core);
    setGuardCorePathsForTest({ destructive: core, emailGate: core, fileProtection: core });
  });
  afterEach(() => {
    resetGuardCorePathsForTest();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ['rm -rf /', true],
    ['git status', false],
  ])('%s', async (command, denied) => {
    const d = decisionOf(await runPreToolUseChain({ tool_name: 'exec_command', tool_input: { command }, cwd: root }));
    expect(d.reason ?? '').not.toContain('unavailable');
    expect(d.denied).toBe(denied);
  });

  it('protects a .env file from an edit', async () => {
    const d = decisionOf(
      await runPreToolUseChain({ tool_name: 'Write', tool_input: { file_path: path.join(root, '.env') }, cwd: root }),
    );
    expect(d.reason ?? '').not.toContain('unavailable');
    expect(d.denied).toBe(true);
  });
});

describe('a card builder that cannot resolve the shell\'s directory', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-card-cwd-'));
    const card = path.join(dir, 'gate-card.mjs');
    fs.writeFileSync(card, `export * from ${JSON.stringify(realCore())};\nexport function shellCwdOf() { throw new Error('no cwd'); }\n`);
    setGuardCorePathsForTest({ destructive: realCore(), fileProtection: realCore(), gateCard: card });
  });
  afterEach(() => {
    resetGuardCorePathsForTest();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('refuses a Bash call, naming the resolver', async () => {
    const d = decisionOf(await runPreToolUseChain({ tool_name: 'exec_command', tool_input: { command: 'git status' }, cwd: dir }));
    expect(d.denied).toBe(true);
    expect(d.reason).toContain('shellCwdOf guard errored (no cwd)');
  });
});

describe('a plugin checkout with only the core sources', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-sources-only-'));
    fs.copyFileSync(STUB_GUARD_CORE, path.join(dir, 'block-destructive-core.ts'));
    fs.copyFileSync(
      new URL('./__test-fixtures__/file-protection-core.ts', import.meta.url).pathname,
      path.join(dir, 'file-protection-core.ts'),
    );
    setGuardCoreDirForTest(dir);
  });
  afterEach(() => {
    resetGuardCorePathsForTest();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each(['echo STUB_BLOCK', 'echo benign'])('denies %s, naming the missing bundle: a source core is never loaded', async (command) => {
    const d = decisionOf(await runPreToolUseChain({ tool_name: 'exec_command', tool_input: { command } }));
    expect(d.denied).toBe(true);
    expect(d.reason).toContain(`guard unavailable (${path.join(dir, 'guard-core.mjs')}: `);
  });
});

describe('an install set up without bootstrap keeps Bash; one whose checkout is present does not', () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-install-'));
  });
  afterEach(() => {
    resetGuardCorePathsForTest();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function install(guardMode: string): void {
    const contextPath = path.join(root, 'session.json');
    fs.writeFileSync(contextPath, JSON.stringify({ agentGroupId: 'g', sessionId: 's', mailbox: null, guardMode }));
    setGuardSessionContextForTest(contextPath);
    const missing = path.join(root, 'bootstrap', 'guard-core.mjs');
    setGuardCorePathsForTest({ destructive: missing, emailGate: missing, fileProtection: missing });
  }

  it('on a host that never had bootstrap, refuses Bash and edits as before the bundle, and lets a read tool run', async () => {
    install('not-installed');
    const bash = decisionOf(await runPreToolUseChain({ tool_name: 'exec_command', tool_input: { command: 'git status' } }));
    const edit = decisionOf(await runPreToolUseChain({ tool_name: 'Write', tool_input: { file_path: 'src/x.ts' } }));
    const read = decisionOf(await runPreToolUseChain({ tool_name: 'view_image', tool_input: { path: 'a.png' } }));
    expect([bash.denied, edit.denied, read.denied]).toEqual([true, true, false]);
    expect(bash.reason).toContain('Destructive-command guard unavailable (this host has no bootstrap guard cores)');
    expect(edit.reason).toContain('file-protection unavailable');
  });

  it('with the host mode configured, denies when its bundle does not load', async () => {
    install('configured');
    const bash = decisionOf(await runPreToolUseChain({ tool_name: 'exec_command', tool_input: { command: 'git status' } }));
    const edit = decisionOf(await runPreToolUseChain({ tool_name: 'Write', tool_input: { file_path: 'src/x.ts' } }));
    expect([bash.denied, edit.denied]).toEqual([true, true]);
    expect(bash.reason).toContain('guard unavailable');
  });
});

describe('a guard core that cannot answer for the part of the call the chain needs', () => {
  afterEach(() => {
    resetGuardCorePathsForTest();
  });

  it('refuses a shell call whose argv the core cannot read, and ignores an argv the call does not run', async () => {
    setGuardCorePathsForTest({
      destructive: new URL('./__test-fixtures__/argv-reader-throws/block-destructive-core.ts', import.meta.url).pathname,
    });
    const argv = decisionOf(
      await runPreToolUseChain({ tool_name: 'exec_command', tool_input: { command: ['bash', '-lc', 'git status'] } }),
    );
    expect(argv.denied).toBe(true);
    expect(argv.reason).toContain('commandLineOf');
    for (const toolInput of [{ cmd: ['bash', '-lc', 'git status'] }, { command: [], cmd: ['bash', '-lc', 'git status'] }]) {
      const viaCmd = decisionOf(await runPreToolUseChain({ tool_name: 'exec_command', tool_input: toolInput }));
      expect([toolInput, viaCmd.denied]).toEqual([toolInput, true]);
    }
    for (const toolInput of [{ command: 'git status', cmd: ['bash', '-lc', 'x'] }, { command: [], cmd: 'git status' }]) {
      const unused = decisionOf(await runPreToolUseChain({ tool_name: 'exec_command', tool_input: toolInput }));
      expect([toolInput, unused.denied]).toEqual([toolInput, false]);
    }
  });

  it('refuses a non-empty argv the core reads as an empty command, and still runs a string cmd beside an empty one', async () => {
    setGuardCorePathsForTest({
      destructive: new URL('./__test-fixtures__/argv-reader-empty/block-destructive-core.ts', import.meta.url).pathname,
    });
    const emptied = decisionOf(
      await runPreToolUseChain({ tool_name: 'exec_command', tool_input: { command: ['bash', '-lc', 'rm -rf /'] } }),
    );
    expect([emptied.denied, emptied.reason]).toEqual([true, expect.stringContaining('read a non-empty argv as an empty command')]);
    const fallback = decisionOf(
      await runPreToolUseChain({ tool_name: 'exec_command', tool_input: { command: [], cmd: 'git status' } }),
    );
    expect(fallback.denied).toBe(false);
  });

  it('refuses an edit, and lets a read tool through, when EDIT_TOOLS cannot be listed', async () => {
    setGuardCorePathsForTest({
      destructive: new URL('./__test-fixtures__/fp-throwing-iterator/block-destructive-core.ts', import.meta.url).pathname,
    });
    const edit = decisionOf(await runPreToolUseChain({ tool_name: 'Write', tool_input: { file_path: 'src/x.ts' } }));
    expect(edit.denied).toBe(true);
    expect(edit.reason).toContain('EDIT_TOOLS');
    const read = decisionOf(await runPreToolUseChain({ tool_name: 'view_image', tool_input: { path: 'a.png' } }));
    expect(read.denied).toBe(false);
  });
});

describe('guard core location', () => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.NANOCLAW_DESTRUCTIVE_GUARD_CORE;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.NANOCLAW_DESTRUCTIVE_GUARD_CORE;
    else process.env.NANOCLAW_DESTRUCTIVE_GUARD_CORE = saved;
  });

  // The hook process inherits the env of whoever started codex, so a core named there would be the caller's choice.
  it('ignores a guard core named in the hook env', async () => {
    process.env.NANOCLAW_DESTRUCTIVE_GUARD_CORE = STUB_GUARD_CORE;
    // The stub allows this; the installed core blocks it, and an absent installed core denies it.
    const d = decisionOf(await runPreToolUseChain({ tool_name: 'exec_command', tool_input: { command: 'rm -rf /' } }));
    expect(d.denied).toBe(true);
  });
});

// ── E4: Codex destructive guard — fail-closed + export-validation ──
describe('E4 codex destructive guard — fail-closed', () => {
  afterEach(() => {
    resetGuardCorePathsForTest();
  });

  it('test_codex_destructive_fail_closed_missing_core', async () => {
    setGuardCorePathsForTest({ destructive: '/nonexistent/guard-core.ts' });
    // Even a totally benign command denies when the core can't be imported.
    const out = await runPreToolUseChain({ tool_name: 'exec_command', tool_input: { command: 'echo hi' } });
    const d = decisionOf(out);
    expect(d.decision).toBe('deny');
    expect(d.reason).toContain('guard unavailable');
  });

  it('test_codex_destructive_fail_closed_malformed_core', async () => {
    // Exports present but mis-typed → validateGuardCore rejects → deny.
    setGuardCorePathsForTest({ destructive: MALFORMED_CORE });
    const out = await runPreToolUseChain({ tool_name: 'exec_command', tool_input: { command: 'echo hi' } });
    const d = decisionOf(out);
    expect(d.decision).toBe('deny');
    expect(d.reason).toContain('Destructive-command guard unavailable');
    expect(d.reason).toContain('has no function evaluateBashCommand');
  });

  it('test_codex_destructive_fail_closed_throwing_evaluator', async () => {
    // Core passes validation but evaluateBashCommand throws → caught → deny.
    setGuardCorePathsForTest({ destructive: THROWING_CORE });
    const out = await runPreToolUseChain({ tool_name: 'exec_command', tool_input: { command: 'echo hi' } });
    const d = decisionOf(out);
    expect(d.decision).toBe('deny');
    expect(d.reason).toContain('guard errored');
  });

  it('test_codex_destructive_happy_path_unchanged', async () => {
    // With a valid core: block/gate/allow verdicts map as before.
    setGuardCorePathsForTest({ destructive: STUB_GUARD_CORE });
    const blocked = decisionOf(
      await runPreToolUseChain({ tool_name: 'exec_command', tool_input: { command: 'echo STUB_BLOCK' } }),
    );
    expect(blocked.decision).toBe('deny');
    expect(blocked.reason).toContain('stub hard-block');

    // gate + IS_NANOCLAW false (stub) → fail-closed deny for the gated command.
    const gated = decisionOf(
      await runPreToolUseChain({ tool_name: 'exec_command', tool_input: { command: 'echo STUB_GATE' } }),
    );
    expect(gated.decision).toBe('deny');

    const allowed = decisionOf(
      await runPreToolUseChain({ tool_name: 'exec_command', tool_input: { command: 'echo benign-ok' } }),
    );
    expect(allowed.decision).toBeUndefined();
  });
});

// ── E5: Codex file-protection — fail-closed + export-validation ──
describe('E5 codex file-protection — fail-closed', () => {
  let savedSkip: string | undefined;
  beforeEach(() => {
    savedSkip = process.env.SKIP_FILE_PROTECTION;
    delete process.env.SKIP_FILE_PROTECTION;
  });
  afterEach(() => {
    resetGuardCorePathsForTest();
    if (savedSkip === undefined) delete process.env.SKIP_FILE_PROTECTION;
    else process.env.SKIP_FILE_PROTECTION = savedSkip;
  });

  it('test_codex_fileprot_fail_closed_missing_core', async () => {
    // Missing core → an EDIT tool call denies; the FP path derives from the
    // (nonexistent) guard-core dir so it can't import.
    setGuardCorePathsForTest({ destructive: '/nonexistent/block-destructive-core.ts' });
    const out = await runPreToolUseChain({ tool_name: 'Write', tool_input: { file_path: 'src/anything.ts' } });
    const d = decisionOf(out);
    expect(d.decision).toBe('deny');
    expect(d.reason).toContain('file-protection unavailable');
  });

  it('missing core still passes non-edit tools through', async () => {
    // File-protection only governs edit tools; a non-edit tool is unaffected by
    // a missing FP core. (The Bash chain is separate; WebFetch hits the FP path.)
    setGuardCorePathsForTest({ destructive: '/nonexistent/block-destructive-core.ts' });
    const out = await runPreToolUseChain({ tool_name: 'WebFetch', tool_input: { url: 'https://example.com' } });
    expect(decisionOf(out).decision).toBeUndefined();
  });

  it('test_codex_fileprot_fail_closed_malformed', async () => {
    // EDIT_TOOLS not a Set / checkEditProtection not a fn → reject → deny edits.
    setGuardCorePathsForTest({ destructive: MALFORMED_CORE });
    const out = await runPreToolUseChain({ tool_name: 'apply_patch', tool_input: { input: '*** Add File: x.ts' } });
    const d = decisionOf(out);
    expect(d.decision).toBe('deny');
    expect(d.reason).toContain('file-protection unavailable');
    expect(d.reason).toContain('as EDIT_TOOLS');
  });

  it('denies an edit when checkEditProtection is not a function, naming it', async () => {
    setGuardCorePathsForTest({
      fileProtection: new URL('./__test-fixtures__/fp-malformed-check/file-protection-core.ts', import.meta.url).pathname,
    });
    const d = decisionOf(await runPreToolUseChain({ tool_name: 'Write', tool_input: { file_path: 'src/x.ts' } }));
    expect(d.decision).toBe('deny');
    expect(d.reason).toContain('has no function checkEditProtection');
  });

  it('test_codex_fileprot_throwing_check_denies', async () => {
    // Valid shape but checkEditProtection throws → caught → deny.
    setGuardCorePathsForTest({ destructive: THROWING_CORE });
    const out = await runPreToolUseChain({ tool_name: 'Write', tool_input: { file_path: 'src/anything.ts' } });
    const d = decisionOf(out);
    expect(d.decision).toBe('deny');
    expect(d.reason).toContain('file-protection check errored');
  });

  it('test_codex_fileprot_ignores_skip_env: the hook env cannot switch file protection off', async () => {
    // The hook process runs with the env of whoever started codex, so SKIP_FILE_PROTECTION there is the caller's.
    process.env.SKIP_FILE_PROTECTION = '1';
    setGuardCorePathsForTest({ destructive: STUB_GUARD_CORE });
    const protectedEdit = await runPreToolUseChain({
      tool_name: 'Write',
      tool_input: { file_path: 'app/STUB_PROTECTED.env' },
    });
    expect(decisionOf(protectedEdit).decision).toBe('deny');

    setGuardCorePathsForTest({ destructive: '/nonexistent/block-destructive-core.ts' });
    const missingCore = await runPreToolUseChain({ tool_name: 'Write', tool_input: { file_path: 'x.ts' } });
    expect(decisionOf(missingCore).decision).toBe('deny');
  });

  it('test_codex_fileprot_happy_path', async () => {
    // Valid core: protected path denies, safe path allows (existing contract).
    setGuardCorePathsForTest({ destructive: STUB_GUARD_CORE });
    const blocked = await runPreToolUseChain({
      tool_name: 'Write',
      tool_input: { file_path: 'config/STUB_PROTECTED.yaml' },
    });
    expect(decisionOf(blocked).decision).toBe('deny');
    const allowed = await runPreToolUseChain({ tool_name: 'Write', tool_input: { file_path: 'src/index.ts' } });
    expect(decisionOf(allowed).decision).toBeUndefined();
  });
});

// ── E6 (Codex side): dispatch coverage at the real entrypoint ──
describe('E6 codex dispatch — each guard + uniform fail-closed', () => {
  afterEach(() => {
    resetGuardCorePathsForTest();
  });

  it('test_codex_dispatch_each_guard', async () => {
    setGuardCorePathsForTest({ destructive: STUB_GUARD_CORE });
    // Drive runPreToolUseChain (the real codex entrypoint) over each migrated
    // guard; assert per-gate block + a benign allow through the same chain.
    type Case = { name: string; tool: string; input: Record<string, unknown>; expectDeny: boolean };
    const cases: Case[] = [
      // denylist (SDK_DISALLOWED_TOOLS) — first hook in preToolUseHook.
      { name: 'denylist:CronCreate', tool: 'CronCreate', input: {}, expectDeny: true },
      // The three command checks (chain hooks), each answered by the stub core.
      { name: 'self-approval', tool: 'exec_command', input: { command: 'echo STUB_SELF_APPROVAL' }, expectDeny: true },
      { name: 'snowflake', tool: 'exec_command', input: { command: 'echo STUB_SNOWFLAKE' }, expectDeny: true },
      { name: 'git-clone', tool: 'exec_command', input: { command: 'echo STUB_GIT_CLONE' }, expectDeny: true },
      // destructive core (post-chain guard)
      { name: 'destructive', tool: 'exec_command', input: { command: 'echo STUB_BLOCK' }, expectDeny: true },
      // file-protection (non-Bash edit tool)
      { name: 'file-protection', tool: 'Write', input: { file_path: 'a/STUB_PROTECTED.env' }, expectDeny: true },
      // benign passthrough
      { name: 'benign-bash', tool: 'exec_command', input: { command: 'ls -la' }, expectDeny: false },
      { name: 'benign-edit', tool: 'Write', input: { file_path: 'src/index.ts' }, expectDeny: false },
    ];
    for (const c of cases) {
      const d = decisionOf(await runPreToolUseChain({ tool_name: c.tool, tool_input: c.input }));
      if (c.expectDeny) {
        // `denied` covers both deny shapes (top-level block + permissionDecision).
        expect(d.denied, `${c.name} should be denied`).toBe(true);
      } else {
        expect(d.denied, `${c.name} should be allowed`).toBe(false);
      }
    }
  });

  it('test_codex_denylist_chain_dispatched', async () => {
    // The tool denylist is dispatched via preToolUseHook (runner.ts:222, first
    // hook). A disallowed tool returns decision:'block' before any guard runs.
    setGuardCorePathsForTest({ destructive: STUB_GUARD_CORE });
    const out = (await runPreToolUseChain({ tool_name: 'CronCreate', tool_input: {} })) as { decision?: string };
    expect(out.decision).toBe('block');
  });

  it('test_codex_dispatch_uniform_fail_closed_both_cores', async () => {
    // Both the destructive core AND the file-protection core fail CLOSED in the
    // same direction when missing: bash command denies, edit denies.
    setGuardCorePathsForTest({ destructive: '/nonexistent/block-destructive-core.ts' });
    const bash = decisionOf(
      await runPreToolUseChain({ tool_name: 'exec_command', tool_input: { command: 'echo hi' } }),
    );
    expect(bash.decision).toBe('deny');
    const edit = decisionOf(await runPreToolUseChain({ tool_name: 'Write', tool_input: { file_path: 'src/x.ts' } }));
    expect(edit.decision).toBe('deny');

    // Same uniform direction under malformed cores.
    setGuardCorePathsForTest({ destructive: MALFORMED_CORE });
    const bash2 = decisionOf(
      await runPreToolUseChain({ tool_name: 'exec_command', tool_input: { command: 'echo hi' } }),
    );
    expect(bash2.decision).toBe('deny');
    const edit2 = decisionOf(
      await runPreToolUseChain({ tool_name: 'apply_patch', tool_input: { input: '*** Add File: y.ts' } }),
    );
    expect(edit2.decision).toBe('deny');
  });
});

describe('runPreToolUseChain — one approval card per tool call (#833)', () => {
  // In a Codex container this chain and the plugin's codex-guard.ts BOTH run on
  // every tool call, concurrently, with the same tool_use_id (codex-rs 0.154.0
  // `hooks/src/engine/dispatcher.rs`; measured 0.7 ms apart). The shared core
  // collapses them to one approval card by keying its claim on that id — which
  // only works if this chain actually FORWARDS it.
  const FIXTURE = new URL('./__test-fixtures__/gate-tooluseid/block-destructive-core.ts', import.meta.url).pathname;
  const SINK = `/tmp/nanoclaw-gate-arg-${process.pid}.json`;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of ['NANOCLAW_TEST_GATE_ARG_SINK']) saved[k] = process.env[k];
    setGuardCorePathsForTest({ destructive: FIXTURE });
    process.env.NANOCLAW_TEST_GATE_ARG_SINK = SINK;
    for (const f of [SINK, `${SINK}.evaluate`, `${SINK}.requests`]) {
      try {
        require('fs').unlinkSync(f);
      } catch {
        /* fresh */
      }
    }
  });
  afterEach(() => {
    resetGuardCorePathsForTest();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const f of [SINK, `${SINK}.evaluate`, `${SINK}.requests`]) {
      try {
        require('fs').unlinkSync(f);
      } catch {
        /* already gone */
      }
    }
  });

  const recorded = (): { toolUseId: string | null; cwd: string | null } =>
    JSON.parse(require('fs').readFileSync(SINK, 'utf-8')) as { toolUseId: string | null; cwd: string | null };
  const evaluatedIn = (): Array<string | null> =>
    (require('fs').readFileSync(`${SINK}.evaluate`, 'utf-8') as string)
      .trim()
      .split('\n')
      .map((line) => (JSON.parse(line) as { cwd: string | null }).cwd);

  it('forwards codex’s tool_use_id into the session-DB gate', async () => {
    await runPreToolUseChain({
      tool_name: 'exec_command',
      tool_input: { command: 'echo gated' },
      tool_use_id: 'exec-30d6d4d2-4cdf-417a-a44c-5497d38b905d',
    });
    expect(recorded().toolUseId).toBe('exec-30d6d4d2-4cdf-417a-a44c-5497d38b905d');
  });

  it('survives a payload with NO tool_use_id — the gate still runs, unkeyed', async () => {
    // Older codex, or a non-Codex caller. The claim is skipped and behaviour is
    // exactly what it was before: a card of its own. Never a skipped gate.
    const out = (await runPreToolUseChain({
      tool_name: 'exec_command',
      tool_input: { command: 'echo gated' },
    })) as { hookSpecificOutput?: { permissionDecision?: string } };
    expect(recorded().toolUseId).toBeNull();
    // The gate ran and approved; nothing was denied for want of an id.
    expect(out.hookSpecificOutput?.permissionDecision).not.toBe('deny');
  });

  it('forwards the id codex supplied, not one derived from the rewritten command', async () => {
    // createBashCommandRewriteHook can rewrite the command earlier in this chain. The
    // claim key must still be built from the RAW tool_use_id — the plugin
    // adapter keys on that same raw value, and any divergence silently gives
    // each chain its own card again.
    await runPreToolUseChain({
      tool_name: 'exec_command',
      tool_input: { command: 'echo gated' },
      tool_use_id: 'exec-raw-id',
    });
    expect(recorded().toolUseId).toBe('exec-raw-id');
  });

  // The plugin's codex-guard judges and describes the command where it runs: the hook cwd joined with the call's
  // workdir. The card names that directory, so a chain judging anywhere else files a request the plugin's cannot
  // match, and the human gets two cards for one tool call.
  it.each([
    ['a relative workdir', { workdir: 'api' }, '/workspace/worktrees/acme-app/api'],
    ['an absolute workdir', { workdir: '/workspace/other' }, '/workspace/other'],
    ['no workdir', {}, '/workspace/worktrees/acme-app'],
  ])('judges and gates the command in the directory it runs in, given %s', async (_label, extra, expected) => {
    await runPreToolUseChain({
      tool_name: 'exec_command',
      tool_input: { command: 'echo gated', ...extra },
      cwd: '/workspace/worktrees/acme-app',
      tool_use_id: 'exec-cwd',
    });
    // The second handler of the same tool call: the plugin stages its request with the directory it resolves. The core
    // joins a peer's card only for an identical request, so the distinct requests filed are the cards a human sees.
    const core = (await import(FIXTURE)) as { runNanoclawGate: (...a: unknown[]) => string };
    core.runNanoclawGate('echo gated', 'stub gated command', undefined, 'exec-cwd', expected);
    const requests = require('fs').readFileSync(`${SINK}.requests`, 'utf-8').trim().split('\n');
    expect(new Set(requests).size).toBe(1);
    expect(recorded().cwd).toBe(expected);
    // The verdict before the gate and the re-check after its approval.
    expect(evaluatedIn()).toEqual([expected, expected]);
  });
});

describe('runPreToolUseChain — the verdict is the one for the directory the command runs in', () => {
  // The plugin's codex-guard judges the hook cwd joined with the call's workdir, lexically. A check that depends on the
  // directory must give this chain the same verdict, so a refusal in the workdir refuses under both handlers.
  const FIXTURE = new URL('./__test-fixtures__/gate-cwd-verdict/block-destructive-core.ts', import.meta.url).pathname;
  const fs = require('fs') as typeof import('fs');
  const os = require('os') as typeof import('os');
  const nodePath = require('path') as typeof import('path');
  let root = '';
  let sink = '';
  const saved = process.env.NANOCLAW_TEST_GATE_ARG_SINK;

  beforeEach(() => {
    root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'codex-cwd-verdict-'));
    // A clean checkout the hook runs from, a checkout with a conflict in progress, and a link to the conflicted one.
    fs.mkdirSync(nodePath.join(root, 'hook', '.git'), { recursive: true });
    fs.mkdirSync(nodePath.join(root, 'conflicted', '.git'), { recursive: true });
    fs.writeFileSync(nodePath.join(root, 'conflicted', '.git', 'MERGE_HEAD'), 'abc\n');
    fs.symlinkSync(nodePath.join(root, 'conflicted'), nodePath.join(root, 'hook', 'linked'));
    sink = nodePath.join(root, 'sink');
    process.env.NANOCLAW_TEST_GATE_ARG_SINK = sink;
    setGuardCorePathsForTest({ destructive: FIXTURE });
  });
  afterEach(() => {
    resetGuardCorePathsForTest();
    if (saved === undefined) delete process.env.NANOCLAW_TEST_GATE_ARG_SINK;
    else process.env.NANOCLAW_TEST_GATE_ARG_SINK = saved;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const lines = (file: string): Array<{ cwd: string | null }> =>
    fs.existsSync(file)
      ? fs.readFileSync(file, 'utf-8').trim().split('\n').map((l) => JSON.parse(l) as { cwd: string | null })
      : [];
  const decision = (out: unknown): string | undefined =>
    (out as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision;
  const pluginVerdict = async (command: string, cwd: string): Promise<string> =>
    ((await import(FIXTURE)) as { evaluateBashCommand: (c: string, o: { cwd: string }) => { action: string } })
      .evaluateBashCommand(command, { cwd }).action;

  it.each([
    ['a conflicted workdir under a clean hook cwd', 'conflicted', 'conflicted'],
    ['a workdir that links to the conflicted checkout, kept as written', 'linked', 'hook/linked'],
  ])('refuses %s under both handlers, and stages no card', async (_label, workdir, judged) => {
    const hookCwd = nodePath.join(root, 'hook');
    const expected = nodePath.join(root, judged);
    const out = await runPreToolUseChain({
      tool_name: 'exec_command',
      tool_input: { command: 'git add -A', workdir: workdir === 'conflicted' ? '../conflicted' : workdir },
      cwd: hookCwd,
      tool_use_id: 'exec-verdict',
    });
    expect(decision(out)).toBe('deny');
    expect(lines(`${sink}.evaluate`).map((l) => l.cwd)).toEqual([expected]);
    expect(lines(`${sink}.requests`)).toEqual([]);
    expect(await pluginVerdict('git add -A', expected)).toBe('block');
  });

  it('gates, rather than refuses, the same command in the clean hook checkout', async () => {
    const hookCwd = nodePath.join(root, 'hook');
    const out = await runPreToolUseChain({
      tool_name: 'exec_command',
      tool_input: { command: 'git add -A' },
      cwd: hookCwd,
      tool_use_id: 'exec-clean',
    });
    expect(decision(out)).not.toBe('deny');
    expect(lines(`${sink}.requests`)).toEqual([{ toolUseId: 'exec-clean', cwd: hookCwd }]);
  });

  it.each([
    ['no workdir', {}, () => ''],
    ['a relative workdir', { workdir: 'api' }, () => nodePath.resolve(process.cwd(), 'api')],
  ])('an empty hook cwd with %s is judged where the plugin judges it', async (_label, extra, expected) => {
    await runPreToolUseChain({
      tool_name: 'exec_command',
      tool_input: { command: 'echo gated', ...extra },
      cwd: '',
      tool_use_id: 'exec-empty',
    });
    expect(lines(`${sink}.requests`)).toEqual([{ toolUseId: 'exec-empty', cwd: expected() }]);
    expect(lines(`${sink}.evaluate`).map((l) => l.cwd)).toEqual([expected(), expected()]);
  });
});

describe('runPreToolUseChain — a Codex argv is read by the loaded guard core', () => {
  const FIXTURE = new URL('./__test-fixtures__/guard-command-recorder/block-destructive-core.ts', import.meta.url)
    .pathname;
  let sink = '';
  const saved = process.env.NANOCLAW_TEST_GUARD_COMMAND_SINK;
  beforeEach(() => {
    setGuardCorePathsForTest({ destructive: FIXTURE });
    sink = `/tmp/nanoclaw-argv-reader-${process.pid}.jsonl`;
    require('fs').rmSync(sink, { force: true });
    process.env.NANOCLAW_TEST_GUARD_COMMAND_SINK = sink;
  });
  afterEach(() => {
    resetGuardCorePathsForTest();
    require('fs').rmSync(sink, { force: true });
    if (saved === undefined) delete process.env.NANOCLAW_TEST_GUARD_COMMAND_SINK;
    else process.env.NANOCLAW_TEST_GUARD_COMMAND_SINK = saved;
  });

  it.each([
    ['command', ['bash', '-l', '-c', 'git status']],
    ['cmd', ['bash', '-c', '--', 'git status']],
  ])('argv given as %s', async (field, argv) => {
    await runPreToolUseChain({ tool_name: 'exec_command', tool_input: { [field]: argv } });
    const seen = (require('fs').readFileSync(sink, 'utf8') as string)
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(seen).toEqual([`core-read:${JSON.stringify(argv)}`]);
  });
});
