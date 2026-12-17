import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { markScriptSkipped, type MessageInRow } from '../db/messages-in.js';
import { touchHeartbeat } from '../heartbeat.js';
import {
  beginProviderBusyScope,
  carryScriptWake,
  endProviderBusyScope,
  getCarriedScriptWake,
} from '../modules/mailbox/index.js';
import { evaluateManagedGitCommand } from '../managed-git-guard.js';
import { retainCompleteRecallPairs } from '../pending-batch.js';
import { CODEX_SHIM_DIR, withCodexShimPath } from '../codex-shim-path.js';
import { importGuardCore } from '../guard-core-paths.js';
import { MCP_HEADER_ONLY_SECRET_VARS } from '../providers/secret-env.js';
import { writeGateRow } from './gate-row.js';

// 120s default (env-overridable): legitimate watcher scripts run past 30s, and repeated timeouts auto-pause a series.
// Read per call so tests can drive a real timeout.
function scriptTimeoutMs(): number {
  const parsed = Number.parseInt(process.env.NANOCLAW_TASK_SCRIPT_TIMEOUT_MS ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 120_000;
}
const SCRIPT_MAX_BUFFER = 1024 * 1024;
// On timeout the group gets SIGTERM, so a script can trap it and clean up as it could under execFile, then SIGKILL
// after the grace. Worst case a timed-out script holds the queue for timeout + grace + reap cap.
const SCRIPT_KILL_GRACE_MS = 2_000;
// SIGKILL is not synchronous; wait this long for the group to vanish before moving on.
const SCRIPT_KILL_REAP_MS = 1_000;

export interface ScriptResult {
  wakeAgent: boolean;
  data?: unknown;
}

function log(msg: string): void {
  console.error(`[task-script] ${msg}`);
}

// Pre-task scripts run unattended with no approval round-trip, so they go through the SAME evaluator as the
// interactive Bash hook, and only its explicit allow, in a verdict that is well formed throughout, runs a script.
type BashEvaluator = (command: string, opts?: { skipGate?: boolean }) => unknown;
type EvaluatorLoad = { evaluate: BashEvaluator } | { error: string };

/** Loaded per script: importGuardCore keeps the module until its file changes, so a repaired core is picked up. */
async function loadBashEvaluator(): Promise<EvaluatorLoad> {
  try {
    const { module: core, path } = await importGuardCore('destructive');
    const fn = core.evaluateBashCommand;
    if (typeof fn !== 'function') return { error: `evaluateBashCommand missing from guard core ${path}` };
    return { evaluate: fn as BashEvaluator };
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuses the script unrun: returns the load error to classifyScript, which refuses it
  } catch (err) {
    return { error: `guard core unavailable (${err instanceof Error ? err.message : String(err)})` };
  }
}

type Verdict = { action: 'allow' | 'block' | 'gate'; reason?: string };

/**
 * The verdict's own data properties, each read once from its descriptor, or null unless it is a plain object whose
 * `action` is a known string and whose `reason`, if present, is a string. Nothing else on the object is consulted,
 * so neither a getter nor a toJSON can change what is decided.
 */
function wellFormedVerdict(value: unknown): Verdict | null {
  if (typeof value !== 'object' || value === null || Object.getPrototypeOf(value) !== Object.prototype) return null;
  const actionField = Object.getOwnPropertyDescriptor(value, 'action');
  const reasonField = Object.getOwnPropertyDescriptor(value, 'reason');
  if (!actionField || !('value' in actionField)) return null;
  if (reasonField && !('value' in reasonField)) return null;
  const action: unknown = actionField.value;
  const reason: unknown = reasonField?.value;
  if (action !== 'allow' && action !== 'block' && action !== 'gate') return null;
  if (reason !== undefined && typeof reason !== 'string') return null;
  return reason === undefined ? { action } : { action, reason };
}

export type ScriptVerdict = { safe: boolean; reason?: string; guardUnavailable?: boolean };

/** Refuse a pre-task script unless the interactive Bash gate's evaluator explicitly allows it. */
async function classifyScript(script: string): Promise<ScriptVerdict> {
  // Managed canonical metadata is host-only; enforce that before the Bootstrap evaluator.
  const managedGit = evaluateManagedGitCommand(script);
  if (managedGit.action === 'deny') return { safe: false, reason: managedGit.reason };

  const load = await loadBashEvaluator();
  if ('error' in load) return { safe: false, guardUnavailable: true, reason: load.error };
  let verdict: Verdict | null;
  try {
    verdict = wellFormedVerdict(load.evaluate(script));
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuses the script unrun when the evaluator throws
  } catch (err) {
    return {
      safe: false,
      guardUnavailable: true,
      reason: `guard core errored (${err instanceof Error ? err.message : String(err)})`,
    };
  }
  if (!verdict) return { safe: false, guardUnavailable: true, reason: 'guard core returned a malformed verdict' };
  if (verdict.action === 'allow') return { safe: true };
  return { safe: false, reason: verdict.reason || verdict.action };
}

/**
 * Parity with the interactive Bash env (secret-env.ts): strip only the header-only secrets. Where Codex homes carry a
 * registration verdict, a script reaches codex through the shim, which checks it, as the agent's shells do.
 */
export function scriptEnv(shimDir: string = CODEX_SHIM_DIR): NodeJS.ProcessEnv {
  const strip = new Set<string>(MCP_HEADER_ONLY_SECRET_VARS);
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!strip.has(k)) env[k] = v;
  if (env.NANOCLAW_CODEX_VERDICT) env.PATH = withCodexShimPath(env.PATH, shimDir);
  return env;
}

