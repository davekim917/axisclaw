import { OpenCode } from '@opencode/client';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import layout from './opencode2-layout.json' with { type: 'json' };
import { auxiliaryNamespace } from './opencode2-auxiliary.js';
import { OpenCode2StartupFailure, openCode2Lease } from './opencode2-lease.js';
import type { OpenLease } from './opencode2-pool.js';

/** Without this file OpenCode reads its catalog from a writable cache. */
export function pinnedCatalog() {
  const digest = createHash('sha256').update(fs.readFileSync(layout.catalog)).digest('hex');
  if (digest !== layout.catalogSha256)
    throw new Error(`OpenCode 2 models catalog ${layout.catalog} does not match its pinned digest`);
  return layout.catalog;
}

/** The tables a resumed 2.5.1 conversation reads. */
export const KEPT_TABLES = [
  'session_v2',
  'session_message',
  'session_part',
  'session_inbox',
  'event_sequence',
  'job',
  'blob',
  'blob_ref',
];
// The runtime OpenCode embeds caches compiled code under these roots too, outside OpenCode's own directories.
export const STATE_ROOTS = ['XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'TMPDIR'] as const;
const SCHEMA_FILE = fileURLToPath(new URL('./opencode2-schema.json', import.meta.url));
// SQLite creates these itself when a table needs them.
const SQLITE_INTERNAL = ['sqlite_sequence', 'sqlite_stat1', 'sqlite_stat2', 'sqlite_stat3', 'sqlite_stat4'];
type Schema = { objects: [string, string, string, string | null][]; migrations: [string, number][] };

/** The schema and migration ledger a fresh 2.5.1 server writes, in `sqlite_master` order. */
function pinnedSchema(): Schema {
  const bytes = fs.readFileSync(SCHEMA_FILE);
  if (createHash('sha256').update(bytes).digest('hex') !== layout.schemaSha256)
    throw new Error(`OpenCode 2 database schema ${SCHEMA_FILE} does not match its pinned digest`);
  return JSON.parse(bytes.toString('utf8')) as Schema;
}

const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';

function fsyncPath(target: string) {
  const fd = fs.openSync(target, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export class OpenCode2StateInUse extends Error {
  constructor(cause?: unknown) {
    super('OpenCode 2 will not start while its database is open in another process', { cause });
  }
}

const inUse = (error: unknown) => /^SQLITE_(BUSY|LOCKED)/.test(String((error as { code?: unknown }).code));

// In WAL mode SQLite folds the write-ahead log into the database and removes it when the last connection closes, so a
// log still present after this one closes belongs to a connection open elsewhere, idle or not. A rollback-mode
// database never opens or removes a log, so one beside it is only a leftover sidecar, removed with the others.
function checkpoint(file: string) {
  let wal: boolean;
  {
    using old = new Database(file);
    old.exec('PRAGMA busy_timeout=5000');
    wal = old.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get()?.journal_mode === 'wal';
    const [{ busy }] = old.query<{ busy: number }, []>('PRAGMA wal_checkpoint(TRUNCATE)').all();
    if (busy) throw new OpenCode2StateInUse();
  }
  if (wal && fs.lstatSync(file + '-wal', { throwIfNoEntry: false })) throw new OpenCode2StateInUse();
}

// `writable_schema` lets a plant keep any name, SQLite's reserved prefix included, or rewrite a kept table's
// definition, so nothing of the old schema is carried over: a fresh file gets the pinned schema and only the kept rows.
function rebuildDatabase(file: string, pin: Schema) {
  const next = file + '.next';
  const dir = path.dirname(file);
  for (const name of fs.readdirSync(dir))
    if (name.startsWith(path.basename(next))) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  checkpoint(file);
  {
    using db = new Database(next);
    db.run('ATTACH DATABASE ? AS old', [file]);
    const found = new Map(
      db
        .query<{ name: string; sql: string | null }, []>("SELECT name, sql FROM old.sqlite_master WHERE type = 'table'")
        .all()
        .map(({ name, sql }) => [name, sql]),
    );
    db.transaction(() => {
      for (const [, name, , sql] of pin.objects) if (sql !== null && !SQLITE_INTERNAL.includes(name)) db.run(sql);
      for (const row of pin.migrations) db.run('INSERT INTO migration (id, time_completed) VALUES (?, ?)', row);
      for (const table of [...KEPT_TABLES, 'kv']) {
        if (found.get(table) !== pin.objects.find(([type, name]) => type === 'table' && name === table)?.[3]) {
          console.warn(`OpenCode 2 starts ${table} empty: its definition differs from the pinned schema`);
          continue;
        }
        const columns = db
          .query<{ name: string }, []>(`PRAGMA main.table_info(${quote(table)})`)
          .all()
          .map(({ name }) => quote(name))
          .join(', ');
        const select = `INSERT INTO main.${quote(table)} (${columns}) SELECT ${columns} FROM old.${quote(table)}`;
        try {
          db.transaction(() => {
            if (table === 'kv')
              db.run(select + ' WHERE substr(key, 1, ?) = ?', [auxiliaryNamespace.length, auxiliaryNamespace]);
            else db.run(select);
          })();
        } catch (error) {
          if (inUse(error)) throw new OpenCode2StateInUse(error);
          console.warn(
            `OpenCode 2 starts ${table} empty: its rows do not fit the pinned schema`,
            (error as Error).message,
          );
        }
      }
    })();
    db.run('DETACH DATABASE old');
    db.exec('PRAGMA journal_mode=WAL');
  }
  fs.chmodSync(next, fs.statSync(file).mode & 0o777);
  fsyncPath(next);
  for (const sidecar of ['-wal', '-shm', '-journal']) fs.rmSync(file + sidecar, { force: true });
  fs.renameSync(next, file);
  fsyncPath(dir);
}

function unlinked(file: string, roots: readonly string[]) {
  const root = roots.find((dir) => file.startsWith(dir + path.sep));
  const chain = [file];
  for (let dir = path.dirname(file); root && dir.length >= root.length; dir = path.dirname(dir)) chain.push(dir);
  return chain.every((entry, i) => {
    const stat = fs.lstatSync(entry, { throwIfNoEntry: false });
    return i ? stat?.isDirectory() : stat?.isFile();
  });
}

function emptyExcept(dir: string, kept: readonly string[]) {
  for (const name of fs.readdirSync(dir)) {
    const entry = path.join(dir, name);
    const stat = fs.lstatSync(entry);
    if (stat.isFile() && kept.includes(entry)) continue;
    if (stat.isDirectory() && kept.some((file) => file.startsWith(entry + path.sep))) emptyExcept(entry, kept);
    else fs.rmSync(entry, { recursive: true, force: true });
  }
}

export function resetOpenCode2State(env: NodeJS.ProcessEnv) {
  const roots = STATE_ROOTS.map((name) => {
    const root = env[name];
    if (!root || !path.isAbsolute(root)) throw new Error(`OpenCode 2 needs an absolute ${name} to reset its state`);
    return root;
  });
  const pin = pinnedSchema();
  const database = env.OPENCODE_DB || path.join(roots[0], 'opencode', 'opencode.db');
  // SQLite opens the database and its sidecars through any link, which can lead outside the roots.
  if (unlinked(database, roots)) {
    for (const sidecar of ['-wal', '-shm', '-journal'].map((suffix) => database + suffix))
      if (fs.lstatSync(sidecar, { throwIfNoEntry: false })?.isFile() === false)
        fs.rmSync(sidecar, { recursive: true, force: true });
    try {
      rebuildDatabase(database, pin);
    } catch (error) {
      if (error instanceof OpenCode2StateInUse) throw error;
      if (inUse(error)) throw new OpenCode2StateInUse(error);
      console.warn(
        'OpenCode 2 starts from a fresh database: the old one could not be rebuilt',
        (error as Error).message,
      );
      for (const suffix of ['', '-wal', '-shm', '-journal'])
        fs.rmSync(database + suffix, { recursive: true, force: true });
    }
  }
  const kept = ['', '-wal', '-shm'].map((suffix) => database + suffix);
  for (const root of roots) {
    if (!fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) {
      fs.rmSync(root, { force: true });
      fs.mkdirSync(root, { recursive: true });
    }
    emptyExcept(root, kept);
  }
}

export function openCode2Opener(make: typeof OpenCode.make = OpenCode.make): OpenLease {
  return async (launch, cwd, signal) => {
    const env: NodeJS.ProcessEnv = launch.env;
    let catalog: string;
    try {
      catalog = pinnedCatalog();
      resetOpenCode2State(env);
    } catch (error) {
      throw new OpenCode2StartupFailure(error, () => true);
    }
    return openCode2Lease(
      {
        executable: layout.executable,
        cwd,
        env: { ...env, OPENCODE_MODELS_PATH: catalog },
        plugins: launch.plugins,
        signal,
        startupMs: launch.startupMs,
      },
      make,
    );
  };
}
