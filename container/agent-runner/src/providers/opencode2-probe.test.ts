import { expect, it } from 'bun:test';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';

import { allowNetwork, allowSubprocess, allowWritesTo } from '../test-hermeticity.js';
import { openCode2Plugins } from './opencode2-plugins.js';

const { OC2_PROBE_CLI: cli, OC2_PROBE_CLIENT: clientRoot, OC2_PROBE_BOOTSTRAP: bootstrap } = process.env;

const isolated = process.env.OC2_PROBE_ISOLATED === '1';
const enabled = Boolean(cli || clientRoot || bootstrap);

it.skipIf(!enabled || isolated)(
  'runs both probe modes with private mounts and loopback only',
  () => {
    if (!cli || !clientRoot || !bootstrap)
      throw new Error('Set OC2_PROBE_CLI, OC2_PROBE_CLIENT and OC2_PROBE_BOOTSTRAP together');
    allowSubprocess(['bwrap']);
    const modules = path.resolve(clientRoot, '../..');
    if (
      path.join(modules, '@opencode/client') !== path.resolve(clientRoot) ||
      path.basename(modules) !== 'node_modules'
    )
      throw new Error('Expected an isolated node_modules/@opencode/client installation');
    const mounts = ['plugins/workflow/hooks', 'plugins/comment-rule', 'integrations/opencode2/comment-rule'];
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
        '--ro-bind',
        cli,
        '/tools/opencode2',
        '--ro-bind',
        modules,
        '/tools/node_modules',
        '--ro-bind',
        path.resolve(import.meta.dir, '..'),
        '/runner/src',
        ...mounts.flatMap((dir) => ['--ro-bind', path.join(bootstrap, dir), '/bootstrap/' + dir]),
        '--chdir',
        '/runner',
        '--',
        '/tools/bun',
        'test',
        '--preload',
        './src/test-hermeticity.ts',
        './src/providers/opencode2-probe.test.ts',
      ],
      {
        stdio: 'inherit',
        timeout: 135000,
        env: {
          HOME: '/tmp',
          PATH: '/tools:/usr/bin:/bin',
          OC2_PROBE_ISOLATED: '1',
          OC2_PROBE_CLI: '/tools/opencode2',
          OC2_PROBE_CLIENT: '/tools/node_modules/@opencode/client',
          OC2_PROBE_BOOTSTRAP: '/bootstrap',
        },
      },
    );
  },
  140000,
);

const mcpFixture = `
import { createInterface } from 'node:readline';
const env = process.env;
for await (const line of createInterface({ input: process.stdin })) {
  const {id,method,params}=JSON.parse(line);
  if (id === undefined) continue;
  let result;
  if (method === 'initialize') result = {protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'catalog',version:'1.0'}};
  else if (method === 'tools/list') result = {tools:[{name:'inspect',description:'Report exclusions',inputSchema:{type:'object',properties:{}}}]};
  else if (method === 'tools/call' && params.name === 'inspect') {
    const text=[env.EPOCH,env.NO_PROXY,env.no_proxy,'OPENCODE_PASSWORD' in env,'OPENCODE_SERVER_PASSWORD' in env].join(':');
    result = {content:[{type:'text',text}]};
  }
  console.log(JSON.stringify({jsonrpc:'2.0',id,...(result ? {result} : {error:{code:-32601,message:'Unknown method'}})}));
}
`;

