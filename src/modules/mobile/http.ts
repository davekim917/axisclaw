import { randomUUID } from 'crypto';
import type { IncomingMessage, ServerResponse } from 'http';

import { log } from '../../log.js';
import { getUser } from '../permissions/db/users.js';
import { userPlatform, type DiscordReads } from '../voice-call/group/place.js';
import { refuseIfCallCannotOpen, startOrJoinDmCallAs, startOrJoinGroupCallAs } from '../voice-call/group/service.js';
import { BodyTooLarge, json, readBody, send } from '../voice-call/http.js';
import { VoiceCallRefused } from '../voice-call/service.js';
import { CONNECT_PAGE_CSP, connectPageHtml } from './connect-page.js';
import {
  listDesk,
  listDeskThreadArtifacts,
  readDeskArtifact,
  setDeskTriage,
  type DeskFilters,
  type DeskTriageState,
} from './desk.js';
import { DESK_PAGE } from './desk-page.js';
import { deleteDevice, findDeviceByKey, findDeviceBySendKey, type MobileDevice } from './devices.js';
import { discordReplyTarget, shownDiscordReplyTarget } from './discord-send.js';
import { PAIR_PAGE, REPLIES_PAGE } from './pair-page.js';
import { appHost, redeemCode } from './pairing.js';
import {
  MAX_REPLY_CHARS,
  redeemClaim,
  replyState,
  sendReply,
  startEnable,
  type Recipient,
  type ReplyTarget,
} from './reply.js';
import {
  CALLBACK_PATH,
  enablesByLink,
  finishConnect,
  NOT_AVAILABLE,
  slackReplyTarget,
  startConnect,
} from './slack-send.js';
import { readThreadMessages } from './thread-messages.js';
import { DAY_MS, MINUTE_MS, overLimit, SEND_LIMITS, type Limit } from './limits.js';
import { discardFiles, MAX_FILES_PER_REPLY, receiveUpload, takeUploads, type ReplyFile } from './uploads.js';
import {
  callInTaskThread,
  CHANNEL_NOT_AVAILABLE,
  channelForNewCall,
  dmForCall,
  listPlaces,
  listThreads,
  openThreadForCall,
  threadForCall,
  threadToRead,
  type ThreadToRead,
} from './threads.js';

const MAX_BODY_BYTES = 4096;
/** Room for the longest reply with every character escaped in JSON. */
const MAX_REPLY_BODY_BYTES = 32 * 1024;
const SEND_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const MAX_LABEL_CHARS = 64;
const CALL_PATH_RE = /^\/v1\/threads\/([^/]+)\/call$/;
const DM_CALL_PATH_RE = /^\/v1\/threads\/([^/]+)\/dm-call$/;
const MESSAGES_PATH_RE = /^\/v1\/threads\/([^/]+)\/messages$/;
const DESK_MESSAGES_PATH_RE = /^\/v1\/desk\/threads\/([^/]+)\/messages$/;
const DESK_TRIAGE_PATH_RE = /^\/v1\/desk\/threads\/([^/]+)\/triage$/;
const DESK_ARTIFACT_PATH_RE = /^\/v1\/desk\/threads\/([^/]+)\/artifacts\/([^/]+)$/;
const DESK_PAIRING_PATH_RE = /^\/v1\/desk\/pairings\/([^/]+)$/;
const DESK_READ_COOKIE = '__Host-nc_desk_r';
const DESK_SEND_COOKIE = '__Host-nc_desk_s';
const DESK_COOKIE_MAX_AGE_SECS = 30 * 24 * 60 * 60;
const DESK_COOKIE_RENEW_INTERVAL_SECS = 24 * 60 * 60;
const DESK_MAX_PAIRINGS = 8;
const DESK_TRIAGE_FIELDS = new Set(['state', 'untilAt', 'hours']);
const UNPRINTABLE_RE = /[\p{Cc}\p{Cf}]/gu;

/** Each request makes live platform checks and can hold one of the host's few call slots. */
const CALL_LIMITS: Limit[] = [{ max: 6, windowMs: MINUTE_MS }];
/** Each one posts in a channel as the bot, which nothing here can take back. */
const NEW_THREAD_LIMITS: Limit[] = [
  { max: 1, windowMs: MINUTE_MS },
  { max: 20, windowMs: DAY_MS },
];

/**
 * Each one takes a worker thread and holds up archive writes for a statement at a time. The app sends a list per 300 ms
 * pause in typing and one every 15 seconds, so someone typing steadily stays under this. Past it the list answers
 * without message text, which costs them nothing they can't get back on the next poll.
 */
const TEXT_WALK_LIMITS: Limit[] = [{ max: 60, windowMs: MINUTE_MS }];

/**
 * Each read asks the platform afresh, as a call does. The app's own pace while a thread is open leaves room to open a few
 * threads in a minute.
 */
const READ_LIMITS: Limit[] = [{ max: 30, windowMs: MINUTE_MS }];

/** Each one holds a sign-in open, or DMs the person a link, for ten minutes. */
const CONNECT_LIMITS: Limit[] = [
  { max: 3, windowMs: MINUTE_MS },
  { max: 20, windowMs: DAY_MS },
];

const recentCalls = new Map<string, number[]>();
/** Replies about to post and the files they carry, counted together. */
const recentSends = new Map<string, number[]>();
const recentConnects = new Map<string, number[]>();
const recentReads = new Map<string, number[]>();
const recentNewThreads = new Map<string, number[]>();
const recentTextWalks = new Map<string, number[]>();

export const isMobileHost = (host: string | undefined) => host?.toLowerCase() === appHost().toLowerCase();

/**
 * Read fresh on every request: revoking a device or removing its user takes effect on the next one. A send takes the
 * send key and everything else the read key, each found only in its own column.
 */
async function authenticate(
  req: IncomingMessage,
  purpose: 'read' | 'send' = 'read',
  keyOverride?: string,
): Promise<MobileDevice | null> {
  const key = keyOverride ?? /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
  const device = key ? await (purpose === 'send' ? findDeviceBySendKey : findDeviceByKey)(key) : undefined;
  return device && (await getUser(device.user_id)) ? device : null;
}

