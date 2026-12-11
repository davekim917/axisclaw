/**
 * The restore half of carrying a Firebase sign-in through a browser takeover
 * (container/skills/agent-browser/scripts/state-restore.mjs). The page is a
 * fake that models an app's Firebase database; the in-page code itself is
 * exercised only against a real page, which this lane has no browser for.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, describe, expect, it } from 'vitest';

import { FIREBASE_AUTH_DB as HOST_DB } from '../src/modules/browser-takeover/indexed-db.js';
import { FIREBASE_AUTH_DB, RestoreError, evalPage, main, restore, sameRecord } from './skills/agent-browser/scripts/state-restore.mjs';

const APP = 'https://app.example.com/home';
const RECORD = { fbase_key: 'firebase:authUser:k:[DEFAULT]', value: { uid: 'u1' } };
const firebaseDb = (version = 1) => ({
  name: FIREBASE_AUTH_DB,
  version,
  stores: [{ name: 'firebaseLocalStorage', autoIncrement: false, keyPath: 'fbase_key', records: [{ value: RECORD }], indexes: [] }],
});
const STATE = {
  cookies: [],
  origins: [{ origin: 'https://app.example.com', localStorage: [], indexedDB: [firebaseDb()] }],
};

interface PageArgs {
  op: 'read' | 'write';
  origin: string;
  name: string;
  version: number;
  keyPath: string;
  records: Array<{ value: { fbase_key: string; value: { uid: string } } }>;
}

/**
 * An app's Firebase database, keyed like the real one. Its start-up overwrites the first `wipes` writes with its
 * signed-out state; on reopening it can drop the sign-in (a revoked session), put another user in its place, or land
 * elsewhere.
 */
function fakeBrowser(
  opts: {
    wipes?: number;
    dropOnReopen?: boolean;
    otherUserOnReopen?: boolean;
    reopenTo?: string;
    dbVersion?: number;
    skippedOrigins?: string[];
    writeTimeout?: 'stores' | 'drops';
    stored?: { fbase_key: string; value: { uid: string; refreshToken?: string } };
  } = {},
) {
  const calls: string[] = [];
  const pageArgs: PageArgs[] = [];
  const db = new Map<string, { fbase_key: string; value: { uid: string } }>();
  let href = 'about:blank';
  let opens = 0;
  let wipes = opts.wipes ?? 0;
  if (opts.stored) db.set(opts.stored.fbase_key, opts.stored);
  const ab = async (args: string[]) => {
    calls.push(args.join(' '));
    if (args[0] === 'open') {
      const dropFragment = (u: string) => u.split('#')[0];
      // Opening a URL with a fragment on the page it already shows is a same-document navigation: no reload.
      const reloads = !args[1].includes('#') || dropFragment(args[1]) !== dropFragment(href);
      if (args[1] !== 'about:blank') opens += 1;
      href = opens > 1 && opts.reopenTo ? opts.reopenTo : args[1];
      if (reloads && opens > 1 && opts.dropOnReopen) db.clear();
      if (reloads && opens > 1 && opts.otherUserOnReopen) db.set(RECORD.fbase_key, { ...RECORD, value: { uid: 'someone-else' } });
    }
    if (args.includes('state')) {
      return JSON.stringify({ success: true, data: { loaded: true, skippedOrigins: opts.skippedOrigins ?? [] } });
    }
    return '';
  };
  const page = async (args: PageArgs) => {
    calls.push(`page ${args.op}`);
    pageArgs.push(args);
    if (new URL(href).origin !== args.origin) return { status: 'elsewhere', href };
    if ((opts.dbVersion ?? 1) !== args.version) return { status: 'version', found: opts.dbVersion, href };
    if (args.op === 'write') {
      if (opts.writeTimeout) {
        if (opts.writeTimeout === 'stores') for (const r of args.records) db.set(r.value.fbase_key, r.value);
        return { status: 'timeout', href };
      }
      if (wipes > 0) wipes -= 1;
      else for (const r of args.records) db.set(r.value[args.keyPath as 'fbase_key'], r.value);
      return { status: 'written', href };
    }
    const stored = args.records.map((r) => db.get(r.value.fbase_key));
    if (stored.some((s) => s === undefined)) return { status: 'missing', href };
    const same = args.records.every((r, i) => stored[i]!.value.uid === r.value.value.uid);
    const exact = args.records.every((r, i) => sameRecord(stored[i], r.value));
    return { status: same ? 'present' : 'changed', href, exact };
  };
  return { calls, pageArgs, db, ab, page, sleep: async () => {} };
}

