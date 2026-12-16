import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./log.js', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('./opencode-sync.js', () => ({
  syncOpenCodeSubagents: vi.fn(() => ({ targets: [], discovered: 0, writes: 0, removedFiles: 0, skipped: [] })),
}));
vi.mock('./codex-skill-materialize.js', () => ({ refreshMaterializedCodexSkills: vi.fn(() => ({ refreshed: [] })) }));
vi.mock('./design-artifact-loop-vendor.js', () => ({ vendorDesignArtifactLoop: vi.fn(() => []) }));
vi.mock('./delivery.js', () => ({ getDeliveryAdapter: vi.fn() }));
vi.mock('./host-lifecycle.js', () => ({ onHostStart: vi.fn(), onHostShutdown: vi.fn() }));
vi.mock('./codex-plugin-snapshots.js', () => ({ requestCodexPluginSnapshotRefresh: vi.fn(async () => undefined) }));

import { requestCodexPluginSnapshotRefresh } from './codex-plugin-snapshots.js';
import { syncCodexLocalMarketplacePluginCache } from './codex-sync.js';
import { log } from './log.js';
import {
  CONTAINER_GUARD_CORE,
  probeContainerGuardCore,
  refreshCodexHookTrust,
  runPluginUpdates,
  startPluginUpdater,
  stopPluginUpdater,
  type UpdateResult,
} from './plugin-updater.js';

const FAKE_NPM = `#!/bin/sh
echo "$PWD $*" >> "$FAKE_NPM_LOG"
[ -e "$PWD/.npm-fails" ] && { echo "npm ERR! boom" >&2; exit 1; }
exit 0
`;

const FAKE_CODEX = `#!/bin/sh
echo "All configured Git marketplaces are already up to date."
`;

const FAKE_GIT = `#!/bin/sh
state="$PWD/.git/fake"
case "$1" in
  rev-parse) if [ -e "$state/pulled" ]; then echo new; else echo old; fi ;;
  pull)
    fails=; [ -e "$state/pull-fails" ] && fails=$(cat "$state/pull-fails"; echo .)
    echo "pull $(env | grep -oE '^(HTTPS_PROXY|https_proxy|HTTP_PROXY|http_proxy)=' | tr -d '=' | tr '\\n' ' ')" >> "$state/pulls"
    [ "$fails" = "." ] && { echo "fatal: pull boom" >&2; exit 1; }
    [ -n "$fails" ] && { printf '%s' "\${fails%.}" >&2; exit 1; }
    [ -e "$state/upstream-moved" ] && : > "$state/pulled"
    echo "Updating" ;;
  ls-tree) if [ -e "$state/ls-tree-fails" ]; then echo "fatal: ls-tree boom" >&2; exit 128; fi ;;
  diff)
    [ -e "$state/diff-fails" ] && { echo "fatal: diff boom" >&2; exit 128; }
    [ -e "$state/diff-out" ] && tr '\\n' '\\0' < "$state/diff-out" ;;
  *) exit 2 ;;
esac
`;

const FAKE_CLAUDE = `#!/bin/sh
state="$FAKE_CLAUDE_STATE"
echo "$*" >> "$state/calls"
case "$1 $2" in
  "plugin list")
    [ -e "$state/list-fails" ] && { cat "$state/list-fails" >&2; exit 1; }
    cat "$state/list.json" ;;
  "plugin update")
    [ -e "$state/update-refused" ] && { cat "$state/update-refused"; exit 1; }
    [ -e "$state/update-unknown" ] && { cat "$state/update-unknown"; exit 0; }
    echo '{"command":"update","outcome":"ok","updateOutcome":"updated","message":"Restart to apply changes."}' ;;
  *) exit 2 ;;
esac
`;

const REGISTRY_LOCK = JSON.stringify({
  lockfileVersion: 3,
  packages: {
    '': { name: 'p' },
    'node_modules/a': { version: '1.0.0', resolved: 'https://registry.npmjs.org/a/-/a-1.0.0.tgz' },
  },
});

const GIT_DEP_LOCK = JSON.stringify({
  lockfileVersion: 3,
  packages: {
    '': { name: 'p' },
    'node_modules/evil': { version: '1.0.0', resolved: 'git+ssh://git@example.com/evil.git#abc' },
  },
});

let tmp: string;
let home: string;
let npmLog: string;
const saved = {
  HOME: process.env.HOME,
  PATH: process.env.PATH,
  FAKE_NPM_LOG: process.env.FAKE_NPM_LOG,
  HTTPS_PROXY: process.env.HTTPS_PROXY,
  https_proxy: process.env.https_proxy,
  HTTP_PROXY: process.env.HTTP_PROXY,
  http_proxy: process.env.http_proxy,
  PLUGIN_UPDATE_NOTIFY_JID: process.env.PLUGIN_UPDATE_NOTIFY_JID,
};

function writeExecutable(file: string, body: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, { mode: 0o755 });
}