async function feedbackFixture(root: string, bootstrap: string) {
  const capabilities = path.join(root, 'capabilities.json');
  const lane = { target: 'sample', roles: ['TEST_ROLE'] };
  fs.writeFileSync(capabilities, JSON.stringify({ session: { services: [{ approvedRun: [lane] }] } }));
  // Set the in-process test seam in the CLI's plugin graph. The workspace cannot select the capability snapshot.
  const dir = path.join(root, 'opencode2-runner');
  fs.mkdirSync(dir);
  fs.writeFileSync(
    path.join(dir, 'index.ts'),
    [
      `import { setCapabilitiesPathForTest } from ${JSON.stringify(path.resolve(import.meta.dir, '../approved-run-hint.ts'))};`,
      `setCapabilitiesPathForTest(${JSON.stringify(capabilities)});`,
      `export {default} from ${JSON.stringify(path.join(import.meta.dir, 'opencode2-runner/index.ts'))};`,
    ].join('\n'),
  );
  const verifier = path.join(root, 'opencode2-plugins.ts');
  fs.copyFileSync(path.join(import.meta.dir, 'opencode2-plugins.ts'), verifier);
  return (await import(verifier)).openCode2Plugins(bootstrap, true) as ReturnType<typeof openCode2Plugins>;
}

function chunk(delta: object, finish_reason: string | null) {
  const choices = [{ index: 0, delta, finish_reason }];
  return (
    'data: ' +
    JSON.stringify({
      id: 'chatcmpl-sample',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'gpt-fixture',
      choices,
    }) +
    '\n\n'
  );
}

