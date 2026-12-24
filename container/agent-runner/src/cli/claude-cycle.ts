/**
 * `claude -p` on the workgroup's accounts. The runner names the account for each attempt (providers/claude-accounts.ts);
 * the CLI reads one token, so this starts it on that account and asks for the next when the account refuses the call.
 *
 * Only a failure the API reported before any inference is retried: a run that did work is never replayed, because its
 * side effects have already happened, and its account is only reported. Output is held until the attempt settles, so a
 * retried attempt prints nothing.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import os from 'node:os';

import { envWithOnly, tokenFingerprint, type CredentialSlot } from '../providers/claude-credential-ring.js';
import { cliRecords, didNothing, headlessRefusal, resultRecord } from '../providers/claude-review-classification.js';
import type { NextAccountRequest } from './claude-account-client.js';

const ORIGINAL_CLAUDE_CLI = '/pnpm/claude-real';
const MAX_PROMPT_BYTES = 32 * 1024 * 1024;

const OUTPUT_FORMATS: readonly string[] = ['text', 'json', 'stream-json'];
/** The CLI's own wait on a stdin nothing writes to. */
const STDIN_WAIT_MS = 3000;
/** Far above anything a run prints before its first request fails; past this the run has clearly started working. */
const MAX_HELD_OUTPUT_BYTES = 1024 * 1024;

interface CycleIo {
  nextAccount: (request: NextAccountRequest, stop: AbortSignal) => Promise<CredentialSlot | null>;
  env?: NodeJS.ProcessEnv;
  executable?: string;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
}

export interface ClaudeCyclePlan {
  args: string[];
  /** How to print the result of a run done as stream-json, the only form that says until when an account is spent. */
  render?: (result: Record<string, unknown>) => string;
}

/** How to run this call, or null when it is not a headless one, or one whose output cannot be read. */
export function claudeCyclePlan(argv: readonly string[]): ClaudeCyclePlan | null {
  if (!argv.includes('-p') && !argv.includes('--print')) return null;
  // The SDK spawns the CLI over this stream protocol, and the provider already rotates that session.
  if (argv.includes('--input-format=stream-json')) return null;
  if (argv.some((arg, index) => arg === '--input-format' && argv[index + 1] === 'stream-json')) return null;
  let format = 'text';
  const otherArgs: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] === '--output-format') format = argv[++index] ?? '';
    else if (argv[index].startsWith('--output-format=')) format = argv[index].slice('--output-format='.length);
    else otherArgs.push(argv[index]);
  }
  if (!OUTPUT_FORMATS.includes(format)) return null;
  const verbose = otherArgs.includes('--verbose');
  if (format === 'stream-json' || (format === 'json' && verbose)) {
    return { args: ['--output-format', format, ...otherArgs] };
  }
  return {
    args: ['--output-format', 'stream-json', ...(verbose ? [] : ['--verbose']), ...otherArgs],
    render: format === 'json' ? (result) => `${JSON.stringify(result)}\n` : renderText,
  };
}

/** Text mode is what the CLI prints for the same record: the result, or its `errors`, and a newline. */
function renderText(result: Record<string, unknown>): string {
  const errors = Array.isArray(result.errors) ? result.errors.join('\n') : '';
  return `${typeof result.result === 'string' ? result.result : errors}\n`;
}

/** Stdin is replayed whole on a retry, so it is read before the first attempt. */
async function readReplayableStdin(stdin: NodeJS.ReadableStream): Promise<Buffer> {
  if ((stdin as { isTTY?: boolean }).isTTY) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let size = 0;
  const reader = stdin[Symbol.asyncIterator]();
  for (;;) {
    const read = reader.next();
    const next =
      chunks.length > 0
        ? await read
        : await Promise.race([
            read,
            new Promise<null>((resolve) => setTimeout(resolve, STDIN_WAIT_MS, null).unref?.()),
          ]);
    if (next === null || next.done) return Buffer.concat(chunks, size);
    const buffer = Buffer.from(next.value as Uint8Array);
    size += buffer.byteLength;
    if (size > MAX_PROMPT_BYTES) throw new Error(`stdin exceeds ${MAX_PROMPT_BYTES} bytes`);
    chunks.push(buffer);
  }
}

interface Attempt {
  exitCode: number;
  /** All of it, or the end of it once `passedOn`. */
  output: string;
  /** The output outgrew the hold and went straight to the caller: that attempt can no longer be retried. */
  passedOn: boolean;
}

const withoutToken = (text: string, slot: CredentialSlot | null) =>
  slot ? text.replaceAll(slot.value, '[redacted]') : text;

