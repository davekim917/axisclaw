import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { log } from '../../log.js';
import { canonicalRepoDir, repositoryCoordinationDir, writeOriginPin } from '../../repository-workspaces.js';
import { _resetCanonicalSharingReportsForTesting, canonicalSharingProblems } from './canonical-sharing.js';
import { refreshCanonicalFromLocalRefs } from './index.js';

// Refresh runs in the git sandbox; here its fixed script runs on the host against the fixture, so these tests check
// the sharing contract, not the container. The container is src/git-sandbox.docker.test.ts's.
vi.mock('../../git-sandbox.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../git-sandbox.js')>();
  const { runSandboxOnHost } = await import('../../test-fixtures/git-sandbox-local.js');
  return { ...actual, runSandbox: runSandboxOnHost };
});

const WG = 'wg-share';
let root: string;
let remote: string;

const git = (cwd: string, args: string[]): string =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

function commitFile(repo: string, name: string, body: string): string {
  fs.writeFileSync(path.join(repo, name), body);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', name]);
  return git(repo, ['rev-parse', 'HEAD']);
}

/** Two commits, so a depth-1 clone of it has a shallow boundary. */
function seedRemote(): void {
  const seed = path.join(root, 'seed');
  fs.mkdirSync(seed);
  git(seed, ['init', '-q', '-b', 'main']);
  commitFile(seed, 'base.txt', 'base\n'.repeat(200));
  git(seed, ['tag', 'v1']);
  commitFile(seed, 'second.txt', 'second\n'.repeat(200));
  remote = path.join(root, 'remote.git');
  execFileSync('git', ['clone', '-q', '--bare', seed, remote]);
}

function canonical(options: { shallow: boolean }): string {
  const target = canonicalRepoDir(WG, 'proj', root);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  execFileSync('git', ['clone', '-q', ...(options.shallow ? ['--depth', '1'] : []), `file://${remote}`, target]);
  git(target, ['remote', 'set-url', 'origin', remote]);
  git(target, ['config', 'gc.auto', '0']);
  git(target, ['checkout', '-q', '--detach', 'HEAD']);
  writeOriginPin(WG, 'proj', { origin: remote, repositoryId: remote }, root);
  return target;
}

function packs(repo: string): Array<{ name: string; ino: number; nlink: number }> {
  const dir = path.join(repo, '.git', 'objects', 'pack');
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.pack'))
    .sort()
    .map((name) => {
      const stat = fs.statSync(path.join(dir, name));
      return { name, ino: stat.ino, nlink: stat.nlink };
    });
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'canonical-sharing-'));
  process.env.NANOCLAW_REPOSITORY_ALLOW_LOCAL_ORIGIN = '1';
  _resetCanonicalSharingReportsForTesting();
  seedRemote();
});

