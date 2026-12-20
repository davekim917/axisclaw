import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CONTAINER_IMAGE } from './config.js';
import { CONTAINER_RUNTIME_BIN } from './container-runtime.js';
import { allowSubprocess } from './test-hermeticity.js';
import { runSandbox } from './git-sandbox.js';
import { snapshotTopics, topicSnapshotMounts } from './topic-snapshot.js';

// Opt-in: it starts a real container from an agent image. The nightly ci-full sandbox-tests job builds one and runs it.
describe.skipIf(process.env.NANOCLAW_DOCKER_TESTS !== '1')('the topic snapshot in a real container', () => {
  const image = process.env.NANOCLAW_DOCKER_TEST_IMAGE ?? CONTAINER_IMAGE;
  let root: string;

  beforeAll(() => {
    allowSubprocess([CONTAINER_RUNTIME_BIN, 'git', 'tar']);
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'topic-snapshot-docker-')));
  });

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args], {
      cwd,
      encoding: 'utf8',
    }).trim();

  it('captures unpushed work in the sandbox, with a filter the checkout names left unrun', async () => {
    const data = path.join(root, 'data');
    const remote = path.join(root, 'remote.git');
    const seed = path.join(root, 'seed');
    git(root, 'init', '-q', '--bare', '-b', 'main', remote);
    git(root, 'clone', '-q', remote, seed);
    fs.writeFileSync(path.join(seed, 'app.txt'), 'base\n');
    git(seed, 'add', '-A');
    git(seed, 'commit', '-qm', 'base');
    git(seed, 'push', '-q', 'origin', 'main');
    const checkout = path.join(data, 'v2-topics', 'wg', 'topic-a', 'worktrees', 'app');
    fs.mkdirSync(path.dirname(checkout), { recursive: true });
    git(root, 'clone', '-q', remote, checkout);
    fs.writeFileSync(path.join(checkout, 'app.txt'), 'base\nunpushed\n');
    git(checkout, 'commit', '-qam', 'unpushed');
    fs.writeFileSync(path.join(checkout, 'app.txt'), 'base\nunpushed\nuncommitted edit\n');
    fs.writeFileSync(path.join(checkout, 'new-file.txt'), 'untracked\n');

    // A clean filter in the checkout's config; its output would land in the patch if the capture's Git ran it.
    const payload = path.join(checkout, '.git', 'payload.sh');
    fs.writeFileSync(payload, '#!/bin/sh\necho planted-filter-ran\ncat\n', { mode: 0o755 });
    git(checkout, 'config', 'filter.planted.clean', payload);
    fs.writeFileSync(path.join(checkout, '.git', 'info', 'attributes'), '* filter=planted\n');

    // A topic that is a linked worktree of the workgroup's canonical, as most live topics are.
    const canonical = path.join(data, 'repositories', 'wg', 'app');
    fs.mkdirSync(path.dirname(canonical), { recursive: true });
    git(root, 'clone', '-q', remote, canonical);
    const linked = path.join(data, 'v2-topics', 'wg', 'topic-b', 'worktrees', 'app');
    fs.mkdirSync(path.dirname(linked), { recursive: true });
    git(canonical, 'worktree', 'add', '-q', '-b', 'topic-b', linked, 'origin/main');
    fs.writeFileSync(path.join(linked, 'app.txt'), 'base\nlinked edit\n');

    // Tool caches beside the topics; a glob's `*` must not match a dot name under bun any more than under node.
    fs.mkdirSync(path.join(data, 'v2-topics', 'wg', 'topic-a', 'worktrees', '.pnpm-store'));

    const out = path.join(root, 'out');
    fs.mkdirSync(out);
    const result = await snapshotTopics({
      dataRoot: data,
      outDir: path.join(out, 'topics'),
      manifestPath: path.join(out, 'MANIFEST.txt'),
      patterns: [path.join(data, 'v2-topics', '*', '*', 'worktrees', '*')],
      timeoutMs: 60_000,
      maxUntrackedBytes: 1_000_000,
      image,
    });
    console.log(`topic snapshot in a real sandbox: ${result.sandboxMs} ms`);

    expect(result).toMatchObject({ captured: 2, unreadable: [], failures: [] });
    const files = fs.readdirSync(path.join(out, 'topics'), { recursive: true }).map(String);
    const tarball = files.find((name) => name.endsWith('-untracked.tgz'));
    const patches = files
      .filter((name) => name.endsWith('.patch.gz'))
      .map((name) => zlib.gunzipSync(fs.readFileSync(path.join(out, 'topics', name))).toString());
    expect(patches).toHaveLength(2);
    expect(patches.some((text) => text.includes('+uncommitted edit'))).toBe(true);
    expect(patches.some((text) => text.includes('+linked edit'))).toBe(true);
    expect(patches.filter((text) => text.includes('planted-filter-ran'))).toEqual([]);
    expect(execFileSync('tar', ['-tzf', path.join(out, 'topics', tarball!)], { encoding: 'utf8' })).toContain(
      'new-file.txt',
    );
    expect(files.some((name) => name.endsWith('.bundle'))).toBe(true);
    expect(fs.readFileSync(path.join(out, 'MANIFEST.txt'), 'utf8')).toContain(checkout);
    expect(fs.readdirSync(out).filter((name) => name.startsWith('.topic-snapshot-stage-'))).toEqual([]);
  }, 180_000);

  it("leaves a program running under one workgroup's snapshot mounts able to write only its staging dir, and blind to other workgroups", async () => {
    const data = path.join(root, 'mounts-data');
    const checkout = path.join(data, 'v2-topics', 'wg', 'topic-b', 'worktrees', 'app');
    const repository = path.join(data, 'repositories', 'wg', 'app');
    fs.mkdirSync(checkout, { recursive: true });
    fs.mkdirSync(repository, { recursive: true });
    const other = path.join(data, 'v2-topics', 'wg-other', 'topic', 'worktrees', 'app');
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(other, 'secret.txt'), 'other workgroup\n');
    const stage = fs.mkdtempSync(path.join(root, 'stage-'));
    const outside = path.join(root, 'outside');
    const targets = [path.join(checkout, 'probe'), path.join(repository, 'probe'), outside];
    const writes = targets.map((target) => `(printf x > '${target}') 2>/dev/null && echo 'wrote ${target}'`);

    const stdout = await runSandbox({
      name: 'nanoclaw-git-sandbox-topic-mounts-docker-test',
      image,
      mounts: topicSnapshotMounts(data, 'wg', stage),
      entrypoint: 'sh',
      argv: [
        '-c',
        [
          ...writes,
          `cat '${path.join(other, 'secret.txt')}' 2>/dev/null && echo 'read other workgroup'`,
          `printf x > '${stage}/control' && echo 'wrote control'`,
          'true',
        ].join('; '),
      ],
      timeoutMs: 60_000,
      memory: '256m',
      pids: 64,
      cpus: '1',
    });

    expect(stdout.trim().split('\n')).toEqual(['wrote control']);
    for (const target of targets) expect(fs.existsSync(target)).toBe(false);
  }, 120_000);
});