const run = (b: ReturnType<typeof fakeBrowser>, state: unknown = STATE, url = APP) =>
  restore({ statePath: '/tmp/snapshot/state.json', state, url, ab: b.ab, page: b.page, sleep: b.sleep });

describe('state-restore', () => {
  it('names the same database the host exports', () => {
    expect(FIREBASE_AUTH_DB).toBe(HOST_DB);
  });

  it('loads the file, writes the record into the open app, checks it after a pause, then reopens the app', async () => {
    const b = fakeBrowser();
    await expect(run(b)).resolves.toMatch(/^Restored the Firebase sign-in: after reopening the app it landed on the URL opened, with the same user's record\. Check/);
    expect(b.db.get(RECORD.fbase_key)).toEqual(RECORD);
    expect(b.calls.filter((c) => !c.startsWith('page read'))).toEqual([
      '--json state load /tmp/snapshot/state.json',
      `open ${APP}`,
      'page write',
      'open about:blank',
      `open ${APP}`,
    ]);
    expect(b.calls.at(-1)).toBe('page read');
  });

  it("writes once more when the app's start-up overwrites the first write", async () => {
    const b = fakeBrowser({ wipes: 1 });
    await expect(run(b)).resolves.toMatch(/landed on the URL opened/);
    expect(b.db.get(RECORD.fbase_key)).toEqual(RECORD);
    expect(b.calls.filter((c) => c === 'page write')).toHaveLength(2);
  });

  it('fails without reopening when the second write is overwritten too', async () => {
    const b = fakeBrowser({ wipes: 2 });
    await expect(run(b)).rejects.toThrow(/after writing it, the record is not in the database/);
    expect(b.calls.filter((c) => c.startsWith('open'))).toHaveLength(1);
  });

  it('reloads the app when reopening a URL with a fragment, so a revoked session cannot pass on a stale page', async () => {
    const b = fakeBrowser({ dropOnReopen: true });
    await expect(run(b, STATE, 'https://app.example.com/#/home')).rejects.toThrow(/removed the restored sign-in/);
  });

  it('fails plainly when the app drops the sign-in on reopening', async () => {
    await expect(run(fakeBrowser({ dropOnReopen: true }))).rejects.toThrow(/removed the restored sign-in when it was reopened/);
  });

  it('fails when reopening lands on another origin', async () => {
    await expect(run(fakeBrowser({ reopenTo: 'https://login.idp.example/start?code=secret' }))).rejects.toThrow(
      /^the page is on https:\/\/login\.idp\.example, not https:\/\/app\.example\.com$/,
    );
  });

  it('does not take credit for an older record of the same user when a write timed out', async () => {
    const older = { ...RECORD, value: { uid: 'u1', refreshToken: 'older-token' } };
    const b = fakeBrowser({ writeTimeout: 'drops', stored: older });
    await expect(run(b)).rejects.toThrow(/did not finish in time, and whether it was stored is unknown/);
    expect(b.db.get(RECORD.fbase_key)).toEqual(older);
  });

  it.each([
    ['stored', true, /landed on the URL opened/],
    ['not stored', false, null],
  ])('reads back a write that timed out, and goes on only if it was %s', async (_label, lands, outcome) => {
    const b = fakeBrowser({ writeTimeout: lands ? 'stores' : 'drops' });
    if (outcome) await expect(run(b)).resolves.toMatch(outcome);
    else await expect(run(b)).rejects.toThrow(/did not finish in time, and whether it was stored is unknown/);
  });

  it("never writes into the app's database at another version", async () => {
    const b = fakeBrowser({ dbVersion: 2 });
    await expect(run(b)).rejects.toThrow(/version 2, the saved one at 1/);
    expect(b.calls).not.toContain('page write');
  });

  it('touches only the Firebase database when the file carries others', async () => {
    const b = fakeBrowser();
    const state = {
      cookies: [],
      origins: [{ origin: 'https://app.example.com', localStorage: [], indexedDB: [{ ...firebaseDb(), name: 'appData' }, firebaseDb()] }],
    };
    await run(b, state);
    expect(new Set(b.pageArgs.map((a) => a.name))).toEqual(new Set([FIREBASE_AUTH_DB]));
  });

  it("refuses a file whose Firebase sign-in is for another origin, before loading anything", async () => {
    const b = fakeBrowser();
    await expect(run(b, STATE, 'https://other.example.com/')).rejects.toBeInstanceOf(RestoreError);
    expect(b.calls).toEqual([]);
  });

  it('loads a file with no Firebase sign-in as before, and says it held none', async () => {
    const b = fakeBrowser();
    const plain = { cookies: [], origins: [{ origin: 'https://app.example.com', localStorage: [{ name: 'k', value: 'v' }] }] };
    await expect(run(b, plain)).resolves.toMatch(/holds no Firebase sign-in/);
    expect(b.calls).toEqual(['--json state load /tmp/snapshot/state.json', `open ${APP}`]);
  });
  it('fails when the app holds a different user after reopening', async () => {
    await expect(run(fakeBrowser({ otherUserOnReopen: true }))).rejects.toThrow(/now holds a different user/);
  });

  it('says how many saved origins agent-browser could not load Web Storage for', async () => {
    await expect(run(fakeBrowser({ skippedOrigins: ['https://login.idp.example'] }))).resolves.toMatch(
      /Web Storage for 1 saved origin\(s\) was NOT loaded/,
    );
  });

  it('still names the skipped Web Storage when the Firebase restore then fails', async () => {
    await expect(run(fakeBrowser({ skippedOrigins: ['https://login.idp.example'], dropOnReopen: true }))).rejects.toThrow(
      /removed the restored sign-in.*Web Storage for 1 saved origin\(s\) was NOT loaded/,
    );
  });

  it.each<[string, unknown]>([
    ['no signed-in user', { ...firebaseDb(), stores: [{ ...firebaseDb().stores[0], records: [{ value: { fbase_key: '__sak', value: '1' } }] }] }],
    ['an empty store', { ...firebaseDb(), stores: [{ ...firebaseDb().stores[0], records: [] }] }],
    [
      'a user record holding no user',
      { ...firebaseDb(), stores: [{ ...firebaseDb().stores[0], records: [{ value: { fbase_key: RECORD.fbase_key, value: null } }] }] },
    ],
    ['another layout', { ...firebaseDb(), stores: [{ ...firebaseDb().stores[0], keyPath: 'id' }] }],
  ])('refuses a Firebase database with %s before loading anything', async (_label, database) => {
    const b = fakeBrowser();
    const state = { cookies: [], origins: [{ origin: 'https://app.example.com', localStorage: [], indexedDB: [database] }] };
    await expect(run(b, state)).rejects.toThrow(/malformed/);
    expect(b.calls).toEqual([]);
  });
});

describe('state-restore on the command line', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  async function cli(url: string, reopenTo?: string) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-cli-'));
    dirs.push(dir);
    const file = path.join(dir, 'example.json');
    fs.writeFileSync(file, JSON.stringify(STATE));
    const b = fakeBrowser(reopenTo ? { reopenTo } : {});
    let out = '';
    let err = '';
    const code = await main([file, url], {
      ab: b.ab,
      page: b.page,
      sleep: b.sleep,
      stdout: (s: string) => {
        out += s;
      },
      stderr: (s: string) => {
        err += s;
      },
    });
    return { code, out, err };
  }

  it('exits 0 when the app lands on exactly the URL opened, whatever its query', async () => {
    const result = await cli('https://app.example.com/#/home', 'https://app.example.com/?session=1#/home');
    expect(result).toMatchObject({ code: 0, err: '' });
    expect(result.out).toMatch(/^Restored the Firebase sign-in/);
  });

  it.each([
    ['a hash route', 'https://app.example.com/#/home', 'https://app.example.com/#/login', 'https://app.example.com/'],
    ['a path', 'https://app.example.com/home', 'https://app.example.com/login?code=SECRET1', 'https://app.example.com/login'],
    [
      'page holding an access token in its fragment',
      'https://app.example.com/#/home',
      'https://app.example.com/callback#access_token=SECRET2',
      'https://app.example.com/callback',
    ],
    [
      'hash route holding a code in its own query',
      'https://app.example.com/#/home',
      'https://app.example.com/#/login?code=SECRET3',
      'https://app.example.com/',
    ],
  ])('exits 3, unverified, when the app moves to another %s', async (_label, opened, landed, shown) => {
    const result = await cli(opened, landed);
    expect(result.code).toBe(3);
    expect(result.out).toBe('');
    expect(result.err).not.toContain('SECRET');
    expect(result.err).toBe(
      `Sign-in UNVERIFIED: the record held, but after reopening the app it landed on ${shown}, not the URL opened. Take a snapshot to see where you are.\n`,
    );
  });
});

