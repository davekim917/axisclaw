/**
 * Per-group OneCLI secret scoping: `container.json`'s `onecliSecrets` (names or UUIDs) is resolved and the agent's
 * grants reconciled to exactly that set on every spawn. Fail-closed: an unresolvable name throws.
 *
 * Uses the gateway API directly: the SDK has no list/grant operations, and the CLI's list output caps at 20 rows
 * with no pagination.
 */
import { execFile } from 'child_process';

import { ONECLI_API_BASE } from './config.js';
import { log } from './log.js';
import { isReservedAgent, reservedOwner } from './reserved-secrets.js';
import { OnecliCurlError, onecliAuthConfigLine, sanitizeCurlFailure } from './onecli-curl.js';

interface OnecliAgent {
  id: string;
  identifier: string;
  name: string;
  secretMode?: string;
}

interface OnecliInjectionConfig {
  headerName?: string | null;
  valueFormat?: string | null;
}

interface OnecliSecret {
  id: string;
  name: string;
  /** Where the gateway injects it; present on the list API's rows. */
  hostPattern?: string | null;
  pathPattern?: string | null;
  injectionConfig?: OnecliInjectionConfig | null;
}

interface OnecliAgentSecretGrant {
  secretId: string;
}

interface OnecliAgentGrants {
  agentId: string;
  mode: 'grants';
  connections: unknown[];
  secrets: OnecliAgentSecretGrant[];
}

export interface EnsureOnecliAgentInput {
  name: string;
  identifier: string;
}

export interface EnsureOnecliAgentResult extends EnsureOnecliAgentInput {
  created: boolean;
}

/** Agent identifier → UUID for the host's lifetime; a miss refreshes. */
const identifierToUuid = new Map<string, string>();

/** Anything not UUID-shaped is a secret NAME needing lookup. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CURL_TIMEOUT_ARGS = ['--connect-timeout', '2', '--max-time', '10'] as const;
/**
 * OneCLI republishes its whole rule set on each grant write, in a transaction it abandons at 30 s. This outlasts
 * that, so a timeout here means the server has settled and a re-read answers whether the write landed.
 */
const SPAWN_GRANT_TIMEOUT_ARGS = ['--connect-timeout', '2', '--max-time', '60'] as const;

function isUuid(s: string): boolean {
  return UUID_RE.test(s);
}

/**
 * Promise-wrapped `execFile('curl', …)` so gateway round trips never block the event loop; `-f` keeps non-2xx a
 * rejection. Not `fetch`: host `fetch` must never traverse the OneCLI gateway proxy.
 *
 * Neither the API key nor execFile's error (whose message embeds the whole argv) may reach argv or a log: the key
 * goes on stdin as a curl config (`-K -`), and failures are rethrown as a sanitized `OnecliCurlError`. The cost is
 * that every non-2xx reads as curl exit 22, not its status.
 */
function curl(args: string[], label: string): Promise<string> {
  const auth = onecliAuthConfigLine();
  return new Promise((resolve, reject) => {
    const child = execFile('curl', auth ? ['-K', '-', ...args] : args, { encoding: 'utf-8' }, (error, stdout) => {
      if (error) {
        reject(sanitizeCurlFailure(label, error));
        return;
      }
      resolve(typeof stdout === 'string' ? stdout : String(stdout));
    });
    if (auth) {
      // An unhandled stream 'error' is an uncaught exception; the execFile callback reports the failure anyway.
      child?.stdin?.on('error', () => undefined);
      child?.stdin?.end(auth);
    }
  });
}

/**
 * Vault secrets listing cache. A cached MISS is never final (`resolveSecretUuids` force-refreshes before
 * throwing). A cached HIT lasts the TTL: a renamed secret keeps resolving under its old name to the same UUID
 * until expiry. Nothing widens.
 */
const SECRETS_CACHE_TTL_MS = 60 * 1000;
let secretsCache: { at: number; secrets: OnecliSecret[] } | null = null;

/**
 * One shared in-flight listing per resource: a host restart wakes many groups with different identities at once,
 * and parallel `?limit=10000` listings can hit the curl timeout. A rejection fails every waiter and clears the
 * entry, so no caller proceeds on a listing that did not arrive.
 */
const inFlightListings = new Map<'agents' | 'secrets', Promise<unknown[]>>();

function listViaApiOnce(resource: 'agents' | 'secrets'): Promise<unknown[]> {
  const existing = inFlightListings.get(resource);
  if (existing) return existing;
  const tracked = listViaApi(resource).finally(() => {
    if (inFlightListings.get(resource) === tracked) inFlightListings.delete(resource);
  });
  inFlightListings.set(resource, tracked);
  return tracked;
}

const locks = new Map<string | symbol, Promise<unknown>>();

/**
 * Serializes the read-modify-write grant reconcile per identity: two concurrent spawns with different
 * declarations could otherwise each write the union of both sets.
 */
function withIdentityLock<T>(identity: string, fn: () => Promise<T>): Promise<T> {
  return withLock(identity, fn);
}

async function withLock<T>(key: string | symbol, fn: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  // Run whether the predecessor settled or threw, so one failure cannot wedge the next spawn.
  const run = previous.then(fn, fn);
  const guarded = run.then(
    () => undefined,
    () => undefined,
  );
  locks.set(key, guarded);
  try {
    return await run;
  } finally {
    // Drop only when nothing queued behind us.
    if (locks.get(key) === guarded) locks.delete(key);
  }
}

/** Full agents/secrets list from the gateway API (the CLI silently truncates at 20 rows, failing lookups closed). */
async function listViaApi(resource: 'agents' | 'secrets'): Promise<unknown[]> {
  const args = ['-fsS', ...CURL_TIMEOUT_ARGS, `${ONECLI_API_BASE}/v1/${resource}?limit=10000`];
  const out = await curl(args, `GET /v1/${resource}`);
  const parsed = JSON.parse(out) as unknown;
  if (Array.isArray(parsed)) return parsed;
  const data = (parsed as { data?: unknown }).data;
  return Array.isArray(data) ? data : [];
}

