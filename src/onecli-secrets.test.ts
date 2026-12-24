import { readFileSync } from 'fs';

import { describe, expect, test, vi, beforeEach, afterEach } from 'vitest';

import { log } from './log.js';
import {
  agentsHoldingSecret,
  assertNotReservedIdentity,
  applyOnecliSecrets,
  assertSecretNotReserved,
  credentialReader,
  enforceReservedSecret,
  reservedAgentStrays,
  reservedVaultSecrets,
  secretsHeldBy,
  ensureOnecliAgent,
  grantOnecliSecretToAgent,
  mergeWorkgroupAndGroupSecrets,
  ONECLI_PREVIEW_SUFFIX,
  onecliIdentityBaseCandidates,
  resolveModalBlenderAllowedHost,
  resolveOnecliSpawnIdentity,
  resolveSecretUuids,
  grantsOpenCode,
  resolveSpawnSecrets,
  sharedHostSecrets,
  slackUserTokenSecrets,
  __resetCachesForTest,
  __setSecretsCacheForTest,
  __test,
} from './onecli-secrets.js';

// Mock child_process so tests never call the local gateway or spawn a real
// process. `execFileSync` is mocked too — not because the module may use it,
// but so the tripwire below can prove it never does.
// Hoisted via vi.mock so it applies before the module imports.
vi.mock('child_process', async () => {
  const actual = await vi.importActual<typeof import('child_process')>('child_process');
  return {
    ...actual,
    execFile: vi.fn(),
    execFileSync: vi.fn(),
    execSync: vi.fn(),
    spawnSync: vi.fn(),
  };
});

import { execFile, execFileSync, execSync, spawnSync } from 'child_process';

// Type-safe handles to the mocked functions. `mockedExec` keeps the historic
// name and the historic `[bin, argv]` call shape — `execFile`'s first two
// parameters are the same as `execFileSync`'s.
const mockedExec = vi.mocked(execFile) as unknown as ReturnType<typeof vi.fn>;
const syncSpies = [vi.mocked(execFileSync), vi.mocked(execSync), vi.mocked(spawnSync)];

type ExecFileCallback = (error: Error | null, stdout: string, stderr: string) => void;

/**
 * Adapts a `(bin, argv) => stdout` responder to `execFile`'s callback shape,
 * answering on a later microtask so the tests exercise the real asynchrony.
 */
function toCallbackImpl(fn: (bin: unknown, argv: unknown) => string) {
  return (bin: unknown, argv: unknown, _options: unknown, callback: unknown) => {
    const done = callback as ExecFileCallback;
    const out = fn(bin, argv);
    queueMicrotask(() => done(null, out, ''));
    return { stdin: { on: () => undefined, end: () => undefined } };
  };
}

function respond(fn: (bin: unknown, argv: unknown) => string): void {
  mockedExec.mockImplementation(toCallbackImpl(fn));
}

function respondOnce(fn: (bin: unknown, argv: unknown) => string): void {
  mockedExec.mockImplementationOnce(toCallbackImpl(fn));
}

/**
 * Like `respond`, but every call parks until the test releases it. Lets a test
 * hold a listing open while other callers arrive, which is the only way to
 * observe whether concurrent misses coalesce onto one request.
 */
function respondDeferred(fn: (bin: unknown, argv: unknown) => string): { releaseAll: () => void; parked: number } {
  const waiting: Array<() => void> = [];
  const state = {
    releaseAll: () => {
      const pending = waiting.splice(0, waiting.length);
      for (const release of pending) release();
    },
    get parked() {
      return waiting.length;
    },
  };
  mockedExec.mockImplementation((bin: unknown, argv: unknown, _options: unknown, callback: unknown) => {
    const done = callback as ExecFileCallback;
    waiting.push(() => done(null, fn(bin, argv), ''));
    return undefined;
  });
  return state as { releaseAll: () => void; parked: number };
}

// OneCLI gateway calls go through curl. These predicates match an
// execFileSync call shaped as [bin, args].
const isAgentsListCall = (c: unknown[]): boolean =>
  c[0] === 'curl' &&
  (c[1] as string[]).some((a) => String(a).includes('/v1/agents?')) &&
  !(c[1] as string[]).some((a) => String(a).includes('/grants'));
const isSecretsListCall = (c: unknown[]): boolean =>
  c[0] === 'curl' && (c[1] as string[]).some((a) => String(a).includes('/v1/secrets'));
const isAgentGrantsCall = (c: unknown[]): boolean =>
  c[0] === 'curl' && (c[1] as string[]).some((a) => String(a).includes('/grants'));
const isAgentCreateCall = (c: unknown[]): boolean =>
  c[0] === 'curl' &&
  (c[1] as string[]).includes('POST') &&
  (c[1] as string[]).some((a) => String(a).endsWith('/v1/agents'));
const grantMutation = (c: unknown[]): { method: string; url: string } | undefined => {
  if (c[0] !== 'curl') return undefined;
  const argv = c[1] as string[];
  const methodIndex = argv.indexOf('-X');
  const method = methodIndex >= 0 ? argv[methodIndex + 1] : undefined;
  const url = argv.find((arg) => arg.includes('/grants/secrets/'));
  return method && url ? { method, url } : undefined;
};

beforeEach(() => {
  __resetCachesForTest();
  mockedExec.mockReset();
  for (const spy of syncSpies) spy.mockReset();
});

