import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  discoverCodexAgentTargets,
  STAGING_LEFTOVER_MIN_AGE_MS,
  sweepCodexPluginCacheStaging,
  syncCodexLocalMarketplacePluginCache,
  syncCodexSubagents,
} from './codex-sync.js';

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-sync-'));
  vi.spyOn(os, 'homedir').mockReturnValue(tmpDir);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2) + '\n');
}

function writeCodexPlugin(root: string, version: string | undefined, body: string): void {
  writeJson(path.join(root, '.codex-plugin', 'plugin.json'), {
    name: 'bootstrap-workflow-agents',
    ...(version === undefined ? {} : { version }),
    skills: './skills/',
  });
  fs.mkdirSync(path.join(root, 'skills', 'team-build'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'skills', 'team-build', 'SKILL.md'),
    `---\nname: team-build\ndescription: Build\n---\n\n${body}\n`,
  );
}

function setUpLocalMarketplace(version: string | undefined): {
  pluginRoot: string;
  pluginCache: string;
  marketplaceCache: string;
} {
  const marketplaceRoot = path.join(tmpDir, 'plugins', 'bootstrap');
  const pluginRoot = path.join(marketplaceRoot, 'plugins', 'workflow-agents');
  writeCodexPlugin(pluginRoot, version, 'body');
  writeJson(path.join(marketplaceRoot, '.agents', 'plugins', 'marketplace.json'), {
    name: 'example-marketplace',
    plugins: [{ name: 'bootstrap-workflow-agents', source: { source: 'local', path: './plugins/workflow-agents' } }],
  });
  fs.mkdirSync(path.join(tmpDir, '.codex'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpDir, '.codex', 'config.toml'),
    [
      '[plugins."bootstrap-workflow-agents@example-marketplace"]',
      'enabled = true',
      '',
      '[marketplaces.example-marketplace]',
      'source_type = "local"',
      `source = "${marketplaceRoot}"`,
      '',
    ].join('\n'),
  );
  const marketplaceCache = path.join(tmpDir, '.codex', 'plugins', 'cache', 'example-marketplace');
  return { pluginRoot, pluginCache: path.join(marketplaceCache, 'bootstrap-workflow-agents'), marketplaceCache };
}

