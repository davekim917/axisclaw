import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./log.js', () => ({
  setLogScrubber: vi.fn(),
  isSurvivableIoError: vi.fn(() => false),
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

import {
  _setCodexPluginSnapshotDepsForTesting,
  CODEX_PLUGIN_SNAPSHOT_CONTAINER_ROOT,
  codexPluginRepoSignature,
  codexPluginSnapshotKey,
  codexPluginSnapshotMounts,
  FAILED_BUILD_BACKOFF_MS,
  lookupCodexPluginSnapshot,
  pruneCodexPluginSnapshots,
  requestCodexPluginSnapshotRefresh,
  SUPERSEDED_GRACE_MS,
  type SnapshotBuilderJob,
  type SnapshotBuildReport,
} from './codex-plugin-snapshots.js';
import { CONTAINER_IMAGE } from './config.js';
import { log } from './log.js';

const VERSION = '0.172.0';
const SPAWN = { imageRef: 'example-agent:latest', codexVersion: VERSION };

let scratch: string;
let store: string;
let pluginsDir: string;
let clock: number;
let mounted: string[] | null;
let jobs: SnapshotBuilderJob[];
let build: (job: SnapshotBuilderJob) => Promise<SnapshotBuildReport>;
let baseVersion: string | null;
let builderId: string;

/** What the builder container leaves per repo: the cache `codex plugin add` wrote, history and all. */
function writeInstalledCache(job: SnapshotBuilderJob, repo: string): void {
  const versionDir = path.join(job.buildDir, 'out', repo, 'plugins', 'cache', `${repo}-market`, repo, '1.0.0');
  fs.mkdirSync(path.join(versionDir, '.codex-plugin'), { recursive: true });
  fs.writeFileSync(path.join(versionDir, '.codex-plugin', 'plugin.json'), JSON.stringify({ name: repo }));
  fs.mkdirSync(path.join(versionDir, '.git', 'objects'), { recursive: true });
  fs.writeFileSync(path.join(versionDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.mkdirSync(path.join(versionDir, 'vendor', 'lib'), { recursive: true });
  fs.writeFileSync(path.join(versionDir, 'vendor', 'lib', '.git'), 'gitdir: elsewhere\n');
}

const installEverything = async (job: SnapshotBuilderJob): Promise<SnapshotBuildReport> => {
  const report: SnapshotBuildReport = {};
  for (const { name } of job.repos) {
    writeInstalledCache(job, name);
    report[name] = { registered: [name], skipped: [], failed: [], errors: [] };
  }
  return report;
};

function addRepo(name: string, body = 'v1'): void {
  fs.mkdirSync(path.join(pluginsDir, name, '.codex-plugin'), { recursive: true });
  fs.writeFileSync(path.join(pluginsDir, name, 'README.md'), body);
}

const drain = () => requestCodexPluginSnapshotRefresh({ reason: 'test-drain', repos: [] });
const refresh = (repos: string[]) => requestCodexPluginSnapshotRefresh({ reason: 'test', repos });
const servedDir = (repo: string): string => {
  const found = lookupCodexPluginSnapshot(repo, VERSION);
  if (found.kind !== 'snapshot') throw new Error(`${repo}: expected a snapshot, got ${found.kind}`);
  return found.dir;
};

function treeOf(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      out.push(relPath);
      if (entry.isDirectory()) walk(path.join(dir, entry.name), relPath);
    }
  };
  walk(root, '');
  return out;
}

beforeEach(() => {
  vi.clearAllMocks();
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-plugin-snapshots-'));
  store = path.join(scratch, 'data', 'codex-plugin-snapshots');
  pluginsDir = path.join(scratch, 'plugins');
  fs.mkdirSync(pluginsDir, { recursive: true });
  clock = Date.now();
  mounted = [];
  jobs = [];
  build = installEverything;
  baseVersion = VERSION;
  builderId = 'runner-build-1';
  _setCodexPluginSnapshotDepsForTesting({
    root: store,
    pluginsDir,
    runBuilder: async (job) => {
      jobs.push(job);
      return build(job);
    },
    imageCodexVersion: async (imageRef) =>
      imageRef === CONTAINER_IMAGE ? baseVersion : imageRef.startsWith('group-agent') ? '0.171.0' : null,
    builderId: async () => builderId,
    runningMounts: async () => mounted,
    reapBuilders: async () => undefined,
    now: () => clock,
  });
});