export async function runScript(
  script: string,
  taskId: string,
  timeoutMs: number = scriptTimeoutMs(),
  onFailure?: (reason: string) => void,
): Promise<ScriptResult | null> {
  const scriptPath = path.join('/tmp', `task-script-${taskId}.sh`);
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });

  return new Promise((resolve) => {
    // Bash forks the last command of a script file instead of exec'ing it, so killing bash alone orphans that child
    // and its side effects still land. Run the script in its own process group and kill the whole group.
    const child = spawn('bash', [scriptPath], { detached: true, env: scriptEnv(), stdio: ['ignore', 'pipe', 'pipe'] });

    const out = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    const bytes = { stdout: 0, stderr: 0 };
    let killed = false;
    let overflow: 'stdout' | 'stderr' | null = null;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;

    const signalGroup = (signal: NodeJS.Signals | 0): boolean => {
      try {
        process.kill(-child.pid!, signal);
        return true;
      } catch {
        return false; // group already gone
      }
    };

    // After a kill, resolve only once the group is gone, so the next task's script never overlaps this one and no
    // signal is sent after the PGID could be reused.
    let closed = false;
    let groupGone = false;
    let poll: ReturnType<typeof setInterval> | undefined;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const tryFinish = (): void => {
      if (closed && (!killed || groupGone)) finish(null);
    };
    const endGroup = (): void => {
      clearInterval(poll);
      clearTimeout(graceTimer);
      groupGone = true;
      // A process that left the group can still hold the pipes open; drop them so 'close' fires, as execFile does.
      child.stdout.destroy();
      child.stderr.destroy();
      tryFinish();
    };
    const killGroup = (): void => {
      if (killed) return;
      killed = true;
      if (!signalGroup('SIGTERM')) return endGroup();
      poll = setInterval(() => {
        if (!signalGroup(0)) endGroup();
      }, 100);
      graceTimer = setTimeout(() => {
        signalGroup('SIGKILL');
        graceTimer = setTimeout(() => {
          log(`[${taskId}] process group still alive ${SCRIPT_KILL_REAP_MS}ms after SIGKILL; moving on`);
          endGroup();
        }, SCRIPT_KILL_REAP_MS);
      }, SCRIPT_KILL_GRACE_MS);
    };

    const timer = setTimeout(killGroup, timeoutMs);

    const collect = (stream: 'stdout' | 'stderr') => (chunk: Buffer) => {
      if (killed) return; // output is discarded anyway; keep draining without buffering
      out[stream].push(chunk);
      bytes[stream] += chunk.length;
      if (!overflow && bytes[stream] > SCRIPT_MAX_BUFFER) {
        overflow = stream;
        killGroup();
      }
    };
    child.stdout.on('data', collect('stdout'));
    child.stderr.on('data', collect('stderr'));

    let settled = false;
    const finish = (error: Error | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(poll);
      clearTimeout(graceTimer);
      try {
        fs.unlinkSync(scriptPath);
      } catch {
        /* best-effort cleanup */
      }

      const stdout = Buffer.concat(out.stdout).toString('utf8');
      const stderr = Buffer.concat(out.stderr).toString('utf8');
      if (stderr) {
        log(`[${taskId}] stderr: ${stderr.slice(0, 500)}`);
      }
      const fail = (reason: string): void => {
        log(`[${taskId}] ${reason}`);
        onFailure?.(reason);
        resolve(null);
      };

      if (error) return fail(`error: ${error.message}`);
      if (overflow) return fail(`error: ${overflow} maxBuffer length exceeded`);
      // A timeout acks as reason 'error', and eight consecutive 'error' acks auto-pause the whole series
      // (SCRIPT_FAIL_PAUSE_CAP). Name the ceiling, or an operator hunts for a bug in a script that is merely slow.
      if (killed) {
        return fail(
          `timed out after ${timeoutMs}ms and was killed; output discarded — raise NANOCLAW_TASK_SCRIPT_TIMEOUT_MS if the script is legitimately this slow`,
        );
      }
      if (exitCode !== 0) {
        const cause = exitCode === null ? `signal ${exitSignal}` : `exit code ${exitCode}`;
        return fail(`error: Command failed: bash ${scriptPath} (${cause})`);
      }

      const lines = stdout.trim().split('\n');
      const lastLine = lines[lines.length - 1];
      if (!lastLine) return fail('no output');

      try {
        const result = JSON.parse(lastLine);
        if (typeof result.wakeAgent !== 'boolean') {
          return fail(`output missing wakeAgent boolean: ${lastLine.slice(0, 200)}`);
        }
        resolve(result as ScriptResult);
      } catch {
        fail(`output is not valid JSON: ${lastLine.slice(0, 200)}`);
      }
    };

    child.on('error', finish);
    // 'close' waits for every holder of the stdio pipes, including background children of the script, so the
    // timeout still covers them.
    child.on('close', (code, signal) => {
      exitCode = code;
      exitSignal = signal;
      closed = true;
      tryFinish();
    });
  });
}

