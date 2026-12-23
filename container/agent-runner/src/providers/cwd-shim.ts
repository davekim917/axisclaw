/**
 * Launch-directory fallback for provider runtimes that cannot set a spawn
 * cwd on a stdio MCP server. Current consumer: claude (the Agent SDK's
 * McpStdioServerConfig has no cwd field, checked against 0.3.197). Codex
 * consumes cwd natively and never calls this. When the Agent SDK gains native
 * cwd support, pass the value through and delete this file and its test.
 *
 * The wrap launches through /bin/sh so the process can chdir before exec.
 * cwd, command, and args travel as positional parameters ($0, $1, $2…), never
 * interpolated into the shell string, so hostile values cannot inject shell
 * syntax. cwd arrives absolute (resolved by plugin-mcp.ts), so `cd` cannot
 * misread it as a flag.
 */
import type { McpServerConfig } from './types.js';

export function shimCwd(config: McpServerConfig): McpServerConfig {
  // `sse` is excluded only to narrow the type: it is rejected host-side and never reaches here.
  if (config.type === 'http' || config.type === 'sse' || !config.cwd) return config;
  const { cwd, ...server } = config;
  return {
    ...server,
    command: '/bin/sh',
    args: ['-c', 'cd "$0" && exec "$@"', cwd, config.command, ...(config.args ?? [])],
  };
}
