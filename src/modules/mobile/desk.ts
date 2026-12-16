import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';

import { DATA_DIR, GROUPS_DIR } from '../../config.js';
import { openContainedFile, readOpenFile } from '../../contained-fs.js';
import { getDb } from '../../db/connection.js';
import { getSession } from '../../db/sessions.js';
import { recordHtmlArtifactRefusal } from '../../delivery.js';
import { htmlAttachmentRefusal } from '../../html-artifact.js';
import { log } from '../../log.js';
import { recentThreadMessages, type ThreadMessage } from '../../message-archive.js';
import { scrubSecrets } from '../../secret-scrubber.js';
import { parseUtcTimestampMs } from '../../thread-context.js';
import { threadPermalink } from '../../thread-links.js';
import { withExistingNanoclawOutboundSync } from '../mailbox/index.js';
import type { TaskListSummary, TaskListSummaryItem } from '../mailbox/ops/session-state.js';
import { leadingAddressees } from '../open-asks/asks.js';
import { getMarks, listAsksWithRoutes } from '../open-asks/store.js';
import { isOwnBotSender } from '../permissions/index.js';
import { SHARED_WORK_DIR_NAME, workgroupSharedDir } from '../workgroup/shared-dirs.js';
import { allLinkedIdentitiesOf, identitiesOf } from './identity.js';
import {
  isApprovalVisibleOnThread,
  listDeskPool,
  loadPendingApprovals,
  sourceWiringKey,
  threadToRead,
  type ThreadToRead,
} from './threads.js';

type DeskLane = 'waiting_on_you' | 'ready_to_review' | 'half_baked' | 'in_flight';
export type DeskTriageState = 'active' | 'snoozed' | 'done';

interface DeskChecklist {
  done: number;
  total: number;
  finished: boolean;
  items: TaskListSummaryItem[];
}

interface DeskApproval {
  approvalId: string;
  title: string;
  action: string;
  createdAt: string;
}

interface DeskAsk {
  id: string;
  text: string;
  askedAt: string;
}

interface DeskPr {
  repo: string;
  number: number;
  title: string;
  status: string;
  url: string;
}

interface DeskArtifact {
  id: string;
  name: string;
  kind: 'image' | 'markdown' | 'html' | 'pdf' | 'data' | 'text';
  contentType: string;
  sizeBytes: number;
  modifiedAt: string;
}

interface DeskAgent {
  sessionId: string;
  agentGroupId: string;
  name: string;
  avatarUrl: string | null;
  running: boolean;
}

interface DeskTriage {
  state: DeskTriageState;
  untilAt: string | null;
  atActivity: string | null;
  updatedAt: string | null;
}

interface DeskThread {
  threadKey: string;
  workgroupId: string;
  workgroupName: string;
  platform: 'slack' | 'discord';
  channelKey: string;
  channelName: string | null;
  title: string;
  dmWith: string | null;
  ownAccount: boolean;
  lane: DeskLane;
  laneReason: string;
  waitingSince: string | null;
  lastActiveAt: string;
  lastHumanReplyAt: string | null;
  lastAgentReplyAt: string | null;
  permalink: string | null;
  agents: DeskAgent[];
  checklist: DeskChecklist | null;
  approvals: DeskApproval[];
  asks: DeskAsk[];
  prs: DeskPr[];
  triage: DeskTriage;
}

export interface DeskFilters {
  workgroup: string | null;
  channel: string | null;
  agent: string | null;
  q: string | null;
  include: 'active' | 'snoozed' | 'done';
  hideCron: boolean;
}

interface DeskResponse {
  threads: DeskThread[];
  workgroups: { id: string; name: string }[];
  channels: { id: string; workgroupId: string; platform: 'slack' | 'discord'; name: string | null }[];
  agents: string[];
  counts: {
    waiting_on_you: number;
    ready_to_review: number;
    half_baked: number;
    in_flight: number;
    snoozed: number;
    done: number;
  };
  hiddenCronCount: number;
  textCutShort?: true;
}

interface TriageRow {
  thread_key: string;
  user_id: string;
  state: 'done' | 'snoozed';
  at_activity: string | null;
  until_at: string | null;
  updated_at: string;
}

interface OutboundSnapshot {
  taskList: TaskListSummary | null;
  /** `null` when container_state has no executing flag (caller falls back to central `container_status`). */
  executing: boolean | null;
}

interface CachedOutbound {
  fetchedAt: number;
  value: OutboundSnapshot;
}

const OUTBOUND_CACHE_TTL_MS = 30_000;
const OUTBOUND_CACHE_MAX = 500;
const ARCHIVE_SCAN_ROWS = 25;
const MAX_ARTIFACT_BYTES = 2 * 1024 * 1024;
const MAX_ARTIFACTS_PER_THREAD = 6;
const MAX_PRS_PER_THREAD = 4;
const NON_BLOCKING_ASK_RE = /^(?:optional|fyi|nothing|none|no action)\b/i;
const NON_BLOCKING_WAITING_ON_RE =
  /^(?:ci|cron|timer|nightly|codex|claude|bot|subagent|pipeline|ci checks?|automated tests?)$/i;
