import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { allowSubprocess, enforceHermeticity } from './test-hermeticity.js';
import { snapshotTopics, type TopicSnapshotOptions } from './topic-snapshot.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'user.email=t@example.com',
      '-c',
      'user.name=t',
      '-c',
      'init.defaultBranch=main',
      '-c',
      'protocol.file.allow=always',
      // A commit otherwise starts auto-maintenance, which newer git detaches: it can still be writing under .git when
      // a test fingerprints the tree.
      '-c',
      'maintenance.auto=false',
      '-c',
      'gc.auto=0',
      ...args,
    ],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
}

/** Every entry under `dir` with the attributes any write would change. */
function fingerprint(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (current: string): void => {
    for (const name of fs.readdirSync(current)) {
      const full = path.join(current, name);
      const stat = fs.lstatSync(full);
      out.set(path.relative(dir, full), `${stat.mode}:${stat.size}:${stat.mtimeMs}:${stat.ino}`);
      if (stat.isDirectory()) walk(full);
    }
  };
  walk(dir);
  return out;
}

let root: string;
let data: string;
let topics: string;
let remote: string;
let options: TopicSnapshotOptions;

function topic(name: string, repo = 'app'): string {
  const dir = path.join(topics, 'wg', name, 'worktrees', repo);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  return dir;
}

function manifest(): string {
  return fs.existsSync(options.manifestPath) ? fs.readFileSync(options.manifestPath, 'utf8') : '';
}

beforeEach(() => {
  enforceHermeticity();
  allowSubprocess(['git', 'tar', 'mkfifo']);
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'topic-snapshot-test-')));
  // The install's own checkout encloses data/, as on the host.
  git(root, 'init', '-q');
  fs.writeFileSync(path.join(root, '.gitignore'), 'data/\nout/\n');
  data = path.join(root, 'data');
  topics = path.join(data, 'v2-topics');
  fs.mkdirSync(topics, { recursive: true });
  fs.mkdirSync(path.join(root, 'out'));
  remote = path.join(root, 'remote.git');
  git(root, 'init', '-q', '--bare', remote);
  const seed = path.join(root, 'seed');
  git(root, 'init', '-q', seed);
  fs.writeFileSync(path.join(seed, 'app.txt'), 'base\n');
  git(seed, 'add', 'app.txt');
  git(seed, 'commit', '-qm', 'base');
  fs.appendFileSync(path.join(seed, 'app.txt'), 'second\n');
  git(seed, 'commit', '-qam', 'second');
  git(seed, 'push', '-q', remote, 'HEAD:refs/heads/main');
  options = {
    dataRoot: data,
    outDir: path.join(root, 'out', 'topics'),
    manifestPath: path.join(root, 'out', 'MANIFEST.txt'),
    patterns: [path.join(topics, '*', '*', 'worktrees', '*')],
    timeoutMs: 30_000,
    maxUntrackedBytes: 1000,
  };
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('snapshotTopics', () => {
  it('names every matched checkout as not snapshotted and writes nothing under data/, whatever its layout or state', async () => {
    const clone = topic('topic-clone');
    git(root, 'clone', '-q', remote, clone);
    fs.appendFileSync(path.join(clone, 'app.txt'), 'uncommitted\n');
    const store = path.join(data, 'repositories', 'wg', 'store');
    fs.mkdirSync(path.dirname(store), { recursive: true });
    git(root, 'clone', '-q', remote, store);
    const linked = topic('topic-linked', 'store');
    git(store, 'worktree', 'add', '-q', '-b', 'topic-linked', linked);
    fs.appendFileSync(path.join(linked, 'app.txt'), 'linked edit\n');
    git(linked, 'commit', '-qam', 'unpushed');
    const before = fingerprint(data);

    const result = await snapshotTopics(options);

    expect(result).toMatchObject({ captured: 0, bundled: 0, failures: [] });
    expect(fingerprint(data)).toEqual(before);
    for (const checkout of [clone, linked]) {
      expect(manifest()).toContain(
        `${checkout}: WARN not snapshotted; host Git does not run in agent-writable topic checkouts`,
      );
    }
    expect(fs.existsSync(options.outDir)).toBe(false);
  });

  it('lists a topic entry whose name is not byte-exact UTF-8 instead of reading it as absent', async () => {
    const odd = path.join(topics, 'wg', 'topic-odd', 'worktrees');
    fs.mkdirSync(odd, { recursive: true });
    fs.mkdirSync(Buffer.concat([Buffer.from(`${odd}/`), Buffer.from([0x61, 0xff])]));
    fs.mkdirSync(Buffer.concat([Buffer.from(`${odd}/`), Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('app')]));

    const result = await snapshotTopics(options);

    expect(result.unreadable.filter((entry) => entry.reason === 'its name is not byte-exact UTF-8')).toHaveLength(2);
  });

  it('reports a topic it cannot list or stat, a symlinked topic dir and a pattern matching nothing; never skips them', async () => {
    const good = topic('topic-ok');
    git(root, 'clone', '-q', remote, good);
    fs.appendFileSync(path.join(good, 'app.txt'), 'edit\n');
    const unlistable = path.dirname(topic('topic-locked'));
    const unsearchable = path.dirname(topic('topic-blind'));
    fs.mkdirSync(path.join(unsearchable, 'app'));
    const outside = path.join(root, 'outside-topic');
    fs.mkdirSync(path.join(outside, 'worktrees'), { recursive: true });
    const linked = path.join(topics, 'wg', 'topic-link');
    fs.symlinkSync(outside, linked);
    fs.chmodSync(unlistable, 0o000);
    fs.chmodSync(unsearchable, 0o644);
    let result: Awaited<ReturnType<typeof snapshotTopics>>;
    try {
      result = await snapshotTopics({ ...options, patterns: [...options.patterns, path.join(root, 'nowhere', '*')] });
    } finally {
      fs.chmodSync(unlistable, 0o755);
      fs.chmodSync(unsearchable, 0o755);
    }

    expect(result.captured).toBe(0);
    expect(manifest()).toContain(`${good}: WARN not snapshotted`);
    expect(result.failures).toHaveLength(3);
    expect(result.failures).toEqual(
      expect.arrayContaining([
        expect.stringContaining(`${unlistable}: EACCES`),
        expect.stringContaining(`${path.join(unsearchable, 'app')}: EACCES`),
        `pattern ${path.join(root, 'nowhere', '*')}: matched nothing`,
      ]),
    );
    expect(result.unreadable).toEqual([{ kind: 'unreadable', checkout: linked, reason: 'a symlink' }]);
  });

  it('refuses an empty pattern list', async () => {
    await expect(snapshotTopics({ ...options, patterns: [] })).rejects.toThrow(/no topic checkout patterns/);
  });

  it('refuses an output location under data/', async () => {
    await expect(snapshotTopics({ ...options, outDir: path.join(data, 'out') })).rejects.toThrow(
      /refusing to write under/,
    );
  });
});
