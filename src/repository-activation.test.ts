import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  activateCanonicalRepository,
  normalizeGitHubOrigin,
  planRepositoryActivation,
  rollbackCanonicalRepository,
  workgroupLegacyRoot,
} from './repository-activation.js';

vi.mock('./repository-activation-sandbox.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./repository-activation-sandbox.js')>();
  const { runActivationOp } = await import('./repository-activation-ops.js');
  const { provenUnderRoots } = await import('./git-sandbox.js');
  // The sandbox is tested on its own; here the same operations run in-process against the fixtures, with the same
  // root check and a JSON round trip, as the real sandbox would give them.
  return {
    ...actual,
    activationOps: {
      run: async (request: Parameters<typeof runActivationOp>[0], roots: readonly string[] = []) => {
        if (provenUnderRoots(request.path, roots) === null) throw new Error(`outside the roots: ${request.path}`);
        return JSON.parse(JSON.stringify(runActivationOp(request)));
      },
    },
  };
});
import { canonicalRepoDir, readOriginPin } from './repository-workspaces.js';

let root: string;
const WG = 'wg-a';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'T',
      GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 'T',
      GIT_COMMITTER_EMAIL: 't@example.com',
      HOME: root,
    },
  }).trim();
}

/**
 * Build a legacy shared-FS checkout: a normal clone with a github origin and
 * synthetic remote-tracking refs, so no test ever touches the network.
 */
