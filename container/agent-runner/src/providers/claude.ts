import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash, randomUUID } from 'node:crypto';

import { z } from 'zod';
import {
  query as sdkQuery,
  type EffortLevel,
  type HookCallback,
  type PostToolUseHookInput,
  type PreCompactHookInput,
  type PreToolUseHookInput,
  type SDKResultError,
  type SDKResultSuccess,
  type SdkPluginConfig,
} from '@anthropic-ai/claude-agent-sdk';

import { clearContainerToolInFlight, setContainerToolInFlight } from '../db/container-state.js';
import { createApprovedRunHintHook } from '../approved-run-hint.js';
import { loadExcludedPlugins } from '../excluded-plugins.js';
import { isExcludedPluginPath, type ExcludedPlugins } from '../plugin-exclusions.js';
import { marketplaceSubPlugins } from '../plugin-marketplace.js';
import { recordRateLimitSamples, type AccountIdentity, type RateLimitSample } from '../modules/mailbox/index.js';
import { getCredentialRefusals, setCredentialRefusals } from '../modules/mailbox/session-state.js';
import type { MemorySessionHookRegistration } from '../memory/session-hook.js';
import { GATE_HOOK_KILL_MARGIN_S, MAX_GATE_WAIT_MS, UNNAMED_GATE_WAIT_MS } from '../gate-wait.js';
import { appendActiveRuntimeContext } from '../runtime-context.js';
import { recordContextTokens, recordServedModel, recordSubagent } from '../turn-status.js';

/**
 * Tokens occupying the context window. Anthropic's three prompt counters are DISJOINT (`input_tokens` is only the
 * uncached remainder), so occupancy is their SUM; in codex.ts cached is a subset of input and must not be added.
 * Returns 0 when nothing is usable, which `recordContextTokens` ignores.
 */
export function claudeContextOccupancy(
  usage:
    | {
        input_tokens?: number | null;
        cache_read_input_tokens?: number | null;
        cache_creation_input_tokens?: number | null;
      }
    | null
    | undefined,
): number {
  if (!usage) return 0;
  const count = (value: number | null | undefined): number =>
    typeof value === 'number' && Number.isFinite(value) ? value : 0;
  return count(usage.input_tokens) + count(usage.cache_read_input_tokens) + count(usage.cache_creation_input_tokens);
}
import { TIMEZONE, formatLocalStamp } from '../timezone.js';
import { CLAUDE_FAMILY_ALIAS_ENV } from './model-vocabulary.js';
import { shimCwd } from './cwd-shim.js';
import { attachTurnEffort } from './turn-effort.js';
import { formatBlockquoteLabel, thinkingForwardingEnabled, truncate } from './thinking-labels.js';
import { registerProvider, registerProviderConfigSchema } from './provider-registry.js';
import { MCP_HEADER_ONLY_SECRET_VARS } from './secret-env.js';
import { oauthCredentialRing, type CredentialSlot } from './claude-credential-ring.js';
import {
  isCredentialRejection,
  QUOTA_EMBEDDED_RE,
  QUOTA_RESULT_RE,
  SUBSCRIPTION_BLOCKED_EMBEDDED_RE,
  SUBSCRIPTION_BLOCKED_RE,
} from './claude-review-classification.js';
export {
  QUOTA_EMBEDDED_RE,
  QUOTA_RESULT_RE,
  SUBSCRIPTION_BLOCKED_EMBEDDED_RE,
  SUBSCRIPTION_BLOCKED_RE,
} from './claude-review-classification.js';
import type {
  AgentProvider,
  AgentQuery,
  McpServerConfig,
  ProviderEvent,
  ProviderOptions,
  QueryInput,
  TurnContext,
  TurnUsageInfo,
} from './types.js';
import { autoCommitDirtyWorktrees } from '../worktree-autosave.js';
import { withCodexShimPath } from '../codex-shim-path.js';
import { guardCorePaths, importGuardCore } from '../guard-core-paths.js';
import { shellQuote } from '../shell-quote.js';
import { createManagedGitMaintenanceHook } from '../managed-git-guard.js';
import { readResumedModelUsage } from './claude-cost-state.js';
import { transcriptContainsUserText } from './claude-transcript-prompt.js';

export const CLAUDE_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const satisfies readonly EffortLevel[];
type ClaudeEffortLevel = (typeof CLAUDE_EFFORT_LEVELS)[number];
type ExactUnion<Left, Right> = [Exclude<Left, Right>, Exclude<Right, Left>] extends [never, never] ? true : false;
type ClaudeEffortLevelsMatchSdk = ExactUnion<ClaudeEffortLevel, EffortLevel>;
const claudeEffortLevelsMatchSdk: ClaudeEffortLevelsMatchSdk = true;
void claudeEffortLevelsMatchSdk;

export const claudeConfigSchema = z.strictObject({
  model: z.string().min(1).optional(),
  effort: z.enum(CLAUDE_EFFORT_LEVELS).optional(),
});

function log(msg: string): void {
  console.error(`[claude-provider] ${msg}`);
}

export interface SdkRateLimitInfo {
  status?: string;
  resetsAt?: number;
  rateLimitType?: string;
  utilization?: number;
  errorCode?: string;
  overageDisabledReason?: string;
  /** SDK-internal: read only through `unifiedWindowsToSamples`, which feature-detects the shape. */
  unifiedWindows?: unknown;
}

/**
 * The SDK reports `resetsAt` in epoch seconds or epoch ms (observed both).
 */
function resetsAtIso(resetsAt: number | undefined): string | null {
  if (typeof resetsAt !== 'number' || !Number.isFinite(resetsAt)) return null;
  const ms = resetsAt < 1e12 ? resetsAt * 1000 : resetsAt;
  return new Date(ms).toISOString();
}

/**
 * Rate-limit events are telemetry unless the SDK explicitly rejects the request.
 */
export function classifyRateLimitEvent(
  info: SdkRateLimitInfo | undefined,
): { message: string; classification: 'rate_limit' | 'quota'; resetAt: string | null } | null {
  if (info?.status !== 'rejected') return null;
  const outOfCredits = info.errorCode === 'credits_required' || info.overageDisabledReason === 'out_of_credits';
  const iso = resetsAtIso(info.resetsAt);
  const detail = iso ? ` (resets ${iso})` : '';
  const window = info.rateLimitType ? ` [${info.rateLimitType}]` : '';
  return {
    message: `${outOfCredits ? 'Out of credits' : 'Rate limit'}${window}${detail}`,
    classification: outOfCredits ? 'quota' : 'rate_limit',
    resetAt: iso,
  };
}

/**
 * Plan utilization per window, parsed by the CLI from the rate-limit headers of calls it already makes.
 *
 * Do not reintroduce a `/api/oauth/usage` pull (SDK `get_usage`): ring slots are scoped `user:inference` only, the
 * endpoint needs `user:profile`, and its 403s drain the per-token limiter into a ~1h 429.
 *
 * The field is SDK-internal and can change without notice: anything malformed yields no row, never a throw.
 * `utilization` is a 0-1 fraction that can exceed 1; `resetsAt` is epoch seconds.
 */
export function unifiedWindowsToSamples(windows: unknown, who: AccountIdentity): RateLimitSample[] {
  if (typeof windows !== 'object' || windows === null || Array.isArray(windows)) return [];
  const rows: RateLimitSample[] = [];
  for (const [limitType, window] of Object.entries(windows as Record<string, unknown>)) {
    if (typeof window !== 'object' || window === null) continue;
    const { utilization, resetsAt } = window as { utilization?: unknown; resetsAt?: unknown };
    if (typeof utilization !== 'number' || !Number.isFinite(utilization)) continue;
    rows.push({
      source: 'rate_limit_headers',
      ...who,
      subscriptionType: null,
      available: true,
      limitType,
      utilization,
      resetsAt: typeof resetsAt === 'number' ? resetsAtIso(resetsAt) : null,
      status: null,
    });
  }
  return rows;
}

let warnedNoUnifiedWindows = false;

export function _resetUnifiedWindowsWarningForTesting(): void {
  warnedNoUnifiedWindows = false;
}

/** Never throws: an SDK shape change must not fail the turn. */
export function rateLimitEventToSamples(info: SdkRateLimitInfo | undefined, who: AccountIdentity): RateLimitSample[] {
  const rows: RateLimitSample[] = [
    {
      source: 'rate_limit_event',
      ...who,
      subscriptionType: null,
      available: true,
      limitType: info?.rateLimitType ?? null,
      utilization: info?.utilization ?? null,
      resetsAt: resetsAtIso(info?.resetsAt),
      status: info?.status ?? null,
    },
  ];
  let windows: RateLimitSample[] = [];
  try {
    windows = unifiedWindowsToSamples(info?.unifiedWindows, who);
  } catch (err) {
    log(`unifiedWindows unreadable (top-level row only): ${err instanceof Error ? err.message : String(err)}`);
  }
  // Only an OAuth session carries windows (always absent for API-key, Bedrock and Vertex).
  if (windows.length === 0 && who.account !== null && !warnedNoUnifiedWindows) {
    warnedNoUnifiedWindows = true;
    log('rate_limit_event carried no usable unifiedWindows — recording the top-level reading only');
  }
  return rows.concat(windows);
}

/**
 * Operator-declared lane for an OAuth slot, from `CLAUDE_CODE_OAUTH_LANES` (`"1:agentic-primary,3:shared-dev"`).
 * Install policy, so never hardcoded here; null means "undeclared", not "agentic".
 */
export function laneForSlot(declaration: string | undefined, slotName: string | null): string | null {
  if (!declaration || !slotName) return null;
  const slot = slotName === 'CLAUDE_CODE_OAUTH_TOKEN' ? '1' : (OAUTH_FALLBACK_RE.exec(slotName)?.[1] ?? null);
  if (!slot) return null;
  for (const entry of declaration.split(',')) {
    const [n, ...rest] = entry.split(':');
    if (n.trim() === slot && rest.length > 0) return rest.join(':').trim() || null;
  }
  return null;
}

let sdkQueryOverride: typeof sdkQuery | null = null;

/** The image's pinned Claude Code; `undefined` lets the SDK run the CLI build it bundles. */
export const IMAGE_CLAUDE_CODE_EXECUTABLE = '/pnpm/claude';
let claudeCodeExecutable: string | undefined = IMAGE_CLAUDE_CODE_EXECUTABLE;

/** Test-only: a test outside the image has no `/pnpm/claude`. */
export function _setClaudeCodeExecutableForTesting(executable: string | undefined): void {
  claudeCodeExecutable = executable;
}

/** Test-only. A seam rather than `mock.module`, which Bun cannot undo across files. */
export function _setSdkQueryForTesting(impl?: typeof sdkQuery): void {
  sdkQueryOverride = impl ?? null;
}

const TASK_NOTIFICATION_EMOJI: Record<string, string> = {
  completed: '✅',
  failed: '❌',
  stopped: '⏹',
};

/**
 * The tool is `Agent` on this SDK; `Task` is the old name, kept so an older CLI still classifies. Drop neither.
 */
export const SUBAGENT_TOOL_NAMES = ['Agent', 'Task'] as const;

/**
 * The CLI matches a plain `A|B` list by EXACT name (only other shapes compile as an unanchored regex), so this
 * cannot leak onto `TaskOutput` / `TaskStop` / `TaskCreate`.
 */
export const SUBAGENT_TOOL_MATCHER = SUBAGENT_TOOL_NAMES.join('|');

/**
 * `task_notification` also fires for auto-backgrounded Bash, whose summary is the raw command text: forward only
 * subagent work. An absent tool name is a planned task not tied to one tool, so it is forwarded.
 */
export function shouldForwardTaskNotification(toolName: string | undefined): boolean {
  return toolName === undefined || (SUBAGENT_TOOL_NAMES as readonly string[]).includes(toolName);
}

export function deriveProgressLabels(message: unknown): string[] {
  if (!message || typeof message !== 'object') return [];
  const content = (message as { message?: { content?: unknown } }).message?.content;
  if (!Array.isArray(content)) return [];
  if (!thinkingForwardingEnabled()) return [];
  const labels: string[] = [];
  for (const block of content) {
    const b = block as { type?: string; thinking?: unknown };
    if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim().length > 0) {
      labels.push(formatBlockquoteLabel('💭', truncate(b.thinking)));
    }
  }
  return labels;
}

// Deferred SDK builtins that either sidestep nanoclaw's own scheduling or
// don't fit our async message-passing model (they're designed for Claude
// Code's interactive UI and would hang here).
//
// - CronCreate / CronDelete / CronList / ScheduleWakeup: we have durable
//   scheduling via `ncl tasks`.
// - AskUserQuestion: SDK returns a placeholder instead of blocking on a
//   real answer — we have mcp__nanoclaw__ask_user_question that persists
//   the question and blocks on the real reply.
// - EnterPlanMode / ExitPlanMode / EnterWorktree / ExitWorktree: Claude
//   Code UI affordances; in a headless container they'd appear stuck.
export const SDK_DISALLOWED_TOOLS = [
  'CronCreate',
  'CronDelete',
  'CronList',
  'ScheduleWakeup',
  'AskUserQuestion',
  'EnterPlanMode',
  'ExitPlanMode',
  'EnterWorktree',
  'ExitWorktree',
  'DesignSync',
  'ReportFindings',
];

// No `allowedTools`: it means auto-allow, not an include-filter, and bypassPermissions already allows every tool,
// so a list only risked prompts for newly added SDK tools. `disallowedTools` above is the explicit block list.

interface SDKUserMessage {
  type: 'user';
  message: { role: 'user'; content: string };
  parent_tool_use_id: null;
  session_id: string;
  uuid: ReturnType<typeof randomUUID>;
}

/**
 * Push-based async iterable for streaming user messages to the Claude SDK.
 */
class MessageStream {
  private queue: SDKUserMessage[] = [];
  private waiting: (() => void) | null = null;
  private done = false;
  /** Every uuid stamped here; matching echoes against it ignores ids the CLI mints for its own queued work. */
  readonly stamped = new Set<string>();
  /**
   * Stamped prompts no result has echoed yet. The CLI can answer a turn it started itself while one of these is
   * still queued, so this, not the turn count, says whether work is queued.
   */
  readonly outstanding = new Set<string>();
  /** Outstanding as of the last result: the only ids `settle()` may clear. */
  private settleable = new Set<string>();

  push(text: string): string {
    const uuid = randomUUID();
    this.stamped.add(uuid);
    this.outstanding.add(uuid);
    this.queue.push({
      type: 'user',
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
      session_id: '',
      uuid,
    });
    this.waiting?.();
    return uuid;
  }

  answer(echoed: string[]): string[] {
    const answered = [...new Set(echoed)].filter((id) => this.stamped.has(id));
    for (const id of answered) this.outstanding.delete(id);
    this.settleable = new Set(this.outstanding);
    return answered;
  }

  /**
   * The CLI went idle: a prompt outstanding since the last result was consumed with no echo (the CLI never idles
   * between queued turns). The snapshot is taken when the runner READS a result, so a push in that window can be
   * misattributed; excluding it instead would strand a truly unechoed prompt until the ceiling.
   */
  settle(): string[] {
    const settled = [...this.settleable].filter((id) => this.outstanding.has(id));
    for (const id of settled) this.outstanding.delete(id);
    this.settleable.clear();
    return settled;
  }

  end(): void {
    this.done = true;
    this.waiting?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    while (true) {
      while (this.queue.length > 0) {
        yield this.queue.shift()!;
      }
      if (this.done) return;
      await new Promise<void>((r) => {
        this.waiting = r;
      });
      this.waiting = null;
    }
  }
}

// ── Transcript archiving (PreCompact hook) ──

interface ParsedMessage {
  role: 'user' | 'assistant';
  content: string;
}

function parseTranscript(content: string): ParsedMessage[] {
  const messages: ParsedMessage[] = [];
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry.type === 'user' && entry.message?.content) {
        const text =
          typeof entry.message.content === 'string'
            ? entry.message.content
            : entry.message.content.map((c: { text?: string }) => c.text || '').join('');
        if (text) messages.push({ role: 'user', content: text });
      } else if (entry.type === 'assistant' && entry.message?.content) {
        const textParts = entry.message.content
          .filter((c: { type: string }) => c.type === 'text')
          .map((c: { text: string }) => c.text);
        const text = textParts.join('');
        if (text) messages.push({ role: 'assistant', content: text });
      }
    } catch {
      /* skip unparseable lines */
    }
  }
  return messages;
}