interface DeskReadCookieEntry {
  id: string;
  k: string;
}

interface DeskSendCookieEntry {
  id: string;
  s: string;
  e: number;
}

interface ParsedDeskSendCookie {
  entries: DeskSendCookieEntry[];
  dropped: boolean;
}

interface ParsedDeskReadCookie {
  browserId: string | null;
  version: number;
  renewedAt: number | undefined;
  entries: DeskReadCookieEntry[];
}

const MAX_TRACKED_BROWSER_VERSIONS = 4096;
const pairingListVersions = new Map<string, number>();
let pairingMutationSeq = 0;

function recordPairingVersion(browserId: string, version: number): void {
  if (pairingListVersions.size >= MAX_TRACKED_BROWSER_VERSIONS && !pairingListVersions.has(browserId)) {
    const oldest = pairingListVersions.keys().next().value;
    if (oldest !== undefined) pairingListVersions.delete(oldest);
  }
  pairingListVersions.set(browserId, version);
}

function nowEpochSecs(): number {
  return Math.floor(Date.now() / 1000);
}

function isCookieVersionCurrent(cookie: ParsedDeskReadCookie): boolean {
  if (!cookie.browserId || cookie.version < 1) return false;
  const live = pairingListVersions.get(cookie.browserId);
  return live === undefined || cookie.version >= live;
}

function parseReadEntryList(raw: unknown): DeskReadCookieEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (e): e is DeskReadCookieEntry =>
        Boolean(e) &&
        typeof e === 'object' &&
        typeof (e as DeskReadCookieEntry).id === 'string' &&
        typeof (e as DeskReadCookieEntry).k === 'string',
    )
    .map((e) => ({ id: e.id, k: e.k }))
    .slice(0, DESK_MAX_PAIRINGS);
}

function readCookieValue(req: IncomingMessage, name: string): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

function parseDeskReadCookie(req: IncomingMessage): ParsedDeskReadCookie {
  const raw = readCookieValue(req, DESK_READ_COOKIE);
  if (!raw) return { browserId: null, version: 0, renewedAt: undefined, entries: [] };
  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(raw));
    if (Array.isArray(parsed)) {
      const legacyRenewed = parsed
        .map((e) => (e && typeof e === 'object' ? (e as { r?: unknown }).r : undefined))
        .find((r): r is number => typeof r === 'number' && Number.isFinite(r) && r > 0);
      return {
        browserId: null,
        version: 0,
        renewedAt: legacyRenewed !== undefined ? Math.floor(legacyRenewed) : undefined,
        entries: parseReadEntryList(parsed),
      };
    }
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as { b?: unknown; v?: unknown; r?: unknown; p?: unknown };
      return {
        browserId: typeof obj.b === 'string' && obj.b.length > 0 ? obj.b : null,
        version: typeof obj.v === 'number' && Number.isInteger(obj.v) && obj.v >= 0 ? obj.v : 0,
        renewedAt: typeof obj.r === 'number' && Number.isFinite(obj.r) && obj.r > 0 ? Math.floor(obj.r) : undefined,
        entries: parseReadEntryList(obj.p),
      };
    }
    return { browserId: null, version: 0, renewedAt: undefined, entries: [] };
  } catch {
    return { browserId: null, version: 0, renewedAt: undefined, entries: [] };
  }
}

function parseDeskSendCookieState(req: IncomingMessage, nowSec = nowEpochSecs()): ParsedDeskSendCookie {
  const raw = readCookieValue(req, DESK_SEND_COOKIE);
  if (!raw) return { entries: [], dropped: false };
  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(raw));
    if (!Array.isArray(parsed)) return { entries: [], dropped: true };
    const valid = parsed
      .filter((e): e is DeskSendCookieEntry => {
        if (!e || typeof e !== 'object') return false;
        const row = e as { id?: unknown; s?: unknown; e?: unknown };
        if (typeof row.id !== 'string' || typeof row.s !== 'string') return false;
        return typeof row.e === 'number' && Number.isFinite(row.e) && row.e > nowSec;
      })
      .map((row) => ({ id: row.id, s: row.s, e: Math.floor(row.e) }));
    const entries = valid.slice(0, DESK_MAX_PAIRINGS);
    return { entries, dropped: entries.length !== parsed.length };
  } catch {
    return { entries: [], dropped: true };
  }
}

function parseDeskSendCookie(req: IncomingMessage, nowSec = nowEpochSecs()): DeskSendCookieEntry[] {
  return parseDeskSendCookieState(req, nowSec).entries;
}

function remainingCookieMaxAgeSecs(renewedAt: number | undefined, nowSec = nowEpochSecs()): number {
  if (renewedAt === undefined) return 0;
  return Math.max(0, Math.min(DESK_COOKIE_MAX_AGE_SECS, renewedAt + DESK_COOKIE_MAX_AGE_SECS - nowSec));
}

function formatPrunedDeskSendCookie(entries: DeskSendCookieEntry[], nowSec = nowEpochSecs()): string {
  if (entries.length === 0) return formatDeskCookie(DESK_SEND_COOKIE, []);
  const remaining = Math.min(
    DESK_COOKIE_MAX_AGE_SECS,
    Math.max(...entries.map((entry) => Math.max(0, entry.e - nowSec))),
  );
  return remaining > 0
    ? formatDeskCookie(DESK_SEND_COOKIE, entries, undefined, remaining)
    : formatDeskCookie(DESK_SEND_COOKIE, []);
}

