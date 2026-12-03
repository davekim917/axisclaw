import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { acquireFileLock } from './file-lock.js';

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('acquireFileLock', () => {
  it('releases the lock when the identity check after acquiring it fails', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'file-lock-'));
    roots.push(root);
    const lockFile = path.join(root, 'held.lock');
    const lstat = fs.lstatSync;
    let calls = 0;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((p: fs.PathLike, opts?: fs.StatSyncOptions) => {
      if (p === lockFile && ++calls === 2)
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      return lstat(p, opts);
    }) as typeof fs.lstatSync);
    await expect(acquireFileLock(lockFile, { waitSec: 0 })).rejects.toThrow(/EACCES/);
    vi.restoreAllMocks();

    const again = await acquireFileLock(lockFile, { waitSec: 0 });
    await again.release();
  });
});