/** `curl -f`: every non-2xx rejects. Only UUIDs travel in URLs, never secret values. */
async function requestViaApi(
  method: 'GET' | 'PUT' | 'DELETE',
  path: string,
  timeoutArgs: readonly string[] = CURL_TIMEOUT_ARGS,
): Promise<unknown> {
  const args = ['-fsS', ...timeoutArgs, '-X', method];
  args.push(`${ONECLI_API_BASE}/v1/${path.replace(/^\//, '')}`);
  const out = await curl(args, `${method} /v1/${path.replace(/^\//, '')}`);
  return out.trim() ? (JSON.parse(out) as unknown) : undefined;
}

/** Keeps the HTTP status so callers can tell a create-race 409 from every other failure. */
async function createAgentViaApi(input: EnsureOnecliAgentInput): Promise<{ status: number; body: unknown }> {
  const args = ['-sS', ...CURL_TIMEOUT_ARGS, '-X', 'POST', '-H', 'Content-Type: application/json'];
  args.push('--data-binary', JSON.stringify(input), '-w', '\n%{http_code}', `${ONECLI_API_BASE}/v1/agents`);

  const out = await curl(args, 'POST /v1/agents');
  const statusSeparator = out.lastIndexOf('\n');
  if (statusSeparator < 0) {
    throw new Error('Malformed OneCLI agent create response: missing HTTP status');
  }
  const status = Number(out.slice(statusSeparator + 1).trim());
  if (!Number.isInteger(status) || status < 100 || status > 599) {
    throw new Error('Malformed OneCLI agent create response: invalid HTTP status');
  }

  const bodyText = out.slice(0, statusSeparator).trim();
  let body: unknown;
  if (bodyText) {
    try {
      body = JSON.parse(bodyText) as unknown;
    } catch (error) {
      throw new Error(`Malformed OneCLI agent create response body (HTTP ${status})`, { cause: error });
    }
  }
  return { status, body };
}

