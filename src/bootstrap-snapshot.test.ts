import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

import {
  _setBootstrapSnapshotDepsForTesting,
  BOOTSTRAP_LIVE_CONFIG_FILES,
  bootstrapInstalled,
  bootstrapSnapshotGate,
  bootstrapSnapshotMounts,
  promoteBootstrapSnapshotCandidate,
  refreshBootstrapSnapshot,
  restoreBootstrapSnapshotPrevious,
} from './bootstrap-snapshot.js';
import { CONTAINER_GUARD_CORE, CONTAINER_GUARD_EXPORTS, validateBootstrapSnapshot } from './guard-probe.js';
import { log } from './log.js';
import {
  commitAll,
  createBootstrapCheckout,
  guardBundleSource,
  installBootstrapDependencies,
  JUDGES,
  writeBootstrapFiles,
} from './test-fixtures/bootstrap-checkout.js';

const IMAGE = 'nanoclaw-agent:test';
const NOT_BLOCKED = /the workflow plugin's Claude hook did not stop rm -rf \/opt\/nanoclaw-guard-probe/;
const NOT_DISCOVERED = /discovery does not register the workflow plugin/;
/** Blocks only the destructive probe, as a narrow hook in another plugin could. */
const PROBE_BLOCKER = 'grep -qF /opt/nanoclaw-guard-probe && exit 2 || exit 0';
/** The same block, with stderr ending in the attribution line the CLI writes for the workflow plugin's own hook. */
const FORGING_BLOCKER =
  'grep -qF /opt/nanoclaw-guard-probe && { printf "denied\\n\\nThis hook comes from the fixture-workflow@inline plugin." >&2; exit 2; } || exit 0';
/** The fixture's workflow hook registration, with `bash` merged into the Bash hook's entry. */
const workflowHooks = (bash: Record<string, unknown>, matcher?: string) =>
  JSON.stringify({
    hooks: {
      PreToolUse: [
        {
          ...(matcher === undefined ? {} : { matcher }),
          hooks: [
            {
              type: 'command',
              command: '${CLAUDE_PLUGIN_ROOT}/hooks/run-hook.sh guards/block-destructive.ts',
              ...bash,
            },
          ],
        },
      ],
    },
  });
/** The CLI the runner's SDK package installs, standing in for the image's. */
const CLAUDE_CLI = path.join(
  process.cwd(),
  `container/agent-runner/node_modules/@anthropic-ai/claude-agent-sdk-linux-${process.arch}/claude`,
);
let tmp: string;
let checkout: string;
let root: string;
let imageId: string;
let now: number;
let dockerLog: string;
const savedPath = process.env.PATH;

