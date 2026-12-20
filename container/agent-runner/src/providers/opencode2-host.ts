import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import layout from './opencode2-layout.json' with { type: 'json' };
import { openCode2Plugins } from './opencode2-plugins.js';

const openCode2DataHome = path.join(layout.state, 'data');
export const openCode2Database = path.join(openCode2DataHome, 'opencode', 'opencode.db');

/** Catalog providers keep their catalog endpoints, so only an endpoint the managed config names is a host here. */
export function managedGatewayHosts(policy: string): string[] {
  const { providers = {} } = JSON.parse(policy) as { providers?: Record<string, { settings?: { baseURL?: unknown } }> };
  return Object.values(providers).flatMap(({ settings }) =>
    typeof settings?.baseURL === 'string' ? [new URL(settings.baseURL).hostname.toLowerCase()] : [],
  );
}

export function openCode2HostLaunch(source: NodeJS.ProcessEnv) {
  const grants = source.NANOCLAW_OPENCODE2_MCP_TOOLS;
  const policy = fs.readFileSync(path.join(layout.managed, 'opencode.json'), 'utf8');
  if (
    !grants ||
    createHash('sha256').update(policy).update(grants).digest('hex') !== source.NANOCLAW_OPENCODE2_POLICY_SHA256
  )
    throw new Error('OpenCode 2 host admission does not match the staged configuration');

  const { plugins: paths } = JSON.parse(policy) as { plugins: string[] };
  const plugins = openCode2Plugins(layout.bootstrap, paths.includes(path.join(layout.bootstrap, layout.comment)));
  if (JSON.stringify(paths) !== JSON.stringify(plugins.plugins))
    throw new Error('OpenCode 2 host and runner plugin paths disagree');

  const env = { ...source };
  for (const key of Object.keys(env)) if (key.startsWith('OPENCODE_')) delete env[key];
  const global = path.join(layout.managed, 'xdg');
  return {
    plugins,
    gatewayHosts: managedGatewayHosts(policy),
    env: {
      ...env,
      PATH: '/usr/local/bin:/usr/bin:/bin',
      XDG_CONFIG_HOME: global,
      XDG_DATA_HOME: openCode2DataHome,
      XDG_STATE_HOME: path.join(layout.state, 'state'),
      XDG_CACHE_HOME: path.join(layout.state, 'cache'),
      TMPDIR: path.join(layout.state, 'tmp'),
      OPENCODE_CONFIG_DIR: path.join(global, 'opencode'),
      OPENCODE_DISABLE_CLAUDE_CODE: '1',
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_FLAGS: '-full_codemode,-env_secrets',
    },
  };
}
