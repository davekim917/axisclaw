import { untilAborted, type openCode2Lease } from './opencode2-lease.js';

type Model = { providerID: string; id: string; variant?: string };
type Session = { id: string; location: { directory: string }; model?: Model };
type Options = { signal: AbortSignal };
type Event = { type: string; data: unknown; location?: { directory: string } };
type Client = {
  session: {
    create(
      input: { title?: string; location: { directory: string }; model: Model },
      options: Options,
    ): Promise<Session>;
    get(input: { sessionID: string }, options: Options): Promise<Session>;
    switchModel(input: { sessionID: string; model: Model }, options: Options): Promise<void>;
    prompt(
      input: { sessionID: string; id: string; text: string; delivery: 'queue' },
      options: Options,
    ): Promise<{ sessionID: string; id: string }>;
  };
  event: { subscribe(options: Options & { onActivity: () => void }): AsyncIterable<Event> };
};
type Lease = Awaited<ReturnType<typeof openCode2Lease>> & { client: Client };

type Turn = {
  sessionID?: string;
  title?: string;
  model: Model;
  text: string;
  signal?: AbortSignal;
  reservePrompt(sessionID: string, signal: AbortSignal): Promise<string>;
  onEvent?(event: Event, signal: AbortSignal): void | Promise<void>;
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
  const session =
    sessionID === undefined
      ? await client.session.create({ location: { directory: cwd }, model, title }, options)
      : await client.session.get({ sessionID }, options);
  options.signal.throwIfAborted();
  if (!session.id || session.location.directory !== cwd || (sessionID !== undefined && session.id !== sessionID))
    throw new Error('OpenCode returned a different session or location');
  if (sessionID !== undefined && !sameModel(session.model, model)) {
    await client.session.switchModel({ sessionID, model }, options);
    options.signal.throwIfAborted();
    const selected = await client.session.get({ sessionID }, options);
    if (selected.id !== sessionID || selected.location.directory !== cwd || !sameModel(selected.model, model))
      throw new Error('OpenCode model switch did not take effect');
  } else if (!sameModel(session.model, model)) throw new Error('OpenCode did not select the requested model');
  return session.id;
}

async function run(lease: Lease, turn: Turn, idleMs: number, admissionMs: number) {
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
  let awaitingCallback = false;
  function activity() {
    if (delivered && !awaitingCallback && !signal.aborted) arm(idleMs, 'OpenCode event timeout');
  }
  async function execute() {
    signal.throwIfAborted();
    // A fresh location can activate its initial plugin generation on the first session lookup.
    await plugins.verify(client, cwd, signal);
    signal.throwIfAborted();
    const sessionID = await selectSession(lease, turn, options);
    signal.throwIfAborted();
    const id = await turn.reservePrompt(sessionID, signal);
    signal.throwIfAborted();
    if (!id.startsWith('msg_') || id.length === 4) throw new Error('Missing OpenCode prompt identity');
    const stream = client.event.subscribe({ signal, onActivity: activity })[Symbol.asyncIterator]();
    const connected = await stream.next();
    signal.throwIfAborted();
    if (connected.done || connected.value.type !== 'server.connected')
      throw new Error('OpenCode event stream did not connect');
    await plugins.verify(client, cwd, signal);
    signal.throwIfAborted();
    unresolved = true;
    const admission = await client.session.prompt({ sessionID, id, text: turn.text, delivery: 'queue' }, options);
    signal.throwIfAborted();
    if (admission.sessionID !== sessionID || admission.id !== id)
      throw new Error('OpenCode admitted a different prompt');
    const parts = new Map<number, string>();
    for (;;) {
      const item = await stream.next();
      signal.throwIfAborted();
      if (item.done) throw new Error('OpenCode event stream disconnected during prompt');
      const event = item.value;
      if (event.type === 'config.updated' || event.type === 'plugin.updated') {
        if (event.location && event.location.directory !== cwd) continue;
        throw new Error(
          `OpenCode configuration changed during prompt (${event.type}, ${delivered ? 'delivered' : 'queued'})`,
        );
      }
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
      if (turn.onEvent) {
        awaitingCallback = true;
        arm(idleMs, 'OpenCode event callback timeout');
        await turn.onEvent(event, signal);
        signal.throwIfAborted();
        awaitingCallback = false;
      }
      activity();
      switch (event.type) {
        case 'session.step.started':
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
          return {
            sessionID,
            id,
            text: [...parts]
              .sort(([a], [b]) => a - b)
              .map(([, text]) => text)
              .join(''),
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
    if (unresolved) await lease.close();
    throw error;
  } finally {
    clearTimeout(timer!);
    stop.abort();
  }
}

export function openCode2Runtime(lease: Lease, { idleMs = 90000, admissionMs = 90000 } = {}) {
  const { submissions } = lease;
  return {
    submit(turn: Turn) {
      const { tail } = submissions;
      const ready = turn.signal ? untilAborted(tail, turn.signal) : tail;
      const result = ready.then(() => {
        turn.signal?.throwIfAborted();
        lease.signal.throwIfAborted();
        return run(lease, turn, idleMs, admissionMs);
      });
      // A cancelled waiter settles immediately but cannot release the next caller ahead of the running turn.
      submissions.tail = Promise.allSettled([tail, result]).then(() => undefined);
      return result;
    },
  };
}
