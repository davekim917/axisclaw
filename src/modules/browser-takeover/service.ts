// The owner signs in to a throwaway sidecar browser, never the agent's own: anything typed into the agent's browser
// is readable by the agent's code (eval, network capture). Only the resulting session state reaches the agent.
import { execFile } from 'child_process';
import { randomBytes } from 'crypto';
import { promisify } from 'util';

import { BROWSER_TAKEOVER_ORIGIN, EGRESS_LOCKDOWN } from '../../config.js';
import { containerIdentityFor } from '../../container-runner.js';
import { readContainerConfig } from '../../container-config.js';
import { CONTAINER_RUNTIME_BIN } from '../../container-runtime.js';
import { getAgentGroup } from '../../db/agent-groups.js';
import { plainNote } from '../../channels/neutralize-mentions.js';
import { replaceUntrustedFile } from '../../fs-safety.js';
import { log } from '../../log.js';
import { notifyOperators } from '../../operator-alert.js';
import { DASHBOARD_CONTAINER_PORT } from './bridge.js';
import { firebaseExportScript, parseFirebaseExport, withFirebaseAuth } from './indexed-db.js';
import type { FirebaseAuthExport, OriginEntry } from './indexed-db.js';
import { browserSsoHosts, refuseListedProvider } from './sso-hosts.js';
import { browserStateMount, PRIVATE_BROWSER_STATE_CONTAINER_PATH, privateBrowserStateMount } from './state-dir.js';

const execFileAsync = promisify(execFile);

export const LINK_TTL_MS = 30 * 60_000;
export const BINDING_TTL_MS = 2 * 60 * 60_000;
const SIDECAR_LIFETIME_S = Math.ceil((LINK_TTL_MS + BINDING_TTL_MS) / 1000);
const DOCKER_TIMEOUT_MS = 60_000;
const STATE_EXPORT_MAX_BYTES = 32 * 1024 * 1024;
const IDB_EXPORT_TIMEOUT_MS = 10_000;
// Caps the optional IndexedDB read against the 30s the in-container `ncl` client waits. Saving cookies is not capped,
// so a slow finish can still reply after that; `ncl check-request` then reads the reply.
const FINISH_BUDGET_MS = 25_000;
const MIN_EXPORT_MS = 1_000;
const MAX_REASON_CHARS = 200;
const SITE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// `new URL` keeps backticks, asterisks and quotes in a hostname, and this one is printed to the owner as their check.
const PRINTABLE_HOST_RE = /^(?:[a-z0-9._-]+|\[[0-9a-f:.]+\])$/;
const SIDECAR_STATE_PATH = '/tmp/takeover-state.json';
const SIDECAR_VIEWPORT = [430, 900] as const;

interface Sidecar {
  containerName: string;
  target: URL;
  site: string;
  workgroupKey: string;
  folder: string;
  /** Fixed when the owner is told: they approve what the DM and the page named, not what the file says at finish. */
  extraHosts: string[];
  dashboardToken: string;
  expiresAt: number;
}

const sidecars = new Map<string, Sidecar>();
const links = new Map<string, { sessionId: string; expiresAt: number }>();
const bindings = new Map<string, { sessionId: string; containerName: string; expiresAt: number }>();

const docker = (...args: string[]) =>
  execFileAsync(CONTAINER_RUNTIME_BIN, args, { timeout: DOCKER_TIMEOUT_MS, maxBuffer: STATE_EXPORT_MAX_BYTES });

function prune(now: number): void {
  for (const map of [links, bindings, sidecars] as Map<string, { expiresAt: number }>[]) {
    for (const [key, entry] of map) if (entry.expiresAt <= now) map.delete(key);
  }
}

/** Compare-and-delete: a caller that awaited in between must not remove a takeover started meanwhile. */
async function removeSidecar(sessionId: string, containerName: string): Promise<void> {
  if (sidecars.get(sessionId)?.containerName === containerName) {
    sidecars.delete(sessionId);
    for (const [key, l] of links) if (l.sessionId === sessionId) links.delete(key);
  }
  for (const [key, b] of bindings) if (b.containerName === containerName) bindings.delete(key);
  await docker('rm', '-f', containerName).catch(() => {
    log.warn('browser takeover: removing a sidecar failed; it exits when its lifetime ends', { containerName });
  });
}

interface StorageState {
  cookies?: Array<{ domain?: string }>;
  origins?: OriginEntry[];
}

/**
 * Keeps only what the browser would send to `target` and that origin's storage, plus the same for each host an owner
 * approved in `extraHosts`. Everything else the sign-in left behind, above all an identity provider's session nobody
 * approved, would hand the agent every app behind that SSO.
 */
