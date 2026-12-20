import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { checkoutProofDataMounts, proveCheckoutInSandbox } from './checkout-proof-worker.js';
import { CONTAINER_IMAGE } from './config.js';
import { CONTAINER_RUNTIME_BIN } from './container-runtime.js';
import { runSandbox, sandboxedEntryMounts } from './git-sandbox.js';
import { allowSubprocess } from './test-hermeticity.js';

// Opt-in: it starts a real container from an agent image. The nightly ci-full sandbox-tests job builds one and runs it.
describe.skipIf(process.env.NANOCLAW_DOCKER_TESTS !== '1')('the checkout proof in a real container', () => {
  const image = process.env.NANOCLAW_DOCKER_TEST_IMAGE ?? CONTAINER_IMAGE;
  let root: string;
  let data: string;

  beforeAll(() => {
    allowSubprocess([CONTAINER_RUNTIME_BIN, 'git']);
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-proof-docker-')));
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

  /** A topic clone, clean and pushed, under data/v2-topics. */
  function pushedClone(name: string): string {
    const remote = path.join(root, `${name}.git`);
    const seed = path.join(root, `${name}-seed`);
    git(root, 'init', '-q', '--bare', '-b', 'main', remote);
    git(root, 'clone', '-q', remote, seed);
    fs.writeFileSync(path.join(seed, 'app.txt'), 'base\n');
    git(seed, 'add', '-A');
    git(seed, 'commit', '-qm', 'base');
    git(seed, 'push', '-q', 'origin', 'main');
    const checkout = path.join(data, 'v2-topics', 'wg', name, 'worktrees', 'app');
    fs.mkdirSync(path.dirname(checkout), { recursive: true });
    git(root, 'clone', '-q', remote, checkout);
    return checkout;
  }
  const prove = (checkout: string, inheritedTags: ReadonlyMap<string, string> | null = null) =>
    proveCheckoutInSandbox({ path: checkout, shape: 'clone', inheritedTags, liveTopic: true }, [data], image);

  it('proves a clean pushed clone disposable, and refuses one with an edit or an unpushed commit', async () => {
    const clean = pushedClone('clean');
    const dirty = pushedClone('dirty');
    fs.writeFileSync(path.join(dirty, 'app.txt'), 'base\nedit\n');
    const unpushed = pushedClone('unpushed');
    fs.writeFileSync(path.join(unpushed, 'app.txt'), 'base\nlocal\n');
    git(unpushed, 'commit', '-qam', 'local');

    const started = Date.now();
    const verdicts = [await prove(clean), await prove(dirty), await prove(unpushed)];
    console.log(`three checkout proofs in a real sandbox: ${Date.now() - started} ms`);

    expect(verdicts.map((verdict) => verdict.ok)).toEqual([true, false, false]);
    expect(verdicts[0]!.reason).toBe('clean-and-pushed');
  }, 120_000);

  it('carries an inherited-tags record too large for one argument into the proof, which then exempts those tags', async () => {
    const checkout = pushedClone('tagged');
    // The tag holds a commit no remote has, as a tag the clone inherited from its canonical can.
    fs.writeFileSync(path.join(checkout, 'app.txt'), 'base\ntagged\n');
    git(checkout, 'commit', '-qam', 'tagged');
    git(checkout, 'tag', 'v-inherited');
    git(checkout, 'reset', '-q', '--hard', 'HEAD~1');
    const oid = git(checkout, 'rev-parse', 'refs/tags/v-inherited');
    const tags = new Map<string, string>(
      Array.from({ length: 4_000 }, (_, i) => [`refs/tags/padding-${i}`, 'f'.repeat(40)] as const),
    );
    tags.set('refs/tags/v-inherited', oid);
    expect(JSON.stringify([...tags]).length).toBeGreaterThan(128 * 1024);

    expect((await prove(checkout)).ok).toBe(false);
    expect(await prove(checkout, tags)).toEqual({ ok: true, reason: 'clean-and-pushed' });
  }, 120_000);

  it('neutralises a clean filter the clone configures, which would otherwise make it read as edited', async () => {
    const checkout = pushedClone('filtered');
    const payload = path.join(checkout, '.git', 'payload.sh');
    fs.writeFileSync(payload, '#!/bin/sh\necho planted-filter-ran\ncat\n', { mode: 0o755 });
    git(checkout, 'config', 'filter.planted.clean', payload);
    fs.writeFileSync(path.join(checkout, '.git', 'info', 'attributes'), '* filter=planted\n');
    const later = new Date(Date.now() + 5_000);
    fs.utimesSync(path.join(checkout, 'app.txt'), later, later);

    expect(await prove(checkout)).toEqual({ ok: true, reason: 'clean-and-pushed' });
  }, 120_000);

  it('leaves a program running under the proof mounts unable to write the checkout or the source', async () => {
    const checkout = pushedClone('mounts');
    const requestDir = fs.mkdtempSync(path.join(root, 'request-'));
    const targets = [
      path.join(checkout, 'probe'),
      path.join(checkout, '.git', 'probe'),
      '/opt/nanoclaw/src/probe',
      '/opt/nanoclaw-request/probe',
    ];
    const writes = targets.map((target) => `(printf x > '${target}') 2>/dev/null && echo 'wrote ${target}'`);

    const stdout = await runSandbox({
      name: 'nanoclaw-git-sandbox-proof-mounts-docker-test',
      image,
      mounts: sandboxedEntryMounts(requestDir, checkoutProofDataMounts(checkout, 'clone', [data])),
      entrypoint: 'sh',
      argv: ['-c', [...writes, "printf x > /tmp/control && echo 'wrote control'", 'true'].join('; ')],
      timeoutMs: 60_000,
      memory: '256m',
      pids: 64,
      cpus: '1',
    });

    expect(stdout.trim().split('\n')).toEqual(['wrote control']);
    for (const target of targets.slice(0, 2)) expect(fs.existsSync(target)).toBe(false);
    expect(fs.readdirSync(requestDir)).toEqual([]);
  }, 120_000);
});
