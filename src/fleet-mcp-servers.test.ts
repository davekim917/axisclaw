import fs from 'fs';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const dirs = vi.hoisted(() => {
  const root = uniqueTmpRoot('fleet-mcp-servers');
  return { TEST_ROOT: root, DATA_DIR: `${root}/data` };
});

vi.mock('./config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./config.js')>()),
  DATA_DIR: dirs.DATA_DIR,
}));

import { DEFAULT_FLEET_MCP_SERVERS } from './fleet-mcp-default-servers.js';
import {
  RETIRED_MCP_SERVER_NAMES,
  FLEET_MCP_SERVERS_PATH,
  effectiveMcpServers,
  readFleetMcpServers,
  updateFleetMcpServers,
} from './fleet-mcp-servers.js';
import { PLUGIN_SCOPES_POLICY_PATH } from './plugin-scopes.js';

// The public export seeds no fleet MCP servers; src/fleet-mcp-default-servers.test.ts keeps the seed non-empty here.
const itSeeded = it.skipIf(Object.keys(DEFAULT_FLEET_MCP_SERVERS).length === 0);

beforeEach(() => {
  fs.mkdirSync(dirs.DATA_DIR, { recursive: true });
  fs.rmSync(FLEET_MCP_SERVERS_PATH, { force: true });
  // os.homedir() reads $HOME first, so no case sees the plugins installed on this host.
  vi.stubEnv('HOME', dirs.TEST_ROOT);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dirs.TEST_ROOT, { recursive: true, force: true });
});

describe('the shipped fleet defaults', () => {
  it('describe every entry and reach only HTTPS remotes', () => {
    for (const [name, server] of Object.entries(DEFAULT_FLEET_MCP_SERVERS)) {
      expect(name).toMatch(/^[a-z0-9-]+$/);
      // Without a description the agent gets the generic transport line, which
      // for a shipped default is a regression in what the fleet is told it has.
      expect(server.description, `${name} description`).toBeTruthy();
      expect(server.displayName, `${name} displayName`).toBeTruthy();
      if (server.type === 'http' || server.type === 'sse') {
        expect(new URL(server.url).protocol, `${name} url`).toBe('https:');
      } else {
        expect(server.command, `${name} command`).toBeTruthy();
      }
    }
  });

  it('apply when no file has been written yet', () => {
    expect(fs.existsSync(FLEET_MCP_SERVERS_PATH)).toBe(false);
    expect(readFleetMcpServers()).toEqual(DEFAULT_FLEET_MCP_SERVERS);
  });
});

describe('the fleet file', () => {
  itSeeded('replaces the defaults once written, and survives a round trip', () => {
    updateFleetMcpServers((servers) => {
      delete servers.pocket;
      servers.acme = { type: 'http', url: 'https://mcp.acme.test/mcp', description: 'Acme things.' };
    });

    const read = readFleetMcpServers();
    expect(read.pocket).toBeUndefined();
    expect(read.acme).toMatchObject({ type: 'http', url: 'https://mcp.acme.test/mcp' });
    expect(read.exa).toBeDefined();
    expect(JSON.parse(fs.readFileSync(FLEET_MCP_SERVERS_PATH, 'utf-8')).version).toBe(1);
  });

  it('refuses a malformed file rather than silently dropping every group’s tools', () => {
    fs.writeFileSync(FLEET_MCP_SERVERS_PATH, '{"version":2,"mcpServers":{}}');
    expect(() => readFleetMcpServers()).toThrow(/version must be 1/);

    fs.writeFileSync(FLEET_MCP_SERVERS_PATH, 'not json');
    expect(() => readFleetMcpServers()).toThrow(/JSON parse failed/);

    fs.writeFileSync(FLEET_MCP_SERVERS_PATH, '{"version":1,"mcpServers":[]}');
    expect(() => readFleetMcpServers()).toThrow(/mcpServers must be an object/);
  });

  it('refuses the deprecated SSE transport, like the per-group file does', () => {
    fs.writeFileSync(
      FLEET_MCP_SERVERS_PATH,
      JSON.stringify({ version: 1, mcpServers: { legacy: { type: 'sse', url: 'https://x.test/sse' } } }),
    );
    expect(() => readFleetMcpServers()).toThrow(/SSE/);
  });
});

