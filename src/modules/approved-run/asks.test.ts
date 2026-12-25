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
    [DEV_SERVICE]: { label: 'Acme dev', plaintextEnv: [], restarts: true, deploys: true },
    'dpg-aaaaaaaaaaaaaaaaaaaa-a': { label: 'Acme database', plaintextEnv: [] },
  },
};

const render = (request: unknown, before: Array<SettingBefore | null> = []) => {
  const c = classifyRenderRequest(TARGET, request);
  expect(c.denyReasons).toEqual([]);
  return renderAsks(TARGET, c, new Set([DEV_SERVICE, 'dpg-bbbbbbbbbbbbbbbbbbbb-a']), before);
};

const loginTo = (letter: string) => `postgres://app:pw@dpg-${letter.repeat(20)}-a.ohio-postgres.render.com/shop`;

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
    ['a secret taken off a dev service', { method: 'DELETE', path: at(DEV_SERVICE, 'env-vars/API_KEY') }, []],
    ['a deploy of a dev service', { method: 'POST', path: at(DEV_SERVICE, 'deploys'), body: {} }, []],
    ['a restart of a dev service', { method: 'POST', path: at(DEV_SERVICE, 'restart') }, []],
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

  const PROD_DB = `dpg-${'a'.repeat(20)}`;
  const DEV_DB = `dpg-${'b'.repeat(20)}`;
  const setOnDev = (value: string) => ({
    method: 'PUT',
    path: at(DEV_SERVICE, 'env-vars/DATABASE_URL'),
    body: { value },
  });
  const REASON = "DATABASE_URL on Acme dev gets the login of a Render database that isn't on the dev list";

  const REDIS_PROXY = 'ohio-kv.render.com';
  const FORMS: Array<[string, (database: string) => string]> = [
    ['a URL', (db) => `postgres://app:pw@${db}-a.ohio-postgres.render.com/shop`],
    ['a URL in capitals', (db) => `postgres://app:pw@${db.toUpperCase()}-a/shop`],
    ['a percent-encoded URL', (db) => `postgres://app:pw@%64${db.slice(1)}-a/shop`],
    ['a URL without a login', (db) => `redis://${db}:6379`],
    ['a URL whose query names the server', (db) => `postgres:///shop?user=app&host=${db}-a`],
    ['a URL with a slash in the password', (db) => `postgres://app:p/w@${db}-a/shop`],
    ['the second server of a URL', (db) => `postgres://app:pw@${DEV_DB}-a:5432,${db}-a:5432/shop`],
    ['the second URL of a list', (db) => `${loginTo('b')},postgres://app:pw@${db}-a/shop`],
    ['the external URL of a Redis, with the id as its user', (db) => `rediss://${db}:pw@${REDIS_PROXY}:6379`],
    ['a key=value list', (db) => `user=app password=pw host=${db}-a`],
    ['a key=value list with quotes', (db) => `host = '${db}-a' password='p w'`],
    ['a list whose first name has two words', (db) => `User ID=app;Password=pw;Host=${db}-a;Database=shop`],
    ['a list that calls the host a server', (db) => `Server=${db}-a;Port=5432;User ID=app;Password=pw`],
    ['a list in double quotes', (db) => `"Host=${db}-a;Username=app;Password=pw"`],
    ['JSON', (db) => `{"host":"${db}-a","password":"pw"}`],
    ['the bare id', (db) => db],
    ['an id right after other letters', (db) => `url:\\n${db}-a`],
    ['the bare server name', (db) => `${db}-a.ohio-postgres.render.com:5432`],
  ];

  it.each(FORMS)(
    'a dev service given a database outside dev as %s asks, and the reason holds none of it',
    (_form, value) => {
      const restart = { method: 'POST', path: at(DEV_SERVICE, 'restart') };
      expect(render(setOnDev(value(PROD_DB)))).toEqual([REASON]);
      expect(render({ calls: [restart, setOnDev(value(PROD_DB))] })).toEqual([REASON]);
    },
  );

  it.each(FORMS)('a dev service given a dev database as %s runs without a card', (_form, value) => {
    expect(render(setOnDev(value(DEV_DB)))).toEqual([]);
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
  expect(migrationAsks(ids, c, dev)).toEqual(['301_a: changes the app database']);
  expect(migrationAsks(ids, { ...c, reasons: ['overwrites rows', 'overwrites rows'] }, dev)).toEqual([
    '301_a: overwrites rows',
  ]);
  expect(migrationAsks(ids, { ...c, reasons: [null, null] }, dev)).toEqual([]);
  expect(migrationAsks(ids, { ...c, reasons: ['not checked', 'not checked'] }, new Set())).toEqual([
    '301_a, 302_b: not checked',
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
