/**
 * Local agent sessions on a workgroup's read-only channel: the event contract, links rebuilt from the workgroup's own
 * repository pins, dry-run by default, one root per session edited in place on a timer, checks before every post, a
 * channel-level cap, the five-method Slack surface, and the owner-carded bind. Real central DB; Slack is a recording
 * fake behind the poster's seam. All identifiers are synthetic.
 */
import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { TEST_DIR } = vi.hoisted(() => ({ TEST_DIR: uniqueTmpRoot('test-local-agent-poster') }));
vi.mock('./config.js', async () => ({
  ...(await vi.importActual('./config.js')),
  DATA_DIR: TEST_DIR,
  LOCAL_AGENT_WORKER_RECORDS_DIR: `${TEST_DIR}/anderton-workers`,
}));

const notify = vi.hoisted(() =>
  vi.fn(async (_opts: { title: string; body: string; dmOnly?: boolean }) => ({ code: 0 as 0 | 1 | 2, message: '' })),
);
vi.mock('./notify-owner.js', () => ({ notifyOwner: notify }));

const userApi = vi.hoisted(() => ({ fake: null as Record<string, unknown> | null }));
vi.mock('./slack-user-api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./slack-user-api.js')>()),
  slackUserApiFor: async () => userApi.fake,
}));

const dm = vi.hoisted(() => ({ ensure: vi.fn(), channelType: vi.fn() }));
vi.mock('./modules/permissions/user-dm.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./modules/permissions/user-dm.js')>()),
  ensureUserDm: dm.ensure,
  resolveUserChannelType: dm.channelType,
}));

import { getDb } from './db/connection.js';
import { closeDb, initMigratedTestDb } from './db/index.js';
import { insertLocalAgentChannel } from './db/local-agent-channels.js';
import { getLocalAgentBinding, insertLocalAgentBinding } from './db/local-agent-sessions.js';
import {
  LOCAL_AGENT_SLACK_METHODS,
  _resetLocalAgentPosterForTest,
  _setLocalAgentPosterApiForTest,
  localAgentPosterApi,
  parseLocalAgentEvent,
  recordLocalAgentEvent,
  runLocalAgentPoster,
  type LocalAgentEvent,
} from './local-agent-poster.js';
import { requestLocalAgentBinding } from './local-agent-bindings.js';
import { originPinPath } from './repository-workspaces.js';
import { setDeliveryAdapter, type ChannelDeliveryAdapter } from './delivery.js';
import { getPendingApprovalsByAction } from './db/sessions.js';
import { handleApprovalsResponse, resolveApprovalFromHost } from './modules/approvals/response-handler.js';
import { dispatch } from './cli/dispatch.js';
import { readStdinJsonArgs } from './cli/stdin-json.js';
import './cli/resources/local-agents.js';
import { upsertUser } from './modules/permissions/db/users.js';
import { grantRole } from './modules/permissions/db/user-roles.js';
import { LOCAL_AGENTS_BIND_ACTION } from './local-agent-bindings.js';
import type { SlackResult } from './slack-user-api.js';

const WG = 'acme';
const CLAIM = 'claim-0001-acme';
const SCOPE = 'workgroup:acme/ci';
const CHANNEL_ID = 'C0EXAMPLE01';
const T0 = Date.parse('2026-11-24T12:00:00.000Z');
const at = (ms: number) => new Date(T0 + ms);

interface Call {
  method: string;
  args: unknown[];
}
let calls: Call[];
let info: SlackResult;
let members: SlackResult;
let nextTs: number;
/** Answers to hand out, in order, before the default one. */
let queued: Record<string, SlackResult[]>;
/** Runs once right after the named call answers: how a test changes the world mid-pass. */
let after: Record<string, (() => Promise<void>) | undefined>;

function fakeSlack() {
  const record =
    (method: string, answer: (args: unknown[]) => SlackResult) =>
    async (...args: unknown[]): Promise<SlackResult> => {
      calls.push({ method, args });
      const result = queued[method]?.shift() ?? answer(args);
      const hook = after[method];
      if (hook) {
        after[method] = undefined;
        await hook();
      }
      return result;
    };
  return {
    authTest: record('auth.test', () => ({ ok: true, teamId: 'T0FIXTURE', userId: 'U0EXAMPLEP' })),
    conversationInfo: record('conversations.info', () => info),
    conversationMembers: record('conversations.members', () => members),
    postMessage: record('chat.postMessage', () => ({
      ok: true,
      ts: `1790000000.${String((nextTs += 1)).padStart(6, '0')}`,
    })),
    updateMessage: record('chat.update', (args) => ({ ok: true, ts: String(args[1]) })),
  };
}

