import fs from 'node:fs';
import path from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { TEST_HOME, TEST_DATA_DIR, TEST_GROUPS_DIR, realHome, hooks } = vi.hoisted(() => {
  const realHome = process.env.HOME;
  const TEST_HOME = uniqueTmpRoot('gcp-sa-no-proxy-home');
  // container-runner resolves the key directory from the home directory when it is imported.
  process.env.HOME = TEST_HOME;
  return {
    TEST_HOME,
    TEST_DATA_DIR: uniqueTmpRoot('gcp-sa-no-proxy'),
    TEST_GROUPS_DIR: uniqueTmpRoot('gcp-sa-no-proxy-groups'),
    realHome,
    hooks: { onecliArgs: [] as string[] },
  };
});

vi.mock('./config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./config.js')>()),
  DATA_DIR: TEST_DATA_DIR,
  GROUPS_DIR: TEST_GROUPS_DIR,
}));

// NOT spread: log.ts installs process-wide handlers at module scope (src/log-mock-tripwire.test.ts).
vi.mock('./log.js', () => ({
  setLogScrubber: vi.fn(),
  isSurvivableIoError: vi.fn(() => false),
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

vi.mock('./onecli-apply.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./onecli-apply.js')>()),
  applyOnecliContainerConfig: async (args: string[]) => {
    args.push(...hooks.onecliArgs);
    return { applied: true, attempts: 1, durationsMs: [0], attemptDiagnoses: [] };
  },
}));

vi.mock('./onecli-secrets.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./onecli-secrets.js')>()),
  ensureOnecliAgent: async () => ({ created: false }),
  applyOnecliSecrets: async () => undefined,
}));

import { buildContainerArgs, mergeNoProxy } from './container-runner.js';
import { closeDb, initMigratedTestDb } from './db/index.js';

const FOLDER = 'example-gcp';
const PLAIN_FOLDER = 'example-plain';
const SEEDED = ['-e', 'NO_PROXY=gateway.example', '-e', 'no_proxy=gateway.example'];
const CA_BUNDLE = '/tmp/onecli-combined-ca.pem';
const EXACT_NO_PROXY =
  'gateway.example,localhost,127.0.0.1,snowflakecomputing.com,amazonaws.com,github.com,googleapis.com,chatgpt.com,pypi.org,pythonhosted.org';

function envReader(assignments: readonly string[]): (name: string) => string[] {
  return (name) =>
    assignments.filter((entry) => entry.startsWith(`${name}=`)).map((entry) => entry.slice(name.length + 1));
}

const googleEntries = (list: string[]) => list.filter((entry) => entry.endsWith('googleapis.com'));

async function spawnEnv(provider: string, folder = FOLDER) {
  const agentGroup = {
    id: `ag-${folder}`,
    name: folder,
    folder,
    agent_provider: null,
    created_at: '2026-12-01T00:00:00.000Z',
  };
  const config = {
    mcpServers: {},
    packages: { apt: [], npm: [] },
    additionalMounts: [],
    skills: 'all' as const,
    provider,
  };
  const args = await buildContainerArgs([], 'c', 's', agentGroup, config, provider, {});
  return envReader(args.filter((_, i) => args[i - 1] === '-e'));
}

beforeEach(() => {
  hooks.onecliArgs = [...SEEDED];
  for (const folder of [FOLDER, PLAIN_FOLDER]) {
    fs.mkdirSync(path.join(TEST_GROUPS_DIR, folder), { recursive: true });
  }
  const keys = path.join(TEST_HOME, '.config', 'nanoclaw-gcp');
  fs.mkdirSync(keys, { recursive: true });
  fs.writeFileSync(path.join(keys, `${FOLDER}.json`), JSON.stringify({ project_id: 'example-project' }));
  vi.stubEnv('GITHUB_TOKEN', 'dummy');
  vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', '');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await closeDb();
});

afterAll(() => {
  if (realHome === undefined) delete process.env.HOME;
  else process.env.HOME = realHome;
});

describe('GCP service-account proxy bypass in the container args', () => {
  beforeEach(() => initMigratedTestDb());

  it.each(['claude', 'codex', 'opencode', 'agy'])('bypasses every Google API host for keyed %s', async (provider) => {
    hooks.onecliArgs = [...SEEDED, '-v', `/tmp/host-bundle.pem:${CA_BUNDLE}:ro`];
    const env = await spawnEnv(provider);
    expect(env('NO_PROXY')).toEqual([EXACT_NO_PROXY]);
    expect(env('no_proxy')).toEqual([EXACT_NO_PROXY]);
    expect(env('CLOUDSDK_CORE_CUSTOM_CA_CERTS_FILE')).toEqual([]);
    expect(env('GRPC_DEFAULT_SSL_ROOTS_FILE_PATH')).toEqual([]);
  });

  it.each(['claude', 'agy'])('adds no Google bypass for %s without a key', async (provider) => {
    const env = await spawnEnv(provider, PLAIN_FOLDER);
    for (const name of ['NO_PROXY', 'no_proxy']) {
      expect(env(name)).toHaveLength(1);
      expect(googleEntries(env(name)[0].split(','))).toEqual([]);
    }
  });

  it.each([
    ['NO_PROXY', 'no_proxy'],
    ['no_proxy', 'NO_PROXY'],
  ])('does not synthesize %s when the gateway seeds only %s', async (absent, seeded) => {
    hooks.onecliArgs = ['-e', `${seeded}=gateway.example`];
    for (const provider of ['claude', 'agy']) {
      const env = await spawnEnv(provider);
      expect(env(absent)).toEqual([]);
      expect(env(seeded)).toEqual([EXACT_NO_PROXY]);
    }
  });
});

describe('mergeNoProxy', () => {
  it('leaves differently seeded spellings each with their own entries', () => {
    const args = ['-e', 'NO_PROXY=a.example', '-e', 'no_proxy=b.example'];
    mergeNoProxy(args, 'c.example');
    expect(args).toEqual(['-e', 'NO_PROXY=a.example,c.example', '-e', 'no_proxy=b.example,c.example']);
  });

  it.each(['NO_PROXY', 'no_proxy'])('updates only %s when only one spelling is seeded', (key) => {
    const args = ['-e', `${key}=a.example`];
    mergeNoProxy(args, 'c.example');
    expect(args).toEqual(['-e', `${key}=a.example,c.example`]);
  });
});
