import { Database } from 'bun:sqlite';
import { expect } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { allowSubprocess, allowWritesTo } from '../../../test-hermeticity.js';
import layout from '../../opencode2-layout.json' with { type: 'json' };

export const CENTRAL_DB = '/workspace/central.db';

export function denialProjection(rows: readonly { slug: string; reason?: string }[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc2-central-'));
  allowWritesTo(dir);
  const file = path.join(dir, 'central.db');
  const db = new Database(file);
  db.run('CREATE TABLE denied_models (provider TEXT, slug TEXT, reason TEXT)');
  for (const row of rows) db.run("INSERT INTO denied_models VALUES ('opencode', ?, ?)", [row.slug, row.reason ?? null]);
  db.close();
  return { dir, file };
}

// CI's setup-node installs Node outside /usr/bin, and under bun test process.execPath is Bun.
function hostNode(): string {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, 'node');
    if (fs.existsSync(candidate)) return fs.realpathSync(candidate);
  }
  throw new Error('No node executable on PATH to bind into the OpenCode 2 sandbox');
}

export function runIsolated(
  app: string,
  env: Record<string, string>,
  readonly: [string, string][],
  args: string[],
  state?: string,
  timeout = 135000,
  setenv: Record<string, string> = {},
  writable: [string, string][] = [],
) {
  allowSubprocess(['bwrap']);
  const projection = readonly.some(([, target]) => target === CENTRAL_DB) ? undefined : denialProjection([]);
  try {
    execFileSync(
      'bwrap',
      [
        '--unshare-user',
        '--unshare-net',
        '--unshare-pid',
        '--die-with-parent',
        '--new-session',
        '--ro-bind',
        '/usr',
        '/usr',
        '--symlink',
        'usr/bin',
        '/bin',
        '--symlink',
        'usr/lib',
        '/lib',
        '--symlink',
        'usr/lib64',
        '/lib64',
        '--dev',
        '/dev',
        '--proc',
        '/proc',
        '--tmpfs',
        '/tmp',
        '--dir',
        '/etc',
        '--ro-bind',
        process.execPath,
        '/tools/bun',
        ...(state
          ? [
              '--tmpfs',
              '/workspace',
              '--tmpfs',
              '/usr/local/bin',
              '--ro-bind',
              process.execPath,
              '/usr/local/bin/bun',
              '--ro-bind',
              hostNode(),
              '/usr/local/bin/node',
              '--bind',
              state,
              layout.state,
            ]
          : []),
        ...readonly.flatMap(([source, target]) => ['--ro-bind', source, target]),
        ...writable.flatMap(([source, target]) => ['--bind', source, target]),
        ...(projection ? ['--ro-bind', projection.file, CENTRAL_DB] : []),
        ...Object.entries(setenv).flatMap(([key, value]) => ['--setenv', key, value]),
        '--chdir',
        app,
        '--',
        '/tools/bun',
        ...args,
      ],
      { stdio: 'inherit', timeout, env },
    );
  } finally {
    if (projection) fs.rmSync(projection.dir, { recursive: true, force: true });
  }
}

export function chatStream(text: string) {
  return new Response(chunk({ role: 'assistant', content: text }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  });
}

function chunk(delta: object, finish_reason: string | null, usage?: object) {
  const choices = [{ index: 0, delta, finish_reason }];
  return (
    'data: ' +
    JSON.stringify({
      id: 'chatcmpl-sample',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'gpt-fixture',
      choices,
      usage,
    }) +
    '\n\n'
  );
}

export async function pinnedClient(cli: string, clientRoot: string, cwd: string, env: NodeJS.ProcessEnv) {
  expect(JSON.parse(fs.readFileSync(path.join(clientRoot, 'package.json'), 'utf8'))).toMatchObject({
    name: '@opencode/client',
    version: '2.5.1',
  });
  expect(execFileSync(cli, ['--version'], { cwd, env, encoding: 'utf8', timeout: 10000 }).trim()).toBe(
    'opencode v2.5.1',
  );
  return (await import(path.join(clientRoot, 'dist/promise/index.js'))).OpenCode;
}

