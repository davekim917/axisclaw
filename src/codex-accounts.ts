/**
 * The Codex logins containers run on, and which of them a container recently found at their quota wall, so the next
 * spawn starts on an account that still has room instead of paying a second app-server start to rediscover the wall.
 *
 * Containers share one `auth.json` per login, through links into a mounted credential directory,
 * and never holds a copy: a refresh rotates the refresh token, so a copy refreshed anywhere signs out every other
 * holder of the same login. A host session's login (`~/.codex`, `~/.codex-secondary`, …) never reaches a container.
 *
 * The marks are in memory on purpose: each is a hint that lasts until the reported reset (or an hour), a wrong or
 * lost one costs a single in-container rotation, and a host restart forgetting it is the same as the hint expiring.
 */
import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  isReservedCodexCredential,
  WORKGROUP_CODEX_HOME_PREFIX,
} from '../container/skills/pr-review-loop/scripts/codex-home-guard.mjs';
import { CONTAINER_RUNTIME_BIN } from './container-runtime.js';
import { getCodexLoginBinding, saveCodexLoginBindings } from './db/codex-login-bindings.js';
import { acquireFileLock, FileLockBusyError, type FileLockHandle } from './file-lock.js';
import { removeUntrustedPathEntry } from './fs-safety.js';
import { log } from './log.js';

/** The `excludePlugins` entry that withholds the peer Codex login, and the `codex` plugin when one is installed. */
export const CODEX_LOGIN_EXCLUSION = 'codex';

const SHARED_CODEX_LOGIN_SLOTS = ['primary', 'secondary'] as const;
export const WORKGROUP_CODEX_RING = 'ring.json';
const WORKGROUP_CODEX_ID = /^[a-z][a-z0-9-]*$/;

/** The host session homes this install runs Codex on; any other `~/.codex*` directory is protected too. */
const HOST_SESSION_LOGIN_HOMES = ['.codex', '.codex-secondary', '.codex-host-secondary'] as const;

/**
 * A login home's `credential/` holds its `auth.json` alone, and the home's own `auth.json` links into it, so a
 * container gets a directory it can rename a refreshed token into without reaching the rest of the home.
 */
const CODEX_LOGIN_CREDENTIAL_DIR = 'credential';
const CODEX_LOGIN_LINK_TARGET = path.join(CODEX_LOGIN_CREDENTIAL_DIR, 'auth.json');

/** A re-login's new `auth.json`, validated, then renamed over `credential/auth.json`; a leftover one is an unfinished install. */
const CODEX_LOGIN_STAGED = '.auth.json.install';

/**
 * Host-owned (the home is never mounted). A spawn holds it shared from its checks until its container is listed
 * running, so a re-login's drain sees it; a migration and a re-login hold it exclusive.
 */
const CODEX_LOGIN_LEASE = '.maintenance.lock';

/** Host-owned: a fresh id per sign-in, written by every install, so a quota mark or login id outlives no re-login. */
const CODEX_LOGIN_GENERATION = '.login-generation';

/** The files of a login a container Codex home links to; `auth.lock` serializes refresh commits across containers. */
const CODEX_LOGIN_LINKED_FILES = ['auth.json', 'auth.lock'] as const;

/** Where every login's credential directory is mounted; each container Codex home links into one. */
const CODEX_LOGIN_MOUNT_ROOT = '/home/node/.codex-logins';

/** Far beyond any real `auth.json`: a larger file is refused unread. */
const CODEX_LOGIN_MAX_BYTES = 1024 * 1024;

export interface CodexAccount {
  /** Host Codex home of the login; the mark key. */
  hostHome: string;
  /** The CODEX_HOME a container runs this login under. */
  containerPath: string;
  /** Where the login's credential directory is mounted in the container. */
  loginMountPath: string;
}

export function codexAccountAt(hostHome: string, index: number): CodexAccount {
  return {
    hostHome,
    containerPath: index === 0 ? '/home/node/.codex' : `/home/node/.codex-fallback-${index}`,
    loginMountPath: `${CODEX_LOGIN_MOUNT_ROOT}/${index + 1}`,
  };
}

export function workgroupCodexAccount(workgroupId: string, homedir = os.homedir()): CodexAccount | undefined {
  if (!WORKGROUP_CODEX_ID.test(workgroupId)) return undefined;
  return codexAccountAt(path.resolve(homedir, WORKGROUP_CODEX_HOME_PREFIX + workgroupId), 0);
}

function workgroupOfCodexHome(name: string): string | undefined {
  if (!name.startsWith(WORKGROUP_CODEX_HOME_PREFIX)) return undefined;
  const id = name.slice(WORKGROUP_CODEX_HOME_PREFIX.length);
  return WORKGROUP_CODEX_ID.test(id) ? id : undefined;
}

export function isWorkgroupCodexLogin(home: string): boolean {
  return path.basename(home).startsWith(WORKGROUP_CODEX_HOME_PREFIX);
}

/** The workgroup's login, when enabled, followed by its ordered subset of the shared logins. */
export function codexAccountRing(homedir = os.homedir(), workgroupId = ''): CodexAccount[] {
  const shared = SHARED_CODEX_LOGIN_SLOTS.map((slot, index) =>
    codexAccountAt(path.resolve(homedir, `.codex-containers-${slot}`), index),
  );
  const scoped = workgroupCodexAccount(workgroupId, homedir);
  if (!scoped) return shared;
  const file = path.join(scoped.hostHome, WORKGROUP_CODEX_RING);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return shared;
  const refuse = refuser(scoped.hostHome);
  const fix = `set ${file} to {} or {"sharedFallbacks":[...]} with an ordered subset of "primary", "secondary"`;
  if (!stat.isFile() || stat.size > CODEX_LOGIN_MAX_BYTES) throw refuse(`${file} is not a regular config file`, fix);
  const raw = fs.readFileSync(file, 'utf8');
  let config: unknown;
  try {
    config = JSON.parse(raw);
  } catch {
    throw refuse(`${file} is not valid JSON`, fix);
  }
  if (
    config === null ||
    typeof config !== 'object' ||
    Array.isArray(config) ||
    Object.keys(config).some((key) => key !== 'sharedFallbacks')
  ) {
    throw refuse(`${file} has invalid config keys`, fix);
  }
  const slots = 'sharedFallbacks' in config ? config.sharedFallbacks : SHARED_CODEX_LOGIN_SLOTS;
  if (
    !Array.isArray(slots) ||
    slots.some((slot) => !SHARED_CODEX_LOGIN_SLOTS.includes(slot)) ||
    slots.length !== new Set(slots).size
  ) {
    throw refuse(`${file} has invalid or duplicate shared slots`, fix);
  }
  return [
    scoped,
    ...slots.map((slot, index) => codexAccountAt(shared[SHARED_CODEX_LOGIN_SLOTS.indexOf(slot)].hostHome, index + 1)),
  ];
}

