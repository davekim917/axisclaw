import { OpenCode } from '@opencode/client';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { HEADLESS_DEPTH_ENV, headlessDepthRefusal } from '../cli/headless-depth.js';
import layout from './opencode2-layout.json' with { type: 'json' };
import { openCode2HostLaunch } from './opencode2-host.js';
import { openCode2Opener, pinnedCatalog, STATE_ROOTS } from './opencode2-opener.js';
import { leaseEnv } from './opencode2-pool.js';
import { stripMcpHeaderOnlySecrets } from './secret-env.js';

const COMMANDS = new Set(['run', 'models', 'available']);
const CLI_SHUTDOWN_MS = 10_000;
const FALLBACK_BASE = '/tmp';

const real = (dir: string) => (fs.existsSync(dir) ? fs.realpathSync(dir) : path.resolve(dir));
const within = (dir: string, root: string) => dir === root || dir.startsWith(root + path.sep);

// A lease start empties every root the runner's server runs with, and a shell in an opencode2 container can inherit its
// TMPDIR, so a headless call's own state must live outside all of them.
export function headlessStateBase(tmpdir: string, runnerRoots: readonly string[]): string {
  const roots = runnerRoots.map(real);
  const base = [tmpdir, FALLBACK_BASE].map(real).find((dir) => !roots.some((root) => within(dir, root)));
  if (!base)
    throw new Error(`no temporary directory outside the OpenCode 2 runner's state roots (${roots.join(', ')})`);
  return base;
}

/** What a caller may layer under the managed policy: agents and permissions, never what the policy outranks. */
const CALLER_CONFIG = 'OPENCODE_CONFIG_CONTENT';

// `available` must not answer yes where a run would fail before reaching the model: an image older than the vendored
// catalog, or a container without bootstrap's guard, is a no.
function ready(source: NodeJS.ProcessEnv): { launch: ReturnType<typeof openCode2HostLaunch> } | { reason: string } {
  if (!fs.existsSync(path.join(layout.managed, 'opencode.json')))
    return { reason: `no managed OpenCode 2 policy at ${layout.managed} in this container` };
  if (!fs.existsSync(layout.executable))
    return { reason: `no OpenCode 2 executable at ${layout.executable} in this image` };
  try {
    pinnedCatalog();
    const launch = openCode2HostLaunch(source);
    const absent = launch.plugins.plugins.find((plugin) => !fs.existsSync(plugin));
    return absent ? { reason: `the managed policy's plugin ${absent} is not in this container` } : { launch };
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: an unmet requirement becomes the reason the launcher refuses
  } catch (error) {
    return { reason: error instanceof Error ? error.message : String(error) };
  }
}

/** Why the model asked for, or else the managed default, cannot answer here. */
function unservedModel(args: readonly string[], source: NodeJS.ProcessEnv): string | undefined {
  const { model: managed = '', providers = {} } = JSON.parse(
    fs.readFileSync(path.join(layout.managed, 'opencode.json'), 'utf8'),
  ) as { model?: string; providers?: Record<string, { settings?: { baseURL?: string } }> };
  const at = args.findIndex((arg) => arg === '--model' || arg === '-m');
  const asked = at >= 0 ? args[at + 1] : args.find((arg) => arg.startsWith('--model='))?.slice('--model='.length);
  const model = asked ?? managed;
  const provider = model.includes('/') ? model.slice(0, model.indexOf('/')) : '';
  if (!Object.hasOwn(providers, provider)) return `the managed policy offers no provider "${provider}" for ${model}`;
  // OpenCode's own models run on the workgroup's OpenCode key; another provider names its endpoint and has its own.
  return source.NANOCLAW_OPENCODE_KEYLESS === '1' && !providers[provider].settings?.baseURL
    ? 'this workgroup has no OpenCode key'
    : undefined;
}

function cliEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(stripMcpHeaderOnlySecrets(env)).filter(([key]) => !key.startsWith('OPENCODE_')),
  );
}

/**
 * `opencode2 run` and `opencode2 models` for shells and scripts. Each call starts its own server the way the runner
 * does: the container's managed policy, the pinned catalog, admitted plugins, fresh state that holds no stored
 * sign-in, and model hosts routed through the gateway. The CLI then attaches to that server. `available` exits 0 where
 * it can run and 1 where it cannot.
 */
