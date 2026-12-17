import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({ calls: [] as string[][], stdout: '', fail: null as Error | null }));
vi.mock('./container-runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./container-runtime.js')>()),
  runRuntime: async (args: string[]) => {
    runtime.calls.push(args);
    if (args[0] !== 'run') return '';
    if (runtime.fail) throw runtime.fail;
    return runtime.stdout;
  },
}));

import { runLinkedWorktreeInSandbox } from './linked-worktree-sandbox.js';

let data: string;
let canonical: string;
let worktree: string;
const run = () => runtime.calls.find((args) => args[0] === 'run')!;
const mounts = () =>
  run()
    .filter((arg) => arg.startsWith('type=bind,'))
    .filter((mount) => mount.includes(data));
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });

beforeEach(() => {
  runtime.calls = [];
  runtime.stdout = 'RESULT {"verdict":"keep","reason":"dirty"}\n';
  runtime.fail = null;
  data = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'linked-sandbox-')));
  canonical = path.join(data, 'repositories', 'wg', 'app');
  fs.mkdirSync(canonical, { recursive: true });
  git(canonical, 'init', '-q', '-b', 'main');
  git(canonical, 'commit', '-q', '--allow-empty', '-m', 'base');
  worktree = path.join(data, 'v2-topics', 'wg', 'topic', 'worktrees', 'app');
  fs.mkdirSync(path.dirname(worktree), { recursive: true });
  git(canonical, 'worktree', 'add', '-q', '-b', 'topic/x', worktree);
});

afterEach(() => {
  fs.rmSync(data, { recursive: true, force: true });
});

const removal = (decideOnly: boolean) =>
  ({
    op: 'remove',
    worktree,
    canonical,
    generatedBranch: 'topic/x',
    idleDays: 10,
    minimumIdleDays: 3,
    staleDays: 30,
    decideOnly,
  }) as const;

describe('runLinkedWorktreeInSandbox', () => {
  it("removal writes only the canonical's .git, under the agent overlays, and the worktree's parent", async () => {
    await runLinkedWorktreeInSandbox(removal(false), [data], 'example-agent-image:latest');

    const gitDir = path.join(canonical, '.git');
    const parent = path.dirname(worktree);
    expect(mounts().filter((mount) => !mount.endsWith(',readonly'))).toEqual([
      `type=bind,source=${gitDir},target=${gitDir}`,
      `type=bind,source=${parent},target=${parent}`,
    ]);
    for (const overlay of ['config', 'HEAD', 'index', 'hooks']) {
      const target = path.join(gitDir, overlay);
      if (fs.existsSync(target)) expect(mounts()).toContain(`type=bind,source=${target},target=${target},readonly`);
    }
    expect(mounts().some((mount) => mount.includes(`source=${canonical},`))).toBe(false);
  });

  it('decides with every mount read-only', async () => {
    await runLinkedWorktreeInSandbox(removal(true), [data], 'example-agent-image:latest');

    expect(mounts().length).toBeGreaterThan(0);
    expect(mounts().filter((mount) => !mount.endsWith(',readonly'))).toEqual([]);
  });

  it("deregistration mounts the owner's parent read-only, so a present owner is seen", async () => {
    const adminDir = git(worktree, 'rev-parse', '--absolute-git-dir').trim();
    await runLinkedWorktreeInSandbox(
      {
        op: 'deregister',
        canonical,
        adminDir,
        owner: worktree,
        expectedGitdir: 'x',
        requireIntegrationAncestor: false,
      },
      [data],
      'example-agent-image:latest',
    );

    const parent = path.dirname(worktree);
    expect(mounts()).toContain(`type=bind,source=${parent},target=${parent},readonly`);
  });

  it.each([
    ['a sandbox that cannot run', () => (runtime.fail = new Error('Unable to find image locally'))],
    ['no result line', () => (runtime.stdout = 'nothing\n')],
    ['an unknown verdict', () => (runtime.stdout = 'RESULT {"verdict":"delete-all","reason":"x"}\n')],
  ])('keeps everything on %s', async (_label, arrange) => {
    arrange();
    expect(await runLinkedWorktreeInSandbox(removal(false), [data])).toEqual({
      verdict: 'keep',
      reason: 'linked-sandbox-failed',
    });
  });

  it('refuses to deregister an owner outside the data root, which nothing here could look at', async () => {
    const adminDir = git(worktree, 'rev-parse', '--absolute-git-dir').trim();
    expect(
      await runLinkedWorktreeInSandbox(
        {
          op: 'deregister',
          canonical,
          adminDir,
          owner: '/workspace/worktrees/app',
          expectedGitdir: 'x',
          requireIntegrationAncestor: true,
        },
        [data],
      ),
    ).toEqual({ verdict: 'keep', reason: 'linked-sandbox-failed' });
    expect(runtime.calls.filter((args) => args[0] === 'run')).toEqual([]);
  });

  it('refuses a removal when the canonical has no index to hold read-only', async () => {
    fs.rmSync(path.join(canonical, '.git', 'index'));
    expect(await runLinkedWorktreeInSandbox(removal(false), [data])).toEqual({
      verdict: 'keep',
      reason: 'linked-sandbox-failed',
    });
    expect(runtime.calls.filter((args) => args[0] === 'run')).toEqual([]);
  });

  it('refuses a canonical outside the data root without starting a sandbox', async () => {
    const elsewhere = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'linked-elsewhere-')));
    try {
      expect(await runLinkedWorktreeInSandbox({ ...removal(false), canonical: elsewhere }, [data])).toEqual({
        verdict: 'keep',
        reason: 'linked-sandbox-failed',
      });
      expect(runtime.calls.filter((args) => args[0] === 'run')).toEqual([]);
    } finally {
      fs.rmSync(elsewhere, { recursive: true, force: true });
    }
  });
});