function formatTranscriptMarkdown(messages: ParsedMessage[], title?: string | null, assistantName?: string): string {
  const now = new Date();
  const dateStr = now.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
  const lines = [`# ${title || 'Conversation'}`, '', `Archived: ${dateStr}`, '', '---', ''];
  for (const msg of messages) {
    const sender = msg.role === 'user' ? 'User' : assistantName || 'Assistant';
    const content = msg.content.length > 2000 ? msg.content.slice(0, 2000) + '...' : msg.content;
    lines.push(`**${sender}**: ${content}`, '');
  }
  return lines.join('\n');
}

/**
 * Tool calls in flight, keyed by `tool_use_id`: with PARALLEL tools only identity tells which call finished, and
 * clearing on any PostToolUse erased a still-running Bash's state, collapsing the host's ceiling. The published row
 * is the WIDEST declared timeout in flight, so a short Read inside a long Bash cannot narrow it.
 *
 * A call denied by another PreToolUse hook never reaches PostToolUse and leaks; that only widens the host's
 * patience, and the map resets at query creation and on every `result`.
 */
const toolsInFlight = new Map<
  string,
  { tool: string; declaredTimeoutMs: number | null; startedAt: number; mainThread: boolean }
>();

/**
 * `tool_use_id` of the call the row currently describes: null = row cleared,
 * undefined = unknown (never written, or the last write failed).
 */
let publishedToolUseId: string | null | undefined;

function publishToolInFlight(): void {
  let widestId: string | null = null;
  let widest: { tool: string; declaredTimeoutMs: number | null } | null = null;
  for (const [id, entry] of toolsInFlight) {
    if (widest === null || (entry.declaredTimeoutMs ?? 0) > (widest.declaredTimeoutMs ?? 0)) {
      widest = entry;
      widestId = id;
    }
  }
  // Write only when the DESCRIBED CALL changes: every write stamps `tool_started_at = now`, which the host reads as
  // that tool's start (ceiling follow-up, wake dedupe key, stall display, claim forgiveness). Re-publishing the same
  // long Bash when a parallel call starts would make a wedged tool look fresh and re-key its recovery.
  if (widestId === publishedToolUseId) return;
  try {
    if (widest === null) clearContainerToolInFlight();
    else setContainerToolInFlight(widest.tool, widest.declaredTimeoutMs);
    publishedToolUseId = widestId;
  } catch (err) {
    publishedToolUseId = undefined;
    log(`Tool in-flight: failed to write container_state: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const BACKGROUNDABLE_TOOLS: readonly string[] = ['Bash', ...SUBAGENT_TOOL_NAMES];

/**
 * Main-thread Bash and subagent calls in flight: the calls `Query.backgroundTasks` can detach. A subagent's own calls
 * are left out, because detaching one does not unblock the main thread, which is waiting on the subagent.
 */
export function backgroundableToolsInFlight(): { id: string; tool: string; startedAt: number }[] {
  const calls: { id: string; tool: string; startedAt: number }[] = [];
  for (const [id, entry] of toolsInFlight) {
    if (id && entry.mainThread && BACKGROUNDABLE_TOOLS.includes(entry.tool)) {
      calls.push({ id, tool: entry.tool, startedAt: entry.startedAt });
    }
  }
  return calls;
}

export function mainThreadToolsInFlight(now = Date.now()): { tool: string; ageMs: number }[] {
  const calls: { tool: string; ageMs: number }[] = [];
  for (const entry of toolsInFlight.values())
    if (entry.mainThread) calls.push({ tool: entry.tool, ageMs: now - entry.startedAt });
  return calls;
}

export function resetToolInFlightTracking(): void {
  if (toolsInFlight.size === 0) return;
  toolsInFlight.clear();
  publishToolInFlight();
}

/** The CLI's Bash cap when `BASH_MAX_TIMEOUT_MS` is unset (the Bash tool schema documents "max 600000"). */
const CLAUDE_CODE_DEFAULT_BASH_MAX_TIMEOUT_MS = 600_000;

/**
 * The declared Bash timeout the host may trust, clamped to the cap the CLI enforces: the host widens its ceiling and
 * claim tolerance by the published value unbounded, so an absurd declaration plus a wedged CLI would hold off both
 * kills long after the Bash died. Anything not a positive finite number is null (host defaults).
 */
export function clampDeclaredBashTimeoutMs(declared: unknown): number | null {
  if (typeof declared !== 'number' || !Number.isFinite(declared) || declared <= 0) return null;
  const envCap = Number(process.env.BASH_MAX_TIMEOUT_MS);
  const cap = Number.isFinite(envCap) && envCap > 0 ? envCap : CLAUDE_CODE_DEFAULT_BASH_MAX_TIMEOUT_MS;
  return Math.min(declared, cap);
}

/**
 * PreToolUse hook: record the current tool + its declared timeout so the host
 * sweep can widen its stuck tolerance while Bash is running a long-declared
 * script. Defense-in-depth: if SDK_DISALLOWED_TOOLS slips through somehow,
 * block the call here instead of letting the agent hang.
 *
 * MUST stay registered in the claude provider's `PreToolUse` table: it is the only writer of `container_state`'s
 * tool fields, and without it the host kills every claude container at the 30-minute ceiling regardless of the
 * declared Bash timeout. Upstream merges have dropped the registration before; the registration test guards it.
 */
export const preToolUseHook: HookCallback = async (input) => {
  const i = input as {
    tool_name?: string;
    tool_input?: Record<string, unknown>;
    tool_use_id?: string;
    agent_id?: string;
  };
  const toolName = i.tool_name ?? '';
  if (SDK_DISALLOWED_TOOLS.includes(toolName)) {
    return {
      decision: 'block',
      stopReason: `Tool '${toolName}' is not available in this environment — use the nanoclaw equivalent.`,
    } as unknown as ReturnType<HookCallback>;
  }
  // `tool_input.timeout` is in ms.
  const declaredTimeoutMs = toolName === 'Bash' ? clampDeclaredBashTimeoutMs(i.tool_input?.timeout) : null;
  toolsInFlight.set(i.tool_use_id ?? '', {
    tool: toolName,
    declaredTimeoutMs,
    startedAt: Date.now(),
    mainThread: i.agent_id === undefined,
  });
  publishToolInFlight();
  return { continue: true };
};

/**
 * Clears only the call that finished. A missing `tool_use_id` clears everything, so an SDK that stops supplying it
 * degrades to a cleared row rather than a stuck one.
 */
export const postToolUseHook: HookCallback = async (input) => {
  const id = (input as { tool_use_id?: string })?.tool_use_id;
  if (typeof id === 'string' && id.length > 0) toolsInFlight.delete(id);
  else toolsInFlight.clear();
  publishToolInFlight();
  return { continue: true };
};

/**
 * Read a Claude transcript .jsonl, render a markdown summary, and drop it into
 * the agent's `conversations/` folder so context survives a compaction or a
 * session rotation. Best-effort: returns false (and logs) on any failure.
 */
function archiveTranscriptFile(
  transcriptPath: string | undefined,
  sessionId: string | undefined,
  assistantName?: string,
): boolean {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    log('No transcript found for archiving');
    return false;
  }

  try {
    const content = fs.readFileSync(transcriptPath, 'utf-8');
    const messages = parseTranscript(content);
    if (messages.length === 0) return false;

    // Try to get summary from sessions index
    let summary: string | undefined;
    const indexPath = path.join(path.dirname(transcriptPath), 'sessions-index.json');
    if (fs.existsSync(indexPath)) {
      try {
        const index = JSON.parse(fs.readFileSync(indexPath, 'utf-8'));
        summary = index.entries?.find(
          (e: { sessionId: string; summary?: string }) => e.sessionId === sessionId,
        )?.summary;
      } catch {
        /* ignore */
      }
    }

    const name = summary
      ? summary
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 50)
      : `conversation-${new Date().getHours().toString().padStart(2, '0')}${new Date().getMinutes().toString().padStart(2, '0')}`;

    const conversationsDir = process.env.NANOCLAW_CONVERSATIONS_DIR || '/workspace/agent/conversations';
    fs.mkdirSync(conversationsDir, { recursive: true });
    // Local calendar date — the fallback `name` above already uses local
    // hours, and the agent navigates conversations/ by these date prefixes.
    const filename = `${formatLocalStamp(new Date(), TIMEZONE).slice(0, 10)}-${name}.md`;
    fs.writeFileSync(path.join(conversationsDir, filename), formatTranscriptMarkdown(messages, summary, assistantName));
    log(`Archived conversation to ${filename}`);
    return true;
  } catch (err) {
    log(`Failed to archive transcript: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

export function createPreCompactHook(assistantName?: string): HookCallback {
  return async (input) => {
    const preCompact = input as PreCompactHookInput;

    // Deliberately non-mutating: topic siblings share HEAD/index, so PreCompact must never stage or commit a
    // sibling's partial work.
    try {
      const autosave = await autoCommitDirtyWorktrees('pre-compact');
      if (autosave.committed.length > 0 || autosave.failed.length > 0) {
        log(
          `autosave (pre-compact): committed=[${autosave.committed.join(',')}] failed=[${autosave.failed.join(',')}]`,
        );
      }
    } catch (err) {
      log(`autosave (pre-compact) threw: ${err instanceof Error ? err.message : String(err)}`);
    }
    archiveTranscriptFile(preCompact.transcript_path, preCompact.session_id, assistantName);
    return {};
  };
}

const ANTHROPIC_FALLBACK_RE = /^ANTHROPIC_API_KEY_(\d+)$/;

/** The host's spent-account marks use the same retry and cap, so a respawn and the host agree on when a slot is back. */
const REFUSAL_RETRY_MS = 60 * 60_000;
const REFUSAL_MAX_MS = 7 * 24 * 60 * 60_000;

/** Keys a refusal to the token, not its slot name: a token edited in `.env` reaches the next spawn under the same name. */
function tokenFingerprint(slot: CredentialSlot): string {
  return createHash('sha256').update(slot.value).digest('hex');
}

function usableAgainAt(failure: unknown, nowMs = Date.now()): string {
  const resetAt = (failure as { event?: { resetAt?: unknown } } | null | undefined)?.event?.resetAt;
  const reset = typeof resetAt === 'string' ? Date.parse(resetAt) : Number.NaN;
  const until =
    Number.isFinite(reset) && reset > nowMs ? Math.min(reset, nowMs + REFUSAL_MAX_MS) : nowMs + REFUSAL_RETRY_MS;
  return new Date(until).toISOString();
}

const OAUTH_FALLBACK_RE = /^CLAUDE_CODE_OAUTH_TOKEN_(\d+)$/;

// `subscription_quota_exhausted` / `subscription_access_disabled` are our own markers: a quota or access failure
// the SDK returns as result text is re-thrown with them so the rotation+retry path picks it up.
const RETRYABLE_ERROR_RE =
  /429|rate[\s_-]?limit|overloaded|upstream_error|External provider returned|subscription_quota_exhausted|subscription_access_disabled/i;

/** Thrown unprefixed, unlike the markers above: when the ring cannot recover, this text reaches chat as the error. */
const CREDENTIAL_REJECTED = 'credential_rejected';

// The SDK surfaces the thinking-signature 400 as result text, not a thrown error, so isSessionInvalid never fires on
// its own. Re-thrown with the original text so STALE_SESSION_RE matches and the continuation is cleared.
export const POISONED_CONTINUATION_RE = /invalid `?signature`? in `?thinking`? block/i;

// After the CLI exhausts its own retries, a 429/529 renders as the turn's RESULT TEXT; uncaught, it is delivered as
// the agent's answer. It is re-thrown as `transient_overload:` so poll-loop retries the same prompt with backoff.
// Never rotate on it: "not your usage limit" means the credential is fine and the server is busy.
// Anchored on the rendered "API Error:" prefix so an agent quoting the words in prose can't trip it; the embedded
// twin serves subagent errors wrapped in the CLI's termination template. One body for both, since drift that
// misreads an overload as quota burns a credential slot.
const TRANSIENT_OVERLOAD_PATTERN_BODY =
  'API Error:\\s*(?:Server is temporarily limiting requests|Request rejected \\(429\\))';

export const TRANSIENT_OVERLOAD_RESULT_RE = new RegExp(`^${TRANSIENT_OVERLOAD_PATTERN_BODY}`, 'i');

export const TRANSIENT_OVERLOAD_EMBEDDED_RE = new RegExp(TRANSIENT_OVERLOAD_PATTERN_BODY, 'i');

/**
 * What the parent sees in place of a quota-exhausted subagent's output. It must NOT match QUOTA_EMBEDDED_RE /
 * SUBSCRIPTION_BLOCKED_EMBEDDED_RE (a re-match makes every replayed turn look exhausted again), and must not repeat
 * the SDK's "ask your admin to raise it" remediation, which the parent would relay to the user.
 */
export const SUBAGENT_QUOTA_REPLACEMENT_TEXT =
  '[nanoclaw] The subagent was aborted before it produced any result: the credential slot ' +
  'it was running on stopped serving requests. The parent turn is being aborted and replayed ' +
  'automatically on the next credential slot. This is infrastructure, not a task outcome — do ' +
  'not report it as a finding, do not act on anything the subagent returned, and do not ask ' +
  'anyone to change an account, billing, or plan setting.';

/**
 * Flattens an untyped PostToolUse `tool_response` for the quota regexes. Never throws; depth-capped so a cyclic
 * structure can't spin.
 */
function stringifyToolResponse(response: unknown, depth = 0): string {
  if (response == null || depth > 4) return '';
  if (typeof response === 'string') return response;
  if (typeof response === 'number' || typeof response === 'boolean') return String(response);
  if (Array.isArray(response)) return response.map((entry) => stringifyToolResponse(entry, depth + 1)).join('\n');
  if (typeof response === 'object') {
    const o = response as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof o.text === 'string') parts.push(o.text);
    if (o.content !== undefined) parts.push(stringifyToolResponse(o.content, depth + 1));
    if (parts.length > 0) return parts.join('\n');
    try {
      return JSON.stringify(response) ?? '';
    } catch {
      return '';
    }
  }
  return '';
}

// Tier 2: tier 1 matches PROSE, and new Anthropic wordings have repeatedly slipped past it and silently killed
// rotation. Tier 2 keys off the CLI's wrapper around EVERY subagent API death (verified against claude 2.1.259):
//   Agent "<desc>" failed: Agent terminated early due to an API error: <prose>
//   (error type rate_limit, HTTP 429, request id req_…, model sent to the API: …)
// `error type rate_limit, HTTP 429` alone is NOT sufficient: a transient server overload renders the same, so the
// transient exclusion in classifySubagentQuotaText is load-bearing.

export const AGENT_API_ERROR_TERMINATION_RE = /Agent terminated early due to an API error/i;

/**
 * Whitespace is flexible because the field list's `join(', ')` spacing is not a contract.
 */
export const AGENT_API_RATE_LIMIT_SUFFIX_RE = /\(\s*error\s+type\s+rate_limit\s*,\s*HTTP\s+429\b/i;

export type SubagentQuotaMarker = 'subscription_quota_exhausted' | 'subscription_access_disabled';

/**
 * The one classifier both subagent surfaces run (a sync tool_response and an async task_notification summary):
 * two hand-maintained copies would drift silently.
 */
export function classifySubagentQuotaText(text: string): SubagentQuotaMarker | null {
  if (!text) return null;
  // Tier 1 first: only it can tell an org access block from quota exhaustion.
  if (QUOTA_EMBEDDED_RE.test(text)) return 'subscription_quota_exhausted';
  if (SUBSCRIPTION_BLOCKED_EMBEDDED_RE.test(text)) return 'subscription_access_disabled';
  // Excluding the transient-overload forms keeps tier 2 from rotating away from a merely busy server.
  if (
    AGENT_API_ERROR_TERMINATION_RE.test(text) &&
    AGENT_API_RATE_LIMIT_SUFFIX_RE.test(text) &&
    !TRANSIENT_OVERLOAD_EMBEDDED_RE.test(text)
  ) {
    return 'subscription_quota_exhausted';
  }
  return null;
}

function quotaSnippet(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 300);
}

/**
 * Returns the `<marker>: <snippet>` throw message when an ASYNC subagent died on quota, else null.
 *
 * The async twin of createSubagentQuotaHook: an async launch's tool_result is just "Async agent launched…", and the
 * CLI folds the later failure notification back in as a user message that auto-continues the turn, so without this
 * the parent runs on with a dead subagent and never rotates. `status === 'failed'` is strict: a completed or stopped
 * subagent whose summary merely QUOTES the quota string is a report, not an outage.
 */
export function subagentQuotaFromTaskNotification(
  tn: { summary?: string; status?: string },
  toolName: string | undefined,
): string | null {
  if (tn.status !== 'failed') return null;
  if (!shouldForwardTaskNotification(toolName)) return null;
  const summary = typeof tn.summary === 'string' ? tn.summary : '';
  const marker = classifySubagentQuotaText(summary);
  if (!marker) return null;
  return `${marker}: ${quotaSnippet(summary)}`;
}

/**
 * PostToolUse on the subagent tools: a subagent's quota failure returns as a tool_result inside the parent's running
 * turn, never a top-level result, so the parent would read "…ask your admin to raise it…" as an instruction.
 * The credential is fixed for the query's life, so recovery means interrupting the query and letting poll-loop's
 * rotation replay the turn. The output rewrite covers an interrupt that races the next model request.
 */
export function createSubagentQuotaHook(options: {
  /** Called once per detection with the full `<marker>: <text>` throw message. */
  onDetect: (markedMessage: string) => void;
  interrupt: () => Promise<unknown>;
}): HookCallback {
  return async (input) => {
    try {
      const i = input as PostToolUseHookInput;
      const text = stringifyToolResponse(i.tool_response);
      if (!text) return { continue: true };

      const marker = classifySubagentQuotaText(text);
      // No match: return NO rewrite. An identity rewrite races sibling PostToolUse hooks last-write-wins and could
      // clobber a real redaction.
      if (!marker) return { continue: true };

      const snippet = quotaSnippet(text);
      log(`Subagent hit ${marker} — interrupting turn so poll-loop can rotate: ${snippet}`);
      options.onDetect(`${marker}: ${snippet}`);

      try {
        void options.interrupt()?.catch?.((err: unknown) => {
          log(`Subagent quota interrupt failed: ${err instanceof Error ? err.message : String(err)}`);
        });
      } catch (err) {
        log(`Subagent quota interrupt threw: ${err instanceof Error ? err.message : String(err)}`);
      }

      return {
        continue: true,
        hookSpecificOutput: {
          hookEventName: 'PostToolUse',
          updatedToolOutput: SUBAGENT_QUOTA_REPLACEMENT_TEXT,
        },
      };
    } catch (err) {
      log(`Subagent quota hook failed: ${err instanceof Error ? err.message : String(err)}`);
      return { continue: true };
    }
  };
}

// Every CLAUDE Bash command gets /dev/null on stdin: the Claude Code Bash tool's fd 0 is a unix socket never
// written or closed, so any program reading stdin (`codex exec`, `snow sql` with an empty `--query`) blocks forever.
// Unconditional, because detecting such programs kept missing cases.
// `exec </dev/null` is a PREFIX with no closing token, so a heredoc without terminator or a trailing `\` cannot
// swallow it (a brace group broke both). Per-command redirects still override it, and it runs in the same shell,
// so `cd`/`export` persist; the harness passes the command in argv, so closing fd 0 cannot cut the harness off.
const STDIN_PREFIX = 'exec </dev/null\n';

export function wrapDevNullStdin(command: string): string {
  return command.startsWith(STDIN_PREFIX) ? command : `${STDIN_PREFIX}${command}`;
}

// Two concurrent jest runs OOM-kill the container however each is configured (worker sizing bounds one run, not a
// sibling). `flock -n` refuses rather than queues: a waiting suite would die at the idle ceiling anyway.
// OOM-killed workers surface as ordinary test failures, so the oom_kill delta is reported to mark results void.
const JEST_RE = /(?:^|[\s;&|(])(?:npx\s+)?jest\b|\bnpm\s+(?:run\s+)?test\b|\byarn\s+(?:run\s+)?test\b/;
const ALREADY_FLOCKED_RE = /\bflock\b/;
const JEST_LOCK = '/tmp/.nanoclaw-jest.lock';

export function wrapJestSerialized(command: string): string {
  // Without cgroup v2's counter the reads are empty and the delta is skipped.
  const oomRead = `$(awk '/^oom_kill /{print $2}' /sys/fs/cgroup/memory.events 2>/dev/null)`;
  return [
    `__nc_oom0=${oomRead};`,
    `flock -n -E 126 ${JEST_LOCK} bash -c ${shellQuote(command)};`,
    '__nc_rc=$?;',
    `__nc_oom1=${oomRead};`,
    // `-E 126`: flock's default conflict exit (1) is also jest's ordinary failure code.
    'if [ "$__nc_rc" = 126 ]; then',
    '  echo "REFUSED: another jest run holds this container\'s test lock. Two concurrent suites OOM-kill the container regardless of worker settings. Wait for it, or kill it, then retry." >&2;',
    'fi;',
    'if [ -n "$__nc_oom0" ] && [ -n "$__nc_oom1" ] && [ "$__nc_oom1" -gt "$__nc_oom0" ]; then',
    '  echo "WARNING: $((__nc_oom1 - __nc_oom0)) worker(s) were OOM-killed during this run — treat the results as VOID, not as test failures. Run a narrower suite." >&2;',
    'fi;',
    'exit $__nc_rc',
  ].join(' ');
}

/**
 * Rewrites a Bash command before it runs: the jest serialization lock, and only with `closeStdin` the /dev/null
 * stdin prefix.
 *
 * INVARIANT: the stdin prefix is a transport detail no guard may ever see (the email gate fails closed on `<` and
 * newlines). On the Claude SDK this hook, with `closeStdin`, must be the ONLY Bash PreToolUse hook returning
 * `updatedInput`: the tier's hooks run concurrently on the same input and the last `updatedInput` to complete wins,
 * so a second emitter would race it. Codex (runPreToolUseChain) runs it without `closeStdin`, after every guard, and
 * applies no prefix at all; that asymmetry is deliberate.
 */
export function createBashCommandRewriteHook(opts: { closeStdin?: boolean } = {}): HookCallback {
  return async (input) => {
    const pre = input as PreToolUseHookInput;
    const command = (pre.tool_input as { command?: string })?.command;
    if (!command) return {};

    let rewritten = command;
    if (JEST_RE.test(command) && !ALREADY_FLOCKED_RE.test(command)) {
      rewritten = wrapJestSerialized(rewritten);
    }
    // The prefix goes outermost so jest's inner `bash -c` inherits /dev/null too.
    if (opts.closeStdin) rewritten = wrapDevNullStdin(rewritten);
    if (rewritten === command) return {};

    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        updatedInput: {
          ...(pre.tool_input as Record<string, unknown>),
          command: rewritten,
        },
      },
    };
  };
}

export const TASK_LIST_TOOL_NAME = 'mcp__nanoclaw__update_task_list';

/**
 * A subagent shares the nanoclaw MCP server and could rewrite its parent's live task list. The SDK sets `agent_id`
 * only on hook calls made inside a subagent, never on the main thread, even under `--agent`.
 */
export function createSubagentTaskListDenyHook(): HookCallback {
  return async (input) => {
    const agentId = (input as { agent_id?: unknown }).agent_id;
    if (typeof agentId !== 'string' || agentId.length === 0) return { continue: true };
    const reason =
      'The live task list belongs to the main agent. Do not call update_task_list from a subagent; report your progress and results in your final response instead.';
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse' as const,
        permissionDecision: 'deny' as const,
        permissionDecisionReason: reason,
      },
    };
  };
}