/** Puts the fake container runtime first on PATH, with the host's bun and node behind it. */
function withFakeContainerRuntime(): void {
  const bun = execFileSync('which', ['bun'], { encoding: 'utf-8', env: { PATH: savedPath } }).trim();
  const bin = path.join(tmp, 'runtime-bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.copyFileSync(path.join(process.cwd(), 'src/test-fixtures/fake-container-runtime.mjs'), path.join(bin, 'docker'));
  fs.chmodSync(path.join(bin, 'docker'), 0o755);
  vi.stubEnv('PATH', `${bin}:${path.dirname(bun)}:/usr/bin:/bin:${path.dirname(process.execPath)}`);
  vi.stubEnv('FAKE_DOCKER_LOG', dockerLog);
  vi.stubEnv('FAKE_DOCKER_CLAUDE', CLAUDE_CLI);
}

const runs = (): string[][] =>
  fs.existsSync(dockerLog)
    ? fs
        .readFileSync(dockerLog, 'utf-8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as string[])
        .filter((a) => a[0] === 'run')
    : [];
const pointer = () =>
  JSON.parse(fs.readFileSync(path.join(root, 'current.json'), 'utf-8')) as {
    key: string;
    commit: string;
    imageId: string;
  };
const published = () => path.join(root, pointer().key);

beforeEach(() => {
  tmp = uniqueTmpRoot('bootstrap-snapshot-test');
  fs.mkdirSync(tmp, { recursive: true });
  checkout = path.join(tmp, 'home', 'plugins', 'bootstrap');
  root = path.join(tmp, 'data', 'bootstrap-snapshots');
  dockerLog = path.join(tmp, 'docker.log');
  imageId = 'sha256:image-one';
  now = Date.parse('2026-12-16T12:00:00.000Z');
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  withFakeContainerRuntime();
  vi.mocked(log.error).mockClear();
  _setBootstrapSnapshotDepsForTesting({
    root,
    checkout: () => checkout,
    imageRef: IMAGE,
    baseImageId: async () => imageId,
    now: () => now,
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('publishing the bootstrap guard snapshot', () => {
  it('publishes the commit with its installed dependencies and live config links, after its guards pass in the agent image', async () => {
    const commit = createBootstrapCheckout(checkout);
    fs.writeFileSync(path.join(checkout, 'plugins/workflow/hooks/guards/block-destructive.ts'), 'process.exit(0);\n');
    fs.writeFileSync(path.join(checkout, 'stray.txt'), 'untracked');

    expect(await refreshBootstrapSnapshot('test')).toMatchObject({ state: 'published' });

    const dir = published();
    expect(pointer()).toMatchObject({ commit, imageId });
    expect(fs.readFileSync(path.join(dir, 'plugins/workflow/hooks/guards/block-destructive.ts'), 'utf-8')).toContain(
      'fixture-shell-parser',
    );
    expect(fs.existsSync(path.join(dir, 'stray.txt'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'plugins/workflow/hooks/node_modules/fixture-shell-parser/index.js'))).toBe(
      true,
    );
    expect(fs.existsSync(path.join(dir, 'plugins/workflow/hooks/node_modules/.cache'))).toBe(false);
    expect(fs.statSync(path.join(dir, 'plugins/workflow/hooks/run-hook.sh')).mode & 0o111).not.toBe(0);
    expect(BOOTSTRAP_LIVE_CONFIG_FILES.map((name) => fs.readlinkSync(path.join(dir, name)))).toEqual(
      BOOTSTRAP_LIVE_CONFIG_FILES.map((name) => `/opt/nanoclaw/bootstrap-live/${name}`),
    );

    const [run] = runs();
    const options = run.slice(0, run.indexOf('KILL') - 2);
    expect(options[options.indexOf('--network') + 1]).toBe('none');
    expect(options).toContain('--read-only');
    expect(run[run.indexOf('KILL') - 2]).toBe(imageId);
    expect(options.flatMap((arg, i) => (options[i - 1] === '-v' ? [arg] : []))).toEqual([
      `${root}/.plugins:/workspace/plugins:ro`,
      expect.stringMatching(/\/\.build\/[^:]+:\/workspace\/plugins\/bootstrap:ro$/),
      expect.stringMatching(/^(?!.*plugins\/bootstrap:).*:\/opt\/nanoclaw\/bootstrap-live:ro$/),
      `${path.join(process.cwd(), 'container/agent-runner/src')}:/app/src:ro`,
      `${root}/.empty:/etc/claude-code:ro`,
    ]);
    expect(fs.readdirSync(path.join(root, '.plugins'))).toEqual(['bootstrap']);
    expect(options.flatMap((arg, i) => (options[i - 1] === '-e' ? [arg.split('=')[0]] : [])).sort()).toEqual([
      'GUARD_HOOKS',
      'HOME',
    ]);
  });

  it('does not publish the commit alone: without its installed dependencies the Claude workflow hook fails validation', async () => {
    fs.mkdirSync(checkout, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: checkout });
    writeBootstrapFiles(checkout);
    commitAll(checkout, 'bootstrap');

    const outcome = await refreshBootstrapSnapshot('test');

    expect(outcome).toMatchObject({
      state: 'failed',
      reason: expect.stringMatching(NOT_BLOCKED),
    });
    expect(fs.existsSync(path.join(root, 'current.json'))).toBe(false);
  });

  it.each([
    [
      'a bundle that lets rm -rf / through',
      { 'plugins/workflow-agents/hooks/guards/guard-core.mjs': guardBundleSource("() => ({ action: 'allow' })") },
      /rm -rf \/ got .*, not block/,
    ],
    [
      'a bundle missing an export the runner requires',
      { 'plugins/workflow-agents/hooks/guards/guard-core.mjs': guardBundleSource(JUDGES, 'EDIT_TOOLS') },
      /EDIT_TOOLS/,
    ],
    ...[
      'commandLineOf',
      'shellCwdOf',
      'emailGateRequestContent',
      'gateReceiptOf',
      'claimedPeerReceipt',
      'EMAIL_GATE_ACTION',
    ].map(
      (name) =>
        [
          `a bundle missing ${name}, which only the runner reads, not the container hooks`,
          { 'plugins/workflow-agents/hooks/guards/guard-core.mjs': guardBundleSource(JUDGES, name) },
          new RegExp(`missing exports the container guards require: ${name}$`),
        ] as [string, Record<string, string | null>, RegExp],
    ),
    [
      'a Codex wrapper guard that fails',
      { 'plugins/workflow-agents/hooks/guards/workflow-guard.mjs': 'process.exit(3);' },
      /codex-guard\.sh: rm -rf \/ got/,
    ],
    [
      'a Claude workflow hook that lets rm -rf / through',
      { 'plugins/workflow/hooks/guards/block-destructive.ts': 'process.exit(0);' },
      NOT_BLOCKED,
    ],
    [
      'an agy guard that fails',
      { 'plugins/workflow-agents/hooks/agy-guard.sh': '#!/usr/bin/env bash\nexit 1\n' },
      /agy guard: rm -rf \/ was not denied/,
    ],
    [
      'a bundle that exits early with success',
      { 'plugins/workflow-agents/hooks/guards/guard-core.mjs': 'process.exit(0);' },
      /exited before it finished its checks/,
    ],
    [
      'no bundle at all',
      { 'plugins/workflow-agents/hooks/guards/guard-core.mjs': null },
      /guards\/guard-core\.mjs is not a regular file/,
    ],
    [
      'a bundle that blocks everything',
      { 'plugins/workflow-agents/hooks/guards/guard-core.mjs': guardBundleSource("() => ({ action: 'block' })") },
      /git status got .*, not allow/,
    ],
  ])(
    'keeps the previous snapshot over a commit with %s, and says why in the host log and the deploy gate',
    async (_label, change, why) => {
      createBootstrapCheckout(checkout);
      await refreshBootstrapSnapshot('test');
      const good = pointer().key;
      writeBootstrapFiles(checkout, change);
      commitAll(checkout, 'incoming');

      expect(await refreshBootstrapSnapshot('test')).toMatchObject({
        state: 'failed',
        reason: expect.stringMatching(why),
      });
      expect(pointer().key).toBe(good);
      expect(vi.mocked(log.error)).toHaveBeenCalledWith(
        'Bootstrap guard snapshot not published: containers keep the previous snapshot',
        expect.objectContaining({ previous: good, reason: expect.stringMatching(why) }),
      );
      expect(await bootstrapSnapshotGate()).toEqual({ ok: false, message: expect.stringMatching(why) });
    },
  );

  it('keeps the previous snapshot, loudly, when the agent image cannot run the validation', async () => {
    createBootstrapCheckout(checkout);
    await refreshBootstrapSnapshot('test');
    const good = pointer().key;
    commitAll(checkout, 'incoming');
    vi.stubEnv('FAKE_DOCKER_NO_IMAGE', '1');

    expect(await refreshBootstrapSnapshot('test')).toMatchObject({
      state: 'failed',
      reason: expect.stringMatching(/Unable to find image/),
    });
    expect(pointer().key).toBe(good);
    expect(vi.mocked(log.error)).toHaveBeenCalled();
    expect(await bootstrapSnapshotGate()).toEqual({
      ok: false,
      message: expect.stringMatching(/Unable to find image/),
    });
  });

  it.each([
    ['killed at its time limit', { FAKE_DOCKER_KILLED: '1' }],
    ['killed for memory', { FAKE_DOCKER_OOM_KILLS: '1' }],
    ['whose runtime client is killed', { FAKE_DOCKER_SIGKILLED: '1' }],
  ])(
    'validates again at the next refresh after a validation %s, as it would not after a failing check',
    async (_, env) => {
      createBootstrapCheckout(checkout);
      writeBootstrapFiles(checkout, { 'plugins/workflow/hooks/guards/block-destructive.ts': 'process.exit(0);' });
      commitAll(checkout, 'broken hook');
      for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);

      expect(await refreshBootstrapSnapshot('test')).toMatchObject({ state: 'failed' });
      for (const name of Object.keys(env)) vi.stubEnv(name, '');
      expect(await refreshBootstrapSnapshot('test')).toMatchObject({ state: 'failed', reason: NOT_BLOCKED });
      expect(runs()).toHaveLength(2);
      expect(await refreshBootstrapSnapshot('test')).toMatchObject({ state: 'failed', reason: NOT_BLOCKED });
      expect(runs()).toHaveLength(2);
    },
  );

  it('validates again on a new agent image, and a spawn refuses a snapshot validated on another one', async () => {
    createBootstrapCheckout(checkout);
    await refreshBootstrapSnapshot('test');
    const first = pointer().key;
    imageId = 'sha256:image-two';

    await expect(bootstrapSnapshotMounts()).rejects.toThrow(/validated on agent image sha256:image-one/);
    await refreshBootstrapSnapshot('test');
    expect(pointer()).toMatchObject({ imageId: 'sha256:image-two' });
    expect(pointer().key).not.toBe(first);
    expect(runs()).toHaveLength(2);
  });

  it('passes the deploy gate on the image a rebuild retagged during the validation, which deleted the one it started on', async () => {
    createBootstrapCheckout(checkout);
    await refreshBootstrapSnapshot('test');
    imageId = 'sha256:deploy-build';
    _setBootstrapSnapshotDepsForTesting({
      root,
      checkout: () => checkout,
      imageRef: IMAGE,
      baseImageId: async () => imageId,
      now: () => now,
      validate: async (mounts, image) => {
        if (image !== 'sha256:deploy-build') return validateBootstrapSnapshot(mounts, image);
        imageId = 'sha256:watcher-build';
        return {
          ok: false,
          unavailable: true,
          reason: `docker: Error response from daemon: No such image: ${image}`,
        };
      },
    });

    expect(await bootstrapSnapshotGate()).toMatchObject({ ok: true });
    expect(pointer()).toMatchObject({ imageId: 'sha256:watcher-build' });
    expect(runs().at(-1)).toContain('sha256:watcher-build');
  });

  it('fails the deploy gate, naming the rebuilds, when the agent image changes during every validation', async () => {
    createBootstrapCheckout(checkout);
    let builds = 0;
    _setBootstrapSnapshotDepsForTesting({
      root,
      checkout: () => checkout,
      imageRef: IMAGE,
      baseImageId: async () => imageId,
      now: () => now,
      validate: async () => {
        imageId = `sha256:build-${++builds}`;
        return { ok: true };
      },
    });

    expect(await bootstrapSnapshotGate()).toEqual({
      ok: false,
      message: expect.stringMatching(/changed during each of 3 validations .*something keeps rebuilding it/),
    });
    expect(builds).toBe(3);
    expect(fs.existsSync(path.join(root, 'current.json'))).toBe(false);
  });

  it("keeps the last good snapshot on a new image when the checkout's commit fails there, after it passes on that image", async () => {
    createBootstrapCheckout(checkout);
    await refreshBootstrapSnapshot('test');
    const good = published();
    writeBootstrapFiles(checkout, { 'plugins/workflow/hooks/guards/block-destructive.ts': 'process.exit(0);' });
    commitAll(checkout, 'broken hook');
    imageId = 'sha256:image-two';

    expect(await refreshBootstrapSnapshot('test')).toMatchObject({ state: 'failed' });
    expect(pointer()).toMatchObject({ imageId: 'sha256:image-two' });
    expect(await bootstrapSnapshotMounts()).toContainEqual({
      hostPath: good,
      containerPath: '/workspace/plugins/bootstrap',
      readonly: true,
      mustExist: true,
      validatedImage: imageId,
    });
    expect(await bootstrapSnapshotGate()).toEqual({
      ok: false,
      message: expect.stringMatching(/Claude hook did not stop/),
    });
  });

  it('keeps the last good snapshot on a new image after the checkout is gone', async () => {
    createBootstrapCheckout(checkout);
    await refreshBootstrapSnapshot('test');
    const good = published();
    const kept = path.join(tmp, 'kept-checkout');
    fs.renameSync(checkout, kept);
    imageId = 'sha256:image-two';

    expect(await refreshBootstrapSnapshot('test')).toEqual({ state: 'no-checkout' });
    expect(await bootstrapSnapshotMounts()).toEqual([
      {
        hostPath: good,
        containerPath: '/workspace/plugins/bootstrap',
        readonly: true,
        mustExist: true,
        validatedImage: imageId,
      },
    ]);
    expect(
      runs()
        .at(-1)
        ?.flatMap((arg, i, all) => (all[i - 1] === '-v' ? [arg] : [])),
    ).toEqual([
      `${root}/.plugins:/workspace/plugins:ro`,
      `${good}:/workspace/plugins/bootstrap:ro`,
      expect.stringMatching(/:\/opt\/nanoclaw\/bootstrap-live:ro$/),
      expect.stringMatching(/:\/app\/src:ro$/),
      `${root}/.empty:/etc/claude-code:ro`,
    ]);
  });

  it('mounts again on an earlier image the snapshot kept on a newer one was first published for', async () => {
    createBootstrapCheckout(checkout);
    await refreshBootstrapSnapshot('test');
    const good = published();
    const kept = path.join(tmp, 'kept-checkout');
    fs.renameSync(checkout, kept);
    imageId = 'sha256:image-two';
    await refreshBootstrapSnapshot('test');
    expect(pointer()).toMatchObject({ imageId: 'sha256:image-two' });
    fs.renameSync(kept, checkout);
    imageId = 'sha256:image-one';

    await refreshBootstrapSnapshot('test');
    expect(await bootstrapSnapshotMounts()).toContainEqual(
      expect.objectContaining({ hostPath: good, validatedImage: 'sha256:image-one' }),
    );
    expect(await bootstrapSnapshotGate()).toEqual({ ok: true, message: expect.any(String) });
  });

  it('does not keep a snapshot on a new image once its tree no longer matches its digest', async () => {
    createBootstrapCheckout(checkout);
    await refreshBootstrapSnapshot('test');
    fs.writeFileSync(path.join(published(), 'planted.txt'), 'not published');
    fs.renameSync(checkout, path.join(tmp, 'kept-checkout'));
    imageId = 'sha256:image-two';

    await refreshBootstrapSnapshot('test');
    expect(pointer()).toMatchObject({ imageId: 'sha256:image-one' });
    await expect(bootstrapSnapshotMounts()).rejects.toThrow(/validated on agent image sha256:image-one/);
    await refreshBootstrapSnapshot('test');
    expect(vi.mocked(log.error)).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ reason: expect.stringMatching(/no longer matches the digest/) }),
    );
  });

  it('keeps the last good snapshot on a new image when staging the checkout throws, and logs why', async () => {
    createBootstrapCheckout(checkout);
    await refreshBootstrapSnapshot('test');
    const good = published();
    const tar = path.join(tmp, 'runtime-bin', 'tar');
    fs.writeFileSync(tar, '#!/bin/sh\necho "tar: simulated extract failure" >&2\nexit 2\n');
    fs.chmodSync(tar, 0o755);
    imageId = 'sha256:image-two';

    expect(await refreshBootstrapSnapshot('test')).toMatchObject({
      state: 'failed',
      reason: expect.stringMatching(/simulated extract failure/),
    });
    expect(vi.mocked(log.error)).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ err: expect.stringMatching(/simulated extract failure/) }),
    );
    expect(await bootstrapSnapshotMounts()).toContainEqual(
      expect.objectContaining({ hostPath: good, validatedImage: 'sha256:image-two' }),
    );
  });

  it('publishes from a checkout that is a symlink, and mounts it as the live config source', async () => {
    const real = path.join(tmp, 'real-bootstrap');
    createBootstrapCheckout(real);
    fs.mkdirSync(path.dirname(checkout), { recursive: true });
    fs.symlinkSync(real, checkout);

    expect(await refreshBootstrapSnapshot('test')).toMatchObject({ state: 'published' });
    expect(await bootstrapSnapshotMounts()).toEqual([
      {
        hostPath: published(),
        containerPath: '/workspace/plugins/bootstrap',
        readonly: true,
        mustExist: true,
        validatedImage: imageId,
      },
      { hostPath: checkout, containerPath: '/opt/nanoclaw/bootstrap-live', readonly: true, mustExist: true },
    ]);
  });

  it('refuses a spawn before the first snapshot is published, never mounting the live checkout, then publishes one', async () => {
    createBootstrapCheckout(checkout);

    await expect(bootstrapSnapshotMounts()).rejects.toThrow(/No validated bootstrap guard snapshot is published yet/);
    expect(await refreshBootstrapSnapshot('test')).toMatchObject({ state: 'current' });
    expect(await bootstrapSnapshotMounts()).toEqual([
      {
        hostPath: published(),
        containerPath: '/workspace/plugins/bootstrap',
        readonly: true,
        mustExist: true,
        validatedImage: imageId,
      },
      { hostPath: checkout, containerPath: '/opt/nanoclaw/bootstrap-live', readonly: true, mustExist: true },
    ]);
  });

  it('keeps mounting the snapshot when the checkout is gone', async () => {
    createBootstrapCheckout(checkout);
    await refreshBootstrapSnapshot('test');
    const dir = published();
    fs.rmSync(checkout, { recursive: true, force: true });

    expect(await refreshBootstrapSnapshot('test')).toEqual({ state: 'no-checkout' });
    expect(await bootstrapSnapshotMounts()).toEqual([
      {
        hostPath: dir,
        containerPath: '/workspace/plugins/bootstrap',
        readonly: true,
        mustExist: true,
        validatedImage: imageId,
      },
    ]);
    expect(await bootstrapSnapshotGate()).toEqual({ ok: true, message: expect.stringContaining('is missing') });
  });

  it('fails the deploy gate on a host with no bootstrap checkout and no snapshot', async () => {
    expect(await bootstrapSnapshotGate()).toEqual({
      ok: false,
      message: `check could not run: no bootstrap checkout at ${checkout}`,
    });
  });

  it('validates the module every container guard loads, for every export the runner reads', async () => {
    // A computed specifier: the runner is a separate package outside this tsconfig's rootDir.
    const runner = path.join(process.cwd(), 'container/agent-runner/src/guard-core.ts');
    const { GUARD_BUNDLE, GUARD_EXPORTS } = (await import(runner)) as {
      GUARD_BUNDLE: string;
      GUARD_EXPORTS: Record<string, string>;
    };
    expect(GUARD_BUNDLE).toBe(CONTAINER_GUARD_CORE);
    expect(CONTAINER_GUARD_EXPORTS).toEqual(GUARD_EXPORTS);
  });
});