afterEach(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe('codex plugin snapshot store', () => {
  it('serves a published build to its Codex version only, read-only, and skips a rebuild until the repo changes', async () => {
    addRepo('orchard');

    await refresh(['orchard']);

    const dir = servedDir('orchard');
    expect(path.dirname(dir)).toBe(path.join(store, 'orchard'));
    expect(fs.existsSync(path.join(dir, 'orchard-market', 'orchard', '1.0.0', '.codex-plugin', 'plugin.json'))).toBe(
      true,
    );
    expect(lookupCodexPluginSnapshot('orchard', '0.173.0')).toEqual({ kind: 'miss' });
    expect(codexPluginSnapshotMounts(['orchard'], SPAWN)).toEqual([
      { hostPath: dir, containerPath: `${CODEX_PLUGIN_SNAPSHOT_CONTAINER_ROOT}/orchard`, readonly: true },
    ]);
    expect(fs.readdirSync(path.join(store, '.build'))).toEqual([]);

    await refresh(['orchard']);
    expect(jobs).toHaveLength(1);

    addRepo('orchard', 'v2, longer');
    await refresh(['orchard']);
    expect(jobs).toHaveLength(2);
    expect(servedDir('orchard')).not.toBe(dir);
    expect(fs.existsSync(dir)).toBe(true);
  });

  it('builds with the history masked and publishes nothing named .git', async () => {
    addRepo('orchard');
    fs.mkdirSync(path.join(pluginsDir, 'orchard', '.git'));
    addRepo('pantry');

    await refresh(['orchard', 'pantry']);

    expect(jobs[0].repos).toEqual([
      { name: 'orchard', hostDir: path.join(pluginsDir, 'orchard'), maskGit: true },
      { name: 'pantry', hostDir: path.join(pluginsDir, 'pantry'), maskGit: false },
    ]);
    for (const repo of ['orchard', 'pantry']) {
      const tree = treeOf(servedDir(repo));
      expect(tree).toContain(`${repo}-market/${repo}/1.0.0/vendor/lib`);
      expect(tree.filter((rel) => rel.split('/').includes('.git'))).toEqual([]);
    }
  });

  it('keys a snapshot on the Codex version and the tree without its .git', async () => {
    addRepo('orchard');
    const before = await codexPluginRepoSignature(path.join(pluginsDir, 'orchard'));
    fs.mkdirSync(path.join(pluginsDir, 'orchard', '.git', 'refs'), { recursive: true });
    expect(await codexPluginRepoSignature(path.join(pluginsDir, 'orchard'))).toBe(before);
    // A file that comes and goes (an editor's swap file) leaves only its directory's mtime behind.
    fs.writeFileSync(path.join(pluginsDir, 'orchard', '.codex-plugin', 'scratch.swp'), 'x');
    fs.rmSync(path.join(pluginsDir, 'orchard', '.codex-plugin', 'scratch.swp'));
    expect(await codexPluginRepoSignature(path.join(pluginsDir, 'orchard'))).toBe(before);
    fs.writeFileSync(path.join(pluginsDir, 'orchard', '.gitignored-build-output'), 'x');
    const changed = await codexPluginRepoSignature(path.join(pluginsDir, 'orchard'));
    expect(changed).not.toBe(before);
    expect(codexPluginSnapshotKey(VERSION, builderId, changed)).not.toBe(
      codexPluginSnapshotKey('0.173.0', builderId, changed),
    );
    expect(codexPluginSnapshotKey(VERSION, builderId, changed)).not.toBe(
      codexPluginSnapshotKey(VERSION, 'runner-build-2', changed),
    );
  });

  it('never replaces a published key, and a failed build leaves the served snapshot as it was', async () => {
    addRepo('orchard');
    const key = codexPluginSnapshotKey(
      VERSION,
      builderId,
      await codexPluginRepoSignature(path.join(pluginsDir, 'orchard')),
    );
    const existing = path.join(store, 'orchard', key);
    fs.mkdirSync(existing, { recursive: true });
    fs.writeFileSync(path.join(existing, 'mounted-by-a-container'), 'keep');

    await refresh(['orchard']);

    expect(servedDir('orchard')).toBe(existing);
    expect(fs.readdirSync(existing)).toEqual(['mounted-by-a-container']);

    addRepo('orchard', 'v2, longer');
    build = async () => {
      throw new Error('builder exited 137');
    };
    await refresh(['orchard']);

    expect(jobs).toHaveLength(2);
    expect(servedDir('orchard')).toBe(existing);
    expect(fs.readdirSync(path.join(store, 'orchard')).filter((name) => /^[0-9a-f]{32}$/.test(name))).toEqual([key]);
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('not built'),
      expect.objectContaining({ repo: 'orchard', why: expect.stringContaining('builder exited 137') }),
    );
  });

  it('mounts nothing for an image without a Codex version label, and says so once per image', async () => {
    addRepo('orchard');
    await refresh(['orchard']);

    for (let i = 0; i < 2; i++) {
      expect(codexPluginSnapshotMounts(['orchard'], { imageRef: 'unlabeled-a', codexVersion: null })).toEqual([]);
    }
    expect(codexPluginSnapshotMounts(['orchard'], { imageRef: 'unlabeled-b', codexVersion: null })).toEqual([]);
    baseVersion = null;
    await refresh(['orchard']);

    const warned = vi
      .mocked(log.warn)
      .mock.calls.filter(([message]) => String(message).includes('nanoclaw.codexVersion'));
    expect(warned.map(([, meta]) => (meta as { imageRef: string }).imageRef)).toEqual([
      'unlabeled-a',
      'unlabeled-b',
      CONTAINER_IMAGE,
    ]);
    expect(jobs).toHaveLength(1);
  });

  it('starts one builder for a burst of spawn misses, and one more for misses made while it runs', async () => {
    addRepo('orchard');
    addRepo('pantry');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    build = async (job) => {
      if (jobs.length === 1) await gate;
      return installEverything(job);
    };

    expect(codexPluginSnapshotMounts(['orchard'], SPAWN)).toEqual([]);
    await vi.waitFor(() => expect(jobs).toHaveLength(1));
    codexPluginSnapshotMounts(['orchard'], SPAWN);
    codexPluginSnapshotMounts(['orchard', 'pantry'], SPAWN);
    codexPluginSnapshotMounts(['pantry'], SPAWN);
    release();
    await drain();

    expect(jobs.map((job) => job.repos.map((repo) => repo.name))).toEqual([['orchard'], ['pantry']]);
    expect(codexPluginSnapshotMounts(['orchard', 'pantry'], SPAWN)).toHaveLength(2);
  });

  it('takes a symlinked repo as the directory it names, and a dot entry as no repo at all', async () => {
    fs.mkdirSync(path.join(pluginsDir, '.git', 'objects'), { recursive: true });
    const elsewhere = path.join(scratch, 'checkouts', 'orchard');
    fs.mkdirSync(path.join(elsewhere, '.codex-plugin'), { recursive: true });
    fs.symlinkSync(elsewhere, path.join(pluginsDir, 'orchard'));

    expect(codexPluginSnapshotMounts(['.git', 'orchard'], SPAWN)).toEqual([]);
    await drain();

    expect(jobs.map((job) => job.repos)).toEqual([
      [{ name: 'orchard', hostDir: path.join(pluginsDir, 'orchard'), maskGit: false }],
    ]);
    expect(codexPluginSnapshotMounts(['.git', 'orchard'], SPAWN).map((m) => m.containerPath)).toEqual([
      `${CODEX_PLUGIN_SNAPSHOT_CONTAINER_ROOT}/orchard`,
    ]);
    clock += 2 * SUPERSEDED_GRACE_MS;
    expect(await pruneCodexPluginSnapshots()).toEqual([]);
    await drain();
    expect(jobs).toHaveLength(1);
  });

  it('records a repo with no Codex plugin, so its spawns neither mount nor ask for a build', async () => {
    addRepo('notes');
    build = async (job) => ({ [job.repos[0].name]: { registered: [], skipped: ['notes'], failed: [], errors: [] } });

    await refresh(['notes']);
    expect(lookupCodexPluginSnapshot('notes', VERSION)).toEqual({ kind: 'empty' });
    expect(codexPluginSnapshotMounts(['notes'], SPAWN)).toEqual([]);
    await drain();

    expect(jobs).toHaveLength(1);
  });

  it('asks for no build on a spawn miss within the backoff after a failed build', async () => {
    addRepo('orchard');
    build = async () => {
      throw new Error('no space left on device');
    };
    await refresh(['orchard']);

    codexPluginSnapshotMounts(['orchard'], SPAWN);
    await drain();
    expect(jobs).toHaveLength(1);

    clock += FAILED_BUILD_BACKOFF_MS + 1;
    build = installEverything;
    codexPluginSnapshotMounts(['orchard'], SPAWN);
    await drain();
    expect(jobs).toHaveLength(2);
    expect(lookupCodexPluginSnapshot('orchard', VERSION).kind).toBe('snapshot');
  });
});