function denyBash(reason: string) {
  return {
    systemMessage: reason,
    hookSpecificOutput: {
      hookEventName: 'PreToolUse' as const,
      permissionDecision: 'deny' as const,
      permissionDecisionReason: reason,
    },
  };
}

// The advisory bash guards delegate to pure evaluators in the shared guard core. The inline regexes are a
// fail-CLOSED fallback for when the mount is absent, and must reproduce the core's verdict.
type CommandEvaluator = (command: string) => { action: 'allow' | 'block'; reason?: string };

// Resolved per call so a test's override is seen even after an earlier default-path miss was cached.
function guardCorePath(): string {
  return guardCorePaths().destructive;
}

// Keyed by path so an override swap re-imports. undefined = not yet attempted, null = unavailable.
const _coreEvaluators: Record<string, CommandEvaluator | null | undefined> = {};

/**
 * Returns null (memoized) when the core can't be imported or the export isn't a function; callers MUST then fall
 * back to their inline policy.
 */
async function loadCoreEvaluator(exportName: string): Promise<CommandEvaluator | null> {
  const corePath = guardCorePath();
  const key = `${corePath}::${exportName}`;
  if (_coreEvaluators[key] !== undefined) return _coreEvaluators[key]!;
  try {
    const { module: core, path } = await importGuardCore('destructive');
    const fn = core[exportName];
    _coreEvaluators[key] = typeof fn === 'function' ? (fn as CommandEvaluator) : null;
    if (!_coreEvaluators[key])
      console.error(`[guard] ${exportName} missing from guard core ${path}; using inline fallback`);
  } catch (err) {
    console.error(
      `[guard] guard core unavailable (${err instanceof Error ? err.message : String(err)}); using inline fallback`,
    );
    _coreEvaluators[key] = null;
  }
  return _coreEvaluators[key]!;
}

// Blocks the agent from approving its own destructive op by writing `.claude-destructive-gate` via Bash: approval
// must come from the user through the chat channel.
const SELF_APPROVAL_RE = /\.claude-destructive-gate/;
const SELF_APPROVAL_BLOCK_MSG =
  'Self-approval of destructive operation gates is not allowed. Approval must come from the user via the chat channel, not by writing .claude-destructive-gate yourself.';

export function createSelfApprovalBlockHook(): HookCallback {
  return async (input) => {
    const pre = input as PreToolUseHookInput;
    const command = (pre.tool_input as { command?: string })?.command;
    if (!command) return {};

    const evaluator = await loadCoreEvaluator('evaluateSelfApproval');
    if (evaluator) {
      try {
        const verdict = evaluator(command);
        // Fail-closed: anything that isn't an explicit `allow` is a block.
        if (verdict?.action !== 'allow') return denyBash(verdict?.reason ?? SELF_APPROVAL_BLOCK_MSG);
        return {};
      } catch {
        // evaluator threw — fall through to the inline fallback.
      }
    }

    if (SELF_APPROVAL_RE.test(command)) return denyBash(SELF_APPROVAL_BLOCK_MSG);
    return {};
  };
}

// ADVISORY, not a security boundary: `snow` is gated by destructive-operation controls and the Python connector
// bypasses them, so direct python use of it is blocked. Base64, heredocs or script files still evade the regex.
const SNOWFLAKE_CONNECTOR_EXEC_RE = /\bpython[23]?\b.*\bsnowflake[._]connector\b/i;
const SNOWFLAKE_CONNECTOR_BLOCK_MSG =
  "Direct use of Python snowflake.connector is blocked. Use `snow sql` for ad-hoc queries. If `snow` isn't working, report the error rather than falling back to the Python connector.";

export function createBlockSnowflakeConnectorHook(): HookCallback {
  return async (input) => {
    const pre = input as PreToolUseHookInput;
    const command = (pre.tool_input as { command?: string })?.command;
    if (!command) return {};

    const evaluator = await loadCoreEvaluator('evaluateSnowflakeConnector');
    if (evaluator) {
      try {
        const verdict = evaluator(command);
        // Fail-closed: anything that isn't an explicit `allow` is a block.
        if (verdict?.action !== 'allow') return denyBash(verdict?.reason ?? SNOWFLAKE_CONNECTOR_BLOCK_MSG);
        return {};
      } catch {
        // evaluator threw — fall through to the inline fallback.
      }
    }

    if (SNOWFLAKE_CONNECTOR_EXEC_RE.test(command)) return denyBash(SNOWFLAKE_CONNECTOR_BLOCK_MSG);
    return {};
  };
}

// The codex companion (/codex:* skills) forces an OS sandbox that cannot initialize under nested Docker, so it hangs;
// `codex exec --yolo` is the working in-container path. Lives here, not in the codex plugin, so a plugin-repo merge
// can't clobber it.
const CODEX_COMPANION_RE = /codex-companion(\.mjs)?\b/;
const CODEX_COMPANION_BLOCK_MSG =
  'The /codex:* plugin skills (codex-companion.mjs) hang under nested Docker — their app-server forces an OS sandbox that cannot initialize in-container. Use `codex exec --yolo "<prompt>"` directly instead (no inner sandbox; the container is already the isolation boundary). It supports everything the skills do, including image generation.';

export function createBlockCodexCompanionHook(): HookCallback {
  return async (input) => {
    const pre = input as PreToolUseHookInput;
    const command = (pre.tool_input as { command?: string })?.command;
    if (!command) return {};
    if (CODEX_COMPANION_RE.test(command)) return denyBash(CODEX_COMPANION_BLOCK_MSG);
    return {};
  };
}

// Email gate: agent-initiated Gmail sends via the gws CLI need admin approval before they run. The helper verbs
// (+send/+reply/+reply-all/+forward) and the raw `users (messages|drafts) send` form send identically, so both are
// gated; creating a draft is not. Direct REST, SDK and SMTP sends are out of reach at this layer (only the egress
// proxy could catch them).
export const GWS_EMAIL_SEND_RE =
  /\bgws\s+gmail\s+(?:\+(?:send|reply|reply-all|forward)|users\s+(?:messages|drafts)\s+send)\b/;