async function getAgentGrants(agentUuid: string): Promise<OnecliAgentGrants> {
  const parsed = await requestViaApi('GET', `agents/${encodeURIComponent(agentUuid)}/grants`);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Malformed OneCLI grants response for agent ${agentUuid}`);
  }

  const grants = parsed as Partial<OnecliAgentGrants>;
  if (
    grants.agentId !== agentUuid ||
    grants.mode !== 'grants' ||
    !Array.isArray(grants.connections) ||
    !Array.isArray(grants.secrets) ||
    !grants.secrets.every(
      (secret) =>
        secret !== null &&
        typeof secret === 'object' &&
        typeof (secret as Partial<OnecliAgentSecretGrant>).secretId === 'string' &&
        isUuid((secret as OnecliAgentSecretGrant).secretId),
    )
  ) {
    throw new Error(`Malformed OneCLI grants response for agent ${agentUuid}`);
  }

  return grants as OnecliAgentGrants;
}

/** Lock key for the grants spawns add. Removals and reserved-token writes are never queued behind them. */
const SPAWN_GRANTS = Symbol('spawn grants');

/**
 * Adds one secret grant for a spawn, one at a time host-wide: adds sent together wait on OneCLI's lock inside their own
 * transactions, and expire there. Queued per add, so a spawn adding one grant waits behind one add of each other agent,
 * never behind all of them. `assertNotCancelled` throws once the spawn is cancelled, and is asked when the add's turn
 * comes.
 */
async function addSpawnGrant(agentUuid: string, secretUuid: string, assertNotCancelled?: () => void): Promise<void> {
  try {
    await withLock(SPAWN_GRANTS, () => {
      assertNotCancelled?.();
      return requestViaApi(
        'PUT',
        `agents/${encodeURIComponent(agentUuid)}/grants/secrets/${encodeURIComponent(secretUuid)}`,
        SPAWN_GRANT_TIMEOUT_ARGS,
      );
    });
  } catch (err) {
    if (!(err instanceof OnecliCurlError) || !err.timedOut) throw err;
    const { secrets } = await getAgentGrants(agentUuid);
    if (!secrets.some((grant) => grant.secretId === secretUuid)) throw err;
    log.warn('OneCLI grant timed out but landed', { agentUuid, secretUuid });
  }
}

async function listAgents(force = false): Promise<OnecliAgent[]> {
  return (await (force ? listViaApi('agents') : listViaApiOnce('agents'))) as OnecliAgent[];
}

/** `fromCache` tells the caller whether a miss is worth re-checking before failing the spawn. */
async function loadSecrets(forceRefresh: boolean): Promise<{ secrets: OnecliSecret[]; fromCache: boolean }> {
  if (!forceRefresh && secretsCache && Date.now() - secretsCache.at < SECRETS_CACHE_TTL_MS) {
    return { secrets: secretsCache.secrets, fromCache: true };
  }
  // A forced refresh must NOT join an in-flight listing: one that began before the question could predate the
  // secret and manufacture the refusal this refresh exists to prevent.
  const secrets = (await (forceRefresh ? listViaApi('secrets') : listViaApiOnce('secrets'))) as OnecliSecret[];
  secretsCache = { at: Date.now(), secrets };
  return { secrets, fromCache: false };
}

/** `force` skips the shared listing: after a 409, only a listing that began after the create contains the agent. */
async function refreshAgentCache(options?: { force?: boolean }): Promise<void> {
  const agents = await listAgents(options?.force ?? false);
  const refreshed = new Map<string, string>();
  for (const agent of agents) {
    if (
      !agent ||
      typeof agent !== 'object' ||
      typeof agent.identifier !== 'string' ||
      !agent.identifier ||
      typeof agent.id !== 'string' ||
      !isUuid(agent.id)
    ) {
      throw new Error('Malformed OneCLI agents list response');
    }
    refreshed.set(agent.identifier, agent.id);
  }
  identifierToUuid.clear();
  for (const [identifier, uuid] of refreshed) identifierToUuid.set(identifier, uuid);
}

/** Refreshes on a miss; throws (fail-closed) when the identifier is still absent. */
async function resolveAgentUuid(identifier: string): Promise<string> {
  const cached = identifierToUuid.get(identifier);
  if (cached) return cached;

  // Replace the whole map so renamed/deleted agents are evicted.
  await refreshAgentCache();
  const refreshed = identifierToUuid.get(identifier);
  if (!refreshed) {
    throw new Error(
      `OneCLI agent with identifier "${identifier}" not found in vault — refusing to spawn without scoped credentials`,
    );
  }
  return refreshed;
}

/**
 * Create the agent only when a fresh list lacks it. A 409 counts as success only after a fresh list confirms the
 * agent; every other response fails closed. Serialized per identity.
 */
export function ensureOnecliAgent(input: EnsureOnecliAgentInput): Promise<EnsureOnecliAgentResult> {
  return withIdentityLock(input.identifier, () => ensureOnecliAgentLocked(input));
}

async function ensureOnecliAgentLocked(input: EnsureOnecliAgentInput): Promise<EnsureOnecliAgentResult> {
  if (identifierToUuid.has(input.identifier)) return { ...input, created: false };

  await refreshAgentCache();
  if (identifierToUuid.has(input.identifier)) return { ...input, created: false };

  const response = await createAgentViaApi(input);
  if (response.status === 409) {
    await refreshAgentCache({ force: true });
    if (!identifierToUuid.has(input.identifier)) {
      throw new Error(
        `OneCLI agent create returned HTTP 409 but identifier "${input.identifier}" was not found after refresh`,
      );
    }
    return { ...input, created: false };
  }
  if (response.status !== 201) {
    throw new Error(`OneCLI agent create failed with HTTP ${response.status}`);
  }

  const created = response.body as Partial<OnecliAgent> | undefined;
  if (!created || created.identifier !== input.identifier || typeof created.id !== 'string' || !isUuid(created.id)) {
    throw new Error(`Malformed OneCLI agent create response for identifier "${input.identifier}"`);
  }
  identifierToUuid.set(input.identifier, created.id);
  return { ...input, created: true };
}

/**
 * Identifiers of every agent the gateway would inject this secret for, read fresh. Throws (fail-closed) when the
 * secret is absent or any agent's grants are unreadable or in a mode other than explicit grants.
 */
export async function agentsHoldingSecret(secretName: string): Promise<string[]> {
  const ids = await secretIdsNamed(secretName);
  const holders: string[] = [];
  for (const agent of await listedAgents()) {
    if ((await effectiveSecrets(agent.id)).some((e) => ids.has(e.id))) holders.push(agent.identifier);
  }
  return holders;
}

/**
 * Every secret the gateway would inject for this agent, with the host it injects on, read fresh. One the vault no
 * longer lists comes back with no host; an agent OneCLI does not know holds nothing. Throws when the vault is unreadable.
 */
export async function secretsHeldBy(
  identifier: string,
): Promise<Array<{ id: string; name: string; hostPattern: string | null }>> {
  const agent = (await listedAgents()).find((a) => a.identifier === identifier);
  if (!agent) return [];
  const rows = (await loadSecrets(true)).secrets.filter((row) => typeof row === 'object' && row !== null);
  const ids = new Set((await effectiveSecrets(agent.id)).map((e) => e.id));
  return [...ids].map((id) => {
    const row = rows.find((r) => r.id === id);
    return { id, name: row?.name ?? '', hostPattern: typeof row?.hostPattern === 'string' ? row.hostPattern : null };
  });
}

/** Every vault UUID carrying `name`: a duplicate name must not leave one copy unwatched. Throws when there is none. */
async function secretIdsNamed(name: string): Promise<Set<string>> {
  const ids = new Set((await loadSecrets(true)).secrets.filter((s) => s.name === name).map((s) => s.id));
  if (ids.size === 0) throw new Error(`OneCLI secret(s) not found in vault: ${name}`);
  return ids;
}

async function listedAgents(): Promise<OnecliAgent[]> {
  const agents = await listAgents(true);
  for (const agent of agents) {
    if (!agent || typeof agent.identifier !== 'string' || typeof agent.id !== 'string' || !isUuid(agent.id)) {
      throw new Error('Malformed OneCLI agents list response');
    }
  }
  return agents;
}

/**
 * The secrets the gateway would inject for this agent, from the rule reflection that mirrors injection: every
 * enabled allow rule naming the agent, whatever its source, with pool rules expanded. `/grants` lists only one kind
 * of rule, so it cannot answer who holds a secret. Each entry carries the rules granting it.
 */
async function effectiveSecrets(agentUuid: string): Promise<Array<{ id: string; via: string }>> {
  const parsed = await requestViaApi('GET', `agents/${encodeURIComponent(agentUuid)}/effective-credentials`);
  const secrets = (parsed as { secrets?: unknown } | undefined)?.secrets;
  if (!Array.isArray(secrets))
    throw new Error(`Malformed OneCLI effective-credentials response for agent ${agentUuid}`);
  return secrets.map((raw) => {
    const e = raw as { id?: unknown; provenance?: unknown };
    if (typeof e?.id !== 'string' || !isUuid(e.id) || !Array.isArray(e.provenance ?? [])) {
      throw new Error(`Malformed OneCLI effective-credentials response for agent ${agentUuid}`);
    }
    const rules = Array.isArray(e.provenance)
      ? e.provenance.map((p) => {
          const name = (p as { rule?: { name?: unknown } })?.rule?.name;
          return typeof name === 'string' ? `rule "${name}"` : 'an organization rule';
        })
      : [];
    return { id: e.id, via: rules.length ? rules.join(', ') : 'an unnamed rule' };
  });
}

export type CredentialReader = (agentUuid: string, fresh?: boolean) => ReturnType<typeof effectiveSecrets>;

/** Reads each agent once and answers from that until asked for a `fresh` read. A failed read is not kept. */
export function credentialReader(): CredentialReader {
  const reads = new Map<string, ReturnType<typeof effectiveSecrets>>();
  return async (agentUuid, fresh = false) => {
    const read = (!fresh && reads.get(agentUuid)) || effectiveSecrets(agentUuid);
    reads.set(agentUuid, read);
    try {
      return await read;
    } catch (err) {
      reads.delete(agentUuid);
      throw err;
    }
  };
}

/** Names (case-sensitive) or UUIDs (presence-checked) → UUIDs. Any unresolved declaration throws. */
export async function resolveSecretUuids(declarations: string[]): Promise<string[]> {
  if (declarations.length === 0) return [];

  const first = await loadSecrets(false);
  let match = matchDeclarations(first.secrets, declarations);

  // A miss against the cache may be a newly added secret: re-read before refusing.
  if (match.unresolved.length > 0 && first.fromCache) {
    const fresh = await loadSecrets(true);
    match = matchDeclarations(fresh.secrets, declarations);
  }

  if (match.unresolved.length > 0) {
    throw new Error(
      `OneCLI secret(s) not found in vault: ${match.unresolved.join(', ')} — ` +
        `check spelling, that the secret exists, and that 'onecli secrets list' returns it`,
    );
  }

  return match.resolved;
}

function matchDeclarations(
  secrets: OnecliSecret[],
  declarations: string[],
): { resolved: string[]; unresolved: string[] } {
  const nameToId = new Map(secrets.map((s) => [s.name, s.id] as const));
  const idSet = new Set(secrets.map((s) => s.id));

  const resolved: string[] = [];
  const unresolved: string[] = [];

  for (const decl of declarations) {
    if (isUuid(decl)) {
      if (idSet.has(decl)) {
        resolved.push(decl);
      } else {
        unresolved.push(decl);
      }
      continue;
    }
    const id = nameToId.get(decl);
    if (id) {
      resolved.push(id);
    } else {
      unresolved.push(decl);
    }
  }

  return { resolved, unresolved };
}

export interface ApplyOnecliSecretsOptions {
  /** Throws once the spawn this is for is cancelled; asked before each add. */
  assertNotCancelled?: () => void;
  folder?: string;
  onModalBlenderAllowedHost?: (host: string | undefined) => void;
}

/**
 * Reconcile the agent's secret grants to `declarations` (no-op when empty unless `onModalBlenderAllowedHost` is set).
 * Spawn callers MUST await it (tripwire in `onecli-secrets.test.ts`). Connection grants are left untouched.
 */
export function applyOnecliSecrets(
  agentIdentifier: string,
  declarations: string[] | undefined,
  options?: ApplyOnecliSecretsOptions,
): Promise<void> {
  const list = declarations ?? [];
  if (list.length === 0 && !options?.onModalBlenderAllowedHost) return Promise.resolve();
  return withIdentityLock(agentIdentifier, () => applyOnecliSecretsLocked(agentIdentifier, list, options));
}

/** Adds one secret grant to an agent and leaves every grant it already holds; a reserved token goes only to its agent. */
export function grantOnecliSecretToAgent(agentIdentifier: string, secret: { id: string; name: string }): Promise<void> {
  return withIdentityLock(agentIdentifier, async () => {
    assertSecretNotReserved(secret.name, agentIdentifier);
    const agentUuid = await resolveAgentUuid(agentIdentifier);
    const grants = await getAgentGrants(agentUuid);
    if (grants.secrets.some((granted) => granted.secretId === secret.id)) return;
    await requestViaApi(
      'PUT',
      `agents/${encodeURIComponent(agentUuid)}/grants/secrets/${encodeURIComponent(secret.id)}`,
    );
  });
}

/** Every vault UUID whose name reserves it, to the one agent it belongs to. */
async function reservedSecretOwners(): Promise<Map<string, { secret: string; owner: string }>> {
  const { secrets } = await loadSecrets(false);
  return new Map(
    secrets.flatMap((s) => {
      const owner = reservedOwner(s.name);
      return owner ? [[s.id, { secret: s.name, owner }] as const] : [];
    }),
  );
}

/** Throws when `secretName` is a reserved token and `agentIdentifier` is not its agent. */
export function assertSecretNotReserved(secretName: string, agentIdentifier: string | null): void {
  const owner = reservedOwner(secretName);
  if (owner && owner !== agentIdentifier) {
    throw new Error(`"${secretName}" is reserved to OneCLI agent ${owner} and cannot be granted elsewhere`);
  }
}

/** Throws when a container would run as a reserved agent, and so be injected its token. */
export function assertNotReservedIdentity(identifier: string | undefined): void {
  if (identifier && isReservedAgent(identifier)) {
    throw new Error(`OneCLI agent ${identifier} is reserved to the approved-run lane; no container may run as it`);
  }
}

/** Every reserved token in the vault, with its agent, read fresh. */
export async function reservedVaultSecrets(): Promise<Array<{ secret: string; owner: string }>> {
  const names = new Set((await loadSecrets(true)).secrets.map((s) => s.name));
  return [...names].flatMap((secret) => {
    const owner = reservedOwner(secret);
    return owner ? [{ secret, owner }] : [];
  });
}

/**
 * Secrets a reserved agent can be injected other than its own token and its parts, by name. Its token renamed out of the rule
 * shows up here, since the agent still holds it under a name the rule no longer covers. An agent that cannot be read goes
 * to `onUnreadable` and the others are still checked; without one, it throws.
 */
export async function reservedAgentStrays(
  read: CredentialReader = credentialReader(),
  onUnreadable: (agent: string, err: unknown) => void = (_agent, err) => {
    throw err;
  },
): Promise<Array<{ agent: string; secret: string }>> {
  const byId = new Map((await loadSecrets(true)).secrets.map((s) => [s.id, s.name] as const));
  const strays: Array<{ agent: string; secret: string }> = [];
  for (const agent of await listedAgents()) {
    if (!isReservedAgent(agent.identifier)) continue;
    const held = await read(agent.id).catch((err: unknown) => {
      onUnreadable(agent.identifier, err);
      return [];
    });
    for (const e of held) {
      const name = byId.get(e.id) ?? e.id;
      if (reservedOwner(name) !== agent.identifier) strays.push({ agent: agent.identifier, secret: name });
    }
  }
  return strays;
}

/**
 * Removes every grant of a reserved token but its owner's, then re-reads what the gateway would inject: a rule that
 * is not a single-secret grant (an equipment or custom rule, a whole-pool rule) cannot be removed here, so an agent
 * still holding it comes back as `unremovable`, with the rules that grant it. `beforeRevoke` hears each other holder
 * before its grant is deleted, and a throw from it leaves the grant in place, so an exposure is never removed without
 * first being recorded. An agent that cannot be read comes back as `unreadable` and the others are still checked. Throws
 * (fail-closed) when the vault's own lists cannot be read. A caller that checks several tokens shares one `read`.
 */
export async function enforceReservedSecret(
  secretName: string,
  owner: string,
  beforeRevoke: (identifier: string) => void,
  read: CredentialReader = credentialReader(),
): Promise<{
  removed: string[];
  unremovable: Array<{ identifier: string; via: string }>;
  unreadable?: Array<{ identifier: string; error: string }>;
}> {
  const ids = await secretIdsNamed(secretName);
  const removed: string[] = [];
  const unremovable: Array<{ identifier: string; via: string }> = [];
  const unreadable: Array<{ identifier: string; error: string }> = [];
  for (const agent of await listedAgents()) {
    if (agent.identifier === owner) continue;
    const orUnreadable = (err: unknown): undefined => {
      unreadable.push({ identifier: agent.identifier, error: err instanceof Error ? err.message : String(err) });
    };
    if (!(await read(agent.id).catch(orUnreadable))?.some((e) => ids.has(e.id))) continue;
    const grants = await getAgentGrants(agent.id).catch(orUnreadable);
    if (!grants) continue;
    const held = grants.secrets.map((g) => g.secretId).filter((id) => ids.has(id));
    if (held.length) beforeRevoke(agent.identifier);
    for (const id of held) {
      await requestViaApi('DELETE', `agents/${encodeURIComponent(agent.id)}/grants/secrets/${encodeURIComponent(id)}`);
    }
    if (held.length) removed.push(agent.identifier);
    const still = (await read(agent.id, true).catch(orUnreadable))?.filter((e) => ids.has(e.id));
    if (still?.length)
      unremovable.push({ identifier: agent.identifier, via: [...new Set(still.map((e) => e.via))].join(', ') });
  }
  return { removed, unremovable, ...(unreadable.length ? { unreadable } : {}) };
}

async function applyOnecliSecretsLocked(
  agentIdentifier: string,
  declarations: string[],
  options?: ApplyOnecliSecretsOptions,
): Promise<void> {
  let agentUuid: string | undefined;
  if (declarations.length > 0) {
    agentUuid = await resolveAgentUuid(agentIdentifier);
    const secretUuids = await resolveSecretUuids(declarations);
    if (secretUuids.length > 0) {
      const reserved = await reservedSecretOwners();
      for (const uuid of secretUuids) {
        const r = reserved.get(uuid);
        if (r && r.owner !== agentIdentifier) {
          throw new Error(
            `"${r.secret}" is reserved to OneCLI agent ${r.owner}; remove it from ${agentIdentifier}'s secrets`,
          );
        }
      }
    }
    const grants = await getAgentGrants(agentUuid);
    const declaredSet = new Set(secretUuids);
    const grantedSet = new Set(grants.secrets.map((secret) => secret.secretId));
    const toRemove = [...grantedSet].filter((secretUuid) => !declaredSet.has(secretUuid));
    const toAdd = [...declaredSet].filter((secretUuid) => !grantedSet.has(secretUuid));

    // Remove before adding: a failed request aborts the spawn instead of leaving a broadened partial state.
    for (const secretUuid of toRemove) {
      await requestViaApi(
        'DELETE',
        `agents/${encodeURIComponent(agentUuid)}/grants/secrets/${encodeURIComponent(secretUuid)}`,
      );
    }
    for (const secretUuid of toAdd) {
      await addSpawnGrant(agentUuid, secretUuid, options?.assertNotCancelled);
    }

    log.info('OneCLI secrets applied', {
      agentIdentifier,
      agentUuid,
      declared: declarations.length,
      resolved: secretUuids.length,
      added: toAdd.length,
      removed: toRemove.length,
    });
  }

  if (options?.onModalBlenderAllowedHost) {
    const host = await resolveModalBlenderAllowedHostLocked(agentIdentifier, options.folder, agentUuid);
    options.onModalBlenderAllowedHost(host);
  }
}