export async function openCode2Headless(
  argv: readonly string[],
  source: NodeJS.ProcessEnv,
  cwd: string,
  signal: AbortSignal,
): Promise<number> {
  const [command = '', ...args] = argv;
  if (!COMMANDS.has(command) || args.some((arg) => /^--(no-)?(standalone|server)(=|$)/.test(arg))) {
    console.error(
      'usage: opencode2-headless run|models [opencode2 flags] | available [--model <slug>]; it always starts its own managed server',
    );
    return 2;
  }
  const status = ready({ ...source, [HEADLESS_DEPTH_ENV]: String(Number(source[HEADLESS_DEPTH_ENV] ?? 0) + 1) });
  const refusal =
    ('reason' in status ? status.reason : undefined) ??
    (command === 'run' ? headlessDepthRefusal(source) : undefined) ??
    (command === 'models' ? undefined : unservedModel(args, source));
  if (refusal) console.error(`opencode2-headless: ${refusal}`);
  if (command === 'available') return refusal ? 1 : 0;
  if (refusal || 'reason' in status) return 2;
  const { launch } = status;
  const root = fs.mkdtempSync(
    path.join(
      headlessStateBase(
        source.TMPDIR || os.tmpdir(),
        STATE_ROOTS.flatMap((name) => launch.env[name] ?? []),
      ),
      'opencode2-headless-',
    ),
  );
  try {
    const state = Object.fromEntries(
      (['data', 'state', 'cache', 'tmp'] as const).map((name) => {
        const dir = path.join(root, name);
        fs.mkdirSync(dir);
        return [name, dir];
      }),
    );
    const own = {
      XDG_DATA_HOME: state.data,
      XDG_STATE_HOME: state.state,
      XDG_CACHE_HOME: state.cache,
      TMPDIR: state.tmp,
    };
    const env = {
      ...leaseEnv(launch),
      ...own,
      // The runner plugin reads the database its server writes; unset, it opens the runner's own lease database.
      OPENCODE_DB: path.join(state.data, 'opencode', 'opencode.db'),
      NANOCLAW_OPENCODE2_SYSTEM_INSTRUCTIONS_FILE: '',
      ...(source[CALLER_CONFIG] ? { [CALLER_CONFIG]: source[CALLER_CONFIG] } : {}),
    };
    let endpoint: { url: string; authorization: string } | undefined;
    const lease = await openCode2Opener((options) => {
      endpoint = {
        url: String(options.baseUrl),
        authorization: new Headers(options.headers).get('authorization') ?? '',
      };
      return OpenCode.make(options);
    })({ ...launch, env }, cwd, signal);
    try {
      if (!endpoint) throw new Error('OpenCode 2 lease opened without an endpoint');
      const password = Buffer.from(endpoint.authorization.replace(/^Basic /, ''), 'base64')
        .toString('utf8')
        .replace(/^opencode:/, '');
      const cli = spawn(layout.executable, [command, '--server', endpoint.url, ...args], {
        cwd,
        env: { ...cliEnv(source), ...own, OPENCODE_PASSWORD: password },
        stdio: 'inherit',
      });
      let kill: ReturnType<typeof setTimeout> | undefined;
      const stop = () => {
        cli.kill('SIGTERM');
        kill = setTimeout(() => cli.kill('SIGKILL'), CLI_SHUTDOWN_MS);
      };
      signal.addEventListener('abort', stop, { once: true });
      try {
        return await new Promise<number>((resolve, reject) => {
          cli.once('error', reject);
          cli.once('exit', (code, reason) => resolve(code ?? 128 + (reason ? os.constants.signals[reason] : 0)));
        });
      } finally {
        clearTimeout(kill);
        signal.removeEventListener('abort', stop);
      }
    } finally {
      await lease.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const stop = new AbortController();
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(name, () => stop.abort(new Error(name)));
  try {
    process.exitCode = await openCode2Headless(process.argv.slice(2), process.env, process.cwd(), stop.signal);
    // eslint-disable-next-line no-catch-all/no-catch-all -- abort: the command reports the error and exits 1
  } catch (error) {
    console.error('opencode2-headless:', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
