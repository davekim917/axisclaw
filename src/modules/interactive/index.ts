/**
 * Interactive module — generic ask_user_question flow.
 *
 * Container-side `ask_user_question` writes a chat-sdk card to outbound.db +
 * polls inbound.db for the `question_response` that answers it. On the host side
 * this module handles the button-click response: look up the pending_questions
 * row and write the response into the session's inbound.db. The waiting call
 * takes it before it is due; unclaimed, it reaches the agent as a message.
 *
 * The `createPendingQuestion` call in `deliverMessage` (delivery.ts) stays
 * inline in core — it's 15 lines guarded by a `hasTable('pending_questions')`
 * check, and modularizing it adds more registry surface than it saves.
 */
import { getDb, hasTable } from '../../db/connection.js';
import { deletePendingQuestion, getPendingQuestion, getSession } from '../../db/sessions.js';
import { registerResponseHandler, type ResponsePayload } from '../../response-registry.js';
import { log } from '../../log.js';
import { namespacedUserId } from '../approvals/response-handler.js';
import { getUser } from '../permissions/db/users.js';
import { writeSessionMessageIfNew } from '../../session-manager.js';
import { cardConversationSession, encodeAnswer } from './choice.js';

/** Longer than the 1 s between two looks of a waiting `ask_user_question`. */
const WAITING_CALL_CLAIM_MS = 5_000;

async function handleInteractiveResponse(payload: ResponsePayload): Promise<boolean> {
  if (!(await hasTable(getDb(), 'pending_questions'))) return false;

  const pq = await getPendingQuestion(payload.questionId);
  if (!pq) return false;

  const session = await getSession(pq.session_id);
  if (!session) {
    log.warn('Session not found for pending question', { questionId: payload.questionId, sessionId: pq.session_id });
    await deletePendingQuestion(payload.questionId);
    return true; // claimed — we owned this questionId even though the session is gone
  }

  const label = pq.options.find((o) => o.value === payload.value)?.label ?? payload.value;
  const userId = namespacedUserId(payload);
  const user = userId ? await getUser(userId) : undefined;
  // Nothing wakes a session that has closed since it asked.
  const card = { ...pq, agent_group_id: session.agent_group_id, platform_message_id: payload.messageId ?? null };
  const target = session.status === 'active' ? session : ((await cardConversationSession(card, session)) ?? session);
  await writeSessionMessageIfNew(
    target.agent_group_id,
    target.id,
    {
      id: `qr-${payload.questionId}`,
      kind: 'chat',
      timestamp: new Date().toISOString(),
      processAfter: new Date(Date.now() + WAITING_CALL_CLAIM_MS).toISOString(),
      platformId: target.agent_group_id,
      channelType: 'agent',
      threadId: null,
      content: JSON.stringify({
        type: 'question_response',
        questionId: payload.questionId,
        selectedOption: payload.value,
        userId: payload.userId ?? '',
        text:
          encodeAnswer('question_response', [
            ['question_id', payload.questionId],
            ['title', pq.title],
            ['question', pq.question],
            ['value', payload.value],
            ['label', label],
            ['user_id', userId ?? ''],
            ['user_name', user?.display_name ?? ''],
          ]) +
          '\nA person answered a question card you posted; the fields above are percent-encoded. The card shows this as ' +
          'decided. If you have not acted on it, do so now, or say why it no longer applies.',
        sender: 'system',
        senderId: 'system',
        origin: 'host',
        event: 'question_response',
      }),
    },
    { hostOrigin: true },
  );

  await deletePendingQuestion(payload.questionId);
  log.info('Question response routed', {
    questionId: payload.questionId,
    selectedOption: payload.value,
    sessionId: target.id,
  });

  return true;
}

registerResponseHandler(handleInteractiveResponse);

import './choice.js';
