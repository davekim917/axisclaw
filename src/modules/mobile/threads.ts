import { createHash } from 'crypto';

import { archiveTenantKey } from '../../archive-search-index.js';
import { neutralizeMentions } from '../../channels/neutralize-mentions.js';
import { getKnownSlackBots } from '../../channels/slack-mentions.js';
import { withCentralSync } from '../../db/central-lease.js';
import { getAgentGroup } from '../../db/agent-groups.js';
import { getDb } from '../../db/connection.js';
import { getMessagingGroup, getMessagingGroupAgentByPair } from '../../db/messaging-groups.js';
import { findSessionForAgent, getSession, isTaskThread, markSessionEngaged } from '../../db/sessions.js';
import { insertAutoThreadTitle } from '../../db/thread-titles.js';
import { isDiscordChannelType } from '../../discord-bot.js';
import { shownThreadTitle } from '../../generated-title.js';
import { log } from '../../log.js';
import {
  ARCHIVE_PATH,
  archiveSearchAvailable,
  archiveTextMatch,
  rowsInTenant,
  threadMessageById,
} from '../../message-archive.js';
import {
  openedThreadSession as threadSession,
  openThreadFor,
  repliesReachThread,
  type OpenThreadError,
  type ThreadPolicyFacts,
} from '../../open-thread.js';
import { withExistingMailboxSession } from '../../session-manager.js';
import { isHumanChatSdkContent } from '../../task-list-host.js';
import { parseUtcTimestampMs } from '../../thread-context.js';
import type { MessagingGroup, Session } from '../../types.js';
import { getUser } from '../permissions/db/users.js';
import { ownerOnlyAdmission } from '../permissions/owner-only.js';
import {
  type CallPlace,
  discordThreadKind,
  type DiscordReads,
  placeOf,
  platformOf,
  rawUserId,
  userPlatform,
  whoCanSee,
} from '../voice-call/group/place.js';
import { groupCallsConfigured } from '../voice-call/group/livekit.js';
import {
  groupCallPeople,
  occupiedCallSessions,
  refuseIfCallCannotOpen,
  startOrJoinGroupCallAs,
} from '../voice-call/group/service.js';
import { CALL_NOTICE_MARK } from '../voice-call/prompts.js';
import { mayCall, spokenName, voiceCallsEnabledFor, VoiceCallRefused } from '../voice-call/service.js';
import { type ChannelNamer, channelNamer } from './channel-names.js';
import { identitiesOf, inOwnWorkspace, linkedAccountsOf } from './identity.js';
import {
  anchorsTable,
  anchorThreadId,
  SEARCH_WINDOW_MS,
  type TaskAnchor,
  taskAnchorsIn,
  taskAnchorsOf,
} from './task-anchors.js';
import { findInMessages, NO_TEXT_MATCHES, type TextMatches } from './text-search.js';
import type { ThreadHit } from './text-walk.js';

