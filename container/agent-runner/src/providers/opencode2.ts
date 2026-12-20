import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { memoryContextForSessionStart } from '../memory/session-hook.js';
import { sqliteLockCode } from '../modules/mailbox/sqlite-lock.js';
import type { openCode2Reservations } from '../modules/mailbox/opencode2-reservations.js';
import { appendActiveRuntimeContext } from '../runtime-context.js';
import { taskListEnabled } from '../task-list.js';
import { OPENCODE_MODEL_SLUG_RE, resolveOpenCodeModelAlias } from './model-vocabulary.js';
import { routeHostsThroughGateway } from './opencode-subprocess-proxy.js';
import { openCode2HostLaunch } from './opencode2-host.js';
import { openCode2Effort, selectOpenCode2Model } from './opencode2-model.js';
import type { openCode2ChargeSource } from './opencode2-charge-source.js';
import { untilAborted } from './opencode2-lease.js';
import { OPENCODE2_ADMISSION_MS, openCode2Runtime } from './opencode2-runtime.js';
import { InvalidOpenCode2Session } from './opencode2-session.js';
import { openCode2Pool, type OpenLease } from './opencode2-pool.js';
import { registerProvider } from './provider-registry.js';
import { ProviderAdmissionDeferredError, ProviderRequestRejectedError } from './types.js';
import type { AgentProvider, ProviderEvent, ProviderOptions, PromptAttachment, PromptOrigin } from './types.js';

const SHUTDOWN_MS = 15_000;

// OpenCode 2's edit, write and patch tools return no language-server diagnostics, unlike the 1.x tools.
export const OPENCODE2_EDIT_CHECKS = [
  '## Checking your edits',
  "Your edit, write and patch tools do not report type or lint errors. After changing code, run the project's own typecheck and lint before you hand off or open a pull request, fix what they report, and rerun both until they pass.",
  'In your handoff, name each check you ran and its result. Say plainly when a check was unavailable or is still failing; never imply a check passed that you did not run.',
].join('\n');
type Charges = Pick<ReturnType<typeof openCode2ChargeSource>, 'enroll' | 'advance' | 'drainIdle'>;

export type OpenCode2Options = ProviderOptions & {
  openCode2?: {
    lease: OpenLease;
    lifetime: AbortSignal;
    reservePrompt: ReturnType<typeof openCode2Reservations>;
    charges(): Charges;
  };
};

