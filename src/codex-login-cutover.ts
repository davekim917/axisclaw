/**
 * Whether any running container still holds a host Codex login, or a copy of one, from before the container logins,
 * and when that matters: the next host login refresh, when a refresh inside such a container could sign the host out.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  hostSessionHomes,
  isCodexLoginCredentialDir,
  isSessionCredentialLeftover,
  reachesHostCodexPath,
  sessionCodexHomes,
} from './codex-accounts.js';
import { RuntimeCallTimeoutError, type ContainerMountRecord } from './container-runtime.js';

interface CodexCutoverStraggler {
  name: string;
  sessionId: string | null;
  /** Milliseconds since the session's heartbeat file last changed; not proof the container is idle. */
  heartbeatAgeMs: number | null;
  exposure: string[];
}

/**
 * One error of a cause chain, as an owner DM may quote it. Nothing a subprocess printed goes in: a parse error quotes
 * the output it choked on, and a failed command's message carries its stderr.
 */
function describeOne(e: unknown): string {
  if (e instanceof RuntimeCallTimeoutError) return /timed out after \d+ms$/.exec(e.message)?.[0] ?? 'timed out';
  if (e instanceof SyntaxError) return 'its output did not parse';
  if (!(e instanceof Error)) return String(e);
  const run = e as Error & { cmd?: unknown; code?: unknown; signal?: unknown };
  if (typeof run.cmd !== 'string') return e.message;
  const status = typeof run.code === 'number' ? `exit ${run.code}` : String(run.code ?? run.signal ?? 'failed');
  const first = e.message.split('\n')[0];
  return first.startsWith('Command failed') ? status : `${status}: ${first}`;
}

/** An error's message followed by each cause's, so a wrapped runtime failure still says why it failed. */
function describeError(err: unknown): string {
  const parts: string[] = [];
  for (let e: unknown = err; e !== undefined && parts.length < 5; e = e instanceof Error ? e.cause : undefined) {
    parts.push(describeOne(e));
  }
  return parts.join(': ');
}

export type CodexCutoverVerdict =
  | { kind: 'clear' }
  | { kind: 'stragglers'; stragglers: CodexCutoverStraggler[] }
  | { kind: 'unknown'; reason: string; stragglers: CodexCutoverStraggler[] };

/**
 * What one container still exposes: a bind mount reaching a host Codex login (other than a container login's
 * credential directory), or a credential file left in the session tree it mounts at `/workspace`.
 */
export function legacyCodexExposure(mounts: readonly ContainerMountRecord[], homedir: string = os.homedir()): string[] {
  const exposure = mounts
    .filter((mount) => mount.type === 'bind')
    .map((mount) => mount.source)
    .filter((source) => reachesHostCodexPath(source, homedir) && !isCodexLoginCredentialDir(source, homedir));
  const workspace = mounts.find((mount) => mount.destination === '/workspace');
  if (workspace) {
    for (const home of sessionCodexHomes(workspace.source)) {
      let entries: string[];
      try {
        entries = fs.readdirSync(home);
        // eslint-disable-next-line no-catch-all/no-catch-all -- a home that cannot be read cannot be proven clean
      } catch (err) {
        exposure.push(`${home} (unreadable: ${(err as NodeJS.ErrnoException).code ?? String(err)})`);
        continue;
      }
      for (const entry of entries) {
        const stat = fs.lstatSync(path.join(home, entry), { throwIfNoEntry: false });
        if (stat && isSessionCredentialLeftover(entry, stat)) exposure.push(path.join(home, entry));
      }
    }
  }
  return exposure;
}

