import { describe, expect, it } from 'vitest';

import { chunkUrls, loadXWebClient, type XWebDeps } from './x-web-client.js';

const ASSETS = 'https://abs.twimg.com/responsive-web/client-web/';
const BEARER = `AAAAAAAAAAAAAAAAAAAAA${'Exampl3Bearer'.repeat(5)}`;
const op = (id: string, name: string, type = 'query', features = '"feature_a","feature_b"', toggles = '') =>
  `e.exports={queryId:"${id}",operationName:"${name}",operationType:"${type}",metadata:{featureSwitches:[${features}],fieldToggles:[${toggles}]}}`;

const HTML = [
  `<script src="${ASSETS}main.abc123def.js"></script>`,
  '<script>"feature_a":{"value":true},"feature_b":{"value":false},"toggle_c":{"value":true}</script>',
  '<script>e=>e+"."+({11:"shared~bundle.Lists~bundle.Search",22:"bundle.Profile",33:"0123456789abcdef"}[e]||e)+"."+{11:"aaaaaaaaaaaa1111",22:"bbbbbbbbbbbb2222",33:"cccccccccccc3333"}[e]+"a.js"</script>',
].join('');

function deps(scripts: Record<string, string>): XWebDeps & { fetched: string[] } {
  const fetched: string[] = [];
  return {
    fetched,
    fetchDocument: async () => ({ documentElement: { outerHTML: HTML } }),
    fetchText: async (url) => {
      fetched.push(url);
      if (!(url in scripts)) throw new Error(`HTTP 404 ${url}`);
      return scripts[url];
    },
    createTransaction: async () => ({ generateTransactionId: async (m, p) => `tid:${m}:${p}` }),
  };
}

const MAIN = `${ASSETS}main.abc123def.js`;
const LISTS = `${ASSETS}shared~bundle.Lists~bundle.Search.aaaaaaaaaaaa1111a.js`;
const PROFILE = `${ASSETS}bundle.Profile.bbbbbbbbbbbb2222a.js`;

describe('reading X web app metadata', () => {
  it('lists named chunks shared-first, skipping hash values that look like names', () => {
    expect(chunkUrls(HTML)).toEqual([LISTS, PROFILE]);
  });

  it('finds each wanted operation across main and chunks, with its features, the bearer and the transaction id', async () => {
    const d = deps({
      [MAIN]: `l(){return"${BEARER}"}${op('qidThread1', 'TweetDetail')}`,
      [LISTS]: op('qidList22', 'ListMembers', 'query', '"feature_a"', '"toggle_c"'),
    });
    const c = await loadXWebClient(d, ['TweetDetail', 'ListMembers'], 1000);
    expect(c.bearer).toBe(BEARER);
    expect(c.operations.get('ListMembers')).toEqual({
      queryId: 'qidList22',
      name: 'ListMembers',
      type: 'query',
      features: ['feature_a'],
      fieldToggles: ['toggle_c'],
    });
    expect([c.flag('feature_a'), c.flag('feature_b'), c.flag('unknown')]).toEqual([true, false, false]);
    expect(await c.transactionId('GET', '/p')).toBe('tid:GET:/p');
    expect(d.fetched).toEqual([MAIN, LISTS, PROFILE]);
  });

  it('stops reading chunks once every wanted operation is found', async () => {
    const d = deps({ [MAIN]: `"${BEARER}"${op('q1', 'TweetDetail')}` });
    await loadXWebClient(d, ['TweetDetail']);
    expect(d.fetched).toEqual([MAIN]);
  });

  it('refuses when an operation is defined nowhere, and says when scripts could not be read', async () => {
    await expect(
      loadXWebClient(deps({ [MAIN]: `"${BEARER}"`, [LISTS]: '', [PROFILE]: '' }), ['Followers']),
    ).rejects.toThrow("X's web app no longer defines Followers");
    await expect(loadXWebClient(deps({ [MAIN]: `"${BEARER}"` }), ['Followers'])).rejects.toThrow(
      "2 of X's web app scripts could not be read",
    );
  });

  it('refuses a main script with no bearer', async () => {
    await expect(loadXWebClient(deps({ [MAIN]: op('q1', 'TweetDetail') }), ['TweetDetail'])).rejects.toThrow(
      'no web bearer',
    );
  });
});
