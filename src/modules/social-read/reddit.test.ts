import { describe, expect, it } from 'vitest';

import { redditRequest, shapeReddit } from './reddit.js';

describe('the Reddit request for a link or path', () => {
  it.each([
    ['/r/examplesub', '/r/examplesub.json'],
    ['https://www.reddit.com/r/examplesub/top/?t=week', '/r/examplesub/top.json'],
    ['https://old.reddit.com/r/examplesub/comments/abc123/a_title/', '/r/examplesub/comments/abc123/a_title.json'],
    ['https://redd.it/abc123', '/comments/abc123.json'],
    ['/u/example_user/submitted', '/user/example_user/submitted.json'],
    ['/search?q=vector+db&sort=new', '/search.json'],
    ['/', '/.json'],
    ['/r/examplesub/wiki/index', '/r/examplesub/wiki/index.json'],
  ])('%s reads %s', (raw, path) => {
    expect(redditRequest(raw).path).toBe(path);
  });

  it('passes listed parameters and adds raw_json', () => {
    const { query } = redditRequest('/r/examplesub/top?t=week', { limit: '5', after: 't3_abc123' });
    expect(Object.fromEntries(new URLSearchParams(query))).toEqual({
      t: 'week',
      limit: '5',
      after: 't3_abc123',
      raw_json: '1',
    });
  });

  it.each([
    ['/api/vote', /not a Reddit page the lane reads/],
    ['/message/inbox', /not a Reddit page the lane reads/],
    ['/r/examplesub/api/subscribe', /not a Reddit page the lane reads/],
    ['/comments/abc123/a%2Fb/def456', /not a Reddit page the lane reads/],
    ['/r/examplesub?uh=xyz', /parameter "uh" is not one/],
    ['/r/examplesub?__proto__=x', /parameter "__proto__" is not one/],
    ['/r/examplesub?constructor=x', /parameter "constructor" is not one/],
    ['/r/examplesub?toString=x', /parameter "toString" is not one/],
    ['/r/examplesub?hasOwnProperty=x', /parameter "hasOwnProperty" is not one/],
    ['/r/examplesub?limit=500', /parameter "limit" has a value/],
    ['https://reddit.example.com/r/examplesub', /not a Reddit link/],
    ['/api/morechildren?link_id=t3_abc', /needs the post/],
  ])('refuses %s', (raw, reason) => {
    expect(() => redditRequest(raw)).toThrow(reason);
  });
});

describe('shaping a Reddit answer', () => {
  const comment = (id: string, body: string, replies: unknown = '') => ({
    kind: 't1',
    data: { id, author: `author_${id}`, body, score: 2, created_utc: 1767225600, parent_id: 't3_p1', replies },
  });

  it('nests a comment tree under its post and keeps "more" stubs', () => {
    const shaped = shapeReddit([
      {
        kind: 'Listing',
        data: {
          children: [
            { kind: 't3', data: { id: 'p1', title: 'A post', author: 'op', num_comments: 3, selftext: 'body' } },
          ],
        },
      },
      {
        kind: 'Listing',
        data: {
          children: [
            comment('c1', 'top', { kind: 'Listing', data: { children: [comment('c2', 'reply')] } }),
            { kind: 'more', data: { count: 7, parent_id: 't3_p1', children: ['c3', 'c4'] } },
          ],
        },
      },
    ]);
    expect(shaped.post).toMatchObject({ type: 'post', id: 'p1', title: 'A post', comments: 3, text: 'body' });
    expect(shaped.comments).toEqual([
      expect.objectContaining({
        id: 'c1',
        created: '2026-01-01T00:00:00.000Z',
        replies: [expect.objectContaining({ id: 'c2', body: 'reply' })],
      }),
      { type: 'more', count: 7, parent: 't3_p1', children: ['c3', 'c4'] },
    ]);
  });

  it('reads a listing with its cursor and expanded comments', () => {
    expect(shapeReddit({ kind: 'Listing', data: { after: 't3_p9', children: [comment('c1', 'x')] } })).toMatchObject({
      after: 't3_p9',
      items: [{ type: 'comment', id: 'c1' }],
    });
    expect(shapeReddit({ json: { data: { things: [comment('c5', 'more')] } } })).toMatchObject({
      items: [{ type: 'comment', id: 'c5', body: 'more' }],
    });
  });
});
