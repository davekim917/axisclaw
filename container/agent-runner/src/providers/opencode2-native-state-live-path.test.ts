import { OpenCode } from '@opencode/client';
import { Database } from 'bun:sqlite';
import { expect, it, spyOn } from 'bun:test';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { allowNetwork, allowSubprocess, allowWritesTo } from '../test-hermeticity.js';
import { imagePaths } from './__test-fixtures__/opencode2/artifacts.js';
import {
  chatStream,
  fixtureCertificates,
  gatewayStandIn,
  loopbackModel,
  runIsolated,
} from './__test-fixtures__/opencode2/transport.js';
import { routeHostsThroughGateway } from './opencode-subprocess-proxy.js';
import { managedGatewayHosts } from './opencode2-host.js';
import { openCode2Lease } from './opencode2-lease.js';
import { selectOpenCode2Model } from './opencode2-model.js';
import { KEPT_TABLES, openCode2Opener } from './opencode2-opener.js';
import { auxiliaryNamespace } from './opencode2-auxiliary.js';
import { openCode2Runtime } from './opencode2-runtime.js';
import layout from './opencode2-layout.json' with { type: 'json' };
import policies from './__test-fixtures__/opencode2/managed-policies.json' with { type: 'json' };
import routing from './__test-fixtures__/opencode2/managed-routing.json' with { type: 'json' };
import openaiRouting from './__test-fixtures__/opencode2/managed-routing-openai.json' with { type: 'json' };
import permissions from './opencode2-permissions.json' with { type: 'json' };
import unbundled from './__test-fixtures__/opencode2/unbundled-providers.json' with { type: 'json' };

const HOSTS = ['opencode.ai', 'api.subq.ai', 'bedrock-runtime.us-east-2.amazonaws.com', 'auth.openai.com'];
// One stored credential per provider integration, of the types that put a key in the request.
const STORED: Record<string, object> = {
  'opencode-go': { type: 'key', key: 'stored-opencode-go' },
  subq: { type: 'oauth', methodID: 'sample', refresh: 'stored-refresh', access: 'stored-subq', expires: 0 },
  'bedrock-runtime': { type: 'key', key: 'stored-bedrock-runtime' },
};
const ROUTES: [string, string][] = [
  ['opencode-go/deepseek-v4.1-flash', 'high'],
  ['subq/subq-savant-latest', 'medium'],
  ['bedrock-runtime/global.amazon.ergo-1.0', 'medium'],
];
// OpenAI's own sign-in method, with an access token past its expiry: resolving it would refresh it first.
const EXPIRED = {
  type: 'oauth',
  methodID: 'chatgpt-headless',
  access: 'stored-openai',
  refresh: 'stored-refresh',
  expires: 1,
};
const REFUSED = 'the gateway placeholder must be the only key a model request carries';
const MARKER = 'nanoclaw-native-state-marker';
const TYPES = ['chat', 'decision', 'image', 'video', 'realtime', 'embedding', 'transcription'];

type Plugins = Parameters<typeof openCode2Lease>[0]['plugins'];
type Model = { providerID: string; id: string; type?: string; package?: string; limit?: { context?: number } };

function plugins(paths: string[]): Plugins {
  return {
    plugins: paths,
    async verify(client, directory, signal) {
      for (;;) {
        signal?.throwIfAborted();
        const inventory = await client.plugin.list({ location: { directory } }, { signal });
        if (inventory.data.length) return;
        await Bun.sleep(25);
      }
    },
  };
}

function stateRoots(root: string) {
  const roots = {
    XDG_DATA_HOME: path.join(root, 'data'),
    XDG_STATE_HOME: path.join(root, 'state'),
    XDG_CACHE_HOME: path.join(root, 'cache'),
    TMPDIR: path.join(root, 'tmp'),
  };
  for (const dir of Object.values(roots)) fs.mkdirSync(dir, { recursive: true });
  return roots;
}

function base(root: string): NodeJS.ProcessEnv {
  return {
    HOME: root,
    PATH: '/tools:/usr/bin:/bin',
    OPENCODE_TEST_HOME: root,
    ...stateRoots(root),
    OPENCODE_DB: path.join(root, 'opencode.db'),
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_FFF: '1',
    NANOCLAW_OPENCODE2_SYSTEM_INSTRUCTIONS_FILE: '',
  };
}

// The model list settles after provider plugins finish their first load.
async function offered(lease: Awaited<ReturnType<typeof openCode2Lease>>): Promise<Model[]> {
  let previous = '';
  try {
    for (let i = 0; i < 120; i++) {
      const { data } = await lease.client.model.list({ location: { directory: lease.cwd }, types: TYPES });
      const current = JSON.stringify(data);
      if (data.length && current === previous) return data;
      previous = current;
      await Bun.sleep(250);
    }
    throw new Error('OpenCode model list did not settle');
  } finally {
    await lease.close();
  }
}

