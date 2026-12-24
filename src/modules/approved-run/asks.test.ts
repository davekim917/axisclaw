/** Which accepted requests a person decides, as one table per lane. */
import * as fs from 'fs';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { migrationAsks, renderAsks, snowflakeAsks, type SettingBefore } from './asks.js';
import type { Classification, StatementFact } from './classify.js';
import { devDatabases, devRenderResources } from './dev-scope.js';
import type { MigrateClassification } from './migrate-request.js';
import { classifyRenderRequest } from './render-request.js';
import type { RenderTarget } from './targets.js';

const DEV = new Set(['DEV_DB']);
const PROD_SERVICE = 'srv-aaaaaaaaaaaaaaaaaaaa';
const DEV_SERVICE = 'srv-bbbbbbbbbbbbbbbbbbbb';

const snowflake = (...facts: Array<Partial<StatementFact> & { kind: string }>) =>
  snowflakeAsks(
    {
      tier: 'card',
      denyReasons: [],
      classifierSha256: '',
      statements: facts.map((f) => ({ text: f.kind, tier: 'card', ...f })),
    } as Classification,
    DEV,
  );

describe('Snowflake statements', () => {
  it.each<[string, Partial<StatementFact> & { kind: string }]>([
    ['a look at the grants', { kind: 'read_metadata' }],
    ['access taken away', { kind: 'revoke', object: 'TABLE SHOP_DB.CORE.ORDERS' }],
    ['a new role, which nobody holds yet', { kind: 'create_role', object: 'ANALYST' }],
    ['a new table', { kind: 'create_table', object: 'SHOP_DB.CORE.ORDERS_COPY' }],
    [
      'a view made again whose sources are all in dev',
      { kind: 'create_view', object: 'SHOP_DB.CORE.V', replaces: true, sources: ['DEV_DB.CORE.A'] },
    ],
    [
      'a merge that only adds rows it holds itself',
      { kind: 'merge', object: 'SHOP_DB.CORE.ORDERS', actions: ['INSERT'] },
    ],
    [
      'a merge that deletes rows in dev',
      { kind: 'merge', object: 'DEV_DB.CORE.ORDERS', actions: ['DELETE'], sources: ['DEV_DB.CORE.FEED'] },
    ],
    ['a grant on a dev table', { kind: 'grant', object: 'TABLE DEV_DB.CORE.ORDERS', grantee: 'ANALYST' }],
    [
      'a grant on all tables of a dev schema',
      { kind: 'grant', object: 'ALL TABLES IN DEV_DB.CORE', grantee: 'ANALYST' },
    ],
    ['managed access switched on', { kind: 'alter', text: 'ALTER SCHEMA SHOP_DB.CORE ENABLE MANAGED ACCESS' }],
  ])('%s runs without a card', (_name, fact) => {
    expect(snowflake(fact)).toEqual([]);
  });

  it.each<[string, Partial<StatementFact> & { kind: string }]>([
    ['a grant on a production table', { kind: 'grant', object: 'TABLE SHOP_DB.CORE.ORDERS', grantee: 'ANALYST' }],
    ['a role given to a role', { kind: 'grant', granted: 'ADMIN', grantee: 'ANALYST' }],
    ['a warehouse named like the dev database', { kind: 'grant', object: 'WAREHOUSE DEV_DB', grantee: 'ANALYST' }],
    ['a move of ownership', { kind: 'ownership', object: 'TABLE SHOP_DB.CORE.ORDERS', grantee: 'ANALYST' }],
    ['a new login', { kind: 'create_user', object: 'DEV_DB' }],
    ['a warehouse, which costs money', { kind: 'create_warehouse', object: 'BIG_WH' }],
    [
      'a merge that changes rows',
      { kind: 'merge', object: 'SHOP_DB.CORE.ORDERS', actions: ['INSERT', 'UPDATE 2 columns'] },
    ],
    ['a merge that says nothing about rows', { kind: 'merge', object: 'SHOP_DB.CORE.ORDERS' }],
    [
      'a merge into dev from production, which may use up a stream',
      {
        kind: 'merge',
        object: 'DEV_DB.CORE.ORDERS',
        actions: ['INSERT'],
        sources: ['DEV_DB.CORE.A', 'SHOP_DB.CORE.B'],
      },
    ],
    ['a select, which runs as a role the agent does not hold', { kind: 'select' }],
    [
      'a dynamic table replaced',
      { kind: 'create_dynamic_table', object: 'SHOP_DB.CORE.D', replaces: true, sources: ['DEV_DB.CORE.A'] },
    ],
    ['a view in dev whose sources nobody named', { kind: 'create_view', object: 'DEV_DB.CORE.V' }],
    ['a dynamic table in dev whose sources nobody named', { kind: 'create_dynamic_table', object: 'DEV_DB.CORE.D' }],
    [
      'a view in dev that reads production',
      { kind: 'create_view', object: 'DEV_DB.CORE.V', sources: ['DEV_DB.CORE.A', 'SHOP_DB.CORE.B'] },
    ],
    ['any other change to an object', { kind: 'alter', text: 'ALTER USER APP SET DISABLED = FALSE' }],
    ['a kind this list does not know', { kind: 'something_new', object: 'SHOP_DB.CORE.X' }],
  ])('%s asks', (_name, fact) => {
    expect(snowflake({ kind: 'revoke' }, fact)).toHaveLength(1);
  });
});