describe('sameRecord', () => {
  const saved = {
    fbase_key: 'firebase:authUser:k:[DEFAULT]',
    value: { uid: 'u1', providerData: [{ providerId: 'password' }], stsTokenManager: { refreshToken: 'r1', accessToken: 'a1' } },
  };

  it.each<[string, unknown, boolean]>([
    ['the same record', structuredClone(saved), true],
    [
      'the same record with its keys in another order',
      {
        value: { stsTokenManager: { accessToken: 'a1', refreshToken: 'r1' }, providerData: [{ providerId: 'password' }], uid: 'u1' },
        fbase_key: saved.fbase_key,
      },
      true,
    ],
    ['a stale token for the same user', { ...saved, value: { ...saved.value, stsTokenManager: { refreshToken: 'old', accessToken: 'a1' } } }, false],
    ['a list holding a hole where the saved one holds a provider', { ...saved, value: { ...saved.value, providerData: new Array(1) } }, false],
    ['an extra field', { ...structuredClone(saved), extra: 1 }, false],
    ['a value JSON cannot serialise, without throwing', { ...saved, value: { ...saved.value, n: BigInt(1) } }, false],
  ])('compares %s', (_label, stored, same) => {
    expect(sameRecord(stored, saved)).toBe(same);
  });
});