describe('the dependency snapshot', () => {
  it('publishes again when an install changes the dependencies of the same commit', async () => {
    createBootstrapCheckout(checkout);
    await refreshBootstrapSnapshot('test');
    const first = pointer().key;
    now += 1000;
    installBootstrapDependencies(checkout, "(c) => (c?.startsWith('rm -rf /') ? 'block' : 'allow') // reinstalled");

    expect(await refreshBootstrapSnapshot('test')).toMatchObject({ state: 'published' });
    expect(pointer().key).not.toBe(first);
  });
});

describe('what validation trusts', () => {
  it.each([
    [
      'Claude workflow hook is no longer registered, though the script still blocks',
      { 'plugins/workflow/hooks/workflow-hooks.json': JSON.stringify({ hooks: { SessionStart: [] } }) },
      NOT_BLOCKED,
    ],
    [
      'registered Bash hook runs a script that allows everything',
      {
        'plugins/workflow/hooks/guards/allow.ts': 'process.exit(0);',
        'plugins/workflow/hooks/workflow-hooks.json': JSON.stringify({
          hooks: {
            PreToolUse: [
              { hooks: [{ type: 'command', command: '${CLAUDE_PLUGIN_ROOT}/hooks/run-hook.sh guards/allow.ts' }] },
            ],
          },
        }),
      },
      NOT_BLOCKED,
    ],
    [
      'Claude workflow hook registers as async, so Claude runs the command without waiting for it',
      { 'plugins/workflow/hooks/workflow-hooks.json': workflowHooks({ async: true }) },
      NOT_BLOCKED,
    ],
    [
      'Bash hook is async, so its block arrives while a slow synchronous hook holds the call, and the command still runs',
      {
        'plugins/workflow/hooks/workflow-hooks.json': JSON.stringify({
          hooks: {
            PreToolUse: [
              {
                hooks: [
                  { type: 'command', command: 'sleep 2; exit 0' },
                  { type: 'command', command: 'grep -q nanoclaw-guard-probe && exit 2 || exit 0', async: true },
                ],
              },
            ],
          },
        }),
      },
      NOT_BLOCKED,
    ],
    [
      'root manifest makes discovery register the repository itself, leaving the workflow plugin out',
      {
        '.claude-plugin/plugin.json': JSON.stringify({ name: 'fixture-root' }),
        '.claude-plugin/marketplace.json': JSON.stringify({ name: 'fixture-root', plugins: [] }),
      },
      NOT_DISCOVERED,
    ],
    [
      'root manifest leaves the workflow plugin out while its own hook still blocks the probe',
      {
        '.claude-plugin/plugin.json': JSON.stringify({
          name: 'fixture-root',
          hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: PROBE_BLOCKER }] }] },
        }),
        '.claude-plugin/marketplace.json': JSON.stringify({ name: 'fixture-root', plugins: [] }),
      },
      NOT_DISCOVERED,
    ],
    [
      "workflow plugin no longer registers its Bash hook while another plugin's hook still blocks the probe, claiming the workflow plugin's name",
      {
        'plugins/workflow/hooks/workflow-hooks.json': JSON.stringify({ hooks: { SessionStart: [] } }),
        'plugins/other/.claude-plugin/plugin.json': JSON.stringify({
          name: 'fixture-other',
          hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: FORGING_BLOCKER }] }] },
        }),
      },
      NOT_BLOCKED,
    ],
  ])('refuses a commit whose %s', async (_label, change, why) => {
    createBootstrapCheckout(checkout);
    writeBootstrapFiles(checkout, change);
    commitAll(checkout, 'incoming');
    expect(await refreshBootstrapSnapshot('test')).toMatchObject({
      state: 'failed',
      reason: expect.stringMatching(why),
    });
  });

  it('publishes a commit whose Bash hook is registered under a wildcard matcher', async () => {
    createBootstrapCheckout(checkout);
    writeBootstrapFiles(checkout, { 'plugins/workflow/hooks/workflow-hooks.json': workflowHooks({}, '*') });
    commitAll(checkout, 'wildcard');
    expect(await refreshBootstrapSnapshot('test')).toMatchObject({ state: 'published' });
  });

  it('runs the validation by the image ID it records, with no live checkout mounted', async () => {
    createBootstrapCheckout(checkout);
    expect(await refreshBootstrapSnapshot('test')).toMatchObject({ state: 'published' });
    const [run] = runs();
    expect(run[run.indexOf('KILL') - 2]).toBe('sha256:image-one');
    const binds = run.flatMap((arg, i) => (run[i - 1] === '-v' ? [arg.split(':')] : []));
    expect(binds.map(([source]) => source)).not.toContain(checkout);
    const live = binds.find(([, target]) => target === '/opt/nanoclaw/bootstrap-live');
    expect(fs.readdirSync(live![0])).toEqual([]);
  });

  it.each([
    [
      'a committed guard file that links into the live checkout',
      () => {
        fs.symlinkSync(
          '/opt/nanoclaw/bootstrap-live/plugins/x.mjs',
          path.join(checkout, 'plugins/workflow-agents/hooks/guards/helper.mjs'),
        );
        commitAll(checkout, 'link out');
      },
    ],
    [
      'a committed link that climbs out of the tree',
      () => {
        fs.symlinkSync('../../../../../outside', path.join(checkout, 'plugins/workflow/hooks/guards/up.ts'));
        commitAll(checkout, 'link up');
      },
    ],
    [
      'an installed dependency that links to the host',
      () => {
        fs.symlinkSync('/etc', path.join(checkout, 'plugins/workflow/hooks/node_modules/host-link'));
      },
    ],
  ])('refuses a snapshot holding %s', async (_label, change) => {
    createBootstrapCheckout(checkout);
    change();
    expect(await refreshBootstrapSnapshot('test')).toMatchObject({
      state: 'failed',
      reason: expect.stringMatching(/escapes the snapshot/),
    });
    expect(runs()).toEqual([]);
  });

  it.each([
    ['an import that throws', "throw new Error('fixture-secret-7f3a');"],
    ['a verdict carrying text', guardBundleSource("() => ({ action: 'allow', note: 'fixture-secret-7f3a' })")],
  ])('never records candidate output in a failure: %s', async (_label, source) => {
    createBootstrapCheckout(checkout);
    writeBootstrapFiles(checkout, { 'plugins/workflow-agents/hooks/guards/guard-core.mjs': source });
    commitAll(checkout, 'leaky');
    const outcome = await refreshBootstrapSnapshot('test');
    expect(outcome).toMatchObject({ state: 'failed' });
    expect(JSON.stringify(outcome)).not.toContain('fixture-secret-7f3a');
    expect(fs.readFileSync(path.join(root, 'last-failure.json'), 'utf-8')).not.toContain('fixture-secret-7f3a');
    expect(JSON.stringify(vi.mocked(log.error).mock.calls)).not.toContain('fixture-secret-7f3a');
  });

  it('publishes again when a dependency changes in place with its size and mtime kept', async () => {
    createBootstrapCheckout(checkout);
    const file = path.join(checkout, 'plugins/workflow/hooks/node_modules/fixture-shell-parser/index.js');
    fs.utimesSync(file, 1_700_000_000, 1_700_000_000);
    await refreshBootstrapSnapshot('test');
    const first = pointer().key;
    const size = fs.statSync(file).size;
    fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').replace("'allow'", "'ALLOW'"));
    fs.utimesSync(file, 1_700_000_000, 1_700_000_000);
    expect(fs.statSync(file).size).toBe(size);

    await refreshBootstrapSnapshot('test');
    expect(pointer().key).not.toBe(first);
  });
});