describe('entry validation', () => {
  const write = (servers: Record<string, unknown>): void =>
    fs.writeFileSync(FLEET_MCP_SERVERS_PATH, JSON.stringify({ version: 1, mcpServers: servers }));

  it('refuses a null entry rather than crashing the capability snapshot', () => {
    write({ oops: null });
    expect(() => readFleetMcpServers()).toThrow(/must be an object/);
  });

  it('refuses an entry with neither url nor command, and one with both', () => {
    write({ half: { type: 'http' } });
    expect(() => readFleetMcpServers()).toThrow(/exactly one of url/);

    write({ both: { url: 'https://x.test/mcp', command: 'bun' } });
    expect(() => readFleetMcpServers()).toThrow(/exactly one of url/);
  });

  it('refuses a cleartext or malformed url', () => {
    write({ plain: { type: 'http', url: 'http://mcp.example.test/mcp' } });
    expect(() => readFleetMcpServers()).toThrow(/must use HTTPS/);

    write({ broken: { type: 'http', url: 'not-a-url' } });
    expect(() => readFleetMcpServers()).toThrow(/not a valid URL/);

    // Loopback over plain HTTP is allowed, exactly as the per-group intake
    // allows it — the gateway never sees that request.
    write({ local: { type: 'http', url: 'http://127.0.0.1:8080/mcp' } });
    expect(readFleetMcpServers().local).toBeDefined();
  });

  it('refuses a reserved or malformed server name', () => {
    write({ nanoclaw: { type: 'http', url: 'https://x.test/mcp' } });
    expect(() => readFleetMcpServers()).toThrow(/reserved/);

    write({ 'bad name': { type: 'http', url: 'https://x.test/mcp' } });
    expect(() => readFleetMcpServers()).toThrow(/letters, digits/);
  });

  it('refuses every wrong field shape, not just the transport', () => {
    // A string `args` clears `args.length > 0` and then throws on `.map` while
    // Codex writes its TOML
    // (container/agent-runner/src/providers/codex-app-server.ts:806-807) — in
    // every group, since a fleet entry is inherited fleet-wide.
    write({ srv: { command: 'bun', args: '--serve' } });
    expect(() => readFleetMcpServers()).toThrow(/args must be an array of strings/);

    write({ srv: { command: 'bun', env: { OK: 1 } } });
    expect(() => readFleetMcpServers()).toThrow(/env must be an object with string values/);

    write({ srv: { command: 'bun', env: { 'not an env name': 'x' } } });
    expect(() => readFleetMcpServers()).toThrow(/is not a valid env name/);

    write({ srv: { type: 'http', url: 'https://x.test/mcp', headers: { 'Bad Header': 'x' } } });
    expect(() => readFleetMcpServers()).toThrow(/is not a valid headers name/);

    write({ srv: { type: 'http', url: 'https://x.test/mcp', description: 42 } });
    expect(() => readFleetMcpServers()).toThrow(/description must be a string/);

    write({ srv: { type: 'http', url: 'https://x.test/mcp', displayName: '  ' } });
    expect(() => readFleetMcpServers()).toThrow(/displayName must be a non-empty string/);

    // A field that belongs to per-group plugin provenance, which a fleet-wide
    // entry has no way to mean.
    write({ srv: { command: 'bun', pluginRoot: '/workspace/agent/plugins/x' } });
    expect(() => readFleetMcpServers()).toThrow(/unsupported field/);

    write({ srv: { type: 'http', url: 'https://x.test/mcp', env: { A: 'b' } } });
    expect(() => readFleetMcpServers()).toThrow(/unsupported field/);
  });

  it('refuses a retired name the runner would delete anyway', () => {
    write({ 'slack-user-token': { type: 'http', url: 'https://slack.test/mcp' } });
    expect(() => readFleetMcpServers()).toThrow(/retired/);
    expect(() =>
      updateFleetMcpServers((s) => (s['slack-user-token'] = { type: 'http', url: 'https://x.test/mcp' })),
    ).toThrow(/retired/);
  });

  it('holds the same retired set as the runner', () => {
    // Two copies of one fact across the host/container boundary (no shared
    // modules). This fails the moment they disagree.
    const source = fs.readFileSync('container/agent-runner/src/retired-mcp-servers.ts', 'utf-8');
    const literal = source.match(/RETIRED_MCP_SERVER_NAMES[^=]*=\s*new Set\(\[([^\]]*)\]\)/);
    expect(literal, 'runner retired-set literal').not.toBeNull();
    const runnerNames = [...literal![1].matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
    expect([...RETIRED_MCP_SERVER_NAMES].sort()).toEqual(runnerNames);
  });
});

