/**
 * Runs Git (or a worker that runs Git) in a disposable container whose only view of the host is the bind mounts
 * named here. A repository an agent can write may configure programs (hooks, filters, fsmonitor, a pager); in here
 * they run with no network, no capabilities, a read-only root and the host's uid, and can reach only the mounts.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

import { RUNTIME_QUERY_TIMEOUT_MS, runRuntime } from './container-runtime.js';
import { assertNoLinkInDirectoryChain } from './fs-safety.js';
import { log } from './log.js';

export interface SandboxMount {
  source: string;
  target: string;
  readonly: boolean;
}

export interface SandboxRun {
  /** The container name; one run per name at a time. */
  name: string;
  image: string;
  mounts: readonly SandboxMount[];
  entrypoint: string;
  argv: readonly string[];
  env?: Readonly<Record<string, string>>;
  workdir?: string;
  timeoutMs: number;
  memory: string;
  pids: number;
  cpus: string;
}

/**
 * `components` below `trustedRoot`, proved to have no link anywhere on the way down and to resolve to itself, so a
 * bind mount of it cannot be steered elsewhere. Docker's `--mount` value is comma-separated, so a comma is refused.
 */
export function provenBindSource(trustedRoot: string, ...components: string[]): string {
  const anchor = fs.realpathSync(trustedRoot);
  assertNoLinkInDirectoryChain(anchor, ...components);
  const source = path.join(anchor, ...components);
  if (fs.realpathSync(source) !== source || source.includes(',')) throw new Error(`Unusable bind source: ${source}`);
  return source;
}

/** A regular file under a proven directory, itself no link, for a read-only file mount. */
export function provenBindFile(directory: string, name: string): string {
  const file = path.join(directory, name);
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() || !stat.isFile() || file.includes(',')) throw new Error(`Unusable bind file: ${file}`);
  return file;
}

export function sandboxRunArgs(run: SandboxRun, uid: number, gid: number): string[] {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(run.name)) throw new Error(`Unusable sandbox name: ${run.name}`);
  const mounts = run.mounts.flatMap((mount) => {
    for (const value of [mount.source, mount.target]) {
      if (!path.isAbsolute(value) || value.includes(',')) throw new Error(`Unusable sandbox mount path: ${value}`);
    }
    return ['--mount', `type=bind,source=${mount.source},target=${mount.target}${mount.readonly ? ',readonly' : ''}`];
  });
  const env = Object.entries(run.env ?? {}).flatMap(([key, value]) => ['--env', `${key}=${value}`]);
  return [
    'run',
    '--rm',
    '--name',
    run.name,
    '--pull',
    'never',
    '--network',
    'none',
    '--read-only',
    '--tmpfs',
    '/tmp:rw,nosuid,nodev,size=2g,mode=1777',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--memory',
    run.memory,
    '--pids-limit',
    String(run.pids),
    '--cpus',
    run.cpus,
    '--user',
    `${uid}:${gid}`,
    ...env,
    ...mounts,
    ...(run.workdir ? ['--workdir', run.workdir] : []),
    '--entrypoint',
    run.entrypoint,
    run.image,
    ...run.argv,
  ];
}

const inFlight = new Set<string>();

/** Starts the run and returns its stdout; throws on a non-zero exit, a runtime failure or the timeout. */
export async function runSandbox(run: SandboxRun): Promise<string> {
  if (inFlight.has(run.name)) throw new Error(`Sandbox ${run.name} is already running`);
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (uid === undefined || gid === undefined) throw new Error('The git sandbox needs a POSIX host uid');
  inFlight.add(run.name);
  try {
    await runRuntime(['rm', '-f', run.name], RUNTIME_QUERY_TIMEOUT_MS);
    try {
      return await runRuntime(sandboxRunArgs(run, uid, gid), run.timeoutMs);
    } catch (err) {
      // A timeout or an output overflow kills only the docker client; the named container may still run.
      await runRuntime(['rm', '-f', run.name], RUNTIME_QUERY_TIMEOUT_MS).catch((cleanupErr: unknown) =>
        log.warn('Failed git sandbox not removed; the next run removes it first', {
          name: run.name,
          err: cleanupErr,
        }),
      );
      throw err;
    }
  } finally {
    inFlight.delete(run.name);
  }
}

