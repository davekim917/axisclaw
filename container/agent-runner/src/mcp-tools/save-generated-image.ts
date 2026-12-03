import { dlopen, FFIType, ptr, read } from 'bun:ffi';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import { getConfig } from '../config.js';
import { AGY_WORKSPACE_CUSTOMIZATION_DIRS } from '../providers/agy-workspace-dirs.js';
import { isAllowedFilePath, readAgyGeneratedImage, SEND_FILE_MAX_BYTES } from './core.js';
import { registerTools } from './server.js';
import { err, log, ok } from './tool-helpers.js';
import type { McpToolDefinition } from './types.js';

type ImageFormat = 'jpeg' | 'png' | 'webp';

const DEFAULT_BASE_DIR = '/workspace/agent';
/**
 * The content studio's project roots. agy's MCP dispatch runs none of the guard's edit-path protections, so these
 * roots are the whole write boundary.
 */
const DEFAULT_ALLOWED_ROOTS: readonly string[] = [
  '/workspace/workgroup/artifacts',
  '/workspace/agent/content-studio',
  '/workspace/agent/artifacts',
];
const DEFAULT_WORKSPACE_ROOTS: readonly string[] = ['/workspace/agent', '/workspace/workgroup'];

/** agy's config dirs, plus the segments the shared file-protection policy guards wherever they sit. */
const PROTECTED_SEGMENTS = new Set([...AGY_WORKSPACE_CUSTOMIZATION_DIRS, '.gemini', '.git', 'terraform']);
const RESERVED_DELIVERY_PREFIXES = ['delivery-', 'ship-'];
const RESERVED_STUDIO_FILENAMES = new Set(['spend_log.jsonl']);

const FORMAT_INFO: Record<ImageFormat, { label: string; extensions: readonly string[] }> = {
  jpeg: { label: 'JPEG', extensions: ['.jpg', '.jpeg'] },
  png: { label: 'PNG', extensions: ['.png'] },
  webp: { label: 'WebP', extensions: ['.webp'] },
};

const WEBP_RIFF = Buffer.from('RIFF', 'ascii');
const WEBP_SIGNATURE = Buffer.from('WEBP', 'ascii');

export interface SaveGeneratedImageOptions {
  brainRoot?: string;
  baseDir?: string;
  allowedRoots?: readonly string[];
  workspaceRoots?: readonly string[];
  maxBytes?: number;
  beforeRename?: () => void;
  beforeProjectLock?: () => void;
}

function formatForExtension(filePath: string): ImageFormat | null {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'jpeg';
  if (ext === '.png') return 'png';
  if (ext === '.webp') return 'webp';
  return null;
}

/** Magic-byte verification blocks smuggling non-image files (e.g. via hard links) under an image name. */
function detectImageFormat(bytes: Buffer): ImageFormat | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'jpeg';
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'png';
  }
  if (bytes.length >= 12 && bytes.subarray(0, 4).equals(WEBP_RIFF) && bytes.subarray(8, 12).equals(WEBP_SIGNATURE)) {
    return 'webp';
  }
  return null;
}

function isStrictlyUnder(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function protectedSegment(candidate: string): string | null {
  return candidate.split(path.sep).find((segment) => PROTECTED_SEGMENTS.has(segment.toLowerCase())) ?? null;
}

function reservedDeliverySegment(candidate: string): string | null {
  return (
    candidate.split(path.sep).find((segment) => {
      const lower = segment.toLowerCase();
      return (
        RESERVED_STUDIO_FILENAMES.has(lower) ||
        RESERVED_DELIVERY_PREFIXES.some((prefix) => lower.startsWith(prefix))
      );
    }) ?? null
  );
}

function normalizedRelParts(relPath: string): string[] | null {
  if (!relPath || path.isAbsolute(relPath)) return null;
  const parts = relPath.split('/').filter((seg) => seg.length > 0);
  if (parts.length === 0 || parts.some((seg) => seg === '.' || seg === '..')) return null;
  return parts;
}

function pathPartsOverlap(a: readonly string[], b: readonly string[]): boolean {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return false;
  }
  return n > 0;
}

const LOCK_EX = 2;
const LOCK_UN = 8;
const O_CLOEXEC = process.platform === 'darwin' ? 0x1000000 : 0o2000000;
const O_TMPFILE = process.platform === 'linux' ? 0o20000000 | fs.constants.O_DIRECTORY : 0;
const AT_FDCWD = -100;
const AT_SYMLINK_FOLLOW = 0x400;

interface PosixDirOps {
  flock(fd: number, op: number): number;
  openatDir(dirFd: number, name: string, flags: number): { fd: number; errno: number };
  openatCreate(dirFd: number, name: string, flags: number, mode: number): { fd: number; errno: number };
  linkat(oldDirFd: number, oldName: string, newDirFd: number, newName: string, flags: number): { rc: number; errno: number };
  renameat(oldDirFd: number, oldName: string, newDirFd: number, newName: string): { rc: number; errno: number };
}

let posixOps: PosixDirOps | null | undefined;

