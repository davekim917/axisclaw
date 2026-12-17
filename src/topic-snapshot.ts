/**
 * Topic checkouts for the nightly git safety net (scripts/git-safety.sh).
 *
 * Every topic checkout and the repository behind it sit under data/, bind-mounted read-write into agent
 * containers, so their Git config can change between any two Git processes the host runs there. Until that Git
 * runs sandboxed, this module runs no Git at all: it lists every checkout the patterns match and names each in the
 * manifest as not snapshotted, and still reports what it cannot list.
 */
import fs from 'fs';
import path from 'path';

type Admission = { kind: 'unreadable'; checkout: string; reason: string };

/** A path proved to lie outside data/. Every file this module creates is named by one. */
type HostOwnedPath = string & { readonly hostOwned: unique symbol };

export interface TopicSnapshotOptions {
  dataRoot: string;
  outDir: string;
  manifestPath: string;
  patterns: readonly string[];
  timeoutMs: number;
  maxUntrackedBytes: number;
}

export interface TopicSnapshotResult {
  captured: number;
  bundled: number;
  unreadable: Admission[];
  failures: string[];
}

function isWithin(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** The real location of `p`, resolved through its nearest existing ancestor, so a symlinked parent cannot hide data/. */
function realLocation(p: string): string {
  const resolved = path.resolve(p);
  let existing = resolved;
  while (!fs.existsSync(existing)) existing = path.dirname(existing);
  return path.join(fs.realpathSync(existing), path.relative(existing, resolved));
}

function hostOwned(dataRoot: string, p: string): HostOwnedPath {
  if (isWithin(dataRoot, realLocation(p))) throw new Error(`refusing to write under ${dataRoot}: ${p}`);
  return path.resolve(p) as HostOwnedPath;
}

/** `raw` as a string only when it round-trips byte-exact; the decoder alone drops a leading BOM. */
function decodeName(raw: Buffer): string | null {
  let name: string;
  try {
    name = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch {
    return null;
  }
  return Buffer.from(name).equals(raw) ? name : null;
}

/**
 * The paths `pattern` matches, by its own directory walk: `fs.globSync` skips a directory it cannot read, so an
 * unreadable topic would vanish from the run. Only ENOENT is absence, and past the first wildcard, where a
 * container chose the names, a symlink is listed rather than followed.
 */
function expand(pattern: string): { checkouts: string[]; unreadable: Admission[]; failures: string[] } {
  const isGlob = (segment: string): boolean => /[*?[]/.test(segment);
  const [rootSegment, ...segments] = path.resolve(pattern).split(path.sep);
  const unreadable: Admission[] = [];
  const failures: string[] = [];
  const failed = (where: string, err: unknown): void => {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') failures.push(`${where}: ${(err as Error).message}`);
  };
  let level = [rootSegment || path.sep];
  let untrusted = false;
  for (const [index, segment] of segments.entries()) {
    const wildcard = isGlob(segment);
    untrusted ||= wildcard;
    const last = index === segments.length - 1;
    const next: string[] = [];
    for (const dir of level) {
      let names = [segment];
      if (wildcard) {
        try {
          names = [];
          for (const raw of fs.readdirSync(dir, { encoding: 'buffer' })) {
            const name = decodeName(raw);
            if (name === null) {
              const shown = path.join(dir, raw.toString());
              unreadable.push({ kind: 'unreadable', checkout: shown, reason: 'its name is not byte-exact UTF-8' });
            } else if (path.matchesGlob(name, segment)) {
              names.push(name);
            }
          }
        } catch (err) {
          failed(dir, err);
          continue;
        }
      }
      for (const name of names) {
        const candidate = path.join(dir, name);
        let stat: fs.Stats;
        try {
          stat = untrusted ? fs.lstatSync(candidate) : fs.statSync(candidate);
        } catch (err) {
          failed(candidate, err);
          continue;
        }
        if (last) next.push(candidate);
        else if (stat.isSymbolicLink())
          unreadable.push({ kind: 'unreadable', checkout: candidate, reason: 'a symlink' });
        else if (stat.isDirectory()) next.push(candidate);
      }
    }
    level = next;
  }
  return { checkouts: level, unreadable, failures };
}

export async function snapshotTopics(options: TopicSnapshotOptions): Promise<TopicSnapshotResult> {
  const dataRoot = fs.realpathSync(options.dataRoot);
  hostOwned(dataRoot, options.outDir);
  const manifest = hostOwned(dataRoot, options.manifestPath);
  const say = (line: string): void => fs.appendFileSync(manifest, `${line}\n`);

  if (options.patterns.length === 0) throw new Error('no topic checkout patterns');
  const result: TopicSnapshotResult = { captured: 0, bundled: 0, unreadable: [], failures: [] };
  const found = new Set<string>();
  for (const pattern of options.patterns) {
    const expanded = expand(pattern);
    for (const checkout of expanded.checkouts) found.add(checkout);
    result.unreadable.push(...expanded.unreadable);
    result.failures.push(...expanded.failures);
    if (expanded.checkouts.length + expanded.unreadable.length + expanded.failures.length === 0) {
      result.failures.push(`pattern ${pattern}: matched nothing`);
    }
  }
  for (const checkout of [...found].sort()) {
    say(`${checkout}: WARN not snapshotted; host Git does not run in agent-writable topic checkouts`);
  }

  if (result.unreadable.length > 0) {
    say(`topic checkouts that cannot be listed (not snapshotted): ${result.unreadable.length}`);
    for (const entry of result.unreadable) say(`  ${JSON.stringify(entry.checkout)}: ${entry.reason}`);
  }
  return Promise.resolve(result);
}
