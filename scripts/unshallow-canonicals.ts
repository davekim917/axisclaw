/**
 * Git never hardlinks from a shallow canonical, so every clone checkout of one copies its objects. This completes each
 * shallow canonical's history once, with the operator's own `gh` login.
 *
 * Run it from the install's checkout, naming this script by path: data/ resolves from the working directory.
 *   node --import tsx <checkout>/scripts/unshallow-canonicals.ts [--workgroup W] [--repo R]           # dry run
 *   node --import tsx <checkout>/scripts/unshallow-canonicals.ts --apply [--workgroup W] [--repo R]   # fetch
 */
import { DATA_DIR } from '../src/config.js';
import { parseUnshallowArgs, runUnshallowCanonicals } from '../src/modules/repository-workspaces/unshallow.js';
import { repositoriesRoot } from '../src/repository-workspaces.js';

let args: ReturnType<typeof parseUnshallowArgs>;
try {
  args = parseUnshallowArgs(process.argv.slice(2));
} catch (error) {
  console.error(`unshallow: ${(error as Error).message}`);
  process.exit(2);
}
console.error(`unshallow ${args.mode}: ${repositoriesRoot(DATA_DIR)}`);
const interrupt = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(signal, () => interrupt.abort());
const results = await runUnshallowCanonicals({ ...args, signal: interrupt.signal });
for (const result of results) console.log(JSON.stringify(result));
if (results.some((result) => result.outcome === 'failed')) process.exitCode = 1;