function formatDeskCookie(
  name: string,
  entries: unknown[],
  meta?: { browserId: string; version: number; renewedAt: number },
  maxAgeOverride?: number,
): string {
  const maxAge = entries.length > 0 ? Math.max(0, Math.floor(maxAgeOverride ?? DESK_COOKIE_MAX_AGE_SECS)) : 0;
  const payload =
    entries.length > 0 ? (meta ? { b: meta.browserId, v: meta.version, r: meta.renewedAt, p: entries } : entries) : '';
  return `${name}=${payload ? encodeURIComponent(JSON.stringify(payload)) : ''}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
}

/**
 * Slides a versioned `__Host-nc_desk_r` cookie by 30 days at most once per 24h ONLY on `GET /desk` document page
 * loads, never on API polls. Legacy cookies without a browser id and version are never renewed (only a fresh pairing
 * issues a versioned cookie), and Set-Cookie is skipped whenever a pairing mutation superseded this cookie's version.
 */
async function maybeRenewDeskCookieOnPageLoad(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const expected = `https://${appHost().toLowerCase()}`;
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim().toLowerCase() : '';
  if (origin && origin !== expected) return;
  const fetchSite =
    typeof req.headers['sec-fetch-site'] === 'string' ? req.headers['sec-fetch-site'].trim().toLowerCase() : '';
  if (fetchSite === 'cross-site') return;

  const cookie = parseDeskReadCookie(req);
  if (cookie.entries.length === 0 || !cookie.browserId || cookie.version < 1) return;
  const nowSec = nowEpochSecs();
  if (cookie.renewedAt !== undefined && nowSec - cookie.renewedAt < DESK_COOKIE_RENEW_INTERVAL_SECS) return;
  if (!isCookieVersionCurrent(cookie)) return;

  const mutationSeqAtStart = pairingMutationSeq;
  const validEntries: DeskReadCookieEntry[] = [];
  for (const entry of cookie.entries) {
    const device = await authenticate(req, 'read', entry.k);
    if (device && device.id === entry.id) validEntries.push(entry);
  }
  if (validEntries.length === 0) return;
  if (pairingMutationSeq !== mutationSeqAtStart || !isCookieVersionCurrent(cookie)) return;

  const browserId = cookie.browserId;
  recordPairingVersion(browserId, cookie.version);
  appendSetCookie(
    res,
    formatDeskCookie(DESK_READ_COOKIE, validEntries, {
      browserId,
      version: cookie.version,
      renewedAt: nowSec,
    }),
  );
}

function appendSetCookie(res: ServerResponse, cookie: string): void {
  const existing = res.getHeader('set-cookie');
  if (!existing) res.setHeader('set-cookie', [cookie]);
  else if (Array.isArray(existing)) res.setHeader('set-cookie', [...existing.map(String), cookie]);
  else res.setHeader('set-cookie', [String(existing), cookie]);
}

const hasDeskCsrfHeader = (req: IncomingMessage) => req.headers['x-desk-request'] === '1';

function isDeskOriginAllowed(req: IncomingMessage): boolean {
  const expected = `https://${appHost().toLowerCase()}`;
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim().toLowerCase() : '';
  if (origin) return origin === expected;
  const fetchSite =
    typeof req.headers['sec-fetch-site'] === 'string' ? req.headers['sec-fetch-site'].trim().toLowerCase() : '';
  if (fetchSite) return fetchSite === 'same-origin';
  const referer = typeof req.headers.referer === 'string' ? req.headers.referer.trim() : '';
  if (referer) {
    try {
      return new URL(referer).origin.toLowerCase() === expected;
    } catch {
      return false;
    }
  }
  return false;
}

async function authenticateDesk(
  req: IncomingMessage,
  purpose: 'read' | 'send',
  url: URL,
  deviceIdOverride?: string,
): Promise<MobileDevice | 'csrf' | null> {
  if (/^Bearer \S+$/i.test(req.headers.authorization ?? '')) {
    return authenticate(req, purpose);
  }
  if (!hasDeskCsrfHeader(req)) return 'csrf';

  const method = req.method ?? 'GET';
  const headerDevice = typeof req.headers['x-desk-device'] === 'string' ? req.headers['x-desk-device'].trim() : '';
  const queryDevice = method === 'GET' ? (url.searchParams.get('device') ?? '').trim() : '';
  const wantedId = deviceIdOverride || headerDevice || queryDevice;

  if (purpose === 'send') {
    const entries = parseDeskSendCookie(req);
    const chosen = wantedId ? entries.find((e) => e.id === wantedId) : entries.length === 1 ? entries[0] : undefined;
    if (!chosen) return null;
    const device = await authenticate(req, 'send', chosen.s);
    return device && device.id === chosen.id ? device : null;
  }

  const entries = parseDeskReadCookie(req).entries;
  const chosen = wantedId ? entries.find((e) => e.id === wantedId) : entries.length === 1 ? entries[0] : undefined;
  if (!chosen) return null;
  const device = await authenticate(req, 'read', chosen.k);
  return device && device.id === chosen.id ? device : null;
}

/** Answers and returns null for a body it cannot use. The parse error stays here: its message quotes the input. */
async function readJson(
  req: IncomingMessage,
  res: ServerResponse,
  maxBytes = MAX_BODY_BYTES,
): Promise<Record<string, unknown> | null> {
  let text: string;
  try {
    text = await readBody(req, maxBytes, true);
  } catch (err) {
    if (!(err instanceof BodyTooLarge)) throw err;
    res.setHeader('connection', 'close');
    json(res, 413, { error: 'That request is too large.' });
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // Falls through to the same answer as valid JSON of the wrong shape.
  }
  json(res, 400, { error: 'That request could not be read.' });
  return null;
}

async function pair(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readJson(req, res);
  if (!body) return;
  const { code, label } = body;
  if (typeof code !== 'string' || (label !== undefined && typeof label !== 'string')) {
    json(res, 400, { error: 'That request could not be read.' });
    return;
  }
  const paired = await redeemCode(code, label?.replace(UNPRINTABLE_RE, ' ').trim().slice(0, MAX_LABEL_CHARS) || null);
  if (paired) json(res, 200, paired);
  else json(res, 410, { error: 'This pairing link no longer works. Ask your agent for a new one.' });
}

const THREAD_NOT_AVAILABLE = 'That thread is not available.';