function getPosixOps(): PosixDirOps | null {
  if (posixOps !== undefined) return posixOps;
  try {
    const isDarwin = process.platform === 'darwin';
    const libName = isDarwin ? 'libc.dylib' : 'libc.so.6';
    const errnoSym = isDarwin ? '__error' : '__errno_location';
    // Darwin arm64 passes variadic openat(..., mode) on the stack, so create opens bind fixed-signature __openat there.
    const createOpenSym = isDarwin ? '__openat' : 'openat';
    const baseLib = dlopen(libName, {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      openat: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
      linkat: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
      renameat: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
      [errnoSym]: { args: [], returns: FFIType.ptr },
    });
    const createLib = dlopen(libName, {
      [createOpenSym]: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    });
    const openatCreateRaw = createLib.symbols[createOpenSym] as (
      dirFd: number,
      namePtr: ReturnType<typeof ptr>,
      flags: number,
      mode: number,
    ) => number;
    const readErrno = (): number => {
      const p = (baseLib.symbols[errnoSym] as () => ReturnType<typeof ptr> | null)();
      return p ? read.i32(p, 0) : 0;
    };
    const cstr = (s: string): Buffer => Buffer.from(`${s}\0`, 'utf8');
    posixOps = {
      flock: (fd, op) => baseLib.symbols.flock(fd, op),
      openatDir: (dirFd, name, flags) => {
        const buf = cstr(name);
        const fd = baseLib.symbols.openat(dirFd, ptr(buf), flags);
        return { fd, errno: fd < 0 ? readErrno() : 0 };
      },
      openatCreate: (dirFd, name, flags, mode) => {
        const buf = cstr(name);
        const fd = openatCreateRaw(dirFd, ptr(buf), flags, mode);
        return { fd, errno: fd < 0 ? readErrno() : 0 };
      },
      linkat: (oldDirFd, oldName, newDirFd, newName, flags) => {
        const oldBuf = cstr(oldName);
        const newBuf = cstr(newName);
        const rc = baseLib.symbols.linkat(oldDirFd, ptr(oldBuf), newDirFd, ptr(newBuf), flags);
        return { rc, errno: rc !== 0 ? readErrno() : 0 };
      },
      renameat: (oldDirFd, oldName, newDirFd, newName) => {
        const oldBuf = cstr(oldName);
        const newBuf = cstr(newName);
        const rc = baseLib.symbols.renameat(oldDirFd, ptr(oldBuf), newDirFd, ptr(newBuf));
        return { rc, errno: rc !== 0 ? readErrno() : 0 };
      },
    };
  } catch {
    posixOps = null;
  }
  return posixOps;
}

interface PinnedParentDir {
  fd: number;
  realParent: string;
  dev: bigint;
  ino: bigint;
}

function checkManifestMarkerRegular(
  ops: PosixDirOps,
  dirFd: number,
  dirPath: string,
): { present: boolean } | { error: string } {
  const fileFlags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK | O_CLOEXEC;
  const m = ops.openatDir(dirFd, 'manifest.json', fileFlags);
  if (m.fd < 0) {
    if (m.errno === os.constants.errno.ENOENT || m.errno === os.constants.errno.ENOTDIR) {
      return { present: false };
    }
    return {
      error: `Refusing to write while studio project marker ${path.join(dirPath, 'manifest.json')} cannot be inspected (errno ${m.errno}).`,
    };
  }
  let isReg = false;
  try {
    isReg = fs.fstatSync(m.fd, { bigint: true }).isFile();
  } catch (e) {
    return {
      error: `Refusing to write while studio project marker ${path.join(dirPath, 'manifest.json')} cannot be stat'd: ${e instanceof Error ? e.message : String(e)}`,
    };
  } finally {
    closeBestEffort(m.fd);
  }
  if (!isReg) {
    return {
      error: `Refusing to write while studio project marker ${path.join(dirPath, 'manifest.json')} is not a regular file.`,
    };
  }
  return { present: true };
}

function probeStudioProjectAtFd(
  ops: PosixDirOps,
  dirFd: number,
  dirPath: string,
): { found: boolean } | { error: string } {
  const manifestCheck = checkManifestMarkerRegular(ops, dirFd, dirPath);
  if ('error' in manifestCheck) return manifestCheck;
  if (!manifestCheck.present) return { found: false };
  const dirFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | O_CLOEXEC;
  const s = ops.openatDir(dirFd, 'stills', dirFlags);
  if (s.fd < 0) {
    if (s.errno === os.constants.errno.ENOENT) return { found: false };
    if (s.errno === os.constants.errno.ENOTDIR) {
      const st = fs.lstatSync(path.join(dirPath, 'stills'), { throwIfNoEntry: false });
      if (st?.isSymbolicLink()) {
        return { error: `Refusing to write while studio project marker ${path.join(dirPath, 'stills')} is a symlink.` };
      }
      return { found: false };
    }
    return {
      error: `Refusing to write while studio project marker ${path.join(dirPath, 'stills')} cannot be inspected (errno ${s.errno}).`,
    };
  }
  closeBestEffort(s.fd);
  return { found: true };
}