/** Workgroup secrets first, then per-group additions. Union only: neither list can subtract from the other. */
export function mergeWorkgroupAndGroupSecrets(
  workgroupSecrets: string[] | undefined,
  groupSecrets: string[] | undefined,
): string[] {
  const set = new Set<string>();
  const ordered: string[] = [];
  for (const s of workgroupSecrets ?? []) {
    if (!set.has(s)) {
      set.add(s);
      ordered.push(s);
    }
  }
  for (const s of groupSecrets ?? []) {
    if (!set.has(s)) {
      set.add(s);
      ordered.push(s);
    }
  }
  return ordered;
}

/** The one host OpenCode's own providers (`opencode` Zen, `opencode-go` Go) are served from. */
const OPENCODE_SECRET_HOST = 'opencode.ai';

export interface SpawnSecrets {
  /** What the spawn grants: the union, holding at most one OpenCode secret. */
  secrets: string[];
  /** OpenCode secrets the union declared that lost to the one granted. */
  withheld: string[];
}

function findSecretRow(rows: readonly OnecliSecret[], declaration: string): OnecliSecret | undefined {
  return rows.find(
    (row) =>
      typeof row === 'object' &&
      row !== null &&
      (isUuid(declaration) ? row.id === declaration : row.name === declaration),
  );
}

