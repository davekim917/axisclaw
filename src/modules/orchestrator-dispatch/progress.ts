import { getDb } from '../../db/connection.js';
import { log } from '../../log.js';
import type { Session } from '../../types.js';
import { authChildTaskAction } from './db/tasks.js';

export async function applySpawnProgress(content: Record<string, unknown>, callerSession: Session): Promise<void> {
  const auth = await authChildTaskAction(content, callerSession, 'applySpawnProgress');
  if (!auth) return;
  const { taskId } = auth;

  const message = (content.message as string | undefined) ?? '';
  const truncated = message.slice(0, 500);
  const now = new Date().toISOString();

  try {
    // Active tasks only: a late message must not post-date the terminal timestamp.
    await getDb().run(
      `UPDATE tasks SET last_progress_at = ?, last_progress_message = ? WHERE task_id = ? AND status IN ('pending', 'running')`,
      now,
      truncated,
      taskId,
    );
  } catch (err) {
    log.warn('applySpawnProgress: DB update failed — silently swallowing', { taskId, err });
  }
}