/** Inline mirror of email-gate-core.ts (the fail-closed fallback cannot import it); keep in sync. */
const EMAIL_BYPASS_FLAGS = new Set(['--dry-run', '--draft', '--help', '-h']);
// Any character that could make bash do more than run one command with these exact words: separators, pipes,
// redirects, every kind of expansion, globs, history, tilde, comments, escapes, and any break but a space.
const EMAIL_NOT_A_PLAIN_COMMAND = /[;&|`$()<>{}[\]*?!~#\\\n\t\r\0]/;
// gws gmail options that take no value, so a flag after one is still an option rather than that option's value.
const EMAIL_GWS_BOOLEAN_OPTIONS = new Set([
  '--html',
  '--dry-run',
  '--draft',
  '--help',
  '-h',
  '--no-original-attachments',
]);

/**
 * True when the command is one gws call with literal words and a real `--dry-run`, `--draft`, `--help` or `-h` option.
 * It reasons about no shell syntax: a command holding any character that could make bash do more is never excused.
 * Mirrors the core's sendsNothing.
 */
function emailSendsNothing(command: string): boolean {
  if (EMAIL_NOT_A_PLAIN_COMMAND.test(command)) return false;
  const tokens: Array<{ text: string; quoted: boolean }> = [];
  let i = 0;
  while (i < command.length) {
    if (command[i] === ' ') {
      i++;
      continue;
    }
    let end: number;
    if (command[i] === "'" || command[i] === '"') {
      end = command.indexOf(command[i], i + 1);
      const inner = end < 0 ? '' : command.slice(i + 1, end);
      if (end < 0 || /['"]/.test(inner)) return false;
      tokens.push({ text: inner, quoted: true });
      end++;
    } else {
      end = i;
      while (end < command.length && command[end] !== ' ') {
        if (command[end] === "'" || command[end] === '"') return false;
        end++;
      }
      tokens.push({ text: command.slice(i, end), quoted: false });
    }
    // A quoted pair joined to more text (`'x'--dry-run`) is one word to bash, not the flag.
    if (end < command.length && command[end] !== ' ') return false;
    i = end;
  }
  if (tokens[0]?.quoted !== false || tokens[0].text !== 'gws') return false;
  // bash removes the quotes, so a quoted `--` or option is the same word to gws; only an unquoted flag counts.
  for (let k = 1; k < tokens.length; k++) {
    const { text, quoted } = tokens[k];
    if (text === '--') return false;
    if (quoted || !EMAIL_BYPASS_FLAGS.has(text)) continue;
    const prev = tokens[k - 1].text;
    if (!prev.startsWith('-') || prev.includes('=') || EMAIL_GWS_BOOLEAN_OPTIONS.has(prev)) return true;
  }
  return false;
}

/** Envelope of the raw-API `--json '{"raw":"<base64url>"}'` form, for the approval card; {} on any failure. */
export function envelopeFromJsonRaw(segment: string): {
  to?: string;
  from?: string;
  subject?: string;
  cc?: string;
  bcc?: string;
} {
  const m = segment.match(/--json\s+(['"])((?:(?!\1).)*)\1/);
  if (!m) return {};
  let payload: unknown;
  try {
    payload = JSON.parse(m[2]);
  } catch {
    return {};
  }
  const raw = (payload as { raw?: unknown })?.raw ?? (payload as { message?: { raw?: unknown } })?.message?.raw;
  if (typeof raw !== 'string') return {};
  let decoded: string;
  try {
    let b = raw.replace(/-/g, '+').replace(/_/g, '/');
    while (b.length % 4) b += '=';
    decoded = Buffer.from(b, 'base64').toString('utf-8');
  } catch {
    return {};
  }
  const blankIdx = decoded.search(/\r?\n\r?\n/);
  const headerBlock = blankIdx === -1 ? decoded : decoded.slice(0, blankIdx);
  const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, ' ');
  const out: { to?: string; from?: string; subject?: string; cc?: string; bcc?: string } = {};
  for (const line of unfolded.split(/\r?\n/)) {
    const hm = line.match(/^([A-Za-z-]+)\s*:\s*(.+)$/);
    if (!hm) continue;
    const k = hm[1].toLowerCase();
    if (k === 'to') out.to = hm[2].trim();
    else if (k === 'from') out.from = hm[2].trim();
    else if (k === 'subject') out.subject = hm[2].trim();
    else if (k === 'cc') out.cc = hm[2].trim();
    else if (k === 'bcc') out.bcc = hm[2].trim();
  }
  return out;
}

// Mirrors email-gate-core.ts EmailGateVerdict.
type EmailGateVerdict = {
  action: 'allow' | 'gate';
  label?: string;
  summary?: string;
  reason?: string;
  sendParts?: string[];
  deny?: string;
  pureSend?: boolean;
  fullSummary?: string;
  wholeEmail?: string;
  /** The stored draft the card showed; the approval covers only that version of it. */
  draft?: unknown;
};
type EmailGateEvaluator = (command: string, env: { isScheduledTask: boolean; cwd?: string }) => EmailGateVerdict;
/** Null when the draft is still the version the card showed, else the refusal to give the agent. */
type DraftChangeCheck = (binding: unknown) => string | null;
type EmailGateCore = { evaluate: EmailGateEvaluator; draftChangedSince: DraftChangeCheck | null };

function emailGateCorePath(): string {
  return guardCorePaths().emailGate;
}
// Memo keyed by resolved path so an override swap re-imports.
const _emailGateCores: Record<string, EmailGateCore | null | undefined> = {};

async function loadEmailGateCore(): Promise<EmailGateCore | null> {
  const corePath = emailGateCorePath();
  if (_emailGateCores[corePath] !== undefined) return _emailGateCores[corePath]!;
  try {
    const { module: core, path } = await importGuardCore('emailGate');
    _emailGateCores[corePath] =
      typeof core.evaluateEmailSend === 'function'
        ? {
            evaluate: core.evaluateEmailSend as EmailGateEvaluator,
            draftChangedSince:
              typeof core.draftChangedSince === 'function' ? (core.draftChangedSince as DraftChangeCheck) : null,
          }
        : null;
    if (!_emailGateCores[corePath])
      console.error(`[guard] evaluateEmailSend missing from email-gate core ${path}; using inline fallback`);
  } catch (err) {
    console.error(
      `[guard] email-gate core unavailable (${err instanceof Error ? err.message : String(err)}); using inline fallback`,
    );
    _emailGateCores[corePath] = null;
  }
  return _emailGateCores[corePath]!;
}

const DRAFT_UNCHECKED =
  'Email send refused: the approved draft could not be re-read to confirm it is the version that was approved. ' +
  'Ask for approval again with the same command.';

/** Re-read an approved draft before its send runs. A binding that can't be checked refuses: it can't be confirmed. */
function approvedDraftRefusal(verdict: EmailGateVerdict, check: DraftChangeCheck | null): string | null {
  if (verdict.draft === undefined) return null;
  if (!check) return DRAFT_UNCHECKED;
  try {
    const refusal = check(verdict.draft);
    return refusal === null ? null : typeof refusal === 'string' && refusal ? refusal : DRAFT_UNCHECKED;
  } catch {
    return DRAFT_UNCHECKED;
  }
}

/**
 * Inline fail-CLOSED fallback for when the core can't be imported: a verbatim port of email-gate-core.ts's policy so
 * it can never drift OPEN. Keep in sync with the core.
 */
function evaluateEmailSendInline(command: string, env: { isScheduledTask: boolean }): EmailGateVerdict {
  if (!command || !GWS_EMAIL_SEND_RE.test(command)) return { action: 'allow' };

  if (emailSendsNothing(command)) return { action: 'allow' };

  // Scheduled tasks bypass so automated email reports aren't gated on every run.
  if (env.isScheduledTask) return { action: 'allow' };

  // Card fields come from the WHOLE command: in a decoy chain the real send may sit in a segment GWS_EMAIL_SEND_RE
  // misses. The card is best-effort; the gate has already fired.
  const gwsSegment = command;

  // Helper-verb sends carry the envelope as flags; raw-API sends as base64url RFC 822 inside `--json`.
  const matchFlag = (flag: string): string | undefined => {
    const quoted = gwsSegment.match(new RegExp(`${flag}\\s+['"]([^'"]+)['"]`));
    if (quoted) return quoted[1];
    const bare = gwsSegment.match(new RegExp(`${flag}\\s+(\\S+)`));
    return bare?.[1];
  };
  const flagTo = matchFlag('--to');
  const envelope = !flagTo ? envelopeFromJsonRaw(gwsSegment) : {};
  const to = flagTo ?? envelope.to ?? 'unknown recipient';
  const subject = matchFlag('--subject') ?? envelope.subject ?? '';
  const body = matchFlag('--body') ?? '';
  const cc = matchFlag('--cc') ?? envelope.cc;
  const bcc = matchFlag('--bcc') ?? envelope.bcc;
  const isHtml = /\s--html(?:\s|$)/.test(gwsSegment);
  // The sending identity is the credentials file's slug: /home/node/.config/gws/accounts/<slug>.json.
  const credsMatch = command.match(/GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE=\S*?\/accounts\/([\w.-]+)\.json/);
  const fromAccount = credsMatch?.[1] ?? 'default';
  // Only the four helper verbs: a looser `\+\w+` matched `+ABC` inside a raw-form base64 payload.
  const action = gwsSegment.match(/\+(send|reply|reply-all|forward)\b/)?.[1] ?? 'send';
  const label = subject ? `Email ${action} to ${to}: "${subject}"` : `Email ${action} to ${to}`;

  // No `command` field: the host's card then shows no shell noise; the raw command stays in the tool-call log.
  const lines: string[] = [`*From:* ${fromAccount}`, `*To:* ${to}`];
  if (cc) lines.push(`*Cc:* ${cc}`);
  if (bcc) lines.push(`*Bcc:* ${bcc}`);
  if (subject) lines.push(`*Subject:* ${subject}`);
  if (body) {
    const bodyPreview = body.length > 400 ? body.slice(0, 400) + '…' : body;
    lines.push('', isHtml ? '*Body* (HTML):' : '*Body:*', `> ${bodyPreview.replace(/\n/g, '\n> ')}`);
  }
  const summary = lines.join('\n');

  return { action: 'gate', label, summary };
}

/** The core verdict carries no bare verb, so it is re-derived the way the core does. */
function emailActionVerb(command: string): string {
  const segments = command.split(/[;&|]\s*|\s*&&\s*|\s*\|\|\s*|\n/);
  const gwsSegment = segments.find((s) => GWS_EMAIL_SEND_RE.test(s)) ?? command;
  return gwsSegment.match(/\+(send|reply|reply-all|forward)\b/)?.[1] ?? 'send';
}

/** A core verdict is trusted only with a known action, so a malformed return can't fall through to allow. */
function isWellFormedEmailVerdict(v: unknown): v is EmailGateVerdict {
  const a = (v as { action?: unknown } | null | undefined)?.action;
  return a === 'allow' || a === 'gate';
}

/**
 * Where the shell command runs: Codex's `workdir`, relative to the hook's cwd, else the hook's cwd. Unknown without
 * one; this process's own cwd is not the shell's.
 */
function shellCwd(pre: PreToolUseHookInput): string | undefined {
  const hookCwd = typeof pre.cwd === 'string' && path.isAbsolute(pre.cwd) ? pre.cwd : undefined;
  const workdir = (pre.tool_input as { workdir?: unknown } | undefined)?.workdir;
  if (typeof workdir === 'string' && workdir) {
    if (path.isAbsolute(workdir)) return workdir;
    return hookCwd ? path.resolve(hookCwd, workdir) : undefined;
  }
  return hookCwd;
}

/**
 * The plugin adapter files every email card under this action and claims under it too. The shared claim key hashes
 * the action, so any other value here gives one Codex email two cards.
 */
const EMAIL_GATE_ACTION = 'request_bash_gate';
/** An SDK callback hook is killed at its matcher's timeout, which the Bash matcher below sets from this wait. */
const IN_PROCESS_GATE_WAIT_MS = MAX_GATE_WAIT_MS;
const HOST_REFUSED_BEFORE_CARD = 'Email send refused before any card:';

export function createEmailGateHook(opts?: {
  /**
   * Join the shared one-card-per-tool-call claim. Set ONLY by the in-tree Codex chain, which knows the plugin
   * adapter gates the same tool call.
   */
  sharedApprovalClaim?: boolean;
  /** How long to wait for the answer, filed so the host keeps the card open no longer. Unnamed waits are an hour. */
  waitMs?: number;
}): HookCallback {
  const waitMs = opts?.waitMs;
  return async (input) => {
    const pre = input as PreToolUseHookInput;
    const command = (pre.tool_input as { command?: string })?.command;
    if (!command) return {};

    const evalCommand = command;

    const isScheduledTask = process.env.NANOCLAW_IS_SCHEDULED_TASK === '1';
    const core = await loadEmailGateCore();
    let verdict: EmailGateVerdict;
    if (core) {
      try {
        const v = core.evaluate(evalCommand, { isScheduledTask, cwd: shellCwd(pre) });
        // A malformed core verdict is untrusted: without the shape check `{}` or `{action:'bogus'}` would ALLOW a
        // real send unapproved.
        verdict = isWellFormedEmailVerdict(v) ? v : evaluateEmailSendInline(evalCommand, { isScheduledTask });
      } catch {
        verdict = evaluateEmailSendInline(evalCommand, { isScheduledTask });
      }
    } else {
      verdict = evaluateEmailSendInline(evalCommand, { isScheduledTask });
    }

    if (verdict.action !== 'gate') return {};
    if (typeof verdict.deny === 'string' && verdict.deny) return denyBash(verdict.deny);

    const action = emailActionVerb(evalCommand);
    const label = verdict.label ?? `Email ${action}`;
    const summary = verdict.summary ?? '';

    // Dynamic imports avoid a circular import with the DB module graph during provider init.
    const { writeMessageOut } = await import('../db/messages-out.js');
    const { getSessionRouting } = await import('../db/session-routing.js');
    const { awaitGateAnswer } = await import('../db/delivery-acks.js');
    const binding = await import('../db/gate-binding.js');

    // Share ONE card with the peer guard gating this same tool call. Opt-in (see `GateClaimApi`): never armed on the
    // Claude path, where no peer exists.
    const claimApi = opts?.sharedApprovalClaim ? await loadGateClaimApi() : null;
    const toolUseId = (pre as { tool_use_id?: unknown }).tool_use_id;
    // Keyed on the tool call and gate, NOT the command: this hook gates the SANITIZED command while the plugin
    // adapter gates the raw one, so a command-keyed claim would give each its own card.
    const claimKey =
      claimApi && typeof toolUseId === 'string' && toolUseId
        ? claimApi.gateClaimKey(toolUseId, EMAIL_GATE_ACTION)
        : null;

    const deadlineAt = Date.now() + (waitMs ?? UNNAMED_GATE_WAIT_MS);
    // Everything but the id this hook would file. A shared claim adds the tool call: a peer's card stands for this
    // hook's command only when it was filed for the same call.
    const request: Record<string, unknown> = {
      action: EMAIL_GATE_ACTION,
      label,
      summary,
      ...(Array.isArray(verdict.sendParts) && verdict.sendParts.every((p) => typeof p === 'string')
        ? { sendParts: verdict.sendParts }
        : {}),
      ...(verdict.pureSend === true ? { pureSend: true } : {}),
      ...(typeof verdict.fullSummary === 'string' && verdict.fullSummary ? { fullSummary: verdict.fullSummary } : {}),
      ...(typeof verdict.wholeEmail === 'string' && verdict.wholeEmail ? { wholeEmail: verdict.wholeEmail } : {}),
      // The host previews a bounded head+tail and keeps the full command in the approval record.
      command: evalCommand,
      ...(claimKey ? { toolUseId } : {}),
      ...(waitMs !== undefined ? { waitMs } : {}),
      deadlineAt,
    };

    const decide = (ack: Awaited<ReturnType<typeof awaitGateAnswer>>, receipt: string) => {
      if (!ack) {
        return denyBash(`Email ${action} blocked: timed out waiting for approval. Do not retry — ask the user.`);
      }
      if (ack.status === 'delivered') {
        if (!binding.approvalCoversRequest(ack, receipt)) {
          return denyBash(`Email ${action} blocked: ${binding.UNBOUND_APPROVAL}`);
        }
        const refusal = approvedDraftRefusal(verdict, core?.draftChangedSince ?? null);
        return refusal === null ? {} : denyBash(refusal);
      }
      // No person declined this one: the host refused it before any card, and its text says how to send again.
      if (ack.error?.startsWith(HOST_REFUSED_BEFORE_CARD)) return denyBash(ack.error);
      return denyBash(`Email ${action} blocked: ${ack.error ?? 'declined'}. Do not retry — acknowledge briefly.`);
    };

    if (claimKey && claimApi) {
      const claim = claimApi.claimGateRequest(claimKey);
      if (!claim.owner && claim.requestId && !claimApi.gateRequestAlreadyDecided(claim.requestId)) {
        // The claim lives in agent-writable /tmp, so the card it names is joined only when its stored request is
        // the one this hook would file. Anything else gets this hook's own card below.
        const peer = binding.readStagedRequest(claim.requestId);
        if (peer && binding.peerRequestMatches(peer, claim.requestId, request)) {
          // A peer staged this card: wait on ITS decision so the human answers once.
          const receipt = binding.gateRequestReceipt(peer);
          const peerDeadline = typeof peer.deadlineAt === 'number' ? Math.min(peer.deadlineAt, deadlineAt) : deadlineAt;
          return decide(await awaitGateAnswer(claim.requestId, peerDeadline), receipt);
        }
      }
      // We own the claim, or nobody published in time: stage below. Two cards beats no gate.
    }

    // A throw anywhere after the claim is taken must release it, or the peer waits out the full publish window for
    // a card that will never exist.
    let requestId: string;
    let receipt: string;
    try {
      const routing = getSessionRouting();
      requestId = `gate-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const filed = { action: request.action, requestId, ...request };
      receipt = binding.gateRequestReceipt(filed);
      await writeMessageOut({
        id: requestId,
        kind: 'system',
        platform_id: routing?.platform_id ?? null,
        channel_type: routing?.channel_type ?? null,
        thread_id: routing?.thread_id ?? null,
        content: JSON.stringify(filed),
      });
    } catch (err) {
      if (claimKey && claimApi) claimApi.abandonGateClaim(claimKey);
      throw err;
    }
    if (claimKey && claimApi) claimApi.publishGateClaim(claimKey, requestId);

    return decide(await awaitGateAnswer(requestId, deadlineAt), receipt);
  };
}

