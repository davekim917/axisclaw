/**
 * What Claude Code or Codex shows an agent as its skill list, read from the sessions that recorded it. Each caps the
 * list. Over the cap Claude Code keeps every name and drops texts, starting with the skills used least, and Codex
 * shortens every text, so an agent no longer knows when to load those.
 */
import fs from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';
import { parse as parseYaml } from 'yaml';

import { sessionCodexHomes } from '../../src/codex-accounts.js';
import { readContainerConfig } from '../../src/container-config.js';
import { effectiveExcludePlugins, isExcludedPluginPath, splitExcludedPlugins } from '../../src/plugin-exclusions.js';
import { pluginAllowedForWorkgroup, type PluginPolicy } from '../../src/plugin-scopes.js';
import { resolveProviderName } from '../../src/db/container-configs.js';
import { CODEX_MODEL_CONTEXT_WINDOW } from '../../src/providers/codex.js';
import { CLAUDE_CODE_PROJECTS_DIR } from '../../src/session-manager.js';
import { SKILL_OVERRIDES } from '../../src/skill-overrides.js';

/** Measured: 1% of the model's context window, which on this fleet's models lists end at. */
export const SKILL_LIST_CHAR_CAP = 30_000;
/** Codex's own budget is 2% of the context window, counted at four bytes a token. */
export const CODEX_SKILL_LIST_CHAR_CAP = CODEX_MODEL_CONTEXT_WINDOW * 0.02 * 4;
/** Claude Code cuts one skill's text here whatever room is left. */
const SKILL_TEXT_CHAR_CAP = 1_536;
/** The list is written near the start of a transcript. */
const TRANSCRIPT_HEAD_BYTES = 4 * 1024 * 1024;

export interface ListedSkill {
  name: string;
  hasText: boolean;
  chars: number;
}

export interface SkillListing {
  at: string;
  chars: number;
  cap: number;
  skills: ListedSkill[];
}

export interface ListedGroup {
  id: string;
  folder: string;
  workgroupId: string | null;
  excludePlugins: string[];
  provider: string;
  /**
   * When the host last started: a list from before it can hold skills and settings that no longer apply. Infinite when
   * no start is recorded, so no list counts.
   */
  hostStartedMs: number;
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

function claudeListing(file: string): SkillListing | null {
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
    return { at: String(row.timestamp), chars: text.length, cap: SKILL_LIST_CHAR_CAP, skills };
  }
  return null;
}

function codexListing(file: string): SkillListing | null {
  for (const line of readHead(file).split('\n')) {
    if (!line.includes('<skills_instructions>')) continue;
    let row: { timestamp?: unknown; payload?: { role?: unknown; content?: { text?: unknown }[] } };
    try {
      row = JSON.parse(line) as typeof row;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      continue; // The last line of the head can be cut.
    }
    if (row.payload?.role !== 'developer' || !Array.isArray(row.payload.content)) continue;
    const text = row.payload.content.map((block) => String(block.text ?? '')).join('\n');
    const list = /<skills_instructions>[\s\S]*?\n### Available skills\n([\s\S]*?)\n?<\/skills_instructions>/.exec(
      text,
    )?.[1];
    const lines = list?.split('\n') ?? [];
    const skills = lines.flatMap((entry) => {
      const match = /^- (\S+): (.*)\(file: [^()]+\)$/.exec(entry);
      return match ? [{ name: match[1]!, hasText: match[2]!.trim() !== '', chars: entry.length }] : [];
    });
    if (skills.length === 0 || skills.length !== lines.length) {
      throw new UnknownListingFormat(`${file}: read ${skills.length} skills in ${lines.length} lines`);
    }
    return { at: String(row.timestamp), chars: listChars(skills), cap: CODEX_SKILL_LIST_CHAR_CAP, skills };
  }
  return null;
}

function claudeTranscripts(sessionDir: string): string[] {
  const dir = path.join(sessionDir, '.claude-projects', CLAUDE_CODE_PROJECTS_DIR);
  return (unlessGone(() => fs.readdirSync(dir)) ?? []).map((entry) => path.join(dir, entry));
}

function codexTranscripts(sessionDir: string): string[] {
  return (unlessGone(() => sessionCodexHomes(sessionDir)) ?? []).flatMap((home) => {
    const dir = path.join(home, 'sessions');
    return (unlessGone(() => fs.readdirSync(dir, { recursive: true, encoding: 'utf-8' })) ?? []).map((entry) =>
      path.join(dir, entry),
    );
  });
}

/** Where a provider records its lists. One that is not here records none this file can read. */
const RECORDS: Readonly<
  Record<string, { transcripts: (sessionDir: string) => string[]; listing: (file: string) => SkillListing | null }>
> = {
  claude: { transcripts: claudeTranscripts, listing: claudeListing },
  codex: { transcripts: codexTranscripts, listing: codexListing },
};