function openAnonymousTempFile(ops: PosixDirOps, dirFd: number): { fd: number } | { error: string } | null {
  if (process.platform !== 'linux') return null;
  const opened = ops.openatCreate(dirFd, '.', fs.constants.O_WRONLY | O_TMPFILE | O_CLOEXEC, 0o666);
  if (opened.fd >= 0) return { fd: opened.fd };
  return { error: `Failed to open anonymous temporary file in destination directory (errno ${opened.errno})` };
}

interface VerifiedWalkProject {
  dir: string;
  dev: bigint;
  ino: bigint;
}

function openVerifiedParentDirFd(
  parent: string,
  allowedRoot: string,
): { pinned: PinnedParentDir; walkedProjects: VerifiedWalkProject[] } | { error: string } {
  const ops = getPosixOps();
  if (!ops) {
    return { error: 'Refusing to write: native directory-handle operations are unavailable.' };
  }
  const dirFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | O_CLOEXEC;
  let curFd: number;
  try {
    curFd = fs.openSync(allowedRoot, dirFlags);
  } catch (e) {
    return { error: `Destination root cannot be opened: ${e instanceof Error ? e.message : String(e)}` };
  }
  const rel = path.relative(allowedRoot, parent);
  let current = allowedRoot;
  let handedOff = false;
  const walkedProjects: VerifiedWalkProject[] = [];
  try {
    const rootProbe = probeStudioProjectAtFd(ops, curFd, current);
    if ('error' in rootProbe) return { error: rootProbe.error };
    if (rootProbe.found) {
      const st = fs.fstatSync(curFd, { bigint: true });
      walkedProjects.push({ dir: current, dev: st.dev, ino: st.ino });
    }
    for (const segment of rel === '' ? [] : rel.split(path.sep)) {
      current = path.join(current, segment);
      const { fd: nextFd, errno: errNo } = ops.openatDir(curFd, segment, dirFlags);
      if (nextFd < 0) {
        if (errNo === os.constants.errno.ENOENT) {
          return { error: `Destination parent directory does not exist: ${parent}` };
        }
        if (errNo === os.constants.errno.ELOOP) {
          return { error: `Destination parent path must not traverse a symlink: ${current}` };
        }
        if (errNo === os.constants.errno.ENOTDIR) {
          const st = fs.lstatSync(current, { throwIfNoEntry: false });
          if (st?.isSymbolicLink()) {
            return { error: `Destination parent path must not traverse a symlink: ${current}` };
          }
          return { error: `Destination parent path is not a directory: ${current}` };
        }
        return { error: `Destination parent directory cannot be opened: ${current} (errno ${errNo})` };
      }
      closeBestEffort(curFd);
      curFd = nextFd;
      const stepProbe = probeStudioProjectAtFd(ops, curFd, current);
      if ('error' in stepProbe) return { error: stepProbe.error };
      if (stepProbe.found) {
        const st = fs.fstatSync(curFd, { bigint: true });
        walkedProjects.push({ dir: current, dev: st.dev, ino: st.ino });
      }
    }
    const realParent = realpathOrNull(parent);
    if (realParent === null) {
      return { error: `Destination parent directory cannot be resolved: ${parent}` };
    }
    const fdStat = fs.fstatSync(curFd, { bigint: true });
    const pathStat = fs.lstatSync(realParent, { throwIfNoEntry: false, bigint: true });
    if (!pathStat || !pathStat.isDirectory() || fdStat.dev !== pathStat.dev || fdStat.ino !== pathStat.ino) {
      return { error: `Destination parent directory changed concurrently: ${parent}` };
    }
    if (process.platform === 'linux') {
      const livePath = fs.readlinkSync(`/proc/self/fd/${curFd}`);
      if (livePath.endsWith(' (deleted)') || livePath !== realParent) {
        return { error: `Destination parent directory moved concurrently: ${parent}` };
      }
    }
    handedOff = true;
    return { pinned: { fd: curFd, realParent, dev: fdStat.dev, ino: fdStat.ino }, walkedProjects };
  } catch (e) {
    return { error: `Destination parent directory cannot be verified: ${e instanceof Error ? e.message : String(e)}` };
  } finally {
    if (!handedOff) closeBestEffort(curFd);
  }
}

interface LockedProjectRoot {
  dir: string;
  fd: number;
  dev: bigint;
  ino: bigint;
}

function readRegularFileAt(
  ops: PosixDirOps,
  dirFd: number,
  name: string,
): { status: 'ok'; content: string } | { status: 'missing' } | { status: 'not_regular' } | { status: 'error'; errno: number } {
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK | O_CLOEXEC;
  const opened = ops.openatDir(dirFd, name, flags);
  if (opened.fd < 0) {
    if (opened.errno === os.constants.errno.ENOENT) return { status: 'missing' };
    if (opened.errno === os.constants.errno.ELOOP) return { status: 'not_regular' };
    return { status: 'error', errno: opened.errno };
  }
  try {
    const st = fs.fstatSync(opened.fd, { bigint: true });
    if (!st.isFile()) return { status: 'not_regular' };
    return { status: 'ok', content: fs.readFileSync(opened.fd, 'utf8') };
  } catch {
    return { status: 'error', errno: 0 };
  } finally {
    closeBestEffort(opened.fd);
  }
}

