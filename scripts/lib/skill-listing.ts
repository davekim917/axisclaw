/**
 * What Claude Code shows an agent as its skill list, read from the sessions that recorded it. The list is capped by
 * characters: over the cap Claude Code keeps every name and drops texts, starting with the skills used least, so an
 * agent no longer knows when to load those.
 */
import fs from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';
import { parse as parseYaml } from 'yaml';

import { readContainerConfig } from '../../src/container-config.js';
import { effectiveExcludePlugins, isExcludedPluginPath, splitExcludedPlugins } from '../../src/plugin-exclusions.js';
import { pluginAllowedForWorkgroup, type PluginPolicy } from '../../src/plugin-scopes.js';
import { CLAUDE_CODE_PROJECTS_DIR } from '../../src/session-manager.js';
import { SKILL_OVERRIDES } from '../../src/skill-overrides.js';

/** Measured: 1% of the model's context window, which on this fleet's models lists end at. */
export const SKILL_LIST_CHAR_CAP = 30_000;
/** Claude Code cuts one skill's text here whatever room is left. */
const SKILL_TEXT_CHAR_CAP = 1_536;
/** The list is written near the start of a transcript. */
const TRANSCRIPT_HEAD_BYTES = 4 * 1024 * 1024;
const TRANSCRIPTS_TRIED = 8;

export interface ListedSkill {
  name: string;
  hasText: boolean;
  chars: number;
}

export interface SkillListing {
  at: string;
  chars: number;
  skills: ListedSkill[];
}

export interface ListedGroup {
  id: string;
  folder: string;
  workgroupId: string | null;
  excludePlugins: string[];
}

/** The recorded list is not in the shape this file reads, so nothing about it is known. */
export class UnknownListingFormat extends Error {}

export function parseSkillListing(text: string): ListedSkill[] {
  return text.split('\n').flatMap((line) => {
    const match = /^- (\S+?)(?: \([^)]*\))?(?:: (.*))?$/.exec(line);
    return match ? [{ name: match[1]!, hasText: Boolean(match[2]?.trim()), chars: line.length }] : [];
  });
}

/** Skills listed by name only that nothing in our settings made name-only. */
export function lostTexts(listing: SkillListing): string[] {
  return listing.skills.filter((s) => !s.hasText && SKILL_OVERRIDES[s.name] !== 'name-only').map((s) => s.name);
}

/** Sessions are cleaned up while this runs, so a transcript can be gone by the time it is read. */
function unlessGone<T>(read: () => T): T | null {
  try {
    return read();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return null;
  }
}

function readHead(file: string): string {
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(Math.min(fs.fstatSync(fd).size, TRANSCRIPT_HEAD_BYTES));
    fs.readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.toString('utf-8');
  } finally {
    fs.closeSync(fd);
  }
}

function listingIn(file: string): SkillListing | null {
  for (const line of readHead(file).split('\n')) {
    if (!line.includes('"skill_listing"')) continue;
    let row: { timestamp?: unknown; attachment?: { type?: unknown; skillCount?: unknown }; rendered?: unknown };
    try {
      row = JSON.parse(line) as typeof row;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      continue; // The last line of the head can be cut.
    }
    if (row.attachment?.type !== 'skill_listing') continue;
    const content = (Array.isArray(row.rendered) ? (row.rendered[0] as { content?: unknown } | undefined) : undefined)
      ?.content;
    const text = Array.isArray(content)
      ? content.map((block) => (block as { text?: unknown }).text ?? '').join('')
      : String(content ?? '');
    const skills = parseSkillListing(text);
    if (skills.length === 0 || skills.length !== row.attachment.skillCount) {
      throw new UnknownListingFormat(
        `${file}: read ${skills.length} skills where the record counts ${String(row.attachment.skillCount)}`,
      );
    }
    return { at: String(row.timestamp), chars: text.length, skills };
  }
  return null;
}

/**
 * The list of the group's newest session that started since `sinceMs`, or null when no session did. Every session
 * records one, so sessions without any throw: Claude Code records it some other way now.
 */
export function newestSkillListing(dataDir: string, groupId: string, sinceMs: number): SkillListing | null {
  const groupDir = path.join(dataDir, 'v2-sessions', groupId);
  const transcripts: { file: string; born: number }[] = [];
  for (const session of unlessGone(() => fs.readdirSync(groupDir)) ?? []) {
    const dir = path.join(groupDir, session, '.claude-projects', CLAUDE_CODE_PROJECTS_DIR);
    if (!session.startsWith('sess-')) continue;
    for (const entry of unlessGone(() => fs.readdirSync(dir)) ?? []) {
      if (!entry.endsWith('.jsonl')) continue;
      const file = path.join(dir, entry);
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (stat?.isFile() && stat.birthtimeMs >= sinceMs) transcripts.push({ file, born: stat.birthtimeMs });
    }
  }
  transcripts.sort((a, b) => b.born - a.born);
  const tried = transcripts.slice(0, TRANSCRIPTS_TRIED).filter(({ file }) => fs.existsSync(file));
  for (const { file } of tried) {
    const listing = unlessGone(() => listingIn(file));
    if (listing) return listing;
  }
  if (tried.length > 0) throw new UnknownListingFormat(`no skill list in the newest ${tried.length} transcripts`);
  return null;
}