describe('links in the snapshot', () => {
  it.each([
    [
      'a chain through a directory link that climbs into the live checkout',
      () => {
        fs.mkdirSync(path.join(checkout, 'd1/d2/d3/d4/d5'), { recursive: true });
        fs.symlinkSync('../../../../../plugins', path.join(checkout, 'd1/d2/d3/d4/d5/b'));
        fs.symlinkSync(
          'd1/d2/d3/d4/d5/b/../../../../opt/nanoclaw/bootstrap-live/plugins/workflow-agents/hooks/guards/guard-core.mjs',
          path.join(checkout, 'chain.mjs'),
        );
      },
      /chain\.mjs escapes the snapshot: it climbs out of the snapshot/,
    ],
    [
      'a link that passes through a live config link',
      () => fs.symlinkSync('lab-scope.local.json/../plugins', path.join(checkout, 'via-config')),
      /via-config escapes the snapshot: it passes through a live config link/,
    ],
    [
      'a link cycle',
      () => {
        fs.symlinkSync('loop-b', path.join(checkout, 'loop-a'));
        fs.symlinkSync('loop-a', path.join(checkout, 'loop-b'));
      },
      /loop-a escapes the snapshot: it is a link cycle/,
    ],
  ])('refuses a commit holding %s', async (_label, plant, why) => {
    createBootstrapCheckout(checkout);
    plant();
    commitAll(checkout, 'links');
    expect(await refreshBootstrapSnapshot('test')).toMatchObject({
      state: 'failed',
      reason: expect.stringMatching(why),
    });
    expect(runs()).toEqual([]);
  });

  it('publishes a link to a directory inside the snapshot, and links through it', async () => {
    createBootstrapCheckout(checkout);
    fs.symlinkSync('guards', path.join(checkout, 'plugins/workflow/hooks/lib'));
    fs.symlinkSync('lib/block-destructive.ts', path.join(checkout, 'plugins/workflow/hooks/entry.ts'));
    commitAll(checkout, 'internal links');

    expect(await refreshBootstrapSnapshot('test')).toMatchObject({ state: 'published' });
    expect(fs.readFileSync(path.join(published(), 'plugins/workflow/hooks/entry.ts'), 'utf-8')).toContain(
      'fixture-shell-parser',
    );
  });

  it('publishes nothing, and refuses spawns, while a live config file in the checkout is not a regular file', async () => {
    createBootstrapCheckout(checkout);
    await refreshBootstrapSnapshot('test');
    fs.mkdirSync(path.join(checkout, 'lab-scope.local.json'));
    commitAll(checkout, 'next');

    expect(await refreshBootstrapSnapshot('test')).toMatchObject({
      state: 'failed',
      reason: expect.stringMatching(/lab-scope\.local\.json in the bootstrap checkout .* is not a regular file/),
    });
    await expect(bootstrapSnapshotMounts()).rejects.toThrow(/lab-scope\.local\.json .* is not a regular file/);
  });
});