function sameOrigin(origin: string | undefined, expected: string): boolean {
  try {
    return new URL(origin ?? '').origin === expected;
  } catch {
    return false;
  }
}

function withoutIndexedDb({ indexedDB: _dropped, ...entry }: OriginEntry): OriginEntry {
  return entry;
}

function stateForTarget(state: StorageState, target: URL, extraHosts: readonly string[]): StorageState {
  const hosts = [target.hostname, ...extraHosts];
  const origins = new Set([target.origin, ...extraHosts.map((host) => `https://${host}`)]);
  // A server-set Domain cookie exports with a leading dot. A bare domain is matched as host-only, which can only drop a
  // cookie the export also writes bare (seen for a script-set one), never hand over one the browser would not send.
  const sentTo = (domain = '') => {
    const d = domain.toLowerCase();
    return hosts.some((host) => (d.startsWith('.') ? host === d.slice(1) || host.endsWith(d) : host === d));
  };
  const keptOrigin = (origin = '') => {
    try {
      return origins.has(new URL(origin).origin);
    } catch {
      return false;
    }
  };
  return {
    cookies: (state.cookies ?? []).filter((c) => sentTo(c.domain)),
    origins: (state.origins ?? [])
      .filter((o) => keptOrigin(o.origin))
      .map((o) => (sameOrigin(o.origin, target.origin) ? o : withoutIndexedDb(o))),
  };
}

