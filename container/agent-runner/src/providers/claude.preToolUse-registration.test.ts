/**
 * `preToolUseHook` MUST be registered in the claude provider's PreToolUse table.
 *
 * It is the ONLY writer of `container_state.current_tool` / `tool_started_at` /
 * `tool_declared_timeout_ms`. `activeOperationTimeoutMs`
 * (src/modules/sweep-container-health/index.ts:545-548) returns null unless
 * `current_tool` is 'Bash' or 'CodexItem', and `decideStuckAction` (:585, :612)
 * then collapses the ceiling to `Math.max(ABSOLUTE_CEILING_MS, 0)` = 30 min and
 * the claim tolerance to `CLAIM_STUCK_MS` = 60 s. Unregistered, every
 * claude-provider container is killed at 30 minutes no matter what timeout the
 * agent declared on its Bash call — which is what a legitimately long Snowflake
 * query runs into.
 *
 * The registration has been lost in upstream merge resolution repeatedly: added
 * wired at 6a815190c (2026-04-20), lost again at ceb3fcd1a (2026-07-24), and
 * `git log -S'hooks: [preToolUseHook]'` shows no ordinary commit ever removing
 * it. It has never failed loudly — the container runs fine, the host just stops
 * honouring long tools. This file is the loud failure.
 *
 * The assertion is on the options object the provider actually hands the SDK,
 * captured through the same `mock.module` idiom claude.spawnEndToEnd.test.ts
 * uses, so it fails on a dropped ENTRY as well as on a dropped import.
 */
import { describe, it, expect, mock, spyOn } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HookCallback } from '@anthropic-ai/claude-agent-sdk';

let captured: Record<string, unknown> | null = null;
mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  query: (a: unknown) => {
    captured = (a as { options?: Record<string, unknown> }).options ?? null;
    const g = (async function* () {})() as AsyncGenerator & {
      setModel: (m?: string) => Promise<void>;
      applyFlagSettings: (s: Record<string, unknown>) => Promise<void>;
    };
    g.setModel = () => Promise.resolve();
    g.applyFlagSettings = () => Promise.resolve();
    return g;
  },
}));
const realContainerState = await import('../db/container-state.js');
mock.module('../db/container-state.js', () => ({
  ...realContainerState,
  clearContainerToolInFlight: () => {},
  setContainerToolInFlight: () => {},
}));

const { MEMORY_SESSION_HOOK } = await import('../memory/session-hook.js');
const { ClaudeProvider, preToolUseHook, postToolUseHook, TASK_LIST_TOOL_NAME, createSubagentTaskListDenyHook } =
  await import('./claude.js');

type HookEntry = { matcher?: string; hooks: HookCallback[] };

function hookTable(event: 'PreToolUse' | 'PostToolUse' | 'PostToolUseFailure'): HookEntry[] {
  captured = null;
  const provider = new ClaudeProvider({ providerConfig: {} });
  provider.registerMemorySessionHook(MEMORY_SESSION_HOOK);
  provider.query({ prompt: 'x', cwd: '/tmp' });
  const hooks = captured?.hooks as Record<string, HookEntry[]> | undefined;
  return hooks?.[event] ?? [];
}

describe('claude provider hook registration', () => {
  it('registers preToolUseHook in PreToolUse', () => {
    const entries = hookTable('PreToolUse');
    const all = entries.flatMap((e) => e.hooks);
    expect(all).toContain(preToolUseHook);
  });

  it('registers preToolUseHook with NO matcher, so every tool is recorded', () => {
    // A `matcher: 'Bash'` entry would leave `container_state` unset for every
    // other tool AND would never run the SDK_DISALLOWED_TOOLS block, which is
    // the whole defense-in-depth point of the hook.
    const owning = hookTable('PreToolUse').filter((e) => e.hooks.includes(preToolUseHook));
    expect(owning).toHaveLength(1);
    expect(owning[0].matcher).toBeUndefined();
  });

  it('keeps its PostToolUse counterparts registered', () => {
    // Half a pair is worse than neither: set-and-never-cleared pins the host's
    // ceiling open for the life of the query.
    expect(hookTable('PostToolUse').flatMap((e) => e.hooks)).toContain(postToolUseHook);
    expect(hookTable('PostToolUseFailure').flatMap((e) => e.hooks)).toContain(postToolUseHook);
  });
});

