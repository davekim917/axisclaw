import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

const SAFE_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const BASE_CONFIG = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'credential.helper=',
  '-c',
  'protocol.file.allow=always',
  // `log.showSignature` runs `gpg.program` on every `git log` and `stash list`, and a container can set both.
  '-c',
  'log.showSignature=false',
  '-c',
  'gpg.program=/bin/false',
  '-c',
  'gpg.ssh.program=/bin/false',
  '-c',
  'gpg.x509.program=/bin/false',
];

const FILTER_OVERRIDE_ENV = {
  NANOCLAW_GIT_EMPTY: '',
  NANOCLAW_GIT_CAT: '/bin/cat',
  NANOCLAW_GIT_FALSE: 'false',
};

export function safeGitEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PATH: SAFE_PATH,
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '/bin/false',
    SSH_ASKPASS: '/bin/false',
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_OPTIONAL_LOCKS: '0',
    ...extra,
    ...FILTER_OVERRIDE_ENV,
    // A promisor remote's lazy fetch runs that remote's configured upload-pack, and a multi-valued key loses to the
    // repository's own value, so only this switch stops a missing object from running a repository-chosen command.
    GIT_NO_LAZY_FETCH: '1',
  };
}

/** Command-line config outranks repository-local config. Filters use `--config-env`, which splits at the last `=`, so any name stays in the key. */
export function safeGitArgs(
  args: readonly string[],
  localConfigPath?: string,
  additionalFilterNames: readonly string[] = [],
  options: { timeoutMs?: number } = {},
): string[] {
  const overrides = [...BASE_CONFIG];
  const filterNames = new Set(additionalFilterNames);
  if (localConfigPath) {
    for (const name of localFilterNames(localConfigPath, options.timeoutMs)) filterNames.add(name);
  }
  for (const name of [...filterNames].sort()) {
    overrides.push(
      `--config-env=filter.${name}.process=NANOCLAW_GIT_EMPTY`,
      `--config-env=filter.${name}.clean=NANOCLAW_GIT_CAT`,
      `--config-env=filter.${name}.smudge=NANOCLAW_GIT_CAT`,
      `--config-env=filter.${name}.required=NANOCLAW_GIT_FALSE`,
    );
  }
  return [...overrides, ...args];
}

/** Resolve filters from the repository's effective local/include/worktree config without executing them. */
export function safeGitFilterNames(gitDir: string, workTree?: string): string[] {
  const args = [
    ...BASE_CONFIG,
    '--git-dir',
    gitDir,
    ...(workTree ? ['--work-tree', workTree] : []),
    'config',
    '--includes',
  ];
  return filterNamesFrom(args);
}

function localFilterNames(configPath: string, timeoutMs?: number): string[] {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(configPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`unsafe Git config path: ${configPath}`);
  return filterNamesFrom(['config', '--file', configPath, '--includes'], timeoutMs);
}

const FILTER_VARIABLES = ['clean', 'smudge', 'process', 'required'];

/** Appended to a `git config` invocation; run it with `FILTER_DISCOVERY_ENV` and read the output with `parseFilterKeys`. */
export const FILTER_DISCOVERY_ARGS = [
  '--null',
  '--name-only',
  '--get-regexp',
  `^filter\\..*\\.(${FILTER_VARIABLES.join('|')})$`,
];
// In a UTF-8 locale git's regex `.` skips an invalid byte, so such a name would go undiscovered.
export const FILTER_DISCOVERY_ENV = { LANG: 'C', LC_ALL: 'C' };

export function parseFilterKeys(output: Buffer): string[] {
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  const keys = utf8.decode(output).split('\0');
  if (keys.pop() !== '') throw new Error('unterminated git config key');
  const names = new Set<string>();
  for (const key of keys) {
    const variable = FILTER_VARIABLES.find((name) => key.startsWith('filter.') && key.endsWith(`.${name}`));
    if (variable === undefined || key.length < 'filter.'.length + variable.length + 1) {
      throw new Error(`unexpected git config key: ${JSON.stringify(key)}`);
    }
    names.add(key.slice('filter.'.length, key.length - variable.length - 1));
  }
  return [...names].sort();
}