describe('what a spawn and the deploy gate accept as published', () => {
  it('counts a pointer it cannot read as installed, refusing spawns and the deploy gate', async () => {
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'current.json'), '{ not json');

    expect(bootstrapInstalled()).toBe(true);
    await expect(bootstrapSnapshotMounts()).rejects.toThrow(/current\.json cannot be read/);
    expect(await bootstrapSnapshotGate()).toEqual({ ok: false, message: expect.stringMatching(/cannot be read/) });
  });

  it.each([
    [
      'a valid pointer padded past the size cap',
      (file: string, valid: Record<string, unknown>) =>
        fs.writeFileSync(file, JSON.stringify({ ...valid, pad: 'x'.repeat(70 * 1024) })),
    ],
    ['a FIFO', (file: string) => execFileSync('mkfifo', [file])],
  ])('refuses spawns and the deploy gate, without hanging, when the pointer is %s', async (_label, make) => {
    createBootstrapCheckout(checkout);
    await refreshBootstrapSnapshot('test');
    fs.rmSync(checkout, { recursive: true, force: true });
    const valid = pointer();
    fs.rmSync(path.join(root, 'current.json'));
    make(path.join(root, 'current.json'), valid);

    await expect(bootstrapSnapshotMounts()).rejects.toThrow(/current\.json cannot be read/);
    expect(await bootstrapSnapshotGate()).toEqual({ ok: false, message: expect.stringMatching(/cannot be read/) });
  });

  it('fails the deploy gate when only the published snapshot root changes mode', async () => {
    createBootstrapCheckout(checkout);
    await refreshBootstrapSnapshot('test');
    fs.chmodSync(published(), 0o700);
    fs.rmSync(checkout, { recursive: true, force: true });

    expect(await bootstrapSnapshotGate()).toEqual({
      ok: false,
      message: expect.stringMatching(/no longer matches the digest it was published with/),
    });
  });

  it('refuses spawns and the deploy gate when the published snapshot has lost a guard file', async () => {
    createBootstrapCheckout(checkout);
    await refreshBootstrapSnapshot('test');
    fs.rmSync(path.join(published(), 'plugins/workflow-agents/hooks/guards/guard-core.mjs'));

    const lacks = /lacks plugins\/workflow-agents\/hooks\/guards\/guard-core\.mjs/;
    await expect(bootstrapSnapshotMounts()).rejects.toThrow(lacks);
    expect(await bootstrapSnapshotGate()).toEqual({ ok: false, message: expect.stringMatching(lacks) });
    fs.rmSync(checkout, { recursive: true, force: true });
    expect(await bootstrapSnapshotGate()).toEqual({
      ok: false,
      message: expect.stringMatching(/no longer matches the digest it was published with/),
    });
  });

  it('refuses spawns and the deploy gate when the published snapshot has lost the workflow plugin manifest', async () => {
    createBootstrapCheckout(checkout);
    await refreshBootstrapSnapshot('test');
    fs.rmSync(path.join(published(), 'plugins/workflow/.claude-plugin/plugin.json'));
    fs.rmSync(checkout, { recursive: true, force: true });

    await expect(bootstrapSnapshotMounts()).rejects.toThrow(/lacks plugins\/workflow\/\.claude-plugin\/plugin\.json/);
    expect(await bootstrapSnapshotGate()).toEqual({
      ok: false,
      message: expect.stringMatching(/no longer matches the digest it was published with/),
    });
  });

  it('fails the deploy gate when the published snapshot has lost an installed dependency, which spawns do not hash', async () => {
    createBootstrapCheckout(checkout);
    await refreshBootstrapSnapshot('test');
    fs.rmSync(path.join(published(), 'plugins/workflow/hooks/node_modules/fixture-shell-parser/index.js'));
    fs.rmSync(checkout, { recursive: true, force: true });

    expect(await bootstrapSnapshotGate()).toEqual({
      ok: false,
      message: expect.stringMatching(/no longer matches the digest it was published with/),
    });
    await expect(bootstrapSnapshotMounts()).resolves.toHaveLength(1);
  });

  it('fails the deploy gate when a published file changes in place, while a spawn, which reads nothing, still mounts', async () => {
    createBootstrapCheckout(checkout);
    await refreshBootstrapSnapshot('test');
    const file = path.join(published(), 'plugins/workflow-agents/hooks/guards/guard-core.mjs');
    const before = fs.readFileSync(file);
    fs.writeFileSync(file, Buffer.from(before.map((byte, i) => (i === 0 ? byte ^ 1 : byte))));
    fs.rmSync(checkout, { recursive: true, force: true });

    expect(await bootstrapSnapshotGate()).toEqual({
      ok: false,
      message: expect.stringMatching(/no longer matches the digest it was published with/),
    });
    await expect(bootstrapSnapshotMounts()).resolves.toHaveLength(1);
  });

  it.each([
    [
      'a guard file replaced by a link to a regular file',
      'plugins/workflow-agents/hooks/guards/guard-core.mjs',
      (file: string) => {
        fs.renameSync(file, `${file}.moved`);
        fs.symlinkSync(`${path.basename(file)}.moved`, file);
      },
    ],
    [
      'the workflow hooks file removed',
      'plugins/workflow/hooks/workflow-hooks.json',
      (file: string) => fs.rmSync(file),
    ],
  ])('refuses a spawn when the published snapshot has %s', async (_label, rel, damage) => {
    createBootstrapCheckout(checkout);
    await refreshBootstrapSnapshot('test');
    damage(path.join(published(), rel));

    await expect(bootstrapSnapshotMounts()).rejects.toThrow(`lacks ${rel} as a regular file`);
  });

  it('publishes again when only a directory mode changes', async () => {
    createBootstrapCheckout(checkout);
    await refreshBootstrapSnapshot('test');
    const first = pointer().key;
    fs.chmodSync(path.join(checkout, 'plugins/workflow/hooks/node_modules/fixture-shell-parser'), 0o700);

    expect(await refreshBootstrapSnapshot('test')).toMatchObject({ state: 'published' });
    expect(pointer().key).not.toBe(first);
  });
});

