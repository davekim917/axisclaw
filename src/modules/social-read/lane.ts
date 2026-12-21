/**
 * The host read lane for X and Reddit. A signed-in session for each site sits in the OneCLI vault as a reserved lane
 * token (`src/reserved-secrets.ts`), injected only for that site's lane identity, which no container can run as. The
 * host makes each read as that identity, GET only and only as one of the lane's read shapes, and hands back the shaped
 * body: never a response header, so a cookie the site sets never reaches an agent. Each site has one queue, spaced so
 * the throwaway accounts read at a person's pace.
 *
 * Reads run off the delivery loop (`requests.ts`), so a read may wait its turn in the queue and for X's web app metadata.
 */
import { ProxyAgent, fetch as undiciFetch } from 'undici';

import { log } from '../../log.js';
import { agentProxyUrl } from '../../onecli-agent-proxy.js';
import { findOnecliSecretByName } from '../../onecli-secret-writer.js';
import { agentsHoldingSecret } from '../../onecli-secrets.js';
import { ReadRefusal, refusalMessage } from './diagnostics.js';
import { REDDIT_ORIGIN, redditRequest, shapeReddit } from './reddit.js';
import { NOTE_MAX_CHARS } from './requests.js';
import { X_READ_OPERATIONS, xRequestPath, type XCall } from './x-operations.js';
import { shapeX, type XShaped } from './x-shape.js';
import { loadXWebClient, type XWebClient, type XWebDeps } from './x-web-client.js';

export type Site = 'x' | 'reddit';

export const LANE = {
  x: {
    agent: 'approved-run-social-x',
    tokens: ['approved-run-social-x token-cookie', 'approved-run-social-x token-csrf'],
  },
  reddit: { agent: 'approved-run-social-reddit', tokens: ['approved-run-social-reddit token'] },
} as const;

const SITE_NAME: Record<Site, string> = { x: 'X', reddit: 'Reddit' };
const X_ORIGIN = 'https://x.com';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';
const PUBLIC_FETCH_TIMEOUT_MS = 20_000;
/** Every request of one read, once its turn in the queue has come. */
const READ_DEADLINE_MS = 30_000;
/** The longest a read waits for its turn in a site's queue. */
const QUEUE_WAIT_MAX_MS = 120_000;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
/** The most text one read hands back; the agent is told when an answer was cut to fit. */
export const REPLY_MAX_CHARS = NOTE_MAX_CHARS - 500;
const X_CLIENT_MAX_AGE_MS = 60 * 60_000;
const MAX_RATE_PAUSE_MS = 15 * 60_000;
const HANDLE_CACHE_MS = 60 * 60_000;

export interface SiteResponse {
  status: number;
  body: string;
  /** Unix seconds when the site's rate window resets, when it said. */
  resetAt?: number;
}

export interface LaneDeps {
  now(): number;
  sleep(ms: number): Promise<void>;
  /** One GET as the site's lane identity, through the gateway, abandoned after `timeoutMs`. */
  get(site: Site, url: string, headers: Record<string, string>, timeoutMs: number): Promise<SiteResponse>;
  /** Null when the site's session is in the vault and held by its lane identity alone; otherwise why not. */
  checkTokens(site: Site): Promise<string | null>;
  loadX(): Promise<XWebClient>;
}

/** One queue per site: reads go one at a time, at least `gapMs` apart, and a rate-limit answer pauses the queue. */
class SiteQueue {
  private tail: Promise<unknown> = Promise.resolve();
  private nextAt = 0;
  private waiting = 0;

  constructor(
    private readonly gapMs: number,
    private readonly maxWaitMs: number,
    private readonly clock: Pick<LaneDeps, 'now' | 'sleep'>,
  ) {}

  pauseUntil(at: number): void {
    this.nextAt = Math.max(this.nextAt, Math.min(at, this.clock.now() + MAX_RATE_PAUSE_MS));
  }

  pausedUntil(): number | null {
    return this.nextAt > this.clock.now() + this.gapMs ? this.nextAt : null;
  }

