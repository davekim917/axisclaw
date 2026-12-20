/** Stdio MCP servers whose code ships in the agent-runner source, which every container mounts read-only at /app/src. */
export const RUNNER_SOURCE_MCP_SERVERS = {
  granola: { command: 'bun', args: ['/app/src/granola-mcp-server.ts'] },
} as const satisfies Record<string, { command: string; args: readonly string[] }>;
