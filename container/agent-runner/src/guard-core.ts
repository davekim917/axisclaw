import fs from 'node:fs';

import { readMailboxContext } from './mailbox/index.js';

/**
 * Where the shared guard cores live. Never read from the environment: the Codex guard hook runs with the env of
 * whoever started codex, so an env override would let that caller load a stub in place of the guard.
 */
const GUARD_CORE_DIR = '/workspace/plugins/bootstrap/plugins/workflow-agents/hooks/guards';

/**
 * The plugin's self-contained bundle of every core. The core sources import packages the plugin checkout does not
 * install, so they are never a candidate: a checkout without the bundle cannot answer, and every guarded call is denied.
 */
const BUNDLE = 'guard-core.mjs';
/** Written by the host and mounted read-only; `readMailboxContext` is its one reader. */
const SESSION_CONTEXT = '/app/.nanoclaw-session.json';
export const GUARD_BUNDLE = `${GUARD_CORE_DIR}/${BUNDLE}`;

/** `gateCard`: the plugin's approval-card builder and its helpers, which every gate stages through. */
type GuardKind = 'destructive' | 'emailGate' | 'fileProtection' | 'gateCard';
type GuardPaths = Record<GuardKind, string>;

export type BashVerdict = { action: 'allow' | 'block' | 'gate'; reason?: string };
export type CommandVerdict = { action: 'allow' | 'block'; reason?: string };
export type GateDecision = 'approved' | 'denied' | 'timeout';
export type GateClaim = { owner: boolean; requestId?: string | null };
export type EmailGateVerdict = {
  action: 'allow' | 'gate';
  label?: string;
  summary?: string;
  reason?: string;
  deny?: string;
  pureSend?: boolean;
  fullSummary?: string;
  wholeEmail?: string;
  /** The stored draft the card showed; handed back to draftChangedSince as is. */
  draft?: unknown;
};

/** Every function export the runner calls, with its parameters and the result it must return. */
interface GuardFunctions {
  evaluateBashCommand(command: string, opts?: { skipGate?: boolean; cwd?: string }): BashVerdict;
  consumeGateApproval(command: string): boolean;
  runNanoclawGate(
    command: string,
    reason: string,
    onStageError?: (err: unknown) => void,
    toolUseId?: string,
    cwd?: string,
  ): GateDecision;
  commandLineOf(command: unknown): string;
  evaluateSelfApproval(command: string): CommandVerdict;
  evaluateSnowflakeConnector(command: string): CommandVerdict;
  evaluateGitCloneDestination(command: string): CommandVerdict;
  gateClaimKey(toolUseId: string, action: string): string;
  claimGateRequest(key: string): GateClaim;
  publishGateClaim(key: string, requestId: string): void;
  abandonGateClaim(key: string): void;
  gateRequestAlreadyDecided(requestId: string): boolean;
  evaluateEmailSend(command: string, env: { isScheduledTask: boolean; cwd?: string }): EmailGateVerdict;
  draftChangedSince(binding: unknown): string | null;
  checkEditProtection(toolName: string, toolInput: Record<string, unknown>): string | null;
  shellCwdOf(call: { cwd?: unknown; tool_input?: unknown }): string;
  emailGateRequestContent(
    requestId: string,
    verdict: EmailGateVerdict,
    command: string,
    toolUseId?: string,
    waitMs?: number,
    deadlineAt?: number,
  ): string;
  gateReceiptOf(content: string): string;
  claimedPeerReceipt(stored: string | null, requestId: string, own: string): string | null;
}

interface GuardValues {
  IS_NANOCLAW: boolean;
  EDIT_TOOLS: ReadonlySet<string>;
  EMAIL_GATE_ACTION: string;
}

export type GuardFunctionName = keyof GuardFunctions;
type GuardValueName = keyof GuardValues;

/** Null for a result outside the contract; otherwise a fresh copy built only from the fields it checked. */
type ResultReader<T> = (value: unknown) => { value: T } | null;

/**
 * The value's own data property, or undefined when absent. A getter or an inherited field is never read, so the
 * verdict cannot change between the check and its use.
 */
function ownField(value: object, key: string): { present: false } | { present: true; value: unknown } | null {
  const field = Object.getOwnPropertyDescriptor(value, key);
  if (!field) return { present: false };
  return 'value' in field ? { present: true, value: field.value } : null;
}

function plainObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype;
}