function provider(options: OpenCode2Options): AgentProvider {
  const bindings = options.openCode2;
  if (typeof bindings?.lease !== 'function' || typeof bindings.reservePrompt !== 'function' || !bindings.lifetime)
    throw new Error('OpenCode 2 requires a managed lease and prompt reservation');
  if (typeof bindings.charges !== 'function') throw new Error('OpenCode 2 requires a charge source');
  const env = options.env ?? {};
  const launch = openCode2HostLaunch(env);
  const pool = openCode2Pool(launch, bindings.lease, bindings.lifetime);
  const serverEnv: NodeJS.ProcessEnv = { ...launch.env };
  routeHostsThroughGateway(serverEnv, launch.gatewayHosts);
  let charges: Charges | undefined;
  if (!bindings.lifetime.aborted) {
    const timer = setInterval(() => {
      if (pool.busy || bindings.lifetime.aborted) return;
      try {
        charges ??= bindings.charges();
        charges.drainIdle(pool.offline ? 'offline' : 'live');
      } catch (error) {
        console.error('OpenCode 2 idle usage recovery failed, will retry', error);
      }
    }, 2000);
    timer.unref();
    bindings.lifetime.addEventListener('abort', () => clearInterval(timer), { once: true });
  }
  let memory = false;
  // The Active Runtime each session was last told, by its server's instructions or an in-prompt update.
  const told = new Map<string, string>();
  return {
    supportsNativeSlashCommands: false,
    isSessionInvalid: (error) => error instanceof InvalidOpenCode2Session,
    registerMemorySessionHook() {
      memory = true;
    },
    query(input) {
      if (!memory) throw new Error('OpenCode 2 memory session hook was not registered');
      // Only the container's exit ends a server whose stop was never confirmed, so this ends the runner, not the turn.
      const refused = pool.refusal();
      if (refused) throw refused;
      const model = resolveOpenCodeModelAlias(input.model ?? env.NANOCLAW_OPENCODE2_MODEL ?? options.model, env);
      if (!model || !OPENCODE_MODEL_SLUG_RE.test(model)) throw new Error('Expected an explicit OpenCode 2 model');
      const requested = input.effort ?? env.NANOCLAW_OPENCODE2_EFFORT ?? options.effort;
      const { effort } = openCode2Effort(requested, model);
      const runtime = appendActiveRuntimeContext(undefined, { provider: 'opencode2', model, effort });
      const instructions = [
        appendActiveRuntimeContext(
          [input.systemContext?.instructions, OPENCODE2_EDIT_CHECKS].filter(Boolean).join('\n\n'),
          { provider: 'opencode2', model, effort },
        ),
        memoryContextForSessionStart('startup'),
      ]
        .filter(Boolean)
        .join('\n\n');
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, bindings.lifetime]);
      let sessionID = input.continuation;
      let ended = false;
      let since: number | undefined;
      let stopShells: (() => Promise<void>) | undefined;
      let cleanup: Promise<void> | undefined;
      const shutdown = new AbortController();
      function abort() {
        controller.abort();
        if (!stopShells || cleanup) return;
        // Start waiting here. The consumer can remain paused on a result past the deadline.
        const work = stopShells();
        void work.catch((error) => console.error('OpenCode background shell cleanup failed', error));
        cleanup = untilAborted(work, shutdown.signal);
        void cleanup.catch((error) => {
          if (shutdown.signal.aborted && error === shutdown.signal.reason)
            console.error('OpenCode background shell cleanup wait timed out', error);
        });
      }
      let wake: (() => void) | undefined;
      const submitted = new Set<string>();
      const queue: { id: string; ownerKey: string; text: string; attachments?: PromptAttachment[] }[] = [];
      function push(text: string, attachments?: PromptAttachment[], origin: PromptOrigin = {}) {
        const ids = origin.inboundMessageIds;
        signal.throwIfAborted();
        if (ended) throw new Error('OpenCode 2 query ended');
        // Formatting changes on replay, including the mid-turn reminder. Only the claimed rows identify the input.
        const id =
          'msg_' +
          (ids?.length
            ? createHash('sha256')
                .update(JSON.stringify([...ids].sort()))
                .digest('hex')
            : randomUUID());
        const ownerKey = origin.workContinuationId
          ? 'work:' + origin.workContinuationId
          : (origin.retryOfPromptId ?? id);
        queue.push({ id, text, attachments, ownerKey });
        wake?.();
        return id;
      }
      const initialPromptId = push(input.prompt, input.attachments, input);
      const events = async function* (): AsyncGenerator<ProviderEvent> {
        let failure: unknown;
        let timer: ReturnType<typeof setTimeout> | undefined;
        function timeout() {
          shutdown.abort(
            new ProviderRequestRejectedError('OpenCode iterator shutdown timed out. Cleanup may still be pending.', {
              cause: failure,
            }),
          );
        }
        signal.addEventListener(
          'abort',
          () => {
            timer = setTimeout(timeout, SHUTDOWN_MS);
          },
          { once: true },
        );
        try {
          while (!signal.aborted) {
            const next = queue.shift();
            if (!next) {
              if (ended) return;
              await new Promise<void>((resolve) => {
                wake = resolve;
                signal.addEventListener('abort', wake, { once: true });
              });
              if (wake) signal.removeEventListener('abort', wake);
              wake = undefined;
              continue;
            }
            const { buildAttachmentFileParts } = await import('./opencode.js');
            const files = buildAttachmentFileParts(next.attachments, {
              effectiveModel: model,
              env: {
                NANOCLAW_OPENCODE_MODEL_ALIASES: env.NANOCLAW_OPENCODE_MODEL_ALIASES,
                OPENCODE_MODEL: env.NANOCLAW_OPENCODE2_DECLARED_MODEL,
                OPENCODE_MODEL_INPUT_MODALITIES: env.NANOCLAW_OPENCODE2_MODEL_INPUT_MODALITIES,
              },
              exists: (file) => {
                try {
                  if (!fs.statSync(file).isFile()) return false;
                  fs.accessSync(file, fs.constants.R_OK);
                  return true;
                } catch (error) {
                  if (['ENOENT', 'EACCES', 'ENOTDIR', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? ''))
                    return false;
                  throw error;
                }
              },
            }).map((file) => ({ uri: file.url, name: file.filename }));
            let turnId: string | undefined;
            let sent: string | null = null;
            let steps = 0;
            const pending: ProviderEvent[] = [];
            let notify = Promise.withResolvers<void>();
            const emit = (event: ProviderEvent) => {
              if (event.type !== 'activity' || pending.at(-1)?.type !== 'activity') pending.push(event);
              notify.resolve();
            };
            let finished = false;
            const execute = pool.run(input.cwd, instructions, signal, async (lease, discard, stale) => {
              const fresh = sessionID === undefined;
              let observedID: string | undefined;
              const listing = AbortSignal.any([signal, lease.signal, AbortSignal.timeout(OPENCODE2_ADMISSION_MS)]);
              const selected = await selectOpenCode2Model(lease.client, input.cwd, model, requested, serverEnv, listing);
              sent = selected.effort;
              const submission = openCode2Runtime(lease, { discard }).submit({
                model: selected.model,
                // A new session believes its server's instructions; a resumed one, what it was last told, unknown after a restart.
                text: (sessionID === undefined ? stale : told.get(sessionID) !== runtime)
                  ? `<system>Active Runtime update, replacing the Active Runtime block of your instructions:\n${runtime}</system>\n\n${next.text}`
                  : next.text,
                files,
                sessionID,
                signal,
                taskList: taskListEnabled(),
                async reservePrompt(sessionID, signal, attempt) {
                  // A later retry of the same batch must find this resubmission, so its ID is derived, not random.
                  const promptId = attempt
                    ? 'msg_' + createHash('sha256').update(JSON.stringify([next.id, attempt])).digest('hex')
                    : next.id;
                  try {
                    charges ??= bindings.charges();
                    if (attempt === 0) {
                      if (fresh) charges.enroll(sessionID);
                      else charges.advance(sessionID);
                    }
                    observedID = sessionID;
                    const reserved = bindings.reservePrompt(sessionID, signal, promptId, next.ownerKey, sent ?? undefined, requested ?? undefined);
                    if (reserved.promptId !== promptId || !reserved.turnId || (attempt && reserved.turnId !== turnId))
                      throw new ProviderRequestRejectedError('OpenCode 2 prompt reservation mismatch');
                    turnId = reserved.turnId;
                  } catch (cause) {
                    signal.throwIfAborted();
                    if (cause instanceof ProviderRequestRejectedError) throw cause;
                    const stage = observedID ? 'turn reservation' : 'usage checkpoint';
                    const code = sqliteLockCode(cause);
                    if (next.id === initialPromptId && code)
                      throw new ProviderAdmissionDeferredError(`OpenCode 2 ${stage} busy (${code})`, { cause });
                    throw new ProviderRequestRejectedError(`OpenCode 2 could not persist the ${stage} before submission`, {
                      cause,
                    });
                  }
                  signal.throwIfAborted();
                  if (!attempt) emit({ type: 'init', continuation: sessionID });
                  return promptId;
                },
                onSubmission: (sent) => {
                  if (!sent) {
                    submitted.delete(next.id);
                    return;
                  }
                  since ??= Date.now();
                  submitted.add(next.id);
                },
                onInterim: (text) => emit({ type: 'interim_text', text }),
                onEvent(event) {
                  if (event.type === 'session.step.started') steps++;
                  if (event.type === 'session.compaction.ended')
                    emit({ type: 'compacted', text: String((event.data as { text?: string }).text ?? '') });
                  else emit({ type: 'activity' });
                },
              });
              const result = await submission.finally(() => {
                if (!observedID || !charges || !submitted.has(next.id)) return;
                try {
                  charges.advance(observedID);
                } catch (error) {
                  // Replaying a submitted prompt to retry accounting can repeat tool effects.
                  console.error('OpenCode 2 usage recovery pending before next submission', observedID, error);
                }
              });
              stopShells = () => pool.stopShells(lease, result.sessionID, since!);
              // Cleanup queues behind this turn. Only the iterator can await it after the pool releases the turn.
              if (signal.aborted) abort();
              return result;
            });
            const finish = () => {
              finished = true;
              notify.resolve();
            };
            execute.then(finish, finish);
            while (!finished || pending.length) {
              while (pending.length) yield pending.shift()!;
              if (!finished) {
                await untilAborted(notify.promise, shutdown.signal);
                notify = Promise.withResolvers<void>();
              }
            }
            const result = await execute.catch((error) => {
              if (next.id !== initialPromptId && error instanceof InvalidOpenCode2Session)
                throw new ProviderRequestRejectedError(
                  'OpenCode continuation lost during a follow-up. The batch was not resent.',
                  { cause: error },
                );
              throw error;
            });
            if (signal.aborted) return;
            sessionID = result.sessionID;
            told.set(result.sessionID, runtime);
            if (!result.text.trim()) throw new ProviderRequestRejectedError('OpenCode returned an empty response.');
            yield {
              type: 'result',
              text: result.text,
              answeredPrompts: [next.id],
              turnId,
              usage: { model, effort: sent, effortRequested: requested ?? null },
              steps: steps || null,
            };
            submitted.delete(next.id);
          }
        } catch (error) {
          if (!signal.aborted || error !== signal.reason) {
            failure = error;
            throw error;
          }
        } finally {
          ended = true;
          controller.abort();
          try {
            await cleanup;
          } finally {
            clearTimeout(timer);
          }
        }
      };
      return {
        resolvedModel: model,
        resolvedEffort: effort,
        initialPromptId,
        wasSubmitted: (id) => submitted.has(id),
        events: events(),
        push,
        hasQueuedWork: () => queue.length > 0,
        abort,
        end() {
          ended = true;
          wake?.();
        },
        requiresRestartForRuntimeContext: true,
      };
    },
  };
}

registerProvider('opencode2', provider);