// One approval card per tool call (Codex only): in a Codex container this hook and the plugin's `codex-guard.ts`
// both run concurrently on every tool call with the same `tool_use_id`, and both reach the email gate.
// OPT-IN is load-bearing: the Claude SDK also supplies `tool_use_id`, but there this hook is the only gate, so a
// claim could only cost a wait and another agent-writable file. Only `codex-hooks/runner.ts` passes
// `sharedApprovalClaim`. A core without the claim exports degrades to two cards, never a skipped gate.

interface GateClaimApi {
  gateClaimKey: (toolUseId: string, action: string) => string;
  claimGateRequest: (key: string) => { owner: boolean; requestId?: string | null };
  publishGateClaim: (key: string, requestId: string) => void;
  abandonGateClaim: (key: string) => void;
  /**
   * Makes the claim safe to read: the claim dir is agent-writable /tmp, so an ALREADY-decided requestId is a replayed
   * past approval, not a live peer. Required; a core without it disables the claim. DECIDED is `delivered` or
   * `failed`, never `pending`, which is the state a loser should wait on.
   */
  gateRequestAlreadyDecided: (requestId: string) => boolean;
}

let _gateClaimApi: GateClaimApi | null | undefined;

async function loadGateClaimApi(): Promise<GateClaimApi | null> {
  if (_gateClaimApi !== undefined) return _gateClaimApi;
  try {
    const core = (await import(guardCorePath())) as Record<string, unknown>;
    const ok =
      typeof core.gateClaimKey === 'function' &&
      typeof core.claimGateRequest === 'function' &&
      typeof core.publishGateClaim === 'function' &&
      typeof core.abandonGateClaim === 'function' &&
      typeof core.gateRequestAlreadyDecided === 'function';
    _gateClaimApi = ok ? (core as unknown as GateClaimApi) : null;
  } catch {
    _gateClaimApi = null;
  }
  return _gateClaimApi;
}

export function resetGateClaimApiForTest(): void {
  _gateClaimApi = undefined;
}

// ADVISORY git-clone nudge, not a security boundary (the agent already has RW to managed dirs): agents must use the
// create_worktree / clone_repo MCP tools. The whole command is rejected when it mentions a managed dir anywhere
// alongside `git clone`, since `git clone … /tmp/x && mv /tmp/x /workspace/agent/…` defeated a per-segment check.
// Known residual bypasses are documented in the core.
const GIT_CLONE_RE = /\bgit\s+clone\b/;
const MANAGED_DIR_RE = /\/workspace\/(?:agent|worktrees|workgroup|global|extra|thread|plugins)\b/;
const GIT_CLONE_BLOCK_MSG =
  'Ad-hoc `git clone` into a managed dir (/workspace/{agent,worktrees,workgroup,...}) is blocked. Use the `create_worktree` MCP tool for an existing repo, or `clone_repo` to add a new one. If the clone is ephemeral, keep the entire command within /tmp.';

export function createBlockGitCloneHook(): HookCallback {
  return async (input) => {
    const pre = input as PreToolUseHookInput;
    const command = (pre.tool_input as { command?: string })?.command;
    if (!command) return {};

    const evaluator = await loadCoreEvaluator('evaluateGitCloneDestination');
    if (evaluator) {
      try {
        const verdict = evaluator(command);
        // Fail-closed: anything that isn't an explicit `allow` is a block.
        if (verdict?.action !== 'allow') return denyBash(verdict?.reason ?? GIT_CLONE_BLOCK_MSG);
        return {};
      } catch {
        // evaluator threw — fall through to the inline fallback.
      }
    }

    if (!GIT_CLONE_RE.test(command)) return {};
    if (MANAGED_DIR_RE.test(command)) return denyBash(GIT_CLONE_BLOCK_MSG);
    return {};
  };
}

// Header-only MCP secrets must never reach the SDK's child-process env.
const SDK_ENV_DENYLIST: ReadonlySet<string> = new Set(MCP_HEADER_ONLY_SECRET_VARS);

function filterSdkEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    if (SDK_ENV_DENYLIST.has(k)) continue;
    out[k] = v;
  }
  return out;
}

/** Without passing plugins to the SDK, their hooks.json never loads even when the plugins dir is mounted. */
export interface PluginDiscovery {
  plugins: SdkPluginConfig[];
  preToolUseGuards: string[];
}

/**
 * `nanoclaw-plugin.json` is deliberately separate from Claude's plugin manifest: an explicit integration contract
 * rather than undocumented manifest extension fields.
 *
 * `excludePlugins` is honoured here against the relative path assembled from this walk's own `readdirSync` names,
 * never a `realpath`. Dropping a sub-plugin removes it from `plugins:`, which also drops its hooks and guards.
 */
export function discoverPlugins(
  pluginsRoot = process.env.CLAUDE_PLUGINS_ROOT || '/workspace/plugins',
  excluded: ExcludedPlugins = loadExcludedPlugins(),
): PluginDiscovery {
  if (!fs.existsSync(pluginsRoot)) return { plugins: [], preToolUseGuards: [] };
  const plugins: SdkPluginConfig[] = [];
  const preToolUseGuards = new Set<string>();
  const hasManifest = (p: string) => fs.existsSync(path.join(p, '.claude-plugin', 'plugin.json'));
  const addPlugin = (pluginPath: string): void => {
    plugins.push({ type: 'local', path: pluginPath });
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(pluginPath, 'nanoclaw-plugin.json'), 'utf8')) as {
        preToolUseGuards?: unknown;
      };
      if (Array.isArray(raw.preToolUseGuards)) {
        for (const guard of raw.preToolUseGuards) {
          if (typeof guard === 'string') preToolUseGuards.add(guard);
        }
      }
    } catch {
      // A plugin without the optional declaration remains a normal SDK plugin.
    }
  };
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(pluginsRoot).sort();
  } catch {
    return { plugins: [], preToolUseGuards: [] };
  }
  for (const entry of entries) {
    const repoPath = path.join(pluginsRoot, entry);
    if (isExcludedPluginPath(entry, excluded)) continue;
    try {
      if (!fs.statSync(repoPath).isDirectory()) continue;
    } catch {
      continue;
    }
    if (hasManifest(repoPath)) {
      // A repo can carry a root manifest for its own development while its marketplace publishes the installable
      // plugin from a subdirectory (impeccable: `./plugin`, which alone holds the hooks and agents).
      const published = marketplaceSubPlugins(repoPath).filter((rel) => hasManifest(path.join(repoPath, rel)));
      if (published.length === 0) {
        addPlugin(repoPath);
        continue;
      }
      for (const rel of published) {
        if (!isExcludedPluginPath(`${entry}/${rel}`, excluded)) addPlugin(path.join(repoPath, rel));
      }
      continue;
    }
    let subs: string[] = [];
    try {
      subs = fs.readdirSync(repoPath).sort();
    } catch {
      continue;
    }
    for (const sub of subs) {
      const subPath = path.join(repoPath, sub);
      const subRel = `${entry}/${sub}`;
      if (isExcludedPluginPath(subRel, excluded)) continue;
      try {
        if (!fs.statSync(subPath).isDirectory()) continue;
      } catch {
        continue;
      }
      if (hasManifest(subPath)) {
        addPlugin(subPath);
        continue;
      }
      // `<repo>/deprecated/` holds retired plugins; host skill discovery skips them too.
      if (sub === 'deprecated') continue;
      let sub2s: string[] = [];
      try {
        sub2s = fs.readdirSync(subPath).sort();
      } catch {
        continue;
      }
      for (const sub2 of sub2s) {
        const sub2Path = path.join(subPath, sub2);
        if (isExcludedPluginPath(`${subRel}/${sub2}`, excluded)) continue;
        try {
          if (!fs.statSync(sub2Path).isDirectory()) continue;
        } catch {
          continue;
        }
        if (hasManifest(sub2Path)) {
          addPlugin(sub2Path);
        }
      }
    }
  }
  return { plugins, preToolUseGuards: [...preToolUseGuards] };
}

/**
 * Past this many transcript bytes a cold container can't reload the .jsonl before the host's 30-min idle ceiling,
 * so the session is dropped and started clean.
 */
function transcriptRotateBytes(): number {
  return Number(process.env.CLAUDE_TRANSCRIPT_ROTATE_BYTES) || 12 * 1024 * 1024;
}

/** Measured from the transcript's first entry; a non-positive value disables the age check. */
function transcriptRotateAgeMs(): number {
  const raw = process.env.CLAUDE_TRANSCRIPT_ROTATE_AGE_DAYS;
  if (raw === undefined || raw.trim() === '') return 14 * 86_400_000;
  const days = Number(raw);
  if (!Number.isFinite(days)) return 14 * 86_400_000;
  return days > 0 ? days * 86_400_000 : Infinity;
}

function claudeProjectsDir(): string {
  return path.join(claudeConfigDir(), 'projects');
}

function claudeConfigDir(): string {
  return process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME || os.homedir(), '.claude');
}

function writeMemorySessionHook(hook: MemorySessionHookRegistration): void {
  // Container-only: outside a container $HOME/.claude is a developer's own config, and a hook pointing at a module
  // that isn't there breaks every host session on startup. The module ships only in the image, so check it exists.
  if (!fs.existsSync(hook.modulePath)) {
    console.warn(
      `[memory] refusing to register the session hook: ${hook.modulePath} does not exist. ` +
        'This code is container-only; writing here would corrupt a host config.',
    );
    return;
  }

  const configDir = claudeConfigDir();
  const settingsFile = path.join(configDir, 'settings.json');
  fs.mkdirSync(configDir, { recursive: true });

  const parsed: unknown = fs.existsSync(settingsFile) ? JSON.parse(fs.readFileSync(settingsFile, 'utf-8')) : {};
  if (!isRecord(parsed)) throw new Error(`${settingsFile} must contain a JSON object`);

  const hooks = parsed.hooks === undefined ? {} : parsed.hooks;
  if (!isRecord(hooks)) throw new Error(`${settingsFile} hooks must be a JSON object`);

  const sessionStart = hooks.SessionStart === undefined ? [] : hooks.SessionStart;
  if (!Array.isArray(sessionStart)) throw new Error(`${settingsFile} hooks.SessionStart must be an array`);

  const memoryCommands = new Set([hook.command, ...hook.legacyCommands]);
  const nextSessionStart = sessionStart
    .map((entry) => removeMemoryCommands(entry, memoryCommands))
    .filter((entry) => entry !== undefined);
  nextSessionStart.push({
    matcher: hook.sources.join('|'),
    hooks: [{ type: 'command', command: hook.command, timeout: 10 }],
  });

  hooks.SessionStart = nextSessionStart;
  parsed.hooks = hooks;
  fs.writeFileSync(settingsFile, JSON.stringify(parsed, null, 2) + '\n');
}

function removeMemoryCommands(value: unknown, commands: ReadonlySet<string>): unknown {
  if (!isRecord(value) || !Array.isArray(value.hooks)) return value;
  const hooks = value.hooks.filter((hook) => {
    if (!isRecord(hook)) return true;
    return typeof hook.command !== 'string' || !commands.has(hook.command);
  });
  return hooks.length > 0 ? { ...value, hooks } : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Scans project dirs for `<sessionId>.jsonl` rather than reproducing the SDK's mangled-cwd dir naming (session ids
 * are UUIDs, so this is unambiguous).
 */