export function loopbackModel(calls: [string, object][], nested = false, metered = false) {
  const titleStarted = Promise.withResolvers<void>();
  const releaseTitle = Promise.withResolvers<void>();
  const generationStarted = Promise.withResolvers<void>();
  const releaseGeneration = Promise.withResolvers<void>();
  const overlapStarted = Promise.withResolvers<void>();
  const releaseAnswer = Promise.withResolvers<void>();
  const releaseSaffron = Promise.withResolvers<void>();
  const retrySummary = Promise.withResolvers<void>();
  const releaseSummary = Promise.withResolvers<void>();
  const results: string[] = [];
  const systems: string[] = [];
  const history: string[] = [];
  const params: unknown[] = [];
  const bills: { position: number; model: string; at: string; usage: Record<string, unknown> }[] = [];
  const fixture = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== '/v1/chat/completions') return new Response(null, { status: 404 });
      const zipped = req.headers.get('content-encoding') === 'gzip';
      const body = (
        zipped
          ? JSON.parse(new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await req.arrayBuffer()))))
          : await req.json()
      ) as {
        model: string;
        stream?: boolean;
        tools?: { function: { name: string } }[];
        temperature?: number;
        reasoning_effort?: string;
        messages: Array<{ role: string; content: string }>;
      };
      const position = params.length;
      params.push([zipped, body.model, body.temperature, body.reasoning_effort]);
      const last = body.messages.at(-1)!;
      if (last.role === 'tool') results.push(last.content);
      systems.push(JSON.stringify(body.messages.filter((m) => m.role === 'system')));
      history.push(JSON.stringify(body.messages.filter((m) => m.role !== 'system')));
      // Title requests can stream the same user input but cannot call tools.
      const canLaunch = last.role === 'user' && body.tools?.some((t) => t.function?.name === 'subagent');
      // The saffron child waits for release, starts a background shell, then answers once the shell reports back.
      const saffron = body.messages.some(
        (m) => m.role === 'user' && JSON.stringify(m.content).includes('prompt saffron'),
      );
      let saffronCall: [string, object] | undefined;
      let answer = 'finished';
      if (saffron && body.tools?.length) {
        if (last.role === 'user' && JSON.stringify(last.content).includes('prompt saffron')) {
          await releaseSaffron.promise;
          saffronCall = [
            'shell',
            { command: 'sleep 2; echo saffron-done', description: 'Saffron build', background: true },
          ];
        } else
          answer = JSON.stringify(last.content).includes('saffron-done') ? 'answer saffron' : 'waiting for saffron';
      }
      const call = saffron
        ? saffronCall
        : calls[0]?.[0] === 'subagent'
          ? canLaunch
            ? calls.shift()
            : undefined
          : calls[results.length];
      let cost: number | undefined;
      if (last.role === 'user') {
        const text = JSON.stringify(last.content);
        if (metered && text.includes('copper marigold') && !body.tools?.length) {
          titleStarted.resolve();
          await releaseTitle.promise;
          answer = 'Marigold';
          cost = 0.0625;
        } else if (metered && text.includes('copper marigold')) {
          await Promise.race([titleStarted.promise, Bun.sleep(5000)]);
        } else if (metered && text.includes('delayed magnolia')) {
          generationStarted.resolve();
          await releaseGeneration.promise;
          answer = 'magnolia';
          cost = 0.125;
        } else if (metered && text.includes('immediate jasmine')) {
          answer = 'jasmine';
          cost = 0.25;
        } else if (text.includes('prompt amber')) {
          overlapStarted.resolve();
          await releaseAnswer.promise;
          answer = 'answer amber';
        } else if (text.includes('prompt cobalt')) answer = 'answer cobalt';
        else if (text.includes('check the orchid mailbox')) answer = '<message to="here">orchid received</message>';
        else if (metered && text.includes('previous response did not fill in the required summary template')) {
          retrySummary.resolve();
          await releaseSummary.promise;
          answer = '## Objective\nFinish the sample.';
        }
      }
      const delta = call
        ? {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call_' + results.length,
                type: 'function',
                function: { name: call[0], arguments: JSON.stringify(call[1]) },
              },
            ],
          }
        : { role: 'assistant', content: answer };
      const usage = metered
        ? {
            cost,
            prompt_tokens: 105 + 10 * position,
            completion_tokens: 12,
            total_tokens: 117 + 10 * position,
            prompt_tokens_details: { cached_tokens: 3, cache_write_tokens: 2 },
            completion_tokens_details: { reasoning_tokens: 2 },
          }
        : undefined;
      if (usage && !req.signal.aborted)
        bills.push({
          position,
          model: body.model,
          at: new Date().toISOString(),
          usage,
        });
      if (metered && !body.stream)
        return Response.json({
          id: 'chatcmpl-sample',
          object: 'chat.completion',
          created: 1,
          model: 'gpt-wire',
          choices: [{ index: 0, message: delta, finish_reason: 'stop' }],
          usage,
        });
      const filtered = metered && JSON.stringify(last.content).includes('filtered fixture');
      const finish = filtered ? 'content_filter' : call ? 'tool_calls' : 'stop';
      return new Response(chunk(delta, null) + chunk({}, finish, usage) + 'data: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  });
  const config = {
    permissions: [{ action: '*', resource: '*', effect: 'allow' }],
    providers: {
      subq: {
        name: 'Sample',
        env: ['FIXTURE_KEY'],
        package: '@opencode/ai/providers/openai-compatible',
        settings: { encoding: nested ? 'gzip' : 'none', baseURL: `http://127.0.0.1:${fixture.port}/v1` },
        models: {
          'gpt-fixture': {
            name: 'Fixture',
            modelID: 'gpt-wire',
            ...(metered ? { cost: { input: 2, output: 4, cache: { read: 1, write: 3 } } } : {}),
            capabilities: { tools: true },
            variants: ['medium', 'low'].map((id) => ({
              id,
              settings: { reasoningEffort: id, temperature: 0.5 },
            })),
          },
        },
      },
    },
    model: 'subq/gpt-fixture',
  };

  return {
    config,
    results,
    systems,
    history,
    params,
    bills,
    titleStarted,
    releaseTitle,
    generationStarted,
    releaseGeneration,
    overlapStarted,
    releaseAnswer,
    releaseSaffron,
    retrySummary,
    releaseSummary,
    async [Symbol.asyncDispose]() {
      await fixture.stop(true);
    },
  };
}

