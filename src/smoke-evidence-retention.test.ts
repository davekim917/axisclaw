import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { root } = vi.hoisted(() => ({ root: uniqueTmpRoot('smoke-evidence-retention') }));

vi.mock('./config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./config.js')>()),
  DATA_DIR: `${root}/data`,
  REPO_ROOT: root,
}));

import { runMigrations } from './db/migrations/index.js';
import { pruneSmokeEvidence } from './smoke-evidence-retention.js';
import { allowSubprocess } from './test-hermeticity.js';

allowSubprocess(['tsx', 'timeout']);

const CHECKOUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = 'container/skills/smoke-test/scripts/smoke-evidence-retention.sh';
const DAY_MS = 24 * 60 * 60 * 1000;

beforeEach(() => {
  for (const dir of ['data', 'groups', 'home', 'bin', 'gate', path.dirname(SCRIPT)]) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  }
  fs.writeFileSync(path.join(root, 'bin/docker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const db = new Database(path.join(root, 'data/v2.db'));
  runMigrations(db);
  db.close();
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

function writeRun(id: string): void {
  const dir = path.join(root, 'runs', id);
  const old = new Date(Date.now() - 8 * DAY_MS);
  fs.mkdirSync(path.join(dir, 'evidence/api'), { recursive: true });
  for (const file of ['run-record.md', 'evidence/shot.png', 'evidence/api/dump.json']) {
    fs.writeFileSync(path.join(dir, file), 'evidence bytes');
    fs.utimesSync(path.join(dir, file), old, old);
  }
}

const exists = (file: string): boolean => fs.existsSync(path.join(root, 'runs', file));
const installScript = (): void => fs.copyFileSync(path.join(CHECKOUT, SCRIPT), path.join(root, SCRIPT));
const stubScript = (body: string): void => fs.writeFileSync(path.join(root, SCRIPT), body);
const writeConfig = (config: unknown): void =>
  fs.writeFileSync(path.join(root, 'data/smoke-evidence-retention.json'), JSON.stringify(config));
const rootConfig = (extra: Record<string, unknown> = {}) => ({
  version: 1,
  roots: [{ runRoot: path.join(root, 'runs'), stateDirs: [path.join(root, 'gate')], ...extra }],
});

function runGc(env: Record<string, string> = {}) {
  const result = spawnSync(
    path.join(CHECKOUT, 'node_modules/.bin/tsx'),
    ['--tsconfig', path.join(CHECKOUT, 'tsconfig.json'), path.join(CHECKOUT, 'scripts/storage-gc.ts')],
    {
      cwd: root,
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        PATH: `${path.join(root, 'bin')}:${process.env.PATH ?? ''}`,
        HOME: path.join(root, 'home'),
        TZ: 'UTC',
        ...env,
      },
    },
  );
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe('storage GC smoke evidence pass', { timeout: 60_000 }, () => {
  it('calls nothing without a data file', () => {
    stubScript(`touch "${root}/called"\n`);
    const gc = runGc({ NANOCLAW_STORAGE_GC: 'apply' });
    expect(gc.status, gc.stderr).toBe(0);
    expect(fs.existsSync(path.join(root, 'called'))).toBe(false);
    expect(gc.stdout).toContain('storage GC ran (apply)');
  });

  it('prunes quiet runs in apply mode, keeps the record, and passes the configured sources and limits', () => {
    installScript();
    for (const id of ['quiet', 'held']) writeRun(id);
    fs.writeFileSync(path.join(root, 'gate/hold.json'), JSON.stringify({ runId: 'held' }));
    writeConfig(rootConfig({ holdFiles: [path.join(root, 'gate/hold.json')], maxFileBytes: 4 }));

    const dry = runGc({ SMOKE_RETENTION_RECORD_DAYS: '7' });
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.stdout).toContain('would prune 1 of 2 runs, 1 media files');
    expect(exists('quiet/evidence/shot.png')).toBe(true);

    const applied = runGc({ NANOCLAW_STORAGE_GC: 'apply', SMOKE_RETENTION_RECORD_DAYS: '7' });
    expect(applied.status, applied.stderr).toBe(0);
    expect(applied.stdout).toContain('pruned 1 of 2 runs, 1 media files');
    expect(exists('quiet/evidence/shot.png')).toBe(false);
    expect(exists('quiet/evidence/api/dump.json')).toBe(false);
    expect(exists('quiet/run-record.md')).toBe(true);
    expect(exists('held/evidence/shot.png')).toBe(true);
    expect(exists('held/evidence/api/dump.json')).toBe(true);
  });

  it('leaves the size rule off and honours mediaDays', () => {
    installScript();
    writeRun('quiet');
    writeConfig(rootConfig({ mediaDays: 9 }));
    runGc({ NANOCLAW_STORAGE_GC: 'apply' });
    expect(exists('quiet/evidence/shot.png')).toBe(true);

    writeConfig(rootConfig({ mediaDays: 8 }));
    runGc({ NANOCLAW_STORAGE_GC: 'apply' });
    expect(exists('quiet/evidence/shot.png')).toBe(false);
    expect(exists('quiet/evidence/api/dump.json')).toBe(true);
  });

  it('reports a failing script and still exits 0', () => {
    stubScript('echo \'{"ok":false,"error":"simulated refusal"}\'\nexit 3\n');
    writeConfig(rootConfig());
    const gc = runGc({ NANOCLAW_STORAGE_GC: 'apply' });
    expect(gc.status, gc.stderr).toBe(0);
    expect(gc.stderr).toMatch(/smoke evidence FAILED: .*exit 3: .*simulated refusal/);
  });

  it('refuses a run root that is a symlink, and reports an unreadable source in a dry run', () => {
    installScript();
    writeRun('quiet');
    fs.symlinkSync(path.join(root, 'runs'), path.join(root, 'linked'));
    writeConfig(rootConfig({ runRoot: path.join(root, 'linked') }));
    expect(pruneSmokeEvidence('apply')).toEqual([{ ok: false, message: expect.stringContaining('symlink') }]);
    expect(exists('quiet/evidence/shot.png')).toBe(true);

    fs.writeFileSync(path.join(root, 'gate/hold.json'), 'torn');
    writeConfig(rootConfig({ holdFiles: [path.join(root, 'gate/hold.json')] }));
    expect(pruneSmokeEvidence('dry-run')).toEqual([{ ok: false, message: expect.stringContaining('hold.json') }]);
  });

  it('runs system tools, not ones an inherited PATH puts first', () => {
    installScript();
    writeRun('quiet');
    writeConfig(rootConfig());
    for (const tool of ['bash', 'timeout', 'jq', 'find', 'grep', 'awk']) {
      fs.writeFileSync(path.join(root, 'bin', tool), `#!/bin/sh\ntouch "${root}/shadowed"\nexit 1\n`, { mode: 0o755 });
    }
    vi.stubEnv('PATH', `${path.join(root, 'bin')}:${process.env.PATH ?? ''}`);
    vi.stubEnv('SMOKE_RETENTION_RECORD_DAYS', '7');
    expect(pruneSmokeEvidence('apply')).toEqual([{ ok: true, message: expect.stringContaining('pruned 1 of 1') }]);
    expect(fs.existsSync(path.join(root, 'shadowed'))).toBe(false);
    expect(exists('quiet/run-record.md')).toBe(true);
  });

  it('ends the whole pass at one deadline and kills what the script started', async () => {
    stubScript(`sleep 60 &\necho $! > "${root}/child"\nwait\n`);
    const only = rootConfig().roots[0];
    writeConfig({ version: 1, roots: [only, only] });
    const started = Date.now();
    const outcomes = pruneSmokeEvidence('apply', 1500);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(outcomes).toEqual([
      { ok: false, message: expect.stringContaining('SIGKILL') },
      { ok: false, message: expect.stringContaining('deadline') },
    ]);
    const child = Number(fs.readFileSync(path.join(root, 'child'), 'utf8'));
    await vi.waitFor(() => expect(() => process.kill(child, 0)).toThrow('ESRCH'), { timeout: 5000 });
  });

  it('reports one broken root and still prunes the next', () => {
    installScript();
    writeRun('quiet');
    const good = rootConfig().roots[0];
    writeConfig({ version: 1, roots: [{ ...good, runRoot: path.join(root, 'gone') }, good] });
    const gc = runGc({ NANOCLAW_STORAGE_GC: 'apply' });
    expect(gc.status).toBe(0);
    expect(gc.stderr).toContain('smoke evidence FAILED');
    expect(exists('quiet/evidence/shot.png')).toBe(false);
  });

  it('reports a malformed data file and still exits 0', () => {
    fs.writeFileSync(path.join(root, 'data/smoke-evidence-retention.json'), '{');
    const gc = runGc({ NANOCLAW_STORAGE_GC: 'apply' });
    expect(gc.status, gc.stderr).toBe(0);
    expect(gc.stderr).toContain('smoke evidence FAILED');
  });

  it.each([
    ['text that is not JSON', '{'],
    ['an unknown version', JSON.stringify({ version: 2, roots: [] })],
    ['a mistyped field', JSON.stringify({ version: 1, roots: [{ runRoot: '/r', stateDirs: ['/s'], mediadays: 30 }] })],
    ['no gate state directory', JSON.stringify({ version: 1, roots: [{ runRoot: '/r', stateDirs: [] }] })],
    ['a relative path', JSON.stringify({ version: 1, roots: [{ runRoot: 'r', stateDirs: ['/s'] }] })],
    [
      'a null path list',
      JSON.stringify({ version: 1, roots: [{ runRoot: '/r', stateDirs: ['/s'], holdFiles: null }] }),
    ],
    [
      'a trailing slash',
      JSON.stringify({ version: 1, roots: [{ runRoot: '/r', stateDirs: ['/s'], holdFiles: ['/h/'] }] }),
    ],
    ['a dot-dot path', JSON.stringify({ version: 1, roots: [{ runRoot: '/a/../r', stateDirs: ['/s'] }] })],
    [
      'an overflowing window',
      JSON.stringify({ version: 1, roots: [{ runRoot: '/r', stateDirs: ['/s'], mediaDays: 213503982334601 }] }),
    ],
    ['a zero window', JSON.stringify({ version: 1, roots: [{ runRoot: '/r', stateDirs: ['/s'], mediaDays: 0 }] })],
    ['a DEL character', JSON.stringify({ version: 1, roots: [{ runRoot: '/r\x7f', stateDirs: ['/s'] }] })],
  ])('refuses a data file with %s', (_name, contents) => {
    stubScript(`touch "${root}/called"\n`);
    fs.writeFileSync(path.join(root, 'data/smoke-evidence-retention.json'), contents);
    expect(pruneSmokeEvidence('apply')).toEqual([
      { ok: false, message: expect.stringContaining('smoke-evidence-retention.json') },
    ]);
    expect(fs.existsSync(path.join(root, 'called'))).toBe(false);
  });
});
