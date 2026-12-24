/**
 * The fleet's agy login. Every agy runs on one Google account kept for agy alone, by the owner's choice: the
 * host holds agy's own token file and each spawn gets a writable copy where agy reads it, so agy refreshes its tokens
 * itself. That is the one credential a container holds outside the OneCLI vault (docs/agy-login.md).
 */
import fs from 'fs';
import path from 'path';

import { DATA_DIR, REPO_ROOT } from '../config.js';
import { listMcpOAuthIntegrations, type McpOAuthIntegration } from '../db/mcp-oauth-integrations.js';
import { readEnvValue } from '../env-file.js';
import { log } from '../log.js';
import { readMcpOAuthBundle } from '../modules/mcp-oauth/store.js';
import type { Session } from '../types.js';

const agyLoginHome = (): string => path.join(DATA_DIR, 'agy-login');

export function agyLoginFile(): string {
  return path.join(agyLoginHome(), '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
}

function agyLoginCommand(): string {
  return `umask 077 && mkdir -p ${agyLoginHome()} && HOME=${agyLoginHome()} AGY_CLI_DISABLE_AUTO_UPDATE=true agy acp --login`;
}

/** How the retired `ncl integrations add-agy` recorded a grant; its main row is the one on agy's API host. */
const LEGACY_AGY_GRANT = {
  token_endpoint: 'https://oauth2.googleapis.com/token',
  redirect_uri: 'https://antigravity.google/oauth-callback',
  apiHost: 'daily-cloudcode-pa.googleapis.com',
} as const;

function isLegacyAgyRow(row: Pick<McpOAuthIntegration, 'token_endpoint' | 'redirect_uri'>): boolean {
  return row.token_endpoint === LEGACY_AGY_GRANT.token_endpoint && row.redirect_uri === LEGACY_AGY_GRANT.redirect_uri;
}

function loginDirs(file: string): string[] {
  const dirs = [path.dirname(file)];
  for (let i = 0; i < 2; i++) dirs.unshift(path.dirname(dirs[0]));
  return dirs;
}

const mode = (stat: fs.Stats): string => (stat.mode & 0o777).toString(8);

/** Never quotes the file: it holds live tokens. Refuses one another user could read, or reach to replace. */
export function readAgyLogin(file: string = agyLoginFile()): string {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) throw new Error(`no agy login at ${file}`);
  for (const dir of loginDirs(file)) {
    const dirStat = fs.lstatSync(dir);
    if (!dirStat.isDirectory()) throw new Error(`${dir} is not a directory`);
    if (dirStat.mode & 0o077) throw new Error(`${dir} is open to other users (mode ${mode(dirStat)}; needs 700)`);
  }
  if (!stat.isFile()) throw new Error(`${file} is not a regular file`);
  if (stat.mode & 0o077) throw new Error(`${file} is open to other users (mode ${mode(stat)}; needs 600)`);
  const text = fs.readFileSync(file, 'utf-8');
  let refreshToken: unknown;
  try {
    refreshToken = (JSON.parse(text) as { token?: { refresh_token?: unknown } } | null)?.token?.refresh_token;
  } catch {
    // Dropped, not wrapped: V8 quotes the text around the fault, which here is a live token.
    refreshToken = undefined;
  }
  if (typeof refreshToken !== 'string' || !refreshToken) throw new Error(`${file} holds no refresh token`);
  return text;
}

/** agy's own token file around a refresh token, with a spent access token so agy refreshes before its first call. */
export function agyLoginFileFor(refreshToken: string): string {
  return JSON.stringify({
    token: {
      access_token: 'seed-placeholder',
      token_type: 'Bearer',
      refresh_token: refreshToken,
      expiry: '1970-01-01T00:00:00Z',
    },
    auth_method: 'consumer',
    id_token_email: 'agent@example.invalid',
  });
}