/** Under the login's exclusive lease. A concurrent policy creation wins unless replacement was requested. */
export function writeCodexWorkgroupRing(account: CodexAccount, workgroupOnly: boolean, replace: boolean): void {
  const file = path.join(account.hostHome, WORKGROUP_CODEX_RING);
  const staged = path.join(account.hostHome, `.ring-${crypto.randomUUID()}`);
  const fd = fs.openSync(staged, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(workgroupOnly ? { sharedFallbacks: [] } : {}) + '\n');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (replace) fs.renameSync(staged, file);
    else {
      try {
        fs.linkSync(staged, file);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
    }
  } finally {
    fs.rmSync(staged, { force: true });
  }
  fsyncDirectory(account.hostHome);
}

function realOrResolved(p: string): string {
  try {
    return fs.realpathSync(p);
    // eslint-disable-next-line no-catch-all/no-catch-all -- a path that does not resolve is compared as written
  } catch {
    return path.resolve(p);
  }
}

/** Metadata errors that mean "nothing to inspect here" for one inventory entry, never a reason to fail every spawn. */
const UNINSPECTABLE = new Set(['ENOTDIR', 'ELOOP', 'EACCES', 'EPERM', 'ENAMETOOLONG']);

function lstatOrNone(p: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(p, { throwIfNoEntry: false });
  } catch (err) {
    if (UNINSPECTABLE.has((err as NodeJS.ErrnoException).code ?? '')) return undefined;
    throw err;
  }
}

function statOrNone(p: string): fs.Stats | undefined {
  try {
    return fs.statSync(p, { throwIfNoEntry: false });
  } catch (err) {
    if (UNINSPECTABLE.has((err as NodeJS.ErrnoException).code ?? '')) return undefined;
    throw err;
  }
}

function within(candidate: string, root: string): boolean {
  return candidate === root || root === path.sep || candidate.startsWith(root + path.sep);
}

function readSmallText(file: string): string | null {
  const stat = statOrNone(file);
  if (!stat?.isFile() || stat.size > CODEX_LOGIN_MAX_BYTES) return null;
  try {
    return fs.readFileSync(file, 'utf8');
    // eslint-disable-next-line no-catch-all/no-catch-all -- an unreadable unit or environment file names no home
  } catch {
    return null;
  }
}

/** The unit and environment files that can set a host `CODEX_HOME`; linked unit files followed, two levels deep. */
function codexHomeConfigFiles(homedir: string): string[] {
  const files: string[] = [];
  const scan = (dir: string, depth: number, suffix: RegExp): void => {
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
      // eslint-disable-next-line no-catch-all/no-catch-all -- an absent or unreadable unit directory names no home
    } catch {
      return;
    }
    for (const name of entries) {
      const full = path.join(dir, name);
      const stat = statOrNone(full);
      if (stat?.isDirectory() && !lstatOrNone(full)?.isSymbolicLink() && depth < 2) scan(full, depth + 1, suffix);
      else if (stat?.isFile() && suffix.test(name)) files.push(full);
    }
  };
  const units = /\.(service|conf)$/;
  for (const dir of ['/etc/systemd/system', '/run/systemd/system', '/etc/systemd/user']) scan(dir, 0, units);
  scan(path.join(homedir, '.config', 'systemd', 'user'), 0, units);
  scan(path.join(homedir, '.config', 'environment.d'), 0, /\.conf$/);
  return files;
}

/**
 * Advice only, never an input to enforcement: each `CODEX_HOME=` in a unit, an environment.d file or this process's
 * environment whose text does not begin with a listed home (`hostSessionHomes` or a container login home), by file
 * and 1-based line number only: the line can carry other secrets. Such a home gets no mount or duplicate-login
 * protection; the fix is to move it under a `~/.codex*` name.
 */
interface CodexHomeSetting {
  source: string;
  line: number | null;
  reserved?: true;
}

export function unlistedCodexHomeSettings(
  homedir: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): CodexHomeSetting[] {
  const listed = [...hostSessionHomes(homedir), ...containerLoginHomes(homedir)];
  const inspect = (value: string | undefined, source: string, line: number | null): CodexHomeSetting | null => {
    if (!value) return { source, line };
    const home = value.replace(/^(?:~|%h|\$HOME|\$\{HOME\})(?=\/)/, homedir);
    const resolved = realOrResolved(home);
    try {
      if (isReservedCodexCredential(home)) return { source, line, reserved: true };
    } catch {
      return { source, line };
    }
    return listed.some((listedHome) => within(home, listedHome) || within(resolved, listedHome))
      ? null
      : { source, line };
  };
  const found: CodexHomeSetting[] = [];
  for (const file of codexHomeConfigFiles(homedir)) {
    for (const [index, line] of (readSmallText(file) ?? '').split('\n').entries()) {
      let at = line.indexOf('CODEX_HOME=');
      while (at >= 0) {
        const raw = line.slice(at + 'CODEX_HOME='.length);
        const preceding = line[at - 1];
        const quoted = /^"([^"]+)"|^'([^']+)'/.exec(raw);
        const value =
          quoted?.[1] ??
          quoted?.[2] ??
          (preceding === '"' || preceding === "'" ? raw.split(preceding, 1)[0] : /^[^"'\s;:)]+/.exec(raw)?.[0]);
        const setting = inspect(value, file, index + 1);
        if (setting) found.push(setting);
        at = line.indexOf('CODEX_HOME=', at + 1);
      }
    }
  }
  if (env.CODEX_HOME) {
    const setting = inspect(env.CODEX_HOME, 'host process environment (CODEX_HOME)', null);
    if (setting) found.push(setting);
  }
  return found;
}

/**
 * Logs each `unlistedCodexHomeSettings` entry; call it once `.env` is in the environment. Advice: a failure to scan
 * is logged, never thrown.
 */