/** Enough of IndexedDB for a restore read: the database list, open, one store and keyed gets. */
function fakeIndexedDb(stored: Map<string, unknown>) {
  const later = (fn: () => void, ms = 0) => setTimeout(fn, ms);
  return {
    databases: async () => [{ name: FIREBASE_AUTH_DB, version: 1 }],
    open: () => {
      const request: Record<string, unknown> & { onsuccess?: () => void } = {};
      later(() => {
        request.result = {
          objectStoreNames: { contains: (s: string) => s === 'firebaseLocalStorage' },
          transaction: () => {
            const tx: Record<string, unknown> & { oncomplete?: () => void } = {
              objectStore: () => ({
                keyPath: 'fbase_key',
                get: (key: string) => {
                  const get: Record<string, unknown> = {};
                  later(() => {
                    get.result = stored.get(key);
                  });
                  return get;
                },
              }),
            };
            later(() => tx.oncomplete?.(), 5);
            return tx;
          },
          close: () => {},
        };
        request.onsuccess!();
      });
      return request;
    },
  };
}

describe('the read the page runs', () => {
  const saved = { fbase_key: RECORD.fbase_key, value: { uid: 'u1', refreshToken: 'r1' } };
  const plan = {
    origin: 'https://app.example.com',
    name: FIREBASE_AUTH_DB,
    version: 1,
    store: 'firebaseLocalStorage',
    keyPath: 'fbase_key',
    userPrefix: 'firebase:authUser:',
    records: [{ value: saved }],
  };

  async function readWith(stored: unknown) {
    const idb = fakeIndexedDb(new Map([[saved.fbase_key, stored]]));
    const ab = async (_args: string[], script?: string) => {
      const location = { origin: 'https://app.example.com', href: 'https://app.example.com/home' };
      const run = new Function('location', 'indexedDB', `return ${script};`) as (l: unknown, i: unknown) => Promise<unknown>;
      return JSON.stringify({ success: true, data: { result: await run(location, idb) } });
    };
    return evalPage(ab, { op: 'read', ...plan });
  }

  it.each<[string, unknown, boolean]>([
    ['the saved record', { value: { refreshToken: 'r1', uid: 'u1' }, fbase_key: saved.fbase_key }, true],
    ['a stale record of the same user', { ...saved, value: { uid: 'u1', refreshToken: 'older' } }, false],
    ['a record JSON cannot serialise', { ...saved, value: { uid: 'u1', refreshToken: 'r1', n: BigInt(1) } }, false],
  ])('finds %s present, and exact only if it matches', async (_label, stored, exact) => {
    await expect(readWith(stored)).resolves.toMatchObject({ status: 'present', exact });
  });
});
