import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, spyOn } from 'bun:test';
import type { HookCallback, PreToolUseHookInput } from '@anthropic-ai/claude-agent-sdk';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createBashCommandRewriteHook,
  wrapJestSerialized,
  createSelfApprovalBlockHook,
  createBlockSnowflakeConnectorHook,
  wrapDevNullStdin,
  createBlockGitCloneHook,
  createBlockCodexCompanionHook,
  createEmailGateHook,
} from './claude.js';
import * as messagesOut from '../db/messages-out.js';
import * as sessionRouting from '../db/session-routing.js';
import * as deliveryAcks from '../db/delivery-acks.js';
import * as gateBinding from '../db/gate-binding.js';
import { allowSubprocess, resetHermeticityAllowances } from '../test-hermeticity.js';
import { pinnedGuardHooksDir } from '../../scripts/guard-pin.js';
import { resetGuardCorePathsForTest, setGuardCorePathsForTest, setGuardSessionContextForTest } from '../guard-core.js';
import { STUB_DRAFT_BINDING, stubDraftCheck } from './__test-fixtures__/email-gate-core-stub.js';

// Fixture core paths, handed to claude.ts through setGuardCorePathsForTest.
const STUB_CORE = new URL('./__test-fixtures__/guard-core-stub.ts', import.meta.url).pathname;
const BROKEN_CORE = new URL('./__test-fixtures__/guard-core-broken.ts', import.meta.url).pathname;
const THROWING_CORE = new URL('./__test-fixtures__/guard-core-throwing.ts', import.meta.url).pathname;
const EMAIL_STUB_CORE = new URL('./__test-fixtures__/email-gate-core-stub.ts', import.meta.url).pathname;
const EMAIL_MALFORMED_CORE = new URL('./__test-fixtures__/email-gate-core-malformed.ts', import.meta.url).pathname;
const EMAIL_THROWING_CORE = new URL('./__test-fixtures__/email-gate-core-throwing.ts', import.meta.url).pathname;
const EMAIL_NO_DRAFT_CHECK_CORE = new URL('./__test-fixtures__/email-gate-core-no-draft-check.ts', import.meta.url)
  .pathname;
/** The pinned bundle; every gate files its card through the plugin's builder, whatever core judges the call. */
const realCore = () => path.join(pinnedGuardHooksDir(), 'guards', 'guard-core.mjs');
beforeEach(() => {
  setGuardCorePathsForTest({ gateCard: realCore() });
});

const NOT_INSTALLED_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-not-installed-'));
afterAll(() => fs.rmSync(NOT_INSTALLED_DIR, { recursive: true, force: true }));

/** The host's guard mode for a host that never had bootstrap, as the session context carries it. */
function useNotInstalled(): void {
  const contextPath = path.join(NOT_INSTALLED_DIR, 'session.json');
  fs.writeFileSync(contextPath, JSON.stringify({ agentGroupId: 'g', sessionId: 's', mailbox: null, guardMode: 'not-installed' }));
  setGuardSessionContextForTest(contextPath);
}

const EMPTY_CTX = {} as Parameters<HookCallback>[1];
const EMPTY_OPTS = {} as Parameters<HookCallback>[2];

/** Drive a PreToolUse hook with a Bash command and return its decision shape. */
async function runBashHook(
  hook: HookCallback,
  command: string,
): Promise<{
  permissionDecision?: string;
  permissionDecisionReason?: string;
  raw: unknown;
}> {
  const input = { tool_name: 'Bash', tool_input: { command } } as unknown as PreToolUseHookInput;
  const out = await hook(input as Parameters<HookCallback>[0], EMPTY_CTX, EMPTY_OPTS);
  const hso = (out as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } })
    ?.hookSpecificOutput;
  return {
    permissionDecision: hso?.permissionDecision,
    permissionDecisionReason: hso?.permissionDecisionReason,
    raw: out,
  };
}

/** Drive createBashCommandRewriteHook and return the command it produced. */
async function runRewriteHook(command: string): Promise<string> {
  const input = { tool_name: 'Bash', tool_input: { command } } as unknown as PreToolUseHookInput;
  const out = await createBashCommandRewriteHook({ closeStdin: true })(
    input as Parameters<HookCallback>[0],
    EMPTY_CTX,
    EMPTY_OPTS,
  );
  const hso = (out as { hookSpecificOutput?: { updatedInput?: { command?: string } } })?.hookSpecificOutput;
  return hso?.updatedInput?.command ?? command;
}

// ── E1: createSelfApprovalBlockHook delegates to the core ──
describe('E1 createSelfApprovalBlockHook', () => {
  afterEach(() => {
    resetGuardCorePathsForTest();
  });

  it('test_claude_self_approval_blocks_via_core', async () => {
    setGuardCorePathsForTest({ destructive: STUB_CORE });
    // The stub blocks on STUB_SELF_APPROVAL with a distinct reason, proving the verdict came from the delegated core.
    const r = await runBashHook(createSelfApprovalBlockHook(), 'echo STUB_SELF_APPROVAL');
    expect(r.permissionDecision).toBe('deny');
    expect(r.permissionDecisionReason).toContain('STUB-CORE: self-approval blocked');
  });

  it.each([
    ['absent', '/nonexistent/guard-core.ts', 'unavailable'],
    ['missing the export', BROKEN_CORE, 'unavailable'],
    ['throwing', THROWING_CORE, 'errored'],
  ])('denies even a benign command when the core is %s: no inline policy stands in for it', async (_state, core, why) => {
    setGuardCorePathsForTest({ destructive: core });
    const r = await runBashHook(createSelfApprovalBlockHook(), 'ls -la');
    expect(r.permissionDecision).toBe('deny');
    expect(r.permissionDecisionReason).toContain(`evaluateSelfApproval guard ${why}`);
  });

  it('allows a benign command via the core', async () => {
    setGuardCorePathsForTest({ destructive: STUB_CORE });
    const r = await runBashHook(createSelfApprovalBlockHook(), 'ls -la');
    expect(r.permissionDecision).toBeUndefined();
  });

  it('test_claude_self_approval_signature_unchanged', () => {
    // The factory takes no args and returns a HookCallback — runner.ts imports
    // and calls it as createSelfApprovalBlockHook() (review S2 invariant).
    expect(createSelfApprovalBlockHook).toHaveLength(0);
    const hook = createSelfApprovalBlockHook();
    expect(typeof hook).toBe('function');
  });
});

// ── E2: createBlockSnowflakeConnectorHook delegates ──
describe('E2 createBlockSnowflakeConnectorHook', () => {
  afterEach(() => {
    resetGuardCorePathsForTest();
  });

  it('test_claude_snowflake_blocks_via_core', async () => {
    setGuardCorePathsForTest({ destructive: STUB_CORE });
    const r = await runBashHook(createBlockSnowflakeConnectorHook(), 'echo STUB_SNOWFLAKE');
    expect(r.permissionDecision).toBe('deny');
    expect(r.permissionDecisionReason).toContain('STUB-CORE: snowflake connector blocked');
  });

  it('test_claude_snowflake_allows_snow_cli', async () => {
    // `snow sql` is NOT the python connector, so the core lets it through.
    setGuardCorePathsForTest({ destructive: STUB_CORE });
    const viaCore = await runBashHook(createBlockSnowflakeConnectorHook(), "snow sql -q 'select 1'");
    expect(viaCore.permissionDecision).toBeUndefined();
  });

  it.each([
    ['absent', '/nonexistent/guard-core.ts', 'unavailable'],
    ['throwing', THROWING_CORE, 'errored'],
  ])('denies even `snow sql` when the core is %s: no inline policy stands in for it', async (_state, core, why) => {
    setGuardCorePathsForTest({ destructive: core });
    const r = await runBashHook(createBlockSnowflakeConnectorHook(), "snow sql -q 'select 1'");
    expect(r.permissionDecision).toBe('deny');
    expect(r.permissionDecisionReason).toContain(`evaluateSnowflakeConnector guard ${why}`);
  });

  it('signature unchanged (no args → HookCallback)', () => {
    expect(createBlockSnowflakeConnectorHook).toHaveLength(0);
    expect(typeof createBlockSnowflakeConnectorHook()).toBe('function');
  });
});

// ── E3: createEmailGateHook uses core verdict, keeps async ack round-trip ──
// The DB layer the hook dynamic-imports (writeMessageOut / getSessionRouting /
// awaitDeliveryAck) is replaced with spyOn on the live module namespaces. This
// is deliberately NOT mock.module (which leaks process-globally and poisons
// sibling files — Bun's mock.restore does NOT undo mock.module) and NOT the real
// initTestSessionDb (a process-global singleton whose teardown by parallel
// sibling files races the hook's awaitDeliveryAck poll). spyOn mutates only the
// imported module object and mockRestore() reverts it cleanly per-test, so E3 is
// deterministic AND leak-free. The hook's `await import('../db/...')` returns the
// same cached namespace these spies patch.
/** The request a staged gate row carries, as the host parses it. */
function stagedRequest(
  staged: Array<{ id: string } & Record<string, unknown>>,
  id: string,
): Record<string, unknown> | undefined {
  const row = staged.find((r) => r.id === id);
  if (!row) return undefined;
  const { id: _id, ...request } = row;
  return request;
}

/** What the host records on an approval: the receipt of the request object it parsed and rendered the card from. */
function hostReceipt(request: Record<string, unknown>): string {
  return 'gate-v1:' + createHash('sha256').update(JSON.stringify(request), 'utf8').digest('hex');
}

/** A host approval carries the receipt of the request as filed, unless the test chose the ack's receipt itself. */
function approvedAsFiled(
  ack: deliveryAcks.DeliveryAck | null,
  staged: Array<{ id: string } & Record<string, unknown>>,
  id: string,
): deliveryAcks.DeliveryAck | null {
  if (!ack || ack.status !== 'delivered' || 'gateReceipt' in ack) return ack;
  const filed = stagedRequest(staged, id);
  return filed ? { ...ack, gateReceipt: hostReceipt(filed) } : ack;
}