function assertPinnedParentStillConfined(
  parentDir: string,
  allowedRoot: string,
  allowedRoots: readonly string[],
  workspaceRoots: readonly string[],
  resolvedDest: string,
  basename: string,
  pinned: PinnedParentDir,
  lockedProjects: readonly LockedProjectRoot[],
): string | null {
  const rootErr = verifyAllowedRoot(allowedRoot, resolvedDest, allowedRoots);
  if (rootErr) return rootErr;
  const target = path.join(pinned.realParent, basename);
  if (!isStrictlyUnder(target, allowedRoot)) {
    return `Path not allowed for save_generated_image. Files must be under ${allowedRoots.join(', ')}.`;
  }
  const aliasErr = protectedAliasRefusal(target, [...workspaceRoots, ...allowedRoots]);
  if (aliasErr) return aliasErr;
  const probeResult = openVerifiedParentDirFd(parentDir, allowedRoot);
  if ('error' in probeResult) return probeResult.error;
  try {
    if (
      probeResult.walkedProjects.length !== lockedProjects.length ||
      probeResult.walkedProjects.some(
        (wp, idx) =>
          wp.dir !== lockedProjects[idx].dir ||
          wp.dev !== lockedProjects[idx].dev ||
          wp.ino !== lockedProjects[idx].ino,
      )
    ) {
      return `Studio project hierarchy or inode changed concurrently around ${target}`;
    }
    const liveFdStat = fs.fstatSync(pinned.fd, { bigint: true });
    if (
      probeResult.pinned.realParent !== pinned.realParent ||
      probeResult.pinned.dev !== pinned.dev ||
      probeResult.pinned.ino !== pinned.ino ||
      liveFdStat.dev !== pinned.dev ||
      liveFdStat.ino !== pinned.ino
    ) {
      return `Destination parent directory was replaced concurrently: ${parentDir}`;
    }
  } finally {
    closeBestEffort(probeResult.pinned.fd);
  }
  if (process.platform === 'linux') {
    for (const proj of lockedProjects) {
      let liveProjPath: string;
      try {
        liveProjPath = fs.readlinkSync(`/proc/self/fd/${proj.fd}`);
      } catch {
        return `Studio project lock handle could not be verified: ${proj.dir}`;
      }
      if (liveProjPath.endsWith(' (deleted)') || liveProjPath !== proj.dir) {
        return `Studio project directory moved concurrently: ${proj.dir}`;
      }
    }
    let livePath: string;
    try {
      livePath = fs.readlinkSync(`/proc/self/fd/${pinned.fd}`);
    } catch {
      return `Destination parent directory handle could not be verified: ${parentDir}`;
    }
    if (livePath.endsWith(' (deleted)') || livePath !== pinned.realParent) {
      return `Destination parent directory moved concurrently: ${parentDir}`;
    }
  }
  return null;
}

function withProjectLocks<T>(
  projectRoots: readonly string[],
  fn: (lockedProjects: readonly LockedProjectRoot[]) => T,
  beforeProjectLock?: () => void,
): { ok: true; value: T } | { ok: false; error: string } {
  if (projectRoots.length === 0) return { ok: true, value: fn([]) };
  const ops = getPosixOps();
  if (!ops) {
    return { ok: false, error: 'Refusing to write: native flock is unavailable to synchronize project reservations.' };
  }
  const lockedProjects: LockedProjectRoot[] = [];
  try {
    for (const dir of projectRoots) {
      let fd: number;
      try {
        fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | O_CLOEXEC);
      } catch (e) {
        return {
          ok: false,
          error: `Could not open studio project ${dir} to acquire project lock: ${e instanceof Error ? e.message : String(e)}`,
        };
      }
      let locked = false;
      let pushed = false;
      try {
        beforeProjectLock?.();
        if (ops.flock(fd, LOCK_EX) !== 0) {
          return { ok: false, error: `Could not acquire exclusive project lock on ${dir}.` };
        }
        locked = true;
        const fdStat = fs.fstatSync(fd, { bigint: true });
        const pathStat = fs.lstatSync(dir, { throwIfNoEntry: false, bigint: true });
        if (!pathStat || !pathStat.isDirectory() || pathStat.dev !== fdStat.dev || pathStat.ino !== fdStat.ino) {
          return { ok: false, error: `Studio project directory was replaced while waiting for project lock: ${dir}` };
        }
        if (process.platform === 'linux') {
          const liveDir = fs.readlinkSync(`/proc/self/fd/${fd}`);
          if (liveDir.endsWith(' (deleted)') || liveDir !== dir) {
            return { ok: false, error: `Studio project directory moved while waiting for project lock: ${dir}` };
          }
        }
        lockedProjects.push({ dir, fd, dev: fdStat.dev, ino: fdStat.ino });
        pushed = true;
      } finally {
        if (!pushed) {
          if (locked) {
            try {
              ops.flock(fd, LOCK_UN);
            } catch {
              void 0;
            }
          }
          closeBestEffort(fd);
        }
      }
    }
    return { ok: true, value: fn(lockedProjects) };
  } finally {
    for (let i = lockedProjects.length - 1; i >= 0; i--) {
      const fd = lockedProjects[i].fd;
      try {
        ops.flock(fd, LOCK_UN);
      } catch {
        closeBestEffort(fd);
        continue;
      }
      closeBestEffort(fd);
    }
  }
}

