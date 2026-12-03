/**
 * Host-side command gate. Classifies inbound slash commands and gates
 * them before they reach the container.
 *
 * - Filtered commands: dropped silently (never reach the container)
 * - Admin commands: checked against user_roles; denied senders get a
 *   "Permission denied" response written directly to messages_out
 * - STOP_COMMAND: passes for any person the router admitted; denied to agents, and admin-only in a shared session
 * - Normal messages: pass through unchanged
 */
import { withCentralSync } from './db/central-lease.js';
import { hasAdminPrivilege } from './modules/permissions/db/user-roles.js';

/** Who a command came from, beyond the user id: another agent, and whether its session serves several rooms. */
export interface CommandSenderContext {
  fromAgent?: boolean;
  sharedSession?: boolean;
}

export type GateResult = { action: 'pass' } | { action: 'filter' } | { action: 'deny'; command: string };

const FILTERED_COMMANDS = new Set(['/start', '/help', '/login', '/logout', '/doctor', '/config', '/remote-control']);
const ADMIN_COMMANDS = new Set(['/clear', '/compact', '/context', '/cost', '/files', '/upload-trace']);

/**
 * Stops the agent's running turn: the runner aborts the active stream for it. Not an admin command — anyone whose
 * messages the agent admits may stop its work in their thread.
 */
export const STOP_COMMAND = '/kill';

const LATEST_MESSAGE_MARKER = '[Latest message]';

/** Classify the USER's text: peel everything before the final `[Latest message]\n` marker that threaded chat-sdk inbounds carry. */
function extractUserMessage(text: string): string {
  const marker = `${LATEST_MESSAGE_MARKER}\n`;
  const idx = text.lastIndexOf(marker);
  return (idx === -1 ? text : text.substring(idx + marker.length)).trim();
}

/**
 * Quote every thread marker in text a person outside the workspace wrote (an email body), so no part of it can be
 * read as the latest message and so as a slash command, here or in the runner.
 */
export function quoteThreadMarkers(text: string): string {
  return text.replaceAll(LATEST_MESSAGE_MARKER, '[Latest message (quoted)]');
}

/** Strip leading mention tokens (`<@U123>`, `@bot `), repeatedly: Discord/Slack deliver `<@U123> /cmd`, which would otherwise read as prose. */
function stripLeadingMentions(text: string): string {
  let prev: string;
  let cur = text;
  do {
    prev = cur;
    cur = cur.replace(/^\s*<@[!&]?[\w-]+(\|[^>]*)?>\s*/, ''); // Discord/Slack formal mention
    cur = cur.replace(/^\s*@[\w-]+\s+/, ''); // bare @name followed by whitespace
  } while (prev !== cur);
  return cur;
}

/**
 * Pre-fan-out gate: runs ONCE per inbound message, before the agent fan-out loop, and drops FILTERED_COMMANDS.
 * ADMIN_COMMANDS are NOT handled here — they flow through to gateCommand at fan-out.
 */
export function preFanoutGate(content: string): { action: 'pass' } | { action: 'filter' } {
  const command = slashCommandOf(content);
  return command !== null && FILTERED_COMMANDS.has(command) ? { action: 'filter' } : { action: 'pass' };
}

/** The slash command a message's latest text opens with, lower-cased, or null when it opens with none. */
export function slashCommandOf(content: string): string | null {
  let text: string;
  try {
    const parsed = JSON.parse(content);
    text = parsed.text || '';
  } catch {
    text = content;
  }
  text = stripLeadingMentions(extractUserMessage(text));
  if (!text.startsWith('/')) return null;
  return (text.split(/\s/)[0] ?? '').toLowerCase();
}

/**
 * Classify a message and decide whether it should reach the container.
 * Returns 'pass' for normal messages and authorized admin commands,
 * 'filter' for silently-dropped commands, 'deny' for unauthorized
 * admin commands.
 */
export async function gateCommand(
  content: string,
  userId: string | null,
  agentGroupId: string,
  sender: CommandSenderContext = {},
): Promise<GateResult> {
  const command = slashCommandOf(content);
  if (command === null) return { action: 'pass' };

  if (FILTERED_COMMANDS.has(command)) return { action: 'filter' };

  if (command === STOP_COMMAND) {
    // Stopping is a person's act; agents hand off. A shared session runs work for rooms this sender was never
    // admitted to, so only an admin may stop it.
    if (sender.fromAgent) return { action: 'deny', command };
    if (sender.sharedSession && !(await isAdmin(userId, agentGroupId))) return { action: 'deny', command };
    return { action: 'pass' };
  }

  if (ADMIN_COMMANDS.has(command)) {
    if (await isAdmin(userId, agentGroupId)) {
      return { action: 'pass' };
    }
    return { action: 'deny', command };
  }

  // Unknown slash commands pass through (the agent/SDK handles them)
  return { action: 'pass' };
}

function isAdmin(userId: string | null, agentGroupId: string): Promise<boolean> {
  if (!userId) return Promise.resolve(false);
  return withCentralSync(() => hasAdminPrivilege(userId, agentGroupId), 'command gate admin check');
}
