import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  applySelectedUpdates,
  auditRepository,
  buildScheduledAuditGate,
  describeUpstreamPolicy,
  latestStableGitHubRelease,
  latestStableGitHubTag,
  latestStableNpmVersion,
  latestStablePyPiVersion,
  readUpstreamPolicy,
  renderAuditMarkdown,
  deriveUpstreamPolicy,
  LOCAL_SERVICE_PAIRS,
  parseCliArgs,
  parseItemSelections,
  readArg,
  type AuditItem,
} from './container-updates.js';

// Extracts a pinned checksum ARG's name from a Dockerfile line. The hex value
// stops at a trailing word boundary, not end-of-line: the updater's own
// read/rewrite regexes (container-updates.ts:949, :960) don't anchor the
// end either, so `ARG X_SHA256_amd64=<hex>  # comment` is a valid, updatable
// pin to the updater and must be recognized as one here too.
const DOCKERFILE_SHA_ARG_RE = /^ARG\s+([A-Za-z0-9_]+)=[0-9a-f]{64}(?=\s|$)/gm;

describe('latest-stable release policy', () => {
  it('rejects npm prerelease latest tags instead of silently selecting them', () => {
    expect(latestStableNpmVersion({ 'dist-tags': { latest: '3.0.0-rc.1' } })).toEqual({
      status: 'blocked',
      reason: 'npm latest tag is not a stable release: 3.0.0-rc.1',
    });
    expect(latestStableNpmVersion({ 'dist-tags': { latest: '2.4.1' } })).toEqual({
      status: 'resolved',
      version: '2.4.1',
    });
  });

  it('takes a prerelease npm latest tag only for a source that opts in', () => {
    const metadata = { 'dist-tags': { latest: '1.0.0-beta.7' } };
    expect(latestStableNpmVersion(metadata)).toMatchObject({ status: 'blocked' });
    expect(latestStableNpmVersion(metadata, { allowPrerelease: true })).toEqual({
      status: 'resolved',
      version: '1.0.0-beta.7',
    });
    expect(latestStableNpmVersion({ 'dist-tags': { latest: 'v2.4.1' } }, { allowPrerelease: true })).toEqual({
      status: 'resolved',
      version: '2.4.1',
    });
  });

  it.each([
    ['1.0.0-beta.6', '1.0.0-beta.7', 'outdated'],
    ['1.0.0-beta.9', '1.0.0-beta.10', 'outdated'],
    ['1.0.0-alpha.1', '1.0.0-beta', 'outdated'],
    ['1.0.0-beta.9', '1.0.0', 'outdated'],
    ['1.0.0-beta.6', '1.0.0-beta.6', 'current'],
    ['1.0.0-beta.7', '1.0.0-beta.6', 'current'],
    ['1.0.0-1', '1.0.0-alpha', 'outdated'],
    ['1.0.0-beta', '1.0.0-beta.1', 'outdated'],
  ])('orders an opted-in prerelease pin %s against latest %s as %s', async (current, latest, status) => {
    const root = await mkdtemp(path.join(tmpdir(), 'container-updates-'));
    for (const dir of ['container/agent-runner', 'container/remotion']) {
      await mkdir(path.join(root, dir), { recursive: true });
      await writeFile(path.join(root, dir, 'package.json'), '{}\n');
    }
    await writeFile(path.join(root, 'package.json'), '{}\n');
    await writeFile(path.join(root, 'container', 'Dockerfile'), `ARG TOOL_VERSION=${current}\n`);
    await writeFile(
      path.join(root, 'container', 'update-sources.json'),
      JSON.stringify({
        schemaVersion: 1,
        dockerfile: [
          {
            id: 'tool',
            name: 'tool',
            arg: 'TOOL_VERSION',
            source: { kind: 'npm', package: 'tool', allowPrerelease: true },
          },
        ],
      }),
    );
    const items = await auditRepository(root, async () => ({ 'dist-tags': { latest } }));
    expect(items.find((item) => item.id === 'docker:tool')).toMatchObject({ current, latest, status });
  });

  it('marks an item on a live path with no real-library test as blocked by the dependency gate', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'container-updates-'));
    for (const dir of ['container/agent-runner', 'container/remotion']) {
      await mkdir(path.join(root, dir), { recursive: true });
    }
    await writeFile(path.join(root, 'container/agent-runner/package.json'), '{}\n');
    await writeFile(path.join(root, 'container/remotion/package.json'), '{}\n');
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ dependencies: { chat: '4.41.1', zod: '4.6.5' } }),
    );
    await writeFile(path.join(root, 'container', 'Dockerfile'), 'ARG TOOL_VERSION=1.0.0\n');
    await writeFile(
      path.join(root, 'container', 'update-sources.json'),
      JSON.stringify({
        schemaVersion: 1,
        dockerfile: [{ id: 'tool', name: 'tool', arg: 'TOOL_VERSION', source: { kind: 'npm', package: 'tool' } }],
      }),
    );
    await writeFile(
      path.join(root, 'container', 'dependency-paths.json'),
      JSON.stringify({
        livePaths: {
          'discord-inbound': { description: 'Discord inbound', tests: [] },
          'provider-tool': { description: 'tool turns', tests: ['src/tool-live-path.test.ts'] },
        },
        packages: {
          chat: { kind: 'live', paths: ['discord-inbound', 'provider-tool'] },
          zod: { kind: 'runtime' },
          'docker:tool': { kind: 'live', paths: ['provider-tool'] },
        },
      }),
    );

    const items = await auditRepository(root, async () => ({ 'dist-tags': { latest: '9.0.0' } }));

    const byName = Object.fromEntries(items.map((item) => [item.name, item.untestedLivePaths]));
    expect(byName).toEqual({ chat: ['discord-inbound'], zod: undefined, tool: undefined });
    const chat = items.find((item) => item.name === 'chat')!;
    expect(renderAuditMarkdown(items)).toContain(
      `**BLOCKED by the dependency gate — a live I/O path with no real-library test:**\n- ${chat.id}: discord-inbound`,
    );
  });

  it('selects the highest non-yanked stable PyPI release with compatible files', () => {
    expect(
      latestStablePyPiVersion({
        releases: {
          '1.9.0': [{ yanked: false, packagetype: 'bdist_wheel' }],
          '2.0.0rc1': [{ yanked: false, packagetype: 'bdist_wheel' }],
          '2.0.0': [{ yanked: true, packagetype: 'bdist_wheel' }],
          '1.10.0': [{ yanked: false, packagetype: 'bdist_wheel' }],
          '3.0.0': [{ yanked: false, packagetype: 'sdist' }],
        },
      }),
    ).toEqual({ status: 'resolved', version: '1.10.0' });
  });

  it('ignores draft, prerelease, and prerelease-looking GitHub releases', () => {
    expect(
      latestStableGitHubRelease([
        { tag_name: 'v4.0.0', draft: true, prerelease: false },
        { tag_name: 'v3.0.0', draft: false, prerelease: true },
        { tag_name: 'nightly-20260719', draft: false, prerelease: false },
        { tag_name: 'v2.1.0', draft: false, prerelease: false, target_commitish: 'abc123' },
      ]),
    ).toEqual({ status: 'resolved', version: '2.1.0', tag: 'v2.1.0', commitish: 'abc123' });
  });

  it('selects the highest stable GitHub tag with its exact commit', () => {
    expect(
      latestStableGitHubTag([
        { name: 'v2.2.0-rc.1', commit: { sha: 'bad' } },
        { name: 'v2.1.0', commit: { sha: 'abc123' } },
      ]),
    ).toEqual({ status: 'resolved', version: '2.1.0', tag: 'v2.1.0', commitish: 'abc123' });
  });
});