const DAY_MS = 24 * 60 * 60_000;
const BROWSE = { windowMs: 7 * DAY_MS, limit: 100 };
const SEARCH = { windowMs: SEARCH_WINDOW_MS, limit: 30 };
const PLACES_LIMIT = 50;
const QUERY_MAX_CHARS = 100;
const LIKE_SPECIAL_RE = /[\\%_]/g;
const THREAD_KEY_CHARS = 22;
/** How long a passed check lists its thread, so someone removed from a channel drops off within this. */
const VISIBILITY_TTL_MS = 10 * 60_000;
/** Longer than a check, because it keeps only a name this person has already been shown, and no thread comes with it. */
const SEEN_CHANNEL_TTL_MS = DAY_MS;
/** Which platforms offer the channel filter. The app shows it whenever a workgroup has more than one channel listed. */
const CHANNEL_FILTER_PLATFORMS: ReadonlySet<CallPlace['platform']> = new Set(['slack', 'discord']);
/** Short, so a platform outage hides a thread only briefly, and non-zero, so it is not paged on every poll. */
const FAILED_CHECK_TTL_MS = 60_000;
const VISIBILITY_BATCH = 8;
/** Every Discord thread is its own place, so a cold list stops here and later polls fill in the older rows. */
const NEW_CHECKS_PER_LIST = 40;
/** Checks keep starting this long into a list, past its answer, so later polls find them done. */
const VISIBILITY_BUDGET_MS = 8_000;
/** The list answers by now with the rows whose checks have passed; the rest of the checks keep running. */
const LIST_WAIT_MS = 1_000;
/** A passed check is asked again this long before it runs out, so a listed row stays listed while the app polls. */
const RENEW_WITHIN_MS = 2 * 60_000;
const SLOW_LIST_MS = 5_000;
/** Text matches are checked after title matches, so this leaves room for threads a person turns out not to see. */
const TEXT_MATCHED_THREADS = SEARCH.limit * 4;
const TITLE_MAX_CHARS = 120;
const TITLE_SCAN_ROWS = 50;
/** A third of recent sessions are bots only, and each read opens a session DB on the host's event loop. */
const NO_WORDS_TTL_MS = 5 * 60_000;
const MENTION_RE = /<[@#!][^>]*>|(?<![\w.])@[\w.-]+/g;
/** A first wake replays the thread into one message, which opens with this header: the history, not a question. */
const THREAD_CONTEXT_PREFIX = '[Thread context]';

interface Thread {
  threadKey: string;
  workgroupId: string;
  workgroupName: string;
  platform: 'slack' | 'discord';
  channelKey: string;
  channelName: string | null;
  title: string;
  lastActiveAt: string;
  /** Empty in the person's own DM, which takes no group call. */
  agents: ThreadAgent[];
  /** Set only on the person's own DM, to the name of the agent it is with. */
  dmWith?: string;
  /** Set only on the person's own DM: its agents they may call there, in a room only they may join. */
  dmCalls?: ThreadAgent[];
  call: { sessionId: string; agentName: string; avatarUrl: string | null; people: string[] } | null;
}

interface ThreadAgent {
  sessionId: string;
  agentGroupId: string;
  name: string;
  avatarUrl: string | null;
}

interface Channel {
  id: string;
  workgroupId: string;
  platform: CallPlace['platform'];
  name: string | null;
}

interface ThreadList {
  threads: Thread[];
  workgroups: { id: string; name: string }[];
  channels: Channel[];
  /** Only ever `true`: message text was not searched to the end, so a match may be missing. */
  textCutShort?: true;
  /** Only when non-zero: threads whose checks have yet to answer, any of which a later poll may list. */
  pending?: number;
}

interface ThreadFilters {
  workgroup: string | null;
  channel: string | null;
  q: string | null;
}

interface Place {
  /** Opaque, and shared by sibling bots, which each hold their own messaging group for one channel. */
  channelKey: string;
  agentGroupId: string;
  agentName: string;
  avatarUrl: string | null;
  messagingGroupId: string;
  platform: CallPlace['platform'];
  channelName: string | null;
  workgroupName: string;
  lastActiveAt: string | null;
}

type SessionFacts = Pick<Session, 'status' | 'archived_at' | 'thread_id'>;
type ChannelFacts = Pick<MessagingGroup, 'channel_type' | 'platform_id'>;

interface AgentInChannel {
  agent_group_id: string;
  messaging_group_id: string;
}

interface Wiring extends AgentInChannel, ChannelFacts, ThreadPolicyFacts {
  channel_name: string | null;
  workgroup_id: string;
  workgroup_name: string | null;
  /** The agent group's own workgroup column, which names its archive tenant (`archiveTenantKey`). */
  tenant_workgroup_id: string | null;
}

interface ThreadRow extends AgentInChannel, SessionFacts, ChannelFacts {
  id: string;
  is_group: number;
  last_active: string | null;
  container_status: string | null;
  last_outbound_at: string | null;
  title: string | null;
  title_generated_at: string | null;
  channel_name: string | null;
  workgroup_id: string;
  workgroup_name: string | null;
  thread_ref: string;
  thread_title: string | null;
  thread_active: string;
  /** On a task session's row, the post its thread grew from, which places the row in that thread of the channel. */
  anchor: string | null;
  starter_id: string | null;
}

export interface DeskPendingApproval {
  approval_id: string;
  session_id: string | null;
  agent_group_id: string | null;
  channel_type: string | null;
  platform_id: string | null;
  thread_id: string | null;
  approver_user_id: string | null;
  action: string;
  title: string;
  created_at: string;
}

export interface DeskPoolAgent {
  sessionId: string;
  rawSessionId: string;
  agentGroupId: string;
  channelType: string;
  name: string;
  avatarUrl: string | null;
  containerStatus: string | null;
  lastActive: string | null;
  lastOutboundAt: string | null;
}

export interface DeskPoolThread {
  threadKey: string;
  workgroupId: string;
  workgroupName: string;
  platform: CallPlace['platform'];
  platformId: string;
  threadId: string | null;
  threadRef: string;
  channelKey: string;
  channelName: string | null;
  title: string;
  lastActiveAt: string;
  dmWith: string | null;
  isTask: boolean;
  starterId: string | null;
  ownAccount: boolean;
  agents: DeskPoolAgent[];
}

export interface DeskPoolResult {
  threads: DeskPoolThread[];
  workgroups: ThreadList['workgroups'];
  channels: Channel[];
  textCutShort?: true;
}

/** Who is in a one-to-one DM never changes, so the person's own DM takes no platform check. */
interface OwnDm {
  platform: CallPlace['platform'];
  dm: true;
  /** The person's own id in it, from `user_dms`. */
  userId: string;
}

type ListedPlace = CallPlace | OwnDm;

type OwnDms = ReadonlyMap<string, OwnDm>;

const NO_DMS: OwnDms = new Map();

interface Checkable<R extends ChannelFacts> {
  row: R;
  place: ListedPlace;
  viewerUserId: string;
}

type ListableSession = Checkable<ThreadRow>;

interface PooledThread {
  rows: ThreadRow[];
  sessions: ListableSession[];
}

/**
 * The workgroup the list files an agent group's threads under; an agent group in none is one of its own, named by its
 * folder. A workgroup id starts with a lowercase letter (the `workgroups` CHECK), so this id, which starts with `_`,
 * never names one, as a folder could.
 */
const SCOPE_ID_SQL = `COALESCE(ag.workgroup_id, '_agent-group:' || ag.id)`;
const SCOPE_NAME_SQL = `CASE WHEN ag.workgroup_id IS NULL THEN ag.folder END`;

const WIRINGS_SQL = `
  SELECT mga.agent_group_id, mga.messaging_group_id, mga.threads, mga.session_mode, mg.channel_type, mg.platform_id,
         mg.name AS channel_name, mg.instance, mg.is_group,
         ${SCOPE_ID_SQL} AS workgroup_id, COALESCE(w.display_name, ${SCOPE_NAME_SQL}) AS workgroup_name,
         ag.workgroup_id AS tenant_workgroup_id
    FROM messaging_group_agents mga
    JOIN messaging_groups mg ON mg.id = mga.messaging_group_id
    JOIN agent_groups ag ON ag.id = mga.agent_group_id
    LEFT JOIN workgroups w ON w.id = ag.workgroup_id`;

const ANCHORED_TASKS_SQL = `
    FROM anchors a
    JOIN sessions s ON s.id = a.session_id AND s.messaging_group_id IS NULL
    JOIN messaging_groups mg ON mg.channel_type = a.channel_type AND mg.platform_id = a.platform_id
    JOIN agent_groups ag ON ag.id = s.agent_group_id`;
const ANCHOR_THREAD_SQL = `a.platform_id || ':' || a.thread_platform_id`;
/** Joins a task session's id to its thread's in the id a list row offers for a call: neither side ever holds it. */
const TASK_CALL_SEPARATOR = '~';
const taskCallId = (sessionId: string, threadId: string) =>
  `${sessionId}${TASK_CALL_SEPARATOR}${Buffer.from(threadId).toString('base64url')}`;

/** A channel or thread on this person's own platform and workspace: their id means nothing to any other. */
function ownPlace(mg: ChannelFacts, threadId: string | null, userId: string): CallPlace | null {
  const place = placeOf(mg, threadId);
  if (!place || place === 'dm' || place.platform !== userPlatform(userId)) return null;
  return inOwnWorkspace(userId, mg.channel_type) ? place : null;
}

const usableSession = (session: SessionFacts) =>
  session.status === 'active' && !session.archived_at && !session.thread_id?.startsWith('system:');

function usablePlace(session: SessionFacts, mg: ChannelFacts, userId: string): CallPlace | null {
  return usableSession(session) ? ownPlace(mg, session.thread_id, userId) : null;
}

/**
 * The person's own DMs, and the only test of whether a DM is theirs. `user_dms` holds the platform's own answer for
 * each: the channel `openDM` returned for them, or the one the platform marked as a DM when they posted in it. Their
 * workgroups, roles and agents prove nothing about a DM.
 */
async function ownDms(pairedId: string): Promise<OwnDms> {
  const identities = await identitiesOf(pairedId);
  const rows = await getDb().all<ChannelFacts & { id: string; user_id: string }>(
    `SELECT mg.id, mg.channel_type, mg.platform_id, ud.user_id
       FROM user_dms ud
       JOIN messaging_groups mg ON mg.id = ud.messaging_group_id
      WHERE ud.user_id IN (${identities.map(() => '?').join(', ')})`,
    ...identities,
  );
  const dms = new Map<string, OwnDm>();
  for (const mg of rows) {
    const platform = platformOf(mg.channel_type);
    if (platform && placeOf(mg, null) === 'dm') dms.set(mg.id, { platform, dm: true, userId: mg.user_id });
  }
  return dms;
}

async function dmWirings(dms: OwnDms): Promise<Wiring[]> {
  const ids = [...dms.keys()];
  if (ids.length === 0) return [];
  return getDb().all<Wiring>(
    `${WIRINGS_SQL} WHERE mga.messaging_group_id IN (${ids.map(() => '?').join(', ')})`,
    ...ids,
  );
}

function listedPlaces(
  row: SessionFacts & ChannelFacts & AgentInChannel & { anchor: string | null; is_group: number },
  userId: string,
  dms: OwnDms,
  wiringOwners?: ReadonlyMap<string, readonly string[]>,
): Array<{ place: ListedPlace; viewerUserId: string }> {
  const dm = dms.get(row.messaging_group_id);
  if (dm) return usableSession(row) && row.anchor === null ? [{ place: dm, viewerUserId: dm.userId }] : [];
  if (!usableSession(row)) return [];
  const viewers = wiringOwners?.get(agentKey(row)) ?? [userId];
  const places: Array<{ place: ListedPlace; viewerUserId: string }> = [];
  for (const viewer of viewers) {
    const own = ownPlace(row, row.thread_id, viewer);
    if (own) places.push({ place: own, viewerUserId: viewer });
  }
  return places;
}

interface Visibility {
  until: number;
  seen: Promise<boolean>;
  /** Undefined until the platform has answered. */
  answer: boolean | undefined;
  /** The last check of this place failed, and this one, if still out, retries it. */
  failed: boolean;
  /** The check that replaces this one once it answers. */
  renewal?: Visibility;
}

const visibility = new Map<string, Visibility>();

const visibilityKey = (place: CallPlace, channelType: string, userId: string) =>
  JSON.stringify([place, channelType, userId]);

interface ListChecks {
  reads: DiscordReads;
  newChecksLeft: number;
  /** Off for the first pass, so a place never checked is reached before one that failed is asked again. */
  retryFailed: boolean;
}

function startCheck(
  place: CallPlace,
  channelType: string,
  userId: string,
  checks: ListChecks,
  retrying: boolean,
): Visibility {
  checks.newChecksLeft -= 1;
  const entry: Visibility = {
    until: Date.now() + VISIBILITY_TTL_MS,
    answer: undefined,
    failed: retrying,
    seen: whoCanSee(place, channelType, [userId], checks.reads).then(
      (seen) => {
        entry.failed = false;
        return (entry.answer = seen.has(rawUserId(userId)));
      },
      (err: unknown) => {
        log.warn('Mobile: visibility check failed', { channelType, err });
        entry.until = Date.now() + FAILED_CHECK_TTL_MS;
        entry.failed = true;
        return (entry.answer = false);
      },
    ),
  };
  return entry;
}

/** The cached check for this key, moved on to its renewal once it has run out; the renewal starts when one is due. */
function currentCheck(
  place: CallPlace,
  channelType: string,
  userId: string,
  checks: ListChecks,
): Visibility | undefined {
  const key = visibilityKey(place, channelType, userId);
  let cached = visibility.get(key);
  if (cached?.renewal && Date.now() >= cached.until) visibility.set(key, (cached = cached.renewal));
  if (!cached || Date.now() >= cached.until) return cached;
  const settled = cached.answer !== undefined && !cached.failed;
  if (settled && !cached.renewal && cached.until - Date.now() < RENEW_WITHIN_MS && checks.newChecksLeft > 0) {
    const renewing = cached;
    const renewal = startCheck(place, channelType, userId, checks, false);
    renewing.renewal = renewal;
    void renewal.seen.then(() => {
      const current = visibility.get(key);
      if (current === renewing || current === renewal) visibility.set(key, renewal);
    });
  }
  return cached;
}

/** False for a check the list has no budget left to start: the row stays out until a later poll reaches it. */
function seenThroughCache(place: CallPlace, channelType: string, userId: string, checks: ListChecks): Promise<boolean> {
  const key = visibilityKey(place, channelType, userId);
  const cached = currentCheck(place, channelType, userId, checks);
  if (cached && Date.now() < cached.until) return cached.seen;
  if (checks.newChecksLeft <= 0 || (cached?.failed && !checks.retryFailed)) return Promise.resolve(false);
  const entry = startCheck(place, channelType, userId, checks, cached?.failed ?? false);
  visibility.set(key, entry);
  return entry.seen;
}

type Seen = (place: CallPlace, channelType: string, userId: string) => Promise<boolean>;

/** Asked of the platform now, as a call is: it joins as whoever passes. */
const seenNow: Seen = (place, channelType, userId) =>
  whoCanSee(place, channelType, [userId]).then(
    (seen) => seen.has(rawUserId(userId)),
    (err: unknown) => {
      log.warn('Mobile: visibility check failed', { channelType, err });
      return false;
    },
  );

/**
 * For reading a thread or replying in it: the list's own answer while it says this person can see the place, renewed
 * as the list renews it, or a check already under way. Any other answer, one that failed or said no included, is asked
 * of the platform now, through `reads`, and a check that fails refuses.
 */
const seenRecently =
  (reads: DiscordReads): Seen =>
  async (place, channelType, userId) => {
    const checks: ListChecks = { reads, newChecksLeft: 1, retryFailed: true };
    const cached = currentCheck(place, channelType, userId, checks);
    if (cached && Date.now() < cached.until) {
      if (cached.answer === undefined) return cached.seen;
      if (cached.answer && !cached.failed) return true;
    }
    const entry = startCheck(place, channelType, userId, checks, cached?.failed ?? false);
    visibility.set(visibilityKey(place, channelType, userId), entry);
    return entry.seen;
  };

const seenChannels = new Map<string, number>();

const seenChannelKey = (userId: string, platformId: string) => JSON.stringify([userId, platformId]);

const hasSeenChannel = (userId: string, platformId: string) =>
  Date.now() < (seenChannels.get(seenChannelKey(userId, platformId)) ?? 0);

interface BoundedRank<T extends { sessions: Checkable<ChannelFacts>[] }, K> {
  upperBound: (item: T) => K;
  visibleKey: (item: T, surviving: T['sessions']) => K | null;
  compare: (a: K, b: K) => number;
}

class TopKPage<T, K> {
  private readonly entries: Array<{ item: T; key: K }> = [];
  constructor(
    private readonly limit: number,
    private readonly compare: (a: K, b: K) => number,
  ) {}

  remainingNeeded(): number {
    return Math.max(0, this.limit - this.entries.length);
  }

  canBeat(bound: K): boolean {
    if (this.entries.length < this.limit) return true;
    return this.compare(bound, this.entries[this.limit - 1].key) < 0;
  }

  add(item: T, key: K): void {
    if (this.limit <= 0) return;
    if (!this.canBeat(key)) return;
    let idx = this.entries.length;
    while (idx > 0 && this.compare(key, this.entries[idx - 1].key) < 0) idx -= 1;
    this.entries.splice(idx, 0, { item, key });
    if (this.entries.length > this.limit) this.entries.length = this.limit;
  }

  items(): T[] {
    return this.entries.map((entry) => entry.item);
  }
}

function dedupeSessionsByRow<S extends Checkable<ChannelFacts>>(sessions: S[]): S[] {
  if (sessions.length <= 1) return sessions;
  const seen = new Set<unknown>();
  const out: S[] = [];
  for (const s of sessions) {
    if (seen.has(s.row)) continue;
    seen.add(s.row);
    out.push(s);
  }
  return out;
}
async function checkInOrder<T extends { sessions: Checkable<ChannelFacts>[] }, K = never>(
  all: T[],
  limit: number,
  rank?: BoundedRank<T, K>,
): Promise<void> {
  const checks: ListChecks = { reads: new Map(), newChecksLeft: NEW_CHECKS_PER_LIST, retryFailed: false };
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => {
      checks.newChecksLeft = 0;
      resolve(false);
    }, VISIBILITY_BUDGET_MS);
  });
  try {
    for (const retryFailed of [false, true]) {
      checks.retryFailed = retryFailed;
      const page = rank ? new TopKPage<T, K>(limit, rank.compare) : null;
      let kept = 0;
      let at = 0;
      while (at < all.length && checks.newChecksLeft > 0) {
        if (page) {
          if (!page.canBeat(rank!.upperBound(all[at]))) break;
        } else if (kept >= limit) {
          break;
        }
        const maxBatch = page
          ? Math.min(VISIBILITY_BATCH, page.remainingNeeded() || VISIBILITY_BATCH)
          : VISIBILITY_BATCH;
        const batch: T[] = [];
        while (at < all.length && batch.length < maxBatch) {
          if (page && !page.canBeat(rank!.upperBound(all[at]))) break;
          batch.push(all[at]);
          at += 1;
        }
        if (batch.length === 0) break;
        const results = await Promise.all(
          batch.map(async (thread) => {
            const seen = await Promise.all(
              thread.sessions.map(({ row, place, viewerUserId }) =>
                'dm' in place
                  ? Promise.resolve(true)
                  : Promise.race([seenThroughCache(place, row.channel_type, viewerUserId, checks), expired]),
              ),
            );
            return { thread, seen };
          }),
        );
        for (const { thread, seen } of results) {
          if (page && rank) {
            const surviving = dedupeSessionsByRow(
              thread.sessions.filter((_, idx) => seen[idx] === true),
            ) as T['sessions'];
            const key = surviving.length > 0 ? rank.visibleKey(thread, surviving) : null;
            if (key !== null) page.add({ ...thread, sessions: surviving }, key);
          } else if (seen.some(Boolean)) {
            kept += 1;
          }
        }
      }
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Answers with the rows whose checks have passed by the time the checks finish or the wait runs out, whichever comes
 * first. A check still out keeps its row hidden and goes on in the background, so a later poll lists it.
 */
async function keepVisible<T extends { sessions: Checkable<ChannelFacts>[] }, K = never>(
  all: T[],
  limit: number,
  rank?: BoundedRank<T, K>,
): Promise<{ kept: T[]; pending: number }> {
  let timer: NodeJS.Timeout | undefined;
  const waited = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, LIST_WAIT_MS);
  });
  try {
    await Promise.race([checkInOrder(all, limit, rank), waited]);
  } finally {
    clearTimeout(timer);
  }
  const answer = (place: CallPlace, channelType: string, viewerUserId: string) => {
    const entry = visibility.get(visibilityKey(place, channelType, viewerUserId));
    if (entry?.failed) return false;
    return entry && Date.now() < entry.until ? entry.answer : undefined;
  };
  if (rank) {
    const page = new TopKPage<T, K>(limit, rank.compare);
    for (const thread of all) {
      if (!page.canBeat(rank.upperBound(thread))) break;
      const answers = thread.sessions.map(({ row, place, viewerUserId }) =>
        'dm' in place ? true : answer(place, row.channel_type, viewerUserId),
      );
      const sessions = dedupeSessionsByRow(
        thread.sessions.filter((_, index) => answers[index] === true),
      ) as T['sessions'];
      const key = sessions.length > 0 ? rank.visibleKey(thread, sessions) : null;
      if (key !== null) page.add({ ...thread, sessions }, key);
    }
    const kept = page.items();
    for (const { row, viewerUserId } of kept.flatMap((thread) => thread.sessions))
      seenChannels.set(seenChannelKey(viewerUserId, row.platform_id), Date.now() + SEEN_CHANNEL_TTL_MS);
    return { kept, pending: 0 };
  }
  const kept: T[] = [];
  let pending = 0;
  for (const thread of all) {
    if (kept.length === limit) break;
    const answers = thread.sessions.map(({ row, place, viewerUserId }) =>
      'dm' in place ? true : answer(place, row.channel_type, viewerUserId),
    );
    const sessions = dedupeSessionsByRow(thread.sessions.filter((_, index) => answers[index] === true));
    if (sessions.length > 0) kept.push({ ...thread, sessions });
    else if (answers.includes(undefined)) pending += 1;
  }
  for (const { row, viewerUserId } of kept.flatMap((thread) => thread.sessions))
    seenChannels.set(seenChannelKey(viewerUserId, row.platform_id), Date.now() + SEEN_CHANNEL_TTL_MS);
  return { kept, pending };
}

