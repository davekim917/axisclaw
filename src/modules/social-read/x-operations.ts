/**
 * The X reads the lane makes: every operation is a GraphQL query the web client itself sends as GET. Nothing outside
 * this table is ever requested, whatever a caller asks for, so no write operation is reachable through the lane.
 */
import { ReadRefusal } from './diagnostics.js';
import type { XWebClient } from './x-web-client.js';

const COUNT = 20;

/** The read operations, by the GraphQL name X gives them. The gateway rule allows exactly these. */
export const X_READ_OPERATIONS = [
  'TweetDetail',
  'SearchTimeline',
  'UserByScreenName',
  'UserByRestId',
  'UserTweets',
  'UserTweetsAndReplies',
  'UserMedia',
  'Likes',
  'Followers',
  'Following',
  'ListByRestId',
  'ListLatestTweetsTimeline',
  'ListMembers',
  'Retweeters',
  'Favoriters',
] as const;

type XReadOperation = (typeof X_READ_OPERATIONS)[number];

class XInputError extends ReadRefusal {}

/** A post id, from the number itself or a link to the post. */
export function postId(raw: string): string {
  const s = raw.trim();
  const id = /^\d{1,25}$/.test(s)
    ? s
    : /^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/(?:\w{1,15}|i(?:\/web)?)\/status(?:es)?\/(\d{1,25})(?:[/?#]|$)/i.exec(
        s,
      )?.[1];
  if (!id) throw new XInputError(`not a post id or post link: "${s.slice(0, 80)}"`);
  return id;
}

/** A handle without its @, from the handle or a link to the profile. */
export function handle(raw: string): string {
  const s = raw.trim().replace(/^@/, '');
  const h = /^\w{1,15}$/.test(s)
    ? s
    : /^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/(\w{1,15})\/?(?:[?#]|$)/i.exec(s)?.[1];
  if (!h) throw new XInputError(`not a handle or profile link: "${s.slice(0, 80)}"`);
  return h;
}

export function numericId(raw: string, what: string): string {
  const s = raw.trim();
  const id = /^\d{1,25}$/.test(s)
    ? s
    : /^https?:\/\/(?:www\.)?(?:x|twitter)\.com\/i\/lists\/(\d{1,25})(?:[/?#]|$)/i.exec(s)?.[1];
  if (!id) throw new XInputError(`not a ${what}: "${s.slice(0, 80)}"`);
  return id;
}

export function cursor(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (!/^[\x21-\x7e]{1,1000}$/.test(raw)) throw new XInputError('a cursor is the "next" value a previous read printed');
  return raw;
}

export interface XCall {
  operation: XReadOperation;
  variables: Record<string, unknown>;
}

const timeline = (userId: string, after?: string) => ({
  userId,
  count: COUNT,
  includePromotedContent: false,
  withQuickPromoteEligibilityTweetFields: true,
  withVoice: true,
  ...(after ? { cursor: after } : {}),
});

const page = (key: string, id: string, after?: string) => ({
  [key]: id,
  count: COUNT,
  includePromotedContent: false,
  ...(after ? { cursor: after } : {}),
});

export const xCalls = {
  thread: (id: string, after?: string): XCall => ({
    operation: 'TweetDetail',
    variables: {
      focalTweetId: id,
      referrer: 'tweet',
      with_rux_injections: false,
      rankingMode: 'Relevance',
      includePromotedContent: false,
      withCommunity: true,
      withQuickPromoteEligibilityTweetFields: true,
      withBirdwatchNotes: true,
      withVoice: true,
      ...(after ? { cursor: after } : {}),
    },
  }),
  search: (query: string, tab: 'Latest' | 'Top' | 'People' | 'Media', after?: string): XCall => ({
    operation: 'SearchTimeline',
    variables: {
      rawQuery: query,
      count: COUNT,
      querySource: 'typed_query',
      product: tab,
      ...(after ? { cursor: after } : {}),
    },
  }),
  userByHandle: (h: string): XCall => ({ operation: 'UserByScreenName', variables: { screen_name: h } }),
  userById: (id: string): XCall => ({ operation: 'UserByRestId', variables: { userId: id } }),
  posts: (userId: string, kind: 'posts' | 'replies' | 'media' | 'likes', after?: string): XCall => ({
    operation: ({ posts: 'UserTweets', replies: 'UserTweetsAndReplies', media: 'UserMedia', likes: 'Likes' } as const)[
      kind
    ],
    variables: kind === 'replies' ? { ...timeline(userId, after), withCommunity: true } : timeline(userId, after),
  }),
  follows: (userId: string, direction: 'followers' | 'following', after?: string): XCall => ({
    operation: direction === 'followers' ? 'Followers' : 'Following',
    variables: page('userId', userId, after),
  }),
  list: (listId: string, part: 'info' | 'posts' | 'members', after?: string): XCall =>
    part === 'info'
      ? { operation: 'ListByRestId', variables: { listId } }
      : part === 'posts'
        ? {
            operation: 'ListLatestTweetsTimeline',
            variables: { listId, count: COUNT, ...(after ? { cursor: after } : {}) },
          }
        : { operation: 'ListMembers', variables: { listId, count: COUNT, ...(after ? { cursor: after } : {}) } },
  engagers: (id: string, kind: 'reposts' | 'likes', after?: string): XCall => ({
    operation: kind === 'reposts' ? 'Retweeters' : 'Favoriters',
    variables: page('tweetId', id, after),
  }),
};

/**
 * The GET request for one call: `/i/api/graphql/<queryId>/<operation>` with the variables, and the operation's
 * feature switches and field toggles set as the web app sets them. Refuses an operation outside the read table, and
 * one X itself no longer labels a query.
 */
export function xRequestPath(client: XWebClient, call: XCall): { path: string; query: string } {
  if (!(X_READ_OPERATIONS as readonly string[]).includes(call.operation)) {
    throw new XInputError(`${call.operation} is not a read the lane makes`);
  }
  const op = client.operations.get(call.operation);
  if (!op) throw new XInputError(`X's web app defines no ${call.operation}`);
  if (op.type !== 'query') throw new XInputError(`X now labels ${call.operation} a ${op.type}; the lane refuses it`);
  const flags = (list: string[]) => JSON.stringify(Object.fromEntries(list.map((name) => [name, client.flag(name)])));
  const params = new URLSearchParams({ variables: JSON.stringify(call.variables), features: flags(op.features) });
  if (op.fieldToggles.length) params.set('fieldToggles', flags(op.fieldToggles));
  return { path: `/i/api/graphql/${op.queryId}/${op.name}`, query: params.toString() };
}