export function warnUnlistedCodexHomes(homedir: string = os.homedir(), env: NodeJS.ProcessEnv = process.env): void {
  let settings: CodexHomeSetting[];
  try {
    settings = unlistedCodexHomeSettings(homedir, env);
    // eslint-disable-next-line no-catch-all/no-catch-all -- advice must never fail the boot that asked for it
  } catch (err) {
    log.warn('Could not scan for a CODEX_HOME outside the host Codex home list', { err });
    return;
  }
  for (const setting of settings) {
    if (setting.reserved) {
      log.warn('Host CODEX_HOME points at a container-only workgroup login', {
        source: setting.source,
        line: setting.line,
        fix: 'select a host Codex home',
      });
      continue;
    }
    log.warn('A CODEX_HOME outside the host Codex home list: no container mount or duplicate-login check covers it', {
      ...setting,
      fix: 'move that login to a ~/.codex* home',
    });
  }
}

function codexHomeNames(homedir: string): string[] {
  try {
    return fs.readdirSync(homedir).filter((name) => name.startsWith('.codex'));
    // eslint-disable-next-line no-catch-all/no-catch-all -- an unreadable home still has its fixed homes to protect
  } catch {
    return [];
  }
}

function containerLoginHomes(homedir: string): string[] {
  return [
    ...codexAccountRing(homedir).map(({ hostHome }) => hostHome),
    ...codexHomeNames(homedir)
      .filter(isWorkgroupCodexLogin)
      .map((name) => path.resolve(homedir, name)),
  ];
}

/** Host login inventory for refresh tracking and duplicate sign-in checks. */
export function hostSessionHomes(homedir = os.homedir()): string[] {
  const shared = new Set(codexAccountRing(homedir).map(({ hostHome }) => hostHome));
  const discovered = codexHomeNames(homedir)
    .filter((name) => !isWorkgroupCodexLogin(name))
    .map((name) => path.resolve(homedir, name))
    .filter((home) => statOrNone(home)?.isDirectory() === true);
  const fixed = HOST_SESSION_LOGIN_HOMES.map((name) => path.resolve(homedir, name));
  return [...new Set([...fixed, ...discovered])].filter((home) => !shared.has(home));
}

/** The paths no container may reach: each host session home and its `auth.json` target, and the container login homes. */
function protectedCodexPaths(homedir: string): string[] {
  const paths = new Set<string>();
  for (const home of hostSessionHomes(homedir)) {
    paths.add(realOrResolved(home));
    const auth = path.join(home, 'auth.json');
    // The target file itself: its directory may be `$HOME`, and a mount containing the file is refused anyway.
    if (lstatOrNone(auth) !== undefined) paths.add(realOrResolved(auth));
  }
  for (const home of containerLoginHomes(homedir)) paths.add(realOrResolved(home));
  return [...paths];
}

/** True when `hostPath` is, sits inside, or contains (`/` included) any protected Codex path, aliases resolved. */
export function reachesHostCodexPath(
  hostPath: string,
  homedir: string = os.homedir(),
  protectedPaths: readonly string[] = protectedCodexPaths(homedir),
): boolean {
  const real = realOrResolved(hostPath);
  return protectedPaths.some((p) => within(real, p) || within(p, real));
}

function loginHomeForCredential(hostPath: string, homedir: string): string | null {
  const resolved = path.resolve(hostPath);
  const home = path.dirname(resolved);
  const name = path.basename(home);
  const isCredential =
    path.basename(resolved) === CODEX_LOGIN_CREDENTIAL_DIR &&
    path.dirname(home) === path.resolve(homedir) &&
    (workgroupOfCodexHome(name) !== undefined ||
      codexAccountRing(homedir).some((account) => home === account.hostHome));
  if (!isCredential) return null;
  const expected = path.join(realOrResolved(homedir), name, CODEX_LOGIN_CREDENTIAL_DIR);
  return realOrResolved(resolved) === expected ? home : null;
}

/** A container login's credential directory, the one host Codex path a container may mount. */
export function isCodexLoginCredentialDir(hostPath: string, homedir = os.homedir()): boolean {
  return loginHomeForCredential(hostPath, homedir) !== null;
}

/** The scoped login is allowed only for its own workgroup, in the primary credential slot. */
export function assertNoHostCodexLoginMount(
  mounts: ReadonlyArray<{ hostPath: string; containerPath?: string }>,
  homedir = os.homedir(),
  workgroupId?: string,
): void {
  const protectedPaths = protectedCodexPaths(homedir);
  const reaching = mounts
    .filter(({ hostPath, containerPath }) => {
      if (!reachesHostCodexPath(hostPath, homedir, protectedPaths)) return false;
      const home = loginHomeForCredential(hostPath, homedir);
      if (!home) return true;
      const owner = workgroupOfCodexHome(path.basename(home));
      return owner !== undefined && (owner !== workgroupId || containerPath !== codexAccountAt(home, 0).loginMountPath);
    })
    .map(({ hostPath }) => hostPath);
  if (reaching.length > 0) {
    throw new Error(`Refusing a mount that reaches a host Codex login: ${reaching.join(', ')}`);
  }
}

/** Running containers that bind-mount any part of a login home, from the runtime's structured mount records. */
export type CodexLoginMounters = (home: string) => Promise<string[]>;

function runtime(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      CONTAINER_RUNTIME_BIN,
      args,
      { encoding: 'utf8', timeout: 15_000, maxBuffer: 64 * 1024 * 1024 },
      (err, out) => (err ? reject(err) : resolve(out)),
    );
  });
}

const liveCodexLoginMounters: CodexLoginMounters = async (home) => {
  const realHome = realOrResolved(home);
  let records: Array<{ Name?: string; Mounts?: Array<{ Source?: string }> }>;
  try {
    const ids = (await runtime(['ps', '-q'])).split('\n').filter(Boolean);
    records = ids.length === 0 ? [] : JSON.parse(await runtime(['inspect', ...ids]));
  } catch (err) {
    throw new Error(
      `Unsafe codex login ${home}: cannot list running containers to prove none uses it (${err instanceof Error ? err.message : String(err)}). Fix: restore the container runtime and spawn again`,
      { cause: err },
    );
  }
  return records
    .filter((record) =>
      (record.Mounts ?? []).some((mount) => {
        const source = realOrResolved(mount.Source ?? '');
        return within(source, realHome) || within(realHome, source);
      }),
    )
    .map((record) => `container ${(record.Name ?? '?').replace(/^\//, '')}`);
};

