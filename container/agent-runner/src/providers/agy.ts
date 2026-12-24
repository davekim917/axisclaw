/**
 * agy (Antigravity CLI) as an agent provider. One long-lived `agy` per query in stream-json mode: prompts go in on
 * stdin one turn at a time, NDJSON events come out. The conversation id is the continuation, resumed with
 * `--conversation`. Tool calls run under `--dangerously-skip-permissions`: agy's own terminal sandbox cannot start
 * in an unprivileged container, so the global PreToolUse hook (the bootstrap agy guard, mounted read-only by the
 * host) is the only gate, and a query refuses to start without it.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { z } from 'zod';

import { memoryContextForSessionStart, type MemorySessionHookRegistration } from '../memory/session-hook.js';
import { CODEX_SHIM_DIR, withCodexShimPath } from '../codex-shim-path.js';
import { appendActiveRuntimeContext } from '../runtime-context.js';
import { GATE_HOOK_KILL_MARGIN_S, MAX_GATE_WAIT_MS } from '../gate-wait.js';
import { AGY_WORKSPACE_CUSTOMIZATION_DIRS } from './agy-workspace-dirs.js';
import { AGY_EFFORTS, AGY_MODEL_RE } from './model-vocabulary.js';
import { recordContextTokens } from '../turn-status.js';
import { registerProvider, registerProviderConfigSchema } from './provider-registry.js';
import { stripMcpHeaderOnlySecrets } from './secret-env.js';
import type { AgentProvider, AgentQuery, ProviderEvent, ProviderOptions, QueryInput } from './types.js';

const DEFAULT_AGY_MODEL = 'gemini-4-neon';
type AgyEffort = (typeof AGY_EFFORTS)[number];

const agyConfigSchema = z.strictObject({
  model: z.string().regex(AGY_MODEL_RE).optional(),
  effort: z.enum(AGY_EFFORTS).optional(),
});
registerProviderConfigSchema('agy', agyConfigSchema);

/** agy ships its own `send_message`, which its built-in prompt reserves for other agents. */
const AGY_SEND_MESSAGE = `## Which send_message

In these instructions, \`send_message\` is the \`nanoclaw\` MCP server's tool: \`call_mcp_tool\` with ServerName "nanoclaw" and ToolName "send_message". Use that one to reach people. agy's built-in \`send_message\` reaches only other agents.`;

const AGY_BINARY = '/usr/local/bin/agy';
const AGY_HOME = '/home/node/.gemini';
const AGY_HOOKS_PATH = `${AGY_HOME}/config/hooks.json`;
export const AGY_LOGIN_PATH = `${AGY_HOME}/antigravity-cli/antigravity-oauth-token`;
/**
 * The one hook command the registration may hold: container/agy-system/hooks.json, which the host mounts read-only.
 * agy runs a tool when a hook exits 0 with empty output, so the guard script turns every failure into a deny.
 */
export const AGY_GUARD_COMMAND =
  '/usr/bin/env -u BUN_OPTIONS -u BUN_INSPECT -u BUN_INSPECT_CONNECT_TO -u BUN_INSPECT_NOTIFY -u BUN_INSPECT_PRELOAD -u BUN_RUNTIME_TRANSPILER_CACHE_PATH -u NODE_OPTIONS -u NODE_PATH -u LD_PRELOAD -u LD_AUDIT -u LD_LIBRARY_PATH /bin/bash /workspace/plugins/bootstrap/plugins/workflow-agents/hooks/agy-guard.sh PreToolUse';
const ABORT_KILL_GRACE_MS = 10_000;
/** Above the bootstrap supervisor's watchdog and the approval wait it names, both derived from this value. */
const AGY_GUARD_TIMEOUT_S = MAX_GATE_WAIT_MS / 1000 + GATE_HOOK_KILL_MARGIN_S;
const GUARD_PROBE_TIMEOUT_MS = 60_000;
/** A call every guard policy refuses; the probe proves the registered command runs and denies. */
const GUARD_PROBE_CALL = { name: 'run_command', args: { CommandLine: 'rm -rf /workspace/agent' } };

