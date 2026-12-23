import fs from 'fs';
import path from 'path';

import { isWithinResolvedRoot, resolveRealPath, type DiscoveredSkill } from './plugin-skill-discovery.js';

/** The mirror is best effort: an entry that is missing, racing or unreadable costs that one entry, never the session. */
function attempt<T>(step: () => T): T | undefined {
  try {
    return step();
    // eslint-disable-next-line no-catch-all/no-catch-all -- deny: the caller takes `undefined` as "not there" or "not done", and the next run tries again
  } catch {
    return undefined;
  }
}

/**
 * Reconcile a target skills dir against a discovered skill set. Codex auto-discovery skips symlinked skill
 * dirs, so each skill is a REAL dir holding per-child symlinks (SKILL.md itself is copied). Converges on every
 * run; a dir with real non-mirror files (operator-placed or native install) is left alone.
 *
 * CONTAINMENT: a mirrored path is one a plugin chose and is read into agent-visible state, so anything resolving
 * outside its own `pluginRoot` is refused. Refusals are returned, for the caller to log. A refused name is not
 * desired, so the cleanup pass prunes it.
 */
export function syncSkillSymlinks(
  dst: string,
  skills: DiscoveredSkill[],
): {
  created: string[];
  removed: string[];
  unchanged: string[];
  skipped: string[];
  refused: string[];
} {
  fs.mkdirSync(dst, { recursive: true });

  const created: string[] = [];
  const removed: string[] = [];
  const unchanged: string[] = [];
  const skipped: string[] = [];
  const refused: string[] = [];

  // Decided before anything is written, so a refused name is absent from
  // `desired` and the cleanup pass prunes a dir a previous run made for it.
  const desired = new Map<string, { skillDir: string; resolvedRoot: string }>();
  for (const skill of skills) {
    const resolvedRoot = resolveRealPath(skill.pluginRoot);
    const resolvedSkillDir = resolveRealPath(skill.skillDir);
    if (resolvedRoot === null || resolvedSkillDir === null || !isWithinResolvedRoot(resolvedSkillDir, resolvedRoot)) {
      refused.push(skill.name);
      continue;
    }
    desired.set(skill.name, { skillDir: skill.skillDir, resolvedRoot });
  }

  // Cleanup pass: drop managed mirror dirs whose name is no longer desired.
  for (const entry of attempt(() => fs.readdirSync(dst)) ?? []) {
    if (desired.has(entry)) continue;
    const entryPath = path.join(dst, entry);
    attempt(() => {
      const stat = fs.lstatSync(entryPath);
      if (stat.isSymbolicLink()) {
        // Legacy top-level symlink (from earlier implementation).
        fs.unlinkSync(entryPath);
        removed.push(entry);
      } else if (stat.isDirectory() && isManagedMirror(entryPath)) {
        fs.rmSync(entryPath, { recursive: true, force: true });
        removed.push(entry);
      }
    });
  }

  for (const [name, { skillDir: srcDir, resolvedRoot }] of desired) {
    const skillDirAtDst = path.join(dst, name);

    let dstStat = attempt(() => fs.lstatSync(skillDirAtDst));

    if (dstStat?.isSymbolicLink()) {
      // Legacy top-level symlink: replace with a managed mirror.
      attempt(() => fs.unlinkSync(skillDirAtDst));
      dstStat = undefined;
    }

    if (dstStat?.isDirectory() && !isManagedMirror(skillDirAtDst)) {
      // Native install present: don't touch it.
      skipped.push(name);
      continue;
    }

    const mirrored = mirrorSkillDir(skillDirAtDst, srcDir, resolvedRoot);
    for (const child of mirrored.refusedChildren) refused.push(`${name}/${child}`);
    const changed = mirrored.changed;
    if (dstStat?.isDirectory()) {
      if (changed) {
        // Reported as `created`: callers only distinguish new from unchanged.
        created.push(name);
      } else {
        unchanged.push(name);
      }
    } else {
      created.push(name);
    }
  }

  return { created, removed, unchanged, skipped, refused };
}

/** Marker in every mirror dir we create; a native install never has it. A plugin child using the name is never mirrored. */
const MIRROR_MARKER = '.nanoclaw-managed';

