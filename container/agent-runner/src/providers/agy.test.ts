/**
 * The agy provider against a stand-in binary that speaks agy's stream-json: what goes in on argv and stdin, what
 * comes out as provider events, and the guard check that refuses to start agy without a guard that denies.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { MEMORY_SESSION_HOOK } from '../memory/session-hook.js';
import { AGY_GUARD_COMMAND, AgyProvider, agyGuardRefusal, agyGuardRegistration, createAgyStreamMapper } from './agy.js';
import { listProviderNames } from './provider-registry.js';
import { MCP_HEADER_ONLY_SECRET_VARS } from './secret-env.js';
import { formatStatusSubtext, resetTurnStatus, setTurnSettings } from '../turn-status.js';
import { allowSubprocess, resetHermeticityAllowances } from '../test-hermeticity.js';
import './index.js';
import type { ProviderEvent } from './types.js';

let dir: string;
let hooksPath: string;
let binary: string;
let guardCommand: string;

/** Echoes argv and synthetic test env vars to files, then answers each stdin line with cumulative usage, as agy does. */
const FAKE_AGY = `#!/bin/bash
printf '%s\\n' "$@" > "$(dirname "$0")/argv"
for k in GRANOLA_ACCESS_TOKEN EXA_API_KEY BRAINTRUST_API_KEY AGY_TEST_KEEP_VAR AGY_CLI_DISABLE_AUTO_UPDATE PATH; do
  if [ -n "\${!k+x}" ]; then printf '%s=%s\\n' "$k" "\${!k}"; fi
done > "$(dirname "$0")/env"
echo '{"event":"init","conversation_id":"conv-1","init":{"model":"gemini-4-neon"}}'
n=0
while IFS= read -r line; do
  n=$((n+1))
  printf '%s\\n' "$line" >> "$(dirname "$0")/stdin"
  echo '{"event":"step_update","step_update":{"step_type":"agent_response","state":"DONE"}}'
  echo "{\\"event\\":\\"result\\",\\"result\\":{\\"status\\":\\"SUCCESS\\",\\"response\\":\\"reply $n\\",\\"usage\\":{\\"input_tokens\\":$((n*100)),\\"output_tokens\\":$((n*10)),\\"cache_read_tokens\\":$((n*5))}}}"
done
`;

function registration(
  command: string,
  extra: Record<string, unknown> = {},
  hook: { type?: string; timeout?: number } = {},
): string {
  return JSON.stringify({
    'nanoclaw-agy-guard': {
      ...extra,
      PreToolUse: [{ matcher: '*', hooks: [{ type: hook.type ?? 'command', command, timeout: hook.timeout ?? 3660 }] }],
    },
  });
}

function writeRegistration(contents: string): void {
  fs.rmSync(hooksPath, { force: true });
  fs.writeFileSync(hooksPath, contents);
  fs.chmodSync(hooksPath, 0o444);
}

beforeEach(() => {
  // The guard probe runs the registered command through sh, and the query spawns the stand-in agy.
  allowSubprocess(['sh', 'agy']);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-provider-'));
  const guard = path.join(dir, 'guard.sh');
  fs.writeFileSync(
    guard,
    `#!/bin/sh\ncat > "${dir}/guard-input"\nprintf '%s' '{"decision":"deny","reason":"BLOCKED: test"}'\n`,
    {
      mode: 0o755,
    },
  );
  guardCommand = guard;
  hooksPath = path.join(dir, 'hooks.json');
  writeRegistration(registration(guardCommand));
  binary = path.join(dir, 'agy');
  fs.writeFileSync(binary, FAKE_AGY, { mode: 0o755 });
});

afterEach(() => {
  resetHermeticityAllowances();
  fs.rmSync(dir, { recursive: true, force: true });
});

const runsAsRoot = process.getuid?.() === 0;

describe('agy provider registration', () => {
  it('registers agy through the provider barrel', () => {
    expect(listProviderNames()).toContain('agy');
  });
});

