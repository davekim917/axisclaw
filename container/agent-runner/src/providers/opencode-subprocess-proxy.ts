export const NO_PROXY_KEYS = ['NO_PROXY', 'no_proxy'] as const;

/** What OpenCode sends as the provider key; the OneCLI gateway overwrites it with the vault secret for that host. */
export const OPENCODE_GATEWAY_API_KEY = 'placeholder';
type Parsing = 'legacy' | 'strict';
type Environment = Record<string, string>;

/**
 * Bun, OpenCode's runtime, reads `no_proxy` when it is non-empty and `NO_PROXY` otherwise, and sends a host direct when
 * a comma-separated entry is `*`, the host, or any parent domain, with or without a leading dot. It does not expand
 * `*.` prefixes.
 */
function noProxyEntryCovers(entry: string, host: string): boolean {
  const name = entry.toLowerCase().replace(/^\./, '');
  if (!name) return false;
  return name === '*' || host === name || host.endsWith(`.${name}`);
}

function noProxyEntries(list: string | undefined): string[] {
  return (list ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function bunBypassesProxy(env: NodeJS.ProcessEnv, host: string): boolean {
  return noProxyEntries(env.no_proxy || env.NO_PROXY).some((e) => noProxyEntryCovers(e, host));
}

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Loopback never reaches a provider's real endpoint. */
export function skipsGateway(env: NodeJS.ProcessEnv, host: string): boolean {
  return !LOOPBACK_HOSTS.has(host) && bunBypassesProxy(env, host);
}

/** Whether either NO_PROXY spelling names `host` itself, as the host's Claude OAuth bypass does for Anthropic. */
export function bypassesProxy(env: NodeJS.ProcessEnv, host: string): boolean {
  return [env.NO_PROXY, env.no_proxy].some((list) =>
    (list ?? '')
      .split(/[\s,]+/)
      .map((entry) => entry.trim().toLowerCase())
      .includes(host),
  );
}

/**
 * The container's NO_PROXY can send a provider host direct (the `aws` tool's `amazonaws.com` covers Bedrock), and a
 * direct call carries the placeholder key. The covering entries come out of `env`, the OpenCode server's alone, and
 * the changed lists' container values are returned: the subprocess-proxy-env plugin gives them back to its shells and
 * every local MCP server, project-declared ones included.
 */
export function routeHostsThroughGateway(env: NodeJS.ProcessEnv, hosts: readonly string[]): Record<string, string> {
  const original: Record<string, string> = {};
  if (hosts.length === 0) return original;
  for (const key of NO_PROXY_KEYS) {
    const list = env[key];
    if (list === undefined) continue;
    const entries = noProxyEntries(list);
    const kept = entries.filter((e) => e === '*' || !hosts.some((h) => noProxyEntryCovers(e, h)));
    if (kept.length === entries.length) continue;
    original[key] = list;
    env[key] = kept.join(',');
  }
  for (const host of hosts) {
    if (bunBypassesProxy(env, host)) {
      throw new Error(
        `OpenCode provider host ${host} cannot authenticate: NO_PROXY bypasses every host (\`*\`), so the OneCLI ` +
          'gateway never injects its key.',
      );
    }
  }
  return original;
}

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