async function seed(live = 1): Promise<void> {
  await getDb().run('INSERT INTO workgroups (id, created_at) VALUES (?, ?)', WG, new Date(T0).toISOString());
  await getDb().run('INSERT INTO workgroups (id, created_at) VALUES (?, ?)', 'other', new Date(T0).toISOString());
  await insertLocalAgentChannel({
    platform_id: `slack:${CHANNEL_ID}`,
    workgroup_id: WG,
    poster: 'approved-run-slack-status-acme',
    team_id: 'T0FIXTURE',
    live,
    created_at: new Date(T0).toISOString(),
  });
  await insertLocalAgentBinding({
    claim_id: CLAIM,
    scope: SCOPE,
    workgroup_id: WG,
    label: 'CI lane',
    approved_by: 'slack:U0USEROWNA',
    approved_at: new Date(T0).toISOString(),
  });
}

function pin(repo: string, origin: string): void {
  const file = originPinPath(WG, repo);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const [, owner, name] = new URL(origin).pathname.split('/');
  fs.writeFileSync(file, JSON.stringify({ origin, repositoryId: `github.com/${owner}/${name}`.toLowerCase() }));
}

function spawnRecord(name: string, claimId: string): void {
  const dir = path.join(TEST_DIR, 'anderton-workers');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, `${name}.json`),
    JSON.stringify({ name, spawnerClaimId: claimId, spawnerScope: SCOPE }),
  );
}

async function reserveForOther(): Promise<void> {
  await getDb().run('DELETE FROM local_agent_channels');
  await insertLocalAgentChannel({
    platform_id: `slack:${CHANNEL_ID}`,
    workgroup_id: 'other',
    poster: 'approved-run-slack-status-other',
    team_id: 'T0FIXTURE',
    live: 0,
    created_at: new Date(T0).toISOString(),
  });
}

async function threadRef(): Promise<string> {
  const row = await getDb().get<{ ref: string }>('SELECT ref FROM local_agent_threads');
  return row!.ref;
}

async function cli(command: string, args: Record<string, unknown>) {
  return dispatch({ id: 'req-1', command, args }, { caller: 'host' } as never);
}

const ev = (e: Partial<LocalAgentEvent> & Pick<LocalAgentEvent, 'kind'>): LocalAgentEvent => ({
  claimId: CLAIM,
  scope: SCOPE,
  ...e,
});

async function send(e: Partial<LocalAgentEvent> & Pick<LocalAgentEvent, 'kind'>, ms: number) {
  const outcome = await recordLocalAgentEvent(ev(e), at(ms));
  await runLocalAgentPoster(() => at(ms));
  return outcome;
}

const posts = () => calls.filter((c) => c.method === 'chat.postMessage');
const edits = () => calls.filter((c) => c.method === 'chat.update');

beforeEach(async () => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  calls = [];
  nextTs = 0;
  queued = {};
  after = {};
  info = { ok: true, conversation: { id: CHANNEL_ID, isPrivate: true, isArchived: false } };
  members = { ok: true, members: ['U0EXAMPLEP', 'U0USEROWNA'] };
  notify.mockClear();
  notify.mockResolvedValue({ code: 0, message: '' });
  _setLocalAgentPosterApiForTest(async () => fakeSlack());
  _resetLocalAgentPosterForTest();
  await initMigratedTestDb();
});

