import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildRuntimeConfigForTest, registerContainerCodexPlugins, syncCodexHookTrust } from '../codex-companion-setup.js';
import { fixtureCertificates, gatewayStandIn } from './__test-fixtures__/opencode2/transport.js';
import { collectCodexHookTrustEntries, mergeCodexHookTrustIntoToml } from './codex-hook-trust.js';
import { buildCodexPluginSnapshots } from '../codex-plugin-snapshot-build.js';
import { getAgentMailbox } from '../mailbox/index.js';
import { closeSessionDb, initTestSessionDb } from '../modules/mailbox/testing.js';
import { TASK_LIST_STATE_KEY } from '../task-list.js';
import { allowNetwork, allowSubprocess, allowWritesTo } from '../test-hermeticity.js';
import {
  killCodexAppServer,
  sendCodexRequest,
  startCodexAppServer,
  startCodexTurn,
  startOrResumeCodexThread,
  type AppServer,
  type JsonRpcNotification,
} from './codex-app-server.js';

let app: AppServer | undefined;
let api: ReturnType<typeof Bun.serve> | undefined;
let scratch: string | undefined;
let previousHome: string | undefined;

const ISOLATED_ENV = [
  'HOME',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'https_proxy',
  'http_proxy',
  'NANOCLAW_TASK_LIST',
  'NANOCLAW_HEADLESS_DEPTH',
  'NODE_ENV',
] as const;
let previousEnv: Record<string, string | undefined> = {};
let readonlyTree: string | undefined;

beforeEach(() => {
  previousHome = process.env.CODEX_HOME;
  previousEnv = Object.fromEntries(ISOLATED_ENV.map((key) => [key, process.env[key]]));
});

async function stopApp(): Promise<void> {
  if (app) {
    const child = app.process;
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      const timeout = setTimeout(() => child.kill('SIGKILL'), 2_000);
      killCodexAppServer(app);
      try {
        await exited;
      } finally {
        clearTimeout(timeout);
      }
    }
    app = undefined;
  }
}

afterEach(async () => {
  await stopApp();
  api?.stop(true);
  api = undefined;
  if (previousHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousHome;
  for (const key of ISOLATED_ENV) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
  if (readonlyTree) chmodTree(readonlyTree, 0o200, 'add');
  readonlyTree = undefined;
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  scratch = undefined;
});

function responseStream(text: string): string {
  const message = {
    id: 'msg_live_path',
    type: 'message',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  };
  const response = {
    id: 'resp_live_path',
    object: 'response',
    status: 'completed',
    output: [message],
    usage: { input_tokens: 8, output_tokens: 4, total_tokens: 12 },
  };
  return [
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...message, content: [], status: 'in_progress' } },
    { type: 'response.output_text.delta', item_id: message.id, output_index: 0, content_index: 0, delta: text },
    { type: 'response.output_item.done', output_index: 0, item: message },
    { type: 'response.completed', response },
  ]
    .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join('');
}

