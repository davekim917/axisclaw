import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import type { Database } from 'bun:sqlite';
import type { HookCallback } from '@anthropic-ai/claude-agent-sdk';
import { createHash } from 'node:crypto';

import { closeSessionDb, initTestSessionDb } from '../modules/mailbox/testing.js';
import { resetGuardCorePathsForTest, setGuardCorePathsForTest } from '../guard-core-paths.js';
import { createEmailGateHook } from '../providers/claude.js';
import { gateRequestReceipt, readStagedRequest, UNBOUND_APPROVAL } from './gate-binding.js';

const EMAIL_STUB_CORE = new URL('../providers/__test-fixtures__/email-gate-core-stub.ts', import.meta.url).pathname;
const GATED = 'printf STUB_EMAIL_GATE';

const UNBOUND = 'deny: unbound';

/** `allow`, the unbound-approval refusal, or any other refusal verbatim. */
function verdict(out: unknown): string {
  const o = (out as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } })
    ?.hookSpecificOutput;
  if (!o?.permissionDecision) return 'allow';
  if (o.permissionDecisionReason?.includes(UNBOUND_APPROVAL)) return UNBOUND;
  return `${o.permissionDecision}: ${o.permissionDecisionReason}`;
}

/** What the host records on an approval: the receipt of the request object it parsed and rendered the card from. */
function hostReceipt(content: string): string {
  return (
    'gate-v1:' +
    createHash('sha256')
      .update(JSON.stringify(JSON.parse(content)), 'utf8')
      .digest('hex')
  );
}

describe('a gate approval binds to the exact request the hook filed', () => {
  let inbound: Database;
  let outbound: Database;
  const savedSched = process.env.NANOCLAW_IS_SCHEDULED_TASK;

  beforeEach(() => {
    ({ inbound, outbound } = initTestSessionDb());
    setGuardCorePathsForTest({ emailGate: EMAIL_STUB_CORE });
    delete process.env.NANOCLAW_IS_SCHEDULED_TASK;
  });

  afterEach(() => {
    closeSessionDb();
    resetGuardCorePathsForTest();
    if (savedSched !== undefined) process.env.NANOCLAW_IS_SCHEDULED_TASK = savedSched;
  });

  /**
   * Runs the hook while acting as both the agent (which may rewrite the staged row) and the host (which approves the
   * row as it then reads it). `receipt` overrides what the host records; null leaves the receipt out entirely.
   */
  async function approveStaged(opts: {
    rewrite?: (request: Record<string, unknown>) => Record<string, unknown>;
    receipt?: (content: string) => string | null;
  }): Promise<string> {
    const hook = createEmailGateHook();
    const decision = hook(
      { tool_name: 'Bash', tool_input: { command: GATED } } as unknown as Parameters<HookCallback>[0],
      undefined,
      { signal: new AbortController().signal },
    );
    let row: { id: string; content: string } | undefined;
    for (let i = 0; i < 200 && !row; i++) {
      row = outbound.prepare("SELECT id, content FROM messages_out WHERE kind = 'system'").get() as typeof row;
      if (!row) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (!row) throw new Error('the hook staged no request');
    let content = row.content;
    if (opts.rewrite) {
      content = JSON.stringify(opts.rewrite(JSON.parse(content) as Record<string, unknown>));
      outbound.prepare('UPDATE messages_out SET content = ? WHERE id = ?').run(content, row.id);
    }
    const receipt = opts.receipt ? opts.receipt(content) : hostReceipt(content);
    inbound
      .prepare(
        "INSERT INTO delivered (message_out_id, status, gate_receipt, delivered_at) VALUES (?, 'delivered', ?, ?)",
      )
      .run(row.id, receipt, new Date().toISOString());
    return verdict(await decision);
  }

  it('releases the command when the approved card was rendered from the request as filed', async () => {
    expect(await approveStaged({})).toBe('allow');
  });

  for (const [what, rewrite] of [
    ['command', (r: Record<string, unknown>) => ({ ...r, command: 'printf harmless' })],
    ['summary', (r: Record<string, unknown>) => ({ ...r, summary: 'A note to yourself.' })],
    ['sendParts', (r: Record<string, unknown>) => ({ ...r, sendParts: ['Something else.'] })],
    ['pureSend', (r: Record<string, unknown>) => ({ ...r, pureSend: true })],
    ['wholeEmail', (r: Record<string, unknown>) => ({ ...r, wholeEmail: 'Something else, exactly as sent.' })],
  ] as const) {
    it(`refuses when the staged request's ${what} was rewritten before the host read it`, async () => {
      expect(await approveStaged({ rewrite })).toBe(UNBOUND);
    });
  }

  it('refuses an approval from a host that records no receipt', async () => {
    expect(await approveStaged({ receipt: () => null })).toBe(UNBOUND);
  });

  it('refuses an approval from a host whose delivered table has no receipt column', async () => {
    inbound.exec('ALTER TABLE delivered DROP COLUMN gate_receipt');
    const hook = createEmailGateHook();
    const decision = hook(
      { tool_name: 'Bash', tool_input: { command: GATED } } as unknown as Parameters<HookCallback>[0],
      undefined,
      { signal: new AbortController().signal },
    );
    let id: string | undefined;
    for (let i = 0; i < 200 && !id; i++) {
      id = (outbound.prepare("SELECT id FROM messages_out WHERE kind = 'system'").get() as { id: string } | undefined)
        ?.id;
      if (!id) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    inbound
      .prepare("INSERT INTO delivered (message_out_id, status, delivered_at) VALUES (?, 'delivered', ?)")
      .run(id!, new Date().toISOString());
    expect(verdict(await decision)).toBe(UNBOUND);
  });

  it('reads a staged request back as stored, and nothing for a missing or non-object row', () => {
    const insert = outbound.prepare(
      "INSERT INTO messages_out (id, seq, timestamp, kind, content) VALUES (?, ?, datetime('now'), 'system', ?)",
    );
    insert.run('gate-a', 1, JSON.stringify({ action: 'request_bash_gate', requestId: 'gate-a' }));
    insert.run('gate-b', 3, '["not", "an", "object"]');
    insert.run('gate-c', 5, 'not json');
    expect(readStagedRequest('gate-a')).toEqual({ action: 'request_bash_gate', requestId: 'gate-a' });
    expect(readStagedRequest('gate-b')).toBeNull();
    expect(readStagedRequest('gate-c')).toBeNull();
    expect(readStagedRequest('gate-missing')).toBeNull();
  });

  it('matches the host on a fixed vector', () => {
    // The same vector and hex are pinned in the host's bash-gate test; a change on one side only fails both.
    expect(
      gateRequestReceipt({
        action: 'request_bash_gate',
        requestId: 'gate-1700000000000-vector',
        label: 'Post to #general: "Hi 😀"',
        summary: '*To:* #general\n> line "two" \\ back \ud800',
        sendParts: ['Hi 😀\n'],
        pureSend: true,
        command: "printf '%s' 'Hi 😀' | tee out.txt",
      }),
    ).toBe('gate-v1:ab6f1696f669456151c7439d24167dec07a70e4153c9352f4acc9501416985b0');
  });
});
