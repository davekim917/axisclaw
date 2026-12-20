import fs from 'fs';
import os from 'os';
import path from 'path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { INBOUND_SCHEMA, OUTBOUND_SCHEMA } from './mailbox/sqlite/schema.js';

import type { InboundEvent } from './channels/adapter.js';
import {
  AUTH_FAILURE_RE,
  probeTargetFrom,
  probeAllTestGroups,
  expectedModel,
  hostProbeDeps,
  probeTestGroup,
  startPostBootProbes,
  type ProbeDeps,
} from './fleet-probe.js';
import type { ProbeRunSummary, ProbeVerdict } from './fleet-probe-report.js';
import type { DeliveryRecord, MessageFeedRow, SessionTurnUsageRow } from './modules/mailbox/ops/reads.js';

const AG = 'ag-test-probe';
const FOLDER = 'fleet-probe-claude';
const PLATFORM = 'fleet-probe-claude';
const T0 = Date.parse('2026-12-18T10:00:00.000Z');

interface World {
  nowMs: number;
  session: { id: string; containerStatus: string | null } | null;
  inbound: Map<string, { status: string | null }>;
  outbound: MessageFeedRow[];
  delivered: Map<string, DeliveryRecord>;
  usage: SessionTurnUsageRow[];
  logs: string[];
  expected: { provider: string; model: string | null; source: string };
  routed: InboundEvent[];
  /** What the fake agent does with the routed message. */
  agent: (event: InboundEvent, world: World, marker: string) => void;
}

function iso(world: World): string {
  return new Date(world.nowMs).toISOString();
}

function outRow(world: World, row: Partial<MessageFeedRow> & { id: string; kind: string; content: string }): void {
  world.outbound.push({
    seq: world.outbound.length + 1,
    in_reply_to: null,
    platform_id: PLATFORM,
    channel_type: 'cli',
    thread_id: null,
    timestamp: iso(world),
    ...row,
  });
}

function usageRow(world: World, provider: string, model: string, ts = iso(world)): void {
  world.usage.push({
    id: world.usage.length + 1,
    ts,
    provider,
    model,
    input_tokens: 10,
    output_tokens: 5,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    cost_usd: 0,
  });
}

/** A healthy agent: the reply echoes the marker, delivery records it, and the turn reports its usage. */
function goodAgent(event: InboundEvent, world: World, marker: string, reply = marker): void {
  const id = `${event.message.id}:${AG}`;
  outRow(world, { id: `out-${id}`, kind: 'chat', in_reply_to: id, content: JSON.stringify({ text: reply }) });
  world.delivered.set(`out-${id}`, { status: 'delivered', platform_message_id: null, delivered_at: iso(world) });
  usageRow(world, 'claude', 'claude-opus-5-5');
}

function newWorld(agent: World['agent'] = goodAgent): World {
  return {
    nowMs: T0,
    session: null,
    inbound: new Map(),
    outbound: [],
    delivered: new Map(),
    usage: [],
    logs: [],
    expected: { provider: 'claude', model: 'claude-opus-5-5', source: 'container.json model' },
    routed: [],
    agent,
  };
}

function deps(world: World): ProbeDeps {
  const target = {
    folder: FOLDER,
    agentGroupId: AG,
    messagingGroupId: 'mg-probe',
    channelType: 'cli',
    instance: 'cli',
    platformId: PLATFORM,
  };
  return {
    listGroups: async () => [FOLDER],
    resolveTarget: async () => target,
    findSession: async () => world.session,
    expected: async (_t, expectModel) =>
      expectModel ? { ...world.expected, model: expectModel, source: '--expect-model' } : world.expected,
    route: async (event) => {
      world.routed.push(event);
      world.session ??= { id: 'sess-probe', containerStatus: 'stopped' };
      world.inbound.set(`${event.message.id}:${AG}`, { status: 'pending' });
      const text = (JSON.parse(event.message.content) as { text: string }).text;
      world.nowMs += 5_000;
      world.agent(event, world, /PROBE-[\w-]+$/m.exec(text.split('\n')[0])![0]);
    },
    inboundState: (_t, _s, id) => world.inbound.get(id) ?? null,
    deliveryRecord: (_t, _s, id) => world.delivered.get(id) ?? null,
    outboundSince: (_t, _s, afterSeq) => world.outbound.filter((r) => afterSeq === null || r.seq > afterSeq),
    usageSince: (_t, _s, afterId) => world.usage.filter((u) => u.id > afterId),
    logLines: () => ({ records: world.logs, unknownMatching: 0 }),
    now: () => world.nowMs,
    sleep: async (ms) => {
      world.nowMs += ms;
    },
  };
}

