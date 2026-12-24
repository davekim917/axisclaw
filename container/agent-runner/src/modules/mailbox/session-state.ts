/** Fork-only session_state ops over upstream's state ops. Multi-key read-modify-write takes the outbound handle for a transaction (MailboxOperations has no transaction seam). */
import { randomUUID } from 'node:crypto';

import { isTaskSession } from '../../db/session-routing.js';
import { getAgentMailbox } from '../../mailbox/index.js';
import {
  continuationAuthorization,
  isAwaitingContinuationClaim,
  taskContinuationEndReason,
} from './continuation-expiry.js';
import { getOutboundDb } from '../../mailbox/sqlite/connection.js';
import { sqliteDeleteState, sqliteGetState, sqliteSetState } from '../../mailbox/sqlite/operations.js';
import { isAdmissibleOutcomeRequestSource } from '../../outcome-reporting-schema.js';
import type { CodexSpeedTier } from '../../providers/types.js';
import type { ToldInstructions, ToldInstructionsStore } from '../../runtime-context.js';

const STICKY_MODEL_KEY = 'sticky_model';
const STICKY_EFFORT_KEY = 'sticky_effort';
const STICKY_ULTRACODE_KEY = 'sticky_ultracode';
const STICKY_SPEED_TIER_KEY = 'sticky_fast';
const REPOSITORY_MOUNT_BARRIER_ACK_KEY = 'repository_mount_barrier_ack';

function memoryContextEpochKey(providerName: string): string {
  return `memory_context_epoch:${providerName.toLowerCase()}`;
}

// `:numbered` retires every slot an earlier usage-based pick persisted under
// the bare key, so each session restarts at slot 1 once instead of resuming a
// usage-chosen slot. Orphaned rows are never read.
function credentialSlotKey(providerName: string): string {
  return `credential_slot:${providerName.toLowerCase()}:numbered`;
}

/**
 * Keyed by the token's sha256, the fingerprint the host's spent marks use, never the credential itself. Only Claude's OAuth accounts are kept (providers/claude-accounts.ts):
 * the forward-only API-key pool relies on a respawn as its reset, and Codex keeps its slot in CODEX_HOME.
 */
export function getCredentialRefusals(providerName: string): Record<string, string> {
  const raw = getValue(credentialSlotKey(providerName));
  if (raw === undefined) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
  return Object.fromEntries(
    Object.entries(parsed).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string' && Number.isFinite(Date.parse(entry[1])),
    ),
  );
}

export function setCredentialRefusals(providerName: string, refusals: Record<string, string>): void {
  if (Object.keys(refusals).length === 0) deleteValue(credentialSlotKey(providerName));
  else setValue(credentialSlotKey(providerName), JSON.stringify(refusals));
}

function toldInstructionsKey(providerName: string): string {
  return `told_instructions:${providerName.toLowerCase()}`;
}

/** Outlives the container, and holds the latest session only: one it has no record of is told again. */
export function toldInstructionsStore(providerName: string): ToldInstructionsStore {
  const key = toldInstructionsKey(providerName);
  return {
    get(session) {
      const { session: recorded, ...told } = JSON.parse(getValue(key) ?? '{}') as Partial<ToldInstructions> & {
        session?: string;
      };
      return recorded === session ? (told as ToldInstructions) : undefined;
    },
    set(session, told) {
      setValue(key, JSON.stringify({ session, ...told }));
    },
  };
}

function getValue(key: string): string | undefined {
  return sqliteGetState(key)?.value;
}

function setValue(key: string, value: string): void {
  sqliteSetState(key, value);
}

function deleteValue(key: string): void {
  sqliteDeleteState(key);
}

/** The host waits for this exact epoch, so a stale ack from an earlier publication never authorizes a later mount transition. */
export function acknowledgeRepositoryMountBarrier(epoch: string): void {
  if (!epoch) throw new Error('repository mount barrier epoch must not be empty');
  setValue(REPOSITORY_MOUNT_BARRIER_ACK_KEY, epoch);
}

/** The token this session last acknowledged — lets the gate skip a duplicate write. */
export function getRepositoryMountBarrierAck(): string | null {
  return getValue(REPOSITORY_MOUNT_BARRIER_ACK_KEY) ?? null;
}