describe('deterministic update application', () => {
  it('mutates only approved items and preserves dependency range style', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'container-updates-'));
    await mkdir(path.join(root, 'container', 'agent-runner'), { recursive: true });
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ dependencies: { exact: '1.0.0', caret: '^1.0.0' } }, null, 2) + '\n',
    );
    await writeFile(
      path.join(root, 'container', 'agent-runner', 'package.json'),
      JSON.stringify({ dependencies: { bunonly: '1.0.0' } }, null, 2) + '\n',
    );
    const items: AuditItem[] = [
      {
        id: 'host:exact',
        name: 'exact',
        kind: 'host-dependency',
        surface: 'host',
        current: '1.0.0',
        latest: '2.0.0',
        status: 'outdated',
        source: 'npm',
      },
      {
        id: 'host:caret',
        name: 'caret',
        kind: 'host-dependency',
        surface: 'host',
        current: '1.0.0',
        latest: '2.0.0',
        status: 'outdated',
        source: 'npm',
      },
    ];
    const commands: string[][] = [];
    await applySelectedUpdates({
      repoRoot: root,
      items,
      selectedIds: ['host:caret'],
      run: async (command) => {
        commands.push(command);
      },
    });
    const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
    expect(pkg.dependencies).toEqual({ exact: '1.0.0', caret: '^2.0.0' });
    expect(commands).toEqual([['pnpm', 'install', '--lockfile-only']]);
  });

  it('rejects an empty or unknown selection before mutating files', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'container-updates-'));
    const packagePath = path.join(root, 'package.json');
    await writeFile(packagePath, '{"dependencies":{"exact":"1.0.0"}}\n');
    const before = await readFile(packagePath, 'utf8');
    await expect(applySelectedUpdates({ repoRoot: root, items: [], selectedIds: [] })).rejects.toThrow(
      'at least one update item',
    );
    await expect(applySelectedUpdates({ repoRoot: root, items: [], selectedIds: ['missing'] })).rejects.toThrow(
      'unknown update item: missing',
    );
    expect(await readFile(packagePath, 'utf8')).toBe(before);
  });

  it('updates coupled Docker checksums and package-manager mirrors atomically', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'container-updates-'));
    await mkdir(path.join(root, 'container'), { recursive: true });
    const dockerfilePath = path.join(root, 'container', 'Dockerfile');
    await writeFile(dockerfilePath, 'ARG TOOL_VERSION=1.0.0\nARG TOOL_SHA256_arm64=' + 'a'.repeat(64) + '\n');
    await writeFile(path.join(root, 'package.json'), '{"packageManager":"pnpm@1.0.0"}\n');
    await writeFile(
      path.join(root, 'container', 'update-sources.json'),
      JSON.stringify({
        schemaVersion: 1,
        dockerfile: [
          {
            id: 'tool',
            name: 'tool',
            arg: 'TOOL_VERSION',
            source: { kind: 'github', repo: 'o/r' },
            checksums: [{ arg: 'TOOL_SHA256_arm64', url: 'https://example/{version}.sha256' }],
            mirrors: [{ file: 'package.json', jsonPath: ['packageManager'], format: 'pnpm@{version}' }],
          },
        ],
      }),
    );
    const item: AuditItem = {
      id: 'docker:tool',
      name: 'tool',
      kind: 'dockerfile-pin',
      surface: 'container',
      current: '1.0.0',
      latest: '2.0.0',
      status: 'outdated',
      source: 'github',
    };
    await applySelectedUpdates({
      repoRoot: root,
      items: [item],
      selectedIds: [item.id],
      fetchText: async (url) => {
        expect(url).toBe('https://example/2.0.0.sha256');
        return `${'b'.repeat(64)}  tool.tar.gz\n`;
      },
    });
    expect(await readFile(dockerfilePath, 'utf8')).toContain('ARG TOOL_VERSION=2.0.0');
    expect(await readFile(dockerfilePath, 'utf8')).toContain(`ARG TOOL_SHA256_arm64=${'b'.repeat(64)}`);
    expect(JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')).packageManager).toBe('pnpm@2.0.0');
  });

  it('reads a pinned checksum from the named asset of a GitHub release document', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'container-updates-'));
    await mkdir(path.join(root, 'container'), { recursive: true });
    const dockerfilePath = path.join(root, 'container', 'Dockerfile');
    await writeFile(dockerfilePath, 'ARG TOOL_VERSION=1.0.0\nARG TOOL_SHA256_amd64=' + 'a'.repeat(64) + '\n');
    await writeFile(
      path.join(root, 'container', 'update-sources.json'),
      JSON.stringify({
        schemaVersion: 1,
        dockerfile: [
          {
            id: 'tool',
            name: 'tool',
            arg: 'TOOL_VERSION',
            source: { kind: 'github', repo: 'o/r' },
            checksums: [
              {
                arg: 'TOOL_SHA256_amd64',
                url: 'https://api.github.com/repos/o/r/releases/tags/v{version}',
                githubReleaseAsset: 'tool-x86_64-linux',
              },
            ],
          },
        ],
      }),
    );
    const item: AuditItem = {
      id: 'docker:tool',
      name: 'tool',
      kind: 'dockerfile-pin',
      surface: 'container',
      current: '1.0.0',
      latest: '2.0.0',
      status: 'outdated',
      source: 'github',
    };
    await applySelectedUpdates({
      repoRoot: root,
      items: [item],
      selectedIds: [item.id],
      fetchText: async (url) => {
        expect(url).toBe('https://api.github.com/repos/o/r/releases/tags/v2.0.0');
        return JSON.stringify(
          {
            tag_name: 'v2.0.0',
            assets: [
              { name: 'tool-multiarch-macos', digest: `sha256:${'c'.repeat(64)}` },
              { name: 'tool-x86_64-linux', digest: `sha256:${'B'.repeat(64)}` },
            ],
          },
          null,
          2,
        );
      },
    });
    expect(await readFile(dockerfilePath, 'utf8')).toContain('ARG TOOL_VERSION=2.0.0');
    expect(await readFile(dockerfilePath, 'utf8')).toContain(`ARG TOOL_SHA256_amd64=${'b'.repeat(64)}`);
  });

  it('reads each arch checksum from the line of a shared sum file that names exactly its asset', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'container-updates-'));
    await mkdir(path.join(root, 'container'), { recursive: true });
    const dockerfilePath = path.join(root, 'container', 'Dockerfile');
    await writeFile(
      dockerfilePath,
      `ARG TOOL_VERSION=1.0.0\nARG TOOL_SHA256_amd64=${'a'.repeat(64)}\nARG TOOL_SHA256_arm64=${'a'.repeat(64)}\n`,
    );
    await writeFile(
      path.join(root, 'container', 'update-sources.json'),
      JSON.stringify({
        schemaVersion: 1,
        dockerfile: [
          {
            id: 'tool',
            name: 'tool',
            arg: 'TOOL_VERSION',
            source: { kind: 'github', repo: 'o/r' },
            checksums: [
              {
                arg: 'TOOL_SHA256_amd64',
                url: 'https://example/tool-{version}/sums.txt',
                filename: 'tool-linux-amd64',
              },
              {
                arg: 'TOOL_SHA256_arm64',
                url: 'https://example/tool-{version}/sums.txt',
                filename: 'tool-linux-arm64',
              },
            ],
          },
        ],
      }),
    );
    const item: AuditItem = {
      id: 'docker:tool',
      name: 'tool',
      kind: 'dockerfile-pin',
      surface: 'container',
      current: '1.0.0',
      latest: '2.0.0',
      status: 'outdated',
      source: 'github',
    };
    await applySelectedUpdates({
      repoRoot: root,
      items: [item],
      selectedIds: [item.id],
      fetchText: async (url) => {
        expect(url).toBe('https://example/tool-2.0.0/sums.txt');
        return [
          `${'c'.repeat(64)}  tool-linux-amd64.tar.gz`,
          `${'d'.repeat(64)}  tool-linux-amd64`,
          `${'e'.repeat(64)} *tool-linux-arm64`,
        ].join('\n');
      },
    });
    const dockerfile = await readFile(dockerfilePath, 'utf8');
    expect(dockerfile).toContain('ARG TOOL_VERSION=2.0.0');
    expect(dockerfile).toContain(`ARG TOOL_SHA256_amd64=${'d'.repeat(64)}`);
    expect(dockerfile).toContain(`ARG TOOL_SHA256_arm64=${'e'.repeat(64)}`);
  });

  it('does not change a Dockerfile when coupled checksum resolution fails', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'container-updates-'));
    await mkdir(path.join(root, 'container'), { recursive: true });
    const dockerfilePath = path.join(root, 'container', 'Dockerfile');
    const original = 'ARG TOOL_VERSION=1.0.0\nARG TOOL_SHA256_arm64=' + 'a'.repeat(64) + '\n';
    await writeFile(dockerfilePath, original);
    await writeFile(
      path.join(root, 'container', 'update-sources.json'),
      JSON.stringify({
        schemaVersion: 1,
        dockerfile: [
          {
            id: 'tool',
            name: 'tool',
            arg: 'TOOL_VERSION',
            source: { kind: 'github', repo: 'o/r' },
            checksums: [{ arg: 'TOOL_SHA256_arm64', url: 'https://example/{version}.sha256' }],
          },
        ],
      }),
    );
    const item: AuditItem = {
      id: 'docker:tool',
      name: 'tool',
      kind: 'dockerfile-pin',
      surface: 'container',
      current: '1.0.0',
      latest: '2.0.0',
      status: 'outdated',
      source: 'github',
    };
    await expect(
      applySelectedUpdates({
        repoRoot: root,
        items: [item],
        selectedIds: [item.id],
        fetchText: async () => 'invalid',
      }),
    ).rejects.toThrow('could not resolve SHA256');
    expect(await readFile(dockerfilePath, 'utf8')).toBe(original);
  });
});

