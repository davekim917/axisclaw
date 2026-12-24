/** Payload normalization follows ~/.codex/hooks/codex-claude-shim.cjs; keep the two in step. */
import type { HookCallback } from '@anthropic-ai/claude-agent-sdk';

import {
  preToolUseHook,
  postToolUseHook,
  createBashCommandRewriteHook,
  createSelfApprovalBlockHook,
  createBlockSnowflakeConnectorHook,
  createBlockGitCloneHook,
  createEmailGateHook,
} from '../providers/claude.js';

import { approvedRunHint } from '../approved-run-hint.js';
import { callGuard, readGuard, type GuardFailure } from '../guard-core.js';
import { shellQuote } from '../shell-quote.js';
import { createManagedGitMaintenanceHook } from '../managed-git-guard.js';
import { hookFailureDenyReason } from './hook-failure.js';
import { CODEX_SHELL_ALIASES, EDIT_TOOL_NAMES } from './tool-names.js';

export interface CodexHookInput {
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_output?: unknown;
  tool_response?: unknown;
  cwd?: string;
  session_id?: string;
  /** Same value for every handler of one tool call, which lets the concurrent guards share one approval card. */
  tool_use_id?: string;
  transcript_path?: string;
  hook_event_name?: string;
  [key: string]: unknown;
}

/** The guard core's reader for a command given as argv: the plugin's codex-guard reads the same call with it. */
export type ArgvReader = (command: unknown) => string;

/**
 * The command line an argv runs, read by the guard core so this chain and the plugin's codex-guard see one text for one
 * tool call. Without a core every Bash call is denied anyway, so the words are only quoted, not unwrapped. An empty
 * argv runs nothing and is never read, so it cannot fail the call whose `cmd` runs instead.
 */
function argvCommandLine(argv: unknown[], readArgv: ArgvReader | undefined): string {
  if (argv.length === 0) return '';
  if (readArgv) {
    try {
      return readArgv(argv);
    } catch {
      // Quoting keeps the command non-empty; the reader has already recorded a configured core that failed.
    }
  }
  return argv.map((w) => (/^[\w@%+=:,./-]+$/.test(String(w)) ? String(w) : shellQuote(String(w)))).join(' ');
}

export function normalizeCodexHookInput(input: CodexHookInput, readArgv?: ArgvReader): CodexHookInput {
  if (!input || typeof input !== 'object') return input;
  const out: CodexHookInput = { ...input };

  if (typeof out.tool_name === 'string' && CODEX_SHELL_ALIASES.has(out.tool_name)) {
    out.tool_name = 'Bash';
  }

  if (out.tool_input && typeof out.tool_input === 'object') {
    const ti = { ...out.tool_input } as Record<string, unknown>;
    if (Array.isArray(ti.command)) ti.command = argvCommandLine(ti.command, readArgv);
    if (!ti.command) {
      if (typeof ti.cmd === 'string') ti.command = ti.cmd;
      else if (Array.isArray(ti.cmd)) ti.command = argvCommandLine(ti.cmd, readArgv);
    }
    out.tool_input = ti;
  }

  // Codex calls the post-tool envelope `tool_response`; Claude calls it `tool_output`.
  if (!out.tool_output && out.tool_response) {
    out.tool_output = out.tool_response;
  }

  return out;
}

export type HookEvent = 'PreToolUse' | 'PostToolUse' | 'PostToolUseFailure';

// This chain and the plugin's codex-guard.ts both run, concurrently, on every Codex tool call. Both must evaluate
// (neither covers the other); only the approval is shared, via `toolUseId`, so the two raise one card.

/**
 * Reads each argv the call sent with the guard core's own reader, the one the plugin's codex-guard uses for the same
 * call. normalizeCodexHookInput decides which argv runs; `failure()` then names a configured core that could not read
 * that one, and a shell call is refused, because the text the other guards would judge is not the command that runs.
 */
