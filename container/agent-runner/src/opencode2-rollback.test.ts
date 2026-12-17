import { allowSubprocess, allowNetwork, allowWritesTo } from './test-hermeticity.js';
import { it, expect } from 'bun:test';
import * as Bun from 'bun';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Database } from 'bun:sqlite';
import { loopbackModel } from './providers/__test-fixtures__/opencode2/transport.js';
import layout from './providers/opencode2-layout.json' with { type: 'json' };
import { initTestSessionDbAt, closeSessionDb } from './modules/mailbox/testing.js';
import {
  getContinuation,
  clearContinuation,
  setContinuation,
  migrateLegacyContinuation,
} from './db/session-state.js';
const phase = process.env.OC2_ROLLBACK_PHASE;
it.skipIf(!phase)('offline phase', async () => {
  allowSubprocess(['opencode', 'opencode2']);
  allowNetwork();
  allowWritesTo('/state');
  expect(['legacy', 'next', 'restore']).toContain(phase);
  const next = phase === 'next';
  const home = '/state/' + (next ? 'next' : 'legacy');
  const cwd = '/state/project';
  for (const dir of [home, cwd, '/tmp/receipts']) fs.mkdirSync(dir, { recursive: true });
  const root = '/workspace/plugins/bootstrap';
  const binary = next ? layout.executable : '/usr/local/bin/opencode';
  const file = home + '/data/opencode/opencode.db';
  const env = {
    OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
    npm_config_registry: 'http://127.0.0.1:9',
    HOME: home,
    OPENCODE_TEST_HOME: home,
    XDG_DATA_HOME: home + '/data',
    XDG_CONFIG_HOME: home + '/config',
    XDG_STATE_HOME: home + '/state',
    XDG_CACHE_HOME: home + '/cache',
    PATH: '/usr/local/bin:/usr/bin:/bin',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_FFF: '1',
    OPENCODE_FILEWATCHER_DISABLE: '1',
    NANOCLAW_OPENCODE_PLUGIN_RECEIPTS: '/tmp/receipts',
    FIXTURE_KEY: 'placeholder',
    NO_PROXY: '127.0.0.1,localhost',
  };
  const version = Bun.spawnSync([binary, '--version'], { env, cwd }).stdout.toString().trim();
  console.log('version', version);
  expect(version).toBe(next ? 'opencode v2.5.1' : '1.18.34');
  const { outbound } = initTestSessionDbAt(':memory:');
  outbound.exec(
    "ATTACH DATABASE '/state/outbound.db' AS saved; CREATE TABLE IF NOT EXISTS saved.session_state AS SELECT * FROM main.session_state; INSERT INTO main.session_state SELECT * FROM saved.session_state",
  );
  await using fixture = loopbackModel([], false, true);
  if (!next) {
    fs.writeFileSync(
      '/tmp/comment.mjs',
      `import { CommentRuleFeedback } from '${root}/plugins/comment-rule/hooks/opencode-comment-rule.mjs';
       export async function probe(context) {
         const hooks = await CommentRuleFeedback(context);
         if (typeof hooks['tool.execute.after'] === 'function') await Bun.write('/tmp/receipts/comment-rule', 'ready');
         return hooks;
       }`,
    );
    const config = {
      plugin: [
        root + '/plugins/workflow/hooks/guards/opencode-guard.js',
        '/tmp/comment.mjs',
      ],
      permission: 'allow',
      enabled_providers: ['subq'],
      autoupdate: false,
      snapshot: false,
      provider: {
        subq: {
          name: 'Sample',
          npm: '@ai-sdk/openai-compatible',
          options: { apiKey: 'placeholder', baseURL: fixture.config.providers.subq.settings.baseURL },
          models: { 'gpt-fixture': { name: 'Fixture', tool_call: true } },
        },
      },
      model: 'subq/gpt-fixture',
    };
    const legacy = phase === 'legacy';
    if (!legacy) {
      const id = getContinuation('opencode');
      expect(id).toBe(fs.readFileSync('/state/id', 'utf8'));
      expect(getContinuation('opencode2')).toBe(id);
      using db = new Database(file, { readonly: true });
      expect(db.query("SELECT name FROM sqlite_master WHERE name='session_v2'").get()).toBeNull();
      const rows = JSON.stringify(db.query('SELECT data FROM part WHERE session_id=?').all(id));
      expect(rows).toContain('orchid seed');
      expect(rows).not.toContain('prompt cobalt');
      expect(migrateLegacyContinuation('opencode')).toBe(id);
      clearContinuation('opencode');
      clearContinuation('opencode2');

      expect(migrateLegacyContinuation('opencode')).toBeUndefined();
      expect(getContinuation('opencode2')).toBeUndefined();
    }
    const p = Bun.spawn(
      [
        binary,
        'run',
        '--format',
        'json',
        '--model',
        'subq/gpt-fixture',
        '--title',
        'Orchid',
        legacy ? 'orchid seed' : 'fresh tulip',
      ],
      {
        cwd,
        stdin: 'ignore',
        env: { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
        stdout: 'pipe',
        stderr: 'inherit',
      },
    );
    const out = await new Response(p.stdout).text();
    expect(await p.exited).toBe(0);
    expect(fixture.history.length).toBeGreaterThan(0);
    expect(out).toContain('finished');
    expect(fs.existsSync('/tmp/receipts/nanoclaw-guard')).toBe(true);
    expect(fs.readFileSync('/tmp/receipts/comment-rule', 'utf8')).toBe('ready');
    const id = JSON.parse(out.split('\n')[0]).sessionID;
    expect(id).toBeTruthy();
    if (legacy) {
      setContinuation('opencode', id);
      fs.writeFileSync('/state/id', id);
    } else {
      expect(id).not.toBe(fs.readFileSync('/state/id', 'utf8'));
      expect(JSON.stringify(fixture.history)).toContain('fresh tulip');
      expect(JSON.stringify(fixture.history)).not.toMatch(/orchid seed|prompt cobalt/);
    }
  } else {
    const { OpenCode } = await import('@opencode/client');
    const { openCode2Plugins } = await import('./providers/opencode2-plugins.js');
    const { openCode2Runtime } = await import('./providers/opencode2-runtime.js');
    const { rules } = await import('./providers/opencode2-session.js');
    const plugins = openCode2Plugins(root, true);
    const sessionID = getContinuation('opencode');
    expect(sessionID).toBeTruthy();
    const password = crypto.randomUUID();
    const child = Bun.spawn([binary, 'serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0'], {
      cwd,
      env: {
        ...env,
        OPENCODE_PASSWORD: password,
        OPENCODE_CONFIG_PROJECT_DISABLE: '1',
        OPENCODE_FLAGS: '-full_codemode,-codemode_agents,-machines,-opencode_api,-codemode_repl',
        OPENCODE_DB: file,
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...fixture.config, plugins: plugins.plugins }),
        NANOCLAW_OPENCODE2_MCP_TOOLS: '{}',
        NANOCLAW_OPENCODE2_SYSTEM_INSTRUCTIONS_FILE: '',
      },
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'inherit',
    });
    try {
      const reader = child.stdout.getReader();
      let line = '';
      while (!line.includes('\n')) {
        const { value, done } = await reader.read();
        if (done || line.length > 4096) throw new Error('Missing server URL');
        line += new TextDecoder().decode(value);
      }
      const client = OpenCode.make({
        baseUrl: JSON.parse(line.split('\n')[0]).url,
        headers: { Authorization: 'Basic ' + Buffer.from('opencode:' + password).toString('base64') },
      });
      await plugins.verify(client, cwd);
      for (let i = 0; i < 100; i++) {
        const status = await client.experimental.migration.v1.status();
        if (status.status === 'completed') break;
        await Bun.sleep(50);
      }
      console.log('migration', await client.experimental.migration.v1.status());
      expect((await client.experimental.migration.v1.status()).status).toBe('completed');
      const prior = await client.session.get({ sessionID });
      expect(prior.id).toBe(sessionID);
      const history = JSON.stringify((await client.message.list({ sessionID, limit: 10 })).data);
      expect(history).toContain('orchid seed');
      expect(history).toContain('finished');
      const signal = AbortSignal.timeout(15000);
      const runtime = openCode2Runtime({
        client,
        plugins,
        cwd,
        signal,
        submissions: { tail: Promise.resolve() },
        close: async () => {},
      });
      const turn = {
        sessionID,
        text: 'prompt cobalt',
        model: { providerID: 'subq', id: 'gpt-fixture', variant: 'medium' },
        reservePrompt: async () => 'msg_' + crypto.randomUUID(),
      };
      expect(prior.permissions).toBeUndefined();
      await assert.rejects(runtime.submit(turn), /permissions differ/);
      console.log('confirmed missing permissions refusal');
      expect(fixture.history).toHaveLength(0);
      await client.session.update({ sessionID, permissions: rules(false) });
      const result = await runtime.submit(turn);
      expect(result.text).toBe('answer cobalt');
      expect(result.sessionID).toBe(sessionID);
      expect(JSON.stringify(fixture.history)).toContain('orchid seed');
      expect(JSON.stringify((await client.message.list({ sessionID, limit: 10 })).data)).toContain('answer cobalt');
      setContinuation('opencode2', result.sessionID);
      console.log('resumed with legacy history');
    } finally {
      await child.stdin.end();
      await child.exited;
    }
    expect(child.exitCode).toBe(0);
  }
  outbound.exec(
    'BEGIN; DELETE FROM saved.session_state; INSERT INTO saved.session_state SELECT * FROM main.session_state; COMMIT; DETACH DATABASE saved;',
  );
  closeSessionDb();
  fs.writeFileSync('/state/completed-' + phase, version);
}, 50000);
