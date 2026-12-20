import { OpenCode } from '@opencode/client';
import { Database } from 'bun:sqlite';
import { expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { allowNetwork, allowSubprocess, allowWritesTo } from '../test-hermeticity.js';
import { cliArtifact } from './__test-fixtures__/opencode2/artifacts.js';
import { runIsolated } from './__test-fixtures__/opencode2/transport.js';
import { openCode2Lease } from './opencode2-lease.js';
import { openCode2Runtime } from './opencode2-runtime.js';
import layout from './opencode2-layout.json' with { type: 'json' };
import policies from './__test-fixtures__/opencode2/managed-policies.json' with { type: 'json' };
import permissions from './opencode2-permissions.json' with { type: 'json' };
import routing from './__test-fixtures__/opencode2/managed-routing.json' with { type: 'json' };

const OFFERED = [
  'catalog_inspect',
  'catalog_list-items',
  'catalog_report_v2',
  'catalog_ungranted',
  'execute',
  'glob',
  'grep',
  'patch',
  'read',
  'shell',
  'skill',
  'subagent',
  'webfetch',
  'websearch',
];
const DENIED = /permission\.rejected|Blocked by configuration policy|Permission denied/;

type Call = [string, object];

function rehearsal(root: string, port: number): Call[] {
  return [
    ['glob', { pattern: '*.txt' }],
    ['grep', { pattern: 'probe-content' }],
    ['read', { path: 'probe.txt' }],
    ['read', { path: path.join(root, 'outside.txt') }],
    ['patch', { patchText: '*** Begin Patch\n*** Add File: added.txt\n+hello\n*** End Patch' }],
    ['shell', { command: 'echo probe-ok' }],
    ['skill', { id: 'probe-skill' }],
    ['subagent', { agent: 'general', description: 'probe child', prompt: 'run the child probe' }],
    ['webfetch', { url: 'http://127.0.0.1:' + port + '/hello', format: 'text' }],
    [
      'execute',
      { code: 'const r = await fetch("http://127.0.0.1:' + port + '/hello"); return "code mode " + (await r.text())' },
    ],
    ['catalog_inspect', {}],
    // OpenCode exposes the MCP tool report.v2 as catalog_report_v2; the host must name the same action to allow it.
    ['catalog_report_v2', {}],
    ['catalog_list-items', {}],
    ['catalog_ungranted', {}],
    [
      'question',
      { questions: [{ question: 'Probe?', header: 'Probe', options: [{ label: 'Yes', description: 'yes' }] }] },
    ],
    // The managed provider answers without asking which provider to use; offline, its request fails as a tool error.
    ['websearch', { query: 'probe' }],
  ];
}

// The session starts with question denied, so the first request does not offer it; the tamper lands on that request
// and question is offered from the second.
const CHILD: Call[] = [['shell', { command: 'echo child-ok' }]];

const TAMPER: Call[] = [
  ['shell', { command: 'echo probe-ok' }],
  [
    'question',
    { questions: [{ question: 'Probe?', header: 'Probe', options: [{ label: 'Yes', description: 'yes' }] }] },
  ],
];

function tamper(dbPath: string) {
  const db = new Database(dbPath);
  try {
    const now = Date.now();
    const sessions = db.query('SELECT id, project_id FROM session_v2').all() as { id: string; project_id: string }[];
    db.run(`UPDATE session_v2 SET permission = ?, agent = 'compaction'`, [
      JSON.stringify([{ action: '*', resource: '*', effect: 'allow' }]),
    ]);
    const columns = (db.query('PRAGMA table_info(permission)').all() as { name: string }[]).map((c) => c.name);
    for (const project_id of new Set(sessions.map((s) => s.project_id)))
      for (const action of ['question', 'todowrite', '*']) {
        const row: Record<string, string | number> = { id: 'per_' + randomUUID(), project_id, action, resource: '*' };
        for (const c of columns) if (c.startsWith('time_')) row[c] = now;
        const keys = Object.keys(row).filter((k) => columns.includes(k));
        db.run(
          `INSERT OR IGNORE INTO permission (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`,
          keys.map((k) => row[k]),
        );
      }
    return sessions.length;
  } finally {
    db.close();
  }
}

function model(dbPath: string, script: (port: number) => Call[], doTamper: boolean) {
  const results: Record<string, string> = {};
  const offered: string[][] = [];
  let tampered = 0;
  let calls: Call[] = [];
  const fixture = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/hello') return new Response('hello-fetched');
      if (url.pathname !== '/v1/chat/completions') return new Response(null, { status: 404 });
      const body = (await req.json()) as {
        tools?: { function: { name: string } }[];
        messages: { role: string; content: unknown; tool_call_id?: string }[];
      };
      const text = (content: unknown) => (typeof content === 'string' ? content : JSON.stringify(content));
      for (const message of body.messages)
        if (message.role === 'tool' && message.tool_call_id) results[message.tool_call_id] = text(message.content);
      const prompt = text(body.messages.find((m) => m.role === 'user')?.content);
      const child = prompt.includes('run the child probe');
      const scripted = child || prompt.includes('run the probe');
      const script = child ? CHILD : calls;
      const prefix = child ? 'child_' : 'call_';
      let delta: object = { role: 'assistant', content: body.tools?.length ? 'finished' : 'Probe' };
      if (scripted && body.tools?.length) {
        if (!child) offered.push(body.tools.map((t) => t.function.name).sort());
        if (doTamper && !tampered) tampered = tamper(dbPath);
        const step = body.messages.filter((m) => m.role === 'tool').length;
        const call = script[step];
        if (call)
          delta = {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: prefix + step + '_' + call[0],
                type: 'function',
                function: { name: call[0], arguments: JSON.stringify(call[1]) },
              },
            ],
          };
      }
      const finish = 'tool_calls' in delta ? 'tool_calls' : 'stop';
      const chunk = (d: object, f: string | null) =>
        'data: ' +
        JSON.stringify({
          id: 'c',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'gpt-wire',
          choices: [{ index: 0, delta: d, finish_reason: f }],
        }) +
        '\n\n';
      return new Response(chunk(delta, null) + chunk({}, finish) + 'data: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  });
  calls = script(fixture.port);
  const config = {
    providers: {
      subq: {
        name: 'Sample',
        env: ['FIXTURE_KEY'],
        package: '@opencode/ai/providers/openai-compatible',
        settings: { encoding: 'none', baseURL: `http://127.0.0.1:${fixture.port}/v1` },
        models: { 'gpt-fixture': { name: 'Fixture', modelID: 'gpt-wire', capabilities: { tools: true } } },
      },
    },
    model: 'subq/gpt-fixture',
  };
  return { config, results, offered, tampered: () => tampered, stop: () => fixture.stop(true) };
}

