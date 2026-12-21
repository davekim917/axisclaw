import * as fs from 'fs';
import { describe, expect, it } from 'vitest';

import { LANE } from './lane.js';
import { redditRequest } from './reddit.js';
import { X_READ_OPERATIONS } from './x-operations.js';

interface Target {
  kind: string;
  hostPattern: string;
  pathPattern: string;
  method?: string;
}
interface Rule {
  action: string;
  enabled: boolean;
  requireApproval: boolean;
  identities: Array<{ agentIdentifier: string }>;
  targets: Target[];
}

const { rules } = JSON.parse(
  fs.readFileSync(new URL('../../../docs/onecli-rules/social-read.json', import.meta.url), 'utf8'),
) as { rules: Rule[] };

/** OneCLI's path match for the shapes the record uses: exact, `/p/*`, `/p*`, and a mid-path `*` segment. */
function pathMatches(path: string, pattern: string): boolean {
  if (pattern === '*') return true;
  if (pattern.slice(0, -1).includes('*')) {
    const p = path.split('/');
    const q = pattern.split('/');
    return p.length === q.length && q.every((seg, i) => seg === '*' || seg === p[i]);
  }
  if (pattern.endsWith('/*')) {
    const prefix = pattern.slice(0, -2);
    return path === prefix || path.startsWith(`${prefix}/`);
  }
  if (pattern.endsWith('*')) return path.startsWith(pattern.slice(0, -1));
  return path === pattern;
}

function decide(agent: string, host: string, method: string, path: string): string | null {
  for (const rule of rules) {
    if (!rule.identities.some((i) => i.agentIdentifier === agent)) continue;
    if (
      rule.targets.some(
        (t) => t.hostPattern === host && (!t.method || t.method === method) && pathMatches(path, t.pathPattern),
      )
    ) {
      return rule.action;
    }
  }
  return null;
}

describe('the gateway rules behind the social read lane', () => {
  it('are allow-then-block pairs for each lane identity alone, enabled, with no approval', () => {
    expect(rules.map((r) => [r.identities.map((i) => i.agentIdentifier), r.action])).toEqual([
      [[LANE.x.agent], 'allow'],
      [[LANE.x.agent], 'block'],
      [[LANE.reddit.agent], 'allow'],
      [[LANE.reddit.agent], 'block'],
    ]);
    for (const r of rules) expect(r).toMatchObject({ enabled: true, requireApproval: false });
    for (const r of rules.filter((x) => x.action === 'allow')) for (const t of r.targets) expect(t.method).toBe('GET');
  });

  it('allow exactly the X read operations, and refuse writes and unlisted operations', () => {
    const allowed = rules[0].targets.map((t) => t.pathPattern.split('/').pop());
    expect(allowed.sort()).toEqual([...X_READ_OPERATIONS].sort());
    expect(decide(LANE.x.agent, 'x.com', 'GET', '/i/api/graphql/qid1/TweetDetail')).toBe('allow');
    expect(decide(LANE.x.agent, 'x.com', 'POST', '/i/api/graphql/qid1/TweetDetail')).toBe('block');
    expect(decide(LANE.x.agent, 'x.com', 'GET', '/i/api/graphql/qid1/CreateTweet')).toBe('block');
    expect(decide(LANE.x.agent, 'x.com', 'GET', '/i/api/1.1/dm/inbox_initial_state.json')).toBe('block');
  });

  it("allow every Reddit path the lane builds, and refuse Reddit's writes and inbox", () => {
    for (const link of [
      '/',
      '/top',
      '/r/examplesub/new',
      '/r/examplesub/comments/abc123/a_title/def456',
      '/comments/abc123',
      '/user/example_user/comments',
      '/search?q=x',
      '/subreddits/search?q=x',
      '/domain/example.com',
      '/by_id/t3_abc123',
      '/api/info?id=t3_abc123',
      '/api/morechildren?link_id=t3_abc123&children=def456',
    ]) {
      expect([link, decide(LANE.reddit.agent, 'www.reddit.com', 'GET', redditRequest(link).path)]).toEqual([
        link,
        'allow',
      ]);
    }
    expect(decide(LANE.reddit.agent, 'www.reddit.com', 'POST', '/api/vote')).toBe('block');
    expect(decide(LANE.reddit.agent, 'www.reddit.com', 'POST', '/r/examplesub.json')).toBe('block');
    expect(decide(LANE.reddit.agent, 'www.reddit.com', 'GET', '/message/inbox.json')).toBe('block');
  });
});
