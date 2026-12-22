import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { MEMORY_SESSION_HOOK } from '../memory/session-hook.js';
import { closeSessionDb, initTestSessionDb } from '../modules/mailbox/testing.js';
import { allowNetwork, allowSubprocess, allowWritesTo } from '../test-hermeticity.js';
import { endProcessesUnder } from '../test-processes.js';
import {
  destroySharedRuntime,
  ensureSharedRuntime,
  OPENCODE_EVENT_IDLE_TIMEOUT_MS,
  OpenCodeProvider,
  QUESTION_STEERING_TEXT,
} from './opencode.js';
import type { AgentQuery, McpServerConfig, ProviderEvent } from './types.js';

const REPO_ROOT = path.resolve(import.meta.dir, '../../../..');

function pinnedOpenCodeVersion(): string {
  const dockerfile = fs.readFileSync(path.join(REPO_ROOT, 'container/Dockerfile'), 'utf8');
  const version = dockerfile.match(/^ARG OPENCODE_VERSION=(\S+)/m)?.[1];
  if (!version) throw new Error('container/Dockerfile pins no OPENCODE_VERSION');
  return version;
}

/** The pinned binary from npm's per-platform package, checked against the registry's integrity digest. */
async function provisionOpenCode(version: string, cacheRoot: string, env: NodeJS.ProcessEnv): Promise<string> {
  if (process.platform !== 'linux') throw new Error(`OpenCode live path runs on Linux only, not ${process.platform}`);
  const pkg = `opencode-linux-${process.arch === 'arm64' ? 'arm64' : 'x64'}`;
  const dir = path.join(cacheRoot, `${pkg}-${version}`);
  const binDir = path.join(dir, 'package', 'bin');
  if (fs.existsSync(path.join(binDir, 'opencode'))) {
    const reported = spawnSync(path.join(binDir, 'opencode'), ['--version'], { encoding: 'utf8', env }).stdout.trim();
    if (reported === version) return binDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const meta = (await (await fetch(`https://registry.npmjs.org/${pkg}/${version}`)).json()) as {
    dist: { tarball: string; integrity: string };
  };
  const tarball = new Uint8Array(await (await fetch(meta.dist.tarball)).arrayBuffer());
  const digest = `sha512-${new Bun.CryptoHasher('sha512').update(tarball).digest('base64')}`;
  if (digest !== meta.dist.integrity) throw new Error(`${pkg}@${version} failed its registry integrity check`);
  const staging = fs.mkdtempSync(path.join(cacheRoot, 'staging-'));
  try {
    fs.writeFileSync(path.join(staging, 'package.tgz'), tarball);
    const untar = spawnSync('tar', ['-xzf', 'package.tgz', 'package/bin/opencode'], { cwd: staging, env });
    if (untar.status !== 0) throw new Error(`tar failed: ${untar.stderr}`);
    fs.rmSync(path.join(staging, 'package.tgz'));
    fs.renameSync(staging, dir);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  return binDir;
}

/** A newline-delimited JSON-RPC MCP server over stdio with one tool, written without dependencies. */
const MCP_FIXTURE = `
const tools = [{
  name: 'echo',
  description: 'Echoes its text back.',
  inputSchema: {
    type: 'object',
    properties: { text: { type: 'string' }, mode: { type: 'number', const: 1 } },
    required: ['text'],
  },
}];
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id === undefined) continue;
    let result;
    if (msg.method === 'initialize') {
      result = { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'livepath', version: '1.0.0' } };
    } else if (msg.method === 'tools/list') {
      result = { tools };
    } else if (msg.method === 'tools/call') {
      result = { content: [{ type: 'text', text: 'echoed: ' + msg.params.arguments.text }] };
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'no method' } }) + '\\n');
      continue;
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
  }
});
`;

const HELD_COMMAND = 'echo held-past-idle';
const HELD_MS = OPENCODE_EVENT_IDLE_TIMEOUT_MS + 10_000;

/**
 * Holds one command the way the NanoClaw guard holds a gated one while its card waits: awaiting, not blocking. Writes
 * when the hold started and ended to `log`.
 */
const holdingPlugin = (log: string) => `
import fs from 'node:fs';
export const HoldingPlugin = async () => ({
  'tool.execute.before': async (input, output) => {
    if (input.tool === 'bash' && output.args?.command === ${JSON.stringify(HELD_COMMAND)}) {
      const started = Date.now();
      await new Promise((resolve) => setTimeout(resolve, ${HELD_MS}));
      fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({ started, ended: Date.now() }));
    }
  },
});
`;

type ChatMessage = { role: string; content?: unknown; tool_calls?: unknown };
type ChatRequest = { messages: ChatMessage[]; tools?: Array<{ function: { name: string } }> };
type ToolCall = { name: string; args: Record<string, unknown> };

const USAGE = { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 };

function chunk(delta: Record<string, unknown>, finish: string | null, usage?: typeof USAGE): string {
  const body = {
    id: 'chatcmpl-live-path',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'fake-model',
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(usage ? { usage } : {}),
  };
  return `data: ${JSON.stringify(body)}\n\n`;
}

function textStream(text: string): string {
  return chunk({ role: 'assistant', content: text }, null) + chunk({}, 'stop', USAGE) + 'data: [DONE]\n\n';
}

function toolStream(call: ToolCall): string {
  const toolCalls = [
    {
      index: 0,
      id: 'call_live_path',
      type: 'function',
      function: { name: call.name, arguments: JSON.stringify(call.args) },
    },
  ];
  return (
    chunk({ role: 'assistant', tool_calls: toolCalls }, null) + chunk({}, 'tool_calls', USAGE) + 'data: [DONE]\n\n'
  );
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((part) => (part as { text?: string }).text ?? '').join('');
  return '';
}

/** The tool call a marker in the latest user prompt asks for. */
const SCENARIO_TOOL: Record<string, ToolCall> = {
  '[lp:mcp]': { name: 'livepath_echo', args: { text: 'ping', mode: 1 } },
  '[lp:guard]': { name: 'bash', args: { command: 'git worktree prune', description: 'Prune worktrees' } },
  '[lp:held]': { name: 'bash', args: { command: HELD_COMMAND, description: 'Echo' } },
  '[lp:ask]': { name: 'bash', args: { command: 'echo approved-by-reply', description: 'Echo' } },
  '[lp:question]': {
    name: 'question',
    args: {
      questions: [{ question: 'Which colour?', header: 'Colour', options: [{ label: 'red', description: 'red' }] }],
    },
  },
};

const provider = (): OpenCodeProvider => {
  const p = new OpenCodeProvider({ mcpServers: mcpServers() });
  p.registerMemorySessionHook(MEMORY_SESSION_HOOK);
  return p;
};

let scratch = '';
let holdLog = '';
let workspace = '';
let mcpFixture = '';
let chat: ReturnType<typeof Bun.serve> | undefined;
let held: Request | undefined;
let bedrockProxy: { stop(closeActiveConnections?: boolean): void } | undefined;
const chatRequests: ChatRequest[] = [];
const geminiRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
const SUBQ_REJECTED = { reasoningEffort: 'none', temperature: 0.5 };

/** The exact body of each SubQ request; a new key needs checking against SubQ's API first. */
function subqKeys(tools: boolean, effort: string | undefined): string[] {
  const keys = ['max_tokens', 'messages', 'model', 'stream', 'stream_options'];
  if (effort) keys.push('reasoning_effort');
  if (tools) keys.push('tool_choice', 'tools');
  return keys.sort();
}
const subqRequests: Array<{ authorization: string | null; body: Record<string, unknown> }> = [];
const savedEnv = { ...process.env };

function mcpServers(): Record<string, McpServerConfig> {
  return { livepath: { type: 'stdio', command: process.execPath, args: [mcpFixture] } };
}

type Running = { query: AgentQuery; iterator: AsyncIterator<ProviderEvent> };

function start(
  p: OpenCodeProvider,
  prompt: string,
  extra: { continuation?: string; model?: string; effort?: string } = {},
): Running {
  const query = p.query({ prompt, cwd: workspace, ...extra });
  return { query, iterator: query.events[Symbol.asyncIterator]() };
}

async function untilResult({
  iterator,
}: Running): Promise<{ events: ProviderEvent[]; result: ProviderEvent & { type: 'result' } }> {
  const events: ProviderEvent[] = [];
  for (;;) {
    const { value, done } = await iterator.next();
    if (done) throw new Error(`query ended without a result: ${JSON.stringify(events)}`);
    events.push(value);
    if (value.type === 'result') return { events, result: value };
  }
}

async function oneTurn(
  p: OpenCodeProvider,
  prompt: string,
  extra: { continuation?: string; model?: string; effort?: string } = {},
) {
  const running = start(p, prompt, extra);
  const out = await untilResult(running);
  running.query.end();
  return { query: running.query, ...out };
}

beforeAll(async () => {
  allowNetwork();
  allowSubprocess(['opencode', 'tar', process.execPath]);
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-live-path-'));
  allowWritesTo(scratch);
  const cacheRoot = path.join(os.tmpdir(), 'nanoclaw-opencode-live-path');
  fs.mkdirSync(cacheRoot, { recursive: true });
  allowWritesTo(cacheRoot);
  const xdgConfig = path.join(scratch, 'config');
  const isolated: Record<string, string> = {
    HOME: scratch,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_DATA_HOME: path.join(scratch, 'data'),
    XDG_STATE_HOME: path.join(scratch, 'state'),
    XDG_CACHE_HOME: path.join(scratch, 'cache'),
    TMPDIR: path.join(scratch, 'tmp'),
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_TEST_MANAGED_CONFIG_DIR: path.join(scratch, 'managed'),
  };
  fs.mkdirSync(isolated.TMPDIR);
  const systemPath = `${path.dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`;
  const binDir = await provisionOpenCode(pinnedOpenCodeVersion(), cacheRoot, { ...isolated, PATH: systemPath });

  workspace = path.join(scratch, 'workspace');
  fs.mkdirSync(workspace);
  mcpFixture = path.join(scratch, 'mcp-fixture.mjs');
  fs.writeFileSync(mcpFixture, MCP_FIXTURE);

  chat = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.hostname === 'generativelanguage.googleapis.com') {
        const body = (await request.json()) as Record<string, unknown>;
        geminiRequests.push({ url: request.url, body });
        const reply = {
          candidates: [
            { content: { role: 'model', parts: [{ text: 'gemini says hi' }] }, finishReason: 'STOP', index: 0 },
          ],
          usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3, totalTokenCount: 8 },
        };
        return new Response(`data: ${JSON.stringify(reply)}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
      }
      if (request.method !== 'POST' || url.pathname !== '/v1/chat/completions')
        return Response.json({}, { status: 404 });
      const body = (await request.json()) as ChatRequest;
      chatRequests.push(body);
      if (url.hostname === 'api.subq.ai') {
        subqRequests.push({ authorization: request.headers.get('authorization'), body: { ...body } });
      }
      const sse = { headers: { 'content-type': 'text/event-stream' } };
      if (!body.tools?.length) return new Response(textStream('Live path title'), sse);
      const last = body.messages.at(-1)!;
      if (last.role === 'tool') return new Response(textStream(`after tool: ${textOf(last.content)}`), sse);
      const prompt = textOf(last.content);
      if (prompt.includes('[lp:slow]')) {
        held = request;
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(chunk({ role: 'assistant', content: 'thinking' }, null)));
            },
          }),
          sse,
        );
      }
      for (const [marker, call] of Object.entries(SCENARIO_TOOL)) {
        if (prompt.includes(marker)) return new Response(toolStream(call), sse);
      }
      const reply = `local reply ${chatRequests.filter((r) => r.tools?.length).length}`;
      return new Response(textStream(reply), sse);
    },
  });

  fs.mkdirSync(path.join(xdgConfig, 'opencode'), { recursive: true });
  const holdingPluginPath = path.join(scratch, 'holding-plugin.mjs');
  holdLog = path.join(scratch, 'hold.json');
  fs.writeFileSync(holdingPluginPath, holdingPlugin(holdLog));
  // The test environment's global config: where the fixture providers live, and two prompts our production config
  // never raises (an ask permission and an allowed question), so the provider's reply paths run for real.
  fs.writeFileSync(
    path.join(xdgConfig, 'opencode', 'opencode.json'),
    JSON.stringify({
      provider: {
        livepath: {
          npm: '@ai-sdk/openai-compatible',
          name: 'Live path fixture',
          options: { baseURL: `http://127.0.0.1:${chat.port}/v1` },
          models: { 'fake-model': { name: 'Fake model' } },
        },
        google: {
          options: { baseURL: 'http://generativelanguage.googleapis.com/v1beta' },
          models: { 'gemini-livepath': { name: 'Gemini live path' } },
        },
      },
      agent: { build: { permission: { question: 'allow', bash: { 'echo approved-by-reply': 'ask' } } } },
      plugin: [`file://${holdingPluginPath}`],
    }),
  );

  // The server inherits this process's env, so the host's is replaced by a minimal one for the whole file.
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, {
    ...isolated,
    PATH: `${binDir}:${systemPath}`,
    // The model catalog stays on the bundled snapshot; a refresh would reach the fixture and get a 404.
    OPENCODE_MODELS_URL: `http://127.0.0.1:${chat.port}/models`,
    // Only the Gemini route uses the proxy, which is the fixture server: the request keeps its real host.
    HTTP_PROXY: `http://127.0.0.1:${chat.port}`,
    NO_PROXY: '127.0.0.1,localhost',
    OPENCODE_MODEL: 'livepath/fake-model',
    OPENCODE_ALLOW_UNGUARDED: '1',
    NANOCLAW_HOST_DATA_DIR: '/host/data',
    NANOCLAW_HOST_TOPIC_WORKTREES_DIR: '/host/data/v2-topics/wg/thread/worktrees',
  });
  initTestSessionDb();
}, 180_000);

