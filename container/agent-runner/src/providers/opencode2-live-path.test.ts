import { expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { allowNetwork, allowSubprocess, allowWritesTo } from '../test-hermeticity.js';
import { cliArtifact, imagePaths } from './__test-fixtures__/opencode2/artifacts.js';
import { loopbackModel, runIsolated } from './__test-fixtures__/opencode2/transport.js';
import { openCode2Opener } from './opencode2-opener.js';
import { RUNNER_ID } from './opencode2-plugins.js';
import { openCode2Runtime } from './opencode2-runtime.js';
import layout from './opencode2-layout.json' with { type: 'json' };

async function exercise() {
  expect(Object.keys(os.networkInterfaces())).toEqual(['lo']);
  expect(fs.readdirSync('/etc')).toEqual([]);
  allowNetwork();
  const { executable } = layout;
  allowSubprocess([executable, 'python3']);
  const root = fs.mkdtempSync('/tmp/live-');
  allowWritesTo(root);
  const cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  await using model = loopbackModel([], false, true);
  const plugins = [path.join(layout.providers, layout.runner)];
  const env = {
    HOME: root,
    PATH: '/tools:/usr/bin:/bin',
    OPENCODE_TEST_HOME: root,
    OPENCODE_DB: path.join(root, 'opencode.db'),
    XDG_DATA_HOME: path.join(root, 'data'),
    XDG_STATE_HOME: path.join(root, 'state'),
    XDG_CACHE_HOME: path.join(root, 'cache'),
    TMPDIR: path.join(root, 'tmp'),
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...model.config, plugins }),
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_FFF: '1',
    NANOCLAW_OPENCODE2_SYSTEM_INSTRUCTIONS_FILE: '',
    FIXTURE_KEY: 'placeholder',
  };
  for (const dir of [env.XDG_DATA_HOME, env.XDG_STATE_HOME, env.XDG_CACHE_HOME, env.TMPDIR]) fs.mkdirSync(dir);
  const { version } = cliArtifact();
  const clientManifest = path.resolve(import.meta.dir, '../../node_modules/@opencode/client/package.json');
  expect(JSON.parse(fs.readFileSync(clientManifest, 'utf8'))).toMatchObject({ name: '@opencode/client', version });
  expect(execFileSync(executable, ['--version'], { cwd, env, encoding: 'utf8', timeout: 10000 }).trim()).toBe(
    `opencode v${version}`,
  );
  const start = () =>
    openCode2Opener()(
      {
        env,
        plugins: {
          plugins,
          async verify(client, directory, signal) {
            // A cold location can return an empty inventory while the first generation loads.
            for (;;) {
              signal?.throwIfAborted();
              const inventory = await client.plugin.list({ location: { directory } }, { signal });
              if (inventory.data.length) {
                expect(inventory.location.directory).toBe(cwd);
                expect(inventory.data.filter((entry) => entry.source.type !== 'builtin')).toMatchObject([
                  { id: RUNNER_ID, source: { path: plugins[0] }, state: { status: 'active' } },
                ]);
                return;
              }
              await Bun.sleep(25);
            }
          },
        },
        startupMs: 60000,
      },
      cwd,
      AbortSignal.timeout(60000),
    );
  let sessionID: string | undefined;
  for (const text of ['first request', 'prompt cobalt']) {
    const lease = await start();
    try {
      const events: string[] = [];
      const id = 'msg_' + randomUUID();
      const turn = await openCode2Runtime(lease).submit({
        sessionID,
        text,
        title: 'Orchid',
        model: { providerID: 'subq', id: 'gpt-fixture', variant: 'medium' },
        reservePrompt: async () => id,
        onEvent(event) {
          events.push(event.type);
        },
      });
      expect(turn).toEqual({
        sessionID: sessionID ?? expect.any(String),
        id,
        text: sessionID ? 'answer cobalt' : 'finished',
      });
      expect(events[0]).toBe('session.inbox.delivered');
      expect(events).toContain('session.text.ended');
      expect(events.at(-1)).toBe('session.execution.succeeded');
      sessionID = turn.sessionID;
      const reload = await lease.client.location.reload().then(
        () => 'reloaded',
        (error: unknown) => error,
      );
      expect(String(reload)).toContain('POST /api/location/reload: configuration changes need a new lease');
    } finally {
      await lease.close();
    }
  }
  expect(model.history[1]).toContain('first request');
  expect(model.history[1]).toContain('finished');
  expect(model.params).toEqual([
    [false, 'gpt-wire', undefined, 'high'],
    [false, 'gpt-wire', undefined, 'high'],
  ]);
}

it('drives the OpenCode 2 client and stdio lease through delivery, SSE and restart', async () => {
  if (process.env.OC2_LIVE_ISOLATED === '1') return exercise();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc2-live-'));
  allowWritesTo(root);
  allowSubprocess(['tar']);
  try {
    const finishBy = Date.now() + 150000;
    const app = path.dirname(path.dirname(layout.providers));
    runIsolated(
      app,
      { OC2_LIVE_ISOLATED: '1', PATH: '/tools:/usr/bin:/bin', HOME: '/tmp' },
      [
        // The production opener launches the image's install paths; only the CLI and the catalog are visible there.
        ...imagePaths(root),
        [path.resolve(import.meta.dir, '..'), path.dirname(layout.providers)],
        [fs.realpathSync(path.resolve(import.meta.dir, '../../node_modules')), path.join(app, 'node_modules')],
      ],
      ['test', '--preload', './src/test-hermeticity.ts', './src/providers/opencode2-live-path.test.ts'],
      undefined,
      Math.max(1, finishBy - Date.now()),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 170000);
