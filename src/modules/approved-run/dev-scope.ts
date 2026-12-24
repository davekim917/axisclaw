/**
 * The operator's dev list: the bootstrap guard's own file, read fresh on each call under the variable the guard reads.
 * The host never writes it.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** The bootstrap guard reads the same file under the same variable; empty means no file. */
const DEV_SCOPE_FILE_ENV = 'BOOTSTRAP_DEV_SCOPE_FILE';
/** The guard's own shape for a Render id, which every dev-list entry must have. */
const RENDER_ID_RE = /^[a-z]{3}-[a-z0-9]{20}(?:-[a-z])?$/;

function readDevScope(): Record<string, unknown> | { error: string } {
  const explicit = process.env[DEV_SCOPE_FILE_ENV];
  const file =
    explicit !== undefined ? explicit : path.join(os.homedir(), 'plugins', 'bootstrap', 'dev-scope.local.json');
  if (!file) return { error: 'no dev list is configured' };
  try {
    return (JSON.parse(fs.readFileSync(file, 'utf8')) ?? {}) as Record<string, unknown>;
    // eslint-disable-next-line no-catch-all/no-catch-all -- deny: an unreadable or unparsable list makes nothing dev
  } catch (err) {
    return { error: `the dev list cannot be read: ${(err as NodeJS.ErrnoException).code ?? 'not JSON'}` };
  }
}

/** The operator's dev Render resources; anything short of a valid list is an error. */
export function devRenderResources(): ReadonlySet<string> | { error: string } {
  const scope = readDevScope();
  if (typeof scope.error === 'string') return { error: scope.error };
  const ids = (scope as { render?: { resources?: unknown } }).render?.resources;
  if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id) => typeof id === 'string' && RENDER_ID_RE.test(id))) {
    return { error: 'the dev list has no valid render.resources' };
  }
  return new Set(ids as string[]);
}

const accountKey = (account: unknown) =>
  typeof account === 'string' ? account.toUpperCase().replace(/[._]/g, '-') : '';

/** The Snowflake databases listed as dev on one account; none when the list can't be read. */
export function devDatabases(account: string): ReadonlySet<string> {
  const entries = (readDevScope() as { snowflake?: unknown }).snowflake;
  const names = new Set<string>();
  for (const e of Array.isArray(entries) ? (entries as Array<Record<string, unknown> | null>) : []) {
    const accounts = [
      (e?.login as { account?: unknown } | undefined)?.account,
      ...(Array.isArray(e?.dbtAccounts) ? e.dbtAccounts : []),
    ];
    if (!accounts.some((a) => accountKey(a) === accountKey(account)) || !Array.isArray(e?.databases)) continue;
    for (const d of e.databases) if (typeof d === 'string') names.add(d.toUpperCase());
  }
  return names;
}
