import type { Database } from 'bun:sqlite';

export function sqliteLockCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^SQLITE_(BUSY|LOCKED)(_|$)/.test(code) ? code : undefined;
}

export function withoutLockWait<T>(journal: Database, work: () => T): T {
  const timeout = journal.prepare<{ timeout: number }, []>('PRAGMA busy_timeout').get()!.timeout;
  journal.exec('PRAGMA busy_timeout=0');
  try {
    return work();
  } finally {
    journal.exec(`PRAGMA busy_timeout=${timeout}`);
  }
}
