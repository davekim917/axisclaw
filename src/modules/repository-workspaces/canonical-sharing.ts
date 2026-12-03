import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

import { DATA_DIR } from '../../config.js';
import { log } from '../../log.js';
import { atomicJson, canonicalRepoDir, repositoryCoordinationDir } from '../../repository-workspaces.js';
import { safeGitEnv } from '../../safe-git.js';

const PACK_RECORD_FILENAME = 'canonical-packs.json';

function lstatOrNull(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function isShallow(repoPath: string): boolean {
  return lstatOrNull(path.join(repoPath, '.git', 'shallow')) !== null;
}

function gitConfigEntries(configPath: string): Array<[string, string]> {
  const stat = fs.lstatSync(configPath);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`unsafe Git config path: ${configPath}`);
  const listed = execFileSync('git', ['config', '--file', configPath, '--no-includes', '--list', '-z'], {
    encoding: 'utf8',
    env: safeGitEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10_000,
  });
  return listed
    .split('\0')
    .filter(Boolean)
    .map((entry) => {
      const newline = entry.indexOf('\n');
      return newline === -1 ? [entry, 'true'] : [entry.slice(0, newline), entry.slice(newline + 1)];
    });
}

function gitConfigTyped(configPath: string, key: string, type: 'bool' | 'int'): string | null {
  try {
    return execFileSync('git', ['config', '--file', configPath, '--no-includes', `--type=${type}`, '--get', key], {
      encoding: 'utf8',
      env: safeGitEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10_000,
    }).trim();
  } catch (error) {
    return (error as { status?: number }).status === 1 ? null : 'invalid';
  }
}

function canonicalPacks(canonical: string): Record<string, string> | null {
  const packDir = path.join(canonical, '.git', 'objects', 'pack');
  const packs: Record<string, string> = {};
  const stat = lstatOrNull(packDir);
  if (stat === null) return packs;
  if (!stat.isDirectory()) return null;
  for (const name of fs.readdirSync(packDir).sort()) {
    if (!name.endsWith('.pack')) continue;
    const stat = fs.lstatSync(path.join(packDir, name), { bigint: true });
    packs[name] = `${stat.dev}:${stat.ino}`;
  }
  return packs;
}

export interface CanonicalSharingCheck {
  problems: string[];
  removedPacks: string[];
}

/** Updates the host-only pack record, so the caller holds the repository lock. */
export function canonicalSharingProblems(input: {
  workgroupId: string;
  repo: string;
  dataDir?: string;
}): CanonicalSharingCheck {
  const dataDir = input.dataDir ?? DATA_DIR;
  const canonical = canonicalRepoDir(input.workgroupId, input.repo, dataDir);
  const problems: string[] = [];
  const probe = (label: string, check: () => void): void => {
    try {
      check();
    } catch (error) {
      problems.push(`${label} unreadable: ${(error as NodeJS.ErrnoException).code ?? 'error'}`);
    }
  };
  probe('shallow file', () => {
    if (isShallow(canonical)) problems.push('shallow history');
  });
  const configPath = path.join(canonical, '.git', 'config');
  try {
    const config = new Map<string, string>();
    for (const [key, value] of gitConfigEntries(configPath)) config.set(key, value);
    if (gitConfigTyped(configPath, 'gc.auto', 'int') !== '0') problems.push('gc.auto is not 0');
    const strategy = config.get('maintenance.strategy');
    if (strategy !== undefined && strategy !== 'none') problems.push(`maintenance.strategy is ${strategy}`);
    for (const [key, value] of config) {
      if (/^maintenance\..+\.enabled$/i.test(key) && gitConfigTyped(configPath, key, 'bool') !== 'false') {
        problems.push(`${key} is ${value}`);
      }
    }
  } catch (error) {
    problems.push(`config unreadable: ${(error as NodeJS.ErrnoException).code ?? 'error'}`);
  }
  for (const name of ['alternates', 'http-alternates']) {
    probe(`objects/info/${name}`, () => {
      const stat = lstatOrNull(path.join(canonical, '.git', 'objects', 'info', name));
      if (stat && !stat.isFile()) problems.push(`objects/info/${name} is not a regular file`);
      else if ((stat?.size ?? 0) > 0) problems.push(`objects/info/${name} is not empty`);
    });
  }
  let current: Record<string, string> | null;
  try {
    current = canonicalPacks(canonical);
  } catch (error) {
    problems.push(`objects/pack unreadable: ${(error as NodeJS.ErrnoException).code ?? 'error'}`);
    return { problems, removedPacks: [] };
  }
  if (current === null) {
    problems.push('objects/pack is not a real directory');
    return { problems, removedPacks: [] };
  }
  const recordPath = path.join(repositoryCoordinationDir(input.workgroupId, input.repo, dataDir), PACK_RECORD_FILENAME);
  let recorded: Record<string, string> = {};
  let recordStat: fs.Stats | null;
  try {
    recordStat = lstatOrNull(recordPath);
  } catch {
    problems.push(`pack record unreadable, kept as it is: ${recordPath}`);
    return { problems, removedPacks: [] };
  }
  if (recordStat !== null) {
    try {
      if (!recordStat.isFile()) throw new Error('not a regular file');
      const parsed = JSON.parse(fs.readFileSync(recordPath, 'utf8')) as { packs?: unknown };
      const packs = parsed.packs;
      if (
        !packs ||
        typeof packs !== 'object' ||
        Array.isArray(packs) ||
        !Object.values(packs).every((id) => typeof id === 'string' && /^\d+:\d+$/.test(id))
      ) {
        throw new Error('not a pack record');
      }
      recorded = packs as Record<string, string>;
    } catch {
      problems.push(`pack record unreadable, kept as it is: ${recordPath}`);
      return { problems, removedPacks: [] };
    }
  }
  const removedPacks = Object.keys(recorded).filter((name) => current[name] !== recorded[name]);
  if (JSON.stringify(recorded) !== JSON.stringify(current)) {
    try {
      atomicJson(recordPath, { packs: current });
    } catch (error) {
      problems.push(`pack record could not be written: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { problems, removedPacks };
}

const reportedProblems = new Map<string, string>();

export function reportCanonicalSharing(input: { workgroupId: string; repo: string; dataDir?: string }): string[] {
  const { problems: state, removedPacks } = canonicalSharingProblems(input);
  const problems =
    removedPacks.length > 0
      ? [...state, `${removedPacks.length} pack(s) removed or rewritten since the last stored record`]
      : state;
  const key = `${path.resolve(input.dataDir ?? DATA_DIR)}:${input.workgroupId}/${input.repo}`;
  const signature = JSON.stringify([...state].sort());
  const previous = reportedProblems.get(key);
  const changed = (previous ?? '[]') !== signature;
  if (problems.length > 0 && (changed || removedPacks.length > 0)) {
    log.warn('Canonical repository breaks the object-sharing contract', {
      workgroupId: input.workgroupId,
      repo: input.repo,
      problems,
    });
  }
  if (changed && state.length === 0) {
    log.info('Canonical repository meets the object-sharing contract again', {
      workgroupId: input.workgroupId,
      repo: input.repo,
    });
  }
  reportedProblems.set(key, signature);
  return problems;
}

export function _resetCanonicalSharingReportsForTesting(): void {
  reportedProblems.clear();
}