/**
 * Monotonic provider-context identity used by host-side recall deduplication.
 * This reuses session_state rather than introducing a second lifecycle store.
 */
export function getMemoryContextEpoch(providerName: string): number {
  const parsed = Number.parseInt(getValue(memoryContextEpochKey(providerName)) ?? '0', 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

export function advanceMemoryContextEpoch(providerName: string): number {
  // Transaction: read-then-write of the same key must not interleave with a
  // sibling MCP subprocess doing the same.
  return getOutboundDb().transaction(() => {
    const current = getMemoryContextEpoch(providerName);
    const next = current >= Number.MAX_SAFE_INTEGER ? 0 : current + 1;
    setValue(memoryContextEpochKey(providerName), String(next));
    return next;
  })();
}

/** Session-sticky `-m`/`-e` overrides (cleared by `-m ''`/`-e ''`); survive `/clear` and container restart. */
export function getStickyModel(): string | undefined {
  return getValue(STICKY_MODEL_KEY);
}

export function setStickyModel(model: string): void {
  setValue(STICKY_MODEL_KEY, model);
}

function clearStickyModel(): void {
  deleteValue(STICKY_MODEL_KEY);
}

/**
 * Sets the sticky model, or clears it with `undefined`, together with the action's effort: an effort the action
 * carries is set, and an action without one clears the sticky effort, which was chosen for the model before. One
 * transaction, and decided by the action alone, so applying the same action again lands in the same state.
 */
export function switchStickyModel(model: string | undefined, effort: string | undefined): void {
  getOutboundDb().transaction(() => {
    if (model === undefined) clearStickyModel();
    else setStickyModel(model);
    if (effort === undefined) clearStickyEffort();
    else setStickyEffort(effort);
  })();
}

export function getStickyEffort(): string | undefined {
  return getValue(STICKY_EFFORT_KEY);
}

export function setStickyEffort(effort: string): void {
  setValue(STICKY_EFFORT_KEY, effort);
}

export function clearStickyEffort(): void {
  deleteValue(STICKY_EFFORT_KEY);
}

/** Stored '1'/'0' so an explicit normal `-e` persists the off-state; undefined when never set. Claude-only. */
export function getStickyUltracode(): boolean | undefined {
  const v = getValue(STICKY_ULTRACODE_KEY);
  if (v === undefined) return undefined;
  return v === '1';
}

export function setStickyUltracode(on: boolean): void {
  setValue(STICKY_ULTRACODE_KEY, on ? '1' : '0');
}

export function clearStickyUltracode(): void {
  deleteValue(STICKY_ULTRACODE_KEY);
}

export function getStickySpeedTier(): CodexSpeedTier | undefined {
  const stored = getValue(STICKY_SPEED_TIER_KEY);
  if (stored === 'ultrafast') return stored;
  if (stored === undefined) return undefined;
  return stored === '1' ? 'fast' : 'standard';
}

export function setStickySpeedTier(tier: CodexSpeedTier): void {
  setValue(STICKY_SPEED_TIER_KEY, tier === 'ultrafast' ? tier : tier === 'fast' ? '1' : '0');
}

const WORK_CONTINUATION_KEY = 'work_continuation';
const LEGACY_PENDING_NEXT_KEY = 'pending_next';

export const WORK_CONTINUATION_CHAIN_MAX = 50;
export const WORK_CONTINUATION_TASK_MAX_CHARS = 500;
export { WORK_CONTINUATION_RESUME_MAX_ATTEMPTS } from './continuation-expiry.js';

export interface WorkContinuation {
  id: string;
  task: string;
  /** Inbound row that supplied the exact reply route for restart recovery. */
  source_message_id?: string;
  phase: 'queued' | 'running';
  chain: number;
  runner_id?: string;
  resume_attempts: number;
  recovery_episode: number;
}

export type QueueWorkContinuationResult =
  | { accepted: true; continuation: WorkContinuation }
  | { accepted: false; reason: 'chain-cap'; chain: number };

function parseWorkContinuation(raw: string): WorkContinuation | undefined {
  try {
    const parsed = JSON.parse(raw) as Partial<WorkContinuation>;
    if (typeof parsed.id !== 'string' || parsed.id.trim() === '') return undefined;
    if (
      typeof parsed.task !== 'string' ||
      parsed.task.trim() === '' ||
      parsed.task.length > WORK_CONTINUATION_TASK_MAX_CHARS
    ) {
      return undefined;
    }
    if (parsed.phase !== 'queued' && parsed.phase !== 'running') return undefined;
    if (!Number.isSafeInteger(parsed.chain) || (parsed.chain ?? -1) < 0) return undefined;
    if (!Number.isSafeInteger(parsed.resume_attempts) || (parsed.resume_attempts ?? -1) < 0) return undefined;
    if (
      parsed.recovery_episode !== undefined &&
      (!Number.isSafeInteger(parsed.recovery_episode) || parsed.recovery_episode < 0)
    ) {
      return undefined;
    }
    if (parsed.runner_id !== undefined && (typeof parsed.runner_id !== 'string' || parsed.runner_id === '')) {
      return undefined;
    }
    const sourceMessageId =
      typeof parsed.source_message_id === 'string' &&
      parsed.source_message_id.length > 0 &&
      parsed.source_message_id.length <= 1024
        ? parsed.source_message_id
        : undefined;
    return {
      id: parsed.id,
      task: parsed.task.trim(),
      ...(sourceMessageId ? { source_message_id: sourceMessageId } : {}),
      phase: parsed.phase,
      chain: parsed.chain as number,
      ...(parsed.runner_id ? { runner_id: parsed.runner_id } : {}),
      resume_attempts: parsed.resume_attempts as number,
      recovery_episode: parsed.recovery_episode ?? 0,
    };
  } catch {
    return undefined;
  }
}

function migrateLegacyPendingNext(): WorkContinuation | undefined {
  const raw = getValue(LEGACY_PENDING_NEXT_KEY);
  if (raw === undefined) return undefined;
  deleteValue(LEGACY_PENDING_NEXT_KEY);
  try {
    const parsed = JSON.parse(raw) as { task?: unknown; chain?: unknown };
    const task = typeof parsed.task === 'string' ? parsed.task.trim() : '';
    if (!task || task.length > WORK_CONTINUATION_TASK_MAX_CHARS) return undefined;
    const chain = Number.isSafeInteger(parsed.chain) && (parsed.chain as number) >= 0 ? (parsed.chain as number) : 0;
    const migrated: WorkContinuation = {
      id: `legacy-${randomUUID()}`,
      task,
      phase: 'queued',
      chain,
      resume_attempts: 0,
      recovery_episode: 0,
    };
    setValue(WORK_CONTINUATION_KEY, JSON.stringify(migrated));
    return migrated;
  } catch {
    return undefined;
  }
}

export function getWorkContinuation(): WorkContinuation | undefined {
  const raw = getValue(WORK_CONTINUATION_KEY);
  if (raw !== undefined) {
    const parsed = parseWorkContinuation(raw);
    if (parsed) return parsed;
    deleteValue(WORK_CONTINUATION_KEY);
  }
  return migrateLegacyPendingNext();
}

function launchExhausted(work: WorkContinuation): boolean {
  return process.env.NANOCLAW_EXHAUSTED_CONTINUATION === continuationAuthorization(work);
}

/** Only boot can prove a running claim belongs to a dead predecessor. */
export function getLiveWorkContinuation(stage: 'boot' | 'poll'): WorkContinuation | undefined {
  const work = getWorkContinuation();
  if (work && launchExhausted(work)) return undefined;
  if (!work || (work.phase === 'running' && stage === 'poll') || !isTaskSession()) return work;
  const reason = taskContinuationEndReason(work, (id) => getAgentMailbox().operations.getMessageIn(id) != null);
  if (!reason) return work;
  if (!clearWorkContinuationIfMatches(work.id)) return getWorkContinuation();
  console.error(
    `[agent-runner] Ended durable continuation ${work.id} reason=${reason} phase=${work.phase} attempts=${work.resume_attempts}`,
  );
  return undefined;
}

export function queueWorkContinuation(task: string, sourceMessageId?: string | null): QueueWorkContinuationResult {
  const normalized = task.trim();
  const normalizedSourceMessageId =
    typeof sourceMessageId === 'string' && sourceMessageId.length > 0 && sourceMessageId.length <= 1024
      ? sourceMessageId
      : undefined;
  const current = getWorkContinuation();
  const chain = (current?.chain ?? 0) + 1;
  if (chain > WORK_CONTINUATION_CHAIN_MAX) return { accepted: false, reason: 'chain-cap', chain };
  const continuation: WorkContinuation = {
    id: randomUUID(),
    task: normalized,
    ...(normalizedSourceMessageId ? { source_message_id: normalizedSourceMessageId } : {}),
    phase: 'queued',
    chain,
    resume_attempts: 0,
    recovery_episode: 0,
  };
  setValue(WORK_CONTINUATION_KEY, JSON.stringify(continuation));
  return { accepted: true, continuation };
}

export function isWorkContinuationRunnable(continuation: WorkContinuation, _runnerId: string): boolean {
  // A runner's claim persists across pauses/crashes; a fresh runner may proceed only after the host counts a
  // recovery attempt (or real inbound re-arms the work), so scheduled wakes can't bypass the recovery cap.
  return isAwaitingContinuationClaim(continuation) && !launchExhausted(continuation);
}

export function markWorkContinuationRunning(id: string, runnerId: string): WorkContinuation | undefined {
  return getOutboundDb().transaction(() => {
    const current = getLiveWorkContinuation('poll');
    if (!current || current.id !== id || !isWorkContinuationRunnable(current, runnerId)) return undefined;
    const running: WorkContinuation = { ...current, phase: 'running', runner_id: runnerId };
    setValue(WORK_CONTINUATION_KEY, JSON.stringify(running));
    return running;
  })();
}

export function requeueWorkContinuationIfMatches(
  id: string,
  runnerId: string,
  attempt: 'started' | 'unstarted' = 'started',
): boolean {
  return getOutboundDb().transaction(() => {
    const current = getWorkContinuation();
    if (!current || current.id !== id || current.phase !== 'running' || current.runner_id !== runnerId) return false;
    const queued: WorkContinuation = { ...current, phase: 'queued' };
    // A fence between claiming and submitting the prompt must not spend the authorized attempt.
    if (attempt === 'unstarted') delete queued.runner_id;
    setValue(WORK_CONTINUATION_KEY, JSON.stringify(queued));
    return true;
  })();
}

/** The runner holding a requeued claim takes it straight back for an in-place retry; no new attempt has begun. */
export function reclaimWorkContinuation(id: string, runnerId: string): boolean {
  return getOutboundDb().transaction(() => {
    const current = getWorkContinuation();
    if (!current || current.id !== id || current.phase !== 'queued' || current.runner_id !== runnerId) return false;
    setValue(WORK_CONTINUATION_KEY, JSON.stringify({ ...current, phase: 'running' }));
    return true;
  })();
}

export function clearWorkContinuationIfMatches(id: string): boolean {
  return getOutboundDb().transaction(() => {
    const current = getWorkContinuation();
    if (!current || current.id !== id) return false;
    deleteValue(WORK_CONTINUATION_KEY);
    return true;
  })();
}

export function cancelWorkContinuation(): boolean {
  const existed = getValue(WORK_CONTINUATION_KEY) !== undefined || getValue(LEGACY_PENDING_NEXT_KEY) !== undefined;
  deleteValue(WORK_CONTINUATION_KEY);
  deleteValue(LEGACY_PENDING_NEXT_KEY);
  return existed;
}

const CHAT_BUDGET_KEY = 'chat_budget';

/**
 * How many more posts the running task may make this turn, stored as "left/limit". The poll loop sets it and the MCP
 * server spends it from a process of its own. No row is no limit; a row that cannot be read allows nothing.
 */
function chatBudget(): { left: number; limit: number } | null {
  const raw = getValue(CHAT_BUDGET_KEY);
  if (raw === undefined) return null;
  const [, left, limit] = /^(\d+)\/(\d+)$/.exec(raw) ?? [];
  return { left: Number(left ?? 0), limit: Number(limit ?? 0) };
}

/** Null lifts the limit, 0 mutes, N allows N new posts. */
export function setChatLimit(limit: number | null): void {
  if (limit !== null) setValue(CHAT_BUDGET_KEY, `${Math.floor(limit)}/${Math.floor(limit)}`);
  else if (getValue(CHAT_BUDGET_KEY) !== undefined) deleteValue(CHAT_BUDGET_KEY);
}

/** For a run that joins a turn under way: its posts come on top of what that turn has left. */
export function addChatLimit(limit: number | null): void {
  if (!limit) return setChatLimit(limit);
  getOutboundDb()
    .transaction(() => {
      const left = chatBudget()?.left ?? 0;
      setValue(CHAT_BUDGET_KEY, `${left + Math.floor(limit)}/${Math.floor(limit)}`);
    })
    .immediate();
}

export function renewChatBudget(): void {
  const budget = chatBudget();
  if (budget) setChatLimit(budget.limit);
}

export function isChatMuted(): boolean {
  return chatBudget()?.limit === 0;
}

export function chatBudgetExhausted(): boolean {
  return chatBudget()?.left === 0;
}

function moveChatBudget(by: 1 | -1): boolean {
  if (!chatBudget()) return true;
  return getOutboundDb()
    .transaction(() => {
      const budget = chatBudget();
      if (!budget) return true;
      const left = budget.left + by;
      if (left < 0) return false;
      setValue(CHAT_BUDGET_KEY, `${left}/${budget.limit}`);
      return true;
    })
    .immediate();
}

export const spendChatPost = (): boolean => moveChatBudget(-1);

export const refundChatPost = (): boolean => moveChatBudget(1);

const INFRA_WARNING_KEY = 'last_infra_warning';

export const INFRA_WARNING_COOLDOWN_MS = 6 * 60 * 60 * 1000; // 6h

/** Dedupe identical infra warning text within the cooldown; tracks only the last posted text. Callers must still log unconditionally. */
export function shouldPostInfraWarning(text: string): boolean {
  const row = sqliteGetState(INFRA_WARNING_KEY);
  if (row && row.value === text) {
    const age = Date.now() - new Date(row.updatedAt).getTime();
    if (Number.isFinite(age) && age < INFRA_WARNING_COOLDOWN_MS) return false;
  }
  setValue(INFRA_WARNING_KEY, text);
  return true;
}

const PRIMARY_RETRY_REQUEST_KEY = 'primary_retry_requested_at';

/**
 * A LOOP BRAKE: each request respawns the session; if the primary is still spent it lands back on the fallback
 * with the same pending message, which asks again, and the request resets the backoff streak. 30 min is sized
 * against that ~1-2 min cycle.
 */
const PRIMARY_RETRY_REQUEST_COOLDOWN_MS = 30 * 60 * 1000;

/** At most once per cooldown. Stored in session_state because the respawn the request causes would reset an in-memory guard. */
export function claimPrimaryRetryRequest(nowMs = Date.now()): boolean {
  const previous = sqliteGetState(PRIMARY_RETRY_REQUEST_KEY);
  if (previous) {
    const age = nowMs - Date.parse(previous.value);
    // An unparseable stamp is treated as expired, not as a live claim: failing
    // toward one extra request is safer than a session that can never ask.
    if (Number.isFinite(age) && age >= 0 && age < PRIMARY_RETRY_REQUEST_COOLDOWN_MS) return false;
  }
  setValue(PRIMARY_RETRY_REQUEST_KEY, new Date(nowMs).toISOString());
  return true;
}

/** Called when a turn completes on the primary, so a later park can ask again. */
export function clearPrimaryRetryRequest(): void {
  // Read first: this runs every turn, and a session that never asked must not DELETE per turn.
  if (sqliteGetState(PRIMARY_RETRY_REQUEST_KEY) === undefined) return;
  deleteValue(PRIMARY_RETRY_REQUEST_KEY);
}

export function resetWorkContinuationForRealInbound(): WorkContinuation | undefined {
  return getOutboundDb().transaction(() => {
    const current = getWorkContinuation();
    if (!current) return undefined;
    const reset: WorkContinuation = {
      ...current,
      phase: 'queued',
      chain: 0,
      resume_attempts: 0,
      recovery_episode: current.recovery_episode === Number.MAX_SAFE_INTEGER ? 0 : current.recovery_episode + 1,
    };
    delete reset.runner_id;
    setValue(WORK_CONTINUATION_KEY, JSON.stringify(reset));
    return reset;
  })();
}

export interface RequestCandidate {
  sequence: number;
  messageId: string;
}

const REQUEST_CANDIDATES_KEY = 'request_candidates';
const MAX_REQUEST_CANDIDATES = 32;

/** Retain trusted original inbound identities across retries and clarification turns. */
export function rememberRequestCandidates(
  messages: Array<{
    id: string;
    seq: number | null;
    kind: string;
    trigger: number;
    channel_type: string | null;
    content: string;
  }>,
): void {
  const previous = getRequestCandidates();
  const bySequence = new Map(previous.map((candidate) => [candidate.sequence, candidate]));
  for (const message of messages) {
    let eligible = message.kind === 'task';
    if ((message.kind === 'chat' || message.kind === 'chat-sdk') && message.channel_type !== 'agent') {
      try {
        eligible = isAdmissibleOutcomeRequestSource(message.kind, JSON.parse(message.content));
      } catch {
        eligible = false;
      }
    }
    if (message.trigger === 1 && Number.isSafeInteger(message.seq) && (message.seq as number) > 0 && eligible) {
      bySequence.set(message.seq as number, { sequence: message.seq as number, messageId: message.id });
    }
  }
  const candidates = [...bySequence.values()].sort((a, b) => a.sequence - b.sequence).slice(-MAX_REQUEST_CANDIDATES);
  if (candidates.length > 0) setValue(REQUEST_CANDIDATES_KEY, JSON.stringify(candidates));
}

export function getRequestCandidates(): RequestCandidate[] {
  const raw = getValue(REQUEST_CANDIDATES_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (value): value is RequestCandidate =>
        !!value &&
        typeof value === 'object' &&
        Number.isSafeInteger((value as RequestCandidate).sequence) &&
        (value as RequestCandidate).sequence > 0 &&
        typeof (value as RequestCandidate).messageId === 'string' &&
        (value as RequestCandidate).messageId.length > 0,
    );
  } catch {
    return [];
  }
}

export function resolveRequestCandidate(sequence: unknown): RequestCandidate {
  const candidates = getRequestCandidates();
  if (sequence === undefined && candidates.length === 1) return candidates[0];
  if (!Number.isSafeInteger(sequence) || (sequence as number) < 1)
    throw new Error(
      candidates.length > 1
        ? 'requestId is required when several original requests are available'
        : 'No admissible original request is available',
    );
  const candidate = candidates.find((value) => value.sequence === sequence);
  if (!candidate) throw new Error('requestId is not an admissible original request for this session');
  return candidate;
}

const LIFECYCLE_STATUS_KEY = 'current_lifecycle_status';

export function setCurrentLifecycleStatus(id: string): void {
  setValue(LIFECYCLE_STATUS_KEY, id);
}

export function getCurrentLifecycleStatus(): string | null {
  return getValue(LIFECYCLE_STATUS_KEY) ?? null;
}

export function clearCurrentLifecycleStatus(): void {
  deleteValue(LIFECYCLE_STATUS_KEY);
}

/** Read by the host's chat idle reap: work this container left in its topic checkouts at its last turn end. */
const WORKTREE_IN_FLIGHT_KEY = 'worktree_in_flight';

export interface WorktreeInFlightCheckout {
  name: string;
  branch: string | null;
  upstream: string | null;
  upstream_head: string | null;
  files: string[];
  file_count: number;
  unpushed: number;
}

export interface WorktreeInFlight {
  at: string;
  checkouts: WorktreeInFlightCheckout[];
}

export function setWorktreeInFlight(record: WorktreeInFlight): void {
  setValue(WORKTREE_IN_FLIGHT_KEY, JSON.stringify(record));
}

export function getWorktreeInFlight(): WorktreeInFlight | undefined {
  const raw = getValue(WORKTREE_IN_FLIGHT_KEY);
  return raw === undefined ? undefined : (JSON.parse(raw) as WorktreeInFlight);
}

export function clearWorktreeInFlight(): void {
  deleteValue(WORKTREE_IN_FLIGHT_KEY);
}

/** The host drops a `wait` request whose outbound row is at or below this: the work that made it was stopped. */
export function setStoppedThroughSeq(seq: number): void {
  setValue(STOPPED_THROUGH_SEQ_KEY, String(seq));
}

export function getStoppedThroughSeq(): number | null {
  const raw = getValue(STOPPED_THROUGH_SEQ_KEY);
  const seq = raw === undefined ? NaN : Number(raw);
  return Number.isSafeInteger(seq) ? seq : null;
}

const STOPPED_THROUGH_SEQ_KEY = 'stopped_through_seq';

/**
 * Output of pre-task scripts that woke before the agent booted, keyed by occurrence id. Durable because the boot can
 * still die after the script ran, and a stateful script (one that advances a cursor) would answer `false` the
 * second time, dropping the wake.
 */
const CARRIED_SCRIPT_WAKES_KEY = 'carried_script_wakes';
const CARRIED_SCRIPT_WAKE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

type CarriedScriptWakeEntry = {
  output: unknown;
  at: string;
  gatePending?: true;
  hasObservation?: true;
  observation?: unknown;
};
type CarriedScriptWakes = Record<string, CarriedScriptWakeEntry>;

function readCarriedScriptWakes(): CarriedScriptWakes {
  const raw = getValue(CARRIED_SCRIPT_WAKES_KEY);
  if (raw === undefined) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as CarriedScriptWakes) : {};
  } catch {
    return {};
  }
}