afterEach(() => {
  delete process.env.NANOCLAW_REPOSITORY_ALLOW_LOCAL_ORIGIN;
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('the canonical sharing contract', () => {
  it.each([
    ['meets it', () => {}, []],
    ['is shallow', null, ['shallow history']],
    [
      'has an empty shallow file, which Git still reads as shallow',
      (repo: string) => fs.writeFileSync(path.join(repo, '.git', 'shallow'), ''),
      ['shallow history'],
    ],
    ['allows automatic gc', (repo: string) => git(repo, ['config', '--unset', 'gc.auto']), ['gc.auto is not 0']],
    [
      'runs scheduled maintenance',
      (repo: string) => git(repo, ['config', 'maintenance.strategy', 'incremental']),
      ['maintenance.strategy is incremental'],
    ],
    [
      'enables a maintenance task with a Git boolean other than true',
      (repo: string) => git(repo, ['config', 'maintenance.gc.enabled', 'yes']),
      ['maintenance.gc.enabled is yes'],
    ],
    [
      'lists object alternates',
      (repo: string) => fs.writeFileSync(path.join(repo, '.git', 'objects', 'info', 'alternates'), '/elsewhere\n'),
      ['objects/info/alternates is not empty'],
    ],
    [
      'has an alternates entry that is not a regular file',
      (repo: string) => fs.mkdirSync(path.join(repo, '.git', 'objects', 'info', 'alternates')),
      ['objects/info/alternates is not a regular file'],
    ],
    [
      'lists HTTP object alternates',
      (repo: string) =>
        fs.writeFileSync(path.join(repo, '.git', 'objects', 'info', 'http-alternates'), 'https://example.com\n'),
      ['objects/info/http-alternates is not empty'],
    ],
    [
      'turns maintenance off in a subsection whose name has capitals',
      (repo: string) => git(repo, ['config', 'maintenance.GC.enabled', 'false']),
      [],
    ],
    [
      'has a pack directory that is a symlink',
      (repo: string) => {
        const packDir = path.join(repo, '.git', 'objects', 'pack');
        fs.renameSync(packDir, `${packDir}.real`);
        fs.symlinkSync(`${packDir}.real`, packDir);
      },
      ['objects/pack is not a real directory'],
    ],
    [
      'enables a maintenance task with an integer Git reads as true',
      (repo: string) => git(repo, ['config', 'maintenance.gc.enabled', '1k']),
      ['maintenance.gc.enabled is 1k'],
    ],
  ] as const)('reports a canonical that %s', (_label, change, problems) => {
    const repo = canonical({ shallow: change === null });
    change?.(repo);
    expect(canonicalSharingProblems({ workgroupId: WG, repo: 'proj', dataDir: root }).problems).toEqual(problems);
  });

  it('reports a pack rewritten after the last check, once', async () => {
    const repo = canonical({ shallow: false });
    const warn = vi.spyOn(log, 'warn');
    await refreshCanonicalFromLocalRefs({ workgroupId: WG, repo: 'proj', dataDir: root });
    commitFile(repo, 'more.txt', 'more\n');
    git(repo, ['repack', '-a', '-d', '-q']);

    await refreshCanonicalFromLocalRefs({ workgroupId: WG, repo: 'proj', dataDir: root });
    await refreshCanonicalFromLocalRefs({ workgroupId: WG, repo: 'proj', dataDir: root });

    const reports = warn.mock.calls.filter(
      ([message]) => message === 'Canonical repository breaks the object-sharing contract',
    );
    expect(reports).toEqual([
      [
        'Canonical repository breaks the object-sharing contract',
        { workgroupId: WG, repo: 'proj', problems: ['1 pack(s) removed or rewritten since the last stored record'] },
      ],
    ]);
  });

  it('reports each pack removal, including a pack replaced under the same name', async () => {
    const repo = canonical({ shallow: false });
    const packDir = path.join(repo, '.git', 'objects', 'pack');
    const warn = vi.spyOn(log, 'warn');
    const info = vi.spyOn(log, 'info');
    const refresh = (): Promise<unknown> =>
      refreshCanonicalFromLocalRefs({ workgroupId: WG, repo: 'proj', dataDir: root });
    await refresh();
    const [shared] = packs(repo);
    fs.copyFileSync(path.join(packDir, shared!.name), path.join(packDir, 'replacement.tmp'));
    fs.renameSync(path.join(packDir, 'replacement.tmp'), path.join(packDir, shared!.name));
    await refresh();
    commitFile(repo, 'more.txt', 'more\n');
    git(repo, ['repack', '-a', '-d', '-q']);
    await refresh();
    await refresh();

    const contract = (calls: unknown[][]): unknown[][] =>
      calls.filter(([message]) => String(message).startsWith('Canonical repository'));
    expect(contract(warn.mock.calls)).toHaveLength(2);
    expect(contract(info.mock.calls)).toEqual([]);
  });

  it('reports every pack gone when the whole pack directory is', () => {
    const repo = canonical({ shallow: false });
    const [shared] = packs(repo);
    canonicalSharingProblems({ workgroupId: WG, repo: 'proj', dataDir: root });
    const packDir = path.join(repo, '.git', 'objects', 'pack');
    fs.renameSync(packDir, `${packDir}.gone`);

    expect(canonicalSharingProblems({ workgroupId: WG, repo: 'proj', dataDir: root }).removedPacks).toEqual([
      shared!.name,
    ]);
  });

  it('still reports a pack removal when objects/info cannot be read', () => {
    const repo = canonical({ shallow: false });
    const [shared] = packs(repo);
    canonicalSharingProblems({ workgroupId: WG, repo: 'proj', dataDir: root });
    const info = path.join(repo, '.git', 'objects', 'info');
    fs.rmSync(info, { recursive: true });
    fs.writeFileSync(info, '');
    fs.unlinkSync(path.join(repo, '.git', 'objects', 'pack', shared!.name));

    const check = canonicalSharingProblems({ workgroupId: WG, repo: 'proj', dataDir: root });

    expect(check.removedPacks).toEqual([shared!.name]);
    expect(check.problems).toEqual([
      expect.stringMatching(/^objects\/info\/alternates unreadable/),
      expect.stringMatching(/^objects\/info\/http-alternates unreadable/),
    ]);
  });

  it('still reports a pack removal when the config cannot be read', () => {
    const repo = canonical({ shallow: false });
    const [shared] = packs(repo);
    canonicalSharingProblems({ workgroupId: WG, repo: 'proj', dataDir: root });
    fs.renameSync(path.join(repo, '.git', 'config'), path.join(repo, '.git', 'config.gone'));
    fs.unlinkSync(path.join(repo, '.git', 'objects', 'pack', shared!.name));

    const check = canonicalSharingProblems({ workgroupId: WG, repo: 'proj', dataDir: root });

    expect(check.removedPacks).toEqual([shared!.name]);
    expect(check.problems).toEqual([expect.stringMatching(/^config unreadable/)]);
  });

  it('reports the same problems once, whatever order the config lists them in', async () => {
    const repo = canonical({ shallow: false });
    git(repo, ['config', 'maintenance.gc.enabled', 'true']);
    git(repo, ['config', 'maintenance.prefetch.enabled', 'true']);
    const warn = vi.spyOn(log, 'warn');
    await refreshCanonicalFromLocalRefs({ workgroupId: WG, repo: 'proj', dataDir: root });
    git(repo, ['config', '--unset', 'maintenance.gc.enabled']);
    git(repo, ['config', 'maintenance.gc.enabled', 'true']);

    await refreshCanonicalFromLocalRefs({ workgroupId: WG, repo: 'proj', dataDir: root });

    expect(
      warn.mock.calls.filter(([message]) => message === 'Canonical repository breaks the object-sharing contract'),
    ).toHaveLength(1);
  });

  it.each([
    ['is not JSON', (record: string): void => fs.writeFileSync(record, '{ not json')],
    [
      'holds an identity that is not an inode',
      (record: string): void => fs.writeFileSync(record, '{"packs":{"a":"x"}}'),
    ],
    ['is a dangling link', (record: string): void => fs.symlinkSync('missing-record', record)],
    [
      'is a FIFO',
      (record: string): void => {
        execFileSync('mkfifo', [record]);
      },
    ],
  ] as const)('keeps a pack record that %s rather than replacing it', (_label, spoil) => {
    canonical({ shallow: false });
    canonicalSharingProblems({ workgroupId: WG, repo: 'proj', dataDir: root });
    const record = path.join(repositoryCoordinationDir(WG, 'proj', root), 'canonical-packs.json');
    fs.unlinkSync(record);
    spoil(record);
    const before = fs.lstatSync(record);

    const check = canonicalSharingProblems({ workgroupId: WG, repo: 'proj', dataDir: root });

    expect(check.problems).toEqual([expect.stringMatching(/^pack record unreadable, kept as it is/)]);
    expect(fs.lstatSync(record).ino).toBe(before.ino);
  });

  it('logs the recovery even when a pack loss is found on the same check', async () => {
    const repo = canonical({ shallow: false });
    git(repo, ['config', 'maintenance.gc.enabled', 'true']);
    const info = vi.spyOn(log, 'info');
    await refreshCanonicalFromLocalRefs({ workgroupId: WG, repo: 'proj', dataDir: root });
    git(repo, ['config', '--unset', 'maintenance.gc.enabled']);
    commitFile(repo, 'more.txt', 'more\n');
    git(repo, ['repack', '-a', '-d', '-q']);

    await refreshCanonicalFromLocalRefs({ workgroupId: WG, repo: 'proj', dataDir: root });

    expect(info.mock.calls.map(([message]) => message)).toContain(
      'Canonical repository meets the object-sharing contract again',
    );
  });
});