/** Passes the CLI's errors on line by line, so that no token crosses a boundary between two chunks. */
function relayErrors(from: NodeJS.ReadableStream, to: NodeJS.WritableStream, slot: CredentialSlot | null): void {
  let rest = '';
  from.setEncoding('utf8');
  from.on('data', (chunk: string) => {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop() ?? '';
    for (const line of lines) to.write(`${withoutToken(line, slot)}\n`);
  });
  from.on('end', () => rest && to.write(withoutToken(rest, slot)));
}

/** `overflow` is where output goes past the hold; without one, it is all held. */
async function runAttempt(
  executable: string,
  args: string[],
  slot: CredentialSlot | null,
  env: NodeJS.ProcessEnv,
  stdin: Buffer,
  overflow: NodeJS.WritableStream | undefined,
  stderr: NodeJS.WritableStream,
  onChild: (child: ChildProcess | undefined) => void,
): Promise<Attempt> {
  const child = spawn(executable, args, { env: envWithOnly(slot, env), stdio: 'pipe' });
  onChild(child);
  relayErrors(child.stderr, stderr, slot);
  const held: Buffer[] = [];
  let heldBytes = 0;
  let passedOn = false;
  child.stdout.on('data', (chunk: Buffer) => {
    held.push(chunk);
    heldBytes += chunk.byteLength;
    if (passedOn) overflow?.write(chunk);
    if (!overflow || heldBytes <= MAX_HELD_OUTPUT_BYTES) return;
    if (!passedOn) overflow.write(Buffer.concat(held, heldBytes));
    passedOn = true;
    while (heldBytes - held[0].byteLength > MAX_HELD_OUTPUT_BYTES) heldBytes -= held.shift()!.byteLength;
  });
  const exitCode = await new Promise<number>((resolve) => {
    child.once('error', () => resolve(127));
    child.once('close', (code, signal) =>
      resolve(code ?? 128 + (os.constants.signals[signal as keyof typeof os.constants.signals] ?? 1)),
    );
    child.stdin.on('error', () => undefined); // An early CLI exit may close stdin.
    child.stdin.end(stdin);
  });
  onChild(undefined);
  return { exitCode, output: Buffer.concat(held, heldBytes).toString('utf8'), passedOn };
}

export async function runClaudeCycle(plan: ClaudeCyclePlan, io: CycleIo): Promise<number> {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const stdin = await readReplayableStdin(io.stdin ?? process.stdin);

  let running: ChildProcess | undefined;
  const stopping = new AbortController();
  const stop = (signal: NodeJS.Signals) => () => {
    stopping.abort(signal);
    running?.kill(signal);
  };
  const onTerm = stop('SIGTERM');
  const onInt = stop('SIGINT');
  process.on('SIGTERM', onTerm);
  process.on('SIGINT', onInt);

  try {
    const tried: string[] = [];
    // No account at all leaves the CLI to its own login, or to its own refusal.
    for (let slot = await io.nextAccount({ tried }, stopping.signal); ; ) {
      stopping.signal.throwIfAborted();
      const { exitCode, output, passedOn } = await runAttempt(
        io.executable ?? ORIGINAL_CLAUDE_CLI,
        plan.args,
        slot,
        io.env ?? process.env,
        stdin,
        plan.render ? undefined : stdout,
        stderr,
        (child) => {
          running = child;
        },
      );
      const records = cliRecords(output);
      const result = resultRecord(records);
      const refusal = stopping.signal.aborted ? null : headlessRefusal(withoutToken(output, slot));
      if (slot && refusal) {
        const { name } = slot;
        tried.push(tokenFingerprint(slot));
        const answer = io.nextAccount({ tried, refusal }, stopping.signal);
        if (!passedOn && result && didNothing(result)) {
          const next = await answer;
          if (next) {
            stderr.write(`[claude] credential ${name} was refused before inference; retrying ${next.name}\n`);
            slot = next;
            continue;
          }
        } else {
          // What the run did stands, whether or not the runner hears about its account.
          await answer.catch((err: unknown) => {
            if (stopping.signal.aborted) throw err;
            stderr.write(`[claude] the runner did not hear that ${name} was refused\n`);
          });
        }
      }
      if (!passedOn) {
        if (plan.render && result) stdout.write(plan.render(result));
        // Records without a result are a run that was stopped: nothing the caller asked for.
        else if (!plan.render || records.length === 0) stdout.write(output);
      }
      // A caller that reads only the exit code must not take a failed run for an answer.
      return exitCode === 0 && result?.is_error === true ? 1 : exitCode;
    }
  } catch (err) {
    if (!stopping.signal.aborted) throw err;
    return 128 + os.constants.signals[stopping.signal.reason as NodeJS.Signals];
  } finally {
    process.off('SIGTERM', onTerm);
    process.off('SIGINT', onInt);
  }
}