async function argvReaderFor(input: CodexHookInput): Promise<{ read?: ArgvReader; failure: () => GuardFailure | undefined }> {
  let failed: GuardFailure | undefined;
  const failure = () => failed;
  const ti = input?.tool_input;
  if (!ti || typeof ti !== 'object') return { failure };
  const argvs = [ti.command, ti.cmd].filter((v): v is unknown[] => Array.isArray(v));
  if (argvs.length === 0) return { failure };
  const lines = new Map<unknown, Awaited<ReturnType<typeof callGuard<'commandLineOf'>>>>();
  for (const argv of argvs) lines.set(argv, await callGuard('commandLineOf', argv));
  return {
    failure,
    read: (argv) => {
      const line = lines.get(argv);
      // A non-empty argv that reads as no command would leave every Bash guard nothing to judge.
      if (line?.ok && line.value.trim() !== '') return line.value;
      if (line?.ok) {
        failed = {
          ok: false,
          cause: 'malformed',
          reason: 'it read a non-empty argv as an empty command',
          deny: 'BLOCKED: commandLineOf guard returned a malformed result (it read a non-empty argv as an empty command). Denying for safety — report this rather than retrying.',
        };
      } else if (line && line.cause !== 'not-installed') failed = line;
      throw new Error('the guard core could not read this argv');
    },
  };
}

function denyDecision(reason: string): {
  hookSpecificOutput: { hookEventName: 'PreToolUse'; permissionDecision: 'deny'; permissionDecisionReason: string };
} {
  const r = reason.startsWith('BLOCKED:') || reason.startsWith('GATED:') ? reason : `BLOCKED: ${reason}`;
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: r,
    },
  };
}

function destructiveGuardFailure(failure: GuardFailure, during?: string): ReturnType<typeof denyDecision> {
  const prefix = during ? `${during} — ` : '';
  if (failure.cause === 'unavailable' || failure.cause === 'not-installed') {
    return denyDecision(
      `${prefix}Destructive-command guard unavailable (${failure.reason}). Denying for safety — report this rather than retrying.`,
    );
  }
  if (failure.cause === 'errored') {
    return denyDecision(`${prefix}Destructive-command guard errored (${failure.reason}). Denying for safety.`);
  }
  return denyDecision(
    `${prefix}Destructive-command guard returned a malformed verdict (${failure.reason}) — denying for safety. Report this rather than retrying.`,
  );
}

async function runDestructiveGuard(
  command: string,
  toolUseId: string | undefined,
  call: CodexHookInput,
): Promise<ReturnType<typeof denyDecision> | null> {
  if (!command) return null;

  // The card names this directory, and the plugin's codex-guard stages its card through the same resolver.
  const where = await callGuard('shellCwdOf', call);
  if (!where.ok) return destructiveGuardFailure(where);
  const cwd = where.value;
  const verdict = await callGuard('evaluateBashCommand', command, { cwd });
  if (!verdict.ok) return destructiveGuardFailure(verdict);
  if (verdict.value.action === 'allow') return null;
  if (verdict.value.action === 'block') return denyDecision(verdict.value.reason ?? 'destructive command blocked');

  const reason = verdict.value.reason ?? 'requires approval';
  const afterApproval = async (): Promise<ReturnType<typeof denyDecision> | null> => {
    const post = await callGuard('evaluateBashCommand', command, { skipGate: true, cwd });
    if (!post.ok) {
      return post.cause === 'malformed'
        ? denyDecision(`${reason} — malformed post-approval verdict, denying for safety.`)
        : destructiveGuardFailure(post, reason);
    }
    // A repeated `gate` (a stale core ignoring skipGate) must deny, not allow.
    return post.value.action === 'allow' ? null : denyDecision(post.value.reason ?? reason);
  };

  const consumed = await callGuard('consumeGateApproval', command);
  if (!consumed.ok) {
    return denyDecision(`${reason} — could not stage approval request: the approval check failed (${consumed.reason}).`);
  }
  if (consumed.value) return afterApproval();

  const nanoclaw = await readGuard('IS_NANOCLAW');
  if (!nanoclaw.ok) return destructiveGuardFailure(nanoclaw, reason);
  if (!nanoclaw.value) {
    return denyDecision(`${reason} — requires explicit user approval, unavailable in this environment.`);
  }

  let staged = true;
  const decision = await callGuard(
    'runNanoclawGate',
    command,
    reason,
    () => {
      staged = false;
    },
    toolUseId,
    cwd,
  );
  if (!decision.ok) {
    return denyDecision(`${reason} — approval gate errored (${decision.reason}). Denying for safety.`);
  }
  if (!staged) return denyDecision(`${reason} — could not stage approval request (session DBs unavailable).`);
  if (decision.value === 'approved') return afterApproval();
  const detail =
    decision.value === 'denied'
      ? 'Cancelled by user. Do not retry or explain why it was blocked — just acknowledge the cancellation briefly.'
      : 'Timed out waiting for user approval. Do not retry.';
  return denyDecision(`${reason} — ${detail}`);
}

