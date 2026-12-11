// Firebase Auth keeps its signed-in user in IndexedDB, which `agent-browser state save` does not export. The host reads
// that one database from the sidecar page and files it in Playwright's storageState shape (origins[].indexedDB), so the
// origin filter treats it like the rest of that origin's storage and a native reader can later replace the restore script.

/** Firebase Auth's own database. No other database is read: one can hold app data that would reach workgroup siblings. */
export const FIREBASE_AUTH_DB = 'firebaseLocalStorageDb';
const IDB_EXPORT_MAX_BYTES = 64 * 1024;
const PAGE_TIMEOUT_MS = 5_000;
// Firebase's own layout: one store, keyed inline, whose signed-in user sits under this key prefix.
const FIREBASE_STORE = 'firebaseLocalStorage';
const FIREBASE_KEY_PATH = 'fbase_key';
const AUTH_USER_PREFIX = 'firebase:authUser:';

export interface IndexedDbDatabase {
  name: string;
  version: number;
  stores: Array<{
    name: string;
    autoIncrement: boolean;
    keyPath: string;
    records: Array<{ value: Record<string, unknown> }>;
    indexes: never[];
  }>;
}

export type FirebaseAuthExport = { database: IndexedDbDatabase } | { absent: true } | { skipped: string };

const PAGE_READER = `async ({ expectedOrigin, name, store: storeName, maxBytes, timeoutMs }) => {
  const plain = (v) => v === null || (typeof v === 'object' && [Object.prototype, Array.prototype, null].includes(Object.getPrototypeOf(v)));
  // JSON.stringify quietly rewrites what it cannot carry (a Date, a Map, NaN, a hole); the replacer sees each original.
  const toJson = (value) => {
    let carried = true;
    const text = JSON.stringify(value, function (key, v) {
      const original = this[key];
      if (typeof original === 'number' && !Number.isFinite(original)) carried = false;
      else if (typeof original === 'object' && !plain(original)) carried = false;
      else if (Array.isArray(this) && original === undefined) carried = false;
      else if (typeof original === 'function' || typeof original === 'symbol') carried = false;
      return v;
    });
    return carried && text !== undefined ? text : null;
  };
  const origin = location.origin;
  const done = (status, extra) => ({ origin, status, ...extra });
  if (origin !== expectedOrigin) return done('elsewhere');
  let cancelled = false;
  const read = async () => {
    const info = (await indexedDB.databases()).find((d) => d.name === name);
    if (!info) return done('absent');
    const db = await new Promise((resolve, reject) => {
      const r = indexedDB.open(name);
      r.onupgradeneeded = () => r.transaction.abort();
      r.onblocked = () => reject(new Error('blocked'));
      r.onsuccess = () => (cancelled ? r.result.close() : resolve(r.result));
      r.onerror = () => reject(r.error);
    });
    try {
      if (!db.objectStoreNames.contains(storeName)) return done('schema');
      const store = db.transaction(storeName, 'readonly').objectStore(storeName);
      const encoder = new TextEncoder();
      const records = [];
      let bytes = 0;
      const verdict = await new Promise((resolve, reject) => {
        const cursor = store.openCursor();
        cursor.onerror = () => reject(cursor.error);
        cursor.onsuccess = () => {
          const c = cursor.result;
          if (!c) return resolve('ok');
          let text;
          try {
            text = toJson(c.value);
          } catch {
            return resolve('notJson');
          }
          if (text === null) return resolve('notJson');
          bytes += encoder.encode(text).length;
          if (bytes > maxBytes) return resolve('tooLarge');
          records.push({ value: JSON.parse(text) });
          c.continue();
        };
      });
      if (verdict !== 'ok') return done(verdict);
      const database = {
        name,
        version: db.version,
        stores: [{ name: storeName, autoIncrement: store.autoIncrement, keyPath: store.keyPath, records, indexes: [] }],
      };
      return done('ok', { database });
    } finally {
      db.close();
    }
  };
  const timeout = new Promise((resolve) => setTimeout(() => {
    cancelled = true;
    resolve(done('timeout'));
  }, timeoutMs));
  return Promise.race([read().catch(() => done('error')), timeout]);
}`;