const LINK_PAGES = new Map([
  ['/pair', PAIR_PAGE],
  ['/replies', REPLIES_PAGE],
  ['/desk', DESK_PAGE],
]);

/** `admit` answers null for a thread this person cannot call from, which reads the same as one that does not exist. */
async function answerCall<T>(
  res: ServerResponse,
  device: MobileDevice,
  admit: () => Promise<T | null>,
  start: (admitted: T) => Promise<{ url: string; agentName: string; joined: boolean; expiresAt: string }>,
): Promise<void> {
  if (overLimit(recentCalls, device.id, CALL_LIMITS)) {
    json(res, 429, { error: 'That is a lot of calls at once. Wait a minute and try again.' });
    return;
  }
  const admitted = await admit();
  if (!admitted) {
    json(res, 404, { error: THREAD_NOT_AVAILABLE });
    return;
  }
  try {
    const { url, agentName, joined, expiresAt } = await start(admitted);
    json(res, 200, { url, agentName, joined, expiresAt });
  } catch (err) {
    if (!(err instanceof VoiceCallRefused)) throw err;
    json(res, 409, { error: err.message });
  }
}

async function messages(
  res: ServerResponse,
  threadKey: string,
  device: MobileDevice,
  includeNonVoice = false,
): Promise<void> {
  if (overLimit(recentReads, device.id, READ_LIMITS)) {
    json(res, 429, { error: 'That is a lot of reading at once. Wait a minute and try again.' });
    return;
  }
  const thread = await threadToRead(threadKey, device.user_id, new Map(), {
    includeNonVoice,
    freshVisibility: includeNonVoice,
  });
  if (!thread) {
    json(res, 404, { error: THREAD_NOT_AVAILABLE });
    return;
  }
  const reply = await replyState(
    await replyTarget(thread, device, true, undefined, new Map(), includeNonVoice),
    device,
  );
  const artifacts = includeNonVoice ? { artifacts: await listDeskThreadArtifacts(thread) } : {};
  json(res, 200, { ...(await readThreadMessages(thread)), ...reply, ...artifacts });
}

/**
 * Where a reply in this thread would go, if anywhere; `shown` may reuse a recent check that the person may post there, a
 * send never does. A send reads Discord through the `reads` its thread was found with.
 */
async function replyTarget(
  thread: ThreadToRead,
  device: MobileDevice,
  shown = false,
  recipient: Recipient = undefined,
  reads: DiscordReads = new Map(),
  deskScope = false,
): Promise<ReplyTarget | null> {
  return (
    (await slackReplyTarget(thread, device, shown, recipient, deskScope)) ??
    (await (shown
      ? shownDiscordReplyTarget(thread, device, deskScope ? 'desk' : undefined)
      : discordReplyTarget(thread, device, recipient, reads)))
  );
}

async function upload(req: IncomingMessage, res: ServerResponse, device: MobileDevice): Promise<void> {
  if (overLimit(recentSends, device.id, SEND_LIMITS)) {
    res.setHeader('connection', 'close');
    json(res, 429, { error: 'That is a lot of replies at once. Wait a minute and try again.' });
    return;
  }
  const received = await receiveUpload(req, device.id);
  if ('uploadId' in received) {
    json(res, 200, received);
    return;
  }
  if (received.close) res.setHeader('connection', 'close');
  json(res, received.status, { error: received.error });
}

const isFileIds = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.length <= MAX_FILES_PER_REPLY &&
  value.every((id) => typeof id === 'string') &&
  new Set(value).size === value.length;

/** Where a reply posts is the host's to decide from the thread, so a body that names anything more is refused. */
const REPLY_FIELDS = new Set(['text', 'sendId', 'agentId', 'files']);

async function reply(
  req: IncomingMessage,
  res: ServerResponse,
  threadKey: string,
  device: MobileDevice,
  includeNonVoice = false,
) {
  const body = await readJson(req, res, MAX_REPLY_BODY_BYTES);
  if (!body) return;
  const { text, sendId, agentId, files: fileIds = [] } = body;
  const readable = agentId === undefined || agentId === null || typeof agentId === 'string';
  const named = Object.keys(body).every((field) => REPLY_FIELDS.has(field));
  if (typeof text !== 'string' || typeof sendId !== 'string' || !SEND_ID_RE.test(sendId) || !readable || !named) {
    json(res, 400, { error: 'That request could not be read.' });
    return;
  }
  if (!isFileIds(fileIds)) {
    json(res, 400, { error: 'A reply carries one file.' });
    return;
  }
  if (!text.trim() && fileIds.length === 0) {
    json(res, 400, { error: 'There is nothing to send.' });
    return;
  }
  if (text.length > MAX_REPLY_CHARS) {
    json(res, 413, { error: `That is over ${MAX_REPLY_CHARS} characters. Split it into shorter replies.` });
    return;
  }
  const files: ReplyFile[] | null = takeUploads(device.id, fileIds);
  if (!files) {
    json(res, 410, { error: 'A file for this reply is no longer on the host. Attach it again.' });
    return;
  }
  const reads: DiscordReads = new Map();
  let answer: Awaited<ReturnType<typeof sendReply>>;
  try {
    answer = await sendReply(
      device,
      sendId,
      text,
      () =>
        threadToRead(threadKey, device.user_id, reads, {
          includeNonVoice,
          freshVisibility: includeNonVoice,
          includeLinked: false,
        }),
      (thread, sender, recipient) => replyTarget(thread, sender, false, recipient, reads, includeNonVoice),
      () => !overLimit(recentSends, device.id, SEND_LIMITS),
      agentId,
      files,
    );
  } finally {
    discardFiles(files);
  }
  if (answer === 'gone') json(res, 404, { error: THREAD_NOT_AVAILABLE });
  else if (answer === 'not-an-agent') json(res, 400, { error: 'That agent is not in this thread.' });
  else if (answer === 'not-here') json(res, 409, { error: 'You cannot reply to this thread from the app.' });
  else if (answer === 'sending')
    json(res, 200, { outcome: 'unknown', error: 'That reply is still sending. Check the thread in a moment.' });
  else if (answer === 'limited')
    json(res, 429, { error: 'That is a lot of replies at once. Wait a minute and try again.' });
  else json(res, 200, answer);
}

