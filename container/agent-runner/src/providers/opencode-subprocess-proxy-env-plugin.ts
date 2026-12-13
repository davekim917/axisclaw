import { subprocessProxy } from './opencode-subprocess-proxy.js';

type ShellEnvOutput = { env?: Record<string, string> };
type McpEntry = { type?: string; environment?: Record<string, string> };

// OpenCode calls every export of a plugin file as a plugin, so this file exports the plugin alone.
export const SubprocessProxyEnv = async () => {
  const proxy = subprocessProxy(process.env.NANOCLAW_OPENCODE_SUBPROCESS_PROXY_ENV, 'v1');
  return {
    // Runs on the merged config, so a server a project's own opencode.json declares is covered too.
    config: async (cfg: { mcp?: Record<string, McpEntry> }) => {
      for (const entry of Object.values(cfg?.mcp ?? {})) {
        if (entry?.type === 'local') proxy.local(entry);
      }
    },
    'shell.env': async (_input: unknown, output: ShellEnvOutput) => {
      proxy.shell(output?.env);
    },
  };
};