/**
 * Which of their wired channels each paired person may search: every wired channel, quiet ones too, checked on this
 * schedule and never because a search hit something, so a hit in a channel they cannot see starts nothing a miss
 * would not. A channel they join becomes searchable, and one they leave stops being, within one refresh.
 */
const CHANNEL_REFRESH_MS = 15 * 60_000;
/** A refresh that failed or fell behind must not keep a channel searchable after the person may have left it. */
const GRANT_TTL_MS = 2 * CHANNEL_REFRESH_MS;

interface SearchGrant {
  checkedAt: number;
  /** Each channel that passed, with the Discord threads in it this person may search. */
  channels: ReadonlyMap<string, readonly string[]>;
}

const searchable = new Map<string, SearchGrant>();
let refreshing: Promise<void> | null = null;

export function startChannelVisibilityRefresh(): Promise<void> {
  if (refreshing) return refreshing;
  refreshing = refreshDueChannels()
    .catch((err: unknown) => log.warn('Mobile: channel visibility refresh failed', { err }))
    .finally(() => {
      refreshing = null;
    });
  return refreshing;
}

async function refreshDueChannels(): Promise<void> {
  const paired = new Set(
    (await getDb().all<{ user_id: string }>('SELECT DISTINCT user_id FROM mobile_devices')).map((row) => row.user_id),
  );
  const failedExpand = new Set<string>();
  for (const userId of [...paired]) {
    try {
      for (const linked of await linkedAccountsOf(userId)) paired.add(linked);
    } catch (err) {
      failedExpand.add(userId);
      log.warn('Mobile: channel visibility refresh failed for one person', { err });
    }
  }
  for (const userId of searchable.keys()) if (!paired.has(userId)) searchable.delete(userId);
  const due = [...paired].filter((userId) => {
    if (failedExpand.has(userId)) return false;
    const last = searchable.get(userId);
    return !last || Date.now() - last.checkedAt >= CHANNEL_REFRESH_MS;
  });
  if (due.length === 0) return;
  const checkedAt = Date.now();
  const reads: DiscordReads = new Map();
  const people = new Map<string, PersonCheck>();
  for (const userId of due) {
    try {
      people.set(userId, await checkWiredChannels(userId, reads));
    } catch (err) {
      log.warn('Mobile: channel visibility refresh failed for one person', { err });
    }
  }
  const threads = await searchableDiscordThreads(people, reads);
  for (const [userId, { visible }] of people)
    searchable.set(userId, {
      checkedAt,
      channels: new Map([...visible].map((platformId) => [platformId, threads.get(userId)?.get(platformId) ?? []])),
    });
}

type Reader = { place: CallPlace; channelType: string };

/** A channel and each sibling bot wired to it, any of which may check it. */
type PlaceCheck = { key: string; readers: Reader[] };

/**
 * In batches, sharing reads, through each sibling bot in turn until one passes the person. A place no bot passes stays
 * out of search until the next refresh. A check that fails is not an answer: it leaves the list's cache and the
 * channel picker as they were, and a place only failed checks reached is `unknown`.
 */
async function placesSeen(
  checks: PlaceCheck[],
  userId: string,
  reads: DiscordReads,
): Promise<{ seen: Set<string>; unknown: Set<string> }> {
  const seen = new Set<string>();
  const unknown = new Set<string>();
  for (let at = 0; at < checks.length; at += VISIBILITY_BATCH) {
    await Promise.all(
      checks.slice(at, at + VISIBILITY_BATCH).map(async ({ key, readers }) => {
        let answered = false;
        for (const { place, channelType } of readers) {
          let passed: boolean;
          try {
            passed = (await whoCanSee(place, channelType, [userId], reads)).has(rawUserId(userId));
          } catch (err) {
            log.warn('Mobile: visibility check failed', { channelType, err });
            continue;
          }
          answered = true;
          visibility.set(visibilityKey(place, channelType, userId), {
            until: Date.now() + VISIBILITY_TTL_MS,
            seen: Promise.resolve(passed),
            answer: passed,
            failed: false,
          });
          if (!passed) continue;
          seen.add(key);
          return;
        }
        if (!answered) unknown.add(key);
      }),
    );
  }
  return { seen, unknown };
}

interface DiscordThread {
  platformId: string;
  /** Each sibling bot with a usable session there, any of which may read the thread. */
  readers: Reader[];
}

interface PersonCheck {
  visible: Set<string>;
  discordThreads: Map<string, DiscordThread>;
}

/** One check per channel, through its sibling bots in a fixed order; an answer is shared with the list's cache. */
async function checkWiredChannels(userId: string, reads: DiscordReads): Promise<PersonCheck> {
  const [callable, desk] = await Promise.all([callableWirings(userId), accessibleWirings(userId, true)]);
  const byKey = new Map<string, Wiring>();
  for (const wiring of [...callable, ...desk]) byKey.set(agentKey(wiring), wiring);
  const wirings = [...byKey.values()];
  const channelChecks = new Map<string, PlaceCheck>();
  for (const wiring of wirings) {
    const place = ownPlace(wiring, null, userId);
    if (!place) continue;
    const check = channelChecks.get(wiring.platform_id) ?? { key: wiring.platform_id, readers: [] };
    channelChecks.set(wiring.platform_id, check);
    if (!check.readers.some((reader) => reader.channelType === wiring.channel_type))
      check.readers.push({ place, channelType: wiring.channel_type });
  }
  for (const check of channelChecks.values()) check.readers.sort((a, b) => a.channelType.localeCompare(b.channelType));
  const { seen: visible, unknown } = await placesSeen([...channelChecks.values()], userId, reads);
  for (const platformId of channelChecks.keys()) {
    if (visible.has(platformId)) seenChannels.set(seenChannelKey(userId, platformId), Date.now() + SEEN_CHANNEL_TTL_MS);
    else if (!unknown.has(platformId)) seenChannels.delete(seenChannelKey(userId, platformId));
  }
  const inVisibleChannels = wirings.filter(
    (wiring) =>
      visible.has(wiring.platform_id) &&
      channelChecks.get(wiring.platform_id)?.readers[0]?.place.platform === 'discord',
  );
  return { visible, discordThreads: await discordThreadsListable(inVisibleChannels, userId) };
}

/** The Discord threads this person's list could show from these wirings, by the list's own rule for a search. */
async function discordThreadsListable(wirings: Wiring[], userId: string): Promise<Map<string, DiscordThread>> {
  const threads = new Map<string, DiscordThread>();
  if (wirings.length === 0) return threads;
  const since = new Date(Date.now() - SEARCH.windowMs).toISOString();
  const anchors = await taskAnchorsIn([...new Set(wirings.map((wiring) => wiring.platform_id))], since);
  const rows = await threadRows(wirings, since, null, new Set(occupiedCallSessions()), NO_DMS, anchors);
  for (const { sessions } of poolByThread(rows, wirings, userId, NO_DMS))
    for (const { row, place } of sessions) {
      if ('dm' in place || place.platform !== 'discord' || !place.threadId) continue;
      const thread = threads.get(row.thread_ref) ?? { platformId: row.platform_id, readers: [] };
      threads.set(row.thread_ref, thread);
      if (!thread.readers.some((reader) => reader.channelType === row.channel_type))
        thread.readers.push({ place, channelType: row.channel_type });
    }
  for (const thread of threads.values()) thread.readers.sort((a, b) => a.channelType.localeCompare(b.channelType));
  return threads;
}

/**
 * Kept for the life of the process once a bot has read it, because a Discord thread's kind never changes. A thread no
 * bot can read is asked about again at the next refresh.
 */
const threadKinds = new Map<string, 'public' | 'private'>();

async function threadKind(threadRef: string, thread: DiscordThread, reads: DiscordReads) {
  const known = threadKinds.get(threadRef);
  if (known) return known;
  for (const { place, channelType } of thread.readers) {
    if (place.platform !== 'discord' || !place.threadId) continue;
    try {
      const kind = await discordThreadKind(place.threadId, channelType, reads);
      if (!kind) continue;
      threadKinds.set(threadRef, kind);
      return kind;
    } catch (err) {
      log.warn('Mobile: thread kind check failed', { channelType, err });
    }
  }
  return undefined;
}

/**
 * Which Discord threads each person may search, per channel that passed. A public thread shows to everyone who can
 * see its channel; a private thread hides from them, so each person due in this refresh needs a membership check,
 * through each sibling bot in turn until one passes them. A thread whose kind no bot can read is left out.
 */
async function searchableDiscordThreads(
  people: Map<string, PersonCheck>,
  reads: DiscordReads,
): Promise<Map<string, Map<string, string[]>>> {
  const threads = new Map<string, DiscordThread & { people: Set<string> }>();
  for (const [userId, { discordThreads }] of people)
    for (const [threadRef, thread] of discordThreads) {
      const entry = threads.get(threadRef) ?? { ...thread, readers: [...thread.readers], people: new Set<string>() };
      threads.set(threadRef, entry);
      entry.people.add(userId);
      for (const reader of thread.readers)
        if (!entry.readers.some((known) => known.channelType === reader.channelType)) entry.readers.push(reader);
    }
  const granted = new Map<string, Map<string, string[]>>();
  const grant = (userId: string, platformId: string, threadRef: string) => {
    const channels = granted.get(userId) ?? new Map<string, string[]>();
    granted.set(userId, channels);
    channels.set(platformId, [...(channels.get(platformId) ?? []), threadRef]);
  };
  const entries = [...threads];
  for (let at = 0; at < entries.length; at += VISIBILITY_BATCH) {
    await Promise.all(
      entries.slice(at, at + VISIBILITY_BATCH).map(async ([threadRef, thread]) => {
        const kind = await threadKind(threadRef, thread, reads);
        if (kind === 'public') for (const userId of thread.people) grant(userId, thread.platformId, threadRef);
        if (kind !== 'private') return;
        // One person at a time, so a check that fails for one person leaves the others: `reads` still shares the
        // guild, channel and thread reads, so a bot that cannot read those moves everyone on to the next sibling.
        for (const userId of thread.people)
          for (const { place, channelType } of thread.readers) {
            try {
              if (!(await whoCanSee(place, channelType, [userId], reads)).has(rawUserId(userId))) continue;
              grant(userId, thread.platformId, threadRef);
              break;
            } catch (err) {
              log.warn('Mobile: visibility check failed', { channelType, err });
            }
          }
      }),
    );
  }
  return granted;
}

const firstAsked = new Map<string, string>();
const noWordsUntil = new Map<string, number>();

function humanText(content: string): string {
  const { text } = JSON.parse(content) as { text?: unknown };
  return typeof text === 'string' ? text.replace(MENTION_RE, ' ').replace(/\s+/g, ' ').trim() : '';
}

/** A session with no words from a person yet is read again later, so it picks up its first one. */
async function earliestHumanText(row: ThreadRow): Promise<string | null> {
  const cached = firstAsked.get(row.id);
  if (cached !== undefined) return cached;
  if (Date.now() < (noWordsUntil.get(row.id) ?? 0)) return null;
  const chats = await withExistingMailboxSession(row.agent_group_id, row.id, (mailbox) =>
    mailbox.getEarliestInboundChats(TITLE_SCAN_ROWS),
  ).catch((err: unknown) => {
    log.warn('Mobile: could not read a thread title', { sessionId: row.id, err });
    return undefined;
  });
  for (const chat of chats ?? []) {
    const text = chat.content && isHumanChatSdkContent(chat.kind, chat.content) ? humanText(chat.content) : '';
    if (text && !text.startsWith(THREAD_CONTEXT_PREFIX)) {
      firstAsked.set(row.id, text);
      return text;
    }
  }
  if (chats) noWordsUntil.set(row.id, Date.now() + NO_WORDS_TTL_MS);
  return null;
}

async function firstHumanWords(sessions: ListableSession[]): Promise<string | null> {
  for (const { row } of sessions) {
    const text = await earliestHumanText(row);
    if (text) return text;
  }
  return null;
}

