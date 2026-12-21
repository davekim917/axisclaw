import { describe, expect, it, vi } from 'vitest';

vi.mock('../../modules/social-read/lane.js', () => ({ liveLane: vi.fn() }));
vi.mock('../../db/sessions.js', () => ({ getSession: vi.fn(async () => undefined) }));

import type { Lane } from '../../modules/social-read/lane.js';
import type { XCall } from '../../modules/social-read/x-operations.js';
import { getRead } from '../../modules/social-read/requests.js';
import { GROUP_SCOPE_RESOURCES, lookup } from '../registry.js';
import { useLaneForTest } from './social.js';

function fakeLane() {
  const calls: unknown[] = [];
  const lane = {
    x: async (call: XCall) => (calls.push(call), { ok: true }),
    xUserId: async (h: string) => (calls.push(`resolve ${h}`), '777'),
    reddit: async (path: string, extra?: Record<string, string>) => (calls.push({ path, extra }), { ok: true }),
    status: async () => ({}),
    refusal: () => null,
  } as unknown as Lane;
  useLaneForTest(() => lane);
  return calls;
}

/** Runs a verb and waits for its queued read to finish. */
async function run(verb: string, args: Record<string, unknown>) {
  const queued = (await start(verb, args)) as { id: string; queued: boolean };
  expect(queued.queued).toBe(true);
  await vi.waitFor(() => expect(getRead(queued.id, { kind: 'host' })?.status).not.toBe('running'));
  return getRead(queued.id, { kind: 'host' });
}

async function start(verb: string, args: Record<string, unknown>) {
  const cmd = lookup(`social-${verb}`)!;
  return cmd.handler(cmd.parseArgs(args), {
    caller: 'agent',
    sessionId: 's',
    agentGroupId: 'ag',
    messagingGroupId: 'mg',
  });
}

describe('ncl social', () => {
  it('is open to a group-scope agent', () => {
    expect(GROUP_SCOPE_RESOURCES.has('social')).toBe(true);
    expect(lookup('social-x-thread')?.access).toBe('open');
  });

  it('resolves a handle before reading its timeline, and takes a numeric id as is', async () => {
    const calls = fakeLane();
    await run('x-posts', { handle: '@example_handle', kind: 'replies' });
    await run('x-follows', { 'user-id': '42', direction: 'followers' });
    expect(calls).toEqual([
      'resolve example_handle',
      expect.objectContaining({
        operation: 'UserTweetsAndReplies',
        variables: expect.objectContaining({ userId: '777' }),
      }),
      expect.objectContaining({ operation: 'Followers', variables: expect.objectContaining({ userId: '42' }) }),
    ]);
  });

  it("answers another session's read id as not found", async () => {
    fakeLane();
    const queued = (await start('x-user', { handle: 'example_handle' })) as { id: string };
    const other = lookup('social-status')!;
    await expect(
      other.handler(other.parseArgs({ id: queued.id }), {
        caller: 'agent',
        sessionId: 'another-session',
        agentGroupId: 'ag',
        messagingGroupId: 'mg',
      }),
    ).rejects.toThrow(`No social read ${queued.id} (unknown, older than an hour, or the host restarted)`);
  });

  it('refuses a handle and an id together, and a post that is not one', async () => {
    fakeLane();
    await expect(start('x-posts', { handle: 'example_handle', 'user-id': '42' })).rejects.toThrow('not both');
    await expect(start('x-thread', { id: 'https://example.com/status/1' })).rejects.toThrow('not a post id');
    await expect(start('reddit', { path: '/api/vote' })).rejects.toThrow('not a Reddit page the lane reads');
  });

  it('passes a Reddit page and its paging, and expands more comments by post', async () => {
    const calls = fakeLane();
    await run('reddit', { path: '/r/examplesub/top', after: 't3_abc123', limit: 5 });
    await run('reddit-more', { post: 'abc123', children: 'def456,ghi789' });
    expect(calls).toEqual([
      { path: '/r/examplesub/top', extra: { after: 't3_abc123', limit: '5' } },
      { path: '/api/morechildren', extra: { link_id: 't3_abc123', children: 'def456,ghi789' } },
    ]);
  });
});