describe('audit rendering', () => {
  it('renders failures as unknown and never as current', () => {
    const markdown = renderAuditMarkdown([
      {
        id: 'docker:tool',
        name: 'tool',
        kind: 'dockerfile-pin',
        surface: 'container',
        current: '1.0.0',
        latest: null,
        status: 'unknown',
        source: 'github',
        detail: 'registry timeout',
      },
    ]);
    expect(markdown).toContain('| tool | dockerfile-pin | 1.0.0 | unknown | unknown |');
    expect(markdown).toContain('registry timeout');
    expect(markdown).not.toContain('up to date');
  });

  it('suppresses the scheduled agent on a deterministic no-op only', () => {
    const current: AuditItem = {
      id: 'host:current',
      name: 'current',
      kind: 'host-dependency',
      surface: 'host',
      current: '1.0.0',
      latest: '1.0.0',
      status: 'current',
      source: 'npm',
    };
    expect(buildScheduledAuditGate([current])).toMatchObject({ wakeAgent: false });
    expect(buildScheduledAuditGate([{ ...current, latest: null, status: 'unknown' }])).toMatchObject({
      wakeAgent: true,
      data: { summary: { unresolved: 1 } },
    });
  });
});

it('refuses either half of the OpenCode pair or different releases before any write', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'paired-'));
  const cli: AuditItem = {
    id: 'docker:opencode2',
    name: 'OpenCode 2',
    kind: 'dockerfile-pin',
    source: 'npm',
    surface: 'container',
    current: '2.0.0',
    latest: '2.0.1',
    status: 'outdated',
  };
  const client: AuditItem = {
    ...cli,
    id: 'bun:@opencode/client',
    name: '@opencode/client',
    kind: 'bun-dependency',
    latest: '2.0.2',
  };
  for (const selectedIds of [[cli.id], [client.id], [cli.id, client.id]]) {
    await expect(applySelectedUpdates({ repoRoot: root, items: [cli, client], selectedIds })).rejects.toThrow(
      'together at the same version',
    );
  }
});

async function enrollmentFixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'enroll-'));
  const runner = path.join(root, 'container/agent-runner');
  await mkdir(runner, { recursive: true });
  await mkdir(path.join(root, 'container/remotion'));
  await writeFile(path.join(root, 'package.json'), '{}');
  await writeFile(path.join(root, 'container/remotion/package.json'), '{}');
  const manifest = path.join(runner, 'package.json');
  await writeFile(manifest, JSON.stringify({ dependencies: { old: '1.0.0' } }));
  const docker = path.join(root, 'container/Dockerfile');
  const initial = 'ARG OLD=1.0.0\nARG NEW\n';
  await writeFile(docker, initial);
  await writeFile(
    path.join(root, 'container/update-sources.json'),
    JSON.stringify({
      schemaVersion: 1,
      dockerfile: [{ id: 'new', name: 'New', arg: 'NEW', source: { kind: 'npm', package: '@fixture/cli' } }],
    }),
  );
  const selectedIds = ['docker:new', 'bun:@fixture/client'];
  const audit = (latest: string) => auditRepository(root, async () => ({ 'dist-tags': { latest } }), selectedIds);
  return { root, runner, manifest, docker, initial, selectedIds, audit };
}

it('restores a failed Bun enrollment and retries the same audited pair', async () => {
  const { root, runner, manifest, docker, initial, selectedIds, audit } = await enrollmentFixture();
  const lock = path.join(runner, 'bun.lock');
  const original = await readFile(manifest, 'utf8');
  await writeFile(lock, 'original lock');
  const apply = async (fail: boolean) =>
    applySelectedUpdates({
      repoRoot: root,
      items: await audit('2.0.0'),
      selectedIds,
      expectedVersions: Object.fromEntries(selectedIds.map((id) => [id, '2.0.0'])),
      async run(command, cwd) {
        expect(command).toEqual(['bun', 'install', '--lockfile-only']);
        expect(JSON.parse(await readFile(path.join(cwd, 'package.json'), 'utf8')).dependencies['@fixture/client']).toBe(
          '2.0.0',
        );
        await writeFile(path.join(cwd, 'bun.lock'), fail ? 'partial lock' : 'updated lock');
        if (fail) throw new Error('Bun lock regeneration failed');
      },
    });
  await expect(apply(true)).rejects.toThrow('Bun lock regeneration failed');
  expect(await readFile(manifest, 'utf8')).toBe(original);
  expect(await readFile(lock, 'utf8')).toBe('original lock');
  expect(await readFile(docker, 'utf8')).toBe(initial);
  await apply(false);
  expect(await readFile(lock, 'utf8')).toBe('updated lock');
  expect(await readFile(docker, 'utf8')).toBe(initial.replace('ARG NEW', 'ARG NEW=2.0.0'));
  expect(JSON.parse(await readFile(manifest, 'utf8')).dependencies['@fixture/client']).toBe('2.0.0');
});

