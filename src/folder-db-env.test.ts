import fs from 'fs';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { TEST_DATA_DIR, TEST_GROUPS_DIR } = vi.hoisted(() => ({
  TEST_DATA_DIR: uniqueTmpRoot('folder-db-env'),
  TEST_GROUPS_DIR: uniqueTmpRoot('folder-db-env-groups'),
}));

vi.mock('./config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./config.js')>()),
  DATA_DIR: TEST_DATA_DIR,
  GROUPS_DIR: TEST_GROUPS_DIR,
}));

vi.mock('./onecli-apply.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./onecli-apply.js')>()),
  applyOnecliContainerConfig: async () => ({ applied: true, attempts: 1, durationsMs: [0], attemptDiagnoses: [] }),
}));

import { buildContainerArgs } from './container-runner.js';
import { closeDb, createAgentGroup, initMigratedTestDb } from './db/index.js';
import { planFolderDbEnv } from './folder-db-env.js';
import { refreshGroupGitHubTokenFiles, writeGroupGitHubTokenFile } from './github-token-file.js';

async function spawnArgs(folder: string, credentialFolder?: string): Promise<string[]> {
  const agentGroup = { id: `ag-${folder}`, name: folder, folder, agent_provider: null, created_at: '' };
  const config = {
    mcpServers: {},
    packages: { apt: [], npm: [] },
    additionalMounts: [],
    skills: 'all' as const,
    credentialFolder,
  };
  return buildContainerArgs([], 'c', 's', agentGroup, config, 'claude', {});
}

async function forwardedDbEnv(folder: string, credentialFolder?: string): Promise<string[]> {
  return (await spawnArgs(folder, credentialFolder)).filter((arg) => /RENDER_(PG|REDIS)/.test(arg)).sort();
}

describe('folder database env at spawn', () => {
  beforeEach(async () => {
    await initMigratedTestDb();
    for (const folder of ['example', 'example-labs', 'other-org']) {
      fs.mkdirSync(path.join(TEST_GROUPS_DIR, folder), { recursive: true });
    }
    vi.stubEnv('GITHUB_TOKEN', 'dummy');
    vi.stubEnv('RENDER_PG_URL_EXAMPLE_MAIN', 'postgres://example');
    vi.stubEnv('RENDER_PG_URL_EXAMPLE_LABS_MAIN', 'postgres://example-labs');
    vi.stubEnv('RENDER_REDIS_URL_EXAMPLE_LABS_CACHE', 'redis://example-labs');
    vi.stubEnv('RENDER_PG_URL_OTHER_ORG_MAIN', 'postgres://other-org');
    vi.stubEnv('RENDER_PG_URL_OTHER_EXAMPLE_LABS_MAIN', 'postgres://other-example-labs');
    vi.stubEnv('RENDER_PG_URL_EXAMPLE_LABS_EMPTY', '');
    vi.stubEnv('HOST_ONLY_RENDER_PG_URL_EXAMPLE_LABS_OWNER', 'postgres://owner');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await closeDb();
  });

  it('delivers a folder its own connection strings and nothing of another folder', async () => {
    expect(await forwardedDbEnv('example-labs')).toEqual([
      'RENDER_PG_URL_EXAMPLE_LABS_MAIN=postgres://example-labs',
      'RENDER_REDIS_URL_EXAMPLE_LABS_CACHE=redis://example-labs',
    ]);
    expect(await forwardedDbEnv('other-org')).toEqual(['RENDER_PG_URL_OTHER_ORG_MAIN=postgres://other-org']);
  });

  it('gives a shorter folder nothing of a longer folder that starts with the same name', async () => {
    expect(await forwardedDbEnv('example')).toEqual(['RENDER_PG_URL_EXAMPLE_MAIN=postgres://example']);
  });

  it('keys on the credential folder, so a sibling receives what its source group receives', async () => {
    expect(await forwardedDbEnv('example-labs-reviewer', 'example-labs')).toEqual(await forwardedDbEnv('example-labs'));
  });

  it('gives nothing to a folder whose name only appears inside another folder token', async () => {
    expect(await forwardedDbEnv('labs')).toEqual([]);
  });
});