  run<T>(site: Site, task: () => Promise<T>): Promise<T> {
    const wait = Math.max(0, this.nextAt - this.clock.now()) + this.waiting * this.gapMs;
    if (wait > this.maxWaitMs) {
      const paused = this.pausedUntil();
      return Promise.reject(
        new ReadRefusal(
          paused
            ? `${SITE_NAME[site]} rate-limited the reading account; reads resume at ${new Date(paused).toISOString()}`
            : `${this.waiting} ${SITE_NAME[site]} reads are queued ahead of this one; try again in a minute`,
        ),
      );
    }
    this.waiting++;
    const next = this.tail.then(async () => {
      this.waiting--;
      const delay = this.nextAt - this.clock.now();
      if (delay > 0) await this.clock.sleep(delay);
      try {
        return await task();
      } finally {
        this.nextAt = Math.max(this.nextAt, this.clock.now() + this.gapMs);
      }
    });
    this.tail = next.catch(() => undefined);
    return next;
  }
}

/** A Reddit listing's cursor for the item after `item`, or undefined when the item has no fullname. */
function fullnameOf(item: unknown): string | undefined {
  const i = item as { type?: unknown; id?: unknown } | undefined;
  if (typeof i?.id !== 'string') return undefined;
  return i.type === 'post' ? `t3_${i.id}` : i.type === 'comment' ? `t1_${i.id}` : undefined;
}

function fitToCap(value: Record<string, unknown>): Record<string, unknown> {
  if (JSON.stringify(value).length <= REPLY_MAX_CHARS) return value;
  const out = structuredClone(value);
  const arrays = Object.entries(out).filter((entry): entry is [string, unknown[]] => Array.isArray(entry[1]));
  const hadNext = 'next' in out;
  const hadAfter = 'after' in out;
  let dropped = 0;
  // The marking below is part of what is measured, so items are dropped until the marked answer fits.
  while (JSON.stringify(out).length > REPLY_MAX_CHARS) {
    const longest = arrays.filter(([, a]) => a.length).sort((a, b) => b[1].length - a[1].length)[0];
    if (!longest) break;
    longest[1].pop();
    dropped++;
    let resume = 'read again with a smaller scope';
    if (hadNext) {
      delete out.next;
      resume = 'the next cursor was dropped because it would skip them; read again with a narrower search';
    }
    if (hadAfter && Array.isArray(out.items)) {
      const after = fullnameOf(out.items[out.items.length - 1]);
      if (after) {
        out.after = after;
        resume = 'after now starts at the first dropped item';
      } else delete out.after;
    }
    out.truncated = `cut to fit: ${dropped} trailing item(s) dropped; ${resume}`;
  }
  if (JSON.stringify(out).length > REPLY_MAX_CHARS) {
    return { truncated: 'the answer was too large to return even after dropping every item; read a narrower scope' };
  }
  return out;
}

export interface XReadResult extends XShaped {
  site: 'x';
  operation: string;
}