let codexLoginMounters: CodexLoginMounters = liveCodexLoginMounters;

/** Test-only: the runtime is not a test's to read. */
export function _setCodexLoginMountersForTesting(mounters: CodexLoginMounters | null): void {
  codexLoginMounters = mounters ?? liveCodexLoginMounters;
}

/** Another holder has the login's lease (a re-login, a migration, or for a migration any spawn): retry later. */
export class CodexLoginBusyError extends Error {}

/**
 * Takes the login's maintenance lease. A busy lease is a `CodexLoginBusyError`; any other failure to take it is an
 * `Unsafe codex login` refusal naming the fix, so a caller that withholds a login on host-state failures withholds it.
 */
export async function acquireCodexLoginLease(
  account: CodexAccount,
  opts: { shared: boolean; waitSec: number; holdSec?: number },
): Promise<FileLockHandle> {
  const lockFile = path.join(account.hostHome, CODEX_LOGIN_LEASE);
  try {
    return await acquireFileLock(lockFile, {
      shared: opts.shared,
      waitSec: opts.waitSec,
      holdSec: opts.holdSec,
      label: `Codex login lease ${account.hostHome}`,
    });
  } catch (err) {
    if (err instanceof FileLockBusyError) {
      throw new CodexLoginBusyError(`Codex login ${account.hostHome} is under maintenance`, { cause: err });
    }
    throw refuser(account.hostHome)(
      `its maintenance lease ${lockFile} cannot be taken (${err instanceof Error ? err.message : String(err)})`,
      `remove ${lockFile} while no re-login runs, and spawn again`,
    );
  }
}

/**
 * Run `fn` holding the login's lease exclusively, as a re-login does for its whole sign-in; with `holdSec`, the
 * lease ends at that limit even if this process is stopped, and `fn` watches `lease.ended` for it.
 */
export async function withCodexLoginLease<T>(
  account: CodexAccount,
  fn: (lease: FileLockHandle) => Promise<T> | T,
  waitSec = 60,
  holdSec?: number,
): Promise<T> {
  const lease = await acquireCodexLoginLease(account, { shared: false, waitSec, holdSec });
  try {
    return await fn(lease);
  } finally {
    await lease.release();
  }
}

function fsyncDirectory(dir: string): void {
  const fd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * One bounded read of a login file, never through a link and never blocking on a FIFO: the descriptor itself must be
 * a regular file of sane size, and its contents a login Codex can use, a ChatGPT sign-in (access and refresh tokens)
 * or an API key. Returns its refresh token (null for an API-key login).
 */
function readLoginFile(
  file: string,
  refuse: (problem: string) => Error,
): { refreshToken: string | null; ino: number; dev: number } {
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (err) {
    throw refuse(`${file} cannot be opened as a plain file (${(err as NodeJS.ErrnoException).code ?? String(err)})`);
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > CODEX_LOGIN_MAX_BYTES)
      throw refuse(`${file} is not a regular file of login size`);
    const buffer = Buffer.alloc(stat.size);
    const read = fs.readSync(fd, buffer, 0, stat.size, 0);
    let parsed: unknown;
    try {
      parsed = JSON.parse(buffer.subarray(0, read).toString('utf8'));
    } catch {
      throw refuse(`${file} is not a Codex login file`);
    }
    const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v !== '';
    const login = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    const tokens = (login as { tokens?: unknown } | null)?.tokens as
      | { access_token?: unknown; refresh_token?: unknown }
      | undefined;
    const signedIn =
      tokens !== null && typeof tokens === 'object' && nonEmpty(tokens.access_token) && nonEmpty(tokens.refresh_token);
    if (!login || (!signedIn && !nonEmpty((login as { OPENAI_API_KEY?: unknown }).OPENAI_API_KEY))) {
      throw refuse(`${file} holds neither a ChatGPT sign-in nor an API key`);
    }
    return { refreshToken: signedIn ? (tokens.refresh_token as string) : null, ino: stat.ino, dev: stat.dev };
  } finally {
    fs.closeSync(fd);
  }
}

/** The host session home whose login this file is (the same file, or the same refresh token); null when none is. */
function hostLoginSharing(file: string, homedir: string, refuse: (problem: string) => Error): string | null {
  const ours = readLoginFile(file, refuse);
  for (const home of hostSessionHomes(homedir)) {
    const hostAuth = path.join(home, 'auth.json');
    const hostStat = statOrNone(hostAuth);
    if (!hostStat?.isFile()) continue;
    if (hostStat.ino === ours.ino && hostStat.dev === ours.dev) return home;
    let theirs: string | null;
    try {
      theirs = readLoginFile(realOrResolved(hostAuth), (problem) => new Error(problem)).refreshToken;
      // eslint-disable-next-line no-catch-all/no-catch-all -- an unreadable host file holds no login to share
    } catch {
      continue;
    }
    if (ours.refreshToken !== null && theirs === ours.refreshToken) return home;
  }
  return null;
}

/**
 * True when the login has never been signed in, the API-key path: no home, or a home with no `auth.json` entry and
 * no `credential` entry beyond the empty directory a first install that stopped before staging leaves. Anything else
 * is a login to check, and its checks name what is wrong. Stable only under the lease, which a sign-in holds.
 */
export function codexLoginAbsent(account: CodexAccount): boolean {
  const home = account.hostHome;
  if (fs.lstatSync(home, { throwIfNoEntry: false }) === undefined) return true;
  if (fs.lstatSync(path.join(home, 'auth.json'), { throwIfNoEntry: false }) !== undefined) return false;
  const dir = path.join(home, CODEX_LOGIN_CREDENTIAL_DIR);
  const dirStat = fs.lstatSync(dir, { throwIfNoEntry: false });
  return dirStat === undefined || (dirStat.isDirectory() && fs.readdirSync(dir).length === 0);
}