function findTranscriptPath(sessionId: string): string | null {
  const projects = claudeProjectsDir();
  let dirs: string[];
  try {
    dirs = fs.readdirSync(projects);
  } catch {
    return null;
  }
  for (const dir of dirs) {
    const candidate = path.join(projects, dir, `${sessionId}.jsonl`);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * The WHOLE first line must be read: a truncated JSON prefix never parses (first entries run to ~100KB), and a null
 * here silently disables age-based rotation. A longer line logs and skips the age check.
 */
const TRANSCRIPT_FIRST_LINE_MAX_BYTES = 1024 * 1024;

/** Epoch-ms of the first transcript entry, or null if unreadable. */
function transcriptStartMs(transcriptPath: string): number | null {
  try {
    let firstLine: string;
    const fd = fs.openSync(transcriptPath, 'r');
    try {
      // +1 so a filled buffer means the line is genuinely LONGER than the cap.
      const buf = Buffer.alloc(TRANSCRIPT_FIRST_LINE_MAX_BYTES + 1);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      const nl = buf.indexOf(0x0a);
      const end = nl >= 0 && nl < n ? nl : n;
      if (end === n && n === buf.length) {
        log(`Transcript first line exceeds ${buf.length}B — age-based rotation skipped for ${transcriptPath}`);
        return null;
      }
      firstLine = buf.toString('utf-8', 0, end);
    } finally {
      fs.closeSync(fd);
    }
    const ts = (JSON.parse(firstLine) as { timestamp?: string } | null)?.timestamp;
    const ms = ts ? Date.parse(ts) : NaN;
    return Number.isNaN(ms) ? null : ms;
  } catch {
    return null;
  }
}

/** Auto-compact window in tokens; operator-overridable via CLAUDE_CODE_AUTO_COMPACT_WINDOW. */
const CLAUDE_CODE_AUTO_COMPACT_WINDOW = process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW || '165000';

/**
 * Opus runs only in its 1M-context form here. The CLI grants the 1M window only when the id literally carries
 * `[1m]`; a bare opus id under proxy auth collapses to 200k and force-compacts long sessions. Mirrors
 * `ensureOpus1mSuffix` in src/flag-parser.ts; a no-op for aliases and ids already carrying a suffix.
 */
function ensureOpus1mSuffix(model: string): string {
  // Fable shares the opus 1M-only policy; both span single- and two-segment version ids. Keep in sync with
  // src/flag-parser.ts ensureOpus1mSuffix.
  return /^claude-(?:opus-\d+(?:-\d+)?|fable-\d+(?:-\d+)?)$/i.test(model) ? `${model}[1m]` : model;
}

/** Claude CLI's `modelUsage` keys omit `[1m]` on newer releases while older ones keep it. */
function normalizeUsageModelKey(model: string): string {
  return model.replace(/\[1m\]$/i, '').toLowerCase();
}

/**
 * The concrete id a bare alias runs as, which is what `modelUsage` is keyed by: a bare alias compared against those
 * keys matches nothing, recording NULL effort. An alias with no env answer is returned unchanged and simply won't
 * match (under-claims, never guesses).
 */
function canonicalUsageModel(model: string | undefined, env: Record<string, string | undefined>): string | undefined {
  if (!model) return model;
  const key = CLAUDE_FAMILY_ALIAS_ENV[model.toLowerCase()];
  if (!key) return model; // already a concrete id
  const resolved = env[key];
  return resolved || model;
}

/**
 * Per-family default effort, applied only when nothing upstream (-e, group config, NANOCLAW_EFFORT_OVERRIDE) chose
 * one. The values are operator policy; Haiku 4.5 gets none because it has no effort control at the API.
 */
function defaultEffortForModel(model: string | undefined): string | undefined {
  if (!model) return 'high';
  const m = model.toLowerCase();
  if (m === 'opus' || m.startsWith('claude-opus-')) return 'high';
  if (m === 'sonnet' || m.startsWith('claude-sonnet-')) return 'high';
  if (m === 'fable' || m.startsWith('claude-fable-')) return 'high';
  if (m.startsWith('claude-haiku-4-')) return undefined;
  if (m === 'haiku' || m.startsWith('claude-haiku-')) return 'medium';
  return 'high';
}

/**
 * Provider-side safety net: model/effort mismatches arrive from layers that never see both (a model-blind
 * NANOCLAW_EFFORT_OVERRIDE, a sticky -e with a later -m), and an unsupported value would 400 at the API. Keep the
 * support sets consistent with MODEL_EFFORT_SUPPORT in src/flag-parser.ts (not importable from this package).
 */
function clampEffortForModel(model: string | undefined, effort: string | undefined): string | undefined {
  if (!effort) return effort;
  const m = (model ?? '').toLowerCase();
  if (m.startsWith('claude-haiku-4-')) return undefined;
  // Every other model this install runs supports the full effort surface.
  return effort;
}

/**
 * Claude Code's error text when a resumed session can't be found. An invalid thinking signature (the continuation
 * was signed by a different serving upstream after an auth-path change) is treated the same: reset and start fresh.
 */
const STALE_SESSION_RE =
  /no conversation found|ENOENT.*\.jsonl|session.*not found|invalid `?signature`? in `?thinking`? block/i;

/**
 * Distinct from STALE_SESSION_RE: prompt-too-long needs a cleared continuation PLUS an in-turn retry on a fresh
 * session, otherwise the same message fails on the next poll too.
 */
const PROMPT_TOO_LONG_RE = /prompt is too long|prompt_too_long|maximum context length|context[_ ]length.*exceed/i;

/**
 * The Agent SDK's process-exit errors. `claude` is a `/bin/sh` wrapper, so a signal reaches the SDK as exit
 * 128+N (134 = SIGABRT); a low exit code is the CLI's own deliberate failure and is left to the other rungs.
 */
const PROCESS_EXIT_RE = /^Claude Code process (?:exited with code (\d+)\b|terminated by signal SIG[A-Z0-9]+)/;

export class ClaudeProvider implements AgentProvider {
  readonly supportsNativeSlashCommands = true;

  private assistantName?: string;
  private readonly fastMode: boolean;
  private mcpServers: Record<string, McpServerConfig>;
  private env: Record<string, string | undefined>;
  private additionalDirectories?: string[];
  private readonly stickyConfig: z.infer<typeof claudeConfigSchema>;

  /**
   * API-key fallbacks (ANTHROPIC_API_KEY_N, sorted by N). The host forwards them only to a wiki maintenance
   * container with no OAuth token; everywhere else this stays empty.
   */
  private fallbackKeys: Array<{ name: string; value: string }>;
  private nextFallback = 0;

  /**
   * OAuth tokens (CLAUDE_CODE_OAUTH_TOKEN, _N). If ANTHROPIC_API_KEY is also set, API-key rotation is used instead: it
   * is the only credential the SDK uses then. Circular [primary, ...fallbacks]: wrapping back to the primary means a
   * transient blip can't strand the container on a worse credential. Position is sticky across turns; the per-turn
   * cycle budget resets each turn.
   */
  private oauthRing: CredentialSlot[] = [];
  private oauthRingPos = 0;
  private oauthRotationsThisCycle = 0;
  /** Names of slots the API refused. Env is fixed for the container's life, so a refused token stays refused. */
  private readonly rejectedOauthSlots = new Set<string>();
  private attemptActed = false;
  private refusedUntil = new Map<string, string>();
  private memorySessionHook?: MemorySessionHookRegistration;

  constructor(options: ProviderOptions = {}) {
    this.assistantName = options.assistantName;
    this.fastMode = options.speed === 'fast';
    // The SDK's stdio MCP config has no cwd field (checked against 0.3.197), so cwd-bearing servers go through
    // cwd-shim.ts rather than silently starting in the container's default cwd.
    this.mcpServers = Object.fromEntries(
      Object.entries(options.mcpServers ?? {}).map(([name, server]) => [name, shimCwd(server)]),
    );
    this.additionalDirectories = options.additionalDirectories;
    // The CLI emits `session_state_changed` (running/idle) only when asked.
    // Idle is what settles a prompt whose echo was dropped; see MessageStream.
    this.env = filterSdkEnv({
      ...(options.env ?? {}),
      CLAUDE_CODE_AUTO_COMPACT_WINDOW,
      CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1',
    });
    this.stickyConfig = claudeConfigSchema.parse(options.providerConfig ?? {});
    this.fallbackKeys = Object.entries(this.env)
      .filter(([k, v]) => ANTHROPIC_FALLBACK_RE.test(k) && typeof v === 'string' && v.length > 0)
      .sort(([a], [b]) => {
        const na = Number(a.match(ANTHROPIC_FALLBACK_RE)![1]);
        const nb = Number(b.match(ANTHROPIC_FALLBACK_RE)![1]);
        return na - nb;
      })
      .map(([k, v]) => ({ name: k, value: v as string }));
    if (this.fallbackKeys.length > 0) {
      log(
        `Loaded ${this.fallbackKeys.length} ANTHROPIC_API_KEY fallback(s): ${this.fallbackKeys.map((k) => k.name).join(', ')}`,
      );
    }
    // The host strips OneCLI's `placeholder` sentinel, so a primary still holding it means no usable OAuth ring.
    const ringPrimary = this.env.CLAUDE_CODE_OAUTH_TOKEN;
    if (ringPrimary && ringPrimary !== 'placeholder') this.oauthRing = oauthCredentialRing(this.env);
    if (this.oauthRing.length > 1) {
      log(
        `Loaded ${this.oauthRing.length - 1} CLAUDE_CODE_OAUTH_TOKEN fallback(s): ${this.oauthRing
          .slice(1)
          .map((slot) => slot.name)
          .join(', ')}`,
      );
    }
  }

  /**
   * Slot order is the operator's priority; plan utilization never reorders the ring.
   *
   * Never called from the constructor or `query()`: session state lives in the outbound session DB, so a provider
   * built in a unit test would create a session DB at the production path. The runner entrypoint calls it once,
   * after the mailbox has started. Best-effort: a read failure is logged and ignored.
   */
  restorePersistedCredentialSlot(): void {
    const now = Date.now();
    let stored: Record<string, string> = {};
    try {
      stored = getCredentialRefusals('claude');
    } catch (err) {
      log(`Could not read persisted credential refusals: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.refusedUntil = new Map(Object.entries(stored).filter(([, until]) => Date.parse(until) > now));
    if (this.refusedUntil.size < Object.keys(stored).length) this.persistRefusals();

    const spent = new Set((process.env.CLAUDE_SPENT_SLOTS ?? '').split(',').filter(Boolean));
    const firstSlot = (skip: (slot: CredentialSlot) => boolean) => this.oauthRing.findIndex((slot) => !skip(slot));
    let start = firstSlot((slot) => spent.has(slot.name) || this.refusedUntil.has(tokenFingerprint(slot)));
    if (start === -1) start = firstSlot((slot) => spent.has(slot.name));
    if (start <= 0) return;
    this.oauthRingPos = start;
    const active = this.oauthRing[start];
    this.mirrorActiveCredential('CLAUDE_CODE_OAUTH_TOKEN', active.value);
    log(`Starting on credential slot ${active.name}: the slots before it are marked spent or still refused`);
  }

  /**
   * Bash subprocesses and other in-process callers sign with the active slot. Callers that read the ring from
   * process.env (the review service, task scripts) lose the primary's value when it is overwritten, so it stays there
   * as `_0`. Only in process.env: this.env is what the SDK hands the CLI, and the CLI's children must not gain a token.
   */
  private mirrorActiveCredential(name: 'CLAUDE_CODE_OAUTH_TOKEN' | 'ANTHROPIC_API_KEY', value: string): void {
    const primary = process.env[name];
    if (primary && !process.env[`${name}_0`]) process.env[`${name}_0`] = primary;
    this.env[name] = value;
    process.env[name] = value;
  }

  /** Best-effort persist; never throws — a respawn just re-derives via rotation. */
  private persistRefusals(): void {
    const now = Date.now();
    try {
      setCredentialRefusals(
        'claude',
        Object.fromEntries([...this.refusedUntil].filter(([, until]) => Date.parse(until) > now)),
      );
    } catch (err) {
      log(`Failed to persist credential refusals: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  registerMemorySessionHook(hook: MemorySessionHookRegistration): void {
    writeMemorySessionHook(hook);
    this.memorySessionHook = hook;
  }

  isSessionInvalid(err: unknown): boolean {
    const msg = err instanceof Error ? err.message : String(err);
    return STALE_SESSION_RE.test(msg);
  }

  isContextTooLong(err: unknown): boolean {
    const msg = err instanceof Error ? err.message : String(err);
    return PROMPT_TOO_LONG_RE.test(msg);
  }

  isRetryable(err: unknown): boolean {
    const classification =
      typeof err === 'object' && err !== null && 'classification' in err
        ? (err as { classification?: unknown }).classification
        : undefined;
    if (classification === 'quota' || classification === 'rate_limit' || classification === CREDENTIAL_REJECTED) {
      return true;
    }
    const msg = err instanceof Error ? err.message : String(err);
    return RETRYABLE_ERROR_RE.test(msg);
  }

  isTransientOverload(err: unknown): boolean {
    const msg = err instanceof Error ? err.message : String(err);
    return msg.startsWith('transient_overload:');
  }

  isLocalProcessCrash(err: unknown): boolean {
    const match = PROCESS_EXIT_RE.exec(err instanceof Error ? err.message : String(err));
    if (!match) return false;
    return match[1] === undefined || Number(match[1]) > 128;
  }

  transcriptHasPrompt(continuation: string | undefined, prompt: string, sinceMs: number): boolean {
    if (!continuation) return false;
    const transcriptPath = findTranscriptPath(continuation);
    return transcriptPath !== null && transcriptContainsUserText(transcriptPath, prompt, sinceMs);
  }

  /** The CLI authenticates with the OAuth ring only when no API key is set; a set key wins. */
  private usingOauth(): boolean {
    return !this.env.ANTHROPIC_API_KEY && Boolean(this.env.CLAUDE_CODE_OAUTH_TOKEN);
  }

  rotateApiKey(failure?: unknown): { rotated: boolean; slot?: string; position?: number; ringSize?: number } {
    if (this.usingOauth()) {
      const refused = this.oauthRing[this.oauthRingPos];
      if (refused && !this.isTransientOverload(failure)) {
        this.refusedUntil.set(tokenFingerprint(refused), usableAgainAt(failure));
        this.persistRefusals();
      }
      // Circular, giving up only once every OTHER credential was tried this cycle, so a healed primary is reachable
      // again on a later turn.
      const landing = this.nextOauthSlot();
      if (!landing) return { rotated: false };
      this.oauthRingPos = landing.index;
      this.oauthRotationsThisCycle += landing.steps;
      const next = this.oauthRing[this.oauthRingPos];
      this.mirrorActiveCredential('CLAUDE_CODE_OAUTH_TOKEN', next.value);
      log(
        `Rotated CLAUDE_CODE_OAUTH_TOKEN → ${next.name} ` +
          `(ring ${this.oauthRingPos + 1}/${this.oauthRing.length}, cycle ${this.oauthRotationsThisCycle}/${this.oauthRing.length - 1})`,
      );
      return { rotated: true, slot: next.name, position: this.oauthRingPos + 1, ringSize: this.oauthRing.length };
    }
    if (this.nextFallback >= this.fallbackKeys.length) return { rotated: false };
    const next = this.fallbackKeys[this.nextFallback++];
    if (this.env.ANTHROPIC_API_KEY === next.value) {
      // The base key already equals this fallback: skip to the next.
      return this.rotateApiKey(failure);
    }
    this.mirrorActiveCredential('ANTHROPIC_API_KEY', next.value);
    log(`Rotated ANTHROPIC_API_KEY → ${next.name} (${this.nextFallback}/${this.fallbackKeys.length})`);
    // Never persisted: this pool is forward-only (`nextFallback` never wraps), so a respawn is its only reset.
    return { rotated: true, slot: next.name, position: this.nextFallback + 1, ringSize: this.fallbackKeys.length + 1 };
  }

  spentCredential(err: unknown): { slot: string; fingerprint: string; resetAt: string | null } | null {
    const active = this.oauthRing[this.oauthRingPos];
    if (!active || !this.usingOauth()) return null;
    const event = (err as { event?: { classification?: unknown; resetAt?: unknown; window?: unknown } } | null)?.event;
    if (event?.classification !== 'rate_limit' && event?.classification !== 'quota') return null;
    // A model-scoped window (a pinned tier spent) leaves the account serving other models.
    if (event.window !== 'five_hour' && event.window !== 'seven_day') return null;
    return {
      slot: active.name,
      fingerprint: tokenFingerprint(active),
      resetAt: typeof event.resetAt === 'string' ? event.resetAt : null,
    };
  }

  lastAttemptActed(): boolean {
    return this.attemptActed;
  }

  /** The first slot past the active one that this cycle's budget reaches and the API has not refused. */
  private nextOauthSlot(): { index: number; steps: number } | null {
    const size = this.oauthRing.length;
    for (let steps = 1; this.oauthRotationsThisCycle + steps <= size - 1; steps++) {
      const index = (this.oauthRingPos + steps) % size;
      if (!this.rejectedOauthSlots.has(this.oauthRing[index].name)) return { index, steps };
    }
    return null;
  }

  /**
   * Records that the API refused the active OAuth slot. Returns whether to rethrow for the ring to go on: true while
   * any slot has not been refused, even one out of this turn's reach, because the error result poll-loop would see
   * otherwise reads as a recovered turn. False leaves that plain result to end a lone token, API-key auth, or a ring
   * that has refused every slot.
   */
  private recordCredentialRejection(): boolean {
    const active = this.oauthRing[this.oauthRingPos];
    if (!active || !this.usingOauth()) return false;
    this.rejectedOauthSlots.add(active.name);
    log(`Credential slot ${active.name} was refused by the API; skipping it for this container`);
    return this.rejectedOauthSlots.size < this.oauthRing.length;
  }

  private clearServingSlotRefusal(): void {
    const active = this.oauthRing[this.oauthRingPos];
    if (!active || !this.usingOauth() || !this.refusedUntil.delete(tokenFingerprint(active))) return;
    this.persistRefusals();
  }

  /**
   * Called at the start of every turn so a since-healed credential (e.g. a reset 5-hour cap) is reachable again.
   * The API-key pool stays forward-only.
   */
  resetRotationCycle(): void {
    this.oauthRotationsThisCycle = 0;
  }

  maybeRotateContinuation(continuation: string): string | null {
    const transcriptPath = findTranscriptPath(continuation);
    if (!transcriptPath) return null;

    let size: number;
    try {
      size = fs.statSync(transcriptPath).size;
    } catch {
      return null;
    }

    const maxBytes = transcriptRotateBytes();
    const startMs = transcriptStartMs(transcriptPath);
    const ageMs = startMs === null ? 0 : Date.now() - startMs;
    const maxAgeMs = transcriptRotateAgeMs();

    let reason: string | null = null;
    if (size > maxBytes) {
      reason = `transcript ${(size / 1_048_576).toFixed(1)}MB > ${(maxBytes / 1_048_576).toFixed(0)}MB cap`;
    } else if (startMs !== null && ageMs > maxAgeMs) {
      reason = `transcript ${(ageMs / 86_400_000).toFixed(1)}d old > ${(maxAgeMs / 86_400_000).toFixed(0)}d cap`;
    }
    if (!reason) return null;

    // Preserve a readable summary, then move the heavy .jsonl out of the
    // resume path so the SDK starts a fresh session and the disk is reclaimed.
    archiveTranscriptFile(transcriptPath, continuation, this.assistantName);
    try {
      fs.renameSync(transcriptPath, `${transcriptPath}.rotated-${Date.now()}`);
    } catch (err) {
      log(`Failed to move rotated transcript aside: ${err instanceof Error ? err.message : String(err)}`);
    }
    return reason;
  }

  query(input: QueryInput): AgentQuery {
    if (!this.memorySessionHook) throw new Error('Claude memory session hook was not registered');
    const recordCredentialRejection = () => this.recordCredentialRejection();
    const clearServingSlotRefusal = () => this.clearServingSlotRefusal();
    this.attemptActed = false;
    const markAttemptActed = () => {
      this.attemptActed = true;
    };
    const stream = new MessageStream();
    const initialPromptId = stream.push(input.prompt);
    // Set by the first `session_state_changed`. Until the CLI proves it emits idle, report no queued work, so a CLI
    // without the events cannot pin a turn.
    let sessionStateSeen = false;
    // Live background tasks from `background_tasks_changed`, a level signal with REPLACE semantics (swap the set per
    // payload, never pair start/finish). Ambient entries are excluded, as the SDK asks.
    const liveBackgroundTasks = new Set<string>();
    // `hasBackgroundWork`'s hold. Latched: released only at the CLI's idle with the set empty, never at the
    // membership change that empties it, because between that drain and the idle (or the follow-up turn's `init`)
    // the work is not over. The CLI withholds idle only for background subagents; for other task types (backgrounded
    // Bash, monitors, …) idle arrives with them still live and never comes again, so `idleSeenWithHold` lets their
    // drain release the hold. That evidence covers only `idleCoveredTasks`: a task joining afterwards drops it.
    let backgroundHold = false;
    // Top-level assistant text not yet known to be mid-turn or final (see ProviderEvent `interim_text`).
    let pendingAssistantText: string | null = null;
    let idleSeenWithHold = false;
    let idleCoveredTasks = new Set<string>();

    // Per-turn input wins over sticky config, then the CONCRETE id the host resolved for this group
    // (NANOCLAW_CLAUDE_MODEL). ANTHROPIC_DEFAULT_OPUS_MODEL is the `opus` ALIAS answer, read here only as a fallback
    // for containers from a host predating NANOCLAW_CLAUDE_MODEL; never make the alias carry the group's model again
    // (every `model: opus` subagent would silently run it). Never undefined: the CLI would fall back to its own
    // built-in model, ignoring the configured chain. A concrete id also keeps defaultEffortForModel answering for the
    // model that actually runs. Bare opus gets `[1m]` (see ensureOpus1mSuffix).
    const rawModel =
      input.model ??
      this.stickyConfig.model ??
      process.env.NANOCLAW_CLAUDE_MODEL ??
      process.env.ANTHROPIC_DEFAULT_OPUS_MODEL ??
      'opus';
    const model = rawModel ? ensureOpus1mSuffix(rawModel) : rawModel;
    // Effort precedence: -e (turn/sticky) → group providerConfig → NANOCLAW_EFFORT_OVERRIDE (set by the host only
    // when a channel or group default is configured) → family default.
    const requestedEffort =
      input.effort ?? this.stickyConfig.effort ?? process.env.NANOCLAW_EFFORT_OVERRIDE ?? defaultEffortForModel(model);
    // Clamp: an effort the model doesn't support would 400 at the API.
    const effort = clampEffortForModel(model, requestedEffort);
    const instructions = appendActiveRuntimeContext(input.systemContext?.instructions, {
      provider: 'claude',
      model: model ?? 'claude:cli-default',
      effort: effort ?? null,
    });
    // ultracode is a session flag applied via the SDK control request below, not an effort value; effort is already
    // forced to xhigh when it is set.
    const ultracode = input.ultracode === true;
    // The only runtime record of the requested model+effort: the CLI never logs the request body.
    log(
      `query: model=${model ?? '(cli default)'} effort=${effort ?? '(none)'}` +
        `${effort !== requestedEffort ? ` (clamped from ${requestedEffort ?? '(none)'})` : ''}` +
        `${ultracode ? ' ultracode' : ''}`,
    );

    // Discovered per query so hot-mounted plugins load without a container restart.
    const pluginDiscovery = discoverPlugins();
    const plugins = pluginDiscovery.plugins;
    const pluginOwnsBashEmailGate = pluginDiscovery.preToolUseGuards.includes('bash-email');
    if (plugins.length > 0) {
      log(`Loaded ${plugins.length} plugin(s): ${plugins.map((p) => path.basename(p.path)).join(', ')}`);
    }
    if (pluginOwnsBashEmailGate) {
      log('Delegating Bash email approval gate to loaded plugin');
    }

    // Never rewrite a family alias or CLAUDE_CODE_SUBAGENT_MODEL to the group's model here: both are install
    // constants from the spawn env, and the model in force travels as the SDK's own `model` option.
    const perQueryEnv: Record<string, string | undefined> = { ...this.env, PATH: withCodexShimPath(this.env.PATH) };

    // The ring slot is fixed for the query's life (the CLI subprocess starts with this env), so it is captured here,
    // not at sample time; utilization is per account, and unlabelled samples would blend accounts. When an API key is
    // also set the CLI uses it, so samples belong to no slot.
    const usingOauth = this.usingOauth();
    const oauthSlot = usingOauth ? (this.oauthRing[this.oauthRingPos]?.name ?? null) : null;
    // Scoped per-group tokens reuse the global pool's `_N` names, so identity is the PAIR (credentialSet, account).
    const who: AccountIdentity = {
      account: oauthSlot,
      credentialSet: usingOauth ? (process.env.NANOCLAW_OAUTH_CREDENTIAL_SET ?? null) : null,
      lane: laneForSlot(process.env.CLAUDE_CODE_OAUTH_LANES, oauthSlot),
    };

    // Set when a SUBAGENT hits quota (sync PostToolUse hook or async task_notification). The credential is fixed for
    // the query's life, so detection interrupts the query and translateEvents throws this into poll-loop's rotation
    // catch.
    let subagentQuotaError: string | null = null;

    // Passed as `options.abortController` so abort() really tears the CLI child down: stdin EOF alone was not
    // reliably observed, and an abandoned query could keep burning an exhausted credential after the replay moved on.
    const queryAbortController = new AbortController();

    // Outer bound on the `toolsInFlight` leak: a fresh query has no tool running.
    resetToolInFlightTracking();

    // A resumed query()'s modelUsage continues from the totals the transcript saved, so its first result already
    // carries the earlier turns. Read before the CLI starts: it appends this query's own cost-state to the same file.
    const resumedModelUsage = input.continuation
      ? readResumedModelUsage(findTranscriptPath(input.continuation), input.continuation)
      : null;

    // User settings.env overrides the child process env. Invocation settings win without rewriting the shared file.
    const ttl =
      input.continuation && perQueryEnv.NANOCLAW_CLAUDE_FRESH_TASK_CACHE === '1'
        ? '1h'
        : perQueryEnv.CLAUDE_CODE_PROMPT_CACHE_TTL;
    const settings = {
      ...(this.fastMode ? { fastMode: true } : {}),
      ...(ttl ? { env: { CLAUDE_CODE_PROMPT_CACHE_TTL: ttl, CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: ttl } } : {}),
    };
    const sdkResult = (sdkQueryOverride ?? sdkQuery)({
      prompt: stream,
      options: {
        cwd: input.cwd,
        additionalDirectories: this.additionalDirectories,
        resume: input.continuation,
        model: model,
        abortController: queryAbortController,
        ...(effort ? { effort: effort as EffortLevel } : {}),
        ...(this.fastMode || ttl ? { settings } : {}),
        // `display: 'summarized'` makes thinking text visible; the default is empty text plus signature.
        thinking: { type: 'adaptive', display: 'summarized' },
        pathToClaudeCodeExecutable: claudeCodeExecutable,
        systemPrompt: instructions
          ? { type: 'preset' as const, preset: 'claude_code' as const, append: instructions }
          : undefined,
        disallowedTools: SDK_DISALLOWED_TOOLS,
        env: perQueryEnv,
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        settingSources: ['project', 'user', 'local'],
        mcpServers: this.mcpServers,
        plugins: plugins.length > 0 ? plugins : undefined,
        hooks: {
          PreToolUse: [
            {
              matcher: 'Bash',
              // List position does NOT order execution: these run concurrently on the original input. The rewrite must
              // stay the ONLY hook returning updatedInput (see createBashCommandRewriteHook).
              hooks: [
                createManagedGitMaintenanceHook(),
                createSelfApprovalBlockHook(),
                createBlockSnowflakeConnectorHook(),
                createBlockGitCloneHook(),
                createBlockCodexCompanionHook(),
                createBashCommandRewriteHook({ closeStdin: true }),
              ],
            },
            // A callback that throws (an ack it cannot read) proceeds unless its matcher blocks on failure, and this
            // provider bypasses the permission prompt that would otherwise follow, so the send gate has its own entry.
            ...(pluginOwnsBashEmailGate
              ? []
              : [
                  {
                    matcher: 'Bash',
                    timeout: IN_PROCESS_GATE_WAIT_MS / 1000 + GATE_HOOK_KILL_MARGIN_S,
                    onFailure: 'block' as const,
                    hooks: [createEmailGateHook({ waitMs: IN_PROCESS_GATE_WAIT_MS })],
                  },
                ]),
            // NO MATCHER, deliberately: `preToolUseHook` records `container_state` for EVERY tool and enforces
            // SDK_DISALLOWED_TOOLS, which no Bash matcher would reach.
            // DO NOT DROP THIS ENTRY IN A MERGE RESOLUTION; claude.preToolUse-registration.test.ts asserts it is here.
            { hooks: [preToolUseHook] },
            { matcher: TASK_LIST_TOOL_NAME, hooks: [createSubagentTaskListDenyHook()] },
          ],
          PostToolUse: [
            { hooks: [postToolUseHook, createApprovedRunHintHook('PostToolUse')] },
            // A sync subagent's quota exhaustion arrives only as a tool_result inside this turn, so this hook is the
            // only place to see it (async ones land on task_notification in translateEvents).
            {
              matcher: SUBAGENT_TOOL_MATCHER,
              hooks: [
                createSubagentQuotaHook({
                  onDetect: (marked) => {
                    if (!subagentQuotaError) subagentQuotaError = marked;
                  },
                  interrupt: () => sdkResult.interrupt(),
                }),
              ],
            },
          ],
          PostToolUseFailure: [{ hooks: [postToolUseHook, createApprovedRunHintHook('PostToolUseFailure')] }],
          PreCompact: [{ hooks: [createPreCompactHook(this.assistantName)] }],
        },
      },
    });

    let aborted = false;
    const backgroundScheduled = new Set<string>();
    // Each query() opens a new modelUsage counter.
    const usageCounterScope = randomUUID();

    async function* translateEvents(): AsyncGenerator<ProviderEvent> {
      type ResultModelUsage = {
        inputTokens?: number;
        outputTokens?: number;
        cacheReadInputTokens?: number;
        cacheCreationInputTokens?: number;
        costUSD?: number;
      };
      function extractUsage(m: {
        usage?: {
          input_tokens?: number | null;
          output_tokens?: number | null;
          cache_creation_input_tokens?: number | null;
          cache_read_input_tokens?: number | null;
        };
        total_cost_usd?: number;
        modelUsage?: Record<string, ResultModelUsage>;
      }): TurnUsageInfo | TurnUsageInfo[] {
        const modelEntries = m.modelUsage ? Object.entries(m.modelUsage) : [];
        // modelUsage carries its own per-model tokens (children included) while result.usage covers only the main
        // loop, so model count must never switch the accounting source.
        if (modelEntries.length > 0) {
          return modelEntries.map(([model, u]) => ({
            accounting: {
              kind: 'cumulative' as const,
              scope: usageCounterScope,
              ...(resumedModelUsage?.has(model) ? { resumedFrom: resumedModelUsage.get(model) } : {}),
            },
            model,
            inputTokens: u.inputTokens ?? null,
            outputTokens: u.outputTokens ?? null,
            cacheReadTokens: u.cacheReadInputTokens ?? null,
            cacheWriteTokens: u.cacheCreationInputTokens ?? null,
            costUsd: typeof u.costUSD === 'number' ? u.costUSD : null,
          }));
        }
        return {
          // Per-turn MAIN LOOP only, excluding child calls: never combine it with cumulative total_cost_usd or
          // subtract another turn from it.
          accounting: { kind: 'per-turn' },
          model: null,
          inputTokens: m.usage?.input_tokens ?? null,
          outputTokens: m.usage?.output_tokens ?? null,
          cacheReadTokens: m.usage?.cache_read_input_tokens ?? null,
          cacheWriteTokens: m.usage?.cache_creation_input_tokens ?? null,
          costUsd: null,
        };
      }
      let context: TurnContext = { startTokens: null, compactions: [] };
      let sawMainRequest = false;
      let messageCount = 0;
      let lastToolProgressAt = 0;
      const TOOL_PROGRESS_MIN_INTERVAL_MS = 1500;

      // Lets task_notification tell a real subagent from an auto-backgrounded Bash. Turn-scoped and bounded by tool
      // calls, so no eviction.
      const toolNameById = new Map<string, string>();

      // Latest `rate_limit_event` since the last result; cleared after each result so a turn with none reports NULL
      // rather than a stale reading.
      let lastRateLimitInfo: SdkRateLimitInfo | undefined;

      // ultracode is a flag SETTING, settable only through the apply_flag_settings control request. Non-fatal: a CLI
      // that doesn't honor it continues at the already-set xhigh effort.
      if (ultracode) {
        try {
          await sdkResult.applyFlagSettings({ ultracode: true });
          log('ultracode enabled for session (xhigh + standing dynamic-workflow orchestration)');
        } catch (err) {
          log(
            `applyFlagSettings(ultracode) failed — continuing without: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      // An intentional abort() surfaces as an error thrown by the iterator itself, not as a message. The catch
      // swallows ONLY that, keyed on the `aborted` flag rather than the error's shape; every deliberate throw in the
      // loop fires before `aborted` is set and still propagates.
      try {
        for await (const message of sdkResult) {
          if (aborted) return;
          // Thrown here because a subagent's quota failure never reaches the result-branch throws below.
          if (subagentQuotaError) throw new Error(subagentQuotaError);
          messageCount++;

          yield { type: 'activity' };

          if (message.type === 'system' && message.subtype === 'init') {
            yield { type: 'init', continuation: message.session_id };
          } else if (message.type === 'result') {
            pendingAssistantText = null;
            // Inner bound on the `toolsInFlight` leak: a turn with a result has no FOREGROUND tool left running.
            resetToolInFlightTracking();
            // Error subtypes carry their message in `errors[]`, not `result`; surface either so a billing or quota
            // notice reaches the user.
            const m = message as {
              result?: string;
              is_error?: boolean;
              errors?: string[];
              // Typed from the SDK so a bump that drops the echo fails typecheck
              // instead of silently making every result unprompted.
              user_message_uuid?: (SDKResultSuccess | SDKResultError)['user_message_uuid'];
              user_message_uuids?: (SDKResultSuccess | SDKResultError)['user_message_uuids'];
              usage?: {
                input_tokens?: number | null;
                output_tokens?: number | null;
                cache_creation_input_tokens?: number | null;
                cache_read_input_tokens?: number | null;
              };
              total_cost_usd?: number;
              modelUsage?: Record<string, ResultModelUsage>;
              // The SDK's own round-trip count for the turn: the `steps` signal.
              num_turns?: number;
              api_error_status?: number | null;
            };
            const text = m.result ?? (m.errors && m.errors.length > 0 ? m.errors.join('\n') : null);
            // Retry-path guards run FIRST: they turn error text into a throw so poll-loop retries instead of posting
            // the raw error to the user's channel.
            if (text && QUOTA_RESULT_RE.test(text)) {
              throw new Error(`subscription_quota_exhausted: ${text}`);
            }
            if (text && SUBSCRIPTION_BLOCKED_RE.test(text)) {
              // Same rotation path as quota exhaustion; a distinct marker for diagnosability.
              throw new Error(`subscription_access_disabled: ${text}`);
            }
            if (text && POISONED_CONTINUATION_RE.test(text)) {
              // The same history would fail every future turn; poll-loop's isSessionInvalid branch clears it.
              throw new Error(text);
            }
            if (text && TRANSIENT_OVERLOAD_RESULT_RE.test(text)) {
              throw new Error(`transient_overload: ${text}`);
            }
            if (isCredentialRejection(m) && recordCredentialRejection()) {
              throw Object.assign(new Error(text ?? 'Claude credential rejected'), {
                classification: CREDENTIAL_REJECTED,
              });
            }
            if (m.is_error !== true) clearServingSlotRefusal();
            const answeredPrompts = stream.answer([
              ...(m.user_message_uuids ?? []),
              ...(m.user_message_uuid ? [m.user_message_uuid] : []),
            ]);
            turnActive = sessionStateSeen ? stream.outstanding.size > 0 : false;
            const effortHeldAllTurn = effortTransitionsThisTurn === 0;
            // Cleared BEFORE the yield: poll-loop applies settings while the generator is suspended there, so a later
            // reset would wipe transitions belonging to the NEXT turn.
            effortTransitionsThisTurn = 0;
            const completedContext = context;
            context = { startTokens: null, compactions: [] };
            sawMainRequest = false;
            yield {
              context: completedContext,
              type: 'result',
              text,
              isError: m.is_error === true,
              // Cleared from the outstanding set before the yield, so hasQueuedWork is truthful at this result.
              answeredPrompts,
              // Only the `activeModel` entry gets effort; see providers/turn-effort.ts.
              usage: attachTurnEffort(extractUsage(m), {
                model: activeUsageModel,
                normalizeModel: normalizeUsageModelKey,
                // Unequal means the effort moved mid-turn, so neither half describes the aggregate: NULL both.
                effective: effortHeldAllTurn ? activeEffort : null,
                requested: effortHeldAllTurn ? activeRequestedEffort : null,
              }),
              steps: typeof m.num_turns === 'number' ? m.num_turns : null,
              rateLimit: lastRateLimitInfo
                ? {
                    type: lastRateLimitInfo.rateLimitType ?? null,
                    utilization: lastRateLimitInfo.utilization ?? null,
                    resetsAt: resetsAtIso(lastRateLimitInfo.resetsAt),
                  }
                : null,
            };
            lastRateLimitInfo = undefined; // scoped to the turn that just closed
          } else if (message.type === 'system' && (message as { subtype?: string }).subtype === 'api_retry') {
            yield { type: 'error', message: 'API retry', retryable: true };
          } else if (message.type === 'rate_limit_event') {
            const info = (message as { rate_limit_info?: SdkRateLimitInfo }).rate_limit_info;
            lastRateLimitInfo = info; // held for the `result` that closes this turn
            recordRateLimitSamples(rateLimitEventToSamples(info, who));
            const blocked = classifyRateLimitEvent(info);
            if (!blocked) {
              if (info?.status === 'allowed_warning') {
                log(
                  `rate-limit warning: ${info.rateLimitType ?? 'window'} at ${
                    info.utilization != null ? `${Math.round(info.utilization * 100)}%` : 'high'
                  } utilization`,
                );
              }
            } else {
              yield {
                type: 'error',
                message: blocked.message,
                retryable: false,
                classification: blocked.classification,
                resetAt: blocked.resetAt,
                window: info?.rateLimitType ?? null,
              };
            }
          } else if (message.type === 'system' && message.subtype === 'compact_boundary') {
            const meta = message.compact_metadata;
            if (!('parent_tool_use_id' in message) || message.parent_tool_use_id == null) {
              context.compactions.push({ preTokens: meta?.pre_tokens ?? null, postTokens: meta?.post_tokens ?? null });
            }
            const detail = meta?.pre_tokens ? ` (${meta.pre_tokens.toLocaleString()} tokens compacted)` : '';
            // Not a `result`: a synthetic result without a <message> block triggers the re-send nudge and the agent
            // duplicates its previous message.
            log(`Context compacted${detail}.`);
            yield { type: 'activity' };
          } else if (message.type === 'system' && (message as { subtype?: string }).subtype === 'task_notification') {
            const tn = message as { summary?: string; status?: string; tool_use_id?: string };
            const toolName = tn.tool_use_id ? toolNameById.get(tn.tool_use_id) : undefined;
            // An ASYNC subagent's quota death lands here, not on the PostToolUse hook.
            const asyncQuotaError = subagentQuotaFromTaskNotification(tn, toolName);
            if (asyncQuotaError) {
              if (!subagentQuotaError) subagentQuotaError = asyncQuotaError;
              const split = asyncQuotaError.indexOf(': ');
              log(
                `Subagent hit ${asyncQuotaError.slice(0, split)} — interrupting turn so poll-loop can rotate: ` +
                  asyncQuotaError.slice(split + 2),
              );
              // Yield the label BEFORE throwing: the throw unwinds straight to poll-loop, so this is the last chance
              // to tell the user why the turn restarted.
              yield {
                type: 'progress',
                message: formatBlockquoteLabel('↻', "subagent hit the credential slot's limit — rotating and retrying"),
              };
              try {
                void sdkResult.interrupt()?.catch?.((err: unknown) => {
                  log(`Subagent quota interrupt failed: ${err instanceof Error ? err.message : String(err)}`);
                });
              } catch (err) {
                log(`Subagent quota interrupt threw: ${err instanceof Error ? err.message : String(err)}`);
              }
              // Thrown directly: an interrupted stream may never emit another message.
              throw new Error(subagentQuotaError);
            }
            if (shouldForwardTaskNotification(toolName)) {
              const summary = tn.summary || 'Task notification';
              const emoji = (tn.status && TASK_NOTIFICATION_EMOJI[tn.status]) || '🔧';
              yield { type: 'progress', message: formatBlockquoteLabel(emoji, summary) };
            }
          } else if (
            message.type === 'system' &&
            (message as { subtype?: string }).subtype === 'background_tasks_changed'
          ) {
            const payload = message as { tasks?: { task_id?: string; ambient?: boolean; task_type?: string }[] };
            liveBackgroundTasks.clear();
            for (const t of Array.isArray(payload.tasks) ? payload.tasks : []) {
              if (t && typeof t.task_id === 'string' && t.ambient !== true) liveBackgroundTasks.add(t.task_id);
            }
            if (liveBackgroundTasks.size > 0) backgroundHold = true;
            if (idleSeenWithHold) {
              for (const id of liveBackgroundTasks) {
                if (!idleCoveredTasks.has(id)) {
                  // Evidence and its scope go together: drop both.
                  idleSeenWithHold = false;
                  idleCoveredTasks = new Set();
                  break;
                }
              }
            }
            const releasedAtDrain = liveBackgroundTasks.size === 0 && idleSeenWithHold;
            if (releasedAtDrain) {
              // The CLI already went idle over these tasks and no idle follows this drain, so this is the release.
              backgroundHold = false;
              idleSeenWithHold = false;
              idleCoveredTasks = new Set();
            }
            log(
              `Background tasks: ${liveBackgroundTasks.size} live` +
                (releasedAtDrain ? ' (hold released at drain)' : backgroundHold ? ' (hold)' : ''),
            );
            if (releasedAtDrain) yield { type: 'background_work', live: 0 };
          } else if (
            message.type === 'system' &&
            (message as { subtype?: string }).subtype === 'session_state_changed'
          ) {
            sessionStateSeen = true;
            if ((message as { state?: string }).state === 'idle') {
              const unansweredPrompts = stream.settle();
              if (stream.outstanding.size === 0) turnActive = false;
              if (unansweredPrompts.length > 0) yield { type: 'settled', unansweredPrompts };
              // Report the background level HERE, not at the membership change: the CLI withholds idle while
              // background agents run (CLI 2.1.272), so `live: 0` at idle confirms no follow-up turn is coming.
              if (liveBackgroundTasks.size === 0) backgroundHold = false;
              else if (backgroundHold) {
                idleSeenWithHold = true;
                idleCoveredTasks = new Set(liveBackgroundTasks);
              }
              yield { type: 'background_work', live: liveBackgroundTasks.size };
            }
          } else if (message.type === 'assistant') {
            turnActive = true;
            const blocks = (message as { message?: { content?: unknown } }).message?.content;
            // A subagent's assistant messages ride this stream too; only the parent speaks to people.
            const topLevel = (message as { parent_tool_use_id?: string | null }).parent_tool_use_id == null;
            // Top-level only: a subagent's usage measures ITS context window, not ours.
            if (topLevel) {
              const occupancy = claudeContextOccupancy(message.message?.usage);
              recordContextTokens(occupancy);
              if (!sawMainRequest && context.compactions.length === 0 && message.message?.model !== '<synthetic>') {
                sawMainRequest = true;
                context.startTokens = occupancy > 0 ? occupancy : null;
              }
              // What actually answered, not what was asked for: `opus` stays an alias until the API serves it.
              recordServedModel(message.message?.model);
            } else {
              // A subagent frame: which worker ran and on which model, both OBSERVED. Effort is not on the frame and
              // stays null rather than parsed from a type name like `worker-xhigh`. Keyed by parent_tool_use_id, so a
              // worker streaming many frames counts once.
              const key = (message as { parent_tool_use_id?: string | null }).parent_tool_use_id;
              if (key) {
                recordSubagent(key, {
                  type: (message as { subagent_type?: string }).subagent_type ?? null,
                  model: message.message?.model ?? null,
                });
              }
            }
            if (Array.isArray(blocks)) {
              let sawToolUse = false;
              for (const block of blocks) {
                const b = block as { type?: string; id?: string; name?: string; text?: unknown };
                if (b.type === 'tool_use' && b.id && b.name) toolNameById.set(b.id, b.name);
                if (b.type === 'tool_use') markAttemptActed();
                if (!topLevel) continue;
                // Text is mid-turn only once a tool call follows it, possibly in a later message. Text still pending
                // at `result` is the final text the result carries, so it is never emitted twice.
                if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
                  pendingAssistantText = pendingAssistantText ? `${pendingAssistantText}\n${b.text}` : b.text;
                } else if (b.type === 'tool_use') {
                  sawToolUse = true;
                }
              }
              // A message that calls a tool is not the turn's last, so ALL buffered text is mid-turn, including text
              // after the tool_use block.
              if (sawToolUse && pendingAssistantText) {
                const text = pendingAssistantText;
                pendingAssistantText = null;
                yield { type: 'interim_text', text };
              }
            }
            // The label group shares one throttle window; it is not a per-label rate limit.
            const labels = deriveProgressLabels(message);
            if (labels.length > 0) {
              const now = Date.now();
              if (now - lastToolProgressAt >= TOOL_PROGRESS_MIN_INTERVAL_MS) {
                for (const label of labels) {
                  yield { type: 'progress', message: label };
                }
                lastToolProgressAt = now;
              }
            }
          }
        }
      } catch (err) {
        if (aborted) return;
        throw err;
      }
      // Second, load-bearing gate: `interrupt()` may end the stream with no further message, so the top-of-loop check
      // never runs again and the turn would complete silently with a dead subagent.
      if (subagentQuotaError) throw new Error(subagentQuotaError);
      log(`Query completed after ${messageCount} SDK messages`);
    }

    // Updated by applySettings so an effort-only change clamps against the model actually in effect.
    let activeModel = model;
    // Same for effort, which `result` stamps onto usage. `activeRequestedEffort` is the PRE-clamp value, which tells a
    // Haiku 4.5 turn ("high configured, none sent") apart from one never configured.
    let activeEffort = effort;
    let activeRequestedEffort = requestedEffort;
    // How many times the effort MOVED while a turn was active; any mid-turn movement makes that turn's aggregate
    // usage unattributable (NULL). An idle-boundary change completes its awaited applyFlagSettings round-trip before
    // the next push() opens the turn, so it attributes cleanly to the new effort.
    let turnActive = true;
    let effortTransitionsThisTurn = 0;
    // Separate from activeModel, which must stay in the form setModel/clampEffortForModel expect; attribution can only
    // compare canonical ids (see canonicalUsageModel).
    let activeUsageModel = canonicalUsageModel(model, perQueryEnv);

    return {
      push: (msg) => {
        turnActive = true;
        return stream.push(msg);
      },
      initialPromptId,
      // Holds the turn level while a prompt is unanswered, until its echo or the CLI's idle; there is no runner-side
      // timer, and the 30-minute ceiling stays the bound.
      hasQueuedWork: () => sessionStateSeen && stream.outstanding.size > 0,
      // Background agents outlive their launching turn and report back into this stream; holding busy while any are
      // live keeps the task reaper off the container (see backgroundHold). Gated on sessionStateSeen: the release
      // arrives only behind CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS, so a CLI without it must not pin a container.
      hasBackgroundWork: () => sessionStateSeen && backgroundHold,
      backgroundForegroundTools: (minAgeMs) => {
        const calls = backgroundableToolsInFlight();
        for (const { id, tool, startedAt } of calls) {
          if (backgroundScheduled.has(id)) continue;
          backgroundScheduled.add(id);
          const timer = setTimeout(
            () => {
              if (aborted || !toolsInFlight.has(id)) return;
              // Unlatched on no-match or failure: a call still inside a PreToolUse hook has no task to move yet.
              const failed = (err: unknown) => {
                backgroundScheduled.delete(id);
                log(`backgroundTasks(${tool} ${id}) failed: ${err instanceof Error ? err.message : String(err)}`);
              };
              try {
                sdkResult.backgroundTasks(id).then((moved) => {
                  if (moved) {
                    log(`Moved ${tool} ${id} to the background so a waiting message is read now`);
                  } else {
                    backgroundScheduled.delete(id);
                    log(`backgroundTasks(${tool} ${id}) matched no foreground task`);
                  }
                }, failed);
              } catch (err) {
                failed(err);
              }
            },
            Math.max(0, startedAt + minAgeMs - Date.now()),
          );
          timer.unref?.();
        }
        return calls.length;
      },
      foregroundToolsInFlight: () => mainThreadToolsInFlight(),
      end: () => stream.end(),
      events: translateEvents(),
      // The SDK installs systemPrompt at query creation and has no control request to replace it.
      requiresRestartForRuntimeContext: true,
      // A getter so creation and a mid-stream retarget cannot report different models.
      get resolvedModel() {
        return activeModel;
      },
      // The effort that actually RAN, after precedence and clamp. Status must read this: `querySettings.effort` holds
      // user intent only.
      get resolvedEffort() {
        return activeEffort ?? null;
      },
      abort: () => {
        aborted = true;
        stream.end();
        // Idempotent: aborting an already-aborted controller is a documented no-op.
        queryAbortController.abort();
      },
      // Re-runs query()'s effort chain so a model switch without -e lands on the new model's family default.
      applySettings: async (s) => {
        // `s.model === undefined` means LEAVE THE LIVE MODEL UNCHANGED: a flagless mid-turn message resolves to it,
        // and reinterpreting it would drag a one-shot `-m1` turn off its model mid-answer. To retarget, pass the model
        // explicitly. Effort, by contrast, is recomputed for the model in force on every call.
        const newModel = s.model ? ensureOpus1mSuffix(s.model) : undefined;
        if (newModel && newModel !== activeModel) {
          await sdkResult.setModel(newModel);
          activeModel = newModel;
          // A live `-m sonnet` arrives as a bare alias too, so re-resolve the attribution target.
          activeUsageModel = canonicalUsageModel(newModel, perQueryEnv);
        }
        const requested =
          s.effort ??
          this.stickyConfig.effort ??
          process.env.NANOCLAW_EFFORT_OVERRIDE ??
          defaultEffortForModel(activeModel);
        const clamped = clampEffortForModel(activeModel, requested);
        if (clamped === 'max') {
          // Settings.effortLevel has no 'max': throw so the poll-loop reopens the query, where effort accepts max.
          throw new Error("effortLevel control cannot express 'max'");
        }
        const settings: { effortLevel: 'low' | 'medium' | 'high' | 'xhigh' | null; ultracode?: boolean } = {
          effortLevel: (clamped as 'low' | 'medium' | 'high' | 'xhigh' | undefined) ?? null,
        };
        if (s.ultracode !== undefined) settings.ultracode = s.ultracode;
        await sdkResult.applyFlagSettings(settings);
        // Only AFTER the control request lands, so a throw leaves the trackers describing what is really in effect.
        // Counted only when a turn is in flight and the value MOVES; an idle-boundary change finishes before push().
        const turnInFlight = turnActive || (sessionStateSeen && (backgroundHold || stream.outstanding.size > 0));
        if (turnInFlight && (clamped !== activeEffort || requested !== activeRequestedEffort)) {
          effortTransitionsThisTurn++;
        }
        activeEffort = clamped;
        activeRequestedEffort = requested;
        log(
          `applySettings (live): model=${activeModel} effort=${clamped ?? '(none)'}` +
            `${s.ultracode !== undefined ? ` ultracode=${s.ultracode}` : ''}`,
        );
      },
    };
  }
}

registerProvider('claude', (opts) => new ClaudeProvider(opts));
registerProviderConfigSchema('claude', claudeConfigSchema);