/**
 * Why a script gated its task: deliberate wakeAgent=false vs a broken script vs
 * a destructive script the classifier refused to run. 'blocked' acks like
 * 'error'; its gate row carries `guardRefused`, because a refusal repeats on
 * every retry and the host pauses the series on the first one.
 */
type ScriptSkipReason = 'gated' | 'error' | 'blocked';

export interface TaskScriptOutcome {
  keep: MessageInRow[];
  skipped: Array<{ id: string; reason: ScriptSkipReason }>;
}

/** Hand woken occurrences from the early gate to the poll loop, so their scripts do not run a second time. */
export function carryWokenTasks(rows: MessageInRow[]): void {
  for (const row of rows) {
    if (row.kind !== 'task') continue;
    try {
      const content = JSON.parse(row.content) as Record<string, unknown>;
      if (content.scriptOutput !== undefined) carryScriptWake(row.id, content.scriptOutput);
    } catch {
      /* not a script-enriched row */
    }
  }
}

/**
 * Run pre-task scripts for any task messages that carry one, serially.
 * - Errors / missing output / wakeAgent=false → task id added to `skipped`,
 *   with the reason. The caller acks these as script-skips (not plain
 *   completions) so the host can count consecutive failures and back off.
 * - wakeAgent=true → content JSON is mutated to carry `scriptOutput`, so the
 *   formatter renders it into the prompt.
 * Non-task messages and tasks without scripts pass through unchanged.
 */
