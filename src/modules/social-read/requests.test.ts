import { describe, expect, it, vi } from 'vitest';

vi.mock('../../db/sessions.js', () => ({ getSession: vi.fn() }));
vi.mock('../approvals/primitive.js', () => ({ notifyAgent: vi.fn() }));
vi.mock('../../log.js', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { ReadRefusal } from './diagnostics.js';
import { getRead, NOTE_MAX_CHARS, noteFor, startRead, type ReadDeps, type ReadOwner } from './requests.js';

const T0 = 1_000_000;
const HOST: ReadOwner = { kind: 'host' };
const agent = (sessionId: string, agentGroupId = 'ag-1'): ReadOwner => ({ kind: 'agent', sessionId, agentGroupId });

function deps(start = T0) {
  const notes: Array<[string, string]> = [];
  let now = start;
  const d: ReadDeps = { now: () => now, notify: async (s, t) => void notes.push([s, t]) };
  return { d, notes, advance: (ms: number) => (now += ms), now: () => now };
}

const never = () => new Promise<Record<string, unknown>>(() => undefined);

describe('queued social reads', () => {
  it('returns an id at once, then records the result and tells the requesting session', async () => {
    const { d, notes } = deps();
    let finish!: (v: Record<string, unknown>) => void;
    const owner = agent('sess-1');
    const record = startRead({ read: 'x-thread', site: 'x', owner }, () => new Promise((r) => (finish = r)), d);
    expect(getRead(record.id, owner, T0)?.status).toBe('running');

    finish({ posts: [{ id: '42', text: 'hello' }] });
    await vi.waitFor(() => expect(notes).toHaveLength(1));
    expect(getRead(record.id, owner, T0)).toMatchObject({ status: 'done', result: { posts: [{ id: '42' }] } });
    expect(notes[0]).toEqual(['sess-1', noteFor(getRead(record.id, owner, T0)!)]);
    expect(notes[0][1]).toBe(`Social read ${record.id} (x-thread) finished:\n{"posts":[{"id":"42","text":"hello"}]}`);
  });

  it("shows another session's read to no agent, as if it did not exist, and every read to the host", async () => {
    const { d } = deps();
    const record = startRead({ read: 'reddit', site: 'reddit-own', owner: agent('sess-1') }, async () => ({}), d);
    await vi.waitFor(() => expect(getRead(record.id, HOST, T0)?.status).toBe('done'));
    expect(getRead(record.id, agent('sess-2'), T0)).toBeUndefined();
    expect(getRead(record.id, agent('sess-1', 'ag-other'), T0)).toBeUndefined();
    expect(getRead('sr-unknown', agent('sess-2'), T0)).toBeUndefined();
    expect(getRead(record.id, agent('sess-1'), T0)?.status).toBe('done');
  });

  it("shows a refusal's own words, and only a fixed note for any other failure", async () => {
    const { d, notes } = deps();
    const owner = agent('sess-3');
    const refused = startRead(
      { read: 'reddit', site: 'reddit-err', owner },
      async () => Promise.reject(new ReadRefusal('Reddit answered /x.json with HTTP 403')),
      d,
    );
    const broke = startRead(
      { read: 'reddit', site: 'reddit-err', owner },
      async () => Promise.reject(new Error('socket hang up near SENTINEL-cookie')),
      d,
    );
    await vi.waitFor(() => expect(notes).toHaveLength(2));
    expect(getRead(refused.id, owner, T0)?.error).toBe('Reddit answered /x.json with HTTP 403');
    expect(getRead(broke.id, owner, T0)?.error).toBe('the read failed on the host; try again later');
    expect(JSON.stringify(notes)).not.toContain('SENTINEL');
  });

  it('refuses past the per-session and per-site caps without recording the refused read, and expires unfinished reads', () => {
    const { d, advance, now } = deps();
    for (let i = 0; i < 5; i++) startRead({ read: 'x-user', site: 'x-cap', owner: agent('sess-cap') }, never, d);
    expect(() => startRead({ read: 'x-user', site: 'x-cap', owner: agent('sess-cap') }, never, d)).toThrow(
      'this conversation already has 5 reads queued',
    );
    for (let i = 0; i < 15; i++) startRead({ read: 'x-user', site: 'x-cap', owner: agent(`sess-${i}`) }, never, d);
    expect(() => startRead({ read: 'x-user', site: 'x-cap', owner: HOST }, never, d)).toThrow(
      '20 x-cap reads are already queued',
    );
    expect(() => startRead({ read: 'x-user', site: 'x-cap', owner: HOST, refusal: 'X is paused' }, never, d)).toThrow(
      'X is paused',
    );

    advance(15 * 60_000);
    const fresh = startRead({ read: 'x-user', site: 'x-cap', owner: HOST }, never, d);
    expect(getRead(fresh.id, HOST, now())?.status).toBe('running');
  });

  it('delivers a result up to the note cap whole, and names one past it instead of cutting it', () => {
    const base = { id: 'sr-1', read: 'reddit', status: 'done' as const, startedAt: 'x' };
    const head = 'Social read sr-1 (reddit) finished:\n';
    const fill = (n: number) => ({ t: 'a'.repeat(n - head.length - '{"t":""}'.length) });
    expect(noteFor({ ...base, result: fill(NOTE_MAX_CHARS) })).toHaveLength(NOTE_MAX_CHARS);
    expect(noteFor({ ...base, result: fill(NOTE_MAX_CHARS + 1) })).toBe(
      `Social read sr-1 (reddit) finished, but its result was too large to deliver (${NOTE_MAX_CHARS + 1} characters); read a narrower scope`,
    );
  });
});