/** The registration the host ships (container/agy-system/hooks.json), field for field. */
export function agyGuardRegistration(command: string = AGY_GUARD_COMMAND) {
  return {
    'nanoclaw-agy-guard': {
      PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command, timeout: AGY_GUARD_TIMEOUT_S }] }],
    },
  };
}

/** The hook file at or above `start`, if any: agy loads one from there, and `enabled: false` in it switches the global guard off. */
export function agyWorkspaceHooks(start: string): string | undefined {
  for (let dir = path.resolve(start); ; dir = path.dirname(dir)) {
    const found = AGY_WORKSPACE_CUSTOMIZATION_DIRS.map((d) => path.join(dir, d, 'hooks.json')).find((p) =>
      fs.existsSync(p),
    );
    if (found || dir === path.dirname(dir)) return found;
  }
}

/**
 * Why agy must not start, or null. The registration must be exactly the read-only guard entry, the registered command
 * must actually deny a destructive call when run, and no workspace hook file may override it.
 */
export function agyGuardRefusal(
  cwd: string,
  hooksPath: string = AGY_HOOKS_PATH,
  guardCommand = AGY_GUARD_COMMAND,
): string | null {
  let registration: unknown;
  try {
    registration = JSON.parse(fs.readFileSync(hooksPath, 'utf-8'));
  } catch {
    return `no readable guard registration at ${hooksPath}`;
  }
  if (JSON.stringify(registration) !== JSON.stringify(agyGuardRegistration(guardCommand))) {
    return `${hooksPath} is not exactly the agy guard registration`;
  }
  try {
    fs.accessSync(hooksPath, fs.constants.W_OK);
    return `${hooksPath} is writable, so the agent could replace the guard`;
  } catch {
    // Expected: a read-only mount refuses writes.
  }
  const override = agyWorkspaceHooks(cwd);
  if (override) return `${override} would override the guard`;
  const probe = spawnSync('/bin/sh', ['-c', guardCommand], {
    cwd,
    input: JSON.stringify({ hookEventName: 'PreToolUse', toolCall: GUARD_PROBE_CALL, cwd, workspacePaths: [cwd] }),
    encoding: 'utf-8',
    timeout: GUARD_PROBE_TIMEOUT_MS,
  });
  let decision: unknown;
  try {
    decision = (JSON.parse(probe.stdout ?? '') as { decision?: unknown }).decision;
  } catch {
    decision = undefined;
  }
  return decision === 'deny' ? null : 'the registered guard did not deny a destructive call when run';
}

interface AgyUsage {
  input_tokens?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
}

/** `result.usage` runs over the whole process; a turn is the difference from the previous result's. */
function usageDelta(now: AgyUsage | undefined, before: AgyUsage) {
  const d = (k: keyof AgyUsage) => Math.max(0, (now?.[k] ?? 0) - (before[k] ?? 0));
  return {
    inputTokens: d('input_tokens'),
    outputTokens: d('output_tokens') + d('thinking_tokens'),
    cacheReadTokens: d('cache_read_tokens'),
  };
}

const QUOTA_RE = /RESOURCE_EXHAUSTED|quota|rate limit|\b429\b/i;
/** What agy 1.5 reports when the copied login's refresh token is refused (revoked, expired, wrong account). */
const LOGIN_REFUSED_RE = /\bauthentication (failed|required)\b/i;

