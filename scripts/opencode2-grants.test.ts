import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';
import { beforeAll, expect, it } from 'vitest';

import { CONTAINER_PLUGINS_DIR } from '../src/container-config.js';
import { closeDb, createAgentGroup, initDb, runMigrations } from '../src/db/index.js';
import { allowSubprocess, enforceHermeticity } from '../src/test-hermeticity.js';

enforceHermeticity();

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'opencode2-grants.ts');
const TSX = path.join(REPO_ROOT, 'node_modules', '.bin', 'tsx');
const MARKER = 'oc2-leak-marker';
// A parse error quotes only part of its input, so absence is checked on a prefix.
const LEAK = MARKER.slice(0, 8);
const USAGE =
  'opencode2-grants: invalid arguments\n' +
  'Usage: opencode2-grants.ts --group <id|folder> --root <install root> --tools <file>\n';
const SUPPRESSED = /opencode2-grants: [1-9]\d* host diagnostic write\(s\) suppressed\n$/;
const root = uniqueTmpRoot('oc2-grants-cli');
const tools = (name: string) => path.join(root, name);

function writeGroup(folder: string, containerJson: string) {
  fs.mkdirSync(path.join(root, 'groups', folder), { recursive: true });
  fs.writeFileSync(path.join(root, 'groups', folder, 'container.json'), containerJson);
}

function run(args: string[], tmp = path.join(root, 'tmp')) {
  const result = spawnSync(TSX, [SCRIPT, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 60_000,
    env: { PATH: process.env.PATH, HOME: root, TMPDIR: tmp },
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    fixed: result.stderr.replace(SUPPRESSED, ''),
  };
}

beforeAll(async () => {
  allowSubprocess(['tsx']);
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  fs.mkdirSync(path.join(root, 'tmp'));
  fs.mkdirSync(path.join(root, MARKER + '-no-db'));
  const migrated = new Database(path.join(root, 'data', 'v2.db'));
  runMigrations(migrated);
  migrated.close();
  await initDb(path.join(root, 'data', 'v2.db'), { role: 'test' });
  for (const folder of ['ok', 'sse', 'malformed'])
    await createAgentGroup({
      id: 'ag-' + folder,
      name: folder,
      folder,
      agent_provider: null,
      created_at: new Date().toISOString(),
    });
  await closeDb();

  const layout = path.join('container', 'agent-runner', 'src', 'providers', 'opencode2-layout.json');
  fs.mkdirSync(path.dirname(path.join(root, layout)), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, layout), path.join(root, layout));
  const plugin = path.join(root, 'groups', 'ok', 'plugins', 'catalog');
  fs.mkdirSync(plugin, { recursive: true });
  fs.writeFileSync(path.join(plugin, 'run'), 'reviewed', { mode: 0o755 });
  writeGroup(
    'ok',
    JSON.stringify({
      mcpServers: {
        catalog: { command: CONTAINER_PLUGINS_DIR + '/catalog/run', args: ['--stdio'] },
        clean: { type: 'http', url: 'https://clean.example.invalid/mcp' },
        remote: {
          type: 'http',
          url: `https://${MARKER}:${MARKER}@${MARKER}.example.invalid/${MARKER}/mcp?workspace=${MARKER}#${MARKER}`,
          headers: { 'x-request-id': MARKER, [`x ${MARKER}`]: MARKER },
        },
        other: { type: 'http', url: `${MARKER}://${MARKER}/mcp` },
        local: {
          command: `/opt/${MARKER}/${MARKER}`,
          args: [`--token=${MARKER}`, MARKER],
          env: { REGION: MARKER, [MARKER]: MARKER },
        },
        rooted: { command: `./${MARKER}`, pluginRoot: `${CONTAINER_PLUGINS_DIR}/${MARKER}`, cwd: `./${MARKER}` },
        [`srv.${MARKER}`]: { command: CONTAINER_PLUGINS_DIR + '/catalog/run', cwd: `./${MARKER}` },
        scalar: `postgres://reader:${MARKER}@example.invalid/app`,
        empty: null,
      },
    }),
  );
  writeGroup(
    'sse',
    JSON.stringify({ mcpServers: { [`sse.${MARKER}`]: { type: 'sse', url: 'https://sse.example.invalid/' } } }),
  );
  writeGroup('malformed', MARKER);
  fs.writeFileSync(
    tools('reviewed.json'),
    JSON.stringify({ nanoclaw: ['send_message'], servers: { catalog: ['inspect'], clean: ['read'] } }),
  );
  fs.writeFileSync(tools('unparseable.json'), MARKER);
  fs.writeFileSync(tools('outside-schema.json'), JSON.stringify({ nanoclaw: [], servers: {}, [MARKER]: [] }));
  fs.writeFileSync(tools('unknown-server.json'), JSON.stringify({ nanoclaw: [], servers: { [MARKER]: ['read'] } }));
});