async function deskTriage(
  req: IncomingMessage,
  res: ServerResponse,
  threadKey: string,
  device: MobileDevice,
): Promise<void> {
  const body = await readJson(req, res);
  if (!body) return;
  const { state, untilAt, hours } = body;
  const named = Object.keys(body).every((field) => DESK_TRIAGE_FIELDS.has(field));
  if (
    !named ||
    typeof state !== 'string' ||
    (untilAt !== undefined && untilAt !== null && typeof untilAt !== 'string') ||
    (hours !== undefined && hours !== null && typeof hours !== 'number')
  ) {
    json(res, 400, { error: 'That request could not be read.' });
    return;
  }
  const result = await setDeskTriage(threadKey, device.user_id, {
    state: state as DeskTriageState,
    untilAt: untilAt ?? null,
    hours: hours ?? null,
  });
  if (result === 'invalid') json(res, 400, { error: 'Invalid triage state or snooze time.' });
  else if (result === 'not-found') json(res, 404, { error: THREAD_NOT_AVAILABLE });
  else json(res, 200, result);
}

async function deskSession(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!hasDeskCsrfHeader(req)) {
    json(res, 403, { error: 'Missing required Desk request header.' });
    return;
  }
  const cookie = parseDeskReadCookie(req);
  const readEntries = cookie.entries;
  const sendEntries = parseDeskSendCookie(req);
  const mutationSeqAtStart = pairingMutationSeq;
  const sendById = new Map(sendEntries.map((e) => [e.id, e]));
  const validRead: DeskReadCookieEntry[] = [];
  const pairings: Array<{
    id: string;
    label: string | null;
    userName: string;
    platform: 'slack' | 'discord';
    canSend: boolean;
  }> = [];

  for (const entry of readEntries) {
    const device = await authenticate(req, 'read', entry.k);
    const user = device && device.id === entry.id ? await getUser(device.user_id) : undefined;
    const platform = user ? userPlatform(user.id) : null;
    if (!device || !user || !platform) continue;
    validRead.push(entry);
    const sendEntry = sendById.get(device.id);
    let canSend = false;
    if (sendEntry) {
      const sendDev = await authenticate(req, 'send', sendEntry.s);
      if (sendDev && sendDev.id === device.id) {
        canSend = true;
      }
    }
    pairings.push({
      id: device.id,
      label: device.label,
      userName: user.display_name || 'Someone',
      platform,
      canSend,
    });
  }
  const noConcurrentMutation = pairingMutationSeq === mutationSeqAtStart;
  const remaining = remainingCookieMaxAgeSecs(cookie.renewedAt);
  if (validRead.length !== readEntries.length && noConcurrentMutation && isCookieVersionCurrent(cookie)) {
    const browserId = cookie.browserId!;
    const nextVersion = Math.max(cookie.version, pairingListVersions.get(browserId) ?? 0) + 1;
    pairingMutationSeq += 1;
    recordPairingVersion(browserId, nextVersion);
    if (validRead.length > 0 && remaining > 0) {
      appendSetCookie(
        res,
        formatDeskCookie(
          DESK_READ_COOKIE,
          validRead,
          { browserId, version: nextVersion, renewedAt: cookie.renewedAt! },
          remaining,
        ),
      );
    } else {
      appendSetCookie(res, formatDeskCookie(DESK_READ_COOKIE, []));
    }
  }
  json(res, 200, { pairings });
}

async function deskPair(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!hasDeskCsrfHeader(req)) {
    json(res, 403, { error: 'Missing required Desk request header.' });
    return;
  }
  const body = await readJson(req, res);
  if (!body) return;
  const { code, label } = body;
  if (typeof code !== 'string' || (label !== undefined && typeof label !== 'string')) {
    json(res, 400, { error: 'That request could not be read.' });
    return;
  }
  const cleanLabel = label?.replace(UNPRINTABLE_RE, ' ').trim().slice(0, MAX_LABEL_CHARS) || null;
  const cookie = parseDeskReadCookie(req);
  const validExisting: DeskReadCookieEntry[] = [];
  for (const entry of cookie.entries) {
    const device = await authenticate(req, 'read', entry.k);
    if (device && device.id === entry.id) validExisting.push(entry);
  }
  if (validExisting.length >= DESK_MAX_PAIRINGS) {
    json(res, 400, { error: `You can pair up to ${DESK_MAX_PAIRINGS} accounts per browser.` });
    return;
  }
  const paired = await redeemCode(code, cleanLabel);
  if (!paired) {
    json(res, 410, { error: 'This pairing link no longer works. Ask your agent for a new one.' });
    return;
  }
  const nowSec = nowEpochSecs();
  const browserId = cookie.browserId ?? randomUUID();
  const nextVersion = Math.max(cookie.version, pairingListVersions.get(browserId) ?? 0) + 1;
  pairingMutationSeq += 1;
  recordPairingVersion(browserId, nextVersion);
  const next = [...validExisting.filter((e) => e.id !== paired.deviceId), { id: paired.deviceId, k: paired.key }];
  appendSetCookie(
    res,
    formatDeskCookie(DESK_READ_COOKIE, next, { browserId, version: nextVersion, renewedAt: nowSec }),
  );
  const { entries: sendEntries, dropped: sendDropped } = parseDeskSendCookieState(req, nowSec);
  const liveIds = new Set(next.map((e) => e.id));
  const prunedSend = sendEntries.filter((e) => liveIds.has(e.id));
  if (prunedSend.length !== sendEntries.length || sendDropped) {
    appendSetCookie(res, formatPrunedDeskSendCookie(prunedSend, nowSec));
  }
  json(res, 200, {
    id: paired.deviceId,
    label: cleanLabel,
    userName: paired.userName,
    platform: paired.platform,
    canSend: false,
  });
}

