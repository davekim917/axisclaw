import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';

import type { SpawnOptions, SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';

const STOP_GRACE_MS = 5_000;
const KILL_REAP_MS = 2_000;
const TREE_READ_MS = 50;
const STDERR_DRAIN_MS = 200;
const STDERR_KEPT_CHARS = 16_384;
const STDERR_SHOWN_CHARS = 2_048;
const SECRET_NAME_RE = /TOKEN|KEY|SECRET|PASSWORD/i;

/** What `act` returns, or `otherwise` when the process or thread it is about has ended or is not ours. */
function ifThere<T>(act: () => T, otherwise: T): T {
  try {
    return act();
  } catch (err) {
    if (!['ENOENT', 'ESRCH', 'EPERM'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
    return otherwise;
  }
}

/** True while there is a process to kill. */
const forceKill = (pid: number): boolean => ifThere(() => process.kill(pid, 'SIGKILL'), false);

/** `pid` and all it started. By parent, because each command the CLI runs leads a process session of its own. */
function processTree(pid: number): number[] {
  const threads = `/proc/${pid}/task`;
  const children = ifThere(() => fs.readdirSync(threads), [])
    .map((thread) => ifThere(() => fs.readFileSync(`${threads}/${thread}/children`, 'utf8'), ''))
    .flatMap((line) => line.split(' ').filter(Boolean));
  return [pid, ...children.flatMap((child) => processTree(Number(child)))];
}

/**
 * Starts the CLI for the Agent SDK and keeps hold of it, because the SDK ends a query by closing the CLI's input first.
 * A CLI that loses its input under a running hook answers that call with "The user doesn't want to take this action
 * right now. STOP…", saves that to the session and goes on with the turn. On SIGTERM it stops its commands and records
 * no refusal.
 */
export function createClaudeProcess() {
  let child: ChildProcess | undefined;
  let exited: Promise<unknown> = Promise.resolve();
  let stopping: Promise<void> | undefined;
  let stderrClosed: Promise<unknown> = Promise.resolve();
  let stderr = '';
  let secrets: string[] = [];

  const exitsWithin = (ms: number): Promise<boolean> =>
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), ms);
      void exited.then(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });

  const end = async (running: ChildProcess, pid: number): Promise<void> => {
    const tree = new Set([pid]);
    const read = (): void => [...tree].flatMap(processTree).forEach((found) => tree.add(found));
    read();
    running.kill('SIGTERM');
    // Read all along: once the CLI is gone, what it started meanwhile has another parent.
    for (const until = Date.now() + STOP_GRACE_MS; Date.now() < until && !(await exitsWithin(TREE_READ_MS)); ) read();
    const until = Date.now() + KILL_REAP_MS;
    for (read(); [...tree].filter(forceKill).length > 0; read()) {
      if (Date.now() > until) {
        console.error(`[claude-provider] The CLI (pid ${pid}) or a command of it outlived SIGKILL; going on anyway`);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, TREE_READ_MS));
    }
  };

  return {
    /** Without `signal`: it reports a kill as an error while the process still runs, and `stop()` ends it anyway. */
    spawn({ command, args, cwd, env }: SpawnOptions): SpawnedProcess {
      const started = spawn(command, args, { cwd, env, stdio: 'pipe' });
      child = started;
      exited = new Promise((resolve) => started.once('exit', resolve));
      secrets = Object.entries(env).flatMap(([name, value]) =>
        value && value.length >= 8 && SECRET_NAME_RE.test(name) ? [value] : [],
      );
      stderrClosed = once(started.stderr, 'close').catch(() => undefined);
      started.stderr.setEncoding('utf8').on('data', (text: string) => {
        stderr = (stderr + text).slice(-STDERR_KEPT_CHARS);
      });
      return started;
    },
    /** Resolves once the CLI and what it started are gone, so that the next query alone writes to the session. */
    async stop(): Promise<void> {
      if (child?.pid === undefined || child.exitCode !== null || child.signalCode !== null) return stopping;
      const running = child;
      // Never rejects: it runs while the turn's own error is on its way out.
      stopping ??= end(running, child.pid).catch(async (err: unknown) => {
        console.error(`[claude-provider] Ending the CLI with its commands failed, killing it alone: ${String(err)}`);
        running.kill('SIGKILL');
        await exitsWithin(KILL_REAP_MS);
      });
      return stopping;
    },
    /** What the CLI last wrote there. The SDK adds it to an exit error only for a process it started itself. */
    async stderr(): Promise<string> {
      await Promise.race([stderrClosed, new Promise((resolve) => setTimeout(resolve, STDERR_DRAIN_MS))]);
      return secrets
        .reduce((text, secret) => text.split(secret).join('[redacted]'), stderr)
        .replace(/\bbearer\s+\S+/gi, 'Bearer [redacted]')
        .slice(-STDERR_SHOWN_CHARS)
        .trim();
    },
  };
}