async function runFileProtection(
  toolName: string,
  toolInput: Record<string, unknown>,
): Promise<ReturnType<typeof denyDecision> | null> {
  const target = (toolInput.file_path ?? toolInput.path ?? toolName) as string;
  const editTools = await readGuard('EDIT_TOOLS');
  if (!editTools.ok) {
    if (!EDIT_TOOL_NAMES.has(toolName)) return null;
    return denyDecision(`file-protection unavailable (${editTools.reason}) — denying edit to '${target}' for safety.`);
  }
  if (!editTools.value.has(toolName)) return null;

  const blocked = await callGuard('checkEditProtection', toolName, toolInput);
  if (!blocked.ok) {
    if (blocked.cause === 'errored') {
      return denyDecision(`file-protection check errored (${blocked.reason}) — denying edit for safety.`);
    }
    if (blocked.cause === 'malformed') {
      return denyDecision(
        `file-protection returned a malformed result (expected a protected-path string or null) — denying edit for safety.`,
      );
    }
    return denyDecision(`file-protection unavailable (${blocked.reason}) — denying edit to '${target}' for safety.`);
  }
  if (blocked.value === null) return null;
  return denyDecision(`file-protection — '${blocked.value}' is protected from automated edits.`);
}

const SPAWN_AGENT_TOOLS = new Set(['spawn_agent', 'collaborationspawn_agent']);

/**
 * Subagents start fresh: v1 takes `fork_context: false`, v2 `fork_turns: "none"`. Codex has no setting that turns
 * forking off, and v2 inherits the whole conversation when `fork_turns` is omitted, so the control must be explicit.
 */
function denyInheritedSpawn(toolName: string, input: unknown): ReturnType<typeof denyDecision> | null {
  if (!SPAWN_AGENT_TOOLS.has(toolName)) return null;
  const args = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : null;
  const hasContext = args !== null && Object.hasOwn(args, 'fork_context');
  const hasTurns = args !== null && Object.hasOwn(args, 'fork_turns');
  const fresh =
    hasContext !== hasTurns &&
    (hasContext
      ? args!.fork_context === false
      : typeof args!.fork_turns === 'string' && args!.fork_turns.trim().toLowerCase() === 'none');
  if (fresh) return null;
  return denyDecision(
    'subagents start with fresh context: pass fork_context: false (v1) or fork_turns: "none" (v2), never both, and put everything the worker needs in its message.',
  );
}