/** An action from `actions` and, when present, a string `reason`. */
function verdictReader<A extends string>(actions: readonly A[]): ResultReader<{ action: A; reason?: string }> {
  return (value) => {
    if (!plainObject(value)) return null;
    const action = ownField(value, 'action');
    const reason = ownField(value, 'reason');
    if (!action?.present || !reason) return null;
    if (!actions.includes(action.value as A)) return null;
    if (reason.present && typeof reason.value !== 'string') return null;
    return {
      value: reason.present ? { action: action.value as A, reason: reason.value as string } : { action: action.value as A },
    };
  };
}

const readEmailVerdict: ResultReader<EmailGateVerdict> = (value) => {
  const base = verdictReader(['allow', 'gate'] as const)(value);
  if (!base || !plainObject(value)) return null;
  const out: EmailGateVerdict = { ...base.value };
  for (const key of ['label', 'summary', 'deny', 'fullSummary', 'wholeEmail'] as const) {
    const field = ownField(value, key);
    if (!field) return null;
    if (!field.present) continue;
    if (typeof field.value !== 'string') return null;
    out[key] = field.value;
  }
  const pureSend = ownField(value, 'pureSend');
  if (!pureSend || (pureSend.present && typeof pureSend.value !== 'boolean')) return null;
  if (pureSend.present) out.pureSend = pureSend.value as boolean;
  const draft = ownField(value, 'draft');
  if (!draft) return null;
  if (draft.present) out.draft = draft.value;
  return { value: out };
};

const exactly =
  <T>(...allowed: T[]): ResultReader<T> =>
  (value) =>
    allowed.includes(value as T) ? { value: value as T } : null;
const aString: ResultReader<string> = (value) => (typeof value === 'string' ? { value } : null);
const nothing: ResultReader<void> = (value) => (value === undefined ? { value: undefined } : null);
const pathOrNull: ResultReader<string | null> = (value) =>
  value === null ? { value: null } : typeof value === 'string' && value ? { value } : null;
const aName: ResultReader<string> = (value) => (typeof value === 'string' && value ? { value } : null);
/** The host parses a staged request as one JSON object. */
const aRequest: ResultReader<string> = (value) => {
  if (typeof value !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
    // eslint-disable-next-line no-catch-all/no-catch-all -- denies: a request that does not parse is malformed, so the gate stages nothing and refuses the call
  } catch {
    return null;
  }
  return plainObject(parsed) ? { value } : null;
};
const RECEIPT = /^gate-v1:[0-9a-f]{64}$/;
const aReceipt: ResultReader<string> = (value) => (typeof value === 'string' && RECEIPT.test(value) ? { value } : null);
const receiptOrNull: ResultReader<string | null> = (value) => (value === null ? { value: null } : aReceipt(value));

const FUNCTIONS: { [N in GuardFunctionName]: { kind: GuardKind; read: ResultReader<ReturnType<GuardFunctions[N]>> } } = {
  evaluateBashCommand: { kind: 'destructive', read: verdictReader(['allow', 'block', 'gate'] as const) },
  consumeGateApproval: { kind: 'destructive', read: exactly(true, false) },
  runNanoclawGate: { kind: 'destructive', read: exactly<GateDecision>('approved', 'denied', 'timeout') },
  commandLineOf: { kind: 'destructive', read: aString },
  evaluateSelfApproval: { kind: 'destructive', read: verdictReader(['allow', 'block'] as const) },
  evaluateSnowflakeConnector: { kind: 'destructive', read: verdictReader(['allow', 'block'] as const) },
  evaluateGitCloneDestination: { kind: 'destructive', read: verdictReader(['allow', 'block'] as const) },
  gateClaimKey: { kind: 'destructive', read: aString },
  claimGateRequest: {
    kind: 'destructive',
    read: (value) => {
      if (!plainObject(value)) return null;
      const owner = ownField(value, 'owner');
      const requestId = ownField(value, 'requestId');
      if (!owner?.present || typeof owner.value !== 'boolean' || !requestId) return null;
      if (!requestId.present) return { value: { owner: owner.value } };
      if (requestId.value !== null && typeof requestId.value !== 'string') return null;
      return { value: { owner: owner.value, requestId: requestId.value as string | null } };
    },
  },
  publishGateClaim: { kind: 'destructive', read: nothing },
  abandonGateClaim: { kind: 'destructive', read: nothing },
  gateRequestAlreadyDecided: { kind: 'destructive', read: exactly(true, false) },
  evaluateEmailSend: { kind: 'emailGate', read: readEmailVerdict },
  draftChangedSince: { kind: 'emailGate', read: pathOrNull },
  checkEditProtection: { kind: 'fileProtection', read: pathOrNull },
  shellCwdOf: { kind: 'gateCard', read: aString },
  emailGateRequestContent: { kind: 'gateCard', read: aRequest },
  gateReceiptOf: { kind: 'gateCard', read: aReceipt },
  claimedPeerReceipt: { kind: 'gateCard', read: receiptOrNull },
};

