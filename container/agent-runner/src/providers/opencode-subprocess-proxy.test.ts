import { describe, expect, it } from 'bun:test';

import { inBothProxySpellings, routeHostsThroughGateway, subprocessProxy } from './opencode-subprocess-proxy.js';

const BEDROCK = 'bedrock-runtime.us-east-2.amazonaws.com';

describe('routeHostsThroughGateway', () => {
  it.each([
    ['api.subq.ai', 'subq.ai', true],
    ['api.subq.ai', '.subq.ai', true],
    ['api.subq.ai', 'api.subq.ai', true],
    ['api.subq.ai', '*.subq.ai', false],
    ['api.subq.ai', 'notsubq.ai', false],
    [BEDROCK, 'amazonaws.com', true],
    [BEDROCK, 'us-east-2.amazonaws.com', true],
    [BEDROCK, '*.amazonaws.com', false],
  ])(
    'for %s, takes NO_PROXY entry %p off the server: %p (Bun bypasses the proxy for exactly these)',
    (host, entry, removed) => {
      const env = { NO_PROXY: `localhost,${entry}`, no_proxy: `localhost,${entry}` };
      routeHostsThroughGateway(env, [host]);
      const kept = removed ? 'localhost' : `localhost,${entry}`;
      expect(env).toEqual({ NO_PROXY: kept, no_proxy: kept });
    },
  );

  it('refuses when NO_PROXY is *, which no entry removal can undo', () => {
    expect(() => routeHostsThroughGateway({ NO_PROXY: '*' }, ['api.subq.ai'])).toThrow(
      /api\.subq\.ai cannot authenticate/,
    );
  });

  it('judges a host by the list Bun reads: a non-empty no_proxy hides NO_PROXY', () => {
    const env = { NO_PROXY: '*', no_proxy: 'localhost' };
    routeHostsThroughGateway(env, [BEDROCK]);
    expect(env).toEqual({ NO_PROXY: '*', no_proxy: 'localhost' });
  });

  it('leaves the lists alone when the config names no endpoint of its own', () => {
    const env = { NO_PROXY: 'localhost,amazonaws.com' };
    routeHostsThroughGateway(env, []);
    expect(env.NO_PROXY).toBe('localhost,amazonaws.com');
  });
});

describe("a tool server's own proxy settings", () => {
  it('go under both spellings, and two different ones stay as given', () => {
    expect(inBothProxySpellings({ NO_PROXY: 'own.test', https_proxy: 'http://own.test:1', A: 'b' })).toEqual({
      NO_PROXY: 'own.test',
      no_proxy: 'own.test',
      HTTPS_PROXY: 'http://own.test:1',
      https_proxy: 'http://own.test:1',
      A: 'b',
    });
    expect(inBothProxySpellings({ NO_PROXY: 'a.test', no_proxy: 'b.test' })).toEqual({
      NO_PROXY: 'a.test',
      no_proxy: 'b.test',
    });
  });

  it.each(['http://own.test:1', ''])('reach a local server under both spellings: HTTPS_PROXY %p', (value) => {
    const entry = { environment: { HTTPS_PROXY: value } };
    subprocessProxy(undefined).local(entry);
    expect(entry.environment).toEqual({ HTTPS_PROXY: value, https_proxy: value } as never);
  });

  it("win over the container's lists, which a server without its own gets back", () => {
    const proxy = subprocessProxy('{"NO_PROXY":"upper.test","no_proxy":"lower.test"}');
    const own = { environment: { no_proxy: 'own.test' } };
    const none: { environment?: Record<string, string> } = {};
    proxy.local(own);
    proxy.local(none);
    expect(own.environment).toEqual({ NO_PROXY: 'own.test', no_proxy: 'own.test' } as never);
    expect(none.environment).toEqual({ NO_PROXY: 'upper.test', no_proxy: 'lower.test' });
  });
});