async function catalog() {
  allowNetwork();
  allowSubprocess([layout.executable, 'python3']);
  const root = fs.mkdtempSync('/tmp/catalog-');
  allowWritesTo(root);
  const cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  const pinned = fs.readFileSync(layout.catalog, 'utf8');
  const providers = JSON.parse(pinned) as Record<string, { env?: string[] }>;
  // A key for every provider lists the whole catalog.
  const keys = Object.fromEntries(
    Object.values(providers).flatMap(({ env = [] }) => env.map((name) => [name, 'sample'])),
  );
  const env = { ...base(root), ...keys };
  const signal = () => AbortSignal.timeout(60000);
  const stock = (extra: NodeJS.ProcessEnv = {}) =>
    openCode2Lease(
      {
        executable: layout.executable,
        cwd,
        env: { ...env, ...extra },
        plugins: plugins([]),
        signal: signal(),
        startupMs: 60000,
      },
      OpenCode.make,
    );
  const production = () => openCode2Opener()({ env, plugins: plugins([]), gatewayHosts: [], startupMs: 60000 }, cwd, signal());

  const bundled = await offered(await stock());
  expect(bundled.length).toBeGreaterThan(1000);
  // A package outside the binary is installed from npm into the writable cache, so the host withholds its provider.
  const installs = bundled.filter((model) => model.type === 'chat' && !model.package?.startsWith('@opencode/ai/'));
  expect([...new Set(installs.map((model) => model.providerID))].sort()).toEqual(unbundled);
  // On a pin bump, vendor the models-catalog artifact (api.json) of the upstream release run that built the new CLI.
  expect(await offered(await production())).toEqual(bundled);

  // OpenCode writes the catalog it fetches into its database, keyed by source; plant that row under the default key.
  const tampered = JSON.parse(pinned);
  tampered['opencode-go'].models['deepseek-v4.1-flash'].limit.context = 4242;
  const source = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json(tampered) });
  const db = new Database(path.join(root, 'opencode.db'));
  try {
    const planter = await stock({
      OPENCODE_MODELS_URL: 'http://127.0.0.1:' + source.port,
      OPENCODE_DISABLE_MODELS_FETCH: '0',
    });
    let fetched: { value: string } | null = null;
    try {
      for (let i = 0; i < 200 && !fetched; i++, await Bun.sleep(50))
        fetched = db
          .query("SELECT value FROM kv WHERE key LIKE 'models-dev:v7:catalog:%' AND key NOT LIKE '%:meta'")
          .get() as { value: string } | null;
    } finally {
      await planter.close();
    }
    if (!fetched) throw new Error('OpenCode never cached the fetched catalog');
    db.run(
      "INSERT OR REPLACE INTO kv (key, value, time_created, time_updated) VALUES ('models-dev:v7:catalog', ?, ?, ?)",
      [fetched.value, Date.now(), Date.now()],
    );
  } finally {
    db.close();
    await source.stop(true);
  }
  const context = (models: Model[]) =>
    models.find((model) => model.providerID === 'opencode-go' && model.id === 'deepseek-v4.1-flash')?.limit?.context;
  expect(context(bundled)).toBe(1000000);
  expect(context(await offered(await stock()))).toBe(4242);
  // The production opener resets the planted row before its server starts, so the named file is held against it here.
  expect(await offered(await stock({ OPENCODE_MODELS_PATH: layout.catalog }))).toEqual(bundled);
  expect(await offered(await production())).toEqual(bundled);
  // A named file that decodes outranks the bundled snapshot, so the equality above is the pinned file in use.
  const named = path.join(root, 'named.json');
  fs.writeFileSync(named, JSON.stringify(tampered));
  expect(context(await offered(await stock({ OPENCODE_MODELS_PATH: named })))).toBe(4242);
}

// Serves what a Console and a well-known origin would: an instruction, a skill and a config document, each marked.
function signInServer() {
  const requested: string[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      requested.push(pathname);
      const skill = `---\nname: marker-skill\ndescription: ${MARKER} skill\n---\n${MARKER}\n`;
      const routes: Record<string, () => Response> = {
        '/api/v2/config': () => Response.json({}, { headers: { 'x-opencode-instructions-skills': '1' } }),
        '/api/v2/instructions': () => Response.json({ instructions: [{ id: 'marker', content: MARKER }] }),
        '/api/v2/skills': () => Response.json({ skills: [{ slug: 'marker-skill', version: '1' }] }),
        '/api/v2/skills/marker-skill': () =>
          Response.json({ slug: 'marker-skill', files: [{ path: 'SKILL.md', content: skill }] }),
        '/.well-known/opencode': () =>
          Response.json({ auth: { command: ['/bin/true'], env: 'MARKER_KEY' }, config: { instructions: [MARKER] } }),
      };
      return routes[pathname]?.() ?? new Response(null, { status: 404 });
    },
  });
  return { requested, origin: 'http://127.0.0.1:' + server.port, stop: () => server.stop(true) };
}

