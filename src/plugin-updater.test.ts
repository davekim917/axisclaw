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
vi.mock('./codex-skill-materialize.js', () => ({
  refreshMaterializedCodexSkills: vi.fn(() => ({ refreshed: [], failures: [] as string[] })),
}));
vi.mock('./design-artifact-loop-vendor.js', () => ({ vendorDesignArtifactLoop: vi.fn(() => []) }));
vi.mock('./delivery.js', () => ({ getDeliveryAdapter: vi.fn() }));
vi.mock('./host-lifecycle.js', () => ({ onHostStart: vi.fn(), onHostShutdown: vi.fn() }));
vi.mock('./codex-plugin-snapshots.js', () => ({ requestCodexPluginSnapshotRefresh: vi.fn(async () => undefined) }));

import { requestCodexPluginSnapshotRefresh } from './codex-plugin-snapshots.js';
import { refreshMaterializedCodexSkills } from './codex-skill-materialize.js';
import { syncCodexLocalMarketplacePluginCache } from './codex-sync.js';
import { log } from './log.js';
import {
  checkBootstrapGuardSnapshot,
  refreshCodexHookTrust,
  runPluginUpdates,
  runPluginUpdatesNow,
  startPluginUpdater,
  stopPluginUpdater,
  summarizePluginUpdate,
  type UpdateResult,
} from './plugin-updater.js';
import { _setBootstrapSnapshotDepsForTesting, refreshBootstrapSnapshot } from './bootstrap-snapshot.js';
import { createBootstrapCheckout } from './test-fixtures/bootstrap-checkout.js';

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
  rev-parse)
    [ -e "$state/rev-parse-blocks" ] && : > "$state/rev-parse-started"
    while [ -e "$state/rev-parse-blocks" ]; do sleep 0.05; done
    if [ -e "$state/pulled" ]; then echo new; else echo old; fi ;;
  pull)
    fails=; [ -e "$state/pull-fails" ] && fails=$(cat "$state/pull-fails"; echo .)
    echo "pull $(env | grep -oE '^(HTTPS_PROXY|https_proxy|HTTP_PROXY|http_proxy)=' | tr -d '=' | tr '\\n' ' ')" >> "$state/pulls"
    while [ -e "$state/pull-blocks" ]; do sleep 0.05; done
    [ "$fails" = "." ] && { echo "fatal: pull boom" >&2; exit 1; }
    [ -n "$fails" ] && { printf '%s' "\${fails%.}" >&2; exit 1; }
    [ -e "$state/upstream-moved" ] && : > "$state/pulled"
    echo "Updating" ;;
  ls-tree)
    [ -e "$state/ls-tree-blocks" ] && : > "$state/ls-tree-started"
    while [ -e "$state/ls-tree-blocks" ]; do sleep 0.05; done
    if [ -e "$state/ls-tree-fails" ]; then echo "fatal: ls-tree boom" >&2; exit 128; fi ;;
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

const SURFACES = { plugin: 'Codex plugin surfaces', changed: false };
const STAGING = { plugin: 'Codex plugin cache staging', changed: false };

const REGISTRY_LOCK = JSON.stringify({
  lockfileVersion: 3,
  packages: {
    '': { name: 'p' },
    'node_modules/a': { version: '1.0.0', resolved: 'https://registry.npmjs.org/a/-/a-1.0.0.tgz' },
  },
});

