import { expect, it } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { writeSkillStore } from '../__test-fixtures__/skill-store.js';
import { syncAgentSkillsMirror } from '../codex-companion-setup.js';
import { formatInvokedSkill, invokedSkillResolverFor } from '../invoked-skills.js';
import { splitExcludedPlugins } from '../plugin-exclusions.js';
import { allowNetwork, allowSubprocess, allowWritesTo } from '../test-hermeticity.js';
import { imagePaths } from './__test-fixtures__/opencode2/artifacts.js';
import { runIsolated } from './__test-fixtures__/opencode2/transport.js';
import { openCode2HostLaunch } from './opencode2-host.js';
import { openCode2Opener } from './opencode2-opener.js';
import { openCode2Runtime } from './opencode2-runtime.js';
import layout from './opencode2-layout.json' with { type: 'json' };
import policies from './__test-fixtures__/opencode2/managed-skill-policies.json' with { type: 'json' };
import permissions from './opencode2-permissions.json' with { type: 'json' };

const HOME = '/home/node';
const PORT = 47801;
const GRANTS = '{}';
const RUNNER = path.join(layout.providers, layout.runner);
const GUARD = path.join(layout.bootstrap, layout.guard);
const INVOKED = '/lumen-kit:lumen-audit';
const CALLS = ['lumen-audit', 'lumen-draft'];
const DENIED = /Blocked by configuration policy/;

/** The managed document the host writes, routed to a loopback model, admitting no MCP server. */
function managedPolicy(): string {
  const allowOnly = (action: string, resources: string[]) => [
    { action, resource: '*', effect: 'deny' },
    ...resources.map((resource) => ({ action, resource, effect: 'allow' })),
  ];
  return (
    JSON.stringify({
      policies: [
        ...allowOnly('mcp.use', []),
        ...allowOnly('plugin.use', [RUNNER, GUARD]),
        ...allowOnly('provider.use', ['subq']),
        ...allowOnly('integration.use', ['subq', permissions.websearch]),
        ...policies,
      ],
      plugins: [RUNNER, GUARD],
      model: 'subq/gpt-fixture',
      providers: {
        subq: {
          name: 'Sample',
          package: '@opencode/ai/providers/openai-compatible',
          settings: { apiKey: 'placeholder', encoding: 'none', baseURL: `http://127.0.0.1:${PORT}/v1` },
          models: { 'gpt-fixture': { name: 'Fixture', modelID: 'gpt-wire', capabilities: { tools: true } } },
        },
      },
      mcp: { servers: {} },
      websearch: { provider: permissions.websearch },
      automations: false,
      share: 'disabled',
      update: 'disable',
    }) + '\n'
  );
}