const PR_URL_RE = /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)/g;
const FILE_REF_RE =
  /(?:\/workspace\/workgroup\/artifacts\/|\/workspace\/group\/|groups\/[A-Za-z0-9_.-]+\/)(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.(?:png|jpe?g|webp|pdf|md|html|json|txt|csv)\b|(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.(?:png|jpe?g|webp|pdf|md|html|json|txt|csv)\b/gi;
const SENSITIVE_NAME_RE = /(?:^|[^a-z])(?:secret|token|credential|password|apikey|api_key|private|auth)(?:[^a-z]|$)/i;

const ALLOWED_EXTENSIONS: Record<string, { kind: DeskArtifact['kind']; contentType: string; text: boolean }> = {
  '.png': { kind: 'image', contentType: 'image/png', text: false },
  '.jpg': { kind: 'image', contentType: 'image/jpeg', text: false },
  '.jpeg': { kind: 'image', contentType: 'image/jpeg', text: false },
  '.webp': { kind: 'image', contentType: 'image/webp', text: false },
  '.pdf': { kind: 'pdf', contentType: 'application/pdf', text: false },
  '.md': { kind: 'markdown', contentType: 'text/markdown; charset=utf-8', text: true },
  '.html': { kind: 'html', contentType: 'text/html; charset=utf-8', text: true },
  '.json': { kind: 'data', contentType: 'application/json; charset=utf-8', text: true },
  '.txt': { kind: 'text', contentType: 'text/plain; charset=utf-8', text: true },
  '.csv': { kind: 'data', contentType: 'text/csv; charset=utf-8', text: true },
};

const outboundCache = new Map<string, CachedOutbound>();

function readCachedOutbound(
  agentGroupId: string,
  sessionId: string,
  lastActive: string | null,
  lastOutboundAt: string | null,
  nowMs: number,
): OutboundSnapshot {
  const key = `${sessionId}:${lastActive ?? ''}:${lastOutboundAt ?? ''}`;
  const hit = outboundCache.get(key);
  if (hit && nowMs - hit.fetchedAt < OUTBOUND_CACHE_TTL_MS) return hit.value;
  let value: OutboundSnapshot;
  try {
    value = withExistingNanoclawOutboundSync(agentGroupId, sessionId, (outbound) => {
      const taskList = outbound.readTaskListSummary();
      const cs = outbound.getContainerState();
      const executing = cs && typeof cs.provider_executing === 'number' ? cs.provider_executing === 1 : null;
      return { taskList, executing };
    }) ?? { taskList: null, executing: null };
    // eslint-disable-next-line no-catch-all/no-catch-all -- one unreadable session DB must not break the desk view
  } catch (err) {
    log.debug('Desk: unreadable session outbound db, skipped', { sessionId, err });
    value = { taskList: null, executing: null };
  }
  if (outboundCache.size >= OUTBOUND_CACHE_MAX) {
    const oldest = outboundCache.keys().next().value;
    if (oldest !== undefined) outboundCache.delete(oldest);
  }
  outboundCache.set(key, { fetchedAt: nowMs, value });
  return value;
}

function scrubArtifactText(raw: string): string {
  // Run JSON-aware scrubbing first (handles escaped values), then force plain-text scrubbing so JSON keys are covered too.
  const first = scrubSecrets(raw);
  return scrubSecrets(`x ${first}`).slice(2);
}

function maxTimestamp(...values: Array<string | null | undefined>): string | null {
  let bestMs = -Infinity;
  for (const val of values) {
    if (!val) continue;
    const ms = parseUtcTimestampMs(val);
    if (ms !== null && ms > bestMs) {
      bestMs = ms;
    }
  }
  return Number.isFinite(bestMs) ? new Date(bestMs).toISOString() : null;
}

function formatAge(ms: number): string {
  const clamped = Math.max(0, ms);
  const mins = Math.floor(clamped / 60_000);
  if (mins < 60) return `${Math.max(1, mins)}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function isTriageActive(
  row: Pick<TriageRow, 'state' | 'at_activity' | 'until_at' | 'updated_at'>,
  threadActivityAt: string | null,
  newestApprovalAt: string | null,
  nowMs: number,
): boolean {
  const activityMs = parseUtcTimestampMs(threadActivityAt);
  const atMs = parseUtcTimestampMs(row.at_activity);
  if (activityMs !== null && (atMs === null || activityMs > atMs)) return false;

  const approvalMs = parseUtcTimestampMs(newestApprovalAt);
  const updatedMs = parseUtcTimestampMs(row.updated_at);
  if (approvalMs !== null && (updatedMs === null || approvalMs > updatedMs)) return false;

  if (row.state === 'snoozed') {
    const untilMs = parseUtcTimestampMs(row.until_at);
    if (untilMs === null || nowMs >= untilMs) return false;
  }
  return true;
}

interface LaneClassificationInput {
  running: boolean;
  approvals: DeskApproval[];
  asks: DeskAsk[];
  checklist: DeskChecklist | null;
  prs: DeskPr[];
  artifacts: DeskArtifact[];
  lastActiveAt: string;
  lastHumanReplyAt: string | null;
  lastAgentReplyAt: string | null;
  nowMs: number;
}

export function classifyDeskLane(input: LaneClassificationInput): {
  lane: DeskLane;
  laneReason: string;
  waitingSince: string | null;
} {
  const waitingItems =
    input.checklist?.items.filter(
      (i) => i.status === 'waiting' && !(i.waitingOn && NON_BLOCKING_WAITING_ON_RE.test(i.waitingOn)),
    ) ?? [];

  if (input.approvals.length > 0 || input.asks.length > 0 || waitingItems.length > 0) {
    const timestamps = [
      ...input.approvals.map((a) => a.createdAt),
      ...input.asks.map((a) => a.askedAt),
      ...(waitingItems.length > 0 ? [input.lastActiveAt] : []),
    ]
      .map((ts) => ({ ts, ms: parseUtcTimestampMs(ts) ?? input.nowMs }))
      .sort((a, b) => a.ms - b.ms);
    const oldest = timestamps[0] ?? { ts: input.lastActiveAt, ms: input.nowMs };
    const age = formatAge(input.nowMs - oldest.ms);
    if (input.approvals.length > 0) {
      const label = input.approvals[0].title || input.approvals[0].action;
      return {
        lane: 'waiting_on_you',
        laneReason: `Approval pending (${age}): ${label}`,
        waitingSince: oldest.ts,
      };
    }
    if (input.asks.length > 0) {
      return {
        lane: 'waiting_on_you',
        laneReason: `Needs input (${age}): ${input.asks[0].text.slice(0, 90)}`,
        waitingSince: oldest.ts,
      };
    }
    const item = waitingItems[0];
    return {
      lane: 'waiting_on_you',
      laneReason: item.waitingOn ? `Waiting on ${item.waitingOn}: ${item.text}` : `Waiting: ${item.text}`,
      waitingSince: oldest.ts,
    };
  }

  if (input.running) {
    const progress =
      input.checklist && input.checklist.total > 0
        ? ` · ${input.checklist.done}/${input.checklist.total} steps done`
        : '';
    const activeItem = input.checklist?.items.find((i) => i.status === 'in_progress');
    return {
      lane: 'in_flight',
      laneReason: activeItem ? `${activeItem.text}${progress}` : `Container running${progress}`,
      waitingSince: null,
    };
  }

  const openPrs = input.prs.filter((pr) => pr.status !== 'merged');
  const agentMs = parseUtcTimestampMs(input.lastAgentReplyAt);
  const humanMs = parseUtcTimestampMs(input.lastHumanReplyAt);
  const unansweredAgentWork = agentMs !== null && (humanMs === null || agentMs > humanMs);
  const hasDeliverable = input.checklist?.finished === true || openPrs.length > 0 || input.artifacts.length > 0;

  if (hasDeliverable && unansweredAgentWork) {
    const age = formatAge(input.nowMs - agentMs);
    if (openPrs.length > 0) {
      return {
        lane: 'ready_to_review',
        laneReason: `PR #${openPrs[0].number} ready for review (${age})`,
        waitingSince: null,
      };
    }
    if (input.artifacts.length > 0) {
      const count = input.artifacts.length === 1 ? input.artifacts[0].name : `${input.artifacts.length} files`;
      return {
        lane: 'ready_to_review',
        laneReason: `Agent delivered ${count} — not marked shipped`,
        waitingSince: null,
      };
    }
    return {
      lane: 'ready_to_review',
      laneReason: `Checklist finished (${age}) — awaiting review/ship`,
      waitingSince: null,
    };
  }

  const idleAge = formatAge(input.nowMs - (parseUtcTimestampMs(input.lastActiveAt) ?? input.nowMs));
  if (input.checklist && input.checklist.total > 0 && input.checklist.done < input.checklist.total) {
    return {
      lane: 'half_baked',
      laneReason: `${input.checklist.done}/${input.checklist.total} steps done · idle ${idleAge}`,
      waitingSince: null,
    };
  }
  if (openPrs.length > 0) {
    return {
      lane: 'half_baked',
      laneReason: `PR #${openPrs[0].number} open · idle ${idleAge}`,
      waitingSince: null,
    };
  }
  return {
    lane: 'half_baked',
    laneReason: `Open thread · idle ${idleAge}`,
    waitingSince: null,
  };
}