describe('the live task list is the main agent’s alone', () => {
  it('registers the subagent deny hook on the task-list tool', () => {
    const entry = hookTable('PreToolUse').find((e) => e.matcher === TASK_LIST_TOOL_NAME);
    expect(entry).toBeDefined();
    expect(entry?.hooks).toHaveLength(1);
  });

  it('names the tool the way the CLI names the nanoclaw MCP server’s tools', () => {
    expect(TASK_LIST_TOOL_NAME).toBe('mcp__nanoclaw__update_task_list');
  });

  const call = (extra: Record<string, unknown>) =>
    createSubagentTaskListDenyHook()(
      { hook_event_name: 'PreToolUse', tool_name: TASK_LIST_TOOL_NAME, tool_input: {}, ...extra } as never,
      undefined,
      { signal: new AbortController().signal },
    );

  it('denies a call made inside a subagent', async () => {
    const out = (await call({ agent_id: 'a75fb5f7ad8cf91c1', agent_type: 'worker' })) as {
      hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
    };
    expect(out.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(out.hookSpecificOutput?.permissionDecisionReason).toContain('main agent');
  });

  it('lets the main thread through, including an --agent session (agent_type without agent_id)', async () => {
    expect(await call({})).toEqual({ continue: true });
    expect(await call({ agent_type: 'main-role' })).toEqual({ continue: true });
  });
});

describe('the in-process email send gate fails closed', () => {
  type GateEntry = HookEntry & { timeout?: number; onFailure?: string };
  const EMAIL_STUB_CORE = new URL('./__test-fixtures__/email-gate-core-stub.ts', import.meta.url).pathname;

  it('sits in its own Bash entry that blocks on a callback failure, which an unreadable ack causes', async () => {
    const gated = (hookTable('PreToolUse') as GateEntry[]).filter((e) => e.timeout !== undefined);
    expect(gated.map((e) => [e.matcher, e.timeout, e.hooks.length, e.onFailure])).toEqual([
      ['Bash', 60 * 60 + 60, 1, 'block'],
    ]);

    const messagesOut = await import('../db/messages-out.js');
    const sessionRouting = await import('../db/session-routing.js');
    const deliveryAcks = await import('../db/delivery-acks.js');
    const { resetGuardCorePathsForTest, setGuardCorePathsForTest } = await import('../guard-core.js');
    const { pinnedGuardHooksDir } = await import('../../scripts/guard-pin.js');
    setGuardCorePathsForTest({ emailGate: EMAIL_STUB_CORE, gateCard: path.join(pinnedGuardHooksDir(), 'guards', 'guard-core.mjs') });
    const spies = [
      spyOn(messagesOut, 'writeMessageOut').mockImplementation(() => 1),
      spyOn(sessionRouting, 'getSessionRouting').mockImplementation(() => null as never),
      spyOn(deliveryAcks, 'awaitGateAnswer').mockRejectedValue(new Error('SQLITE_IOERR: disk I/O error')),
    ];
    try {
      const input = {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'gws gmail +send STUB_EMAIL_GATE --to person8@fixture1.example.com' },
      };
      await expect(
        gated[0].hooks[0](input as never, undefined, { signal: new AbortController().signal }),
      ).rejects.toThrow('SQLITE_IOERR');
    } finally {
      for (const s of spies) s.mockRestore();
      resetGuardCorePathsForTest();
    }
  });
});

describe('the in-process email send gate the provider registers', () => {
  it('files and waits the hour-long window', async () => {
    const EMAIL_STUB_CORE = new URL('./__test-fixtures__/email-gate-core-stub.ts', import.meta.url).pathname;
    const gated = hookTable('PreToolUse').filter((e) => (e as { timeout?: number }).timeout !== undefined);
    expect(gated).toHaveLength(1);

    const messagesOut = await import('../db/messages-out.js');
    const sessionRouting = await import('../db/session-routing.js');
    const deliveryAcks = await import('../db/delivery-acks.js');
    const { resetGuardCorePathsForTest, setGuardCorePathsForTest } = await import('../guard-core.js');
    const { pinnedGuardHooksDir } = await import('../../scripts/guard-pin.js');
    setGuardCorePathsForTest({ emailGate: EMAIL_STUB_CORE, gateCard: path.join(pinnedGuardHooksDir(), 'guards', 'guard-core.mjs') });
    const filed: Array<Record<string, unknown>> = [];
    const waited: number[] = [];
    const spies = [
      spyOn(messagesOut, 'writeMessageOut').mockImplementation((row: { content: string }) => {
        filed.push(JSON.parse(row.content) as Record<string, unknown>);
        return 1;
      }),
      spyOn(sessionRouting, 'getSessionRouting').mockImplementation(() => null as never),
      spyOn(deliveryAcks, 'awaitGateAnswer').mockImplementation(async (_id: string, deadlineAtMs: number) => {
        waited.push(deadlineAtMs);
        return null;
      }),
    ];
    try {
      const input = {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'gws gmail +send STUB_EMAIL_GATE --to person8@fixture1.example.com' },
      };
      const before = Date.now();
      await gated[0].hooks[0](input as never, undefined, { signal: new AbortController().signal });
      expect([filed.map((r) => r.waitMs), waited]).toEqual([[60 * 60 * 1000], [filed[0].deadlineAt]]);
      expect((filed[0].deadlineAt as number) - before).toBeGreaterThanOrEqual(60 * 60 * 1000);
      expect((filed[0].deadlineAt as number) - before).toBeLessThan(60 * 60 * 1000 + 5_000);
    } finally {
      for (const s of spies) s.mockRestore();
      resetGuardCorePathsForTest();
    }
  });
});

describe('every PreToolUse entry the provider registers blocks the call when a hook fails', () => {
  type Entry = HookEntry & { onFailure?: string };
  const pluginsRoot = (ownsBashEmail: boolean): string => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-contract-plugins-'));
    if (ownsBashEmail) {
      const plugin = path.join(root, 'workflow');
      fs.mkdirSync(path.join(plugin, '.claude-plugin'), { recursive: true });
      fs.writeFileSync(path.join(plugin, '.claude-plugin', 'plugin.json'), '{"name":"workflow"}');
      fs.writeFileSync(path.join(plugin, 'nanoclaw-plugin.json'), '{"preToolUseGuards":["bash-email"]}');
    }
    return root;
  };

  it.each([
    ['owns the Bash email gate', true, 3],
    ['does not own the Bash email gate', false, 4],
  ])('with a plugin that %s', (_label, owns, entries) => {
    const saved = process.env.CLAUDE_PLUGINS_ROOT;
    const root = pluginsRoot(owns);
    process.env.CLAUDE_PLUGINS_ROOT = root;
    try {
      const table = hookTable('PreToolUse') as Entry[];
      expect(table).toHaveLength(entries);
      expect(table.filter((e) => e.onFailure !== 'block').map((e) => e.matcher ?? '(every tool)')).toEqual([]);
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_PLUGINS_ROOT;
      else process.env.CLAUDE_PLUGINS_ROOT = saved;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