const TARGET: RenderTarget = {
  id: 'acme-render',
  label: 'Acme Render',
  entrySha: 'e'.repeat(64),
  kind: 'render',
  mode: 'execute',
  agentGroups: ['ag-1'],
  approvers: ['slack:U1'],
  execute: { secret: 's', onecliAgent: 'approved-run-acme-render', adminUserId: 'usr-aaaaaaaaaaaaaaaaaaaa' },
  resources: {
    [PROD_SERVICE]: {
      label: 'Acme backend',
      plaintextEnv: ['FEATURE_X', 'NODE_OPTIONS'],
      cardFreeEnv: ['FEATURE_X'],
      restarts: true,
      deploys: true,
    },
    [DEV_SERVICE]: { label: 'Acme dev', plaintextEnv: [] },
    'dpg-aaaaaaaaaaaaaaaaaaaa-a': { label: 'Acme database', plaintextEnv: [] },
  },
};

const render = (request: unknown, before: Array<SettingBefore | null> = []) => {
  const c = classifyRenderRequest(TARGET, request);
  expect(c.denyReasons).toEqual([]);
  return renderAsks(TARGET, c, new Set([DEV_SERVICE]), before);
};

describe('Render calls', () => {
  const at = (service: string, rest: string) => `/v1/services/${service}/${rest}`;
  const deploy = (body: unknown) => ({ method: 'POST', path: at(PROD_SERVICE, 'deploys'), body });
  it.each<[string, unknown, Array<SettingBefore | null>]>([
    ['a restart', { method: 'POST', path: at(PROD_SERVICE, 'restart') }, []],
    ['a deploy', { method: 'POST', path: at(PROD_SERVICE, 'deploys'), body: { clearCache: 'clear' } }, []],
    [
      'auto-deploy switched off',
      { method: 'PATCH', path: `/v1/services/${PROD_SERVICE}`, body: { autoDeploy: 'no' } },
      [{ was: 'checksPass' }],
    ],
    ['a database backup', { method: 'POST', path: '/v1/postgres/dpg-aaaaaaaaaaaaaaaaaaaa-a/export' }, []],
    [
      'a setting whose old value is known',
      { method: 'PUT', path: at(PROD_SERVICE, 'env-vars/FEATURE_X'), body: { value: 'on' } },
      [{ was: 'off' }],
    ],
    [
      'a setting that was not there',
      { method: 'PUT', path: at(PROD_SERVICE, 'env-vars/FEATURE_X'), body: { value: 'on' } },
      [{ was: null }],
    ],
    ['routes whose old list is known', { method: 'PUT', path: at(PROD_SERVICE, 'routes'), body: [] }, [{ was: '[]' }]],
    [
      'a secret on a dev service',
      { method: 'PUT', path: at(DEV_SERVICE, 'env-vars/API_KEY'), body: { value: 'x' } },
      [{ unreadable: 'hidden' }],
    ],
    [
      'a job on a dev service',
      { method: 'POST', path: at(DEV_SERVICE, 'jobs'), body: { startCommand: 'npm test' } },
      [],
    ],
  ])('%s runs without a card', (_name, request, before) => {
    expect(render(request, before)).toEqual([]);
  });

  it.each<[string, unknown, Array<SettingBefore | null>]>([
    [
      'a setting that is not on the list, however well its old value is known',
      { method: 'PUT', path: at(PROD_SERVICE, 'env-vars/NODE_OPTIONS'), body: { value: '--import=x' } },
      [{ was: '' }],
    ],
    ['its removal', { method: 'DELETE', path: at(PROD_SERVICE, 'env-vars/NODE_OPTIONS') }, [{ was: '' }]],
    ['a deploy of a named commit', deploy({ commitId: 'c'.repeat(40) }), []],
    ['a deploy of a named image', deploy({ imageUrl: 'registry.example.com/app:1' }), []],
    ['a deploy of a named build', deploy({ buildId: 'bld-aaaaaaaaaaaaaaaaaaaa' }), []],
    [
      'an auto-deploy switch nobody read first',
      { method: 'PATCH', path: `/v1/services/${PROD_SERVICE}`, body: { autoDeploy: 'no' } },
      [],
    ],
    ['a setting nobody read first', { method: 'DELETE', path: at(PROD_SERVICE, 'env-vars/FEATURE_X') }, []],
    [
      'a job, which gets every secret of the service',
      { method: 'POST', path: at(PROD_SERVICE, 'jobs'), body: { startCommand: 'npm test' } },
      [],
    ],
    [
      'a batch with one call that asks',
      {
        calls: [
          { method: 'POST', path: at(PROD_SERVICE, 'restart') },
          { method: 'DELETE', path: at(PROD_SERVICE, 'env-vars/FEATURE_X') },
        ],
      },
      [null, { unreadable: 'HTTP 500' }],
    ],
  ])('%s asks', (_name, request, before) => {
    expect(render(request, before)).toHaveLength(1);
  });

  it('an operation the rule has no case for asks', () => {
    const restart = classifyRenderRequest(TARGET, { method: 'POST', path: at(PROD_SERVICE, 'restart') });
    const added = { ...restart, op: 'suspend' } as unknown as typeof restart;
    expect(renderAsks(TARGET, added, new Set(), [])).toEqual(['suspend on Acme backend']);
  });
});

