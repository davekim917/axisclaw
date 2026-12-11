#!/usr/bin/env node
// Loads a takeover login into agent-browser and puts back the Firebase Auth sign-in that `state load` cannot carry
// (it restores cookies and Web Storage only).
//
//   node state-restore.mjs <state.json> <app-url>
//
// Exit 0: loaded, and any Firebase sign-in in the file survived reopening the app, which landed on exactly the URL
// opened (query aside). Exit 1: it did not, with the reason on stderr. Exit 2: bad arguments or file. Exit 3: the
// record held but the app landed elsewhere, possibly its sign-in route, so the sign-in is unverified. Nothing printed quotes a record, a query string or browser text.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const FIREBASE_AUTH_DB = 'firebaseLocalStorageDb';
const FIREBASE_STORE = 'firebaseLocalStorage';
const FIREBASE_KEY_PATH = 'fbase_key';
const AUTH_USER_PREFIX = 'firebase:authUser:';
// Firebase polls IndexedDB every 800 ms; two polls let it read, or overwrite, what was just written.
export const SETTLE_MS = 2000;
const READY_TIMEOUT_MS = 15_000;
const READY_POLL_MS = 500;
const PAGE_TIMEOUT_MS = 5_000;
const AB_TIMEOUT_MS = 60_000;

export class RestoreError extends Error {}
export class UnverifiedError extends RestoreError {}

/**
 * Runs in the page. Opens the app's existing database at its saved version and never creates, upgrades or deletes
 * one: a database this created would be empty, and Firebase deletes and recreates a database without its store.
 * A write that throws part-way is aborted. One that times out may still commit, so its outcome is read back, not assumed.
 */
export async function pageIdb({ op, origin, name, version, store: storeName, keyPath, userPrefix, records, timeoutMs }, sameRecord) {
  const answer = (status, extra) => ({ status, href: location.href, ...extra });
  if (location.origin !== origin) return answer('elsewhere');
  let cancelled = false;
  let tx = null;
  const run = async () => {
    const info = (await indexedDB.databases()).find((d) => d.name === name);
    if (!info) return answer('absent');
    if (info.version !== version) return answer('version', { found: info.version });
    const opened = await new Promise((resolve) => {
      const r = indexedDB.open(name, version);
      r.onupgradeneeded = () => {
        r.transaction.abort();
        resolve({ status: 'absent' });
      };
      r.onblocked = () => resolve({ status: 'blocked' });
      r.onsuccess = () => {
        if (cancelled) r.result.close();
        else resolve({ db: r.result });
      };
      r.onerror = () => resolve({ status: 'error' });
    });
    if (!opened.db) return answer(opened.status);
    const db = opened.db;
    try {
      if (!db.objectStoreNames.contains(storeName)) return answer('store');
      tx = db.transaction(storeName, op === 'write' ? 'readwrite' : 'readonly');
      const finished = new Promise((resolve) => {
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
      });
      const store = tx.objectStore(storeName);
      if (store.keyPath !== keyPath) {
        tx.abort();
        await finished;
        return answer('store');
      }
      const reads = [];
      try {
        for (const record of records) {
          if (op === 'write') store.put(record.value);
          else reads.push([record.value, store.get(record.value[keyPath])]);
        }
      } catch {
        tx.abort();
        await finished;
        return answer('error');
      }
      if (!(await finished)) return answer('error');
      if (op === 'write') return answer('written');
      const missing = reads.filter(([, r]) => r.result === undefined).length;
      // The same key holding another user is a different sign-in, even though a record is there.
      const who = (record) => {
        const user = record && typeof record.value === 'object' && record.value ? record.value : {};
        return JSON.stringify([user.uid, user.tenantId ?? null]);
      };
      const changed = reads.filter(
        ([saved, r]) => r.result !== undefined && saved[keyPath].startsWith(userPrefix) && who(saved) !== who(r.result),
      ).length;
      const exact = reads.every(([saved, r]) => sameRecord(r.result, saved));
      return answer(missing > 0 ? 'missing' : changed > 0 ? 'changed' : 'present', { exact });
    } finally {
      db.close();
    }
  };
  const timeout = new Promise((resolve) =>
    setTimeout(() => {
      cancelled = true;
      try {
        tx?.abort();
      } catch {}
      resolve(answer('timeout'));
    }, timeoutMs),
  );
  return Promise.race([run().catch(() => answer('error')), timeout]);
}

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Any other database in the file is never written. */
export function firebasePlan(state, target) {
  const carrying = (Array.isArray(state?.origins) ? state.origins : []).filter(
    (o) => Array.isArray(o?.indexedDB) && o.indexedDB.some((db) => db?.name === FIREBASE_AUTH_DB),
  );
  if (carrying.length === 0) return null;
  const mine = carrying.find((o) => {
    try {
      return new URL(o.origin).origin === target.origin;
    } catch {
      return false;
    }
  });
  if (!mine) {
    throw new RestoreError(
      `this file's Firebase sign-in is for another origin than ${target.origin}; pass the app URL the takeover was for`,
    );
  }
  const database = mine.indexedDB.find((db) => db?.name === FIREBASE_AUTH_DB);
  const store = Array.isArray(database.stores) && database.stores.find((s) => s?.name === FIREBASE_STORE);
  const valid =
    Number.isInteger(database.version) &&
    store &&
    store.keyPath === FIREBASE_KEY_PATH &&
    Array.isArray(store.records) &&
    store.records.every((r) => isObject(r?.value) && typeof r.value[FIREBASE_KEY_PATH] === 'string') &&
    store.records.some(
      (r) =>
        r.value[FIREBASE_KEY_PATH].startsWith(AUTH_USER_PREFIX) &&
        isObject(r.value.value) &&
        typeof r.value.value.uid === 'string' &&
        r.value.value.uid !== '',
    );
  if (!valid) throw new RestoreError("this file's Firebase sign-in record is malformed; start a new takeover");
  return {
    origin: target.origin,
    name: FIREBASE_AUTH_DB,
    version: database.version,
    store: FIREBASE_STORE,
    keyPath: FIREBASE_KEY_PATH,
    userPrefix: AUTH_USER_PREFIX,
    records: store.records,
  };
}