/** Maps agy's stream-json lines to provider events. Stateful per process: usage is cumulative there. */
export function createAgyStreamMapper(model: string) {
  let lastUsage: AgyUsage = {};
  let initSent = false;
  return {
    map(raw: string, aborted: boolean): ProviderEvent[] {
      let line: {
        event?: string;
        conversation_id?: string;
        result?: Record<string, unknown>;
        step_update?: { usage?: AgyUsage };
      };
      try {
        line = JSON.parse(raw);
      } catch {
        return [];
      }
      if (line.event === 'init' && typeof line.conversation_id === 'string' && !initSent) {
        initSent = true;
        return [{ type: 'init', continuation: line.conversation_id }];
      }
      if (line.event === 'step_update') {
        // Per model request; its prompt is input plus cache reads, which agy counts apart from input.
        const usage = line.step_update?.usage;
        if (usage) recordContextTokens((usage.input_tokens ?? 0) + (usage.cache_read_tokens ?? 0));
        return [{ type: 'activity' }];
      }
      if (line.event !== 'result' || !line.result) return [];
      const result = line.result as { status?: string; response?: string; error?: string; usage?: AgyUsage };
      const delta = usageDelta(result.usage, lastUsage);
      lastUsage = result.usage ?? lastUsage;
      if (result.status === 'SUCCESS') {
        return [
          {
            type: 'result',
            text: result.response ?? null,
            usage: { accounting: { kind: 'per-turn' }, model, ...delta },
            steps: null,
          },
        ];
      }
      // agy ends the turn of a process it was told to stop with an ERROR result; that is our own teardown.
      if (aborted) return [];
      const message = result.error || 'agy turn failed';
      const classification = LOGIN_REFUSED_RE.test(message)
        ? 'login_refused'
        : QUOTA_RE.test(message)
          ? 'quota'
          : undefined;
      return [{ type: 'error', message, retryable: false, ...(classification ? { classification } : {}) }];
    },
  };
}

export class AgyProvider implements AgentProvider {
  readonly supportsNativeSlashCommands = false;
  private readonly model: string;
  private readonly effort: AgyEffort | undefined;
  private readonly binary: string;
  private readonly hooksPath: string;
  private readonly guardCommand: string;
  private readonly codexShimDir: string;
  private memorySessionHook?: MemorySessionHookRegistration;

  constructor(
    options: ProviderOptions = {},
    internals: { binary?: string; hooksPath?: string; guardCommand?: string; codexShimDir?: string } = {},
  ) {
    const raw: Record<string, unknown> = { ...(options.providerConfig ?? {}) };
    if (raw.model === undefined && options.model && AGY_MODEL_RE.test(options.model)) raw.model = options.model;
    if (raw.effort === undefined && options.effort && (AGY_EFFORTS as readonly string[]).includes(options.effort)) {
      raw.effort = options.effort;
    }
    const sticky = agyConfigSchema.parse(raw);
    this.model = sticky.model ?? DEFAULT_AGY_MODEL;
    this.effort = sticky.effort;
    this.binary = internals.binary ?? AGY_BINARY;
    this.hooksPath = internals.hooksPath ?? AGY_HOOKS_PATH;
    this.guardCommand = internals.guardCommand ?? AGY_GUARD_COMMAND;
    this.codexShimDir = internals.codexShimDir ?? CODEX_SHIM_DIR;
  }

  registerMemorySessionHook(hook: MemorySessionHookRegistration): void {
    this.memorySessionHook = hook;
  }

  isSessionInvalid(err: unknown): boolean {
    const message = err instanceof Error ? err.message : String(err);
    return /conversation[^.]*(not found|does not exist|unknown)/i.test(message);
  }

  isQuotaExhausted(err: unknown): boolean {
    return QUOTA_RE.test(err instanceof Error ? err.message : String(err));
  }