const failed = (v: ProbeVerdict) =>
  Object.entries(v.checks)
    .filter(([, c]) => !c.ok)
    .map(([name]) => name);

describe('probeTestGroup', () => {
  it('passes a turn that echoes the marker, is recorded delivered, and reports the pinned provider and model', async () => {
    const world = newWorld();
    const v = await probeTestGroup(FOLDER, { timeoutMs: 60_000 }, deps(world));

    expect(failed(v)).toEqual([]);
    expect(v.pass).toBe(true);
    expect(v.sessionId).toBe('sess-probe');
    expect(v.messageId).toBe(`${world.routed[0].message.id}:${AG}`);
    expect(world.routed).toHaveLength(1);
    expect(world.routed[0]).toMatchObject({ channelType: 'cli', platformId: PLATFORM, threadId: null });
    expect(v.checks.usage.detail).toBe('turn_usage claude/claude-opus-5-5');
  });

  it('fails the reply check when the agent answers without the marker, quoting what it said', async () => {
    const world = newWorld((e, w, m) => goodAgent(e, w, m, 'Provider unavailable, try again later.'));
    const v = await probeTestGroup(FOLDER, { timeoutMs: 20_000 }, deps(world));

    expect(failed(v)).toEqual(['reply']);
    expect(v.checks.reply.detail).toContain('Provider unavailable');
  });

  it('fails the reply check when the reply was not recorded delivered', async () => {
    const world = newWorld((e, w, m) => {
      goodAgent(e, w, m);
      w.delivered.set(`out-${e.message.id}:${AG}`, {
        status: 'failed',
        platform_message_id: null,
        delivered_at: iso(w),
      });
    });
    const v = await probeTestGroup(FOLDER, { timeoutMs: 20_000 }, deps(world));

    expect(failed(v)).toEqual(['reply']);
    expect(v.checks.reply.detail).toContain('delivery: failed');
  });

  it('does not count a usage row an earlier turn of the same session wrote', async () => {
    const world = newWorld((e, w, m) => {
      const id = `${e.message.id}:${AG}`;
      outRow(w, { id: `out-${id}`, kind: 'chat', in_reply_to: id, content: JSON.stringify({ text: m }) });
      w.delivered.set(`out-${id}`, { status: 'delivered', platform_message_id: null, delivered_at: iso(w) });
    });
    world.session = { id: 'sess-probe', containerStatus: 'running' };
    usageRow(world, 'claude', 'claude-opus-5-5', new Date(T0 - 60_000).toISOString());

    const v = await probeTestGroup(FOLDER, { timeoutMs: 20_000 }, deps(world));

    expect(failed(v)).toEqual(['usage']);
    expect(v.containerAtStart).toBe('running');
  });

  it('fails usage on another model and names the model it saw', async () => {
    const world = newWorld();
    world.expected = { provider: 'claude', model: 'claude-sonnet-5-5', source: 'container.json model' };
    const v = await probeTestGroup(FOLDER, { timeoutMs: 20_000 }, deps(world));

    expect(failed(v)).toEqual(['usage']);
    expect(v.checks.usage.detail).toBe(
      'expected claude/claude-sonnet-5-5 (container.json model), seen: claude/claude-opus-5-5',
    );
  });

  it('fails usage when the group pins no model and none was passed', async () => {
    const world = newWorld();
    world.expected = { provider: 'claude', model: null, source: 'install default' };
    const v = await probeTestGroup(FOLDER, { timeoutMs: 20_000 }, deps(world));

    expect(failed(v)).toEqual(['usage']);
    expect(v.checks.usage.detail).toContain('pin one on the group or pass --expect-model');
  });

  it('times out with routing failed when no session ever takes the message', async () => {
    const world = newWorld();
    const d = deps(world);
    d.route = async () => {};
    const v = await probeTestGroup(FOLDER, { timeoutMs: 20_000 }, d);

    expect(v.pass).toBe(false);
    expect(v.checks.routed.detail).toContain('no session');
    expect(v.sessionId).toBeNull();
  });

  it('checks a named tool against outbound system actions written since the probe started', async () => {
    const withTool = newWorld((e, w, m) => {
      goodAgent(e, w, m);
      outRow(w, { id: 'sys-1', kind: 'system', content: JSON.stringify({ action: 'schedule_wake' }) });
    });
    const ok = await probeTestGroup(FOLDER, { timeoutMs: 20_000, expectTool: 'schedule_wake' }, deps(withTool));
    expect(failed(ok)).toEqual([]);

    const without = newWorld();
    without.session = { id: 'sess-probe', containerStatus: 'stopped' };
    outRow(without, { id: 'sys-old', kind: 'system', content: JSON.stringify({ action: 'schedule_wake' }) });
    const missing = await probeTestGroup(FOLDER, { timeoutMs: 20_000, expectTool: 'schedule_wake' }, deps(without));
    expect(failed(missing)).toEqual(['tool']);
  });

  it('fails auth only on a 401/403 line naming this group or its session', async () => {
    const other = newWorld();
    other.logs = ['[10:00:01.000+00:00] WARN OneCLI 401 for ag-someone-else'];
    expect(failed(await probeTestGroup(FOLDER, { timeoutMs: 20_000 }, deps(other)))).toEqual([]);

    const ours = newWorld();
    ours.logs = ['[10:00:01.000+00:00] WARN provider returned 401 {"sessionId":"sess-probe"}'];
    const v = await probeTestGroup(FOLDER, { timeoutMs: 20_000 }, deps(ours));
    expect(failed(v)).toEqual(['auth']);
    expect(v.checks.auth.detail).toContain('1 401/403 log line(s) name this group');
  });

  it('fails auth on the exact group id only, not on a longer id that starts with it', async () => {
    const world = newWorld();
    world.logs = ['[10:00:01.000+00:00] WARN 401 for fleet-probe-claude2 and ag-test-probe-old'];
    expect(failed(await probeTestGroup(FOLDER, { timeoutMs: 20_000 }, deps(world)))).toEqual([]);

    const exact = newWorld();
    exact.logs = ['[10:00:01.000+00:00] WARN 401 for fleet-probe-claude: denied'];
    expect(failed(await probeTestGroup(FOLDER, { timeoutMs: 20_000 }, deps(exact)))).toEqual(['auth']);
  });

  it('refuses a group outside the test prefix before reading anything', async () => {
    await expect(hostProbeDeps('/nonexistent').resolveTarget('acme-main')).rejects.toThrow(
      'only test groups can be probed',
    );
  });
});