function originText(href) {
  try {
    return new URL(href).origin;
  } catch {
    return 'an unreadable address';
  }
}

function reason(result, plan) {
  switch (result.status) {
    case 'absent':
      return `the page never opened its Firebase Auth database (is ${plan.origin} the app's own origin?)`;
    case 'version':
      return `the page's Firebase database is at version ${result.found}, the saved one at ${plan.version}, and a restore never changes a version`;
    case 'store':
      return "the page's Firebase database has a different layout from the saved one";
    case 'blocked':
      return 'another connection blocked opening the Firebase database';
    case 'elsewhere':
      return `the page is on ${originText(result.href)}, not ${plan.origin}`;
    case 'timeout':
      return 'the Firebase database did not answer in time';
    case 'missing':
      return 'the record is not in the database';
    case 'changed':
      return 'the database now holds a different user';
    default:
      return 'the browser refused to read or write the Firebase database';
  }
}

/** An app may add or drop a query freely, but its fragment can be the route, so the comparison keeps it. */
function withoutQuery(href) {
  try {
    const url = new URL(href);
    url.search = '';
    return url.href;
  } catch {
    return 'an unreadable address';
  }
}

/** What a diagnostic may print: a query or fragment can carry a sign-in code or an OAuth access token. */
function originAndPath(href) {
  try {
    const url = new URL(href);
    return url.origin + url.pathname;
  } catch {
    return 'an unreadable address';
  }
}

/**
 * Whether two records serialise to the same JSON with their keys sorted. Arrays stay as JSON writes them, so a hole
 * reads as null and never matches a present element. Runs in the page (its source is sent with each read), so it must
 * not reference anything outside itself.
 */
export function sameRecord(a, b) {
  const canonical = (value) =>
    JSON.stringify(value, (_key, v) =>
      v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]))
        : v,
    );
  try {
    return canonical(a) === canonical(b);
  } catch {
    return false;
  }
}

const settledStatuses = ['present', 'missing', 'changed'];

async function settled(page, plan, sleep) {
  let last;
  for (let waited = 0; ; waited += READY_POLL_MS) {
    last = await page({ op: 'read', ...plan });
    if (settledStatuses.includes(last.status)) break;
    if (!['absent', 'elsewhere', 'timeout'].includes(last.status) || waited >= READY_TIMEOUT_MS) {
      throw new RestoreError(reason(last, plan));
    }
    await sleep(READY_POLL_MS);
  }
  await sleep(SETTLE_MS);
  return page({ op: 'read', ...plan });
}

async function write(page, plan, sleep) {
  const result = await page({ op: 'write', ...plan });
  if (result.status === 'written') return;
  if (result.status !== 'timeout') throw new RestoreError(reason(result, plan));
  await sleep(SETTLE_MS);
  const check = await page({ op: 'read', ...plan });
  if (check.status !== 'present' || check.exact !== true) {
    throw new RestoreError('a write to the Firebase database did not finish in time, and whether it was stored is unknown');
  }
}

async function loadState(ab, statePath) {
  let reply;
  try {
    reply = JSON.parse(await ab(['--json', 'state', 'load', statePath]));
  } catch (err) {
    if (err instanceof RestoreError) throw err;
    throw new RestoreError('agent-browser state load answered in an unexpected form');
  }
  if (reply?.success !== true || reply.data?.loaded !== true) {
    throw new RestoreError('agent-browser did not load the saved cookies and Web Storage');
  }
  const skipped = Array.isArray(reply.data.skippedOrigins) ? reply.data.skippedOrigins.length : 0;
  return skipped === 0
    ? ''
    : ` Web Storage for ${skipped} saved origin(s) was NOT loaded, because agent-browser could not open that origin.`;
}

