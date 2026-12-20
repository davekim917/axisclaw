/**
 * Which Codex plugins a checkout of `~/plugins` registers. The host installs into its own Codex homes from the same
 * plan a container session runs, so this file is byte-identical in both package trees and imports only modules that
 * exist in both.
 */
import fs from 'fs';
import path from 'path';

import { isExcludedPluginPath, type ExcludedPlugins } from './plugin-exclusions.js';
import { readPluginDenySiblings } from './plugin-skill-discovery.js';

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isDirectorySafe(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
    // eslint-disable-next-line no-catch-all/no-catch-all -- deny: a path that cannot be stat'd is not a plugin directory, so the walk skips it
  } catch {
    return false;
  }
}

/**
 * From the manifest's `name`, never the folder name: `codex plugin add` hard-errors when they differ. `null` when
 * there is no manifest; `{ error }` when one is there but cannot be read, parsed or named.
 */
function readCodexPluginEntryName(pluginDir: string): { entryName: string } | { error: string } | null {
  const manifest = path.join(pluginDir, '.codex-plugin', 'plugin.json');
  let raw: string;
  try {
    raw = fs.readFileSync(manifest, 'utf-8');
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuses: anything but a missing file is an unreadable manifest, which fails registration closed
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT' && !fs.lstatSync(manifest, { throwIfNoEntry: false }))
      return null;
    return { error: errorText(err) };
  }
  try {
    const parsed = JSON.parse(raw) as { name?: unknown };
    if (typeof parsed.name === 'string' && parsed.name.trim()) return { entryName: parsed.name };
    return { error: `${manifest} names no plugin` };
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuses: a manifest that does not parse fails registration closed
  } catch (err) {
    return { error: `${manifest} is not valid JSON: ${errorText(err)}` };
  }
}

function readCodexMarketplaceName(pluginDir: string): string | null {
  // Codex also accepts `.claude-plugin/marketplace.json`, which Claude-first marketplace monorepos ship.
  for (const rel of [
    path.join('.agents', 'plugins', 'marketplace.json'),
    path.join('.claude-plugin', 'marketplace.json'),
  ]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(pluginDir, rel), 'utf-8')) as { name?: unknown };
      if (typeof parsed.name === 'string' && parsed.name.trim()) return parsed.name;
      // eslint-disable-next-line no-catch-all/no-catch-all -- deny: no readable marketplace here, so the next location is tried
    } catch {
      /* try the next location */
    }
  }
  return null;
}

/** Only sub-dirs that exist AND carry a `.codex-plugin` manifest, so a sparse checkout registers only what it has. */
function findCodexSubPlugins(
  pluginDir: string,
  repoName: string,
  excluded: ExcludedPlugins,
): Array<{ dir: string; entryName: string } | { dir: string; label: string; error: string }> {
  const found: Array<{ dir: string; entryName: string } | { dir: string; label: string; error: string }> = [];
  const seen = new Set<string>();
  for (const container of [path.join(pluginDir, 'plugins'), pluginDir]) {
    if (!isDirectorySafe(container)) continue;
    // Exclusions are matched against the walk's own relative path, never a resolved one.
    const containerRel = container === pluginDir ? repoName : `${repoName}/plugins`;
    let subs: string[];
    try {
      subs = fs.readdirSync(container).sort();
      // eslint-disable-next-line no-catch-all/no-catch-all -- deny: an unreadable directory contributes no sub-plugins
    } catch {
      continue;
    }
    for (const sub of subs) {
      if (sub.startsWith('.')) continue;
      const dir = path.join(container, sub);
      if (isExcludedPluginPath(`${containerRel}/${sub}`, excluded)) continue;
      if (seen.has(dir) || !isDirectorySafe(dir)) continue;
      const manifest = readCodexPluginEntryName(dir);
      if (!manifest) continue;
      seen.add(dir);
      found.push('entryName' in manifest ? { dir, entryName: manifest.entryName } : { dir, label: sub, ...manifest });
    }
  }
  return found;
}

export interface CodexPluginRegistrationPlan {
  name: string;
  /** `invalid`: a Codex manifest is there but cannot be read, parsed or named; `reason` says why. */
  action: 'register' | 'skip' | 'invalid';
  reason?: string;
  entryName?: string;
  marketplaceName?: string;
  /** `codex plugin marketplace add` target: a monorepo sub-plugin's marketplace is the repo root. */
  repoName?: string;
  /** Dir holding `.codex-plugin/plugin.json`: for a monorepo sub-plugin, the sub-directory. */
  pluginDir?: string;
}

export function planCodexPluginRegistration(
  pluginsRoot: string,
  excluded: ExcludedPlugins,
): CodexPluginRegistrationPlan[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(pluginsRoot).sort();
    // eslint-disable-next-line no-catch-all/no-catch-all -- deny: an unreadable plugins root plans nothing
  } catch {
    return [];
  }

  const plans: CodexPluginRegistrationPlan[] = [];
  for (const name of entries) {
    const dir = path.join(pluginsRoot, name);
    if (isExcludedPluginPath(name, excluded)) {
      plans.push({ name, action: 'skip', reason: 'excluded-by-config' });
      continue;
    }
    if (!isDirectorySafe(dir)) {
      plans.push({ name, action: 'skip', reason: 'not-a-directory' });
      continue;
    }
    if (readPluginDenySiblings(dir).has('codex')) {
      plans.push({ name, action: 'skip', reason: 'denied-for-codex' });
      continue;
    }
    const manifest = readCodexPluginEntryName(dir);
    const invalid = manifest !== null && 'error' in manifest;
    if (invalid) plans.push({ name, action: 'invalid', reason: manifest.error, pluginDir: dir });
    const marketplaceName = readCodexMarketplaceName(dir);
    if (!marketplaceName) {
      const invalidSubs = findCodexSubPlugins(dir, name, excluded).flatMap((sub) => ('error' in sub ? [sub] : []));
      for (const sub of invalidSubs) {
        plans.push({
          name: `${name}/${sub.label}`,
          action: 'invalid',
          reason: sub.error,
          repoName: name,
          pluginDir: sub.dir,
        });
      }
      if (!invalid && invalidSubs.length === 0) plans.push({ name, action: 'skip', reason: 'no-marketplace-manifest' });
      continue;
    }
    if (manifest && 'entryName' in manifest) {
      plans.push({
        name,
        action: 'register',
        entryName: manifest.entryName,
        marketplaceName,
        repoName: name,
        pluginDir: dir,
      });
      continue;
    }
    // Monorepo: each checked-out sub-plugin registers against the repo's marketplace (re-adding it is idempotent).
    const subs = findCodexSubPlugins(dir, name, excluded);
    if (subs.length === 0) {
      if (!manifest) plans.push({ name, action: 'skip', reason: 'no-codex-plugin-manifest' });
      continue;
    }
    for (const sub of subs) {
      if ('error' in sub) {
        plans.push({
          name: `${name}/${sub.label}`,
          action: 'invalid',
          reason: sub.error,
          repoName: name,
          pluginDir: sub.dir,
        });
        continue;
      }
      plans.push({
        name: `${name}/${sub.entryName}`,
        action: 'register',
        entryName: sub.entryName,
        marketplaceName,
        repoName: name,
        pluginDir: sub.dir,
      });
    }
  }
  return plans;
}
