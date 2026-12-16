import { afterEach, describe, expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  importGuardCore,
  resetGuardCorePathsForTest,
  setGuardCoreClockForTest,
  setGuardCoreDirForTest,
  setGuardCorePathsForTest,
} from './guard-core-paths.js';

describe('importGuardCore on the installed layout', () => {
  let dir: string;
  const core = (file: string, from: string) => fs.writeFileSync(path.join(dir, file), `export const from = '${from}';\n`);

  afterEach(() => {
    resetGuardCorePathsForTest();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function layout(): void {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-core-layout-'));
    setGuardCoreDirForTest(dir);
  }

  it('loads every core from the bundle when the checkout has it', async () => {
    layout();
    core('guard-core.mjs', 'bundle');
    core('block-destructive-core.ts', 'source');
    for (const kind of ['destructive', 'emailGate', 'fileProtection'] as const) {
      const loaded = await importGuardCore(kind);
      expect([loaded.module.from, loaded.path]).toEqual(['bundle', path.join(dir, 'guard-core.mjs')]);
    }
  });

  it.each([
    ['destructive', 'block-destructive-core.ts'],
    ['emailGate', 'email-gate-core.ts'],
    ['fileProtection', 'file-protection-core.ts'],
  ] as const)('falls back to the %s source in a checkout pulled before the bundle shipped', async (kind, file) => {
    layout();
    core(file, 'source');
    const loaded = await importGuardCore(kind);
    expect([loaded.module.from, loaded.path]).toEqual(['source', path.join(dir, file)]);
  });

  it('fails naming every path it tried when neither loads', async () => {
    layout();
    const error = await importGuardCore('destructive').then(
      () => null,
      (err: Error) => err.message,
    );
    expect(error).toContain(path.join(dir, 'guard-core.mjs'));
    expect(error).toContain(path.join(dir, 'block-destructive-core.ts'));
  });
});

describe('importGuardCore re-imports a core only after it changes, at most once a minute', () => {
  let dir: string;
  let now: number;
  const imports = () => (globalThis as { __guardCoreImports?: number }).__guardCoreImports ?? 0;

  afterEach(() => {
    resetGuardCorePathsForTest();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function broken(): string {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-core-reimport-'));
    now = 1_000_000;
    setGuardCoreClockForTest(() => now);
    const core = path.join(dir, 'core.ts');
    fs.writeFileSync(core, "(globalThis as any).__guardCoreImports = ((globalThis as any).__guardCoreImports ?? 0) + 1;\nthrow new Error('broken');\n");
    setGuardCorePathsForTest({ destructive: core });
    return core;
  }

  it('does not import an unchanged broken core again, however long it stays broken', async () => {
    broken();
    const before = imports();
    for (let i = 0; i < 3; i++) {
      await expect(importGuardCore('destructive')).rejects.toThrow('broken');
      now += 120_000;
    }
    expect(imports() - before).toBe(1);
  });

  it('imports a repaired core once a minute has passed since the failed import, not before', async () => {
    const core = broken();
    await expect(importGuardCore('destructive')).rejects.toThrow('broken');
    fs.writeFileSync(core, "export const from = 'repaired';\n");
    now += 59_000;
    await expect(importGuardCore('destructive')).rejects.toThrow('changed since its last import');
    now += 1_000;
    expect((await importGuardCore('destructive')).module.from).toBe('repaired');
  });

  it('reports a loaded core whose file changed within the minute as unavailable, not as its old module', async () => {
    const core = broken();
    fs.writeFileSync(core, "export const from = 'first';\n");
    now += 60_000;
    expect((await importGuardCore('destructive')).module.from).toBe('first');
    fs.writeFileSync(core, "export const from = 'second, longer';\n");
    now += 1_000;
    await expect(importGuardCore('destructive')).rejects.toThrow('changed since its last import');
    now += 59_000;
    expect((await importGuardCore('destructive')).module.from).toBe('second, longer');
  });
});