function mergeChecklists(lists: TaskListSummary[]): DeskChecklist | null {
  const valid = lists.filter((list) => !list.stale);
  if (valid.length === 0) return null;
  const sorted = [...valid].sort((a, b) => (parseUtcTimestampMs(b.at) ?? 0) - (parseUtcTimestampMs(a.at) ?? 0));
  const best = sorted[0];
  return {
    done: best.done,
    total: best.total,
    finished: best.finished,
    items: best.items.map((item) => ({
      text: scrubSecrets(item.text),
      status: item.status,
      waitingOn: item.waitingOn ? scrubSecrets(item.waitingOn) : null,
    })),
  };
}

function checklistMatchesThread(list: TaskListSummary, platformId: string, threadId: string | null): boolean {
  if (list.stale || !list.platformId || !list.threadId || !threadId) return false;
  return list.platformId === platformId && list.threadId === threadId;
}

function extractPrs(messages: ThreadMessage[]): DeskPr[] {
  const byKey = new Map<string, DeskPr>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    PR_URL_RE.lastIndex = 0;
    for (const match of msg.text.matchAll(PR_URL_RE)) {
      const repo = match[1];
      const num = Number(match[2]);
      const key = `${repo}#${num}`;
      if (byKey.has(key)) continue;
      const line =
        msg.text
          .split('\n')
          .map((l) => l.trim())
          .find((l) => l.includes(match[0])) ?? `PR #${num}`;
      const cleaned =
        scrubSecrets(
          line
            .replace(match[0], '')
            .replace(/^[-*•\s:]+/, '')
            .trim(),
        ) || `PR #${num}`;
      byKey.set(key, {
        repo,
        number: num,
        title: cleaned.slice(0, 100),
        status: /\bmerged\b/i.test(msg.text) ? 'merged' : 'open',
        url: match[0],
      });
      if (byKey.size >= MAX_PRS_PER_THREAD) return [...byKey.values()];
    }
  }
  return [...byKey.values()];
}