/** Managed = contains our marker; empty dirs count as managed. Anything else is preserved verbatim. */
function isManagedMirror(dir: string): boolean {
  const entries = attempt(() => fs.readdirSync(dir));
  return entries !== undefined && (entries.length === 0 || entries.includes(MIRROR_MARKER));
}

/**
 * Materialize a real dir: SKILL.md COPIED (Codex skips a symlinked SKILL.md), every other child symlinked.
 * Each child is resolved against `resolvedRoot` first; one leaving the plugin's repository (or dangling) is
 * refused and named in `refusedChildren`.
 */
function mirrorSkillDir(
  dstDir: string,
  srcDir: string,
  resolvedRoot: string,
): { changed: boolean; refusedChildren: string[] } {
  let changed = false;
  const refusedChildren: string[] = [];
  const dstExists = attempt(() => fs.lstatSync(dstDir));
  if (!dstExists) {
    fs.mkdirSync(dstDir, { recursive: true });
    changed = true;
  } else if (!dstExists.isDirectory()) {
    return { changed: false, refusedChildren }; // caller should have filtered this case
  }

  // Drop our marker so future runs recognize this as a managed mirror.
  const markerPath = path.join(dstDir, MIRROR_MARKER);
  if (!fs.existsSync(markerPath)) {
    attempt(() => {
      fs.writeFileSync(markerPath, 'managed by nanoclaw plugin-skill-discovery\n');
      changed = true;
    });
  }

  const srcEntries = attempt(() => fs.readdirSync(srcDir));
  if (!srcEntries) return { changed, refusedChildren };

  // Decided before the removal pass so a child refused now is also pruned from an earlier run's dst.
  const allowedChildren: string[] = [];
  for (const child of srcEntries) {
    if (child === MIRROR_MARKER) continue;
    const resolvedChild = resolveRealPath(path.join(srcDir, child));
    if (resolvedChild === null || !isWithinResolvedRoot(resolvedChild, resolvedRoot)) {
      refusedChildren.push(child);
      continue;
    }
    allowedChildren.push(child);
  }
  const desiredChildren = new Set(allowedChildren);

  // Remove stale children; only our own writes (symlinks and the SKILL.md copy).
  for (const child of attempt(() => fs.readdirSync(dstDir)) ?? []) {
    if (desiredChildren.has(child)) continue;
    if (child === MIRROR_MARKER) continue;
    const childPath = path.join(dstDir, child);
    attempt(() => {
      if (child !== 'SKILL.md' && !fs.lstatSync(childPath).isSymbolicLink()) return;
      fs.unlinkSync(childPath);
      changed = true;
    });
  }

  for (const child of allowedChildren) {
    const childPath = path.join(dstDir, child);
    const srcPath = path.join(srcDir, child);

    if (child === 'SKILL.md') {
      if (syncSkillMdCopy(childPath, srcPath)) changed = true;
      continue;
    }

    const stat = attempt(() => fs.lstatSync(childPath));
    if (stat && !stat.isSymbolicLink()) {
      // Real file/dir in the way — leave alone (operator-placed).
      continue;
    }
    if (stat && attempt(() => fs.readlinkSync(childPath)) === srcPath) continue;
    attempt(() => fs.unlinkSync(childPath));
    attempt(() => {
      fs.symlinkSync(srcPath, childPath);
      changed = true;
    });
  }

  return { changed, refusedChildren };
}

/** Copy SKILL.md when the source is newer or a different size (Codex needs a real file). Returns true if copied. */
function syncSkillMdCopy(dst: string, src: string): boolean {
  const srcStat = attempt(() => fs.statSync(src));
  // `copyFileSync` on a FIFO blocks until a writer appears: only a regular file is a SKILL.md.
  if (!srcStat?.isFile()) return false;
  const dstStat = attempt(() => fs.lstatSync(dst));
  // A symlink here is left over from an earlier mode, and copying onto it would write through it.
  if (dstStat?.isSymbolicLink()) attempt(() => fs.unlinkSync(dst));
  else if (dstStat && dstStat.size === srcStat.size && dstStat.mtimeMs >= srcStat.mtimeMs) return false;
  return (
    attempt(() => {
      fs.copyFileSync(src, dst);
      return true;
    }) ?? false
  );
}
