/**
 * The publish, pointer and prune steps a content-keyed snapshot store shares: `<root>/<key>/` is one published
 * snapshot, never replaced while a container may mount it, and a pointer file names the key a spawn mounts.
 */
import { createHash } from 'crypto';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';

/** Longer than any spawn takes from resolving its mounts to `docker run`, a gap no docker listing can see. */
export const SUPERSEDED_GRACE_MS = 30 * 60_000;

export function isDirectory(p: string): boolean {
  try {
    return fs.lstatSync(p).isDirectory();
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuses: a path that cannot be inspected is not a snapshot, so no spawn mounts it
  } catch {
    return false;
  }
}

/** A rename on the store's own filesystem; an existing key is never replaced, since a container may mount it. */
export async function publishSnapshotDir(target: string, staged: string): Promise<void> {
  await fsp.mkdir(path.dirname(target), { recursive: true });
  if (isDirectory(target)) return;
  await fsp.rename(staged, target);
}

/** Replaces `file` by rename, so a reader sees the old pointer or the new one, never a partial write. */
export async function writePointerFile(file: string, value: unknown): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(`${file}.tmp`, `${JSON.stringify(value, null, 2)}\n`);
  await fsp.rename(`${file}.tmp`, file);
}

/**
 * The keys a pointer moving from `previous` to `key` keeps as retired, with when each was retired: earlier retirements
 * still on disk, and the previous key from now.
 */
export function retiredKeys(
  previous: { key: string; retired: Record<string, string>; empty?: boolean } | null,
  key: string,
  onDisk: (key: string) => boolean,
  nowIso: string,
): Record<string, string> {
  const retired: Record<string, string> = {};
  for (const [oldKey, at] of Object.entries(previous?.retired ?? {})) {
    if (oldKey !== key && onDisk(oldKey)) retired[oldKey] = at;
  }
  if (previous && !previous.empty && previous.key !== key) retired[previous.key] = nowIso;
  return retired;
}

/** Whether a running container mounts `dir` or anything inside it. */
export function isMountedSource(mounted: readonly string[], dir: string): boolean {
  return mounted.some((source) => source === dir || source.startsWith(`${dir}/`));
}

/**
 * A hash of every path, mode, size, mtime and link target under `dir`, skipping each entry `skip` names (with its
 * path relative to `dir`), so a change anywhere in the tree changes it without reading a file.
 */
export async function treeStatSignature(dir: string, skip: (name: string, rel: string) => boolean): Promise<string> {
  const hash = createHash('sha256');
  const walk = async (current: string, rel: string): Promise<void> => {
    const entries = (await fsp.readdir(current, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (skip(entry.name, relPath)) continue;
      const full = path.join(current, entry.name);
      const stat = await fsp.lstat(full);
      if (stat.isDirectory()) {
        // A directory's own size and mtime move whenever an entry comes and goes; its entries already say so.
        hash.update(`${relPath}\0dir\n`);
        await walk(full, relPath);
        continue;
      }
      const link = stat.isSymbolicLink() ? await fsp.readlink(full) : '';
      hash.update(`${relPath}\0${stat.mode}\0${stat.size}\0${stat.mtimeMs}\0${link}\n`);
    }
  };
  await walk(dir, '');
  return hash.digest('hex');
}