/** True when the login is in its settled layout with no install pending: admission only checks it, never changes it. */
function codexLoginSettled(account: CodexAccount): boolean {
  const home = account.hostHome;
  const homeAuth = lstatOrNone(path.join(home, 'auth.json'));
  return (
    homeAuth?.isSymbolicLink() === true &&
    lstatOrNone(path.join(home, CODEX_LOGIN_CREDENTIAL_DIR, 'auth.json'))?.isFile() === true &&
    lstatOrNone(path.join(home, CODEX_LOGIN_CREDENTIAL_DIR, CODEX_LOGIN_STAGED)) === undefined
  );
}

function refuser(home: string): (problem: string, fix?: string) => Error {
  return (problem, fix) =>
    new Error(`Unsafe codex login ${home}: ${problem}.${fix ? ` Fix: ${fix}` : ''} (see docs/provider-fallback.md)`);
}

export function reloginCommand(home: string): string {
  const name = path.basename(home);
  const workgroup = workgroupOfCodexHome(name);
  const slot = workgroup ? `workgroup:${workgroup}` : name.replace('.codex-containers-', '');
  return `log in with: pnpm exec tsx scripts/codex-container-login.ts ${slot}`;
}

const codexLoginRefusalAlerts = new Map<string, { fingerprint: string; pending: Promise<void> }>();

export function clearCodexLoginAdmissionRefusal(hostHome: string): void {
  codexLoginRefusalAlerts.delete(hostHome);
}

export function alertCodexLoginRefused(hostHome: string, message: string, generation?: string): Promise<void> {
  const key = generation === undefined ? hostHome : `${hostHome}\0runtime`;
  const fingerprint = generation === undefined ? message : generation;
  const existing = codexLoginRefusalAlerts.get(key);
  if (existing?.fingerprint === fingerprint) return existing.pending;
  // notify-owner registers the Slack adapter when it loads.
  const pending = import('./notify-owner.js')
    .then(({ notifyOwner }) =>
      notifyOwner({
        title: `Codex container login refused: ${hostHome}`,
        body:
          generation === undefined
            ? `${message}\n\nNo container uses this login until it is fixed: a Codex agent whose first login it is ` +
              'cannot start, and every other container runs without it. The next spawn after the fix picks it up.'
            : `${message}\n\nFix: ${reloginCommand(hostHome)}. Containers may continue on their configured fallbacks.`,
      }),
    )
    .then((result) => {
      if (result.code !== 0)
        throw new Error(`Could not notify the owner about Codex login ${hostHome} (status ${result.code})`);
    })
    .catch((err: unknown) => {
      if (codexLoginRefusalAlerts.get(key)?.pending === pending) codexLoginRefusalAlerts.delete(key);
      throw err;
    });
  codexLoginRefusalAlerts.set(key, { fingerprint, pending });
  return pending;
}

export function alertCodexLoginAdmissionRefused(hostHome: string, message: string): void {
  void alertCodexLoginRefused(hostHome, message).catch((err: unknown) => {
    log.warn('Codex login refusal: could not alert the owner', { hostHome, err });
  });
}

/**
 * The login's credential directory, after moving a freshly logged-in home into the credential layout: `auth.json`
 * gains a second name under `credential/` (a hard link, so no token byte is read or rewritten) and the home's own name
 * is then swapped atomically for a link to it, each step fsynced. Idempotent; call it holding the login's lease. Every
 * check runs before the first change, and the move runs only once no container mounts the home; any other shape
 * throws an `Unsafe codex login` error naming the fix, and nothing is changed.
 */
export async function prepareCodexLoginCredentialDir(
  account: CodexAccount,
  // allowChange false: check only (the caller holds the lease shared), and a layout that needs a change is busy.
  deps: { mounters?: CodexLoginMounters; homedir?: string; allowChange?: boolean } = {},
): Promise<string> {
  const homedir = deps.homedir ?? os.homedir();
  const home = account.hostHome;
  const dir = path.join(home, CODEX_LOGIN_CREDENTIAL_DIR);
  const homeAuth = path.join(home, 'auth.json');
  const credentialAuth = path.join(dir, 'auth.json');
  const refuse = refuser(home);
  const relogin = reloginCommand(home);

  if (
    !fs.lstatSync(home, { throwIfNoEntry: false })?.isDirectory() ||
    realOrResolved(home) !== path.join(realOrResolved(homedir), path.basename(home))
  ) {
    throw refuse('the home is not a real directory at its own path', relogin);
  }
  const assertDrained = async (): Promise<void> => {
    if (deps.allowChange === false) {
      throw new CodexLoginBusyError(`Codex login ${home} changed while a spawn was admitting it`);
    }
    const mounters = await (deps.mounters ?? codexLoginMounters)(home);
    if (mounters.length > 0) {
      throw refuse(`${mounters.join(', ')} still mounts the login while it moves`, 'let them exit and spawn again');
    }
  };
  if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() && lstatOrNone(path.join(dir, CODEX_LOGIN_STAGED))) {
    // A re-login staged its validated sign-in and stopped short of installing it.
    await assertDrained();
    finishCodexLoginInstall(account);
  }
  const dirStat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (dirStat && !dirStat.isDirectory()) throw refuse(`${dir} is not a directory`, `remove ${dir} and spawn again`);
  // A container writes this directory: anything but a regular file in it could redirect a host-side read or write.
  // Codex's own save temps come and go, so an entry gone by the time it is looked at is no entry.
  for (const entry of dirStat ? fs.readdirSync(dir) : []) {
    const stat = fs.lstatSync(path.join(dir, entry), { throwIfNoEntry: false });
    if (stat && !stat.isFile())
      throw refuse(`${path.join(dir, entry)} is not a regular file`, 'remove it and spawn again');
  }
  const credentialStat = dirStat ? fs.lstatSync(credentialAuth, { throwIfNoEntry: false }) : undefined;
  const homeAuthStat = fs.lstatSync(homeAuth, { throwIfNoEntry: false });
  const extraLink = (file: string): Error =>
    refuse(`${file} has another hard link, which Codex refuses to refresh`, 'remove the other link');

  let login: string;
  if (!credentialStat) {
    if (homeAuthStat?.isSymbolicLink()) {
      throw refuse(
        `${homeAuth} points somewhere other than ${credentialAuth}`,
        `a container login must be its own: remove ${homeAuth}, then ${relogin}`,
      );
    }
    if (!homeAuthStat?.isFile()) throw refuse(`no login at ${credentialAuth} or ${homeAuth}`, relogin);
    if (homeAuthStat.nlink !== 1) throw extraLink(homeAuth);
    login = homeAuth;
  } else {
    const sameFile =
      homeAuthStat?.isFile() === true &&
      homeAuthStat.ino === credentialStat.ino &&
      homeAuthStat.dev === credentialStat.dev;
    if (homeAuthStat?.isFile() && !sameFile) {
      throw refuse(
        `${homeAuth} and ${credentialAuth} are two different logins`,
        `keep the newer one as ${credentialAuth} and run: ln -sfn ${CODEX_LOGIN_LINK_TARGET} ${homeAuth}`,
      );
    }
    if (homeAuthStat?.isSymbolicLink() && fs.readlinkSync(homeAuth) !== CODEX_LOGIN_LINK_TARGET) {
      throw refuse(
        `${homeAuth} points somewhere other than ${credentialAuth}`,
        `a container login must be its own; run: ln -sfn ${CODEX_LOGIN_LINK_TARGET} ${homeAuth}`,
      );
    }
    if (homeAuthStat && !homeAuthStat.isFile() && !homeAuthStat.isSymbolicLink()) {
      throw refuse(`${homeAuth} is neither the login nor a link to it`, `remove ${homeAuth} and spawn again`);
    }
    if (credentialStat.nlink !== (sameFile ? 2 : 1)) throw extraLink(credentialAuth);
    login = credentialAuth;
  }
  const shared = hostLoginSharing(login, homedir, (problem) => refuse(problem, relogin));
  if (shared !== null) {
    throw refuse(`its login is the same sign-in as the host session's ${shared}`, `sign it in on its own: ${relogin}`);
  }

  if (credentialStat && homeAuthStat?.isSymbolicLink()) return dir;
  await assertDrained();
  if (!credentialStat) {
    if (!dirStat) {
      fs.mkdirSync(dir, { mode: 0o700 });
      fsyncDirectory(home);
    }
    fs.linkSync(homeAuth, credentialAuth);
    fsyncDirectory(dir);
    log.info('Codex container login moved into its credential directory', { home, credential: credentialAuth });
  }
  linkHomeAuth(home);
  log.info('Codex container login home now links its auth.json', { home, target: CODEX_LOGIN_LINK_TARGET });
  return dir;
}