export function codexCutoverVerdict(
  containers: ReadonlyArray<{ name: string; sessionId: string | null; heartbeatAgeMs: number | null }>,
  mounts: ReadonlyMap<string, readonly ContainerMountRecord[]> | Error,
  homedir: string = os.homedir(),
): CodexCutoverVerdict {
  if (mounts instanceof Error) return { kind: 'unknown', reason: describeError(mounts), stragglers: [] };
  const stragglers: CodexCutoverStraggler[] = [];
  const unread: string[] = [];
  for (const container of containers) {
    const records = mounts.get(container.name);
    if (!records) {
      unread.push(container.name);
      continue;
    }
    const exposure = legacyCodexExposure(records, homedir);
    if (exposure.length > 0) stragglers.push({ ...container, exposure });
  }
  if (unread.length > 0) return { kind: 'unknown', reason: `no mount record for ${unread.join(', ')}`, stragglers };
  return stragglers.length > 0 ? { kind: 'stragglers', stragglers } : { kind: 'clear' };
}

/**
 * The verdict from a listing of this install's containers and their mounts. A listing that fails (or times out) is
 * `unknown`, never a skipped check.
 */
export async function gatherCodexCutoverVerdict(
  deps: {
    list: () => Promise<ReadonlyArray<{ name: string; sessionId: string | null; groupId: string | null }>>;
    inspect: (names: readonly string[]) => Promise<ReadonlyMap<string, readonly ContainerMountRecord[]>>;
    heartbeatAgeMs: (groupId: string | null, sessionId: string | null) => number | null;
  },
  homedir: string = os.homedir(),
): Promise<CodexCutoverVerdict> {
  let listed: Awaited<ReturnType<typeof deps.list>>;
  try {
    listed = await deps.list();
    // eslint-disable-next-line no-catch-all/no-catch-all -- any listing failure is the unknown verdict itself
  } catch (err) {
    return { kind: 'unknown', reason: describeError(err), stragglers: [] };
  }
  const containers = listed.map((c) => ({
    name: c.name,
    sessionId: c.sessionId,
    heartbeatAgeMs: deps.heartbeatAgeMs(c.groupId, c.sessionId),
  }));
  const mounts = await deps
    .inspect(listed.map((c) => c.name))
    .catch((err: unknown) => (err instanceof Error ? err : new Error(String(err))));
  if (mounts instanceof Error || containers.every((c) => mounts.has(c.name))) {
    return codexCutoverVerdict(containers, mounts, homedir);
  }
  // A container with no record may have exited since the listing; only a listing without it proves that.
  let running: Set<string>;
  try {
    running = new Set((await deps.list()).map((c) => c.name));
    // eslint-disable-next-line no-catch-all/no-catch-all -- unproven absence leaves the container unread, so unknown
  } catch (err) {
    const verdict = codexCutoverVerdict(containers, mounts, homedir);
    return verdict.kind === 'unknown'
      ? {
          ...verdict,
          reason: `listing again failed: ${describeError(err)}; ${verdict.reason}`,
        }
      : verdict;
  }
  return codexCutoverVerdict(
    containers.filter((c) => mounts.has(c.name) || running.has(c.name)),
    mounts,
    homedir,
  );
}

/**
 * When the next host session login falls due for its proactive refresh (Codex refreshes an access token within five
 * minutes of its expiry). Advisory: a 401 can make Codex refresh earlier. Reads only the tokens' expiry claim; null
 * when no host login carries one in the future.
 */
export function nextHostCodexRefreshMs(homedir: string = os.homedir(), nowMs: number = Date.now()): number | null {
  let next: number | null = null;
  for (const home of hostSessionHomes(homedir)) {
    let exp: unknown;
    try {
      const auth = JSON.parse(fs.readFileSync(path.join(home, 'auth.json'), 'utf8'));
      const payload = String(auth?.tokens?.access_token ?? '').split('.')[1] ?? '';
      exp = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))?.exp;
      // eslint-disable-next-line no-catch-all/no-catch-all -- a home with no readable login has nothing to time
    } catch {
      continue;
    }
    if (typeof exp !== 'number') continue;
    const due = exp * 1000 - 5 * 60_000;
    if (due > nowMs && (next === null || due < next)) next = due;
  }
  return next;
}

const DAY_MS = 24 * 60 * 60_000;