function findSecretRowById(rows: readonly OnecliSecret[], id: string): OnecliSecret | undefined {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (typeof row === 'object' && row !== null && row.id === id) return row;
  }
  return undefined;
}

/** Matches `matchDeclarations` (last-row-wins). */
function findLastSecretRow(rows: readonly OnecliSecret[], declaration: string): OnecliSecret | undefined {
  if (isUuid(declaration)) return findSecretRowById(rows, declaration);
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (typeof row === 'object' && row !== null && row.name === declaration) return row;
  }
  return undefined;
}

function injectsOnOpenCode(row: OnecliSecret | undefined): boolean {
  return typeof row?.hostPattern === 'string' && row.hostPattern.trim().toLowerCase() === OPENCODE_SECRET_HOST;
}

/**
 * The workgroup ∪ group union, except that exactly one OpenCode secret survives (group → workgroup → fleet default).
 * Declarations absent from the vault are left for `resolveSecretUuids` to refuse.
 */
export async function resolveSpawnSecrets(
  workgroupSecrets: string[] | undefined,
  groupSecrets: string[] | undefined,
  fleetOpenCodeSecret: string | undefined,
): Promise<SpawnSecrets> {
  const merged = mergeWorkgroupAndGroupSecrets(workgroupSecrets, groupSecrets);
  const configuredFleet = fleetOpenCodeSecret?.trim() || undefined;
  const declared = [...merged];
  if (configuredFleet && !declared.includes(configuredFleet)) declared.push(configuredFleet);
  if (configuredFleet === undefined && declared.length <= 1) {
    return { secrets: declared, withheld: [] };
  }

  const first = await loadSecrets(false);
  let rows = first.secrets;
  if (first.fromCache && declared.some((declaration) => findSecretRow(rows, declaration) === undefined)) {
    rows = (await loadSecrets(true)).secrets;
  }
  const isOpenCode = (declaration: string): boolean => injectsOnOpenCode(findSecretRow(rows, declaration));
  let fleet = configuredFleet;
  if (fleet !== undefined && !isOpenCode(fleet)) {
    log.error('NANOCLAW_OPENCODE_FLEET_SECRET is not a vault secret on opencode.ai; no fleet default granted', {
      fleetOpenCodeSecret: fleet,
    });
    fleet = undefined;
  }
  const fleetId = fleet === undefined ? undefined : (findSecretRow(rows, fleet)?.id ?? fleet);
  const isOwnOpenCode = (declaration: string): boolean =>
    isOpenCode(declaration) && declaration !== fleet && findSecretRow(rows, declaration)?.id !== fleetId;

  const openCodeSecret =
    (groupSecrets ?? []).find(isOwnOpenCode) ?? (workgroupSecrets ?? []).find(isOwnOpenCode) ?? fleet ?? null;
  const winnerId = openCodeSecret === null ? undefined : findSecretRow(rows, openCodeSecret)?.id;
  const loses = (declaration: string): boolean =>
    isOpenCode(declaration) && declaration !== openCodeSecret && findSecretRow(rows, declaration)?.id !== winnerId;

  const secrets = merged.filter((declaration) => !loses(declaration));
  if (openCodeSecret !== null && !secrets.includes(openCodeSecret)) secrets.push(openCodeSecret);
  return { secrets, withheld: merged.filter(loses) };
}