function filterNamesFrom(configArgs: string[], timeoutMs = 10_000): string[] {
  let output: Buffer;
  try {
    output = execFileSync('git', [...configArgs, ...FILTER_DISCOVERY_ARGS], {
      env: safeGitEnv(FILTER_DISCOVERY_ENV),
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
    });
  } catch (error) {
    const status = (error as NodeJS.ErrnoException & { status?: number }).status;
    if (status === 1) return [];
    throw error;
  }
  return parseFilterKeys(output);
}

/** Agent-written config is at most this large; a bigger file is refused, not parsed. */
const CONFIG_MAX_BYTES = 1024 * 1024;
/** Config reads see no user, system or global config: only the bytes they are given. */
const CONFIG_READ_ENV = { HOME: '/nonexistent' };

/**
 * Reads one config file's bytes through a descriptor opened without following a link or blocking on a FIFO, checks
 * that descriptor is a regular file under the cap, and hands Git the bytes on stdin. Git parses them with
 * `--no-includes`: it opens no path the config names and runs nothing it names.
 */
function gitConfigOf(configPath: string, args: readonly string[]): string {
  const fd = fs.openSync(configPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  let bytes: Buffer;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error(`unsafe Git config path: ${configPath}`);
    if (stat.size > CONFIG_MAX_BYTES)
      throw new Error(`Git config is larger than ${CONFIG_MAX_BYTES} bytes: ${configPath}`);
    bytes = Buffer.alloc(CONFIG_MAX_BYTES + 1);
    const read = fs.readSync(fd, bytes, 0, bytes.length, 0);
    if (read > CONFIG_MAX_BYTES) throw new Error(`Git config is larger than ${CONFIG_MAX_BYTES} bytes: ${configPath}`);
    // A short read would hand Git a truncated file, dropping its last keys.
    if (read !== stat.size) throw new Error(`Git config changed size while it was read: ${configPath}`);
    bytes = bytes.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
  return execFileSync('git', ['config', '--file', '-', '--no-includes', ...args], {
    input: bytes,
    encoding: 'utf8',
    env: safeGitEnv(CONFIG_READ_ENV),
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 10_000,
    // `--list -z` of a file of valueless keys prints more than its input; this bounds it well above the 1 MiB input.
    maxBuffer: 16 * CONFIG_MAX_BYTES,
  });
}

export function safeGitConfigGet(configPath: string, key: string): string | null {
  try {
    return gitConfigOf(configPath, ['--get', key]).trim();
  } catch (error) {
    const status = (error as NodeJS.ErrnoException & { status?: number }).status;
    if (status === 1) return null;
    throw error;
  }
}

/** Every entry of one config file, includes not followed; a key with no value reads `true`, as Git's bool does. */
export function safeGitConfigList(configPath: string): Array<[string, string]> {
  return gitConfigOf(configPath, ['--list', '-z'])
    .split('\0')
    .filter(Boolean)
    .map((entry) => {
      const newline = entry.indexOf('\n');
      return newline === -1 ? [entry, 'true'] : [entry.slice(0, newline), entry.slice(newline + 1)];
    });
}

/** One key as Git types it, from one file, includes not followed: `null` when unset, `'invalid'` when Git rejects it. */
export function safeGitConfigTyped(configPath: string, key: string, type: 'bool' | 'int'): string | null {
  try {
    return gitConfigOf(configPath, [`--type=${type}`, '--get', key]).trim();
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status === 1) return null;
    // A value Git cannot type exits with a status; a file that could not be read at all throws, as it always did.
    if (typeof status === 'number') return 'invalid';
    throw error;
  }
}

/** Sets exactly one key, leaving every other untouched (a template rewrite would drop non-template keys). */
export function safeGitConfigSet(configPath: string, key: string, value: string): void {
  const stat = fs.lstatSync(configPath);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`unsafe Git config path: ${configPath}`);
  execFileSync('git', ['config', '--file', configPath, key, value], {
    encoding: 'utf8',
    env: safeGitEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10_000,
  });
}

export function repositoryConfigPath(gitDir: string): string {
  return path.join(gitDir, 'config');
}