/** Calls the skill tool for each of `calls` in turn, then finishes. */
function model(calls: readonly string[]) {
  const systems: string[] = [];
  const users: string[] = [];
  const results: string[] = [];
  const chunk = (delta: object, finish: string | null) =>
    'data: ' +
    JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'gpt-wire', choices: [{ index: 0, delta, finish_reason: finish }] }) +
    '\n\n';
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: PORT,
    async fetch(req) {
      if (new URL(req.url).pathname !== '/v1/chat/completions') return new Response(null, { status: 404 });
      const body = (await req.json()) as {
        tools?: unknown[];
        messages: { role: string; content: unknown }[];
      };
      const text = (content: unknown) => (typeof content === 'string' ? content : JSON.stringify(content));
      let delta: object = { role: 'assistant', content: body.tools?.length ? 'finished' : 'Skills' };
      if (body.tools?.length) {
        systems.push(body.messages.filter((m) => m.role === 'system').map((m) => text(m.content)).join('\n'));
        users.push(body.messages.filter((m) => m.role === 'user').map((m) => text(m.content)).join('\n'));
        const last = body.messages.at(-1)!;
        if (last.role === 'tool') results.push(text(last.content));
        const id = calls[body.messages.filter((m) => m.role === 'tool').length];
        if (id)
          delta = {
            role: 'assistant',
            tool_calls: [{ index: 0, id: 'call_' + id, type: 'function', function: { name: 'skill', arguments: JSON.stringify({ id }) } }],
          };
      }
      const finish = 'tool_calls' in delta ? 'tool_calls' : 'stop';
      return new Response(chunk(delta, null) + chunk({}, finish) + 'data: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  });
  return { systems, users, results, stop: () => server.stop(true) };
}

async function exercise() {
  allowNetwork();
  allowSubprocess([layout.executable, 'python3']);
  for (const dir of [HOME, layout.state]) allowWritesTo(dir);
  const cwd = fs.mkdtempSync('/tmp/project-');
  allowWritesTo(cwd);
  syncAgentSkillsMirror('opencode2');
  const launch = openCode2HostLaunch({
    HOME,
    PATH: '/usr/bin:/bin',
    NANOCLAW_OPENCODE2_MCP_TOOLS: GRANTS,
    NANOCLAW_OPENCODE2_POLICY_SHA256: process.env.NANOCLAW_OPENCODE2_POLICY_SHA256,
    NANOCLAW_OPENCODE2_SYSTEM_INSTRUCTIONS_FILE: '',
  });
  const fixture = model(CALLS);
  const invoked = invokedSkillResolverFor({ supportsNativeSlashCommands: false }, 'opencode2', {
    pluginsRoot: path.dirname(layout.bootstrap),
    excludePlugins: splitExcludedPlugins(undefined),
  })?.(INVOKED);
  if (!invoked) throw new Error(`${INVOKED} did not resolve`);
  const lease = await openCode2Opener()({ ...launch, startupMs: 60000 }, cwd, AbortSignal.timeout(60000));
  let report: Record<string, unknown>;
  try {
    const listed = await lease.client.skill.list({ location: { directory: cwd } });
    const outcome = await openCode2Runtime(lease)
      .submit({
        text: `${INVOKED} review the draft\n\n${formatInvokedSkill(invoked, null)}`,
        title: 'Skills',
        model: { providerID: 'subq', id: 'gpt-fixture' },
        reservePrompt: async () => 'msg_' + randomUUID(),
      })
      .catch((error: unknown) => ({ error: String(error) }));
    const advertised = [...(fixture.systems[0] ?? '').matchAll(/<id>([^<]+)<\/id>/g)].map(([, id]) => id).sort();
    const rows = (Array.isArray(listed) ? listed : (listed as { data: unknown[] }).data) as {
      id: string;
      autoinvoke?: boolean;
      path?: string;
    }[];
    report = {
      listed: rows.map(({ id, autoinvoke, path: file }) => ({ id, autoinvoke, path: file })),
      advertised,
      outcome,
      person: fixture.users[0] ?? '',
      results: fixture.results.map((result) => result.slice(0, 400)),
    };
  } finally {
    await lease.close();
    await fixture.stop();
  }
  console.log('OC2_SKILLS ' + JSON.stringify(report));
  return report as {
    listed: { id: string; autoinvoke?: boolean; path?: string }[];
    advertised: string[];
    outcome: unknown;
    person: string;
    results: string[];
  };
}

it('an OpenCode 2 session lists every plugin skill, refuses an invoke-only one to the model, and runs it when a person names it', async () => {
  if (process.env.OC2_SKILLS_INNER === '1') {
    const report = await exercise();
    const expected = JSON.parse(process.env.OC2_SKILLS_EXPECTED!) as ReturnType<typeof writeSkillStore>;
    const plugin = report.listed.filter((skill) => skill.path?.startsWith(path.join(HOME, '.agents', 'skills') + '/'));
    expect(plugin.map((skill) => skill.id).sort()).toEqual(expected.skills);
    expect(plugin.filter((skill) => skill.autoinvoke === false).map((skill) => skill.id).sort()).toEqual(
      expected.invokeOnly,
    );
    expect(report.advertised.filter((id) => expected.skills.includes(id))).toEqual(
      expected.skills.filter((name) => !expected.invokeOnly.includes(name)),
    );
    expect(report.outcome).toMatchObject({ text: 'finished' });
    expect(report.person).toContain('Follow CHECKLIST.md for lumen-audit.');
    expect(report.person).toContain(`Base directory for this skill: ${path.dirname(layout.bootstrap)}/lumen-kit/skills/lumen-audit.`);
    expect(report.results[0]).toMatch(DENIED);
    expect(report.results[0]).not.toContain('Follow CHECKLIST.md for lumen-audit.');
    expect(report.results[1]).toContain('Follow CHECKLIST.md for lumen-draft.');
    expect(report.results[1]).not.toMatch(DENIED);
    return;
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc2-skills-'));
  allowWritesTo(root);
  allowSubprocess(['tar']);
  try {
    const image = imagePaths(root);
    const store = path.join(root, 'plugins');
    const expected = writeSkillStore(store);
    const guard = path.join(store, 'bootstrap', layout.guard);
    fs.mkdirSync(guard, { recursive: true });
    fs.copyFileSync(
      path.join(import.meta.dir, '__test-fixtures__', 'opencode2', 'guard-stand-in', 'index.ts'),
      path.join(guard, 'index.ts'),
    );
    const home = path.join(root, 'home');
    fs.mkdirSync(path.join(home, '.claude', 'skills'), { recursive: true });
    const state = path.join(root, 'state');
    fs.mkdirSync(state);
    const managed = path.join(root, 'managed');
    fs.mkdirSync(path.join(managed, 'xdg', 'opencode'), { recursive: true });
    const policy = managedPolicy();
    fs.writeFileSync(path.join(managed, 'opencode.json'), policy);
    const app = path.dirname(path.dirname(layout.providers));
    runIsolated(
      app,
      {
        OC2_SKILLS_INNER: '1',
        OC2_SKILLS_EXPECTED: JSON.stringify(expected),
        NANOCLAW_OPENCODE2_POLICY_SHA256: createHash('sha256').update(policy).update(GRANTS).digest('hex'),
        PATH: '/tools:/usr/bin:/bin',
        HOME,
      },
      [
        ...image,
        [path.resolve(import.meta.dir, '..'), path.dirname(layout.providers)],
        [fs.realpathSync(path.resolve(import.meta.dir, '../../node_modules')), path.join(app, 'node_modules')],
        [store, path.dirname(layout.bootstrap)],
        [managed, layout.managed],
      ],
      ['test', '--preload', './src/test-hermeticity.ts', './src/providers/opencode2-skills-live-path.test.ts'],
      undefined,
      150000,
      {},
      [
        [home, HOME],
        [state, layout.state],
      ],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 170000);