describe('syncCodexLocalMarketplacePluginCache', () => {
  it('copies enabled local marketplace plugins into the version folder codex plugin add uses', async () => {
    const marketplaceRoot = path.join(tmpDir, 'plugins', 'bootstrap');
    const pluginRoot = path.join(marketplaceRoot, 'plugins', 'workflow-agents');
    writeCodexPlugin(pluginRoot, '0.1.0', 'first body');
    writeJson(path.join(marketplaceRoot, '.agents', 'plugins', 'marketplace.json'), {
      name: 'example-marketplace',
      plugins: [
        {
          name: 'bootstrap-workflow-agents',
          source: { source: 'local', path: './plugins/workflow-agents' },
        },
      ],
    });
    fs.mkdirSync(path.join(tmpDir, '.codex'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.codex', 'config.toml'),
      [
        '[plugins."bootstrap-workflow-agents@example-marketplace"]',
        'enabled = true',
        '',
        '[marketplaces.example-marketplace]',
        'source_type = "local"',
        `source = "${marketplaceRoot}"`,
        '',
      ].join('\n'),
    );

    const pluginCache = path.join(
      tmpDir,
      '.codex',
      'plugins',
      'cache',
      'example-marketplace',
      'bootstrap-workflow-agents',
    );
    fs.mkdirSync(path.join(pluginCache, 'local'), { recursive: true });

    const result = await syncCodexLocalMarketplacePluginCache();

    expect(result.errors).toEqual([]);
    expect(result.installed).toEqual(['bootstrap-workflow-agents@example-marketplace']);
    expect(result.removed).toEqual([]);
    expect(result.linked).toEqual(['bootstrap-workflow-agents@example-marketplace/local->0.1.0']);
    expect(fs.readlinkSync(path.join(pluginCache, 'local'))).toBe('0.1.0');
    const skillIn = (version: string) => path.join(pluginCache, version, 'skills', 'team-build', 'SKILL.md');
    expect(fs.readFileSync(skillIn('0.1.0'), 'utf-8')).toContain('first body');
    expect(fs.readFileSync(skillIn('local'), 'utf-8')).toContain('first body');

    writeCodexPlugin(pluginRoot, '0.1.1', 'second body');
    const bump = await syncCodexLocalMarketplacePluginCache();
    expect(bump.installed).toEqual(['bootstrap-workflow-agents@example-marketplace']);
    expect(bump.removed).toEqual(['bootstrap-workflow-agents@example-marketplace/0.1.0']);
    expect(bump.linked).toEqual(['bootstrap-workflow-agents@example-marketplace/local->0.1.1']);
    expect(fs.readdirSync(pluginCache).sort()).toEqual(['0.1.1', 'local']);
    expect(fs.readlinkSync(path.join(pluginCache, 'local'))).toBe('0.1.1');
    expect(fs.readFileSync(skillIn('0.1.1'), 'utf-8')).toContain('second body');

    writeCodexPlugin(pluginRoot, '0.1.1', 'third body');
    const sameVersion = await syncCodexLocalMarketplacePluginCache();
    expect(sameVersion.updated).toEqual(['bootstrap-workflow-agents@example-marketplace']);
    expect(fs.readFileSync(skillIn('0.1.1'), 'utf-8')).toContain('third body');
  });

  it('caches a local plugin without a manifest version under local, as codex plugin add does', async () => {
    const { pluginCache } = setUpLocalMarketplace(undefined);
    expect((await syncCodexLocalMarketplacePluginCache()).installed).toEqual([
      'bootstrap-workflow-agents@example-marketplace',
    ]);
    expect(fs.readdirSync(pluginCache)).toEqual(['local']);
  });

  it.each(['..', '.', ' ', '1.0/2'])(
    'refuses manifest version %j, as codex plugin add does, and touches nothing',
    async (version) => {
      const { pluginCache, marketplaceCache } = setUpLocalMarketplace(version);
      fs.mkdirSync(path.join(pluginCache, '0.9.0', 'skills'), { recursive: true });

      const result = await syncCodexLocalMarketplacePluginCache();

      expect(result.errors).toEqual([
        `bootstrap-workflow-agents@example-marketplace:invalid-version:${JSON.stringify(version)}`,
      ]);
      expect(result).toMatchObject({ installed: [], updated: [], removed: [] });
      expect(fs.readdirSync(pluginCache)).toEqual(['0.9.0']);
      expect(fs.readdirSync(path.join(pluginCache, '0.9.0'))).toEqual(['skills']);
      expect(fs.readdirSync(marketplaceCache)).toEqual(['bootstrap-workflow-agents']);
    },
  );

  it('copies nothing on a pass over an unchanged plugin and leaves no staging folder', async () => {
    const { pluginCache, marketplaceCache } = setUpLocalMarketplace('1.0.0');
    expect((await syncCodexLocalMarketplacePluginCache()).installed).toEqual([
      'bootstrap-workflow-agents@example-marketplace',
    ]);
    const cachedSkill = path.join(pluginCache, '1.0.0', 'skills', 'team-build', 'SKILL.md');
    const before = fs.statSync(cachedSkill).ino;

    const second = await syncCodexLocalMarketplacePluginCache();

    expect(second).toMatchObject({ installed: [], updated: [], removed: [], leftovers: [], errors: [] });
    expect(second.unchanged).toEqual(['bootstrap-workflow-agents@example-marketplace']);
    expect(fs.statSync(cachedSkill).ino).toBe(before);
    expect(fs.readdirSync(marketplaceCache)).toEqual(['bootstrap-workflow-agents']);
  });

  it('re-copies a plugin whose only change is a file mode', async () => {
    const { pluginRoot, pluginCache } = setUpLocalMarketplace('1.0.0');
    const launcher = path.join(pluginRoot, 'bin', 'launch.sh');
    fs.mkdirSync(path.dirname(launcher), { recursive: true });
    fs.writeFileSync(launcher, '#!/bin/sh\n', { mode: 0o644 });
    await syncCodexLocalMarketplacePluginCache();
    fs.chmodSync(launcher, 0o755);

    const result = await syncCodexLocalMarketplacePluginCache();

    expect(result.updated).toEqual(['bootstrap-workflow-agents@example-marketplace']);
    expect(fs.statSync(path.join(pluginCache, '1.0.0', 'bin', 'launch.sh')).mode & 0o777).toBe(0o755);
  });

  it('keeps the previous copy and leaves no staging folder when a copy fails midway', async () => {
    const { pluginRoot, pluginCache, marketplaceCache } = setUpLocalMarketplace('1.0.0');
    await syncCodexLocalMarketplacePluginCache();
    const cachedSkill = path.join(pluginCache, '1.0.0', 'skills', 'team-build', 'SKILL.md');
    const original = fs.readFileSync(cachedSkill, 'utf-8');
    writeCodexPlugin(pluginRoot, '1.0.0', 'changed body');
    vi.spyOn(fs, 'cpSync').mockImplementationOnce((_source, destination) => {
      fs.mkdirSync(String(destination), { recursive: true });
      fs.writeFileSync(path.join(String(destination), 'partial'), 'x');
      throw new Error('ENOSPC: no space left on device');
    });

    const failed = await syncCodexLocalMarketplacePluginCache();

    expect(failed.errors).toEqual([
      'bootstrap-workflow-agents@example-marketplace:copy:ENOSPC: no space left on device',
    ]);
    expect(fs.readdirSync(marketplaceCache)).toEqual(['bootstrap-workflow-agents']);
    expect(fs.readFileSync(cachedSkill, 'utf-8')).toBe(original);
  });

  it('restores the previous copy when the swap into place fails', async () => {
    const { pluginRoot, pluginCache, marketplaceCache } = setUpLocalMarketplace('1.0.0');
    await syncCodexLocalMarketplacePluginCache();
    const cachedSkill = path.join(pluginCache, '1.0.0', 'skills', 'team-build', 'SKILL.md');
    const original = fs.readFileSync(cachedSkill, 'utf-8');
    writeCodexPlugin(pluginRoot, '1.0.0', 'changed body');
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (path.basename(String(from)) === 'new') throw new Error('EXDEV: cross-device link not permitted');
      rename(from, to);
    });

    const failed = await syncCodexLocalMarketplacePluginCache();

    expect(failed.errors).toEqual([
      'bootstrap-workflow-agents@example-marketplace:copy:EXDEV: cross-device link not permitted',
    ]);
    expect(fs.readFileSync(cachedSkill, 'utf-8')).toBe(original);
    expect(fs.readdirSync(marketplaceCache)).toEqual(['bootstrap-workflow-agents']);
  });

  it('keeps the installed version when publishing a new version fails', async () => {
    const { pluginRoot, pluginCache } = setUpLocalMarketplace('1.0.0');
    await syncCodexLocalMarketplacePluginCache();
    writeCodexPlugin(pluginRoot, '1.0.1', 'next body');
    vi.spyOn(fs, 'cpSync').mockImplementationOnce(() => {
      throw new Error('EIO: i/o error');
    });

    const failed = await syncCodexLocalMarketplacePluginCache();

    expect(failed.errors).toEqual(['bootstrap-workflow-agents@example-marketplace:copy:EIO: i/o error']);
    expect(failed.removed).toEqual([]);
    expect(fs.readdirSync(pluginCache)).toEqual(['1.0.0']);
  });

  it('removes and reports install staging older than the current pass, in every marketplace, and keeps the rest', async () => {
    setUpLocalMarketplace('1.0.0');
    const cache = path.join(tmpDir, '.codex', 'plugins', 'cache');
    const now = Date.now();
    const old = (now - STAGING_LEFTOVER_MIN_AGE_MS - 60_000) / 1000;
    const seed = (relative: string, inner: string, ageSeconds: number) => {
      const dir = path.join(cache, relative);
      const file = path.join(dir, inner, 'README.md');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'x');
      for (let p = file; p.startsWith(dir); p = path.dirname(p)) fs.utimesSync(p, ageSeconds, ageSeconds);
      return file;
    };
    seed('example-marketplace/plugin-install-AbC123', 'some-plugin/1.0.0', old);
    seed('unmanaged-marketplace/plugin-install-XyZ789', 'some-plugin/1.0.0', old);
    seed('example-marketplace/.nanoclaw-sync-Q1w2E3', 'new/.codex-plugin', old);
    seed('example-marketplace/.nanoclaw-sync-Kept01', 'old', old);
    seed('example-marketplace/.nanoclaw-sync-Young1', 'new', now / 1000);
    seed('example-marketplace/plugin-install-Fresh1', 'some-plugin/1.0.0', now / 1000);
    const stillWriting = seed('example-marketplace/plugin-install-Deep22', 'some-plugin/1.0.0', old);
    fs.utimesSync(stillWriting, now / 1000, now / 1000);
    seed('example-marketplace/plugin-install-Odd111', 'some-plugin/plugin.json', old);
    fs.writeFileSync(path.join(cache, 'example-marketplace/plugin-install-Odd111/README.md'), 'stray');
    fs.utimesSync(path.join(cache, 'example-marketplace/plugin-install-Odd111/README.md'), old, old);
    fs.utimesSync(path.join(cache, 'example-marketplace/plugin-install-Odd111'), old, old);
    seed('example-marketplace/plugin-install-Named1', '2.0.0/.claude-plugin', old);
    fs.renameSync(
      path.join(cache, 'example-marketplace/plugin-install-Named1/2.0.0/.claude-plugin/README.md'),
      path.join(cache, 'example-marketplace/plugin-install-Named1/2.0.0/.claude-plugin/plugin.json'),
    );

    const result = await syncCodexLocalMarketplacePluginCache(now);

    expect(result.leftovers.sort()).toEqual([
      'example-marketplace/.nanoclaw-sync-Q1w2E3',
      'example-marketplace/.nanoclaw-sync-Young1',
      'example-marketplace/plugin-install-AbC123',
      'example-marketplace/plugin-install-Odd111',
      'unmanaged-marketplace/plugin-install-XyZ789',
    ]);
    expect(result.inFlight.sort()).toEqual([
      'example-marketplace/plugin-install-Deep22',
      'example-marketplace/plugin-install-Fresh1',
    ]);
    expect(result.errors).toEqual([
      'example-marketplace/.nanoclaw-sync-Kept01:holds-a-previous-copy-with-no-valid-target',
    ]);
    expect(fs.readdirSync(path.join(cache, 'example-marketplace')).sort()).toEqual([
      '.nanoclaw-sync-Kept01',
      'bootstrap-workflow-agents',
      'plugin-install-Deep22',
      'plugin-install-Fresh1',
      'plugin-install-Named1',
    ]);
    expect(fs.readdirSync(path.join(cache, 'unmanaged-marketplace'))).toEqual([]);
  });

  it('puts the previous copy back on the next pass when a swap and its rollback both failed', async () => {
    const { pluginRoot, pluginCache, marketplaceCache } = setUpLocalMarketplace('1.0.0');
    await syncCodexLocalMarketplacePluginCache();
    const cachedSkill = path.join(pluginCache, '1.0.0', 'skills', 'team-build', 'SKILL.md');
    const original = fs.readFileSync(cachedSkill, 'utf-8');
    writeCodexPlugin(pluginRoot, '1.0.0', 'changed body');
    const rename = fs.renameSync;
    const failing = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (['new', 'old'].includes(path.basename(String(from)))) throw new Error('EIO: i/o error');
      rename(from, to);
    });

    const failed = await syncCodexLocalMarketplacePluginCache();
    expect(failed.errors).toEqual([expect.stringMatching(/:copy:EIO: i\/o error; previous copy left at .*\/old: EIO/)]);
    expect(fs.existsSync(path.join(pluginCache, '1.0.0'))).toBe(false);
    failing.mockRestore();
    writeCodexPlugin(pluginRoot, '1.0.0', 'body');

    const next = await syncCodexLocalMarketplacePluginCache();

    expect(next.restored).toEqual(['example-marketplace/bootstrap-workflow-agents/1.0.0']);
    expect(next.unchanged).toEqual(['bootstrap-workflow-agents@example-marketplace']);
    expect(fs.readFileSync(cachedSkill, 'utf-8')).toBe(original);
    expect(fs.readdirSync(marketplaceCache)).toEqual(['bootstrap-workflow-agents']);
  });

  it('removes a legacy local link of a plugin that is disabled', async () => {
    const { pluginCache } = setUpLocalMarketplace('1.0.0');
    fs.mkdirSync(path.join(pluginCache, 'local'), { recursive: true });
    expect((await syncCodexLocalMarketplacePluginCache()).linked).toEqual([
      'bootstrap-workflow-agents@example-marketplace/local->1.0.0',
    ]);
    const config = path.join(tmpDir, '.codex', 'config.toml');
    fs.writeFileSync(config, fs.readFileSync(config, 'utf-8').replace('enabled = true', 'enabled = false'));

    const result = await syncCodexLocalMarketplacePluginCache();

    expect(result.removed.sort()).toEqual([
      'bootstrap-workflow-agents@example-marketplace/1.0.0',
      'bootstrap-workflow-agents@example-marketplace/local',
    ]);
    expect(fs.readdirSync(pluginCache)).toEqual([]);
  });

  it('reports a manifest that is not an object for that plugin alone', async () => {
    const { pluginRoot } = setUpLocalMarketplace('1.0.0');
    fs.writeFileSync(path.join(pluginRoot, '.codex-plugin', 'plugin.json'), 'null');

    const result = await syncCodexLocalMarketplacePluginCache();

    expect(result.errors).toEqual(['bootstrap-workflow-agents@example-marketplace:read-plugin-json:not-an-object']);
    expect(result.installed).toEqual([]);
  });

  it('does not cache disabled local marketplace plugins', async () => {
    const marketplaceRoot = path.join(tmpDir, 'plugins', 'bootstrap');
    const pluginRoot = path.join(marketplaceRoot, 'plugins', 'workflow-agents');
    writeCodexPlugin(pluginRoot, '0.1.0', 'body');
    writeJson(path.join(marketplaceRoot, '.agents', 'plugins', 'marketplace.json'), {
      name: 'example-marketplace',
      plugins: [
        {
          name: 'bootstrap-workflow-agents',
          source: { source: 'local', path: './plugins/workflow-agents' },
        },
      ],
    });
    fs.mkdirSync(path.join(tmpDir, '.codex'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.codex', 'config.toml'),
      [
        '[plugins."bootstrap-workflow-agents@example-marketplace"]',
        'enabled = false',
        '',
        '[marketplaces.example-marketplace]',
        'source_type = "local"',
        `source = "${marketplaceRoot}"`,
        '',
      ].join('\n'),
    );

    const result = await syncCodexLocalMarketplacePluginCache();

    expect(result.installed).toEqual([]);
    expect(result.skipped).toContain('bootstrap-workflow-agents@example-marketplace:disabled');
    expect(
      fs.existsSync(
        path.join(tmpDir, '.codex', 'plugins', 'cache', 'example-marketplace', 'bootstrap-workflow-agents', 'local'),
      ),
    ).toBe(false);
  });

  it('copies enabled Git marketplace plugins from Codex marketplace checkouts using the plugin version', async () => {
    const marketplaceRoot = path.join(tmpDir, '.codex', '.tmp', 'marketplaces', 'example-marketplace');
    const pluginRoot = path.join(marketplaceRoot, 'plugins', 'workflow-agents');
    writeCodexPlugin(pluginRoot, '0.1.0', 'git body');
    writeJson(path.join(marketplaceRoot, '.agents', 'plugins', 'marketplace.json'), {
      name: 'example-marketplace',
      plugins: [
        {
          name: 'bootstrap-workflow-agents',
          source: { source: 'local', path: './plugins/workflow-agents' },
        },
      ],
    });
    fs.mkdirSync(path.join(tmpDir, '.codex'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.codex', 'config.toml'),
      [
        '[plugins."bootstrap-workflow-agents@example-marketplace"]',
        'enabled = true',
        '',
        '[marketplaces.example-marketplace]',
        'source_type = "git"',
        'source = "https://github.com/davekim917/bootstrap.git"',
        'ref = "main"',
        'last_revision = "3eb8fabbac0f019a8b65e061db96673d3b43ef1a"',
        '',
      ].join('\n'),
    );

    const result = await syncCodexLocalMarketplacePluginCache();

    expect(result.errors).toEqual([]);
    expect(result.installed).toEqual(['bootstrap-workflow-agents@example-marketplace']);
    const cachedSkill = path.join(
      tmpDir,
      '.codex',
      'plugins',
      'cache',
      'example-marketplace',
      'bootstrap-workflow-agents',
      '0.1.0',
      'skills',
      'team-build',
      'SKILL.md',
    );
    expect(fs.readFileSync(cachedSkill, 'utf-8')).toContain('git body');
  });
});

