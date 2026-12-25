import fs from 'fs';
import path from 'path';

import { DATA_DIR, GROUPS_DIR } from './config.js';
import { writeFileAtomic } from './fs-safety.js';
import { containerRunsAsHostUser, prepareGroupSecretDir } from './github-token-file.js';
import { log } from './log.js';

const POSTGRES_PREFIX = 'RENDER_PG_URL_';
const PREFIXES = [POSTGRES_PREFIX, 'RENDER_REDIS_URL_'];
const PGPASS_CONTAINER_DIR = '/run/nanoclaw/pgpass';

const envToken = (folder: string): string => folder.toUpperCase().replace(/-/g, '_');

const startsWithToken = (text: string, token: string): boolean => text === token || text.startsWith(`${token}_`);

function groupFolders(): string[] {
  if (!fs.existsSync(GROUPS_DIR)) return [];
  return fs
    .readdirSync(GROUPS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

export function folderDbEnvNames(folder: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const token = envToken(folder);
  const longerTokens = groupFolders()
    .map(envToken)
    .filter((other) => other !== token && startsWithToken(other, token));
  return Object.keys(env)
    .filter((name) => {
      const prefix = PREFIXES.find((p) => name.startsWith(p));
      if (!env[name] || !prefix) return false;
      const tail = name.slice(prefix.length);
      return startsWithToken(tail, token) && !longerTokens.some((other) => startsWithToken(tail, other));
    })
    .sort();
}

/** `scheme://user:password@host[:port]` for one server, in characters that a password file takes as they are. */
const POSTGRES_LOGIN_RE =
  /^(postgres(?:ql)?:\/\/)([^:@/?#%\\]+):([^:@/?#%\\]+)@([^:,@/?#%[\]\\]+)(?::(\d+))?(?=[/?#]|$)/;

/** Options of a URL that send the client to another server or name another login than the ones in front. */
const LOGIN_OPTIONS = ['host', 'hostaddr', 'port', 'user', 'password', 'passfile', 'service'];

function postgresLogin(name: string, env: NodeJS.ProcessEnv, hostUid?: number): RegExpExecArray | null {
  if (!name.startsWith(POSTGRES_PREFIX) || !containerRunsAsHostUser(hostUid)) return null;
  const url = env[name] as string;
  const options = new URLSearchParams(url.split('?').slice(1).join('?'));
  return LOGIN_OPTIONS.some((option) => options.has(option)) ? null : POSTGRES_LOGIN_RE.exec(url);
}

/** Whether a container of this folder finds a Postgres password in `$PGPASSFILE` instead of the URL. */
export function hasPostgresPasswordFile(folder: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return folderDbEnvNames(folder, env).some((name) => postgresLogin(name, env) !== null);
}

/**
 * The database variables of a container. A Postgres password stays out of them, because `env` prints it into the
 * agent's transcript; the client finds it in the mounted file, which it accepts only when no one else can read it.
 */
export function planFolderDbEnv(opts: {
  agentGroupId: string;
  folder: string;
  env?: NodeJS.ProcessEnv;
  dataDir?: string;
  hostUid?: number;
}): { envArgs: string[]; mount?: { hostPath: string; containerPath: string; readonly: true } } {
  const { agentGroupId, folder, env = process.env, dataDir = DATA_DIR, hostUid } = opts;
  const logins: string[] = [];
  const envArgs = folderDbEnvNames(folder, env).flatMap((name) => {
    const value = env[name] as string;
    const login = postgresLogin(name, env, hostUid);
    if (!login) {
      if (name.startsWith(POSTGRES_PREFIX) && /:\/\/[^/?#]*:[^/?#]*@/.test(value))
        log.warn('A database URL keeps its password in the environment', { name, agentGroupId });
      return ['-e', `${name}=${value}`];
    }
    const [whole, scheme, user, password, host, port] = login;
    // Any database of the server, since agents switch to another one by its name.
    logins.push([host, port ?? '5432', '*', user, password].join(':'));
    return ['-e', `${name}=${scheme}${user}@${host}${port ? `:${port}` : ''}${value.slice(whole.length)}`];
  });
  const dir = prepareGroupSecretDir('pgpass', agentGroupId, dataDir);
  if (!logins.length) {
    fs.rmSync(path.join(dir, 'pgpass'), { force: true });
    return { envArgs };
  }
  // Other containers of the group read the file meanwhile. Their mount is the folder, so they see the new one.
  writeFileAtomic(path.join(dir, 'pgpass'), `${logins.join('\n')}\n`, { mode: 0o600 });
  return {
    mount: { hostPath: dir, containerPath: PGPASS_CONTAINER_DIR, readonly: true },
    envArgs: [...envArgs, '-e', `PGPASSFILE=${PGPASS_CONTAINER_DIR}/pgpass`],
  };
}