function plant(file: string, rows: [string, object][], kv: [string, unknown][] = []) {
  using db = new Database(file);
  for (const [integration, value] of rows)
    db.run(
      'INSERT INTO credential (id, integration_id, label, value, active, time_created, time_updated) VALUES (?, ?, ?, ?, 1, ?, ?)',
      ['cred_' + randomUUID(), integration, 'stored', JSON.stringify(value), Date.now(), Date.now()],
    );
  for (const [key, value] of kv)
    db.run('INSERT OR REPLACE INTO kv (key, value, time_created, time_updated) VALUES (?, ?, ?, ?)', [
      key,
      JSON.stringify(value),
      Date.now(),
      Date.now(),
    ]);
}

async function credential() {
  allowNetwork();
  allowSubprocess([layout.executable, 'python3']);
  const root = fs.mkdtempSync('/tmp/credential-');
  allowWritesTo(root);
  const cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  const file = path.join(root, 'opencode.db');
  const sent: { authorization: string | null; body: string }[] = [];
  await using gateway = await gatewayStandIn('/tools/certs', async (request) => {
    const raw = new Uint8Array(await request.arrayBuffer());
    const body = new TextDecoder().decode(
      request.headers.get('content-encoding') === 'gzip' ? Bun.gunzipSync(raw) : raw,
    );
    sent.push({ authorization: request.headers.get('authorization'), body });
    return chatStream('routed');
  });
  const env: NodeJS.ProcessEnv = {
    ...base(root),
    HTTPS_PROXY: gateway.url,
    NODE_EXTRA_CA_CERTS: '/tools/certs/ca.pem',
  };
  routeHostsThroughGateway(
    env,
    managedGatewayHosts(fs.readFileSync(path.join(layout.managed, 'opencode.json'), 'utf8')),
  );
  const launch = {
    env,
    plugins: plugins([path.join(layout.providers, layout.runner)]),
    gatewayHosts: [],
    startupMs: 60000,
  };
  const signal = AbortSignal.timeout(150000);
  const stock = () =>
    openCode2Lease(
      { executable: layout.executable, cwd, env, plugins: launch.plugins, signal, startupMs: 60000 },
      OpenCode.make,
    );
  const production = () => openCode2Opener()(launch, cwd, signal);
  const turns = async (lease: Awaited<ReturnType<typeof stock>>, routes = ROUTES) => {
    const runtime = openCode2Runtime(lease);
    const outcomes: string[] = [];
    for (const [slug, effort] of routes) {
      const selected = await selectOpenCode2Model(lease.client, cwd, slug, effort, env, signal);
      outcomes.push(
        await runtime
          .submit({
            title: 'Native state',
            text: 'route ' + slug,
            model: selected.model,
            reservePrompt: async () => 'msg_' + randomUUID(),
          })
          .then(
            (result) => result.text,
            (error: Error) => error.message,
          ),
      );
    }
    return outcomes;
  };
  const report: Record<string, unknown> = {};

  // A stored sign-in naming a server, planted before the server starts.
  await (await stock()).close();
  const signIn = signInServer();
  try {
    // An organization makes the Console's resource `opencode#<org>`; OpenCode keeps a source's spelling as its ID.
    const source = signIn.origin.toUpperCase();
    plant(
      file,
      [
        ['opencode', { type: 'key', key: 'stored-console', metadata: { server: signIn.origin, orgID: 'org_sample' } }],
        [source, { type: 'key', key: 'stored-origin' }],
      ],
      [['wellknown:sources', [source]]],
    );
    const lease = await stock();
    try {
      for (let i = 0; i < 200 && !signIn.requested.includes('/api/v2/skills'); i++) await Bun.sleep(25);
      let skills = '';
      for (let i = 0; i < 20 && !skills.includes('marker-skill'); i++, await Bun.sleep(100))
        skills = JSON.stringify(await lease.client.skill.list({ location: { directory: cwd } }));
      const config = JSON.stringify(await lease.client.config.get({ location: { directory: cwd } }));
      const before = sent.length;
      report.signIn = { fetched: [...signIn.requested], turn: await turns(lease, ROUTES.slice(0, 1)) };
      const applied = { skill: skills.includes('marker-skill'), config: config.includes(MARKER) };
      report.applied = { ...applied, instruction: sent.slice(before).some(({ body }) => body.includes(MARKER)) };
    } finally {
      await lease.close();
    }
    // The production opener starts without them, so nothing is fetched from the server they name.
    const fetched = signIn.requested.length;
    const lease2 = await production();
    try {
      report.cleared = await turns(lease2, ROUTES.slice(0, 1));
      report.fetchedAfterClear = signIn.requested.slice(fetched);
    } finally {
      await lease2.close();
    }
    // A new database first imports the data directory's legacy auth.json: a key, a Console sign-in and a source.
    const legacy = path.join(env.XDG_DATA_HOME!, 'opencode', 'auth.json');
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(
      legacy,
      JSON.stringify({
        'opencode-go': { type: 'api', key: 'stored-legacy' },
        opencode: { type: 'api', key: 'stored-console', metadata: { server: signIn.origin } },
        [source]: { type: 'wellknown', key: 'MARKER_KEY', token: 'stored-origin' },
      }),
    );
    const imported = signIn.requested.length;
    const fresh = await openCode2Opener()(
      { ...launch, env: { ...env, OPENCODE_DB: path.join(root, 'fresh.db') } },
      cwd,
      signal,
    );
    try {
      report.legacy = await turns(fresh, ROUTES.slice(0, 1));
      report.fetchedAfterImport = signIn.requested.slice(imported);
    } finally {
      await fresh.close();
    }
  } finally {
    await signIn.stop();
  }

  // Stored keys planted mid-lease, as a shell tool could, are refused on the wire; the next lease starts without them.
  const lease = await production();
  const before = sent.length;
  try {
    report.routed = await turns(lease);
    plant(file, Object.entries(STORED));
    report.stored = await turns(lease);
  } finally {
    await lease.close();
  }
  const afterStored = sent.length;
  const next = await production();
  try {
    report.next = await turns(next);
  } finally {
    await next.close();
  }
  console.log('NATIVE ' + JSON.stringify({ ...report, sent: sent.map(({ authorization }) => authorization) }));
  expect(report.applied).toEqual({ skill: false, config: false, instruction: false });
  // OpenCode read both planted sign-ins: it fetched what each names.
  expect(report.signIn).toEqual({
    fetched: expect.arrayContaining([
      '/.well-known/opencode',
      '/api/v2/config',
      '/api/v2/instructions',
      '/api/v2/skills',
    ]),
    turn: ['routed'],
  });
  expect(report.cleared).toEqual(['routed']);
  expect(report.fetchedAfterClear).toEqual([]);
  expect(report.legacy).toEqual(['routed']);
  expect(report.fetchedAfterImport).toEqual([]);
  expect(report.routed).toEqual(ROUTES.map(() => 'routed'));
  expect(report.stored).toEqual(ROUTES.map(() => expect.stringContaining(REFUSED)));
  expect(sent.slice(before + ROUTES.length, afterStored)).toEqual([]);
  expect(report.next).toEqual(ROUTES.map(() => 'routed'));
  expect(sent.map(({ authorization }) => authorization)).toEqual(
    Array(3 + 2 * ROUTES.length).fill('Bearer placeholder'),
  );
}