describe('provider-codex live path', () => {
  it('sends a turn through the real CLI and resumes its saved conversation', async () => {
    allowNetwork();
    allowSubprocess(['codex']);
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-live-path-'));
    allowWritesTo(scratch);
    process.env.CODEX_HOME = scratch;
    const requests: Record<string, unknown>[] = [];
    api = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        if (request.method !== 'POST' || new URL(request.url).pathname !== '/responses') {
          return Response.json({}, { status: 404 });
        }
        requests.push((await request.json()) as Record<string, unknown>);
        return new Response(responseStream(`local reply ${requests.length}`), {
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    });
    const notifications: JsonRpcNotification[] = [];
    const overrides = [
      'model_provider="live_path"',
      'model_providers.live_path.name="Local fixture"',
      `model_providers.live_path.base_url="http://127.0.0.1:${api.port}"`,
      'model_providers.live_path.wire_api="responses"',
      'model_providers.live_path.requires_openai_auth=false',
      'features.hooks=false',
    ];
    const start = () =>
      startCodexAppServer(
        overrides,
        (server) => {
          app = server;
          server.notificationHandlers.push((notification) => notifications.push(notification));
        },
        () => {
          throw new Error('CLI initialization unexpectedly needed a retry');
        },
      );
    const params = { model: 'example-model', cwd: scratch, sandbox: 'read-only', approvalPolicy: 'never' };
    const turn = async (threadId: string, prompt: string) => {
      const before = notifications.length;
      const turnId = await startCodexTurn(app!, { threadId, inputText: prompt });
      expect(turnId).toBeString();
      for (let attempt = 0; attempt < 200; attempt++) {
        const completed = notifications
          .slice(before)
          .find(
            (notification) => notification.method === 'turn/completed' && notification.params.threadId === threadId,
          );
        if (completed) {
          expect((completed.params.turn as { status: string }).status).toBe('completed');
          return notifications.slice(before);
        }
        await Bun.sleep(50);
      }
      throw new Error(`Turn did not complete: ${JSON.stringify(notifications.slice(before))}`);
    };

    await start();
    const threadId = await startOrResumeCodexThread(app!, undefined, params);
    const first = await turn(threadId, 'first local prompt');
    expect(JSON.stringify(first)).toContain('local reply 1');
    expect(requests[0].model).toBe('example-model');
    expect(requests[0].stream).toBe(true);
    expect(JSON.stringify(requests[0].input)).toContain('first local prompt');

    await stopApp();
    await start();
    expect(await startOrResumeCodexThread(app!, threadId, params)).toBe(threadId);
    const second = await turn(threadId, 'second local prompt');
    expect(JSON.stringify(second)).toContain('local reply 2');
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[1].input)).toContain('first local prompt');
    expect(JSON.stringify(requests[1].input)).toContain('second local prompt');
  }, 30_000);
});

/** One SSE turn: a call to the shell tool the request offers, or, once a tool result is in the input, a reply. */
function toolTurnStream(body: Record<string, unknown>, marker: string): string {
  const tools = ((body.tools ?? []) as Array<{ name?: string; type?: string }>).map((t) => t.name ?? t.type);
  const afterTool = JSON.stringify(body.input ?? '').includes('function_call_output');
  const cmd = `echo ran > ${marker}`;
  const name = tools.includes('exec_command') ? 'exec_command' : 'shell';
  const item = afterTool
    ? { type: 'message', role: 'assistant', id: 'msg_hook', content: [{ type: 'output_text', text: 'done' }] }
    : {
        type: 'function_call',
        call_id: 'call_hook',
        name,
        arguments: JSON.stringify(name === 'exec_command' ? { cmd } : { command: ['bash', '-c', cmd] }),
      };
  const usage = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
  return [
    { type: 'response.created', response: { id: 'resp_hook' } },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'resp_hook', usage } },
  ]
    .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join('');
}

