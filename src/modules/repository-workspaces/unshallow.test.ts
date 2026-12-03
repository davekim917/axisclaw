import { execFileSync, spawn, spawnSync } from 'child_process';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mounts = vi.hoisted(() => ({
  allowlist: '',
  dataDir: '',
  running: (): string[] | null => [],
}));

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../../config.js');
  return {
    ...actual,
    get MOUNT_ALLOWLIST_PATH() {
      return mounts.allowlist;
    },
    get DATA_DIR() {
      return mounts.dataDir;
    },
  };
});

vi.mock('../../container-mounts.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../../container-mounts.js');
  return { ...actual, runningContainerMounts: () => mounts.running() };
});

import {
  canonicalRepoDir,
  originPinPath,
  repositoryCoordinationDir,
  repositoryLockPath,
  withHostRepositoryLock,
  writeOriginPin,
} from '../../repository-workspaces.js';
import { parseUnshallowArgs, runUnshallowCanonicals } from './unshallow.js';

const WG = 'wg-unshallow';
let root: string;
let remote: string;
let staging: string;

const git = (cwd: string, args: string[]): string =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

function packInodes(repo: string): number[] {
  const dir = path.join(repo, '.git', 'objects', 'pack');
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.pack'))
    .map((name) => fs.statSync(path.join(dir, name)).ino);
}

function packSizes(repo: string): number[] {
  const dir = path.join(repo, '.git', 'objects', 'pack');
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.pack'))
    .map((name) => fs.statSync(path.join(dir, name)).size);
}

function packNames(repo: string): string[] {
  return fs.readdirSync(path.join(repo, '.git', 'objects', 'pack')).sort();
}

function commit(dir: string, name: string): void {
  fs.writeFileSync(path.join(dir, name), `${name}\n`);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', name]);
}

/** Replaces origin's main with unrelated history, so the canonical's boundary is reachable only from what is left. */
function rewriteOriginMain(): void {
  const seed = path.join(root, 'seed');
  git(seed, ['checkout', '-q', '--orphan', 'rewritten']);
  git(seed, ['rm', '-q', '-rf', '.']);
  commit(seed, 'unrelated');
  git(seed, ['push', '-q', '-f', remote, 'rewritten:main']);
}

/** A ref to a commit whose tree the canonical does not hold, so fsck fails after an otherwise good fetch. */
function plantBrokenRef(dir: string): void {
  const body = path.join(root, 'broken-commit');
  fs.writeFileSync(body, `tree ${'1'.repeat(40)}\nauthor t <t@t> 0 +0000\ncommitter t <t@t> 0 +0000\n\nbroken\n`);
  git(dir, ['update-ref', 'refs/heads/broken', git(dir, ['hash-object', '-w', '--literally', '-t', 'commit', body])]);
}

const pendingRecord = (repo: string): string =>
  path.join(repositoryCoordinationDir(WG, repo, root), 'unshallow-pending.json');

function canonical(repo: string, options: { shallow: boolean }): string {
  const target = canonicalRepoDir(WG, repo, root);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  execFileSync('git', ['clone', '-q', ...(options.shallow ? ['--depth', '1'] : []), `file://${remote}`, target]);
  git(target, ['config', 'gc.auto', '0']);
  writeOriginPin(WG, repo, { origin: remote, repositoryId: remote }, root);
  return target;
}

const PROXY_VARS = ['HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy'] as const;

function pinGitHub(repo: string): void {
  fs.unlinkSync(originPinPath(WG, repo, root));
  writeOriginPin(WG, repo, { origin: `https://github.com/example/${repo}`, repositoryId: `example/${repo}` }, root);
}