afterEach(async () => {
  _setLocalAgentPosterApiForTest(null);
  await closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

describe('the event contract', () => {
  it.each([
    ['an unknown field', { claimId: CLAIM, scope: SCOPE, kind: 'start', text: 'hello' }, /Unknown event field: text/],
    ['a bad claim id', { claimId: 'x', scope: SCOPE, kind: 'start' }, /claimId/],
    ['a scope that is not a workgroup', { claimId: CLAIM, scope: 'fable-prompt', kind: 'start' }, /scope/],
    ['a status event without a status', { claimId: CLAIM, scope: SCOPE, kind: 'status' }, /status/],
    ['a status on a start', { claimId: CLAIM, scope: SCOPE, kind: 'start', status: 'idle' }, /only a status event/],
    ['a milestone with no kind', { claimId: CLAIM, scope: SCOPE, kind: 'milestone' }, /milestoneKind/],
    ['a worker name with a space', { claimId: CLAIM, scope: SCOPE, kind: 'start', worker: 'my worker' }, /worker/],
  ])('refuses %s', (_name, raw, error) => {
    expect(() => parseLocalAgentEvent(raw)).toThrow(error);
  });

  it('records nothing for an unbound claim, a scope other than the bound one, or a workgroup with no channel', async () => {
    await seed();
    expect(await recordLocalAgentEvent(ev({ kind: 'start', claimId: 'claim-9999-other' }), at(0))).toEqual({
      accepted: false,
      reason: 'unbound',
    });
    expect(await recordLocalAgentEvent(ev({ kind: 'start', scope: 'workgroup:acme/other' }), at(0))).toEqual({
      accepted: false,
      reason: 'scope-mismatch',
    });
    await getDb().run('DELETE FROM local_agent_channels');
    expect(await recordLocalAgentEvent(ev({ kind: 'start' }), at(0))).toEqual({
      accepted: false,
      reason: 'no-channel',
    });
    expect(await getDb().all('SELECT 1 FROM local_agent_threads')).toEqual([]);
  });
});

describe('what reaches Slack', () => {
  it('dry-run: nothing is called on Slack, and the posts settle as dry-run', async () => {
    await seed(0);
    pin('web', 'https://github.com/Acme-Org/Web');
    await send({ kind: 'start' }, 0);
    await send(
      { kind: 'milestone', milestoneKind: 'RESULT', links: ['https://github.com/acme-org/web/pull/12'] },
      1000,
    );
    expect(calls).toEqual([]);
    const outcomes = await getDb().all<{ outcome: string }>('SELECT outcome FROM local_agent_posts');
    expect(outcomes.map((o) => o.outcome)).toEqual(['dry-run']);
  });

  it('one root per session, then fixed milestone labels with links rebuilt from the pin, in its thread', async () => {
    await seed();
    pin('web', 'https://github.com/Acme-Org/Web');
    spawnRecord('ci-fix', CLAIM);
    await send({ kind: 'start', worker: 'ci-fix' }, 0);
    await send(
      {
        kind: 'milestone',
        milestoneKind: 'RESULT',
        worker: 'ci-fix',
        links: [
          'https://github.com/acme-org/web/pull/12',
          'https://github.com/someone-else/secret/pull/3',
          'https://acme.slack.com/archives/C0EXAMPLE02/p1790000000000100',
        ],
      },
      1000,
    );
    const [root, ...thread] = posts();
    expect(root!.args[0]).toBe(CHANNEL_ID);
    expect(root!.args[2]).toBeUndefined();
    expect(String(root!.args[1])).toMatch(/^Local session · CI lane \/ ci-fix · working · since /);
    expect(thread.map((p) => [p.args[1], p.args[2]])).toEqual([
      ['Result · https://github.com/Acme-Org/Web/pull/12', '1790000000.000001'],
    ]);
  });

  it('a link already posted, or the same label inside 30 minutes, is not posted again', async () => {
    await seed();
    pin('web', 'https://github.com/Acme-Org/Web');
    await send({ kind: 'start' }, 0);
    const link = 'https://github.com/acme-org/web/pull/12';
    await send({ kind: 'milestone', milestoneKind: 'RESULT', links: [link] }, 1000);
    await send({ kind: 'milestone', milestoneKind: 'RESULT', links: [link] }, 2000);
    await send({ kind: 'milestone', milestoneKind: 'BLOCKED' }, 3000);
    await send({ kind: 'milestone', milestoneKind: 'BLOCKED' }, 4000);
    await send({ kind: 'milestone', milestoneKind: 'BLOCKED' }, 31 * 60_000 + 4000);
    expect(
      posts()
        .slice(1)
        .map((p) => p.args[1]),
    ).toEqual(['Result · https://github.com/Acme-Org/Web/pull/12', 'Result', 'Blocked', 'Blocked']);
  });

  it('status only edits the root: at most once a minute, a wait only after two minutes, done at once', async () => {
    await seed();
    await send({ kind: 'start' }, 0);
    await send({ kind: 'status', status: 'idle' }, 10_000);
    expect(edits()).toHaveLength(0);
    await runLocalAgentPoster(() => at(61_000));
    expect(edits().map((e) => String(e.args[2]))).toEqual([expect.stringMatching(/ · idle · /)]);

    await send({ kind: 'status', status: 'waiting' }, 200_000);
    await runLocalAgentPoster(() => at(300_000));
    expect(edits()).toHaveLength(1);
    await runLocalAgentPoster(() => at(321_000));
    expect(String(edits()[1]!.args[2])).toMatch(/ · waiting on its dev · /);

    await send({ kind: 'done' }, 330_000);
    expect(String(edits()[2]!.args[2])).toMatch(/ · done · /);
    expect(posts().map((p) => p.args[1])).toContain('Done');
    expect(posts().filter((p) => p.args[2] === undefined)).toHaveLength(1);
  });

  it('a session that starts again after done gets a new root', async () => {
    await seed();
    await send({ kind: 'start' }, 0);
    await send({ kind: 'done' }, 1000);
    await send({ kind: 'start' }, 2000);
    expect(posts().filter((p) => p.args[2] === undefined)).toHaveLength(2);
  });
});

describe('checks before every post', () => {
  it.each([
    [
      'the channel became public',
      () => (info = { ok: true, conversation: { id: CHANNEL_ID, isPrivate: false, isArchived: false } }),
    ],
    [
      'the channel was archived',
      () => (info = { ok: true, conversation: { id: CHANNEL_ID, isPrivate: true, isArchived: true } }),
    ],
    ['Slack cannot read the channel', () => (info = { ok: false, error: 'channel_not_found' })],
  ])('posts nothing when %s, and tells the owner once', async (_name, arrange) => {
    await seed();
    arrange();
    await send({ kind: 'start' }, 0);
    await send({ kind: 'milestone', milestoneKind: 'BLOCKED' }, 1000);
    expect(posts()).toEqual([]);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('with an exact audience set, a member outside it stops every post', async () => {
    await seed();
    await getDb().run('UPDATE local_agent_channels SET audience = ?', JSON.stringify(['U0EXAMPLEP', 'U0USEROWNA']));
    members = { ok: true, members: ['U0EXAMPLEP', 'U0USEROWNA', 'U0USERNEW1'] };
    await send({ kind: 'start' }, 0);
    expect(posts()).toEqual([]);
    members = { ok: true, members: ['U0EXAMPLEP', 'U0USEROWNA'] };
    await runLocalAgentPoster(() => at(1000));
    expect(posts()).toHaveLength(1);
    expect(calls.filter((c) => c.method === 'conversations.members')).toHaveLength(2);
  });

  it('an unbound claim posts nothing more, and its queued posts are dropped', async () => {
    await seed();
    await recordLocalAgentEvent(ev({ kind: 'start' }), at(0));
    await getDb().run('DELETE FROM local_agent_bindings');
    await runLocalAgentPoster(() => at(0));
    expect(posts()).toEqual([]);
  });

  it('past 30 thread posts an hour on the channel, the 31st is dropped', async () => {
    await seed();
    pin('web', 'https://github.com/Acme-Org/Web');
    await send({ kind: 'start' }, 0);
    for (let i = 1; i <= 31; i += 1) {
      await send(
        { kind: 'milestone', milestoneKind: 'RESULT', links: [`https://github.com/acme-org/web/pull/${i}`] },
        i * 1000,
      );
    }
    const outcomes = await getDb().all<{ outcome: string; n: number }>(
      'SELECT outcome, COUNT(*) AS n FROM local_agent_posts GROUP BY outcome ORDER BY outcome',
    );
    expect(outcomes).toEqual([
      { outcome: 'dropped-cap', n: 1 },
      { outcome: 'sent', n: 30 },
    ]);
    expect(posts().filter((p) => p.args[2] !== undefined)).toHaveLength(30);
  });

  it('re-reads the reservation before every write: re-reserved for another workgroup mid-pass, it gets nothing more', async () => {
    await seed();
    await recordLocalAgentEvent(ev({ kind: 'start' }), at(0));
    await recordLocalAgentEvent(ev({ kind: 'milestone', milestoneKind: 'BLOCKED' }), at(0));
    after['chat.postMessage'] = async () => {
      await getDb().run('DELETE FROM local_agent_channels');
      await insertLocalAgentChannel({
        platform_id: `slack:${CHANNEL_ID}`,
        workgroup_id: 'other',
        poster: 'approved-run-slack-status-other',
        team_id: 'T0FIXTURE',
        live: 1,
        created_at: new Date(T0).toISOString(),
      });
    };
    await runLocalAgentPoster(() => at(0));
    expect(posts()).toHaveLength(1);
  });

  it('checks the audience before every write: someone who joins after the root gets no thread post', async () => {
    await seed();
    await getDb().run('UPDATE local_agent_channels SET audience = ?', JSON.stringify(['U0EXAMPLEP', 'U0USEROWNA']));
    await recordLocalAgentEvent(ev({ kind: 'start' }), at(0));
    await recordLocalAgentEvent(ev({ kind: 'milestone', milestoneKind: 'BLOCKED' }), at(0));
    after['chat.postMessage'] = async () => {
      members = { ok: true, members: ['U0EXAMPLEP', 'U0USEROWNA', 'U0USERNEW1'] };
    };
    await runLocalAgentPoster(() => at(0));
    expect(posts()).toHaveLength(1);
    expect(calls.filter((c) => c.method === 'conversations.members')).toHaveLength(2);
  });

  it('a worker shows the name its spawn record gives under this claim; any other name shows as "worker"', async () => {
    await seed();
    spawnRecord('ci-fix', CLAIM);
    spawnRecord('other-claim-worker', 'claim-9999-other');
    await send({ kind: 'start', worker: 'ci-fix' }, 0);
    await send({ kind: 'start', worker: 'confidential-project' }, 0);
    await send({ kind: 'start', worker: 'other-claim-worker' }, 0);
    expect(posts().map((p) => String(p.args[1]).split(' · ')[1])).toEqual([
      'CI lane / ci-fix',
      'CI lane / worker',
      'CI lane / worker',
    ]);
  });

  it.each([
    ['a known Slack error code', 'channel_not_found', 'channel_not_found'],
    ['an unknown error string, never verbatim', 'secret <!channel> text', 'unknown error'],
  ])('an alert names %s, and goes to the owner DM only', async (_name, error, shown) => {
    await seed();
    info = { ok: false, error };
    await send({ kind: 'start' }, 0);
    expect(notify).toHaveBeenCalledTimes(1);
    const [opts] = notify.mock.calls[0]!;
    expect(opts.dmOnly).toBe(true);
    expect(opts.body).toContain(shown);
    expect(opts.body).not.toContain('secret');
  });
});

describe('dry-run and live stay apart', () => {
  it('a dry-run post never suppresses the same live post', async () => {
    await seed(0);
    pin('web', 'https://github.com/Acme-Org/Web');
    const link = 'https://github.com/acme-org/web/pull/12';
    await send({ kind: 'start' }, 0);
    await send({ kind: 'milestone', milestoneKind: 'BLOCKED' }, 1000);
    await send({ kind: 'milestone', milestoneKind: 'RESULT', links: [link] }, 1000);
    await getDb().run('UPDATE local_agent_channels SET live = 1');
    await send({ kind: 'milestone', milestoneKind: 'BLOCKED' }, 2000);
    await send({ kind: 'milestone', milestoneKind: 'RESULT', links: [link] }, 2000);
    expect(posts().map((p) => p.args[1])).toEqual([
      expect.stringMatching(/^Local session · CI lane · working/),
      'Blocked',
      'Result · https://github.com/Acme-Org/Web/pull/12',
    ]);
  });

  it('an event queued in dry-run is never posted after the channel goes live', async () => {
    await seed(0);
    await recordLocalAgentEvent(ev({ kind: 'start' }), at(0));
    await recordLocalAgentEvent(ev({ kind: 'milestone', milestoneKind: 'BLOCKED' }), at(0));
    await getDb().run('UPDATE local_agent_channels SET live = 1');
    await runLocalAgentPoster(() => at(1000));
    expect(posts().map((p) => p.args[1])).not.toContain('Blocked');
    const outcomes = await getDb().all<{ outcome: string }>('SELECT outcome FROM local_agent_posts');
    expect(outcomes).toEqual([{ outcome: 'dry-run' }]);
  });

  it('an event queued live is not posted once the channel is back in dry-run', async () => {
    await seed();
    await recordLocalAgentEvent(ev({ kind: 'milestone', milestoneKind: 'BLOCKED' }), at(0));
    await getDb().run('UPDATE local_agent_channels SET live = 0');
    await runLocalAgentPoster(() => at(1000));
    expect(calls).toEqual([]);
  });
});

describe('failures', () => {
  it("a 429 holds the channel for Slack's Retry-After", async () => {
    await seed();
    await send({ kind: 'start' }, 0);
    queued['chat.postMessage'] = [{ ok: false, error: 'ratelimited', retryAfterMs: 120_000 }];
    await send({ kind: 'milestone', milestoneKind: 'BLOCKED' }, 1000);
    const before = calls.length;
    await runLocalAgentPoster(() => at(61_000));
    expect(calls.length).toBe(before);
    await runLocalAgentPoster(() => at(122_000));
    expect(posts().map((p) => p.args[1])).toContain('Blocked');
    expect(notify).not.toHaveBeenCalled();
  });

  it('an alert that was not delivered is tried again', async () => {
    await seed();
    info = { ok: false, error: 'channel_not_found' };
    notify.mockResolvedValueOnce({ code: 2, message: 'no owner DM' });
    await send({ kind: 'start' }, 0);
    await runLocalAgentPoster(() => at(61_000));
    expect(notify).toHaveBeenCalledTimes(2);
    await runLocalAgentPoster(() => at(122_000));
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it('a write Slack refuses alerts the owner with its error code', async () => {
    await seed();
    await send({ kind: 'start' }, 0);
    queued['chat.postMessage'] = [{ ok: false, error: 'not_in_channel' }];
    await send({ kind: 'milestone', milestoneKind: 'BLOCKED' }, 1000);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]![0].body).toContain('not_in_channel');
  });

  it('a root write with no answer is never retried: the thread holds until thread reset', async () => {
    await seed();
    queued['chat.postMessage'] = [{ ok: false, error: 'no_answer' }];
    await send({ kind: 'start' }, 0);
    await runLocalAgentPoster(() => at(61_000));
    await runLocalAgentPoster(() => at(122_000));
    expect(posts()).toHaveLength(1);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]![0].body).toContain('may or may not');

    const reset = await cli('local-agents-thread-reset', { thread: await threadRef() });
    expect(reset).toMatchObject({ ok: true });
    await runLocalAgentPoster(() => at(183_000));
    expect(posts()).toHaveLength(2);
  });

  it('a thread post with no answer is settled as unknown and not sent again', async () => {
    await seed();
    await send({ kind: 'start' }, 0);
    queued['chat.postMessage'] = [{ ok: false, error: 'no_answer' }];
    await send({ kind: 'milestone', milestoneKind: 'BLOCKED' }, 1000);
    await runLocalAgentPoster(() => at(61_000));
    expect(posts().filter((p) => p.args[1] === 'Blocked')).toHaveLength(1);
    expect(await getDb().all('SELECT outcome FROM local_agent_posts')).toEqual([{ outcome: 'unknown' }]);
  });
});

describe('final-round timing and recovery', () => {
  it('a reservation that changes while Slack is asked about the channel gets no write', async () => {
    await seed();
    await recordLocalAgentEvent(ev({ kind: 'start' }), at(0));
    after['conversations.info'] = reserveForOther;
    await runLocalAgentPoster(() => at(0));
    expect(posts()).toEqual([]);
  });

  it('a binding removed while Slack is asked about the channel gets no write', async () => {
    await seed();
    await recordLocalAgentEvent(ev({ kind: 'start' }), at(0));
    after['conversations.info'] = async () => {
      await getDb().run('DELETE FROM local_agent_bindings');
    };
    await runLocalAgentPoster(() => at(0));
    expect(posts()).toEqual([]);
  });

  it('a late event for the same claim never releases a held root', async () => {
    await seed();
    queued['chat.postMessage'] = [{ ok: false, error: 'no_answer' }];
    await send({ kind: 'done' }, 0);
    await send({ kind: 'milestone', milestoneKind: 'BLOCKED' }, 1000);
    await runLocalAgentPoster(() => at(61_000));
    expect(posts()).toHaveLength(1);
  });

  it('a dry-run pass after a restart keeps an unanswered live root attempt', async () => {
    await seed();
    await recordLocalAgentEvent(ev({ kind: 'start' }), at(0));
    await getDb().run('UPDATE local_agent_threads SET root_attempt_at = ?', at(0).toISOString());
    await getDb().run('UPDATE local_agent_channels SET live = 0');
    await runLocalAgentPoster(() => at(1000));
    await getDb().run('UPDATE local_agent_channels SET live = 1');
    await runLocalAgentPoster(() => at(2000));
    expect(posts()).toEqual([]);
    expect(notify.mock.calls[0]![0].body).toContain('may or may not');
  });

  it('thread reset refuses a thread that is not held, and leaves its root alone', async () => {
    await seed();
    await send({ kind: 'start' }, 0);
    expect(await cli('local-agents-thread-reset', { thread: await threadRef() })).toMatchObject({ ok: false });
    await send({ kind: 'status', status: 'idle' }, 61_000);
    expect(posts()).toHaveLength(1);
    expect(edits()).toHaveLength(1);
  });

  it('a reply cut off after Slack took it is settled unknown on the next pass, never resent', async () => {
    await seed();
    await send({ kind: 'start' }, 0);
    after['chat.postMessage'] = async () => {
      throw new Error('the host exited before the answer was recorded');
    };
    await send({ kind: 'milestone', milestoneKind: 'BLOCKED' }, 1000);
    await runLocalAgentPoster(() => at(61_000));
    expect(posts().filter((p) => p.args[1] === 'Blocked')).toHaveLength(1);
    expect(await getDb().all('SELECT outcome FROM local_agent_posts')).toEqual([{ outcome: 'unknown' }]);
  });

  it('replies whose outcome is unknown count toward the hourly cap', async () => {
    await seed();
    await send({ kind: 'start' }, 0);
    for (let i = 0; i < 30; i += 1) {
      await getDb().run(
        "INSERT INTO local_agent_posts (thread_key, text, mode, created_at, outcome, settled_at) VALUES (?, ?, 'live', ?, 'unknown', ?)",
        CLAIM,
        `line ${i}`,
        at(0).toISOString(),
        at(0).toISOString(),
      );
    }
    await send({ kind: 'milestone', milestoneKind: 'BLOCKED' }, 1000);
    expect(posts().filter((p) => p.args[1] === 'Blocked')).toEqual([]);
  });

  it('a root-hold alert that was not delivered is tried again until it is', async () => {
    await seed();
    queued['chat.postMessage'] = [{ ok: false, error: 'no_answer' }];
    notify.mockResolvedValueOnce({ code: 2, message: 'no owner DM' });
    await send({ kind: 'start' }, 0);
    await runLocalAgentPoster(() => at(61_000));
    expect(notify).toHaveBeenCalledTimes(2);
    await runLocalAgentPoster(() => at(122_000));
    expect(notify).toHaveBeenCalledTimes(2);
    expect(posts()).toHaveLength(1);
  });

  it("a 429's wait runs from when Slack answered, not from when the pass began", async () => {
    await seed();
    let nowMs = 0;
    const clockFn = () => at(nowMs);
    await send({ kind: 'start' }, 0);
    await recordLocalAgentEvent(ev({ kind: 'milestone', milestoneKind: 'BLOCKED' }), at(1000));
    nowMs = 1000;
    queued['chat.postMessage'] = [{ ok: false, error: 'ratelimited', retryAfterMs: 7000 }];
    after['chat.postMessage'] = async () => {
      nowMs = 11_000;
    };
    await runLocalAgentPoster(clockFn);
    nowMs = 15_000;
    const before = calls.length;
    await runLocalAgentPoster(clockFn);
    expect(calls.length).toBe(before);
    const blocked = () => posts().filter((p) => p.args[1] === 'Blocked');
    expect(blocked()).toHaveLength(1);
    nowMs = 19_000;
    await runLocalAgentPoster(clockFn);
    expect(blocked()).toHaveLength(2);
    expect(await getDb().all('SELECT outcome FROM local_agent_posts')).toEqual([{ outcome: 'sent' }]);
  });

  it('the reset key in an alert is opaque: no worker name reaches it', async () => {
    await seed();
    queued['chat.postMessage'] = [{ ok: false, error: 'no_answer' }];
    await send({ kind: 'start', worker: 'confidential-project' }, 0);
    const ref = await threadRef();
    const body = notify.mock.calls[0]![0].body;
    expect(body).toContain(ref);
    expect(body).not.toContain('confidential');
    expect(await cli('local-agents-thread-reset', { thread: ref })).toMatchObject({ ok: true });
    await runLocalAgentPoster(() => at(61_000));
    expect(posts()).toHaveLength(2);
  });

  it('a second unanswered root after a reset alerts the owner again', async () => {
    await seed();
    queued['chat.postMessage'] = [
      { ok: false, error: 'no_answer' },
      { ok: false, error: 'no_answer' },
    ];
    await send({ kind: 'start' }, 0);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(await cli('local-agents-thread-reset', { thread: await threadRef() })).toMatchObject({ ok: true });
    await runLocalAgentPoster(() => at(61_000));
    expect(posts()).toHaveLength(2);
    expect(notify).toHaveBeenCalledTimes(2);
  });
});

describe('the CLI boundary', () => {
  it('a RESULT event with links and a worker passes the dispatcher', async () => {
    await seed();
    pin('web', 'https://github.com/Acme-Org/Web');
    spawnRecord('ci-fix', CLAIM);
    const resp = await cli('local-agents-event', {
      claim_id: CLAIM,
      scope: SCOPE,
      kind: 'milestone',
      milestone_kind: 'RESULT',
      worker: 'ci-fix',
      links: ['https://github.com/acme-org/web/pull/12'],
    });
    await runLocalAgentPoster(() => at(0));
    expect(resp).toMatchObject({ ok: true, data: { accepted: true, key: `${CLAIM}/ci-fix` } });
  });

  it("an emitter's --stdin-json event is recorded, with the ncl flag names as its keys", async () => {
    await seed();
    const piped = JSON.stringify({ claim_id: CLAIM, scope: SCOPE, kind: 'milestone', milestone_kind: 'BLOCKED' });
    const resp = await cli('local-agents-event', await readStdinJsonArgs(Readable.from([piped]), {}));
    expect(resp).toMatchObject({ ok: true, data: { accepted: true } });
  });

  it("records agent-anderton's emitter payload, keyed by the event's own field names, over --stdin-json", async () => {
    await seed();
    pin('web', 'https://github.com/Acme-Org/Web');
    spawnRecord('ci-fix', CLAIM);
    const piped = JSON.stringify({
      claimId: CLAIM,
      scope: SCOPE,
      kind: 'milestone',
      milestoneKind: 'RESULT',
      worker: 'ci-fix',
      links: ['https://github.com/acme-org/web/pull/12'],
    });
    const resp = await cli('local-agents-event', await readStdinJsonArgs(Readable.from([piped]), {}));
    expect(resp).toMatchObject({ ok: true, data: { accepted: true, key: `${CLAIM}/ci-fix` } });
    await runLocalAgentPoster(() => at(0));
    expect(posts().map((p) => p.args[1])).toContain('Result · https://github.com/Acme-Org/Web/pull/12');
  });

  it('refuses an event that gives both spellings of one field, recording nothing', async () => {
    await seed();
    const piped = JSON.stringify({ claimId: CLAIM, claim_id: CLAIM, scope: SCOPE, kind: 'start' });
    const resp = await cli('local-agents-event', await readStdinJsonArgs(Readable.from([piped]), {}));
    expect(JSON.stringify(resp)).toContain('--claim-id and --claimId are the same flag');
    expect(await getDb().all('SELECT 1 FROM local_agent_threads UNION ALL SELECT 1 FROM local_agent_posts')).toEqual(
      [],
    );
  });
});

describe('the Slack surface', () => {
  it('the poster client exposes exactly the five allowed methods, and nothing else of the token', async () => {
    const full = {
      authTest: vi.fn(async () => ({ ok: true })),
      conversationInfo: vi.fn(async () => ({ ok: true })),
      conversationMembers: vi.fn(async () => ({ ok: true })),
      postMessage: vi.fn(async () => ({ ok: true })),
      updateMessage: vi.fn(async () => ({ ok: true })),
      uploadFile: vi.fn(),
      shareFiles: vi.fn(),
    };
    userApi.fake = full;
    const api = await localAgentPosterApi('approved-run-slack-status-acme');
    expect(Object.keys(api).sort()).toEqual([
      'authTest',
      'conversationInfo',
      'conversationMembers',
      'postMessage',
      'updateMessage',
    ]);
    expect([...LOCAL_AGENT_SLACK_METHODS].sort()).toEqual([
      'auth.test',
      'chat.postMessage',
      'chat.update',
      'conversations.info',
      'conversations.members',
    ]);
    await api.postMessage('C0EXAMPLE01', 'x');
    expect(full.postMessage).toHaveBeenCalledWith('C0EXAMPLE01', 'x', undefined);
  });
});

describe('binding a claim', () => {
  it.each([
    ['a scope in another workgroup', { scope: 'workgroup:other/ci' }, /names workgroup other/],
    ['a label Slack would format', { label: '<!here> CI' }, /--label/],
    ['an unknown workgroup', { workgroupId: 'nope', scope: 'workgroup:nope/ci' }, /No workgroup: nope/],
  ])('refuses %s before any card is posted', async (_name, overrides, error) => {
    await seed();
    await getDb().run('DELETE FROM local_agent_bindings');
    await expect(
      requestLocalAgentBinding({ claimId: CLAIM, scope: SCOPE, workgroupId: WG, label: 'CI lane', ...overrides }),
    ).rejects.toThrow(error);
  });

  it('refuses a claim that is already bound', async () => {
    await seed();
    await expect(
      requestLocalAgentBinding({ claimId: CLAIM, scope: SCOPE, workgroupId: WG, label: 'CI lane' }),
    ).rejects.toThrow(/already bound/);
    expect((await getLocalAgentBinding(CLAIM))?.label).toBe('CI lane');
  });

  it("posts the owner a card; only an owner's click approves it, never the host CLI", async () => {
    await seed();
    await getDb().run('DELETE FROM local_agent_bindings');
    const owner = 'slack:U0USEROWNA';
    await upsertUser({ id: owner, kind: 'human', display_name: 'Owner', created_at: new Date(T0).toISOString() });
    await grantRole({
      user_id: owner,
      role: 'owner',
      agent_group_id: null,
      granted_by: owner,
      granted_at: new Date(T0).toISOString(),
    });
    dm.ensure.mockResolvedValue({
      id: 'mg-owner-dm',
      channel_type: 'slack',
      platform_id: 'slack:D0EXAMPLEA',
      instance: 'slack',
      name: 'owner dm',
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: new Date(T0).toISOString(),
    });
    dm.channelType.mockResolvedValue('slack');
    const deliver = vi.fn().mockResolvedValue('slack-msg-1');
    setDeliveryAdapter({ deliver } as unknown as ChannelDeliveryAdapter);

    expect(await requestLocalAgentBinding({ claimId: CLAIM, scope: SCOPE, workgroupId: WG, label: 'CI lane' })).toEqual(
      { card: 'posted', approver: owner },
    );
    expect(await getLocalAgentBinding(CLAIM)).toBeUndefined();
    const [card] = await getPendingApprovalsByAction(LOCAL_AGENTS_BIND_ACTION);
    expect(JSON.parse(card!.payload)).toEqual({ claimId: CLAIM, scope: SCOPE, workgroupId: WG, label: 'CI lane' });

    for (const decision of ['approve', 'reject'] as const) {
      expect(await resolveApprovalFromHost(card!.approval_id, decision, 'host-operator')).toMatchObject({
        resolved: false,
      });
    }
    expect(await getLocalAgentBinding(CLAIM)).toBeUndefined();
    expect((await getPendingApprovalsByAction(LOCAL_AGENTS_BIND_ACTION))[0]?.status).toBe('pending');

    await handleApprovalsResponse({
      questionId: card!.approval_id,
      value: 'approve',
      userId: owner,
      channelType: 'slack',
      platformId: 'slack:D0EXAMPLEA',
      threadId: null,
      messageId: 'slack-msg-1',
    } as never);
    expect(await getLocalAgentBinding(CLAIM)).toMatchObject({
      scope: SCOPE,
      workgroup_id: WG,
      label: 'CI lane',
      approved_by: owner,
    });
  });
});