describe('codex plugin snapshot prune', () => {
  const keysOf = (repo: string): string[] =>
    fs
      .readdirSync(path.join(store, repo))
      .filter((name) => /^[0-9a-f]{32}$/.test(name))
      .sort();

  it('keeps the current, the mounted and the recently superseded keys, and removes the rest', async () => {
    addRepo('orchard', 'one');
    mounted = null;
    await refresh(['orchard']);
    const first = servedDir('orchard');
    clock += 60_000;
    addRepo('orchard', 'two, longer');
    await refresh(['orchard']);
    const second = servedDir('orchard');
    clock += 2 * SUPERSEDED_GRACE_MS;
    addRepo('orchard', 'three, longer still');
    await refresh(['orchard']);
    const third = servedDir('orchard');
    // A key no pointer ever named: a publish that died between its rename and its pointer write.
    const orphan = path.join(store, 'orchard', 'f'.repeat(32));
    fs.mkdirSync(orphan);
    fs.utimesSync(orphan, clock / 1000, clock / 1000);

    mounted = [path.join(first, 'orchard-market')];
    expect(await pruneCodexPluginSnapshots()).toEqual([]);
    mounted = null;
    expect(await pruneCodexPluginSnapshots()).toEqual([]);
    mounted = [];
    expect(await pruneCodexPluginSnapshots()).toEqual([first]);
    expect(keysOf('orchard')).toEqual([path.basename(second), path.basename(third), path.basename(orphan)].sort());

    const old = (clock - 2 * SUPERSEDED_GRACE_MS) / 1000;
    fs.utimesSync(orphan, old, old);
    clock += SUPERSEDED_GRACE_MS;
    expect((await pruneCodexPluginSnapshots()).sort()).toEqual([orphan, second].sort());
    expect(keysOf('orchard')).toEqual([path.basename(third)]);
  });

  it('removes a repo gone from ~/plugins only after the grace, counted from when it was first seen gone', async () => {
    addRepo('orchard');
    await refresh(['orchard']);
    const dir = servedDir('orchard');
    fs.rmSync(path.join(pluginsDir, 'orchard'), { recursive: true });

    expect(await pruneCodexPluginSnapshots()).toEqual([]);
    clock += SUPERSEDED_GRACE_MS + 1;
    expect(await pruneCodexPluginSnapshots()).toEqual([dir]);
    expect(fs.existsSync(path.join(store, 'orchard'))).toBe(false);
  });

  it("builds only with the install's base image, so a spawn on a group's own image never decides what is served", async () => {
    addRepo('orchard');
    const groupImage = { imageRef: 'group-agent:approved-packages', codexVersion: '0.171.0' };

    expect(codexPluginSnapshotMounts(['orchard'], groupImage)).toEqual([]);
    await drain();

    expect(jobs.map((job) => job.imageRef)).toEqual([CONTAINER_IMAGE]);
    expect(lookupCodexPluginSnapshot('orchard', groupImage.codexVersion).kind).toBe('miss');
    expect(codexPluginSnapshotMounts(['orchard'], SPAWN)).toHaveLength(1);
  });

  it('rebuilds when the runner code that installs plugins changes, though the repo did not', async () => {
    addRepo('orchard');
    await refresh(['orchard']);
    const first = servedDir('orchard');

    builderId = 'runner-build-2';
    await refresh(['orchard']);

    expect(jobs).toHaveLength(2);
    expect(servedDir('orchard')).not.toBe(first);
  });

  it('publishes nothing, and touches nothing outside the build, when the builder leaves a symlink in its output', async () => {
    addRepo('orchard');
    const outside = path.join(scratch, 'host-dir', 'cache');
    fs.mkdirSync(path.join(outside, 'orchard-market', 'orchard', '1.0.0', '.git'), { recursive: true });
    build = async (job) => {
      fs.mkdirSync(path.join(job.buildDir, 'out', 'orchard'), { recursive: true });
      fs.symlinkSync(path.dirname(outside), path.join(job.buildDir, 'out', 'orchard', 'plugins'));
      return { orchard: { registered: ['orchard'], skipped: [], failed: [], errors: [] } };
    };

    await refresh(['orchard']);

    expect(fs.existsSync(path.join(outside, 'orchard-market', 'orchard', '1.0.0', '.git'))).toBe(true);
    expect(lookupCodexPluginSnapshot('orchard', VERSION).kind).toBe('miss');
    expect(vi.mocked(log.warn)).toHaveBeenCalledWith(
      'Codex plugin snapshot not built; its sessions install the plugins by CLI',
      expect.objectContaining({ repo: 'orchard', why: expect.stringContaining('not a plain directory') }),
    );
  });
});
