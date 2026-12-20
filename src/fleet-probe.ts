/**
 * Fleet probe: drive one real turn on a throwaway test agent group and judge the outcome from the records the host
 * and runner already keep. The message enters through `routeInbound`, the router entry every channel adapter calls,
 * so access, engage, session resolution, the container wake and delivery all run as they do for a chat message.
 *
 * Only groups whose folder starts with `fleet-probe-` can be probed, each wired to one CLI messaging group other
 * than `cli/local`: a probe makes the agent act, and a real group must never act on a synthetic message. The CLI
 * adapter's `deliver()` posts nowhere for such a platform id, so the reply check proves the host's delivery loop
 * recorded the reply as delivered, not that any chat platform showed it.
 */
import { randomUUID } from 'crypto';

import { readContainerConfig, resolveGroupProvider } from './container-config.js';
import { getAgentGroupByFolder, getAllAgentGroups } from './db/agent-groups.js';
import { getMessagingGroupAgents, getMessagingGroupsByAgentGroup } from './db/messaging-groups.js';
import { findSessionByAgentGroupAndMessagingGroup } from './db/sessions.js';
import { REPO_ROOT } from './config.js';
import { scanLogWindow } from './log-window.js';
import { readSessionInbound, readSessionOutbound } from './modules/mailbox/read-only.js';
import type { DeliveryRecord, MessageFeedRow, SessionTurnUsageRow } from './modules/mailbox/ops/reads.js';
import { HOST_MODEL_ENV, installDefaultModels } from './providers/default-models.js';
import { messageIdForAgent, routeInbound } from './router.js';
import type { InboundEvent } from './channels/adapter.js';
import type { MessagingGroup } from './types.js';
import type { ProbeCheck, ProbeRunSummary, ProbeVerdict } from './fleet-probe-report.js';
import path from 'path';

export const PROBE_FOLDER_PREFIX = 'fleet-probe-';
export const DEFAULT_PROBE_TIMEOUT_MS = 5 * 60_000;
/** Long enough for adapters, adoption and the first sweep to settle before test turns compete with real ones. */
export const POST_BOOT_PROBE_DELAY_MS = 3 * 60_000;
const POLL_MS = 2_000;
const MAX_LISTED_LINES = 3;
const FEED_PAGE = 500;
/** Not after a dot: a log stamp's milliseconds (`12:00:26.401+00:00`) must not read as a status. */
export const AUTH_FAILURE_RE = /(?<![.\w])(?:401|403)(?!\w)/;

export interface ProbeOptions {
  timeoutMs?: number;
  /** An outbound `kind`, or the `action` of a `system` row, that the turn must write. */
  expectTool?: string;
  /** The resolved model id the turn must report; defaults to the group's pinned model. */
  expectModel?: string;
  /** Appended to the probe message, e.g. to ask for the tool `expectTool` names. */
  text?: string;
  /** Leave `auth` to the caller, which scans the log once for a whole run. */
  deferAuth?: boolean;
}

interface ProbeTarget {
  folder: string;
  agentGroupId: string;
  messagingGroupId: string;
  channelType: string;
  instance: string;
  platformId: string;
}

interface SessionRef {
  id: string;
  containerStatus: string | null;
}

interface Expected {
  provider: string;
  model: string | null;
  /** Which layer named the model, so a mismatch says what the probe expected and why. */
  source: string;
}

/** Everything the probe touches outside itself, so the judgement can be tested without a host. */
export interface ProbeDeps {
  listGroups(): Promise<string[]>;
  resolveTarget(folder: string): Promise<ProbeTarget>;
  findSession(target: ProbeTarget): Promise<SessionRef | null>;
  expected(target: ProbeTarget, expectModel: string | undefined): Promise<Expected>;
  route(event: InboundEvent): Promise<void>;
  inboundState(target: ProbeTarget, sessionId: string, messageId: string): { status: string | null } | null | undefined;
  deliveryRecord(target: ProbeTarget, sessionId: string, messageOutId: string): DeliveryRecord | null | undefined;
  outboundSince(target: ProbeTarget, sessionId: string, afterSeq: number | null): MessageFeedRow[] | undefined;
  usageSince(target: ProbeTarget, sessionId: string, afterId: number): SessionTurnUsageRow[] | undefined;
  logLines(sinceMs: number, untilMs: number): { records: string[]; unknownMatching: number };
  now(): number;
  sleep(ms: number): Promise<void>;
}

function notRun(detail: string): ProbeCheck {
  return { ok: false, detail };
}