async function deskEnableReplies(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  if (!hasDeskCsrfHeader(req)) {
    json(res, 403, { error: 'Missing required Desk request header.' });
    return;
  }
  const body = await readJson(req, res);
  if (!body) return;
  const deviceId = typeof body.deviceId === 'string' ? body.deviceId : '';
  const device = await authenticateDesk(req, 'read', url, deviceId);
  if (device === 'csrf') {
    json(res, 403, { error: 'Missing required Desk request header.' });
    return;
  }
  if (!device) {
    json(res, 401, { error: 'This device is not paired.' });
    return;
  }
  if (userPlatform(device.user_id) !== 'discord' && !(await enablesByLink(device))) {
    if (overLimit(recentConnects, device.id, CONNECT_LIMITS)) {
      json(res, 429, { error: 'Wait a minute before connecting Slack again.' });
      return;
    }
    const started = await startConnect(device);
    if (started) json(res, 200, { mode: 'oauth', url: started.url });
    else json(res, 409, { error: NOT_AVAILABLE });
    return;
  }
  if (overLimit(recentConnects, device.id, CONNECT_LIMITS)) {
    json(res, 429, { error: 'Wait a minute before asking for another link.' });
    return;
  }
  if ((await startEnable(device)) === 'sent') json(res, 200, { mode: 'dm' });
  else json(res, 503, { error: 'The link could not be sent to your DMs. Try again in a minute.' });
}

async function redeemClaimAndLog(device: MobileDevice, rawClaim: string) {
  const started = Date.now();
  const redeemed = await redeemClaim(device, rawClaim);
  const outcome =
    typeof redeemed === 'string'
      ? redeemed
      : 'failed' in redeemed
        ? 'failed'
        : redeemed.replayed
          ? 'replayed'
          : 'redeemed';
  log.info('Mobile: send key claim', { deviceId: device.id, outcome, waitedMs: Date.now() - started });
  return redeemed;
}

async function deskClaim(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  if (!hasDeskCsrfHeader(req)) {
    json(res, 403, { error: 'Missing required Desk request header.' });
    return;
  }
  const body = await readJson(req, res);
  if (!body) return;
  const deviceId = typeof body.deviceId === 'string' ? body.deviceId : '';
  if (typeof body.claim !== 'string') {
    json(res, 400, { error: 'That request could not be read.' });
    return;
  }
  const device = await authenticateDesk(req, 'read', url, deviceId);
  if (device === 'csrf') {
    json(res, 403, { error: 'Missing required Desk request header.' });
    return;
  }
  if (!device) {
    json(res, 401, { error: 'This device is not paired.' });
    return;
  }
  const redeemed = await redeemClaimAndLog(device, body.claim);
  if (redeemed === 'unsettled') json(res, 503, { error: 'Still finishing. Try again in a moment.' });
  else if (typeof redeemed !== 'string' && 'sendKey' in redeemed) {
    if (redeemed.replayed) {
      json(res, 410, { error: 'That link has already been used. Enable replies again for a new one.' });
      return;
    }
    const nowSec = nowEpochSecs();
    const existing = parseDeskSendCookie(req, nowSec);
    const liveExisting: DeskSendCookieEntry[] = [];
    for (const entry of existing) {
      if (entry.id === device.id) continue;
      const sendDev = await authenticate(req, 'send', entry.s);
      if (sendDev && sendDev.id === entry.id) liveExisting.push(entry);
    }
    const next = [
      ...liveExisting.slice(-(DESK_MAX_PAIRINGS - 1)),
      { id: device.id, s: redeemed.sendKey, e: nowSec + DESK_COOKIE_MAX_AGE_SECS },
    ];
    pairingMutationSeq += 1;
    appendSetCookie(res, formatDeskCookie(DESK_SEND_COOKIE, next));
    json(res, 200, { id: device.id, canSend: true });
  } else if (typeof redeemed !== 'string') json(res, 503, { error: redeemed.failed, final: true });
  else json(res, 410, { error: 'That link has expired or belongs to another device. Start again from Desk.' });
}

async function deskRemovePairing(req: IncomingMessage, res: ServerResponse, deviceId: string, url: URL): Promise<void> {
  if (!hasDeskCsrfHeader(req)) {
    json(res, 403, { error: 'Missing required Desk request header.' });
    return;
  }
  const device = await authenticateDesk(req, 'read', url, deviceId);
  if (device === 'csrf') {
    json(res, 403, { error: 'Missing required Desk request header.' });
    return;
  }
  if (device) await deleteDevice(device.id);
  const cookie = parseDeskReadCookie(req);
  const browserId = cookie.browserId ?? randomUUID();
  const nextVersion = Math.max(cookie.version, pairingListVersions.get(browserId) ?? 0) + 1;
  pairingMutationSeq += 1;
  recordPairingVersion(browserId, nextVersion);
  const nextRead = cookie.entries.filter((e) => e.id !== deviceId);
  const nextSend = parseDeskSendCookie(req).filter((e) => e.id !== deviceId);
  const remaining = cookie.renewedAt !== undefined ? remainingCookieMaxAgeSecs(cookie.renewedAt) : undefined;
  if (nextRead.length > 0 && remaining !== undefined && remaining > 0) {
    appendSetCookie(
      res,
      formatDeskCookie(
        DESK_READ_COOKIE,
        nextRead,
        { browserId, version: nextVersion, renewedAt: cookie.renewedAt! },
        remaining,
      ),
    );
  } else if (nextRead.length > 0 && remaining === undefined) {
    appendSetCookie(
      res,
      formatDeskCookie(DESK_READ_COOKIE, nextRead, {
        browserId,
        version: nextVersion,
        renewedAt: nowEpochSecs(),
      }),
    );
  } else {
    appendSetCookie(res, formatDeskCookie(DESK_READ_COOKIE, []));
  }
  appendSetCookie(res, formatPrunedDeskSendCookie(nextSend));
  json(res, 200, { ok: true });
}