export async function restore({ statePath, state, url, ab, page, sleep }) {
  let target;
  try {
    target = new URL(url);
  } catch {
    throw new RestoreError('the app URL is not an absolute URL');
  }
  const plan = firebasePlan(state, target);
  const partial = await loadState(ab, statePath);
  try {
    await ab(['open', target.href]);
    if (!plan) {
      return `Loaded cookies and Web Storage; this file holds no Firebase sign-in.${partial} Check the page shows you signed in.`;
    }
    return `${await restoreFirebase({ target, plan, ab, page, sleep })}${partial} Check the page shows you signed in.`;
  } catch (err) {
    if (err instanceof RestoreError && partial) {
      const Kind = err instanceof UnverifiedError ? UnverifiedError : RestoreError;
      throw new Kind(`${err.message}.${partial.replace(/\.$/, '')}`);
    }
    throw err;
  }
}

async function restoreFirebase({ target, plan, ab, page, sleep }) {
  await settled(page, plan, sleep);
  await write(page, plan, sleep);
  await sleep(SETTLE_MS);
  let check = await page({ op: 'read', ...plan });
  if (check.status === 'missing' || check.status === 'changed') {
    // The app was still starting up and wrote its signed-out state over the record.
    await sleep(SETTLE_MS);
    await write(page, plan, sleep);
    await sleep(SETTLE_MS);
    check = await page({ op: 'read', ...plan });
  }
  if (check.status !== 'present') throw new RestoreError(`after writing it, ${reason(check, plan)}`);

  // Reopens the URL rather than reloading: a signed-out app has usually redirected to its own sign-in page by now.
  // Leaving first forces a fresh load: opening a URL that differs from the page only in its fragment never reloads it.
  await ab(['open', 'about:blank']);
  await ab(['open', target.href]);
  const after = await settled(page, plan, sleep);
  if (after.status === 'missing') {
    throw new RestoreError(
      'the app removed the restored sign-in when it was reopened, so its session has likely expired or been revoked',
    );
  }
  if (after.status !== 'present') throw new RestoreError(`after reopening the app, ${reason(after, plan)}`);
  if (withoutQuery(after.href) !== withoutQuery(target.href)) {
    throw new UnverifiedError(
      `the record held, but after reopening the app it landed on ${originAndPath(after.href)}, not the URL opened`,
    );
  }
  return `Restored the Firebase sign-in: after reopening the app it landed on the URL opened, with the same user's record.`;
}

function agentBrowser(args, input) {
  const command = args.find((a) => !a.startsWith('--')) ?? 'command';
  return new Promise((resolve, reject) => {
    const child = spawn('agent-browser', args, { stdio: ['pipe', 'pipe', 'ignore'] });
    let stdout = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), AB_TIMEOUT_MS);
    child.stdout.on('data', (d) => (stdout += d));
    child.on('error', () => {
      clearTimeout(timer);
      reject(new RestoreError('agent-browser could not be started'));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      // Its error text can quote the page, so only the command is named.
      if (code === 0) resolve(stdout);
      else reject(new RestoreError(`agent-browser ${command} failed`));
    });
    child.stdin.end(input ?? '');
  });
}

/** Sends the script on stdin: the records can pass the kernel's limit on one command-line argument. */
export async function evalPage(ab, args) {
  let reply;
  try {
    reply = JSON.parse(
      await ab(
        ['--json', 'eval', '--stdin'],
        `(${pageIdb})(${JSON.stringify({ ...args, timeoutMs: PAGE_TIMEOUT_MS })}, ${sameRecord})`,
      ),
    );
  } catch {
    throw new RestoreError('agent-browser could not run the Firebase restore in the page');
  }
  if (reply?.success !== true) throw new RestoreError('agent-browser could not run the Firebase restore in the page');
  return reply.data.result;
}

const realDeps = {
  ab: agentBrowser,
  page: (args) => evalPage(agentBrowser, args),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  stdout: (s) => {
    process.stdout.write(s);
  },
  stderr: (s) => {
    process.stderr.write(s);
  },
};

/** The command line: returns the exit code. `deps` replaces agent-browser, the clock and the output streams. */
export async function main(argv, deps = realDeps) {
  const { ab, page, sleep, stdout, stderr } = { ...realDeps, ...deps };
  const [statePath, url] = argv;
  if (!statePath || !url || argv.length !== 2) {
    stderr('Usage: node state-restore.mjs <state.json> <app-url>\n');
    return 2;
  }
  let bytes;
  let state;
  try {
    bytes = fs.readFileSync(statePath);
    state = JSON.parse(bytes.toString('utf8'));
  } catch {
    stderr(`Cannot read ${statePath} as a saved login.\n`);
    return 2;
  }
  // agent-browser loads from a private copy of the bytes read here, so a takeover finished meanwhile cannot mix in.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'state-restore-'));
  const snapshot = path.join(dir, 'state.json');
  try {
    fs.writeFileSync(snapshot, bytes, { mode: 0o600 });
    const message = await restore({
      statePath: snapshot,
      state,
      url,
      ab,
      page,
      sleep,
    });
    stdout(`${message}\n`);
    return 0;
  } catch (err) {
    if (err instanceof UnverifiedError) {
      stderr(`Sign-in UNVERIFIED: ${err.message}. Take a snapshot to see where you are.\n`);
      return 3;
    }
    if (!(err instanceof RestoreError)) throw err;
    stderr(`Sign-in NOT restored: ${err.message}.\n`);
    return 1;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