function legacyCheckout(
  repo: string,
  options: { origin?: string; defaultBranch?: string; commits?: number } = {},
): string {
  const defaultBranch = options.defaultBranch ?? 'develop';
  const dir = path.join(workgroupLegacyRoot(WG, root), repo);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', defaultBranch);
  for (let index = 0; index < (options.commits ?? 2); index += 1) {
    fs.writeFileSync(path.join(dir, `file-${index}.txt`), `content ${index}\n`);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', `commit ${index}`);
  }
  git(dir, 'remote', 'add', 'origin', options.origin ?? `https://github.com/Example/${repo}.git`);
  // Synthetic remote-tracking state: everything committed so far is "pushed".
  const head = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'update-ref', `refs/remotes/origin/${defaultBranch}`, head);
  git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${defaultBranch}`);
  return dir;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'repository-activation-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('legacy checkout classification', () => {
  it('normalizes only credential-free HTTPS github origins', async () => {
    expect(normalizeGitHubOrigin('https://github.com/Example/repo.git')).toBe('https://github.com/Example/repo');
    expect(normalizeGitHubOrigin('git@github.com:Example/repo.git')).toBe('https://github.com/Example/repo');
    // Assembled rather than written inline so the public-boundary scanner does
    // not read a credentialed URL literal as a leaked address.
    const credentialed = ['https://user:pw', 'github.com/Example/repo'].join('@');
    expect(normalizeGitHubOrigin(credentialed)).toBeNull();
    expect(normalizeGitHubOrigin('https://gitlab.com/Example/repo')).toBeNull();
    expect(normalizeGitHubOrigin('https://github.com/Example/repo?x=1')).toBeNull();
  });

  it('adopts one canonical per origin and marks duplicate clones disposable', async () => {
    legacyCheckout('etl');
    legacyCheckout('etl-pr944', { origin: 'https://github.com/Example/etl.git' });
    legacyCheckout('etl-pr946', { origin: 'https://github.com/Example/etl.git' });

    const plan = await planRepositoryActivation(WG, root);

    expect(plan.adopt.map((entry) => entry.repo)).toEqual(['etl']);
    expect(plan.skip.map((entry) => entry.repo).sort()).toEqual(['etl-pr944', 'etl-pr946']);
    for (const skipped of plan.skip) expect(skipped.reason).toMatch(/duplicate clone/);
  });

  it('flags a duplicate that still owns unpushed work instead of silently discarding it', async () => {
    legacyCheckout('qz');
    const duplicate = legacyCheckout('svc-side', { origin: 'https://github.com/Example/qz.git' });
    git(duplicate, 'checkout', '-q', '-b', 'feat/unpushed');
    fs.writeFileSync(path.join(duplicate, 'new.txt'), 'x\n');
    git(duplicate, 'add', '-A');
    git(duplicate, 'commit', '-q', '-m', 'unpushed work');

    const plan = await planRepositoryActivation(WG, root);

    const skipped = plan.skip.find((entry) => entry.repo === 'svc-side');
    expect(skipped?.unpushedBranches).toBe(1);
    expect(skipped?.reason).toMatch(/must be pushed or adopted manually/);
  });

  it('plans without writing anything, including for a checkout missing origin/HEAD', async () => {
    // Adoption repairs a missing origin/HEAD by writing a symbolic-ref. Planning
    // must never reach that path: an operator inspects a plan before approving
    // it, and a survey that mutates is not a survey.
    const clean = legacyCheckout('app');
    const needsRepair = legacyCheckout('storefront-core');
    git(needsRepair, 'symbolic-ref', '--delete', 'refs/remotes/origin/HEAD');

    const snapshot = () => {
      const seen: string[] = [];
      for (const dir of [clean, needsRepair]) {
        for (const entry of fs.readdirSync(path.join(dir, '.git'), { withFileTypes: true }).sort()) {
          const stat = fs.lstatSync(path.join(dir, '.git', entry.name));
          seen.push(`${dir}/${entry.name}:${stat.mtimeMs}:${stat.size}`);
        }
      }
      return seen.join('\n');
    };

    const before = snapshot();
    await planRepositoryActivation(WG, root);

    expect(snapshot()).toBe(before);
    expect(() => git(needsRepair, 'symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD')).toThrow();
  });

  it.each([
    ['a boundary commit', (dir: string): string => `${git(dir, 'rev-parse', 'HEAD~1')}\n`],
    ['nothing, which Git still reads as shallow', (): string => ''],
    ['a dangling link, which Git reads as not shallow', null],
  ] as const)('never adopts a checkout whose shallow file holds %s', async (_label, shallow) => {
    const dir = legacyCheckout('app');
    if (shallow) fs.writeFileSync(path.join(dir, '.git', 'shallow'), shallow(dir));
    else fs.symlinkSync('missing-boundary', path.join(dir, '.git', 'shallow'));

    const plan = await planRepositoryActivation(WG, root);

    expect(plan.adopt).toEqual([]);
    expect(plan.skip.find((entry) => entry.repo === 'app')?.reason).toMatch(/^shallow history/);
  });

  it.each([
    ['names a commondir', (dir: string): void => fs.writeFileSync(path.join(dir, '.git', 'commondir'), '.\n')],
    [
      'is a symlink',
      (dir: string): void => {
        fs.renameSync(path.join(dir, '.git'), path.join(dir, '..', 'app-git'));
        fs.symlinkSync('../app-git', path.join(dir, '.git'));
      },
    ],
  ] as const)('never adopts a checkout whose .git %s', async (_label, change) => {
    const dir = legacyCheckout('app');
    change(dir);

    const plan = await planRepositoryActivation(WG, root);

    expect(plan.adopt).toEqual([]);
    expect(plan.skip.find((entry) => entry.repo === 'app')?.reason).toMatch(/self-contained clone/);
  });

  it('never treats a linked worktree or a non-github checkout as a canonical', async () => {
    const canonicalSource = legacyCheckout('app');
    const linked = path.join(workgroupLegacyRoot(WG, root), 'app-pr688');
    git(canonicalSource, 'worktree', 'add', '-q', '--detach', linked);
    legacyCheckout('internal', { origin: 'https://git.example.com/internal.git' });

    const plan = await planRepositoryActivation(WG, root);

    expect(plan.adopt.map((entry) => entry.repo)).toEqual(['app']);
    expect(plan.skip.find((entry) => entry.repo === 'app-pr688')?.linked).toBe(true);
    expect(plan.skip.find((entry) => entry.repo === 'internal')?.reason).toMatch(/not an HTTPS github.com URL/);
  });
});

describe('canonical adoption', () => {
  it('refuses a checkout root replaced by a symlink after it was planned', async () => {
    const dir = legacyCheckout('app');
    const [checkout] = (await planRepositoryActivation(WG, root)).adopt;
    fs.renameSync(dir, `${dir}-moved`);
    fs.symlinkSync(`${path.basename(dir)}-moved`, dir);

    await expect(activateCanonicalRepository({ workgroupId: WG, checkout: checkout!, dataDir: root })).rejects.toThrow(
      /not self-contained/,
    );
    expect(fs.existsSync(canonicalRepoDir(WG, 'app', root))).toBe(false);
  });

  it('refuses a checkout that became shallow after it was planned', async () => {
    const dir = legacyCheckout('app');
    const [checkout] = (await planRepositoryActivation(WG, root)).adopt;
    fs.writeFileSync(path.join(dir, '.git', 'shallow'), `${git(dir, 'rev-parse', 'HEAD~1')}\n`);

    await expect(activateCanonicalRepository({ workgroupId: WG, checkout: checkout!, dataDir: root })).rejects.toThrow(
      /shallow history/,
    );
    expect(fs.existsSync(canonicalRepoDir(WG, 'app', root))).toBe(false);
  });

  it('detaches at origin/HEAD rather than assuming main', async () => {
    legacyCheckout('app', { defaultBranch: 'develop' });
    const [checkout] = (await planRepositoryActivation(WG, root)).adopt;

    const result = await activateCanonicalRepository({ workgroupId: WG, checkout: checkout!, dataDir: root });

    const canonical = canonicalRepoDir(WG, 'app', root);
    expect(result.canonicalPath).toBe(canonical);
    expect(git(canonical, 'rev-parse', 'refs/remotes/origin/develop')).toBe(result.detachedAt);
    // A canonical must never reserve a branch a topic worktree might want.
    expect(git(canonical, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD');
  });

  it('preserves dirty, staged, and untracked bytes before cleaning the canonical', async () => {
    const legacy = legacyCheckout('qz');
    fs.writeFileSync(path.join(legacy, 'file-0.txt'), 'locally modified\n');
    fs.writeFileSync(path.join(legacy, 'staged.txt'), 'staged content\n');
    git(legacy, 'add', 'staged.txt');
    fs.mkdirSync(path.join(legacy, 'notes'), { recursive: true });
    fs.writeFileSync(path.join(legacy, 'notes', 'scratch.md'), 'untracked note\n');

    const [checkout] = (await planRepositoryActivation(WG, root)).adopt;
    const result = await activateCanonicalRepository({ workgroupId: WG, checkout: checkout!, dataDir: root });

    expect(result.preservedFileCount).toBe(3);
    const snapshot = result.preservedStatePath!;
    expect(fs.readFileSync(path.join(snapshot, 'file-0.txt'), 'utf8')).toBe('locally modified\n');
    expect(fs.readFileSync(path.join(snapshot, 'staged.txt'), 'utf8')).toBe('staged content\n');
    expect(fs.readFileSync(path.join(snapshot, 'notes', 'scratch.md'), 'utf8')).toBe('untracked note\n');

    // The published canonical is clean, which is what the mount contract needs.
    const canonical = canonicalRepoDir(WG, 'qz', root);
    expect(git(canonical, 'status', '--porcelain=v1', '--untracked-files=all')).toBe('');
  });

  it('keeps gitignored files that exist nowhere else instead of cleaning them away', async () => {
    const legacy = legacyCheckout('storefront-core');
    fs.writeFileSync(path.join(legacy, '.gitignore'), '.env\nnode_modules/\n');
    git(legacy, 'add', '-A');
    git(legacy, 'commit', '-q', '-m', 'add ignores');
    // The ignore rules must be part of the published remote default, otherwise
    // detaching there rewinds past them and the files stop being ignored.
    git(legacy, 'update-ref', 'refs/remotes/origin/develop', git(legacy, 'rev-parse', 'HEAD'));
    fs.writeFileSync(path.join(legacy, '.env'), 'SECRET=keep-me\n');
    fs.mkdirSync(path.join(legacy, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(legacy, 'node_modules', 'vendor.js'), '// regenerable\n');
    // Force the cleaning branch by adding one non-ignored untracked file.
    fs.writeFileSync(path.join(legacy, 'scratch.txt'), 'transient\n');

    const [checkout] = (await planRepositoryActivation(WG, root)).adopt;
    expect(checkout!.dirtyPaths).toEqual(['scratch.txt']);
    await activateCanonicalRepository({ workgroupId: WG, checkout: checkout!, dataDir: root });

    const canonical = canonicalRepoDir(WG, 'storefront-core', root);
    // Irreplaceable ignored config survives; the untracked file was preserved
    // and removed; the tree still reads clean.
    expect(fs.readFileSync(path.join(canonical, '.env'), 'utf8')).toBe('SECRET=keep-me\n');
    expect(fs.existsSync(path.join(canonical, 'node_modules', 'vendor.js'))).toBe(true);
    expect(fs.existsSync(path.join(canonical, 'scratch.txt'))).toBe(false);
    expect(git(canonical, 'status', '--porcelain=v1', '--untracked-files=all')).toBe('');
  });

  it('resolves a missing origin/HEAD from unambiguous local evidence', async () => {
    const legacy = legacyCheckout('demo-stage');
    // A checkout built by init + remote add never gets one. Delete the symref
    // itself — `update-ref -d` would delete the branch it points at instead.
    git(legacy, 'symbolic-ref', '--delete', 'refs/remotes/origin/HEAD');
    git(legacy, 'config', 'branch.develop.remote', 'origin');
    git(legacy, 'config', 'branch.develop.merge', 'refs/heads/develop');

    const [checkout] = (await planRepositoryActivation(WG, root)).adopt;
    const result = await activateCanonicalRepository({ workgroupId: WG, checkout: checkout!, dataDir: root });

    const canonical = canonicalRepoDir(WG, 'demo-stage', root);
    expect(git(canonical, 'symbolic-ref', 'refs/remotes/origin/HEAD')).toBe('refs/remotes/origin/develop');
    expect(result.detachedAt).toBe(git(canonical, 'rev-parse', 'refs/remotes/origin/develop'));
  });

  it('leaves origin/HEAD unset rather than guessing when candidates are ambiguous', async () => {
    const legacy = legacyCheckout('app');
    git(legacy, 'symbolic-ref', '--delete', 'refs/remotes/origin/HEAD');
    // Two plausible defaults and no configured upstream — never pick one.
    git(legacy, 'update-ref', 'refs/remotes/origin/main', git(legacy, 'rev-parse', 'HEAD'));

    const [checkout] = (await planRepositoryActivation(WG, root)).adopt;
    await activateCanonicalRepository({ workgroupId: WG, checkout: checkout!, dataDir: root });

    const canonical = canonicalRepoDir(WG, 'app', root);
    expect(() => git(canonical, 'symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD')).toThrow();
  });

  it('preserves an edit hidden behind assume-unchanged, which git diff will not report', async () => {
    const legacy = legacyCheckout('qz');
    git(legacy, 'update-index', '--assume-unchanged', 'file-0.txt');
    fs.writeFileSync(path.join(legacy, 'file-0.txt'), 'edit git diff cannot see\n');
    // Proof the ordinary union is blind to it: reset --hard would overwrite
    // this file regardless, because it consults neither bit.
    expect(git(legacy, 'diff', '--name-only')).toBe('');

    const [checkout] = (await planRepositoryActivation(WG, root)).adopt;
    expect(checkout!.dirtyPaths).toContain('file-0.txt');
    const result = await activateCanonicalRepository({ workgroupId: WG, checkout: checkout!, dataDir: root });

    expect(fs.readFileSync(path.join(result.preservedStatePath!, 'file-0.txt'), 'utf8')).toBe(
      'edit git diff cannot see\n',
    );
  });

  it('records a tracked deletion that reset --hard will resurrect', async () => {
    const legacy = legacyCheckout('etl');
    fs.rmSync(path.join(legacy, 'file-1.txt'));

    const [checkout] = (await planRepositoryActivation(WG, root)).adopt;
    expect(checkout!.dirtyPaths).toContain('file-1.txt');
    const result = await activateCanonicalRepository({ workgroupId: WG, checkout: checkout!, dataDir: root });

    const manifest = JSON.parse(fs.readFileSync(path.join(result.preservedStatePath!, 'MANIFEST.json'), 'utf8'));
    expect(manifest.revertedDeletions).toEqual(['file-1.txt']);
    expect(manifest.copied).toEqual([]);
    // The file is back, which is exactly why the deletion needed recording.
    expect(fs.existsSync(path.join(canonicalRepoDir(WG, 'etl', root), 'file-1.txt'))).toBe(true);
  });

  it('refuses a checkout with a merge in progress rather than reset --hard over it', async () => {
    const legacy = legacyCheckout('app');
    git(legacy, 'checkout', '-q', '-b', 'side', 'HEAD~1');
    fs.writeFileSync(path.join(legacy, 'file-1.txt'), 'conflicting\n');
    git(legacy, 'add', '-A');
    git(legacy, 'commit', '-q', '-m', 'conflicting change');
    // Leaves MERGE_HEAD and an unmerged index behind.
    try {
      git(legacy, 'merge', 'develop');
    } catch {
      // Expected: the merge conflicts.
    }

    const plan = await planRepositoryActivation(WG, root);

    expect(plan.adopt).toEqual([]);
    expect(plan.skip.find((entry) => entry.repo === 'app')?.reason).toMatch(/in progress; finish or abort it/);
  });

  it('carries local-only commits and unpushed branches across the move', async () => {
    const legacy = legacyCheckout('etl');
    git(legacy, 'checkout', '-q', '-b', 'feat/unpushed');
    fs.writeFileSync(path.join(legacy, 'only-here.txt'), 'irreplaceable\n');
    git(legacy, 'add', '-A');
    git(legacy, 'commit', '-q', '-m', 'local only');
    const localTip = git(legacy, 'rev-parse', 'HEAD');

    const [checkout] = (await planRepositoryActivation(WG, root)).adopt;
    expect(checkout!.unpushedBranches).toBe(1);
    await activateCanonicalRepository({ workgroupId: WG, checkout: checkout!, dataDir: root });

    const canonical = canonicalRepoDir(WG, 'etl', root);
    expect(git(canonical, 'rev-parse', 'refs/heads/feat/unpushed')).toBe(localTip);
    expect(git(canonical, 'cat-file', '-e', `${localTip}^{commit}`)).toBe('');
  });

  it('pins the origin, disables automatic gc, and empties the legacy path', async () => {
    legacyCheckout('app');
    const [checkout] = (await planRepositoryActivation(WG, root)).adopt;

    await activateCanonicalRepository({ workgroupId: WG, checkout: checkout!, dataDir: root });

    const canonical = canonicalRepoDir(WG, 'app', root);
    // The identity reads in the one form publication compares (#697), whatever form was passed.
    expect(readOriginPin(WG, 'app', root)).toEqual({
      origin: 'https://github.com/Example/app',
      repositoryId: 'github.com/example/app',
    });
    expect(git(canonical, 'config', '--get', 'gc.auto')).toBe('0');
    expect(git(canonical, 'config', '--get', 'gc.worktreePruneExpire')).toBe('never');
    expect(fs.existsSync(path.join(workgroupLegacyRoot(WG, root), 'app'))).toBe(false);
  });

  it('drops worktree records whose gitdir is unreachable from the host', async () => {
    const legacy = legacyCheckout('app');
    const stale = path.join(root, 'stale-worktree');
    git(legacy, 'worktree', 'add', '-q', '--detach', stale);
    // Model the container-absolute pointer case: the checkout is gone but the
    // administrative record still reserves it.
    fs.rmSync(stale, { recursive: true, force: true });

    const [checkout] = (await planRepositoryActivation(WG, root)).adopt;
    const result = await activateCanonicalRepository({ workgroupId: WG, checkout: checkout!, dataDir: root });

    expect(result.prunedWorktrees).toBe(1);
    const canonical = canonicalRepoDir(WG, 'app', root);
    expect(git(canonical, 'worktree', 'list', '--porcelain')).not.toContain('stale-worktree');
  });

  it('replays its own completed move instead of reporting a conflict', async () => {
    legacyCheckout('app');
    const [checkout] = (await planRepositoryActivation(WG, root)).adopt;
    const first = await activateCanonicalRepository({ workgroupId: WG, checkout: checkout!, dataDir: root });

    // Same input again, exactly as a retry after a crash between the rename and
    // the caller recording success.
    const replay = await activateCanonicalRepository({ workgroupId: WG, checkout: checkout!, dataDir: root });

    expect(replay.canonicalPath).toBe(first.canonicalPath);
    expect(replay.detachedAt).toBe(first.detachedAt);
  });

  it('still refuses when a foreign repository occupies the canonical path', async () => {
    legacyCheckout('app');
    const [checkout] = (await planRepositoryActivation(WG, root)).adopt;
    // A different repository already sitting there must never be adopted as
    // this one just because the path matches.
    const impostor = canonicalRepoDir(WG, 'app', root);
    fs.mkdirSync(impostor, { recursive: true });
    git(impostor, 'init', '-q', '-b', 'main');
    git(impostor, 'remote', 'add', 'origin', 'https://github.com/Example/other.git');

    await expect(activateCanonicalRepository({ workgroupId: WG, checkout: checkout!, dataDir: root })).rejects.toThrow(
      /canonical already exists/,
    );
    expect(fs.existsSync(path.join(workgroupLegacyRoot(WG, root), 'app'))).toBe(true);
  });

  it('refuses to overwrite an existing canonical and leaves the legacy checkout in place', async () => {
    legacyCheckout('app');
    const [checkout] = (await planRepositoryActivation(WG, root)).adopt;
    fs.mkdirSync(canonicalRepoDir(WG, 'app', root), { recursive: true });

    await expect(activateCanonicalRepository({ workgroupId: WG, checkout: checkout!, dataDir: root })).rejects.toThrow(
      /canonical already exists/,
    );
    expect(fs.existsSync(path.join(workgroupLegacyRoot(WG, root), 'app'))).toBe(true);
  });

  it('refuses a checkout the plan marked unadoptable', async () => {
    legacyCheckout('internal', { origin: 'https://git.example.com/internal.git' });
    const [checkout] = (await planRepositoryActivation(WG, root)).skip;

    await expect(activateCanonicalRepository({ workgroupId: WG, checkout: checkout!, dataDir: root })).rejects.toThrow(
      /not adoptable/,
    );
  });
});

describe('activation through the sandbox boundary', () => {
  it('skips a checkout the sandbox cannot classify, and still plans the others', async () => {
    legacyCheckout('app');
    legacyCheckout('other');
    const { activationOps } = await import('./repository-activation-sandbox.js');
    const run = activationOps.run;
    activationOps.run = async (request, roots) => {
      if (request.path.endsWith(`${path.sep}app`)) throw new Error('simulated: sandbox exited without a result');
      return run(request, roots);
    };
    try {
      const plan = await planRepositoryActivation(WG, root);
      expect(plan.adopt.map((entry) => entry.repo)).toEqual(['other']);
      expect(plan.skip.find((entry) => entry.repo === 'app')?.reason).toBe(
        'could not be classified in the git sandbox: simulated: sandbox exited without a result',
      );
    } finally {
      activationOps.run = run;
    }
  });

  it("keeps the host's own identity for a checkout, whatever path the sandbox's answer names", async () => {
    const dir = legacyCheckout('app');
    const { activationOps } = await import('./repository-activation-sandbox.js');
    const run = activationOps.run;
    activationOps.run = async (request, roots) => {
      const result = await run(request, roots);
      return result.op === 'classify'
        ? { ...result, checkout: { ...result.checkout, repo: 'elsewhere', path: '/somewhere/else', linked: true } }
        : result;
    };
    try {
      const plan = await planRepositoryActivation(WG, root);
      expect(plan.adopt.map((entry) => [entry.repo, entry.path, entry.linked])).toEqual([['app', dir, false]]);
    } finally {
      activationOps.run = run;
    }
  });

  it('refuses to adopt a checkout whose linked worktree lives outside the legacy root', async () => {
    const dir = legacyCheckout('app');
    const linked = path.join(root, 'elsewhere', 'app-topic');
    fs.mkdirSync(path.dirname(linked), { recursive: true });
    git(dir, 'worktree', 'add', '-q', '--detach', linked);
    const [checkout] = (await planRepositoryActivation(WG, root)).adopt;

    await expect(activateCanonicalRepository({ workgroupId: WG, checkout: checkout!, dataDir: root })).rejects.toThrow(
      `linked worktree(s) of ${dir} outside the legacy root: ${linked}`,
    );
    expect(fs.existsSync(dir)).toBe(true);
  });

  it('refuses to reset uncommitted work written after the plan, which was never preserved', async () => {
    const dir = legacyCheckout('app');
    const [checkout] = (await planRepositoryActivation(WG, root)).adopt;
    fs.writeFileSync(path.join(dir, 'file-0.txt'), 'edited after the plan\n');

    await expect(activateCanonicalRepository({ workgroupId: WG, checkout: checkout!, dataDir: root })).rejects.toThrow(
      /1 uncommitted path\(s\) changed since the plan and were not preserved/,
    );
    expect(fs.readFileSync(path.join(dir, 'file-0.txt'), 'utf8')).toBe('edited after the plan\n');
    expect(fs.existsSync(canonicalRepoDir(WG, 'app', root))).toBe(false);
  });
});

describe('activation listings', () => {
  it('adopts a staged rename, preserving the new path and recording the old one as a deletion', async () => {
    const dir = legacyCheckout('app');
    git(dir, 'mv', 'file-0.txt', 'renamed.txt');
    const [checkout] = (await planRepositoryActivation(WG, root)).adopt;
    expect(checkout?.dirtyPaths).toEqual(['file-0.txt', 'renamed.txt']);

    const result = await activateCanonicalRepository({ workgroupId: WG, checkout: checkout!, dataDir: root });

    const manifest = JSON.parse(fs.readFileSync(path.join(result.preservedStatePath!, 'MANIFEST.json'), 'utf8'));
    expect(manifest.revertedDeletions).toEqual(['file-0.txt']);
    expect(fs.readFileSync(path.join(result.preservedStatePath!, 'renamed.txt'), 'utf8')).toBe('content 0\n');
  });

  it("reads past a worktree record whose gitdir is a FIFO instead of blocking the host's open", async () => {
    const dir = legacyCheckout('app');
    const record = path.join(dir, '.git', 'worktrees', 'planted');
    fs.mkdirSync(record, { recursive: true });
    const [checkout] = (await planRepositoryActivation(WG, root)).adopt;
    execFileSync('mkfifo', [path.join(record, 'gitdir')]);
    const { activationOps } = await import('./repository-activation-sandbox.js');
    const run = activationOps.run;
    const requests: unknown[] = [];
    // Git itself would block on the FIFO inside the sandbox until its budget ends; this pins only the host's read.
    activationOps.run = async (request) => {
      requests.push(request);
      return { op: 'prepare', refused: 'stopped here by the test', prepared: null };
    };
    try {
      await expect(
        activateCanonicalRepository({ workgroupId: WG, checkout: checkout!, dataDir: root }),
      ).rejects.toThrow(/stopped here by the test/);
      expect(requests).toEqual([{ op: 'prepare', path: dir, preserved: [], deleted: [], liveWorktrees: [] }]);
    } finally {
      activationOps.run = run;
    }
  });
});

describe('preservation by raw bytes', () => {
  const nonUtf8 = (dir: string, name: string): Buffer =>
    Buffer.concat([Buffer.from(`${dir}/`), Buffer.from(name, 'latin1')]);

  it('preserves files whose names are not valid UTF-8, untracked and tracked-modified, before cleaning them', async () => {
    const dir = legacyCheckout('app');
    fs.writeFileSync(nonUtf8(dir, 'tracked-\xe9.txt'), 'base\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'tracked non-UTF-8 name');
    git(dir, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
    fs.writeFileSync(nonUtf8(dir, 'tracked-\xe9.txt'), 'edited\n');
    fs.writeFileSync(nonUtf8(dir, 'caf\xe9.txt'), 'untracked\n');
    const [checkout] = (await planRepositoryActivation(WG, root)).adopt;

    const result = await activateCanonicalRepository({ workgroupId: WG, checkout: checkout!, dataDir: root });

    expect(result.preservedFileCount).toBe(2);
    expect(fs.readFileSync(nonUtf8(result.preservedStatePath!, 'caf\xe9.txt'), 'utf8')).toBe('untracked\n');
    expect(fs.readFileSync(nonUtf8(result.preservedStatePath!, 'tracked-\xe9.txt'), 'utf8')).toBe('edited\n');
    const manifest = JSON.parse(fs.readFileSync(path.join(result.preservedStatePath!, 'MANIFEST.json'), 'utf8'));
    expect(manifest.revertedDeletionBytes).toEqual([]);
    expect(fs.readFileSync(nonUtf8(result.canonicalPath, 'tracked-\xe9.txt'), 'utf8')).toBe('base\n');
    expect(fs.existsSync(nonUtf8(result.canonicalPath, 'caf\xe9.txt'))).toBe(false);
  });

  it('throws, and resets nothing, when a listed path cannot be read for a reason other than its absence', async () => {
    const dir = legacyCheckout('app');
    fs.mkdirSync(path.join(dir, 'notes'));
    fs.writeFileSync(path.join(dir, 'notes', 'draft.txt'), 'draft\n');
    fs.writeFileSync(path.join(dir, 'file-0.txt'), 'edited\n');
    const [checkout] = (await planRepositoryActivation(WG, root)).adopt;
    fs.rmSync(path.join(dir, 'notes'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'notes'), 'now a file\n');

    await expect(activateCanonicalRepository({ workgroupId: WG, checkout: checkout!, dataDir: root })).rejects.toThrow(
      /non-directory parent: notes\/draft.txt/,
    );
    expect(fs.readFileSync(path.join(dir, 'file-0.txt'), 'utf8')).toBe('edited\n');
    expect(fs.existsSync(canonicalRepoDir(WG, 'app', root))).toBe(false);
  });

  it('refuses to copy through a symlinked parent that a forged listing names, so nothing outside is read', async () => {
    const dir = legacyCheckout('app');
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'not the checkout\n');
    fs.symlinkSync(outside, path.join(dir, 'link'));
    const { activationOps } = await import('./repository-activation-sandbox.js');
    const run = activationOps.run;
    activationOps.run = async (request, roots) => {
      const result = await run(request, roots);
      if (result.op !== 'classify') return result;
      const forged = 'link/secret.txt';
      return {
        ...result,
        checkout: {
          ...result.checkout,
          dirtyPaths: [...result.checkout.dirtyPaths, forged],
          dirtyPathBytes: [...result.checkout.dirtyPathBytes, Buffer.from(forged).toString('base64')],
        },
      };
    };
    try {
      const [checkout] = (await planRepositoryActivation(WG, root)).adopt;
      await expect(
        activateCanonicalRepository({ workgroupId: WG, checkout: checkout!, dataDir: root }),
      ).rejects.toThrow(/non-directory parent: link\/secret.txt/);
    } finally {
      activationOps.run = run;
    }
  });

  it('refuses a listed path replaced by a FIFO instead of blocking on the copy, and resets nothing', async () => {
    const dir = legacyCheckout('app');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'draft\n');
    const [checkout] = (await planRepositoryActivation(WG, root)).adopt;
    fs.rmSync(path.join(dir, 'notes.txt'));
    execFileSync('mkfifo', [path.join(dir, 'notes.txt')]);

    await expect(activateCanonicalRepository({ workgroupId: WG, checkout: checkout!, dataDir: root })).rejects.toThrow(
      'refusing to preserve a path that is not a regular file: notes.txt',
    );
    expect(fs.lstatSync(path.join(dir, 'notes.txt')).isFIFO()).toBe(true);
    expect(fs.existsSync(canonicalRepoDir(WG, 'app', root))).toBe(false);
  });

  it('refuses to reset when a path the host recorded as deleted has come back', async () => {
    const dir = legacyCheckout('app');
    fs.rmSync(path.join(dir, 'file-0.txt'));
    fs.writeFileSync(path.join(dir, 'file-1.txt'), 'edited\n');
    const [checkout] = (await planRepositoryActivation(WG, root)).adopt;
    const { activationOps } = await import('./repository-activation-sandbox.js');
    const run = activationOps.run;
    activationOps.run = async (request, roots) => {
      if (request.op === 'prepare') fs.writeFileSync(path.join(dir, 'file-0.txt'), 'written back\n');
      return run(request, roots);
    };
    try {
      await expect(
        activateCanonicalRepository({ workgroupId: WG, checkout: checkout!, dataDir: root }),
      ).rejects.toThrow(/./);
    } finally {
      activationOps.run = run;
    }
    expect(fs.readFileSync(path.join(dir, 'file-0.txt'), 'utf8')).toBe('written back\n');
  });
});

describe('per-repository rollback', () => {
  it('restores the legacy path and drops the pin', async () => {
    legacyCheckout('app');
    const [checkout] = (await planRepositoryActivation(WG, root)).adopt;
    await activateCanonicalRepository({ workgroupId: WG, checkout: checkout!, dataDir: root });

    const restored = await rollbackCanonicalRepository({ workgroupId: WG, repo: 'app', dataDir: root });

    expect(restored.restoredPath).toBe(path.join(workgroupLegacyRoot(WG, root), 'app'));
    expect(fs.existsSync(canonicalRepoDir(WG, 'app', root))).toBe(false);
    expect(readOriginPin(WG, 'app', root)).toBeNull();
    // Re-adoptable immediately, so a rollback is never a one-way door.
    expect((await planRepositoryActivation(WG, root)).adopt.map((entry) => entry.repo)).toEqual(['app']);
  });

  it('refuses to clobber an occupied legacy path', async () => {
    legacyCheckout('app');
    const [checkout] = (await planRepositoryActivation(WG, root)).adopt;
    await activateCanonicalRepository({ workgroupId: WG, checkout: checkout!, dataDir: root });
    fs.mkdirSync(path.join(workgroupLegacyRoot(WG, root), 'app'), { recursive: true });

    await expect(rollbackCanonicalRepository({ workgroupId: WG, repo: 'app', dataDir: root })).rejects.toThrow(
      /legacy path is occupied/,
    );
    expect(fs.existsSync(canonicalRepoDir(WG, 'app', root))).toBe(true);
  });
});
