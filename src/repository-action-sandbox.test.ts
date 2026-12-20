import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({ calls: [] as string[][], stdout: '' }));
vi.mock('./container-runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./container-runtime.js')>()),
  runRuntime: async (args: string[]) => {
    runtime.calls.push(args);
    return args[0] === 'run' ? runtime.stdout : '';
  },
}));

import { RepositoryActionContractError, runRepositoryActionInSandbox } from './repository-action-sandbox.js';

let data: string;
let canonical: string;
let staging: string;
let worktree: string;
const binds = () => runtime.calls.find((args) => args[0] === 'run')!.filter((arg) => arg.startsWith('type=bind,'));
const writable = () => binds().filter((arg) => !arg.endsWith(',readonly'));
const dataMounts = () => binds().filter((arg) => arg.includes(data));

beforeEach(() => {
  runtime.calls = [];
  data = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'repository-action-sandbox-')));
  canonical = path.join(data, 'repositories', 'wg', 'app');
  fs.mkdirSync(path.join(canonical, '.git'), { recursive: true });
  for (const name of ['HEAD', 'index', 'config']) fs.writeFileSync(path.join(canonical, '.git', name), '');
  staging = path.join(data, 'v2-sessions', 's1', 'repository-staging', 'r1', 'app');
  fs.mkdirSync(staging, { recursive: true });
  worktree = path.join(data, 'v2-topics', 'wg', 'thread-a', 'worktrees', 'app');
  fs.mkdirSync(worktree, { recursive: true });
});

afterEach(() => {
  fs.rmSync(data, { recursive: true, force: true });
});

