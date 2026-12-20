import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CONTAINER_IMAGE } from './config.js';
import { CONTAINER_RUNTIME_BIN } from './container-runtime.js';
import { provenBindSource, runSandbox } from './git-sandbox.js';
import { refreshInSandbox, refreshSandboxMounts } from './modules/repository-workspaces/refresh-sandbox.js';
import { allowSubprocess } from './test-hermeticity.js';

// Opt-in: it starts a real container from an agent image. The nightly ci-full sandbox-tests job builds one and runs it.
describe.skipIf(process.env.NANOCLAW_DOCKER_TESTS !== '1')('the git sandbox in a real container', () => {
  // A worktree derives its own image name; this names an agent image that exists on the machine.
  const image = process.env.NANOCLAW_DOCKER_TEST_IMAGE ?? CONTAINER_IMAGE;
  let root: string;

  beforeAll(() => {
    allowSubprocess([CONTAINER_RUNTIME_BIN, 'git']);
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-sandbox-docker-')));
  });

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('runs a program the repository configures only inside the sandbox, where it reaches nothing but the mount', async () => {
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo);
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '-A'], { cwd: repo });
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'a'], { cwd: repo });
    const outside = path.join(root, 'outside-marker');
    const payload = path.join(repo, 'payload.sh');
    fs.writeFileSync(payload, `#!/bin/sh\ntouch '${outside}' '${path.join(repo, 'ran-inside')}'\nexit 1\n`, {
      mode: 0o755,
    });
    execFileSync('git', ['config', 'core.fsmonitor', payload], { cwd: repo });
    const later = new Date(Date.now() + 5_000);
    fs.utimesSync(path.join(repo, 'a.txt'), later, later);
    const source = provenBindSource(root, 'repo');

    await runSandbox({
      name: 'nanoclaw-git-sandbox-docker-test',
      image,
      mounts: [{ source, target: source, readonly: false }],
      entrypoint: 'sh',
      argv: ['-c', 'cd "$1" && git status --porcelain >/dev/null; true', 'sh', source],
      env: { HOME: '/tmp' },
      timeoutMs: 60_000,
      memory: '256m',
      pids: 64,
      cpus: '1',
    });

    expect(fs.existsSync(path.join(repo, 'ran-inside'))).toBe(true);
    expect(fs.existsSync(outside)).toBe(false);
  }, 60_000);

  /** A canonical one commit behind its origin, with a planted filter, hook and fsmonitor, and all four overlay paths. */
  function plantedCanonical(): { canonical: string; ahead: string } {
    const run = (cwd: string, ...args: string[]) =>
      execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args], {
        cwd,
        encoding: 'utf8',
      }).trim();
    const base = fs.mkdtempSync(path.join(root, 'refresh-'));
    const remote = path.join(base, 'remote.git');
    const seed = path.join(base, 'seed');
    run(base, 'init', '-q', '--bare', '-b', 'main', remote);
    run(base, 'clone', '-q', remote, seed);
    fs.writeFileSync(path.join(seed, 'tracked.txt'), 'one\n');
    run(seed, 'add', '-A');
    run(seed, 'commit', '-qm', 'one');
    run(seed, 'push', '-q', 'origin', 'main');
    const canonical = path.join(base, 'canonical');
    run(base, 'clone', '-q', remote, canonical);
    fs.writeFileSync(path.join(seed, 'tracked.txt'), 'two\n');
    run(seed, 'commit', '-qam', 'two');
    run(seed, 'push', '-q', 'origin', 'main');
    run(canonical, 'fetch', '-q', 'origin');
    // Packed, so a refresh that rewrote packs (and broke the clones hardlinking them) would show.
    run(canonical, 'repack', '-qad');
    const ahead = run(canonical, 'rev-parse', 'refs/remotes/origin/main');

    const gitDir = path.join(canonical, '.git');
    const payload = path.join(gitDir, 'payload.sh');
    fs.writeFileSync(payload, '#!/bin/sh\ntouch "$(dirname "$0")/ran-$1"\ncat\n', { mode: 0o755 });
    run(canonical, 'config', 'filter.planted.clean', `${payload} clean`);
    run(canonical, 'config', 'filter.planted.smudge', `${payload} smudge`);
    run(canonical, 'config', 'core.fsmonitor', `${payload} fsmonitor`);
    fs.writeFileSync(path.join(gitDir, 'info', 'attributes'), '* filter=planted\n');
    fs.writeFileSync(path.join(gitDir, 'hooks', 'post-checkout'), `#!/bin/sh\n${payload} hook\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(gitDir, 'commondir'), '.\n');
    fs.mkdirSync(path.join(gitDir, 'objects', 'info'), { recursive: true });
    const later = new Date(Date.now() + 5_000);
    fs.utimesSync(path.join(canonical, 'tracked.txt'), later, later);
    return { canonical, ahead };
  }

  it('refreshes a canonical with the real script and all four read-only overlays, running none of its programs', async () => {
    const { canonical, ahead } = plantedCanonical();
    const gitDir = path.join(canonical, '.git');
    const packDir = path.join(gitDir, 'objects', 'pack');
    const packs = () =>
      fs
        .readdirSync(packDir)
        .filter((name) => name.endsWith('.pack'))
        .map((name) => [name, fs.statSync(path.join(packDir, name)).ino]);
    const packsBefore = packs();

    const started = Date.now();
    const result = await refreshInSandbox(canonical, image);
    console.log(`refresh in a real sandbox: ${Date.now() - started} ms`);

    expect(result).toEqual({ oid: ahead, ref: 'refs/remotes/origin/main' });
    expect(fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim()).toBe(ahead);
    expect(fs.readFileSync(path.join(canonical, 'tracked.txt'), 'utf8')).toBe('two\n');
    expect(fs.readdirSync(gitDir).filter((name) => name.startsWith('ran-'))).toEqual([]);
    expect(packsBefore.length).toBeGreaterThan(0);
    expect(packs()).toEqual(packsBefore);
  }, 120_000);

  it('surfaces the script refusal for a canonical with local modifications, leaving it as it was', async () => {
    const { canonical } = plantedCanonical();
    fs.writeFileSync(path.join(canonical, 'untracked.txt'), 'local\n');
    const headBefore = fs.readFileSync(path.join(canonical, '.git', 'HEAD'), 'utf8');

    await expect(refreshInSandbox(canonical, image)).rejects.toThrow(
      'canonical repository refresh refused: it has local modifications',
    );

    expect(fs.readFileSync(path.join(canonical, '.git', 'HEAD'), 'utf8')).toBe(headBefore);
  }, 120_000);

  it('leaves a program running under the refresh mounts unable to change the four overlays, while .git stays writable', async () => {
    const { canonical } = plantedCanonical();
    const gitDir = path.join(canonical, '.git');
    const overlays = ['config', 'commondir', 'hooks/post-checkout', 'objects/info/probe'];
    const before = overlays.map(
      (name) => fs.existsSync(path.join(gitDir, name)) && fs.readFileSync(path.join(gitDir, name), 'utf8'),
    );
    const writes = overlays.map((name) => `(printf x >> "$1/.git/${name}") 2>/dev/null && echo "wrote ${name}"`);

    const stdout = await runSandbox({
      name: 'nanoclaw-git-sandbox-overlay-docker-test',
      image,
      mounts: refreshSandboxMounts(canonical),
      entrypoint: 'sh',
      argv: [
        '-c',
        [...writes, 'printf x > "$1/.git/control" && echo "wrote control"', 'true'].join('; '),
        'sh',
        canonical,
      ],
      timeoutMs: 60_000,
      memory: '256m',
      pids: 64,
      cpus: '1',
    });

    expect(stdout.trim().split('\n')).toEqual(['wrote control']);
    expect(
      overlays.map(
        (name) => fs.existsSync(path.join(gitDir, name)) && fs.readFileSync(path.join(gitDir, name), 'utf8'),
      ),
    ).toEqual(before);
  }, 120_000);
});
