import fs from 'fs';
import path from 'path';

import { assertNoLinkInDirectoryChain } from './fs-safety.js';
import { runSandbox } from './git-sandbox.js';
import { sessionsBaseDir } from './session-manager.js';

/** The directories spawns staged under `<session>/creds` before staging moved to host-owned state; never extended. */
const LEGACY_CREDENTIAL_KINDS = [
  'google-calendar-mcp',
  'gws-accounts',
  'google-workspace-mcp-credentials',
  'snowflake',
  'aws',
  'gcloud-keys',
  'dbt',
] as const;

const RETIREMENT_TIMEOUT_MS = 60_000;

/**
 * The only mounts are the session dir at the agent's own path and `.host` read-only over it, as the agent sees them,
 * so a link planted anywhere in `creds` resolves where the agent itself could already write, never on the host.
 * Exits non-zero when a staged directory is still there afterwards, or `creds` cannot be searched to tell.
 */
const RETIREMENT_SCRIPT =
  '[ -L /workspace/creds ] && exit 0; ' +
  'if [ -d /workspace/creds ] && [ ! -x /workspace/creds ]; then echo "creds is not searchable" >&2; exit 1; fi; rc=0; ' +
  `for kind in ${LEGACY_CREDENTIAL_KINDS.join(' ')}; do p="/workspace/creds/$kind"; ` +
  'if [ -d "$p" ] && [ ! -L "$p" ]; then rm -rf -- "$p"; if [ -e "$p" ]; then rc=1; fi; fi; done; ' +
  'rmdir /workspace/creds 2>/dev/null; exit $rc';

/** The session dir's path with no link from the (operator-configured, trusted) sessions root down to it. */
function bindSource(sessionPath: string): string {
  const root = sessionsBaseDir();
  const components = path.relative(root, sessionPath).split(path.sep);
  if (components.length !== 2 || components.some((c) => c === '' || c === '.' || c === '..')) {
    throw new Error(`Not a session directory: ${sessionPath}`);
  }
  const anchor = fs.realpathSync(root);
  assertNoLinkInDirectoryChain(anchor, ...components, '.host');
  const source = path.join(anchor, ...components);
  if (fs.realpathSync(source) !== source || source.includes(',')) throw new Error(`Unusable session path: ${source}`);
  return source;
}

function helperName(source: string): string {
  const name = `nanoclaw-legacy-creds-${path.basename(source)}`;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name)) throw new Error(`Unusable session id for a container name: ${name}`);
  return name;
}

const inFlight = new Set<string>();

/**
 * Deletes the legacy staged credential copies under `<session>/creds` from inside a disposable container started
 * from `image`, which the caller has just run; the host resolves no path inside the agent-writable tree.
 */
export async function retireLegacySessionCreds(sessionPath: string, image: string): Promise<void> {
  if (inFlight.has(sessionPath)) return;
  const source = bindSource(sessionPath);
  if (!fs.lstatSync(path.join(source, 'creds'), { throwIfNoEntry: false })) return;
  const name = helperName(source);
  inFlight.add(sessionPath);
  try {
    await runSandbox({
      name,
      image,
      mounts: [
        { source, target: '/workspace', readonly: false },
        { source: path.join(source, '.host'), target: '/workspace/.host', readonly: true },
      ],
      entrypoint: '/bin/sh',
      argv: ['-c', RETIREMENT_SCRIPT],
      timeoutMs: RETIREMENT_TIMEOUT_MS,
      memory: '64m',
      pids: 32,
      cpus: '0.5',
    });
  } finally {
    inFlight.delete(sessionPath);
  }
}
