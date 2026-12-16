import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const WORKGROUP_CODEX_HOME_PREFIX = '.codex-containers-workgroup-';

function resolveExistingPath(file) {
  try {
    return fs.realpathSync.native(file);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
    const entry = fs.lstatSync(file, { throwIfNoEntry: false });
    const parent = path.dirname(file);
    if (parent === file) throw err;
    const resolvedParent = resolveExistingPath(parent);
    // A dangling auth link still has a destination worth checking.
    if (entry?.isSymbolicLink()) {
      return resolveExistingPath(path.resolve(resolvedParent, fs.readlinkSync(file)));
    }
    if (entry) throw err;
    return path.join(resolvedParent, path.basename(file));
  }
}

export function isReservedCodexCredential(home) {
  const reserved = (file) => file.split(path.sep).some((part) => part.startsWith(WORKGROUP_CODEX_HOME_PREFIX));
  if (reserved(home)) return true;
  const resolved = resolveExistingPath(home);
  return reserved(resolved) || reserved(resolveExistingPath(path.join(resolved, 'auth.json')));
}

export function assertHostCodexCredential(home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')) {
  if (isReservedCodexCredential(home)) {
    throw new Error('This workgroup Codex login is reserved for its containers');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = isReservedCodexCredential(process.argv[2]) ? 2 : 0;
  } catch {
    console.error('codex-exec: could not verify the Codex credential path');
    process.exitCode = 2;
  }
}
