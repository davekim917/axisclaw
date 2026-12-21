// Every verb is open to every caller: each queues one read through the host lane (src/modules/social-read/lane.ts),
// which holds the sessions, allows only its read shapes and returns no response header.
import { liveLane, type Lane } from '../../modules/social-read/lane.js';
import { redditRequest } from '../../modules/social-read/reddit.js';
import { cursor, handle, numericId, postId, xCalls } from '../../modules/social-read/x-operations.js';
import { getRead, startRead, type ReadOwner } from '../../modules/social-read/requests.js';
import type { CallerContext } from '../frame.js';
import { registerResource, type CustomOperation } from '../crud.js';

let laneFor: () => Lane = liveLane;

/** Tests swap in a lane over stub dependencies. */
export function useLaneForTest(make: () => Lane): void {
  laneFor = make;
}

const text = (v: unknown): string | undefined => (v === undefined || v === null || v === '' ? undefined : String(v));
const required = (v: unknown, flag: string): string => {
  const s = text(v);
  if (!s) throw new Error(`--${flag} is required`);
  return s;
};
const show = (data: unknown) => JSON.stringify(data);

const ownerOf = (ctx: CallerContext): ReadOwner =>
  ctx.caller === 'agent'
    ? { kind: 'agent', sessionId: ctx.sessionId, agentGroupId: ctx.agentGroupId }
    : { kind: 'host' };

/** Queues one read; arguments are checked before this, so a bad one is refused at once rather than later. */
function queue(ctx: CallerContext, read: string, run: () => Promise<Record<string, unknown>>) {
  const site = read.startsWith('x-') ? 'x' : 'reddit';
  const record = startRead({ read, site, owner: ownerOf(ctx), refusal: laneFor().refusal(site) }, run);
  return {
    id: record.id,
    queued: true,
    read,
    result:
      ctx.caller === 'agent'
        ? 'arrives as a host note in this conversation; or run ncl social status --id ' + record.id
        : 'run ncl social status --id ' + record.id,
  };
}

const NEXT = {
  name: 'cursor',
  type: 'string' as const,
  description: 'The "next" value a previous read printed, for the following page.',
};

/** Checks --handle or --user-id now; the id of a handle is looked up when the read runs. */
function userIdOf(args: Record<string, unknown>): () => Promise<string> {
  const id = text(args.user_id);
  if (id && text(args.handle)) throw new Error('give --handle or --user-id, not both');
  if (id) {
    const userId = numericId(id, 'user id');
    return async () => userId;
  }
  const h = handle(required(args.handle, 'handle'));
  return () => laneFor().xUserId(h, xCalls.userByHandle);
}

const read = (op: Omit<CustomOperation, 'access' | 'formatHuman'>): CustomOperation => ({
  access: 'open',
  formatHuman: show,
  ...op,
});