it('prints the proposal from fields alone, and only a count of the host lines it dropped', { timeout: 120_000 }, () => {
  const result = run(['--group', 'ok', '--root', root, '--tools', tools('reviewed.json')]);
  expect(result.stdout + result.stderr).not.toContain(LEAK);
  expect(result.status).toBe(0);
  expect(result.stderr).toMatch(SUPPRESSED);
  expect(result.fixed).toBe('');
  const proposal = JSON.parse(result.stdout);
  expect(proposal.group).toBe('ag-ok');
  expect(Object.keys(proposal.entry.servers)).toEqual(['catalog', 'clean']);
  expect(proposal.servers.remote).toEqual({
    scheme: 'https',
    headerKeys: ['x-request-id', 'omitted (invalid name)'],
    sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
  });
  expect(proposal.servers.other).toEqual({ headerKeys: [], sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(proposal.servers.local).toEqual({
    argCount: 2,
    envKeys: ['REGION', 'omitted (invalid name)'],
    sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
  });
  expect(proposal.refused).toContainEqual({
    server: 'omitted (invalid name) 1',
    reason: 'Invalid server definition or tool grant',
  });
});

function tree(dir: string): Record<string, string> {
  return Object.fromEntries(
    fs
      .readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((rel) => fs.lstatSync(path.join(dir, rel)).isFile())
      .map((rel) => [rel, fs.readFileSync(path.join(dir, rel)).toString('base64')]),
  );
}

it('leaves the install tree as it was, apart from the database sidecars', { timeout: 120_000 }, () => {
  const sidecars = ['data/v2.db-wal', 'data/v2.db-shm'];
  const tmp = fs.mkdtempSync(path.join(root, 'run-tmp-'));
  const before = tree(root);
  const result = run(['--group', 'ok', '--root', root, '--tools', tools('reviewed.json')], tmp);
  expect(result.status).toBe(0);
  const after = tree(root);
  const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
    (rel) => before[rel] !== after[rel] && !sidecars.includes(rel) && !rel.startsWith(path.basename(tmp) + path.sep),
  );
  expect(changed).toEqual([]);
  // tsx keeps its own IPC directory under TMPDIR; the script adds nothing there.
  expect(fs.readdirSync(tmp).filter((name) => !name.startsWith('tsx-'))).toEqual([]);
});

it.each([
  ['an unknown flag', [`--${MARKER}`, MARKER], 2, USAGE],
  ['a missing flag', ['--group', 'ok', '--root', root], 2, USAGE],
  [
    'a reviewed tools file that does not exist',
    ['--group', 'ok', '--root', root, '--tools', tools(MARKER)],
    1,
    'opencode2-grants: failed while reading the reviewed tools (Error)\n',
  ],
  [
    'an install root that does not exist',
    ['--group', 'ok', '--root', tools(MARKER), '--tools', tools('reviewed.json')],
    1,
    'opencode2-grants: failed while opening the install root (Error)\n',
  ],
  [
    'an install root without a central DB',
    ['--group', 'ok', '--root', tools(MARKER + '-no-db'), '--tools', tools('reviewed.json')],
    1,
    'opencode2-grants: failed while opening the central DB (Error)\n',
  ],
  [
    'a reviewed tools file that is not JSON',
    ['--group', 'ok', '--root', root, '--tools', tools('unparseable.json')],
    1,
    'opencode2-grants: failed while reading the reviewed tools (SyntaxError)\n',
  ],
  [
    'a reviewed tools file outside its schema',
    ['--group', 'ok', '--root', root, '--tools', tools('outside-schema.json')],
    1,
    'opencode2-grants: failed while reading the reviewed tools (ZodError)\n',
  ],
  [
    'a group that does not exist',
    ['--group', MARKER, '--root', root, '--tools', tools('reviewed.json')],
    1,
    'opencode2-grants: no agent group has that id or folder\n',
  ],
  [
    'a definition host validation rejects',
    ['--group', 'sse', '--root', root, '--tools', tools('reviewed.json')],
    1,
    'opencode2-grants: failed while reading container.json (Error)\n',
  ],
  [
    'a container.json that is not JSON',
    ['--group', 'malformed', '--root', root, '--tools', tools('reviewed.json')],
    1,
    'opencode2-grants: failed while reading container.json (SyntaxError)\n',
  ],
  [
    'reviewed tools naming a server outside the map',
    ['--group', 'ok', '--root', root, '--tools', tools('unknown-server.json')],
    1,
    'opencode2-grants: failed while building the proposal (Error)\n',
  ],
])('fails with one fixed line for %s', { timeout: 120_000 }, (_label, args, status, stderr) => {
  const result = run(args);
  expect(result.stdout + result.stderr).not.toContain(LEAK);
  expect({ status: result.status, stdout: result.stdout, stderr: result.fixed }).toEqual({
    status,
    stdout: '',
    stderr,
  });
});