// Sign-in pages (Google, reCAPTCHA) refuse a browser that reports itself automated: headless Chromium sends a
// "HeadlessChrome" user agent and sets navigator.webdriver. agent-browser reads these settings only from the
// environment its daemon starts in, so they go on the container, not on an exec.
async function humanBrowserEnv(image: string): Promise<string[]> {
  const { stdout } = await docker('run', '--rm', '--entrypoint', 'chromium', image, '--version');
  const major = /\b(\d+)\.\d+\.\d+/.exec(stdout)?.[1];
  const env = ['-e', 'AGENT_BROWSER_ARGS=--disable-blink-features=AutomationControlled'];
  if (major) {
    env.push(
      '-e',
      `AGENT_BROWSER_USER_AGENT=Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
    );
  }
  return env;
}

/** `sleep` bounds the sidecar's life, so it exits even after a host restart forgets it. */
async function startSidecar(agentContainer: string, url: string): Promise<{ containerName: string; token: string }> {
  const { stdout: image } = await docker('inspect', '--format', '{{.Image}}', agentContainer);
  const containerName = `nanoclaw-browser-takeover-${randomBytes(6).toString('hex')}`;
  await docker(
    'run',
    '-d',
    '--rm',
    '--name',
    containerName,
    '--label',
    'nanoclaw.browser-takeover=1',
    '--memory',
    '1g',
    ...(await humanBrowserEnv(image.trim())),
    '--entrypoint',
    'sleep',
    image.trim(),
    String(SIDECAR_LIFETIME_S),
  );
  try {
    await docker('exec', containerName, 'agent-browser', 'open', url);
    // The owner is usually on a phone; a phone-width page stays legible in the viewer.
    await docker(
      'exec',
      containerName,
      'agent-browser',
      'set',
      'viewport',
      String(SIDECAR_VIEWPORT[0]),
      String(SIDECAR_VIEWPORT[1]),
    );
    const { stdout } = await docker(
      'exec',
      containerName,
      'agent-browser',
      'dashboard',
      'start',
      '--port',
      String(DASHBOARD_CONTAINER_PORT),
      '--allowed-origins',
      BROWSER_TAKEOVER_ORIGIN,
    );
    const token = /#dashboard-access-token=([A-Za-z0-9_-]+)/.exec(stdout)?.[1];
    if (!token) throw new Error('agent-browser dashboard started but printed no access URL.');
    return { containerName, token };
  } catch (err) {
    await docker('rm', '-f', containerName).catch(() => {});
    throw err;
  }
}

function handedOver(host: string, extraHosts: readonly string[], agentName: string): string {
  if (extraHosts.length === 0) return `only its session for ${host} is handed over.`;
  return (
    `${agentName} alone gets its session for ${host} and your sign-in at ${extraHosts.join(', ')}. ` +
    `That sign-in can open other apps that use it, not only ${host}.`
  );
}

/** Printed after the disclosure and labelled, so an agent's note cannot pass for what the host says is handed over. */
function agentNote(reason: string): string {
  return reason ? `\nThe agent's own note, unchecked: ${reason}` : '';
}

/** A container spawned before this group's `browserSso` entry has no such mount, and would never see the login. */
async function assertPrivateStateMounted(agentContainer: string): Promise<void> {
  const { stdout } = await docker(
    'inspect',
    '--format',
    '{{range .Mounts}}{{println .Destination}}{{end}}',
    agentContainer,
  );
  if (!stdout.split('\n').includes(PRIVATE_BROWSER_STATE_CONTAINER_PATH)) {
    throw new Error("This container predates the group's browserSso entry. Restart it, then ask again.");
  }
}

export interface TakeoverRequest {
  sessionId: string;
  agentGroupId: string;
  url: string;
  site: string;
  reason?: string;
}

export async function startBrowserTakeover(input: TakeoverRequest): Promise<{ expiresAt: string }> {
  if (!BROWSER_TAKEOVER_ORIGIN) {
    throw new Error('Browser takeover is not configured on this host (BROWSER_TAKEOVER_ORIGIN is unset).');
  }
  // The sidecar has no route through the gateway, and its first request goes to an agent-chosen URL.
  if (EGRESS_LOCKDOWN) throw new Error('Browser takeover is unavailable while egress lockdown is on.');
  if (!SITE_RE.test(input.site))
    throw new Error('--site must be a short name like "amplitude" (letters, digits, . _ -).');
  let url: URL;
  try {
    url = new URL(input.url);
  } catch (err) {
    throw new Error('--url must be an absolute http(s) URL.', { cause: err });
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('--url must be an absolute http(s) URL.');
  if (!PRINTABLE_HOST_RE.test(url.hostname)) throw new Error('--url must name a plain host.');
  const agentContainer = containerIdentityFor(input.sessionId)?.containerName;
  if (!agentContainer) throw new Error('This session has no running container.');
  const group = await getAgentGroup(input.agentGroupId);
  if (!group) throw new Error('Agent group not found.');
  const containerConfig = readContainerConfig(group.folder);
  const extraHosts = browserSsoHosts(containerConfig, input.site);
  refuseListedProvider(containerConfig, extraHosts, url.hostname);
  if (extraHosts.length > 0) await assertPrivateStateMounted(agentContainer);

  const previous = sidecars.get(input.sessionId);
  if (previous) await removeSidecar(input.sessionId, previous.containerName);
  const { containerName, token } = await startSidecar(agentContainer, url.href);
  const superseded = sidecars.get(input.sessionId);
  if (superseded) await removeSidecar(input.sessionId, superseded.containerName);
  const now = Date.now();
  prune(now);
  sidecars.set(input.sessionId, {
    containerName,
    target: url,
    site: input.site,
    workgroupKey: group.workgroup_id ?? group.folder,
    folder: group.folder,
    extraHosts,
    dashboardToken: token,
    expiresAt: now + LINK_TTL_MS + BINDING_TTL_MS,
  });
  const linkToken = randomBytes(24).toString('base64url');
  links.set(linkToken, { sessionId: input.sessionId, expiresAt: now + LINK_TTL_MS });

  const reason = plainNote(input.reason ?? '', MAX_REASON_CHARS);
  const reached = await notifyOperators(
    `${group.name} needs you to sign in to ${url.host}\n` +
      `${BROWSER_TAKEOVER_ORIGIN}/t/${linkToken}\n` +
      `The link opens once and expires in ${LINK_TTL_MS / 60_000} minutes. You sign in to a separate browser the agent ` +
      `cannot see; ${handedOver(url.hostname, extraHosts, group.name)} Tell the agent in its conversation when you ` +
      `are done.${agentNote(reason)}`,
    { event: 'browser-takeover', agentGroupId: input.agentGroupId },
  );
  if (!reached) {
    await removeSidecar(input.sessionId, containerName);
    throw new Error('No owner or global admin could be reached by DM, so no takeover link was sent.');
  }
  return { expiresAt: new Date(now + LINK_TTL_MS).toISOString() };
}

type FirebaseAuthOutcome = { carried: true } | { skipped: string };

async function exportFirebaseAuth(containerName: string, target: URL, deadline: number): Promise<FirebaseAuthExport> {
  const budget = Math.min(IDB_EXPORT_TIMEOUT_MS, deadline - Date.now());
  if (budget < MIN_EXPORT_MS)
    return { skipped: 'saving the cookies left no time to read it before the request deadline' };
  try {
    const { stdout } = await execFileAsync(
      CONTAINER_RUNTIME_BIN,
      ['exec', containerName, 'agent-browser', '--json', 'eval', firebaseExportScript(target)],
      { timeout: budget, maxBuffer: STATE_EXPORT_MAX_BYTES },
    );
    return parseFirebaseExport(stdout, target);
  } catch {
    // The error text can quote what the page returned, which is a live login.
    return { skipped: 'reading it in the sign-in browser failed or timed out' };
  }
}

async function collectSidecarState(
  containerName: string,
  target: URL,
  extraHosts: readonly string[],
  deadline: number,
): Promise<{ state: StorageState; firebaseAuth?: FirebaseAuthOutcome }> {
  await docker('exec', containerName, 'agent-browser', 'state', 'save', SIDECAR_STATE_PATH);
  const { stdout } = await docker('exec', containerName, 'cat', SIDECAR_STATE_PATH);
  const saved = JSON.parse(stdout) as StorageState;
  const idb = await exportFirebaseAuth(containerName, target, deadline);
  if ('absent' in idb) return { state: stateForTarget(saved, target, extraHosts) };
  if ('skipped' in idb) return { state: stateForTarget(saved, target, extraHosts), firebaseAuth: idb };
  const origins = withFirebaseAuth(saved.origins ?? [], target, idb.database);
  return { state: stateForTarget({ ...saved, origins }, target, extraHosts), firebaseAuth: { carried: true } };
}

export interface FinishedTakeover {
  path: string;
  url: string;
  privateToAgent?: true;
  firebaseAuth?: FirebaseAuthOutcome;
}

export async function finishBrowserTakeover(sessionId: string): Promise<FinishedTakeover> {
  prune(Date.now());
  const sidecar = sidecars.get(sessionId);
  if (!sidecar)
    throw new Error('No takeover is open for this session (none started, it expired, or the host restarted).');
  const deadline = Date.now() + FINISH_BUDGET_MS;
  try {
    const { state, firebaseAuth } = await collectSidecarState(
      sidecar.containerName,
      sidecar.target,
      sidecar.extraHosts,
      deadline,
    );
    if (state.cookies?.length === 0 && state.origins?.length === 0) {
      const firebase =
        firebaseAuth && 'skipped' in firebaseAuth ? ` Its Firebase sign-in was not read: ${firebaseAuth.skipped}.` : '';
      throw new Error(
        `The sign-in left no session for ${sidecar.target.host}; start a new takeover with the app's own URL.${firebase}`,
      );
    }
    const widened = sidecar.extraHosts.length > 0;
    const mount = widened ? privateBrowserStateMount(sidecar.folder) : browserStateMount(sidecar.workgroupKey);
    if (!mount) {
      throw new Error(
        widened
          ? `Group "${sidecar.folder}" has no private browser-state directory.`
          : `Workgroup "${sidecar.workgroupKey}" has no browser-state directory.`,
      );
    }
    replaceUntrustedFile(mount.hostPath, `${sidecar.site}.json`, JSON.stringify(state), 0o600);
    return {
      path: `${mount.containerPath}/${sidecar.site}.json`,
      url: sidecar.target.href,
      ...(widened ? { privateToAgent: true as const } : {}),
      ...(firebaseAuth ? { firebaseAuth } : {}),
    };
  } finally {
    // Not awaited: the reply has to reach the agent before its client's deadline, and removal reports nothing.
    void removeSidecar(sessionId, sidecar.containerName);
  }
}

export function describeTakeoverLink(linkToken: string): { host: string; extraHosts: string[] } | null {
  const link = links.get(linkToken);
  const sidecar = link && sidecars.get(link.sessionId);
  if (!link || !sidecar || link.expiresAt <= Date.now()) return null;
  return { host: sidecar.target.hostname, extraHosts: sidecar.extraHosts };
}

export function consumeTakeoverLink(linkToken: string): { bindingId: string; maxAgeSeconds: number } | null {
  const now = Date.now();
  const link = links.get(linkToken);
  links.delete(linkToken);
  const sidecar = link && sidecars.get(link.sessionId);
  if (!link || !sidecar || link.expiresAt <= now) return null;
  prune(now);
  const bindingId = randomBytes(24).toString('base64url');
  bindings.set(bindingId, {
    sessionId: link.sessionId,
    containerName: sidecar.containerName,
    expiresAt: now + BINDING_TTL_MS,
  });
  return { bindingId, maxAgeSeconds: BINDING_TTL_MS / 1000 };
}

export function resolveTakeoverBinding(bindingId: string): { containerName: string; dashboardToken: string } | null {
  const binding = bindings.get(bindingId);
  if (!binding) return null;
  const sidecar = sidecars.get(binding.sessionId);
  if (binding.expiresAt <= Date.now() || sidecar?.containerName !== binding.containerName) {
    bindings.delete(bindingId);
    return null;
  }
  return { containerName: sidecar.containerName, dashboardToken: sidecar.dashboardToken };
}