/** Whether what a spawn was granted reaches OpenCode's own models. Asked after the grant, which refreshed the rows. */
export async function grantsOpenCode(secrets: readonly string[]): Promise<boolean> {
  if (secrets.length === 0) return false;
  const { secrets: rows } = await loadSecrets(false);
  return secrets.some((declaration) => injectsOnOpenCode(findLastSecretRow(rows, declaration)));
}

/** OneCLI v2.16.0 rejects agent identifiers longer than 50 characters. */
const ONECLI_MAX_IDENTIFIER_LENGTH = 50;

const ONECLI_NOSLACK_SUFFIX = '-noslack';
export const ONECLI_PREVIEW_SUFFIX = '-preview';

type DerivedIdentityRule =
  | { suffix: string; kind: 'spawn'; slackWithheld: boolean }
  | { suffix: string; kind: 'preview' };

const ONECLI_DERIVED_RULES: readonly DerivedIdentityRule[] = [
  { suffix: ONECLI_NOSLACK_SUFFIX, kind: 'spawn', slackWithheld: true },
  { suffix: ONECLI_PREVIEW_SUFFIX, kind: 'preview' },
];

function boundOnecliIdentifier(base: string, suffix: string): string {
  const plain = `${base}${suffix}`;
  if (plain.length <= ONECLI_MAX_IDENTIFIER_LENGTH) return plain;
  throw new Error(
    `Derived OneCLI identifier "${plain}" exceeds OneCLI's ${ONECLI_MAX_IDENTIFIER_LENGTH}-character limit`,
  );
}

export interface OnecliSpawnIdentityInput {
  agentIdentifier: string;
  groupName: string;
  slackWithheld: boolean;
}

export interface OnecliSpawnIdentity {
  identifier: string;
  name: string;
}

export function resolveOnecliSpawnIdentity(input: OnecliSpawnIdentityInput): OnecliSpawnIdentity {
  if (!input.slackWithheld) return { identifier: input.agentIdentifier, name: input.groupName };
  return {
    identifier: boundOnecliIdentifier(input.agentIdentifier, ONECLI_NOSLACK_SUFFIX),
    name: `${input.groupName} (no Slack — non-owner-safe sessions)`,
  };
}

function producesExternalId(candidate: string, rule: DerivedIdentityRule, externalId: string): boolean {
  if (rule.kind === 'preview') {
    return externalId.length <= ONECLI_MAX_IDENTIFIER_LENGTH && `${candidate}${ONECLI_PREVIEW_SUFFIX}` === externalId;
  }
  try {
    return (
      resolveOnecliSpawnIdentity({
        agentIdentifier: candidate,
        groupName: candidate,
        slackWithheld: rule.slackWithheld,
      }).identifier === externalId
    );
    // eslint-disable-next-line no-catch-all/no-catch-all -- a candidate rejected by boundOnecliIdentifier cannot produce externalId
  } catch {
    return false;
  }
}

export function onecliIdentityBaseCandidates(externalId: string): string[] {
  if (!externalId || !externalId.trim() || isReservedAgent(externalId)) return [];

  const candidates: string[] = [];
  const add = (candidate: string): void => {
    if (candidate && !candidates.includes(candidate)) candidates.push(candidate);
  };

  add(externalId);

  for (const rule of ONECLI_DERIVED_RULES) {
    if (!externalId.endsWith(rule.suffix)) continue;
    const stem = externalId.slice(0, -rule.suffix.length);
    if (!stem) continue;
    if (producesExternalId(stem, rule, externalId)) add(stem);
  }

  return candidates;
}

/**
 * Declarations that inject on the same host as another declaration, grouped by host. The gateway applies every
 * matching grant over rows it reads in no defined order, so two such grants resolve arbitrarily.
 */
