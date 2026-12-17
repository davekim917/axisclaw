/**
 * Replies of a local stand-in for the Anthropic Messages API, which the real Claude Code CLI is pointed at by
 * ANTHROPIC_BASE_URL: the live-path tests drive the CLI through it, and the host's bootstrap guard validation runs the
 * CLI's hooks against it in the agent image.
 */
export type StubReply = { text: string } | { toolUse: { id: string; name: string; input: Record<string, unknown> } };

/** A streamed reply with one content block: text that ends the turn, or a tool call. */
export function messagesStreamBody(model: string, reply: StubReply): string {
  const ev = (type: string, data: Record<string, unknown>) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const block =
    'text' in reply
      ? { start: { type: 'text', text: '' }, delta: { type: 'text_delta', text: reply.text } }
      : {
          start: { type: 'tool_use', id: reply.toolUse.id, name: reply.toolUse.name, input: {} },
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(reply.toolUse.input) },
        };
  return [
    ev('message_start', {
      message: {
        id: `msg_${Math.random().toString(36).slice(2)}`,
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 11, output_tokens: 0 },
      },
    }),
    ev('content_block_start', { index: 0, content_block: block.start }),
    ev('content_block_delta', { index: 0, delta: block.delta }),
    ev('content_block_stop', { index: 0 }),
    ev('message_delta', {
      delta: { stop_reason: 'text' in reply ? 'end_turn' : 'tool_use', stop_sequence: null },
      usage: { output_tokens: 7 },
    }),
    ev('message_stop', {}),
  ].join('');
}

/** The answer to an unstreamed side request (a title, a classifier), which the CLI makes beside its main loop. */
export function messagesSideReply(model: string): Record<string, unknown> {
  return {
    id: 'msg_side',
    type: 'message',
    role: 'assistant',
    model,
    content: [{ type: 'text', text: 'ok' }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
}