describe('effectiveMcpServers', () => {
  it('gives a group every fleet default it has not opted out of', () => {
    const servers = effectiveMcpServers({ mcpServers: {} });
    for (const name of Object.keys(DEFAULT_FLEET_MCP_SERVERS)) expect(servers[name]).toBeDefined();
  });

  it('lets the group’s own entry win over the fleet entry of the same name', () => {
    const own = { type: 'http' as const, url: 'https://own.example.com/mcp', description: 'mine' };
    expect(effectiveMcpServers({ mcpServers: { exa: own } }).exa).toBe(own);
  });

  itSeeded('drops a fleet entry the group excludes, and keeps one it declares itself', () => {
    const excludedOnly = effectiveMcpServers({ mcpServers: {}, excludeMcpServers: ['pocket', 'granola'] });
    expect(excludedOnly.pocket).toBeUndefined();
    expect(excludedOnly.granola).toBeUndefined();
    expect(excludedOnly.exa).toBeDefined();

    // Excluding a name the group ALSO declares itself is not a way to lose it:
    // the exclusion only ever withholds the inherited entry.
    const declared = effectiveMcpServers({
      mcpServers: { pocket: { type: 'http', url: 'https://public.heypocketai.com/mcp' } },
      excludeMcpServers: ['pocket'],
    });
    expect(declared.pocket).toBeDefined();
  });

  itSeeded('layers the workgroup between the group and the fleet, and no exclusion withholds a workgroup entry', () => {
    const own = { type: 'http' as const, url: 'https://own.example.com/mcp' };
    const shared = { type: 'http' as const, url: 'https://shared.example.com/mcp' };
    const servers = effectiveMcpServers(
      { mcpServers: { estuary: own }, excludeMcpServers: ['pocket', 'dropbox'] },
      { mcpServers: { estuary: shared, dropbox: shared, pocket: shared }, excludeMcpServers: ['estuary'] },
    );
    expect(servers.estuary).toBe(own);
    expect(servers.dropbox).toEqual(shared);
    // The workgroup's `pocket` replaces the fleet default, so the exclusion that withholds the fleet one cannot reach it.
    expect(servers.pocket).toEqual(shared);
    expect(servers.exa).toBeDefined();
  });

  itSeeded(
    "withholds a fleet entry the workgroup opts out of from a member that does not, but not the member's own",
    () => {
      const own = { type: 'http' as const, url: 'https://own.example.com/mcp' };
      const workgroup = { mcpServers: {}, excludeMcpServers: ['exa', 'pocket'] };
      const member = effectiveMcpServers({ mcpServers: { pocket: own } }, workgroup);
      expect(member.exa).toBeUndefined();
      expect(member.pocket).toBe(own);
      expect(member.granola).toBeDefined();
    },
  );

  describe('with plugins that declare servers', () => {
    const declare = (plugin: string, contents: string) => {
      const dir = path.join(dirs.TEST_ROOT, 'plugins', plugin);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, '.mcp.json'), contents);
    };
    const remote = (url: string) => ({ type: 'http' as const, url });
    const glossary = remote('https://glossary.example.com/mcp');

    beforeEach(() => declare('word-tools', JSON.stringify({ mcpServers: { glossary } })));

    it('lists a plugin server only where no group, workgroup or fleet entry has its name', () => {
      expect(effectiveMcpServers(undefined).glossary).toEqual(glossary);

      const fleet = remote('https://fleet.example.com/mcp');
      const shared = remote('https://shared.example.com/mcp');
      const own = remote('https://own.example.com/mcp');
      updateFleetMcpServers((servers) => {
        servers.glossary = fleet;
      });
      expect(effectiveMcpServers({}).glossary).toEqual(fleet);
      expect(effectiveMcpServers({}, { mcpServers: { glossary: shared } }).glossary).toEqual(shared);
      expect(effectiveMcpServers({ mcpServers: { glossary: own } }).glossary).toEqual(own);
    });

    it('leaves a local server, one with headers and one with a variable to the plugin loader', () => {
      declare(
        'mixed-tools',
        JSON.stringify({
          mcpServers: {
            local: { command: 'node', args: ['server.js'] },
            keyed: { ...remote('https://keyed.example.com/mcp'), headers: { 'X-Key': '${KEY}' } },
            variable: remote('https://variable.example.com/${TEAM}/mcp'),
            open: remote('https://open.example.com/mcp'),
          },
        }),
      );
      const servers = effectiveMcpServers({});
      expect(servers.open).toEqual({ type: 'http', url: 'https://open.example.com/mcp' });
      expect(servers.local).toBeUndefined();
      expect(servers.keyed).toBeUndefined();
      expect(servers.variable).toBeUndefined();
    });

    it('withholds the server of a plugin that is excluded, scoped or denied, and one excluded by name', () => {
      expect(effectiveMcpServers({ excludePlugins: ['word-tools'] }).glossary).toBeUndefined();
      expect(effectiveMcpServers({}, { excludePlugins: ['word-tools'] }).glossary).toBeUndefined();
      expect(effectiveMcpServers({ excludeMcpServers: ['glossary'] }).glossary).toBeUndefined();

      fs.writeFileSync(
        PLUGIN_SCOPES_POLICY_PATH,
        JSON.stringify({ version: 1, plugins: { 'word-tools': ['team-a'] } }),
      );
      expect(effectiveMcpServers({}).glossary).toBeUndefined();

      fs.rmSync(PLUGIN_SCOPES_POLICY_PATH);
      expect(effectiveMcpServers({}).glossary).toEqual(glossary);
      const marker = path.join(dirs.TEST_ROOT, 'plugins', 'word-tools', '.nanoclaw-plugin.json');
      fs.writeFileSync(marker, JSON.stringify({ denySiblings: ['codex'] }));
      expect(effectiveMcpServers({}).glossary).toBeUndefined();
    });

    it.each([
      ['is not JSON', '{'],
      [
        'declares a server over plain HTTP',
        JSON.stringify({ mcpServers: { bad: remote('http://bad.example.com/mcp') } }),
      ],
      [
        'declares a URL with a line break',
        JSON.stringify({ mcpServers: { bad: remote('https://bad.example.com/mcp\n') } }),
      ],
      [
        'puts user info in a URL',
        JSON.stringify({ mcpServers: { bad: remote('https://reader:fixture-secret-userinfo@example.invalid/mcp') } }),
      ],
      [
        'puts a token in a query',
        JSON.stringify({ mcpServers: { bad: remote('https://bad.example.com/mcp?access_token=abc') } }),
      ],
      ['lists its servers in an array', JSON.stringify({ mcpServers: [remote('https://bad.example.com/mcp')] })],
    ])('keeps every other server when one plugin file %s', (_case, contents) => {
      const inherited = Object.keys(effectiveMcpServers({}));
      declare('broken-tools', contents);
      const servers = effectiveMcpServers({});
      expect(servers.glossary).toEqual(glossary);
      expect(Object.keys(servers)).toEqual(inherited);
    });
  });

  it('handles a group with no container config at all', () => {
    expect(Object.keys(effectiveMcpServers(undefined)).sort()).toEqual(Object.keys(DEFAULT_FLEET_MCP_SERVERS).sort());
  });
});
