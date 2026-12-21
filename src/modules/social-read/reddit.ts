/**
 * The Reddit reads the lane makes: www.reddit.com's own `.json` view of a listing, a post with its comment tree, a
 * search, a user or subreddit page, and the comment expansion the web app uses. Each read is one of these path shapes,
 * whatever subreddit, post or user it names; anything else, and any parameter not listed, is refused.
 */
import { ReadRefusal } from './diagnostics.js';

import { redditErrorMeanings } from './diagnostics.js';

export const REDDIT_ORIGIN = 'https://www.reddit.com';

class RedditInputError extends ReadRefusal {}

const SUB = '[A-Za-z0-9][A-Za-z0-9_]{1,20}(?:\\+[A-Za-z0-9][A-Za-z0-9_]{1,20})*';
const ID = '[a-z0-9]{1,12}';
const SLUG = '[A-Za-z0-9_-]{1,300}';
const SORT = '(?:hot|new|top|rising|controversial|best)';

/** The path shapes read, without the `.json` the lane adds. */
const REDDIT_READ_PATHS: ReadonlyArray<{ what: string; re: RegExp }> = [
  { what: 'front page', re: new RegExp(`^/(?:${SORT})?$`) },
  {
    what: 'subreddit listing or page',
    re: new RegExp(`^/r/${SUB}(?:/(?:${SORT}|gilded|search|about(?:/(?:rules|moderators))?))?$`),
  },
  { what: 'subreddit wiki', re: new RegExp(`^/r/${SUB}/wiki(?:/[A-Za-z0-9_-]{1,100}){0,5}$`) },
  { what: 'post and comments', re: new RegExp(`^(?:/r/${SUB})?/comments/${ID}(?:/${SLUG}(?:/${ID})?)?$`) },
  { what: 'crossposts', re: new RegExp(`^/r/${SUB}/duplicates/${ID}(?:/${SLUG})?$`) },
  { what: 'user page', re: /^\/user\/[A-Za-z0-9_-]{3,20}(?:\/(?:overview|submitted|comments|about))?$/ },
  { what: 'search', re: /^\/search$/ },
  { what: 'subreddit directory', re: /^\/subreddits\/(?:popular|new|search)$/ },
  { what: 'domain listing', re: new RegExp(`^/domain/[A-Za-z0-9-]{1,63}(?:\\.[A-Za-z0-9-]{1,63}){1,8}(?:/${SORT})?$`) },
  { what: 'more comments', re: /^\/api\/morechildren$/ },
  { what: 'items by id', re: /^\/api\/info$/ },
  { what: 'posts by id', re: new RegExp(`^/by_id/t3_${ID}(?:,t3_${ID}){0,99}$`) },
];

const FULLNAME = /^t[1-6]_[a-z0-9]{1,12}$/;
const PARAMS: Record<string, (v: string) => boolean> = {
  limit: (v) => /^\d{1,3}$/.test(v) && Number(v) >= 1 && Number(v) <= 100,
  after: (v) => FULLNAME.test(v),
  before: (v) => FULLNAME.test(v),
  count: (v) => /^\d{1,5}$/.test(v),
  sort: (v) => /^(?:hot|new|top|rising|controversial|confidence|old|qa|random|relevance|comments|best)$/.test(v),
  t: (v) => /^(?:hour|day|week|month|year|all)$/.test(v),
  q: (v) => v.length >= 1 && v.length <= 512,
  restrict_sr: (v) => /^(?:on|off|1|0|true|false)$/.test(v),
  type: (v) => /^(?:link|sr|user|comment)(?:,(?:link|sr|user|comment))*$/.test(v),
  include_over_18: (v) => /^(?:on|off|1|0|true|false)$/.test(v),
  depth: (v) => /^\d{1,2}$/.test(v),
  context: (v) => /^\d$/.test(v),
  link_id: (v) => /^t3_[a-z0-9]{1,12}$/.test(v),
  children: (v) => /^[a-z0-9]{1,12}(?:,[a-z0-9]{1,12}){0,99}$/.test(v),
  id: (v) => /^t[1-6]_[a-z0-9]{1,12}(?:,t[1-6]_[a-z0-9]{1,12}){0,99}$/.test(v),
  url: (v) => v.length <= 2000 && /^https?:\/\/[^\s]+$/.test(v),
};

/**
 * The request for a Reddit link or path: a reddit.com or redd.it link, or a path such as `/r/<sub>/comments/<id>`,
 * with any query parameters it carries. Refuses a path outside the read shapes or a parameter not listed.
 */