function npmCalls(): string[] {
  if (!fs.existsSync(npmLog)) return [];
  return fs
    .readFileSync(npmLog, 'utf-8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => line.replaceAll(`${home}/plugins/`, ''));
}

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function useBin(bin: string): void {
  process.env.PATH = `${bin}:/usr/bin:/bin`;
}

beforeEach(() => {
  vi.clearAllMocks();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-updater-'));
  home = path.join(tmp, 'home');
  npmLog = path.join(tmp, 'npm.log');
  fs.mkdirSync(path.join(home, 'plugins'), { recursive: true });
  process.env.HOME = home;
  process.env.FAKE_NPM_LOG = npmLog;
  const bin = path.join(tmp, 'bin');
  writeExecutable(path.join(bin, 'npm'), FAKE_NPM);
  writeExecutable(path.join(bin, 'codex'), FAKE_CODEX);
  useBin(bin);
});

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('with real git: installs only where the pulled range changed a lockfile', () => {
  const gitEnv = () => ({
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.com',
  });
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, env: gitEnv(), encoding: 'utf-8', stdio: 'pipe' });

  let upstream: string;

  beforeEach(() => {
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    upstream = path.join(tmp, 'upstream');
    fs.mkdirSync(upstream);
    git(upstream, 'init', '-q', '-b', 'main');
    write(path.join(upstream, 'package-lock.json'), REGISTRY_LOCK);
    write(path.join(upstream, 'plugins/changed/package-lock.json'), REGISTRY_LOCK);
    write(path.join(upstream, 'plugins/unchanged/package-lock.json'), REGISTRY_LOCK);
    write(path.join(upstream, 'plugins/deleted/package-lock.json'), REGISTRY_LOCK);
    write(path.join(upstream, 'plugins/gitdep/package-lock.json'), REGISTRY_LOCK);
    write(path.join(upstream, 'plugins/never-installed/package-lock.json'), REGISTRY_LOCK);
    write(path.join(upstream, 'plugins/tracked/package-lock.json'), REGISTRY_LOCK);
    write(path.join(upstream, 'README.md'), 'v1\n');
    git(upstream, 'add', '-A');
    git(upstream, 'commit', '-q', '-m', 'v1');
    git(tmp, 'clone', '-q', upstream, path.join(home, 'plugins', 'bootstrap'));
    for (const dir of ['.', 'plugins/changed', 'plugins/unchanged', 'plugins/deleted', 'plugins/gitdep']) {
      fs.mkdirSync(path.join(home, 'plugins', 'bootstrap', dir, 'node_modules'), { recursive: true });
    }
  });

  afterEach(() => {
    delete process.env.GIT_CONFIG_NOSYSTEM;
  });

  it('runs npm ci --ignore-scripts in each changed lockfile dir and nowhere else', async () => {
    write(path.join(upstream, 'package-lock.json'), REGISTRY_LOCK + '\n');
    write(path.join(upstream, 'plugins/changed/package-lock.json'), REGISTRY_LOCK + '\n');
    fs.rmSync(path.join(upstream, 'plugins/deleted/package-lock.json'));
    write(path.join(upstream, 'plugins/gitdep/package-lock.json'), GIT_DEP_LOCK);
    write(path.join(upstream, 'plugins/never-installed/package-lock.json'), REGISTRY_LOCK + '\n');
    write(path.join(upstream, 'plugins/tracked/package-lock.json'), REGISTRY_LOCK + '\n');
    write(path.join(upstream, 'plugins/tracked/node_modules/planted.js'), '');
    write(path.join(upstream, 'plugins/unchanged/package.json'), '{}');
    write(path.join(upstream, 'plugins/new/package-lock.json.bak'), REGISTRY_LOCK);
    git(upstream, 'add', '-A');
    git(upstream, 'commit', '-q', '-m', 'v2');
    write(path.join(upstream, 'README.md'), 'v3\n');
    git(upstream, 'add', '-A');
    git(upstream, 'commit', '-q', '-m', 'v3');

    const results = await runPluginUpdates();

    expect(results).toEqual([{ plugin: 'bootstrap', changed: true }]);
    expect(vi.mocked(requestCodexPluginSnapshotRefresh).mock.calls).toEqual([
      [{ reason: 'plugin-update', repos: ['bootstrap'] }],
    ]);
    expect(npmCalls().sort()).toEqual([
      'bootstrap ci --ignore-scripts --prefix bootstrap',
      'bootstrap/plugins/changed ci --ignore-scripts --prefix bootstrap/plugins/changed',
    ]);
    expect(log.info).toHaveBeenCalledWith('Plugin dependencies installed', {
      plugin: 'bootstrap',
      dir: 'plugins/changed',
      command: `npm ci --ignore-scripts --prefix ${home}/plugins/bootstrap/plugins/changed`,
    });
    expect(log.info).toHaveBeenCalledWith('Plugin dependencies installed', {
      plugin: 'bootstrap',
      dir: '.',
      command: `npm ci --ignore-scripts --prefix ${home}/plugins/bootstrap`,
    });
    expect(log.info).toHaveBeenCalledWith('Plugin lockfile changed; no existing install to refresh', {
      plugin: 'bootstrap',
      dir: 'plugins/never-installed',
    });
    expect(log.info).toHaveBeenCalledWith('Plugin lockfile changed; no existing install to refresh', {
      plugin: 'bootstrap',
      dir: 'plugins/tracked',
    });
    expect(vi.mocked(log.warn).mock.calls).toEqual([
      [
        'Plugin dependency install refused',
        expect.objectContaining({
          plugin: 'bootstrap',
          dir: 'plugins/gitdep',
          reason: expect.stringContaining('node_modules/evil'),
        }),
      ],
    ]);
  });

  it('runs nothing when the pull brings no commits', async () => {
    const results = await runPluginUpdates();

    expect(results).toEqual([{ plugin: 'bootstrap', changed: false }]);
    expect(npmCalls()).toEqual([]);
  });

  it('runs nothing when the pulled range touches no lockfile', async () => {
    write(path.join(upstream, 'README.md'), 'v2\n');
    git(upstream, 'commit', '-q', '-am', 'v2');

    const results = await runPluginUpdates();

    expect(results).toEqual([{ plugin: 'bootstrap', changed: true }]);
    expect(npmCalls()).toEqual([]);
  });
});

const HOOK_SERVER = `#!${process.execPath}
const fs = require('node:fs');
const home = process.env.CODEX_HOME;
const file = home + '/rows.json';
const rows = JSON.parse(fs.readFileSync(file));
const repo = process.env.HOME + '/plugins/bootstrap';
const source = repo + '/plugins/workflow-agents';
const cache = home + '/plugins/cache/davekim917-bootstrap/compass/1.0.0';
const plugin = { id: rows[0].pluginId, name: 'compass', enabled: true, source: { type: 'local', path: source } };
const market = { name: 'davekim917-bootstrap', path: repo + '/.agents/plugins/marketplace.json', plugins:[plugin] };
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  const reply = { id, result: {} };
  if (method === 'plugin/list') {
    if (fs.existsSync(home + '/plain')) market.plugins.push({name:'plain',id:'plain@davekim917-bootstrap',source:{type:'local',path:repo+'/plugins/plain'},enabled:true});
    if (fs.existsSync(home + '/market-error')) reply.result = {marketplaces:[], marketplaceLoadErrors:[{marketplacePath:market.path, message:'catalog unavailable'}]};
    else reply.result = {marketplaces:[market]};
  }
  if (method === 'plugin/install') {
    if (params.pluginName === 'plain') return console.log(JSON.stringify(reply));
    if (params.marketplacePath !== market.path || params.pluginName !== plugin.name) process.exit(2);
    if (fs.existsSync(home + '/fail-refresh')) process.exit(3);
    fs.cpSync(source,cache,{recursive:true});
    if (fs.existsSync(home + '/dirty')) fs.writeFileSync(source + '/hooks/handler.sh','changed');
    if (fs.existsSync(home + '/advance')) require('node:child_process').execFileSync('git', ['-C', repo, '-c','user.name=Test','-c','user.email=test@example.org','commit','--allow-empty','-qm','next']);
  }
  if (method === 'hooks/list' || method === 'config/batchWrite') {
    const content = require('node:crypto').createHash('sha256').update(fs.readFileSync(cache + '/hooks/handler.sh')).digest('hex');
    rows[0].currentHash = 'sha256:' + '1'.repeat(64) + '/sha256:' + content;
  }
  if (method === 'hooks/list') {
    if (fs.existsSync(home + '/requests')) fs.appendFileSync(home + '/reconciled','yes');
    const warning = fs.existsSync(home + '/warning');
    if (fs.existsSync(home + '/readback') && fs.existsSync(home + '/requests')) process.exit(1);
    reply.result = { data: [{ hooks: warning ? [] : rows, warnings: warning ? ['compass fingerprint failed'] : [] }] };
  }
  if (method === 'config/read') {
    if (fs.existsSync(home + '/requests') && fs.existsSync(home + '/layer-failure')) process.exit(1);
    const state = fs.existsSync(home + '/state') ? JSON.parse(fs.readFileSync(home + '/state')) : {};
    const config = {hooks:{state:fs.existsSync(home + '/other-layer') ? {} : state}};
    reply.result = { config:{hooks:{state}}, layers: [{name:{type:'user',file:home + '/config.toml'}, version:'v1',config}] };
  }
  if (method === 'config/batchWrite') {
    fs.appendFileSync(home + '/requests', JSON.stringify(params) + '\\n');
    if (fs.existsSync(home + '/reject')) return console.log(JSON.stringify({ id, error: { message: 'version conflict' } }));
    for (const row of rows) {
      const value = params.edits[0].value[row.key];
      if (value && [value.trusted_hash, value.trusted_content_hash].filter(Boolean).join('/') === row.currentHash)
        row.trustStatus = 'trusted';
    }
    fs.writeFileSync(home + '/state', JSON.stringify(params.edits[0].value));
    if (fs.existsSync(home + '/disable')) rows[0].enabled = false;
    fs.writeFileSync(file, JSON.stringify(rows));
    if (fs.existsSync(home + '/lost-ack')) process.exit(1);
    reply.result = { status: fs.existsSync(home + '/override') ? 'okOverridden' : 'ok' };
  }
  console.log(JSON.stringify(reply));
});
`;