const VALUES: { [N in GuardValueName]: { kind: GuardKind; read: ResultReader<GuardValues[N]> } } = {
  IS_NANOCLAW: { kind: 'destructive', read: exactly(true, false) },
  EDIT_TOOLS: {
    kind: 'fileProtection',
    read: (value) => {
      if (!(value instanceof Set)) return null;
      const names = [...value];
      return names.every((name) => typeof name === 'string') ? { value: new Set<string>(names) } : null;
    },
  },
  EMAIL_GATE_ACTION: { kind: 'gateCard', read: aName },
};

/** Every export the runner reads from the bundle, and its type there. The host's bundle probe checks the same list. */
export const GUARD_EXPORTS: Readonly<Record<GuardFunctionName | GuardValueName, 'function' | 'boolean' | 'string' | 'Set'>> = {
  ...(Object.fromEntries(Object.keys(FUNCTIONS).map((name) => [name, 'function'])) as Record<GuardFunctionName, 'function'>),
  IS_NANOCLAW: 'boolean',
  EDIT_TOOLS: 'Set',
  EMAIL_GATE_ACTION: 'string',
};

/**
 * Why a guard could not answer. Every caller turns it into a refusal of the call it was judging: `deny` is that
 * refusal's text, and `cause` and `reason` let a caller word its own.
 */
export interface GuardFailure {
  ok: false;
  /** `not-installed`: the host never had bootstrap, so no core exists to ask. Only Claude's Bash hooks treat it apart. */
  cause: 'unavailable' | 'errored' | 'malformed' | 'not-installed';
  reason: string;
  deny: string;
}
export type GuardsNotInstalled = GuardFailure & { cause: 'not-installed' };
export type GuardOutcome<T> = { ok: true; value: T } | GuardFailure;

const NOT_INSTALLED_REASON = 'this host has no bootstrap guard cores';
let warnedNotInstalled = false;

/**
 * Only the host's explicit `guardMode: 'not-installed'`, read through the session context's one reader, counts; a
 * context that is missing, unreadable or invalid is configured.
 */
async function guardsNotInstalled(name: string): Promise<GuardsNotInstalled | null> {
  const contextPath = testContextPath ?? SESSION_CONTEXT;
  let mode: unknown;
  try {
    mode = fs.existsSync(contextPath)
      ? ((await readMailboxContext(contextPath)) as { guardMode?: unknown } | null)?.guardMode
      : undefined;
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuses the in-tree fallback: a context it cannot read counts as configured, so a core that fails denies
  } catch {
    mode = undefined;
  }
  if (mode !== 'not-installed') return null;
  if (!warnedNotInstalled) {
    warnedNotInstalled = true;
    console.error(`[guard] NO GUARD CORES: ${NOT_INSTALLED_REASON}; Claude Bash hooks use their in-tree checks, every other guarded call is refused`);
  }
  return { ...failure(name, 'unavailable', NOT_INSTALLED_REASON), cause: 'not-installed' };
}

function failure(name: string, cause: GuardFailure['cause'], reason: string): GuardFailure {
  const what = cause === 'malformed' ? 'returned a malformed result' : cause;
  return {
    ok: false,
    cause,
    reason,
    deny: `BLOCKED: ${name} guard ${what} (${reason}). Denying for safety — report this rather than retrying.`,
  };
}

let testDir: string | undefined;
let testOverrides: Partial<GuardPaths> = {};
let testContextPath: string | undefined;

function corePath(kind: GuardKind): string {
  return testOverrides[kind] ?? `${testDir ?? GUARD_CORE_DIR}/${BUNDLE}`;
}

type Loaded = { module: Record<string, unknown> } | { error: string };

/**
 * One import per path for the life of the process, kept whether it loaded or failed: the host mounts a published
 * snapshot there read-only, and a published snapshot never changes, so a later import could only repeat the first.
 */
const imports = new Map<string, Promise<Loaded>>();

async function load(path: string): Promise<Loaded> {
  let result: Loaded;
  try {
    result = { module: (await import(path)) as Record<string, unknown> };
    // eslint-disable-next-line no-catch-all/no-catch-all -- denies: a core that fails to import is recorded as unavailable, and every call needing it is refused
  } catch (err) {
    result = { error: messageOf(err) };
  }
  return 'error' in result ? { error: `${path}: ${result.error}` } : result;
}