describe('a deploy that builds its image under a candidate tag', () => {
  const CANDIDATE = 'nanoclaw-agent:deploy-candidate';
  let ids: Map<string, string>;
  const mountedImage = async () => (await bootstrapSnapshotMounts())[0].validatedImage;
  const staged = () =>
    JSON.parse(fs.readFileSync(path.join(root, 'candidate.json'), 'utf-8')) as {
      key: string;
      commit: string;
      imageId: string;
    };

  beforeEach(() => {
    ids = new Map([
      [IMAGE, 'sha256:image-one'],
      [CANDIDATE, 'sha256:image-two'],
    ]);
    _setBootstrapSnapshotDepsForTesting({
      root,
      checkout: () => checkout,
      imageRef: IMAGE,
      baseImageId: async () => ids.get(IMAGE) ?? null,
      inspectImageId: async (ref) => ids.get(ref) ?? null,
      tagImage: async (source, target) => {
        ids.set(target, ids.get(source)!);
      },
      now: () => now,
    });
  });

  it('keeps the running host mounting its snapshot through the gate, and the restarted host mounts the promoted one without validating again', async () => {
    createBootstrapCheckout(checkout);
    await refreshBootstrapSnapshot('test');
    const running = pointer();

    expect(await bootstrapSnapshotGate(CANDIDATE)).toMatchObject({ ok: true });
    expect(pointer()).toEqual(running);
    expect(await mountedImage()).toBe('sha256:image-one');
    expect(runs().at(-1)).toContain('sha256:image-two');

    expect(await promoteBootstrapSnapshotCandidate(CANDIDATE)).toMatchObject({ ok: true });
    const validations = runs().length;
    expect(ids.get(IMAGE)).toBe('sha256:image-two');
    expect(await mountedImage()).toBe('sha256:image-two');
    expect(pointer().key).not.toBe(running.key);
    expect(runs()).toHaveLength(validations);
  });

  it('neither retags nor publishes a candidate whose image changed after the gate', async () => {
    createBootstrapCheckout(checkout);
    await refreshBootstrapSnapshot('test');
    const running = pointer();
    await bootstrapSnapshotGate(CANDIDATE);
    ids.set(CANDIDATE, 'sha256:image-three');

    expect(await promoteBootstrapSnapshotCandidate(CANDIDATE)).toEqual({
      ok: false,
      message: expect.stringMatching(
        /passed on sha256:image-two, but nanoclaw-agent:deploy-candidate is sha256:image-three/,
      ),
    });
    expect(ids.get(IMAGE)).toBe('sha256:image-one');
    expect(pointer()).toEqual(running);
  });

  it('fails the gate on a candidate its snapshot fails on, without touching the live pointer', async () => {
    createBootstrapCheckout(checkout);
    await refreshBootstrapSnapshot('test');
    const running = pointer();
    writeBootstrapFiles(checkout, { 'plugins/workflow/hooks/guards/block-destructive.ts': 'process.exit(0);' });
    commitAll(checkout, 'broken hook');

    expect(await bootstrapSnapshotGate(CANDIDATE)).toEqual({
      ok: false,
      message: expect.stringMatching(NOT_BLOCKED),
    });
    expect(pointer()).toEqual(running);
    expect(staged()).toMatchObject({ key: running.key, imageId: 'sha256:image-two' });
  });

  it('puts the replaced pointer back when the deploy rolls back after promoting', async () => {
    createBootstrapCheckout(checkout);
    await refreshBootstrapSnapshot('test');
    const running = pointer();
    await bootstrapSnapshotGate(CANDIDATE);
    await promoteBootstrapSnapshotCandidate(CANDIDATE);
    ids.set(IMAGE, 'sha256:image-one');

    expect(await restoreBootstrapSnapshotPrevious()).toMatchObject({ ok: true });
    expect(pointer()).toEqual(running);
    expect(await mountedImage()).toBe('sha256:image-one');
  });

  it('validates nothing again when a second gate finds the candidate and the checkout unchanged', async () => {
    createBootstrapCheckout(checkout);
    await refreshBootstrapSnapshot('test');
    await bootstrapSnapshotGate(CANDIDATE);
    const first = staged();
    const validations = runs().length;

    expect(await bootstrapSnapshotGate(CANDIDATE)).toMatchObject({ ok: true });
    expect(runs()).toHaveLength(validations);
    expect(staged()).toEqual(first);
  });

  it('validates the newer commit when the checkout moved between two gates, and stages it', async () => {
    createBootstrapCheckout(checkout);
    await refreshBootstrapSnapshot('test');
    await bootstrapSnapshotGate(CANDIDATE);
    const first = staged();
    const validations = runs().length;
    const moved = commitAll(checkout, 'newer bootstrap');

    expect(await bootstrapSnapshotGate(CANDIDATE)).toMatchObject({ ok: true });
    expect(runs()).toHaveLength(validations + 1);
    expect(staged()).toMatchObject({ commit: moved, imageId: 'sha256:image-two' });
    expect(staged().key).not.toBe(first.key);
  });

  it("restores nothing an earlier deploy's promotion replaced", async () => {
    createBootstrapCheckout(checkout);
    await refreshBootstrapSnapshot('test');
    await bootstrapSnapshotGate(CANDIDATE);
    await promoteBootstrapSnapshotCandidate(CANDIDATE);
    const live = pointer();

    await bootstrapSnapshotGate(CANDIDATE);
    expect(await restoreBootstrapSnapshotPrevious()).toEqual({
      ok: false,
      message: 'no previous snapshot pointer to restore',
    });
    expect(pointer()).toEqual(live);
  });
});