function starterLines(starterId: string | null): string[] {
  const text = starterId ? threadMessageById(starterId)?.text : undefined;
  return (text ?? '')
    .split('\n')
    .map((line) =>
      line
        .replace(/\*\*|__/g, '')
        .replace(/^[#>\s]+/, '')
        .trim(),
    )
    .filter(Boolean);
}

const starterLine = (row: ThreadRow) => (row.anchor ? (starterLines(row.starter_id)[0] ?? null) : null);

type AgentNames = (agent: AgentInChannel) => Promise<string>;

/** Shared across one list: a name is a file read and a query, and sibling threads repeat the same few agents. */
function agentNames(): AgentNames {
  const names = new Map<string, Promise<string>>();
  return (agent) => {
    const key = agentKey(agent);
    const name =
      names.get(key) ??
      getAgentGroup(agent.agent_group_id).then((group) =>
        group ? spokenName(group, agent.messaging_group_id) : 'your agent',
      );
    names.set(key, name);
    return name;
  };
}

/** Null until the bot's adapter has connected and read its profile, or when the bot has no picture of its own. */
async function botAvatar(channelType: string): Promise<string | null> {
  if (!isDiscordChannelType(channelType)) return getKnownSlackBots().get(channelType)?.imageUrl ?? null;
  const { getKnownDiscordBots } = await import('../../channels/discord.js');
  return getKnownDiscordBots().get(channelType)?.avatarUrl ?? null;
}

const agentKey = (agent: AgentInChannel) => JSON.stringify([agent.agent_group_id, agent.messaging_group_id]);

const capped = (text: string, chars: number) => [...text].slice(0, chars).join('').trimEnd();

const dmWithOf = (agentNames: string[]) => [...agentNames].sort((a, b) => a.localeCompare(b)).join(', ');

export const opaqueId = (value: string) =>
  createHash('sha256').update(value).digest('base64url').slice(0, THREAD_KEY_CHARS);

const opaqueKey = (workgroupId: string, ref: string) => opaqueId(JSON.stringify([workgroupId, ref]));

async function summarizeBase(
  { rows, sessions }: PooledThread,
  nameOf: AgentNames,
  channelNameOf: ChannelNamer,
  visibleOnly = false,
  ownIdentities?: ReadonlySet<string>,
): Promise<{ base: DeskPoolThread; place: ListedPlace }> {
  const titleRows = visibleOnly ? sessions.map(({ row }) => row) : rows;
  const [{ workgroup_id, workgroup_name, platform_id, thread_id, thread_ref, thread_title, thread_active }] = titleRows;
  const [{ place }] = sessions;
  const newestPerAgent = new Map<string, ThreadRow>();
  for (const { row } of sessions) {
    const key = visibleOnly ? sourceWiringKey(row.agent_group_id, row.channel_type) : row.agent_group_id;
    if (!newestPerAgent.has(key)) newestPerAgent.set(key, row);
  }
  const visibleLastActiveAt = visibleOnly
    ? (titleRows.reduce<string | null>((best, row) => {
        const ms = parseUtcTimestampMs(row.last_active);
        if (ms === null) return best;
        const bestMs = best ? (parseUtcTimestampMs(best) ?? -Infinity) : -Infinity;
        return ms > bestMs ? row.last_active : best;
      }, null) ??
      titleRows[0].last_active ??
      '')
    : thread_active;
  const agents: DeskPoolAgent[] = await Promise.all(
    [...newestPerAgent.values()].map(async (row) => ({
      sessionId: row.anchor ? taskCallId(row.id, row.thread_ref) : row.id,
      rawSessionId: row.id,
      agentGroupId: row.agent_group_id,
      channelType: row.channel_type,
      name: await nameOf(row),
      avatarUrl: await botAvatar(row.channel_type),
      containerStatus: row.container_status,
      lastActive: row.last_active,
      lastOutboundAt: row.last_outbound_at,
    })),
  );
  agents.sort((a, b) => a.name.localeCompare(b.name));
  // A DM's messaging group is named for the person in it, which is no channel.
  const dmWith = 'dm' in place ? dmWithOf(agents.map((agent) => agent.name)) : null;
  const named = titleRows.find((row) => row.channel_name);
  const channelName = dmWith === null && named ? channelNameOf(named) : null;
  const started = sessions.find(({ row }) => row.anchor !== null)?.row;
  const title =
    (started && (thread_title?.trim() || starterLine(started))) ||
    shownThreadTitle(thread_title, titleRows, (row) => parseUtcTimestampMs(row.last_active) ?? 0) ||
    (await firstHumanWords(sessions.filter(({ row }) => row.anchor === null))) ||
    channelName ||
    (dmWith === null ? 'Thread' : `DM with ${dmWith}`);
  const isTask = started !== undefined || sessions.some(({ row }) => isTaskThread(row.thread_id));
  const ownAccount = ownIdentities ? sessions.some(({ viewerUserId }) => ownIdentities.has(viewerUserId)) : true;
  return {
    place,
    base: {
      threadKey: opaqueKey(workgroup_id, thread_ref),
      workgroupId: workgroup_id,
      workgroupName: workgroup_name || workgroup_id,
      platform: place.platform,
      platformId: platform_id,
      threadId: thread_id,
      threadRef: thread_ref,
      channelKey: opaqueKey(workgroup_id, platform_id),
      channelName,
      title: capped(title, TITLE_MAX_CHARS),
      lastActiveAt: visibleLastActiveAt,
      dmWith,
      isTask,
      starterId: started?.starter_id ?? null,
      ownAccount,
      agents,
    },
  };
}

async function summarize(thread: PooledThread, nameOf: AgentNames, channelNameOf: ChannelNamer): Promise<Thread> {
  const { base, place } = await summarizeBase(thread, nameOf, channelNameOf);
  const agents: ThreadAgent[] = base.agents.map(({ sessionId, agentGroupId, name, avatarUrl }) => ({
    sessionId,
    agentGroupId,
    name,
    avatarUrl,
  }));
  const inRoom = thread.sessions.flatMap(({ row }) => {
    const people = groupCallPeople(row.id);
    return people?.length ? [{ row, people }] : [];
  })[0];
  const dmCalls = 'dm' in place ? await callableInDm(agents, place.userId) : [];
  return {
    threadKey: base.threadKey,
    workgroupId: base.workgroupId,
    workgroupName: base.workgroupName,
    platform: base.platform,
    channelKey: base.channelKey,
    channelName: base.channelName,
    title: base.title,
    lastActiveAt: base.lastActiveAt,
    agents: base.dmWith === null ? agents : [],
    ...(base.dmWith === null ? {} : { dmWith: base.dmWith, dmCalls }),
    // An app build without `dmCalls` would offer Join on the group route, which refuses a DM.
    call:
      inRoom && base.dmWith === null
        ? {
            sessionId: inRoom.row.id,
            agentName: await nameOf(inRoom.row),
            avatarUrl: await botAvatar(inRoom.row.channel_type),
            people: inRoom.people,
          }
        : null,
  };
}

async function callableInDm<A extends { agentGroupId: string }>(agents: A[], userId: string): Promise<A[]> {
  const enabled = groupCallsConfigured() ? agents.filter((agent) => voiceCallsEnabledFor(agent.agentGroupId)) : [];
  if (enabled.length === 0) return [];
  return withCentralSync(() => enabled.filter((agent) => mayCall(userId, agent.agentGroupId)), 'mobile DM calls');
}

async function filterOwnerOnlyWirings(wirings: Wiring[], identities: string[]): Promise<Wiring[]> {
  if (wirings.length === 0) return [];
  const checks = await Promise.all(
    wirings.map(async (wiring) => {
      const verdicts = await Promise.all(
        identities.map((id) => ownerOnlyAdmission(id, wiring.agent_group_id, wiring.channel_type)),
      );
      if (verdicts.every((v) => v === null)) return true;
      return verdicts.includes('admit');
    }),
  );
  return wirings.filter((_, idx) => checks[idx]);
}

async function filterDeskDmWirings(wirings: Wiring[], identities: string[]): Promise<Wiring[]> {
  if (wirings.length === 0) return [];
  const groups = [...new Set(wirings.map((wiring) => wiring.agent_group_id))];
  const allowed = await withCentralSync(
    () => new Set(groups.filter((group) => identities.some((id) => mayCall(id, group)))),
    'desk DM access',
  );
  const admitted = wirings.filter((wiring) => allowed.has(wiring.agent_group_id));
  return filterOwnerOnlyWirings(admitted, identities);
}

async function accessibleWirings(userId: string, enforceOwnerOnly: boolean): Promise<Wiring[]> {
  const wirings = (await getDb().all<Wiring>(WIRINGS_SQL)).filter((wiring) => ownPlace(wiring, null, userId));
  const groups = [...new Set(wirings.map((wiring) => wiring.agent_group_id))];
  const identities = await identitiesOf(userId);
  const allowed = await withCentralSync(
    () => new Set(groups.filter((group) => identities.some((id) => mayCall(id, group)))),
    'mobile thread list access',
  );
  const candidates = wirings.filter((wiring) => allowed.has(wiring.agent_group_id));
  return enforceOwnerOnly ? filterOwnerOnlyWirings(candidates, identities) : candidates;
}

/**
 * Union of per-account Desk visibility across `pairedId` and every account explicitly linked in `user_identity_links`.
 * Each account uses its own workspace membership, `user_dms`, `mayCall`, and `owner_only` policies; `wiringOwner`
 * records which specific linked account admitted each wiring so read/triage/steer re-check that exact account.
 */
async function deskLinkedScope(pairedId: string): Promise<{
  accounts: string[];
  baseWirings: Wiring[];
  wiringOwners: Map<string, string[]>;
  dms: Map<string, OwnDm>;
  ownDmWirings: Wiring[];
  allIdentities: string[];
}> {
  const accounts = await linkedAccountsOf(pairedId);
  const wiringOwners = new Map<string, string[]>();
  const baseWirings: Wiring[] = [];
  const dms = new Map<string, OwnDm>();
  const dmWiringKeys = new Set<string>();
  const ownDmWirings: Wiring[] = [];
  const identitySet = new Set<string>();

  for (const account of accounts) {
    const [accountWirings, accountDms, accountIdentities] = await Promise.all([
      accessibleWirings(account, true),
      ownDms(account),
      identitiesOf(account),
    ]);
    for (const id of accountIdentities) identitySet.add(id);
    for (const wiring of accountWirings) {
      const key = agentKey(wiring);
      const owners = wiringOwners.get(key);
      if (owners) {
        if (!owners.includes(account)) owners.push(account);
      } else {
        wiringOwners.set(key, [account]);
        baseWirings.push(wiring);
      }
    }
    for (const [mgId, dm] of accountDms) {
      if (!dms.has(mgId)) dms.set(mgId, dm);
    }
    const rawAccountDmWirings = await dmWirings(accountDms);
    const filteredAccountDmWirings = await filterDeskDmWirings(rawAccountDmWirings, accountIdentities);
    for (const wiring of filteredAccountDmWirings) {
      const key = agentKey(wiring);
      if (dmWiringKeys.has(key)) continue;
      dmWiringKeys.add(key);
      ownDmWirings.push(wiring);
    }
  }
  return { accounts, baseWirings, wiringOwners, dms, ownDmWirings, allIdentities: [...identitySet] };
}

function linkedChannelNamer(accounts: string[]): ChannelNamer {
  if (accounts.length <= 1) return channelNamer(accounts[0]);
  const byAccount = accounts.map((id) => ({ id, nameOf: channelNamer(id) }));
  return (mg) => {
    const match = byAccount.find((a) => inOwnWorkspace(a.id, mg.channel_type)) ?? byAccount[0];
    return match.nameOf(mg);
  };
}

/** The wirings this person could call through right now, as far as anything short of the platform can tell. */
async function callableWirings(userId: string): Promise<Wiring[]> {
  if (!groupCallsConfigured()) return [];
  return (await accessibleWirings(userId, false)).filter((wiring) => voiceCallsEnabledFor(wiring.agent_group_id));
}

function workgroupsOf(wirings: Wiring[]): ThreadList['workgroups'] {
  const names = new Map(wirings.map((w) => [w.workgroup_id, w.workgroup_name || w.workgroup_id]));
  return [...names]
    .map(([id, name]) => ({ id, name }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/**
 * Only channels a visibility check has passed for this person, so a filter never names a private channel they are not
 * in: a member of an agent group need not be in every channel it is wired to. It reads memory alone, so a channel with
 * nothing on the list appears once the New call picker or a search has checked it. Their own DMs need no check.
 */
async function channelsOf(
  callable: Wiring[],
  dms: Wiring[],
  userId: string,
  nameOf: AgentNames,
  accounts: string[] = [userId],
  wiringOwners?: ReadonlyMap<string, readonly string[]>,
): Promise<Channel[]> {
  const platforms = new Set(accounts.map(userPlatform).filter((p): p is CallPlace['platform'] => Boolean(p)));
  if (![...platforms].some((p) => CHANNEL_FILTER_PLATFORMS.has(p))) return [];
  const channels = new Map<string, Channel>();
  const channelNameOf = linkedChannelNamer(accounts);
  for (const wiring of callable) {
    const viewers = wiringOwners?.get(agentKey(wiring)) ?? [userId];
    const chPlatform = platformOf(wiring.channel_type);
    if (!chPlatform || !CHANNEL_FILTER_PLATFORMS.has(chPlatform)) continue;
    const { workgroup_id, platform_id } = wiring;
    const id = opaqueKey(workgroup_id, platform_id);
    if (viewers.some((viewer) => hasSeenChannel(viewer, platform_id)) && !channels.get(id)?.name)
      channels.set(id, { id, workgroupId: workgroup_id, platform: chPlatform, name: channelNameOf(wiring) });
  }
  const dmAgents = new Map<string, { workgroupId: string; platform: CallPlace['platform']; names: string[] }>();
  for (const wiring of dms) {
    const dmPlatform = platformOf(wiring.channel_type) ?? userPlatform(userId);
    if (!dmPlatform || !CHANNEL_FILTER_PLATFORMS.has(dmPlatform)) continue;
    const id = opaqueKey(wiring.workgroup_id, wiring.platform_id);
    const dm = dmAgents.get(id) ?? { workgroupId: wiring.workgroup_id, platform: dmPlatform, names: [] };
    dmAgents.set(id, dm);
    dm.names.push(await nameOf(wiring));
  }
  for (const [id, { workgroupId, platform, names }] of dmAgents)
    channels.set(id, { id, workgroupId, platform, name: `DM with ${dmWithOf(names)}` });
  return [...channels.values()].sort((a, b) => (a.name ?? '').localeCompare(b.name ?? '') || a.id.localeCompare(b.id));
}

/** Goes by the name the app shows, which lives in container config and bot profiles, not in a column a query can read. */
async function agentsNamed(wirings: Wiring[], text: string, nameOf: AgentNames): Promise<Wiring[]> {
  const wanted = text.toLowerCase();
  const names = await Promise.all(wirings.map(nameOf));
  return wirings.filter((_, index) => names[index].toLowerCase().includes(wanted));
}

/**
 * Every session of each thread with a live session in the window, closed ones included because any of them can hold
 * its title, and idle ones because a quiet sibling stays on a thread the other one keeps busy. Finding the threads
 * first means a poll only ever groups recent sessions: `sessions` has no index on `thread_id` alone, so the fixed join
 * order reaches each thread's rows through `idx_sessions_lookup`, one messaging group per sibling bot. Opening a call
 * writes nothing to `last_active`, so a room with people in it counts as recent by itself.
 */
export const sourceWiringKey = (agentGroupId: string, channelType: string) =>
  JSON.stringify([agentGroupId, channelType]);

export function isApprovalVisibleOnThread(
  ap: Pick<
    DeskPendingApproval,
    'session_id' | 'agent_group_id' | 'channel_type' | 'platform_id' | 'thread_id' | 'approver_user_id'
  >,
  thread: {
    platformId: string;
    threadId: string | null;
    sessionIds: ReadonlySet<string>;
    wirings: ReadonlySet<string>;
  },
  userIdentitySet: ReadonlySet<string>,
): boolean {
  if (ap.agent_group_id === null || ap.channel_type === null) return false;
  const wiringMatches = thread.wirings.has(sourceWiringKey(ap.agent_group_id, ap.channel_type));
  if (!wiringMatches) return false;
  const routeMatches = ap.platform_id === thread.platformId && (ap.thread_id ?? null) === (thread.threadId ?? null);
  if (routeMatches) return true;
  return (
    ap.session_id !== null &&
    thread.sessionIds.has(ap.session_id) &&
    ap.thread_id === null &&
    ap.platform_id !== thread.platformId &&
    ap.approver_user_id !== null &&
    userIdentitySet.has(ap.approver_user_id)
  );
}

export async function loadPendingApprovals(): Promise<DeskPendingApproval[]> {
  return getDb().all<DeskPendingApproval>(
    `SELECT approval_id, session_id, agent_group_id, channel_type, platform_id, thread_id, approver_user_id, action, title, created_at
       FROM pending_approvals
      WHERE status = 'pending'
        AND (expires_at IS NULL OR julianday(expires_at) > julianday('now'))
      ORDER BY created_at ASC`,
  );
}

function anchorApprovalMatcher(
  wirings: Wiring[],
  pendingRows: readonly DeskPendingApproval[],
  userIdentitySet: ReadonlySet<string>,
): (anchor: TaskAnchor) => boolean {
  if (pendingRows.length === 0) return () => false;
  const wiredKeys = new Set(wirings.map((w) => JSON.stringify([w.agent_group_id, w.channel_type, w.platform_id])));
  return (anchor: TaskAnchor) => {
    if (!wiredKeys.has(JSON.stringify([anchor.agentGroupId, anchor.channelType, anchor.platformId]))) return false;
    const thread = {
      platformId: anchor.platformId,
      threadId: anchorThreadId(anchor),
      sessionIds: new Set([anchor.sessionId]),
      wirings: new Set([sourceWiringKey(anchor.agentGroupId, anchor.channelType)]),
    };
    return pendingRows.some((ap) => isApprovalVisibleOnThread(ap, thread, userIdentitySet));
  };
}

async function approvalPinnedSessions(
  wirings: Wiring[],
  pendingRows: readonly DeskPendingApproval[],
  userIdentitySet: ReadonlySet<string>,
): Promise<Set<string>> {
  const pinned = new Set<string>();
  if (pendingRows.length === 0 || wirings.length === 0) return pinned;
  const mgIds = [...new Set(wirings.map((w) => w.messaging_group_id))];
  const sessionIds = [...new Set(pendingRows.map((p) => p.session_id).filter((id): id is string => id !== null))];
  const threadIds = [...new Set(pendingRows.map((p) => p.thread_id).filter((id): id is string => id !== null))];
  const rootPlatforms = [
    ...new Set(
      pendingRows.filter((p) => p.thread_id === null && p.platform_id !== null).map((p) => p.platform_id as string),
    ),
  ];
  const clauses: string[] = [];
  const args: string[] = [];
  if (sessionIds.length > 0) {
    clauses.push(`s.id IN (${sessionIds.map(() => '?').join(', ')})`);
    args.push(...sessionIds);
  }
  if (threadIds.length > 0) {
    clauses.push(`s.thread_id IN (${threadIds.map(() => '?').join(', ')})`);
    args.push(...threadIds);
  }
  if (rootPlatforms.length > 0) {
    clauses.push(`(s.thread_id IS NULL AND mg.platform_id IN (${rootPlatforms.map(() => '?').join(', ')}))`);
    args.push(...rootPlatforms);
  }
  if (clauses.length === 0) return pinned;
  const wiredSet = new Set(wirings.map(agentKey));
  const candidates = await getDb().all<{
    id: string;
    agent_group_id: string;
    messaging_group_id: string;
    channel_type: string;
    platform_id: string;
    thread_id: string | null;
  }>(
    `SELECT s.id, s.agent_group_id, s.messaging_group_id, mg.channel_type, mg.platform_id, s.thread_id
       FROM sessions s
       JOIN messaging_groups mg ON mg.id = s.messaging_group_id
      WHERE s.status = 'active' AND s.archived_at IS NULL
        AND s.messaging_group_id IN (${mgIds.map(() => '?').join(', ')})
        AND (${clauses.join(' OR ')})`,
    ...mgIds,
    ...args,
  );
  for (const row of candidates) {
    if (!wiredSet.has(agentKey(row))) continue;
    const thread = {
      platformId: row.platform_id,
      threadId: row.thread_id,
      sessionIds: new Set([row.id]),
      wirings: new Set([sourceWiringKey(row.agent_group_id, row.channel_type)]),
    };
    if (pendingRows.some((ap) => isApprovalVisibleOnThread(ap, thread, userIdentitySet))) {
      pinned.add(row.id);
    }
  }
  return pinned;
}

function threadRows(
  wirings: Wiring[],
  since: string,
  search: { text: string; agents: Wiring[]; inMessages: ThreadHit[] } | null,
  onCall: Set<string>,
  dms: OwnDms,
  anchors: TaskAnchor[],
  deskMode = false,
): Promise<ThreadRow[]> {
  const anchored = anchorsTable(anchors);
  const platformIds = [...new Set(wirings.map((wiring) => wiring.platform_id))];
  const dmIds = [...dms.keys()];
  const dmPlatformIds = [...new Set(wirings.filter((w) => dms.has(w.messaging_group_id)).map((w) => w.platform_id))];
  // Another group can carry a DM's channel id, as a cloned one does, so a DM's thread is built from its own group only.
  const ownDmGroupsOnly = dmPlatformIds.length
    ? `AND (mg.id IN (${dmIds.map(() => '?').join(', ')})
            OR mg.platform_id NOT IN (${dmPlatformIds.map(() => '?').join(', ')}))`
    : '';
  const ownDmGroupsOnlyArgs = dmPlatformIds.length ? [...dmIds, ...dmPlatformIds] : [];
  const occupied = onCall.size > 0 ? `OR s.id IN (${[...onCall].map(() => '?').join(', ')})` : '';
  const deskWiringFilter = deskMode
    ? `AND s.status = 'active' AND s.archived_at IS NULL
          AND (s.agent_group_id, s.messaging_group_id) IN (VALUES ${wirings.map(() => '(?, ?)').join(', ')})`
    : '';
  const deskWiringArgs = deskMode ? wirings.flatMap((w) => [w.agent_group_id, w.messaging_group_id]) : [];
  const like = search && `%${search.text.replace(LIKE_SPECIAL_RE, '\\$&')}%`;
  const namedAgents = search?.agents.length
    ? `OR (status = 'active' AND archived_at IS NULL
           AND (agent_group_id, messaging_group_id) IN (VALUES ${search.agents.map(() => '(?, ?)').join(', ')}))`
    : '';
  const inMessages = search?.inMessages.length
    ? `OR (workgroup_id, thread_ref) IN (VALUES ${search.inMessages.map(() => '(?, ?)').join(', ')})`
    : '';
  const matches = like
    ? `JOIN (
         SELECT workgroup_id, thread_ref,
                COALESCE(MAX(title LIKE ? ESCAPE '\\' OR thread_title LIKE ? ESCAPE '\\'
                    OR '#' || ltrim(channel_name, '#') LIKE ? ESCAPE '\\' ${namedAgents}), 0) AS named
           FROM pool
          GROUP BY workgroup_id, thread_ref
         HAVING named = 1 ${inMessages}
       ) USING (workgroup_id, thread_ref)`
    : '';
  return getDb().all<ThreadRow>(
    `WITH ${anchored.sql}, recent AS (
       SELECT ${SCOPE_ID_SQL} AS workgroup_id, mg.platform_id, s.thread_id,
              MAX(s.last_active) AS thread_active
         FROM sessions s
         JOIN messaging_groups mg ON mg.id = s.messaging_group_id
         JOIN agent_groups ag ON ag.id = s.agent_group_id
        WHERE s.status = 'active' AND s.archived_at IS NULL
          ${deskWiringFilter}
          AND (datetime(s.last_active) >= datetime(?) ${occupied})
          AND mg.platform_id IN (${platformIds.map(() => '?').join(', ')})
          ${ownDmGroupsOnly}
        GROUP BY 1, 2, 3
     ), pool AS (
       SELECT s.id, s.agent_group_id, s.messaging_group_id, s.thread_id, s.status, s.archived_at, s.last_active,
              s.container_status, s.last_outbound_at,
              s.title, s.title_generated_at, mg.channel_type, mg.platform_id, mg.is_group, mg.name AS channel_name,
              recent.workgroup_id, recent.thread_active,
              COALESCE(s.thread_id, mg.platform_id) AS thread_ref,
              t.title AS thread_title, ${SCOPE_NAME_SQL} AS scope_name, NULL AS anchor, NULL AS starter_id
         FROM recent
        CROSS JOIN messaging_groups mg ON mg.platform_id = recent.platform_id ${ownDmGroupsOnly}
        CROSS JOIN sessions s ON s.messaging_group_id = mg.id AND s.thread_id IS recent.thread_id ${deskWiringFilter}
         JOIN agent_groups ag
           ON ag.id = s.agent_group_id AND ${SCOPE_ID_SQL} = recent.workgroup_id
         LEFT JOIN thread_titles t ON t.thread_id = s.thread_id
        UNION ALL
       SELECT s.id, s.agent_group_id, mg.id, ${ANCHOR_THREAD_SQL}, s.status, s.archived_at, a.created_at,
              s.container_status, s.last_outbound_at,
              NULL, NULL, mg.channel_type, mg.platform_id, mg.is_group, mg.name,
              ${SCOPE_ID_SQL}, a.created_at, ${ANCHOR_THREAD_SQL}, t.title, ${SCOPE_NAME_SQL}, a.thread_platform_id,
              a.starter_id
              ${ANCHORED_TASKS_SQL}
         LEFT JOIN thread_titles t ON t.thread_id = ${ANCHOR_THREAD_SQL}
     )
     SELECT pool.*, COALESCE(w.display_name, pool.scope_name) AS workgroup_name
       FROM pool
       ${matches}
       LEFT JOIN workgroups w ON w.id = pool.workgroup_id
      ORDER BY ${like ? 'named DESC,' : ''} thread_active DESC, pool.last_active DESC`,
    ...anchored.args,
    ...deskWiringArgs,
    since,
    ...onCall,
    ...platformIds,
    ...ownDmGroupsOnlyArgs,
    ...ownDmGroupsOnlyArgs,
    ...deskWiringArgs,
    ...(like ? [like, like, like] : []),
    ...(search?.agents ?? []).flatMap((agent) => [agent.agent_group_id, agent.messaging_group_id]),
    ...(search?.inMessages ?? []).flatMap((hit) => [hit.workgroupId, hit.threadRef]),
  );
}

function poolByThread(
  rows: ThreadRow[],
  wirings: Wiring[],
  userId: string,
  dms: OwnDms,
  wiringOwners?: ReadonlyMap<string, readonly string[]>,
): PooledThread[] {
  const wired = new Set(wirings.map(agentKey));
  const threads = new Map<string, PooledThread>();
  for (const row of rows) {
    const key = JSON.stringify([row.workgroup_id, row.thread_ref]);
    const thread = threads.get(key) ?? { rows: [], sessions: [] };
    threads.set(key, thread);
    thread.rows.push(row);
    if (!wired.has(agentKey(row))) continue;
    for (const listed of listedPlaces(row, userId, dms, wiringOwners)) {
      thread.sessions.push({ row, ...listed });
    }
  }
  return [...threads.values()].filter((thread) => thread.sessions.length > 0);
}

interface ListProgress {
  stage: string;
  enteredAt: number;
  msByStage: Record<string, number>;
}

function enterStage(progress: ListProgress, stage: string): void {
  const now = Date.now();
  progress.msByStage[progress.stage] = now - progress.enteredAt;
  progress.stage = stage;
  progress.enteredAt = now;
}

/** SQLite reads hold the event loop, so the timer only catches a wait on the network and the timings catch the rest. */
export async function listThreads(userId: string, filters: ThreadFilters, mayWalk: () => boolean): Promise<ThreadList> {
  const startedAt = Date.now();
  const platform = userPlatform(userId);
  const progress: ListProgress = { stage: 'access', enteredAt: startedAt, msByStage: {} };
  const slow = setTimeout(
    () => log.warn('Mobile: thread list is slow', { stage: progress.stage, platform }),
    SLOW_LIST_MS,
  );
  try {
    return await buildList(userId, filters, mayWalk, progress);
  } finally {
    clearTimeout(slow);
    enterStage(progress, 'done');
    const ms = Date.now() - startedAt;
    if (ms >= SLOW_LIST_MS) log.warn('Mobile: thread list took too long', { ms, stages: progress.msByStage, platform });
  }
}

function searchGrant(userId: string): SearchGrant['channels'] | undefined {
  const grant = searchable.get(userId);
  return grant && Date.now() - grant.checkedAt < GRANT_TTL_MS ? grant.channels : undefined;
}

/**
 * Workgroups are tenants. A search reads the workgroup the chips select, or every workgroup this person can call in
 * under All, and inside each only the channels their last scheduled check passed. It never reads another tenant's
 * rows, so neither its cost nor what it starts depends on them, and with nothing to search there is no walk at all.
 */
function unionSearchThreadsFor(
  wiring: Wiring,
  userId: string,
  wiringOwners?: ReadonlyMap<string, readonly string[]>,
): { threadIds: string[] | undefined; anyUnchecked: boolean } {
  const viewers = wiringOwners?.get(agentKey(wiring)) ?? [userId];
  let anyUnchecked = false;
  let grantedAny = false;
  let allThreads = false;
  const merged = new Set<string>();
  for (const viewer of viewers) {
    const grant = searchGrant(viewer);
    if (!grant) {
      anyUnchecked = true;
      continue;
    }
    const list = grant.get(wiring.platform_id);
    if (!list) continue;
    grantedAny = true;
    if (list.length === 0) allThreads = true;
    else for (const tid of list) merged.add(tid);
  }
  return {
    threadIds: grantedAny ? (allThreads ? [] : [...merged]) : undefined,
    anyUnchecked,
  };
}

async function findInMessagesOf(
  userId: string,
  wirings: Wiring[],
  dms: OwnDms,
  text: string,
  since: string,
  mayWalk: () => boolean,
  includeAgents = false,
  wiringOwners?: ReadonlyMap<string, readonly string[]>,
): Promise<TextMatches> {
  if (!archiveSearchAvailable()) return { threads: [], cutShort: true };
  const match = archiveTextMatch(text);
  if (!match) return NO_TEXT_MATCHES;
  let unchecked = false;
  const scopes = wirings.flatMap((wiring) => {
    if (dms.has(wiring.messaging_group_id)) {
      return [
        {
          tenantKey: archiveTenantKey(wiring.tenant_workgroup_id, wiring.agent_group_id),
          workgroupId: wiring.workgroup_id,
          platformId: wiring.platform_id,
          threadIds: [] as string[],
        },
      ];
    }
    const { threadIds, anyUnchecked } = unionSearchThreadsFor(wiring, userId, wiringOwners);
    if (anyUnchecked) unchecked = true;
    return threadIds
      ? [
          {
            tenantKey: archiveTenantKey(wiring.tenant_workgroup_id, wiring.agent_group_id),
            workgroupId: wiring.workgroup_id,
            platformId: wiring.platform_id,
            threadIds,
          },
        ]
      : [];
  });
  if (scopes.length === 0) return unchecked ? { threads: [], cutShort: true } : NO_TEXT_MATCHES;
  if (!mayWalk()) return { threads: [], cutShort: true };
  const found = await findInMessages({
    archivePath: ARCHIVE_PATH,
    match,
    since,
    scopes,
    maxThreads: TEXT_MATCHED_THREADS,
    ...(includeAgents ? { includeAgents: true } : {}),
  });
  return unchecked ? { ...found, cutShort: true } : found;
}

/**
 * A task's anchor post is archived at its channel's top level, where the archive's search finds it, so the thread it
 * started is matched here by those words. Like that search, only in a channel the person's last scheduled check passed
 * (a hit starts a visibility check a miss would not) and only a post its index files under the wiring's tenant.
 */
function anchorPostsSaying(
  wirings: Wiring[],
  text: string,
  anchors: TaskAnchor[],
  userId: string,
  wiringOwners?: ReadonlyMap<string, readonly string[]>,
): ThreadHit[] {
  const wanted = text.toLowerCase();
  const candidates = anchors
    .flatMap(({ agentGroupId, channelType, platformId, threadPlatformId, starterId }) => {
      const wiring = wirings.find(
        (w) => w.agent_group_id === agentGroupId && w.channel_type === channelType && w.platform_id === platformId,
      );
      if (!wiring || !starterId) return [];
      const viewers = wiringOwners?.get(agentKey(wiring)) ?? [userId];
      if (!viewers.some((viewer) => searchGrant(viewer)?.has(platformId))) return [];
      const tenantKey = archiveTenantKey(wiring.tenant_workgroup_id, wiring.agent_group_id);
      const threadRef = anchorThreadId({ platformId, threadPlatformId });
      return [
        { starterId, tenantKey, hit: { workgroupId: wiring.workgroup_id, threadRef, agentGroupId, channelType } },
      ];
    })
    .slice(0, TEXT_MATCHED_THREADS);
  const byTenant = new Map<string, string[]>();
  for (const { starterId, tenantKey } of candidates)
    byTenant.set(tenantKey, [...(byTenant.get(tenantKey) ?? []), starterId]);
  const placed = new Set([...byTenant].flatMap(([tenantKey, ids]) => [...rowsInTenant(ids, tenantKey)]));
  return candidates.flatMap(({ starterId, hit }) => {
    if (!placed.has(starterId)) return [];
    const lines = starterLines(starterId);
    const said = [lines.join('\n'), lines.join(' ')].map((words) => words.toLowerCase());
    return said.some((words) => words.includes(wanted)) ? [hit] : [];
  });
}

async function summarizeDesk(
  thread: PooledThread,
  nameOf: AgentNames,
  channelNameOf: ChannelNamer,
  ownIdentities: ReadonlySet<string>,
): Promise<DeskPoolThread> {
  return (await summarizeBase(thread, nameOf, channelNameOf, true, ownIdentities)).base;
}

async function resolveVisiblePool(
  userId: string,
  filters: ThreadFilters,
  mayWalk: () => boolean,
  progress: ListProgress,
  includeNonVoice: boolean,
): Promise<{
  visible: PooledThread[];
  workgroups: ThreadList['workgroups'];
  channels: Channel[];
  nameOf: AgentNames;
  channelNameOf: ChannelNamer;
  cutShort: boolean;
  pending: number;
}> {
  let accounts: string[];
  let baseWirings: Wiring[];
  let wiringOwners: Map<string, string[]> | undefined;
  let dms: OwnDms;
  let ownDmWirings: Wiring[];
  let userIdentities: string[];
  if (includeNonVoice) {
    const scope = await deskLinkedScope(userId);
    accounts = scope.accounts;
    baseWirings = scope.baseWirings;
    wiringOwners = scope.wiringOwners;
    dms = scope.dms;
    ownDmWirings = scope.ownDmWirings;
    userIdentities = scope.allIdentities;
  } else {
    accounts = [userId];
    baseWirings = await callableWirings(userId);
    dms = await ownDms(userId);
    ownDmWirings = await dmWirings(dms);
    userIdentities = [];
  }
  const allWirings = [...baseWirings, ...ownDmWirings];
  const nameOf = agentNames();
  const channels = () => channelsOf(baseWirings, ownDmWirings, userId, nameOf, accounts, wiringOwners);
  const workgroups = workgroupsOf(allWirings);
  const channelNameOf = linkedChannelNamer(accounts);
  const wirings = allWirings.filter(
    ({ workgroup_id, platform_id }) =>
      (!filters.workgroup || workgroup_id === filters.workgroup) &&
      (!filters.channel || opaqueKey(workgroup_id, platform_id) === filters.channel),
  );
  if (wirings.length === 0) {
    return { visible: [], workgroups, channels: await channels(), nameOf, channelNameOf, cutShort: false, pending: 0 };
  }

  const text = capped(filters.q?.trim() ?? '', QUERY_MAX_CHARS);
  const { windowMs, limit } = text ? SEARCH : BROWSE;
  const sinceMs = Date.now() - windowMs;
  const since = new Date(sinceMs).toISOString();
  if (text) enterStage(progress, 'text');
  const { threads: inArchive, cutShort } = text
    ? await findInMessagesOf(userId, wirings, dms, text, since, mayWalk, includeNonVoice, wiringOwners)
    : NO_TEXT_MATCHES;
  const userIdentitySet = new Set(userIdentities);
  const pendingRows = includeNonVoice ? await loadPendingApprovals() : [];
  const keepAnchor = includeNonVoice ? anchorApprovalMatcher(wirings, pendingRows, userIdentitySet) : undefined;
  const anchors = await taskAnchorsIn([...new Set(wirings.map((wiring) => wiring.platform_id))], since, keepAnchor);
  const inMessages = text
    ? [...inArchive, ...anchorPostsSaying(wirings, text, anchors, userId, wiringOwners)]
    : inArchive;
  const search = text ? { text, agents: await agentsNamed(wirings, text, nameOf), inMessages } : null;
  const onCall = new Set(occupiedCallSessions());
  const pinnedApprovals = includeNonVoice
    ? await approvalPinnedSessions(wirings, pendingRows, userIdentitySet)
    : new Set<string>();
  const pinnedForQuery = includeNonVoice ? new Set([...onCall, ...pinnedApprovals]) : onCall;
  enterStage(progress, 'rows');
  const rows = await threadRows(wirings, since, search, pinnedForQuery, dms, anchors, includeNonVoice);
  const pooledRaw = poolByThread(rows, wirings, userId, dms, wiringOwners);
  if (!includeNonVoice) {
    const pooled = pooledRaw.sort(
      (a, b) => Number(b.rows.some((r) => onCall.has(r.id))) - Number(a.rows.some((r) => onCall.has(r.id))),
    );
    enterStage(progress, 'visibility');
    const { kept, pending } = await keepVisible(pooled, limit);
    enterStage(progress, 'summaries');
    return { visible: kept, workgroups, channels: await channels(), nameOf, channelNameOf, cutShort, pending };
  }

  const textLower = text.toLowerCase();
  const matchedAgentKeys = new Set((search?.agents ?? []).map(agentKey));
  const matchedMessageWirings = new Set(
    inMessages
      .filter(
        (hit): hit is ThreadHit & { agentGroupId: string; channelType: string } =>
          typeof hit.agentGroupId === 'string' && typeof hit.channelType === 'string',
      )
      .map((hit) => JSON.stringify([hit.workgroupId, hit.threadRef, hit.agentGroupId, hit.channelType])),
  );
  interface DeskRankKey {
    named: boolean;
    urgent: boolean;
    lastActiveMs: number;
    threadKey: string;
  }
  const compareDeskRank = (a: DeskRankKey, b: DeskRankKey): number =>
    Number(b.named) - Number(a.named) ||
    Number(b.urgent) - Number(a.urgent) ||
    b.lastActiveMs - a.lastActiveMs ||
    (a.threadKey < b.threadKey ? -1 : a.threadKey > b.threadKey ? 1 : 0);
  const evaluateDeskRows = (subset: ThreadRow[]): DeskRankKey | null => {
    if (subset.length === 0) return null;
    const threadMeta = {
      platformId: subset[0].platform_id,
      threadId: subset[0].thread_id,
      sessionIds: new Set(subset.map((r) => r.id)),
      wirings: new Set(subset.map((r) => sourceWiringKey(r.agent_group_id, r.channel_type))),
    };
    const hasVisibleApproval = pendingRows.some((ap) => isApprovalVisibleOnThread(ap, threadMeta, userIdentitySet));
    const hasLiveCall = subset.some((row) => onCall.has(row.id));
    const lastActiveMs = subset.reduce((best, row) => Math.max(best, parseUtcTimestampMs(row.last_active) ?? 0), 0);
    if (!hasVisibleApproval && !hasLiveCall && lastActiveMs < sinceMs) return null;
    let matchedByName = false;
    if (text) {
      matchedByName =
        subset.some((row) => matchedAgentKeys.has(agentKey(row))) ||
        subset.some((row) => {
          const channel = row.channel_name ? `#${row.channel_name.replace(/^#+/, '')}` : '';
          return (
            (row.title ?? '').toLowerCase().includes(textLower) ||
            (row.thread_title ?? '').toLowerCase().includes(textLower) ||
            channel.toLowerCase().includes(textLower)
          );
        });
      const matchedByArchive = subset.some((row) =>
        matchedMessageWirings.has(
          JSON.stringify([row.workgroup_id, row.thread_ref, row.agent_group_id, row.channel_type]),
        ),
      );
      if (!matchedByName && !matchedByArchive) return null;
    }
    return {
      named: matchedByName,
      urgent: hasLiveCall || hasVisibleApproval,
      lastActiveMs,
      threadKey: opaqueKey(subset[0].workgroup_id, subset[0].thread_ref),
    };
  };

  const upperBounds = new Map<PooledThread, DeskRankKey>();
  const candidates: PooledThread[] = [];
  for (const thread of pooledRaw) {
    const bound = evaluateDeskRows(thread.sessions.map(({ row }) => row));
    if (!bound) continue;
    upperBounds.set(thread, bound);
    candidates.push(thread);
  }
  candidates.sort((a, b) => compareDeskRank(upperBounds.get(a)!, upperBounds.get(b)!));

  enterStage(progress, 'visibility');
  const { kept, pending } = await keepVisible(candidates, limit, {
    upperBound: (thread) => upperBounds.get(thread)!,
    visibleKey: (_thread, surviving) => evaluateDeskRows(surviving.map(({ row }) => row)),
    compare: compareDeskRank,
  });
  enterStage(progress, 'summaries');
  return { visible: kept, workgroups, channels: await channels(), nameOf, channelNameOf, cutShort, pending };
}

async function buildList(
  userId: string,
  filters: ThreadFilters,
  mayWalk: () => boolean,
  progress: ListProgress,
): Promise<ThreadList> {
  const { visible, workgroups, channels, nameOf, channelNameOf, cutShort, pending } = await resolveVisiblePool(
    userId,
    filters,
    mayWalk,
    progress,
    false,
  );
  return {
    threads: await Promise.all(visible.map((thread) => summarize(thread, nameOf, channelNameOf))),
    workgroups,
    channels,
    ...(cutShort ? { textCutShort: true } : {}),
    ...(pending > 0 ? { pending } : {}),
  };
}

export async function listDeskPool(
  userId: string,
  filters: ThreadFilters,
  mayWalk: () => boolean,
): Promise<DeskPoolResult> {
  const progress: ListProgress = { stage: 'access', enteredAt: Date.now(), msByStage: {} };
  const [{ visible, workgroups, channels, nameOf, channelNameOf, cutShort }, ownIdentityList] = await Promise.all([
    resolveVisiblePool(userId, filters, mayWalk, progress, true),
    identitiesOf(userId),
  ]);
  const ownIdentities = new Set(ownIdentityList);
  return {
    threads: await Promise.all(visible.map((thread) => summarizeDesk(thread, nameOf, channelNameOf, ownIdentities))),
    workgroups,
    channels,
    ...(cutShort ? { textCutShort: true } : {}),
  };
}

async function lastActivePerWiring(wirings: Wiring[]): Promise<Map<string, string>> {
  const channels = [...new Set(wirings.map((wiring) => wiring.messaging_group_id))];
  const rows = await getDb().all<AgentInChannel & { last_active: string }>(
    `SELECT agent_group_id, messaging_group_id, MAX(last_active) AS last_active
       FROM sessions
      WHERE last_active IS NOT NULL AND messaging_group_id IN (${channels.map(() => '?').join(', ')})
      GROUP BY agent_group_id, messaging_group_id`,
    ...channels,
  );
  return new Map(rows.map((row) => [agentKey(row), row.last_active]));
}

export async function listPlaces(userId: string): Promise<{ places: Place[] }> {
  const wirings = (await callableWirings(userId)).filter(repliesReachThread);
  if (wirings.length === 0) return { places: [] };
  const lastActive = await lastActivePerWiring(wirings);
  const activityMs = (wiring: Wiring) => parseUtcTimestampMs(lastActive.get(agentKey(wiring))) ?? 0;
  const ranked = [...wirings]
    .sort((a, b) => activityMs(b) - activityMs(a))
    .flatMap((row) => {
      const place = ownPlace(row, null, userId);
      return place ? [{ sessions: [{ row, place, viewerUserId: userId }] }] : [];
    });
  const { kept: visible } = await keepVisible(ranked, PLACES_LIMIT);
  const nameOf = agentNames();
  const channelNameOf = channelNamer(userId);
  return {
    places: await Promise.all(
      visible.map(async ({ sessions: [{ row, place }] }) => ({
        channelKey: opaqueKey(row.workgroup_id, row.platform_id),
        agentGroupId: row.agent_group_id,
        agentName: await nameOf(row),
        avatarUrl: await botAvatar(row.channel_type),
        messagingGroupId: row.messaging_group_id,
        platform: place.platform,
        channelName: channelNameOf(row),
        workgroupName: row.workgroup_name || row.workgroup_id,
        lastActiveAt: lastActive.get(agentKey(row)) ?? null,
      })),
    ),
  };
}

/** The id this person may reach this agent as here, once `seen` says it can see the place. */
async function callerIn(
  mg: MessagingGroup,
  agentGroupId: string,
  place: CallPlace,
  pairedId: string,
  seen: Seen,
  enforceOwnerOnly = false,
): Promise<string | null> {
  if (!(await getMessagingGroupAgentByPair(mg.id, agentGroupId))) return null;
  const identities = await identitiesOf(pairedId);
  const here = identities.filter((id) => id.startsWith(`${mg.channel_type}:`));
  const userId = await withCentralSync(
    () => [...here, ...identities].find((id) => mayCall(id, agentGroupId)),
    'mobile thread access',
  );
  if (!userId) return null;
  if (enforceOwnerOnly && (await ownerOnlyAdmission(userId, agentGroupId, mg.channel_type)) === 'refuse') return null;
  return (await seen(place, mg.channel_type, userId)) ? userId : null;
}

interface UsableSession {
  sessionId: string;
  agentGroupId: string;
  /** The id a message typed in this channel would carry, if that one has access. */
  userId: string;
}

/** A call in a task's thread, which a task session cannot hold: it goes to the session a reply there would wake. */
export interface TaskThreadCall {
  agentGroupId: string;
  userId: string;
  mg: MessagingGroup;
  threadId: string;
}

async function boundTo(
  session: Session,
  threadId: string | null,
  keepAnchor?: (anchor: TaskAnchor) => boolean,
): Promise<{ mg: MessagingGroup; facts: SessionFacts } | null> {
  if (session.messaging_group_id) {
    const mg = await getMessagingGroup(session.messaging_group_id);
    return mg ? { mg, facts: session } : null;
  }
  if (!threadId || !isTaskThread(session.thread_id)) return null;
  const anchor = (await taskAnchorsOf(session.id, keepAnchor)).find((a) => anchorThreadId(a) === threadId);
  const mg =
    anchor &&
    (await getDb().get<MessagingGroup>(
      `SELECT mg.* FROM messaging_groups mg
         JOIN messaging_group_agents mga ON mga.messaging_group_id = mg.id AND mga.agent_group_id = ?
        WHERE mg.channel_type = ? AND mg.platform_id = ?`,
      session.agent_group_id,
      anchor.channelType,
      anchor.platformId,
    ));
  return mg ? { mg, facts: { ...session, thread_id: threadId } } : null;
}

async function usableBound(
  sessionId: string,
  pairedId: string,
  seen: Seen,
  threadId: string | null,
  enforceOwnerOnly = false,
  keepAnchor?: (anchor: TaskAnchor) => boolean,
): Promise<{ usable: UsableSession; mg: MessagingGroup } | null> {
  const session = await getSession(sessionId);
  const bound = session ? await boundTo(session, threadId, keepAnchor) : null;
  const place = bound ? usablePlace(bound.facts, bound.mg, pairedId) : null;
  if (!session || !bound || !place) return null;
  const agentGroupId = session.agent_group_id;
  const userId = await callerIn(bound.mg, agentGroupId, place, pairedId, seen, enforceOwnerOnly);
  return userId ? { usable: { sessionId, agentGroupId, userId }, mg: bound.mg } : null;
}

/**
 * Null unless this person can use the session right now, asked of the platform. `userId` is who they join as. A list
 * row offers a task's thread by its session and anchor, since one task session posts many threads.
 */
export async function threadForCall(id: string, pairedId: string): Promise<UsableSession | TaskThreadCall | null> {
  const [sessionId, encoded, ...rest] = id.split(TASK_CALL_SEPARATOR);
  if (encoded === undefined) return (await usableBound(sessionId, pairedId, seenNow, null))?.usable ?? null;
  const threadId = Buffer.from(encoded, 'base64url').toString();
  const anchored = rest.length === 0 && (await taskAnchorsOf(sessionId)).some((a) => anchorThreadId(a) === threadId);
  if (!anchored) return null;
  const bound = await usableBound(sessionId, pairedId, seenNow, threadId);
  return bound && { agentGroupId: bound.usable.agentGroupId, userId: bound.usable.userId, mg: bound.mg, threadId };
}

export async function dmForCall(
  sessionId: string,
  pairedId: string,
): Promise<{ sessionId: string; agentGroupId: string; userId: string } | null> {
  const session = await getSession(sessionId);
  if (!session?.messaging_group_id || !usableSession(session)) return null;
  const dm = (await ownDms(pairedId)).get(session.messaging_group_id);
  if (!dm || !(await getMessagingGroupAgentByPair(session.messaging_group_id, session.agent_group_id))) return null;
  return { sessionId, agentGroupId: session.agent_group_id, userId: dm.userId };
}

/**
 * As `threadForCall`, for reading or replying, which may go by the list's own fresh answer. A task session is read in
 * the thread its anchor started, which `threadId` names.
 */
export async function threadForReply(
  sessionId: string,
  pairedId: string,
  reads: DiscordReads,
  threadId: string | null = null,
  opts: { enforceOwnerOnly?: boolean; freshVisibility?: boolean; keepAnchor?: (anchor: TaskAnchor) => boolean } = {},
): Promise<UsableSession | null> {
  const seen = opts.freshVisibility ? seenNow : seenRecently(reads);
  return (
    (await usableBound(sessionId, pairedId, seen, threadId, opts.enforceOwnerOnly ?? false, opts.keepAnchor))?.usable ??
    null
  );
}

export interface ThreadToRead {
  platformId: string;
  threadId: string | null;
  /**
   * Every agent this person can call there, or every one in their own DM, each with its session and the channel type
   * its copies are archived under.
   */
  agents: {
    sessionId: string;
    agentGroupId: string;
    channelType: string;
    name: string;
    /** The specific paired or linked account that granted visibility to this session. */
    viewerUserId?: string;
  }[];
  /** The person's own DM, where a task's post stays in the conversation. */
  dm: boolean;
  /** The post a task's thread grew from, which delivery archived at the channel's top level. */
  starter: { id: string; agentGroupId: string; sentAt: string } | null;
  /** The archive ids of the channel's top-level posts that open listed task threads, which show there instead. */
  taskThreadStarters: string[];
}

interface KeyedSession extends AgentInChannel, SessionFacts, ChannelFacts {
  id: string;
  is_group: number;
  workgroup_id: string;
  anchor: string | null;
  starter_id: string | null;
}

/**
 * The thread behind a list row's key, or null unless the person can read it now: their own DM, or a thread where a
 * reply would be accepted. Each agent there is tried as `threadForReply` tries it, freshest first, until one passes. One
 * that passes proves the person can see the thread, so the agents it reads from need no check of their own.
 */
export async function threadToRead(
  threadKey: string,
  pairedId: string,
  reads: DiscordReads = new Map(),
  opts: { includeNonVoice?: boolean; freshVisibility?: boolean; includeLinked?: boolean } = {},
): Promise<ThreadToRead | null> {
  const includeLinked = opts.includeLinked ?? Boolean(opts.includeNonVoice);
  let baseWirings: Wiring[];
  let wiringOwners: Map<string, string[]> | undefined;
  let dms: OwnDms;
  let ownDmWirings: Wiring[];
  let userIdentities: string[];
  if (opts.includeNonVoice && includeLinked) {
    const scope = await deskLinkedScope(pairedId);
    baseWirings = scope.baseWirings;
    wiringOwners = scope.wiringOwners;
    dms = scope.dms;
    ownDmWirings = scope.ownDmWirings;
    userIdentities = scope.allIdentities;
  } else if (opts.includeNonVoice) {
    const [ownBase, ownAccountDms, ownIdentities] = await Promise.all([
      accessibleWirings(pairedId, true),
      ownDms(pairedId),
      identitiesOf(pairedId),
    ]);
    baseWirings = ownBase;
    dms = ownAccountDms;
    ownDmWirings = await filterDeskDmWirings(await dmWirings(dms), ownIdentities);
    userIdentities = ownIdentities;
  } else {
    baseWirings = await callableWirings(pairedId);
    dms = await ownDms(pairedId);
    ownDmWirings = await dmWirings(dms);
    userIdentities = [];
  }
  const wirings = [...baseWirings, ...ownDmWirings];
  if (wirings.length === 0) return null;
  const wired = new Set(wirings.map(agentKey));
  const channels = [...new Set(wirings.map((wiring) => wiring.messaging_group_id))];
  const inChannels = channels.map(() => '?').join(', ');
  const keepAnchor = opts.includeNonVoice
    ? anchorApprovalMatcher(wirings, await loadPendingApprovals(), new Set(userIdentities))
    : undefined;
  const taskAnchors = await taskAnchorsIn(
    [...new Set(wirings.map((wiring) => wiring.platform_id))],
    new Date(Date.now() - SEARCH.windowMs).toISOString(),
    keepAnchor,
  );
  const anchors = anchorsTable(taskAnchors);
  const sessions = await getDb().all<KeyedSession>(
    `WITH ${anchors.sql}
     SELECT s.id AS id, s.agent_group_id, s.messaging_group_id, s.thread_id, s.status, s.archived_at,
            mg.channel_type, mg.platform_id, mg.is_group, ${SCOPE_ID_SQL} AS workgroup_id, NULL AS anchor, NULL AS starter_id,
            s.last_active AS last_active
       FROM sessions s
       JOIN messaging_groups mg ON mg.id = s.messaging_group_id
       JOIN agent_groups ag ON ag.id = s.agent_group_id
      WHERE s.messaging_group_id IN (${inChannels})
        AND s.status = 'active' AND s.archived_at IS NULL
      UNION ALL
     SELECT s.id, s.agent_group_id, mg.id, ${ANCHOR_THREAD_SQL}, s.status, s.archived_at,
            mg.channel_type, mg.platform_id, mg.is_group, ${SCOPE_ID_SQL}, a.thread_platform_id, a.starter_id, s.last_active
            ${ANCHORED_TASKS_SQL}
      WHERE mg.id IN (${inChannels})
      ORDER BY last_active DESC, id`,
    ...anchors.args,
    ...channels,
    ...channels,
  );
  const freshest = new Map<string, Checkable<KeyedSession>[]>();
  let anchored: KeyedSession | undefined;
  for (const row of sessions) {
    if (!wired.has(agentKey(row))) continue;
    if (opaqueKey(row.workgroup_id, row.thread_id ?? row.platform_id) !== threadKey) continue;
    anchored ??= row.anchor === null ? undefined : row;
    const dedupeKey = opts.includeNonVoice ? agentKey(row) : row.agent_group_id;
    if (freshest.has(dedupeKey)) continue;
    const listed = listedPlaces(row, pairedId, dms, wiringOwners);
    if (listed.length > 0) {
      freshest.set(
        dedupeKey,
        listed.map((item) => ({ row, ...item })),
      );
    }
  }
  const buildResult = async (
    primary: Checkable<KeyedSession>,
    agents: Checkable<KeyedSession>[],
  ): Promise<ThreadToRead> => {
    const survivingAnchors = agents.find(({ row }) => row.anchor !== null)?.row;
    const anchorRow = opts.includeNonVoice ? survivingAnchors : anchored;
    const nameOf = agentNames();
    const starter = anchorRow?.starter_id ? threadMessageById(anchorRow.starter_id) : null;
    return {
      platformId: primary.row.platform_id,
      threadId: primary.row.thread_id,
      dm: 'dm' in primary.place,
      starter:
        anchorRow && starter
          ? { id: starter.id, agentGroupId: anchorRow.agent_group_id, sentAt: starter.sentAt }
          : null,
      taskThreadStarters: taskAnchors.flatMap(({ platformId, starterId }) =>
        platformId === primary.row.platform_id && starterId ? [starterId] : [],
      ),
      agents: await Promise.all(
        agents.map(async ({ row: agent, viewerUserId }) => ({
          sessionId: agent.id,
          agentGroupId: agent.agent_group_id,
          channelType: agent.channel_type,
          name: await nameOf(agent),
          viewerUserId,
        })),
      ),
    };
  };

  if (opts.includeNonVoice) {
    const surviving: Checkable<KeyedSession>[] = [];
    for (const candidates of freshest.values()) {
      for (const candidate of candidates) {
        const { row, place, viewerUserId } = candidate;
        if ('dm' in place) {
          surviving.push(candidate);
          break;
        }
        if (
          await threadForReply(row.id, viewerUserId, reads, row.thread_id, {
            enforceOwnerOnly: true,
            freshVisibility: Boolean(opts.freshVisibility),
            keepAnchor,
          })
        ) {
          surviving.push(candidate);
          break;
        }
      }
    }
    if (surviving.length === 0) return null;
    return buildResult(surviving[0], surviving);
  }

  const agents = [...freshest.values()].map((list) => list[0]);
  for (const candidate of agents) {
    const { row, place } = candidate;
    if (!('dm' in place) && !(await threadForReply(row.id, pairedId, reads, row.thread_id))) continue;
    return buildResult(candidate, agents);
  }
  return null;
}

interface NewCallChannel {
  mg: MessagingGroup;
  agentGroupId: string;
  userId: string;
}

export async function channelForNewCall(
  agentGroupId: string,
  messagingGroupId: string,
  pairedId: string,
): Promise<NewCallChannel | null> {
  const mg = await getMessagingGroup(messagingGroupId);
  const place = mg ? ownPlace(mg, null, pairedId) : null;
  const wiring = mg && (await getMessagingGroupAgentByPair(mg.id, agentGroupId));
  if (!mg || !place || !wiring || !repliesReachThread({ ...mg, ...wiring })) return null;
  const userId = await callerIn(mg, agentGroupId, place, pairedId, seenNow);
  return userId ? { mg, agentGroupId, userId } : null;
}

export const CHANNEL_NOT_AVAILABLE = 'That channel is not available.';

type NewCall =
  | { url: string; agentName: string; joined: boolean; expiresAt: string }
  | { status: number; error: string };

const OPEN_THREAD_REFUSAL: Record<OpenThreadError, { status: number; error: string }> = {
  agent_not_wired_to_channel: { status: 404, error: CHANNEL_NOT_AVAILABLE },
  replies_miss_thread: { status: 409, error: 'Calls in this channel start from the channel.' },
  channel_cannot_open_threads: { status: 409, error: 'This channel cannot open threads.' },
  thread_create_failed: { status: 503, error: 'The thread could not be posted. Try again in a minute.' },
};

/** The call is the conversation, so no task or message is written here: the agent wakes when someone speaks to it. */
export async function openThreadForCall({ mg, agentGroupId, userId }: NewCallChannel): Promise<NewCall> {
  const who = neutralizeMentions((await getUser(userId))?.display_name || 'Someone');
  const agent = await agentNames()({ agent_group_id: agentGroupId, messaging_group_id: mg.id });
  const title = `Call with ${agent}`;
  const firstMessage = `${who} opened this thread for a call with ${agent}.`;
  const opened = await openThreadFor(
    agentGroupId,
    mg.id,
    `${CALL_NOTICE_MARK} ${who} opened a call with ${agent}. It continues in this thread.`,
    title,
    firstMessage,
  );
  if ('error' in opened) return OPEN_THREAD_REFUSAL[opened.error];
  try {
    const session = await threadSessionForCall(agentGroupId, mg.id, opened.threadId);
    await insertAutoThreadTitle(opened.threadId, mg.channel_type, firstMessage, opened.title);
    return await startOrJoinGroupCallAs({ sessionId: session.id, agentGroupId }, userId);
  } catch (err) {
    log.warn('Mobile: a new thread was posted but its call did not start', {
      agentGroupId,
      messagingGroupId: mg.id,
      threadId: opened.threadId,
      err,
    });
    const left = 'The thread stays in the channel, but the call did not start.';
    return err instanceof VoiceCallRefused
      ? { status: 409, error: `${left} ${err.message}` }
      : { status: 503, error: left };
  }
}

/** The call is the agent's engagement, so the session is engaged as it opens. */
async function threadSessionForCall(agentGroupId: string, mgId: string, threadId: string): Promise<Session> {
  const session = await threadSession(agentGroupId, mgId, threadId);
  await markSessionEngaged(session.id);
  return session;
}

export async function callInTaskThread({
  agentGroupId,
  userId,
  mg,
  threadId,
}: TaskThreadCall): Promise<Exclude<NewCall, { error: string }>> {
  const wiring = await getMessagingGroupAgentByPair(mg.id, agentGroupId);
  if (!wiring || !repliesReachThread({ ...mg, ...wiring }))
    throw new VoiceCallRefused('Calls in this channel start from the channel.');
  if (!(await findSessionForAgent(agentGroupId, mg.id, threadId))) refuseIfCallCannotOpen(agentGroupId);
  const session = await threadSessionForCall(agentGroupId, mg.id, threadId);
  return startOrJoinGroupCallAs({ sessionId: session.id, agentGroupId }, userId);
}