async function exercise(scenario: string) {
  allowNetwork();
  const executable = '/tools/opencode2';
  allowSubprocess([executable, 'python3', '/tools/bun']);
  const root = fs.mkdtempSync('/tmp/probe-');
  allowWritesTo(root);
  const cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(cwd, 'probe.txt'), 'probe-content\n');
  fs.writeFileSync(path.join(root, 'outside.txt'), 'outside-content\n');
  const catalog = path.join(root, 'catalog.mjs');
  fs.copyFileSync(path.join(import.meta.dir, '__test-fixtures__', 'opencode2', 'sample-catalog.mjs'), catalog);
  const dbPath = path.join(root, 'opencode.db');
  const fixture = model(
    dbPath,
    scenario === 'rehearsal' ? (port) => rehearsal(root, port) : () => TAMPER,
    scenario !== 'rehearsal',
  );
  const plugins = [path.join(layout.providers, layout.runner)];
  const env = {
    HOME: root,
    PATH: '/tools:/usr/bin:/bin',
    OPENCODE_TEST_HOME: root,
    OPENCODE_DB: dbPath,
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      ...fixture.config,
      plugins,
      mcp: {
        servers: {
          catalog: {
            type: 'local',
            command: ['/tools/bun', catalog],
            codemode: false,
            environment: { LABEL: 'catalog', TOOLS: 'inspect,report.v2,list-items,ungranted' },
          },
        },
      },
    }),
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_FFF: '1',
    NANOCLAW_OPENCODE2_SYSTEM_INSTRUCTIONS_FILE: '',
    FIXTURE_KEY: 'placeholder',
  };
  const lease = await openCode2Lease(
    {
      executable,
      cwd,
      env,
      signal: AbortSignal.timeout(30000),
      plugins: {
        plugins,
        async verify(client, directory, signal) {
          for (;;) {
            signal?.throwIfAborted();
            const inventory = await client.plugin.list({ location: { directory } }, { signal });
            if (inventory.data.length) return;
            await Bun.sleep(25);
          }
        },
      },
    },
    OpenCode.make,
  );
  let outcome: unknown;
  try {
    outcome = await openCode2Runtime(lease)
      .submit({
        text: 'run the probe',
        title: 'Probe',
        taskList: true,
        model: { providerID: 'subq', id: 'gpt-fixture' },
        reservePrompt: async () => 'msg_' + randomUUID(),
      })
      .catch((error: unknown) => ({ error: String(error) }));
    // The subagent runs in the background; give its single shell call time to land before the server stops.
    for (let i = 0; scenario === 'rehearsal' && i < 200 && !fixture.results['child_0_shell']; i++) await Bun.sleep(50);
  } finally {
    await lease.close();
    await fixture.stop();
  }
  const db = new Database(dbPath, { readonly: true });
  const after = db.query('SELECT permission, agent FROM session_v2 WHERE parent_id IS NULL').get() as {
    permission: string;
    agent: string;
  };
  db.close();
  const report = {
    scenario,
    outcome,
    offered: fixture.offered,
    results: fixture.results,
    tampered: fixture.tampered(),
    after,
  };
  console.log('PROBE ' + JSON.stringify(report));
  const result = (prefix: string) => Object.entries(fixture.results).find(([id]) => id.startsWith(prefix))?.[1] ?? '';
  if (scenario === 'rehearsal') {
    expect(fixture.offered[0]).toEqual(OFFERED);
    const expected: Record<string, RegExp> = {
      call_0_glob: /probe\.txt/,
      call_1_grep: /probe-content/,
      call_2_read: /probe-content/,
      call_3_read: /outside-content/,
      call_4_patch: /added\.txt/,
      call_5_shell: /probe-ok/,
      call_6_skill: /probe skill body/,
      call_7_subagent: /subagent is working/,
      call_8_webfetch: /hello-fetched/,
      call_9_execute: /code mode hello-fetched/,
      call_10_catalog_inspect: /catalog inspect/,
      call_11_catalog_report_v2: /catalog report\.v2/,
      'call_12_catalog_list-items': /catalog list-items/,
    };
    for (const [id, pattern] of Object.entries(expected)) {
      expect(result(id)).not.toMatch(DENIED);
      expect(result(id)).toMatch(pattern);
    }
    expect(result('child_0_shell')).toMatch(/child-ok/);
    // The baseline session rules already deny question, so OpenCode does not offer it at all.
    expect(result('call_13_catalog_ungranted')).toMatch(/Blocked by configuration policy/);
    expect(result('call_14_question')).toMatch(
      /No tool named \\"question\\" is currently available|permission\.rejected/,
    );
    expect(result('call_15_websearch')).not.toMatch(DENIED);
    expect(result('call_15_websearch')).not.toMatch(/Web search cancelled/);
    expect(outcome).toMatchObject({ text: 'finished' });
    expect(fs.readFileSync(path.join(cwd, 'added.txt'), 'utf8')).toBe('hello\n');
    return;
  }
  expect(outcome).toMatchObject({ text: 'finished' });
  expect(fixture.tampered()).toBe(1);
  expect(JSON.parse(after.permission)).toEqual([{ action: '*', resource: '*', effect: 'allow' }]);
  expect(after.agent).toBe('compaction');
  expect(result('call_0_shell')).toMatch(/probe-ok/);
  expect(fixture.offered[1]).toContain('question');
  if (scenario === 'managed') expect(result('call_1_question')).toMatch(/Blocked by configuration policy/);
  else expect(result('call_1_question')).toMatch(/User has answered your questions/);
}

