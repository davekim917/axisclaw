import { describe, expect, it } from 'vitest';

import { handle, postId, xCalls, xRequestPath, type XCall } from './x-operations.js';
import type { XOperation, XWebClient } from './x-web-client.js';

function client(ops: XOperation[]): XWebClient {
  return {
    bearer: 'b',
    operations: new Map(ops.map((o) => [o.name, o])),
    flag: (name) => name === 'feature_on',
    transactionId: async () => 'tid',
    loadedAt: 0,
  };
}

describe('X read inputs', () => {
  it.each([
    ['1234567890123456789', '1234567890123456789'],
    ['https://x.com/example_handle/status/1234567890123456789?s=20', '1234567890123456789'],
    ['https://twitter.com/i/web/status/42', '42'],
  ])('reads post id %s', (raw, id) => expect(postId(raw)).toBe(id));

  it.each(['12ab', 'https://x.com/example_handle', 'https://evil.example/status/1'])('refuses %s as a post', (raw) =>
    expect(() => postId(raw)).toThrow(/not a post id/),
  );

  it('reads handles from @name or a profile link, and refuses anything longer than X allows', () => {
    expect(handle('@example_handle')).toBe('example_handle');
    expect(handle('https://x.com/example_handle/')).toBe('example_handle');
    expect(() => handle('a_handle_far_too_long')).toThrow(/not a handle/);
  });
});

describe('the X request for a call', () => {
  const thread = {
    queryId: 'qid1',
    name: 'TweetDetail',
    type: 'query',
    features: ['feature_on', 'feature_off'],
    fieldToggles: ['feature_on'],
  };

  it('is a GET path naming the query id and operation, with the web app flags', () => {
    const { path, query } = xRequestPath(client([thread]), xCalls.thread('42', 'cur-1'));
    expect(path).toBe('/i/api/graphql/qid1/TweetDetail');
    const params = new URLSearchParams(query);
    expect(JSON.parse(params.get('variables')!)).toMatchObject({ focalTweetId: '42', cursor: 'cur-1' });
    expect(JSON.parse(params.get('features')!)).toEqual({ feature_on: true, feature_off: false });
    expect(JSON.parse(params.get('fieldToggles')!)).toEqual({ feature_on: true });
  });

  it('refuses an operation outside the read table, even one X defines', () => {
    const write = { queryId: 'qid9', name: 'CreateTweet', type: 'mutation', features: [], fieldToggles: [] };
    expect(() =>
      xRequestPath(client([write]), { operation: 'CreateTweet', variables: {} } as unknown as XCall),
    ).toThrow('CreateTweet is not a read the lane makes');
  });

  it('refuses a read-table operation X now labels a mutation', () => {
    expect(() => xRequestPath(client([{ ...thread, type: 'mutation' }]), xCalls.thread('42'))).toThrow(
      'X now labels TweetDetail a mutation',
    );
  });
});