/**
 * Admits a spawn onto the login: its credential directory, checked under the lease held shared, and that lease, which
 * the caller keeps until its container is listed running (or its launch fails), so a re-login's drain cannot miss it.
 * Null when the login was never signed in (the API-key path), judged under the lease so a sign-in in progress is
 * busy, not absent. A layout that needs a change (a fresh login to move, a staged install to finish) is changed
 * under the lease held exclusive. Never waits: a lease another holder has is a `CodexLoginBusyError` at once.
 */
export async function admitCodexLogin(
  account: CodexAccount,
  deps: { mounters?: CodexLoginMounters; homedir?: string } = {},
): Promise<{ credentialDir: string; lease: FileLockHandle } | null> {
  // No home is no sign-in, since a sign-in holds its lease inside the home; the lease's lock file would create it.
  if (fs.lstatSync(account.hostHome, { throwIfNoEntry: false }) === undefined) return null;
  const admit = async (): Promise<{ credentialDir: string; lease: FileLockHandle } | null | 'change'> => {
    const lease = await acquireCodexLoginLease(account, { shared: true, waitSec: 0 });
    try {
      if (codexLoginAbsent(account)) {
        await lease.release();
        return null;
      }
      if (!codexLoginSettled(account)) {
        await lease.release();
        return 'change';
      }
      return { credentialDir: await prepareCodexLoginCredentialDir(account, { ...deps, allowChange: false }), lease };
    } catch (err) {
      await lease.release();
      throw err;
    }
  };
  const first = await admit();
  if (first !== 'change') return first;
  const exclusive = await acquireCodexLoginLease(account, { shared: false, waitSec: 0 });
  try {
    if (!codexLoginAbsent(account)) await prepareCodexLoginCredentialDir(account, deps);
  } finally {
    await exclusive.release();
  }
  const second = await admit();
  if (second === 'change') {
    throw new CodexLoginBusyError(`Codex login ${account.hostHome} changed while a spawn was admitting it`);
  }
  return second;
}

export async function releaseCodexLoginLeases(leases: readonly FileLockHandle[]): Promise<void> {
  await Promise.all(leases.map((lease) => lease.release()));
}

/**
 * Holds a spawn's login leases until its container is listed running (`isListed`), so a re-login that takes the
 * lease next sees it in its drain, or until the launch ends (`close` or `error`). Never on a timer: a release before
 * the container is visible reopens the gap the lease closes.
 */