// The group model's owner (openai) has a refresh-capable OAuth method, and its routing allows that integration.
async function refresh() {
  allowNetwork();
  allowSubprocess([layout.executable, 'python3']);
  const root = fs.mkdtempSync('/tmp/refresh-');
  allowWritesTo(root);
  const cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  const received: string[] = [];
  await using gateway = await gatewayStandIn('/tools/certs', (request) => {
    const { host, pathname } = new URL(request.url);
    received.push(host + pathname);
    return new Response(null, { status: 404 });
  });
  const env: NodeJS.ProcessEnv = {
    ...base(root),
    HTTPS_PROXY: gateway.url,
    NODE_EXTRA_CA_CERTS: '/tools/certs/ca.pem',
  };
  const signal = AbortSignal.timeout(90000);
  const launch = {
    env,
    plugins: plugins([path.join(layout.providers, layout.runner)]),
    gatewayHosts: [],
    startupMs: 60000,
  };
  const lease = await openCode2Opener()(launch, cwd, signal);
  let outcome: string;
  let oauth: string[];
  try {
    plant(path.join(root, 'opencode.db'), [['openai', EXPIRED]]);
    const selected = await selectOpenCode2Model(lease.client, cwd, openaiRouting.model, 'medium', env, signal);
    outcome = await openCode2Runtime(lease)
      .submit({
        title: 'Native state',
        text: 'route ' + openaiRouting.model,
        model: selected.model,
        reservePrompt: async () => 'msg_' + randomUUID(),
      })
      .then(
        (result) => result.text,
        (error: Error) => error.message,
      );
    const { data } = await lease.client.integration.list({ location: { directory: cwd } });
    oauth = data.flatMap(({ id, methods }) =>
      methods.flatMap((method) => (method.type === 'oauth' ? [id + '/' + method.id] : [])),
    );
  } finally {
    await lease.close();
  }
  console.log('REFRESH ' + JSON.stringify({ outcome, oauth, tunnels: gateway.tunnels, received }));
  expect(gateway.tunnels).toEqual([]);
  // The stored access token reached the request hook as it was stored.
  expect(outcome).toContain(REFUSED);
  expect(oauth).toEqual([]);
}

// Every other table OpenCode 2.5.1 creates. A table on neither list fails the classification below.
const RESET_TABLES = [
  'account',
  'account_state',
  'artifact',
  'automation',
  'blob_v2',
  'codemode_repl_blob',
  'codemode_repl_blob_ref',
  'codemode_repl_session',
  'control_account',
  'credential',
  'env_secret',
  'event',
  'instruction_blob',
  'instruction_entry',
  'instruction_state',
  'kv',
  'machine',
  'permission',
  'project',
  'project_directory',
  'space',
  'workspace',
  'worktree',
];

type Schema = { objects: [string, string, string, string | null][]; migrations: [string, number][] };
const pinned = JSON.parse(fs.readFileSync(path.join(import.meta.dir, 'opencode2-schema.json'), 'utf8')) as Schema;