export async function sharedHostSecrets(declarations: string[]): Promise<Array<{ host: string; secrets: string[] }>> {
  if (declarations.length < 2) return [];
  const first = await loadSecrets(false);
  let rows = first.secrets;
  if (first.fromCache && declarations.some((declaration) => findLastSecretRow(rows, declaration) === undefined)) {
    rows = (await loadSecrets(true)).secrets;
  }
  const byHost = new Map<string, Map<string, string>>();
  for (const declaration of declarations) {
    const row = findLastSecretRow(rows, declaration);
    const host = row?.hostPattern?.trim().toLowerCase();
    if (!row || !host) continue;
    const secrets = byHost.get(host) ?? new Map<string, string>();
    if (!secrets.has(row.id)) secrets.set(row.id, declaration);
    byHost.set(host, secrets);
  }
  return [...byHost]
    .filter(([, secrets]) => secrets.size > 1)
    .map(([host, secrets]) => ({ host, secrets: [...secrets.values()] }));
}

/**
 * The OneCLI secrets granting Slack USER-token access (the owner's DMs), withheld from sessions that are not
 * owner-safe (`isOwnerSafeSlackSession`). `explicitNames` is authoritative when given (case-insensitive
 * intersection); otherwise names containing both "slack" and "user", which excludes bot tokens. Returns names as
 * spelled in `secrets`.
 */
export function slackUserTokenSecrets(secrets: string[], explicitNames?: string[]): string[] {
  if (explicitNames && explicitNames.length > 0) {
    const wanted = new Set(explicitNames.map((n) => n.toLowerCase()));
    return secrets.filter((s) => wanted.has(s.toLowerCase()));
  }
  return secrets.filter((s) => {
    const lower = s.toLowerCase();
    return lower.includes('slack') && lower.includes('user');
  });
}

/**
 * Declared secrets injected into direct REST calls (not `mcp.*` hosts or `/mcp` paths), with the host they apply
 * to. Per-turn path, so it never blocks: reads the spawn cache and refreshes a stale one in the background; a cold
 * or failed cache yields [].
 */
export function gatewayRestHosts(declarations: string[]): Array<{ name: string; host: string }> {
  if (declarations.length === 0) return [];
  if (!secretsCache || Date.now() - secretsCache.at >= SECRETS_CACHE_TTL_MS) {
    void loadSecrets(false).catch(() => undefined);
  }
  // Cached rows are unvalidated; skip malformed ones rather than throw on the per-turn path.
  const secrets = (Array.isArray(secretsCache?.secrets) ? secretsCache.secrets : []).filter(
    (secret): secret is OnecliSecret =>
      typeof secret === 'object' && secret !== null && typeof secret.id === 'string' && typeof secret.name === 'string',
  );
  const byName = new Map(secrets.map((secret) => [secret.name, secret] as const));
  const byId = new Map(secrets.map((secret) => [secret.id, secret] as const));
  const out: Array<{ name: string; host: string }> = [];
  for (const decl of declarations) {
    const secret = isUuid(decl) ? byId.get(decl) : byName.get(decl);
    const host = typeof secret?.hostPattern === 'string' ? secret.hostPattern.trim() : '';
    if (!secret || !host) continue;
    const path = typeof secret.pathPattern === 'string' ? secret.pathPattern : '';
    if (/^mcp[.-]/i.test(host) || /(^|\/)mcp(\/|$)/i.test(path)) continue;
    out.push({ name: secret.name, host });
  }
  return out;
}

