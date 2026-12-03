type ShellEnvOutput = { env?: Record<string, string> };
type McpEntry = { type?: string; environment?: Record<string, string> };

const SUBPROCESS_PROXY_ENV = 'NANOCLAW_OPENCODE_SUBPROCESS_PROXY_ENV';
const RESTORABLE_KEYS = ['NO_PROXY', 'no_proxy'];

function restoredProxyEnv(): Record<string, string> {
  const raw = process.env[SUBPROCESS_PROXY_ENV];
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  const out: Record<string, string> = {};
  if (!parsed || typeof parsed !== 'object') return out;
  for (const key of RESTORABLE_KEYS) {
    const value = (parsed as Record<string, unknown>)[key];
    if (typeof value === 'string') out[key] = value;
  }
  return out;
}

// OpenCode calls every export of a plugin file as a plugin, so this file exports the plugin alone.
export const SubprocessProxyEnv = async () => {
  const restore = restoredProxyEnv();
  return {
    // Runs on the merged config, so a server a project's own opencode.json declares is covered too.
    config: async (cfg: { mcp?: Record<string, McpEntry> }) => {
      if (Object.keys(restore).length === 0) return;
      for (const entry of Object.values(cfg?.mcp ?? {})) {
        if (entry?.type === 'local') entry.environment = { ...restore, ...entry.environment };
      }
    },
    'shell.env': async (_input: unknown, output: ShellEnvOutput) => {
      if (output?.env) Object.assign(output.env, restore);
    },
  };
};
