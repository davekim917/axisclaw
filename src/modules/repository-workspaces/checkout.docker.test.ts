import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CONTAINER_IMAGE } from '../../config.js';
import { CONTAINER_RUNTIME_BIN } from '../../container-runtime.js';
import { repositoryActionOps, runRepositoryActionInSandbox } from '../../repository-action-sandbox.js';
import {
  canonicalRepoDir,
  resolveRepositoryWorkUnit,
  topicWorktreesDir,
  writeOriginPin,
} from '../../repository-workspaces.js';
import { allowSubprocess } from '../../test-hermeticity.js';
import { checkoutRepository } from './index.js';

// Opt-in: it starts a real container from the install's agent image, which CI does not build.
describe.skipIf(process.env.NANOCLAW_DOCKER_TESTS !== '1')('a checkout served through the real git sandbox', () => {
  const image = process.env.NANOCLAW_DOCKER_TEST_IMAGE ?? CONTAINER_IMAGE;
  let root: string;
  const run = repositoryActionOps.run;

  beforeAll(() => {
    allowSubprocess([CONTAINER_RUNTIME_BIN, 'git']);
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-docker-')));
    repositoryActionOps.run = (request, roots) => runRepositoryActionInSandbox(request, roots, image);
  });

  afterAll(() => {
    repositoryActionOps.run = run;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args], {
      cwd,
      encoding: 'utf8',
    }).trim();

  it("shares the canonical's packs: a pack with one link fails when the result says they are linked", async () => {
    const canonical = canonicalRepoDir('wg', 'app', root);
    fs.mkdirSync(canonical, { recursive: true });
    git(canonical, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(canonical, 'app.txt'), 'base\n');
    git(canonical, 'add', '-A');
    git(canonical, 'commit', '-qm', 'base');
    git(canonical, 'repack', '-qad');
    git(canonical, 'checkout', '-q', '--detach', 'HEAD');
    writeOriginPin('wg', 'app', { kind: 'local-only', origin: null, repositoryId: 'local-only:app' }, root);
    const workUnit = resolveRepositoryWorkUnit({
      workgroupId: 'wg',
      sessionId: 'session-docker',
      platformId: null,
      messagingGroupId: null,
      threadId: 'system:tasks:checkout-docker',
    });

    const result = await checkoutRepository({
      workgroupId: 'wg',
      workUnit,
      repo: 'app',
      branch: 'feat-docker',
      requestId: 'repo-1789000000000-00000000000000d1',
      dataDir: root,
      farms: { mode: 'off' },
    });

    expect(result).toMatchObject({ created: true, branch: 'feat-docker', objectsLinked: true });
    const packDir = (repo: string) => path.join(repo, '.git', 'objects', 'pack');
    const packs = fs.readdirSync(packDir(canonical)).filter((name) => name.endsWith('.pack'));
    expect(packs.length).toBeGreaterThan(0);
    const checkout = path.join(topicWorktreesDir(workUnit, root), result.dirName);
    for (const pack of packs) {
      const own = fs.statSync(path.join(packDir(checkout), pack));
      expect(own.ino).toBe(fs.statSync(path.join(packDir(canonical), pack)).ino);
      expect(own.nlink).toBeGreaterThan(1);
    }
    expect(git(checkout, 'symbolic-ref', '--short', 'HEAD')).toBe('feat-docker');
  }, 180_000);
});