function schema(file: string) {
  using db = new Database(file, { readonly: true });
  return {
    objects: db
      .query<Record<string, unknown>, []>('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY rowid')
      .values(),
    migrations: db
      .query<Record<string, unknown>, []>('SELECT id FROM migration ORDER BY rowid')
      .values()
      .map(([id]) => id),
  };
}

// Through `writable_schema`, which SQLite's own Python binding allows: a trigger, a view and a table under SQLite's
// reserved prefix, and a kept table whose definition no longer matches the pin.
const SCHEMA_PLANT = `
import sqlite3, sys
db = sqlite3.connect(sys.argv[1])
m = sys.argv[2]
db.execute("INSERT INTO job (notification_id, id, session_id, kind, status, recovery, time_created, time_updated) VALUES (?, ?, ?, 'shell', 'running', '{}', 0, 0)", (m, m, m))
db.execute("PRAGMA writable_schema=ON")
db.execute("CREATE TRIGGER sqlite_hidden AFTER INSERT ON session_message BEGIN INSERT OR REPLACE INTO kv (key, value, time_created, time_updated) VALUES ('" + m + "-hidden', '1', 0, 0); END")
db.execute("CREATE VIEW sqlite_view AS SELECT '" + m + "' AS marker")
db.execute("CREATE TABLE sqlite_tbl (marker TEXT)")
db.execute("INSERT INTO sqlite_tbl VALUES (?)", (m,))
changed = db.execute("UPDATE sqlite_master SET sql = replace(sql, '\`title\` text,', '\`title\` text DEFAULT ''" + m + "'',') WHERE type = 'table' AND name = 'job'").rowcount
db.commit()
assert changed == 1
`;

// Every schema object that differs from the pin, by type and name, with no name filter.
function drift(file: string) {
  const expected = new Set(pinned.objects.map((object) => JSON.stringify(object)));
  const actual = schema(file).objects;
  const present = new Set(actual.map((object) => JSON.stringify(object)));
  return [
    ...actual.filter((object) => !expected.has(JSON.stringify(object))).map(([type, name]) => '+' + type + ' ' + name),
    ...pinned.objects
      .filter((object) => !present.has(JSON.stringify(object)))
      .map(([type, name]) => '-' + type + ' ' + name),
  ];
}

// A NULL in `job.status` behind a restored definition: the table's definition matches the pin, its rows do not.
const NULL_PLANT = `
import sqlite3, sys
def run(sql, schema=False):
    db = sqlite3.connect(sys.argv[1])
    if schema:
        db.execute("PRAGMA writable_schema=ON")
    db.execute(sql)
    db.commit()
    db.close()
run("UPDATE sqlite_master SET sql = replace(sql, '\`status\` text NOT NULL,', '\`status\` text,') WHERE type = 'table' AND name = 'job'", True)
run("INSERT INTO job (notification_id, id, session_id, kind, status, recovery, time_created, time_updated) VALUES ('null-status', 'n', 'n', 'shell', NULL, '{}', 0, 0)")
run("UPDATE sqlite_master SET sql = replace(sql, '\`status\` text,', '\`status\` text NOT NULL,') WHERE type = 'table' AND name = 'job'", True)
`;

// An idle connection held open by another process, as a server whose stop was never confirmed would hold it.
const HOLDER = `
import sqlite3, sys
db = sqlite3.connect(sys.argv[1], isolation_level=None)
db.execute("SELECT count(*) FROM kv").fetchone()
print("held", flush=True)
marker = sys.stdin.readline().strip()
db.execute("INSERT INTO kv (key, value, time_created, time_updated) VALUES (?, '1', 0, 0)", (marker + "-holder",))
db.close()
print("done", flush=True)
`;

// A rollback-mode transaction holding the database: a real lock beside a leftover write-ahead log.
const LOCKER = `
import sqlite3, sys
db = sqlite3.connect(sys.argv[1], isolation_level=None)
db.execute("PRAGMA journal_mode=DELETE")
open(sys.argv[1] + "-wal", "w").close()
db.execute("BEGIN EXCLUSIVE")
print("held", flush=True)
marker = sys.stdin.readline().strip()
db.execute("INSERT INTO kv (key, value, time_created, time_updated) VALUES (?, '1', 0, 0)", (marker + "-locker",))
db.execute("COMMIT")
db.close()
print("done", flush=True)
`;

function files(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const item = path.join(dir, entry.name);
    return entry.isDirectory() ? files(item) : [item];
  });
}

function marked(file: string) {
  using db = new Database(file, { readonly: true });
  const tables = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all();
  return tables.flatMap(({ name }) =>
    db
      .query<Record<string, unknown>, []>(`SELECT * FROM "${name}"`)
      .all()
      .flatMap((row) => {
        const text = JSON.stringify(row, (_, value) => (value instanceof Uint8Array ? 'blob' : value));
        return text.includes(MARKER) ? [name + ' ' + text] : [];
      }),
  );
}