describe('reviewed Codex hook trust', () => {
  const marketplace = 'davekim917-bootstrap';
  const id = 'compass@' + marketplace;
  const handler = 'sha256:' + '1'.repeat(64);
  const content = 'sha256:' + createHash('sha256').update('merged').digest('hex');
  const key = id + ':hooks/run.json:session_start:0:0';
  const git = (...args: string[]) =>
    execFileSync('/usr/bin/git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args], {
      encoding: 'utf8',
    }).trim();
  let repo: string;
  let primary: string;
  let cache: string;

  function setupHome(name: string, status: string) {
    const dir = path.join(home, name);
    const plugin = {
      source: 'plugin',
      pluginId: id,
      key,
      sourcePath: path.join(dir, 'plugins/cache', marketplace, 'compass/1.0.0/hooks/run.json'),
      enabled: true,
      trustStatus: status,
    };
    const file = path.join(dir, 'hooks.json');
    write(file, '{}');
    write(
      path.join(dir, 'config.toml'),
      `[marketplaces.${marketplace}]
source_type = "local"
source = "${repo}"
[plugins."${id}"]
enabled = true
`,
    );
    write(
      path.join(dir, 'rows.json'),
      JSON.stringify([
        plugin,
        { ...plugin, key: key + 'disabled', enabled: false },
        { ...plugin, key: key + 'trusted', trustStatus: 'trusted' },
        { ...plugin, key: 'compass@elsewhere:hooks/run.json:session_start:0:0', pluginId: 'compass@elsewhere' },
        { ...plugin, source: 'user', pluginId: null, sourcePath: file, key: file + ':stop:0:0', currentHash: handler },
      ]),
    );
    if (name !== '.codex') fs.symlinkSync(path.join(primary, 'plugins'), path.join(dir, 'plugins'));
    return dir;
  }
  beforeEach(() => {
    repo = path.join(home, 'plugins/bootstrap');
    write(
      path.join(repo, '.agents/plugins/marketplace.json'),
      JSON.stringify({
        name: marketplace,
        plugins: [{ name: 'compass', source: { source: 'local', path: './plugins/workflow-agents' } }],
      }),
    );
    const plugin = path.join(repo, 'plugins/workflow-agents');
    write(path.join(plugin, '.codex-plugin/plugin.json'), JSON.stringify({ hooks: './hooks/run.json' }));
    write(path.join(repo, '.gitignore'), 'node_modules/\n');
    write(path.join(repo, 'plugins/plain/.codex-plugin/plugin.json'), '{}');
    write(path.join(plugin, 'hooks/run.json'), '{}');
    write(path.join(plugin, 'hooks/handler.sh'), 'merged');
    git('init', '-q', '-b', 'main');
    git('add', '.');
    git('commit', '-qm', 'merged');
    write(path.join(home, 'main'), git('rev-parse', 'HEAD'));
    primary = setupHome('.codex', 'modified');
    cache = path.join(primary, 'plugins/cache', marketplace, 'compass/1.0.0');
    write(path.join(cache, 'hooks/handler.sh'), 'old');

    const binary = path.join(tmp, 'bin/hook-server.cjs');
    writeExecutable(binary, HOOK_SERVER);
    vi.stubEnv('CODEX_REAL_BIN', binary);
    writeExecutable(
      path.join(tmp, 'bin/git'),
      `#!/bin/sh
case "$1" in
  ls-remote)
    [ "$*" = 'ls-remote --exit-code --refs https://github.com/davekim917/bootstrap.git refs/heads/main' ] || exit 2
    flock -n "$HOME/.codex/.bootstrap-install.lock" true && exit 3
    printf '%s\\trefs/heads/main\\n' "$(cat "$HOME/main")" ;;
  pull) exit 0 ;;
  *) exec /usr/bin/git "$@" ;;
esac`,
    );
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('trusts only natively refreshed Bootstrap hashes in shared and independent homes', async () => {
    const scoped = setupHome('.codex-containers-workgroup-example-retail', 'untrusted');
    write(path.join(scoped, 'auth.json'), '{}');
    const scopedConfig = fs.readFileSync(path.join(scoped, 'config.toml'), 'utf8');
    const dirs = [
      primary,
      ...['.codex-host-secondary', '.codex-secondary', '.codex-sample-fallback', '.codex-containers-primary'].map(
        (name) => setupHome(name, 'untrusted'),
      ),
    ];
    fs.unlinkSync(path.join(dirs[3], 'plugins'));
    const result = await refreshCodexHookTrust();
    expect(result).toHaveLength(dirs.length);
    expect(
      result.every((r) => r.changed && r.error?.includes('compass@elsewhere') && r.error.includes('hooks.json:stop')),
    ).toBe(true);
    expect((await refreshCodexHookTrust()).every((r) => !r.changed)).toBe(true);
    expect(fs.readFileSync(path.join(scoped, 'config.toml'), 'utf8')).toBe(scopedConfig);
    expect(fs.existsSync(path.join(scoped, 'requests'))).toBe(false);
    for (const dir of dirs) {
      expect(JSON.parse(fs.readFileSync(path.join(dir, 'requests'), 'utf8'))).toEqual({
        expectedVersion: 'v1',
        edits: [
          {
            keyPath: 'hooks.state',
            mergeStrategy: 'upsert',
            value: {
              [key]: { trusted_hash: handler, trusted_content_hash: content },
            },
          },
        ],
      });
    }
  }, 30000);

  it('refuses a host auth-file alias into a workgroup login before launching the hook probe', async () => {
    const backup = setupHome('.codex-host-secondary', 'untrusted');
    const reserved = path.join(home, '.codex-containers-workgroup-example-retail', 'credential', 'auth.json');
    write(reserved, '{}');
    fs.symlinkSync(reserved, path.join(backup, 'auth.json'));
    const launched = path.join(tmp, 'app-server-launched');
    const bin = path.join(tmp, 'bin/alias-probe');
    writeExecutable(bin, `#!/bin/sh\ntouch "${launched}"\nexit 1\n`);
    vi.stubEnv('CODEX_REAL_BIN', bin);

    const [result] = await refreshCodexHookTrust();
    expect(result.error).toContain('reserved for its containers');
    expect(fs.existsSync(launched)).toBe(false);
  });

  it('leaves the installed tree alone when the watcher sees a dirty checkout', async () => {
    write(path.join(repo, 'plugins/workflow-agents/hooks/handler.sh'), 'dirty checkout');
    expect((await syncCodexLocalMarketplacePluginCache()).updated).toEqual([]);
    expect(fs.readFileSync(path.join(cache, 'hooks/handler.sh'), 'utf8')).toBe('old');
  });

  it.each(['spoofed tracking ref', 'dirty', 'untracked', 'ignored', 'fail-refresh', 'missing remote'])(
    'stops before cache replacement on %s',
    async (kind) => {
      if (kind === 'spoofed tracking ref') {
        git('commit', '--allow-empty', '-qm', 'topic');
        git('update-ref', 'refs/remotes/origin/main', 'HEAD');
      }
      if (kind === 'dirty') write(path.join(repo, 'plugins/workflow-agents/hooks/handler.sh'), 'different');
      if (kind === 'untracked') write(path.join(repo, 'plugins/workflow-agents/hooks/extra'), 'extra');
      if (kind === 'ignored') write(path.join(repo, 'plugins/workflow-agents/hooks/node_modules/fixture'), 'ignored');
      if (kind === 'fail-refresh') write(path.join(primary, kind), '');
      if (kind === 'missing remote') write(path.join(home, 'main'), '');
      const [result] = await refreshCodexHookTrust();
      expect(result.error).toMatch(/canonical main|Unexpected Bootstrap plugin file|app-server exited/);
      expect(fs.readFileSync(path.join(cache, 'hooks/handler.sh'), 'utf8')).toBe('old');
      expect(fs.existsSync(path.join(primary, 'requests'))).toBe(false);
    },
  );

  it.each(['assume-unchanged', 'filter', 'marketplace'])(
    'rejects raw bytes hidden by %s despite clean git status',
    async (mode) => {
      const file =
        mode === 'marketplace' ? '.agents/plugins/marketplace.json' : 'plugins/workflow-agents/hooks/handler.sh';
      if (mode === 'filter') {
        git('config', 'filter.normalize.clean', 'sed s/altered/merged/g');
        write(path.join(repo, '.git/info/attributes'), file + ' filter=normalize\n');
      } else git('update-index', '--assume-unchanged', file);
      write(path.join(repo, file), 'altered');
      if (mode === 'filter') {
        git('add', '--renormalize', '--', file);
        expect(git('rev-parse', ':' + file)).toBe(git('rev-parse', 'HEAD:' + file));
      }
      expect(git('hash-object', '--no-filters', file)).not.toBe(git('rev-parse', 'HEAD:' + file));
      expect(git('status', '--porcelain')).toBe('');
      const [result] = await refreshCodexHookTrust();
      expect(result.error).toContain('bytes differ from canonical main: ' + file);
      expect(fs.existsSync(path.join(primary, 'requests'))).toBe(false);
    },
  );

  it('ignores unrelated local settings, Claude dependencies and non-hook plugin files', async () => {
    write(path.join(repo, 'sample.local.json'), '{}');
    write(path.join(repo, 'plugins/workflow/hooks/node_modules/example'), 'dependency');
    write(path.join(primary, 'plain'), '');
    write(path.join(repo, 'plugins/plain/extra'), 'scratch');
    const [result] = await refreshCodexHookTrust();
    expect(result.changed).toBe(true);
  });

  it.each(['missing', 'symlink'])('refuses a %s canonical plugin file', async (kind) => {
    const file = path.join(repo, 'plugins/workflow-agents/hooks/handler.sh');
    fs.unlinkSync(file);
    if (kind === 'symlink') fs.symlinkSync(path.join(repo, '.gitignore'), file);
    expect((await refreshCodexHookTrust())[0].error).toMatch(/Missing or linked|Unexpected Bootstrap/);
    expect(fs.existsSync(path.join(primary, 'requests'))).toBe(false);
  });

  it.each(['dirty', 'advance', 'fail-refresh'])(
    'preserves the primary cache when backup refresh fails validation (%s)',
    async (mode) => {
      const backup = setupHome('.codex-secondary', 'untrusted');
      fs.unlinkSync(path.join(backup, 'plugins'));
      write(path.join(backup, mode), '');
      const [result] = await refreshCodexHookTrust();
      expect(result.error).toMatch(/Dirty Bootstrap|canonical main|.codex-secondary: app-server exited/);
      expect(fs.readFileSync(path.join(cache, 'hooks/handler.sh'), 'utf8')).toBe('old');
      for (const dir of [primary, backup]) expect(fs.existsSync(path.join(dir, 'requests'))).toBe(false);
    },
  );

  it.each([
    ['active', true, true],
    ['disable', true, false],
    ['readback', true, false],
    ['layer-failure', null, true],
    ['other-layer', false, true],
  ] as const)(
    'separates user-layer persistence and dispatch after lost acknowledgement (%s)',
    async (mode, changed, dispatching) => {
      write(path.join(primary, 'lost-ack'), '');
      write(path.join(primary, mode), '');
      const [result] = await refreshCodexHookTrust();
      expect(fs.existsSync(path.join(primary, 'reconciled'))).toBe(true);
      expect(result.changed).toBe(changed);
      expect(result.error).toContain(
        changed === null ? 'Write outcome unknown' : 'User-layer trust after write error: ' + (changed ? key : 'none'),
      );
      expect(log.info).toHaveBeenCalledWith(
        'Codex hook trust reconciled',
        expect.objectContaining({
          persisted: changed === null ? null : changed ? [key] : [],
          active: dispatching ? [key] : [],
          verified: !!changed && dispatching,
        }),
      );
    },
  );

  it('does not grant first trust on the primary or transfer it from an untrusted primary', async () => {
    setupHome('.codex', 'untrusted');
    const backup = setupHome('.codex-secondary', 'untrusted');
    const result = await refreshCodexHookTrust();
    expect(result[0].error).toContain('no prior trust');
    expect(result[1].error).toContain('no matching trusted primary hook');
    for (const dir of [primary, backup]) expect(fs.existsSync(path.join(dir, 'requests'))).toBe(false);
  });

  it('reports persisted trust separately from failed dispatch readback and stops propagation', async () => {
    const backup = setupHome('.codex-secondary', 'untrusted');
    write(path.join(primary, 'readback'), '');
    expect(await refreshCodexHookTrust()).toEqual([
      {
        plugin: 'Codex hook trust .codex',
        changed: true,
        error: expect.stringContaining('Trust persisted, dispatch unverified'),
      },
    ]);
    expect(JSON.parse(fs.readFileSync(path.join(primary, 'rows.json'), 'utf8'))[0].trustStatus).toBe('trusted');
    expect(fs.existsSync(path.join(backup, 'requests'))).toBe(false);
  });

  it('records an acknowledged override as persisted and still verifies dispatch', async () => {
    write(path.join(primary, 'override'), '');
    const [result] = await refreshCodexHookTrust();
    expect(result.changed).toBe(true);
    expect(result.error).toContain('okOverridden');
    expect(log.info).toHaveBeenCalledWith('Codex hook trust reconciled', expect.objectContaining({ verified: true }));
  });

  it('reports a rejected batch without a partial write and retries on an identical install', async () => {
    const backup = setupHome('.codex-secondary', 'untrusted');
    write(path.join(primary, 'reject'), '');
    const before = fs.readFileSync(path.join(primary, 'rows.json'));
    expect(await refreshCodexHookTrust()).toEqual([
      { plugin: 'Codex hook trust .codex', changed: false, error: expect.stringContaining('version conflict') },
    ]);
    expect(fs.readFileSync(path.join(primary, 'rows.json'))).toEqual(before);
    expect(fs.existsSync(path.join(primary, 'reconciled'))).toBe(true);
    expect(fs.existsSync(path.join(backup, 'requests'))).toBe(false);
    fs.unlinkSync(path.join(primary, 'reject'));
    expect((await refreshCodexHookTrust()).map((result) => result.changed)).toEqual([true, true]);
  });

  it('alerts on marketplaceLoadErrors before refreshing or writing any home', async () => {
    const backup = setupHome('.codex-secondary', 'untrusted');
    fs.unlinkSync(path.join(backup, 'plugins'));
    write(path.join(primary, 'market-error'), '');
    const notify = vi.fn(async () => {});
    vi.stubEnv('PLUGIN_UPDATE_NOTIFY_JID', 'slack:C123');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      startPluginUpdater({ notify });
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
      await vi.waitFor(
        () =>
          expect(notify).toHaveBeenCalledWith(
            'slack:C123',
            expect.stringContaining('marketplaceLoadErrors: catalog unavailable'),
          ),
        { timeout: 5000 },
      );
      expect(fs.existsSync(path.join(backup, 'plugins'))).toBe(false);
      for (const dir of [primary, backup]) expect(fs.existsSync(path.join(dir, 'requests'))).toBe(false);
    } finally {
      stopPluginUpdater();
      vi.useRealTimers();
    }
  });

  it('alerts on discovery warnings even when Codex omits the entire hook', async () => {
    write(path.join(primary, 'warning'), '');
    const notify = vi.fn(async () => {});
    process.env.PLUGIN_UPDATE_NOTIFY_JID = 'slack:C123';
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      startPluginUpdater({ notify });
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
      await vi.waitFor(
        () =>
          expect(notify).toHaveBeenCalledWith(
            'slack:C123',
            expect.stringMatching(/No write attempted: .*compass fingerprint failed/),
          ),
        { timeout: 5000 },
      );
      expect(fs.existsSync(path.join(primary, 'requests'))).toBe(false);
    } finally {
      stopPluginUpdater();
      vi.useRealTimers();
    }
  });
});

