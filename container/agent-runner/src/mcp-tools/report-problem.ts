/** report_problem: a direct message to the operator from a run with nowhere else to say it is blocked. A `system` row, so a muted task can still send it. */
import { randomUUID } from 'node:crypto';

import { writeMessageOut } from '../db/messages-out.js';
import { isTaskSession } from '../db/session-routing.js';
import { isChatMuted } from '../modules/mailbox/session-state.js';
import { registerTools } from './server.js';
import { ok } from './tool-helpers.js';
import type { McpToolDefinition } from './types.js';

const MAX_PROBLEM_CHARS = 800;

function refuse(text: string) {
  return { content: [{ type: 'text' as const, text }], isError: true };
}

export const reportProblem: McpToolDefinition = {
  tool: {
    name: 'report_problem',
    description:
      'Tell the operator, by direct message, that this task is stopped by something only a person can fix (missing access, an expired credential, a locked seat, a broken environment) when it has no conversation to say so in: the task has no `from`, or its posts are refused because it is muted. Otherwise raise the blocker in the conversation the task came from. Not for a run that finished another way, a finding, a status update or a question. The operator hears of one job at most once a day.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        problem: {
          type: 'string',
          description:
            'One to three sentences: what is blocked, what you saw, and what the person has to do. Never include a secret.',
        },
      },
      required: ['problem'],
    },
  },
  async handler(args) {
    // Only a task can be muted, so either answer means a task is being worked on.
    if (!isTaskSession() && !isChatMuted()) {
      return refuse('Nothing was sent: this is a conversation, so say what is blocked here, to the people in it.');
    }
    const problem = typeof args.problem === 'string' ? args.problem.trim() : '';
    if (!problem || problem.length > MAX_PROBLEM_CHARS) {
      return refuse(`problem must be 1 to ${MAX_PROBLEM_CHARS} characters`);
    }
    await writeMessageOut({
      id: `problem-${randomUUID()}`,
      kind: 'system',
      content: JSON.stringify({ action: 'report_problem', problem }),
    });
    return ok(
      'Sent to the operator, unless this job already reported a problem in the last day. No answer comes back.',
    );
  },
};

registerTools([reportProblem]);