interface SafeCandidate {
  relative: string;
  preferWorkgroupArtifacts: boolean;
}

type ExtensionSpec = (typeof ALLOWED_EXTENSIONS)[string];

function isSafeRelativeSegments(normalized: string): boolean {
  if (!normalized || normalized.startsWith('/') || normalized.startsWith('..') || normalized.includes('/../')) {
    return false;
  }
  const parts = normalized.split('/');
  if (parts.some((p) => !p || p.startsWith('.'))) return false;
  const base = parts[parts.length - 1];
  if (base === 'container.json' || SENSITIVE_NAME_RE.test(base)) return false;
  const ext = path.extname(base).toLowerCase();
  return Boolean(ALLOWED_EXTENSIONS[ext]);
}

function safeRelativeCandidate(rawRef: string): SafeCandidate | null {
  let rel = rawRef.trim();
  let preferWorkgroupArtifacts = false;
  if (rel.startsWith('/workspace/workgroup/artifacts/')) {
    rel = rel.slice('/workspace/workgroup/artifacts/'.length);
    preferWorkgroupArtifacts = true;
  } else if (rel.startsWith('/workspace/group/')) {
    rel = rel.slice('/workspace/group/'.length);
  } else if (rel.startsWith('groups/')) {
    const slash = rel.indexOf('/', 'groups/'.length);
    if (slash === -1) return null;
    rel = rel.slice(slash + 1);
  }
  const normalized = path.posix.normalize(rel.replace(/\\/g, '/'));
  if (!isSafeRelativeSegments(normalized)) return null;
  return { relative: normalized, preferWorkgroupArtifacts };
}

function isSafeResolvedTarget(realRoot: string, resolvedPath: string): boolean {
  const rel = path.relative(realRoot, resolvedPath).split(path.sep).join('/');
  return isSafeRelativeSegments(rel);
}

/** Verifies the exact canonical path is a real non-symlink directory, rejecting any symlinked parent or leaf component. */
function verifyExactCanonicalDir(expected: string): string | null {
  try {
    const stat = fs.lstatSync(expected);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
    return fs.realpathSync(expected) === expected ? expected : null;
  } catch {
    return null;
  }
}

interface AgentMessageBatch {
  agentGroupId: string;
  channelType: string;
  messages: ThreadMessage[];
}

interface ArtifactSource {
  agentGroupId: string;
  channelType: string;
  messageId: string;
}

function rootsForAgent(
  agentFolder: string | undefined,
  workgroupId: string | null,
  preferWorkgroupArtifacts: boolean,
): string[] {
  let wgArtifacts: string | null = null;
  if (workgroupId && !workgroupId.startsWith('_agent-group:')) {
    try {
      const realDataDir = fs.realpathSync(DATA_DIR);
      const expectedWg = workgroupSharedDir(workgroupId, realDataDir);
      const expectedArtifacts = path.join(expectedWg, SHARED_WORK_DIR_NAME);
      if (verifyExactCanonicalDir(expectedWg)) {
        wgArtifacts = verifyExactCanonicalDir(expectedArtifacts);
      }
    } catch {
      wgArtifacts = null;
    }
  }
  let agentRoot: string | null = null;
  if (
    agentFolder &&
    agentFolder !== '.' &&
    agentFolder !== '..' &&
    !agentFolder.includes('/') &&
    !agentFolder.includes('\\')
  ) {
    try {
      const realGroupsDir = fs.realpathSync(GROUPS_DIR);
      agentRoot = verifyExactCanonicalDir(path.join(realGroupsDir, agentFolder));
    } catch {
      agentRoot = null;
    }
  }
  const ordered = preferWorkgroupArtifacts ? [wgArtifacts, agentRoot] : [agentRoot, wgArtifacts];
  return ordered.filter((r): r is string => Boolean(r));
}

