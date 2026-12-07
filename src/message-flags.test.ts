import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Session } from './types.js';

vi.mock('./db/container-configs.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./db/container-configs.js')>()),
  getContainerConfig: async () => ({ provider: 'opencode' }),
}));

const { addDeniedModel } = await import('./db/denied-models.js');
const { closeDb, getDb, initTestDb } = await import('./db/index.js');
const { migration039 } = await import('./db/migrations/039-denied-models.js');
const { parseSessionMessageFlags } = await import('./message-flags.js');

const session = { id: 'sess-1', agent_group_id: 'ag-1', agent_provider: null } as Session;

describe('chat model flags and the operator deny list', () => {
  beforeEach(async () => {
    await initTestDb();
    const ddl: string[] = [];
    migration039.up({ exec: (sql: string) => ddl.push(sql) } as unknown as Database.Database);
    await getDb().exec(ddl.join('\n'));
    await addDeniedModel('opencode', 'opencode-go/blocked-model', 'wrong subscription');
  });
  afterEach(() => closeDb());

  it.each([
    ['-m', 'stickyModel'],
    ['-m1', 'turnModel'],
  ] as const)('%s with a denied model drops the model, keeps the other flags, and says why', async (flag, field) => {
    const parsed = await parseSessionMessageFlags(session, 'opencode', `${flag} opencode-go/blocked-model -e high hi`);

    expect(parsed.flags.flagIntent?.[field]).toBeUndefined();
    expect(parsed.flags.flagIntent?.stickyEffort).toBe('high');
    expect(parsed.flags.cleanedText).toBe('hi');
    expect(parsed.notice).toContain(
      'opencode-go/blocked-model is on the operator deny list for opencode (wrong subscription)',
    );
  });

  it('keeps an effort flag that only the denied model could not take', async () => {
    await addDeniedModel('claude', 'claude-haiku-4-5', null);
    const claudeSession = { ...session, agent_provider: 'claude' } as Session;

    const parsed = await parseSessionMessageFlags(claudeSession, 'claude', '-m claude-haiku-4-5 -e high hi');

    expect(parsed.flags.flagIntent?.stickyModel).toBeUndefined();
    expect(parsed.flags.flagIntent?.stickyEffort).toBe('high');
  });

  it('keeps a model that is not denied', async () => {
    const parsed = await parseSessionMessageFlags(session, 'opencode', '-m opencode-go/allowed-model hi');

    expect(parsed.flags.flagIntent?.stickyModel).toBe('opencode-go/allowed-model');
    expect(parsed.notice).not.toContain('deny list');
  });
});
