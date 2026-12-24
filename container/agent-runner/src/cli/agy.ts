/** Decides whether `agy` may start in a container; the launcher (container/agy-wrapper.sh) runs it only on exit 0. */
import fs from 'node:fs';
import path from 'node:path';

import { AGY_LOGIN_PATH, agyGuardRefusal, agyWorkspaceHooks } from '../providers/agy.js';
import { headlessDepthRefusal } from './headless-depth.js';

/** An agent definition can leave the user's hooks out, and a remote session runs where they are not. */
const UNGUARDED_OPTIONS = new Set(['agent', 'remote-agent', 'remote-control']);

/** agy reads `-name`, `--name`, `--name=value` and `--name value` alike. */
function options(argv: readonly string[]): Array<{ name: string; value: string | undefined }> {
  return argv.flatMap((arg, index) => {
    const match = /^--?([a-z][a-z-]*)(?:=(.*))?$/s.exec(arg);
    return match ? [{ name: match[1], value: match[2] ?? argv[index + 1] }] : [];
  });
}

export function agyLaunchRefusal(
  argv: readonly string[],
  cwd: string,
  internals: { loginPath?: string; guardRefusal?: (cwd: string) => string | null } = {},
): string | null {
  const given = options(argv);
  const unguarded = UNGUARDED_OPTIONS.has(argv[0] ?? '')
    ? argv[0]
    : given.map(({ name }) => `--${name}`).find((name) => UNGUARDED_OPTIONS.has(name.slice(2)));
  if (unguarded) return `${unguarded} can run without this container's command guard`;
  if (!fs.statSync(internals.loginPath ?? AGY_LOGIN_PATH, { throwIfNoEntry: false })?.size) {
    return 'this container has no agy login';
  }
  for (const { name, value } of given) {
    if (name !== 'add-dir' || !value) continue;
    const dir = path.resolve(cwd, value);
    const override = agyWorkspaceHooks(fs.existsSync(dir) ? fs.realpathSync(dir) : dir);
    if (override) return `${override} would override the guard`;
  }
  return (internals.guardRefusal ?? agyGuardRefusal)(cwd);
}

if (import.meta.main) {
  const refusal = headlessDepthRefusal(process.env) ?? agyLaunchRefusal(process.argv.slice(2), process.cwd());
  if (refusal) {
    process.stderr.write(`agy: refused: ${refusal}\n`);
    process.exitCode = 2;
  }
}