function visitThreadArtifacts(
  batches: AgentMessageBatch[],
  folders: ReadonlyMap<string, string>,
  workgroupByAgent: ReadonlyMap<string, string | null>,
  onArtifact: (entry: {
    id: string;
    fd: number;
    stat: fs.Stats;
    realPath: string;
    spec: ExtensionSpec;
    workgroupId: string | null;
    source: ArtifactSource;
  }) => boolean,
): void {
  const seenIds = new Set<string>();
  const assistantEntries = batches
    .flatMap(({ agentGroupId, channelType, messages }) =>
      messages.filter((msg) => msg.role === 'assistant').map((msg) => ({ agentGroupId, channelType, msg })),
    )
    .sort((a, b) => b.msg.sentAt.localeCompare(a.msg.sentAt));

  for (const { agentGroupId, channelType, msg } of assistantEntries) {
    FILE_REF_RE.lastIndex = 0;
    for (const match of msg.text.matchAll(FILE_REF_RE)) {
      const candidate = safeRelativeCandidate(match[0]);
      if (!candidate) continue;
      const workgroupId = workgroupByAgent.get(agentGroupId) ?? null;
      const roots = rootsForAgent(folders.get(agentGroupId), workgroupId, candidate.preferWorkgroupArtifacts);
      if (roots.length === 0) continue;

      for (const realRoot of roots) {
        const targetPath = path.resolve(realRoot, candidate.relative);
        if (targetPath === realRoot || !targetPath.startsWith(realRoot + path.sep)) continue;
        const opened = openContainedFile(realRoot, targetPath, { requireFdPath: true });
        if ('refused' in opened) continue;
        let stop = false;
        let matched = false;
        try {
          if (isSafeResolvedTarget(realRoot, opened.realPath) && opened.stat.size <= MAX_ARTIFACT_BYTES) {
            const realExt = path.extname(opened.realPath).toLowerCase();
            const spec = ALLOWED_EXTENSIONS[realExt];
            if (spec) {
              matched = true;
              const id = createHash('sha256').update(opened.realPath).digest('base64url').slice(0, 16);
              if (!seenIds.has(id)) {
                seenIds.add(id);
                stop = onArtifact({
                  id,
                  fd: opened.fd,
                  stat: opened.stat,
                  realPath: opened.realPath,
                  spec,
                  workgroupId,
                  source: { agentGroupId, channelType, messageId: msg.id },
                });
              }
            }
          }
        } finally {
          fs.closeSync(opened.fd);
        }
        if (stop || seenIds.size >= MAX_ARTIFACTS_PER_THREAD) return;
        if (matched) break;
      }
    }
  }
}

function discoverThreadArtifacts(
  batches: AgentMessageBatch[],
  folders: ReadonlyMap<string, string>,
  workgroupByAgent: ReadonlyMap<string, string | null>,
): DeskArtifact[] {
  const found: DeskArtifact[] = [];
  visitThreadArtifacts(batches, folders, workgroupByAgent, ({ id, stat, realPath, spec }) => {
    found.push({
      id,
      name: path.basename(realPath),
      kind: spec.kind,
      contentType: spec.contentType,
      sizeBytes: stat.size,
      modifiedAt: stat.mtime.toISOString(),
    });
    return false;
  });
  return found;
}

async function agentGroupDirs(
  agentGroupIds: string[],
): Promise<{ folders: Map<string, string>; workgroups: Map<string, string | null> }> {
  if (agentGroupIds.length === 0) return { folders: new Map(), workgroups: new Map() };
  const rows = await getDb().all<{ id: string; folder: string; workgroup_id: string | null }>(
    `SELECT id, folder, workgroup_id FROM agent_groups WHERE id IN (${agentGroupIds.map(() => '?').join(', ')})`,
    ...agentGroupIds,
  );
  return {
    folders: new Map(rows.map((r) => [r.id, r.folder])),
    workgroups: new Map(rows.map((r) => [r.id, r.workgroup_id])),
  };
}

function collectAgentMessageBatches(
  agents: Array<{ agentGroupId: string; channelType: string }>,
  platformId: string,
  threadId: string | null,
): { batches: AgentMessageBatch[]; allMessages: ThreadMessage[] } {
  const batches: AgentMessageBatch[] = [];
  const allMessages: ThreadMessage[] = [];
  const seen = new Set<string>();
  for (const agent of agents) {
    let rows: ThreadMessage[];
    try {
      rows = recentThreadMessages({
        agentGroupId: agent.agentGroupId,
        channelType: agent.channelType,
        platformId,
        threadId,
        limit: ARCHIVE_SCAN_ROWS,
      });
      // eslint-disable-next-line no-catch-all/no-catch-all -- archive may be absent in minimal installs/tests
    } catch {
      rows = [];
    }
    batches.push({ agentGroupId: agent.agentGroupId, channelType: agent.channelType, messages: rows });
    for (const row of rows) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      allMessages.push(row);
    }
  }
  allMessages.sort((a, b) => a.sentAt.localeCompare(b.sentAt));
  return { batches, allMessages };
}

function replyTimestamps(
  messages: ThreadMessage[],
  agents: Array<{ lastOutboundAt: string | null }>,
): { lastHumanReplyAt: string | null; lastAgentReplyAt: string | null } {
  let humanMs: number | null = null;
  let humanIso: string | null = null;
  let agentMs: number | null = null;
  let agentIso: string | null = null;

  for (const msg of messages) {
    const ms = parseUtcTimestampMs(msg.sentAt);
    if (ms === null) continue;
    const isAgent =
      msg.role === 'assistant' || msg.senderIsBot || (msg.senderId !== null && isOwnBotSender(msg.senderId));
    if (isAgent) {
      if (agentMs === null || ms > agentMs) {
        agentMs = ms;
        agentIso = new Date(ms).toISOString();
      }
    } else if (humanMs === null || ms > humanMs) {
      humanMs = ms;
      humanIso = new Date(ms).toISOString();
    }
  }

  for (const agent of agents) {
    const ms = parseUtcTimestampMs(agent.lastOutboundAt);
    if (ms !== null && (agentMs === null || ms > agentMs)) {
      agentMs = ms;
      agentIso = new Date(ms).toISOString();
    }
  }

  return { lastHumanReplyAt: humanIso, lastAgentReplyAt: agentIso };
}

