import { setTimeout as delay } from 'node:timers/promises';
import { untilAborted } from './opencode2-lease.js';
import permissions from './opencode2-permissions.json' with { type: 'json' };
import type { ModelClient } from './opencode2-model.js';
import { ProviderRequestRejectedError } from './types.js';

type Model = { providerID: string; id: string; variant?: string };
type Rule = { action: string; resource: string; effect: 'allow' | 'ask' | 'deny' };
type Session = { id: string; location: { directory: string }; model?: Model; parentID?: string; permissions?: Rule[] };
type Options = { signal: AbortSignal; headers?: Record<string, string> };
type Owner = { sessionID: string };
type Form = Owner & {
  id: string;
  metadata?: { kind?: string };
  fields: { key: string; type: string; custom?: boolean }[];
};
type Request = Owner & { id: string; action: string; metadata?: { required?: boolean } };
type Message = {
  id: string;
  type: string;
  text?: string;
  outcome?: string;
  error?: { message?: string };
  content?: { type: string; text?: string }[];
};
type LocationList<T> = { location: { directory: string }; data: T[] };
export type StreamEvent = { type: string; data: unknown; location?: { directory: string } };
export type RuntimeClient = ModelClient & {
  session: {
    create(
      input: { title?: string; location: { directory: string }; model: Model; permissions: Rule[] },
      options: Options,
    ): Promise<Session>;
    get(input: Owner, options: Options): Promise<Session>;
    switchModel(input: Owner & { model: Model }, options: Options): Promise<void>;
    prompt(
      input: Owner & { id: string; text: string; files?: { uri: string; name?: string }[]; delivery: 'queue' },
      options: Options,
    ): Promise<Owner & { id: string }>;
    interrupt(input: Owner, options: Options): Promise<unknown>;
    active(options: Options): Promise<Record<string, unknown>>;
    inbox: { cancel(input: Owner & { inboxID: string }, options: Options): Promise<void> };
    message: { get(input: Owner & { messageID: string }, options: Options): Promise<Message> };
    form: {
      list(input: Owner, options: Options): Promise<Form[]>;
      reply(
        input: Owner & { formID: string; answer: Record<string, string | string[]> },
        options: Options,
      ): Promise<void>;
      cancel(input: Owner & { formID: string; message: string }, options: Options): Promise<void>;
    };
  };
  form: { list(input: { location: { directory: string } }, options: Options): Promise<LocationList<Form>> };
  permission: {
    request: { list(input: { location: { directory: string } }, options: Options): Promise<LocationList<Request>> };
    list(input: Owner, options: Options): Promise<Request[]>;
    reply(input: Owner & { requestID: string; decision: 'once' | 'reject' }, options: Options): Promise<void>;
  };
  message: {
    list(
      input: Owner & { limit: number; order?: 'desc'; cursor?: string; type?: 'assistant' },
      options: Options,
    ): Promise<{ data: Message[]; cursor: { next?: string | null } }>;
  };
  shell: { remove(input: { id: string; location: { directory: string } }, options: Options): Promise<void> };
  experimental: {
    migration: { v1: { status(options: Options): Promise<{ status: string }> } };
    session: { wait(input: Owner, options: Options): Promise<void> };
    job: {
      list(
        input: (Owner & { descendants: true; status: 'running' }) | { status: 'running' },
        options: Options,
      ): Promise<{ id: string; kind: string; childSessionID?: string; shellID?: string; time: { started: number } }[]>;
      cancel(input: { id: string }, options: Options): Promise<void>;
    };
  };
  event: { subscribe(options: Options & { onActivity: () => void }): AsyncIterable<StreamEvent> };
};

export class InvalidOpenCode2Session extends Error {}

export function rules(taskList: boolean): Rule[] {
  return [
    { action: 'external_directory', resource: '*', effect: 'allow' },
    { action: 'shell', resource: '*', effect: 'ask' },
    ...permissions.deny.map((action): Rule => ({ action, resource: '*', effect: 'deny' })),
    ...permissions.taskList.map((action): Rule => ({ action, resource: '*', effect: taskList ? 'deny' : 'allow' })),
  ];
}

export async function resumeSession(
  client: RuntimeClient,
  sessionID: string,
  cwd: string,
  taskList: boolean,
  options: Options,
) {
  if ((await client.experimental.migration.v1.status(options)).status !== 'completed')
    throw new ProviderRequestRejectedError('OpenCode session migration is not complete');
  let session: Session;
  try {
    session = await client.session.get({ sessionID }, options);
  } catch (error) {
    if ((error as { _tag?: string })?._tag === 'SessionNotFoundError')
      throw new InvalidOpenCode2Session('OpenCode session no longer exists', { cause: error });
    throw error;
  }
  if (session.id !== sessionID || session.location.directory !== cwd)
    throw new Error('OpenCode returned a different session or location');
  if (matches(session.permissions, rules(!taskList)))
    throw new InvalidOpenCode2Session('OpenCode task-list setting changed');
  if (!matches(session.permissions, rules(taskList)))
    throw new ProviderRequestRejectedError('OpenCode continuation permissions differ from the requested policy');
  const history = await client.message.list({ sessionID, order: 'desc', limit: 1, type: 'assistant' }, options);
  if (!history.data.length) throw new InvalidOpenCode2Session('OpenCode continuation has no assistant history');
  return session;
}