describe('startPostBootProbes', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const summary = (state: ProbeRunSummary['state'], results: ProbeVerdict[] = []): ProbeRunSummary => ({
    state,
    finishedAt: new Date(T0).toISOString(),
    results,
  });

  async function run(result: ProbeRunSummary) {
    const recorded: ProbeRunSummary[] = [];
    const alerts: string[] = [];
    startPostBootProbes({
      delayMs: 1_000,
      probe: async () => result,
      record: (s) => recorded.push(s),
      notify: async (text) => {
        alerts.push(text);
        return true;
      },
      header: 'Post-deploy (build abc1234)',
      onError: (err) => {
        throw err;
      },
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(recorded).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    return { recorded, alerts };
  }

  it('records and pages a run that throws instead of dropping it', async () => {
    const recorded: ProbeRunSummary[] = [];
    const alerts: string[] = [];
    startPostBootProbes({
      delayMs: 1_000,
      probe: async () => {
        throw new Error('central db unavailable');
      },
      record: (s) => recorded.push(s),
      notify: async (text) => {
        alerts.push(text);
        return true;
      },
      header: 'Post-restart',
      onError: (err) => {
        throw err;
      },
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(recorded).toMatchObject([{ state: 'fail', error: 'fleet probe run failed: central db unavailable' }]);
    expect(alerts).toEqual(['Post-restart: fleet probe FAILED\nfleet probe run failed: central db unavailable']);
  });

  it('records every outcome and pages only on a failure, naming the failed check', async () => {
    const world = newWorld((e, w, m) => goodAgent(e, w, m, 'nope'));
    const bad = await probeTestGroup(FOLDER, { timeoutMs: 20_000 }, deps(world));

    const failing = await run(summary('fail', [bad]));
    expect(failing.recorded.map((s) => s.state)).toEqual(['fail']);
    expect(failing.alerts).toHaveLength(1);
    expect(failing.alerts[0]).toContain('Post-deploy (build abc1234): fleet probe FAILED');
    expect(failing.alerts[0]).toContain(`${FOLDER}: reply:`);

    for (const state of ['pass', 'no-test-groups'] as const) {
      const quiet = await run(summary(state));
      expect(quiet.recorded.map((s) => s.state)).toEqual([state]);
      expect(quiet.alerts).toEqual([]);
    }
  });
});

describe('expectedModel', () => {
  it('resolves a pinned alias, then the host env the spawn passes on, then the install default', () => {
    expect(expectedModel('agy', 'gemini-4-neon', {})).toEqual({
      model: 'gemini-4-neon',
      source: 'container.json model',
    });
    expect(expectedModel('codex', undefined, { CODEX_MODEL: 'gpt-x-test' })).toEqual({
      model: 'gpt-x-test',
      source: 'host CODEX_MODEL',
    });
    expect(expectedModel('opencode', undefined, {})).toEqual({
      model: 'opencode-go/deepseek-v4.1-flash',
      source: 'install default',
    });
    expect(expectedModel('claude', undefined, { CODEX_MODEL: 'ignored' }).source).toBe('install default');
  });
});

describe('AUTH_FAILURE_RE', () => {
  it.each([
    ['[2026-12-18 10:00:26.401+00:00] INFO turn done {"sessionId":"sess-probe"}', false],
    ['[2026-12-18 10:00:26.403+00:00] INFO turn done', false],
    ['[2026-12-18 10:00:26.100+00:00] WARN provider returned 401 Unauthorized', true],
    ['[2026-12-18 10:00:26.100+00:00] WARN gateway answered {"status":403}', true],
    ['[2026-12-18 10:00:26.100+00:00] INFO session sess-1797401403 idle', false],
  ])('%s', (line, hit) => {
    expect(AUTH_FAILURE_RE.test(line)).toBe(hit);
  });
});

describe('hostProbeDeps over real session databases', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-probe-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('judges a probe from the inbound, delivered, outbound and turn_usage rows a real turn leaves', async () => {
    const sessionDir = path.join(dir, 'data', 'v2-sessions', AG, 'sess-probe');
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.mkdirSync(path.join(dir, 'logs'));
    fs.writeFileSync(
      path.join(dir, 'logs', 'nanoclaw.error.log'),
      '[2026-12-18 10:00:06.401+00:00] WARN slow turn {"sessionId":"sess-probe"}\n',
    );
    const inbound = new Database(path.join(sessionDir, 'inbound.db'));
    inbound.exec(INBOUND_SCHEMA);
    const outbound = new Database(path.join(sessionDir, 'outbound.db'));
    outbound.exec(OUTBOUND_SCHEMA);
    outbound.exec(
      'CREATE TABLE turn_usage (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, provider TEXT NOT NULL, model TEXT, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, cost_usd REAL)',
    );

    const world = newWorld();
    const real = hostProbeDeps(path.join(dir, 'logs'), path.join(dir, 'data'));
    const d: ProbeDeps = {
      ...deps(world),
      inboundState: real.inboundState,
      deliveryRecord: real.deliveryRecord,
      outboundSince: real.outboundSince,
      usageSince: real.usageSince,
      logLines: real.logLines,
      route: async (event) => {
        world.session = { id: 'sess-probe', containerStatus: 'stopped' };
        const id = `${event.message.id}:${AG}`;
        const marker = /PROBE-[\w-]+$/m.exec(
          (JSON.parse(event.message.content) as { text: string }).text.split('\n')[0],
        )![0];
        const at = new Date(world.nowMs + 1_000).toISOString();
        world.nowMs += 10_000;
        inbound
          .prepare('INSERT INTO messages_in (id, seq, kind, timestamp, status, content) VALUES (?, 1, ?, ?, ?, ?)')
          .run(id, 'chat', at, 'completed', event.message.content);
        outbound
          .prepare(
            "INSERT INTO messages_out (id, seq, in_reply_to, timestamp, kind, platform_id, channel_type, content) VALUES ('st-1', 1, ?, ?, 'status', ?, 'cli', '{}'), ('out-1', 2, NULL, ?, 'chat', ?, 'cli', ?)",
          )
          .run(id, at, PLATFORM, at, PLATFORM, JSON.stringify({ text: marker }));
        inbound
          .prepare("INSERT INTO delivered (message_out_id, status, delivered_at) VALUES ('out-1', 'delivered', ?)")
          .run(at);
        outbound
          .prepare("INSERT INTO turn_usage (ts, provider, model) VALUES (?, 'claude', 'claude-opus-5-5')")
          .run(at);
      },
    };

    const v = await probeTestGroup(FOLDER, { timeoutMs: 20_000 }, d);
    inbound.close();
    outbound.close();

    expect(Object.fromEntries(Object.entries(v.checks).map(([k, c]) => [k, c.detail]))).toEqual({
      routed: 'in session sess-probe (status completed)',
      reply: `reply out-1 recorded delivered to cli/${PLATFORM}`,
      usage: 'turn_usage claude/claude-opus-5-5',
      auth: 'no 401/403 naming this group in the window',
    });
    expect(v.pass).toBe(true);
  });
});

describe('probeAllTestGroups', () => {
  it('turns a group whose probe throws into a failed verdict and still probes the next group', async () => {
    const world = newWorld();
    const d = deps(world);
    d.listGroups = async () => ['fleet-probe-broken', FOLDER];
    const resolve = d.resolveTarget;
    d.resolveTarget = async (folder) => ({ ...(await resolve(folder)), folder });
    d.findSession = async (target) => {
      if (target.folder === 'fleet-probe-broken') throw new Error('database is locked');
      return world.session;
    };

    const run = await probeAllTestGroups({ timeoutMs: 20_000 }, d);

    expect(run.state).toBe('fail');
    expect(run.results.map((r) => [r.group, r.pass, r.error ?? null])).toEqual([
      ['fleet-probe-broken', false, 'probe failed: database is locked'],
      [FOLDER, true, null],
    ]);
  });

  it('keeps the verdicts it collected when the log cannot be read, failing only their auth check', async () => {
    const world = newWorld();
    const d = deps(world);
    d.logLines = () => {
      throw new Error('EACCES: nanoclaw.log');
    };
    const run = await probeAllTestGroups({ timeoutMs: 20_000 }, d);
    expect(run.results).toHaveLength(1);
    expect(run.results[0].checks.reply.ok).toBe(true);
    expect(run.results[0].checks.auth).toEqual({ ok: false, detail: 'log window unreadable: EACCES: nanoclaw.log' });
    expect(run.state).toBe('fail');
  });

  it('scans the log once for the whole run and fails a group a 401 names, or any unplaced 401', async () => {
    const world = newWorld();
    const d = deps(world);
    let scans = 0;
    d.listGroups = async () => [FOLDER, FOLDER];
    d.logLines = () => {
      scans++;
      return { records: [`WARN provider returned 401 ${AG}`], unknownMatching: 0 };
    };
    const run = await probeAllTestGroups({ timeoutMs: 20_000 }, d);
    expect(scans).toBe(1);
    expect(run.results.map((r) => r.checks.auth.ok)).toEqual([false, false]);
    expect(run.state).toBe('fail');

    const unplaced = newWorld();
    const d2 = deps(unplaced);
    d2.logLines = () => ({ records: [], unknownMatching: 1 });
    const v = await probeTestGroup(FOLDER, { timeoutMs: 20_000 }, d2);
    expect(v.checks.auth).toEqual({
      ok: false,
      detail: 'no 401/403 naming this group in the window; 1 401/403 line(s) with no UTC offset, unplaced',
    });
  });
});

describe('probeTargetFrom', () => {
  const cli = { id: 'mg-probe', channel_type: 'cli', platform_id: PLATFORM, instance: undefined };

  it('accepts a test group alone on its own CLI messaging group', () => {
    expect(probeTargetFrom(FOLDER, AG, [cli], [AG])).toEqual({
      folder: FOLDER,
      agentGroupId: AG,
      messagingGroupId: 'mg-probe',
      channelType: 'cli',
      instance: 'cli',
      platformId: PLATFORM,
    });
  });

  it.each([
    ['a second agent on its messaging group', [cli], [AG, 'ag-real-client'], 'also wired: ag-real-client'],
    [
      'a Slack wiring beside the CLI one',
      [cli, { id: 'mg-s', channel_type: 'slack', platform_id: 'C1', instance: undefined }],
      [AG],
      'wired: cli/fleet-probe-claude, slack/C1',
    ],
    [
      'only a Discord wiring',
      [{ id: 'mg-d', channel_type: 'discord', platform_id: 'd1', instance: undefined }],
      [AG],
      'wired: discord/d1',
    ],
    ['the shared cli/local', [{ ...cli, platform_id: 'local' }], [AG], 'wired: cli/local'],
    ['no wiring', [], [], 'wired: none'],
    ['a messaging group this group is not on', [cli], ['ag-other'], 'also wired: ag-other'],
  ])('refuses %s', (_name, wirings, agents, message) => {
    expect(() => probeTargetFrom(FOLDER, AG, wirings, agents)).toThrow(message);
  });

  it('refuses a folder outside the test prefix', () => {
    expect(() => probeTargetFrom('acme-main', AG, [cli], [AG])).toThrow('only test groups can be probed');
  });
});