export async function applyPreTaskScripts(
  messages: MessageInRow[],
  options?: {
    shouldStop?: () => boolean;
    classify?: (script: string) => Promise<ScriptVerdict>;
  },
): Promise<TaskScriptOutcome> {
  const keep: MessageInRow[] = [];
  const skipped: Array<{ id: string; reason: ScriptSkipReason }> = [];

  for (const msg of messages) {
    if (msg.kind !== 'task') {
      keep.push(msg);
      continue;
    }

    let content: Record<string, unknown>;
    try {
      content = JSON.parse(msg.content);
    } catch {
      keep.push(msg);
      continue;
    }

    const script = typeof content.script === 'string' ? (content.script as string) : null;
    if (!script) {
      keep.push(msg);
      continue;
    }

    // A host-gated fire already ran the script on the host; running it again would double its side effects.
    if (content.scriptOutput !== undefined) {
      keep.push(msg);
      continue;
    }
    const carried = getCarriedScriptWake(msg.id);
    if (carried) {
      if (carried.gatePending) {
        if (options?.shouldStop?.()) break;
        const retryResult = {
          wakeAgent: true,
          ...(carried.hasObservation ? { observation: carried.observation } : {}),
        };
        if (!(await writeGateRow(msg.id, retryResult, 'script produced no result'))) continue;
        carryScriptWake(msg.id, carried.output);
      }
      content.scriptOutput = carried.output;
      keep.push({ ...msg, content: JSON.stringify(content) });
      continue;
    }

    if (options?.shouldStop?.()) break;

    const verdict = await (options?.classify ?? classifyScript)(script);
    if (options?.shouldStop?.()) break;
    if (!verdict.safe && verdict.guardUnavailable) {
      // Not a verdict on the script: the next fire may find the guard back, so this backs off like a failed
      // script instead of pausing the series as a refusal does.
      log(`task ${msg.id} NOT RUN: the destructive-command guard could not judge it — ${verdict.reason}`);
      if (!(await writeGateRow(msg.id, null, `not run: the destructive-command guard is unavailable: ${verdict.reason}`)))
        continue;
      skipped.push({ id: msg.id, reason: 'error' });
      continue;
    }
    if (!verdict.safe) {
      log(`task ${msg.id} BLOCKED: destructive pre-task script refused — ${verdict.reason}`);
      if (
        !(await writeGateRow(msg.id, null, `refused by the destructive-command classifier: ${verdict.reason}`, {
          guardRefused: true,
        }))
      )
        continue;
      skipped.push({ id: msg.id, reason: 'blocked' });
      continue;
    }

    log(`running script for task ${msg.id}`);
    // The batch is claimed only AFTER scripts run, and the heartbeat means "alive", not "busy", so publish a busy
    // scope or the task reaper kills a long script mid-run. A scope, not the turn level: this runs concurrently
    // with a provider turn.
    touchHeartbeat();
    beginProviderBusyScope();
    let result: ScriptResult | null;
    let failure = 'script produced no result';
    try {
      result = await runScript(script, msg.id, undefined, (reason) => (failure = reason));
      if (result?.wakeAgent) {
        // Persist immediately before busy-scope cleanup or writeGateRow so a failure in either retries from
        // the saved carry instead of rerunning a cursor-advancing script.
        const hasObservation = Object.prototype.hasOwnProperty.call(result, 'observation');
        carryScriptWake(msg.id, result.data ?? null, {
          gatePending: true,
          ...(hasObservation
            ? { hasObservation: true, observation: (result as { observation?: unknown }).observation }
            : {}),
        });
      }
    } finally {
      endProviderBusyScope();
    }
    touchHeartbeat();
    if (!(await writeGateRow(msg.id, result, failure))) continue;

    if (!result || !result.wakeAgent) {
      const reason: ScriptSkipReason = result ? 'gated' : 'error';
      log(`task ${msg.id} skipped: ${reason === 'gated' ? 'wakeAgent=false' : 'script error, timeout, or no output'}`);
      skipped.push({ id: msg.id, reason });
      continue;
    }

    log(`task ${msg.id} wakeAgent=true, enriching prompt`);
    const scriptOutput = result.data ?? null;
    content.scriptOutput = scriptOutput;
    carryScriptWake(msg.id, scriptOutput);
    keep.push({ ...msg, content: JSON.stringify(content) });
  }

  return { keep, skipped };
}

/**
 * The poll loop's pre-task step, also run by the early gate: scripts run, every task they gated is acked as a
 * script skip, and what is returned may still reach the agent (recall pairs survive together or not at all).
 */
export async function gateBatchScripts(messages: MessageInRow[]): Promise<TaskScriptOutcome> {
  const { keep, skipped } = await applyPreTaskScripts(messages);
  if (skipped.length > 0) {
    markScriptSkipped(skipped);
    log(`Pre-task script skipped ${skipped.length} task(s): ${skipped.map((s) => s.id).join(', ')}`);
  }
  return { keep: retainCompleteRecallPairs(messages, keep), skipped };
}