registerResource({
  name: 'social',
  plural: 'social',
  table: 'sessions',
  description:
    'Read X (Twitter) and Reddit as a signed-in reader: threads, replies, search, profiles, timelines, lists, subreddits, posts and comment trees. Read-only. Each read returns an id at once; its result arrives as a host note (or: ncl social status --id <id>).',
  idColumn: 'id',
  columns: [],
  operations: {},
  customOperations: {
    'x-thread': read({
      description:
        'A post with its thread and replies. Prints posts (each with author, text, metrics, media and links, reply_to and quoted_id) and "next" for more replies.',
      args: [
        {
          name: 'id',
          type: 'string',
          description: 'The post id (the number after /status/) or a link to the post.',
          required: true,
        },
        NEXT,
      ],
      examples: ['ncl social x-thread --id 1234567890123456789'],
      handler: async (args, ctx) => {
        const call = xCalls.thread(postId(required(args.id, 'id')), cursor(text(args.cursor)));
        return queue(ctx, 'x-thread', () => laneFor().x(call));
      },
    }),
    'x-search': read({
      description:
        'Search posts or accounts with X search syntax (from:, to:, since:, until:, quoted_tweet_id:, filter:replies).',
      args: [
        { name: 'query', type: 'string', description: 'The search, as typed in X search.', required: true },
        {
          name: 'tab',
          type: 'string',
          description: 'Which results.',
          enum: ['latest', 'top', 'people', 'media'],
          default: 'latest',
        },
        NEXT,
      ],
      examples: [
        "ncl social x-search --query 'from:example_handle since:2026-12-01'",
        "ncl social x-search --query 'vector databases' --tab top",
      ],
      handler: async (args, ctx) => {
        const query = required(args.query, 'query');
        if (query.length > 500) throw new Error('--query is at most 500 characters');
        const tab = (text(args.tab) ?? 'latest') as 'latest' | 'top' | 'people' | 'media';
        const product = ({ latest: 'Latest', top: 'Top', people: 'People', media: 'Media' } as const)[tab];
        const call = xCalls.search(query, product, cursor(text(args.cursor)));
        return queue(ctx, 'x-search', () => laneFor().x(call));
      },
    }),
    'x-user': read({
      description: 'An account profile: bio, location, follower and post counts, join date.',
      args: [
        { name: 'handle', type: 'string', description: 'The handle, with or without @, or a profile link.' },
        { name: 'user_id', type: 'string', description: 'The numeric account id, instead of --handle.' },
      ],
      examples: ['ncl social x-user --handle example_handle'],
      handler: async (args, ctx) => {
        const call = text(args.user_id)
          ? xCalls.userById(numericId(String(args.user_id), 'user id'))
          : xCalls.userByHandle(handle(required(args.handle, 'handle')));
        return queue(ctx, 'x-user', () => laneFor().x(call));
      },
    }),
    'x-posts': read({
      description: "An account's timeline: its posts, posts and replies, media, or likes.",
      args: [
        { name: 'handle', type: 'string', description: 'The handle, with or without @, or a profile link.' },
        { name: 'user_id', type: 'string', description: 'The numeric account id, instead of --handle.' },
        {
          name: 'kind',
          type: 'string',
          description: 'Which timeline.',
          enum: ['posts', 'replies', 'media', 'likes'],
          default: 'posts',
        },
        NEXT,
      ],
      examples: [
        'ncl social x-posts --handle example_handle',
        'ncl social x-posts --handle example_handle --kind replies',
      ],
      handler: async (args, ctx) => {
        const userId = userIdOf(args);
        const kind = (text(args.kind) ?? 'posts') as 'posts' | 'replies' | 'media' | 'likes';
        const after = cursor(text(args.cursor));
        return queue(ctx, 'x-posts', async () => laneFor().x(xCalls.posts(await userId(), kind, after)));
      },
    }),
    'x-follows': read({
      description: "An account's followers or the accounts it follows.",
      args: [
        { name: 'handle', type: 'string', description: 'The handle, with or without @, or a profile link.' },
        { name: 'user_id', type: 'string', description: 'The numeric account id, instead of --handle.' },
        {
          name: 'direction',
          type: 'string',
          description: 'Which side.',
          enum: ['followers', 'following'],
          required: true,
        },
        NEXT,
      ],
      examples: ['ncl social x-follows --handle example_handle --direction following'],
      handler: async (args, ctx) => {
        const userId = userIdOf(args);
        const direction = String(args.direction) as 'followers' | 'following';
        const after = cursor(text(args.cursor));
        return queue(ctx, 'x-follows', async () => laneFor().x(xCalls.follows(await userId(), direction, after)));
      },
    }),
    'x-list': read({
      description: "A list's details, its latest posts, or its members.",
      args: [
        {
          name: 'id',
          type: 'string',
          description: 'The list id (the number after /i/lists/) or a link to the list.',
          required: true,
        },
        {
          name: 'part',
          type: 'string',
          description: 'What to read.',
          enum: ['posts', 'members', 'info'],
          default: 'posts',
        },
        NEXT,
      ],
      examples: ['ncl social x-list --id 1234567890123456789 --part members'],
      handler: async (args, ctx) => {
        const call = xCalls.list(
          numericId(required(args.id, 'id'), 'list id or list link'),
          (text(args.part) ?? 'posts') as 'posts' | 'members' | 'info',
          cursor(text(args.cursor)),
        );
        return queue(ctx, 'x-list', () => laneFor().x(call));
      },
    }),
    'x-engagers': read({
      description: 'The accounts that reposted or liked a post. For quotes, search quoted_tweet_id:<id>.',
      args: [
        { name: 'id', type: 'string', description: 'The post id or a link to the post.', required: true },
        { name: 'kind', type: 'string', description: 'Which accounts.', enum: ['reposts', 'likes'], required: true },
        NEXT,
      ],
      examples: ['ncl social x-engagers --id 1234567890123456789 --kind reposts'],
      handler: async (args, ctx) => {
        const call = xCalls.engagers(
          postId(required(args.id, 'id')),
          String(args.kind) as 'reposts' | 'likes',
          cursor(text(args.cursor)),
        );
        return queue(ctx, 'x-engagers', () => laneFor().x(call));
      },
    }),
    reddit: read({
      description:
        'Any Reddit listing, post with its comment tree, search, user or subreddit page, by link or path. Prints posts or comments (comments nested under replies) and "after" for the next page; a "more" item names comment ids to expand with reddit-more.',
      args: [
        {
          name: 'path',
          type: 'string',
          description:
            'A reddit.com or redd.it link, or a path such as /r/<sub>/comments/<id>; it may carry parameters such as ?sort=top&t=week.',
          required: true,
        },
        { name: 'after', type: 'string', description: 'The "after" value a previous read printed, for the next page.' },
        { name: 'limit', type: 'number', description: 'How many items, up to 100.' },
      ],
      examples: [
        'ncl social reddit --path /r/examplesub/top --limit 10',
        'ncl social reddit --path https://www.reddit.com/r/examplesub/comments/abc123/',
        "ncl social reddit --path '/search?q=vector+databases&sort=new'",
      ],
      handler: async (args, ctx) => {
        const extra: Record<string, string> = {};
        if (text(args.after)) extra.after = String(args.after);
        if (args.limit !== undefined) extra.limit = String(args.limit);
        const path = required(args.path, 'path');
        redditRequest(path, extra);
        return queue(ctx, 'reddit', () => laneFor().reddit(path, extra));
      },
    }),
    'reddit-more': read({
      description: 'Expand the comment ids a "more" item in a comment tree lists.',
      args: [
        { name: 'post', type: 'string', description: 'The post id (the part after /comments/).', required: true },
        {
          name: 'children',
          type: 'string',
          description: 'The comma-separated comment ids from the "more" item, up to 100.',
          required: true,
        },
      ],
      examples: ['ncl social reddit-more --post abc123 --children def456,ghi789'],
      handler: async (args, ctx) => {
        const extra = {
          link_id: `t3_${required(args.post, 'post').replace(/^t3_/, '')}`,
          children: required(args.children, 'children'),
        };
        redditRequest('/api/morechildren', extra);
        return queue(ctx, 'reddit-more', () => laneFor().reddit('/api/morechildren', extra));
      },
    }),
    status: read({
      description:
        'With --id: a queued read, running, done (with its result) or failed; kept for an hour. Without: whether X and Reddit reading are set up, and whether either is paused by a rate limit.',
      args: [{ name: 'id', type: 'string', description: 'The id a read printed when it was queued.' }],
      examples: ['ncl social status'],
      handler: async (args, ctx) => {
        const id = text(args.id);
        if (!id) return laneFor().status();
        const found = getRead(id, ownerOf(ctx));
        if (!found)
          throw new Error(`No social read ${id} (unknown, older than an hour, or the host restarted): read again.`);
        return found;
      },
    }),
  },
});
