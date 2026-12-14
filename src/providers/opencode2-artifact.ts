import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { copyPluginDir, walkPluginDir } from '../templates/plugin-dir.js';

export class PackageApprovalError extends Error {}

export function openCode2PackageDigest(root: string): string {
  const { dirs, files } = walkPluginDir(root);
  const manifest = files
    .sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
    .map((file) => [file.rel, file.mode & 0o777, createHash('sha256').update(fs.readFileSync(file.abs)).digest('hex')]);
  return createHash('sha256')
    .update(JSON.stringify([dirs.sort(), manifest]))
    .digest('hex');
}

export function packageSnapshots(source: string, config: string) {
  const packages = path.join(config, 'packages');
  const verified = new Map<string, string>();
  return (name: string, expected: string) => {
    if (!name || name === '.' || name === '..' || name !== path.basename(name)) throw new Error('Invalid package name');
    const dest = path.join(packages, name);
    if (!verified.has(name)) {
      // Hash the bytes that will be mounted. A restamp can replace the source during a session.
      try {
        copyPluginDir(path.join(source, name), dest);
        const actual = openCode2PackageDigest(dest);
        if (actual === expected) verified.set(name, actual);
      } finally {
        if (!verified.has(name)) fs.rmSync(dest, { recursive: true, force: true });
      }
    }
    if (verified.get(name) !== expected) throw new PackageApprovalError();
    return dest;
  };
}
