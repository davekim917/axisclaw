import { afterEach, beforeEach, expect, it, setSystemTime } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { getOutboundDb } from '../mailbox/sqlite/connection.js';
import { closeSessionDb, initTestSessionDb } from '../modules/mailbox/testing.js';
import { MEMORY_SESSION_HOOK } from '../memory/session-hook.js';
import { writeCodexRegistrationVerdict } from '../codex-home-sentinel.js';
import { CodexProvider } from './codex.js';

const SYSTEM_HOOKS = new URL('../../../codex-system/hooks.json', import.meta.url).pathname;
const ENV_KEYS = [
  'PATH',
  'FAKE_CODEX_SYSTEM_HOOKS',
  'CODEX_HOME',
  'FAKE_CODEX_LOG',
  'FAKE_CODEX_MODE',
  'CODEX_HEALTH_PROBE_QUIET_MS',
];
const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

let tmpDir = '';

beforeEach(() => {
  initTestSessionDb();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-abort-'));
});

afterEach(() => {
  setSystemTime();
  closeSessionDb();
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/**
 * An app-server whose turn runs until it is interrupted, as a long shell command does. FAKE_CODEX_MODE:
 * `interrupt-fails` refuses every interrupt; `slow-refresh` answers thread/start and the second rate-limit read late.
 */
const FAKE_CODEX = `#!/usr/bin/env bun
import fs from 'fs';
import readline from 'readline';

const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
const log = (value) => fs.appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify(value) + '\\n');
const mode = process.env.FAKE_CODEX_MODE || '';
let rateReads = 0;
const later = (ms, fn) => setTimeout(fn, ms);
const lines = readline.createInterface({ input: process.stdin });
lines.on('line', (line) => {
  const request = JSON.parse(line);
  log({ method: request.method });
  if (request.method === 'initialize') return send({ id: request.id, result: { userAgent: 'fake-codex' } });
  if (request.method === 'hooks/list') {
    const hooksPath = process.env.FAKE_CODEX_SYSTEM_HOOKS;
    const rows = ['pre_tool_use', 'post_tool_use'].map((event, index) => ({
      key: hooksPath + ':' + event + ':0:0', eventName: event, handlerType: 'command', sourcePath: hooksPath,
      source: 'system', pluginId: null, displayOrder: index, enabled: true, isManaged: true, trustStatus: 'managed',
    }));
    return send({ id: request.id, result: { data: [{ cwd: process.cwd(), hooks: rows, warnings: [], errors: [] }] } });
  }
  if (request.method === 'account/rateLimits/read') {
    rateReads++;
    if (mode === 'slow-refresh' && rateReads === 2) {
      return later(500, () => send({ id: request.id, result: { rateLimits: {
        primary: { usedPercent: 10, windowDurationMins: 300 }, secondary: { usedPercent: 20, windowDurationMins: 10080 },
      } } }));
    }
    return send({ id: request.id, result: { rateLimits: {
      primary: { usedPercent: 10, windowDurationMins: 300 }, secondary: { usedPercent: 20, windowDurationMins: 10080 },
    } } });
  }
  if (request.method === 'thread/start' || request.method === 'thread/resume') {
    const reply = () => send({ id: request.id, result: { thread: { id: 'thread-1', status: { type: 'idle' } } } });
    return mode === 'slow-refresh' ? later(300, reply) : reply();
  }
  if (request.method === 'turn/start') {
    send({ id: request.id, result: { turn: { id: 'turn-1' } } });
    send({ method: 'turn/started', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'inProgress', items: [] } } });
    return send({ method: 'item/started', params: { threadId: 'thread-1', turnId: 'turn-1',
      item: { id: 'command-1', type: 'commandExecution', status: 'inProgress' } } });
  }
  if (request.method === 'turn/interrupt') {
    if (mode === 'interrupt-fails') return send({ id: request.id, error: { code: -32000, message: 'busy' } });
    send({ id: request.id, result: {} });
    return send({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'interrupted', items: [] } } });
  }
  if (request.method === 'thread/read') return send({ id: request.id, result: { thread: { status: { type: 'active' } } } });
  if (request.method === 'thread/list') return send({ id: request.id, result: { data: [] } });
});
`;

function setup(mode: string): { methods: () => string[] } {
  const binDir = path.join(tmpDir, 'bin');
  const logPath = path.join(tmpDir, 'requests.jsonl');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'codex-home'), { recursive: true });
  fs.writeFileSync(path.join(binDir, 'codex'), FAKE_CODEX, { mode: 0o755 });
  process.env.PATH = `${binDir}:${process.env.PATH ?? ''}`;
  process.env.FAKE_CODEX_SYSTEM_HOOKS = SYSTEM_HOOKS;
  process.env.CODEX_HOME = path.join(tmpDir, 'codex-home');
  writeCodexRegistrationVerdict(path.join(tmpDir, 'codex-home'), { ok: true });
  process.env.FAKE_CODEX_LOG = logPath;
  process.env.FAKE_CODEX_MODE = mode;
  process.env.CODEX_HEALTH_PROBE_QUIET_MS = '600000';
  return {
    methods: () =>
      fs.existsSync(logPath)
        ? fs
            .readFileSync(logPath, 'utf8')
            .trim()
            .split('\n')
            .map((line) => (JSON.parse(line) as { method: string }).method)
        : [],
  };
}