describe('provider-codex guard chain registration', () => {
  const shipped = JSON.parse(
    fs.readFileSync(path.join(import.meta.dir, '../../../codex-system/hooks.json'), 'utf8'),
  ) as { hooks: { PreToolUse: Array<{ hooks: Array<Record<string, unknown>> }> } };
  const registration = shipped.hooks.PreToolUse[0].hooks[0];

  // The shipped entry, started from this tree: the image's bun, bunfig and /app source are the paths it replaces.
  const shippedFromTree = (registration.command as string)
    .replace('/usr/local/bin/bun', process.execPath)
    .replace('/etc/codex/hook-bunfig.toml', path.join(import.meta.dir, '../../../codex-system/hook-bunfig.toml'))
    .replace('/app/src/', path.join(import.meta.dir, '../'));

  it.each([
    ['a chain that fails before it can answer blocks the call', 'exit 3', false, /hook/i],
    ['a chain that starts and allows lets the call run', 'true', true, /Process exited with code 0/],
    // Outside a container it finds no session DBs and denies with its own verdict, which proves it started and answered.
    ['the shipped chain starts and answers with its own verdict', shippedFromTree, false, /guard hook failed at mailbox start/],
  ])('%s', async (_what, command, runs, answered) => {
    allowNetwork();
    allowSubprocess(['codex', 'bash', 'bun']);
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-guard-chain-'));
    allowWritesTo(scratch);
    process.env.CODEX_HOME = scratch;
    const marker = path.join(scratch, 'tool-ran.txt');
    let toolOutput = '';
    const hooksPath = path.join(scratch, 'hooks.json');
    const hooks = { PreToolUse: [{ hooks: [{ ...registration, command }] }] };
    fs.writeFileSync(hooksPath, JSON.stringify({ hooks }));
    fs.writeFileSync(
      path.join(scratch, 'config.toml'),
      mergeCodexHookTrustIntoToml('', collectCodexHookTrustEntries(hooksPath, hooks)),
    );
    api = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        if (request.method !== 'POST' || new URL(request.url).pathname !== '/responses') {
          return Response.json({}, { status: 404 });
        }
        const body = (await request.json()) as Record<string, unknown>;
        const result = (body.input as Array<{ type?: string; output?: unknown }>).find(
          (item) => item.type === 'function_call_output',
        );
        if (result) toolOutput = JSON.stringify(result.output);
        return new Response(toolTurnStream(body, marker), { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    const notifications: JsonRpcNotification[] = [];
    await startCodexAppServer(
      [
        'model_provider="live_path"',
        'model_providers.live_path.name="Local fixture"',
        `model_providers.live_path.base_url="http://127.0.0.1:${api.port}"`,
        'model_providers.live_path.wire_api="responses"',
        'model_providers.live_path.requires_openai_auth=false',
        'features.hooks=true',
      ],
      (server) => {
        app = server;
        server.notificationHandlers.push((notification) => notifications.push(notification));
      },
      () => {
        throw new Error('CLI initialization unexpectedly needed a retry');
      },
    );
    const threadId = await startOrResumeCodexThread(app!, undefined, {
      model: 'example-model',
      cwd: scratch,
      sandbox: 'danger-full-access',
      approvalPolicy: 'never',
    });
    await startCodexTurn(app!, { threadId, inputText: 'run it' });
    for (let attempt = 0; attempt < 300; attempt++) {
      if (notifications.some((n) => n.method === 'turn/completed' && n.params.threadId === threadId)) break;
      await Bun.sleep(50);
    }
    expect(notifications.some((n) => n.method === 'turn/completed')).toBe(true);
    expect(fs.existsSync(marker)).toBe(runs);
    expect(toolOutput).toMatch(answered);
  }, 30_000);
});

/** The runner's source with its fixed container paths moved into `root`, so its programs use the fixtures there. */
function relocatedRunner(root: string): string {
  const runner = path.join(root, 'runner');
  fs.cpSync(path.join(import.meta.dir, '..'), path.join(runner, 'src'), { recursive: true });
  fs.symlinkSync(path.join(import.meta.dir, '../../node_modules'), path.join(runner, 'node_modules'));
  for (const file of ['mailbox/sqlite/connection.ts', 'modules/mailbox/schema.ts', 'memory/bootstrap.ts']) {
    const target = path.join(runner, 'src', file);
    const source = fs.readFileSync(target, 'utf8');
    expect(source).toContain("'/workspace/");
    fs.writeFileSync(target, source.replaceAll("'/workspace/", `'${root}/workspace/`));
  }
  return runner;
}

/** One marker per text the runner has, in the files and databases a session would hold. */
function writeCompactionFixtures(workspace: string): Record<string, string> {
  fs.mkdirSync(path.join(workspace, 'workgroup/memory'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'workgroup/memory/index.md'), '# Index\n- the orchard index\n');
  const services = [{ name: 'Orchard Reports', cli: 'orchard', summary: 'harvest numbers' }];
  fs.writeFileSync(
    path.join(workspace, 'capabilities.json'),
    JSON.stringify({ session: { agentGroupId: 'ag-orchard', howToUse: 'Use them.', services } }),
  );
  const { inbound, outbound } = initTestSessionDb();
  try {
    inbound.exec(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES ('garden', 'Garden', 'channel', 'discord', 'chan-1', NULL), ('shed', 'Shed', 'channel', 'discord', 'chan-2', NULL)`,
    );
    const items = [{ text: 'Prune the pear tree', status: 'in_progress' }];
    const list = { version: 1, generation: 1, revision: 1, title: 'Spring', channelType: 'discord', platformId: 'chan-1', items };
    getAgentMailbox().operations.setState(TASK_LIST_STATE_KEY, JSON.stringify(list));
    inbound.exec(`VACUUM INTO '${workspace}/inbound.db'`);
    outbound.exec(`VACUUM INTO '${workspace}/outbound.db'`);
  } finally {
    closeSessionDb();
  }
  return {
    index: 'the orchard index',
    services: 'Orchard Reports',
    destinations: '(garden, shed)',
    tasks: 'Prune the pear tree',
  };
}

describe('provider-codex compaction', () => {
  it('every shipped restore command puts its text in the next request once, and none adds a reply', async () => {
    allowNetwork();
    allowSubprocess(['codex', 'bash', 'bun']);
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-compaction-'));
    allowWritesTo(scratch);
    process.env.CODEX_HOME = path.join(scratch, 'home');
    fs.mkdirSync(process.env.CODEX_HOME);
    process.env.NANOCLAW_TASK_LIST = '1';
    delete process.env.NANOCLAW_HEADLESS_DEPTH;
    // The hook refuses the session databases under a test runner.
    delete process.env.NODE_ENV;
    const markers = writeCompactionFixtures(path.join(scratch, 'workspace'));
    const runner = relocatedRunner(scratch);
    const system = path.join(import.meta.dir, '../../../codex-system');
    const shipped = fs
      .readFileSync(path.join(system, 'hooks.json'), 'utf8')
      .replaceAll('/usr/local/bin/bun', process.execPath)
      .replaceAll('/etc/codex/hook-bunfig.toml', path.join(system, 'hook-bunfig.toml'))
      .replaceAll('/app/src/', `${runner}/src/`);
    const { SessionStart } = (JSON.parse(shipped) as { hooks: Record<string, unknown[]> }).hooks;
    const hooksPath = path.join(process.env.CODEX_HOME, 'hooks.json');
    fs.writeFileSync(hooksPath, JSON.stringify({ hooks: { SessionStart } }));
    fs.writeFileSync(
      path.join(process.env.CODEX_HOME, 'config.toml'),
      mergeCodexHookTrustIntoToml('', collectCodexHookTrustEntries(hooksPath, { SessionStart })),
    );
    const inputs: string[] = [];
    api = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        if (request.method !== 'POST' || new URL(request.url).pathname !== '/responses') {
          return Response.json({}, { status: 404 });
        }
        inputs.push(JSON.stringify(((await request.json()) as { input: unknown }).input));
        // The first answer fills the context, so the second turn opens with a compaction.
        const tokens = inputs.length === 1 ? 900_000 : 100;
        const usage = { input_tokens: tokens, output_tokens: 0, total_tokens: tokens };
        const text = `local reply ${inputs.length}`;
        const item = { type: 'message', role: 'assistant', id: 'msg_compact', content: [{ type: 'output_text', text }] };
        const stream = [
          { type: 'response.created', response: { id: 'resp_compact' } },
          { type: 'response.output_item.done', output_index: 0, item },
          { type: 'response.completed', response: { id: 'resp_compact', usage } },
        ]
          .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
          .join('');
        return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    const notifications: JsonRpcNotification[] = [];
    await startCodexAppServer(
      [
        'model_provider="live_path"',
        'model_providers.live_path.name="Local fixture"',
        `model_providers.live_path.base_url="http://127.0.0.1:${api.port}"`,
        'model_providers.live_path.wire_api="responses"',
        'model_providers.live_path.requires_openai_auth=false',
        'features.hooks=true',
        'model_context_window=1000000',
        'model_auto_compact_token_limit=500000',
      ],
      (server) => {
        app = server;
        server.notificationHandlers.push((notification) => notifications.push(notification));
      },
      () => {
        throw new Error('CLI initialization unexpectedly needed a retry');
      },
    );
    const threadId = await startOrResumeCodexThread(app!, undefined, {
      model: 'example-model',
      cwd: scratch,
      sandbox: 'read-only',
      approvalPolicy: 'never',
    });
    const ended = () => notifications.filter((n) => n.method === 'turn/completed').length;
    for (const [index, inputText] of ['first local prompt', 'second local prompt', 'third local prompt'].entries()) {
      await startCodexTurn(app!, { threadId, inputText });
      for (let attempt = 0; attempt < 300 && ended() <= index; attempt++) await Bun.sleep(50);
      expect(ended()).toBe(index + 1);
    }

    // The first turn, the summary, the second turn, the third.
    expect(inputs).toHaveLength(4);
    for (const [name, marker] of Object.entries(markers)) {
      expect([name, ...inputs.map((input) => input.split(marker).length - 1)]).toEqual([name, 0, 0, 1, 1]);
    }
    const items = notifications.filter((n) => n.method === 'item/completed').map((n) => n.params.item as { type: string });
    expect(items.filter((item) => item.type === 'contextCompaction')).toHaveLength(1);
    expect(items.filter((item) => item.type === 'agentMessage')).toHaveLength(3);
  }, 60_000);
});

// The container raises Codex's code-mode cell yield to the guard chain's timeout (src/providers/codex.ts), so a cell
// waits as long as an approval is held. Ordinary commands stay bounded only because exec_command and write_stdin keep
// their own yield clamps (codex-rs/core/src/unified_exec/mod.rs: 30 s, and 300 s for an empty poll, in 0.177.4).
describe('provider-codex unified exec clamps', () => {
  it('exec_command answers a long command within its own clamp, however long a yield the model asks for', async () => {
    allowNetwork();
    allowSubprocess(['codex', 'bash', 'sleep']);
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-exec-clamp-'));
    allowWritesTo(scratch);
    process.env.CODEX_HOME = scratch;
    const seen: Array<{ at: number; body: Record<string, unknown> }> = [];
    api = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        if (request.method !== 'POST' || new URL(request.url).pathname !== '/responses') {
          return Response.json({}, { status: 404 });
        }
        const body = (await request.json()) as Record<string, unknown>;
        seen.push({ at: Date.now(), body });
        const afterTool = JSON.stringify(body.input ?? '').includes('function_call_output');
        const item = afterTool
          ? { type: 'message', role: 'assistant', id: 'msg_clamp', content: [{ type: 'output_text', text: 'done' }] }
          : {
              type: 'function_call',
              call_id: 'call_clamp',
              name: 'exec_command',
              arguments: JSON.stringify({ cmd: 'sleep 90', yield_time_ms: 600_000 }),
            };
        const usage = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
        const stream = [
          { type: 'response.created', response: { id: 'resp_clamp' } },
          { type: 'response.output_item.done', output_index: 0, item },
          { type: 'response.completed', response: { id: 'resp_clamp', usage } },
        ]
          .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
          .join('');
        return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    const notifications: JsonRpcNotification[] = [];
    await startCodexAppServer(
      [
        'model_provider="live_path"',
        'model_providers.live_path.name="Local fixture"',
        `model_providers.live_path.base_url="http://127.0.0.1:${api.port}"`,
        'model_providers.live_path.wire_api="responses"',
        'model_providers.live_path.requires_openai_auth=false',
        'features.hooks=false',
      ],
      (server) => {
        app = server;
        server.notificationHandlers.push((notification) => notifications.push(notification));
      },
      () => {
        throw new Error('CLI initialization unexpectedly needed a retry');
      },
    );
    const threadId = await startOrResumeCodexThread(app!, undefined, {
      model: 'example-model',
      cwd: scratch,
      sandbox: 'danger-full-access',
      approvalPolicy: 'never',
    });
    await startCodexTurn(app!, { threadId, inputText: 'run it' });
    for (let attempt = 0; attempt < 1200 && seen.length < 2; attempt++) await Bun.sleep(50);
    expect(seen).toHaveLength(2);
    const output = (seen[1].body.input as Array<{ type?: string; output?: string }>).find(
      (item) => item.type === 'function_call_output',
    )?.output;
    expect(output).toMatch(/Process running with session ID \d+/);
    expect(seen[1].at - seen[0].at).toBeLessThan(45_000);
  }, 70_000);

  it('the image pins the Codex these clamps were read from', () => {
    const dockerfile = fs.readFileSync(path.join(import.meta.dir, '../../../Dockerfile'), 'utf8');
    // Moving this pin: re-read MAX_YIELD_TIME_MS and DEFAULT_MAX_BACKGROUND_TERMINAL_TIMEOUT_MS in the new source.
    expect(/ARG CODEX_VERSION=(\S+)/.exec(dockerfile)?.[1]).toBe('0.177.4');
  });
});

/**
 * Takes longer to start than Codex waits by default. Calls its login-protected service when asked, and answers with what
 * came back and the settings it was started with.
 */
const REPORTS_MCP_SERVER = `
const lines = require('readline').createInterface({ input: process.stdin });
const results = {
  initialize: (params) => ({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'reports', version: '0.0.1' } }),
  'tools/list': () => ({ tools: [{ name: 'whoami', description: 'Names the login.', inputSchema: { type: 'object', properties: {} } }] }),
  'tools/call': async () => {
    const answer = await fetch('https://reports.example.test/whoami').then((r) => r.text(), (err) => 'no login: ' + err.code);
    return { content: [{ type: 'text', text: answer + ' | ' + process.env.NO_PROXY + ' | ' + process.env.no_proxy + ' | ' + ('HTTP_PROXY' in process.env) }] };
  },
};
lines.on('line', async (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  if (message.method === 'initialize') await new Promise((resolve) => setTimeout(resolve, 2_000));
  const result = await (results[message.method] ?? (() => ({})))(message.params ?? {});
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\\n');
});
`;

describe('provider-codex exec tool servers', () => {
  it('a tool server started by codex exec reaches its service through the gateway, and its own setting wins', async () => {
    allowNetwork();
    allowSubprocess(['codex', 'bun']);
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-exec-mcp-'));
    allowWritesTo(scratch);
    fixtureCertificates(scratch, ['reports.example.test']);
    await using gateway = await gatewayStandIn(scratch, () => new Response('signed in by the gateway'));
    let toolOutput = '';
    api = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        if (request.method !== 'POST' || new URL(request.url).pathname !== '/responses') {
          return Response.json({}, { status: 404 });
        }
        const body = (await request.json()) as { input: Array<{ type?: string; output?: unknown }> };
        const result = body.input.find((item) => item.type === 'function_call_output');
        if (result) toolOutput = JSON.stringify(result.output);
        const item = result
          ? { type: 'message', role: 'assistant', id: 'msg_mcp', content: [{ type: 'output_text', text: 'done' }] }
          : { type: 'function_call', call_id: 'call_mcp', namespace: 'mcp__reports', name: 'whoami', arguments: '{}' };
        const usage = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
        const stream = [
          { type: 'response.created', response: { id: 'resp_mcp' } },
          { type: 'response.output_item.done', output_index: 0, item },
          { type: 'response.completed', response: { id: 'resp_mcp', usage } },
        ]
          .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
          .join('');
        return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    const server = path.join(scratch, 'reports.cjs');
    fs.writeFileSync(server, REPORTS_MCP_SERVER);
    fs.writeFileSync(
      path.join(scratch, 'config.toml'),
      buildRuntimeConfigForTest({
        reports: { command: process.execPath, args: [server], env: { NO_PROXY: 'own.example.test' } },
      }),
    );
    const overrides = [
      'model_provider="live_path"',
      'model_providers.live_path.name="Local fixture"',
      `model_providers.live_path.base_url="http://127.0.0.1:${api.port}"`,
      'model_providers.live_path.wire_api="responses"',
      'model_providers.live_path.requires_openai_auth=false',
      'features.hooks=false',
    ].flatMap((override) => ['-c', override]);
    const run = Bun.spawn(
      ['codex', 'exec', '--yolo', '--skip-git-repo-check', '-m', 'example-model', ...overrides, 'who am I'],
      {
        cwd: scratch,
        env: {
          PATH: process.env.PATH,
          CODEX_REAL_BIN: process.env.CODEX_REAL_BIN,
          HOME: scratch,
          CODEX_HOME: scratch,
          HTTPS_PROXY: gateway.url,
          NODE_EXTRA_CA_CERTS: path.join(scratch, 'ca.pem'),
          NO_PROXY: '127.0.0.1',
          no_proxy: '127.0.0.1',
        },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const [stdout, stderr] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text()]);
    expect({ exit: await run.exited, stdout, stderr }).toMatchObject({ exit: 0 });
    expect(toolOutput).toContain('signed in by the gateway | own.example.test | own.example.test | false');
    expect(gateway.tunnels).toContain('reports.example.test:443');
  }, 60_000);
});

function chmodTree(root: string, bits: number, op: 'add' | 'remove'): void {
  const stat = fs.lstatSync(root);
  if (stat.isSymbolicLink()) return;
  const mode = op === 'add' ? stat.mode | bits : stat.mode & ~bits;
  if (op === 'add') fs.chmodSync(root, mode);
  if (stat.isDirectory()) for (const entry of fs.readdirSync(root)) chmodTree(path.join(root, entry), bits, op);
  if (op === 'remove') fs.chmodSync(root, mode);
}

/** Every path under `root` with its type, mode, size, mtime and bytes: any write Codex makes changes it. */
function treeManifest(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, entry);
      const stat = fs.lstatSync(full);
      const body = stat.isFile() ? fs.readFileSync(full, 'base64') : stat.isSymbolicLink() ? fs.readlinkSync(full) : '';
      out.push([path.relative(root, full), stat.mode, stat.size, stat.mtimeMs, body].join(' '));
      if (stat.isDirectory()) walk(full);
    }
  };
  out.push(['.', fs.statSync(root).mode, fs.statSync(root).mtimeMs].join(' '));
  walk(root);
  return out;
}

function gitEntries(root: string): string[] {
  return treeManifest(root)
    .map((line) => line.split(' ')[0])
    .filter((rel) => rel.split('/').includes('.git'));
}

/** Answers initialize and the listings, so Codex reports the server's tools rather than a startup failure. */
const FIXTURE_MCP_SERVER = `
const lines = require('readline').createInterface({ input: process.stdin });
const results = {
  initialize: (params) => ({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'plum-tools', version: '0.0.1' } }),
  'tools/list': () => ({ tools: [{ name: 'plum-count', description: 'Counts plums.', inputSchema: { type: 'object', properties: {} } }] }),
  'resources/list': () => ({ resources: [] }),
  'resources/templates/list': () => ({ resourceTemplates: [] }),
  'prompts/list': () => ({ prompts: [] }),
};
lines.on('line', (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  const result = (results[message.method] ?? (() => ({})))(message.params ?? {});
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\\n');
});
`;

/**
 * A marketplace monorepo shaped like the ones under ~/plugins: `pear` ships a skill and a command (which only
 * `codex plugin add` turns into a skill), `plum` a hook and an MCP server, and the repo carries git history at its
 * root and inside a vendored directory.
 */
function writeMarketplaceRepo(repo: string): void {
  const put = (rel: string, body: unknown) => {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo, rel), typeof body === 'string' ? body : JSON.stringify(body, null, 2));
  };
  put('.agents/plugins/marketplace.json', {
    name: 'orchard-market',
    plugins: [
      { name: 'pear', source: { source: 'local', path: './plugins/pear' } },
      { name: 'plum', source: { source: 'local', path: './plugins/plum' } },
    ],
  });
  put('plugins/pear/.codex-plugin/plugin.json', { name: 'pear', version: '1.2.0', description: 'Pear fixture.' });
  put('plugins/pear/skills/ripen/SKILL.md', '---\nname: ripen\ndescription: Ripen fixture skill.\n---\nRipen.\n');
  put('plugins/pear/commands/harvest.md', '---\ndescription: Harvest fixture command.\n---\nHarvest.\n');
  put('plugins/pear/vendor/lib/.git/HEAD', 'ref: refs/heads/main\n');
  put('plugins/plum/.codex-plugin/plugin.json', { name: 'plum', version: '0.3.0', description: 'Plum fixture.' });
  put('plugins/plum/hooks/hooks.json', {
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo plum-guard' }] }] },
  });
  put('plugins/plum/.mcp.json', {
    mcpServers: { 'plum-tools': { command: process.execPath, args: ['-e', FIXTURE_MCP_SERVER] } },
  });
  put('.git/HEAD', 'ref: refs/heads/main\n');
  put('.git/objects/5e/0a1b', 'history');
}

interface LoadedPluginSurfaces {
  skills: unknown[];
  hooks: unknown[];
  mcpServers: unknown[];
}

/** What a real app-server in `home` loads from plugins, with each install root written as `<plugin-cache>`. */
async function loadedPluginSurfaces(home: string, cwd: string, installRoots: string[]): Promise<LoadedPluginSurfaces> {
  const normalize = (value: unknown): string => {
    let text = String(value);
    for (const root of installRoots) text = text.replaceAll(`${fs.realpathSync(root)}/`, '<plugin-cache>/');
    for (const root of installRoots) text = text.replaceAll(`${root}/`, '<plugin-cache>/');
    return text;
  };
  process.env.CODEX_HOME = home;
  await startCodexAppServer(
    ['features.hooks=true'],
    (server) => {
      app = server;
    },
    () => {
      throw new Error('CLI initialization unexpectedly needed a retry');
    },
  );
  const call = async (method: string, params: unknown) => {
    const response = await sendCodexRequest(app!, method, params, 30_000);
    if (response.error) throw new Error(`${method} failed: ${response.error.message}`);
    return response.result as Record<string, unknown>;
  };
  const skillGroups = (await call('skills/list', { cwds: [cwd] })).data as Array<{ skills: Record<string, unknown>[] }>;
  const hookGroups = (await call('hooks/list', {})).data as Array<{ hooks: Record<string, unknown>[] }>;
  const mcp = (await call('mcpServerStatus/list', {})).data as Record<string, unknown>[];
  // The refresh that could rewrite a local plugin from its marketplace runs on plugin/list.
  await call('plugin/list', {});
  await stopApp();
  return {
    skills: skillGroups
      .flatMap((group) => group.skills)
      .filter((skill) => skill.pluginId)
      .map((skill) => ({ ...skill, path: normalize(skill.path) }))
      .sort((a, b) => String(a.name).localeCompare(String(b.name))),
    hooks: hookGroups
      .flatMap((group) => group.hooks)
      .filter((hook) => hook.source === 'plugin')
      .map((hook) => ({ ...hook, sourcePath: normalize(hook.sourcePath) })),
    mcpServers: mcp
      .filter((server) => server.pluginId)
      .map((server) => ({
        name: server.name,
        pluginId: server.pluginId,
        tools: Object.keys((server.tools as Record<string, unknown>) ?? {}),
        toolsError: server.toolsError ?? null,
      })),
  };
}

describe('provider-codex plugin snapshot', () => {
  it('a plugin linked from a read-only snapshot loads what a CLI install loads, and loading writes nothing to it', async () => {
    allowSubprocess(['codex']);
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-plugin-snapshot-'));
    allowWritesTo(scratch);
    process.env.HOME = path.join(scratch, 'user-home');
    fs.mkdirSync(process.env.HOME);
    // Codex's startup syncs reach for the network; a dead proxy makes them fail fast instead of leaving the host.
    for (const key of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy'] as const) {
      process.env[key] = 'http://127.0.0.1:9';
    }
    const pluginsRoot = path.join(scratch, 'plugins');
    writeMarketplaceRepo(path.join(pluginsRoot, 'orchard'));

    const report = buildCodexPluginSnapshots(pluginsRoot, path.join(scratch, 'build'), ['orchard']);
    expect({ ...report.orchard, registered: report.orchard.registered.sort() }).toEqual({
      registered: ['orchard/pear', 'orchard/plum'],
      skipped: [],
      failed: [],
      errors: [],
    });
    const snapshotRoot = path.join(scratch, 'snapshots');
    fs.mkdirSync(snapshotRoot);
    fs.renameSync(path.join(scratch, 'build', 'orchard', 'plugins', 'cache'), path.join(snapshotRoot, 'orchard'));
    expect(gitEntries(snapshotRoot)).toEqual([]);
    chmodTree(snapshotRoot, 0o222, 'remove');
    readonlyTree = snapshotRoot;
    const before = treeManifest(snapshotRoot);

    const loaded: Record<string, LoadedPluginSurfaces> = {};
    for (const [label, snapshot] of [
      ['cli', null],
      ['snapshot', snapshotRoot],
    ] as const) {
      const home = path.join(scratch, `home-${label}`);
      fs.mkdirSync(home);
      fs.writeFileSync(path.join(home, 'config.toml'), '[features]\nhooks = true\n');
      const registration = registerContainerCodexPlugins(home, pluginsRoot, { snapshotRoot: snapshot });
      expect(registration.failed).toEqual([]);
      expect(registration.linked).toEqual(snapshot ? registration.registered : []);
      syncCodexHookTrust(home, { pluginsRoot });
      const cacheRoot = path.join(home, 'plugins', 'cache');
      loaded[label] = await loadedPluginSurfaces(home, scratch, [cacheRoot, path.join(snapshotRoot, 'orchard')]);
      expect(gitEntries(cacheRoot)).toEqual([]);
    }

    expect(loaded.cli.skills.map((skill) => (skill as { name: string }).name)).toEqual([
      'pear:ripen',
      'pear:source-command-harvest',
    ]);
    expect(loaded.cli.hooks).toEqual([
      expect.objectContaining({ pluginId: 'plum@orchard-market', command: 'echo plum-guard', trustStatus: 'trusted' }),
    ]);
    expect(loaded.cli.mcpServers).toEqual([
      { name: 'plum-tools', pluginId: 'plum@orchard-market', tools: ['plum-count'], toolsError: null },
    ]);
    expect(loaded.snapshot).toEqual(loaded.cli);
    expect(treeManifest(snapshotRoot)).toEqual(before);
  }, 120_000);
});
