import type { MessageInRow } from './db/messages-in.js';
import { getSessionRouting } from './db/session-routing.js';
import { isRunnerCommand, isStopCommand, parseContent } from './formatter.js';
import { isAdmissibleOutcomeRequestSource } from './outcome-reporting-schema.js';

type QueryMode = 'task' | 'conversation';

function isHostNote(row: MessageInRow): boolean {
  if (row.channel_type === 'agent') return true;
  try {
    const content = JSON.parse(row.content) as { sender?: unknown; senderId?: unknown; origin?: unknown };
    return content.sender === 'system' || content.senderId === 'system' || content.origin === 'host';
  } catch {
    return false;
  }
}

function modeOf(row: MessageInRow): QueryMode | null {
  if (row.kind === 'system') return null;
  if (row.kind === 'task') return 'task';
  return isHostNote(row) ? null : 'conversation';
}

function inRoom(): boolean {
  return getSessionRouting().platform_id !== null;
}

function withoutRows(rows: MessageInRow[], waiting: MessageInRow[]): MessageInRow[] {
  const ids = new Set(waiting.map((row) => row.id));
  return rows.filter((row) => !ids.has(row.id) && !(row.id.startsWith('recall-') && ids.has(row.id.slice(7))));
}

/**
 * In a session with its own room, one query runs task rows or people's messages, never both: a task run delivers only
 * through tools and records its outcome, while a conversation answers in its final text, and a query keeps the mode it
 * started with. A host note joins whichever query is running. A task session has no room and keeps mixing: a steer
 * into a running fire must still reach it.
 */
export function waitsForOtherQuery(row: MessageInRow, taskRun: boolean): boolean {
  if (!inRoom()) return false;
  const needs = modeOf(row);
  return needs !== null && needs !== (taskRun ? 'task' : 'conversation');
}

export function rowsForQuery(rows: MessageInRow[], taskRun: boolean): { rows: MessageInRow[]; held: boolean } {
  const waiting = rows.filter((row) => waitsForOtherQuery(row, taskRun));
  if (waiting.length === 0) return { rows, held: false };
  return { rows: withoutRows(rows, waiting), held: waiting.some((row) => row.trigger === 1) };
}

/**
 * A batch's chat rows decide its mode at the start (`extractRouting`), so a task query opens with task rows alone and
 * its host notes follow it in. A note only a first poll can see (`on_wake`) opens a conversation instead.
 */
export function rowsForNewQuery(rows: MessageInRow[]): MessageInRow[] {
  if (!inRoom()) return rows;
  // A waiting person goes before task work in their room; a task run would only be preempted for them.
  if (rows.some(preemptsTaskRun)) return rowsForQuery(rows, false).rows;
  const oldest = rows.find((row) => row.trigger === 1 && modeOf(row) !== null);
  if (!oldest) return rows;
  const notes = rows.filter((row) => row.kind !== 'task' && row.kind !== 'system');
  if (oldest.kind !== 'task' || notes.some((row) => row.on_wake === 1)) return rowsForQuery(rows, false).rows;
  return withoutRows(rows, notes);
}

/**
 * A person's addressed message in the room, or their /kill (a bot's message is not a person's): it preempts a busy task query rather than waiting for it
 * to finish. Other slash commands wait, since the outer loop runs them only between queries.
 */
export function preemptsTaskRun(row: MessageInRow): boolean {
  return (
    inRoom() &&
    modeOf(row) === 'conversation' &&
    row.trigger === 1 &&
    isAdmissibleOutcomeRequestSource(row.kind, parseContent(row.content)) &&
    (isStopCommand(row) || !isRunnerCommand(row))
  );
}