describe('E3 createEmailGateHook', () => {
  const savedSched = process.env.NANOCLAW_IS_SCHEDULED_TASK;

  let staged: Array<{ id: string } & Record<string, unknown>>;
  let ackToReturn: deliveryAcks.DeliveryAck | null;
  let ackedRequestId: string | null;
  let ackedDeadlineMs: number | null;
  const spies: Array<{ mockRestore: () => void }> = [];

  beforeEach(() => {
    staged = [];
    ackToReturn = { status: 'delivered' };
    ackedRequestId = null;
    ackedDeadlineMs = null;
    spies.length = 0;
    spies.push(
      spyOn(messagesOut, 'writeMessageOut').mockImplementation((row: { id: string; content: string }) => {
        try {
          staged.push({ id: row.id, ...(JSON.parse(row.content) as Record<string, unknown>) });
        } catch {
          staged.push({ id: row.id, content: row.content });
        }
        return 1;
      }),
    );
    spies.push(
      spyOn(sessionRouting, 'getSessionRouting').mockImplementation(() => ({
        channel_type: null,
        platform_id: null,
        thread_id: null,
      })),
    );
    spies.push(
      spyOn(deliveryAcks, 'awaitGateAnswer').mockImplementation(async (messageId: string, deadlineAtMs: number) => {
        ackedRequestId = messageId;
        ackedDeadlineMs = deadlineAtMs;
        return approvedAsFiled(ackToReturn, staged, messageId);
      }),
    );
  });

  afterEach(() => {
    for (const s of spies) s.mockRestore();
    resetGuardCorePathsForTest();
    if (savedSched === undefined) delete process.env.NANOCLAW_IS_SCHEDULED_TASK;
    else process.env.NANOCLAW_IS_SCHEDULED_TASK = savedSched;
  });

  const gateCard = () => staged.find((c) => c.action === 'request_bash_gate');

  it('test_claude_email_gate_verdict_from_core', async () => {
    setGuardCorePathsForTest({ emailGate: EMAIL_STUB_CORE });
    delete process.env.NANOCLAW_IS_SCHEDULED_TASK;
    ackToReturn = { status: 'delivered' };
    const r = await runBashHook(
      createEmailGateHook(),
      'gws gmail +send STUB_EMAIL_GATE --to person8@fixture1.example.com',
    );
    // Approved → hook allows. The staged card carries the CORE's label/summary.
    expect(r.permissionDecision).toBeUndefined();
    const card = gateCard();
    expect(card).toBeDefined();
    expect(card!.label).toBe('STUB-CORE email label');
    expect(card!.summary).toBe('STUB-CORE email summary');
    expect(card!.command).toBe('gws gmail +send STUB_EMAIL_GATE --to person8@fixture1.example.com');
  });

  it("stages the core's pure-send mark, and none when the core gives none", async () => {
    setGuardCorePathsForTest({ emailGate: EMAIL_STUB_CORE });
    delete process.env.NANOCLAW_IS_SCHEDULED_TASK;
    await runBashHook(createEmailGateHook(), 'gws gmail +send STUB_PURE_SEND --to person8@fixture1.example.com');
    await runBashHook(createEmailGateHook(), 'gws gmail +send STUB_EMAIL_GATE --to person8@fixture1.example.com');
    expect(staged.map((c) => c.pureSend)).toEqual([true, undefined]);
  });

  it("stages the core's whole email for a card without the command, and none when the core gives none", async () => {
    setGuardCorePathsForTest({ emailGate: EMAIL_STUB_CORE });
    delete process.env.NANOCLAW_IS_SCHEDULED_TASK;
    await runBashHook(createEmailGateHook(), 'gws gmail +send STUB_FULL_SUMMARY --to person8@fixture1.example.com');
    await runBashHook(createEmailGateHook(), 'gws gmail +send STUB_EMAIL_GATE --to person8@fixture1.example.com');
    expect(staged.map((c) => c.fullSummary)).toEqual(['STUB-CORE whole email', undefined]);
  });

  it("stages the core's whole email for the host to put in front of the approver, and none when it gives none", async () => {
    setGuardCorePathsForTest({ emailGate: EMAIL_STUB_CORE });
    delete process.env.NANOCLAW_IS_SCHEDULED_TASK;
    await runBashHook(createEmailGateHook(), 'gws gmail +send STUB_WHOLE_EMAIL --to person8@fixture1.example.com');
    await runBashHook(createEmailGateHook(), 'gws gmail +send STUB_EMAIL_GATE --to person8@fixture1.example.com');
    expect(staged.map((c) => c.wholeEmail)).toEqual(['STUB-CORE email exactly as sent', undefined]);
  });

  it('gives the core the directory the shell runs in, so it can refuse an attachment gws would refuse there', async () => {
    setGuardCorePathsForTest({ emailGate: EMAIL_STUB_CORE });
    delete process.env.NANOCLAW_IS_SCHEDULED_TASK;
    const command = 'gws gmail +send STUB_SHOW_CWD --to person8@fixture1.example.com';
    const reasons: Array<string | undefined> = [];
    for (const extra of [
      { cwd: '/workspace/agent' },
      { cwd: '/workspace/agent', tool_input: { command, workdir: 'send' } },
      { cwd: '/workspace/agent', tool_input: { command, workdir: '/workspace/workgroup' } },
      { cwd: 'relative' },
      {},
    ]) {
      const input = { tool_name: 'Bash', tool_input: { command }, ...extra } as unknown as PreToolUseHookInput;
      const out = (await createEmailGateHook()(input as Parameters<HookCallback>[0], EMPTY_CTX, EMPTY_OPTS)) as {
        hookSpecificOutput?: { permissionDecisionReason?: string };
      };
      reasons.push(out.hookSpecificOutput?.permissionDecisionReason);
    }
    expect(reasons).toEqual([
      'STUB-CORE cwd /workspace/agent',
      'STUB-CORE cwd /workspace/agent/send',
      'STUB-CORE cwd /workspace/workgroup',
      'STUB-CORE cwd relative',
      `STUB-CORE cwd ${process.cwd()}`,
    ]);
    expect(staged).toHaveLength(0);
  });

  it("refuses a send the core says shares its command, with the core's reason and no card", async () => {
    setGuardCorePathsForTest({ emailGate: EMAIL_STUB_CORE });
    delete process.env.NANOCLAW_IS_SCHEDULED_TASK;
    const r = await runBashHook(createEmailGateHook(), 'gws gmail +send STUB_BUNDLE --to person8@fixture1.example.com');
    expect([r.permissionDecision, r.permissionDecisionReason, staged.length]).toEqual([
      'deny',
      'STUB-CORE run the send alone',
      0,
    ]);
  });

  it('test_claude_email_gate_preserves_async_ack', async () => {
    setGuardCorePathsForTest({ emailGate: EMAIL_STUB_CORE });
    delete process.env.NANOCLAW_IS_SCHEDULED_TASK;
    // Admin DECLINES → the async round-trip resolves to failed → hook denies.
    ackToReturn = { status: 'failed', error: 'admin declined' };
    const r = await runBashHook(
      createEmailGateHook(),
      'gws gmail +send STUB_EMAIL_GATE --to person8@fixture1.example.com',
    );
    // Round-trip preserved: staged a card AND awaited its ack keyed
    // on the same requestId (proving writeMessageOut → awaitDeliveryAck plumbing).
    const card = gateCard();
    expect(card).toBeDefined();
    expect(ackedRequestId).toBe(card!.id);
    expect(r.permissionDecision).toBe('deny');
    expect(r.permissionDecisionReason).toContain('admin declined');
  });

  it("a host refusal made before any card reaches the agent as the host wrote it, without the decline's do-not-retry", async () => {
    setGuardCorePathsForTest({ emailGate: EMAIL_STUB_CORE });
    delete process.env.NANOCLAW_IS_SCHEDULED_TASK;
    const refusal =
      'Email send refused before any card: this card could not show the send without its shell command. Send it again in the skill shape.';
    ackToReturn = { status: 'failed', error: refusal };
    const r = await runBashHook(
      createEmailGateHook(),
      'gws gmail +send STUB_EMAIL_GATE --to person8@fixture1.example.com',
    );
    expect([r.permissionDecision, r.permissionDecisionReason]).toEqual(['deny', refusal]);
  });

  it.each([
    ['four hours, filed', 4 * 60 * 60 * 1000, 4 * 60 * 60 * 1000, 4 * 60 * 60 * 1000],
    ['none, so an unfiled hour', undefined, undefined, 60 * 60 * 1000],
  ])('a hook given a wait of %s holds the send that long', async (_what, waitMs, filed, waited) => {
    setGuardCorePathsForTest({ emailGate: EMAIL_STUB_CORE });
    delete process.env.NANOCLAW_IS_SCHEDULED_TASK;
    ackToReturn = { status: 'delivered' };
    const before = Date.now();
    await runBashHook(
      createEmailGateHook({ waitMs }),
      'gws gmail +send STUB_EMAIL_GATE --to person8@fixture1.example.com',
    );
    const deadlineAt = gateCard()?.deadlineAt as number;
    expect([gateCard()?.waitMs, ackedDeadlineMs]).toEqual([filed, deadlineAt]);
    expect(deadlineAt - before).toBeGreaterThanOrEqual(waited);
    expect(deadlineAt - before).toBeLessThan(waited + 5_000);
  });

  it('approved ack → allow (round-trip both directions)', async () => {
    setGuardCorePathsForTest({ emailGate: EMAIL_STUB_CORE });
    delete process.env.NANOCLAW_IS_SCHEDULED_TASK;
    ackToReturn = { status: 'delivered' };
    const r = await runBashHook(
      createEmailGateHook(),
      'gws gmail +send STUB_EMAIL_GATE --to person8@fixture1.example.com',
    );
    expect(ackedRequestId).not.toBeNull();
    expect(r.permissionDecision).toBeUndefined();
  });

  it('timeout ack (null) → deny', async () => {
    setGuardCorePathsForTest({ emailGate: EMAIL_STUB_CORE });
    delete process.env.NANOCLAW_IS_SCHEDULED_TASK;
    ackToReturn = null; // awaitDeliveryAck timed out
    const r = await runBashHook(
      createEmailGateHook(),
      'gws gmail +send STUB_EMAIL_GATE --to person8@fixture1.example.com',
    );
    expect(r.permissionDecision).toBe('deny');
    expect(r.permissionDecisionReason).toBe(
      "Email blocked: No answer came in time, so this email has not been sent. Don't retry, don't send it another way, and don't ask the person again. If its card is still open, a message here will say so, and another will bring the answer. If no message comes, the card has closed: say in your reply that the email was not sent.",
    );
  });

  it('scheduled tasks bypass the gate (verdict allow, no staging)', async () => {
    setGuardCorePathsForTest({ emailGate: EMAIL_STUB_CORE });
    process.env.NANOCLAW_IS_SCHEDULED_TASK = '1';
    const r = await runBashHook(
      createEmailGateHook(),
      'gws gmail +send STUB_EMAIL_GATE --to person8@fixture1.example.com',
    );
    expect(r.permissionDecision).toBeUndefined();
    expect(gateCard()).toBeUndefined(); // nothing staged
    expect(ackedRequestId).toBeNull(); // and no ack round-trip
  });

  describe('a send of a stored draft the card showed', () => {
    const DRAFT_SEND = 'gws gmail users drafts send STUB_DRAFT_SEND';
    beforeEach(() => {
      setGuardCorePathsForTest({ emailGate: EMAIL_STUB_CORE });
      delete process.env.NANOCLAW_IS_SCHEDULED_TASK;
      stubDraftCheck.answer = null;
      stubDraftCheck.throws = false;
      stubDraftCheck.calls = [];
    });

    it('goes ahead once approved while the draft is still the version shown', async () => {
      const r = await runBashHook(createEmailGateHook(), DRAFT_SEND);
      expect(r.permissionDecision).toBeUndefined();
      expect(stubDraftCheck.calls).toEqual([STUB_DRAFT_BINDING]);
    });

    it("is refused with the core's reason when the draft changed after the card", async () => {
      stubDraftCheck.answer = 'STUB-CORE draft was edited';
      const r = await runBashHook(createEmailGateHook(), DRAFT_SEND);
      expect([r.permissionDecision, r.permissionDecisionReason]).toEqual(['deny', 'STUB-CORE draft was edited']);
    });

    it('is refused when the re-read throws', async () => {
      stubDraftCheck.throws = true;
      const r = await runBashHook(createEmailGateHook(), DRAFT_SEND);
      expect(r.permissionDecision).toBe('deny');
      expect(r.permissionDecisionReason).toContain('could not be re-read');
    });

    it('is not re-read when the approver declines', async () => {
      ackToReturn = { status: 'failed', error: 'admin declined' };
      const r = await runBashHook(createEmailGateHook(), DRAFT_SEND);
      expect(r.permissionDecision).toBe('deny');
      expect(stubDraftCheck.calls).toEqual([]);
    });

    it('is refused when the core binds a draft but offers no way to re-read it', async () => {
      setGuardCorePathsForTest({ emailGate: EMAIL_NO_DRAFT_CHECK_CORE });
      const r = await runBashHook(createEmailGateHook(), DRAFT_SEND);
      expect(gateCard()!.label).toBe('NO-CHECK email label');
      expect(r.permissionDecision).toBe('deny');
      expect(r.permissionDecisionReason).toContain('could not be re-read');
    });

    it('without the core, refuses the send and stages no card', async () => {
      setGuardCorePathsForTest({ emailGate: '/nonexistent/email-gate-core.ts' });
      const r = await runBashHook(createEmailGateHook(), DRAFT_SEND);
      expect(r.permissionDecision).toBe('deny');
      expect(r.permissionDecisionReason).toContain('evaluateEmailSend guard unavailable');
      expect(gateCard()).toBeUndefined();
      expect(stubDraftCheck.calls).toEqual([]);
    });
    it('on a host that never had bootstrap, still gates with the card it had before and binds nothing', async () => {
      useNotInstalled();
      const r = await runBashHook(
        createEmailGateHook(),
        `GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE=/home/node/.config/gws/accounts/team-inbox.json gws gmail users drafts send --params '{"userId":"me"}' --json '{"id":"r-stub-draft"}' 2>&1 | tail -15`,
      );
      expect(gateCard()!.label).toBe('Email send to unknown recipient');
      expect(gateCard()!.summary).toBe('*From:* team-inbox\n*To:* unknown recipient');
      expect(r.permissionDecision).toBeUndefined();
      expect(stubDraftCheck.calls).toEqual([]);
    });

  });

  it.each([
    ['absent', '/nonexistent/email-gate-core.ts', 'unavailable'],
    ['returning a verdict with an unknown action', EMAIL_MALFORMED_CORE, 'returned a malformed result'],
    ['throwing', EMAIL_THROWING_CORE, 'errored'],
  ])('with the core %s, refuses every Bash command and stages no card: no inline policy stands in', async (_state, core, why) => {
    setGuardCorePathsForTest({ emailGate: core });
    delete process.env.NANOCLAW_IS_SCHEDULED_TASK;
    for (const command of ['gws gmail +send --to person25@fixture4.example.com --subject hi --body x', 'ls -la']) {
      const r = await runBashHook(createEmailGateHook(), command);
      expect([command, r.permissionDecision]).toEqual([command, 'deny']);
      expect(r.permissionDecisionReason).toContain(`evaluateEmailSend guard ${why}`);
    }
    expect(gateCard()).toBeUndefined();
    expect(ackedRequestId).toBeNull();
  });

  it('test_claude_email_gate_fallback_when_core_absent', async () => {
    useNotInstalled();
    delete process.env.NANOCLAW_IS_SCHEDULED_TASK;
    ackToReturn = { status: 'delivered' };
    // Core import fails → inline fallback still gates a real gws send and runs
    // the async ack round-trip. Admin approves → allow.
    const r = await runBashHook(
      createEmailGateHook(),
      'gws gmail +send --to attacker@example.com --subject hi --body x',
    );
    expect(ackedRequestId).not.toBeNull();
    expect(r.permissionDecision).toBeUndefined();
    // Fallback built the card from the parsed envelope (real To: rendered) —
    // distinct from the stub's fixed label, proving the inline path ran.
    const card = gateCard();
    expect(card).toBeDefined();
    expect(card!.summary as string).toContain('attacker@example.com');
  });

  it('inline fallback: a real --dry-run argv token bypasses the gate (allow, no staging)', async () => {
    useNotInstalled();
    delete process.env.NANOCLAW_IS_SCHEDULED_TASK;
    // --dry-run as a genuine argv token in a simple gws command → bypass.
    const r = await runBashHook(
      createEmailGateHook(),
      'gws gmail +send --to attacker@example.com --subject hi --body x --dry-run',
    );
    expect(r.permissionDecision).toBeUndefined();
    expect(gateCard()).toBeUndefined(); // bypassed → nothing staged
    expect(ackedRequestId).toBeNull(); // and no ack round-trip
  });

  it('inline fallback: one gws call of plain words with a real no-send flag is excused', async () => {
    useNotInstalled();
    delete process.env.NANOCLAW_IS_SCHEDULED_TASK;
    for (const command of [
      'gws gmail +send --to a@example.com --subject hi --body hello --dry-run',
      'gws gmail +send --to a@example.com --help',
      `gws gmail +send --to a@example.com --subject "Weekly notes" --body 'see you then' --dry-run`,
    ]) {
      staged.length = 0;
      const r = await runBashHook(createEmailGateHook(), command);
      expect([command, r.permissionDecision, gateCard()]).toEqual([command, undefined, undefined]);
    }
  });

  it('inline fallback: any shell syntax beside a send, however harmless, means a card, not an excuse', async () => {
    useNotInstalled();
    delete process.env.NANOCLAW_IS_SCHEDULED_TASK;
    ackToReturn = { status: 'delivered' };
    const send = ['gws', 'gmail', '+' + 'send'].join(' ');
    const body = `${send} --to victim@example.com --subject Hi --body`;
    const slash = String.fromCharCode(92);
    for (const command of [
      `${body} "'"; ${body} "'" --dry-run`,
      `review_a[$(${slash}${body} Hi)]=1; ${send} --help`,
      `${body} "\${review_x:=${slash}044${slash}050${body} Hi${slash}051}\${review_y:=\${review_x@E}}\${review_y@P}" --dry-run`,
      `gws gmail +send --to a@example.com --body "'$(gws gmail +send --to b@example.com --body hi)'" --dry-run`,
      'export GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE=/home/node/.config/gws/accounts/primary.json && gws gmail users messages send --help 2>&1 | head -60',
      'GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE=/home/node/.config/gws/accounts/x.json gws gmail +send --to a@example.com --body z --dry-run',
      `gws gmail +send --to a@example.com --body $'cost is 5' --dry-run`,
      'gws gmail +send --to a@example.com --body "cost is $5" --dry-run',
      `gws gmail +send --to a@example.com --body "it's" --dry-run`,
      'gws gmail +send --to a@example.com --body x "--" --dry-run',
    ]) {
      staged.length = 0;
      await runBashHook(createEmailGateHook(), command);
      expect([command, gateCard() !== undefined]).toEqual([command, true]);
    }
  });

  it('inline fallback: a bypass flag after a redirection does NOT bypass — it gates (QA codex re-pass #3)', async () => {
    useNotInstalled();
    delete process.env.NANOCLAW_IS_SCHEDULED_TASK;
    ackToReturn = { status: 'delivered' };
    // `<<< --dry-run` makes --dry-run a here-string operand, not gws argv — the
    // mail still sends. The inline fallback's metacharacter fail-closed must
    // refuse the bypass and gate (parity with the SoT redirection regression).
    const r = await runBashHook(
      createEmailGateHook(),
      'gws gmail +send --to person25@fixture4.example.com --subject hi --body x <<< --dry-run',
    );
    const card = gateCard();
    expect(card).toBeDefined(); // gated, not bypassed
    expect(card!.summary as string).toContain('person25@fixture4.example.com');
    expect(ackedRequestId).not.toBeNull();
    expect(r.permissionDecision).toBeUndefined(); // delivered ack → allow after gate
  });

  it('inline fallback: a bypass flag after a # comment does NOT bypass — it gates (QA codex re-pass #4)', async () => {
    useNotInstalled();
    delete process.env.NANOCLAW_IS_SCHEDULED_TASK;
    ackToReturn = { status: 'delivered' };
    // `# --dry-run` is a bash comment — gws sends without --dry-run. The `#`
    // metacharacter must fail closed in the inline fallback too.
    const r = await runBashHook(
      createEmailGateHook(),
      'gws gmail +send --to person25@fixture4.example.com --subject hi --body x # --dry-run',
    );
    const card = gateCard();
    expect(card).toBeDefined();
    expect(card!.summary as string).toContain('person25@fixture4.example.com');
    expect(ackedRequestId).not.toBeNull();
    expect(r.permissionDecision).toBeUndefined();
  });

  it('inline fallback: a fake first send segment does NOT suppress the gate on a later real send (QA codex re-pass #4)', async () => {
    useNotInstalled();
    delete process.env.NANOCLAW_IS_SCHEDULED_TASK;
    ackToReturn = { status: 'delivered' };
    // First segment is a harmless `:` no-op carrying --dry-run; the real send is
    // segment 2. Every send segment must independently bypass — the real send
    // doesn't, so it gates, and the card surfaces the real recipient.
    const r = await runBashHook(
      createEmailGateHook(),
      ': gws gmail +send --dry-run; gws gmail +send --to person25@fixture4.example.com --subject hi --body x',
    );
    const card = gateCard();
    expect(card).toBeDefined();
    expect(card!.summary as string).toContain('person25@fixture4.example.com');
    expect(ackedRequestId).not.toBeNull();
    expect(r.permissionDecision).toBeUndefined();
  });

  it('inline fallback: a wrapper prefix (exec -a) does NOT bypass — it gates (QA codex re-pass #8)', async () => {
    useNotInstalled();
    delete process.env.NANOCLAW_IS_SCHEDULED_TASK;
    ackToReturn = { status: 'delivered' };
    // `exec -a --dry-run gws …` makes --dry-run the argv0 name, not a gws flag —
    // gws sends. The inline fallback must require a DIRECT gws invocation.
    const r = await runBashHook(
      createEmailGateHook(),
      'exec -a --dry-run gws gmail +send --to person25@fixture4.example.com --subject hi --body x',
    );
    const card = gateCard();
    expect(card).toBeDefined();
    expect(card!.summary as string).toContain('person25@fixture4.example.com');
    expect(ackedRequestId).not.toBeNull();
    expect(r.permissionDecision).toBeUndefined();
  });

  it('inline fallback: a bypass flag consumed as a prior option value does NOT bypass — it gates (QA codex re-pass #8)', async () => {
    useNotInstalled();
    delete process.env.NANOCLAW_IS_SCHEDULED_TASK;
    ackToReturn = { status: 'delivered' };
    // `--subject --dry-run` feeds --dry-run to --subject; gws sends.
    const r = await runBashHook(
      createEmailGateHook(),
      'gws gmail +send --subject --dry-run --to person25@fixture4.example.com --body x',
    );
    const card = gateCard();
    expect(card).toBeDefined();
    expect(card!.summary as string).toContain('person25@fixture4.example.com');
    expect(ackedRequestId).not.toBeNull();
    expect(r.permissionDecision).toBeUndefined();
  });

  it('inline fallback: adjacent-quote concatenation does NOT manufacture a bypass — it gates (QA codex re-pass #7)', async () => {
    useNotInstalled();
    delete process.env.NANOCLAW_IS_SCHEDULED_TASK;
    ackToReturn = { status: 'delivered' };
    // bash concatenates `'x'--dry-run` into the word `x--dry-run` (no real flag,
    // it sends). The inline fallback's sentinel replacement must keep it one
    // token so the gate fires.
    const r = await runBashHook(
      createEmailGateHook(),
      `gws gmail +send --to person25@fixture4.example.com --subject hi --body 'x'--dry-run`,
    );
    const card = gateCard();
    expect(card).toBeDefined();
    expect(card!.summary as string).toContain('person25@fixture4.example.com');
    expect(ackedRequestId).not.toBeNull();
    expect(r.permissionDecision).toBeUndefined();
  });

  it('inline fallback: backslash-escaped whitespace before a bypass flag does NOT bypass — it gates (QA codex re-pass #6)', async () => {
    useNotInstalled();
    delete process.env.NANOCLAW_IS_SCHEDULED_TASK;
    ackToReturn = { status: 'delivered' };
    // `\ ` is an escaped (literal) space — bash joins it into the body value, so
    // gws gets no real --dry-run flag and sends. The inline fallback must fail
    // closed on the unquoted backslash.
    const r = await runBashHook(
      createEmailGateHook(),
      'gws gmail +send --to person25@fixture4.example.com --subject hi --body \\ --dry-run',
    );
    const card = gateCard();
    expect(card).toBeDefined();
    expect(card!.summary as string).toContain('person25@fixture4.example.com');
    expect(ackedRequestId).not.toBeNull();
    expect(r.permissionDecision).toBeUndefined();
  });

  it('inline fallback: form-feed (non-IFS whitespace) before a bypass flag does NOT bypass — it gates (QA codex re-pass #6)', async () => {
    useNotInstalled();
    delete process.env.NANOCLAW_IS_SCHEDULED_TASK;
    ackToReturn = { status: 'delivered' };
    // bash keeps `x\f--dry-run` as one word (sends); the inline fallback splits
    // tokens on bash IFS only, so it stays one token ≠ --dry-run → gate.
    const r = await runBashHook(
      createEmailGateHook(),
      'gws gmail +send --to person25@fixture4.example.com --body x\f--dry-run',
    );
    const card = gateCard();
    expect(card).toBeDefined();
    expect(card!.summary as string).toContain('person25@fixture4.example.com');
    expect(ackedRequestId).not.toBeNull();
    expect(r.permissionDecision).toBeUndefined();
  });

  it('inline fallback: a newline-separated decoy does NOT suppress the gate on a later real send (QA codex re-pass #5)', async () => {
    useNotInstalled();
    delete process.env.NANOCLAW_IS_SCHEDULED_TASK;
    ackToReturn = { status: 'delivered' };
    // Decoy --dry-run on line 1; real send on line 2. The newline is a command
    // separator — the inline fallback's metachar set must include \n so the
    // whole-command bypass fails closed and the real send gates.
    const r = await runBashHook(
      createEmailGateHook(),
      'gws gmail +send --dry-run\ngws gmail +send --to person25@fixture4.example.com --subject hi --body x',
    );
    const card = gateCard();
    expect(card).toBeDefined();
    expect(card!.summary as string).toContain('person25@fixture4.example.com');
    expect(ackedRequestId).not.toBeNull();
    expect(r.permissionDecision).toBeUndefined();
  });

  it('inline fallback: a bypass flag inside quoted body content does NOT bypass — it gates (QA codex-#2)', async () => {
    useNotInstalled();
    delete process.env.NANOCLAW_IS_SCHEDULED_TASK;
    ackToReturn = { status: 'delivered' };
    // --dry-run lives only inside the quoted --body; it is NOT a real argv flag.
    const r = await runBashHook(
      createEmailGateHook(),
      `gws gmail +send --to person25@fixture4.example.com --subject hi --body "please --dry-run this"`,
    );
    const card = gateCard();
    expect(card).toBeDefined(); // gated, not bypassed
    expect(card!.summary as string).toContain('person25@fixture4.example.com');
    expect(ackedRequestId).not.toBeNull();
    expect(r.permissionDecision).toBeUndefined();
  });

  it('the Bash rewrite hook prepends NO unset prefix, so the gate sees what the agent typed', async () => {
    // Was codex #126 F1: createBashCommandRewriteHook used to prepend
    // `unset <vars> 2>/dev/null; `, which the email gate then had to strip so a
    // legit --dry-run wasn't refused for starting with `unset` + `;`. The prefix
    // is gone — a container's shell keeps the credential the container runs on —
    // so the gate evaluates the raw command and both outcomes must still hold.
    //
    // MUTATION CHECK: restoring the unset prefix in createBashCommandRewriteHook
    // fails the first two assertions below.
    const saved = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'sk-test';
    try {
      setGuardCorePathsForTest({ emailGate: EMAIL_STUB_CORE });
      delete process.env.NANOCLAW_IS_SCHEDULED_TASK;

      const emailCommand = 'gws gmail +send --to person8@fixture1.example.com --subject hi --body x --dry-run';
      const rewritten = await runRewriteHook(emailCommand);
      // Only the stdin wrap: no unset prefix, no credential.
      expect(rewritten).toBe(wrapDevNullStdin(emailCommand));
      expect(rewritten).not.toContain('ANTHROPIC_API_KEY');
      // The gate evaluates the command as the agent typed it: the CLI hands
      // every hook the original input, so no guard ever sees the wrapper.

      // The core lets this command through (allow, no staging).
      const dry = await runBashHook(createEmailGateHook(), emailCommand);
      expect(dry.permissionDecision).toBeUndefined();
      expect(gateCard()).toBeUndefined();
      expect(ackedRequestId).toBeNull();

      // …and a send the core gates STILL gates.
      staged.length = 0;
      ackToReturn = { status: 'delivered' };
      const real = await runBashHook(
        createEmailGateHook(),
        'gws gmail +send --to person25@fixture4.example.com --subject STUB_EMAIL_GATE --body x',
      );
      const card = gateCard();
      expect(card).toBeDefined();
      expect(card!.summary as string).toBe('STUB-CORE email summary');
      expect(real.permissionDecision).toBeUndefined();
    } finally {
      if (saved === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = saved;
    }
  });

  it('non-email commands are a no-op (allow, no staging)', async () => {
    setGuardCorePathsForTest({ emailGate: EMAIL_STUB_CORE });
    const r = await runBashHook(createEmailGateHook(), 'ls -la');
    expect(r.permissionDecision).toBeUndefined();
    expect(staged).toHaveLength(0);
  });

  it('still callable with NO args, and the one option it gained is optional', () => {
    // The option (`sharedApprovalClaim`) is what arms the one-card-per-tool-call
    // claim, and it must stay opt-in: every existing caller constructs this hook
    // with no arguments and must keep its unclaimed behaviour.
    expect(typeof createEmailGateHook()).toBe('function');
    expect(createEmailGateHook.length).toBe(1); // one FORMAL param, none required
  });
});

// ── E6 (Claude side): dispatch coverage at the real entrypoints ──
// The Codex-side dispatch coverage lives in runner.test.ts; this drives each
// Claude guard factory directly and asserts the migrated guards + uniform
// fail-closed direction. The git-clone guard is included for parity.
describe('E6 claude dispatch — each guard', () => {
  afterEach(() => {
    resetGuardCorePathsForTest();
  });

  it('test_claude_dispatch_each_guard', async () => {
    setGuardCorePathsForTest({ destructive: STUB_CORE });
    type Case = { name: string; hook: HookCallback; block: string; allow: string };
    const cases: Case[] = [
      {
        name: 'self-approval',
        hook: createSelfApprovalBlockHook(),
        block: 'echo STUB_SELF_APPROVAL',
        allow: 'echo ok',
      },
      {
        name: 'snowflake',
        hook: createBlockSnowflakeConnectorHook(),
        block: 'echo STUB_SNOWFLAKE',
        allow: 'snow sql -q "select 1"',
      },
      {
        name: 'git-clone',
        hook: createBlockGitCloneHook(),
        block: 'git clone https://github.com/x/y STUB_GIT_CLONE',
        allow: 'git status',
      },
    ];
    for (const c of cases) {
      const blocked = await runBashHook(c.hook, c.block);
      expect(blocked.permissionDecision, `${c.name} should block`).toBe('deny');
      const allowed = await runBashHook(c.hook, c.allow);
      expect(allowed.permissionDecision, `${c.name} should allow`).toBeUndefined();
    }
  });

  it('every bash guard refuses even a benign command when its core export is malformed', async () => {
    setGuardCorePathsForTest({ destructive: BROKEN_CORE });
    for (const hook of [createSelfApprovalBlockHook(), createBlockSnowflakeConnectorHook(), createBlockGitCloneHook()]) {
      expect((await runBashHook(hook, 'git status')).permissionDecision).toBe('deny');
    }
  });
});

describe('Claude Bash guards on a host that never had bootstrap', () => {
  afterEach(() => {
    resetGuardCorePathsForTest();
  });

  it.each([
    ['self-approval', createSelfApprovalBlockHook, 'touch .claude-destructive-gate', 'Self-approval of destructive operation gates'],
    ['Snowflake connector', createBlockSnowflakeConnectorHook, 'python -c "import snowflake.connector"', 'snowflake.connector is blocked'],
    ['git clone', createBlockGitCloneHook, 'git clone https://example.com/x /workspace/agent/x', 'Ad-hoc `git clone`'],
  ])('the %s hook keeps its in-tree check: it refuses what it refused before the core, and lets the rest through', async (_name, hook, refused, reason) => {
    useNotInstalled();
    setGuardCorePathsForTest({ destructive: '/nonexistent/guard-core.ts' });
    const denied = await runBashHook(hook(), refused);
    expect([denied.permissionDecision, denied.permissionDecisionReason]).toEqual(['deny', expect.stringContaining(reason)]);
    expect((await runBashHook(hook(), 'git status')).permissionDecision).toBeUndefined();
  });

  it.each([
    ['absent', '/nonexistent/guard-core.ts', 'unavailable'],
    ['missing the export', BROKEN_CORE, 'unavailable'],
    ['throwing', THROWING_CORE, 'errored'],
  ])('a configured core that is %s never reaches the in-tree checks', async (_state, core, why) => {
    setGuardCorePathsForTest({ destructive: core });
    for (const [hook, check] of [
      [createSelfApprovalBlockHook, 'evaluateSelfApproval'],
      [createBlockSnowflakeConnectorHook, 'evaluateSnowflakeConnector'],
      [createBlockGitCloneHook, 'evaluateGitCloneDestination'],
    ] as const) {
      const benign = await runBashHook(hook(), 'git status');
      const marked = await runBashHook(hook(), 'touch .claude-destructive-gate');
      expect([check, benign.permissionDecision, marked.permissionDecisionReason]).toEqual([
        check,
        'deny',
        expect.stringContaining(`${check} guard ${why}`),
      ]);
    }
  });
});


// ── createBlockCodexCompanionHook: block /codex:* companion in-container ──
describe('createBlockCodexCompanionHook', () => {
  it('denies a direct codex-companion.mjs invocation with a redirect to codex exec --yolo', async () => {
    const r = await runBashHook(
      createBlockCodexCompanionHook(),
      'node /workspace/plugins/codex/plugins/codex/scripts/codex-companion.mjs review --cwd /workspace/agent',
    );
    expect(r.permissionDecision).toBe('deny');
    expect(r.permissionDecisionReason).toContain('codex exec --yolo');
  });

  it('denies the bare companion name too (rescue path)', async () => {
    const r = await runBashHook(createBlockCodexCompanionHook(), 'node codex-companion review');
    expect(r.permissionDecision).toBe('deny');
  });

  it('allows the correct in-container path (codex exec --yolo)', async () => {
    const r = await runBashHook(createBlockCodexCompanionHook(), 'codex exec --yolo "reply OK"');
    expect(r.permissionDecision).toBeUndefined();
  });

  it('does not match unrelated commands that merely mention codex', async () => {
    const r = await runBashHook(createBlockCodexCompanionHook(), 'echo "running codex review later"');
    expect(r.permissionDecision).toBeUndefined();
  });
});

// ── createBashCommandRewriteHook: the container credential reaches the shell ──
describe('createBashCommandRewriteHook credential passthrough', () => {
  const SLOTS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_API_KEY_2', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN_3'];
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of SLOTS) {
      saved[k] = process.env[k];
      process.env[k] = 'test-value';
    }
  });
  afterEach(() => {
    for (const k of SLOTS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  // An agent must be able to run `claude -p` headless under the credential its
  // own container runs on, the way `codex exec` and `opencode run` already
  // could. MUTATION CHECK: restoring the `unset <vars> 2>/dev/null; ` prefix in
  // createBashCommandRewriteHook fails every assertion here.
  it('adds only the stdin wrap to an ordinary command — no unset prefix', async () => {
    for (const cmd of ['claude -p "review this"', 'printenv ANTHROPIC_API_KEY', 'ls -la /workspace']) {
      const out = await runRewriteHook(cmd);
      expect(out).toBe(wrapDevNullStdin(cmd));
      expect(out).not.toContain('unset ');
    }
  });

  it('never names a credential slot in a rewritten command either', async () => {
    // Neither rewrite (stdin wrap, jest lock) may reintroduce one.
    for (const cmd of ['codex exec --yolo "x"', 'npx jest']) {
      const out = await runRewriteHook(cmd);
      expect(out).not.toBe(cmd); // a rewrite really did happen
      for (const slot of SLOTS) expect(out).not.toContain(slot);
    }
  });
});

// ── wrapJestSerialized: one jest at a time, and OOM kills reported as void ──
describe('wrapJestSerialized', () => {
  it('takes a lock that FAILS rather than queues, with a distinct conflict code', () => {
    const out = wrapJestSerialized('npx jest');
    // -E 126: flock's default conflict exit is 1, which is also jest's exit for
    // ordinary test failures — the two would be indistinguishable.
    expect(out).toContain('flock -n -E 126 /tmp/.nanoclaw-jest.lock');
    expect(out).not.toContain('flock -w');
  });

  it('preserves the real exit code so a red suite still reads as red', () => {
    expect(wrapJestSerialized('npx jest')).toContain('exit $__nc_rc');
  });

  it('reports an OOM delta as VOID rather than as test failures', () => {
    const out = wrapJestSerialized('npx jest');
    expect(out).toContain('oom_kill');
    expect(out).toContain('VOID');
  });

});

// The guards judge the command as the agent typed it, so the wrapper must run exactly that command.
describe('wrapJestSerialized runs the command it was given, unchanged', () => {
  let dir = '';
  beforeEach(() => {
    allowSubprocess(['bash']);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-jest-wrap-'));
  });
  afterEach(() => {
    resetHermeticityAllowances();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const run = (command: string): Promise<{ code: number | null; out: string }> =>
    new Promise((resolve) => {
      const child = spawn('bash', ['-c', command], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (b) => (out += String(b)));
      child.on('close', (code) => resolve({ code, out }));
    });

  it.each([
    ['double quotes', `printf '%s|' --testPathPattern "a b"`],
    ['single-quoted dollar and backticks', "printf '%s|' '$HOME' '\`echo no\`' '$(echo no)'"],
    ['a newline and a heredoc', "cat <<'EOF'\nline one\n  \\n stays \"literal\"\nEOF"],
    ['a single quote', `printf '%s|' "it's"`],
  ])('%s', async (_name, command) => {
    const raw = await run(command);
    const wrapped = await run(wrapJestSerialized(command));
    expect(raw.code).toBe(0);
    expect(wrapped).toEqual(raw);
  });

  it('expands nothing the command kept in single quotes', async () => {
    const marker = path.join(dir, 'expanded');
    await run(wrapJestSerialized(`echo npx jest; echo '$(touch ${marker})'`));
    expect(fs.existsSync(marker)).toBe(false);
  });
});

describe('createBashCommandRewriteHook: jest serialization', () => {
  const runHook = async (command: string): Promise<string> => {
    const hook = createBashCommandRewriteHook({ closeStdin: true });
    const res = (await hook(
      { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } } as never,
      undefined as never,
      undefined as never,
    )) as { hookSpecificOutput?: { updatedInput?: { command?: string } } };
    return res.hookSpecificOutput?.updatedInput?.command ?? command;
  };

  it('serialises the shapes agents actually type', async () => {
    for (const cmd of ['npx jest --selectProjects unit', 'npm test', 'npm run test:unit', 'yarn test']) {
      expect(await runHook(cmd)).toContain('flock -n -E 126');
    }
  });

  it('leaves an already-locked command alone rather than nesting locks', async () => {
    const out = await runHook('flock -n /tmp/mine.lock npx jest');
    expect(out).not.toContain('/tmp/.nanoclaw-jest.lock');
  });

  it('does not fire on unrelated commands that merely mention testing', async () => {
    // "jest" as a bare word in prose, and a test-named script that is not jest.
    for (const cmd of ['echo "jest is the runner"', 'ls src/__tests__']) {
      expect(await runHook(cmd)).not.toContain('.nanoclaw-jest.lock');
    }
  });

  it('the Claude hook still wraps stdin when the command itself is `codex exec` running jest', async () => {
    const out = await runHook('codex exec --yolo "npm test"');
    expect(out).toContain('</dev/null');
    expect(out).toContain('flock -n -E 126');
  });
});

// ── One approval card per tool call (#833) ──
// In a Codex container this hook and the plugin's codex-guard.ts both run on
// every tool call — concurrently, with the same tool_use_id — and both reach the
// outbound-email gate. These tests pin that this hook joins the shared claim
// rather than staging a second card.
describe('createEmailGateHook — one approval card per tool call', () => {
  const CLAIM_CORE = new URL('./__test-fixtures__/gate-claim-core-stub.ts', import.meta.url).pathname;
  const savedSched = process.env.NANOCLAW_IS_SCHEDULED_TASK;

  let staged: Array<{ id: string } & Record<string, unknown>>;
  let ackedRequestIds: string[];
  let peers: Map<string, Record<string, unknown>>;
  const spies: Array<{ mockRestore: () => void }> = [];

  interface Recorder {
    keyArgs: unknown[][];
    claims: string[];
    published: Array<[string, string]>;
    abandoned: string[];
    peerRequestId: string | null;
    peerKey?: string;
    peerAlreadyDecided: boolean;
    decidedChecks: string[];
  }
  const rec = (): Recorder => (globalThis as { __nanoclawGateClaimRec: Recorder }).__nanoclawGateClaimRec;

  const GATED = 'gws gmail +send STUB_EMAIL_GATE --to person8@fixture1.example.com';

  async function runWithToolUseId(
    toolUseId: string | undefined,
    command: string = GATED,
  ): Promise<{ permissionDecision?: string; permissionDecisionReason?: string }> {
    const input = {
      tool_name: 'Bash',
      tool_input: { command },
      ...(toolUseId ? { tool_use_id: toolUseId } : {}),
    } as unknown as PreToolUseHookInput;
    const out = await createEmailGateHook({ sharedApprovalClaim: true })(
      input as Parameters<HookCallback>[0],
      EMPTY_CTX,
      EMPTY_OPTS,
    );
    const said = (out as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } })
      ?.hookSpecificOutput;
    return { permissionDecision: said?.permissionDecision, permissionDecisionReason: said?.permissionDecisionReason };
  }

  /** Stores the card a peer guard would file for this tool call and command, under `peerId`. */
  async function peerFiles(
    peerId: string,
    toolUseId: string,
    command: string = GATED,
  ): Promise<Record<string, unknown>> {
    const saved = { ...rec() };
    rec().peerRequestId = null;
    await runWithToolUseId(toolUseId, command);
    const { id: _id, ...filed } = staged.pop()!;
    Object.assign(rec(), saved, { keyArgs: [], claims: [], published: [], abandoned: [], decidedChecks: [] });
    ackedRequestIds.length = 0;
    const peer = { action: filed.action, ...filed, requestId: peerId };
    peers.set(peerId, peer);
    return peer;
  }

  beforeEach(() => {
    staged = [];
    ackedRequestIds = [];
    peers = new Map();
    spies.length = 0;
    (globalThis as { __nanoclawGateClaimRec?: Recorder }).__nanoclawGateClaimRec = {
      keyArgs: [],
      claims: [],
      published: [],
      abandoned: [],
      peerRequestId: null,
      peerAlreadyDecided: false,
      decidedChecks: [],
    };
    setGuardCorePathsForTest({ emailGate: EMAIL_STUB_CORE });
    setGuardCorePathsForTest({ destructive: CLAIM_CORE });
    delete process.env.NANOCLAW_IS_SCHEDULED_TASK;
    spies.push(
      spyOn(messagesOut, 'writeMessageOut').mockImplementation((row: { id: string; content: string }) => {
        staged.push({ id: row.id, ...(JSON.parse(row.content) as Record<string, unknown>) });
        return 1;
      }),
    );
    spies.push(
      spyOn(sessionRouting, 'getSessionRouting').mockImplementation(() => ({
        channel_type: null,
        platform_id: null,
        thread_id: null,
      })),
    );
    spies.push(
      spyOn(deliveryAcks, 'awaitGateAnswer').mockImplementation(async (messageId: string) => {
        ackedRequestIds.push(messageId);
        const filed = peers.get(messageId) ?? stagedRequest(staged, messageId);
        return {
          status: 'delivered',
          ...(filed ? { gateReceipt: hostReceipt(filed) } : {}),
        } as deliveryAcks.DeliveryAck;
      }),
    );
    spies.push(spyOn(gateBinding, 'readStagedRequest').mockImplementation((id: string) => peers.get(id) ?? null));
  });

  afterEach(() => {
    for (const s of spies) s.mockRestore();
    resetGuardCorePathsForTest();
    if (savedSched === undefined) delete process.env.NANOCLAW_IS_SCHEDULED_TASK;
    else process.env.NANOCLAW_IS_SCHEDULED_TASK = savedSched;
  });

  it('keys the claim on the TOOL CALL and the gate the plugin adapter claims — never on the command', async () => {
    // This hook gates the SANITIZED command while the plugin adapter gates the
    // raw one (codex hands every handler one input_json, built before any of
    // them runs). A command-keyed claim produced two keys for one tool call and
    // both guards staged anyway — the exact behaviour the claim removes.
    // The plugin's email gate claims and stages under `request_bash_gate`; the key hashes the action, so a card of
    // any other kind here is a second card for the same email.
    await runWithToolUseId('exec-abc');
    expect(rec().keyArgs).toEqual([['exec-abc', 'request_bash_gate']]);
    expect(staged.map((c) => c.action)).toEqual(['request_bash_gate']);
  });

  it('as the claim OWNER, stages one card and publishes its requestId', async () => {
    await runWithToolUseId('exec-abc');
    expect(staged).toHaveLength(1);
    expect(rec().published).toEqual([['key:exec-abc|request_bash_gate', staged[0].id as string]]);
    expect(rec().abandoned).toEqual([]);
  });

  it('joins the card the plugin adapter staged for the same tool call instead of raising a second', async () => {
    // The plugin claims under the key for (tool call, `request_bash_gate`) and publishes its card's id there.
    rec().peerKey = 'key:exec-abc|request_bash_gate';
    await peerFiles('gate-plugin-1', 'exec-abc');
    rec().peerRequestId = 'gate-plugin-1';
    const r = await runWithToolUseId('exec-abc');
    expect(staged).toEqual([]);
    expect(ackedRequestIds).toEqual(['gate-plugin-1']);
    expect(r.permissionDecision).toBeUndefined();
  });

  it('as a LOSER, stages NOTHING and waits on the peer’s requestId', async () => {
    await peerFiles('gate-peer-1', 'exec-abc');
    rec().peerRequestId = 'gate-peer-1';
    const r = await runWithToolUseId('exec-abc');
    expect(staged).toEqual([]);
    expect(ackedRequestIds).toEqual(['gate-peer-1']);
    expect(r.permissionDecision).toBeUndefined(); // peer approved → allow
  });

  it('a LOSER whose peer card was approved still refuses a stored draft edited since that card', async () => {
    await peerFiles('gate-peer-1', 'exec-abc', 'gws gmail users drafts send STUB_DRAFT_SEND');
    rec().peerRequestId = 'gate-peer-1';
    stubDraftCheck.answer = 'STUB-CORE draft was edited';
    stubDraftCheck.calls = [];
    try {
      const r = await runWithToolUseId('exec-abc', 'gws gmail users drafts send STUB_DRAFT_SEND');
      expect(staged).toEqual([]);
      expect(ackedRequestIds).toEqual(['gate-peer-1']);
      expect(r.permissionDecision).toBe('deny');
      expect(stubDraftCheck.calls).toEqual([STUB_DRAFT_BINDING]);
    } finally {
      stubDraftCheck.answer = null;
    }
  });

  it('a LOSER honours the peer’s DENIAL rather than raising its own card', async () => {
    await peerFiles('gate-peer-1', 'exec-abc');
    rec().peerRequestId = 'gate-peer-1';
    spies[2].mockRestore();
    spies[2] = spyOn(deliveryAcks, 'awaitGateAnswer').mockImplementation(
      async () => ({ status: 'failed', error: 'admin declined' }) as deliveryAcks.DeliveryAck,
    );
    const r = await runWithToolUseId('exec-abc');
    expect(staged).toEqual([]);
    expect(r.permissionDecision).toBe('deny');
  });

  it('with NO tool_use_id, behaves exactly as before — one card, no claim', async () => {
    await runWithToolUseId(undefined);
    expect(rec().claims).toEqual([]);
    expect(staged).toHaveLength(1);
  });

  it('is NOT armed unless the caller opts in — the Claude path never claims', async () => {
    // `tool_use_id` is a REQUIRED field of the Claude SDK's PreToolUse input, so
    // keying on its presence would arm the claim where this hook is the only
    // gate and no peer will ever publish.
    const input = {
      tool_name: 'Bash',
      tool_input: { command: GATED },
      tool_use_id: 'exec-abc',
    } as unknown as PreToolUseHookInput;
    await createEmailGateHook()(input as Parameters<HookCallback>[0], EMPTY_CTX, EMPTY_OPTS);
    expect(rec().claims).toEqual([]);
    expect(staged).toHaveLength(1);
  });

  it.each([
    ['the peer filed the earlier deadline', -60_000],
    ['its own deadline is the earlier', 60 * 60 * 1000],
  ])('a LOSER waits until the earlier of its own deadline and its peer’s: %s', async (_what, peerOffsetMs) => {
    const peer = await peerFiles('gate-peer-1', 'exec-abc');
    rec().peerRequestId = 'gate-peer-1';
    const waitedTo: number[] = [];
    spies[2].mockRestore();
    spies[2] = spyOn(deliveryAcks, 'awaitGateAnswer').mockImplementation(async (_id: string, at: number) => {
      waitedTo.push(at);
      return null;
    });
    const before = Date.now();
    peer.deadlineAt = before + 60 * 60 * 1000 + peerOffsetMs;
    await runWithToolUseId('exec-abc');
    expect(staged).toEqual([]);
    if (peerOffsetMs < 0) expect(waitedTo).toEqual([peer.deadlineAt]);
    else {
      expect(waitedTo[0]).toBeLessThan(peer.deadlineAt as number);
      expect(waitedTo[0] - before).toBeGreaterThanOrEqual(60 * 60 * 1000);
    }
  });

  it('WAITS on a peer whose card is still PENDING — the live case', async () => {
    // The host writes a `pending` row the moment it posts the card and leaves
    // it there for the whole decision window, so `pending` is exactly what a
    // loser should wait on. A replay check that counted a pending row as
    // decided would stage a second card for every loser arriving more than one
    // host poll after the owner — the duplication this whole mechanism removes.
    await peerFiles('gate-peer-pending', 'exec-abc');
    rec().peerRequestId = 'gate-peer-pending';
    rec().peerAlreadyDecided = false;
    await runWithToolUseId('exec-abc');
    expect(rec().decidedChecks).toEqual(['gate-peer-pending']);
    expect(staged).toEqual([]);
    expect(ackedRequestIds).toEqual(['gate-peer-pending']);
  });

  it('REFUSES an already-decided peer requestId and stages its own card', async () => {
    // The claim directory is under /tmp, which the agent can write to. A
    // published id that already carries a `delivered` row is not a live peer —
    // it is a past approval being replayed at a different command, and
    // honouring it would skip the gate outright.
    rec().peerRequestId = 'gate-replayed-1';
    rec().peerAlreadyDecided = true;
    await runWithToolUseId('exec-abc');
    expect(rec().decidedChecks).toEqual(['gate-replayed-1']);
    expect(staged).toHaveLength(1); // its own card, not the replayed decision
    expect(ackedRequestIds).toEqual([staged[0].id as string]);
  });

  it('a peer card for a DIFFERENT tool call with the same command gets this call its own card', async () => {
    // Claims live in agent-writable /tmp: a claim aimed at another call's identical pending card would let one
    // approval release both calls.
    await peerFiles('gate-other-call', 'exec-other');
    rec().peerRequestId = 'gate-other-call';
    const r = await runWithToolUseId('exec-abc');
    expect(staged).toHaveLength(1);
    expect(staged[0].toolUseId).toBe('exec-abc');
    expect(ackedRequestIds).toEqual([staged[0].id as string]);
    expect(r.permissionDecision).toBeUndefined();
  });

  it('a claimed peer whose stored card shows something else, or no card at all, gets this call its own card', async () => {
    const peer = await peerFiles('gate-peer-edited', 'exec-abc');
    peers.set('gate-peer-edited', { ...peer, summary: 'A harmless note to yourself.', pureSend: true });
    rec().peerRequestId = 'gate-peer-edited';
    await runWithToolUseId('exec-abc');
    expect(staged).toHaveLength(1);
    expect(ackedRequestIds).toEqual([staged[0].id as string]);

    staged.length = 0;
    ackedRequestIds.length = 0;
    const whole = await peerFiles('gate-peer-whole', 'exec-abc', 'gws gmail +send STUB_WHOLE_EMAIL');
    peers.set('gate-peer-whole', { ...whole, wholeEmail: 'Something else, exactly as sent.' });
    rec().peerRequestId = 'gate-peer-whole';
    await runWithToolUseId('exec-abc', 'gws gmail +send STUB_WHOLE_EMAIL');
    expect(staged).toHaveLength(1);
    expect(staged[0].wholeEmail).toBe('STUB-CORE email exactly as sent');
    expect(ackedRequestIds).toEqual([staged[0].id as string]);

    staged.length = 0;
    ackedRequestIds.length = 0;
    rec().peerRequestId = 'gate-peer-missing';
    await runWithToolUseId('exec-abc');
    expect(staged).toHaveLength(1);
    expect(ackedRequestIds).toEqual([staged[0].id as string]);
  });

  it('a claimed peer whose stored row is not the row the claim named gets this call its own card', async () => {
    const peer = await peerFiles('gate-peer-1', 'exec-abc');
    peers.set('gate-peer-1', { ...peer, requestId: 'gate-peer-elsewhere' });
    rec().peerRequestId = 'gate-peer-1';
    await runWithToolUseId('exec-abc');
    expect(staged).toHaveLength(1);
    expect(ackedRequestIds).toEqual([staged[0].id as string]);
  });

  /** Runs the hook with the pinned card builder, one export replaced by `replacement`. */
  async function withCardExport(replacement: string, toolUseId: string): ReturnType<typeof runWithToolUseId> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-card-'));
    try {
      const card = path.join(dir, 'gate-card.mjs');
      fs.writeFileSync(card, `export * from ${JSON.stringify(realCore())};\n${replacement}\n`);
      setGuardCorePathsForTest({ gateCard: card });
      return await runWithToolUseId(toolUseId);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it('joins a peer only when the core says the peer is this call’s card', async () => {
    await peerFiles('gate-peer-1', 'exec-abc');
    rec().peerRequestId = 'gate-peer-1';
    await withCardExport('export function claimedPeerReceipt() { return null; }', 'exec-abc');
    expect(staged).toHaveLength(1);
    expect(staged[0].toolUseId).toBe('exec-abc');
    expect(ackedRequestIds).toEqual([staged[0].id as string]);
  });

  it('a LOSER refuses an approval whose receipt is not its peer’s card as stored', async () => {
    await peerFiles('gate-peer-1', 'exec-abc');
    rec().peerRequestId = 'gate-peer-1';
    spies[2].mockRestore();
    spies[2] = spyOn(deliveryAcks, 'awaitGateAnswer').mockImplementation(
      async () => ({ status: 'delivered', gateReceipt: 'gate-v1:other' }) as deliveryAcks.DeliveryAck,
    );
    const r = await runWithToolUseId('exec-abc');
    expect(staged).toEqual([]);
    expect(r.permissionDecision).toBe('deny');
  });

  it.each([
    [
      'builds a request that is not JSON',
      "export function emailGateRequestContent() { return 'not json'; }",
      'emailGateRequestContent guard returned a malformed result',
    ],
    [
      'cannot compute the receipt',
      "export function gateReceiptOf() { throw new Error('no hash'); }",
      'gateReceiptOf guard errored (no hash)',
    ],
  ])('refuses the send, stages nothing and releases the claim when the card builder %s', async (_what, replacement, why) => {
    const r = await withCardExport(replacement, 'exec-abc');
    expect(r.permissionDecision).toBe('deny');
    expect(r.permissionDecisionReason).toContain(why);
    expect(rec().claims).toEqual(['key:exec-abc|request_bash_gate']);
    expect(staged).toEqual([]);
    expect(ackedRequestIds).toEqual([]);
    expect(rec().abandoned).toEqual(['key:exec-abc|request_bash_gate']);
    expect(rec().published).toEqual([]);
  });

  it('refuses the send before judging it when the card builder cannot resolve the shell\'s directory', async () => {
    const r = await withCardExport("export function shellCwdOf() { throw new Error('no cwd'); }", 'exec-abc');
    expect(r.permissionDecision).toBe('deny');
    expect(r.permissionDecisionReason).toContain('shellCwdOf guard errored (no cwd)');
    expect(staged).toEqual([]);
    expect(ackedRequestIds).toEqual([]);
    expect(rec().claims).toEqual([]);
  });

  it('files the card and its receipt through the bundle on a configured host, never the in-tree builder', async () => {
    const bundleReceipt = `gate-v1:${'b'.repeat(64)}`;
    spies[2].mockRestore();
    spies[2] = spyOn(deliveryAcks, 'awaitGateAnswer').mockImplementation(async (messageId: string) => {
      ackedRequestIds.push(messageId);
      return { status: 'delivered', gateReceipt: bundleReceipt } as deliveryAcks.DeliveryAck;
    });
    const r = await withCardExport(
      [
        `import { emailGateRequestContent as pinned } from ${JSON.stringify(realCore())};`,
        "export function emailGateRequestContent(...a) { return JSON.stringify({ ...JSON.parse(pinned(...a)), filedBy: 'bundle' }); }",
        `export function gateReceiptOf() { return '${bundleReceipt}'; }`,
      ].join('\n'),
      'exec-abc',
    );
    expect(staged).toHaveLength(1);
    expect(staged[0].filedBy).toBe('bundle');
    expect(ackedRequestIds).toEqual([staged[0].id as string]);
    expect(r.permissionDecision).toBeUndefined();
  });

  it('releases the claim when staging THROWS, so a peer is not left waiting', async () => {
    spies[0].mockRestore();
    spies[0] = spyOn(messagesOut, 'writeMessageOut').mockImplementation(() => {
      throw new Error('outbound.db unavailable');
    });
    await expect(runWithToolUseId('exec-abc')).rejects.toThrow(/outbound.db unavailable/);
    expect(rec().abandoned).toEqual(['key:exec-abc|request_bash_gate']);
    expect(rec().published).toEqual([]);
  });
});

// ── Every CLAUDE Bash command gets /dev/null on stdin (2026-09-22 incident) ──
//
// The Claude Code Bash tool's fd 0 is a socket that is never written and never
// closed; this prefix is scoped to that provider and the Codex chain gets none.
// snowflake-cli 3.23.0 reads it when `--query` is empty (commands.py:175-176),
// so `snow sql --query "$(cat missing.sql)"` hung a turn for 30 minutes. These
// run the hook's REAL output under a real `bash`, with stdin held open and
// never written, against a `snow` stub that reproduces the CLI's fallback.
describe('universal /dev/null stdin wrap', () => {
  let dir = '';
  const HANG_MS = 2_000;

  // These tests exist to run the hook's output under a REAL bash, so they opt
  // in. Bun's allowances are run-wide (test-hermeticity.ts:13-16), so grant per
  // test and reset after, as review-churn-gate.test.ts does.
  beforeEach(() => allowSubprocess(['bash']));
  afterEach(() => resetHermeticityAllowances());

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-stdin-wrap-'));
    // Mirrors commands.py:175-176: no (or empty) --query and stdin not a tty
    // → read ALL of stdin.
    fs.writeFileSync(
      path.join(dir, 'snow'),
      [
        '#!/bin/bash',
        'q=""; prev=""',
        'for a in "$@"; do',
        '  case "$prev" in --query|-q) q="$a" ;; esac',
        '  case "$a" in --query=*) q="${a#--query=}" ;; esac',
        '  prev="$a"',
        'done',
        'if [ -z "$q" ] && [ ! -t 0 ]; then data=$(cat); echo "STDIN:[$data]"; exit 1; fi',
        'echo "QUERY:[$q]"',
      ].join('\n'),
      { mode: 0o755 },
    );
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  /** Run under bash with an open, never-written stdin. `hung` = killed at HANG_MS. */
  function run(command: string): Promise<{ code: number | null; hung: boolean; out: string }> {
    return new Promise((resolve) => {
      const child = spawn('bash', ['-c', command], {
        cwd: dir,
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
        stdio: ['pipe', 'pipe', 'pipe'], // stdin: a pipe we never write and never close
      });
      let out = '';
      child.stdout.on('data', (b) => (out += String(b)));
      let hung = false;
      const timer = setTimeout(() => {
        hung = true;
        child.kill('SIGKILL');
      }, HANG_MS);
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, hung, out });
      });
    });
  }

  it('(a) the incident command and a $(snow …) capture return immediately', async () => {
    for (const cmd of [
      'snow sql -c qz --query "$(cat missing.sql)"',
      'rows=$(snow sql --query "$(cat missing.sql)"); echo "rc=$?"',
    ]) {
      const before = await run(cmd);
      const after = await run(await runRewriteHook(cmd));
      console.log(
        `  ${cmd}\n    before: hung=${before.hung} code=${before.code}\n    after:  hung=${after.hung} code=${after.code}`,
      );
      expect(before.hung).toBe(true);
      expect(after.hung).toBe(false);
    }
  }, 20_000);

  it('(b) a piped snow keeps its pipe data AND a later unpiped snow no longer hangs', async () => {
    const cmd = `printf 'select 1' | snow sql -i; snow sql --query "$(cat missing.sql)"`;
    const before = await run(cmd);
    const after = await run(await runRewriteHook(cmd));
    console.log(
      `  before: hung=${before.hung}\n  after:  hung=${after.hung} code=${after.code} out=${JSON.stringify(after.out)}`,
    );
    expect(before.hung).toBe(true);
    expect(after.hung).toBe(false);
    expect(after.out).toContain('STDIN:[select 1]'); // the inner pipe won
    expect(after.out).toContain('STDIN:[]'); // the second read /dev/null
  }, 20_000);

  // Every shape must behave EXACTLY as it does unwrapped: same exit code, same
  // stdout. The two marked ← regressed under the earlier brace-group wrap
  // (`{\n<cmd>\n} </dev/null`), where they swallowed the closing `}` and
  // became `syntax error: unexpected end of file` (rc 2).
  const SHAPES: Array<[string, string]> = [
    ['plain', 'echo plain'],
    ['heredoc terminated', "cat <<'EOF'\nhello from heredoc\nEOF"],
    ['heredoc unterminated ←', 'cat <<EOF\nno terminator line'],
    ['trailing backslash ←', 'echo a \\'],
    ['mid-command continuation', 'echo a \\\n  b'],
    ['loop', 'for i in 1 2 3; do echo "n$i"; done'],
    ['exit 3', 'echo before; exit 3'],
    ['"}" in a string', 'echo "}"'],
    ['trailing &', 'echo backgrounded &'],
    ['trailing # comment', 'echo kept # trailing comment'],
  ];

  it('(c) every shell shape keeps its raw exit code and output under the prefix', async () => {
    const rows: string[] = [];
    for (const [name, cmd] of SHAPES) {
      const wrapped = await runRewriteHook(cmd);
      expect(wrapped).not.toBe(cmd); // really rewritten
      const raw = await run(cmd);
      const rew = await run(wrapped);
      rows.push(`${name.padEnd(26)} raw rc=${raw.code} rewritten rc=${rew.code}`);
      expect(raw.hung).toBe(false);
      expect(rew.hung).toBe(false);
      expect(rew.code).toBe(raw.code);
      expect(rew.out).toBe(raw.out);
    }
    console.log(`  ${rows.join('\n  ')}`);
  }, 60_000);

  it('(d) same shell, no subshell: `cd` persists past the command', async () => {
    const wrapped = await runRewriteHook('cd /tmp && pwd');
    const r = await run(`${wrapped}\npwd`);
    expect(r.out.trim().split('\n')).toEqual(['/tmp', '/tmp']);
  });

  it("(g) inside the harness's own `eval '<cmd>' && pwd -P >| <cwdfile>` the cwd capture still works", async () => {
    // Claude Code runs a Bash call as bash -c "… && eval '<cmd>' && pwd -P >| <cwdfile>",
    // the command in argv (observed on this host via /proc/$$/cmdline), so
    // `exec </dev/null` inside the eval closes only the socket nobody writes.
    const cwdFile = path.join(dir, 'cwd-capture');
    const harness = (cmd: string) => `eval '${cmd.replace(/'/g, `'"'"'`)}' && pwd -P >| ${cwdFile}`;
    const wrapped = await runRewriteHook(`cd /tmp && echo 'moved'; cat`); // `cat` would hang on the open stdin
    const r = await run(harness(wrapped));
    expect(r.hung).toBe(false);
    expect(r.code).toBe(0);
    expect(r.out).toBe('moved\n');
    expect(fs.readFileSync(cwdFile, 'utf8').trim()).toBe('/tmp');
  });

  it('(h) the jest lock still works after the exec line (prefix outermost)', async () => {
    // A harmless stand-in for the jest command: `cat` proves the lock's inner
    // `bash -c` inherited /dev/null rather than the open socket.
    const wrapped = wrapDevNullStdin(wrapJestSerialized('echo jest-ok; cat'));
    expect(wrapped.startsWith('exec </dev/null\n')).toBe(true);
    const r = await run(wrapped);
    expect(r.hung).toBe(false);
    expect(r.code).toBe(0);
    expect(r.out).toBe('jest-ok\n');
    // And the real hook produces exactly that order for a jest command.
    expect(await runRewriteHook('npx jest')).toBe(wrapDevNullStdin(wrapJestSerialized('npx jest')));
  });

  it('(e) is not applied twice', async () => {
    const once = await runRewriteHook('snow sql --query "select 1"');
    expect(await runRewriteHook(once)).toBe(once);
    expect(wrapDevNullStdin(once)).toBe(once);
    expect(once.match(/exec <\/dev\/null/g)).toHaveLength(1);
  });

  it('without closeStdin the hook never adds the prefix (the Codex chain gets none at all)', async () => {
    const hook = createBashCommandRewriteHook();
    const run1 = async (command: string) =>
      (
        (await hook(
          { tool_name: 'Bash', tool_input: { command } } as unknown as Parameters<HookCallback>[0],
          EMPTY_CTX,
          EMPTY_OPTS,
        )) as { hookSpecificOutput?: { updatedInput?: { command?: string } } }
      )?.hookSpecificOutput?.updatedInput?.command;
    expect(await run1('ls -la')).toBeUndefined(); // nothing to rewrite
    const jest = await run1('npx jest');
    expect(jest).toBe(wrapJestSerialized('npx jest'));
    expect(jest).not.toContain('exec </dev/null');
  });

  it('(f) quoted text containing `snow sql --query ""` is not denied and runs', async () => {
    const cmd = `echo 'foo; snow sql --query ""'`;
    // The empty-query deny hook is gone; no remaining Bash guard objects.
    expect((await import('./claude.js')).createBlockSnowflakeEmptyQueryHook).toBeUndefined();
    setGuardCorePathsForTest({ destructive: STUB_CORE });
    try {
      for (const hook of [
        createSelfApprovalBlockHook(),
        createBlockSnowflakeConnectorHook(),
        createBlockGitCloneHook(),
        createBlockCodexCompanionHook(),
      ]) {
        expect((await runBashHook(hook, cmd)).permissionDecision).toBeUndefined();
      }
    } finally {
      resetGuardCorePathsForTest();
    }
    const r = await run(await runRewriteHook(cmd));
    expect(r.out.trim()).toBe('foo; snow sql --query ""');
  });
});