/**
 * The list of the newest session the group's own provider started since `sinceMs` and since the host's last start, or
 * null when there is none or its date can't be read: a group that fell back to another provider also holds that one's
 * lists. Every session records one, so sessions without any throw: the provider records it some other way now.
 */
export function newestSkillListing(
  dataDir: string,
  group: Pick<ListedGroup, 'id' | 'provider' | 'hostStartedMs'>,
  sinceMs = 0,
): SkillListing | null {
  const records = RECORDS[group.provider];
  if (!records) return null;
  const groupDir = path.join(dataDir, 'v2-sessions', group.id);
  const since = Math.max(sinceMs, group.hostStartedMs);
  let read = 0;
  let listed = false;
  let newest: SkillListing | null = null;
  for (const session of unlessGone(() => fs.readdirSync(groupDir)) ?? []) {
    if (!session.startsWith('sess-')) continue;
    for (const file of records.transcripts(path.join(groupDir, session))) {
      if (!file.endsWith('.jsonl')) continue;
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile() || !(stat.birthtimeMs >= since)) continue;
      const listing = unlessGone(() => readRecord(records.listing, file));
      if (fs.existsSync(file)) read += 1;
      if (listing === null) continue;
      listed = true;
      // Codex sessions are copied between account homes, so a file can be newer than the list in it.
      const at = Date.parse(listing.at);
      if (at >= since && (newest === null || at > Date.parse(newest.at))) newest = listing;
    }
  }
  if (read > 0 && !listed) throw new UnknownListingFormat(`no skill list in ${read} transcripts`);
  return newest;
}

/** A record whose fields are not the shapes read here is an unknown format, not a crash. */
function readRecord(listing: (file: string) => SkillListing | null, file: string): SkillListing | null {
  try {
    return listing(file);
  } catch (error) {
    if (error instanceof TypeError) throw new UnknownListingFormat(`${file}: ${error.message}`, { cause: error });
    throw error;
  }
}

export function listedGroups(dataDir: string): ListedGroup[] {
  const db = new Database(path.join(dataDir, 'v2.db'), { readonly: true });
  try {
    // An install that has not run its migrations yet has no groups.
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_groups'").get()) return [];
    const { started } = db.prepare('SELECT MAX(started_at) AS started FROM host_instances').get() as {
      started: string | null;
    };
    const rows = db
      .prepare(
        `SELECT g.id, g.folder, g.workgroup_id AS workgroupId, w.exclude_plugins AS inherited
           FROM agent_groups g LEFT JOIN workgroups w ON w.id = g.workgroup_id ORDER BY g.folder`,
      )
      .all() as { id: string; folder: string; workgroupId: string | null; inherited: string | null }[];
    return rows.map(({ inherited, ...group }) => {
      const config = readContainerConfig(group.folder);
      return {
        ...group,
        excludePlugins: effectiveExcludePlugins(JSON.parse(inherited ?? '[]') as string[], config.excludePlugins),
        provider: resolveProviderName(null, config.provider),
        hostStartedMs: started === null ? Infinity : Date.parse(started),
      };
    });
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

/**
 * One line per group the plugin reaches: what its list holds with this plugin's entries, against its provider's cap.
 * Groups with no list to measure share the last line.
 */
export function pluginListImpact(
  plugin: string,
  sources: readonly PluginEntries[],
  policy: PluginPolicy,
  groups: readonly (ListedGroup & { listing: SkillListing | null })[],
  /** Entries a recorded list still shows that these take the place of. */
  replaced: readonly ListedSkill[] = [],
): string[] {
  const names = new Set([...sources.flatMap(({ entries }) => entries), ...replaced].map((entry) => entry.name));
  const unmeasured: string[] = [];
  const lines = groups.flatMap((group) => {
    const excluded = splitExcludedPlugins(group.excludePlugins);
    const reaching = sources.filter(({ source }) => !isExcludedPluginPath(source, excluded));
    if (!pluginAllowedForWorkgroup(plugin, group.workgroupId, policy.plugins)) return [];
    if (reaching.length === 0) return [];
    if (group.listing === null) {
      unmeasured.push(`${group.folder} (${group.provider})`);
      return [];
    }
    const added = listChars(reaching.flatMap(({ entries }) => entries));
    const { chars, cap, skills } = group.listing;
    const already = listChars(skills.filter((s) => names.has(s.name)));
    const total = chars - already + added;
    const lost = lostTexts(group.listing).filter((name) => !names.has(name)).length;
    const over = total > cap || lost > 0;
    return [
      `${over ? 'WARNING ' : ''}${group.folder}: at least ${total} of ${cap} characters` +
        (lost > 0 ? `, and ${lost} other skills already lost their text` : ''),
    ];
  });
  return unmeasured.length === 0
    ? lines
    : [...lines, `not measured, no list of their own provider since the host last started: ${unmeasured.join(', ')}`];
}
