import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { EventEmitter } from 'events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CODEX_ACCOUNT_MARK_MAX_MS,
  CODEX_ACCOUNT_RETRY_MS,
  CodexLoginBusyError,
  acquireCodexLoginLease,
  admitCodexLogin,
  assertNoHostCodexLoginMount,
  holdCodexLoginLeasesUntilListed,
  hostSessionHomes,
  unlistedCodexHomeSettings,
  warnUnlistedCodexHomes,
  codexAccountRing,
  workgroupCodexAccount,
  codexLoginAbsent,
  codexLoginForReport,
  codexStartHome,
  finishCodexLoginInstall,
  installCodexContainerLogin,
  isCodexAccountExhausted,
  issueCodexLoginIds,
  mountedCodexAccounts,
  markCodexAccountExhausted,
  pickCodexStartHome,
  prepareCodexLoginCredentialDir,
  scrubSessionCodexCredentials,
  withCodexLoginLease,
} from './codex-accounts.js';
import { log } from './log.js';
import { closeDb, createAgentGroup, createSession, initMigratedTestDb } from './db/index.js';

const T0 = 1_000_000;

function ring(tag: string) {
  return [
    {
      hostHome: `/host/${tag}/primary`,
      containerPath: '/home/node/.codex',
      loginMountPath: '/home/node/.codex-logins/1',
    },
    {
      hostHome: `/host/${tag}/second`,
      containerPath: '/home/node/.codex-fallback-1',
      loginMountPath: '/home/node/.codex-logins/2',
    },
    {
      hostHome: `/host/${tag}/third`,
      containerPath: '/home/node/.codex-fallback-2',
      loginMountPath: '/home/node/.codex-logins/3',
    },
  ];
}

describe('codex account health', () => {
  it('keeps the primary while nothing is marked', () => {
    expect(pickCodexStartHome(ring('clean'), T0)).toBeNull();
  });

  it('starts on the first fallback while the primary is marked', () => {
    const accounts = ring('primary-spent');
    markCodexAccountExhausted(accounts[0].hostHome, T0);
    expect(pickCodexStartHome(accounts, T0 + 1)).toBe('/home/node/.codex-fallback-1');
  });

  it('skips every marked account in ring order', () => {
    const accounts = ring('two-spent');
    markCodexAccountExhausted(accounts[0].hostHome, T0);
    markCodexAccountExhausted(accounts[1].hostHome, T0);
    expect(pickCodexStartHome(accounts, T0 + 1)).toBe('/home/node/.codex-fallback-2');
  });

  it('keeps the primary when every account is marked', () => {
    const accounts = ring('all-spent');
    for (const account of accounts) markCodexAccountExhausted(account.hostHome, T0);
    expect(pickCodexStartHome(accounts, T0 + 1)).toBeNull();
  });

  it('tries the primary again once the mark is an hour old', () => {
    const accounts = ring('expiry');
    markCodexAccountExhausted(accounts[0].hostHome, T0);
    expect(isCodexAccountExhausted(accounts[0].hostHome, T0 + CODEX_ACCOUNT_RETRY_MS - 1)).toBe(true);
    expect(pickCodexStartHome(accounts, T0 + CODEX_ACCOUNT_RETRY_MS)).toBeNull();
    expect(isCodexAccountExhausted(accounts[0].hostHome, T0 + 1)).toBe(false);
  });

  it('holds a mark until the reported reset, at most a week, and an hour when the reset is missing or past', () => {
    const reset = T0 + 3 * 24 * 60 * 60_000;
    markCodexAccountExhausted('/host/reset/known', T0, new Date(reset).toISOString());
    expect(isCodexAccountExhausted('/host/reset/known', reset - 1)).toBe(true);
    expect(isCodexAccountExhausted('/host/reset/known', reset)).toBe(false);

    markCodexAccountExhausted('/host/reset/far', T0, new Date(T0 + 30 * 24 * 60 * 60_000).toISOString());
    expect(isCodexAccountExhausted('/host/reset/far', T0 + CODEX_ACCOUNT_MARK_MAX_MS - 1)).toBe(true);
    expect(isCodexAccountExhausted('/host/reset/far', T0 + CODEX_ACCOUNT_MARK_MAX_MS)).toBe(false);

    for (const resetAt of [new Date(T0 - 1000).toISOString(), 'next tuesday', null]) {
      markCodexAccountExhausted('/host/reset/unknown', T0, resetAt);
      expect(isCodexAccountExhausted('/host/reset/unknown', T0 + CODEX_ACCOUNT_RETRY_MS - 1)).toBe(true);
      expect(isCodexAccountExhausted('/host/reset/unknown', T0 + CODEX_ACCOUNT_RETRY_MS)).toBe(false);
    }
  });
});