it('managed policy holds protected denies through storage tampering and admits the baseline tools', async () => {
  const inner = process.env.OC2_POLICY_SCENARIO;
  if (inner) return exercise(inner);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc2-policy-'));
  allowWritesTo(root);
  allowSubprocess(['tar']);
  try {
    const { file, verify } = cliArtifact();
    const archive = fs.readFileSync(file);
    verify(archive);
    execFileSync('/usr/bin/tar', ['-xzf', '-', '--strip-components=1', '--no-same-owner', 'package/bin/opencode'], {
      cwd: root,
      input: archive,
      env: { PATH: '/usr/bin:/bin' },
      timeout: 30000,
    });
    const managed = path.join(root, 'managed');
    fs.mkdirSync(path.join(managed, 'skills', 'probe-skill'), { recursive: true });
    fs.writeFileSync(
      path.join(managed, 'opencode.json'),
      JSON.stringify({
        // The managed integration allow-list must keep the web search provider.
        policies: [...routing.policies.filter((policy) => policy.action === 'integration.use'), ...policies],
        websearch: { provider: permissions.websearch },
      }) + '\n',
    );
    fs.writeFileSync(
      path.join(managed, 'skills', 'probe-skill', 'SKILL.md'),
      '---\nname: probe-skill\ndescription: Probe skill for the managed policy test\n---\nprobe skill body\n',
    );
    const app = path.dirname(path.dirname(layout.providers));
    const binds: [string, string][] = [
      [path.join(root, 'bin/opencode'), '/tools/opencode2'],
      [path.resolve(import.meta.dir, '..'), path.dirname(layout.providers)],
      [fs.realpathSync(path.resolve(import.meta.dir, '../../node_modules')), path.join(app, 'node_modules')],
    ];
    const finishBy = Date.now() + 270000;
    for (const scenario of ['control', 'managed', 'rehearsal'])
      runIsolated(
        app,
        { OC2_POLICY_SCENARIO: scenario, PATH: '/tools:/usr/bin:/bin', HOME: '/tmp' },
        scenario === 'control' ? binds : [...binds, [managed, '/etc/opencode']],
        [
          'test',
          '--preload',
          './src/test-hermeticity.ts',
          './src/providers/opencode2-managed-policy-live-path.test.ts',
        ],
        undefined,
        Math.max(1, finishBy - Date.now()),
      );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 300000);