function writeCarriedScriptWakes(wakes: CarriedScriptWakes): void {
  if (Object.keys(wakes).length === 0) deleteValue(CARRIED_SCRIPT_WAKES_KEY);
  else setValue(CARRIED_SCRIPT_WAKES_KEY, JSON.stringify(wakes));
}

export function carryScriptWake(
  occurrenceId: string,
  output: unknown,
  nowOrOptions:
    | number
    | { nowMs?: number; gatePending?: boolean; hasObservation?: boolean; observation?: unknown } = Date.now(),
): void {
  const opts = typeof nowOrOptions === 'number' ? { nowMs: nowOrOptions } : nowOrOptions;
  const nowMs = opts.nowMs ?? Date.now();
  const wakes = readCarriedScriptWakes();
  for (const [id, wake] of Object.entries(wakes)) {
    if (!(nowMs - Date.parse(wake.at) < CARRIED_SCRIPT_WAKE_MAX_AGE_MS)) delete wakes[id];
  }
  wakes[occurrenceId] = {
    output: output ?? null,
    at: new Date(nowMs).toISOString(),
    ...(opts.gatePending ? { gatePending: true } : {}),
    ...(opts.gatePending && opts.hasObservation ? { hasObservation: true, observation: opts.observation } : {}),
  };
  writeCarriedScriptWakes(wakes);
}

