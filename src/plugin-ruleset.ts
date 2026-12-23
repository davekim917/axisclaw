/** Reads a plugin's standing directive for the host to compose into an agent's instructions. */
import fs from 'fs';
import path from 'path';

import { log } from './log.js';

/** A plugin's own directive, which its SessionStart hook prints. */
export const PLUGIN_ALWAYS_ON_FILE = 'always-on.md';

/** Bounded because one plugin's directive is a fraction of the capped composed doc. */
const MAX_PLUGIN_RULESET_BYTES = 64 * 1024;

/**
 * One ruleset file's trimmed contents, or null when absent, empty, unreadable, or resolving outside `repoRoot`.
 * Security boundary: the host reads plugin-choosable paths and publishes them into the container-visible
 * AGENTS.md, so containment is checked on the realpath (separator-bounded) of the opened descriptor.
 */
export function readRulesetFile(dir: string, filename: string, repoRoot: string): string | null {
  const file = path.join(dir, filename);
  // Resolve the root BEFORE the open: a root resolved afterwards can be swapped to contain the opened fd.
  let root: string;
  try {
    root = fs.realpathSync(repoRoot);
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuses the file: its plugin folder does not resolve
  } catch {
    return null;
  }
  let fd: number;
  try {
    // O_NONBLOCK: opening a FIFO for reading would otherwise block the host's event loop.
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuses a file that is absent or cannot be opened
  } catch {
    return null;
  }
  try {
    // Containment is judged on the OPEN DESCRIPTOR via /proc/self/fd, which cannot be raced, never on a path.
    // Not O_NOFOLLOW: it misses walked parent symlinks and refuses legitimate in-repo leaf symlinks.
    // Fails closed without /proc (macOS composes no plugin rulesets).
    let opened: string;
    try {
      opened = fs.readlinkSync(`/proc/self/fd/${fd}`);
      // eslint-disable-next-line no-catch-all/no-catch-all -- refuses the file: containment cannot be proven
    } catch {
      log.warn('Cannot identify the open descriptor (no /proc); not composing plugin rulesets on this host', { file });
      return null;
    }
    if (!path.isAbsolute(opened)) return null;
    if (opened !== root && !opened.startsWith(root + path.sep)) {
      log.warn('Plugin ruleset resolves outside its plugin repository; not composing it', { file, repoRoot: root });
      return null;
    }
    // Answer everything from the same descriptor, including size, which a second statSync would let a growing
    // file defeat.
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return null;
    // A hard link to a secret passes both realpath and fd-path containment; nlink is what differs.
    if (st.nlink !== 1) {
      log.warn('Plugin ruleset has more than one hard link; not composing it', { file, nlink: st.nlink });
      return null;
    }
    if (st.size > MAX_PLUGIN_RULESET_BYTES) {
      log.warn('Plugin ruleset is too large to compose; skipping it', {
        file,
        bytes: st.size,
        maxBytes: MAX_PLUGIN_RULESET_BYTES,
      });
      return null;
    }
    const buf = Buffer.allocUnsafe(st.size);
    let read = 0;
    while (read < st.size) {
      const n = fs.readSync(fd, buf, read, st.size - read, read);
      if (n === 0) break; // truncated under us — use what the fd actually held
      read += n;
    }
    return buf.subarray(0, read).toString('utf8').trim() || null;
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuses a file that cannot be read whole
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}