export function holdCodexLoginLeasesUntilListed(
  launch: { once(event: 'close' | 'error', listener: () => void): unknown },
  leases: FileLockHandle[],
  isListed: () => Promise<boolean>,
  pollMs = 500,
): void {
  if (leases.length === 0) return;
  let done = false;
  const finish = (): void => {
    if (done) return;
    done = true;
    void releaseCodexLoginLeases(leases).catch((err) => log.warn('Failed to release Codex login leases', { err }));
  };
  launch.once('close', finish);
  launch.once('error', finish);
  void (async () => {
    while (!done) {
      // A failed listing proves nothing either way: ask again.
      if (await isListed().catch(() => false)) finish();
      else await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  })();
}

/** Swaps the home's `auth.json` for the link into `credential/` in one rename, then makes the swap durable. */
function linkHomeAuth(home: string): void {
  const tmp = path.join(home, `.auth.json.link-${process.pid}`);
  fs.rmSync(tmp, { force: true });
  fs.symlinkSync(CODEX_LOGIN_LINK_TARGET, tmp);
  fs.renameSync(tmp, path.join(home, 'auth.json'));
  fsyncDirectory(home);
}

/** Polls until no running container mounts the login, so a re-login replaces nothing a container is refreshing. */
export async function drainCodexLogin(
  account: CodexAccount,
  onWait: (mounters: string[]) => void,
  deps: { mounters?: CodexLoginMounters; pollMs?: number; timeoutMs?: number } = {},
): Promise<void> {
  const deadline = Date.now() + (deps.timeoutMs ?? 60 * 60_000);
  for (;;) {
    const mounters = await (deps.mounters ?? codexLoginMounters)(account.hostHome);
    if (mounters.length === 0) return;
    if (Date.now() >= deadline) throw new Error(`${account.hostHome} is still mounted by ${mounters.join(', ')}`);
    onWait(mounters);
    await new Promise((resolve) => setTimeout(resolve, deps.pollMs ?? 10_000));
  }
}

/**
 * Installs a fresh sign-in as the login's credential; call it holding the lease exclusive with the login drained. The
 * new file is validated and staged in `credential/`, the home's `auth.json` is made the link, and only then is the
 * staged file renamed over `credential/auth.json`, so every interruption leaves either the old login or a staged one
 * that `finishCodexLoginInstall` completes. The old login's contents are never read: it is what is being replaced,
 * and a broken or shared one is the reason to sign in again. Only the layout it sits in is checked.
 */
export async function installCodexContainerLogin(
  account: CodexAccount,
  freshAuth: string,
  deps: {
    mounters?: CodexLoginMounters;
    homedir?: string;
    /** Runs after the last await and before the first write; a throw installs nothing (a lease that has ended). */
    beforeWrite?: () => void;
  } = {},
): Promise<void> {
  const homedir = deps.homedir ?? os.homedir();
  const home = account.hostHome;
  const dir = path.join(home, CODEX_LOGIN_CREDENTIAL_DIR);
  const refuse = refuser(home);
  if (
    !fs.lstatSync(home, { throwIfNoEntry: false })?.isDirectory() ||
    realOrResolved(home) !== path.join(realOrResolved(homedir), path.basename(home))
  ) {
    throw refuse('the home is not a real directory at its own path');
  }
  const freshStat = fs.lstatSync(freshAuth, { throwIfNoEntry: false });
  if (!freshStat?.isFile() || freshStat.nlink !== 1) throw refuse(`${freshAuth} is not a single regular file`);
  if (realOrResolved(path.dirname(path.dirname(freshAuth))) !== realOrResolved(home)) {
    throw refuse(`${freshAuth} is not in a scratch home inside ${home}`);
  }
  if (readLoginFile(freshAuth, refuse).refreshToken === null) throw refuse(`${freshAuth} holds no ChatGPT sign-in`);
  const shared = hostLoginSharing(freshAuth, homedir, refuse);
  if (shared !== null) throw refuse(`the new login is the same sign-in as the host session's ${shared}`);

  // The destination: a real credential directory holding regular files only, and a home `auth.json` that is a file
  // or a link (replaced by the link below) or absent.
  const dirStat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (dirStat && !dirStat.isDirectory()) throw refuse(`${dir} is not a directory`, `remove ${dir} and run this again`);
  for (const entry of dirStat ? fs.readdirSync(dir) : []) {
    const stat = fs.lstatSync(path.join(dir, entry), { throwIfNoEntry: false });
    if (stat && !stat.isFile()) {
      throw refuse(`${path.join(dir, entry)} is not a regular file`, 'remove it and run this again');
    }
  }
  const homeAuthStat = fs.lstatSync(path.join(home, 'auth.json'), { throwIfNoEntry: false });
  if (homeAuthStat && !homeAuthStat.isFile() && !homeAuthStat.isSymbolicLink()) {
    throw refuse(`${path.join(home, 'auth.json')} is neither a login nor a link`, 'remove it and run this again');
  }
  const mounters = await (deps.mounters ?? codexLoginMounters)(home);
  if (mounters.length > 0) throw refuse(`${mounters.join(', ')} still mounts the login`);
  deps.beforeWrite?.();

  if (!dirStat) {
    fs.mkdirSync(dir, { mode: 0o700 });
    fsyncDirectory(home);
  }
  const staged = path.join(dir, CODEX_LOGIN_STAGED);
  fs.rmSync(staged, { force: true });
  fs.renameSync(freshAuth, staged);
  fsyncDirectory(dir);
  finishCodexLoginInstall(account);
}

/**
 * Completes an install a crash left staged; true when there was one. Call it holding the lease exclusive with the
 * login drained. A new generation first (a crash after it costs only a quota hint), then the exact link, then the
 * rename that makes the staged sign-in the login.
 */
export function finishCodexLoginInstall(account: CodexAccount): boolean {
  const home = account.hostHome;
  const dir = path.join(home, CODEX_LOGIN_CREDENTIAL_DIR);
  const staged = path.join(dir, CODEX_LOGIN_STAGED);
  const stat = fs.lstatSync(staged, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile() || stat.nlink !== 1)
    throw refuser(home)(`${staged} is not a single regular file`, `remove it and ${reloginCommand(home)}`);
  const generationTmp = path.join(home, `${CODEX_LOGIN_GENERATION}.${process.pid}`);
  fs.rmSync(generationTmp, { force: true });
  fs.writeFileSync(generationTmp, crypto.randomUUID(), { mode: 0o600, flag: 'wx' });
  fs.renameSync(generationTmp, path.join(home, CODEX_LOGIN_GENERATION));
  const homeAuth = path.join(home, 'auth.json');
  const link = fs.lstatSync(homeAuth, { throwIfNoEntry: false });
  if (!link?.isSymbolicLink() || fs.readlinkSync(homeAuth) !== CODEX_LOGIN_LINK_TARGET) linkHomeAuth(home);
  else fsyncDirectory(home);
  fs.renameSync(staged, path.join(dir, 'auth.json'));
  fsyncDirectory(dir);
  log.info('Codex container login installed', { home });
  return true;
}

/** The login's current sign-in generation: changed by every install, so a mark or id from before one never applies. */
function codexLoginGeneration(hostHome: string): string {
  const file = path.join(hostHome, CODEX_LOGIN_GENERATION);
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    // eslint-disable-next-line no-catch-all/no-catch-all -- no readable generation file is the first generation
  } catch {
    return 'initial';
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 256) return 'invalid';
    const buffer = Buffer.alloc(stat.size);
    return (
      buffer
        .subarray(0, fs.readSync(fd, buffer, 0, stat.size, 0))
        .toString('utf8')
        .trim() || 'initial'
    );
  } finally {
    fs.closeSync(fd);
  }
}

/** Replaces whatever the session left at each linked name, so a copied token from before this layout cannot survive. */
export function linkCodexLogin(codexHomeHostPath: string, account: CodexAccount): void {
  for (const entry of CODEX_LOGIN_LINKED_FILES) {
    removeUntrustedPathEntry(codexHomeHostPath, entry);
    fs.symlinkSync(path.posix.join(account.loginMountPath, entry), path.join(codexHomeHostPath, entry));
  }
}

