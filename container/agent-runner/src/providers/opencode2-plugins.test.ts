import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { setCapabilitiesPathForTest } from '../approved-run-hint.js';
import { _setCentralDbForTest } from '../central-db.js';
import { openCode2HostLaunch } from './opencode2-host.js';
import { OpenCode2StartupFailure } from './opencode2-lease.js';
import { openCode2Opener } from './opencode2-opener.js';
import { openCode2Plugins } from './opencode2-plugins.js';
import plugin from './opencode2-runner/index.js';
import { requireGatewayKey, shapeHttpRequest } from './opencode2-runner/requests.js';

const cwd = '/work/fixture';
const plan = openCode2Plugins('/trusted', true);
const active = plan.plugins.map((path, index) => ({
  id: ['nanoclaw-runner', 'comment-rule', 'nanoclaw-guard'][index],
  source: { type: 'local', path },
  state: { status: 'active' },
  features: { server: true },
}));
const [runner, comment, guard] = active;
const builtin = { ...runner, id: 'standard', source: { type: 'builtin' } };
const inventory = (data: unknown[], directory = cwd) => ({ location: { directory }, data });
const client = (rows: unknown[], directory = cwd) => ({ plugin: { list: async () => inventory(rows, directory) } });

let central: Database;
beforeEach(() => {
  central = new Database(':memory:');
  central.run('CREATE TABLE denied_models (provider TEXT, slug TEXT, reason TEXT)');
  _setCentralDbForTest(central);
});
afterEach(() => {
  _setCentralDbForTest(null);
  central.close();
});

describe('OpenCode 2 activation', () => {
  it('replaces inherited helper search paths before launch', () => {
    const policy = JSON.stringify({ plugins: openCode2Plugins('/workspace/plugins/bootstrap', false).plugins });
    const read = spyOn(fs, 'readFileSync').mockReturnValueOnce(policy);
    try {
      const launch = openCode2HostLaunch({
        PATH: '/tmp/bin:.:/workspace/agent/bin',
        NANOCLAW_OPENCODE2_MCP_TOOLS: '{}',
        NANOCLAW_OPENCODE2_POLICY_SHA256: createHash('sha256').update(policy).update('{}').digest('hex'),
      });
      expect(launch.env.PATH).toBe('/usr/local/bin:/usr/bin:/bin');
    } finally {
      read.mockRestore();
    }
  });

  it('refuses a models catalog other than the pinned one before the lease starts the server', async () => {
    const read = spyOn(fs, 'readFileSync').mockReturnValueOnce(Buffer.from('{}'));
    try {
      const launch = { env: {}, plugins: openCode2Plugins('/trusted', false), gatewayHosts: [] };
      const failure = await openCode2Opener()(launch, cwd, AbortSignal.timeout(1000)).then(
        () => undefined,
        (error: unknown) => error,
      );
      // Nothing started, so the pool can count this lease as reaped.
      expect(failure).toBeInstanceOf(OpenCode2StartupFailure);
      expect((failure as OpenCode2StartupFailure).isReaped()).toBe(true);
      expect((failure as Error).message).toBe(
        'OpenCode 2 models catalog /usr/local/share/opencode2/models.json does not match its pinned digest',
      );
    } finally {
      read.mockRestore();
    }
  });

  it('refuses a matching policy digest from a different plugin layout before launch', () => {
    const policy = JSON.stringify({ plugins: ['/another/runner'] });
    const read = spyOn(fs, 'readFileSync').mockReturnValueOnce(policy);
    try {
      expect(() =>
        openCode2HostLaunch({
          NANOCLAW_OPENCODE2_MCP_TOOLS: '{}',
          NANOCLAW_OPENCODE2_POLICY_SHA256: createHash('sha256').update(policy).update('{}').digest('hex'),
        }),
      ).toThrow('plugin paths disagree');
    } finally {
      read.mockRestore();
    }
  });

  it('requires only the configured plugins and verifies order among external registrations', async () => {
    expect(plugin.id).toBe(runner.id);
    await plan.verify(client([builtin, ...active, builtin]), cwd);
    await openCode2Plugins('/trusted', false).verify(client([runner, guard]), cwd);
    await expect(plan.verify(client(active, '/other'), cwd)).rejects.toThrow('location');
  });

  it('rejects a valid inventory that arrives after cancellation', async () => {
    const controller = new AbortController();
    const source = {
      plugin: {
        list: async () => {
          controller.abort();
          return inventory(active);
        },
      },
    };
    await expect(plan.verify(source, cwd, controller.signal)).rejects.toThrow('plugin admission');
  });

  it('waits only on an empty cold snapshot and never reuses a previous admission', async () => {
    const snapshots = [[], active, [comment, guard]];
    const source = { plugin: { list: async () => inventory(snapshots.shift()!) } };
    await plan.verify(source, cwd);
    await expect(plan.verify(source, cwd)).rejects.toThrow('nanoclaw-runner');
    await expect(plan.verify(client([]), cwd, AbortSignal.timeout(50))).rejects.toThrow('plugin admission');
    for (const malformed of [{ ...guard, source: undefined }, { ...guard, features: undefined }, null]) {
      await expect(plan.verify(client([runner, comment, malformed]), cwd)).rejects.toThrow(
        'Malformed OpenCode 2 plugin inventory',
      );
    }
  });

  for (const [scenario, rows] of Object.entries({
    'missing runner': [comment, guard],
    'missing feedback': [runner, guard],
    'missing guard': [runner, comment],
    'wildcard removal': [builtin],
    'wrong order': [runner, guard, comment],
    'duplicate after active': [...active, { ...guard, state: { status: 'failed' } }],
    'project displacement': [runner, comment, { ...guard, source: { type: 'local', path: '/work/other' } }],
    'wrong source kind': [runner, comment, { ...guard, source: { ...guard.source, type: 'package' } }],
    'failed revision': [runner, comment, { ...guard, state: { status: 'failed' } }],
    'gui-only': [runner, comment, { ...guard, features: { gui: true } }],
    'malformed source': [...active, { source: { type: 'local' }, state: { status: 'failed' } }],
    'later hook': [...active, { ...guard, id: 'extra' }],
    'spoofed builtin': [...active, { ...builtin, id: guard.id }],
  })) {
    it(`refuses ${scenario} both initially and on reload`, async () => {
      const source = client(rows);
      await expect(plan.verify(source, cwd)).rejects.toThrow();
      await plan.verify(client(active), cwd);
      await expect(plan.verify(source, cwd)).rejects.toThrow();
    });
  }
});