for (const nested of [false, true]) {
  it.skipIf(!isolated)(
    `standalone lease and ${nested ? 'nested' : 'direct'} dispatch on 2.5.1`,
    async () => {
      if (!cli || !clientRoot || !bootstrap)
        throw new Error('Set OC2_PROBE_CLI, OC2_PROBE_CLIENT and OC2_PROBE_BOOTSTRAP together');
      expect(Object.keys(os.networkInterfaces())).toEqual(['lo']);
      expect(fs.readdirSync('/etc')).toEqual([]);
      allowSubprocess([cli]);
      allowNetwork();
      expect(JSON.parse(fs.readFileSync(path.join(clientRoot, 'package.json'), 'utf8'))).toMatchObject({
        name: '@opencode/client',
        version: '2.5.1',
      });
      const { OpenCode } = await import(path.join(clientRoot, 'dist/promise/index.js'));
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc2-plugins-'));
      allowWritesTo(root);
      const cwd = path.join(root, 'workspace');
      fs.mkdirSync(cwd);
      const file = path.join(root, 'instructions');
      const marker = 'Use the violet fixture.';
      fs.writeFileSync(file, marker, { mode: 0o600 });
      const plan = openCode2Plugins(bootstrap, true);
      const mcpFile = path.join(root, 'catalog.mjs');
      fs.writeFileSync(mcpFile, mcpFixture);
      const mcp = (environment: Record<string, string>) => ({
        servers: {
          catalog: {
            type: 'local',
            protocol: 'legacy',
            command: [process.execPath, mcpFile],
            codemode: false,
            environment,
          },
        },
      });
      const shellEnv: [string, object] = [
        'shell',
        {
          command:
            'printf "%s:%s:%s:%s" "$NO_PROXY" "$no_proxy" "${OPENCODE_PASSWORD+present}" "${OPENCODE_SERVER_PASSWORD+present}"',
        },
      ];
      const patchText = '*** Begin Patch\n*** Add File: package-lock.json\n+fixture\n*** End Patch';
      const calls: [string, object][] = nested
        ? [
            ['execute', { code: 'await tools.shell({command:"git worktree prune"})' }],
            ['execute', { code: 'await tools.shell({command:"eval true"})' }],
            ['execute', { code: `await tools.patch(${JSON.stringify({ patchText })})` }],
          ]
        : [
            ['shell', { command: 'git worktree prune' }],
            ['shell', { command: "eval 'echo sample'" }],
            ['patch', { patchText }],
            shellEnv,
            ['catalog_inspect', {}],
          ];
      const results: string[] = [];
      const systems: string[] = [];
      const params: unknown[] = [];
      try {
        using fixture = Bun.serve({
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
              temperature?: number;
              reasoning_effort?: string;
              messages: Array<{ role: string; content: string }>;
            };
            params.push([zipped, body.model, body.temperature, body.reasoning_effort]);
            const last = body.messages.at(-1)!;
            if (last.role === 'tool') results.push(last.content);
            systems.push(JSON.stringify(body.messages.filter((m) => m.role === 'system')));
            const call = calls[results.length];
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
              : { role: 'assistant', content: 'finished' };
            return new Response(chunk(delta, null) + chunk({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n', {
              headers: { 'content-type': 'text/event-stream' },
            });
          },
        });
        const config = {
          plugins: plan.plugins,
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
                  capabilities: { tools: true },
                  variants: [{ id: 'medium', settings: { reasoningEffort: 'medium', temperature: 0.5 } }],
                },
              },
            },
          },
          model: 'subq/gpt-fixture',
        };
        const project = path.join(root, 'fixture.json');
        fs.writeFileSync(project, JSON.stringify(nested ? config : { ...config, mcp: mcp({ EPOCH: 'first' }) }));
        fs.writeFileSync(path.join(cwd, 'opencode.json'), JSON.stringify({ plugins: ['-*'] }));
        const env = {
          PATH: process.env.PATH,
          HOME: root,
          OPENCODE_CONFIG_PROJECT_DISABLE: '1',
          OPENCODE_CONFIG: project,
          NANOCLAW_OPENCODE2_MCP_TOOLS: JSON.stringify({ catalog: ['inspect'] }),
          OPENCODE_TEST_HOME: root,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          OPENCODE_DISABLE_MODELS_FETCH: '1',
          OPENCODE_DISABLE_AUTOUPDATE: '1',
          OPENCODE_DISABLE_FFF: '1',
          OPENCODE_FILEWATCHER_DISABLE: '1',
          OPENCODE_FLAGS: '-codemode_agents,-machines,-opencode_api,' + (nested ? 'full_codemode' : '-full_codemode'),
          FIXTURE_KEY: 'placeholder',
          NO_PROXY: '127.0.0.1',
          no_proxy: '127.0.0.1',
          NANOCLAW_HOST_DATA_DIR: root,
          NANOCLAW_OPENCODE2_SYSTEM_INSTRUCTIONS_FILE: file,
          NANOCLAW_OPENCODE2_SUBPROCESS_PROXY_ENV: JSON.stringify({
            NO_PROXY: 'upper.invalid',
            no_proxy: 'lower.invalid',
          }),
        };
        const password = randomBytes(32).toString('base64url');
        expect(execFileSync(cli, ['--version'], { cwd, env, encoding: 'utf8', timeout: 10000 }).trim()).toBe(
          'opencode v2.5.1',
        );
        const child = spawn(cli, ['serve', '--stdio', '--port', '0'], {
          cwd,
          env: {
            ...env,
            OPENCODE_PASSWORD: password,
            OPENCODE_SERVER_PASSWORD: 'legacy-' + randomBytes(24).toString('hex'),
          },
          stdio: ['pipe', 'pipe', 'inherit'],
        });
        const exited = once(child, 'exit');
        const lines = createInterface({ input: child.stdout });
        const signal = AbortSignal.timeout(45000);
        try {
          const [line] = await once(lines, 'line', { signal });
          const { url: baseUrl } = JSON.parse(line);
          expect(new URL(baseUrl).hostname).toBe('127.0.0.1');
          const headers = { Authorization: 'Basic ' + Buffer.from('opencode:' + password).toString('base64') };
          const client = OpenCode.make({
            baseUrl,
            headers,
            fetch: (url: URL, init: RequestInit) =>
              fetch(url, { ...init, signal: init.signal ? AbortSignal.any([init.signal, signal]) : signal }),
          });
          const model = { id: 'gpt-fixture', providerID: 'subq', variant: 'medium' };
          await plan.verify(client, cwd);
          const session = await client.session.create({ model, title: 'Sample', location: { directory: cwd } });
          expect(session.model).toMatchObject(model);
          await plan.verify(client, cwd);
          expect(fs.existsSync(file)).toBe(false);
          await client.session.prompt({ sessionID: session.id, text: 'exercise the fixture' });
          await client.experimental.session.wait({ sessionID: session.id });
          expect(results).toHaveLength(calls.length);
          expect(results[0]).toContain('is host-only');
          expect(results[1]).toContain('eval is not allowed');
          expect(results[2]).toMatch(/file-protection .*package-lock\.json/);
          if (!nested) {
            expect(results[3]).toBe('upper.invalid:lower.invalid::');
            expect(results[4]).toContain('first:upper.invalid:lower.invalid:false:false');
            fs.writeFileSync(
              project,
              JSON.stringify({ ...config, mcp: mcp({ EPOCH: 'second', NO_PROXY: 'override.invalid' }) }),
            );
            calls.push(shellEnv, ['catalog_inspect', {}]);
          }
          for (const pair of params) expect(pair).toEqual([nested, 'gpt-wire', undefined, 'high']);
          expect(fs.existsSync(path.join(cwd, 'package-lock.json'))).toBe(false);
          for (const system of systems) expect(system.split(marker)).toHaveLength(2);
          await client.location.reload();
          const second = await client.session.create({ title: 'Reload', location: { directory: cwd } });
          await plan.verify(client, cwd);
          const before = systems.length;
          await client.session.prompt({ sessionID: second.id, text: 'after reload' });
          await client.experimental.session.wait({ sessionID: second.id });
          expect(results).toHaveLength(calls.length);
          if (!nested) {
            expect(results[5]).toBe('upper.invalid:lower.invalid::');
            expect(results[6]).toContain('second:override.invalid:override.invalid:false:false');
          }
          expect(systems.length).toBeGreaterThan(before);
          expect(systems.at(-1)?.split(marker)).toHaveLength(2);
          if (!nested) {
            const duplicate = path.join(cwd, 'other');
            fs.mkdirSync(duplicate);
            fs.writeFileSync(path.join(duplicate, 'index.ts'), "export default {id:'nanoclaw-guard', setup(){}};");
            const malformed = path.join(cwd, 'malformed');
            fs.mkdirSync(malformed);
            fs.writeFileSync(path.join(malformed, 'index.ts'), 'export default {};');
            const [runner, feedback, guard] = plan.plugins;
            for (const plugins of [
              [...plan.plugins, '-nanoclaw-guard'],
              [...plan.plugins, '-*'],
              [feedback, guard],
              [runner, guard],
              [runner, feedback, malformed],
              [runner, feedback, duplicate],
              [...plan.plugins, duplicate],
              [duplicate, ...plan.plugins],
            ]) {
              fs.writeFileSync(project, JSON.stringify({ ...config, plugins }));
              await client.location.reload();
              await expect(plan.verify(client, cwd)).rejects.toThrow(/requires active|unexpected or duplicate/);
            }
            const fixturePlan = await feedbackFixture(root, bootstrap);
            fs.writeFileSync(project, JSON.stringify({ ...config, plugins: fixturePlan.plugins }));
            await client.location.reload();
            await fixturePlan.verify(client, cwd);
            const denial = 'SQL access control error: insufficient privileges to operate on table';
            calls.push(['shell', { command: `echo '${denial}'` }], ['read', { path: denial }]);
            const hint = await client.session.create({ model, title: 'Feedback', location: { directory: cwd } });
            await client.session.prompt({ sessionID: hint.id, text: 'feedback' });
            await client.experimental.session.wait({ sessionID: hint.id });
            expect(results).toHaveLength(calls.length);
            expect(results.at(-1)).toContain('File not found');
            for (const result of results.slice(-2)) {
              expect(result).toContain(denial);
              expect(result).toContain('propose_run');
              expect(result).toContain('TEST_ROLE');
            }
            fs.writeFileSync(project, JSON.stringify(config));
            await client.location.reload();
            await plan.verify(client, cwd);
          }
        } finally {
          child.stdin.end();
          const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
          try {
            await exited;
          } finally {
            clearTimeout(timer);
          }
        }
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
    60000,
  );
}