function activeStillReservationConflict(
  ops: PosixDirOps,
  target: string,
  lockedProjects: readonly LockedProjectRoot[],
): string | null {
  const dirFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | O_CLOEXEC;
  for (const proj of lockedProjects) {
    const projectRoot = proj.dir;
    const manifestPath = path.join(projectRoot, 'manifest.json');
    const manifestRead = readRegularFileAt(ops, proj.fd, 'manifest.json');
    if (manifestRead.status !== 'ok') {
      return `Refusing to write while ${manifestPath} cannot be parsed.`;
    }
    let expectedCount = 0;
    try {
      const manifest = JSON.parse(manifestRead.content) as Record<string, unknown>;
      if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
        return `Refusing to write while ${manifestPath} is not a JSON object.`;
      }
      if (manifest.stills_spend_count !== undefined) {
        if (
          typeof manifest.stills_spend_count !== 'number' ||
          !Number.isInteger(manifest.stills_spend_count) ||
          manifest.stills_spend_count < 0
        ) {
          return `Refusing to write while ${manifestPath} has an invalid stills_spend_count.`;
        }
        expectedCount = manifest.stills_spend_count;
      }
    } catch {
      return `Refusing to write while ${manifestPath} cannot be parsed.`;
    }
    const spendLogPath = path.join(projectRoot, 'stills', 'spend_log.jsonl');
    const stillsOpen = ops.openatDir(proj.fd, 'stills', dirFlags);
    if (stillsOpen.fd < 0) {
      return `Refusing to write while ${path.join(projectRoot, 'stills')} cannot be opened (errno ${stillsOpen.errno}).`;
    }
    let logRead: ReturnType<typeof readRegularFileAt>;
    try {
      logRead = readRegularFileAt(ops, stillsOpen.fd, 'spend_log.jsonl');
    } finally {
      closeBestEffort(stillsOpen.fd);
    }
    if (logRead.status === 'missing') {
      if (expectedCount > 0) {
        return `Refusing to write while ${spendLogPath} is missing despite ${expectedCount} recorded spend entries.`;
      }
      continue;
    }
    if (logRead.status === 'not_regular') {
      return `Refusing to write while ${spendLogPath} is not a regular file.`;
    }
    if (logRead.status !== 'ok') {
      return `Could not read ${spendLogPath} to verify active still reservations (errno ${logRead.errno}).`;
    }
    const raw = logRead.content;
    const relTarget = path.relative(projectRoot, target).split(path.sep).join('/');
    const targetParts = normalizedRelParts(relTarget);
    let entryCount = 0;
    let conflictMsg: string | null = null;
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let rec: unknown;
      try {
        rec = JSON.parse(trimmed);
      } catch {
        return `Refusing to write while ${spendLogPath} contains invalid JSON.`;
      }
      if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
        return `Refusing to write while ${spendLogPath} contains a non-object entry.`;
      }
      entryCount++;
      const entry = rec as Record<string, unknown>;
      if (entry.status !== 'reserved') continue;
      const outPath = typeof entry.out_path === 'string' ? entry.out_path : '';
      const reservedParts = normalizedRelParts(outPath);
      if (!reservedParts) {
        return `Refusing to write while ${spendLogPath} holds an unreadable reserved out_path.`;
      }
      if (targetParts && pathPartsOverlap(targetParts, reservedParts)) {
        conflictMsg = `Destination "${relTarget}" conflicts with in-flight reserved generation path "${outPath}". Wait or use a new filename.`;
      }
    }
    if (entryCount < expectedCount) {
      return `Refusing to write while ${spendLogPath} has ${entryCount} entries, fewer than manifest.json stills_spend_count (${expectedCount}).`;
    }
    if (conflictMsg) return conflictMsg;
  }
  return null;
}

function findAllowedRoot(candidate: string, roots: readonly string[]): string | null {
  let matched: string | null = null;
  for (const root of roots) {
    if (candidate === root || !isAllowedFilePath(candidate, [root])) continue;
    if (matched === null || root.length < matched.length) matched = root;
  }
  return matched;
}