describe('codexStartHome', () => {
  it('maps the two container logins, in order, to their container home and mount', () => {
    expect(codexAccountRing('/host/ring-home')).toEqual([
      {
        hostHome: '/host/ring-home/.codex-containers-primary',
        containerPath: '/home/node/.codex',
        loginMountPath: '/home/node/.codex-logins/1',
      },
      {
        hostHome: '/host/ring-home/.codex-containers-secondary',
        containerPath: '/home/node/.codex-fallback-1',
        loginMountPath: '/home/node/.codex-logins/2',
      },
    ]);
  });

  it('names the fallback only for a Codex container while the primary login is marked at quota', () => {
    const accounts = codexAccountRing('/host/start-home');
    expect(codexStartHome('codex', accounts)).toBeNull();
    markCodexAccountExhausted('/host/start-home/.codex-containers-primary');
    expect(codexStartHome('codex', accounts)).toBe('/home/node/.codex-fallback-1');
    expect(codexStartHome('claude', accounts)).toBeNull();
  });

  it('adds a dedicated login only to its workgroup and accepts an ordered subset of shared fallbacks', () => {
    const root = tempRoot();
    const scoped = workgroupCodexAccount('example-retail', root)!;
    fs.mkdirSync(scoped.hostHome);
    const shared = codexAccountRing(root).map(({ hostHome }) => hostHome);
    const names = (id: string) => codexAccountRing(root, id).map(({ hostHome }) => hostHome);
    expect(names('example-retail')).toEqual(shared);
    const config = path.join(scoped.hostHome, 'ring.json');
    fs.writeFileSync(config, '{}');
    expect(names('example-retail')).toEqual([scoped.hostHome, ...shared]);
    expect(names('example-other')).toEqual(shared);
    expect(hostSessionHomes(root)).not.toContain(scoped.hostHome);
    fs.writeFileSync(config, '{"sharedFallbacks":["secondary","primary"]}');
    expect(names('example-retail')).toEqual([scoped.hostHome, shared[1], shared[0]]);
    fs.writeFileSync(config, '{"sharedFallbacks":[]}');
    expect(names('example-retail')).toEqual([scoped.hostHome]);
    fs.writeFileSync(config, '{"sharedFallbacks":["../../.codex"]}');
    expect(() => names('example-retail')).toThrow(/invalid or duplicate shared slots/);
    expect(names('example-other')).toEqual(shared);
  });

  it('exempts the scoped credential mount only in its own workgroup at its assigned destination', () => {
    const root = tempRoot();
    const scoped = workgroupCodexAccount('example-retail', root)!;
    fs.mkdirSync(scoped.hostHome);
    const mount = { hostPath: path.join(scoped.hostHome, 'credential'), containerPath: scoped.loginMountPath };
    expect(() => assertNoHostCodexLoginMount([mount], root, 'example-other')).toThrow(/Refusing a mount/);
    expect(() =>
      assertNoHostCodexLoginMount([{ ...mount, hostPath: mount.hostPath + '/.' }], root, 'example-other'),
    ).toThrow(/Refusing a mount/);
    expect(() => assertNoHostCodexLoginMount([mount], root)).toThrow(/Refusing a mount/);
    expect(() => assertNoHostCodexLoginMount([mount], root, 'example-retail')).not.toThrow();
    expect(() =>
      assertNoHostCodexLoginMount([{ ...mount, containerPath: '/workspace/extra' }], root, 'example-retail'),
    ).toThrow(/Refusing a mount/);
    expect(() =>
      assertNoHostCodexLoginMount([{ ...mount, hostPath: scoped.hostHome }], root, 'example-retail'),
    ).toThrow(/Refusing a mount/);
    const sharedCredential = path.join(root, '.codex-containers-primary', 'credential');
    fs.mkdirSync(sharedCredential, { recursive: true });
    fs.symlinkSync(sharedCredential, mount.hostPath);
    expect(() => assertNoHostCodexLoginMount([mount], root, 'example-retail')).toThrow(/Refusing a mount/);
  });
});

const roots: string[] = [];
function tempRoot(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-codex-login-')));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** A JWT-shaped token carrying only an expiry, so no real token shape is copied. */
function accessToken(expSeconds: number): string {
  return `header.${Buffer.from(JSON.stringify({ exp: expSeconds })).toString('base64url')}.signature`;
}

function writeLogin(file: string, refresh: string, expSeconds = 2_000_000_000): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({ tokens: { refresh_token: refresh, access_token: accessToken(expSeconds) } }),
    {
      mode: 0o600,
    },
  );
}

type Account = ReturnType<typeof codexAccountRing>[number];

