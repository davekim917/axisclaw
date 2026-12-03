/**
 * Slack agent sessions (`agents.sessions.*`) for one Slack app. Slack titles a thread only when it is an agent session,
 * and only an app switched to `agent_view` may create one. No Slack API says whether an app was switched (legacy
 * `assistant_view` apps hold `assistant:write` too), so the operator opts a switched app in beside its token and the
 * scope only rules an app out.
 */
import { ErrorCode, type WebClient } from '@slack/web-api';

import { log } from '../log.js';
import { ChannelNameRefusedError, ChannelRateLimitedError } from './adapter.js';

/** Scope Slack adds when an app is declared an agent; an app without it can never hold a session. */
const SLACK_AGENT_SCOPE = 'assistant:write';

/** A session sent `processing` reverts to `active` after an hour; re-sending before then keeps the stop button. */
const PROCESSING_RESEND_MS = 45 * 60_000;
/** Threads that refused a session; bounded so a long-lived process cannot grow it forever. */
const MAX_REFUSED_THREADS = 1000;
const MAX_IDLE_RETRIES = 3;
/**
 * The longest a queued write may hold its thread's queue. Neither Web client here bounds a request, so one that never
 * settles would otherwise stall every later write for the thread; past this it counts as failed.
 */
let writeTimeoutMs = 15_000;

export function _setSlackSessionWriteTimeoutForTesting(ms: number): void {
  writeTimeoutMs = ms;
}

class WriteTimeoutError extends Error {
  constructor() {
    super(`Slack status write did not settle within ${writeTimeoutMs} ms`);
    this.name = 'WriteTimeoutError';
  }
}

function bounded<T>(write: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new WriteTimeoutError()), writeTimeoutMs);
    timer.unref?.();
    write.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * Refusals of the app or its token, never of one conversation. Slack's `agents.sessions.*` error lists describe
 * `feature_disabled` as the workspace lacking the feature and the auth codes as the token's; `not_authorized` (not a
 * channel member, or not this session's agent), `no_permission`, `access_denied` and `channel_not_found` can be about
 * a single conversation, so they refuse only that thread.
 */
const APP_LEVEL_ERRORS = new Set([
  'feature_disabled',
  'missing_scope',
  'not_allowed_token_type',
  'invalid_auth',
  'not_authed',
  'token_revoked',
  'token_expired',
  'account_inactive',
]);

/** Slack's own failures: they say nothing about the app or the thread. */
const TRANSIENT_ERRORS = new Set(['fatal_error', 'internal_error', 'service_unavailable', 'request_timeout']);

export type SlackSessionsClient = Pick<WebClient, 'agents'>;

/**
 * Slack checks a session title as a channel name (`invalid_name`) and documents no character list. Its usual form drops
 * only '#'; the strict form keeps letters, spaces and the punctuation Slack has accepted in a title.
 */
