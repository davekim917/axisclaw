import fs from 'node:fs';
import path from 'node:path';

import { assertRealDirectory, replaceUntrustedDirectory, resolveContainedRealDirectory } from '../fs-safety.js';
import { sessionHostStateDirFor } from '../session-manager.js';

export function ensureOpenCodeDirectory(dir: string): string {
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })) fs.mkdirSync(dir);
  assertRealDirectory(dir);
  return dir;
}

export function openCodeDirectories(sessionDir: string, provider: 'opencode' | 'opencode2') {
  const group = path.dirname(sessionDir);
  if (!fs.lstatSync(group, { throwIfNoEntry: false })) fs.mkdirSync(group, { recursive: true });
  assertRealDirectory(group);
  ensureOpenCodeDirectory(sessionDir);
  const host = sessionHostStateDirFor(sessionDir);
  ensureOpenCodeDirectory(path.dirname(host));
  ensureOpenCodeDirectory(host);
  const state = ensureOpenCodeDirectory(path.join(provider === 'opencode' ? sessionDir : host, provider + '-xdg'));
  return {
    state,
    replaceConfig() {
      const config = replaceUntrustedDirectory(host, provider + '-config');
      const root = path.dirname(group);
      resolveContainedRealDirectory(fs.realpathSync(root), ...path.relative(root, config).split(path.sep));
      return config;
    },
  };
}
