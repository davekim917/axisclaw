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

function assertSinglePathEntry(entry: string): void {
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