describe('runRepositoryActionInSandbox', () => {
  it('inspects a clone read-only', async () => {
    runtime.stdout = 'RESULT {"op":"inspect-clone","refused":null}\n';
    await runRepositoryActionInSandbox({ op: 'inspect-clone', path: staging, clean: true }, [path.dirname(staging)]);
    expect(dataMounts()).toEqual([`type=bind,source=${staging},target=${staging},readonly`]);
    expect(writable()).toEqual([]);
  });

  it('detaches with only the staging clone writable', async () => {
    runtime.stdout = `RESULT {"op":"detach","refused":null,"head":"${'a'.repeat(40)}"}\n`;
    await runRepositoryActionInSandbox({ op: 'detach', path: staging }, [path.dirname(staging)]);
    expect(writable()).toEqual([`type=bind,source=${staging},target=${staging}`]);
  });

  it('checks a transfer with the canonical and the source read-only', async () => {
    runtime.stdout = 'RESULT {"op":"transfer-check","refused":null}\n';
    await runRepositoryActionInSandbox({ op: 'transfer-check', canonical, source: worktree }, [data]);
    expect(writable()).toEqual([]);
    expect(dataMounts()).toEqual([
      `type=bind,source=${canonical},target=${canonical},readonly`,
      `type=bind,source=${worktree},target=${worktree},readonly`,
    ]);
  });

  it("relinks with only the canonical's .git writable, under the agent overlays, and the worktree read-only", async () => {
    runtime.stdout = 'RESULT {"op":"relink","refused":null}\n';
    const gitDir = path.join(canonical, '.git');
    await runRepositoryActionInSandbox({ op: 'relink', canonical, worktree, previous: '/gone' }, [data]);
    expect(writable()).toEqual([`type=bind,source=${gitDir},target=${gitDir}`]);
    for (const name of ['HEAD', 'index', 'config']) {
      expect(dataMounts()).toContain(`type=bind,source=${gitDir}/${name},target=${gitDir}/${name},readonly`);
    }
    expect(dataMounts()).toContain(`type=bind,source=${worktree},target=${worktree},readonly`);
    expect(dataMounts().some((mount) => mount.includes(`source=${canonical},`))).toBe(false);
  });

  it('refuses a relink when the canonical has no index to hold read-only, without starting a sandbox', async () => {
    fs.rmSync(path.join(canonical, '.git', 'index'));
    await expect(
      runRepositoryActionInSandbox({ op: 'relink', canonical, worktree, previous: '/gone' }, [data]),
    ).rejects.toThrow(/no index to hold read-only/);
    expect(runtime.calls).toEqual([]);
  });

  it('refuses a path outside its roots without starting a sandbox', async () => {
    await expect(
      runRepositoryActionInSandbox({ op: 'detach', path: staging }, [path.join(data, 'repositories')]),
    ).rejects.toThrow(/outside its roots/);
    expect(runtime.calls).toEqual([]);
  });

  it.each([
    [
      'a step that failed inside',
      'RESULT {"op":"failed","error":"checkout failed"}\n',
      /failed in the sandbox: checkout failed/,
    ],
    ['an unknown refusal', 'RESULT {"op":"detach","refused":"maybe","head":null}\n', /malformed result/],
    ['a detach with no commit', 'RESULT {"op":"detach","refused":null,"head":"HEAD"}\n', /malformed result/],
    [
      'an answer to another operation',
      'RESULT {"op":"inspect-clone","refused":null}\n',
      /answered inspect-clone to detach/,
    ],
    ['no result', 'nothing\n', /printed no result/],
  ])('throws on %s, so nothing moves', async (_label, stdout, error) => {
    runtime.stdout = stdout;
    await expect(runRepositoryActionInSandbox({ op: 'detach', path: staging }, [data])).rejects.toThrow(error);
  });

  describe('checkout-inspect', () => {
    const inspect = (requestId: string) =>
      runRepositoryActionInSandbox(
        {
          op: 'checkout-inspect',
          requestId,
          canonical,
          branch: 'feat',
          checkouts: [{ path: worktree, linked: true }],
        },
        [data],
      );
    const answer = (result: Record<string, unknown>) => {
      runtime.stdout = `RESULT ${JSON.stringify({ op: 'checkout-inspect', ...result })}\n`;
    };
    const valid = {
      refused: null,
      branchValid: true,
      originHead: 'refs/remotes/origin/main',
      checkouts: [{ path: '/x', branch: 'feat', commonDirIsCanonical: true }],
    };

    it('mounts the canonical and each checkout read-only, in a sandbox of its own per request', async () => {
      answer(valid);
      await inspect('repo-1789000000000-00000000000000b1');
      expect(writable()).toEqual([]);
      expect(dataMounts()).toEqual([
        `type=bind,source=${canonical},target=${canonical},readonly`,
        `type=bind,source=${worktree},target=${worktree},readonly`,
      ]);
      await inspect('repo-1789000000000-00000000000000b2');
      const names = runtime.calls.filter((args) => args[0] === 'run').map((args) => args[args.indexOf('--name') + 1]);
      expect(names).toHaveLength(2);
      expect(names[0]).not.toBe(names[1]);
    });

    it.each<[string, Record<string, unknown>]>([
      [
        'a read with both a branch and a reason it is unreadable',
        { ...valid, checkouts: [{ path: '/x', branch: 'feat', unreadable: 'x' }] },
      ],
      ['an origin/HEAD outside origin', { ...valid, originHead: '--delete' }],
      [
        'a refusal that still answers for checkouts',
        { ...valid, refused: 'not-normal-clone', branchValid: null, originHead: null },
      ],
      ['no checkouts list', { refused: null, branchValid: true, originHead: null }],
    ])('refuses an answer with %s, as a contract error', async (_label, result) => {
      answer(result);
      await expect(inspect('repo-1789000000000-00000000000000b3')).rejects.toBeInstanceOf(
        RepositoryActionContractError,
      );
    });

    it('refuses a checkout path outside its roots, as a contract error, before any run', async () => {
      await expect(
        runRepositoryActionInSandbox(
          {
            op: 'checkout-inspect',
            requestId: 'repo-1789000000000-00000000000000b4',
            canonical,
            branch: null,
            checkouts: [],
          },
          [path.join(data, 'v2-topics')],
        ),
      ).rejects.toBeInstanceOf(RepositoryActionContractError);
      expect(runtime.calls.filter((args) => args[0] === 'run')).toEqual([]);
    });
  });
});