const PINNED_LOCK = JSON.stringify({
  lockfileVersion: 3,
  packages: {
    '': { name: 'p' },
    'node_modules/a': {
      version: '1.0.0',
      resolved: 'https://registry.npmjs.org/a/-/a-1.0.0.tgz',
      integrity: 'sha512-' + 'A'.repeat(86) + '==',
    },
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

    expect(results).toEqual([
      {
        plugin: 'bootstrap',
        changed: true,
        sha: git(upstream, 'rev-parse', 'HEAD').trim(),
        error: expect.stringMatching(
          /^error: dependency install refused in plugins\/gitdep: linked, workspace or non-registry packages .*node_modules\/evil$/,
        ),
      },
      SURFACES,
      STAGING,
    ]);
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

    expect(results).toEqual([{ plugin: 'bootstrap', changed: false }, STAGING]);
    expect(npmCalls()).toEqual([]);
  });

  it('runs nothing when the pulled range touches no lockfile', async () => {
    write(path.join(upstream, 'README.md'), 'v2\n');
    git(upstream, 'commit', '-q', '-am', 'v2');

    const results = await runPluginUpdates();

    expect(results).toEqual([
      { plugin: 'bootstrap', changed: true, sha: git(upstream, 'rev-parse', 'HEAD').trim() },
      SURFACES,
      STAGING,
    ]);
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
const cacheOf = (name) => home + '/plugins/cache/davekim917-bootstrap/' + name + '/1.0.0';
const read = (name, fallback) => fs.existsSync(home + '/' + name) ? JSON.parse(fs.readFileSync(home + '/' + name)) : fallback;
const enabled = read('enabled.json', ['compass', 'plain']);
const disabled = read('disabled.json', []);
const entry = (name, dir) => ({ id: name + '@davekim917-bootstrap', name, enabled: enabled.includes(name),
  installed: enabled.includes(name) || disabled.includes(name) || fs.existsSync(cacheOf(name)),
  source: { type: 'local', path: repo + '/plugins/' + dir } });
const plugins = [entry('compass', 'workflow-agents'), entry('plain', 'plain')];
if (fs.existsSync(repo + '/plugins/fresh')) plugins.push(entry('fresh', 'fresh'));
if (fs.existsSync(repo + '/plugins/quiet')) plugins.push(entry('quiet', 'quiet'));
const market = { name: 'davekim917-bootstrap', path: repo + '/.agents/plugins/marketplace.json', plugins };
const malformed = read('malformed.json', null);
const hash = (f) => require('node:crypto').createHash('sha256').update(fs.readFileSync(f)).digest('hex');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  const reply = { id, result: {} };
  if (method === 'plugin/list') {
    if (fs.existsSync(home + '/list-fails')) process.exit(1);
    if (fs.existsSync(home + '/no-market')) reply.result = {marketplaces:[], marketplaceLoadErrors:[]};
    else if (fs.existsSync(home + '/market-error')) reply.result = {marketplaces:[], marketplaceLoadErrors:[{marketplacePath:market.path, message:'catalog unavailable'}]};
    else reply.result = {marketplaces:[market], marketplaceLoadErrors:[]};
    if (malformed?.entry) reply.result = {marketplaces:[{...market, plugins:[{...plugins[0], ...malformed.entry}, ...plugins.slice(1)]}], marketplaceLoadErrors:[]};
  }
  if (method === 'plugin/install') {
    const plugin = plugins.find((p) => p.name === params.pluginName);
    if (params.marketplacePath !== market.path || !plugin) process.exit(2);
    if (fs.existsSync(home + '/fail-install-' + plugin.name)) process.exit(3);
    if (!enabled.includes(plugin.name)) fs.writeFileSync(home + '/enabled.json', JSON.stringify([...enabled, plugin.name]));
    if (fs.existsSync(home + '/fail-refresh')) process.exit(3);
    fs.cpSync(plugin.source.path, cacheOf(plugin.name), {recursive:true, filter:(from) => !fs.lstatSync(from).isSymbolicLink()});
    if (plugin.name === 'fresh' && fs.existsSync(home + '/cache-link')) fs.symlinkSync('/bin/sh', cacheOf(plugin.name) + '/node_modules/.bin/dep');
    if (plugin.name === 'fresh' && fs.existsSync(home + '/cache-drop')) fs.rmSync(cacheOf(plugin.name) + '/node_modules/dep/index.js');
    if (plugin.name === 'fresh' && fs.existsSync(home + '/cache-tamper')) fs.writeFileSync(cacheOf(plugin.name) + '/hooks/run.json', 'tampered');
    for (const [marker, target] of [['local-alias', '1.0.0'], ['dot-alias', '.']])
      if (plugin.name === 'fresh' && fs.existsSync(home + '/' + marker)) { fs.rmSync(cacheOf(plugin.name) + '/../local', {force:true}); fs.symlinkSync(target, cacheOf(plugin.name) + '/../local'); }
    if (fs.existsSync(home + '/cache-extra') && plugin.name === (fs.readFileSync(home + '/cache-extra', 'utf8') || 'fresh')) fs.writeFileSync(cacheOf(plugin.name) + '/extra', 'extra');
    if (plugin.name === 'fresh' && !rows.some((row) => row.pluginId === plugin.id)) {
      rows.push({ source: 'plugin', pluginId: plugin.id, key: plugin.id + ':hooks/run.json:session_start:0:0',
        sourcePath: cacheOf('fresh') + '/hooks/run.json', enabled: true, trustStatus: 'untrusted',
        isManaged: fs.existsSync(home + '/fresh-managed') });
      fs.writeFileSync(file, JSON.stringify(rows));
    }
    if (fs.existsSync(home + '/dirty')) fs.writeFileSync(source + '/hooks/handler.sh','changed');
    if (fs.existsSync(home + '/bytecode')) { fs.mkdirSync(source + '/hooks/__pycache__', {recursive:true}); fs.writeFileSync(source + '/hooks/__pycache__/handler.cpython-312.pyc','compiled'); }
    if (fs.existsSync(home + '/advance')) require('node:child_process').execFileSync('git', ['-C', repo, '-c','user.name=Test','-c','user.email=test@example.org','commit','--allow-empty','-qm','next']);
  }
  if (method === 'hooks/list' || method === 'config/batchWrite') {
    for (const row of rows) {
      const [name, market] = String(row.pluginId).split('@');
      const handler = cacheOf(name) + '/hooks/handler.sh';
      if (market === 'davekim917-bootstrap' && row.key.startsWith(row.pluginId + ':hooks/run.json:session_start:0:0') && fs.existsSync(handler))
        row.currentHash = 'sha256:' + '1'.repeat(64) + '/sha256:' + hash(handler);
    }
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
    const choices = Object.fromEntries(disabled.map((name) => [name + '@davekim917-bootstrap', { enabled: false }]));
    const config = {hooks:{state:fs.existsSync(home + '/other-layer') ? {} : state}, plugins: malformed && 'plugins' in malformed ? malformed.plugins : choices};
    if (fs.existsSync(home + '/requests') && fs.existsSync(home + '/malformed-state')) config.hooks.state = { [rows[0].key]: { trusted_hash: 7 } };
    const layers = fs.existsSync(home + '/no-user-layer') ? [] : [{name:{type:'user',file:home + '/config.toml'}, version:'v1',config}];
    reply.result = { config:{hooks:{state}}, layers };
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
        plugins: [
          { name: 'compass', source: { source: 'local', path: './plugins/workflow-agents' } },
          { name: 'plain', source: { source: 'local', path: './plugins/plain' } },
        ],
      }),
    );
    const plugin = path.join(repo, 'plugins/workflow-agents');
    write(
      path.join(plugin, '.codex-plugin/plugin.json'),
      JSON.stringify({ name: 'compass', hooks: './hooks/run.json' }),
    );
    write(path.join(repo, '.gitignore'), 'node_modules/\n');
    write(path.join(repo, 'plugins/plain/.codex-plugin/plugin.json'), JSON.stringify({ name: 'plain' }));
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
    const result = (await refreshCodexHookTrust()).filter((r) => r.plugin.startsWith('Codex hook trust'));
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
    write(path.join(repo, 'plugins/plain/extra'), 'scratch');
    const [result] = await refreshCodexHookTrust();
    expect(result.changed).toBe(true);
  });

  it('removes an ignored Python bytecode cache from a hook plugin, then trusts the refreshed hooks', async () => {
    write(path.join(repo, '.git/info/exclude'), '__pycache__/\n');
    const bytecode = path.join(repo, 'plugins/workflow-agents/hooks/__pycache__/handler.cpython-312.pyc');
    write(bytecode, 'compiled');
    const [result] = await refreshCodexHookTrust();
    expect(result.error).not.toContain('Unexpected Bootstrap plugin file');
    expect(result.changed).toBe(true);
    expect(fs.existsSync(bytecode)).toBe(false);
  });

  it('refuses ignored bytecode that appears while the refresh copies the plugin', async () => {
    write(path.join(repo, '.git/info/exclude'), '__pycache__/\n');
    write(path.join(primary, 'bytecode'), '');
    const [result] = await refreshCodexHookTrust();
    expect(result.error).toContain('Unexpected Bootstrap plugin file');
    expect(fs.existsSync(path.join(primary, 'requests'))).toBe(false);
  });

  it.each([
    ['an ignored file in __pycache__ that is not bytecode', '__pycache__/notes.txt', true],
    ['bytecode git does not ignore', '__pycache__/handler.cpython-312.pyc', false],
  ])('still refuses %s', async (_why, name, ignored) => {
    vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('XDG_CONFIG_HOME', path.join(tmp, 'xdg'));
    if (ignored) write(path.join(repo, '.git/info/exclude'), '__pycache__/\n');
    const stray = path.join(repo, 'plugins/workflow-agents/hooks', name);
    write(stray, 'stray');
    const [result] = await refreshCodexHookTrust();
    expect(result.error).toContain('Unexpected Bootstrap plugin file');
    expect(fs.existsSync(stray)).toBe(true);
    expect(fs.existsSync(path.join(primary, 'requests'))).toBe(false);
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
    // A readback that cannot be parsed leaves the outcome unknown; it must never read as "not persisted".
    ['malformed-state', null, true],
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

  it('grants first trust to a refreshed Bootstrap hook in the primary and a backup, and to nothing else', async () => {
    setupHome('.codex', 'untrusted');
    const backup = setupHome('.codex-secondary', 'untrusted');
    const result = (await refreshCodexHookTrust()).filter((r) => r.plugin.startsWith('Codex hook trust'));
    expect(result.map((r) => r.changed)).toEqual([true, true]);
    for (const r of result) {
      expect(r.error?.split('\n')).toEqual([
        'compass@elsewhere:hooks/run.json:session_start:0:0: outside refreshed Bootstrap plugins (manual approval)',
        'hooks.json:stop:0:0: outside refreshed Bootstrap plugins (manual approval)',
      ]);
    }
    for (const dir of [primary, backup]) expect(Object.keys(trustWritten(dir))).toEqual([key]);
    expect(log.info).toHaveBeenCalledWith(
      'Codex hook trust granted',
      expect.objectContaining({ home: backup, hook: key }),
    );
  });

  const freshId = 'fresh@' + marketplace;
  const freshKey = freshId + ':hooks/run.json:session_start:0:0';
  function trustWritten(dir: string): Record<string, unknown> {
    const file = path.join(dir, 'requests');
    if (!fs.existsSync(file)) return {};
    return Object.assign(
      {},
      ...fs
        .readFileSync(file, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line).edits[0].value),
    );
  }
  function addFresh(files: Record<string, string> = {}, alreadyEnabled = false) {
    const dir = path.join(repo, 'plugins/fresh');
    write(path.join(dir, '.codex-plugin/plugin.json'), JSON.stringify({ name: 'fresh', hooks: './hooks/run.json' }));
    write(path.join(dir, 'hooks/run.json'), '{}');
    write(path.join(dir, 'hooks/handler.sh'), 'fresh');
    for (const [name, content] of Object.entries(files)) write(path.join(dir, name), content);
    const market = path.join(repo, '.agents/plugins/marketplace.json');
    const manifest = JSON.parse(fs.readFileSync(market, 'utf8'));
    manifest.plugins.push({ name: 'fresh', source: { source: 'local', path: './plugins/fresh' } });
    write(market, JSON.stringify(manifest));
    git('add', '.');
    git('commit', '-qm', 'fresh');
    write(path.join(home, 'main'), git('rev-parse', 'HEAD'));
    if (alreadyEnabled) write(path.join(primary, 'enabled.json'), JSON.stringify(['compass', 'plain', 'fresh']));
    return dir;
  }
  /** A planned plugin with no hooks, so only an install makes it reach the verifier. */
  function addQuiet() {
    const dir = path.join(repo, 'plugins/quiet');
    write(path.join(dir, '.codex-plugin/plugin.json'), JSON.stringify({ name: 'quiet' }));
    write(path.join(dir, 'skills/quiet/SKILL.md'), 'quiet');
    const market = path.join(repo, '.agents/plugins/marketplace.json');
    const manifest = JSON.parse(fs.readFileSync(market, 'utf8'));
    manifest.plugins.push({ name: 'quiet', source: { source: 'local', path: './plugins/quiet' } });
    write(market, JSON.stringify(manifest));
    git('add', '.');
    git('commit', '-qm', 'quiet');
    write(path.join(home, 'main'), git('rev-parse', 'HEAD'));
    return dir;
  }
  const quietCache = (dir: string) => path.join(dir, 'plugins/cache', marketplace, 'quiet/1.0.0');
  const freshCache = (dir: string) => path.join(dir, 'plugins/cache', marketplace, 'fresh/1.0.0');

  it('installs a planned plugin into every home that lacks it and trusts its hook on the first tick', async () => {
    const independent = setupHome('.codex-sample-fallback', 'untrusted');
    fs.unlinkSync(path.join(independent, 'plugins'));
    const shared = setupHome('.codex-secondary', 'untrusted');
    addFresh();
    const result = await refreshCodexHookTrust();
    expect(result.filter((r) => r.plugin.startsWith('Codex plugin install'))).toEqual([
      { plugin: 'Codex plugin install', changed: false },
      ...['.codex-sample-fallback', '.codex', '.codex-secondary'].map((name) => ({
        plugin: 'Codex plugin install ' + name + ' ' + freshId,
        changed: true,
      })),
    ]);
    for (const dir of [primary, independent, shared]) {
      expect(trustWritten(dir)).toHaveProperty([freshKey]);
      expect(log.info).toHaveBeenCalledWith(
        'Codex hook trust granted',
        expect.objectContaining({ home: dir, hook: freshKey }),
      );
    }
    expect(fs.readFileSync(path.join(freshCache(independent), 'hooks/handler.sh'), 'utf8')).toBe('fresh');
    expect(fs.readFileSync(path.join(freshCache(primary), 'hooks/handler.sh'), 'utf8')).toBe('fresh');
    const again = await refreshCodexHookTrust();
    expect(again.some((r) => r.plugin.startsWith('Codex plugin install '))).toBe(false);
    expect(again.every((r) => !r.changed)).toBe(true);
  }, 30000);

  it.each([
    [
      'the planner denies Bootstrap to Codex',
      () => write(path.join(repo, '.nanoclaw-plugin.json'), JSON.stringify({ denySiblings: ['codex'] })),
    ],
    ['a person turned it off', () => write(path.join(primary, 'disabled.json'), JSON.stringify(['fresh']))],
  ])('installs nothing when %s, and keeps refreshing what is installed', async (_why, arrange) => {
    addFresh();
    arrange();
    const result = await refreshCodexHookTrust();
    expect(result).toEqual([
      expect.objectContaining({ plugin: 'Codex hook trust .codex', changed: true }),
      { plugin: 'Codex plugin install', changed: false },
      { plugin: 'Codex Bootstrap plugin checks', changed: false },
    ]);
    expect(fs.existsSync(freshCache(primary))).toBe(false);
    expect(Object.keys(trustWritten(primary))).toEqual([key]);
  });

  it('reports a planned plugin the Bootstrap marketplace does not list, per home', async () => {
    const backup = setupHome('.codex-secondary', 'untrusted');
    write(path.join(repo, 'plugins/unlisted/.codex-plugin/plugin.json'), JSON.stringify({ name: 'unlisted' }));
    const result = await refreshCodexHookTrust();
    expect(result.find((r) => r.plugin === 'Codex plugin install')).toEqual({
      plugin: 'Codex plugin install',
      changed: false,
      error: [
        'Not installed: .codex unlisted (not in marketplace), .codex-secondary unlisted (not in marketplace)',
        ...[backup, primary].map(
          (dir) => 'unlisted: planned for Codex but missing from the Bootstrap marketplace in ' + path.basename(dir),
        ),
      ].join('\n'),
    });
  });

  it('reports a home with no Bootstrap marketplace registered instead of skipping it quietly', async () => {
    const backup = setupHome('.codex-secondary', 'untrusted');
    write(path.join(backup, 'no-market'), '');
    const result = await refreshCodexHookTrust();
    expect(result.find((r) => r.plugin === 'Codex plugin install')).toEqual({
      plugin: 'Codex plugin install',
      changed: false,
      error:
        'Not installed: .codex-secondary (no Bootstrap marketplace)\nNo Bootstrap marketplace registered in .codex-secondary, so nothing is installed there',
    });
    fs.unlinkSync(path.join(backup, 'no-market'));
    expect((await refreshCodexHookTrust()).find((r) => r.plugin === 'Codex plugin install')).toEqual({
      plugin: 'Codex plugin install',
      changed: false,
    });
  });

  it.each([
    ['changed bytes', 'cache-tamper', 'Codex plugin cache bytes differ from canonical main', true],
    ['an extra file', 'cache-extra', 'Unexpected file in Codex plugin cache', true],
    ['changed bytes', 'cache-tamper', 'Codex plugin cache bytes differ from canonical main', false],
    ['an extra file', 'cache-extra', 'Unexpected file in Codex plugin cache', false],
  ])(
    'gives no trust to the plugin whose installed cache holds %s, and trusts the others (already enabled: %s)',
    async (_why, marker, message, alreadyEnabled) => {
      write(path.join(primary, marker), '');
      addFresh({}, alreadyEnabled);
      const result = await refreshCodexHookTrust();
      expect(result.at(-1)).toEqual({
        plugin: 'Codex Bootstrap plugin checks',
        changed: false,
        error: expect.stringContaining('.codex ' + freshId + ' left untrusted: ' + message),
      });
      expect(trustWritten(primary)).toHaveProperty([key]);
      expect(trustWritten(primary)).not.toHaveProperty([freshKey]);
    },
  );

  it.each([
    ['accepts', 'local-alias', true, true],
    ['refuses', 'dot-alias', false, true],
    ['accepts', 'local-alias', true, false],
    ['refuses', 'dot-alias', false, false],
  ])(
    '%s a version alias Codex links beside the installed version (%s, already enabled: %s)',
    async (_verb, marker, accepted, alreadyEnabled) => {
      write(path.join(primary, marker), '');
      addFresh({}, alreadyEnabled);
      const result = await refreshCodexHookTrust();
      expect(trustWritten(primary)).toHaveProperty([key]);
      if (accepted) expect(trustWritten(primary)).toHaveProperty([freshKey]);
      else {
        expect(result.at(-1)?.error).toContain(freshId + ' left untrusted: Unexpected link in Codex plugin cache');
        expect(trustWritten(primary)).not.toHaveProperty([freshKey]);
      }
    },
  );

  it('installs a plugin without hooks only after verifying its source against canonical main', async () => {
    write(path.join(addQuiet(), 'skills/quiet/SKILL.md'), 'tampered');
    const [result] = await refreshCodexHookTrust();
    expect(result.error).toContain('bytes differ from canonical main: plugins/quiet/skills/quiet/SKILL.md');
    expect(fs.existsSync(quietCache(primary))).toBe(false);
  });

  it('reports a plugin without hooks whose installed cache does not match canonical main', async () => {
    addQuiet();
    write(path.join(primary, 'cache-extra'), 'quiet');
    const result = await refreshCodexHookTrust();
    expect(result.at(-1)).toEqual({
      plugin: 'Codex Bootstrap plugin checks',
      changed: false,
      error: expect.stringMatching(/^Left out: \.codex quiet@davekim917-bootstrap \(cache\)\n/),
    });
    expect(result.some((r) => r.plugin === 'Codex plugin install .codex quiet@davekim917-bootstrap')).toBe(false);
    expect(trustWritten(primary)).toHaveProperty([key]);
  });

  it('neither refreshes nor trusts a plugin its config turns off, even when the listing calls it enabled', async () => {
    write(path.join(primary, 'disabled.json'), JSON.stringify(['compass']));
    const result = await refreshCodexHookTrust();
    expect(fs.readFileSync(path.join(cache, 'hooks/handler.sh'), 'utf8')).toBe('old');
    expect(trustWritten(primary)).not.toHaveProperty([key]);
    expect(result[0].changed).toBe(false);
  });

  it('notifies when a second planned plugin goes missing from the marketplace while the first still is', async () => {
    write(path.join(repo, 'plugins/unlisted/.codex-plugin/plugin.json'), JSON.stringify({ name: 'unlisted' }));
    const notify = vi.fn(async () => {});
    vi.stubEnv('PLUGIN_UPDATE_NOTIFY_JID', 'slack:C123');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const installs = () =>
      notify.mock.calls
        .map((call) => String((call as unknown[])[1]))
        .filter((text) => text.includes('- Codex plugin install:'));
    try {
      startPluginUpdater({ notify });
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
      await vi.waitFor(() => expect(installs()).toHaveLength(1), { timeout: 20000 });
      write(path.join(repo, 'plugins/unlisted2/.codex-plugin/plugin.json'), JSON.stringify({ name: 'unlisted2' }));
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
      await vi.waitFor(() => expect(installs()).toHaveLength(2), { timeout: 20000 });
      expect(installs()).toEqual([
        expect.stringMatching(/^- Codex plugin install: Not installed: \.codex unlisted \(not in marketplace\)$/m),
        expect.stringMatching(
          /^- Codex plugin install: Not installed: \.codex unlisted \(not in marketplace\), \.codex unlisted2 \(not in marketplace\)$/m,
        ),
      ]);
    } finally {
      stopPluginUpdater();
      vi.useRealTimers();
    }
  }, 60000);

  it('reports no install a stopped run never checked, and the next tick catches its tampered cache', async () => {
    const independent = setupHome('.codex-sample-fallback', 'untrusted');
    fs.unlinkSync(path.join(independent, 'plugins'));
    write(path.join(primary, 'fail-refresh'), '');
    addFresh();
    const stopped = await refreshCodexHookTrust();
    expect(stopped[0]).toEqual({
      plugin: 'Codex hook trust .codex',
      changed: false,
      error: expect.stringContaining('app-server exited'),
    });
    expect(stopped.some((r) => r.plugin.startsWith('Codex plugin install .'))).toBe(false);
    write(path.join(freshCache(independent), 'extra'), 'tampered');
    fs.unlinkSync(path.join(primary, 'fail-refresh'));
    const next = await refreshCodexHookTrust();
    expect(next.at(-1)).toEqual({
      plugin: 'Codex Bootstrap plugin checks',
      changed: false,
      error: expect.stringContaining('.codex-sample-fallback ' + freshId + ' (cache)'),
    });
    expect(trustWritten(independent)).not.toHaveProperty([freshKey]);
    expect(next.some((r) => r.plugin === 'Codex plugin install .codex-sample-fallback ' + freshId)).toBe(false);
  });

  it("reports none of a home's installs when a later one in the same run fails", async () => {
    write(path.join(primary, 'enabled.json'), JSON.stringify(['compass']));
    write(path.join(primary, 'fail-install-fresh'), '');
    addFresh();
    const result = await refreshCodexHookTrust();
    expect(result.some((r) => r.plugin.startsWith('Codex plugin install .'))).toBe(false);
    expect(result[0].error).toContain('app-server exited');
  });

  it('reports an enabled plugin without hooks whose cache does not match canonical main, with no install', async () => {
    write(path.join(cache, '../../plain/1.0.0/extra'), 'tampered');
    const result = await refreshCodexHookTrust();
    expect(result.at(-1)).toEqual({
      plugin: 'Codex Bootstrap plugin checks',
      changed: false,
      error: expect.stringMatching(/^Left out: \.codex plain@davekim917-bootstrap \(cache\)\n/),
    });
    expect(result.some((r) => r.plugin.startsWith('Codex plugin install .'))).toBe(false);
    expect(trustWritten(primary)).toHaveProperty([key]);
  });

  it.each([
    ['with the Bootstrap marketplace registered', false],
    ['before the Bootstrap marketplace is registered', true],
  ])('installs nothing when a home answers without its user config layer, %s', async (_when, noMarket) => {
    const backup = setupHome('.codex-host-secondary', 'untrusted');
    write(path.join(backup, 'no-user-layer'), '');
    if (noMarket) write(path.join(backup, 'no-market'), '');
    addFresh();
    const result = await refreshCodexHookTrust();
    expect(result).toEqual([
      { plugin: 'Codex hook trust .codex', changed: false, error: expect.stringContaining('0 user layers for') },
    ]);
    expect(fs.existsSync(freshCache(primary))).toBe(false);
  });

  it("refreshes and trusts a plugin enabled only in a home that shares the primary's cache", async () => {
    const shared = setupHome('.codex-secondary', 'untrusted');
    write(path.join(primary, 'disabled.json'), JSON.stringify(['fresh']));
    write(path.join(shared, 'enabled.json'), JSON.stringify(['compass', 'plain', 'fresh']));
    addFresh();
    await refreshCodexHookTrust();
    expect(trustWritten(shared)).toHaveProperty([freshKey]);
    expect(trustWritten(primary)).not.toHaveProperty([freshKey]);
  });

  it('confirms a single-hash hook a sync persisted after its acknowledgement was lost', () => {
    const userRow = (dir: string, trustStatus: string) => {
      const rows = JSON.parse(fs.readFileSync(path.join(dir, 'rows.json'), 'utf8'));
      rows[4].trustStatus = trustStatus;
      write(path.join(dir, 'rows.json'), JSON.stringify(rows));
    };
    userRow(primary, 'trusted');
    const backup = setupHome('.codex-sample-fallback', 'untrusted');
    fs.unlinkSync(path.join(backup, 'plugins'));
    write(path.join(backup, 'lost-ack'), '');
    const output = execFileSync(
      process.execPath,
      [path.resolve('container/skills/pr-review-loop/scripts/codex-hook-set.mjs'), '--sync', primary, backup],
      { env: { ...process.env, CODEX_HOME: backup }, encoding: 'utf8' },
    );
    expect(output).toBe('user\thooks.json:stop:0:0\n');
    expect(trustWritten(backup)).toEqual({
      [path.join(backup, 'hooks.json') + ':stop:0:0']: { trusted_hash: handler },
    });
  });

  it('reports no plugin-check outcome when verification stops the run part way', async () => {
    write(path.join(primary, 'dirty'), '');
    const result = await refreshCodexHookTrust();
    expect(result).toEqual([
      { plugin: 'Codex hook trust .codex', changed: false, error: expect.stringContaining('canonical main') },
      { plugin: 'Codex plugin install', changed: false },
    ]);
  });

  it('refuses a hook whose file resolves outside the plugin cache', () => {
    write(path.join(primary, 'state'), '{}');
    const outside = path.join(tmp, 'outside.json');
    write(outside, '{}');
    fs.rmSync(path.join(cache, 'hooks'), { recursive: true, force: true });
    write(path.join(cache, 'hooks/handler.sh'), 'merged');
    fs.symlinkSync(outside, path.join(cache, 'hooks/run.json'));
    const output = execFileSync(
      process.execPath,
      [
        path.resolve('container/skills/pr-review-loop/scripts/codex-hook-set.mjs'),
        '--reviewed',
        primary,
        JSON.stringify([id]),
      ],
      { env: { ...process.env, CODEX_HOME: primary }, encoding: 'utf8' },
    );
    expect(JSON.parse(output).issues).toContain(key + ': outside refreshed Bootstrap plugins (manual approval)');
    expect(fs.existsSync(path.join(primary, 'requests'))).toBe(false);
  });

  // Shapes are covered field by field in src/codex-discovery.test.ts; these rows prove discovery refuses before installing.
  it.each([
    [
      'a plugin choice whose enabled is the string "false"',
      { plugins: { [freshId]: { enabled: 'false' } } },
      '.enabled is not a boolean',
    ],
    ['a Bootstrap entry with no id', { entry: { id: null } }, 'plugin 0 id is not a string'],
  ])('installs nothing anywhere when a home answers discovery with %s', async (_shape, malformed, message) => {
    const backup = setupHome('.codex-host-secondary', 'untrusted');
    write(path.join(backup, 'malformed.json'), JSON.stringify(malformed));
    addFresh();
    expect(await refreshCodexHookTrust()).toEqual([
      { plugin: 'Codex hook trust .codex', changed: false, error: expect.stringContaining(message) },
    ]);
    expect(fs.existsSync(freshCache(primary))).toBe(false);
  });

  it('fails loud on a home it cannot read, before installing into any home', async () => {
    const backup = setupHome('.codex-host-secondary', 'untrusted');
    write(path.join(backup, 'list-fails'), '');
    addFresh();
    const result = await refreshCodexHookTrust();
    expect(result).toEqual([
      { plugin: 'Codex hook trust .codex', changed: false, error: expect.stringContaining('.codex-host-secondary') },
    ]);
    expect(fs.existsSync(freshCache(primary))).toBe(false);
    expect(fs.existsSync(path.join(primary, 'requests'))).toBe(false);
  });

  it('gives a planned plugin whose bytes differ from canonical main neither an install nor trust', async () => {
    write(path.join(addFresh(), 'hooks/handler.sh'), 'tampered');
    const [result, ...rest] = await refreshCodexHookTrust();
    expect(result.error).toContain('bytes differ from canonical main: plugins/fresh/hooks/handler.sh');
    expect(rest).toEqual([{ plugin: 'Codex plugin install', changed: false }]);
    expect(fs.existsSync(freshCache(primary))).toBe(false);
    expect(fs.existsSync(path.join(primary, 'requests'))).toBe(false);
  });

  it('names a newly installed plugin whose hook it could not trust', async () => {
    write(path.join(primary, 'fresh-managed'), '');
    addFresh();
    const [result] = await refreshCodexHookTrust();
    expect(result.error).toContain(
      'Newly installed ' + freshId + ' left untrusted: ' + freshKey + ': unexpected hook state',
    );
    expect(trustWritten(primary)).not.toHaveProperty([freshKey]);
  });

  describe('a hook plugin with an npm lockfile and an ignored install beside it', () => {
    const NPM_INSTALL = `#!/bin/sh
echo "$PWD $*" >> "$FAKE_NPM_LOG"
[ "$1" = ci ] && [ -f package-lock.json ] || exit 2
mkdir -p node_modules/dep node_modules/.bin
printf canonical > node_modules/dep/index.js
ln -s ../dep/index.js node_modules/.bin/dep
`;
    function personInstall(dir: string, index = 'canonical') {
      write(path.join(dir, 'node_modules/dep/index.js'), index);
      fs.mkdirSync(path.join(dir, 'node_modules/.bin'));
      fs.symlinkSync('../dep/index.js', path.join(dir, 'node_modules/.bin/dep'));
    }
    beforeEach(() => writeExecutable(path.join(tmp, 'bin/npm'), NPM_INSTALL));

    it('installs and trusts it while the install matches a fresh install of the lockfile', async () => {
      const dir = addFresh({ 'package.json': '{"name":"p"}', 'package-lock.json': PINNED_LOCK });
      personInstall(dir);
      const [result] = await refreshCodexHookTrust();
      expect(result.changed).toBe(true);
      expect(trustWritten(primary)).toHaveProperty([freshKey]);
      expect(fs.readFileSync(path.join(freshCache(primary), 'node_modules/dep/index.js'), 'utf8')).toBe('canonical');
      expect(npmCalls().length).toBeGreaterThan(0);
      expect(npmCalls().every((call) => call.includes('ci --ignore-scripts') && !call.includes('bootstrap'))).toBe(
        true,
      );
    });

    it.each([
      ['a retargeted link', 'cache-link', 'node_modules/.bin/dep'],
      ['a missing file', 'cache-drop', 'node_modules/dep/index.js'],
    ])('refuses a cached install with %s, naming why on its trust issue', async (_why, marker, entry) => {
      const dir = addFresh({ 'package.json': '{"name":"p"}', 'package-lock.json': PINNED_LOCK });
      personInstall(dir);
      write(path.join(primary, marker), '');
      const result = await refreshCodexHookTrust();
      const reason =
        'Codex plugin cache dependency install differs from its lockfile: ' + path.join(freshCache(primary), entry);
      expect(result.at(-1)?.error).toContain('.codex ' + freshId + ' left untrusted: ' + reason);
      expect(result[0].error).toContain(
        freshKey + ': outside refreshed Bootstrap plugins (manual approval) (left out: ' + reason + ')',
      );
      expect(trustWritten(primary)).not.toHaveProperty([freshKey]);
    });

    // The plugin with the bad install gets nothing; compass's hook, updated in the same tick, is still trusted.
    async function expectOnlyFreshLeftOut(message: string) {
      const result = await refreshCodexHookTrust();
      expect(result[0]).toMatchObject({ plugin: 'Codex hook trust .codex', changed: true });
      expect(result.at(-1)).toEqual({
        plugin: 'Codex Bootstrap plugin checks',
        changed: false,
        error: expect.stringContaining('plugins/fresh left out: ' + message),
      });
      expect(fs.readFileSync(path.join(cache, 'hooks/handler.sh'), 'utf8')).toBe('merged');
      expect(trustWritten(primary)).toHaveProperty([key]);
      expect(trustWritten(primary)).not.toHaveProperty([freshKey]);
      expect(fs.existsSync(freshCache(primary))).toBe(false);
    }

    it.each([
      [
        'a changed file',
        (dir: string) => write(path.join(dir, 'node_modules/dep/index.js'), 'tampered'),
        'node_modules/dep/index.js',
      ],
      [
        'an extra file',
        (dir: string) => write(path.join(dir, 'node_modules/dep/extra.js'), 'extra'),
        'node_modules/dep/extra.js',
      ],
      [
        'a retargeted link',
        (dir: string) => {
          fs.unlinkSync(path.join(dir, 'node_modules/.bin/dep'));
          fs.symlinkSync('/bin/sh', path.join(dir, 'node_modules/.bin/dep'));
        },
        'node_modules/.bin/dep',
      ],
    ])('leaves out only the plugin whose install has %s', async (_why, tamper, file) => {
      const dir = addFresh({ 'package.json': '{"name":"p"}', 'package-lock.json': PINNED_LOCK });
      personInstall(dir);
      tamper(dir);
      await expectOnlyFreshLeftOut('Bootstrap dependency install differs from its lockfile: plugins/fresh/' + file);
    });

    it('leaves out only the plugin whose install git does not ignore', async () => {
      const dir = addFresh({
        'package.json': '{"name":"p"}',
        'package-lock.json': PINNED_LOCK,
        '.gitignore': '!node_modules/\n',
      });
      personInstall(dir);
      await expectOnlyFreshLeftOut('Bootstrap dependency install is not git-ignored: plugins/fresh/node_modules');
    });

    it('leaves out only the plugin whose lockfile pins a package without a sha512 integrity', async () => {
      const dir = addFresh({ 'package.json': '{"name":"p"}', 'package-lock.json': REGISTRY_LOCK });
      personInstall(dir);
      await expectOnlyFreshLeftOut(
        'Bootstrap dependency install refused: packages without their own sha512 integrity: node_modules/a',
      );
      expect(npmCalls()).toEqual([]);
    });

    it.each([
      ['a bundled package', { inBundle: true }, 'packages without their own sha512 integrity: node_modules/a'],
      [
        'a package that bundles others',
        { bundleDependencies: ['b'] },
        'packages that bundle dependencies: node_modules/a',
      ],
    ])('leaves out only the plugin whose lockfile has %s', async (_why, extra, message) => {
      const lock = JSON.parse(PINNED_LOCK);
      Object.assign(lock.packages['node_modules/a'], extra);
      const dir = addFresh({ 'package.json': '{"name":"p"}', 'package-lock.json': JSON.stringify(lock) });
      personInstall(dir);
      await expectOnlyFreshLeftOut('Bootstrap dependency install refused: ' + message);
    });

    it('leaves out only an installed plugin whose install cannot even be probed', async () => {
      const dir = addFresh({ 'package.json': '{"name":"p"}', 'package-lock.json': PINNED_LOCK });
      personInstall(dir);
      write(path.join(primary, 'enabled.json'), JSON.stringify(['compass', 'plain', 'fresh']));
      fs.chmodSync(dir, 0o600);
      try {
        await expectOnlyFreshLeftOut('EACCES: permission denied, lstat');
      } finally {
        fs.chmodSync(dir, 0o755);
      }
    });

    it.each([
      ['file', 'node_modules/dep/index.js'],
      ['directory', 'node_modules/dep'],
    ])('leaves out only the plugin whose install has an unreadable %s', async (_kind, entry) => {
      const dir = addFresh({ 'package.json': '{"name":"p"}', 'package-lock.json': PINNED_LOCK });
      personInstall(dir);
      fs.chmodSync(path.join(dir, entry), 0o000);
      try {
        await expectOnlyFreshLeftOut('Bootstrap dependency install unreadable: EACCES');
      } finally {
        fs.chmodSync(path.join(dir, entry), 0o755);
      }
    });

    it('notifies when a second plugin starts failing while the first still is', async () => {
      const dir = addFresh({ 'package.json': '{"name":"p"}', 'package-lock.json': PINNED_LOCK });
      personInstall(dir, 'tampered');
      const notify = vi.fn(async () => {});
      vi.stubEnv('PLUGIN_UPDATE_NOTIFY_JID', 'slack:C123');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      const checks = () =>
        notify.mock.calls
          .map((call) => String((call as unknown[])[1]))
          .filter((text) => text.includes('Codex Bootstrap plugin checks'));
      try {
        startPluginUpdater({ notify });
        await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
        await vi.waitFor(() => expect(checks()).toHaveLength(1), { timeout: 20000 });
        write(path.join(primary, 'cache-extra'), 'compass');
        await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
        await vi.waitFor(() => expect(checks()).toHaveLength(2), { timeout: 20000 });
        expect(checks()).toEqual([
          expect.stringMatching(/^- Codex Bootstrap plugin checks: Left out: plugins\/fresh \(dependency install\)$/m),
          expect.stringContaining(
            '- Codex Bootstrap plugin checks: Left out: .codex compass@' +
              marketplace +
              ' (cache), plugins/fresh (dependency install)',
          ),
        ]);
      } finally {
        stopPluginUpdater();
        vi.useRealTimers();
      }
    }, 60000);

    it('leaves out only the plugin whose lockfile npm would install from outside the registry', async () => {
      const dir = addFresh({ 'package.json': '{"name":"p"}', 'package-lock.json': GIT_DEP_LOCK });
      personInstall(dir);
      await expectOnlyFreshLeftOut('Bootstrap dependency install refused: linked, workspace or non-registry packages');
      expect(npmCalls()).toEqual([]);
    });
  });

  it('reports persisted trust separately from failed dispatch readback and stops propagation', async () => {
    const backup = setupHome('.codex-secondary', 'untrusted');
    write(path.join(primary, 'readback'), '');
    expect(await refreshCodexHookTrust()).toEqual([
      {
        plugin: 'Codex hook trust .codex',
        changed: true,
        granted: ['compass@davekim917-bootstrap:hooks/run.json:session_start:0:0'],
        error: expect.stringContaining('Trust persisted, dispatch unverified'),
      },
      { plugin: 'Codex plugin install', changed: false },
      { plugin: 'Codex Bootstrap plugin checks', changed: false },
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
      { plugin: 'Codex plugin install', changed: false },
      { plugin: 'Codex Bootstrap plugin checks', changed: false },
    ]);
    expect(fs.readFileSync(path.join(primary, 'rows.json'))).toEqual(before);
    expect(fs.existsSync(path.join(primary, 'reconciled'))).toBe(true);
    expect(fs.existsSync(path.join(backup, 'requests'))).toBe(false);
    fs.unlinkSync(path.join(primary, 'reject'));
    expect((await refreshCodexHookTrust()).map((result) => result.changed)).toEqual([true, true, false, false]);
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
        STAGING,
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
        STAGING,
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

  it("a failing npm ci fails its plugin's row and does not stop other plugins or their installs", async () => {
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
      { plugin: 'broken', changed: true, sha: 'new', error: 'error: dependency install failed in .: npm ERR! boom' },
      STAGING,
      SURFACES,
      { plugin: 'healthy', changed: true, sha: 'new' },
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

  it("a failing lockfile diff fails its plugin's row and installs nothing for it", async () => {
    fakePlugin('p', { 'upstream-moved': '', 'diff-fails': '' }, { 'package-lock.json': REGISTRY_LOCK });

    const results = await runPluginUpdates();

    expect(results).toEqual([
      {
        plugin: 'p',
        changed: true,
        sha: 'new',
        error: 'error: lockfile diff failed, no dependency install ran: fatal: diff boom',
      },
      SURFACES,
      STAGING,
    ]);
    expect(npmCalls()).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith(
      'Plugin lockfile diff failed; skipping dependency install',
      expect.objectContaining({ plugin: 'p' }),
    );
  });

  it("a failing install-provenance check fails its plugin's row and installs nothing for that lockfile", async () => {
    fakePlugin(
      'p',
      { 'upstream-moved': '', 'diff-out': 'package-lock.json\n', 'ls-tree-fails': '' },
      { 'package-lock.json': REGISTRY_LOCK },
    );

    const results = await runPluginUpdates();

    expect(results).toEqual([
      { plugin: 'p', changed: true, sha: 'new', error: 'error: dependency install failed in .: fatal: ls-tree boom' },
      SURFACES,
      STAGING,
    ]);
    expect(npmCalls()).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith(
      'Plugin dependency install failed',
      expect.objectContaining({ plugin: 'p', err: expect.stringContaining('ls-tree boom') }),
    );
  });

  describe('host shutdown', () => {
    const SHUTTING_DOWN = 'host shutting down; rerun after restart';
    const completedRuns = () =>
      vi.mocked(log.info).mock.calls.filter(([msg]) => msg === 'Plugin updater: run complete').length;

    afterEach(() => stopPluginUpdater());

    it('fails a waiting caller at once, and starts no step after the pull in flight', async () => {
      const dir = fakePlugin(
        'p',
        { 'upstream-moved': '', 'pull-blocks': '', 'diff-out': 'package-lock.json\n' },
        { 'package-lock.json': REGISTRY_LOCK },
      );
      const host = new AbortController();
      startPluginUpdater({ hostSignal: host.signal });
      const waiting = runPluginUpdatesNow();
      await vi.waitFor(() => expect(fs.existsSync(path.join(dir, '.git/fake/pulls'))).toBe(true));

      host.abort();
      await expect(waiting).rejects.toThrow(SHUTTING_DOWN);
      await expect(runPluginUpdatesNow()).rejects.toThrow(SHUTTING_DOWN);
      expect(completedRuns()).toBe(0);

      fs.rmSync(path.join(dir, '.git/fake/pull-blocks'));
      await vi.waitFor(() => expect(completedRuns()).toBe(1));
      expect(fs.existsSync(path.join(dir, '.git/fake/pulled'))).toBe(true);
      expect(npmCalls()).toEqual([]);
    });

    it.each([
      ['reading HEAD, before the pull', 'rev-parse'],
      ['checking for an install, before npm ci', 'ls-tree'],
    ])('a shutdown that lands while %s starts nothing after it', async (_when, step) => {
      const dir = fakePlugin(
        'p',
        { 'upstream-moved': '', 'diff-out': 'package-lock.json\n' },
        { 'package-lock.json': REGISTRY_LOCK },
      );
      write(path.join(dir, '.git/fake', step + '-blocks'), '');
      startPluginUpdater({});
      runPluginUpdatesNow().catch(() => undefined);
      await vi.waitFor(() => expect(fs.existsSync(path.join(dir, '.git/fake', step + '-started'))).toBe(true));

      stopPluginUpdater();
      fs.rmSync(path.join(dir, '.git/fake', step + '-blocks'));
      await vi.waitFor(() => expect(completedRuns()).toBe(1));
      expect(fs.existsSync(path.join(dir, '.git/fake/pulls'))).toBe(step !== 'rev-parse');
      expect(npmCalls()).toEqual([]);
    });

    it('starts no pull once the host is shutting down', async () => {
      const dir = fakePlugin('p', { 'upstream-moved': '' });
      startPluginUpdater({});
      stopPluginUpdater();
      await expect(runPluginUpdatesNow()).rejects.toThrow(SHUTTING_DOWN);
      expect(fs.existsSync(path.join(dir, '.git/fake/pulls'))).toBe(false);
    });
  });

  it('still runs the hook trust pass when only a bootstrap dependency install failed', async () => {
    const dir = fakePlugin(
      'bootstrap',
      { 'upstream-moved': '', 'diff-out': 'package-lock.json\n' },
      { 'package-lock.json': REGISTRY_LOCK },
    );
    write(path.join(dir, '.npm-fails'), '');
    write(path.join(home, '.codex/config.toml'), '');

    const results = await runPluginUpdates();

    expect(results.find((r) => r.plugin === 'bootstrap')?.error).toBe(
      'error: dependency install failed in .: npm ERR! boom',
    );
    expect(results.some((r) => r.plugin.startsWith('Codex hook trust'))).toBe(true);
  });

  it('reports a skill it could not re-materialize as a failing row', async () => {
    fakePlugin('p', { 'upstream-moved': '' });
    vi.mocked(refreshMaterializedCodexSkills).mockReturnValueOnce({
      refreshed: ['p'],
      failures: ['/x/SKILL.md: EACCES'],
    });

    const results = await runPluginUpdates();

    expect(results.find((r) => r.plugin === 'Codex plugin surfaces')).toEqual({
      plugin: 'Codex plugin surfaces',
      changed: false,
      error: 'Codex skill re-materialization: /x/SKILL.md: EACCES',
    });
  });

  it('reports a failed Codex marketplace upgrade as a failing row', async () => {
    fakePlugin('p', { 'upstream-moved': '' });
    writeExecutable(path.join(tmp, 'bin', 'codex'), '#!/bin/sh\necho "error: upgrade boom" >&2\nexit 1\n');

    const results = await runPluginUpdates();

    expect(results.find((r) => r.plugin === 'Codex plugin surfaces')).toEqual({
      plugin: 'Codex plugin surfaces',
      changed: false,
      error: 'Codex marketplace upgrade: error: upgrade boom',
    });
    expect(summarizePluginUpdate(results).failed).toBe(true);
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

      expect(probe).toHaveBeenCalledWith(path.join(home, 'plugins'), expect.any(AbortSignal));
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

    it('joins, and does not repeat, a run still delivering its notice when a tick lands', async () => {
      fakePlugin('down', { 'pull-fails': 'fatal: Authentication failed for repo\n' });
      let deliver!: () => void;
      const notify = vi.fn(() => new Promise<void>((resolve) => (deliver = resolve)));
      startPluginUpdater({ notify, notifyTimeoutMs: 2 * 60 * 60 * 1000 });

      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
      await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
      expect(log.info).toHaveBeenCalledWith('Plugin updater: previous run still in progress, joining it');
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
    expect(results.find((r) => r.plugin === 'up')).toEqual({ plugin: 'up', changed: true, sha: 'new' });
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

describe('the bootstrap guard snapshot in the updater notice', () => {
  const PLUGIN = 'bootstrap guard snapshot';
  let validation: { ok: true } | { ok: false; unavailable: boolean; reason: string };
  const checkout = () => path.join(home, 'plugins', 'bootstrap');

  beforeEach(() => {
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
    validation = { ok: true };
    _setBootstrapSnapshotDepsForTesting({
      root: path.join(tmp, 'bootstrap-snapshots'),
      checkout,
      validate: async () => validation,
      baseImageId: async () => 'sha256:test-image',
    });
  });

  afterEach(() => {
    _setBootstrapSnapshotDepsForTesting({});
    vi.unstubAllEnvs();
  });

  it('reports a publish, then nothing while the snapshot is current', async () => {
    createBootstrapCheckout(checkout());
    expect(await checkBootstrapGuardSnapshot(path.join(home, 'plugins'))).toEqual([{ plugin: PLUGIN, changed: true }]);
    expect(await checkBootstrapGuardSnapshot(path.join(home, 'plugins'))).toEqual([{ plugin: PLUGIN, changed: false }]);
  });

  it('reports a snapshot that failed validation as failing, while containers keep the previous one', async () => {
    createBootstrapCheckout(checkout());
    await refreshBootstrapSnapshot('test');
    fs.writeFileSync(path.join(checkout(), 'next.txt'), 'next');
    execFileSync('git', ['add', '-A'], { cwd: checkout() });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'next'], {
      cwd: checkout(),
    });
    validation = { ok: false, unavailable: false, reason: 'error: Claude workflow hook: rm -rf / exited 0, not 2' };
    expect(await checkBootstrapGuardSnapshot(path.join(home, 'plugins'))).toEqual([
      {
        plugin: PLUGIN,
        changed: false,
        error:
          'not published, containers keep the previous snapshot: error: Claude workflow hook: rm -rf / exited 0, not 2',
      },
    ]);
  });

  it('reports a missing checkout as failing, naming the snapshot containers keep', async () => {
    createBootstrapCheckout(checkout());
    await refreshBootstrapSnapshot('test');
    fs.rmSync(checkout(), { recursive: true, force: true });
    expect(await checkBootstrapGuardSnapshot(path.join(home, 'plugins'))).toEqual([
      {
        plugin: PLUGIN,
        changed: false,
        error: expect.stringMatching(/^the bootstrap checkout is missing; containers keep [0-9a-f]{32}$/),
      },
    ]);
  });
});

describe('every mutating launch goes through launch()', () => {
  // Spawns, any fs call that is not a read, and the mutating calls this module imports. A new one outside launch() fails.
  const FS_READS = [
    'existsSync',
    'readFileSync',
    'readdirSync',
    'statSync',
    'lstatSync',
    'realpathSync',
    'readlinkSync',
  ];
  const LAUNCH_SITE =
    /\b(execFileAsync|fs\.(\w+)|sweepCodexPluginCacheStaging|requestCodexPluginSnapshotRefresh|syncCodexSubagents|syncOpenCodeSubagents|syncCodexLocalMarketplacePluginCache|refreshMaterializedCodexSkills|vendorDesignArtifactLoop|refreshBootstrapSnapshot|writeFileAtomic|probe)\(/g;
  // Removes the step's own scratch directory: cleanup has to run after a shutdown too.
  const EXEMPT = ['fs.rmSync(scratch, { recursive: true, force: true })'];
  const source = fs.readFileSync(new URL('./plugin-updater.ts', import.meta.url), 'utf8');

  it('checks for shutdown immediately before each one', () => {
    const sites = [...source.matchAll(LAUNCH_SITE)].filter((m) => !m[2] || !FS_READS.includes(m[2]));
    const unguarded = sites
      .filter((m) => !/launch\(signal, \(\) =>\s*$/.test(source.slice(Math.max(0, m.index - 60), m.index)))
      .map((m) => source.slice(m.index, source.indexOf('\n', m.index)).trim())
      .filter((line) => !EXEMPT.some((e) => line.startsWith(e)));
    expect(sites.length).toBeGreaterThan(20);
    expect(unguarded).toEqual([]);
    expect(source.match(/throwIfAborted\(/g)).toHaveLength(1);
  });

  it('hands every launch() the run signal', () => {
    const calls = [...source.matchAll(/\blaunch\(([^,)]*)/g)].map((m) => m[1]);
    expect(calls.length).toBeGreaterThan(20);
    expect(calls.filter((arg) => arg !== 'signal' && arg !== 'signal: AbortSignal | undefined')).toEqual([]);
  });
});