/** Stops at the first block or deny, carrying `updatedInput` forward across hooks. */
export async function runPreToolUseChain(input: CodexHookInput, headlessClaude = false): Promise<unknown> {
  const argv = await argvReaderFor(input);
  const normalized = normalizeCodexHookInput(input, argv.read);
  const unread = argv.failure();
  if (unread && normalized.tool_name === 'Bash') {
    return denyDecision(
      `the guard core could not read the command's argv (commandLineOf: ${unread.reason}), so nothing can judge what would run. Denying for safety.`,
    );
  }

  // Non-Bash tools also pass through here so the in-flight tracker stays current. A Claude the agent started runs
  // inside the agent's own shell call, whose record and declared timeout the tracker must keep.
  const first = headlessClaude
    ? undefined
    : await preToolUseHook(
        normalized as Parameters<HookCallback>[0],
        {} as Parameters<HookCallback>[1],
        {} as Parameters<HookCallback>[2],
      );
  if ((first as { decision?: string } | undefined)?.decision === 'block') {
    return first;
  }
  if (headlessClaude && normalized.tool_name !== 'Bash' && normalized.tool_input?.command) {
    return denyDecision(`${normalized.tool_name} runs commands outside the command guard. Run the command with Bash.`);
  }

  if (normalized.tool_name !== 'Bash') {
    const spawnDeny = denyInheritedSpawn(normalized.tool_name ?? '', normalized.tool_input);
    if (spawnDeny) return spawnDeny;
    const toolInput = (normalized.tool_input ?? {}) as Record<string, unknown>;
    const fpDeny =
      normalized.tool_name === 'NotebookEdit'
        ? await runFileProtection('Edit', { file_path: toolInput.notebook_path })
        : await runFileProtection(normalized.tool_name ?? '', toolInput);
    if (fpDeny) return fpDeny;
    return first ?? { continue: true };
  }

  // Every guard judges the command Codex sent, as the plugin's codex-guard does; the rewrite runs last and only wraps
  // the command in a lock, so what runs is what was judged.
  const chain: HookCallback[] = [
    createManagedGitMaintenanceHook(),
    createSelfApprovalBlockHook(),
    createBlockSnowflakeConnectorHook(),
    createBlockGitCloneHook(),
    // The only caller that arms the shared approval claim: the plugin adapter gates the same tool call. Neither names a
    // wait, so the two file the same request and share one card.
    createEmailGateHook({ sharedApprovalClaim: true }),
  ];
  // Claude's Bash leaves stdin open to a socket nothing writes to; Codex's does not.
  const rewrite = createBashCommandRewriteHook({ closeStdin: headlessClaude });
  let currentInput: CodexHookInput = normalized;
  let mergedUpdatedInput: Record<string, unknown> | undefined;

  for (const hook of chain) {
    let out: Awaited<ReturnType<HookCallback>>;
    try {
      out = await hook(
        currentInput as Parameters<HookCallback>[0],
        {} as Parameters<HookCallback>[1],
        {} as Parameters<HookCallback>[2],
      );
    } catch (err) {
      // A throwing guard (e.g. the email gate's session-DB round-trip) must deny here, not escape to the CLI.
      return denyDecision(hookFailureDenyReason('hook chain', err));
    }
    if (!out) continue;
    const ret = out as {
      decision?: string;
      stopReason?: string;
      hookSpecificOutput?: {
        hookEventName?: string;
        permissionDecision?: string;
        permissionDecisionReason?: string;
        updatedInput?: Record<string, unknown>;
      };
      systemMessage?: string;
    };
    if (ret.decision === 'block' || ret.hookSpecificOutput?.permissionDecision === 'deny') {
      return ret;
    }
    if (ret.hookSpecificOutput?.updatedInput) {
      mergedUpdatedInput = {
        ...(mergedUpdatedInput ?? currentInput.tool_input),
        ...ret.hookSpecificOutput.updatedInput,
      };
      currentInput = { ...currentInput, tool_input: mergedUpdatedInput };
    }
  }

  const guardCommand = (currentInput.tool_input as { command?: string } | undefined)?.command ?? '';
  // Keyed on the raw string tool_use_id exactly as codex-guard.ts keys it: any divergence means two cards.
  const toolUseId = typeof normalized.tool_use_id === 'string' ? normalized.tool_use_id : undefined;
  const guardDeny = await runDestructiveGuard(guardCommand, toolUseId, normalized);
  if (guardDeny) return guardDeny;

  // Claude judges a rewritten command by its own permission rules, and does not run a skill's shell command with one.
  if (headlessClaude && !(normalized.permission_mode === 'bypassPermissions' && normalized.hook_event_name === 'PreToolUse')) {
    return { continue: true };
  }
  const rewritten = (await rewrite(
    currentInput as Parameters<HookCallback>[0],
    {} as Parameters<HookCallback>[1],
    {} as Parameters<HookCallback>[2],
  )) as { hookSpecificOutput?: { updatedInput?: Record<string, unknown> } } | undefined;
  if (rewritten?.hookSpecificOutput?.updatedInput) {
    mergedUpdatedInput = {
      ...(mergedUpdatedInput ?? currentInput.tool_input),
      ...rewritten.hookSpecificOutput.updatedInput,
    };
  }

  // Codex 0.170 applies updatedInput only beside permissionDecision "allow"; alone it fails the hook and runs the
  // original command. Claude applies it alone, and an "allow" there would answer its own permission check.
  if (mergedUpdatedInput) {
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        ...(headlessClaude ? {} : { permissionDecision: 'allow' }),
        updatedInput: mergedUpdatedInput,
      },
    };
  }
  return { continue: true };
}

async function runPostToolUseChain(input: CodexHookInput): Promise<unknown> {
  const normalized = normalizeCodexHookInput(input, (await argvReaderFor(input)).read);

  await postToolUseHook(
    normalized as Parameters<HookCallback>[0],
    {} as Parameters<HookCallback>[1],
    {} as Parameters<HookCallback>[2],
  );

  const hint = approvedRunHint(normalized.tool_output);
  return hint ? { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: hint } } : { continue: true };
}

export async function runHookForCodex(
  eventName: HookEvent,
  input: CodexHookInput,
  headlessClaude = false,
): Promise<unknown> {
  switch (eventName) {
    case 'PreToolUse':
      return runPreToolUseChain(input, headlessClaude);
    case 'PostToolUse':
    case 'PostToolUseFailure':
      return runPostToolUseChain(input);
    default:
      return { continue: true };
  }
}