afterAll(async () => {
  // First, because the isolated TMPDIR lies inside the scratch directory.
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  try {
    if (scratch) await endProcessesUnder(scratch);
  } finally {
    destroySharedRuntime();
    chat?.stop(true);
    bedrockProxy?.stop(true);
    closeSessionDb();
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  }
}, 30_000);

describe('provider-opencode live path', () => {
  it('streams a turn to its end, reports usage, and resumes the session after a server restart', async () => {
    const first = await oneTurn(provider(), 'first live prompt');
    const init = first.events.find((e) => e.type === 'init') as { continuation: string } | undefined;
    expect(init?.continuation).toStartWith('ses');
    expect(first.events.some((e) => e.type === 'activity')).toBe(true);
    expect(first.result.text).toBe('local reply 1');
    expect(first.result.usage).toMatchObject({
      model: 'livepath/fake-model',
      inputTokens: USAGE.prompt_tokens,
      outputTokens: USAGE.completion_tokens,
    });
    first.query.abort();

    const before = chatRequests.length;
    const resumed = await oneTurn(provider(), 'second live prompt', { continuation: init!.continuation });
    expect(resumed.result.text).toStartWith('local reply');
    const sent = JSON.stringify(chatRequests.slice(before).find((r) => r.tools?.length)?.messages);
    expect(sent).toContain('first live prompt');
    expect(sent).toContain('second live prompt');
  }, 120_000);

  it('calls an MCP tool and returns its result to the model', async () => {
    const { result } = await oneTurn(provider(), 'use the tool [lp:mcp]');
    expect(result.text).toContain('after tool: echoed: ping');
  }, 60_000);

  it('runs the managed-Git guard plugin on the agent shell tool', async () => {
    const { result } = await oneTurn(provider(), 'prune please [lp:guard]');
    expect(result.text).toStartWith('after tool:');
    expect(result.text).toContain('git worktree prune is host-only for NanoClaw managed repositories');
  }, 60_000);

  it('answers a permission raised on the first turn of a fresh server, and only for that request', async () => {
    // Aborting a query that never ran tears down the shared server, so this turn starts a new one.
    provider().query({ prompt: 'restart', cwd: workspace }).abort();
    const first = await oneTurn(provider(), 'echo something [lp:ask]');
    expect(first.result.text).toContain('approved-by-reply');
    // A \`once\` reply leaves no standing approval, so the same command asks again on the same server.
    const second = await oneTurn(provider(), 'echo it again [lp:ask]');
    expect(second.result.text).toContain('approved-by-reply');
    const logFile = path.join(process.env.XDG_DATA_HOME!, 'opencode', 'log', 'opencode.log');
    const asksLogged = () =>
      fs
        .readFileSync(logFile, 'utf8')
        .split('\n')
        .filter((line) => line.includes('message=asking') && line.includes('echo approved-by-reply'));
    // The server writes its log asynchronously.
    let asks = asksLogged();
    for (let i = 0; i < 50 && asks.length < 2; i++) {
      await Bun.sleep(100);
      asks = asksLogged();
    }
    expect(asks).toHaveLength(2);
  }, 60_000);

  it('runs a tool whose plugin hook waits past the idle timeout, the server heartbeating meanwhile', async () => {
    const { result } = await oneTurn(provider(), 'run the held command [lp:held]');
    const hold = JSON.parse(fs.readFileSync(holdLog, 'utf8')) as { started: number; ended: number };
    expect(hold.ended - hold.started).toBeGreaterThan(OPENCODE_EVENT_IDLE_TIMEOUT_MS);
    expect(result.text).toBe('after tool: held-past-idle\n');
  }, HELD_MS + 60_000);

  it('answers a question so the turn completes', async () => {
    const { result } = await oneTurn(provider(), 'ask me [lp:question]');
    expect(result.text).toStartWith('after tool:');
    expect(result.text).toContain('Which colour?');
    expect(result.text).toContain(QUESTION_STEERING_TEXT);
  }, 60_000);

  it('aborts a running turn and tears the server down', async () => {
    const { query, iterator } = start(provider(), 'take your time [lp:slow]');
    for (;;) {
      const { value, done } = await iterator.next();
      if (done) throw new Error('slow turn ended before the model was reached');
      if (value.type === 'activity' && held) break;
    }
    const disconnected = new Promise<void>((resolve) => held!.signal.addEventListener('abort', () => resolve()));
    query.abort();
    const ended = await iterator.next();
    expect(ended.done).toBe(true);
    await disconnected;
    held = undefined;
  }, 60_000);

  it('sends Gemini tool schemas through the request-schema plugin', async () => {
    const { result } = await oneTurn(provider(), 'hello gemini', { model: 'google/gemini-livepath' });
    expect(result.text).toBe('gemini says hi');
    const request = geminiRequests.findLast((r) => Array.isArray(r.body.tools))!;
    expect(request.url).toContain(':streamGenerateContent');
    const declarations = (
      request.body.tools as Array<{ functionDeclarations?: Array<{ name: string; parameters: unknown }> }>
    ).flatMap((tool) => tool.functionDeclarations ?? []);
    const echo = declarations.find((d) => d.name === 'livepath_echo');
    expect(echo?.parameters).toMatchObject({ properties: { mode: { type: 'number', minimum: 1, maximum: 1 } } });
    expect(JSON.stringify(echo?.parameters)).not.toContain('"enum"');
  }, 60_000);

  it('sends a bedrock-runtime call through the proxy past an amazonaws.com bypass, and gives shells and local MCP the bypass back', async () => {
    const connects: string[] = [];
    const proxy = (bedrockProxy = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        data(socket, data) {
          connects.push(String(data).split('\r\n')[0]);
          socket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
          socket.end();
        },
      },
    }));
    const containerNoProxy = '127.0.0.1,localhost,amazonaws.com';
    const saved = {
      NO_PROXY: process.env.NO_PROXY,
      no_proxy: process.env.no_proxy,
      HTTPS_PROXY: process.env.HTTPS_PROXY,
    };
    Object.assign(process.env, {
      NO_PROXY: containerNoProxy,
      no_proxy: containerNoProxy,
      HTTPS_PROXY: `http://127.0.0.1:${proxy.port}`,
    });
    const turn = { model: 'bedrock-runtime/global.amazon.ergo-1.0' };
    const envFixture = path.join(scratch, 'mcp-env-fixture.mjs');
    fs.writeFileSync(
      envFixture,
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(process.argv[2], process.env.NO_PROXY ?? '');\n${MCP_FIXTURE}`,
    );
    const bedrockWorkspace = path.join(scratch, 'bedrock-workspace');
    fs.mkdirSync(bedrockWorkspace, { recursive: true });
    const projectMcpOut = path.join(scratch, 'project-mcp-no-proxy');
    const nanoclawMcpOut = path.join(scratch, 'nanoclaw-mcp-no-proxy');
    fs.writeFileSync(
      path.join(bedrockWorkspace, 'opencode.json'),
      JSON.stringify({
        mcp: { projectenv: { type: 'local', command: [process.execPath, envFixture, projectMcpOut], enabled: true } },
      }),
    );
    const servers: Record<string, McpServerConfig> = {
      ...mcpServers(),
      nanoclawenv: { type: 'stdio', command: process.execPath, args: [envFixture, nanoclawMcpOut] },
    };
    try {
      provider().query({ prompt: 'restart', cwd: workspace }).abort();
      const { client } = await ensureSharedRuntime({ mcpServers: servers }, bedrockWorkspace, turn);
      const session = (await client.session.create()).data!.id;

      const shellOut = path.join(scratch, 'shell-no-proxy');
      await client.session.shell({
        path: { id: session },
        body: { agent: 'build', command: `printf %s "$NO_PROXY" > ${shellOut}` },
      });
      expect(fs.readFileSync(shellOut, 'utf8')).toBe(containerNoProxy);

      await client.session.promptAsync({
        path: { id: session },
        body: {
          parts: [{ type: 'text', text: 'hello bedrock' }],
          model: { providerID: 'bedrock-runtime', modelID: 'global.amazon.ergo-1.0' },
        },
      });
      const bedrockConnect = 'CONNECT bedrock-runtime.us-east-2.amazonaws.com:443 HTTP/1.1';
      for (let i = 0; i < 200 && !connects.includes(bedrockConnect); i++) await Bun.sleep(100);
      expect(connects).toContain(bedrockConnect);

      for (let i = 0; i < 200 && !(fs.existsSync(projectMcpOut) && fs.existsSync(nanoclawMcpOut)); i++) {
        await Bun.sleep(100);
      }
      expect(fs.readFileSync(projectMcpOut, 'utf8')).toBe(containerNoProxy);
      expect(fs.readFileSync(nanoclawMcpOut, 'utf8')).toBe(containerNoProxy);
    } finally {
      destroySharedRuntime();
      proxy.stop(true);
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }, 120_000);

  it.each([
    ['medium', 'high', 'high', undefined, 'subq-savant-latest'],
    ['xhigh', 'max', 'max', undefined, 'subq-savant-latest'],
    ['none', undefined, undefined, undefined, 'subq-savant-latest'],
    // A project's agent options merge after the model's; the registry-params plugin still decides what is sent.
    ['medium', undefined, 'high', { agent: { build: { options: SUBQ_REJECTED } } }, 'subq-savant-latest'],
    // Every request to a provider with request rules is held to them, whatever model id or alias it names.
    [
      'medium',
      'high',
      undefined,
      {
        provider: { subq: { models: { 'savant-title': { id: 'subq-savant-1.4', temperature: true } } } },
        agent: { title: { model: 'subq/savant-title', options: SUBQ_REJECTED } },
      },
      'subq-savant-1.4',
    ],
    // A routing id on the wire, and agent options that would rename the model and pass fields straight to the body.
    [
      'medium',
      'high',
      undefined,
      {
        provider: { subq: { models: { 'subq-savant-1.4': { id: 'routing-id' } } } },
        agent: {
          title: {
            model: 'subq/subq-savant-1.4',
            options: { ...SUBQ_REJECTED, model: 'subq-savant-1.4', reasoning: { effort: 'none' } },
          },
        },
      },
      'routing-id',
    ],
  ])(
    'sends subq-savant-latest at effort %p only parameters SubQ accepts: turn effort %p, title effort %p, project %p',
    async (effort, turnSent, titleSent, project, titleModel) => {
      // The same endpoint over plain HTTP, so the fixture, as the HTTP proxy, reads the body the binary sends. Managed
      // config merges after OPENCODE_CONFIG_CONTENT, so everything else is the production config.
      const managedConfig = path.join(process.env.OPENCODE_TEST_MANAGED_CONFIG_DIR!, 'opencode.json');
      fs.mkdirSync(path.dirname(managedConfig), { recursive: true });
      fs.writeFileSync(
        managedConfig,
        JSON.stringify({ provider: { subq: { options: { baseURL: 'http://api.subq.ai/v1' } } } }),
      );
      const projectConfig = path.join(workspace, 'opencode.json');
      expect(fs.existsSync(projectConfig)).toBe(false);
      if (project) fs.writeFileSync(projectConfig, JSON.stringify(project));
      subqRequests.length = 0;
      try {
        provider().query({ prompt: 'restart', cwd: workspace }).abort();
        const { result } = await oneTurn(provider(), '[lp:mcp] savant', { model: 'subq/subq-savant-latest', effort });
        expect(result.text).toBe('after tool: echoed: ping');
        // The turn, its tool round-trip, and the title request, which OpenCode's title agent sends at temperature 0.5.
        const withTools = (r: (typeof subqRequests)[number]) =>
          Boolean((r.body.tools as unknown[] | undefined)?.length);
        expect(subqRequests.filter(withTools).length).toBeGreaterThanOrEqual(2);
        // OpenCode forks title generation, so it can land after the turn ends.
        for (let i = 0; i < 100 && !subqRequests.some((r) => !withTools(r)); i++) await Bun.sleep(100);
        expect(subqRequests.some((r) => !withTools(r))).toBe(true);
        for (const request of subqRequests) {
          const { authorization, body } = request;
          const tools = withTools(request);
          const sent = tools ? turnSent : titleSent;
          expect(Object.keys(body).sort()).toEqual(subqKeys(tools, sent));
          expect(authorization).toBe('Bearer placeholder');
          expect(body.model).toBe(tools ? 'subq-savant-latest' : titleModel);
          expect(body.max_tokens).toBe(32_000);
          expect(body.stream_options).toEqual({ include_usage: true });
          expect(body.reasoning_effort).toBe(sent);
          if (tools) expect(body.tool_choice).toBe('auto');
        }
      } finally {
        fs.rmSync(managedConfig, { force: true });
        fs.rmSync(projectConfig, { force: true });
        destroySharedRuntime();
      }
    },
    120_000,
  );
});