function realpathOrNull(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

function verifyAllowedRoot(root: string, resolvedDest: string, roots: readonly string[]): string | null {
  const stat = fs.lstatSync(root, { throwIfNoEntry: false });
  if (!stat) return `Destination root does not exist: ${root}`;
  if (stat.isSymbolicLink()) {
    const canonical = realpathOrNull(root);
    const hint =
      canonical && isAllowedFilePath(canonical, roots)
        ? ` Pass the canonical path ${path.join(canonical, path.relative(root, resolvedDest))} instead.`
        : '';
    return `Destination root must not be a symlink: ${root}.${hint}`;
  }
  if (!stat.isDirectory()) return `Destination root is not a directory: ${root}`;
  if (realpathOrNull(root) !== root) return `Destination root must be a canonical path with no symlinked ancestor: ${root}`;
  return null;
}

/**
 * agy loads hooks through a customization alias wherever it points, and its guard protects an alias's resolved
 * directory, so a destination at or under any alias target is refused even when it is reached without the link.
 */
function protectedAliasRefusal(target: string, anchors: readonly string[]): string | null {
  for (const anchor of new Set(anchors)) {
    for (const name of AGY_WORKSPACE_CUSTOMIZATION_DIRS) {
      const alias = path.join(anchor, name);
      try {
        fs.lstatSync(alias);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') continue;
        return `Refusing to write while protected alias ${alias} cannot be inspected.`;
      }
      const aliasTarget = realpathOrNull(alias);
      if (aliasTarget === null) {
        return `Refusing to write while protected alias ${alias} cannot be resolved.`;
      }
      if (target === aliasTarget || isStrictlyUnder(target, aliasTarget)) {
        return `Refusing to write inside protected alias target ${aliasTarget} (${alias}).`;
      }
    }
  }
  return null;
}

function writeAllSync(fd: number, data: Buffer): void {
  let offset = 0;
  while (offset < data.length) {
    const written = fs.writeSync(fd, data, offset, data.length - offset);
    if (written <= 0) {
      throw new Error('Short write while saving generated image.');
    }
    offset += written;
  }
}

function checkOverwriteTarget(target: string): string | null {
  const existing = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!existing) return null;
  if (existing.isSymbolicLink()) {
    return `Refusing to overwrite symlink at destination: ${target}`;
  }
  if (!existing.isFile()) {
    return `Refusing to overwrite non-regular file at destination: ${target}`;
  }
  return null;
}

function closeBestEffort(fd: number): void {
  try {
    fs.closeSync(fd);
  } catch {
    return;
  }
}