type Handler = (event: unknown) => void | Promise<void>;

async function setup() {
  const hooks = new Map<string, Handler>();
  const hook = async (name: string, fn: Handler) => {
    hooks.set(name, fn);
  };
  const mcp = { transform: (fn: Handler) => hook('servers', fn) };
  await plugin.setup({
    session: { hook },
    shell: { hook },
    tool: { hook, transform: (fn: Handler) => hook('tools', fn) },
    mcp,
    integration: { transform: (fn: Handler) => hook('integrations', fn) },
  } as Parameters<typeof plugin.setup>[0]);
  return async <T>(name: string, event: T) => {
    const fn = hooks.get(name);
    if (!fn) throw new Error('Unregistered hook: ' + name);
    await fn(event);
    return event;
  };
}

const fileEnv = 'NANOCLAW_OPENCODE2_SYSTEM_INSTRUCTIONS_FILE';
const proxyEnv = 'NANOCLAW_OPENCODE2_SUBPROCESS_PROXY_ENV';
const managed = 'NANOCLAW_HOST_DATA_DIR';
let root: string;
const saved = new Map([fileEnv, proxyEnv, managed, 'OPENCODE_DB'].map((key) => [key, process.env[key]] as const));

describe('OpenCode 2 runner hooks', () => {
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-hooks-'));
    process.env[fileEnv] = '';
    process.env[managed] = root;
    delete process.env[proxyEnv];
  });
  afterEach(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    setCapabilitiesPathForTest(null);
    fs.rmSync(root, { force: true, recursive: true });
  });

  it('captures a fast child notification before the native tool returns and forgets it on reuse', async () => {
    const file = path.join(root, 'fast.db');
    process.env.OPENCODE_DB = file;
    using db = new Database(file);
    db.exec(`CREATE TABLE job(notification_id TEXT,id TEXT,session_id TEXT,child_session_id TEXT,kind TEXT,status TEXT);
      CREATE TABLE session_message(id TEXT,session_id TEXT,type TEXT,seq INTEGER);
      CREATE TABLE session_inbox(id TEXT,session_id TEXT,type TEXT,enqueued_seq INTEGER)`);
    const fire = await setup();
    const tool = {
      async execute(id: string, _context: { sessionID: string; messageID: string }) {
        await fire('prompt', { sessionID: 'leaf', messageID: id });
        db.prepare("INSERT INTO session_message VALUES(?,'leaf','user',1)").run(id);
        db.prepare("INSERT INTO job VALUES(?,'leaf','parent','leaf','subagent','running')").run('notice-' + id);
        await fire('experimental.model.resolve', { sessionID: 'leaf', kind: 'primary' });
        db.exec("UPDATE job SET status='completed'; DELETE FROM job; DELETE FROM session_message");
        return { metadata: { sessionID: 'leaf' } };
      },
    };
    await fire('tools', {
      update(_name: string, apply: (definition: typeof tool) => void) {
        apply(tool);
      },
    });
    for (const id of ['one', 'two']) {
      const result = await tool.execute(id, { sessionID: 'parent', messageID: 'step-' + id });
      expect(result.metadata).toMatchObject({ nanoclawPrompt: id, nanoclawWake: 'notice-' + id });
    }
  });

  it('captures only the opening prompt of one running subagent job without waiting on SQLite', async () => {
    const file = path.join(root, 'provider.db');
    process.env.OPENCODE_DB = file;
    using db = new Database(file);
    db.exec(`CREATE TABLE job(notification_id TEXT,id TEXT,session_id TEXT,child_session_id TEXT,kind TEXT,status TEXT);
      CREATE TABLE session_message(id TEXT,session_id TEXT,type TEXT,seq INTEGER);
      CREATE TABLE session_inbox(id TEXT,session_id TEXT,type TEXT,enqueued_seq INTEGER);
      INSERT INTO job VALUES('notice','leaf','parent','leaf','subagent','running');
      INSERT INTO session_inbox VALUES('first','leaf','user',1)`);
    const fire = await setup();
    const tool = {
      async execute(id: string, _context: { sessionID: string; messageID: string }) {
        await fire('prompt', { sessionID: 'leaf', messageID: id });
        return { metadata: { sessionID: 'leaf' } };
      },
    };
    await fire('tools', {
      update(_name: string, apply: (definition: typeof tool) => void) {
        apply(tool);
      },
    });
    const call = async (id: string) => (await tool.execute(id, { sessionID: 'parent', messageID: 'step' })).metadata;
    expect(await call('first')).toMatchObject({ nanoclawWake: 'notice' });
    db.exec(`INSERT INTO session_message SELECT * FROM session_inbox;
      DELETE FROM session_inbox; INSERT INTO session_inbox VALUES('steer','leaf','user',2)`);
    expect(await call('first')).toMatchObject({ nanoclawWake: 'notice' });
    expect(await call('steer')).not.toHaveProperty('nanoclawWake');
    db.exec("INSERT INTO job VALUES('another','leaf','parent','leaf','subagent','running')");
    expect(await call('first')).not.toHaveProperty('nanoclawWake');
    db.exec("UPDATE job SET status='completed'");
    expect(await call('first')).not.toHaveProperty('nanoclawWake');
    using warn = spyOn(console, 'warn').mockImplementation(() => {});
    db.exec('BEGIN EXCLUSIVE');
    try {
      expect(await call('first')).toEqual({ sessionID: 'leaf', nanoclawPrompt: 'first' });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('notification'), expect.any(Error));
    } finally {
      db.exec('ROLLBACK');
    }
  });

  it('keeps concurrent subagent calls separate and omits ambiguous prompt links', async () => {
    const fire = await setup();
    const gate = Promise.withResolvers<void>();
    const prompt = (id: string) => ({ sessionID: 'leaf', messageID: id, metadata: { keep: true } });
    const tool = {
      async execute(input: string, _context: { messageID: string; codemode?: boolean }) {
        if (input === 'first') await gate.promise;
        const request = await fire('prompt', prompt(input));
        if (input === 'second') gate.resolve();
        if (input === 'multiple') await fire('prompt', prompt('more'));
        if (input === 'outer') {
          await tool.execute('nested', { messageID: 'nested', codemode: true });
          await fire('prompt', { sessionID: 'other', messageID: 'another' });
        }
        return { request, metadata: { sessionID: input === 'different' ? 'other' : 'leaf' } };
      },
    };
    await fire('tools', {
      update(name: string, apply: (definition: typeof tool) => void) {
        expect(name).toBe('subagent');
        apply(tool);
      },
    });
    const results = await Promise.all(['first', 'second'].map((id) => tool.execute(id, { messageID: 'step-' + id })));
    for (const [index, id] of ['first', 'second'].entries()) {
      expect(results[index]).toMatchObject({
        request: { metadata: { keep: true, nanoclawLaunch: 'step-' + id } },
        metadata: { sessionID: 'leaf', nanoclawPrompt: id },
      });
    }
    for (const id of ['different', 'multiple', 'nested']) {
      const result = await tool.execute(id, { messageID: 'other', codemode: id === 'nested' });
      expect(result.metadata).not.toHaveProperty('nanoclawPrompt');
    }
    expect(await tool.execute('outer', { messageID: 'parent' })).toMatchObject({
      metadata: { nanoclawPrompt: 'outer' },
    });
    expect(await fire('prompt', prompt('ordinary'))).toEqual(prompt('ordinary'));
  });

  it('checks direct and nested shell commands before execution', async () => {
    const fire = await setup();
    for (const codemode of [false, true]) {
      const shell = { tool: 'shell', codemode };
      await fire('execute.before', { ...shell, input: { command: 'git status' } });
      await expect(fire('execute.before', { ...shell, input: { command: 'git worktree prune' } })).rejects.toThrow(
        'host-only',
      );
      await expect(fire('execute.before', { ...shell, input: {} })).rejects.toThrow('Missing');
    }
  });

  it('retains visible output, metadata and errors when appending an approved-run hint', async () => {
    const fire = await setup();
    const file = path.join(root, 'capabilities.json');
    const lane = { target: 'sample', roles: ['TEST_ROLE'] };
    fs.writeFileSync(file, JSON.stringify({ session: { services: [{ approvedRun: [lane] }] } }));
    setCapabilitiesPathForTest(file);
    const message = 'SQL access control error: insufficient privileges to operate on table';
    const output = { stdout: message };
    const metadata = { key: 1 };
    const text = { type: 'text', text: message };
    for (const [result, prior] of [
      [{ output, metadata, content: [] }, [{ type: 'text', text: JSON.stringify(output) }]],
      [{ content: message, metadata }, [text]],
      [{ content: [text, { type: 'file', uri: 'sample' }], metadata }, [text, { type: 'file', uri: 'sample' }]],
    ] as const) {
      const event = await fire('execute.after', { status: 'completed', result });
      expect(event.result.metadata).toBe(metadata);
      expect(event.result.content).toEqual([...prior, { type: 'text', text: expect.stringContaining('propose_run') }]);
    }
    const failed = await fire('execute.after', { status: 'error', error: { message, metadata } });
    expect(failed.error.message).toStartWith(message);
    expect(failed.error.message).toContain('TEST_ROLE');
    expect(failed.error.metadata).toBe(metadata);
    const ordinary = { content: 'ok' };
    expect((await fire('execute.after', { status: 'completed', result: ordinary })).result).toBe(ordinary);
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const broken = {
        output: {
          message,
          toJSON() {
            throw new Error('unprintable');
          },
        },
      };
      expect((await fire('execute.after', { status: 'completed', result: broken })).result).toBe(broken);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps one instruction copy across reload and preserves message metadata and output limits', async () => {
    const file = path.join(root, 'handoff');
    fs.writeFileSync(file, 'fixture rule');
    process.env[fileEnv] = file;
    const first = await setup();
    expect(fs.existsSync(file)).toBe(false);
    expect(process.env[fileEnv]).toBeUndefined();
    for (const fire of [first, await setup()]) {
      for (const name of ['context', 'generate', 'title', 'compaction']) {
        const part = { type: 'text', text: 'prior', cache: { ttl: 5 }, metadata: { source: 'sample' } };
        const messages = [{ role: 'user', metadata: { key: 'visible to hooks' } }];
        const event = {
          model: { providerID: 'subq', id: 'sample', variant: 'medium' },
          system: [part],
          messages,
          options: { temperature: 1, model: 'other', maxTokens: 456 },
        };
        await fire(name, event);
        await fire(name, event);
        expect(event.system).toEqual([part, { type: 'text', text: 'fixture rule' }]);
        expect(event.messages).toBe(messages);
        expect(event.options).toEqual({ reasoningEffort: 'high', maxTokens: 456 });
      }
    }
    process.env[fileEnv] = file;
    await expect(setup()).rejects.toThrow();
    await expect(setup()).rejects.toThrow('handoff');
  });

  it('treats the default variant as absent in both hooks', async () => {
    const fire = await setup();
    const model = { providerID: 'subq', id: 'fixture', variant: 'default' };
    const request = { model, options: { reasoningEffort: 'low' }, system: [] };
    await fire('title', request);
    expect(request.options).toEqual({ reasoningEffort: 'low' });
    const event = {
      model,
      request: new Request('https://example.invalid/chat/completions', {
        method: 'POST',
        body: '{"messages":[],"reasoning_effort":"low","temperature":1}',
        headers: { authorization: 'Bearer placeholder' },
      }),
    };
    await fire('http.request', event);
    expect(await event.request.json()).toEqual({ messages: [], reasoning_effort: 'low' });
  });
  it('keeps a local MCP override authoritative even without any proxy restoration', async () => {
    const fire = await setup();
    for (const key of ['NO_PROXY', 'no_proxy']) {
      const entry = { type: 'local', environment: { [key]: 'explicit', KEEP: 'yes' } };
      await fire('servers', { list: () => [['local', entry]], update: (_id: string, fn: Handler) => fn(entry) });
      expect(entry.environment).toEqual({ NO_PROXY: 'explicit', no_proxy: 'explicit', KEEP: 'yes' });
    }
  });

  it('restores only subprocess exclusions and respects explicit local server overrides on reload', async () => {
    process.env[proxyEnv] = JSON.stringify({ NO_PROXY: 'sample', no_proxy: 'lower' });
    const fire = await setup();
    const shell = { env: { KEEP: 'yes' } };
    await fire('create.before', shell);
    expect(shell.env).toEqual({ KEEP: 'yes', NO_PROXY: 'sample', no_proxy: 'lower' });
    for (const name of ['first', 'reloaded']) {
      const servers = new Map([
        [name, { type: 'local', environment: { NO_PROXY: 'explicit' } }],
        ['web', { type: 'remote' }],
        ['blank', { type: 'local', environment: { no_proxy: '' } }],
        ['both', { type: 'local', environment: { no_proxy: 'a', NO_PROXY: 'b' } }],
        ['inherit', { type: 'local' }],
      ]);
      await fire('servers', {
        list: () => [...servers],
        update: (id: string, change: Handler) => change(servers.get(id)),
      });
      expect(servers.get(name)?.environment).toEqual({ NO_PROXY: 'explicit', no_proxy: 'explicit' });
      expect(servers.get('blank')?.environment).toEqual({ NO_PROXY: '', no_proxy: '' });
      expect(servers.get('both')?.environment).toEqual({ NO_PROXY: 'b', no_proxy: 'a' });
      expect(servers.get('inherit')?.environment).toEqual({ NO_PROXY: 'sample', no_proxy: 'lower' });
      expect(servers.get('web')).toEqual({ type: 'remote' });
    }
    for (const raw of ['{', 'null', '[]', JSON.stringify({ NO_PROXY: 1 }), JSON.stringify({ PATH: 'bad' })]) {
      process.env[proxyEnv] = raw;
      await expect(setup()).rejects.toThrow();
    }
  });
});