async function loadUserTriage(userId: string): Promise<Map<string, TriageRow>> {
  const ids = await identitiesOf(userId);
  if (ids.length === 0) return new Map();
  const rows = await getDb().all<TriageRow>(
    `SELECT thread_key, user_id, state, at_activity, until_at, updated_at
       FROM desk_triage
      WHERE user_id IN (${ids.map(() => '?').join(', ')})
      ORDER BY updated_at DESC`,
    ...ids,
  );
  const byKey = new Map<string, TriageRow>();
  for (const row of rows) {
    if (!byKey.has(row.thread_key)) byKey.set(row.thread_key, row);
  }
  return byKey;
}

function sortLane(threads: DeskThread[]): void {
  const laneRank: Record<DeskLane, number> = {
    waiting_on_you: 0,
    ready_to_review: 1,
    half_baked: 2,
    in_flight: 3,
  };
  threads.sort((a, b) => {
    const rank = laneRank[a.lane] - laneRank[b.lane];
    if (rank !== 0) return rank;
    let cmp: number;
    if (a.lane === 'waiting_on_you') {
      cmp =
        (parseUtcTimestampMs(a.waitingSince ?? a.lastActiveAt) ?? 0) -
        (parseUtcTimestampMs(b.waitingSince ?? b.lastActiveAt) ?? 0);
    } else if (a.lane === 'ready_to_review') {
      cmp =
        (parseUtcTimestampMs(a.lastAgentReplyAt ?? a.lastActiveAt) ?? 0) -
        (parseUtcTimestampMs(b.lastAgentReplyAt ?? b.lastActiveAt) ?? 0);
    } else if (a.lane === 'half_baked') {
      cmp = (parseUtcTimestampMs(a.lastActiveAt) ?? 0) - (parseUtcTimestampMs(b.lastActiveAt) ?? 0);
    } else {
      cmp = (parseUtcTimestampMs(b.lastActiveAt) ?? 0) - (parseUtcTimestampMs(a.lastActiveAt) ?? 0);
    }
    return cmp || (a.threadKey < b.threadKey ? -1 : a.threadKey > b.threadKey ? 1 : 0);
  });
}

