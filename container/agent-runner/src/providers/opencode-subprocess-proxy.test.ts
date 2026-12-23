import { describe, expect, it } from 'bun:test';

import { routeHostsThroughGateway } from './opencode-subprocess-proxy.js';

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