it('a migration asks for each file outside dev, and for none inside it', () => {
  const files = [
    { database: 'app', migration: '301_a', sha256: '' },
    { database: 'app-dev', migration: '302_b', sha256: '' },
  ];
  const c = { tier: 'card', denyReasons: [], proposal: { commit: '', goLink: '', files } } as MigrateClassification;
  const ids = { app: 'dpg-aaaaaaaaaaaaaaaaaaaa', 'app-dev': 'dpg-bbbbbbbbbbbbbbbbbbbb' };
  const dev = new Set(['dpg-bbbbbbbbbbbbbbbbbbbb']);
  expect(migrationAsks(ids, c, dev)).toEqual(['changes the app database (301_a)']);
  expect(migrationAsks(ids, { ...c, reasons: ['overwrites rows', 'overwrites rows'] }, dev)).toEqual([
    'overwrites rows (301_a)',
  ]);
  expect(migrationAsks(ids, { ...c, reasons: [null, null] }, dev)).toEqual([]);
  expect(migrationAsks(ids, { ...c, reasons: ['not checked', 'not checked'] }, new Set())).toEqual([
    'not checked (301_a, 302_b)',
  ]);
});

describe('the dev list', () => {
  const file = path.join(uniqueTmpRoot('asks-test'), 'dev-scope.json');
  const list = (value: unknown) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
    vi.stubEnv('BOOTSTRAP_DEV_SCOPE_FILE', file);
  };
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  });

  it('counts a database only on the account its entry is for', () => {
    list({
      snowflake: [
        { databases: ['dev_db'], login: { account: 'ACME-XY12345' } },
        { databases: ['OTHER_DEV'], dbtAccounts: ['other'] },
      ],
    });
    expect([...devDatabases('acme-xy12345')]).toEqual(['DEV_DB']);
    expect([...devDatabases('elsewhere')]).toEqual([]);
  });

  it('holds nothing when it cannot be read', () => {
    list('not json');
    expect([...devDatabases('acme-xy12345')]).toEqual([]);
    expect(devRenderResources()).toEqual({ error: expect.stringContaining('cannot be read') });
  });
});