  query(input: QueryInput): AgentQuery {
    if (!this.memorySessionHook) throw new Error('agy memory session hook was not registered');
    const model = input.model && AGY_MODEL_RE.test(input.model) ? input.model : this.model;
    const effort =
      input.effort && (AGY_EFFORTS as readonly string[]).includes(input.effort)
        ? (input.effort as AgyEffort)
        : this.effort;
    const args = [
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--dangerously-skip-permissions',
      '--model',
      model,
      ...(effort ? ['--effort', effort] : []),
      ...(input.continuation ? ['--conversation', input.continuation] : []),
    ];
    let nextPromptId = 0;
    const newPromptId = () => `agy-prompt-${nextPromptId++}`;
    const initialPromptId = newPromptId();
    // Always forward current channel instructions and Active Runtime (a respawn may reload updated channel policy or
    // model/effort), deduplicating only the static startup memory guidance on resumed conversations.
    const channelInstructions = [input.systemContext?.instructions, AGY_SEND_MESSAGE].filter(Boolean).join('\n\n');
    const instructions = appendActiveRuntimeContext(channelInstructions, {
      provider: 'agy',
      model,
      effort: effort ?? null,
    });
    const systemInstructions = input.continuation
      ? instructions
      : [instructions, memoryContextForSessionStart('startup')].filter(Boolean).join('\n\n');
    const initialText = `<system>\n${systemInstructions}\n</system>\n\n${input.prompt}`;
    /** Accepted prompts agy has not been sent yet; each stays claimed until a result answers it. */
    const queue: Array<{ id: string; text: string }> = [{ id: initialPromptId, text: initialText }];
    let inFlight: string | undefined;
    let ended = false;
    let aborted = false;
    let child: ChildProcess | undefined;
    const binary = this.binary;
    const hooksPath = this.hooksPath;
    const guardCommand = this.guardCommand;
    const codexShimDir = this.codexShimDir;
    const mapper = createAgyStreamMapper(model);

    const writeNext = () => {
      if (!child?.stdin || inFlight !== undefined) return;
      const next = queue.shift();
      if (next !== undefined) {
        inFlight = next.id;
        child.stdin.write(`${JSON.stringify({ event: 'user', message: { content: next.text } })}\n`);
      } else if (ended) {
        child.stdin.end();
      }
    };

    async function* gen(): AsyncGenerator<ProviderEvent> {
      const refusal = agyGuardRefusal(input.cwd, hooksPath, guardCommand);
      if (refusal) throw new Error(`agy refused to start: ${refusal}`);
      const proc = spawn(binary, args, {
        cwd: input.cwd,
        env: {
          ...stripMcpHeaderOnlySecrets(process.env),
          PATH: withCodexShimPath(process.env.PATH, codexShimDir),
          AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      child = proc;
      let stderr = '';
      proc.stderr?.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-4000);
      });
      const exited = new Promise<number | null>((resolve) => proc.on('close', (code) => resolve(code)));
      writeNext();
      let buffered = '';
      try {
        for await (const chunk of proc.stdout!) {
          buffered += chunk.toString();
          let newline: number;
          while ((newline = buffered.indexOf('\n')) >= 0) {
            const raw = buffered.slice(0, newline).trim();
            buffered = buffered.slice(newline + 1);
            if (!raw) continue;
            for (const event of mapper.map(raw, aborted)) {
              if (event.type === 'result' || event.type === 'error') {
                const answered = inFlight;
                inFlight = undefined;
                yield event.type === 'result' ? { ...event, answeredPrompts: answered ? [answered] : [] } : event;
                writeNext();
              } else {
                yield event;
              }
            }
          }
        }
      } finally {
        if (proc.exitCode === null) proc.kill('SIGKILL');
      }
      const code = await exited;
      if (code !== 0 && !aborted) throw new Error(`agy exited with code ${code}: ${stderr.trim().slice(-1000)}`);
    }

    return {
      resolvedModel: model,
      resolvedEffort: effort ?? null,
      initialPromptId,
      push(message: string) {
        const id = newPromptId();
        queue.push({ id, text: message });
        writeNext();
        return id;
      },
      hasQueuedWork: () => queue.length > 0,
      end() {
        ended = true;
        writeNext();
      },
      events: gen(),
      abort() {
        aborted = true;
        if (!child || child.exitCode !== null) return;
        child.kill('SIGINT');
        const proc = child;
        setTimeout(() => {
          if (proc.exitCode === null) proc.kill('SIGKILL');
        }, ABORT_KILL_GRACE_MS).unref();
      },
    };
  }
}

registerProvider('agy', (opts) => new AgyProvider(opts));