/** Installs only where no login exists yet: a link fails on an existing file, so a re-login is never overwritten. */
function installAgyLogin(contents: string, file: string): void {
  for (const dir of loginDirs(file)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  }
  const temp = `${file}.${process.pid}.tmp`;
  fs.rmSync(temp, { force: true });
  fs.writeFileSync(temp, contents, { flag: 'wx', mode: 0o600 });
  try {
    fs.chmodSync(temp, 0o600);
    fs.linkSync(temp, file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    log.info('agy login not seeded: a login was installed meanwhile', { file });
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function sessionCopyDir(sessionId: string): string | null {
  return /^[A-Za-z0-9._-]+$/.test(sessionId) && sessionId !== '.' && sessionId !== '..'
    ? path.join(agyLoginHome(), 'sessions', sessionId)
    : null;
}

/**
 * Writes a session's copy of the login under the login's own private directory, never the session tree: only that
 * session's container binds it, and nothing that mounts, archives or moves session directories carries it.
 */
export function writeSessionAgyLogin(sessionId: string, login: string): string {
  const dir = sessionCopyDir(sessionId);
  if (dir === null) throw new Error(`refusing to use ${JSON.stringify(sessionId)} as a path segment`);
  for (const d of [agyLoginHome(), path.dirname(dir), dir]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    fs.chmodSync(d, 0o700);
  }
  const file = path.join(dir, 'antigravity-oauth-token');
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, login, { flag: 'wx', mode: 0o600 });
  return file;
}

/** Never throws: it runs in container exit handlers. The session's next spawn or the next boot replaces what is left. */
export function removeSessionAgyLogin(sessionId: string): void {
  const dir = sessionCopyDir(sessionId);
  if (dir === null) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    // eslint-disable-next-line no-catch-all/no-catch-all -- abort: only the removal ends here; the copy stays in the host's private directory
  } catch (err) {
    log.warn('Could not remove a session copy of the agy login', { sessionId, err });
  }
}

/** At boot, before anything spawns: a container that ended while the host was down left its copy behind. */
export function removeOrphanedAgyLogins(runningSessionIds: ReadonlySet<string>): void {
  let copies: string[];
  try {
    copies = fs.readdirSync(path.join(agyLoginHome(), 'sessions'));
    // eslint-disable-next-line no-catch-all/no-catch-all -- abort: only the clean-up ends here, never the boot
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT')
      log.warn('Could not list the copies of the agy login', { err });
    return;
  }
  for (const sessionId of copies) if (!runningSessionIds.has(sessionId)) removeSessionAgyLogin(sessionId);
}

/**
 * Seeds the login from the grant a host imported before agy logged itself in, so moving off it needs no new login.
 * With several imports, the one `NANOCLAW_AGY_FLEET_LOGIN` named serves; without that name they must agree.
 */
export async function seedAgyLoginFromLegacyGrant(
  file: string = agyLoginFile(),
  dataDir: string = DATA_DIR,
): Promise<boolean> {
  const tokens = new Map<string, string>();
  for (const row of await listMcpOAuthIntegrations()) {
    if (!isLegacyAgyRow(row) || row.host_pattern !== LEGACY_AGY_GRANT.apiHost) continue;
    const refreshToken = readMcpOAuthBundle(row.name, dataDir)?.refreshToken;
    if (refreshToken) tokens.set(row.name, refreshToken);
  }
  const fleetLogin = readEnvValue(REPO_ROOT, 'NANOCLAW_AGY_FLEET_LOGIN');
  let refreshToken: string | undefined;
  if (fleetLogin) {
    refreshToken = tokens.get(fleetLogin);
    if (refreshToken === undefined) {
      log.error('agy login not seeded: NANOCLAW_AGY_FLEET_LOGIN names no imported agy grant', { fleetLogin });
      return false;
    }
  } else {
    const distinct = new Set(tokens.values());
    if (distinct.size > 1) log.error('agy login not seeded: imported agy grants disagree', { grants: distinct.size });
    if (distinct.size !== 1) return false;
    refreshToken = [...distinct][0];
  }
  installAgyLogin(agyLoginFileFor(refreshToken), file);
  log.info('agy login seeded from the imported grant', { file });
  return true;
}

type AlertKind = 'missing' | 'refused';
/** The problem the owner was last paged about per kind, keyed with the login file's mtime so a fresh login re-arms it. */
const lastAlerts = new Map<AlertKind, string>();

function loginFileStamp(file: string): string {
  try {
    return String(fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 'absent');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code ?? 'unreadable';
  }
}

function alertOwner(kind: AlertKind, title: string, problem: string, file: string): void {
  const key = `${problem}|${loginFileStamp(file)}`;
  if (lastAlerts.get(kind) === key) return;
  lastAlerts.set(kind, key);
  const forget = (detail: unknown): void => {
    if (lastAlerts.get(kind) === key) lastAlerts.delete(kind);
    log.warn('agy login: could not alert the owner', { problem, detail });
  };
  // Dynamic: notify-owner imports the Slack adapter module, which registers the adapter as it loads.
  void import('../notify-owner.js')
    .then(({ notifyOwner }) =>
      notifyOwner({
        title,
        body:
          `${problem}\n\nLog in on the host with the account kept for agy, in a terminal:\n\`${agyLoginCommand()}\`\n` +
          'The next agy spawn copies the new login; a running agy container keeps its old copy until it restarts.',
      }),
    )
    .then((result) => {
      if (result.code !== 0) forget(result);
    })
    .catch(forget);
}

/** The login a spawn copies. Throws, after paging the owner once, when there is none to copy. */
export async function agyLoginForSpawn(file: string = agyLoginFile()): Promise<string> {
  if (!fs.existsSync(file)) {
    try {
      await seedAgyLoginFromLegacyGrant(file);
    } catch (err) {
      log.warn('agy login: could not seed from the imported grant', { err });
    }
  }
  try {
    const login = readAgyLogin(file);
    lastAlerts.delete('missing');
    return login;
  } catch (err) {
    const problem = err instanceof Error ? err.message : String(err);
    alertOwner('missing', 'agy login missing: every agy spawn is refused', problem, file);
    throw new Error(`agy refused to start: ${problem}; log in on the host with \`${agyLoginCommand()}\``, {
      cause: err,
    });
  }
}

/**
 * A container reports that Google refused the login it copied. Only a session this host spawned on agy can raise the
 * page, and nothing the container says reaches the log or the page.
 */
export async function handleProviderLoginRefused(content: Record<string, unknown>, session: Session): Promise<void> {
  const { containerSpawnProvider } = await import('../container-runner.js');
  if (content.provider !== 'agy' || containerSpawnProvider(session.id) !== 'agy') {
    log.warn('provider_login_refused: ignored — the session was not spawned on agy', { sessionId: session.id });
    return;
  }
  log.error('agy login refused by Google', { sessionId: session.id, agentGroupId: session.agent_group_id });
  alertOwner('refused', 'agy login refused: agy groups cannot answer', 'Google refused the agy login.', agyLoginFile());
}

export function _resetAgyLoginAlertsForTesting(): void {
  lastAlerts.clear();
}