export function firebaseExportScript(target: URL): string {
  const args = {
    expectedOrigin: target.origin,
    name: FIREBASE_AUTH_DB,
    store: FIREBASE_STORE,
    maxBytes: IDB_EXPORT_MAX_BYTES,
    timeoutMs: PAGE_TIMEOUT_MS,
  };
  return `(${PAGE_READER})(${JSON.stringify(args)})`;
}

const PAGE_REASONS: Record<string, string> = {
  schema: "its layout is not Firebase Auth's",
  notJson: 'a record holds a value JSON cannot carry',
  tooLarge: `it is larger than ${IDB_EXPORT_MAX_BYTES / 1024} KiB`,
  timeout: `reading it took longer than ${PAGE_TIMEOUT_MS / 1000} seconds`,
  error: 'the browser refused to read it',
};
const MALFORMED = 'the sign-in browser answered in an unexpected form';

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function originOf(url: unknown): string | null {
  try {
    return typeof url === 'string' ? new URL(url).origin : null;
  } catch {
    return null;
  }
}

/** The page is agent-chosen content and can answer anything, so only Firebase Auth's exact layout is accepted. */
function checkedDatabase(raw: unknown): IndexedDbDatabase | null {
  if (!isRecord(raw) || raw.name !== FIREBASE_AUTH_DB || !Array.isArray(raw.stores) || raw.stores.length !== 1)
    return null;
  if (typeof raw.version !== 'number' || !Number.isInteger(raw.version) || raw.version < 1) return null;
  const [store] = raw.stores as unknown[];
  if (!isRecord(store) || store.name !== FIREBASE_STORE || store.keyPath !== FIREBASE_KEY_PATH) return null;
  if (store.autoIncrement !== false || !Array.isArray(store.records)) return null;
  const records: Array<{ value: Record<string, unknown> }> = [];
  for (const r of store.records) {
    if (!isRecord(r) || !isRecord(r.value) || typeof r.value[FIREBASE_KEY_PATH] !== 'string') return null;
    records.push({ value: r.value });
  }
  const stores = [{ name: FIREBASE_STORE, autoIncrement: false, keyPath: FIREBASE_KEY_PATH, records, indexes: [] }];
  return { name: FIREBASE_AUTH_DB, version: raw.version, stores };
}

export function parseFirebaseExport(stdout: string, target: URL): FirebaseAuthExport {
  let reply: unknown;
  try {
    reply = JSON.parse(stdout);
  } catch {
    return { skipped: MALFORMED };
  }
  if (!isRecord(reply) || reply.success !== true || !isRecord(reply.data) || !isRecord(reply.data.result)) {
    return { skipped: MALFORMED };
  }
  const result = reply.data.result;
  const elsewhere =
    result.status === 'elsewhere' || originOf(reply.data.origin) !== target.origin || result.origin !== target.origin;
  if (elsewhere) return { skipped: `the sign-in browser was not on ${target.origin} at finish` };
  if (result.status === 'absent') return { absent: true };
  if (result.status !== 'ok') {
    return { skipped: typeof result.status === 'string' ? (PAGE_REASONS[result.status] ?? MALFORMED) : MALFORMED };
  }
  const database = checkedDatabase(result.database);
  if (!database) return { skipped: MALFORMED };
  if (Buffer.byteLength(JSON.stringify(database)) > IDB_EXPORT_MAX_BYTES) return { skipped: PAGE_REASONS.tooLarge };
  const users = database.stores[0].records.filter(({ value }) =>
    String(value[FIREBASE_KEY_PATH]).startsWith(AUTH_USER_PREFIX),
  );
  if (users.length === 0) return { absent: true };
  const named = ({ value }: { value: Record<string, unknown> }) =>
    isRecord(value.value) && typeof value.value.uid === 'string' && value.value.uid !== '';
  if (!users.some(named)) return { skipped: 'its signed-in user record holds no user id' };
  return { database };
}

export interface OriginEntry {
  origin?: string;
  indexedDB?: unknown;
  [key: string]: unknown;
}

export function withFirebaseAuth(origins: OriginEntry[], target: URL, database: IndexedDbDatabase): OriginEntry[] {
  const at = origins.findIndex((o) => originOf(o.origin) === target.origin);
  if (at === -1) return [...origins, { origin: target.origin, localStorage: [], indexedDB: [database] }];
  return origins.map((o, i) => (i === at ? { ...o, indexedDB: [database] } : o));
}
