import { approvedRunHint } from './approved-run-hint.js';

type ToolAfterOutput = { output?: unknown; content?: unknown };

// OpenCode calls every export of a plugin file as a plugin, so this file exports the plugin alone.
export const ApprovedRunHint = async () => ({
  // A built-in tool's text is `output.output`; an MCP tool hands over its raw result, whose `content` the model reads.
  'tool.execute.after': async (_input: { tool: string }, output: ToolAfterOutput) => {
    if (typeof output?.output === 'string') {
      const hint = approvedRunHint(output.output);
      if (hint) output.output = `${output.output}\n\n${hint}`;
    } else if (Array.isArray(output?.content)) {
      const hint = approvedRunHint(output.content);
      if (hint) output.content.push({ type: 'text', text: hint });
    }
  },
});
