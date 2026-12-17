import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixed = vi.hoisted(() => ({ next: [] as Buffer[] }));
vi.mock('crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('crypto')>();
  return {
    ...actual,
    randomBytes: (size: number) => fixed.next.shift() ?? actual.randomBytes(size),
  };
});

import { writeFileAtomic } from './fs-safety.js';

const root = uniqueTmpRoot('fs-safety-atomic');

beforeEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(path.join(root, 'dir'), { recursive: true });
  fs.writeFileSync(path.join(root, 'host-file'), 'host');
});

afterEach(() => {
  fixed.next = [];
  fs.rmSync(root, { recursive: true, force: true });
});

describe('writeFileAtomic', () => {
  it('never opens through a link planted at its temp name, and still writes the target', () => {
    const target = path.join(root, 'dir', 'CLAUDE.md');
    const planted = Buffer.alloc(8, 7);
    fixed.next = [planted];
    fs.symlinkSync(path.join(root, 'host-file'), `${target}.tmp-${process.pid}-${planted.toString('hex')}`);

    writeFileAtomic(target, 'composed');

    expect(fs.readFileSync(path.join(root, 'host-file'), 'utf8')).toBe('host');
    expect(fs.lstatSync(target).isFile()).toBe(true);
    expect(fs.readFileSync(target, 'utf8')).toBe('composed');
  });

  it('replaces a link at the target instead of writing through it', () => {
    const target = path.join(root, 'dir', 'settings.json');
    fs.symlinkSync(path.join(root, 'host-file'), target);

    writeFileAtomic(target, '{}', { mode: 0o600 });

    expect(fs.readFileSync(path.join(root, 'host-file'), 'utf8')).toBe('host');
    expect(fs.lstatSync(target).isFile()).toBe(true);
    expect(fs.statSync(target).mode & 0o777).toBe(0o600 & ~process.umask());
  });

  describe('when another entry lands at the target between its rename and its check', () => {
    const realRename = fs.renameSync;
    afterEach(() => vi.restoreAllMocks());

    function landAfterRename(place: (target: string) => void): void {
      vi.spyOn(fs, 'renameSync').mockImplementationOnce((from, to) => {
        realRename(from, to);
        place(to.toString());
      });
    }

    it('accepts a concurrent writer that renamed its own complete file over the target', () => {
      const target = path.join(root, 'dir', 'claim.json');
      landAfterRename((t) => {
        fs.writeFileSync(`${t}.other`, 'other writer');
        realRename(`${t}.other`, t);
      });

      expect(() => writeFileAtomic(target, 'self-heal')).not.toThrow();
      expect(fs.readFileSync(target, 'utf8')).toBe('other writer');
    });

    it.each([
      ['a symlink', (t: string) => fs.symlinkSync(path.join(root, 'host-file'), t)],
      ['a hard link to another file', (t: string) => fs.linkSync(path.join(root, 'host-file'), t)],
    ])('refuses %s placed there', (_kind, plant) => {
      const target = path.join(root, 'dir', 'settings.json');
      landAfterRename((t) => {
        fs.rmSync(t);
        plant(t);
      });

      expect(() => writeFileAtomic(target, '{}')).toThrow(/replaced before it landed/);
      expect(fs.readFileSync(path.join(root, 'host-file'), 'utf8')).toBe('host');
    });
  });
});