it('restores earlier mirrors and removes a new lock if a later mirror fails', async () => {
  const { root, runner, manifest, docker, initial, selectedIds, audit } = await enrollmentFixture();
  const sources = path.join(root, 'container/update-sources.json');
  const config = JSON.parse(await readFile(sources, 'utf8'));
  config.dockerfile[0].mirrors = ['versions.json', 'missing.json'].map((file) => ({
    file,
    jsonPath: ['cli'],
    format: '{version}',
  }));
  await writeFile(sources, JSON.stringify(config));
  const mirror = path.join(root, 'versions.json');
  await writeFile(mirror, '{}');
  const original = await readFile(manifest, 'utf8');
  const lock = path.join(runner, 'bun.lock');
  await expect(
    applySelectedUpdates({
      repoRoot: root,
      items: await audit('2.0.0'),
      selectedIds,
      expectedVersions: Object.fromEntries(selectedIds.map((id) => [id, '2.0.0'])),
      run: () => writeFile(lock, 'new lock'),
    }),
  ).rejects.toThrow('missing.json');
  expect(await readFile(mirror, 'utf8')).toBe('{}');
  expect(await readFile(manifest, 'utf8')).toBe(original);
  expect(await readFile(docker, 'utf8')).toBe(initial);
  await expect(readFile(lock)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('enrolls only new stable pins at the audited version, preserving the previous CLI and SDK', async () => {
  const { root, runner, manifest, docker, initial, selectedIds, audit } = await enrollmentFixture();
  const blocked = await audit('2.0.0-rc.1');
  expect(blocked.filter((item) => selectedIds.includes(item.id)).map((item) => item.status)).toEqual([
    'blocked',
    'blocked',
  ]);
  const items = await audit('2.0.0');
  const run = vi.fn(async () => {});
  const options = { repoRoot: root, selectedIds, items, run };
  await expect(applySelectedUpdates(options)).rejects.toThrow('explicit stable');
  await expect(
    applySelectedUpdates({ ...options, expectedVersions: { 'docker:new': '2.0.0', 'bun:@fixture/client': '2.0.1' } }),
  ).rejects.toThrow('rerun the audit');
  expect(await readFile(docker, 'utf8')).toBe(initial);
  expect(run).not.toHaveBeenCalled();
  await applySelectedUpdates({
    ...options,
    expectedVersions: Object.fromEntries(selectedIds.map((id) => [id, '2.0.0'])),
  });
  expect(await readFile(docker, 'utf8')).toBe(initial.replace('ARG NEW', 'ARG NEW=2.0.0'));
  expect(JSON.parse(await readFile(manifest, 'utf8')).dependencies).toEqual({
    old: '1.0.0',
    '@fixture/client': '2.0.0',
  });
  expect(run).toHaveBeenCalledWith(['bun', 'install', '--lockfile-only'], runner);
  await expect(audit('2.0.1')).rejects.toThrow('new npm package');
});

describe('package successors', () => {
  async function successorRepo(): Promise<string> {
    const root = await mkdtemp(path.join(tmpdir(), 'container-updates-'));
    for (const dir of ['container/agent-runner', 'container/remotion']) {
      await mkdir(path.join(root, dir), { recursive: true });
      await writeFile(path.join(root, dir, 'package.json'), '{}\n');
    }
    await writeFile(path.join(root, 'package.json'), '{}\n');
    await writeFile(path.join(root, 'container', 'Dockerfile'), 'ARG OLDTOOL_VERSION=1.4.0\n');
    await writeFile(
      path.join(root, 'container', 'update-sources.json'),
      JSON.stringify({
        schemaVersion: 1,
        dockerfile: [
          { id: 'oldtool', name: 'Old Tool', arg: 'OLDTOOL_VERSION', source: { kind: 'npm', package: 'oldtool' } },
        ],
        successors: [
          { id: 'docker:oldtool', package: '@newscope/tool', note: 'Port the plugins first.' },
          { id: 'docker:retired', package: '@newscope/other', note: 'unused' },
        ],
      }),
    );
    return root;
  }

  const SUCCESSOR = { package: '@newscope/tool', latest: '2.0.0', note: 'Port the plugins first.' };

  it('reports a pin whose own line is current but whose successor is newer as superseded, never current', async () => {
    const root = await successorRepo();
    const items = await auditRepository(root, async (url) =>
      url.endsWith('/oldtool') ? { 'dist-tags': { latest: '1.4.0' } } : { 'dist-tags': { latest: '2.0.0' } },
    );
    expect(items.find((item) => item.id === 'docker:oldtool')).toMatchObject({
      current: '1.4.0',
      status: 'superseded',
    });
    expect(buildScheduledAuditGate(items)).toMatchObject({
      wakeAgent: true,
      data: { summary: { superseded: 1, current: 0 } },
    });
  });

  it.each([
    ['1.5.0', '2.0.0', { status: 'outdated', latest: '1.5.0' }, SUCCESSOR],
    ['1.4.0', '1.4.0', { status: 'current', latest: '1.4.0' }, undefined],
    [
      '1.4.0',
      new Error('registry timeout'),
      { status: 'unknown', detail: 'successor @newscope/tool: registry timeout' },
      undefined,
    ],
    ['1.4.0', '3.0.0-rc.1', { status: 'blocked' }, undefined],
    [
      '1.5.0',
      '3.0.0-rc.1',
      { status: 'outdated', detail: 'successor @newscope/tool: npm latest tag is not a stable release: 3.0.0-rc.1' },
      undefined,
    ],
  ] as const)(
    'folds own latest %s and successor latest %s into the pinned item',
    async (own, successorLatest, expected, successor) => {
      const root = await successorRepo();
      const items = await auditRepository(root, async (url) => {
        if (url.endsWith('/oldtool')) return { 'dist-tags': { latest: own } };
        if (successorLatest instanceof Error) throw successorLatest;
        return { 'dist-tags': { latest: successorLatest } };
      });
      const pinned = items.find((item) => item.id === 'docker:oldtool');
      expect(pinned).toMatchObject({ current: '1.4.0', ...expected });
      expect(pinned?.successor).toEqual(successor);
      expect(items.find((item) => item.id === 'successor:docker:oldtool')).toBeUndefined();
      expect(items.find((item) => item.id === 'successor:docker:retired')).toMatchObject({
        status: 'blocked',
        detail: 'successor names no audited item: docker:retired',
      });
    },
  );

  it('leaves a pin with no comparable version blocked instead of consulting its successor', async () => {
    const root = await successorRepo();
    await writeFile(path.join(root, 'container', 'Dockerfile'), 'ARG OTHER_VERSION=1.0.0\n');
    const items = await auditRepository(root, async () => ({ 'dist-tags': { latest: '2.0.0' } }));
    expect(items.find((item) => item.id === 'docker:oldtool')).toMatchObject({
      status: 'blocked',
      current: 'missing',
    });
    expect(items.find((item) => item.id === 'docker:oldtool')?.successor).toBeUndefined();
  });

  it('blocks a pin that is not a version instead of comparing it to its successor', async () => {
    const root = await successorRepo();
    await writeFile(path.join(root, 'container', 'Dockerfile'), 'ARG OLDTOOL_VERSION=${LEGACY_VERSION}\n');
    const items = await auditRepository(root, async () => ({ 'dist-tags': { latest: '2.0.0' } }));
    const pinned = items.find((item) => item.id === 'docker:oldtool');
    expect(pinned).toMatchObject({
      status: 'blocked',
      detail: 'docker:oldtool has no comparable version: ${LEGACY_VERSION}',
    });
    expect(pinned?.successor).toBeUndefined();
  });

  it('renders a superseded pin in the migration section and refuses to apply it', async () => {
    const superseded: AuditItem = {
      id: 'docker:oldtool',
      name: 'Old Tool',
      kind: 'dockerfile-pin',
      surface: 'container',
      current: '1.4.0',
      latest: '1.4.0',
      status: 'superseded',
      source: 'npm',
      successor: SUCCESSOR,
    };
    expect(renderAuditMarkdown([superseded])).toContain(
      '- docker:oldtool (superseded): `1.4.0`; `@newscope/tool` is at `2.0.0`. Port the plugins first.',
    );
    await expect(
      applySelectedUpdates({ repoRoot: await successorRepo(), items: [superseded], selectedIds: [superseded.id] }),
    ).rejects.toThrow('update item is not actionable: docker:oldtool');
  });
});

describe('pin holds', () => {
  const HOLD = {
    below: '1.5.0',
    reason: '1.5.0 opens a stray tab.',
    releaseWhen: 'a release passes the stray-tab repro.',
  };

  async function heldRepo(): Promise<string> {
    const root = await mkdtemp(path.join(tmpdir(), 'container-updates-'));
    for (const dir of ['container/agent-runner', 'container/remotion']) {
      await mkdir(path.join(root, dir), { recursive: true });
      await writeFile(path.join(root, dir, 'package.json'), '{}\n');
    }
    await writeFile(path.join(root, 'package.json'), '{}\n');
    await writeFile(path.join(root, 'container', 'Dockerfile'), 'ARG TOOL_VERSION=1.4.0\n');
    await writeFile(
      path.join(root, 'container', 'update-sources.json'),
      JSON.stringify({
        schemaVersion: 1,
        dockerfile: [
          { id: 'tool', name: 'Tool', arg: 'TOOL_VERSION', source: { kind: 'npm', package: 'tool' }, hold: HOLD },
        ],
      }),
    );
    return root;
  }

  it('carries the hold into the scheduled advisory and refuses to apply past it', async () => {
    const root = await heldRepo();
    const items = await auditRepository(root, async () => ({ 'dist-tags': { latest: '1.6.0' } }));
    const held = items.find((item) => item.id === 'docker:tool');
    expect(held).toMatchObject({ current: '1.4.0', latest: '1.6.0', status: 'held', hold: HOLD });
    expect(buildScheduledAuditGate(items)).toMatchObject({
      wakeAgent: true,
      data: { summary: { held: 1, outdated: 0 }, items: [{ id: 'docker:tool', status: 'held', hold: HOLD }] },
    });
    const md = renderAuditMarkdown([{ ...held!, upstreamPin: '1.6.0' }]);
    expect(md).toContain(
      '- docker:tool: stays below `1.5.0` (latest `1.6.0`). 1.5.0 opens a stray tab. Move up only when a release passes the stray-tab repro.',
    );
    expect(md).not.toContain('Upstream pins differ');
    await expect(applySelectedUpdates({ repoRoot: root, items, selectedIds: ['docker:tool'] })).rejects.toThrow(
      'docker:tool is held below 1.5.0',
    );
    expect(await readFile(path.join(root, 'container', 'Dockerfile'), 'utf8')).toBe('ARG TOOL_VERSION=1.4.0\n');
  });

  it('refuses a source that has both a hold and a successor', async () => {
    const root = await heldRepo();
    const sourcesPath = path.join(root, 'container', 'update-sources.json');
    const sources = JSON.parse(await readFile(sourcesPath, 'utf8'));
    await writeFile(
      sourcesPath,
      JSON.stringify({ ...sources, successors: [{ id: 'docker:tool', package: '@next/tool', note: 'Migrate.' }] }),
    );
    await expect(auditRepository(root, async () => ({ 'dist-tags': { latest: '1.6.0' } }))).rejects.toThrow(
      'docker:tool has both a hold and a successor',
    );
  });

  it('stays out of the way while the latest release is still below the hold', async () => {
    const root = await heldRepo();
    const items = await auditRepository(root, async () => ({ 'dist-tags': { latest: '1.4.5' } }));
    expect(items.find((item) => item.id === 'docker:tool')).toMatchObject({ status: 'outdated', hold: HOLD });
    expect(renderAuditMarkdown(items)).not.toContain('HELD below');
    await applySelectedUpdates({ repoRoot: root, items, selectedIds: ['docker:tool'] });
    expect(await readFile(path.join(root, 'container', 'Dockerfile'), 'utf8')).toBe('ARG TOOL_VERSION=1.4.5\n');
  });
});

describe('patch fast lane', () => {
  async function laneRepo(extra: Record<string, unknown> = {}): Promise<string> {
    const root = await mkdtemp(path.join(tmpdir(), 'container-updates-'));
    for (const dir of ['container/agent-runner', 'container/remotion']) {
      await mkdir(path.join(root, dir), { recursive: true });
      await writeFile(path.join(root, dir, 'package.json'), '{}\n');
    }
    await writeFile(path.join(root, 'package.json'), '{}\n');
    await writeFile(path.join(root, 'versions.json'), '{\n  "tool-cli": "0.177.1"\n}\n');
    await writeFile(path.join(root, 'container', 'Dockerfile'), 'ARG TOOL_VERSION=0.177.1\nARG PLAIN_VERSION=2.0.1\n');
    await writeFile(
      path.join(root, 'container', 'update-sources.json'),
      JSON.stringify({
        schemaVersion: 1,
        dockerfile: [
          {
            id: 'tool',
            name: 'Tool',
            arg: 'TOOL_VERSION',
            source: { kind: 'npm', package: 'tool' },
            fastLane: 'patch',
            mirrors: [{ file: 'versions.json', jsonPath: ['tool-cli'], format: '{version}' }],
            ...extra,
          },
          { id: 'plain', name: 'Plain', arg: 'PLAIN_VERSION', source: { kind: 'npm', package: 'plain' } },
        ],
      }),
    );
    return root;
  }

  const registry = (latest: Record<string, string>) => async (url: string) => ({
    'dist-tags': { latest: latest[decodeURIComponent(url.split('/').at(-1)!)] },
  });

  it('sends a patch bump down the fast lane: classified, woken for, and applied with its mirror', async () => {
    const root = await laneRepo();
    const items = await auditRepository(root, registry({ tool: '0.177.3', plain: '2.0.1' }));
    expect(items.find((item) => item.id === 'docker:tool')).toMatchObject({
      status: 'outdated',
      fastLane: { eligible: true, branch: 'deps/fast-lane/tool-0.177.3' },
    });
    expect(buildScheduledAuditGate(items, undefined, { lane: 'fast' })).toMatchObject({
      wakeAgent: true,
      data: { lane: 'fast', summary: { ready: 1 }, items: [{ id: 'docker:tool', latest: '0.177.3' }] },
    });
    await expect(
      applySelectedUpdates({ repoRoot: root, items, selectedIds: ['docker:tool'], lane: 'fast' }),
    ).rejects.toThrow('docker:tool: the fast lane needs the audited target version, as docker:tool@0.177.3');
    await expect(
      applySelectedUpdates({
        repoRoot: root,
        items,
        selectedIds: ['docker:tool'],
        lane: 'fast',
        expectedVersions: { 'docker:tool': '0.177.2' },
      }),
    ).rejects.toThrow('docker:tool: the latest release is now 0.177.3, not the audited 0.177.2; rerun the audit');
    expect(await readFile(path.join(root, 'container', 'Dockerfile'), 'utf8')).toContain('ARG TOOL_VERSION=0.177.1\n');
    await applySelectedUpdates({
      repoRoot: root,
      items,
      selectedIds: ['docker:tool'],
      lane: 'fast',
      expectedVersions: { 'docker:tool': '0.177.3' },
    });
    expect(await readFile(path.join(root, 'container', 'Dockerfile'), 'utf8')).toBe(
      'ARG TOOL_VERSION=0.177.3\nARG PLAIN_VERSION=2.0.1\n',
    );
    expect(JSON.parse(await readFile(path.join(root, 'versions.json'), 'utf8'))).toEqual({ 'tool-cli': '0.177.3' });
  });

  it.each([
    ['a minor bump', '0.178.0', {}, 'leaves the pinned 0.177 line; minor and major bumps take the full process'],
    ['a major bump', '1.0.0', {}, 'leaves the pinned 0.177 line'],
    [
      'a patch on a held pin',
      '0.177.3',
      { hold: { below: '0.177.9', reason: 'r.', releaseWhen: 'w.' } },
      'held below 0.177.9',
    ],
  ])('keeps %s out of the fast lane but in the full process', async (_name, latest, extra, reason) => {
    const root = await laneRepo(extra);
    const items = await auditRepository(root, registry({ tool: latest, plain: '2.0.1' }));
    const tool = items.find((item) => item.id === 'docker:tool')!;
    expect(tool.status).toBe('outdated');
    expect(tool.fastLane).toEqual({ eligible: false, reason: expect.stringContaining(reason) });
    expect(buildScheduledAuditGate(items, undefined, { lane: 'fast' }).wakeAgent).toBe(false);
    expect(buildScheduledAuditGate(items).wakeAgent).toBe(true);
    await expect(
      applySelectedUpdates({ repoRoot: root, items, selectedIds: ['docker:tool'], lane: 'fast' }),
    ).rejects.toThrow(`docker:tool cannot take the fast lane: ${tool.fastLane!.reason}`);
    expect(await readFile(path.join(root, 'container', 'Dockerfile'), 'utf8')).toContain('ARG TOOL_VERSION=0.177.1\n');
  });

  it('refuses a patch bump of a source that does not opt in', async () => {
    const root = await laneRepo();
    const items = await auditRepository(root, registry({ tool: '0.177.1', plain: '2.0.2' }));
    const plain = items.find((item) => item.id === 'docker:plain')!;
    expect(plain.status).toBe('outdated');
    expect(plain.fastLane).toBeUndefined();
    expect(buildScheduledAuditGate(items, undefined, { lane: 'fast' }).wakeAgent).toBe(false);
    await expect(
      applySelectedUpdates({ repoRoot: root, items, selectedIds: ['docker:plain'], lane: 'fast' }),
    ).rejects.toThrow('docker:plain cannot take the fast lane: its source does not opt in');
  });

  it('wakes the fast lane with the diagnostic when an opted-in pin cannot be resolved', async () => {
    const root = await laneRepo();
    const items = await auditRepository(root, async (url) => {
      if (url.endsWith('/tool')) throw new Error('503 Service Unavailable');
      return { 'dist-tags': { latest: '2.0.1' } };
    });
    expect(buildScheduledAuditGate(items, undefined, { lane: 'fast' })).toMatchObject({
      wakeAgent: true,
      data: {
        summary: { ready: 0, unresolved: 1 },
        items: [
          {
            id: 'docker:tool',
            status: 'unknown',
            fastLane: { eligible: false, reason: 'unresolved: Tool: 503 Service Unavailable' },
          },
        ],
      },
    });
  });

  it.each([
    [['apply', '--lane']],
    [['apply', '--lane', '--items', 'docker:codex']],
    [['apply', '--lane', 'slow']],
    [['apply', '--lane=']],
    [['apply', '--lane=slow']],
    [['apply', '--lane=fast', '--lane', 'fast']],
    [['apply', '--lnae=fast']],
    [['apply', '--items', 'docker:codex', 'extra']],
  ])('refuses %j before any audit', (argv) => {
    expect(() => parseCliArgs(argv)).toThrow();
  });

  it('reads a lane flag in either form, only when present', () => {
    expect(parseCliArgs(['apply', '--items', 'docker:codex', '--lane', 'fast'])).toMatchObject({
      command: 'apply',
      lane: 'fast',
    });
    expect(parseCliArgs(['apply', '--items=docker:codex', '--lane=fast'])).toMatchObject({
      items: 'docker:codex',
      lane: 'fast',
    });
    expect(parseCliArgs(['apply', '--items', 'docker:codex']).lane).toBeUndefined();
  });

  describe('the apply CLI, against a local fake of the npm registry', () => {
    async function cli(root: string, latest: string, flags: string[]) {
      const stub = path.join(root, 'fake-registry.mjs');
      await writeFile(
        stub,
        `globalThis.fetch = async (url) => new Response(JSON.stringify({ 'dist-tags': { latest: ${JSON.stringify(latest)} } }));\n`,
      );
      const script = path.resolve('scripts/container-updates.ts');
      try {
        const stdout = execFileSync(
          process.execPath,
          ['--import', 'tsx', '--import', stub, script, 'apply', '--repo', root, ...flags],
          { encoding: 'utf8', stdio: 'pipe', env: { PATH: process.env.PATH ?? '', HOME: root } },
        );
        return { code: 0, output: stdout };
      } catch (error) {
        const failed = error as { status: number; stderr: string };
        return { code: failed.status, output: failed.stderr };
      }
    }
    const pin = (root: string) =>
      readFile(path.join(root, 'container', 'Dockerfile'), 'utf8').then((text) => readArg(text, 'TOOL_VERSION'));

    it('applies an eligible patch through --lane=fast', async () => {
      const root = await laneRepo();
      expect(await cli(root, '0.177.3', ['--items', 'docker:tool@0.177.3', '--lane=fast'])).toMatchObject({ code: 0 });
      expect(await pin(root)).toBe('0.177.3');
    });

    it.each([
      [
        '--lane=fast on an otherwise applicable minor',
        ['--items', 'docker:tool@0.178.0', '--lane=fast'],
        'cannot take the fast lane',
      ],
      ['a misspelt option', ['--items', 'docker:tool', '--lnae=fast'], "Unknown option '--lnae'"],
      [
        'two valid lane flags',
        ['--items', 'docker:tool@0.178.0', '--lane', 'fast', '--lane=fast'],
        '--lane takes exactly "fast" once',
      ],
      ['a bare --lane', ['--items', 'docker:tool', '--lane'], '--lane'],
    ])('refuses %s and leaves the pin alone', async (_name, flags, message) => {
      const root = await laneRepo();
      const result = await cli(root, '0.178.0', flags);
      expect(result.code).toBe(1);
      expect(result.output).toContain(message);
      expect(await pin(root)).toBe('0.177.1');
    });
  });

  it('splits an audited version off an item id without breaking scoped package ids', () => {
    expect(
      parseItemSelections('docker:codex@0.177.3, bun:@anthropic-ai/claude-agent-sdk,bun:@scope/pkg@1.2.0'),
    ).toEqual({
      selectedIds: ['docker:codex', 'bun:@anthropic-ai/claude-agent-sdk', 'bun:@scope/pkg'],
      expectedVersions: { 'docker:codex': '0.177.3', 'bun:@scope/pkg': '1.2.0' },
    });
  });

  it('refuses a fast-lane opt-in that also has a successor, so a failed successor lookup cannot admit a patch', async () => {
    const root = await laneRepo();
    const sourcesPath = path.join(root, 'container', 'update-sources.json');
    const sources = JSON.parse(await readFile(sourcesPath, 'utf8'));
    await writeFile(
      sourcesPath,
      JSON.stringify({ ...sources, successors: [{ id: 'docker:tool', package: '@next/tool', note: 'Migrate.' }] }),
    );
    await expect(auditRepository(root, registry({ tool: '0.177.3', plain: '2.0.1' }))).rejects.toThrow(
      'docker:tool has both a fastLane and a successor',
    );
  });

  it.each([
    ['a GitHub release source', { source: { kind: 'github', repo: 'example/tool' } }],
    ['a GitHub tag source', { source: { kind: 'github-tags', repo: 'example/tool' } }],
    ['an npm source that admits prereleases', { source: { kind: 'npm', package: 'tool', allowPrerelease: true } }],
  ])('refuses a fast-lane opt-in on %s', async (_name, extra) => {
    const root = await laneRepo(extra);
    await expect(auditRepository(root, registry({ tool: '0.177.3', plain: '2.0.1' }))).rejects.toThrow(
      'docker:tool opts into the fast lane, which takes only an npm source that admits no prereleases',
    );
  });

  it('refuses an unknown fastLane value instead of ignoring it', async () => {
    const root = await laneRepo({ fastLane: 'minor' });
    await expect(auditRepository(root, registry({ tool: '0.177.3', plain: '2.0.1' }))).rejects.toThrow(
      'docker:tool has an unknown fastLane "minor"',
    );
  });
});

describe('tracked repository update surfaces', () => {
  it('maps every Docker package VERSION argument and keeps pnpm host parity', async () => {
    const root = path.resolve(import.meta.dirname, '..');
    const dockerfile = await readFile(path.join(root, 'container', 'Dockerfile'), 'utf8');
    const sources = JSON.parse(await readFile(path.join(root, 'container', 'update-sources.json'), 'utf8')) as {
      dockerfile: Array<{ arg: string }>;
    };
    const versionArgs = new Set([...dockerfile.matchAll(/^ARG\s+([A-Z0-9_]+_VERSION)=/gm)].map((match) => match[1]));
    expect(new Set(sources.dockerfile.map((entry) => entry.arg))).toEqual(versionArgs);

    const dockerPnpm = dockerfile.match(/^ARG PNPM_VERSION=([^\s]+)$/m)?.[1];
    const packageManager = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')).packageManager;
    expect(packageManager).toBe(`pnpm@${dockerPnpm}`);
    const workspace = await readFile(path.join(root, 'pnpm-workspace.yaml'), 'utf8');
    const containerRunner = await readFile(path.join(root, 'src', 'container-runner.ts'), 'utf8');
    const cliInstaller = await readFile(path.join(root, 'container', 'install-cli-tools.sh'), 'utf8');
    expect(workspace).toMatch(/^minimumReleaseAge:\s*0$/m);
    expect(workspace).toMatch(/^allowBuilds:$/m);
    expect(workspace).not.toMatch(/^onlyBuiltDependencies:/m);
    expect(dockerfile).toContain('pnpm config set --global --json allowBuilds');
    expect(dockerfile).toContain('only-built-dependencies[]=agent-browser');
    expect(containerRunner).toContain('pnpm config set --global --json allowBuilds');
    expect(containerRunner).toContain('only-built-dependencies[]=');
    expect(cliInstaller).toContain('pnpm config set --global --json allowBuilds');
    expect(cliInstaller).toContain('only-built-dependencies[]=');
    expect(dockerfile).not.toMatch(/pip install[^\n]*--upgrade pip setuptools wheel/);
    expect(dockerfile).not.toMatch(/pip install[^\n]*--no-cache-dir uv(?:\s|\\)/);
  });

  it('registers every pinned checksum ARG in update-sources.json', async () => {
    // The gws musl download was checked against a fetched .sha256 sidecar
    // instead of a pinned hash (a replaced release asset would pass its own
    // replaced sidecar); pinning the hash as a Dockerfile ARG fixed that,
    // but the update-sources.json entry was left without a `checksums`
    // declaration — so container-updates.ts's rewrite-in-lockstep path
    // (:941-963) had nothing to rewrite, and the next automated
    // GWS_VERSION bump would have left the pinned hash stale, silently
    // failing every image build's `sha256sum -c`. This asserts the
    // invariant directly so the next pinned-checksum tool can't repeat the
    // gap: every `ARG <NAME>=<64-hex>` line in the Dockerfile must be
    // registered as a `checksums[].arg` somewhere in update-sources.json.
    const root = path.resolve(import.meta.dirname, '..');
    const dockerfile = await readFile(path.join(root, 'container', 'Dockerfile'), 'utf8');
    const sources = JSON.parse(await readFile(path.join(root, 'container', 'update-sources.json'), 'utf8')) as {
      dockerfile: Array<{ checksums?: Array<{ arg: string }> }>;
    };
    const dockerfileShaArgs = new Set([...dockerfile.matchAll(DOCKERFILE_SHA_ARG_RE)].map((match) => match[1]));
    const registeredShaArgs = new Set(
      sources.dockerfile.flatMap((entry) => (entry.checksums ?? []).map((checksum) => checksum.arg)),
    );
    expect(registeredShaArgs).toEqual(dockerfileShaArgs);
  });

  it('recognizes a checksum ARG that carries a trailing comment, matching what the updater itself accepts', () => {
    // Regression: the extraction regex anchored the hex value on `$` (end of
    // line), so `ARG X_SHA256_amd64=<hex>  # pinned, see release notes` would
    // NOT be recognized as a checksum ARG here — silently exempting exactly
    // the kind of line this invariant exists to police. The updater's own
    // regexes that read and rewrite these ARGs (container-updates.ts:949,
    // :960) don't anchor the end either, so a commented pin is a perfectly
    // valid, updatable line to the updater. The extraction now stops at a
    // trailing word boundary (`(?=\s|$)`) instead of end-of-line, so it sees
    // exactly what the updater sees.
    const dockerfile = [
      'ARG SOME_TOOL_VERSION=1.0.0',
      `ARG SOME_TOOL_SHA256_amd64=${'a'.repeat(64)}  # pinned, regenerate on bump`,
    ].join('\n');
    const shaArgs = new Set([...dockerfile.matchAll(DOCKERFILE_SHA_ARG_RE)].map((match) => match[1]));
    expect(shaArgs.has('SOME_TOOL_SHA256_amd64')).toBe(true);
  });
});

describe('plugin version surface', () => {
  it('reports a manifest-version bump as outdated and refuses to auto-apply it', async () => {
    const realRoot = path.resolve(import.meta.dirname, '..');
    const root = await mkdtemp(path.join(tmpdir(), 'plugin-version-surface-'));
    for (const rel of [
      'package.json',
      'container/agent-runner/package.json',
      'container/remotion/package.json',
      'container/Dockerfile',
      'container/dependency-paths.json',
    ]) {
      await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
      await writeFile(path.join(root, rel), await readFile(path.join(realRoot, rel)));
    }
    const entry = {
      id: 'fixture-plugin',
      name: 'fixture (example-org/fixture-plugins)',
      dir: 'fixture-plugins-version-surface/fixture',
      repo: 'example-org/fixture-plugins',
      manifestPath: 'fixture/.claude-plugin/plugin.json',
    };
    const { codex: _codex, ...sources } = JSON.parse(
      await readFile(path.join(realRoot, 'container', 'update-sources.json'), 'utf8'),
    ) as Record<string, unknown>;
    await writeFile(
      path.join(root, 'container', 'update-sources.json'),
      JSON.stringify({ ...sources, plugins: [entry] }),
    );
    const home = path.join(root, 'home');
    const manifestDir = path.join(home, 'plugins', entry.dir, '.claude-plugin');
    await mkdir(manifestDir, { recursive: true });
    await writeFile(path.join(manifestDir, 'plugin.json'), JSON.stringify({ version: '1.2.3' }));

    vi.stubEnv('HOME', home);
    let items: AuditItem[];
    try {
      items = await auditRepository(root, async (url: string) => {
        if (url.includes('raw.githubusercontent.com')) {
          expect(url).toContain(`${entry.repo}/main/${entry.manifestPath}`);
          return { version: '99.0.0' };
        }
        throw new Error('network blocked in test');
      });
    } finally {
      vi.unstubAllEnvs();
    }
    const item = items.find((candidate) => candidate.id === `plugin:${entry.id}`);
    expect(item).toMatchObject({
      kind: 'plugin-version',
      surface: 'plugins',
      current: '1.2.3',
      latest: '99.0.0',
      status: 'outdated',
    });

    // Plugin clones update via `git pull`, never by rewriting a manifest in this repo.
    await expect(applySelectedUpdates({ repoRoot: root, items, selectedIds: [`plugin:${entry.id}`] })).rejects.toThrow(
      /git pull/,
    );
  });
});

describe('upstream policy — the gates that #135 slipped past', () => {
  const manifest = (deps: Record<string, string>): string => JSON.stringify({ dependencies: deps });

  it('flags a dependency the last upstream merge resolved KEEP-OURS', () => {
    // The real shape of merge ceb3fcd1: ours ^0.5.0, upstream 2.2.1, result ^0.5.0.
    const policy = deriveUpstreamPolicy({
      upstream: manifest({ '@onecli-sh/sdk': '2.2.1' }),
      mergeOurs: manifest({ '@onecli-sh/sdk': '^0.5.0' }),
      mergeTheirs: manifest({ '@onecli-sh/sdk': '2.2.1' }),
      mergeResult: manifest({ '@onecli-sh/sdk': '^0.5.0' }),
    });
    expect(policy.get('@onecli-sh/sdk')).toEqual({ upstreamPin: '2.2.1', keptOurs: true });
  });

  it('does NOT claim keep-ours when the merge adopted upstream', () => {
    const policy = deriveUpstreamPolicy({
      upstream: manifest({ chalk: '5.4.0' }),
      mergeOurs: manifest({ chalk: '5.3.0' }),
      mergeTheirs: manifest({ chalk: '5.4.0' }),
      mergeResult: manifest({ chalk: '5.4.0' }),
    });
    expect(policy.get('chalk')?.keptOurs).toBeUndefined();
    expect(policy.get('chalk')?.upstreamPin).toBe('5.4.0');
  });

  it('does NOT claim keep-ours when both sides already agreed (no decision was made)', () => {
    const policy = deriveUpstreamPolicy({
      upstream: manifest({ zod: '3.24.1' }),
      mergeOurs: manifest({ zod: '3.24.1' }),
      mergeTheirs: manifest({ zod: '3.24.1' }),
      mergeResult: manifest({ zod: '3.24.1' }),
    });
    expect(policy.get('zod')?.keptOurs).toBeUndefined();
  });

  it('reports an upstream pin even when no merge history is available', () => {
    const policy = deriveUpstreamPolicy({ upstream: manifest({ undici: '6.24.1' }) });
    expect(policy.get('undici')).toEqual({ upstreamPin: '6.24.1' });
  });

  it('fails open on unreadable or absent manifests instead of throwing', () => {
    expect(deriveUpstreamPolicy({ upstream: 'not json', mergeResult: null }).size).toBe(0);
    expect(deriveUpstreamPolicy({}).size).toBe(0);
  });

  it('covers devDependencies, not just dependencies', () => {
    const policy = deriveUpstreamPolicy({
      upstream: JSON.stringify({ devDependencies: { vitest: '4.1.0' } }),
    });
    expect(policy.get('vitest')?.upstreamPin).toBe('4.1.0');
  });

  it('declares the OneCLI SDK as paired with a local service', () => {
    expect(LOCAL_SERVICE_PAIRS['@onecli-sh/sdk']).toMatch(/gateway/i);
  });
});

describe('upstream policy snapshot fallback (containers have no .git)', () => {
  const writeSnapshot = (root: string, body: unknown) =>
    writeFile(path.join(root, '.upstream-policy.json'), JSON.stringify(body));

  it('falls back to a valid, fresh snapshot when git yields nothing', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'upstream-policy-'));
    await writeSnapshot(root, {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      manifests: { 'package.json': { undici: { upstreamPin: '6.24.1', keptOurs: true } } },
    });
    const policy = await readUpstreamPolicy(root, 'package.json');
    expect(policy.get('undici')).toEqual({ upstreamPin: '6.24.1', keptOurs: true });
  });

  it('ignores a snapshot older than 14 days and fails open to an empty map', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'upstream-policy-'));
    const stale = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
    await writeSnapshot(root, {
      schemaVersion: 1,
      generatedAt: stale,
      manifests: { 'package.json': { undici: { upstreamPin: '6.24.1' } } },
    });
    const policy = await readUpstreamPolicy(root, 'package.json');
    expect(policy.size).toBe(0);
  });

  it('ignores a malformed snapshot and fails open to an empty map', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'upstream-policy-'));
    await writeFile(path.join(root, '.upstream-policy.json'), 'not json');
    const policy = await readUpstreamPolicy(root, 'package.json');
    expect(policy.size).toBe(0);
  });

  it('ignores a snapshot with the wrong schemaVersion and fails open to an empty map', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'upstream-policy-'));
    await writeSnapshot(root, {
      schemaVersion: 2,
      generatedAt: new Date().toISOString(),
      manifests: { 'package.json': { undici: { upstreamPin: '6.24.1' } } },
    });
    const policy = await readUpstreamPolicy(root, 'package.json');
    expect(policy.size).toBe(0);
  });

  it('describeUpstreamPolicy reports git when upstream/main resolves in repoRoot', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'upstream-policy-git-'));
    const git = (args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
    git(['init', '-q', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);
    git(['commit', '--allow-empty', '-q', '-m', 'initial']);
    git(['update-ref', 'refs/remotes/upstream/main', 'HEAD']);

    expect(await describeUpstreamPolicy(root)).toEqual({ source: 'git', generatedAt: null });
  });

  it('describeUpstreamPolicy reports snapshot with its generatedAt when repoRoot has no git', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'upstream-policy-'));
    const generatedAt = new Date().toISOString();
    await writeSnapshot(root, { schemaVersion: 1, generatedAt, manifests: {} });
    expect(await describeUpstreamPolicy(root)).toEqual({ source: 'snapshot', generatedAt });
  });

  it('describeUpstreamPolicy reports unavailable when there is neither git nor a snapshot', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'upstream-policy-'));
    expect(await describeUpstreamPolicy(root)).toEqual({ source: 'unavailable', generatedAt: null });
  });

  // The predicate this whole feature exists for: gating the fallback on
  // "upstream/main resolved", NOT on "the derived map is non-empty". A repo
  // with full merge history but no `upstream` remote (exactly what a plain
  // `git clone` of this repo produces) still lets `git log --merges --grep=`
  // find the upstream-merge commit and derive `heldByMerge` from its parents
  // — a NON-EMPTY map that is missing `upstreamPin` on every entry, because
  // computing `upstreamPin` requires `upstream/main` itself to resolve. The
  // old `policy.size > 0` predicate would keep that half-signal and never
  // reach the snapshot. This fixture builds exactly that repo shape.
  it('prefers the snapshot over a git-reachable-but-incomplete merge signal (no upstream remote)', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'upstream-policy-git-'));
    const git = (args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });

    git(['init', '-q', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);

    const manifestPath = path.join(root, 'package.json');
    await writeFile(manifestPath, JSON.stringify({ dependencies: { mypkg: '1.0.0' } }));
    git(['add', 'package.json']);
    git(['commit', '-q', '-m', 'base']);

    git(['checkout', '-q', '-b', 'feature']);
    await writeFile(manifestPath, JSON.stringify({ dependencies: { mypkg: '2.0.0' } }));
    git(['commit', '-q', '-am', 'feature bump']);

    git(['checkout', '-q', 'main']);
    await writeFile(manifestPath, JSON.stringify({ dependencies: { mypkg: '1.5.0' } }));
    git(['commit', '-q', '-am', 'main bump']);

    // -X ours auto-resolves the conflict keeping main's side; the message is
    // exactly what readUpstreamPolicyFromGit's --grep matches to find this
    // commit (mirrors the real message `git merge upstream/main` produces).
    // NO `upstream` remote is ever added — `upstream/main` can never resolve.
    git(['merge', '-q', '--no-ff', '-X', 'ours', '-m', "Merge remote-tracking branch 'upstream/main'", 'feature']);

    // A snapshot carrying an upstreamPin the git path above cannot produce
    // (it has no upstream/main to read one from).
    await writeSnapshot(root, {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      manifests: { 'package.json': { mypkg: { upstreamPin: '9.9.9', keptOurs: true } } },
    });

    const originalEnv = process.env.NANOCLAW_UPSTREAM_POLICY;
    process.env.NANOCLAW_UPSTREAM_POLICY = path.join(root, '.upstream-policy.json');
    try {
      const policy = await readUpstreamPolicy(root, 'package.json');
      expect(policy.get('mypkg')?.upstreamPin).toBe('9.9.9');
      expect(await describeUpstreamPolicy(root)).toMatchObject({ source: 'snapshot' });
    } finally {
      if (originalEnv === undefined) delete process.env.NANOCLAW_UPSTREAM_POLICY;
      else process.env.NANOCLAW_UPSTREAM_POLICY = originalEnv;
    }
  });
});

