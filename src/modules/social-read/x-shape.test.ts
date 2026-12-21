import { describe, expect, it } from 'vitest';

import { shapeX } from './x-shape.js';

const user = (id: string, h: string) => ({
  __typename: 'User',
  rest_id: id,
  core: { screen_name: h, name: `Name ${h}`, created_at: 'Mon Jan 01 00:00:00 +0000 2024' },
  legacy: { followers_count: 10, friends_count: 2, statuses_count: 5, description: 'bio' },
});
const post = (id: string, h: string, text: string, extra: Record<string, unknown> = {}) => ({
  __typename: 'Tweet',
  rest_id: id,
  core: { user_results: { result: user(`u${h}`, h) } },
  views: { count: '99' },
  legacy: {
    full_text: text,
    created_at: 'Tue Dec 01 00:00:00 +0000 2026',
    reply_count: 1,
    retweet_count: 2,
    favorite_count: 3,
    quote_count: 0,
    conversation_id_str: '100',
    ...extra,
  },
});

describe('shaping an X answer', () => {
  it('keeps posts in order with author, long text, media, links and cursors, once each', () => {
    const answer = {
      data: {
        threaded_conversation_with_injections_v2: {
          instructions: [
            {
              entries: [
                {
                  content: {
                    itemContent: {
                      tweet_results: {
                        result: post('100', 'first_author', 'short', {
                          extended_entities: {
                            media: [{ type: 'photo', media_url_https: 'https://pbs.example/a.jpg' }],
                          },
                        }),
                      },
                    },
                  },
                },
                {
                  content: {
                    itemContent: {
                      tweet_results: {
                        result: {
                          __typename: 'TweetWithVisibilityResults',
                          tweet: {
                            ...post('101', 'second_author', 'cut text', {
                              in_reply_to_status_id_str: '100',
                              entities: { urls: [{ expanded_url: 'https://example.com/x' }] },
                            }),
                            note_tweet: { note_tweet_results: { result: { text: 'the whole long text' } } },
                          },
                        },
                      },
                    },
                  },
                },
                { content: { itemContent: { tweet_results: { result: post('100', 'first_author', 'short') } } } },
                {
                  content: {
                    itemContent: {
                      tweet_results: {
                        result: {
                          __typename: 'TweetTombstone',
                          tombstone: { text: { text: 'This post was deleted.' } },
                        },
                      },
                    },
                  },
                },
                { content: { cursorType: 'Bottom', value: 'next-cursor-1' } },
              ],
            },
          ],
        },
      },
    };
    const shaped = shapeX(answer);
    expect(shaped.posts.map((p) => [p.id, p.author, p.text])).toEqual([
      ['100', 'first_author', 'short'],
      ['101', 'second_author', 'the whole long text'],
    ]);
    expect(shaped.posts[0]).toMatchObject({
      likes: 3,
      views: '99',
      media: [{ type: 'photo', url: 'https://pbs.example/a.jpg' }],
    });
    expect(shaped.posts[1]).toMatchObject({ reply_to: '100', links: ['https://example.com/x'] });
    expect(shaped.unavailable).toEqual(['This post was deleted.']);
    expect(shaped.next).toBe('next-cursor-1');
  });

  it('reads accounts and lists, and passes on X errors', () => {
    const shaped = shapeX({
      data: {
        list: {
          __typename: 'List',
          id_str: '7',
          name: 'A list',
          member_count: 4,
          user_results: { result: user('u1', 'list_owner') },
        },
      },
      errors: [{ code: 88, message: 'Rate limit exceeded' }],
    });
    expect(shaped.lists).toEqual([{ id: '7', name: 'A list', members: 4, owner: 'list_owner' }]);
    expect(shaped.users[0]).toMatchObject({ id: 'u1', handle: 'list_owner', followers: 10 });
    expect(shaped.errors).toEqual(['X error 88: X rate limit reached']);
  });
});
