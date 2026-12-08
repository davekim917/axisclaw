import { spawnSync, type SpawnSyncReturns } from 'node:child_process';

const CITED_FILE_LINE_RE = /([\w./-]+\.\w+|(?:[\w.-]+\/)+[\w-]+):(\d+)(?:-(\d+))?/g;
const AT_SHA_RE = /^at\s+([0-9a-f]{7,40})\b/;
const PIN_CHAIN_LINK_RE = /^`?(?:(?:[\w./-]+\.\w+|(?:[\w.-]+\/)+[\w-]+)?:\d+(?:-\d+)?|#\d+)`?/;
const PIN_CHAIN_JOIN_RE = /^\s*(?:,|and)\s*/;
const CONTINUATION_RE = /^`?:(\d+)(?:-(\d+))?`?/;

export interface FileLineCitation {
  file: string;
  span: string;
  startLine: number;
  endLine: number;
  index: number;
  end: number;
  pinnedSha: string | null;
}

export interface CitationRun {
  links: FileLineCitation[];
  end: number;
  pinnedSha: string | null;
}

function chainEnd(text: string, pos: number): number {
  let i = text[pos] === '`' ? pos + 1 : pos;
  for (;;) {
    const join = PIN_CHAIN_JOIN_RE.exec(text.slice(i));
    if (!join) break;
    const afterJoin = i + join[0].length;
    const link = PIN_CHAIN_LINK_RE.exec(text.slice(afterJoin));
    if (!link) break;
    i = afterJoin + link[0].length;
  }
  return i;
}

function pinningShaAfter(text: string, pos: number): string | null {
  const rest = text.slice(chainEnd(text, pos)).replace(/^\s*/, '');
  return AT_SHA_RE.exec(rest)?.[1] ?? null;
}

export function fileLineCitations(text: string): FileLineCitation[] {
  const citations: FileLineCitation[] = [];
  for (const m of text.matchAll(CITED_FILE_LINE_RE)) {
    const [whole, file, startStr, endStr] = m;
    const index = m.index ?? 0;
    citations.push({
      file,
      span: endStr ? `${startStr}-${endStr}` : startStr,
      startLine: Number(startStr),
      endLine: Number(endStr ?? startStr),
      index,
      end: index + whole.length,
      pinnedSha: pinningShaAfter(text, index + whole.length),
    });
  }
  return citations;
}

export function citationRuns(text: string): CitationRun[] {
  const runs: CitationRun[] = [];
  let consumedTo = 0;
  for (const head of fileLineCitations(text)) {
    if (head.index < consumedTo) continue;
    const links: FileLineCitation[] = [head];
    let file = head.file;
    let i = text[head.end] === '`' ? head.end + 1 : head.end;
    for (;;) {
      const join = PIN_CHAIN_JOIN_RE.exec(text.slice(i));
      if (!join) break;
      const at = i + join[0].length;
      const link = PIN_CHAIN_LINK_RE.exec(text.slice(at));
      if (!link) break;
      const continuation = CONTINUATION_RE.exec(link[0]);
      const own = fileLineCitations(link[0])[0];
      if (continuation) {
        const [, s, e] = continuation;
        links.push({
          file,
          span: e ? `${s}-${e}` : s,
          startLine: Number(s),
          endLine: Number(e ?? s),
          index: at,
          end: at + link[0].length,
          pinnedSha: head.pinnedSha,
        });
      } else if (own) {
        file = own.file;
        links.push({ ...own, index: at + own.index, end: at + own.end, pinnedSha: head.pinnedSha });
      }
      i = at + link[0].length;
    }
    consumedTo = i;
    runs.push({ links, end: i, pinnedSha: head.pinnedSha });
  }
  return runs;
}

function countLines(content: string): number {
  if (content === '') return 0;
  return (content.endsWith('\n') ? content.slice(0, -1) : content).split('\n').length;
}

export function gitRead(root: string, args: string[]): string | null {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return result.status === 0 ? result.stdout : null;
}

/** A quote or control character would make git's one-line `pathspec '<path>'` message ambiguous to read back. */
function unparseableInGitMessages(filePath: string): boolean {
  return [...filePath].some((char) => char === "'" || char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f);
}