/** Exact Modal web-endpoint host shape (`<workspace>--<label>.modal.run`); matches `render_3d_modal.py`. */
const MODAL_ENDPOINT_HOST_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?--[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.modal\.run$/;
const MODAL_KEY_HEADER = 'modal-key';
const MODAL_SECRET_HEADER = 'modal-secret';

function toAsciiLowerCase(s: string): string {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

function globToAnchoredRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

function onecliSegmentMatches(segment: string, pattern: string): boolean {
  const star = pattern.indexOf('*');
  if (star < 0) return segment === pattern;
  const prefix = pattern.slice(0, star);
  const suffix = pattern.slice(star + 1);
  return segment.startsWith(prefix) && segment.endsWith(suffix) && segment.length >= prefix.length + suffix.length;
}

function onecliSegmentWildcardMatches(path: string, pattern: string): boolean {
  const pathSegs = path.split('/');
  const patSegs = pattern.split('/');
  if (
    patSegs.length > 1 &&
    patSegs[patSegs.length - 1] === '' &&
    pathSegs[pathSegs.length - 1] !== '' &&
    pathSegs.length + 1 === patSegs.length
  ) {
    pathSegs.push('');
  }
  const trailingWild = patSegs[patSegs.length - 1] === '*';
  const fixedPats = trailingWild ? patSegs.slice(0, -1) : patSegs;
  const lengthOk = trailingWild ? pathSegs.length >= fixedPats.length + 1 : pathSegs.length === patSegs.length;
  if (!lengthOk) return false;
  return fixedPats.every((pat, i) => onecliSegmentMatches(pathSegs[i], pat));
}

/** Exact port of OneCLI v2.16.0 `path_matches("/", pattern)` (no trimming). */
function onecliPathMatchesRoot(pathPattern: string | null | undefined): boolean {
  if (pathPattern == null || pathPattern === '') return true;
  if (pathPattern === '*') return true;
  if (pathPattern.length > 1 && pathPattern.slice(0, -1).includes('*')) {
    return onecliSegmentWildcardMatches('/', pathPattern);
  }
  if (pathPattern.endsWith('/*')) {
    const prefix = pathPattern.slice(0, -2);
    return '/' === prefix || ('/'.startsWith(prefix) && '/'[prefix.length] === '/');
  }
  if (pathPattern.endsWith('*')) {
    return '/'.startsWith(pathPattern.slice(0, -1));
  }
  return '/' === pathPattern;
}

function globMatchesHost(hostPattern: string, host: string): boolean {
  return globToAnchoredRegExp(hostPattern).test(host);
}

function isModalRawValueFormat(valueFormat: unknown): boolean {
  if (valueFormat == null) return true;
  if (typeof valueFormat !== 'string') return false;
  const trimmed = valueFormat.trim();
  return trimmed === '' || trimmed === '{value}';
}

export function resolveModalBlenderAllowedHost(agentIdentifier: string, folder?: string): Promise<string | undefined> {
  return withIdentityLock(agentIdentifier, () => resolveModalBlenderAllowedHostLocked(agentIdentifier, folder));
}

async function resolveModalBlenderAllowedHostLocked(
  agentIdentifier: string,
  folder?: string,
  knownAgentUuid?: string,
): Promise<string | undefined> {
  const logMeta = folder ? { folder, agentIdentifier } : { agentIdentifier };

  let effectiveIds: Set<string>;
  let rows: OnecliSecret[];
  try {
    const agentUuid = knownAgentUuid ?? (await resolveAgentUuid(agentIdentifier));
    const effective = await effectiveSecrets(agentUuid);
    effectiveIds = new Set<string>();
    for (const entry of effective) {
      if (!isUuid(entry.id)) {
        log.warn('Malformed effective OneCLI secret ID; omitting MODAL_BLENDER_ALLOWED_HOST', {
          ...logMeta,
          secretId: entry.id,
        });
        return undefined;
      }
      effectiveIds.add(entry.id);
    }
    if (effectiveIds.size < 2) return undefined;
    rows = (await loadSecrets(true)).secrets;
    // eslint-disable-next-line no-catch-all/no-catch-all -- fail closed on any vault read/parse error without blocking spawn
  } catch (err) {
    log.warn('Failed to resolve Modal Blender allowed host from OneCLI; omitting MODAL_BLENDER_ALLOWED_HOST', {
      ...logMeta,
      err,
    });
    return undefined;
  }

  const headerIdsByHost = new Map<string, Map<string, Set<string>>>();
  const invalidModalHosts = new Set<string>();
  const wildcardHostPatterns: string[] = [];
  const unknownHeaderHostPatterns: string[] = [];

  for (const id of effectiveIds) {
    const row = findSecretRowById(rows, id);
    if (!row || typeof row.id !== 'string' || !isUuid(row.id)) {
      log.warn('Effective OneCLI secret missing from vault metadata; omitting MODAL_BLENDER_ALLOWED_HOST', {
        ...logMeta,
        secretId: id,
      });
      return undefined;
    }
    if (row.pathPattern != null && typeof row.pathPattern !== 'string') {
      log.warn('Malformed pathPattern in OneCLI secret metadata; omitting MODAL_BLENDER_ALLOWED_HOST', {
        ...logMeta,
        secretId: row.id,
      });
      return undefined;
    }
    if (typeof row.hostPattern !== 'string' || row.hostPattern.trim() === '') {
      log.warn('Effective OneCLI secret missing hostPattern; omitting MODAL_BLENDER_ALLOWED_HOST', {
        ...logMeta,
        secretId: row.id,
      });
      return undefined;
    }
    const host = toAsciiLowerCase(row.hostPattern);
    if (!onecliPathMatchesRoot(row.pathPattern)) continue;
    const header =
      typeof row.injectionConfig?.headerName === 'string' && row.injectionConfig.headerName.trim() !== ''
        ? toAsciiLowerCase(row.injectionConfig.headerName)
        : '';
    if (!header) {
      unknownHeaderHostPatterns.push(host);
      continue;
    }
    if (header !== MODAL_KEY_HEADER && header !== MODAL_SECRET_HEADER) continue;
    if (MODAL_ENDPOINT_HOST_RE.test(host)) {
      if (!isModalRawValueFormat(row.injectionConfig?.valueFormat)) {
        invalidModalHosts.add(host);
        continue;
      }
      const byHeader = headerIdsByHost.get(host) ?? new Map<string, Set<string>>();
      const ids = byHeader.get(header) ?? new Set<string>();
      ids.add(row.id);
      byHeader.set(header, ids);
      headerIdsByHost.set(host, byHeader);
    } else if (host.includes('*')) {
      wildcardHostPatterns.push(host);
    }
  }

  if (headerIdsByHost.size === 0) return undefined;
  if (headerIdsByHost.size > 1) {
    log.warn('Conflicting Modal hosts in effective OneCLI secrets; omitting MODAL_BLENDER_ALLOWED_HOST', {
      ...logMeta,
      hosts: [...headerIdsByHost.keys()].sort(),
    });
    return undefined;
  }

  const [[host, byHeader]] = [...headerIdsByHost.entries()];
  if (invalidModalHosts.has(host)) {
    log.warn('Invalid or non-root Modal secret in effective OneCLI secrets; omitting MODAL_BLENDER_ALLOWED_HOST', {
      ...logMeta,
      host,
    });
    return undefined;
  }
  if (
    unknownHeaderHostPatterns.some(
      (pattern) => pattern === host || (pattern.includes('*') && globMatchesHost(pattern, host)),
    )
  ) {
    log.warn('Effective OneCLI secret matching Modal host missing headerName; omitting MODAL_BLENDER_ALLOWED_HOST', {
      ...logMeta,
      host,
    });
    return undefined;
  }
  const keyIds = byHeader.get(MODAL_KEY_HEADER);
  const secretIds = byHeader.get(MODAL_SECRET_HEADER);
  if (!keyIds?.size || !secretIds?.size) return undefined;
  if (keyIds.size > 1 || secretIds.size > 1) {
    log.warn('Ambiguous duplicate Modal secrets in effective OneCLI secrets; omitting MODAL_BLENDER_ALLOWED_HOST', {
      ...logMeta,
      host,
    });
    return undefined;
  }
  if (wildcardHostPatterns.some((pattern) => globMatchesHost(pattern, host))) {
    log.warn('Competing wildcard Modal secret in effective OneCLI secrets; omitting MODAL_BLENDER_ALLOWED_HOST', {
      ...logMeta,
      host,
    });
    return undefined;
  }
  return host;
}

export function __setSecretsCacheForTest(secrets: OnecliSecret[]): void {
  secretsCache = { at: Date.now(), secrets };
}

export function __resetCachesForTest(): void {
  identifierToUuid.clear();
  secretsCache = null;
  locks.clear();
  inFlightListings.clear();
}

export const __test = { isUuid, resolveAgentUuid };