/** For the API-key path: a session Codex home with no login links, so Codex falls back to `OPENAI_API_KEY`. */
export function unlinkCodexLogin(codexHomeHostPath: string): void {
  for (const entry of CODEX_LOGIN_LINKED_FILES) removeUntrustedPathEntry(codexHomeHostPath, entry);
}

/**
 * A credential a session Codex home may hold from before the login links, or a save Codex left half-done: a file, or
 * a link for the temps. A directory of the same name is no credential and is left alone.
 */
export function isSessionCredentialLeftover(entry: string, stat: fs.Stats): boolean {
  if (entry === 'auth.json') return stat.isFile();
  return (
    (entry.startsWith('.auth.json.refresh-') || entry.startsWith('.auth-')) && (stat.isFile() || stat.isSymbolicLink())
  );
}

/** The session's Codex homes, real directories only: a link the session left is never followed. */
export function sessionCodexHomes(sessionRoot: string): string[] {
  const realDir = (p: string): boolean => fs.lstatSync(p, { throwIfNoEntry: false })?.isDirectory() === true;
  const homes = ['codex', 'codex-peer'].map((name) => path.join(sessionRoot, name));
  const fallbacks = path.join(sessionRoot, 'codex-fallbacks');
  if (realDir(fallbacks)) homes.push(...fs.readdirSync(fallbacks).map((name) => path.join(fallbacks, name)));
  return homes.filter(realDir);
}

/**
 * Removes the credentials a session tree may still hold from before the login links (a copied `auth.json`), the
 * temps of a host-auth refresh, and Codex's own save temps (`.auth-*`), in each Codex home a session ever had.
 * Run before the session tree is mounted, whatever the provider.
 */
export function scrubSessionCodexCredentials(sessionRoot: string): void {
  for (const home of sessionCodexHomes(sessionRoot)) {
    for (const entry of fs.readdirSync(home)) {
      const full = path.join(home, entry);
      const stat = fs.lstatSync(full, { throwIfNoEntry: false });
      if (stat && isSessionCredentialLeftover(entry, stat)) fs.rmSync(full, { force: true });
    }
  }
}

/** The admitted ring, in bind order. The credential destination names the slot after any skipped fallback. */
export function mountedCodexAccounts(
  mounts: ReadonlyArray<{ hostPath: string; containerPath: string }>,
  homedir = os.homedir(),
): CodexAccount[] {
  return mounts.flatMap(({ hostPath, containerPath }) => {
    if (!containerPath.startsWith(CODEX_LOGIN_MOUNT_ROOT + '/')) return [];
    const home = loginHomeForCredential(hostPath, homedir);
    if (!home) return [];
    const slot = Number(path.posix.basename(containerPath));
    const account = codexAccountAt(home, slot - 1);
    return account.loginMountPath === containerPath && Number.isSafeInteger(slot) && slot > 0 ? [account] : [];
  });
}

/** Persist the batch before handing IDs to a container that may outlive this host process. */
export async function issueCodexLoginIds(
  sessionId: string,
  accounts: readonly CodexAccount[],
): Promise<Record<string, string>> {
  const issued: Record<string, string> = {};
  const bindings = accounts.map(({ hostHome, containerPath }) => {
    const id = crypto.randomUUID();
    issued[containerPath] = id;
    return { id, hostHome, generation: codexLoginGeneration(hostHome) };
  });
  await saveCodexLoginBindings(sessionId, bindings);
  return issued;
}

/**
 * The login a report names, when the id was issued to this session for the login's current sign-in; null otherwise,
 * so a report queued before a re-login marks nothing.
 */
export async function codexLoginForReport(
  sessionId: string,
  loginId: unknown,
): Promise<{ hostHome: string; generation: string } | null> {
  if (typeof loginId !== 'string') return null;
  const issued = await getCodexLoginBinding(sessionId, loginId);
  if (!issued || issued.generation !== codexLoginGeneration(issued.hostHome)) return null;
  return issued;
}

/** The mark's length when the container measured no reset; only a running app-server can read the quota. */
export const CODEX_ACCOUNT_RETRY_MS = 60 * 60_000;

const exhaustedUntil = new Map<string, { until: number; generation: string }>();

/** A reported reset further out than this is treated as this far: no Codex window we know is longer than a week. */
export const CODEX_ACCOUNT_MARK_MAX_MS = 7 * 24 * 60 * 60_000;

/** `generation`: the sign-in the report was about; a mark lapses when the login is signed in again. */
export function markCodexAccountExhausted(
  hostHome: string,
  nowMs: number = Date.now(),
  resetAt: string | null = null,
  generation: string = codexLoginGeneration(hostHome),
): number {
  const reset = resetAt ? Date.parse(resetAt) : Number.NaN;
  const until =
    Number.isFinite(reset) && reset > nowMs
      ? Math.min(reset, nowMs + CODEX_ACCOUNT_MARK_MAX_MS)
      : nowMs + CODEX_ACCOUNT_RETRY_MS;
  exhaustedUntil.set(hostHome, { until, generation });
  return until;
}

export function isCodexAccountExhausted(hostHome: string, nowMs: number = Date.now()): boolean {
  const mark = exhaustedUntil.get(hostHome);
  if (mark === undefined) return false;
  if (mark.until > nowMs && mark.generation === codexLoginGeneration(hostHome)) return true;
  exhaustedUntil.delete(hostHome);
  return false;
}

/**
 * The container path to start on when it is not the primary (`ring[0]`); null keeps the primary. With every
 * account marked the primary is kept too: the runner's own rotation then decides, as it did before the hint.
 */
export function pickCodexStartHome(ring: readonly CodexAccount[], nowMs: number = Date.now()): string | null {
  const first = ring.findIndex((account) => !isCodexAccountExhausted(account.hostHome, nowMs));
  return first > 0 ? ring[first].containerPath : null;
}

/** The fallback a Codex container should start on while its earlier accounts are marked at quota; null otherwise. */
export function codexStartHome(provider: string, ring: readonly CodexAccount[] = codexAccountRing()): string | null {
  if (provider !== 'codex') return null;
  return pickCodexStartHome(ring);
}