async function stallingProxy(): Promise<{
  url: string;
  connected: Promise<void>;
  closed: () => boolean;
  stop: () => void;
}> {
  const sockets = new Set<net.Socket>();
  let connected!: () => void;
  const reached = new Promise<void>((resolve) => (connected = resolve));
  const proxy = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('data', () => connected());
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`,
    connected: reached,
    closed: () => [...sockets].every((socket) => socket.destroyed || socket.readableEnded),
    stop: () => {
      sockets.forEach((socket) => socket.destroy());
      proxy.close();
    },
  };
}

const lockHeld = (repo: string): boolean =>
  spawnSync('flock', ['-n', repositoryLockPath(WG, repo, root), 'true']).status === 1;

async function eventually(check: () => boolean, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (!check() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 200));
  return check();
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'unshallow-'));
  staging = fs.mkdtempSync(path.join(os.tmpdir(), 'unshallow-staging-'));
  mounts.allowlist = path.join(root, 'mount-allowlist.json');
  mounts.dataDir = path.join(root, 'host-data');
  mounts.running = () => [];
  fs.mkdirSync(mounts.dataDir);
  process.env.NANOCLAW_REPOSITORY_ALLOW_LOCAL_ORIGIN = '1';
  const seed = path.join(root, 'seed');
  fs.mkdirSync(seed);
  git(seed, ['init', '-q', '-b', 'main']);
  for (const name of ['one', 'two', 'three']) {
    fs.writeFileSync(path.join(seed, name), `${name}\n`);
    git(seed, ['add', '-A']);
    git(seed, ['commit', '-q', '-m', name]);
  }
  remote = path.join(root, 'remote.git');
  execFileSync('git', ['clone', '-q', '--bare', seed, remote]);
});

afterEach(() => {
  delete process.env.NANOCLAW_REPOSITORY_ALLOW_LOCAL_ORIGIN;
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(staging, { recursive: true, force: true });
});

describe('unshallowing workgroup canonicals', () => {
  it('lists only shallow canonicals in a dry run and changes nothing', async () => {
    const shallow = canonical('proj', { shallow: true });
    canonical('full', { shallow: false });
    const before = packInodes(shallow);

    const results = await runUnshallowCanonicals({ mode: 'dry-run', dataDir: root });

    expect(results).toEqual([
      expect.objectContaining({ repo: 'proj', outcome: 'would-unshallow', origin: remote, boundaryCommits: 1 }),
    ]);
    expect(fs.existsSync(path.join(shallow, '.git', 'shallow'))).toBe(true);
    expect(packInodes(shallow)).toEqual(before);
  });

  it('completes the history, adding packs and keeping every existing one', async () => {
    const shallow = canonical('proj', { shallow: true });
    const before = packInodes(shallow);

    const [result] = await runUnshallowCanonicals({
      mode: 'apply',
      dataDir: root,
      credentialHelper: null,
      stagingDir: staging,
    });

    expect(result).toMatchObject({ repo: 'proj', outcome: 'unshallowed', packsAdded: 1 });
    expect(fs.readdirSync(staging)).toEqual([]);
    expect(fs.existsSync(pendingRecord('proj'))).toBe(false);
    expect(result!.packBytesAdded).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(shallow, '.git', 'shallow'))).toBe(false);
    expect(git(shallow, ['rev-list', '--count', 'refs/remotes/origin/main'])).toBe('3');
    expect(packInodes(shallow)).toEqual(expect.arrayContaining(before));
    git(shallow, ['fsck', '--connectivity-only', '--no-dangling']);
  });

  it('moves no canonical ref, so a newer refresh is never rewound', async () => {
    const shallow = canonical('proj', { shallow: true });
    const refs = (): string => git(shallow, ['for-each-ref', '--format=%(refname) %(objectname)']);
    const before = refs();
    const seed = path.join(root, 'seed');
    fs.writeFileSync(path.join(seed, 'four'), 'four\n');
    git(seed, ['add', '-A']);
    git(seed, ['commit', '-q', '-m', 'four']);
    git(seed, ['push', '-q', remote, 'main']);

    const [result] = await runUnshallowCanonicals({
      mode: 'apply',
      dataDir: root,
      credentialHelper: null,
      stagingDir: staging,
    });

    expect(result).toMatchObject({ outcome: 'unshallowed' });
    expect(refs()).toBe(before);
    expect(git(shallow, ['rev-list', '--count', 'refs/remotes/origin/main'])).toBe('3');
  });

  it('treats an empty shallow file on a complete canonical as shallow, as Git does', async () => {
    const shallow = canonical('proj', { shallow: false });
    fs.writeFileSync(path.join(shallow, '.git', 'shallow'), '');

    const [result] = await runUnshallowCanonicals({ mode: 'apply', dataDir: root, credentialHelper: null });

    expect(result).toMatchObject({ outcome: 'unshallowed' });
    expect(fs.existsSync(path.join(shallow, '.git', 'shallow'))).toBe(false);
  });

  it('waits for the repository lock before fetching', async () => {
    const shallow = canonical('proj', { shallow: true });
    let release!: () => void;
    const held = withHostRepositoryLock(WG, 'proj', () => new Promise<void>((resolve) => (release = resolve)), root);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const run = runUnshallowCanonicals({ mode: 'apply', dataDir: root, credentialHelper: null });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(fs.existsSync(path.join(shallow, '.git', 'shallow'))).toBe(true);
    release();
    await held;

    expect(await run).toEqual([expect.objectContaining({ outcome: 'unshallowed' })]);
  });

  it.each([
    [
      'pack directory is gone',
      (dir: string): void => fs.rmSync(path.join(dir, '.git', 'objects', 'pack'), { recursive: true }),
    ],
    [
      'shallow entry is a directory',
      (dir: string): void => {
        fs.unlinkSync(path.join(dir, '.git', 'shallow'));
        fs.mkdirSync(path.join(dir, '.git', 'shallow'));
      },
    ],
    ['.git cannot be read', (dir: string): void => fs.chmodSync(path.join(dir, '.git'), 0o000)],
  ] as const)('reports a canonical whose %s and lists the rest of a dry run', async (_label, spoil) => {
    const broken = canonical('broken', { shallow: true });
    canonical('proj', { shallow: true });
    spoil(broken);
    try {
      const results = await runUnshallowCanonicals({ mode: 'dry-run', dataDir: root });

      expect(results).toEqual([
        expect.objectContaining({ repo: 'broken', outcome: 'failed' }),
        expect.objectContaining({ repo: 'proj', outcome: 'would-unshallow' }),
      ]);
    } finally {
      fs.chmodSync(path.join(broken, '.git'), 0o755);
    }
  });

  it.each([
    [
      'a reflog is a symlink',
      (dir: string, victim: string): void => {
        const log = path.join(dir, '.git', 'logs', 'refs', 'remotes', 'origin', 'main');
        fs.mkdirSync(path.dirname(log), { recursive: true });
        fs.rmSync(log, { force: true });
        fs.symlinkSync(victim, log);
      },
      /symlink/,
    ],
    [
      'a reflog is hardlinked to a pack, and the remote has moved on',
      (dir: string): void => {
        const log = path.join(dir, '.git', 'logs', 'refs', 'remotes', 'origin', 'main');
        const packDir = path.join(dir, '.git', 'objects', 'pack');
        const pack = fs.readdirSync(packDir).find((name) => name.endsWith('.pack'))!;
        fs.mkdirSync(path.dirname(log), { recursive: true });
        fs.rmSync(log, { force: true });
        fs.linkSync(path.join(packDir, pack), log);
        const seed = path.join(root, 'seed');
        fs.writeFileSync(path.join(seed, 'four'), 'four\n');
        git(seed, ['add', '-A']);
        git(seed, ['commit', '-q', '-m', 'four']);
        git(seed, ['push', '-q', remote, 'main']);
      },
      /has other hard links/,
    ],
    [
      'a remote-tracking ref is a symbolic ref with no space after the prefix',
      (dir: string): void =>
        fs.writeFileSync(path.join(dir, '.git', 'refs', 'remotes', 'origin', 'main'), 'ref:refs/heads/redirected\n'),
      /symbolic ref/,
    ],
    [
      'it borrows objects through an alternates file',
      (dir: string): void =>
        fs.writeFileSync(path.join(dir, '.git', 'objects', 'info', 'alternates'), `${remote}/objects\n`),
      /forbidden object alternates/,
    ],
    [
      'a graft file rewrites its history',
      (dir: string): void => fs.writeFileSync(path.join(dir, '.git', 'info', 'grafts'), ''),
      /grafts/,
    ],
    [
      'FETCH_HEAD is a symlink',
      (dir: string, victim: string): void => fs.symlinkSync(victim, path.join(dir, '.git', 'FETCH_HEAD')),
      /symlink/,
    ],
    [
      'a remote-tracking ref is a symbolic ref',
      (dir: string): void =>
        fs.writeFileSync(path.join(dir, '.git', 'refs', 'remotes', 'origin', 'main'), 'ref: refs/heads/redirected\n'),
      /symbolic ref/,
    ],
    [
      'its pack directory is a symlink',
      (dir: string): void => {
        const pack = path.join(dir, '.git', 'objects', 'pack');
        fs.renameSync(pack, `${pack}-real`);
        fs.symlinkSync(`${pack}-real`, pack);
      },
      /objects\/pack is not a real directory/,
    ],
  ] as const)('refuses to fetch when %s, before the clone or fetch', async (_label, plant, reason) => {
    const shallow = canonical('proj', { shallow: true });
    const victim = path.join(root, 'victim');
    fs.writeFileSync(victim, 'host file\n');
    plant(shallow, victim);
    const before = packInodes(shallow);
    const sizesBefore = packSizes(shallow);

    const [result] = await runUnshallowCanonicals({ mode: 'apply', dataDir: root, credentialHelper: null });

    expect(result).toMatchObject({ outcome: 'failed' });
    expect(result!.reason).toMatch(reason);
    expect(fs.readFileSync(victim, 'utf8')).toBe('host file\n');
    expect(fs.existsSync(path.join(shallow, '.git', 'shallow'))).toBe(true);
    expect(fs.existsSync(path.join(shallow, '.git', 'refs', 'heads', 'redirected'))).toBe(false);
    expect(packInodes(shallow)).toEqual(before);
    expect(packSizes(shallow)).toEqual(sizesBefore);
  });

  it('reports a workgroup it cannot list and lists the rest of a dry run', async () => {
    const shallow = canonical('proj', { shallow: true });
    const locked = path.join(path.dirname(path.dirname(shallow)), 'wg-locked');
    fs.mkdirSync(locked);
    fs.chmodSync(locked, 0o000);
    try {
      const results = await runUnshallowCanonicals({ mode: 'dry-run', dataDir: root });

      expect(results).toEqual([
        expect.objectContaining({ workgroupId: 'wg-locked', outcome: 'failed' }),
        expect.objectContaining({ repo: 'proj', outcome: 'would-unshallow' }),
      ]);
    } finally {
      fs.chmodSync(locked, 0o755);
    }
  });

  it.each([
    ['http.proxy', 'http://127.0.0.1:PORT'],
    ['url.https://user:secret@example.invalid/.insteadOf', 'https://github.com/'],
    ['credential.https://github.com.helper', '!true'],
    ['include.path', 'extra.config'],
    ['remote.origin.proxy', 'http://127.0.0.1:PORT'],
    ['core.createObject', 'rename'],
    ['core.sharedRepository', 'group'],
    ['extensions.partialClone', 'origin'],
  ] as const)(
    'refuses to fetch when the canonical config sets %s',
    async (key, value) => {
      const shallow = canonical('proj', { shallow: true });
      pinGitHub('proj');
      const proxy = await stallingProxy();
      const port = new URL(proxy.url).port;
      git(shallow, ['config', key, value.replace('PORT', port)]);
      let reached = false;
      void proxy.connected.then(() => (reached = true));
      const saved = PROXY_VARS.map((name) => process.env[name]);
      Object.assign(process.env, { HTTPS_PROXY: proxy.url, https_proxy: proxy.url, NO_PROXY: '', no_proxy: '' });
      try {
        const [result] = await runUnshallowCanonicals({
          mode: 'apply',
          dataDir: root,
          credentialHelper: null,
          timeoutMs: 20_000,
        });

        expect(result).toMatchObject({ outcome: 'failed' });
        expect(result!.reason).toContain(
          key.toLowerCase().startsWith('url.') ? 'insteadof' : key.split('.').pop()!.toLowerCase(),
        );
        expect(result!.reason).not.toContain('secret');
        expect(reached).toBe(false);
        expect(fs.existsSync(path.join(shallow, '.git', 'shallow'))).toBe(true);
      } finally {
        PROXY_VARS.forEach((name, index) => {
          if (saved[index] === undefined) delete process.env[name];
          else process.env[name] = saved[index];
        });
        proxy.stop();
      }
    },
    60_000,
  );

  it('downloads without holding the repository lock, and the deadline stops the clone after the script is killed', async () => {
    canonical('proj', { shallow: true });
    pinGitHub('proj');
    const proxy = await stallingProxy();
    const driver = path.join(staging, 'driver.mts');
    const module = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), 'unshallow.ts')).href;
    fs.writeFileSync(
      driver,
      `import { runUnshallowCanonicals } from ${JSON.stringify(module)};\n` +
        `await runUnshallowCanonicals({ mode: 'apply', dataDir: process.argv[2], stagingDir: process.argv[3], ` +
        `credentialHelper: null, timeoutMs: 20000 });\n`,
    );
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'docker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.mkdirSync(path.join(root, 'home'));
    const script = spawn(process.execPath, ['--import', 'tsx', driver, root, staging], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        HOME: path.join(root, 'home'),
        PATH: `${bin}:${process.env.PATH}`,
        HTTPS_PROXY: proxy.url,
        https_proxy: proxy.url,
        NO_PROXY: '',
        no_proxy: '',
      },
      stdio: 'ignore',
    });
    try {
      await proxy.connected;
      expect(lockHeld('proj')).toBe(false);
      script.kill('SIGKILL');
      await new Promise((resolve) => script.once('exit', resolve));

      expect(await eventually(proxy.closed, 60_000)).toBe(true);
    } finally {
      script.kill('SIGKILL');
      proxy.stop();
    }
  }, 120_000);

  it('parses its flags strictly, so a mistyped scope never widens a run', () => {
    expect(parseUnshallowArgs(['--apply', '--workgroup=wg-a', '--repo', 'proj'])).toEqual({
      mode: 'apply',
      workgroupId: 'wg-a',
      repo: 'proj',
    });
    expect(parseUnshallowArgs([])).toEqual({ mode: 'dry-run' });
    for (const argv of [['--workgroup'], ['--repo', 'a', '--repo', 'b'], ['--wg', 'x'], ['--apply=yes'], ['proj']]) {
      expect(() => parseUnshallowArgs(argv)).toThrow();
    }
  });

  function stoppedAfterFetch(repo: string): { shallow: string; content: string } {
    const shallow = canonical(repo, { shallow: true });
    const content = fs.readFileSync(path.join(shallow, '.git', 'shallow'), 'utf8');
    const dir = path.join(shallow, '.git', 'objects', 'pack');
    const before = Object.fromEntries(
      fs.readdirSync(dir).map((name) => {
        const stat = fs.lstatSync(path.join(dir, name), { bigint: true });
        return [name, `${stat.dev}:${stat.ino}`];
      }),
    );
    fs.mkdirSync(path.dirname(pendingRecord(repo)), { recursive: true });
    fs.writeFileSync(pendingRecord(repo), JSON.stringify({ before, shallow: content }));
    git(shallow, ['fetch', '-q', '--unshallow', 'origin']);
    return { shallow, content };
  }

  it('puts the shallow file back when an earlier run stopped after its fetch, then completes the canonical', async () => {
    const { shallow } = stoppedAfterFetch('proj');

    expect(await runUnshallowCanonicals({ mode: 'dry-run', dataDir: root })).toEqual([
      expect.objectContaining({
        repo: 'proj',
        outcome: 'would-unshallow',
        reason: expect.stringMatching(/^an earlier run stopped after its fetch/),
      }),
    ]);
    expect(fs.existsSync(path.join(shallow, '.git', 'shallow'))).toBe(false);
    const [result] = await runUnshallowCanonicals({
      mode: 'apply',
      dataDir: root,
      credentialHelper: null,
      stagingDir: staging,
    });

    expect(result).toMatchObject({ outcome: 'unshallowed' });
    expect(fs.existsSync(path.join(shallow, '.git', 'shallow'))).toBe(false);
    expect(fs.existsSync(pendingRecord('proj'))).toBe(false);
    git(shallow, ['fsck', '--connectivity-only', '--no-dangling']);
  });

  it('puts the shallow file back before contacting origin, so an unreachable origin leaves the canonical shallow', async () => {
    const { shallow, content } = stoppedAfterFetch('proj');
    fs.rmSync(remote, { recursive: true });
    fs.mkdirSync(remote);

    const [result] = await runUnshallowCanonicals({
      mode: 'apply',
      dataDir: root,
      credentialHelper: null,
      stagingDir: staging,
    });

    expect(result).toMatchObject({ outcome: 'failed', boundaryCommits: 1 });
    expect(result!.reason).toMatch(/^git clone from origin failed/);
    expect(fs.readFileSync(path.join(shallow, '.git', 'shallow'), 'utf8')).toBe(content);
    expect(await runUnshallowCanonicals({ mode: 'dry-run', dataDir: root })).toEqual([
      expect.objectContaining({ repo: 'proj', outcome: 'would-unshallow', boundaryCommits: 1 }),
    ]);
  });

  it.each([
    ['fsck finds a ref whose history cannot be completed', /^fsck --connectivity-only failed/, (): void => undefined],
    [
      'a container binding the workgroup appears after the fetch',
      /^a running container mounts this workgroup's repositories after the fetch/,
      (dir: string): void => {
        mounts.running = () => (fs.existsSync(path.join(dir, '.git', 'shallow')) ? [] : [dir]);
      },
    ],
  ] as const)('puts the shallow file back, with its content, when %s', async (label, reason, arrange) => {
    const shallow = canonical('proj', { shallow: true });
    if (label.startsWith('fsck')) plantBrokenRef(shallow);
    const content = fs.readFileSync(path.join(shallow, '.git', 'shallow'), 'utf8');
    const before = packInodes(shallow);
    arrange(shallow);

    const [result] = await runUnshallowCanonicals({
      mode: 'apply',
      dataDir: root,
      credentialHelper: null,
      stagingDir: staging,
    });

    expect(result).toMatchObject({ outcome: 'failed' });
    expect(result!.reason).toMatch(reason);
    expect(result!.reason).toMatch(/; \.git\/shallow was put back$/);
    expect(fs.readFileSync(path.join(shallow, '.git', 'shallow'), 'utf8')).toBe(content);
    expect(packInodes(shallow)).toEqual(expect.arrayContaining(before));
    expect(fs.existsSync(pendingRecord('proj'))).toBe(false);
  });

  it('refuses the canonical step while a container binds the workgroup, before any fetch', async () => {
    const shallow = canonical('proj', { shallow: true });
    const names = packNames(shallow);
    let calls = 0;
    mounts.running = () => (++calls === 1 ? [] : [path.dirname(shallow)]);

    const [result] = await runUnshallowCanonicals({
      mode: 'apply',
      dataDir: root,
      credentialHelper: null,
      stagingDir: staging,
    });

    expect(result).toMatchObject({
      outcome: 'failed',
      reason: "a running container mounts this workgroup's repositories",
    });
    expect(packNames(shallow)).toEqual(names);
    expect(fs.existsSync(pendingRecord('proj'))).toBe(false);
  });

  it('completes history that only an origin tag still reaches, without adding the tag', async () => {
    const shallow = canonical('proj', { shallow: true });
    git(path.join(root, 'seed'), ['tag', 'kept']);
    git(path.join(root, 'seed'), ['push', '-q', remote, 'kept']);
    rewriteOriginMain();

    const [result] = await runUnshallowCanonicals({
      mode: 'apply',
      dataDir: root,
      credentialHelper: null,
      stagingDir: staging,
    });

    expect(result).toMatchObject({ outcome: 'unshallowed' });
    expect(git(shallow, ['rev-list', '--count', 'refs/remotes/origin/main'])).toBe('3');
    expect(git(shallow, ['for-each-ref', 'refs/tags'])).toBe('');
    git(shallow, ['fsck', '--connectivity-only', '--no-dangling']);
  });

  it('fails when a named workgroup or repository matches nothing, and reports a named one that is complete', async () => {
    canonical('proj', { shallow: true });
    canonical('full', { shallow: false });
    fs.mkdirSync(path.join(path.dirname(path.dirname(canonicalRepoDir(WG, 'proj', root))), 'wg-empty'));

    for (const workgroupId of ['wg-typo', 'wg-empty']) {
      expect(await runUnshallowCanonicals({ mode: 'dry-run', dataDir: root, workgroupId })).toEqual([
        expect.objectContaining({
          workgroupId,
          outcome: 'failed',
          reason: expect.stringMatching(new RegExp(`^nothing matches workgroup ${workgroupId} `)),
        }),
      ]);
    }
    expect(await runUnshallowCanonicals({ mode: 'apply', dataDir: root, workgroupId: WG, repo: 'typo' })).toEqual([
      expect.objectContaining({
        repo: 'typo',
        outcome: 'failed',
        reason: expect.stringMatching(/^nothing matches workgroup wg-unshallow, repository typo /),
      }),
    ]);
    expect(await runUnshallowCanonicals({ mode: 'dry-run', dataDir: root, repo: 'full' })).toEqual([
      expect.objectContaining({ repo: 'full', outcome: 'skipped', reason: 'not shallow' }),
    ]);
  });

  it.each([
    ['its name is not a valid mount alias', 'stage..dir', 'itself', [], true],
    ['only a directory above it can be mounted', 'stage-blocked', 'its parent', ['stage-blocked'], true],
    ['it can be mounted read-only', 'stage-read-only', 'itself', [], false],
  ] as const)(
    'refuses a staging directory a container can be given when %s',
    async (_label, name, mountable, blockedPatterns, allowReadWrite) => {
      const shallow = canonical('proj', { shallow: true });
      const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'unshallow-mountable-'));
      try {
        fs.mkdirSync(path.join(parent, name));
        fs.writeFileSync(
          mounts.allowlist,
          JSON.stringify({
            allowedRoots: [{ path: mountable === 'itself' ? path.join(parent, name) : parent, allowReadWrite }],
            blockedPatterns,
          }),
        );

        await expect(
          runUnshallowCanonicals({
            mode: 'apply',
            dataDir: root,
            credentialHelper: null,
            stagingDir: path.join(parent, name),
          }),
        ).rejects.toThrow(/a container can be given /);
        expect(fs.existsSync(path.join(shallow, '.git', 'shallow'))).toBe(true);
      } finally {
        fs.rmSync(parent, { recursive: true, force: true });
      }
    },
  );

  it.each([
    ['a running container mounts it', (dir: string): string[] | null => [dir], /a running container has it/],
    [
      'a running container mounts a directory above it',
      (dir: string): string[] | null => [path.dirname(dir)],
      /a running container has it/,
    ],
    ["the running containers' mounts cannot be listed", (): string[] | null => null, /could not be listed/],
  ] as const)(
    'refuses a staging directory when %s, whatever the allowlist says now',
    async (_label, running, reason) => {
      const shallow = canonical('proj', { shallow: true });
      const listed = running(fs.realpathSync(staging));
      mounts.running = () => listed;

      await expect(
        runUnshallowCanonicals({ mode: 'apply', dataDir: root, credentialHelper: null, stagingDir: staging }),
      ).rejects.toThrow(reason);
      expect(fs.existsSync(path.join(shallow, '.git', 'shallow'))).toBe(true);
    },
  );

  it('fails rather than list nothing when the data directory has no repositories', async () => {
    await expect(runUnshallowCanonicals({ mode: 'dry-run', dataDir: staging })).rejects.toThrow(
      /no workgroup repositories/,
    );
  });

  it('lists a dry run whatever the staging directory', async () => {
    canonical('proj', { shallow: true });

    expect(await runUnshallowCanonicals({ mode: 'dry-run', dataDir: root, stagingDir: root })).toEqual([
      expect.objectContaining({ repo: 'proj', outcome: 'would-unshallow' }),
    ]);
  });

  it('refuses a staging directory inside the data directory', async () => {
    canonical('proj', { shallow: true });

    await expect(runUnshallowCanonicals({ mode: 'apply', dataDir: root, stagingDir: root })).rejects.toThrow(
      /must not overlap a directory containers mount/,
    );
  });

  it('stops the clone and holds no lock when the run is interrupted during the download', async () => {
    canonical('proj', { shallow: true });
    pinGitHub('proj');
    const proxy = await stallingProxy();
    const saved = PROXY_VARS.map((name) => process.env[name]);
    Object.assign(process.env, { HTTPS_PROXY: proxy.url, https_proxy: proxy.url, NO_PROXY: '', no_proxy: '' });
    const interrupt = new AbortController();
    try {
      const run = runUnshallowCanonicals({
        mode: 'apply',
        dataDir: root,
        credentialHelper: null,
        signal: interrupt.signal,
      });
      await proxy.connected;
      interrupt.abort();

      expect(await run).toEqual([expect.objectContaining({ outcome: 'failed', reason: 'interrupted' })]);
      expect(lockHeld('proj')).toBe(false);
    } finally {
      PROXY_VARS.forEach((name, index) => {
        if (saved[index] === undefined) delete process.env[name];
        else process.env[name] = saved[index];
      });
      proxy.stop();
    }
  }, 30_000);

  it('fetches a GitHub origin over HTTPS', async () => {
    const shallow = canonical('proj', { shallow: true });
    fs.unlinkSync(originPinPath(WG, 'proj', root));
    writeOriginPin(WG, 'proj', { origin: 'https://github.com/example/proj', repositoryId: 'example/proj' }, root);
    const requests: string[] = [];
    const proxy = net.createServer((socket) => {
      socket.once('data', (chunk: Buffer) => {
        requests.push(chunk.toString('utf8').split('\r\n')[0]!);
        socket.destroy();
      });
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const proxyVars = ['HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy'] as const;
    const saved = proxyVars.map((name) => process.env[name]);
    const url = `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`;
    Object.assign(process.env, { HTTPS_PROXY: url, https_proxy: url, NO_PROXY: '', no_proxy: '' });
    try {
      const [result] = await runUnshallowCanonicals({ mode: 'apply', dataDir: root, credentialHelper: null });

      expect(result).toMatchObject({ outcome: 'failed' });
      expect(requests).toEqual(['CONNECT github.com:443 HTTP/1.1']);
      expect(fs.existsSync(path.join(shallow, '.git', 'shallow'))).toBe(true);
    } finally {
      proxyVars.forEach((name, index) => {
        if (saved[index] === undefined) delete process.env[name];
        else process.env[name] = saved[index];
      });
      proxy.close();
    }
  });

  it.each([
    [
      'it has no origin pin',
      'skipped',
      /^no network origin pin$/,
      (): void => fs.unlinkSync(originPinPath(WG, 'proj', root)),
    ],
    [
      'its origin cannot be fetched',
      'failed',
      /^git clone from origin failed/,
      (): void => {
        fs.rmSync(remote, { recursive: true });
        fs.mkdirSync(remote);
      },
    ],
  ] as const)('leaves a canonical shallow when %s', async (_label, outcome, reason, spoil) => {
    const shallow = canonical('proj', { shallow: true });
    const before = packInodes(shallow);
    spoil();

    const [result] = await runUnshallowCanonicals({
      mode: 'apply',
      dataDir: root,
      credentialHelper: null,
      stagingDir: staging,
    });

    expect(fs.readdirSync(staging)).toEqual([]);
    expect(result).toMatchObject({ outcome });
    expect(result!.reason).toMatch(reason);
    expect(fs.existsSync(path.join(shallow, '.git', 'shallow'))).toBe(true);
    expect(packInodes(shallow)).toEqual(before);
  });
});