describe('discoverCodexAgentTargets', () => {
  it('leaves workgroup login homes out of the host agent roster sync', () => {
    const host = path.join(tmpDir, '.codex-secondary');
    const scoped = path.join(tmpDir, '.codex-containers-workgroup-example-retail');
    writeJson(path.join(host, 'auth.json'), {});
    writeJson(path.join(scoped, 'auth.json'), {});
    const targets = discoverCodexAgentTargets(path.join(tmpDir, 'groups'));
    expect(targets).toContain(path.join(host, 'agents'));
    expect(targets).not.toContain(path.join(scoped, 'agents'));
  });

  it('adds groups/<folder>/.codex/agents for every group with a readable container.json', () => {
    const groupsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-sync-groups-'));
    try {
      // provider=codex → target
      fs.mkdirSync(path.join(groupsDir, 'acme-codex'));
      fs.writeFileSync(path.join(groupsDir, 'acme-codex', 'container.json'), JSON.stringify({ provider: 'codex' }));
      // A plain Claude group is codex-capable now: host Codex auth reaches every
      // container, so every group needs the roster.
      fs.mkdirSync(path.join(groupsDir, 'acme'));
      fs.writeFileSync(path.join(groupsDir, 'acme', 'container.json'), JSON.stringify({ provider: 'claude' }));
      // Even one still carrying the retired opt-out on disk.
      fs.mkdirSync(path.join(groupsDir, 'acme-optout'));
      fs.writeFileSync(
        path.join(groupsDir, 'acme-optout', 'container.json'),
        JSON.stringify({ provider: 'claude', codexHostAuth: false }),
      );
      // provider=opencode2, which never carried the key at all
      fs.mkdirSync(path.join(groupsDir, 'acme-opencode'));
      fs.writeFileSync(
        path.join(groupsDir, 'acme-opencode', 'container.json'),
        JSON.stringify({ provider: 'opencode2' }),
      );
      // malformed container.json → skipped, no throw. A readable config is still
      // what makes a directory a group.
      fs.mkdirSync(path.join(groupsDir, 'broken-codex'));
      fs.writeFileSync(path.join(groupsDir, 'broken-codex', 'container.json'), '{nope');
      // no container.json at all → not a group
      fs.mkdirSync(path.join(groupsDir, 'not-a-group'));

      const targets = discoverCodexAgentTargets(groupsDir);
      for (const folder of ['acme-codex', 'acme', 'acme-optout', 'acme-opencode']) {
        expect(targets).toContain(path.join(groupsDir, folder, '.codex', 'agents'));
      }
      expect(targets).not.toContain(path.join(groupsDir, 'broken-codex', '.codex', 'agents'));
      expect(targets).not.toContain(path.join(groupsDir, 'not-a-group', '.codex', 'agents'));
      // the global host-CLI roster target is still present
      expect(targets).toContain(path.join(os.homedir(), '.codex', 'agents'));
    } finally {
      fs.rmSync(groupsDir, { recursive: true, force: true });
    }
  });
});

