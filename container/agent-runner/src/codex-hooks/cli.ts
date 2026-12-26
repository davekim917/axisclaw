#!/usr/bin/env bun
/**
 * Malformed stdin or an unknown event exits 2, which Codex treats as a block. Codex runs the tool when a PreToolUse
 * hook throws, crashes or prints nothing, so once the event is known every failure here still answers: deny for the
 * tools the guards exist for and for a call whose tool it cannot read, allow for the rest. PostToolUse failures stay
 * soft. The runner and the mailbox are imported only after the failure handlers exist, so a module that fails to
 * load is answered too. A failure is recorded by a detached process, so the answer never waits on the mailbox.
 */
import { spawn } from 'node:child_process';

import { hookFailureDenyReason, recordHookFailure, summarizeHookError, type HookFailureStage } from './hook-failure.js';
import type { CodexHookInput, HookEvent } from './runner.js';
import { isGuardedCodexTool } from './tool-names.js';

/** argv[2] for the detached process that records a failure; argv[3] is its JSON payload. */
const RECORD_EVENT = 'RecordHookFailure';

const STAGES: HookFailureStage[] = ['module load', 'mailbox start', 'hook chain'];
const DENY_BY_STAGE = new Map(
  STAGES.map((s) => [
    s,
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: hookFailureDenyReason(s, 'cause in the hook log'),
      },
    }),
  ]),
);
const ALLOW = '{"continue":true}';
const NOT_RESTORED = JSON.stringify({
  hookSpecificOutput: {
    hookEventName: 'SessionStart',
    additionalContext:
      '[system] Context was just compacted, and part of what follows a compaction could not be put back. The memory ' +
      'index and services come with the next message. Read your task list in the thread before you send it again.',
  },
});
const DENY_UNREADABLE_TOOL = JSON.stringify({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'deny',
    permissionDecisionReason: 'BLOCKED: the hook input names no tool, so the guard cannot check this call.',
  },
});

const eventArg = process.argv[2];
/** A Claude the agent started, rather than Codex (container/claude-system/guard.sh). */
const headlessClaude = process.argv[3] === 'headless';
let stage: HookFailureStage = 'module load';
let tool: string | undefined;
let answered = false;

function answer(json: string): void {
  if (answered) return;
  process.stdout.write(json);
  answered = true;
}

async function startMailbox(): Promise<void> {
  // Module barrel — loads registration modules, including the singular mailbox slot.
  await import('../modules/index.js');
  const { getAgentMailbox, readMailboxContext } = await import('../mailbox/index.js');
  await getAgentMailbox().start(await readMailboxContext());
}

function fail(err: unknown): never {
  const deny = eventArg === 'PreToolUse' && (tool === undefined || headlessClaude || isGuardedCodexTool(tool));
  answer(deny ? (DENY_BY_STAGE.get(stage) as string) : eventArg === 'SessionStart' ? NOT_RESTORED : ALLOW);
  try {
    const detail = summarizeHookError(err);
    process.stderr.write(`[codex-hook] runtime error in ${eventArg} at ${stage}: ${detail}\n`);
    if (eventArg === 'PreToolUse' || eventArg === 'SessionStart') {
      const what = eventArg === 'SessionStart' ? `compaction restore: ${process.argv[3]}` : (tool ?? '(unreadable)');
      const payload = JSON.stringify({ stage, detail, tool: what, decision: deny ? 'deny' : 'allow', event: eventArg });
      spawn(process.execPath, [...process.execArgv, process.argv[1], RECORD_EVENT, payload], {
        detached: true,
        stdio: 'ignore',
      }).unref();
    }
  } catch {
    // The answer is out; a failure to describe or record it must not change it.
  }
  process.exit(0);
}

async function record(payload: string): Promise<void> {
  const { stage: s, detail, tool: t, decision, event } = JSON.parse(payload) as {
    event: string;
    stage: HookFailureStage;
    detail: string;
    tool: string;
    decision: 'deny' | 'allow';
  };
  await startMailbox();
  await recordHookFailure(s, detail, { tool: t, decision }, event);
}

/** Codex shortens a longer hook text and points to a file: its limit is 2,500 tokens, counted as four bytes each. */
const CONTEXT_MAX_BYTES = 10_000;

/** One text that goes back after a compaction (argv[3]). A headless run starts cold and has none of it. */
async function restoreAfterCompaction(): Promise<void> {
  const { HEADLESS_DEPTH_ENV } = await import('../cli/headless-depth.js');
  if (process.env[HEADLESS_DEPTH_ENV]) return;
  const { compactionTexts, textWithinBytes } = await import('../compaction-context.js');
  stage = 'mailbox start';
  await startMailbox();
  stage = 'hook chain';
  const part = compactionTexts()[process.argv[3] as keyof ReturnType<typeof compactionTexts>];
  const additionalContext = textWithinBytes(part, CONTEXT_MAX_BYTES);
  if (!additionalContext) return;
  answer(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext } }));
}

async function main(): Promise<void> {
  if (eventArg === RECORD_EVENT) {
    await record(process.argv[3] ?? '{}').catch(() => {});
    process.exit(0);
  }
  if (eventArg !== 'SessionStart' && eventArg !== 'PreToolUse' && eventArg !== 'PostToolUse' && eventArg !== 'PostToolUseFailure') {
    process.stderr.write(`[codex-hook] unknown event: ${eventArg ?? '(none)'}\n`);
    process.exit(2);
  }
  process.on('uncaughtException', fail);
  process.on('unhandledRejection', fail);
  if (eventArg === 'SessionStart') {
    await restoreAfterCompaction().catch(fail);
    return;
  }

  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  if (!raw.trim()) {
    if (eventArg === 'PreToolUse') fail(new Error('empty hook input'));
    answer(ALLOW);
    return;
  }

  let input: CodexHookInput;
  try {
    input = JSON.parse(raw) as CodexHookInput;
  } catch (err) {
    process.stderr.write(`[codex-hook] invalid stdin JSON: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(2);
  }
  if (input && typeof input === 'object' && typeof input.tool_name === 'string' && input.tool_name.trim() !== '') {
    tool = input.tool_name;
  }
  if (eventArg === 'PreToolUse' && tool === undefined) {
    answer(DENY_UNREADABLE_TOOL);
    process.exit(0);
  }

  try {
    const { runHookForCodex } = await import('./runner.js');
    stage = 'mailbox start';
    // Separate process from the runner: without its own mailbox the email gate throws, denying every gated command.
    await startMailbox();
    stage = 'hook chain';
    const result = await runHookForCodex(eventArg as HookEvent, input, headlessClaude);
    answer(JSON.stringify(result));
  } catch (err) {
    fail(err);
  }
}

void main();