export async function listDesk(
  userId: string,
  filters: DeskFilters,
  mayWalk: () => boolean,
  nowMs = Date.now(),
): Promise<DeskResponse> {
  const [pool, userIdentities, approvalsRows, rawAsks, triageMap, userNames] = await Promise.all([
    listDeskPool(userId, { workgroup: filters.workgroup, channel: filters.channel, q: filters.q }, mayWalk),
    allLinkedIdentitiesOf(userId),
    loadPendingApprovals(),
    listAsksWithRoutes({ nowMs }).catch(() => []),
    loadUserTriage(userId),
    getDb().all<{ display_name: string | null }>('SELECT display_name FROM users WHERE display_name IS NOT NULL'),
  ]);
  const userIdentitySet = new Set(userIdentities);
  const viewerRows =
    userIdentities.length > 0
      ? await getDb().all<{ display_name: string | null }>(
          `SELECT display_name FROM users WHERE id IN (${userIdentities.map(() => '?').join(', ')}) AND display_name IS NOT NULL`,
          ...userIdentities,
        )
      : [];
  const viewerFirstNames = new Set(
    viewerRows.map((r) => (r.display_name ?? '').trim().split(/\s+/)[0]?.toLowerCase() ?? '').filter(Boolean),
  );
  const knownPeople = new Set(
    userNames.map((r) => (r.display_name ?? '').trim().split(/\s+/)[0] ?? '').filter(Boolean),
  );
  const { workgroups, channels } = pool;
  const textCutShort = Boolean(pool.textCutShort);

  const askMarks = await getMarks(rawAsks.map((a) => a.id)).catch(() => new Map());
  const unresolvedAsks = rawAsks.filter((a) => {
    if (askMarks.get(a.id)?.resolved_at) return false;
    const text = a.text.trim();
    if (!text || NON_BLOCKING_ASK_RE.test(text)) return false;
    const named = leadingAddressees(text, knownPeople);
    if (named.length > 0 && !a.forOperator && !named.some((n) => viewerFirstNames.has(n.toLowerCase()))) return false;
    return true;
  });

  const agentSet = new Set<string>();
  const enriched: Array<{ thread: DeskThread; isTask: boolean }> = [];

  for (const row of pool.threads) {
    for (const agent of row.agents) agentSet.add(agent.name);
    if (filters.agent) {
      const wanted = filters.agent.toLowerCase();
      if (!row.agents.some((a) => a.name.toLowerCase() === wanted)) continue;
    }

    const sessionSet = new Set(row.agents.map((a) => a.rawSessionId));
    const agentGroupSet = new Set(row.agents.map((a) => a.agentGroupId));
    const threadMeta = {
      platformId: row.platformId,
      threadId: row.threadId,
      sessionIds: sessionSet,
      wirings: new Set(row.agents.map((a) => sourceWiringKey(a.agentGroupId, a.channelType))),
    };

    const approvals: DeskApproval[] = approvalsRows
      .filter((ap) => isApprovalVisibleOnThread(ap, threadMeta, userIdentitySet))
      .map((ap) => ({
        approvalId: ap.approval_id,
        title: scrubSecrets(ap.title || ap.action),
        action: ap.action,
        createdAt: ap.created_at,
      }));

    const { allMessages } = collectAgentMessageBatches(row.agents, row.platformId, row.threadId);
    const { lastHumanReplyAt, lastAgentReplyAt } = replyTimestamps(allMessages, row.agents);
    const lastHumanMs = parseUtcTimestampMs(lastHumanReplyAt);
    const prs = extractPrs(allMessages);

    const asks: DeskAsk[] = unresolvedAsks
      .filter((ask) => {
        if (!agentGroupSet.has(ask.agentGroupId)) return false;
        if (!ask.deliveryPlatformId || ask.deliveryPlatformId !== row.platformId) return false;
        const threadMatch =
          row.threadId !== null
            ? ask.deliveryThreadId === row.threadId
            : ask.deliveryThreadId === null && sessionSet.has(ask.sessionId);
        if (!threadMatch) return false;
        if (ask.cause === 'outcome' && lastHumanMs !== null) {
          const askedMs = parseUtcTimestampMs(ask.askedAt);
          if (askedMs !== null && lastHumanMs > askedMs) return false;
        }
        return true;
      })
      .map((ask) => ({ id: ask.id, text: scrubSecrets(ask.text), askedAt: ask.askedAt }))
      .sort((a, b) => a.askedAt.localeCompare(b.askedAt));

    const lists: TaskListSummary[] = [];
    const agentRunning = new Map<string, boolean>();
    for (const a of row.agents) {
      const snap = readCachedOutbound(a.agentGroupId, a.rawSessionId, a.lastActive, a.lastOutboundAt, nowMs);
      if (snap.taskList && checklistMatchesThread(snap.taskList, row.platformId, row.threadId)) {
        lists.push(snap.taskList);
      }
      agentRunning.set(a.rawSessionId, snap.executing ?? a.containerStatus === 'running');
    }
    const checklist = mergeChecklists(lists);

    const running = row.agents.some((a) => agentRunning.get(a.rawSessionId) === true);
    const activityWatermark = maxTimestamp(row.lastActiveAt, lastAgentReplyAt, lastHumanReplyAt) ?? row.lastActiveAt;

    const { lane, laneReason, waitingSince } = classifyDeskLane({
      running,
      approvals,
      asks,
      checklist,
      prs,
      artifacts: [],
      lastActiveAt: activityWatermark,
      lastHumanReplyAt,
      lastAgentReplyAt,
      nowMs,
    });

    const newestApprovalAt = approvals.length > 0 ? approvals[approvals.length - 1].createdAt : null;
    const triageRow = triageMap.get(row.threadKey);
    const triage: DeskTriage =
      triageRow && isTriageActive(triageRow, activityWatermark, newestApprovalAt, nowMs)
        ? {
            state: triageRow.state,
            untilAt: triageRow.until_at,
            atActivity: triageRow.at_activity,
            updatedAt: triageRow.updated_at,
          }
        : { state: 'active', untilAt: null, atActivity: null, updatedAt: null };

    const permalink = await threadPermalink(row.threadId ?? row.platformId);

    enriched.push({
      isTask: row.isTask,
      thread: {
        threadKey: row.threadKey,
        workgroupId: row.workgroupId,
        workgroupName: row.workgroupName,
        platform: row.platform,
        channelKey: row.channelKey,
        channelName: row.channelName,
        title: row.title,
        dmWith: row.dmWith,
        ownAccount: row.ownAccount,
        lane,
        laneReason,
        waitingSince,
        lastActiveAt: activityWatermark,
        lastHumanReplyAt,
        lastAgentReplyAt,
        permalink,
        agents: row.agents.map((a) => ({
          sessionId: a.sessionId,
          agentGroupId: a.agentGroupId,
          name: a.name,
          avatarUrl: a.avatarUrl,
          running: agentRunning.get(a.rawSessionId) === true,
        })),
        checklist,
        approvals,
        asks,
        prs,
        triage,
      },
    });
  }

  let hiddenCronCount = 0;
  const counts = {
    waiting_on_you: 0,
    ready_to_review: 0,
    half_baked: 0,
    in_flight: 0,
    snoozed: 0,
    done: 0,
  };

  const visible: DeskThread[] = [];
  for (const { thread, isTask } of enriched) {
    if (isTask && thread.lane !== 'waiting_on_you') {
      hiddenCronCount += 1;
      if (filters.hideCron) continue;
    }
    if (thread.triage.state === 'snoozed') {
      counts.snoozed += 1;
      if (filters.include === 'snoozed') visible.push(thread);
      continue;
    }
    if (thread.triage.state === 'done') {
      counts.done += 1;
      if (filters.include === 'done') visible.push(thread);
      continue;
    }
    counts[thread.lane] += 1;
    if (filters.include === 'active') visible.push(thread);
  }

  sortLane(visible);

  return {
    threads: visible,
    workgroups,
    channels,
    agents: [...agentSet].sort((a, b) => a.localeCompare(b)),
    counts,
    hiddenCronCount,
    ...(textCutShort ? { textCutShort: true } : {}),
  };
}

async function latestActivityOf(thread: ThreadToRead): Promise<string | null> {
  const sessionIds = thread.agents.map((a) => a.sessionId);
  if (sessionIds.length === 0) return null;
  const row = await getDb().get<{ last_active: string | null; last_outbound_at: string | null }>(
    `SELECT MAX(last_active) AS last_active, MAX(last_outbound_at) AS last_outbound_at
       FROM sessions
      WHERE id IN (${sessionIds.map(() => '?').join(', ')})`,
    ...sessionIds,
  );
  const { allMessages } = collectAgentMessageBatches(thread.agents, thread.platformId, thread.threadId);
  const latestMsg = allMessages.length > 0 ? allMessages[allMessages.length - 1].sentAt : null;
  return maxTimestamp(row?.last_active, row?.last_outbound_at, latestMsg);
}

