/**
 * X's GraphQL answers nest each post several levels deep and change shape often, so this walks the whole answer and
 * keeps what a reader needs: posts, accounts, lists, unavailable posts and the paging cursors, in the order X gave them.
 */

import { xErrorMeanings } from './diagnostics.js';

type Obj = Record<string, unknown>;

interface XPost {
  id: string;
  author?: string;
  created_at?: string;
  text?: string;
  reply_to?: string;
  reply_to_user?: string;
  conversation_id?: string;
  quoted_id?: string;
  repost_of?: string;
  replies?: number;
  reposts?: number;
  quotes?: number;
  likes?: number;
  views?: string;
  lang?: string;
  media?: Array<{ type?: string; url?: string; video?: string }>;
  links?: string[];
}

interface XUser {
  id: string;
  handle?: string;
  name?: string;
  bio?: string;
  location?: string;
  followers?: number;
  following?: number;
  posts?: number;
  created_at?: string;
  verified?: boolean;
  protected?: boolean;
}

interface XList {
  id: string;
  name?: string;
  description?: string;
  members?: number;
  subscribers?: number;
  owner?: string;
}

export interface XShaped {
  posts: XPost[];
  users: XUser[];
  lists: XList[];
  unavailable: string[];
  next?: string;
  previous?: string;
  errors?: string[];
}

const obj = (v: unknown): Obj | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);
const at = (v: unknown, ...path: string[]): unknown => path.reduce<unknown>((o, k) => obj(o)?.[k], v);

function userOf(node: Obj): XUser | undefined {
  const id = str(node.rest_id);
  if (!id) return undefined;
  const legacy = obj(node.legacy) ?? {};
  return {
    id,
    handle: str(at(node, 'core', 'screen_name')) ?? str(legacy.screen_name),
    name: str(at(node, 'core', 'name')) ?? str(legacy.name),
    bio: str(at(node, 'profile_bio', 'description')) ?? str(legacy.description),
    location: str(at(node, 'location', 'location')) ?? str(legacy.location),
    followers: num(legacy.followers_count),
    following: num(legacy.friends_count),
    posts: num(legacy.statuses_count),
    created_at: str(at(node, 'core', 'created_at')) ?? str(legacy.created_at),
    verified: typeof node.is_blue_verified === 'boolean' ? node.is_blue_verified : undefined,
    protected: (at(node, 'privacy', 'protected') ?? legacy.protected) === true || undefined,
  };
}

function handleOf(userResult: unknown): string | undefined {
  const u = obj(at(userResult, 'result'));
  return u ? userOf(u)?.handle : undefined;
}

function postOf(node: Obj): XPost | undefined {
  const id = str(node.rest_id);
  const legacy = obj(node.legacy);
  if (!id || !legacy) return undefined;
  const media = (
    Array.isArray(at(legacy, 'extended_entities', 'media'))
      ? (at(legacy, 'extended_entities', 'media') as unknown[])
      : []
  )
    .map(obj)
    .filter((m): m is Obj => !!m)
    .map((m) => {
      const variants = (
        Array.isArray(at(m, 'video_info', 'variants')) ? (at(m, 'video_info', 'variants') as unknown[]) : []
      )
        .map(obj)
        .filter((v): v is Obj => !!v && v.content_type === 'video/mp4')
        .sort((a, b) => (num(b.bitrate) ?? 0) - (num(a.bitrate) ?? 0));
      return { type: str(m.type), url: str(m.media_url_https), video: str(variants[0]?.url) };
    });
  const links = (Array.isArray(at(legacy, 'entities', 'urls')) ? (at(legacy, 'entities', 'urls') as unknown[]) : [])
    .map((u) => str(at(u, 'expanded_url')))
    .filter((u): u is string => !!u);
  return {
    id,
    author: handleOf(at(node, 'core', 'user_results')),
    created_at: str(legacy.created_at),
    text: str(at(node, 'note_tweet', 'note_tweet_results', 'result', 'text')) ?? str(legacy.full_text),
    reply_to: str(legacy.in_reply_to_status_id_str),
    reply_to_user: str(legacy.in_reply_to_screen_name),
    conversation_id: str(legacy.conversation_id_str),
    quoted_id: str(legacy.quoted_status_id_str),
    repost_of:
      str(at(legacy, 'retweeted_status_result', 'result', 'rest_id')) ??
      str(at(legacy, 'retweeted_status_result', 'result', 'tweet', 'rest_id')),
    replies: num(legacy.reply_count),
    reposts: num(legacy.retweet_count),
    quotes: num(legacy.quote_count),
    likes: num(legacy.favorite_count),
    views: str(at(node, 'views', 'count')),
    lang: str(legacy.lang),
    media: media.length ? media : undefined,
    links: links.length ? links : undefined,
  };
}

function listOf(node: Obj): XList | undefined {
  const id = str(node.id_str);
  if (!id) return undefined;
  return {
    id,
    name: str(node.name),
    description: str(node.description),
    members: num(node.member_count),
    subscribers: num(node.subscriber_count),
    owner: handleOf(node.user_results),
  };
}

function compact<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

export function shapeX(answer: unknown): XShaped {
  const out: XShaped = { posts: [], users: [], lists: [], unavailable: [] };
  const seen = new Set<string>();
  const visit = (value: unknown, depth: number): void => {
    if (depth > 60) return;
    if (Array.isArray(value)) {
      for (const v of value) visit(v, depth + 1);
      return;
    }
    const node = obj(value);
    if (!node) return;
    const type = node.__typename;
    if (type === 'Tweet') {
      const post = postOf(node);
      if (post && !seen.has(`p${post.id}`)) {
        seen.add(`p${post.id}`);
        out.posts.push(compact(post));
      }
    } else if (type === 'User') {
      const user = userOf(node);
      if (user && !seen.has(`u${user.id}`)) {
        seen.add(`u${user.id}`);
        out.users.push(compact(user));
      }
    } else if (type === 'List') {
      const list = listOf(node);
      if (list && !seen.has(`l${list.id}`)) {
        seen.add(`l${list.id}`);
        out.lists.push(compact(list));
      }
    } else if (type === 'TweetTombstone' || type === 'TweetUnavailable') {
      out.unavailable.push(
        str(at(node, 'tombstone', 'text', 'text')) ?? str(node.reason) ?? 'This post is unavailable.',
      );
    }
    const cursorType = str(node.cursorType);
    const cursorValue = str(node.value);
    if (cursorType && cursorValue) {
      if (cursorType === 'Bottom' || cursorType === 'ShowMoreThreads' || cursorType === 'ShowMore')
        out.next ??= cursorValue;
      else if (cursorType === 'Top') out.previous ??= cursorValue;
    }
    for (const v of Object.values(node)) if (v && typeof v === 'object') visit(v, depth + 1);
  };
  visit(at(answer, 'data'), 0);
  const errors = xErrorMeanings(obj(answer)?.errors);
  if (errors.length) out.errors = errors;
  return out;
}
