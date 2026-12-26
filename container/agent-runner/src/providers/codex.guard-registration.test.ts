import { afterEach, beforeEach, expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { setupCodexPrimaryRuntime } from '../codex-companion-setup.js';
import { PLUGINS_REGISTERED_MARKER, writeCodexRegistrationVerdict } from '../codex-home-sentinel.js';
import { getOutboundDb } from '../mailbox/sqlite/connection.js';
import { closeSessionDb, initTestSessionDb } from '../modules/mailbox/testing.js';
import { MEMORY_SESSION_HOOK } from '../memory/session-hook.js';
import { allowSubprocess } from '../test-hermeticity.js';
import { CodexProvider } from './codex.js';

const SYSTEM_HOOKS = new URL('../../../codex-system/hooks.json', import.meta.url).pathname;
const ENV_KEYS = ['PATH', 'CODEX_HOME', 'FAKE_CODEX_LOG', 'CODEX_FALLBACK_HOMES', 'CODEX_RESTING_HOMES', 'NANOCLAW_CODEX_VERDICT'];
const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

/** `plugin add` fails for broken@broken; every call is logged, so an app-server start would show. */
const FAKE_CODEX = `#!/usr/bin/env bash
printf '%s\\n' "$*" >>"$FAKE_CODEX_LOG"
if [ "$2" = add ] && [ "$3" = broken@broken ]; then echo "plugin add exploded" >&2; exit 1; fi
exit 0
`;

allowSubprocess(['codex']);

let tmp = '';
let home = '';

beforeEach(() => {
  initTestSessionDb();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-guard-registration-'));
  home = path.join(tmp, 'codex-home');
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'config.toml'), '[features]\nhooks = true\n');
  fs.mkdirSync(path.join(tmp, 'bin'));
  fs.writeFileSync(path.join(tmp, 'bin', 'codex'), FAKE_CODEX, { mode: 0o755 });
  fs.writeFileSync(path.join(tmp, 'codex-calls.log'), '');
  process.env.PATH = `${path.join(tmp, 'bin')}:${process.env.PATH ?? ''}`;
  process.env.CODEX_HOME = home;
  process.env.FAKE_CODEX_LOG = path.join(tmp, 'codex-calls.log');
});

afterEach(() => {
  closeSessionDb();
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.chmodSync(home, 0o700);
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** A plugin with no hooks: no classification decides whether its failure refuses. */
function addPlugin(pluginsRoot: string, name: string): void {
  const dir = path.join(pluginsRoot, name);
  fs.mkdirSync(path.join(dir, '.agents', 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.agents', 'plugins', 'marketplace.json'), JSON.stringify({ name }));
  fs.mkdirSync(path.join(dir, '.codex-plugin'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.codex-plugin', 'plugin.json'), JSON.stringify({ name }));
}

function fallbackHome(name = 'fallback'): string {
  const fallback = path.join(tmp, name);
  fs.mkdirSync(fallback);
  process.env.CODEX_FALLBACK_HOMES = fallback;
  return fallback;
}

it.each([
  [
    'a plugin with no hooks fails to register',
    () => {
      const pluginsRoot = path.join(tmp, 'plugins');
      addPlugin(pluginsRoot, 'broken');
      setupCodexPrimaryRuntime({}, [], { home, pluginsRoot, snapshotRoot: null });
    },
    'plugin registration failed: broken: plugin add failed — plugin add exploded',
  ],
  [
    'a fallback home misses the plugin tables',
    () => {
      const fallback = fallbackHome();
      fs.writeFileSync(path.join(fallback, 'config.toml.tmp'), 'leftover', { mode: 0o400 });
      const pluginsRoot = path.join(tmp, 'plugins');
      addPlugin(pluginsRoot, 'held');
      setupCodexPrimaryRuntime({}, [fallback], { home, pluginsRoot, snapshotRoot: null });
    },
    'missed the plugin tables: ',
  ],
  ['the boot recorded no verdict', () => undefined, 'no plugin registration verdict'],
  [
    'the verdict is another container\'s',
    () => fs.writeFileSync(path.join(home, PLUGINS_REGISTERED_MARKER), 'another-container\t2026-01-01T00:00:00.000Z\tok\n'),
    'its plugin registration verdict was not written by this container',
  ],
  [
    'the host marked the first account and the registration of the next one failed',
    () => {
      const fallback = fallbackHome();
      writeCodexRegistrationVerdict(home, { ok: true });
      writeCodexRegistrationVerdict(fallback, { ok: false, reason: 'the plugin tables were not projected here: disk full' });
      process.env.CODEX_RESTING_HOMES = JSON.stringify({ [home]: new Date(Date.now() + 60_000).toISOString() });    },
    'the plugin tables were not projected here: disk full',
  ],
])(
  'when %s, the first turn refuses, records the reason for the host, and starts no codex, even with config writes failing',
  async (_label, arrange, reason) => {
    arrange();
    fs.chmodSync(home, 0o500);
    const callsBefore = fs.readFileSync(process.env.FAKE_CODEX_LOG!, 'utf8');

    const provider = new CodexProvider({}, { systemHooksPath: SYSTEM_HOOKS });
    provider.registerMemorySessionHook(MEMORY_SESSION_HOOK);
    const query = provider.query({ prompt: 'hello', cwd: tmp });
    const drain = async (): Promise<void> => {
      for await (const _event of query.events) {
        // drained
      }
    };
    let failure: unknown = null;
    await drain().then(
      () => undefined,
      (err: unknown) => {
        failure = err;
      },
    );
    expect(String(failure)).toContain(reason);
    const state = getOutboundDb()
      .prepare('SELECT provider_status, provider_failure_reason FROM container_state WHERE id = 1')
      .get() as { provider_status: string; provider_failure_reason: string };
    expect(state.provider_status).toBe('failed');
    expect(state.provider_failure_reason).toContain(reason);
    expect(fs.readFileSync(process.env.FAKE_CODEX_LOG!, 'utf8')).toBe(callsBefore);
  },
);