/**
 * The alert keys still worth keeping: those of the current and later refresh windows. A window that has passed can
 * never alert again; keys from a time with no known refresh go once one is known.
 */
export function liveAlertKeys(keys: readonly string[], nowMs: number, windowMs: number | null): string[] {
  return keys.filter((key) => {
    const window = key.slice(0, key.indexOf(':'));
    if (window === 'expiry-unknown') return windowMs === null;
    return Number(window) > nowMs;
  });
}
/** `unknown` verdicts in a row before the owner hears of one: a single failed runtime call is not a finding. */
export const UNKNOWN_CHECKS_BEFORE_ALERT = 3;
/**
 * Closer than this to a host login refresh, the first `unknown` verdict alerts: the rechecks still to come run on the
 * next sweep ticks, and two ticks slowed to the sweep's stall bound could outlast it.
 */
const UNKNOWN_ALERT_AT_ONCE_WITHIN_MS = 45 * 60_000;
const REASON_MAX_CHARS = 600;

/**
 * The owner's DM, from a day before the refresh window, or at once when no window is known, whenever the verdict is
 * not clear. Confirmed stragglers alert at once, even inside an `unknown` verdict, and once per window for each
 * container: `keys` names each one, so a container confirmed later still alerts. An `unknown` verdict that confirms
 * none alerts once per window, only once it is the `UNKNOWN_CHECKS_BEFORE_ALERT`th in a row, or at once close to the
 * refresh. `nowMs` and `windowMs` are read before the check, so a slow check cannot carry its finding past the
 * refresh. Names the containers; what to do about each stays the owner's call.
 */
export function codexCutoverAlert(
  verdict: CodexCutoverVerdict,
  nowMs: number,
  windowMs: number | null,
  alertedKeys: ReadonlySet<string>,
  unknownInARow: number,
): { keys: string[]; title: string; body: string } | null {
  if (verdict.kind === 'clear') return null;
  if (verdict.kind === 'unknown' && verdict.stragglers.length === 0 && unknownInARow < UNKNOWN_CHECKS_BEFORE_ALERT) {
    if (windowMs === null || windowMs - nowMs > UNKNOWN_ALERT_AT_ONCE_WITHIN_MS) return null;
  }
  const window = windowMs === null ? 'expiry-unknown' : String(windowMs);
  const keys =
    verdict.stragglers.length > 0
      ? verdict.stragglers.map((s) => `${window}:straggler:${s.name}`)
      : [`${window}:${verdict.kind}`];
  if (keys.every((key) => alertedKeys.has(key))) return null;
  if (windowMs !== null && (nowMs < windowMs - DAY_MS || nowMs >= windowMs)) return null;
  const when =
    windowMs === null
      ? 'No host Codex login shows a future refresh time, so one may refresh at any moment.'
      : `A host Codex login falls due for refresh at ${new Date(windowMs).toISOString()} (earlier after a 401).`;
  const age = (ms: number | null): string =>
    ms === null ? 'no heartbeat' : `last heartbeat ${Math.floor(ms / 60_000)} min ago`;
  const lines = verdict.stragglers.map(
    (s) => `- ${s.name} (session ${s.sessionId ?? 'unknown'}, ${age(s.heartbeatAgeMs)}): ${s.exposure.join(', ')}`,
  );
  const reason = verdict.kind === 'unknown' ? verdict.reason : '';
  const unknown = reason
    ? [
        `Could not check every container: ${reason.length > REASON_MAX_CHARS ? `${reason.slice(0, REASON_MAX_CHARS - 1)}…` : reason}.`,
      ]
    : [];
  return {
    keys,
    title:
      verdict.kind === 'unknown'
        ? 'Could not confirm every container is off the host Codex logins'
        : `${verdict.stragglers.length} container(s) still hold a host Codex login`,
    body: [
      `${when} These containers still reach a host Codex login, or a copy of one, from before the container logins; a refresh inside one could sign the host login out:`,
      ...lines,
      ...unknown,
    ].join('\n'),
  };
}
