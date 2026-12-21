import { describe, expect, it, vi } from 'vitest';

vi.mock('undici', () => ({ ProxyAgent: class {}, fetch: vi.fn() }));
vi.mock('../../onecli-agent-proxy.js', () => ({ agentProxyUrl: vi.fn() }));
vi.mock('../../onecli-secret-writer.js', () => ({ findOnecliSecretByName: vi.fn() }));
vi.mock('../../onecli-secrets.js', () => ({ agentsHoldingSecret: vi.fn() }));

const { createLane, REPLY_MAX_CHARS, sessionProblem } = await import('./lane.js');
const { NOTE_MAX_CHARS, noteFor } = await import('./requests.js');
import type { LaneDeps, SiteResponse } from './lane.js';
const { X_READ_OPERATIONS, xCalls } = await import('./x-operations.js');
import type { XWebClient } from './x-web-client.js';

function xClient(loadedAt: number, queryId = 'qidA'): XWebClient {
  return {
    bearer: 'web%3Dbearer',
    operations: new Map(
      X_READ_OPERATIONS.map((name) => [name, { queryId, name, type: 'query', features: [], fieldToggles: [] }]),
    ),
    flag: () => false,
    transactionId: async (m, p) => `tid ${m} ${p}`,
    loadedAt,
  };
}

function harness(answers: Array<SiteResponse | ((url: string) => SiteResponse)>, tokens: string | null = null) {
  let now = 1_000_000;
  const requests: Array<{ site: string; url: string; headers: Record<string, string>; at: number }> = [];
  let loads = 0;
  const deps: LaneDeps = {
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    get: async (site, url, headers) => {
      requests.push({ site, url, headers, at: now });
      const next = answers.shift();
      if (!next) throw new Error('no answer queued');
      return typeof next === 'function' ? next(url) : next;
    },
    checkTokens: async () => tokens,
    loadX: async () => xClient(now, `qid${++loads}`),
  };
  return { lane: createLane(deps), requests, advance: (ms: number) => (now += ms), loads: () => loads };
}

const ok = (body: unknown): SiteResponse => ({ status: 200, body: JSON.stringify(body) });
const TWEET = { data: { t: { __typename: 'Tweet', rest_id: '42', legacy: { full_text: 'hello' } } } };