/** Git's messages are matched below, so they must not be translated. */
function cLocale(): NodeJS.ProcessEnv {
  return { ...process.env, LC_ALL: 'C' };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const NO_REPOSITORY = 'fatal: not a git repository (or any of the parent directories): .git\n';

/**
 * Git's whole stderr, under LC_ALL=C and exit 128, when `asked` is simply not there: no repository at all, or the
 * path we asked about lies outside this one. Matched against the entire output and built from our own path, so a
 * diagnostic that merely quotes the phrase never counts as absence.
 */
function absenceFatal(result: SpawnSyncReturns<string | Buffer>, asked: string, form: 'ls-files' | 'cat-file'): boolean {
  if (result.status !== 128) return false;
  const stderr = String(result.stderr ?? '');
  if (stderr === NO_REPOSITORY) return true;
  const quoted = `'${escapeRegExp(asked)}' is outside repository at '[^'\\n]*'`;
  const line = form === 'ls-files' ? `fatal: ${escapeRegExp(asked)}: ${quoted}` : `fatal: ${quoted}`;
  return new RegExp(`^${line}\\n$`).test(stderr);
}

/**
 * One repository's answers for a batch of citation checks, in a few git processes however many citations ask: every
 * path named by `prefetchTracked` goes to one `ls-files --error-unmatch`, which names each one it cannot match, and
 * every object named by `prefetch` comes back from one `cat-file --batch -Z`. Git decides each answer; nothing here
 * reimplements pathspec or object semantics, and anything the batch cannot settle is asked again on its own. Any
 * stderr other than git's exact report of absence is an error and throws with git's text. Built per check run: it
 * does not see index or ref changes made after it read them.
 */
export class GitObjects {
  private readonly trackedPaths = new Map<string, boolean>();
  private readonly objects = new Map<string, { type: string; content: Buffer } | null>();
  private shallow?: boolean;

  constructor(readonly root: string) {}

  private failure(command: string, result: SpawnSyncReturns<string | Buffer>): Error {
    const stderr = String(result.stderr ?? '').trim();
    return new Error(`git ${command} failed in ${this.root}: ${stderr || result.error?.message || `exit ${result.status}`}`);
  }

  private git(args: string[], input?: string): SpawnSyncReturns<Buffer> {
    return spawnSync('git', args, { cwd: this.root, env: cLocale(), input, maxBuffer: 512 * 1024 * 1024 });
  }

  /** The paths `ls-files --error-unmatch` reported unmatched, or null when its stderr holds anything else. */
  private unmatchedPaths(stderr: string, asked: readonly string[]): Set<string> | null {
    const unmatched = new Set<string>();
    for (const line of stderr.split('\n')) {
      if (line === '' || line === "Did you forget to 'git add'?") continue;
      const match = /^error: pathspec '([^\n]*)' did not match any file\(s\) known to git$/.exec(line);
      if (!match || !asked.includes(match[1])) return null;
      unmatched.add(match[1]);
    }
    return unmatched;
  }

  prefetchTracked(filePaths: Iterable<string>): void {
    const pending = [...new Set(filePaths)].filter((filePath) => !this.trackedPaths.has(filePath));
    const batchable: string[] = [];
    for (const filePath of pending) {
      if (unparseableInGitMessages(filePath)) this.trackedPaths.set(filePath, this.trackedAlone(filePath));
      else batchable.push(filePath);
    }
    for (let start = 0; start < batchable.length; start += 200) {
      const chunk = batchable.slice(start, start + 200);
      const result = this.git(['--literal-pathspecs', 'ls-files', '--error-unmatch', '--', ...chunk]);
      const stderr = result.stderr.toString('utf8');
      const unmatched = result.error ? null : this.unmatchedPaths(stderr, chunk);
      const settled =
        unmatched !== null &&
        ((result.status === 0 && unmatched.size === 0 && stderr === '') || (result.status === 1 && unmatched.size > 0));
      for (const filePath of chunk)
        this.trackedPaths.set(filePath, settled ? !unmatched.has(filePath) : this.trackedAlone(filePath));
    }
  }

  /** One path on its own: tracked, not tracked, or a git failure that throws. */
  private trackedAlone(filePath: string): boolean {
    const result = this.git(['--literal-pathspecs', 'ls-files', '--error-unmatch', '--', filePath]);
    const stderr = result.stderr.toString('utf8');
    if (!result.error && result.status === 0 && stderr === '') return true;
    if (!result.error && result.status === 1 && this.unmatchedPaths(stderr, [filePath])?.has(filePath)) return false;
    if (absenceFatal(result, filePath, 'ls-files')) return false;
    throw this.failure('ls-files', result);
  }

  prefetch(specs: Iterable<string>): void {
    const pending = [...new Set(specs)].filter((spec) => !this.objects.has(spec) && !spec.includes('\0'));
    if (pending.length === 0) return;
    const result = this.catFile(pending);
    if (result.status === 0 && !result.error && result.stderr.length === 0) {
      this.readBatch(pending, result.stdout);
      return;
    }
    for (const spec of pending) {
      const alone = this.catFile([spec]);
      if (alone.status === 0 && !alone.error && alone.stderr.length === 0) this.readBatch([spec], alone.stdout);
      else if (absenceFatal(alone, spec.slice(spec.indexOf(':') + 1), 'cat-file')) this.objects.set(spec, null);
      else throw this.failure('cat-file --batch', alone);
    }
  }

  private catFile(specs: string[]): SpawnSyncReturns<Buffer> {
    return this.git(['cat-file', '--batch', '-Z'], specs.map((spec) => `${spec}\0`).join(''));
  }

  private readBatch(specs: string[], out: Buffer): void {
    let pos = 0;
    for (const spec of specs) {
      const end = out.indexOf(0, pos);
      if (end === -1) throw new Error(`git cat-file --batch ended early in ${this.root} at ${spec}`);
      const header = out.subarray(pos, end).toString('utf8');
      pos = end + 1;
      const record = /^[0-9a-f]+ (\w+) (\d+)$/.exec(header);
      if (record) {
        const size = Number(record[2]);
        this.objects.set(spec, { type: record[1], content: out.subarray(pos, pos + size) });
        pos += size + 1;
      } else if (header === `${spec} missing` || header === `${spec} ambiguous`) {
        this.objects.set(spec, null);
      } else {
        throw new Error(`git cat-file --batch answered ${JSON.stringify(header)} for ${spec} in ${this.root}`);
      }
    }
  }

  object(spec: string): Buffer | null {
    if (!this.objects.has(spec)) this.prefetch([spec]);
    return this.objects.get(spec)?.content ?? null;
  }

  /** As `git --literal-pathspecs ls-files --error-unmatch -- <path>` answers it. */
  tracked(filePath: string): boolean {
    if (!this.trackedPaths.has(filePath)) this.prefetchTracked([filePath]);
    return this.trackedPaths.get(filePath)!;
  }

  pathExists(filePath: string, rev?: string): boolean {
    return rev === undefined ? this.tracked(filePath) : this.object(`${rev}:${filePath}`) !== null;
  }

  commitResolvable(sha: string): boolean {
    return this.object(`${sha}^{commit}`) !== null;
  }

  isShallow(): boolean {
    if (this.shallow === undefined) {
      const result = this.git(['rev-parse', '--is-shallow-repository']);
      if (result.error || result.status !== 0 || result.stderr.length > 0) throw this.failure('rev-parse', result);
      this.shallow = result.stdout.toString('utf8').trim() === 'true';
    }
    return this.shallow;
  }

  /** As `git show [<rev>]:<path>` counts it. A blob is its own text; git itself renders anything else. */
  lineCount(filePath: string, rev?: string): number | null {
    const spec = `${rev ?? ''}:${filePath}`;
    this.object(spec);
    const found = this.objects.get(spec);
    if (!found) return null;
    if (found.type === 'blob') return countLines(found.content.toString('utf8'));
    const shown = this.git(['show', spec]);
    if (shown.error || shown.status !== 0 || shown.stderr.length > 0) throw this.failure('show', shown);
    return countLines(shown.stdout.toString('utf8'));
  }
}

/** The objects `checkLineCitation` reads for one citation, for `GitObjects.prefetch`. */
export function citationObjectSpecs(citation: Pick<FileLineCitation, 'file' | 'pinnedSha'>): string[] {
  return citation.pinnedSha
    ? [`${citation.pinnedSha}^{commit}`, `${citation.pinnedSha}:${citation.file}`]
    : [`:${citation.file}`];
}

export function gitCommitResolvable(root: string, sha: string): boolean {
  return new GitObjects(root).commitResolvable(sha);
}

export function gitIsShallowRepo(root: string): boolean {
  return new GitObjects(root).isShallow();
}

export type LineCitationCheck = { ok: true } | { ok: false; problem: string } | { ok: 'skipped'; reason: string };

export function checkLineCitation(
  repo: string | GitObjects,
  citation: Pick<FileLineCitation, 'file' | 'span' | 'startLine' | 'endLine' | 'pinnedSha'>,
  label = `\`${citation.file}:${citation.span}\``,
): LineCitationCheck {
  const git = typeof repo === 'string' ? new GitObjects(repo) : repo;
  const { file, startLine, endLine, pinnedSha } = citation;
  if (startLine < 1 || startLine > endLine)
    return { ok: false, problem: `cites ${label}, which is not a line range (lines start at 1 and run forward)` };
  if (pinnedSha) {
    if (!git.commitResolvable(pinnedSha)) {
      if (git.isShallow())
        return { ok: 'skipped', reason: `${label} at ${pinnedSha}: not resolvable in this shallow clone` };
      return {
        ok: false,
        problem: `cites ${label} at ${pinnedSha}, but ${pinnedSha} does not resolve to a commit here`,
      };
    }
    if (!git.pathExists(file, pinnedSha))
      return { ok: false, problem: `cites ${label} at ${pinnedSha}, but ${file} does not exist at ${pinnedSha}` };
    const lineCount = git.lineCount(file, pinnedSha);
    if (lineCount === null || lineCount < endLine)
      return {
        ok: false,
        problem: `cites ${label} at ${pinnedSha}, but ${file} has only ${lineCount ?? 0} lines at ${pinnedSha}`,
      };
    return { ok: true };
  }
  if (!git.pathExists(file)) return { ok: false, problem: `cites ${label}, but ${file} does not exist` };
  const lineCount = git.lineCount(file);
  if (lineCount === null || lineCount < endLine)
    return { ok: false, problem: `cites ${label}, but ${file} has only ${lineCount ?? 0} lines` };
  return { ok: true };
}
