import { randomUUID } from 'crypto';

import { getAgentGroup } from '../../db/agent-groups.js';
import { getSession } from '../../db/sessions.js';
import {
  parseSessionMessageFlags,
  postFlagNotice,
  withMessageFlags,
  type AppliedMessageFlags,
} from '../../message-flags.js';
import { writeSessionMessage, type WriteSessionMessageOptions } from '../../session-manager.js';
import type { CallRoute } from './registry.js';

/** Writes a chat message into the call's session at the call's thread, with any parsed flags folded in. */
export function writeCallMessage(
  call: { agentGroupId: string; sessionId: string; route: CallRoute },
  message: { id: string; content: string; wake: boolean; flags?: AppliedMessageFlags },
  guard: NonNullable<WriteSessionMessageOptions['guard']>,
): Promise<void> {
  return writeSessionMessage(
    call.agentGroupId,
    call.sessionId,
    {
      id: message.id,
      kind: 'chat',
      timestamp: new Date().toISOString(),
      platformId: call.route.platformId,
      channelType: call.route.channelType,
      messagingGroupId: call.route.messagingGroupId,
      threadId: call.route.threadId,
      content: message.flags ? withMessageFlags(message.content, message.flags) : message.content,
      trigger: message.wake ? 1 : 0,
    },
    { guard },
  );
}

/**
 * Applies flags said on a call as the same flags typed in the call's thread are: parsed with the session's provider
 * vocabulary, written as a session message that carries the intent, and confirmed with the ⚙️ notice in the thread.
 * The message wakes nobody: the runner applies it with the next request, so an idle agent is not handed an empty turn
 * whose reply the voice would read out. Nothing is written when the parser applies nothing; the thread still gets its
 * error. Both ids carry the call's prefix, so the call's own feed reads neither back to the voice. Resolves to the
 * notice.
 */
export async function switchCallSettings(
  call: { sessionId: string; route: CallRoute; idPrefix: string },
  flags: string,
  write: (id: string, text: string, applied: AppliedMessageFlags) => Promise<void>,
): Promise<string> {
  const session = await getSession(call.sessionId);
  if (!session) throw new Error('The call has no session.');
  const provider = (await getAgentGroup(session.agent_group_id))?.agent_provider;
  const parsed = await parseSessionMessageFlags(session, provider, flags);
  if (parsed.flags.flagIntent) await write(`${call.idPrefix}switch-${randomUUID()}`, flags, parsed.flags);
  await postFlagNotice(session, parsed.notice, call.route, `${call.idPrefix}flag-${randomUUID()}`);
  return parsed.notice;
}