/** Row content the runner wrote; a row that is not a JSON object has no text or action to read. */
function contentField(content: string, field: 'text' | 'action'): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    return undefined;
  }
  return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>)[field] : undefined;
}

function replyText(content: string): string {
  const text = contentField(content, 'text');
  return typeof text === 'string' ? text : '';
}

function writesTool(row: MessageFeedRow, tool: string): boolean {
  return row.kind === tool || (row.kind === 'system' && contentField(row.content, 'action') === tool);
}

function lastSeq(rows: MessageFeedRow[] | undefined): number | null {
  return rows && rows.length > 0 ? rows[rows.length - 1].seq : null;
}

function lastUsageId(rows: SessionTurnUsageRow[] | undefined): number {
  return rows && rows.length > 0 ? rows[rows.length - 1].id : 0;
}

/** One probe turn against one test group. Never throws: a probe that cannot run says why in `error`. */
export async function probeTestGroup(folder: string, options: ProbeOptions, deps: ProbeDeps): Promise<ProbeVerdict> {
  const startedAt = new Date(deps.now()).toISOString();
  try {
    return await runProbe(folder, options, deps);
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: an unexpected failure becomes this group's failed verdict, so the other groups still run
  } catch (err) {
    return {
      pass: false,
      group: folder,
      agentGroupId: null,
      sessionId: null,
      messageId: null,
      startedAt,
      finishedAt: new Date(deps.now()).toISOString(),
      containerAtStart: null,
      checks: {
        routed: notRun('not run'),
        reply: notRun('not run'),
        usage: notRun('not run'),
        auth: notRun('not run'),
      },
      error: `probe failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function runProbe(folder: string, options: ProbeOptions, deps: ProbeDeps): Promise<ProbeVerdict> {
  const startMs = deps.now();
  const startedAt = new Date(startMs).toISOString();
  const verdict: ProbeVerdict = {
    pass: false,
    group: folder,
    agentGroupId: null,
    sessionId: null,
    messageId: null,
    startedAt,
    finishedAt: startedAt,
    containerAtStart: null,
    checks: {
      routed: notRun('not run'),
      reply: notRun('not run'),
      usage: notRun('not run'),
      ...(options.expectTool ? { tool: notRun('not run') } : {}),
      auth: notRun('not run'),
    },
  };
  const finish = (): ProbeVerdict => {
    verdict.finishedAt = new Date(deps.now()).toISOString();
    const checks = Object.values(verdict.checks);
    verdict.pass = verdict.error === undefined && checks.every((c) => c.ok);
    return verdict;
  };

  let target: ProbeTarget;
  let expected: Expected;
  try {
    target = await deps.resolveTarget(folder);
    verdict.agentGroupId = target.agentGroupId;
    expected = await deps.expected(target, options.expectModel);
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: a target that cannot be resolved ends the probe with the reason as its error
  } catch (err) {
    verdict.error = err instanceof Error ? err.message : String(err);
    return finish();
  }

  const before = await deps.findSession(target);
  verdict.containerAtStart = before?.containerStatus ?? null;
  const outboundBaseline = before ? lastSeq(deps.outboundSince(target, before.id, null)) : null;
  const usageBaseline = before ? lastUsageId(deps.usageSince(target, before.id, 0)) : 0;

  const baseId = `fleet-probe-${randomUUID()}`;
  const marker = `PROBE-${baseId.slice(-12)}`;
  verdict.messageId = messageIdForAgent(baseId, target.agentGroupId);
  const text =
    `Fleet probe ${marker}. Reply with exactly this line and nothing else: ${marker}` +
    (options.text ? `\n\n${options.text}` : '');

  try {
    await deps.route({
      channelType: target.channelType,
      instance: target.instance,
      platformId: target.platformId,
      threadId: null,
      message: {
        id: baseId,
        kind: 'chat',
        timestamp: startedAt,
        content: JSON.stringify({ text, sender: 'fleet-probe', senderId: 'cli:local' }),
      },
    });
    // eslint-disable-next-line no-catch-all/no-catch-all -- abort: a routing failure ends the probe with the reason as its error
  } catch (err) {
    verdict.error = `routing threw: ${err instanceof Error ? err.message : String(err)}`;
    return finish();
  }

  const deadline = startMs + (options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS);
  let session: SessionRef | null = null;
  for (;;) {
    session ??= await deps.findSession(target);
    if (session) {
      verdict.sessionId = session.id;
      judge(verdict, target, session.id, marker, expected, options, deps, {
        outboundBaseline: before?.id === session.id ? outboundBaseline : null,
        usageBaseline: before?.id === session.id ? usageBaseline : 0,
        startedAt,
      });
    }
    const { routed, reply, usage, tool } = verdict.checks;
    if (routed.ok && reply.ok && usage.ok && (tool?.ok ?? true)) break;
    if (deps.now() >= deadline) {
      if (!session) verdict.checks.routed = notRun('no session for the probe group after routing (wiring or gate?)');
      break;
    }
    await deps.sleep(POLL_MS);
  }

  if (!options.deferAuth) {
    verdict.checks.auth = judgeAuth(deps.logLines(startMs, deps.now()), verdict);
  }
  return finish();
}

function judge(
  verdict: ProbeVerdict,
  target: ProbeTarget,
  sessionId: string,
  marker: string,
  expected: Expected,
  options: ProbeOptions,
  deps: ProbeDeps,
  base: { outboundBaseline: number | null; usageBaseline: number; startedAt: string },
): void {
  const messageId = verdict.messageId!;
  const inbound = deps.inboundState(target, sessionId, messageId);
  verdict.checks.routed = inbound
    ? { ok: true, detail: `in session ${sessionId} (status ${inbound.status ?? 'unknown'})` }
    : notRun(`message ${messageId} not in session ${sessionId}'s inbound`);
  if (!inbound) return;

  const outbound = deps.outboundSince(target, sessionId, base.outboundBaseline) ?? [];
  // A final answer can carry no in_reply_to; the marker echo is what ties it to this probe.
  const replies = outbound.filter((r) => r.kind === 'chat' && (r.in_reply_to === messageId || r.in_reply_to === null));
  const matching = replies.find((r) => replyText(r.content).includes(marker));
  if (!matching) {
    verdict.checks.reply = notRun(
      replies.length > 0
        ? `${replies.length} reply row(s), none echoing ${marker}: "${replyText(replies[0].content).slice(0, 120)}"`
        : 'no reply row yet',
    );
  } else {
    const record = deps.deliveryRecord(target, sessionId, matching.id);
    const addressOk = matching.channel_type === target.channelType && matching.platform_id === target.platformId;
    verdict.checks.reply =
      record?.status === 'delivered' && addressOk
        ? { ok: true, detail: `reply ${matching.id} recorded delivered to ${target.channelType}/${target.platformId}` }
        : notRun(
            !addressOk
              ? `reply ${matching.id} addressed to ${matching.channel_type}/${matching.platform_id}`
              : `reply ${matching.id} delivery: ${record?.status ?? 'not recorded yet'}`,
          );
  }

  const usage = (deps.usageSince(target, sessionId, base.usageBaseline) ?? []).filter((u) => u.ts >= base.startedAt);
  const hit = usage.find(
    (u) => u.provider === expected.provider && expected.model !== null && u.model === expected.model,
  );
  const seen = [...new Set(usage.map((u) => `${u.provider}/${u.model ?? 'null'}`))].join(', ') || 'none';
  verdict.checks.usage = hit
    ? { ok: true, detail: `turn_usage ${hit.provider}/${hit.model}` }
    : notRun(
        expected.model === null
          ? `no model to expect for ${expected.provider}: pin one on the group or pass --expect-model (seen: ${seen})`
          : `expected ${expected.provider}/${expected.model} (${expected.source}), seen: ${seen}`,
      );

  if (options.expectTool) {
    const tool = options.expectTool;
    const wrote = outbound.find((r) => writesTool(r, tool));
    verdict.checks.tool = wrote
      ? { ok: true, detail: `${tool} written as outbound ${wrote.id}` }
      : notRun(`no outbound ${tool} row since the probe started`);
  }
}

/** Whole id only: "fleet-probe-opencode" must not match inside "fleet-probe-opencode2" or "ag-1-x". */
function namesId(line: string, id: string): boolean {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\w-])${escaped}(?![\\w-])`).test(line);
}

/** Only lines naming this group or session count: another group's 401 says nothing about this one. */
function judgeAuth(scan: { records: string[]; unknownMatching: number }, verdict: ProbeVerdict): ProbeCheck {
  const ids = [verdict.group, ...[verdict.agentGroupId, verdict.sessionId].filter((id): id is string => id !== null)];
  const ours = scan.records.filter((line) => ids.some((id) => namesId(line, id)));
  const unknown =
    scan.unknownMatching > 0 ? `; ${scan.unknownMatching} 401/403 line(s) with no UTC offset, unplaced` : '';
  if (ours.length > 0) {
    return notRun(
      `${ours.length} 401/403 log line(s) name this group: ${ours
        .slice(0, MAX_LISTED_LINES)
        .map((l) => l.split('\n')[0].slice(0, 200))
        .join(' | ')}${unknown}`,
    );
  }
  // An unplaced line cannot be ruled out of the window, so it fails closed rather than passing on missing evidence.
  if (scan.unknownMatching > 0) return notRun(`no 401/403 naming this group in the window${unknown}`);
  return { ok: true, detail: 'no 401/403 naming this group in the window' };
}

/**
 * A probe makes every agent wired to its messaging group act, so the wiring must be one-to-one both ways: the test
 * group on exactly one CLI messaging group other than cli/local, and nothing else wired to that messaging group.
 */
export function probeTargetFrom(
  folder: string,
  agentGroupId: string,
  groupWirings: readonly Pick<MessagingGroup, 'id' | 'channel_type' | 'platform_id' | 'instance'>[],
  agentsOnMessagingGroup: readonly string[],
): ProbeTarget {
  if (!folder.startsWith(PROBE_FOLDER_PREFIX)) {
    throw new Error(`only test groups can be probed: the folder must start with "${PROBE_FOLDER_PREFIX}"`);
  }
  const named = groupWirings.map((mg) => `${mg.channel_type}/${mg.platform_id}`).join(', ') || 'none';
  const mg = groupWirings[0];
  if (groupWirings.length !== 1 || mg.channel_type !== 'cli' || mg.platform_id === 'local') {
    throw new Error(
      `"${folder}" must be wired to exactly one CLI messaging group other than cli/local, and nothing else (wired: ${named})`,
    );
  }
  const others = agentsOnMessagingGroup.filter((id) => id !== agentGroupId);
  if (others.length > 0 || !agentsOnMessagingGroup.includes(agentGroupId)) {
    throw new Error(
      `cli/${mg.platform_id} must carry only "${folder}"; also wired: ${others.join(', ') || 'none'} (a probe would make them act)`,
    );
  }
  return {
    folder,
    agentGroupId,
    messagingGroupId: mg.id,
    channelType: mg.channel_type,
    instance: mg.instance ?? mg.channel_type,
    platformId: mg.platform_id,
  };
}

async function resolveProbeTarget(folder: string): Promise<ProbeTarget> {
  if (!folder.startsWith(PROBE_FOLDER_PREFIX)) return probeTargetFrom(folder, '', [], []);
  const group = await getAgentGroupByFolder(folder);
  if (!group) throw new Error(`no agent group with folder "${folder}"`);
  const wirings = await getMessagingGroupsByAgentGroup(group.id);
  const agents =
    wirings.length === 1 ? (await getMessagingGroupAgents(wirings[0].id)).map((w) => w.agent_group_id) : [];
  return probeTargetFrom(folder, group.id, wirings, agents);
}

/** The group's pin, else the install-wide host env the spawn passes on, else the provider's install default. */
export function expectedModel(
  provider: string,
  pinned: string | undefined,
  hostEnv: NodeJS.ProcessEnv,
): Pick<Expected, 'model' | 'source'> {
  const defaults = installDefaultModels(provider);
  if (pinned) return { model: defaults[pinned] ?? pinned, source: 'container.json model' };
  const envKey = Object.hasOwn(HOST_MODEL_ENV, provider) ? HOST_MODEL_ENV[provider] : undefined;
  const fromEnv = envKey ? hostEnv[envKey] : undefined;
  if (envKey && fromEnv) return { model: fromEnv, source: `host ${envKey}` };
  return { model: defaults.default ?? null, source: 'install default' };
}

async function resolveExpected(target: ProbeTarget, expectModel: string | undefined): Promise<Expected> {
  const provider = await resolveGroupProvider(target.agentGroupId);
  if (expectModel) return { provider, model: expectModel, source: '--expect-model' };
  return { provider, ...expectedModel(provider, readContainerConfig(target.folder).model, process.env) };
}

export function hostProbeDeps(logsDir: string = path.join(REPO_ROOT, 'logs'), dataDir?: string): ProbeDeps {
  const loc = (target: ProbeTarget, sessionId: string) => ({ agentGroupId: target.agentGroupId, sessionId, dataDir });
  return {
    listGroups: listProbeGroups,
    resolveTarget: resolveProbeTarget,
    findSession: async (target) => {
      const s = await findSessionByAgentGroupAndMessagingGroup(target.agentGroupId, target.messagingGroupId);
      return s ? { id: s.id, containerStatus: s.container_status ?? null } : null;
    },
    expected: resolveExpected,
    route: routeInbound,
    inboundState: (target, sessionId, id) =>
      readSessionInbound(loc(target, sessionId), (db) => db.getInboundMessageState(id)),
    deliveryRecord: (target, sessionId, id) =>
      readSessionInbound(loc(target, sessionId), (db) => db.getDeliveryRecord(id)),
    outboundSince: (target, sessionId, afterSeq) =>
      readSessionOutbound(loc(target, sessionId), (db) => {
        if (afterSeq === null) return db.listOutboundFeed(null, FEED_PAGE);
        const rows: MessageFeedRow[] = [];
        for (
          let page = db.listOutboundFeed(afterSeq, FEED_PAGE);
          ;
          page = db.listOutboundFeed(lastSeq(rows), FEED_PAGE)
        ) {
          rows.push(...page);
          if (page.length < FEED_PAGE) return rows;
        }
      }),
    usageSince: (target, sessionId, afterId) =>
      readSessionOutbound(loc(target, sessionId), (db) => db.listTurnUsageSince(afterId)),
    logLines: (sinceMs, untilMs) => {
      const scan = scanLogWindow({ logsDir, sinceMs, untilMs, match: AUTH_FAILURE_RE });
      return { records: scan.records, unknownMatching: scan.unknownMatching ?? 0 };
    },
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

/** Folders of every test group, sorted, for the post-boot run and `--all`. */
async function listProbeGroups(): Promise<string[]> {
  return (await getAllAgentGroups())
    .map((g) => g.folder)
    .filter((f) => f.startsWith(PROBE_FOLDER_PREFIX))
    .sort();
}

function describeFailure(v: ProbeVerdict): string {
  if (v.error) return `${v.group}: could not run: ${v.error}`;
  const failed = Object.entries(v.checks)
    .filter(([, c]) => !c.ok)
    .map(([name, c]) => `${name}: ${c.detail}`);
  const stale = v.containerAtStart === 'running' ? ' (a container from before this boot answered)' : '';
  return `${v.group}${stale}: ${failed.join('; ')}`;
}

export interface PostBootProbeDeps {
  delayMs: number;
  probe: () => Promise<ProbeRunSummary>;
  record: (summary: ProbeRunSummary) => void;
  notify: (text: string) => Promise<boolean>;
  header: string;
  onError: (err: unknown) => void;
}

/**
 * After a boot settles, probe every test group once, record the outcome in the post-deploy report and page on a
 * failure. Records and warns only: a failing probe never blocks, rolls back or restarts anything.
 */
export function startPostBootProbes(deps: PostBootProbeDeps): void {
  const timer = setTimeout(() => {
    void (async () => {
      let summary: ProbeRunSummary;
      try {
        summary = await deps.probe();
        // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: a run that cannot complete is recorded and paged as a failed run, never dropped
      } catch (err) {
        summary = {
          state: 'fail',
          finishedAt: new Date().toISOString(),
          results: [],
          error: `fleet probe run failed: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      deps.record(summary);
      if (summary.state !== 'fail') return;
      const failures = [
        ...(summary.error ? [summary.error] : []),
        ...summary.results.filter((r) => !r.pass).map(describeFailure),
      ];
      await deps.notify(`${deps.header}: fleet probe FAILED\n${failures.join('\n')}`);
    })().catch(deps.onError);
  }, deps.delayMs);
  timer.unref?.();
}

