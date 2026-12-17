/**
 * runc resolves each bind's destination inside the container as it mounts it, following any link on the way, and
 * binds at the same depth mount in no fixed order. A link left in another bind's host directory (a session directory,
 * a group directory) can therefore carry a later bind anywhere in the container, over the runner source included.
 */
import fs from 'fs';
import path from 'path';

interface Bind {
  hostPath: string;
  containerPath: string;
}

function inspect(file: string): fs.Stats | 'not-a-directory' | undefined {
  try {
    return fs.lstatSync(file, { throwIfNoEntry: false });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOTDIR') return 'not-a-directory';
    throw err;
  }
}

/** The destination as Docker stores it: Go's `path.Clean`, which also drops a trailing slash. */
export function canonicalContainerPath(containerPath: string): string {
  const clean = path.posix.normalize(containerPath);
  return clean.length > 1 ? clean.replace(/\/+$/, '') : clean;
}

export function canonicalMountDestinations<T extends Bind>(mounts: readonly T[]): T[] {
  return mounts.map((m) => {
    const containerPath = canonicalContainerPath(m.containerPath);
    return containerPath === m.containerPath ? m : { ...m, containerPath };
  });
}

/**
 * The bind Docker resolves `containerPath` through: the one with the longest destination strictly enclosing it.
 * Destinations must already be canonical.
 */
export function enclosingBind<T extends Bind>(mounts: readonly T[], containerPath: string): T | undefined {
  return mounts
    .filter(
      (m) =>
        containerPath.startsWith(m.containerPath === '/' ? '/' : `${m.containerPath}/`) &&
        containerPath !== m.containerPath,
    )
    .sort((a, b) => b.containerPath.length - a.containerPath.length)[0];
}

/**
 * Each mount whose destination lies below another bind, walked component by component through the nearest such
 * bind's host directory: a component that is a link, or one that must be a directory and is not, is a problem. A
 * missing component is not: Docker creates it inside that host directory.
 */
export function mountDestinationProblems(input: readonly Bind[]): string[] {
  const mounts = canonicalMountDestinations(input);
  const problems: string[] = [];
  for (const mount of mounts) {
    const parent = enclosingBind(mounts, mount.containerPath);
    if (!parent) continue;
    const parts = path.posix.relative(parent.containerPath, mount.containerPath).split('/');
    let host = parent.hostPath;
    for (const [index, part] of parts.entries()) {
      host = path.join(host, part);
      const stat = inspect(host);
      if (stat === undefined) break;
      if (stat === 'not-a-directory') {
        problems.push(`${mount.containerPath}: ${path.dirname(host)} is not a directory`);
        break;
      }
      if (stat.isSymbolicLink()) {
        problems.push(`${mount.containerPath}: ${host} is a link to ${fs.readlinkSync(host)}`);
        break;
      }
      if (index < parts.length - 1 && !stat.isDirectory()) {
        problems.push(`${mount.containerPath}: ${host} is not a directory`);
        break;
      }
    }
  }
  return problems;
}

/** Refuses the spawn, naming each path and where its link points, rather than repairing what an agent left. */
export function assertMountDestinationsUnlinked(mounts: readonly Bind[]): void {
  const problems = mountDestinationProblems(mounts);
  if (problems.length > 0) {
    throw new Error(
      `Refusing the spawn: a mount destination passes through a link or a non-directory, which would carry the bind ` +
        `elsewhere in the container: ${problems.join('; ')}`,
    );
  }
}
