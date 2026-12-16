import { centralTransaction } from './central-lease.js';
import { getDb } from './connection.js';

const LOGIN_ID_LIMIT = 10_000;

interface CodexLoginBinding {
  hostHome: string;
  generation: string;
}

export async function saveCodexLoginBindings(
  sessionId: string,
  bindings: ReadonlyArray<CodexLoginBinding & { id: string }>,
): Promise<void> {
  if (bindings.length === 0) return;
  const db = getDb();
  await centralTransaction(async () => {
    for (const { id, hostHome, generation } of bindings) {
      await db.run(
        'INSERT INTO codex_login_bindings (login_id, session_id, host_home, generation) VALUES (?, ?, ?, ?)',
        id,
        sessionId,
        hostHome,
        generation,
      );
    }
    await db.run(
      `DELETE FROM codex_login_bindings WHERE sequence <= (
         SELECT sequence FROM codex_login_bindings ORDER BY sequence DESC LIMIT 1 OFFSET ?
       )`,
      LOGIN_ID_LIMIT,
    );
  }, 'persist Codex login bindings');
}

export async function getCodexLoginBinding(sessionId: string, id: string): Promise<CodexLoginBinding | undefined> {
  return getDb().get<CodexLoginBinding>(
    'SELECT host_home AS hostHome, generation FROM codex_login_bindings WHERE login_id = ? AND session_id = ?',
    id,
    sessionId,
  );
}
