/**
 * Path containment for host reads of workgroup files the workgroup's own containers can rewrite (the claims board and
 * claims self-heal). Each rule is a specific escape in this fork's threat model.
 */
import fs from 'fs';
import path from 'path';

import { log } from './log.js';

/**
 * The largest declared file read into memory. The declared root is bind-mounted read-write into the workgroup's
 * containers, so an agent chooses every file's size, and the read is synchronous. 2 MiB is ~20x
 * the largest real artifact. Over the cap is a warn and no items, never a throw.
 * A caller reading many files per request passes a tighter `maxBytes`, because what blocks is count × size.
 */
const MAX_FILE_BYTES = 2 * 1024 * 1024;

function isInside(base: string, resolved: string): boolean {
  // Prefix PLUS separator: a bare `startsWith` lets `/groups/workgroup-evil` pass for `/groups/workgroup`. Equality
  // passes because `root: "."` is legal.
  return resolved === base || resolved.startsWith(base + path.sep);
}

/**
 * The path an OPEN descriptor points at (`/proc/self/fd/<fd>`), or null where the platform cannot say.
 * This makes {@link readContainedFile} race-free: a path-based realpath can be raced by an agent swapping a directory
 * component for a symlink, and a second `stat` traverses the same swapped path. The fd link cannot change after the
 * open.
 * Null without `/proc` (macOS); the caller's realpath fallback only narrows the window and exists for developer
 * checkouts, not as a sufficient check.
 */
function fdPath(fd: number): string | null {
  try {
    const p = fs.readlinkSync(`/proc/self/fd/${fd}`);
    return path.isAbsolute(p) ? p : null;
  } catch {
    return null;
  }
}

/**
 * `p` realpath'd if still inside `base`, else null. Every path a provider reads goes through here, not just the root:
 * once the root is pinned, the same escape is one `ln -s` on a leaf away. Never throws.
 */
export function containedRealpath(base: string, p: string): string | null {
  let resolved: string;
  try {
    resolved = fs.realpathSync(p);
  } catch {
    return null;
  }
  return isInside(base, resolved) ? resolved : null;
}

/**
 * `rootDir` must be a realpath. The file is opened FIRST and every later question is answered from the descriptor, so where `/proc` names it no
 * second traversal can be raced; see {@link fdPath}. On success the caller owns `fd` and must close it.
 */
export function openContainedFile(
  rootDir: string,
  target: string,
  opts?: { requireFdPath?: boolean },
):
  | { fd: number; stat: fs.Stats; realPath: string }
  | { refused: 'absent-or-escapes' | 'not-a-file' | 'unreadable'; err?: unknown } {
  let fd: number;
  try {
    // O_NONBLOCK, ALWAYS: opening an agent-planted FIFO blocks until a writer appears, before `fstat` can reject it,
    // hanging the host's event loop forever. A no-op on regular files.
    // NOT O_NOFOLLOW, deliberately: it only refuses the final component, the fd check below already closes the race,
    // and this seam allows a leaf symlink to another file inside the same root.
    fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  } catch {
    return { refused: 'absent-or-escapes' };
  }
  try {
    // `openSync` follows symlinks, so a successful open proves nothing about WHERE the file is; ask the descriptor.
    const fromFd = fdPath(fd);
    if (opts?.requireFdPath && fromFd === null) {
      fs.closeSync(fd);
      return { refused: 'unreadable' };
    }
    const opened = fromFd ?? fs.realpathSync(target);
    if (!isInside(rootDir, opened)) {
      fs.closeSync(fd);
      return { refused: 'absent-or-escapes' };
    }
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      fs.closeSync(fd);
      return { refused: 'not-a-file' };
    }
    return { fd, stat, realPath: opened };
  } catch (err) {
    fs.closeSync(fd);
    return { refused: 'unreadable', err };
  }
}

/** The first `size` bytes of an open file; fewer when it was truncated under us. */
export function readOpenFile(fd: number, size: number): Buffer {
  const buf = Buffer.allocUnsafe(size);
  let read = 0;
  while (read < size) {
    const n = fs.readSync(fd, buf, read, size - read, read);
    if (n === 0) break;
    read += n;
  }
  return buf.subarray(0, read);
}

/**
 * One contained file read as UTF-8 plus the mtime of the same open file. Null for absent, escaping, oversized and
 * unreadable alike, always logged.
 */
export function readContainedFile(
  label: string,
  rootDir: string,
  relative: string,
  workgroupId: string,
  maxBytes: number = MAX_FILE_BYTES,
): { text: string; mtimeIso: string } | null {
  const opened = openContainedFile(rootDir, path.join(rootDir, relative));
  if ('refused' in opened) {
    if (opened.refused === 'not-a-file') {
      log.warn(`${label}: not a regular file, emitting nothing`, { workgroupId, relative });
    } else if (opened.refused === 'unreadable') {
      log.warn(`${label}: file unreadable, emitting nothing`, { workgroupId, relative, err: opened.err });
    } else {
      log.warn(`${label}: file absent or escapes the root, emitting nothing`, { workgroupId, relative });
    }
    return null;
  }
  const { fd, stat } = opened;
  try {
    if (stat.size > maxBytes) {
      log.warn(`${label}: file is larger than the read cap, emitting nothing`, {
        workgroupId,
        relative,
        size: stat.size,
        cap: maxBytes,
      });
      return null;
    }
    return { text: readOpenFile(fd, stat.size).toString('utf8'), mtimeIso: new Date(stat.mtimeMs).toISOString() };
  } catch (err) {
    log.warn(`${label}: file unreadable, emitting nothing`, { workgroupId, relative, err });
    return null;
  } finally {
    fs.closeSync(fd);
  }
}