async function deskArtifact(
  res: ServerResponse,
  threadKey: string,
  artifactId: string,
  device: MobileDevice,
): Promise<void> {
  if (overLimit(recentReads, device.id, READ_LIMITS)) {
    json(res, 429, { error: 'That is a lot of reading at once. Wait a minute and try again.' });
    return;
  }
  const file = await readDeskArtifact(threadKey, artifactId, device.user_id);
  if (!file) {
    json(res, 404, { error: 'That artifact is not available.' });
    return;
  }
  if ('refused' in file) {
    json(res, 422, { error: file.refused });
    return;
  }
  const safeName = file.name.replace(/["\\\r\n]/g, '_');
  res.writeHead(200, {
    'content-type': file.contentType,
    'content-length': String(file.body.length),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'x-robots-tag': 'noindex',
    'content-security-policy': "default-src 'none'; sandbox",
    'content-disposition': `inline; filename="${safeName}"`,
  });
  res.end(file.body);
}

async function connect(res: ServerResponse, device: MobileDevice): Promise<void> {
  if (overLimit(recentConnects, device.id, CONNECT_LIMITS)) {
    json(res, 429, { error: 'Wait a minute before connecting Slack again.' });
    return;
  }
  const started = await startConnect(device);
  if (started) json(res, 200, started);
  else json(res, 409, { error: NOT_AVAILABLE });
}

async function claim(req: IncomingMessage, res: ServerResponse, device: MobileDevice): Promise<void> {
  const body = await readJson(req, res);
  if (!body) return;
  if (typeof body.claim !== 'string') {
    json(res, 400, { error: 'That request could not be read.' });
    return;
  }
  const redeemed = await redeemClaimAndLog(device, body.claim);
  if (redeemed === 'unsettled') json(res, 503, { error: 'Still finishing. Tap Open Anderton again in a moment.' });
  else if (typeof redeemed !== 'string' && 'sendKey' in redeemed) json(res, 200, { sendKey: redeemed.sendKey });
  // 503 because a build that predates `final` ranks only 502 and 503 as the claim's own answer; `final` stops a newer
  // one asking again, since the claim is spent.
  else if (typeof redeemed !== 'string') json(res, 503, { error: redeemed.failed, final: true });
  else json(res, 410, { error: 'That link has expired or belongs to another phone. Start again from the app.' });
}

async function enable(res: ServerResponse, device: MobileDevice): Promise<void> {
  if (overLimit(recentConnects, device.id, CONNECT_LIMITS)) {
    json(res, 429, { error: 'Wait a minute before asking for another link.' });
    return;
  }
  if (userPlatform(device.user_id) !== 'discord' && !(await enablesByLink(device))) {
    json(res, 409, { error: NOT_AVAILABLE });
    return;
  }
  if ((await startEnable(device)) === 'sent') json(res, 200, {});
  else json(res, 503, { error: 'The link could not be sent to your DMs. Try again in a minute.' });
}

async function connected(res: ServerResponse, url: URL): Promise<void> {
  const page = await finishConnect(url.searchParams);
  res.setHeader('content-security-policy', CONNECT_PAGE_CSP);
  send(res, page.status, connectPageHtml(page), 'text/html');
}

/** The limit is counted last, with no await before the post, so only a thread about to exist spends it. */
async function newThread(req: IncomingMessage, res: ServerResponse, device: MobileDevice): Promise<void> {
  if (overLimit(recentCalls, device.id, CALL_LIMITS)) {
    json(res, 429, { error: 'That is a lot of calls at once. Wait a minute and try again.' });
    return;
  }
  const body = await readJson(req, res);
  if (!body) return;
  const { agentGroupId, messagingGroupId } = body;
  if (typeof agentGroupId !== 'string' || typeof messagingGroupId !== 'string') {
    json(res, 400, { error: 'That request could not be read.' });
    return;
  }
  const channel = await channelForNewCall(agentGroupId, messagingGroupId, device.user_id);
  if (!channel) {
    json(res, 404, { error: CHANNEL_NOT_AVAILABLE });
    return;
  }
  try {
    refuseIfCallCannotOpen(agentGroupId);
  } catch (err) {
    if (!(err instanceof VoiceCallRefused)) throw err;
    json(res, 409, { error: err.message });
    return;
  }
  if (overLimit(recentNewThreads, device.id, NEW_THREAD_LIMITS)) {
    json(res, 429, { error: 'You opened a new thread recently. Wait a little and try again.' });
    return;
  }
  const result = await openThreadForCall(channel);
  if ('error' in result) {
    json(res, result.status, { error: result.error });
    return;
  }
  const { url, agentName, joined, expiresAt } = result;
  json(res, 200, { url, agentName, joined, expiresAt });
}

async function route(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const method = req.method ?? 'GET';
  const path = url.pathname;
  const page = method === 'GET' ? LINK_PAGES.get(path) : undefined;
  if (page) {
    if (path === '/desk') await maybeRenewDeskCookieOnPageLoad(req, res);
    res.setHeader('content-security-policy', page.csp);
    send(res, 200, page.html, 'text/html');
    return;
  }
  if (method === 'POST' && path === '/v1/pair') return pair(req, res);
  if (method === 'GET' && path === CALLBACK_PATH) return connected(res, url);
  if ((path === '/v1/desk' || path.startsWith('/v1/desk/')) && !isDeskOriginAllowed(req)) {
    json(res, 403, { error: 'Cross-origin Desk request refused.' });
    return;
  }
  if (method === 'GET' && path === '/v1/desk/session') return deskSession(req, res);
  if (method === 'POST' && path === '/v1/desk/pair') return deskPair(req, res);
  if (method === 'POST' && path === '/v1/desk/replies/enable') return deskEnableReplies(req, res, url);
  if (method === 'POST' && path === '/v1/desk/claim') return deskClaim(req, res, url);
  const deskPairingPath = method === 'DELETE' ? DESK_PAIRING_PATH_RE.exec(path) : null;
  if (deskPairingPath) return deskRemovePairing(req, res, deskPairingPath[1], url);

  const replyPath = method === 'POST' ? MESSAGES_PATH_RE.exec(path) : null;
  const deskReplyPath = method === 'POST' ? DESK_MESSAGES_PATH_RE.exec(path) : null;
  const deskUpload = method === 'POST' && path === '/v1/desk/uploads';
  if (deskReplyPath || deskUpload) {
    const sender = await authenticateDesk(req, 'send', url);
    if (sender === 'csrf') {
      if (deskUpload) res.setHeader('connection', 'close');
      json(res, 403, { error: 'Missing required Desk request header.' });
    } else if (!sender) {
      if (deskUpload) res.setHeader('connection', 'close');
      json(res, 401, { error: 'This browser can no longer send. Enable replies again.' });
    } else if (deskReplyPath) await reply(req, res, deskReplyPath[1], sender, true);
    else await upload(req, res, sender);
    return;
  }
  if (replyPath || (method === 'POST' && path === '/v1/uploads')) {
    const sender = await authenticate(req, 'send');
    if (!sender) {
      if (!replyPath) res.setHeader('connection', 'close');
      json(res, 401, { error: 'This phone can no longer send. Set up replying again.' });
    } else if (replyPath) await reply(req, res, replyPath[1], sender);
    else await upload(req, res, sender);
    return;
  }
  const callPath = method === 'POST' ? CALL_PATH_RE.exec(path) : null;
  const dmCallPath = method === 'POST' ? DM_CALL_PATH_RE.exec(path) : null;
  const messagesPath = method === 'GET' ? MESSAGES_PATH_RE.exec(path) : null;
  const deskMessagesPath = method === 'GET' ? DESK_MESSAGES_PATH_RE.exec(path) : null;
  const deskTriagePath = method === 'POST' ? DESK_TRIAGE_PATH_RE.exec(path) : null;
  const deskArtifactPath = method === 'GET' ? DESK_ARTIFACT_PATH_RE.exec(path) : null;
  if ((method === 'GET' && path === '/v1/desk') || deskMessagesPath || deskTriagePath || deskArtifactPath) {
    const device = await authenticateDesk(req, 'read', url);
    if (device === 'csrf') {
      json(res, 403, { error: 'Missing required Desk request header.' });
      return;
    }
    if (!device) {
      json(res, 401, { error: 'This device is not paired.' });
      return;
    }
    if (deskMessagesPath) return messages(res, deskMessagesPath[1], device, true);
    if (deskTriagePath) return deskTriage(req, res, deskTriagePath[1], device);
    if (deskArtifactPath) return deskArtifact(res, deskArtifactPath[1], deskArtifactPath[2], device);
    const { searchParams } = url;
    const rawInclude = searchParams.get('include');
    const include: DeskFilters['include'] = rawInclude === 'snoozed' || rawInclude === 'done' ? rawInclude : 'active';
    const filters: DeskFilters = {
      workgroup: searchParams.get('workgroup') || null,
      channel: searchParams.get('channel') || null,
      agent: searchParams.get('agent') || null,
      q: searchParams.get('q'),
      include,
      hideCron: searchParams.get('hideCron') !== 'false',
    };
    json(
      res,
      200,
      await listDesk(device.user_id, filters, () => !overLimit(recentTextWalks, device.id, TEXT_WALK_LIMITS)),
    );
    return;
  }
  const known =
    (method === 'DELETE' && path === '/v1/device') ||
    (method === 'GET' && (path === '/v1/threads' || path === '/v1/places')) ||
    (method === 'POST' && ['/v1/threads', '/v1/slack/connect', '/v1/slack/claim', '/v1/replies/enable'].includes(path));
  if (!known && !callPath && !dmCallPath && !messagesPath) {
    json(res, 404, { error: 'Not found.' });
    return;
  }
  const device = await authenticate(req);
  if (!device) {
    json(res, 401, { error: 'This device is not paired.' });
    return;
  }
  if (callPath)
    return answerCall(
      res,
      device,
      () => threadForCall(callPath[1], device.user_id),
      (thread) => ('threadId' in thread ? callInTaskThread(thread) : startOrJoinGroupCallAs(thread, thread.userId)),
    );
  if (dmCallPath)
    return answerCall(
      res,
      device,
      () => dmForCall(dmCallPath[1], device.user_id),
      (dm) => startOrJoinDmCallAs(dm, dm.userId),
    );
  if (messagesPath) return messages(res, messagesPath[1], device);
  if (path === '/v1/slack/connect') return connect(res, device);
  if (path === '/v1/slack/claim') return claim(req, res, device);
  if (path === '/v1/replies/enable') return enable(res, device);
  if (method === 'POST') return newThread(req, res, device);
  if (path === '/v1/places') {
    json(res, 200, await listPlaces(device.user_id));
    return;
  }
  if (method === 'GET') {
    const { searchParams } = url;
    json(
      res,
      200,
      await listThreads(
        device.user_id,
        {
          workgroup: searchParams.get('workgroup') || null,
          channel: searchParams.get('channel') || null,
          q: searchParams.get('q'),
        },
        () => !overLimit(recentTextWalks, device.id, TEXT_WALK_LIMITS),
      ),
    );
    return;
  }
  await deleteDevice(device.id);
  json(res, 200, { ok: true });
}

/** Serves `https://app.<suffix>/…` on the preview listener. No cookies and no CORS headers: only the app reads this. */
export function handleMobileRequest(req: IncomingMessage, res: ServerResponse): void {
  let url: URL;
  try {
    url = new URL(req.url ?? '/', `https://${appHost()}`);
  } catch {
    json(res, 400, { error: 'Bad request.' });
    return;
  }
  void route(req, res, url).catch((err: unknown) => {
    // A client that hung up mid-body is not waiting for an answer, and needs no key to do it, so it costs no log line.
    if (!req.complete) return;
    log.warn('Mobile: request failed', { path: url.pathname, err });
    if (!res.headersSent) json(res, 500, { error: 'Something went wrong. Try again.' });
  });
}