afterEach(() => {
  // Tripwire: nothing in this module may reach a BLOCKING child_process call.
  // A sync curl here parks the host event loop for the whole gateway round
  // trip on every container spawn — issue #315.
  for (const spy of syncSpies) expect(spy).not.toHaveBeenCalled();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const AGENT_FIXTURE = {
  data: [
    {
      id: '11111111-1111-1111-1111-111111111111',
      name: 'example-retail',
      identifier: 'example-retail',
      secretMode: 'selective',
    },
    {
      id: '22222222-2222-2222-2222-222222222222',
      name: 'helper-codex',
      identifier: 'example-labs-codex',
      secretMode: 'all',
    },
  ],
};

const SECRET_FIXTURE = {
  data: [
    { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', name: 'Datafold-ExampleRetail' },
    { id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', name: 'Fivetran-ExampleRetail' },
    { id: 'cccccccc-cccc-cccc-cccc-cccccccccccc', name: 'Hex' },
    { id: 'dddddddd-dddd-dddd-dddd-dddddddddddd', name: 'Anthropic' },
  ],
};

function setupCliResponses(): void {
  respond((bin: unknown, rawArgs: unknown) => {
    const argv = (rawArgs ?? []) as string[];
    // LIST ops go through the gateway API via curl; route by the URL in argv.
    if (bin === 'curl') {
      const url = argv.join(' ');
      if (url.includes('/grants')) {
        const agentId = url.match(/\/v1\/agents\/([^/]+)\/grants/)?.[1];
        return JSON.stringify({ agentId, mode: 'grants', connections: [], secrets: [] });
      }
      if (url.includes('/v1/agents')) return JSON.stringify(AGENT_FIXTURE);
      if (url.includes('/v1/secrets')) return JSON.stringify(SECRET_FIXTURE);
      return '';
    }
    return '';
  });
}

describe('isUuid', async () => {
  test('accepts canonical UUID', async () => {
    expect(__test.isUuid('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')).toBe(true);
  });

  test('accepts mixed-case hex', async () => {
    expect(__test.isUuid('AAaaAAaa-AAAA-aaaa-AAAA-aaaaAAAAaaaa')).toBe(true);
  });

  test('rejects non-UUID strings (secret names)', async () => {
    expect(__test.isUuid('Datafold-ExampleRetail')).toBe(false);
    expect(__test.isUuid('Anthropic')).toBe(false);
    expect(__test.isUuid('')).toBe(false);
  });

  test('rejects malformed UUIDs', async () => {
    expect(__test.isUuid('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa')).toBe(false); // short
    expect(__test.isUuid('zzzzzzzz-aaaa-aaaa-aaaa-aaaaaaaaaaaa')).toBe(false); // bad hex
  });
});

describe('applyOnecliSecrets — no-op paths', async () => {
  test('does nothing when declarations is undefined', async () => {
    await applyOnecliSecrets('example-retail', undefined);
    expect(mockedExec).not.toHaveBeenCalled();
  });

  test('does nothing when declarations is empty', async () => {
    await applyOnecliSecrets('example-retail', []);
    expect(mockedExec).not.toHaveBeenCalled();
  });
});

describe('ensureOnecliAgent', async () => {
  test('lists once and skips create for an existing agent, then reuses the cache', async () => {
    setupCliResponses();

    await expect(ensureOnecliAgent({ name: 'Example Retail', identifier: 'example-retail' })).resolves.toEqual({
      name: 'Example Retail',
      identifier: 'example-retail',
      created: false,
    });
    await expect(ensureOnecliAgent({ name: 'Example Retail', identifier: 'example-retail' })).resolves.toEqual({
      name: 'Example Retail',
      identifier: 'example-retail',
      created: false,
    });

    expect(mockedExec.mock.calls.filter(isAgentsListCall)).toHaveLength(1);
    expect(mockedExec.mock.calls.filter(isAgentCreateCall)).toHaveLength(0);
  });

  test('creates a missing agent once and caches the returned UUID', async () => {
    respond((bin: unknown, rawArgs: unknown) => {
      const argv = (rawArgs ?? []) as string[];
      if (bin !== 'curl') return '';
      const url = argv.join(' ');
      if (url.includes('/v1/agents?')) return JSON.stringify({ data: [] });
      if (url.includes('/v1/agents')) {
        return `${JSON.stringify({
          id: '33333333-3333-3333-3333-333333333333',
          name: 'New Agent',
          identifier: 'new-agent',
        })}\n201`;
      }
      return '';
    });

    await expect(ensureOnecliAgent({ name: 'New Agent', identifier: 'new-agent' })).resolves.toEqual({
      name: 'New Agent',
      identifier: 'new-agent',
      created: true,
    });
    expect((await ensureOnecliAgent({ name: 'New Agent', identifier: 'new-agent' })).created).toBe(false);
    expect(mockedExec.mock.calls.filter(isAgentsListCall)).toHaveLength(1);
    expect(mockedExec.mock.calls.filter(isAgentCreateCall)).toHaveLength(1);
  });

  test('treats a create race returning 409 as success only after the agent is visible', async () => {
    let listCalls = 0;
    respond((bin: unknown, rawArgs: unknown) => {
      const argv = (rawArgs ?? []) as string[];
      if (bin !== 'curl') return '';
      const url = argv.join(' ');
      if (url.includes('/v1/agents?')) {
        listCalls++;
        return listCalls === 1
          ? JSON.stringify({ data: [] })
          : JSON.stringify({
              data: [
                {
                  id: '33333333-3333-3333-3333-333333333333',
                  name: 'Raced Agent',
                  identifier: 'raced-agent',
                },
              ],
            });
      }
      if (url.includes('/v1/agents')) return `${JSON.stringify({ error: 'already exists' })}\n409`;
      return '';
    });

    expect((await ensureOnecliAgent({ name: 'Raced Agent', identifier: 'raced-agent' })).created).toBe(false);
    expect(listCalls).toBe(2);
  });

  test('fails closed on an unexpected create response', async () => {
    respond((bin: unknown, rawArgs: unknown) => {
      const argv = (rawArgs ?? []) as string[];
      if (bin !== 'curl') return '';
      const url = argv.join(' ');
      if (url.includes('/v1/agents?')) return JSON.stringify({ data: [] });
      if (url.includes('/v1/agents')) return `${JSON.stringify({ error: 'unavailable' })}\n503`;
      return '';
    });

    await expect(ensureOnecliAgent({ name: 'New Agent', identifier: 'new-agent' })).rejects.toThrow(
      /OneCLI agent create failed with HTTP 503/,
    );
  });
});

describe('applyOnecliSecrets — happy path', async () => {
  test('uses the grants API instead of removed legacy OneCLI agent commands', async () => {
    setupCliResponses();

    await applyOnecliSecrets('example-retail', ['Anthropic']);

    expect(mockedExec.mock.calls.some(isAgentGrantsCall)).toBe(true);
    expect(mockedExec.mock.calls.some((c) => c[0] === 'onecli')).toBe(false);
  });

  test('resolves names to UUIDs and attaches each missing secret grant', async () => {
    setupCliResponses();

    await applyOnecliSecrets('example-retail', ['Datafold-ExampleRetail', 'Hex', 'Anthropic']);

    const rawCalls = mockedExec.mock.calls;

    // Order: agents list (UUID resolution) → secrets list (name resolution)
    // → grants read → missing grant mutations, all via the gateway API.
    const agentsListIdx = rawCalls.findIndex(isAgentsListCall);
    const secretsListIdx = rawCalls.findIndex(isSecretsListCall);
    const grantsIdx = rawCalls.findIndex(isAgentGrantsCall);
    expect(agentsListIdx).toBeGreaterThanOrEqual(0);
    expect(secretsListIdx).toBeGreaterThan(agentsListIdx);
    expect(grantsIdx).toBeGreaterThan(secretsListIdx);

    expect(rawCalls.map(grantMutation).filter(Boolean)).toEqual([
      {
        method: 'PUT',
        url: 'http://127.0.0.1:10254/v1/agents/11111111-1111-1111-1111-111111111111/grants/secrets/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      },
      {
        method: 'PUT',
        url: 'http://127.0.0.1:10254/v1/agents/11111111-1111-1111-1111-111111111111/grants/secrets/cccccccc-cccc-cccc-cccc-cccccccccccc',
      },
      {
        method: 'PUT',
        url: 'http://127.0.0.1:10254/v1/agents/11111111-1111-1111-1111-111111111111/grants/secrets/dddddddd-dddd-dddd-dddd-dddddddddddd',
      },
    ]);
  });

  test('accepts UUIDs passed directly in declarations', async () => {
    setupCliResponses();

    await applyOnecliSecrets('example-retail', ['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa']);

    const mutations = mockedExec.mock.calls.map(grantMutation).filter(Boolean);
    expect(mutations).toHaveLength(1);
    expect(mutations[0]?.url).toContain('/grants/secrets/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
  });

  test('mixes names and UUIDs in a single call', async () => {
    setupCliResponses();

    await applyOnecliSecrets('example-retail', ['Datafold-ExampleRetail', 'cccccccc-cccc-cccc-cccc-cccccccccccc']);

    const urls = mockedExec.mock.calls
      .map(grantMutation)
      .filter((mutation): mutation is { method: string; url: string } => Boolean(mutation))
      .map((mutation) => mutation.url);
    expect(urls).toEqual([
      expect.stringContaining('/grants/secrets/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),
      expect.stringContaining('/grants/secrets/cccccccc-cccc-cccc-cccc-cccccccccccc'),
    ]);
  });

  test('removes undeclared secret grants before adding missing grants without touching connections', async () => {
    respond((bin: unknown, rawArgs: unknown) => {
      const argv = (rawArgs ?? []) as string[];
      if (bin !== 'curl') return '';
      const url = argv.join(' ');
      if (url.includes('/grants')) {
        return JSON.stringify({
          agentId: '11111111-1111-1111-1111-111111111111',
          mode: 'grants',
          connections: [{ connectionId: 'connection-that-must-not-change' }],
          secrets: [
            { secretId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' },
            { secretId: 'dddddddd-dddd-dddd-dddd-dddddddddddd' },
          ],
        });
      }
      if (url.includes('/v1/agents')) return JSON.stringify(AGENT_FIXTURE);
      if (url.includes('/v1/secrets')) return JSON.stringify(SECRET_FIXTURE);
      return '';
    });

    await applyOnecliSecrets('example-retail', ['Datafold-ExampleRetail', 'Anthropic']);

    expect(mockedExec.mock.calls.map(grantMutation).filter(Boolean)).toEqual([
      {
        method: 'DELETE',
        url: 'http://127.0.0.1:10254/v1/agents/11111111-1111-1111-1111-111111111111/grants/secrets/bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      },
      {
        method: 'PUT',
        url: 'http://127.0.0.1:10254/v1/agents/11111111-1111-1111-1111-111111111111/grants/secrets/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      },
    ]);
    expect(mockedExec.mock.calls.flatMap((call) => call[1] as string[]).join(' ')).not.toContain(
      'connection-that-must-not-change',
    );
  });
});

describe('grantOnecliSecretToAgent', async () => {
  const HELD = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const AGENT_URL = 'http://127.0.0.1:10254/v1/agents/11111111-1111-1111-1111-111111111111/grants/secrets';

  function holding(secretIds: string[]): void {
    respond((bin: unknown, rawArgs: unknown) => {
      const url = ((rawArgs ?? []) as string[]).join(' ');
      if (bin !== 'curl') return '';
      if (url.includes('/grants/secrets/')) return '';
      if (url.includes('/grants')) {
        const agentId = url.match(/\/v1\/agents\/([^/]+)\/grants/)?.[1];
        return JSON.stringify({
          agentId,
          mode: 'grants',
          connections: [],
          secrets: secretIds.map((secretId) => ({ secretId })),
        });
      }
      if (url.includes('/v1/agents')) return JSON.stringify(AGENT_FIXTURE);
      return '';
    });
  }

  test('adds the one grant and removes nothing the agent already holds', async () => {
    holding([HELD]);
    await grantOnecliSecretToAgent('example-retail', { id: 'cccccccc-cccc-cccc-cccc-cccccccccccc', name: 'Hex' });
    expect(mockedExec.mock.calls.map(grantMutation).filter(Boolean)).toEqual([
      { method: 'PUT', url: `${AGENT_URL}/cccccccc-cccc-cccc-cccc-cccccccccccc` },
    ]);
  });

  test('changes nothing when the agent already holds it', async () => {
    holding([HELD]);
    await grantOnecliSecretToAgent('example-retail', { id: HELD, name: 'Datafold-ExampleRetail' });
    expect(mockedExec.mock.calls.map(grantMutation).filter(Boolean)).toEqual([]);
  });

  test("refuses another agent's reserved token before touching the vault", async () => {
    holding([]);
    await expect(
      grantOnecliSecretToAgent('example-retail', { id: HELD, name: 'approved-run-example token' }),
    ).rejects.toThrow(/reserved to OneCLI agent approved-run-example/);
    expect(mockedExec).not.toHaveBeenCalled();
  });
});

describe('applyOnecliSecrets — fail-closed paths', async () => {
  test("throws when agent identifier doesn't exist in vault", async () => {
    setupCliResponses();

    await expect(applyOnecliSecrets('does-not-exist', ['Anthropic'])).rejects.toThrow(
      /agent with identifier "does-not-exist" not found/,
    );
    expect(mockedExec.mock.calls.map(grantMutation).filter(Boolean)).toHaveLength(0);
  });

  test("throws when a declared secret NAME doesn't resolve", async () => {
    setupCliResponses();

    await expect(applyOnecliSecrets('example-retail', ['Datafold-ExampleRetail', 'Mistyped-Name'])).rejects.toThrow(
      /secret\(s\) not found in vault: Mistyped-Name/,
    );
    // No grant mutation should have been issued — fail-closed before apply.
    expect(mockedExec.mock.calls.map(grantMutation).filter(Boolean)).toHaveLength(0);
  });

  test("throws when a declared UUID doesn't exist in vault", async () => {
    setupCliResponses();
    const phantomUuid = '99999999-9999-9999-9999-999999999999';

    await expect(applyOnecliSecrets('example-retail', [phantomUuid])).rejects.toThrow(
      new RegExp(`secret\\(s\\) not found in vault: ${phantomUuid}`),
    );
  });

  test('reports ALL unresolvable names in one error', async () => {
    setupCliResponses();

    await expect(applyOnecliSecrets('example-retail', ['Bad-One', 'Anthropic', 'Bad-Two'])).rejects.toThrow(
      /Bad-One, Bad-Two/,
    );
  });

  test('throws without mutating when the grants response is malformed', async () => {
    setupCliResponses();
    respondOnce(() => JSON.stringify(AGENT_FIXTURE));
    respondOnce(() => JSON.stringify(SECRET_FIXTURE));
    respondOnce(() => JSON.stringify({ mode: 'grants', connections: [], secrets: [] }));

    await expect(applyOnecliSecrets('example-retail', ['Anthropic'])).rejects.toThrow(
      /Malformed OneCLI grants response/,
    );
    expect(mockedExec.mock.calls.map(grantMutation).filter(Boolean)).toHaveLength(0);
  });
});

describe('applyOnecliSecrets — caching', async () => {
  test('reuses cached identifier→UUID after first lookup', async () => {
    setupCliResponses();

    await applyOnecliSecrets('example-retail', ['Anthropic']);
    const firstCallCount = mockedExec.mock.calls.filter(isAgentsListCall).length;

    await applyOnecliSecrets('example-retail', ['Hex']);
    const secondCallCount = mockedExec.mock.calls.filter(isAgentsListCall).length;

    // First call populated the cache; second call should NOT re-list agents.
    expect(secondCallCount).toBe(firstCallCount);
  });

  test('cache miss triggers refresh of agents list', async () => {
    // First call resolves 'example-retail'. Then we add a NEW agent fixture
    // that contains an identifier we'll ask for — the cache miss should
    // re-issue `agents list` and discover it.
    let callsToAgentsList = 0;
    respond((bin: unknown, rawArgs: unknown) => {
      const argv = (rawArgs ?? []) as string[];
      if (bin === 'curl') {
        const url = argv.join(' ');
        if (url.includes('/grants')) {
          const agentId = url.match(/\/v1\/agents\/([^/]+)\/grants/)?.[1];
          return JSON.stringify({ agentId, mode: 'grants', connections: [], secrets: [] });
        }
        if (url.includes('/v1/agents')) {
          callsToAgentsList++;
          if (callsToAgentsList === 1) return JSON.stringify(AGENT_FIXTURE);
          // Second call: include a new agent
          return JSON.stringify({
            data: [
              ...AGENT_FIXTURE.data,
              {
                id: '33333333-3333-3333-3333-333333333333',
                name: 'newly-created',
                identifier: 'newly-created-identifier',
                secretMode: 'selective',
              },
            ],
          });
        }
        if (url.includes('/v1/secrets')) return JSON.stringify(SECRET_FIXTURE);
        return '';
      }
      return '';
    });

    await applyOnecliSecrets('example-retail', ['Anthropic']);
    expect(callsToAgentsList).toBe(1);

    await applyOnecliSecrets('newly-created-identifier', ['Anthropic']);
    expect(callsToAgentsList).toBe(2);
  });
});

describe('mergeWorkgroupAndGroupSecrets — C3', async () => {
  test('test_merge_workgroup_baseline_plus_group_additive', async () => {
    const result = mergeWorkgroupAndGroupSecrets(['Anthropic', 'Exa'], ['Datafold-Example Labs']);
    expect(result).toEqual(['Anthropic', 'Exa', 'Datafold-Example Labs']);
  });

  test('test_merge_dedup_when_group_repeats_workgroup_secret', async () => {
    const result = mergeWorkgroupAndGroupSecrets(['Anthropic', 'Exa'], ['Anthropic', 'Datafold-Example Labs']);
    // Anthropic appears in both — only one copy in output, workgroup order preserved
    expect(result).toEqual(['Anthropic', 'Exa', 'Datafold-Example Labs']);
  });

  test('test_merge_empty_workgroup_passes_through', async () => {
    const result = mergeWorkgroupAndGroupSecrets([], ['Datafold-Example Labs']);
    expect(result).toEqual(['Datafold-Example Labs']);
  });

  test('test_merge_empty_group_passes_through', async () => {
    const result = mergeWorkgroupAndGroupSecrets(['Anthropic', 'Exa'], []);
    expect(result).toEqual(['Anthropic', 'Exa']);
  });

  test('test_merge_per_group_cannot_subtract', async () => {
    // Per-group list is additive only — cannot remove workgroup secrets
    const result = mergeWorkgroupAndGroupSecrets(['Anthropic', 'Exa'], ['Datafold-Example Labs']);
    // Anthropic + Exa from workgroup MUST be present
    expect(result).toContain('Anthropic');
    expect(result).toContain('Exa');
    expect(result).toContain('Datafold-Example Labs');
  });

  test('handles undefined workgroup secrets', async () => {
    const result = mergeWorkgroupAndGroupSecrets(undefined, ['Datafold-Example Labs']);
    expect(result).toEqual(['Datafold-Example Labs']);
  });

  test('handles undefined group secrets', async () => {
    const result = mergeWorkgroupAndGroupSecrets(['Anthropic'], undefined);
    expect(result).toEqual(['Anthropic']);
  });

  test('handles both undefined', async () => {
    const result = mergeWorkgroupAndGroupSecrets(undefined, undefined);
    expect(result).toEqual([]);
  });
});

const OPENCODE_ROWS = [
  {
    id: 'e1e1e1e1-e1e1-e1e1-e1e1-e1e1e1e1e1e1',
    name: 'Fleet OpenCode',
    hostPattern: 'opencode.ai',
    pathPattern: '/zen/go/*',
  },
  {
    id: 'e2e2e2e2-e2e2-e2e2-e2e2-e2e2e2e2e2e2',
    name: 'Retail OpenCode',
    hostPattern: 'opencode.ai',
    pathPattern: '/zen/go/*',
  },
  {
    id: 'e3e3e3e3-e3e3-e3e3-e3e3-e3e3e3e3e3e3',
    name: 'Group OpenCode',
    hostPattern: 'OpenCode.ai ',
    pathPattern: null,
  },
  { id: 'e4e4e4e4-e4e4-e4e4-e4e4-e4e4e4e4e4e4', name: 'Exa', hostPattern: 'api.exa.ai', pathPattern: null },
  { id: 'e5e5e5e5-e5e5-e5e5-e5e5-e5e5e5e5e5e5', name: 'Hex', hostPattern: 'app.hex.tech', pathPattern: null },
];

describe('resolveSpawnSecrets — exactly one OpenCode secret per agent', async () => {
  beforeEach(() => {
    __setSecretsCacheForTest(OPENCODE_ROWS);
  });

  test("the group's own OpenCode secret withholds the workgroup's, and nothing else", async () => {
    expect(await resolveSpawnSecrets(['Exa', 'Fleet OpenCode'], ['Group OpenCode', 'Hex'], undefined)).toEqual({
      secrets: ['Exa', 'Group OpenCode', 'Hex'],
      withheld: ['Fleet OpenCode'],
    });
  });

  test("the workgroup's OpenCode secret beats the fleet default", async () => {
    expect(await resolveSpawnSecrets(['Retail OpenCode', 'Exa'], [], 'Fleet OpenCode')).toEqual({
      secrets: ['Retail OpenCode', 'Exa'],
      withheld: [],
    });
  });

  test('the fleet default is granted when neither the group nor its workgroup declares one', async () => {
    expect(await resolveSpawnSecrets(['Exa'], ['Hex'], 'Fleet OpenCode')).toEqual({
      secrets: ['Exa', 'Hex', 'Fleet OpenCode'],
      withheld: [],
    });
    expect(await resolveSpawnSecrets([], [], 'Fleet OpenCode')).toEqual({ secrets: ['Fleet OpenCode'], withheld: [] });
  });

  test("a group's own secret beats both the workgroup's and the fleet default", async () => {
    expect(await resolveSpawnSecrets(['Retail OpenCode'], ['Group OpenCode'], 'Fleet OpenCode')).toEqual({
      secrets: ['Group OpenCode'],
      withheld: ['Retail OpenCode'],
    });
  });

  test('a workgroup still listing the fleet secret yields to its own key once the fleet default is set', async () => {
    expect(await resolveSpawnSecrets(['Fleet OpenCode', 'Retail OpenCode'], [], 'Fleet OpenCode')).toEqual({
      secrets: ['Retail OpenCode'],
      withheld: ['Fleet OpenCode'],
    });
    expect(await resolveSpawnSecrets(['Fleet OpenCode', 'Exa'], [], 'Fleet OpenCode')).toEqual({
      secrets: ['Fleet OpenCode', 'Exa'],
      withheld: [],
    });
  });

  test('a group OpenCode secret newer than the cached listing is found by a refresh, and still wins', async () => {
    __setSecretsCacheForTest(OPENCODE_ROWS.filter((row) => row.name !== 'Group OpenCode'));
    respond(() => JSON.stringify({ data: OPENCODE_ROWS }));
    expect(await resolveSpawnSecrets(['Fleet OpenCode'], ['Group OpenCode'], undefined)).toEqual({
      secrets: ['Group OpenCode'],
      withheld: ['Fleet OpenCode'],
    });
  });

  test.each([
    ['not on opencode.ai', 'Exa'],
    ['absent from the vault', 'Missing Fleet'],
  ])('a fleet default %s is never granted', async (_label, fleet) => {
    respond(() => JSON.stringify({ data: OPENCODE_ROWS }));
    expect(await resolveSpawnSecrets(['Hex'], [], fleet)).toEqual({ secrets: ['Hex'], withheld: [] });
    expect(await resolveSpawnSecrets([], [], fleet)).toEqual({ secrets: [], withheld: [] });
  });

  test('a fleet default named by id is the same secret a workgroup lists by name', async () => {
    const fleetId = 'e1e1e1e1-e1e1-e1e1-e1e1-e1e1e1e1e1e1';
    expect(await resolveSpawnSecrets(['Fleet OpenCode', 'Retail OpenCode'], [], fleetId)).toEqual({
      secrets: ['Retail OpenCode'],
      withheld: ['Fleet OpenCode'],
    });
  });

  test('two OpenCode secrets at one level keep the first declared', async () => {
    expect(await resolveSpawnSecrets(['Retail OpenCode', 'Exa', 'Fleet OpenCode'], [], undefined)).toEqual({
      secrets: ['Retail OpenCode', 'Exa'],
      withheld: ['Fleet OpenCode'],
    });
  });

  test("the winner's name and id together are one secret, not a competitor", async () => {
    const groupId = 'e3e3e3e3-e3e3-e3e3-e3e3-e3e3e3e3e3e3';
    expect(await resolveSpawnSecrets(['Fleet OpenCode'], ['Group OpenCode', groupId], undefined)).toEqual({
      secrets: ['Group OpenCode', groupId],
      withheld: ['Fleet OpenCode'],
    });
  });

  test('a declaration the vault lacks stays in the list for resolveSecretUuids to refuse', async () => {
    respond(() => JSON.stringify({ data: OPENCODE_ROWS }));
    expect(await resolveSpawnSecrets(['Fleet OpenCode', 'Missing'], [], undefined)).toEqual({
      secrets: ['Fleet OpenCode', 'Missing'],
      withheld: [],
    });
  });

  test('the spawn grants the agent only the winning OpenCode secret', async () => {
    const mutations: Array<{ method: string; url: string }> = [];
    respond((bin: unknown, rawArgs: unknown) => {
      const argv = (rawArgs ?? []) as string[];
      if (bin !== 'curl') return '';
      const mutation = grantMutation([bin, argv]);
      if (mutation) {
        mutations.push(mutation);
        return '';
      }
      const url = argv.join(' ');
      if (url.includes('/grants')) {
        const agentId = url.match(/\/v1\/agents\/([^/]+)\/grants/)?.[1];
        return JSON.stringify({ agentId, mode: 'grants', connections: [], secrets: [] });
      }
      if (url.includes('/v1/agents')) return JSON.stringify(AGENT_FIXTURE);
      if (url.includes('/v1/secrets')) return JSON.stringify({ data: OPENCODE_ROWS });
      return '';
    });

    const { secrets } = await resolveSpawnSecrets(['Fleet OpenCode', 'Exa'], ['Group OpenCode'], undefined);
    await applyOnecliSecrets('example-retail', secrets);

    const granted = mutations.filter((m) => m.method === 'PUT').map((m) => m.url.split('/').pop());
    expect(granted.sort()).toEqual(['e3e3e3e3-e3e3-e3e3-e3e3-e3e3e3e3e3e3', 'e4e4e4e4-e4e4-e4e4-e4e4-e4e4e4e4e4e4']);
  });

  test("only a grant of an OpenCode secret reaches OpenCode's own models", async () => {
    expect(await grantsOpenCode(['Exa', 'Retail OpenCode'])).toBe(true);
    expect(await grantsOpenCode(['Exa', 'Hex'])).toBe(false);
    expect(await grantsOpenCode([])).toBe(false);
    // Of two rows with one name the grant takes the last.
    const [openCode, exa] = [OPENCODE_ROWS[0], OPENCODE_ROWS[3]].map((row) => ({ ...row, name: 'Shared' }));
    __setSecretsCacheForTest([openCode, exa]);
    expect(await grantsOpenCode(['Shared'])).toBe(false);
    __setSecretsCacheForTest([exa, openCode]);
    expect(await grantsOpenCode(['Shared'])).toBe(true);
  });

  test('the spawn path resolves its grants through resolveSpawnSecrets with the fleet default and identity isolation', () => {
    const source = readFileSync(new URL('./container-runner.ts', import.meta.url), 'utf-8');
    expect(source).toMatch(
      /await resolveSpawnSecrets\(\s*access\.onecliSecrets,\s*containerConfig\.onecliSecrets,\s*OPENCODE_FLEET_SECRET,?\s*\)/,
    );
    expect(source).toMatch(/resolveOnecliSpawnIdentity\(/);
    expect(source).not.toMatch(/mergeWorkgroupAndGroupSecrets\(/);
  });
});

const EXA_ID = 'e4e4e4e4-e4e4-e4e4-e4e4-e4e4e4e4e4e4';

describe('resolveSpawnSecrets — vault reads', async () => {
  beforeEach(() => {
    respond(() => JSON.stringify({ data: OPENCODE_ROWS }));
  });

  test('uses a warm cache without hitting OneCLI and returns declaration names verbatim', async () => {
    __setSecretsCacheForTest(OPENCODE_ROWS);
    respond(() => {
      throw new Error('OneCLI control API unavailable');
    });

    expect(await resolveSpawnSecrets([], ['Exa'], undefined)).toEqual({
      secrets: ['Exa'],
      withheld: [],
    });
    expect(await resolveSpawnSecrets(['Exa'], ['Hex'], undefined)).toEqual({
      secrets: ['Exa', 'Hex'],
      withheld: [],
    });
    expect(mockedExec.mock.calls.filter(isSecretsListCall)).toHaveLength(0);
  });

  test('preserves first-match OpenCode selection on duplicate-named vault rows', async () => {
    __setSecretsCacheForTest([
      ...OPENCODE_ROWS,
      {
        id: 'd7d7d7d7-d7d7-4d7d-8d7d-d7d7d7d7d7d7',
        name: 'DupOpenCode',
        hostPattern: 'opencode.ai',
        pathPattern: null,
      },
      { id: 'd8d8d8d8-d8d8-4d8d-8d8d-d8d8d8d8d8d8', name: 'DupOpenCode', hostPattern: 'api.exa.ai', pathPattern: null },
    ]);

    expect(await resolveSpawnSecrets(['Fleet OpenCode'], ['DupOpenCode'], undefined)).toEqual({
      secrets: ['DupOpenCode'],
      withheld: ['Fleet OpenCode'],
    });
  });

  test('sharedHostSecrets uses last-row-wins on duplicate names and detects the host conflict that matchDeclarations grants', async () => {
    __setSecretsCacheForTest([
      { id: 'c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1', name: 'DupApi', hostPattern: 'api.other.test', pathPattern: null },
      { id: 'c2c2c2c2-c2c2-4c2c-8c2c-c2c2c2c2c2c2', name: 'DupApi', hostPattern: 'api.exa.ai', pathPattern: null },
      { id: EXA_ID, name: 'Exa', hostPattern: 'api.exa.ai', pathPattern: null },
    ]);

    expect(await sharedHostSecrets(['DupApi', 'Exa'])).toEqual([{ host: 'api.exa.ai', secrets: ['DupApi', 'Exa'] }]);
  });
});

describe('resolveOnecliSpawnIdentity — -noslack isolation within the 50-char limit', () => {
  test('keeps the base identity unless the Slack token is withheld', () => {
    expect(
      resolveOnecliSpawnIdentity({
        agentIdentifier: 'example-group',
        groupName: 'Example Group',
        slackWithheld: false,
      }),
    ).toEqual({ identifier: 'example-group', name: 'Example Group' });
    expect(
      resolveOnecliSpawnIdentity({ agentIdentifier: 'example-group', groupName: 'Example Group', slackWithheld: true }),
    ).toEqual({ identifier: 'example-group-noslack', name: 'Example Group (no Slack — non-owner-safe sessions)' });
  });

  test('fits an ag-<uuid> group with -noslack, and fails closed past 50 chars', () => {
    const uuidGroup = 'ag-12345678-1234-4123-8123-1234567890ab';
    const withheld = resolveOnecliSpawnIdentity({ agentIdentifier: uuidGroup, groupName: 'A', slackWithheld: true });
    expect(withheld.identifier).toBe(`${uuidGroup}-noslack`);
    expect(withheld.identifier.length).toBeLessThanOrEqual(50);
    expect(() => assertNotReservedIdentity(withheld.identifier)).not.toThrow();

    const longNonUuid = 'custom-group-identifier-that-is-way-too-long-here';
    expect(() =>
      resolveOnecliSpawnIdentity({ agentIdentifier: longNonUuid, groupName: 'Long Group', slackWithheld: true }),
    ).toThrow(/exceeds OneCLI's 50-character limit/);
  });
});

describe('onecliIdentityBaseCandidates — inverse of derived OneCLI identities', () => {
  const UUID_GROUP = 'ag-12345678-1234-4123-8123-1234567890ab';

  test.each(['main', 'acme-agy', UUID_GROUP])('round-trips every spawn identity and -preview for %s', (base) => {
    const variants = [false, true].map(
      (slackWithheld) =>
        resolveOnecliSpawnIdentity({ agentIdentifier: base, groupName: 'Example', slackWithheld }).identifier,
    );
    variants.push(`${base}${ONECLI_PREVIEW_SUFFIX}`);

    for (const derived of variants) {
      const candidates = onecliIdentityBaseCandidates(derived);
      expect(candidates[0]).toBe(derived);
      expect(new Set(candidates).size).toBe(candidates.length);
      expect(derived === base ? candidates[0] : candidates[1]).toBe(base);
    }
  });

  test('places the exact identifier before stripped stems', () => {
    expect(onecliIdentityBaseCandidates('acme-agy')).toEqual(['acme-agy']);
    expect(onecliIdentityBaseCandidates('acme-noslack')).toEqual(['acme-noslack', 'acme']);
    expect(onecliIdentityBaseCandidates('acme-preview')).toEqual(['acme-preview', 'acme']);
  });

  test('adds no stem a producer could not have emitted', () => {
    const overLimitPreview = `${'a'.repeat(43)}-preview`;
    expect(overLimitPreview.length).toBeGreaterThan(50);
    expect(onecliIdentityBaseCandidates(overLimitPreview)).toEqual([overLimitPreview]);
    const overLimitNoslack = `${'a'.repeat(43)}-noslack`;
    expect(onecliIdentityBaseCandidates(overLimitNoslack)).toEqual([overLimitNoslack]);
  });

  test('returns no candidates for empty, whitespace, or reserved approved-run-* identities and never emits empty stems', () => {
    expect(onecliIdentityBaseCandidates('')).toEqual([]);
    expect(onecliIdentityBaseCandidates('   ')).toEqual([]);
    expect(onecliIdentityBaseCandidates('approved-run-acme')).toEqual([]);
    expect(onecliIdentityBaseCandidates('approved-run-acme-noslack')).toEqual([]);
    expect(onecliIdentityBaseCandidates('approved-run-acme-preview')).toEqual([]);
    expect(onecliIdentityBaseCandidates('-noslack')).toEqual(['-noslack']);
    expect(onecliIdentityBaseCandidates('-preview')).toEqual(['-preview']);
  });
});

describe('slackUserTokenSecrets', async () => {
  const merged = ['Anthropic', 'Slack-User-Token-example-retail', 'Slack-Bot-Token-Example-Retail', 'GranolaAPI'];

  test('convention match selects the user-token secret, not the bot token', async () => {
    expect(slackUserTokenSecrets(merged)).toEqual(['Slack-User-Token-example-retail']);
  });

  test('convention is case-insensitive', async () => {
    expect(slackUserTokenSecrets(['slack-USER-token-x'])).toEqual(['slack-USER-token-x']);
  });

  test('explicit names take precedence over the convention', async () => {
    // An explicitly-named secret that does NOT match the convention is still
    // selected; a convention-matching secret NOT in the explicit list is not.
    expect(
      slackUserTokenSecrets(['Slack-Example-Retail', 'Slack-User-Token-example-retail'], ['Slack-Example-Retail']),
    ).toEqual(['Slack-Example-Retail']);
  });

  test('explicit match is case-insensitive and returns names as they appear', async () => {
    expect(slackUserTokenSecrets(['Slack-Example-Retail'], ['slack-example-retail'])).toEqual(['Slack-Example-Retail']);
  });

  test('no match returns empty', async () => {
    expect(slackUserTokenSecrets(['Anthropic', 'GranolaAPI'])).toEqual([]);
    expect(slackUserTokenSecrets([])).toEqual([]);
  });

  test('empty explicit list falls back to convention', async () => {
    expect(slackUserTokenSecrets(merged, [])).toEqual(['Slack-User-Token-example-retail']);
  });
});

// ── #315 regression suite ────────────────────────────────────────────────────
//
// The host event loop stalled ~20×/hour (p50 18 s) because this module ran the
// OneCLI control-API calls with `execFileSync('curl', …)` on every container
// spawn. These tests hold the seam async and keep the fail-closed contract.

describe('#315 — no blocking child_process on the spawn path', () => {
  test('a full resolve/ensure/apply cycle never calls a sync child_process API', async () => {
    setupCliResponses();

    await ensureOnecliAgent({ name: 'Example Retail', identifier: 'example-retail' });
    await applyOnecliSecrets('example-retail', ['Anthropic', 'Hex']);

    // The afterEach tripwire asserts this too; stated here so the intent is
    // visible at the point of failure.
    expect(vi.mocked(execFileSync)).not.toHaveBeenCalled();
    expect(vi.mocked(execSync)).not.toHaveBeenCalled();
    expect(vi.mocked(spawnSync)).not.toHaveBeenCalled();
    expect(mockedExec).toHaveBeenCalled();
  });

  test('the module source contains no synchronous child_process call', () => {
    const source = readFileSync(new URL('./onecli-secrets.ts', import.meta.url), 'utf-8');
    // Call syntax, not the bare word — the prose above `curl()` names the old
    // API on purpose, to say why it is gone.
    for (const banned of ['execFileSync', 'execSync', 'spawnSync']) {
      expect(source).not.toMatch(new RegExp(`\\b${banned}\\s*\\(`));
    }
    // And it must not even import them.
    const importLine = source.match(/^import \{[^}]*\} from 'child_process';$/m)?.[0];
    expect(importLine).toBe("import { execFile } from 'child_process';");
  });

  test('the spawn path awaits both gateway calls', () => {
    const source = readFileSync(new URL('./container-runner.ts', import.meta.url), 'utf-8');
    expect(source).toContain('await ensureOnecliAgent(');
    expect(source).toContain('await applyOnecliSecrets(');
    // A bare call would silently drop the rejection and spawn uncredentialed.
    expect(source).not.toMatch(/(?<!await )(?<!\w)ensureOnecliAgent\(\{/);
    expect(source).not.toMatch(/(?<!await )(?<!\w)applyOnecliSecrets\(/);
  });

  test('both entry points return promises rather than blocking', () => {
    setupCliResponses();
    const ensured = ensureOnecliAgent({ name: 'Example Retail', identifier: 'example-retail' });
    const applied = applyOnecliSecrets('example-retail', ['Anthropic']);
    expect(ensured).toBeInstanceOf(Promise);
    expect(applied).toBeInstanceOf(Promise);
    return Promise.all([ensured, applied]);
  });
});

describe('#315 — secrets listing is cached, never at the cost of fail-closed', () => {
  test('a second spawn inside the TTL does not re-list secrets', async () => {
    setupCliResponses();

    await applyOnecliSecrets('example-retail', ['Anthropic']);
    expect(mockedExec.mock.calls.filter(isSecretsListCall)).toHaveLength(1);

    await applyOnecliSecrets('example-retail', ['Hex']);
    expect(mockedExec.mock.calls.filter(isSecretsListCall)).toHaveLength(1);
  });

  test('a secret added to the vault after the cache filled still resolves', async () => {
    let secretsListCalls = 0;
    respond((bin: unknown, rawArgs: unknown) => {
      const argv = (rawArgs ?? []) as string[];
      if (bin !== 'curl') return '';
      const url = argv.join(' ');
      if (url.includes('/grants')) {
        const agentId = url.match(/\/v1\/agents\/([^/]+)\/grants/)?.[1];
        return JSON.stringify({ agentId, mode: 'grants', connections: [], secrets: [] });
      }
      if (url.includes('/v1/agents')) return JSON.stringify(AGENT_FIXTURE);
      if (url.includes('/v1/secrets')) {
        secretsListCalls++;
        if (secretsListCalls === 1) return JSON.stringify(SECRET_FIXTURE);
        return JSON.stringify({
          data: [...SECRET_FIXTURE.data, { id: 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', name: 'Freshly-Added' }],
        });
      }
      return '';
    });

    await applyOnecliSecrets('example-retail', ['Anthropic']);
    expect(secretsListCalls).toBe(1);

    // Served from cache first, missed, force-refreshed, resolved — no throw.
    await applyOnecliSecrets('example-retail', ['Freshly-Added']);
    expect(secretsListCalls).toBe(2);
    expect(mockedExec.mock.calls.map(grantMutation).filter(Boolean)).toContainEqual({
      method: 'PUT',
      url: 'http://127.0.0.1:10254/v1/agents/11111111-1111-1111-1111-111111111111/grants/secrets/eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee',
    });
  });

  test('a genuinely missing secret still fails closed after the forced refresh', async () => {
    setupCliResponses();

    await applyOnecliSecrets('example-retail', ['Anthropic']);
    const listsBefore = mockedExec.mock.calls.filter(isSecretsListCall).length;

    await expect(applyOnecliSecrets('example-retail', ['Never-Existed'])).rejects.toThrow(
      /secret\(s\) not found in vault: Never-Existed/,
    );
    // It re-read the vault before refusing, rather than trusting the cache.
    expect(mockedExec.mock.calls.filter(isSecretsListCall).length).toBe(listsBefore + 1);
    expect(mockedExec.mock.calls.map(grantMutation).filter(Boolean)).toHaveLength(1);
  });
});

describe('#315 — concurrent spawns of one identity stay serialized', () => {
  test('two overlapping applies do not union their grant sets', async () => {
    let grantsReads = 0;
    let granted: string[] = ['bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'];
    respond((bin: unknown, rawArgs: unknown) => {
      const argv = (rawArgs ?? []) as string[];
      if (bin !== 'curl') return '';
      const url = argv.join(' ');
      const mutation = grantMutation([bin, argv]);
      if (mutation) {
        const secretId = mutation.url.split('/grants/secrets/')[1];
        granted =
          mutation.method === 'PUT' ? [...new Set([...granted, secretId])] : granted.filter((id) => id !== secretId);
        return '';
      }
      if (url.includes('/grants')) {
        grantsReads++;
        return JSON.stringify({
          agentId: '11111111-1111-1111-1111-111111111111',
          mode: 'grants',
          connections: [],
          secrets: granted.map((secretId) => ({ secretId })),
        });
      }
      if (url.includes('/v1/agents')) return JSON.stringify(AGENT_FIXTURE);
      if (url.includes('/v1/secrets')) return JSON.stringify(SECRET_FIXTURE);
      return '';
    });

    // Interleaved without the lock, both would read `granted` before either
    // wrote, and the vault would end up holding BOTH sets.
    await Promise.all([
      applyOnecliSecrets('example-retail', ['Datafold-ExampleRetail']),
      applyOnecliSecrets('example-retail', ['Hex']),
    ]);

    expect(grantsReads).toBe(2);
    expect(granted).toEqual(['cccccccc-cccc-cccc-cccc-cccccccccccc']);
  });

  test('a failed apply does not wedge the next spawn of the same identity', async () => {
    setupCliResponses();

    await expect(applyOnecliSecrets('example-retail', ['Mistyped-Name'])).rejects.toThrow(/not found in vault/);
    await expect(applyOnecliSecrets('example-retail', ['Anthropic'])).resolves.toBeUndefined();
  });
});

describe('#315 — the secrets cache staleness window is bounded and specified', () => {
  /**
   * A cached HIT is only as fresh as the TTL, and a rename is the case that
   * shows it: the old declaration name keeps resolving until the entry expires.
   * That window is a deliberate trade against re-listing on every spawn (the
   * stall this PR removes), so it is pinned here rather than left to drift.
   */
  test('a renamed secret resolves from cache inside the TTL and fails closed after it', async () => {
    const startedAt = 1_700_000_000_000;
    const now = vi.spyOn(Date, 'now').mockReturnValue(startedAt);

    let renamed = false;
    respond((bin: unknown, rawArgs: unknown) => {
      const argv = (rawArgs ?? []) as string[];
      if (bin !== 'curl') return '';
      const url = argv.join(' ');
      if (url.includes('/grants')) {
        const agentId = url.match(/\/v1\/agents\/([^/]+)\/grants/)?.[1];
        return JSON.stringify({ agentId, mode: 'grants', connections: [], secrets: [] });
      }
      if (url.includes('/v1/agents')) return JSON.stringify(AGENT_FIXTURE);
      if (url.includes('/v1/secrets')) {
        if (!renamed) return JSON.stringify(SECRET_FIXTURE);
        return JSON.stringify({
          data: SECRET_FIXTURE.data.map((secret) =>
            secret.name === 'Anthropic' ? { ...secret, name: 'Anthropic-Renamed' } : secret,
          ),
        });
      }
      return '';
    });

    await applyOnecliSecrets('example-retail', ['Anthropic']);
    renamed = true;

    // Inside the TTL: still resolves, to the same secret's unchanged UUID.
    // No widening — this is the UUID the operator's own declaration already
    // resolved to on the previous spawn.
    await expect(applyOnecliSecrets('example-retail', ['Anthropic'])).resolves.toBeUndefined();

    // Past the TTL: the stale entry is gone and the spawn fails closed.
    now.mockReturnValue(startedAt + 61 * 1000);
    await expect(applyOnecliSecrets('example-retail', ['Anthropic'])).rejects.toThrow(
      /secret\(s\) not found in vault: Anthropic/,
    );
  });
});

// ── #319 review r2 — concurrent cache refreshes coalesce ─────────────────────
//
// A host restart wakes many agent groups at once. The per-identity lock does
// not serialize them, because they hold different identities, so without
// single-flight every one of them sees the same empty cache and starts its own
// `?limit=10000` listing.

describe('#319 review r2 — cold-cache stampede', () => {
  test('concurrent agent-cache misses issue exactly one agents listing', async () => {
    const deferred = respondDeferred((bin: unknown, rawArgs: unknown) => {
      const argv = (rawArgs ?? []) as string[];
      if (bin !== 'curl') return '';
      return argv.join(' ').includes('/v1/agents') ? JSON.stringify(AGENT_FIXTURE) : '';
    });

    // Eight distinct identities, so the per-identity lock cannot help.
    const identifiers = Array.from({ length: 8 }, (_, i) => `example-retail-${i}`);
    const pending = Promise.allSettled(
      identifiers.map((identifier) => ensureOnecliAgent({ name: identifier, identifier })),
    );

    // Let every caller reach the listing before any response arrives.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockedExec.mock.calls.filter(isAgentsListCall)).toHaveLength(1);

    deferred.releaseAll();
    await new Promise((resolve) => setTimeout(resolve, 0));
    deferred.releaseAll();
    await pending;

    expect(mockedExec.mock.calls.filter(isAgentsListCall)).toHaveLength(1);
  });

  test('concurrent secret resolutions issue exactly one secrets listing', async () => {
    const deferred = respondDeferred((bin: unknown, rawArgs: unknown) => {
      const argv = (rawArgs ?? []) as string[];
      if (bin !== 'curl') return '';
      return argv.join(' ').includes('/v1/secrets') ? JSON.stringify(SECRET_FIXTURE) : '';
    });

    const pending = Promise.all(Array.from({ length: 8 }, () => resolveSecretUuids(['Anthropic'])));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockedExec.mock.calls.filter(isSecretsListCall)).toHaveLength(1);

    deferred.releaseAll();
    const resolved = await pending;

    expect(mockedExec.mock.calls.filter(isSecretsListCall)).toHaveLength(1);
    // Every caller gets the real answer, not a placeholder.
    for (const uuids of resolved) expect(uuids).toEqual(['dddddddd-dddd-dddd-dddd-dddddddddddd']);
  });

  test('a failed listing rejects its waiters and does not poison the next call', async () => {
    let attempt = 0;
    respond((bin: unknown, rawArgs: unknown) => {
      const argv = (rawArgs ?? []) as string[];
      if (bin !== 'curl') return '';
      if (!argv.join(' ').includes('/v1/secrets')) return '';
      attempt++;
      if (attempt === 1) throw new Error('gateway unreachable');
      return JSON.stringify(SECRET_FIXTURE);
    });

    const results = await Promise.allSettled(Array.from({ length: 4 }, () => resolveSecretUuids(['Anthropic'])));
    // Fail-closed: nobody proceeds on a listing that never arrived.
    expect(results.every((result) => result.status === 'rejected')).toBe(true);
    expect(attempt).toBe(1);

    // The in-flight entry is cleared, so the next caller retries rather than
    // inheriting the failure forever.
    await expect(resolveSecretUuids(['Anthropic'])).resolves.toEqual(['dddddddd-dddd-dddd-dddd-dddddddddddd']);
    expect(attempt).toBe(2);
  });

  test('a forced refresh does not join a listing that started before it', async () => {
    // Cache warmed WITHOUT the secret, so the next resolution misses and forces.
    let listings = 0;
    respond((bin: unknown, rawArgs: unknown) => {
      const argv = (rawArgs ?? []) as string[];
      if (bin !== 'curl') return '';
      if (!argv.join(' ').includes('/v1/secrets')) return '';
      listings++;
      if (listings === 1) return JSON.stringify(SECRET_FIXTURE);
      return JSON.stringify({
        data: [...SECRET_FIXTURE.data, { id: 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', name: 'Added-Late' }],
      });
    });

    await resolveSecretUuids(['Anthropic']);
    expect(listings).toBe(1);

    // The forced re-read must be its own request. Joining an in-flight listing
    // that began before the miss could return pre-addition data and refuse a
    // spawn for a secret that exists.
    await expect(resolveSecretUuids(['Added-Late'])).resolves.toEqual(['eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee']);
    expect(listings).toBe(2);
  });
});

const RETAIL = '11111111-1111-1111-1111-111111111111';
const CODEX = '22222222-2222-2222-2222-222222222222';
const LANE = '33333333-3333-3333-3333-333333333333';
const HEX = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const DATAFOLD = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const TOKEN = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
const TOKEN_NAME = 'approved-run-acme token';

/**
 * A vault where an agent can hold a secret two ways: a single-secret grant (`/grants`, removable by DELETE) or
 * another rule (`rules`), which only the effective-credentials reflection shows. It also holds a lane agent and its
 * reserved token. Records every grant mutation.
 */
function fakeVault(opts: {
  grants?: Record<string, string[]>;
  rules?: Record<string, Array<{ id: string; rule: string }>>;
  extraSecrets?: Array<{ id: string; name: string; hostPattern?: string }>;
  extraAgents?: Array<{ id: string; name: string; identifier: string }>;
  /** What the gateway says an agent can be injected, where the test decides; undefined answers as usual. */
  injectable?: (agent: string) => unknown[] | undefined;
}): { deletes: string[]; puts: string[] } {
  const grants = Object.fromEntries(Object.entries(opts.grants ?? {}).map(([k, v]) => [k, [...v]]));
  const log = { deletes: [] as string[], puts: [] as string[] };
  const agents = {
    data: [
      ...AGENT_FIXTURE.data,
      ...(opts.extraAgents ?? []),
      { id: LANE, name: 'lane', identifier: 'approved-run-acme' },
    ],
  };
  const secrets = {
    data: [...SECRET_FIXTURE.data, { id: TOKEN, name: TOKEN_NAME }, ...(opts.extraSecrets ?? [])],
  };
  respond((bin: unknown, rawArgs: unknown) => {
    const argv = (rawArgs ?? []) as string[];
    if (bin !== 'curl') return '';
    const url = argv.join(' ');
    const mutation = grantMutation(['curl', argv]);
    if (mutation) {
      const [, agent, secret] = mutation.url.match(/\/agents\/([^/]+)\/grants\/secrets\/([^/?\s]+)/) ?? [];
      if (mutation.method === 'DELETE') {
        log.deletes.push(mutation.url);
        grants[agent] = (grants[agent] ?? []).filter((id) => id !== secret);
      }
      if (mutation.method === 'PUT') log.puts.push(mutation.url);
      return '';
    }
    const effective = url.match(/\/v1\/agents\/([^/]+)\/effective-credentials/)?.[1];
    if (effective) {
      const decided = opts.injectable?.(effective);
      if (decided) return JSON.stringify({ agentId: effective, mode: 'selective', secrets: decided, connections: [] });
      const held = [
        ...(grants[effective] ?? []).map((id) => ({ id, provenance: [{ kind: 'rule', rule: { name: 'grant' } }] })),
        ...(opts.rules?.[effective] ?? []).map((r) => ({
          id: r.id,
          provenance: [{ kind: 'rule', rule: { name: r.rule } }],
        })),
      ].map((x) => ({ kind: 'secret', name: 'x', host: 'x', status: 'usable', ...x }));
      return JSON.stringify({ agentId: effective, mode: 'selective', secrets: held, connections: [] });
    }
    const agentId = url.match(/\/v1\/agents\/([^/]+)\/grants/)?.[1];
    if (agentId) {
      return JSON.stringify({
        agentId,
        mode: 'grants',
        connections: [],
        secrets: (grants[agentId] ?? []).map((secretId) => ({ secretId })),
      });
    }
    if (url.includes('/v1/agents')) return JSON.stringify(agents);
    if (url.includes('/v1/secrets')) return JSON.stringify(secrets);
    return '';
  });
  return log;
}

/** A vault whose grant writes park until answered: by the server, or by curl giving up with `exitCode`. */
function parkedWriteVault(initial: Record<string, string[]> = {}) {
  const grants = new Map(Object.entries(initial).map(([agent, ids]) => [agent, new Set(ids)]));
  const parked: Array<{
    method: string;
    agent: string;
    argv: string[];
    answer: (how: { landed: boolean; exitCode?: number }) => void;
  }> = [];
  const state = {
    grants,
    parked,
    writes: 0,
    readsFail: false,
    parkReads: false,
    parkedReads: [] as Array<() => void>,
  };
  mockedExec.mockImplementation((_bin: unknown, rawArgs: unknown, _options: unknown, callback: unknown) => {
    const done = callback as ExecFileCallback;
    const argv = rawArgs as string[];
    const mutation = grantMutation(['curl', argv]);
    if (mutation) {
      const [, agent, secret] = mutation.url.match(/\/agents\/([^/]+)\/grants\/secrets\/([^/?\s]+)/) ?? [];
      state.writes++;
      const call = {
        method: mutation.method,
        agent,
        argv,
        answer: ({ landed, exitCode }: { landed: boolean; exitCode?: number }) => {
          parked.splice(parked.indexOf(call), 1);
          const held = grants.get(agent) ?? new Set<string>();
          if (landed && mutation.method === 'PUT') held.add(secret);
          if (landed && mutation.method === 'DELETE') held.delete(secret);
          grants.set(agent, held);
          done(exitCode === undefined ? null : Object.assign(new Error('curl'), { code: exitCode }), '', '');
        },
      };
      parked.push(call);
      return undefined;
    }
    const url = argv.join(' ');
    const agentId = url.match(/\/v1\/agents\/([^/]+)\/grants/)?.[1];
    const effective = url.match(/\/v1\/agents\/([^/]+)\/effective-credentials/)?.[1];
    const body = effective
      ? { secrets: [...(grants.get(effective) ?? [])].map((id) => ({ id })) }
      : agentId
        ? {
            agentId,
            mode: 'grants',
            connections: [],
            secrets: [...(grants.get(agentId) ?? [])].map((secretId) => ({ secretId })),
          }
        : url.includes('/v1/agents')
          ? { data: [...AGENT_FIXTURE.data, { id: LANE, name: 'lane', identifier: 'approved-run-acme' }] }
          : { data: [...SECRET_FIXTURE.data, { id: TOKEN, name: TOKEN_NAME }] };
    const failing = agentId && state.readsFail;
    const reply = () => done(failing ? Object.assign(new Error('curl'), { code: 7 }) : null, JSON.stringify(body), '');
    if (agentId && state.parkReads) state.parkedReads.push(reply);
    else queueMicrotask(reply);
    return undefined;
  });
  return state;
}

describe('grant writes', () => {
  test('two agents gaining grants at once write one at a time, taking turns', async () => {
    const vault = parkedWriteVault();
    const spawns = Promise.all([
      applyOnecliSecrets('example-retail', ['Hex', 'Anthropic']),
      applyOnecliSecrets('example-labs-codex', ['Hex', 'Anthropic']),
    ]);

    const order: string[] = [];
    for (let write = 1; write <= 4; write++) {
      await vi.waitFor(() => expect(vault.writes).toBe(write));
      expect(vault.parked).toHaveLength(1);
      order.push(vault.parked[0].agent);
      vault.parked[0].answer({ landed: true });
    }
    await spawns;
    expect(order).toEqual([RETAIL, CODEX, RETAIL, CODEX]);
  });

  test("a spawn with nothing to change does not wait for another agent's write", async () => {
    const vault = parkedWriteVault({ [CODEX]: [HEX] });
    const writing = applyOnecliSecrets('example-retail', ['Hex']);
    await vi.waitFor(() => expect(vault.parked).toHaveLength(1));

    await applyOnecliSecrets('example-labs-codex', ['Hex']);

    expect(vault.parked).toHaveLength(1);
    vault.parked[0].answer({ landed: true });
    await writing;
  });

  test('a failed write does not hold up the next agent', async () => {
    const vault = parkedWriteVault();
    const failing = expect(applyOnecliSecrets('example-retail', ['Hex'])).rejects.toThrow('HTTP error');
    const next = applyOnecliSecrets('example-labs-codex', ['Hex']);
    await vi.waitFor(() => expect(vault.parked).toHaveLength(1));
    vault.parked[0].answer({ landed: false, exitCode: 22 });
    await failing;
    await vi.waitFor(() => expect(vault.parked).toHaveLength(1));
    vault.parked[0].answer({ landed: true });
    await next;
  });

  const maxTime = (argv: string[]): number => Number(argv[argv.indexOf('--max-time') + 1]);

  test("a spawn's add outlasts OneCLI's 30 s transaction", async () => {
    const vault = parkedWriteVault();
    const spawn = applyOnecliSecrets('example-retail', ['Hex']);
    await vi.waitFor(() => expect(vault.parked).toHaveLength(1));
    expect(maxTime(vault.parked[0].argv)).toBeGreaterThan(30);
    vault.parked[0].answer({ landed: true });
    await spawn;
  });

  test.each([
    ["a spawn's removal", 'DELETE', CODEX, () => applyOnecliSecrets('example-labs-codex', ['Datafold-ExampleRetail'])],
    [
      'the reserved-token cleanup',
      'DELETE',
      CODEX,
      () => enforceReservedSecret(TOKEN_NAME, 'approved-run-acme', () => undefined),
    ],
    [
      'a reserved-token grant',
      'PUT',
      LANE,
      () => grantOnecliSecretToAgent('approved-run-acme', { id: TOKEN, name: TOKEN_NAME }),
    ],
  ])(
    '%s is sent while a spawn is adding a grant, with the ordinary 10 s limit',
    async (_name, method, agent, write) => {
      const vault = parkedWriteVault({ [CODEX]: [TOKEN, DATAFOLD] });
      const adding = applyOnecliSecrets('example-retail', ['Hex']);
      await vi.waitFor(() => expect(vault.parked).toHaveLength(1));
      const written = write();

      await vi.waitFor(() =>
        expect(vault.parked.map((call) => [call.method, call.agent])).toEqual([
          ['PUT', RETAIL],
          [method, agent],
        ]),
      );
      expect(maxTime(vault.parked[1].argv)).toBe(10);
      vault.parked[1].answer({ landed: true });
      await written;
      vault.parked[0].answer({ landed: true });
      await adding;
    },
  );

  async function timeOut(
    held: string[],
    declared: string[],
    { landed, readsFail = false }: { landed: boolean; readsFail?: boolean },
  ) {
    const vault = parkedWriteVault({ [RETAIL]: held });
    const spawn = Promise.allSettled([applyOnecliSecrets('example-retail', declared)]);
    await vi.waitFor(() => expect(vault.parked).toHaveLength(1));
    vault.readsFail = readsFail;
    vault.parked[0].answer({ landed, exitCode: 28 });
    return (await spawn)[0];
  }

  test('an add that times out lets the spawn go on when the grant landed', async () => {
    expect(await timeOut([], ['Hex'], { landed: true })).toMatchObject({ status: 'fulfilled' });
  });

  test('an add that times out refuses the spawn when the grant did not land', async () => {
    expect(await timeOut([], ['Hex'], { landed: false })).toMatchObject({
      status: 'rejected',
      reason: { message: expect.stringContaining('timed out') },
    });
  });

  test('an add that times out refuses the spawn when the re-read fails', async () => {
    expect(await timeOut([], ['Hex'], { landed: true, readsFail: true })).toMatchObject({
      status: 'rejected',
      reason: { message: expect.stringContaining('could not connect') },
    });
  });

  test('a removal that times out refuses the spawn even when it landed', async () => {
    expect(await timeOut([HEX, DATAFOLD], ['Datafold-ExampleRetail'], { landed: true })).toMatchObject({
      status: 'rejected',
      reason: { message: expect.stringContaining('timed out') },
    });
  });

  test('a queued add is never sent once its spawn is cancelled', async () => {
    const vault = parkedWriteVault();
    let cancelled = false;
    const assertNotCancelled = () => {
      if (cancelled) throw new Error('host shutdown');
    };
    const first = applyOnecliSecrets('example-retail', ['Hex']);
    const queued = Promise.allSettled([applyOnecliSecrets('example-labs-codex', ['Hex'], { assertNotCancelled })]);
    await vi.waitFor(() => expect(vault.parked).toHaveLength(1));
    cancelled = true;
    vault.parked[0].answer({ landed: true });

    await first;
    expect((await queued)[0]).toMatchObject({ status: 'rejected', reason: { message: 'host shutdown' } });
    expect(vault.writes).toBe(1);
  });

  test("a timed-out add's re-read holds up its own agent, and no other agent's write", async () => {
    const vault = parkedWriteVault();
    const reading = applyOnecliSecrets('example-retail', ['Hex']);
    const other = applyOnecliSecrets('example-labs-codex', ['Hex']);
    await vi.waitFor(() => expect(vault.parked.map((write) => write.agent)).toEqual([RETAIL]));
    vault.parkReads = true;
    vault.parked[0].answer({ landed: true, exitCode: 28 });

    await vi.waitFor(() => expect(vault.parked.map((write) => write.agent)).toEqual([CODEX]));
    expect(vault.parkedReads).toHaveLength(1);
    const sameAgent = applyOnecliSecrets('example-retail', ['Hex']);
    vault.parked[0].answer({ landed: true });
    await other;
    expect(vault.parkedReads).toHaveLength(1);

    vault.parkReads = false;
    vault.parkedReads[0]();
    await reading;
    await sameAgent;
    expect(vault.writes).toBe(2);
  });
});

describe('agentsHoldingSecret', () => {
  test('names every agent the gateway would inject the secret for, by grant or by any other rule', async () => {
    fakeVault({ grants: { [RETAIL]: [HEX] }, rules: { [CODEX]: [{ id: HEX, rule: 'Every workspace secret' }] } });
    expect(await agentsHoldingSecret('Hex')).toEqual(['example-retail', 'example-labs-codex']);
  });

  test('names nobody for a secret no rule grants', async () => {
    fakeVault({ grants: { [RETAIL]: [DATAFOLD] } });
    expect(await agentsHoldingSecret('Hex')).toEqual([]);
  });

  test('fails closed when the secret is not in the vault', async () => {
    fakeVault({});
    await expect(agentsHoldingSecret('Missing')).rejects.toThrow('not found in vault');
  });

  test('fails closed, with no partial answer, when any one agent’s credentials cannot be read', async () => {
    fakeVault({ grants: { [RETAIL]: [HEX] } });
    const answer = mockedExec.getMockImplementation() as (...args: unknown[]) => unknown;
    mockedExec.mockImplementation((bin: unknown, rawArgs: unknown, options: unknown, callback: unknown) => {
      if (((rawArgs ?? []) as string[]).join(' ').includes(`/v1/agents/${CODEX}/effective-credentials`)) {
        throw new Error('gateway refused');
      }
      return answer(bin, rawArgs, options, callback);
    });

    await expect(agentsHoldingSecret('Hex')).rejects.toThrow('gateway refused');
  });
});

describe('secretsHeldBy', () => {
  const SLACK = '44444444-4444-4444-4444-444444444444';
  const FILES = '55555555-5555-5555-5555-555555555555';
  const UNLISTED = '66666666-6666-6666-6666-666666666666';

  test('lists each secret the gateway would inject for the agent once, with its host as the vault lists it now', async () => {
    __setSecretsCacheForTest([{ id: SLACK, name: 'Slack-User-Token-Example', hostPattern: 'api.example.com' }]);
    fakeVault({
      grants: { [RETAIL]: [SLACK, HEX] },
      rules: {
        [RETAIL]: [
          { id: SLACK, rule: 'Workgroup secrets' },
          { id: FILES, rule: 'Workgroup secrets' },
          { id: UNLISTED, rule: 'Old rule' },
        ],
      },
      extraSecrets: [
        { id: SLACK, name: 'Slack-User-Token-Example', hostPattern: 'slack.com' },
        { id: FILES, name: 'Slack-User-Token-Example-Files', hostPattern: 'files.slack.com' },
      ],
    });

    expect(await secretsHeldBy('example-retail')).toEqual([
      { id: SLACK, name: 'Slack-User-Token-Example', hostPattern: 'slack.com' },
      { id: HEX, name: 'Hex', hostPattern: null },
      { id: FILES, name: 'Slack-User-Token-Example-Files', hostPattern: 'files.slack.com' },
      { id: UNLISTED, name: '', hostPattern: null },
    ]);
    expect(await secretsHeldBy('not-an-agent')).toEqual([]);
  });
});

describe('a reserved token', () => {
  test('the vault listing names every reserved token and its agent, and nothing else', async () => {
    fakeVault({});
    expect(await reservedVaultSecrets()).toEqual([{ secret: TOKEN_NAME, owner: 'approved-run-acme' }]);
  });

  test("the sweep removes every grant but its agent's, naming each holder before its grant goes", async () => {
    const vault = fakeVault({ grants: { [LANE]: [TOKEN], [CODEX]: [TOKEN] } });
    const heard: Array<{ identifier: string; deletesSoFar: number }> = [];
    expect(
      await enforceReservedSecret(TOKEN_NAME, 'approved-run-acme', (identifier) =>
        heard.push({ identifier, deletesSoFar: vault.deletes.length }),
      ),
    ).toEqual({ removed: ['example-labs-codex'], unremovable: [] });
    expect(heard).toEqual([{ identifier: 'example-labs-codex', deletesSoFar: 0 }]);
    expect(vault.deletes).toEqual([expect.stringContaining(`/v1/agents/${CODEX}/grants/secrets/${TOKEN}`)]);
  });

  test('a holder that cannot be recorded keeps its grant, so the next pass still sees the exposure', async () => {
    const vault = fakeVault({ grants: { [CODEX]: [TOKEN] } });
    await expect(
      enforceReservedSecret(TOKEN_NAME, 'approved-run-acme', () => {
        throw new Error('outbox not writable');
      }),
    ).rejects.toThrow('outbox not writable');
    expect(vault.deletes).toEqual([]);
  });

  test('every copy of a duplicated name is removed, not only the last one the vault lists', async () => {
    const copy = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
    const vault = fakeVault({ grants: { [CODEX]: [TOKEN, copy] }, extraSecrets: [{ id: copy, name: TOKEN_NAME }] });
    await enforceReservedSecret(TOKEN_NAME, 'approved-run-acme', () => undefined);
    expect(vault.deletes).toEqual([
      expect.stringContaining(`/grants/secrets/${TOKEN}`),
      expect.stringContaining(`/grants/secrets/${copy}`),
    ]);
  });

  test('an agent still injectable after its grants are removed is reported with the rule that grants it', async () => {
    fakeVault({ grants: { [CODEX]: [TOKEN] }, rules: { [CODEX]: [{ id: TOKEN, rule: 'Every workspace secret' }] } });
    expect(await enforceReservedSecret(TOKEN_NAME, 'approved-run-acme', () => undefined)).toEqual({
      removed: ['example-labs-codex'],
      unremovable: [{ identifier: 'example-labs-codex', via: 'rule "Every workspace secret"' }],
    });
  });

  describe('checked with every other token in one pass', () => {
    const OTHER = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
    const OTHER_NAME = 'approved-run-other token';
    const reads = (agent: string) =>
      mockedExec.mock.calls.filter(([, argv]) =>
        ((argv ?? []) as string[]).join(' ').includes(`/v1/agents/${agent}/effective-credentials`),
      ).length;
    const failReadsOf = (agent: string, times: number) => {
      const answer = mockedExec.getMockImplementation() as (...args: unknown[]) => unknown;
      let left = times;
      mockedExec.mockImplementation((bin: unknown, argv: unknown, options: unknown, callback: unknown) => {
        const url = ((argv ?? []) as string[]).join(' ');
        if (url.includes(`/v1/agents/${agent}/effective-credentials`) && left-- > 0) throw new Error('gateway refused');
        return answer(bin, argv, options, callback);
      });
    };

    test('each agent is read once for all of them, and again once a grant is taken from it', async () => {
      const vault = fakeVault({
        grants: { [CODEX]: [TOKEN, OTHER], [LANE]: [TOKEN, OTHER, HEX] },
        extraSecrets: [{ id: OTHER, name: OTHER_NAME }],
      });
      mockedExec.mockClear();
      const read = credentialReader();
      const first = await enforceReservedSecret(TOKEN_NAME, 'approved-run-acme', () => undefined, read);
      expect([reads(RETAIL), reads(CODEX)]).toEqual([1, 2]);
      const second = await enforceReservedSecret(OTHER_NAME, 'approved-run-other', () => undefined, read);
      expect(await reservedAgentStrays(read)).toEqual([{ agent: 'approved-run-acme', secret: 'Hex' }]);

      expect([first.removed, second.removed]).toEqual([
        ['example-labs-codex'],
        ['example-labs-codex', 'approved-run-acme'],
      ]);
      expect(vault.deletes).toHaveLength(3);
      expect([reads(RETAIL), reads(CODEX), reads(LANE)]).toEqual([1, 3, 2]);
    });

    test('an agent that cannot be read is named, and a grant held by the next one is still removed', async () => {
      const vault = fakeVault({ grants: { [CODEX]: [TOKEN] } });
      failReadsOf(RETAIL, 1);
      const result = await enforceReservedSecret(TOKEN_NAME, 'approved-run-acme', () => undefined);
      expect(result.removed).toEqual(['example-labs-codex']);
      expect(result.unreadable).toEqual([
        { identifier: 'example-retail', error: expect.stringContaining('gateway refused') },
      ]);
      expect(vault.deletes).toHaveLength(1);
    });

    test('an agent that cannot be read after its grant is removed is named, and the next one is still checked', async () => {
      const vault = fakeVault({ grants: { [RETAIL]: [TOKEN], [CODEX]: [TOKEN] } });
      const read = credentialReader();
      await read(RETAIL);
      failReadsOf(RETAIL, 1);
      const result = await enforceReservedSecret(TOKEN_NAME, 'approved-run-acme', () => undefined, read);
      expect(result.removed).toEqual(['example-retail', 'example-labs-codex']);
      expect(result.unreadable?.map((agent) => agent.identifier)).toEqual(['example-retail']);
      expect(vault.deletes).toHaveLength(2);
    });

    test.each([
      ['an entry whose id is no secret id', { id: 'not-a-uuid', provenance: [] }],
      ['an entry with no id', { provenance: [] }],
      ['an entry that is nothing', null],
      ['an entry whose rules are not a list', { id: HEX, provenance: 'grant' }],
    ])(
      'an answer with %s is not kept: the agent is unreadable, and is asked again for the next token',
      async (_l, bad) => {
        let left = 1;
        const vault = fakeVault({
          grants: { [RETAIL]: [OTHER] },
          extraSecrets: [{ id: OTHER, name: OTHER_NAME }],
          injectable: (agent) => (agent === RETAIL && left-- > 0 ? [bad] : undefined),
        });
        const read = credentialReader();
        const first = await enforceReservedSecret(TOKEN_NAME, 'approved-run-acme', () => undefined, read);
        expect(first.unreadable).toEqual([
          { identifier: 'example-retail', error: expect.stringContaining('Malformed OneCLI effective-credentials') },
        ]);
        const second = await enforceReservedSecret(OTHER_NAME, 'approved-run-other', () => undefined, read);
        expect(second).toEqual({ removed: ['example-retail'], unremovable: [] });
        expect(vault.deletes).toHaveLength(1);
      },
    );

    test('a lane agent that cannot be read does not hide what the next one holds', async () => {
      const FIRST = 'fefefefe-fefe-4efe-8efe-fefefefefefe';
      fakeVault({
        grants: { [LANE]: [TOKEN, HEX] },
        extraAgents: [{ id: FIRST, name: 'first', identifier: 'approved-run-first' }],
        injectable: (agent) => (agent === FIRST ? [null] : undefined),
      });
      const unreadable: string[] = [];
      expect(await reservedAgentStrays(credentialReader(), (agent) => unreadable.push(agent))).toEqual([
        { agent: 'approved-run-acme', secret: 'Hex' },
      ]);
      expect(unreadable).toEqual(['approved-run-first']);
      await expect(reservedAgentStrays()).rejects.toThrow('Malformed OneCLI effective-credentials');
    });

    test('a failed read is tried again for the next token', async () => {
      fakeVault({ grants: { [RETAIL]: [OTHER] }, extraSecrets: [{ id: OTHER, name: OTHER_NAME }] });
      failReadsOf(RETAIL, 1);
      const read = credentialReader();
      await enforceReservedSecret(TOKEN_NAME, 'approved-run-acme', () => undefined, read);
      const second = await enforceReservedSecret(OTHER_NAME, 'approved-run-other', () => undefined, read);
      expect(second).toEqual({ removed: ['example-retail'], unremovable: [] });
    });
  });

  test('a lane agent holding anything but its own token is reported, which is how a renamed token shows', async () => {
    fakeVault({ grants: { [LANE]: [TOKEN, HEX] } });
    expect(await reservedAgentStrays()).toEqual([{ agent: 'approved-run-acme', secret: 'Hex' }]);
  });

  test("a lane agent's own token parts are not strays, but another lane agent's part is", async () => {
    const part = 'abababab-abab-abab-abab-abababababab';
    const foreign = 'cdcdcdcd-cdcd-cdcd-cdcd-cdcdcdcdcdcd';
    fakeVault({
      grants: { [LANE]: [TOKEN, part, foreign] },
      extraSecrets: [
        { id: part, name: 'approved-run-acme token-csrf' },
        { id: foreign, name: 'approved-run-other token-cookie' },
      ],
    });
    expect(await reservedAgentStrays()).toEqual([
      { agent: 'approved-run-acme', secret: 'approved-run-other token-cookie' },
    ]);
  });

  test('a spawn declaring it for another agent is refused before any grant changes', async () => {
    const vault = fakeVault({ grants: { [CODEX]: [HEX] } });
    await expect(applyOnecliSecrets('example-labs-codex', [TOKEN_NAME])).rejects.toThrow(
      'reserved to OneCLI agent approved-run-acme',
    );
    expect([...vault.deletes, ...vault.puts]).toEqual([]);
  });

  test('no container may run as any lane agent', () => {
    expect(() => assertNotReservedIdentity('approved-run-acme')).toThrow('reserved to the approved-run lane');
    expect(() => assertNotReservedIdentity('approved-run-other')).toThrow('reserved to the approved-run lane');
    expect(() => assertNotReservedIdentity('example-labs-codex')).not.toThrow();
    expect(() => assertNotReservedIdentity(undefined)).not.toThrow();
  });

  test('a grant by name is refused for anyone but its agent', () => {
    expect(() => assertSecretNotReserved(TOKEN_NAME, null)).toThrow('reserved to OneCLI agent approved-run-acme');
    expect(() => assertSecretNotReserved(TOKEN_NAME, 'approved-run-acme')).not.toThrow();
    expect(() => assertSecretNotReserved('Hex', null)).not.toThrow();
  });
});

describe('resolveModalBlenderAllowedHost', () => {
  const AGENT_ID = 'example-studio';
  const AGENT_UUID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const MODAL_KEY_ID = '11111111-1111-4111-8111-111111111111';
  const MODAL_SECRET_ID = '22222222-2222-4222-8222-222222222222';
  const MODAL_ALT_KEY_ID = '33333333-3333-4333-8333-333333333333';
  const MODAL_ALT_SECRET_ID = '44444444-4444-4444-8444-444444444444';
  const MODAL_WILDCARD_KEY_ID = '55555555-5555-4555-8555-555555555555';
  const MODAL_WILDCARD_SECRET_ID = '66666666-6666-4666-8666-666666666666';
  const NON_MODAL_KEY_ID = '77777777-7777-4777-8777-777777777777';
  const NON_MODAL_SECRET_ID = '88888888-8888-4888-8888-888888888888';
  const OTHER_AUTH_ID = '99999999-9999-4999-8999-999999999999';
  const MODAL_HOST = 'studio--blender-cycles-render.modal.run';
  const MODAL_ALT_HOST = 'studio--blender-alt-render.modal.run';

  const BASE_ROWS = [
    {
      id: MODAL_KEY_ID,
      name: 'Modal-Blender-Key',
      hostPattern: MODAL_HOST,
      pathPattern: null,
      injectionConfig: { headerName: 'Modal-Key', valueFormat: '{value}' },
    },
    {
      id: MODAL_SECRET_ID,
      name: 'Modal-Blender-Secret',
      hostPattern: MODAL_HOST.toUpperCase(),
      pathPattern: null,
      injectionConfig: { headerName: 'modal-secret', valueFormat: null },
    },
    {
      id: MODAL_ALT_KEY_ID,
      name: 'Modal-Alt-Key',
      hostPattern: MODAL_ALT_HOST,
      pathPattern: null,
      injectionConfig: { headerName: 'Modal-Key', valueFormat: '{value}' },
    },
    {
      id: MODAL_ALT_SECRET_ID,
      name: 'Modal-Alt-Secret',
      hostPattern: MODAL_ALT_HOST,
      pathPattern: null,
      injectionConfig: { headerName: 'Modal-Secret', valueFormat: '{value}' },
    },
    {
      id: MODAL_WILDCARD_KEY_ID,
      name: 'Modal-Wildcard-Key',
      hostPattern: '*.modal.run',
      pathPattern: null,
      injectionConfig: { headerName: 'Modal-Key', valueFormat: '{value}' },
    },
    {
      id: MODAL_WILDCARD_SECRET_ID,
      name: 'Modal-Wildcard-Secret',
      hostPattern: '*.modal.run',
      pathPattern: null,
      injectionConfig: { headerName: 'Modal-Secret', valueFormat: '{value}' },
    },
    {
      id: NON_MODAL_KEY_ID,
      name: 'Example-ModalHeader-Key',
      hostPattern: 'api.example.com',
      pathPattern: null,
      injectionConfig: { headerName: 'Modal-Key', valueFormat: '{value}' },
    },
    {
      id: NON_MODAL_SECRET_ID,
      name: 'Example-ModalHeader-Secret',
      hostPattern: 'api.example.com',
      pathPattern: null,
      injectionConfig: { headerName: 'Modal-Secret', valueFormat: '{value}' },
    },
    {
      id: OTHER_AUTH_ID,
      name: 'Anthropic',
      hostPattern: 'api.anthropic.com',
      pathPattern: null,
      injectionConfig: { headerName: 'Authorization', valueFormat: 'Bearer {value}' },
    },
  ];

  function mockEffectiveVault(effectiveIds: string[], rows: unknown[] = BASE_ROWS): void {
    respond((_bin, argv) => {
      const url = (argv as string[]).find((a) => a.includes('/v1/')) ?? '';
      if (url.includes('/v1/agents?')) {
        return JSON.stringify({ data: [{ id: AGENT_UUID, identifier: AGENT_ID, name: 'Studio' }] });
      }
      if (url.includes('/effective-credentials')) {
        return JSON.stringify({ secrets: effectiveIds.map((id) => ({ id })) });
      }
      if (url.includes('/v1/secrets')) {
        return JSON.stringify({ data: rows });
      }
      return '';
    });
  }

  beforeEach(() => {
    __resetCachesForTest();
    mockedExec.mockReset();
  });

  test('fetches fresh secret metadata bypassing warm cache so host rotation on an existing UUID takes effect immediately', async () => {
    __setSecretsCacheForTest([
      {
        id: MODAL_KEY_ID,
        name: 'Modal-Blender-Key',
        hostPattern: MODAL_ALT_HOST,
        injectionConfig: { headerName: 'Modal-Key', valueFormat: '{value}' },
      },
      {
        id: MODAL_SECRET_ID,
        name: 'Modal-Blender-Secret',
        hostPattern: MODAL_ALT_HOST,
        injectionConfig: { headerName: 'Modal-Secret', valueFormat: '{value}' },
      },
    ]);
    mockEffectiveVault([OTHER_AUTH_ID, MODAL_KEY_ID, MODAL_SECRET_ID], BASE_ROWS);

    const host = await resolveModalBlenderAllowedHost(AGENT_ID);
    expect(host).toBe(MODAL_HOST);
  });

  test('fails closed for wildcard *.modal.run and non-modal hosts', async () => {
    mockEffectiveVault([MODAL_WILDCARD_KEY_ID, MODAL_WILDCARD_SECRET_ID]);
    expect(await resolveModalBlenderAllowedHost(AGENT_ID)).toBeUndefined();

    mockEffectiveVault([NON_MODAL_KEY_ID, NON_MODAL_SECRET_ID]);
    expect(await resolveModalBlenderAllowedHost(AGENT_ID)).toBeUndefined();
  });

  test('fails closed when only one of Modal-Key or Modal-Secret is effective', async () => {
    mockEffectiveVault([MODAL_KEY_ID, OTHER_AUTH_ID]);
    expect(await resolveModalBlenderAllowedHost(AGENT_ID)).toBeUndefined();

    mockEffectiveVault([MODAL_SECRET_ID, OTHER_AUTH_ID]);
    expect(await resolveModalBlenderAllowedHost(AGENT_ID)).toBeUndefined();

    mockEffectiveVault([MODAL_KEY_ID]);
    expect(await resolveModalBlenderAllowedHost(AGENT_ID)).toBeUndefined();
  });

  test('fails closed and warns when two conflicting Modal hosts are effective (including via policy rule)', async () => {
    const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    try {
      mockEffectiveVault([MODAL_KEY_ID, MODAL_SECRET_ID, MODAL_ALT_KEY_ID]);
      expect(await resolveModalBlenderAllowedHost(AGENT_ID, 'example-studio')).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(
        'Conflicting Modal hosts in effective OneCLI secrets; omitting MODAL_BLENDER_ALLOWED_HOST',
        { folder: 'example-studio', agentIdentifier: AGENT_ID, hosts: [MODAL_ALT_HOST, MODAL_HOST] },
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('rejects /**, */*, and non-root pathPattern on qualifying pairs while allowing null, /, *, and /*', async () => {
    const rows = [
      {
        id: MODAL_KEY_ID,
        name: 'Modal-DoubleStar-Key',
        hostPattern: MODAL_HOST,
        pathPattern: '/**',
        injectionConfig: { headerName: 'Modal-Key', valueFormat: '{value}' },
      },
      {
        id: MODAL_SECRET_ID,
        name: 'Modal-Root-Secret',
        hostPattern: MODAL_HOST,
        pathPattern: '/*',
        injectionConfig: { headerName: 'Modal-Secret', valueFormat: '{value}' },
      },
      {
        id: MODAL_ALT_KEY_ID,
        name: 'Modal-Root-Key',
        hostPattern: MODAL_HOST,
        pathPattern: '/',
        injectionConfig: { headerName: 'Modal-Key', valueFormat: '{value}' },
      },
      {
        id: MODAL_ALT_SECRET_ID,
        name: 'Modal-Health-Key',
        hostPattern: MODAL_HOST,
        pathPattern: '/health',
        injectionConfig: { headerName: 'Modal-Key', valueFormat: '{value}' },
      },
    ];
    mockEffectiveVault([MODAL_KEY_ID, MODAL_SECRET_ID], rows);
    expect(await resolveModalBlenderAllowedHost(AGENT_ID)).toBeUndefined();

    mockEffectiveVault([MODAL_ALT_SECRET_ID, MODAL_SECRET_ID], rows);
    expect(await resolveModalBlenderAllowedHost(AGENT_ID)).toBeUndefined();

    mockEffectiveVault([MODAL_ALT_KEY_ID, MODAL_SECRET_ID], rows);
    expect(await resolveModalBlenderAllowedHost(AGENT_ID)).toBe(MODAL_HOST);
  });

  test('fails closed and warns when an effective secret UUID is missing from vault metadata or has non-string pathPattern', async () => {
    const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    try {
      const missingId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
      mockEffectiveVault([MODAL_KEY_ID, MODAL_SECRET_ID, missingId], BASE_ROWS);
      expect(await resolveModalBlenderAllowedHost(AGENT_ID, 'example-studio')).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(
        'Effective OneCLI secret missing from vault metadata; omitting MODAL_BLENDER_ALLOWED_HOST',
        { folder: 'example-studio', agentIdentifier: AGENT_ID, secretId: missingId },
      );

      warnSpy.mockClear();
      mockEffectiveVault(
        [MODAL_KEY_ID, MODAL_SECRET_ID],
        [
          ...BASE_ROWS.slice(0, 1),
          {
            id: MODAL_SECRET_ID,
            name: 'Modal-Malformed-Path',
            hostPattern: MODAL_HOST,
            pathPattern: 42 as unknown as string,
            injectionConfig: { headerName: 'Modal-Secret', valueFormat: '{value}' },
          },
        ],
      );
      expect(await resolveModalBlenderAllowedHost(AGENT_ID, 'example-studio')).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(
        'Malformed pathPattern in OneCLI secret metadata; omitting MODAL_BLENDER_ALLOWED_HOST',
        { folder: 'example-studio', agentIdentifier: AGENT_ID, secretId: MODAL_SECRET_ID },
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('fails closed and warns on competing glob hostPattern (including partial-label glob) or duplicate exact Modal secrets', async () => {
    const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    try {
      const partialGlobId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
      const rows = [
        ...BASE_ROWS,
        {
          id: partialGlobId,
          name: 'Modal-Partial-Glob-Key',
          hostPattern: 'studio--*.modal.run',
          pathPattern: '*/*',
          injectionConfig: { headerName: 'Modal-Key', valueFormat: '{value}' },
        },
        {
          id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          name: 'Modal-Blender-Key-Duplicate',
          hostPattern: MODAL_HOST,
          pathPattern: null,
          injectionConfig: { headerName: 'Modal-Key', valueFormat: '{value}' },
        },
      ];

      mockEffectiveVault([MODAL_KEY_ID, MODAL_SECRET_ID, partialGlobId], rows);
      expect(await resolveModalBlenderAllowedHost(AGENT_ID, 'example-studio')).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(
        'Competing wildcard Modal secret in effective OneCLI secrets; omitting MODAL_BLENDER_ALLOWED_HOST',
        { folder: 'example-studio', agentIdentifier: AGENT_ID, host: MODAL_HOST },
      );

      warnSpy.mockClear();
      mockEffectiveVault([MODAL_KEY_ID, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', MODAL_SECRET_ID], rows);
      expect(await resolveModalBlenderAllowedHost(AGENT_ID, 'example-studio')).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(
        'Ambiguous duplicate Modal secrets in effective OneCLI secrets; omitting MODAL_BLENDER_ALLOWED_HOST',
        { folder: 'example-studio', agentIdentifier: AGENT_ID, host: MODAL_HOST },
      );

      warnSpy.mockClear();
      const doubleSlashGlobId = '12121212-1212-4121-8121-121212121212';
      mockEffectiveVault(
        [MODAL_KEY_ID, MODAL_SECRET_ID, doubleSlashGlobId],
        [
          ...BASE_ROWS,
          {
            id: doubleSlashGlobId,
            name: 'Modal-DoubleSlash-Competitor',
            hostPattern: 'studio--*.modal.run',
            pathPattern: '//*',
            injectionConfig: { headerName: 'Modal-Key', valueFormat: '{value}' },
          },
        ],
      );
      expect(await resolveModalBlenderAllowedHost(AGENT_ID, 'example-studio')).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(
        'Competing wildcard Modal secret in effective OneCLI secrets; omitting MODAL_BLENDER_ALLOWED_HOST',
        { folder: 'example-studio', agentIdentifier: AGENT_ID, host: MODAL_HOST },
      );

      const nonRootWildcardId = '56565656-5656-4565-8565-565656565656';
      mockEffectiveVault(
        [MODAL_KEY_ID, MODAL_SECRET_ID, nonRootWildcardId],
        [
          ...BASE_ROWS,
          {
            id: nonRootWildcardId,
            name: 'Modal-NonRoot-Wildcard',
            hostPattern: 'studio--*.modal.run',
            pathPattern: '/*/health',
            injectionConfig: { headerName: 'Modal-Key', valueFormat: '{value}' },
          },
        ],
      );
      expect(await resolveModalBlenderAllowedHost(AGENT_ID, 'example-studio')).toBe(MODAL_HOST);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('uses ASCII-only case folding so Unicode Kelvin sign does not match ASCII k in hostPattern or headerName', async () => {
    const kelvinHostKeyId = '67676767-6767-4676-8676-676767676767';
    const kelvinHostSecretId = '78787878-7878-4787-8787-787878787878';
    mockEffectiveVault(
      [kelvinHostKeyId, kelvinHostSecretId],
      [
        {
          id: kelvinHostKeyId,
          name: 'Modal-Kelvin-Key',
          hostPattern: 'studio--\u212aey.modal.run',
          pathPattern: null,
          injectionConfig: { headerName: 'Modal-Key', valueFormat: '{value}' },
        },
        {
          id: kelvinHostSecretId,
          name: 'Modal-Kelvin-Secret',
          hostPattern: 'studio--\u212aey.modal.run',
          pathPattern: null,
          injectionConfig: { headerName: 'Modal-Secret', valueFormat: '{value}' },
        },
      ],
    );
    expect(await resolveModalBlenderAllowedHost(AGENT_ID)).toBeUndefined();
  });

  test('fails closed and warns when an effective secret has missing hostPattern or matches the Modal host with missing headerName', async () => {
    const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    try {
      const missingHostId = '23232323-2323-4232-8232-232323232323';
      mockEffectiveVault(
        [MODAL_KEY_ID, MODAL_SECRET_ID, missingHostId],
        [
          ...BASE_ROWS,
          {
            id: missingHostId,
            name: 'Modal-NoHost',
            hostPattern: null,
            pathPattern: null,
            injectionConfig: { headerName: 'Modal-Key', valueFormat: '{value}' },
          },
        ],
      );
      expect(await resolveModalBlenderAllowedHost(AGENT_ID, 'example-studio')).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(
        'Effective OneCLI secret missing hostPattern; omitting MODAL_BLENDER_ALLOWED_HOST',
        { folder: 'example-studio', agentIdentifier: AGENT_ID, secretId: missingHostId },
      );

      warnSpy.mockClear();
      const missingHeaderId = '34343434-3434-4343-8343-343434343434';
      mockEffectiveVault(
        [MODAL_KEY_ID, MODAL_SECRET_ID, missingHeaderId],
        [
          ...BASE_ROWS,
          {
            id: missingHeaderId,
            name: 'Modal-NoHeader',
            hostPattern: 'studio--*.modal.run',
            pathPattern: null,
            injectionConfig: null,
          },
        ],
      );
      expect(await resolveModalBlenderAllowedHost(AGENT_ID, 'example-studio')).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(
        'Effective OneCLI secret matching Modal host missing headerName; omitting MODAL_BLENDER_ALLOWED_HOST',
        { folder: 'example-studio', agentIdentifier: AGENT_ID, host: MODAL_HOST },
      );

      // Non-modal secret on an unrelated host without headerName does not block a valid pair.
      const nonModalNoHeaderId = '45454545-4545-4454-8454-454545454545';
      mockEffectiveVault(
        [MODAL_KEY_ID, MODAL_SECRET_ID, nonModalNoHeaderId],
        [
          ...BASE_ROWS,
          {
            id: nonModalNoHeaderId,
            name: 'Unrelated-NoHeader',
            hostPattern: 'api.example.com',
            pathPattern: null,
            injectionConfig: null,
          },
        ],
      );
      expect(await resolveModalBlenderAllowedHost(AGENT_ID, 'example-studio')).toBe(MODAL_HOST);

      // Off-root secret without headerName on the Modal host cannot match '/' and does not suppress the root pair.
      const offRootNoHeaderId = '89898989-8989-4898-8898-898989898989';
      mockEffectiveVault(
        [MODAL_KEY_ID, MODAL_SECRET_ID, offRootNoHeaderId],
        [
          ...BASE_ROWS,
          {
            id: offRootNoHeaderId,
            name: 'Modal-OffRoot-NoHeader',
            hostPattern: MODAL_HOST,
            pathPattern: '/*/health',
            injectionConfig: null,
          },
        ],
      );
      expect(await resolveModalBlenderAllowedHost(AGENT_ID, 'example-studio')).toBe(MODAL_HOST);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('rejects Modal secrets whose valueFormat is not raw {value} or empty/null', async () => {
    const rows = [
      {
        id: MODAL_KEY_ID,
        name: 'Modal-Bearer-Key',
        hostPattern: MODAL_HOST,
        pathPattern: null,
        injectionConfig: { headerName: 'Modal-Key', valueFormat: 'Bearer {value}' },
      },
      {
        id: MODAL_SECRET_ID,
        name: 'Modal-Literal-Secret',
        hostPattern: MODAL_HOST,
        pathPattern: null,
        injectionConfig: { headerName: 'Modal-Secret', valueFormat: 'static-literal' },
      },
    ];
    mockEffectiveVault([MODAL_KEY_ID, MODAL_SECRET_ID], rows);
    expect(await resolveModalBlenderAllowedHost(AGENT_ID)).toBeUndefined();
  });

  test('ignores non-modal headers on a second modal.run host without breaking a valid pair', async () => {
    const bearerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const rows = [
      ...BASE_ROWS,
      {
        id: bearerId,
        name: 'Modal-Alt-Bearer',
        hostPattern: MODAL_ALT_HOST,
        pathPattern: null,
        injectionConfig: { headerName: 'Authorization', valueFormat: 'Bearer {value}' },
      },
    ];
    mockEffectiveVault([MODAL_KEY_ID, MODAL_SECRET_ID, bearerId], rows);
    expect(await resolveModalBlenderAllowedHost(AGENT_ID)).toBe(MODAL_HOST);

    mockEffectiveVault([OTHER_AUTH_ID, bearerId], rows);
    expect(await resolveModalBlenderAllowedHost(AGENT_ID)).toBeUndefined();
  });

  test('resolves a policy-granted Modal pair inside applyOnecliSecrets even with 0 local declarations and serializes concurrent spawns', async () => {
    const order: string[] = [];
    let currentGrants = new Set<string>([MODAL_KEY_ID, MODAL_SECRET_ID]);
    respond((_bin, argv) => {
      const args = argv as string[];
      const url = args.find((a) => a.includes('/v1/')) ?? '';
      if (url.includes('/v1/agents?')) {
        return JSON.stringify({ data: [{ id: AGENT_UUID, identifier: AGENT_ID, name: 'Studio' }] });
      }
      if (url.includes('/effective-credentials')) {
        order.push('effective');
        return JSON.stringify({ secrets: [...currentGrants].map((id) => ({ id })) });
      }
      if (url.includes('/grants/secrets/')) {
        const methodIdx = args.indexOf('-X');
        const method = methodIdx >= 0 ? args[methodIdx + 1] : '';
        const secretId = url.split('/grants/secrets/')[1];
        if (method === 'PUT') {
          order.push(`put:${secretId}`);
          currentGrants.add(secretId);
        } else if (method === 'DELETE') {
          order.push(`del:${secretId}`);
          currentGrants.delete(secretId);
        }
        return '';
      }
      if (url.includes('/grants')) {
        return JSON.stringify({
          agentId: AGENT_UUID,
          mode: 'grants',
          connections: [],
          secrets: [...currentGrants].map((secretId) => ({ secretId })),
        });
      }
      if (url.includes('/v1/secrets')) {
        return JSON.stringify({ data: BASE_ROWS });
      }
      return '';
    });

    let policyOnlyHost: string | undefined;
    await applyOnecliSecrets(AGENT_ID, [], {
      folder: 'example-studio',
      onModalBlenderAllowedHost: (host) => {
        policyOnlyHost = host;
      },
    });
    expect(policyOnlyHost).toBe(MODAL_HOST);

    order.length = 0;
    currentGrants = new Set<string>();
    let firstHost: string | undefined;
    let secondHost: string | undefined;
    await Promise.all([
      applyOnecliSecrets(AGENT_ID, ['Modal-Blender-Key', 'Modal-Blender-Secret'], {
        onModalBlenderAllowedHost: (host) => {
          firstHost = host;
        },
      }),
      applyOnecliSecrets(AGENT_ID, ['Modal-Alt-Key', 'Modal-Alt-Secret'], {
        onModalBlenderAllowedHost: (host) => {
          secondHost = host;
        },
      }),
    ]);
    expect(firstHost).toBe(MODAL_HOST);
    expect(secondHost).toBe(MODAL_ALT_HOST);
    expect(order.indexOf('effective')).toBeLessThan(order.indexOf(`del:${MODAL_KEY_ID}`));
  });

  test('fails closed and warns when effective-credentials cannot be read or returns unexpected shape', async () => {
    const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    try {
      respond((_bin, argv) => {
        const url = (argv as string[]).find((a) => a.includes('/v1/')) ?? '';
        if (url.includes('/v1/agents?')) {
          return JSON.stringify({ data: [{ id: AGENT_UUID, identifier: AGENT_ID, name: 'Studio' }] });
        }
        if (url.includes('/effective-credentials')) {
          return JSON.stringify({ unexpected: true });
        }
        return '';
      });
      expect(await resolveModalBlenderAllowedHost(AGENT_ID, 'example-studio')).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(
        'Failed to resolve Modal Blender allowed host from OneCLI; omitting MODAL_BLENDER_ALLOWED_HOST',
        expect.objectContaining({ folder: 'example-studio', agentIdentifier: AGENT_ID }),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });
});
