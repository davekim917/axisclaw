export const NO_PROXY_KEYS = ['NO_PROXY', 'no_proxy'] as const;

/** What OpenCode sends as the provider key; the OneCLI gateway overwrites it with the vault secret for that host. */
export const OPENCODE_GATEWAY_API_KEY = 'placeholder';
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

/**
 * The container's NO_PROXY can send a provider host direct (the `aws` tool's `amazonaws.com` covers Bedrock), and a
 * direct call carries the placeholder key. The covering entries come out of `env`, the OpenCode server's alone, and
 * the runner plugin gives its shells and local MCP servers the container's own lists back.
 */
export function routeHostsThroughGateway(env: NodeJS.ProcessEnv, hosts: readonly string[]): void {
  if (hosts.length === 0) return;
  for (const key of NO_PROXY_KEYS) {
    const list = env[key];
    if (list === undefined) continue;
    const entries = noProxyEntries(list);
    const kept = entries.filter((e) => e === '*' || !hosts.some((h) => noProxyEntryCovers(e, h)));
    if (kept.length === entries.length) continue;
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
}

const PROXY_SPELLINGS = [
  ['HTTPS_PROXY', 'https_proxy'],
  ['HTTP_PROXY', 'http_proxy'],
  NO_PROXY_KEYS,
] as const;

/** A server inherits the container's settings, and clients disagree on which spelling wins: its own go under both. */
export function inBothProxySpellings(env: Environment): Environment {
  const twins: Environment = {};
  for (const [upper, lower] of PROXY_SPELLINGS) {
    const own = env[upper] ?? env[lower];
    if (own !== undefined) Object.assign(twins, { [upper]: own, [lower]: own });
  }
  return { ...twins, ...env };
}

function exclusions(raw: string | undefined): Environment {
  if (raw === undefined) return {};
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new Error('Invalid subprocess proxy settings');
  const restore: Environment = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!NO_PROXY_KEYS.some((allowed) => allowed === key) || typeof value !== 'string')
      throw new Error('Invalid subprocess proxy key');
    restore[key] = value;
  }
  return restore;
}

export function subprocessProxy(raw: string | undefined) {
  const restore = exclusions(raw);
  const hasRestore = Object.keys(restore).length > 0;
  return {
    shell(env: Record<string, string | undefined> | undefined) {
      if (env) Object.assign(env, restore);
    },
    local(entry: { environment?: Environment }) {
      if (!hasRestore && !entry.environment) return;
      const env = inBothProxySpellings(entry.environment ?? {});
      entry.environment = 'NO_PROXY' in env ? env : { ...restore, ...env };
    },
  };
}