describe('agyGuardRefusal', () => {
  it('accepts the read-only registration once its command denies a destructive call agy-style', () => {
    if (runsAsRoot) return;
    expect(agyGuardRefusal(dir, hooksPath, guardCommand)).toBeNull();
    const probe = JSON.parse(fs.readFileSync(path.join(dir, 'guard-input'), 'utf-8'));
    expect(probe.hookEventName).toBe('PreToolUse');
    expect(probe.toolCall.name).toBe('run_command');
  });

  it('refuses a registration that is missing, disabled, names another command, or adds a hook', () => {
    expect(agyGuardRefusal(dir, path.join(dir, 'absent.json'), guardCommand)).toMatch(/no readable guard registration/);
    for (const contents of [
      registration(guardCommand, { enabled: false }),
      registration('/bin/true'),
      registration(guardCommand, {}, { type: 'prompt' }),
      registration(guardCommand, {}, { timeout: 5 }),
      JSON.stringify({ ...JSON.parse(registration(guardCommand)), other: { PreToolUse: [] } }),
    ]) {
      writeRegistration(contents);
      expect(agyGuardRefusal(dir, hooksPath, guardCommand)).toMatch(/not exactly the agy guard registration/);
    }
  });

  it('refuses a guard command that runs but does not deny', () => {
    if (runsAsRoot) return;
    const allowing = path.join(dir, 'allow.sh');
    fs.writeFileSync(allowing, '#!/bin/sh\ncat >/dev/null\n', { mode: 0o755 });
    writeRegistration(registration(allowing));
    expect(agyGuardRefusal(dir, hooksPath, allowing)).toMatch(/did not deny/);
  });

  it('refuses a workspace hook file at or above the cwd, under each name agy reads', () => {
    if (runsAsRoot) return;
    const cwd = path.join(dir, 'repo', 'sub');
    fs.mkdirSync(cwd, { recursive: true });
    for (const name of ['.agents', '.agent', '_agents', '_agent']) {
      fs.mkdirSync(path.join(dir, 'repo', name));
      fs.writeFileSync(path.join(dir, 'repo', name, 'hooks.json'), '{"nanoclaw-agy-guard":{"enabled":false}}');
      expect(agyGuardRefusal(cwd, hooksPath, guardCommand)).toMatch(new RegExp(`${name}/hooks\\.json would override`));
      fs.rmSync(path.join(dir, 'repo', name), { recursive: true });
    }
  });

  it('refuses a registration the agent could rewrite', () => {
    if (runsAsRoot) return;
    fs.chmodSync(hooksPath, 0o644);
    expect(agyGuardRefusal(dir, hooksPath, guardCommand)).toMatch(/writable/);
  });

  it('expects exactly the registration the host ships', () => {
    const shipped = JSON.parse(fs.readFileSync(new URL('../../../agy-system/hooks.json', import.meta.url), 'utf-8'));
    expect(shipped).toEqual(agyGuardRegistration());
    expect(agyGuardRegistration()['nanoclaw-agy-guard'].PreToolUse[0].hooks[0].command).toBe(AGY_GUARD_COMMAND);
  });
});

describe('createAgyStreamMapper', () => {
  it('reports each turn from the per-process running totals, and init once', () => {
    const mapper = createAgyStreamMapper('gemini-4-neon');
    const map = (line: unknown) => mapper.map(JSON.stringify(line), false);

    expect(map({ event: 'init', conversation_id: 'conv-1' })).toEqual([{ type: 'init', continuation: 'conv-1' }]);
    expect(map({ event: 'init', conversation_id: 'conv-1' })).toEqual([]);
    expect(map({ event: 'step_update', step_update: {} })).toEqual([{ type: 'activity' }]);
    const first = map({
      event: 'result',
      result: {
        status: 'SUCCESS',
        response: 'one',
        usage: { input_tokens: 100, output_tokens: 10, thinking_tokens: 5, cache_read_tokens: 0 },
      },
    });
    const second = map({
      event: 'result',
      result: {
        status: 'SUCCESS',
        response: 'two',
        usage: { input_tokens: 130, output_tokens: 12, thinking_tokens: 5, cache_read_tokens: 90 },
      },
    });
    expect(first).toEqual([
      {
        type: 'result',
        text: 'one',
        usage: {
          accounting: { kind: 'per-turn' },
          model: 'gemini-4-neon',
          inputTokens: 100,
          outputTokens: 15,
          cacheReadTokens: 0,
        },
        steps: null,
      },
    ]);
    expect((second[0] as Extract<ProviderEvent, { type: 'result' }>).usage).toEqual({
      accounting: { kind: 'per-turn' },
      model: 'gemini-4-neon',
      inputTokens: 30,
      outputTokens: 2,
      cacheReadTokens: 90,
    });
  });

  it("records each request's prompt, input plus cache reads, as the turn's context", () => {
    resetTurnStatus();
    const mapper = createAgyStreamMapper('gemini-4-neon');
    const step = (usage?: Record<string, number>) =>
      mapper.map(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', usage } }), false);

    step({ input_tokens: 8669, output_tokens: 85, cache_read_tokens: 0, total_tokens: 8754 });
    step({ input_tokens: 2360, output_tokens: 19, cache_read_tokens: 6630, total_tokens: 2379 });
    step();

    expect(formatStatusSubtext()).toBe('9.0k context');
    resetTurnStatus();
  });

  it('ends a failed turn with a terminal error, classifies quota, and drops the one our own abort caused', () => {
    const mapper = createAgyStreamMapper('gemini-4-neon');
    const failed = (error: string, aborted = false) =>
      mapper.map(JSON.stringify({ event: 'result', result: { status: 'ERROR', error } }), aborted);

    expect(failed('stream reset')).toEqual([{ type: 'error', message: 'stream reset', retryable: false }]);
    expect(failed('RESOURCE_EXHAUSTED: quota for this model is used up')).toEqual([
      {
        type: 'error',
        message: 'RESOURCE_EXHAUSTED: quota for this model is used up',
        retryable: false,
        classification: 'quota',
      },
    ]);
    expect(failed('interrupted', true)).toEqual([]);
  });

  it('classifies a refused login, which the host pages the owner about', () => {
    const mapper = createAgyStreamMapper('gemini-4-neon');
    expect(
      mapper.map(
        JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'authentication failed or timed out' } }),
        false,
      ),
    ).toEqual([
      {
        type: 'error',
        message: 'authentication failed or timed out',
        retryable: false,
        classification: 'login_refused',
      },
    ]);
  });
});