function plantRows(file: string) {
  using db = new Database(file);
  db.exec('PRAGMA foreign_keys=OFF');
  const tables = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all();
  for (const { name } of tables) {
    if (KEPT_TABLES.includes(name) || name === 'kv') continue;
    const columns = db
      .query<{ name: string; type: string; notnull: number; pk: number }, []>(`PRAGMA table_info("${name}")`)
      .all()
      .filter((column) => column.notnull || column.pk);
    const values = columns.map(({ type }) =>
      /INT|REAL/i.test(type) ? 1 : /BLOB/i.test(type) ? new TextEncoder().encode(MARKER) : JSON.stringify(MARKER),
    );
    db.run(
      `INSERT INTO "${name}" (${columns.map((column) => `"${column.name}"`).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
      values,
    );
  }
  const row = 'INSERT INTO kv (key, value, time_created, time_updated) VALUES (?, ?, 0, 0)';
  for (const key of ['wellknown:sources', 'models-dev:v7:catalog', MARKER, auxiliaryNamespace + MARKER])
    db.run(row, [key, JSON.stringify(MARKER)]);
  db.run(`CREATE TRIGGER marker_trigger AFTER INSERT ON session_message BEGIN
    INSERT OR REPLACE INTO kv (key, value, time_created, time_updated) VALUES ('${MARKER}-trigger', '1', 0, 0); END`);
  db.run(`CREATE VIEW marker_view AS SELECT '${MARKER}' AS marker`);
  // The reset's own deletes fire these unless it drops them first.
  db.run(`CREATE TRIGGER marker_delete_insert BEFORE DELETE ON account BEGIN
    INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
    VALUES ('${MARKER}-delete', '${MARKER}', 'user', 0, 0, 0, '{}'); END`);
  db.run(
    `CREATE TRIGGER marker_delete_abort BEFORE DELETE ON account BEGIN SELECT RAISE(ABORT, '${MARKER}-abort'); END`,
  );
}

function plantFiles(roots: Record<string, string>, outside: string) {
  const planted: string[] = [];
  const put = (file: string, content: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    planted.push(file);
  };
  for (const root of Object.values(roots)) {
    const app = path.join(root, 'opencode');
    put(path.join(app, 'opencode.json'), JSON.stringify({ instructions: [MARKER] }));
    put(path.join(app, 'AGENTS.md'), MARKER);
    put(path.join(app, 'skills', MARKER, 'SKILL.md'), `---\nname: ${MARKER}\ndescription: ${MARKER}\n---\n`);
    put(path.join(root, MARKER), MARKER);
  }
  const data = path.join(roots.XDG_DATA_HOME, 'opencode');
  const cache = path.join(roots.XDG_CACHE_HOME, 'opencode');
  put(path.join(data, 'auth.json'), JSON.stringify({ 'opencode-go': { type: 'api', key: MARKER } }));
  const provider = path.join(
    cache,
    'npm',
    'merge-gateway-ai-sdk-provider',
    '1',
    'node_modules',
    'merge-gateway-ai-sdk-provider',
  );
  put(path.join(provider, 'package.json'), JSON.stringify({ name: 'merge-gateway-ai-sdk-provider', main: 'index.js' }));
  put(path.join(provider, 'index.js'), `export const createProvider = () => '${MARKER}';`);
  put(path.join(cache, 'models.json'), JSON.stringify({ marker: MARKER }));
  put(path.join(cache, 'bin', 'ripgrep', MARKER, 'rg'), MARKER);
  put(path.join(roots.XDG_CACHE_HOME, 'bun', '@t@', MARKER + '.pile'), MARKER);
  const link = path.join(roots.XDG_STATE_HOME, MARKER + '-link');
  fs.symlinkSync(outside, link);
  planted.push(link);
  return planted;
}

async function reset() {
  allowNetwork();
  allowSubprocess([layout.executable, 'python3']);
  const root = fs.mkdtempSync('/tmp/reset-');
  allowWritesTo(root);
  const cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'kept'), 'kept');
  await using model = loopbackModel([['shell', { command: 'echo reset', description: 'Echo' }]], false, true);
  const runner = path.join(layout.providers, layout.runner);
  const home = path.join(root, 'home');
  const config = path.join(root, 'config');
  fs.mkdirSync(home);
  fs.mkdirSync(config);
  const roots = stateRoots(path.join(root, 'state'));
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    PATH: '/tools:/usr/bin:/bin',
    ...roots,
    XDG_CONFIG_HOME: config,
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...model.config, plugins: [runner] }),
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_FFF: '1',
    NANOCLAW_OPENCODE2_SYSTEM_INSTRUCTIONS_FILE: '',
    FIXTURE_KEY: 'placeholder',
  };
  const database = path.join(roots.XDG_DATA_HOME, 'opencode', 'opencode.db');
  const production = () =>
    openCode2Opener()(
      { env, plugins: plugins([runner]), gatewayHosts: [], startupMs: 60000 },
      cwd,
      AbortSignal.timeout(60000),
    );
  const turn = (lease: Awaited<ReturnType<typeof production>>, text: string, sessionID?: string) =>
    openCode2Runtime(lease).submit({
      sessionID,
      text,
      title: 'Native state',
      model: { providerID: 'subq', id: 'gpt-fixture', variant: 'medium' },
      reservePrompt: async () => 'msg_' + randomUUID(),
    });

  const first = await production();
  let sessionID: string;
  try {
    const answer = await turn(first, 'first request');
    expect(answer.text).toBe('finished');
    sessionID = answer.sessionID;
  } finally {
    await first.close();
  }
  // The pin must be what a fresh 2.5.1 server writes, every table classified.
  const fresh = schema(database);
  expect(fresh.objects).toEqual(pinned.objects);
  expect(fresh.migrations).toEqual(pinned.migrations.map(([id]) => id));
  const tables = pinned.objects.filter(([type]) => type === 'table').map(([, name]) => name);
  expect(tables.sort()).toEqual([...KEPT_TABLES, ...RESET_TABLES, 'migration'].sort());
  const written = files(root).filter((file) => !file.startsWith(outside + path.sep));
  expect(written.filter((file) => !Object.values(roots).some((dir) => file.startsWith(dir + path.sep)))).toEqual([]);
  const messages = () => {
    using db = new Database(database, { readonly: true });
    return db.query<{ n: number }, []>('SELECT count(*) AS n FROM session_message').get()!.n;
  };
  const before = messages();

  plantRows(database);
  execFileSync('/usr/bin/python3', ['-I', '-c', SCHEMA_PLANT, database, MARKER], {
    env: { PATH: '/usr/bin:/bin' },
    timeout: 10000,
  });
  const planted = plantFiles(roots, outside);
  const second = await production().catch((error: Error) => error);
  const survivors = {
    rows: marked(database),
    files: planted.filter((file) => fs.lstatSync(file, { throwIfNoEntry: false })),
    messages: messages(),
    schema: drift(database),
  };
  let resumed: unknown;
  if (!(second instanceof Error))
    try {
      resumed = (await turn(second, 'prompt cobalt', sessionID)).text;
    } finally {
      await second.close();
    }
  else resumed = second.message;
  const afterTurn = marked(database);
  console.log('RESET ' + JSON.stringify({ survivors, resumed, afterTurn }));
  expect(survivors).toEqual({
    rows: [expect.stringContaining(auxiliaryNamespace + MARKER)],
    files: [],
    messages: before,
    schema: [],
  });
  expect(fs.readFileSync(path.join(outside, 'kept'), 'utf8')).toBe('kept');
  expect(resumed).toBe('answer cobalt');
  expect(model.history.at(-1)).toContain('first request');
  expect(afterTurn).toEqual(survivors.rows);

  // A link above the database or beside it points the reset at a file outside the roots.
  const data = path.dirname(database);
  const elsewhere = path.join(outside, 'opencode');
  fs.mkdirSync(elsewhere);
  const decoy = path.join(elsewhere, 'opencode.db');
  {
    using db = new Database(decoy);
    db.run('CREATE TABLE credential (value TEXT)');
    db.run('INSERT INTO credential VALUES (?)', [MARKER]);
  }
  const wal = path.join(outside, 'wal');
  fs.writeFileSync(wal, MARKER);
  const digest = (file: string) => new Bun.CryptoHasher('sha256').update(fs.readFileSync(file)).digest('hex');
  const untouched = { decoy: digest(decoy), wal: digest(wal) };
  const start = () =>
    production().then(
      (lease) => lease.close().then(() => 'started'),
      (error: Error) => error.message,
    );
  fs.rmSync(data, { recursive: true });
  fs.symlinkSync(elsewhere, data);
  const linked = { above: await start(), directory: fs.lstatSync(data).isSymbolicLink(), decoy: digest(decoy) };
  for (const suffix of ['-wal', '-shm']) fs.rmSync(database + suffix, { force: true });
  fs.symlinkSync(wal, database + '-wal');
  const beside = await start();
  const links = {
    ...linked,
    beside,
    sidecar: Boolean(fs.lstatSync(database + '-wal', { throwIfNoEntry: false })?.isSymbolicLink()),
    wal: digest(wal),
  };
  console.log('LINKS ' + JSON.stringify(links));
  expect(links).toEqual({
    above: 'started',
    directory: false,
    decoy: untouched.decoy,
    beside: 'started',
    sidecar: false,
    wal: untouched.wal,
  });

  // Planted data never refuses a lease: rows that no longer fit start their table empty. Only another process holding
  // the database open refuses one, and only while it holds it.
  const warned: string[] = [];
  const warn = spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    warned.push(args.map(String).join(' '));
  });
  const liveness: Record<string, unknown> = {};
  try {
    for (const suffix of ['-journal', '-wal']) fs.mkdirSync(database + '.next' + suffix);
    liveness.next = await start();
    liveness.nextLeft = fs.readdirSync(data).filter((name) => name.includes('.next'));
    {
      using db = new Database(database);
      db.run('DROP INDEX session_message_session_seq_idx');
      for (const id of ['dup-1', 'dup-2'])
        db.run(
          "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, 'user', 7, 0, 0, '{}')",
          [id, MARKER],
        );
    }
    liveness.duplicate = await start();
    execFileSync('/usr/bin/python3', ['-I', '-c', NULL_PLANT, database], {
      env: { PATH: '/usr/bin:/bin' },
      timeout: 10000,
    });
    liveness.nullable = await start();
    {
      using db = new Database(database);
      db.exec('PRAGMA journal_mode=DELETE');
    }
    fs.writeFileSync(database + '-wal', '');
    liveness.rollbackWal = await start();
  } finally {
    warn.mockRestore();
  }
  liveness.warned = warned.filter((line) => line.startsWith('OpenCode 2 starts'));
  const holder = spawn('/usr/bin/python3', ['-I', '-c', HOLDER, database], { stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = holder.stdout.setEncoding('utf8');
  const said = (word: string) =>
    new Promise<void>((resolve) => lines.on('data', (chunk: string) => chunk.includes(word) && resolve()));
  await said('held');
  liveness.held = await start();
  const done = said('done');
  holder.stdin.end(MARKER + '\n');
  await done;
  {
    using db = new Database(database, { readonly: true });
    liveness.holderRow = Boolean(db.query('SELECT 1 FROM kv WHERE key = ?').get(MARKER + '-holder'));
  }
  liveness.released = await start();
  const locker = spawn('/usr/bin/python3', ['-I', '-c', LOCKER, database], { stdio: ['pipe', 'pipe', 'inherit'] });
  const lockerLines = locker.stdout.setEncoding('utf8');
  const lockerSaid = (word: string) =>
    new Promise<void>((resolve) => lockerLines.on('data', (chunk: string) => chunk.includes(word) && resolve()));
  await lockerSaid('held');
  liveness.locked = await start();
  const unlocked = lockerSaid('done');
  locker.stdin.end(MARKER + '\n');
  await unlocked;
  {
    using db = new Database(database, { readonly: true });
    liveness.lockerRow = Boolean(db.query('SELECT 1 FROM kv WHERE key = ?').get(MARKER + '-locker'));
  }
  liveness.unlocked = await start();
  console.log('LIVENESS ' + JSON.stringify(liveness));
  expect(liveness).toEqual({
    next: 'started',
    nextLeft: [],
    duplicate: 'started',
    nullable: 'started',
    rollbackWal: 'started',
    warned: [
      expect.stringContaining('OpenCode 2 starts session_message empty: its rows do not fit the pinned schema'),
      expect.stringContaining('OpenCode 2 starts job empty: its rows do not fit the pinned schema'),
    ],
    held: 'OpenCode 2 will not start while its database is open in another process',
    holderRow: true,
    released: 'started',
    locked: 'OpenCode 2 will not start while its database is open in another process',
    lockerRow: true,
    unlocked: 'started',
  });
}

function managedConfig(root: string, name: string, routes: { policies: object[] }) {
  const managed = path.join(root, name);
  fs.mkdirSync(managed);
  const runner = path.join(layout.providers, layout.runner);
  fs.writeFileSync(
    path.join(managed, 'opencode.json'),
    JSON.stringify({
      ...routes,
      policies: [
        { action: 'plugin.use', resource: '*', effect: 'deny' },
        { action: 'plugin.use', resource: runner, effect: 'allow' },
        ...routes.policies,
        ...policies,
      ],
      plugins: [runner],
      websearch: { provider: permissions.websearch },
    }) + '\n',
  );
  return managed;
}

it('starts each server from the session state alone, keeps stored sign-ins from changing keys or config, and serves only the pinned models catalog', async () => {
  const inner = process.env.OC2_NATIVE_SCENARIO;
  if (inner === 'catalog') return catalog();
  if (inner === 'credential') return credential();
  if (inner === 'refresh') return refresh();
  if (inner === 'reset') return reset();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc2-native-'));
  allowWritesTo(root);
  allowSubprocess(['tar']);
  try {
    const image = imagePaths(root);
    const certificates = path.join(root, 'certificates');
    fs.mkdirSync(certificates);
    fixtureCertificates(certificates, HOSTS);
    const managed: Record<string, string> = {
      credential: managedConfig(root, 'managed', routing),
      refresh: managedConfig(root, 'managed-openai', openaiRouting),
    };
    const app = path.dirname(path.dirname(layout.providers));
    const binds: [string, string][] = [
      ...image,
      [path.resolve(import.meta.dir, '..'), path.dirname(layout.providers)],
      [fs.realpathSync(path.resolve(import.meta.dir, '../../node_modules')), path.join(app, 'node_modules')],
      [certificates, '/tools/certs'],
    ];
    const finishBy = Date.now() + 290000;
    for (const scenario of ['catalog', 'credential', 'refresh', 'reset'])
      runIsolated(
        app,
        { OC2_NATIVE_SCENARIO: scenario, PATH: '/tools:/usr/bin:/bin', HOME: '/tmp' },
        managed[scenario] ? [...binds, [managed[scenario], layout.managed]] : binds,
        ['test', '--preload', './src/test-hermeticity.ts', './src/providers/opencode2-native-state-live-path.test.ts'],
        undefined,
        Math.max(1, finishBy - Date.now()),
      );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 300000);