export function slackSessionTitle(title: string, strict: boolean): string {
  const kept = strict ? title.replace(/[^\p{L}\p{M} ,'_-]/gu, ' ') : title.replace(/#/g, '');
  return kept.replace(/\s+/g, ' ').trim();
}

interface SlackThread {
  channel: string;
  threadTs: string;
}

/**
 * One thread's working state. Every status write for the thread, the legacy typing call included (Slack's
 * compatibility bridge can turn it into `processing`), runs in order on `tail`, and each is dropped when it starts if
 * the thread has moved on since it was issued: a turn start bumps `gen`, so a clear issued for an earlier turn never
 * lands on the next, and a working write issued before idle never lands after it.
 */
interface ThreadState {
  thread: SlackThread;
  gen: number;
  /** One key per host session working here, so one going idle leaves the others' stop button. */
  workers: Set<string>;
  processingSentAt: number | null;
  legacyQueued: boolean;
  /** Queued or scheduled writes; the state is forgotten once it is idle and this reaches zero. */
  pending: number;
  tail: Promise<void>;
}

function slackThread(threadId: string | null): SlackThread | null {
  const [, channel, threadTs] = (threadId ?? '').split(':');
  return channel && threadTs ? { channel, threadTs } : null;
}

function slackErrorCode(err: unknown): string | undefined {
  const e = err as { code?: string; data?: { error?: string } };
  return e?.code === ErrorCode.PlatformError ? e.data?.error : undefined;
}

function rateLimit(err: unknown): ChannelRateLimitedError | null {
  const e = err as { code?: string; retryAfter?: number };
  return e?.code === ErrorCode.RateLimitedError ? new ChannelRateLimitedError((e.retryAfter ?? 1) * 1000) : null;
}

export interface SlackAgentSessions {
  readonly enabled: boolean;
  /**
   * `worker` is working in this thread: create its session if needed and show the stop button. `legacy` is the
   * platform's own typing call for this tick; it runs in the thread's order, or at once for a thread without a session.
   */
  working(threadId: string | null, worker?: string, legacy?: () => Promise<void>): Promise<void>;
  /** `worker` stopped working; once none is left the session goes `active`, with no loader. */
  idle(threadId: string | null, worker?: string): Promise<void>;
  /** Renames the thread's session, creating it for a thread that predates sessions; returns the stored title. */
  rename(threadId: string, title: string): Promise<string>;
  /** The host sessions working in this thread now: the ones its stop button stands for. */
  workingSessions(threadId: string | null): string[];
}

export function createSlackAgentSessions(opts: {
  client: SlackSessionsClient;
  channelType: string;
  /** The operator switched this app to `agent_view` and opted it in beside its token. */
  declared: boolean;
  /** The app's bot scopes as `auth.test` reported them; null when they could not be read. */
  scopes: string[] | null;
  /** Called once when Slack refuses this app sessions. */
  onDisabled(): void;
}): SlackAgentSessions {
  const { client, channelType } = opts;
  let enabled = opts.declared && opts.scopes?.includes(SLACK_AGENT_SCOPE) === true;
  if (opts.declared && !enabled) {
    log.warn('Slack agent sessions are opted in, but this app holds no assistant:write: it is not an agent', {
      channelType,
    });
  }
  const states = new Map<string, ThreadState>();
  const refused = new Set<string>();

  const disable = (code: string): void => {
    if (!enabled) return;
    enabled = false;
    log.info('Slack agent sessions are off for this app; threads keep their names', { channelType, code });
    opts.onDisabled();
  };

  /** An app-level refusal turns sessions off; a thread's own refusal leaves that thread alone this process. */
  const absorb = (err: unknown, threadId: string): void => {
    const code = slackErrorCode(err);
    if (code && APP_LEVEL_ERRORS.has(code)) return disable(code);
    if (code === undefined || TRANSIENT_ERRORS.has(code)) return;
    if (refused.size >= MAX_REFUSED_THREADS) refused.clear();
    refused.add(threadId);
    log.debug('Slack agent session call failed for a thread', { channelType, threadId, code, err });
  };

  const setStatus = (thread: SlackThread, status: 'processing' | 'active', title?: string) =>
    client.agents.sessions.setStatus({
      channel_id: thread.channel,
      thread_ts: thread.threadTs,
      status,
      ...(title ? { title } : {}),
    });

  const enqueue = (threadId: string, state: ThreadState, step: () => Promise<void>): Promise<void> => {
    state.pending += 1;
    state.tail = state.tail
      .then(step)
      .catch(() => {})
      .finally(() => {
        state.pending -= 1;
        if (state.pending === 0 && state.workers.size === 0 && states.get(threadId) === state) states.delete(threadId);
      });
    return state.tail;
  };

  const settle = async (threadId: string, state: ThreadState, gen: number, attempt: number): Promise<void> => {
    if (state.gen !== gen || state.workers.size > 0 || refused.has(threadId)) return;
    try {
      await bounded(setStatus(state.thread, 'active'));
    } catch (err) {
      const limited = rateLimit(err) ?? (err instanceof WriteTimeoutError ? new ChannelRateLimitedError(0) : null);
      if (!limited) return absorb(err, threadId);
      if (attempt >= MAX_IDLE_RETRIES) return;
      state.pending += 1;
      setTimeout(() => {
        state.pending -= 1;
        void enqueue(threadId, state, () => settle(threadId, state, gen, attempt + 1));
      }, limited.retryAfterMs).unref();
    }
  };

  return {
    get enabled() {
      return enabled;
    },

    async working(threadId, worker = '', legacy) {
      const thread = slackThread(threadId);
      if (!enabled || !thread || refused.has(threadId!)) {
        await legacy?.();
        return;
      }
      let state = states.get(threadId!);
      if (!state) {
        state = {
          thread,
          gen: 0,
          workers: new Set(),
          processingSentAt: null,
          legacyQueued: false,
          pending: 0,
          tail: Promise.resolve(),
        };
        states.set(threadId!, state);
      }
      const current = state;
      if (current.workers.size === 0) {
        current.gen += 1;
        current.processingSentAt = null;
      }
      current.workers.add(worker);
      const gen = current.gen;
      const stillWorking = () => enabled && current.gen === gen && current.workers.size > 0;
      const writes: Promise<void>[] = [];
      if (current.processingSentAt === null || Date.now() - current.processingSentAt >= PROCESSING_RESEND_MS) {
        current.processingSentAt = Date.now();
        writes.push(
          enqueue(threadId!, current, async () => {
            if (!stillWorking()) return;
            try {
              await bounded(setStatus(thread, 'processing'));
            } catch (err) {
              if (!rateLimit(err)) absorb(err, threadId!);
            }
          }),
        );
      }
      // One legacy call runs and at most one waits: a tick while one is queued adds nothing.
      if (legacy && !current.legacyQueued) {
        current.legacyQueued = true;
        writes.push(
          enqueue(threadId!, current, async () => {
            current.legacyQueued = false;
            if (stillWorking()) await bounded(legacy()).catch(() => {});
          }),
        );
      }
      await Promise.all(writes);
    },

    workingSessions(threadId) {
      return [...(states.get(threadId ?? '')?.workers ?? [])].filter((worker) => worker !== '');
    },

    async idle(threadId, worker = '') {
      const state = states.get(threadId ?? '');
      if (!state || !state.workers.delete(worker) || state.workers.size > 0) return;
      const gen = state.gen;
      await enqueue(threadId!, state, () => settle(threadId!, state, gen, 1));
    },

    async rename(threadId, title) {
      const thread = slackThread(threadId);
      if (!thread) throw new Error(`Not a Slack thread id: ${threadId}`);
      if (!enabled) throw new Error('Slack does not let this app name threads: it is not declared an agent.');
      try {
        const res = await client.agents.sessions.rename({
          channel_id: thread.channel,
          thread_ts: thread.threadTs,
          title,
        });
        return res.title ?? title;
      } catch (err) {
        const limited = rateLimit(err);
        if (limited) throw limited;
        const code = slackErrorCode(err);
        if (code === 'invalid_name')
          throw new ChannelNameRefusedError(`Slack refused the name: ${code}`, { cause: err });
        if (code !== 'session_not_found') {
          if (code && APP_LEVEL_ERRORS.has(code)) disable(code);
          throw new Error(`Slack refused the rename: ${code ?? String(err)}`, { cause: err });
        }
      }
      // A thread from before sessions: setStatus creates its session, and a title it is created with is the name.
      try {
        const res = await setStatus(thread, 'active', title);
        return res.title ?? title;
      } catch (err) {
        const limited = rateLimit(err);
        if (limited) throw limited;
        const code = slackErrorCode(err);
        if (code === 'invalid_name')
          throw new ChannelNameRefusedError(`Slack refused the name: ${code}`, { cause: err });
        if (code && APP_LEVEL_ERRORS.has(code)) disable(code);
        throw new Error(`Slack could not open a session to name this thread: ${code ?? String(err)}`, { cause: err });
      }
    },
  };
}