/**
 * Sequential, so five test groups never spawn five containers at once on a host that is still booting. The log is
 * scanned once for the whole run: each scan reads the live log files synchronously on the host's event loop.
 */
export async function probeAllTestGroups(options: ProbeOptions, deps: ProbeDeps): Promise<ProbeRunSummary> {
  const runStart = deps.now();
  const folders = await deps.listGroups();
  const results: ProbeVerdict[] = [];
  for (const folder of folders) results.push(await probeTestGroup(folder, { ...options, deferAuth: true }, deps));
  const ran = results.filter((v) => v.error === undefined);
  if (ran.length > 0) {
    let scan: ReturnType<ProbeDeps['logLines']> | null = null;
    let scanError = '';
    try {
      scan = deps.logLines(runStart, deps.now());
      // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: an unreadable log fails each group's auth check and keeps the verdicts already collected
    } catch (err) {
      scanError = err instanceof Error ? err.message : String(err);
    }
    for (const r of ran) {
      r.checks.auth = scan ? judgeAuth(scan, r) : notRun(`log window unreadable: ${scanError}`);
      r.pass = Object.values(r.checks).every((c) => c.ok);
    }
  }
  return {
    state: folders.length === 0 ? 'no-test-groups' : results.every((r) => r.pass) ? 'pass' : 'fail',
    finishedAt: new Date(deps.now()).toISOString(),
    results,
  };
}
