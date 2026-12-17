import { untilAborted, type openCode2Lease } from './opencode2-lease.js';

import {
  cancelWork,
  earlierSubmission,
  InvalidOpenCode2Session,
  interactions,
  matches,
  recoverAnswer,
  resumeSession,
  rules,
  type RuntimeClient,
  type StreamEvent,
} from './opencode2-session.js';
import { ProviderRequestRejectedError } from './types.js';

type Model = { providerID: string; id: string; variant?: string };
type Options = { signal: AbortSignal };
type Lease = Awaited<ReturnType<typeof openCode2Lease>> & { client: RuntimeClient };
const MAX_RESUBMISSIONS = 8;

type Turn = {
  sessionID?: string;
  title?: string;
  model: Model;
  text: string;
  files?: { uri: string; name?: string }[];
  taskList?: boolean;
  signal?: AbortSignal;
  reservePrompt(sessionID: string, signal: AbortSignal, attempt: number): Promise<string>;
  onSubmission?(submitted: boolean): void;
  onInterim?(text: string): void;
  onEvent?(event: StreamEvent, signal: AbortSignal): void | Promise<void>;
};

function sameModel(current: Model | undefined, next: Model) {
  return (
    current?.providerID === next.providerID &&
    current.id === next.id &&
    (current.variant ?? 'default') === (next.variant ?? 'default')
  );
}

async function selectSession({ client, cwd }: Lease, turn: Turn, options: Options) {
  const { sessionID, model, title } = turn;
  const permissions = rules(turn.taskList ?? false);
  const session =
    sessionID === undefined
      ? await client.session.create({ location: { directory: cwd }, model, title, permissions }, options)
      : await resumeSession(client, sessionID, cwd, turn.taskList ?? false, options);
  options.signal.throwIfAborted();
  if (!session.id || session.location.directory !== cwd || (sessionID !== undefined && session.id !== sessionID))
    throw new Error('OpenCode returned a different session or location');
  if (!matches(session.permissions, permissions)) throw new Error('OpenCode session permissions were not applied');
  if (sessionID !== undefined && !sameModel(session.model, model)) {
    await client.session.switchModel({ sessionID, model }, options);
    options.signal.throwIfAborted();
    const selected = await client.session.get({ sessionID }, options);
    if (
      selected.id !== sessionID ||
      selected.location.directory !== cwd ||
      !matches(selected.permissions, permissions) ||
      !sameModel(selected.model, model)
    )
      throw new Error('OpenCode model switch did not take effect');
  } else if (!sameModel(session.model, model)) throw new Error('OpenCode did not select the requested model');
  return session.id;
}