export function redditRequest(raw: string, extra: Record<string, string> = {}): { path: string; query: string } {
  const input = raw.trim();
  let url: URL;
  try {
    url = new URL(input.startsWith('/') ? input : input.includes('://') ? input : `/${input}`, REDDIT_ORIGIN);
  } catch {
    throw new RedditInputError(`not a Reddit link or path: "${input.slice(0, 80)}"`);
  }
  const host = url.hostname.toLowerCase();
  let path = url.pathname;
  if (host === 'redd.it') path = `/comments${path}`;
  else if (!/^(?:(?:www|old|new|np|m)\.)?reddit\.com$/.test(host)) {
    throw new RedditInputError(`not a Reddit link: ${host}`);
  }
  path = path.replace(/\.json$/, '').replace(/\/+$/, '') || '/';
  path = path.replace(/^\/u\//, '/user/');
  if (!REDDIT_READ_PATHS.some(({ re }) => re.test(path))) {
    throw new RedditInputError(
      `"${path.slice(0, 120)}" is not a Reddit page the lane reads (a listing, post, search, user or subreddit page)`,
    );
  }
  const params = new URLSearchParams();
  for (const [key, value] of [...url.searchParams.entries(), ...Object.entries(extra)]) {
    const ok = Object.hasOwn(PARAMS, key) ? PARAMS[key] : undefined;
    if (!ok) throw new RedditInputError(`parameter "${key.slice(0, 40)}" is not one the lane passes to Reddit`);
    if (!ok(value)) throw new RedditInputError(`parameter "${key}" has a value Reddit does not take here`);
    params.set(key, value);
  }
  if (path === '/api/morechildren') {
    if (!params.has('link_id') || !params.has('children')) {
      throw new RedditInputError('more comments needs the post (link_id=t3_<id>) and the comment ids (children=a,b)');
    }
    params.set('api_type', 'json');
  }
  params.set('raw_json', '1');
  return { path: path === '/' ? '/.json' : `${path}.json`, query: params.toString() };
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);
const iso = (v: unknown): string | undefined => (typeof v === 'number' ? new Date(v * 1000).toISOString() : undefined);
const cap = (s: string | undefined, n: number) =>
  s && s.length > n ? `${s.slice(0, n)}… [cut at ${n} characters]` : s;

function compact<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined && v !== '')) as T;
}

function thing(value: unknown, depth = 0): unknown {
  const t = obj(value);
  const d = obj(t?.data);
  if (!t || !d) return undefined;
  switch (t.kind) {
    case 't1':
      return compact({
        type: 'comment',
        id: str(d.id),
        author: str(d.author),
        score: num(d.score),
        created: iso(d.created_utc),
        body: cap(str(d.body), 4000),
        parent: str(d.parent_id),
        post: str(d.link_id),
        subreddit: str(d.subreddit),
        permalink: str(d.permalink),
        replies: depth < 12 ? listing(d.replies, depth + 1).items : undefined,
        replies_not_shown:
          depth >= 12 && obj(d.replies) ? 'deeper replies: read this comment by its permalink' : undefined,
      });
    case 't3':
      return compact({
        type: 'post',
        id: str(d.id),
        subreddit: str(d.subreddit),
        title: str(d.title),
        author: str(d.author),
        score: num(d.score),
        upvote_ratio: num(d.upvote_ratio),
        comments: num(d.num_comments),
        created: iso(d.created_utc),
        flair: str(d.link_flair_text),
        over_18: d.over_18 === true || undefined,
        url: str(d.url_overridden_by_dest) ?? str(d.url),
        permalink: str(d.permalink),
        text: cap(str(d.selftext), 8000),
        crosspost_of: str(obj((d.crosspost_parent_list as unknown[] | undefined)?.[0])?.permalink),
      });
    case 't2':
      return compact({
        type: 'user',
        name: str(d.name),
        created: iso(d.created_utc),
        post_karma: num(d.link_karma),
        comment_karma: num(d.comment_karma),
        bio: cap(str(obj(d.subreddit)?.public_description), 2000),
      });
    case 't5':
      return compact({
        type: 'subreddit',
        name: str(d.display_name),
        title: str(d.title),
        subscribers: num(d.subscribers),
        created: iso(d.created_utc),
        over_18: d.over18 === true || undefined,
        description: cap(str(d.public_description), 2000),
        sidebar: cap(str(d.description), 6000),
      });
    case 'more':
      return compact({
        type: 'more',
        count: num(d.count),
        parent: str(d.parent_id),
        children: Array.isArray(d.children)
          ? (d.children as unknown[]).filter((c) => typeof c === 'string').slice(0, 100)
          : undefined,
      });
    case 'wikipage':
      return compact({ type: 'wiki', revised: iso(d.revision_date), text: cap(str(d.content_md), 30000) });
    default:
      return { type: 'unrecognised item' };
  }
}

function listing(value: unknown, depth = 0): { items: unknown[]; after?: string; before?: string } {
  const l = obj(value);
  const d = obj(l?.data);
  if (l?.kind !== 'Listing' || !d || !Array.isArray(d.children)) return { items: [] };
  return compact({
    items: (d.children as unknown[]).map((c) => thing(c, depth)).filter((x) => x !== undefined),
    after: str(d.after),
    before: str(d.before),
  });
}

/** The parts of Reddit's answer a reader needs, for every answer shape the read paths return. */
export function shapeReddit(answer: unknown): Record<string, unknown> {
  if (Array.isArray(answer) && answer.length === 2) {
    const [post, comments] = answer.map((a) => listing(a));
    return { post: post.items[0], comments: comments.items };
  }
  const a = obj(answer);
  if (a?.kind === 'Listing') return listing(a);
  const things = obj(obj(a?.json)?.data)?.things;
  if (Array.isArray(things)) return { items: things.map((t) => thing(t)).filter((x) => x !== undefined) };
  const errors = obj(a?.json)?.errors;
  if (Array.isArray(errors) && errors.length) return { errors: redditErrorMeanings(errors) };
  const single = thing(a);
  return single ? { item: single } : { unrecognised: 'Reddit answered in a shape the lane does not read' };
}
