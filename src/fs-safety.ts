import { randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';

/** The first entry of `parent`/`components` that is missing (the parent only), a symlink or not a directory. */
export function unsafeChainEntry(parent: string, ...components: string[]): string | null {
  let current = parent;
  for (const component of ['', ...components]) {
    current = path.join(current, component);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch {
      return component === '' ? `${current} is unreadable or missing` : null;
    }
    if (stat.isSymbolicLink()) return `${current} is a symlink to ${fs.readlinkSync(current)}`;
    if (!stat.isDirectory()) return `${current} is not a directory`;
  }
  return null;
}

function isNonSymlinkDirectoryChain(parent: string, ...components: string[]): boolean {
  return unsafeChainEntry(parent, ...components) === null;
}

/** Throws, naming the entry and a link's target, unless every existing entry of the chain is a real directory. */
export function assertNoLinkInDirectoryChain(parent: string, ...components: string[]): void {
  const unsafe = unsafeChainEntry(parent, ...components);
  if (unsafe !== null) throw new Error(`Unsafe directory chain: ${unsafe}`);
}

export function assertSinglePathEntry(entry: string): void {
  if (!entry || entry === '.' || entry === '..' || path.basename(entry) !== entry) {
    throw new Error(`Expected one path entry, got: ${entry}`);
  }
}

/** Fails closed on a container-planted symlink where a previously container-writable directory was. */
export function assertRealDirectory(dir: string): void {
  const stat = fs.lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Unsafe runtime directory (expected a real directory): ${dir}`);
  }
}

/**
 * Refuses any symlink in the chain. Callers must still revalidate the result immediately before Docker uses it
 * (the writable-tree TOCTOU window).
 */
export function resolveContainedRealDirectory(parent: string, ...components: string[]): string {
  if (!isNonSymlinkDirectoryChain(parent, ...components)) {
    throw new Error(
      `Unsafe contained directory (expected a non-symlink directory chain): ${path.join(parent, ...components)}`,
    );
  }

  const parentReal = fs.realpathSync(parent);
  const candidate = path.join(parent, ...components);
  assertRealDirectory(candidate);
  const candidateReal = fs.realpathSync(candidate);
  const relative = path.relative(parentReal, candidateReal);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Unsafe contained directory (path escapes root): ${candidate}`);
  }
  return candidateReal;
}

/**
 * Creates each missing directory of `components` below the real directory `parent`, one at a time, and refuses a link
 * or a non-directory on the way instead of following it. Returns the last one. The check holds at lookup time only: a
 * concurrent writer of these directories can still swap one before a later operation on the returned path.
 */
export function ensureRealDirectoryChain(parent: string, ...components: string[]): string {
  assertRealDirectory(parent);
  let current = parent;
  for (const component of components) {
    assertSinglePathEntry(component);
    current = path.join(current, component);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) {
      fs.mkdirSync(current);
    } else if (stat.isSymbolicLink()) {
      throw new Error(`Unsafe runtime directory: ${current} is a link to ${fs.readlinkSync(current)}`);
    } else if (!stat.isDirectory()) {
      throw new Error(`Unsafe runtime directory: ${current} is not a directory`);
    }
  }
  return current;
}

/** A symlink at the entry is unlinked, never traversed. */
export function removeUntrustedPathEntry(parent: string, entry: string): void {
  assertSinglePathEntry(entry);
  assertRealDirectory(parent);
  const target = path.join(parent, entry);
  if (fs.lstatSync(target, { throwIfNoEntry: false }) !== undefined) {
    fs.rmSync(target, { recursive: true, force: true });
  }
}

/** `wx`: a concurrent or unexpected replacement fails closed instead of being followed. */
export function replaceUntrustedFile(
  parent: string,
  entry: string,
  contents: string | Buffer,
  mode: number = 0o666,
): string {
  removeUntrustedPathEntry(parent, entry);
  const target = path.join(parent, entry);
  fs.writeFileSync(target, contents, { flag: 'wx', mode });
  return target;
}

export function replaceUntrustedDirectory(parent: string, entry: string): string {
  removeUntrustedPathEntry(parent, entry);
  const target = path.join(parent, entry);
  fs.mkdirSync(target);
  return target;
}

/**
 * The one atomic file writer: a fresh temp beside `target` with a random name, created O_EXCL|O_NOFOLLOW so a planted
 * entry is never opened through, fsynced, then renamed over `target`, which replaces a link there rather than
 * following it. Refuses if the entry at `target` afterwards is anything but a regular file with one link. Another
 * writer's complete file renamed over it is accepted; a link or a non-file is not, and an inode number alone cannot tell
 * them apart, because a link created after unlinking the written file can reuse its number.
 */
export function writeFileAtomic(
  target: string,
  content: string | Buffer,
  opts: { mode?: number; fsyncDir?: boolean } = {},
): void {
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;
  let temp = '';
  let fd: number | undefined;
  for (let attempt = 0; fd === undefined; attempt++) {
    temp = `${target}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`;
    try {
      fd = fs.openSync(temp, flags, opts.mode ?? 0o666);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST' || attempt >= 4) throw err;
    }
  }
  try {
    try {
      fs.writeFileSync(fd, content);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, target);
  } catch (err) {
    fs.rmSync(temp, { force: true });
    throw err;
  }
  const placed = fs.lstatSync(target);
  if (!placed.isFile() || placed.nlink !== 1) {
    throw new Error(`Atomic write of ${target} was replaced before it landed`);
  }
  if (opts.fsyncDir) {
    const dir = fs.openSync(path.dirname(target), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try {
      fs.fsyncSync(dir);
    } finally {
      fs.closeSync(dir);
    }
  }
}
