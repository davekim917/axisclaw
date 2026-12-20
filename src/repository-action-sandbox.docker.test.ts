import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CONTAINER_IMAGE } from './config.js';
import { CONTAINER_RUNTIME_BIN } from './container-runtime.js';
import { runRepositoryActionInSandbox } from './repository-action-sandbox.js';
import { allowSubprocess } from './test-hermeticity.js';

// Opt-in: it starts a real container from an agent image. The nightly ci-full sandbox-tests job builds one and runs it.
describe.skipIf(process.env.NANOCLAW_DOCKER_TESTS !== '1')(
  'publish and transfer operations in a real container',
  () => {
    const image = process.env.NANOCLAW_DOCKER_TEST_IMAGE ?? CONTAINER_IMAGE;
    let root: string;
    let data: string;

    beforeAll(() => {
      allowSubprocess([CONTAINER_RUNTIME_BIN, 'git']);
      root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'repository-action-docker-')));
      data = path.join(root, 'data');
    });

    afterAll(() => {
      fs.rmSync(root, { recursive: true, force: true });
    });

    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args], {
        cwd,
        encoding: 'utf8',
      }).trim();
    const run = (request: Parameters<typeof runRepositoryActionInSandbox>[0]) =>
      runRepositoryActionInSandbox(request, [data], image);

    function repository(dir: string): void {
      fs.mkdirSync(dir, { recursive: true });
      git(dir, 'init', '-q', '-b', 'main');
      fs.writeFileSync(path.join(dir, 'app.txt'), 'base\n');
      git(dir, 'add', '-A');
      git(dir, 'commit', '-qm', 'base');
    }

    it('detaches a clean staging clone, and refuses a dirty one without touching it', async () => {
      const clean = path.join(data, 'v2-sessions', 's1', 'repository-staging', 'r1', 'app');
      repository(clean);
      const started = Date.now();
      const result = await run({ op: 'detach', path: clean });
      console.log(`detach in a real sandbox: ${Date.now() - started} ms`);
      expect(result).toEqual({ op: 'detach', refused: null, head: git(clean, 'rev-parse', 'HEAD') });
      expect(() => git(clean, 'symbolic-ref', '-q', 'HEAD')).toThrow();

      const dirty = path.join(data, 'v2-sessions', 's1', 'repository-staging', 'r2', 'app');
      repository(dirty);
      fs.writeFileSync(path.join(dirty, 'app.txt'), 'edited\n');
      expect(await run({ op: 'detach', path: dirty })).toEqual({ op: 'detach', refused: 'dirty', head: null });
      expect(git(dirty, 'symbolic-ref', '--short', 'HEAD')).toBe('main');
    }, 120_000);

    it("moves a worktree's registration to its new path, leaving a sibling's byte-identical, and refuses a gitfile naming the sibling's", async () => {
      const canonical = path.join(data, 'repositories', 'wg', 'app');
      repository(canonical);
      const topic = (name: string) => path.join(data, 'v2-topics', 'wg', name, 'worktrees', 'app');
      const source = topic('thread-source');
      const destination = topic('thread-destination');
      const sibling = topic('thread-sibling');
      for (const dir of [source, destination, sibling]) fs.mkdirSync(path.dirname(dir), { recursive: true });
      git(canonical, 'worktree', 'add', '-q', '-b', 'carry', source);
      git(canonical, 'worktree', 'add', '-q', '-b', 'stay', sibling);
      const siblingAdmin = git(sibling, 'rev-parse', '--absolute-git-dir');
      const siblingBefore = [
        fs.readFileSync(path.join(siblingAdmin, 'gitdir')),
        fs.readFileSync(path.join(sibling, '.git')),
      ];

      expect(await run({ op: 'transfer-check', canonical, source })).toEqual({ op: 'transfer-check', refused: null });
      fs.renameSync(source, destination);
      expect(await run({ op: 'relink', canonical, worktree: destination, previous: source })).toEqual({
        op: 'relink',
        refused: null,
      });

      expect(git(canonical, 'worktree', 'list', '--porcelain')).toContain(`worktree ${destination}\n`);
      expect(git(destination, 'symbolic-ref', '--short', 'HEAD')).toBe('carry');
      expect([fs.readFileSync(path.join(siblingAdmin, 'gitdir')), fs.readFileSync(path.join(sibling, '.git'))]).toEqual(
        siblingBefore,
      );

      // A planted gitfile naming the sibling's registration must not repoint it.
      fs.writeFileSync(path.join(destination, '.git'), `gitdir: ${siblingAdmin}\n`);
      expect(await run({ op: 'relink', canonical, worktree: destination, previous: source })).toEqual({
        op: 'relink',
        refused: 'registration-mismatch',
      });
      expect(fs.readFileSync(path.join(siblingAdmin, 'gitdir'))).toEqual(siblingBefore[0]);
    }, 120_000);

    it("reads every checkout's HEAD for a checkout request, telling detached from unreadable", async () => {
      const canonical = path.join(data, 'repositories', 'wg', 'inspect');
      repository(canonical);
      git(canonical, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
      const topic = (name: string) => path.join(data, 'v2-topics', 'wg', 'thread-inspect', 'worktrees', name);
      fs.mkdirSync(topic(''), { recursive: true });
      git(canonical, 'worktree', 'add', '-q', '-b', 'on-branch', topic('inspect'));
      git(canonical, 'worktree', 'add', '-q', '--detach', topic('inspect@detached'));
      git(canonical, 'worktree', 'add', '-q', '-b', 'broken', topic('inspect@broken'));
      fs.writeFileSync(
        path.join(topic('inspect@broken'), '.git'),
        'gitdir: /workspace/repos/inspect/.git/worktrees/x\n',
      );
      git(path.dirname(topic('')), 'clone', '-q', canonical, topic('inspect@clone'));

      const result = await run({
        op: 'checkout-inspect',
        requestId: 'repo-1789000000000-00000000000000a1',
        canonical,
        branch: 'feat/ok',
        checkouts: [
          { path: topic('inspect'), linked: true },
          { path: topic('inspect@detached'), linked: true },
          { path: topic('inspect@broken'), linked: true },
          { path: topic('inspect@clone'), linked: false },
        ],
      });

      expect(result).toEqual({
        op: 'checkout-inspect',
        refused: null,
        branchValid: true,
        originHead: 'refs/remotes/origin/main',
        checkouts: [
          { path: topic('inspect'), branch: 'on-branch', commonDirIsCanonical: true },
          { path: topic('inspect@detached'), branch: null, commonDirIsCanonical: true },
          { path: topic('inspect@broken'), unreadable: expect.any(String), commonDirIsCanonical: false },
          { path: topic('inspect@clone'), branch: 'main' },
        ],
      });
      expect(
        await run({
          op: 'checkout-inspect',
          requestId: 'repo-1789000000000-00000000000000a2',
          canonical,
          branch: 'bad..name',
          checkouts: [],
        }),
      ).toMatchObject({
        branchValid: false,
      });
    }, 120_000);
  },
);