export function matches(actual: Rule[] | undefined, expected: Rule[]) {
  return (
    actual?.length === expected.length &&
    expected.every(
      ({ action, resource, effect }, i) =>
        actual[i].action === action && actual[i].resource === resource && actual[i].effect === effect,
    )
  );
}

export function interactions(
  client: RuntimeClient,
  sessionID: string,
  directory: string,
  taskList: boolean,
  signal: AbortSignal,
) {
  const seen = new Set<string>();
  const owners = new Set([sessionID]);
  async function owns(id: string, options: Options) {
    const path = new Set<string>();
    while (!owners.has(id)) {
      if (!id || path.has(id) || path.size >= 32) throw new Error('Invalid OpenCode session ancestry');
      path.add(id);
      const current = await client.session.get({ sessionID: id }, options);
      options.signal.throwIfAborted();
      if (current.id !== id || !current.parentID) return false;
      id = current.parentID;
    }
    for (const child of path) owners.add(child);
    return true;
  }
  async function permission(request: Request, options: Options) {
    const key = JSON.stringify(['permission', request.sessionID, request.id]);
    if (seen.has(key) || !(await owns(request.sessionID, options))) return;
    seen.add(key);
    const allow =
      !request.metadata?.required &&
      [...permissions.allow, ...(taskList ? [] : permissions.taskList)].includes(request.action);
    await client.permission.reply(
      { sessionID: request.sessionID, requestID: request.id, decision: allow ? 'once' : 'reject' },
      options,
    );
  }
  async function form(item: Form, location: string | undefined, options: Options) {
    const key = JSON.stringify(['form', item.sessionID, item.id]);
    if (seen.has(key)) return;
    if (item.sessionID === 'global') {
      if (location !== directory) return;
      options = { ...options, headers: { 'x-opencode-directory': encodeURIComponent(directory) } };
    } else if (!(await owns(item.sessionID, options))) return;
    seen.add(key);
    const target = { sessionID: item.sessionID, formID: item.id };
    const question = item.metadata?.kind === 'question';
    const message = 'Interactive input is unavailable. Decide autonomously or use ask_user_question to reach the user.';
    try {
      if (
        question &&
        item.fields.length &&
        item.fields.every((f) => f.custom === true && (f.type === 'string' || f.type === 'multiselect'))
      ) {
        const answer = Object.fromEntries(item.fields.map((f) => [f.key, f.type === 'string' ? message : [message]]));
        await client.session.form.reply({ ...target, answer }, options);
      } else {
        await client.session.form.cancel({ ...target, message }, options);
      }
    } catch (error) {
      if ((error as { _tag?: string })?._tag === 'FormAlreadySettledError') return;
      throw error;
    }
    if (!question) throw new ProviderRequestRejectedError('OpenCode requested unsupported interactive input');
  }
  async function bounded(fn: (options: Options) => Promise<void>) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
    await untilAborted(fn({ signal: deadline }), deadline);
  }
  // Includes the location's pending permissions: a background child can ask after its parent's turn has ended.
  function drain() {
    return bounded(async (options) => {
      const [asks, local, global, locationRequests] = await Promise.all([
        client.permission.list({ sessionID }, options),
        client.session.form.list({ sessionID }, options),
        client.form.list({ location: { directory } }, options),
        client.permission.request.list({ location: { directory } }, options),
      ]);
      options.signal.throwIfAborted();
      for (const request of asks) await permission(request, options);
      if (locationRequests.location.directory === directory) {
        for (const request of locationRequests.data) await permission(request, options);
      }
      for (const item of local) await form(item, undefined, options);
      for (const item of global.data) await form(item, global.location.directory, options);
    });
  }
  return {
    drain,
    async waitForIdle() {
      // A permission or form can open after the last SSE event. The session cannot go idle until we reply.
      const idle = client.experimental.session.wait({ sessionID }, { signal }).then(() => true);
      while (!(await Promise.race([idle, delay(200, false, { signal })]))) await drain();
    },
    async handle(event: StreamEvent) {
      if (event.type === 'permission.asked') await bounded((options) => permission(event.data as Request, options));
      if (event.type === 'form.created')
        await bounded((options) => form((event.data as { form: Form }).form, event.location?.directory, options));
    },
  };
}