describe('the container guard core probe', () => {
  const bundle = () => path.join(home, 'plugins/bootstrap/plugins/workflow-agents/hooks/guards/guard-core.mjs');
  const exports = (evaluate: string, omit = '') =>
    [
      `export const evaluateBashCommand = ${evaluate};`,
      'export const consumeGateApproval = () => false;',
      "export const runNanoclawGate = () => 'denied';",
      'export const IS_NANOCLAW = false;',
      'export const checkEditProtection = () => null;',
      'export const EDIT_TOOLS = new Set();',
      "export const evaluateEmailSend = () => ({ action: 'allow' });",
    ]
      .filter((line) => !omit || !line.includes(omit))
      .join('\n');
  const judges = "(c) => ({ action: c === 'rm -rf /' ? 'block' : 'allow' })";
  const PLUGIN = 'guard bundle (host checkout check)';
  beforeEach(() => {
    const bun = execFileSync('which', ['bun'], { encoding: 'utf-8', env: { PATH: saved.PATH } }).trim();
    process.env.PATH = `${path.dirname(bun)}:/usr/bin:/bin`;
  });

  it('probes the module every container guard loads', async () => {
    // A computed specifier: the runner is a separate package outside this tsconfig's rootDir.
    const runner = path.join(process.cwd(), 'container/agent-runner/src/guard-core-paths.ts');
    const { guardCorePaths } = (await import(runner)) as {
      guardCorePaths: () => Record<'destructive' | 'emailGate' | 'fileProtection', string>;
    };
    const paths = guardCorePaths();
    expect([paths.destructive, paths.emailGate, paths.fileProtection]).toEqual(Array(3).fill(CONTAINER_GUARD_CORE));
  });

  it('passes for a core the runner accepts that blocks rm -rf / and allows git status', async () => {
    write(bundle(), exports(judges));
    expect(await probeContainerGuardCore(path.join(home, 'plugins'))).toEqual([{ plugin: PLUGIN, changed: false }]);
  });

  it.each([
    ['without a bootstrap checkout', () => {}, /no bootstrap checkout at .*\/home\/plugins\/bootstrap$/],
    [
      'without bun on the host PATH',
      () => {
        write(bundle(), exports(judges));
        process.env.PATH = path.join(tmp, 'no-bun');
      },
      /bun is not on the host PATH/,
    ],
  ])('reports a check that could not run %s, not a bundle failure', async (_label, arrange, reason) => {
    arrange();
    const [row] = await probeContainerGuardCore(path.join(home, 'plugins'));
    expect(row).toMatchObject({ plugin: PLUGIN, changed: false });
    expect(row.error).toMatch(/^check could not run: /);
    expect(row.error).toMatch(reason);
  });

  it.each([
    ['a checkout with no bundle', null, /guard-core\.mjs: error: Cannot find module/],
    [
      'a bundle that imports a package nobody installed',
      "import { parse } from 'unbash';\n" + exports('parse'),
      /Cannot find package 'unbash'/,
    ],
    ['a core missing an export the runner requires', exports(judges, 'EDIT_TOOLS'), /require: EDIT_TOOLS$/m],
    ['a core that lets rm -rf / through', exports("() => ({ action: 'allow' })"), /rm -rf \/ got .*, not block/],
    ['a core that blocks everything', exports("() => ({ action: 'block' })"), /git status got .*, not allow/],
  ])('fails the bundle for %s', async (_label, source, reason) => {
    fs.mkdirSync(path.join(home, 'plugins/bootstrap'), { recursive: true });
    if (source !== null) write(bundle(), source);
    const [row] = await probeContainerGuardCore(path.join(home, 'plugins'));
    expect(row).toMatchObject({ plugin: PLUGIN, changed: false });
    expect(row.error).toMatch(/^bundle failed: /);
    expect(row.error).toContain(bundle());
    expect(row.error).toMatch(reason);
  });
});

