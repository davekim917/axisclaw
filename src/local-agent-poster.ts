/**
 * Local agent sessions on a workgroup's read-only Slack channel. An event from a bound claim updates that session's
 * thread state; the poster shows it: one root per session, edited in place with a fixed status line, and thread posts
 * that are fixed milestone labels with links rebuilt from the workgroup's own repository pins. No text a session
 * wrote ever reaches Slack.
 */
import { randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';

import { LOCAL_AGENT_WORKER_RECORDS_DIR, TIMEZONE } from './config.js';
import { getLocalAgentChannelByWorkgroup, type LocalAgentChannel } from './db/local-agent-channels.js';
import {
  enqueueLocalAgentPost,
  getLocalAgentBinding,
  getLocalAgentThread,
  hasRecentLocalAgentPost,
  holdLocalAgentThread,
  markLocalAgentHoldAlerted,
  markLocalAgentPostSending,
  localAgentThreadsWithWork,
  sentLocalAgentPostsSince,
  setLocalAgentRootAttempt,
  settleInterruptedLocalAgentPosts,
  settleLocalAgentPost,
  unsettledLocalAgentPosts,
  updateLocalAgentThreadShown,
  upsertLocalAgentThread,
  type LocalAgentMode,
  type LocalAgentStatus,
  type LocalAgentThread,
} from './db/local-agent-sessions.js';
import { log } from './log.js';
import { notifyOwner } from './notify-owner.js';
import { readOriginPin, repositoryStateRoot } from './repository-workspaces.js';
import { NO_ANSWER, slackUserApiFor, type SlackResult, type SlackUserApi } from './slack-user-api.js';
import { formatLocalTime } from './timezone.js';

/** The only Slack methods the poster's host-wide token is used for. */
export const LOCAL_AGENT_SLACK_METHODS = [
  'auth.test',
  'conversations.info',
  'conversations.members',
  'chat.postMessage',
  'chat.update',
] as const;

type PosterApi = Pick<
  SlackUserApi,
  'authTest' | 'conversationInfo' | 'conversationMembers' | 'postMessage' | 'updateMessage'
>;

/** Exactly the five calls; the rest of the client never leaves this function. */
export async function localAgentPosterApi(onecliAgent: string): Promise<PosterApi> {
  const api = await slackUserApiFor(onecliAgent);
  return {
    authTest: () => api.authTest(),
    conversationInfo: (channel) => api.conversationInfo(channel),
    conversationMembers: (channel) => api.conversationMembers(channel),
    postMessage: (channel, text, threadTs) => api.postMessage(channel, text, threadTs),
    updateMessage: (channel, ts, text) => api.updateMessage(channel, ts, text),
  };
}

let posterApiFor: (onecliAgent: string) => Promise<PosterApi> = localAgentPosterApi;
export function _setLocalAgentPosterApiForTest(fn: ((onecliAgent: string) => Promise<PosterApi>) | null): void {
  posterApiFor = fn ?? localAgentPosterApi;
}

const LOCAL_AGENT_LIMITS = Object.freeze({
  /** A wait shorter than this (a permission prompt answered at once, a pause between turns) never shows. */
  waitingShownAfterMs: 2 * 60_000,
  /** A root is edited at most this often. */
  rootEditEveryMs: 60_000,
  /** Thread posts per channel per hour; past it a post is dropped and logged. */
  channelPostsPerHour: 30,
  /** The same text in the same thread inside this window is one post. */
  repeatWindowMs: 30 * 60_000,
});

const STATUS_LABEL: Record<LocalAgentStatus, string> = {
  working: 'working',
  idle: 'idle',
  waiting: 'waiting on its dev',
  done: 'done',
};

const MILESTONE_LABEL = { RESULT: 'Result', QUESTION: 'Question for its dev', BLOCKED: 'Blocked' } as const;
type MilestoneKind = keyof typeof MILESTONE_LABEL;

const CLAIM_ID_RE = /^[A-Za-z0-9-]{8,64}$/;
const SCOPE_RE = /^workgroup:([a-z][a-z0-9-]*)(?:\/[a-z0-9][a-z0-9.-]{0,63})?$/;
const WORKER_RE = /^[a-z0-9-]{1,40}$/;
const GITHUB_LINK_RE =
  /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/(pull|issues)\/(\d{1,9})(?:[/?#].*)?$/;
const MAX_LINKS = 10;
const EVENT_FIELDS = new Set(['claimId', 'scope', 'kind', 'status', 'milestoneKind', 'links', 'worker']);

export interface LocalAgentEvent {
  claimId: string;
  scope: string;
  kind: 'start' | 'status' | 'milestone' | 'done';
  status?: Exclude<LocalAgentStatus, 'done'>;
  milestoneKind?: MilestoneKind;
  links?: string[];
  worker?: string;
}

/** Strict: any field, kind or value outside the contract is refused, never ignored. */
export function parseLocalAgentEvent(raw: Record<string, unknown>): LocalAgentEvent {
  for (const field of Object.keys(raw)) {
    if (!EVENT_FIELDS.has(field)) throw new Error(`Unknown event field: ${field}.`);
  }
  const { claimId, scope, kind, status, milestoneKind, links, worker } = raw;
  if (typeof claimId !== 'string' || !CLAIM_ID_RE.test(claimId)) throw new Error('claimId is missing or invalid.');
  if (typeof scope !== 'string' || !SCOPE_RE.test(scope)) throw new Error('scope must be workgroup:<id>[/<project>].');
  if (kind !== 'start' && kind !== 'status' && kind !== 'milestone' && kind !== 'done') {
    throw new Error('kind must be start, status, milestone or done.');
  }
  if (kind === 'status' && status !== 'working' && status !== 'idle' && status !== 'waiting') {
    throw new Error('a status event needs status working, idle or waiting.');
  }
  if (kind !== 'status' && status !== undefined) throw new Error('only a status event carries a status.');
  if (kind === 'milestone' && !(typeof milestoneKind === 'string' && milestoneKind in MILESTONE_LABEL)) {
    throw new Error('a milestone needs milestoneKind RESULT, QUESTION or BLOCKED.');
  }
  if (kind !== 'milestone' && milestoneKind !== undefined) throw new Error('only a milestone carries a milestoneKind.');
  if (
    links !== undefined &&
    (!Array.isArray(links) || links.length > MAX_LINKS || links.some((l) => typeof l !== 'string'))
  ) {
    throw new Error(`links must be at most ${MAX_LINKS} strings.`);
  }
  if (worker !== undefined && (typeof worker !== 'string' || !WORKER_RE.test(worker))) {
    throw new Error('worker must be a-z, 0-9 and -, at most 40 characters.');
  }
  return {
    claimId,
    scope,
    kind,
    ...(status !== undefined ? { status: status as LocalAgentEvent['status'] } : {}),
    ...(milestoneKind !== undefined ? { milestoneKind: milestoneKind as MilestoneKind } : {}),
    ...(links !== undefined ? { links: links as string[] } : {}),
    ...(worker !== undefined ? { worker } : {}),
  };
}

/** Each candidate that names one of the workgroup's pinned GitHub repositories, rebuilt from the pin; others drop. */
function rebuildLinks(workgroupId: string, candidates: readonly string[]): string[] {
  const pins = new Map<string, string>();
  let repos: string[];
  try {
    repos = fs.readdirSync(path.join(repositoryStateRoot(), workgroupId));
    // eslint-disable-next-line no-catch-all/no-catch-all -- a workgroup with no repository state has no pins
  } catch {
    repos = [];
  }
  for (const repo of repos) {
    try {
      const pin = readOriginPin(workgroupId, repo);
      if (pin?.origin) pins.set(new URL(pin.origin).pathname.replace(/^\/+/, '').toLowerCase(), pin.origin);
      // eslint-disable-next-line no-catch-all/no-catch-all -- one unreadable pin must not drop the others
    } catch (err) {
      log.warn('local-agents: unreadable origin pin', {
        workgroupId,
        repo,
        err: err instanceof Error ? err.message : err,
      });
    }
  }
  const out: string[] = [];
  for (const candidate of candidates) {
    const m = GITHUB_LINK_RE.exec(candidate);
    if (!m) continue;
    const origin = pins.get(`${m[1]}/${m[2]}`.toLowerCase());
    if (!origin) continue;
    const link = `${origin}/${m[3]}/${m[4]}`;
    if (!out.includes(link)) out.push(link);
  }
  return out;
}

const WORKER_LABEL_RE = /^[a-z0-9-]{1,40}$/;

/** The worker's name as its Anderton's spawn record under this claim gives it; anything else is just "worker". */
function workerLabel(claimId: string, worker: string): string {
  let files: string[];
  try {
    files = fs.readdirSync(LOCAL_AGENT_WORKER_RECORDS_DIR).filter((f) => f.endsWith('.json'));
    // eslint-disable-next-line no-catch-all/no-catch-all -- no records directory names no worker
  } catch {
    return 'worker';
  }
  for (const f of files) {
    try {
      const record = JSON.parse(fs.readFileSync(path.join(LOCAL_AGENT_WORKER_RECORDS_DIR, f), 'utf8')) as {
        name?: unknown;
        spawnerClaimId?: unknown;
      };
      if (
        record.spawnerClaimId === claimId &&
        record.name === worker &&
        typeof record.name === 'string' &&
        WORKER_LABEL_RE.test(record.name)
      ) {
        return record.name;
      }
      // eslint-disable-next-line no-catch-all/no-catch-all -- an unreadable record names nobody
    } catch {
      continue;
    }
  }
  return 'worker';
}

export type LocalAgentEventOutcome =
  | { accepted: true; key: string; dryRun: boolean }
  | { accepted: false; reason: 'unbound' | 'scope-mismatch' | 'no-channel' };

const threadKey = (e: Pick<LocalAgentEvent, 'claimId' | 'worker'>) =>
  e.worker ? `${e.claimId}/${e.worker}` : e.claimId;

const modeOf = (channel: LocalAgentChannel): LocalAgentMode => (channel.live === 1 ? 'live' : 'dry');

export async function recordLocalAgentEvent(event: LocalAgentEvent, now = new Date()): Promise<LocalAgentEventOutcome> {
  const binding = await getLocalAgentBinding(event.claimId);
  if (!binding) return { accepted: false, reason: 'unbound' };
  if (binding.scope !== event.scope) return { accepted: false, reason: 'scope-mismatch' };
  const channel = await getLocalAgentChannelByWorkgroup(binding.workgroup_id);
  if (!channel) return { accepted: false, reason: 'no-channel' };
  const mode = modeOf(channel);

  const key = threadKey(event);
  const iso = now.toISOString();
  const existing = await getLocalAgentThread(key);
  // A session that comes back after its thread was closed gets a new root.
  const reopened = existing?.status === 'done' && event.kind !== 'done';
  const base: LocalAgentThread =
    existing && !reopened
      ? existing
      : {
          key,
          ref: existing?.ref ?? randomBytes(6).toString('hex'),
          claim_id: event.claimId,
          worker: event.worker ?? null,
          worker_label: event.worker ? workerLabel(event.claimId, event.worker) : null,
          workgroup_id: binding.workgroup_id,
          root_ts: null,
          status: 'working',
          status_since: iso,
          shown_status: null,
          shown_at: null,
          shown_mode: null,
          // A hold survives a reopen: only `thread reset` releases a root that may already be in the channel.
          root_attempt_at: existing?.root_attempt_at ?? null,
          root_held: existing?.root_held ?? 0,
          hold_alerted: existing?.hold_alerted ?? 0,
          links_seen: '[]',
          updated_at: iso,
        };
  const status: LocalAgentStatus =
    event.kind === 'done'
      ? 'done'
      : event.kind === 'status'
        ? event.status!
        : event.kind === 'start'
          ? 'working'
          : base.status;
  const thread: LocalAgentThread = {
    ...base,
    status,
    status_since: status === base.status && existing && !reopened ? base.status_since : iso,
    updated_at: iso,
  };

  // Only live posts use up a link: a link logged in dry-run is still new to the channel.
  const seen = new Set<string>(JSON.parse(thread.links_seen) as string[]);
  const rebuilt = rebuildLinks(binding.workgroup_id, event.links ?? []);
  const fresh = mode === 'live' ? rebuilt.filter((l) => !seen.has(l)) : rebuilt;
  if (mode === 'live') {
    for (const l of fresh) seen.add(l);
    thread.links_seen = JSON.stringify([...seen]);
  }
  await upsertLocalAgentThread(thread);

  const label =
    event.kind === 'milestone' ? MILESTONE_LABEL[event.milestoneKind!] : event.kind === 'done' ? 'Done' : null;
  const texts = label ? (fresh.length > 0 ? fresh.map((l) => `${label} · ${l}`) : [label]) : fresh;
  const since = new Date(now.getTime() - LOCAL_AGENT_LIMITS.repeatWindowMs).toISOString();
  for (const text of texts) {
    if (!(await hasRecentLocalAgentPost(key, text, mode, since))) await enqueueLocalAgentPost(key, text, mode, iso);
  }
  return { accepted: true, key, dryRun: mode === 'dry' };
}

function rootText(thread: LocalAgentThread, label: string): string {
  const who = thread.worker ? `${label} / ${thread.worker_label ?? 'worker'}` : label;
  return `Local session · ${who} · ${STATUS_LABEL[thread.status]} · since ${formatLocalTime(thread.status_since, TIMEZONE)}`;
}

/** The status the root should show now in this mode: a wait shows only once it has lasted; edits are rate-limited. */
function statusToShow(thread: LocalAgentThread, now: number, mode: LocalAgentMode): LocalAgentStatus | null {
  const shownHere = thread.shown_mode === mode;
  if (shownHere && thread.shown_status === thread.status) return null;
  if (thread.status === 'waiting' && now - Date.parse(thread.status_since) < LOCAL_AGENT_LIMITS.waitingShownAfterMs) {
    return null;
  }
  if (!shownHere) return thread.status;
  const editedRecently =
    thread.root_ts !== null &&
    thread.shown_at !== null &&
    thread.status !== 'done' &&
    now - Date.parse(thread.shown_at) < LOCAL_AGENT_LIMITS.rootEditEveryMs;
  return editedRecently ? null : thread.status;
}

/** Slack error codes an alert may name. Any other answer is shown as "unknown error", never verbatim. */
const KNOWN_SLACK_ERRORS = new Set([
  'account_inactive',
  'cant_update_message',
  'channel_not_found',
  'edit_window_closed',
  'ekm_access_denied',
  'invalid_auth',
  'is_archived',
  'message_not_found',
  'missing_scope',
  'msg_too_long',
  'no gateway identity',
  'no_permission',
  'not_authed',
  'not_in_channel',
  'restricted_action',
  'team_access_not_granted',
  'token_expired',
  'token_revoked',
  NO_ANSWER,
]);
const knownError = (error: string | undefined) =>
  error && (KNOWN_SLACK_ERRORS.has(error) || /^HTTP 4\d\d$/.test(error)) ? error : 'unknown error';

type StopReason =
  | 'not-private'
  | 'archived'
  | 'other-channel'
  | 'audience'
  | 'info-failed'
  | 'members-failed'
  | 'write-failed'
  | 'root-unknown';

const STOP_TEXT: Record<StopReason, string> = {
  'not-private': 'the channel is no longer private',
  archived: 'the channel is archived',
  'other-channel': 'Slack answered for another channel',
  audience: 'the channel has someone outside its audience',
  'info-failed': 'Slack would not say what the channel is',
  'members-failed': "Slack would not list the channel's members",
  'write-failed': 'Slack refused a post',
  'root-unknown': "a session's root post may or may not have landed",
};

interface Stop {
  reason: StopReason;
  error?: string;
}

/** A Slack answer that asks the poster to wait rather than report. */
const rateLimited = (r: SlackResult) => r.error === 'ratelimited';

type CheckOutcome = { stop: Stop } | { waitMs: number } | null;

/** Why the channel may not be written to right now, or null. Asked of Slack before every write, never cached. */
async function channelCheck(api: PosterApi, channel: LocalAgentChannel): Promise<CheckOutcome> {
  const channelId = channel.platform_id.replace(/^slack:/, '');
  const info = await api.conversationInfo(channelId);
  if (rateLimited(info)) return { waitMs: info.retryAfterMs ?? 30_000 };
  if (!info.ok || !info.conversation) return { stop: { reason: 'info-failed', error: info.error } };
  if (info.conversation.id !== channelId) return { stop: { reason: 'other-channel' } };
  if (!info.conversation.isPrivate) return { stop: { reason: 'not-private' } };
  if (info.conversation.isArchived) return { stop: { reason: 'archived' } };
  if (channel.audience) {
    const want = new Set(JSON.parse(channel.audience) as string[]);
    const members = await api.conversationMembers(channelId);
    if (rateLimited(members)) return { waitMs: members.retryAfterMs ?? 30_000 };
    if (!members.ok || !members.members) return { stop: { reason: 'members-failed', error: members.error } };
    const have = new Set(members.members);
    if (have.size !== want.size || [...have].some((m) => !want.has(m))) return { stop: { reason: 'audience' } };
  }
  return null;
}

/** Alerts delivered to the owner, by workgroup, reason and error; cleared once that workgroup posts again. */
const alerted = new Set<string>();
/** When each channel may be written to again, after Slack answered 429. */
const channelBackoff = new Map<string, number>();

/** True once the owner has this alert: delivered now, or earlier in this process. */
async function alertOwner(channel: LocalAgentChannel, stop: Stop, heldRef?: string): Promise<boolean> {
  const error = stop.error === undefined ? undefined : knownError(stop.error);
  log.warn('local-agents: not posting', { workgroupId: channel.workgroup_id, reason: stop.reason, error });
  const key = [channel.workgroup_id, stop.reason, error ?? '', heldRef ?? ''].join('\n');
  // A hold is deduplicated by its row's hold_alerted, which a reset clears; this cache is for channel-wide stops only.
  if (!heldRef && alerted.has(key)) return true;
  const detail = error ? `${STOP_TEXT[stop.reason]} (${error})` : STOP_TEXT[stop.reason];
  const body = heldRef
    ? `In ${channel.workgroup_id}'s local-agents channel, ${detail}, so nothing more posts for that session until \`ncl local-agents thread reset --thread ${heldRef}\`.`
    : `Nothing more is posted to ${channel.workgroup_id}'s local-agents channel: ${detail}. It resumes on its own once that is fixed.`;
  const result = await notifyOwner({ title: 'Local-agents posts stopped', body, dmOnly: true }).catch(
    (err: unknown) => ({ code: 2 as const, message: err instanceof Error ? err.message : String(err) }),
  );
  if (result.code === 0) {
    if (!heldRef) alerted.add(key);
    return true;
  }
  log.warn('local-agents: owner alert not delivered; it is tried again next pass', { message: result.message });
  return false;
}

/** Holds a thread whose root may be in the channel, and tells the owner; a pass retries until the owner is told. */
async function holdThread(channel: LocalAgentChannel, thread: LocalAgentThread): Promise<void> {
  if (!thread.root_held) await holdLocalAgentThread(thread.key);
  if (await alertOwner(channel, { reason: 'root-unknown' }, thread.ref)) await markLocalAgentHoldAlerted(thread.key);
}

function clearAlerts(workgroupId: string): void {
  for (const key of alerted) if (key.startsWith(`${workgroupId}\n`)) alerted.delete(key);
}

interface WriteContext {
  api: PosterApi;
  channel: LocalAgentChannel;
  thread: LocalAgentThread;
}

/** A marker set just before a write and taken back if the write is called off: one left behind means "may have landed". */
interface WriteMark {
  set: () => Promise<void>;
  undo: () => Promise<void>;
}

async function reservationHolds(ctx: WriteContext): Promise<boolean> {
  const [current, binding] = await Promise.all([
    getLocalAgentChannelByWorkgroup(ctx.channel.workgroup_id),
    getLocalAgentBinding(ctx.thread.claim_id),
  ]);
  const holds =
    !!current &&
    current.platform_id === ctx.channel.platform_id &&
    current.poster === ctx.channel.poster &&
    current.live === 1 &&
    (current.audience ?? null) === (ctx.channel.audience ?? null) &&
    !!binding &&
    binding.workgroup_id === ctx.channel.workgroup_id;
  if (!holds)
    log.info('local-agents: reservation or binding changed mid-pass; stopping this thread', { key: ctx.thread.key });
  return holds;
}

/**
 * Every write goes through here. Slack is asked whether the channel is the same private, unarchived one with its exact
 * audience; then the reservation and binding are read again, and the write is called with nothing awaited in between,
 * so it goes out on the reservation just read. Null when nothing was sent.
 */
async function guardedWrite(
  ctx: WriteContext,
  send: (channelId: string) => Promise<SlackResult>,
  mark?: WriteMark,
): Promise<SlackResult | null> {
  if (!(await reservationHolds(ctx))) return null;
  const check = await channelCheck(ctx.api, ctx.channel);
  if (check && 'waitMs' in check) {
    channelBackoff.set(ctx.channel.platform_id, clock().getTime() + check.waitMs);
    return null;
  }
  if (check) {
    await alertOwner(ctx.channel, check.stop);
    return null;
  }
  await mark?.set();
  if (!(await reservationHolds(ctx))) {
    await mark?.undo();
    return null;
  }
  const result = await send(ctx.channel.platform_id.replace(/^slack:/, ''));
  if (result.ok) clearAlerts(ctx.channel.workgroup_id);
  else if (rateLimited(result)) {
    channelBackoff.set(ctx.channel.platform_id, clock().getTime() + (result.retryAfterMs ?? 30_000));
  }
  return result;
}

async function showThread(thread: LocalAgentThread, now: Date): Promise<void> {
  const iso = now.toISOString();
  const binding = await getLocalAgentBinding(thread.claim_id);
  const channel = await getLocalAgentChannelByWorkgroup(thread.workgroup_id);
  // A write cut off after it was called (a crash, a restart) may have landed: never sent again.
  await settleInterruptedLocalAgentPosts(thread.key, iso);
  const posts = await unsettledLocalAgentPosts(thread.key);
  if (!binding || !channel || binding.workgroup_id !== thread.workgroup_id) {
    for (const p of posts) await settleLocalAgentPost(p.id, 'dropped-unbound', iso);
    return;
  }
  if (thread.root_held) {
    if (!thread.hold_alerted) await holdThread(channel, thread);
    return;
  }
  const mode = modeOf(channel);
  if (mode === 'dry') {
    const show = statusToShow(thread, now.getTime(), 'dry');
    if (show) {
      log.info('local-agents dry-run: root', {
        key: thread.key,
        text: rootText({ ...thread, status: show }, binding.label),
      });
      await updateLocalAgentThreadShown(thread.key, {
        root_ts: thread.root_ts,
        shown_status: show,
        shown_at: iso,
        shown_mode: 'dry',
      });
    }
    for (const p of posts) {
      if (p.mode === 'dry') log.info('local-agents dry-run: post', { key: thread.key, text: p.text });
      await settleLocalAgentPost(p.id, p.mode === 'dry' ? 'dry-run' : 'dropped-dry', iso);
    }
    return;
  }

  // A line queued while the channel was in dry-run is never posted live.
  for (const p of posts) if (p.mode === 'dry') await settleLocalAgentPost(p.id, 'dry-run', iso);
  const livePosts = posts.filter((p) => p.mode === 'live');
  if ((channelBackoff.get(channel.platform_id) ?? 0) > now.getTime()) return;
  const show = statusToShow(thread, now.getTime(), 'live');
  if (!show && livePosts.length === 0 && thread.root_ts) return;

  const ctx: WriteContext = { api: await posterApiFor(channel.poster), channel, thread };
  let rootTs = thread.root_ts;
  // A root write that started and never answered (a restart mid-call included) may already be in the channel.
  if (!rootTs && thread.root_attempt_at) {
    await holdThread(channel, thread);
    return;
  }
  if (show || !rootTs) {
    const text = rootText({ ...thread, status: show ?? thread.status }, binding.label);
    const existingRoot = rootTs;
    const result = await guardedWrite(
      ctx,
      (channelId) =>
        existingRoot ? ctx.api.updateMessage(channelId, existingRoot, text) : ctx.api.postMessage(channelId, text),
      existingRoot
        ? undefined
        : {
            set: () => setLocalAgentRootAttempt(thread.key, iso),
            undo: () => setLocalAgentRootAttempt(thread.key, null),
          },
    );
    if (!result) return;
    if (!result.ok || (!existingRoot && !result.ts)) {
      if (!existingRoot && (result.error === NO_ANSWER || result.ok)) {
        await holdThread(channel, thread);
        return;
      }
      if (!existingRoot) await setLocalAgentRootAttempt(thread.key, null);
      if (!rateLimited(result)) await alertOwner(channel, { reason: 'write-failed', error: result.error });
      return;
    }
    rootTs = existingRoot ?? result.ts!;
    await updateLocalAgentThreadShown(thread.key, {
      root_ts: rootTs,
      shown_status: show ?? thread.status,
      shown_at: iso,
      shown_mode: 'live',
    });
  }

  const hourAgo = new Date(now.getTime() - 3_600_000).toISOString();
  const threadTs = rootTs;
  for (const p of livePosts) {
    if ((await sentLocalAgentPostsSince(thread.workgroup_id, hourAgo)) >= LOCAL_AGENT_LIMITS.channelPostsPerHour) {
      log.warn('local-agents: channel post cap reached, post dropped', { key: thread.key, text: p.text });
      await settleLocalAgentPost(p.id, 'dropped-cap', iso);
      continue;
    }
    const result = await guardedWrite(ctx, (channelId) => ctx.api.postMessage(channelId, p.text, threadTs), {
      set: () => markLocalAgentPostSending(p.id, true),
      undo: () => markLocalAgentPostSending(p.id, false),
    });
    if (!result) return;
    if (result.ok) {
      await settleLocalAgentPost(p.id, 'sent', iso);
      continue;
    }
    // At most once: a post Slack may already have taken is never sent again.
    if (result.error === NO_ANSWER) {
      await settleLocalAgentPost(p.id, 'unknown', iso);
      continue;
    }
    await markLocalAgentPostSending(p.id, false);
    if (!rateLimited(result)) await alertOwner(channel, { reason: 'write-failed', error: result.error });
    return;
  }
}

let running: Promise<void> | null = null;
let again = false;
let clock: () => Date = () => new Date();

/** One pass over every thread with something to show. Single-flight: a call during a pass runs one more pass after. */
export async function runLocalAgentPoster(now: () => Date = () => new Date()): Promise<void> {
  clock = now;
  if (running) {
    again = true;
    return running;
  }
  running = (async () => {
    do {
      again = false;
      for (const thread of await localAgentThreadsWithWork()) {
        try {
          await showThread(thread, clock());
          // eslint-disable-next-line no-catch-all/no-catch-all -- one thread's failure must not hold the others
        } catch (err) {
          log.error('local-agents: posting a thread failed', { key: thread.key, err });
        }
      }
    } while (again);
  })().finally(() => {
    running = null;
  });
  return running;
}

/** Starts a pass without waiting for it: an event is recorded at once, and posting follows on the host. */
export function kickLocalAgentPoster(): void {
  void runLocalAgentPoster().catch((err) => log.error('local-agents: poster pass failed', { err }));
}

export function _resetLocalAgentPosterForTest(): void {
  alerted.clear();
  channelBackoff.clear();
}
