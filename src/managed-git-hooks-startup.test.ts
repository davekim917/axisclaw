import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The startup entry point reads the hook roots from DATA_DIR at import, so this file gives it a disposable one.
const dataDir = await vi.hoisted(async () => {
  const { default: nodeFs } = await import('fs');
  const { default: nodeOs } = await import('os');
  const { default: nodePath } = await import('path');
  return nodeFs.realpathSync(nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'managed-git-hooks-startup-')));
});
vi.mock('./config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./config.js')>()),
  DATA_DIR: dataDir,
}));
vi.mock('./log.js', () => ({
  setLogScrubber: vi.fn(),
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
  isSurvivableIoError: vi.fn(() => false),
}));

import { log } from './log.js';
import {
  MANAGED_GIT_HOOKS_REFUSE_DIR,
  MANAGED_GIT_HOOKS_SCAN_DIR,
  MANAGED_HOOK_FILENAME,
  initializeManagedGitHooks,
} from './managed-git-hooks.js';
import { canonicalRepoDir } from './repository-workspaces.js';
import { repositoryConfigPath, safeGitConfigGet } from './safe-git.js';

const git = (cwd: string, args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, stdio: 'pipe' })
    .toString()
    .trim();

beforeEach(() => {
  vi.clearAllMocks();
  for (const entry of fs.readdirSync(dataDir)) fs.rmSync(path.join(dataDir, entry), { recursive: true, force: true });
});

afterAll(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('initializeManagedGitHooks', () => {
  it('writes only under the disposable data dir', () => {
    expect(MANAGED_GIT_HOOKS_SCAN_DIR.startsWith(`${dataDir}${path.sep}`)).toBe(true);
    expect(MANAGED_GIT_HOOKS_REFUSE_DIR.startsWith(`${dataDir}${path.sep}`)).toBe(true);
  });

  it('writes both hooks and points a wiki canonical at the scan dir, reporting what it did', () => {
    const wiki = canonicalRepoDir('wg-a', 'wiki', dataDir);
    fs.mkdirSync(wiki, { recursive: true });
    git(wiki, ['init', '-q', '-b', 'main']);

    initializeManagedGitHooks();

    expect(fs.statSync(path.join(MANAGED_GIT_HOOKS_SCAN_DIR, MANAGED_HOOK_FILENAME)).mode & 0o111).not.toBe(0);
    expect(fs.statSync(path.join(MANAGED_GIT_HOOKS_REFUSE_DIR, MANAGED_HOOK_FILENAME)).mode & 0o111).not.toBe(0);
    expect(safeGitConfigGet(repositoryConfigPath(path.join(wiki, '.git')), 'core.hooksPath')).toBe(
      MANAGED_GIT_HOOKS_SCAN_DIR,
    );
    expect(log.info).toHaveBeenCalledWith(
      'Managed git hooks initialized',
      expect.objectContaining({ hookSha256: expect.stringMatching(/^[0-9a-f]{64}$/), hooksPathMigrated: 1 }),
    );
  });

  it('never throws when the hook directories cannot be written, and says so', () => {
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-git-hooks-elsewhere-'));
    try {
      fs.symlinkSync(elsewhere, path.join(dataDir, 'managed-git-hooks'));

      expect(() => initializeManagedGitHooks()).not.toThrow();

      expect(log.error).toHaveBeenCalledWith(
        'managed-git-hooks: refuse-hook write failed at startup',
        expect.anything(),
      );
      expect(log.error).toHaveBeenCalledWith(
        'managed-git-hooks: scan-dir refresh failed at startup',
        expect.anything(),
      );
      expect(log.info).toHaveBeenCalledWith(
        'Managed git hooks initialized',
        expect.objectContaining({ hookSha256: undefined, hooksPathMigrated: 0 }),
      );
      expect(fs.readdirSync(elsewhere)).toEqual([]);
    } finally {
      fs.rmSync(elsewhere, { recursive: true, force: true });
    }
  });
});
