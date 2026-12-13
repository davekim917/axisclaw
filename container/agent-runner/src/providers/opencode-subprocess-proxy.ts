export const NO_PROXY_KEYS = ['NO_PROXY', 'no_proxy'] as const;
type Parsing = 'legacy' | 'strict';
type Environment = Record<string, string>;

function exclusions(raw: string | undefined, parsing: Parsing): Environment {
  if (raw === undefined) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    if (parsing === 'legacy') return {};
    throw error;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    if (parsing === 'legacy') return {};
    throw new Error('Invalid subprocess proxy settings');
  }
  const restore: Environment = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (NO_PROXY_KEYS.some((allowed) => allowed === key) && typeof value === 'string') restore[key] = value;
    else if (parsing === 'strict') throw new Error('Invalid subprocess proxy key');
  }
  return restore;
}

export function subprocessProxy(raw: string | undefined, version: 'v1' | 'v2') {
  const restore = exclusions(raw, version === 'v1' ? 'legacy' : 'strict');
  const hasRestore = Object.keys(restore).length > 0;
  return {
    shell(env: Record<string, string | undefined> | undefined) {
      if (env) Object.assign(env, restore);
    },
    local(entry: { environment?: Environment }) {
      const env = entry.environment;
      // Legacy merges each spelling separately. V2 inherits the server environment, and clients disagree on precedence.
      const explicit = version === 'v2' ? (env?.NO_PROXY ?? env?.no_proxy) : undefined;
      if (!hasRestore && explicit === undefined) return;
      const defaults = explicit === undefined ? restore : { NO_PROXY: explicit, no_proxy: explicit };
      entry.environment = { ...defaults, ...env };
    },
  };
}