function importCore(kind: GuardKind): Promise<Loaded> {
  const path = corePath(kind);
  let loaded = imports.get(path);
  if (!loaded) {
    loaded = load(path);
    imports.set(path, loaded);
  }
  return loaded;
}

/**
 * Calls one guard export. A core that does not load, lacks the export, throws, or returns anything its contract does
 * not allow answers a GuardFailure, never a value.
 */
export async function callGuard<N extends GuardFunctionName>(
  name: N,
  ...args: Parameters<GuardFunctions[N]>
): Promise<GuardOutcome<ReturnType<GuardFunctions[N]>>> {
  const { kind, read } = FUNCTIONS[name];
  const absent = await guardsNotInstalled(name);
  if (absent) return absent;
  const loaded = await importCore(kind);
  if ('error' in loaded) return failure(name, 'unavailable', loaded.error);
  const fn = loaded.module[name];
  if (typeof fn !== 'function') return failure(name, 'unavailable', `${corePath(kind)} has no function ${name}`);
  let raw: unknown;
  try {
    raw = (fn as (...a: unknown[]) => unknown)(...args);
    // eslint-disable-next-line no-catch-all/no-catch-all -- denies: a guard that throws answers errored, which refuses the call
  } catch (err) {
    return failure(name, 'errored', messageOf(err));
  }
  let checked: { value: ReturnType<GuardFunctions[N]> } | null;
  try {
    checked = read(raw);
    // eslint-disable-next-line no-catch-all/no-catch-all -- denies: a result whose reader throws counts as malformed, which refuses the call
  } catch {
    checked = null;
  }
  return checked ? { ok: true, value: checked.value } : failure(name, 'malformed', `returned ${describe(raw)}`);
}

/** Reads one guard value export, under the same contract as callGuard. */
export async function readGuard<N extends GuardValueName>(name: N): Promise<GuardOutcome<GuardValues[N]>> {
  const { kind, read } = VALUES[name];
  const absent = await guardsNotInstalled(name);
  if (absent) return absent;
  const loaded = await importCore(kind);
  if ('error' in loaded) return failure(name, 'unavailable', loaded.error);
  let checked: { value: GuardValues[N] } | null;
  try {
    checked = read(loaded.module[name]);
    // eslint-disable-next-line no-catch-all/no-catch-all -- denies: a value whose reader throws counts as malformed, which refuses the call
  } catch {
    checked = null;
  }
  return checked
    ? { ok: true, value: checked.value }
    : failure(name, 'malformed', `${corePath(kind)} exports ${describe(loaded.module[name])} as ${name}`);
}

/** What a core threw, as text. A thrown value runs code when inspected, so this never throws: the refusal is already decided. */
function messageOf(err: unknown): string {
  try {
    const text: unknown = err instanceof Error ? err.message : String(err);
    return typeof text === 'string' ? text : 'a thrown value with no text';
    // eslint-disable-next-line no-catch-all/no-catch-all -- denies: the call is refused either way; only its wording falls back
  } catch {
    return 'a thrown value that cannot be read';
  }
}

/** Never runs the value's own code, and never throws: it only words a refusal already decided. */
function describe(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value).slice(0, 80);
  if (typeof value === 'function') return 'a function';
  if (value === null || typeof value !== 'object') return String(value);
  try {
    return Array.isArray(value) ? 'an array' : 'an object outside its contract';
    // eslint-disable-next-line no-catch-all/no-catch-all -- denies: the value stays malformed and the call is refused; only its wording falls back
  } catch {
    return 'an object that cannot be inspected';
  }
}

/**
 * Test seam. In-process state, so a caller outside the process (the hook's env, argv or cwd) cannot reach it.
 * Overriding `destructive` alone also points `fileProtection` at `file-protection-core.ts` beside it, the layout
 * of the fixture cores.
 */
export function setGuardCorePathsForTest(overrides: Partial<GuardPaths>): void {
  const sibling =
    overrides.destructive !== undefined && overrides.fileProtection === undefined
      ? { fileProtection: overrides.destructive.replace(/[^/]+$/, 'file-protection-core.ts') }
      : {};
  testOverrides = { ...testOverrides, ...sibling, ...overrides };
}

/** Test seam: the installed layout under `dir` in place of the plugin mount. */
export function setGuardCoreDirForTest(dir: string): void {
  testDir = dir;
}

/** Test seam: the session context the guard mode is read from, in place of the container's. */
export function setGuardSessionContextForTest(contextPath: string): void {
  testContextPath = contextPath;
}

export function resetGuardCorePathsForTest(): void {
  testOverrides = {};
  testDir = undefined;
  testContextPath = undefined;
  warnedNotInstalled = false;
}