/** A login home as `codex login` leaves it, with an invented token, beside a host session login of its own. */
function freshLogin(): { root: string; account: Account } {
  const root = tempRoot();
  const home = path.join(root, '.codex-containers-primary');
  fs.mkdirSync(path.join(home, 'skills'), { recursive: true });
  writeLogin(path.join(home, 'auth.json'), 'invented-container-refresh');
  fs.writeFileSync(path.join(home, 'logs_2.sqlite'), 'not a credential');
  writeLogin(path.join(root, '.codex', 'auth.json'), 'invented-host-refresh');
  return { root, account: codexAccountRing(root)[0] };
}
const prepare = (root: string, account: Account, mounters: string[] = []) =>
  prepareCodexLoginCredentialDir(account, { homedir: root, mounters: async () => mounters });

/** Every path under `root` with its inode and link target or size, to prove a refusal changed nothing. */
function snapshot(root: string): string[] {
  return fs
    .readdirSync(root, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const full = path.join(entry.parentPath, entry.name);
      const stat = fs.lstatSync(full);
      return `${full}:${stat.ino}:${stat.isSymbolicLink() ? fs.readlinkSync(full) : stat.size}`;
    })
    .sort();
}

describe('prepareCodexLoginCredentialDir', () => {
  it('moves a fresh login into credential/ without rewriting it, logs once, and is idempotent', async () => {
    const info = vi.spyOn(log, 'info').mockImplementation(() => undefined);
    const { root, account } = freshLogin();
    const homeAuth = path.join(account.hostHome, 'auth.json');
    const before = fs.statSync(homeAuth);
    let asked = 0;

    const dir = await prepareCodexLoginCredentialDir(account, {
      homedir: root,
      mounters: async () => {
        asked += 1;
        return [];
      },
    });

    const credentialAuth = path.join(account.hostHome, 'credential', 'auth.json');
    expect(dir).toBe(path.join(account.hostHome, 'credential'));
    expect(fs.readdirSync(dir)).toEqual(['auth.json']);
    // The same inode: the token was renamed into place, never read and written again.
    const after = fs.lstatSync(credentialAuth);
    expect([after.ino, after.dev, after.mtimeMs, after.nlink]).toEqual([before.ino, before.dev, before.mtimeMs, 1]);
    expect(fs.readlinkSync(homeAuth)).toBe(path.join('credential', 'auth.json'));
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(info).toHaveBeenCalledTimes(2);
    expect(asked).toBe(1);

    // A settled login needs no drain: a live container refreshing it must not block the next spawn, and a Codex
    // save temp that vanishes between listing and checking is no entry.
    info.mockClear();
    fs.writeFileSync(path.join(dir, '.auth-tmp1'), 'x');
    const realLstat = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((p: fs.PathLike, opts?: fs.StatSyncOptions) =>
      String(p).endsWith('.auth-tmp1') ? undefined : realLstat(p, opts as never)) as typeof fs.lstatSync);
    expect(await prepare(root, account, ['container busy'])).toBe(dir);
    vi.mocked(fs.lstatSync).mockRestore();
    expect(fs.lstatSync(credentialAuth).ino).toBe(before.ino);
    expect(info).not.toHaveBeenCalled();
  });

  it('refuses every other shape with the fix named, and changes nothing', async () => {
    const shapes: Array<[string, (home: string, root: string) => void, RegExp, string[]?]> = [
      [
        'no login',
        (home) => fs.rmSync(path.join(home, 'auth.json')),
        /no login at .*Fix: log in with: pnpm exec tsx scripts\/codex-container-login\.ts primary/,
      ],
      [
        'a link to a host session login',
        (home, root) => {
          fs.rmSync(path.join(home, 'auth.json'));
          fs.symlinkSync(path.join(root, '.codex', 'auth.json'), path.join(home, 'auth.json'));
        },
        /points somewhere other than .*Fix: a container login must be its own/,
      ],
      [
        'a link that resolves to credential/auth.json but is not exactly the layout link',
        (home) => {
          fs.mkdirSync(path.join(home, 'credential'));
          fs.renameSync(path.join(home, 'auth.json'), path.join(home, 'credential', 'auth.json'));
          fs.symlinkSync(path.join(home, 'credential', 'auth.json'), path.join(home, 'auth.json'));
        },
        /points somewhere other than .*Fix: a container login must be its own/,
      ],
      [
        'a dangling link beside a login in credential/',
        (home) => {
          fs.mkdirSync(path.join(home, 'credential'));
          fs.renameSync(path.join(home, 'auth.json'), path.join(home, 'credential', 'auth.json'));
          fs.symlinkSync(path.join(home, 'missing', 'auth.json'), path.join(home, 'auth.json'));
        },
        /points somewhere other than .*Fix: a container login must be its own/,
      ],
      [
        'two different logins',
        (home) => writeLogin(path.join(home, 'credential', 'auth.json'), 'invented-older-refresh'),
        /two different logins\. Fix: keep the newer one/,
      ],
      [
        'a fresh login with a second hard link',
        (home, root) => fs.linkSync(path.join(home, 'auth.json'), path.join(root, 'auth-elsewhere.json')),
        /has another hard link.*Fix: remove the other link/,
      ],
      [
        'a link a container planted in credential/',
        (home, root) => {
          fs.mkdirSync(path.join(home, 'credential'));
          fs.symlinkSync(path.join(root, '.codex', 'auth.json'), path.join(home, 'credential', 'auth.lock'));
        },
        /credential\/auth\.lock is not a regular file\. Fix: remove it/,
      ],
      [
        'a FIFO in place of the login',
        (home) => {
          fs.rmSync(path.join(home, 'auth.json'));
          fs.mkdirSync(path.join(home, 'credential'));
          execFileSync('mkfifo', [path.join(home, 'credential', 'auth.json')]);
          fs.symlinkSync(path.join('credential', 'auth.json'), path.join(home, 'auth.json'));
        },
        /credential\/auth\.json is not a regular file/,
      ],
      [
        'a login file that is not JSON',
        (home) => fs.writeFileSync(path.join(home, 'auth.json'), 'not json'),
        /auth\.json is not a Codex login file/,
      ],
      [
        'a login file with no sign-in in it',
        (home) => fs.writeFileSync(path.join(home, 'auth.json'), '{}'),
        /holds neither a ChatGPT sign-in nor an API key/,
      ],
      [
        'a copy of a host session login',
        (home, root) => fs.copyFileSync(path.join(root, '.codex', 'auth.json'), path.join(home, 'auth.json')),
        /same sign-in as the host session's .*\.codex\. Fix: sign it in on its own/,
      ],
      [
        'a copy of the login in another ~/.codex* home',
        (home, root) => {
          writeLogin(path.join(root, '.codex-elsewhere', 'auth.json'), 'invented-other-refresh');
          fs.copyFileSync(path.join(root, '.codex-elsewhere', 'auth.json'), path.join(home, 'auth.json'));
        },
        /same sign-in as the host session's .*\.codex-elsewhere/,
      ],
      [
        'credential/ that is not a directory',
        (home) => fs.writeFileSync(path.join(home, 'credential'), ''),
        /is not a directory\. Fix: remove /,
      ],
      [
        'a container still mounting the login during the move',
        () => undefined,
        /container nc-busy still mounts the login while it moves\. Fix: let them exit/,
        ['container nc-busy'],
      ],
    ];
    for (const [shape, plant, message, mounters] of shapes) {
      const { root, account } = freshLogin();
      plant(account.hostHome, root);
      const before = snapshot(root);
      await expect(prepare(root, account, mounters), shape).rejects.toThrow(message);
      await expect(prepare(root, account, mounters), shape).rejects.toThrow(/^Unsafe codex login /);
      expect(snapshot(root), shape).toEqual(before);
    }
  });

  it('calls a home with no login at all absent, which is the API-key path, and a signed-in one not', () => {
    const root = tempRoot();
    const [primary] = codexAccountRing(root);
    expect(codexLoginAbsent(primary)).toBe(true);
    fs.mkdirSync(primary.hostHome);
    expect(codexLoginAbsent(primary)).toBe(true);
    writeLogin(path.join(primary.hostHome, 'auth.json'), 'invented');
    expect(codexLoginAbsent(primary)).toBe(false);
    // A plain file where credential/ belongs is a login to refuse, never the API-key path, and never a throw.
    fs.rmSync(path.join(primary.hostHome, 'auth.json'));
    fs.writeFileSync(path.join(primary.hostHome, 'credential'), '');
    expect(codexLoginAbsent(primary)).toBe(false);
    // The empty credential/ a first install leaves when it stops before staging is still no sign-in.
    fs.rmSync(path.join(primary.hostHome, 'credential'));
    fs.mkdirSync(path.join(primary.hostHome, 'credential'));
    expect(codexLoginAbsent(primary)).toBe(true);
    fs.writeFileSync(path.join(primary.hostHome, 'credential', '.auth.json.install'), '{}');
    expect(codexLoginAbsent(primary)).toBe(false);
  });
});