describe('OpenCode 2 session HTTP hook', () => {
  async function transform(url: string, body: unknown, providerID = 'sample') {
    const request = new Request(url, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'x-test': 'kept', 'content-length': '100' },
    });
    const event = { model: { providerID, id: 'sample' }, request };
    await shapeHttpRequest(event);
    expect(request.bodyUsed).toBe(false);
    expect(event.request.headers.get('x-test')).toBe('kept');
    if (event.request !== request) expect(event.request.headers.has('content-length')).toBe(false);
    return event.request;
  }
  const schema = { type: ['object', 'null'], properties: { limit: { type: 'integer', enum: [3] } } };
  const safe = { type: ['object', 'null'], properties: { limit: { type: 'integer', minimum: 3, maximum: 3 } } };
  const route = 'https://opencode.ai/inference/go/google/v1beta/';
  it('sends a model request only when the gateway placeholder is the only key it carries', () => {
    const check = (headers: Record<string, string>) => () =>
      requireGatewayKey({ model: { providerID: 'sample', id: 'sample' }, request: new Request(route, { headers }) });
    for (const headers of [
      { authorization: 'Bearer placeholder' },
      { 'x-api-key': 'placeholder', 'anthropic-version': '2023-06-01' },
      { 'x-goog-api-key': 'placeholder' },
    ])
      expect(check(headers)).not.toThrow();
    for (const headers of [
      {},
      { authorization: 'Bearer stored' },
      { 'x-goog-api-key': 'stored' },
      { 'x-api-key': 'placeholder', authorization: 'Bearer stored' },
      { authorization: 'AWS4-HMAC-SHA256 Credential=stored' },
    ])
      expect(check(headers)).toThrow(
        "OpenCode 2 refuses sample/sample: the gateway placeholder must be the only key a model request carries, and a credential stored in OpenCode's own state replaces it.",
      );
  });
  it('refuses a model request NO_PROXY would send past the gateway, and lets loopback through', async () => {
    const saved = process.env.no_proxy;
    process.env.no_proxy = 'localhost,127.0.0.1,googleapis.com';
    try {
      const direct = new Request('https://generativelanguage.googleapis.com/v1beta/models/sample:generateContent', {
        method: 'POST',
        body: '{}',
      });
      const refusal = await shapeHttpRequest({ model: { providerID: 'google', id: 'sample' }, request: direct }).catch(
        (error: Error) => error.message,
      );
      expect(refusal).toContain('NO_PROXY sends generativelanguage.googleapis.com past the OneCLI gateway');
      await transform('http://127.0.0.1:9/v1/chat/completions', {});
    } finally {
      if (saved === undefined) delete process.env.no_proxy;
      else process.env.no_proxy = saved;
    }
  });
  it('refuses a denied model however the catalog capitalises it, and passes an allowed one', async () => {
    central.run("INSERT INTO denied_models VALUES ('opencode', 'nvidia/minimax-m4', 'fixture')");
    const url = 'https://integrate.api.nvidia.com/v1/chat/completions';
    const request = new Request(url, { method: 'POST', body: '{}' });
    const refusal = await shapeHttpRequest({ model: { providerID: 'nvidia', id: 'MiniMax-M4' }, request }).catch(
      (error: Error) => error.message,
    );
    expect(refusal).toBe('OpenCode 2 refuses nvidia/MiniMax-M4: it is on the operator deny list (fixture).');
    await transform(url, {}, 'nvidia');
  });
  it('refuses every model request when the deny list cannot be read', async () => {
    const unreadable = new Database(':memory:');
    _setCentralDbForTest(unreadable);
    try {
      const request = new Request('https://api.subq.ai/v1/chat/completions', { method: 'POST', body: '{}' });
      const model = { providerID: 'subq', id: 'subq-savant-latest' };
      const refusal = await shapeHttpRequest({ model, request }).then(
        () => 'sent',
        (error: Error) => error.message,
      );
      expect(refusal).toBe(
        'Refusing subq/subq-savant-latest: the operator deny list could not be read, so the model cannot be checked against it.',
      );
    } finally {
      unreadable.close();
    }
  });
  it('fixes generateContent declarations without dropping JSON Schema unions or consuming the original', async () => {
    const body = {
      tools: [{ functionDeclarations: [{ parametersJsonSchema: schema }] }],
      contents: [{ text: 'fixture' }],
    };
    const result = await transform(route + 'models/sample:streamGenerateContent?alt=sse', body);
    expect(await result.json()).toEqual({
      ...body,
      tools: [{ functionDeclarations: [{ parametersJsonSchema: safe }] }],
    });
  });
  for (const encoding of ['gzip', 'zstd']) {
    it(`rewrites a ${encoding} Gemini envelope without changing transport encoding`, async () => {
      const body = JSON.stringify({ tools: [{ functionDeclarations: [{ parametersJsonSchema: schema }] }] });
      const compressed = encoding === 'gzip' ? Bun.gzipSync(body) : await Bun.zstdCompress(body);
      const request = new Request(route + 'models/sample:generateContent', {
        method: 'POST',
        body: compressed,
        headers: { 'content-encoding': encoding, 'content-type': 'application/json' },
      });
      const event = { model: { providerID: 'sample', id: 'sample' }, request };
      await shapeHttpRequest(event);
      expect(event.request.headers.get('content-encoding')).toBe(encoding);
      const bytes = new Uint8Array(await event.request.arrayBuffer());
      const decoded = encoding === 'gzip' ? Bun.gunzipSync(bytes) : await Bun.zstdDecompress(bytes);
      expect(JSON.parse(new TextDecoder().decode(decoded))).toEqual({
        tools: [{ functionDeclarations: [{ parametersJsonSchema: safe }] }],
      });
    });
  }
  it('fixes Interactions functions and incremental declarations without editing user input', async () => {
    const tool = { type: 'function', name: 'fixture', parameters: schema };
    const fixed = { ...tool, parameters: safe };
    const user = { type: 'user_input', added_tools: [tool] };
    const hosted = { type: 'web_search', parameters: schema };
    const body = { tools: [tool, hosted], input: [user, { type: 'system_input', added_tools: [tool] }] };
    for (const url of [
      route + 'interactions',
      'https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota',
    ]) {
      const result = await transform(url, body);
      expect(await result.json()).toEqual({
        tools: [fixed, hosted],
        input: [user, { type: 'system_input', added_tools: [fixed] }],
      });
    }
  });
  it('passes through other providers and already safe requests by identity', async () => {
    for (const url of [
      'https://example.invalid/interactions',
      route + 'interactions',
      route + 'models/sample:countTokens',
    ]) {
      const request = new Request(url, { method: 'POST', body: '{"tools":[]}' });
      const event = { model: { providerID: 'sample', id: 'sample' }, request };
      await shapeHttpRequest(event);
      expect(event.request).toBe(request);
    }
  });
  it('does not strip a different wire format for a registry provider', async () => {
    const body = { model: 'wire-id', input: 'fixture', instructions: 'sample' };
    const result = await transform('https://example.invalid/v1/responses', body, 'subq');
    expect(await result.json()).toEqual(body);
  });
  it('reapplies registry rules after native defaults, including on auxiliary calls', async () => {
    for (const [effort, expected] of [
      ['medium', 'high'],
      ['none', undefined],
      ['xhigh', 'max'],
    ]) {
      const request = await transform(
        'https://example.invalid/v1/chat/completions',
        {
          model: 'wire-id',
          messages: [],
          temperature: 0.5,
          reasoning_effort: effort,
          reasoning: { effort: 'invalid' },
          max_tokens: 123,
          logprobs: true,
        },
        'subq',
      );
      expect(await request.json()).toEqual({
        model: 'wire-id',
        messages: [],
        max_tokens: 123,
        ...(expected ? { reasoning_effort: expected } : {}),
      });
    }
  });
});
