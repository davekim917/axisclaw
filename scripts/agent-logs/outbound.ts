#!/usr/bin/env tsx
/**
 * The outbound step for agent-logs: the only way text derived from the private log repository leaves it (a post,
 * a public tool's docs, the public export). It takes entries, either by id from a local checkout of the log
 * repository or as rewritten entry files, runs the public-tier gate on every one, and writes them to a fresh
 * output folder only when every one passes. It never rewrites text and never writes into the log repository or
 * the entries folder: a held entry is rewritten in words by whoever is publishing, as a new entry file, and run
 * through again. The output is the scrubbed form for one use, not a second copy of the log.
 *
 *   outbound.ts --out <new dir> --log-repo <checkout> --ids <id>[,<id>...]
 *   outbound.ts --out <new dir> --entries <dir of entry files>
 *
 * Prints {"passed": [...], "held": [{entry, field, rule}]}. Exit 0 when everything passed and was written, 2 when
 * anything is held (nothing written), 1 when the gate cannot run.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { DATA_DIR, REPO_ROOT } from '../../src/config.js';
import { loadPublicNames } from '../public-export/gate.js';
import { entryId, gateEntries, parseEntry, renderEntry, type Entry, type GateFinding, type ScanSources } from './gate.js';
import { parseMonthFile, VOCABULARY_FILE } from './publish.js';

const MONTH_FILE = /^\d{4}-\d{2}\.md$/;
const ENTRY_FILE = /^[a-z0-9][a-z0-9-]{0,120}\.md$/;

/** The named entries from a checkout's month files, each named `<id>.md`; an id that is missing, ambiguous or in the first shape throws. */
export function loadFromLogRepo(checkout: string, ids: string[]): Entry[] {
  const blocks = fs
    .readdirSync(checkout)
    .filter((name) => MONTH_FILE.test(name))
    .flatMap((month) => parseMonthFile(month, fs.readFileSync(path.join(checkout, month), 'utf8')));
  return ids.map((id) => {
    const matches = blocks.filter((block) => block.id === id);
    if (matches.length !== 1) throw new Error(`${id}: ${matches.length === 0 ? 'no such entry' : 'several entries share this id'}`);
    const entry = matches[0].entry;
    if (!entry) throw new Error(`${id}: a first-shape entry, which the gate cannot read; re-file it first`);
    return { ...entry, name: `${id}.md` };
  });
}

/**
 * Entry files from a folder of rewritten drafts. Anything that is not exactly the entry template, or not an entry
 * file at all (another name, a link, a folder), is held as `format`, so a release is never quietly partial.
 */
export function loadFromEntryFiles(dir: string): { entries: Entry[]; held: GateFinding[] } {
  const entries: Entry[] = [];
  const held: GateFinding[] = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const file = path.join(dir, name);
    if (!ENTRY_FILE.test(name) || !fs.lstatSync(file).isFile()) {
      held.push({ entry: name, rule: 'format' });
      continue;
    }
    const entry = parseEntry(name, fs.readFileSync(file, 'utf8'));
    if (entry) entries.push(entry);
    else held.push({ entry: name, rule: 'format' });
  }
  return { entries, held };
}

export interface OutboundResult {
  passed: string[];
  held: GateFinding[];
}

/**
 * Gates every entry on the public tier and, only when none is held, writes them all to `outDir`, which must not
 * exist yet: staged beside it and renamed into place, so a failure leaves no partial release. A Replaces line is
 * dropped first, since its ids are private titles and mean nothing outside the log.
 */
export function releaseOutbound(entries: Entry[], held: GateFinding[], sources: ScanSources, outDir: string): OutboundResult {
  if (entries.length === 0 && held.length === 0) throw new Error('no entries to release');
  const released = entries.map((entry) => ({ ...entry, replaces: [] }));
  const ids = released.map((entry) => entryId(entry.date, entry.title));
  if (new Set(ids).size !== ids.length) throw new Error('two entries share an id');
  const findings = [...held, ...(released.length > 0 ? gateEntries(released, sources) : [])];
  if (findings.length > 0) return { passed: [], held: findings };
  if (fs.existsSync(outDir)) throw new Error('the output folder already exists');
  const stage = fs.mkdtempSync(path.join(path.dirname(outDir), `.${path.basename(outDir)}-`));
  try {
    released.forEach((entry, index) => fs.writeFileSync(path.join(stage, `${ids[index]}.md`), renderEntry(entry), { flag: 'wx' }));
    fs.renameSync(stage, outDir);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
  return { passed: ids, held: [] };
}

function within(child: string, parent: string): boolean {
  const relative = path.relative(fs.realpathSync(parent), child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function argValue(argv: string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
}

export function main(argv = process.argv.slice(2)): number {
  try {
    const out = argValue(argv, '--out');
    const checkout = argValue(argv, '--log-repo');
    const ids = argValue(argv, '--ids');
    const entriesDir = argValue(argv, '--entries');
    if (!out || (checkout ? !ids || entriesDir : !entriesDir)) {
      throw new Error('usage: outbound.ts --out <new dir> (--log-repo <checkout> --ids <id,...> | --entries <dir>)');
    }
    const outDir = path.join(fs.realpathSync(path.dirname(path.resolve(out))), path.basename(out));
    for (const source of [checkout, entriesDir]) {
      if (source && within(outDir, source)) throw new Error('the output folder must be outside the entries it reads');
    }
    const loaded = checkout
      ? { entries: loadFromLogRepo(checkout, ids!.split(',').filter(Boolean)), held: [] }
      : loadFromEntryFiles(entriesDir!);
    const result = releaseOutbound(
      loaded.entries,
      loaded.held,
      {
        installRoot: REPO_ROOT,
        dbPath: path.join(REPO_ROOT, 'data', 'v2.db'),
        identifiersPath: path.join(REPO_ROOT, '.nanoclaw', 'public-boundary-identifiers'),
        publicNames: loadPublicNames(path.join(REPO_ROOT, '.nanoclaw', 'public-export-public-names.txt')),
        vocabulary: loadPublicNames(VOCABULARY_FILE),
        scratchDir: path.join(DATA_DIR, 'agent-logs', 'scratch'),
      },
      outDir,
    );
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return result.held.length > 0 ? 2 : 0;
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: any failure exits 1 and writes nothing further
  } catch (error) {
    process.stderr.write(`agent-logs outbound failed: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main();
}