export function createLane(deps: LaneDeps) {
  const queues: Record<Site, SiteQueue> = {
    x: new SiteQueue(3_000, QUEUE_WAIT_MAX_MS, deps),
    reddit: new SiteQueue(2_000, QUEUE_WAIT_MAX_MS, deps),
  };
  let xClient: XWebClient | null = null;
  let xLoading: Promise<XWebClient> | null = null;
  const userIds = new Map<string, { id: string; at: number }>();

  /** Checked immediately before every signed-in request, retries included: a session that changed hands is refused. */
  async function ready(site: Site): Promise<void> {
    const problem = await deps.checkTokens(site);
    if (problem) throw new ReadRefusal(`${SITE_NAME[site]} reading is unavailable: ${problem}`);
  }

  /** X's web app metadata, read again when it is an hour old or when X stops recognising a query id. */
  async function client(fresh = false): Promise<XWebClient> {
    if (!fresh && xClient && deps.now() - xClient.loadedAt < X_CLIENT_MAX_AGE_MS) return xClient;
    xLoading ??= deps.loadX().finally(() => (xLoading = null));
    try {
      xClient = await xLoading;
    } catch (err) {
      if (err instanceof ReadRefusal) throw err;
      log.error('Social read: reading the X web app failed', { err });
      throw new ReadRefusal("reading X's web app failed; try again in a few minutes");
    }
    return xClient;
  }

  async function fetchOnce(
    site: Site,
    url: string,
    headers: Record<string, string>,
    deadline: number,
  ): Promise<SiteResponse> {
    const left = deadline - deps.now();
    if (left < 1_000) throw new ReadRefusal(`the ${SITE_NAME[site]} read ran out of time; try again`);
    let res: SiteResponse;
    try {
      res = await deps.get(site, url, headers, left);
    } catch (err) {
      const name = (err as { name?: unknown } | null)?.name;
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new ReadRefusal(`${SITE_NAME[site]} did not answer in time; try again`);
      }
      throw err;
    }
    if (res.status === 429) {
      const resetMs = res.resetAt ? res.resetAt * 1000 : deps.now() + 60_000;
      queues[site].pauseUntil(resetMs);
      throw new ReadRefusal(
        `${SITE_NAME[site]} rate-limited the reading account (HTTP 429); reads resume at ${new Date(Math.min(resetMs, deps.now() + MAX_RATE_PAUSE_MS)).toISOString()}`,
      );
    }
    return res;
  }

  function parse(site: Site, res: SiteResponse): unknown {
    try {
      return JSON.parse(res.body);
    } catch {
      throw new ReadRefusal(`${SITE_NAME[site]} answered HTTP ${res.status} with something other than JSON`);
    }
  }

  async function xCall(call: XCall): Promise<XReadResult> {
    return queues.x.run('x', async () => {
      const deadline = deps.now() + READ_DEADLINE_MS;
      for (const fresh of [false, true]) {
        const c = await client(fresh);
        const { path, query } = xRequestPath(c, call);
        const transactionId = await c.transactionId('GET', path);
        await ready('x');
        const res = await fetchOnce(
          'x',
          `${X_ORIGIN}${path}?${query}`,
          {
            authorization: `Bearer ${decodeURIComponent(c.bearer)}`,
            'x-client-transaction-id': transactionId,
            'x-twitter-active-user': 'yes',
            'x-twitter-auth-type': 'OAuth2Session',
            'x-twitter-client-language': 'en',
            referer: 'https://x.com/',
          },
          deadline,
        );
        // A query id X has retired answers 404; the web app is read again once.
        if (res.status === 404 && !fresh) continue;
        if (res.status !== 200) throw new ReadRefusal(refusalMessage('X', res.status, call.operation, res.body));
        const answer = parse('x', res);
        const shaped = shapeX(answer);
        if (!(answer as { data?: unknown } | null)?.data && !shaped.errors) {
          throw new ReadRefusal(
            `X answered ${call.operation} with neither data nor an error; X may have changed its answers`,
          );
        }
        return { site: 'x', operation: call.operation, ...shaped };
      }
      throw new ReadRefusal(
        `X answered ${call.operation} with HTTP 404 for a query id read moments ago from its web app`,
      );
    });
  }

  return {
    queues,
    async x(call: XCall): Promise<Record<string, unknown>> {
      return fitToCap({ ...(await xCall(call)) });
    },
    /** A user's numeric id, for reads that take one, from a handle. */
    async xUserId(h: string, lookup: (h: string) => XCall): Promise<string> {
      const key = h.toLowerCase();
      const known = userIds.get(key);
      if (known && deps.now() - known.at < HANDLE_CACHE_MS) return known.id;
      const result = await xCall(lookup(h));
      const user = result.users.find((u) => u.handle?.toLowerCase() === key);
      if (!user) throw new ReadRefusal(`X has no account @${h}${result.errors ? `: ${result.errors.join('; ')}` : ''}`);
      if (userIds.size > 2000) userIds.clear();
      userIds.set(key, { id: user.id, at: deps.now() });
      return user.id;
    },
    async reddit(link: string, extra?: Record<string, string>): Promise<Record<string, unknown>> {
      const { path, query } = redditRequest(link, extra);
      return queues.reddit.run('reddit', async () => {
        const deadline = deps.now() + READ_DEADLINE_MS;
        await ready('reddit');
        const res = await fetchOnce(
          'reddit',
          `${REDDIT_ORIGIN}${path}?${query}`,
          { accept: 'application/json' },
          deadline,
        );
        if (res.status !== 200) throw new ReadRefusal(refusalMessage('Reddit', res.status, path, res.body));
        return fitToCap({ site: 'reddit', path, ...shapeReddit(parse('reddit', res)) });
      });
    },
    /** Why a new read for `site` is refused before it is queued (a rate-limit pause), or null. */
    refusal(site: Site): string | null {
      const paused = queues[site].pausedUntil();
      return paused
        ? `${SITE_NAME[site]} rate-limited the reading account; reads resume at ${new Date(paused).toISOString()}`
        : null;
    },
    async status(): Promise<Record<string, unknown>> {
      const out: Record<string, unknown> = {};
      for (const site of ['x', 'reddit'] as const) {
        const problem = await deps.checkTokens(site);
        const paused = queues[site].pausedUntil();
        out[site] = {
          ready: problem === null,
          ...(problem ? { problem } : {}),
          ...(paused ? { rateLimitedUntil: new Date(paused).toISOString() } : {}),
        };
      }
      return out;
    },
  };
}