describe('the social read lane', () => {
  it('sends X a signed GET for a read operation and returns only the shaped body', async () => {
    const h = harness([ok(TWEET)]);
    const result = await h.lane.x(xCalls.thread('42'));
    expect(result).toMatchObject({ site: 'x', operation: 'TweetDetail', posts: [{ id: '42', text: 'hello' }] });
    expect(JSON.stringify(result)).not.toMatch(/set-cookie|qid1/i);
    expect(h.requests[0].url).toMatch(/^https:\/\/x\.com\/i\/api\/graphql\/qid1\/TweetDetail\?variables=/);
    expect(h.requests[0].headers).toMatchObject({
      authorization: 'Bearer web=bearer',
      'x-client-transaction-id': 'tid GET /i/api/graphql/qid1/TweetDetail',
    });
    expect(Object.keys(h.requests[0].headers).map((k) => k.toLowerCase())).not.toEqual(
      expect.arrayContaining(['cookie', 'x-csrf-token']),
    );
  });

  it('reads the X web app again once when X no longer knows a query id', async () => {
    const h = harness([{ status: 404, body: '' }, ok(TWEET)]);
    await h.lane.x(xCalls.thread('42'));
    expect(h.requests.map((r) => new URL(r.url).pathname)).toEqual([
      '/i/api/graphql/qid1/TweetDetail',
      '/i/api/graphql/qid2/TweetDetail',
    ]);
  });

  it('refuses every read while the session is not usable, sending nothing', async () => {
    const h = harness([], 'no X session is in the vault');
    await expect(h.lane.x(xCalls.thread('42'))).rejects.toThrow(
      'X reading is unavailable: no X session is in the vault',
    );
    await expect(h.lane.reddit('/r/examplesub')).rejects.toThrow('Reddit reading is unavailable');
    expect(h.requests).toEqual([]);
  });

  it('spaces reads on one site and pauses the site on a rate limit, saying until when', async () => {
    const h = harness([
      ok({ kind: 'Listing', data: { children: [] } }),
      ok({ kind: 'Listing', data: { children: [] } }),
    ]);
    await Promise.all([h.lane.reddit('/r/examplesub'), h.lane.reddit('/r/othersub')]);
    expect(h.requests[1].at - h.requests[0].at).toBe(2_000);

    const limited = harness([{ status: 429, body: '', resetAt: 1_000_060 / 1000 + 600 }]);
    await expect(limited.lane.reddit('/r/examplesub')).rejects.toThrow(
      /rate-limited the reading account \(HTTP 429\); reads resume at/,
    );
    await expect(limited.lane.reddit('/r/examplesub')).rejects.toThrow(/reads resume at/);
    expect(limited.requests).toHaveLength(1);
  });

  it('refuses a Reddit read outside the read shapes before anything is sent', async () => {
    const h = harness([]);
    await expect(h.lane.reddit('/api/vote')).rejects.toThrow(/not a Reddit page the lane reads/);
    expect(h.requests).toEqual([]);
  });

  it('turns a request that outlives its deadline into a retry message', async () => {
    const lane = createLane({
      now: () => 1,
      sleep: async () => undefined,
      get: async () => Promise.reject(Object.assign(new Error('aborted'), { name: 'TimeoutError' })),
      checkTokens: async () => null,
      loadX: async () => xClient(1),
    });
    await expect(lane.reddit('/r/examplesub')).rejects.toThrow('Reddit did not answer in time; try again');
  });

  it('reports a refusal with its status and the error fields the body names', async () => {
    const h = harness([{ status: 403, body: '{"errors":[{"code":353,"message":"csrf mismatch"}]}' }]);
    await expect(h.lane.x(xCalls.thread('42'))).rejects.toThrow(
      'X answered TweetDetail with HTTP 403: X error 353: the CSRF token does not match the session. If the session has ended',
    );
  });

  it('answers errors only in its own words, so a session value an upstream answer echoes never reaches the agent', async () => {
    const SESSION = 'auth_token=SENTINELa1b2c3d4e5f6a7b8c9d0e1f2a3b4';
    const echo = JSON.stringify({ errors: [{ code: 32, message: `bad cookie ${SESSION}` }], cookie: SESSION });
    const refusing = harness([{ status: 401, body: echo }]);
    const refusal = await refusing.lane.x(xCalls.thread('42')).catch((e: Error) => e.message);
    expect(refusal).toBe(
      'X answered TweetDetail with HTTP 401: X error 32: X could not authenticate the session. If the session has ended or the account is locked, an owner signs in again (docs/social-read.md)',
    );

    const partial = harness([
      ok({ data: {}, errors: [{ code: 999, message: `denied for ${SESSION}` }], extra: SESSION }),
    ]);
    expect(await partial.lane.x(xCalls.thread('42'))).toMatchObject({
      errors: ['an X error code the lane does not know'],
    });

    const reddit = harness([
      ok({ json: { errors: [[`BAD_${SESSION}`, `session ${SESSION}`, 'x']] } }),
      ok({ kind: SESSION, data: { [SESSION]: 1 } }),
      { status: 500, body: `<html>${SESSION}</html>` },
    ]);
    expect(await reddit.lane.reddit('/api/info?id=t3_abc123')).toMatchObject({
      errors: ['a Reddit error code the lane does not know'],
    });
    expect(await reddit.lane.reddit('/r/examplesub')).toMatchObject({ item: { type: 'unrecognised item' } });
    expect(await reddit.lane.reddit('/r/examplesub').catch((e: Error) => e.message)).toBe(
      'Reddit answered /r/examplesub.json with HTTP 500',
    );
  });

  it('describes a session problem only in fixed words, whatever the vault says', async () => {
    const SENTINEL = 'SENTINEL-vault-error-auth_token=abc123';
    const broken = { find: async () => Promise.reject(new Error(SENTINEL)), holders: async () => [] };
    const holdersBroken = { find: async () => ({ id: '1' }), holders: async () => Promise.reject(new Error(SENTINEL)) };
    const shared = { find: async () => ({ id: '1' }), holders: async () => ['approved-run-social-x', SENTINEL] };
    const absent = { find: async () => undefined, holders: async () => [] };
    const notHeld = { find: async () => ({ id: '1' }), holders: async () => [] };
    expect(
      await Promise.all([broken, holdersBroken, shared, absent, notHeld].map((v) => sessionProblem('x', v))),
    ).toEqual([
      'the vault could not be checked; try again later',
      'the vault could not be checked; try again later',
      'the X session is also granted to another identity; an owner removes that grant',
      'no X session is in the vault; an owner signs in once (docs/social-read.md)',
      'the X session is not attached to the lane identity; an owner enters it again',
    ]);
  });

  it('checks the session again before the retry after a 404, and refuses the retry when it changed hands', async () => {
    const holders = [null, 'the approved-run-social-x token-cookie token is also granted to ag-other'];
    const sent: string[] = [];
    const lane = createLane({
      now: () => 1,
      sleep: async () => undefined,
      get: async (_site, url) => (sent.push(url), { status: 404, body: '' }),
      checkTokens: async () => holders.shift() ?? null,
      loadX: async () => xClient(1),
    });
    await expect(lane.x(xCalls.thread('42'))).rejects.toThrow(/also granted to ag-other/);
    expect(sent).toHaveLength(1);
  });

  it('refuses a read queued behind another when the session changed hands while it waited', async () => {
    const holders = [null, 'the approved-run-social-reddit token is also granted to ag-other'];
    const sent: string[] = [];
    const lane = createLane({
      now: () => 1,
      sleep: async () => undefined,
      get: async (_site, url) => (sent.push(url), ok({ kind: 'Listing', data: { children: [] } })),
      checkTokens: async () => holders.shift() ?? null,
      loadX: async () => xClient(1),
    });
    const [first, second] = await Promise.allSettled([lane.reddit('/r/examplesub'), lane.reddit('/r/othersub')]);
    expect(first.status).toBe('fulfilled');
    expect(second).toMatchObject({
      status: 'rejected',
      reason: { message: expect.stringMatching(/also granted to ag-other/) },
    });
    expect(sent).toHaveLength(1);
  });

  it('cuts an answer larger than the cap by dropping trailing items, and says so', async () => {
    const children = Array.from({ length: 400 }, (_, i) => ({
      kind: 't1',
      data: { id: `c${i}`, body: 'x'.repeat(400) },
    }));
    const h = harness([ok({ kind: 'Listing', data: { children } })]);
    const result = await h.lane.reddit('/r/examplesub/comments/abc123');
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(REPLY_MAX_CHARS);
    const note = noteFor({ id: 'sr-0123456789abcdef', read: 'reddit-more', status: 'done', startedAt: 'x', result });
    expect(note.length).toBeLessThanOrEqual(NOTE_MAX_CHARS);
    expect(note).toContain('finished:\n{');
    expect(result.truncated).toMatch(/trailing item\(s\) dropped/);
    expect((result.items as unknown[]).length).toBeLessThan(400);
  });

  it("moves a cut Reddit listing's cursor to the last item it kept, and drops an X cursor that would skip items", async () => {
    const children = Array.from({ length: 300 }, (_, i) => ({
      kind: 't3',
      data: { id: `p${i}`, title: 't', selftext: 'y'.repeat(400) },
    }));
    const h = harness([ok({ kind: 'Listing', data: { after: 't3_p299', children } })]);
    const listing = await h.lane.reddit('/r/examplesub/new');
    const kept = listing.items as Array<{ id: string }>;
    expect(listing.after).toBe(`t3_${kept[kept.length - 1].id}`);
    expect(listing.truncated).toMatch(/after now starts at the first dropped item/);

    const posts = Object.fromEntries(
      Array.from({ length: 200 }, (_, i) => [
        `t${i}`,
        { __typename: 'Tweet', rest_id: String(i), legacy: { full_text: 'z'.repeat(400) } },
      ]),
    );
    const x = harness([ok({ data: { ...posts, c: { cursorType: 'Bottom', value: 'skip-me' } } })]);
    const result = await x.lane.x(xCalls.search('q', 'Latest'));
    expect(result.next).toBeUndefined();
    expect(result.truncated).toMatch(/next cursor was dropped/);
  });

  it('checks the session again after a refusal instead of trusting the earlier check', async () => {
    let checks = 0;
    const counted = createLane({
      now: () => 1,
      sleep: async () => undefined,
      get: async () => (checks === 1 ? { status: 403, body: 'denied' } : ok(TWEET)),
      checkTokens: async () => (checks++, null),
      loadX: async () => xClient(1),
    });
    await expect(counted.x(xCalls.thread('42'))).rejects.toThrow(/HTTP 403/);
    await counted.x(xCalls.thread('42'));
    expect(checks).toBe(2);
  });

  it('refuses an X answer with neither data nor errors rather than reporting nothing found', async () => {
    const h = harness([ok({})]);
    await expect(h.lane.x(xCalls.thread('42'))).rejects.toThrow('neither data nor an error');
  });

  it('refuses a handle X answers with a different account', async () => {
    const h = harness([
      ok({ data: { user: { result: { __typename: 'User', rest_id: '9', core: { screen_name: 'someone_else' } } } } }),
    ]);
    await expect(h.lane.xUserId('example_handle', xCalls.userByHandle)).rejects.toThrow(
      'X has no account @example_handle',
    );
  });

  it('resolves a handle once and reuses its id', async () => {
    const userAnswer = ok({
      data: { user: { result: { __typename: 'User', rest_id: '777', core: { screen_name: 'Example_Handle' } } } },
    });
    const h = harness([userAnswer]);
    expect(await h.lane.xUserId('example_handle', xCalls.userByHandle)).toBe('777');
    expect(await h.lane.xUserId('EXAMPLE_HANDLE', xCalls.userByHandle)).toBe('777');
    expect(h.requests).toHaveLength(1);
  });
});
