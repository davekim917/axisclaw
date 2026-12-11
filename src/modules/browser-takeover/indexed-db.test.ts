import { describe, expect, it } from 'vitest';

import { firebaseExportScript, parseFirebaseExport } from './indexed-db.js';

/** Enough of IndexedDB for the export: a database list, open, one store and a cursor. Records every call. */
function fakeIndexedDb(records: unknown[]) {
  const calls: string[] = [];
  const later = (fn: () => void) => setTimeout(fn, 0);
  const idb = {
    databases: async () => {
      calls.push('databases');
      return [{ name: 'firebaseLocalStorageDb', version: 1 }];
    },
    open: (name: string) => {
      calls.push(`open ${name}`);
      const request: Record<string, unknown> & { onsuccess?: () => void } = {};
      later(() => {
        request.result = {
          version: 1,
          objectStoreNames: { contains: (s: string) => s === 'firebaseLocalStorage' },
          transaction: () => ({
            objectStore: () => ({
              keyPath: 'fbase_key',
              autoIncrement: false,
              openCursor: () => {
                const cursor: Record<string, unknown> & { onsuccess?: () => void } = {};
                let i = 0;
                const step = () =>
                  later(() => {
                    cursor.result =
                      i < records.length
                        ? {
                            value: records[i],
                            continue: () => {
                              i += 1;
                              step();
                            },
                          }
                        : null;
                    cursor.onsuccess!();
                  });
                step();
                return cursor;
              },
            }),
          }),
          close: () => calls.push('close'),
        };
        request.onsuccess!();
      });
      return request;
    },
  };
  return { idb, calls };
}

const TARGET = new URL('https://app.example.com/home');
const USER = { fbase_key: 'firebase:authUser:k:[DEFAULT]', value: { uid: 'u1', refreshToken: 'r1' } };

async function exportFromPage(pageOrigin: string, records: unknown[]) {
  const { idb, calls } = fakeIndexedDb(records);
  const run = new Function('location', 'indexedDB', `return ${firebaseExportScript(TARGET)};`) as (
    location: unknown,
    indexedDB: unknown,
  ) => Promise<Record<string, unknown>>;
  const result = await run({ origin: pageOrigin, href: `${pageOrigin}/` }, idb);
  const reply = JSON.stringify({ success: true, data: { origin: `${pageOrigin}/`, result } });
  return { result, calls, parsed: parseFirebaseExport(reply, TARGET) };
}

describe('the export script, run as a page runs it', () => {
  it('reads the Firebase record on the target origin, in a form the host accepts', async () => {
    const { parsed, calls } = await exportFromPage('https://app.example.com', [USER]);
    expect(parsed).toEqual({
      database: {
        name: 'firebaseLocalStorageDb',
        version: 1,
        stores: [
          {
            name: 'firebaseLocalStorage',
            autoIncrement: false,
            keyPath: 'fbase_key',
            records: [{ value: USER }],
            indexes: [],
          },
        ],
      },
    });
    expect(calls.at(-1)).toBe('close');
  });

  it('touches no database on another origin', async () => {
    const { result, calls } = await exportFromPage('https://login.idp.example', [USER]);
    expect(result.status).toBe('elsewhere');
    expect(calls).toEqual([]);
  });

  it('refuses a record past the cap', async () => {
    const big = { fbase_key: 'firebase:authUser:k:[DEFAULT]', value: { uid: 'u1', blob: 'x'.repeat(256 * 1024) } };
    const { result } = await exportFromPage('https://app.example.com', [big]);
    expect(result.status).toBe('tooLarge');
  });

  it.each<[string, unknown]>([
    ['a Date, which JSON turns into a string', { at: new Date(0) }],
    ['a Map, which JSON empties', { m: new Map([['a', 1]]) }],
    ['NaN, which JSON turns into null', { n: Number.NaN }],
    ['an array hole, which JSON turns into null', { list: Object.assign(new Array<number>(2), { 1: 1 }) }],
    ['a bigint, which JSON refuses', { n: BigInt(1) }],
    ['a Date under an empty key, below the top level', { nested: { '': new Date(0) } }],
  ])('refuses a record holding %s', async (_label, extra) => {
    const { result } = await exportFromPage('https://app.example.com', [
      { ...USER, value: { ...USER.value, ...(extra as object) } },
    ]);
    expect(result.status).toBe('notJson');
  });

  it('carries an unset field by dropping it, as JSON does', async () => {
    const { parsed } = await exportFromPage('https://app.example.com', [
      { ...USER, value: { ...USER.value, displayName: undefined } },
    ]);
    expect('database' in parsed && parsed.database.stores[0].records).toEqual([{ value: USER }]);
  });
});