export function saveGeneratedImageFile(
  args: Record<string, unknown>,
  opts: SaveGeneratedImageOptions = {},
): CallToolResult {
  const rawSource = args.source;
  if (typeof rawSource !== 'string' || rawSource.length === 0 || rawSource.includes('\0')) {
    return err('source is required.');
  }

  const rawDestination = args.destination;
  if (typeof rawDestination !== 'string' || rawDestination.length === 0) {
    return err('destination is required.');
  }
  if (rawDestination.includes('\0')) {
    return err('destination must not contain NUL bytes.');
  }
  if (rawDestination.endsWith('/') || rawDestination.endsWith(path.sep)) {
    return err('destination must name a file, not a directory.');
  }
  const rawBasename = rawDestination.slice(rawDestination.lastIndexOf('/') + 1);
  if (rawBasename === '' || rawBasename === '.' || rawBasename === '..') {
    return err('destination must name a file, not a directory.');
  }

  if (args.overwrite !== undefined && typeof args.overwrite !== 'boolean') {
    return err('overwrite must be a boolean.');
  }
  const overwrite = args.overwrite === true;

  const maxBytes = opts.maxBytes ?? SEND_FILE_MAX_BYTES;
  const image = readAgyGeneratedImage(rawSource, maxBytes, opts.brainRoot, 'save_generated_image');
  if ('error' in image) return err(image.error);

  const sourceExtFormat = formatForExtension(rawSource);
  const detectedFormat = detectImageFormat(image.content);
  if (!detectedFormat) {
    return err('Source file does not contain valid JPEG, PNG, or WebP image data.');
  }
  if (!sourceExtFormat || detectedFormat !== sourceExtFormat) {
    return err(
      `Source image content is ${FORMAT_INFO[detectedFormat].label}, which does not match source extension "${path.extname(rawSource)}".`,
    );
  }

  const baseDir = opts.baseDir ?? DEFAULT_BASE_DIR;
  const allowedRoots = (opts.allowedRoots ?? DEFAULT_ALLOWED_ROOTS).map((root) => path.resolve(root));
  const workspaceRoots = (opts.workspaceRoots ?? DEFAULT_WORKSPACE_ROOTS).map((root) => path.resolve(root));
  const notAllowed = `Path not allowed for save_generated_image. Files must be under ${allowedRoots.join(', ')}.`;

  const resolvedDest = path.isAbsolute(rawDestination)
    ? path.resolve(rawDestination)
    : path.resolve(baseDir, rawDestination);
  const basename = path.basename(resolvedDest);
  if (basename === '' || basename === '.' || basename === '..') {
    return err('destination must name a file, not a directory.');
  }

  const allowedRoot = findAllowedRoot(resolvedDest, allowedRoots);
  if (!allowedRoot) return err(notAllowed);

  const segment = protectedSegment(resolvedDest);
  if (segment) return err(`Destination path cannot include protected segment "${segment}".`);

  const reserved = reservedDeliverySegment(resolvedDest);
  if (reserved) return err(`Destination path uses reserved delivery/ledger component "${reserved}".`);

  const destExtFormat = formatForExtension(resolvedDest);
  if (destExtFormat !== detectedFormat) {
    const ext = path.extname(resolvedDest) || '(none)';
    const expected = FORMAT_INFO[detectedFormat].extensions.join(' or ');
    return err(
      `Destination extension "${ext}" does not match source format ${FORMAT_INFO[detectedFormat].label}. Use ${expected}.`,
    );
  }

  const rootError = verifyAllowedRoot(allowedRoot, resolvedDest, allowedRoots);
  if (rootError) return err(rootError);

  const parentDir = path.dirname(resolvedDest);
  const pinnedResult = openVerifiedParentDirFd(parentDir, allowedRoot);
  if ('error' in pinnedResult) return err(pinnedResult.error);
  const { pinned } = pinnedResult;

  const ops = getPosixOps();
  if (!ops) {
    closeBestEffort(pinned.fd);
    return err('Refusing to write: native directory-handle operations are unavailable.');
  }

  const target = path.join(pinned.realParent, basename);
  const content = image.content;
  try {
    if (!isStrictlyUnder(target, allowedRoot)) return err(notAllowed);

    const aliasRefusal = protectedAliasRefusal(target, [...workspaceRoots, ...allowedRoots]);
    if (aliasRefusal) return err(aliasRefusal);

    const projectRoots = pinnedResult.walkedProjects.map((p) => p.dir);
    const createFlags =
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW | O_CLOEXEC;
    const checkPinned = (lockedProjects: readonly LockedProjectRoot[]): string | null =>
      assertPinnedParentStillConfined(
        parentDir,
        allowedRoot,
        allowedRoots,
        workspaceRoots,
        resolvedDest,
        basename,
        pinned,
        lockedProjects,
      );
    const wipeOpenedFd = (fd: number, closedRef: { closed: boolean }): void => {
      if (closedRef.closed) return;
      try {
        fs.ftruncateSync(fd, 0);
      } catch {
        void 0;
      }
      closeBestEffort(fd);
      closedRef.closed = true;
    };
    const classifyCreateExistsError = (errNo: number): string => {
      if (errNo === os.constants.errno.EEXIST) {
        const existing = fs.lstatSync(target, { throwIfNoEntry: false });
        if (existing?.isSymbolicLink()) {
          return `Refusing to write to symlink at destination: ${target}`;
        }
        if (existing && !existing.isFile()) {
          return `Destination exists and is not a regular file: ${target}`;
        }
        return `Destination already exists: ${target}. Pass overwrite: true to replace it.`;
      }
      if (errNo === os.constants.errno.ELOOP) {
        return `Refusing to write to symlink at destination: ${target}`;
      }
      return `Failed to create destination file (errno ${errNo})`;
    };

    if (!overwrite) {
      const locked = withProjectLocks(
        projectRoots,
        (lockedProjects): string | null => {
          const preCheck = activeStillReservationConflict(ops, target, lockedProjects) ?? checkPinned(lockedProjects);
          if (preCheck) return preCheck;

          const anon = openAnonymousTempFile(ops, pinned.fd);
          if (anon !== null) {
            if ('error' in anon) return anon.error;
            const anonFd = anon.fd;
            try {
              writeAllSync(anonFd, content);
              const publishCheck =
                activeStillReservationConflict(ops, target, lockedProjects) ?? checkPinned(lockedProjects);
              if (publishCheck) return publishCheck;
              const linked = ops.linkat(AT_FDCWD, `/proc/self/fd/${anonFd}`, pinned.fd, basename, AT_SYMLINK_FOLLOW);
              if (linked.rc !== 0) return classifyCreateExistsError(linked.errno);
              return null;
            } catch (e) {
              return `Failed to write destination file: ${e instanceof Error ? e.message : String(e)}`;
            } finally {
              closeBestEffort(anonFd);
            }
          }

          const opened = ops.openatCreate(pinned.fd, basename, createFlags, 0o666);
          if (opened.fd < 0) return classifyCreateExistsError(opened.errno);

          const state = { closed: false };
          try {
            writeAllSync(opened.fd, content);
            fs.closeSync(opened.fd);
            state.closed = true;
          } catch (e) {
            wipeOpenedFd(opened.fd, state);
            return `Failed to write destination file: ${e instanceof Error ? e.message : String(e)}`;
          } finally {
            if (!state.closed) closeBestEffort(opened.fd);
          }
          return null;
        },
        opts.beforeProjectLock,
      );
      if (!locked.ok) return err(locked.error);
      if (locked.value) return err(locked.value);
    } else {
      const commitLocked = withProjectLocks(
        projectRoots,
        (lockedProjects): string | null => {
          const preCheck =
            checkOverwriteTarget(target) ??
            activeStillReservationConflict(ops, target, lockedProjects) ??
            checkPinned(lockedProjects);
          if (preCheck) return preCheck;

          const tmpName = `.save-generated-image-${process.pid}-${crypto.randomBytes(12).toString('hex')}.tmp`;
          const anon = openAnonymousTempFile(ops, pinned.fd);
          if (anon !== null) {
            if ('error' in anon) return anon.error;
            const anonFd = anon.fd;
            const state = { closed: false };
            try {
              writeAllSync(anonFd, content);
              opts.beforeRename?.();
              const postCheck =
                checkOverwriteTarget(target) ??
                activeStillReservationConflict(ops, target, lockedProjects) ??
                checkPinned(lockedProjects);
              if (postCheck) return postCheck;
              const linked = ops.linkat(AT_FDCWD, `/proc/self/fd/${anonFd}`, pinned.fd, tmpName, AT_SYMLINK_FOLLOW);
              if (linked.rc !== 0) {
                return `Failed to stage destination file (errno ${linked.errno})`;
              }
              const renamed = ops.renameat(pinned.fd, tmpName, pinned.fd, basename);
              if (renamed.rc !== 0) {
                wipeOpenedFd(anonFd, state);
                return `Failed to overwrite destination file (errno ${renamed.errno})`;
              }
              fs.closeSync(anonFd);
              state.closed = true;
              return null;
            } catch (e) {
              wipeOpenedFd(anonFd, state);
              return `Failed to overwrite destination file: ${e instanceof Error ? e.message : String(e)}`;
            } finally {
              if (!state.closed) closeBestEffort(anonFd);
            }
          }

          const opened = ops.openatCreate(pinned.fd, tmpName, createFlags, 0o666);
          if (opened.fd < 0) {
            return `Failed to create temporary destination file (errno ${opened.errno})`;
          }

          const state = { closed: false };
          try {
            writeAllSync(opened.fd, content);
            opts.beforeRename?.();
            const postCheck =
              checkOverwriteTarget(target) ??
              activeStillReservationConflict(ops, target, lockedProjects) ??
              checkPinned(lockedProjects);
            if (postCheck) {
              wipeOpenedFd(opened.fd, state);
              return postCheck;
            }
            const renamed = ops.renameat(pinned.fd, tmpName, pinned.fd, basename);
            if (renamed.rc !== 0) {
              wipeOpenedFd(opened.fd, state);
              return `Failed to overwrite destination file (errno ${renamed.errno})`;
            }
            fs.closeSync(opened.fd);
            state.closed = true;
            return null;
          } catch (e) {
            wipeOpenedFd(opened.fd, state);
            return `Failed to overwrite destination file: ${e instanceof Error ? e.message : String(e)}`;
          } finally {
            if (!state.closed) closeBestEffort(opened.fd);
          }
        },
        opts.beforeProjectLock,
      );
      if (!commitLocked.ok) return err(commitLocked.error);
      if (commitLocked.value) return err(commitLocked.value);
    }
  } finally {
    closeBestEffort(pinned.fd);
  }

  const sha256 = crypto.createHash('sha256').update(content).digest('hex');
  log(`save_generated_image: ${rawSource} → ${target} (${content.length} bytes, sha256=${sha256.slice(0, 12)})`);
  return ok(
    `Saved ${FORMAT_INFO[detectedFormat].label} image to ${target} (${content.length} bytes, sha256: ${sha256}).`,
  );
}