describe('retired worker sync', () => {
  it('removes source-retired managed workers but preserves unmanaged and specialized roles', () => {
    const source = path.join(tmpDir, '.claude/agents');
    const target = path.join(tmpDir, '.codex/agents');
    fs.mkdirSync(source, { recursive: true });
    fs.mkdirSync(target, { recursive: true });
    for (const name of ['worker-fast', 'worker', 'worker-high', 'worker-codex']) {
      fs.writeFileSync(path.join(target, `${name}.toml`), '# managed by nanoclaw codex-sync\n');
    }
    fs.writeFileSync(path.join(target, 'custom.toml'), 'name = "custom"\n');
    fs.writeFileSync(
      path.join(source, 'impeccable-reviewer.md'),
      '---\nname: impeccable-reviewer\ndescription: Specialized review\n---\nReview.\n',
    );
    syncCodexSubagents();
    for (const name of ['worker-fast', 'worker', 'worker-high', 'worker-codex']) {
      expect(fs.existsSync(path.join(target, `${name}.toml`))).toBe(false);
    }
    expect(fs.readFileSync(path.join(target, 'custom.toml'), 'utf8')).toBe('name = "custom"\n');
    expect(fs.existsSync(path.join(target, 'impeccable-reviewer.toml'))).toBe(true);
  });

  it('gives Codex no role for an agent that names a Claude model, and prunes one it wrote before', () => {
    const source = path.join(tmpDir, '.claude/agents');
    const target = path.join(tmpDir, '.codex/agents');
    fs.mkdirSync(source, { recursive: true });
    const agent = (name: string, model: string) =>
      fs.writeFileSync(
        path.join(source, `${name}.md`),
        `---\nname: ${name}\ndescription: Reviewer. Example: review this\nmodel: ${model}\n---\nReview.\n`,
      );
    agent('claude-reviewer', 'inherit');
    agent('any-model-reviewer', '"inherit" # the parent model');
    agent('folded-inherit-reviewer', '>-\n  inherit');
    agent('indented-claude-reviewer', '\n  opus');
    agent('unparseable-model-reviewer', '[');
    agent('mapping-model-reviewer', '{ toString: opus }');
    agent('commented-claude-reviewer', '\n# the gate reviewer\n  opus');
    fs.symlinkSync(path.join(tmpDir, 'gone.md'), path.join(source, 'unreadable-reviewer.md'));
    syncCodexSubagents();
    expect(fs.existsSync(path.join(target, 'claude-reviewer.toml'))).toBe(true);

    agent('claude-reviewer', 'opus');
    syncCodexSubagents();

    expect(fs.existsSync(path.join(target, 'claude-reviewer.toml'))).toBe(false);
    expect(fs.existsSync(path.join(target, 'any-model-reviewer.toml'))).toBe(true);
    expect(fs.existsSync(path.join(target, 'folded-inherit-reviewer.toml'))).toBe(true);
    expect(fs.existsSync(path.join(target, 'indented-claude-reviewer.toml'))).toBe(false);
    expect(fs.existsSync(path.join(target, 'unparseable-model-reviewer.toml'))).toBe(false);
    expect(fs.existsSync(path.join(target, 'mapping-model-reviewer.toml'))).toBe(false);
    expect(fs.existsSync(path.join(target, 'commented-claude-reviewer.toml'))).toBe(false);
  });
});

describe('host shutdown', () => {
  it('starts no cache sync or sweep when shutdown fires while it waits for the cache lock', async () => {
    const { pluginCache } = setUpLocalMarketplace('0.1.0');
    const lock = path.join(tmpDir, '.codex', '.plugin-cache-sync.lock');
    const release = path.join(tmpDir, 'release');
    fs.writeFileSync(release, '');
    const holder = spawn('flock', [lock, 'sh', '-c', 'while [ -e "$0" ]; do sleep 0.05; done', release], {
      stdio: 'ignore',
    });
    const held = new Promise((resolve) => holder.once('close', resolve));
    await vi.waitFor(() => expect(spawnSync('flock', ['-n', lock, 'true']).status).toBe(1));
    expect(fs.existsSync(pluginCache)).toBe(false);

    const host = new AbortController();
    const sync = syncCodexLocalMarketplacePluginCache(undefined, host.signal);
    const sweep = sweepCodexPluginCacheStaging(undefined, host.signal);
    host.abort(new Error('host shutting down'));
    fs.rmSync(release);
    await held;

    await expect(sync).rejects.toThrow('host shutting down');
    await expect(sweep).rejects.toThrow('host shutting down');
    expect(fs.existsSync(pluginCache)).toBe(false);
  });
});