async function run(lease: Lease, turn: Turn, idleMs: number, admissionMs: number, discard: () => Promise<void>) {
  const { client, cwd, plugins } = lease;
  const stop = new AbortController();
  const signal = AbortSignal.any([lease.signal, stop.signal, ...(turn.signal ? [turn.signal] : [])]);
  const options = { signal };
  let timer: ReturnType<typeof setTimeout>;
  function arm(ms: number, reason: string) {
    clearTimeout(timer);
    timer = setTimeout(() => stop.abort(new Error(reason)), ms);
  }
  arm(admissionMs, 'OpenCode prompt admission timed out');
  let delivered = false;
  let unresolved = false;
  let owned: { sessionID: string; id: string } | undefined;
  let awaitingCallback = false;
  let reconciling = false;
  function activity() {
    if (delivered && !reconciling && !awaitingCallback && !signal.aborted) arm(idleMs, 'OpenCode event timeout');
  }
  async function execute() {
    signal.throwIfAborted();
    // A fresh location can activate its initial plugin generation on the first session lookup.
    await plugins.verify(client, cwd, signal);
    signal.throwIfAborted();
    const sessionID = await selectSession(lease, turn, options);
    signal.throwIfAborted();
    let id = await turn.reservePrompt(sessionID, signal, 0);
    signal.throwIfAborted();
    // OpenCode never admits a prompt ID it already holds, so a runner that stopped mid-turn cannot resend it.
    for (let attempt = 1; turn.sessionID !== undefined; attempt++) {
      const earlier = await earlierSubmission(client, sessionID, id, signal);
      signal.throwIfAborted();
      if (earlier.state === 'absent') break;
      if (earlier.state === 'answered') {
        turn.onSubmission?.(true);
        return { sessionID, id, text: earlier.text };
      }
      const unsettled = () =>
        new ProviderRequestRejectedError(
          'OpenCode already holds this prompt without a settled answer. The prompt was not resent.',
        );
      if ((earlier.state !== 'interrupted' && earlier.state !== 'superseded') || attempt > MAX_RESUBMISSIONS)
        throw unsettled();
      const next = await turn.reservePrompt(sessionID, signal, attempt);
      signal.throwIfAborted();
      if (earlier.state === 'superseded' && earlier.by !== next) throw unsettled();
      id = next;
    }
    if (!id.startsWith('msg_') || id.length === 4) throw new Error('Missing OpenCode prompt identity');
    const stream = client.event.subscribe({ signal, onActivity: activity })[Symbol.asyncIterator]();
    const connected = await stream.next();
    signal.throwIfAborted();
    if (connected.done || connected.value.type !== 'server.connected')
      throw new Error('OpenCode event stream did not connect');
    await plugins.verify(client, cwd, signal);
    signal.throwIfAborted();
    const requests = interactions(client, sessionID, cwd, turn.taskList ?? false, signal);
    const reconcile = async (error: unknown) => {
      signal.throwIfAborted();
      reconciling = true;
      arm(idleMs, 'OpenCode stream recovery timed out. The prompt was not resent.');
      try {
        await requests.waitForIdle();
        signal.throwIfAborted();
        const result = await recoverAnswer(client, sessionID, id, signal);
        await plugins.verify(client, cwd, signal);
        signal.throwIfAborted();
        unresolved = false;
        return result;
      } catch (cause) {
        signal.throwIfAborted();
        throw new ProviderRequestRejectedError(
          'OpenCode stream disconnected. The outcome could not be confirmed and the prompt was not resent.',
          { cause: new AggregateError([error, cause]) },
        );
      }
    };
    owned = { sessionID, id };
    unresolved = true;
    let admission;
    turn.onSubmission?.(true);
    try {
      admission = await client.session.prompt(
        { sessionID, id, text: turn.text, ...(turn.files?.length ? { files: turn.files } : {}), delivery: 'queue' },
        options,
      );
    } catch (error) {
      signal.throwIfAborted();
      const rejection = error as { _tag?: string; message?: string };
      if (rejection?._tag === 'SessionNotFoundError') {
        turn.onSubmission?.(false);
        unresolved = false;
        throw new InvalidOpenCode2Session('OpenCode session disappeared before submission', { cause: error });
      }
      if (
        rejection?._tag &&
        ['InvalidRequestError', 'ConflictError', 'SkillLoadError', 'UnauthorizedError', 'ForbiddenError'].includes(
          rejection._tag,
        )
      ) {
        unresolved = false;
        throw new ProviderRequestRejectedError(rejection.message || rejection._tag, { cause: error });
      }
      return reconcile(error);
    }
    signal.throwIfAborted();
    if (admission.sessionID !== sessionID || admission.id !== id)
      throw new Error('OpenCode admitted a different prompt');
    await requests.drain();
    const parts = new Map<number, string>();
    const text = () =>
      [...parts]
        .sort(([a], [b]) => a - b)
        .map(([, part]) => part)
        .join('');
    let toolStep = false;
    let sawAssistantWork = false;
    for (;;) {
      let item;
      try {
        item = await stream.next();
      } catch (error) {
        return reconcile(error);
      }
      signal.throwIfAborted();
      if (item.done) return reconcile(new Error('end of event stream'));
      const event = item.value;
      if (event.type === 'server.connected') return reconcile(new Error('OpenCode event stream reconnected'));
      if (event.type === 'config.updated' || event.type === 'plugin.updated') {
        if (event.location && event.location.directory !== cwd) continue;
        throw new Error(
          `OpenCode configuration changed during prompt (${event.type}, ${delivered ? 'delivered' : 'queued'})`,
        );
      }
      await requests.handle(event);
      signal.throwIfAborted();
      const data = event.data as Record<string, unknown> | undefined;
      if (data?.sessionID !== sessionID) continue;
      if (!delivered) {
        if (data.inboxID !== id) continue;
        if (event.type === 'session.inbox.cancelled') {
          unresolved = false;
          throw new Error('OpenCode cancelled queued prompt');
        }
        if (event.type !== 'session.inbox.delivered') continue;
        delivered = true;
      }
      if (
        event.type === 'session.execution.succeeded' ||
        event.type === 'session.execution.failed' ||
        event.type === 'session.execution.interrupted'
      )
        unresolved = false;
      if (/^session\.(step|text|tool|reasoning|compaction)\./.test(event.type)) sawAssistantWork = true;
      if (turn.onEvent) {
        awaitingCallback = true;
        arm(idleMs, 'OpenCode event callback timeout');
        await turn.onEvent(event, signal);
        signal.throwIfAborted();
        awaitingCallback = false;
      }
      activity();
      switch (event.type) {
        case 'session.tool.called':
          toolStep = true;
          break;
        case 'session.step.started':
          if (toolStep && parts.size) turn.onInterim?.(text());
          toolStep = false;
          parts.clear();
          break;
        case 'session.text.ended':
          if (typeof data.ordinal !== 'number' || typeof data.text !== 'string')
            throw new Error('Malformed OpenCode text part');
          parts.set(data.ordinal, data.text);
          break;
        case 'session.retry.scheduled':
          if (typeof data.attempt !== 'number' || data.attempt >= 3)
            throw new Error('OpenCode retry limit reached', { cause: data.error });
          break;
        case 'session.execution.succeeded':
          if (turn.sessionID && !sawAssistantWork) {
            const recent = await client.message.list({ sessionID, limit: 2, order: 'desc' }, options);
            if (
              recent.data[0]?.type === 'idle' &&
              recent.data[0].outcome === 'succeeded' &&
              recent.data[1]?.type === 'user' &&
              recent.data[1].id === id
            )
              throw new InvalidOpenCode2Session('Resumed OpenCode session produced no assistant work');
            return reconcile(new Error('Missing OpenCode assistant events'));
          }
          return {
            sessionID,
            id,
            text: text(),
          };
        case 'session.execution.failed': {
          const failure = data.error as { message?: string } | undefined;
          throw new Error(failure?.message || 'OpenCode execution failed', { cause: failure });
        }
        case 'session.execution.interrupted':
          throw new Error(`OpenCode execution interrupted: ${data.reason}`);
      }
    }
  }
  try {
    return await untilAborted(execute(), signal);
  } catch (error) {
    // After a transport failure, the server may still own a queued or executing prompt.
    stop.abort();
    if (unresolved && owned) {
      try {
        await cancelWork(client, cwd, owned.sessionID, owned.id, delivered);
      } catch (cleanupError) {
        console.warn(
          'OpenCode cancellation failed before lease teardown',
          cleanupError instanceof Error ? cleanupError.name : 'unknown',
        );
      }
      try {
        await discard();
      } catch (cause) {
        throw new ProviderRequestRejectedError('OpenCode cleanup incomplete after an unresolved turn', { cause });
      }
      if (!turn.signal?.aborted && !(error instanceof ProviderRequestRejectedError))
        throw new ProviderRequestRejectedError(
          error instanceof Error ? error.message : 'OpenCode prompt outcome unknown',
          { cause: error },
        );
    }
    throw error;
  } finally {
    clearTimeout(timer!);
    stop.abort();
  }
}

export const OPENCODE2_ADMISSION_MS = 90_000;

export function openCode2Runtime(
  lease: Lease,
  { idleMs = 90000, admissionMs = OPENCODE2_ADMISSION_MS, discard = lease.close } = {},
) {
  const { submissions } = lease;
  return {
    submit(turn: Turn) {
      const { tail } = submissions;
      const ready = turn.signal ? untilAborted(tail, turn.signal) : tail;
      const result = ready.then(() => {
        turn.signal?.throwIfAborted();
        lease.signal.throwIfAborted();
        return run(lease, turn, idleMs, admissionMs, discard);
      });
      // A cancelled waiter settles immediately but cannot release the next caller ahead of the running turn.
      submissions.tail = Promise.allSettled([tail, result]).then(() => undefined);
      return result;
    },
  };
}
