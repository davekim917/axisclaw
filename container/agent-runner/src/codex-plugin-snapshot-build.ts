/**
 * Run by the host in a throwaway container with no network: installs each named repo's Codex plugins through the
 * same plan and install a session runs, with nothing excluded, each repo into its own CODEX_HOME under the output
 * root, and prints one JSON report on stdout. The host publishes `<out>/<repo>/plugins/cache` as that repo's
 * read-only snapshot, so sessions link it instead of copying.
 */
import fs from 'fs';
import path from 'path';

import { installCodexPluginPlans, planCodexPluginRegistration } from './codex-companion-setup.js';
import { splitExcludedPlugins } from './plugin-exclusions.js';

export interface CodexPluginSnapshotRepoReport {
  registered: string[];
  skipped: string[];
  failed: string[];
  errors: string[];
}

export function buildCodexPluginSnapshots(
  pluginsRoot: string,
  outRoot: string,
  repos: readonly string[],
): Record<string, CodexPluginSnapshotRepoReport> {
  // Exclusions are per group and applied when a session links; the snapshot holds every plugin the repo ships.
  const plans = planCodexPluginRegistration(pluginsRoot, splitExcludedPlugins([]));
  const report: Record<string, CodexPluginSnapshotRepoReport> = {};
  for (const repo of repos) {
    const home = path.join(outRoot, repo);
    fs.mkdirSync(home, { recursive: true });
    const repoPlans = plans.filter((plan) => (plan.repoName ?? plan.name) === repo);
    const { registered, skipped, failed, errors } = installCodexPluginPlans(home, pluginsRoot, repoPlans, {
      snapshotRoot: null,
    });
    report[repo] = { registered, skipped, failed, errors };
  }
  return report;
}

if (import.meta.main) {
  const [pluginsRoot, outRoot, ...repos] = process.argv.slice(2);
  if (!pluginsRoot || !outRoot || repos.length === 0) {
    console.error('usage: codex-plugin-snapshot-build.ts <plugins-root> <out-root> <repo>...');
    process.exit(2);
  }
  process.stdout.write(`${JSON.stringify(buildCodexPluginSnapshots(pluginsRoot, outRoot, repos))}\n`);
}
