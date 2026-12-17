import { execFileSync, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { repositoryConfigPath, safeGitArgs, safeGitEnv, safeGitFilterNames } from './safe-git.js';

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'safe-git-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** A repository whose README.md is stat-dirty and selected by the filter `name`, whose clean driver drops a sentinel. */
function repoWithFilter(name: string): { repo: string; sentinel: string } {
  const repo = path.join(root, 'repo');
  const sentinel = path.join(root, 'filter-ran');
  const driver = path.join(root, 'driver.sh');
  fs.writeFileSync(driver, `#!/bin/sh\ntouch ${sentinel}\ncat\n`, { mode: 0o755 });
  git(root, ['init', '-q', repo]);
  fs.writeFileSync(path.join(repo, 'README.md'), 'readme\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init']);
  git(repo, ['config', `filter.${name}.clean`, driver]);
  fs.writeFileSync(path.join(repo, '.git', 'info', 'attributes'), `* filter=${name}\n`);
  const old = new Date(Date.now() - 3_600_000);
  fs.utimesSync(path.join(repo, 'README.md'), old, old);
  return { repo, sentinel };
}

describe('safeGitArgs filter neutralization', () => {
  for (const [index, name] of ['plain', 'a=b', 'a=b=c', '=', 'dot.ted', '', 'a\u2028b', 'a\u2029b'].entries()) {
    it(`neutralizes repository filter fixture ${index + 1}`, () => {
      const { repo, sentinel } = repoWithFilter(name);
      const gitDir = path.join(repo, '.git');
      expect(safeGitFilterNames(gitDir, repo)).toEqual([name]);

      execFileSync('git', safeGitArgs(['-C', repo, 'status', '--porcelain'], repositoryConfigPath(gitDir)), {
        env: safeGitEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      expect(fs.existsSync(sentinel)).toBe(false);

      // The fixture is live: plain git runs the driver.
      fs.utimesSync(path.join(repo, 'README.md'), new Date(0), new Date(0));
      git(repo, ['status', '--porcelain']);
      expect(fs.existsSync(sentinel)).toBe(true);
    });
  }

  it('refuses a filter name it cannot carry verbatim', () => {
    const { repo, sentinel } = repoWithFilter('plain');
    const gitDir = path.join(repo, '.git');
    const config = repositoryConfigPath(gitDir);
    const invalid = Buffer.from([0xff]);
    fs.appendFileSync(
      config,
      Buffer.concat([Buffer.from('[filter "'), invalid, Buffer.from(`"]\n\tclean = touch ${sentinel}; cat\n`)]),
    );
    fs.writeFileSync(
      path.join(gitDir, 'info', 'attributes'),
      Buffer.concat([Buffer.from('* filter='), invalid, Buffer.from('\n')]),
    );

    git(repo, ['status', '--porcelain']);
    expect(fs.existsSync(sentinel)).toBe(true);

    expect(() => safeGitFilterNames(gitDir, repo)).toThrow(TypeError);
    expect(() => safeGitArgs(['status'], config)).toThrow(TypeError);
  });

  it('refuses to run when the override values are missing from the environment', () => {
    const { repo } = repoWithFilter('a=b');
    const gitDir = path.join(repo, '.git');
    expect(() =>
      execFileSync('git', safeGitArgs(['-C', repo, 'status', '--porcelain'], repositoryConfigPath(gitDir)), {
        env: { PATH: process.env.PATH },
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    ).toThrow(/missing environment variable/);
  });
});

describe('safeGitArgs config discovery', () => {
  it('stops reading the repository config at the timeout it is given', () => {
    const config = path.join(root, 'config');
    const fifo = path.join(root, 'included');
    execFileSync('mkfifo', [fifo]);
    fs.writeFileSync(config, `[include]\n\tpath = ${fifo}\n`);
    const started = Date.now();

    expect(() => safeGitArgs(['status'], config, [], { timeoutMs: 300 })).toThrow();
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe('safeGitEnv lazy fetch', () => {
  it("never runs a promisor remote's configured upload-pack for a missing object, even when a caller asks for it", () => {
    const executed = path.join(root, 'executed');
    const payload = path.join(root, 'payload.sh');
    fs.writeFileSync(payload, `#!/bin/sh\ntouch ${executed}\nexit 1\n`, { mode: 0o755 });
    const promised = path.join(root, 'promised');
    git(root, ['init', '-q', promised]);
    const repo = path.join(root, 'repo');
    git(root, ['init', '-q', repo]);
    git(repo, ['config', 'extensions.partialClone', 'promised']);
    git(repo, ['config', 'remote.promised.url', promised]);
    git(repo, ['config', 'remote.promised.promisor', 'true']);
    git(repo, ['config', 'remote.promised.uploadpack', payload]);

    const probe = spawnSync('git', safeGitArgs(['cat-file', '-t', '1'.repeat(40)]), {
      cwd: repo,
      env: safeGitEnv({ GIT_NO_LAZY_FETCH: '0' }),
      encoding: 'utf8',
    });

    expect(probe.status).not.toBe(0);
    expect(fs.existsSync(executed)).toBe(false);
  });
});