/** They outlive the conservation probe's one-day clock jump. */
export function fixtureCertificates(dir: string, hosts: readonly string[]) {
  allowSubprocess(['openssl']);
  const ssl = (args: string[]) =>
    execFileSync('/usr/bin/openssl', args, { cwd: dir, env: { PATH: '/usr/bin:/bin' }, stdio: 'pipe', timeout: 30000 });
  const ec = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'];
  ssl(['req', '-x509', ...ec, '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '7', '-subj', '/CN=Fixture CA']);
  ssl(['req', ...ec, '-keyout', 'leaf.key', '-out', 'leaf.csr', '-subj', '/CN=fixture']);
  fs.writeFileSync(
    path.join(dir, 'leaf.cnf'),
    'subjectAltName=' + hosts.map((host) => 'DNS:' + host).join(',') + '\nextendedKeyUsage=serverAuth\n',
  );
  ssl(
    ['x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial'].concat([
      '-out',
      'leaf.pem',
      '-days',
      '7',
      '-extfile',
      'leaf.cnf',
    ]),
  );
  fs.rmSync(path.join(dir, 'ca.key'));
}

export async function gatewayStandIn(certificates: string, handle: (request: Request) => Response | Promise<Response>) {
  const tunnels: string[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    tls: {
      key: fs.readFileSync(path.join(certificates, 'leaf.key'), 'utf8'),
      cert: fs.readFileSync(path.join(certificates, 'leaf.pem'), 'utf8'),
    },
    fetch: handle,
  });
  const proxy = net.createServer((socket) => {
    let head = Buffer.alloc(0);
    const read = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) return;
      socket.off('data', read);
      const target = /^CONNECT (\S+) HTTP\/1\.[01]\r\n/.exec(head.toString('latin1'))?.[1];
      if (!target) return void socket.end('HTTP/1.1 405 Method Not Allowed\r\n\r\n');
      tunnels.push(target);
      const upstream = net.connect(server.port!, '127.0.0.1', () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        upstream.write(head.subarray(end + 4));
        socket.pipe(upstream).pipe(socket);
      });
      for (const [from, to] of [
        [upstream, socket],
        [socket, upstream],
      ])
        from.on('error', () => to.destroy()).on('close', () => to.destroy());
    };
    socket.on('data', read);
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  return {
    tunnels,
    url: 'http://127.0.0.1:' + (proxy.address() as net.AddressInfo).port,
    async [Symbol.asyncDispose]() {
      await new Promise((resolve) => proxy.close(resolve));
      await server.stop(true);
    },
  };
}

export async function forwardTo(origin: string, request: Request) {
  const { pathname, search } = new URL(request.url);
  const headers = new Headers(request.headers);
  headers.delete('host');
  headers.delete('content-length');
  return fetch(origin + pathname + search, {
    method: request.method,
    headers,
    body: await request.arrayBuffer(),
    signal: request.signal,
  });
}