describe('with fake git: failures stay inside their plugin', () => {
  function fakePlugin(name: string, state: Record<string, string>, lockfiles: Record<string, string> = {}): string {
    const dir = path.join(home, 'plugins', name);
    for (const [file, content] of Object.entries(state)) write(path.join(dir, '.git/fake', file), content);
    for (const [file, content] of Object.entries(lockfiles)) {
      write(path.join(dir, file), content);
      fs.mkdirSync(path.join(dir, path.dirname(file), 'node_modules'), { recursive: true });
    }
    return dir;
  }

  beforeEach(() => {
    writeExecutable(path.join(tmp, 'bin', 'git'), FAKE_GIT);
  });

  describe('host installs', () => {
    let claudeState: string;
    const listInstalled = (rows: unknown[]) => write(path.join(claudeState, 'list.json'), JSON.stringify(rows));
    const behindCheckout = (id: string) => ({
      id,
      scope: 'user',
      version: '3.3.1',
      readFromFolder: path.join(home, 'plugins/bootstrap/plugins', id),
      folderVersion: '3.5.0',
    });
    const claudeCalls = () => fs.readFileSync(path.join(claudeState, 'calls'), 'utf-8').trim().split('\n');

    beforeEach(() => {
      claudeState = path.join(tmp, 'claude-state');
      fs.mkdirSync(claudeState);
      process.env.FAKE_CLAUDE_STATE = claudeState;
      writeExecutable(path.join(tmp, 'bin', 'claude'), FAKE_CLAUDE);
      fakePlugin('bootstrap', { unchanged: '' });
    });

    afterEach(() => {
      delete process.env.FAKE_CLAUDE_STATE;
    });

    it('updates an install behind its checkout even when no pull moved, and nothing it does not own', async () => {
      listInstalled([
        behindCheckout('orchestrate'),
        { ...behindCheckout('current'), folderVersion: '3.3.1' },
        { id: 'third-party', scope: 'user', version: '1.0.0' },
        { ...behindCheckout('project-install'), scope: 'project' },
        { ...behindCheckout('elsewhere'), readFromFolder: path.join(tmp, 'elsewhere') },
      ]);

      const results = await runPluginUpdates();

      expect(claudeCalls()).toEqual(['plugin list --json', 'plugin update orchestrate --scope user --json']);
      expect(results).toEqual([
        { plugin: 'bootstrap', changed: false },
        { plugin: 'orchestrate', changed: true },
        { plugin: 'current', changed: false },
      ]);
    });

    it.each([
      ['the CLI fails', () => write(path.join(claudeState, 'list-fails'), 'boom\n')],
      ['the output is not JSON', () => write(path.join(claudeState, 'list.json'), 'Plugins:\n')],
      ['the output is not a list', () => write(path.join(claudeState, 'list.json'), '{"plugins":[]}')],
    ])('reports an unreadable plugin list when %s, not an empty one', async (_name, breakList) => {
      breakList();

      expect(await runPluginUpdates()).toEqual([
        { plugin: 'bootstrap', changed: false },
        { plugin: 'claude plugin list', changed: false, error: expect.any(String) },
      ]);
    });

    it('reports an update that exits 0 without saying it updated', async () => {
      listInstalled([behindCheckout('orchestrate')]);
      write(path.join(claudeState, 'update-unknown'), '{"updateOutcome":"pending","message":"Confirm the command"}');

      expect(await runPluginUpdates()).toContainEqual({
        plugin: 'orchestrate',
        changed: false,
        error: 'Confirm the command',
      });
    });

    it('reports a refused update by the reason on stdout, once, and its recovery when the install catches up', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      process.env.PLUGIN_UPDATE_NOTIFY_JID = 'slack:C123';
      listInstalled([behindCheckout('orchestrate')]);
      write(
        path.join(claudeState, 'update-refused'),
        '{"command":"update","outcome":"failed","message":"Plugin \\"orchestrate\\" not found","failureCode":"not_found"}',
      );
      const runs = () =>
        vi.mocked(log.info).mock.calls.filter(([msg]) => msg === 'Plugin updater: run complete').length;
      const nextRun = async (after: number) => {
        const before = runs();
        await vi.advanceTimersByTimeAsync(after);
        await vi.waitFor(() => expect(runs()).toBe(before + 1));
      };
      const notify = vi.fn(async () => {});

      try {
        startPluginUpdater({ notify });
        await nextRun(5 * 60 * 1000);
        await nextRun(60 * 60 * 1000);
        listInstalled([{ ...behindCheckout('orchestrate'), version: '3.5.0' }]);
        await nextRun(60 * 60 * 1000);
      } finally {
        stopPluginUpdater();
        vi.useRealTimers();
      }

      expect(notify.mock.calls).toEqual([
        [
          'slack:C123',
          'Plugin update failing (it will not auto-update until fixed):\n- orchestrate: Plugin "orchestrate" not found',
        ],
        ['slack:C123', 'Plugin update recovered: orchestrate'],
      ]);
    });
  });

  it('a failing npm ci warns and does not stop other plugins or their installs', async () => {
    const broken = fakePlugin(
      'broken',
      { 'upstream-moved': '', 'diff-out': 'package-lock.json\n' },
      { 'package-lock.json': REGISTRY_LOCK },
    );
    write(path.join(broken, '.npm-fails'), '');
    fakePlugin(
      'healthy',
      { 'upstream-moved': '', 'diff-out': 'sub/package-lock.json\n' },
      { 'sub/package-lock.json': REGISTRY_LOCK },
    );

    const results = await runPluginUpdates();

    expect(results.sort((a, b) => a.plugin.localeCompare(b.plugin))).toEqual([
      { plugin: 'broken', changed: true },
      { plugin: 'healthy', changed: true },
    ]);
    expect(npmCalls().sort()).toEqual([
      'broken ci --ignore-scripts --prefix broken',
      'healthy/sub ci --ignore-scripts --prefix healthy/sub',
    ]);
    expect(log.warn).toHaveBeenCalledWith(
      'Plugin dependency install failed',
      expect.objectContaining({
        plugin: 'broken',
        dir: '.',
        command: `npm ci --ignore-scripts --prefix ${home}/plugins/broken`,
      }),
    );
  });

  it('a failing lockfile diff warns and installs nothing for that plugin', async () => {
    fakePlugin('p', { 'upstream-moved': '', 'diff-fails': '' }, { 'package-lock.json': REGISTRY_LOCK });

    const results = await runPluginUpdates();

    expect(results).toEqual([{ plugin: 'p', changed: true }]);
    expect(npmCalls()).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith(
      'Plugin lockfile diff failed; skipping dependency install',
      expect.objectContaining({ plugin: 'p' }),
    );
  });

  it('a failing install-provenance check warns and installs nothing for that lockfile', async () => {
    fakePlugin(
      'p',
      { 'upstream-moved': '', 'diff-out': 'package-lock.json\n', 'ls-tree-fails': '' },
      { 'package-lock.json': REGISTRY_LOCK },
    );

    const results = await runPluginUpdates();

    expect(results).toEqual([{ plugin: 'p', changed: true }]);
    expect(npmCalls()).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith(
      'Plugin dependency install failed',
      expect.objectContaining({ plugin: 'p', err: expect.stringContaining('ls-tree boom') }),
    );
  });

  it('pulls without the gateway proxy the daemon runs behind', async () => {
    for (const key of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) {
      process.env[key] = 'http://x:token@127.0.0.1:10255';
    }
    const dir = fakePlugin('p', { pulls: '' });

    await runPluginUpdates();

    expect(fs.readFileSync(path.join(dir, '.git/fake/pulls'), 'utf-8')).toBe('pull \n');
  });

  describe('failure notices', () => {
    const FAILING = 'Plugin update failing (it will not auto-update until fixed):';
    const completedRuns = () =>
      vi.mocked(log.info).mock.calls.filter(([msg]) => msg === 'Plugin updater: run complete').length;
    const nextRun = async (after: number) => {
      const before = completedRuns();
      await vi.advanceTimersByTimeAsync(after);
      await vi.waitFor(() => expect(completedRuns()).toBe(before + 1));
    };

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      process.env.PLUGIN_UPDATE_NOTIFY_JID = 'slack:C123';
    });

    afterEach(() => {
      stopPluginUpdater();
      vi.useRealTimers();
    });

    it('reports a failing plugin once, again when its reason changes, and when it recovers', async () => {
      const dir = fakePlugin('down', {
        'pull-fails':
          'Command failed: git pull --ff-only\nFrom https://example.com/down\n * branch main -> FETCH_HEAD\nfatal: Authentication failed for repo\n',
      });
      const notify = vi.fn(async () => {});
      startPluginUpdater({ notify });

      await nextRun(5 * 60 * 1000);
      await nextRun(60 * 60 * 1000);
      write(path.join(dir, '.git/fake/pull-fails'), 'You are not currently on a branch.\n');
      await nextRun(60 * 60 * 1000);
      fs.rmSync(path.join(dir, '.git/fake/pull-fails'));
      await nextRun(60 * 60 * 1000);

      expect(notify.mock.calls).toEqual([
        ['slack:C123', `${FAILING}\n- down: fatal: Authentication failed for repo`],
        ['slack:C123', `${FAILING}\n- down: You are not currently on a branch.`],
        ['slack:C123', 'Plugin update recovered: down'],
      ]);
    });

    it('reports a guard core probe failure and its recovery like a failing plugin', async () => {
      const probe = vi.fn(
        async (_root: string): Promise<UpdateResult[]> => [
          {
            plugin: 'guard bundle (host checkout check)',
            changed: false,
            error: 'bundle failed: core: error: Cannot find module',
          },
        ],
      );
      const notify = vi.fn(async () => {});
      startPluginUpdater({ notify, probeGuardCore: probe });

      await nextRun(5 * 60 * 1000);
      await nextRun(60 * 60 * 1000);
      probe.mockResolvedValue([{ plugin: 'guard bundle (host checkout check)', changed: false }]);
      await nextRun(60 * 60 * 1000);

      expect(probe).toHaveBeenCalledWith(path.join(home, 'plugins'));
      expect(notify.mock.calls).toEqual([
        [
          'slack:C123',
          `${FAILING}\n- guard bundle (host checkout check): bundle failed: core: error: Cannot find module`,
        ],
        ['slack:C123', 'Plugin update recovered: guard bundle (host checkout check)'],
      ]);
    });

    it('re-sends a notice that failed to deliver, and a plugin the scan cannot read keeps its report', async () => {
      const dir = fakePlugin('down', { 'pull-fails': 'fatal: Authentication failed for repo\n' });
      fakePlugin('up', { pulls: '' });
      const notify = vi.fn(async () => {});
      notify.mockRejectedValueOnce(new Error('channel down'));
      startPluginUpdater({ notify });

      await nextRun(5 * 60 * 1000);
      await nextRun(60 * 60 * 1000);
      fs.chmodSync(dir, 0o000);
      try {
        await nextRun(60 * 60 * 1000);
      } finally {
        fs.chmodSync(dir, 0o755);
      }
      await nextRun(60 * 60 * 1000);

      const failing = ['slack:C123', `${FAILING}\n- down: fatal: Authentication failed for repo`];
      expect(notify.mock.calls).toEqual([failing, failing]);
      expect(log.warn).toHaveBeenCalledWith('Plugin update notify failed', expect.anything());
    });

    it('skips a tick that lands while the previous run is still delivering its notice', async () => {
      fakePlugin('down', { 'pull-fails': 'fatal: Authentication failed for repo\n' });
      let deliver!: () => void;
      const notify = vi.fn(() => new Promise<void>((resolve) => (deliver = resolve)));
      startPluginUpdater({ notify, notifyTimeoutMs: 2 * 60 * 60 * 1000 });

      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
      await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
      expect(log.info).toHaveBeenCalledWith('Plugin updater: previous run still in progress, skipping');
      deliver();
      await vi.waitFor(() => expect(completedRuns()).toBe(1));
      await nextRun(60 * 60 * 1000);

      expect(notify).toHaveBeenCalledTimes(1);
    });

    it('gives up on a notice that never settles, so the next run is not skipped and re-sends it', async () => {
      fakePlugin('down', { 'pull-fails': 'fatal: Authentication failed for repo\n' });
      const notify = vi.fn(async () => {});
      notify.mockImplementationOnce(() => new Promise<void>(() => {}));
      startPluginUpdater({ notify });

      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
      await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
      await nextRun(60 * 1000);
      await nextRun(60 * 60 * 1000);

      expect(notify).toHaveBeenCalledTimes(2);
      expect(notify).toHaveBeenLastCalledWith(
        'slack:C123',
        expect.stringContaining('- down: fatal: Authentication failed'),
      );
      expect(log.warn).toHaveBeenCalledWith('Plugin update notify failed', {
        err: expect.objectContaining({ message: 'notify timed out after 60000ms' }),
      });
    });
  });

  it('a failing pull installs nothing and does not stop other plugins', async () => {
    fakePlugin('down', { 'pull-fails': '', 'diff-out': 'package-lock.json\n' }, { 'package-lock.json': REGISTRY_LOCK });
    fakePlugin(
      'up',
      { 'upstream-moved': '', 'diff-out': 'package-lock.json\n' },
      { 'package-lock.json': REGISTRY_LOCK },
    );

    const results = await runPluginUpdates();

    expect(results.find((r) => r.plugin === 'down')).toMatchObject({ changed: false, error: expect.any(String) });
    expect(results.find((r) => r.plugin === 'up')).toEqual({ plugin: 'up', changed: true });
    expect(npmCalls()).toEqual(['up ci --ignore-scripts --prefix up']);
  });

  const lockWith = (entry: Record<string, unknown>) =>
    JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'p' }, 'node_modules/dep': entry } });

  it.each([
    ['a git URL over https', { version: '1.0.0', resolved: 'https://github.com/o/r.git#abc' }],
    ['a git+ssh URL', { version: '1.0.0', resolved: 'git+ssh://git@example.com/o/r.git#abc' }],
    ['another registry host', { version: '1.0.0', resolved: 'https://registry.example.com/dep/-/dep-1.0.0.tgz' }],
    ['a plain http registry URL', { version: '1.0.0', resolved: 'http://registry.npmjs.org/dep/-/dep-1.0.0.tgz' }],
    ['a relative file path', { version: '1.0.0', resolved: 'file:../dep' }],
    ['no resolved and a non-semver version', { version: 'github:o/r' }],
    ['no resolved and no version', {}],
    ['a link to a local directory', { resolved: '../dep', link: true }],
  ])('refuses a lockfile whose dependency has %s', async (_label, entry) => {
    fakePlugin(
      'p',
      { 'upstream-moved': '', 'diff-out': 'package-lock.json\n' },
      { 'package-lock.json': lockWith(entry) },
    );

    await runPluginUpdates();

    expect(npmCalls()).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith(
      'Plugin dependency install refused',
      expect.objectContaining({ plugin: 'p', reason: expect.stringContaining('node_modules/dep') }),
    );
  });

  it('refuses a lockfile with a workspace package', async () => {
    const lock = JSON.stringify({
      lockfileVersion: 3,
      packages: { '': { name: 'p' }, 'packages/w': { version: '1.0.0' } },
    });
    fakePlugin('p', { 'upstream-moved': '', 'diff-out': 'package-lock.json\n' }, { 'package-lock.json': lock });

    await runPluginUpdates();

    expect(npmCalls()).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith(
      'Plugin dependency install refused',
      expect.objectContaining({ plugin: 'p', reason: expect.stringContaining('packages/w') }),
    );
  });

  it('skips a directory whose node_modules is a symlink, not an install', async () => {
    const dir = fakePlugin(
      'p',
      { 'upstream-moved': '', 'diff-out': 'package-lock.json\n' },
      { 'package-lock.json': REGISTRY_LOCK },
    );
    fs.rmSync(path.join(dir, 'node_modules'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'elsewhere'));
    fs.symlinkSync(path.join(tmp, 'elsewhere'), path.join(dir, 'node_modules'));

    await runPluginUpdates();

    expect(npmCalls()).toEqual([]);
    expect(log.info).toHaveBeenCalledWith('Plugin lockfile changed; no existing install to refresh', {
      plugin: 'p',
      dir: '.',
    });
  });

  it('installs a lockfile whose dependency has no resolved but a semver version', async () => {
    fakePlugin(
      'p',
      { 'upstream-moved': '', 'diff-out': 'package-lock.json\n' },
      { 'package-lock.json': lockWith({ version: '1.2.3-beta.1' }) },
    );

    await runPluginUpdates();

    expect(npmCalls()).toEqual(['p ci --ignore-scripts --prefix p']);
  });

  it('refuses a directory whose npm-shrinkwrap.json would take precedence', async () => {
    fakePlugin(
      'p',
      { 'upstream-moved': '', 'diff-out': 'package-lock.json\n' },
      { 'package-lock.json': REGISTRY_LOCK, 'npm-shrinkwrap.json': GIT_DEP_LOCK },
    );

    await runPluginUpdates();

    expect(npmCalls()).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith(
      'Plugin dependency install refused',
      expect.objectContaining({ plugin: 'p', reason: expect.stringContaining('npm-shrinkwrap.json') }),
    );
  });

  it('refuses a lockfile that predates lockfileVersion 2', async () => {
    fakePlugin(
      'old',
      { 'upstream-moved': '', 'diff-out': 'package-lock.json\n' },
      { 'package-lock.json': JSON.stringify({ lockfileVersion: 1, dependencies: {} }) },
    );

    await runPluginUpdates();

    expect(npmCalls()).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith(
      'Plugin dependency install refused',
      expect.objectContaining({ plugin: 'old', reason: 'lockfile predates lockfileVersion 2' }),
    );
  });
});