/** The running build's own module dir (`dist/` in production, `src/` under a test), so an entry runs the deployed code. */
const MODULE_FILE = fileURLToPath(import.meta.url);
const MODULE_DIR = path.dirname(MODULE_FILE);
const REPO_ROOT = path.dirname(MODULE_DIR);
const SANDBOX_SOURCE_ROOT = '/opt/nanoclaw';
const SANDBOX_MODULE_DIR = `${SANDBOX_SOURCE_ROOT}/${path.basename(MODULE_DIR)}`;
/** Where an entry finds its request (src/sandbox-entry-io.ts reads it): a file, since a request can outgrow one argument. */
const SANDBOX_REQUEST_DIR = '/opt/nanoclaw-request';

/** `target` as a link-free bind source under whichever of `roots` holds it, or null when none does. */
export function provenUnderRoots(target: string, roots: readonly string[]): string | null {
  const resolved = path.resolve(target);
  for (const root of roots) {
    const rel = path.relative(fs.realpathSync(root), resolved);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    return provenBindSource(root, ...rel.split(path.sep));
  }
  return null;
}

export interface SandboxedEntryRun<T> {
  /** A module in this build's own dir, without its extension. */
  entry: string;
  request: unknown;
  /** Data mounts beyond the build, its dependencies and the request. */
  mounts: readonly SandboxMount[];
  name: string;
  image: string;
  timeoutMs: number;
  memory: string;
  pids: number;
  cpus: string;
  /** Validates the entry's last `RESULT` value; throws on anything malformed. */
  parse: (value: unknown) => T;
}

/** The build, its dependencies and the request first, all read-only, then the run's own data mounts. */
export function sandboxedEntryMounts(requestDir: string, data: readonly SandboxMount[]): SandboxMount[] {
  return [
    { source: provenBindSource(REPO_ROOT, path.basename(MODULE_DIR)), target: SANDBOX_MODULE_DIR, readonly: true },
    {
      source: provenBindSource(REPO_ROOT, 'node_modules'),
      target: `${SANDBOX_SOURCE_ROOT}/node_modules`,
      readonly: true,
    },
    { source: requestDir, target: SANDBOX_REQUEST_DIR, readonly: true },
    ...data,
  ];
}

/**
 * Runs one of this build's entries under bun in the sandbox, with its request as a mounted file, and returns its
 * parsed result. Throws on any failure: the caller decides what an unanswered run means.
 */
export async function runSandboxedEntry<T>(run: SandboxedEntryRun<T>): Promise<T> {
  const tmp = fs.realpathSync(os.tmpdir());
  const requestDir = provenBindSource(tmp, path.basename(fs.mkdtempSync(path.join(tmp, 'nanoclaw-sandbox-request-'))));
  try {
    fs.writeFileSync(path.join(requestDir, 'request.json'), JSON.stringify(run.request));
    const stdout = await runSandbox({
      name: run.name,
      image: run.image,
      mounts: sandboxedEntryMounts(requestDir, run.mounts),
      entrypoint: 'bun',
      argv: [`${SANDBOX_MODULE_DIR}/${run.entry}${path.extname(MODULE_FILE)}`],
      env: { HOME: '/tmp' },
      timeoutMs: run.timeoutMs,
      memory: run.memory,
      pids: run.pids,
      cpus: run.cpus,
    });
    const line = stdout
      .split('\n')
      .reverse()
      .find((candidate) => candidate.startsWith('RESULT '));
    if (!line) throw new Error(`${run.entry} printed no result`);
    return run.parse(JSON.parse(line.slice('RESULT '.length)));
  } finally {
    fs.rmSync(requestDir, { recursive: true, force: true });
  }
}