describe('audit rendering surfaces the constraints', () => {
  const item = (over: Partial<AuditItem>): AuditItem => ({
    id: 'host:pkg',
    name: 'pkg',
    kind: 'host-dependency',
    surface: 'host',
    current: '1.0.0',
    latest: '2.0.0',
    status: 'outdated',
    source: 'npm',
    ...over,
  });

  it('renders a HELD warning naming both pins', () => {
    const md = renderAuditMarkdown([
      item({
        id: 'host:@onecli-sh/sdk',
        name: '@onecli-sh/sdk',
        current: '^0.5.0',
        upstreamPin: '2.2.1',
        heldByMerge: true,
      }),
    ]);
    expect(md).toContain('HELD by the last upstream merge');
    expect(md).toContain('^0.5.0');
    expect(md).toContain('2.2.1');
  });

  it('reports upstream drift separately from held items', () => {
    const md = renderAuditMarkdown([item({ upstreamPin: '1.5.0' })]);
    expect(md).toContain('Upstream pins differ');
    expect(md).toContain('upstream `1.5.0`');
    expect(md).not.toContain('HELD by the last upstream merge');
  });

  it('warns that client/server pairs cannot be validated by building', () => {
    const md = renderAuditMarkdown([item({ pairedWith: 'the OneCLI gateway container' })]);
    expect(md).toContain('CANNOT be validated by building');
  });

  it('stays quiet when an outdated item carries no constraints', () => {
    const md = renderAuditMarkdown([item({})]);
    expect(md).not.toContain('HELD by');
    expect(md).not.toContain('Upstream pins differ');
    expect(md).not.toContain('CANNOT be validated');
  });
});