export type Lane = ReturnType<typeof createLane>;

async function readCapped(body: ReadableStream<Uint8Array> | null): Promise<string> {
  if (!body) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) throw new ReadRefusal(`the answer was larger than ${MAX_BODY_BYTES} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function publicText(url: string): Promise<string> {
  const res = await fetch(url, {
    headers: { 'user-agent': USER_AGENT },
    redirect: 'follow',
    signal: AbortSignal.timeout(PUBLIC_FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new ReadRefusal(`${new URL(url).host} answered HTTP ${res.status}`);
  return readCapped(res.body);
}

const dispatchers = new Map<Site, ProxyAgent>();

async function dispatcherFor(site: Site): Promise<ProxyAgent> {
  let d = dispatchers.get(site);
  if (!d) {
    d = new ProxyAgent(await agentProxyUrl(LANE[site].agent));
    dispatchers.set(site, d);
  }
  return d;
}

export interface SessionVault {
  find(name: string): Promise<unknown>;
  holders(name: string): Promise<string[]>;
}

/**
 * Why the site's session is not usable by its lane identity alone, or null, in fixed words: a vault failure is not
 * described, since its error text is not the lane's.
 */
export async function sessionProblem(site: Site, vault: SessionVault): Promise<string | null> {
  for (const token of LANE[site].tokens) {
    let found: unknown;
    let holders: string[];
    try {
      found = await vault.find(token);
      holders = found ? await vault.holders(token) : [];
      // eslint-disable-next-line no-catch-all/no-catch-all -- deny: an unreadable vault refuses the read, in fixed words
    } catch {
      return 'the vault could not be checked; try again later';
    }
    if (!found) return `no ${SITE_NAME[site]} session is in the vault; an owner signs in once (docs/social-read.md)`;
    if (holders.some((h) => h !== LANE[site].agent)) {
      return `the ${SITE_NAME[site]} session is also granted to another identity; an owner removes that grant`;
    }
    if (!holders.includes(LANE[site].agent)) {
      return `the ${SITE_NAME[site]} session is not attached to the lane identity; an owner enters it again`;
    }
  }
  return null;
}

const checkTokens = (site: Site) =>
  sessionProblem(site, { find: findOnecliSecretByName, holders: agentsHoldingSecret });

async function loadXFromWeb(): Promise<XWebClient> {
  const lib = await import('x-client-transaction-id');
  const deps: XWebDeps = {
    fetchDocument: () => lib.fetchXDocument(),
    fetchText: publicText,
    createTransaction: (document) =>
      lib.ClientTransaction.create(document as Parameters<typeof lib.ClientTransaction.create>[0]),
  };
  const started = Date.now();
  const client = await loadXWebClient(deps, X_READ_OPERATIONS);
  log.info('Social read: loaded X web app metadata', { operations: client.operations.size, ms: Date.now() - started });
  return client;
}

const liveLaneDeps: LaneDeps = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  async get(site, url, headers, timeoutMs) {
    const res = await undiciFetch(url, {
      method: 'GET',
      dispatcher: await dispatcherFor(site),
      headers: { 'user-agent': USER_AGENT, 'accept-language': 'en-US,en;q=0.9', ...headers },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const reset = Number(res.headers.get('x-rate-limit-reset') ?? res.headers.get('x-ratelimit-reset'));
    const resetAt =
      Number.isFinite(reset) && reset > 0 ? (reset > 1e9 ? reset : Math.floor(Date.now() / 1000) + reset) : undefined;
    return { status: res.status, body: await readCapped(res.body as ReadableStream<Uint8Array> | null), resetAt };
  },
  checkTokens,
  loadX: loadXFromWeb,
};

let live: Lane | null = null;

export function liveLane(): Lane {
  live ??= createLane(liveLaneDeps);
  return live;
}
