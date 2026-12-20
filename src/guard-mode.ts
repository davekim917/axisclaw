import fs from 'fs';
import path from 'path';

/**
 * What a container spawned now judges guarded calls with. `not-installed` means this host never had bootstrap: Claude's
 * Bash hooks keep their in-tree checks, and every other guarded call is refused, as before the guard bundle existed.
 */
export type GuardMode = 'configured' | 'not-installed';

/**
 * `not-installed` only when nothing is at the `checkout` path at all and setup did not record one. An entry that
 * is there in any form (a dangling link, one that cannot be inspected) or a recorded `bootstrap` means configured, so a
 * core that fails denies, including in a session whose mounts withhold the checkout.
 */
export function resolveGuardMode(checkout: string, setting: 'bootstrap' | 'none' | undefined): GuardMode {
  if (setting === 'bootstrap') return 'configured';
  return bootstrapEntryPresent(checkout) ? 'configured' : 'not-installed';
}

/**
 * Whether `checkout` exists as any directory entry. Absent only when its parent, the plugins root, is absent, or is a
 * directory with no such entry: a plugins root that is there but does not resolve to a readable directory (a dangling
 * link, a file, one it cannot search) counts as present, since the kernel answers ENOENT for a child of a dangling link.
 */
export function bootstrapEntryPresent(checkout: string): boolean {
  const pluginsRoot = path.dirname(checkout);
  const absent = (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT';
  try {
    fs.lstatSync(pluginsRoot);
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuses the no-bootstrap mode for any error but ENOENT: the entry counts as present, so guards stay configured
  } catch (err) {
    return !absent(err);
  }
  try {
    if (!fs.statSync(pluginsRoot).isDirectory()) return true;
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuses the no-bootstrap mode: a plugins root that does not resolve counts as a checkout
  } catch {
    return true;
  }
  try {
    fs.lstatSync(checkout);
    return true;
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuses the no-bootstrap mode for any error but ENOENT: the entry counts as present, so guards stay configured
  } catch (err) {
    return !absent(err);
  }
}
