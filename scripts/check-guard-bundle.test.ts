import { execFileSync, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  createBootstrapCheckout,
  commitAll,
  guardBundleSource,
  writeBootstrapFiles,
} from '../src/test-fixtures/bootstrap-checkout.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let tmp: string;
let home: string;
let bin: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-bundle-gate-'));
  home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
  fs.copyFileSync(path.join(root, 'src/test-fixtures/fake-container-runtime.mjs'), path.join(bin, 'docker'));
  fs.chmodSync(path.join(bin, 'docker'), 0o755);
  // The gate validates with the agent-runner source of the project it runs from.
  fs.symlinkSync(path.join(root, 'container'), path.join(tmp, 'container'));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** The gate as deploy.sh runs it, from a project root of its own so its snapshot store is the test's. */
function gate(): { status: number | null; output: string; stdout: string } {
  const bun = execFileSync('which', ['bun'], { encoding: 'utf-8' }).trim();
  const run = spawnSync(path.join(root, 'node_modules/.bin/tsx'), [path.join(root, 'scripts/check-guard-bundle.ts')], {
    cwd: tmp,
    env: {
      HOME: home,
      PATH: `${bin}:${path.dirname(bun)}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
      FAKE_DOCKER_IMAGE_ID: 'sha256:test-image',
      FAKE_DOCKER_CLAUDE: path.join(
        root,
        `container/agent-runner/node_modules/@anthropic-ai/claude-agent-sdk-linux-${process.arch}/claude`,
      ),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
    encoding: 'utf-8',
    timeout: 120_000,
  });
  return { status: run.status, output: run.stdout + run.stderr, stdout: run.stdout };
}

describe('the deploy guard-snapshot gate', () => {
  it('refuses without a bootstrap checkout', () => {
    const { status, output } = gate();
    expect(status).toBe(1);
    expect(output).toContain('guard snapshot: check could not run: no bootstrap checkout');
  });

  it('refuses a checkout whose bundle lets rm -rf / through', () => {
    const checkout = path.join(home, 'plugins', 'bootstrap');
    createBootstrapCheckout(checkout);
    writeBootstrapFiles(checkout, {
      'plugins/workflow-agents/hooks/guards/guard-core.mjs': guardBundleSource("() => ({ action: 'allow' })"),
    });
    commitAll(checkout, 'allow everything');
    const { status, output } = gate();
    expect(status).toBe(1);
    expect(output).toMatch(/guard snapshot: snapshot failed validation: .*rm -rf \/ got/);
  });

  it('passes a checkout whose guards pass in the agent image', () => {
    const commit = createBootstrapCheckout(path.join(home, 'plugins', 'bootstrap'));
    const { status, stdout } = gate();
    expect([status, stdout.trim().split('\n').at(-1)]).toEqual([
      0,
      expect.stringMatching(
        new RegExp(`^guard snapshot: snapshot [0-9a-f]{12} of ${commit.slice(0, 12)} passed in the agent image$`),
      ),
    ]);
  });

  it('runs after the agent image is built and before the restart, and a refusal fails the deploy', () => {
    const script = fs.readFileSync(path.join(root, 'scripts', 'deploy.sh'), 'utf-8');
    const at = script.indexOf('if ! node_modules/.bin/tsx scripts/check-guard-bundle.ts');
    expect(at).toBeGreaterThan(script.indexOf('if ! pnpm run build'));
    expect(at).toBeGreaterThan(script.indexOf('./container/build.sh "$SPAWN_TAG"'));
    expect(at).toBeLessThan(script.indexOf('Build complete, restarting'));
    expect(script.slice(at, script.indexOf('fi', at))).toContain('exit 1');
  });

  it.each([
    ['holds', 0, 'running agent image check\nchecked candidate without the lock\ndeploy goes on'],
    ['does not hold', 1, 'running agent image check\nchecked candidate without the lock\nfailed agent image check'],
  ])('asks the built image first whether its own policy holds: it %s', (_label, exitCode, printed) => {
    const script = fs.readFileSync(path.join(root, 'scripts', 'deploy.sh'), 'utf-8');
    const from = script.indexOf('write_status "running" "agent image check"');
    expect(from).toBeGreaterThan(script.indexOf('./container/build.sh "$SPAWN_TAG"'));
    expect(from).toBeLessThan(script.indexOf('if ! node_modules/.bin/tsx scripts/check-guard-bundle.ts'));
    const check = script.slice(from, script.indexOf('\n  fi\n', from) + '\n  fi\n'.length);
    fs.rmSync(path.join(tmp, 'container'));
    fs.mkdirSync(path.join(tmp, 'container'));
    fs.writeFileSync(
      path.join(tmp, 'container/claude-review-wrapper.test.sh'),
      `#!/bin/sh\nif [ -e /proc/$$/fd/9 ]; then lock=with; else lock=without; fi\necho "checked $1 $lock the lock"\nexit ${exitCode}\n`,
      { mode: 0o755 },
    );
    const probe = path.join(tmp, 'probe.sh');
    fs.writeFileSync(
      probe,
      `exec 9>lock; LOG=log; SPAWN_CANDIDATE_IMAGE=candidate; write_status() { echo "$1 $2" >> "$LOG"; }\n${check}\necho "deploy goes on" >> "$LOG"\n`,
    );
    const run = spawnSync('bash', [probe], { cwd: tmp, encoding: 'utf-8' });
    expect([run.status, fs.readFileSync(path.join(tmp, 'log'), 'utf-8').trim()]).toEqual([exitCode, printed]);
  });
});