export function listedGroups(dataDir: string): ListedGroup[] {
  const db = new Database(path.join(dataDir, 'v2.db'), { readonly: true });
  try {
    // An install that has not run its migrations yet has no groups.
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_groups'").get()) return [];
    const rows = db
      .prepare(
        `SELECT g.id, g.folder, g.workgroup_id AS workgroupId, w.exclude_plugins AS inherited
           FROM agent_groups g LEFT JOIN workgroups w ON w.id = g.workgroup_id ORDER BY g.folder`,
      )
      .all() as { id: string; folder: string; workgroupId: string | null; inherited: string | null }[];
    return rows.map(({ inherited, ...group }) => ({
      ...group,
      excludePlugins: effectiveExcludePlugins(
        JSON.parse(inherited ?? '[]') as string[],
        readContainerConfig(group.folder).excludePlugins,
      ),
    }));
  } finally {
    db.close();
  }
}

export function skillEntry(name: string, file: string): ListedSkill | null {
  const meta = frontmatter(file);
  if (meta === null || meta['disable-model-invocation'] === true) return null;
  const text = [meta.description, meta.when_to_use].filter((part) => typeof part === 'string').join(' ');
  const shown = text.replace(/\s+/g, ' ').trim().slice(0, SKILL_TEXT_CHAR_CAP);
  return { name, hasText: shown !== '', chars: `- ${name}: ${shown}`.length };
}

function frontmatter(file: string): Record<string, unknown> | null {
  if (!fs.existsSync(file)) return null;
  const block = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(fs.readFileSync(file, 'utf-8'))?.[1];
  try {
    const data: unknown = block === undefined ? {} : parseYaml(block);
    return data !== null && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  } catch (error) {
    if (!(error instanceof Error && error.name.startsWith('YAML'))) throw error;
    return {}; // Listed without a text, as Claude Code lists it.
  }
}

/** What one plugin folder adds to the list: its skills and commands, less the ones only a person can start. */
export function pluginListEntries(pluginDir: string): ListedSkill[] {
  // A dry run reads a plugin before its manifest is generated, and that one is named after the folder.
  const manifestFile = path.join(pluginDir, '.claude-plugin', 'plugin.json');
  const manifest = fs.existsSync(manifestFile)
    ? (JSON.parse(fs.readFileSync(manifestFile, 'utf-8')) as { name?: unknown })
    : {};
  const plugin = typeof manifest.name === 'string' ? manifest.name : path.basename(pluginDir);
  const list = (dir: string): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);
  const files = [
    ...list(path.join(pluginDir, 'skills')).map((entry) => ({
      entry,
      file: path.join(pluginDir, 'skills', entry, 'SKILL.md'),
    })),
    ...list(path.join(pluginDir, 'commands'))
      .filter((entry) => entry.endsWith('.md'))
      .map((entry) => ({ entry: entry.slice(0, -3), file: path.join(pluginDir, 'commands', entry) })),
  ];
  return files.flatMap(({ entry, file }) => skillEntry(`${plugin}:${entry}`, file) ?? []);
}

export function listChars(entries: readonly ListedSkill[]): number {
  return entries.reduce((sum, entry) => sum + entry.chars + 1, 0);
}

/** One plugin folder's entries; `source` is relative to `~/plugins`, the spelling `excludePlugins` uses. */
export interface PluginEntries {
  source: string;
  entries: readonly ListedSkill[];
}

/** One line per group the plugin reaches: what its list holds with this plugin's entries, against the cap. */
export function pluginListImpact(
  plugin: string,
  sources: readonly PluginEntries[],
  policy: PluginPolicy,
  groups: readonly (ListedGroup & { listing: SkillListing | null })[],
  /** Entries a recorded list still shows that these take the place of. */
  replaced: readonly ListedSkill[] = [],
): string[] {
  const names = new Set([...sources.flatMap(({ entries }) => entries), ...replaced].map((entry) => entry.name));
  return groups.flatMap((group) => {
    const excluded = splitExcludedPlugins(group.excludePlugins);
    const reaching = sources.filter(({ source }) => !isExcludedPluginPath(source, excluded));
    if (!pluginAllowedForWorkgroup(plugin, group.workgroupId, policy.plugins)) return [];
    if (reaching.length === 0 || group.listing === null) return [];
    const added = listChars(reaching.flatMap(({ entries }) => entries));
    const { chars, skills } = group.listing;
    const already = listChars(skills.filter((s) => names.has(s.name)));
    const total = chars - already + added;
    const lost = lostTexts(group.listing).filter((name) => !names.has(name)).length;
    const over = total > SKILL_LIST_CHAR_CAP || lost > 0;
    return [
      `${over ? 'WARNING ' : ''}${group.folder}: at least ${total} of ${SKILL_LIST_CHAR_CAP} characters` +
        (lost > 0 ? `, and ${lost} other skills already lost their text` : ''),
    ];
  });
}