describe('a Postgres password', () => {
  const MAIN = 'RENDER_PG_URL_EXAMPLE_MAIN';
  const plan = (env: Record<string, string>, hostUid = 1001) =>
    planFolderDbEnv({ agentGroupId: 'ag-example', folder: 'example', env, dataDir: TEST_DATA_DIR, hostUid });
  const passwordFile = path.join(TEST_DATA_DIR, 'pgpass', 'ag-example', 'pgpass');

  beforeEach(() => fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true }));
  afterEach(() => vi.unstubAllEnvs());

  it('reaches the container in a file only its user can read, and in no variable', () => {
    const { envArgs, mount } = plan({
      [MAIN]: 'postgresql://app:made-up-pw@db/shop?sslmode=require',
      RENDER_PG_URL_EXAMPLE_OTHER: 'postgres://reader:second-pw@db:6432/log',
      RENDER_REDIS_URL_EXAMPLE_CACHE: 'redis://default:made-up-redis@cache:6379',
    });

    expect(envArgs.filter((arg) => arg !== '-e')).toEqual([
      `${MAIN}=postgresql://app@db/shop?sslmode=require`,
      'RENDER_PG_URL_EXAMPLE_OTHER=postgres://reader@db:6432/log',
      'RENDER_REDIS_URL_EXAMPLE_CACHE=redis://default:made-up-redis@cache:6379',
      'PGPASSFILE=/run/nanoclaw/pgpass/pgpass',
    ]);
    expect(mount).toEqual({
      hostPath: path.dirname(passwordFile),
      containerPath: '/run/nanoclaw/pgpass',
      readonly: true,
    });
    expect(fs.readFileSync(passwordFile, 'utf8')).toBe('db:5432:*:app:made-up-pw\ndb:6432:*:reader:second-pw\n');
    expect(fs.statSync(passwordFile).mode & 0o777).toBe(0o600);
  });

  it.each([
    ['two servers', 'postgres://app:made-up-pw@one,two/shop'],
    ['a percent-encoded password', 'postgres://app:made%2Fup@db/shop'],
    ['a character that the file would need escaped', 'postgres://app:made\\up@db/shop'],
    ['a server named behind it', 'postgres://app:made-up-pw@db/shop?sslmode=require&host=other'],
    ['a port named behind it', 'postgres://app:made-up-pw@db/shop?port=6432'],
    ['a server named behind it in percent-encoding', 'postgres://app:made-up-pw@db/shop?%68ost=other'],
    ['another user named behind it', 'postgres://app:made-up-pw@db/shop?sslmode=require&us%65r=other'],
    ['no password', 'postgres://app@db/shop'],
  ])('a URL with %s stays as it is, and the file of an earlier one goes', (_form, url) => {
    plan({ [MAIN]: 'postgres://app:made-up-pw@db/shop' });
    expect(fs.existsSync(passwordFile)).toBe(true);
    expect(plan({ [MAIN]: url })).toEqual({ envArgs: ['-e', `${MAIN}=${url}`] });
    expect(fs.existsSync(passwordFile)).toBe(false);
  });

  it('stays in the URL when the container does not run as the host user, who alone can read the file', () => {
    const url = 'postgres://app:made-up-pw@db/shop';
    expect(plan({ [MAIN]: url }, 1000)).toEqual({ envArgs: ['-e', `${MAIN}=${url}`] });
    expect(fs.existsSync(passwordFile)).toBe(false);
  });

  it('changes as a whole: a container reading the old file goes on, and a write that fails leaves it', () => {
    plan({ [MAIN]: 'postgres://app:made-up-pw@db/shop' });
    const reader = fs.openSync(passwordFile, 'r');
    plan({ [MAIN]: 'postgres://app:another-pw@db/shop' });
    expect(fs.readFileSync(reader, 'utf8')).toBe('db:5432:*:app:made-up-pw\n');
    fs.closeSync(reader);
    expect(fs.readFileSync(passwordFile, 'utf8')).toBe('db:5432:*:app:another-pw\n');

    const failing = vi.spyOn(fs, 'fsyncSync').mockImplementation(() => {
      throw new Error('disk full');
    });
    expect(() => plan({ [MAIN]: 'postgres://app:third-pw@db/shop' })).toThrow('disk full');
    failing.mockRestore();
    expect(fs.readFileSync(passwordFile, 'utf8')).toBe('db:5432:*:app:another-pw\n');
    expect(fs.readdirSync(path.dirname(passwordFile))).toEqual(['pgpass']);
  });

  it('is in no argument of the container that starts, and its file is mounted', async () => {
    await initMigratedTestDb();
    vi.spyOn(process, 'getuid').mockReturnValue(1001);
    try {
      vi.stubEnv('GITHUB_TOKEN', 'dummy');
      vi.stubEnv(MAIN, 'postgres://app:made-up-pw@db/shop');
      const args = await spawnArgs('example');
      expect(args).toContain(`${MAIN}=postgres://app@db/shop`);
      expect(args.join('\n')).not.toContain('made-up-pw');
      expect(args).toContainEqual(expect.stringMatching(/\/pgpass\/ag-example:\/run\/nanoclaw\/pgpass:ro$/));
    } finally {
      vi.restoreAllMocks();
      await closeDb();
    }
  });

  it('is deleted with its group, as the GitHub token is, and stays while the group is there', async () => {
    await initMigratedTestDb();
    try {
      const example = { name: 'example', folder: 'example', agent_provider: null, created_at: '', workgroup_id: null };
      await createAgentGroup({ ...example, id: 'ag-example' });
      const files = ['ag-example', 'ag-gone'].map((agentGroupId) => {
        planFolderDbEnv({
          agentGroupId,
          folder: 'example',
          env: { [MAIN]: 'postgres://app:made-up-pw@db/shop' },
          dataDir: TEST_DATA_DIR,
          hostUid: 1001,
        });
        const token = writeGroupGitHubTokenFile(agentGroupId, 'made-up-token', TEST_DATA_DIR);
        return [path.join(TEST_DATA_DIR, 'pgpass', agentGroupId), path.dirname(token)];
      });
      const notAGroup = path.join(TEST_DATA_DIR, 'pgpass', 'kept by hand');
      fs.mkdirSync(notAGroup);
      await refreshGroupGitHubTokenFiles(TEST_DATA_DIR);
      expect(fs.existsSync(notAGroup)).toBe(true);
      expect(files.map((dirs) => dirs.map((dir) => fs.existsSync(dir)))).toEqual([
        [true, true],
        [false, false],
      ]);
    } finally {
      await closeDb();
    }
  });
});