describe('the maintenance lease', () => {
  it('admits spawns side by side, never beside a re-login, and never waits for one', async () => {
    const { root, account } = freshLogin();
    const deps = { homedir: root, mounters: async () => [] };
    // The first spawn moves the fresh login under the lease held exclusive, then holds it shared.
    const first = (await admitCodexLogin(account, deps))!;
    expect(first.credentialDir).toBe(path.join(account.hostHome, 'credential'));
    const second = (await admitCodexLogin(account, deps))!;
    // A re-login cannot start while either spawn is still admitting.
    await expect(withCodexLoginLease(account, () => 'relogin', 0)).rejects.toThrow(CodexLoginBusyError);
    await Promise.all([first.lease.release(), second.lease.release()]);

    let release!: () => void;
    const relogin = withCodexLoginLease(account, () => new Promise<void>((resolve) => (release = resolve)), 5);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const started = Date.now();
    await expect(admitCodexLogin(account, deps)).rejects.toThrow(CodexLoginBusyError);
    expect(Date.now() - started).toBeLessThan(2_000);
    release();
    await relogin;
    await (await admitCodexLogin(account, deps))!.lease.release();
  }, 20_000);

  it('is an Unsafe refusal, not a crash, when the lease file cannot be opened', async () => {
    const { account } = freshLogin();
    fs.mkdirSync(path.join(account.hostHome, '.maintenance.lock'));
    await expect(acquireCodexLoginLease(account, { shared: true, waitSec: 0 })).rejects.toThrow(
      /^Unsafe codex login .*maintenance lease .*cannot be taken.*Fix: remove /,
    );
  });

  it('finishes an install a crash left staged before admitting, once no container mounts the login', async () => {
    const { root, account } = freshLogin();
    await prepare(root, account);
    writeLogin(path.join(account.hostHome, 'credential', '.auth.json.install'), 'invented-staged-refresh');
    await expect(admitCodexLogin(account, { homedir: root, mounters: async () => ['container nc-1'] })).rejects.toThrow(
      /container nc-1 still mounts the login/,
    );
    const admitted = (await admitCodexLogin(account, { homedir: root, mounters: async () => [] }))!;
    await admitted.lease.release();
    expect(fs.readFileSync(path.join(account.hostHome, 'credential', 'auth.json'), 'utf8')).toContain(
      'invented-staged',
    );
  });

  it("holds a spawn's leases until its container is listed or its launch ends, never on a timer", async () => {
    const { account } = freshLogin();
    const tryRelogin = () => withCodexLoginLease(account, () => 'relogin', 0);

    let listed = false;
    holdCodexLoginLeasesUntilListed(
      new EventEmitter(),
      [await acquireCodexLoginLease(account, { shared: true, waitSec: 0 })],
      async () => listed,
      20,
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    await expect(tryRelogin()).rejects.toThrow(CodexLoginBusyError);
    listed = true;
    await vi.waitFor(async () => expect(await tryRelogin()).toBe('relogin'));

    const launch = new EventEmitter();
    holdCodexLoginLeasesUntilListed(
      launch,
      [await acquireCodexLoginLease(account, { shared: true, waitSec: 0 })],
      () => Promise.reject(new Error('runtime down')),
      20,
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    await expect(tryRelogin()).rejects.toThrow(CodexLoginBusyError);
    launch.emit('close');
    await vi.waitFor(async () => expect(await tryRelogin()).toBe('relogin'));
  }, 20_000);
});

describe('installCodexContainerLogin', () => {
  it('refuses a credential/ holding a planted link, and installs a validated sign-in once it is gone', async () => {
    const root = tempRoot();
    const account = codexAccountRing(root)[0];
    writeLogin(path.join(root, '.codex', 'auth.json'), 'invented-host-refresh');
    fs.mkdirSync(path.join(account.hostHome, 'credential'), { recursive: true });
    fs.symlinkSync(path.join(root, '.codex', 'auth.json'), path.join(account.hostHome, 'credential', 'auth.json'));
    const fresh = path.join(account.hostHome, '.relogin-x', 'auth.json');
    writeLogin(fresh, 'invented-new-refresh');

    await expect(
      installCodexContainerLogin(account, fresh, { homedir: root, mounters: async () => [] }),
    ).rejects.toThrow(/not a regular file/);
    fs.rmSync(path.join(account.hostHome, 'credential'), { recursive: true });

    await installCodexContainerLogin(account, fresh, { homedir: root, mounters: async () => [] });

    const credential = path.join(account.hostHome, 'credential', 'auth.json');
    expect(fs.lstatSync(credential).isFile()).toBe(true);
    expect(fs.readFileSync(credential, 'utf8')).toContain('invented-new-refresh');
    expect(fs.readFileSync(path.join(root, '.codex', 'auth.json'), 'utf8')).toContain('invented-host-refresh');
    expect(fs.readlinkSync(path.join(account.hostHome, 'auth.json'))).toBe(path.join('credential', 'auth.json'));
    expect(fs.existsSync(fresh)).toBe(false);
    expect(fs.readdirSync(path.join(account.hostHome, 'credential'))).toEqual(['auth.json']);
  });

  it('replaces a legacy plain auth.json with the link, leaving one login', async () => {
    const { root, account } = freshLogin();
    const fresh = path.join(account.hostHome, '.relogin-x', 'auth.json');
    writeLogin(fresh, 'invented-new-refresh');
    await installCodexContainerLogin(account, fresh, { homedir: root, mounters: async () => [] });
    expect(fs.readlinkSync(path.join(account.hostHome, 'auth.json'))).toBe(path.join('credential', 'auth.json'));
    expect(fs.readFileSync(path.join(account.hostHome, 'credential', 'auth.json'), 'utf8')).toContain('invented-new');
    expect(await prepare(root, account)).toBe(path.join(account.hostHome, 'credential'));
  });

  it('replaces an old login it never reads: a broken one, or one that duplicates a host sign-in', async () => {
    for (const plant of [
      (home: string) => fs.writeFileSync(path.join(home, 'auth.json'), 'not json'),
      (home: string, root: string) =>
        fs.copyFileSync(path.join(root, '.codex', 'auth.json'), path.join(home, 'auth.json')),
    ]) {
      const { root, account } = freshLogin();
      await prepare(root, account).catch(() => undefined);
      plant(account.hostHome, root);
      const fresh = path.join(account.hostHome, '.relogin-x', 'auth.json');
      writeLogin(fresh, 'invented-new-refresh');
      await installCodexContainerLogin(account, fresh, { homedir: root, mounters: async () => [] });
      expect(fs.readFileSync(path.join(account.hostHome, 'credential', 'auth.json'), 'utf8')).toContain('invented-new');
      expect(fs.readFileSync(path.join(root, '.codex', 'auth.json'), 'utf8')).toContain('invented-host-refresh');
      expect(await prepare(root, account)).toBe(path.join(account.hostHome, 'credential'));
    }
  });

  it('finishes an install a crash left staged, and leaves a settled login alone', async () => {
    const { root, account } = freshLogin();
    await prepare(root, account);
    expect(finishCodexLoginInstall(account)).toBe(false);
    writeLogin(path.join(account.hostHome, 'credential', '.auth.json.install'), 'invented-staged-refresh');
    expect(finishCodexLoginInstall(account)).toBe(true);
    expect(fs.readFileSync(path.join(account.hostHome, 'credential', 'auth.json'), 'utf8')).toContain(
      'invented-staged',
    );
    expect(fs.readdirSync(path.join(account.hostHome, 'credential'))).toEqual(['auth.json']);
  });

  it('refuses while a container still mounts the login, or when the new sign-in is a host session login', async () => {
    const root = tempRoot();
    const account = codexAccountRing(root)[0];
    writeLogin(path.join(root, '.codex', 'auth.json'), 'invented-host-refresh');
    const fresh = path.join(account.hostHome, '.relogin-x', 'auth.json');
    writeLogin(fresh, 'invented-new-refresh');
    await expect(
      installCodexContainerLogin(account, fresh, { homedir: root, mounters: async () => ['container nc-1'] }),
    ).rejects.toThrow(/container nc-1 still mounts the login/);
    writeLogin(fresh, 'invented-host-refresh');
    await expect(
      installCodexContainerLogin(account, fresh, { homedir: root, mounters: async () => [] }),
    ).rejects.toThrow(/same sign-in as the host session's/);
    expect(fs.existsSync(path.join(account.hostHome, 'credential'))).toBe(false);
  });
});

describe('scrubSessionCodexCredentials', () => {
  it("removes copied tokens, refresh temps and Codex's save temps, keeps links, never follows one", () => {
    const root = tempRoot();
    const session = path.join(root, 'sess');
    const outside = path.join(root, 'outside');
    writeLogin(path.join(outside, 'auth.json'), 'invented-outside');
    for (const home of ['codex', 'codex-peer', 'codex-fallbacks/1']) {
      writeLogin(path.join(session, home, 'auth.json'), 'copy');
    }
    fs.writeFileSync(path.join(session, 'codex', '.auth.json.refresh-1-2'), 'copy');
    fs.writeFileSync(path.join(session, 'codex-peer', '.auth-Ab12Cd'), 'copy');
    fs.symlinkSync('/home/node/.codex-logins/1/auth.lock', path.join(session, 'codex-fallbacks', '1', 'auth.lock'));
    fs.symlinkSync(outside, path.join(session, 'codex-fallbacks', '2'), 'dir');
    fs.mkdirSync(path.join(session, 'codex', '.auth-backup'));

    scrubSessionCodexCredentials(session);

    expect(fs.lstatSync(path.join(session, 'codex', '.auth-backup')).isDirectory()).toBe(true);
    for (const home of ['codex', 'codex-peer', 'codex-fallbacks/1']) {
      expect(fs.existsSync(path.join(session, home, 'auth.json'))).toBe(false);
    }
    expect(fs.existsSync(path.join(session, 'codex', '.auth.json.refresh-1-2'))).toBe(false);
    expect(fs.existsSync(path.join(session, 'codex-peer', '.auth-Ab12Cd'))).toBe(false);
    expect(fs.readlinkSync(path.join(session, 'codex-fallbacks', '1', 'auth.lock'))).toBe(
      '/home/node/.codex-logins/1/auth.lock',
    );
    expect(fs.existsSync(path.join(outside, 'auth.json'))).toBe(true);
  });
});

describe('host Codex login reach', () => {
  it('refuses a mount that is, sits in, contains or aliases a protected path, or a host login target; admits only credential dirs', () => {
    const root = tempRoot();
    writeLogin(path.join(root, '.codex', 'auth.json'), 'invented-host');
    writeLogin(path.join(root, 'target', 'auth.json'), 'invented-secondary');
    fs.mkdirSync(path.join(root, '.codex-host-secondary'));
    fs.symlinkSync(path.join(root, 'target', 'auth.json'), path.join(root, '.codex-host-secondary', 'auth.json'));
    fs.mkdirSync(path.join(root, '.codex-containers-primary', 'credential'), { recursive: true });
    fs.symlinkSync(path.join(root, '.codex'), path.join(root, 'alias'), 'dir');
    fs.mkdirSync(path.join(root, 'work'));
    const check = (hostPath: string) => () => assertNoHostCodexLoginMount([{ hostPath }], root);
    for (const reaching of [
      path.join(root, '.codex'),
      path.join(root, '.codex', 'auth.json'),
      root,
      '/',
      path.join(root, 'alias'),
      path.join(root, 'target'),
      path.join(root, '.codex-containers-primary'),
    ]) {
      expect(check(reaching), reaching).toThrow(/reaches a host Codex login/);
    }
    // A stray file named like a home (a probe's error log) is no home, and must not fail the check.
    fs.writeFileSync(path.join(root, '.codex.probe.err'), 'not a home');
    expect(check(path.join(root, '.codex-containers-primary', 'credential'))).not.toThrow();
    expect(check(path.join(root, 'work'))).not.toThrow();
  });

  it("protects a login link's target file, not the tree around it, and survives a home it cannot read", () => {
    const root = tempRoot();
    writeLogin(path.join(root, 'loose-auth.json'), 'invented-loose');
    fs.mkdirSync(path.join(root, '.codex'));
    fs.symlinkSync(path.join(root, 'loose-auth.json'), path.join(root, '.codex', 'auth.json'));
    fs.mkdirSync(path.join(root, 'work'));
    fs.mkdirSync(path.join(root, '.codex-backup'), { mode: 0o000 });
    const check = (hostPath: string) => () => assertNoHostCodexLoginMount([{ hostPath }], root);
    try {
      expect(check(path.join(root, 'work'))).not.toThrow();
      expect(check(path.join(root, 'loose-auth.json'))).toThrow(/reaches a host Codex login/);
      expect(check(path.join(root, '.codex-backup'))).toThrow(/reaches a host Codex login/);
    } finally {
      fs.chmodSync(path.join(root, '.codex-backup'), 0o700);
    }
  });

  it('only reports a CODEX_HOME a unit or the environment sets outside the listed homes, never enforces it', () => {
    const root = tempRoot();
    const user = path.join(root, '.config', 'systemd', 'user');
    fs.mkdirSync(user, { recursive: true });
    const quoted = `ExecStart=/bin/sh -c 'export CODEX_HOME="/srv/Codex (Host)"; exec codex'`;
    const spaced = 'ExecStart=/usr/bin/env "CODEX_HOME=/srv/Codex Host" codex';
    const withToken = 'Environment="CODEX_HOME=/srv/other" SERVICE_TOKEN=invented-unit-token';
    fs.writeFileSync(path.join(user, 'agent.service'), `[Service]\n${quoted}\n${spaced}\n${withToken}\n`);
    fs.writeFileSync(
      path.join(user, 'listed.service'),
      '[Service]\nEnvironment=CODEX_HOME=%h/.codex-secondary\nExecStart=/usr/bin/env CODEX_HOME=$HOME/.codex codex\n',
    );
    const service = path.join(user, 'agent.service');
    const found = unlistedCodexHomeSettings(root, { CODEX_HOME: '/srv/process-home' });
    // The host's own system unit directories are scanned too; only this test's files are asserted.
    expect(found.filter((s) => !/^\/(etc|run)\//.test(s.source))).toEqual([
      { source: service, line: 2 },
      { source: service, line: 3 },
      { source: service, line: 4 },
      { source: 'host process environment (CODEX_HOME)', line: null },
    ]);
    // Neither is protected, and neither protects a neighbour: a mount at /srv/Codex is not a Codex login.
    expect(hostSessionHomes(root).some((home) => home.startsWith('/srv'))).toBe(false);
    expect(() => assertNoHostCodexLoginMount([{ hostPath: '/srv/Codex' }], root)).not.toThrow();

    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    warnUnlistedCodexHomes(root, { CODEX_HOME: '/srv/process-home' });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^A CODEX_HOME outside the host Codex home list/), {
      source: service,
      line: 4,
      fix: 'move that login to a ~/.codex* home',
    });
    // Never a line's contents: the token beside the home stays out of the log.
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/invented-unit-token|\/srv\//);
  });
});

describe('spawn-bound login ids', () => {
  beforeEach(async () => {
    await initMigratedTestDb();
    const now = new Date().toISOString();
    await createAgentGroup({
      id: 'ag-login',
      name: 'Login fixture',
      folder: 'login-fixture',
      agent_provider: null,
      created_at: now,
    });
    await createSession({
      id: 'sess-1',
      agent_group_id: 'ag-login',
      messaging_group_id: null,
      thread_id: 'sess-1',
      agent_provider: 'codex',
      status: 'active',
      container_status: 'running',
      last_active: now,
      created_at: now,
    });
  });

  afterEach(closeDb);

  it('gives each mounted login an id that only the session it was issued to can quote', async () => {
    const root = tempRoot();
    const [primary, secondary] = codexAccountRing(root);
    const scoped = workgroupCodexAccount('example-retail', root)!;
    const accounts = mountedCodexAccounts(
      [
        { hostPath: path.join(scoped.hostHome, 'credential'), containerPath: primary.loginMountPath },
        { hostPath: path.join(secondary.hostHome, 'credential'), containerPath: secondary.loginMountPath },
        { hostPath: '/data/x', containerPath: '/workspace/other' },
      ],
      root,
    );
    const ids = await issueCodexLoginIds('sess-1', accounts);
    expect(Object.keys(ids)).toEqual(['/home/node/.codex', '/home/node/.codex-fallback-1']);
    expect((await codexLoginForReport('sess-1', ids['/home/node/.codex']))?.hostHome).toBe(scoped.hostHome);
    const id = ids['/home/node/.codex-fallback-1'];
    expect((await codexLoginForReport('sess-1', id))?.hostHome).toBe(path.join(root, '.codex-containers-secondary'));
    expect(await codexLoginForReport('sess-2', id)).toBeNull();
    expect(await codexLoginForReport('sess-1', undefined)).toBeNull();
    expect(await codexLoginForReport('sess-1', 'made-up')).toBeNull();
  });

  it('lets neither an id nor a quota mark outlive a re-login of that login', async () => {
    const { account } = freshLogin();
    const [id] = Object.values(await issueCodexLoginIds('sess-1', [account]));
    const report = await codexLoginForReport('sess-1', id);
    expect(report?.hostHome).toBe(account.hostHome);
    markCodexAccountExhausted(account.hostHome, Date.now(), null, report!.generation);
    expect(isCodexAccountExhausted(account.hostHome)).toBe(true);

    fs.mkdirSync(path.join(account.hostHome, 'credential'), { recursive: true });
    writeLogin(path.join(account.hostHome, 'credential', '.auth.json.install'), 'invented-new-refresh');
    finishCodexLoginInstall(account);

    expect(isCodexAccountExhausted(account.hostHome)).toBe(false);
    expect(await codexLoginForReport('sess-1', id)).toBeNull();
  });
});

it('flags reserved host config and a process environment alias without printing credentials', () => {
  const root = tempRoot();
  const scoped = workgroupCodexAccount('example-retail', root)!;
  fs.mkdirSync(scoped.hostHome);
  const alias = path.join(root, '.codex-alias');
  fs.symlinkSync(scoped.hostHome, alias);
  const dir = path.join(root, '.config', 'environment.d');
  fs.mkdirSync(dir, { recursive: true });
  const source = path.join(dir, 'agent.conf');
  fs.writeFileSync(source, 'CODEX_HOME=%h/.codex-containers-workgroup-example-retail\n');
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
  warnUnlistedCodexHomes(root, { CODEX_HOME: alias });
  for (const setting of [
    { source, line: 1 },
    { source: 'host process environment (CODEX_HOME)', line: null },
  ]) {
    expect(warn).toHaveBeenCalledWith('Host CODEX_HOME points at a container-only workgroup login', {
      ...setting,
      fix: 'select a host Codex home',
    });
  }
});