type Outcome =
  | { state: 'absent' | 'interrupted' | 'unsettled' | 'ambiguous' | 'truncated' }
  | { state: 'answered'; text: string }
  | { state: 'superseded'; by: string };

async function outcome(client: RuntimeClient, sessionID: string, id: string, signal: AbortSignal): Promise<Outcome> {
  signal.throwIfAborted();
  const options = { signal };
  const rows: Message[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const result = await client.message.list(
      { sessionID, limit: 100, ...(cursor ? { cursor } : { order: 'desc' as const }) },
      options,
    );
    signal.throwIfAborted();
    for (const row of result.data) {
      if (row.id !== id) {
        rows.push(row);
        continue;
      }
      if (row.type !== 'user') return { state: 'ambiguous' };
      let answer: Message | undefined;
      let interrupted = false;
      for (const message of rows.reverse()) {
        if (message.type === 'synthetic') return { state: 'ambiguous' };
        if (message.type === 'user') return { state: 'superseded', by: message.id };
        if (interrupted) continue;
        if (message.type === 'assistant') answer = message;
        if (message.type !== 'idle') continue;
        if (message.outcome !== 'succeeded') {
          interrupted = true;
          continue;
        }
        const text = answer?.error
          ? undefined
          : answer?.content
              ?.filter((p) => p.type === 'text')
              .map((p) => p.text)
              .join('');
        return typeof text === 'string' ? { state: 'answered', text } : { state: 'ambiguous' };
      }
      return { state: interrupted ? 'interrupted' : 'unsettled' };
    }
    cursor = result.cursor.next ?? undefined;
    if (!cursor) return { state: 'absent' };
  }
  return { state: 'truncated' };
}

export async function recoverAnswer(client: RuntimeClient, sessionID: string, id: string, signal: AbortSignal) {
  const found = await untilAborted(outcome(client, sessionID, id, signal), signal);
  if (found.state !== 'answered')
    throw new ProviderRequestRejectedError(
      'OpenCode stream disconnected without a confirmed answer. The prompt was not resent.',
    );
  return { sessionID, id, text: found.text };
}

export async function earlierSubmission(
  client: RuntimeClient,
  sessionID: string,
  id: string,
  signal: AbortSignal,
): Promise<Outcome> {
  try {
    await client.session.message.get({ sessionID, messageID: id }, { signal });
  } catch (error) {
    signal.throwIfAborted();
    if ((error as { _tag?: string })?._tag === 'MessageNotFoundError') return { state: 'absent' };
    throw error;
  }
  const scan = async () => {
    const found = await outcome(client, sessionID, id, signal);
    if (found.state === 'truncated' || found.state === 'absent')
      throw new ProviderRequestRejectedError(
        'OpenCode holds this prompt beyond the history scanned for its outcome. The prompt was not resent.',
      );
    return found;
  };
  const found = await scan();
  if (found.state !== 'unsettled') return found;
  // A stopped server leaves the step closed but writes no outcome. Wait out any execution still running.
  await client.experimental.session.wait({ sessionID }, { signal });
  const settled = await scan();
  return settled.state === 'unsettled' ? { state: 'interrupted' } : settled;
}

export async function runningShells(client: RuntimeClient, sessionID: string, since: number) {
  const signal = AbortSignal.timeout(3000);
  const jobs = await untilAborted(
    client.experimental.job.list({ sessionID, descendants: true, status: 'running' }, { signal }),
    signal,
  );
  return jobs.flatMap((job) => (job.kind === 'shell' && job.shellID && job.time.started >= since ? [job.shellID] : []));
}

export async function cancelWork(
  client: RuntimeClient,
  directory: string,
  sessionID: string,
  id: string,
  delivered: boolean,
) {
  const options = { signal: AbortSignal.timeout(2000) };
  const jobs = async () => {
    const running = await client.experimental.job.list({ sessionID, descendants: true, status: 'running' }, options);
    await Promise.all(
      running.map((job) => {
        if (job.kind === 'shell' && job.shellID)
          return client.shell.remove({ id: job.shellID, location: { directory } }, options);
        if (job.kind === 'subagent' && job.childSessionID)
          return client.session.interrupt({ sessionID: job.childSessionID }, options);
        return client.experimental.job.cancel({ id: job.id }, options);
      }),
    );
  };
  const pending = await untilAborted(
    Promise.allSettled([
      jobs(),
      delivered ? Promise.resolve() : client.session.inbox.cancel({ sessionID, inboxID: id }, options),
      client.session.interrupt({ sessionID }, options),
    ]),
    options.signal,
  );
  for (const result of pending)
    if (result.status === 'rejected')
      console.warn('OpenCode cancellation incomplete before lease teardown', result.reason);
}