/** Kept across reads: a batch can still be dropped unclaimed (a fence landing at admission) and polled again. */
export function getCarriedScriptWake(
  occurrenceId: string,
): { output: unknown; gatePending?: true; hasObservation?: true; observation?: unknown } | undefined {
  const wake = readCarriedScriptWakes()[occurrenceId];
  if (wake === undefined) return undefined;
  return {
    output: wake.output,
    ...(wake.gatePending ? { gatePending: true } : {}),
    ...(wake.hasObservation ? { hasObservation: true, observation: wake.observation } : {}),
  };
}

/** A claimed occurrence's carry ends, so a retry after a failed turn runs its script again as before. */
export function dropCarriedScriptWakes(occurrenceIds: string[]): void {
  const wakes = readCarriedScriptWakes();
  const before = Object.keys(wakes).length;
  for (const id of occurrenceIds) delete wakes[id];
  if (Object.keys(wakes).length !== before) writeCarriedScriptWakes(wakes);
}

function readJsonArray<T>(key: string): T[] {
  const raw = getValue(key);
  if (raw === undefined) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
    // eslint-disable-next-line no-catch-all/no-catch-all -- deny: a corrupt value reads as empty and is logged; a paused fire's row is still pending, so it re-runs without its note
  } catch (err) {
    console.error(
      `[agent-runner] Ignoring unreadable session state ${key}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return [];
  }
}

export interface TaskPreemption {
  at: string;
  sessionId: string | null;
  taskIds: string[];
  personMessageIds: string[];
  waitMs: number;
  cut: string[];
}

const PREEMPTIONS_KEY = 'task_preemptions';
const PREEMPTIONS_KEPT = 200;

/** Durable record of each preemption (the container log is lost on exit), newest last, for later measurement. */
export function recordTaskPreemption(entry: TaskPreemption): void {
  setValue(
    PREEMPTIONS_KEY,
    JSON.stringify([...readJsonArray<TaskPreemption>(PREEMPTIONS_KEY), entry].slice(-PREEMPTIONS_KEPT)),
  );
}

export function getTaskPreemptions(): TaskPreemption[] {
  return readJsonArray<TaskPreemption>(PREEMPTIONS_KEY);
}
