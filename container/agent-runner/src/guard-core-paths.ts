import fs from 'node:fs';

/**
 * Where the shared guard cores live. Never read from the environment: the Codex guard hook runs with the env of
 * whoever started codex, so an env override would let that caller load a stub in place of the guard.
 */
const GUARD_CORE_DIR = '/workspace/plugins/bootstrap/plugins/workflow-agents/hooks/guards';

export interface GuardCorePaths {
  destructive: string;
  emailGate: string;
  fileProtection: string;
}

export type GuardCoreKind = keyof GuardCorePaths;

/**
 * The plugin's self-contained bundle of all three cores comes first: the core sources import packages that the
 * plugin checkout does not install. A checkout pulled before the bundle shipped has only the sources.
 */
function installedCandidates(dir: string): Record<GuardCoreKind, string[]> {
  const bundle = `${dir}/guard-core.mjs`;
  return {
    destructive: [bundle, `${dir}/block-destructive-core.ts`],
    emailGate: [bundle, `${dir}/email-gate-core.ts`],
    fileProtection: [bundle, `${dir}/file-protection-core.ts`],
  };
}

let testDir: string | undefined;
let testOverrides: Partial<GuardCorePaths> = {};

function candidates(kind: GuardCoreKind): string[] {
  const override = testOverrides[kind];
  return override !== undefined ? [override] : installedCandidates(testDir ?? GUARD_CORE_DIR)[kind];
}

/** The first path each core is imported from. */
export function guardCorePaths(): GuardCorePaths {
  return { destructive: candidates('destructive')[0], emailGate: candidates('emailGate')[0], fileProtection: candidates('fileProtection')[0] };
}

/** The fewest milliseconds between two re-imports of one path, so a file that keeps changing cannot grow the loader without bound. */
const REIMPORT_INTERVAL_MS = 60_000;

type ImportEntry = {
  /** The file's identity when it was last imported; a different one means it changed. */
  stamp: string;
  attempt: number;
  importedAt: number;
  result: { module: Record<string, unknown> } | { error: string };
};
const imports = new Map<string, ImportEntry>();
let clock: () => number = Date.now;

function stampOf(path: string): string {
  try {
    const s = fs.statSync(path);
    return `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
  } catch {
    return 'missing';
  }
}

/**
 * Bun keeps a module's first evaluation, or its first evaluation error, for every later import of the same
 * specifier. So a path is imported again, under a new specifier, only when the file has changed since the last
 * import and that import is at least REIMPORT_INTERVAL_MS old. A file that changed sooner is reported unavailable
 * until then: its earlier module no longer speaks for what is on disk.
 */
async function importPath(path: string): Promise<{ module: Record<string, unknown> } | { error: string }> {
  const stamp = stampOf(path);
  const entry = imports.get(path);
  if (entry && entry.stamp === stamp) return entry.result;
  if (entry && clock() - entry.importedAt < REIMPORT_INTERVAL_MS) {
    return { error: `changed since its last import; it is imported again ${REIMPORT_INTERVAL_MS / 1000} s after that import` };
  }
  const attempt = entry ? entry.attempt + 1 : 0;
  let result: ImportEntry['result'];
  try {
    result = { module: (await import(attempt ? `${path}?attempt=${attempt}` : path)) as Record<string, unknown> };
    // eslint-disable-next-line no-catch-all/no-catch-all -- rethrows through importGuardCore when no candidate loads: records the import error, which it throws naming every path tried
  } catch (err) {
    result = { error: err instanceof Error ? err.message : String(err) };
  }
  imports.set(path, { stamp, attempt, importedAt: clock(), result });
  return result;
}

/**
 * Imports the first candidate that loads; the error names every path tried and why each failed. A core repaired in
 * place, including one that loaded but lacked an export, is picked up within REIMPORT_INTERVAL_MS of its last import.
 */
export async function importGuardCore(kind: GuardCoreKind): Promise<{ module: Record<string, unknown>; path: string }> {
  const failures: string[] = [];
  for (const path of candidates(kind)) {
    const result = await importPath(path);
    if ('module' in result) return { module: result.module, path };
    failures.push(`${path}: ${result.error}`);
  }
  throw new Error(failures.join('; '));
}

/** Test seam: the clock that spaces re-imports. */
export function setGuardCoreClockForTest(now: () => number): void {
  clock = now;
}

/**
 * Test seam. In-process state, so a caller outside the process (the hook's env, argv or cwd) cannot reach it.
 * Overriding `destructive` alone also points `fileProtection` at `file-protection-core.ts` beside it, the layout
 * of the fixture cores.
 */
export function setGuardCorePathsForTest(overrides: Partial<GuardCorePaths>): void {
  const sibling =
    overrides.destructive !== undefined && overrides.fileProtection === undefined
      ? { fileProtection: overrides.destructive.replace(/[^/]+$/, 'file-protection-core.ts') }
      : {};
  testOverrides = { ...testOverrides, ...sibling, ...overrides };
}

/** Test seam: the installed layout, bundle then sources, under `dir` in place of the plugin mount. */
export function setGuardCoreDirForTest(dir: string): void {
  testDir = dir;
}

export function resetGuardCorePathsForTest(): void {
  testOverrides = {};
  testDir = undefined;
  clock = Date.now;
}