async function until(condition: () => boolean, what: string): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > 4000) throw new Error(`${what} never happened`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function providerStatus(): string | null {
  const row = getOutboundDb().prepare('SELECT provider_status FROM container_state WHERE id = 1').get() as {
    provider_status: string | null;
  } | null;
  return row?.provider_status ?? null;
}

function startQuery() {
  const provider = new CodexProvider({}, { systemHooksPath: SYSTEM_HOOKS });
  provider.registerMemorySessionHook(MEMORY_SESSION_HOOK);
  const query = provider.query({ prompt: 'run the long migration', cwd: tmpDir });
  const events: Array<{ type: string }> = [];
  const drained = (async () => {
    for await (const event of query.events) events.push(event);
  })();
  return { query, events, drained };
}

it('abort() interrupts a running turn and ends the stream without an error event', async () => {
  const { methods } = setup('');
  const { query, events, drained } = startQuery();
  await until(() => methods().includes('turn/start'), 'turn/start');
  await new Promise((resolve) => setTimeout(resolve, 100));

  query.abort();
  await drained;

  expect(methods()).toContain('turn/interrupt');
  expect(methods().filter((method) => method === 'turn/start')).toHaveLength(1);
  expect(providerStatus()).toBe('idle');
  expect(events.some((event) => event.type === 'error' || event.type === 'result')).toBe(false);
}, 8_000);

it('when the interrupt fails, retries it once, then ends the app-server so the stream still ends', async () => {
  const { methods } = setup('interrupt-fails');
  const { query, drained } = startQuery();
  await until(() => methods().includes('turn/start'), 'turn/start');
  await new Promise((resolve) => setTimeout(resolve, 100));

  query.abort();
  await drained;

  expect(methods().filter((method) => method === 'turn/interrupt')).toHaveLength(2);
  // The host's self-heal keys on a `failed` provider status; a stop the person asked for must never read as one.
  expect(providerStatus()).toBe('idle');
}, 8_000);

it('an abort during the pre-turn rate-limit refresh starts no turn', async () => {
  const { methods } = setup('slow-refresh');
  const { query, events, drained } = startQuery();
  await until(() => methods().includes('thread/start'), 'thread/start');
  // The tracker's clock: the refresh after thread start now finds the bind-time read stale.
  setSystemTime(new Date(Date.now() + 10 * 60_000));
  await until(() => methods().filter((method) => method === 'account/rateLimits/read').length === 2, 'the refresh');

  query.abort();
  await drained;

  expect(methods()).not.toContain('turn/start');
  expect(events.some((event) => event.type === 'error' || event.type === 'result')).toBe(false);
}, 8_000);
