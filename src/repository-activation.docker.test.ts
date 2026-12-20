import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CONTAINER_IMAGE } from './config.js';
import { CONTAINER_RUNTIME_BIN } from './container-runtime.js';
import { activateCanonicalRepository, planRepositoryActivation } from './repository-activation.js';
import { activationOps, runActivationInSandbox } from './repository-activation-sandbox.js';
import { allowSubprocess } from './test-hermeticity.js';

// Opt-in: it starts a real container from an agent image. The nightly ci-full sandbox-tests job builds one and runs it.
describe.skipIf(process.env.NANOCLAW_DOCKER_TESTS !== '1')('repository activation in a real container', () => {
  const image = process.env.NANOCLAW_DOCKER_TEST_IMAGE ?? CONTAINER_IMAGE;
  const original = activationOps.run;
  let root: string;

  beforeAll(() => {
    allowSubprocess([CONTAINER_RUNTIME_BIN, 'git']);
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'activation-docker-')));
    activationOps.run = (request, roots) => runActivationInSandbox(request, roots, image);
  });

  afterAll(() => {
    activationOps.run = original;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args], {
      cwd,
      encoding: 'utf8',
    }).trim();

  it('plans and adopts a dirty legacy checkout: dirty state, non-UTF-8 names included, copied aside first, then detached at origin, pruning only records the host would', async () => {
    const data = path.join(root, 'data');
    const remote = path.join(root, 'remote.git');
    const seed = path.join(root, 'seed');
    git(root, 'init', '-q', '--bare', '-b', 'main', remote);
    git(root, 'clone', '-q', remote, seed);
    fs.writeFileSync(path.join(seed, 'app.txt'), 'base\n');
    git(seed, 'add', '-A');
    git(seed, 'commit', '-qm', 'base');
    git(seed, 'push', '-q', 'origin', 'main');
    const legacy = path.join(data, 'workgroups', 'wg', 'app');
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    git(root, 'clone', '-q', remote, legacy);
    git(legacy, 'remote', 'set-url', 'origin', 'https://github.com/example-org/app');
    fs.writeFileSync(path.join(legacy, 'app.txt'), 'base\nedited\n');
    fs.writeFileSync(path.join(legacy, 'new.txt'), 'untracked\n');
    fs.writeFileSync(path.join(legacy, '.git', 'info', 'exclude'), '.env\n');
    fs.writeFileSync(path.join(legacy, '.env'), 'LOCAL=1\n');
    const odd = (dir: string, name: string) => Buffer.concat([Buffer.from(`${dir}/`), Buffer.from(name, 'latin1')]);
    fs.writeFileSync(odd(legacy, 'tracked-\xe9.txt'), 'base\n');
    git(legacy, 'add', '--', 'tracked-*');
    git(legacy, 'commit', '-qm', 'a tracked name that is not UTF-8');
    // Counted as pushed, as if origin had it: the remote is a github URL the test never reaches.
    git(legacy, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    fs.writeFileSync(odd(legacy, 'tracked-\xe9.txt'), 'edited\n');
    fs.writeFileSync(odd(legacy, 'caf\xe9.txt'), 'untracked\n');
    const sibling = path.join(data, 'workgroups', 'wg', 'app-topic');
    git(legacy, 'worktree', 'add', '-q', '--detach', sibling);
    const gone = path.join(root, 'gone-topic');
    git(legacy, 'worktree', 'add', '-q', '--detach', gone);
    fs.rmSync(gone, { recursive: true, force: true });

    const started = Date.now();
    const plan = await planRepositoryActivation('wg', data);
    expect(plan.adopt.map((entry) => [entry.repo, entry.dirtyPaths.length])).toEqual([['app', 4]]);
    const result = await activateCanonicalRepository({ workgroupId: 'wg', checkout: plan.adopt[0]!, dataDir: data });
    console.log(`plan + activation in real sandboxes: ${Date.now() - started} ms`);

    const canonical = path.join(data, 'repositories', 'wg', 'app');
    expect(result).toMatchObject({ canonicalPath: canonical, preservedFileCount: 4, residue: [], prunedWorktrees: 1 });
    const records = git(canonical, 'worktree', 'list', '--porcelain');
    expect(records).toContain(`worktree ${sibling}`);
    expect(records).not.toContain(`worktree ${gone}`);
    expect(fs.existsSync(legacy)).toBe(false);
    expect(fs.readFileSync(path.join(result.preservedStatePath!, 'app.txt'), 'utf8')).toBe('base\nedited\n');
    expect(fs.readFileSync(path.join(result.preservedStatePath!, 'new.txt'), 'utf8')).toBe('untracked\n');
    expect(fs.readFileSync(odd(result.preservedStatePath!, 'caf\xe9.txt'), 'utf8')).toBe('untracked\n');
    expect(fs.readFileSync(odd(result.preservedStatePath!, 'tracked-\xe9.txt'), 'utf8')).toBe('edited\n');
    expect(fs.readFileSync(odd(canonical, 'tracked-\xe9.txt'), 'utf8')).toBe('base\n');
    expect(fs.existsSync(odd(canonical, 'caf\xe9.txt'))).toBe(false);
    expect(fs.readFileSync(path.join(canonical, 'app.txt'), 'utf8')).toBe('base\n');
    expect(fs.existsSync(path.join(canonical, 'new.txt'))).toBe(false);
    expect(fs.readFileSync(path.join(canonical, '.env'), 'utf8')).toBe('LOCAL=1\n');
    expect(git(canonical, 'rev-parse', 'HEAD')).toBe(git(canonical, 'rev-parse', 'refs/remotes/origin/main'));
    expect(git(canonical, 'config', '--get', 'gc.auto')).toBe('0');
  }, 180_000);
});