const MAX_SNOOZE_HOURS = 24 * 365;

export async function setDeskTriage(
  threadKey: string,
  userId: string,
  input: { state: DeskTriageState; untilAt?: string | null; hours?: number | null },
  nowMs = Date.now(),
): Promise<{ triage: DeskTriage } | 'not-found' | 'invalid'> {
  if (input.state !== 'active' && input.state !== 'snoozed' && input.state !== 'done') return 'invalid';
  let untilAt: string | null = null;
  if (input.state === 'snoozed') {
    const hasUntil = input.untilAt !== undefined && input.untilAt !== null;
    const hasHours = input.hours !== undefined && input.hours !== null;
    if (hasUntil === hasHours) return 'invalid';
    if (hasHours) {
      if (
        typeof input.hours !== 'number' ||
        !Number.isFinite(input.hours) ||
        input.hours <= 0 ||
        input.hours > MAX_SNOOZE_HOURS
      ) {
        return 'invalid';
      }
      untilAt = new Date(nowMs + input.hours * 3_600_000).toISOString();
    } else {
      const parsed = parseUtcTimestampMs(input.untilAt ?? null);
      if (parsed === null || parsed <= nowMs) return 'invalid';
      untilAt = new Date(parsed).toISOString();
    }
  }
  const thread = await threadToRead(threadKey, userId, new Map(), { includeNonVoice: true, freshVisibility: true });
  if (!thread) return 'not-found';

  const ids = await identitiesOf(userId);
  if (input.state === 'active') {
    await getDb().run(
      `DELETE FROM desk_triage WHERE thread_key = ? AND user_id IN (${ids.map(() => '?').join(', ')})`,
      threadKey,
      ...ids,
    );
    return { triage: { state: 'active', untilAt: null, atActivity: null, updatedAt: null } };
  }

  const atActivity = await latestActivityOf(thread);
  const updatedAt = new Date(nowMs).toISOString();
  await getDb().run(
    `INSERT INTO desk_triage (thread_key, user_id, state, at_activity, until_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(thread_key, user_id) DO UPDATE SET
       state = excluded.state,
       at_activity = excluded.at_activity,
       until_at = excluded.until_at,
       updated_at = excluded.updated_at`,
    threadKey,
    userId,
    input.state,
    atActivity,
    untilAt,
    updatedAt,
  );
  return {
    triage: {
      state: input.state,
      untilAt,
      atActivity,
      updatedAt,
    },
  };
}

/** Lists artifacts for a thread already authorized via a fresh per-agent `threadToRead`. */
export async function listDeskThreadArtifacts(thread: ThreadToRead): Promise<DeskArtifact[]> {
  const groupDirs = await agentGroupDirs(thread.agents.map((a) => a.agentGroupId));
  const { batches } = collectAgentMessageBatches(thread.agents, thread.platformId, thread.threadId);
  return discoverThreadArtifacts(batches, groupDirs.folders, groupDirs.workgroups);
}

export async function readDeskArtifact(
  threadKey: string,
  artifactId: string,
  userId: string,
): Promise<{ body: Buffer; contentType: string; name: string } | { refused: string } | null> {
  if (!/^[A-Za-z0-9_-]{8,32}$/.test(artifactId)) return null;
  const thread = await threadToRead(threadKey, userId, new Map(), { includeNonVoice: true, freshVisibility: true });
  if (!thread) return null;

  const groupDirs = await agentGroupDirs(thread.agents.map((a) => a.agentGroupId));
  const { batches } = collectAgentMessageBatches(thread.agents, thread.platformId, thread.threadId);
  const result: {
    artifact?: {
      file: { body: Buffer; contentType: string; name: string };
      workgroupId: string | null;
      source: ArtifactSource;
    };
  } = {};
  visitThreadArtifacts(
    batches,
    groupDirs.folders,
    groupDirs.workgroups,
    ({ id, fd, stat, realPath, spec, workgroupId, source }) => {
      if (id !== artifactId) return false;
      const raw = stat.size > 0 ? readOpenFile(fd, stat.size) : Buffer.alloc(0);
      const body = spec.text ? Buffer.from(scrubArtifactText(raw.toString('utf8')), 'utf8') : raw;
      result.artifact = {
        file: { body, contentType: spec.contentType, name: path.basename(realPath) },
        workgroupId,
        source,
      };
      return true;
    },
  );
  if (!result.artifact) return null;
  const { file, workgroupId, source } = result.artifact;
  const issue = await htmlAttachmentRefusal([{ filename: file.name, data: file.body }], workgroupId);
  if (!issue) return file;

  const refused = scrubSecrets(issue);
  const author = thread.agents.find(
    (agent) => agent.agentGroupId === source.agentGroupId && agent.channelType === source.channelType,
  );
  if (author) {
    await getSession(author.sessionId)
      .then((session) =>
        session
          ? recordHtmlArtifactRefusal(session, `desk-artifact-${artifactId}-${source.messageId}`, refused)
          : undefined,
      )
      .catch((err: unknown) =>
        log.error('Desk artifact refusal could not be recorded', { sessionId: author.sessionId, err }),
      );
  }
  return { refused };
}