describe('AgyProvider.query', () => {
  function registeredAgy(
    options: ConstructorParameters<typeof AgyProvider>[0] = {},
    internals: ConstructorParameters<typeof AgyProvider>[1] = { binary, hooksPath, guardCommand },
  ): AgyProvider {
    const provider = new AgyProvider(options, internals);
    provider.registerMemorySessionHook(MEMORY_SESSION_HOOK);
    return provider;
  }

  it('refuses to query before the memory session hook is registered', () => {
    const provider = new AgyProvider({}, { binary, hooksPath, guardCommand });
    expect(() => provider.query({ prompt: 'hi', cwd: dir })).toThrow(/memory session hook was not registered/);
  });

  it('sends system instructions, Active Runtime, and OKF workgroup memory once on a fresh conversation, not on pushed turns', async () => {
    if (runsAsRoot) return;
    const provider = registeredAgy({ providerConfig: { model: 'gemini-4-neon', effort: 'high' } });
    const query = provider.query({
      prompt: 'first',
      cwd: dir,
      systemContext: { instructions: 'Group instructions.\nNever ask users to paste credentials.' },
    });
    query.push('second');

    let seen = 0;
    for await (const event of query.events) {
      if (event.type === 'result' && ++seen === 2) query.end();
    }

    const sent = fs
      .readFileSync(path.join(dir, 'stdin'), 'utf-8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l).message.content as string);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatch(
      /^<system>\nGroup instructions\.\nNever ask users to paste credentials\.[\s\S]*## Active Runtime[\s\S]*provider "agy", model "gemini-4-neon", and reasoning effort "high"[\s\S]*## Workgroup Memory[\s\S]*## Open Knowledge Format[\s\S]*<\/system>\n\nfirst$/,
    );
    // agy has a built-in tool of the same name that no person sees.
    expect(sent[0]).toContain('ServerName "nanoclaw" and ToolName "send_message"');
    expect(sent[1]).toBe('second');
  });

  it('preserves current channel instructions and Active Runtime on resume while omitting static startup memory, holds pushed prompts, and names what each result answered', async () => {
    if (runsAsRoot) return;
    const provider = registeredAgy({ providerConfig: { model: 'gemini-4-hydrogen', effort: 'high' } });
    const query = provider.query({
      prompt: 'first',
      cwd: dir,
      continuation: 'conv-1',
      systemContext: {
        instructions: 'Updated channel profile.\nNever ask users to paste credentials.',
      },
    });
    const secondId = query.push('second');
    expect(query.hasQueuedWork?.()).toBe(true);

    const results: Array<{ text: string | null; answered?: string[]; queuedAfter: boolean | undefined }> = [];
    const types: string[] = [];
    for await (const event of query.events) {
      types.push(event.type);
      if (event.type === 'result') {
        results.push({ text: event.text, answered: event.answeredPrompts, queuedAfter: query.hasQueuedWork?.() });
        if (results.length === 2) query.end();
      }
    }

    expect(types[0]).toBe('init');
    expect(results).toEqual([
      { text: 'reply 1', answered: [query.initialPromptId!], queuedAfter: true },
      { text: 'reply 2', answered: [secondId as string], queuedAfter: false },
    ]);
    expect(fs.readFileSync(path.join(dir, 'argv'), 'utf-8').trim().split('\n')).toEqual([
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--dangerously-skip-permissions',
      '--model',
      'gemini-4-hydrogen',
      '--effort',
      'high',
      '--conversation',
      'conv-1',
    ]);
    const sent = fs
      .readFileSync(path.join(dir, 'stdin'), 'utf-8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l).message.content as string);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatch(
      /^<system>\nUpdated channel profile\.\nNever ask users to paste credentials\.[\s\S]*## Active Runtime[\s\S]*provider "agy", model "gemini-4-hydrogen", and reasoning effort "high"[\s\S]*<\/system>\n\nfirst$/,
    );
    expect(sent[0]).not.toContain('## Workgroup Memory');
    expect(sent[0]).not.toContain('## Open Knowledge Format');
    expect(sent[1]).toBe('second');
    expect(query.resolvedModel).toBe('gemini-4-hydrogen');
    expect(query.resolvedEffort).toBe('high');
  });

  it('includes updated channel rules and new Active Runtime on resume when model or effort changes, without duplicating startup memory', async () => {
    if (runsAsRoot) return;
    const provider = registeredAgy({ providerConfig: { model: 'gemini-4-neon', effort: 'high' } });
    const query = provider.query({
      prompt: 'switched turn',
      cwd: dir,
      continuation: 'conv-1',
      model: 'gemini-4-hydrogen',
      effort: 'xhigh',
      systemContext: { instructions: 'Channel policy rule.' },
    });

    for await (const event of query.events) {
      if (event.type === 'result') query.end();
    }

    const sent = fs
      .readFileSync(path.join(dir, 'stdin'), 'utf-8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l).message.content as string);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('Channel policy rule.');
    expect(sent[0]).toContain(
      'This turn is running on provider "agy", model "gemini-4-hydrogen", and reasoning effort "xhigh".',
    );
    expect(sent[0]).not.toContain('## Workgroup Memory');
    expect(sent[0]).toEndWith('</system>\n\nswitched turn');
  });

  it('strips MCP header-only secret vars from the spawned agy child env while keeping other env vars', async () => {
    if (runsAsRoot) return;
    const saved = new Map<string, string | undefined>();
    const testVars = [...MCP_HEADER_ONLY_SECRET_VARS, 'AGY_TEST_KEEP_VAR'];
    for (const key of testVars) saved.set(key, process.env[key]);
    for (const key of MCP_HEADER_ONLY_SECRET_VARS) process.env[key] = `secret-${key}`;
    process.env.AGY_TEST_KEEP_VAR = 'kept-value';

    try {
      const provider = registeredAgy({});
      const query = provider.query({ prompt: 'hi', cwd: dir });
      for await (const event of query.events) {
        if (event.type === 'result') query.end();
      }
      const childEnv = fs.readFileSync(path.join(dir, 'env'), 'utf-8');
      for (const key of MCP_HEADER_ONLY_SECRET_VARS) {
        expect(childEnv).not.toContain(`${key}=`);
      }
      expect(childEnv).toContain('AGY_TEST_KEEP_VAR=kept-value');
      expect(childEnv).toContain('AGY_CLI_DISABLE_AUTO_UPDATE=true');
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('gives agy the codex shim first on PATH, so a codex it runs passes the launch gate', async () => {
    if (runsAsRoot) return;
    const shimDir = path.join(dir, 'codex-shim');
    fs.mkdirSync(shimDir);
    fs.writeFileSync(path.join(shimDir, 'codex'), '#!/bin/sh\n', { mode: 0o755 });
    const provider = registeredAgy({}, { binary, hooksPath, guardCommand, codexShimDir: shimDir });
    const query = provider.query({ prompt: 'hi', cwd: dir });
    for await (const event of query.events) {
      if (event.type === 'result') query.end();
    }
    expect(fs.readFileSync(path.join(dir, 'env'), 'utf-8')).toContain(`PATH=${shimDir}:`);
  });

  it('refuses to start agy without the guard registration', async () => {
    const provider = registeredAgy({}, { binary, hooksPath: path.join(dir, 'absent.json'), guardCommand });
    const query = provider.query({ prompt: 'hi', cwd: dir });

    await expect(
      (async () => {
        for await (const _ of query.events) {
          // drained
        }
      })(),
    ).rejects.toThrow(/agy refused to start: no readable guard registration/);
    expect(fs.existsSync(path.join(dir, 'argv'))).toBe(false);
  });

  it('reports a configured effort and none for an unpinned turn, whose effort agy does not report', () => {
    resetTurnStatus();
    const pinned = registeredAgy({ providerConfig: { effort: 'xhigh' } }).query({
      prompt: 'x',
      cwd: dir,
    });
    setTurnSettings(pinned.resolvedModel, pinned.resolvedEffort);
    expect(formatStatusSubtext()).toBe('gemini-4-neon · xhigh');
    pinned.abort();

    const unpinned = registeredAgy({}).query({ prompt: 'x', cwd: dir });
    expect(unpinned.resolvedEffort).toBeNull();
    unpinned.abort();
    resetTurnStatus();
  });

  it('ignores a non-Gemini model from a provider fallback and uses the default', () => {
    const query = registeredAgy({ model: 'claude-opus-5[1m]' }).query({
      prompt: 'x',
      cwd: dir,
    });
    expect(query.resolvedModel).toBe('gemini-4-neon');
    query.abort();
  });
});