export const saveGeneratedImage: McpToolDefinition = {
  tool: {
    name: 'save_generated_image',
    description:
      `Copy an image created by the built-in image generator from its conversation artifacts directory into a content studio project (for example, its stills/ directory), preserving the verified image format and extension. The destination must be under ${DEFAULT_ALLOWED_ROOTS.join(', ')}; /workspace/agent/artifacts only when it is a real directory, so a workgroup member passes the canonical /workspace/workgroup/artifacts/... path. The parent directory must already exist as a real directory. Refuses every other path, symlinks, agy customization directories and the directories their aliases point to, and overwriting an existing file unless overwrite is true.`,
    inputSchema: {
      type: 'object' as const,
      properties: {
        source: {
          type: 'string',
          description:
            'Exact path returned by generate_image under /home/node/.gemini/antigravity-cli/brain/<conversation-uuid>/<name>_<digits>.(jpg|jpeg|png|webp).',
        },
        destination: {
          type: 'string',
          description:
            `Target file path (absolute, or relative to /workspace/agent/) under ${DEFAULT_ALLOWED_ROOTS.join(', ')}, e.g., /workspace/workgroup/artifacts/content-studio/<slug>/stills/s01.jpg. Extension must match the source image format.`,
        },
        overwrite: {
          type: 'boolean',
          description: 'Allow replacing an existing regular file at destination (default: false).',
        },
      },
      required: ['source', 'destination'],
    },
  },
  async handler(args) {
    return saveGeneratedImageFile(args);
  },
};

export function registerSaveGeneratedImageTool(
  provider: string = getConfig().provider,
  register: (tools: McpToolDefinition[]) => void = registerTools,
): void {
  if (provider.toLowerCase() === 'agy') {
    register([saveGeneratedImage]);
  }
}
